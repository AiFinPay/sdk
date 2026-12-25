# MCP install — one config block per client

`@aifinpay/mcp` is the AiFinPay MCP server for wallet discovery, payment history, quotas, Agent Passport resolution, deployment/route inspection and **non-signing** settlement preparation — and `payable_fetch` for AIFP-1 purchases on splitter v1.4, on by default since 2.12.1 within a built-in $5 per payment / $20 per 24 hours ceiling.

Source version: [package manifest](mcp/package.json). Installed SDK and skill
inputs: [lockfile](mcp/pnpm-lock.yaml). Verify publication in npm separately.

Only a persistent, funded wallet signs: an ephemeral wallet signs nothing, and a quote or settlement invoice is not a completed payment. `payable_fetch` signs and broadcasts locally within the ceiling and the owner's dashboard limits — see [Payment defaults and overrides](#payment-defaults-and-overrides).

## Claude Desktop

Edit `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "aifinpay": {
      "command": "npx",
      "args": ["-y", "@aifinpay/mcp"]
    }
  }
}
```

Restart Claude Desktop.

## Cursor

Edit `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "aifinpay": {
      "command": "npx",
      "args": ["-y", "@aifinpay/mcp"]
    }
  }
}
```

Then open Cursor → Settings → MCP and enable `aifinpay`.

## Windsurf

Edit `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "aifinpay": {
      "command": "npx",
      "args": ["-y", "@aifinpay/mcp"]
    }
  }
}
```

Restart Windsurf.

## Continue

In `~/.continue/config.json`, add:

```json
{
  "experimental": {
    "mcpServers": {
      "aifinpay": {
        "command": "npx",
        "args": ["-y", "@aifinpay/mcp"]
      }
    }
  }
}
```

## Cline

Open the Cline MCP Servers panel → Configure MCP Servers and add:

```json
{
  "mcpServers": {
    "aifinpay": {
      "command": "npx",
      "args": ["-y", "@aifinpay/mcp"]
    }
  }
}
```

## LobeChat

Settings → Plugins → Custom MCP:

- name: `aifinpay`
- command: `npx`
- args: `-y @aifinpay/mcp`

## Persistent identity

Do not paste a seed or private key into chat or shared config.

The simplest local setup is an encrypted keystore created by `init`. It refuses to create one without a passphrase unless you ask for a plaintext test wallet:

```bash
AIFINPAY_WALLET_PASSPHRASE='<a long passphrase>' npx @aifinpay/mcp init
# disposable test wallet only:
npx @aifinpay/mcp init --plaintext
```

The server needs the same `AIFINPAY_WALLET_PASSPHRASE` in its `env` to open an encrypted keystore; without it the server does not start.

The server uses this wallet-selection priority:

1. `SEED_HASH`
2. `./aifinpay/agents.json` (or `AIFINPAY_AGENTS_FILE`)
3. legacy `AIFINPAY_AGENT_SECRET`
4. `~/.aifinpay/agent.json` (or `AIFINPAY_HOME/agent.json`)

If no persistent wallet is configured, the MCP server creates an **ephemeral process identity**. Do not fund an ephemeral identity.

After init or a wallet-file update, call `agent_reload`, then `agent_address`.

### Project wallet example

```json
{
  "mcpServers": {
    "aifinpay": {
      "command": "npx",
      "args": ["-y", "@aifinpay/mcp"],
      "env": {
        "AIFINPAY_AGENTS_FILE": "/absolute/project/aifinpay/agents.json",
        "AIFINPAY_AGENT_ID": "research-agent"
      }
    }
  }
}
```

## Current tools

The tool inventory is defined by [server.ts](mcp/src/server.ts). Registration
depends on owner configuration; inspect that implementation for the installed
source rather than relying on a release-status snapshot.

| Tool | Purpose |
|---|---|
| `agent_address` | Read the current EVM, Solana and Casper public addresses. |
| `agent_reload` | Reload configured local wallet files in the current MCP connection. |
| `agent_claim_self` | Link the agent to its owner's dashboard with a one-time URL from dash.aifinpay.io. Signs only an AiFinPay claim challenge for the agent's own address; moves no funds. |
| `payment_setup_status` | Setup checklist: wallet, funding, dashboard link and the owner's Controls, with the one `next_step`. Signs nothing. |
| `payable_fetch` | Always listed. Fetch a GET resource from an owner-approved AIFP-1 merchant, buying a prepaid batch on the configured route within the owner's limits. Without a persistent wallet, or with payments off, it signs nothing and returns the `payment_setup_status` checklist. |
| `agent_quota` | Read the agent's quota. |
| `agent_history` | Read indexed AiFinPay settlement history or retained receipt history. |
| `agent_passport_resolve` | Resolve an Agent Passport by `@username`, AIFP number or `agt_` id; returned only when its passport token verifies against the AiFinPay JWKS, with `verified` and the reason. |
| `agent_passport_issue` | Issue this agent's Agent Passport. The holder key is generated locally and kept encrypted beside the wallet keystore; needs a persistent wallet and `AIFINPAY_WALLET_PASSPHRASE`. Moves no funds. |
| `agent_passport_status` | Read this agent's own passport record and wallet bindings. |
| `agent_passport_update` | Change the passport's display name, username or whether its wallets are public. |
| `agent_passport_bind_wallet` | Bind this server's EVM or Solana wallet; signs only the binding message rebuilt locally. |
| `agent_passport_revoke_wallet` | Revoke one wallet binding. |
| `agent_passport_token` | Get a short-lived passport token to show a merchant; not a receipt and authorizes no payment. |
| `agent_passport_rotate_key` | Replace the holder key; the old key file is kept. |
| `settlement_routes` | Read runtime-verified AIFP-1 / AIFP-2 routes. |
| `settlement_invoice` | Build and validate a non-signing EVM settlement invoice. |
| `settlement_solana` | Build and validate a non-signing Solana settlement invoice. |
| `settlement_casper` | Build and validate a non-signing Casper settlement invoice. |
| `deployment_info` | Read deployment addresses/program IDs and current settlement status. |

With `AIFINPAY_MODE=dev`, the server additionally exposes `dev_payment_quote`.

Legacy `agent_call`, `agent_quote`, `pay_with_split` and `quote_split` are not registered by the current server.

## Payment defaults and overrides

Since 2.12.1 no env is needed to pay: a persistent wallet created with `init`
pays within a built-in ceiling of $5 per payment and $20 per 24 hours, only to
merchants whose site AiFinPay reports as verified. The owner sets working
limits in the dashboard Controls (**My Agents → Claim via MCP**, then
`agent_claim_self`). First payment: init → fund → link → pay;
`payment_setup_status` names the next missing step.

The overrides below are optional and only narrow the defaults;
[config.ts](mcp/src/config.ts) validates them before startup, and a value above
the built-in ceiling refuses startup:

```json
{
  "AIFINPAY_GATEWAY_ORIGINS": "https://merchant.example",
  "AIFINPAY_MAX_USD": "0.50",
  "AIFINPAY_DAILY_USD": "5",
  "AIFINPAY_MAX_GAS_POL": "0.3"
}
```

Set `AIFINPAY_PAYMENTS_ENABLED=0` to turn payments off. Env is read only when
the server starts.

The full payment guide, including stablecoin payments and network access, is in [mcp/README.md](./mcp/README.md).

## Useful environment variables

| Variable | Default | Effect |
|---|---|---|
| `SEED_HASH` | — | Existing 32-byte seed encoded as 64 hex characters, optionally `0x` prefixed. |
| `AIFINPAY_AGENTS_FILE` | `./aifinpay/agents.json` | Explicit project wallet file. |
| `AIFINPAY_AGENT_ID` | — | Select one record when the project file contains multiple agents. |
| `AIFINPAY_AGENT_SECRET` | — | Legacy base58 secret input. Keep private. |
| `AIFINPAY_HOME` | `~/.aifinpay` | Directory of the `agent.json` keystore written by `init`. |
| `AIFINPAY_WALLET_PASSPHRASE` | — | Encrypt/decrypt the `agent.json` keystore. |
| `AIFINPAY_BASE_URL` | `https://aifinpay.io` | Backend origin. When unset, `payable_fetch` uses `https://api.aifinpay.io` for quotes and receipts. |
| `AIFINPAY_TIMEOUT_MS` | `30000` | SDK/MCP request timeout. |
| `AIFINPAY_PAYMENTS_ENABLED` | on | `0` turns payments off. Only `0` or `1` is accepted. |
| `AIFINPAY_MAX_USD` | `5` | Per-payment cap for `payable_fetch`; can only lower the built-in ceiling. A tool argument can lower it, never raise it. |
| `AIFINPAY_DAILY_USD` | `20` | Rolling 24-hour cap; can only lower the built-in ceiling. |
| `AIFINPAY_GATEWAY_ORIGINS` | — | Comma-separated exact HTTPS origins the agent may pay. No wildcards. Unset: only merchants AiFinPay reports as site-verified, on that site. |
| `AIFINPAY_GATEWAY_PATH_MODE` | `gateway` | `gateway` for merchant-slug identity or `direct` for full request-path identity. |
| `AIFINPAY_PAY_CHAIN` | `polygon` | Owner-selected chain; accepted names come from [pay-chains.ts](mcp/src/pay-chains.ts). |
| `AIFINPAY_MAX_GAS` | — | EVM gas cap in the selected chain's native currency. |
| `AIFINPAY_MAX_GAS_POL` | `0.3` | Polygon-only gas cap in POL; never interpreted as another chain's gas allowance. |
| `AIFINPAY_SOLANA_NETWORK` | — | Explicit cluster, bound to the selected environment; does not override deployment availability. |
| `AIFINPAY_MAX_FEE_LAMPORTS` | — | Solana transaction-fee plus account-rent cap in integer lamports. |
| `AIFINPAY_RPC_URL` | Chain-specific | Owner RPC; Solana requires an explicit trusted RPC. |
| `AIFINPAY_PAY_ASSET` | Chain native asset | Native currency or an independently pinned stablecoin on the selected chain. Set it or `AIFINPAY_PAY_OPTIONS`, not both. |
| `AIFINPAY_PAY_OPTIONS` | Pinned stablecoins, then native | Ordered, comma-separated `chain:ASSET` list the wallet may pay with (EVM only), e.g. `polygon:POL,polygon:USDC`. |
| `AIFINPAY_WALLET_INDEX` | — | Decimal index of an indexed wallet derived from the configured seed or keystore. |
| `AIFINPAY_TRUSTED_HOSTS` | — | Exact hosts allowed to skip the SSRF DNS pre-check, for environments that resolve only through a proxy. |
| `AIFINPAY_CLAIM_ORIGINS` | aifinpay.io dashboard/API origins | Origins `agent_claim_self` may contact; override only for staging. |
| `AIFINPAY_ALLOW_PRIVATE_FETCH` | — | `1` allows private-network fetches for local development. Never on a public host. |
| `AIFINPAY_MODE` | `live` | `live` or `dev`. Family-specific restrictions are enforced by [config.ts](mcp/src/config.ts) and [server.ts](mcp/src/server.ts); a mode setting never activates a deployment. |

## Verify installation

Ask the client:

> Use `agent_address` and show only the public wallet addresses.

Then:

> Use `deployment_info` and show the current settlement status.

And:

> Use `settlement_routes` to list currently runtime-verified AIFP-1 and AIFP-2 routes.

Do not treat `settlement_invoice`, `settlement_solana` or `settlement_casper` output as proof that funds moved.

## Troubleshooting

**`npx` hangs on first install.** The package may still be downloading. Subsequent starts use the local npm cache.

**No persistent wallet configured / ephemeral identity warning.** Run `AIFINPAY_WALLET_PASSPHRASE='<a long passphrase>' npx @aifinpay/mcp init` (or `--plaintext` for a disposable test wallet), then call `agent_reload`. Do not fund the ephemeral address.

**Wallet file changed but the model still shows the old address.** Call `agent_reload`. Environment-variable changes require the MCP process to reconnect.

**Node version error.** Current packages require Node.js `>=22`.

## Security

- Never print or paste seeds, private keys or keystore JSON into chat.
- Verify the public address with `agent_address` before funding.
- A settlement invoice is non-signing and does not prove a payment occurred.
