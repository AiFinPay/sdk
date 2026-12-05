"""Receipts and passport tokens never cross: each verifier refuses the other kind, both signed by keys in one JWKS."""

import json
import pathlib
from types import SimpleNamespace

import pytest
from passport_fixture import JWKS, V

import aifinpay.aifp1 as a
import aifinpay.passport as p

AIFP1 = pathlib.Path(__file__).resolve().parents[2] / "contract-fixtures" / "aifp1"
FIXTURES = sorted(json.loads((AIFP1 / "MANIFEST.json").read_text())["files"])


def load(name):
    return json.loads((AIFP1 / name).read_text())


class Resp:
    def __init__(self, body):
        self.status_code, self.ok, self._body = 200, True, body

    def json(self):
        return self._body


class Server:
    """The backend of one real purchase: /v1/pay answers ``receipt``, the JWKS holds both kinds of key."""

    def __init__(self, f, receipt):
        self.f, self.receipt = f, receipt

    def get(self, url, **_kwargs):
        assert url == self.f["api_base"] + "/.well-known/jwks.json"
        return Resp({"keys": [self.f["issuer_jwk"], *JWKS["keys"]]})

    def post(self, url, **_kwargs):
        assert url == self.f["api_base"] + "/v1/pay"
        return Resp({**self.f["pay_response"], "receipt": self.receipt})


class Payer:
    """Only the address and a signature shape; /v1/pay is stubbed, so nothing checks the authorization."""

    def __init__(self, address):
        self.address = address

    def sign_message(self, _message):
        return SimpleNamespace(signature=bytes(65))


def pay(f, receipt, monkeypatch):
    monkeypatch.setattr(a.time, "time", lambda: a._iso_to_unix(f["generated_at"]) + 1)
    call = f["quote"]["settlement_call"]
    recovery = {
        "quote": f["quote"],
        "tx_ref": f["pay_response"]["tx_ref"],
        "asset": call["asset"],
        "chain": call["chain"],
        "api_base": f["api_base"],
        "issuer": f["api_base"],
    }
    return a.submit_payment(Server(f, receipt), Payer(f["payer"]), recovery, confirm_s=0)


@pytest.mark.parametrize("name", FIXTURES)
def test_the_purchase_path_accepts_its_real_receipt_with_both_kinds_of_key_in_the_jwks(name, monkeypatch):
    f = load(name)
    paid = pay(f, ".".join(f["receipt_jwt_parts"]), monkeypatch)
    assert paid["receipt_id"] == f["pay_response"]["receipt_id"]


@pytest.mark.parametrize("name", FIXTURES)
def test_the_purchase_path_refuses_the_passport_token_offered_as_the_receipt(name, monkeypatch):
    f = load(name)
    with pytest.raises(a.Aifp1PayError, match="receipt signature or purchase binding could not be verified"):
        pay(f, V["passport_token"]["token"], monkeypatch)


@pytest.mark.parametrize("name", FIXTURES)
def test_verify_paid_receipt_refuses_the_passport_token_even_with_its_sub_as_payer(name, monkeypatch):
    f = load(name)
    monkeypatch.setattr(a.time, "time", lambda: V["now"])
    paid = {**f["pay_response"], "receipt": V["passport_token"]["token"]}
    quote = {**f["quote"], "merchant_id": V["agent_id"]}
    call = f["quote"]["settlement_call"]
    with pytest.raises(a.Aifp1Error, match="invalid payment receipt"):
        a.verify_paid_receipt(
            paid,
            quote,
            call["asset"],
            paid["tx_ref"],
            V["agent_id"],
            "https://api.aifinpay.io",
            Server(f, None),
            call["chain"],
        )


@pytest.mark.parametrize("name", FIXTURES)
def test_verify_agent_passport_token_refuses_the_receipt_even_with_the_receipt_key_trusted(name):
    f = load(name)
    with pytest.raises(p.AgentPassportError) as info:
        p.verify_agent_passport_token(
            ".".join(f["receipt_jwt_parts"]),
            base_url=f["api_base"],
            jwks={"keys": [f["issuer_jwk"], *JWKS["keys"]]},
            now=lambda: a._iso_to_unix(f["generated_at"]) + 1,
        )
    assert (info.value.code, info.value.reason) == ("passport_token_invalid", "typ")
