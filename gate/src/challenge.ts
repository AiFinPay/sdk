import type { GateErrorBody, Tier } from "./types.js";
import {
  minRequestsForTier,
  unitPriceUsd,
  weightForTier,
  weightedPrice,
  weightedMinimum,
  validBatch,
} from "./pricing.js";
import { pageAbout } from "./about.js";

/**
 * The 402 body, byte-for-byte what the hosted gateway emits.
 *
 * This is the only documentation an agent gets. It arrives before any
 * relationship exists — no key, no account, no docs page read — so it has to
 * carry the whole purchase path: what this costs, what the smallest batch is,
 * and the four calls that turn a 402 into a 200.
 *
 * Prices are computed locally from the tier. A 402 is the hot path when an
 * agent first shows up, and making it wait on a control-plane round-trip would
 * put our latency in front of the partner's cheapest response. A merchant who
 * has overridden their unit prices can pass `unitPriceUsd`/`minRequests`
 * through from a cached merchant record; otherwise the protocol defaults are
 * correct, because those overrides must equal one of the three fixed settings.
 */
export function buildChallenge(args: {
  merchantId: string;
  resource: string;
  /** Which paths a receipt for this resource opens. Defaults to "exact". */
  scope?: "exact" | "prefix" | "merchant";
  tier: Tier;
  weight: number;
  detail?: string;
  unitPriceUsd?: string;
  minRequests?: number;
  /** Minimum batch in 6-dp stable minor units; ignored when minRequests is set. */
  minBatchUnits?: number;
  /** Origin that serves /v1/quote and /v1/pay. MUST be absolute: this gate
   *  runs on the PARTNER's host, so a relative "/v1/quote" would point the
   *  agent at the partner's own server, where nothing answers it. (The paths
   *  are relative inside our own backend's gate, which is where they were
   *  copied from — correct there, wrong here.) */
  apiBase?: string;
  /** What the page is; sanitised here, omitted when empty or malformed. */
  about?: unknown;
}): GateErrorBody {
  const { merchantId, resource, tier, weight } = args;
  const api = (args.apiBase ?? "https://api.aifinpay.io").replace(/\/+$/, "");
  if (
    args.minRequests == null &&
    args.minBatchUnits != null &&
    (!Number.isSafeInteger(args.minBatchUnits) || args.minBatchUnits <= 0)
  )
    throw new RangeError("minBatchUnits must be a positive integer");
  const weighted = weight !== weightForTier(tier);
  const price = weighted ? weightedPrice(weight) : (args.unitPriceUsd ?? unitPriceUsd(tier));
  if (
    weighted &&
    args.unitPriceUsd !== undefined &&
    (typeof args.unitPriceUsd !== "string" ||
      !/^[0-9]+(?:\.[0-9]+)?$/.test(args.unitPriceUsd) ||
      args.unitPriceUsd
        .replace(/^0+(?=\d)/, "")
        .replace(/(\.\d*?)0+$/, "$1")
        .replace(/\.$/, "") !== price)
  )
    throw new RangeError("custom weight conflicts with unitPriceUsd");
  const minRequests =
    args.minRequests ??
    (weighted ? weightedMinimum(weight, args.minBatchUnits) : minRequestsForTier(tier, args.minBatchUnits));
  if (!validBatch(tier, weight, minRequests)) throw new RangeError("weighted batch outside supported billing units");
  const scope = args.scope ?? "exact";
  const batch = weighted
    ? { resource, scope, units: minRequests * weight }
    : { resource, tier, scope, requests: minRequests };
  const size = weighted ? "units" : "requests";
  const about = args.about === undefined ? null : pageAbout(args.about);
  return {
    error: "AIFP-402",
    detail: args.detail || "Payment Required — prepay a batch of requests and retry with the AIFP-Receipt header",
    protocol: "AIFP-1",
    documentation_url: "https://github.com/AiFinPay/sdk/blob/main/AGENT-FLOW.md",
    instructions_url: "https://raw.githubusercontent.com/AiFinPay/skill/main/agent/skills/aifinpay/SKILL.md",
    merchant_instructions_url:
      "https://raw.githubusercontent.com/AiFinPay/skill/main/agent/skills/aifinpay-merchant/SKILL.md",
    merchant_id: merchantId,
    resource,
    ...(about ? { about } : {}),
    tier,
    unit_weight: weight,
    unit_price_usd: price,
    min_requests: minRequests,
    // Which paths a receipt bought for THIS resource will open.
    //
    // Unlike the chain list below, a self-hosted gate DOES know this: scope is
    // a property of the mount, not of the merchant's payout state. Its absence
    // is what a QA pass spent a day on — an agent buying for "/genres" could
    // not tell whether that covered "/genres/action", and found out by paying
    // and being refused. Fixing the scope COMPARISON (0.2.3) does not help
    // while the challenge never says which scope was sold.
    scope: args.scope ?? "exact",
    // Unlike cards, there is no fixed floor per transaction, which is the only
    // reason a $0.0005 call is a viable product at all.
    no_minimum_fee: true,
    // Where the chain and asset list lives, and why it is not here.
    //
    // An external QA pass on a partner integration read this 402 and reported
    // "no chain ID, no token, no merchant address, no expiry" as a protocol
    // defect. It is not — but the 402 never said where they were, so the
    // reading was reasonable.
    //
    // They cannot be in a static challenge. accepted_chains is derived per
    // merchant from `Object.keys(merchant.pay_to)` (backend/routes/aifp.js),
    // accepted_assets drops POL whenever there is no live POL rate, and both
    // change without this resource changing. A gate running on the partner's
    // own host has none of that state. Naming the endpoint that does is the
    // honest answer; inlining a guess would be a 402 that promises chains the
    // quote will refuse.
    settlement_terms_from: `POST ${api}/v1/quote — returns accepted_chains, accepted_assets, amount, order_id and expiry`,
    // Every field a first-time agent needs is in the example. An external QA
    // agent (2026-09-22) found `payer` only by being refused — v1.4 settlement
    // requires it — and could not tell that `requests` buys more than the
    // minimum, so the cheap mistake is six minimum batches instead of one.
    how_to_pay: [
      `POST ${api}/v1/quote ${JSON.stringify({ merchant_id: merchantId, ...batch, payer: "<your wallet address>", quote_authorization: "<signed by the payer wallet>" })} — payer and quote_authorization are required: quote_authorization is {payer, nonce, expires_at, signature}, the payer wallet's signature of the statement documented for POST /v1/quote in ${api}/openapi.json; raise ${size} to buy more than the minimum batch; check amount, scope, expiry and payer before paying`,
      "settle the quoted batch on-chain from your own wallet by sending the quote's settlement_call exactly as returned; a quote without settlement_call is not payable",
      `POST ${api}/v1/pay {quote_id, chain, asset, tx_ref, payment_authorization} + Idempotency-Key header -> quota receipt (wallet-signature-v1). Keep the quote until you hold the receipt; on a timeout retry with the same key and tx_ref — never pay again`,
      "retry this request with headers: AIFP-Receipt: <receipt JWT> and AIFP-Agent-Id: <the address that paid>",
    ],
    // Wallet creation does not imply an enabled payment executor. Keep the
    // current client capabilities in the linked skill, not a stale promise.
    no_wallet:
      "npx @aifinpay/mcp init — creates or selects a local wallet; read instructions_url for supported clients and payment availability. Wallet setup alone does not enable settlement.",
  };
}
