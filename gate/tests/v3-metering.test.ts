import { describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import {
  AifpMerchant,
  aifpGate,
  createGate,
  GateStoreError,
  MemoryStore,
  type GateStore,
  type ReceiptJournal,
} from "../src/index.js";
import { issuer, ISSUER, MERCHANT, req, sharedStore } from "./helpers.js";

async function fixture(store: GateStore, authority: string = "self_hosted") {
  const iss = await issuer();
  const token = await new SignJWT({
    resource: "/api/search",
    scope: "exact",
    receipt_id: "rcpt_v3_review",
    unit_quota: 10,
    metering_version: 3,
    metering_authority: authority,
    typ_aifp: "quota",
  })
    .setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: "test-key" })
    .setIssuer(ISSUER)
    .setAudience(MERCHANT)
    .setSubject("agt_test")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(iss.privateKey);
  const gate = createGate({
    merchantId: MERCHANT,
    resource: "/api/search",
    issuer: ISSUER,
    jwks: iss.jwks,
    store,
    onStoreError: "open",
  });
  return () => gate(req("/api/search", { "AIFP-Receipt": token }));
}

describe("v3 offline storage boundary", () => {
  for (const flags of [
    {},
    { durable: true },
    { sharedAcrossProcesses: true },
    { durable: false, sharedAcrossProcesses: true },
    { durable: true, sharedAcrossProcesses: false },
  ]) {
    it(`refuses unsafe store ${JSON.stringify(flags)} even when onStoreError is open`, async () => {
      const incrBy = vi.fn(async () => 1);
      const run = await fixture({ ...flags, incrBy });
      const result = await run();
      expect(result.ok).toBe(false);
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({ error: "AIFP-503-METER" });
      expect(incrBy).not.toHaveBeenCalled();
    });
  }
  it("refuses a process-local MemoryStore", async () => {
    const run = await fixture(new MemoryStore());
    expect((await run()).status).toBe(503);
  });
  it("meters v3 on one shared durable store when no journal is configured", async () => {
    let used = 0;
    const incrBy = vi.fn(async (_key: string, by: number) => (used += by));
    const run = await fixture({ durable: true, sharedAcrossProcesses: true, incrBy });
    for (let i = 0; i < 10; i++) expect((await run()).status).toBe(200);
    expect(incrBy).toHaveBeenCalledTimes(10);
    expect((await run()).status).toBe(402);
  });
  it("refuses an inconsistent v3 authority before touching even a shared store", async () => {
    const incrBy = vi.fn(async () => 1);
    const run = await fixture({ durable: true, sharedAcrossProcesses: true, incrBy }, "central");
    expect((await run()).status).toBe(403);
    expect(incrBy).not.toHaveBeenCalled();
  });
});

describe("a gate that cannot serve what it sells does not start", () => {
  const base = { merchantId: MERCHANT, resource: "/api/search" };
  const incrBy = async () => 1;
  const journal = {} as ReceiptJournal;

  it.each([
    ["no store", {}],
    ["MemoryStore", { store: new MemoryStore() }],
    ["a custom store that claims nothing", { store: { incrBy } }],
    ["a durable store each process keeps to itself", { store: { incrBy, durable: true } }],
    ["onStoreError: open", { onStoreError: "open" as const }],
  ])("%s", (_label, options) => {
    expect(() => createGate({ ...base, ...options })).toThrow(GateStoreError);
    expect(() => aifpGate({ ...base, ...options })).toThrow(/pay and then be refused.*redisStore.*mode: "shadow"/);
  });
  it.each([
    ["a shared durable store", { store: sharedStore() }],
    ["a receipt journal", { receiptJournal: journal }],
    ["shadow mode, which charges nobody", { mode: "shadow" as const }],
  ])("starts with %s", (_label, options) => {
    expect(() => createGate({ ...base, ...options })).not.toThrow();
  });
  it("a pinned key set may be a test issuer's, so it warns instead", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { jwks } = await issuer();
    createGate({ ...base, jwks });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("pay and then be refused"));
    warn.mockClear();
    createGate({ ...base, jwks, store: sharedStore() });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("self-hosted merchant setup preflight", () => {
  for (const authority of ["central", undefined, "unknown"]) {
    it(`does not alter resources or switch an existing ${String(authority)} merchant`, async () => {
      const calls: Array<{ method: string; url: string }> = [];
      const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url: String(url) });
        return new Response(
          JSON.stringify(
            method === "GET"
              ? { merchant_id: "mrch_setup", metering_authority: authority }
              : { resource: { id: "res_new" } }
          ),
          { status: 200 }
        );
      }) as typeof fetch;
      const merchant = new AifpMerchant({ merchantId: "mrch_setup", secret: "synthetic-secret", fetch: fetchImpl });
      await expect(merchant.ensureResources([{ route_pattern: "/api/search", type: "api" }])).rejects.toThrow(
        /self_hosted/
      );
      expect(calls).toEqual([{ method: "GET", url: "https://api.aifinpay.io/v1/merchants/mrch_setup" }]);
    });
  }
  it("preflights the self-hosted merchant before writing resources", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init?.method ?? "GET");
      return new Response(
        JSON.stringify(
          init?.method === "GET"
            ? { merchant_id: "mrch_setup", metering_authority: "self_hosted" }
            : { resource: { id: "res_new" } }
        ),
        { status: 200 }
      );
    }) as typeof fetch;
    const merchant = new AifpMerchant({ merchantId: "mrch_setup", secret: "synthetic-secret", fetch: fetchImpl });
    await merchant.ensureResources([{ route_pattern: "/api/search", type: "api" }]);
    expect(calls).toEqual(["GET", "POST"]);
  });
});
