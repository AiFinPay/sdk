/** AIFP-1 wire shapes: challenge, quote, native settlement and pay result. */
import { type V14SettlementCall } from "../settlement/evm.js";
import { type SolanaV14SettlementCall } from "../settlement/solana.js";
import { type AccountV14NativeSettlement, type AccountV14SettlementCall } from "../settlement/account/types.js";

// ── Wire shapes (mirrors of the server; do not invent fields) ─────────────

export type Aifp1Scope = "exact" | "prefix" | "merchant";

/** The 402 body — routes/gateway.js payChallenge(). */
export interface Aifp1Challenge {
  error: string; // "AIFP-402"
  protocol: string; // "AIFP-1"
  detail?: string;
  merchant_id: string;
  resource: string; // the merchant-relative path, no slug
  unit_weight: number; // billing units this route costs per call
  base_unit_price_usd?: string;
  /** Smallest batch in billing units, when the 402 states it that way. */
  min_units?: number;
  /** Smallest batch in calls at unit_weight (@aifinpay/gate, backend gate). */
  min_requests?: number;
  how_to_pay?: string[];
  scopes?: { note?: string; examples?: string[] };
}

/** POST /v1/quote 200 body — routes/aifp.js (`used` is stripped server-side). */
export interface Aifp1Quote {
  quote_id: string;
  payer?: string;
  /** Protocol fee in bps the quote was priced under; must agree with fee_policy.treasury_bps. */
  fee_bps?: number | null;
  fee_policy?: { id?: string; route?: string | null; treasury_bps?: number; creator_bps?: number } | null;
  network_mode?: "live" | "test";
  payment_authorization?: {
    scheme: "wallet-signature-v1";
    domain: string;
    max_age_seconds: number;
    signature_encoding?: string;
    public_key_required?: boolean;
  };
  merchant_id: string;
  resource: string;
  scope: Aifp1Scope;
  tier: string;
  unit_price: string;
  requests: number;
  units: number;
  unit_quota: number;
  amount: string; // batch total, USD, decimal string
  currency: string;
  accepted_assets: string[];
  accepted_chains: string[];
  pay_to: Record<string, string>;
  /** The target and calldata the receipt verifier expects for this quote. */
  settlement_call?: V14SettlementCall | SolanaV14SettlementCall | AccountV14SettlementCall;
  /** Exact stablecoin minor units; required for18dp, optional for legacy6dp. */
  token_settlement?: {
    asset: string;
    token: string;
    decimals: number;
    total_units: string;
    merchant_units: string;
    protocol_fee_units: string;
    creator_units: string;
    settlement_semantics: "gross-inclusive";
  };
  /** Native gross settlement in the selected chain currency, when backend readiness permits. */
  native_settlement?: Aifp1EvmNativeSettlement | Aifp1SolanaNativeSettlement | AccountV14NativeSettlement;
  settlement: {
    batch_units: string;
    total_units: string;
    gross_units: string;
    payer_total_units: string;
    merchant_units: string;
    protocol_fee_units: string;
    creator_units: string;
    /** Canonical form, or the backend's retained legacy breakdown (not an extra fee). */
    fee_on_top: false | { provider: string; treasury: string; creator: string };
    settlement_semantics?: "gross-inclusive";
  };
  nonce: string;
  expires_at: string;
}

export interface Aifp1EvmNativeSettlement {
  asset: string;
  decimals: number;
  rate_usd: string;
  rate_fixed_at?: string;
  total_wei: string;
  gross_wei?: string;
  payer_total_wei?: string;
  merchant_wei: string;
  treasury_wei: string;
  creator_wei: string;
  valid_until?: number | string;
  settlement_semantics?: "gross-inclusive";
}
export interface Aifp1SolanaNativeSettlement {
  asset: "SOL";
  decimals: 9;
  rate_usd: string;
  rate_fixed_at?: string;
  total_lamports: string;
  merchant_lamports: string;
  treasury_lamports: string;
  creator_lamports: string;
  valid_until?: number | string;
  settlement_semantics: "gross-inclusive";
}

/**
 * A one-object, human-and-LLM-readable summary of what a quote actually buys.
 *
 * The raw quote answers "1.06 POL" and leaves the agent — or the person reading
 * over its shoulder — to work out FOR WHAT. That is the gap an agent-flow audit
 * flagged: a payment prompt that states an amount without the terms is a prompt
 * a careful agent should refuse, and a careless one over-pays on. Every field
 * here already exists in the quote; this just assembles them into the sentence
 * a reasonable payer needs before signing.
 */
export interface QuoteSummary {
  /** One line, safe to show a user or feed an LLM: what, how much, how many, until when. */
  headline: string;
  amount_usd: string;
  /** The on-chain figure and its asset, when the quote is settled natively. */
  pay: { amount: string; asset: string } | null;
  /** How many requests this batch covers, and each request's weight. */
  requests: number;
  unit_quota: number;
  /** WHERE the batch may be spent — the single most misread field (see the
   *  wildcard bug): "exact" buys one path, "prefix" buys a subtree. */
  scope: Aifp1Scope;
  resource: string;
  /** When the quote stops being settleable. */
  expires_at: string;
  /** The protocol fee, stated up front. */
  fee_bps: number | null;
}

export function describeQuote(q: Aifp1Quote): QuoteSummary {
  const ns = q.native_settlement;
  const pay = ns
    ? {
        amount: formatUnits(
          "total_lamports" in ns ? ns.total_lamports : "total_units" in ns ? ns.total_units : ns.total_wei,
          ns.decimals
        ),
        asset: ns.asset,
      }
    : null;

  // Fee as basis points, from the split the quote already carries. Stated so the
  // agent sees the rate, not just the total — the same reason the 402 does.
  let feeBps: number | null = null;
  try {
    const total = BigInt(q.settlement.gross_units);
    const merchant = BigInt(q.settlement.merchant_units);
    if (total > 0n) feeBps = Number(((total - merchant) * 10000n) / total);
  } catch {
    /* leave null rather than guess */
  }

  const where =
    q.scope === "merchant"
      ? `anything on ${q.merchant_id}`
      : q.scope === "prefix"
        ? `any path under ${q.resource}`
        : q.resource;

  const payPart = pay ? `${pay.amount} ${pay.asset}` : `$${q.amount}`;
  const headline =
    `Pay ${payPart} ($${q.amount}) for ${q.requests} request${q.requests === 1 ? "" : "s"} ` +
    `to ${where}` +
    (feeBps != null ? ` (incl. ${(feeBps / 100).toFixed(2)}% fee)` : "") +
    `, valid until ${q.expires_at}.`;

  return {
    headline,
    amount_usd: q.amount,
    pay,
    requests: q.requests,
    unit_quota: q.unit_quota,
    scope: q.scope,
    resource: q.resource,
    expires_at: q.expires_at,
    fee_bps: feeBps,
  };
}

/** wei/lamports → a decimal string with the asset's own decimals, no float. */
function formatUnits(raw: string, decimals: number): string {
  const n = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const whole = n / base;
  const frac = (n % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Optional signed settlement presentation; absent on older receipts.
 * Unknown chain evidence is omitted. These types do not verify a JWT or
 * make a bearer receipt non-transferable. */
export interface CryptoPaymentMetadata {
  schema: "aifp.crypto-payment.v1";
  method: {
    rail: "onchain";
    family: "evm" | "solana" | "aptos" | "near";
    chain: string;
    network_mode: "test" | "live";
    asset?: string;
    network?: string;
    chain_id?: number | string;
    token_address?: string;
    decimals?: number;
    native?: boolean;
  };
  parties: {
    payer: string;
    merchant_id: string;
    merchant_address?: string;
  };
  purchase: {
    resource: string;
    scope: Aifp1Scope;
    unit_quota: number;
    requests?: number;
  };
  /** Catalog valuation, distinct from the chain amounts below. */
  valuation: { amount: string; currency: string };
  transaction: {
    tx_ref: string;
    quote_id?: string;
    payment_id?: string;
    route_id?: string;
    contract?: string;
    program?: string;
    /** Exact unsigned integer string. */
    block_number?: string;
    block_hash?: string;
    event_index?: number;
    /** Verified settlement time in Unix seconds, when available. */
    settled_at?: number;
  };
  /** Exact unsigned integer strings in the asset's smallest unit. */
  amounts?: {
    gross_base_units?: string;
    merchant_base_units?: string;
    treasury_base_units?: string;
    creator_base_units?: string;
  };
  /** Quoted policy, not evidence of an actual fee split. */
  fee_policy?: { policy_id?: string; quoted_bps?: number };
}

/** POST /v1/pay 200 body — routes/aifp.js. */
export interface Aifp1PayResult {
  /** Also included in the signed receipt when supplied by the issuer. */
  payment?: CryptoPaymentMetadata;
  network?: string;
  program?: string;
  receipt_id: string;
  receipt: string; // the bearer JWT
  status: string; // "settled"
  tx_ref: string;
  merchant_id: string;
  resource: string;
  scope: Aifp1Scope;
  amount: string;
  currency: string;
  quota: number;
  unit_quota: number;
  asset: string;
  chain: string;
  settled_at: string;
  expires_at: string;
  policy_exceeded?: boolean;
  policy_reason?: string;
}
