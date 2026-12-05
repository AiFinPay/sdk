"""The backend's Agent Passport contract fixture and the test keys derived from its public labels."""

import base64
import hashlib
import json
import pathlib

from nacl.signing import SigningKey

DIR = pathlib.Path(__file__).resolve().parents[2] / "contract-fixtures" / "passport"
V = json.loads((DIR / "vectors.json").read_text(encoding="utf-8"))
NOW = V["now"]
ISS = "https://api.aifinpay.io"
KID = V["issuer"]["public_jwk"]["kid"]
JWKS = V["passport_token"]["jwks"]
PKCS8 = bytes.fromhex("302e020100300506032b657004220420")
SPKI = bytes.fromhex("302a300506032b6570032100")
DROP = object()


def labelled(label):
    """The fixture's test keys come from public labels, as in the backend generator."""
    seed = hashlib.sha256(label.encode()).digest()
    key = SigningKey(seed)
    return {
        "public_key_b64": base64.b64encode(SPKI + bytes(key.verify_key)).decode(),
        "private_key_b64": base64.b64encode(PKCS8 + seed).decode(),
    }


HOLDER = labelled(V["holder"]["label"])
NEXT_HOLDER = labelled(V["next_holder"]["label"])
ISSUER = labelled(V["issuer"]["label"])


def b64url(value):
    raw = json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def fixture_claims():
    part = V["passport_token"]["token"].split(".")[1]
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def mint(header=None, claims=None, private_key_b64=None):
    """A token signed like the backend's, with any header or claim replaced (``DROP`` removes it)."""
    h = {"alg": "EdDSA", "typ": "aifp-passport+jwt", "kid": KID, **(header or {})}
    c = {**fixture_claims(), **(claims or {})}
    h = {k: v for k, v in h.items() if v is not DROP}
    c = {k: v for k, v in c.items() if v is not DROP}
    signing_input = f"{b64url(h)}.{b64url(c)}"
    seed = base64.b64decode(private_key_b64 or ISSUER["private_key_b64"])[16:]
    sig = SigningKey(seed).sign(signing_input.encode()).signature
    return f"{signing_input}.{base64.urlsafe_b64encode(sig).rstrip(b'=').decode()}"
