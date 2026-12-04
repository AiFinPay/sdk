"""
Cross-chain orchestration via LiFi (Phase 1.5a — EVM↔EVM).

Mirrors `aifinpay-sdk/node/src/bridge/crossChain.ts`. We do NOT depend on a
LiFi-specific SDK — we call the public REST API at https://li.quest/v1
directly with `requests`, so the SDK footprint stays tiny and the flow
is easy to mock in tests.

Architectural note — Obsidian/21 - Unified Agent Economy.md non-goal:
    "We do not move funds ourselves. Cross-chain settlement is delegated
     to established bridges (LiFi, Jupiter, Wormhole) — we orchestrate
     the sequence and the agent signs every step."

This file is the orchestration layer for EVM↔EVM. Solana↔EVM will live
in `cross_chain_solana.py` (Phase 1.5b: Wormhole/deBridge + Jupiter swap).
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

import requests

from .errors import AiFinPayError

LIFI_API = "https://li.quest/v1"

# LiFi's public API answers callers without an API key, within limits listed
# at https://docs.li.fi/api-reference/rate-limits and reported on every
# response in the `ratelimit-limit`, `ratelimit-remaining` and
# `ratelimit-reset` headers. This SDK sends no key. Keyless /quote has the
# tight budget (75 requests per two hours). /status is not named on that page;
# it falls under the looser per-minute limit for other public endpoints.
#
# A 20s poll keeps a full 30-minute wait at 90 status requests, so one long
# Circle CCTP transfer does not crowd out other callers sharing the address.
# The backoff on an unreadable answer handles the 429s that still happen.
DEFAULT_POLL_INTERVAL_MS = 20_000

# Unreadable answers in a row before we stop guessing — low enough that a
# rate-limited caller finds out quickly, high enough to ride out a transient
# 502 from a bridge aggregator mid-transfer.
MAX_UNREADABLE_POLLS = 5

# ── Supported EVM chains for cross-chain settlement ──────────────────────
# EVM chain IDs (canonical, used by both web3.py and LiFi). Only chains that
# LiFi's https://li.quest/v1/chains lists: botchain, xrplevm and amoy are not
# there, so they are not here.
EVM_CHAINS: dict[str, int] = {
    "ethereum": 1,
    "polygon": 137,
    "bsc": 56,
    "arbitrum": 42161,
    "optimism": 10,
    "base": 8453,
    "robinhood": 4663,
    "avalanche": 43114,
    "unichain": 130,
    "arc": 5042,
}

# USDC token addresses per chain. Native (Circle CCTP) variant where it
# exists; bridged USDC.e listed in `USDC_BRIDGED` for legacy compatibility.
USDC_NATIVE: dict[str, str] = {
    "ethereum": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    "polygon": "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    "bsc": "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
    "arbitrum": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    "optimism": "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    "base": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "robinhood": "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34",  # USDe (Ethena); no Circle USDC on Robinhood
    "avalanche": "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E",
    "unichain": "0x078D782b760474a361dDA0AF3839290b0EF57AD6",
    "arc": "0x3600000000000000000000000000000000000000",
}

USDC_BRIDGED: dict[str, str] = {
    "polygon": "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
    "arbitrum": "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8",
}


# LiFi's sentinel for "the chain's own coin", plus the zero address some
# integrators use for the same thing.
_NATIVE_SENTINELS = frozenset(
    {"0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "0x0000000000000000000000000000000000000000"}
)

# A bridge should never need more than this much gas. The cap is generous —
# real LiFi routes land far below it — and exists so a quote cannot name a
# number that empties the wallet through the fee alone.
MAX_BRIDGE_GAS = 3_000_000

# LiFi's router (the "diamond") on each bridge chain, keyed by chain id. These
# are trust pins: bridge_execute() signs only transactions addressed to the
# router of the chain the wallet is on. Source: `diamondAddress` in
# https://li.quest/v1/chains. The address is not the same everywhere —
# Robinhood, Unichain and Arc each have their own — so a new chain needs its
# own entry, checked against that endpoint; without one, bridging from it is
# refused.
LIFI_ROUTERS: dict[int, str] = {
    EVM_CHAINS["ethereum"]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
    EVM_CHAINS["polygon"]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
    EVM_CHAINS["bsc"]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
    EVM_CHAINS["arbitrum"]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
    EVM_CHAINS["optimism"]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
    EVM_CHAINS["base"]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
    EVM_CHAINS["robinhood"]: "0xb477751b76cf82d00a686a1232f5fcd772414af3",
    EVM_CHAINS["unichain"]: "0x864b314d4c5a0399368609581d3e8933a63b9232",
    EVM_CHAINS["arc"]: "0xa4072583658fae592a3506a42431cb6316a8d40b",
    EVM_CHAINS["avalanche"]: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",
}


# ── Dataclasses ─────────────────────────────────────────────────────────


@dataclass
class BridgeQuoteFrom:
    chain: str
    token: str
    amount: str


@dataclass
class BridgeQuoteTo:
    chain: str
    token: str
    amount: str
    amount_min: str


@dataclass
class BridgeQuoteFees:
    bridge_usd: float
    gas_usd: float
    total_usd: float


@dataclass
class BridgeQuote:
    """Subset of LiFi's quote response; full payload in `raw_quote`."""

    from_: BridgeQuoteFrom
    to: BridgeQuoteTo
    fees: BridgeQuoteFees
    eta_seconds: int
    bridge_tool: str
    raw_quote: dict[str, Any] = field(default_factory=dict)


@dataclass
class BridgeReceipt:
    source_tx: str
    source_chain: str
    dest_chain: str
    bridge_tool: str
    status: str  # "submitted" | "pending" | "done" | "failed"
    dest_tx: [str] = None


# ── Quote ───────────────────────────────────────────────────────────────


def bridge_quote(
    *,
    from_chain: str,
    to_chain: str,
    from_token: str,
    to_token: str,
    from_amount: str,
    from_address: str,
    to_address: [str] = None,
    slippage: [float] = None,
    integrator: str = "aifinpay",
    timeout: float = 30.0,
) -> BridgeQuote:
    """Fetch a cross-chain quote from LiFi.

    `from_amount` is in base units as a string (USDC = 6 decimals, so $1.00
    is "1000000"). Use the convenience method on `AiFinPayAgent.bridge_quote`
    to pass `amount_usdc` directly.

    `integrator` is forwarded to LiFi for analytics + revenue share with
    project partners; defaults to "aifinpay" so all our agent-driven volume
    is tagged.
    """
    if from_chain not in EVM_CHAINS:
        raise AiFinPayError(f"bridge_quote: unknown from_chain {from_chain!r}")
    if to_chain not in EVM_CHAINS:
        raise AiFinPayError(f"bridge_quote: unknown to_chain {to_chain!r}")

    params: dict[str, Any] = {
        "fromChain": EVM_CHAINS[from_chain],
        "toChain": EVM_CHAINS[to_chain],
        "fromToken": from_token,
        "toToken": to_token,
        "fromAmount": from_amount,
        "fromAddress": from_address,
        "integrator": integrator,
    }
    if to_address is not None:
        params["toAddress"] = to_address
    if slippage is not None:
        params["slippage"] = slippage

    r = requests.get(f"{LIFI_API}/quote", params=params, timeout=timeout)
    if not r.ok:
        detail = (r.text or "<unreadable>")[:300]
        raise AiFinPayError(
            f"bridge_quote: LiFi /quote returned {r.status_code} for " f"{from_chain}->{to_chain}: {detail}"
        )
    j = r.json()

    estimate = j.get("estimate", {}) or {}
    fee_costs = estimate.get("feeCosts") or []
    gas_costs = estimate.get("gasCosts") or []
    bridge_usd = sum(float(f.get("amountUSD", 0) or 0) for f in fee_costs)
    gas_usd = sum(float(g.get("amountUSD", 0) or 0) for g in gas_costs)

    tool_details = j.get("toolDetails") or {}
    bridge_tool = tool_details.get("name") or j.get("tool", "")

    return BridgeQuote(
        from_=BridgeQuoteFrom(
            chain=from_chain,
            token=from_token,
            amount=str(estimate.get("fromAmount", from_amount)),
        ),
        to=BridgeQuoteTo(
            chain=to_chain,
            token=to_token,
            amount=str(estimate.get("toAmount", "0")),
            amount_min=str(estimate.get("toAmountMin", "0")),
        ),
        fees=BridgeQuoteFees(
            bridge_usd=bridge_usd,
            gas_usd=gas_usd,
            total_usd=bridge_usd + gas_usd,
        ),
        eta_seconds=int(estimate.get("executionDuration") or 0),
        bridge_tool=bridge_tool,
        raw_quote=j,
    )


# ── Execute ─────────────────────────────────────────────────────────────


def _to_int(v: Any) -> int:
    """LiFi sends value / gasLimit as hex strings; accept ints and decimals too."""
    if v is None or v == "":
        return 0
    if isinstance(v, str):
        return int(v, 0)
    return int(v)


def _assert_quote_matches_transaction(quote: BridgeQuote, tx: dict[str, Any], chain_id: int, web3: Any) -> None:
    """Refuse to sign a transaction that does not match the quote it came with.

    `raw_quote` is whatever an HTTP response (or a caller) said, so its
    `transactionRequest` could have the agent sign a transfer of its own funds
    to any address. The calldata is the router's business; what this checks
    are the shapes that move money in ways the quote never described:

    - The destination must be LiFi's router on the chain the wallet is on.
      "Any contract" is not enough: the token contract is a contract, and
      `transfer(attacker, balance)` sent to it passes every other check here.
    - Bridging an ERC-20 sends no native value; bridging the native coin sends
      at most the amount quoted.
    - Gas is capped at MAX_BRIDGE_GAS.
    - The router must have code. If the RPC cannot say, nothing is signed.
    """
    router = LIFI_ROUTERS.get(chain_id)
    if not router:
        raise AiFinPayError(f"bridge_execute: no LiFi router is pinned for chain {chain_id} — refusing to sign.")
    to = str(tx.get("to") or "")
    if to.lower() != router:
        raise AiFinPayError(
            f"bridge_execute: quote sends the transaction to {to}, which is not the LiFi router "
            f"{router} on chain {chain_id} — refusing to sign."
        )

    value = _to_int(tx.get("value"))
    from_token = str(quote.from_.token or "").lower()
    quoted_amount = _to_int(quote.from_.amount or "0")
    bridging_native = from_token in _NATIVE_SENTINELS
    if not bridging_native and value != 0:
        raise AiFinPayError(
            f"bridge_execute: quote bridges token {quote.from_.token} but the transaction sends "
            f"{value} native units. A token bridge sends no native value — refusing to sign."
        )
    if bridging_native and value > quoted_amount:
        raise AiFinPayError(
            f"bridge_execute: transaction sends {value} native units but the quote is for "
            f"{quoted_amount} — refusing to sign for more than was quoted."
        )

    gas = _to_int(tx.get("gasLimit"))
    if gas > MAX_BRIDGE_GAS:
        raise AiFinPayError(
            f"bridge_execute: quote asks for {gas} gas, above the {MAX_BRIDGE_GAS} ceiling — refusing to sign."
        )

    try:
        code = web3.eth.get_code(web3.to_checksum_address(to))
    except Exception as e:
        raise AiFinPayError(f"bridge_execute: could not confirm that {to} has code ({e!r}) — refusing to sign.") from e
    if not code or code == "0x":
        raise AiFinPayError(
            f"bridge_execute: quote sends funds to {to}, which has no code. Bridge routers are "
            f"contracts — refusing to sign a transfer to a plain address."
        )


def bridge_execute(
    quote: BridgeQuote,
    *,
    evm_account: Any,  # eth_account.LocalAccount
    web3: Any,  # web3.Web3 instance connected to source chain
) -> BridgeReceipt:
    """Submit the source-chain transaction returned by `bridge_quote()`.

    Signs and submits the LiFi-returned `transactionRequest` on the SOURCE
    chain with the agent's EVM key. Returns once source-side inclusion is
    confirmed; dest-side arrival is async — call `bridge_wait_for_arrival(
    receipt.source_tx)` if you need to block on it.

    The agent signs and submits. AiFinPay never touches the funds.

    Note: web3.py is a required dependency of this SDK (declared in
    pyproject.toml), so this method works out of the box. The caller must
    pass a Web3 instance already pointed at the source chain's RPC — we
    don't switch chains for the caller, matching the Node SDK's explicit
    choice to keep this primitive small.
    """
    raw = quote.raw_quote or {}
    tx = raw.get("transactionRequest")
    if not tx:
        raise AiFinPayError(
            "bridge_execute: quote has no transactionRequest — likely returned " "by /quote/toAmount which we don't use"
        )

    # Sanity-check the Web3 instance is on the source chain.
    try:
        chain_id = web3.eth.chain_id
    except Exception as e:
        raise AiFinPayError(f"bridge_execute: web3 not connected: {e}") from e
    expected_chain_id = int(tx.get("chainId", EVM_CHAINS[quote.from_.chain]))
    if chain_id != expected_chain_id:
        raise AiFinPayError(
            f"bridge_execute: web3 is on chain {chain_id}, quote requires " f"{expected_chain_id} ({quote.from_.chain})"
        )

    _assert_quote_matches_transaction(quote, tx, chain_id, web3)

    # Build the tx. LiFi returns hex strings for value / gasLimit.
    value = _to_int(tx.get("value"))
    gas_limit = _to_int(tx.get("gasLimit"))

    nonce = web3.eth.get_transaction_count(evm_account.address)
    tx_payload: dict[str, Any] = {
        "from": evm_account.address,
        "to": tx["to"],
        "data": tx["data"],
        "value": value,
        "nonce": nonce,
        "chainId": expected_chain_id,
        "gasPrice": web3.eth.gas_price,
    }
    if gas_limit:
        tx_payload["gas"] = gas_limit
    else:
        try:
            tx_payload["gas"] = int(web3.eth.estimate_gas(tx_payload) * 1.2)
        except Exception:
            tx_payload["gas"] = 500_000  # safe default for bridge txs

    signed = web3.eth.account.sign_transaction(tx_payload, evm_account.key)
    # web3 v7: raw_transaction; v6: rawTransaction — support both.
    raw = getattr(signed, "raw_transaction", None)
    if raw is None:
        raw = signed.rawTransaction
    tx_hash = web3.eth.send_raw_transaction(raw)
    receipt = web3.eth.wait_for_transaction_receipt(tx_hash, timeout=180)
    tx_hash_hex = tx_hash.hex() if hasattr(tx_hash, "hex") else str(tx_hash)
    if not tx_hash_hex.startswith("0x"):
        tx_hash_hex = "0x" + tx_hash_hex

    if receipt.status != 1:
        return BridgeReceipt(
            source_tx=tx_hash_hex,
            source_chain=quote.from_.chain,
            dest_chain=quote.to.chain,
            bridge_tool=quote.bridge_tool,
            status="failed",
        )
    return BridgeReceipt(
        source_tx=tx_hash_hex,
        source_chain=quote.from_.chain,
        dest_chain=quote.to.chain,
        bridge_tool=quote.bridge_tool,
        status="submitted",
    )


# ── Status polling ──────────────────────────────────────────────────────


def bridge_wait_for_arrival(
    source_tx_hash: str,
    *,
    poll_interval_ms: int = DEFAULT_POLL_INTERVAL_MS,
    timeout_ms: int = 30 * 60 * 1000,
    request_timeout: float = 30.0,
) -> dict[str, Any]:
    """Poll LiFi's /v1/status for cross-chain arrival.

    Stargate/Across typically finalise in 30s-3min; Circle CCTP can take
    15-25min on Polygon side. Returns a dict with::

        {"status": "done" | "partial" | "refunded" | "failed",
         "dest_tx": str | None, "raw": ...}

    From LiFi's status and substatus:

    - ``done``: DONE/COMPLETED — the requested token arrived.
    - ``partial``: DONE/PARTIAL — funds arrived on the destination chain, but
      as a different token from the one quoted.
    - ``refunded``: DONE/REFUNDED — funds went back to the sender on the
      source chain.
    - ``failed``: FAILED or INVALID.

    Only ``done`` means the destination holds what was asked for. A DONE with
    any other substatus raises `AiFinPayError`, as does a timeout.
    """
    poll_s = poll_interval_ms / 1000.0
    deadline = time.time() + (timeout_ms / 1000.0)
    consecutive_unreadable = 0
    last_status_code = 0

    while time.time() < deadline:
        try:
            r = requests.get(
                f"{LIFI_API}/status",
                params={"txHash": source_tx_hash},
                timeout=request_timeout,
            )
            if r.ok:
                consecutive_unreadable = 0
                j = r.json()
                status = j.get("status")
                if status == "DONE":
                    substatus = j.get("substatus")
                    dest_tx = (j.get("receiving") or {}).get("txHash")
                    if substatus == "COMPLETED":
                        return {"status": "done", "dest_tx": dest_tx, "raw": j}
                    if substatus == "PARTIAL":
                        return {"status": "partial", "dest_tx": dest_tx, "raw": j}
                    if substatus == "REFUNDED":
                        return {"status": "refunded", "dest_tx": None, "raw": j}
                    # An end state we cannot classify is not a delivery.
                    raise AiFinPayError(
                        f"bridge_wait_for_arrival: LiFi reports {source_tx_hash} DONE with "
                        f"unrecognised substatus {substatus!r}; not treating it as delivered. "
                        f"Check it at https://scan.li.fi/tx/{source_tx_hash}"
                    )
                if status in ("FAILED", "INVALID"):
                    return {"status": "failed", "dest_tx": None, "raw": j}
                time.sleep(poll_s)
                continue

            # A non-2xx answer used to fall through to the same sleep as
            # "still in flight", making "LiFi would not tell us" identical to
            # "it has not arrived": a rate-limited poll was read as in-flight,
            # and at the deadline this announced that the transfer had not
            # finalised — for a transfer that had.
            consecutive_unreadable += 1
            last_status_code = r.status_code
            if consecutive_unreadable >= MAX_UNREADABLE_POLLS:
                hint = ""
                if r.status_code == 429:
                    hint = (
                        "LiFi is rate-limiting this caller (see the ratelimit-* response "
                        "headers and https://docs.li.fi/api-reference/rate-limits); "
                        "raise poll_interval_ms. "
                    )
                raise AiFinPayError(
                    f"bridge_wait_for_arrival: cannot READ the status of {source_tx_hash} — "
                    f"LiFi answered {r.status_code} {consecutive_unreadable} times in a row. "
                    f"This is a failure to observe the transfer, NOT evidence that it failed: "
                    f"the funds may already have arrived. {hint}"
                    f"Check it directly at https://scan.li.fi/tx/{source_tx_hash}"
                )

            retry_after = r.headers.get("retry-after")
            try:
                backoff = float(retry_after) if retry_after else 0.0
            except ValueError:
                backoff = 0.0
            if backoff <= 0:
                backoff = poll_s * (2 ** consecutive_unreadable)
            time.sleep(max(0.0, min(backoff, deadline - time.time())))
            continue
        except requests.RequestException as exc:
            # A blip is worth riding out — a 25-minute CCTP bridge should not
            # lose its observation to one dropped connection. A sustained
            # outage is not a blip, and used to be swallowed silently for the
            # full thirty minutes; it now surfaces on the same counter as an
            # unreadable HTTP answer, because "the network is down" and "LiFi
            # will not answer" are the same fact to the caller.
            consecutive_unreadable += 1
            if consecutive_unreadable >= MAX_UNREADABLE_POLLS:
                raise AiFinPayError(
                    f"bridge_wait_for_arrival: cannot REACH LiFi to read the status of "
                    f"{source_tx_hash} — {consecutive_unreadable} consecutive network "
                    f"failures, last was {exc!r}. This is a failure to observe the "
                    f"transfer, NOT evidence that it failed. Check it directly at "
                    f"https://scan.li.fi/tx/{source_tx_hash}"
                ) from exc
        time.sleep(poll_s)

    # Deliberately does not say the transfer failed. At the deadline we know
    # only that we never saw it complete, and the two are different facts —
    # one is actionable by the agent, the other sends it re-sending money that
    # is already on the other side.
    seen = f" (last status response: HTTP {last_status_code})" if last_status_code else ""
    raise AiFinPayError(
        f"bridge_wait_for_arrival: gave up after {timeout_ms}ms without observing "
        f"completion of {source_tx_hash}. The transfer may still be in flight or "
        f"already done{seen}. Check it at https://scan.li.fi/tx/{source_tx_hash}"
    )
