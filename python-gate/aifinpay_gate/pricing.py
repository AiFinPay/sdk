"""Pricing constants — a port of gate/src/pricing.ts (itself transcribed from
backend/aifp/pricing.js). weight == unit price / base price for every tier;
tests/test_parity.py checks these against the Node package."""

import math
from typing import Optional

TIER_WEIGHTS = {"standard": 1, "complex": 4, "premium": 10}
UNIT_PRICE_USD = {"standard": "0.0005", "complex": "0.002", "premium": "0.005"}
BASE_UNIT_PRICE_USD = "0.0005"

_UNIT_PRICE_UNITS = {"standard": 500, "complex": 2000, "premium": 5000}
MIN_BATCH_UNITS = 20_000  # $0.02 in 6-dp minor units (server AIFP_MIN_BATCH_UNITS)


def weight_for_tier(tier: Optional[str]) -> int:
    """Billing units per call; unknown or absent → 1, as on the server."""
    return TIER_WEIGHTS.get(tier or "", 1)


def min_requests_for_tier(tier: Optional[str], min_batch_units: int = MIN_BATCH_UNITS) -> int:
    unit = _UNIT_PRICE_UNITS.get(tier or "standard", _UNIT_PRICE_UNITS["standard"])
    return math.ceil(min_batch_units / unit)


def unit_price_usd(tier: Optional[str]) -> str:
    return UNIT_PRICE_USD.get(tier or "", BASE_UNIT_PRICE_USD)


def weighted_price(weight: int) -> str:
    """Match the integer micro-USD calculation in the hosted gate."""
    if type(weight) is not int or not 1 <= weight <= 2_000_000:
        raise ValueError("weight must be 1..2000000")
    whole, fraction = divmod(weight * _UNIT_PRICE_UNITS["standard"], 1_000_000)
    return f"{whole}.{fraction:06}".rstrip("0").rstrip(".")


def valid_batch(tier: str, weight: int, requests: int) -> bool:
    return (type(requests) is int and requests >= 1 and
            (requests <= 10_000_000 if weight == weight_for_tier(tier) else requests * weight <= 100_000_000))


def weighted_minimum(weight: int, minimum: Optional[int]) -> int:
    micros = weight * _UNIT_PRICE_UNITS["standard"]
    return ((MIN_BATCH_UNITS if minimum is None else minimum) + micros - 1) // micros
