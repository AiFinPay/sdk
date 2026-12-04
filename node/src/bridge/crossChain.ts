// ──────────────────────────────────────────────────────────────────────────
// Cross-chain orchestration via LiFi.
//
// We do NOT depend on @lifi/sdk. We call their public REST API (li.quest/v1)
// directly so the SDK footprint stays tiny and the flow is easy to mock in
// tests. The same approach used by their own quote endpoint examples.
//
// Architectural note — `Obsidian/21 - Unified Agent Economy.md` non-goal:
//   "We do not move funds ourselves. Cross-chain settlement is delegated to
//    established bridges (LiFi, Jupiter, Wormhole) — we orchestrate the
//    sequence and the agent signs every step."
//
// This file is the orchestration layer for EVM↔EVM. Solana↔EVM will live
// in `crossChainSolana.ts` (Phase 1.5b: Wormhole/deBridge + Jupiter swap).
// ──────────────────────────────────────────────────────────────────────────
import { zeroAddress, type PublicClient, type WalletClient } from "viem";
import { AiFinPayError } from "../lib/errors.js";
import { V14_DEPLOYMENTS } from "../generated/v14Deployments.generated.js";
import { pinnedTokenDecimals } from "../config/paymentChains.js";

const LIFI_API = "https://li.quest/v1";

// LiFi's public API answers callers without an API key, within limits listed
// at https://docs.li.fi/api-reference/rate-limits and reported on every
// response in the `ratelimit-limit`, `ratelimit-remaining` and
// `ratelimit-reset` headers. This SDK sends no key. Keyless /quote has the
// tight budget (75 requests per two hours). /status is not named on that page;
// it falls under the looser per-minute limit for other public endpoints.
//
// A 20s poll keeps a full 30-minute wait at 90 status requests, so one long
// Circle CCTP transfer does not crowd out other callers sharing the address.
// The backoff below handles the 429s that still happen.
const DEFAULT_POLL_INTERVAL_MS = 20_000;

// How many unreadable answers in a row before we stop guessing. Low enough
// that a rate-limited caller finds out quickly, high enough to ride out a
// transient 502 from a bridge aggregator mid-transfer.
const MAX_UNREADABLE_POLLS = 5;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** Chain id from the v1.4 registry; a bridge chain without a record is a load error. */
function v14ChainId(network: string): number {
  const id = V14_DEPLOYMENTS[network]?.chainId;
  if (!Number.isSafeInteger(id)) throw new AiFinPayError(`v1.4 registry has no chain id for ${network}`);
  return id!;
}

// ── Supported EVM chains for cross-chain settlement ──────────────────────
// EVM chain IDs (canonical, used by both viem and LiFi).
// The registry mainnets that LiFi's https://li.quest/v1/chains lists.
// botchain, xrplevm and amoy are not listed there, so they are not here.
export const EVM_CHAINS = Object.freeze({
  polygon: v14ChainId("polygon"),
  bsc: v14ChainId("bnb"),
  arbitrum: v14ChainId("arbitrum"),
  optimism: v14ChainId("optimism"),
  base: v14ChainId("base"),
  robinhood: v14ChainId("robinhood"),
  unichain: v14ChainId("unichain"),
  arc: v14ChainId("arc"),
  avalanche: v14ChainId("avalanche"),
});

export type EvmChainName = keyof typeof EVM_CHAINS;

// USDC token addresses per chain, read from the generated v1.4 deployment
// table: the Circle-native variant.

function v14Usdc(chain: string): `0x${string}` | undefined {
  const addr = V14_DEPLOYMENTS[chain]?.splitter.usdc;
  return addr && addr !== zeroAddress ? (addr as `0x${string}`) : undefined;
}

/** A required registry entry: fail at load, never ship `undefined` as an address. */
function requiredV14Usdc(chain: string): `0x${string}` {
  const addr = v14Usdc(chain);
  if (!addr) throw new AiFinPayError(`v1.4 registry has no USDC for ${chain}`);
  return addr;
}

/** Registry network name for a bridge chain name (LiFi says "bsc", the registry "bnb"). */
function registryChain(chain: EvmChainName): string {
  return chain === "bsc" ? "bnb" : chain;
}

/**
 * Native USDC per bridge chain. `robinhood` is present only while the
 * registry pins a USDC there; today it does not, so bridging USDC to or from
 * Robinhood needs explicit token addresses.
 */
export const USDC_NATIVE: Readonly<Record<Exclude<EvmChainName, "robinhood">, `0x${string}`>> &
  Readonly<Partial<Record<"robinhood", `0x${string}`>>> = Object.freeze({
  polygon: requiredV14Usdc("polygon"),
  bsc: requiredV14Usdc("bnb"),
  arbitrum: requiredV14Usdc("arbitrum"),
  optimism: requiredV14Usdc("optimism"),
  base: requiredV14Usdc("base"),
  unichain: requiredV14Usdc("unichain"),
  arc: requiredV14Usdc("arc"),
  avalanche: requiredV14Usdc("avalanche"),
  ...(v14Usdc("robinhood") ? { robinhood: v14Usdc("robinhood") } : {}),
});

/**
 * Decimals of a token on a bridge chain, from the independent pins in
 * paymentChains.ts. USDC is not 6 decimals everywhere (BNB Chain USDC is 18).
 * Undefined when the token is not pinned: callers must not guess.
 */
export function bridgeTokenDecimals(chain: EvmChainName, token: string): 6 | 18 | undefined {
  return pinnedTokenDecimals(registryChain(chain), token);
}

/** Whole-token decimal amount to base units without float scaling past 6 places. */
export function usdcToBaseUnits(amount: number, decimals: 6 | 18): string {
  if (!Number.isFinite(amount) || amount <= 0) throw new AiFinPayError("bridge amount must be a positive number");
  const micro = BigInt(Math.round(amount * 1e6));
  if (micro <= 0n) throw new AiFinPayError("bridge amount is below one base unit of 6-decimal USDC");
  return (micro * 10n ** BigInt(decimals - 6)).toString();
}

// ── Quote types ──────────────────────────────────────────────────────────

export interface BridgeQuoteOptions {
  fromChain: EvmChainName;
  toChain: EvmChainName;
  fromToken: `0x${string}`; // ERC-20 address on source chain
  toToken: `0x${string}`; // ERC-20 address on dest chain
  fromAmount: string; // base units of fromToken (USDC: 6 decimals on most chains, 18 on BNB Chain)
  fromAddress: `0x${string}`; // agent's EVM address
  toAddress?: `0x${string}`; // defaults to fromAddress
  slippage?: number; // 0.005 = 0.5%
  // LiFi accepts `integrator` for analytics + revenue share with project
  // partners. We pass "aifinpay" so all our agent-driven volume is tagged.
  integrator?: string;
}

// Subset of LiFi's quote response shape. Their full schema is large; we
// only type-pin the fields we read. Unknown fields stay accessible via
// `raw_quote.<anything>` for partners who want the full route detail.
export interface BridgeQuote {
  // Human-readable summary
  from: { chain: EvmChainName; token: `0x${string}`; amount: string };
  to: { chain: EvmChainName; token: `0x${string}`; amount: string; amount_min: string };
  fees: { bridge_usd: number; gas_usd: number; total_usd: number };
  eta_seconds: number;
  bridge_tool: string; // "stargate", "across", "circle-cctp", etc.
  // Raw LiFi response. Pass straight to `bridgeExecute()`.
  raw_quote: unknown;
}

interface LifiQuoteResponse {
  estimate: {
    fromAmount: string;
    toAmount: string;
    toAmountMin: string;
    feeCosts?: Array<{ amountUSD?: string; name?: string }>;
    gasCosts?: Array<{ amountUSD?: string }>;
    executionDuration?: number;
  };
  transactionRequest: {
    to: `0x${string}`;
    data: `0x${string}`;
    value: string; // hex (e.g. "0x0")
    gasLimit: string; // hex
    chainId: number;
  };
  tool: string;
  toolDetails?: { name?: string };
  action: {
    fromChainId: number;
    toChainId: number;
    fromToken: { address: `0x${string}` };
    toToken: { address: `0x${string}` };
  };
}

// ── Quote ────────────────────────────────────────────────────────────────

export async function bridgeQuote(opts: BridgeQuoteOptions): Promise<BridgeQuote> {
  const fromChainId = EVM_CHAINS[opts.fromChain];
  const toChainId = EVM_CHAINS[opts.toChain];

  const url = new URL(`${LIFI_API}/quote`);
  url.searchParams.set("fromChain", String(fromChainId));
  url.searchParams.set("toChain", String(toChainId));
  url.searchParams.set("fromToken", opts.fromToken);
  url.searchParams.set("toToken", opts.toToken);
  url.searchParams.set("fromAmount", opts.fromAmount);
  url.searchParams.set("fromAddress", opts.fromAddress);
  if (opts.toAddress) url.searchParams.set("toAddress", opts.toAddress);
  if (opts.slippage !== undefined) url.searchParams.set("slippage", String(opts.slippage));
  url.searchParams.set("integrator", opts.integrator ?? "aifinpay");

  const r = await fetch(url.toString());
  if (!r.ok) {
    const detail = await r.text().catch(() => "<unreadable>");
    throw new AiFinPayError(
      `bridgeQuote: LiFi /quote returned ${r.status} for ${opts.fromChain}→${opts.toChain}: ${detail.slice(0, 300)}` +
        // 429 here means the caller ran out of anonymous quota, not that the
        // route does not exist. Without saying so, the message reads as "this
        // pair is unsupported" and sends whoever gets it looking in the wrong
        // place entirely.
        (r.status === 429
          ? ` — this is a RATE LIMIT, not an unsupported route. LiFi allows callers without ` +
            `an API key 75 requests per two hours (see the ratelimit-* response headers).`
          : ``)
    );
  }
  const j = (await r.json()) as LifiQuoteResponse;

  const bridgeUsd = (j.estimate.feeCosts ?? []).reduce((s, f) => s + Number(f.amountUSD ?? 0), 0);
  const gasUsd = (j.estimate.gasCosts ?? []).reduce((s, g) => s + Number(g.amountUSD ?? 0), 0);

  return {
    from: { chain: opts.fromChain, token: opts.fromToken, amount: j.estimate.fromAmount },
    to: {
      chain: opts.toChain,
      token: opts.toToken,
      amount: j.estimate.toAmount,
      amount_min: j.estimate.toAmountMin,
    },
    fees: { bridge_usd: bridgeUsd, gas_usd: gasUsd, total_usd: bridgeUsd + gasUsd },
    eta_seconds: j.estimate.executionDuration ?? 0,
    bridge_tool: j.toolDetails?.name ?? j.tool,
    raw_quote: j,
  };
}

// ── Execute ──────────────────────────────────────────────────────────────

export interface BridgeReceipt {
  source_tx: `0x${string}`;
  source_chain: EvmChainName;
  dest_chain: EvmChainName;
  bridge_tool: string;
  status: "submitted" | "pending" | "done" | "failed";
  // dest_tx is populated only after polling status until completion.
  // Call `bridgeWaitForArrival()` separately if you need it inline.
  dest_tx?: string;
}

/**
 * Submit the source-chain transaction returned by `bridgeQuote()`.
 * Caller supplies a viem walletClient connected to the SOURCE chain (the
 * agent's wallet on `opts.fromChain`). We don't switch chains for the
 * caller — that's an explicit choice to keep this primitive small.
 *
 * The agent signs and submits. AiFinPay never touches the funds.
 */
// LiFi's sentinel for "the chain's own coin", plus the zero address some
// integrators use for the same thing.
const NATIVE_SENTINELS = new Set(["0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", zeroAddress]);

// A bridge of this size should never need more than this much gas. The cap is
// generous — real LiFi routes land far below it — and exists so a quote cannot
// name a number that empties the wallet through the fee alone.
const MAX_BRIDGE_GAS = 3_000_000n;

// LiFi's router (the "diamond") on each bridge chain, keyed by chain id. These
// are trust pins: bridgeExecute() signs only transactions addressed to the
// router of the chain the wallet is on. Source: `diamondAddress` in
// https://li.quest/v1/chains. The address is not the same everywhere —
// Robinhood, Unichain and Arc each have their own — so a new chain needs its own entry,
// checked against that endpoint; without one, bridging from it is refused.
const LIFI_ROUTERS: Readonly<Record<number, string>> = Object.freeze({
  [EVM_CHAINS.polygon]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
  [EVM_CHAINS.bsc]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
  [EVM_CHAINS.arbitrum]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
  [EVM_CHAINS.optimism]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
  [EVM_CHAINS.base]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
  [EVM_CHAINS.robinhood]: "0xb477751b76cf82d00a686a1232f5fcd772414af3",
  [EVM_CHAINS.unichain]: "0x864b314d4c5a0399368609581d3e8933a63b9232",
  [EVM_CHAINS.arc]: "0xa4072583658fae592a3506a42431cb6316a8d40b",
  [EVM_CHAINS.avalanche]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
});

/**
 * Refuse to sign a transaction that does not match the quote it came with.
 *
 * bridgeExecute() previously took `to`, `data`, `value` and `gasLimit` straight
 * from `raw_quote.transactionRequest` and checked only the chain id. Since
 * bridgeExecute() accepts any object shaped like a BridgeQuote, and since
 * raw_quote is whatever an HTTP response said, the effect was that an
 * attacker-supplied or tampered quote could have the agent sign a transfer of
 * its own funds to any address.
 *
 * The calldata is not something this SDK can meaningfully validate — it is a
 * router's business. What it can do is refuse the shapes that move money in
 * ways the quote never described:
 *
 *   Bridging an ERC-20 sends no native value at all. Any value on such a quote
 *   is money leaving by a route the human-readable summary does not mention.
 *
 *   Bridging the native coin sends exactly the amount quoted. More than that
 *   is, again, unquoted.
 *
 *   The destination must be LiFi's router on the chain the wallet is on.
 *   "Any contract" is not enough: the token contract is a contract, and
 *   `transfer(attacker, balance)` sent to it passes every other check here.
 *
 *   The router must have code. If the RPC cannot say, nothing is signed.
 */
async function assertQuoteMatchesTransaction(
  quote: BridgeQuote,
  tx: { to: `0x${string}`; value?: string; gasLimit?: string; chainId: number },
  publicClient: PublicClient
): Promise<void> {
  const router = LIFI_ROUTERS[tx.chainId];
  if (!router) {
    throw new AiFinPayError(`bridgeExecute: no LiFi router is pinned for chain ${tx.chainId} — refusing to sign.`);
  }
  if (String(tx.to).toLowerCase() !== router) {
    throw new AiFinPayError(
      `bridgeExecute: quote sends the transaction to ${tx.to}, which is not the LiFi router ` +
        `${router} on chain ${tx.chainId} — refusing to sign.`
    );
  }

  const value = BigInt(tx.value || "0x0");
  const fromToken = String(quote.from?.token ?? "").toLowerCase();
  const quotedAmount = BigInt(quote.from?.amount ?? "0");
  const bridgingNative = NATIVE_SENTINELS.has(fromToken);

  if (!bridgingNative && value !== 0n) {
    throw new AiFinPayError(
      `bridgeExecute: quote bridges token ${quote.from?.token} but the transaction sends ` +
        `${value} native units. A token bridge sends no native value — refusing to sign.`
    );
  }
  if (bridgingNative && value > quotedAmount) {
    throw new AiFinPayError(
      `bridgeExecute: transaction sends ${value} native units but the quote is for ` +
        `${quotedAmount} — refusing to sign for more than was quoted.`
    );
  }

  const gas = tx.gasLimit ? BigInt(tx.gasLimit) : 0n;
  if (gas > MAX_BRIDGE_GAS) {
    throw new AiFinPayError(
      `bridgeExecute: quote asks for ${gas} gas, above the ${MAX_BRIDGE_GAS} ceiling — refusing to sign.`
    );
  }

  let code: string | undefined;
  try {
    code = await publicClient.getBytecode({ address: tx.to });
  } catch (err) {
    throw new AiFinPayError(
      `bridgeExecute: could not confirm that ${tx.to} has code (${String(err)}) — refusing to sign.`
    );
  }
  if (!code || code === "0x") {
    throw new AiFinPayError(
      `bridgeExecute: quote sends funds to ${tx.to}, which has no code. Bridge routers are ` +
        `contracts — refusing to sign a transfer to a plain address.`
    );
  }
}

export async function bridgeExecute(
  quote: BridgeQuote,
  walletClient: WalletClient,
  publicClient: PublicClient
): Promise<BridgeReceipt> {
  const raw = quote.raw_quote as LifiQuoteResponse;
  const tx = raw.transactionRequest;
  if (!tx) {
    throw new AiFinPayError(
      `bridgeExecute: quote has no transactionRequest — likely returned by /quote/toAmount which we don't use`
    );
  }

  // Sanity-check that the wallet client is on the source chain.
  const chainId = await walletClient.getChainId();
  if (chainId !== tx.chainId) {
    throw new AiFinPayError(
      `bridgeExecute: walletClient is on chain ${chainId}, quote requires ${tx.chainId} (${quote.from.chain})`
    );
  }

  const account = walletClient.account;
  if (!account) {
    throw new AiFinPayError(`bridgeExecute: walletClient has no account — pass account: at creation`);
  }

  await assertQuoteMatchesTransaction(quote, tx, publicClient);

  const hash = await walletClient.sendTransaction({
    account,
    to: tx.to,
    data: tx.data,
    value: BigInt(tx.value || "0x0"),
    gas: tx.gasLimit ? BigInt(tx.gasLimit) : undefined,
    chain: null,
  });

  // Wait for source-chain inclusion only. Dest-chain arrival is async —
  // caller polls via `bridgeWaitForArrival(hash)` if they care.
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    return {
      source_tx: hash,
      source_chain: quote.from.chain,
      dest_chain: quote.to.chain,
      bridge_tool: quote.bridge_tool,
      status: "failed",
    };
  }

  return {
    source_tx: hash,
    source_chain: quote.from.chain,
    dest_chain: quote.to.chain,
    bridge_tool: quote.bridge_tool,
    status: "submitted",
  };
}

// ── Status polling ───────────────────────────────────────────────────────

/**
 * How a bridge ended, from LiFi's status and substatus:
 *   done      DONE/COMPLETED — the requested token arrived.
 *   partial   DONE/PARTIAL — funds arrived on the destination chain, but as a
 *             different token from the one quoted.
 *   refunded  DONE/REFUNDED — funds went back to the sender on the source chain.
 *   failed    FAILED or INVALID.
 * Only "done" means the destination holds what was asked for.
 */
export interface BridgeArrival {
  status: "done" | "partial" | "refunded" | "failed";
  dest_tx?: string;
  raw: unknown;
}

/**
 * Poll LiFi's /v1/status for cross-chain arrival. Stargate/Across typically
 * finalise in 30s-3min; Circle CCTP can take 15-25min on Polygon side.
 *
 * Returns once status is "DONE" or "FAILED", or throws on timeout.
 */
export async function bridgeWaitForArrival(
  sourceTxHash: `0x${string}`,
  opts: {
    pollIntervalMs?: number;
    timeoutMs?: number;
  } = {}
): Promise<BridgeArrival> {
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000; // 30 min ceiling
  const deadline = Date.now() + timeoutMs;

  let consecutiveUnreadable = 0;
  let lastStatusCode = 0;

  while (Date.now() < deadline) {
    const url = `${LIFI_API}/status?txHash=${sourceTxHash}`;
    let r: Response;
    try {
      r = await fetch(url);
    } catch (err) {
      // A dropped connection used to abort the whole wait, so one blip during
      // a 25-minute CCTP transfer lost the observation entirely. It now counts
      // on the same tally as an unreadable answer: "the network is down" and
      // "LiFi will not answer" are the same fact to the caller.
      consecutiveUnreadable += 1;
      if (consecutiveUnreadable >= MAX_UNREADABLE_POLLS) {
        throw new AiFinPayError(
          `bridgeWaitForArrival: cannot REACH LiFi to read the status of ${sourceTxHash} — ` +
            `${consecutiveUnreadable} consecutive network failures, last was ${String(err)}. ` +
            `This is a failure to observe the transfer, NOT evidence that it failed. ` +
            `Check it directly at https://scan.li.fi/tx/${sourceTxHash}`
        );
      }
      await sleep(Math.min(pollMs * 2 ** consecutiveUnreadable, Math.max(0, deadline - Date.now())));
      continue;
    }

    if (r.ok) {
      consecutiveUnreadable = 0;
      const j = (await r.json()) as {
        status?: string;
        substatus?: string;
        receiving?: { txHash?: string };
      };
      if (j.status === "DONE") {
        if (j.substatus === "COMPLETED") return { status: "done", dest_tx: j.receiving?.txHash, raw: j };
        if (j.substatus === "PARTIAL") return { status: "partial", dest_tx: j.receiving?.txHash, raw: j };
        if (j.substatus === "REFUNDED") return { status: "refunded", raw: j };
        // An end state we cannot classify is not a delivery.
        throw new AiFinPayError(
          `bridgeWaitForArrival: LiFi reports ${sourceTxHash} DONE with unrecognised substatus ` +
            `${JSON.stringify(j.substatus)}; not treating it as delivered. ` +
            `Check it at https://scan.li.fi/tx/${sourceTxHash}`
        );
      }
      if (j.status === "FAILED" || j.status === "INVALID") {
        return { status: "failed", raw: j };
      }
      await sleep(Math.min(pollMs, deadline - Date.now()));
      continue;
    }

    // A non-2xx answer used to fall through to the same sleep as "still in
    // flight", which made "LiFi would not tell us" indistinguishable from
    // "it has not arrived". With the old 5s interval that was not academic:
    // the anonymous quota is 75 requests per two hours, so every poll past
    // minute six came back 429, the loop read each one as in-flight, and at
    // the deadline it announced the transfer had not finalised — for a
    // transfer that had. Money moved and the SDK said it had not.
    consecutiveUnreadable += 1;
    lastStatusCode = r.status;
    if (consecutiveUnreadable >= MAX_UNREADABLE_POLLS) {
      throw new AiFinPayError(
        `bridgeWaitForArrival: cannot READ the status of ${sourceTxHash} — LiFi answered ` +
          `${r.status} ${consecutiveUnreadable} times in a row. This is a failure to observe ` +
          `the transfer, NOT evidence that it failed: the funds may already have arrived. ` +
          (r.status === 429
            ? `LiFi is rate-limiting this caller (see the ratelimit-* response headers and ` +
              `https://docs.li.fi/api-reference/rate-limits); raise pollIntervalMs. `
            : ``) +
          `Check it directly at https://scan.li.fi/tx/${sourceTxHash}`
      );
    }

    // 429 carries retry-after; honour it when present, and back off either
    // way so a rate-limited caller stops spending quota it does not have.
    const retryAfterS = Number(r.headers.get("retry-after"));
    const backoff =
      Number.isFinite(retryAfterS) && retryAfterS > 0 ? retryAfterS * 1000 : pollMs * 2 ** consecutiveUnreadable;
    await sleep(Math.min(backoff, Math.max(0, deadline - Date.now())));
  }

  // Deliberately does not say the transfer failed. At the deadline we know
  // only that we never saw it complete, and the two are different facts —
  // one of them is actionable by the agent, the other sends it re-sending
  // money that is already on the other side.
  throw new AiFinPayError(
    `bridgeWaitForArrival: gave up after ${timeoutMs}ms without observing completion of ` +
      `${sourceTxHash}. The transfer may still be in flight or already done` +
      (lastStatusCode ? ` (last status response: HTTP ${lastStatusCode})` : ``) +
      `. Check it at https://scan.li.fi/tx/${sourceTxHash}`
  );
}
