# ADR 0009 — MCP does not bundle or serve `@aifinpay/skill`

Date: 2026-12-05. Status: accepted.

## Context

`@aifinpay/mcp` previously depended on `@aifinpay/skill`, copied the payer
guide into `mcp/skills/SKILL.md` at build time, published that file, and
exposed it as the MCP resource `aifinpay://skill`. The canonical skill package
already lives in a separate repository and npm package
(`github.com/AiFinPay/skill`, `@aifinpay/skill`), installable via skill
marketplaces (`npx skills add AiFinPay/skill`). Keeping a second copy inside
MCP caused version drift between the installed skill package and the bundled
guide, and mixed two product surfaces: the payment control server and agent
instruction packs.

## Decision

MCP does not store, sync, publish, or serve agent skills.

- `@aifinpay/mcp` must not depend on `@aifinpay/skill`.
- The repository must not contain `mcp/skills/` or a skill sync/prebuild step.
- MCP must not expose `aifinpay://skill` or any other resource that ships skill
  markdown from this package.
- Agent skills remain solely in `@aifinpay/skill` / AiFinPay/skill.

MCP continues to own stdio tools, wallet loading, payment setup, and settlement
control. Skill documents describe how agents use those tools; they are not part
of the MCP server artifact.

## Consequences

- Clients that need the payer guide install `@aifinpay/skill` (or add
  AiFinPay/skill) separately from `@aifinpay/mcp`.
- Source-cohort and release checks must not require a bundled `SKILL.md` inside
  MCP or treat skill publication as an MCP package input.
- Historical changelog entries that mention bundling or `aifinpay://skill`
  describe past releases only; current package guidance is this ADR,
  `mcp/AGENTS.md`, and the MCP README.
