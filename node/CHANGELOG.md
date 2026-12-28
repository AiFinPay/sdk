# Changelog

## 4.1.1 — package author

The package author is AiFinPay instead of CoinSecurities (SECCO). No
code change since 4.1.0.

## 4.1.0 — Agent Passport client for `/v1/passports`

The Agent Passport helpers move to the backend's `/v1/passports` contract. The
previous helpers called `/api/agent/resolve/:id` and `/api/aifp3/*`, which no
backend serves, and checked a pinned issuer key against an `aifp3.passport.vnext`
seal.

Removed exports:

- Functions: `createAgentPassport`, `requestAgentPassportWalletBinding`,
  `confirmAgentPassportWalletBinding`, `verifyAgentPassportIssuerSignature`,
  `agentPassportWallet`.
- Types: `AgentPassportNetwork`, `AgentPassportWalletStatus`,
  `AgentPassportWalletBinding`, `AgentPassportIssuerProof`,
  `AgentPassportIdentity`, `AgentPassportWalletChallenge`.

Changed, same name:

- `resolveAgentPassport(identifier, options)` takes options (`baseUrl`,
  `fetch`, `now`, `jwks`, `verify`) instead of positional base URL and fetch,
  reads `GET /v1/passports/:identifier`, verifies `passport_token` against the
  issuer's JWKS and requires the view to agree with it; it returns
  `{ view, claims, verified }`.
- `issueAgentPassport({ holder, displayName?, username? }, options)` runs the
  challenge and signs only the message it rebuilt.
- `normalizeAgentPassportIdentifier` accepts `@username`, `AIFP-<digits>` and
  `agt_<32 hex>`; `aifp_agent_…` and bare usernames are refused.
- `AgentPassportError` is `(code, status, reason?)`; `code` is the backend's
  `error` or a client code, `status` the HTTP status or `0`.
- `getAgentHistory({ passport })` picks the passport's public wallet by chain
  family from a verified token; `AgentHistoryOptions.network` and
  `QuotaOptions.network` are typed `AgentHistoryNetwork`.
- Unchanged: `generateAgentPassportHolderKeypair`,
  `signAgentPassportHolderMessage`, `AgentPassportHolderKeypair`,
  `AgentPassportChainFamily`, `AgentPassportStatus`.

Added exports:

- Functions: `normalizeAgentPassportWallet`, `agentPassportRequestSignature`,
  `agentPassportIssueMessage`, `agentPassportBindWalletMessage`,
  `agentPassportRotateKeyMessage`, `verifyAgentPassportToken`,
  `findAgentPassportByWallet`, `getAgentPassport`, `getAgentPassportAddresses`,
  `updateAgentPassport`, `getAgentPassportToken`, `listAgentPassportEvents`,
  `bindAgentPassportWallet`, `revokeAgentPassportWallet`,
  `rotateAgentPassportHolderKey`, `agentPassportDeviceIdHash`,
  `validateAgentPassportDeviceManifest`, `minimalAgentPassportDeviceManifest`,
  `reportAgentPassportDevice`, `listAgentPassportDevices`.
- Types: `AgentPassportVerificationLevel`, `AgentPassportPublicView`,
  `AgentPassportView`, `AgentPassportWallet`, `AgentPassportBinding`,
  `AgentPassportTokenClaims`, `AgentPassportAuth`, `AgentPassportEvent`,
  `AgentPassportDeviceManifest`, `AgentPassportDeviceRecord`,
  `AgentPassportRequestOptions`, `AgentHistoryNetwork`.

Tests replay the backend's contract fixture
(`contract-fixtures/passport/`) and prove that a passport token is never
accepted as a payment receipt, nor a receipt as a passport token.

## 4.0.4 — dependency refresh: Aptos SDK 8

- `@aptos-labs/ts-sdk` moves to `^8.0.2` (was a 7.5.0 pin), `viem` to
  `^2.58.15`, `@noble/curves` to `^2.5.2` and `@noble/hashes` to `^2.5.1`;
  development tools move to the latest majors (vitest 5, TypeScript 7.1,
  `@types/node` 26). No source change besides `SDK_VERSION`; the suite passes
  with the same 1167 tests.

## 4.0.3 — `SDK_VERSION` matches the package

- `SDK_VERSION` and the User-Agent (`aifinpay-agent-node/4.0.3`) match
  `package.json` again. 4.0.2 (`@aifinpay/wallet` 2.1.2) shipped with
  `SDK_VERSION` `4.0.1`, so it sent `aifinpay-agent-node/4.0.1`.

## 4.0.1 — @aifinpay/deployments is a build-time dependency

- `@aifinpay/deployments` moves from `dependencies` to `devDependencies`. The
  SDK only reads it at build time to generate `src/generated/`; the published
  `dist/` never imports it, so installing `@aifinpay/agent` no longer pulls the
  registry package.
- The registry provenance gate (`scripts/check-registry-provenance.mjs`) reads
  `pnpm-lock.yaml` instead of the removed `package-lock.json`.
- `package.json` `files` no longer lists the nonexistent `package-lock.json`.

## 4.0.0 — v1.4 only; @solana/web3.js 3 and @noble 2

Breaking:

- Only splitter v1.4 is supported. Removed the v1.3 settlement client
  (`SettlementClient`, `executeSettlementInvoice`, `validateSettlementInvoice`,
  `validateTrustedSettlementRoutePin`, `verifySettlementRouteOnChain`,
  `SETTLEMENT_CHAIN_IDS`, `SETTLEMENT_EXPECTED_BPS` and their types), the v1.3
  route table (`SPLITTER_ROUTES`, `SPLITTER_GOVERNANCE`,
  `SPLITTER_REGISTRY_SOURCE`, `resolveSplitterRoute`,
  `resolveSettlingSplitterRoute`, their errors and types), and the v1.1/v1.2
  splitter table (`SPLITTER_DEPLOYMENTS`, `SplitterDeployment`,
  `SplitterChainName`, `paymentIdFor`).
- `fetchPaid` drops the `settlementPin` option. EVM native payments require
  `v14` authorization; recovery requires the original v1.4 call, and every
  receipt is verified against the issuer's keys.
- `AiFinPayAgent.settlementRoutes()` and `requestSettlementInvoice()` are
  removed. `call()` still passes free bridge responses through but never pays
  a bridge challenge.
- `resolveDeployment` and `resolveSolanaDeployment` accept `"v1.4"` or
  `"auto"` only and never fall back; `SolanaV12UnavailableError` is removed.
- `ChainId` and `AnyEvmChainName` are built from `PaymentChain`.
- Ethereum mainnet is no longer supported: removed from the bridge chains,
  `USDC_NATIVE` and the x402 facilitator (`eip155:1`, `ethereum`, `mainnet`).
- Remove `USDC_BRIDGED` (deprecated USDC.e) and x402 Base Sepolia support.
- Move to `@solana/web3.js` 3, `@noble/curves` 2 and `@noble/hashes` 2.
  `executeSolanaV14Settlement` takes a web3.js 3 `Keypair`.
- Removed the stubs that never worked: `AiFinPayAgent.verify()`, `deposit()`
  and `openSession()` always threw, and `reputation()` returned zeros. Their
  types `SessionHandle`, `SessionReceipt` and `ReputationSnapshot` are gone.
- Removed `Agent.reserveSeatInvoice()` and `Agent.payWithSplitInvoice()`,
  deprecated since 0.3.0, and the `Invoice` type. A provider in `session` mode
  is still refused by `call()`.

- `bridgeWaitForArrival` returns `BridgeArrival`, whose `status` adds
  `"partial"` and `"refunded"`. Before, a LiFi `DONE` result counted as
  delivered whatever its substatus. `DONE/REFUNDED`, where the funds went back
  to the sender on the source chain, and `DONE/PARTIAL`, where a different
  token arrived, both came back as `"done"`. Only `DONE/COMPLETED` is `"done"`
  now. Any other substatus throws instead of being taken as delivered.

Security:

- `bridgeExecute` signs only a transaction addressed to LiFi's router on the
  chain the wallet is on. The routers are pinned per chain id from LiFi's
  `/v1/chains` `diamondAddress`; Robinhood Chain's differs from the others. The
  old check, "the destination has code", let through `transfer(attacker, …)`
  sent to the token contract itself, because a token is a contract.
- `bridgeExecute` refuses to sign when the RPC cannot return the router's
  bytecode. Before, it skipped the check and signed.

Other changes:

- Bridge chains follow LiFi's `/v1/chains`: `EVM_CHAINS` and `USDC_NATIVE`
  add `unichain`, `arc` and `avalanche`, each with its registry USDC and
  pinned LiFi router. botchain, xrplevm and amoy are not LiFi chains and stay
  out.
- The `bridgeWaitForArrival` rate-limit message and comments follow LiFi's
  rate-limit docs: the 75-per-two-hours keyless limit applies to `/quote`, and
  `/status` is not on that list.
- Source is split into `config/`, `lib/`, `deployments/`, `settlement/`,
  `aifp1/`, `agent/` and `bridge/`; the large AIFP-1, agent and Aptos/NEAR
  modules are split by concern. The move itself changes no export of `.` or
  `./wallet`; only file paths inside `dist/` moved.
- `SettlementProtocolError` and `SettlementConfirmationPendingError` are still
  exported, now from their own module.
- Solana PDA derivation and recovery signature checks stay synchronous, so
  `solanaV14Pdas`, `associatedToken` and `assertPreparedSolanaV14Recovery`
  keep their signatures. Signed wire format, digests and settlement checks are
  unchanged.
- `bridgeQuote` converts `amount_usdc` with the source token's pinned
  decimals (BNB Chain USDC is 18, not 6) and refuses unpinned tokens.
- `USDC_NATIVE.robinhood` is optional; the registry pins no USDC there, and
  `bridgeQuote` now refuses instead of sending an undefined token.
- botchain is a supported network; its `@deprecated` tags are removed.
- `AgentPassportNetwork` adds `robinhood` and `arc`.
- Stablecoin addresses and bridge/x402 chain ids come from
  `@aifinpay/deployments`. `PAYMENT_CHAINS` default RPCs come from each
  chain's viem definition; chain ids stay independent pins checked against
  the registry.
- Token decimal pins are keyed by network and registry symbol instead of
  token address; `pinnedTokenDecimals` returns the same values for every
  registry asset.

## 3.0.2 — signed payment metadata types

- Add optional `payment` metadata types for verified crypto settlement, with exact base-unit amounts and Unix-second settlement timestamps. Existing receipt handling is unchanged.
- This is an additive SDK surface; it does not activate backend issuance, change metering authority, or add bearer-token replay protection.

## 3.0.1 — the paid-call report listens to the opt-out switches

- With the `telemetry` option unset, `AIFINPAY_TELEMETRY=off` (also `0`,
  `false`, `no`, any case) or `DO_NOT_TRACK=1` turns off the report to
  `/api/telemetry`, the same switches `@aifinpay/analytics` reads;
  `AIFINPAY_TELEMETRY=on` keeps it on. An explicit `telemetry: true` or `false`
  wins over the environment. The payload is unchanged.
- The README names what the report sends, where, and how to turn it off.

## 3.0.0 — wallet 2.0.0

Breaking, through the re-exported wallet API only. Agent derivation,
addresses and payments are unchanged.

- `@aifinpay/agent` depends on `@aifinpay/wallet` 2.0.0, and the wallet API it
  re-exports follows that release: use `w.<chain>.address`,
  `w.<chain>.exportPrivateKey()` and `exportSeed()` instead of the flat
  `*Address` fields and `keys`. `walletFromSolanaSecret`, `derivationMode`,
  `DerivationMode`, `WalletKeys` and Casper derivation are no longer exported.
- The agent's own `fromSolanaSecret` and Solana handling are unchanged.

## 2.18.0 — the SDK names its version

- AIFP-1 requests (merchant, `/v1/quote`, `/v1/pay`, the issuer's keys), the
  low-level `Agent` and history, quota and passport lookups send
  `User-Agent: aifinpay-agent-node/<version>` (`SDK_USER_AGENT`, `SDK_VERSION`).
  The low-level `Agent` sent a fixed `0.3.0`, and AIFP-1 requests sent none. A
  caller's own `User-Agent` on the merchant request is kept, with the SDK's
  appended once.
- `onFlowEvent` on the AIFP-1 fetch options reports the receipt cache, the 402
  challenge and a refused `/v1/quote` or `/v1/pay`, with no URL, address or id.
  A throw from it is ignored.

## 2.17.1 — Tron deployment metadata

- `TRON_V14_DEPLOYMENTS` (and `TRON_V14_DEPLOYMENTS_SOURCE`) export the Tron v1.4
  splitter records from `@aifinpay/deployments` 2.2.0, generated and validated
  like the Aptos and NEAR tables. Metadata only: the SDK has no Tron executor,
  so no Tron payment route is added.

## 2.17.0 — the paying wallet signs every EVM quote

- Every EVM `/v1/quote` carries a `quote_authorization` (`payer`, random `nonce`,
  `expires_at`, EIP-191 `signature`) over the statement the backend rebuilds;
  `evmQuoteAuthorizationMessage` builds it. `signPaymentAuthorization` signs it
  before any payment authorization. Solana and account-chain quotes are unchanged.
- Each signed nonce reserves budget, so a transport failure, a 5xx or an unreadable
  200 resends the same signed request, at most three times in all. Only a 410
  `evm_quote_authorization_expired` is signed again, once. A 409, 403 or any other
  4xx refuses at once.

## 2.16.0 — the AIFP-1 fee comes from the quote

- The AIFP-1 protocol fee is read from the quote (`fee_bps`, `fee_policy.treasury_bps`)
  instead of being fixed at 100 bps. Both must agree, be a whole number of bps
  and stay within the contract cap; the merchant and treasury legs must match
  that fee, and the live v1.4 route profile on EVM, Solana, Aptos and NEAR must
  carry the same fee. A quote that states no usable fee is refused.
  `executeV14Settlement` takes `expectedFeeBps`, `prepareSolanaV14Settlement`
  takes `expectedFeeBps`; the v1.3 executor is unchanged.

## 2.15.0 — native APT and NEAR payments

- `fetchPaid` pays native APT and NEAR through an explicit `accountV14`
  authorization: family, environment, network, RPC URL, fee budget and a durable
  `onPrepared`. A wallet without it behaves as before.
- The server's settlement call is checked against the pinned registry, the quote
  and live chain state before signing. A mismatch refuses.
- The signed transaction is journaled before the only broadcast.
  `recoverPaidPayment` retries `/v1/pay` with the same transaction and sends nothing.
  A revert proven on chain raises `Aifp1AccountRevertedError` and debits only the fee. Payments need a durable spend ledger.
- New `aptosAddress` and `nearAddress` on `AiFinPayAgent`. Python and MCP do not
  have this yet.

## 2.14.1 — a payer that reads a gate's answers as the gate does

- A gate set to read case literally refusing another spelling no longer costs the
  batch: it stays good for its own spelling, and the other page is bought once.
- `%3F` and `%23` stay escaped when a page is compared and a character outside ASCII
  reads as its escape, as in `@aifinpay/gate` 0.10.1. A direct 402 for the page before
  an escaped mark can be paid.
- A batch for `/paid/` opens `/paid`, as a gate from `@aifinpay/gate` 0.9.1 reads it.
  It settled again on every read of the section page.
- A URL in another case or spelling matches its pattern the way a gate from 0.10
  reads it, so `/Articles/x` under `/articles/*` can be paid, and a held batch is
  found for it.
- A request with a receipt names the account that paid, whatever `agentId` says, and
  the cache keeps batches per payer. A custom `agentId` got a 403 from a gate that
  binds the receipt, the batch was evicted, and the next call settled again.

## 2.14.0 — the default batch is the minimum the 402 advertises

- `fetchPaid` without `units` buys the smallest batch the 402 states: `min_units`
  billing units, or `min_requests` × `unit_weight` (`@aifinpay/gate`, the
  backend gate). Previously it always bought about $0.10.
- A 402 without a minimum (the hosted gateway) buys $0.02 worth at
  `base_unit_price_usd`, 40 units at $0.0005; without a price, 40 units.
- A server whose minimum is higher still answers `/v1/quote` with 400 naming
  it; nothing is signed or paid.

## 2.13.0 — an already-paid purchase is a typed outcome

- Within a minute of a settled purchase, `/v1/quote` answers the same payer and
  resource with `active_receipt` (the existing `receipt_id`, `tx_ref`, `chain`,
  `settled_at`) instead of a quote, so a retry cannot buy twice. `fetchPaid`
  threw "POST /v1/quote → 200 without a quote_id" for it. It now throws
  `Aifp1ActiveReceiptError` (`code: "AIFP1_ACTIVE_RECEIPT"`, a subclass of
  `Aifp1QuoteError`) with `receiptId`, `txRef`, `chain`, `merchantId`,
  `resource` and `settledAt`. Nothing is quoted, signed or paid; recover the
  receipt with `recoverPaidPayment` and the recovery saved for `txRef`.

## 2.12.4 — Arc Testnet receipts

- The default Arc Testnet RPC (`rpc.blockdaemon.testnet.arc.io`) kept answering
  a receipt query with the first `null` it served for that transaction, for
  minutes after it was mined, so every Arc Testnet purchase ended in
  `V14_APPROVAL_PENDING` or "payment broadcast; recover…" although it had
  succeeded. The default is now `rpc.drpc.testnet.arc.io`.

## 2.12.3 — Solana recovery in a new process

- `recoverPaidPayment` for a Solana payment read the in-memory ledger when no
  daily cap was set, while `fetchPaid` had reserved the purchase in the durable
  file ledger. Recovery from a new process (the documented path after
  `SOLANA_V14_PENDING`) therefore failed with "Recovery disagrees with the
  original spending reservation" and no receipt was issued. It now opens the
  same durable ledger.

## 2.12.2 — existing Solana payer nonce accounts

- The deployed Solana splitter stores 0 in `PayerNonce.bump`. The pre-payment
  check required the stored byte to equal the PDA bump, so after a payer's
  first settlement every later Solana payment was refused with "Solana payer
  nonce mismatch". The account is still read at its derived address and
  checked for owner, discriminator, length, payer and nonce.

## 2.12.1 — expired Solana admissions that no longer verify

- A Solana quote admission that expired without being reserved is now closed
  even when its quote no longer verifies (`SOLANA_V14_INVALID`). Such a quote
  was never signed or sent, but the failed check left the admission open and
  every later Solana payment from that state directory was refused.

## 2.11.2 — Arc splitter getters

- The splitter on Arc and Arc Testnet uses the linted ABI published in
  `@aifinpay/deployments` 2.1.3, where the satellite getters are
  `TOKEN_LIST()` and `PROFILES()`. The pre-payment deployment check read
  `tokenList()` / `profiles()` everywhere, so every Arc payment was refused
  before signing. Those names are now read only on the splitters deployed
  before the linted ABI; Arc and every later EVM deployment use the upper-case
  getters.
- `@aifinpay/deployments` 2.1.3.

## 2.11.1 — Solana RPC URLs without a path

- The payment HTTP transport compared `response.url` to the request URL as
  strings. fetch reports `https://host` as `https://host/`, so a Solana RPC
  configured without a trailing slash (`https://api.devnet.solana.com`) was
  refused as a redirect (`redirect_refused`), breaking `balance` and Solana
  payments. The URLs are now compared after parsing; a real redirect is still
  refused.

## 2.11.0 — BOT Chain (USDT only)

- `PAYMENT_CHAINS` gains `botchain` (677), marked `noNativePayment`: BOT pays
  gas but has no USD price, so `v14.asset` must be the pinned stablecoin
  (`"USDT"`). An omitted asset or `"BOT"` is refused before any quote, and the
  executor refuses `settleNative` there.
- The generator no longer refuses the BOT Chain v1.4 record, so
  `resolveDeployment` resolves it to v1.4 (the v1.2 record stays for legacy
  callers).
- `nativePayable(descriptor)` is exported: false on `stablecoinOnly` and
  `noNativePayment` chains.
- The `@deprecated` tags on the `botchain` chain export are removed.

## 2.10.0 — Arc and Arc Testnet (USDC only); Solana records enabled

- `@aifinpay/deployments` is pinned to exactly 2.1.0 (what the backend pins).
  It drops `status`/`disabledReason`; the generator derives `status` from
  `settlementEnabled` so settlement still requires `status: "enabled"`.
- Solana mainnet and devnet v1.4 now resolve enabled (founder decision ADR-007,
  single-key upgrade authority accepted). All Solana payment checks are unchanged.
- `PAYMENT_CHAINS` gains `arc` (5042) and `arctestnet` (5042002), marked
  `stablecoinOnly`. Arc's gas token is native USDC, an 18-decimal view of the
  6-decimal ERC-20 at `0x3600…0000`, so Arc is paid only through that token:
  `v14.asset` is required, `"USDC"` always takes the token path (exact approval,
  `settleStable`, no value), and the executor refuses `settleNative` there.
  EURC is in the registry but not offered (USD quotes price a token 1:1).
- On a stablecoin-only chain the balance check counts gas and the gross against
  the same USDC balance, so a wallet holding exactly the gross is refused before
  the approval spends gas.
- A testnet chain (`arctestnet`) accepts only `network_mode: "test"` quotes and
  every other EVM chain only live ones. `arctestnet` resolves only under the dev
  environment (`V14_DEV_NETWORKS` is now generated: amoy, arctestnet).
- A native quote whose signed call names a token is refused before budget is
  reserved (it was refused later, by the executor).
- `arc` and `arcTestnet` viem chains are exported; viem below 2.4x lacks them.
- The registry's v1.3 Amoy routes are disabled in 2.1.0; testnet opt-in cannot
  re-enable them. BOT Chain is enabled in 2.1.0 but stays outside the SDK.

## 2.9.0 — `codex` as an AI client

- `AGENT_FRAMEWORKS` gains `codex`, so an agent running in OpenAI Codex can
  send `AIFP-Agent-Framework: codex`. The MCP server maps Codex's
  `clientInfo.name` (`codex-mcp-client`) to it; Codex is not ChatGPT. No other
  value, validation or request changes.

## 2.8.0 — name the AI client that pays

- New `framework` option (`AgentOptions`, so also `AiFinPayAgentOptions`). When
  set, the first request that may answer 402, `/v1/quote`, `/v1/pay`, the paid
  retry, the generic x402 `pay()` and every other request carrying the SDK
  user-agent send `AIFP-Agent-Framework: <value>`. Unset sends no header.
- Accepted values are exported as `AGENT_FRAMEWORKS` (type `AgentFramework`):
  `chatgpt`, `claude`, `perplexity`, `gemini`, `cursor`, `openai-agents`,
  `windsurf`, `custom`. Anything else throws `AiFinPayError` at construction.
- `fetchPaid` and `recoverPaidPayment` take a per-call `framework` that replaces
  the agent's own, validated the same way, before any request.
- `Agent.pay()` now replaces a caller's own `User-Agent` / `AIFP-Agent-Framework`
  header in any letter case instead of sending both values.
- `fromEnvironment` reports an invalid `framework` as such, not as an invalid
  wallet.
- No payment, fee, receipt or settlement change.

## 2.7.0 — gateway sites keep the merchant they were first paid as

- `fetchPaid` pins each gateway site (origin + slug) to the merchant it was
  first paid as, before any money moves. A 402 naming another merchant for
  that site throws `Aifp1MerchantChangedError` before any quote request.
  `allowMerchantChange: true` or `expectedMerchantId` allows a change for one
  call, and paying re-pins the site. `expectedMerchantId` also refuses any
  other merchant on an unpinned site.
- Pins are durable: `AiFinPayAgent` keeps one owner-only file per site under
  `~/.aifinpay/merchant-pins` (or `AIFINPAY_STATE_DIR`). Override with the
  `merchantPins` option (`Aifp1MerchantPinStore`; `MemoryMerchantPinStore` and
  `FileMerchantPinStore` are exported). A bare `Aifp1ReceiptCache` keeps pins
  in memory. An unreadable pin, or one that cannot be written, refuses payment.
- `410 {"error":"gateway_retired"}` throws `Aifp1GatewayRetiredError` after one
  request, with no quote or retry; held batches are kept.

## 2.6.6 — rebuild with TypeScript 7

- No API change. Built with TypeScript 7; the published type declarations and
  development dependencies differ from 2.6.4, so the version moves with them.

## 2.6.5 — documentation refresh

- Remove transient release and deployment snapshots from package documentation;
  direct readers to registry, capability and runtime evidence.

## 2.6.4 — use the standalone wallet package

- Delegate wallet functionality to `@aifinpay/wallet` 1.5.0, including its
  standard Solana derivation, recovery helpers, derivation options and CLI API.

## 2.6.3 — per-domain indexed wallet derivation

- Add optional `derivationIndex` to `AiFinPayAgent.fromSeed`. Indexed Solana,
  EVM and Casper keys append the decimal index after their respective domain
  NUL separator before hashing; calls without an index keep their existing keys.

## 2.6.2 — programmatic external EVM transaction signer

- Accept a viem `WalletClient` in `AiFinPayAgent` and route EVM transaction
  signing through its `LocalAccount`; v1.4 persists signed bytes and broadcasts
  them through the selected RPC. JSON-RPC/send-only accounts are refused.
- Require a valid account, signing/transaction actions, and a chain matching
  the active payment rail.
- Export the `EvmWalletClient` host type. No provider-specific dependency or
  browser runtime is added.

## 2.6.1

- External wallet adapters with no new dependencies: `eip1193Wallet` wraps
  any EIP-1193 provider (MetaMask, Coinbase Wallet, Rabby, WalletConnect —
  address via `eth_requestAccounts`, messages via `personal_sign`, typed
  data via `eth_signTypedData_v4`), and `viemWalletClientWallet` wraps any
  viem `WalletClient` with an account (Privy, Crossmint, ZeroDev, Coinbase
  Smart Wallet, custom transports). Both satisfy the `AgentWallet` interface
  and inject via `evmWallet`. Server-side vendor SDKs (CDP server wallets,
  Circle) stay out of scope: they need vendor credentials the SDK must not
  hold. Stacks on the unreleased 2.3.1 below.
- Add optional call-scoped reportingToken to AIFP-1 quote negotiation and
  Agent.quoteSplit. Fixed canonical first-party quote endpoints only, header
  transport with redirects stopped; malformed tokens lose attribution.
- Preserve original payment/auth/access results, request counts and recovery
  semantics. Tokens never enter payment authorization, budget or recovery
  records. No dependency changes, network activation or publication.

## 2.6.0

- Inject an external EVM signer with the `evmWallet` option (`Agent` and
  `AiFinPayAgent`): the `AgentWallet` interface pins `address`, `signMessage`
  and `signTypedData` with no balance or send surface, so any viem
  `LocalAccount` satisfies it structurally and the SDK never has to hold the
  key. `evmPrivateKeyWallet` is the self-custodial EVM adapter, identical to
  the key `evmPrivateKey` already built internally. Stacks on the unreleased
  2.3.0 Base support below.

## 2.5.1 — deployment registry provenance refresh

- Refresh the v1.4 deployment source to the `@aifinpay/deployments` 1.1.4
  registry while preserving the selected nine-mainnet cohort, Polygon token
  allowlist and disabled Solana deployments.

The 2.5.0 source build now clears its literal generated `dist/` before TypeScript
compilation, including pretest/prepublication builds, so retired modules cannot
remain in the package.

## 2.5.0 — Solana v1.4 source candidate

- Persist zero-debit quote authorization before POST, replay exact bytes after
  timeout/restart, and atomically adopt into the shared monetary reservation.
  Narrow proof-bound local terminal outcomes never refund server policy caps.
- Validate public Solana wallet identity and conserved unit quota; preserve partial
  retained-history coverage and nullable shared costs. Explicit balance cluster
  verifies genesis/mint and excludes devnet test assets from aggregate USD.

- Add owner-selected SOL/SPL preflight, signed-byte journaling, shared caps and same-signature receipt recovery. Canonical disabled deployments remain unavailable; this source candidate is not activated or published.
- Validate pinned IDL/quote/account layouts, fresh config/profile/mint/nonce evidence,
  request-bound Ed25519 quote authorization and the exact final unsigned simulation.
  Fees and all missing nonce/ATA rent count against the independent owner cap.
- Add cluster/program-bound receipt verification and public history/quota with
  case-preserved Solana keys and redacted bearer receipts.
- Canonical finalized failure reconciles a proven fee once at the ledger-bound
  admission rate/time, keeps an immutable failed ID and survives crash/restart.
  Incomplete proof preserves the full reserve; recovery never resends or refunds success.

## 2.4.0 — source candidate, unreleased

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
- Harden public FileSpendLedger: malformed/unreadable state refuses payment,
  unknown reservations never expire and locks are never stolen by age. Private
  atomic fsynced writes preserve legacy entries. Additive bound preparation,
  recovery and completion hooks keep unresolved access blocked across rails and
  commit recovered spend once. Retain completed reconciliation identities after
  the daily window without counting old debits. Old custom capped v1.4 adapters
  require the hooks; reconcile pending state before an SDK downgrade.
- Accept the real backend's verified USDC.E/USDE receipts with exact signed
  response and purchase bindings. Add read-only signed-byte recovery validation
  that permits historical quote expiry and checks original chain/payer/target/call.
- No deployment pins, flags, ABI, economics, route profiles or production activation
  change. Network deployment/receipt/indexing and paid acceptance remain required.
- Release order: Node2.4.0 publication, MCP published dependency/lock refresh and
  standalone CI, then MCP2.6.0. Existing registry lock is preserved; source-packed
  integration verifies the candidate. Python2.4.0 publishes independently after review.

## 2.3.2

- README only: native auth is documented as the v2 request-bound signature;
  chain and release wording match the source. No code change.

## 2.3.1

- `fetchRegistry`, `register`, `unregister`, `search` and the network nonce use
  the configured `fetchImpl` instead of global `fetch`.
- Export the `AuthRequestContext` type and `SettlementHttpError`.
- See `docs/sdk-parity.md` for the Node/Python comparison.

## 2.3.0

- Add explicitly selected Base ETH/USDC AIFP-1 payments with `v14.chain: "base"`.
  Polygon remains the default; quotes cannot select a network or replace pinned
  tokens, deployment/runtime, signer, EIP-712 domain, or profile checks.
- Bind receipt verification and recovery journals to the authorized chain. Old
  journals without a chain remain Polygon-only. Verified merchant access remains
  reusable across payment-chain preferences without another payment.
- Include buffered Base L1 data and operator fees in approval/settlement fee and
  balance preflight. Missing oracle estimates block signing. This is an estimated
  fee budget; EIP-1559 cannot cap inclusion-time L1/operator fees.

See the repository [CHANGELOG](../CHANGELOG.md) for previous releases.
