"""The 402 body, key for key what @aifinpay/gate and the hosted gateway emit.

It is the only documentation an agent gets before any relationship exists, so
it carries the whole purchase path. tests/test_parity.py compares it with the
Node package's output, byte for byte."""

import json
import re
from decimal import Decimal
from typing import Any, Dict, Optional

from .about import page_about
from .pricing import (
    min_requests_for_tier, valid_batch, unit_price_usd, weight_for_tier, weighted_minimum, weighted_price,
)

DEFAULT_API_BASE = "https://api.aifinpay.io"
DEFAULT_DETAIL = "Payment Required — prepay a batch of requests and retry with the AIFP-Receipt header"


def build_challenge(
    merchant_id: str,
    resource: str,
    tier: str,
    weight: int,
    detail: Optional[str] = None,
    scope: Optional[str] = None,
    unit_price: Optional[str] = None,
    min_requests: Optional[int] = None,
    api_base: Optional[str] = None,
    min_batch_units: Optional[int] = None,
    about: Any = None,
) -> Dict[str, Any]:
    # Absolute on purpose: this gate runs on the merchant's host, so a relative
    # "/v1/quote" would send the agent to the merchant's own server.
    api = (api_base or DEFAULT_API_BASE).rstrip("/")
    scope = scope or "exact"
    if min_requests is None and min_batch_units is not None and (
            type(min_batch_units) is not int or not 1 <= min_batch_units <= 2**53 - 1):
        raise ValueError("min_batch_units must be a positive integer")
    if type(weight) is not int:
        raise ValueError("weight must be an integer")
    weighted = weight != weight_for_tier(tier)
    price = weighted_price(weight) if weighted else unit_price or unit_price_usd(tier)
    if weighted and unit_price is not None and (
            not isinstance(unit_price, str) or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", unit_price)
            or Decimal(unit_price) != Decimal(price)):
        raise ValueError("custom weight conflicts with unit_price")
    if min_requests is not None:
        requests_ = min_requests
    elif weighted:
        requests_ = weighted_minimum(weight, min_batch_units)
    elif min_batch_units is not None:
        requests_ = min_requests_for_tier(tier, min_batch_units)
    else:
        requests_ = min_requests_for_tier(tier)
    described = page_about(about) if about is not None else None
    if not valid_batch(tier, weight, requests_):
        raise ValueError("weighted batch outside supported billing units")
    size = "units" if weighted else "requests"
    batch = ({"resource": resource, "scope": scope, "units": requests_ * weight} if weighted else
             {"resource": resource, "tier": tier, "scope": scope, "requests": requests_})
    example = json.dumps({
        "merchant_id": merchant_id, **batch, "payer": "<your wallet address>",
        "quote_authorization": "<signed by the payer wallet>",
    }, ensure_ascii=False, separators=(",", ":"))
    body = {
        "error": "AIFP-402",
        "detail": detail or DEFAULT_DETAIL,
        "protocol": "AIFP-1",
        "documentation_url": "https://github.com/AiFinPay/sdk/blob/main/AGENT-FLOW.md",
        "instructions_url": "https://raw.githubusercontent.com/AiFinPay/skill/main/agent/skills/aifinpay/SKILL.md",
        "merchant_instructions_url":
            "https://raw.githubusercontent.com/AiFinPay/skill/main/agent/skills/aifinpay-merchant/SKILL.md",
        "merchant_id": merchant_id,
        "resource": resource,
        **({"about": described} if described else {}),
        "tier": tier,
        "unit_weight": weight,
        "unit_price_usd": price,
        "min_requests": requests_,
        "scope": scope,
        "no_minimum_fee": True,
        "settlement_terms_from":
            f"POST {api}/v1/quote — returns accepted_chains, accepted_assets, amount, order_id and expiry",
        "how_to_pay": [
            f"POST {api}/v1/quote {example} — payer and quote_authorization are required: quote_authorization is {{payer, nonce, expires_at, signature}}, the payer wallet's signature of the statement documented for POST /v1/quote in {api}/openapi.json; raise {size} to buy more than the minimum batch; check amount, scope, expiry and payer before paying",
            "settle the quoted batch on-chain from your own wallet by sending the quote's settlement_call exactly as returned; a quote without settlement_call is not payable",
            f"POST {api}/v1/pay {{quote_id, chain, asset, tx_ref, payment_authorization}} + Idempotency-Key header "
            "-> quota receipt (wallet-signature-v1). Keep the quote until you hold the receipt; on a timeout retry "
            "with the same key and tx_ref — never pay again",
            "retry this request with headers: AIFP-Receipt: <receipt JWT> and AIFP-Agent-Id: <the address that paid>",
        ],
        "no_wallet": "npx @aifinpay/mcp init — creates or selects a local wallet; read instructions_url for supported "
                     "clients and payment availability. Wallet setup alone does not enable settlement.",
    }
    return body
