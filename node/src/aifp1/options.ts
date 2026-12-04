/** aifp1Fetch options, dependencies, defaults and flow events. */
import { type PaymentChain } from "../config/paymentChains.js";
import type { SpendLedgerBinding, QuoteAdmission } from "../agent/spendLedger.js";
import { type SolanaV14SettlementCall, type SolanaV14Prepared, type SolanaV14Plan } from "../settlement/solana.js";
import type { SolanaNetwork } from "../generated/solanaV14Deployments.generated.js";
import {
  type AccountV14Family,
  type AccountV14Network,
  type AccountV14Pin,
  type AccountV14Prepared,
} from "../settlement/account/types.js";
import { type AccountV14Plan } from "../settlement/account/execute.js";
import type { SdkEnvironment } from "../deployments/evm.js";
import { type AgentFramework } from "../agent/base.js";
import { Aifp1ReceiptCache } from "./receiptCache.js";
import { Aifp1AccountPaymentRecovery, Aifp1PaymentRecovery, Aifp1SolanaPaymentRecovery } from "./recovery.js";
import { prefixHint } from "./scope.js";
import { Aifp1Challenge, Aifp1Quote, Aifp1Scope } from "./types.js";

// ── Options ───────────────────────────────────────────────────────────────

export type Aifp1V14Chain = PaymentChain;

export interface Aifp1FetchOptions {
  /** Explicit reporting.v2 capability. Sent only to canonical first-party
   * /v1/quote, in memory; never pay/auth/access/journal/recovery authority. */
  reportingToken?: string;
  /** Solana is explicitly owner-authorized; cannot coexist with EVM v14.
   * maxFeeLamports includes transaction fees AND nonce/ATA account rent. */
  solanaV14?: {
    environment: SdkEnvironment;
    network: SolanaNetwork;
    asset?: string;
    maxFeeLamports: bigint;
    onPrepared: (payment: Aifp1SolanaPaymentRecovery) => Promise<void>;
  };
  /** Aptos or NEAR native v1.4, explicitly owner-authorized; excludes the other families.
   * maxFeeUnits is in octas or yoctoNEAR. rpcUrl is the owner's node, and no value has a default. */
  accountV14?: {
    family: AccountV14Family;
    environment: SdkEnvironment;
    network: AccountV14Network;
    rpcUrl: string;
    maxFeeUnits: bigint;
    onPrepared: (payment: Aifp1AccountPaymentRecovery) => Promise<void>;
  };
  /** Explicit native v1.4 authorization. Deployment/signer pins come from the
   * SDK registry, never from a merchant response. The journal must be durable
   * before broadcast; a prepared transaction must be recovered, never replaced. */
  v14?: {
    /** Independently selected payment chain. Defaults to Polygon; never inferred from a quote. */
    chain?: Aifp1V14Chain;
    /**
     * Native currency (POL/ETH), or a stablecoin pinned for the selected chain.
     * Defaults to native. Stablecoins need no nativeUsdPrice; maxGasWei covers
     * approval and settlement. On Base it includes buffered L1/operator fee
     * estimates, which can change before inclusion and are not a consensus cap.
     */
    asset?: string;
    maxGasWei: bigint;
    onPrepared: (payment: Aifp1PaymentRecovery & { serializedTransaction: `0x${string}` }) => Promise<void>;
  };

  /** Independent native/USD observation from the caller's trusted price source,
   * never copied from the payment quote. POL/USD on Polygon, ETH/USD on Base.
   * Required for native v1.4 payments; <=60s old. */
  nativeUsdPrice?: { usd: number; observedAtMs: number } | (() => Promise<{ usd: number; observedAtMs: number }>);
  /**
   * How wide a batch to buy. Default "prefix" — see the comment on
   * resolveScope() for why the default is not "exact".
   */
  scope?: Aifp1Scope;
  /** Override the resource the batch is scoped to (ignored for "merchant"). */
  resource?: string;
  /** Billing units to prepay. Default: the minimum batch the 402 advertises (see defaultUnitsFor). */
  units?: number;
  /** Maximum quoted batch cost in USD; only tightens the agent's budget caps. */
  maxAmountUsd?: number;
  /** Where /v1/quote and /v1/pay live. Default https://api.aifinpay.io */
  apiBaseUrl?: string;
  /** Per-API request deadline, including the body. Default 15 seconds. */
  apiTimeoutMs?: number;
  /** Independently configured receipt issuer. Defaults to https://api.aifinpay.io. */
  paymentIssuer?: string;
  /**
   * Gateway origins this client will settle against. Defaults to
   * DEFAULT_GATEWAY_ORIGINS — set it only for a self-hosted gateway, and
   * never to a host you do not control the paywall of.
   */
  gatewayOrigins?: readonly string[];
  /**
   * "gateway" strips the hosted merchant slug (default). "direct" uses the
   * full URL pathname and probes for the merchant before reusing a receipt.
   * Direct origins must still be explicitly trusted through gatewayOrigins.
   */
  resourcePathMode?: "gateway" | "direct";
  /**
   * The merchant_id this call may pay. A 402 naming any other is refused
   * before quoting, whatever the site's pin says; paying re-pins the site.
   */
  expectedMerchantId?: string;
  /**
   * Pay a gateway site's current merchant although the site was first paid as
   * another one; paying re-pins the site. Off by default, because the 402 that
   * names the merchant is unauthenticated.
   */
  allowMerchantChange?: boolean;
  /** Value for the AIFP-Agent-Id header; defaults to the agent's EVM address. */
  agentId?: string;
  /**
   * AIFP-Agent-Framework for this call, replacing the agent's `framework`
   * option — for a host that learns its AI client after constructing the agent.
   * Read by AiFinPayAgent.fetchPaid/recoverPaidPayment; the low-level
   * aifp1Fetch/recoverAifp1Payment send `deps.framework`/`signer.framework`.
   */
  framework?: AgentFramework;
  /** How long to keep retrying /v1/pay while the chain catches up (AIFP-425). */
  settlementConfirmMs?: number;
  /** Synchronous progress hook; events carry no URL, address, id or amount, and a throw is ignored. */
  onFlowEvent?: (event: Aifp1FlowEvent) => void;
}

export type Aifp1FlowEvent =
  | { type: "challenge_received"; direct: boolean }
  | { type: "receipt_cache"; hit: boolean }
  | { type: "quote_refused" | "pay_refused"; status: number; reason?: string };

export function emitFlowEvent(hook: Aifp1FetchOptions["onFlowEvent"], event: Aifp1FlowEvent): void {
  try {
    // An async hook's rejection must not become an unhandled one.
    void Promise.resolve(hook?.(event) as unknown).catch(() => {});
  } catch {
    // A hook cannot change the payment flow.
  }
}

/** A refusal's `error` code, only when it cannot carry an address or other identifier. */
export function refusalEvent(type: "quote_refused" | "pay_refused", status: number, text: string): Aifp1FlowEvent {
  let reason: unknown;
  try {
    reason = JSON.parse(text)?.error;
  } catch {
    /* not JSON */
  }
  return typeof reason === "string" && /^(?:[a-z][a-z0-9_]{0,47}|AIFP-\d{3})$/.test(reason)
    ? { type, status, reason }
    : { type, status };
}

/** Fallback batch value in USD when a 402 states no minimum; the server answers 400 naming its real minimum. */
const DEFAULT_BATCH_USD = 0.02;
/** Used only when a 402 states neither a minimum nor base_unit_price_usd: $0.02 at $0.0005. */
const FALLBACK_UNITS = 40;

const positiveInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** Units for a default batch: the 402's advertised minimum, else about DEFAULT_BATCH_USD worth. */
export function defaultUnitsFor(
  challenge: Partial<Pick<Aifp1Challenge, "base_unit_price_usd" | "min_units" | "min_requests" | "unit_weight">>
): number {
  const minUnits = positiveInt(challenge.min_units);
  if (minUnits !== undefined) return minUnits;
  const minRequests = positiveInt(challenge.min_requests);
  const weight = positiveInt(challenge.unit_weight) ?? 1;
  if (minRequests !== undefined && Number.isSafeInteger(minRequests * weight)) return minRequests * weight;
  const base = Number(challenge.base_unit_price_usd);
  if (!Number.isFinite(base) || base <= 0) return FALLBACK_UNITS;
  return Math.max(1, Math.ceil(DEFAULT_BATCH_USD / base));
}
export const DEFAULT_API_BASE = "https://api.aifinpay.io";
export const DEFAULT_SETTLEMENT_CONFIRM_MS = 60_000;

/**
 * Which scope to buy, and why the default is "prefix".
 *
 * The server's default is "exact" — one path per batch — because that is what
 * every pre-scope client sent and back-compat had to hold. It is the right
 * shape for an API an agent hammers, and the wrong one for everything else:
 * each distinct URL then needs its own quote, its own on-chain settlement and
 * its own minimum batch, so an agent reading a hundred articles pays a hundred
 * minimum batches for $0.01 of content and burns a hundred transactions' gas. A client
 * that inherits the server's default inherits that bill, so this one does not.
 *
 * "prefix" over "merchant" is the deliberate part. Both cost exactly the same
 * — scope decides *where* units may be spent, never how many a call costs
 * (aifp/scope.js) — so the trade is not money, it is blast radius: the receipt
 * is a bearer JWT, and a merchant-scoped one is the agent's entire prepaid
 * balance with that merchant in a single token. "prefix" buys the case that
 * was actually ruinous (crawling one section of a site) while keeping the
 * token bound to the section we were refused on. It is also the server's own
 * suggestion — prefixHint() is what the 402's `scopes.examples` offers.
 *
 * Note that prefixHint collapses a single-segment path to "/", i.e. the whole
 * site, so the shallow-crawl case is covered by one batch anyway.
 *
 * Pass `scope: "merchant"` when the agent is crawling across sections and the
 * round-trips matter more than the blast radius.
 */
export function resolveScope(
  opts: Aifp1FetchOptions,
  challenge: Aifp1Challenge
): { scope: Aifp1Scope; resource: string | undefined } {
  const scope = opts.scope ?? "prefix";
  if (scope === "merchant") return { scope, resource: undefined }; // server stores "*"
  if (opts.resource) return { scope, resource: opts.resource };
  return {
    scope,
    resource: scope === "prefix" ? prefixHint(challenge.resource) : challenge.resource,
  };
}

// ── The driver ────────────────────────────────────────────────────────────

/**
 * Everything the flow needs that is not the AIFP-1 protocol itself. The
 * settlement and the budget hooks are AiFinPayAgent's; splitting them out is
 * what lets the protocol be tested without a chain.
 */
export interface Aifp1Deps {
  walletIdentity?: string;
  /** Independently configured RPC/owner limits, never recovered from the journal. */
  quoteOwnerContext?: string;
  beginQuoteAdmission?(
    binding: SpendLedgerBinding,
    context: string,
    create: () => Promise<{ requestBody: string; statement: string }>
  ): Promise<QuoteAdmission>;
  adoptQuoteAdmission?(id: string, binding: SpendLedgerBinding, context: string, quoteJson: string): Promise<void>;
  closeQuoteAdmission?(
    id: string,
    binding: SpendLedgerBinding,
    context: string,
    terminal: "not-admitted" | "expired-unbroadcast",
    quoteJson?: string
  ): Promise<void>;
  verifyHistoricalSolanaQuote?(
    call: SolanaV14SettlementCall,
    auth: NonNullable<Aifp1FetchOptions["solanaV14"]>,
    orderId: string
  ): Promise<void>;
  prepareSolana?(
    call: SolanaV14SettlementCall,
    authorization: NonNullable<Aifp1FetchOptions["solanaV14"]>,
    orderId: string,
    feeBps: number
  ): Promise<SolanaV14Plan>;
  settleSolana?(plan: SolanaV14Plan, onPrepared: (tx: SolanaV14Prepared) => Promise<void>): Promise<SolanaV14Prepared>;
  prepareAccount?(
    quote: Aifp1Quote,
    authorization: NonNullable<Aifp1FetchOptions["accountV14"]>,
    pin: AccountV14Pin
  ): Promise<AccountV14Plan>;
  settleAccount?(
    plan: AccountV14Plan,
    onPrepared: (tx: AccountV14Prepared) => Promise<void>
  ): Promise<AccountV14Prepared>;
  /** Current key of an Aptos or NEAR payer, as /v1/pay expects it. */
  paymentPublicKey?: string;
  fetchImpl: typeof fetch;
  cache: Aifp1ReceiptCache;
  /** AIFP-Agent-Id / agent_id — a 0x address, or agent policies cannot key on it. */
  agentId: string;
  /** AIFP-Agent-Framework on every request of the flow; unset sends no header. */
  framework?: AgentFramework;
  /** Actual settlement wallet, independent of any display/agent identifier. */
  payerAddress: string;
  signPaymentAuthorization(message: string): Promise<string>;
  /**
   * Settle one canonical v1.4 gross amount, returning a hash whose transaction
   * was included AND succeeded. Implementations must independently verify the
   * deployment/runtime profile before signing.
   */
  settle(p: {
    merchantWallet: `0x${string}`;
    grossWei: bigint;
    merchantWei: bigint;
    treasuryWei: bigint;
    creatorWei: bigint;
    validUntil: bigint;
    orderId: string;
    /** AIFP-1 fee the quote stated; the live route profile must match it. */
    feeBps: number;
    settlementCall?: Aifp1Quote["settlement_call"];
    /** The token a stablecoin purchase was authorized in; omitted = native. */
    token?: `0x${string}`;
    onPrepared?: (tx: { hash: `0x${string}`; serializedTransaction: `0x${string}` }) => Promise<void>;
  }): Promise<`0x${string}`>;
  /** Per-call cap. false ⇒ the caller asked to skip rather than throw. */
  checkPerCall(usd: number): boolean;
  /** Daily cap. "skip" ⇒ drop the call; a string is a reservation to resolve. */
  reserveDaily(usd: number, binding?: SpendLedgerBinding, admissionId?: string): Promise<string | null | "skip">;
  commit(reservationId: string, usd: number): Promise<void>;
  release(reservationId: string): Promise<void>;
  prepareReservation?(id: string, txRef: string, binding: SpendLedgerBinding): Promise<void>;
  assertReservation?(id: string, txRef: string, binding: SpendLedgerBinding): Promise<void>;
  completeReservation?(id: string, txRef: string, binding: SpendLedgerBinding): Promise<void>;
  finalizeFailedReservation?(id: string, txRef: string, binding: SpendLedgerBinding, feeUsd: number): Promise<void>;
  onPaid?(info: { merchantId: string; amountUsd: number; txRef: string; receiptId: string }): void;
}
