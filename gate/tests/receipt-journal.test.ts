import { describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import {
  createGate,
  MemoryStore,
  postgresReceiptJournal,
  POSTGRES_RECEIPT_JOURNAL_MIGRATION,
  refundUnits,
  type ReceiptAdmission,
  type ReceiptJournal,
  type GateOptions,
} from "../src/index.js";
import { issuer, ISSUER, MERCHANT, req } from "./helpers.js";

async function fixture(
  journal: ReceiptJournal,
  claims: Record<string, unknown> = {},
  options: Partial<GateOptions> = {}
) {
  const iss = await issuer();
  const token = await new SignJWT({
    resource: "/api/search",
    scope: "exact",
    receipt_id: "rcpt_journal",
    nonce: "nonce_journal",
    unit_quota: 2,
    metering_version: 3,
    metering_authority: "self_hosted",
    typ_aifp: "quota",
    ...claims,
  })
    .setProtectedHeader({ alg: "EdDSA", kid: "test-key" })
    .setIssuer(ISSUER)
    .setAudience(MERCHANT)
    .setSubject("0xsynthetic")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(iss.privateKey);
  const incrBy = vi.fn(async () => 1),
    decrBy = vi.fn(async () => 0);
  const gate = createGate({
    merchantId: MERCHANT,
    resource: "/api/search",
    issuer: ISSUER,
    jwks: iss.jwks,
    receiptJournal: journal,
    store: { incrBy, decrBy },
    onStoreError: "open",
    ...options,
  });
  return {
    run: () => gate(req("/api/search", { "AIFP-Receipt": token, "AIFP-Usage-Id": "caller-controlled" })),
    incrBy,
    decrBy,
    token,
  };
}

describe("authoritative journal gate admission", () => {
  it("bypasses cache counters and generates distinct private usage IDs", async () => {
    let used = 0;
    const admissions: ReceiptAdmission[] = [];
    const journal: ReceiptJournal = {
      admit: vi.fn(async (input) => {
        admissions.push(input);
        if (used + input.weight > input.quota) return { status: "exhausted" };
        used += input.weight;
        return { status: "granted", used };
      }),
      refund: vi.fn(async () => false),
    };
    const f = await fixture(journal);
    expect((await f.run()).ok).toBe(true);
    expect((await f.run()).ok).toBe(true);
    expect((await f.run()).status).toBe(402);
    expect(f.incrBy).not.toHaveBeenCalled();
    expect(f.decrBy).not.toHaveBeenCalled();
    expect(new Set(admissions.map((x) => x.usageId)).size).toBe(3);
    expect(admissions.every((x) => x.usageId !== "caller-controlled")).toBe(true);
    expect(admissions[0].signedIdentity).toMatch(/^[0-9a-f]{64}$/);
    expect(admissions[1].signedIdentity).toBe(admissions[0].signedIdentity);
    expect(admissions[0]).toMatchObject({
      receiptId: "rcpt_journal",
      merchantId: MERCHANT,
      quota: 2,
      network: "live",
      nonce: null,
      weight: 1,
    });
  });
  it("closes on an ambiguous committed debit without refund or cache fallback, even with open configured", async () => {
    let used = 0;
    const journal: ReceiptJournal = {
      admit: vi.fn(async (input) => {
        if (used >= input.quota) return { status: "exhausted" };
        used += input.weight;
        throw new Error("ack lost after commit");
      }),
      refund: vi.fn(async () => true),
    };
    const f = await fixture(journal, { unit_quota: 1 });
    expect((await f.run()).status).toBe(503);
    expect((await f.run()).status).toBe(402);
    expect(journal.refund).not.toHaveBeenCalled();
    expect(f.incrBy).not.toHaveBeenCalled();
    expect(f.decrBy).not.toHaveBeenCalled();
  });
  it("requires single-use nonce even when replayMode is off", async () => {
    const journal: ReceiptJournal = {
      admit: vi.fn(async () => ({ status: "granted", used: 1 })),
      refund: vi.fn(async () => false),
    };
    const f = await fixture(journal, { unit_quota: 1, nonce: undefined }, { replay: "off" } as Partial<GateOptions>);
    expect((await f.run()).status).toBe(403);
    expect(journal.admit).not.toHaveBeenCalled();
  });
  it("binds refunds to the actual granted context and swallows an uncertain refund without fallback", async () => {
    const journal: ReceiptJournal = {
      admit: vi.fn(async () => ({ status: "granted", used: 1 })),
      refund: vi.fn(async () => {
        throw new Error("ack lost");
      }),
    };
    const f = await fixture(journal);
    const result = await f.run();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("grant expected");
    const store = new MemoryStore();
    const decr = vi.spyOn(store, "decrBy");
    await expect(refundUnits(store, result.aifp)).resolves.toBeUndefined();
    expect(journal.refund).toHaveBeenCalledWith(
      expect.objectContaining({ usageId: result.aifp.usage_id, receiptId: "rcpt_journal" })
    );
    await refundUnits(store, { ...result.aifp });
    expect(journal.refund).toHaveBeenCalledTimes(1);
    expect(decr).not.toHaveBeenCalled();
  });
  for (const status of ["conflict", "replay", "expired"] as const) {
    it(`refuses ${status} without granting or compensating`, async () => {
      const journal: ReceiptJournal = { admit: vi.fn(async () => ({ status })), refund: vi.fn(async () => false) };
      const f = await fixture(journal);
      expect((await f.run()).status).toBe(403);
      expect(journal.refund).not.toHaveBeenCalled();
      expect(f.incrBy).not.toHaveBeenCalled();
    });
  }
});

describe("PostgreSQL journal boundary", () => {
  const input: ReceiptAdmission = {
    receiptId: "r",
    merchantId: "m",
    network: "live",
    quota: 2,
    expiresAt: 2000000000,
    clockToleranceSec: 5,
    signedIdentity: "a".repeat(64),
    nonce: null,
    weight: 1,
    usageId: "server-usage",
  };
  it("executes only parameterized admission/refund calls, never migration DDL", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ result: { status: "granted", used: 1 } }] })
      .mockResolvedValueOnce({ rows: [{ refunded: true }] });
    const journal = postgresReceiptJournal({ query });
    expect(await journal.admit(input)).toEqual({ status: "granted", used: 1 });
    expect(await journal.refund(input)).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toMatch(/^SELECT public.aifp_receipt_admit_v1\(/);
    expect(query.mock.calls[0][1]).toEqual([
      "r",
      "m",
      "live",
      2,
      2000000000,
      "a".repeat(64),
      null,
      1,
      "server-usage",
      5,
    ]);
    expect(POSTGRES_RECEIPT_JOURNAL_MIGRATION).toContain("ON DELETE RESTRICT");
  });
  it("rejects unsafe integers before any query", async () => {
    const query = vi.fn();
    await expect(
      postgresReceiptJournal({ query }).admit({ ...input, quota: Number.MAX_SAFE_INTEGER + 1 })
    ).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
  it("rejects ambiguous or malformed acknowledgements", async () => {
    for (const result of [
      undefined,
      { status: "granted", used: 0 },
      { status: "granted", used: 3 },
      { status: "unknown" },
    ]) {
      const journal = postgresReceiptJournal({ query: vi.fn(async () => ({ rows: [{ result }] })) });
      await expect(journal.admit(input)).rejects.toThrow();
    }
  });
});
