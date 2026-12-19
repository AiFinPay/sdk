# AiFinPay × Claude Desktop (MCP)

Zero-code local MCP integration for AiFinPay identity, history, route/deployment inspection, non-signing settlement preparation and `payable_fetch` for AIFP-1 purchases.

Only a persistent, funded wallet signs: `payable_fetch` signs and broadcasts locally within the built-in ceiling and the owner's dashboard limits. An ephemeral wallet signs nothing. See [Payment defaults and overrides](../../MCP_CONFIG.md#payment-defaults-and-overrides).

## Setup

1. Find your Claude Desktop config file:
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`

2. Add:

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

3. Restart Claude Desktop.

## Persistent identity

Do not generate a wallet by printing a private key or paste a secret into the MCP config.

Initialize an encrypted local keystore once:

```bash
AIFINPAY_WALLET_PASSPHRASE='<a long passphrase>' npx @aifinpay/mcp init
# disposable test wallet only:
npx @aifinpay/mcp init --plaintext
```

Without a passphrase or `--plaintext`, `init` creates nothing. The server needs the same `AIFINPAY_WALLET_PASSPHRASE` in its `env` to open an encrypted keystore.

Then, in Claude, ask it to call `agent_reload`, `agent_address` and `payment_setup_status`.

If no persistent wallet is configured, the MCP server uses an ephemeral process identity. **Do not fund an ephemeral identity.**

## Verify it loaded

The tool list is defined by [server.ts](../../mcp/src/server.ts) and described in [MCP_CONFIG.md](../../MCP_CONFIG.md#current-tools). Ask Claude to list the `aifinpay` tools and compare.

Legacy `agent_call`, `agent_quote`, `pay_with_split` and `quote_split` are not registered.

## First conversation

> **You:** Use `agent_address` to show only the public wallet addresses.

Then:

> **You:** Use `payment_setup_status` and tell me the next setup step.

Then:

> **You:** Use `deployment_info` to show which deployments are currently enabled for settlement.

Then:

> **You:** Use `settlement_routes` to list currently runtime-verified AIFP-1 and AIFP-2 routes.

A result from `settlement_invoice`, `settlement_solana` or `settlement_casper` is a **non-signing invoice**, not evidence that funds moved. Only a `payable_fetch` result with a receipt reports a payment.

## Other clients

The same command/args pattern works for MCP-aware clients that support local stdio servers.

See [../../MCP_CONFIG.md](../../MCP_CONFIG.md).
