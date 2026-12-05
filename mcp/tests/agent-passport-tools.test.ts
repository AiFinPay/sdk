// MCP Agent Passport tools against a stand-in backend: the encrypted holder key file, its unfinished and rotation paths, and errors.
import { describe, expect, it, vi } from "vitest";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { privateKeyToAccount } from "viem/accounts";
import { verifyMessage } from "viem";
import {
  agentPassportBindWalletMessage,
  agentPassportIssueMessage,
  agentPassportRotateKeyMessage,
  createHolderFile,
  finishHolderFile,
  generateHolderKey,
  moveHolderFile,
  openHolderFile,
} from "../src/passport.js";
import {
  runAgentPassportBindWallet,
  runAgentPassportIssue,
  runAgentPassportRevokeWallet,
  runAgentPassportRotateKey,
  runAgentPassportStatus,
  runAgentPassportToken,
  runAgentPassportUpdate,
} from "../src/tools/agent-passport.js";
import { runAgentPassportResolve } from "../src/tools/production-control.js";
import { runAgentHistory } from "../src/tools/agent-history.js";
import type { ToolContext } from "../src/server.js";
import { ISS, NOW, V, mint } from "./passport-fixture.js";

// Every holder key file costs a scrypt derivation; under a parallel full run that exceeds the default timeout.
vi.setConfig({ testTimeout: 60_000 });

const PASS = "correct horse battery staple";
const EVM_KEY = `0x${createHash("sha256").update("mcp-passport-evm").digest("hex")}` as const;
const EVM_ACCOUNT = privateKeyToAccount(EVM_KEY);
const SOLANA_KEYS = nacl.sign.keyPair.fromSeed(createHash("sha256").update("mcp-passport-solana").digest());
const SOLANA = bs58.encode(SOLANA_KEYS.publicKey);
const WALLETS = { evm: EVM_ACCOUNT.address.toLowerCase(), solana: SOLANA };
const opts = { now: () => NOW };
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const hex = (n: number) => randomBytes(n).toString("hex");

// Every tool result and every secret the tests saw, scanned by the last test of this file.
const RESULTS: unknown[] = [];
const SECRETS = new Set<string>();
const homes: string[] = [];

type Call = { method: string; path: string; header: string | null; body: any };
type Passport = {
  agent_id: string;
  agent_number: string;
  holder: string;
  username: string | null;
  display_name: string | null;
  wallets_public: boolean;
  wallets: {
    binding_id: string;
    chain_family: string;
    address: string;
    status: string;
    bound_at: number;
    revoked_at: number | null;
  }[];
};

/** A stand-in for the backend's passport routes: verifies every holder, wallet and request signature like the contract says. */
function standIn(options: { tamper?: (path: string, body: any) => any; fail?: Record<string, [number, string]> } = {}) {
  const calls: Call[] = [];
  const registered = new Set<string>();
  const nonces = new Set<string>();
  const passports = new Map<string, Passport>();
  const challenges = new Map<string, { message: string; data: any }>();
  let numbers = 41;
  const holderOk = (key: string, message: string, signature: unknown) =>
    typeof signature === "string" &&
    verify(
      null,
      Buffer.from(message, "utf8"),
      createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }),
      Buffer.from(signature, "base64")
    );
  const challenge = (prefix: string, build: (nonce: string, exp: number) => string, data: any) => {
    const id = `${prefix}_${hex(12)}`;
    const exp = NOW + 300;
    const message = build(hex(24), exp);
    challenges.set(id, { message, data });
    return { challenge_id: id, message, expires_at: exp };
  };
  const agentView = (p: Passport) => ({
    agent_id: p.agent_id,
    agent_number: p.agent_number,
    username: p.username,
    display_name: p.display_name,
    email: `a${p.agent_number.slice(5)}@agents.aifinpay.io`,
    email_delivery: "not_enabled",
    status: "active",
    verification_level: "self_verified",
    holder_public_key: p.holder,
    wallets_public: p.wallets_public,
    wallets: p.wallets.map((w) => ({ ...w, blocked_reason: null })),
    latest_device: null,
    owner_linked: false,
    created_at: NOW - 10,
    updated_at: NOW,
  });
  const active = (p: Passport) => p.wallets.filter((w) => w.status === "active");
  const token = (p: Passport) =>
    mint(
      {},
      {
        agent_number: p.agent_number,
        username: p.username,
        display_name: p.display_name,
        holder_public_key: p.holder,
        wallets_public: p.wallets_public,
        wallet_count: active(p).length,
        wallets: p.wallets_public
          ? active(p).map((w) => ({ chain_family: w.chain_family, address: w.address }))
          : undefined,
        sub: p.agent_id,
        iat: NOW,
        exp: NOW + 600,
      }
    );
  /** The passport whose current holder key signed this request, else null. */
  function signedBy(method: string, url: URL, header: string | null, bytes: Buffer): Passport | null {
    const parts = Object.fromEntries([...(header ?? "").matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const p = passports.get(String(parts.agent_id));
    if (!p || !parts.sig || !parts.nonce || Math.abs(Number(parts.ts) - NOW) > 300) return null;
    const base = [
      "aifp-passport-request-v1",
      method,
      `${url.pathname}${url.search}`,
      parts.ts,
      parts.nonce,
      createHash("sha256").update(bytes).digest("hex"),
    ].join("\n");
    if (!holderOk(p.holder, base, parts.sig) || nonces.has(parts.nonce)) return null;
    nonces.add(parts.nonce);
    return p;
  }
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET");
    const bytes = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
    const header = new Headers(init?.headers).get("AIFP-Passport-Signature");
    const body = bytes.length ? JSON.parse(bytes.toString("utf8")) : undefined;
    calls.push({ method, path: `${url.pathname}${url.search}`, header, body });
    if (header) SECRETS.add(/sig="([^"]+)"/.exec(header)?.[1] ?? "");
    const route = `${method} ${url.pathname.replace(/agt_[0-9a-f]{32}|wbd_[0-9a-f]{24}/, ":id")}`;
    const forced = options.fail?.[route];
    if (forced) return json({ error: forced[1] }, forced[0]);
    const send = (value: any, status = 200) =>
      json(options.tamper ? options.tamper(url.pathname, value) : value, status);
    if (url.origin !== ISS) return json({ error: "not_found" }, 404);
    if (url.pathname === "/.well-known/jwks.json") return json(V.passport_token.jwks);
    if (route === "POST /v1/passports/challenge")
      return send(
        challenge(
          "pch",
          (nonce, expiresAt) =>
            agentPassportIssueMessage({ holderPublicKey: body.holder_public_key, nonce, expiresAt }),
          { key: body.holder_public_key }
        ),
        201
      );
    if (route === "POST /v1/passports") {
      const c = challenges.get(body.challenge_id);
      if (!c) return json({ error: "challenge_not_found" }, 404);
      if (!holderOk(c.data.key, c.message, body.holder_signature))
        return json({ error: "holder_signature_invalid" }, 400);
      if (registered.has(c.data.key)) return json({ error: "holder_key_already_registered" }, 409);
      registered.add(c.data.key);
      const p: Passport = {
        agent_id: `agt_${hex(16)}`,
        agent_number: `AIFP-${String(++numbers).padStart(9, "0")}`,
        holder: c.data.key,
        username: body.username ?? null,
        display_name: body.display_name ?? null,
        wallets_public: false,
        wallets: [],
      };
      passports.set(p.agent_id, p);
      return send(agentView(p), 201);
    }
    if (url.pathname.startsWith("/v1/passports/me")) {
      const p = signedBy(method, url, header, bytes);
      if (!p) return json({ error: "passport_signature_invalid" }, 401);
      if (route === "GET /v1/passports/me") return send(agentView(p));
      if (route === "GET /v1/passports/me/addresses")
        return send({
          agent_id: p.agent_id,
          email: "x@agents.aifinpay.io",
          wallets: active(p).map((w) => ({ chain_family: w.chain_family, address: w.address })),
        });
      if (route === "GET /v1/passports/me/token") return send({ passport_token: token(p), expires_at: NOW + 600 });
      if (route === "PATCH /v1/passports/me") {
        if (body.username !== undefined) p.username = body.username;
        if (body.display_name !== undefined) p.display_name = body.display_name;
        if (body.wallets_public !== undefined) p.wallets_public = body.wallets_public;
        return send(agentView(p));
      }
      if (route === "POST /v1/passports/me/wallets/challenge")
        return send(
          {
            ...challenge(
              "wch",
              (nonce, expiresAt) =>
                agentPassportBindWalletMessage({
                  agentId: p.agent_id,
                  chainFamily: body.chain_family,
                  address: body.address,
                  nonce,
                  expiresAt,
                }),
              { family: body.chain_family, address: body.address }
            ),
            required_signatures: ["holder_signature", "wallet_signature"],
            wallet_signature_scheme: body.chain_family === "evm" ? "eip191_personal_sign" : "ed25519_raw",
          },
          201
        );
      if (route === "POST /v1/passports/me/wallets") {
        const c = challenges.get(body.challenge_id)!;
        const walletOk =
          c.data.family === "evm"
            ? await verifyMessage({ address: c.data.address, message: c.message, signature: body.wallet_signature })
            : nacl.sign.detached.verify(
                Buffer.from(c.message, "utf8"),
                bs58.decode(body.wallet_signature),
                bs58.decode(c.data.address)
              );
        if (!holderOk(p.holder, c.message, body.holder_signature))
          return json({ error: "holder_signature_invalid" }, 400);
        if (!walletOk) return json({ error: "wallet_signature_invalid" }, 400);
        const binding = {
          binding_id: `wbd_${hex(12)}`,
          chain_family: c.data.family,
          address: c.data.address,
          status: "active",
          bound_at: NOW,
          revoked_at: null,
        };
        p.wallets.push(binding);
        return send({ ...binding, wallet_public_key: c.data.family === "solana" ? c.data.address : null }, 201);
      }
      if (route === "DELETE /v1/passports/me/wallets/:id") {
        const w = p.wallets.find((b) => url.pathname.endsWith(b.binding_id) && b.status === "active");
        if (!w) return json({ error: "binding_not_found" }, 404);
        w.status = "revoked";
        w.revoked_at = NOW;
        return new Response(null, { status: 204 });
      }
      if (route === "POST /v1/passports/me/key/challenge") {
        if (registered.has(body.new_holder_public_key)) return json({ error: "holder_key_already_registered" }, 409);
        return send(
          challenge(
            "kch",
            (nonce, expiresAt) =>
              agentPassportRotateKeyMessage({
                agentId: p.agent_id,
                oldHolderPublicKey: p.holder,
                newHolderPublicKey: body.new_holder_public_key,
                nonce,
                expiresAt,
              }),
            { key: body.new_holder_public_key }
          ),
          201
        );
      }
      if (route === "POST /v1/passports/me/key") {
        const c = challenges.get(body.challenge_id)!;
        if (!holderOk(p.holder, c.message, body.old_holder_signature))
          return json({ error: "holder_signature_invalid" }, 400);
        if (!holderOk(c.data.key, c.message, body.new_holder_signature))
          return json({ error: "new_holder_signature_invalid" }, 400);
        registered.add(c.data.key);
        p.holder = c.data.key;
        return send(agentView(p));
      }
    }
    if (method === "GET" && url.pathname.startsWith("/v1/passports/")) {
      const id = decodeURIComponent(url.pathname.slice("/v1/passports/".length));
      const p = [...passports.values()].find(
        (x) => x.agent_id === id || `@${x.username}` === id || Number(x.agent_number.slice(5)) === Number(id.slice(5))
      );
      if (!p) return json({ error: "passport_not_found" }, 404);
      return send({
        agent_id: p.agent_id,
        agent_number: p.agent_number,
        username: p.username,
        display_name: p.display_name,
        status: "active",
        verification_level: "self_verified",
        wallets_public: p.wallets_public,
        wallet_count: active(p).length,
        wallets: p.wallets_public
          ? active(p).map((w) => ({ chain_family: w.chain_family, address: w.address, bound_at: w.bound_at }))
          : null,
        created_at: NOW - 10,
        passport_token: token(p),
      });
    }
    if (url.pathname.startsWith("/v1/agents/")) return json({ transactions: [] });
    return json({ error: "not_found" }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls, passports, registered };
}

function context(
  fetchImpl: typeof fetch,
  overrides: Record<string, unknown> = {},
  config: Record<string, unknown> = {}
) {
  const walletHome = mkdtempSync(join(tmpdir(), "passport-"));
  homes.push(walletHome);
  const evmSigned: string[] = [];
  const ctx = {
    config: { baseUrl: ISS, walletHome, walletPassphrase: PASS, ...config },
    walletSource: "legacy-keystore",
    log: () => {},
    agent: {
      evmAddress: EVM_ACCOUNT.address,
      solanaAddress: SOLANA,
      evmAccount: {
        signMessage: async ({ message }: { message: string }) => {
          evmSigned.push(message);
          return EVM_ACCOUNT.signMessage({ message });
        },
      },
      inner: { fetchImpl, secretKey: SOLANA_KEYS.secretKey },
    },
    ...overrides,
  } as unknown as ToolContext;
  return { ctx, evmSigned, walletHome, path: join(walletHome, "agent-passport.json") };
}

type Run = (ctx: ToolContext, args: Record<string, unknown>, o?: typeof opts) => Promise<any>;
async function call(run: Run, ctx: ToolContext, args: Record<string, unknown> = {}) {
  const r = await run(ctx, args, opts);
  RESULTS.push(r);
  return r;
}
const text = (r: any) => String(r.content[0].text);
const out = (r: any) => {
  expect(r.isError, text(r)).toBeFalsy();
  expect(r.structuredContent).toEqual(JSON.parse(text(r)));
  return r.structuredContent;
};
const files = (dir: string) =>
  readdirSync(dir)
    .filter((f) => f.startsWith("agent-passport"))
    .sort();

async function issued(backend = standIn()) {
  const c = context(backend.fetchImpl);
  const issuedOut = out(
    await call(runAgentPassportIssue, c.ctx, { display_name: "Research Bot", username: "research_bot" })
  );
  return { ...c, backend, agentId: issuedOut.passport.agent_id as string };
}

describe("holder key file", () => {
  it("is encrypted, mode 0600 in a 0700 directory, bound to its wallet and never overwritten", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "passport-")), "home");
    const path = join(dir, "agent-passport.json");
    const holder = generateHolderKey();
    SECRETS.add(holder.private_key_b64);
    createHolderFile(path, null, holder, WALLETS, PASS);
    const raw = readFileSync(path, "utf8");
    expect(raw).not.toContain(holder.private_key_b64);
    expect(raw).not.toContain(PASS);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(openHolderFile(path, WALLETS, PASS)).toEqual({ agent_id: null, holder });
    expect(() => createHolderFile(path, null, generateHolderKey(), WALLETS, PASS)).toThrow(/already exists/);
    expect(readFileSync(path, "utf8")).toBe(raw);
    expect(() => finishHolderFile(path, V.agent_id, generateHolderKey(), WALLETS, PASS)).toThrow(/another key/);
    expect(readFileSync(path, "utf8")).toBe(raw);
    finishHolderFile(path, V.agent_id, holder, WALLETS, PASS);
    expect(openHolderFile(path, WALLETS, PASS)).toEqual({ agent_id: V.agent_id, holder });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("is set aside only under a free name, never over another key file", () => {
    const dir = mkdtempSync(join(tmpdir(), "passport-"));
    const main = join(dir, "agent-passport.json");
    const aside = join(dir, `agent-passport.unfinished-${NOW}.json`);
    createHolderFile(main, null, generateHolderKey(), WALLETS, PASS);
    createHolderFile(aside, null, generateHolderKey(), WALLETS, PASS);
    const before = [readFileSync(main, "utf8"), readFileSync(aside, "utf8")];
    expect(() => moveHolderFile(main, aside)).toThrow(/already exists/);
    expect([readFileSync(main, "utf8"), readFileSync(aside, "utf8")]).toEqual(before);
  });

  it("refuses the wrong passphrase", () => {
    const path = join(mkdtempSync(join(tmpdir(), "passport-")), "agent-passport.json");
    createHolderFile(path, null, generateHolderKey(), WALLETS, PASS);
    expect(() => openHolderFile(path, WALLETS, "wrong passphrase")).toThrow(/cannot decrypt/);
  });

  it("refuses another wallet's file, even with its clear fields rewritten to this wallet", () => {
    const path = join(mkdtempSync(join(tmpdir(), "passport-")), "agent-passport.json");
    const other = { evm: `0x${"1".repeat(40)}`, solana: SOLANA };
    createHolderFile(path, null, generateHolderKey(), other, PASS);
    expect(() => openHolderFile(path, WALLETS, PASS)).toThrow(/another wallet/);
    const file = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...file, wallets: WALLETS }));
    expect(() => openHolderFile(path, WALLETS, PASS)).toThrow(/cannot decrypt/);
    writeFileSync(path, JSON.stringify({ ...file, agent_id: V.agent_id }));
    expect(() => openHolderFile(path, other, PASS)).toThrow(/cannot decrypt/);
  });
});

describe("gating", () => {
  it("refuses an ephemeral wallet and a missing passphrase before any request or file", async () => {
    const backend = standIn();
    const eph = context(backend.fetchImpl, { walletSource: "ephemeral" });
    expect(text(await call(runAgentPassportIssue, eph.ctx))).toMatch(/persistent wallet/);
    const nopass = context(backend.fetchImpl, {}, { walletPassphrase: undefined });
    for (const run of [runAgentPassportIssue, runAgentPassportStatus, runAgentPassportToken, runAgentPassportRotateKey])
      expect(text(await call(run, nopass.ctx))).toMatch(/AIFINPAY_WALLET_PASSPHRASE/);
    expect(backend.calls).toEqual([]);
    expect(files(eph.walletHome)).toEqual([]);
    expect(files(nopass.walletHome)).toEqual([]);
  });

  it("asks for issuance first", async () => {
    const backend = standIn();
    const { ctx } = context(backend.fetchImpl);
    expect(text(await call(runAgentPassportStatus, ctx))).toMatch(/agent_passport_issue first/);
    expect(backend.calls).toEqual([]);
  });
});

describe("tool flows", () => {
  it("issue → status → update → bind evm and solana → token → resolve → history → revoke", async () => {
    const { ctx, path, agentId, backend, evmSigned } = await issued();
    const stored = openHolderFile(path, WALLETS, PASS)!;
    SECRETS.add(stored.holder.private_key_b64);
    expect(stored.agent_id).toBe(agentId);
    expect(backend.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v1/passports/challenge",
      "POST /v1/passports",
    ]);
    expect(backend.calls[0]!.body).toEqual({ holder_public_key: stored.holder.public_key_b64 });

    const status = out(await call(runAgentPassportStatus, ctx)).passport;
    expect(status).toMatchObject({ agent_id: agentId, username: "research_bot", wallets_public: false, wallets: [] });

    const updated = out(await call(runAgentPassportUpdate, ctx, { wallets_public: true, display_name: "R" })).passport;
    expect(updated).toMatchObject({ wallets_public: true, display_name: "R" });

    const evm = out(await call(runAgentPassportBindWallet, ctx, { chain_family: "evm" })).binding;
    expect(evm).toMatchObject({ chain_family: "evm", address: WALLETS.evm, status: "active" });
    expect(evmSigned).toHaveLength(1);
    expect(evmSigned[0]).toContain(`address: ${WALLETS.evm}`);
    const sol = out(await call(runAgentPassportBindWallet, ctx, { chain_family: "solana" })).binding;
    expect(sol).toMatchObject({ chain_family: "solana", address: SOLANA });
    expect(evmSigned).toHaveLength(1);

    const token = out(await call(runAgentPassportToken, ctx));
    expect(token.expires_at).toBe(NOW + 600);
    expect(token.passport_token.split(".")).toHaveLength(3);
    expect(token.note).toMatch(/public, short-lived credential/);

    const resolved = out(await call(runAgentPassportResolve, ctx, { identifier: "@research_bot" }));
    expect(resolved).toMatchObject({ verified: true, reason: null, issuer: ISS });
    expect(resolved.passport.wallets).toHaveLength(2);

    const history = await call(runAgentHistory, ctx, { passport: agentId });
    expect(JSON.parse(text(history)).address).toBe(WALLETS.evm);
    expect(backend.calls.some((c) => c.path === "/v1/passports/me/addresses")).toBe(true);

    out(await call(runAgentPassportRevokeWallet, ctx, { binding_id: evm.binding_id }));
    expect(text(await call(runAgentPassportRevokeWallet, ctx, { binding_id: evm.binding_id }))).toMatch(
      /binding_not_found, HTTP 404/
    );
    const after = out(await call(runAgentPassportStatus, ctx)).passport;
    expect(after.wallets.find((w: any) => w.binding_id === evm.binding_id).status).toBe("revoked");
  });

  it("refuses a resolve whose token disagrees with the view, saying verified false and why", async () => {
    const backend = standIn({
      tamper: (path, value) => (path.startsWith("/v1/passports/AIFP") ? { ...value, display_name: "Forged" } : value),
    });
    const { ctx } = await issued(backend);
    const r = await call(runAgentPassportResolve, ctx, { identifier: "AIFP-42" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('"verified":false');
    expect(text(r)).toContain("passport_view_mismatch");
  });

  it("history of another passport refuses private wallets and reads public ones", async () => {
    const backend = standIn();
    const mine = await issued(backend);
    const stranger = context(backend.fetchImpl, {
      agent: { ...(mine.ctx.agent as any), evmAddress: `0x${"2".repeat(40)}` },
    });
    expect(text(await call(runAgentHistory, stranger.ctx, { passport: mine.agentId }))).toMatch(
      /keeps its wallets private/
    );
    out(await call(runAgentPassportBindWallet, mine.ctx, { chain_family: "evm" }));
    out(await call(runAgentPassportUpdate, mine.ctx, { wallets_public: true }));
    const h = await call(runAgentHistory, stranger.ctx, { passport: "AIFP-42" });
    expect(JSON.parse(text(h)).address).toBe(WALLETS.evm);
    expect(text(await call(runAgentHistory, stranger.ctx, { passport: "aifp_agent_" + "1".repeat(32) }))).toMatch(
      /agt_<32 hex>/
    );
  });

  it.each([
    ["POST /v1/passports/challenge", 429, "issuance_rate_limited", runAgentPassportIssue, {}],
    ["POST /v1/passports", 409, "username_taken", runAgentPassportIssue, { username: "taken" }],
    ["POST /v1/passports", 400, "invalid_display_name", runAgentPassportIssue, {}],
    ["GET /v1/passports/me", 403, "passport_suspended", runAgentPassportStatus, {}],
    ["GET /v1/passports/me", 423, "passport_integrity_failed", runAgentPassportStatus, {}],
    ["PATCH /v1/passports/me", 400, "username_reserved", runAgentPassportUpdate, { username: "admin" }],
    ["GET /v1/passports/me/token", 503, "passport_issuer_unavailable", runAgentPassportToken, {}],
    [
      "POST /v1/passports/me/wallets/challenge",
      429,
      "too_many_open_challenges",
      runAgentPassportBindWallet,
      { chain_family: "evm" },
    ],
    [
      "POST /v1/passports/me/wallets",
      409,
      "wallet_bound_to_another_passport",
      runAgentPassportBindWallet,
      { chain_family: "solana" },
    ],
    [
      "DELETE /v1/passports/me/wallets/:id",
      404,
      "binding_not_found",
      runAgentPassportRevokeWallet,
      { binding_id: `wbd_${"a".repeat(24)}` },
    ],
    ["POST /v1/passports/me/key", 409, "challenge_attempts_exhausted", runAgentPassportRotateKey, {}],
    ["GET /v1/passports/AIFP-7", 404, "passport_not_found", runAgentPassportResolve, { identifier: "AIFP-7" }],
  ] as [string, number, string, Run, Record<string, unknown>][])(
    "%s answering %i %s surfaces the code and status",
    async (route, status, code, run, args) => {
      const backend = standIn();
      const live =
        route.startsWith("POST /v1/passports") && run === runAgentPassportIssue ? null : await issued(backend);
      const failing = standIn({ fail: { [route]: [status, code] } });
      const target = live
        ? { ...live.ctx, agent: { ...(live.ctx.agent as any), inner: { ...(live.ctx.agent as any).inner } } }
        : context(failing.fetchImpl).ctx;
      if (live) {
        // Same passport state, now answering the failure on one route.
        (target as any).agent.inner.fetchImpl = (async (input: any, init?: RequestInit) => {
          const url = new URL(String(input));
          const key = `${init?.method ?? "GET"} ${url.pathname.replace(/agt_[0-9a-f]{32}|wbd_[0-9a-f]{24}/, ":id")}`;
          return key === route ? json({ error: code }, status) : backend.fetchImpl(input, init);
        }) as typeof fetch;
      }
      const r = await call(run, target as ToolContext, args);
      expect(r.isError).toBe(true);
      expect(text(r)).toContain(`${code}, HTTP ${status}`);
    }
  );
});

describe("unfinished issuance", () => {
  it("a lost answer leaves agent_id null; the retry explains; replace_unfinished keeps the old file and issues anew", async () => {
    const backend = standIn({ fail: {} });
    const { ctx, path, walletHome } = context(backend.fetchImpl);
    // The backend registers the key but the answer never arrives.
    const lossy = (async (input: any, init?: RequestInit) => {
      const r = await backend.fetchImpl(input, init);
      if (new URL(String(input)).pathname === "/v1/passports") throw new Error("connection reset");
      return r;
    }) as typeof fetch;
    (ctx as any).agent.inner.fetchImpl = lossy;
    const lost = await call(runAgentPassportIssue, ctx);
    expect(text(lost)).toMatch(/network_error/);
    const first = openHolderFile(path, WALLETS, PASS)!;
    SECRETS.add(first.holder.private_key_b64);
    expect(first.agent_id).toBeNull();
    expect(backend.registered.has(first.holder.public_key_b64)).toBe(true);

    (ctx as any).agent.inner.fetchImpl = backend.fetchImpl;
    const retry = await call(runAgentPassportIssue, ctx);
    expect(retry.isError).toBe(true);
    expect(text(retry)).toMatch(/holder_key_already_registered, HTTP 409/);
    expect(text(retry)).toMatch(/replace_unfinished: true/);
    expect(openHolderFile(path, WALLETS, PASS)).toEqual(first);

    const fresh = out(await call(runAgentPassportIssue, ctx, { replace_unfinished: true }));
    expect(files(walletHome)).toEqual(["agent-passport.json", `agent-passport.unfinished-${NOW}.json`]);
    expect(openHolderFile(join(walletHome, `agent-passport.unfinished-${NOW}.json`), WALLETS, PASS)).toEqual(first);
    const now = openHolderFile(path, WALLETS, PASS)!;
    SECRETS.add(now.holder.private_key_b64);
    expect(now.agent_id).toBe(fresh.passport.agent_id);
    expect(now.holder.public_key_b64).not.toBe(first.holder.public_key_b64);

    const again = await call(runAgentPassportIssue, ctx, { replace_unfinished: true });
    expect(text(again)).toMatch(/already holds Agent Passport/);
    expect(files(walletHome)).toHaveLength(2);
  });
});

describe("key rotation", () => {
  it("writes the new key before asking, then keeps the old file as previous", async () => {
    const { ctx, path, walletHome, backend } = await issued();
    const before = openHolderFile(path, WALLETS, PASS)!;
    SECRETS.add(before.holder.private_key_b64);
    let pendingSeen = false;
    const inner = (ctx as any).agent.inner;
    const original = inner.fetchImpl;
    inner.fetchImpl = (async (input: any, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/v1/passports/me/key/challenge")
        pendingSeen = files(walletHome).includes("agent-passport.next.json");
      return original(input, init);
    }) as typeof fetch;
    const r = out(await call(runAgentPassportRotateKey, ctx));
    expect(pendingSeen).toBe(true);
    const after = openHolderFile(path, WALLETS, PASS)!;
    SECRETS.add(after.holder.private_key_b64);
    expect(r.passport.holder_public_key).toBe(after.holder.public_key_b64);
    expect(after.holder.public_key_b64).not.toBe(before.holder.public_key_b64);
    expect(files(walletHome)).toEqual(["agent-passport.json", `agent-passport.previous-${NOW}.json`]);
    expect(openHolderFile(join(walletHome, `agent-passport.previous-${NOW}.json`), WALLETS, PASS)).toEqual(before);
    expect(out(await call(runAgentPassportStatus, ctx)).passport.holder_public_key).toBe(after.holder.public_key_b64);
    expect(backend.passports.get(after.agent_id!)!.holder).toBe(after.holder.public_key_b64);
  });

  /** An issued passport with a pending rotation file, as a crash would leave it. */
  async function pending(rotated: boolean) {
    const c = await issued();
    const current = openHolderFile(c.path, WALLETS, PASS)!;
    const next = generateHolderKey();
    SECRETS.add(current.holder.private_key_b64);
    SECRETS.add(next.private_key_b64);
    createHolderFile(join(c.walletHome, "agent-passport.next.json"), c.agentId, next, WALLETS, PASS);
    if (rotated) c.backend.passports.get(c.agentId)!.holder = next.public_key_b64;
    return { ...c, current, next };
  }

  it("on start, a pending key the backend answers 200 for is promoted", async () => {
    const { ctx, walletHome, path, current, next } = await pending(true);
    const r = out(await call(runAgentPassportStatus, ctx));
    expect(r.pending_rotation).toMatch(/completed/);
    expect(r.passport.holder_public_key).toBe(next.public_key_b64);
    expect(files(walletHome)).toEqual(["agent-passport.json", `agent-passport.previous-${NOW}.json`]);
    expect(openHolderFile(path, WALLETS, PASS)!.holder).toEqual(next);
    expect(openHolderFile(join(walletHome, `agent-passport.previous-${NOW}.json`), WALLETS, PASS)!.holder).toEqual(
      current.holder
    );
  });

  it("on start, a pending key the backend answers 401 for is set aside and the current key stays", async () => {
    const { ctx, walletHome, path, current, next } = await pending(false);
    const r = out(await call(runAgentPassportStatus, ctx));
    expect(r.pending_rotation).toMatch(/abandoned/);
    expect(r.passport.holder_public_key).toBe(current.holder.public_key_b64);
    expect(files(walletHome)).toEqual(["agent-passport.abandoned-" + NOW + ".json", "agent-passport.json"]);
    expect(openHolderFile(path, WALLETS, PASS)!.holder).toEqual(current.holder);
    expect(openHolderFile(join(walletHome, `agent-passport.abandoned-${NOW}.json`), WALLETS, PASS)!.holder).toEqual(
      next
    );
  });

  it.each([
    [503, "passport_unavailable"],
    [403, "passport_suspended"],
  ])("on start, a pending key answered %i %s changes nothing and is reported", async (status, code) => {
    const { ctx, walletHome, path, current, backend } = await pending(true);
    (ctx as any).agent.inner.fetchImpl = (async (input: any, init?: RequestInit) =>
      new URL(String(input)).pathname === "/v1/passports/me"
        ? json({ error: code }, status)
        : backend.fetchImpl(input, init)) as typeof fetch;
    const before = files(walletHome).map((f) => readFileSync(join(walletHome, f), "utf8"));
    const r = await call(runAgentPassportStatus, ctx);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`${code}, HTTP ${status}`);
    expect(text(r)).toMatch(/nothing was changed/);
    expect(files(walletHome)).toEqual(["agent-passport.json", "agent-passport.next.json"]);
    expect(files(walletHome).map((f) => readFileSync(join(walletHome, f), "utf8"))).toEqual(before);
    expect(openHolderFile(path, WALLETS, PASS)!.holder).toEqual(current.holder);
  });

  it("a rotation the backend refuses sets the pending key aside at once", async () => {
    const backend = standIn({ fail: { "POST /v1/passports/me/key": [400, "new_holder_signature_invalid"] } });
    const { ctx, walletHome } = await issued(backend);
    const r = await call(runAgentPassportRotateKey, ctx);
    expect(text(r)).toMatch(/new_holder_signature_invalid, HTTP 400/);
    expect(text(r)).toMatch(/set aside/);
    expect(files(walletHome)).toEqual([`agent-passport.abandoned-${NOW}.json`, "agent-passport.json"]);
    for (const f of files(walletHome))
      SECRETS.add(openHolderFile(join(walletHome, f), WALLETS, PASS)!.holder.private_key_b64);
  });
});

describe("no tool output carries key material", () => {
  it('every tool result above is free of holder private keys, request signatures, the passphrase and sig="', () => {
    for (const home of homes)
      for (const f of files(home))
        try {
          SECRETS.add(openHolderFile(join(home, f), WALLETS, PASS)!.holder.private_key_b64);
        } catch {
          // Another wallet's file or a test leftover: its key is never in a result either.
        }
    SECRETS.delete("");
    expect(RESULTS.length).toBeGreaterThan(30);
    expect(SECRETS.size).toBeGreaterThan(10);
    const all = JSON.stringify(RESULTS);
    expect(all).not.toContain(PASS);
    expect(all).not.toContain('sig="');
    expect(all).not.toContain('sig=\\"');
    for (const secret of SECRETS) expect(all.includes(secret), "a secret appeared in a tool result").toBe(false);
  });
});
