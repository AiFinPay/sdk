"""Agent Passport against the backend's own vectors (contract-fixtures/passport): replay, token refusals, challenges."""

import base64
import hashlib
import json
import re

import pytest
from nacl.signing import SigningKey, VerifyKey
from passport_fixture import (
    DIR,
    DROP,
    HOLDER,
    ISS,
    ISSUER,
    JWKS,
    NEXT_HOLDER,
    NOW,
    V,
    b64url,
    fixture_claims,
    mint,
)

import aifinpay
import aifinpay.passport as p

OFFLINE = {"jwks": JWKS, "now": lambda: NOW}
AUTH = {"agent_id": V["agent_id"], "holder_private_key": HOLDER["private_key_b64"]}


class Resp:
    def __init__(self, status, body=None, raw=None):
        self.status_code = status
        self.content = raw if raw is not None else (b"" if body is None else json.dumps(body).encode())


class Serving:
    """Answers every request with one body and records the URLs."""

    def __init__(self, body, status=200):
        self.body, self.status, self.urls = body, status, []

    def request(self, method, url, **kwargs):
        assert kwargs["allow_redirects"] is False
        self.urls.append(url)
        return Resp(self.status, self.body)


def refusal(fn, *args, **kwargs):
    with pytest.raises(p.AgentPassportError) as info:
        fn(*args, **kwargs)
    return info.value


# ── fixture replay ──────────────────────────────────────────────────────────


def test_vendored_fixture_is_the_one_its_manifest_pins():
    manifest = json.loads((DIR / "MANIFEST.json").read_text())
    assert list(manifest["files"]) == ["vectors.json"]
    assert hashlib.sha256((DIR / "vectors.json").read_bytes()).hexdigest() == manifest["files"]["vectors.json"]


def test_derives_the_fixtures_keys_from_its_labels():
    assert HOLDER["public_key_b64"] == V["holder"]["public_key"]
    assert NEXT_HOLDER["public_key_b64"] == V["next_holder"]["public_key"]
    seed = base64.b64decode(ISSUER["private_key_b64"])[16:]
    x = base64.urlsafe_b64encode(bytes(SigningKey(seed).verify_key)).rstrip(b"=").decode()
    assert x == V["issuer"]["public_jwk"]["x"]


@pytest.mark.parametrize("r", V["request_signatures"], ids=lambda r: f"{r['method']} {r['path']}")
def test_request_signature_matches_base_string_header_and_signature_bytes(r):
    out = p.agent_passport_request_signature(
        agent_id=V["agent_id"],
        holder_private_key=HOLDER["private_key_b64"],
        method=r["method"],
        path=r["path"],
        body=r["body"],
        ts=r["ts"],
        nonce=r["nonce"],
    )
    assert out["base_string"] == r["base_string"]
    assert out["header"] == r["header"]
    assert out["nonce"] == r["nonce"]
    assert out["base_string"].split("\n")[5] == r["body_sha256"]
    sig = re.search(r'sig="([^"]+)"', out["header"]).group(1)
    assert base64.b64decode(sig) == base64.b64decode(r["sig"])
    assert len(base64.b64decode(sig)) == 64


def test_rebuilds_the_three_challenge_messages_and_signs_them_as_the_backend_expects():
    issue = V["challenge_messages"]["issue"]
    message = p.agent_passport_issue_message(
        holder_public_key=issue["holder_public_key"], nonce=issue["nonce"], expires_at=issue["expires_at"]
    )
    assert message == issue["message"]
    assert p.sign_agent_passport_holder_message(HOLDER["private_key_b64"], message) == issue["holder_signature"]
    for bind in V["challenge_messages"]["bind_wallet"]:
        message = p.agent_passport_bind_wallet_message(
            agent_id=V["agent_id"],
            chain_family=bind["chain_family"],
            address=bind["address"],
            nonce=bind["nonce"],
            expires_at=bind["expires_at"],
        )
        assert message == bind["message"]
        assert p.sign_agent_passport_holder_message(HOLDER["private_key_b64"], message) == bind["holder_signature"]
    rotate = V["challenge_messages"]["rotate_key"]
    message = p.agent_passport_rotate_key_message(
        agent_id=V["agent_id"],
        old_holder_public_key=rotate["old_holder_public_key"],
        new_holder_public_key=rotate["new_holder_public_key"],
        nonce=rotate["nonce"],
        expires_at=rotate["expires_at"],
    )
    assert message == rotate["message"]
    assert p.sign_agent_passport_holder_message(HOLDER["private_key_b64"], message) == rotate["old_holder_signature"]
    new_signature = p.sign_agent_passport_holder_message(NEXT_HOLDER["private_key_b64"], message)
    assert new_signature == rotate["new_holder_signature"]


def test_the_fixture_has_sixteen_address_vectors():
    assert len(V["addresses"]) == 16


@pytest.mark.parametrize("a", V["addresses"], ids=lambda a: f"{a['chain_family']}:{a['address']}")
def test_address_normalizes_as_the_backend_does(a):
    if "error" in a:
        e = refusal(p.normalize_agent_passport_wallet, a["chain_family"], a["address"])
        assert (e.code, e.status) == (a["error"], 0)
    else:
        assert p.normalize_agent_passport_wallet(a["chain_family"], a["address"]) == a["normalized"]


@pytest.mark.parametrize("d", V["device_id_hash"], ids=lambda d: d["raw_id"])
def test_device_id_hash(d):
    assert p.agent_passport_device_id_hash(d["raw_id"]) == d["id_hash"]


def test_the_fixture_token_verifies_with_the_fixture_jwks_at_the_fixtures_now():
    claims = p.verify_agent_passport_token(V["passport_token"]["token"], **OFFLINE)
    assert claims["sub"] == V["agent_id"]
    assert claims["exp"] == V["passport_token"]["expires_at"]


def test_the_fixture_token_is_refused_601_s_later():
    e = refusal(p.verify_agent_passport_token, V["passport_token"]["token"], jwks=JWKS, now=lambda: NOW + 601)
    assert (e.code, e.reason, e.status) == ("passport_token_invalid", "expired", 0)


def test_a_token_minted_like_the_backends_verifies_so_each_refusal_is_about_one_change():
    assert p.verify_agent_passport_token(mint(), **OFFLINE)["sub"] == V["agent_id"]


def test_fetches_the_jwks_from_the_configured_issuer_when_none_is_passed():
    stub = Serving(JWKS)
    assert p.verify_agent_passport_token(V["passport_token"]["token"], session=stub, now=lambda: NOW)
    assert stub.urls == [f"{ISS}/.well-known/jwks.json"]


def test_the_issuer_is_the_configured_base_url_and_defaults_to_the_receipt_issuer():
    import aifinpay.aifp1 as aifp1

    assert p.DEFAULT_API_BASE == aifp1.DEFAULT_API_BASE == ISS
    stub = Serving(JWKS)
    e = refusal(
        p.verify_agent_passport_token,
        V["passport_token"]["token"],
        session=stub,
        now=lambda: NOW,
        base_url="https://issuer.example/",
    )
    assert stub.urls == ["https://issuer.example/.well-known/jwks.json"]
    assert e.reason == "iss"


# ── token refusals ──────────────────────────────────────────────────────────

OTHER = base64.b64encode(p._PKCS8_ED25519 + bytes(SigningKey.generate())).decode()

TOKEN_CASES = [
    ("wrong typ header", lambda: mint({"typ": "JWT"}), "typ"),
    ("missing typ header", lambda: mint({"typ": DROP}), "typ"),
    ("alg other than EdDSA", lambda: mint({"alg": "ES256"}), "alg"),
    ("alg none", lambda: mint({"alg": "none"}), "alg"),
    ("crit header", lambda: mint({"crit": ["exp"]}), "crit"),
    ("unknown kid", lambda: mint({"kid": "another-kid"}), "kid"),
    ("missing kid", lambda: mint({"kid": DROP}), "kid"),
    ("a known kid with another key", lambda: mint({}, {}, OTHER), "signature"),
    ("wrong iss", lambda: mint({}, {"iss": "https://evil.example"}), "iss"),
    ("typ_aifp missing", lambda: mint({}, {"typ_aifp": DROP}), "typ_aifp"),
    ("typ_aifp different", lambda: mint({}, {"typ_aifp": "action"}), "typ_aifp"),
    ("exp not an integer", lambda: mint({}, {"exp": "later"}), "claims"),
    ("expired", lambda: mint({}, {"iat": NOW - 600, "exp": NOW}), "expired"),
    ("iat in the future", lambda: mint({}, {"iat": NOW + 61, "exp": NOW + 600}), "iat"),
    ("lifetime over 600 s", lambda: mint({}, {"iat": NOW - 1, "exp": NOW + 600}), "lifetime"),
    ("bad sub", lambda: mint({}, {"sub": "aifp_agent_" + "1" * 32}), "sub"),
    ("uppercase sub", lambda: mint({}, {"sub": V["agent_id"].upper()}), "sub"),
    ("wallets hidden but present", lambda: mint({}, {"wallets_public": False}), "claims"),
    ("wallet_count disagreeing with wallets", lambda: mint({}, {"wallet_count": 4}), "claims"),
    (
        "tampered payload",
        lambda: ".".join(
            [
                V["passport_token"]["token"].split(".")[0],
                b64url({**fixture_claims(), "wallet_count": 9}),
                V["passport_token"]["token"].split(".")[2],
            ]
        ),
        "signature",
    ),
    ("not a JWT", lambda: "not-a-token", "malformed"),
]


@pytest.mark.parametrize("name,token,reason", TOKEN_CASES, ids=[c[0] for c in TOKEN_CASES])
def test_token_refusal(name, token, reason):
    t = token()
    e = refusal(p.verify_agent_passport_token, t, **OFFLINE)
    assert (e.code, e.reason, e.status) == ("passport_token_invalid", reason, 0)
    assert t.split(".")[-1] not in str(e)
    assert t not in repr(e.args)


def test_accepts_iat_up_to_60_s_ahead():
    assert p.verify_agent_passport_token(mint({}, {"iat": NOW + 60, "exp": NOW + 600}), **OFFLINE)


def test_an_unreadable_jwks_refuses_the_token():
    e = refusal(
        p.verify_agent_passport_token,
        V["passport_token"]["token"],
        session=Serving(None, 503),
        now=lambda: NOW,
    )
    assert e.reason == "jwks_unavailable"


# ── resolve: the view is only as good as its token ──────────────────────────


def fixture_view():
    c = fixture_claims()
    return {
        "agent_id": V["agent_id"],
        "agent_number": c["agent_number"],
        "username": c["username"],
        "display_name": c["display_name"],
        "status": c["status"],
        "verification_level": c["verification_level"],
        "wallets_public": True,
        "wallet_count": 3,
        "wallets": [{**w, "bound_at": NOW - 100 + i} for i, w in enumerate(c["wallets"])],
        "created_at": NOW - 3600,
        "passport_token": V["passport_token"]["token"],
    }


def test_resolve_returns_the_view_with_its_verified_claims():
    stub = Serving(fixture_view())
    out = p.resolve_agent_passport("@Research_Bot", session=stub, **OFFLINE)
    assert out["verified"] is True
    assert out["claims"]["sub"] == V["agent_id"]
    assert len(out["view"]["wallets"]) == 3
    assert stub.urls == [f"{ISS}/v1/passports/%40research_bot"]


def test_resolve_accepts_the_wallets_in_another_order():
    view = fixture_view()
    view["wallets"].reverse()
    assert p.resolve_agent_passport(V["agent_id"], session=Serving(view), **OFFLINE)["verified"] is True


def _set(key, value):
    def change(v):
        v[key] = value

    return change


def _wallet(i, key, value):
    def change(v):
        v["wallets"][i][key] = value

    return change


def _private(v):
    v["wallets_public"] = False
    v["wallets"] = None


VIEW_CHANGES = [
    ("agent_id", _set("agent_id", "agt_" + "0" * 32)),
    ("agent_number", _set("agent_number", "AIFP-000000043")),
    ("username", _set("username", "other_bot")),
    ("username to null", _set("username", None)),
    ("display_name", _set("display_name", "Someone Else")),
    ("display_name to null", _set("display_name", None)),
    ("status", _set("status", "suspended")),
    ("verification_level", _set("verification_level", "enhanced_verified")),
    ("wallets_public", _private),
    ("wallet_count", _set("wallet_count", 4)),
    ("a wallet address", _wallet(0, "address", "0x0000000000000000000000000000000000000001")),
    ("a wallet family", _wallet(0, "chain_family", "aptos")),
    ("a wallet dropped", lambda v: v["wallets"].pop()),
    (
        "a wallet added",
        lambda v: v["wallets"].append({"chain_family": "evm", "address": "0x" + "1" * 40, "bound_at": NOW}),
    ),
    ("a wallet duplicated", lambda v: v["wallets"].__setitem__(2, dict(v["wallets"][1]))),
]


@pytest.mark.parametrize("name,change", VIEW_CHANGES, ids=[c[0] for c in VIEW_CHANGES])
def test_view_and_token_disagree_is_passport_view_mismatch(name, change):
    view = fixture_view()
    change(view)
    e = refusal(p.resolve_agent_passport, V["agent_id"], session=Serving(view), **OFFLINE)
    assert (e.code, e.status) == ("passport_view_mismatch", 0)


def test_verify_false_returns_the_view_marked_unverified_without_reading_keys():
    view = fixture_view()
    view["display_name"] = "Unverified"
    stub = Serving(view)
    out = p.resolve_agent_passport(V["agent_id"], session=stub, now=lambda: NOW, verify=False)
    assert out["verified"] is False and out["claims"] is None
    assert len(stub.urls) == 1


def test_an_expired_token_makes_the_resolve_fail_not_an_unverified_success():
    e = refusal(
        p.resolve_agent_passport, V["agent_id"], session=Serving(fixture_view()), jwks=JWKS, now=lambda: NOW + 601
    )
    assert (e.code, e.reason) == ("passport_token_invalid", "expired")


@pytest.mark.parametrize("ident", ["aifp_agent_" + "1" * 32, "research_bot", "@a", "AIFP-", "agt_" + "A" * 32])
def test_refuses_an_identifier_before_any_request(ident):
    stub = Serving(fixture_view())
    assert refusal(p.resolve_agent_passport, ident, session=stub, **OFFLINE).code == "invalid_argument"
    assert stub.urls == []


def test_normalizes_identifiers():
    assert p.normalize_agent_passport_identifier("aifp-42") == "AIFP-42"
    assert p.normalize_agent_passport_identifier("@Weather-Bot") == "@weather-bot"
    assert p.normalize_agent_passport_identifier(V["agent_id"]) == V["agent_id"]
    assert refusal(p.normalize_agent_passport_identifier, V["agent_id"] + "0").code == "invalid_argument"


# ── challenge refusals: nothing is signed ───────────────────────────────────

NONCE = "ab" * 24
EXP = NOW + 300
EVM = "0xa2118dde507556f491e102b8ab223f61ba995fab"


class ChallengeStub:
    """Answers one challenge route and records any confirmation that followed."""

    def __init__(self, route, challenge):
        self.route, self.challenge, self.confirmed = route, challenge, []

    def request(self, method, url, **kwargs):
        path = url[len(ISS) :]
        if path == self.route and method == "POST":
            return Resp(201, self.challenge)
        self.confirmed.append(path)
        return Resp(500, {"error": "unexpected"})


@pytest.fixture
def holder_signed(monkeypatch):
    """Every message the holder key signs, request signatures included."""
    signed = []
    real = p.sign_agent_passport_holder_message

    def spy(key, message):
        signed.append(message)
        return real(key, message)

    monkeypatch.setattr(p, "sign_agent_passport_holder_message", spy)
    return signed


def challenges_signed(signed):
    return [m for m in signed if m.startswith("AiFinPay Agent Passport")]


def bind_message(**over):
    args = {"agent_id": V["agent_id"], "chain_family": "evm", "address": EVM, "nonce": NONCE, "expires_at": EXP}
    return p.agent_passport_bind_wallet_message(**{**args, **over})


def swap_lines(message, i, j):
    lines = message.split("\n")
    lines[i], lines[j] = lines[j], lines[i]
    return "\n".join(lines)


BIND_CASES = [
    ("another agent id", bind_message(agent_id="agt_" + "0" * 32), None),
    ("another address", bind_message(address="0x" + "1" * 40), None),
    ("another family", bind_message(chain_family="solana"), None),
    ("an extra line", bind_message() + "\nnote: sign me", None),
    ("a reordered line", swap_lines(bind_message(), 2, 3), None),
    ("a nonce of the wrong shape", bind_message(nonce="AB" * 24), None),
    ("a short nonce", bind_message(nonce="ab" * 8), None),
    ("expires_at in the past", bind_message(expires_at=NOW - 1), NOW - 1),
    ("expires_at too far ahead", bind_message(expires_at=NOW + 601), NOW + 601),
    ("the lines in reverse order", "\n".join(reversed(bind_message().split("\n"))), None),
    ("expires_at field disagreeing with the text", bind_message(), EXP + 1),
]


@pytest.mark.parametrize("name,message,expires_at", BIND_CASES, ids=[c[0] for c in BIND_CASES])
def test_bind_challenge_refused_and_nothing_signed(name, message, expires_at, holder_signed):
    stub = ChallengeStub(
        "/v1/passports/me/wallets/challenge",
        {
            "challenge_id": "wch_" + "1" * 24,
            "message": message,
            "required_signatures": ["holder_signature", "wallet_signature"],
            "wallet_signature_scheme": "eip191_personal_sign",
            "expires_at": expires_at if expires_at is not None else EXP,
        },
    )
    wallet_calls = []
    e = refusal(
        p.bind_agent_passport_wallet,
        AUTH,
        chain_family="evm",
        address=EVM,
        sign_wallet=lambda m: wallet_calls.append(m) or "0x" + "1" * 130,
        session=stub,
        now=lambda: NOW,
    )
    assert e.code == "challenge_message_unexpected"
    assert wallet_calls == []
    assert challenges_signed(holder_signed) == []
    assert stub.confirmed == []


def test_bind_the_expected_message_is_signed_by_both_keys(holder_signed):
    stub = ChallengeStub(
        "/v1/passports/me/wallets/challenge",
        {
            "challenge_id": "wch_" + "1" * 24,
            "message": bind_message(),
            "required_signatures": ["holder_signature", "wallet_signature"],
            "wallet_signature_scheme": "eip191_personal_sign",
            "expires_at": EXP,
        },
    )
    wallet_calls = []
    refusal(
        p.bind_agent_passport_wallet,
        AUTH,
        chain_family="evm",
        address=EVM,
        sign_wallet=lambda m: wallet_calls.append(m) or "0x" + "1" * 130,
        session=stub,
        now=lambda: NOW,
    )
    assert wallet_calls == [bind_message()]
    assert challenges_signed(holder_signed) == [bind_message()]
    assert stub.confirmed == ["/v1/passports/me/wallets"]


def issue_message(**over):
    args = {"holder_public_key": HOLDER["public_key_b64"], "nonce": NONCE, "expires_at": EXP}
    return p.agent_passport_issue_message(**{**args, **over})


ISSUE_CASES = [
    ("another holder key", issue_message(holder_public_key=NEXT_HOLDER["public_key_b64"]), None),
    ("an extra line", issue_message() + "\nagent_id: " + V["agent_id"], None),
    ("a reordered line", swap_lines(issue_message(), 2, 3), None),
    ("a nonce of the wrong shape", issue_message(nonce="zz" * 24), None),
    ("expires_at in the past", issue_message(expires_at=NOW), NOW),
    ("expires_at too far ahead", issue_message(expires_at=NOW + 601), NOW + 601),
]


@pytest.mark.parametrize("name,message,expires_at", ISSUE_CASES, ids=[c[0] for c in ISSUE_CASES])
def test_issue_challenge_refused_and_nothing_signed(name, message, expires_at, holder_signed):
    stub = ChallengeStub(
        "/v1/passports/challenge",
        {"challenge_id": "pch_" + "1" * 24, "message": message, "expires_at": expires_at or EXP},
    )
    e = refusal(p.issue_agent_passport, HOLDER, session=stub, now=lambda: NOW)
    assert e.code == "challenge_message_unexpected"
    assert holder_signed == []
    assert stub.confirmed == []


def rotate_message(**over):
    args = {
        "agent_id": V["agent_id"],
        "old_holder_public_key": HOLDER["public_key_b64"],
        "new_holder_public_key": NEXT_HOLDER["public_key_b64"],
        "nonce": NONCE,
        "expires_at": EXP,
    }
    return p.agent_passport_rotate_key_message(**{**args, **over})


STRANGER = p.generate_agent_passport_holder_keypair()
ROTATE_CASES = [
    ("another agent id", rotate_message(agent_id="agt_" + "0" * 32), None),
    ("another old holder key", rotate_message(old_holder_public_key=STRANGER["public_key_b64"]), None),
    ("another new holder key", rotate_message(new_holder_public_key=STRANGER["public_key_b64"]), None),
    (
        "keys swapped",
        rotate_message(
            old_holder_public_key=NEXT_HOLDER["public_key_b64"], new_holder_public_key=HOLDER["public_key_b64"]
        ),
        None,
    ),
    ("an extra line", rotate_message() + "\n", None),
    ("a reordered line", swap_lines(rotate_message(), 2, 3), None),
    ("a nonce of the wrong shape", rotate_message(nonce="ab" * 25), None),
    ("expires_at in the past", rotate_message(expires_at=NOW - 300), NOW - 300),
    ("expires_at too far ahead", rotate_message(expires_at=NOW + 601), NOW + 601),
]


@pytest.mark.parametrize("name,message,expires_at", ROTATE_CASES, ids=[c[0] for c in ROTATE_CASES])
def test_rotate_challenge_refused_and_nothing_signed(name, message, expires_at, holder_signed):
    stub = ChallengeStub(
        "/v1/passports/me/key/challenge",
        {"challenge_id": "kch_" + "1" * 24, "message": message, "expires_at": expires_at or EXP},
    )
    e = refusal(p.rotate_agent_passport_holder_key, AUTH, NEXT_HOLDER, session=stub, now=lambda: NOW)
    assert e.code == "challenge_message_unexpected"
    assert challenges_signed(holder_signed) == []
    assert stub.confirmed == []


# ── request signature properties ────────────────────────────────────────────

BASE = {"agent_id": V["agent_id"], "holder_private_key": HOLDER["private_key_b64"], "method": "GET", "ts": NOW}


def test_the_query_is_part_of_the_signed_path():
    nonce = "AQEBAQEBAQEBAQEBAQEBAQ"
    a = p.agent_passport_request_signature(**BASE, path="/v1/passports/me/events?limit=10", nonce=nonce)
    b = p.agent_passport_request_signature(**BASE, path="/v1/passports/me/events?limit=11", nonce=nonce)
    assert a["base_string"].split("\n")[2] == "/v1/passports/me/events?limit=10"
    assert a["header"] != b["header"]


def test_two_calls_use_different_nonces():
    a = p.agent_passport_request_signature(**BASE, path="/v1/passports/me")
    b = p.agent_passport_request_signature(**BASE, path="/v1/passports/me")
    assert a["nonce"] != b["nonce"]
    assert len(base64.urlsafe_b64decode(a["nonce"] + "==")) == 16


def test_hashes_the_body_bytes_as_given():
    body = '{"display_name":"Research Bot «Ω»"}'
    out = p.agent_passport_request_signature(**{**BASE, "method": "PATCH"}, path="/v1/passports/me", body=body)
    assert out["base_string"].split("\n")[5] == hashlib.sha256(body.encode("utf-8")).hexdigest()
    sig = base64.b64decode(re.search(r'sig="([^"]+)"', out["header"]).group(1))
    VerifyKey(base64.b64decode(HOLDER["public_key_b64"])[12:]).verify(out["base_string"].encode(), sig)


@pytest.mark.parametrize(
    "change",
    [
        {"nonce": base64.urlsafe_b64encode(bytes(15)).rstrip(b"=").decode()},
        {"path": "v1/passports/me"},
        {"agent_id": "agt_123"},
        {"ts": -1},
        {"ts": True},
    ],
)
def test_request_signature_refuses_bad_input(change):
    e = refusal(p.agent_passport_request_signature, **{**BASE, "path": "/v1/passports/me", **change})
    assert e.code == "invalid_argument"


# ── device manifests ────────────────────────────────────────────────────────

OK = {"schema": "aifp.device.v1", "device": {"platform": "linux", "arch": "x86_64"}}


def test_the_minimal_manifest_holds_non_identifying_facts_only_and_validates():
    m = p.minimal_agent_passport_device_manifest()
    assert set(m["device"]) <= {"platform", "arch"} and "platform" in m["device"]
    assert m["runtime"] == {"sdk_name": "aifinpay-agent", "sdk_version": aifinpay.__version__}
    assert p.validate_agent_passport_device_manifest(m) is m


MANIFEST_CASES = [
    (
        "a MAC address",
        {**OK, "device": {**OK["device"], "cpu_model": "nic 00:11:22:33:44:55"}},
        "raw_identifier_refused",
    ),
    ("a UUID", {**OK, "runtime": {"os": "123e4567-e89b-12d3-a456-426614174000"}}, "raw_identifier_refused"),
    (
        "a raw component id",
        {**OK, "device": {**OK["device"], "components": [{"kind": "board", "id_hash": "serial-1"}]}},
        "raw_identifier_refused",
    ),
    ("an unknown field", {**OK, "device": {**OK["device"], "serial": "x"}}, "invalid_manifest"),
    ("an unknown top-level field", {**OK, "extra": 1}, "invalid_manifest"),
    ("tee", {**OK, "device": {**OK["device"], "tee": {"kind": "sgx"}}}, "tee_not_supported"),
    ("another schema", {**OK, "schema": "aifp.device.v2"}, "invalid_manifest"),
    ("a null platform", {**OK, "device": {"platform": None}}, "invalid_manifest"),
    ("a trailing newline", {**OK, "device": {"platform": "linux\n"}}, "invalid_manifest"),
    ("too large", {**OK, "software": [{"name": "x" * 120, "version": "y" * 120}] * 128}, "manifest_too_large"),
]


@pytest.mark.parametrize("name,manifest,code", MANIFEST_CASES, ids=[c[0] for c in MANIFEST_CASES])
def test_manifest_refusal(name, manifest, code):
    assert refusal(p.validate_agent_passport_device_manifest, manifest).code == code


def test_accepts_a_hashed_component():
    component = {"kind": "board", "id_hash": p.agent_passport_device_id_hash("x")}
    m = {**OK, "device": {**OK["device"], "components": [component]}}
    assert p.validate_agent_passport_device_manifest(m) is m


def test_the_package_exports_every_public_passport_function():
    public = {n for n, v in vars(p).items() if not n.startswith("_") and callable(v) and v.__module__ == p.__name__}
    assert public <= set(aifinpay.__all__)
    assert all(getattr(aifinpay, n) is getattr(p, n) for n in public)
