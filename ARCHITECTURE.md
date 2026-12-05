# SDK architecture

The repository contains independently built and published packages, with no root
build orchestrator. Package instructions and lockfiles are authoritative.

- `node/src/agent/AiFinPayAgent.ts` provides the public agent facade and wallet/budget
  integration. `aifp1.ts` owns HTTP 402 negotiation, batch purchases, receipt
  verification, receipt reuse, and payment recovery context.
- `node/src/settlement*.ts` separates HTTP invoice retrieval, validation, and
  on-chain execution. `settlement/evm.ts` validates signed v1.4 quote structs;
  execution support must independently establish deployment trust.
- `deployments/` supplies canonical deployment metadata and
  `deployments/src/reference/payment-deployments.schema.json` for its EVM,
  Solana and Casper registry files. Node generated registry files are
  regenerated from these inputs, never edited by hand. See
  [ADR 0007](docs/adr/0007-payment-deployment-schema.md).
- The deployments package exposes curated NEAR ABI documents through the
  existing `ArtifactRegistry` pattern. See
  [ADR 0008](docs/adr/0008-near-abi-artifact-access.md).
- `mcp/` adapts the public Node SDK to stdio tools. It consumes the published Node
  package; source changes require a packed SDK integration test. Operator config,
  wallet loading, SSRF-safe fetch, and tool dispatch are separate boundaries.
  Agent skills are not bundled or served here; see
  [ADR 0009](docs/adr/0009-mcp-does-not-bundle-skill.md).
- `gate/` implements merchant paywall discovery and receipt access control.
  `python-gate/` is its Python port (ASGI/WSGI middleware); its tests replay
  scenarios recorded from the Node gate.
- `python/aifinpay/aifp1.py` owns Python payment negotiation, receipt verification
  and recovery; `settlement_v14.py` owns validation and EVM execution. Both SDKs
  bind explicitly selected EVM chains across quotes, RPC, tokens, receipts and
  journals. Polygon remains the default. Native ETH/AVAX/BNB/XRP never uses a POL
  rate or Python gas cap denominated in POL. OP gas budgets include an
  oracle-based L1/operator preflight estimate with a buffer; they cannot cap a
  future inclusion-time L1 fee on-chain.
- `wallet/`, `python/`, and `mcp-http/` are independent packages. Resolve release
  inputs from their manifests, lockfiles and build artifacts.

Current integration proposal and acceptance criteria:
[v1.4 public payment](docs/architecture/v14-public-payment.md).
Decision provenance: [ADR 0001](docs/adr/0001-v14-public-payment.md).

The conditional Solana extension retains these boundaries. Separate owner
`solanaV14` options and the exact packaged IDL drive Node
`settlement/solana.ts` and Python `settlement_solana_v14.py`; the ordinary
`fetchPaid`/`fetch_paid` facade dispatches them. Local Ed25519 proofs, exact SOL9
and classic SPL6 amounts, fee/rent preflight and same-signature recovery share the
existing private wallet ledger. Failure-only fee accounting is canonical-proof
bound and atomic; it cannot refund successful spending. Public history/quota
preserve payer case and select cluster/program independently. Availability is
enforced by [the resolver](node/src/deployments/solana.ts) using generated
registry metadata. Source checks, deployed ELF/governance and funded acceptance
are separate. See [ADR0004](docs/adr/0004-solana-payment-flow.md).

The user-approved full-flow extension retains this architecture and reuses the
existing EVM v1.4 kernel across the current nine mainnets. Caller-authorized
chain/native/token metadata and network-specific gas estimates remain separate
from unchanged generated deployment trust and production activation. Additive
token denomination fields are coordinated with the backend; USD micro-units and
existing Polygon/Base defaults remain compatible. See
[ADR 0003](docs/adr/0003-full-evm-payment-flow.md). This proposal is not a claim of
production activation or paid acceptance on every network.

An embedding MCP host may inject a programmatic viem EVM wallet client. The
client's local account signs message/typed-data and raw transactions; the
existing v1.4 flow persists those signed bytes before broadcasting on the
independently selected RPC. JSON-RPC/send-only and smart-account clients are
refused. Its account and chain must match the selected EVM payment identity.
Local identity remains responsible for Solana and read-only identity surfaces;
the stdio CLI and `@aifinpay/wallet` local-keystore flow are unchanged. See
[ADR 0006](docs/adr/0006-programmatic-evm-wallet-client.md).

No contract ABI, role, receipt format, or merchant discovery ownership change is
required. The existing trust boundaries remain in place; enablement is conditional
on verified supported deployment metadata and an explicit operator spending cap.
