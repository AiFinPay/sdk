## 0.11.4 — the package names AiFinPay

- The author is AiFinPay instead of CoinSecurities (SECCO). No code change since 0.11.3, which was not published.

## 0.11.3 — custom billing weights

- Port of `@aifinpay/gate` 0.17.3. Custom weights determine the discovery price and the billing units in the 402 quote instructions.
- `Gate` raises `ValueError` when `weight` is not an integer from 1 to
  2,000,000, or when the minimum batch of the mount or of a paid `Route`, with
  `min_batch_units`, is outside the billing units the quote endpoint accepts. A
  zero, negative or non-integer `weight` used to fall back silently to the
  tier's weight. `Route` also refuses a weight above 2,000,000.
- The exported `build_challenge` raises `ValueError` on a `min_requests` that is
  not an integer, below 1 or over the cap (10,000,000 requests at a tier
  weight, 100,000,000 billing units at a custom one), on a non-integer or
  non-positive `min_batch_units`, on a non-integer `weight`, and on a
  `unit_price` that disagrees with a custom weight. It used to return a 402
  body with those values.

## 0.11.2 — the 402 asks for `quote_authorization`

- Port of `@aifinpay/gate` 0.17.1: `how_to_pay` includes `quote_authorization`
  and settles by the quote's `settlement_call`, byte for byte as the Node gate.

## 0.11.1 — a request the edge counted is not counted again

- Port of `@aifinpay/gate` 0.14.1: a request carrying `AIFP-Edge-Counted: 1` is
  left out of the traffic summary, and only out of it; pricing, admission,
  metering, events and the answer are unchanged. Only one value of exactly `1`
  counts. The ASGI adapter now reads this field, sent more than once, as
  repeated rather than taking its first value.

## 0.11.0 — receipt use, gate identity and traffic summaries

- Port of `@aifinpay/gate` 0.14.0: `GateReporter` also sends receipt use. After
  every paid `serve` it holds the receipt id (never the token) and the units
  left, the lowest per receipt, and posts them in batches of at most 100,
  ordered by id, to `POST /v1/merchants/:id/receipt-use` with the merchant
  secret, from its own worker thread on the event schedule. A 404, another 4xx
  or a redirect drops what is held and the next spend tries again; a network
  error, timeout, 408, 429 or 5xx keeps it for up to 5 attempts. Gate events
  are unchanged and no outcome reaches a request. The paid `serve` event
  carries `remaining`; `reporter.stats["uses"]` reports the counts. Bodies byte
  for byte as Node (`conformance/vectors/receipt-use-v1.json`).
- Port of the 0.14.0 gate identity: every request with the merchant secret
  (gate events, receipt use, reporting v2, traffic) carries
  `User-Agent: aifinpay-gate-py/<version>` and `AIFP-Gate: pkg=py; …`, with
  `platform` `asgi`, `wsgi` or `python` for a bare `Gate`, and `charge`
  `agents`, `unproven`, `everyone` or `custom`.
- Five-minute traffic summaries to `POST /v1/merchants/:id/gate-traffic`
  whenever a reporter is wired to the gate, the same bytes as Node: every
  decision counted by class and outcome, readers and paths outside every route
  included, assets served free left out; country from `country_header`
  (default `cf-ipcountry`, `None` for none), network only from
  `network_header` and never for readers. Sent by its own daemon thread with
  its own held windows and pause (404: 6 h, other refusals: 24 h); events and
  receipt use never share its state. `traffic=False` turns it off;
  `reporter.flush_traffic()` and `reporter.stats["traffic"]` are new.

## 0.10.0 — the 402 says what the page is

- Port of `@aifinpay/gate` 0.13.0: `Gate(..., about=fn)`, where `fn(req)` returns a
  dict with `title` and/or `description`, or `None`. The 402 carries
  `about` right after `resource`, as plain text capped at 200 and 300 code
  points, byte for byte as Node (`conformance/vectors/about-v1.json`).
  Information only; a function that raises or returns another shape leaves the
  402 unchanged, and without it the 402 does not change. Exports `page_about`,
  `plain_text`, `ABOUT_TITLE_MAX`, `ABOUT_DESCRIPTION_MAX`. Parity fixture
  regenerated for the new reference version.
- README: the three modes of "who reads for free" named "AI agents only",
  "Strict" and "Everyone pays".

## 0.9.0 — unproven pays

- Port of `@aifinpay/gate` 0.12.0: `unproven_pays(reader_proof, verify_search_bot=None, free_bots=...)`,
  `ReaderProof(key, ttl_seconds)` and `verify_search_bot(user_agent, ip, resolver=None, now=None, timeout=1.0)`
  with `SEARCH_BOT_TABLE` and `SystemResolver`. The ASGI and WSGI adapters set `req.ip`
  from `scope["client"]` / `REMOTE_ADDR`; `SimpleRequest` takes `ip=`. Nothing else
  reads it. Reader-proof vectors shared with Node in `conformance/vectors/reader-proof-v1.json`.

## 0.8.1 — a gate that does not know its network refuses a testnet receipt

- Port of `@aifinpay/gate` 0.11.1, on ASGI and WSGI alike: with no `network_mode` (or a callable returning `None`) a receipt paid on a test network is refused with 403 instead of opening the site; a live or unmarked receipt is served as before. A test site says so with `network_mode="test"`. Parity fixture regenerated.

## 0.8.0 — the content licence travels with the content

- The 402 no longer carries `protocol_fee_bps`, and `PROTOCOL_FEE_BPS` /
  `MERCHANT_SHARE_BPS` are gone from `pricing`. The fee is set per merchant and
  stated by the quote.
- Port of the `@aifinpay/gate` licence headers: a receipt with a `lic` claim unlocks content with `AIFP-License` and `Link: rel="license"`, and `aifp["license"]`. Never on a refusal.

## 0.7.1 — what an independent review of 0.7.0 found

0.7.0 was never published.

- **Both adapters read a decoded path as if it were raw.** `/x%3F/../paid/a` reached the gate as `/x?/../paid/a` and was read as `/x`, so an app that resolves it served the paid page free. A `?` or `#` in a decoded path is now part of the path. Serious on any app that serves files; publish nothing before this.
- WSGI reads `PATH_INFO` as the bytes it holds and ASGI reads `raw_path` for a path outside ASCII, so a route with such a character is the page it names on both adapters.
- Port of `@aifinpay/gate` 0.10.1, including a path that reads the same when read twice: routes and a receipt's resource are read the way a path is read, an unregistered path is quoted as asked, a paid response drops a CDN's own cache headers, a prefix receipt for `/x/*` covers the section.
- A mount with no resource observes nothing for reporting v2: it would name the raw path, which is private.

## 0.7.0 — a path as an origin reads it, payer binding on, network mode, shadow spends nothing

- Port of `@aifinpay/gate` 0.10.0, which lists what answers differently and the way back from each. Options: `case_sensitive`, `network_mode`, `require_agent_match` on by default. `inspect_path` exported. Parity fixture regenerated, with the path table added.
- A route list no longer trusts the app's routing: `/PAID/a` and `/;x/paid/a` are `/paid/a`, on an app that resolves them or not.

## 0.6.1 — differences the conformance vectors found

- Port of `@aifinpay/gate` 0.9.1: a 402, 403 or 503, a paid response and a
  shadow would-be refusal carry `Cache-Control: private, no-store, max-age=0`,
  and a handler's own `Cache-Control` does not make a paid response storable.
  Exported as `NO_STORE`. Parity fixture regenerated.
- `AifpGateWSGI` sends no body on a HEAD refusal. A server that writes what it
  is given (waitress) otherwise broke the connection.
- A prefix receipt covers the section page: `/paid/` opens `/paid`, which is
  what the SDKs buy for a `/paid/*` 402.
- A route with `paywall=False` reports an exempt serve, not a plain one: the
  ingest counted it as a paid admission, and a reader on it was reported.
- A mount with neither `resource` nor `routes` marks its events `unregistered`,
  and the reporter drops them: the raw path is private.

## 0.6.0 — $0.02 minimum batch

- Port of `@aifinpay/gate` 0.9.0: `min_requests` 40 / 10 / 4 (was
  200 / 50 / 20), `Gate(min_batch_units=...)`, `min_requests_for_tier(tier,
  min_batch_units)` and `MIN_BATCH_UNITS`. Parity fixture regenerated.

## 0.5.0 — unreleased

- Port of `@aifinpay/gate` 0.8.0: `AifpGateMiddleware` and `AifpGateWSGI` add
  the discovery `Link` header (`</llms.txt>` as `rel="alternate"`,
  `</.well-known/x402.json>` as `rel="describedby"`) to every HTML response
  that passes through them, so an agent that opened a page finds the payment
  instructions. JSON, including the gate's own 402 / 403 / 503, never carries
  it; a page's own `Link` is kept. On by default; `discovery_link=False`
  switches it off, `discovery_link={"llms_txt": ..., "x402": ...}` moves
  either target (or drops it with `False`). No decision, status, event or
  metered unit changes.
- `discovery_link_header`, `is_html_content_type` and `LLMS_TXT_PATH`
  exported; the parity fixture records both helpers and `test_discovery_link.py`
  replays them.

## 0.4.0 — unreleased

- Port of `@aifinpay/gate` 0.7.0: `Gate(operator_policy=...)` — the merchant's
  allow / charge / block per operator, as saved on the dashboard, applied after
  classification and before `should_charge`. `allow` serves free (`mode
  "exempt"`, a `serve` event with `exempt: True`), `block` answers 403
  `AIFP-403` (a `403` event), `charge` is the gate's own decision; the event
  `detail` names the rule in enforce and shadow alike. A `verified_only` rule
  applies only once the receipt verified. Pass the dict from
  `GET /v1/merchants/:id` (`normalize_operator_policy` reduces it to what this
  gate can apply) or a callable returning the current one. `decide_operator`,
  `normalize_operator_policy`, `OPERATOR_ACTIONS`, `OPERATOR_DEFAULT` exported.
  No policy, or one without rules, changes nothing.
- The parity fixture records operator-policy scenarios; `test_parity.py`
  replays them.

## 0.3.0 — unreleased

- Port of `@aifinpay/gate` 0.6.0: `Gate(mode="shadow" | "enforce")`. Shadow
  makes the same decision and emits the same event as enforce, then serves
  the request — `AIFP-Mode: shadow` on every response, `AIFP-Shadow-Status`
  and `aifp["shadow"]` on a would-be refusal; nothing metered for it.
  Omitting `mode` is enforce; an unknown value raises. `HEADER_MODE` and
  `HEADER_SHADOW_STATUS` exported.
- The parity fixture now records the events of every Node scenario alongside
  the responses, and adds shadow scenarios; `test_parity.py` replays both.

## 0.2.0 — unreleased

- Port of `@aifinpay/gate` 0.5.0: every event carries `operator`, `ua_class`
  and `verified` from the shared marker table (`AI_AGENT_UA_TABLE`,
  `GATE_OPERATORS`, `UA_CLASSES`, `classify_agent`); `verified` only after the
  receipt verified. The parity fixture now holds the table and the
  classification of every recorded request equal to Node's.
- `GateReporter` sends the fields, forwards agent-class exempt serves as
  `exempt: true`, and falls back to the legacy shape on a 400 for the new one.

## 0.1.4 — documentation refresh

- Remove versioned release snapshots from the README and reporting guide;
  clarify that source test fixtures do not establish live integration.

## 0.1.3 — unreleased

- Add explicit reporting-v2 producer, bounded flow mint/event/health transport,
  stable retries and consented observational context. V1 remains unchanged.
- Observe ASGI/WSGI streaming completion, aborts and terminal statuses once;
  admission and emitted402 remain distinct from successful resource delivery.

## 0.1.2 — unreleased

- Add explicit opt-in merchant request reporting through the existing gate event
  callback. UUID-stable bounded batches/retries, HTTPS-only/no redirects, sanitized
  drop/outage status and best-effort flush/shutdown; no payment/quota changes.
- Report only registered canonical 402/gate-admission events, excluding exempt
  humans and sensitive request fields. Document observation coverage and lifecycle.

## 0.1.1 — unreleased

Fixes for bugs found by the coverage pass (AiFinPay/sdk#96); P1, P5, P6 and
P7 also ship in `@aifinpay/gate` 0.3.5.

- P1: the quota counter and single-use nonce now live until
  `exp + clock_tolerance_s`, as long as the verifier accepts the receipt. They
  used to expire at `exp`, so a spent batch refilled for 30 seconds.
- P2: a receipt whose header nests thousands of JSON arrays is refused with
  403. It used to raise `RecursionError` out of `Gate.decide`, which an
  adapter with `on_store_error="open"` treated as an outage and served free.
- P9: a truncated or malformed JWKS response (`http.client.HTTPException`)
  fails closed with 503 instead of escaping `decide()`.
- P3: `Route(methods="POST")` gates `POST`. A bare string used to be iterated
  into `{"P", "O", "S", "T"}`, so the route matched nothing and was free.
- P5: `Gate(tier=...)` refuses an unknown tier, as `Route` does.
- P6: a call refused for not fitting takes its increment back, so the units
  that remain stay spendable.
- P7: a store failure after the nonce check no longer burns a single-use
  receipt when the gate fails closed.

## 0.1.0 — unreleased

- First release: `Gate` (framework-agnostic decision), `AifpGateMiddleware`
  (ASGI: FastAPI, Starlette) and `AifpGateWSGI` (Flask, Django), path routes
  with trailing `/*` wildcards and per-route tier/weight/methods,
  `MemoryStore` and `RedisStore`, `known_ai_agent`, `/.well-known/x402.json`.
- Parity with `@aifinpay/gate` 0.3.4: 29 recorded scenarios, the 402 body,
  discovery document, scope table and constants replay identically.
- Verified against real receipts on a Polygon fork: an agent's USDC purchase,
  metering 199 → 198 on the same receipt, a forged receipt refused.
