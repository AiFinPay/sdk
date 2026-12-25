"""
AiFinPay agent SDK — non-custodial x402 payment client.

Quick start:

    from aifinpay import Agent

    agent = Agent.new()                 # generate fresh Ed25519 keypair locally
    print("Fund:", agent.address)

    # AiFinPay-native flow
    agent.wait_for_funding(min_usd_cents=100)
    invoice = agent.reserve_seat_invoice(amount_usd=1.00, asset="USDC")

    # Generic x402 — pays any supported facilitator
    resp = agent.pay("https://api.example.com/v1/data")

    # Convenience — same as pay() but pinned to GET / POST
    resp = agent.get("https://aifinpay.io/api/stats")
"""

from .client import AGENT_FRAMEWORKS, Agent, Invoice

# Cross-chain orchestration (Phase 1.5a — EVM↔EVM via LiFi).
# Standalone primitives — also exposed as methods on AiFinPayAgent.
from .cross_chain import (
    EVM_CHAINS,
    USDC_BRIDGED,
    USDC_NATIVE,
    BridgeQuote,
    BridgeQuoteFees,
    BridgeQuoteFrom,
    BridgeQuoteTo,
    BridgeReceipt,
    bridge_execute,
    bridge_quote,
    bridge_wait_for_arrival,
)
from .errors import (
    AiFinPayError,
    FacilitatorNotImplementedError,
    FundingTimeoutError,
    PaymentTooExpensiveError,
    SeatNotFoundError,
    UnsupportedFacilitatorError,
    X402Error,
)
from .facilitators import (
    AiFinPayFacilitator,
    CoinbaseX402Facilitator,
    Facilitator,
    PayOptions,
)

# Agent Passport: needs only the base dependencies, so it stays importable on the legacy install.
from .passport import (
    AgentPassportError,
    agent_passport_bind_wallet_message,
    agent_passport_device_id_hash,
    agent_passport_issue_message,
    agent_passport_request_signature,
    agent_passport_rotate_key_message,
    bind_agent_passport_wallet,
    find_agent_passport_by_wallet,
    generate_agent_passport_holder_keypair,
    get_agent_passport,
    get_agent_passport_addresses,
    get_agent_passport_token,
    issue_agent_passport,
    list_agent_passport_devices,
    list_agent_passport_events,
    minimal_agent_passport_device_manifest,
    normalize_agent_passport_identifier,
    normalize_agent_passport_wallet,
    report_agent_passport_device,
    resolve_agent_passport,
    revoke_agent_passport_wallet,
    rotate_agent_passport_holder_key,
    sign_agent_passport_holder_message,
    update_agent_passport,
    validate_agent_passport_device_manifest,
    verify_agent_passport_token,
)


# Phase 1+ unified surface — at parity with @aifinpay/agent JS SDK.
# Lazy import so installs without the EVM/Solana extras keep working with
# the legacy Agent class.
def __getattr__(name: str):
    if name in ("get_agent_history", "get_quota"):
        from . import agent_history

        return getattr(agent_history, name)
    if name in (
        "AiFinPayAgent",
        "NetworkAgent",
        "ProviderEntry",
        "CHAIN_IDS",
        "NATIVE_ASSETS",
        "EXPECTED_BPS",
        "SPLITTER_DEPLOYMENTS",
        "GOVERNANCE_SAFE",
        "V13_PAY_NATIVE_ABI",
        "V13_PAY_STABLE_ABI",
    ):
        from . import unified_agent

        return getattr(unified_agent, name)
    # The errors fetch_paid raises, importable from the package as in the Node
    # SDK (Aifp1Error, Aifp1QuoteError, Aifp1PayError, V14SettlementError).
    if name in (
        "Aifp1Error",
        "Aifp1QuoteError",
        "Aifp1PayError",
        "Aifp1FinalizedFailureError",
        "Aifp1MerchantChangedError",
        "Aifp1GatewayRetiredError",
        "Aifp1ActiveReceiptError",
    ):
        from . import aifp1

        return getattr(aifp1, name)
    if name == "V14SettlementError":
        from . import settlement_v14

        return settlement_v14.V14SettlementError
    raise AttributeError(name)


# Read from the installed package metadata rather than written here.
#
# The literal that used to sit on this line said "2.0.0rc1" while
# pyproject.toml said 2.1.0 — so `pip show` and `aifinpay.__version__`
# disagreed, and the one a user can print from their own process was the wrong
# one. pyproject.toml is what gets built and uploaded, so it is the version.
#
# The fallback is for a source tree that was never installed (running tests from
# a checkout without `pip install -e .`). It is deliberately not a version
# number: an unknown version must look unknown rather than plausible.
try:  # pragma: no cover - trivial
    from importlib.metadata import PackageNotFoundError
    from importlib.metadata import version as _pkg_version

    __version__ = _pkg_version("aifinpay-agent")
except (ImportError, PackageNotFoundError):  # pragma: no cover - trivial
    __version__ = "0+unknown"
__all__ = [
    "AGENT_FRAMEWORKS",
    "Agent",
    "AiFinPayAgent",
    "NetworkAgent",
    "ProviderEntry",
    "Invoice",
    "AiFinPayError",
    "FundingTimeoutError",
    "SeatNotFoundError",
    "X402Error",
    "UnsupportedFacilitatorError",
    "PaymentTooExpensiveError",
    "FacilitatorNotImplementedError",
    "Aifp1Error",
    "Aifp1QuoteError",
    "Aifp1PayError",
    "Aifp1FinalizedFailureError",
    "Aifp1MerchantChangedError",
    "Aifp1GatewayRetiredError",
    "Aifp1ActiveReceiptError",
    "get_agent_history",
    "get_quota",
    "V14SettlementError",
    "PayOptions",
    "Facilitator",
    "AiFinPayFacilitator",
    "CoinbaseX402Facilitator",
    # Cross-chain (Phase 1.5a)
    "EVM_CHAINS",
    "USDC_NATIVE",
    "USDC_BRIDGED",
    "BridgeQuote",
    "BridgeQuoteFees",
    "BridgeQuoteFrom",
    "BridgeQuoteTo",
    "BridgeReceipt",
    "bridge_quote",
    "bridge_execute",
    "bridge_wait_for_arrival",
    # Agent Passport
    "AgentPassportError",
    "agent_passport_bind_wallet_message",
    "agent_passport_device_id_hash",
    "agent_passport_issue_message",
    "agent_passport_request_signature",
    "agent_passport_rotate_key_message",
    "bind_agent_passport_wallet",
    "find_agent_passport_by_wallet",
    "generate_agent_passport_holder_keypair",
    "get_agent_passport",
    "get_agent_passport_addresses",
    "get_agent_passport_token",
    "issue_agent_passport",
    "list_agent_passport_devices",
    "list_agent_passport_events",
    "minimal_agent_passport_device_manifest",
    "normalize_agent_passport_identifier",
    "normalize_agent_passport_wallet",
    "report_agent_passport_device",
    "resolve_agent_passport",
    "revoke_agent_passport_wallet",
    "rotate_agent_passport_holder_key",
    "sign_agent_passport_holder_message",
    "update_agent_passport",
    "validate_agent_passport_device_manifest",
    "verify_agent_passport_token",
]
