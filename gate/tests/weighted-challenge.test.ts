import { describe, expect, it } from "vitest";
import {
  buildChallenge,
  buildDiscoveryDocument,
  createGate,
  knownAiAgent,
  MemoryStore,
  ResourceRegistry,
} from "../src/index.js";
import { req, sharedStore } from "./helpers.js";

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

describe("weighted configuration parity", () => {
  it("accepts equal decimal strings and rejects inexact, fractional or unpayable batches", () => {
    expect(buildChallenge({ ...route, weight: 7, unitPriceUsd: "0.00350" }).unit_price_usd).toBe("0.0035");
    expect(() => buildChallenge({ ...route, weight: 7, unitPriceUsd: "0.003500000000000000001" })).toThrow(/conflicts/);
    expect(() => buildChallenge({ ...route, weight: 2, minRequests: 1.5 })).toThrow(/billing units/);
    expect(() => buildChallenge({ ...route, weight: 1, minRequests: 10_000_001 })).toThrow(/billing units/);
    expect(() => buildChallenge({ ...route, weight: 7, minBatchUnits: 1.5 })).toThrow(/positive integer/);
  });

  it("rejects bad mount settings before store recovery could apply", () => {
    for (const weight of [0, -1, 3.5, 2_000_001, NaN])
      expect(() => createGate({ ...route, weight, onStoreError: "open" })).toThrow(/weight/);
    expect(() => createGate({ ...route, weight: 7, minBatchUnits: 51_000_000_000 })).toThrow(/billing units/);
  });

  it("resolves new prices on refresh and refuses invalid registry prices even with an open store policy", async () => {
    let weight = 7;
    const registry = new ResourceRegistry({
      merchant: {
        listResources: async () => [
          { route_pattern: route.resource, tier: "standard", unit_weight: weight, paywall_enabled: true },
        ],
        merchant: async () => ({}),
      } as never,
    });
    const opts = {
      merchantId: route.merchantId,
      registry,
      resources: [{ resource: route.resource }, { resource: "/unknown" }],
    };
    const gate = createGate({ ...opts, store: sharedStore(), onStoreError: "open" });
    expect(() => buildDiscoveryDocument(opts)).toThrow(/unavailable/);
    for (const [units, price] of [
      [7, "0.0035"],
      [8, "0.004"],
    ] as const) {
      weight = units;
      await registry.refresh();
      expect(buildDiscoveryDocument(opts)).toMatchObject({
        resources: [{ unit_weight: weight, unit_price_usd: price }],
      });
      expect(await gate(req("/movies/a"))).toMatchObject({
        ok: false,
        status: 402,
        body: { unit_weight: weight, unit_price_usd: price },
      });
    }
    weight = 3_000_000;
    await registry.refresh();
    expect(await gate(req("/movies/a"))).toMatchObject({ ok: false, status: 503, body: { error: "AIFP-503-PRICING" } });
    expect(() => buildDiscoveryDocument(opts)).toThrow(/weight/);
  });

  it("serves a reader on an invalid registry price and refuses an agent", async () => {
    const registry = new ResourceRegistry({
      merchant: {
        listResources: async () => [
          { route_pattern: route.resource, tier: "standard", unit_weight: 3_000_000, paywall_enabled: true },
        ],
        merchant: async () => ({}),
      } as never,
    });
    await registry.refresh();
    const gate = createGate({
      merchantId: route.merchantId,
      registry,
      store: sharedStore(),
      shouldCharge: knownAiAgent,
    });
    const reader = await gate(req("/movies/a", { "User-Agent": "Mozilla/5.0 (Macintosh) Safari/605.1.15" }));
    expect(reader).toMatchObject({ ok: true, status: 200, aifp: { mode: "exempt" } });
    expect(await gate(req("/movies/a", { "User-Agent": "Mozilla/5.0 (compatible; GPTBot/1.2)" }))).toMatchObject({
      ok: false,
      status: 503,
      body: { error: "AIFP-503-PRICING" },
    });
  });
});
