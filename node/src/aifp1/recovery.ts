/** Recovering an AIFP-1 payment whose receipt was not delivered. */
import { keccak256 } from "viem";
import { type V14SettlementCall } from "../settlement/evm.js";
import type { SpendLedgerBinding } from "../agent/spendLedger.js";
import {
  solanaV14Inventory,
  assertPreparedSolanaV14Recovery,
  readSolanaV14FinalizedFailure,
  solanaLamportCostUsd,
  type SolanaV14Rpc,
  type SolanaV14SettlementCall,
  type SolanaV14Prepared,
} from "../settlement/solana.js";
import type { SolanaNetwork } from "../generated/solanaV14Deployments.generated.js";
import {
  type AccountV14Family,
  type AccountV14Network,
  type AccountV14Prepared,
  type AccountV14SettlementCall,
} from "../settlement/account/types.js";
import {
  accountV14CostUsd,
  assertPreparedAccountV14Recovery,
  readAccountV14Revert,
} from "../settlement/account/execute.js";
import { accountV14Family, accountV14InventoryPin } from "../settlement/account/quote.js";
import { type AccountV14Rpc } from "../settlement/account/rpc.js";
import type { SdkEnvironment } from "../deployments/evm.js";
import { type AgentFramework } from "../agent/base.js";
import { Aifp1AccountRevertedError, Aifp1FinalizedFailureError, Aifp1PayError, Aifp1QuoteError } from "./errors.js";
import { Aifp1FetchOptions, Aifp1V14Chain } from "./options.js";
import { submitPayment } from "./pay.js";
import { authorizedV14Chain } from "./quote.js";
import { Aifp1PayResult, Aifp1Quote } from "./types.js";

/** Public settlement context; contains no private key or authorization signature. */
export interface Aifp1EvmPaymentRecovery {
  family?: "evm";
  apiBaseUrl: string;
  quote: Aifp1Quote;
  txRef: `0x${string}`;
  asset: string;
  /** Trusted payment chain saved before broadcast; omitted legacy journals mean Polygon. */
  chain?: Aifp1V14Chain;
  paymentIssuer?: string;
  /** Local budget identity; never an amount, cap or server-selected ledger path. */
  budgetReservationId?: string;
  /** Version2 binds the independent cross-family wallet identity. */
  budgetBindingVersion?: 2;
  serializedTransaction?: `0x${string}`;
}

export interface Aifp1SolanaPaymentRecovery extends Omit<
  Aifp1EvmPaymentRecovery,
  "family" | "chain" | "txRef" | "serializedTransaction"
> {
  family: "solana";
  chain: "solana";
  txRef: string;
  solana: SolanaV14Prepared;
  /** Locally validated gross plus fresh fee/rent cost; never recovery authority. */
  reservedAmountUsd: number;
  admissionSolUsdPrice: string;
  maxFeeLamports: string;
  transactionFeeLamports: string;
}
export interface Aifp1AccountPaymentRecovery extends Omit<
  Aifp1EvmPaymentRecovery,
  "family" | "chain" | "txRef" | "serializedTransaction"
> {
  family: AccountV14Family;
  chain: AccountV14Family;
  txRef: string;
  account: AccountV14Prepared;
  /** Locally validated gross plus the fee bound; never recovery authority. */
  reservedAmountUsd: number;
  admissionUsdPrice: string;
}
export type Aifp1PaymentRecovery = Aifp1EvmPaymentRecovery | Aifp1SolanaPaymentRecovery | Aifp1AccountPaymentRecovery;
export function isAifp1AccountRecovery(recovery: Aifp1PaymentRecovery): recovery is Aifp1AccountPaymentRecovery {
  return accountV14Family(recovery.family) !== undefined;
}
export type Aifp1SettlementChain = Aifp1V14Chain | "solana" | AccountV14Family;
export interface Aifp1PaymentSigner {
  /** Independent local identity shared by all rails; never copied from a journal. */
  walletIdentity?: string;
  payerAddress: string;
  signPaymentAuthorization(message: string): Promise<string>;
  fetchImpl?: typeof fetch;
  /** Sent as AIFP-Agent-Framework on /v1/pay; unset sends no header. */
  framework?: AgentFramework;
  assertReservation?(id: string, txRef: string, binding: SpendLedgerBinding): Promise<void>;
  completeReservation?(id: string, txRef: string, binding: SpendLedgerBinding): Promise<void>;
  finalizeFailedReservation?(id: string, txRef: string, binding: SpendLedgerBinding, feeUsd: number): Promise<void>;
  solanaRpc?: SolanaV14Rpc;
  accountRpc?: AccountV14Rpc;
  /** Current key of an Aptos or NEAR payer, as /v1/pay expects it. */
  paymentPublicKey?: string;
}
export type Aifp1RecoveryOptions = Pick<
  Aifp1FetchOptions,
  "settlementConfirmMs" | "apiTimeoutMs" | "paymentIssuer" | "framework"
> & {
  solanaNetwork?: SolanaNetwork;
  solanaEnvironment?: SdkEnvironment;
  accountNetwork?: AccountV14Network;
  accountEnvironment?: SdkEnvironment;
  /** Reads the saved transaction's outcome; never sends one. */
  accountRpcUrl?: string;
};

/** Exact owner/quote binding for a locally selected capped v1.4 payment. */
export function paymentBudgetBinding(
  payment: Pick<Aifp1PaymentRecovery, "apiBaseUrl" | "paymentIssuer" | "quote" | "chain" | "asset"> & {
    admissionSolUsdPrice?: string;
    maxFeeLamports?: string;
    transactionFeeLamports?: string;
    admissionUsdPrice?: string;
    maxFeeUnits?: string;
  },
  payer: string,
  walletIdentity?: string
): SpendLedgerBinding {
  const family = accountV14Family(payment.chain);
  if (family) {
    const account = payment.quote.settlement_call as AccountV14SettlementCall;
    if (account?.splitter_version !== "1.4" || account.chain !== family)
      throw new Aifp1QuoteError("Bound budgets require the original v1.4 call");
    return {
      apiBaseUrl: payment.apiBaseUrl.replace(/\/+$/, ""),
      paymentIssuer: payment.paymentIssuer ?? "https://api.aifinpay.io",
      payer,
      ...(walletIdentity ? { walletIdentity } : {}),
      ...(payment.admissionUsdPrice !== undefined
        ? { accountAdmissionRateUsd: payment.admissionUsdPrice, accountMaxFeeUnits: payment.maxFeeUnits }
        : {}),
      merchantId: payment.quote.merchant_id,
      scope: payment.quote.scope,
      resource: payment.quote.resource,
      networkMode: payment.quote.network_mode ?? "live",
      chain: `${family}:${account.network}:${account.contract}:${account.runtime_code_hash}`,
      asset: payment.asset,
      token: account.args.quote.token,
      grossAmount: account.args.quote.gross_amount,
      quoteId: payment.quote.quote_id,
    };
  }
  const call = payment.quote.settlement_call as V14SettlementCall | SolanaV14SettlementCall;
  if (call?.splitter_version !== "1.4") throw new Aifp1QuoteError("Bound budgets require the original v1.4 call");
  return {
    apiBaseUrl: payment.apiBaseUrl.replace(/\/+$/, ""),
    paymentIssuer: payment.paymentIssuer ?? "https://api.aifinpay.io",
    payer: payment.chain === "solana" ? payer : payer.toLowerCase(),
    ...(walletIdentity ? { walletIdentity } : {}),
    ...(payment.chain === "solana" && payment.admissionSolUsdPrice !== undefined
      ? {
          solanaAdmissionRateUsd: payment.admissionSolUsdPrice,
          solanaMaxFeeLamports: payment.maxFeeLamports,
          solanaTransactionFeeLamports: payment.transactionFeeLamports,
        }
      : {}),
    merchantId: payment.quote.merchant_id,
    scope: payment.quote.scope,
    resource: payment.quote.resource,
    networkMode: payment.quote.network_mode ?? "live",
    chain:
      payment.chain === "solana"
        ? `solana:${(call as SolanaV14SettlementCall).network}:${call.contract}:${(call as SolanaV14SettlementCall).idl_sha256}`
        : authorizedV14Chain(payment.chain as Aifp1V14Chain | undefined),
    asset: payment.asset,
    token: payment.chain === "solana" ? call.args.quote.token : call.args.quote.token.toLowerCase(),
    grossAmount: call.args.quote.grossAmount,
    quoteId: payment.quote.quote_id,
  };
}

/** Recover an already settled payment. Never sends an on-chain transaction. */
export function recoverAifp1Payment(
  recovery: Aifp1PaymentRecovery,
  signer: Aifp1PaymentSigner,
  options: Aifp1RecoveryOptions = {}
): Promise<Aifp1PayResult> {
  if (isAifp1AccountRecovery(recovery)) return recoverAccountPayment(recovery, signer, options);
  if (recovery.family === "solana") {
    const call = recovery.quote.settlement_call as SolanaV14SettlementCall;
    if (!options.solanaNetwork || !options.solanaEnvironment)
      throw new Aifp1QuoteError("Solana recovery requires independent owner environment/network");
    const d = solanaV14Inventory(options.solanaEnvironment, options.solanaNetwork);
    assertPreparedSolanaV14Recovery(call, recovery.solana, d, signer.payerAddress, recovery.quote.quote_id);
    if (
      recovery.chain !== "solana" ||
      recovery.txRef !== recovery.solana.hash ||
      call.asset !== recovery.asset ||
      recovery.quote.payer !== signer.payerAddress ||
      recovery.quote.accepted_chains.join() !== "solana" ||
      recovery.quote.accepted_assets.join() !== recovery.asset
    )
      throw new Aifp1QuoteError("Solana recovery purchase mismatch");
    return (async () => {
      const binding = paymentBudgetBinding(
        recovery,
        signer.payerAddress,
        recovery.budgetBindingVersion === 2 ? signer.walletIdentity : undefined
      );
      if (recovery.budgetReservationId !== undefined) {
        if (!signer.assertReservation || !signer.completeReservation)
          throw new Aifp1QuoteError("Original bound ledger hooks required");
        await signer.assertReservation(recovery.budgetReservationId, recovery.txRef, binding);
      }
      if (signer.solanaRpc && signer.finalizeFailedReservation && recovery.budgetReservationId !== undefined) {
        let fee: bigint | null;
        try {
          solanaLamportCostUsd(0n, recovery.admissionSolUsdPrice);
          if (
            !/^(?:0|[1-9][0-9]*)$/.test(recovery.transactionFeeLamports) ||
            !/^[1-9][0-9]*$/.test(recovery.maxFeeLamports)
          )
            throw new Aifp1QuoteError("Original fee cap metadata is required");
          fee = await readSolanaV14FinalizedFailure(call, recovery.solana, {
            rpc: signer.solanaRpc,
            deployment: d,
            payer: signer.payerAddress,
            orderId: recovery.quote.quote_id,
            transactionFeeLamports: BigInt(recovery.transactionFeeLamports),
            maxFeeLamports: BigInt(recovery.maxFeeLamports),
          });
        } catch (error) {
          throw new Aifp1PayError(
            error instanceof Error ? error.message : "Failure proof is incomplete; retain original reservation",
            recovery.txRef,
            recovery.quote.quote_id,
            recovery
          );
        }
        if (fee !== null) {
          const feeUsd = solanaLamportCostUsd(fee, recovery.admissionSolUsdPrice);
          try {
            await signer.finalizeFailedReservation(recovery.budgetReservationId, recovery.txRef, binding, feeUsd);
          } catch (error) {
            throw new Aifp1PayError(
              error instanceof Error ? error.message : "Canonical failure fee journal requires reconciliation",
              recovery.txRef,
              recovery.quote.quote_id,
              recovery
            );
          }
          throw new Aifp1FinalizedFailureError(recovery, feeUsd, fee);
        }
      }
      const paid = await submitPayment(
        { ...signer, agentId: signer.payerAddress, fetchImpl: signer.fetchImpl ?? fetch },
        recovery.apiBaseUrl,
        recovery.quote,
        recovery.txRef,
        recovery.asset,
        "solana",
        { paymentIssuer: recovery.paymentIssuer, ...options }
      );
      if (recovery.budgetReservationId !== undefined)
        await signer.completeReservation!(recovery.budgetReservationId, recovery.txRef, binding);
      return paid;
    })();
  }
  const chain = authorizedV14Chain(recovery.chain);
  const call = recovery.quote.settlement_call;
  if (call?.splitter_version !== "1.4") {
    throw new Aifp1QuoteError(`Recovery on ${chain} requires the original v1.4 settlement call`);
  }
  if (
    call.chain !== chain ||
    call.asset !== recovery.asset ||
    recovery.quote.accepted_chains.length !== 1 ||
    recovery.quote.accepted_chains[0] !== chain ||
    !recovery.quote.accepted_assets.includes(recovery.asset)
  ) {
    throw new Aifp1QuoteError("recovery chain or asset disagrees with the saved purchase");
  }
  if (recovery.budgetReservationId !== undefined) {
    if (
      typeof recovery.budgetReservationId !== "string" ||
      !recovery.budgetReservationId ||
      !/^0x(?:[0-9a-fA-F]{2})+$/.test(recovery.serializedTransaction ?? "") ||
      keccak256(recovery.serializedTransaction!) !== recovery.txRef ||
      !signer.assertReservation ||
      !signer.completeReservation
    ) {
      throw new Aifp1QuoteError("Bound budget recovery requires the original signed bytes and ledger hooks");
    }
    const binding = paymentBudgetBinding(
      recovery,
      signer.payerAddress,
      recovery.budgetBindingVersion === 2 ? signer.walletIdentity : undefined
    );
    return (async () => {
      await signer.assertReservation!(recovery.budgetReservationId!, recovery.txRef, binding);
      const paid = await submitPayment(
        { ...signer, agentId: signer.payerAddress, fetchImpl: signer.fetchImpl ?? fetch },
        recovery.apiBaseUrl,
        recovery.quote,
        recovery.txRef,
        recovery.asset,
        chain,
        { paymentIssuer: recovery.paymentIssuer, ...options }
      );
      await signer.completeReservation!(recovery.budgetReservationId!, recovery.txRef, binding);
      return paid;
    })();
  }
  return submitPayment(
    { ...signer, agentId: signer.payerAddress, fetchImpl: signer.fetchImpl ?? fetch },
    recovery.apiBaseUrl,
    recovery.quote,
    recovery.txRef,
    recovery.asset,
    chain,
    { paymentIssuer: recovery.paymentIssuer, ...options }
  );
}

async function recoverAccountPayment(
  recovery: Aifp1AccountPaymentRecovery,
  signer: Aifp1PaymentSigner,
  options: Aifp1RecoveryOptions
): Promise<Aifp1PayResult> {
  if (!options.accountNetwork || !options.accountEnvironment)
    throw new Aifp1QuoteError("Account chain recovery requires independent owner environment/network");
  const pin = accountV14InventoryPin(recovery.family, options.accountEnvironment, options.accountNetwork);
  assertPreparedAccountV14Recovery(recovery.quote, recovery.account, pin, signer.payerAddress);
  if (recovery.chain !== recovery.family || recovery.txRef !== recovery.account.hash || recovery.asset !== pin.asset)
    throw new Aifp1QuoteError("Account chain recovery purchase mismatch");
  if (signer.paymentPublicKey !== recovery.account.publicKey)
    throw new Aifp1QuoteError("Account chain recovery key is not this wallet's");
  const binding = paymentBudgetBinding(
    { ...recovery, admissionUsdPrice: recovery.admissionUsdPrice, maxFeeUnits: recovery.account.maxFeeUnits },
    signer.payerAddress,
    recovery.budgetBindingVersion === 2 ? signer.walletIdentity : undefined
  );
  if (recovery.budgetReservationId === undefined || !signer.assertReservation || !signer.completeReservation)
    throw new Aifp1QuoteError("Original bound ledger hooks required");
  await signer.assertReservation(recovery.budgetReservationId, recovery.txRef, binding);
  if (signer.accountRpc) {
    let fee: bigint | null;
    try {
      fee = await readAccountV14Revert(
        signer.accountRpc,
        recovery.account,
        signer.payerAddress,
        BigInt(recovery.account.maxFeeUnits)
      );
    } catch (error) {
      throw new Aifp1PayError(
        error instanceof Error ? error.message : "Revert proof is incomplete; retain original reservation",
        recovery.txRef,
        recovery.quote.quote_id,
        recovery
      );
    }
    if (fee !== null) {
      const feeUsd = accountV14CostUsd(fee, pin.decimals, recovery.admissionUsdPrice);
      if (!signer.finalizeFailedReservation)
        throw new Aifp1PayError(
          "Proven revert requires ledger reconciliation",
          recovery.txRef,
          recovery.quote.quote_id,
          recovery
        );
      await signer.finalizeFailedReservation(recovery.budgetReservationId, recovery.txRef, binding, feeUsd);
      throw new Aifp1AccountRevertedError(recovery, feeUsd, fee);
    }
  }
  const paid = await submitPayment(
    { ...signer, agentId: signer.payerAddress, fetchImpl: signer.fetchImpl ?? fetch },
    recovery.apiBaseUrl.replace(/\/+$/, ""),
    recovery.quote,
    recovery.txRef,
    recovery.asset,
    recovery.family,
    { paymentIssuer: recovery.paymentIssuer, ...options }
  );
  await signer.completeReservation(recovery.budgetReservationId, recovery.txRef, binding);
  return paid;
}
