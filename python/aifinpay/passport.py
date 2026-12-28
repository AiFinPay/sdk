"""Agent Passport client for ``/v1/passports``: issuer-signed tokens checked against the JWKS, signed agent requests."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import platform
import re
import sys
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import quote, urlencode, urlsplit

import base58
import nacl.exceptions
import nacl.signing
import requests

from .client import _user_agent
from .errors import AiFinPayError

DEFAULT_API_BASE = "https://api.aifinpay.io"

TOKEN_TYP = "aifp-passport+jwt"
TOKEN_MAX_LIFETIME_S = 600
CLOCK_SKEW_S = 60
CHALLENGE_MAX_AHEAD_S = 600
TIMEOUT_S = 15
MAX_RESPONSE_BYTES = 1_048_576
MAX_SAFE_INTEGER = 2**53 - 1
FAMILIES = ("evm", "solana", "near", "aptos", "casper")
STATUSES = ("active", "suspended", "revoked")
LEVELS = ("self_verified", "organization_verified", "enhanced_verified")
BINDING_STATUSES = ("active", "revoked", "blocked")

_SPKI_ED25519 = bytes.fromhex("302a300506032b6570032100")
_PKCS8_ED25519 = bytes.fromhex("302e020100300506032b657004220420")

_AGENT_ID_RE = re.compile(r"agt_[0-9a-f]{32}")
_AGENT_NUMBER_IN_RE = re.compile(r"AIFP-([0-9]{1,18})", re.IGNORECASE)
_AGENT_NUMBER_RE = re.compile(r"AIFP-[0-9]{9,18}")
_USERNAME_RE = re.compile(r"[a-z][a-z0-9_-]{1,30}[a-z0-9]")
_BINDING_ID_RE = re.compile(r"wbd_[0-9a-f]{24}")
_DEVICE_RECORD_ID_RE = re.compile(r"dev_[0-9a-f]{24}")
_EVENT_ID_RE = re.compile(r"pev_[0-9a-f]{24}")
_HEX64_RE = re.compile(r"[0-9a-f]{64}")
_JWT_RE = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
_CURSOR_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")
_NONCE_RE = re.compile(r"[A-Za-z0-9_-]{22}")
_BASE58_RE = re.compile(r"[1-9A-HJ-NP-Za-km-z]+")
_ERROR_CODE_RE = re.compile(r"[a-z][a-z0-9_]{0,63}")
_B64_RE = re.compile(r"[A-Za-z0-9+/]+={0,2}")
_UNSET: Any = object()

Session = Any  # anything with requests' ``request(method, url, **kwargs)``


class AgentPassportError(AiFinPayError):
    """Every passport failure: ``code`` is the backend's ``error`` or a client code, ``status`` the HTTP status or 0."""

    def __init__(self, code: str, status: int = 0, reason: Optional[str] = None):
        self.code = code
        self.status = status
        self.reason = reason
        text = f"Agent Passport: {code}"
        if reason:
            text += f" ({reason})"
        if status:
            text += f", HTTP {status}"
        super().__init__(text)


def _invalid_argument(reason: str):
    raise AgentPassportError("invalid_argument", 0, reason)


def _bad_response(status: int):
    raise AgentPassportError("invalid_response", status)


def _match(pattern: "re.Pattern[str]", value: Any) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _is_text(value: Any, pattern: "Optional[re.Pattern[str]]" = None) -> bool:
    return isinstance(value, str) and (pattern is None or pattern.fullmatch(value) is not None)


def _is_nullable_text(value: Any, pattern: "Optional[re.Pattern[str]]" = None) -> bool:
    return value is None or _is_text(value, pattern)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and abs(value) <= MAX_SAFE_INTEGER


def _is_count(value: Any) -> bool:
    return _is_int(value) and value >= 0


def _is_family(value: Any) -> bool:
    return isinstance(value, str) and value in FAMILIES


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _from_b64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _strict_base64(value: Any) -> Optional[bytes]:
    """Base64 that round-trips exactly, as the backend accepts it."""
    if not isinstance(value, str) or not value or len(value) % 4 != 0 or not _B64_RE.fullmatch(value):
        return None
    try:
        raw = base64.b64decode(value, validate=True)
    except ValueError:
        return None
    return raw if _b64(raw) == value else None


def _holder_public_key(value: Any) -> Optional[nacl.signing.VerifyKey]:
    """A holder public key in its one canonical spelling: base64 SPKI DER of an Ed25519 key."""
    der = _strict_base64(value)
    if der is None or len(der) != 44 or der[:12] != _SPKI_ED25519:
        return None
    try:
        return nacl.signing.VerifyKey(der[12:])
    except (ValueError, TypeError, nacl.exceptions.CryptoError):
        return None


def _holder_private_key(value: Any) -> nacl.signing.SigningKey:
    der = _strict_base64(value)
    if der is not None and len(der) == 48 and der[:16] == _PKCS8_ED25519:
        return nacl.signing.SigningKey(der[16:])
    _invalid_argument("holder_private_key")


def _public_key_of(key: nacl.signing.SigningKey) -> str:
    return _b64(_SPKI_ED25519 + bytes(key.verify_key))


def normalize_agent_passport_identifier(identifier: str) -> str:
    """``agt_`` + 32 hex, ``AIFP-`` + 1–18 digits or ``@`` + a username; anything else is refused unsent."""
    raw = identifier.strip() if isinstance(identifier, str) else ""
    if _AGENT_ID_RE.fullmatch(raw):
        return raw
    number = _AGENT_NUMBER_IN_RE.fullmatch(raw)
    if number:
        return f"AIFP-{number.group(1)}"
    if raw.startswith("@") and _USERNAME_RE.fullmatch(raw[1:].lower()):
        return raw.lower()
    _invalid_argument("identifier")


def _solana_address(raw: str) -> Optional[str]:
    if not re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]{32,44}", raw):
        return None
    try:
        return raw if len(base58.b58decode(raw)) == 32 else None
    except ValueError:
        return None


def normalize_agent_passport_wallet(chain_family: str, address: str) -> str:
    """The backend's one spelling of an address; refusals carry the backend's codes."""
    if not _is_family(chain_family):
        raise AgentPassportError("unsupported_chain_family")
    raw = address.strip() if isinstance(address, str) else ""
    normalized: Optional[str] = None
    if raw and len(raw) <= 128:
        if chain_family == "evm":
            normalized = raw.lower() if re.fullmatch(r"0x[a-fA-F0-9]{40}", raw) else None
        elif chain_family == "solana":
            normalized = _solana_address(raw)
        elif chain_family == "aptos":
            if re.fullmatch(r"0x(?:[a-fA-F0-9]{64}|[a-fA-F0-9])", raw):
                normalized = "0x" + raw[2:].lower().rjust(64, "0")
        elif chain_family == "near":
            ok = 2 <= len(raw) <= 64 and re.fullmatch(r"[a-z0-9]+(?:[._-][a-z0-9]+)*", raw)
            normalized = raw if ok else None
        else:
            lowered = raw.lower()
            normalized = lowered if re.fullmatch(r"01[0-9a-f]{64}|02[0-9a-f]{66}", lowered) else None
    if not normalized:
        raise AgentPassportError("invalid_address")
    return normalized


def generate_agent_passport_holder_keypair() -> Dict[str, str]:
    """Generate the holder key locally: base64 SPKI DER public key, base64 PKCS#8 DER private key."""
    key = nacl.signing.SigningKey.generate()
    return {"public_key_b64": _public_key_of(key), "private_key_b64": _b64(_PKCS8_ED25519 + bytes(key))}


def sign_agent_passport_holder_message(private_key_b64: str, message: str) -> str:
    """Canonical base64 of the 64-byte Ed25519 signature over the UTF-8 message."""
    return _b64(_holder_private_key(private_key_b64).sign(message.encode("utf-8")).signature)


def agent_passport_request_signature(
    *,
    agent_id: str,
    holder_private_key: str,
    method: str,
    path: str,
    ts: int,
    body: "str | bytes | None" = None,
    nonce: Optional[str] = None,
) -> Dict[str, str]:
    """The ``AIFP-Passport-Signature`` header for one request; ``path`` with query and ``body`` exactly as sent."""
    if not _match(_AGENT_ID_RE, agent_id):
        _invalid_argument("agent_id")
    if not _match(re.compile(r"[A-Za-z]+"), method):
        _invalid_argument("method")
    if not isinstance(path, str) or not path.startswith("/"):
        _invalid_argument("path")
    if not _is_count(ts):
        _invalid_argument("ts")
    if nonce is None:
        nonce = _b64url(os.urandom(16))
    if not _match(_NONCE_RE, nonce) or _b64url(_from_b64url(nonce)) != nonce:
        _invalid_argument("nonce")
    if body is None:
        raw = b""
    elif isinstance(body, str):
        raw = body.encode("utf-8")
    elif isinstance(body, (bytes, bytearray)):
        raw = bytes(body)
    else:
        _invalid_argument("body")
    base_string = "\n".join(
        ["aifp-passport-request-v1", method.upper(), path, str(ts), nonce, _sha256_hex(raw)]
    )
    sig = sign_agent_passport_holder_message(holder_private_key, base_string)
    return {
        "header": f'agent_id="{agent_id}", ts="{ts}", nonce="{nonce}", sig="{sig}"',
        "base_string": base_string,
        "nonce": nonce,
    }


def agent_passport_issue_message(*, holder_public_key: str, nonce: str, expires_at: int) -> str:
    return "\n".join(
        [
            "AiFinPay Agent Passport — issue",
            f"holder_public_key: {holder_public_key}",
            f"nonce: {nonce}",
            f"expires_at: {expires_at}",
        ]
    )


def agent_passport_bind_wallet_message(
    *, agent_id: str, chain_family: str, address: str, nonce: str, expires_at: int
) -> str:
    return "\n".join(
        [
            "AiFinPay Agent Passport — bind wallet",
            f"agent_id: {agent_id}",
            f"chain_family: {chain_family}",
            f"address: {address}",
            f"nonce: {nonce}",
            f"expires_at: {expires_at}",
        ]
    )


def agent_passport_rotate_key_message(
    *, agent_id: str, old_holder_public_key: str, new_holder_public_key: str, nonce: str, expires_at: int
) -> str:
    return "\n".join(
        [
            "AiFinPay Agent Passport — rotate key",
            f"agent_id: {agent_id}",
            f"old_holder_public_key: {old_holder_public_key}",
            f"new_holder_public_key: {new_holder_public_key}",
            f"nonce: {nonce}",
            f"expires_at: {expires_at}",
        ]
    )


def _expected_challenge_message(message: Any, expires_at: Any, now: int, build: Callable[[str, int], str]) -> str:
    """Take only nonce and expiry from the server's text; anything else must be what we would have built."""
    unexpected = AgentPassportError("challenge_message_unexpected")
    if not isinstance(message, str):
        raise unexpected
    lines = message.split("\n")
    nonces = [line for line in lines if line.startswith("nonce: ")]
    expiries = [line for line in lines if line.startswith("expires_at: ")]
    if len(nonces) != 1 or len(expiries) != 1:
        raise unexpected
    nonce = nonces[0][len("nonce: ") :]
    expiry_text = expiries[0][len("expires_at: ") :]
    if not re.fullmatch(r"[0-9a-f]{48}", nonce) or not re.fullmatch(r"[1-9][0-9]{0,11}", expiry_text):
        raise unexpected
    expiry = int(expiry_text)
    if expiry <= now or expiry > now + CHALLENGE_MAX_AHEAD_S or not _is_int(expires_at) or expires_at != expiry:
        raise unexpected
    if build(nonce, expiry) != message:
        raise unexpected
    return message


def _base_of(base_url: Optional[str]) -> str:
    return (base_url if base_url is not None else DEFAULT_API_BASE).rstrip("/")


def _now_of(now: Optional[Callable[[], int]]) -> int:
    return now() if now is not None else int(time.time())


def _transport(session: Optional[Session]) -> Session:
    return session if session is not None else requests


_MISSING: Any = object()


def _send(session: Optional[Session], method: str, url: str, headers: Dict[str, str], data: Optional[bytes]):
    """One bounded request; redirects, oversize answers and transport failures are ``network_error``."""
    try:
        response = _transport(session).request(
            method, url, headers=headers, data=data, timeout=TIMEOUT_S, allow_redirects=False
        )
        status = int(response.status_code)
        content = response.content or b""
    except Exception:  # noqa: BLE001
        raise AgentPassportError("network_error") from None
    if 300 <= status < 400 or len(content) > MAX_RESPONSE_BYTES:
        raise AgentPassportError("network_error")
    return status, content


def _parse_json(content: bytes) -> Any:
    if not content:
        return _MISSING
    try:
        return json.loads(content.decode("utf-8"), parse_constant=_reject_constant)
    except (ValueError, UnicodeDecodeError):
        return _MISSING


def _reject_constant(_name: str):
    raise ValueError("non-standard JSON constant")


def _passport_request(
    method: str,
    path: str,
    *,
    base_url: Optional[str],
    session: Optional[Session],
    now: Optional[Callable[[], int]],
    auth: Optional[Dict[str, str]] = None,
    body: Any = _MISSING,
) -> Tuple[int, Any]:
    """One request; the body is serialized once and those bytes are signed and sent."""
    url = _base_of(base_url) + path
    data = (
        None
        if body is _MISSING
        else json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    )
    headers = {"accept": "application/json", "User-Agent": _user_agent()}
    if data is not None:
        headers["content-type"] = "application/json"
    if auth is not None:
        sent = urlsplit(url)
        headers["AIFP-Passport-Signature"] = agent_passport_request_signature(
            agent_id=auth["agent_id"],
            holder_private_key=auth["holder_private_key"],
            method=method,
            path=sent.path + (f"?{sent.query}" if sent.query else ""),
            body=data,
            ts=_now_of(now),
        )["header"]
    status, content = _send(session, method, url, headers, data)
    answer = _parse_json(content)
    if not 200 <= status < 300:
        error = answer.get("error") if isinstance(answer, dict) else None
        raise AgentPassportError(error if _match(_ERROR_CODE_RE, error) else "invalid_response", status)
    if status != 204 and answer is _MISSING:
        _bad_response(status)
    return status, (None if answer is _MISSING else answer)


def _load_jwks(base_url: Optional[str], session: Optional[Session], jwks: Optional[Dict[str, Any]]) -> List[Any]:
    if jwks is not None:
        keys = jwks.get("keys") if isinstance(jwks, dict) else None
        return keys if isinstance(keys, list) else []
    status, content = _send(
        session, "GET", _base_of(base_url) + "/.well-known/jwks.json", {"User-Agent": _user_agent()}, None
    )
    answer = _parse_json(content)
    if 200 <= status < 300 and isinstance(answer, dict) and isinstance(answer.get("keys"), list):
        return answer["keys"]
    raise AgentPassportError("passport_token_invalid", 0, "jwks_unavailable")


def _decode_segment(segment: str) -> Any:
    try:
        return json.loads(_from_b64url(segment).decode("utf-8"), parse_constant=_reject_constant)
    except (ValueError, UnicodeDecodeError):
        return None


def _valid_claims(c: Dict[str, Any]) -> bool:
    if not (
        _is_text(c.get("jti"))
        and _match(_AGENT_NUMBER_RE, c.get("agent_number"))
        and "username" in c
        and _is_nullable_text(c["username"], _USERNAME_RE)
        and "display_name" in c
        and _is_nullable_text(c["display_name"])
        and c.get("status") in STATUSES
        and c.get("verification_level") in LEVELS
        and _holder_public_key(c.get("holder_public_key")) is not None
        and _is_count(c.get("version"))
        and isinstance(c.get("wallets_public"), bool)
        and _is_count(c.get("wallet_count"))
    ):
        return False
    if not c["wallets_public"]:
        return "wallets" not in c
    wallets = c.get("wallets")
    return (
        isinstance(wallets, list)
        and len(wallets) == c["wallet_count"]
        and all(
            isinstance(w, dict) and _is_family(w.get("chain_family")) and _is_text(w.get("address"))
            for w in wallets
        )
    )


def verify_agent_passport_token(
    token: str,
    *,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
    jwks: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Verify a passport token against the configured issuer's JWKS; any defect is ``passport_token_invalid``."""

    def refuse(reason: str):
        raise AgentPassportError("passport_token_invalid", 0, reason)

    if not isinstance(token, str) or len(token) > 16384 or not _JWT_RE.fullmatch(token):
        refuse("malformed")
    header_part, payload_part, signature_part = token.split(".")
    header = _decode_segment(header_part)
    if not isinstance(header, dict):
        refuse("malformed")
    if header.get("alg") != "EdDSA":
        refuse("alg")
    if header.get("typ") != TOKEN_TYP:
        refuse("typ")
    if "crit" in header:
        refuse("crit")
    kid = header.get("kid")
    if not isinstance(kid, str) or not kid:
        refuse("kid")
    keys = [
        k
        for k in _load_jwks(base_url, session, jwks)
        if isinstance(k, dict)
        and k.get("kid") == kid
        and k.get("kty") == "OKP"
        and k.get("crv") == "Ed25519"
        and "d" not in k
        and _match(re.compile(r"[A-Za-z0-9_-]{43}"), k.get("x"))
        and k.get("alg", "EdDSA") == "EdDSA"
        and k.get("use", "sig") == "sig"
    ]
    if len(keys) != 1:
        refuse("kid")
    try:
        key = nacl.signing.VerifyKey(_from_b64url(keys[0]["x"]))
    except (ValueError, TypeError, nacl.exceptions.CryptoError):
        refuse("kid")
    try:
        signature = _from_b64url(signature_part)
        if len(signature) != 64:
            raise ValueError("signature length")
        key.verify(f"{header_part}.{payload_part}".encode("ascii"), signature)
    except (ValueError, nacl.exceptions.BadSignatureError):
        refuse("signature")
    claims = _decode_segment(payload_part)
    if not isinstance(claims, dict):
        refuse("malformed")
    if claims.get("iss") != _base_of(base_url):
        refuse("iss")
    if claims.get("typ_aifp") != "passport":
        refuse("typ_aifp")
    current = _now_of(now)
    exp, iat = claims.get("exp"), claims.get("iat")
    if not _is_int(exp) or not _is_int(iat):
        refuse("claims")
    if exp <= current:
        refuse("expired")
    if iat > current + CLOCK_SKEW_S:
        refuse("iat")
    if exp - iat <= 0 or exp - iat > TOKEN_MAX_LIFETIME_S:
        refuse("lifetime")
    if not _match(_AGENT_ID_RE, claims.get("sub")):
        refuse("sub")
    if not _valid_claims(claims):
        refuse("claims")
    return claims


def _parse_public_view(v: Any, status: int) -> Dict[str, Any]:
    if not (
        isinstance(v, dict)
        and _match(_AGENT_ID_RE, v.get("agent_id"))
        and _match(_AGENT_NUMBER_RE, v.get("agent_number"))
        and "username" in v
        and _is_nullable_text(v["username"], _USERNAME_RE)
        and "display_name" in v
        and _is_nullable_text(v["display_name"])
        and v.get("status") in STATUSES
        and v.get("verification_level") in LEVELS
        and isinstance(v.get("wallets_public"), bool)
        and _is_count(v.get("wallet_count"))
        and _is_count(v.get("created_at"))
        and _match(_JWT_RE, v.get("passport_token"))
    ):
        _bad_response(status)
    wallets = None
    if v["wallets_public"]:
        if not isinstance(v.get("wallets"), list):
            _bad_response(status)
        wallets = []
        for w in v["wallets"]:
            if not (
                isinstance(w, dict)
                and _is_family(w.get("chain_family"))
                and _is_text(w.get("address"))
                and _is_count(w.get("bound_at"))
            ):
                _bad_response(status)
            wallets.append({"chain_family": w["chain_family"], "address": w["address"], "bound_at": w["bound_at"]})
    elif "wallets" not in v or v["wallets"] is not None:
        _bad_response(status)
    return {
        "agent_id": v["agent_id"],
        "agent_number": v["agent_number"],
        "username": v["username"],
        "display_name": v["display_name"],
        "status": v["status"],
        "verification_level": v["verification_level"],
        "wallets_public": v["wallets_public"],
        "wallet_count": v["wallet_count"],
        "wallets": wallets,
        "created_at": v["created_at"],
        "passport_token": v["passport_token"],
    }


def _parse_device_receipt(v: Any, status: int) -> Dict[str, Any]:
    if not (
        isinstance(v, dict)
        and _match(_DEVICE_RECORD_ID_RE, v.get("device_record_id"))
        and _match(_HEX64_RE, v.get("manifest_hash"))
        and v.get("assurance") == "self_reported"
        and _is_count(v.get("reported_at"))
    ):
        _bad_response(status)
    return {
        "device_record_id": v["device_record_id"],
        "manifest_hash": v["manifest_hash"],
        "assurance": "self_reported",
        "reported_at": v["reported_at"],
    }


def _parse_agent_view(v: Any, status: int, agent_id: str) -> Dict[str, Any]:
    """The agent's own record; after a write it must be the caller's passport."""
    if not (
        isinstance(v, dict)
        and v.get("agent_id") == agent_id
        and _match(_AGENT_NUMBER_RE, v.get("agent_number"))
        and "username" in v
        and _is_nullable_text(v["username"], _USERNAME_RE)
        and "display_name" in v
        and _is_nullable_text(v["display_name"])
        and _is_text(v.get("email"))
        and _is_text(v.get("email_delivery"))
        and v.get("status") in STATUSES
        and v.get("verification_level") in LEVELS
        and _holder_public_key(v.get("holder_public_key")) is not None
        and isinstance(v.get("wallets_public"), bool)
        and isinstance(v.get("wallets"), list)
        and "latest_device" in v
        and isinstance(v.get("owner_linked"), bool)
        and _is_count(v.get("created_at"))
        and _is_count(v.get("updated_at"))
    ):
        _bad_response(status)
    wallets = []
    for w in v["wallets"]:
        if not (
            isinstance(w, dict)
            and _match(_BINDING_ID_RE, w.get("binding_id"))
            and _is_family(w.get("chain_family"))
            and _is_text(w.get("address"))
            and w.get("status") in BINDING_STATUSES
            and "blocked_reason" in w
            and w["blocked_reason"] in (None, "passport_suspended", "admin")
            and _is_count(w.get("bound_at"))
            and "revoked_at" in w
            and (w["revoked_at"] is None or _is_count(w["revoked_at"]))
        ):
            _bad_response(status)
        wallets.append(
            {
                "binding_id": w["binding_id"],
                "chain_family": w["chain_family"],
                "address": w["address"],
                "status": w["status"],
                "blocked_reason": w["blocked_reason"],
                "bound_at": w["bound_at"],
                "revoked_at": w["revoked_at"],
            }
        )
    latest = v["latest_device"]
    return {
        "agent_id": agent_id,
        "agent_number": v["agent_number"],
        "username": v["username"],
        "display_name": v["display_name"],
        "email": v["email"],
        "email_delivery": v["email_delivery"],
        "status": v["status"],
        "verification_level": v["verification_level"],
        "holder_public_key": v["holder_public_key"],
        "wallets_public": v["wallets_public"],
        "wallets": wallets,
        "latest_device": None if latest is None else _parse_device_receipt(latest, status),
        "owner_linked": v["owner_linked"],
        "created_at": v["created_at"],
        "updated_at": v["updated_at"],
    }


def _assert_view_matches_token(view: Dict[str, Any], claims: Dict[str, Any]) -> None:
    """Every field the public view shares with its token must agree with the verified token."""
    same = (
        view["agent_id"] == claims["sub"]
        and view["agent_number"] == claims["agent_number"]
        and view["username"] == claims["username"]
        and view["display_name"] == claims["display_name"]
        and view["status"] == claims["status"]
        and view["verification_level"] == claims["verification_level"]
        and view["wallets_public"] is claims["wallets_public"]
        and view["wallet_count"] == claims["wallet_count"]
    )
    wallets = view["wallets"] is None and "wallets" not in claims
    if view["wallets"] is not None and "wallets" in claims:
        from_view = {(w["chain_family"], w["address"]) for w in view["wallets"]}
        from_token = {(w["chain_family"], w["address"]) for w in claims["wallets"]}
        wallets = len(from_view) == len(view["wallets"]) and from_view == from_token
    if not same or not wallets:
        raise AgentPassportError("passport_view_mismatch")


def resolve_agent_passport(
    identifier: str,
    *,
    verify: bool = True,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
    jwks: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Resolve by ``agt_…``, ``AIFP-…`` or ``@username``: ``{view, claims, verified}``, unverified only if asked."""
    ident = normalize_agent_passport_identifier(identifier)
    status, body = _passport_request(
        "GET", "/v1/passports/" + quote(ident, safe=""), base_url=base_url, session=session, now=now
    )
    view = _parse_public_view(body, status)
    if verify is False:
        return {"view": view, "claims": None, "verified": False}
    claims = verify_agent_passport_token(view["passport_token"], base_url=base_url, session=session, now=now, jwks=jwks)
    _assert_view_matches_token(view, claims)
    return {"view": view, "claims": claims, "verified": True}


def find_agent_passport_by_wallet(
    chain_family: str,
    address: str,
    *,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """The passport behind a public, active wallet binding."""
    normalized = normalize_agent_passport_wallet(chain_family, address)
    status, body = _passport_request(
        "GET",
        f"/v1/passports/by-wallet/{chain_family}/{quote(normalized, safe='')}",
        base_url=base_url,
        session=session,
        now=now,
    )
    if not (
        isinstance(body, dict)
        and _match(_AGENT_ID_RE, body.get("agent_id"))
        and _match(_AGENT_NUMBER_RE, body.get("agent_number"))
        and body.get("status") in STATUSES
    ):
        _bad_response(status)
    return {"agent_id": body["agent_id"], "agent_number": body["agent_number"], "status": body["status"]}


def _holder_of(holder: Any) -> Tuple[str, str]:
    private = holder.get("private_key_b64") if isinstance(holder, dict) else None
    key = _holder_private_key(private)
    public = holder.get("public_key_b64")
    if _holder_public_key(public) is None or _public_key_of(key) != public:
        _invalid_argument("holder_public_key")
    return public, private


def issue_agent_passport(
    holder: Dict[str, str],
    *,
    display_name: Optional[str] = None,
    username: Optional[str] = None,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """Issue a passport to a holder key generated by the caller; the holder signs only the message it expects."""
    public, private = _holder_of(holder)
    if display_name is not None and not isinstance(display_name, str):
        _invalid_argument("display_name")
    if username is not None and not isinstance(username, str):
        _invalid_argument("username")
    opts = {"base_url": base_url, "session": session, "now": now}
    c_status, c = _passport_request("POST", "/v1/passports/challenge", body={"holder_public_key": public}, **opts)
    if not isinstance(c, dict) or not _match(re.compile(r"pch_[0-9a-f]{24}"), c.get("challenge_id")):
        _bad_response(c_status)
    message = _expected_challenge_message(
        c.get("message"),
        c.get("expires_at"),
        _now_of(now),
        lambda nonce, exp: agent_passport_issue_message(holder_public_key=public, nonce=nonce, expires_at=exp),
    )
    body: Dict[str, Any] = {
        "challenge_id": c["challenge_id"],
        "holder_signature": sign_agent_passport_holder_message(private, message),
    }
    if display_name is not None:
        body["display_name"] = display_name
    if username is not None:
        body["username"] = username
    status, answer = _passport_request("POST", "/v1/passports", body=body, **opts)
    agent_id = answer.get("agent_id") if isinstance(answer, dict) else None
    if not _match(_AGENT_ID_RE, agent_id):
        _bad_response(status)
    view = _parse_agent_view(answer, status, agent_id)
    if view["holder_public_key"] != public:
        _bad_response(status)
    return view


def _check_auth(auth: Any) -> str:
    if not isinstance(auth, dict) or not _match(_AGENT_ID_RE, auth.get("agent_id")):
        _invalid_argument("agent_id")
    return _public_key_of(_holder_private_key(auth.get("holder_private_key")))


def get_agent_passport(
    auth: Dict[str, str],
    *,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """The agent's own record, under the request signature."""
    _check_auth(auth)
    status, body = _passport_request(
        "GET", "/v1/passports/me", base_url=base_url, session=session, now=now, auth=auth
    )
    return _parse_agent_view(body, status, auth["agent_id"])


def get_agent_passport_addresses(
    auth: Dict[str, str],
    *,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """The agent's e-mail and active wallets."""
    _check_auth(auth)
    status, body = _passport_request(
        "GET", "/v1/passports/me/addresses", base_url=base_url, session=session, now=now, auth=auth
    )
    if not (
        isinstance(body, dict)
        and body.get("agent_id") == auth["agent_id"]
        and _is_text(body.get("email"))
        and isinstance(body.get("wallets"), list)
    ):
        _bad_response(status)
    wallets = []
    for w in body["wallets"]:
        if not (isinstance(w, dict) and _is_family(w.get("chain_family")) and _is_text(w.get("address"))):
            _bad_response(status)
        wallets.append({"chain_family": w["chain_family"], "address": w["address"]})
    return {"agent_id": auth["agent_id"], "email": body["email"], "wallets": wallets}


def update_agent_passport(
    auth: Dict[str, str],
    *,
    display_name: Any = _UNSET,
    username: Any = _UNSET,
    wallets_public: Any = _UNSET,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """Change the display name, the username (``None`` releases it) or whether wallets are public."""
    _check_auth(auth)
    body: Dict[str, Any] = {}
    if display_name is not _UNSET:
        if not isinstance(display_name, str):
            _invalid_argument("display_name")
        body["display_name"] = display_name
    if username is not _UNSET:
        if username is not None and not isinstance(username, str):
            _invalid_argument("username")
        body["username"] = username
    if wallets_public is not _UNSET:
        if not isinstance(wallets_public, bool):
            _invalid_argument("wallets_public")
        body["wallets_public"] = wallets_public
    if not body:
        _invalid_argument("patch")
    status, answer = _passport_request(
        "PATCH", "/v1/passports/me", base_url=base_url, session=session, now=now, auth=auth, body=body
    )
    return _parse_agent_view(answer, status, auth["agent_id"])


def get_agent_passport_token(
    auth: Dict[str, str],
    *,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """A fresh, short-lived passport token to hand to a merchant; it is a public credential."""
    _check_auth(auth)
    status, body = _passport_request(
        "GET", "/v1/passports/me/token", base_url=base_url, session=session, now=now, auth=auth
    )
    if not (
        isinstance(body, dict) and _match(_JWT_RE, body.get("passport_token")) and _is_count(body.get("expires_at"))
    ):
        _bad_response(status)
    return {"passport_token": body["passport_token"], "expires_at": body["expires_at"]}


def _page_query(limit: Optional[int], cursor: Optional[str]) -> str:
    query = []
    if limit is not None:
        if not _is_int(limit) or not 1 <= limit <= 100:
            _invalid_argument("limit")
        query.append(("limit", str(limit)))
    if cursor is not None:
        if not _match(_CURSOR_RE, cursor):
            _invalid_argument("cursor")
        query.append(("cursor", cursor))
    return "?" + urlencode(query) if query else ""


def list_agent_passport_events(
    auth: Dict[str, str],
    *,
    limit: Optional[int] = None,
    cursor: Optional[str] = None,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """The agent's own events, newest first; follow ``next_cursor``."""
    _check_auth(auth)
    status, body = _passport_request(
        "GET",
        "/v1/passports/me/events" + _page_query(limit, cursor),
        base_url=base_url,
        session=session,
        now=now,
        auth=auth,
    )
    if not (
        isinstance(body, dict)
        and isinstance(body.get("events"), list)
        and "next_cursor" in body
        and _is_nullable_text(body["next_cursor"], _CURSOR_RE)
    ):
        _bad_response(status)
    events = []
    for e in body["events"]:
        if not (
            isinstance(e, dict)
            and _match(_EVENT_ID_RE, e.get("event_id"))
            and _is_text(e.get("event_type"))
            and e.get("severity") in ("info", "warning", "critical")
            and e.get("actor") in ("agent", "system", "admin")
            and all(k in e and _is_nullable_text(e[k]) for k in ("chain_family", "address", "detail", "reason"))
            and _is_count(e.get("created_at"))
        ):
            _bad_response(status)
        events.append(
            {
                k: e[k]
                for k in (
                    "event_id",
                    "event_type",
                    "severity",
                    "actor",
                    "chain_family",
                    "address",
                    "detail",
                    "reason",
                    "created_at",
                )
            }
        )
    return {"events": events, "next_cursor": body["next_cursor"]}


_DEFAULT_ENCODING = {"solana": "base58", "near": "base58", "aptos": "hex", "casper": "hex"}


def _check_wallet_signature(family: str, signature: Any, encoding: str) -> str:
    """The wallet signature in the encoding the backend reads for this family, else refused before sending."""
    if not isinstance(signature, str) or len(signature) > 300:
        _invalid_argument("wallet_signature")
    if family == "evm":
        if not re.fullmatch(r"0x[0-9a-fA-F]{128,130}", signature):
            _invalid_argument("wallet_signature")
        return signature
    length = 0
    if encoding == "hex":
        hex_text = signature[2:] if signature.startswith("0x") else signature
        length = len(hex_text) // 2 if re.fullmatch(r"(?:[0-9a-fA-F]{2})+", hex_text) else 0
    elif encoding == "base58":
        try:
            length = len(base58.b58decode(signature)) if _BASE58_RE.fullmatch(signature) else 0
        except ValueError:
            length = 0
    else:
        raw = _strict_base64(signature)
        length = len(raw) if raw is not None else 0
    if length != 64:
        _invalid_argument("wallet_signature")
    return signature


def bind_agent_passport_wallet(
    auth: Dict[str, str],
    *,
    chain_family: str,
    address: str,
    sign_wallet: Callable[[str], str],
    wallet_public_key: Optional[str] = None,
    wallet_signature_encoding: Optional[str] = None,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """Bind a wallet: holder and ``sign_wallet`` sign the rebuilt challenge; the library never holds the wallet key."""
    _check_auth(auth)
    normalized = normalize_agent_passport_wallet(chain_family, address)
    if not callable(sign_wallet):
        _invalid_argument("sign_wallet")
    encoding = wallet_signature_encoding
    if encoding is not None and (chain_family == "evm" or encoding not in ("base64", "base58", "hex")):
        _invalid_argument("wallet_signature_encoding")
    if chain_family == "near" and not _match(re.compile(r"ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}"), wallet_public_key):
        _invalid_argument("wallet_public_key")
    if chain_family == "aptos" and not _match(re.compile(r"(?:0x)?[0-9a-fA-F]{64}"), wallet_public_key):
        _invalid_argument("wallet_public_key")
    opts = {"base_url": base_url, "session": session, "now": now, "auth": auth}
    c_status, c = _passport_request(
        "POST",
        "/v1/passports/me/wallets/challenge",
        body={"chain_family": chain_family, "address": normalized},
        **opts,
    )
    if not (
        isinstance(c, dict)
        and _match(re.compile(r"wch_[0-9a-f]{24}"), c.get("challenge_id"))
        and c.get("wallet_signature_scheme") == ("eip191_personal_sign" if chain_family == "evm" else "ed25519_raw")
        and c.get("required_signatures") == ["holder_signature", "wallet_signature"]
    ):
        _bad_response(c_status)
    message = _expected_challenge_message(
        c.get("message"),
        c.get("expires_at"),
        _now_of(now),
        lambda nonce, exp: agent_passport_bind_wallet_message(
            agent_id=auth["agent_id"], chain_family=chain_family, address=normalized, nonce=nonce, expires_at=exp
        ),
    )
    holder_signature = sign_agent_passport_holder_message(auth["holder_private_key"], message)
    wallet_signature = _check_wallet_signature(
        chain_family,
        sign_wallet(message),
        encoding or ("hex" if chain_family == "evm" else _DEFAULT_ENCODING[chain_family]),
    )
    body: Dict[str, Any] = {
        "challenge_id": c["challenge_id"],
        "holder_signature": holder_signature,
        "wallet_signature": wallet_signature,
    }
    if wallet_public_key is not None:
        body["wallet_public_key"] = wallet_public_key
    if encoding is not None:
        body["wallet_signature_encoding"] = encoding
    status, answer = _passport_request("POST", "/v1/passports/me/wallets", body=body, **opts)
    if not (
        isinstance(answer, dict)
        and _match(_BINDING_ID_RE, answer.get("binding_id"))
        and answer.get("chain_family") == chain_family
        and answer.get("address") == normalized
        and "wallet_public_key" in answer
        and _is_nullable_text(answer["wallet_public_key"])
        and answer.get("status") in BINDING_STATUSES
        and _is_count(answer.get("bound_at"))
        and "revoked_at" in answer
        and (answer["revoked_at"] is None or _is_count(answer["revoked_at"]))
    ):
        _bad_response(status)
    return {
        "binding_id": answer["binding_id"],
        "chain_family": chain_family,
        "address": normalized,
        "wallet_public_key": answer["wallet_public_key"],
        "status": answer["status"],
        "bound_at": answer["bound_at"],
        "revoked_at": answer["revoked_at"],
    }


def revoke_agent_passport_wallet(
    auth: Dict[str, str],
    binding_id: str,
    *,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> None:
    """Revoke one active binding; the history stays."""
    _check_auth(auth)
    if not _match(_BINDING_ID_RE, binding_id):
        _invalid_argument("binding_id")
    status, _ = _passport_request(
        "DELETE", f"/v1/passports/me/wallets/{binding_id}", base_url=base_url, session=session, now=now, auth=auth
    )
    if status != 204:
        _bad_response(status)


def rotate_agent_passport_holder_key(
    auth: Dict[str, str],
    new_holder: Dict[str, str],
    *,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """Replace the holder key: both keys sign the rebuilt challenge; the request is signed with the current key."""
    old_public = _check_auth(auth)
    new_public, new_private = _holder_of(new_holder)
    if new_public == old_public:
        _invalid_argument("new_holder_public_key")
    opts = {"base_url": base_url, "session": session, "now": now, "auth": auth}
    c_status, c = _passport_request(
        "POST", "/v1/passports/me/key/challenge", body={"new_holder_public_key": new_public}, **opts
    )
    if not isinstance(c, dict) or not _match(re.compile(r"kch_[0-9a-f]{24}"), c.get("challenge_id")):
        _bad_response(c_status)
    message = _expected_challenge_message(
        c.get("message"),
        c.get("expires_at"),
        _now_of(now),
        lambda nonce, exp: agent_passport_rotate_key_message(
            agent_id=auth["agent_id"],
            old_holder_public_key=old_public,
            new_holder_public_key=new_public,
            nonce=nonce,
            expires_at=exp,
        ),
    )
    status, answer = _passport_request(
        "POST",
        "/v1/passports/me/key",
        body={
            "challenge_id": c["challenge_id"],
            "old_holder_signature": sign_agent_passport_holder_message(auth["holder_private_key"], message),
            "new_holder_signature": sign_agent_passport_holder_message(new_private, message),
        },
        **opts,
    )
    view = _parse_agent_view(answer, status, auth["agent_id"])
    if view["holder_public_key"] != new_public:
        _bad_response(status)
    return view


def agent_passport_device_id_hash(raw_id: str) -> str:
    """The component hash the backend stores; the raw identifier never leaves the agent."""
    if not isinstance(raw_id, str) or not raw_id:
        _invalid_argument("raw_id")
    return _sha256_hex(f"aifp-device-v1:{raw_id}".encode("utf-8"))


_MAC_RE = re.compile(r"(?:^|[^0-9a-f])[0-9a-f]{2}([:-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}(?![0-9a-f])", re.IGNORECASE)
_UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)
_PRINTABLE_RE = re.compile(r"[\x20-\x7e]{1,120}")
_COMPONENT_KINDS = ("board", "cpu", "gpu", "tpm_ek", "disk", "nic", "other")


def validate_agent_passport_device_manifest(manifest: Any) -> Dict[str, Any]:
    """Refuse what the backend refuses: unknown fields, raw MAC or UUID values, unhashed ids, ``tee``."""

    def invalid():
        raise AgentPassportError("invalid_manifest")

    def known(value: Any, fields: Tuple[str, ...]) -> Dict[str, Any]:
        if not isinstance(value, dict) or any(key not in fields for key in value):
            invalid()
        return value

    def text(obj: Dict[str, Any], key: str, nullable: bool = False) -> None:
        if key not in obj or (obj[key] is None and nullable):
            return
        check_text(obj[key])

    def check_text(value: Any) -> None:
        if not isinstance(value, str):
            invalid()
        if _MAC_RE.search(value) or _UUID_RE.search(value):
            raise AgentPassportError("raw_identifier_refused")
        if not _PRINTABLE_RE.fullmatch(value):
            invalid()

    def hex64(obj: Dict[str, Any], key: str) -> None:
        if obj.get(key) is not None and not _match(_HEX64_RE, obj[key]):
            invalid()

    def items(obj: Dict[str, Any], key: str, limit: int) -> List[Any]:
        if key not in obj:
            return []
        if not isinstance(obj[key], list) or len(obj[key]) > limit:
            invalid()
        return obj[key]

    m = known(manifest, ("schema", "device", "runtime", "model", "software"))
    if m.get("schema") != "aifp.device.v1":
        invalid()
    device = known(m.get("device"), ("platform", "arch", "cpu_model", "gpu_models", "components", "tee"))
    for key in ("platform", "arch", "cpu_model"):
        text(device, key)
    for gpu in items(device, "gpu_models", 16):
        check_text(gpu)
    if device.get("tee") is not None:
        raise AgentPassportError("tee_not_supported")
    seen = set()
    for raw in items(device, "components", 64):
        component = known(raw, ("kind", "id_hash"))
        if component.get("kind") not in _COMPONENT_KINDS:
            invalid()
        if not _match(_HEX64_RE, component.get("id_hash")):
            raise AgentPassportError("raw_identifier_refused")
        if component["id_hash"] in seen:
            invalid()
        seen.add(component["id_hash"])
    if "runtime" in m:
        runtime = known(
            m["runtime"], ("os", "os_version", "container_image_digest", "sdk_name", "sdk_version", "framework")
        )
        for key in ("os", "os_version", "sdk_name", "sdk_version", "framework"):
            text(runtime, key)
        digest = runtime.get("container_image_digest")
        if digest is not None and not _match(re.compile(r"sha256:[0-9a-f]{64}"), digest):
            invalid()
    if "model" in m:
        model = known(m["model"], ("provider", "name", "version", "weights_hash"))
        text(model, "provider")
        text(model, "name")
        text(model, "version", nullable=True)
        hex64(model, "weights_hash")
    for raw in items(m, "software", 128):
        entry = known(raw, ("name", "version", "sha256"))
        if "name" not in entry:
            invalid()
        text(entry, "name")
        text(entry, "version")
        hex64(entry, "sha256")
    size = len(json.dumps({"manifest": manifest}, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    if size > 16 * 1024:
        raise AgentPassportError("manifest_too_large")
    return manifest


def minimal_agent_passport_device_manifest() -> Dict[str, Any]:
    """A manifest of non-identifying facts only: platform, architecture, SDK name and version."""
    from . import __version__

    device = {"platform": sys.platform}
    arch = platform.machine()
    if arch:
        device["arch"] = arch
    return {
        "schema": "aifp.device.v1",
        "device": device,
        "runtime": {"sdk_name": "aifinpay-agent", "sdk_version": __version__},
    }


def report_agent_passport_device(
    auth: Dict[str, str],
    manifest: Dict[str, Any],
    *,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """Report a self-reported device manifest, signed; the same manifest again returns its record."""
    _check_auth(auth)
    validate_agent_passport_device_manifest(manifest)
    status, body = _passport_request(
        "POST",
        "/v1/passports/me/devices",
        base_url=base_url,
        session=session,
        now=now,
        auth=auth,
        body={"manifest": manifest},
    )
    return _parse_device_receipt(body, status)


def list_agent_passport_devices(
    auth: Dict[str, str],
    *,
    limit: Optional[int] = None,
    cursor: Optional[str] = None,
    base_url: Optional[str] = None,
    session: Optional[Session] = None,
    now: Optional[Callable[[], int]] = None,
) -> Dict[str, Any]:
    """The agent's device records, newest first; follow ``next_cursor``."""
    _check_auth(auth)
    status, body = _passport_request(
        "GET",
        "/v1/passports/me/devices" + _page_query(limit, cursor),
        base_url=base_url,
        session=session,
        now=now,
        auth=auth,
    )
    if not (
        isinstance(body, dict)
        and isinstance(body.get("devices"), list)
        and "next_cursor" in body
        and _is_nullable_text(body["next_cursor"], _CURSOR_RE)
    ):
        _bad_response(status)
    devices = []
    for d in body["devices"]:
        if not isinstance(d, dict) or not isinstance(d.get("manifest"), dict):
            _bad_response(status)
        devices.append({**_parse_device_receipt(d, status), "manifest": d["manifest"]})
    return {"devices": devices, "next_cursor": body["next_cursor"]}


__all__ = [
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
    "validate_agent_passport_device_manifest",
    "verify_agent_passport_token",
]
