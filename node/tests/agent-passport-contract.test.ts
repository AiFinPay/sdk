import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAgentPassport,
  issueAgentPassport,
  requestAgentPassportWalletBinding,
  confirmAgentPassportWalletBinding,
  resolveAgentPassport,
  verifyAgentPassportIssuerSignature,
} from "../src/agent/passport.js";

const data = (name: string) => readFileSync(new URL("../../contract-fixtures/aifp3/" + name, import.meta.url), "utf8");
const {
  passport,
  issuer,
  now,
  issue,
  wallet_challenge_request: challenge,
  wallet_binding: binding,
} = JSON.parse(data("vectors.json"));
const trusted = issuer.public_key_spki_der_b64;
const base = "https://api.aifinpay.io";

describe("Backend AIFP-3 contract", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("matches the server-generated manifest and verifies a mixed-case multi-wallet response", async () => {
    const expected = JSON.parse(data("MANIFEST.json")).files["vectors.json"];
    expect(createHash("sha256").update(data("vectors.json")).digest("hex")).toBe(expected);
    const fetched = await resolveAgentPassport(passport.agent_id, base, async () => Response.json({ agent: passport }));
    expect(verifyAgentPassportIssuerSignature(fetched, trusted)).toBe(true);
    expect(verifyAgentPassportIssuerSignature({ ...fetched, wallets: [...fetched.wallets].reverse() }, trusted)).toBe(
      true
    );
  });

  it("refuses expiration at the exact boundary", () => {
    vi.setSystemTime((passport.valid_until - 1) * 1000);
    expect(verifyAgentPassportIssuerSignature(passport, trusted)).toBe(true);
    vi.setSystemTime(passport.valid_until * 1000);
    expect(verifyAgentPassportIssuerSignature(passport, trusted)).toBe(false);
  });

  it.each([
    { schema: "unknown" },
    { schema: "aifp3.passport.vnext" },
    { valid_until: undefined },
    { valid_until: now + 3500 },
    { valid_until: String(passport.valid_until) },
    { version: String(passport.version) },
    { integrity_state: "failed" },
    { status: "revoked" },
    { issuer: { ...passport.issuer, signature: passport.issuer.signature + " " } },
    { wallets: passport.wallets.map((w: object) => ({ ...w, status: "active" })) },
  ])("refuses a nonconforming or modified credential %#", (change) => {
    expect(verifyAgentPassportIssuerSignature({ ...passport, ...change }, trusted)).toBe(false);
  });

  it.each(issue)("creates a local holder proof for the backend's display-name format %#", async (vector) => {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe(base + "/aifp3/passports");
      const b = JSON.parse(String(init.body));
      const message = vector.message.replace(passport.holder_public_key, b.holder_public_key);
      expect(b.issued_at).toBe(now);
      expect(b.display_name ?? null).toBe(vector.display_name);
      expect(Object.keys(b).sort()).toEqual([
        ...(vector.display_name ? ["display_name"] : []),
        "holder_public_key",
        "holder_signature",
        "issued_at",
      ]);
      const key = createPublicKey({ key: Buffer.from(b.holder_public_key, "base64"), format: "der", type: "spki" });
      expect(verify(null, Buffer.from(message), key, Buffer.from(b.holder_signature, "base64"))).toBe(true);
      return Response.json({ passport: { ...passport, holder_public_key: b.holder_public_key } });
    });
    const result = await createAgentPassport({ display_name: vector.display_name ?? undefined }, base);
    expect(result.passport.holder_public_key).toEqual(result.holder.public_key_b64);
  });

  it("keeps the low-level signed issue API and sends only declared fields", async () => {
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      expect(b.holder_signature).toBe(issue[0].holder_signature);
      expect(b).not.toHaveProperty("other");
      return Response.json({ passport });
    });
    const input = {
      holder_public_key: passport.holder_public_key,
      holder_signature: issue[0].holder_signature,
      issued_at: now,
      other: "ignored",
    };
    await issueAgentPassport(input, base);
    await expect(createAgentPassport({ username: "@example" }, base)).rejects.toMatchObject({
      code: "username_not_self_assignable",
    });
  });

  it("matches the backend challenge request and sends the two independent proofs to the API ingress", async () => {
    const input = { network: "polygon" as const, address: challenge.address };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      if (url.endsWith("/challenge")) {
        expect(url).toBe(base + "/aifp3/passports/" + passport.agent_id + "/wallets/challenge");
        expect(b).toEqual({ ...challenge.normalized, requested_at: now, holder_signature: challenge.holder_signature });
        return Response.json({ challenge: binding });
      }
      expect(url).toBe(base + "/aifp3/passports/" + passport.agent_id + "/wallets/confirm");
      expect(b).toEqual({ challenge_id: "test", holder_signature: "test-holder", wallet_signature: "test-wallet" });
      return Response.json({ passport });
    });
    const result = await requestAgentPassportWalletBinding(passport.agent_id, input, base, (message) => {
      expect(message).toBe(challenge.message);
      return challenge.holder_signature;
    });
    expect(result.message).toBe(binding.message);
    await confirmAgentPassportWalletBinding(
      passport.agent_id,
      { challenge_id: "test", holder_signature: "test-holder", wallet_signature: "test-wallet" },
      base
    );
  });

  it("rejects mismatched server bindings and aliases used for a holder proof", async () => {
    const input = { network: "polygon" as const, address: challenge.address };
    const signer = () => challenge.holder_signature;
    vi.stubGlobal("fetch", async () => Response.json({ challenge: { ...binding, address: "different" } }));
    await expect(requestAgentPassportWalletBinding(passport.agent_id, input, base, signer)).rejects.toMatchObject({
      code: "challenge_mismatch",
    });
    await expect(requestAgentPassportWalletBinding("@someone", input, base, signer)).rejects.toThrow(/immutable/);
  });
});
