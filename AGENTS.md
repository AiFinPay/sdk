# Agent Notes

Primary instructions: `node_modules/@daochild/agents-config/AGENTS.md` — read in full and follow unless overridden below.

Main domain is `aifinpay.io`.

## Evidence, not status snapshots

- This rule applies repository-wide, including README, AGENTS, architecture,
  onboarding and other agent-facing documentation. Do not add hardcoded real
  transaction hashes, deployment addresses, program IDs, runtime/source hashes,
  current version tables, activation/publication statuses, test totals or
  "passed/ready/live" claims as documentation evidence.
- Link to the authoritative machine-readable artifact, implementation or CI run
  and explain how to verify it instead. Do not replace a removed snapshot with
  the same claim in another document. Keep exact run-specific evidence in CI
  artifacts, not persistent agent instructions.
- Preserve protocol invariants, API contracts and security requirements.
  Examples must use clearly synthetic placeholders or values read from code.
  Changelogs may identify the version and change they record, but must not
  present historical observations as current operational readiness.
- Before finishing documentation edits, review the diff for copied identifiers
  and mutable status assertions; replace them with source links. Never remove
  executable trust pins, registry provenance, safety gates or test vectors to
  satisfy this documentation rule.
- Read source versions from package manifests and installed dependencies from
  per-package lockfiles. Verify publication with npm/PyPI; a manifest is not
  publication evidence.
- Read network/asset descriptors from `node/src/config/paymentChains.ts` and
  `python/aifinpay/payment_chains.py`. Deployment addresses, hashes, provenance
  and enablement belong in `deployments/registry/` and its generated consumers,
  not copied tables in documentation.
- Check the selected registry record, backend capabilities, merchant quote and
  executor's runtime checks before claiming a payment route is available.
  Documentation, a wallet address or an offline test does not authorize
  activation. Never bypass availability checks or change settlement flags as
  part of documentation maintenance.
- Build and test this source, not a registry substitute. Do not use
  `npm install @aifinpay/agent@latest` or `pip install aifinpay-agent` as evidence
  for changes in this checkout. Record exact inputs and results in CI artifacts.
- Canonical skill content is maintained in the sibling repository. Require its
  reviewed immutable source/pack handoff for coordinated integration evidence;
  refresh published dependency locks from actual registry artifacts before release.

## Layout

Monorepo of independent packages. Each package owns its own `AGENTS.md`; respect its scope.

- `node/` — `@aifinpay/agent` (Node/TS SDK, publishes `dist/`, `README.md`, `PAYMENT_RECEIPTS.md`).
- `mcp/` — `@aifinpay/mcp` (MCP server). Depends on the **published** `@aifinpay/agent` from npm, _not_ `../node`.
- `wallet/` — `@aifinpay/wallet` (light wallet + CLI). Keystore: `~/.aifinpay/agent.json`.
- `gate/` — `@aifinpay/gate` (merchant AIFP-1 paywall, optional Express peer dep).
- `analytics/` — `@aifinpay/analytics` (SDK telemetry, on unless `AIFINPAY_TELEMETRY=off`; zero runtime deps). Consumers wire `emit()` in their own changes.
- `mcp-http/` — transport shim for `https://mcp.aifinpay.io/mcp`.
- `deployments/` — `@aifinpay/deployments` (canonical registry grabber).
- `python/` — `aifinpay-agent` (Python SDK).
- `skill/` — moved-repo README only. Canonical `@aifinpay/skill` is the sibling `../skill` (github.com/AiFinPay/skill); MCP does not bundle or serve it ([ADR 0009](docs/adr/0009-mcp-does-not-bundle-skill.md)).
- `python-gate/` — `aifinpay-gate` (Python port of `@aifinpay/gate`, ASGI/WSGI). Held to the Node gate by `tests/fixtures/parity.json`, regenerated from the built `gate/`.
- `conformance/` — language-neutral gate vectors and an HTTP runner (`SPEC.md`); drives both the Node and Python gates in CI. Not published.
- `contract-fixtures/` — backend-generated AIFP-1 402/quote/receipt fixtures (produced in aifinpay-web), replayed by `node/` and `python/` tests. Do not hand-edit; regenerate upstream.
- `scripts/` — repo-level CI checks (version gate, compat checks).
- `docs/` — ADRs, architecture, security and review notes.
- `examples/` — working reference bridges and framework integrations; syntax-checked in CI, not installed.
- There is no authored root `skills/` mirror; `.agents/skills/` contains local development skills.

## Commands

- Node ≥22, Python 3.13. Install Node packages with `npm ci --no-audit --no-fund` in each package directory (`node/`, `wallet/` and `mcp/` use pnpm: `pnpm install --frozen-lockfile`); never run `npm install` at root or in a package, except the lockfile sync after a version bump (see Version gate).
- Each package is built/tested independently from its own directory:
  - `npm run build` then `npm test` in `node/`, `wallet/`, `mcp/`, `gate/`, `analytics/`, `deployments/`.
  - `python -m pip install -e . pytest` then `python -m pytest tests -q` in `python/`.
  - `python-gate/`: build `gate/` first, then `node scripts/gen-parity-fixtures.mjs --check`, `python -m pip install -e . -e ../python pytest flask fastapi httpx`, `python -m pytest tests -q`.
- `node/`: run `npm run registry:check` **before** `npm run build`. It verifies `src/generated/*.generated.ts` against the installed `@aifinpay/deployments` package. Never hand-edit generated files; change the `@aifinpay/deployments` inputs or `scripts/generate-*.mjs`, then run `registry:sync`.
- `node/`: `npm run registry:sync` regenerates the v1.4 EVM/Solana/Aptos/NEAR/Tron deployment tables in `src/generated/` from `@aifinpay/deployments`. `npm run registry:check` verifies them in CI.
- `deployments/`: run `npm run build` then `npm run registry:build` to refresh `registry/splitter/evm/v1.4/deployments.json` and `registry/splitter/solana/deployments.json` from upstream repos.
- `mcp-against-source` flow: when changing `node/` in a way that affects `mcp/`, pack the agent (`cd node && npm pack --pack-destination /tmp`), install the tarball into `mcp/` (`pnpm add --ignore-scripts /tmp/aifinpay-agent-*.tgz`, then `git checkout -- .` to restore the registry pin), then build and test `mcp/`. CI already runs this; verify locally when touching the Node/MCP boundary.
- Version gate: changing published files without a version bump fails CI (`node scripts/check-version-bump.mjs`). Bump `package.json` (or `python/pyproject.toml`) and the package/root `CHANGELOG.md` together. After changing a Node package's `version`, run `npm i --package-lock-only --no-audit --no-fund` in that package directory and commit the updated `package-lock.json` in the same change, so its `version` fields match the manifest. In `node/`, `wallet/` and `mcp/`, after changing dependencies, run `pnpm install --lockfile-only` and commit `pnpm-lock.yaml`; pnpm does not read npm's `overrides`, so security pins go in `pnpm-workspace.yaml` (`overrides:`).

## Security rules

- Fail closed: never weaken route verification, receipt verification (`jose`), quota checks, or runtime verification in `mcp/src/tools/` or `mcp/src/api.ts`.
- Secrets: never log, print, or persist seeds/secret keys. Keystore `~/.aifinpay/agent.json` is mode 600 (directory 700); `wallet new` must refuse to overwrite an existing keystore.
- Preserve MCP tool registration and owner-payment gates in `mcp/src/server.ts`
  and `mcp/src/config.ts`; package version text is not authorization to sign.
- `pnpm audit --prod --audit-level high` must pass for `node/` and `mcp/`; keep `mcp-http` `private: true` with its `ws`/`fast-uri`/`ip-address` overrides and rate limiting.
- Tests must not use live network/RPC; mock at `settlementHttp.ts`, `safe-fetch.ts`, `client.py`, or facilitator boundaries. SSRF coverage in `mcp/tests/` must keep passing.
- Economics are consensus-critical: the AIFP-1 protocol fee sits inside the gross, is set per merchant and is stated by each quote (`fee_bps` / `fee_policy.treasury_bps`); clients check it against the live route profile and the contract cap, creator/referral 0%. Do not touch fee splits, payout addresses, or settlement flags without a pinned deployment and paid end-to-end evidence.

## Linked surfaces

This repository is the SDK, MCP and gate surface.

AiFinPay information lives in five places that must agree: the backend API (AiFinPay/aifinpay-web `backend/`), the public site (aifinpay-web `frontend/products/marketing-app`, `/llms.txt`, `/manifesto.json`, `/.well-known/x402.json`), the merchant dashboard (AiFinPay/paywall-dashboard), the SDK, MCP and gate packages (AiFinPay/sdk) and the public docs (AiFinPay/docs). A change in one silently makes the others wrong, so check them in the same piece of work, not later.

| If you change | Also check |
|---|---|
| networks, contract addresses, `@aifinpay/deployments`, served chains | backend health, manifesto and x402.json · SDK supported networks (Node, Python, MCP) · dashboard network pickers, Fund and wallets · site `llms.txt` and network pages · docs |
| an API route, field or error code | `backend/openapi.yaml` · dashboard `app/src/lib/api.ts` and `scripts/backend-compatibility.test.mjs` · SDK clients and types · docs API reference |
| prices, fees, plans, quotas | backend fee maths · site pricing · dashboard billing copy · SDK quote and fee handling · docs |
| auth, step-up, sessions, password reset | dashboard Settings and sign-in · docs merchant guide |
| webhooks, receipts, signatures, JWKS | SDK verify helpers · dashboard webhook editor · docs |
| gateway, paywall, DNS, domains, slugs | dashboard Sites, Gateway and DNS queue · SDK gate packages (Node, Python) · docs onboarding |
| MCP tools or the skill | docs MCP page · site developer entry · `llms.txt` |
| dashboard UI text or components | docs screenshots and the names of buttons and sections |

In the PR description, add a section **Linked surfaces** with one line per surface: `updated (link)`, `not affected — why`, or `follow-up: <PR link>`. "Not affected" without a reason means not checked. A surface in another repository gets its own PR there, linked from this one. Contracts (`aifinpay-polygon`, `aifinpay-protocol`) belong to the Contracts owner: write a proposal, do not edit.

## Workflow conventions

- No workspace build orchestrator (no Turbo/Nx/Just). CI runs each package independently.
- No `CODEOWNERS` file. Do not add `.github/CODEOWNERS` (or `CODEOWNERS`/`docs/CODEOWNERS`) or propose review-ownership rules in it; review routing is not managed in this repo.
- Per-package lockfiles are authoritative (`pnpm-lock.yaml` in `node/`, `wallet/` and `mcp/`; `package-lock.json` in `gate/`, `analytics/`, `deployments/`, `mcp-http/`). Root `pnpm-lock.yaml` only tracks `@daochild/agents-config`.
- Root `opencode.json` loads this file plus shared agent config and skills; edit it only for agent/config changes, not for application code.
- Default repo-local skills live in `.agents/skills/`; the canonical sibling `agent/skills/` is the published skill content, not the skills workshop.
- Principal skill: **yagni-principle** (`.agents/skills/yagni-principle/SKILL.md`) — smallest change that satisfies the request; no speculative abstractions, no new deps/frameworks, no "while I'm here" refactors. A new helper needs 2+ call sites; a new dep needs a no-stdlib-feasible justification.
