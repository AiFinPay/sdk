"""AIFP-3 Agent Passport: resolve, verify, issue, bind, revoke and rotate, at parity with @aifinpay/agent."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import time
import unicodedata
from typing import Any, Callable, Dict, Iterable, Mapping, Optional, Sequence, Tuple
from urllib.parse import quote, urlparse

import base58
import requests
from nacl.exceptions import BadSignatureError
from nacl.signing import SigningKey, VerifyKey

PASSPORT_SCHEMA = "aifp3.passport.vnext.2"

# Production issuer keys this SDK trusts; trusted_issuer_keys replaces them.
PASSPORT_ISSUER_KEYS: Tuple[Mapping[str, Any], ...] = (
    {
        "key_id": "aifp3-ed25519-e465f7c8fdb3a9e7",
        "public_key_spki_der_b64": "MCowBQYDK2VwAyEA6TLi1Dem7nZ6uhCrQ+m2mKirBqOkoLFS9kIaizfFHUM=",
    },
)

DEFAULT_BASE = "https://aifinpay.io"
CLOCK_SKEW_S = 300
MAX_VALIDITY_S = 86400
_SPKI_ED25519 = bytes.fromhex("302a300506032b6570032100")
_PKCS8_ED25519 = bytes.fromhex("302e020100300506032b657004220420")
_AGENT_ID = re.compile(r"^aifp_agent_[0-9a-f]{32}$")
_AGENT_NUMBER = re.compile(r"^AIFP-\d{1,18}$", re.IGNORECASE)
_USERNAME = re.compile(r"^@[a-z][a-z0-9_]{2,31}$")
_NONCE = re.compile(r"^[0-9a-f]{48}$")
_CHAIN_REF = re.compile(r"^[a-z0-9]+:[A-Za-z0-9]+$")

NETWORK_FAMILY: Dict[str, str] = {
    "polygon": "evm",
    "avalanche": "evm",
    "arbitrum": "evm",
    "bnb": "evm",
    "base": "evm",
    "unichain": "evm",
    "optimism": "evm",
    "botchain": "evm",
    "xrplevm": "evm",
    "robinhood": "evm",
    "arc": "evm",
    "solana": "solana",
    "near": "near",
    "aptos": "aptos",
    "casper": "casper",
}


class AgentPassportError(Exception):
    def __init__(self, message: str, code: str = "agent_passport_error"):
        super().__init__(message)
        self.code = code


def normalize_passport_identifier(identifier: str) -> str:
    raw = str(identifier or "").strip()
    if _AGENT_ID.match(raw):
        return raw
    if _AGENT_NUMBER.match(raw):
        return f"AIFP-{raw.split('-')[1]}"
    username = raw.lower() if raw.startswith("@") else f"@{raw.lower()}"
    if not _USERNAME.match(username):
        raise AgentPassportError(
            "identifier must be an immutable aifp_agent_* id, AIFP number, or 3-32 character @username",
            "invalid_agent_identifier",
        )
    return username


def _solana_address(raw: str) -> Optional[str]:
    if not re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]{32,44}", raw):
        return None
    try:
        return raw if len(base58.b58decode(raw)) == 32 else None
    except ValueError:
        return None


def normalize_passport_wallet(network: str, address: str) -> Tuple[str, str]:
    """The network and address exactly as the issuer stores and signs them."""
    name = network.strip().lower() if isinstance(network, str) else ""
    if name not in NETWORK_FAMILY:
        raise AgentPassportError(f"unsupported Agent Passport network: {network}", "unsupported_network")
    family = NETWORK_FAMILY[name]
    raw = address.strip() if isinstance(address, str) else ""
    normalized: Optional[str] = None
    if raw and len(raw) <= 128:
        if family == "evm":
            normalized = raw.lower() if re.fullmatch(r"0x[a-fA-F0-9]{40}", raw) else None
        elif family == "solana":
            normalized = _solana_address(raw)
        elif family == "aptos":
            if re.fullmatch(r"0x(?:[a-fA-F0-9]{64}|[a-fA-F0-9])", raw):
                normalized = "0x" + raw[2:].lower().rjust(64, "0")
        elif family == "near":
            ok = 2 <= len(raw) <= 64 and re.fullmatch(r"[a-z0-9]+(?:[._-][a-z0-9]+)*", raw)
            normalized = raw if ok else None
        elif re.fullmatch(r"01[0-9a-f]{64}|02[0-9a-f]{66}", raw.lower()):
            normalized = raw.lower()
    if not normalized:
        raise AgentPassportError(f"invalid {name} address for Agent Passport", "invalid_address")
    return name, normalized


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def passport_issuer_key_id(public_key_spki_der_b64: str) -> str:
    digest = hashlib.sha256(base64.b64decode(public_key_spki_der_b64)).hexdigest()
    return f"aifp3-ed25519-{digest[:16]}"


def passport_holder_fingerprint(holder_public_key_b64: str) -> str:
    return hashlib.sha256(base64.b64decode(holder_public_key_b64)).hexdigest()[:16]


def _json_string(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def passport_issue_message(holder_public_key: str, display_name: Optional[str], issued_at: int) -> str:
    return "\n".join(
        [
            "AiFinPay AIFP-3 Passport Issue",
            f"holder_public_key={holder_public_key}",
            f"display_name={'null' if display_name is None else _json_string(display_name)}",
            f"issued_at={issued_at}",
        ]
    )


def passport_wallet_challenge_request_message(agent_id: str, network: str, address: str, requested_at: int) -> str:
    return "\n".join(
        [
            "AiFinPay AIFP-3 Wallet Challenge Request",
            f"agent_id={agent_id}",
            f"network={network}",
            f"address={address}",
            f"requested_at={requested_at}",
        ]
    )


def passport_wallet_binding_message(
    agent_id: str, holder_key: str, network: str, chain_ref: str, address: str, nonce: str, expires_at: int
) -> str:
    return "\n".join(
        [
            "AiFinPay AIFP-3 Wallet Binding",
            f"agent_id={agent_id}",
            f"holder_key={holder_key}",
            f"network={network}",
            f"chain_ref={chain_ref}",
            f"address={address}",
            f"nonce={nonce}",
            f"expires_at={expires_at}",
        ]
    )


def _action_lines(payload: Mapping[str, str]) -> list:
    if payload["action"] == "revoke_wallet":
        return [f"network={payload['network']}", f"chain_ref={payload['chain_ref']}", f"address={payload['address']}"]
    return [f"new_holder_public_key={payload['new_holder_public_key']}"]


def passport_action_request_message(agent_id: str, payload: Mapping[str, str], requested_at: int) -> str:
    return "\n".join(
        [
            "AiFinPay AIFP-3 Passport Action Request",
            f"agent_id={agent_id}",
            f"action={payload['action']}",
            *_action_lines(payload),
            f"requested_at={requested_at}",
        ]
    )


def passport_action_message(
    agent_id: str, holder_key: str, payload: Mapping[str, str], nonce: str, expires_at: int
) -> str:
    return "\n".join(
        [
            "AiFinPay AIFP-3 Passport Action",
            f"agent_id={agent_id}",
            f"holder_key={holder_key}",
            f"action={payload['action']}",
            *_action_lines(payload),
            f"nonce={nonce}",
            f"expires_at={expires_at}",
        ]
    )


def _code_units(value: str) -> bytes:
    return value.encode("utf-16-be", "surrogatepass")


def _canonical(value: Any) -> str:
    if value is None or isinstance(value, (bool, str)):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise TypeError("canonical_non_finite_number")
        return str(int(value)) if value.is_integer() and abs(value) < 2**53 else json.dumps(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_canonical(v) for v in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value, key=_code_units)
        return "{" + ",".join(f"{json.dumps(k, ensure_ascii=False)}:{_canonical(value[k])}" for k in keys) + "}"
    raise TypeError("canonical_unsupported_type")


def _number(value: Any) -> Any:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)):
        return value
    try:
        return int(str(value))
    except ValueError:
        return float("nan")


def _protected_payload(passport: Mapping[str, Any]) -> Dict[str, Any]:
    wallets = sorted(
        (
            {
                "network": str(w["network"]),
                "chain_family": str(w["chain_family"]),
                "chain_ref": None if w.get("chain_ref") is None else str(w["chain_ref"]),
                "address": str(w["address"]),
                "public_key": None if w.get("public_key") is None else str(w["public_key"]),
                "is_primary": bool(w.get("is_primary")),
                "status": str(w["status"]),
                "verified_at": None if w.get("verified_at") is None else _number(w["verified_at"]),
            }
            for w in passport["wallets"]
        ),
        key=lambda w: (_code_units(w["network"]), _code_units(w["address"])),
    )
    return {
        "schema": passport.get("schema"),
        "agent_id": passport.get("agent_id"),
        "agent_number": _number(passport.get("agent_number")),
        "agent_number_display": passport.get("agent_number_display"),
        "username": passport.get("username"),
        "display_name": passport.get("display_name"),
        "status": passport.get("status"),
        "verification_level": passport.get("verification_level"),
        "holder_public_key": passport.get("holder_public_key"),
        "issuer_key_id": passport["issuer"]["key_id"],
        "version": _number(passport.get("version")),
        "created_at": _number(passport.get("created_at")),
        "updated_at": _number(passport.get("updated_at")),
        "valid_until": passport.get("valid_until"),
        "wallets": wallets,
    }


def _ed25519_spki(b64: str) -> Optional[VerifyKey]:
    try:
        der = base64.b64decode(b64, validate=True)
    except (ValueError, TypeError):
        return None
    if len(der) != 44 or der[:12] != _SPKI_ED25519 or _b64(der) != b64:
        return None
    return VerifyKey(der[12:])


def _trusted_keys(trusted: Any) -> Sequence[Mapping[str, Any]]:
    if trusted is None:
        return PASSPORT_ISSUER_KEYS
    if isinstance(trusted, str):
        return [{"key_id": passport_issuer_key_id(trusted), "public_key_spki_der_b64": trusted}]
    return list(trusted)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and abs(value) < 2**53


def check_agent_passport(passport: Mapping[str, Any], trusted: Any = None, now: Optional[int] = None) -> str:
    """Why a passport is or is not vouched for, now, by a pinned issuer key named by its issuer.key_id."""
    try:
        if not isinstance(passport, Mapping) or passport.get("integrity_state") != "ok":
            return "integrity_failed"
        if passport.get("schema") != PASSPORT_SCHEMA:
            return "schema_unsupported"
        issuer = passport.get("issuer") or {}
        pin = next(
            (
                k
                for k in _trusted_keys(trusted)
                if k.get("key_id") == issuer.get("key_id")
                and passport_issuer_key_id(k["public_key_spki_der_b64"]) == k.get("key_id")
            ),
            None,
        )
        if pin is None or issuer.get("public_key") != pin["public_key_spki_der_b64"]:
            return "issuer_key_not_trusted"
        now = int(time.time()) if now is None else now
        valid_until = passport.get("valid_until")
        if not _is_int(valid_until) or now > valid_until + CLOCK_SKEW_S:
            return "passport_expired"
        if valid_until - now > MAX_VALIDITY_S:
            return "validity_too_long"
        not_after = pin.get("not_after")
        if not_after is not None and (now > not_after or valid_until > not_after):
            return "issuer_key_retired"
        try:
            canonical = _canonical(_protected_payload(passport)).encode("utf-8")
        except (KeyError, TypeError, AttributeError):
            return "payload_hash_mismatch"
        if hashlib.sha256(canonical).hexdigest() != passport.get("protected_payload_hash"):
            return "payload_hash_mismatch"
        key = _ed25519_spki(pin["public_key_spki_der_b64"])
        signature_b64 = issuer.get("signature")
        signature = base64.b64decode(signature_b64, validate=True) if isinstance(signature_b64, str) else b""
        if key is None or len(signature) != 64 or _b64(signature) != signature_b64:
            return "issuer_signature_invalid"
        key.verify(canonical, signature)
        return "ok"
    except (BadSignatureError, ValueError, TypeError, KeyError, AttributeError):
        return "issuer_signature_invalid"


def verify_agent_passport(passport: Mapping[str, Any], trusted: Any = None, now: Optional[int] = None) -> bool:
    return check_agent_passport(passport, trusted, now) == "ok"


def _require_verified(passport: Any, trusted: Any, now: Optional[int]) -> Dict[str, Any]:
    verdict = check_agent_passport(passport, trusted, now)
    if verdict != "ok":
        raise AgentPassportError(f"Agent Passport not verified: {verdict}", verdict)
    return dict(passport)


def _require_identifier(passport: Mapping[str, Any], identifier: str) -> Dict[str, Any]:
    if identifier.startswith("aifp_agent_"):
        matches = passport.get("agent_id") == identifier
    elif identifier.startswith("@"):
        matches = passport.get("username") == identifier
    else:
        matches = _is_int(passport.get("agent_number")) and int(identifier[5:]) == passport["agent_number"]
    if not matches:
        raise AgentPassportError("Agent Passport response is for another agent", "agent_mismatch")
    return dict(passport)


def generate_passport_holder_keypair() -> Dict[str, str]:
    """Generate the holder key locally. The private key is never sent to AiFinPay."""
    key = SigningKey.generate()
    return {
        "public_key_b64": _b64(_SPKI_ED25519 + bytes(key.verify_key)),
        "private_key_b64": _b64(_PKCS8_ED25519 + bytes(key)),
    }


def sign_passport_holder_message(private_key_b64: str, message: str) -> str:
    der = base64.b64decode(private_key_b64)
    if len(der) != 48 or der[:16] != _PKCS8_ED25519:
        raise AgentPassportError("holder private key must be Ed25519 PKCS8 DER", "holder_key_invalid")
    return _b64(SigningKey(der[16:]).sign(message.encode("utf-8")).signature)


def _api_url(base_url: str, path: str) -> str:
    if urlparse(base_url).hostname == "api.aifinpay.io" and path.startswith("/api/"):
        path = path[4:]
    return base_url.rstrip("/") + path


def _request(method: str, base_url: str, path: str, body: Any, session, timeout: float) -> Dict[str, Any]:
    from .client import _user_agent

    headers = {"accept": "application/json", "user-agent": _user_agent()}
    if body is not None:
        headers["content-type"] = "application/json"
    r = (session or requests.Session()).request(
        method,
        _api_url(base_url, path),
        data=None if body is None else json.dumps(body),
        headers=headers,
        timeout=timeout,
    )
    try:
        answer = r.json()
    except ValueError:
        raise AgentPassportError(
            f"Agent Passport endpoint returned non-JSON HTTP {r.status_code}", "agent_passport_non_json"
        ) from None
    if not r.ok:
        code = answer.get("error") if isinstance(answer, dict) and isinstance(answer.get("error"), str) else None
        raise AgentPassportError(code or f"Agent Passport HTTP {r.status_code}", code or "agent_passport_http_error")
    return answer if isinstance(answer, dict) else {}


def _passport_path(agent_id: str, rest: str) -> str:
    return f"/api/aifp3/passports/{quote(agent_id, safe='')}{rest}"


class _Ctx:
    def __init__(self, base_url: str, session, trusted, now, timeout: float):
        self.base_url = base_url
        self.session = session
        self.trusted = trusted
        self._now = now
        self.timeout = timeout

    def now(self) -> int:
        return int(time.time()) if self._now is None else self._now

    def post(self, path: str, body: Any) -> Dict[str, Any]:
        return _request("POST", self.base_url, path, body, self.session, self.timeout)

    def verified(self, passport: Any) -> Dict[str, Any]:
        return _require_verified(passport, self.trusted, self.now())


def resolve_agent_passport(
    identifier: str,
    base_url: str = DEFAULT_BASE,
    *,
    session=None,
    trusted_issuer_keys: Any = None,
    now: Optional[int] = None,
    timeout: float = 20,
) -> Dict[str, Any]:
    """Resolve by agent_id, AIFP number or @username; the answer must verify under a pinned issuer key."""
    normalized = normalize_passport_identifier(identifier)
    body = _request("GET", base_url, f"/api/agent/resolve/{quote(normalized, safe='')}", None, session, timeout)
    return _require_identifier(_require_verified(body.get("agent"), trusted_issuer_keys, now), normalized)


def issue_agent_passport(
    holder: Mapping[str, str],
    display_name: Optional[str] = None,
    base_url: str = DEFAULT_BASE,
    *,
    session=None,
    trusted_issuer_keys: Any = None,
    now: Optional[int] = None,
    timeout: float = 20,
) -> Dict[str, Any]:
    """Issue a passport to a holder key that signs the issue message; a username is never self-assigned."""
    ctx = _Ctx(base_url, session, trusted_issuer_keys, now, timeout)
    name = None if display_name is None else unicodedata.normalize("NFC", str(display_name))
    issued_at = ctx.now()
    message = passport_issue_message(holder["public_key_b64"], name, issued_at)
    body = ctx.post(
        "/api/aifp3/passports",
        {
            "holder_public_key": holder["public_key_b64"],
            "display_name": name,
            "issued_at": issued_at,
            "holder_signature": sign_passport_holder_message(holder["private_key_b64"], message),
        },
    )
    passport = ctx.verified(body.get("passport"))
    if passport.get("holder_public_key") != holder["public_key_b64"] or passport.get("display_name") != name:
        raise AgentPassportError("issued Agent Passport does not carry this holder", "agent_mismatch")
    return passport


def create_agent_passport(display_name: Optional[str] = None, base_url: str = DEFAULT_BASE, **options) -> Dict[str, Any]:
    holder = generate_passport_holder_keypair()
    return {"passport": issue_agent_passport(holder, display_name, base_url, **options), "holder": holder}


def _held_passport(identifier: str, holder: Mapping[str, str], ctx: _Ctx) -> Dict[str, Any]:
    passport = resolve_agent_passport(
        identifier,
        ctx.base_url,
        session=ctx.session,
        trusted_issuer_keys=ctx.trusted,
        now=ctx.now(),
        timeout=ctx.timeout,
    )
    if passport.get("holder_public_key") != holder["public_key_b64"]:
        raise AgentPassportError("this holder key does not hold the Agent Passport", "holder_mismatch")
    return passport


def bind_agent_passport_wallet(
    identifier: str,
    holder: Mapping[str, str],
    network: str,
    address: str,
    sign_wallet: Callable[[str], Mapping[str, str]],
    base_url: str = DEFAULT_BASE,
    *,
    wallet_public_key: Optional[str] = None,
    session=None,
    trusted_issuer_keys: Any = None,
    now: Optional[int] = None,
    timeout: float = 20,
) -> Dict[str, Any]:
    """Bind a wallet: signed challenge request, the wallet's signature over the rebuilt message, confirm.

    ``sign_wallet(message)`` returns ``{"signature": ..., "encoding"?: ..., "public_key"?: ...}``.
    """
    ctx = _Ctx(base_url, session, trusted_issuer_keys, now, timeout)
    agent_id = _held_passport(identifier, holder, ctx)["agent_id"]
    net, addr = normalize_passport_wallet(network, address)
    requested_at = ctx.now()
    request = passport_wallet_challenge_request_message(agent_id, net, addr, requested_at)
    opened = ctx.post(
        _passport_path(agent_id, "/wallets/challenge"),
        {
            "network": net,
            "address": addr,
            **({"wallet_public_key": wallet_public_key} if wallet_public_key else {}),
            "requested_at": requested_at,
            "holder_signature": sign_passport_holder_message(holder["private_key_b64"], request),
        },
    )
    c = opened.get("challenge")
    if not (
        isinstance(c, dict)
        and isinstance(c.get("challenge_id"), str)
        and c.get("agent_id") == agent_id
        and c.get("network") == net
        and c.get("address") == addr
        and isinstance(c.get("chain_ref"), str)
        and _CHAIN_REF.match(c["chain_ref"])
        and isinstance(c.get("nonce"), str)
        and _NONCE.match(c["nonce"])
        and _is_int(c.get("expires_at"))
        and c.get("message")
        == passport_wallet_binding_message(
            agent_id,
            passport_holder_fingerprint(holder["public_key_b64"]),
            net,
            c["chain_ref"],
            addr,
            c["nonce"],
            c["expires_at"],
        )
    ):
        raise AgentPassportError("wallet challenge is not a binding for this passport and wallet", "challenge_mismatch")
    proof = sign_wallet(c["message"])
    body = ctx.post(
        _passport_path(agent_id, "/wallets/confirm"),
        {
            "challenge_id": c["challenge_id"],
            "holder_signature": sign_passport_holder_message(holder["private_key_b64"], c["message"]),
            "wallet_signature": proof["signature"],
            **({"wallet_signature_encoding": proof["encoding"]} if proof.get("encoding") else {}),
            **(
                {"wallet_public_key": proof.get("public_key") or wallet_public_key}
                if proof.get("public_key") or wallet_public_key
                else {}
            ),
        },
    )
    passport = ctx.verified(body.get("passport"))
    bound = any(
        w.get("network") == net and w.get("address") == addr and w.get("status") == "active"
        for w in passport.get("wallets", [])
    )
    if passport.get("agent_id") != agent_id or not bound:
        raise AgentPassportError("confirmed Agent Passport does not show the wallet bound", "agent_mismatch")
    return passport


def _holder_action(
    passport: Mapping[str, Any],
    holder: Mapping[str, str],
    payload: Mapping[str, str],
    ctx: _Ctx,
    new_holder: Optional[Mapping[str, str]] = None,
) -> Dict[str, Any]:
    agent_id = passport["agent_id"]
    requested_at = ctx.now()
    fields = (
        {"action": payload["action"], "network": payload["network"], "address": payload["address"]}
        if payload["action"] == "revoke_wallet"
        else dict(payload)
    )
    request = passport_action_request_message(agent_id, payload, requested_at)
    opened = ctx.post(
        _passport_path(agent_id, "/actions/challenge"),
        {
            **fields,
            "requested_at": requested_at,
            "holder_signature": sign_passport_holder_message(holder["private_key_b64"], request),
        },
    )
    c = opened.get("challenge")
    if not (
        isinstance(c, dict)
        and isinstance(c.get("challenge_id"), str)
        and c.get("agent_id") == agent_id
        and isinstance(c.get("nonce"), str)
        and _NONCE.match(c["nonce"])
        and _is_int(c.get("expires_at"))
        and c.get("message")
        == passport_action_message(
            agent_id, passport_holder_fingerprint(holder["public_key_b64"]), payload, c["nonce"], c["expires_at"]
        )
    ):
        raise AgentPassportError("action challenge is not the action this holder asked for", "challenge_mismatch")
    message = c["message"]
    done = ctx.post(
        _passport_path(agent_id, "/actions/confirm"),
        {
            "challenge_id": c["challenge_id"],
            "holder_signature": sign_passport_holder_message(holder["private_key_b64"], message),
            **(
                {"new_holder_signature": sign_passport_holder_message(new_holder["private_key_b64"], message)}
                if new_holder
                else {}
            ),
        },
    )
    result = ctx.verified(done.get("passport"))
    if result.get("agent_id") != agent_id:
        raise AgentPassportError("Agent Passport response is for another agent", "agent_mismatch")
    return result


def revoke_agent_passport_wallet(
    identifier: str,
    holder: Mapping[str, str],
    network: str,
    address: str,
    base_url: str = DEFAULT_BASE,
    *,
    session=None,
    trusted_issuer_keys: Any = None,
    now: Optional[int] = None,
    timeout: float = 20,
) -> Dict[str, Any]:
    """Revoke one of the passport's active wallets; the issuer frees it for any passport."""
    ctx = _Ctx(base_url, session, trusted_issuer_keys, now, timeout)
    passport = _held_passport(identifier, holder, ctx)
    net, addr = normalize_passport_wallet(network, address)
    binding = next(
        (
            w
            for w in passport.get("wallets", [])
            if w.get("network") == net and w.get("address") == addr and w.get("status") == "active"
        ),
        None,
    )
    if not binding or not binding.get("chain_ref"):
        raise AgentPassportError("no such active wallet on this Agent Passport", "active_wallet_binding_not_found")
    payload = {"action": "revoke_wallet", "network": net, "chain_ref": binding["chain_ref"], "address": addr}
    result = _holder_action(passport, holder, payload, ctx)
    if any(w.get("network") == net and w.get("address") == addr for w in result.get("wallets", [])):
        raise AgentPassportError("Agent Passport still lists the revoked wallet", "agent_mismatch")
    return result


def rotate_agent_passport_holder(
    identifier: str,
    holder: Mapping[str, str],
    new_holder: Mapping[str, str],
    base_url: str = DEFAULT_BASE,
    *,
    session=None,
    trusted_issuer_keys: Any = None,
    now: Optional[int] = None,
    timeout: float = 20,
) -> Dict[str, Any]:
    """Move the passport to a new holder key; both keys sign the action."""
    ctx = _Ctx(base_url, session, trusted_issuer_keys, now, timeout)
    passport = _held_passport(identifier, holder, ctx)
    payload = {"action": "rotate_holder", "new_holder_public_key": new_holder["public_key_b64"]}
    result = _holder_action(passport, holder, payload, ctx, new_holder)
    if result.get("holder_public_key") != new_holder["public_key_b64"]:
        raise AgentPassportError("Agent Passport did not move to the new holder key", "agent_mismatch")
    return result


def agent_passport_wallet(passport: Mapping[str, Any], network: str) -> Dict[str, Any]:
    """The primary active wallet on a network of a verified, active passport."""
    if passport.get("status") != "active" or passport.get("integrity_state") != "ok":
        state = "integrity_failed" if passport.get("integrity_state") != "ok" else passport.get("status")
        raise AgentPassportError(f"Agent Passport is {state}", "agent_not_active")
    candidates: Iterable[Dict[str, Any]] = [
        w for w in passport.get("wallets", []) if w.get("network") == network and w.get("status") == "active"
    ]
    candidates = list(candidates)
    selected = next((w for w in candidates if w.get("is_primary")), candidates[0] if candidates else None)
    if not selected:
        raise AgentPassportError(f"Agent Passport has no verified {network} wallet", "wallet_binding_missing")
    return selected
