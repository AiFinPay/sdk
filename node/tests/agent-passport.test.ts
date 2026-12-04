// AIFP-3 client against the backend's own vectors (contract-fixtures/aifp3), pinned keys and signed requests.
import { describe, expect, it } from "vitest";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AGENT_PASSPORT_ISSUER_KEYS,
  agentPassportActionMessage,
  agentPassportActionRequestMessage,
  agentPassportHolderFingerprint,
  agentPassportIssueMessage,
  agentPassportIssuerKeyId,
  agentPassportWallet,
  agentPassportWalletBindingMessage,
  agentPassportWalletChallengeRequestMessage,
  bindAgentPassportWallet,
  checkAgentPassport,
  generateAgentPassportHolderKeypair,
  issueAgentPassport,
  normalizeAgentPassportIdentifier,
  normalizeAgentPassportWallet,
  resolveAgentPassport,
  revokeAgentPassportWallet,
  rotateAgentPassportHolder,
  signAgentPassportHolderMessage,
  verifyAgentPassportIssuerSignature,
  type AgentPassportHolderKeypair,
  type AgentPassportIdentity,
  type AgentPassportIssuerKey,
} from "../src/agent/passport.js";

const DIR = new URL("../../contract-fixtures/aifp3/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, DIR), "utf8");
const V = JSON.parse(read("vectors.json"));
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

// The fixture's test keys come from public labels, as in the backend generator.
function labelled(label: string): AgentPassportHolderKeypair {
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
const PIN: AgentPassportIssuerKey = {
  key_id: V.issuer.key_id,
  public_key_spki_der_b64: V.issuer.public_key_spki_der_b64,
};
const HOLDER = labelled(V.holder.label);
const NOW: number = V.now;
const fixture = (): AgentPassportIdentity => structuredClone(V.passport);

// An independent canonical form and signer, so the SDK's own is under test.
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`)
    .join(",")}}`;
}

function signAs(issuer: AgentPassportHolderKeypair, passport: AgentPassportIdentity): AgentPassportIdentity {
  const keyId = agentPassportIssuerKeyId(issuer.public_key_b64);
  const { issuer: _proof, integrity_state: _state, protected_payload_hash: _hash, ...fields } = passport;
  const wallets = [...fields.wallets].sort((a, b) =>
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
  it("vendored fixture is the one its manifest pins", () => {
    const manifest = JSON.parse(read("MANIFEST.json"));
    expect(manifest.files).toEqual({ "vectors.json": createHash("sha256").update(read("vectors.json")).digest("hex") });
  });

  it("normalizes every address as the issuer does, refusals included", () => {
    for (const c of V.addresses) {
      if (c.error) expect(() => normalizeAgentPassportWallet(c.network, c.address), c.address).toThrow(/./);
      if (c.error)
        expect(
          (() => {
            try {
              normalizeAgentPassportWallet(c.network, c.address);
            } catch (e) {
              return (e as { code: string }).code;
            }
          })()
        ).toBe(c.error);
      else expect(normalizeAgentPassportWallet(c.network, c.address), c.address).toEqual(c.normalized);
    }
  });

  it("builds and signs the issue message byte for byte", () => {
    expect(agentPassportIssuerKeyId(ISSUER.public_key_b64)).toBe(V.issuer.key_id);
    expect(HOLDER.public_key_b64).toBe(V.holder.public_key);
    expect(agentPassportHolderFingerprint(HOLDER.public_key_b64)).toBe(V.holder.fingerprint);
    for (const v of V.issue) {
      const message = agentPassportIssueMessage({
        holder_public_key: HOLDER.public_key_b64,
        display_name: v.display_name,
        issued_at: v.issued_at,
      });
      expect(message).toBe(v.message);
      expect(signAgentPassportHolderMessage(HOLDER.private_key_b64, message)).toBe(v.holder_signature);
    }
  });

  it("builds the wallet challenge request from the normalized wallet, and the binding message", () => {
    const r = V.wallet_challenge_request;
    const wallet = normalizeAgentPassportWallet(r.network, r.address);
    expect(wallet).toEqual(r.normalized);
    const message = agentPassportWalletChallengeRequestMessage({
      agent_id: r.agent_id,
      ...wallet,
      requested_at: r.requested_at,
    });
    expect(message).toBe(r.message);
    expect(signAgentPassportHolderMessage(HOLDER.private_key_b64, message)).toBe(r.holder_signature);
    const b = V.wallet_binding;
    expect(
      agentPassportWalletBindingMessage({
        agent_id: b.agent_id,
        holder_key: V.holder.fingerprint,
        network: b.network,
        chain_ref: b.chain_ref,
        address: b.address,
        nonce: b.nonce,
        expires_at: b.expires_at,
      })
    ).toBe(b.message);
  });

  it("builds both holder action requests and action messages byte for byte", () => {
    for (const a of V.actions) {
      const payload = { action: a.action, ...a.payload };
      const request = agentPassportActionRequestMessage({
        agent_id: V.passport.agent_id,
        payload,
        requested_at: a.requested_at,
      });
      expect(request).toBe(a.request_message);
      expect(signAgentPassportHolderMessage(HOLDER.private_key_b64, request)).toBe(a.request_holder_signature);
      expect(
        agentPassportActionMessage({
          agent_id: V.passport.agent_id,
          holder_key: V.holder.fingerprint,
          payload,
          nonce: "cd".repeat(24),
          expires_at: a.requested_at + 660,
        })
      ).toBe(a.message);
    }
  });
});

describe("AIFP-3 passport verification against pinned issuer keys", () => {
  it("accepts the served passport; mixed-case Solana wallets sort by code unit, not locale", () => {
    const p = fixture();
    expect(p.wallets.filter((w) => w.network === "solana").map((w) => w.address[0])).toEqual(["B", "a"]);
    expect(checkAgentPassport(p, { trustedIssuerKeys: [PIN], now: NOW })).toBe("ok");
    expect(
      checkAgentPassport({ ...p, wallets: [...p.wallets].reverse() }, { trustedIssuerKeys: [PIN], now: NOW })
    ).toBe("ok");
    expect(verifyAgentPassportIssuerSignature(p, PIN.public_key_spki_der_b64, { now: NOW })).toBe(true);
  });

  it("refuses any change to a signed field, an added wallet, or another schema", () => {
    const ok = { trustedIssuerKeys: [PIN], now: NOW };
    const p = fixture();
    expect(checkAgentPassport({ ...p, status: "suspended" }, ok)).toBe("payload_hash_mismatch");
    expect(checkAgentPassport({ ...p, display_name: "Other" }, ok)).toBe("payload_hash_mismatch");
    expect(checkAgentPassport({ ...p, valid_until: p.valid_until + 1 }, ok)).toBe("payload_hash_mismatch");
    const extra = {
      ...p.wallets[0],
      address: "0x9999999999999999999999999999999999999999",
      status: "revoked" as const,
    };
    expect(checkAgentPassport({ ...p, wallets: [...p.wallets, extra] }, ok)).toBe("payload_hash_mismatch");
    const moved = p.wallets.map((w) => (w.network === "polygon" ? { ...w, is_primary: false } : w));
    expect(checkAgentPassport({ ...p, wallets: moved }, ok)).toBe("payload_hash_mismatch");
    expect(checkAgentPassport({ ...p, schema: "aifp3.passport.vnext" }, ok)).toBe("schema_unsupported");
    expect(checkAgentPassport({ ...p, integrity_state: "failed" }, ok)).toBe("integrity_failed");
    const forged = { ...p, issuer: { ...p.issuer, signature: Buffer.alloc(64, 1).toString("base64") } };
    expect(checkAgentPassport(forged, ok)).toBe("issuer_signature_invalid");
  });

  it("trusts only a pinned key named by issuer.key_id, never the key the passport carries", () => {
    const attacker = generateAgentPassportHolderKeypair();
    const p = signAs(attacker, { ...fixture(), username: "@attacker" });
    expect(checkAgentPassport(p, { trustedIssuerKeys: [PIN], now: NOW })).toBe("issuer_key_not_trusted");
    const borrowedId = { ...p, issuer: { ...p.issuer, key_id: PIN.key_id } };
    expect(checkAgentPassport(borrowedId, { trustedIssuerKeys: [PIN], now: NOW })).toBe("issuer_key_not_trusted");
    const mislabelled = { key_id: PIN.key_id, public_key_spki_der_b64: attacker.public_key_b64 };
    const signedWithPinId = { ...p, issuer: { ...p.issuer, key_id: PIN.key_id } };
    expect(checkAgentPassport(signedWithPinId, { trustedIssuerKeys: [mislabelled], now: NOW })).toBe(
      "issuer_key_not_trusted"
    );
    expect(checkAgentPassport(fixture(), { now: NOW })).toBe(
      AGENT_PASSPORT_ISSUER_KEYS.some((k) => k.key_id === PIN.key_id) ? "ok" : "issuer_key_not_trusted"
    );
  });

  it("ships only issuer pins whose key_id derives from their Ed25519 SPKI key", () => {
    for (const k of AGENT_PASSPORT_ISSUER_KEYS) {
      const der = Buffer.from(k.public_key_spki_der_b64, "base64");
      expect(der.toString("base64")).toBe(k.public_key_spki_der_b64);
      expect(der.toString("hex")).toMatch(/^302a300506032b6570032100[0-9a-f]{64}$/);
      expect(k.key_id).toBe(agentPassportIssuerKeyId(k.public_key_spki_der_b64));
    }
    expect(new Set(AGENT_PASSPORT_ISSUER_KEYS.map((k) => k.key_id)).size).toBe(AGENT_PASSPORT_ISSUER_KEYS.length);
  });

  it("refuses an expired answer after five minutes of clock leeway, and one valid for more than a day", () => {
    const ok = { trustedIssuerKeys: [PIN] };
    const p = fixture();
    expect(checkAgentPassport(p, { ...ok, now: p.valid_until + 300 })).toBe("ok");
    expect(checkAgentPassport(p, { ...ok, now: p.valid_until + 301 })).toBe("passport_expired");
    const long = signAs(ISSUER, { ...fixture(), valid_until: NOW + 86401 });
    expect(checkAgentPassport(long, { ...ok, now: NOW })).toBe("validity_too_long");
    expect(checkAgentPassport(signAs(ISSUER, { ...fixture(), valid_until: NOW + 86400 }), { ...ok, now: NOW })).toBe(
      "ok"
    );
  });

  it("a retired key vouches only up to its not_after, for the whole validity of the answer", () => {
    const p = fixture();
    const retired = (notAfter: number) => ({ trustedIssuerKeys: [{ ...PIN, not_after: notAfter }], now: NOW });
    expect(checkAgentPassport(p, retired(p.valid_until))).toBe("ok");
    expect(checkAgentPassport(p, retired(p.valid_until - 1))).toBe("issuer_key_retired");
    expect(checkAgentPassport(p, { ...retired(NOW + 10), now: NOW + 11 })).toBe("issuer_key_retired");
  });
});

type Seen = { path: string; body: Record<string, unknown> };

/** A stand-in issuer that checks each signed request the way the backend does and answers signed passports. */
type Tamper = (c: Record<string, unknown>) => Record<string, unknown>;
function standInIssuer(opts: { tamperChallenge?: Tamper; tamperAction?: Tamper } = {}) {
  const seen: Seen[] = [];
  let state: AgentPassportIdentity = {
    ...fixture(),
    holder_public_key: HOLDER.public_key_b64,
    display_name: null,
    username: null,
    wallets: [],
    valid_until: NOW + 3600,
  };
  let pendingMessage = "";
  let pendingAction: Record<string, string> = {};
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
    const id = state.agent_id;
    if (url.pathname.startsWith("/api/agent/resolve/")) return answer({ agent: signAs(ISSUER, state) });
    if (url.pathname === "/api/aifp3/passports") {
      const message = agentPassportIssueMessage(body);
      if ("username" in body || !holderOk(body.holder_public_key, message, body.holder_signature))
        return answer({ error: "holder_signature_invalid" }, 400);
      state = { ...state, holder_public_key: body.holder_public_key, display_name: body.display_name };
      return answer({ passport: signAs(ISSUER, state) }, 201);
    }
    if (url.pathname === `/api/aifp3/passports/${id}/wallets/challenge`) {
      const request = agentPassportWalletChallengeRequestMessage({ agent_id: id, ...body });
      if (!holderOk(state.holder_public_key, request, body.holder_signature))
        return answer({ error: "holder_signature_invalid" }, 400);
      const challenge = {
        challenge_id: `a3c_${"1".repeat(24)}`,
        agent_id: id,
        network: body.network,
        chain_family: "evm",
        chain_ref: "eip155:137",
        address: body.address,
        nonce: "ab".repeat(24),
        expires_at: NOW + 660,
        message: "",
      };
      challenge.message = agentPassportWalletBindingMessage({
        ...challenge,
        holder_key: agentPassportHolderFingerprint(state.holder_public_key),
      });
      pendingMessage = challenge.message;
      return answer({ challenge: opts.tamperChallenge ? opts.tamperChallenge(challenge) : challenge }, 201);
    }
    if (url.pathname === `/api/aifp3/passports/${id}/wallets/confirm`) {
      if (
        !holderOk(state.holder_public_key, pendingMessage, body.holder_signature) ||
        body.wallet_signature !== "0xwallet"
      )
        return answer({ error: "holder_signature_invalid" }, 400);
      const address = /address=(.*)/.exec(pendingMessage)![1];
      state = {
        ...state,
        wallets: [
          ...state.wallets,
          {
            network: "polygon",
            chain_family: "evm",
            chain_ref: "eip155:137",
            address,
            public_key: null,
            is_primary: true,
            status: "active",
            verified_at: NOW,
          },
        ],
      };
      return answer({ ok: true, passport: signAs(ISSUER, state) });
    }
    if (url.pathname === `/api/aifp3/passports/${id}/actions/challenge`) {
      const payload =
        body.action === "revoke_wallet"
          ? { action: body.action, network: body.network, chain_ref: "eip155:137", address: body.address }
          : { action: body.action, new_holder_public_key: body.new_holder_public_key };
      const request = agentPassportActionRequestMessage({ agent_id: id, payload, requested_at: body.requested_at });
      if (!holderOk(state.holder_public_key, request, body.holder_signature))
        return answer({ error: "holder_signature_invalid" }, 400);
      const challenge = {
        challenge_id: `a3a_${"2".repeat(24)}`,
        agent_id: id,
        nonce: "cd".repeat(24),
        expires_at: NOW + 660,
      };
      pendingMessage = agentPassportActionMessage({
        ...challenge,
        holder_key: agentPassportHolderFingerprint(state.holder_public_key),
        payload,
      });
      pendingAction = payload;
      const sent = { ...challenge, message: pendingMessage };
      return answer({ challenge: opts.tamperAction ? opts.tamperAction(sent) : sent }, 201);
    }
    if (url.pathname === `/api/aifp3/passports/${id}/actions/confirm`) {
      const payload = pendingAction;
      if (!holderOk(state.holder_public_key, pendingMessage, body.holder_signature))
        return answer({ error: "holder_signature_invalid" }, 400);
      if (payload.action === "rotate_holder") {
        if (!holderOk(payload.new_holder_public_key, pendingMessage, body.new_holder_signature))
          return answer({ error: "new_holder_signature_invalid" }, 400);
        state = { ...state, holder_public_key: payload.new_holder_public_key };
      } else state = { ...state, wallets: state.wallets.filter((w) => w.address !== payload.address) };
      return answer({ ok: true, passport: signAs(ISSUER, state) });
    }
    return answer({ error: "not_found" }, 404);
  }) as typeof fetch;
  return {
    fetchImpl,
    seen,
    get state() {
      return state;
    },
  };
}

const BASE = "https://aifinpay.example";
const opts = (fetchImpl: typeof fetch) => ({ fetchImpl, trustedIssuerKeys: [PIN], now: NOW });

describe("AIFP-3 signed requests", () => {
  it("issue signs issued_at with the holder key and never sends a username", async () => {
    const issuer = standInIssuer();
    const p = await issueAgentPassport(
      { holder: HOLDER, display_name: "Research Bot", username: "@squat" } as never,
      BASE,
      opts(issuer.fetchImpl)
    );
    expect(p.holder_public_key).toBe(HOLDER.public_key_b64);
    const sent = issuer.seen[0].body;
    expect(Object.keys(sent).sort()).toEqual(["display_name", "holder_public_key", "holder_signature", "issued_at"]);
    expect(sent.issued_at).toBe(NOW);
  });

  it("resolve refuses an answer for another agent and fails closed with no pinned key", async () => {
    const issuer = standInIssuer();
    await expect(
      resolveAgentPassport(issuer.state.agent_id, BASE, issuer.fetchImpl, { trustedIssuerKeys: [PIN], now: NOW })
    ).resolves.toBeTruthy();
    await expect(
      resolveAgentPassport(`aifp_agent_${"f".repeat(32)}`, BASE, issuer.fetchImpl, {
        trustedIssuerKeys: [PIN],
        now: NOW,
      })
    ).rejects.toMatchObject({ code: "agent_mismatch" });
    await expect(
      resolveAgentPassport("AIFP-43", BASE, issuer.fetchImpl, { trustedIssuerKeys: [PIN], now: NOW })
    ).rejects.toMatchObject({
      code: "agent_mismatch",
    });
    if (!AGENT_PASSPORT_ISSUER_KEYS.some((k) => k.key_id === PIN.key_id))
      await expect(
        resolveAgentPassport(issuer.state.agent_id, BASE, issuer.fetchImpl, { now: NOW })
      ).rejects.toMatchObject({
        code: "issuer_key_not_trusted",
      });
  });

  it("binds a wallet: signed request with the normalized address, then holder and wallet signatures", async () => {
    const issuer = standInIssuer();
    const signed: string[] = [];
    const p = await bindAgentPassportWallet(
      issuer.state.agent_id,
      {
        holder: HOLDER,
        network: " Polygon ",
        address: "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01",
        signWallet: (message) => {
          signed.push(message);
          return { signature: "0xwallet" };
        },
      },
      BASE,
      opts(issuer.fetchImpl)
    );
    const request = issuer.seen.find((s) => s.path.endsWith("/wallets/challenge"))!.body;
    expect(request).toMatchObject({
      network: "polygon",
      address: "0xabcdef0123456789abcdef0123456789abcdef01",
      requested_at: NOW,
    });
    expect(signed).toHaveLength(1);
    expect(signed[0]).toContain("address=0xabcdef0123456789abcdef0123456789abcdef01");
    expect(agentPassportWallet(p, "polygon").address).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
  });

  it("never signs a challenge that is not the binding it asked for", async () => {
    for (const tamper of [
      (c: Record<string, unknown>) => ({ ...c, message: "AiFinPay-claim:polygon:0xabc:00" }),
      (c: Record<string, unknown>) => ({ ...c, address: "0x0000000000000000000000000000000000000001" }),
      (c: Record<string, unknown>) => ({
        ...c,
        message: String(c.message).replace(/holder_key=\w+/, "holder_key=0000000000000000"),
      }),
    ]) {
      const issuer = standInIssuer({ tamperChallenge: tamper });
      let walletSigned = false;
      await expect(
        bindAgentPassportWallet(
          issuer.state.agent_id,
          {
            holder: HOLDER,
            network: "polygon",
            address: "0xabcdef0123456789abcdef0123456789abcdef01",
            signWallet: () => {
              walletSigned = true;
              return { signature: "0xwallet" };
            },
          },
          BASE,
          opts(issuer.fetchImpl)
        )
      ).rejects.toMatchObject({ code: "challenge_mismatch" });
      expect(walletSigned).toBe(false);
      expect(issuer.seen.some((s) => s.path.endsWith("/wallets/confirm"))).toBe(false);
    }
  });

  it("revokes a wallet with a signed action request that names its chain_ref", async () => {
    const issuer = standInIssuer();
    const bind = { holder: HOLDER, network: "polygon", address: "0xabcdef0123456789abcdef0123456789abcdef01" };
    await bindAgentPassportWallet(
      issuer.state.agent_id,
      { ...bind, signWallet: () => ({ signature: "0xwallet" }) },
      BASE,
      opts(issuer.fetchImpl)
    );
    const p = await revokeAgentPassportWallet(issuer.state.agent_id, bind, BASE, opts(issuer.fetchImpl));
    expect(p.wallets).toEqual([]);
    const request = issuer.seen.find((s) => s.path.endsWith("/actions/challenge"))!.body;
    expect(Object.keys(request).sort()).toEqual(["action", "address", "holder_signature", "network", "requested_at"]);
  });

  it("never signs an action challenge that is not the action it asked for", async () => {
    const attacker = generateAgentPassportHolderKeypair();
    for (const tamper of [
      (c: Record<string, unknown>) => ({
        ...c,
        message: String(c.message).replace(
          /new_holder_public_key=.*/,
          `new_holder_public_key=${attacker.public_key_b64}`
        ),
      }),
      (c: Record<string, unknown>) => ({ ...c, message: String(c.message).replace("rotate_holder", "revoke_wallet") }),
      (c: Record<string, unknown>) => ({ ...c, nonce: "ef".repeat(24) }),
      (c: Record<string, unknown>) => ({ ...c, agent_id: `aifp_agent_${"9".repeat(32)}` }),
    ]) {
      const issuer = standInIssuer({ tamperAction: tamper });
      await expect(
        rotateAgentPassportHolder(
          issuer.state.agent_id,
          { holder: HOLDER, new_holder: generateAgentPassportHolderKeypair() },
          BASE,
          opts(issuer.fetchImpl)
        )
      ).rejects.toMatchObject({ code: "challenge_mismatch" });
      expect(issuer.seen.some((s) => s.path.endsWith("/actions/confirm"))).toBe(false);
    }
  });

  it("rotates the holder with both keys signing the action", async () => {
    const issuer = standInIssuer();
    const next = generateAgentPassportHolderKeypair();
    const p = await rotateAgentPassportHolder(
      issuer.state.agent_id,
      { holder: HOLDER, new_holder: next },
      BASE,
      opts(issuer.fetchImpl)
    );
    expect(p.holder_public_key).toBe(next.public_key_b64);
    const confirm = issuer.seen.find((s) => s.path.endsWith("/actions/confirm"))!.body;
    expect(typeof confirm.new_holder_signature).toBe("string");
    await expect(
      rotateAgentPassportHolder(
        issuer.state.agent_id,
        { holder: HOLDER, new_holder: next },
        BASE,
        opts(issuer.fetchImpl)
      )
    ).rejects.toMatchObject({ code: "holder_mismatch" });
  });
});

describe("identifiers and wallet selection", () => {
  it("normalizes usernames without changing immutable IDs", () => {
    expect(normalizeAgentPassportIdentifier("Research_Bot")).toBe("@research_bot");
    expect(normalizeAgentPassportIdentifier(`aifp_agent_${"a".repeat(32)}`)).toBe(`aifp_agent_${"a".repeat(32)}`);
    expect(normalizeAgentPassportIdentifier("aifp-42")).toBe("AIFP-42");
  });

  it("selects the primary active wallet and refuses blocked wallets or a failed passport", () => {
    const p = fixture();
    expect(agentPassportWallet(p, "solana").address[0]).toBe("B");
    expect(() => agentPassportWallet(p, "near")).toThrow(/no verified near wallet/);
    expect(() => agentPassportWallet({ ...p, integrity_state: "failed" }, "polygon")).toThrow(/integrity_failed/);
  });

  it("keeps the holder key local", () => {
    const holder = generateAgentPassportHolderKeypair();
    const { publicKey } = generateKeyPairSync("ed25519");
    expect(holder.public_key_b64).not.toBe(publicKey.export({ format: "der", type: "spki" }).toString("base64"));
    expect(signAgentPassportHolderMessage(holder.private_key_b64, "challenge")).toHaveLength(88);
  });
});
