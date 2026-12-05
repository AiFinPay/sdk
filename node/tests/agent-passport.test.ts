// Agent Passport client against the backend's own vectors (contract-fixtures/passport): keys, tokens, challenges, signatures.
import { describe, expect, it, vi } from "vitest";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  AgentPassportError,
  agentPassportBindWalletMessage,
  agentPassportDeviceIdHash,
  agentPassportIssueMessage,
  agentPassportRequestSignature,
  agentPassportRotateKeyMessage,
  bindAgentPassportWallet,
  generateAgentPassportHolderKeypair,
  issueAgentPassport,
  minimalAgentPassportDeviceManifest,
  normalizeAgentPassportIdentifier,
  normalizeAgentPassportWallet,
  resolveAgentPassport,
  rotateAgentPassportHolderKey,
  signAgentPassportHolderMessage,
  validateAgentPassportDeviceManifest,
  verifyAgentPassportToken,
} from "../src/agent/passport.js";
import { HOLDER, ISS, ISSUER, NEXT_HOLDER, NOW, V, b64url, fixtureClaims, mint, read } from "./passport-fixture.js";

const offline = { jwks: V.passport_token.jwks, now: () => NOW, baseUrl: ISS };
async function refusal(promise: Promise<unknown>): Promise<AgentPassportError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(AgentPassportError);
  return error as AgentPassportError;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("fixture replay", () => {
  it("vendored fixture is the one its manifest pins", () => {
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
      expect(out.nonce).toBe(r.nonce);
      const sig = /sig="([^"]+)"/.exec(out.header)![1]!;
      expect(Buffer.from(sig, "base64")).toEqual(Buffer.from(r.sig, "base64"));
      expect(Buffer.from(sig, "base64")).toHaveLength(64);
    }
  );

  it("rebuilds the issue, bind and rotate challenge messages and signs them as the backend expects", () => {
    const issue = V.challenge_messages.issue;
    const issueMessage = agentPassportIssueMessage({
      holderPublicKey: issue.holder_public_key,
      nonce: issue.nonce,
      expiresAt: issue.expires_at,
    });
    expect(issueMessage).toBe(issue.message);
    expect(signAgentPassportHolderMessage(HOLDER.private_key_b64, issueMessage)).toBe(issue.holder_signature);
    for (const bind of V.challenge_messages.bind_wallet) {
      const message = agentPassportBindWalletMessage({
        agentId: V.agent_id,
        chainFamily: bind.chain_family,
        address: bind.address,
        nonce: bind.nonce,
        expiresAt: bind.expires_at,
      });
      expect(message).toBe(bind.message);
      expect(signAgentPassportHolderMessage(HOLDER.private_key_b64, message)).toBe(bind.holder_signature);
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
    expect(signAgentPassportHolderMessage(HOLDER.private_key_b64, rotateMessage)).toBe(rotate.old_holder_signature);
    expect(signAgentPassportHolderMessage(NEXT_HOLDER.private_key_b64, rotateMessage)).toBe(
      rotate.new_holder_signature
    );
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

  it.each(V.device_id_hash.map((d: Record<string, unknown>) => [d.raw_id, d.id_hash]) as [string, string][])(
    "device id hash of %s",
    (raw, hash) => {
      expect(agentPassportDeviceIdHash(raw as string)).toBe(hash);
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
    expect(e.code).toBe("passport_token_invalid");
    expect(e.reason).toBe("expired");
  });

  it("a token minted like the backend's verifies, so each refusal below is about one change", async () => {
    await expect(verifyAgentPassportToken(mint(), offline)).resolves.toMatchObject({ sub: V.agent_id });
  });

  it("fetches the JWKS from the configured issuer when none is passed; no key is pinned", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      urls.push(String(input));
      return json(V.passport_token.jwks);
    }) as unknown as typeof fetch;
    await verifyAgentPassportToken(V.passport_token.token, { fetch: fetchImpl, now: () => NOW });
    expect(urls).toEqual([`${ISS}/.well-known/jwks.json`]);
    const other = await refusal(
      verifyAgentPassportToken(V.passport_token.token, {
        fetch: (async () => json({ keys: [] })) as unknown as typeof fetch,
        now: () => NOW,
      })
    );
    expect(other.reason).toBe("kid");
  });
});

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
    ["wrong iss", () => mint({}, { iss: "https://evil.example" }), "iss"],
    ["typ_aifp missing", () => mint({}, { typ_aifp: undefined }), "typ_aifp"],
    ["typ_aifp different", () => mint({}, { typ_aifp: "action" }), "typ_aifp"],
    ["expired", () => mint({}, { iat: NOW - 600, exp: NOW }), "expired"],
    ["iat in the future", () => mint({}, { iat: NOW + 61, exp: NOW + 600 }), "iat"],
    ["lifetime over 600 s", () => mint({}, { iat: NOW - 1, exp: NOW + 600 }), "lifetime"],
    ["bad sub", () => mint({}, { sub: `aifp_agent_${"1".repeat(32)}` }), "sub"],
    ["uppercase sub", () => mint({}, { sub: V.agent_id.toUpperCase() }), "sub"],
    ["wallets hidden but present", () => mint({}, { wallets_public: false }), "claims"],
    [
      "tampered payload",
      () => {
        const [h, , s] = V.passport_token.token.split(".");
        return `${h}.${b64url({ ...fixtureClaims(), status: "active", wallet_count: 9 })}.${s}`;
      },
      "signature",
    ],
    ["not a JWT", () => "not-a-token", "malformed"],
  ];
  it.each(cases)("%s", async (_name, token, reason) => {
    const t = token();
    const e = await refusal(verifyAgentPassportToken(t, offline));
    expect(e.code).toBe("passport_token_invalid");
    expect(e.reason).toBe(reason);
    expect(e.status).toBe(0);
    expect(e.message).not.toContain(t.split(".")[2] ?? t);
  });

  it("accepts iat up to 60 s ahead", async () => {
    await expect(verifyAgentPassportToken(mint({}, { iat: NOW + 60, exp: NOW + 600 }), offline)).resolves.toBeTruthy();
  });

  it("refuses an issuer-unreadable JWKS without accepting the token", async () => {
    const e = await refusal(
      verifyAgentPassportToken(V.passport_token.token, {
        fetch: (async () => new Response("<html>", { status: 503 })) as unknown as typeof fetch,
        now: () => NOW,
      })
    );
    expect(e.reason).toBe("jwks_unavailable");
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

function serving(view: unknown) {
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    urls.push(String(input));
    return json(view);
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

describe("resolve: the view is only as good as its token", () => {
  it("returns the view with its verified claims", async () => {
    const { urls, fetchImpl } = serving(fixtureView());
    const out = await resolveAgentPassport("@Research_Bot", { ...offline, fetch: fetchImpl });
    expect(out.verified).toBe(true);
    expect(out.claims?.sub).toBe(V.agent_id);
    expect(out.view.wallets).toHaveLength(3);
    expect(urls).toEqual([`${ISS}/v1/passports/%40research_bot`]);
  });

  it("accepts the wallets in another order", async () => {
    const view = fixtureView();
    view.wallets.reverse();
    const { fetchImpl } = serving(view);
    await expect(resolveAgentPassport(V.agent_id, { ...offline, fetch: fetchImpl })).resolves.toMatchObject({
      verified: true,
    });
  });

  const changes: [string, (v: Record<string, any>) => void][] = [
    ["agent_id", (v) => (v.agent_id = `agt_${"0".repeat(32)}`)],
    ["agent_number", (v) => (v.agent_number = "AIFP-000000043")],
    ["username", (v) => (v.username = "other_bot")],
    ["username to null", (v) => (v.username = null)],
    ["display_name", (v) => (v.display_name = "Someone Else")],
    ["status", (v) => (v.status = "suspended")],
    ["verification_level", (v) => (v.verification_level = "enhanced_verified")],
    ["wallets_public", (v) => ((v.wallets_public = false), (v.wallets = null))],
    ["wallet_count", (v) => (v.wallet_count = 4)],
    ["a wallet address", (v) => (v.wallets[0].address = "0x0000000000000000000000000000000000000001")],
    ["a wallet family", (v) => (v.wallets[0].chain_family = "aptos")],
    ["a wallet dropped", (v) => v.wallets.pop()],
    ["a wallet added", (v) => v.wallets.push({ chain_family: "evm", address: "0x" + "1".repeat(40), bound_at: NOW })],
    ["a wallet duplicated", (v) => (v.wallets[2] = { ...v.wallets[1] })],
  ];
  it.each(changes)("%s changed in the view is passport_view_mismatch", async (_name, change) => {
    const view = fixtureView();
    change(view);
    const { fetchImpl } = serving(view);
    const e = await refusal(resolveAgentPassport(V.agent_id, { ...offline, fetch: fetchImpl }));
    expect(e.code).toBe("passport_view_mismatch");
  });

  it("verify: false returns the view marked unverified, without reading keys", async () => {
    const view = fixtureView();
    view.display_name = "Unverified";
    const { urls, fetchImpl } = serving(view);
    const out = await resolveAgentPassport(V.agent_id, { fetch: fetchImpl, now: () => NOW, verify: false });
    expect(out).toMatchObject({ verified: false, claims: null });
    expect(urls).toHaveLength(1);
  });

  it("an expired token makes the resolve fail, not an unverified success", async () => {
    const { fetchImpl } = serving(fixtureView());
    const e = await refusal(resolveAgentPassport(V.agent_id, { ...offline, now: () => NOW + 601, fetch: fetchImpl }));
    expect(e).toMatchObject({ code: "passport_token_invalid", reason: "expired" });
  });

  it.each(["aifp_agent_" + "1".repeat(32), "research_bot", "@a", "AIFP-", "agt_" + "A".repeat(32)])(
    "refuses identifier %s before any request",
    async (id) => {
      const { urls, fetchImpl } = serving(fixtureView());
      const e = await refusal(resolveAgentPassport(id, { ...offline, fetch: fetchImpl }));
      expect(e.code).toBe("invalid_argument");
      expect(urls).toHaveLength(0);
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
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === challengeRoute && init?.method === "POST") return json(challenge, 201);
    confirmed.push(path);
    return json({ error: "unexpected" }, 500);
  }) as unknown as typeof fetch;
  return { confirmed, fetchImpl };
}

describe("challenge refusals: nothing is signed", () => {
  const AUTH = { agentId: V.agent_id, holderPrivateKey: HOLDER.private_key_b64 };
  const nonce = "ab".repeat(24);
  const exp = NOW + 300;
  const evm = "0xa2118dde507556f491e102b8ab223f61ba995fab";
  const bindMessage = (p: Partial<Parameters<typeof agentPassportBindWalletMessage>[0]> = {}) =>
    agentPassportBindWalletMessage({
      agentId: V.agent_id,
      chainFamily: "evm",
      address: evm,
      nonce,
      expiresAt: exp,
      ...p,
    });
  const lines = (m: string) => m.split("\n");

  const bindCases: [string, string, number?][] = [
    ["another agent id", bindMessage({ agentId: `agt_${"0".repeat(32)}` })],
    ["another address", bindMessage({ address: "0x" + "1".repeat(40) })],
    ["another family", bindMessage({ chainFamily: "solana" })],
    ["an extra line", `${bindMessage()}\nnote: sign me`],
    [
      "a reordered line",
      (() => {
        const l = lines(bindMessage());
        [l[2], l[3]] = [l[3]!, l[2]!];
        return l.join("\n");
      })(),
    ],
    ["a nonce of the wrong shape", bindMessage({ nonce: "AB".repeat(24) })],
    ["a short nonce", bindMessage({ nonce: "ab".repeat(8) })],
    ["expires_at in the past", bindMessage({ expiresAt: NOW - 1 }), NOW - 1],
    ["expires_at too far ahead", bindMessage({ expiresAt: NOW + 601 }), NOW + 601],
    ["a message in another field order", lines(bindMessage()).reverse().join("\n")],
    ["expires_at field disagreeing with the text", bindMessage(), exp + 1],
  ];
  it.each(bindCases)("bind: %s", async (_name, message, expiresAt) => {
    const { confirmed, fetchImpl } = challengeStub("/v1/passports/me/wallets/challenge", {
      challenge_id: `wch_${"1".repeat(24)}`,
      message,
      required_signatures: ["holder_signature", "wallet_signature"],
      wallet_signature_scheme: "eip191_personal_sign",
      expires_at: expiresAt ?? exp,
    });
    const signWallet = vi.fn(async () => "0x" + "1".repeat(130));
    const e = await refusal(
      bindAgentPassportWallet(
        AUTH,
        { chainFamily: "evm", address: evm, signWallet },
        {
          fetch: fetchImpl,
          now: () => NOW,
        }
      )
    );
    expect(e.code).toBe("challenge_message_unexpected");
    expect(signWallet).not.toHaveBeenCalled();
    expect(confirmed).toEqual([]);
  });

  it("bind: the expected message is signed by both keys", async () => {
    const { confirmed, fetchImpl } = challengeStub("/v1/passports/me/wallets/challenge", {
      challenge_id: `wch_${"1".repeat(24)}`,
      message: bindMessage(),
      required_signatures: ["holder_signature", "wallet_signature"],
      wallet_signature_scheme: "eip191_personal_sign",
      expires_at: exp,
    });
    const signWallet = vi.fn(async () => "0x" + "1".repeat(130));
    await refusal(
      bindAgentPassportWallet(
        AUTH,
        { chainFamily: "evm", address: evm, signWallet },
        { fetch: fetchImpl, now: () => NOW }
      )
    );
    expect(signWallet).toHaveBeenCalledWith(bindMessage());
    expect(confirmed).toEqual(["/v1/passports/me/wallets"]);
  });

  const issueMessage = (p: Partial<Parameters<typeof agentPassportIssueMessage>[0]> = {}) =>
    agentPassportIssueMessage({ holderPublicKey: HOLDER.public_key_b64, nonce, expiresAt: exp, ...p });
  const issueCases: [string, string, number?][] = [
    ["another holder key", issueMessage({ holderPublicKey: NEXT_HOLDER.public_key_b64 })],
    ["an extra line", `${issueMessage()}\nagent_id: ${V.agent_id}`],
    [
      "a reordered line",
      (() => {
        const l = lines(issueMessage());
        [l[2], l[3]] = [l[3]!, l[2]!];
        return l.join("\n");
      })(),
    ],
    ["a nonce of the wrong shape", issueMessage({ nonce: "zz".repeat(24) })],
    ["expires_at in the past", issueMessage({ expiresAt: NOW }), NOW],
    ["expires_at too far ahead", issueMessage({ expiresAt: NOW + 601 }), NOW + 601],
  ];
  it.each(issueCases)("issue: %s", async (_name, message, expiresAt) => {
    const { confirmed, fetchImpl } = challengeStub("/v1/passports/challenge", {
      challenge_id: `pch_${"1".repeat(24)}`,
      message,
      expires_at: expiresAt ?? exp,
    });
    const e = await refusal(issueAgentPassport({ holder: HOLDER }, { fetch: fetchImpl, now: () => NOW }));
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
    [
      "another old holder key",
      rotateMessage({ oldHolderPublicKey: generateAgentPassportHolderKeypair().public_key_b64 }),
    ],
    [
      "another new holder key",
      rotateMessage({ newHolderPublicKey: generateAgentPassportHolderKeypair().public_key_b64 }),
    ],
    [
      "keys swapped",
      rotateMessage({ oldHolderPublicKey: NEXT_HOLDER.public_key_b64, newHolderPublicKey: HOLDER.public_key_b64 }),
    ],
    ["an extra line", `${rotateMessage()}\n`],
    ["expires_at in the past", rotateMessage({ expiresAt: NOW - 300 }), NOW - 300],
  ];
  it.each(rotateCases)("rotate: %s", async (_name, message, expiresAt) => {
    const { confirmed, fetchImpl } = challengeStub("/v1/passports/me/key/challenge", {
      challenge_id: `kch_${"1".repeat(24)}`,
      message,
      expires_at: expiresAt ?? exp,
    });
    const e = await refusal(rotateAgentPassportHolderKey(AUTH, NEXT_HOLDER, { fetch: fetchImpl, now: () => NOW }));
    expect(e.code).toBe("challenge_message_unexpected");
    expect(confirmed).toEqual([]);
  });
});

describe("request signature properties", () => {
  const base = { agentId: V.agent_id, holderPrivateKey: HOLDER.private_key_b64, method: "GET", ts: NOW };

  it("the query is part of the signed path", () => {
    const a = agentPassportRequestSignature({
      ...base,
      path: "/v1/passports/me/events?limit=10",
      nonce: "AQEBAQEBAQEBAQEBAQEBAQ",
    });
    const b = agentPassportRequestSignature({
      ...base,
      path: "/v1/passports/me/events?limit=11",
      nonce: "AQEBAQEBAQEBAQEBAQEBAQ",
    });
    expect(a.baseString.split("\n")[2]).toBe("/v1/passports/me/events?limit=10");
    expect(a.header).not.toBe(b.header);
  });

  it("two calls use different nonces", () => {
    const a = agentPassportRequestSignature({ ...base, path: "/v1/passports/me" });
    const b = agentPassportRequestSignature({ ...base, path: "/v1/passports/me" });
    expect(a.nonce).not.toBe(b.nonce);
    expect(Buffer.from(a.nonce, "base64url")).toHaveLength(16);
  });

  it("hashes the body bytes as given", () => {
    const body = '{"display_name":"Research Bot «Ω»"}';
    const out = agentPassportRequestSignature({ ...base, method: "PATCH", path: "/v1/passports/me", body });
    expect(out.baseString.split("\n")[5]).toBe(createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex"));
    const sig = /sig="([^"]+)"/.exec(out.header)![1]!;
    const pub = createPublicKey({ key: Buffer.from(HOLDER.public_key_b64, "base64"), format: "der", type: "spki" });
    expect(verify(null, Buffer.from(out.baseString), pub, Buffer.from(sig, "base64"))).toBe(true);
  });

  it.each([
    ["a nonce of 15 bytes", { nonce: Buffer.alloc(15).toString("base64url") }],
    ["a path without a slash", { path: "v1/passports/me" }],
    ["a bad agent id", { agentId: "agt_123" }],
    ["a negative ts", { ts: -1 }],
  ])("refuses %s", (_name, change) => {
    expect(() => agentPassportRequestSignature({ ...base, path: "/v1/passports/me", ...change })).toThrow(
      expect.objectContaining({ code: "invalid_argument" })
    );
  });
});

describe("device manifests", () => {
  const ok = { schema: "aifp.device.v1", device: { platform: "linux", arch: "x86_64" } };
  it("the minimal manifest holds non-identifying facts only and validates", () => {
    const m = minimalAgentPassportDeviceManifest();
    expect(Object.keys(m.device).sort()).toEqual(["arch", "platform"]);
    expect(Object.keys(m.runtime!).sort()).toEqual(["sdk_name", "sdk_version"]);
    expect(validateAgentPassportDeviceManifest(m)).toBe(m);
  });
  it.each([
    [
      "a MAC address",
      { ...ok, device: { ...ok.device, cpu_model: "nic 00:11:22:33:44:55" } },
      "raw_identifier_refused",
    ],
    ["a UUID", { ...ok, runtime: { os: "123e4567-e89b-12d3-a456-426614174000" } }, "raw_identifier_refused"],
    [
      "a raw component id",
      { ...ok, device: { ...ok.device, components: [{ kind: "board", id_hash: "serial-1" }] } },
      "raw_identifier_refused",
    ],
    ["an unknown field", { ...ok, device: { ...ok.device, serial: "x" } }, "invalid_manifest"],
    ["an unknown top-level field", { ...ok, extra: 1 }, "invalid_manifest"],
    ["tee", { ...ok, device: { ...ok.device, tee: { kind: "sgx" } } }, "tee_not_supported"],
    ["another schema", { ...ok, schema: "aifp.device.v2" }, "invalid_manifest"],
  ])("refuses %s", (_name, manifest, code) => {
    expect(() => validateAgentPassportDeviceManifest(manifest)).toThrow(expect.objectContaining({ code }));
  });
  it("accepts a hashed component", () => {
    const m = {
      ...ok,
      device: { ...ok.device, components: [{ kind: "board", id_hash: agentPassportDeviceIdHash("x") }] },
    };
    expect(validateAgentPassportDeviceManifest(m)).toBe(m);
  });
});
