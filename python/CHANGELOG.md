## 2.16.1 — package author

The package author is AiFinPay instead of CoinSecurities (SECCO). No
code change since 2.16.0.

## 2.16.0 — Agent Passport client for `/v1/passports`

Added `aifinpay.passport`, the Python client for the backend's `/v1/passports`
routes, at parity with `@aifinpay/agent` 4.1.0 and replaying the same contract
fixture (`contract-fixtures/passport/`). It needs only the base dependencies,
so it also works on the `legacy` install. Nothing was removed: this package had
no earlier passport helpers.

Added, exported from `aifinpay`:

- `AgentPassportError` (`code`, `status`, `reason`), a subclass of
  `AiFinPayError`.
- `verify_agent_passport_token`, `resolve_agent_passport`,
  `find_agent_passport_by_wallet`.
- `issue_agent_passport`, `get_agent_passport`, `get_agent_passport_addresses`,
  `update_agent_passport`, `get_agent_passport_token`,
  `list_agent_passport_events`.
- `bind_agent_passport_wallet`, `revoke_agent_passport_wallet`,
  `rotate_agent_passport_holder_key`.
- `report_agent_passport_device`, `list_agent_passport_devices`,
  `validate_agent_passport_device_manifest`,
  `minimal_agent_passport_device_manifest`, `agent_passport_device_id_hash`.
- `normalize_agent_passport_identifier`, `normalize_agent_passport_wallet`,
  `generate_agent_passport_holder_keypair`,
  `sign_agent_passport_holder_message`, `agent_passport_request_signature`,
  `agent_passport_issue_message`, `agent_passport_bind_wallet_message`,
  `agent_passport_rotate_key_message`.

Behaviour:

- A passport token is verified against the JWKS of the configured issuer
  (`<base_url>/.well-known/jwks.json`, default `https://api.aifinpay.io`, the
  receipt issuer) or a `jwks` passed in; no issuer key is pinned. A resolved
  public view is returned only when it agrees with its verified token.
- Before the holder key or `sign_wallet` signs a challenge, the client rebuilds
  the message from its own inputs and refuses any other text.
- Signed requests carry `AIFP-Passport-Signature` over the exact body bytes
  sent, with a fresh nonce per request.
- The receipt check of the paid-fetch flow refuses a passport token, and the
  passport verifier refuses a receipt; tests prove both with the backend's
  fixtures.

## 2.15.0 — Python 3.11 or later

- `requires-python` is `>=3.11`, the oldest Python release still supported
  upstream; 3.9 and 3.10 are end-of-life. The fixed `aiohttp`, `requests`,
  `urllib3`, `multidict` and `black` releases do not support 3.9, so `uv.lock`
  resolved known-vulnerable versions for it (`uv audit` reported 80
  advisories, all on the 3.9 branch). The lock now has no 3.9 or 3.10 branch;
  the versions locked for 3.11 and later are unchanged.
- The package classifiers list Python 3.11 to 3.15, the supported releases.
  CI tests 3.13.

## 2.14.0 — the LiFi bridge signs only for LiFi's router and reports refunds

Security:

- `bridge_execute` checks the quote's `transactionRequest` before signing. It
  had no check beyond the chain id, so a tampered quote could have the agent
  sign any transfer. It now signs only a transaction addressed to LiFi's router
  on the chain the wallet is on, pinned per chain id from LiFi's `/v1/chains`
  `diamondAddress` (`LIFI_ROUTERS`); a chain without a pin is refused. A token
  bridge may send no native value, a native bridge no more than quoted, and gas
  is capped at 3,000,000.
- `bridge_execute` refuses to sign when the RPC cannot return the router's
  bytecode, or returns none.

Changes:

- `bridge_wait_for_arrival` returns `"status"` `"partial"` and `"refunded"`.
  Before, a LiFi `DONE` counted as delivered whatever its substatus, so
  `DONE/REFUNDED` (funds back on the source chain) and `DONE/PARTIAL` (a
  different token arrived) came back as `"done"`. Only `DONE/COMPLETED` is
  `"done"` now; any other `DONE` substatus raises `AiFinPayError`.
- `EVM_CHAINS` and `USDC_NATIVE` add `arc`. `botchain` and `xrplevm` are
  removed from `EVM_CHAINS`: LiFi does not list them, so no bridge from or to
  them could be quoted.
- The rate-limit message and comments follow LiFi's rate-limit docs: the
  75-per-two-hours keyless limit applies to `/quote`, and `/status` is not on
  that list. Matches `@aifinpay/agent` 4.0.0.

## 2.13.1 — our API sees which SDK version calls it

- `aifp1_fetch` sends `User-Agent: aifinpay-agent-py/<version>` on `/v1/quote`
  (EVM and Solana), on every `/v1/pay` including recovery, and on the issuer's
  `jwks.json`, as it already did to the merchant. Price feeds and chain RPC are
  unchanged.

## 2.13.0 — the paying wallet signs every EVM quote

- Every EVM `/v1/quote` from `aifp1_fetch` carries a `quote_authorization`
  (`payer`, random `nonce`, `expires_at`, EIP-191 `signature`) over the statement
  the backend rebuilds; `evm_quote_authorization_message` builds it. Solana quotes
  are unchanged.
- Each signed nonce reserves budget, so a transport failure, a 5xx or an unreadable
  200 resends the same signed body, at most three times in all. Only a 410
  `evm_quote_authorization_expired` is signed again, once. A 409, 403 or any other
  4xx refuses at once. Matches `@aifinpay/agent` 2.17.0.

## 2.12.0 — the AIFP-1 fee comes from the quote

- `fetch_paid` reads the AIFP-1 protocol fee from the quote (`fee_bps`,
  `fee_policy.treasury_bps`) instead of fixing it at 100 bps. Both must agree, be
  a whole number of bps within the contract cap, the legs must match it, and the
  live v1.4 EVM and Solana route profiles must carry the same fee. A quote that
  states no usable fee is refused. `V14ExecutionContext` has `expected_fee_bps`;
  `settlement_solana_v14.prepare_settlement` requires `expected_fee_bps`.

## 2.11.2 — a batch for a section opens its page

- A batch for `/paid/` opens `/paid`, and one for `/paid/*` opens the section, as a gate
  reads them. A read of the section page settled again.

## 2.11.1 — `aifp1_fetch` names the account that paid

- `aifp1_fetch` without `agent_id` sends `AIFP-Agent-Id` with the account's address,
  as `@aifinpay/agent` does. Without it a gate that binds a receipt to its payer
  answered 403 after the agent had paid, and a content site's gate took the first
  request for a human reader.

## 2.11.0 — the default batch is the minimum the 402 advertises

- `fetch_paid` without `units` buys the smallest batch the 402 states:
  `min_units`, or `min_requests` × `unit_weight`. Without one it buys $0.02
  worth at `base_unit_price_usd` (40 units at $0.0005), previously $0.10. A
  higher server minimum still fails at `/v1/quote` with a 400 naming it.
  Matches `@aifinpay/agent` 2.14.0.

## 2.10.0 — an already-paid purchase is a typed outcome

- Within a minute of a settled purchase, `/v1/quote` answers the same payer and
  resource with `active_receipt` instead of a quote, so a retry cannot buy
  twice. `fetch_paid` now raises `Aifp1ActiveReceiptError`
  (`code = "AIFP1_ACTIVE_RECEIPT"`, a subclass of `Aifp1QuoteError`) with
  `receipt_id`, `tx_ref`, `chain`, `merchant_id`, `resource`, `settled_at`, and
  `journal_path` when this agent's journal holds that transaction. Nothing is
  quoted, signed or paid; call `agent.recover_paid(e.journal_path)`. A Solana
  quote admission no longer stores that answer as its quote. Matches
  `@aifinpay/agent` 2.13.0.

## 2.9.4 — Arc Testnet receipts

- The default Arc Testnet RPC is now `rpc.drpc.testnet.arc.io`; the previous
  one served a stale "no receipt yet" for minutes after a transaction was
  mined. Matches `@aifinpay/agent` 2.12.4.

## 2.9.3 — existing Solana payer nonce accounts

- The deployed Solana splitter stores 0 in `PayerNonce.bump`. The pre-payment
  check required the stored byte to equal the PDA bump, so after a payer's
  first settlement every later Solana payment was refused with "Solana payer
  nonce mismatch". The account is still read at its derived address and
  checked for owner, discriminator, length, payer and nonce. Matches `@aifinpay/agent` 2.12.2.

## 2.9.2 — expired Solana admissions that no longer verify

- A Solana quote admission that expired without being reserved is now closed
  even when its quote no longer verifies (`SOLANA_V14_INVALID`). Such a quote
  was never signed or sent, but the failed check left the admission open and
  every later Solana payment from that ledger was refused. Matches
  `@aifinpay/agent` 2.12.1.

## 2.9.1 — Arc splitter getters

- The pre-payment deployment check reads `TOKEN_LIST()` / `PROFILES()` (the
  linted ABI in `@aifinpay/deployments` 2.1.3) on Arc and every later EVM
  deployment, and `tokenList()` / `profiles()` only on the splitters deployed
  before it. Every Arc payment was refused before signing. Matches
  `@aifinpay/agent` 2.11.2.

## 2.9.0 — BOT Chain (USDT only)

- `fetch_paid(chain="botchain")` pays only in its pinned USDT
  (`asset="USDT"` required). BOT pays gas but has no USD price source, so an
  omitted asset or `asset="BOT"` is refused before quoting, and the executor
  refuses `settleNative` on BOT Chain. Matches `@aifinpay/agent` 2.11.0.
- `payment_chains.native_payable(chain)`: False on `stablecoinOnly` and
  `noNativePayment` chains.

## 2.8.0 — Arc and Arc Testnet (USDC only); Solana records enabled

- Generated pins come from `@aifinpay/deployments` 2.1.0: both Solana v1.4
  records resolve enabled (ADR-007) and Arc/Arc Testnet are added.
- `fetch_paid(chain="arc" | "arctestnet")` pays only in the 6-decimal USDC
  ERC-20 (`asset="USDC"` required; native gas is the same USDC in 18 decimals,
  so there is no native quote). EURC is not offered. `max_gas_wei` is in native
  USDC (10**18 = $1); gas and the gross are checked against one balance.
- `arctestnet` accepts only `network_mode: "test"` quotes; other EVM chains
  only live ones. A native quote whose signed call names a token is refused.

## 2.7.1 — Codex is a framework

- `codex` joins `AGENT_FRAMEWORKS`, matching `@aifinpay/agent` 2.9.0 and the
  backend whitelist. A Python agent run by Codex can now say so instead of
  being counted as "Independent". Anything outside the list is still refused at
  construction; `codex-mcp-client` (the MCP client name) is not a framework.

## 2.7.0 — name the AI client that pays

- New `framework` option on `AiFinPayAgent` (all constructors) and the legacy
  `Agent`. When set, `fetch_paid` sends `AIFP-Agent-Framework: <value>` on the
  first request that may answer 402, `/v1/quote`, `/v1/pay` and the paid retry;
  `recover_paid` sends it on `/v1/pay`; `Agent` sends it on every request of its
  session. Price sources, RPCs and the issuer's JWKS are not sent it. Unset
  sends no header.
- Accepted values are exported as `aifinpay.AGENT_FRAMEWORKS`: `chatgpt`,
  `claude`, `perplexity`, `gemini`, `cursor`, `openai-agents`, `windsurf`,
  `custom`. Anything else raises `AiFinPayError` at construction.
- No payment, fee, receipt or settlement change.

## 2.6.1 — every request from `fetch_paid` declares the agent

- `fetch_paid` sends `User-Agent: aifinpay-agent-py/<version>` and
  `AIFP-Agent-Id: <agent address>` on the first request and on every paid
  retry, as the Node client does with `AIFP-Agent-Id`. Until now the first GET
  carried `python-requests/x.y` and no `AIFP-Agent-Id`, so a content site
  deciding with `@aifinpay/gate`'s `knownAiAgent` took the agent for a human
  reader and served the page free; the agent never met the 402 it was built to
  pay. No protocol, receipt or gate change.
- The User-Agent version is read from the installed package; the legacy
  `Agent` session used to send a literal `aifinpay-agent-py/1.0.0`.

## 2.6.0 — gateway sites keep the merchant they were first paid as

- `fetch_paid` pins each `https://gateway.aifinpay.io/<slug>` site to the
  merchant it was first paid as, in `journal_dir/merchant-pins`, before any
  money moves. A 402 naming another merchant for that site raises
  `Aifp1MerchantChangedError` before any quote request.
  `allow_merchant_change=True` or `expected_merchant_id` allows a change for
  one call, and paying re-pins the site; `expected_merchant_id` also refuses
  any other merchant on any origin. An unreadable pin refuses payment.
- `410 {"error":"gateway_retired"}` raises `Aifp1GatewayRetiredError` after one
  request, with no quote or retry.
- 
## 2.5.2 — documentation refresh

- Remove transient package-cohort and deployment-availability snapshots from
  the README; point to installed registry and runtime/backend checks.

## 2.5.1

- Add optional per-call, in-memory reporting token on the intended canonical
  first-party quote request. It does not enter authorization, payment requests,
  receipt grants, journals or recovery records. No dependency changes.
