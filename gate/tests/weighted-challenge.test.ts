import { describe, expect, it } from "vitest";
import { buildChallenge, buildDiscoveryDocument } from "../src/index.js";

const route = { merchantId: "mrch_test", resource: "/movies/*", tier: "standard", scope: "prefix" } as const;

describe("non-preset AIFP-1 billing weights", () => {
  it.each([
    [7, 6, "0.0035"],
    [40, 1, "0.02"],
    [2000, 1, "1"],
    [2_000_000, 1, "1000"],
  ] as const)("quotes whole calls and discloses the same price for weight %i", (weight, calls, price) => {
    const challenge = buildChallenge({ ...route, weight });
    expect(challenge).toMatchObject({ unit_weight: weight, min_requests: calls, unit_price_usd: price });
    const step = challenge.how_to_pay![0];
    const body = JSON.parse(step.slice(step.indexOf("{"), step.indexOf(" — ")));
    expect(body).toMatchObject({ resource: route.resource, scope: route.scope, units: weight * calls });
    expect(body).not.toHaveProperty("requests");
    expect(body).not.toHaveProperty("tier");
    expect(step).toContain("raise units");
    expect(buildDiscoveryDocument({ merchantId: route.merchantId, resources: [{ ...route, weight }] })).toMatchObject({
      resources: [{ unit_price_usd: price, unit_weight: weight }],
    });
  });

  it("respects an explicit batch floor or a matching custom override", () => {
    expect(buildChallenge({ ...route, weight: 7, minBatchUnits: 21_001 }).min_requests).toBe(7);
    const body = buildChallenge({ ...route, weight: 7, minRequests: 11, unitPriceUsd: "0.0035" });
    expect(body.how_to_pay![0]).toContain('"units":77');
    expect(() => buildChallenge({ ...route, weight: 7, unitPriceUsd: "0.005" })).toThrow(/conflicts/);
  });

  it("rejects unsupported weights and unpayable volumes", () => {
    for (const weight of [0, 2.5, -1, 2_000_001, Number.NaN])
      expect(() => buildChallenge({ ...route, weight })).toThrow(/weight/);
    expect(() => buildChallenge({ ...route, weight: 2_000_000, minRequests: 51 })).toThrow(/billing units/);
  });
});
