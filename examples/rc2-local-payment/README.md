# Local payment round trip

This Linux x64 example exercises one loopback GET on an ephemeral Anvil chain. It uses the [AiFinPay AIFP-2 profile](https://github.com/AiFinPay/AIFP-2) and the standard [x402 HTTP transport](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/http.md). The client uses the upstream x402 libraries without an AiFinPay SDK. The test asset, price, movie search and authorization policy are local fixtures. No hosted route, live contract, signing key or published package is required for the demo.

From this directory with Node 24 run

```sh
npm ci --ignore-scripts --no-audit --no-fund
node demo.mjs
```

The command starts and stops its own local node, deploys a six-decimal test token and checks an exact transfer, receipt and replay. Compare the balance deltas with the settlement in the JSON output. One retry of the identical signed request returns cached bytes for the same URL. Its response counts as one more HTTP request and no additional execution. A fresh authorization is a new purchase. During uncertainty retain the original authorization securely and reconcile by nonce before taking further action.

The request handler prepares a side-effect-free response and releases it only after confirmation. The single-process SQLite store needs the same issuer, database and origin to recover. No keys are exported. This example does not provision a multi-worker ledger, retention service or public endpoint. Test-only token balances exclude gas. The local AIFP-3 policy needs an authenticated, current registry and a separate owner approval. It cannot infer a grant from a wallet or client label.

## Test commands

Build the Node SDK from this checkout first for the strict Passport tests.

```sh
(cd ../../node && pnpm install --frozen-lockfile --ignore-scripts && npm run registry:check && npm run build)
npm test
```

To check the legacy batch flow separately, use a sibling checkout of [evm-contract](https://github.com/AiFinPay/evm-contract) containing the Git object referenced by sourceCommit in chain/splitter.mjs. Run `node --test chain/splitter.check.mjs`. This compiles the contract sources without changing them or any deployment setting.

Do not mount this service on a live merchant. For the AIFP-1 paywall use the [Gate](../../gate/README.md) and the hosted merchant-specific signed quote. Its fees, minimums and entitlements are independent.
