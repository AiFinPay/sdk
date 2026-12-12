import { describe, expect, it } from "vitest";
import { buildChallenge } from "../src/index.js";

describe("the 402 body", () => {
  it("carries every field the hosted gateway emits, and says where the rest is", () => {
    // An agent that meets this merchant for the first time has no docs, no key
    // and no account. This object is the entire onboarding.
    //
    // The two gates are NOT byte-identical any more, and the difference is
    // deliberate. The hosted gateway also publishes accepted_chains and
    // accepted_assets, because it holds the merchant's payout record and the
    // live POL rate. A gate running on the partner's own host holds neither, so
    // it names the endpoint that does (settlement_terms_from) instead of
    // inlining a guess that the quote would then refuse.
    //
    // scope is different: it is a property of the MOUNT, not of the merchant's
    // payout state, so a self-hosted gate knows it and must say it.
    const body = buildChallenge({
      merchantId: "mrch_acme",
      resource: "/api/search",
      tier: "complex",
      weight: 4,
    });

    expect(Object.keys(body).sort()).toEqual(
      [
        "detail",
        "documentation_url",
        "instructions_url",
        "merchant_instructions_url",
        "error",
        "how_to_pay",
        "merchant_id",
        "min_requests",
        "no_minimum_fee",
        "no_wallet",
        "protocol",
        "scope",
        "resource",
        "settlement_terms_from",
        "tier",
        "unit_price_usd",
        "unit_weight",
      ].sort()
    );
    expect(body.error).toBe("AIFP-402");
    expect(body.protocol).toBe("AIFP-1");
    expect(body.unit_weight).toBe(4);
    expect(body.unit_price_usd).toBe("0.002");
    expect(body.min_requests).toBe(10);
    // The fee is per merchant: the quote states it, the 402 does not.
    expect(body).not.toHaveProperty("protocol_fee_bps");

    // Added 2026-08-27. An external QA pass on a partner integration read this
    // 402 and reported "no chain ID, no token, no merchant address, no expiry"
    // as a protocol defect. It is not — accepted_chains is derived per merchant
    // from pay_to and accepted_assets drops POL when there is no live rate, so
    // a static challenge cannot carry either without sometimes promising a
    // settlement the quote will refuse. But the 402 never said WHERE they were,
    // which made that reading a fair one. Now it does.
    expect(body.settlement_terms_from).toContain("/v1/quote");
    expect(body.settlement_terms_from).toContain("accepted_chains");
    expect(body.settlement_terms_from).toContain("expiry");
    // No per-transaction floor is the reason a $0.0005 call is a product.
    expect(body.no_minimum_fee).toBe(true);
  });

  it("spells the four steps from 402 to 200, with this merchant's own ids", () => {
    const body = buildChallenge({
      merchantId: "mrch_acme",
      resource: "/api/search",
      tier: "standard",
      weight: 1,
    });
    expect(body.how_to_pay?.[0]).toContain('"merchant_id":"mrch_acme"');
    expect(body.how_to_pay?.[0]).toContain("/v1/quote");
    expect(body.how_to_pay?.[2]).toContain("/v1/pay");
    expect(body.how_to_pay?.[3]).toContain("AIFP-Receipt");
  });

  it("names every field a first quote needs — payer, scope and volume", () => {
    // QA 2026-09-22: the quote example lacked `payer` (required for v1.4) and
    // any way to buy more than the minimum, and /v1/pay never mentioned the
    // Idempotency-Key a safe retry depends on.
    const body = buildChallenge({
      merchantId: "mrch_raters",
      resource: "/movies/*",
      scope: "prefix",
      tier: "premium",
      weight: 10,
    });
    const quote = body.how_to_pay![0]!;
    expect(quote).toContain('"resource":"/movies/*"');
    expect(quote).toContain('"scope":"prefix"');
    expect(quote).toContain('"requests":4');
    expect(quote).toContain('"payer":');
    // /v1/quote refuses a body without it (AIFP-401-QUOTE-PAYER).
    expect(quote).toContain('"quote_authorization":"<signed by the payer wallet>"}');
    expect(quote).toContain("quote_authorization is {payer, nonce, expires_at, signature}");
    expect(body.how_to_pay![1]).toContain("settlement_call exactly as returned");
    expect(body.how_to_pay![2]).toContain("Idempotency-Key");
    expect(body.how_to_pay![2]).toMatch(/never pay again/);
  });

  it("lets a merchant with overridden prices pass its own numbers through", () => {
    const body = buildChallenge({
      merchantId: "mrch_acme",
      resource: "/api/search",
      tier: "standard",
      weight: 1,
      unitPriceUsd: "0.005",
      minRequests: 20,
    });
    expect(body.unit_price_usd).toBe("0.005");
    expect(body.min_requests).toBe(20);
  });
});
