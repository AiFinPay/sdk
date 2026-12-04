// MCP Agent Passport: backend vectors (contract-fixtures/aifp3), the encrypted holder key file and the passport tools.
import { describe, expect, it } from "vitest";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import nacl from "tweetnacl";
import {
  checkPassport,
  createHolderFile,
  generateHolderKey,
  holderFingerprint,
  issueMessage,
  issuerKeyId,
  normalizeOwnWallet,
  openHolderFile,
  PASSPORT_ISSUER_KEYS,
  walletBindingMessage,
  walletChallengeRequestMessage,
  type HolderKey,
  type IssuerKey,
} from "../src/passport.js";
import { runAgentPassportBindWallet, runAgentPassportIssue } from "../src/tools/agent-passport.js";
import { runAgentPassportResolve } from "../src/tools/production-control.js";
import type { ToolContext } from "../src/server.js";

const V = JSON.parse(readFileSync(new URL("../../contract-fixtures/aifp3/vectors.json", import.meta.url), "utf8"));
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

function labelled(label: string): HolderKey {
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, createHash("sha256").update(label).digest()]),
    format: "der",
    type: "pkcs8",
  });
  return {
    private_key_b64: key.export({ format: "der", type: "pkcs8" }).toString("base64"),
    public_key_b64: createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64"),
  };
}

const ISSUER = labelled(V.issuer.label);
const PIN: IssuerKey = { key_id: V.issuer.key_id, public_key_spki_der_b64: V.issuer.public_key_spki_der_b64 };
const NOW: number = V.now;
const fixture = () => structuredClone(V.passport);

// An independent canonical form and signer, so the module's own is under test.
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`)
    .join(",")}}`;
}

function signAs(issuer: HolderKey, passport: any) {
  const keyId = issuerKeyId(issuer.public_key_b64);
  const { issuer: _p, integrity_state: _s, protected_payload_hash: _h, ...fields } = passport;
  const wallets = [...fields.wallets].sort((a: any, b: any) =>
    a.network === b.network ? (a.address < b.address ? -1 : 1) : a.network < b.network ? -1 : 1
  );
  const bytes = Buffer.from(canonical({ ...fields, wallets, issuer_key_id: keyId }), "utf8");
  const key = createPrivateKey({ key: Buffer.from(issuer.private_key_b64, "base64"), format: "der", type: "pkcs8" });
  return {
    ...passport,
    issuer: { key_id: keyId, public_key: issuer.public_key_b64, signature: sign(null, bytes, key).toString("base64") },
    protected_payload_hash: createHash("sha256").update(bytes).digest("hex"),
  };
}

describe("AIFP-3 vectors from the backend", () => {
  it("ships only issuer pins whose key_id derives from their Ed25519 SPKI key", () => {
    for (const k of PASSPORT_ISSUER_KEYS) {
      const der = Buffer.from(k.public_key_spki_der_b64, "base64");
      expect(der.toString("base64")).toBe(k.public_key_spki_der_b64);
      expect(der.toString("hex")).toMatch(/^302a300506032b6570032100[0-9a-f]{64}$/);
      expect(k.key_id).toBe(issuerKeyId(k.public_key_spki_der_b64));
    }
    expect(new Set(PASSPORT_ISSUER_KEYS.map((k) => k.key_id)).size).toBe(PASSPORT_ISSUER_KEYS.length);
  });

  it("normalizes this server's EVM and Solana wallets as the issuer does", () => {
    const own = V.addresses.filter((c: any) =>
      ["polygon", "base", "robinhood", "arc", "solana"].includes(c.network.trim().toLowerCase())
    );
    expect(own.length).toBeGreaterThanOrEqual(8);
    for (const c of own) expect(normalizeOwnWallet(c.network, c.address)).toEqual(c.normalized ?? null);
    expect(normalizeOwnWallet("near", "agent-007.aifinpay.near")).toBeNull();
  });

  it("builds the issue, challenge request and binding messages byte for byte", () => {
    for (const v of V.issue) {
      const message = issueMessage({
        holder_public_key: V.holder.public_key,
        display_name: v.display_name,
        issued_at: v.issued_at,
      });
      expect(message).toBe(v.message);
    }
    const r = V.wallet_challenge_request;
    expect(walletChallengeRequestMessage({ agent_id: r.agent_id, ...r.normalized, requested_at: r.requested_at })).toBe(
      r.message
    );
    const b = V.wallet_binding;
    expect(walletBindingMessage({ ...b, holder_key: holderFingerprint(V.holder.public_key) })).toBe(b.message);
    expect(holderFingerprint(V.holder.public_key)).toBe(V.holder.fingerprint);
    expect(issuerKeyId(PIN.public_key_spki_der_b64)).toBe(PIN.key_id);
  });

  it("accepts the served passport; mixed-case Solana wallets order by code unit", () => {
    const p = fixture();
    expect(p.wallets.filter((w: any) => w.network === "solana").map((w: any) => w.address[0])).toEqual(["B", "a"]);
    expect(checkPassport(p, [PIN], NOW)).toBe("ok");
    expect(checkPassport({ ...p, wallets: [...p.wallets].reverse() }, [PIN], NOW)).toBe("ok");
  });

  it("refuses tampering, foreign keys, stale answers and retired keys", () => {
    const p = fixture();
    expect(checkPassport({ ...p, verification_level: "enhanced_verified" }, [PIN], NOW)).toBe("payload_hash_mismatch");
    expect(checkPassport({ ...p, valid_until: p.valid_until + 1 }, [PIN], NOW)).toBe("payload_hash_mismatch");
    expect(checkPassport({ ...p, wallets: [...p.wallets, { ...p.wallets[0], status: "revoked" }] }, [PIN], NOW)).toBe(
      "payload_hash_mismatch"
    );
    expect(checkPassport({ ...p, schema: "aifp3.passport.vnext" }, [PIN], NOW)).toBe("schema_unsupported");
    expect(checkPassport(p, undefined, NOW)).toBe("issuer_key_not_trusted");
    const attacker = labelled("attacker");
    const forged = signAs(attacker, { ...p, verification_level: "enhanced_verified" });
    expect(checkPassport(forged, [PIN], NOW)).toBe("issuer_key_not_trusted");
    expect(checkPassport({ ...forged, issuer: { ...forged.issuer, key_id: PIN.key_id } }, [PIN], NOW)).toBe(
      "issuer_key_not_trusted"
    );
    const mislabelled = { key_id: PIN.key_id, public_key_spki_der_b64: attacker.public_key_b64 };
    expect(checkPassport({ ...forged, issuer: { ...forged.issuer, key_id: PIN.key_id } }, [mislabelled], NOW)).toBe(
      "issuer_key_not_trusted"
    );
    expect(checkPassport(p, [PIN], p.valid_until + 300)).toBe("ok");
    expect(checkPassport(p, [PIN], p.valid_until + 301)).toBe("passport_expired");
    const long = signAs(ISSUER, { ...p, valid_until: NOW + 86401 });
    expect(checkPassport(long, [PIN], NOW)).toBe("validity_too_long");
    expect(checkPassport(p, [{ ...PIN, not_after: p.valid_until }], NOW)).toBe("ok");
    expect(checkPassport(p, [{ ...PIN, not_after: p.valid_until - 1 }], NOW)).toBe("issuer_key_retired");
    expect(checkPassport(p, [{ ...PIN, not_after: NOW - 1 }], NOW)).toBe("issuer_key_retired");
  });
});

const EVM = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const SOLANA_KEYS = nacl.sign.keyPair.fromSeed(createHash("sha256").update("mcp-passport-solana").digest());
const SOLANA = bs58.encode(SOLANA_KEYS.publicKey);
const PASS = "correct horse battery staple";

function home() {
  return mkdtempSync(join(tmpdir(), "passport-"));
}

describe("holder key file", () => {
  it("is encrypted, mode 0600, bound to its wallet and never replaced", () => {
    const path = join(home(), "agent-passport.json");
    const holder = generateHolderKey();
    const wallets = { evm: EVM, solana: SOLANA };
    createHolderFile(path, holder, wallets, PASS);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain(holder.private_key_b64);
    expect(text).not.toContain(holder.private_key_b64.slice(-40));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(openHolderFile(path, wallets, PASS)).toEqual({ agent_id: null, holder });
    expect(() => openHolderFile(path, wallets, "wrong")).toThrow(/cannot decrypt/);
    expect(() => openHolderFile(path, { evm: `0x${"1".repeat(40)}`, solana: SOLANA }, PASS)).toThrow(/another wallet/);
    expect(() => createHolderFile(path, generateHolderKey(), wallets, PASS)).toThrow(/already exists/);
    expect(openHolderFile(path, wallets, PASS)!.holder).toEqual(holder);
  });

  it("refuses a file whose clear fields were edited", () => {
    const path = join(home(), "agent-passport.json");
    const holder = generateHolderKey();
    const wallets = { evm: EVM, solana: SOLANA };
    createHolderFile(path, holder, wallets, PASS);
    const file = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...file, agent_id: `aifp_agent_${"9".repeat(32)}` }));
    expect(() => openHolderFile(path, wallets, PASS)).toThrow(/cannot decrypt/);
    writeFileSync(path, JSON.stringify({ ...file, wallets: { evm: `0x${"2".repeat(40)}`, solana: SOLANA } }));
    expect(() => openHolderFile(path, { evm: `0x${"2".repeat(40)}`, solana: SOLANA }, PASS)).toThrow(/cannot decrypt/);
  });
});

type Seen = { path: string; body: any };
type Tamper = (c: Record<string, unknown>) => Record<string, unknown>;

function standInIssuer(opts: { tamperChallenge?: Tamper } = {}) {
  const seen: Seen[] = [];
  let state: any = null;
  let pending: any = null;
  const holderOk = (key: string, message: string, signature: unknown) =>
    typeof signature === "string" &&
    verify(
      null,
      Buffer.from(message, "utf8"),
      createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }),
      Buffer.from(signature, "base64")
    );
  const answer = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    seen.push({ path: url.pathname, body });
    if (url.pathname.startsWith("/api/agent/resolve/")) return answer({ agent: signAs(ISSUER, state) });
    if (url.pathname === "/api/aifp3/passports") {
      if (!holderOk(body.holder_public_key, issueMessage(body), body.holder_signature) || "username" in body)
        return answer({ error: "holder_signature_invalid" }, 400);
      state = {
        ...fixture(),
        holder_public_key: body.holder_public_key,
        display_name: body.display_name,
        username: null,
        wallets: [],
      };
      return answer({ passport: signAs(ISSUER, state) }, 201);
    }
    const id = state?.agent_id;
    if (url.pathname === `/api/aifp3/passports/${id}/wallets/challenge`) {
      const request = walletChallengeRequestMessage({ agent_id: id, ...body });
      if (!holderOk(state.holder_public_key, request, body.holder_signature))
        return answer({ error: "holder_signature_invalid" }, 400);
      const challenge: Record<string, unknown> = {
        challenge_id: `a3c_${"1".repeat(24)}`,
        agent_id: id,
        network: body.network,
        address: body.address,
        chain_ref: body.network === "solana" ? "solana:mainnet" : "eip155:137",
        nonce: "ab".repeat(24),
        expires_at: NOW + 660,
      };
      challenge.message = walletBindingMessage({
        ...(challenge as any),
        holder_key: holderFingerprint(state.holder_public_key),
      });
      pending = challenge;
      return answer({ challenge: opts.tamperChallenge ? opts.tamperChallenge(challenge) : challenge }, 201);
    }
    if (url.pathname === `/api/aifp3/passports/${id}/wallets/confirm`) {
      const message = pending.message as string;
      const walletOk =
        pending.network === "solana"
          ? body.wallet_signature_encoding === "base58" &&
            nacl.sign.detached.verify(
              Buffer.from(message, "utf8"),
              bs58.decode(body.wallet_signature),
              bs58.decode(pending.address)
            )
          : body.wallet_signature === `0xevm:${message}`;
      if (!holderOk(state.holder_public_key, message, body.holder_signature) || !walletOk)
        return answer({ error: "wallet_signature_invalid" }, 400);
      state = {
        ...state,
        wallets: [
          ...state.wallets,
          {
            network: pending.network,
            chain_family: pending.network === "solana" ? "solana" : "evm",
            chain_ref: pending.chain_ref,
            address: pending.address,
            public_key: pending.network === "solana" ? pending.address : null,
            is_primary: true,
            status: "active",
            verified_at: NOW,
          },
        ],
      };
      return answer({ ok: true, passport: signAs(ISSUER, state) });
    }
    return answer({ error: "not_found" }, 404);
  }) as typeof fetch;
  return { fetchImpl, seen };
}

function context(fetchImpl: typeof fetch, overrides: Partial<ToolContext> = {}, config: Record<string, unknown> = {}) {
  const signed: string[] = [];
  const ctx = {
    config: { baseUrl: "https://aifinpay.example", walletHome: home(), walletPassphrase: PASS, ...config },
    walletSource: "legacy-keystore",
    log: () => {},
    agent: {
      evmAddress: EVM,
      solanaAddress: SOLANA,
      evmAccount: {
        signMessage: async ({ message }: { message: string }) => {
          signed.push(message);
          return `0xevm:${message}`;
        },
      },
      inner: { fetchImpl, secretKey: SOLANA_KEYS.secretKey },
    },
    ...overrides,
  } as unknown as ToolContext;
  return { ctx, signed };
}

const opts = { trusted: [PIN], now: () => NOW };
const json = (r: any) => JSON.parse(r.content[0].text);

describe("agent_passport_issue", () => {
  it("issues with a signed request, keeps the holder key encrypted beside the keystore, never returns it", async () => {
    const issuer = standInIssuer();
    const { ctx } = context(issuer.fetchImpl);
    const r = await runAgentPassportIssue(ctx, { display_name: "Résearch" }, opts);
    expect(r.isError).toBeUndefined();
    const out = json(r);
    expect(out.agent_id).toBe(V.passport.agent_id);
    expect(out.display_name).toBe("Re\u0301search".normalize("NFC"));
    const issue = issuer.seen.find((s) => s.path === "/api/aifp3/passports")!.body;
    expect(Object.keys(issue).sort()).toEqual(["display_name", "holder_public_key", "holder_signature", "issued_at"]);
    expect(issue.display_name).toBe("Résearch".normalize("NFC"));
    const path = join(String(ctx.config.walletHome), "agent-passport.json");
    expect(out.holder_key_file).toBe(path);
    expect(r.structuredContent).toEqual(out);
    const stored = openHolderFile(path, { evm: EVM, solana: SOLANA }, PASS)!;
    expect(stored.agent_id).toBe(V.passport.agent_id);
    expect(stored.holder.public_key_b64).toBe(issue.holder_public_key);
    expect(JSON.stringify(r)).not.toContain(stored.holder.private_key_b64);
    expect(readFileSync(path, "utf8")).not.toContain(stored.holder.private_key_b64);
    const again = await runAgentPassportIssue(ctx, {}, opts);
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain(V.passport.agent_id);
  });

  it("refuses an ephemeral wallet, a missing passphrase and an unverified answer", async () => {
    const issuer = standInIssuer();
    const ephemeral = await runAgentPassportIssue(
      context(issuer.fetchImpl, { walletSource: "ephemeral" }).ctx,
      {},
      opts
    );
    expect(ephemeral.content[0].text).toMatch(/persistent wallet/);
    const nopass = await runAgentPassportIssue(
      context(issuer.fetchImpl, {}, { walletPassphrase: undefined }).ctx,
      {},
      opts
    );
    expect(nopass.content[0].text).toMatch(/AIFINPAY_WALLET_PASSPHRASE/);
    expect(issuer.seen).toEqual([]);
    const { ctx } = context(issuer.fetchImpl);
    const unpinned = await runAgentPassportIssue(ctx, {}, { now: () => NOW });
    expect(unpinned.isError).toBe(true);
    expect(unpinned.content[0].text).toMatch(/issued but not verified: issuer_key_not_trusted/);
    const stored = openHolderFile(
      join(String(ctx.config.walletHome), "agent-passport.json"),
      { evm: EVM, solana: SOLANA },
      PASS
    );
    expect(stored!.agent_id).toBe(V.passport.agent_id);
  });
});

describe("agent_passport_bind_wallet", () => {
  async function issued(issuer = standInIssuer()) {
    const c = context(issuer.fetchImpl);
    expect((await runAgentPassportIssue(c.ctx, {}, opts)).isError).toBeUndefined();
    return { ...c, issuer };
  }

  it("binds the EVM wallet with the normalized address and both signatures over the rebuilt message", async () => {
    const { ctx, signed, issuer } = await issued();
    const r = await runAgentPassportBindWallet(ctx, { network: "polygon" }, opts);
    expect(r.isError).toBeUndefined();
    const out = json(r);
    expect(out.bound).toMatchObject({ network: "polygon", address: EVM.toLowerCase(), chain_ref: "eip155:137" });
    const request = issuer.seen.find((s) => s.path.endsWith("/wallets/challenge"))!.body;
    expect(request.address).toBe(EVM.toLowerCase());
    expect(signed).toHaveLength(1);
    expect(signed[0]).toContain(`address=${EVM.toLowerCase()}`);
    expect(r.structuredContent).toEqual(out);
  });

  it("binds the Solana wallet with an Ed25519 signature in base58", async () => {
    const { ctx, signed } = await issued();
    const r = await runAgentPassportBindWallet(ctx, { network: "solana" }, opts);
    expect(r.isError).toBeUndefined();
    expect(json(r).bound).toMatchObject({ network: "solana", address: SOLANA });
    expect(signed).toEqual([]);
  });

  it("refuses an answer it cannot verify", async () => {
    const { ctx } = await issued();
    const r = await runAgentPassportBindWallet(ctx, { network: "polygon" }, { now: () => NOW });
    expect(r.content[0].text).toMatch(/not verified: issuer_key_not_trusted/);
  });

  it("never signs a challenge that is not the binding it asked for", async () => {
    for (const tamper of [
      (c: Record<string, unknown>) => ({ ...c, message: "AiFinPay-claim:polygon:0xabc:00" }),
      (c: Record<string, unknown>) => ({ ...c, address: `0x${"1".repeat(40)}` }),
      (c: Record<string, unknown>) => ({ ...c, agent_id: `aifp_agent_${"9".repeat(32)}` }),
      (c: Record<string, unknown>) => ({ ...c, nonce: "zz".repeat(24) }),
      (c: Record<string, unknown>) => ({
        ...c,
        message: String(c.message).replace(/holder_key=\w+/, "holder_key=0000000000000000"),
      }),
    ]) {
      const { ctx, signed, issuer } = await issued(standInIssuer({ tamperChallenge: tamper }));
      const r = await runAgentPassportBindWallet(ctx, { network: "polygon" }, opts);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/nothing was signed/);
      expect(signed).toEqual([]);
      expect(issuer.seen.some((s) => s.path.endsWith("/wallets/confirm"))).toBe(false);
    }
  });

  it("refuses before issue and for a holder key that belongs to another wallet", async () => {
    const issuer = standInIssuer();
    const fresh = await runAgentPassportBindWallet(context(issuer.fetchImpl).ctx, { network: "polygon" }, opts);
    expect(fresh.content[0].text).toMatch(/agent_passport_issue first/);
    const { ctx } = await issued();
    const other = {
      ...ctx,
      agent: { ...ctx.agent, evmAddress: `0x${"3".repeat(40)}` },
    } as unknown as ToolContext;
    const r = await runAgentPassportBindWallet(other, { network: "polygon" }, opts);
    expect(r.content[0].text).toMatch(/another wallet/);
    expect((await runAgentPassportBindWallet(ctx, { network: "near" }, opts)).isError).toBe(true);
  });
});

describe("agent_passport_resolve", () => {
  const resolver = (agent: unknown) =>
    (async () =>
      new Response(JSON.stringify({ agent }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

  it("returns a passport only when it verifies and is the one asked for", async () => {
    const { ctx } = context(resolver(fixture()));
    const ok = await runAgentPassportResolve(ctx, { identifier: "AIFP-000000042" }, opts);
    expect(ok.isError).toBeUndefined();
    expect(json(ok).agent.agent_id).toBe(V.passport.agent_id);
    expect(ok.structuredContent).toEqual(json(ok));
    expect((await runAgentPassportResolve(ctx, { identifier: "@research_bot" }, opts)).isError).toBeUndefined();
    const other = await runAgentPassportResolve(ctx, { identifier: "AIFP-000000043" }, opts);
    expect(other.content[0].text).toMatch(/another agent/);
    const unpinned = await runAgentPassportResolve(ctx, { identifier: "AIFP-000000042" }, { now: () => NOW });
    expect(unpinned.content[0].text).toMatch(/not verified: issuer_key_not_trusted/);
    const tampered = context(resolver({ ...fixture(), verification_level: "enhanced_verified" })).ctx;
    expect((await runAgentPassportResolve(tampered, { identifier: "AIFP-000000042" }, opts)).content[0].text).toMatch(
      /payload_hash_mismatch/
    );
  });
});
