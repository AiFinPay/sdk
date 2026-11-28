# B2BSplitter v1.2 — Legacy Deployments (deprecated)

> **Deprecated — not recommended for use.** Splitter v1.2 is superseded by
> **v1.4** on every served network. Do not build new integrations against it;
> use the v1.4 records in this package (`@aifinpay/deployments`). These records
> are kept for history and migration audits only.

## Interface and migration

v1.2 added a `bytes32 paymentId` replay guard to prevent double-payment.
The native-settlement entrypoint was renamed from `payMatic` to `payNative`.
Payment IDs can be derived deterministically from an order ID using
`keccak256(orderId)`.

Use [deployments.json](deployments.json) for historical chain/address,
owner/treasury, runtime hash, fee and settlement records. Read its provenance
fields rather than relying on copied verification dates.

## Legacy fee structure

- `treasuryBps`: 100 (1%)
- `ipCreatorBps`: 1
- Merchant receives: 99% minus IP creator fee

These describe the legacy interface, not authorization to use it for a new
payment or a replacement for the selected record's economics.

## Verification

Select by chain and version, never address alone; matching addresses on different
chains do not imply matching runtime code or governance.

For migration audits, compare the actual record with live runtime code and
mutable owner/treasury state. Check settlement fields and the actual backend's
receipt verification before considering any settlement. A registry entry is
not proof of activation, and settlement-disabled records must not settle.

See the [registry verification checklist](../../INDEX.md) and
[route selection guards](../../../../../node/src/splitterRoutes.ts).
