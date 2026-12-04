/** Public option, snapshot and provider types of the unified agent. */
import { type WalletClient } from "viem";
import { type PaymentChain } from "../config/paymentChains.js";
import { type AgentOptions } from "./base.js";
import { type SpendLedger } from "./spendLedger.js";
import { type Aifp1MerchantPinStore } from "../aifp1/merchantPins.js";
import { AnyEvmChainName } from "./evmChains.js";

// ── Types ──────────────────────────────────────────────────────────────────

/** Chains a provider may accept: Solana or a v1.4 EVM payment chain. */
export type ChainId = "solana" | PaymentChain;

export interface ProviderEntry {
  name: string;
  display_name?: string;
  preferred_chain: ChainId;
  accepted_chains: ChainId[];
  price_usd: number;
  mode: "per_call" | "session" | "both";
  bridge_url: string;
  merchant_wallet: string;
  service_type?: string;
  url?: string;
}

export interface CallOptions {
  provider: string;
  cost?: number;
  chain?: ChainId;
  bridgeUrl?: string;
  body?: unknown;
  method?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface BalanceSnapshot {
  agent_balance_usd: number;
  chains: {
    solana: {
      sol: number;
      usdc: number;
      msecco_balance: number;
      network: "mainnet" | "devnet" | null;
      usdc_mint: string;
      valuation: "spot-estimate" | "test-assets-not-valued" | "unverified-owner-rpc/mainnet-mint";
    };
    polygon: {
      matic: number;
      usdc: number;
      msecco_balance: number;
    };
  };
  spend_24h_usd: number;
  budget_caps: {
    daily_usd?: number;
    per_call_usd?: number;
  };
  priced_at: number;
  /** Native price observations behind the total (env var or price feed). */
  prices: {
    pol: { usd: number; source: string };
    sol: { usd: number | null; source: string };
  };
  /** Native legs excluded from the total for lack of a price. Absent when empty. */
  unknown_legs?: ("pol" | "sol")[];
}

export interface ReputationSnapshot {
  trust_score: number;
  spend_score: number;
  tenure_days: number;
  verified: boolean;
  flags: string[];
}

export interface BudgetCaps {
  daily_usd?: number;
  per_call_usd?: number;
  /**
   * Behaviour when a cap is hit during call():
   *   "throw"  (default) — raise BudgetCapExceededError, caller decides
   *   "skip"            — call() resolves to null without paying;
   *                        useful in loops where you'd rather drop an
   *                        agent task than spike the daily envelope
   */
  on_limit_exceeded?: "throw" | "skip";
}

export interface SessionHandle {
  id: string;
  provider: string;
  chain: ChainId;
  budget_usd: number;
  spent_usd: number;
  remaining_usd: number;
  expires_at: number;
  call(body: unknown): Promise<Response>;
  close(): Promise<SessionReceipt>;
  abandon(): Promise<void>;
}

export interface SessionReceipt {
  session_id: string;
  spent_usd: number;
  refund_usd: number;
  settlement_tx: string;
  block: number | string;
}

export interface AiFinPayAgentOptions extends AgentOptions {
  /** Derive each chain key from its own versioned domain and this child index. */
  derivationIndex?: number;
  registryUrl?: string; // default: ${baseUrl}/api/providers,
  // falling back to /providers
  evmPrivateKey?: `0x${string}`; // optional override; otherwise derived/generated
  // evmWallet (inherited from AgentOptions) wins over both when provided
  /** Inject a viem wallet client for EVM message and on-chain transaction signing. */
  evmWalletClient?: WalletClient;
  budgetCaps?: BudgetCaps;
  /** Paid-call report to `${baseUrl}/api/telemetry`. Unset: on unless AIFINPAY_TELEMETRY=off|0|false|no or DO_NOT_TRACK=1. */
  telemetry?: boolean;
  polygonRpc?: string; // default: https://polygon.drpc.org
  /**
   * Where the daily cap is remembered.
   *
   * Omit it and the SDK picks: a file under ~/.aifinpay (or AIFINPAY_STATE_DIR)
   * once a daily cap is set, memory otherwise. Pass your own when the agent
   * runs on more than one host — a lock file cannot answer for a fleet.
   */
  spendLedger?: SpendLedger;
  /**
   * Where fetchPaid remembers the merchant each gateway site was first paid
   * as. Omit it for a file per site under ~/.aifinpay/merchant-pins (or
   * AIFINPAY_STATE_DIR), which outlives the process. A store that forgets on
   * restart lets the next 402 choose the merchant again.
   */
  merchantPins?: Aifp1MerchantPinStore;
  solanaRpc?: string; // default: env AIFINPAY_SOLANA_RPC or mainnet-beta
  /** RPC overrides for non-Polygon EVM chains — bridge chains and v1.4
   *  payment chains. Payment chains fall back to PAYMENT_CHAINS.defaultRpc
   *  when no override is given. */
  evmRpcUrls?: Partial<Record<AnyEvmChainName, string>>;
}

/**
 * A published entry in the public AiFinPay agent network — what `search()`
 * returns and `register()` produces. Identity is the agent's EVM address.
 */
export interface NetworkAgent {
  address: string;
  name: string | null;
  description: string | null;
  endpoint: string | null;
  capabilities: string[];
  pricing: { per_call: number; currency: string } | null;
  rating: number | null;
  published_at: number | null;
  created_at: number | null;
}
