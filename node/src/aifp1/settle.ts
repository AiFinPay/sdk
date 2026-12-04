/** Quote economics checks and Solana/Aptos/NEAR batch settlement. */
import { parseUnits } from "viem";
import { protocolFeeUnits, quotedFeeBps } from "../config/feeBps.js";
import type { SpendLedgerBinding } from "../agent/spendLedger.js";
import {
  validateSolanaV14Call,
  solanaStableMint,
  assertPreparedSolanaV14Recovery,
  solanaLamportCostUsd,
  SolanaV14Error,
  type SolanaV14SettlementCall,
  type SolanaV14Prepared,
  type SolanaV14Plan,
} from "../settlement/solana.js";
import { AccountV14Error, type AccountV14Prepared } from "../settlement/account/types.js";
import {
  accountV14CostUsd,
  assertPreparedAccountV14Recovery,
  type AccountV14Plan,
} from "../settlement/account/execute.js";
import type { SolanaV14Deployment } from "../generated/solanaV14Deployments.generated.js";
import {
  Aifp1AccountRevertedError,
  Aifp1FinalizedFailureError,
  Aifp1PayError,
  Aifp1QuoteError,
  Aifp1ReceiptRejectedError,
} from "./errors.js";
import { Aifp1Deps, Aifp1FetchOptions, DEFAULT_API_BASE } from "./options.js";
import { submitPayment } from "./pay.js";
import { Aifp1AccountPaymentRecovery, Aifp1SolanaPaymentRecovery } from "./recovery.js";
import { Aifp1Quote, Aifp1SolanaNativeSettlement } from "./types.js";

export function requireFeeBps(quote: Aifp1Quote): number {
  const bps = quotedFeeBps(quote);
  if (bps === undefined) throw new Aifp1QuoteError(`quote ${quote.quote_id} states no usable protocol fee`);
  return bps;
}

export function validateCanonicalQuoteEconomics(quote: Aifp1Quote): void {
  try {
    const s = quote.settlement;
    const gross = BigInt(s.gross_units);
    const payer = BigInt(s.payer_total_units);
    const total = BigInt(s.total_units);
    const merchant = BigInt(s.merchant_units);
    const protocol = BigInt(s.protocol_fee_units);
    const creator = BigInt(s.creator_units);
    const bps = quotedFeeBps(quote);
    if (bps === undefined) throw new Error("no usable fee");
    const expectedProtocol = protocolFeeUnits(gross, bps);
    // Older backend clients consume this unfortunately named breakdown. It
    // cannot be dropped during a rolling upgrade. Only accept it as inclusive
    // when the explicit semantics and every leg agree with the canonical data.
    const legacy = s.fee_on_top;
    const matches = (value: unknown, expected: bigint) =>
      typeof value === "string" && /^\d+$/.test(value) && BigInt(value) === expected;
    const inclusiveLegacy =
      s.settlement_semantics === "gross-inclusive" &&
      legacy !== null &&
      typeof legacy === "object" &&
      !Array.isArray(legacy) &&
      matches(legacy.provider, merchant) &&
      matches(legacy.treasury, protocol) &&
      matches(legacy.creator, creator);
    if (
      (s.fee_on_top !== false && !inclusiveLegacy) ||
      gross <= 0n ||
      payer !== gross ||
      total !== gross ||
      creator !== 0n ||
      protocol !== expectedProtocol ||
      merchant !== gross - expectedProtocol
    ) {
      throw new Error("split mismatch");
    }
  } catch {
    throw new Aifp1QuoteError(
      `quote ${quote.quote_id} does not implement canonical AIFP-1 gross economics (legs must add up to the gross at the quoted fee, creator 0)`
    );
  }
}

export function validateSolanaQuote(
  quote: Aifp1Quote,
  auth: NonNullable<Aifp1FetchOptions["solanaV14"]>,
  payer: string,
  expiryMs: number,
  d: SolanaV14Deployment,
  historical = false
): void {
  const call = quote.settlement_call as SolanaV14SettlementCall;
  validateSolanaV14Call(call, d, payer, quote.quote_id, historical);
  const asset = auth.asset ?? "SOL",
    q = call.args.quote,
    gross = BigInt(q.grossAmount),
    treasury = protocolFeeUnits(gross, requireFeeBps(quote));
  if (
    !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(quote.amount) ||
    quote.accepted_chains.join() !== "solana" ||
    quote.accepted_assets.join() !== asset ||
    call.asset !== asset ||
    quote.payer !== payer ||
    q.merchant !== quote.pay_to.solana ||
    q.validUntil !== String(Math.floor(expiryMs / 1000)) ||
    quote.settlement.total_units !== parseUnits(quote.amount, 6).toString()
  )
    throw new Aifp1QuoteError("Solana quote amount/payer/network/merchant binding mismatch");
  if (asset === "SOL") {
    const n = quote.native_settlement as Aifp1SolanaNativeSettlement;
    if (
      !n ||
      n.asset !== "SOL" ||
      n.decimals !== 9 ||
      n.settlement_semantics !== "gross-inclusive" ||
      n.total_lamports !== q.grossAmount ||
      n.merchant_lamports !== String(gross - treasury) ||
      n.treasury_lamports !== String(treasury) ||
      n.creator_lamports !== "0" ||
      quote.token_settlement !== undefined ||
      (n.valid_until !== undefined && String(n.valid_until) !== q.validUntil)
    )
      throw new Aifp1QuoteError("SOL9 gross-inclusive amount mismatch");
  } else {
    const t = quote.token_settlement;
    if (
      quote.native_settlement !== undefined ||
      !t ||
      t.asset !== asset ||
      t.token !== solanaStableMint(auth.network, asset) ||
      t.decimals !== 6 ||
      t.settlement_semantics !== "gross-inclusive" ||
      t.total_units !== q.grossAmount ||
      t.total_units !== parseUnits(quote.amount, 6).toString() ||
      t.merchant_units !== String(gross - treasury) ||
      t.protocol_fee_units !== String(treasury) ||
      t.creator_units !== "0"
    )
      throw new Aifp1QuoteError("SPL6 token gross-inclusive amount mismatch");
  }
}

export async function settleSolanaBatch(
  deps: Aifp1Deps,
  opts: Aifp1FetchOptions,
  quote: Aifp1Quote,
  plan: SolanaV14Plan,
  amountUsd: number,
  binding: SpendLedgerBinding,
  reservation: string | null,
  site: string,
  send: (receipt?: string) => Promise<Response>,
  markSettled: () => void
): Promise<Response> {
  const auth = opts.solanaV14!;
  if (
    typeof reservation === "string" &&
    (!deps.prepareReservation || !deps.assertReservation || !deps.completeReservation)
  )
    throw new Aifp1QuoteError("Solana capped payments require durable bound-journal hooks");
  let prepared: SolanaV14Prepared | undefined;
  const recoveryFor = (tx: SolanaV14Prepared): Aifp1SolanaPaymentRecovery => ({
    family: "solana",
    chain: "solana",
    apiBaseUrl: opts.apiBaseUrl ?? DEFAULT_API_BASE,
    paymentIssuer: opts.paymentIssuer,
    ...(deps.walletIdentity ? { budgetBindingVersion: 2 as const } : {}),
    quote,
    asset: auth.asset ?? "SOL",
    txRef: tx.hash,
    solana: tx,
    reservedAmountUsd: amountUsd,
    admissionSolUsdPrice: binding.solanaAdmissionRateUsd!,
    maxFeeLamports: binding.solanaMaxFeeLamports!,
    transactionFeeLamports: binding.solanaTransactionFeeLamports!,
    ...(typeof reservation === "string" ? { budgetReservationId: reservation } : {}),
  });
  let result: SolanaV14Prepared;
  try {
    result = await deps.settleSolana!(plan, async (tx) => {
      assertPreparedSolanaV14Recovery(
        quote.settlement_call as SolanaV14SettlementCall,
        tx,
        plan.deployment,
        deps.payerAddress,
        quote.quote_id
      );
      if (typeof reservation === "string") await deps.prepareReservation!(reservation, tx.hash, binding);
      await auth.onPrepared(recoveryFor(tx));
      prepared = tx;
    });
  } catch (error) {
    if (prepared) {
      markSettled(); // Unknown funds remain reserved even after blockhash expiry.
      if (
        error instanceof SolanaV14Error &&
        error.code === "SOLANA_V14_TRANSACTION_REVERTED" &&
        error.prepared?.hash === prepared.hash &&
        error.actualFeeLamports !== undefined &&
        error.actualFeeLamports <= BigInt(binding.solanaMaxFeeLamports!) &&
        typeof reservation === "string" &&
        deps.finalizeFailedReservation
      ) {
        const feeUsd = solanaLamportCostUsd(error.actualFeeLamports, binding.solanaAdmissionRateUsd!);
        try {
          await deps.finalizeFailedReservation(reservation, prepared.hash, binding, feeUsd);
        } catch (error) {
          throw new Aifp1PayError(
            error instanceof Error ? error.message : "Canonical failure fee journal requires reconciliation",
            prepared.hash,
            quote.quote_id,
            recoveryFor(prepared)
          );
        }
        throw new Aifp1FinalizedFailureError(recoveryFor(prepared), feeUsd, error.actualFeeLamports);
      }
      throw new Aifp1PayError(
        "Solana transaction prepared; recover its original signature without resending",
        prepared.hash,
        quote.quote_id,
        recoveryFor(prepared)
      );
    }
    throw error;
  }
  markSettled();
  const recovery = recoveryFor(result);
  try {
    if (typeof reservation === "string") await deps.commit(reservation, amountUsd);
    const paid = await submitPayment(deps, recovery.apiBaseUrl, quote, result.hash, recovery.asset, "solana", opts);
    if (typeof reservation === "string") await deps.completeReservation!(reservation, result.hash, binding);
    deps.cache.put({
      site,
      merchantId: paid.merchant_id,
      receiptId: paid.receipt_id,
      jwt: paid.receipt,
      scope: paid.scope,
      resource: paid.resource,
      unitQuota: paid.unit_quota,
      remaining: paid.unit_quota,
      expiresAt: Date.parse(paid.expires_at),
      amountUsd,
      payer: deps.payerAddress,
    });
    const response = await send(paid.receipt);
    if (response.status === 402)
      throw new Aifp1ReceiptRejectedError("Gateway rejected paid Solana receipt; recover existing purchase");
    deps.onPaid?.({ merchantId: paid.merchant_id, amountUsd, txRef: result.hash, receiptId: paid.receipt_id });
    return response;
  } catch (error) {
    throw new Aifp1PayError(
      error instanceof Error ? error.message : "Solana receipt recovery required",
      result.hash,
      quote.quote_id,
      recovery
    );
  }
}

export async function settleAccountBatch(
  deps: Aifp1Deps,
  opts: Aifp1FetchOptions,
  quote: Aifp1Quote,
  plan: AccountV14Plan,
  amountUsd: number,
  usdRate: string,
  binding: SpendLedgerBinding,
  reservation: string,
  site: string,
  send: (receipt?: string) => Promise<Response>,
  markSettled: () => void
): Promise<Response> {
  const auth = opts.accountV14!;
  if (!deps.prepareReservation || !deps.assertReservation || !deps.completeReservation)
    throw new Aifp1QuoteError("Account chain payments require durable bound-journal hooks");
  const apiBaseUrl = (opts.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  let prepared: AccountV14Prepared | undefined;
  const recoveryFor = (tx: AccountV14Prepared): Aifp1AccountPaymentRecovery => ({
    family: auth.family,
    chain: auth.family,
    apiBaseUrl,
    paymentIssuer: opts.paymentIssuer,
    ...(deps.walletIdentity ? { budgetBindingVersion: 2 as const } : {}),
    quote,
    asset: plan.pin.asset,
    txRef: tx.hash,
    account: tx,
    reservedAmountUsd: amountUsd,
    admissionUsdPrice: usdRate,
    budgetReservationId: reservation,
  });
  let result: AccountV14Prepared;
  try {
    result = await deps.settleAccount!(plan, async (tx) => {
      assertPreparedAccountV14Recovery(quote, tx, plan.pin, deps.payerAddress);
      await deps.prepareReservation!(reservation, tx.hash, binding);
      await auth.onPrepared(recoveryFor(tx));
      prepared = tx;
    });
  } catch (error) {
    if (!prepared) throw error;
    markSettled();
    if (
      error instanceof AccountV14Error &&
      error.code === "ACCOUNT_V14_TRANSACTION_REVERTED" &&
      error.prepared?.hash === prepared.hash &&
      error.actualFeeUnits !== undefined
    ) {
      const feeUsd = accountV14CostUsd(error.actualFeeUnits, plan.pin.decimals, usdRate);
      try {
        if (!deps.finalizeFailedReservation) throw new Error("Ledger cannot reconcile a proven revert");
        await deps.finalizeFailedReservation(reservation, prepared.hash, binding, feeUsd);
      } catch (journal) {
        throw new Aifp1PayError(
          journal instanceof Error ? journal.message : "Revert journal requires reconciliation",
          prepared.hash,
          quote.quote_id,
          recoveryFor(prepared)
        );
      }
      throw new Aifp1AccountRevertedError(recoveryFor(prepared), feeUsd, error.actualFeeUnits);
    }
    throw new Aifp1PayError(
      "Account chain transaction prepared; recover its original hash without resending",
      prepared.hash,
      quote.quote_id,
      recoveryFor(prepared)
    );
  }
  markSettled();
  const recovery = recoveryFor(result);
  try {
    await deps.commit(reservation, amountUsd);
    const paid = await submitPayment(deps, apiBaseUrl, quote, result.hash, recovery.asset, auth.family, opts);
    await deps.completeReservation!(reservation, result.hash, binding);
    deps.cache.put({
      site,
      merchantId: paid.merchant_id,
      receiptId: paid.receipt_id,
      jwt: paid.receipt,
      scope: paid.scope,
      resource: paid.resource,
      unitQuota: paid.unit_quota,
      remaining: paid.unit_quota,
      expiresAt: Date.parse(paid.expires_at),
      amountUsd,
      payer: deps.payerAddress,
    });
    const response = await send(paid.receipt);
    if (response.status === 402)
      throw new Aifp1ReceiptRejectedError("Gateway rejected paid receipt; recover existing purchase");
    deps.onPaid?.({ merchantId: paid.merchant_id, amountUsd, txRef: result.hash, receiptId: paid.receipt_id });
    return response;
  } catch (error) {
    throw new Aifp1PayError(
      error instanceof Error ? error.message : "Receipt recovery required",
      result.hash,
      quote.quote_id,
      recovery
    );
  }
}
