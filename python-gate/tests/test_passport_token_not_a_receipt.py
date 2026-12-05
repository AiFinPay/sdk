"""A passport token is signed by a key in the issuer's JWKS but is never a receipt: the verifier refuses it."""

import base64
import hashlib
import json
import pathlib

import pytest
from nacl.signing import SigningKey

from aifinpay_gate.verify import Verifier

V = json.loads(
    (pathlib.Path(__file__).resolve().parents[2] / "contract-fixtures" / "passport" / "vectors.json").read_text("utf-8")
)
TOKEN = V["passport_token"]["token"]
JWKS = V["passport_token"]["jwks"]
ISS = "https://api.aifinpay.io"


def b64url(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def claims():
    part = TOKEN.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def with_claims(**over):
    """The fixture token re-signed by the fixture's label-derived issuer key with claims added."""
    header, _, _ = TOKEN.split(".")
    payload = b64url(json.dumps({**claims(), **over}, separators=(",", ":"), ensure_ascii=False).encode())
    key = SigningKey(hashlib.sha256(V["issuer"]["label"].encode()).digest())
    return f"{header}.{payload}.{b64url(key.sign(f'{header}.{payload}'.encode()).signature)}"


@pytest.mark.parametrize("audience", ["mrch_test", V["agent_id"]], ids=["a merchant audience", "its own sub"])
def test_the_verifier_refuses_the_fixture_passport_token(audience):
    verdict = Verifier(ISS, audience, jwks=JWKS, now=lambda: V["now"])(TOKEN)
    assert verdict == ("invalid", 'unexpected "aud" claim value')


def test_the_refusal_is_not_about_signature_issuer_or_expiry():
    """Control: the same claims plus an ``aud`` pass, so the refusal above comes from the missing audience."""
    verdict = Verifier(ISS, "mrch_test", jwks=JWKS, now=lambda: V["now"])(with_claims(aud="mrch_test"))
    assert verdict[0] == "ok"
