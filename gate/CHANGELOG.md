# Changelog

## @aifinpay/gate 0.20.0 — a gate that cannot serve paid receipts does not start

- **Breaking for a charging gate without a shared store.** `createGate` and
  `aifpGate` throw `GateStoreError` in enforce mode unless you pass a
  `receiptJournal` or a store with `durable: true` and
  `sharedAcrossProcesses: true` (`redisStore` has both). Since 0.17.1 such a gate
  quoted a price and answered 503 to the agent that had paid it.
- Shadow mode is unchanged and needs no store. With a pinned `jwks` the gate
  warns instead of throwing.
- A custom store without the two flags is refused as well: set them once both hold.

## @aifinpay/gate 0.19.1 — 0.19.0 with the refreshed dependencies

- Joins the network cost option of 0.19.0 with `jose` 6 from 0.18.1. No other change.

## @aifinpay/gate 0.19.0 — network cost for standard x402 buyers

- New option `standardX402.gasAmount`, off unless set: a fixed amount in the token's base units that the buyer pays on top of the price for the network cost. The offer states it in `extra.gasAmount`. Use the value your facilitator gives you together with `payTo`.
- Clarify that the current AIFP-2/x402 fee is 0%, that a future non-zero fee
  requires a versioned settlement profile, and that it is deducted from the
  provider price rather than added to it.

## @aifinpay/gate 0.18.1 — dependency refresh

- `jose` moves to `^6.3.1`; development tools move to the latest majors
  (vitest 5, the ESLint 10 stack, `@types/node` 26). `GATE_VERSION` is 0.18.1.
  The 743-test suite is unchanged.

## @aifinpay/gate 0.18.0 — standard x402 buyers

- New option `standardX402`, off unless set. With it the 402 also carries an x402 v2 `PAYMENT-REQUIRED` header offering one call under the `exact` scheme, and a request with `PAYMENT-SIGNATURE` is verified and settled through the facilitator you name, then served with `PAYMENT-RESPONSE`. See [Standard x402 buyers](README.md#standard-x402-buyers).
- Such a payment goes straight to your `payTo` wallet. AiFinPay is not in that flow and takes no fee on it; it buys one call, not a batch, and issues no AIFP-1 receipt.
- Settlement comes before the handler, and one settled transaction opens one call; `allow` is asked before anything is settled.
- The AIFP-1 body of the 402, receipts and metering are unchanged, and an `AIFP-Receipt` wins over an x402 header on the same request.

## @aifinpay/gate 0.17.4 — the package names AiFinPay

- `author`, `LICENSE` and the README name AiFinPay instead of CoinSecurities (SECCO). No code change since 0.17.3, which was not published.

## @aifinpay/gate 0.17.3 — custom billing weights

- Discovery and the 402 use the configured billing weight. Custom batches request units at the quote endpoint. See [Custom billing weights](README.md#custom-billing-weights).
- `createGate` throws a `RangeError` when `weight` is not an integer from 1 to
  2,000,000, or when the minimum batch it gives with `minBatchUnits` is outside
  the billing units the quote endpoint accepts. A zero, negative or fractional
  `weight` used to fall back silently to the tier's weight.
- The exported `buildChallenge` throws a `RangeError` on a `minRequests` that is
  fractional, below 1 or over the cap (10,000,000 requests at a tier weight,
  100,000,000 billing units at a custom one), on a fractional or non-positive
  `minBatchUnits`, and on a `unitPriceUsd` that disagrees with a custom weight.
  It used to return a 402 body with those values.
- In registry mode a resource whose weight or batch the gate cannot quote
  answers an agent 503 `AIFP-503-PRICING`; a reader that `shouldCharge`
  exempts is still served.

## @aifinpay/gate 0.17.2 — hostedDetect forwards long signature headers and keys the cache on declaration

- `hostedDetect` sends `Signature`, `Signature-Agent` and `Signature-Input`
  whole up to 8192 characters, and a longer one cut to 8193, so the service
  still reads it as too long. They were dropped above 512, so an agent with a
  longer signature header was not declared. Every other header keeps 512.
- The answer cache keys `Signature-Input` on whether it declares an agent (a
  `web-bot-auth`, `agent-browser-auth`, `agent-payer-auth` or `agent-pay-auth`
  tag, or a field that cannot be read whole) instead of on its presence, so a
  declaring request no longer inherits the free answer of a non-declaring one
  from the same address and User-Agent. A signature header of any length now
  counts in the key.

## @aifinpay/gate 0.17.1 — the 402 asks for `quote_authorization`

- `how_to_pay` step 1 includes `quote_authorization` and says what it is;
  step 2 settles by the quote's `settlement_call`. The text is the hosted
  402's, word for word. `/v1/quote` refuses a body without
  `quote_authorization` (`AIFP-401-QUOTE-PAYER`), so a client that followed
  the old text could not get a price. No API change.

## @aifinpay/gate 0.18.0 — dependency security overrides

- `overrides` pins `cross-spawn` to `^7.1.0` (GHSA-ghv9-86vm-4v8m, critical; reached only
  through the dev toolchain). `GATE_VERSION` carries 0.16.0. No API change.

## @aifinpay/gate 0.17.0 — authoritative receipt admission (unreleased)

- v3 self-hosted quota receipts are metered by `receiptJournal` when one is configured, otherwise by a shared durable store (`RedisStore`) as in 0.16; a process-local store still returns 503.
- Add the optional PostgreSQL journal adapter and explicitly applied migration. Atomic immutable grants, per-request usage IDs and nonce admission survive cache resets; ambiguous acknowledgements fail closed without compensating uncertain debits.
- Journal refunds bind to a granted context and usage and apply at most once. Single-use nonces remain burned. Existing entitlements require reconciliation before adopting an empty journal; database history loss and token reissue need explicit recovery.

## 0.16.1 — signed payment metadata types

- Add optional `payment` metadata types for verified crypto settlement, with exact base-unit amounts and Unix-second settlement timestamps. Existing receipt handling is unchanged.
- This is an additive SDK surface; it does not activate backend issuance, change metering authority, or add bearer-token replay protection.

## @aifinpay/gate 0.16.0 — explicit self-hosted metering authority

- `ensureResources` verifies that the merchant record explicitly
  selects `metering_authority=self_hosted` before changing resources. The new
  `assertSelfHostedMetering` helper can also run as a standalone setup check.
  Existing merchant authority is never changed automatically.
- Authority-bound v3 quota receipts require the self-hosted authority and a
  shared durable store. Missing capabilities fail closed even with
  `onStoreError: "open"`. Legacy receipt handling is retained for migration;
  it does not provide the v3 storage safeguards.
- Operators must coordinate merchant selection, SDK upgrade and outstanding
  entitlement reconciliation. Store flags do not prove Redis data survived
  eviction, restore or reset.

## @aifinpay/gate 0.15.0 — AiFinPay decides who pays

- New `hostedDetect({ merchantId, merchantSecret })`, a `shouldCharge` that
  asks `POST /v1/merchants/:id/detect` whether a visitor request pays. The
  detection rules run and change on AiFinPay's side, without a release of this
  package. The call carries the client address, the User-Agent, the path
  without its query and the headers in `DETECT_HEADERS`; never a cookie, an
  Authorization header or a receipt.
- On failure it falls back to a local rule (this replaces "failure is free"):
  a network error, a non-200 (a 429 included), a body that is not an answer or
  a reply slower than `timeoutMs` (default 150 ms) is decided by the new
  `fallback` option, default `knownAiAgent`, so a crawler that names itself
  pays while the service is down and a browser still reads free. The fallback's
  answer is not cached; a throwing fallback serves free. `fallback: () => false`
  restores the old behaviour. After `pauseAfterFailures` (5) failures in a row
  the service is not called for `pauseMs` (30 s). A request carrying
  `AIFP-Receipt` or `AIFP-Agent-Id` is charged without a call. Reported as
  `charge=custom`.
- An answer is reused for the `cache_ttl_s` the service sends, per address,
  User-Agent and a SHA-256 digest of the forwarded headers (Web Bot Auth
  headers by presence, `AIFP-Edge-Signal` by `vb`, `cat` and `score`), so a
  signed agent or a scripted client no longer inherits a browser's answer, or
  a browser a scripted client's.
- The call carries the request method (`GateRequest.method`, a new optional
  field `aifpGate` fills), so a Web Bot Auth signature over `@method` verifies.
- A loopback, private, link-local or unspecified client address (IPv4, IPv6,
  IPv4-mapped) is never sent: the fallback decides and nothing is cached.
- `DETECT_HEADERS` includes `AIFP-Edge-Signal`: the signal a merchant's
  Cloudflare Worker ([`examples/cloudflare-edge-signal`](../examples/cloudflare-edge-signal))
  signs from Cloudflare's verified-bot flag, category and bot score. The gate
  forwards it untouched; AiFinPay verifies it with the merchant's edge secret.
- `DETECT_HEADERS` also carries `Signature`, `Signature-Agent`,
  `Signature-Input` and `Host`, so an agent that signs its requests (Web Bot
  Auth, RFC 9421 — ChatGPT agent and others) pays even with a browser
  User-Agent, and AiFinPay can verify which operator it is.
- `aifpGate` warns once when `unprovenPays` or `hostedDetect` runs behind
  Express `trust proxy: true`: `req.ip` then comes from X-Forwarded-For, which
  the client writes. It also warns once when `trust proxy` is not set and a
  request arrives with `X-Forwarded-For` or `CF-Connecting-IP`: `req.ip` is
  then the proxy's address for every visitor.

## @aifinpay/gate 0.14.1 — a request the edge counted is not counted again

- A request carrying `AIFP-Edge-Counted: 1` is left out of the traffic summary:
  an edge gate of the same site (the Worker in front of a `--payment origin`
  site) already counted it, and its own probes no longer show up as visitors.
  Pricing, admission, metering, events and the answer are unchanged. Only one
  value of exactly `1` counts; `0`, `true`, an empty value or the field twice is
  counted as before. Vectors: `edge_counted` in
  `conformance/vectors/gate-traffic-v1.json`, SPEC section "Traffic summary".

## @aifinpay/gate 0.14.0 — receipt use, gate identity and traffic summaries

- `createGateReporter` now also sends receipt use: after every paid `serve` it
  holds the receipt id (never the token) and the units left, the lowest per
  receipt, and posts them in batches of at most 100, ordered by id, to
  `POST /v1/merchants/:id/receipt-use` with the merchant secret, on the event
  flush schedule. So AiFinPay's receipt record, the dashboard and the agent show
  what this gate counted. Accounting, not request reporting: no reader data.
- A 404 (an API without the route), another 4xx or a redirect drops what is held
  and the next spend tries again; a network error, timeout, 408, 429 or 5xx keeps
  it for up to 5 attempts. Gate events, their queue and their stop-on-refusal
  are unchanged, and no outcome reaches a request.
- The paid `serve` event carries `remaining`; a shadow or exempt serve does not.
  `reporter.stats.uses` reports `queued`, `delivered`, `dropped`, `lastError`.
- Vectors: `conformance/vectors/receipt-use-v1.json`, SPEC section "Receipt use".
- Every request with the merchant secret (registry poll, gate events, receipt
  use, reporting v2, traffic) carries `User-Agent: aifinpay-gate-node/<version>`
  and `AIFP-Gate: pkg=node; ver=…; platform=…; mode=…; charge=…`. `platform` is
  `express` under `aifpGate` and `node` for `createGate`; `charge` is `agents`,
  `unproven`, `everyone` or `custom`. Exports `GATE_VERSION`.
- Five-minute traffic summaries to `POST /v1/merchants/:id/gate-traffic`
  whenever a reporter is wired to the gate: every decision counted by class and
  outcome, readers and unregistered paths included, assets served free left
  out; operator and first path segment for agents; country from `countryHeader`
  (default `cf-ipcountry`, `null` for none) and network only from
  `networkHeader`, never for readers. A separate sender: at most three windows
  held, retried with the same id and bytes on 408, 429, 5xx or no answer, a 6 h
  pause on 404 and 24 h on any other refusal; events and receipt use never
  share its state. Counting is synchronous and in memory, sending happens off
  the request. `traffic: false` turns it off; `reporter.flushTraffic()` and
  `reporter.stats.traffic` are new.
- Vectors: `conformance/vectors/gate-identity-v1.json` and
  `gate-traffic-v1.json`, SPEC sections "Gate identity" and "Traffic summary".

## @aifinpay/gate 0.13.0 — the 402 says what the page is

- New option `about: (req) => { title?, description? } | null | undefined`, sync or
  async. When it returns text, the 402 carries `about: { title, description }`
  right after `resource`: plain text, tags stripped, entities decoded, control
  characters removed, whitespace collapsed, title cut at 200 and description at
  300 code points with nothing added. Information only: the quote request,
  the receipt, the meter and the events do not depend on it. A function that
  throws, rejects or returns another shape leaves the 402 unchanged; without
  the option the 402 is byte for byte what it was. Shadow and readers served
  free do not call it.
- Exports `pageAbout`, `plainText`, `ABOUT_TITLE_MAX`, `ABOUT_DESCRIPTION_MAX`
  and the `PageAbout` type.
- Vectors: `conformance/vectors/about-v1.json`, cases `about.*`, SPEC section
  "About the page".
- README: the three modes of "who reads for free" named "AI agents only",
  "Strict" and "Everyone pays".

## @aifinpay/gate 0.12.0 — unproven pays

- New: `unprovenPays({ readerProof, verifySearchBot?, freeBots? })`, a
  `shouldCharge` that is false only for a reader with a valid `__aifp_human`
  cookie or a crawler verified by forward-confirmed reverse DNS in a free
  category; everyone else gets the 402. `createReaderProof({ key, ttlSeconds })`
  issues and verifies the cookie; `verifySearchBot({ userAgent, ip, resolve?, now?, timeoutMs? })`
  checks Googlebot, Bingbot, Applebot, YandexBot and Baiduspider against
  `SEARCH_BOT_TABLE`, with an injectable resolver and a bounded cache. A DNS
  error or timeout is not verified.
- `GateRequest` gains an optional `ip`; `aifpGate` sets it from Express `req.ip`.
  Nothing else reads it, so existing options behave as before.
- Vectors: `conformance/vectors/reader-proof-v1.json`, SPEC section "Reader proof".

## @aifinpay/gate 0.11.1 — a gate that does not know its network refuses a testnet receipt

- A gate with no `networkMode` and no registry that reports one (a static mount)
  used to skip the network check, so a receipt paid on a test network opened a
  live site. It now answers 403 "receipt was paid on a test network; this site
  has not said it is a test site"; a live or unmarked receipt is served as before.
  A test site says so with `networkMode: "test"` or its merchant record. Shadow
  reads it as a would-be 403. Vectors: `receipt.test_on_unsaid`, `receipt.live_on_unsaid`.

## @aifinpay/gate 0.11.0 — the content licence travels with the content

- The 402 no longer carries `protocol_fee_bps`, and `PROTOCOL_FEE_BPS` is no
  longer exported. The fee is set per merchant and stated by the quote; a
  self-hosted gate does not know it.
- A receipt with a `lic` claim (AIFINP-262) unlocks content that carries
  `AIFP-License: id=…; rev=…; sha256=…; url="…"` and `Link: <…/text>; rel="license"`,
  and `req.aifp.license`. The URL is built from `apiBase` and the merchant id, never
  copied from the token; a malformed claim adds nothing. A 402, 403 or 503 never
  carries it. Express appends the `Link`, so a page's other `Link` values stay.

## @aifinpay/gate 0.10.1 — what an independent review of 0.10.0 found

0.10.0 was never published. Publish this one, after `@aifinpay/agent` 2.14.1.

- A path reads the same however many times it is read. A spelling still decoding after
  the last round is ambiguous, as is a raw `#`. An escaped `?` or `#` stays part of the
  name, and since a proxy that decodes hands `/report%3Fx` on as `/report`, such a path
  costs the dearer of the two pages and a receipt for that one opens it. Before,
  `/paid/%2525252e%2525252e/x` was read a second time as `/x` and served free.
- A character outside ASCII reads as its escape, in a path and in a pattern, so
  `/café/*` and `/caf%C3%A9/*` are one page. An escape is lower case even with `caseSensitive`.
- An exact pattern beats a wildcard in any order, and a tie goes to the paid one.
- `Edge-Control`, `Akamai-Cache-Control` and `X-Accel-Expires` join the headers a paid
  response drops. Behind nginx `X-Accel-Expires` let a paid page be stored.
- A pattern and a receipt's resource are read the way a path is read, escapes
  included. In 0.10.0 only the path was: a pattern for `/my%20report` cost the
  default, and a receipt for `/data/my%20report` answered 403 on that page.
- A gate with a `registry` and a `resource` default refuses an ambiguous path too.
  `/premium/..;/../x` cost the default there.
- An unregistered path is quoted as the agent asked for it, as before 0.10.0, so a
  published payer finds its own URL in the 402.
- A site whose merchant view has no `network_mode` is live, as the control plane
  means it. 0.10.0 read that as unknown and let a test receipt through.
- A paid response drops `CDN-Cache-Control`, `Surrogate-Control` and the
  platform-specific ones, which outrank `Cache-Control` at the CDN they address,
  and `writeHead` with a flat header array no longer gets past the guard.
- A prefix receipt for `/x/*`, the way a discovery document lists a section, covers
  the section.
- Also in 0.10.0, and not listed there: a control character in a path is ambiguous
  too (400 to an agent), and `allow` receives the canonical path. The 400 and
  shadow's spend-nothing have no switch back.

## @aifinpay/gate 0.10.0 — a path as an origin reads it, payer binding on, network mode, shadow spends nothing

Four things answer differently, each with a way back.

- **A path is read as an origin could resolve it**: percent-decoded, `;params`
  dropped, empty segments and a trailing slash dropped, lower case. A case change
  no longer buys the mount default on a premium route, and a receipt opens the
  page however it is spelled. A pattern and a receipt's resource are compared the
  same way, so a mixed-case registry keeps working. `caseSensitive: true` for an
  origin where `/A` and `/a` are two pages: there a path under `/a` is no longer
  charged by a pattern for `/A`, as it is by default.
- **A path with a dot segment** answers 400 `noncanonical_path` to an agent in
  enforce: origins disagree on it, so no price is safe. A reader gets the page,
  shadow observes it, and a static `resource` mount is not affected.
- **`requireAgentMatch` is on by default.** A caller whose `AIFP-Agent-Id` names
  someone other than the receipt's payer gets a 403. The header is compared to
  `payer`, then `sub`, in the spelling each chain allows. A caller naming nobody
  is still served. `requireAgentMatch: false` restores the old answer.
- **A testnet receipt does not open a live site**, or the reverse, once the gate
  knows which it is: from the registry's merchant view, or `networkMode`. Unknown
  is not checked, so a static mount changes nothing until you pass it.
- **Shadow spends nothing.** A good receipt is verified and reported and the store
  is not touched: `req.aifp.mode === "shadow"` with no `req.aifp.shadow`, and no
  `AIFP-Quota-Remaining`. A handler reading `req.aifp.mode === "paid"` in shadow
  no longer sees a paid call.
- The 402's `how_to_pay` now says to send `AIFP-Agent-Id` with the receipt. Text
  only: no field changes, and an agent that sends only the receipt is still served.

`inspectPath` is exported, also from `@aifinpay/gate/edge`.

## @aifinpay/gate 0.9.1 — differences the conformance vectors found

- A 402, 403 or 503, a paid response and a shadow would-be refusal carry
  `Cache-Control: private, no-store, max-age=0`. A shared cache keyed by URL
  could otherwise hand a paid page to the next caller, or a 402 to the agent
  that just paid. `aifpGate` keeps it on a paid response whose handler sets its
  own. Exported as `NO_STORE`.
- A key set that answers with an HTTP error is an outage: a 503 with
  `Retry-After`, not a 403 telling a paying agent its receipt is bad.
- A crawler on a path no registered pattern covers no longer stops the reporter
  for the life of the process: the raw path reached the ingest, the ingest
  refused the batch, and a refused batch is permanent. Such an event carries
  `unregistered: true` for a local `onEvent` and is not sent.
- `aifpGate` mounted at a prefix (`app.use("/articles", …)`, README 1a) matched
  the registry against the path with the prefix stripped, so a premium section
  was quoted as the mount default on a resource that does not exist.
- While the registry has never loaded, a reader `shouldCharge` exempts is served
  instead of answered 503.
- A receipt with no `exp`, or a `unit_quota` that is not a positive number, is
  refused. Both needed the issuer to sign one.
- A prefix receipt covers the section page: `/paid/` opens `/paid`. The SDKs buy
  that receipt for a `/paid/*` 402, and that 402 is what `/paid` answers, so an
  agent paid and got a 403.
- A route with the paywall off reports an exempt serve, not a plain one: the
  ingest counted it as a paid admission, and a reader on it was reported.
- `aifpGate` treats `/x/` as `/x`, as Express does: a trailing slash priced a
  registered page at the mount default.

## @aifinpay/gate 0.9.0 — $0.02 minimum batch

- The 402 advertises a $0.02 minimum batch: `min_requests` 40 standard, 10
  complex, 4 premium (was 200 / 50 / 20), and the `how_to_pay` quote example
  uses the same number.
- New option `minBatchUnits` (6-dp stable minor units, default 20000) for a
  server whose minimum differs; `createGate` refuses a non-positive or
  fractional value. `minRequestsForTier(tier, minBatchUnits?)` and
  `MIN_BATCH_UNITS` are exported.

## @aifinpay/gate 0.8.0 — unreleased

- Agent discovery from any HTML page. `aifpGate` and `aifpDiscovery` add one
  `Link` header to every HTML response they let through (content type
  `text/html` or `application/xhtml+xml`, decided when the headers go out)
  that points at `/llms.txt` (`rel="alternate"`, `type="text/markdown"`,
  title "AI agents: access and payment") and at `/.well-known/x402.json`
  (`rel="describedby"`, `type="application/json"`). An agent that opens the home page — not an API,
  and with a User-Agent the gate does not charge — now has a pointer to the
  site's payment instructions. JSON responses, including the gate's own
  402 / 403 / 503, never carry it; a page's own `Link` is kept and ours is
  added beside it; mounting both middlewares sends it once.
- On by default. New option `discoveryLink` on both: `false` switches it off,
  `{ llmsTxt, x402 }` moves either target or drops it with `false`.
  `aifpDiscovery` points the x402 link at its own `path`.
- No decision, status, event or metered unit changes.
- Exported (also from `@aifinpay/gate/edge`): `discoveryLinkHeader`,
  `isHtmlContentType`, `LLMS_TXT_PATH`, `X402_DISCOVERY_PATH`; types
  `DiscoveryLinkOptions`, `DiscoveryLinkSetting`.

## @aifinpay/gate 0.7.0 — unreleased

- Per-operator access policy: the merchant's allow / charge / block per
  operator (OpenAI, Anthropic, verified AIFP agents…), saved on the dashboard
  (Access rules → Operators), is applied by the gate after classification and
  before `shouldCharge`. `allow` serves free (`req.aifp.mode === "exempt"`,
  a `serve` event with `exempt: true`), `block` answers 403 `AIFP-403` (a
  `403` event), `charge` is the gate's own decision. The event `detail`
  names the rule — `operator policy: block (operator=openai)` — in enforce
  and shadow alike. A `verified_only` rule applies only once the request's
  receipt verified; a claimed identity falls through to the next rule.
  Readers (`ua_class: human`) are never matched. Precedence: operator rule →
  ua_class rule → `operator_default`.
- `ResourceRegistry` reads the rules from the public merchant view
  (`GET /v1/merchants/:id` → `operator_rules`, `operator_default`) on every
  refresh — one more request per refresh — and keeps the last good copy when
  a refresh fails; `registry.operatorPolicy()` and `snapshot().operator_policy`
  expose it. New option `operatorPolicy` (object, or a function returning the
  current one) for installs without a registry; it wins over the registry.
- No policy, or a policy with no rules, leaves every decision and event
  exactly as before: the default action is `charge`.
- Exported: `decideOperator`, `normalizeOperatorPolicy`, `OPERATOR_ACTIONS`,
  `OPERATOR_DEFAULT`; types `OperatorAction`, `OperatorRule`,
  `OperatorPolicy`, `OperatorDecision`. All of them from `@aifinpay/gate/edge`
  too.

## @aifinpay/gate 0.6.0 — unreleased

- `mode: "shadow" | "enforce"`. Shadow makes the same decision and emits the
  same event as enforce — kind, resource, weight, detail, operator, ua_class,
  verified — and then serves the request: no 402 / 403 / 503, nothing metered
  for a would-be refusal. Every shadow response carries `AIFP-Mode: shadow`;
  a would-be refusal also carries `AIFP-Shadow-Status` and hands the handler
  `req.aifp.mode === "shadow"` with the refusal in `req.aifp.shadow`
  (`ShadowOutcome`). Requests enforce would serve are served identically,
  metered and all. Omitting `mode` is enforce: no existing install changes
  behaviour; an unknown mode throws at construction. Exported:
  `HEADER_MODE`, `HEADER_SHADOW_STATUS`, types `GateMode`, `ShadowOutcome`.
- New entry point `@aifinpay/gate/edge`: the dependency-free part of the
  package (`classifyAgent`, `knownAiAgent`, the marker table and enums,
  `matchResource`, `scopeCovers`) for Cloudflare Workers and log shippers —
  no jose, no express, no Node built-ins. It verifies nothing and meters
  nothing.
- Examples: `examples/cloudflare-worker-shadow` (observe-only Worker, one
  `wrangler deploy`, secrets for merchant id and secret, batched
  `POST /v1/merchants/:id/gate-events`) and `examples/nginx-shadow`
  (dedicated `log_format` + a log shipper). Both unit-tested with an injected
  fetch.
- README §1a "Start in shadow", including the Cloudflare "Block on pages with
  ads" default that cuts agents off before they reach a gate.

## @aifinpay/gate 0.5.0 — unreleased

- Every gate event says who asked: `operator`, `ua_class` and `verified`,
  normalised from one marker table (`AI_AGENT_UA_TABLE`, exported with
  `GATE_OPERATORS`, `UA_CLASSES` and `classifyAgent`). `AI_AGENT_UA_MARKERS`
  is now derived from that table, so charging and attribution cannot disagree.
- `verified` is true only after the request's receipt verified; a User-Agent
  or `AIFP-Agent-Id` header alone never is. No raw User-Agent, IP or header
  reaches an event.
- Markers added: `claude-searchbot`, `claude-user` (Anthropic's current
  fetchers). Both are now charged by `knownAiAgent` on content sites.
- The reporter sends the three fields, forwards an exempt `serve` for AI
  crawler / agent-browser / AIFP-agent callers as `exempt: true` (human reads
  stay local), and falls back to the legacy four-field shape when the API
  answers 400 to the new one instead of stopping for the process lifetime.

## @aifinpay/gate 0.4.1 — documentation refresh

- Remove versioned release snapshots from the README and reporting guide;
  clarify that source interface documentation is not deployment evidence.

## @aifinpay/gate 0.4.0 — unreleased source candidate

- Add separate explicit reporting.v2.20261009 producer with strict flow/event/
  health wire types, scoped flow mint, bounded immutable retries and health.
- Observe actual Express4/5 emitted402, admission and once-only terminal/
  abort outcomes without changing receipt/quota policy. See REPORTING-V2.md.
- Legacy v1 stays the default; no dual producer wiring, dependency changes,
  activation or publication. Independent review and backend integration pending.

## @aifinpay/gate 0.3.6 — unreleased

- Add explicit opt-in merchant request reporting through the existing gate event
  callback. UUID-stable bounded batches/retries, HTTPS-only/no redirects, sanitized
  drop/outage status and best-effort flush/shutdown; no payment/quota changes.
- Report only registered canonical 402/gate-admission events, excluding exempt
  humans and sensitive request fields. Document observation coverage and lifecycle.

## @aifinpay/gate 0.3.5 — unreleased

Metering fixes found while raising coverage on the Python port
(AiFinPay/sdk#96). `python-gate` 0.1.1 carries the same changes.

- A spent batch no longer refills inside the clock tolerance. The receipt is
  accepted until `exp + clockToleranceSec` (30 s by default), but its quota
  counter and single-use nonce expired at `exp`, so for those 30 seconds the
  batch started again from zero. The TTL now covers the receipt's whole
  verifiable life.
- A call that does not fit no longer strands the units that remain. With
  mixed weights on one receipt, a refused call's increment stayed on the
  counter and every later call was refused. The refused call now takes its
  increment back through `store.decrBy` (best effort; a store without it
  behaves as before). Only refused increments are undone, so the units served
  never exceed the batch.
- A store failure between the nonce check and the quota counter no longer
  burns a single-use receipt. With `onStoreError: "closed"` the agent is told
  to retry, and the retry is now served instead of being refused as already
  spent. With `"open"` the call was served and the nonce stays spent.
- `createGate` throws on an unknown `tier`. `tier: "Premium"` used to price
  the mount as standard, a tenth of the premium price.

## @aifinpay/gate 0.3.4 — 2026-09-22

From an external QA pass on a Next.js merchant (Raters).

- README: the Next.js example used `aifpGate`, which is Express middleware and
  does not run in `middleware.ts`. It now builds on `createGate` and copies
  `result.headers` onto the response on both branches — the hand-written
  adapters we replaced dropped them, so paid 200s carried no
  `AIFP-Quota-Remaining`.
- README: states that `knownAiAgent` decides who is asked to pay and is not
  enforcement; a client that sends a browser User-Agent reads pages free.
- 402 `how_to_pay`: the quote example now includes `scope`, `requests` and
  `payer` (required for v1.4), and the pay step names the `Idempotency-Key`
  and says to retry rather than pay again. No change to verification,
  metering or settlement.
- Tests: the hosted-gate parity test pointed at a path that no longer exists
  and had been skipping everywhere; it now reads `backend/app/aifp/gate.js`.

## @aifinpay/gate 0.3.3 — 2026-09-19

- Link both discovery and HTTP 402 responses to the public payer skill,
  merchant skill and payment-flow documentation.
- Correct wallet onboarding text: creating a wallet does not enable a payment
  executor. No changes to receipt verification, quotas or settlement.

## 0.3.2

- Minimum Node engine is now 22 (`engines: >=22`). Node 18/20 are no
  longer supported. No API or behaviour change.

## 0.2.2

Documentation only; no API or behaviour change.

The pricing section stated the superseded economics — a 1% fee "charged on top
of the agent's payment — never deducted from you", with a worked example of a
merchant quoting $0.0005 and receiving $0.0005. The canonical model (CEO
decision, 2026-08-23) is the reverse for AIFP-1: the agent pays the published
price, 1% is withheld from it and the merchant receives 99%. AIFP-2/x402 is the
provider-preserving route — the provider receives 100% and any fee is on top;
that fee is 0% today.

The section now also states plainly what is true _during_ the migration, since
the two differ for merchants integrating right now: Polygon mainnet still runs
the previous splitter (98.99/1.00/0.01 immutable) and the backend grosses up to
match it, so an AIFP-1 merchant is currently made whole and the agent pays a
little more than the displayed price. Nothing in this package's API changes
when that flips.

Also corrected a test comment that asserted the old model in prose while
asserting the right number.

## 0.2.1

`knownAiAgent` now treats un-disguised browser automation as an agent by
declaration: default headless Chromium announces itself as
`HeadlessChrome/…` (Playwright, Puppeteer), and PhantomJS likewise — both
now meet the 402 on `shouldCharge: knownAiAgent` content routes, same as
the self-identifying crawlers. Headed Chrome is unaffected; the marker
matches `headlesschrome`, never plain Chrome. Deliberately not
`electron` — Electron UAs are humans inside app webviews. A driver that
spoofs a human UA remains out of scope by design. Additive only: more
agents charged, no human newly charged; APIs without `shouldCharge` are
untouched.

## 0.2.0

Content sites. Until now the gate charged every request on a mounted
route — right for an API, wrong twice over on a page with human readers:
a browser cannot present a receipt and must never meet a 402.

### `shouldCharge` — who pays

A per-request predicate. Requests it returns true for are charged;
everything else is served exempt, unmetered, with `mode: "exempt"` and a
`serve` event flagged `exempt: true` (count serves ↔ count revenue
without ambiguity). Omitted, nothing changes: everyone pays.

A predicate that throws CHARGES. Of the two wrong answers a broken
detector can give, a 402 to one human is visible and reported; a crawler
served free is silent and forever.

### `knownAiAgent` — the shipped answer

True for self-identifying AI crawlers (GPTBot, ClaudeBot, PerplexityBot,
CCBot, Bytespider, Google-Extended, …) — the population Cloudflare's
classifier recognises, which is exactly the population with content
budgets — and for anything already speaking the protocol (AIFP-Receipt /
AIFP-Agent-Id), so a paying agent with a browser User-Agent is never
exempted out of metering. It is a curated list, not stealth detection;
extend it with your own signals, or move the decision to your edge
(a Cloudflare Transform Rule header) and check one header here.

### `ensureResources(inputs, { onExisting: "skip" })`

The other ownership model, made explicit. Default stays "replace"
(converge to the declaration — code owns the routes). "skip" creates
only what is missing and never touches what exists — the panel owns
routes after birth, and its edits survive deploys.

### The 402 now tells a walletless agent where a wallet comes from

`no_wallet` field in the challenge body: `npx @aifinpay/mcp init` and
the agent SDKs resolve the whole 402 automatically. "Settle from your
own wallet" was a dead end for an agent that had none, and the 402 is
the only documentation an agent is guaranteed to read.

## 0.1.1

Two security fixes. Both were found by an independent review of 0.1.0 after it
was published, and both let a merchant serve a paid call for nothing. Upgrade.

### A signed token is no longer treated as a spendable one

The issuer signs more than one kind of JWT with the same Ed25519 key and the
same audience. A **quota receipt** buys calls. A **per-action billing receipt**
(`typ_aifp: "action"`) is the opposite — proof that a call was already served
and already charged. 0.1.0 verified the signature and spent whatever it got.

Presented to a 0.1.0 gate, an action receipt was **served**. It carries no
`quota`, so the batch limit fell back to 1; no `scope`, which degrades to
`"exact"` and matches its own `resource`; and no `receipt_id`, so the meter
counted it at the literal key `used:undefined` — one counter shared by every
agent that presented one. Agents are handed one of these on **every call they
pay for**, and they live 30 days, so the supply was effectively unlimited.

The gate now checks the token's _kind_ before its quota, as an allow-list: only
a receipt with no `typ_aifp`, or `typ_aifp: "quota"`, is spendable. Anything
else is `403`. A receipt with no `receipt_id`, or a single-use receipt with no
`nonce`, is refused for the same reason — the meter has exactly one key and
will not invent one.

### MemoryStore no longer deletes live counters

At `maxKeys` with nothing expired, 0.1.0 deleted the 10% of counters closest to
expiry. A counter **is** the record of how much of a prepaid batch has been
spent: delete it and metering restarts at zero, so an exhausted 200-unit batch
becomes 200 fresh units. The victims chosen were the batches nearest their end,
which is exactly the set where a reset is worth most. Keys derive from receipt
ids, so anyone able to present distinct receipts could push the map to the cap
and pick the moment their own spent batch was forgotten.

It now sweeps expired entries and, if that frees nothing, **throws**
`StoreCapacityError`. Your `onStoreError` decides what happens next (default
`"closed"` → 503) and the event is visible in your logs instead of in your
revenue. This restores the store contract this package has always documented:
_a backend failure must reject; never resolve with a guessed number._

**Who is affected:** only processes that actually reach `maxKeys` (default
100,000 concurrently live counters). If you set a low `maxKeys`, raise it, or
move to `redisStore` — which was always the right answer for more than one
process.

**Note for adapter authors:** a test in 0.1.0 asserted the old eviction
behaviour — the bug written down as the specification. If you copied it, it now
fails, and that failure is correct.

## 0.1.0

Initial release. Merchant-side x402 paywall: 402 challenge, local EdDSA receipt
verification against our JWKS, quota metering by weight, pluggable store,
Express middleware, and the management/registry clients.
