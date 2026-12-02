# aifinpay-gate (Python) — agent guide

Python port of `@aifinpay/gate`: merchant-side AIFP-1 paywall as ASGI (FastAPI,
Starlette) and WSGI (Flask, Django) middleware. Same 402 body, checks and refusal
sentences as the Node gate.

## Scope

- This package only (`aifinpay_gate/`, `tests/`, `scripts/`, `pyproject.toml`).
  Do not touch `gate/`, `python/`, `node/`, `mcp/`, `mcp-http/`, `wallet/`; a
  behaviour change starts in `gate/` and is ported here.
- Entry: `aifinpay_gate/__init__.py`. Flow: `challenge.py` → `verify.py` →
  `core.py` → `asgi.py` / `wsgi.py`; counters in `stores.py`; reporting in
  `reporter.py`.

## Commands

From `python-gate/`:

- `(cd ../gate && npm ci --no-audit --no-fund && npm run build)` — the parity
  fixture is recorded from the built Node gate.
- `node scripts/gen-parity-fixtures.mjs --check` — fails if
  `tests/fixtures/parity.json` is stale; drop `--check` to regenerate it.
- `python -m pip install -e . -e ../python pytest flask fastapi httpx`, then
  `python -m pytest tests -q`.
- Conformance vectors for this port run from `conformance/`
  (`subjects/python-gate.mjs`, `subjects/python-gate-wsgi.mjs`).

## Rules

- Parity with `gate/` is the contract: never edit `tests/fixtures/parity.json`
  by hand, and never relax `tests/test_parity.py` to make a port pass. Port the
  Node change, then regenerate the fixture.
- Never weaken verification: receipts verify locally (Ed25519 against the
  AiFinPay JWKS); quotas stay in billing units; unavailable accounting fails
  closed.
- Runtime dependency is `PyNaCl` only; `redis` stays an optional extra. Core
  modules must not import a web framework.
- Tests use no live network; the reporter's transport is stubbed.
- Changing shipped files needs a `pyproject.toml` version bump and a
  `CHANGELOG.md` entry naming the `@aifinpay/gate` version it ports. The root
  version gate does not cover this package yet, so check it yourself.
