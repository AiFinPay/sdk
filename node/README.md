# @aifinpay/agent (Node / TypeScript)

The signed AIFP-1 `fetchPaid` flow supports owner-selected v1.4 payment chains.
Polygon is the default; select another chain explicitly with `v14.chain`.
Client descriptors are not production approval: payment availability is
determined by the installed deployment registry, runtime verification and
backend/merchant capabilities. Runtime, signer, token, RPC-chain and current
profile checks remain mandatory, along with a durable pre-broadcast journal and
explicit native gas budget. Source builds and tests do not establish live
payment acceptance.

Native purchases require a fresh independent `nativeUsdPrice` for POL, ETH, AVAX,
BNB or XRP on the selected chain. Stablecoins use an independently pinned token
address and decimals. USD micro-units remain unchanged; `token_settlement` binds
exact6/18-decimal token units and every gross-inclusive leg to the signed gross
and exact approval.18-decimal tokens require this metadata; legacy6-decimal
quotes remain accepted. Inspect current assets through the SDK capability API
and installed deployment registry.

`maxGasWei` covers approval plus settlement. OP chains (Base/Optimism/Unichain)
include buffered L1/operator estimates; Nitro (Arbitrum/Robinhood) already includes
parent-data gas in the RPC estimate, so it is counted once. Unavailable OP fees
block signing. These are preflight estimates, not inclusion-time guarantees.
Current admin profiles remain mutable; receipt and recovery policy is unchanged.
See [payment configuration and recovery](./PAYMENT_RECEIPTS.md).

### Aptos and NEAR deployment support

The Node SDK generates typed Aptos and NEAR deployment pins from the installed
`@aifinpay/deployments` package. Wallet derivation and Agent Passport already
provide identifiers for both families. Select deployment metadata explicitly:

```ts
import { getAptosDeployment, getNearDeployment, resolveAptosDeployment } from "@aifinpay/agent";

const aptos = getAptosDeployment({ environment: "prod", network: "mainnet" });
const near = getNearDeployment({ environment: "dev", network: "testnet" });
// Selection additionally requires settlementEnabled in the packaged record.
const selected = resolveAptosDeployment({ environment: "prod", network: "mainnet", version: "v1.4" });
```

`get*Deployment` permits read-only inspection of disabled records.
`resolveAptosDeployment` and `resolveNearDeployment` reject disabled records,
unknown networks, environment mismatches, and unsupported versions; no legacy
fallback or default network is selected. Aptos pins include module hashes, the
referenced ABI digest, and per-network source provenance. NEAR pins include the
account and WASM hash; council membership is not treated as governance authority.
See the [Aptos](../deployments/registry/splitter/aptos/README.md) and
[NEAR](../deployments/registry/splitter/near/README.md) registry guides.

These resolvers read packaged metadata, not current chain state. Neither family is
an EVM `v14.chain`.

### Paying on Aptos and NEAR

`fetchPaid` settles native APT and NEAR only through an explicit `accountV14`
authorization. It excludes `v14` and `solanaV14`, and nothing in it has a default:

```ts
await agent.fetchPaid(
  url,
  {},
  {
    accountV14: {
      family: "aptos", // or "near"
      environment: "dev",
      network: "testnet",
      rpcUrl: ownNodeUrl,
      maxFeeUnits: 1_000_000n, // octas, or yoctoNEAR on NEAR
      onPrepared: (payment) => saveDurably(payment),
    },
    nativeUsdPrice: () => independentUsdPrice(), // gross and fee are budgeted at this rate
    maxAmountUsd: 0.5,
  }
);
```

The payer is the agent's `aptosAddress` or `nearAddress`, derived as in
`@aifinpay/wallet`, and the account must be funded there. Both need the recovery
seed: an agent built with `fromSolanaSecret` refuses them. A selected deployment
must be enabled in the installed registry, so a disabled record refuses.

Before signing, the SDK treats the quote server as untrusted: the call must match
the pinned contract, network and code hash, this wallet, the quoted payout
destination and native total, the gross-inclusive split at the quote's fee, the route, the expiry
and the quote id. It then reads through `rpcUrl`: network, live code hash, pause
state, quote signer, route economics, treasury and payer nonce. Aptos simulates the
exact transaction; `maxFeeUnits` caps `max_gas_amount * gas_unit_price`. NEAR has no
simulation, so `maxFeeUnits` caps the attached gas at the current gas price, a
pre-flight bound rather than a consensus cap; unused gas is refunded.

`onPrepared` receives the signed transaction and its hash before the only broadcast;
if it throws, nothing is sent. Pass a saved payment to `recoverPaidPayment` with
`{ accountEnvironment, accountNetwork, accountRpcUrl }` to retry `/v1/pay` with the
same transaction. Recovery never sends a transaction. A transaction that reverted
raises `Aifp1AccountRevertedError`, debits only its fee and must not be retried with
the same quote. On NEAR a failed payout after the call succeeded stays an
`Aifp1PayError`, because funds may be partly paid; recover it, do not buy again.
A failure that the SDK cannot prove left the funds with the payer is held the same
way, so its reservation stays.

Every account payment holds a reservation in a durable spend ledger, with or
without `daily_usd`. While a purchase of the same merchant, scope and resource by
this wallet is unresolved, a new one refuses with "Unresolved purchase", in this
process and after a restart. An agent's own file ledger is used unless you pass a
`spendLedger`; `MemorySpendLedger` refuses, and a custom ledger must be durable.

A transaction that never lands keeps its reservation: the SDK has no resolver yet,
so the purchase stays blocked until the owner reconciles the journal. The same holds
for a crash after the reservation and before signing, where no transaction exists.

### Stablecoin-only chains

On a `stablecoinOnly` chain (Arc) the gas token is the pinned stablecoin itself:
set `v14.asset` to it, `maxGasWei` is in its 18-decimal native units, and gas
and the gross are checked against one balance. A testnet chain accepts only
`network_mode: "test"` quotes. On a `noNativePayment` chain (BOT Chain) the
native token pays gas only and has no price, so `v14.asset` must name its
pinned stablecoin.

The `solanaV14` option provides owner-selected paid access for SOL and classic
SPL assets. Network and environment, local Ed25519 payer,
independently sourced SOL/USD and `maxFeeLamports` (transaction fees **plus all
nonce/ATA rent**) are separate from EVM options. `v14` and `solanaV14` together
are rejected. Availability is checked against the installed deployment
registry and runtime/backend policy; application configuration cannot override
an unavailable route.

The exact 216-byte quote and 297-byte instruction follow the packaged pinned IDL.
Fresh genesis/config/profile/mint/nonce/account evidence and unsigned final-message
simulation precede budget reservation and local signing. Signed bytes are saved
before the single send. Unknown signature outcomes never expire or authorize a
replacement transaction. A canonical finalized failure retains only its proven
fee debit; missing proof retains the full reservation. Public history/quota
select Solana cluster explicitly and never expose bearer receipts.

### Link the agent to its owner's dashboard

At https://dash.aifinpay.io → My Agents → Add agent by address the owner gets a
challenge. Sign it and hand back the signature:

```ts
const signature = await agent.signDashboardClaim(challenge);
```

`signDashboardClaim` signs only `AiFinPay-claim:polygon:<this address>:<nonce>`
and refuses any other text. The owner then sees the agent's balance, payments
and receipts.

The accepted v1.4 contract model allows administrators to change profile fees
and treasury. Preflight verifies current values; it does not make them immutable.
See [receipt configuration and recovery](./PAYMENT_RECEIPTS.md).

Non-custodial payment client for autonomous AI agents on
[AiFinPay](https://aifinpay.io). AIFP-1 is gross-inclusive: payer total equals
the quote. A protocol fee is included in the quoted price; each quote and the
on-chain transaction show the exact split between the merchant and the
protocol, and creator/referral receives 0%. AIFP-2/x402 currently charges 0% at the protocol layer. Legacy
`/api/b2b` split-invoice methods are retired. Only splitter v1.4 is supported:
payments go through `fetchPaid` with a backend-signed v1.4 quote, and
`call()` never pays a bridge challenge. A matching runtime value alone is not
production approval;
use the installed registry, capability APIs, executor tests and CI as evidence,
and do not bypass runtime checks.

The Ed25519 keypair is generated locally with `tweetnacl` and never leaves
your process. The SDK only sends a one-time SHA-256 + Ed25519 signature in
the `x-signature` header to authenticate against AiFinPay-protected endpoints.

## Install

Install the published stable package:

```bash
npm install @aifinpay/agent
```

Or build this source checkout:

```bash
# From the SDK repository root
cd node
pnpm install --frozen-lockfile
npm run build
npm pack
```

Install the resulting tarball in your application:

```bash
npm install /absolute/path/to/sdk/node/aifinpay-agent-<version>.tgz
```

## Quick start

Load the wallet you already configured before sharing a deposit address:

```ts
import { AiFinPayAgent } from "@aifinpay/agent";

const agent = await AiFinPayAgent.fromEnvironment();
console.log({ evm: agent.evmAddress, solana: agent.solanaAddress });
```

`fromEnvironment()` is a **load-only** Node API. It selects one identity in
this order, matching MCP:

1. `SEED_HASH`: a 32-byte seed encoded as 64 hex characters, optionally `0x` prefixed.
2. `./aifinpay/agents.json` relative to the process working directory. Set
   `AIFINPAY_AGENTS_FILE` for another path and `AIFINPAY_AGENT_ID` when selecting
   from multiple records (`{"agents":[{"id":"crawler","seed_hash":"…"}]}`).
3. `AIFINPAY_AGENT_SECRET`: an existing base58 Solana secret.
4. `~/.aifinpay/agent.json`, or `AIFINPAY_HOME/agent.json`: the existing MCP
   keystore. Encrypted keystores require `AIFINPAY_WALLET_PASSPHRASE`.

The loader never creates or overwrites a wallet, prints its keys, or calls the
network. Missing configuration, an invalid seed, an ambiguous project file or
a decryption failure throws instead of selecting a new wallet. Load any `.env`
through your runtime before calling it; this API reads `process.env` and does
not read `.env` files. `SEED_HEX` is not an alias for `SEED_HASH`. Keep private
inputs and wallet files out of chats, logs and version control.

The same configured inputs restore the same addresses after a process restart.
An explicit `evmPrivateKey` option overrides the derived EVM identity; retain
that separate key as well to recover the imported wallet. Loading a wallet
does not by itself pay for anything; paid execution goes through `fetchPaid`
and its checks.

`AiFinPayAgent.fromSeed(seed, { derivationIndex })` deterministically selects a
child wallet. Each chain uses its own versioned domain, followed by the
decimal UTF-8 index after the domain's NUL separator and then the recovery
seed. Omitting `derivationIndex` preserves existing addresses.

`AiFinPayAgent.new()` and `Agent.new()` intentionally create a fresh ephemeral
wallet each time. They do not load existing environment variables or keystores
and do not persist their generated keys. Use them only when you deliberately
need a new identity and will store its recovery material privately before
funding it. Never rerun `new()` to recover an existing funded address.

## Loading an existing keypair

```ts
import { Agent } from "@aifinpay/agent";

// from solana-keygen JSON file (Node only)
const agent = await Agent.fromKeypairFile("./agent-wallet.json");

// from base58 secret string (works in browser too)
const agent2 = Agent.fromSecretB58("3RvZm7Gw...");
```

## Inject an external EVM signer

`Agent.new()` and `AiFinPayAgent.fromSeed()` derive the EVM identity from the
agent seed. To keep the key outside the SDK — an in-house signer, a
hardware-backed key, or a future vendor adapter — inject any wallet matching
the `AgentWallet` interface via `evmWallet` (any viem `LocalAccount`
qualifies structurally):

```ts
import { Agent, evmPrivateKeyWallet } from "@aifinpay/agent";

// self-custodial default: the same key `evmPrivateKey` builds internally
const agent = Agent.new({ evmWallet: evmPrivateKeyWallet("0x…") });
```

Two zero-dependency adapters cover the rest of the wallet market through the
same interface:

```ts
import { eip1193Wallet, viemWalletClientWallet } from "@aifinpay/agent";

// MetaMask and any generic EVM browser wallet (async: reads the address
// via eth_requestAccounts)
const injected = Agent.new({ evmWallet: await eip1193Wallet(window.ethereum) });

// Privy, Crossmint, ZeroDev, Coinbase Smart Wallet, custom transports —
// anything that hands out a viem WalletClient with an account
const embedded = Agent.new({ evmWallet: viemWalletClientWallet(walletClient) });
```

Server-side vendor SDKs (Coinbase CDP server wallets, Circle) are out of
scope: they need vendor API credentials, which the SDK must not hold.

`AgentWallet` is `address` plus `signMessage`/`signTypedData`; it is sufficient
for message-based x402 authorization. `AiFinPayAgent` also accepts
`evmWalletClient` for EVM on-chain flows, using that exact viem client for
signing. Its account must be a viem `LocalAccount` with `signTransaction`:
v1.4 signs and journals exact raw bytes before the SDK broadcasts them through
the independently selected chain RPC for recovery. JSON-RPC/send-only and
smart-account clients are refused for this flow. The client must be configured
for the selected chain. This option cannot be combined with `evmWallet` or
`evmPrivateKey`. The MCP programmatic integration uses the same option; its
local identity continues to provide Solana identity and signing.

## How x402 auth works under the hood

`Agent.pay(url)` (and `get`/`post`/`request`) handles an AiFinPay-native 402
with request-bound auth (version 2). For a gated request the SDK:

1. sends the request without credentials; the 402 body carries a one-time
   `x-nonce`, its expiry `x-nonce-expires-at`, `x-aifinpay-auth-version: 2`
   and the SHA-256 of the request body it was issued for;
2. refuses to sign unless the request went to the origin configured as the
   agent's `baseUrl`, the response came from that origin, and the body digest
   matches the body it sent;
3. signs, with Ed25519, the SHA-256 of
   `JSON.stringify(["AiFinPay-x402", "v2", nonce, pubkey, origin, METHOD, path+query, bodySha256, expiresAt])`
   and base58-encodes the signature;
4. retries the original request with headers:
   - `x-agent-pubkey: <base58 pubkey>`
   - `x-nonce: <nonce>`
   - `x-signature: <base58 sig>`
   - `x-aifinpay-auth-version: 2`

The server verifies the signature, consumes the nonce, checks the agent has a
live Seat PDA on-chain, and serves the resource. The retired v1 format
(`GET /nonce`, `SHA-256("AiFinPay-x402:{nonce}:{pubkey}")`) is refused, and
`Agent.authHeaders()` throws.

## Privacy

- **The server never sees your private key.** Period.
- Nonces are consumed on use; replay-resistant.
- Payments settle on public chains — the explicitly selected EVM network — and are visible on-chain.

### Paid-call report (on unless turned off)

`AiFinPayAgent` reports its calls to AiFinPay so the agent's owner can see the
agent's paid calls in the dashboard. It sends one `POST ${baseUrl}/api/telemetry`
(default base URL `https://aifinpay.io`) with a JSON body:

- after a paid `fetchPaid`: `agent_id` (the agent's Solana address, `agent.id`),
  `kind: "aifp1"`, `merchant` (the merchant id), `chain`, `cost` (the amount paid
  in USD), `tx` (the transaction hash) and `ts` (a timestamp);
- after a `call()` whose bridge answered without asking for payment: `agent_id`,
  `kind: "call"`, `provider`, `chain`, `cost` (the call's `cost` option, else
  the provider's listed price), `free: true` and `ts`.

Nothing else is in the body. The request does not wait for an answer and its
failure never changes the call. Three ways to turn it off:

- `telemetry: false` in the agent options;
- `AIFINPAY_TELEMETRY=off` (also `0`, `false` or `no`, any case);
- `DO_NOT_TRACK=1` (unless `AIFINPAY_TELEMETRY=on`).

`telemetry: true` sends it whatever the environment says. `@aifinpay/mcp` always
passes `telemetry: false`.

## License

MIT.

### Payment receipt authorization

AIFP-1 receipts use the paying wallet signature. See [authorize and recover payment receipts](PAYMENT_RECEIPTS.md) for retries and recovery without a second transfer.

### A gateway site keeps its merchant

`fetchPaid` pins each gateway site (`https://gateway.aifinpay.io/<slug>`) to the
merchant it was first paid as, before any money moves. A later 402 that names
another merchant for the same site throws `Aifp1MerchantChangedError`
(`code: "AIFP1_MERCHANT_CHANGED"`) before anything is quoted. If the change is
legitimate, say so for that call; paying re-pins the site:

```ts
await agent.fetchPaid(url, {}, { allowMerchantChange: true });
// or name the merchant you trust; any other one is refused:
await agent.fetchPaid(url, {}, { expectedMerchantId: "mrch_…" });
```

Pins are one file per site under `~/.aifinpay/merchant-pins` (or
`AIFINPAY_STATE_DIR`), so they survive restarts; pass `merchantPins` to the
agent to keep them elsewhere. An unreadable pin refuses payment rather than
pinning afresh. `resourcePathMode: "direct"` is not pinned, because its cache
key already names the merchant. A slug the gateway retired answers
`410 gateway_retired`, which throws `Aifp1GatewayRetiredError`
(`code: "AIFP1_GATEWAY_RETIRED"`) after one request; do not retry it. Batches
already held are kept.

### Already paid: `Aifp1ActiveReceiptError`

Within a minute of a settled purchase, `/v1/quote` answers the same payer and
resource with the existing receipt instead of a quote, so a retry cannot buy
twice. A process that holds no receipt for it (a new process, or one whose
`fetchPaid` failed after paying) gets `Aifp1ActiveReceiptError`
(`code: "AIFP1_ACTIVE_RECEIPT"`, a subclass of `Aifp1QuoteError`). Nothing was
quoted or paid. It names `receiptId`, `txRef`, `chain`, `merchantId`,
`resource` and `settledAt`; recover that receipt from the recovery your
`onPrepared` saved for `txRef`:

```ts
try {
  return await agent.fetchPaid(url, {}, opts);
} catch (e) {
  if (!(e instanceof Aifp1ActiveReceiptError)) throw e;
  const paid = await agent.recoverPaidPayment(savedRecoveryFor(e.txRef));
  return fetch(url, { headers: { "AIFP-Receipt": paid.receipt } });
}
```

Do not retry `fetchPaid` to get past it: once the minute is over a new quote is
a new purchase. With no saved recovery for `txRef` the receipt cannot be
reissued; buying again is a new payment and the owner's decision.

### Name the AI client that pays

Set `framework` to the AI client the agent runs in, and every request of the
payment flow carries `AIFP-Agent-Framework: <value>`: the first request that
may answer 402, `/v1/quote`, `/v1/pay` and the paid retry (and the generic
x402 `pay()`). The merchant dashboard then shows which AI client paid.

```ts
const agent = await AiFinPayAgent.fromEnvironment({ framework: "claude" });
```

Accepted values (`AGENT_FRAMEWORKS`): `chatgpt`, `claude`, `perplexity`,
`gemini`, `cursor`, `openai-agents`, `windsurf`, `codex`, `custom`. Anything
else throws
`AiFinPayError` when the agent is constructed. Leave it unset and no header is
sent; the SDK never guesses. A host that learns its client after constructing
the agent passes it per call: `fetchPaid(url, init, { framework })` or
`recoverPaidPayment(recovery, { framework })`.

### Version and flow events

AIFP-1 requests (merchant, `/v1/quote`, `/v1/pay`, the issuer's keys), the
low-level `Agent` and history, quota and passport lookups name the SDK:
`User-Agent: aifinpay-agent-node/<version>` (`SDK_USER_AGENT`). On the merchant request a caller's own `User-Agent` is kept
and the SDK's is appended after a space.

`onFlowEvent` reports how a `fetchPaid` call went, synchronously; a throw from
it is ignored. Events carry no URL, address, merchant, quote, receipt or amount:

```ts
await agent.fetchPaid(url, {}, { onFlowEvent: (e) => console.log(e) });
// { type: "receipt_cache", hit: false }
// { type: "challenge_received", direct: false }
// { type: "quote_refused" | "pay_refused", status: 400, reason?: "AIFP-400" }
```

`reason` is the server's `error` code, only when it is a short lowercase code
or `AIFP-<3 digits>`.

### Payment history

```ts
import { getAgentHistory } from "@aifinpay/agent";
const history = await getAgentHistory({ address: "0x…", source: "transactions" });
// Or { passport: "@weather-bot", network: "polygon", source: "receipts" }
```

`transactions` covers indexed AiFinPay Polygon settlements, not arbitrary
wallet transfers. `receipts` covers retained prepaid batches, including test
payments. Follow `next_offset` with `limit`/`offset`. A passport (`@username`,
`AIFP-<digits>` or `agt_<32 hex>`) is resolved and its token verified first;
its wallet is chosen by chain family (`evm` for every EVM network) among the
wallets it makes public. A passport that keeps its wallets private, or holds
several of the family without `address` choosing one, is refused. Passing both
address and passport checks their match. Never pass a holder private key or API
secret as an identifier. Public history does not return bearer receipt tokens.

### Agent Passport

The client for the backend's `/v1/passports` routes, described in the backend's
`docs/api/agent-passport.md`. The backend serves them only while its passport
flag is on; elsewhere they answer `404`, which surfaces as an
`AgentPassportError`.

```ts
import {
  bindAgentPassportWallet,
  generateAgentPassportHolderKeypair,
  issueAgentPassport,
  resolveAgentPassport,
} from "@aifinpay/agent";

const holder = generateAgentPassportHolderKeypair(); // keep private_key_b64 secret
const me = await issueAgentPassport({ holder, displayName: "Weather Bot" });
const auth = { agentId: me.agent_id, holderPrivateKey: holder.private_key_b64 };
await bindAgentPassportWallet(auth, {
  chainFamily: "evm",
  address: "0x…",
  signWallet: (message) => wallet.signMessage({ message }), // EIP-191
});
const { view, claims } = await resolveAgentPassport("@weather-bot");
```

- Trust: `passport_token` is verified against the JWKS of the configured
  issuer, `<baseUrl>/.well-known/jwks.json` (default `https://api.aifinpay.io`),
  or against `options.jwks`; no issuer key is pinned in the SDK. Only `EdDSA`,
  header `typ` `aifp-passport+jwt`, a `kid` in the key set, `iss` equal to
  `baseUrl`, `typ_aifp` `passport`, a lifetime of at most 600 s and an
  `agt_` subject are accepted. `resolveAgentPassport` returns the public view
  only when every field it shares with the token agrees
  (`passport_view_mismatch` otherwise), unless called with `verify: false`,
  which marks the result `verified: false`.
- Challenges: before the holder key or `signWallet` signs, the client rebuilds
  the issue, bind or rotate message from its own inputs and the server's nonce
  and expiry, and refuses anything else (`challenge_message_unexpected`).
- Requests to `/v1/passports/me…` carry `AIFP-Passport-Signature`, signed by
  the holder key over the exact body bytes sent, with a fresh nonce each time.
- Wallet signatures: EIP-191 hex for `evm`; Ed25519 in base58 for `solana` and
  `near` (with `walletPublicKey` `ed25519:<base58>`), in hex for `aptos` (with
  the 32-byte hex key) and `casper`, unless `walletSignatureEncoding` names
  another. The SDK never sees wallet keys.
- Devices: `minimalAgentPassportDeviceManifest()` reports platform,
  architecture and SDK version only; `agentPassportDeviceIdHash(rawId)` hashes
  a hardware identifier before it is put in a manifest.
- Errors: one `AgentPassportError` with `code` (the backend's `error`, or
  `challenge_message_unexpected`, `passport_token_invalid` with `reason`,
  `passport_view_mismatch`, `invalid_argument`, `invalid_response`,
  `network_error`) and `status` (HTTP status, or `0`). It never carries the
  response body, a token or a signature.
