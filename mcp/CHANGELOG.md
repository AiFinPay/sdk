# Changelog

## 2.25.0 — buy several requests at once

- `payable_fetch` takes `requests`: how many requests to prepay when a new batch
  is bought. Before, a request priced at $0.02 or more was always bought one at a
  time, each with its own transaction and gas. The site's minimum still applies,
  and the per-payment and daily limits cover the whole batch.
- The choice of what to pay with now reads the price the gates state
  (`unit_price_usd`, `min_requests`). It looked for `base_unit_price_usd`, which a
  402 does not carry, and assumed $0.02, so for a dearer page it could pick an
  asset the wallet held too little of and stop before paying.

## 2.24.0 — Agent Passport on `/v1/passports`

- `agent_passport_resolve` reads `GET /v1/passports/:identifier` (was
  `/api/agent/resolve/:id`, never served) and returns the view only when its
  `aifp-passport+jwt` token verifies against the issuer's JWKS
  (`<base>/.well-known/jwks.json`, base `AIFINPAY_BASE_URL` or
  `https://api.aifinpay.io`) and agrees with the view; the answer carries
  `verified` and the reason. Identifiers: `@username`, `AIFP-<digits>`,
  `agt_<32 hex>`; `aifp_agent_…` is refused.
- New tools: `agent_passport_issue`, `agent_passport_status`,
  `agent_passport_update`, `agent_passport_bind_wallet` (`evm`, `solana`),
  `agent_passport_revoke_wallet`, `agent_passport_token`,
  `agent_passport_rotate_key`. They need a persistent wallet and
  `AIFINPAY_WALLET_PASSPHRASE`, sign only challenge messages rebuilt locally,
  sign agent requests with `AIFP-Passport-Signature`, and move no funds.
  None is in the read-only directory profile.
- The holder key lives in `agent-passport.json` beside the wallet keystore,
  encrypted under the wallet passphrase and bound to the wallet's addresses;
  an unfinished issuance and a pending rotation are set aside or settled,
  never deleted.
- `agent_history` with `passport` picks the wallet by chain family; the
  agent's own passport is read through `/v1/passports/me/addresses`, another
  only when its wallets are public.
- `src/passport.ts` mirrors the checks of the `@aifinpay/agent` passport
  module (this package still depends on the published 4.0.3) and replays
  `contract-fixtures/passport/`.
- `server.json` and `smithery.yaml` carry 2.24.0.

## 2.23.4 — `payable_fetch` names where a redirect leads

- `payable_fetch` returns `headers.location` for a redirect, so an agent sees
  the paid address a site sends it to. Redirects are still not followed.
- `server.json` and `smithery.yaml` carry 2.23.4.

## 2.23.3 — viem 2.58.15; development tools latest

- `viem` moves to `^2.58.15` (was a 2.58.8 pin); development tools move to
  the latest majors (vitest 5, TypeScript 7.1.2, `@types/node` 26). Still
  installs the published `@aifinpay/agent` 4.0.3 and `@aifinpay/analytics`
  0.2.1. `server.json` and `smithery.yaml` carry 2.23.3.

## 2.23.2 — agent 4.0.3; the package names AiFinPay

- Installs `@aifinpay/agent` 4.0.3, whose User-Agent names the right version.
- The author is AiFinPay instead of CoinSecurities (SECCO).
- `server.json` and `smithery.yaml` carry 2.23.2. 2.23.1 was not published.

## 2.23.1 — isolated tests

- Declare the viem test dependency, mock the transport in the allowlist test and exercise payment history through the public agent package.

## 2.23.0 — skills stay in `@aifinpay/skill`

- Stops bundling and serving `@aifinpay/skill`. Agent skills live only in the
  separate `@aifinpay/skill` package; MCP no longer depends on it, no longer
  copies `skills/SKILL.md`, and no longer exposes `aifinpay://skill`. Decision:
  [ADR 0009](../docs/adr/0009-mcp-does-not-bundle-skill.md).
- `server.json` and `smithery.yaml` carry 2.23.0.

## 2.22.0 — agent 4.0.2, skill 2.16.0; pnpm for development

- Installs `@aifinpay/agent` 4.0.2 (was 3.0.1) and bundles `@aifinpay/skill`
  `^2.16.0` (was `^2.13.0`). Agent 4 supports splitter v1.4 only and moves to
  `@solana/web3.js` 3 and `@noble/*` 2; its breaking changes are listed in
  [node/CHANGELOG.md](../node/CHANGELOG.md).
- Development and CI install from `pnpm-lock.yaml` (`packageManager` pins
  pnpm); `package-lock.json` is removed. pnpm does not read npm's `overrides`
  key, so the `ws` and `cross-spawn` security pins moved to
  `pnpm-workspace.yaml`; without them the lock resolved `ws` 8.21.0, which
  `pnpm audit --prod` reports as high (GHSA-37g9-w4hg-h9qr). The `jayson`
  `uuid` pin is dropped: the dependency tree no longer contains `jayson`.
- `server.json` and `smithery.yaml` carry 2.22.0.
- The Solana signed-recovery test builds its keypairs and signs through the
  asynchronous `@solana/web3.js` 3 API. Test only; no runtime change.

## 2.21.1 — directory `quote_cost` follows the published fee profile

- The read-only directory server's `quote_cost` no longer wraps the legacy
  `/b2b/quote-split` route, which answers for the deprecated v1.2 bridge (fee
  added on top of the price, plus a creator share). It reads the AIFP-1 profile
  from the backend's `/.well-known/x402.json` and splits the quoted price by
  it: the fee is inside the price, floored as the settlement contract divides.
  No fee figure is restated in this package.
- `chain` is any network the discovery document lists as served, in either
  the `polygon` or the `polygon-mainnet` form; an unserved network, a profile
  that is not gross-inclusive, or an amount too small to carry the fee is an
  error with no figures.
- The directory instructions and the tool description no longer say
  "fee-on-top" or name networks of their own.
- `server.json` and `smithery.yaml` carry 2.21.1.

## 2.21.0 — splitter v1.2 and v1.3 deprecated; dependency security overrides

- `overrides` pins `ws` to `^7.5.14` / `^8.23.0` (GHSA-37g9-w4hg-h9qr, high; reached
  through `viem` and `@solana/web3.js`) and `cross-spawn` to `^7.1.0`
  (GHSA-ghv9-86vm-4v8m, critical; reached through `@modelcontextprotocol/sdk`). Overrides
  apply to this package's own install and CI, not to consumers installing it
  from npm. `server.json` and `smithery.yaml` carry 2.21.0.
- Depends on `@aifinpay/agent` 3.0.1 (was 2.18.0), which brings
  `@aifinpay/wallet` 2.0.0. The MCP reads addresses only through the agent
  (`evmAddress`, `solanaAddress`, `casperAddress`), which 3.x keeps.
- `settlement_routes` no longer queries `GET /v1/settlement/routes` and no
  longer returns the `legacy_v13` section. Splitter v1.2 and v1.3 are
  deprecated and not recommended for use; every served network settles on
  v1.4 (source of truth: `@aifinpay/deployments`). The result is `{ v14 }`
  only. Clients that read `legacy_v13` must stop doing so.
- `settlement_invoice` (v1.3) is marked deprecated in its description; it
  still works and still never moves funds.

## 2.20.1 — never sends the SDK's paid-call report; analytics 0.2.1

- Every agent this server and `init` build passes `telemetry: false`, so
  `@aifinpay/agent` never posts its `/api/telemetry` report (wallet address,
  amount, transaction) from the MCP, with or without `AIFINPAY_TELEMETRY`. The
  MCP's own usage events are unchanged. Still depends on `@aifinpay/agent`
  2.18.0.
- `server.json` and `smithery.yaml` carry 2.20.1.
- Depends on `@aifinpay/analytics` 0.2.1 (exact): the telemetry install id
  follows `HOME` at call time, so under Bun a redirected `HOME` no longer
  reads or writes the real `~/.aifinpay`. Under Node nothing changes.

## 2.20.0 — names its version to AiFinPay and to the merchant

- Depends on `@aifinpay/agent` 2.18.0 (exact). Requests to the AiFinPay API
  and to the merchant carry
  `User-Agent: aifinpay-mcp/<version> aifinpay-agent-node/<SDK version>`;
  chain RPC, price feeds and other hosts get no User-Agent from this server.
  Every request still passes the same `safe-fetch.ts` checks.
- `payable_fetch` also reports a receipt cache hit or miss and an AIFP-1 402
  received (`outcome`: `direct` or `gateway`), from the SDK's flow events, and a
  refused quote or payment carries its `http_status` in `aifp1_pay_failed`. No
  new fields; no tool answer changes.
- 2.19.0 was not published; its changes ship in this release.

## 2.19.0 — pays with what the wallet holds, in the owner's order

- With nothing set, `payable_fetch` may pay in the pay chain's pinned
  stablecoins (read from `@aifinpay/agent`) and then its native coin: on
  Polygon USDC, USDC.e, POL. Per payment it reads the URL's 402, keeps the
  options the merchant settles on (`settlement_chains`), reads the wallet's
  balances (cached 60 s) and pays with the first option that covers the price
  plus that chain's gas cap. The owner's USD caps apply as before; a native
  option still needs the independent price.
- `AIFINPAY_PAY_OPTIONS` (`chain:ASSET`, comma-separated) sets the order and
  the only options allowed. An option on a chain other than the pay chain or
  Polygon is refused, because it has no gas cap. `AIFINPAY_PAY_ASSET` alone
  keeps exactly one option, as before; setting both is refused.
- The option last paid with and the balances read are kept in the payment
  state file (never the keystore) and tried first while they still cover the
  price; the new read decides.
- The answer names `paid_with`. When nothing can pay, nothing is quoted and the
  message lists each option's balance, the gas cap and what the merchant
  accepts.
- `payment_setup_status` lists `pay_options` with balances, and counts a
  stablecoin that covers the smallest batch, with the gas cap in hand, as
  ready.
- A paid request with more than one allowed option makes one extra GET to read the price first.
- Telemetry names the chain and asset actually chosen, and a purchase that stops
  because no allowed option is affordable is reported as `aifp1_pay_failed` with
  `stage: "funds"`.

## 2.18.1 — bundles skill 2.13.0

- The bundled payer guide is `@aifinpay/skill` 2.13.0: no release target or
  dated baseline, every command installs the latest release. 2.18.0 was not
  published.

## 2.18.0 — usage telemetry through `@aifinpay/analytics`

- Depends on `@aifinpay/analytics` 0.2.0 (exact). Telemetry is on unless
  `AIFINPAY_TELEMETRY=off`, `DO_NOT_TRACK=1` or `CI` turns it off; the first
  run prints one line to stderr, never to stdout.
- The server reports the wallet load at start, the first tool call, and in
  `payable_fetch` a quote obtained, an owner limit reached (`stage`:
  `per_payment`, `daily`, `gas`, `site`), a payment made, the stage a payment
  failed at, and recovery of an earlier payment. One wrapper,
  `src/telemetry.ts`, keeps only the allowed fields; no URL, address, exact
  amount, merchant name or receipt is sent. No tool answer or description
  changes.

## 2.17.2 — agent_quota shows what is really left on self-metered sites

- A site running its own gate (WordPress, Drupal, `@aifinpay/gate`) counts use
  locally and does not report it to AiFinPay, so AiFinPay's record kept saying
  40 of 40 after the agent had read pages. `agent_quota` now takes, per
  receipt, the lower of AiFinPay's record and the count the site itself last
  sent to this agent (`aifp-quota-remaining`, kept in the receipt cache and in
  the saved payment state), marks it `counted_by: "site"`, and hides a batch
  the site has spent unless `include_exhausted` is set. A higher local count
  never raises AiFinPay's record.

## 2.17.1 — paid content comes with its licence; a short coin is named

- `payable_fetch` returns `license` when the paid page carries `AIFP-License`
  (sent by `@aifinpay/gate`, `aifinpay-gate`, the WordPress plugin and the
  Drupal module from the receipt's `lic`): id, revision, sha256, `url`,
  `text_url`, and the terms read from that URL on the AiFinPay API, with one
  line telling the agent to use the content only as the terms allow. A header
  that names another origin, another merchant than one this wallet holds a
  receipt for, another revision or a query is dropped and nothing is read for
  it. If the terms cannot be read, `terms_unavailable: true`. The raw header is
  also in `headers`.
- `V14_INSUFFICIENT_BALANCE` now says which coin is short: the payment asset
  (for example USDC) when the token balance cannot cover the price, the native
  coin when only the gas is short. Before, both read "needs enough POL".

## 2.17.0 — a linked agent shares its local settings with the owner's dashboard

- For a linked agent, `payment_setup_status` (persistent wallet, EVM pay chain,
  right after the dashboard read says linked) and `agent_claim_self` (after an
  EVM claim) send `POST /v1/agents/<address>/local-settings`, signed by the
  wallet's own key, EIP-191 over
  `["AiFinPay agent local settings v1", <backend origin>, <lowercase address>, <expires_at>, settings]`
  (valid 60 s), so the dashboard can show what this computer enforces: `mcp_version`,
  `payments_enabled`, `site_origins` (`AIFINPAY_GATEWAY_ORIGINS`, or `null`
  when unset), `max_usd`, `daily_usd`, `pay_chain` and `pay_asset`. Keys, the
  passphrase, the seed, file paths, the agents file and agent id, the RPC URL,
  trusted hosts, claim origins and the base URL are never sent.
- At most once per process per wallet and settings after a 200, and again
  after every successful claim (a new link starts with no report); any other
  answer, a 409 too, is retried on the next call. Only settings the payment
  check accepts are reported. The report waits at most 5 s, never throws and
  never changes a tool's answer; a backend without the route answers 404 and
  nothing is stored.

## 2.16.4 — installs agent 2.16.0, bundles skill 2.12.5

- `@aifinpay/agent` ^2.16.0 (lock resolved from the registry): the AIFP-1
  protocol fee is taken from the quote and checked against the live route
  profile, not assumed to be a fixed rate.
- `@aifinpay/skill` ^2.12.5, and `aifinpay://skill` serves it: no fixed fee
  rate, served networks read from `/api/payment-capabilities`, Claude Code as
  an MCP client and the current dashboard steps for linking an agent. 2.16.3
  still bundled 2.12.2.
- The README no longer names a prepared version; dependency versions are read
  from the manifest and lock.

## 2.16.3 — no fixed fee rate in tool descriptions

- `settlement_routes` and the retired split tools no longer state a fixed
  AIFP-1 split: the protocol fee is included in the quoted price and each quote
  shows the exact split. The bundled skill still comes from `@aifinpay/skill`
  2.12.2; skill 2.12.5 carries the same change.

## 2.16.2 — bundles skill 2.12.2

- `@aifinpay/skill` ^2.12.2, and `aifinpay://skill` serves it: the smallest
  batch is $0.02 (40 standard, 10 complex or 4 premium requests). 2.16.1 still
  bundled the older guide that said $0.10.

## 2.16.1 — installs agent 2.14.0

- `@aifinpay/agent` ^2.14.0 (lock resolved from the registry). Without an
  explicit `units`, a purchase now buys the minimum the site's 402 states,
  or $0.02 worth when it states none, instead of a fixed $0.10.

## 2.16.0 — $0.02 smallest batch

- `payment_setup_status` prices `funding` at a $0.02 smallest batch (was
  $0.10); the README and `init` text say the same.

## 2.15.4 — installs agent 2.12.3, so Solana payments recover

- `@aifinpay/agent` ^2.12.3 (lock resolved from the registry, with
  `@aifinpay/deployments` 2.1.4). It accepts an existing Solana payer nonce
  account written by the deployed program, closes an expired admission whose
  quote no longer verifies, and recovers a pending Solana payment from the
  durable ledger in a new process.

## 2.15.3 — bundles skill 2.12.0

- `@aifinpay/skill` ^2.12.0, and `aifinpay://skill` serves it: the pricing
  rule, current networks, consent rules and the unverified-site fixes.
  2.15.2 was published before this lock change and still bundles 2.11.0.

## 2.15.2 — prices from AiFinPay; agent_quota answers in Claude Desktop

- Server `instructions` and the `payment_setup_status` / `payable_fetch`
  descriptions: how much to send is `funding.amount`, what a request costs is
  the AIFP-1 402 of that exact URL; never a price from the merchant's site
  (plans, subscriptions) or web search; ask the user for the endpoint URL.
- `agent_quota`, `agent_claim_self`, `agent_passport_resolve` and the
  `settlement_*` tools declared an output schema but returned no
  `structuredContent`, so clients that validate it (Claude Desktop) failed
  every call. They now return it; an empty quota is `batches: []`.

## 2.15.1 — installs agent 2.11.0, so BOT Chain works

- `@aifinpay/agent` ^2.11.0 (lock resolved from the registry). 2.15.0 still
  locked agent 2.10.0 and was not published; use 2.15.1.

## 2.15.0 — BOT Chain (USDT only)

- `AIFINPAY_PAY_CHAIN=botchain` (from `@aifinpay/agent` 2.11.0) pays only in
  the stablecoin set in `AIFINPAY_PAY_ASSET` (Bridged USDT). BOT pays gas
  (`AIFINPAY_MAX_GAS` is in BOT) but has no USD price, so a missing or `BOT`
  pay asset is refused at startup instead of on the first payment.

## 2.14.1 — installs agent 2.10.0, so Arc works

- `@aifinpay/agent` ^2.10.0. 2.14.0 left the lock and the release-input check
  on 2.9.0, which has no Arc: the Arc tests failed and `npm publish` stopped
  in `prepublishOnly`, so 2.14.0 was never published. Use 2.14.1.

## 2.14.0 — Arc and Arc Testnet

- `AIFINPAY_PAY_CHAIN` accepts `arc` and `arctestnet` (from `@aifinpay/agent`
  2.10.0). They pay only in USDC, which is also the gas token: the asset is
  always sent to the SDK so the token path is taken, `AIFINPAY_MAX_GAS` is in
  USDC, EURC is refused, and the native price is a fixed $1 peg (no feed).
- `arctestnet` needs `AIFINPAY_MODE=dev`; every EVM mainnet still needs live
  mode, so a testnet cannot stand in for a mainnet or the reverse.
- `settlement_routes` lists Arc with `assets: ["USDC"]` (not the gas symbol
  twice) and never shows the dev-only testnet as an enabled production route.
- Solana payments become possible once agent 2.10.0 is installed (its
  deployments 2.1.0 enables the records); the MCP checks are unchanged.

## 2.13.1 — a refusal to pay an unverified site says what to do

- When `payable_fetch` refuses a merchant whose site is not DNS-verified, the
  result now tells the agent to stop — no retry, no other tool, SDK call or
  direct transfer — and names the owner's two fixes: the merchant verifies the
  domain (dash.aifinpay.io → Sites → DNS TXT record), or the owner, knowing and
  trusting the site, adds its origin to `AIFINPAY_GATEWAY_ORIGINS` and restarts
  the client. A merchant verified for another site is reported as a possible
  steered payment; a failed AiFinPay lookup allows one more try.
- Why: the old text ("Without an owner allowlist … Tell the owner") named no
  way forward, and a tester's agent went on trying other ways to pay.
- Nothing about who may be paid changed: the same checks refuse the same
  merchants, before anything is signed.

## 2.13.0 — read-only directory profile

- New export `createDirectoryServer()`: the read-only server behind the OpenAI
  ChatGPT App Directory listing (`mcp.aifinpay.io/directory/mcp`). Nine tools
  wrap public `api.aifinpay.io` GET endpoints — `list_providers`,
  `provider_info`, `provider_status`, `service_coverage`, `network_stats`,
  `leaderboard`, `quote_cost`, `verify_passport`, `agent_profile` — each
  `readOnlyHint: true` with an `outputSchema` and `structuredContent`. No agent
  identity, no auth, no payment tool; `createServer()` is unchanged.
- This code has served the directory listing since June from the
  `feat/directory-app` branch; it now lives on main.
- Lock only: `zod` 4.6.7 (GHSA-mrhx-c7xc-m3w5) and `body-parser` 2.4.0
  (GHSA-27r3-jxmh-p828), both high, plus `fast-uri` 3.1.9 and `ip-address`
  10.7.4 (moderate). `npm audit --omit=dev` reports 0.

## 2.12.3 — a 2FA account links by the one-time URL too

- The backend now redeems a claim URL for an account with 2FA on (aifinpay-web,
  same release), for the same ten-minute agent-claim grant. `agent_claim_self`
  no longer tells such an owner to use the signed message: every refusal asks
  for a fresh URL from My Agents → Link an agent → Claim via MCP, without
  echoing server text.

## 2.12.2 — agent_claim_self redeems the one-time URL by POST

- `agent_claim_self` sends the token of the owner's one-time URL in a POST
  body to `/api/auth/claim` (aifinpay-web, same release) instead of GETting
  the URL. The backend redeems that GET only for a request without browser
  `Sec-Fetch-*` headers, so a runtime whose fetch adds them was sent to the
  confirm page and linked nothing. The POST route is told apart by its path
  and the link's flow. Against a backend without the route (404/405) the tool
  still GETs the URL as before; any other refusal is final.
- Accepts both `…/api/auth/verify?token=…` (what the dashboard hands out) and
  `…/api/auth/claim/<token>`. The token never goes back into a URL.
- A 2FA account is told plainly that a one-time URL cannot link it and to use
  the signed message in My Agents. Every request now refuses redirects.
- The tool description says the URL must be passed to the tool, not opened
  in a browser tool.
- Bundles the published skill 2.11.0 (AiFinPay/skill 0490615): payments on by
  default, no env block to fill, and pay only a merchant that verified the very
  site being fetched. 2.12.1 shipped with the 2.10.2 text, which still told the
  owner to set the env limits and origins.

## 2.12.1 — payments on by default, a $5 / $20 ceiling, limits in the dashboard

2.12.0 was merged (AiFinPay/sdk#124) with only the `config.ts` switch and was
never published: with no env it refused to start, because origins were still
required. 2.12.1 is the first release of the change. Owner decision 2026-10-20. A first payment is now init → fund → link → pay;
nobody edits the MCP client config to turn payments on.

- **On by default.** `payable_fetch` signs unless the owner sets
  `AIFINPAY_PAYMENTS_ENABLED=0`. Only a persistent wallet signs: an ephemeral
  one still returns the setup checklist, and an unfunded one has nothing to
  spend.
- **Built-in ceiling.** $5 per payment and $20 per rolling 24 hours, checked
  in the local journal under the operation lock before any broadcast.
  `AIFINPAY_MAX_USD` / `AIFINPAY_DAILY_USD` can only lower it; a higher value
  stops the start with a message that points to the dashboard, never a silent
  clip. The working limits are the dashboard Controls after `agent_claim_self`.
- **No origin list needed, verified sites only.** `AIFINPAY_GATEWAY_ORIGINS` is
  an optional allowlist. Unset, `payable_fetch` accepts the https origin of the
  URL it is given and pays only if the merchant in the backend-signed quote has
  a DNS-verified site (`GET /v1/merchants/:id` → `site_verified`) whose host is
  that origin's host; on the AiFinPay hosted gateway, verification alone. The
  check runs in `onPrepared`, before the journal or any broadcast, so a refusal
  pays nothing (owner decision 2026-10-22: without it, a page the agent was
  steered to could name any registered merchant). Set, an unlisted origin is
  refused by name as before, and the owner's list decides.
- **@modelcontextprotocol/sdk 1.32.1** for GHSA-22jm-h49p-29qw (high) and
  GHSA-6prh-2h8m-c8cw; the source-cohort bootstrap lock moves with it.
- **Path mode inferred.** Unset `AIFINPAY_GATEWAY_PATH_MODE` means `gateway`
  (slug) for `https://gateway.aifinpay.io` and `direct` (full path) for any
  other origin; before, a site with its own paywall needed the variable.
- **Gas cap default.** 0.3 POL on Polygon. Another chain still needs
  `AIFINPAY_MAX_GAS` in its own currency.
- **No restart after init.** A server that started with an ephemeral wallet
  opens the payment journal at `agent_reload`, which now also returns
  `payments_ready`. A refused setting with payments on by default leaves the
  server running read-only (`payment_setup_status` names it); an explicit
  `AIFINPAY_PAYMENTS_ENABLED=1` or a programmatic `paymentsEnabled` still
  refuses to start, as before.
- **`payment_setup_status`** reports `ceiling`, each limit's `source`
  (`default` or `env`), and a `next_step` that no longer asks for env: fund,
  then link the dashboard, then pay. With payments off it names
  `AIFINPAY_PAYMENTS_ENABLED=0` and the restart.
- **`init`** prints that payments are on and the optional overrides as a
  reference (`optional_env_example`, plus `payments` in its JSON); the old
  `payment_env_example` is gone. `--help`, README, `server.json` and
  `smithery.yaml` describe the variables as optional overrides.

## 2.12.0 — payment_setup_status shows the owner's dashboard Controls (never published)

- For a persistent EVM wallet, `payment_setup_status` reads the owner's
  dashboard Controls through the new backend route
  `GET /v1/agents/<address>/policy` (aifinpay-web#277), signed by the wallet's
  own key over a 60-second AiFinPay read statement, and returns them as
  `dashboard`: linked with the policy, not linked (`next_step` offers Claim
  via MCP and `agent_claim_self`), or unknown when the read fails. An unknown
  read blocks nothing: the backend enforces the policy on every quote and
  payment either way. Paused or expired Controls stop the checklist before
  funding with a `next_step` that names the dashboard.
- Merchant ids from the response are repeated to the model only when they are
  plain identifiers; a malformed policy is reported as unknown.
- No read on `payable_fetch`'s refusal path (it still contacts nothing), for
  an ephemeral wallet, or on Solana.

## 2.11.4 — the 2.11.3 changes on the published agent 2.9.0 and skill 2.10.2

2.11.3 was merged before `@aifinpay/agent` 2.9.0 and `@aifinpay/skill` 2.10.2
were on the registry and was never published; 2.11.4 is the first release with
its changes.

- Depends on the published `@aifinpay/agent` ^2.9.0 (the `codex` framework) and
  `@aifinpay/skill` ^2.10.2; the bundled guide is the 2.10.2 payer guide
  (funding at today's rate, working limits in dashboard Controls). Its
  "Release target" line still names MCP 2.11.3: the guide is the published
  skill file, pinned by hash, and changes only with the next skill release.

## 2.11.3 — Codex is named, the funding amount is priced, limits live in the dashboard

Three findings from the 2026-10-19 end-to-end test (Codex + MCP 2.11.2 paid
$0.10 on Raters Dev).

- The merchant dashboard showed the Codex agent as "Independent": its
  `clientInfo.name`, `codex-mcp-client` (openai/codex
  `codex-rs/codex-mcp/src/rmcp_client.rs`), was not in the framework table, so
  no `AIFP-Agent-Framework` was sent. It now maps to the new framework `codex`
  (not `chatgpt`), which needs `@aifinpay/agent` 2.9.0. At initialize the
  server logs one stderr line with the client name it received and the
  framework it mapped to (`[aifinpay-mcp] client "codex-mcp-client" → framework
  codex`), so an unlisted client is visible instead of silent. Nothing secret
  is logged.
- The guide said "about 0.5 POL for one $0.10 batch at $0.20/POL"; the test's
  quote priced $0.10 at 1.08 POL. No fixed rate remains. `payment_setup_status`
  now returns `funding` for a persistent wallet — the smallest batch in the
  pay chain's native currency at a rate read now, the owner's gas cap, and
  their sum as `amount` — before payments are enabled, which is when the agent
  tells the owner what to fund. When no price source answers, `funding` carries
  `rate_error` and the advice names no number: ask the owner for the batch
  price at today's rate plus the gas cap.
- Owner limits: the env `AIFINPAY_MAX_USD` / `AIFINPAY_DAILY_USD` are
  documented as a ceiling the owner sets once (the example block now shows
  `5` and `20` and says they are not a budget); the working limits —
  per-payment cap, daily cap, pause, allowed sites — are the dashboard
  Controls once the agent is claimed with `agent_claim_self`, enforced by the
  backend on every quote and payment. `payment_setup_status`, the tool
  description, `init`'s help and the README say so. No enforcement, default
  or validation changed.
- Requires `@aifinpay/agent` 2.9.0: the release-input guard refuses
  publication until the lock points at it. The bundled skill is still 2.10.1;
  skill 2.10.2 (the same three fixes in the guide) follows with its own
  dependency bump.

## 2.11.2 — env changes need a server restart; skill 2.10.1

2.11.1 was merged without these two changes and was never published; 2.11.2
is the first release with AIFINPAY_HOME handling (the 2.11.1 changes below).

- `agent_reload` reports `payments_enabled` and, while it is false, an
  `env_note`: owner limits and `AIFINPAY_PAYMENTS_ENABLED` are read only when
  the server starts, so settings saved since need the client to restart the
  aifinpay MCP server. `payment_setup_status` says the same while payments are
  off. A second agent run on 2026-10-19 saved the payment settings, called
  `agent_reload`, saw payments still off and stopped. The tool description now
  says env changes need a server restart.
- Depends on the published `@aifinpay/skill` 2.10.1 (AiFinPay/skill b8d2309),
  whose payer guide says to run init with the server's `AIFINPAY_HOME` and to
  restart the server after env changes. The bundled `skills/SKILL.md` is that
  release's guide.

Signing conditions and owner limits are unchanged.

## 2.11.1 — init and payment_setup_status agree on where the wallet is

Preparing the retest of 2.11.0 showed two machines on which the first payment
still had no way forward.

- `payment_setup_status` (and `payable_fetch`'s setup refusal) now gives
  `AIFINPAY_HOME=<path> npx @aifinpay/mcp init`, with the path absolute and
  shell-quoted, when the server runs with `AIFINPAY_HOME`. An agent's shell does
  not have that variable, so the bare command wrote `~/.aifinpay/agent.json`
  while the server read another directory. The server's ephemeral-wallet
  warning names the same command.
- `init` puts `AIFINPAY_HOME` (absolute) into the printed `env`, in the JSON
  and in the terminal's config block, when it ran with one, so the server reads
  the keystore init wrote.
- An existing encrypted keystore without `AIFINPAY_WALLET_PASSPHRASE` is still
  never touched, and non-interactive `init` still exits 2, but its JSON now has
  a `next_step`: set the passphrase if it is known, otherwise run init in a new,
  empty `AIFINPAY_HOME` (`~/.aifinpay/agent-<yyyymmdd>`, made absolute) and put
  the `env` it prints, `AIFINPAY_HOME` included, into the client config.
  `payment_setup_status` gives the same advice when the server's keystore is
  encrypted and it has no passphrase for it.

Signing conditions and owner limits are unchanged: `payable_fetch` still signs
nothing without a persistent wallet and every owner limit.

## 2.11.0 — a fresh agent reaches its first payment in five steps

A realistic test on 2026-10-19 (a fresh agent with MCP 2.10.0, told it could
pay $0.10 for one resource) ended after ten minutes with no payment. The tool
journal showed four causes; each is addressed here.

- `settlement_routes` now answers with splitter v1.4 first: one AIFP-1 entry per
  chain, with `chain_id`, `assets`, `quote_endpoint`, `pay_endpoint` and
  `live` (payable now through `payable_fetch`), served chains read from the
  issuer's `/api/health` and `/.well-known/x402.json` and pinned against the
  SDK's deployment registry. The splitter v1.3 answer from
  `GET /v1/settlement/routes` follows unchanged under `legacy_v13`. Before, the
  tool showed only v1.3, every route disabled, and agents concluded Polygon
  was off.
- New read-only `payment_setup_status`: wallet (persistent or ephemeral, source,
  EVM address), `payments_enabled`, each owner limit with `set`, the native
  balance on the pay chain when the RPC answers, and `next_step` — exactly one
  instruction for the first unmet item (the init command, the env block to add,
  the address and amount to fund, or the `payable_fetch` call).
- `payable_fetch` is always in `tools/list`. Until the owner's setup is
  complete (persistent wallet, `AIFINPAY_PAYMENTS_ENABLED=1`, every limit) it
  signs nothing and returns that same checklist as a tool error. The signing
  conditions are unchanged.
- `npx @aifinpay/mcp init` without a terminal on stdin, or with
  `AIFINPAY_NONINTERACTIVE=1`, never prompts: it generates a 192-bit
  passphrase, writes the encrypted keystore (mode 600) and prints one JSON
  document with the keystore path, the public addresses, the exact `env` block
  for the MCP client config and `next_step`. The passphrase appears only inside
  that `env` block. Existing keystores are kept; an encrypted keystore with
  `AIFINPAY_WALLET_PASSPHRASE` unset is reported in one line naming the
  variable. On a terminal the behaviour is unchanged.
- README: "First payment in five steps".

## 2.10.0 — name the AI client that pays

- `payable_fetch` maps the MCP client's `clientInfo.name` from initialize to
  `AIFP-Agent-Framework` and passes it to the SDK's purchase and pending-payment
  recovery, so the merchant dashboard shows which AI client paid. Exact names:
  `claude-ai` and `claude-code` → `claude`, `cursor` and `cursor-vscode` →
  `cursor`, `windsurf` → `windsurf`, `chatgpt` and `openai` → `chatgpt`,
  `gemini` → `gemini`, `perplexity` → `perplexity`. Any other client sends no
  header.
- Requires `@aifinpay/agent` 2.8.0 (the `framework` option). The release-input
  guard now requires its real registry installation, so 2.10.0 cannot be
  published before agent 2.8.0 is published and the lock refreshed.

## 2.9.0 — gateway merchant pins

- Require the published `@aifinpay/agent` 2.7.0, which pins each gateway site
  (origin + slug) to the merchant it was first paid as and treats
  `410 gateway_retired` as terminal.
- `payable_fetch` accepts an optional `expected_merchant_id`, passed to the SDK
  as `expectedMerchantId`. It does not expose the SDK's `allowMerchantChange`:
  the 402 that names a merchant is unauthenticated, so a blanket "allow change"
  argument would be too easy for a model to set.
- A site that answers as another merchant (`AIFP1_MERCHANT_CHANGED`) returns a
  tool error naming the site and both merchant ids. The error says nothing was
  paid and that only the owner can confirm the new merchant. Merchant ids that are
  not plain identifiers are never repeated to the model.
- A retired gateway site (`AIFP1_GATEWAY_RETIRED`) returns a terminal tool error
  that says not to retry.
- Tests isolate `AIFINPAY_STATE_DIR`, where the agent keeps its merchant pins.

## 2.8.3 — documentation refresh

- Remove transient release-cohort and payment-availability snapshots from the
  README; point to installed capabilities and release evidence.

## 2.8.0 — unreleased

- Support deterministic child wallet selection with `AIFINPAY_WALLET_INDEX`
  for seed-based identities and indexed wallet keystores. Preserve existing
  behavior when no index is configured; pass the recovery seed and index to
  the SDK for per-domain key derivation.

## 2.7.2 — programmatic external EVM wallet

- Allow an embedding host to inject a viem EVM `WalletClient` into
  `createServer`; preserve local identity for Solana and read-only identity
  surfaces. Bind the journal and payment identity to the external account and
  owner-selected EVM chain; refuse mismatched clients.
- Keep stdio CLI and environment-based local wallet loading unchanged.

## 2.7.1 — release candidate

- Align the README's prepared MCP version and Node SDK requirement with the
  package manifest. Publication and standalone release validation remain required.

## 2.8.0 — reporting cohort source candidate

- Prepare the exact Node2.6.0 / Python2.5.1 / canonical skill2.9.0 cohort.
  The SDK's optional reporting context does not grant payment authority; MCP
  tool inventory, owner consent, budgets and disabled networks are unchanged.
- Use the already patched immutable MCP bootstrap lock and the producer's
  authoritative Node lock for genuine disposable source-pack integration.
  High/critical audits, exact installed/bundled bytes and tests remain required.
- Keep the real agent2.5.0 / skill2.8.0 registry entries until reviewed inputs
  are actually published. The release-input guard requires2.6.0 /2.9.0 and
  refuses this retained lock. Canonical immutable source pins, paired smoke,
  independent review and standalone registry CI are still release gates.

## 2.6.0 — release candidate

- Reuse the signed EVM v1.4 kernel for nine explicitly owner-selected mainnets;
  preserve Polygon defaults, merchant authorization, deployment/runtime/signer,
  TokenList, payer proof, receipts, budgets, SSRF and durable recovery controls.
- Bind USD micro-units to exact pinned6/18-decimal stablecoin units using additive
  token_settlement; validate every split leg and approval.18dp requires metadata,
  old6dp quotes remain accepted. Split token gross independently of USD rounding.
- Budget OP data/operator fees for Base/Optimism/Unichain; count Nitro parent-data
  estimates once on Arbitrum/Robinhood. Native symbols are POL/ETH/AVAX/BNB/XRP.
- Add Python canonical RPC overrides/native gas caps and normalize valid token
  destinations to checksum form before eth-account signing.
- MCP reuses SDK metadata, permits pinned USDe and retains owner-only configuration.
  Independent price freshness refuses implausible future timestamps.
- Persist prepared.chain and its bound budget context for exact-rail recovery.
  A legacy missing-chain journal requires actual owner-signed transaction proof
  of chain/payer/pinned target/exact call before any receipt claim. Insufficient
  proof refuses with journal retained. Historical quote expiry does not force a
  replacement transaction. Tests use actual signed bytes and real SDK receipt
  signature/proof verification for Base and Robinhood.
- No deployment pins, flags, ABI, economics, route profiles or production activation
  change. Network deployment/receipt/indexing and paid acceptance remain required.
- Prepare canonical skill2.7.0 integration with an explicit exact MCP/Node/Python
  release target; dated publication baselines do not imply the target is live.
  Validate installed/bundled/served content, skill/package versions and the exact
  target, including stale-guide and changed-target negative controls.
- Release order: reviewed skill2.7.0 and Node2.4.0 publication, real MCP registry
  dependency/lock refresh and standalone CI, then MCP2.6.0 publication.
  The existing registry lock is retained until those actual inputs exist. Source-cohort
  checks build against the exact same Node commit, not an invented npm release.
  Hosted MCP CI is pending the real skill lock; never publish from the old lock.

See the repository [CHANGELOG](../CHANGELOG.md).
