/** AIFP-1 payment errors. */
import { AiFinPayError } from "../lib/errors.js";
import { Aifp1AccountPaymentRecovery, Aifp1PaymentRecovery, Aifp1SolanaPaymentRecovery } from "./recovery.js";

// ── Errors ────────────────────────────────────────────────────────────────
//
// Specific classes rather than one message, because the recoveries differ: a
// quote refusal is worth retrying with different arguments, a settlement the
// gateway then refuses is not something an agent should paper over, and an
// agent that silently pays the wrong merchant is worse than one that throws.

export class Aifp1Error extends AiFinPayError {}

/** /v1/quote refused, or answered something that is not a quote. */
export class Aifp1QuoteError extends Aifp1Error {}

/** The quote cannot be settled by this SDK (no asset we can send). */
export class Aifp1SettlementUnsupportedError extends Aifp1Error {}

/**
 * Money moved on-chain but /v1/pay did not issue a receipt.
 *
 * Carries the tx hash because that is the only thing standing between the
 * caller and a lost payment: the quote is still settleable through
 * `POST /v1/pay` by hand with the same Idempotency-Key, and without the hash
 * in the error there is nothing to retry with. `recovery` additionally preserves
 * the quote nonce and issuer domain needed to sign a fresh receipt claim.
 */
export class Aifp1PayError extends Aifp1Error {
  constructor(
    msg: string,
    public readonly txRef?: string,
    public readonly quoteId?: string,
    public readonly recovery?: Aifp1PaymentRecovery
  ) {
    super(msg);
  }
}
/** Canonical failed original transaction reconciled to one fee-only debit. */
export class Aifp1FinalizedFailureError extends Aifp1PayError {
  readonly code = "AIFP1_FINALIZED_FAILURE";
  constructor(
    recovery: Aifp1SolanaPaymentRecovery,
    public readonly feeAmountUsd: number,
    public readonly actualFeeLamports: bigint
  ) {
    super(
      "Original Solana transaction finalized with failure; fee-only debit reconciled without resending",
      recovery.txRef,
      recovery.quote.quote_id,
      recovery
    );
  }
}

/** The original Aptos or NEAR transaction reverted; only its fee was spent. Never resent. */
export class Aifp1AccountRevertedError extends Aifp1PayError {
  readonly code = "AIFP1_ACCOUNT_REVERTED";
  constructor(
    recovery: Aifp1AccountPaymentRecovery,
    public readonly feeAmountUsd: number,
    public readonly actualFeeUnits: bigint
  ) {
    super(
      "Original transaction reverted; fee-only debit recorded, no payment was made",
      recovery.txRef,
      recovery.quote.quote_id,
      recovery
    );
  }
}

/** The gateway rejected a receipt we believed covered the request. */
export class Aifp1ReceiptRejectedError extends Aifp1Error {}

/**
 * A gateway site answered as a different merchant than the one it may be paid
 * as: the merchant this agent first paid there, or the caller's
 * `expectedMerchantId`. Nothing was quoted or paid.
 */
export class Aifp1MerchantChangedError extends Aifp1Error {
  readonly code = "AIFP1_MERCHANT_CHANGED";
  constructor(
    public readonly site: string,
    public readonly expectedMerchantId: string,
    public readonly merchantId: string
  ) {
    super(
      `${site} now answers as merchant ${merchantId}, not ${expectedMerchantId} — refusing to quote or pay. ` +
        "If the change is legitimate, pass allowMerchantChange: true or expectedMerchantId for this call."
    );
  }
}

/**
 * 410 gateway_retired: the site that published this slug no longer serves it,
 * and the gateway never hands it to another site. Terminal — retrying or
 * buying a batch cannot succeed. Nothing was quoted or paid.
 */
export class Aifp1GatewayRetiredError extends Aifp1Error {
  readonly code = "AIFP1_GATEWAY_RETIRED";
  constructor(public readonly site: string) {
    super(`${site} is retired (410 gateway_retired); do not retry`);
  }
}

/**
 * /v1/quote answered `active_receipt`: this payer already bought this resource
 * and the receipt is `receiptId`. Nothing was quoted or paid. Recover that
 * receipt with the recovery saved for `txRef`; do not buy again.
 */
export class Aifp1ActiveReceiptError extends Aifp1QuoteError {
  readonly code = "AIFP1_ACTIVE_RECEIPT";
  constructor(
    public readonly receiptId: string,
    public readonly txRef: string | null,
    public readonly chain: string | null,
    public readonly merchantId: string | null,
    public readonly resource: string | null,
    public readonly settledAt: string | null
  ) {
    super(
      `already paid: receipt ${receiptId}${txRef ? ` (tx ${txRef})` : ""} covers this purchase; nothing was quoted or paid. ` +
        "Recover it with recoverPaidPayment and the recovery saved for that transaction; do not buy again."
    );
  }
}
