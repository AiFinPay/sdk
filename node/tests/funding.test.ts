import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { AiFinPayAgent } from "../src/index.js";

// The SDK used to prefer a number compiled into itself over admitting it did
// not know one: POL sat at $0.70 in a constant while it traded near $0.073.
// Native prices now come from an explicit env var, then the price feed, then
// "unknown" — never a constant.

const SEED = "a".repeat(64);
const POL_ENV = "AIFINPAY_MATIC_USD";
const polUsd = (agent: AiFinPayAgent) => (agent as any).tokenUsd("POL", POL_ENV);

let originalFetch: typeof globalThis.fetch;
beforeEach(() => {
  originalFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env[POL_ENV];
});

function stubPriceFeed(body: unknown, ok = true) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/api/price/native")) {
      return new Response(JSON.stringify(body), {
        status: ok ? 200 : 503,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  }) as typeof globalThis.fetch;
}

describe("the native price source", () => {
  it("takes the live feed over the value compiled into the SDK", async () => {
    stubPriceFeed({ usd: { POL: 0.073 } });
    const agent = await AiFinPayAgent.fromSeed(SEED);
    const { usd, source } = await polUsd(agent);
    expect(usd).toBe(0.073);
    expect(source).toBe("aifinpay price feed");
    // The specific number that blocked real payments.
    expect(usd).not.toBe(0.7);
  });

  it("lets an operator override the feed", async () => {
    stubPriceFeed({ usd: { POL: 0.073 } });
    process.env[POL_ENV] = "0.5";
    const agent = await AiFinPayAgent.fromSeed(SEED);
    const { usd, source } = await polUsd(agent);
    expect(usd).toBe(0.5);
    expect(source).toBe(POL_ENV);
  });

  it("admits it does not know rather than falling back to a constant", async () => {
    stubPriceFeed({ error: "price_feed_unavailable" }, false);
    const agent = await AiFinPayAgent.fromSeed(SEED);
    const { usd, source } = await polUsd(agent);
    expect(Number.isNaN(usd)).toBe(true);
    expect(source).toBe("unknown");
  });
});
