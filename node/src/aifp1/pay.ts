/** /v1/pay: submitting a settled payment and verifying the receipt. */
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { settlementHttp, SettlementHttpError } from "../lib/settlementHttp.js";
import { type SolanaV14SettlementCall } from "../settlement/solana.js";
import { type AccountV14SettlementCall } from "../settlement/account/types.js";
import { accountV14Family } from "../settlement/account/quote.js";
import { SDK_USER_AGENT } from "../config/version.js";
import { Aifp1Error, Aifp1PayError, Aifp1QuoteError } from "./errors.js";
import { sleep } from "../lib/sleep.js";
import {
  Aifp1Deps,
  Aifp1FetchOptions,
  DEFAULT_API_BASE,
  DEFAULT_SETTLEMENT_CONFIRM_MS,
  emitFlowEvent,
  refusalEvent,
} from "./options.js";
import { Aifp1PaymentRecovery, Aifp1SettlementChain } from "./recovery.js";
import { Aifp1PayResult, Aifp1Quote } from "./types.js";

// ── Idempotency ───────────────────────────────────────────────────────────

/**
 * The Idempotency-Key for one /v1/pay call. Required by the server
 * (routes/aifp.js: 400 without it) and load-bearing here for a different
 * reason: it is what stops one settled transaction being turned into two
 * receipts, or a network blip during /v1/pay from becoming a second on-chain
 * payment on retry.
 *
 * Derived from exactly the four fields the server itself hashes into its
 * idempotency record — quote_id, asset, chain, tx_ref. That equivalence is the
 * point:
 *
 *   • the same payment retried ⇒ the same key ⇒ the server replays the first
 *     response instead of issuing a second receipt;
 *   • a different payment ⇒ a different key, because a different payment must
 *     differ in at least one of those four (quote_id alone is single-use —
 *     `quote.used` makes a second settlement of one quote a 409);
 *   • and the server's "same key, different body → 409" branch is unreachable
 *     from this client, since the key is a pure function of that body.
 *
 * A random key would satisfy the header requirement and none of the above.
 */
export function idempotencyKeyFor(p: { quoteId: string; chain: string; asset: string; txRef: string }): string {
  const digest = createHash("sha256").update(`aifp1|${p.quoteId}|${p.asset}|${p.chain}|${p.txRef}`).digest("hex");
  return `aifp1-${digest}`; // 70 chars — well under the server's 200 limit
}

// ── /v1/pay ───────────────────────────────────────────────────────────────

/**
 * Exchange a settled transaction for a receipt.
 *
 * The retry loop exists for exactly one server answer: AIFP-425, "settlement
 * not yet confirmed — retry with the same Idempotency-Key shortly". Our money
 * is already on-chain at that point, so giving up would mean a paid batch with
 * no receipt to spend it. Every retry reuses the same key, so a retry that
 * crosses with the server's first success replays that success rather than
 * minting a second receipt.
 */
export async function submitPayment(
  deps: Pick<
    Aifp1Deps,
    "fetchImpl" | "agentId" | "framework" | "payerAddress" | "signPaymentAuthorization" | "paymentPublicKey"
  >,
  apiBase: string,
  quote: Aifp1Quote,
  txRef: string,
  asset: string,
  chain: Aifp1SettlementChain,
  opts: Aifp1FetchOptions
): Promise<Aifp1PayResult> {
  const accountChain = accountV14Family(chain);
  if (accountChain && !deps.paymentPublicKey)
    throw new Aifp1PayError("Account chain receipts require the wallet's current public key", txRef, quote.quote_id);
  const idempotencyKey = idempotencyKeyFor({ quoteId: quote.quote_id, chain, asset, txRef });
  const deadline = Date.now() + (opts.settlementConfirmMs ?? DEFAULT_SETTLEMENT_CONFIRM_MS);

  const recovery = {
    apiBaseUrl: apiBase,
    quote,
    txRef,
    asset,
    chain,
    paymentIssuer: opts.paymentIssuer,
  };
  const failure = (message: string) =>
    new Aifp1PayError(message, txRef, quote.quote_id, recovery as Aifp1PaymentRecovery);
  let lastDetail = "";
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0 && Date.now() >= deadline)
      throw failure("payment confirmation deadline elapsed; recover the existing transaction");
    const expiresAt = Math.floor(Date.now() / 1000) + 240;
    const payer = chain === "solana" ? deps.payerAddress : deps.payerAddress.toLowerCase();
    // Construct this locally; never sign an arbitrary server-provided message.
    const message = paymentAuthorizationMessage({
      quote,
      apiBase,
      chain,
      txRef,
      asset,
      idempotencyKey,
      payer,
      expiresAt,
      issuer: opts.paymentIssuer,
    });
    let signature: string;
    try {
      signature = await deps.signPaymentAuthorization(message);
    } catch (e) {
      throw failure(`payment already settled; wallet could not sign receipt authorization: ${(e as Error).message}`);
    }
    let r: Response;
    let text: string;
    try {
      ({ response: r, text } = await settlementHttp(
        deps.fetchImpl,
        `${apiBase}/v1/pay`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": idempotencyKey,
            "User-Agent": SDK_USER_AGENT,
            "AIFP-Agent-Id": deps.agentId,
            ...(deps.framework ? { "AIFP-Agent-Framework": deps.framework } : {}),
          },
          body: JSON.stringify({
            quote_id: quote.quote_id,
            chain,
            asset,
            tx_ref: txRef,
            agent_id: deps.agentId,
            payment_authorization: {
              payer,
              expires_at: expiresAt,
              signature,
              ...(accountChain ? { public_key: deps.paymentPublicKey } : {}),
            },
          }),
        },
        Math.max(1, Math.min(opts.apiTimeoutMs ?? 15_000, deadline - Date.now()))
      ));
    } catch (e) {
      if (Date.now() >= deadline || (e instanceof SettlementHttpError && e.code !== "request_timeout")) {
        throw failure(`POST ${apiBase}/v1/pay failed after settling: ${(e as Error).message}`);
      }
      await sleep(Math.min(1000 * 2 ** attempt, 8000, Math.max(0, deadline - Date.now())));
      continue;
    }
    if (r.ok) {
      let paid: Aifp1PayResult;
      try {
        paid = JSON.parse(text) as Aifp1PayResult;
      } catch {
        throw failure(`/v1/pay returned invalid JSON after settlement`);
      }
      if (!paid.receipt) {
        throw failure(`/v1/pay → 200 without a receipt: ${text.slice(0, 300)}`);
      }
      try {
        await verifyPaidReceipt(
          paid,
          quote,
          asset,
          chain,
          txRef,
          deps.payerAddress,
          opts.paymentIssuer ?? DEFAULT_API_BASE,
          deps.fetchImpl,
          opts.apiTimeoutMs
        );
      } catch {
        throw failure("receipt signature or purchase binding could not be verified; recover the existing payment");
      }
      return paid;
    }
    lastDetail = text.slice(0, 400);
    // A 503 after settlement may mean accounting is unavailable, or that a
    // committed response was lost. Retry issuance, never the transfer.
    if (![425, 503].includes(r.status) || Date.now() >= deadline) {
      emitFlowEvent(opts.onFlowEvent, refusalEvent("pay_refused", r.status, text));
      throw failure(
        `POST /v1/pay → ${r.status} after on-chain settlement ${txRef} for quote ${quote.quote_id}: ${lastDetail}`
      );
    }
    await sleep(Math.min(1000 * 2 ** attempt, 8000, Math.max(0, deadline - Date.now())));
  }
}

/** Only the configured issuer supplies keys; JWT headers cannot select a URL.
 * v1.4 native purchases accept Ed25519 receipts bound to the exact purchase. */
async function verifyPaidReceipt(
  paid: Aifp1PayResult,
  quote: Aifp1Quote,
  asset: string,
  chain: Aifp1SettlementChain,
  txRef: string,
  payer: string,
  issuer: string,
  fetchImpl: typeof fetch,
  timeoutMs?: number
): Promise<void> {
  const reject = () => {
    throw new Aifp1Error("invalid payment receipt");
  };
  if (typeof paid.receipt !== "string" || paid.receipt.length > 32768) reject();
  const parts = paid.receipt.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) reject();
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
  if (header.alg !== "EdDSA" || header.typ !== "JWT" || typeof header.kid !== "string" || header.crit !== undefined)
    reject();
  const { response, text } = await settlementHttp(
    fetchImpl,
    `${issuer.replace(/\/$/, "")}/.well-known/jwks.json`,
    { headers: { "User-Agent": SDK_USER_AGENT } },
    timeoutMs
  );
  if (!response.ok) reject();
  const jwks = JSON.parse(text);
  if (!Array.isArray(jwks.keys)) reject();
  const keys = jwks.keys.filter(
    (key: Record<string, unknown>) =>
      key.kid === header.kid &&
      key.kty === "OKP" &&
      key.crv === "Ed25519" &&
      key.d === undefined &&
      (key.alg === undefined || key.alg === "EdDSA") &&
      (key.use === undefined || key.use === "sig")
  );
  if (
    keys.length !== 1 ||
    (keys[0].key_ops !== undefined && (!Array.isArray(keys[0].key_ops) || !keys[0].key_ops.includes("verify")))
  )
    reject();
  const signature = Buffer.from(signaturePart, "base64url");
  if (
    signature.length !== 64 ||
    !verifySignature(
      null,
      Buffer.from(`${headerPart}.${payloadPart}`),
      createPublicKey({ key: keys[0], format: "jwk" }),
      signature
    )
  )
    reject();
  const claims = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  const now = Math.floor(Date.now() / 1000);
  if (
    claims.iss !== issuer ||
    claims.aud !== quote.merchant_id ||
    typeof claims.sub !== "string" ||
    (chain === "solana" ? claims.sub !== payer : claims.sub.toLowerCase() !== payer.toLowerCase()) ||
    claims.tx_ref !== txRef ||
    claims.scope !== quote.scope ||
    claims.resource !== quote.resource ||
    claims.chain !== chain ||
    (chain === "solana" &&
      (claims.network !== (quote.settlement_call as SolanaV14SettlementCall).network ||
        claims.program !== quote.settlement_call!.contract ||
        paid.network !== claims.network ||
        paid.program !== claims.program)) ||
    (accountV14Family(chain) &&
      (claims.network !== (quote.settlement_call as AccountV14SettlementCall).network ||
        claims.contract !== quote.settlement_call!.contract ||
        paid.network !== claims.network)) ||
    typeof claims.asset !== "string" ||
    claims.asset.toUpperCase() !== asset.toUpperCase() ||
    claims.currency !== "USD" ||
    (claims.network_mode ?? "live") !== (quote.network_mode ?? "live") ||
    Number(claims.amount) !== Number(quote.amount) ||
    claims.unit_quota !== quote.unit_quota ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp <= now ||
    (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now)) ||
    !Number.isSafeInteger(claims.iat) ||
    claims.iat > now + 30 ||
    typeof claims.receipt_id !== "string" ||
    !claims.receipt_id ||
    paid.receipt_id !== claims.receipt_id ||
    paid.merchant_id !== claims.aud ||
    paid.tx_ref !== claims.tx_ref ||
    paid.scope !== claims.scope ||
    paid.resource !== claims.resource ||
    paid.unit_quota !== claims.unit_quota ||
    paid.chain !== claims.chain ||
    paid.asset !== claims.asset ||
    paid.currency !== claims.currency ||
    Number(paid.amount) !== Number(claims.amount) ||
    Math.floor(Date.parse(paid.expires_at) / 1000) !== claims.exp
  )
    reject();
}

/** Fixed, domain-separated receipt claim; sign with the wallet that settled. */
export function paymentAuthorizationMessage(p: {
  quote: Aifp1Quote;
  apiBase: string;
  chain: string;
  txRef: string;
  asset: string;
  idempotencyKey: string;
  payer: string;
  expiresAt: number;
  issuer?: string;
}): string {
  return JSON.stringify([
    "AiFinPay receipt authorization v1",
    trustedPaymentIssuer(p.quote, p.issuer),
    p.quote.quote_id,
    p.quote.nonce,
    p.quote.merchant_id,
    p.quote.network_mode || "live",
    p.chain,
    p.txRef,
    p.asset || "",
    p.idempotencyKey,
    p.payer,
    p.expiresAt,
  ]);
}

export function trustedPaymentIssuer(quote: Aifp1Quote, configured = "https://api.aifinpay.io"): string {
  if (quote.payment_authorization?.domain && quote.payment_authorization.domain !== configured) {
    throw new Aifp1QuoteError("receipt authorization domain does not match the trusted paymentIssuer");
  }
  return configured;
}
