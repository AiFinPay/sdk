# @aifinpay/agent — agent guide

Agent Passport identity + route-verified AIFP-1/AIFP-2 settlement for autonomous agents.

## Scope

- This package only. Do not touch `python/`, `gate/`, `mcp/`, `mcp-http/`, `wallet/`.
- Entry points: `src/index.ts` (package root) and `src/wallet.ts` (`./wallet`). Nothing else is exported, so modules under `src/` can move without an API change.
- Layout of `src/`:
  - `config/` — SDK version, API URL, custom viem chains, `paymentChains.ts` (network and token-decimal pins), fee-bps parsing.
  - `lib/` — shared errors, crypto, `settlementHttp.ts` (the HTTP boundary tests mock), small helpers.
  - `generated/` — registry tables from `@aifinpay/deployments`; never hand-edit.
  - `deployments/` — EVM, Solana and Aptos/NEAR deployment resolvers.
  - `settlement/` — v1.4 executors: `evm.ts`, `solana.ts`, `account/` (Aptos/NEAR: `types`, `aptos`, `near`, `quote`, `rpc`, `execute`).
  - `aifp1/` — AIFP-1 payer: `fetch.ts` (the `aifp1Fetch` driver), `options`, `types`, `errors`, `scope`, `quote` (/v1/quote), `pay` (/v1/pay and receipt verification), `settle`, `recovery`, `receiptCache`, `merchantPins`.
  - `agent/` — `AiFinPayAgent.ts` (unified facade) with its `types`, `errors`, `evmChains`, `identity`; `base.ts` (`Agent`), `wallet`, `passport`, `history`, `localIdentity`, `spendLedger`.
  - `bridge/` — cross-chain bridge client. `facilitators/` — x402 facilitators.

## Commands

- `npm run build` — clears only this package's generated `dist/`, then runs `tsc -p tsconfig.json`; retired output must never enter a package.
- `npm test` — `vitest run` (from `node/`)
- `npm run registry:sync` regenerates the v1.4 EVM/Solana/Aptos/NEAR/Tron deployment tables in `src/generated/` from the installed `@aifinpay/deployments` package; `npm run registry:check` verifies them in CI.

## Rules

- Never edit `generated/*.ts` by hand — change the `@aifinpay/deployments` registry inputs or `scripts/generate-*.mjs`, then run the matching `registry:sync`.
- `deployments/account.ts` selects Aptos/NEAR metadata from generated package pins. `settlement/account/` is their executor, reached only through `opts.accountV14`; keep these families out of EVM `PaymentChain`. Its encoders are proven against the official libraries in `tests/settlementAccountV14-encoding.test.ts`.
- Keep both exports working (`.`, `./wallet`); `PAYMENT_RECEIPTS.md` ships in `files` — update it if receipt shape changes.
- Settlement changes need tests in `tests/`; no live RPC, mock at `settlementHttp.ts` / facilitator boundaries.
- Do not weaken route verification or log secret keys.

## Runtime and release evidence

Client descriptors and source tests are not production approval. Payment
availability is determined by the installed deployment registry, runtime
verification and backend/merchant capabilities. Preserve explicit owner chain,
environment and budget selection, payer proof, receipt/SSRF checks and durable
recovery. Never bypass an unavailable registry/runtime check or infer activation
from a source build; use package manifests and lockfiles, registry inputs,
capability APIs, executor tests and CI for current evidence.
