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


def test_equivalent_decimal_and_invalid_batch_shapes():
    assert build_challenge("mrch_test", "/m", "standard", 7, unit_price="0.00350")["unit_price_usd"] == "0.0035"
    for weight, opts in [(7, {"unit_price": "0.003500000000000000001"}), (2, {"min_requests": 1.5}),
                         (1, {"min_requests": 10_000_001}), (7, {"min_batch_units": 1.5}), (True, {})]:
        with pytest.raises(ValueError):
            build_challenge("mrch_test", "/m", "standard", weight, **opts)


def test_mount_and_route_weights_in_discovery():
    from aifinpay_gate import Gate, Route

    for opts in [{"resource": "/m", "weight": 7}, {"routes": [Route("/m", weight=7)]}]:
        resources = Gate("mrch_test", **opts).discovery_resources()
        entry = build_discovery_document("mrch_test", resources)["resources"][0]
        assert (entry["unit_price_usd"], entry["unit_weight"]) == ("0.0035", 7)
    unweighted = build_discovery_document("mrch_test", [{"resource": "/m", "weight": None}])["resources"][0]
    assert unweighted["unit_price_usd"] == "0.0005" and "unit_weight" not in unweighted
    for weight in (True, 0, 2_000_001, 1.5):
        with pytest.raises(ValueError, match="weight"):
            Route("/m", weight=weight)
    with pytest.raises(ValueError, match="billing units"):
        Gate("mrch_test", weight=7, min_batch_units=51_000_000_000, on_store_error="open")
