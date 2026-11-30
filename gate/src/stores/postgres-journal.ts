import type { ReceiptAdmission, ReceiptAdmissionResult, ReceiptJournal, ReceiptRefund } from "./receipt-journal.js";

/** Structural subset of pg Pool/Client. The application owns connections. */
export interface JournalPostgresQuery {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Apply explicitly with an owner/migration connection. Never run by the
 * adapter. Fixed schema-qualified names; invoker security, no runtime DDL. */
export const POSTGRES_RECEIPT_JOURNAL_MIGRATION = `
CREATE TABLE public.aifp_receipt_grants_v1 (
 receipt_id text PRIMARY KEY,
 merchant_id text NOT NULL,
 network text NOT NULL CHECK (network IN ('test','live')),
 quota bigint NOT NULL CHECK (quota > 0 AND quota <= 9007199254740991),
 expires_at bigint NOT NULL CHECK (expires_at >= 0 AND expires_at <= 9007199254740991),
 signed_identity text NOT NULL CHECK (signed_identity ~ '^[0-9a-f]{64}$'),
 used bigint NOT NULL DEFAULT 0 CHECK (used >= 0 AND used <= quota)
);
CREATE TABLE public.aifp_receipt_usages_v1 (
 usage_id text PRIMARY KEY,
 receipt_id text NOT NULL REFERENCES public.aifp_receipt_grants_v1(receipt_id) ON DELETE RESTRICT,
 weight bigint NOT NULL CHECK (weight > 0 AND weight <= 9007199254740991),
 refunded boolean NOT NULL DEFAULT false
);
CREATE TABLE public.aifp_receipt_nonces_v1 (
 merchant_id text NOT NULL,
 network text NOT NULL,
 nonce text NOT NULL,
 receipt_id text NOT NULL REFERENCES public.aifp_receipt_grants_v1(receipt_id) ON DELETE RESTRICT,
 usage_id text NOT NULL REFERENCES public.aifp_receipt_usages_v1(usage_id) ON DELETE RESTRICT,
 PRIMARY KEY (merchant_id, network, nonce)
);
CREATE FUNCTION public.aifp_receipt_admit_v1(
 p_receipt text,p_merchant text,p_network text,p_quota bigint,p_exp bigint,
 p_digest text,p_nonce text,p_weight bigint,p_usage text,p_tolerance integer
) RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE g public.aifp_receipt_grants_v1%ROWTYPE; count_nonce integer;
BEGIN
 IF p_receipt IS NULL OR length(p_receipt)=0 OR p_merchant IS NULL OR length(p_merchant)=0
 OR p_network IS NULL OR p_network NOT IN ('test','live') OR p_digest IS NULL
 OR p_digest !~ '^[0-9a-f]{64}$' OR p_usage IS NULL OR length(p_usage)=0
 OR p_quota IS NULL OR p_quota<=0 OR p_quota>9007199254740991
 OR p_weight IS NULL OR p_weight<=0 OR p_weight>9007199254740991
 OR p_exp IS NULL OR p_exp<0 OR p_exp>9007199254740991
 OR p_tolerance IS NULL OR p_tolerance<0 OR p_tolerance>86400
 OR (p_nonce IS NOT NULL AND length(p_nonce)=0)
 OR (p_quota<=1 AND p_nonce IS NULL) THEN
  RAISE EXCEPTION 'invalid receipt admission';
 END IF;
 IF floor(extract(epoch FROM clock_timestamp())) >= p_exp+p_tolerance THEN
  RETURN jsonb_build_object('status','expired');
 END IF;
 INSERT INTO public.aifp_receipt_grants_v1(receipt_id,merchant_id,network,quota,expires_at,signed_identity)
 VALUES(p_receipt,p_merchant,p_network,p_quota,p_exp,p_digest) ON CONFLICT DO NOTHING;
 SELECT * INTO STRICT g FROM public.aifp_receipt_grants_v1 WHERE receipt_id=p_receipt FOR UPDATE;
 IF g.merchant_id<>p_merchant OR g.network<>p_network OR g.quota<>p_quota
 OR g.expires_at<>p_exp OR g.signed_identity<>p_digest THEN
  RETURN jsonb_build_object('status','conflict');
 END IF;
 -- Check again after any lock wait. No cache reset can recreate this grant.
 IF floor(extract(epoch FROM clock_timestamp())) >= p_exp+p_tolerance THEN
  RETURN jsonb_build_object('status','expired');
 END IF;
 IF EXISTS(SELECT 1 FROM public.aifp_receipt_usages_v1 WHERE usage_id=p_usage) THEN
  RETURN jsonb_build_object('status','replay');
 END IF;
 IF p_weight>g.quota-g.used THEN RETURN jsonb_build_object('status','exhausted'); END IF;
 BEGIN
  INSERT INTO public.aifp_receipt_usages_v1(usage_id,receipt_id,weight) VALUES(p_usage,p_receipt,p_weight);
  IF p_nonce IS NOT NULL THEN
   INSERT INTO public.aifp_receipt_nonces_v1(merchant_id,network,nonce,receipt_id,usage_id)
   VALUES(p_merchant,p_network,p_nonce,p_receipt,p_usage) ON CONFLICT DO NOTHING;
   GET DIAGNOSTICS count_nonce = ROW_COUNT;
   IF count_nonce=0 THEN
    RAISE EXCEPTION USING ERRCODE='AP001', MESSAGE='nonce already spent';
   END IF;
  END IF;
 EXCEPTION WHEN SQLSTATE 'AP001' THEN
  -- Subtransaction rollback removes only this ungranted attempt's inserts.
  -- Runtime role never needs DELETE on authoritative history.
  RETURN jsonb_build_object('status','replay');
 END;
 UPDATE public.aifp_receipt_grants_v1 SET used=used+p_weight WHERE receipt_id=p_receipt RETURNING * INTO g;
 RETURN jsonb_build_object('status','granted','used',g.used);
END $$;
CREATE FUNCTION public.aifp_receipt_refund_v1(
 p_receipt text,p_merchant text,p_network text,p_digest text,p_usage text
) RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE g public.aifp_receipt_grants_v1%ROWTYPE; u public.aifp_receipt_usages_v1%ROWTYPE;
BEGIN
 SELECT * INTO g FROM public.aifp_receipt_grants_v1 WHERE receipt_id=p_receipt FOR UPDATE;
 IF NOT FOUND OR g.merchant_id<>p_merchant OR g.network<>p_network OR g.signed_identity<>p_digest
 OR p_merchant IS NULL OR p_network IS NULL OR p_digest IS NULL THEN RETURN false; END IF;
 SELECT * INTO u FROM public.aifp_receipt_usages_v1 WHERE usage_id=p_usage AND receipt_id=p_receipt FOR UPDATE;
 IF NOT FOUND OR u.refunded OR g.used<u.weight THEN RETURN false; END IF;
 UPDATE public.aifp_receipt_usages_v1 SET refunded=true WHERE usage_id=p_usage;
 UPDATE public.aifp_receipt_grants_v1 SET used=used-u.weight WHERE receipt_id=p_receipt;
 -- Nonce history deliberately remains; a refund does not permit replay.
 RETURN true;
END $$;
REVOKE EXECUTE ON FUNCTION public.aifp_receipt_admit_v1(text,text,text,bigint,bigint,text,text,bigint,text,integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.aifp_receipt_refund_v1(text,text,text,text,text) FROM PUBLIC;
`;

/** Uses one atomic function call per decision, with no client transactions.
 * The query connection must execute in autocommit mode: do not pass a client
 * inside an application transaction whose COMMIT can fail after admission.
 * Configure PostgreSQL durable commit/replication; prohibit early history
 * deletion/restore. A database acknowledgement failure always rejects. */
export function postgresReceiptJournal(db: JournalPostgresQuery): ReceiptJournal {
  return {
    async admit(input: ReceiptAdmission): Promise<ReceiptAdmissionResult> {
      for (const [value, positive] of [
        [input.quota, true],
        [input.expiresAt, false],
        [input.weight, true],
      ] as const) {
        if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) throw new TypeError("invalid journal integer");
      }
      if (
        !Number.isSafeInteger(input.clockToleranceSec) ||
        input.clockToleranceSec < 0 ||
        input.clockToleranceSec > 86400
      )
        throw new TypeError("invalid journal clock tolerance");
      const response = await db.query("SELECT public.aifp_receipt_admit_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result", [
        input.receiptId,
        input.merchantId,
        input.network,
        input.quota,
        input.expiresAt,
        input.signedIdentity,
        input.nonce,
        input.weight,
        input.usageId,
        input.clockToleranceSec,
      ]);
      const result = response.rows[0]?.result as ReceiptAdmissionResult | undefined;
      if (!result || !["granted", "exhausted", "replay", "conflict", "expired"].includes(result.status))
        throw new Error("invalid journal acknowledgement");
      if (
        result.status === "granted" &&
        (!Number.isSafeInteger(result.used) || result.used < input.weight || result.used > input.quota)
      )
        throw new Error("invalid journal grant acknowledgement");
      return result;
    },
    async refund(input: ReceiptRefund): Promise<boolean> {
      const response = await db.query("SELECT public.aifp_receipt_refund_v1($1,$2,$3,$4,$5) AS refunded", [
        input.receiptId,
        input.merchantId,
        input.network,
        input.signedIdentity,
        input.usageId,
      ]);
      const result = response.rows[0]?.refunded;
      if (typeof result !== "boolean") throw new Error("invalid journal refund acknowledgement");
      return result;
    },
  };
}
