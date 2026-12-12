import json

import pytest

from aifinpay_gate import build_challenge, build_discovery_document


@pytest.mark.parametrize("weight,calls,price", [
    (7, 6, "0.0035"), (40, 1, "0.02"), (2000, 1, "1"), (2_000_000, 1, "1000")
])
def test_custom_weight_matches_discovery_and_quotes_whole_calls(weight, calls, price):
    route = {"resource": "/movies/*", "tier": "standard", "scope": "prefix", "weight": weight}
    challenge = build_challenge("mrch_test", **route)
    entry = build_discovery_document("mrch_test", [route])["resources"][0]
    assert entry["unit_price_usd"] == challenge["unit_price_usd"] == price
    assert entry["unit_weight"] == challenge["unit_weight"] == weight
    assert challenge["min_requests"] == calls
    step = challenge["how_to_pay"][0]
    body = json.loads(step[step.index("{"):step.index(" — ")])
    assert body["units"] == weight * calls and body["scope"] == "prefix"
    assert "tier" not in body and "requests" not in body and "raise units" in step


def test_custom_weight_overrides():
    assert build_challenge("mrch_test", "/m", "standard", 7, min_batch_units=21_001)["min_requests"] == 7
    body = build_challenge("mrch_test", "/m", "standard", 7, min_requests=11, unit_price="0.0035")
    assert '"units":77' in body["how_to_pay"][0]
    with pytest.raises(ValueError, match="conflicts"):
        build_challenge("mrch_test", "/m", "standard", 7, unit_price="0.005")


def test_unsupported_weights_and_unpayable_volumes():
    for weight in [0, 2.5, -1, 2_000_001, float("nan")]:
        with pytest.raises(ValueError, match="weight"):
            build_challenge("mrch_test", "/m", "standard", weight)
    with pytest.raises(ValueError, match="billing units"):
        build_challenge("mrch_test", "/m", "standard", 2_000_000, min_requests=51)
