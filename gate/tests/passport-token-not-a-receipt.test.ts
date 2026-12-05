// A passport token is signed by a key in the issuer's JWKS but is never a receipt: the gate refuses it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import * as jose from "jose";
import { createGate, MemoryStore } from "../src/index.js";
import { createVerifier } from "../src/verify.js";
import { ISSUER, req } from "./helpers.js";

const V = JSON.parse(readFileSync(new URL("../../contract-fixtures/passport/vectors.json", import.meta.url), "utf8"));
const TOKEN: string = V.passport_token.token;

afterEach(() => {
  vi.useRealTimers();
});

describe("the fixture passport token offered as a receipt", () => {
  it("is otherwise valid at the fixture's time, so the refusals below are not about expiry or signature", async () => {
    vi.useFakeTimers({ now: V.now * 1000, toFake: ["Date"] });
    const { payload } = await jose.jwtVerify(TOKEN, jose.createLocalJWKSet(V.passport_token.jwks), {
      issuer: ISSUER,
      algorithms: ["EdDSA"],
    });
    expect(payload.sub).toBe(V.agent_id);
  });

  it.each([
    ["an arbitrary merchant audience", "mrch_test"],
    ["the token's own sub as audience", V.agent_id as string],
  ])("createVerifier refuses it for %s", async (_name, audience) => {
    vi.useFakeTimers({ now: V.now * 1000, toFake: ["Date"] });
    const verifyReceipt = createVerifier({
      issuer: ISSUER,
      audience,
      clockToleranceSec: 30,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      jwks: V.passport_token.jwks,
    });
    const r = await verifyReceipt(TOKEN);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r).toMatchObject({ kind: "invalid", reason: expect.stringContaining("aud") });
  });

  it.each(["mrch_test", V.agent_id as string])("the gate for merchant %s does not serve it", async (merchantId) => {
    vi.useFakeTimers({ now: V.now * 1000, toFake: ["Date"] });
    const gate = createGate({
      merchantId,
      resource: "/api/search",
      tier: "standard",
      issuer: ISSUER,
      jwks: V.passport_token.jwks,
      store: new MemoryStore(),
    });
    const r = await gate(req("/api/search", { "AIFP-Receipt": TOKEN }));
    expect(r.ok).toBe(false);
  });
});
