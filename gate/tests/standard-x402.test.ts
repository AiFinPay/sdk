import { describe, expect, it, vi } from "vitest";
import {
  createGate,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  MemoryStore,
  refundUnits,
  type GateEvent,
  type StandardX402Options,
} from "../src/index.js";
import { ISSUER, MERCHANT, issuer, req } from "./helpers.js";

// Synthetic values: no real wallet, token or facilitator.
const PAY_TO = "0x00000000000000000000000000000000000000A1";
const TOKEN = "0x00000000000000000000000000000000000000B2";
const PAYER = "0x00000000000000000000000000000000000000C3";
const TX = "0x" + "ab".repeat(32);
const ASSET = { network: "eip155:84532", asset: TOKEN, name: "Test USD", version: "2" };

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
const unb64 = (s: string) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

interface Call {
  step: string;
  body: any;
  headers: Record<string, string>;
}

function facilitator(answers: { verify?: unknown; settle?: unknown; down?: boolean; status?: number } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const step = String(url).split("/").pop()!;
    calls.push({ step, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    if (answers.down) throw new Error("connect ECONNREFUSED");
    const body =
      step === "verify"
        ? (answers.verify ?? { isValid: true, payer: PAYER })
        : (answers.settle ?? { success: true, transaction: TX, network: ASSET.network, payer: PAYER });
    return new Response(JSON.stringify(body), {
      status: answers.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function gateWith(x402: Partial<StandardX402Options> | null, overrides: Record<string, unknown> = {}) {
  const iss = await issuer();
  const events: GateEvent[] = [];
  const gate = createGate({
    merchantId: MERCHANT,
    resource: "/api/search",
    tier: "standard",
    issuer: ISSUER,
    jwks: iss.jwks,
    store: new MemoryStore(),
    onEvent: (e) => events.push(e),
    ...(x402
      ? {
          standardX402: {
            payTo: PAY_TO,
            asset: ASSET,
            facilitatorUrl: "https://facilitator.example",
            origin: "https://site.example",
            ...x402,
          },
        }
      : {}),
    ...overrides,
  });
  return { gate, iss, events };
}

/** What a stock x402 v2 client sends back: the offer it accepted and its signed payload. */
async function signedFor(gate: Awaited<ReturnType<typeof gateWith>>["gate"], change: Record<string, unknown> = {}) {
  const r = await gate(req("/api/search"));
  if (r.ok) throw new Error("expected a 402");
  const offer = unb64(r.headers[HEADER_PAYMENT_REQUIRED]!);
  return b64({
    x402Version: 2,
    resource: offer.resource,
    accepted: { ...offer.accepts[0], ...change },
    payload: { signature: "0xsigned", authorization: { from: PAYER, to: PAY_TO, value: offer.accepts[0].amount } },
  });
}

describe("standard x402 buyers", () => {
  it("is off unless configured: the 402 carries no x402 header and a signed payment buys nothing", async () => {
    const { gate } = await gateWith(null);
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: b64({ x402Version: 2 }) }));
    expect(r.status).toBe(402);
    expect(r.headers[HEADER_PAYMENT_REQUIRED]).toBeUndefined();
  });

  it("adds an x402 v2 offer for one call to the 402 and leaves the AIFP-1 body as it was", async () => {
    const plain = await (await gateWith(null)).gate(req("/api/search"));
    for (const [tier, amount] of [
      ["standard", "500"],
      ["complex", "2000"],
      ["premium", "5000"],
    ] as const) {
      const { gate } = await gateWith({}, { tier });
      const r = await gate(req("/api/search"));
      if (r.ok) throw new Error("expected a 402");
      expect(unb64(r.headers[HEADER_PAYMENT_REQUIRED]!)).toEqual({
        x402Version: 2,
        error: "Payment required",
        resource: { url: "https://site.example/api/search" },
        accepts: [
          {
            scheme: "exact",
            network: ASSET.network,
            asset: TOKEN,
            amount,
            payTo: PAY_TO,
            maxTimeoutSeconds: 60,
            extra: { name: "Test USD", version: "2" },
          },
        ],
      });
      if (tier === "standard") expect(r.body).toEqual((plain as typeof r).body);
    }
  });

  it("prices a custom weight at weight × the base rate", async () => {
    const { gate } = await gateWith({}, { weight: 7 });
    const r = await gate(req("/api/search"));
    expect(unb64(r.headers[HEADER_PAYMENT_REQUIRED]!).accepts[0].amount).toBe("3500");
  });

  it("states the network cost and adds it to the amount, and settles only that amount", async () => {
    const { calls, fetchImpl } = facilitator();
    const { gate } = await gateWith({ gasAmount: "2000", fetch: fetchImpl });
    const r = await gate(req("/api/search"));
    if (r.ok) throw new Error("expected a 402");
    const [offer] = unb64(r.headers[HEADER_PAYMENT_REQUIRED]!).accepts;
    const { gate: plain } = await gateWith({});
    const p = await plain(req("/api/search"));
    if (p.ok) throw new Error("expected a 402");
    const [without] = unb64(p.headers[HEADER_PAYMENT_REQUIRED]!).accepts;
    expect(Number(offer.amount)).toBe(Number(without.amount) + 2000);
    expect(offer.extra.gasAmount).toBe("2000");
    expect(without.extra).toEqual({ name: ASSET.name, version: ASSET.version });

    const short = await gate(
      req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: await signedFor(gate, { amount: without.amount }) })
    );
    expect(short.ok).toBe(false);
    expect(calls).toHaveLength(0);
    const paid = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: await signedFor(gate) }));
    expect(paid.ok).toBe(true);
    expect(calls.map((c) => c.body.paymentRequirements.amount)).toEqual([offer.amount, offer.amount]);
  });

  it("refuses a network cost that is not a small whole number of base units", async () => {
    for (const gasAmount of ["", "-1", "0.002", "1000001", "02", 2000 as unknown as string])
      await expect(gateWith({ gasAmount })).rejects.toThrow(/gasAmount/);
  });

  it("verifies, settles, then serves; the facilitator sees this resource's own requirements", async () => {
    const f = facilitator();
    const { gate, events } = await gateWith({
      fetch: f.fetchImpl,
      facilitatorHeaders: () => ({ Authorization: "Bearer synthetic" }),
    });
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: await signedFor(gate) }));
    if (!r.ok) throw new Error(`expected a 200, got ${r.status}: ${r.body.detail}`);
    expect(f.calls.map((c) => c.step)).toEqual(["verify", "settle"]);
    for (const call of f.calls) {
      expect(call.headers.Authorization).toBe("Bearer synthetic");
      expect(call.body.x402Version).toBe(2);
      expect(call.body.paymentRequirements).toMatchObject({ amount: "500", payTo: PAY_TO, asset: TOKEN });
      expect(call.body.paymentPayload.payload.signature).toBe("0xsigned");
    }
    expect(unb64(r.headers[HEADER_PAYMENT_RESPONSE]!)).toEqual({
      success: true,
      transaction: TX,
      network: ASSET.network,
      payer: PAYER,
    });
    expect(r.aifp).toEqual({
      agent: PAYER,
      receipt_id: `x402:${TX}`,
      resource: "/api/search",
      weight: 1,
      unit_quota: 1,
      used: 1,
      remaining: 0,
      mode: "paid",
    });
    const serve = events.filter((e) => e.kind === "serve");
    expect(serve).toHaveLength(1);
    expect(serve[0]).toMatchObject({ receipt_id: `x402:${TX}`, detail: "x402", weight: 1 });
    expect(serve[0]!.remaining).toBeUndefined();
  });

  it.each([
    ["a lower amount", { amount: "1" }],
    ["another recipient", { payTo: PAYER }],
    ["another token", { asset: PAYER }],
    ["another network", { network: "eip155:1" }],
    ["another scheme", { scheme: "upto" }],
  ])("refuses a payment signed for %s without asking the facilitator", async (_name, change) => {
    const f = facilitator();
    const { gate } = await gateWith({ fetch: f.fetchImpl });
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: await signedFor(gate, change) }));
    if (r.ok) throw new Error("expected a 402");
    expect(r.status).toBe(402);
    expect(r.body.detail).toBe("x402 payment does not match this resource's price");
    expect(r.headers[HEADER_PAYMENT_REQUIRED]).toBeDefined();
    expect(f.calls).toHaveLength(0);
  });

  it.each([
    ["not base64 JSON", "%%%"],
    ["version 1", b64({ x402Version: 1 })],
    ["oversized", "A".repeat(20_000)],
  ])("refuses a header that is %s", async (_name, header) => {
    const f = facilitator();
    const { gate } = await gateWith({ fetch: f.fetchImpl });
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: header }));
    expect(r.status).toBe(402);
    expect(f.calls).toHaveLength(0);
  });

  it("does not settle a payment the facilitator calls invalid", async () => {
    const f = facilitator({ verify: { isValid: false, invalidReason: "insufficient_funds" } });
    const { gate, events } = await gateWith({ fetch: f.fetchImpl });
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: await signedFor(gate) }));
    if (r.ok) throw new Error("expected a 402");
    expect(r.body.detail).toBe("x402 payment refused: insufficient_funds");
    expect(f.calls.map((c) => c.step)).toEqual(["verify"]);
    expect(events.some((e) => e.kind === "serve")).toBe(false);
  });

  it.each([
    ["settlement fails", { settle: { success: false, errorReason: "nonce_used", transaction: "", network: "x" } }],
    ["settlement names no transaction", { settle: { success: true, transaction: "" } }],
    ["the facilitator is down", { down: true }],
    ["the facilitator answers 500 with a success body", { status: 500 }],
    ["settlement names another network", { settle: { success: true, transaction: TX, network: "eip155:1" } }],
    [
      "settlement names another amount",
      { settle: { success: true, transaction: TX, network: ASSET.network, amount: "1" } },
    ],
  ])("serves nothing when %s", async (_name, answers) => {
    const f = facilitator(answers);
    const { gate, events } = await gateWith({ fetch: f.fetchImpl });
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: await signedFor(gate) }));
    expect(r.ok).toBe(false);
    expect(r.status).toBe(402);
    expect(events.some((e) => e.kind === "serve")).toBe(false);
  });

  it("shadow mode settles nothing", async () => {
    const enforce = await gateWith({});
    const signed = await signedFor(enforce.gate);
    const f = facilitator();
    const { gate } = await gateWith({ fetch: f.fetchImpl }, { mode: "shadow" });
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: signed }));
    if (!r.ok) throw new Error("shadow serves");
    expect(r.aifp.mode).toBe("shadow");
    expect(f.calls).toHaveLength(0);
  });

  it("serves one call per settled transaction, even if the facilitator settles it again", async () => {
    const f = facilitator();
    const { gate } = await gateWith({ fetch: f.fetchImpl });
    const signed = await signedFor(gate);
    const results = await Promise.all(
      [1, 2, 3].map(() => gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: signed })))
    );
    const later = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: signed }));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(later.status).toBe(402);
    if (later.ok) throw new Error("expected a 402");
    expect(later.body.detail).toBe("x402 payment was already used");
  });

  it("the merchant's allow veto runs before anything is settled", async () => {
    const f = facilitator();
    const { gate } = await gateWith({ fetch: f.fetchImpl }, { allow: () => false });
    const open = await gateWith({});
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: await signedFor(open.gate) }));
    expect(r.status).toBe(403);
    expect(f.calls).toHaveLength(0);
  });

  it("refundUnits leaves an x402 call alone", async () => {
    const f = facilitator();
    const store = new MemoryStore();
    const decrBy = vi.spyOn(store, "decrBy");
    const { gate } = await gateWith({ fetch: f.fetchImpl }, { store });
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: await signedFor(gate) }));
    if (!r.ok) throw new Error("expected a 200");
    await refundUnits(store, r.aifp);
    expect(decrBy).not.toHaveBeenCalled();
  });

  it("a blocked operator cannot pay its way in", async () => {
    const f = facilitator();
    const open = await gateWith({});
    const signed = await signedFor(open.gate);
    const { gate } = await gateWith(
      { fetch: f.fetchImpl },
      { operatorPolicy: { operator_rules: [], operator_default: "block" } }
    );
    const r = await gate(req("/api/search", { [HEADER_PAYMENT_SIGNATURE]: signed }));
    expect(r.status).toBe(403);
    expect(f.calls).toHaveLength(0);
  });

  it("an AIFP-1 receipt is still what it was, and wins over an x402 header", async () => {
    const f = facilitator();
    const { gate, iss } = await gateWith({ fetch: f.fetchImpl });
    const receipt = await iss.sign({ aud: MERCHANT, resource: "/api/search", unit_quota: 5 });
    const r = await gate(
      req("/api/search", { "AIFP-Receipt": receipt, [HEADER_PAYMENT_SIGNATURE]: await signedFor(gate) })
    );
    if (!r.ok) throw new Error(`expected a 200: ${r.body.detail}`);
    expect(r.aifp.remaining).toBe(4);
    expect(f.calls).toHaveLength(0);
  });

  it.each([
    ["payTo", { payTo: "0x0000000000000000000000000000000000000000" }],
    ["payTo", { payTo: "not-an-address" }],
    ["asset.network", { asset: { ...ASSET, network: "base" } }],
    ["asset.asset", { asset: { ...ASSET, asset: "USDC" } }],
    ["facilitatorUrl", { facilitatorUrl: "facilitator.example" }],
    ["origin", { origin: "https://site.example/shop" }],
    ["maxTimeoutSeconds", { maxTimeoutSeconds: 1 }],
  ])("refuses to start with a bad %s", async (field, change) => {
    await expect(gateWith(change as Partial<StandardX402Options>)).rejects.toThrow(`standardX402.${field}`);
  });
});
