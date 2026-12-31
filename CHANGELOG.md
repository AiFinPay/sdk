# Changelog

Entries record changes and release context at the time they were written.
They are not current publication, deployment or acceptance evidence. Resolve
versions from manifests/registries, deployment metadata from
[the package registries](deployments/README.md), and execution results
from the corresponding CI or payment artifacts.

## MCP 2.25.0 — buy several requests at once

- `@aifinpay/mcp` 2.25.0 adds `requests` to `payable_fetch` and reads the price
  of a batch from the fields a 402 really carries. See
  [mcp/CHANGELOG.md](mcp/CHANGELOG.md).

## Gate 0.20.0 — no price without a store that can serve it

- `@aifinpay/gate` 0.20.0 refuses to start in enforce mode without a receipt
  journal or a shared durable store. Such a gate took agents to payment and then
  answered 503. See [gate/CHANGELOG.md](gate/CHANGELOG.md).

## Gate 0.19.1 — 0.19.0 with the refreshed dependencies

- `@aifinpay/gate` 0.19.1 joins the network cost option of 0.19.0 with `jose` 6
  from 0.18.1. No other change.

## The remaining packages name AiFinPay

- `@aifinpay/agent` 4.1.1, `aifinpay-agent` 2.16.1, `@aifinpay/analytics` 0.2.3
  and the unreleased `@aifinpay/wallet` 2.1.3 name AiFinPay as the author
  instead of CoinSecurities (SECCO). No code change.

## Node agent 4.1.0 — Agent Passport client for `/v1/passports`

- `@aifinpay/agent` 4.1.0 replaces the Agent Passport helpers for the unserved
  `/api/agent/resolve` and `/api/aifp3/*` routes with a client for
  `/v1/passports`: issuer-JWKS token verification, signed agent requests,
  rebuilt challenges, wallets bound per chain family and device records. The
  removed and added exports are listed in
  [node/CHANGELOG.md](node/CHANGELOG.md).

## MCP 2.24.0 — Agent Passport tools

- `@aifinpay/mcp` 2.24.0 adds `agent_passport_issue`, `agent_passport_status`,
  `agent_passport_update`, `agent_passport_bind_wallet`,
  `agent_passport_revoke_wallet`, `agent_passport_token` and
  `agent_passport_rotate_key`. The holder key is kept in an encrypted file
  beside the wallet keystore and needs `AIFINPAY_WALLET_PASSPHRASE`.
  `agent_passport_resolve` moves to `/v1/passports` and returns the view only
  when its passport token verifies (`verified` and the reason);
  `agent_history` takes a passport and uses its verified wallets. No new
  runtime dependency. Details in [mcp/CHANGELOG.md](mcp/CHANGELOG.md).

## Python agent 2.16.0 — Agent Passport client for `/v1/passports`

- `aifinpay-agent` 2.16.0 adds `aifinpay.passport`, the Python client for
  `/v1/passports` at parity with `@aifinpay/agent` 4.1.0, replaying the same
  contract fixture. It needs only the base dependencies, so the `legacy`
  install keeps it. Nothing is removed; the added exports are listed in
  [python/CHANGELOG.md](python/CHANGELOG.md).

## Dependency refresh — analytics 0.2.2, deployments 2.2.3, gate 0.18.1, wallet 2.1.3, agent 4.0.4, MCP 2.23.3

- Every package installs the latest dependency versions; the only source change
  is version constants. All suites pass with the same counts as before.
- `@aifinpay/agent` 4.0.4 moves `@aptos-labs/ts-sdk` to `^8.0.2` (was 7.5.0),
  `viem` to `^2.58.15` and `@noble/*` to 2.5.x. See
  [node/CHANGELOG.md](node/CHANGELOG.md).
- `@aifinpay/gate` 0.18.1 moves `jose` to `^6.3.1`; tests move to vitest 5.
  See [gate/CHANGELOG.md](gate/CHANGELOG.md).
- `@aifinpay/mcp` 2.23.3 moves `viem` to `^2.58.15`; still installs the
  published `@aifinpay/agent` 4.0.3. See [mcp/CHANGELOG.md](mcp/CHANGELOG.md).
- `@aifinpay/wallet` 2.1.3 moves `@noble/curves` to `^2.5.2` and
  `@noble/hashes` to `^2.5.1`. See [wallet/CHANGELOG.md](wallet/CHANGELOG.md).
- `@aifinpay/analytics` 0.2.2 and `@aifinpay/deployments` 2.2.3 are a
  development dependency refresh with no runtime change.

## Gate 0.19.0 — network cost for standard x402 buyers

- `standardX402.gasAmount` lets a facilitator's network cost be stated and paid
  by the buyer on top of the price.
- Clarify that the provider receives the whole price at the current 0% AIFP-2
  fee and that a future non-zero fee must use a versioned settlement profile.

## Gate 0.18.0 — standard x402 buyers

- The Node gate can also accept standard x402 v2 buyers, paid per call straight
  to the merchant's wallet with no AiFinPay fee. Opt-in; AIFP-1 is unchanged.
  See [gate/CHANGELOG.md](gate/CHANGELOG.md). The Python gate does not have it.

## Gate 0.17.4, Python Gate 0.11.4 and MCP 2.23.2 — the packages name AiFinPay

- The author and licence lines name AiFinPay instead of CoinSecurities (SECCO).
- MCP installs `@aifinpay/agent` 4.0.3. See [MCP changes](mcp/CHANGELOG.md).

## Gate 0.17.3, Python Gate 0.11.3 and MCP 2.23.1

- Both gates use billing units for custom weights. See the [Node](gate/README.md#custom-billing-weights) and [Python](python-gate/README.md) guides.
- MCP isolates its transport test and uses the public agent package for history tests. See [MCP changes](mcp/CHANGELOG.md).

## Node agent 4.0.3 — the User-Agent names the right version

- `@aifinpay/agent` 4.0.3 sets `SDK_VERSION` and the User-Agent to the package
  version; 4.0.2 sent `aifinpay-agent-node/4.0.1`. See
  [node/CHANGELOG.md](node/CHANGELOG.md).

## @aifinpay/gate 0.17.2 — hostedDetect and long signature headers

- `hostedDetect` forwards signature headers up to 8192 characters and keys its
  cache on whether `Signature-Input` declares an agent. See
  [gate/CHANGELOG.md](gate/CHANGELOG.md).

## Gate 0.17.1 / Python gate 0.11.2 — the 402 asks for `quote_authorization`

- `how_to_pay` now shows `quote_authorization` in the `/v1/quote` example and
  names settlement by the quote's `settlement_call`, word for word as the
  hosted 402. `/v1/quote` refuses a body without it (`AIFP-401-QUOTE-PAYER`),
  so a client that followed the old text could not get a price. See
  [gate/CHANGELOG.md](gate/CHANGELOG.md).

## MCP 2.23.0 — skills stay in `@aifinpay/skill`

- `@aifinpay/mcp` 2.23.0 no longer depends on, bundles, or serves
  `@aifinpay/skill` (`aifinpay://skill` removed). See
  [ADR 0009](docs/adr/0009-mcp-does-not-bundle-skill.md) and
  [mcp/CHANGELOG.md](mcp/CHANGELOG.md).

## MCP 2.22.0 — agent 4.0.2, skill 2.16.0 and pnpm

- `@aifinpay/mcp` 2.22.0 installs `@aifinpay/agent` 4.0.2 and bundles skill
  `^2.16.0`, and CI installs it with pnpm from `mcp/pnpm-lock.yaml`. The `ws`
  and `cross-spawn` security pins live in `mcp/pnpm-workspace.yaml`, which pnpm
  reads in place of npm's `overrides`. See [mcp/CHANGELOG.md](mcp/CHANGELOG.md).

## Wallet 2.1.2 — noble 2.x and pnpm

- `@aifinpay/wallet` moves to `@noble/curves` and `@noble/hashes` 2.x, as
  `@aifinpay/agent` already is, and CI installs it with pnpm from
  `wallet/pnpm-lock.yaml`. Derived addresses and keystores are unchanged. See
  [wallet/CHANGELOG.md](wallet/CHANGELOG.md).

## Node agent 4.0.1 — deployments registry is build-time only

- `@aifinpay/agent` 4.0.1 declares `@aifinpay/deployments` as a dev dependency;
  CI installs and audits `node/` with pnpm from `node/pnpm-lock.yaml`. See
  [node/CHANGELOG.md](node/CHANGELOG.md).

## Python agent 2.15.0 — Python 3.11 or later

- `aifinpay-agent` 2.15.0 requires Python 3.11 or later; 3.9 and 3.10 are
  end-of-life, and the fixed releases of its HTTP dependencies do not support
  3.9. See [python/CHANGELOG.md](python/CHANGELOG.md).

## Python agent 2.14.0 — LiFi bridge guard

- `aifinpay-agent` 2.14.0 brings the Node 4.0.0 LiFi bridge fix to Python:
  `bridge_execute` signs only transactions sent to LiFi's pinned router, with
  no unquoted native value and capped gas, and refuses when the router's code
  cannot be read; `bridge_wait_for_arrival` reports refunded and partial
  bridges as such instead of as delivered. Bridging adds Arc and drops BOT
  Chain and XRPL EVM, which LiFi does not list. See
  [python/CHANGELOG.md](python/CHANGELOG.md).

## Node agent 4.0.0 — v1.4 only

- `@aifinpay/agent` 4.0.0 removes every pre-v1.4 splitter path: the v1.3
  settlement client and route table, the v1.1/v1.2 splitter table, the
  `settlementPin` option and the v1.2 resolver fallback. Ethereum mainnet,
  `USDC_BRIDGED` and x402 Base Sepolia are removed. It moves to
  `@solana/web3.js` 3 and `@noble` 2. See [node/CHANGELOG.md](node/CHANGELOG.md).
- It also removes the agent methods that never worked (`verify`, `deposit`,
  `openSession`, `reputation`) and the deprecated `reserveSeatInvoice` and
  `payWithSplitInvoice`.
- The LiFi bridge signs only transactions sent to LiFi's pinned router, refuses
  when the router's code cannot be read, and reports refunded and partial
  bridges as such instead of as delivered.
- LiFi bridging adds Unichain, Arc and Avalanche, the registry mainnets that
  LiFi supports.
- `@aifinpay/mcp` builds against the published agent and is unchanged; its
  `agent_call` tool keeps working because `call()` is kept.

## Remote MCP catalog and directory calculator state the current model — mcp-http 2.3.1, MCP 2.21.1

- `GET /`, `GET /mcp` and the crawler answer on `@aifinpay/mcp-http` listed a
  fixed set of tool names and described "Five" or "Seven tools" settling on
  "Polygon and Solana mainnet" with a "99/1" split. The description now names
  no tool count, network, provider or fee, and `GET /` carries the tool list
  the installed `@aifinpay/mcp` registers, as `GET /mcp` already did; each
  entry is `{ name, description }` (the fixed list used `desc`).
- The directory server's `quote_cost` splits a price by the fee profile the
  backend publishes instead of the deprecated fee-on-top route: see
  `mcp/CHANGELOG.md` 2.21.1.
- `node server.js` (and `npm start`) exited at once without opening a port:
  the run-directly check compared against a property that does not exist, so
  only the tests, which import `app`, ever served a request. The check now
  compares the resolved script path, and a test starts the program the way
  the service units do, also through a symlinked directory.
- A host serving an older build keeps the old text until it is redeployed.

## CI runs the gate, deployments and mcp-http suites; agent notes corrected

- CI gains `gate`, `deployments` (Node 22/24/26) and `mcp-http` jobs. Before,
  `gate/` was only built for conformance and its unit suite never ran;
  `deployments/` and `mcp-http/` tests did not run at all. No package version
  changes.
- `gate/tests/contract-parity.test.ts` matches the hosted gate's
  `store.spendCredit(payload.sub, merchantId, w, …)` call without pinning its
  full argument list, so an added options argument no longer fails parity.
- Agent notes: root `AGENTS.md` lists `python-gate/`, `conformance/`,
  `contract-fixtures/`, `scripts/` and `docs/`; `python-gate/AGENTS.md` is new;
  `wallet/AGENTS.md` names the real source files and no longer advises exporting
  the wallet passphrase from `~/.bashrc`; `python/AGENTS.md` states the
  CHANGELOG-based version rule and reads networks from `payment_chains.py`.

## Catalog GETs report package versions — mcp-http 2.3.0

- `GET /` and `GET /mcp` (without a session) on `@aifinpay/mcp-http` return
  `version` (this transport) and `mcp_version` (the `@aifinpay/mcp` build it
  serves), read from the installed package manifests. Check a deployment with
  `curl -s https://mcp.aifinpay.io/mcp | jq '{version, mcp_version}'`.

## Dependency security overrides — MCP 2.21.0, wallet 2.1.0, gate 0.16.0

- `cross-spawn` (GHSA-ghv9-86vm-4v8m, critical) is pinned to `^7.1.0` in `mcp/`, `mcp-http/`,
  `wallet/` and `gate/`; `ws` (GHSA-37g9-w4hg-h9qr, high) to `^7.5.14` / `^8.23.0` in `mcp/`
  and `>=8.23.0` in `mcp-http/` (2.2.0, private). Verify with
  `npm audit --omit=dev --audit-level=high` in each package.
- MCP 2.21.0 and `mcp-http` 2.2.0 depend on `@aifinpay/agent` 3.0.1 and also releases the splitter v1.2/v1.3 deprecation
  (`settlement_routes` returns `{ v14 }` only).

## @aifinpay/gate 0.17.0 — authoritative receipt admission (unreleased)

- v3 self-hosted quota receipts are metered by `receiptJournal` when one is configured, otherwise by a shared durable store (`RedisStore`) as in 0.16; a process-local store still returns 503.
- Add the optional PostgreSQL journal adapter and explicitly applied migration. Atomic immutable grants, per-request usage IDs and nonce admission survive cache resets; ambiguous acknowledgements fail closed without compensating uncertain debits.
- Journal refunds bind to a granted context and usage and apply at most once. Single-use nonces remain burned. Existing entitlements require reconciliation before adopting an empty journal; database history loss and token reissue need explicit recovery.

## Agent 3.0.2 and gate 0.16.1 — signed payment metadata types

- Mirror optional `aifp.crypto-payment.v1` settlement metadata in payment responses and receipt claims. Unknown evidence stays optional; chain amounts remain exact strings.
- No runtime authorization, metering default or payment execution changes.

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

## Telemetry opt-out reaches the SDK report — agent 3.0.1, MCP 2.20.1

- `@aifinpay/agent` turns off its paid-call report to `/api/telemetry` on
  `AIFINPAY_TELEMETRY=off|0|false|no` or `DO_NOT_TRACK=1` when the `telemetry`
  option is unset, and its README names the fields it sends.
- `@aifinpay/mcp` builds every agent with `telemetry: false`, so the MCP never
  sends that report. Python has no such report and is unchanged.

## Analytics: install id follows HOME under Bun — analytics 0.2.1

- `@aifinpay/analytics` finds `~/.aifinpay/.telemetry-id` from `HOME`
  (`USERPROFILE` on Windows) at call time, as Node's `os.homedir()` does. Under
  Bun a runtime `HOME` change was ignored, so redirected processes and the MCP
  telemetry tests used the real `~/.aifinpay`.

## Agent: wallet 2.0.0 — agent 3.0.0

- Breaking: `@aifinpay/agent` moves its `@aifinpay/wallet` pin to 2.0.0, so the
  re-exported wallet API loses the flat `*Address` fields, `keys`,
  `walletFromSolanaSecret`, the derivation mode and Casper. Agent addresses
  and payments are unchanged. `@aifinpay/mcp` and `mcp-http` keep the wallet
  their published `@aifinpay/agent` resolves until they move to agent 3.

## Wallet: deprecated API, Casper and legacy-solana removed — wallet 2.0.0

- Breaking: `@aifinpay/wallet` drops the flat `*Address` fields, the `keys`
  getter, `WalletKeys`, `LEGACY_SOLANA_DERIVATION` and all Casper derivation.
  Use `w.<chain>.address`, `w.<chain>.exportPrivateKey()` and `exportSeed()`.
  The legacy-solana derivation is gone too (`--legacy-solana`, `mode`,
  `walletFromSolanaSecret`): unindexed legacy-solana and bare `mcp init`
  keystores need `@aifinpay/wallet@1`. Standard and indexed addresses and the
  keystore format are unchanged; indexed wallets remain the MCP-compatible
  path. `@aifinpay/agent` still pins wallet 1.x; its re-export changes when
  that pin moves.

## Wallet: per-chain accounts — wallet 1.8.0

- `@aifinpay/wallet` exposes one account per chain (`w.evm.address`,
  `w.evm.exportPrivateKey()`, …) plus `exportSeed()`, so signing on one chain
  no longer exports every key. The unpublished 1.7.0 `exportKeys()` is
  removed; the flat address fields and `keys` are deprecated. Addresses and
  keystores are unchanged.

## Wallet: keys behind a private field — wallet 1.7.0

- `@aifinpay/wallet` `DerivedWallet` holds its seed in a `#private` field and
  exposes keys only through `exportKeys()` (`keys` is a deprecated getter), so
  logging or serialising a wallet shows addresses only. `dispose()` zeroes the
  seed. Addresses and keystores are unchanged.

## Wallet: Tron address — wallet 1.6.0

- `@aifinpay/wallet` derives a Tron address and key from the agent seed under
  its own `aifinpay:tron:v1\0` domain and prints it in `new`/`show`. Existing
  addresses and keystores are unchanged. `@aifinpay/agent`, MCP and the Python
  SDK do not derive Tron keys.

## Self-hosted gates: AiFinPay decides who pays — gate 0.15.0

- `@aifinpay/gate` adds `hostedDetect`, a `shouldCharge` backed by AiFinPay's
  detection service (`POST /v1/merchants/:id/detect`). When the service fails
  it falls back to a local rule, `knownAiAgent` by default (a crawler that
  names itself pays, a browser reads free), and after 5 failures in a row stops
  asking for 30 s; `fallback: () => false` restores "failure is free". It caches
  answers for the time the service allows, keyed by address, User-Agent and the
  forwarded headers, sends the request method, and never sends a loopback or
  private address. The Python gate does not have it yet.

## Self-hosted gates: a request the edge counted is counted once — gate 0.14.1, Python gate 0.11.1

- With an edge gate in front of a gate package on the same site, both sent
  traffic summaries and every request was counted twice, the edge's own probes
  as visitors. `@aifinpay/gate` and `aifinpay-gate` now leave a request carrying
  `AIFP-Edge-Counted: 1` out of their summary and change nothing else about it.
  SPEC "Traffic summary", vectors `edge_counted`; the Node and Python
  conformance subjects run the new `traffic` cases.

## Self-hosted gates: receipt use, identity and traffic — gate 0.14.0, Python gate 0.11.0

- `@aifinpay/gate` and `aifinpay-gate` report how much of each receipt they
  spent to `POST /v1/merchants/:id/receipt-use` (receipt id and lowest
  remaining, batches of 100), so AiFinPay's record matches the site. Vectors in
  `conformance/vectors/receipt-use-v1.json`.
- Both name themselves on every merchant-secret request with `User-Agent` and
  `AIFP-Gate` (package, version, platform, mode, charge rule), and send
  five-minute traffic summaries to `POST /v1/merchants/:id/gate-traffic` from a
  sender with its own state: counts by class, outcome, operator, first path
  segment and, where the site's CDN names them, country and network. On
  whenever a reporter is wired to the gate; `traffic: false` turns it off. The
  Node and Python conformance subjects run the `identity` and `traffic` cases.

## MCP 2.20.0 — the MCP names its version

- `@aifinpay/mcp` depends on `@aifinpay/agent` 2.18.0 and sends
  `User-Agent: aifinpay-mcp/<version> aifinpay-agent-node/<SDK version>` to the
  AiFinPay API and the merchant; `payable_fetch` reports the SDK's receipt cache
  and 402 flow events through its existing telemetry. 2.19.0 was not published;
  its changes ship in 2.20.0.

## Agent 2.18.0 — the SDK names its version

- `@aifinpay/agent` sends `User-Agent: aifinpay-agent-node/<version>` on AIFP-1,
  history, quota and passport requests, appended to a caller's own on the merchant request,
  and adds `onFlowEvent` to the AIFP-1 fetch options. Python and MCP are not
  part of this change.

## MCP 2.19.0 — pays with what the wallet holds

- `payable_fetch` pays in the pay chain's stablecoins or its native coin,
  whichever the wallet holds, in the owner's order (`AIFINPAY_PAY_OPTIONS`);
  `AIFINPAY_PAY_ASSET` alone keeps one asset. The answer names `paid_with`, and
  `payment_setup_status` lists the options. A paid request with more than one
  allowed option makes one extra GET to read the price first.

## MCP 2.18.0 — usage telemetry

- The MCP server sends usage events through `@aifinpay/analytics` 0.2.0: wallet
  load, first tool call, and where a `payable_fetch` payment stops. On unless
  `AIFINPAY_TELEMETRY=off`, `DO_NOT_TRACK=1` or `CI`; no URLs, addresses or
  exact amounts.

## Analytics 0.2.0 — telemetry on unless turned off (unreleased)

- `@aifinpay/analytics` sends unless `AIFINPAY_TELEMETRY=off` (or `0`,
  `false`, `no`), `DO_NOT_TRACK` or `CI` turns it off; explicit `on` wins. The
  first run prints one line to stderr. No consumer emits events yet.

## MCP 2.17.2 — real remaining quota on self-metered sites

- `agent_quota` shows what the site itself counted when AiFinPay's record is
  higher, so a batch read at a WordPress, Drupal or own-gate site no longer
  reads as unused.

## MCP 2.17.1 — paid content comes with its licence

- `payable_fetch` returns the content licence the page was sold under
  (`license`: id, revision, terms, text URL) and tells the agent to follow it;
  a balance error names the coin that is short instead of always POL.

## Signed EVM quotes — agent 2.17.0, Python 2.13.0

- Both agent SDKs sign every EVM `/v1/quote` with the paying wallet
  (`quote_authorization`) and retry an uncertain answer with the same signed
  request; only an expired authorization is signed again, once. MCP is not
  part of this change.

## MCP 2.17.0 — local settings summary for the owner's dashboard

- A linked agent's MCP reports a non-secret summary of its local settings
  (version, payments on or off, `AIFINPAY_GATEWAY_ORIGINS`, the per-payment and
  daily USD limits, pay chain and asset) to
  `POST /v1/agents/<address>/local-settings`, signed by the agent's own key, so
  the dashboard can show what the agent's computer enforces. Keys, the
  passphrase, file paths and the RPC URL are never sent.

## Minimum batch $0.02 — agent 2.14.0, Python 2.11.0, gate 0.9.0, aifinpay-gate 0.6.0, MCP 2.16.0

- The agent SDKs buy the minimum batch the 402 advertises, falling back to
  $0.02 worth; the gates advertise a $0.02 minimum (`minBatchUnits` /
  `min_batch_units` to match another server minimum); MCP funding advice uses
  $0.02.

## Agent 2.12.0 — Aptos and NEAR deployment resolution

- Generate typed Aptos and NEAR deployment pins from the installed deployment
  package, preserving per-network provenance, module/ABI digests and WASM pins.
- Add explicit environment/version-bound inspection and enabled-record selection.
  Keep payment execution unsupported pending backend and verified executor support.

## Deployments 2.2.0 — Tron registry snapshots

- Package curated Tron B2BSplitter v1.4 deployment records in the shared
  registry format with immutable upstream provenance, and add `tron` /
  `tronDeployment` to the payment deployment schema.
- Ship Tron ABI artifacts as `registry/abi/tron/<Contract>/<Contract>.json`,
  matching the EVM layout, without Hardhat `.dbg.json` files.
- Preserve upstream settlement metadata without adding SDK execution support or
  changing the EVM/Solana grabber.

## Deployments 2.1.5 — NEAR ABI artifact access

- Load NEAR ABI JSON documents through `ArtifactRegistry` with lookup and
  enumeration methods.

## Deployments 2.1.4 — NEAR registry snapshots

- Package curated NEAR mainnet/testnet deployment records and council membership
  input with immutable upstream provenance and the shared deployment schema.
- Preserve upstream settlement metadata without adding SDK execution support or
  changing the EVM/Solana grabber.

## Deployments 2.1.2 — Aptos registry snapshots

- Package mainnet/testnet payment and multisig deployment records with their
  referenced ABI artifacts and multisig schema.
- Document that Aptos snapshots are curated data and are not refreshed by the
  EVM/Solana registry grabber.

## Deployments 2.1.3 — linted EVM splitter ABI

- Document the linted B2BSplitterV14 ABI as required for Arc and subsequent EVM
  chain deployments.

## Deployments 2.1.1 — Aptos and NEAR schema coverage

- Define and validate Aptos package/module deployment records and NEAR account/
  WASM deployment records, including network, source artifact and asset fields.
- Keep ecosystem-specific deployment records extensible for chain-specific
  metadata.

## Agent 2.11.1 — Solana RPC URLs without a path

- `settlementHttp` compares parsed URLs, so an RPC such as
  `https://api.devnet.solana.com` is no longer refused as a redirect.

## MCP 2.15.3 — bundles skill 2.12.0

- MCP depends on and serves skill 2.12.0; 2.15.2 was published with 2.11.0.
  The source cohort guard pins the reviewed skill commit and pack.

## MCP 2.15.2 — prices from AiFinPay; structured tool results

- MCP tells agents to take amounts to fund from `payment_setup_status` and a
  request's price from the AIFP-1 402 of the exact URL, never from the
  merchant's website or web search, and to ask for the endpoint URL.
- Tools that declare an output schema now return `structuredContent`;
  `agent_quota` no longer fails in Claude Desktop.

## Agent 2.11.0 / Python 2.9.0 / MCP 2.15.0 — BOT Chain (USDT only)

- BOT Chain (677) is payable in Node, Python and MCP through its pinned USDT
  only. BOT pays gas but has no USD price, so there is no native quote: an
  omitted asset or BOT is refused before quoting, the executor refuses
  `settleNative` there, and MCP needs `AIFINPAY_PAY_ASSET=USDT`.

## Agent 2.10.1 / Python 2.8.1 / MCP 2.14.2 — dev merged into main

- Documentation-only patches: the `dev` documentation cleanup reached the
  package READMEs. No code change in these packages.

## MCP 2.14.1 — installs agent 2.10.0, so Arc works

- MCP 2.14.0 pinned `@aifinpay/agent` 2.9.0 (no Arc) and could not pass
  `prepublishOnly`; 2.14.1 installs 2.10.0. 2.14.0 was never published.

## Agent 2.10.0 / Python 2.8.0 / MCP 2.14.0 — Arc, and Solana records enabled

- `@aifinpay/deployments` 2.1.0: Solana mainnet/devnet v1.4 resolve enabled
  (ADR-007); Arc (5042) and Arc Testnet (5042002) are payable in Node, Python
  and MCP, through the 6-decimal USDC ERC-20 only (Arc's gas token is the same
  USDC; there is no native quote and EURC is not offered). Arc Testnet takes
  only test-mode quotes and, in MCP, `AIFINPAY_MODE=dev`. BOT Chain stayed out until 2.11.0.

## MCP 2.13.1 — a refusal to pay an unverified site says what to do

- `payable_fetch` refusing an unverified merchant now tells the agent to stop
  (no retry, no other way to pay) and names the owner's two fixes: the merchant
  verifies its domain, or the owner adds the site's origin to
  `AIFINPAY_GATEWAY_ORIGINS`. The checks themselves are unchanged.

## Gate 0.8.0 / Python gate 0.5.0 — agent discovery from the home page

- `@aifinpay/gate` (`aifpGate`, `aifpDiscovery`) and `aifinpay-gate`
  (`AifpGateMiddleware`, `AifpGateWSGI`) add a `Link` header to every HTML
  response they let through, pointing at `/llms.txt` and
  `/.well-known/x402.json`. On by default, `discoveryLink: false` /
  `discovery_link=False` switches it off. JSON responses never carry it and no
  charging decision changes.
- The Cloudflare Worker and nginx shadow templates add the same header to
  HTML responses (`AIFP_DISCOVERY_LINK = "off"` / one line removed to opt
  out). The Worker now needs `@aifinpay/gate` ^0.8.0.
- Why: an outside tester's agent opened a merchant's home page (an SPA with
  no word about agents), met no 402 because its User-Agent was not charged,
  and found no way to pay.

## MCP HTTP 2.1.0 / MCP 2.13.0 — read-only directory profile on main

- `@aifinpay/mcp` 2.13.0 exports `createDirectoryServer()`: nine read-only
  tools over public `api.aifinpay.io` GETs (`agent_profile`, `leaderboard`,
  `list_providers`, `network_stats`, `provider_info`, `provider_status`,
  `quote_cost`, `service_coverage`, `verify_passport`), each
  `readOnlyHint: true`, no agent, no auth, no payment tool. It backs the OpenAI
  ChatGPT App Directory listing at `mcp.aifinpay.io/directory/mcp` and had only
  lived on the `feat/directory-app` branch.
- `@aifinpay/mcp-http` 2.1.0 serves it with `AIFINPAY_MCP_PROFILE=directory`
  (auth always off there); the default `connector` profile is unchanged. Any
  other profile value refuses to start.
- The connector's Bearer gate checks `aud` against `AIFINPAY_OAUTH_AUDIENCE`, a
  comma list (default: the resource URL), after jose verifies signature, issuer
  and expiry. Stytch puts the project id in `aud`, so the old
  `aud === resource` check refused every real token. `AIFINPAY_OAUTH_SCOPES`
  defaults to `openid profile email offline_access`; the unregistered
  `aifinpay.read` / `aifinpay.pay` broke consent.
- `mcp-http` takes `@aifinpay/mcp` from `file:../mcp` until 2.13.0 is on npm:
  build `mcp/` before starting it, and do not publish `mcp-http` with that
  dependency.
- Locks only, in both packages: `zod` 4.6.7 (GHSA-mrhx-c7xc-m3w5) and
  `body-parser` 2.4.0 (GHSA-27r3-jxmh-p828), both high; in `mcp/` also
  `fast-uri` 3.1.9 and `ip-address` 10.7.4. `npm audit --omit=dev` reports 0
  in both.

## Gate 0.7.0 / Python gate 0.4.0 — per-operator allow / charge / block

- `@aifinpay/gate` and `aifinpay-gate` apply the merchant's per-operator
  access policy (dashboard Access rules → Operators): `allow` serves free,
  `block` answers 403 `AIFP-403`, `charge` is the gate's own decision; the
  event `detail` names the rule in enforce and shadow alike, and a
  `verified_only` rule applies only once the receipt verified. The Node
  `ResourceRegistry` reads the rules from `GET /v1/merchants/:id` on every
  refresh; both take an `operatorPolicy` / `operator_policy` option. No
  policy, or one without rules, changes nothing.

## Gate 0.6.0 / Python gate 0.3.0 — shadow mode and one-step observe installs

- `@aifinpay/gate` and `aifinpay-gate` take `mode: "shadow" | "enforce"`.
  Shadow makes the same decisions and emits the same events as enforce, then
  serves every request (`AIFP-Mode: shadow`; `AIFP-Shadow-Status` and
  `aifp.shadow` on a would-be refusal). Omitting `mode` is enforce — no
  existing install changes behaviour.
- `@aifinpay/gate/edge`: the dependency-free classifier / matcher for edge
  runtimes. New examples `cloudflare-worker-shadow` and `nginx-shadow`
  report the same events without touching responses. Partner onboarding now
  opens with "Start in shadow" and the Cloudflare "Block on pages with ads"
  default.

## Gate 0.5.0 / Python gate 0.2.0 — gate events say who asked

- `@aifinpay/gate` and `aifinpay-gate` stamp `operator`, `ua_class` and
  `verified` on every gate event from one shared marker table (operator ids
  `openai, anthropic, perplexity, google, microsoft, meta, bytedance, apple,
amazon, commoncrawl, aifinpay, unknown`). `verified` only after the receipt
  verified; never a raw User-Agent, IP or header. Reporters forward the fields
  to `POST /v1/merchants/:id/gate-events`, which the backend reads back as
  `by_operator` in the merchant funnel.

## MCP HTTP 2.0.5 — patched MCP SDK behind mcp.aifinpay.io

- `@modelcontextprotocol/sdk` floor raised to `^1.32.1` (locked 1.32.1) for
  GHSA-46jr-4wx8-v453 (one request could exhaust server memory during
  validation), GHSA-22jm-h49p-29qw (experimental tasks not bound to their
  session), GHSA-6prh-2h8m-c8cw and GHSA-rvq5-wwqv-78pq. `hono` is locked at
  4.13.13 (GHSA-5r4p-p66f-jhc7).
- The lock was out of sync with `package.json` on main (`npm ci` refused it):
  it still resolved `@aifinpay/mcp` 2.2.2 and `@aifinpay/agent` 2.1.2 under
  ranges that require 2.7.1 and 2.5.1. Regenerated, it resolves the published
  `@aifinpay/mcp` 2.12.2 and `@aifinpay/agent` 2.9.0, so a deploy from this
  lock serves the 2.12.2 tool set.

## MCP 2.12.3 — a 2FA account links by the one-time URL too

- `agent_claim_self` drops the "use the signed message" answer for an account
  with 2FA on: the backend redeems its claim URL like any other.

## MCP 2.12.2 — agent_claim_self redeems the one-time URL by POST

- The token of the owner's one-time URL goes in a POST body to
  `/api/auth/claim`, a backend route told apart by its path and the link's
  flow, instead of a GET that the backend redeems only without browser
  `Sec-Fetch-*` headers. Falls back to the GET only on a backend without the
  route.
- Bundles the published skill 2.11.0, so the payer guide inside the package
  matches payments on by default and the verified-site rule.

## Deployments 2.1.0 — payment registry schema

- Add and package a shared JSON Schema for EVM, Solana and Casper deployment
  records, and link each registry artifact to it.
- Omit `status` and `disabledReason` from generated EVM/Solana deployment
  records, their public types, the schema, and tracked registry records.
- Retain `settlementEnabled` as packaged metadata, not live availability
  evidence.

## Documentation source-of-truth cleanup

- Replace duplicated transaction hashes, deployment addresses and operational
  status snapshots in guides with registry, implementation and verification links.
- Keep runtime trust pins, settlement flags and payment checks unchanged.
- Documentation-only package patches: Node agent 2.6.5, MCP 2.8.3, Python
  agent 2.5.2, Node gate 0.4.1, Python gate 0.1.4, wallet 1.5.1 and
  deployments 1.1.5. Version changes do not assert registry publication.

## MCP 2.12.1 — payments on by default, $5 / $20 ceiling, limits in the dashboard

- 2.12.0 (merged, never published) carried only the switch and refused to
  start without env; 2.12.1 is the first release of the change.
- `payable_fetch` is on unless `AIFINPAY_PAYMENTS_ENABLED=0`, signs only from a
  persistent wallet, and never above a built-in $5 per payment / $20 per 24 h;
  env can only lower that ceiling. `AIFINPAY_GATEWAY_ORIGINS` is an optional
  allowlist (unset: only a merchant whose DNS-verified site is the host being
  fetched, or verified at all on the hosted gateway, is paid), the path mode is inferred per URL, and Polygon
  has a 0.3 POL default gas cap. `agent_reload` after `init` enables payments
  without a restart. `payment_setup_status` and `init` no longer ask for env.
- `payment_setup_status` returns `dashboard`: the owner's Controls read with
  the agent's own signature from `GET /v1/agents/<address>/policy`, or an
  offer to link the agent when no owner has claimed it. Paused or expired
  Controls stop the checklist. Needs the backend route from aifinpay-web#277;
  before it is deployed the field reads `unknown` and blocks nothing.

## Python 2.7.1 — Codex is a framework

- `aifinpay-agent` 2.7.1 adds `codex` to `AGENT_FRAMEWORKS`, the same value as
  Node 2.9.0 and the backend whitelist.

## MCP 2.11.4 — published agent 2.9.0 and skill 2.10.2

- MCP 2.11.3 was never published; 2.11.4 carries its changes on the published
  `@aifinpay/agent` 2.9.0 and `@aifinpay/skill` 2.10.2, with the lock and cohort
  pins refreshed.

## MCP 2.11.3 / Node 2.9.0 — Codex named, funding priced, limits in the dashboard

- `@aifinpay/agent` 2.9.0 adds `codex` to `AGENT_FRAMEWORKS`. The MCP maps
  Codex's `clientInfo.name` `codex-mcp-client` to it and logs every client's
  name at initialize, so the merchant dashboard no longer shows a Codex agent
  as "Independent".
- `payment_setup_status` returns `funding`: the smallest batch at today's rate
  plus the gas cap, before payments are enabled; no fixed POL rate remains in
  the MCP README or tool text. When no rate can be read it says so and names
  no number.
- The env USD limits are documented as a one-time ceiling; the working limits
  are the dashboard Controls after `agent_claim_self`. No enforcement change.
- Publish order: agent 2.9.0 first, then the MCP lock bump (with skill 2.10.2),
  then MCP 2.11.3.

## MCP 2.11.2 — env changes need a server restart; skill 2.10.1

- 2.11.1 was merged without these two changes and was never published; 2.11.2
  is the first release with AIFINPAY_HOME handling (the 2.11.1 changes below).
- `agent_reload` reports `payments_enabled` and says that owner limits need a
  server restart, not a reload; `payment_setup_status` says the same while
  payments are off. `@aifinpay/mcp` depends on `@aifinpay/skill` 2.10.1.
  Signing conditions are unchanged.

## MCP 2.11.1 — init and payment_setup_status agree on where the wallet is

- `payment_setup_status` names `AIFINPAY_HOME=<path> npx @aifinpay/mcp init`
  when the server runs with `AIFINPAY_HOME`, and `init` puts that
  `AIFINPAY_HOME` into the printed `env`. An existing encrypted keystore without
  its passphrase is still never touched; init's exit-2 JSON and
  `payment_setup_status` now both point at a new, empty `AIFINPAY_HOME`.
  Signing conditions are unchanged.

## MCP 2.11.0 — a fresh agent reaches its first payment in five steps

- `@aifinpay/mcp` always lists `payable_fetch`; without the owner's setup it
  signs nothing and returns the new read-only `payment_setup_status` checklist
  with one `next_step`. `settlement_routes` reports splitter v1.4 (Polygon,
  Base) as live first and the v1.3 routes under `legacy_v13`. `init` without a
  terminal generates the passphrase, encrypts the keystore and prints JSON with
  the env block for the MCP client config. Signing conditions are unchanged.

## MCP 2.10.0 — payable_fetch names the connected AI client

- `@aifinpay/mcp` maps the MCP client's `clientInfo.name` from initialize to
  `AIFP-Agent-Framework` through an explicit, exact-name table and passes it to
  the agent's purchase and pending-payment recovery. Unknown clients send no
  header. Requires `@aifinpay/agent` 2.8.0; the release-input guard refuses MCP
  publication until 2.8.0 is published and the lock refreshed.

## Node 2.8.0 / Python 2.7.0 — AIFP-Agent-Framework names the AI client that pays

- `@aifinpay/agent` and `aifinpay-agent` take an optional `framework`
  (`chatgpt`, `claude`, `perplexity`, `gemini`, `cursor`, `openai-agents`,
  `windsurf`, `custom`) and send it as `AIFP-Agent-Framework` on every request
  of the payment flow, so the merchant dashboard can attribute revenue to the
  AI client instead of "unknown". Any other value is refused at construction;
  unset sends nothing. The MCP source-cohort guard follows both versions.
  Nothing is published.

## Analytics 0.1.0 — new opt-in telemetry package (unreleased)

- Add `@aifinpay/analytics`: opt-in SDK telemetry, off by default, zero runtime
  dependencies, sanitized payloads and a schema v1 event catalog shared with
  the backend gateway. No consumer emits events yet.

## Python 2.6.1 — `fetch_paid` declares the agent on every request

- `aifinpay-agent` sends `User-Agent: aifinpay-agent-py/<version>` and
  `AIFP-Agent-Id` on the first request to a merchant and on every paid retry,
  matching the Node client. The first GET used to be a bare
  `python-requests/x.y`, which a content site's `knownAiAgent` gate exempts as
  a human reader: the Python agent read the page free and never paid. The MCP
  source-cohort guard follows Python 2.6.1. Nothing is published.

## MCP 2.9.0 — merchant pins in payable_fetch

- `@aifinpay/mcp` 2.9.0 depends on the published `@aifinpay/agent` 2.7.0.
  `payable_fetch` takes an optional `expected_merchant_id`, with no blanket
  merchant-change switch. A changed merchant or a retired gateway site comes
  back as a clear tool error; nothing is quoted or paid.
- The source-cohort and release-input guards follow MCP 2.9.0 and the
  registry lock for agent 2.7.0.

## Node 2.7.0 / Python 2.6.0 — gateway merchant pins and retired slugs

- Both SDKs pin each gateway site (origin + slug) to the merchant it was first
  paid as, durably and before any money moves, and refuse a 402 that names
  another merchant for that site before any quote request
  (`Aifp1MerchantChangedError`). An explicit per-call opt-in
  (`allowMerchantChange` / `allow_merchant_change`, or an expected merchant id)
  allows a change and re-pins the site. This backs up the gateway's slug holds:
  a slug that changes hands anyway does not redirect an agent's payments.
- `410 gateway_retired` is terminal (`Aifp1GatewayRetiredError`): one request,
  no quote, no retry.
- The MCP source-cohort guard follows the new agent 2.7.0 / Python 2.6.0
  source versions. Nothing is published.

## Node 2.6.5 / MCP CI — TypeScript 7 rebuild and red main CI

- `@aifinpay/agent` 2.6.5: rebuilt with TypeScript 7 (published declarations
  and dev dependencies changed after 2.6.4). No API change.
- CI: the Node 22 lockfile now records the nested optional `utf-8-validate` 5
  that npm 10 requires; MCP compiles with Node types under TypeScript 7; the
  source-cohort and release-input guards follow the published registry
  cohort (agent 2.6.4, skill 2.9.0) instead of the superseded 2.6.0 / 2.6.1.

## Node 2.6.4 — standalone wallet dependency

- Replace the Node SDK's duplicated wallet derivation with the full
  `@aifinpay/wallet` 1.5.0 API, using standard Solana derivation.

## Reporting v2 — Node gate 0.4.0 / Python gate 0.1.3 / Node agent 2.6.0 / Python agent 2.5.1 / MCP 2.8.0 / canonical skill 2.9.0 (unreleased source targets)

- Explicit opt-in producers use the separate v2 contract with bounded queues,
  stable retry IDs and producer health. Actual terminal response observations
  distinguish successful delivery, redirects, errors and disconnects; a 402
  challenge is not a browser view. Legacy v1 remains separate and unchanged.
- Optional memory-only observation capabilities accompany only canonical
  first-party quote requests, never payment submission, authentication,
  recovery journals or foreign requests. No inferred client identity, new
  spending authority, probes or automatic payment retries.
- Backend v2 delivery, independent QA/Security/review and partner adoption are
  pending. Package versions describe local candidates, not registry publication
  or production analytics coverage.
- MCP2.8.0 targets the exact Node2.6.0 / Python2.5.1 / canonical skill2.9.0
  pair. Strict source integration requires the canonical producer's reviewed
  immutable commit and packed bytes; parent owns that separate skill change.
  Existing MCP registry dependencies remain real2.5.0 /2.8.0 inputs until
  actual publication and refresh; the publication guard refuses that old lock.

## Node 2.6.3 / Wallet 1.5.0 / MCP 2.8.0 — indexed wallet derivation

- Add deterministic wallet indices to the full Node SDK and wallet package.
  Append each decimal index to its chain-specific domain after the NUL
  separator. Preserve existing derivation when no index is set; the CLI stores
  index metadata and MCP passes root seed plus index to the Node SDK.

## Wallet 1.3.0 — unreleased

- Deprecate Casper API fields while preserving their derivation and values
  for legacy compatibility. Remove Casper from wallet CLI output and
  supported-chain descriptions; existing keystores need no migration.

## Node 2.6.2 / MCP 2.7.2 — programmatic external EVM wallet

- Reuse an embedding host's viem `WalletClient` for EVM signatures and
  raw-transaction signing in the SDK and MCP server. Bind payment identity and
  journal to the external account and selected chain; local Solana identity
  and standard wallet CLI behavior remain unchanged.
- Source integration requires publishing Node 2.6.2, then refreshing the MCP
  dependency lock against that version before standalone release.

## Node 2.6.1 — unreleased

- Zero-dependency external wallet adapters: `eip1193Wallet` (MetaMask and any
  generic EVM browser wallet) and `viemWalletClientWallet` (Privy, Crossmint,
  ZeroDev, Coinbase Smart Wallet, custom transports) — both injectable via
  `evmWallet`. Stacks on the unreleased 2.3.1 below. See
  `docs/reviews/agent-wallet-ecosystem-review.md`.

## Node 2.6.0 — unreleased

- External EVM signer injection via the `evmWallet` option (`Agent` and
  `AiFinPayAgent`): the exported `AgentWallet` interface pins `address`,
  `signMessage` and `signTypedData` with no balance or send surface — any
  viem `LocalAccount` satisfies it structurally. Stacks on the unreleased
  2.3.0 Base support below. See
  `docs/reviews/agent-wallet-ecosystem-review.md`.

## @aifinpay/deployments 1.1.4 — Arc mainnet + testnet (evm-contract@470b328)

- Add Arc mainnet (5042, prod, disabled, USDC/EURC) and Arc testnet (5042002,
  dev, enabled, USDC/EURC) to `deployments/registry/splitter/evm/v1.4/deployments.json`
  from `AiFinPay/evm-contract@470b328` dev head; also picks up Botchain (677).
- Fix `deployments/src/grabber.ts` filename parsing for mixed-case networks
  (`arcTestnet-*-latest`) and treat `*testnet` networks as dev/testnet.

## Node/Python 2.5.1 — deployment registry provenance refresh

- Refresh generated v1.4 deployment metadata from `@aifinpay/deployments` 1.1.4.
  Retain the selected nine EVM mainnets, existing Polygon token allowlist and
  disabled Solana deployment records; Arc, Botchain and the newly listed Polygon
  USDT token are not enabled in either SDK.

## Merchant gate reporting — Node gate 0.3.6 / Python gate 0.1.2 (source candidate)

- Add opt-in request reporting for self-hosted gates through existing callbacks,
  bounded queues/retries and UUID deduplication; no receipt, quota, payer SDK or
  settlement behavior changes. Dashboard API deployment and merchant integration
  remain required; local source is not a production reporting claim.

## Solana v1.4 source candidate — Node/Python 2.5.0, MCP 2.7.0

- Persist zero-debit quote authorization before POST, replay exact bytes after
  timeout/restart, and atomically adopt into the shared monetary reservation.
  Narrow proof-bound local terminal outcomes never refund server policy caps.
- Validate public Solana wallet identity and conserved unit quota; preserve partial
  retained-history coverage and nullable shared costs. Explicit balance cluster
  verifies genesis/mint and excludes devnet test assets from aggregate USD.

- Add explicit owner network/fee-and-rent authorization, exact SOL9/classic SPL settlement, durable shared budgets and recovery of the original signature. Registry availability and production activation remain separate gates.
- Validate the exact pinned quote/instruction, request-bound Ed25519 quote proof,
  live Config/profile/mint/PDA evidence, exact final simulation and complete fee/rent
  budget before signing. Persist the original signed bytes before a single send.
- Bind Solana receipts and public history/quota to the independently selected
  cluster/program; preserve base58 case and redact bearer receipts.
- Reconcile canonical finalized failures atomically to the proven fee at the
  original admission rate and timestamp. Retain immutable recovery IDs, recover
  crashes idempotently and never resend unknown transactions or rewrite success.
- Node/Python 2.5, MCP 2.7 and canonical skill 2.8 are source candidates. No new
  dependency, settlement activation, contract/profile or registry flag change.

## Node 2.4.0, MCP 2.6.0 — previous release candidates; Python 2.4.0 published 2026-10-05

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
- Harden Node/Python shared local-file caps with atomic bound reservations before
  signing, corruption refusal, indefinite unknown-broadcast retention, cross-rail
  unresolved purchase guards and once-only verified receipt reconciliation.
  Node locks are never stolen by age; old capped custom adapters need new hooks.
- Match verified USDC.e/USDe receipt symbols to the existing uppercase backend
  convention while preserving exact signed response consistency and token pins.
- Persist MCP's exact prepared chain. Missing-chain legacy recovery requires
  actual signed chain/payer/target/calldata evidence from owner configuration;
  expired quote deadlines remain recoverable without replacement transactions.
- No deployment pins, flags, ABI, economics, route profiles or production activation
  change. Network deployment/receipt/indexing and paid acceptance remain required.
- Release order: Node 2.4.0 publication, MCP published dependency/lock refresh,
  standalone CI and canonical skill2.7.0 real publication/lock refresh, then
  MCP2.6.0 publication. Exact installed/bundled/served skill bytes and an explicit
  complete release target are guarded. Old registry inputs remain until actual
  publication; this candidate is never publishable from that retained lock.
  Source-packed integration verifies actual Node 2.4 exports without a fake
  registry resolution. Python 2.4.0 publishes independently after review.

## MCP 2.5.0 — unreleased

- `payable_fetch` pays on the chain the owner sets in `AIFINPAY_PAY_CHAIN`:
  `polygon` (default, unchanged) or `base`. On Base it pays in ETH, or in USDC
  with `AIFINPAY_PAY_ASSET`, and values an ETH batch at an independent ETH/USD
  rate (Chainlink on Base, then Coinbase, then CoinGecko).
- `AIFINPAY_MAX_GAS` is the gas cap in the pay chain's native currency.
  `AIFINPAY_MAX_GAS_POL` still works on Polygon and is refused on Base rather
  than read as ETH.
- `AIFINPAY_RPC_URL` replaces the pay chain's public RPC for settlement and the
  Chainlink price.
- A payment pending on one chain is recovered only with that chain configured;
  changing the chain never re-sends or drops it.
- Requires `@aifinpay/agent` 2.3.0, the first release that settles on Base.

## MCP 2.4.1 — unreleased

- Bundles `@aifinpay/skill` 2.5.1 as `aifinpay://skill`: MCP 2.4 as current,
  "buy access for this site" with `scope: "merchant"`, the 0.3 POL gas example
  and USDC's worst-case gas. 2.4.0 was never published; it still bundled skill
  2.4.0 (MCP 2.3, gas 0.05), which the bundled-skill test rejected on main.

## MCP 2.4.0 — unreleased (not published; see 2.4.1)

- `payable_fetch` takes `scope`: `"exact"` (default, unchanged) buys one
  resource, `"merchant"` buys one batch that covers every path on the site.
  It is what "buy access for this site" means; each request still drains the
  batch at its own listed price, and the owner limits and approved origins are
  unchanged. Any other value is refused before a quote is requested.
- An origin missing from `AIFINPAY_GATEWAY_ORIGINS` is now refused by name,
  saying nothing was paid and that only the owner can approve it.
- Includes 2.3.2 below, which was not published on its own.

## MCP 2.3.2 — unreleased

- `init` prints the payment settings as a JSON block to add to the server's
  `env` (`AIFINPAY_PAYMENTS_ENABLED`, `AIFINPAY_GATEWAY_ORIGINS`,
  `AIFINPAY_GATEWAY_PATH_MODE`, `AIFINPAY_MAX_USD`, `AIFINPAY_DAILY_USD`,
  `AIFINPAY_MAX_GAS_POL`), with what each one does. In 2.3.1 the printed
  config held only `AIFINPAY_MAX_USD: "0.10"`, which leaves no room above the
  smallest batch; the payment variables were a prose hint to merge by hand,
  with a 0.05 POL gas cap and no `AIFINPAY_GATEWAY_PATH_MODE`.
- The config `init` prints for an encrypted wallet includes
  `AIFINPAY_WALLET_PASSPHRASE` (a placeholder, never the passphrase). Without
  it the server cannot open the keystore and does not start.
- Example gas cap 0.3 POL, up from 0.05. The cap bounds the worst case the SDK
  checks before signing — estimated gas plus 20% at the RPC's maximum fee per
  gas — which at ~280 gwei is ~0.10 POL for a POL payment and ~0.21 POL for
  USDC, so 0.05 refused every payment with `V14_GAS_BUDGET_EXCEEDED`. The README
  explains the cap against the gas price.
- README names this version (2.3.1 was published saying 2.2.4). Tests keep the
  README version and pins, the README payment block and the one `init` prints
  in step, and start a server from `init` output to check it lists
  `payable_fetch`.
- No payment logic changed.

## Node 2.3.2 / Python 2.3.2 — unreleased

Documentation only; no code change in either SDK.

- `node/README.md`: native auth is described as the current v2 request-bound
  signature, not the retired v1 nonce message; chain and release wording match
  the source.
- `python/README.md`: the keypair example imports `Agent` and expands `~`;
  native auth is described as v2; the Coinbase x402 facilitator is documented
  as raising `FacilitatorNotImplementedError`; the retired domain is no longer
  mentioned.

## Node 2.3.1 / Python 2.3.1 — unreleased

- `docs/sdk-parity.md`: method-by-method parity between `@aifinpay/agent` and
  `aifinpay-agent` — public surface, options and defaults, errors for the same
  input, amount rounding, signing and key derivation, spend limits and
  deployment data — with the gaps that touch amounts or signing listed, not
  changed.
- Node: `fetchRegistry`, `register`, `unregister`, `search` and the network
  nonce use the configured `fetchImpl`; they called global `fetch` and ignored
  it. `AuthRequestContext` (used by the public `Facilitator.buildAuth`) and
  `SettlementHttpError` (thrown by `SettlementClient`) are exported.
- Python: `ProviderEntry`, `Aifp1Error`, `Aifp1QuoteError`, `Aifp1PayError` and
  `V14SettlementError` are importable from `aifinpay`. The missing-dependency
  error no longer recommends an `aifinpay-agent[unified]` extra that does not
  exist.
- No amount, signing or key-derivation behaviour changed.

## Node 2.3.0 / Python 2.3.0 — unreleased

- AIFP-1 clients can explicitly select Base for ETH or registry-pinned USDC:
  Node `v14.chain = "base"`, Python `chain="base"`. Polygon remains the default.
  Chain selection binds quote validation, RPC chain ID, EIP-712 deployment,
  token, native price, receipts and recovery journals before payment signing.
- ETH uses an independent ETH/USD observation, never a POL rate. Base gas
  preflight includes L2 execution plus the oracle's L1 data/operator estimate
  with a 20% buffer. Python Base requires an explicit `max_gas_wei`; its legacy
  0.5 POL default is not an ETH allowance. These are preflight estimates, not
  a guarantee of inclusion-time L1 fees.
- Existing Polygon journals remain recoverable. A Base purchase requires a
  Base-aware backend and operator-enabled deployment; installing the SDK does
  not activate a network. MCP's current payment configuration remains Polygon.

## Deployments 1.1.3 — unreleased

- Polygon v1.4 pins USDT0 (`0xc2132D05D31c914a87C6611C10748AEb04B58e8F`) as
  asset `USDT`, from AiFinPay/evm-contract#39. A stablecoin quote in it is
  signed only once the Polygon TokenList also allows it (Safe transaction in
  that PR); until then the backend refuses with `V14_TOKEN_NOT_ALLOWED`.
- `source.commit` names the evm-contract commit the data came from, and the
  generator now writes the note that Polygon uses a separate Safe — both were
  hand-edits the previous regeneration would have dropped.

## MCP 2.3.1 — unreleased

- `aifinpay://skill` is current again. 2.3.0 shipped the skill as of 2.1.0 —
  it named MCP 2.2.4 as current, said Python cannot pay and did not mention
  USDC — because `prebuild` copies the installed `@aifinpay/skill` and the
  lockfile still resolved `^2.1.0` to 2.1.0. Depends on `@aifinpay/skill`
  ^2.4.0 now, and a test fails the build when the bundled copy differs from
  the installed skill or names another MCP release line as current.

## Python 2.2.1 — unreleased

- `fetch_paid` default `max_gas_pol` is 0.5 POL, up from 0.05. The cap bounds
  the worst-case fee of approval plus settlement at twice the base fee plus the
  tip; with Polygon's base fee around 250 gwei (2026-09-24) a USDC purchase
  needs ~0.19 POL of headroom, so 0.05 refused every payment with
  `V14_GAS_BUDGET_EXCEEDED` before signing. Actual spend is ~0.04 POL.

## Python 2.2.0 — unreleased

- `AiFinPayAgent.fetch_paid(url, allowed_origins=…, max_amount_usd=…,
daily_amount_usd=…, asset="POL"|"USDC")` pays AIFP-1 merchants on the Polygon
  v1.4 splitter, at parity with Node `fetchPaid`: the same signed-call checks and
  refusal codes against the pinned deployment (`settlement_v14.py`, generated
  `_v14_deployments.py`), exact-amount USDC approval, independent POL/USD
  (Chainlink → Coinbase → CoinGecko), per-payment and persisted rolling-24h
  limits, a durable prepared-transaction journal, and `recover_paid(path)` to
  obtain the receipt of a mined payment without paying again. The idempotency
  key and receipt-authorization message are byte-identical to Node's; receipts
  are verified as Ed25519 JWTs from the issuer's JWKS and bound to the purchase.
- Batches are bought with `scope="prefix"` by default and reused while their
  scope covers the path.
- Legacy paid `call()` stays disabled.

## MCP 2.3.0 / Node 2.2.0 — unreleased

- MCP `payable_fetch` can pay in USDC: the owner sets `AIFINPAY_PAY_ASSET=USDC`
  (unset or `POL` keeps native). The tool asks the SDK for a stablecoin
  purchase, budgets it from the quoted USD amount (no POL price needed), refuses
  a prepared payment in any other asset, and recovers a pending payment only in
  POL or the configured asset. Requires `@aifinpay/agent` 2.2.0.

## Node 2.2.0 — unreleased

- `fetchPaid` can pay a v1.4 quote in a stablecoin: `v14: { asset: "USDC", ... }`.
  The asset must be one the SDK's own Polygon v1.4 pin lists; the quote is asked
  for in that asset and must accept only it. A token quote needs no
  `nativeUsdPrice`: the signed gross must equal the quote's settlement units and
  its USD amount in 6-decimal micro-dollars, and the call's `approval` must be
  exactly that gross to the pinned splitter.
- `executeV14Settlement` settles `settleStable`: it checks the token is pinned,
  still allowed by the splitter's tokenList, 6-decimal and fully held; approves
  exactly the gross when the allowance is short (not journaled — an approval
  moves no funds and is safe to repeat); then journals and sends settleStable
  with value 0, and accepts only a Payment event in that token. `maxGasWei`
  covers the approval and the settlement together. New refusal codes:
  `V14_APPROVAL_MISMATCH`, `V14_TOKEN_NOT_ALLOWED`, `V14_TOKEN_DECIMALS`,
  `V14_APPROVAL_FAILED`, `V14_APPROVAL_PENDING`.
- Receipt verification checks the receipt's asset against the one paid.
- Requires a backend that signs v1.4 token quotes (`/v1/quote` with `asset`).

## MCP 2.2.4 / Node 2.1.4 / Python 2.1.1 — 2026-09-23

- MCP `payable_fetch`: the independent POL/USD rate no longer depends on one
  host. It reads Chainlink POL/USD on Polygon over the agent's own RPC, then
  api.coinbase.com, then api.coingecko.com (`polygon-ecosystem-token`), each
  with a freshness check. A sandbox that blocked Coinbase stopped every payment
  before it began; now the error, if every source fails, names each host tried.
- MCP: `agent_claim_self` is registered. The owner generates a one-time URL at
  dash.aifinpay.io → My Agents → Claim via MCP and the agent links itself; the
  tool still contacts only AiFinPay origins and signs only its own claim
  challenge. Its reply points at dash.aifinpay.io (was dashboard.aifinpay.io)
  and recommends funding POL, which is what `payable_fetch` settles in.
- MCP: `agent_address` no longer says payment signing is absent, and offers the
  dashboard link; `init` prints the payment settings and the dashboard step.
- Node `signDashboardClaim(challenge)` / Python `sign_dashboard_claim(challenge)`:
  sign the dashboard's "Add agent by address" challenge — only
  `AiFinPay-claim:polygon:<own address>:<nonce>`, nothing else.
- READMEs: released status instead of "source candidate"; network access for
  sandboxes; Python states plainly that it cannot pay AIFP-1 v1.4 yet and no
  longer describes the closed Solana Seat flow.

## MCP 2.2.3 — 2026-09-23

- `npx @aifinpay/mcp init` no longer creates an unencrypted wallet by default.
  Without `AIFINPAY_WALLET_PASSPHRASE` it exits 2 and explains the two options:
  set a passphrase (encrypted keystore), or pass `--plaintext` for a disposable
  test wallet. Existing keystores, encrypted or not, keep working unchanged.

## Node 2.1.3 / gate 0.3.4 — 2026-09-22

- `@aifinpay/agent`: `scopeCovers` understands registered wildcard resources
  (`/movies/*`), matching the server and `@aifinpay/gate`. Direct mode
  (`resourcePathMode: "direct"`) accepts a 402 whose resource is a pattern
  covering the URL; it still refuses one that does not. Before this, a direct
  merchant page such as `/movies/11/…` answered with `/movies/*` was refused
  before quoting.
- `@aifinpay/gate`: see gate/CHANGELOG.md.

## Unreleased — Node 2.1.0 / MCP 2.2.0

- Native v1.4 executor uses independent release pins, EIP-712 signer validation,
  current profile checks, purchase/gas limits, simulation and exact Payment evidence.
- Preserve the signed quote through `fetchPaid`; require durable preparation
  before broadcast and verify receipt signatures/purchase bindings.
- Owner-enabled generic MCP `payable_fetch` supports Polygon AIFP-1 GET resources,
  private durable recovery/cache, per-payment/daily limits and exact origin policy.
- Preserve the accepted administrative profile model; no contract redeployment,
  legacy activation or stable-token executor included.
- Correct pre-existing legacy registry TypeScript drift without inventing a
  legacy Robinhood deployment (Robinhood remains in the v1.4 registry).

# Changelog

All notable changes to the AiFinPay SDK packages are documented here.
Versioning follows [Semantic Versioning](https://semver.org/). From
`1.0.0` onward the public API is stable and changes follow semver.

## @aifinpay/gate 0.3.3 — 2026-09-19

- Link both discovery and HTTP 402 responses to the public payer skill,
  merchant skill and payment-flow documentation.
- Correct wallet onboarding text: creating a wallet does not enable a payment
  executor. No changes to receipt verification, quotas or settlement.

## 2.0.2 — 2026-09-17

### Added

- **`@aifinpay/mcp-http`** — HTTP/Streamable transport wrapper for
  `@aifinpay/mcp`. Exposes the AiFinPay MCP server at
  `https://mcp.aifinpay.io/mcp` for catalogs (Smithery, mcp.so, LobeHub)
  that require a public HTTP URL. Previously private; now published to npm.

## 2.0.0 — 2026-09-16

**Stable release** — Node `2.0.0`, MCP `2.0.0`, Python `2.0.0`. All RC
features and security fixes from the `2.0.0-rc.x` lane are now stable.

### Core changes

- **Persistent wallet identity** — `AiFinPayAgent.fromEnvironment()` (Node)
  and environment-based loading (Python/MCP) select exactly one wallet from
  configured inputs: `SEED_HASH` → `./aifinpay/agents.json` →
  `AIFINPAY_AGENT_SECRET` → `~/.aifinpay/agent.json`. Fails on missing or
  ambiguous configuration; never creates or overwrites a wallet.
- **Native authentication v2** — requires request-bound challenges from the
  coordinated backend. The retired unbound proof is refused.
- **Verified AIFP-1 settlement** — Node `fetchPaid` requires a reviewed
  Polygon v1.3 deployment pin, fresh independent native/USD price, and
  matching quote target/calldata before payment.
- **Deployment registry** — v1.4 deployments for all supported EVM networks
  (arbitrum, avalanche, base, bnb, optimism, polygon, robinhood, unichain,
  xrplevm, plus amoy testnet). `resolveDeployment(..., "auto")` prefers v1.4
  on base/optimism/unichain/xrplevm.
- **Quota and history APIs** — `getQuota()`, `getDailySpendUsd()`,
  `Aifp1ReceiptCache.summary()`, and `agent_history()` with `source`
  parameter (`"transactions"` or `"receipts"`).
- **Safe error handling** — `toSafeError()` boundary-safe serialization
  (name/message + allowlisted fields only; never secrets).
- **Deprecations** — `openSession()` / `reputation()` stubs marked
  `@deprecated`. BOT Chain (677) deprecated in favor of Robinhood Chain (4663).

### Security

- Pinned `jayson`'s transitive `uuid` dependency to `^11.1.1` in
  `@aifinpay/agent` and `@aifinpay/mcp` via `overrides`, resolving the
  moderate `uuid` advisory (GHSA-w5hq-g745-h8pq).
- Bound API HTTP redirects, timeouts and response sizes; pin receipt issuer.
  MCP blocks cross-origin credentials/body leakage and private IPv4-mapped
  IPv6 destinations.
- Quarantine v1.4 signing until quotes include mutable fee/treasury
  commitments. Legacy `call()` payments and unbound native v1 authentication
  are refused; free calls remain available.
- Pin CI Actions to commit SHAs and reject high/critical runtime dependency
  advisories.

### Migration

- Upgrade from 1.x: wallet identity loading is now load-only; use
  `AiFinPayAgent.new()` only when deliberately creating a new ephemeral
  wallet.
- Backend must support native auth v2 challenges.
- Polygon AIFP-1 requires v1.3 deployment pin and fresh price feed.

Read `node/PAYMENT_RECEIPTS.md` for receipt configuration and recovery.

## Unreleased — Node 2.0.0-rc.16 / MCP 2.0.0-rc.14 — 2026-09-13

Minimum Node engine is now 22 (`engines: >=22` in `@aifinpay/agent`,
`@aifinpay/mcp`, `@aifinpay/wallet`, `@aifinpay/gate`, `@aifinpay/skill`,
and the example bridges). Node 18/20 are no longer supported. CI now
builds and tests on 22, 24 and 26. No runtime or API changes.

### Deprecations

- **BOT Chain (chainId: 677) is deprecated in favor of Robinhood Chain (chainId: 4663).**
  All type definitions, exports, and configuration surfaces now carry `@deprecated`
  JSDoc annotations. Backward compatibility is maintained — existing code using
  `botchain` continues to work, but TypeScript will emit deprecation warnings.
  Migration: replace `botchain` with `robinhood` in chain selections, type
  parameters, and configuration. The `botchain` export and type entries will be
  removed in a future major version.

### Security

- Pinned `jayson`'s transitive `uuid` dependency to `^11.1.1` in
  `@aifinpay/agent` and `@aifinpay/mcp` via `overrides`, resolving the
  moderate `uuid` advisory (GHSA-w5hq-g745-h8pq). The remaining moderate
  `stream-json` advisory (GHSA-528h-pc64-c93x) is inherited from
  `@solana/web3.js` → `jayson`; `jayson@4.3.0` requires `stream-json@^1.9.1`
  and no patched 1.x release exists. It is tracked as accepted
  transitive risk and does not meet the high/critical audit threshold.

## Unreleased — Node 2.0.0-rc.15 — 2026-09-13

v1.4 deployments for all supported EVM networks (from `AiFinPay/evm-contract@78240ec`):

- `V14_DEPLOYMENTS` now covers 10 networks (was: amoy + polygon only) — amoy (dev) plus arbitrum, avalanche, base, bnb, optimism, polygon, robinhood, unichain, xrplevm (prod). BOT Chain (677) stays absent: no production deployment exists for it upstream.
- New `registry/v14/*.json` vendored deployment artifacts + `registry/v14-source.json` provenance, with `scripts/generate-v14-deployments.mjs` (`npm run registry:sync:v14 -- --from <evm-contract>`); `npm run registry:check` now verifies both the v1.3 route table and the v1.4 table.
- `resolveDeployment(..., "auto")` now prefers v1.4 on base/optimism/unichain/xrplevm (previously v1.2 fallback); botchain remains the only legacy network without v1.4.

## Unreleased — Node 2.0.0-rc.14 — 2026-09-13

Round 2 (medium/low, node-side):

- `getQuota()` / `agent.getQuota()` — typed prepaid-batch reads (filter,
  sort, per-merchant rollup) ported from the MCP `agent_quota` tool logic.
- `balance()` is feed-first (env → `/api/price/native` → unknown leg
  excluded, never fabricated); new additive `prices` / `unknown_legs`
  fields. Shared `tokenUsd()` helper backs `nativeUsdFor()`.
- `Aifp1ReceiptCache.summary()` + `agent.getReceiptCacheSummary()` —
  JWT-free cache inspection for dashboards/MCP.
- `@deprecated` on the `openSession()` / `reputation()` stubs.

## Unreleased — Node 2.0.0-rc.13 — 2026-09-13

Node↔MCP alignment (non-signing; no settlement semantics change):

- `AiFinPayAgent.settlementRoutes()` / `requestSettlementInvoice()` — validated
  route/invoice reads over the caller's fetch (MCP `safeFetch`), for the MCP
  `settlement_routes` / `settlement_invoice` tools to call instead of raw fetch.
- `toSafeError()` + `SafeErrorShape` — boundary-safe error serialization
  (name/message + allowlisted public fields only; never secrets).
- Exported `AGENT_RECEIPT_FIELDS` / `AGENT_TRANSACTION_FIELDS` history
  allowlists as single source of truth.
- `AiFinPayAgent.getDailySpendUsd()` — durable ledger read for long-lived
  hosts; removed dead `checkBudget()` superseded by `checkPerCall`+`reserveDaily`.

## Unreleased — Node/MCP 2.0.0-rc.12 · Python 2.0.0rc1 — 2026-09-12

Security RC; these versions have not been published by this change.

- Preserve existing wallet identity across SDK startup and concurrent MCP
  initialization. Fail on missing, invalid or ambiguous seed configuration;
  never overwrite an existing wallet or advertise an unsaved deposit address.
- Fix v1.3 native/stable tuple ABI. Bind invoice/order/payment ID, independently
  pin target bytecode, chain, economics and stable token, and wait for mined
  success. Retain broadcast hashes when confirmation is uncertain.
- Wire Polygon AIFP-1 `fetchPaid` to that executor. Require a reviewed
  deployment pin and fresh independent native/USD price. Match quote target
  and calldata before payment; preserve receipts across content-request errors.
- Synchronize canonical deployment registry and add explicit Amoy testnet
  opt-in. Mainnet activation is unchanged. Add matching backend routes via the
  coordinated dev PR; older backend quotes may be refused.
- Bound API HTTP redirects, timeouts and response sizes; pin receipt issuer.
  MCP honors redirect modes and blocks cross-origin credentials/body leakage
  and private IPv4-mapped IPv6 destinations. Standard x402 USD caps require a
  known chain/USDC pair and use integer atomic amounts.
- Quarantine v1.4 signing while quotes omit mutable fee/treasury commitments.
  Legacy Node/Python `call()` payments and unbound native v1 authentication
  are refused; free calls remain available. Native auth v2 requires the
  coordinated backend update. These are intentional breaking security changes.
- Pin CI Actions to commit SHAs and reject high/critical runtime dependency
  advisories. Update vulnerable MCP transitive dependencies. Moderate Solana
  dependency advisories remain tracked; no forced dependency downgrade.

Read `node/PAYMENT_RECEIPTS.md` for recovery and required configuration.
No mainnet transaction, production activation or package publication is part
of this release candidate. Passing component tests is not paid end-to-end proof.

## aifinpay-agent 1.5.0 · @aifinpay/mcp 2.0.0-rc.3 — 2026-08-27

**aifinpay-agent 1.5.0 changes where money goes. Read this before upgrading.**

The royalty slot now defaults to `address(0)` instead of the splitter's own
treasury. `B2BSplitter._split` folds that share into the merchant's when the
recipient is zero and attempts no transfer, so the merchant keeps it — which is
what `/v1/quote` has always published.

The previous fallback was justified in the code as "address(0) would strand the
1bp inside the contract", which the contract does not do. The effect was that
0.01% of every payment with no explicit `ip_creator` went to us instead of the
merchant, silently. Observed on Polygon in tx `0x6b853876…`: merchant 98.99%,
treasury 1.01% across one address, against a quoted 99/1/0.

Minor rather than patch: an agent that upgrades builds a different transaction.

**@aifinpay/mcp 2.0.0-rc.3** adds two operator allowlists, both off by default:

- `AIFINPAY_GATEWAY_ORIGINS` — origins this agent may settle against. The
  wrapper never exposed a parameter `@aifinpay/agent` has always supported, so
  self-hosted merchants were unreachable: `payable_fetch` reached the 402 and
  refused. Validated as bare https origins with plain hostnames — a wildcard is
  rejected rather than stored and silently matched against nothing.
- `AIFINPAY_TRUSTED_HOSTS` — hosts whose DNS pre-check is skipped, matched
  exactly. Behind an HTTP proxy the client cannot resolve at all, so the SSRF
  guard refused every host as "cannot resolve". Deliberately per-host and not a
  proxy-detection switch: "disable the check when proxied" turns an environment
  quirk into a blanket SSRF bypass.

## @aifinpay/agent 1.8.4 · aifinpay-agent 1.4.1

### Fixed

- **`agent.call({provider})` works against live bridges again.** The production
  bridges renamed their 402 payment block `pay_matic` → `pay_native` on
  2026-08-04 (when the on-chain entrypoint became `payNative`) and no SDK
  release followed, so the call failed against every bridge with an error
  blaming facilitator wiring. Both names are now accepted, newest first, in
  `nativePayBlock` / `native_pay_block`; `pay_matic` stays supported for
  bridges not yet redeployed. Guarded by a fixture captured verbatim from a
  production 402 — the bug survived as long as it did because the old tests
  authored their own fixtures in the SDK's vocabulary. (AIFINP-118)

## @aifinpay/agent 1.8.3

### Added

- **`@aifinpay/agent/wallet` — derive a wallet without the transaction stack.**
  `deriveWallet(seedHex)` and `newWallet()` return the Solana, EVM and Casper
  addresses (and the raw keys) using only tweetnacl + bs58 + @noble, and the
  subpath's module graph is free of viem and @solana/web3.js — asserted by a
  test that fails if either ever enters it. Byte-for-byte identical to
  `AiFinPayAgent`, verified against the full class. For agents that only need a
  wallet, this is the light door: importing it into a bundle drops the ~157 MB
  transaction stack a full `AiFinPayAgent` import pulls, which in a constrained
  sandbox is the difference between installing and failing (AIFINP-117).
  Unlike `AiFinPayAgent.new()`, `newWallet()` returns a recoverable seed.

## @aifinpay/agent 1.8.2

### Fixed

- **An agent hitting a real x402 endpoint now gets a comprehensible error.**
  `standard-x402.ts` targets x402Version 1; the live standard is version 2 and
  sends payment data base64-encoded in a `payment-required` response header
  rather than in the body. Our detector returned false for it — correct — but
  `CoinbaseX402Facilitator` then claimed the response, because it looks for a
  `PAYMENT-REQUIRED` header and HTTP header names are case-insensitive. The
  agent failed deep inside a facilitator that had nothing to do with the
  endpoint it was talking to.

  `detectFacilitator` now recognises v2 before choosing a facilitator and
  refuses with a message naming the version. Interoperability is unchanged —
  still none — but the failure is legible instead of misleading.

- The file header claimed this facilitator made agents "interoperable with the
  wider x402 economy (Coinbase, Dexter, 69k+ agents)". It shipped in 1.8.1 and
  could not complete a single payment to any of them. It now describes what the
  implementation actually targets and how it differs from the live standard.

## @aifinpay/agent 1.4.0 · aifinpay-agent 1.2.0 — 2026-08-01

### Changed

- **B2BSplitter v1.2 on Polygon, Optimism, BOT Chain and XRPL EVM.** The
  entrypoint is now `payNative(bytes32 paymentId, address merchant, address
ipCreator, string memo)` and the contract rejects a paymentId it has already
  settled. Base and Unichain were not part of that rollout and still use
  `payMatic`, so the ABI is selected per chain rather than per release — sending
  v1.2 calldata to a v1.1 contract reverts with no useful reason.
- `paymentId` is derived deterministically from the quote's order id. Random ids
  would satisfy the contract while defeating the guard: the point is that the
  same order cannot be paid twice. A retry after a _reverted_ transaction is
  unaffected, since a revert settles nothing.
- A bridge may now send `splitter_version` alongside `splitter`; it takes
  precedence over the built-in registry, because the server knows what it just
  deployed. Absent, it is treated as 1.1.

### Fixed

- The registry shipped the superseded Polygon splitter `0xE34F…8440`, which v1.2
  replaced. Every address here was re-checked with `eth_getCode` on its own
  chain on 2026-08-01.

## @aifinpay/agent 1.3.3 · aifinpay-agent 1.1.3 — 2026-07-30

### Fixed

- **1.3.2 broke the default registry lookup it was meant to fix.** That release
  reordered the candidate paths to try `/providers` first, which is right for
  `api.aifinpay.io` but wrong for the Node SDK's default base of
  `https://aifinpay.io`, where `/providers` hits the single-page-app catch-all
  and returns **200 with HTML**. The fallback only advanced on a 404, so it
  accepted the HTML and failed inside `JSON.parse`. The Node default had in fact
  been working before 1.3.2; only the Python default (which points at
  `api.aifinpay.io/api/providers`, a genuine 404) was broken.
- `/api/providers` is now tried first — correct for the default base, and a wrong
  guess there is a clean 404 rather than a 200 of HTML — and a response is only
  accepted when it parses as JSON containing a `providers` array. A 200 that is
  not a registry document is treated as a miss and the next candidate is tried,
  so a proxy or SPA catch-all can no longer masquerade as the registry.
- Verified against production with both base URLs and with an explicit
  `registryUrl` pointed at the SPA path, which now fails with
  `200 but not JSON` instead of an opaque parse error.

## @aifinpay/agent 1.3.2 · aifinpay-agent 1.1.2 — 2026-07-30

### Fixed

- **Provider registry lookup 404'd against production**, so
  `agent.call({provider})` / `agent.call(provider=...)` could not resolve any
  provider through `api.aifinpay.io`. Both SDKs defaulted the registry to
  `https://api.aifinpay.io/api/providers`, but that host rewrites `^/(.*)` to
  `/api/$1`, so the request arrived as `/api/api/providers`. The registry lives
  at `/providers` there; a backend reached directly still serves it at
  `/api/providers`, so both are now tried, edge first. Only a `404` advances to
  the next candidate — any other status is the registry answering badly and is
  raised as-is rather than masked by a retry against a different path. An
  explicitly configured `registryUrl` / `AIFINPAY_REGISTRY_URL` is honoured
  exactly and never retried elsewhere.

## @aifinpay/agent 1.3.0 — 2026-07-16

### Added

- **Multi-EVM splitter settlement (native token, direct path)** —
  `AiFinPayAgent.call()` now settles `B2BSplitter.payMatic` on every
  chain in the new exported `SPLITTER_DEPLOYMENTS` registry: Polygon
  (default), Base, Optimism, Unichain, BOT Chain, XRPL EVM. All splitter
  addresses verified on-chain (`eth_getCode`) before inclusion. `payMatic`
  is the splitter's generic native-token entrypoint (POL/ETH/BOT/XRP) —
  there is still **no ERC-20/USDC settlement path**.
- `ChainId` widened (additive union) to `"solana" | SplitterChainName`;
  new exported types `SplitterChainName`, `SplitterDeployment`,
  `AnyEvmChainName`. `evmRpcUrls` now accepts overrides for the new
  chains (public RPC fallbacks built in).
- Safety: `call()` refuses a `pay_matic` challenge denominated for a
  different chain than the one routed; per-chain native-USD guard envs
  (`AIFINPAY_ETH_USD`, `AIFINPAY_BOT_USD`, `AIFINPAY_XRP_USD`;
  `AIFINPAY_MATIC_USD` kept for Polygon back-compat).

### Unchanged

- Solana settlement (`b2b_pay_with_split`) byte-identical.
- Backend-quoted invoice flow (`/api/b2b/pay-with-split`,
  `/api/b2b/quote-split`, MCP `pay_with_split` / `quote_split` tools)
  remains Polygon + Solana — backend constraint, documented in-code.
- Python SDK direct settlement remains Polygon + Solana.

## 1.0.0 — 2026-06-16

First stable release. The three packages graduate from alpha to a
semver-stable `1.0.0` on PyPI and npm under the default (`latest`) tag.

### Packages

- `aifinpay-agent` (Python) — `1.0.0`
- `@aifinpay/agent` (Node / TypeScript) — `1.0.0`
- `@aifinpay/mcp` (MCP server) — `1.0.0`

### Stable

- **Unified `AiFinPayAgent` surface** — chain-opaque `call({provider})`
  plus `openSession` / `balance` / `verify` / `deposit`. The legacy
  chain-aware `Agent` class stays exported and continues to work.
- **Non-custodial settlement** — the agent's private key never leaves
  the process; payment is a single atomic on-chain transaction.
- **Multi-chain** — Polygon + Solana mainnet, with the SDK selecting the
  funding path so callers don't hand-pick a chain.
- **Fee-on-top split** — `quote_split` / `pay_with_split` surface the
  merchant / protocol / referral breakdown before paying.
- **MCP server** — `@aifinpay/mcp` exposes the agent payment tools to
  MCP runtimes (Claude Code, Cursor, etc.).
- **Cross-chain helpers** — `bridgeQuote` / `bridgeExecute` /
  `bridgeWaitForArrival` over third-party bridges (funds never touch
  AiFinPay infra).

### Changed

- Install commands no longer require a prerelease tag:
  `pip install aifinpay-agent` and `npm install @aifinpay/agent`.
- All documentation, example endpoints, and contact email moved to the
  canonical `aifinpay.io` domain. The legacy `aifinpay.company` host is
  fully retired (DNS removed).

### Notes

- Semver guarantees apply from `1.0.0`: no breaking changes without a
  major bump; deprecations ship with a minor and a migration note.
