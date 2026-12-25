// The MCP mirror of the Agent Passport checks against the backend's own vectors (contract-fixtures/passport).
import { describe, expect, it, vi } from "vitest";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AgentPassportError,
  agentPassportBindWalletMessage,
  agentPassportIssueMessage,
  agentPassportRequestSignature,
  agentPassportRotateKeyMessage,
  bindAgentPassportWallet,
  generateHolderKey,
  getAgentPassport,
  issueAgentPassport,
  normalizeAgentPassportIdentifier,
  normalizeAgentPassportWallet,
  resolveAgentPassport,
  rotateAgentPassportHolderKey,
  signHolderMessage,
  updateAgentPassport,
  verifyAgentPassportToken,
} from "../src/passport.js";
import { HOLDER, ISS, ISSUER, NEXT_HOLDER, NOW, V, b64url, fixtureClaims, mint, read } from "./passport-fixture.js";

const offline = {
  baseUrl: ISS,
  jwks: V.passport_token.jwks,
  now: () => NOW,
  fetch: (() => {
    throw new Error("no network");
  }) as unknown as typeof fetch,
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<AgentPassportError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(AgentPassportError);
  return error as AgentPassportError;
}

describe("fixture replay", () => {
  it("the vendored fixture is the one its manifest pins", () => {
    const manifest = JSON.parse(read("MANIFEST.json"));
    expect(Object.keys(manifest.files)).toEqual(["vectors.json"]);
    expect(createHash("sha256").update(read("vectors.json")).digest("hex")).toBe(manifest.files["vectors.json"]);
  });

  it("derives the fixture's keys from its labels", () => {
    expect(HOLDER.public_key_b64).toBe(V.holder.public_key);
    expect(NEXT_HOLDER.public_key_b64).toBe(V.next_holder.public_key);
    const x = createPublicKey(
      createPrivateKey({ key: Buffer.from(ISSUER.private_key_b64, "base64"), format: "der", type: "pkcs8" })
    ).export({ format: "jwk" }).x;
    expect(x).toBe(V.issuer.public_jwk.x);
  });

  it("has four request-signature vectors", () => {
    expect(V.request_signatures).toHaveLength(4);
  });

  it.each(V.request_signatures.map((r: Record<string, unknown>) => [r.method, r.path, r]) as [string, string, any][])(
    "request signature %s %s matches base string, header and signature bytes",
    (_m, _p, r: any) => {
      const out = agentPassportRequestSignature({
        agentId: V.agent_id,
        holderPrivateKey: HOLDER.private_key_b64,
        method: r.method,
        path: r.path,
        body: r.body,
        ts: r.ts,
        nonce: r.nonce,
      });
      expect(out.baseString).toBe(r.base_string);
      expect(out.header).toBe(r.header);
      expect(out.baseString.split("\n")[5]).toBe(r.body_sha256);
      const sig = /sig="([^"]+)"/.exec(out.header)![1]!;
      expect(Buffer.from(sig, "base64")).toEqual(Buffer.from(r.sig, "base64"));
      expect(Buffer.from(sig, "base64")).toHaveLength(64);
    }
  );

  it("rebuilds the three challenge messages and signs them as the backend expects", () => {
    const issue = V.challenge_messages.issue;
    const issueMessage = agentPassportIssueMessage({
      holderPublicKey: issue.holder_public_key,
      nonce: issue.nonce,
      expiresAt: issue.expires_at,
    });
    expect(issueMessage).toBe(issue.message);
    expect(signHolderMessage(HOLDER.private_key_b64, issueMessage)).toBe(issue.holder_signature);
    expect(V.challenge_messages.bind_wallet.length).toBeGreaterThan(0);
    for (const bind of V.challenge_messages.bind_wallet) {
      const message = agentPassportBindWalletMessage({
        agentId: V.agent_id,
        chainFamily: bind.chain_family,
        address: bind.address,
        nonce: bind.nonce,
        expiresAt: bind.expires_at,
      });
      expect(message).toBe(bind.message);
      expect(signHolderMessage(HOLDER.private_key_b64, message)).toBe(bind.holder_signature);
    }
    const rotate = V.challenge_messages.rotate_key;
    const rotateMessage = agentPassportRotateKeyMessage({
      agentId: V.agent_id,
      oldHolderPublicKey: rotate.old_holder_public_key,
      newHolderPublicKey: rotate.new_holder_public_key,
      nonce: rotate.nonce,
      expiresAt: rotate.expires_at,
    });
    expect(rotateMessage).toBe(rotate.message);
    expect(signHolderMessage(HOLDER.private_key_b64, rotateMessage)).toBe(rotate.old_holder_signature);
    expect(signHolderMessage(NEXT_HOLDER.private_key_b64, rotateMessage)).toBe(rotate.new_holder_signature);
  });

  it("has sixteen address vectors", () => {
    expect(V.addresses).toHaveLength(16);
  });

  it.each(V.addresses.map((a: Record<string, unknown>) => [a.chain_family, a.address, a]) as [string, string, any][])(
    "address %s %j normalizes as the backend does",
    (_f, _a, a: any) => {
      if (a.error) {
        expect(() => normalizeAgentPassportWallet(a.chain_family, a.address)).toThrow(
          expect.objectContaining({ code: a.error, status: 0 })
        );
      } else expect(normalizeAgentPassportWallet(a.chain_family, a.address)).toBe(a.normalized);
    }
  );

  it("the fixture token verifies with the fixture JWKS at the fixture's now", async () => {
    const claims = await verifyAgentPassportToken(V.passport_token.token, offline);
    expect(claims.sub).toBe(V.agent_id);
    expect(claims.exp).toBe(V.passport_token.expires_at);
    expect(claims.wallets).toHaveLength(3);
  });

  it("the fixture token is refused 601 s later", async () => {
    const e = await refusal(verifyAgentPassportToken(V.passport_token.token, { ...offline, now: () => NOW + 601 }));
    expect(e).toMatchObject({ code: "passport_token_invalid", reason: "expired", status: 0 });
  });

  it("a token minted like the backend's verifies, so each refusal below is about one change", async () => {
    await expect(verifyAgentPassportToken(mint(), offline)).resolves.toMatchObject({ sub: V.agent_id });
  });

  it("fetches the JWKS from the configured issuer when none is passed; no key is pinned", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      urls.push(String(input));
      return json(V.passport_token.jwks);
    }) as typeof fetch;
    await verifyAgentPassportToken(V.passport_token.token, { baseUrl: `${ISS}/`, fetch: fetchImpl, now: () => NOW });
    expect(urls).toEqual([`${ISS}/.well-known/jwks.json`]);
    const empty = await refusal(
      verifyAgentPassportToken(V.passport_token.token, {
        baseUrl: ISS,
        fetch: (async () => json({ keys: [] })) as typeof fetch,
        now: () => NOW,
      })
    );
    expect(empty.reason).toBe("kid");
  });
});

const AIFP1 = new URL("../../contract-fixtures/aifp1/", import.meta.url);
const receiptFixtures = Object.keys(JSON.parse(readFileSync(new URL("MANIFEST.json", AIFP1), "utf8")).files);

describe("token refusals", () => {
  const other = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const cases: [string, () => string, string][] = [
    ["wrong typ header", () => mint({ typ: "JWT" }), "typ"],
    ["missing typ header", () => mint({ typ: undefined }), "typ"],
    ["alg other than EdDSA", () => mint({ alg: "ES256" }), "alg"],
    ["alg none", () => mint({ alg: "none" }), "alg"],
    ["unknown kid", () => mint({ kid: "another-kid" }), "kid"],
    ["missing kid", () => mint({ kid: undefined }), "kid"],
    ["a known kid with another key", () => mint({}, {}, other), "signature"],
    ["a crit header", () => mint({ crit: ["exp"] }), "crit"],
    ["wrong iss", () => mint({}, { iss: "https://evil.example" }), "iss"],
    ["iss with a trailing slash", () => mint({}, { iss: `${ISS}/` }), "iss"],
    ["typ_aifp missing", () => mint({}, { typ_aifp: undefined }), "typ_aifp"],
    ["typ_aifp different", () => mint({}, { typ_aifp: "receipt" }), "typ_aifp"],
    ["expired", () => mint({}, { iat: NOW - 600, exp: NOW }), "expired"],
    ["iat in the future", () => mint({}, { iat: NOW + 61, exp: NOW + 600 }), "iat"],
    ["lifetime over 600 s", () => mint({}, { iat: NOW - 1, exp: NOW + 600 }), "lifetime"],
    ["bad sub", () => mint({}, { sub: `aifp_agent_${"1".repeat(32)}` }), "sub"],
    ["wallets hidden but present", () => mint({}, { wallets_public: false }), "claims"],
    [
      "tampered payload",
      () => {
        const [h, , s] = V.passport_token.token.split(".");
        return `${h}.${b64url({ ...fixtureClaims(), wallet_count: 9 })}.${s}`;
      },
      "signature",
    ],
    ["not a JWT", () => "not-a-token", "malformed"],
  ];
  it.each(cases)("%s", async (_name, token, reason) => {
    const t = token();
    const e = await refusal(verifyAgentPassportToken(t, offline));
    expect(e).toMatchObject({ code: "passport_token_invalid", reason, status: 0 });
    expect(e.message).not.toContain(t.split(".")[2] ?? t);
  });

  it("accepts iat up to 60 s ahead", async () => {
    await expect(verifyAgentPassportToken(mint({}, { iat: NOW + 60, exp: NOW + 600 }), offline)).resolves.toBeTruthy();
  });

  it("refuses an unreadable JWKS without accepting the token", async () => {
    const e = await refusal(
      verifyAgentPassportToken(V.passport_token.token, {
        baseUrl: ISS,
        fetch: (async () => new Response("<html>", { status: 503 })) as typeof fetch,
        now: () => NOW,
      })
    );
    expect(e.reason).toBe("jwks_unavailable");
  });

  it.each(receiptFixtures)("a receipt (%s) offered as a passport token is refused, its key trusted", async (name) => {
    const f = JSON.parse(readFileSync(new URL(name, AIFP1), "utf8"));
    const e = await refusal(
      verifyAgentPassportToken(f.receipt_jwt_parts.join("."), {
        baseUrl: f.api_base,
        jwks: { keys: [f.issuer_jwk, ...V.passport_token.jwks.keys] },
        now: () => Math.floor(Date.parse(f.generated_at) / 1000) + 1,
        fetch: offline.fetch,
      })
    );
    expect(e).toMatchObject({ code: "passport_token_invalid", reason: "typ" });
  });
});

/** A public view consistent with the fixture token. */
function fixtureView(): Record<string, any> {
  const c = fixtureClaims() as Record<string, any>;
  return {
    agent_id: V.agent_id,
    agent_number: c.agent_number,
    username: c.username,
    display_name: c.display_name,
    status: c.status,
    verification_level: c.verification_level,
    wallets_public: true,
    wallet_count: 3,
    wallets: c.wallets.map((w: Record<string, unknown>, i: number) => ({ ...w, bound_at: NOW - 100 + i })),
    created_at: NOW - 3600,
    passport_token: V.passport_token.token,
  };
}

const serving = (view: unknown) => ({ ...offline, fetch: (async () => json(view)) as typeof fetch });

describe("resolve: the view is only as good as its token", () => {
  it("returns the view with its verified claims", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      urls.push(String(input));
      return json(fixtureView());
    }) as typeof fetch;
    const out = await resolveAgentPassport("@Research_Bot", { ...offline, fetch: fetchImpl });
    expect(out.claims.sub).toBe(V.agent_id);
    expect(out.view.wallets).toHaveLength(3);
    expect(urls).toEqual([`${ISS}/v1/passports/%40research_bot`]);
  });

  it("accepts the wallets in another order", async () => {
    const view = fixtureView();
    view.wallets.reverse();
    await expect(resolveAgentPassport(V.agent_id, serving(view))).resolves.toBeTruthy();
  });

  const changes: [string, (v: Record<string, any>) => void][] = [
    ["agent_id", (v) => (v.agent_id = `agt_${"0".repeat(32)}`)],
    ["agent_number", (v) => (v.agent_number = "AIFP-000000043")],
    ["username", (v) => (v.username = "other_bot")],
    ["display_name", (v) => (v.display_name = "Someone Else")],
    ["status", (v) => (v.status = "suspended")],
    ["verification_level", (v) => (v.verification_level = "enhanced_verified")],
    ["wallets_public", (v) => ((v.wallets_public = false), (v.wallets = null))],
    ["wallet_count", (v) => (v.wallet_count = 4)],
    ["a wallet address", (v) => (v.wallets[0].address = "0x0000000000000000000000000000000000000001")],
    ["a wallet family", (v) => (v.wallets[0].chain_family = "aptos")],
    ["a wallet dropped", (v) => v.wallets.pop()],
    ["a wallet duplicated", (v) => (v.wallets[2] = { ...v.wallets[1] })],
  ];
  it.each(changes)("%s changed in the view is passport_view_mismatch", async (_name, change) => {
    const view = fixtureView();
    change(view);
    const e = await refusal(resolveAgentPassport(V.agent_id, serving(view)));
    expect(e.code).toBe("passport_view_mismatch");
  });

  it("an expired token makes the resolve fail", async () => {
    const e = await refusal(resolveAgentPassport(V.agent_id, { ...serving(fixtureView()), now: () => NOW + 601 }));
    expect(e).toMatchObject({ code: "passport_token_invalid", reason: "expired" });
  });

  it.each(["aifp_agent_" + "1".repeat(32), "research_bot", "@a", "AIFP-", "agt_" + "A".repeat(32)])(
    "refuses identifier %s before any request",
    async (id) => {
      const fetchImpl = vi.fn(async () => json(fixtureView()));
      const e = await refusal(resolveAgentPassport(id, { ...offline, fetch: fetchImpl as unknown as typeof fetch }));
      expect(e.code).toBe("invalid_argument");
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it("normalizes identifiers", () => {
    expect(normalizeAgentPassportIdentifier("aifp-42")).toBe("AIFP-42");
    expect(normalizeAgentPassportIdentifier("@Weather-Bot")).toBe("@weather-bot");
    expect(normalizeAgentPassportIdentifier(V.agent_id)).toBe(V.agent_id);
  });
});

/** A backend stub that answers one challenge and records whether anything was confirmed. */
function challengeStub(challengeRoute: string, challenge: Record<string, unknown>) {
  const confirmed: string[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === challengeRoute && init?.method === "POST") return json(challenge, 201);
    confirmed.push(path);
    return json({ error: "unexpected" }, 500);
  }) as typeof fetch;
  return { confirmed, opts: { baseUrl: ISS, fetch: fetchImpl, now: () => NOW } };
}

describe("challenge refusals: nothing is signed", () => {
  const AUTH = { agentId: V.agent_id, holderPrivateKey: HOLDER.private_key_b64 };
  const nonce = "ab".repeat(24);
  const exp = NOW + 300;
  const evm = "0xa2118dde507556f491e102b8ab223f61ba995fab";
  const lines = (m: string) => m.split("\n");
  const swap = (m: string, i: number) => {
    const l = lines(m);
    [l[i], l[i + 1]] = [l[i + 1]!, l[i]!];
    return l.join("\n");
  };
  const bindMessage = (p: Partial<Parameters<typeof agentPassportBindWalletMessage>[0]> = {}) =>
    agentPassportBindWalletMessage({
      agentId: V.agent_id,
      chainFamily: "evm",
      address: evm,
      nonce,
      expiresAt: exp,
      ...p,
    });

  const bindCases: [string, string, number?][] = [
    ["another agent id", bindMessage({ agentId: `agt_${"0".repeat(32)}` })],
    ["another address", bindMessage({ address: "0x" + "1".repeat(40) })],
    ["another family", bindMessage({ chainFamily: "solana" })],
    ["an extra line", `${bindMessage()}\nnote: sign me`],
    ["a reordered line", swap(bindMessage(), 2)],
    ["a nonce of the wrong shape", bindMessage({ nonce: "AB".repeat(24) })],
    ["expires_at in the past", bindMessage({ expiresAt: NOW - 1 }), NOW - 1],
    ["expires_at too far ahead", bindMessage({ expiresAt: NOW + 601 }), NOW + 601],
    ["expires_at field disagreeing with the text", bindMessage(), exp + 1],
  ];
  it.each(bindCases)("bind: %s", async (_name, message, expiresAt) => {
    const { confirmed, opts } = challengeStub("/v1/passports/me/wallets/challenge", {
      challenge_id: `wch_${"1".repeat(24)}`,
      message,
      required_signatures: ["holder_signature", "wallet_signature"],
      wallet_signature_scheme: "eip191_personal_sign",
      expires_at: expiresAt ?? exp,
    });
    const signWallet = vi.fn(async () => "0x" + "1".repeat(130));
    const e = await refusal(bindAgentPassportWallet(AUTH, { chainFamily: "evm", address: evm, signWallet }, opts));
    expect(e.code).toBe("challenge_message_unexpected");
    expect(signWallet).not.toHaveBeenCalled();
    expect(confirmed).toEqual([]);
  });

  it("bind: the expected message is signed by the wallet and confirmed", async () => {
    const { confirmed, opts } = challengeStub("/v1/passports/me/wallets/challenge", {
      challenge_id: `wch_${"1".repeat(24)}`,
      message: bindMessage(),
      required_signatures: ["holder_signature", "wallet_signature"],
      wallet_signature_scheme: "eip191_personal_sign",
      expires_at: exp,
    });
    const signWallet = vi.fn(async () => "0x" + "1".repeat(130));
    await refusal(bindAgentPassportWallet(AUTH, { chainFamily: "evm", address: evm, signWallet }, opts));
    expect(signWallet).toHaveBeenCalledWith(bindMessage());
    expect(confirmed).toEqual(["/v1/passports/me/wallets"]);
  });

  const issueMessage = (p: Partial<Parameters<typeof agentPassportIssueMessage>[0]> = {}) =>
    agentPassportIssueMessage({ holderPublicKey: HOLDER.public_key_b64, nonce, expiresAt: exp, ...p });
  const issueCases: [string, string, number?][] = [
    ["another holder key", issueMessage({ holderPublicKey: NEXT_HOLDER.public_key_b64 })],
    ["an extra line", `${issueMessage()}\nagent_id: ${V.agent_id}`],
    ["a reordered line", swap(issueMessage(), 2)],
    ["a nonce of the wrong shape", issueMessage({ nonce: "zz".repeat(24) })],
    ["expires_at in the past", issueMessage({ expiresAt: NOW }), NOW],
    ["expires_at too far ahead", issueMessage({ expiresAt: NOW + 601 }), NOW + 601],
  ];
  it.each(issueCases)("issue: %s", async (_name, message, expiresAt) => {
    const { confirmed, opts } = challengeStub("/v1/passports/challenge", {
      challenge_id: `pch_${"1".repeat(24)}`,
      message,
      expires_at: expiresAt ?? exp,
    });
    const e = await refusal(issueAgentPassport({ holder: HOLDER }, opts));
    expect(e.code).toBe("challenge_message_unexpected");
    expect(confirmed).toEqual([]);
  });

  const rotateMessage = (p: Partial<Parameters<typeof agentPassportRotateKeyMessage>[0]> = {}) =>
    agentPassportRotateKeyMessage({
      agentId: V.agent_id,
      oldHolderPublicKey: HOLDER.public_key_b64,
      newHolderPublicKey: NEXT_HOLDER.public_key_b64,
      nonce,
      expiresAt: exp,
      ...p,
    });
  const rotateCases: [string, string, number?][] = [
    ["another agent id", rotateMessage({ agentId: `agt_${"0".repeat(32)}` })],
    ["another old holder key", rotateMessage({ oldHolderPublicKey: generateHolderKey().public_key_b64 })],
    ["another new holder key", rotateMessage({ newHolderPublicKey: generateHolderKey().public_key_b64 })],
    [
      "keys swapped",
      rotateMessage({ oldHolderPublicKey: NEXT_HOLDER.public_key_b64, newHolderPublicKey: HOLDER.public_key_b64 }),
    ],
    ["an extra line", `${rotateMessage()}\n`],
    ["expires_at in the past", rotateMessage({ expiresAt: NOW - 300 }), NOW - 300],
  ];
  it.each(rotateCases)("rotate: %s", async (_name, message, expiresAt) => {
    const { confirmed, opts } = challengeStub("/v1/passports/me/key/challenge", {
      challenge_id: `kch_${"1".repeat(24)}`,
      message,
      expires_at: expiresAt ?? exp,
    });
    const e = await refusal(rotateAgentPassportHolderKey(AUTH, NEXT_HOLDER, opts));
    expect(e.code).toBe("challenge_message_unexpected");
    expect(confirmed).toEqual([]);
  });
});

/** Records what goes on the wire and answers with `answer`. */
function wire(answer: () => Response) {
  const sent: { method: string; url: URL; header: string; bytes: Buffer }[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push({
      method: String(init?.method),
      url: new URL(String(input)),
      header: new Headers(init?.headers).get("AIFP-Passport-Signature") ?? "",
      bytes: init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0),
    });
    return answer();
  }) as typeof fetch;
  return { sent, opts: { baseUrl: ISS, fetch: fetchImpl, now: () => NOW } };
}

function headerParts(header: string) {
  return Object.fromEntries([...header.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]])) as Record<
    string,
    string
  >;
}

describe("request signature properties", () => {
  const AUTH = { agentId: V.agent_id, holderPrivateKey: HOLDER.private_key_b64 };
  const holderKey = createPublicKey({ key: Buffer.from(HOLDER.public_key_b64, "base64"), format: "der", type: "spki" });

  it("the body bytes sent are the bytes hashed and signed", async () => {
    const { sent, opts } = wire(() => json({ error: "stop" }, 400));
    await refusal(updateAgentPassport(AUTH, { displayName: 'Research Bot «Ω» "q" \\ é', walletsPublic: true }, opts));
    const [request] = sent;
    const p = headerParts(request!.header);
    const base = [
      "aifp-passport-request-v1",
      "PATCH",
      "/v1/passports/me",
      p.ts,
      p.nonce,
      createHash("sha256").update(request!.bytes).digest("hex"),
    ].join("\n");
    expect(p.agent_id).toBe(V.agent_id);
    expect(p.ts).toBe(String(NOW));
    expect(verify(null, Buffer.from(base), holderKey, Buffer.from(p.sig!, "base64"))).toBe(true);
    expect(JSON.parse(request!.bytes.toString("utf8"))).toEqual({
      display_name: 'Research Bot «Ω» "q" \\ é',
      wallets_public: true,
    });
  });

  it("the query is part of the signed path", () => {
    const nonceFixed = "AQEBAQEBAQEBAQEBAQEBAQ";
    const base = { agentId: V.agent_id, holderPrivateKey: HOLDER.private_key_b64, method: "GET", ts: NOW };
    const a = agentPassportRequestSignature({ ...base, path: "/v1/passports/me/events?limit=10", nonce: nonceFixed });
    const b = agentPassportRequestSignature({ ...base, path: "/v1/passports/me/events?limit=11", nonce: nonceFixed });
    expect(a.baseString.split("\n")[2]).toBe("/v1/passports/me/events?limit=10");
    expect(a.header).not.toBe(b.header);
  });

  it("a base with a path prefix signs the full path as sent", async () => {
    const { sent, opts } = wire(() => json({ error: "stop" }, 400));
    await refusal(getAgentPassport(AUTH, { ...opts, baseUrl: `${ISS}/prefix` }));
    const p = headerParts(sent[0]!.header);
    const base = [
      "aifp-passport-request-v1",
      "GET",
      "/prefix/v1/passports/me",
      p.ts,
      p.nonce,
      createHash("sha256").update("").digest("hex"),
    ];
    expect(verify(null, Buffer.from(base.join("\n")), holderKey, Buffer.from(p.sig!, "base64"))).toBe(true);
  });

  it("two calls use different nonces, each 16 bytes", async () => {
    const { sent, opts } = wire(() => json({ error: "stop" }, 503));
    await refusal(getAgentPassport(AUTH, opts));
    await refusal(getAgentPassport(AUTH, opts));
    const [a, b] = sent.map((s) => headerParts(s.header).nonce!);
    expect(a).not.toBe(b);
    expect(Buffer.from(a!, "base64url")).toHaveLength(16);
    expect(Buffer.from(b!, "base64url")).toHaveLength(16);
  });

  it("an error carries the backend's code and status, nothing else from the body", async () => {
    const { opts } = wire(() => json({ error: "passport_signature_invalid", detail: "secret-sentinel" }, 401));
    const e = await refusal(getAgentPassport(AUTH, opts));
    expect(e).toMatchObject({ code: "passport_signature_invalid", status: 401 });
    expect(JSON.stringify({ ...e, message: e.message })).not.toContain("secret-sentinel");
  });
});
