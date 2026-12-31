// ──────────────────────────────────────────────────────────────────────────
// The gate — framework-agnostic decision function.
//
// One call in, one decision out, no I/O beyond the JWKS cache and the quota
// store. Everything framework-shaped lives in ./express.ts (or in the ~15
// lines it takes to adapt this to Fastify, Hono or a Worker), which is also
// why the whole decision path is unit-testable without a server.
//
// The order below reproduces backend/aifp/gate.js, minus the branches that are
// ours and not the merchant's. See "What this does NOT do" in the README:
// free-unit allowances, daily caps and per-agent blocks stay in the hosted
// control plane on purpose. A partner-side reimplementation of a policy the
// merchant edits in our dashboard would be a second source of truth for the
// same rule, and the two would disagree on the day it mattered.
// ──────────────────────────────────────────────────────────────────────────
import type {
  AifpContext,
  AifpResource,
  GateEvent,
  GateMode,
  GateRequest,
  GateResult,
  NetworkMode,
  OperatorPolicy,
  Tier,
} from "./types.js";
import { GateStoreError } from "./errors.js";
import { MemoryStore } from "./stores/memory.js";
import type { GateStore } from "./stores/types.js";
import type { ReceiptJournal, ReceiptRefund } from "./stores/receipt-journal.js";

// A handler can refund only the exact context this gate granted. Neither a
// request header nor a reconstructed context can mint a journal refund.
const journalRefunds = new WeakMap<AifpContext, { journal: ReceiptJournal; input: ReceiptRefund }>();
import { createVerifier } from "./verify.js";
import { buildChallenge } from "./challenge.js";
import { licenseHeaders, receiptLicense } from "./license.js";
import { beforeMark, inspectPath, spelledAsPath } from "./path.js";
import { patternCovers, scopeCovers } from "./scope.js";
import { TIER_WEIGHTS, weightForTier, validWeight, validBatch, weightedMinimum } from "./pricing.js";
import { classifyAgent, type AgentIdentity } from "./agents.js";
import { decideOperator, type OperatorDecision } from "./operator-policy.js";
import type { ResourceRegistry } from "./registry.js";
import type { GateReporterV2, ReportingContext } from "./reporter.js";
import type { DiscoveryLinkSetting } from "./discovery-link.js";
import { chargeOf, GATE_VERSION, linkedSlot, type GateInfo } from "./identity.js";
import { edgeCounted, HEADER_EDGE_COUNTED, type TrafficOutcome, type TrafficSender } from "./traffic.js";
import type { PageAbout } from "./about.js";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  paymentRequiredHeader,
  settleStandardX402,
  validateStandardX402,
  type StandardX402Options,
} from "./standard-x402.js";

export interface GateOptions {
  /** "mrch_…" — must equal the receipt's `aud`, which is what stops a receipt
   *  bought for one merchant being spent at another. */
  merchantId: string;
  /** Static mount. Omit when using `registry`. */
  resource?: string;
  tier?: Tier;
  /** Billing units per call. Defaults to the tier preset; a registry record's
   *  `unit_weight` wins over both. */
  weight?: number;
  /**
   * "enforce" (the default) answers 402 / 403 / 503 as README §4 describes.
   * "shadow" makes exactly the same decision and emits exactly the same event
   * — kind, resource, weight, detail, operator, ua_class, verified — and then
   * serves the request anyway: no 402, no 403, no 503, and nothing metered
   * for a call that would have been refused. The money path is untouched, so
   * a site can watch its agent traffic in the dashboard before it charges.
   *
   * Every response from a shadow gate carries `AIFP-Mode: shadow`. One the
   * gate would have refused also carries `AIFP-Shadow-Status` (402, 403 or
   * 503) and hands your handler `req.aifp.mode === "shadow"` with the refusal
   * in `req.aifp.shadow`. A good receipt is verified and reported as in enforce
   * and spends nothing: `req.aifp.mode === "shadow"` with no `shadow`. An open
   * route or an exempt reader is served exactly as in enforce.
   *
   * Omitting `mode` is enforce. An install that predates this option keeps
   * behaving as it always did; nothing flips a live paywall into shadow.
   */
  mode?: GateMode;
  store?: GateStore;
  /** Authoritative admission journal for v3 self-hosted receipts; without it only a shared durable store (Redis) meters them. */
  receiptJournal?: ReceiptJournal;
  issuer?: string;
  jwksUri?: string;
  /** Pin the key set; skips all network I/O. */
  jwks?: { keys: object[] };
  keyPrefix?: string;
  clockToleranceSec?: number;
  /** Path-matched mode: charge whatever the merchant registered for the path. */
  registry?: ResourceRegistry;
  /** Origin serving /v1/quote and /v1/pay, emitted in the 402. Default
   *  https://api.aifinpay.io. This gate runs on YOUR host, so the challenge has
   *  to name an absolute AiFinPay URL — a relative path would send the agent
   *  looking for a quote endpoint on your own server. */
  apiBase?: string;
  /** Also accept standard x402 v2 buyers: paid per call, straight to `payTo`, with no AiFinPay fee. Off unless set. */
  standardX402?: StandardX402Options;
  /** Minimum batch the 402 advertises, in 6-dp stable minor units. Default
   *  20000 ($0.02). Set it only to match the server's AIFP_MIN_BATCH_UNITS:
   *  a smaller number is refused at /v1/quote. */
  minBatchUnits?: number;
  /** What to do while the registry has NEVER loaded (control plane unreachable,
   *  API key rotated). Default "error" answers 503 rather than guessing a price:
   *  metering a premium route at the standard weight bills a tenth of it. Set
   *  "mount-default" to keep serving and accept the mis-pricing. Once one fetch
   *  has succeeded the last good snapshot is used and this no longer applies. */
  registryUnavailable?: "error" | "mount-default";
  /**
   * The merchant's per-operator access policy — allow / charge / block for
   * OpenAI, Anthropic, verified AIFP agents… — as saved on the dashboard
   * (Access rules → Operators). A gate with a `registry` reads it from the
   * public merchant view on every refresh and needs nothing here; pass the
   * object for a static install, or a function that returns the current one.
   *
   * Applied after classification and before `shouldCharge`: `allow` serves
   * free (`req.aifp.mode === "exempt"`, a `serve` event with `exempt: true`),
   * `block` answers 403 `AIFP-403` (a `403` event), `charge` is the gate's own
   * decision below. The event `detail` names the rule in enforce and shadow
   * alike. No policy, or one with no rules, leaves every decision exactly as
   * it was. See operator-policy.ts for the precedence.
   */
  operatorPolicy?: OperatorPolicy | null | (() => OperatorPolicy | null | undefined);
  /** "auto" (default) gives single-use receipts (unit_quota <= 1) a one-shot
   *  nonce check. Multi-use batches are metered by the counter and need no
   *  replay check — spending them twice is just spending them. */
  replay?: "auto" | "always" | "off";
  /** On by default: a caller whose AIFP-Agent-Id names someone other than the
   *  receipt's payer is refused. A caller that names nobody is served, and
   *  `false` switches the check off. Anti-accident, not anti-theft: the header
   *  is not authenticated. */
  requireAgentMatch?: boolean;
  /** Paths and patterns are compared in lower case, because most origins serve
   *  /A and /a as one page and a case change must not buy a cheaper price or
   *  walk around a pattern. Set true for an origin where they are two pages. */
  caseSensitive?: boolean;
  /** Which network this site charges on, so a testnet receipt does not open a
   *  live site or the reverse. A gate with a `registry` reads it from the public
   *  merchant view. Unknown (a static mount with nothing here) refuses a test
   *  receipt and takes a live one. */
  networkMode?: NetworkMode | null | (() => NetworkMode | null | undefined);
  /** Give a unit back when your handler fails. Off by default — see README. */
  refundOnError?: boolean;
  /** What to do when the quota store rejects. Default "closed" → 503. */
  onStoreError?: "closed" | "open";
  /** Observability hook. Never allowed to throw into the request. */
  onEvent?: (e: GateEvent) => void;
  /** Explicit v2 adapter observations; core decisions do not claim delivery.
   * Choose either the legacy producer hook or this v2 producer. */
  reporting?: {
    version: 2;
    reporter: GateReporterV2;
    /** Explicit unverified caller/consent context; never inferred from identity headers. */
    context?: (req: GateRequest) => ReportingContext;
  };
  /** Last-word veto, evaluated after the receipt is verified and before any
   *  unit is metered — so a refused call costs the agent nothing. Use it for
   *  your own business rules (an abuse list, a maintenance window). Returning
   *  false answers 403. */
  allow?: (ctx: {
    path: string;
    resource: string;
    weight: number;
    agent: string | null;
    receipt_id: string | null;
  }) => boolean | Promise<boolean>;
  /**
   * WHO pays — the content-site switch. Omitted (the default), everyone does:
   * every request on a gated route needs a receipt, which is right for an
   * API. On a page with human readers it is wrong twice over — a browser
   * cannot present a receipt and must never meet a 402 — so pass a predicate
   * and only requests it returns true for are charged; the rest are served
   * exempt, unmetered.
   *
   *   import { aifpGate, knownAiAgent } from "@aifinpay/gate";
   *   app.use("/articles", aifpGate({ merchantId, registry, shouldCharge: knownAiAgent }));
   *
   * `knownAiAgent` is the shipped default for this: self-identifying AI
   * crawlers (the population Cloudflare classifies — the ones with content
   * budgets) plus anything already speaking the AIFP protocol. See agents.ts
   * for what it deliberately does not claim to catch.
   *
   * A predicate that THROWS charges (the request proceeds as if it returned
   * true). Of the two wrong answers a broken detector can give, a 402 to one
   * human is visible and recoverable; a crawler served free is silent and
   * forever. Prefer sync, pure predicates — knownAiAgent is one — and the
   * question never arises.
   */
  shouldCharge?: (req: GateRequest) => boolean | Promise<boolean>;
  /**
   * The framework adapter (`aifpGate`) adds a `Link` header to every HTML
   * response that passes through it, pointing at `/llms.txt` and
   * `/.well-known/x402.json` — how an agent that opened a page, rather than an
   * API, learns the site takes payments. On by default; `false` switches it
   * off, `{ llmsTxt, x402 }` moves either target (or drops one with `false`).
   * Never changes a decision, a status or a metered unit; `createGate` itself
   * ignores it.
   */
  discoveryLink?: DiscoveryLinkSetting;
  /** What the page is, added to the 402 as plain text; a throw or another shape leaves the 402 unchanged. */
  about?: (req: GateRequest) => PageAbout | null | undefined | Promise<PageAbout | null | undefined>;
  /** Five-minute traffic summaries go to AiFinPay through the reporter; `false` sends none. */
  traffic?: boolean;
  /** Request header your CDN sets to the visitor's country. Default `cf-ipcountry`; `null` sends no countries. */
  countryHeader?: string | null;
  /** Request header your CDN sets to the caller's autonomous system number. No default; never sent for readers. */
  networkHeader?: string | null;
}

const DEFAULT_ISSUER = "https://api.aifinpay.io";
const DEFAULT_API_BASE = "https://api.aifinpay.io";
const DEFAULT_JWKS = "https://api.aifinpay.io/.well-known/jwks.json";

/** Shared receipt failure details and response headers. The hosted gate uses
 *  merchant credit accounting while this self-hosted gate meters receipt quota. */
export const DETAIL_QUOTA_EXHAUSTED = "quota exhausted — prepay the next batch";
export const DETAIL_RECEIPT_EXPIRED = "receipt expired — prepay a new batch";
export const DETAIL_VERIFY_FAILED = "receipt verification failed (signature/issuer/audience)";
export const HEADER_QUOTA_REMAINING = "AIFP-Quota-Remaining";
/** On every response from a gate in shadow mode: `AIFP-Mode: shadow`. Enforce
 *  sends no such header — its 402 says what it is. */
export const HEADER_MODE = "AIFP-Mode";
/** On a shadow response the gate would have refused: the status it decided on. */
export const HEADER_SHADOW_STATUS = "AIFP-Shadow-Status";
/** On an answer that depends on who asked: a shared cache keyed by URL must not hand it to the next caller. */
const X402_SEEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const NO_STORE = "private, no-store, max-age=0";
/** These outrank Cache-Control at the cache they address, so a paid answer must not carry them. */
export const CDN_CACHE_HEADERS = [
  "cdn-cache-control",
  "surrogate-control",
  "cloudflare-cdn-cache-control",
  "vercel-cdn-cache-control",
  "netlify-cdn-cache-control",
  "edge-control",
  "akamai-cache-control",
  "x-accel-expires",
];

export function createGate(options: GateOptions): (req: GateRequest) => Promise<GateResult> {
  return createGateOn(options, "node");
}

/** `platform` is the adapter's own word, sent in `AIFP-Gate`. */
export function createGateOn(options: GateOptions, platform: string): (req: GateRequest) => Promise<GateResult> {
  const merchantId = options.merchantId;
  if (!merchantId) throw new Error("createGate: merchantId is required");
  if (options.reporting && (options.reporting.version !== 2 || options.reporting.reporter.version !== 2)) {
    throw new Error("createGate: reporting requires explicit version2 producer");
  }
  if (options.reporting && options.onEvent) {
    throw new Error("createGate: select reporting v2 or onEvent; producer dual-send is not supported");
  }

  const standardX402 = options.standardX402;
  if (standardX402 !== undefined) validateStandardX402(standardX402);

  const mode: GateMode = options.mode ?? "enforce";
  // "Shadow" with a capital, "observe", "off": a mode the gate does not know
  // must not silently become enforce (a 402 to traffic the merchant meant to
  // watch) or shadow (a paywall that stops charging).
  if (mode !== "enforce" && mode !== "shadow") {
    throw new Error(`createGate: mode must be "shadow" or "enforce": ${JSON.stringify(options.mode)}`);
  }

  if (
    options.minBatchUnits !== undefined &&
    !(Number.isSafeInteger(options.minBatchUnits) && options.minBatchUnits > 0)
  ) {
    throw new Error(`createGate: minBatchUnits must be a positive integer: ${JSON.stringify(options.minBatchUnits)}`);
  }

  const tier: Tier = options.tier ?? "standard";
  // A typo such as "Premium" would otherwise price the mount as standard: a
  // tenth of the premium price, with nothing in the response to show it.
  if (!Object.hasOwn(TIER_WEIGHTS, tier)) {
    throw new Error(`createGate: tier must be one of ${Object.keys(TIER_WEIGHTS).join(", ")}: ${JSON.stringify(tier)}`);
  }
  const mountWeight = options.weight ?? weightForTier(tier);
  if (!validWeight(mountWeight)) throw new RangeError("weight must be 1..2000000");
  if (!validBatch(tier, mountWeight, weightedMinimum(mountWeight, options.minBatchUnits)))
    throw new RangeError("weighted batch outside supported billing units");
  const staticNetwork = typeof options.networkMode === "function" ? null : options.networkMode;
  if (staticNetwork != null && staticNetwork !== "live" && staticNetwork !== "test") {
    throw new Error(`createGate: networkMode must be "live" or "test": ${JSON.stringify(staticNetwork)}`);
  }
  const caseSensitive = options.caseSensitive === true;
  const requireAgentMatch = options.requireAgentMatch !== false;
  const keyPrefix = options.keyPrefix ?? "aifp:";
  const replayMode = options.replay ?? "auto";
  const onStoreError = options.onStoreError ?? "closed";
  const store = options.store ?? new MemoryStore({ warnIfDefaulted: true });
  const metersV3 = !!options.receiptJournal || (store.durable === true && store.sharedAcrossProcesses === true);
  // api.aifinpay.io issues only v3 receipts: a gate that cannot meter them would quote a price and then refuse whoever paid it.
  if (mode === "enforce" && !metersV3) {
    const problem = new GateStoreError();
    // A pinned key set may hold the caller's own test key, whose receipts need not be v3.
    if (!options.jwks) throw problem;
    console.warn(problem.message);
  }

  const clockToleranceSec = options.clockToleranceSec ?? 30;
  const verify = createVerifier({
    issuer: options.issuer ?? DEFAULT_ISSUER,
    audience: merchantId,
    clockToleranceSec,
    jwksUri: options.jwksUri ?? DEFAULT_JWKS,
    jwks: options.jwks,
  });

  // Every client that carries this merchant's secret names this gate; reporters also take its traffic.
  const info: GateInfo = { pkg: "node", ver: GATE_VERSION, platform, mode, charge: chargeOf(options.shouldCharge) };
  const senders: TrafficSender[] = [];
  for (const owner of [options.registry, options.onEvent, options.reporting?.reporter]) {
    const slot = linkedSlot(owner);
    if (!slot) continue;
    slot.info = info;
    if (slot.traffic && options.traffic !== false && !senders.includes(slot.traffic)) senders.push(slot.traffic);
  }
  const countryHeader = options.countryHeader === undefined ? "cf-ipcountry" : options.countryHeader;
  const networkHeader = options.networkHeader ?? null;
  // In memory and synchronous: the sender posts on its own schedule, outside this request.
  const tally = (req: GateRequest, who: AgentIdentity | undefined, outcome: TrafficOutcome) => {
    if (!senders.length) return;
    try {
      if (edgeCounted(req.header(HEADER_EDGE_COUNTED))) return;
      const caller = who ?? classifyAgent(req);
      const record = {
        target: String(req.path ?? "/"),
        ua_class: caller.ua_class,
        operator: caller.operator,
        outcome,
        ...(countryHeader ? { country: req.header(countryHeader) ?? null } : {}),
        ...(networkHeader ? { network: req.header(networkHeader) ?? null } : {}),
        mode,
        charge: info.charge,
      };
      for (const sender of senders) sender.record(record);
    } catch {
      /* counting never fails a request */
    }
  };

  const emit = (e: GateEvent) => {
    // A partner's metrics call must not be able to fail a paid request.
    try {
      options.onEvent?.(e);
    } catch {
      /* observability is never load-bearing */
    }
  };

  // The operator policy in force for this request: the option when given
  // (explicitly null meaning none), else whatever the registry last read.
  const policyFor = (): OperatorPolicy | null => {
    const own = typeof options.operatorPolicy === "function" ? options.operatorPolicy() : options.operatorPolicy;
    if (own !== undefined) return own ?? null;
    const registry = options.registry as { operatorPolicy?: () => OperatorPolicy | null } | undefined;
    return typeof registry?.operatorPolicy === "function" ? (registry.operatorPolicy() ?? null) : null;
  };

  const networkFor = (): NetworkMode | null => {
    const own = typeof options.networkMode === "function" ? options.networkMode() : options.networkMode;
    if (own !== undefined) return own ?? null;
    const registry = options.registry as { networkMode?: () => NetworkMode | null } | undefined;
    return typeof registry?.networkMode === "function" ? (registry.networkMode() ?? null) : null;
  };

  // The site's own function: a throw or a rejection is the same as saying nothing.
  const describe = async (req: GateRequest): Promise<unknown> => {
    if (!options.about) return undefined;
    try {
      return (await options.about(req)) ?? undefined;
    } catch {
      return undefined;
    }
  };

  const decide = async function gate(
    req: GateRequest,
    resolved: ((resource: string) => void) | undefined,
    seen: { who?: AgentIdentity }
  ): Promise<GateResult> {
    const { path, ambiguous } = inspectPath(req.path, { caseSensitive });
    // An unregistered path is quoted as the agent asked for it: its payer compares the 402 with its own URL.
    const asked = String(req.path ?? "/").split(/[?#]/, 1)[0] || "/";

    // Who the request says it is: normalised enums, never the raw User-Agent,
    // IP or headers. Stamped on every event this request emits, and upgraded
    // to verified only once the receipt checks out in step 4 — a User-Agent
    // or an AIFP-Agent-Id header is a claim, and scanners make that claim.
    let who: AgentIdentity = classifyAgent(req);
    seen.who = who;
    // Set when `resource` is the raw request path: the ingest refuses it, and it is not ours to send.
    let unregistered = false;
    const note = (e: GateEvent) => emit({ ...e, ...who, ...(unregistered ? { unregistered: true } : {}) });

    const agentHeader = req.header("AIFP-Agent-Id") ?? null;

    // ── Shadow ────────────────────────────────────────────────────────────
    // By the time a refusal is built its event has already been emitted, so
    // shadow has one job: keep the refusal as `aifp.shadow` and serve the
    // request instead. Same event stream as enforce; a 200 wherever enforce
    // would have sent 402, 403 or 503. Nothing is metered — a call enforce
    // refuses never consumed a unit either.
    const refuse = (
      resource: string,
      weight: number,
      r: Extract<GateResult, { ok: false }> & { status: 402 | 403 | 503 }
    ): GateResult => {
      if (mode !== "shadow") return r;
      return {
        ok: true,
        status: 200,
        headers: { [HEADER_MODE]: "shadow", [HEADER_SHADOW_STATUS]: String(r.status), "Cache-Control": NO_STORE },
        aifp: {
          agent: agentHeader,
          receipt_id: "",
          resource,
          weight: 0,
          unit_quota: 0,
          used: 0,
          remaining: 0,
          mode: "shadow",
          shadow: { status: r.status, error: r.body.error, detail: r.body.detail, weight },
        },
      };
    };

    // `effectiveTier` is passed in per request, never taken from the closure. In
    // registry mode the weight comes from the MATCHED resource while the tier used
    // to come from the mount, so a premium route quoted unit_price_usd $0.0005 and
    // then metered 10 units — the agent was told one price and charged another.
    // Whatever tier is advertised here must be the one `weight` was derived from.
    const challenge = async (
      resource: string,
      weight: number,
      effectiveTier: Tier,
      detail?: string
    ): Promise<GateResult> => {
      note({ kind: "402", resource, weight, detail });
      const about = mode === "enforce" ? await describe(req) : undefined;
      return refuse(resource, weight, {
        ok: false,
        status: 402,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": NO_STORE,
          ...(standardX402
            ? {
                [HEADER_PAYMENT_REQUIRED]: paymentRequiredHeader(standardX402, String(req.path ?? "/"), weight, detail),
              }
            : {}),
        },
        body: buildChallenge({
          merchantId,
          resource,
          tier: effectiveTier,
          weight,
          detail,
          apiBase: options.apiBase,
          minBatchUnits: options.minBatchUnits,
          ...(about !== undefined ? { about } : {}),
        }),
      });
    };

    // `eventDetail` is what the dashboard reads; it differs from the body only
    // for an operator rule, where the caller is told "merchant policy" and the
    // event names the rule.
    const forbid = (resource: string, weight: number, detail: string, eventDetail: string = detail): GateResult => {
      note({ kind: "403", resource, weight, detail: eventDetail });
      return refuse(resource, weight, {
        ok: false,
        status: 403,
        headers: { "Content-Type": "application/json", "Cache-Control": NO_STORE },
        body: { error: "AIFP-403", detail },
      });
    };

    // Served free, unmetered: the merchant's `allow` veto still has the last
    // word. Shared by the shouldCharge exemption and an operator rule that
    // says allow — the one difference is the `detail` naming the rule.
    const serveExempt = async (
      resource: string,
      weight: number,
      detail?: string,
      agent: string | null = agentHeader
    ): Promise<GateResult> => {
      if (
        options.allow &&
        !(await safeAllow(options.allow, {
          path,
          resource,
          weight,
          agent,
          receipt_id: null,
        }))
      ) {
        return forbid(resource, weight, "blocked by merchant policy");
      }
      note({ kind: "serve", resource, weight, agent, exempt: true, ...(detail !== undefined ? { detail } : {}) });
      return {
        ok: true,
        status: 200,
        headers: { "AIFP-Paywall": "exempt" },
        aifp: {
          agent,
          receipt_id: "",
          resource,
          weight: 0,
          unit_quota: 0,
          used: 0,
          remaining: 0,
          mode: "exempt",
        },
      };
    };

    // A predicate that throws charges: see GateOptions.shouldCharge.
    const exempted = async (): Promise<boolean> => {
      if (!options.shouldCharge) return false;
      try {
        return !(await options.shouldCharge(req));
      } catch {
        return false;
      }
    };

    // An origin may read this path differently from the gate, so no price is safe to quote. A reader still gets the page.
    if (ambiguous && mode === "enforce" && (!options.resource || options.registry) && !(await exempted())) {
      return {
        ok: false,
        status: 400,
        headers: { "Content-Type": "application/json", "Cache-Control": NO_STORE },
        body: { error: "noncanonical_path", detail: "this path means different things to different servers" },
      };
    }

    // ── 1. What is this path, and what does it cost? ──────────────────────
    let matched: AifpResource | null = null;
    if (options.registry) {
      // "Never loaded" is not "no endpoints". Until the first successful fetch
      // we do not know what anything on this API costs, and falling through to
      // the mount default silently meters a premium route at 1 unit — a tenth
      // of its price — for as long as the control plane stays unreachable.
      // Refusing to price is the honest answer; a partner who prefers
      // availability over correct billing can opt in explicitly.
      if (options.registry.neverLoaded && options.registryUnavailable !== "mount-default") {
        unregistered = true;
        // A reader is free whatever the price is, so an unreachable control plane stays the agents' problem.
        if (await exempted()) return serveExempt(path, 0);
        note({
          kind: "pricing_unavailable",
          resource: path,
          weight: 0,
          detail: "registry never loaded",
        });
        return refuse(path, 0, {
          ok: false,
          status: 503,
          headers: { "Content-Type": "application/json", "Cache-Control": NO_STORE, "Retry-After": "30" },
          body: {
            error: "AIFP-503-PRICING",
            detail: "pricing unavailable — this gate has not been able to reach the AiFinPay control plane yet",
          },
        });
      }
      matched = options.registry.match(path, { caseSensitive });
    }

    const resource = matched ? matched.route_pattern : (options.resource ?? asked);
    unregistered = !matched && !options.resource;
    if (matched || options.resource) resolved?.(resource);
    // One source of truth for "what does this call cost": the tier the weight
    // is derived from is the tier the 402 advertises.
    const effectiveTier: Tier = matched ? ((matched.tier as Tier) ?? tier) : tier;
    const weight = matched ? (matched.unit_weight ?? weightForTier(effectiveTier)) : mountWeight;

    // Invalid live prices are pricing decisions, never store errors.
    if (
      matched &&
      matched.paywall_enabled !== false &&
      (!validWeight(weight) || !validBatch(effectiveTier, weight, weightedMinimum(weight, options.minBatchUnits)))
    ) {
      if (await exempted()) return serveExempt(resource, 0);
      note({ kind: "pricing_unavailable", resource, weight: 0, detail: "invalid registry pricing" });
      return refuse(resource, 0, {
        ok: false,
        status: 503,
        headers: { "Content-Type": "application/json", "Cache-Control": NO_STORE, "Retry-After": "30" },
        body: { error: "AIFP-503-PRICING", detail: "pricing unavailable" },
      });
    }

    // The scope test runs against the request PATH, not the route pattern —
    // an agent's receipt names a real path, and "/api/lookup/*" is not one.
    // In static-mount mode the declared resource is the path the merchant
    // published, which is what the receipt was quoted for, so it wins over
    // req.path (which a mounted router may have already stripped a prefix off).
    // A page priced as the one before an escaped mark is bought as that page.
    const pricedBefore =
      matched?.route_pattern && !patternCovers(spelledAsPath(matched.route_pattern, { caseSensitive }), path)
        ? beforeMark(path, { caseSensitive })
        : null;
    const scopePath = options.registry
      ? (pricedBefore ?? path)
      : spelledAsPath(options.resource ?? path, { caseSensitive });

    // ── 2. Explicitly free resources ──────────────────────────────────────
    // paywall_enabled:false is the merchant saying "serve this to anyone". No
    // metering and no free-allowance spend: a free route must not quietly eat
    // an agent's prepaid units either.
    if (matched && matched.paywall_enabled === false) {
      if (
        options.allow &&
        !(await safeAllow(options.allow, {
          path,
          resource,
          weight,
          agent: agentHeader,
          receipt_id: null,
        }))
      ) {
        return forbid(resource, weight, "blocked by merchant policy");
      }
      // Not a paid admission: the ingest counts a plain serve as one, and a reader is never reported.
      note({ kind: "serve", resource, weight, agent: agentHeader, exempt: true });
      return {
        ok: true,
        status: 200,
        headers: { "AIFP-Paywall": "off" },
        aifp: {
          agent: agentHeader,
          receipt_id: "",
          resource,
          weight: 0,
          unit_quota: 0,
          used: 0,
          remaining: 0,
          mode: "open",
        },
      };
    }

    // ── 2b. WHO pays — the content-site exemption ─────────────────────────
    // Evaluated BEFORE the missing-receipt challenge, or a human reader would
    // meet the 402 this option exists to spare them from — and AFTER the
    // merchant-policy paywall_enabled check above, which is a stronger, per-
    // route statement. A predicate that throws charges: of the two wrong
    // answers, a 402 to one human is visible; a crawler served free is silent
    // and forever.
    //
    // knownAiAgent returns true for anything carrying AIFP-Receipt or
    // AIFP-Agent-Id, so a PAYING agent is never exempted into unmetered
    // service by a browser-looking User-Agent.
    // ── 2a. The merchant's operator rules ─────────────────────────────────
    // allow / charge / block per operator, as saved on the dashboard. Decided
    // on what the request CLAIMS to be — a User-Agent, an AIFP-Agent-Id — with
    // one exception: when a verified_only rule would answer differently once
    // this request's receipt verifies, the decision waits for step 4, where
    // `verified` is settled. `charge` falls through to everything below, so a
    // policy with no rules changes nothing.
    const operatorPolicy = policyFor();
    const claimed = decideOperator(operatorPolicy, who);
    const onceVerified = req.header("AIFP-Receipt")
      ? decideOperator(operatorPolicy, { ...who, verified: true })
      : claimed;
    const operatorPending = claimed.action !== onceVerified.action || claimed.matched !== onceVerified.matched;
    const applyOperator = (d: OperatorDecision, agent?: string | null): Promise<GateResult> | GateResult | null => {
      if (d.action === "block") return forbid(resource, weight, "blocked by merchant policy (operator rule)", d.detail);
      if (d.action === "allow") return serveExempt(resource, weight, d.detail, agent);
      return null;
    };
    if (!operatorPending) {
      const decided = applyOperator(claimed);
      if (decided) return decided;
    }

    if (await exempted()) return serveExempt(resource, weight);

    // ── 3. No receipt → the 402 that teaches an agent how to pay ──────────
    const token = req.header("AIFP-Receipt");
    if (!token) {
      const signed = standardX402 && mode === "enforce" ? req.header(HEADER_PAYMENT_SIGNATURE) : undefined;
      if (!standardX402 || !signed) return challenge(resource, weight, effectiveTier);
      if (
        options.allow &&
        !(await safeAllow(options.allow, { path, resource, weight, agent: agentHeader, receipt_id: null }))
      ) {
        return forbid(resource, weight, "blocked by merchant policy");
      }
      const paid = await settleStandardX402(standardX402, signed, weight);
      if (!paid.ok) return challenge(resource, weight, effectiveTier, paid.detail);
      const receiptId = `x402:${paid.transaction}`;
      // One settled transaction opens one call, whatever the facilitator answers a second time.
      try {
        const seenTimes = await store.incrBy(`${keyPrefix}x402:${paid.transaction.toLowerCase()}`, 1, X402_SEEN_TTL_MS);
        if (seenTimes !== 1) return challenge(resource, weight, effectiveTier, "x402 payment was already used");
      } catch (e) {
        if (onStoreError !== "open") {
          note({ kind: "meter_error", resource, weight, detail: e instanceof Error ? e.message : String(e) });
          return challenge(resource, weight, effectiveTier, "x402 payment settled but could not be recorded");
        }
      }
      note({ kind: "serve", resource, weight, agent: paid.payer, receipt_id: receiptId, detail: "x402" });
      return {
        ok: true,
        status: 200,
        headers: { [HEADER_PAYMENT_RESPONSE]: paid.responseHeader, "Cache-Control": NO_STORE },
        aifp: {
          agent: paid.payer,
          receipt_id: receiptId,
          resource,
          weight,
          unit_quota: weight,
          used: weight,
          remaining: 0,
          mode: "paid",
        },
      };
    }

    // ── 4. Verify locally ─────────────────────────────────────────────────
    const v = await verify(token);
    if (!v.ok) {
      // The receipt did not verify, so the caller is what it claimed and a
      // pending operator decision is taken on the claim — before the
      // receipt's own refusal, which is the lesser statement.
      if (operatorPending) {
        const decided = applyOperator(claimed);
        if (decided) return decided;
      }
      if (v.kind === "expired") return challenge(resource, weight, effectiveTier, DETAIL_RECEIPT_EXPIRED);
      if (v.kind === "jwks_unavailable") {
        // Fail CLOSED. Failing open would turn a partner's paid API into a free
        // one for the length of our outage, which is a worse failure than a
        // 503 the agent will retry.
        note({ kind: "meter_error", resource, weight, detail: v.reason });
        return refuse(resource, weight, {
          ok: false,
          status: 503,
          headers: { "Content-Type": "application/json", "Cache-Control": NO_STORE, "Retry-After": "30" },
          body: {
            error: "AIFP-503-METER",
            detail: "receipt verification is temporarily unavailable — retry shortly",
          },
        });
      }
      return forbid(resource, weight, DETAIL_VERIFY_FAILED);
    }
    const payload = v.payload;
    // Signature, issuer and audience verified: this is an AIFP agent, proven.
    // Everything that follows — a scope refusal, an exhausted batch, a serve —
    // is reported as verified, because the identity question is settled even
    // when the spend is refused.
    who = { operator: "aifinpay", ua_class: "aifp_agent", verified: true };
    seen.who = who;
    // A verified_only rule now has its answer. An `allow` here is served free
    // without spending the receipt: the merchant said this caller does not pay.
    if (operatorPending) {
      const decided = applyOperator(onceVerified, payload.sub ?? null);
      if (decided) return decided;
    }

    // ── 5. Receipt TYPE — a valid signature is not a licence to spend ─────
    // The issuer signs more than one kind of token with this key AND this
    // audience. A quota receipt buys calls. A per-action billing receipt
    // (`typ_aifp: "action"`, backend/aifp/receipts.js signActionReceipt) is the
    // opposite: proof that a call was already served and already charged. Both
    // verify here, because verification answers "did we sign this", not "what
    // is it for".
    //
    // Spent unguarded, an action receipt is served free. It carries no `quota`,
    // so `limit` falls back to 1; no `scope`, which degrades to "exact" and
    // matches its own `resource`; and no `receipt_id`, so the meter counts it at
    // `used:undefined` — one counter shared by every agent presenting one, keyed
    // on a value no real receipt can ever own. It is also long-lived (30d) and
    // handed to the agent on every single call, so an agent accumulates a
    // drawer full of them just by paying normally.
    //
    // Checked as an allow-list, not a deny-list: a token kind added to the
    // issuer later must be refused by a gate compiled today, not accepted by it.
    if (payload.typ_aifp != null && payload.typ_aifp !== "quota") {
      return forbid(
        resource,
        weight,
        `receipt type "${payload.typ_aifp}" is not spendable — this endpoint needs a quota receipt`
      );
    }
    if (payload.metering_version === 3) {
      if (payload.metering_authority !== "self_hosted") {
        return forbid(resource, weight, "v3 quota receipt requires self_hosted metering authority");
      }
      // Without a journal, only one shared durable store may meter v3; a process-local meter gives every worker its own budget.
      if (!metersV3) {
        return {
          ok: false,
          status: 503,
          headers: { "Cache-Control": NO_STORE, "Retry-After": "30" },
          body: {
            error: "AIFP-503-METER",
            detail:
              "v3 self-hosted receipts require a receipt journal or one shared durable quota store; no units were spent",
          },
        };
      }
    }
    // Belt and braces for the same class: any future token that reaches here
    // without the meter's key must be refused rather than metered at
    // `used:undefined`. The meter has exactly one id and this is it.
    if (typeof payload.receipt_id !== "string" || payload.receipt_id === "") {
      return forbid(resource, weight, "receipt carries no receipt_id and cannot be metered");
    }

    // A test site takes test receipts and a live site live ones, whatever the signature says.
    const network = networkFor();
    if (network && (payload.network_mode === "test" ? "test" : "live") !== network) {
      return forbid(resource, weight, "receipt was paid on another network than this site charges on");
    }
    // A site that has not said it is a test site is treated as live for a test receipt.
    if (!network && payload.network_mode === "test") {
      return forbid(resource, weight, "receipt was paid on a test network; this site has not said it is a test site");
    }

    // ── 6. Scope ──────────────────────────────────────────────────────────
    const bought =
      typeof payload.resource === "string" ? spelledAsPath(payload.resource, { caseSensitive }) : payload.resource;
    if (!scopeCovers(payload.scope, bought, scopePath)) {
      return forbid(
        resource,
        weight,
        `receipt is scoped to ${payload.resource} (${payload.scope || "exact"}), not ${scopePath}`
      );
    }

    const payer = payload.payer ?? payload.sub;
    if (
      requireAgentMatch &&
      agentHeader &&
      typeof payer === "string" &&
      payer &&
      payerKey(payer, payload.chain) !== payerKey(agentHeader, payload.chain)
    ) {
      return forbid(resource, weight, "AIFP-Agent-Id does not match the receipt subject");
    }

    if (
      options.allow &&
      !(await safeAllow(options.allow, {
        path,
        resource,
        weight,
        agent: payload.sub ?? null,
        receipt_id: payload.receipt_id,
      }))
    ) {
      return forbid(resource, weight, "blocked by merchant policy");
    }

    // ── 6/7. Meter ────────────────────────────────────────────────────────
    // Limit is the receipt's unit_quota; legacy receipts carry a request
    // `quota` instead, which converts at the tier weight it was priced for.
    const limit = Number(
      payload.unit_quota != null ? payload.unit_quota : (Number(payload.quota) || 1) * weightForTier(payload.tier)
    );
    // The counter must die with the receipt: never longer (a stale counter
    // refuses paid calls), never shorter (an expired counter makes the whole
    // batch spendable again). The receipt lives until the verifier stops
    // accepting it — exp plus the clock tolerance — so that is the TTL.
    const ttlMs = Math.max(1000, (payload.exp + clockToleranceSec) * 1000 - Date.now());
    // A non-numeric quota compares false with everything, so the batch would never run out.
    if (!Number.isFinite(limit) || limit <= 0) {
      return forbid(resource, weight, "receipt carries no usable unit_quota");
    }

    // A single-use receipt has no counter headroom to protect it, so replay is
    // checked explicitly. A multi-use batch does not need it: replaying it just
    // spends it, which is what it is for.
    const wantsReplayCheck =
      (payload.metering_version === 3 && limit <= 1) ||
      replayMode === "always" ||
      (replayMode === "auto" && limit <= 1);
    // No nonce means no way to tell a first spend from a replay. Keying on
    // `undefined` would not fail open, it would fail WEIRD: every nonce-less
    // receipt in the process shares one counter, so the first is served and
    // the rest are refused as "already spent" — a receipt rejected because a
    // different agent's receipt was also malformed.
    if (wantsReplayCheck && (typeof payload.nonce !== "string" || payload.nonce === "")) {
      return forbid(resource, weight, "single-use receipt carries no nonce");
    }

    // The licence the receipt was bought under goes out with what it unlocked.
    const license = receiptLicense(payload.lic);
    const licensed = licenseHeaders(options.apiBase ?? DEFAULT_API_BASE, merchantId, license);

    // A shadow site promises not to touch money: the receipt is verified and reported, and nothing is spent.
    if (mode === "shadow") {
      note({ kind: "serve", resource, weight, agent: payload.sub, receipt_id: payload.receipt_id });
      return {
        ok: true,
        status: 200,
        headers: { "Cache-Control": NO_STORE, ...licensed },
        aifp: {
          agent: payload.sub ?? null,
          receipt_id: payload.receipt_id,
          resource,
          weight: 0,
          unit_quota: limit,
          used: 0,
          remaining: limit,
          mode: "shadow",
          ...(license ? { license } : {}),
        },
      };
    }

    let used: number;
    let grantedUsage: ReceiptRefund | undefined;
    if (payload.metering_version === 3 && options.receiptJournal) {
      const journal = options.receiptJournal;
      if (
        ![limit, weight, payload.exp, clockToleranceSec].every(Number.isSafeInteger) ||
        weight <= 0 ||
        payload.exp < 0 ||
        clockToleranceSec < 0 ||
        clockToleranceSec > 86400
      ) {
        return forbid(resource, weight, "invalid v3 journal quota, weight, expiry or tolerance");
      }
      try {
        const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
        const signedIdentity = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
          ""
        );
        const usageId = globalThis.crypto.randomUUID();
        const input = {
          receiptId: payload.receipt_id,
          merchantId,
          network: payload.network_mode === "test" ? ("test" as const) : ("live" as const),
          quota: limit,
          expiresAt: payload.exp,
          clockToleranceSec,
          signedIdentity,
          nonce: wantsReplayCheck ? payload.nonce : null,
          weight,
          usageId,
        };
        const admission = await journal.admit(input);
        if (admission.status === "exhausted") return challenge(resource, weight, effectiveTier, DETAIL_QUOTA_EXHAUSTED);
        if (admission.status === "replay") return forbid(resource, weight, "receipt already spent (single-use)");
        if (admission.status === "conflict")
          return forbid(resource, weight, "receipt conflicts with its immutable journal grant");
        if (admission.status === "expired") return forbid(resource, weight, "receipt expired at the journal");
        if (
          admission.status !== "granted" ||
          !Number.isSafeInteger(admission.used) ||
          admission.used < weight ||
          admission.used > limit
        )
          throw new Error("invalid journal grant");
        used = admission.used;
        grantedUsage = { receiptId: input.receiptId, merchantId, network: input.network, signedIdentity, usageId };
      } catch {
        // The database may have committed before its acknowledgement was lost.
        // Refuse access, retain any committed debit, never compensate or retry
        // through Redis/memory. Recovery requires durable journal evidence.
        note({ kind: "meter_error", resource, weight, detail: "authoritative receipt journal unavailable" });
        return {
          ok: false,
          status: 503,
          headers: { "Cache-Control": NO_STORE, "Retry-After": "30" },
          body: { error: "AIFP-503-METER", detail: "receipt journal admission could not be confirmed; access refused" },
        };
      }
    } else {
      let nonceKey: string | undefined;
      if (wantsReplayCheck) {
        nonceKey = `${keyPrefix}nonce:${payload.nonce}`;
        let seen: number;
        try {
          seen = await store.incrBy(nonceKey, 1, ttlMs);
        } catch (e) {
          return storeFailure(e);
        }
        if (seen > 1) return forbid(resource, weight, "receipt already spent (single-use)");
      }

      const usedKey = `${keyPrefix}used:${payload.receipt_id}`;
      try {
        used = await store.incrBy(usedKey, weight, ttlMs);
      } catch (e) {
        // The nonce is recorded but nothing was metered. Closed, the agent is
        // told to retry — which a burned nonce would refuse as already spent.
        // Open, the call is served, so the nonce stays spent.
        if (onStoreError !== "open") await undo(store, nonceKey, 1);
        return storeFailure(e);
      }

      // Post-increment compare: whichever concurrent request receives the value
      // that crosses the limit is the one refused, exactly once. Reading first
      // and deciding second is how a batch gets overspent. The refused call then
      // takes back its own increment (and nonce), so the units that remain stay
      // spendable by a call that fits; only refused increments are undone, so
      // the units served can never exceed the limit.
      if (used > limit) {
        await undo(store, usedKey, weight);
        await undo(store, nonceKey, 1);
        return challenge(resource, weight, effectiveTier, DETAIL_QUOTA_EXHAUSTED);
      }
    }

    note({
      kind: "serve",
      resource,
      weight,
      agent: payload.sub,
      receipt_id: payload.receipt_id,
      remaining: limit - used,
    });
    const aifp: AifpContext = {
      agent: payload.sub ?? null,
      receipt_id: payload.receipt_id,
      resource,
      weight,
      unit_quota: limit,
      used,
      remaining: limit - used,
      mode: "paid",
      ...(license ? { license } : {}),
    };
    if (grantedUsage) {
      aifp.usage_id = grantedUsage.usageId;
      journalRefunds.set(aifp, { journal: options.receiptJournal!, input: grantedUsage });
    }
    return {
      ok: true,
      status: 200,
      headers: { [HEADER_QUOTA_REMAINING]: String(limit - used), "Cache-Control": NO_STORE, ...licensed },
      aifp,
    };

    function storeFailure(e: unknown): GateResult {
      const detail = e instanceof Error ? e.message : String(e);
      note({ kind: "meter_error", resource, weight, detail });
      if (onStoreError === "open") {
        // Explicitly chosen availability over metering. The call is served and
        // NOT counted; the units it should have cost are simply not collected.
        return {
          ok: true,
          status: 200,
          headers: { "AIFP-Meter": "degraded", "Cache-Control": NO_STORE, ...licensed },
          aifp: {
            agent: payload.sub ?? null,
            receipt_id: payload.receipt_id,
            resource,
            weight,
            unit_quota: limit,
            used: 0,
            remaining: limit,
            mode: "paid",
            ...(license ? { license } : {}),
          },
        };
      }
      return refuse(resource, weight, {
        ok: false,
        status: 503,
        headers: { "Content-Type": "application/json", "Cache-Control": NO_STORE, "Retry-After": "5" },
        body: { error: "AIFP-503-METER", detail: "quota store unavailable — retry shortly" },
      });
    }
  };
  return async (req) => {
    let registeredResource: string | undefined;
    const seen: { who?: AgentIdentity } = {};
    let decided: GateResult;
    try {
      decided = await decide(
        req,
        options.reporting
          ? (resource) => {
              registeredResource = resource;
            }
          : undefined,
        seen
      );
    } catch (e) {
      tally(req, seen.who, "error");
      throw e;
    }
    tally(req, seen.who, outcomeOf(decided));
    // Every answer from a shadow gate says so — a served call as much as a
    // would-be refusal — so a site owner, and the AiFinPay site check, can
    // tell "gate installed, observing" from "no gate" on a 200.
    const result: GateResult =
      mode === "shadow" && decided.ok
        ? { ...decided, headers: { ...decided.headers, [HEADER_MODE]: "shadow" } }
        : decided;
    // Only explicitly registered patterns participate; a fallback request path
    // can contain caller identifiers. The adapter observes actual HTTP events.
    if (options.reporting && registeredResource) {
      const resource = result.ok ? result.aifp.resource : result.body.resource;
      if (
        resource === registeredResource &&
        ((result.ok && result.aifp.mode === "paid") || (!result.ok && result.status === 402))
      ) {
        return { ...result, reportingResource: resource };
      }
    }
    return result;
  };
}

const REFUSALS: Record<number, TrafficOutcome> = { 402: "challenged", 403: "blocked", 503: "error" };

/** The decision, whatever the mode: shadow reports the refusal it served past. */
function outcomeOf(result: GateResult): TrafficOutcome {
  if (!result.ok) return REFUSALS[result.status] ?? "blocked";
  const aifp = result.aifp;
  if (aifp.shadow) return REFUSALS[aifp.shadow.status] ?? "blocked";
  if (aifp.mode === "paid" || (aifp.mode === "shadow" && aifp.receipt_id)) return "paid";
  return "served";
}

/** As the backend's payment-auth subject(): one account in the spelling each chain allows. */
function payerKey(address: string, chain?: string): string {
  if (chain === "aptos" && /^0x[0-9a-fA-F]+$/.test(address)) {
    return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
  }
  return /^0x[0-9a-fA-F]{40}$/.test(address) ? address.toLowerCase() : address;
}

/** A partner's veto must not become a 500 by throwing. A hook that blows up is
 *  treated as "no opinion" and the paid flow continues. */
async function safeAllow(
  allow: NonNullable<GateOptions["allow"]>,
  ctx: Parameters<NonNullable<GateOptions["allow"]>>[0]
): Promise<boolean> {
  try {
    return (await allow(ctx)) !== false;
  } catch {
    return true;
  }
}

/** Give back the units a call consumed after the handler failed. Exposed for
 *  refundOnError and for manual use; see the README on why this is off by
 *  default (a refund after the response has gone out is a unit served free). */
export async function refundUnits(store: GateStore, ctx: AifpContext, keyPrefix = "aifp:"): Promise<void> {
  if (ctx.mode !== "paid" || ctx.weight <= 0) return;
  // An x402 call spent no counter; its money is not the gate's to return.
  if (ctx.receipt_id.startsWith("x402:")) return;
  const admission = journalRefunds.get(ctx);
  if (admission) {
    try {
      await admission.journal.refund(admission.input);
    } catch {
      // An uncertain refund never falls back to a counter or creates access.
      // Safe for the Express finish callback, which cannot await a response.
    }
    return;
  }
  if (ctx.usage_id) return; // reconstructed journal context cannot refund
  await undo(store, `${keyPrefix}used:${ctx.receipt_id}`, ctx.weight);
}

/** Take back an increment that bought nothing. Best effort by contract: a store
 *  without decrBy, or one failing right now, keeps the increment. */
async function undo(store: GateStore, key: string | undefined, by: number): Promise<void> {
  if (!store.decrBy || key === undefined) return;
  try {
    await store.decrBy(key, by);
  } catch {
    /* a failed undo must not fail the response */
  }
}
