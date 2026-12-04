"""AIFP-3 Agent Passport against the backend's own vectors (contract-fixtures/aifp3), pinned keys and signed requests."""

import base64
import copy
import hashlib
import json
import pathlib
import re

import pytest
from nacl.signing import SigningKey, VerifyKey

import aifinpay
import aifinpay.passport as p

DIR = pathlib.Path(__file__).resolve().parents[2] / "contract-fixtures" / "aifp3"
V = json.loads((DIR / "vectors.json").read_text(encoding="utf-8"))
PKCS8 = bytes.fromhex("302e020100300506032b657004220420")
SPKI = bytes.fromhex("302a300506032b6570032100")
NOW = V["now"]
PIN = {"key_id": V["issuer"]["key_id"], "public_key_spki_der_b64": V["issuer"]["public_key_spki_der_b64"]}


def labelled(label):
    seed = hashlib.sha256(label.encode()).digest()
    key = SigningKey(seed)
    return {
        "public_key_b64": base64.b64encode(SPKI + bytes(key.verify_key)).decode(),
        "private_key_b64": base64.b64encode(PKCS8 + seed).decode(),
    }


ISSUER = labelled(V["issuer"]["label"])
HOLDER = labelled(V["holder"]["label"])
NEXT = labelled(V["next_holder"]["label"])


def fixture():
    return copy.deepcopy(V["passport"])


def canonical(value):
    # Independent canonical form, so the module's own is under test.
    if isinstance(value, dict):
        return "{" + ",".join(f"{json.dumps(k)}:{canonical(value[k])}" for k in sorted(value)) + "}"
    if isinstance(value, list):
        return "[" + ",".join(canonical(v) for v in value) + "]"
    return json.dumps(value, ensure_ascii=False)


def sign_as(issuer, passport):
    key_id = p.passport_issuer_key_id(issuer["public_key_b64"])
    fields = {k: v for k, v in passport.items() if k not in ("issuer", "integrity_state", "protected_payload_hash")}
    fields["wallets"] = sorted(fields["wallets"], key=lambda w: (w["network"], w["address"]))
    data = canonical({**fields, "issuer_key_id": key_id}).encode()
    seed = base64.b64decode(issuer["private_key_b64"])[16:]
    return {
        **passport,
        "issuer": {
            "key_id": key_id,
            "public_key": issuer["public_key_b64"],
            "signature": base64.b64encode(SigningKey(seed).sign(data).signature).decode(),
        },
        "protected_payload_hash": hashlib.sha256(data).hexdigest(),
    }


def test_manifest_pins_the_vendored_fixture():
    manifest = json.loads((DIR / "MANIFEST.json").read_text())
    assert manifest["files"] == {"vectors.json": hashlib.sha256((DIR / "vectors.json").read_bytes()).hexdigest()}


def test_normalizes_every_address_as_the_issuer_does():
    for case in V["addresses"]:
        if "error" in case:
            with pytest.raises(p.AgentPassportError) as e:
                p.normalize_passport_wallet(case["network"], case["address"])
            assert e.value.code == case["error"], case
        else:
            network, address = p.normalize_passport_wallet(case["network"], case["address"])
            assert {"network": network, "address": address} == {
                "network": case["normalized"]["network"],
                "address": case["normalized"]["address"],
            }, case


def test_issue_messages_and_signatures_byte_for_byte():
    assert p.passport_holder_fingerprint(HOLDER["public_key_b64"]) == V["holder"]["fingerprint"]
    assert HOLDER["public_key_b64"] == V["holder"]["public_key"]
    for v in V["issue"]:
        message = p.passport_issue_message(HOLDER["public_key_b64"], v["display_name"], v["issued_at"])
        assert message == v["message"]
        assert p.sign_passport_holder_message(HOLDER["private_key_b64"], message) == v["holder_signature"]


def test_challenge_request_binding_and_action_messages():
    r = V["wallet_challenge_request"]
    network, address = p.normalize_passport_wallet(r["network"], r["address"])
    message = p.passport_wallet_challenge_request_message(r["agent_id"], network, address, r["requested_at"])
    assert message == r["message"]
    assert p.sign_passport_holder_message(HOLDER["private_key_b64"], message) == r["holder_signature"]
    b = V["wallet_binding"]
    assert (
        p.passport_wallet_binding_message(
            b["agent_id"], V["holder"]["fingerprint"], b["network"], b["chain_ref"], b["address"], b["nonce"], b["expires_at"]
        )
        == b["message"]
    )
    for a in V["actions"]:
        payload = {"action": a["action"], **a["payload"]}
        request = p.passport_action_request_message(b["agent_id"], payload, a["requested_at"])
        assert request == a["request_message"]
        assert p.sign_passport_holder_message(HOLDER["private_key_b64"], request) == a["request_holder_signature"]
        expires = int(re.search(r"expires_at=(\d+)", a["message"]).group(1))
        nonce = re.search(r"nonce=(\w+)", a["message"]).group(1)
        assert p.passport_action_message(b["agent_id"], V["holder"]["fingerprint"], payload, nonce, expires) == a["message"]


def test_served_passport_verifies_and_mixed_case_solana_orders_by_code_unit():
    passport = fixture()
    assert [w["address"][0] for w in passport["wallets"] if w["network"] == "solana"] == ["B", "a"]
    assert p.check_agent_passport(passport, [PIN], NOW) == "ok"
    passport["wallets"].reverse()
    assert p.check_agent_passport(passport, [PIN], NOW) == "ok"
    assert p.verify_agent_passport(fixture(), PIN["public_key_spki_der_b64"], NOW)


def test_refuses_tampering_and_foreign_keys():
    passport = fixture()
    assert p.check_agent_passport({**passport, "verification_level": "enhanced_verified"}, [PIN], NOW) == (
        "payload_hash_mismatch"
    )
    revoked = {**passport["wallets"][0], "status": "revoked"}
    assert p.check_agent_passport({**passport, "wallets": passport["wallets"] + [revoked]}, [PIN], NOW) == (
        "payload_hash_mismatch"
    )
    assert p.check_agent_passport({**passport, "valid_until": passport["valid_until"] + 1}, [PIN], NOW) == (
        "payload_hash_mismatch"
    )
    assert p.check_agent_passport({**passport, "schema": "aifp3.passport.vnext"}, [PIN], NOW) == "schema_unsupported"
    assert p.check_agent_passport(passport, None, NOW) == "issuer_key_not_trusted"
    attacker = labelled("attacker")
    forged = sign_as(attacker, {**passport, "username": "@attacker"})
    assert p.check_agent_passport(forged, [PIN], NOW) == "issuer_key_not_trusted"
    borrowed = {**forged, "issuer": {**forged["issuer"], "key_id": PIN["key_id"]}}
    assert p.check_agent_passport(borrowed, [PIN], NOW) == "issuer_key_not_trusted"
    mislabelled = {"key_id": PIN["key_id"], "public_key_spki_der_b64": attacker["public_key_b64"]}
    assert p.check_agent_passport(borrowed, [mislabelled], NOW) == "issuer_key_not_trusted"



def test_shipped_pins_derive_their_key_id():
    for k in p.PASSPORT_ISSUER_KEYS:
        der = base64.b64decode(k["public_key_spki_der_b64"], validate=True)
        assert base64.b64encode(der).decode() == k["public_key_spki_der_b64"]
        assert re.fullmatch(r"302a300506032b6570032100[0-9a-f]{64}", der.hex())
        assert k["key_id"] == p.passport_issuer_key_id(k["public_key_spki_der_b64"])
    assert len({k["key_id"] for k in p.PASSPORT_ISSUER_KEYS}) == len(p.PASSPORT_ISSUER_KEYS)

def test_validity_window_and_retired_keys():
    passport = fixture()
    assert p.check_agent_passport(passport, [PIN], passport["valid_until"] + 300) == "ok"
    assert p.check_agent_passport(passport, [PIN], passport["valid_until"] + 301) == "passport_expired"
    assert p.check_agent_passport(sign_as(ISSUER, {**passport, "valid_until": NOW + 86401}), [PIN], NOW) == (
        "validity_too_long"
    )
    assert p.check_agent_passport(passport, [{**PIN, "not_after": passport["valid_until"]}], NOW) == "ok"
    assert p.check_agent_passport(passport, [{**PIN, "not_after": passport["valid_until"] - 1}], NOW) == (
        "issuer_key_retired"
    )
    assert p.check_agent_passport(passport, [{**PIN, "not_after": NOW - 1}], NOW) == "issuer_key_retired"


class Resp:
    def __init__(self, body, status=200):
        self.status_code = status
        self.ok = status < 400
        self._body = body

    def json(self):
        return self._body


def holder_ok(key_b64, message, signature):
    try:
        VerifyKey(base64.b64decode(key_b64)[12:]).verify(message.encode(), base64.b64decode(signature))
        return True
    except Exception:
        return False


class StandInIssuer:
    """A local issuer that checks every signature the way the backend does."""

    def __init__(self, tamper_challenge=None, tamper_action=None):
        self.seen = []
        self.state = {**fixture(), "holder_public_key": HOLDER["public_key_b64"], "username": None, "wallets": []}
        self.pending = None
        self.tamper_challenge = tamper_challenge
        self.tamper_action = tamper_action

    def request(self, method, url, data=None, headers=None, timeout=None):
        body = json.loads(data) if data else {}
        path = re.sub(r"^https://[^/]+", "", url)
        self.seen.append((path, body, headers))
        aid = self.state["agent_id"]
        if path.startswith(("/api/agent/resolve/", "/agent/resolve/")):
            return Resp({"agent": sign_as(ISSUER, self.state)})
        if path == "/api/aifp3/passports":
            message = p.passport_issue_message(body["holder_public_key"], body["display_name"], body["issued_at"])
            if "username" in body or not holder_ok(body["holder_public_key"], message, body["holder_signature"]):
                return Resp({"error": "holder_signature_invalid"}, 400)
            self.state.update(holder_public_key=body["holder_public_key"], display_name=body["display_name"])
            return Resp({"passport": sign_as(ISSUER, self.state)}, 201)
        if path == f"/api/aifp3/passports/{aid}/wallets/challenge":
            request = p.passport_wallet_challenge_request_message(aid, body["network"], body["address"], body["requested_at"])
            if not holder_ok(self.state["holder_public_key"], request, body["holder_signature"]):
                return Resp({"error": "holder_signature_invalid"}, 400)
            c = {
                "challenge_id": "a3c_" + "1" * 24,
                "agent_id": aid,
                "network": body["network"],
                "address": body["address"],
                "chain_ref": "solana:mainnet" if body["network"] == "solana" else "eip155:137",
                "nonce": "ab" * 24,
                "expires_at": NOW + 660,
            }
            c["message"] = p.passport_wallet_binding_message(
                aid,
                p.passport_holder_fingerprint(self.state["holder_public_key"]),
                c["network"],
                c["chain_ref"],
                c["address"],
                c["nonce"],
                c["expires_at"],
            )
            self.pending = c
            return Resp({"challenge": self.tamper_challenge(dict(c)) if self.tamper_challenge else c}, 201)
        if path == f"/api/aifp3/passports/{aid}/wallets/confirm":
            c = self.pending
            if not holder_ok(self.state["holder_public_key"], c["message"], body["holder_signature"]):
                return Resp({"error": "holder_signature_invalid"}, 400)
            if body["wallet_signature"] != "wallet:" + c["message"]:
                return Resp({"error": "wallet_signature_invalid"}, 400)
            self.state["wallets"] = self.state["wallets"] + [
                {
                    "network": c["network"],
                    "chain_family": "evm",
                    "chain_ref": c["chain_ref"],
                    "address": c["address"],
                    "public_key": None,
                    "is_primary": True,
                    "status": "active",
                    "verified_at": NOW,
                }
            ]
            return Resp({"ok": True, "passport": sign_as(ISSUER, self.state)})
        if path == f"/api/aifp3/passports/{aid}/actions/challenge":
            if body["action"] == "revoke_wallet":
                payload = {"action": "revoke_wallet", "network": body["network"], "chain_ref": "eip155:137", "address": body["address"]}
            else:
                payload = {"action": "rotate_holder", "new_holder_public_key": body["new_holder_public_key"]}
            request = p.passport_action_request_message(aid, payload, body["requested_at"])
            if not holder_ok(self.state["holder_public_key"], request, body["holder_signature"]):
                return Resp({"error": "holder_signature_invalid"}, 400)
            c = {"challenge_id": "a3a_" + "2" * 24, "agent_id": aid, "nonce": "cd" * 24, "expires_at": NOW + 660}
            c["message"] = p.passport_action_message(
                aid, p.passport_holder_fingerprint(self.state["holder_public_key"]), payload, c["nonce"], c["expires_at"]
            )
            self.pending = {**c, "payload": payload}
            return Resp({"challenge": self.tamper_action(dict(c)) if self.tamper_action else c}, 201)
        if path == f"/api/aifp3/passports/{aid}/actions/confirm":
            c = self.pending
            if not holder_ok(self.state["holder_public_key"], c["message"], body["holder_signature"]):
                return Resp({"error": "holder_signature_invalid"}, 400)
            payload = c["payload"]
            if payload["action"] == "rotate_holder":
                if not holder_ok(payload["new_holder_public_key"], c["message"], body.get("new_holder_signature")):
                    return Resp({"error": "new_holder_signature_invalid"}, 400)
                self.state["holder_public_key"] = payload["new_holder_public_key"]
            else:
                self.state["wallets"] = [w for w in self.state["wallets"] if w["address"] != payload["address"]]
            return Resp({"ok": True, "passport": sign_as(ISSUER, self.state)})
        return Resp({"error": "not_found"}, 404)


BASE = "https://aifinpay.example"
EVM = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"


def opts(issuer):
    return {"session": issuer, "trusted_issuer_keys": [PIN], "now": NOW}


def wallet_signer(log):
    def sign(message):
        log.append(message)
        return {"signature": "wallet:" + message}

    return sign


def test_issue_signs_issued_at_and_never_sends_a_username():
    issuer = StandInIssuer()
    passport = p.issue_agent_passport(HOLDER, "Résearch", BASE, **opts(issuer))
    path, body, headers = issuer.seen[0]
    assert path == "/api/aifp3/passports"
    assert sorted(body) == ["display_name", "holder_public_key", "holder_signature", "issued_at"]
    assert body["display_name"] == "Résearch" and body["issued_at"] == NOW
    assert headers["user-agent"].startswith("aifinpay-agent-py/")
    assert passport["holder_public_key"] == HOLDER["public_key_b64"]


def test_resolve_refuses_another_agent_and_fails_closed_without_pins():
    issuer = StandInIssuer()
    assert p.resolve_agent_passport("AIFP-42", BASE, **opts(issuer))["agent_id"] == V["passport"]["agent_id"]
    with pytest.raises(p.AgentPassportError) as e:
        p.resolve_agent_passport("AIFP-43", BASE, **opts(issuer))
    assert e.value.code == "agent_mismatch"
    with pytest.raises(p.AgentPassportError) as e:
        p.resolve_agent_passport("AIFP-42", BASE, session=issuer, now=NOW)
    assert e.value.code == "issuer_key_not_trusted"


def test_api_host_drops_the_api_prefix():
    issuer = StandInIssuer()
    p.resolve_agent_passport("AIFP-42", "https://api.aifinpay.io", **opts(issuer))
    assert issuer.seen[0][0] == "/agent/resolve/AIFP-42"


def test_binds_a_wallet_with_the_normalized_address_and_both_signatures():
    issuer = StandInIssuer()
    signed = []
    passport = p.bind_agent_passport_wallet("AIFP-42", HOLDER, "Polygon", EVM, wallet_signer(signed), BASE, **opts(issuer))
    assert p.agent_passport_wallet(passport, "polygon")["address"] == EVM.lower()
    request = next(b for path, b, _ in issuer.seen if path.endswith("/wallets/challenge"))
    assert request["address"] == EVM.lower() and request["network"] == "polygon"
    assert len(signed) == 1 and f"address={EVM.lower()}" in signed[0]


@pytest.mark.parametrize(
    "tamper",
    [
        lambda c: {**c, "message": "AiFinPay-claim:polygon:0xabc:00"},
        lambda c: {**c, "address": "0x" + "1" * 40},
        lambda c: {**c, "agent_id": "aifp_agent_" + "9" * 32},
        lambda c: {**c, "message": re.sub(r"holder_key=\w+", "holder_key=" + "0" * 16, c["message"])},
    ],
)
def test_never_signs_a_challenge_that_is_not_the_binding_it_asked_for(tamper):
    issuer = StandInIssuer(tamper_challenge=tamper)
    signed = []
    with pytest.raises(p.AgentPassportError) as e:
        p.bind_agent_passport_wallet("AIFP-42", HOLDER, "polygon", EVM, wallet_signer(signed), BASE, **opts(issuer))
    assert e.value.code == "challenge_mismatch"
    assert signed == []
    assert not any(path.endswith("/wallets/confirm") for path, _, _ in issuer.seen)


def test_revoke_sends_a_signed_action_request_naming_its_chain_ref():
    issuer = StandInIssuer()
    p.bind_agent_passport_wallet("AIFP-42", HOLDER, "polygon", EVM, wallet_signer([]), BASE, **opts(issuer))
    passport = p.revoke_agent_passport_wallet("AIFP-42", HOLDER, "polygon", EVM, BASE, **opts(issuer))
    assert passport["wallets"] == []
    request = next(b for path, b, _ in issuer.seen if path.endswith("/actions/challenge"))
    assert sorted(request) == ["action", "address", "holder_signature", "network", "requested_at"]


def test_rotation_signs_with_both_keys_then_the_old_key_no_longer_holds():
    issuer = StandInIssuer()
    passport = p.rotate_agent_passport_holder("AIFP-42", HOLDER, NEXT, BASE, **opts(issuer))
    assert passport["holder_public_key"] == NEXT["public_key_b64"]
    confirm = next(b for path, b, _ in issuer.seen if path.endswith("/actions/confirm"))
    assert isinstance(confirm["new_holder_signature"], str)
    with pytest.raises(p.AgentPassportError) as e:
        p.rotate_agent_passport_holder("AIFP-42", HOLDER, NEXT, BASE, **opts(issuer))
    assert e.value.code == "holder_mismatch"


@pytest.mark.parametrize(
    "tamper",
    [
        lambda c: {**c, "message": re.sub(r"new_holder_public_key=.*", "new_holder_public_key=" + labelled("x")["public_key_b64"], c["message"])},
        lambda c: {**c, "message": c["message"].replace("rotate_holder", "revoke_wallet")},
        lambda c: {**c, "nonce": "ef" * 24},
        lambda c: {**c, "agent_id": "aifp_agent_" + "9" * 32},
    ],
)
def test_never_signs_an_action_that_is_not_the_one_it_asked_for(tamper):
    issuer = StandInIssuer(tamper_action=tamper)
    with pytest.raises(p.AgentPassportError) as e:
        p.rotate_agent_passport_holder("AIFP-42", HOLDER, NEXT, BASE, **opts(issuer))
    assert e.value.code == "challenge_mismatch"
    assert not any(path.endswith("/actions/confirm") for path, _, _ in issuer.seen)


def test_holder_keys_are_ed25519_der_and_stay_local():
    k = p.generate_passport_holder_keypair()
    assert base64.b64decode(k["public_key_b64"])[:12] == SPKI
    assert base64.b64decode(k["private_key_b64"])[:16] == PKCS8
    issuer = StandInIssuer()
    p.issue_agent_passport(k, None, BASE, **opts(issuer))
    assert k["private_key_b64"] not in json.dumps([b for _, b, _ in issuer.seen])


def test_exported_from_the_package():
    for name in ("resolve_agent_passport", "check_agent_passport", "issue_agent_passport", "bind_agent_passport_wallet", "AgentPassportError"):
        assert getattr(aifinpay, name) is getattr(p, name)
        assert name in aifinpay.__all__
