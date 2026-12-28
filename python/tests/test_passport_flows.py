"""Agent Passport flows against a stub backend that checks every request signature the way the server does."""

import base64
import hashlib
import json
import re
from urllib.parse import urlsplit

import base58
import pytest
import requests
from eth_account import Account
from eth_account.messages import encode_defunct
from nacl.exceptions import BadSignatureError
from nacl.signing import SigningKey, VerifyKey
from passport_fixture import HOLDER, ISS, NEXT_HOLDER, NOW, V

import aifinpay.passport as p
from aifinpay.client import _user_agent

AGENT = V["agent_id"]
AUTH = {"agent_id": AGENT, "holder_private_key": HOLDER["private_key_b64"]}
NONCE = "cd" * 24
EXP = NOW + 300
HEADER_RE = re.compile(
    r'agent_id="(agt_[0-9a-f]{32})", ts="(\d+)", nonce="([A-Za-z0-9_-]{22})", sig="([A-Za-z0-9+/=]+)"'
)


class Resp:
    def __init__(self, status, body=None, raw=None):
        self.status_code = status
        self.content = raw if raw is not None else (b"" if body is None else json.dumps(body).encode())


def holder_verifies(public_key_b64, message, signature_b64):
    try:
        VerifyKey(base64.b64decode(public_key_b64)[12:]).verify(message.encode(), base64.b64decode(signature_b64))
        return True
    except BadSignatureError:
        return False


class StubBackend:
    """The server side of the request signature: grammar, signature over the sent bytes, window, single-use nonce."""

    def __init__(self):
        self.holder_public_key = HOLDER["public_key_b64"]
        self.nonces = set()
        self.requests = []
        self.routes = {}

    def on(self, method, path, handler):
        self.routes[(method, path)] = handler
        return self

    def request(self, method, url, headers=None, data=None, timeout=None, allow_redirects=True):
        assert allow_redirects is False and timeout
        assert headers["User-Agent"] == _user_agent()
        parts = urlsplit(url)
        assert url.startswith(ISS + "/")
        raw = data or b""
        assert isinstance(raw, bytes)
        header = headers.get("AIFP-Passport-Signature")
        body = json.loads(raw) if raw else None
        self.requests.append({"method": method, "path": parts.path, "signed": header is not None, "body": body})
        if parts.path.startswith("/v1/passports/me"):
            full = parts.path + (f"?{parts.query}" if parts.query else "")
            if not header or not self.verify_signature(header, method, full, raw):
                return Resp(401, {"error": "passport_signature_invalid"})
        else:
            assert header is None
        handler = self.routes.get((method, parts.path))
        if handler is None:
            return Resp(404, {"error": "not_found"})
        status, answer = handler({"body": body, "raw": raw, "query": parts.query})
        return Resp(status) if status == 204 else Resp(status, answer)

    def verify_signature(self, header, method, path, raw):
        m = HEADER_RE.fullmatch(header)
        if not m or m.group(1) != AGENT or abs(int(m.group(2)) - NOW) > 300:
            return False
        base = "\n".join(
            ["aifp-passport-request-v1", method, path, m.group(2), m.group(3), hashlib.sha256(raw).hexdigest()]
        )
        if not holder_verifies(self.holder_public_key, base, m.group(4)):
            return False
        if m.group(3) in self.nonces:
            return False
        self.nonces.add(m.group(3))
        return True


def opts(stub):
    return {"session": stub, "now": lambda: NOW, "base_url": ISS}


def agent_view(**over):
    return {
        "agent_id": AGENT,
        "agent_number": "AIFP-000000042",
        "username": "research_bot",
        "display_name": "Research Bot",
        "email": "a000000042@agents.example",
        "email_delivery": "not_enabled",
        "status": "active",
        "verification_level": "self_verified",
        "holder_public_key": HOLDER["public_key_b64"],
        "wallets_public": False,
        "wallets": [
            {
                "binding_id": "wbd_" + "2" * 24,
                "chain_family": "evm",
                "address": "0xabcdef0123456789abcdef0123456789abcdef01",
                "status": "active",
                "blocked_reason": None,
                "bound_at": NOW - 10,
                "revoked_at": None,
            }
        ],
        "latest_device": None,
        "owner_linked": False,
        "created_at": NOW - 3600,
        "updated_at": NOW - 60,
        **over,
    }


def refusal(fn, *args, **kwargs):
    with pytest.raises(p.AgentPassportError) as info:
        fn(*args, **kwargs)
    return info.value


# ── issue ───────────────────────────────────────────────────────────────────


def issue_challenge(req):
    message = p.agent_passport_issue_message(
        holder_public_key=req["body"]["holder_public_key"], nonce=NONCE, expires_at=EXP
    )
    return 201, {"challenge_id": "pch_" + "a" * 24, "message": message, "expires_at": EXP}


def test_issue_signs_the_rebuilt_challenge_and_returns_the_agent_view():
    sent = {}

    def confirm(req):
        sent.update(req["body"])
        return 201, agent_view()

    stub = StubBackend().on("POST", "/v1/passports/challenge", issue_challenge).on("POST", "/v1/passports", confirm)
    view = p.issue_agent_passport(HOLDER, display_name="Research Bot", username="research_bot", **opts(stub))
    assert view["agent_id"] == AGENT
    assert set(sent) == {"challenge_id", "holder_signature", "display_name", "username"}
    message = p.agent_passport_issue_message(holder_public_key=HOLDER["public_key_b64"], nonce=NONCE, expires_at=EXP)
    assert holder_verifies(HOLDER["public_key_b64"], message, sent["holder_signature"])
    assert [r["signed"] for r in stub.requests] == [False, False]


def test_issue_replays_the_fixtures_challenge_to_its_holder_signature():
    issue = V["challenge_messages"]["issue"]
    sent = {}
    stub = (
        StubBackend()
        .on(
            "POST",
            "/v1/passports/challenge",
            lambda req: (
                201,
                {"challenge_id": "pch_" + "a" * 24, "message": issue["message"], "expires_at": issue["expires_at"]},
            ),
        )
        .on("POST", "/v1/passports", lambda req: (sent.update(req["body"]), (201, agent_view()))[1])
    )
    p.issue_agent_passport(HOLDER, **opts(stub))
    assert sent["holder_signature"] == issue["holder_signature"]


def test_issue_refuses_an_answer_naming_another_holder_key():
    stub = (
        StubBackend()
        .on("POST", "/v1/passports/challenge", issue_challenge)
        .on("POST", "/v1/passports", lambda req: (201, agent_view(holder_public_key=NEXT_HOLDER["public_key_b64"])))
    )
    e = refusal(p.issue_agent_passport, HOLDER, **opts(stub))
    assert (e.code, e.status) == ("invalid_response", 201)


def test_issue_refuses_a_keypair_whose_halves_do_not_match_before_any_request():
    stub = StubBackend()
    mixed = {"public_key_b64": NEXT_HOLDER["public_key_b64"], "private_key_b64": HOLDER["private_key_b64"]}
    assert refusal(p.issue_agent_passport, mixed, **opts(stub)).code == "invalid_argument"
    assert stub.requests == []


# ── the agent's own record ──────────────────────────────────────────────────


def test_me_addresses_and_token():
    stub = (
        StubBackend()
        .on("GET", "/v1/passports/me", lambda req: (200, agent_view()))
        .on(
            "GET",
            "/v1/passports/me/addresses",
            lambda req: (
                200,
                {
                    "agent_id": AGENT,
                    "email": "a000000042@agents.example",
                    "wallets": [{"chain_family": "evm", "address": "0xabcdef0123456789abcdef0123456789abcdef01"}],
                },
            ),
        )
        .on(
            "GET",
            "/v1/passports/me/token",
            lambda req: (
                200,
                {"passport_token": V["passport_token"]["token"], "expires_at": V["passport_token"]["expires_at"]},
            ),
        )
    )
    assert p.get_agent_passport(AUTH, **opts(stub))["wallets"][0]["chain_family"] == "evm"
    assert len(p.get_agent_passport_addresses(AUTH, **opts(stub))["wallets"]) == 1
    assert p.get_agent_passport_token(AUTH, **opts(stub)) == {
        "passport_token": V["passport_token"]["token"],
        "expires_at": V["passport_token"]["expires_at"],
    }
    assert all(r["signed"] for r in stub.requests)
    assert len(stub.nonces) == 3


def test_refuses_another_passports_record():
    stub = StubBackend().on("GET", "/v1/passports/me", lambda req: (200, agent_view(agent_id="agt_" + "9" * 32)))
    e = refusal(p.get_agent_passport, AUTH, **opts(stub))
    assert (e.code, e.status) == ("invalid_response", 200)


@pytest.mark.parametrize(
    "over",
    [
        {"wallets": [{**agent_view()["wallets"][0], "chain_family": "polygon"}]},
        {"status": "frozen"},
        {"wallets": [{**agent_view()["wallets"][0], "binding_id": "wbd_1"}]},
        {
            "latest_device": {
                "device_record_id": "dev_x",
                "manifest_hash": "0",
                "assurance": "verified",
                "reported_at": 1,
            }
        },
        {"agent_number": "AIFP-42"},
        {"created_at": True},
    ],
)
def test_refuses_a_malformed_record(over):
    stub = StubBackend().on("GET", "/v1/passports/me", lambda req: (200, agent_view(**over)))
    assert refusal(p.get_agent_passport, AUTH, **opts(stub)).code == "invalid_response"


def test_update_sends_the_bytes_it_signed_and_refuses_an_empty_patch_before_any_request():
    seen = {}

    def patch(req):
        seen["raw"] = req["raw"]
        return 200, agent_view(display_name="Research Bot «Ω»", username=None, wallets_public=True)

    stub = StubBackend().on("PATCH", "/v1/passports/me", patch)
    view = p.update_agent_passport(
        AUTH, display_name="Research Bot «Ω»", username=None, wallets_public=True, **opts(stub)
    )
    assert view["wallets_public"] is True
    assert seen["raw"].decode() == '{"display_name":"Research Bot «Ω»","username":null,"wallets_public":true}'
    assert refusal(p.update_agent_passport, AUTH, **opts(stub)).code == "invalid_argument"
    assert len(stub.requests) == 1


def test_the_signature_covers_the_bytes_sent_not_a_reserialization():
    """A body hashed from anything but the bytes on the wire fails the server's check."""
    stub = StubBackend().on("PATCH", "/v1/passports/me", lambda req: (200, agent_view(display_name="Ω")))
    p.update_agent_passport(AUTH, display_name="Ω", **opts(stub))
    assert stub.requests[-1]["body"] == {"display_name": "Ω"}


def event(n):
    return {
        "event_id": "pev_" + str(n) * 24,
        "event_type": "wallet_bound",
        "severity": "info",
        "actor": "agent",
        "chain_family": "evm",
        "address": "0xabcdef0123456789abcdef0123456789abcdef01",
        "detail": None,
        "reason": None,
        "created_at": NOW - n,
    }


def test_events_page_with_limit_and_cursor_and_the_query_is_signed():
    queries = []

    def events(req):
        queries.append(req["query"])
        if "cursor=" in req["query"]:
            return 200, {"events": [event(2)], "next_cursor": None}
        return 200, {"events": [event(1)], "next_cursor": "cGV2LmN1cnNvcg"}

    stub = StubBackend().on("GET", "/v1/passports/me/events", events)
    first = p.list_agent_passport_events(AUTH, limit=1, **opts(stub))
    second = p.list_agent_passport_events(AUTH, limit=1, cursor=first["next_cursor"], **opts(stub))
    assert second == {"events": [event(2)], "next_cursor": None}
    assert queries == ["limit=1", "limit=1&cursor=cGV2LmN1cnNvcg"]
    assert refusal(p.list_agent_passport_events, AUTH, limit=101, **opts(stub)).code == "invalid_argument"


def test_every_call_uses_a_fresh_nonce():
    stub = StubBackend().on("GET", "/v1/passports/me", lambda req: (200, agent_view()))
    for _ in range(5):
        p.get_agent_passport(AUTH, **opts(stub))
    assert len(stub.nonces) == 5


# ── bind a wallet ───────────────────────────────────────────────────────────


def ed25519_wallet():
    key = SigningKey.generate()

    def sign(m):
        return key.sign(m.encode()).signature

    def check(m, sig):
        try:
            key.verify_key.verify(m.encode(), sig)
            return True
        except BadSignatureError:
            return False

    return key, sign, check


def wallets():
    evm = Account.create()
    sol_key, sol_sign, sol_check = ed25519_wallet()
    near_key, near_sign, near_check = ed25519_wallet()
    apt_key, apt_sign, apt_check = ed25519_wallet()
    cas_key, cas_sign, cas_check = ed25519_wallet()
    return [
        {
            "family": "evm",
            "address": evm.address,
            "sign": lambda m: "0x" + bytes(evm.sign_message(encode_defunct(text=m)).signature).hex(),
            "check": lambda m, s: Account.recover_message(encode_defunct(text=m), signature=s) == evm.address,
        },
        {
            "family": "solana",
            "address": base58.b58encode(bytes(sol_key.verify_key)).decode(),
            "sign": lambda m: base58.b58encode(sol_sign(m)).decode(),
            "check": lambda m, s: sol_check(m, base58.b58decode(s)),
        },
        {
            "family": "near",
            "address": "agent-007.aifinpay.near",
            "public_key": "ed25519:" + base58.b58encode(bytes(near_key.verify_key)).decode(),
            "sign": lambda m: base58.b58encode(near_sign(m)).decode(),
            "check": lambda m, s: near_check(m, base58.b58decode(s)),
        },
        {
            "family": "aptos",
            "address": "0x1",
            "public_key": bytes(apt_key.verify_key).hex(),
            "sign": lambda m: apt_sign(m).hex(),
            "check": lambda m, s: apt_check(m, bytes.fromhex(s)),
        },
        {
            "family": "casper",
            "address": "01" + bytes(cas_key.verify_key).hex(),
            "sign": lambda m: cas_sign(m).hex(),
            "check": lambda m, s: cas_check(m, bytes.fromhex(s)),
        },
    ]


def bind_stub(family, on_bind):
    state = {}

    def challenge(req):
        state["address"] = req["body"]["address"]
        state["message"] = p.agent_passport_bind_wallet_message(
            agent_id=AGENT,
            chain_family=req["body"]["chain_family"],
            address=req["body"]["address"],
            nonce=NONCE,
            expires_at=EXP,
        )
        return 201, {
            "challenge_id": "wch_" + "b" * 24,
            "message": state["message"],
            "required_signatures": ["holder_signature", "wallet_signature"],
            "wallet_signature_scheme": "eip191_personal_sign" if family == "evm" else "ed25519_raw",
            "expires_at": EXP,
        }

    def confirm(req):
        on_bind(req["body"], state["message"], state["address"])
        return 201, {
            "binding_id": "wbd_" + "c" * 24,
            "chain_family": family,
            "address": state["address"],
            "wallet_public_key": req["body"].get("wallet_public_key"),
            "status": "active",
            "bound_at": NOW,
            "revoked_at": None,
        }

    return (
        StubBackend()
        .on("POST", "/v1/passports/me/wallets/challenge", challenge)
        .on("POST", "/v1/passports/me/wallets", confirm)
    )


@pytest.mark.parametrize("w", wallets(), ids=lambda w: w["family"])
def test_bind_both_signatures_over_the_rebuilt_message_in_the_familys_encoding(w):
    family = w["family"]
    checked = {}

    def on_bind(body, message, address):
        assert holder_verifies(HOLDER["public_key_b64"], message, body["holder_signature"])
        assert w["check"](message, body["wallet_signature"])
        assert body.get("wallet_public_key") == w.get("public_key")
        assert "wallet_signature_encoding" not in body
        checked["ok"] = True

    stub = bind_stub(family, on_bind)
    calls = []
    binding = p.bind_agent_passport_wallet(
        AUTH,
        chain_family=family,
        address=w["address"],
        sign_wallet=lambda m: calls.append(m) or w["sign"](m),
        wallet_public_key=w.get("public_key"),
        **opts(stub),
    )
    assert checked["ok"] and len(calls) == 1
    assert binding["binding_id"] == "wbd_" + "c" * 24 and binding["chain_family"] == family
    assert binding["status"] == "active"
    if family == "aptos":
        assert binding["address"] == "0x" + "0" * 63 + "1"
    if family == "evm":
        assert binding["address"] == w["address"].lower()


def test_bind_sends_a_named_encoding():
    w = wallets()[1]
    seen = {}
    stub = bind_stub("solana", lambda body, m, a: seen.update(body))
    p.bind_agent_passport_wallet(
        AUTH,
        chain_family="solana",
        address=w["address"],
        wallet_signature_encoding="base64",
        sign_wallet=lambda m: base64.b64encode(base58.b58decode(w["sign"](m))).decode(),
        **opts(stub),
    )
    assert seen["wallet_signature_encoding"] == "base64"


@pytest.mark.parametrize("index", [0, 1], ids=["evm", "solana"])
def test_bind_replays_the_fixtures_vector_to_its_holder_and_wallet_signatures(index):
    vector = V["challenge_messages"]["bind_wallet"][index]
    seed = hashlib.sha256(vector["wallet_label"].encode()).digest()
    if vector["chain_family"] == "evm":
        account = Account.from_key(seed)
        assert account.address.lower() == vector["address"]
        address = account.address

        def sign(m):
            return "0x" + bytes(account.sign_message(encode_defunct(text=m)).signature).hex()
    else:
        key = SigningKey(seed)
        address = base58.b58encode(bytes(key.verify_key)).decode()
        assert address == vector["address"]

        def sign(m):
            return base58.b58encode(key.sign(m.encode()).signature).decode()

    sent = {}
    stub = (
        StubBackend()
        .on(
            "POST",
            "/v1/passports/me/wallets/challenge",
            lambda req: (
                201,
                {
                    "challenge_id": "wch_" + "b" * 24,
                    "message": vector["message"],
                    "required_signatures": ["holder_signature", "wallet_signature"],
                    "wallet_signature_scheme": vector["wallet_signature_scheme"],
                    "expires_at": vector["expires_at"],
                },
            ),
        )
        .on(
            "POST",
            "/v1/passports/me/wallets",
            lambda req: (
                sent.update(req["body"]),
                (
                    201,
                    {
                        "binding_id": "wbd_" + "c" * 24,
                        "chain_family": vector["chain_family"],
                        "address": vector["address"],
                        "wallet_public_key": None,
                        "status": "active",
                        "bound_at": NOW,
                        "revoked_at": None,
                    },
                ),
            )[1],
        )
    )
    p.bind_agent_passport_wallet(
        AUTH, chain_family=vector["chain_family"], address=address, sign_wallet=sign, **opts(stub)
    )
    assert sent["holder_signature"] == vector["holder_signature"]
    assert sent["wallet_signature"] == vector["wallet_signature"]


@pytest.mark.parametrize(
    "kwargs",
    [
        {"chain_family": "near", "address": "agent-007.aifinpay.near"},
        {"chain_family": "aptos", "address": "0x1"},
        {"chain_family": "evm", "address": "0x" + "1" * 40, "wallet_signature_encoding": "hex"},
        {"chain_family": "polygon", "address": "0x" + "1" * 40},
    ],
    ids=["near without its key", "aptos without its key", "an encoding for evm", "an unknown family"],
)
def test_bind_refuses_before_any_request(kwargs):
    stub = StubBackend()
    calls = []
    e = refusal(
        p.bind_agent_passport_wallet, AUTH, sign_wallet=lambda m: calls.append(m) or "x", **kwargs, **opts(stub)
    )
    assert e.code in ("invalid_argument", "unsupported_chain_family")
    assert stub.requests == [] and calls == []


@pytest.mark.parametrize("family,bad", [("solana", "not-base58-0OIl"), ("casper", "zz"), ("evm", "0x1234")])
def test_bind_refuses_a_wallet_signature_in_the_wrong_encoding_without_confirming(family, bad):
    w = next(x for x in wallets() if x["family"] == family)

    def must_not_confirm(*_):
        raise AssertionError("must not confirm")

    stub = bind_stub(family, must_not_confirm)
    e = refusal(
        p.bind_agent_passport_wallet,
        AUTH,
        chain_family=family,
        address=w["address"],
        sign_wallet=lambda m: bad,
        **opts(stub),
    )
    assert e.code == "invalid_argument"
    assert [r["path"] for r in stub.requests] == ["/v1/passports/me/wallets/challenge"]


# ── revoke, rotate, by-wallet, devices ──────────────────────────────────────


def test_revoke_answers_204_for_the_signed_delete():
    stub = StubBackend().on("DELETE", "/v1/passports/me/wallets/wbd_" + "ab" * 12, lambda req: (204, None))
    assert p.revoke_agent_passport_wallet(AUTH, "wbd_" + "ab" * 12, **opts(stub)) is None
    assert refusal(p.revoke_agent_passport_wallet, AUTH, "wbd_../me", **opts(stub)).code == "invalid_argument"
    assert len(stub.requests) == 1 and stub.requests[0]["signed"]


def rotate_challenge(req):
    message = p.agent_passport_rotate_key_message(
        agent_id=AGENT,
        old_holder_public_key=HOLDER["public_key_b64"],
        new_holder_public_key=req["body"]["new_holder_public_key"],
        nonce=NONCE,
        expires_at=EXP,
    )
    return 201, {"challenge_id": "kch_" + "d" * 24, "message": message, "expires_at": EXP}


def test_rotate_both_keys_sign_the_rebuilt_message_and_the_new_key_works_after():
    sent = {}
    stub = StubBackend()

    def confirm(req):
        sent.update(req["body"])
        stub.holder_public_key = NEXT_HOLDER["public_key_b64"]
        return 200, agent_view(holder_public_key=NEXT_HOLDER["public_key_b64"])

    stub.on("POST", "/v1/passports/me/key/challenge", rotate_challenge).on("POST", "/v1/passports/me/key", confirm)
    stub.on("GET", "/v1/passports/me", lambda req: (200, agent_view(holder_public_key=NEXT_HOLDER["public_key_b64"])))
    view = p.rotate_agent_passport_holder_key(AUTH, NEXT_HOLDER, **opts(stub))
    assert view["holder_public_key"] == NEXT_HOLDER["public_key_b64"]
    message = p.agent_passport_rotate_key_message(
        agent_id=AGENT,
        old_holder_public_key=HOLDER["public_key_b64"],
        new_holder_public_key=NEXT_HOLDER["public_key_b64"],
        nonce=NONCE,
        expires_at=EXP,
    )
    assert holder_verifies(HOLDER["public_key_b64"], message, sent["old_holder_signature"])
    assert holder_verifies(NEXT_HOLDER["public_key_b64"], message, sent["new_holder_signature"])
    assert set(sent) == {"challenge_id", "old_holder_signature", "new_holder_signature"}
    e = refusal(p.get_agent_passport, AUTH, **opts(stub))
    assert (e.code, e.status) == ("passport_signature_invalid", 401)
    new_auth = {"agent_id": AGENT, "holder_private_key": NEXT_HOLDER["private_key_b64"]}
    assert p.get_agent_passport(new_auth, **opts(stub))["holder_public_key"] == NEXT_HOLDER["public_key_b64"]


def test_rotate_replays_the_fixtures_vector_to_its_two_signatures():
    rotate = V["challenge_messages"]["rotate_key"]
    sent = {}
    stub = (
        StubBackend()
        .on(
            "POST",
            "/v1/passports/me/key/challenge",
            lambda req: (
                201,
                {"challenge_id": "kch_" + "d" * 24, "message": rotate["message"], "expires_at": rotate["expires_at"]},
            ),
        )
        .on(
            "POST",
            "/v1/passports/me/key",
            lambda req: (
                sent.update(req["body"]),
                (200, agent_view(holder_public_key=NEXT_HOLDER["public_key_b64"])),
            )[1],
        )
    )
    p.rotate_agent_passport_holder_key(AUTH, NEXT_HOLDER, **opts(stub))
    assert sent["old_holder_signature"] == rotate["old_holder_signature"]
    assert sent["new_holder_signature"] == rotate["new_holder_signature"]


def test_rotate_refuses_a_view_that_kept_the_old_key():
    stub = (
        StubBackend()
        .on("POST", "/v1/passports/me/key/challenge", rotate_challenge)
        .on("POST", "/v1/passports/me/key", lambda req: (200, agent_view()))
    )
    assert refusal(p.rotate_agent_passport_holder_key, AUTH, NEXT_HOLDER, **opts(stub)).code == "invalid_response"


def test_by_wallet_normalizes_first_and_is_public():
    stub = StubBackend().on(
        "GET",
        "/v1/passports/by-wallet/evm/0xabcdef0123456789abcdef0123456789abcdef01",
        lambda req: (200, {"agent_id": AGENT, "agent_number": "AIFP-000000042", "status": "active"}),
    )
    out = p.find_agent_passport_by_wallet("evm", "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01", **opts(stub))
    assert out == {"agent_id": AGENT, "agent_number": "AIFP-000000042", "status": "active"}
    assert stub.requests[0]["signed"] is False


def test_devices_report_the_minimal_manifest_then_list():
    record = {
        "device_record_id": "dev_" + "e" * 24,
        "manifest_hash": "f" * 64,
        "assurance": "self_reported",
        "reported_at": NOW,
    }
    reported = {}

    def report(req):
        reported.update(req["body"])
        return 201, record

    def listing(req):
        assert req["query"] == "limit=5"
        return 200, {"devices": [{**record, "manifest": reported["manifest"]}], "next_cursor": None}

    stub = StubBackend().on("POST", "/v1/passports/me/devices", report).on("GET", "/v1/passports/me/devices", listing)
    manifest = p.minimal_agent_passport_device_manifest()
    assert p.report_agent_passport_device(AUTH, manifest, **opts(stub)) == record
    assert reported == {"manifest": manifest}
    assert p.list_agent_passport_devices(AUTH, limit=5, **opts(stub)) == {
        "devices": [{**record, "manifest": manifest}],
        "next_cursor": None,
    }
    bad = {**manifest, "device": {**manifest["device"], "tee": {}}}
    assert refusal(p.report_agent_passport_device, AUTH, bad, **opts(stub)).code == "tee_not_supported"
    assert len(stub.requests) == 2


# ── backend errors ──────────────────────────────────────────────────────────

CODES = [
    ("passport_not_found", 404),
    ("invalid_agent_identifier", 400),
    ("unsupported_chain_family", 400),
    ("invalid_address", 400),
    ("passport_signature_invalid", 401),
    ("passport_suspended", 403),
    ("passport_revoked", 403),
    ("passport_unavailable", 503),
    ("passport_busy", 503),
    ("passport_issuer_unavailable", 503),
    ("passport_issuer_key_untrusted", 503),
    ("passport_integrity_failed", 423),
    ("request_body_not_captured", 400),
    ("invalid_request", 400),
    ("holder_public_key_invalid", 400),
    ("too_many_open_challenges", 429),
    ("issuance_rate_limited", 429),
    ("holder_signature_invalid", 400),
    ("new_holder_signature_invalid", 400),
    ("challenge_not_found", 404),
    ("challenge_already_consumed", 409),
    ("challenge_expired", 400),
    ("challenge_invalidated", 409),
    ("challenge_attempts_exhausted", 409),
    ("holder_key_already_registered", 409),
    ("username_taken", 409),
    ("username_reserved", 400),
    ("invalid_username", 400),
    ("invalid_display_name", 400),
    ("device_report_separately", 400),
    ("invalid_limit", 400),
    ("invalid_cursor", 400),
    ("wallet_signature_invalid", 400),
    ("evm_signature_invalid", 400),
    ("solana_signature_invalid", 400),
    ("casper_secp256k1_not_supported", 400),
    ("near_key_not_authorized", 400),
    ("passport_verifier_unavailable", 503),
    ("wallet_already_bound", 409),
    ("wallet_bound_to_another_passport", 409),
    ("binding_not_found", 404),
    ("manifest_too_large", 413),
    ("invalid_manifest", 400),
    ("tee_not_supported", 400),
    ("raw_identifier_refused", 400),
    ("device_record_limit", 409),
]


@pytest.mark.parametrize("code,status", CODES)
def test_backend_error_surfaces_as_code_with_status_and_nothing_else_from_the_body(code, status):
    stub = StubBackend().on(
        "GET",
        "/v1/passports/me",
        lambda req: (
            status,
            {"error": code, "detail": "secret-detail", "passport_token": V["passport_token"]["token"]},
        ),
    )
    e = refusal(p.get_agent_passport, AUTH, **opts(stub))
    assert (e.code, e.status) == (code, status)
    text = f"{e} {e!r} {e.args} {vars(e)}"
    for secret in ("secret-detail", V["passport_token"]["token"], HOLDER["private_key_b64"], 'sig="'):
        assert secret not in text
    assert e.__cause__ is None and e.__context__ is None


class Fixed:
    def __init__(self, resp=None, exc=None):
        self.resp, self.exc = resp, exc

    def request(self, method, url, **kwargs):
        if self.exc:
            raise self.exc
        return self.resp


def test_a_non_json_error_is_invalid_response_with_its_status():
    e = refusal(p.get_agent_passport, AUTH, session=Fixed(Resp(502, raw=b"<html>bad gateway</html>")), now=lambda: NOW)
    assert (e.code, e.status) == ("invalid_response", 502)


def test_a_transport_failure_is_network_error_with_status_0():
    e = refusal(p.get_agent_passport, AUTH, session=Fixed(exc=requests.ConnectionError("down")), now=lambda: NOW)
    assert (e.code, e.status) == ("network_error", 0)
    assert e.__cause__ is None


def test_a_redirect_is_refused_not_followed():
    e = refusal(p.get_agent_passport, AUTH, session=Fixed(Resp(302, raw=b"")), now=lambda: NOW)
    assert e.code == "network_error"


def test_an_oversized_answer_is_refused():
    e = refusal(p.get_agent_passport, AUTH, session=Fixed(Resp(200, raw=b" " * (1_048_577))), now=lambda: NOW)
    assert e.code == "network_error"
