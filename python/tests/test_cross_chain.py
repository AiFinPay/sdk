"""Cross-chain orchestration tests. Run: python -m pytest tests/test_cross_chain.py"""

from __future__ import annotations

import json
from unittest.mock import MagicMock, patch

import pytest
import requests

from aifinpay import (
    EVM_CHAINS,
    USDC_NATIVE,
    BridgeQuote,
    bridge_execute,
    bridge_quote,
    bridge_wait_for_arrival,
)
from aifinpay.cross_chain import LIFI_ROUTERS, BridgeQuoteFees, BridgeQuoteFrom, BridgeQuoteTo
from aifinpay.errors import AiFinPayError

# ── Helpers ──────────────────────────────────────────────────────────────


def _ok_response(body: dict) -> requests.Response:
    r = requests.Response()
    r.status_code = 200
    r._content = json.dumps(body).encode()
    r.headers["Content-Type"] = "application/json"
    return r


def _err_response(status: int, text: str = "boom") -> requests.Response:
    r = requests.Response()
    r.status_code = status
    r._content = text.encode()
    return r


_SAMPLE_LIFI_QUOTE = {
    "estimate": {
        "fromAmount": "1000000",
        "toAmount": "999500",
        "toAmountMin": "998000",
        "feeCosts": [
            {"amountUSD": "0.12", "name": "stargate-fee"},
        ],
        "gasCosts": [
            {"amountUSD": "0.08"},
        ],
        "executionDuration": 47,
    },
    "transactionRequest": {
        "to": "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
        "data": "0xdeadbeef",
        "value": "0x0",
        "gasLimit": "0x186a0",
        "chainId": 8453,
    },
    "tool": "stargate",
    "toolDetails": {"name": "Stargate"},
    "action": {
        "fromChainId": 8453,
        "toChainId": 137,
        "fromToken": {"address": USDC_NATIVE["base"]},
        "toToken": {"address": USDC_NATIVE["polygon"]},
    },
}


# ── Constants ────────────────────────────────────────────────────────────


def test_evm_chains_match_node_sdk():
    assert EVM_CHAINS["polygon"] == 137
    assert EVM_CHAINS["base"] == 8453
    assert EVM_CHAINS["arbitrum"] == 42161


def test_usdc_native_addresses_present():
    for chain in ("ethereum", "polygon", "arbitrum", "optimism", "base", "unichain", "arc", "avalanche"):
        assert USDC_NATIVE[chain].startswith("0x")
        assert len(USDC_NATIVE[chain]) == 42


# ── bridge_quote ─────────────────────────────────────────────────────────


def test_bridge_quote_populates_dataclass():
    """Mock LiFi /quote and verify BridgeQuote is populated correctly."""
    with patch("aifinpay.cross_chain.requests.get") as mock_get:
        mock_get.return_value = _ok_response(_SAMPLE_LIFI_QUOTE)

        q = bridge_quote(
            from_chain="base",
            to_chain="polygon",
            from_token=USDC_NATIVE["base"],
            to_token=USDC_NATIVE["polygon"],
            from_amount="1000000",
            from_address="0xabc0000000000000000000000000000000000001",
        )

    assert isinstance(q, BridgeQuote)
    assert q.from_.chain == "base"
    assert q.from_.amount == "1000000"
    assert q.to.chain == "polygon"
    assert q.to.amount == "999500"
    assert q.to.amount_min == "998000"
    assert q.fees.bridge_usd == pytest.approx(0.12)
    assert q.fees.gas_usd == pytest.approx(0.08)
    assert q.fees.total_usd == pytest.approx(0.20)
    assert q.eta_seconds == 47
    assert q.bridge_tool == "Stargate"
    assert q.raw_quote["tool"] == "stargate"


def test_bridge_quote_sends_correct_lifi_params():
    """Verify we hit https://li.quest/v1/quote with the right query params."""
    with patch("aifinpay.cross_chain.requests.get") as mock_get:
        mock_get.return_value = _ok_response(_SAMPLE_LIFI_QUOTE)
        bridge_quote(
            from_chain="base",
            to_chain="polygon",
            from_token=USDC_NATIVE["base"],
            to_token=USDC_NATIVE["polygon"],
            from_amount="1000000",
            from_address="0xabc0000000000000000000000000000000000001",
            slippage=0.005,
        )

    args, kwargs = mock_get.call_args
    assert args[0] == "https://li.quest/v1/quote"
    params = kwargs["params"]
    assert params["fromChain"] == 8453
    assert params["toChain"] == 137
    assert params["fromToken"] == USDC_NATIVE["base"]
    assert params["toToken"] == USDC_NATIVE["polygon"]
    assert params["fromAmount"] == "1000000"
    assert params["fromAddress"] == "0xabc0000000000000000000000000000000000001"
    assert params["slippage"] == 0.005
    assert params["integrator"] == "aifinpay"


def test_bridge_quote_rejects_unknown_chain():
    with pytest.raises(AiFinPayError, match="unknown from_chain"):
        bridge_quote(
            from_chain="not-a-chain",
            to_chain="polygon",
            from_token=USDC_NATIVE["polygon"],
            to_token=USDC_NATIVE["polygon"],
            from_amount="1",
            from_address="0xabc",
        )


def test_bridge_quote_raises_on_lifi_http_error():
    with patch("aifinpay.cross_chain.requests.get") as mock_get:
        mock_get.return_value = _err_response(429, "rate limited")
        with pytest.raises(AiFinPayError, match="LiFi /quote returned 429"):
            bridge_quote(
                from_chain="base",
                to_chain="polygon",
                from_token=USDC_NATIVE["base"],
                to_token=USDC_NATIVE["polygon"],
                from_amount="1000000",
                from_address="0xabc",
            )


# ── bridge_execute guard ─────────────────────────────────────────────────

_ROUTER = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"
_ATTACKER = "0x000000000000000000000000000000000000dEaD"


def _base_quote(**tx_overrides) -> BridgeQuote:
    raw = json.loads(json.dumps(_SAMPLE_LIFI_QUOTE))
    raw["transactionRequest"].update(tx_overrides)
    return BridgeQuote(
        from_=BridgeQuoteFrom(chain="base", token=USDC_NATIVE["base"], amount="1000000"),
        to=BridgeQuoteTo(chain="polygon", token=USDC_NATIVE["polygon"], amount="999500", amount_min="998000"),
        fees=BridgeQuoteFees(bridge_usd=0, gas_usd=0, total_usd=0),
        eta_seconds=47,
        bridge_tool="Stargate",
        raw_quote=raw,
    )


def _web3(chain_id=8453, code=b"\x60\x80", code_error=None):
    w3 = MagicMock()
    w3.eth.chain_id = chain_id
    w3.to_checksum_address.side_effect = lambda a: a
    if code_error:
        w3.eth.get_code.side_effect = code_error
    else:
        w3.eth.get_code.return_value = code
    w3.eth.get_transaction_count.return_value = 0
    w3.eth.gas_price = 1
    w3.eth.send_raw_transaction.return_value = b"\x01" * 32
    w3.eth.wait_for_transaction_receipt.return_value = MagicMock(status=1)
    return w3


def _account():
    acct = MagicMock()
    acct.address = "0xabc0000000000000000000000000000000000001"
    return acct


def test_lifi_routers_cover_every_bridge_chain():
    assert set(LIFI_ROUTERS) == set(EVM_CHAINS.values())


def test_bridge_execute_signs_a_transaction_to_the_pinned_router():
    w3 = _web3()
    receipt = bridge_execute(_base_quote(), evm_account=_account(), web3=w3)
    assert receipt.status == "submitted"
    assert w3.eth.account.sign_transaction.call_args[0][0]["to"] == _ROUTER


def test_bridge_execute_refuses_the_token_contract_as_destination():
    # The token contract has code, so the old "destination is a contract"
    # check let `transfer(attacker, balance)` through.
    w3 = _web3()
    with pytest.raises(AiFinPayError, match="not the LiFi router"):
        bridge_execute(_base_quote(to=USDC_NATIVE["base"]), evm_account=_account(), web3=w3)
    w3.eth.account.sign_transaction.assert_not_called()


def test_bridge_execute_refuses_a_plain_address():
    w3 = _web3()
    with pytest.raises(AiFinPayError, match="not the LiFi router"):
        bridge_execute(_base_quote(to=_ATTACKER), evm_account=_account(), web3=w3)
    w3.eth.account.sign_transaction.assert_not_called()


def test_bridge_execute_refuses_a_chain_without_a_pinned_router():
    w3 = _web3(chain_id=677)
    with pytest.raises(AiFinPayError, match="no LiFi router is pinned for chain 677"):
        bridge_execute(_base_quote(chainId=677), evm_account=_account(), web3=w3)
    w3.eth.account.sign_transaction.assert_not_called()


def test_bridge_execute_refuses_when_the_router_code_cannot_be_read():
    w3 = _web3(code_error=ConnectionError("rpc down"))
    with pytest.raises(AiFinPayError, match="could not confirm"):
        bridge_execute(_base_quote(), evm_account=_account(), web3=w3)
    w3.eth.account.sign_transaction.assert_not_called()


def test_bridge_execute_refuses_when_the_router_has_no_code():
    w3 = _web3(code=b"")
    with pytest.raises(AiFinPayError, match="has no code"):
        bridge_execute(_base_quote(), evm_account=_account(), web3=w3)
    w3.eth.account.sign_transaction.assert_not_called()


def test_bridge_execute_refuses_native_value_on_a_token_bridge():
    w3 = _web3()
    with pytest.raises(AiFinPayError, match="sends no native value"):
        bridge_execute(_base_quote(value="0x1"), evm_account=_account(), web3=w3)
    w3.eth.account.sign_transaction.assert_not_called()


def test_bridge_execute_refuses_gas_above_the_ceiling():
    w3 = _web3()
    with pytest.raises(AiFinPayError, match="ceiling"):
        bridge_execute(_base_quote(gasLimit=hex(3_000_001)), evm_account=_account(), web3=w3)
    w3.eth.account.sign_transaction.assert_not_called()


# ── bridge_wait_for_arrival ──────────────────────────────────────────────


def test_bridge_wait_for_arrival_returns_done():
    with patch("aifinpay.cross_chain.requests.get") as mock_get, patch("aifinpay.cross_chain.time.sleep") as _sleep:
        mock_get.return_value = _ok_response(
            {
                "status": "DONE",
                "substatus": "COMPLETED",
                "receiving": {"txHash": "0xdest"},
            }
        )
        out = bridge_wait_for_arrival("0xsrc", poll_interval_ms=1, timeout_ms=1000)
    assert out["status"] == "done"
    assert out["dest_tx"] == "0xdest"


@pytest.mark.parametrize(
    ("substatus", "expected", "dest_tx"),
    [("PARTIAL", "partial", "0xdest"), ("REFUNDED", "refunded", None)],
)
def test_bridge_wait_for_arrival_does_not_call_a_refund_or_partial_done(substatus, expected, dest_tx):
    with patch("aifinpay.cross_chain.requests.get") as mock_get, patch("aifinpay.cross_chain.time.sleep"):
        mock_get.return_value = _ok_response(
            {"status": "DONE", "substatus": substatus, "receiving": {"txHash": "0xdest"}}
        )
        out = bridge_wait_for_arrival("0xsrc", poll_interval_ms=1, timeout_ms=1000)
    assert out["status"] == expected
    assert out["dest_tx"] == dest_tx


@pytest.mark.parametrize("substatus", [None, "SOMETHING_NEW"])
def test_bridge_wait_for_arrival_raises_on_an_unrecognised_done_substatus(substatus):
    with patch("aifinpay.cross_chain.requests.get") as mock_get, patch("aifinpay.cross_chain.time.sleep"):
        mock_get.return_value = _ok_response({"status": "DONE", "substatus": substatus})
        with pytest.raises(AiFinPayError, match="not treating it as delivered"):
            bridge_wait_for_arrival("0xsrc", poll_interval_ms=1, timeout_ms=1000)


def test_bridge_wait_for_arrival_returns_failed():
    with patch("aifinpay.cross_chain.requests.get") as mock_get, patch("aifinpay.cross_chain.time.sleep") as _sleep:
        mock_get.return_value = _ok_response({"status": "FAILED"})
        out = bridge_wait_for_arrival("0xsrc", poll_interval_ms=1, timeout_ms=1000)
    assert out["status"] == "failed"


def test_bridge_wait_for_arrival_times_out_without_claiming_failure():
    # The message used to read "timeout after Nms — source tx ... did not
    # finalise on dest". At the deadline we know only that we never saw it
    # complete, which is a different fact: one is actionable, the other sends
    # an agent re-sending money that is already on the other side.
    with patch("aifinpay.cross_chain.requests.get") as mock_get, patch("aifinpay.cross_chain.time.sleep") as _sleep:
        mock_get.return_value = _ok_response({"status": "PENDING"})
        with pytest.raises(AiFinPayError, match="without observing completion"):
            bridge_wait_for_arrival("0xsrc", poll_interval_ms=1, timeout_ms=5)


# ── A rate limit is not a failed bridge ─────────────────────────────────
#
# LiFi allows callers without an API key 75 requests per two hours, and this
# SDK sends none. Polling every 5s for up to 30 minutes asked up to 360 times
# for one transfer, and every non-2xx answer was treated exactly like "not
# arrived yet" — so a CCTP transfer, which this module says takes 15-25 min on
# Polygon, exhausted the quota around minute six and was then reported as not
# having finalised. For a transfer that had.


def _resp(status_code, body=None, headers=None):
    r = MagicMock()
    r.ok = 200 <= status_code < 300
    r.status_code = status_code
    r.headers = headers or {}
    r.json.return_value = body or {}
    return r


def test_a_persistent_429_is_reported_as_unreadable_not_as_absent():
    with patch("aifinpay.cross_chain.requests.get") as mock_get, \
         patch("aifinpay.cross_chain.time.sleep") as _sleep:
        mock_get.return_value = _resp(429, {}, {"retry-after": "0"})
        with pytest.raises(AiFinPayError) as exc:
            bridge_wait_for_arrival("0xsrc", poll_interval_ms=1, timeout_ms=60_000)
    msg = str(exc.value)
    assert "cannot READ" in msg
    assert "NOT evidence that it failed" in msg
    assert "rate-limiting" in msg
    # and it stops early rather than spending the whole window on 429s
    assert mock_get.call_count <= 10


def test_a_transient_429_followed_by_done_still_returns_done():
    with patch("aifinpay.cross_chain.requests.get") as mock_get, \
         patch("aifinpay.cross_chain.time.sleep") as _sleep:
        mock_get.side_effect = [
            _resp(429, {}, {"retry-after": "0"}),
            _resp(429, {}, {"retry-after": "0"}),
            _ok_response({"status": "DONE", "substatus": "COMPLETED", "receiving": {"txHash": "0xdest"}}),
        ]
        out = bridge_wait_for_arrival("0xsrc", poll_interval_ms=1, timeout_ms=60_000)
    assert out["status"] == "done"
    assert out["dest_tx"] == "0xdest"


def test_a_sustained_network_failure_surfaces_instead_of_being_swallowed():
    # This used to be `except RequestException: pass` for the full window, so a
    # dead network looked exactly like a slow bridge for thirty minutes.
    with patch("aifinpay.cross_chain.requests.get") as mock_get, \
         patch("aifinpay.cross_chain.time.sleep") as _sleep:
        mock_get.side_effect = requests.RequestException("connection reset")
        with pytest.raises(AiFinPayError, match="cannot REACH LiFi"):
            bridge_wait_for_arrival("0xsrc", poll_interval_ms=1, timeout_ms=60_000)


def test_the_default_poll_interval_fits_the_quota_it_is_given():
    # 30 minutes at 5s is 360 requests against a budget of 75. This fails if
    # someone lowers it back for responsiveness without reading the header.
    from aifinpay.cross_chain import DEFAULT_POLL_INTERVAL_MS
    assert (30 * 60 * 1000) / DEFAULT_POLL_INTERVAL_MS <= 90


# ── AiFinPayAgent.bridge_quote convenience wrapper ──────────────────────


def test_agent_bridge_quote_defaults_to_native_usdc():
    """Calling agent.bridge_quote(amount_usdc=1.0) should auto-fill USDC
    addresses and convert 1.0 → "1000000" (6 decimals)."""
    from aifinpay import AiFinPayAgent

    agent = AiFinPayAgent.new()
    with patch("aifinpay.cross_chain.requests.get") as mock_get:
        mock_get.return_value = _ok_response(_SAMPLE_LIFI_QUOTE)
        q = agent.bridge_quote(
            from_chain="base",
            to_chain="polygon",
            amount_usdc=1.0,
        )

    args, kwargs = mock_get.call_args
    params = kwargs["params"]
    assert params["fromToken"] == USDC_NATIVE["base"]
    assert params["toToken"] == USDC_NATIVE["polygon"]
    assert params["fromAmount"] == "1000000"
    assert params["fromAddress"] == agent.evm_address
    assert isinstance(q, BridgeQuote)


def test_agent_bridge_quote_requires_amount():
    from aifinpay import AiFinPayAgent

    agent = AiFinPayAgent.new()
    with pytest.raises(AiFinPayError, match="provide either amount_usdc"):
        agent.bridge_quote(from_chain="base", to_chain="polygon")
