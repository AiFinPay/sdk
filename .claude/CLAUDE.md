# AiFinPay SDK — Claude Code instructions

Project memory. Root `AGENTS.md` is the single source of truth — read it first;
the root `CLAUDE.md` imports it. Imports here resolve relative to `.claude/`.

@../node_modules/@daochild/agents-config/AGENTS.md
@../node_modules/@daochild/agents-config/instructions/rules/sdlc-gates.md

## Shared SDLC wiring (from `@daochild/agents-config`)

The shared package keeps its agents, commands, rules and skills under
`node_modules/@daochild/agents-config/instructions/` (`agent/`, `command/`,
`rules/`, `skills/`). It ships them in OpenCode form, wired by `opencode.json`;
it ships no `.claude/` agents or commands, so `claude --add-dir` does not
register them in Claude Code.

- SDLC roles: read the role prompt in `instructions/agent/sdlc-*.md` and the
  flow in `instructions/command/sdlc.md` when a task asks for that role or flow.
- Shared skills (`sdlc-regulatory`, `senior-*`, …): read
  `instructions/skills/<name>/SKILL.md` from the package.

Do not copy those files into this repo — inherit, don't duplicate. When the
package is updated, check that every path above and in `opencode.json` still
exists.

## Claude Code-specific notes

- Repo skills live in `.agents/skills/` (`yagni-principle`, `grill-me`,
  `node-developer`); the shared `security-audit` skill is in
  `node_modules/@daochild/agents-config/.agents/skills/`. Do not copy shared
  skills into this repo.
- Always verify against the `node/`, `python/`, `gate/`, `mcp/`, `wallet/`
  package scopes in root `AGENTS.md` before editing outside the task's package.
- Keystore `~/.aifinpay/agent.json` is off-limits: never read, edit, or print it.
