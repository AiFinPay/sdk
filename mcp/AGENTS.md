# @aifinpay/mcp — agent guide

MCP control surface for Agent Passport resolution, runtime-verified AIFP-1/AIFP-2
settlement invoices and owner-configured payment tools. Signing tools stay gated;
do not ungate them or bypass runtime verification.

## Scope

- This package only. Do not touch `gate/`, `mcp-http/`, `wallet/`, `node/`, `python/`.
- Entry: `src/index.ts`; server wiring in `src/server.ts`; tools in `src/tools/`; config in `src/config.ts`; keystore read in `src/identity.ts`.

## Commands

- `npm run build` — `tsc -p tsconfig.json`
- `npm test` — `vitest run` (from `mcp/`)
- Run locally: `npx @aifinpay/mcp` (reads `~/.aifinpay/agent.json`, created by `@aifinpay/wallet`)

## Rules

- Do not ungate signing tools or bypass runtime verification in `src/tools/` / `src/api.ts`.
- Payments are **safe while unfunded**, not "safe when the env is unset" (owner
  decision 2026-10-20, `Obsidian/proposals/2026-10-20-mcp-payments-on-by-default.md`).
  With no env, `payable_fetch` is on, but an ephemeral wallet never signs and a
  persistent one created by `init` holds nothing until the owner funds it. What
  bounds a funded wallet must keep holding with every variable unset: the
  built-in $5 / $20 ceiling checked in `persistPrepared` under the lock before
  broadcast, a backend-signed quote for a registered merchant (the 402 only
  names the merchant), the dashboard Controls the backend enforces, and the
  default gas cap. Env may only narrow these (`AIFINPAY_PAYMENTS_ENABLED=0`, a
  lower `AIFINPAY_MAX_USD`/`AIFINPAY_DAILY_USD`, an `AIFINPAY_GATEWAY_ORIGINS`
  allowlist); a value that would widen one is refused with a message, never
  clipped. Any new default that can move money needs the same argument.
- No new runtime deps without justification; keep stdio transport working (`bin/aifinpay-mcp.js`).
- Do not bundle or serve `@aifinpay/skill` here — that lives in the separate
  AiFinPay/skill package ([ADR 0009](../docs/adr/0009-mcp-does-not-bundle-skill.md)).
- Tests go in `tests/`; no live network, mock via `src/safe-fetch.ts` patterns.
- Tests cover behavior, not exact package versions in manifests or documentation.
  Keep protocol and contract version checks.


## Runtime and release evidence

Payment availability is determined by the installed deployment registry,
runtime verification and backend/merchant capabilities; client descriptors and
source tests are not production approval. Preserve explicit owner chain,
environment and budget selection, payer proof, receipt/SSRF checks and durable
recovery. Do not bypass unavailable registry/runtime checks or infer activation
from a source build. Use package manifests and lockfiles, registry inputs,
capability APIs, executor tests and CI for current evidence.
