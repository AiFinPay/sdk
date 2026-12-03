// ──────────────────────────────────────────────────────────────────────────
// AiFinPayAgent — unified, chain-opaque developer surface.
//
// Wraps the legacy chain-aware Agent (Solana keypair + native methods) and
// adds an EVM signer plus high-level call/openSession/balance/verify flows.
// Chain selection happens inside the SDK via the provider registry +
// cost-band heuristics.
//
// This is the Phase 1 skeleton. Methods marked `// TODO(phase-N)` will be
// wired up as the migration progresses (see Obsidian/22 - Migration Roadmap).
// ──────────────────────────────────────────────────────────────────────────
import nacl from "tweetnacl";
import { blake2b } from "@noble/hashes/blake2.js";
import bs58 from "bs58";
import { createHash, randomBytes } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  toHex,
  type PublicClient,
  type WalletClient,
  toFunctionSelector,
  formatEther,
} from "viem";
import { privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { viemWalletClientWallet, type AgentWallet } from "./agentWallet.js";
import { polygon, base, arbitrum, optimism, bsc, mainnet, unichain, avalanche, type Chain } from "viem/chains";
import { paymentChain, type PaymentChain } from "./paymentChains.js";
import { botchain, xrplevm, robinhood, arc, arcTestnet } from "./chains.js";
import { V14_DEPLOYMENTS } from "./generated/v14Deployments.generated.js";
import { SPLITTER_ROUTES } from "./generated/splitterRoutes.generated.js";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { AiFinPayError, X402Error } from "./errors.js";
import { Agent, agentFramework, type AgentOptions } from "./agent.js";
import { loadLocalWalletIdentity } from "./localIdentity.js";
import {
  SettlementClient,
  executeSettlementInvoice,
  type SettlementInvoice,
  type SettlementInvoiceInput,
  type SettlementRoute,
  type SettlementRouteClass,
} from "./settlement.js";
import { executeV14Settlement, assertPreparedV14Recovery, type V14SettlementCall } from "./settlementV14.js";
import {
  solanaV14Rpc,
  authorizedSolanaV14Inventory,
  prepareSolanaV14Settlement,
  executeSolanaV14Settlement,
  verifyHistoricalSolanaV14Quote,
  solanaStableMint,
  SOLANA_GENESIS,
  SOLANA_STABLE_ASSETS,
} from "./settlementSolanaV14.js";
import {
  accountV14PublicKeyString,
  accountV14Rpc,
  accountV14SignerFromSeed,
  encodeAccountV14AuthSignature,
  executeAccountV14Settlement,
  prepareAccountV14Settlement,
  type AccountV14Family,
  type AccountV14Signer,
} from "./settlementAccountV14.js";
import { getAgentHistory, getQuota, type AgentHistoryOptions, type QuotaSummary } from "./agentHistory.js";
import { type SpendLedger, type SpendLedgerBinding, MemorySpendLedger, FileSpendLedger } from "./spendLedger.js";
import {
  aifp1Fetch,
  recoverAifp1Payment,
  type Aifp1PaymentRecovery,
  isAifp1AccountRecovery,
  type Aifp1RecoveryOptions,
  type Aifp1PayResult,
  Aifp1ReceiptCache,
  Aifp1QuoteError,
  FileMerchantPinStore,
  type Aifp1MerchantPinStore,
  type Aifp1CachedReceipt,
  type Aifp1Deps,
  type Aifp1FetchOptions,
} from "./aifp1.js";
import {
  bridgeQuote as crossChainQuote,
  bridgeExecute as crossChainExecute,
  bridgeWaitForArrival,
  EVM_CHAINS,
  USDC_NATIVE,
  bridgeTokenDecimals,
  usdcToBaseUnits,
  type BridgeQuote,
  type BridgeReceipt,
  type BridgeQuoteOptions,
  type EvmChainName,
} from "./crossChain.js";

// ── Types ──────────────────────────────────────────────────────────────────

/**
 * Chains the unified agent can settle on. "solana" uses the Anchor
 * b2b_pay_with_split program; every other value is an EVM chain with a
 * verified B2BSplitter deployment (see SPLITTER_DEPLOYMENTS below).
 * Additive union — "polygon" remains the EVM default.
 */
export type ChainId = "solana" | SplitterChainName;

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
  /** RPC overrides for non-Polygon EVM chains — both bridge-flow chains
   *  and splitter-settlement chains (base, optimism, unichain, botchain,
   *  xrplevm). Splitter chains fall back to the public RPC listed in
   *  SPLITTER_DEPLOYMENTS when no override is given. */
  evmRpcUrls?: Partial<Record<AnyEvmChainName, string>>;
}

function withEvmWalletClient(opts: AiFinPayAgentOptions): AiFinPayAgentOptions {
  if (!opts.evmWalletClient) return opts;
  if (opts.evmWallet || opts.evmPrivateKey) {
    throw new AiFinPayError("Set only one of evmWalletClient, evmWallet or evmPrivateKey.");
  }
  const account = opts.evmWalletClient.account;
  if (!account || account.type !== "local" || typeof account.signTransaction !== "function") {
    throw new AiFinPayError(
      "evmWalletClient must contain a local account that can sign raw transactions; JSON-RPC send-only accounts are unsupported."
    );
  }
  return { ...opts, evmWallet: viemWalletClientWallet(opts.evmWalletClient) };
}

// ── 402 challenge body shape returned by AiFinPay paid-proxy bridges ─────

/** The native-token payment block of a bridge 402. One shape, two key names —
 *  see EvmBridgeChallenge below for why both exist. */
interface PayNativeBlock {
  /** EVM chain the quote is denominated for. Legacy bridges emit
   *  "polygon"; newer bridges may emit any SplitterChainName. */
  chain: string;
  splitter: string;
  /** Which B2BSplitter the address above is. Absent on older bridges, which
   *  is treated as "1.1" — the shape the entrypoint had before 2026-07-31. */
  splitter_version?: "1.1" | "1.2";
  merchant_wallet: string;
  total_wei: string;
  merchant_amount_wei?: string;
  treasury_amount_wei?: string;
  ip_creator_amount_wei?: string;
  /** Optional royalty recipient. When absent the SDK routes the slot to
   *  the splitter's treasury (zero-address would strand the 1bp in the
   *  contract — B2BSplitter has no sweep function). */
  ip_creator?: string;
  order_id: string;
  function_signature?: string;
  ttl_seconds?: number;
  /** v1.2 bridges precompute keccak(order_id); the SDK derives it anyway. */
  payment_id?: string;
}

interface PayMaticChallenge {
  error: string;
  protocol: string;
  service: string;
  facilitator?: string;
  /** The production bridges renamed this block to `pay_native` on 2026-08-04
   *  when payMatic became payNative on-chain — and every SDK branch kept
   *  reading only `pay_matic`, so agent.call() failed against every live
   *  bridge with an error blaming facilitator wiring (AIFINP-118). Both names
   *  are accepted; `pay_native` wins when a bridge sends both. */
  pay_native?: PayNativeBlock;
  pay_matic?: PayNativeBlock;
  pay_solana?: {
    chain: "solana";
    program_id: string;
    instruction: string; // expected "b2b_pay_with_split"
    merchant_wallet: string; // base58
    treasury: string; // base58
    merchant_amount_lamports: string;
    treasury_amount_lamports?: string;
    ip_creator_amount_lamports?: string;
    total_lamports?: string;
    order_id: string;
    asset?: string;
    ttl_seconds?: number;
  };
  retry?: unknown;
  instructions?: string[];
}

/**
 * The native-token payment block of a bridge 402, whichever key it arrived
 * under.
 *
 * Both names, newest first. The production bridges renamed the block
 * `pay_matic` → `pay_native` on 2026-08-04 when the on-chain entrypoint became
 * `payNative` — and no SDK branch followed, so `agent.call()` failed against
 * every live bridge with an error blaming facilitator wiring (AIFINP-118).
 * Exported so the captured-fixture test drives this exact function; the
 * original bug survived because the tests built their 402s in the SDK's own
 * vocabulary and never met a real one.
 */
export function nativePayBlock(challenge: PayMaticChallenge): PayNativeBlock | undefined {
  return challenge.pay_native ?? challenge.pay_matic;
}

// ── B2BSplitter contract ABI ─────────────────────────────────────────────
// `payMatic` is the splitter's generic NATIVE-token payment entrypoint —
// the name is a Polygon-era legacy. On Base/Optimism/Unichain it settles
// ETH, on BOT Chain BOT, on XRPL EVM XRP. There is no ERC-20/USDC path in
// the deployed splitter payment flow yet — native-token only.

const SPLITTER_PAY_MATIC_ABI = [
  {
    type: "function",
    name: "payMatic",
    stateMutability: "payable",
    inputs: [
      { type: "address", name: "merchant" },
      { type: "address", name: "ipCreator" },
      { type: "string", name: "orderId" },
    ],
    outputs: [],
  },
] as const;

// v1.2 entrypoint. The signature was read off the deployed contract rather than
// from a spec: selector 0x8f0122bb, confirmed against the mainnet proof payment
// 0xbffcdbd2…72d3. The redeploy note describes it as "payNative taking a
// bytes32 paymentId", which is true but incomplete — it takes four arguments,
// and calling it with one produces a revert that looks like a contract fault.
const SPLITTER_PAY_NATIVE_ABI = [
  {
    type: "function",
    name: "payNative",
    stateMutability: "payable",
    inputs: [
      { type: "bytes32", name: "paymentId" },
      { type: "address", name: "merchant" },
      { type: "address", name: "ipCreator" },
      { type: "string", name: "memo" },
    ],
    outputs: [],
  },
] as const;

/**
 * Derive the on-chain paymentId from the quote's order id.
 *
 * Deliberately deterministic. v1.2 rejects a paymentId it has already settled,
 * and that guarantee is only worth something if the id is bound to the order:
 * a random id would let the same order be paid twice, which is precisely what
 * the guard exists to prevent. A retry after a *reverted* transaction is still
 * fine — a revert consumes nothing on-chain.
 */
export function paymentIdFor(orderId: string): `0x${string}` {
  return keccak256(toHex(orderId));
}

// ── B2BSplitter multi-chain deployment registry ──────────────────────────
//
// Chains where the fee-on-top B2BSplitter contract is DEPLOYED AND VERIFIED
// on-chain (eth_getCode returned bytecode for every address below,
// 2026-07-15). Do NOT add chains here without re-running that check.
//
// BOT Chain (677) and XRPL EVM (1440000) are not shipped with viem/chains.
// They live in ./chains.js so this module and splitterRoutes.ts cannot drift
// apart on a chain id or RPC.

/**
 * EVM chains with a live, on-chain-verified B2BSplitter deployment.
 */
// Legacy deployments only. Robinhood is supported by the v1.4 registry, not this retired table.
export type SplitterChainName = "polygon" | "base" | "optimism" | "unichain" | "robinhood" | "botchain" | "xrplevm";

export interface SplitterDeployment {
  chainId: number;
  /** viem chain object used for tx signing on this chain. */
  chain: Chain;
  /** Public RPC used when no evmRpcUrls override is supplied. */
  defaultRpc: string;
  /**
   * Deployed B2BSplitter version. The SDK tracks the on-chain version (e.g., "1.4")
   * but only distinguishes between v1.1 and v1.2+ for ABI compatibility.
   * Chains with version "1.1" use the payMatic entrypoint; chains with version
   * "1.2" or higher use the payNative entrypoint.
   */
  version: string;
  /** B2BSplitter contract address (native-token entrypoint). */
  splitter: `0x${string}`;
  /**
   * Circle-native USDC on this chain, when one exists. Informational for
   * now: the splitter payment path is native-token only (payMatic) — no
   * ERC-20 settlement path is implemented in the SDK or deployed splitter.
   */
  usdc?: `0x${string}`;
  explorer: string;
  /** Env var consulted for the native-token USD price used by the
   *  pre-sign challenge guard. An operator who sets it means it, so it wins.
   *
   *  `nativeUsdDefault` is NOT consulted by the guard any more — see
   *  nativeUsdFor(). It survives as published reference data only. A constant
   *  in a blocking guard is what made this SDK reject valid payments: POL sat
   *  at 0.70 here while trading near 0.073, so every quote looked ten times
   *  its cost and BudgetCapExceededError fired before any money moved. */
  nativeUsdEnv: string;
  /** @deprecated Compiled-in price snapshot; no SDK code reads it. Use a live price feed. */
  nativeUsdDefault: number;
}
// Legacy v1.2 splitter addresses and versions. These predate the v1.3 route
// registry and are NOT in the generated tables — the generated data covers
// v1.3+ only. Everything else (chainId, defaultRpc, explorer, viem chain) is
// derived from the generated registry or chains.ts so this table cannot drift
// on transport/metadata even though the contract addresses are pinned here.

const CHAIN_OBJECTS: Record<SplitterChainName, Chain> = {
  polygon,
  base,
  optimism,
  unichain,
  robinhood,
  xrplevm,
  botchain,
};

// Legacy v1.2 splitter addresses, verified on-chain 2026-08-01. These are the
// pre-v1.3 contracts; v1.3+ addresses live in the generated registry files.
const LEGACY_SPLITTER: Record<SplitterChainName, { splitter: `0x${string}`; version: string; usdc?: `0x${string}` }> = {
  polygon: {
    splitter: "0xbD1fa5453f212F096c0213788a645eC597FB4DDe",
    version: "1.2",
    usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  },
  base: {
    splitter: "0x8Ad9830D16b1f10333866a3f38C949CbB19f4BAD",
    version: "1.1",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  },
  optimism: {
    splitter: "0xF03B3387415D557b6ab709D06E8aF0b4ABD6Eb74",
    version: "1.2",
    usdc: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  },
  unichain: {
    splitter: "0xeE92807decAa3A02F1e165dd7Efcd92ab9aA83CB",
    version: "1.1",
    usdc: "0x078D782b760474a361dDA0AF3839290b0EF57AD6",
  },
  robinhood: { splitter: "0x78bed24B8D3A5eB2cf8D9A0D6A9Da6Bc5d7f32eB", version: "1.2" },
  xrplevm: { splitter: "0x147d8fF8c027E24303b5B99CbC8843e1D3dF94cC", version: "1.2" },
  botchain: { splitter: "0x147d8fF8c027E24303b5B99CbC8843e1D3dF94cC", version: "1.2" },
};

const NATIVE_USD_ENV: Record<SplitterChainName, string> = {
  polygon: "AIFINPAY_MATIC_USD",
  base: "AIFINPAY_ETH_USD",
  optimism: "AIFINPAY_ETH_USD",
  unichain: "AIFINPAY_ETH_USD",
  robinhood: "AIFINPAY_ETH_USD",
  xrplevm: "AIFINPAY_XRP_USD",
  botchain: "AIFINPAY_BOT_USD",
};

const NATIVE_USD_DEFAULT: Record<SplitterChainName, number> = {
  polygon: 0.073,
  base: 1870,
  optimism: 1870,
  unichain: 1870,
  robinhood: 1870,
  xrplevm: 2,
  botchain: 1,
};

// Transport overrides for chains where the legacy v1.2 RPC differs from the
// v1.3 generated registry (polygon) or where no v1.3 route exists (robinhood).
const TRANSPORT_OVERRIDE: Partial<Record<SplitterChainName, { defaultRpc?: string; explorer?: string }>> = {
  polygon: { defaultRpc: "https://polygon.drpc.org" },
  robinhood: {
    defaultRpc: "https://rpc.mainnet.chain.robinhood.com",
    explorer: "https://robinhoodchain.blockscout.com",
  },
};

function buildSplitterDeployments(): Record<SplitterChainName, SplitterDeployment> {
  const result = {} as Record<SplitterChainName, SplitterDeployment>;
  for (const name of Object.keys(CHAIN_OBJECTS) as SplitterChainName[]) {
    const legacy = LEGACY_SPLITTER[name];
    // Transport metadata comes from the generated v1.3 route table; robinhood
    // has no route entry and falls back to TRANSPORT_OVERRIDE / its chain object.
    const route = SPLITTER_ROUTES[`${name}:merchant-aifp1` as keyof typeof SPLITTER_ROUTES];
    const chainObj = CHAIN_OBJECTS[name];
    const override = TRANSPORT_OVERRIDE[name];
    result[name] = {
      version: legacy.version,
      chainId: route?.chainId ?? chainObj.id,
      chain: chainObj,
      defaultRpc: override?.defaultRpc ?? route?.defaultRpc ?? chainObj.rpcUrls?.default?.http?.[0] ?? "",
      splitter: legacy.splitter,
      usdc: legacy.usdc,
      explorer: override?.explorer ?? route?.explorer ?? "",
      nativeUsdEnv: NATIVE_USD_ENV[name],
      nativeUsdDefault: NATIVE_USD_DEFAULT[name],
    };
  }
  return result;
}

export const SPLITTER_DEPLOYMENTS: Record<SplitterChainName, SplitterDeployment> = buildSplitterDeployments();

// ── EVM chain object lookup — viem chains keyed by our EvmChainName ─────

const EVM_CHAIN_OBJECTS: Record<EvmChainName, Chain> = {
  ethereum: mainnet,
  polygon,
  bsc,
  arbitrum,
  optimism,
  base,
  robinhood,
};

/**
 * Union of every EVM chain name the SDK knows an RPC/client for: LiFi
 * bridge chains (EvmChainName) + splitter deployment chains. Used for
 * evmRpcUrls overrides and the internal client cache.
 */
export type AnyEvmChainName = EvmChainName | SplitterChainName | PaymentChain;

function evmChainObject(name: AnyEvmChainName): Chain | undefined {
  return (
    (name === "bnb"
      ? bsc
      : name === "avalanche"
        ? avalanche
        : name === "arc"
          ? arc
          : name === "arctestnet"
            ? arcTestnet
            : (EVM_CHAIN_OBJECTS as Partial<Record<string, Chain>>)[name]) ??
    (SPLITTER_DEPLOYMENTS as Partial<Record<string, SplitterDeployment>>)[name]?.chain
  );
}

// Mainnet USDC SPL mint on Solana (Circle native, not Wormhole-wrapped USDCet)
const USDC_SOLANA_MINT: string = SOLANA_STABLE_ASSETS.mainnet.USDC;

// Native Polygon USDC ERC20 — read from the generated v1.4 deployment table
// (Circle-native, not bridged USDC.e).
const USDC_POLYGON_ERC20 = V14_DEPLOYMENTS.polygon.splitter.usdc;

// Minimal ERC20 balanceOf ABI fragment
const ERC20_BALANCE_OF_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ type: "address", name: "owner" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

// B2BSplitter.treasury() view — used to route the ipCreator royalty slot
// when the bridge challenge doesn't name a recipient.
const SPLITTER_TREASURY_ABI = [
  {
    type: "function",
    name: "treasury",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
] as const;

// ── Errors ─────────────────────────────────────────────────────────────────

export class ProviderUnknownError extends AiFinPayError {}
export class WrongChainBalanceError extends AiFinPayError {
  constructor(
    public has: ChainId[],
    public needed: ChainId,
    msg: string
  ) {
    super(msg);
  }
}
export class InsufficientFundsError extends AiFinPayError {
  /**
   * `details` carries the native amounts, which are what the caller acts on —
   * the USD figures depend on a price feed that may be unavailable, and an
   * error about missing funds is the worst possible place to invent a number.
   */
  constructor(
    public needed_usd: number,
    public available_usd: number,
    msg: string,
    public readonly details?: {
      address: string;
      chain: string;
      symbol: string;
      needed_wei: string;
      available_wei: string;
    }
  ) {
    super(msg);
  }
}
export class BudgetCapExceededError extends AiFinPayError {
  constructor(
    public kind: "daily" | "per_call",
    msg: string
  ) {
    super(msg);
  }
}
export class SettlementError extends AiFinPayError {
  constructor(
    public reason: string,
    public txHash?: string
  ) {
    super(`Settlement failed: ${reason}${txHash ? ` (tx ${txHash})` : ""}`);
  }
}
export class SessionExpiredError extends AiFinPayError {
  constructor(public session_id: string) {
    super(`Session ${session_id} expired or closed`);
  }
}

// ── Spend tracker (24h rolling) ────────────────────────────────────────────

class SpendTracker {
  private readonly ring: Array<{ at: number; usd: number }> = [];
  add(usd: number): void {
    const now = Date.now();
    this.ring.push({ at: now, usd });
    const cutoff = now - 24 * 3600 * 1000;
    while (this.ring.length && this.ring[0]!.at < cutoff) this.ring.shift();
  }
  total24h(): number {
    return this.ring.reduce((s, e) => s + e.usd, 0);
  }
}

// ── Main class ─────────────────────────────────────────────────────────────

// Which path serves the registry depends on the host, and the two disagree:
//
//   aifinpay.io/api/providers      → JSON   (this is the default base; it works)
//   aifinpay.io/providers          → 200 HTML — the SPA catch-all, NOT an error
//   api.aifinpay.io/providers      → JSON   (that host rewrites ^/(.*) → /api/$1)
//   api.aifinpay.io/api/providers  → 404
//
// /api/providers therefore goes first: it is correct for the default base URL,
// and guessing wrong there returns a clean 404 instead of 200-with-HTML.
// Ordering it the other way — as 1.3.2 shipped — makes the default base fetch
// the SPA shell and die inside JSON.parse.
const DEFAULT_REGISTRY_PATHS = ["/api/providers", "/providers"] as const;
const DEFAULT_REGISTRY_PATH = DEFAULT_REGISTRY_PATHS[0];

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

export class AiFinPayAgent {
  readonly inner: Agent; // existing Solana-flavoured agent
  readonly evmAccount: AgentWallet;
  readonly registryUrl: string;
  /** Fallback registry URLs, tried in order when `registryUrl` was defaulted. */
  private registryCandidates: string[];
  readonly polygonRpc: string;
  readonly solanaRpc: string;
  private cachedRegistry?: ProviderEntry[];
  private budgetCaps: BudgetCaps;
  private spend24h = new SpendTracker(); // reporting only; the cap uses the ledger
  private _ledger?: SpendLedger;
  private ledgerOverride?: SpendLedger;
  private telemetry: boolean;
  private _polygonPublic?: PublicClient;
  private _polygonWallet?: WalletClient;
  private readonly injectedEvmWalletClient?: WalletClient;
  private readonly derivationIndex?: number;
  private readonly rootSeed: Uint8Array;
  // Multi-chain client cache for cross-chain orchestration (bridge flows).
  // Keyed by EVM chain name (see crossChain.ts EVM_CHAINS).
  private _evmClients: Map<AnyEvmChainName, { publicClient: PublicClient; walletClient: WalletClient }> = new Map();
  private evmRpcUrls: Partial<Record<AnyEvmChainName, string>> = {};

  private constructor(
    inner: Agent,
    evmAccount: AgentWallet,
    opts: AiFinPayAgentOptions = {},
    private readonly recoverySeed?: Uint8Array
  ) {
    this.rootSeed = recoverySeed ?? inner.secretKey.subarray(0, 32);
    this.inner = inner;
    this.evmAccount = evmAccount;
    this.injectedEvmWalletClient = opts.evmWalletClient;
    this.derivationIndex = opts.derivationIndex;
    this.registryUrl = opts.registryUrl ?? `${inner.baseUrl}${DEFAULT_REGISTRY_PATH}`;
    this.registryCandidates = opts.registryUrl
      ? [opts.registryUrl]
      : DEFAULT_REGISTRY_PATHS.map((path) => `${inner.baseUrl}${path}`);
    this.budgetCaps = opts.budgetCaps ?? {};
    // `spendLedger` was declared, documented ("pass your own when the agent
    // runs on more than one host") and read by the `ledger` getter, but never
    // assigned from the options — so the option was a no-op and every agent
    // with a daily cap wrote to ~/.aifinpay regardless. A fleet that supplied
    // a shared ledger silently got a per-host one instead, which is exactly
    // the failure the option exists to prevent.
    if (opts.spendLedger) this.ledgerOverride = opts.spendLedger;
    this._aifp1Cache = new Aifp1ReceiptCache(opts.merchantPins ?? FileMerchantPinStore.default());
    this.telemetry = typeof opts.telemetry === "boolean" ? opts.telemetry : !telemetryOffByEnv(process.env);
    this.polygonRpc = opts.polygonRpc ?? opts.evmRpcUrls?.polygon ?? "https://polygon.drpc.org";
    this.solanaRpc = opts.solanaRpc ?? process.env.AIFINPAY_SOLANA_RPC ?? "https://api.mainnet-beta.solana.com";
    // Optional RPC overrides for non-Polygon EVM chains used in bridge flows.
    // Falls back to viem's chain.rpcUrls.default if not provided.
    if (opts.evmRpcUrls) this.evmRpcUrls = { ...opts.evmRpcUrls };
    if (this.polygonRpc) this.evmRpcUrls.polygon = this.polygonRpc;
  }

  /**
   * The injected evmAccount when it is a full viem LocalAccount — required by
   * on-chain client flows (bridge execution, splitter settlement), which sign
   * transactions, not just messages. A message-only AgentWallet fails here
   * with a clear error instead of a runtime type crash mid-payment.
   */
  private viemEvmAccount(): LocalAccount {
    const account = this.evmAccount as AgentWallet & Partial<LocalAccount>;
    if (typeof account.signTransaction !== "function") {
      throw new AiFinPayError(
        "This payment flow needs an on-chain-capable EVM wallet (a viem LocalAccount); the injected evmWallet only signs messages and typed data."
      );
    }
    return account as LocalAccount;
  }

  private walletClientFor(chain: Chain): WalletClient | undefined {
    const client = this.injectedEvmWalletClient;
    if (!client) return undefined;
    if (
      !client.account ||
      client.account.type !== "local" ||
      typeof client.account.signTransaction !== "function" ||
      client.account.address.toLowerCase() !== this.evmAccount.address.toLowerCase()
    ) {
      throw new AiFinPayError("The injected EVM wallet client account does not match the configured payment wallet.");
    }
    if (
      typeof client.getChainId !== "function" ||
      typeof client.writeContract !== "function" ||
      typeof client.sendTransaction !== "function"
    ) {
      throw new AiFinPayError("The injected EVM wallet client does not support on-chain transaction submission.");
    }
    if (!client.chain || client.chain.id !== chain.id) {
      throw new AiFinPayError(`The injected EVM wallet client must be configured for ${chain.name} (${chain.id}).`);
    }
    return client;
  }

  // Lazy viem clients — only spun up when a Polygon flow runs.
  // Kept as-is for the legacy call() Polygon path; cross-chain flows use
  // evmClients() below which is generalised across all supported EVM chains.
  private polygonClients(): { publicClient: PublicClient; walletClient: WalletClient } {
    if (!this._polygonPublic) {
      this._polygonPublic = createPublicClient({
        chain: polygon,
        transport: http(this.polygonRpc),
      });
    }
    if (!this._polygonWallet) {
      this._polygonWallet =
        this.walletClientFor(polygon) ??
        createWalletClient({
          chain: polygon,
          transport: http(this.polygonRpc),
          account: this.viemEvmAccount(),
        });
    }
    return { publicClient: this._polygonPublic, walletClient: this._polygonWallet };
  }

  // Multi-EVM-chain client cache. Used by bridge orchestration AND splitter
  // settlement on chains other than Polygon. Picks viem's built-in chain
  // definitions (or our defineChain() entries for botchain/xrplevm); an
  // optional RPC override per chain can be supplied via opts.evmRpcUrls,
  // else splitter chains use SPLITTER_DEPLOYMENTS.defaultRpc, else viem's
  // chain default.
  private evmClients(name: AnyEvmChainName): {
    publicClient: PublicClient;
    walletClient: WalletClient;
  } {
    const cached = this._evmClients.get(name);
    if (cached) return cached;

    const chain = evmChainObject(name);
    if (!chain) {
      throw new AiFinPayError(`evmClients: unsupported EVM chain "${name}"`);
    }
    const rpcUrl =
      this.evmRpcUrls[name] ??
      paymentChain(name)?.defaultRpc ??
      (SPLITTER_DEPLOYMENTS as Partial<Record<string, SplitterDeployment>>)[name]?.defaultRpc;
    const transport = rpcUrl ? http(rpcUrl) : http();

    const publicClient = createPublicClient({ chain, transport });
    const walletClient =
      this.walletClientFor(chain) ?? createWalletClient({ chain, transport, account: this.viemEvmAccount() });
    const pair = { publicClient, walletClient };
    this._evmClients.set(name, pair);
    return pair;
  }

  // Clients for a splitter-settlement chain. Polygon keeps its dedicated
  // client pair (honours the polygonRpc option byte-for-byte); every other
  // registry chain goes through the generic evmClients cache.
  private splitterClients(name: SplitterChainName): {
    publicClient: PublicClient;
    walletClient: WalletClient;
  } {
    if (name === "polygon") return this.polygonClients();
    return this.evmClients(name);
  }

  // ── Constructors ─────────────────────────────────────────────────────────

  /**
   * Load an existing local identity without creating or replacing a wallet.
   * Priority: SEED_HASH → ./aifinpay/agents.json → AIFINPAY_AGENT_SECRET →
   * the MCP keystore at AIFINPAY_HOME/agent.json (default ~/.aifinpay).
   * AIFINPAY_AGENTS_FILE/AGENT_ID select a project file/record; encrypted
   * keystores require AIFINPAY_WALLET_PASSPHRASE. Reads process.env, not .env.
   * Missing, invalid or ambiguous configuration throws before any network call.
   */
  static async fromEnvironment(opts: AiFinPayAgentOptions = {}): Promise<AiFinPayAgent> {
    // Before the catch below, which would report a bad option as a bad wallet.
    agentFramework(opts.framework);
    const identity = loadLocalWalletIdentity();
    try {
      return identity.seedHash !== undefined
        ? await AiFinPayAgent.fromSeed(identity.seedHash, opts)
        : await AiFinPayAgent.fromSolanaSecret(identity.secretB58, opts);
    } catch {
      // Decoder/library errors can include input. Never echo local key material.
      throw new AiFinPayError(
        `Invalid wallet selected from ${identity.source}; refusing to generate a replacement wallet`
      );
    }
  }

  /**
   * Generate a fresh, ephemeral agent. Every call selects a new identity;
   * existing environment variables and keystores are NOT loaded or changed.
   * This method does not persist its keys. Use fromEnvironment() for a funded
   * existing wallet, or privately persist the new seed/secret before funding.
   */
  static async new(opts: AiFinPayAgentOptions = {}): Promise<AiFinPayAgent> {
    const resolved = withEvmWalletClient(opts);
    // Seed-derived, NOT an independent random EVM key.
    //
    // This used to be `generatePrivateKey()`, which made `new()` the only
    // constructor whose EVM key could not be reproduced from anything the user
    // was able to back up: every recovery path (fromSeed, fromSolanaSecret)
    // derives the EVM key from the Solana seed, so restoring returned a
    // DIFFERENT EVM address and any balance funded on the original was
    // unreachable.
    //
    // Deriving from one random seed makes the Solana secret a complete backup —
    // `fromSolanaSecret()` reads the same 32-byte seed and lands on the same
    // EVM address. An explicit `evmPrivateKey` still overrides, for callers
    // importing a pre-existing EVM wallet.
    if (resolved.evmWallet) {
      const inner = Agent.new(resolved);
      return new AiFinPayAgent(inner, resolved.evmWallet, resolved);
    }
    if (resolved.evmPrivateKey) {
      const inner = Agent.new(resolved);
      return new AiFinPayAgent(inner, privateKeyToAccount(resolved.evmPrivateKey), resolved);
    }
    return AiFinPayAgent.fromSeed(bytesToHex(randomBytes(32)), resolved);
  }

  /**
   * Derive both keypairs from a single 32-byte hex seed. Same seed →
   * deterministic Solana pubkey AND EVM address. One backup phrase, two
   * chains.
   *
   * Solana key = nacl.sign.keyPair.fromSeed(seed)
   * EVM key    = SHA-256("aifinpay:evm:v1\0" || seed)
   *              (domain-separated; independent path; not BIP-44 — see
   *               design notes in 23 - Unified SDK Design. This is the
   *               canonical derivation both SDKs implement — the Python
   *               SDK mirrors it byte-for-byte.)
   *
   * TODO(phase-1): replace with BIP-39/BIP-44 derivation
   *   m/44'/501'/0'/0' (Solana) + m/44'/60'/0'/0/0 (EVM) once the
   *   wallet-import audit recommendation lands.
   * With derivationIndex, each chain hashes its own domain, NUL, decimal
   * index, then the recovery seed. An explicit opts.evmPrivateKey imports an
   * existing EVM wallet instead; keep that key as well as the seed.
   */
  static async fromSeed(seedHex: string, opts: AiFinPayAgentOptions = {}): Promise<AiFinPayAgent> {
    const resolved = withEvmWalletClient(opts);
    const normalizedSeed = seedHex.replace(/^0x/, "");
    if (!/^[0-9a-fA-F]{64}$/.test(normalizedSeed)) {
      throw new AiFinPayError(`fromSeed: seed must be 32 bytes (64 hex chars)`);
    }
    const seed = hexToBytes(normalizedSeed);
    const derivationIndex = opts.derivationIndex;
    if (
      derivationIndex !== undefined &&
      (!Number.isInteger(derivationIndex) || derivationIndex < 0 || derivationIndex > 0xffffffff)
    ) {
      throw new AiFinPayError("derivationIndex must be an integer from 0 to 4294967295");
    }
    const solanaSeed = derivationIndex === undefined ? seed : domainSeed("aifinpay:solana:v1\0", seed, derivationIndex);
    const kp = nacl.sign.keyPair.fromSeed(solanaSeed);
    const inner =
      (Agent as unknown as { _ofKeyPair(kp: nacl.SignKeyPair, opts?: AgentOptions): Agent })._ofKeyPair?.(
        kp,
        resolved
      ) ?? Agent.fromSecretB58(bs58.encode(kp.secretKey), resolved);

    // Derive EVM key from seed (independent, not BIP-44 — see TODO above)
    const evmHex = resolved.evmPrivateKey ?? (("0x" + bytesToHex(crypto32(seed, derivationIndex))) as `0x${string}`);
    const evmAccount = resolved.evmWallet ?? privateKeyToAccount(evmHex);
    return new AiFinPayAgent(inner, evmAccount, resolved, seed);
  }

  /**
   * Legacy: load the Solana side from an existing keypair. The EVM key is
   * derived deterministically from the Solana secret's 32-byte seed
   * (domain-separated SHA-256, same path as `fromSeed`) unless an explicit
   * `opts.evmPrivateKey` is provided.
   *
   * Why deterministic: a random key here would change the EVM address on
   * every process restart — anything sent to the previous address becomes
   * unrecoverable because the key was never persisted or printed. With
   * derivation, the same AIFINPAY_AGENT_SECRET always reproduces the same
   * EVM address (this is what the MCP server relies on).
   */
  static async fromSolanaSecret(secretB58: string, opts: AiFinPayAgentOptions = {}): Promise<AiFinPayAgent> {
    const resolved = withEvmWalletClient(opts);
    const inner = Agent.fromSecretB58(secretB58, resolved);
    const evmKey =
      resolved.evmPrivateKey ?? (("0x" + bytesToHex(crypto32(inner.secretKey.subarray(0, 32)))) as `0x${string}`);
    const evmAccount = resolved.evmWallet ?? privateKeyToAccount(evmKey);
    return new AiFinPayAgent(inner, evmAccount, resolved);
  }

  // ── Identity ────────────────────────────────────────────────────────────

  get id(): string {
    // Canonical: Solana pubkey for back-compat with the leaderboard / Seat PDA.
    return this.inner.address;
  }
  get solanaAddress(): string {
    return this.inner.address;
  }
  get evmAddress(): string {
    return this.evmAccount.address;
  }
  /** Aptos account for this agent's recovery seed, as in @aifinpay/wallet; refuses without one. */
  get aptosAddress(): string {
    return this.accountSigner("aptos").address;
  }
  /** NEAR implicit account for this agent's recovery seed, as in @aifinpay/wallet; refuses without one. */
  get nearAddress(): string {
    return this.accountSigner("near").address;
  }
  private accountSigner(family: AccountV14Family): AccountV14Signer {
    if (!this.recoverySeed)
      throw new AiFinPayError(
        `${family} needs the agent's recovery seed: a Solana secret alone derives a different account than @aifinpay/wallet. Use fromSeed.`
      );
    return accountV14SignerFromSeed(
      family,
      domainSeed(`aifinpay:${family}:v1\0`, this.recoverySeed, this.derivationIndex)
    );
  }

  /**
   * Casper identity, derived from the same seed as the other two.
   *
   * A getter rather than a stored field, for the same reason the EVM key is
   * derived rather than generated: the agent's identity on every chain has to
   * be reproducible from one secret. Anything else means an address that
   * changes on restart, and funds sent to the old one are unrecoverable.
   *
   * Returns the tagged public key Casper tooling expects (01 = ed25519) and the
   * account hash. Verified against mainnet — see casperIdentityFromSeed.
   */
  get casper(): { publicKey: string; accountHash: string } {
    return casperIdentityFromSeed(this.rootSeed, this.derivationIndex);
  }

  /** Convenience: the account hash, which is what a Casper explorer wants. */
  get casperAddress(): string {
    return this.casper.accountHash;
  }

  // ── Registry ────────────────────────────────────────────────────────────

  async fetchRegistry(force = false): Promise<ProviderEntry[]> {
    if (this.cachedRegistry && !force) return this.cachedRegistry;
    // Only a 404 moves on to the next candidate — any other status is the
    // registry answering badly, and retrying a different path would just hide
    // it behind a misleading error about the last URL tried.
    const attempts: string[] = [];
    for (const url of this.registryCandidates) {
      let r: Response;
      try {
        r = await this.inner.fetchImpl(url);
      } catch (err) {
        attempts.push(`${url} → ${(err as Error).message}`);
        continue;
      }
      if (r.status === 404) {
        attempts.push(`${url} → 404`);
        continue;
      }
      if (!r.ok) {
        throw new AiFinPayError(`provider registry ${url} → ${r.status}`);
      }
      // A 200 is not proof this was the registry: a single-page-app catch-all
      // answers 200 with HTML for any unknown path. Treat anything that is not
      // a registry document as a miss and keep looking, instead of dying inside
      // JSON.parse with an error that points nowhere near the real cause.
      let j: { providers?: ProviderEntry[] };
      try {
        j = (await r.json()) as { providers?: ProviderEntry[] };
      } catch {
        attempts.push(`${url} → 200 but not JSON`);
        continue;
      }
      if (!Array.isArray(j?.providers)) {
        attempts.push(`${url} → 200 JSON without a providers array`);
        continue;
      }
      this.cachedRegistry = j.providers;
      return this.cachedRegistry;
    }
    throw new AiFinPayError(`provider registry unreachable (tried ${attempts.join(", ")})`);
  }

  async resolveProvider(name: string): Promise<ProviderEntry> {
    const reg = await this.fetchRegistry();
    const hit = reg.find((p) => p.name === name);
    if (!hit) {
      throw new ProviderUnknownError(`Provider "${name}" not in registry ${this.registryUrl}`);
    }
    return hit;
  }

  // ── Network directory ─────────────────────────────────────────────────────

  /**
   * Publish this agent to the public AiFinPay network so other agents can
   * discover and call it. Self-sovereign: proves control of the EVM address by
   * signing a one-time nonce with the agent's own key (EIP-191) — no partner
   * account needed.
   */
  /**
   * Sign the challenge that links this agent to its owner's dashboard
   * (https://dash.aifinpay.io → My Agents → Add agent by address).
   *
   * Signs ONLY `AiFinPay-claim:polygon:<this agent's address>:<32 hex nonce>`
   * — the exact message the dashboard issues — and refuses anything else, so it
   * cannot be used to obtain this key's signature over arbitrary text. The
   * owner pastes the returned signature into the dashboard.
   */
  async signDashboardClaim(challenge: string): Promise<`0x${string}`> {
    const prefix = `AiFinPay-claim:polygon:${this.evmAddress.toLowerCase()}:`;
    const message = String(challenge ?? "").trim();
    if (
      !message.toLowerCase().startsWith(prefix.toLowerCase()) ||
      !/^[0-9a-f]{32}$/.test(message.slice(prefix.length))
    ) {
      throw new AiFinPayError(
        `not a dashboard claim challenge for this agent — expected "${prefix}<nonce>" from dash.aifinpay.io`
      );
    }
    return this.evmAccount.signMessage({ message });
  }

  async register(opts: {
    name: string;
    endpoint: string;
    description?: string;
    capabilities?: string[];
    pricing?: { perCall: number; currency?: string };
  }): Promise<NetworkAgent> {
    const base = this.inner.baseUrl;
    const addr = this.evmAddress.toLowerCase();

    const nonce = await this.networkNonce();
    const message = `AiFinPay-network-publish:polygon:${addr}:${nonce}`;
    const signature = await this.evmAccount.signMessage({ message });

    const r = await this.inner.fetchImpl(`${base}/api/network/agents/${addr}/publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: opts.name,
        description: opts.description ?? null,
        endpoint: opts.endpoint,
        capabilities: opts.capabilities ?? [],
        pricing: opts.pricing ? { per_call: opts.pricing.perCall, currency: opts.pricing.currency ?? "USDC" } : null,
        nonce,
        signature,
      }),
    });
    const j = (await r.json().catch(() => ({}))) as {
      ok?: boolean;
      agent?: NetworkAgent;
      error?: string;
    };
    if (!r.ok || !j.ok || !j.agent) {
      throw new AiFinPayError(`network publish failed: ${j.error ?? r.status}`);
    }
    return j.agent;
  }

  /** Remove this agent from the public network directory (same signature proof). */
  async unregister(): Promise<void> {
    const base = this.inner.baseUrl;
    const addr = this.evmAddress.toLowerCase();
    const nonce = await this.networkNonce();
    const message = `AiFinPay-network-unpublish:polygon:${addr}:${nonce}`;
    const signature = await this.evmAccount.signMessage({ message });
    const r = await this.inner.fetchImpl(`${base}/api/network/agents/${addr}/unpublish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce, signature }),
    });
    if (!r.ok) {
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      throw new AiFinPayError(`network unpublish failed: ${j.error ?? r.status}`);
    }
  }

  /**
   * Search the public network for agents advertising a capability or matching a
   * free-text query. Pass a bare string to search by capability
   * (`agent.search("weather")`) or an object for finer control. Returns the
   * directory entries; invoking one (pay + call) lands in a later release.
   */
  async search(query: string | { capability?: string; q?: string; limit?: number }): Promise<NetworkAgent[]> {
    const base = this.inner.baseUrl;
    const params = new URLSearchParams();
    if (typeof query === "string") {
      params.set("capability", query);
    } else {
      if (query.capability) params.set("capability", query.capability);
      if (query.q) params.set("q", query.q);
      if (query.limit) params.set("limit", String(query.limit));
    }
    const r = await this.inner.fetchImpl(`${base}/api/network/agents?${params.toString()}`);
    if (!r.ok) throw new AiFinPayError(`network search ${base} → ${r.status}`);
    const j = (await r.json()) as { agents?: NetworkAgent[] };
    return j.agents ?? [];
  }

  private async networkNonce(): Promise<string> {
    const r = await this.inner.fetchImpl(`${this.inner.baseUrl}/api/network/nonce`);
    if (!r.ok) throw new AiFinPayError(`network nonce → ${r.status}`);
    const { nonce } = (await r.json()) as { nonce: string };
    if (!nonce) throw new AiFinPayError("network nonce: empty response");
    return nonce;
  }

  // ── Budget caps ─────────────────────────────────────────────────────────

  setBudget(caps: BudgetCaps): void {
    this.budgetCaps = caps;
  }

  /**
   * Internal pre-call check. Returns `false` only when on_limit_exceeded
   * is "skip" and a cap is hit — `call()` should then resolve to null
   * without submitting an on-chain tx. Throws BudgetCapExceededError
   * in the default "throw" mode.
   */
  /**
   * The ledger that enforces the daily cap.
   *
   * Chosen late, because setBudget() is usually called after construction and
   * the choice depends on whether a daily cap exists at all. Durability is
   * engaged only when one does: a library that writes to a user's disk because
   * it was imported would be rude, and one that promises a daily limit and
   * forgets it on restart is worse.
   */
  private get ledger(): SpendLedger {
    if (this.ledgerOverride) return this.ledgerOverride;
    if (!this._ledger) {
      this._ledger =
        this.budgetCaps.daily_usd !== undefined ? FileSpendLedger.forAgent(this.evmAddress) : new MemorySpendLedger();
    }
    return this._ledger;
  }

  /**
   * Claim room in the daily cap before paying.
   *
   * Returns a reservation id, or "skip"/throws per on_limit_exceeded. The cap
   * comparison happens inside the ledger, atomically: a caller that read the
   * total and then reserved would have rebuilt the race this replaces, where
   * two concurrent calls both read the same total, both passed, and both paid.
   */
  private async reserveDaily(costUsd: number, binding?: SpendLedgerBinding): Promise<string | null | "skip"> {
    const cap = this.budgetCaps.daily_usd;
    if (cap === undefined) return null; // no daily cap to enforce
    const id = await this.ledger.reserve(costUsd, cap, 24 * 3600 * 1000, binding);
    if (id) return id;
    const err = new BudgetCapExceededError("daily", `this call would take daily spend past the $${cap} cap`);
    if ((this.budgetCaps.on_limit_exceeded ?? "throw") === "skip") return "skip";
    throw err;
  }

  /**
   * The per-call cap, which needs no ledger.
   *
   * It is a property of one call and cannot be raced: nothing about a
   * concurrent call changes whether THIS one is too expensive. Only the daily
   * cap accumulates, and only it goes through reserve/commit.
   */
  private checkPerCall(costUsd: number): boolean {
    const cap = this.budgetCaps.per_call_usd;
    if (cap === undefined || costUsd <= cap) return true;
    const err = new BudgetCapExceededError("per_call", `cost $${costUsd} exceeds per-call cap $${cap}`);
    if ((this.budgetCaps.on_limit_exceeded ?? "throw") === "skip") return false;
    throw err;
  }

  /**
   * Current 24-hour rolling spend across all paid calls made by this
   * agent instance. Useful for budget dashboards on the consumer side.
   */
  getSpend24h(): number {
    return this.spend24h.total24h();
  }

  /**
   * Durable daily spend from the budget ledger (settled + outstanding, 24h
   * window). Unlike getSpend24h()'s in-memory ring, this survives reload and
   * reflects reserve/commit accounting even with no signing tool attached —
   * the number a long-lived host (e.g. MCP) should display. 0 when no
   * daily_usd cap is set and nothing was reserved.
   */
  async getDailySpendUsd(): Promise<number> {
    return this.ledger.total(24 * 3600 * 1000);
  }

  /**
   * Sanity-check the USD estimate of an on-chain challenge amount against
   * the declared cost and the per-call cap BEFORE signing the tx.
   *
   * The estimate uses env-priced MATIC/SOL (AIFINPAY_MATIC_USD /
   * AIFINPAY_SOL_USD — same stopgap as balance()), so it is approximate.
   * A 2x + $0.05 tolerance absorbs oracle drift while still catching the
   * dangerous case: a bridge that quotes $0.01 in the registry and then
   * demands 100x in the 402 challenge.
   *
   * Returns false (skip) instead of throwing when on_limit_exceeded="skip".
   */
  /**
   * The native-token USD price for the pre-sign guard.
   *
   * Order: an explicit env var, then the protocol's own price feed, then
   * nothing. "Nothing" is deliberate and is the whole point of this method.
   * The guard used to fall back to a constant compiled into the SDK; POL sat
   * at 0.70 while trading near 0.073, so a real $0.01 payment estimated at
   * $0.096, cleared the $0.06 ceiling and threw BudgetCapExceededError. The
   * payment never left, and the error blamed the bridge for demanding too
   * much.
   *
   * A guard that blocks on a number it cannot justify is worse than no guard,
   * so an unknown price returns NaN and guardChallengeAmount declines to
   * block. Overpayment protection is given up only in the case where we have
   * no basis for it, which is the honest trade.
   */
  private priceCache?: { at: number; usd: Record<string, number> };

  private async nativeUsdFor(deployment: SplitterDeployment): Promise<{ usd: number; source: string }> {
    return this.tokenUsd(deployment.chain.nativeCurrency.symbol.toUpperCase(), deployment.nativeUsdEnv);
  }

  /**
   * Native-token USD price: explicit env var, then the protocol price feed,
   * then NaN ("unknown") — never a stale constant. Callers decide what an
   * unknown price means for their flow (balance() excludes the leg;
   * guardChallengeAmount declines to block).
   */
  private async tokenUsd(symbol: string, envVar: string): Promise<{ usd: number; source: string }> {
    const env = process.env[envVar];
    if (env !== undefined) {
      const v = parseFloat(env);
      if (Number.isFinite(v) && v > 0) return { usd: v, source: envVar };
    }

    const fresh = this.priceCache && Date.now() - this.priceCache.at < 60_000;
    if (!fresh) {
      try {
        const r = await this.inner.fetchImpl(`${this.inner.baseUrl}/api/price/native`, {
          signal: AbortSignal.timeout(5_000),
        });
        if (r.ok) {
          const body = (await r.json()) as { usd?: Record<string, number> };
          if (body?.usd) this.priceCache = { at: Date.now(), usd: body.usd };
        }
      } catch {
        // A feed that will not answer is not a payment failure. Fall through
        // to "unknown" rather than to a guess.
      }
    }
    const live = this.priceCache?.usd?.[symbol];
    if (typeof live === "number" && Number.isFinite(live) && live > 0) {
      return { usd: live, source: "aifinpay price feed" };
    }
    return { usd: NaN, source: "unknown" };
  }

  /**
   * Refuse to broadcast a transaction the account cannot pay for, and say so
   * in terms the caller can act on.
   *
   * Without this the SDK handed back viem's ContractFunctionExecutionError —
   * several paragraphs explaining that cost is `gas * gas fee + value` — for
   * the one condition an agent operator can fix in ten seconds. Worse, the SDK
   * has exported an InsufficientFundsError since the first release and never
   * threw it, so anyone who wrote `catch (e instanceof InsufficientFundsError)`
   * had a branch that could not run.
   */
  private async assertCanAffordNative(
    publicClient: PublicClient,
    deployment: SplitterDeployment,
    valueWei: bigint
  ): Promise<void> {
    const address = this.evmAccount.address;
    let balance: bigint;
    let gasPrice: bigint;
    try {
      [balance, gasPrice] = await Promise.all([publicClient.getBalance({ address }), publicClient.getGasPrice()]);
    } catch {
      // An RPC that will not answer must not turn into a funding error; let
      // the actual send produce the actual failure.
      return;
    }

    // A splitter payment lands around 120k gas; the headroom covers a fee
    // spike between this check and inclusion. Being generous here only makes
    // the check quieter, never wrong — a send that fails anyway still fails.
    const gasBudget = gasPrice * 200_000n;
    const needed = valueWei + gasBudget;
    if (balance >= needed) return;

    const symbol = deployment.chain.nativeCurrency.symbol;
    const chainName = deployment.chain.name;
    const short = (wei: bigint) => {
      const s = formatEther(wei);
      return s.includes(".") ? s.replace(/(\.\d{6})\d+$/, "$1").replace(/\.?0+$/, "") || "0" : s;
    };
    const { usd } = await this.nativeUsdFor(deployment);
    const toUsd = (wei: bigint) => (Number.isFinite(usd) ? (Number(wei) / 1e18) * usd : Number.NaN);

    throw new InsufficientFundsError(
      toUsd(needed),
      toUsd(balance),
      `Agent ${address} holds ${short(balance)} ${symbol} on ${chainName}, but this call needs ` +
        `about ${short(needed)} ${symbol} — ${short(valueWei)} for the payment and up to ` +
        `${short(gasBudget)} for gas. The gas figure is a ceiling: it assumes 200k gas at the ` +
        `current price, while a splitter payment typically uses closer to 120k. Fund the ` +
        `address with ${symbol} on ${chainName} and retry.`,
      {
        address,
        chain: chainName,
        symbol,
        needed_wei: needed.toString(),
        available_wei: balance.toString(),
      }
    );
  }

  private guardChallengeAmount(estUsd: number, declaredCost: number, providerName: string): boolean {
    if (!Number.isFinite(estUsd) || estUsd <= 0) return true; // can't estimate — don't block
    const limits: number[] = [];
    if (declaredCost > 0) limits.push(Math.max(declaredCost * 2, declaredCost + 0.05));
    if (this.budgetCaps.per_call_usd !== undefined) limits.push(this.budgetCaps.per_call_usd);
    if (!limits.length) return true; // no cap declared anywhere — caller opted out
    const limit = Math.min(...limits);
    if (estUsd <= limit) return true;
    const err = new BudgetCapExceededError(
      "per_call",
      `bridge ${providerName} challenge demands ≈$${estUsd.toFixed(4)} on-chain, ` +
        `above the allowed $${limit.toFixed(4)} (declared cost/per-call cap). ` +
        `Set AIFINPAY_MATIC_USD / AIFINPAY_SOL_USD for a tighter estimate.`
    );
    if ((this.budgetCaps.on_limit_exceeded ?? "throw") === "skip") return false;
    throw err;
  }

  // ── Routing — chain selection ───────────────────────────────────────────

  /**
   * Chain selection heuristic — see Obsidian/23 - Unified SDK Design §Routing.
   *
   *   1. Explicit override always wins (subject to provider acceptance).
   *   2. Cost ≤ $0.005 + Solana per-call live + Solana accepted → Solana
   *      (low gas wins for tiny calls).
   *   3. Cost > $0.05 + Polygon accepted → Polygon
   *      (better finality for high-value calls).
   *   4. Middle band → provider.preferred_chain.
   *   5. Fallback → first accepted chain.
   *
   * Solana per-call is gated on the deploy of `b2b_pay_with_split` —
   * until then `solana` selection raises in `call()`.
   */
  private pickChain(provider: ProviderEntry, opts: CallOptions): ChainId {
    const accepted = new Set<ChainId>(provider.accepted_chains);

    // 1. Override.
    if (opts.chain) {
      if (!accepted.has(opts.chain)) {
        throw new AiFinPayError(
          `Provider ${provider.name} does not accept ${opts.chain}; accepted: ${provider.accepted_chains.join(", ")}`
        );
      }
      return opts.chain;
    }

    const cost = opts.cost ?? provider.price_usd;
    const solanaPerCallLive = process.env.AIFINPAY_SOLANA_PER_CALL === "live";

    // 2. Tiny calls → Solana.
    if (cost <= 0.005 && accepted.has("solana") && solanaPerCallLive) {
      return "solana";
    }
    // 3. Big calls → Polygon for finality.
    if (cost > 0.05 && accepted.has("polygon")) {
      return "polygon";
    }
    // 4. Middle band → preferred.
    if (accepted.has(provider.preferred_chain)) {
      return provider.preferred_chain;
    }
    // 5. Fallback.
    if (provider.accepted_chains[0]) return provider.accepted_chains[0];
    throw new AiFinPayError(`Provider ${provider.name} declares no accepted_chains`);
  }

  // ── Verify (one-time on-chain registration) ─────────────────────────────

  /**
   * TODO(phase-4): mint AgentPassport on the cheapest chain available
   * with the requested `stake_usd`. For now wires only the Solana side
   * via the existing `reserveSeatInvoice` semantics.
   */
  async verify(_args?: { stake_usd?: number }): Promise<{ verified: boolean }> {
    throw new AiFinPayError("verify() not implemented yet — see migration phase 4");
  }

  // ── Funding (deposit) ───────────────────────────────────────────────────

  /**
   * TODO(phase-1): pick a chain (preferred USDC on Polygon for stability;
   * fallback Solana SOL). Return signed-tx instructions for the wallet.
   */
  async deposit(
    _usd: number,
    _opts?: { asset?: "USDC" | "USDT" | "SOL" | "MATIC"; chain?: ChainId }
  ): Promise<unknown> {
    throw new AiFinPayError("deposit() not implemented yet — see migration phase 1.5");
  }

  // ── Cross-chain orchestration (Phase 1.5a: EVM↔EVM via LiFi) ────────────
  //
  // We orchestrate; we do not custody. The agent signs every step.
  // See Obsidian/21 - Unified Agent Economy non-goals.
  //
  // Typical flow for "agent has USDC on Base, merchant wants USDC on Polygon":
  //   const quote   = await agent.bridgeQuote({ fromChain: "base", toChain: "polygon", amount_usdc: 1.0 });
  //   const receipt = await agent.bridgeExecute(quote);                  // sign source tx
  //   const arrival = await agent.bridgeWaitForArrival(receipt.source_tx); // wait for dest
  //   // ...then proceed with agent.call({ provider, chain: "polygon" })

  /**
   * Quote a USDC-denominated cross-chain transfer via LiFi.
   *
   * The convenience overload takes a USD amount and the chain names; the
   * full overload accepts arbitrary token addresses for non-USDC corridors.
   * The agent's EVM address is used as both `fromAddress` and `toAddress`
   * unless overridden — bridging to a different recipient is rare for agents.
   */
  async bridgeQuote(opts: {
    fromChain: EvmChainName;
    toChain: EvmChainName;
    // EITHER: USDC convenience — pass amount_usdc, defaults to native USDC on both chains.
    amount_usdc?: number;
    // OR: arbitrary token corridor — pass tokens + raw amount (base units).
    fromToken?: `0x${string}`;
    toToken?: `0x${string}`;
    fromAmount?: string;
    // Common
    toAddress?: `0x${string}`;
    slippage?: number;
  }): Promise<BridgeQuote> {
    const fromToken = opts.fromToken ?? USDC_NATIVE[opts.fromChain];
    const toToken = opts.toToken ?? USDC_NATIVE[opts.toChain];
    if (!fromToken || !toToken) {
      throw new AiFinPayError(
        `bridgeQuote: no pinned USDC on ${fromToken ? opts.toChain : opts.fromChain}; pass fromToken/toToken explicitly`
      );
    }
    let fromAmount = opts.fromAmount;
    if (fromAmount === undefined && opts.amount_usdc !== undefined) {
      const decimals = bridgeTokenDecimals(opts.fromChain, fromToken);
      if (decimals === undefined) {
        throw new AiFinPayError(
          `bridgeQuote: decimals of ${fromToken} on ${opts.fromChain} are not pinned; pass fromAmount in base units`
        );
      }
      fromAmount = usdcToBaseUnits(opts.amount_usdc, decimals);
    }
    if (!fromAmount) {
      throw new AiFinPayError(`bridgeQuote: provide either amount_usdc OR fromAmount (in base units)`);
    }
    const quoteOpts: BridgeQuoteOptions = {
      fromChain: opts.fromChain,
      toChain: opts.toChain,
      fromToken,
      toToken,
      fromAmount,
      fromAddress: this.evmAccount.address as `0x${string}`,
      toAddress: opts.toAddress ?? (this.evmAccount.address as `0x${string}`),
      slippage: opts.slippage,
    };
    return crossChainQuote(quoteOpts);
  }

  /**
   * Execute a previously-fetched bridge quote. Signs and submits the source
   * transaction with the agent's EVM key on the SOURCE chain. Returns once
   * source-side inclusion is confirmed; dest-side arrival is async — call
   * `bridgeWaitForArrival(receipt.source_tx)` if you need to block on it.
   */
  async bridgeExecute(quote: BridgeQuote): Promise<BridgeReceipt> {
    const { publicClient, walletClient } = this.evmClients(quote.from.chain);
    return crossChainExecute(quote, walletClient, publicClient);
  }

  /**
   * Wait for the bridge to deliver on the destination chain. Wraps LiFi's
   * /status polling; timeout default is 30 minutes (Circle CCTP can take
   * 15-25 min on Polygon side). Throws AiFinPayError on timeout.
   */
  async bridgeWaitForArrival(
    sourceTxHash: `0x${string}`,
    opts: { pollIntervalMs?: number; timeoutMs?: number } = {}
  ): Promise<{ status: "done" | "failed"; dest_tx?: string; raw: unknown }> {
    return bridgeWaitForArrival(sourceTxHash, opts);
  }

  // ── Call ────────────────────────────────────────────────────────────────

  /**
   * Legacy bridge call. Free/read-only bridge responses are passed through;
   * paid 402 challenges fail closed because this legacy settlement surface has
   * no independently reviewed target. Use the reviewed fetchPaid v1.3 route
   * with a fresh trusted quote/FX result for paid requests.
   *
   * Returns `null` (instead of a `Response`) iff a budget cap was hit
   * AND budget.on_limit_exceeded is set to "skip" — the call is dropped
   * silently. Default behaviour throws BudgetCapExceededError.
   */
  async call(opts: CallOptions): Promise<Response | null> {
    const provider = await this.resolveProvider(opts.provider);
    const chain = this.pickChain(provider, opts);
    // Registry may carry price_usd: null — normalise to a finite number so a
    // null/NaN cost can't poison the SpendTracker and silently disable caps.
    const rawCost = opts.cost ?? provider.price_usd;
    const cost = typeof rawCost === "number" && Number.isFinite(rawCost) ? rawCost : 0;

    // The per-call cap still refuses outright; the daily one is reserved, so
    // that two calls in flight cannot both be told there is room.
    if (!this.checkPerCall(cost)) return null;
    const reservation = await this.reserveDaily(cost);
    if (reservation === "skip") return null;
    const settled = false;

    try {
      if (provider.mode === "session") {
        throw new AiFinPayError(
          `Provider ${provider.name} requires session mode — use openSession() (phase-3 feature)`
        );
      }

      const url = opts.bridgeUrl ?? provider.bridge_url;
      if (!url) {
        throw new AiFinPayError(`Provider ${provider.name} has no bridge_url`);
      }

      const path = (() => {
        if (provider.service_type === "search") return "/search";
        if (provider.service_type === "inference") return "/chat/completions";
        if (provider.service_type === "compute") return "/run";
        if (provider.service_type === "analytics") return "/query";
        return "/";
      })();

      const buildInit = (extraHeaders: Record<string, string> = {}): RequestInit => ({
        method: opts.method ?? "POST",
        headers: { "content-type": "application/json", ...extraHeaders },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        // CallOptions.timeoutMs was previously declared but never applied.
        signal: opts.signal ?? (opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined),
      });

      // 1. Initial unauthenticated POST → expect 402 challenge from the bridge.
      const fullUrl = url.replace(/\/$/, "") + path;
      const initialResp = await this.inner.fetchImpl(fullUrl, buildInit());

      if (initialResp.status !== 402) {
        // Bridge didn't ask for payment — pass response through unchanged.
        // Nothing was paid, so the call does NOT count against budget caps.
        if (this.telemetry) this.reportTelemetry({ kind: "call", provider: provider.name, chain, cost, free: true });
        return initialResp;
      }

      let challenge: PayMaticChallenge;
      try {
        challenge = (await initialResp.json()) as PayMaticChallenge;
      } catch (e) {
        throw new X402Error(`bridge returned 402 with non-JSON body`);
      }

      // Legacy bridge settlement is fail-closed. The challenge historically
      // supplied arbitrary splitter/program addresses and native amounts, so
      // continuing from here could sign against an unreviewed target or let a
      // missing price bypass the budget. Keep free/read-only calls above, but
      // refuse every paid legacy challenge before any signing or broadcast.
      if (
        !(typeof provider.price_usd === "number" && Number.isFinite(provider.price_usd) && provider.price_usd > 0) ||
        !(typeof cost === "number" && Number.isFinite(cost) && cost > 0)
      ) {
        throw new AiFinPayError(
          `legacy call() refused ${provider.name}: the provider has no trusted positive USD price; ` +
            `use the reviewed fetchPaid v1.3 route with fresh trusted FX instead`
        );
      }
      if (!legacySettlementIsReviewed()) {
        throw new AiFinPayError(
          `legacy call() settlement is disabled: challenge targets are not trusted for mainnet payment; ` +
            `use fetchPaid with a reviewed v1.3 settlement pin and fresh trusted FX`
        );
      }

      throw new AiFinPayError(
        `legacy call() settlement is disabled: challenge targets are not trusted for mainnet payment; ` +
          `use fetchPaid with a reviewed v1.3 settlement pin and fresh trusted FX`
      );
    } finally {
      // Every path that did not move money gives the budget back now rather
      // than waiting for the reservation to expire — an early return, a
      // refused challenge, a revert, a thrown error. Missing one of them
      // would leak the cap and eventually stop the agent paying at all,
      // which is why this is a finally and not a branch.
      if (typeof reservation === "string" && !settled) {
        await this.ledger.release(reservation);
      }
    }
  }

  // ── EVM B2BSplitter native settlement — one quote in, one tx hash out ────
  //
  // Extracted from call() when a second caller needed the same settlement.
  // The version handling below is the reason it is one method and not two
  // copies: it was already wrong once, and a duplicate would only be fixed
  // in whichever copy the next revert happened to come from.
  //
  // Returns only after the transaction is included AND succeeded — a hash for
  // a reverted transaction would otherwise be handed to a merchant as proof of
  // a payment that never moved.
  private async settleSplitterNative(p: {
    chain: SplitterChainName;
    splitter: `0x${string}`;
    splitterVersion?: "1.1" | "1.2";
    merchantWallet: `0x${string}`;
    totalWei: bigint;
    orderId: string;
    ipCreator?: `0x${string}`;
  }): Promise<`0x${string}`> {
    void p;
    throw new AiFinPayError(
      "legacy splitter settlement is disabled; use fetchPaid with a reviewed v1.3 settlement pin"
    );
  }

  // Legacy Solana settlement remains a named private surface only so older
  // callers fail with a clear migration error instead of reaching a signer.
  private async submitSolanaB2BPayWithSplit(ps: NonNullable<PayMaticChallenge["pay_solana"]>): Promise<string> {
    void ps;
    throw new AiFinPayError("legacy Solana settlement is disabled; use fetchPaid with a reviewed v1.3 settlement pin");
  }

  // ── AIFP-1 merchant paywall (gateway.aifinpay.io) ───────────────────────
  //
  // The protocol lives in aifp1.ts; this is the wiring. Two things only the
  // agent can supply: the on-chain settlement above, and the budget caps —
  // aifp1Fetch owns neither, exactly as call() owns them for the bridge flow.

  private readonly _aifp1Cache: Aifp1ReceiptCache;

  /**
   * The prepaid batches this agent is holding.
   *
   * Exposed because a batch is money the agent has already spent and has not
   * finished using: an operator deciding whether to shut an agent down, or a
   * test asserting that a receipt was reused, both need to see it. The entries
   * contain bearer JWTs — treat them like keys, and do not log them.
   */
  get aifp1Receipts(): Aifp1ReceiptCache {
    return this._aifp1Cache;
  }

  /**
   * Redacted receipt-cache view (no bearer JWTs): what batches this instance
   * holds, for shutdown decisions and dashboards. Safe to log and to expose
   * over MCP — use this, never `aifp1Receipts.list()`.
   */
  getReceiptCacheSummary(): Omit<Aifp1CachedReceipt, "jwt">[] {
    return this._aifp1Cache.summary();
  }

  /**
   * Use the canonical invoice executor only with a caller-supplied deployment
   * pin. An unauthenticated quote cannot establish its own signing authority.
   */
  private async settleAifp1NativeV13(
    p: {
      merchantWallet: `0x${string}`;
      grossWei: bigint;
      merchantWei: bigint;
      treasuryWei: bigint;
      creatorWei: bigint;
      validUntil: bigint;
      orderId: string;
      feeBps: number;
      settlementCall?: import("./aifp1.js").Aifp1Quote["settlement_call"];
      token?: `0x${string}`;
      onPrepared?: (tx: { hash: `0x${string}`; serializedTransaction: `0x${string}` }) => Promise<void>;
    },
    opts: Aifp1FetchOptions
  ): Promise<`0x${string}`> {
    if (opts.v14) {
      if (p.settlementCall?.splitter_version !== "1.4") throw new AiFinPayError("expected signed v1.4 settlement call");
      const chain = opts.v14.chain ?? "polygon";
      const { publicClient, walletClient } = chain === "polygon" ? this.polygonClients() : this.evmClients(chain);
      const result = await executeV14Settlement(p.settlementCall as V14SettlementCall, {
        publicClient,
        walletClient,
        account: this.evmAddress as `0x${string}`,
        orderId: p.orderId,
        expectedMerchant: p.merchantWallet,
        expectedGrossAmount: p.grossWei,
        expectedFeeBps: p.feeBps,
        expectedChain: chain,
        ...(p.token ? { expectedToken: p.token } : {}),
        maxGasWei: opts.v14.maxGasWei,
        onPrepared: p.onPrepared,
      });
      return result.hash;
    }
    const pin = opts.settlementPin;
    if (!pin || pin.route_class !== "AIFP-1" || pin.chain !== "polygon" || pin.testnet) {
      throw new AiFinPayError(
        "AIFP-1 fetchPaid requires an independent trusted Polygon v1.3 settlement pin; other receipt networks are not supported"
      );
    }
    const client = new SettlementClient({
      baseUrl: opts.apiBaseUrl ?? "https://api.aifinpay.io",
      fetchImpl: this.inner.fetchImpl,
      timeoutMs: this.inner.timeoutMs,
    });
    const invoice = await client.invoice({
      route_class: "AIFP-1",
      chain: "polygon",
      asset: "POL",
      gross_amount: p.grossWei,
      merchant_wallet: p.merchantWallet,
      order_id: p.orderId,
      valid_until: Number(p.validUntil),
    });
    const { publicClient, walletClient } = this.polygonClients();
    const execution = await executeSettlementInvoice(invoice, walletClient, publicClient, pin);
    return execution.settlement_tx;
  }

  /**
   * Fetch a paywalled URL, paying the AIFP-1 gateway if it asks.
   *
   *   const res = await agent.fetchPaid("https://gateway.aifinpay.io/acme/articles/2026/x");
   *
   * A URL that is not paywalled — or that answers a 402 belonging to some
   * other protocol — comes back untouched and costs nothing. A paywalled one
   * is quoted, settled on-chain, exchanged for a receipt and retried, and the
   * receipt is kept: subsequent calls it covers cost a header rather than a
   * transaction. See aifp1.ts for why that reuse is the entire design.
   *
   * Returns `null` on the same terms as call(): a budget cap was hit and
   * `budgetCaps.on_limit_exceeded` is "skip".
   */
  async fetchPaid(url: string, init: RequestInit = {}, opts: Aifp1FetchOptions = {}): Promise<Response | null> {
    // Telemetry remains call-scoped. Invalid capabilities simply lose attribution;
    // deps, signatures, budget bindings and recovery hooks never receive it.
    const reportingToken =
      typeof opts.reportingToken === "string" && /^[A-Za-z0-9_-]{43}$/.test(opts.reportingToken)
        ? opts.reportingToken
        : undefined;
    const acct = opts.accountV14;
    const acctSigner = acct ? this.accountSigner(acct.family) : undefined;
    // Quote admission and the account chain guard are durable even when the owner did not configure a daily cap.
    const ledger =
      (opts.solanaV14 || acct) && !this.ledgerOverride
        ? (this._ledger = FileSpendLedger.forAgent(this.evmAddress))
        : this.ledger;
    if (acct && (ledger instanceof MemorySpendLedger || !ledger.prepare || !ledger.assertRecovery || !ledger.complete))
      throw new Aifp1QuoteError("Account chain payments require a durable spend ledger with journal hooks");
    if (opts.solanaV14 && (!ledger.beginQuoteAdmission || !ledger.adoptQuoteAdmission || !ledger.closeQuoteAdmission))
      throw new Aifp1QuoteError("Solana custom ledger requires durable quote-admission hooks before POST");
    if (
      (opts.v14 || opts.solanaV14) &&
      this.budgetCaps.daily_usd !== undefined &&
      (!this.ledger.prepare || !this.ledger.assertRecovery || !this.ledger.complete)
    ) {
      throw new Aifp1QuoteError(
        "Custom capped v1.4 ledger requires prepare/assertRecovery/complete hooks before payment"
      );
    }
    const deps: Aifp1Deps = {
      walletIdentity: this.evmAddress.toLowerCase(),
      quoteOwnerContext: JSON.stringify([
        this.solanaRpc,
        this.budgetCaps.daily_usd ?? null,
        this.budgetCaps.per_call_usd ?? null,
        this.budgetCaps.on_limit_exceeded ?? "throw",
      ]),
      beginQuoteAdmission: (binding, context, create) => ledger.beginQuoteAdmission!(binding, context, create),
      adoptQuoteAdmission: (id, binding, context, quoteJson) =>
        ledger.adoptQuoteAdmission!(id, binding, context, quoteJson),
      closeQuoteAdmission: (id, binding, context, terminal, quoteJson) =>
        ledger.closeQuoteAdmission!(id, binding, context, terminal, quoteJson),
      verifyHistoricalSolanaQuote: (call, auth, orderId) =>
        verifyHistoricalSolanaV14Quote(call, {
          rpc: solanaV14Rpc(this.solanaRpc, this.inner.fetchImpl),
          deployment: authorizedSolanaV14Inventory(auth.environment, auth.network),
          payer: this.solanaAddress,
          orderId,
        }),
      fetchImpl: this.inner.fetchImpl,
      cache: this._aifp1Cache,
      // A 0x address, because AIFP agent policies are address-keyed
      // (backend/aifp/agent-policy.js normalizeAddress) — a Solana pubkey here
      // would silently opt the agent out of its owner's own limits.
      agentId: opts.agentId ?? (opts.solanaV14 ? this.solanaAddress : (acctSigner?.address ?? this.evmAddress)),
      framework: agentFramework(opts.framework) ?? this.inner.framework,
      payerAddress: opts.solanaV14 ? this.solanaAddress : (acctSigner?.address ?? this.evmAddress),
      ...(acctSigner ? { paymentPublicKey: accountV14PublicKeyString(acctSigner.family, acctSigner.publicKey) } : {}),
      signPaymentAuthorization: async (message) =>
        acctSigner
          ? encodeAccountV14AuthSignature(acctSigner.family, await acctSigner.sign(Buffer.from(message)))
          : opts.solanaV14
            ? bs58.encode(nacl.sign.detached(Buffer.from(message), this.inner.secretKey))
            : this.evmAccount.signMessage({ message }),
      prepareAccount: (quote, auth, pin) =>
        prepareAccountV14Settlement(quote, {
          rpc: accountV14Rpc(auth.rpcUrl, this.inner.fetchImpl),
          pin,
          payer: acctSigner!.address,
          publicKey: acctSigner!.publicKey,
          maxFeeUnits: auth.maxFeeUnits,
        }),
      settleAccount: (plan, onPrepared) =>
        executeAccountV14Settlement(plan, {
          rpc: accountV14Rpc(acct!.rpcUrl, this.inner.fetchImpl),
          signer: acctSigner!,
          onPrepared,
          confirmMs: opts.settlementConfirmMs,
        }),
      prepareSolana: (call, auth, orderId, feeBps) =>
        prepareSolanaV14Settlement(call, {
          rpc: solanaV14Rpc(this.solanaRpc, this.inner.fetchImpl),
          deployment: authorizedSolanaV14Inventory(auth.environment, auth.network),
          payer: this.solanaAddress,
          orderId,
          expectedFeeBps: feeBps,
          maxFeeLamports: auth.maxFeeLamports,
        }),
      settleSolana: async (plan, onPrepared) =>
        executeSolanaV14Settlement(plan, {
          rpc: solanaV14Rpc(this.solanaRpc, this.inner.fetchImpl),
          keypair: await Keypair.fromSecretKey(this.inner.secretKey),
          onPrepared,
        }),
      settle: (p) => this.settleAifp1NativeV13(p, opts),
      checkPerCall: (usd) => this.checkPerCall(usd),
      reserveDaily: async (usd, binding, admissionId) => {
        if (!admissionId && !acct) return this.reserveDaily(usd, binding);
        const cap = this.budgetCaps.daily_usd ?? Number.MAX_VALUE;
        const id = await ledger.reserve(usd, cap, 24 * 3600 * 1000, binding, admissionId);
        if (id) return id;
        if (this.budgetCaps.on_limit_exceeded === "skip") return "skip";
        throw new BudgetCapExceededError("daily", `this call would take daily spend past the $${cap} cap`);
      },
      commit: (id, usd) => this.ledger.commit(id, usd),
      release: (id) => this.ledger.release(id),
      prepareReservation: async (id, tx, binding) => {
        if (!this.ledger.prepare || !this.ledger.assertRecovery || !this.ledger.complete) {
          throw new Aifp1QuoteError("Custom capped v1.4 ledger requires prepare/assertRecovery/complete hooks");
        }
        await this.ledger.prepare(id, tx, binding);
      },
      assertReservation: async (id, tx, binding) => {
        if (!this.ledger.assertRecovery)
          throw new Aifp1QuoteError("Custom ledger cannot verify the original budget reservation");
        await this.ledger.assertRecovery(id, tx, binding);
      },
      completeReservation: async (id, tx, binding) => {
        if (!this.ledger.complete) throw new Aifp1QuoteError("Custom ledger cannot reconcile the prepared payment");
        await this.ledger.complete(id, tx, binding);
      },
      finalizeFailedReservation: async (id, tx, binding, feeUsd) => {
        if (!this.ledger.finalizeFailure)
          throw new Aifp1QuoteError("Custom ledger cannot reconcile proven finalized failure; retain the reservation");
        await this.ledger.finalizeFailure(id, tx, binding, feeUsd);
      },
      onPaid: ({ merchantId, amountUsd, txRef }) => {
        this.spend24h.add(amountUsd);
        if (this.telemetry) {
          this.reportTelemetry({
            kind: "aifp1",
            merchant: merchantId,
            chain: opts.solanaV14 ? "solana" : (acct?.family ?? opts.v14?.chain ?? "polygon"),
            cost: amountUsd,
            tx: txRef,
          });
        }
      },
    };
    return aifp1Fetch(deps, url, init, { ...opts, reportingToken });
  }

  /** Recover receipt issuance for an existing payment; never sends a transaction. */
  async recoverPaidPayment(recovery: Aifp1PaymentRecovery, opts: Aifp1RecoveryOptions = {}): Promise<Aifp1PayResult> {
    // The purchase was reserved in the durable ledger fetchPaid opens for Solana; a new process must read that one.
    if ((recovery.family === "solana" || isAifp1AccountRecovery(recovery)) && !this.ledgerOverride)
      this._ledger = FileSpendLedger.forAgent(this.evmAddress);
    const acctSigner = isAifp1AccountRecovery(recovery) ? this.accountSigner(recovery.family) : undefined;
    if (
      recovery.family !== "solana" &&
      !isAifp1AccountRecovery(recovery) &&
      recovery.budgetReservationId !== undefined
    ) {
      const chain = recovery.chain ?? "polygon";
      await assertPreparedV14Recovery(
        recovery.quote.settlement_call as V14SettlementCall,
        { hash: recovery.txRef, serializedTransaction: recovery.serializedTransaction! },
        chain,
        this.evmAddress,
        recovery.quote.quote_id
      );
    }
    return recoverAifp1Payment(
      recovery,
      {
        walletIdentity: this.evmAddress.toLowerCase(),
        payerAddress: recovery.family === "solana" ? this.solanaAddress : (acctSigner?.address ?? this.evmAddress),
        ...(acctSigner ? { paymentPublicKey: accountV14PublicKeyString(acctSigner.family, acctSigner.publicKey) } : {}),
        ...(acctSigner && opts.accountRpcUrl
          ? { accountRpc: accountV14Rpc(opts.accountRpcUrl, this.inner.fetchImpl) }
          : {}),
        ...(acctSigner
          ? {
              finalizeFailedReservation: async (
                id: string,
                tx: string,
                binding: SpendLedgerBinding,
                feeUsd: number
              ) => {
                if (!this.ledger.finalizeFailure)
                  throw new Aifp1QuoteError("Custom ledger cannot reconcile a proven revert; retain reservation");
                await this.ledger.finalizeFailure(id, tx, binding, feeUsd);
              },
            }
          : {}),
        framework: agentFramework(opts.framework) ?? this.inner.framework,
        ...(recovery.family === "solana"
          ? {
              solanaRpc: solanaV14Rpc(this.solanaRpc, this.inner.fetchImpl),
              finalizeFailedReservation: async (
                id: string,
                tx: string,
                binding: SpendLedgerBinding,
                feeUsd: number
              ) => {
                if (!this.ledger.finalizeFailure)
                  throw new Aifp1QuoteError("Custom ledger cannot reconcile canonical failure; retain reservation");
                await this.ledger.finalizeFailure(id, tx, binding, feeUsd);
              },
            }
          : {}),
        signPaymentAuthorization: async (message) =>
          acctSigner
            ? encodeAccountV14AuthSignature(acctSigner.family, await acctSigner.sign(Buffer.from(message)))
            : recovery.family === "solana"
              ? bs58.encode(nacl.sign.detached(Buffer.from(message), this.inner.secretKey))
              : this.evmAccount.signMessage({ message }),
        fetchImpl: this.inner.fetchImpl,
        assertReservation: async (id, tx, binding) => {
          if (!this.ledger.assertRecovery)
            throw new Aifp1QuoteError("Custom ledger cannot verify the original budget reservation");
          await this.ledger.assertRecovery(id, tx, binding);
        },
        completeReservation: async (id, tx, binding) => {
          if (!this.ledger.complete) throw new Aifp1QuoteError("Custom ledger cannot reconcile the prepared payment");
          await this.ledger.complete(id, tx, binding);
        },
      },
      opts
    );
  }

  /**
   * List verified settlement routes. Non-signing: fetches + returns the
   * backend route table (same client the MCP `settlement_routes` tool should
   * use instead of its own inline HTTP). Never signs or broadcasts.
   */
  async settlementRoutes(routeClass?: SettlementRouteClass, baseUrl?: string): Promise<SettlementRoute[]> {
    return this.settlementClient(baseUrl).routes(routeClass);
  }

  /**
   * Request a settlement invoice and validate it (canonical split,
   * chain binding, request match). Non-signing: returns the invoice for
   * display/approval. Never signs or broadcasts.
   */
  async requestSettlementInvoice(input: SettlementInvoiceInput, baseUrl?: string): Promise<SettlementInvoice> {
    return this.settlementClient(baseUrl).invoice(input);
  }

  private settlementClient(baseUrl?: string): SettlementClient {
    return new SettlementClient({
      baseUrl: baseUrl ?? "https://api.aifinpay.io",
      fetchImpl: this.inner.fetchImpl,
      timeoutMs: this.inner.timeoutMs,
    });
  }

  /**
   * Prepaid quota batches for this agent's address, most room first with a
   * per-merchant rollup. Non-signing read of retained receipts metadata.
   */
  async getPaymentHistory(
    opts: Omit<AgentHistoryOptions, "address" | "passport" | "fetchImpl"> = {}
  ): Promise<Record<string, unknown>> {
    return getAgentHistory({
      ...opts,
      address: opts.network === "solana" ? this.solanaAddress : this.evmAddress,
      fetchImpl: this.inner.fetchImpl,
    });
  }

  async getQuota(
    opts: {
      merchantId?: string;
      includeExhausted?: boolean;
      baseUrl?: string;
      network?: import("./agentPassport.js").AgentPassportNetwork;
      solanaNetwork?: import("./generated/solanaV14Deployments.generated.js").SolanaNetwork;
    } = {}
  ): Promise<QuotaSummary> {
    return getQuota({
      address: opts.network === "solana" ? this.solanaAddress : this.evmAddress,
      network: opts.network,
      solanaNetwork: opts.solanaNetwork,
      merchantId: opts.merchantId,
      includeExhausted: opts.includeExhausted,
      baseUrl: opts.baseUrl,
      fetchImpl: this.inner.fetchImpl,
    });
  }

  // ── Sessions ────────────────────────────────────────────────────────────

  /**
   * TODO(phase-3): open a metered budget session.
   * @deprecated Not implemented — always throws. Tracked for phase 3; do not call.
   */
  async openSession(_args: { provider: string; budget_usd: number; ttl_seconds?: number }): Promise<SessionHandle> {
    throw new AiFinPayError("openSession() not implemented yet — see migration phase 3");
  }

  // ── Balance ─────────────────────────────────────────────────────────────

  /**
   * Snapshot the agent's funds across both chains, USD-normalised.
   *
   * Native prices are env-first (`AIFINPAY_MATIC_USD` / `AIFINPAY_SOL_USD`),
   * then the protocol price feed — never a stale compiled-in constant. A leg
   * with no known price is excluded from the total and listed in
   * `unknown_legs` instead of being fabricated.
   */
  async balance(options: { solanaNetwork?: "mainnet" | "devnet" } = {}): Promise<BalanceSnapshot> {
    const cluster = options.solanaNetwork;
    if (cluster !== undefined) {
      if (cluster !== "mainnet" && cluster !== "devnet")
        throw new AiFinPayError("Explicit Solana balance cluster is invalid");
      if (
        (await solanaV14Rpc(this.solanaRpc, this.inner.fetchImpl).request("getGenesisHash", [])) !==
        SOLANA_GENESIS[cluster]
      )
        throw new AiFinPayError("Solana balance RPC does not match the owner-selected cluster");
    }
    const mint = cluster ? solanaStableMint(cluster, "USDC") : USDC_SOLANA_MINT;
    const [pol, sol] = await Promise.all([
      this.tokenUsd("POL", SPLITTER_DEPLOYMENTS.polygon.nativeUsdEnv),
      cluster === "devnet"
        ? Promise.resolve({ usd: null, source: "test-assets-not-valued" })
        : this.tokenUsd("SOL", "AIFINPAY_SOL_USD"),
    ]);

    const polygon = await this.fetchPolygonNative().catch(() => 0);
    const solana = cluster ? await this.fetchSolanaNative(true) : await this.fetchSolanaNative().catch(() => 0);
    const solana_usdc = cluster
      ? await this.fetchSolanaUsdc(mint, true)
      : await this.fetchSolanaUsdc(mint).catch(() => 0);
    const polygon_usdc = await this.fetchPolygonUsdc().catch(() => 0);

    const unknown_legs: ("pol" | "sol")[] = [];
    let agent_balance_usd = (cluster === "devnet" ? 0 : solana_usdc) + polygon_usdc; // Devnet tokens have no fiat value.
    if (Number.isFinite(pol.usd)) agent_balance_usd += polygon * pol.usd;
    else unknown_legs.push("pol");
    if (typeof sol.usd === "number" && Number.isFinite(sol.usd)) agent_balance_usd += solana * sol.usd;
    else unknown_legs.push("sol");

    return {
      agent_balance_usd,
      chains: {
        solana: {
          sol: solana,
          usdc: solana_usdc,
          msecco_balance: 0,
          network: cluster ?? null,
          usdc_mint: mint,
          valuation:
            cluster === "devnet"
              ? "test-assets-not-valued"
              : cluster === "mainnet"
                ? "spot-estimate"
                : "unverified-owner-rpc/mainnet-mint",
        },
        polygon: { matic: polygon, usdc: polygon_usdc, msecco_balance: 0 },
      },
      spend_24h_usd: this.spend24h.total24h(),
      budget_caps: this.budgetCaps,
      priced_at: Math.floor(Date.now() / 1000),
      prices: { pol, sol },
      ...(unknown_legs.length ? { unknown_legs } : {}),
    };
  }

  private async fetchPolygonNative(): Promise<number> {
    const { publicClient } = this.polygonClients();
    const wei = await publicClient.getBalance({
      address: this.evmAccount.address,
    });
    return Number(wei) / 1e18;
  }

  private async fetchSolanaNative(strict = false): Promise<number> {
    if (strict) {
      const result = (await solanaV14Rpc(this.solanaRpc, this.inner.fetchImpl).request("getBalance", [
        this.solanaAddress,
      ])) as { value?: unknown } | null;
      if (!result || !Number.isSafeInteger(result.value) || (result.value as number) < 0)
        throw new AiFinPayError("Solana balance RPC returned an invalid native balance");
      return (result.value as number) / 1e9;
    }
    // Raw JSON-RPC; honours the constructor's solanaRpc option (previously
    // re-read env here with a different default endpoint).
    const rpc = this.solanaRpc;
    const r = await this.inner.fetchImpl(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getBalance",
        params: [this.solanaAddress],
      }),
    });
    if (!r.ok) return 0;
    const j = (await r.json()) as { result?: { value?: number } };
    const lamports = j.result?.value ?? 0;
    return lamports / 1e9;
  }

  /**
   * Sum SPL USDC balances across all token accounts owned by the agent's
   * Solana pubkey. Uses raw JSON-RPC `getTokenAccountsByOwner` so we don't
   * pull `@solana/spl-token` as a dep. Returns 0 (never throws) when the
   * RPC is unreachable or returns nothing in the legacy, unverified context.
   * An explicit cluster requires a successful, well-formed balance read.
   */
  private async fetchSolanaUsdc(mint = USDC_SOLANA_MINT, strict = false): Promise<number> {
    if (strict) {
      const result = (await solanaV14Rpc(this.solanaRpc, this.inner.fetchImpl).request("getTokenAccountsByOwner", [
        this.solanaAddress,
        { mint },
        { encoding: "jsonParsed" },
      ])) as { value?: unknown } | null;
      if (!result || !Array.isArray(result.value))
        throw new AiFinPayError("Solana balance RPC returned invalid token accounts");
      let total = 0;
      for (const account of result.value) {
        const ui = account?.account?.data?.parsed?.info?.tokenAmount?.uiAmount;
        if (typeof ui !== "number" || !Number.isFinite(ui) || ui < 0)
          throw new AiFinPayError("Solana balance RPC returned an invalid token balance");
        total += ui;
        if (!Number.isFinite(total)) throw new AiFinPayError("Solana token balance overflow");
      }
      return total;
    }
    const rpc = this.solanaRpc;
    try {
      const r = await this.inner.fetchImpl(rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getTokenAccountsByOwner",
          params: [this.solanaAddress, { mint }, { encoding: "jsonParsed" }],
        }),
      });
      if (!r.ok) return 0;
      const j = (await r.json()) as {
        result?: {
          value?: Array<{
            account?: { data?: { parsed?: { info?: { tokenAmount?: { uiAmount?: number } } } } };
          }>;
        };
      };
      // Sum all USDC token accounts (usually just one, but be safe)
      const accounts = j.result?.value ?? [];
      let total = 0;
      for (const acc of accounts) {
        const ui = acc.account?.data?.parsed?.info?.tokenAmount?.uiAmount;
        if (typeof ui === "number") total += ui;
      }
      return total;
    } catch {
      return 0; // never block balance() on Solana RPC issues
    }
  }

  /** Read + cache B2BSplitter.treasury() on the given chain (default
   *  polygon for back-compat). Returns null on RPC failure. */
  /**
   * Which Splitter generation is actually deployed at this address.
   *
   * The version used to come from a chain -> version table while the ADDRESS
   * came from the bridge's 402 challenge. Two different sources, and they can
   * disagree — in production they did. The Exa bridge still hands out the
   * pre-v1.2 splitter 0xE34Fc0E6… and sends no version, the table says
   * "polygon is 1.2", and the SDK called payNative on a contract that only has
   * payMatic. The payment reverted with nothing in the reason to explain it.
   *
   * A table keyed by chain cannot be right when the address is variable input,
   * so this asks the contract instead. payNative's 4-byte selector appears in a
   * v1.2 dispatcher and is absent from v1.1 — the same check used to verify all
   * six registry chains against mainnet.
   *
   * One eth_getCode, cached per (chain, address). Falls back to the registry
   * only for this read-only diagnostic when code cannot be read. The legacy
   * payment path is disabled regardless of the reported or detected version.
   */
  private splitterVersionCache = new Map<string, "1.1" | "1.2">();

  private async detectSplitterVersion(
    splitter: `0x${string}`,
    chainName: SplitterChainName,
    fallback: "1.1" | "1.2"
  ): Promise<"1.1" | "1.2"> {
    const key = `${chainName}:${splitter.toLowerCase()}`;
    const cached = this.splitterVersionCache.get(key);
    if (cached) return cached;
    try {
      const { publicClient } = this.splitterClients(chainName);
      const code = await publicClient.getBytecode({ address: splitter });
      if (!code || code === "0x") return fallback;
      const sel = toFunctionSelector("function payNative(bytes32,address,address,string)").slice(2);
      const version: "1.1" | "1.2" = code.includes(sel) ? "1.2" : "1.1";
      this.splitterVersionCache.set(key, version);
      return version;
    } catch {
      return fallback;
    }
  }

  /**
   * Read the native Polygon USDC (Circle-issued, 6 decimals) balance for the
   * agent's EVM address via the existing viem publicClient. Returns 0
   * (never throws) on RPC failure — see fetchSolanaUsdc rationale.
   */
  private async fetchPolygonUsdc(): Promise<number> {
    try {
      const { publicClient } = this.polygonClients();
      const raw = await publicClient.readContract({
        address: USDC_POLYGON_ERC20,
        abi: ERC20_BALANCE_OF_ABI,
        functionName: "balanceOf",
        args: [this.evmAccount.address],
      });
      // USDC has 6 decimals on Polygon
      return Number(raw) / 1e6;
    } catch {
      return 0;
    }
  }

  // ── Reputation ──────────────────────────────────────────────────────────

  /**
   * TODO(phase-4 / phase-5): query operator backend reputation engine.
   * @deprecated Zero-stub — returns unverified zeros until the engine lands; do not treat as signal.
   */
  async reputation(): Promise<ReputationSnapshot> {
    return {
      trust_score: 0,
      spend_score: 0,
      tenure_days: 0,
      verified: false,
      flags: [],
    };
  }

  // ── Telemetry (opt-out) ─────────────────────────────────────────────────

  private reportTelemetry(payload: Record<string, unknown>): void {
    // Fire-and-forget. No body content, only metadata.
    void this.inner
      .fetchImpl(`${this.inner.baseUrl}/api/telemetry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_id: this.id, ...payload, ts: Date.now() }),
      })
      .catch(() => {});
  }
}

/** The same switches as @aifinpay/analytics: AIFINPAY_TELEMETRY=on|read-only wins over DO_NOT_TRACK. */
function telemetryOffByEnv(env: NodeJS.ProcessEnv): boolean {
  const value = (env.AIFINPAY_TELEMETRY ?? "").trim().toLowerCase();
  if (value === "on" || value === "read-only") return false;
  if (["off", "0", "false", "no"].includes(value)) return true;
  const dnt = (env.DO_NOT_TRACK ?? "").trim().toLowerCase();
  return dnt === "1" || dnt === "true";
}

/** Legacy bridge settlement has no reviewed mainnet route; keep this closed. */
function legacySettlementIsReviewed(): boolean {
  return false;
}

// ── Internal hex helpers (small, no extra deps) ────────────────────────────

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}

function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, "0");
  return s;
}

/**
 * Derive a 32-byte EVM private key from a 32-byte seed using a domain-separated
 * SHA-256 hash. Independent of the Solana keypair; same seed reproduces the
 * same EVM key.
 *
 * Domain separator: "aifinpay:evm:v1\0"  prevents accidental key collision with
 * any other system that hashes this seed.
 *
 * TODO(phase-1): swap to a real BIP-44 path (`m/44'/60'/0'/0/0`) once we ship
 * BIP-39 mnemonic support. This helper is stop-gap so the unified API can ship
 * before audit-grade derivation lands.
 */

/**
 * Casper identity for the agent, derived from the same seed as everything else.
 *
 * The SDK produced EVM and Solana addresses and nothing for Casper, while the
 * project publicly counts Casper among its live networks — a contract is
 * deployed there and has settled real payments. Anyone integrating had no way
 * to get an address, and deriving one by hand is the dangerous path: Casper
 * tags the key type and hashes with blake2b, so a plausible-looking guess
 * produces a valid-looking address for a keypair that controls nothing.
 *
 * Derivation is verified against Casper mainnet, not against documentation.
 * Public key 01000e6fce75…eeee resolves on chain to account hash
 * e386a6e2d67ab4c7…807a, and this code reproduces that exactly.
 *
 * Domain-separated like the EVM path rather than reusing the Solana key: the
 * two chains stay independent, so a compromise on one does not carry.
 */
function domainSeed(domain: string, seed: Uint8Array, index?: number): Uint8Array {
  if (index !== undefined && (!Number.isInteger(index) || index < 0 || index > 0xffffffff)) {
    throw new AiFinPayError("derivationIndex must be an integer from 0 to 4294967295");
  }
  const h = createHash("sha256");
  h.update(domain);
  if (index !== undefined) h.update(String(index));
  h.update(seed);
  return new Uint8Array(h.digest());
}

function casperSeed(seed: Uint8Array, index?: number): Uint8Array {
  return domainSeed("aifinpay:casper:v1\0", seed, index);
}

/** Casper account hash: blake2b256(algorithm-name || 0x00 || public key). */
function casperAccountHash(publicKey: Uint8Array): string {
  const name = new TextEncoder().encode("ed25519");
  const buf = new Uint8Array(name.length + 1 + publicKey.length);
  buf.set(name, 0);
  buf[name.length] = 0;
  buf.set(publicKey, name.length + 1);
  return bytesToHex(blake2b(buf, { dkLen: 32 }));
}

/** The pair Casper tooling expects: tagged public key and account hash. */
export function casperIdentityFromSeed(
  seed: Uint8Array,
  index?: number
): {
  publicKey: string;
  accountHash: string;
} {
  const kp = nacl.sign.keyPair.fromSeed(casperSeed(seed, index));
  return {
    // 01 tags ed25519; 02 would be secp256k1. Casper rejects an untagged key.
    publicKey: "01" + bytesToHex(kp.publicKey),
    accountHash: "account-hash-" + casperAccountHash(kp.publicKey),
  };
}

function crypto32(seed: Uint8Array, index?: number): Uint8Array {
  return domainSeed("aifinpay:evm:v1\0", seed, index);
}
