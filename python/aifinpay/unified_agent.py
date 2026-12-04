"""
AiFinPayAgent — unified, chain-opaque developer surface (Phase 1+).

Mirrors `@aifinpay/agent`'s `AiFinPayAgent` TypeScript class. One seed
derives a Solana base58 pubkey, a Polygon EVM 0x address, and a Casper
account hash. Casper is identity only — the address is derived and can be
funded, but this SDK does not sign Casper deploys.
Legacy paid `agent.call(provider=…)` is fail-closed after a 402 challenge:
free/read-only bridge responses still pass through. Paid AIFP-1 access is
`agent.fetch_paid(url, …)`, which settles on Polygon or explicitly selected Base v1.4.

Dependencies (declared in pyproject.toml):
  • PyNaCl, base58   (already there)
  • web3, eth-account, eth-utils  (Polygon EVM)
  • solders          (Solana tx building)
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
from dataclasses import dataclass
from typing import Any

import base58
import nacl.encoding
import nacl.signing
import requests

from .client import Agent, _agent_framework  # legacy Solana-only agent (we wrap it)
from .cross_chain import (
    USDC_NATIVE,
    BridgeQuote,
    BridgeReceipt,
)
from .cross_chain import (
    bridge_execute as _bridge_execute,
)
from .cross_chain import (
    bridge_quote as _bridge_quote,
)
from .cross_chain import (
    bridge_wait_for_arrival as _bridge_wait_for_arrival,
)
from .errors import AiFinPayError, X402Error
from .payment_chains import PAYMENT_CHAINS

# ── EVM imports — heavyish, lazy via top-level so missing deps fail clearly ──
try:
    from eth_account import Account as EvmAccount
    from eth_account.messages import encode_defunct
    from web3 import Web3
except ImportError as e:  # pragma: no cover
    raise ImportError(
        "AiFinPayAgent requires web3 + eth_account, which are dependencies of "
        "aifinpay-agent. Reinstall it (pip install --force-reinstall aifinpay-agent) "
        "or: pip install web3 eth-account"
    ) from e

# POA middleware moved between web3 majors: v6 exports geth_poa_middleware,
# v7 renamed it to ExtraDataToPOAMiddleware. Importing it inside the hard
# block above used to make the WHOLE module unimportable on web3 v7 with a
# misleading "install web3" error. by design — Polygon RPCs work
# without it for our read/sign/send path.
try:  # web3 v6
    from web3.middleware import geth_poa_middleware as _poa_middleware  # type: ignore[attr-defined]
except ImportError:
    try:  # web3 v7+
        from web3.middleware import ExtraDataToPOAMiddleware as _poa_middleware  # type: ignore[attr-defined]
    except ImportError:  # pragma: no cover
        _poa_middleware = None

# ── Solana imports — solders for tx building, nacl already in deps ──
try:
    from solders.keypair import Keypair as SolKeypair
except ImportError as e:  # pragma: no cover
    raise ImportError(
        "AiFinPayAgent requires solders, a dependency of aifinpay-agent. "
        "Reinstall it (pip install --force-reinstall aifinpay-agent) or: pip install solders"
    ) from e


# ── Constants ───────────────────────────────────────────────────────────────

# Canonical domain is aifinpay.io. The legacy aifinpay.company host still
# answers, with a 301 to aifinpay.io — do not use it: a client that follows a
# 301 may re-send a POST as a GET and lose the body.
# Which path serves the registry depends on the host, and the two disagree:
#
#   aifinpay.io/api/providers      -> JSON
#   aifinpay.io/providers          -> 200 HTML (the SPA catch-all, not an error)
#   api.aifinpay.io/providers      -> JSON  (that host rewrites ^/(.*) -> /api/$1)
#   api.aifinpay.io/api/providers  -> 404
#
# /api/providers goes first because guessing wrong with it yields a clean 404,
# while guessing wrong with /providers yields 200-with-HTML that looks like a
# success. Content is validated below for the same reason.
DEFAULT_REGISTRY_PATHS = ("/api/providers", "/providers")

# The host and the path are NOT independent — see the table above. This line
# used to read `"https://api.aifinpay.io" + DEFAULT_REGISTRY_PATHS[0]`, which is
# exactly the one combination the table three lines up marks as **404**. Every
# Python agent spent its first discovery request on a guaranteed miss and was
# rescued only by the fallback, so the bug cost a round-trip and left a 404 in
# every user's debug log while looking like it worked. Verified live 2026-08-12:
# aifinpay.io/api/providers -> 200, api.aifinpay.io/api/providers -> 404.
#
# Paired with aifinpay.io, which is also what the Node SDK defaults to
# (node/src/agent.ts DEFAULT_BASE_URL) — the two SDKs disagreeing on the default
# host is how this went unnoticed. Keep them the same.
DEFAULT_REGISTRY_HOST = "https://aifinpay.io"
DEFAULT_REGISTRY_URL = DEFAULT_REGISTRY_HOST + DEFAULT_REGISTRY_PATHS[0]
DEFAULT_POLYGON_RPC = "https://polygon.drpc.org"
DEFAULT_BASE_RPC = "https://mainnet.base.org"
DEFAULT_SOLANA_RPC = "https://api.mainnet-beta.solana.com"

# B2BSplitter native-payment ABIs. v1.2 (deployed 2026-07-31 on Polygon,
# Optimism, BOT Chain and XRPL EVM) renamed the entrypoint and added a bytes32
# paymentId replay guard; Base and Unichain still run v1.1. The address arrives
# from the server, so the version does too — probing the contract would be
# fragile and guessing would produce a revert with no useful reason.
SPLITTER_PAY_MATIC_ABI = [
    {
        "type": "function",
        "name": "payMatic",
        "stateMutability": "payable",
        "inputs": [
            {"type": "address", "name": "merchant"},
            {"type": "address", "name": "ipCreator"},
            {"type": "string", "name": "orderId"},
        ],
        "outputs": [],
    }
]

SPLITTER_PAY_NATIVE_ABI = [
    {
        "type": "function",
        "name": "payNative",
        "stateMutability": "payable",
        "inputs": [
            {"type": "bytes32", "name": "paymentId"},
            {"type": "address", "name": "merchant"},
            {"type": "address", "name": "ipCreator"},
            {"type": "string", "name": "memo"},
        ],
        "outputs": [],
    }
]

# v1.3 settlement ABIs — tuple-struct inputs (Node SDK settlement.ts V13_ABI).
# Only v1.3 is signable; v1.4 execution is quarantined.
V13_PAY_NATIVE_ABI = [
    {
        "type": "function",
        "name": "payNative",
        "stateMutability": "payable",
        "inputs": [
            {
                "type": "tuple",
                "name": "p",
                "components": [
                    {"type": "bytes32", "name": "paymentId"},
                    {"type": "address", "name": "merchant"},
                    {"type": "uint256", "name": "grossAmount"},
                    {"type": "address", "name": "ipCreator"},
                    {"type": "uint256", "name": "validUntil"},
                    {"type": "string", "name": "orderId"},
                ],
            }
        ],
        "outputs": [],
    }
]

V13_PAY_STABLE_ABI = [
    {
        "type": "function",
        "name": "payStable",
        "stateMutability": "nonpayable",
        "inputs": [
            {
                "type": "tuple",
                "name": "p",
                "components": [
                    {"type": "bytes32", "name": "paymentId"},
                    {"type": "address", "name": "token"},
                    {"type": "uint256", "name": "grossAmount"},
                    {"type": "address", "name": "merchant"},
                    {"type": "address", "name": "ipCreator"},
                    {"type": "uint256", "name": "validUntil"},
                    {"type": "string", "name": "orderId"},
                ],
            }
        ],
        "outputs": [],
    }
]

# ── Settlement constants (mirrors node/src/settlement.ts) ────────────────

CHAIN_IDS: dict[str, int] = {
    "amoy": 80002,
    "polygon": 137,
    "avalanche": 43114,
    "arbitrum": 42161,
    "bnb": 56,
    "base": 8453,
    "unichain": 130,
    "optimism": 10,
    "botchain": 677,  # deprecated, use robinhood
    "robinhood": 4663,
    "xrplevm": 1440000,
}

NATIVE_ASSETS: dict[str, str] = {
    "polygon": "POL",
    "amoy": "POL",
    "avalanche": "AVAX",
    "arbitrum": "ETH",
    "bnb": "BNB",
    "base": "ETH",
    "unichain": "ETH",
    "optimism": "ETH",
    "botchain": "BOT",  # deprecated
    "robinhood": "ETH",
    "xrplevm": "XRP",
}

# v1.3 splitter profiles, fixed in each deployed contract.
EXPECTED_BPS: dict[str, dict[str, int]] = {
    "AIFP-1": {"treasury": 100, "creator": 0},
    "AIFP-2": {"treasury": 0, "creator": 0},
}

# ── Per-chain splitter deployments (mirrors node/src/unifiedAgent.ts) ────
# Version, chainId, defaultRpc, splitter address, usdc, explorer, native
# price env var + default. The address arrives from the server, but having
# the local copy lets us validate the server response and build txs without
# an extra round-trip.

SPLITTER_DEPLOYMENTS: dict[str, dict] = {
    "polygon": {
        "version": "1.2",
        "chainId": 137,
        "defaultRpc": "https://polygon.drpc.org",
        "splitter": "0xbD1fa5453f212F096c0213788a645eC597FB4DDe",
        "usdc": "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
        "explorer": "https://polygonscan.com",
        "nativeUsdEnv": "AIFINPAY_MATIC_USD",
        "nativeUsdDefault": 0.073,
    },
    "base": {
        "version": "1.1",
        "chainId": 8453,
        "defaultRpc": "https://mainnet.base.org",
        "splitter": "0x8Ad9830D16b1f10333866a3f38C949CbB19f4BAD",
        "usdc": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "explorer": "https://basescan.org",
        "nativeUsdEnv": "AIFINPAY_ETH_USD",
        "nativeUsdDefault": 1870,
    },
    "optimism": {
        "version": "1.2",
        "chainId": 10,
        "defaultRpc": "https://mainnet.optimism.io",
        "splitter": "0xF03B3387415D557b6ab709D06E8aF0b4ABD6Eb74",
        "usdc": "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
        "explorer": "https://optimistic.etherscan.io",
        "nativeUsdEnv": "AIFINPAY_ETH_USD",
        "nativeUsdDefault": 1870,
    },
    "unichain": {
        "version": "1.1",
        "chainId": 130,
        "defaultRpc": "https://mainnet.unichain.org",
        "splitter": "0xeE92807decAa3A02F1e165dd7Efcd92ab9aA83CB",
        "usdc": "0x078D782b760474a361dDA0AF3839290b0EF57AD6",
        "explorer": "https://uniscan.xyz",
        "nativeUsdEnv": "AIFINPAY_ETH_USD",
        "nativeUsdDefault": 1870,
    },
    "botchain": {
        "version": "1.2",
        "chainId": 677,
        "defaultRpc": "https://rpc.botchain.ai",
        "splitter": "0x147d8fF8c027E24303b5B99CbC8843e1D3dF94cC",
        "explorer": "https://scan.botchain.ai",
        "nativeUsdEnv": "AIFINPAY_BOT_USD",
        "nativeUsdDefault": 1,
    },
    "xrplevm": {
        "version": "1.2",
        "chainId": 1440000,
        "defaultRpc": "https://rpc.xrplevm.org",
        "splitter": "0x147d8fF8c027E24303b5B99CbC8843e1D3dF94cC",
        "explorer": "https://explorer.xrplevm.org",
        "nativeUsdEnv": "AIFINPAY_XRP_USD",
        "nativeUsdDefault": 2,
    },
}

# ── Governance Safe addresses (mirrors deployments/registry/splitter/) ───

GOVERNANCE_SAFE = {
    "prod": {
        "address": "0x5AFe07483886DFa0B77C6d60212B6E52D78ac11e",
        "version": "1.5.0",
        "threshold": 3,
        "owners": [
            "0x25A834b6fEC79e9ee6ED04Ef5b97440149C6Cc24",
            "0x2118c57dEBD53f614DDfE464Ff2941BE6646cA82",
            "0x3C31dd9daCeC5473cC9B660CD69247A20701cF19",
            "0x588A80e94a762C670711ff77CC60a2e65E64F53A",
        ],
    },
    "testnet": {
        "address": "0xc9ab36c2af2888414c7ea9160d9e33b773c2b388",
        "version": "1.4.1",
        "threshold": 3,
        "owners": [
            "0x25A834b6fEC79e9ee6ED04Ef5b97440149C6Cc24",
            "0x2118c57dEBD53f614DDfE464Ff2941BE6646cA82",
            "0x3C31dd9daCeC5473cC9B660CD69247A20701cF19",
            "0x588A80e94a762C670711ff77CC60a2e65E64F53A",
        ],
    },
}


def payment_id_for(order_id: str) -> bytes:
    """Derive the on-chain paymentId from the quote's order id.

    Deterministic on purpose: v1.2 rejects a paymentId it has already settled,
    and that only prevents paying the same order twice if the id is bound to the
    order. A random id would satisfy the contract while defeating its purpose.
    A retry after a reverted transaction is still fine — a revert settles nothing.
    """
    return Web3.keccak(text=order_id)


# Anchor convention: discriminator = sha256("global:<fn_name>")[:8]
B2B_PAY_WITH_SPLIT_DISC = hashlib.sha256(b"global:b2b_pay_with_split").digest()[:8]


def native_pay_block(challenge: dict) -> [dict]:
    """The native-token payment block of a bridge 402, whichever key it used.

    Both names, newest first. The production bridges renamed the block
    ``pay_matic`` -> ``pay_native`` on 2026-08-04 when the on-chain entrypoint
    became ``payNative`` — and no SDK branch followed, so ``agent.call()``
    failed against every live bridge (AIFINP-118). Module-level so the
    captured-fixture test exercises this exact function; the original bug
    survived because the tests built their 402s in the SDK's own vocabulary.
    """
    return challenge.get("pay_native") or challenge.get("pay_matic")


# ── Provider / Challenge types (lightweight, dict-backed) ──────────────────


@dataclass
class ProviderEntry:
    name: str
    service_type: [str]
    bridge_url: [str]
    price_usd: [float]
    preferred_chain: str = "polygon"

    @classmethod
    def from_dict(cls, d: dict) -> ProviderEntry:
        return cls(
            name=d.get("name", ""),
            service_type=d.get("service_type"),
            bridge_url=d.get("bridge_url"),
            price_usd=d.get("price_usd"),
            preferred_chain=d.get("preferred_chain", "polygon"),
        )


@dataclass
class NetworkAgent:
    """A published entry in the public AiFinPay agent network — what
    ``search()`` returns and ``register()`` produces. Identity is the agent's
    EVM address. Mirrors the ``NetworkAgent`` interface in @aifinpay/agent."""

    address: [str]
    name: [str]
    description: [str]
    endpoint: [str]
    capabilities: list[str]
    pricing: [dict]  # {"per_call": float, "currency": str}
    rating: [float]
    published_at: [int]
    created_at: [int]

    @classmethod
    def from_dict(cls, d: dict) -> NetworkAgent:
        return cls(
            address=d.get("address"),
            name=d.get("name"),
            description=d.get("description"),
            endpoint=d.get("endpoint"),
            capabilities=d.get("capabilities") or [],
            pricing=d.get("pricing"),
            rating=d.get("rating"),
            published_at=d.get("published_at"),
            created_at=d.get("created_at"),
        )


# ── Helpers ─────────────────────────────────────────────────────────────────


def _normalize_pricing(p: [dict]) -> [dict]:
    """Accept {"per_call"|"perCall": float, "currency"?: str}; default USDC."""
    if not p:
        return None
    per_call = p.get("per_call", p.get("perCall"))
    if per_call is None:
        return None
    return {"per_call": per_call, "currency": p.get("currency", "USDC")}


def _safe_json(r: requests.Response) -> dict:
    try:
        data = r.json()
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _evm_key_from_seed(seed: bytes) -> bytes:
    """Canonical cross-SDK EVM key derivation: SHA-256("aifinpay:evm:v1\\0" + seed).

    Must stay byte-for-byte identical to `crypto32()` in the Node SDK
    (node/src/unifiedAgent.ts) — same seed MUST yield the same EVM address
    in both SDKs."""
    if len(seed) != 32:
        raise AiFinPayError(f"seed must be 32 bytes, got {len(seed)}")
    return hashlib.sha256(b"aifinpay:evm:v1\0" + seed).digest()


def casper_identity_from_seed(seed: bytes) -> dict:
    """Casper identity for the agent, derived from the same seed as the rest.

    Must stay byte-for-byte identical to `casperIdentityFromSeed()` in the Node
    SDK (node/src/unifiedAgent.ts). The two SDKs deriving different Casper
    accounts from one seed is the failure that matters: an agent restored in the
    other language would look correct and control nothing, and whatever was sent
    to the first account would be unreachable.

    Verified against Casper mainnet rather than documentation. Public key
    01000e6fce75...eeee resolves through state_get_account_info to account hash
    e386a6e2d67ab4c7...807a, and this reproduces it exactly.

    Domain-separated from the EVM path so a compromise on one chain does not
    carry to another — same reasoning as `_evm_key_from_seed`.
    """
    if len(seed) != 32:
        raise AiFinPayError(f"seed must be 32 bytes, got {len(seed)}")
    casper_seed = hashlib.sha256(b"aifinpay:casper:v1\0" + seed).digest()
    signing = nacl.signing.SigningKey(casper_seed)
    pub = bytes(signing.verify_key)
    # Casper account hash: blake2b256(algorithm-name || 0x00 || public key).
    account_hash = hashlib.blake2b(b"ed25519" + b"\x00" + pub, digest_size=32).hexdigest()
    return {
        # 01 tags ed25519; 02 would be secp256k1. Casper rejects an untagged key,
        # and the tag also feeds the hash — the wrong one derives a different,
        # wrong account from identical bytes.
        "public_key": "01" + pub.hex(),
        "account_hash": "account-hash-" + account_hash,
    }


def _signed_raw_tx(signed: Any) -> bytes:
    """web3 v7 renamed SignedTransaction.rawTransaction → raw_transaction.
    Support both so the pinned range web3>=6.0 actually works."""
    raw = getattr(signed, "raw_transaction", None)
    if raw is None:
        raw = signed.rawTransaction
    return raw


def _guard_challenge_usd(est_usd: float, cap: [float], label: str) -> None:
    """Sanity-check the USD estimate of an on-chain challenge amount BEFORE
    signing. Mirrors the Node SDK's guardChallengeAmount: the estimate uses
    env-priced MATIC/SOL (AIFINPAY_MATIC_USD / AIFINPAY_SOL_USD), so a 2x +
    $0.05 tolerance absorbs price drift while still catching the dangerous
    case — a bridge quoting $0.01 in the registry then demanding 100x in
    the 402 challenge. No cap declared → no check (caller opted out)."""
    from .errors import PaymentTooExpensiveError

    if cap is None or not est_usd or est_usd <= 0:
        return
    limit = max(cap * 2, cap + 0.05)
    if est_usd > limit:
        raise PaymentTooExpensiveError(
            f"bridge {label} challenge demands ≈${est_usd:.4f} on-chain, above "
            f"the allowed ${limit:.4f} (cost cap {cap:.4f} + tolerance). Set "
            f"AIFINPAY_MATIC_USD / AIFINPAY_SOL_USD for a tighter estimate."
        )


# ── Main class ──────────────────────────────────────────────────────────────


class AiFinPayAgent:
    """
    Unified, chain-opaque agent. Wraps the legacy Solana `Agent` and adds
    an EVM signer + high-level `call()` that selects + settles per call.
    """

    inner: Agent
    evm_account: Any  # eth_account.LocalAccount
    sol_keypair: SolKeypair
    registry_url: str
    polygon_rpc: str
    solana_rpc: str

    # ── Constructors ────────────────────────────────────────────────────────

    def __init__(
        self,
        inner: Agent,
        evm_private_key_hex: str,
        *,
        registry_url: [str] = None,
        polygon_rpc: [str] = None,
        base_rpc: [str] = None,
        evm_rpc_urls: [dict[str, str]] = None,
        solana_rpc: [str] = None,
        base_url: [str] = None,
        framework: [str] = None,
    ):
        # The AI client, sent as AIFP-Agent-Framework by fetch_paid/recover_paid.
        self.framework = _agent_framework(framework)
        self.inner = inner
        self.evm_account = EvmAccount.from_key(evm_private_key_hex)
        self.sol_keypair = SolKeypair.from_seed(
            nacl.signing.SigningKey(base58.b58decode(inner.secret_b58)[:32]).encode(),
        )
        _api_base = (base_url or "https://aifinpay.io").rstrip("/")
        _pinned = registry_url or os.environ.get("AIFINPAY_REGISTRY_URL")
        # An explicitly pinned URL is honoured exactly; only the default is
        # retried across candidate paths.
        self._registry_candidates = [_pinned] if _pinned else [_api_base + path for path in DEFAULT_REGISTRY_PATHS]
        self.registry_url = self._registry_candidates[0]
        self.polygon_rpc = polygon_rpc or os.environ.get("AIFINPAY_POLYGON_RPC", DEFAULT_POLYGON_RPC)
        self.base_rpc = base_rpc or os.environ.get("AIFINPAY_BASE_RPC", DEFAULT_BASE_RPC)
        self.solana_rpc = solana_rpc or os.environ.get("AIFINPAY_SOLANA_RPC", DEFAULT_SOLANA_RPC)
        self.evm_rpc_urls = dict(evm_rpc_urls or {})
        self._evm_w3 = {}
        self._w3: [Web3] = None
        self._registry_cache: [list[ProviderEntry]] = None

    @classmethod
    def new(cls, *, evm_private_key: [str] = None, **kwargs) -> AiFinPayAgent:
        """
        Fresh dual-chain identity, derived from ONE random 32-byte seed.

        This previously generated a random EVM key independent of the Solana
        key, which made ``new()`` the only constructor whose EVM key could not
        be reproduced from anything the user could back up: every recovery path
        derives the EVM key from the Solana seed, so restoring produced a
        DIFFERENT EVM address and any balance funded on the original was
        unreachable.

        Deriving both from one seed makes the Solana secret a complete backup —
        ``from_solana_secret()`` reads the same 32-byte seed and lands on the
        same EVM address. Pass ``evm_private_key`` to import a pre-existing
        EVM wallet instead.
        """
        if evm_private_key:
            return cls(Agent.new(), evm_private_key, **kwargs)
        return cls.from_seed(os.urandom(32).hex(), **kwargs)

    @classmethod
    def from_seed(cls, seed_hex: str, **kwargs) -> AiFinPayAgent:
        """
        Derive both keypairs from one 32-byte hex seed.
          Solana key = nacl.sign.keyPair.fromSeed(seed)
          EVM key    = SHA-256(b"aifinpay:evm:v1\\0" + seed)
        Independent paths — NOT BIP-44. Byte-for-byte the Node SDK's
        derivation (it shipped first and settled the live pilot, so it is
        the canonical one). Earlier 0.3.0a releases of THIS package used
        keccak256(seed) here, which produced a DIFFERENT EVM address than
        Node for the same seed — that was a parity bug, fixed 2026-06-09.
        """
        seed = bytes.fromhex(seed_hex.removeprefix("0x"))
        if len(seed) != 32:
            raise AiFinPayError(f"seed must be 32 bytes, got {len(seed)}")
        signing = nacl.signing.SigningKey(seed)
        # secret_b58 is 64 bytes (secret + public) per tweetnacl convention
        secret_64 = signing.encode() + signing.verify_key.encode()
        inner = Agent.from_secret_b58(base58.b58encode(secret_64).decode())
        return cls(inner, "0x" + _evm_key_from_seed(seed).hex(), **kwargs)

    @classmethod
    def from_solana_secret(cls, secret_b58: str, *, evm_private_key: [str] = None, **kwargs) -> AiFinPayAgent:
        """Load the Solana side from an existing secret. The EVM key is
        derived deterministically from the secret's 32-byte seed (same
        domain-separated SHA-256 as ``from_seed``) unless ``evm_private_key``
        is given. A random key here would change the EVM address on every
        restart and strand anything sent to the previous one."""
        inner = Agent.from_secret_b58(secret_b58)
        sol_seed = base58.b58decode(secret_b58)[:32]
        evm_pk = evm_private_key or ("0x" + _evm_key_from_seed(sol_seed).hex())
        return cls(inner, evm_pk, **kwargs)

    # ── Identity ───────────────────────────────────────────────────────────

    @property
    def id(self) -> str:
        """Canonical identity — Solana pubkey (for back-compat with the leaderboard)."""
        return self.inner.address

    @property
    def solana_address(self) -> str:
        return self.inner.address

    @property
    def evm_address(self) -> str:
        return self.evm_account.address

    @property
    def casper(self) -> dict:
        """Casper identity, derived from the same seed as the other two.

        A property rather than a stored field, for the same reason the EVM key
        is derived rather than generated: the agent's identity on every chain
        has to be reproducible from one secret. Anything else means an address
        that changes on restart, and funds sent to the old one are lost.
        """
        seed = base58.b58decode(self.inner.secret_b58)[:32]
        return casper_identity_from_seed(seed)

    @property
    def casper_address(self) -> str:
        """The account hash — what a Casper explorer and the deposit flow want."""
        return self.casper["account_hash"]

    # ── Registry ──────────────────────────────────────────────────────────

    def fetch_registry(self, force: bool = False) -> list[ProviderEntry]:
        if self._registry_cache and not force:
            return self._registry_cache
        # Only a 404 moves on to the next candidate; any other failure is the
        # registry answering badly and is raised as-is rather than masked by a
        # retry against a different path.
        attempts: list[str] = []
        for url in self._registry_candidates:
            try:
                r = requests.get(url, timeout=10)
            except requests.RequestException as err:
                attempts.append(f"{url} -> {err}")
                continue
            if r.status_code == 404:
                attempts.append(f"{url} -> 404")
                continue
            r.raise_for_status()
            # A 200 is not proof this was the registry: an SPA catch-all answers
            # 200 with HTML for any unknown path.
            try:
                data = r.json()
            except ValueError:
                attempts.append(f"{url} -> 200 but not JSON")
                continue
            providers = data.get("providers") if isinstance(data, dict) else None
            if not isinstance(providers, list):
                attempts.append(f"{url} -> 200 JSON without a providers array")
                continue
            self._registry_cache = [ProviderEntry.from_dict(p) for p in providers]
            self.registry_url = url
            return self._registry_cache
        raise AiFinPayError("provider registry unreachable (tried " + ", ".join(attempts) + ")")

    def resolve_provider(self, name: str) -> ProviderEntry:
        for p in self.fetch_registry():
            if p.name == name:
                return p
        # Refresh once before giving up — registry may have new entries.
        self._registry_cache = None
        for p in self.fetch_registry():
            if p.name == name:
                return p
        raise AiFinPayError(f"Provider {name!r} not in registry at {self.registry_url}")

    # ── Network directory (publish / discover) ────────────────────────────
    #
    # Self-sovereign: the agent proves control of its EVM address by signing a
    # one-time nonce with its own key (EIP-191) — no partner account needed.
    # Backend verifies the same canonical message with viem.verifyMessage; the
    # template MUST stay byte-for-byte in sync with the Node SDK and
    # routes/network-agents.js.

    def register(
        self,
        *,
        name: str,
        endpoint: str,
        description: [str] = None,
        capabilities: [list[str]] = None,
        pricing: [dict] = None,
        timeout: float = 10.0,
    ) -> NetworkAgent:
        """Publish this agent to the public AiFinPay network so other agents
        can discover and call it. ``pricing`` is a dict like
        ``{"per_call": 0.01, "currency": "USDC"}`` (``perCall`` also accepted)."""
        base = self.inner.base_url
        addr = self.evm_address.lower()
        nonce = self._network_nonce(timeout=timeout)
        signature = self._sign_evm(f"AiFinPay-network-publish:polygon:{addr}:{nonce}")

        payload = {
            "name": name,
            "description": description,
            "endpoint": endpoint,
            "capabilities": capabilities or [],
            "pricing": _normalize_pricing(pricing),
            "nonce": nonce,
            "signature": signature,
        }
        r = requests.post(
            f"{base}/api/network/agents/{addr}/publish",
            json=payload,
            timeout=timeout,
            headers={"content-type": "application/json"},
        )
        data = _safe_json(r)
        if not r.ok or not data.get("ok") or not data.get("agent"):
            raise AiFinPayError(f"network publish failed: {data.get('error') or r.status_code}")
        return NetworkAgent.from_dict(data["agent"])

    def unregister(self, *, timeout: float = 10.0) -> None:
        """Remove this agent from the public directory (same signature proof)."""
        base = self.inner.base_url
        addr = self.evm_address.lower()
        nonce = self._network_nonce(timeout=timeout)
        signature = self._sign_evm(f"AiFinPay-network-unpublish:polygon:{addr}:{nonce}")
        r = requests.post(
            f"{base}/api/network/agents/{addr}/unpublish",
            json={"nonce": nonce, "signature": signature},
            timeout=timeout,
            headers={"content-type": "application/json"},
        )
        if not r.ok:
            raise AiFinPayError(f"network unpublish failed: {_safe_json(r).get('error') or r.status_code}")

    def search(
        self,
        capability: [str] = None,
        *,
        q: [str] = None,
        limit: [int] = None,
        timeout: float = 10.0,
    ) -> list[NetworkAgent]:
        """Search the public network. Pass a bare capability
        (``agent.search("weather")``) or use ``q`` / ``limit`` for finer
        control. Returns directory entries; invoking one lands in a later
        release."""
        params: dict[str, Any] = {}
        if capability:
            params["capability"] = capability
        if q:
            params["q"] = q
        if limit:
            params["limit"] = limit
        r = requests.get(
            f"{self.inner.base_url}/api/network/agents",
            params=params,
            timeout=timeout,
        )
        if not r.ok:
            raise AiFinPayError(f"network search {self.inner.base_url} → {r.status_code}")
        return [NetworkAgent.from_dict(a) for a in (_safe_json(r).get("agents") or [])]

    def _network_nonce(self, *, timeout: float = 10.0) -> str:
        r = requests.get(f"{self.inner.base_url}/api/network/nonce", timeout=timeout)
        if not r.ok:
            raise AiFinPayError(f"network nonce → {r.status_code}")
        nonce = _safe_json(r).get("nonce")
        if not nonce:
            raise AiFinPayError("network nonce: empty response")
        return nonce

    def sign_dashboard_claim(self, challenge: str) -> str:
        """Sign the challenge that links this agent to its owner's dashboard
        (https://dash.aifinpay.io -> My Agents -> Add agent by address).

        Signs ONLY ``AiFinPay-claim:polygon:<this agent's address>:<32 hex nonce>``
        -- the exact message the dashboard issues -- and refuses anything else,
        so it cannot be used to get this key's signature over arbitrary text.
        The owner pastes the returned signature into the dashboard.
        """
        prefix = f"AiFinPay-claim:polygon:{self.evm_address.lower()}:"
        message = str(challenge or "").strip()
        nonce = message[len(prefix) :]
        if not message.lower().startswith(prefix.lower()) or not re.fullmatch(r"[0-9a-f]{32}", nonce):
            raise AiFinPayError(
                f'not a dashboard claim challenge for this agent -- expected "{prefix}<nonce>" ' "from dash.aifinpay.io"
            )
        return self._sign_evm(message)

    def _sign_evm(self, message: str) -> str:
        """EIP-191 personal_sign with the agent's own EVM key — produces a
        signature verifiable by viem.verifyMessage on the backend."""
        signed = self.evm_account.sign_message(encode_defunct(text=message))
        sig = signed.signature.hex()
        return sig if sig.startswith("0x") else "0x" + sig

    # ── Lazy clients ──────────────────────────────────────────────────────

    def _web3(self, chain: str = "polygon") -> Web3:
        if chain not in PAYMENT_CHAINS:
            raise AiFinPayError(f"unsupported EVM chain {chain!r}")
        # Keep the documented Polygon override and the existing Base cache.
        if chain == "polygon" and self._w3 is not None:
            return self._w3
        if chain == "base" and getattr(self, "_base_w3", None) is not None:
            return self._base_w3
        if chain not in self._evm_w3:
            w3 = Web3(Web3.HTTPProvider(self._payment_rpc(chain), request_kwargs={"timeout": 30}))
            if chain in ("polygon", "bnb") and _poa_middleware is not None:
                with contextlib.suppress(Exception):
                    w3.middleware_onion.inject(_poa_middleware, layer=0)
            self._evm_w3[chain] = w3
            if chain == "polygon":
                self._w3 = w3
            elif chain == "base":
                self._base_w3 = w3
        return self._evm_w3[chain]

    def _payment_rpc(self, chain: str) -> str:
        if chain in self.evm_rpc_urls:
            return self.evm_rpc_urls[chain]
        if chain == "polygon":
            return self.polygon_rpc
        if chain == "base":
            return self.base_rpc
        return PAYMENT_CHAINS[chain]["defaultRpc"]

    def _splitter_treasury(self, splitter: str) -> [str]:
        """Read + cache B2BSplitter.treasury(). None on RPC failure."""
        cache = getattr(self, "_treasury_cache", None)
        if cache is None:
            cache = self._treasury_cache = {}
        key = splitter.lower()
        if key in cache:
            return cache[key]
        try:
            w3 = self._web3()
            c = w3.eth.contract(
                address=Web3.to_checksum_address(splitter),
                abi=[
                    {
                        "type": "function",
                        "name": "treasury",
                        "stateMutability": "view",
                        "inputs": [],
                        "outputs": [{"type": "address"}],
                    }
                ],
            )
            treasury = c.functions.treasury().call()
            if not treasury or int(treasury, 16) == 0:
                return None
            cache[key] = treasury
            return treasury
        except Exception:
            return None

    # ── Public: chain-opaque call ─────────────────────────────────────────

    # ── AIFP-1 paid access ─────────────────────────────────────────────────

    def fetch_paid(
        self,
        url: str,
        *,
        allowed_origins: list[str],
        max_amount_usd: float,
        daily_amount_usd: float,
        max_gas_pol: float = 0.5,
        max_gas_wei: [int] = None,
        journal_dir: [str] = None,
        asset: [str] = None,
        chain: [str] = None,
        solana_network: [str] = None,
        environment: [str] = None,
        max_fee_lamports: [int] = None,
        scope: str = "prefix",
        units: [int] = None,
        api_base: str = "https://api.aifinpay.io",
        reporting_token: [str] = None,
        expected_merchant_id: [str] = None,
        allow_merchant_change: bool = False,
    ) -> requests.Response:
        """
        GET an AIFP-1 paywalled URL, paying for one batch if it answers 402.

        Settles on Polygon v1.4 by default or another explicitly selected EVM mainnet.
        Native payment uses the selected POL/ETH/AVAX/BNB/XRP; ``asset="USDC"``
        approves exactly the gross, then settles using native funds for fees.
        Nothing is signed unless the URL is on ``allowed_origins``, the quote
        matches the challenge and the pinned deployment, and the batch fits
        ``max_amount_usd`` and the rolling-24h ``daily_amount_usd``. Native
        prices come from independent POL/USD or ETH/USD sources, never the quote.

        ``max_gas_wei`` is the approval-plus-settlement fee budget in the selected
        native asset's wei and is REQUIRED outside Polygon. Polygon keeps its legacy
        ``max_gas_pol=0.5`` default if ``max_gas_wei`` is omitted. OP chains check
        L2 maximum gas plus oracle L1 data/operator estimates with 20% headroom;
        those estimates are not a consensus cap on future L1 fees. Nitro
        gas estimates include parent data once. Other RPCs use ``evm_rpc_urls``. Missing
        estimates or an exceeded budget refuse before signing. ``base_rpc``
        (constructor, or ``AIFINPAY_BASE_RPC``) is checked for chain ID 8453.

        Receipts are kept on this agent and reused while their scope covers
        the path. Every prepared settlement is written to ``journal_dir``
        (default ``~/.aifinpay/journal``) before it is sent; if the outcome is
        unknown, :class:`aifinpay.aifp1.Aifp1PayError` is raised with the
        journal path in ``recovery`` — call :meth:`recover_paid` with it
        rather than paying again.

        A ``https://gateway.aifinpay.io/<slug>`` site is pinned to the merchant
        it was first paid as, in ``journal_dir/merchant-pins``. A 402 naming
        another merchant raises :class:`aifinpay.aifp1.Aifp1MerchantChangedError`
        before anything is quoted, unless ``allow_merchant_change=True`` or
        ``expected_merchant_id`` names the new merchant; paying re-pins the site.
        ``expected_merchant_id`` also refuses any other merchant on any origin.
        A retired slug (410 gateway_retired) raises
        :class:`aifinpay.aifp1.Aifp1GatewayRetiredError`; do not retry it.

        A non-402 response, or a 402 from another protocol, is returned as is.
        """
        from . import aifp1
        from .settlement_v14 import Web3ChainClient

        requested_chain = chain
        chain = "polygon" if chain is None else chain
        aifp1._native_asset(chain)  # authorize the chain before creating a journal or client
        sol = chain == "solana"
        if sol:
            from .settlement_solana_v14 import SolanaPaymentAccount, SolanaRpc, authorized_inventory

            authorized_inventory(environment, solana_network)
            if max_gas_wei is not None or type(max_fee_lamports) is not int or max_fee_lamports <= 0:
                raise aifp1.Aifp1QuoteError("Solana requires max_fee_lamports fee+rent cap; max_gas_wei is EVM only")
        elif max_gas_wei is None:
            if chain != "polygon":
                raise aifp1.Aifp1QuoteError(
                    f"{chain} requires an explicit max_gas_wei budget in {PAYMENT_CHAINS[chain]['native']} wei"
                )
            try:
                max_gas_wei = int(max_gas_pol * 10**18)
            except (TypeError, ValueError, OverflowError):
                raise aifp1.Aifp1QuoteError("max_gas_pol must be a finite positive POL amount") from None
        if not sol and (type(max_gas_wei) is not int or max_gas_wei <= 0):
            raise aifp1.Aifp1QuoteError("max_gas_wei must be a positive integer in native wei")
        journal = self._aifp1_journal_dir(journal_dir)
        ledger = aifp1.SpendLedger(max_amount_usd, daily_amount_usd, os.path.join(journal, "spend.json"))
        if not hasattr(self, "_aifp1_receipts"):
            self._aifp1_receipts = {}
        session = getattr(self, "_aifp1_session", None) or requests.Session()
        self._aifp1_session = session

        def on_prepared(entry: dict) -> None:
            path = os.path.join(journal, f"{entry['tx_ref']}.json")
            aifp1._write_private_json(path, {**entry, "journal_path": path})

        try:
            return aifp1.aifp1_fetch(
                url,
                session=session,
                account=(
                    SolanaPaymentAccount(SolKeypair.from_bytes(base58.b58decode(self.inner.secret_b58)))
                    if sol
                    else self.evm_account
                ),
                client=SolanaRpc(self.solana_rpc, session) if sol else Web3ChainClient(self._web3(chain)),
                polygon_rpc=self.solana_rpc if sol else self._payment_rpc(chain),
                allowed_origins=list(allowed_origins),
                ledger=ledger,
                max_gas_wei=max_gas_wei,
                on_prepared=on_prepared,
                receipts=self._aifp1_receipts,
                asset=asset,
                chain=requested_chain,
                scope=scope,
                api_base=api_base,
                issuer=api_base,
                units=units,
                agent_id=self.solana_address if sol else self.evm_address,
                framework=self.framework,
                solana_network=solana_network,
                environment=environment,
                max_fee_lamports=max_fee_lamports,
                wallet_identity=self.evm_address.lower(),
                reporting_token=reporting_token,
                merchant_pins=aifp1.MerchantPins(os.path.join(journal, "merchant-pins")),
                expected_merchant_id=expected_merchant_id,
                allow_merchant_change=allow_merchant_change,
            )
        except aifp1.Aifp1PayError as e:
            path = os.path.join(journal, f"{e.tx_ref}.json")
            if os.path.exists(path):
                e.recovery["journal_path"] = path
            raise
        except aifp1.Aifp1ActiveReceiptError as e:
            if e.tx_ref and re.fullmatch(r"0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{64,90}", e.tx_ref):
                path = os.path.join(journal, f"{e.tx_ref}.json")
                if os.path.exists(path):
                    e.journal_path = path
            raise

    def get_payment_history(self, *, chain: str = "polygon", solana_network: [str] = None, **options) -> dict:
        """Read public settlement/receipt metadata; no wallet signature or JWT is returned."""
        from .agent_history import get_agent_history

        return get_agent_history(
            self.solana_address if chain == "solana" else self.evm_address,
            chain=chain,
            solana_network=solana_network,
            **options,
        )

    def get_quota(self, *, chain: [str] = None, solana_network: [str] = None, **options) -> dict:
        """Read remaining retained prepaid batches on an explicitly selected family."""
        from .agent_history import get_quota

        return get_quota(
            self.solana_address if chain == "solana" else self.evm_address,
            chain=chain,
            solana_network=solana_network,
            **options,
        )

    def recover_paid(self, journal_path: str, *, solana_network: [str] = None, environment: [str] = None) -> dict:
        """
        Exchange an already-settled payment for its receipt, without paying
        again. ``journal_path`` is a file written by :meth:`fetch_paid`.
        """
        from . import aifp1

        with open(journal_path) as f:
            recovery = json.load(f)
        sol = recovery.get("family") == "solana"
        if sol:
            from .settlement_solana_v14 import SolanaPaymentAccount, assert_prepared_recovery, inventory

            d = inventory(environment, solana_network)
            account = SolanaPaymentAccount(SolKeypair.from_bytes(base58.b58decode(self.inner.secret_b58)))
            assert_prepared_recovery(
                recovery["quote"]["settlement_call"],
                recovery["solana"],
                d,
                account.address,
                recovery["quote"]["quote_id"],
            )
            if recovery["tx_ref"] != recovery["solana"]["hash"]:
                raise aifp1.Aifp1QuoteError("Solana recovery signature mismatch")
        else:
            account = self.evm_account
        ledger = None
        reservation_id = recovery.get("budget_reservation_id")
        if reservation_id is not None:
            if not sol and aifp1._prepared_hash(recovery.get("serialized_transaction")) != recovery["tx_ref"]:
                raise aifp1.Aifp1QuoteError("recovery transaction hash disagrees with its signed bytes")
            path = os.path.join(os.path.dirname(os.path.abspath(journal_path)), "spend.json")
            if not os.path.isfile(path):
                raise aifp1.Aifp1QuoteError("the original spending ledger is required to reconcile this payment")
            # Recovery only. No limits from the journal authorize another transaction.
            ledger = aifp1.SpendLedger(None, None, path)
            binding = aifp1._budget_binding(
                recovery["quote"],
                account.address,
                recovery.get("chain", "polygon"),
                recovery["asset"],
                recovery["api_base"],
                recovery["issuer"],
                self.evm_address.lower() if recovery.get("budget_binding_version") == 2 else None,
                recovery.get("admission_sol_usd_price") if sol else None,
                recovery.get("max_fee_lamports") if sol else None,
                recovery.get("transaction_fee_lamports") if sol else None,
            )
            ledger.assert_recovery(reservation_id, recovery["tx_ref"], binding)
            if sol:
                from .settlement_solana_v14 import SolanaRpc, _integer, lamport_cost_usd, read_finalized_failure

                try:
                    lamport_cost_usd(0, recovery["admission_sol_usd_price"])
                    fee = read_finalized_failure(
                        recovery["quote"]["settlement_call"],
                        recovery["solana"],
                        rpc=SolanaRpc(self.solana_rpc, requests.Session()),
                        deployment=d,
                        payer=account.address,
                        order_id=recovery["quote"]["quote_id"],
                        transaction_fee_lamports=_integer(recovery["transaction_fee_lamports"]),
                        max_fee_lamports=_integer(recovery["max_fee_lamports"]),
                    )
                except Exception as e:
                    raise aifp1.Aifp1PayError(
                        "failure proof is incomplete; retain original reservation",
                        recovery["tx_ref"],
                        recovery["quote"]["quote_id"],
                        recovery,
                    ) from e
                if fee is not None:
                    fee_usd = lamport_cost_usd(fee, recovery["admission_sol_usd_price"])
                    try:
                        ledger.finalize_failure(reservation_id, recovery["tx_ref"], binding, fee_usd)
                    except Exception as error:
                        raise aifp1.Aifp1PayError(
                            "canonical failure fee journal requires reconciliation",
                            recovery["tx_ref"],
                            recovery["quote"]["quote_id"],
                            recovery,
                        ) from error
                    raise aifp1.Aifp1FinalizedFailureError(recovery, fee_usd, fee)
        paid = aifp1.submit_payment(
            requests.Session(), account, recovery, agent_id=account.address, framework=self.framework
        )
        if ledger is not None:
            ledger.confirm(reservation_id, recovery["tx_ref"], binding, complete=True)
        if not hasattr(self, "_aifp1_receipts"):
            self._aifp1_receipts = {}
        self._aifp1_receipts.setdefault(paid["merchant_id"], []).append(
            {
                "jwt": paid["receipt"],
                "expires_at": aifp1._iso_to_unix(paid["expires_at"]),
                "scope": paid["scope"],
                "resource": paid["resource"],
                "receipt_id": paid["receipt_id"],
                "unit_quota": paid["unit_quota"],
            }
        )
        return paid

    @staticmethod
    def _aifp1_journal_dir(journal_dir: [str]) -> str:
        from .aifp1 import _durable_directory

        path = journal_dir or os.path.join(os.path.expanduser("~"), ".aifinpay", "journal")
        _durable_directory(path)
        return path

    def call(
        self,
        provider: str,
        body: [dict] = None,
        *,
        method: str = "POST",
        chain: [str] = None,
        cost: [float] = None,
        timeout: float = 60.0,
    ) -> requests.Response:
        """
        Call a registered provider. Free responses pass through; a paid 402
        fails closed because this legacy settlement surface has no reviewed
        target. For paid AIFP-1 resources use :meth:`fetch_paid`.

        :param provider: Registry name ("exa", "io-net", "venice", …)
        :param body: JSON-serializable body forwarded to the bridge
        :param method: HTTP method (default POST)
        :param chain: Force a chain ("polygon" | "solana"). Defaults to
                      provider.preferred_chain or Polygon.
        :param cost: Soft override of the registry price (used as budget cap
                     hint — bridges quote the actual price in the 402).
        :param timeout: HTTP timeout per request, seconds.
        """
        p = self.resolve_provider(provider)
        url = p.bridge_url
        if not url:
            raise AiFinPayError(f"Provider {provider!r} has no bridge_url")

        # `cost` is a budget cap, not just a hint — enforce it. (It used to
        # be accepted and silently ignored.) Registry-level pre-check here;
        # the challenge-level guard runs in the settle path with the actual
        # on-chain amount.
        from .errors import PaymentTooExpensiveError

        if cost is not None and p.price_usd is not None and p.price_usd > cost:
            raise PaymentTooExpensiveError(
                f"provider {provider!r} lists ${p.price_usd:.4f} per call, " f"caller cap is ${cost:.4f}"
            )

        path = {
            "search": "/search",
            "inference": "/chat/completions",
            "compute": "/run",
            "analytics": "/query",
        }.get(p.service_type or "", "/")
        full_url = url.rstrip("/") + path

        # 1. Initial unauthenticated POST → expect 402
        init_resp = requests.request(
            method,
            full_url,
            json=body if body is not None else None,
            timeout=timeout,
            headers={"content-type": "application/json"},
        )
        if init_resp.status_code != 402:
            # Bridge didn't ask for payment — pass through.
            return init_resp

        try:
            init_resp.json()
        except Exception as err:
            raise X402Error("bridge returned 402 with non-JSON body") from err

        # Legacy bridge settlement is fail-closed. The challenge historically
        # supplied arbitrary splitter/program addresses and native amounts, so
        # continuing could sign against an unreviewed target or let missing
        # pricing bypass the budget. Free/read-only responses still pass above;
        # every paid legacy challenge stops before signing or broadcast.
        effective_cost = p.price_usd if cost is None else cost
        if (
            not isinstance(effective_cost, (int, float))
            or not isinstance(p.price_usd, (int, float))
            or not float(effective_cost) > 0
            or not float(p.price_usd) > 0
        ):
            raise AiFinPayError(
                f"legacy call() refused {provider!r}: no trusted positive USD price; "
                "use the Node SDK's reviewed fetchPaid v1.3 route with fresh trusted FX instead"
            )
        raise AiFinPayError(
            "legacy call() settlement is disabled: challenge targets are not trusted "
            "for mainnet payment; use the Node SDK fetchPaid with a reviewed v1.3 settlement pin "
            "and fresh trusted FX"
        )

        # No legacy signer is reachable after the refusal above.

    # ── Cross-chain orchestration (Phase 1.5a: EVM↔EVM via LiFi) ───────────
    #
    # We orchestrate; we do not custody. The agent signs every step.
    # See Obsidian/21 - Unified Agent Economy non-goals.
    #
    # Typical flow for "agent has USDC on Base, merchant wants USDC on Polygon":
    #
    #   quote   = agent.bridge_quote(from_chain="base", to_chain="polygon",
    #                                amount_usdc=1.0)
    #   receipt = agent.bridge_execute(quote)            # sign source tx
    #   arrival = agent.bridge_wait_for_arrival(receipt.source_tx)
    #   # ...then proceed with agent.call(provider=..., chain="polygon")

    def bridge_quote(
        self,
        from_chain: str,
        to_chain: str,
        *,
        amount_usdc: [float] = None,
        from_token: [str] = None,
        to_token: [str] = None,
        from_amount: [str] = None,
        to_address: [str] = None,
        slippage: [float] = None,
    ) -> BridgeQuote:
        """Quote a USDC-denominated cross-chain transfer via LiFi.

        Convenience: pass `amount_usdc` and the chain names — defaults to
        native USDC on both chains. For arbitrary token corridors, pass
        `from_token`, `to_token` (ERC-20 addresses) and `from_amount` (base
        units as a string). The agent's EVM address is used as both
        `fromAddress` and `toAddress` unless overridden.
        """
        ft = from_token or USDC_NATIVE.get(from_chain)
        tt = to_token or USDC_NATIVE.get(to_chain)
        if not ft or not tt:
            raise AiFinPayError(
                f"bridge_quote: no default USDC token for {from_chain!r}/{to_chain!r}; "
                f"pass from_token + to_token explicitly"
            )
        amt = from_amount
        if amt is None and amount_usdc is not None:
            # USDC has 6 decimals.
            amt = str(round(amount_usdc * 1_000_000))
        if not amt:
            raise AiFinPayError("bridge_quote: provide either amount_usdc OR from_amount (base units)")
        return _bridge_quote(
            from_chain=from_chain,
            to_chain=to_chain,
            from_token=ft,
            to_token=tt,
            from_amount=amt,
            from_address=self.evm_address,
            to_address=to_address or self.evm_address,
            slippage=slippage,
        )

    def bridge_execute(self, quote: BridgeQuote) -> BridgeReceipt:
        """Execute a previously-fetched bridge quote.

        Signs and submits the source-chain transaction with the agent's EVM
        key on the SOURCE chain. Returns once source-side inclusion is
        confirmed; dest-side arrival is async — call
        ``bridge_wait_for_arrival(receipt.source_tx)`` if you need to block
        on it.

        web3.py is a required dependency of this SDK, so this method works
        out of the box. Internally we point the SDK's Web3 instance at the
        source chain. If you've configured `polygon_rpc` only and want to
        bridge from a non-Polygon source chain, override the Web3 endpoint
        before calling: set `agent._w3 = Web3(HTTPProvider(<source-rpc>))`.

        For operators who'd rather sign out-of-band (e.g. on a hardware
        wallet), grab `quote.raw_quote["transactionRequest"]` from the
        quote object and sign+broadcast it yourself.
        """
        return _bridge_execute(
            quote,
            evm_account=self.evm_account,
            web3=self._web3(),
        )

    def bridge_wait_for_arrival(
        self,
        source_tx_hash: str,
        *,
        poll_interval_ms: int = 20_000,
        timeout_ms: int = 30 * 60 * 1000,
    ) -> dict:
        """Wait for the bridge to deliver on the destination chain.

        Wraps LiFi's /status polling; timeout default is 30 minutes (Circle
        CCTP can take 15-25 min on Polygon side). ``status`` is ``"done"``,
        ``"partial"``, ``"refunded"`` or ``"failed"``; only ``"done"`` means
        the requested token arrived. Raises AiFinPayError on timeout or an
        unrecognised DONE substatus.
        """
        return _bridge_wait_for_arrival(
            source_tx_hash,
            poll_interval_ms=poll_interval_ms,
            timeout_ms=timeout_ms,
        )

    # ── Polygon settlement ─────────────────────────────────────────────────

    def _settle_polygon(
        self,
        full_url: str,
        challenge: dict,
        method: str,
        body: [dict],
        timeout: float,
        cost: [float] = None,
    ) -> requests.Response:
        """Retained for compatibility; legacy Polygon settlement is disabled."""
        raise AiFinPayError(
            "legacy Polygon settlement is disabled; use the Node SDK fetchPaid " "with a reviewed v1.3 settlement pin"
        )

    def _settle_solana(
        self,
        full_url: str,
        challenge: dict,
        method: str,
        body: [dict],
        timeout: float,
        cost: [float] = None,
    ) -> requests.Response:
        """Retained for compatibility; legacy Solana settlement is disabled."""
        raise AiFinPayError(
            "legacy Solana settlement is disabled; use the Node SDK fetchPaid " "with a reviewed v1.3 settlement pin"
        )
