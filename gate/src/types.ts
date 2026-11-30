// ──────────────────────────────────────────────────────────────────────────
// Wire shapes — mirrors of the server, not a translation layer.
//
// Every field name here is copied verbatim from the code that produces it
// (backend/aifp/receipts.js signReceipt, backend/aifp/resources.js
// createResource). No camelCase rewrite, no renaming, no "nicer" aliases:
// a partner debugging a 403 pastes the decoded JWT next to their own object
// and greps for the same word in both. A translation layer buys ergonomics
// once and costs a support round-trip on every incident after that.
// ──────────────────────────────────────────────────────────────────────────
import type { GateOperator, UaClass } from "./agents.js";
import type { ReceiptLicense } from "./license.js";

/** The three merchant-selectable price settings. There are no custom prices. */
export type Tier = "standard" | "complex" | "premium";

/** Which paths one prepaid batch may be spent on (backend/aifp/scope.js). */
export type Scope = "exact" | "prefix" | "merchant";

export type ResourceType = "page" | "api" | "dataset" | "mcp_tool" | "product";

/** How the gate answers a request it would refuse. `"enforce"` (the default,
 *  and what every install without a `mode` has always done) sends the 402 /
 *  403 / 503. `"shadow"` makes the same decision, emits the same event, and
 *  then serves the request anyway — the money path is never touched, so a
 *  site can watch its agent traffic before it charges for it. */
export type GateMode = "shadow" | "enforce";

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
    scope: Scope;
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

/** Claims our issuer actually signs. Optional fields are optional in the
 *  signer too — `quota` predates billing units and still appears on old
 *  receipts, which is why the gate falls back to it rather than requiring
 *  `unit_quota`. */
export interface AifpReceiptClaims {
  /** Optional verified settlement details covered by the JWT signature. */
  payment?: CryptoPaymentMetadata;
  /** Issuer token identifier; receipt_id remains the quota counter key. */
  jti?: string;
  iss: string;
  aud: string;
  /** Payer wallet address; a bearer token does not authenticate its caller. */
  sub: string;
  iat: number;
  exp: number;
  /** Path the batch was quoted for; "*" when scope is "merchant". */
  resource: string;
  scope: Scope;
  tier?: Tier;
  amount: string;
  currency?: string;
  /** Legacy: prepaid REQUEST count. */
  quota?: number;
  /** Canonical: prepaid BILLING UNITS. */
  unit_quota?: number;
  /** Authority-bound receipts use version 3. */
  metering_version?: number;
  metering_authority?: "central" | "self_hosted";
  /** "rcpt_" + 16 hex — the quota counter key, and the only id the meter uses. */
  receipt_id: string;
  nonce: string;
  asset?: string;
  chain?: string;
  tx_ref?: string;
  /** The account that paid; `sub` on a receipt that predates this claim. */
  payer?: string;
  /** "test" on a receipt paid on a testnet; absent means live. */
  network_mode?: string;
  /** The content licence the quote bound; read through receiptLicense(). */
  lic?: unknown;
  /** Absent on legacy quota receipts; "quota" on self-hosted v3 receipts.
   *  The issuer signs other token kinds with the same
   *  key and the same audience — `"action"` is a per-call billing receipt, proof
   *  that a call was ALREADY served and charged. The gate refuses to spend
   *  anything whose type is neither absent nor "quota"; see core.ts. */
  typ_aifp?: string;
}

/** Registry record, field-for-field what backend/aifp/resources.js stores. */
export interface AifpResource {
  /** "res_" + 12 hex. */
  id: string;
  /** "/api/search" or "/api/lookup/*". */
  route_pattern: string;
  type: ResourceType;
  paywall_enabled: boolean;
  tier: Tier | string | null;
  /** Billing units per call; null → resolve from the tier preset. */
  unit_weight: number | null;
  name: string | null;
  created_at: string;
  /** Present on a create/upsert response from a backend that reports it: false
   *  means the record only reached a single API process's memory because Redis
   *  was down, so it will not survive a restart and the dashboard will never
   *  show it. Absent on older backends. */
  durable?: boolean;
}

/** What you send to create or patch a resource. */
export interface ResourceInput {
  route_pattern: string;
  type: ResourceType;
  paywall_enabled?: boolean;
  tier?: Tier | string | null;
  unit_weight?: number | null;
  name?: string | null;
}

/** What the gate hands your handler once a call is paid for. */
export interface AifpContext {
  /** Server-generated durable journal usage, present only after v3 admission. */
  usage_id?: string;
  /** payload.sub — the payer wallet. Advisory only; see requireAgentMatch. */
  agent: string | null;
  receipt_id: string;
  /** The resource this call was metered against (route_pattern in registry mode). */
  resource: string;
  /** Billing units this call consumed. */
  weight: number;
  /** The batch limit in billing units. */
  unit_quota: number;
  /** Units consumed AFTER this call. */
  used: number;
  remaining: number;
  /** "open" = the merchant registered this resource with paywall_enabled
   *  false. "exempt" = this request was served free by the shouldCharge
   *  predicate (a human reader on a content site) — the route itself is
   *  still paid for everyone the predicate charges. "shadow" = the gate
   *  runs in shadow mode and spent nothing: `shadow` says what the answer
   *  would have been, and is absent for a good receipt, which enforce serves. */
  mode: "paid" | "open" | "exempt" | "shadow";
  /** The content licence this receipt was bought under, from its `lic` claim. */
  license?: ReceiptLicense;
  /** Only with mode "shadow": the refusal the gate decided on and did not
   *  send. `weight` is what the call would have been metered at. */
  shadow?: ShadowOutcome;
}

/** The answer a shadow-mode gate decided on instead of sending it. */
export interface ShadowOutcome {
  status: 402 | 403 | 503;
  error: GateErrorBody["error"];
  detail: string;
  weight: number;
}

export interface GateErrorBody {
  error: "AIFP-402" | "AIFP-403" | "AIFP-503-METER" | "AIFP-503-PRICING" | "noncanonical_path";
  detail: string;
  protocol?: "AIFP-1";
  merchant_id?: string;
  resource?: string;
  /** What the page is, from the `about` option. Information only: not quoted, signed or metered. */
  about?: { title?: string; description?: string };
  /** Which paths a receipt for this resource opens. "exact" unless the mount
   *  says otherwise — an agent cannot tell what it is buying without this. */
  scope?: "exact" | "prefix" | "merchant";
  tier?: Tier;
  unit_weight?: number;
  unit_price_usd?: string;
  min_requests?: number;
  no_minimum_fee?: true;
  /** Where accepted_chains, accepted_assets, amount, order_id and expiry come
   *  from. They are deliberately not inlined: accepted_chains is per-merchant
   *  (derived from pay_to) and accepted_assets is rate-dependent, so a static
   *  challenge that listed them would sometimes promise a settlement the quote
   *  refuses. */
  settlement_terms_from?: string;
  documentation_url?: string;
  instructions_url?: string;
  merchant_instructions_url?: string;
  how_to_pay?: string[];
  /** Wallet setup guidance; executor availability is documented separately. */
  no_wallet?: string;
}

export type GateResult =
  | { ok: true; status: 200; headers: Record<string, string>; aifp: AifpContext; reportingResource?: string }
  | {
      ok: false;
      status: 400 | 402 | 403 | 503;
      headers: Record<string, string>;
      body: GateErrorBody;
      reportingResource?: string;
    };

/** What the core needs from a request. Deliberately small: it is the whole
 *  reason the decision logic can be unit-tested without a server, and the whole
 *  reason a Fastify/Hono/Workers adapter is ~15 lines. */
export interface GateRequest {
  path: string;
  header(name: string): string | undefined;
  /** The client's address; only `unprovenPays` reads it. Behind a proxy, pass the real client's, not the proxy's. */
  ip?: string;
  /** The HTTP method; `hostedDetect` sends it. */
  method?: string;
  /** How the visitor reached the page, when known; `hostedDetect` sends it. */
  scheme?: "https" | "http";
}

export type GateEventKind = "402" | "serve" | "403" | "meter_error" | "pricing_unavailable";

export interface GateEvent {
  kind: GateEventKind;
  resource: string;
  weight: number;
  agent?: string | null;
  receipt_id?: string;
  /** Only on a paid "serve": units the receipt has left after this spend. */
  remaining?: number;
  detail?: string;
  /** `resource` is the raw request path because no registered pattern covers
   *  it. For a local consumer only: the reporter never sends one. */
  unregistered?: boolean;
  /** True on a "serve" that shouldCharge exempted (a human on a content
   *  site). Kept as a flag rather than a kind: consumers counting serves
   *  should count these, consumers counting REVENUE serves must filter. */
  exempt?: boolean;
  /** Who asked, normalised (see classifyAgent). The gate sets all three on
   *  every event kind; they are optional so that hand-built events and older
   *  consumers stay valid. Never the raw User-Agent, IP or headers. */
  operator?: GateOperator;
  ua_class?: UaClass;
  /** True only when this request's AIFP receipt verified. A User-Agent or an
   *  AIFP-Agent-Id header alone is never verified. */
  verified?: boolean;
}

/** What the merchant decided for one operator or class of client (see
 *  operator-policy.ts): served free, charged as the gate would anyway, or
 *  refused with a 403. */
export type OperatorAction = "allow" | "charge" | "block";

/** One rule of the merchant's operator policy, field-for-field what
 *  backend/aifp/policy.js stores and the public merchant view carries: exactly
 *  one of `operator` / `ua_class`, never `ua_class: "human"`. The owner's
 *  `note` stays on the control plane. */
export interface OperatorRule {
  operator?: GateOperator;
  ua_class?: UaClass;
  action: OperatorAction;
  /** Only for a caller whose AIFP receipt verified; a claimed identity falls
   *  through to the next rule. */
  verified_only?: boolean;
}

/** The operator section of a merchant's access policy. `operator_default`
 *  answers for every operator without a rule; "charge" is what a gate does
 *  without any policy at all. */
export interface OperatorPolicy {
  operator_rules: OperatorRule[];
  operator_default: OperatorAction;
}

export type NetworkMode = "live" | "test";

/** Public view of a merchant, as `GET /v1/merchants/:id` returns it. Loosely
 *  typed on purpose — the control plane may add fields, and a strict interface
 *  here would make a server-side addition look like a client-side break. */
export interface MerchantPublicView {
  merchant_id: string;
  /** Spending authority selected on the server before accepting new purchases. */
  metering_authority?: "central" | "self_hosted";
  name?: string;
  pay_to?: Record<string, string>;
  unit_prices?: Record<string, string | number>;
  /** The merchant's operator rules, without notes. Absent on a control plane
   *  that predates them; the gate then decides as it always has. */
  operator_rules?: OperatorRule[];
  operator_default?: OperatorAction;
  /** Which network the site charges on. Absent on an older control plane. */
  network_mode?: string;
  [k: string]: unknown;
}

export interface MerchantStats {
  [k: string]: unknown;
}

export interface SettlementRecord {
  [k: string]: unknown;
}

/** Frozen reporting.v2.20261009 wire types. Observations confer no authority. */
export type UUID = string;
export type UTC = string;
export type Mode = "live" | "test" | "internal";
export type Channel = "browser" | "api" | "unknown";
export type Consent = "granted" | "denied" | "unknown";
export type ResponseOutcome = "success" | "redirect" | "error" | "abort";
export type ServerObservation = "access_challenged" | "access_admitted" | "resource_response_completed";
export type BrowserObservation = "paywall_viewed" | "payment_link_opened" | "merchant_onboarding_opened";
export type ReportingReason =
  "receipt_missing" | "receipt_rejected" | "quota_exhausted" | "upstream_error" | "client_abort" | "unknown";
export type ReportingContext = { channel: Channel; consent: Consent; client_id?: string; reporting_token?: string };
export type FlowRequest = {
  version: 2;
  request_id: string;
  resource: string;
  channel: Channel;
  consent: Consent;
  client_id?: string;
};
export type FlowResponse = {
  version: 2;
  flow_id: string;
  reporting_token: string;
  expires_at: string;
  mode: Mode;
  resource: string | null;
};
export type ReportedEvent = ReportingContext & {
  id: string;
  name: ServerObservation;
  resource: string;
  at: string;
  outcome?: ResponseOutcome;
  status?: number;
  reason?: ReportingReason;
};
export type Batch = { version: 2; events: ReportedEvent[] };
export type BrowserEvent = { version: 2; id: string; name: BrowserObservation; at: string };
export type HealthError =
  "none" | "network" | "timeout" | "auth" | "rejected" | "storage" | "queue_full" | "retry_exhausted";
export type HealthSample = {
  version: 2;
  producer_id: string;
  sequence: string;
  at: string;
  supported: ServerObservation[];
  pending: number;
  dropped: string;
  retries: string;
  last_error: HealthError;
};
export type Ack = { version: 2; accepted: number; duplicates: number; received_at: string };
/** Success body of the health endpoint; `duplicate` is true when the sample was already stored. */
export type HealthAck = { version: 2; duplicate: boolean };
export type ErrorResponse = {
  version: 2;
  error:
    | "invalid_request"
    | "invalid_reporting_token"
    | "event_conflict"
    | "rate_limited"
    | "reporting_unavailable"
    | "snapshot_expired"
    | "report_too_large";
  retryable: boolean;
};
