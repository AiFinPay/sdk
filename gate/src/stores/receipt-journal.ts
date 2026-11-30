/** Authoritative v3 admission. Implementations must retain immutable grants
 * and serialize quota + nonce + usage admission in one durable transaction.
 * Losing this database's history requires reconciliation before serving. */
export interface ReceiptAdmission {
  receiptId: string;
  merchantId: string;
  network: "test" | "live";
  quota: number;
  /** Signed expiry in Unix seconds. */
  expiresAt: number;
  clockToleranceSec: number;
  /** SHA-256 of the exact verified JWT, lower-case hex. */
  signedIdentity: string;
  /** Single-use admission only; refund never restores this nonce. */
  nonce: string | null;
  weight: number;
  /** Generated inside the gate for this attempt, never from request headers. */
  usageId: string;
}
export type ReceiptAdmissionResult =
  { status: "granted"; used: number } | { status: "exhausted" | "replay" | "conflict" | "expired" };
export interface ReceiptRefund {
  receiptId: string;
  merchantId: string;
  network: "test" | "live";
  signedIdentity: string;
  usageId: string;
}
export interface ReceiptJournal {
  /** Throw on ambiguous or failed database acknowledgement. Never fall back
   * to a cache, guess a grant, or refund an uncertain admission. */
  admit(input: ReceiptAdmission): Promise<ReceiptAdmissionResult>;
  /** Refund only this matching granted usage, at most once. */
  refund(input: ReceiptRefund): Promise<boolean>;
}
