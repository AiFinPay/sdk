// Agent Passport flows against a stub backend that checks every request signature the way the server does.
import { describe, expect, it, vi } from "vitest";
import { createHash, createPublicKey, verify } from "node:crypto";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyMessage } from "viem";
import {
  AgentPassportError,
  agentPassportBindWalletMessage,
  agentPassportIssueMessage,
  agentPassportRotateKeyMessage,
  bindAgentPassportWallet,
  findAgentPassportByWallet,
  getAgentPassport,
  getAgentPassportAddresses,
  getAgentPassportToken,
  issueAgentPassport,
  listAgentPassportDevices,
  listAgentPassportEvents,
  minimalAgentPassportDeviceManifest,
  reportAgentPassportDevice,
  revokeAgentPassportWallet,
  rotateAgentPassportHolderKey,
  updateAgentPassport,
  type AgentPassportChainFamily,
} from "../src/agent/passport.js";
import { SDK_USER_AGENT } from "../src/config/version.js";
import { HOLDER, ISS, NEXT_HOLDER, NOW, V } from "./passport-fixture.js";

const AGENT = V.agent_id as string;
const AUTH = { agentId: AGENT, holderPrivateKey: HOLDER.private_key_b64 };
const NONCE = "cd".repeat(24);
const EXP = NOW + 300;

type Handler = (req: { method: string; path: string; search: string; body: any; raw: Buffer }) => {
  status: number;
  body?: unknown;
};

/** The server side of the request signature: grammar, signature over the sent bytes, window, single-use nonce. */
class StubBackend {
  holderPublicKey = HOLDER.public_key_b64;
  nonces = new Set<string>();
  requests: { method: string; path: string; signed: boolean; body: any }[] = [];
  routes = new Map<string, Handler>();

  on(method: string, path: string, handler: Handler) {
    this.routes.set(`${method} ${path}`, handler);
    return this;
  }

  fetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const raw = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
    const headers = new Headers(init?.headers);
    expect(headers.get("User-Agent")).toBe(SDK_USER_AGENT);
    const header = headers.get("AIFP-Passport-Signature");
    const body = raw.length ? JSON.parse(raw.toString("utf8")) : undefined;
    this.requests.push({ method, path: url.pathname, signed: header !== null, body });
    if (url.pathname.startsWith("/v1/passports/me")) {
      if (!header || !this.verifySignature(header, method, `${url.pathname}${url.search}`, raw))
        return json({ error: "passport_signature_invalid" }, 401);
    } else expect(header).toBeNull();
    const handler = this.routes.get(`${method} ${url.pathname}`);
    if (!handler) return json({ error: "not_found" }, 404);
    const out = handler({ method, path: url.pathname, search: url.search, body, raw });
    return out.status === 204 ? new Response(null, { status: 204 }) : json(out.body, out.status);
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

  verifySignature(header: string, method: string, path: string, raw: Buffer): boolean {
    const m = /^agent_id="(agt_[0-9a-f]{32})", ts="(\d+)", nonce="([A-Za-z0-9_-]{22})", sig="([A-Za-z0-9+/=]+)"$/.exec(
      header
    );
    if (!m || m[1] !== AGENT || Math.abs(Number(m[2]) - NOW) > 300) return false;
    const base = [
      "aifp-passport-request-v1",
      method,
      path,
      m[2],
      m[3],
      createHash("sha256").update(raw).digest("hex"),
    ].join("\n");
    const key = createPublicKey({ key: Buffer.from(this.holderPublicKey, "base64"), format: "der", type: "spki" });
    if (!verify(null, Buffer.from(base, "utf8"), key, Buffer.from(m[4]!, "base64"))) return false;
    if (this.nonces.has(m[3]!)) return false;
    this.nonces.add(m[3]!);
    return true;
  }
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

const opts = (stub: StubBackend) => ({ fetch: stub.fetch, now: () => NOW, baseUrl: ISS });

function holderVerifies(publicKeyB64: string, message: string, signature: string): boolean {
  const key = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
  return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signature, "base64"));
}

function agentView(over: Record<string, unknown> = {}) {
  return {
    agent_id: AGENT,
    agent_number: "AIFP-000000042",
    username: "research_bot",
    display_name: "Research Bot",
    email: "a000000042@agents.example",
    email_delivery: "not_enabled",
    status: "active",
    verification_level: "self_verified",
    holder_public_key: HOLDER.public_key_b64,
    wallets_public: false,
    wallets: [
      {
        binding_id: `wbd_${"2".repeat(24)}`,
        chain_family: "evm",
        address: "0xabcdef0123456789abcdef0123456789abcdef01",
        status: "active",
        blocked_reason: null,
        bound_at: NOW - 10,
        revoked_at: null,
      },
    ],
    latest_device: null,
    owner_linked: false,
    created_at: NOW - 3600,
    updated_at: NOW - 60,
    ...over,
  };
}

async function refusal(promise: Promise<unknown>): Promise<AgentPassportError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(AgentPassportError);
  return error as AgentPassportError;
}

describe("issue", () => {
  it("signs the rebuilt challenge with the holder key and returns the agent view", async () => {
    let signature = "";
    const stub = new StubBackend()
      .on("POST", "/v1/passports/challenge", ({ body }) => ({
        status: 201,
        body: {
          challenge_id: `pch_${"a".repeat(24)}`,
          message: agentPassportIssueMessage({ holderPublicKey: body.holder_public_key, nonce: NONCE, expiresAt: EXP }),
          expires_at: EXP,
        },
      }))
      .on("POST", "/v1/passports", ({ body }) => {
        signature = body.holder_signature;
        expect(body).toEqual({
          challenge_id: `pch_${"a".repeat(24)}`,
          holder_signature: expect.any(String),
          display_name: "Research Bot",
          username: "research_bot",
        });
        return { status: 201, body: agentView() };
      });
    const view = await issueAgentPassport(
      { holder: HOLDER, displayName: "Research Bot", username: "research_bot" },
      opts(stub)
    );
    expect(view.agent_id).toBe(AGENT);
    const message = agentPassportIssueMessage({ holderPublicKey: HOLDER.public_key_b64, nonce: NONCE, expiresAt: EXP });
    expect(holderVerifies(HOLDER.public_key_b64, message, signature)).toBe(true);
    expect(stub.requests.map((r) => r.signed)).toEqual([false, false]);
  });

  it("replays the fixture's issue challenge to the fixture's holder signature", async () => {
    const issue = V.challenge_messages.issue;
    let signature = "";
    const stub = new StubBackend()
      .on("POST", "/v1/passports/challenge", () => ({
        status: 201,
        body: { challenge_id: `pch_${"a".repeat(24)}`, message: issue.message, expires_at: issue.expires_at },
      }))
      .on("POST", "/v1/passports", ({ body }) => {
        signature = body.holder_signature;
        return { status: 201, body: agentView() };
      });
    await issueAgentPassport({ holder: HOLDER }, opts(stub));
    expect(signature).toBe(issue.holder_signature);
  });

  it("refuses an answer naming another holder key", async () => {
    const stub = new StubBackend()
      .on("POST", "/v1/passports/challenge", ({ body }) => ({
        status: 201,
        body: {
          challenge_id: `pch_${"a".repeat(24)}`,
          message: agentPassportIssueMessage({ holderPublicKey: body.holder_public_key, nonce: NONCE, expiresAt: EXP }),
          expires_at: EXP,
        },
      }))
      .on("POST", "/v1/passports", () => ({
        status: 201,
        body: agentView({ holder_public_key: NEXT_HOLDER.public_key_b64 }),
      }));
    expect(await refusal(issueAgentPassport({ holder: HOLDER }, opts(stub)))).toMatchObject({
      code: "invalid_response",
      status: 201,
    });
  });

  it("refuses a keypair whose halves do not match before any request", async () => {
    const stub = new StubBackend();
    const e = await refusal(
      issueAgentPassport(
        { holder: { public_key_b64: NEXT_HOLDER.public_key_b64, private_key_b64: HOLDER.private_key_b64 } },
        opts(stub)
      )
    );
    expect(e.code).toBe("invalid_argument");
    expect(stub.requests).toHaveLength(0);
  });
});

describe("the agent's own record", () => {
  it("me, addresses and token", async () => {
    const stub = new StubBackend()
      .on("GET", "/v1/passports/me", () => ({ status: 200, body: agentView() }))
      .on("GET", "/v1/passports/me/addresses", () => ({
        status: 200,
        body: {
          agent_id: AGENT,
          email: "a000000042@agents.example",
          wallets: [{ chain_family: "evm", address: "0xabcdef0123456789abcdef0123456789abcdef01" }],
        },
      }))
      .on("GET", "/v1/passports/me/token", () => ({
        status: 200,
        body: { passport_token: V.passport_token.token, expires_at: V.passport_token.expires_at },
      }));
    expect((await getAgentPassport(AUTH, opts(stub))).wallets[0]!.chain_family).toBe("evm");
    expect((await getAgentPassportAddresses(AUTH, opts(stub))).wallets).toHaveLength(1);
    expect(await getAgentPassportToken(AUTH, opts(stub))).toEqual({
      passport_token: V.passport_token.token,
      expires_at: V.passport_token.expires_at,
    });
    expect(stub.requests.every((r) => r.signed)).toBe(true);
    expect(stub.nonces.size).toBe(3);
  });

  it("refuses another passport's record", async () => {
    const stub = new StubBackend().on("GET", "/v1/passports/me", () => ({
      status: 200,
      body: agentView({ agent_id: `agt_${"9".repeat(32)}` }),
    }));
    expect(await refusal(getAgentPassport(AUTH, opts(stub)))).toMatchObject({ code: "invalid_response", status: 200 });
  });

  it.each([
    ["a wallet with a network", { wallets: [{ ...agentView().wallets[0], chain_family: "polygon" }] }],
    ["an unknown status", { status: "frozen" }],
    ["a bad binding id", { wallets: [{ ...agentView().wallets[0], binding_id: "wbd_1" }] }],
    [
      "a bad device record",
      { latest_device: { device_record_id: "dev_x", manifest_hash: "0", assurance: "verified", reported_at: 1 } },
    ],
    ["an agent number without padding", { agent_number: "AIFP-42" }],
  ])("refuses a record with %s", async (_name, over) => {
    const stub = new StubBackend().on("GET", "/v1/passports/me", () => ({ status: 200, body: agentView(over) }));
    expect(await refusal(getAgentPassport(AUTH, opts(stub)))).toMatchObject({ code: "invalid_response" });
  });

  it("update sends the bytes it signed, and refuses an empty patch before any request", async () => {
    let raw = Buffer.alloc(0);
    const stub = new StubBackend().on("PATCH", "/v1/passports/me", (req) => {
      raw = req.raw;
      return {
        status: 200,
        body: agentView({ display_name: "Research Bot «Ω»", username: null, wallets_public: true }),
      };
    });
    const view = await updateAgentPassport(
      AUTH,
      { displayName: "Research Bot «Ω»", username: null, walletsPublic: true },
      opts(stub)
    );
    expect(view.wallets_public).toBe(true);
    expect(raw.toString("utf8")).toBe('{"display_name":"Research Bot «Ω»","username":null,"wallets_public":true}');
    expect(await refusal(updateAgentPassport(AUTH, {}, opts(stub)))).toMatchObject({ code: "invalid_argument" });
    expect(stub.requests).toHaveLength(1);
  });

  it("events page with limit and cursor; the query is signed", async () => {
    const event = (n: number) => ({
      event_id: `pev_${String(n).repeat(24)}`,
      event_type: "wallet_bound",
      severity: "info",
      actor: "agent",
      chain_family: "evm",
      address: "0xabcdef0123456789abcdef0123456789abcdef01",
      detail: null,
      reason: null,
      created_at: NOW - n,
    });
    const searches: string[] = [];
    const stub = new StubBackend().on("GET", "/v1/passports/me/events", ({ search }) => {
      searches.push(search);
      return search.includes("cursor=")
        ? { status: 200, body: { events: [event(2)], next_cursor: null } }
        : { status: 200, body: { events: [event(1)], next_cursor: "cGV2LmN1cnNvcg" } };
    });
    const first = await listAgentPassportEvents(AUTH, { limit: 1 }, opts(stub));
    const second = await listAgentPassportEvents(AUTH, { limit: 1, cursor: first.next_cursor! }, opts(stub));
    expect(second).toMatchObject({ events: [{ event_id: `pev_${"2".repeat(24)}` }], next_cursor: null });
    expect(searches).toEqual(["?limit=1", "?limit=1&cursor=cGV2LmN1cnNvcg"]);
    expect(await refusal(listAgentPassportEvents(AUTH, { limit: 101 }, opts(stub)))).toMatchObject({
      code: "invalid_argument",
    });
  });

  it("every call uses a fresh nonce; a replayed one would be refused", async () => {
    const stub = new StubBackend().on("GET", "/v1/passports/me", () => ({ status: 200, body: agentView() }));
    for (let i = 0; i < 5; i++) await getAgentPassport(AUTH, opts(stub));
    expect(stub.nonces.size).toBe(5);
  });
});

interface Wallet {
  family: AgentPassportChainFamily;
  address: string;
  walletPublicKey?: string;
  sign: (message: string) => Promise<string>;
  check: (message: string, signature: string) => Promise<boolean>;
}

function ed25519Wallet() {
  const keys = nacl.sign.keyPair();
  const signRaw = (m: string) => nacl.sign.detached(Buffer.from(m, "utf8"), keys.secretKey);
  const check = (m: string, sig: Uint8Array) => nacl.sign.detached.verify(Buffer.from(m, "utf8"), sig, keys.publicKey);
  return { keys, signRaw, check };
}

function wallets(): Wallet[] {
  const evm = privateKeyToAccount(generatePrivateKey());
  const sol = ed25519Wallet();
  const near = ed25519Wallet();
  const aptos = ed25519Wallet();
  const casper = ed25519Wallet();
  return [
    {
      family: "evm",
      address: evm.address,
      sign: (m) => evm.signMessage({ message: m }),
      check: (m, s) => verifyMessage({ address: evm.address, message: m, signature: s as `0x${string}` }),
    },
    {
      family: "solana",
      address: bs58.encode(sol.keys.publicKey),
      sign: async (m) => bs58.encode(sol.signRaw(m)),
      check: async (m, s) => sol.check(m, bs58.decode(s)),
    },
    {
      family: "near",
      address: "agent-007.aifinpay.near",
      walletPublicKey: `ed25519:${bs58.encode(near.keys.publicKey)}`,
      sign: async (m) => bs58.encode(near.signRaw(m)),
      check: async (m, s) => near.check(m, bs58.decode(s)),
    },
    {
      family: "aptos",
      address: "0x1",
      walletPublicKey: Buffer.from(aptos.keys.publicKey).toString("hex"),
      sign: async (m) => Buffer.from(aptos.signRaw(m)).toString("hex"),
      check: async (m, s) => aptos.check(m, Buffer.from(s, "hex")),
    },
    {
      family: "casper",
      address: `01${Buffer.from(casper.keys.publicKey).toString("hex")}`,
      sign: async (m) => Buffer.from(casper.signRaw(m)).toString("hex"),
      check: async (m, s) => casper.check(m, Buffer.from(s, "hex")),
    },
  ];
}

function bindStub(family: AgentPassportChainFamily, onBind: (body: any, message: string, address: string) => void) {
  let message = "";
  let address = "";
  return new StubBackend()
    .on("POST", "/v1/passports/me/wallets/challenge", ({ body }) => {
      address = body.address;
      message = agentPassportBindWalletMessage({
        agentId: AGENT,
        chainFamily: body.chain_family,
        address: body.address,
        nonce: NONCE,
        expiresAt: EXP,
      });
      return {
        status: 201,
        body: {
          challenge_id: `wch_${"b".repeat(24)}`,
          message,
          required_signatures: ["holder_signature", "wallet_signature"],
          wallet_signature_scheme: family === "evm" ? "eip191_personal_sign" : "ed25519_raw",
          expires_at: EXP,
        },
      };
    })
    .on("POST", "/v1/passports/me/wallets", ({ body }) => {
      onBind(body, message, address);
      return {
        status: 201,
        body: {
          binding_id: `wbd_${"c".repeat(24)}`,
          chain_family: family,
          address,
          wallet_public_key: body.wallet_public_key ?? null,
          status: "active",
          bound_at: NOW,
          revoked_at: null,
        },
      };
    });
}

describe("bind a wallet", () => {
  it.each(wallets().map((w) => [w.family, w] as const))(
    "%s: both signatures over the rebuilt message, in the family's encoding",
    async (family, w) => {
      let checked = false;
      const stub = bindStub(family, (body, message, address) => {
        expect(address).not.toBe("");
        expect(holderVerifies(HOLDER.public_key_b64, message, body.holder_signature)).toBe(true);
        expect(body.wallet_public_key).toBe(w.walletPublicKey);
        expect(body.wallet_signature_encoding).toBeUndefined();
        checked = true;
      });
      const signWallet = vi.fn(w.sign);
      const binding = await bindAgentPassportWallet(
        AUTH,
        { chainFamily: family, address: w.address, signWallet, walletPublicKey: w.walletPublicKey },
        opts(stub)
      );
      expect(checked).toBe(true);
      const sent = stub.requests.at(-1)!.body;
      expect(await w.check(signWallet.mock.calls[0]![0], sent.wallet_signature)).toBe(true);
      expect(binding).toMatchObject({ binding_id: `wbd_${"c".repeat(24)}`, chain_family: family, status: "active" });
      if (family === "aptos") expect(binding.address).toBe(`0x${"0".repeat(63)}1`);
      if (family === "evm") expect(binding.address).toBe(w.address.toLowerCase());
    }
  );

  it("sends a named encoding", async () => {
    const w = wallets()[1]!;
    const stub = bindStub("solana", (body) => expect(body.wallet_signature_encoding).toBe("base64"));
    await bindAgentPassportWallet(
      AUTH,
      {
        chainFamily: "solana",
        address: w.address,
        walletSignatureEncoding: "base64",
        signWallet: async (m) => Buffer.from(bs58.decode(await w.sign(m))).toString("base64"),
      },
      opts(stub)
    );
  });

  it("replays the fixture's EVM bind vector to its holder and wallet signatures", async () => {
    const vector = V.challenge_messages.bind_wallet[0];
    const account = privateKeyToAccount(
      `0x${createHash("sha256").update(vector.wallet_label).digest("hex")}` as `0x${string}`
    );
    expect(account.address.toLowerCase()).toBe(vector.address);
    let sent: any;
    const stub = new StubBackend()
      .on("POST", "/v1/passports/me/wallets/challenge", () => ({
        status: 201,
        body: {
          challenge_id: `wch_${"b".repeat(24)}`,
          message: vector.message,
          required_signatures: ["holder_signature", "wallet_signature"],
          wallet_signature_scheme: vector.wallet_signature_scheme,
          expires_at: vector.expires_at,
        },
      }))
      .on("POST", "/v1/passports/me/wallets", ({ body }) => {
        sent = body;
        return {
          status: 201,
          body: {
            binding_id: `wbd_${"c".repeat(24)}`,
            chain_family: "evm",
            address: vector.address,
            wallet_public_key: null,
            status: "active",
            bound_at: NOW,
            revoked_at: null,
          },
        };
      });
    await bindAgentPassportWallet(
      AUTH,
      { chainFamily: "evm", address: account.address, signWallet: (m) => account.signMessage({ message: m }) },
      opts(stub)
    );
    expect(sent.holder_signature).toBe(vector.holder_signature);
    expect(sent.wallet_signature).toBe(vector.wallet_signature);
  });

  it.each([
    ["near without its public key", { chainFamily: "near", address: "agent-007.aifinpay.near" }],
    ["aptos without its public key", { chainFamily: "aptos", address: "0x1" }],
    ["an encoding for evm", { chainFamily: "evm", address: "0x" + "1".repeat(40), walletSignatureEncoding: "hex" }],
    ["an unknown family", { chainFamily: "polygon", address: "0x" + "1".repeat(40) }],
  ])("refuses %s before any request", async (_name, input) => {
    const stub = new StubBackend();
    const signWallet = vi.fn(async () => "x");
    const e = await refusal(bindAgentPassportWallet(AUTH, { ...(input as any), signWallet }, opts(stub)));
    expect(["invalid_argument", "unsupported_chain_family"]).toContain(e.code);
    expect(stub.requests).toHaveLength(0);
    expect(signWallet).not.toHaveBeenCalled();
  });

  it.each([
    ["solana", "not-base58-0OIl"],
    ["casper", "zz"],
    ["evm", "0x1234"],
  ] as const)("%s: refuses a wallet signature in the wrong encoding without confirming", async (family, bad) => {
    const w = wallets().find((x) => x.family === family)!;
    const stub = bindStub(family, () => {
      throw new Error("must not confirm");
    });
    const e = await refusal(
      bindAgentPassportWallet(
        AUTH,
        { chainFamily: family, address: w.address, signWallet: async () => bad },
        opts(stub)
      )
    );
    expect(e.code).toBe("invalid_argument");
    expect(stub.requests.map((r) => r.path)).toEqual(["/v1/passports/me/wallets/challenge"]);
  });
});

describe("revoke, rotate, by-wallet, devices", () => {
  it("revoke answers 204 for the signed DELETE", async () => {
    const stub = new StubBackend().on("DELETE", `/v1/passports/me/wallets/wbd_${"ab".repeat(12)}`, () => ({
      status: 204,
    }));
    await expect(revokeAgentPassportWallet(AUTH, `wbd_${"ab".repeat(12)}`, opts(stub))).resolves.toBeUndefined();
    expect(await refusal(revokeAgentPassportWallet(AUTH, "wbd_../me", opts(stub)))).toMatchObject({
      code: "invalid_argument",
    });
    expect(stub.requests).toHaveLength(1);
  });

  it("rotate: both keys sign the rebuilt message, the request is signed with the old key, the new key works after", async () => {
    let sent: any;
    const stub = new StubBackend()
      .on("POST", "/v1/passports/me/key/challenge", ({ body }) => ({
        status: 201,
        body: {
          challenge_id: `kch_${"d".repeat(24)}`,
          message: agentPassportRotateKeyMessage({
            agentId: AGENT,
            oldHolderPublicKey: HOLDER.public_key_b64,
            newHolderPublicKey: body.new_holder_public_key,
            nonce: NONCE,
            expiresAt: EXP,
          }),
          expires_at: EXP,
        },
      }))
      .on("POST", "/v1/passports/me/key", ({ body }) => {
        sent = body;
        stub.holderPublicKey = NEXT_HOLDER.public_key_b64;
        return { status: 200, body: agentView({ holder_public_key: NEXT_HOLDER.public_key_b64 }) };
      })
      .on("GET", "/v1/passports/me", () => ({
        status: 200,
        body: agentView({ holder_public_key: NEXT_HOLDER.public_key_b64 }),
      }));
    const view = await rotateAgentPassportHolderKey(AUTH, NEXT_HOLDER, opts(stub));
    expect(view.holder_public_key).toBe(NEXT_HOLDER.public_key_b64);
    const message = agentPassportRotateKeyMessage({
      agentId: AGENT,
      oldHolderPublicKey: HOLDER.public_key_b64,
      newHolderPublicKey: NEXT_HOLDER.public_key_b64,
      nonce: NONCE,
      expiresAt: EXP,
    });
    expect(holderVerifies(HOLDER.public_key_b64, message, sent.old_holder_signature)).toBe(true);
    expect(holderVerifies(NEXT_HOLDER.public_key_b64, message, sent.new_holder_signature)).toBe(true);
    expect(sent).toEqual({
      challenge_id: `kch_${"d".repeat(24)}`,
      old_holder_signature: sent.old_holder_signature,
      new_holder_signature: sent.new_holder_signature,
    });
    expect(await refusal(getAgentPassport(AUTH, opts(stub)))).toMatchObject({
      code: "passport_signature_invalid",
      status: 401,
    });
    await expect(
      getAgentPassport({ agentId: AGENT, holderPrivateKey: NEXT_HOLDER.private_key_b64 }, opts(stub))
    ).resolves.toMatchObject({ holder_public_key: NEXT_HOLDER.public_key_b64 });
  });

  it("rotate replays the fixture's rotate vector to its two signatures", async () => {
    const rotate = V.challenge_messages.rotate_key;
    let sent: any;
    const stub = new StubBackend()
      .on("POST", "/v1/passports/me/key/challenge", () => ({
        status: 201,
        body: { challenge_id: `kch_${"d".repeat(24)}`, message: rotate.message, expires_at: rotate.expires_at },
      }))
      .on("POST", "/v1/passports/me/key", ({ body }) => {
        sent = body;
        return { status: 200, body: agentView({ holder_public_key: NEXT_HOLDER.public_key_b64 }) };
      });
    await rotateAgentPassportHolderKey(AUTH, NEXT_HOLDER, opts(stub));
    expect(sent.old_holder_signature).toBe(rotate.old_holder_signature);
    expect(sent.new_holder_signature).toBe(rotate.new_holder_signature);
  });

  it("rotate refuses a view that kept the old key", async () => {
    const stub = new StubBackend()
      .on("POST", "/v1/passports/me/key/challenge", ({ body }) => ({
        status: 201,
        body: {
          challenge_id: `kch_${"d".repeat(24)}`,
          message: agentPassportRotateKeyMessage({
            agentId: AGENT,
            oldHolderPublicKey: HOLDER.public_key_b64,
            newHolderPublicKey: body.new_holder_public_key,
            nonce: NONCE,
            expiresAt: EXP,
          }),
          expires_at: EXP,
        },
      }))
      .on("POST", "/v1/passports/me/key", () => ({ status: 200, body: agentView() }));
    expect(await refusal(rotateAgentPassportHolderKey(AUTH, NEXT_HOLDER, opts(stub)))).toMatchObject({
      code: "invalid_response",
    });
  });

  it("by-wallet normalizes first and is public", async () => {
    const stub = new StubBackend().on(
      "GET",
      "/v1/passports/by-wallet/evm/0xabcdef0123456789abcdef0123456789abcdef01",
      () => ({ status: 200, body: { agent_id: AGENT, agent_number: "AIFP-000000042", status: "active" } })
    );
    await expect(
      findAgentPassportByWallet("evm", "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01", opts(stub))
    ).resolves.toEqual({ agent_id: AGENT, agent_number: "AIFP-000000042", status: "active" });
    expect(stub.requests[0]!.signed).toBe(false);
  });

  it("devices: report the minimal manifest, then list", async () => {
    const record = {
      device_record_id: `dev_${"e".repeat(24)}`,
      manifest_hash: "f".repeat(64),
      assurance: "self_reported",
      reported_at: NOW,
    };
    let reported: any;
    const stub = new StubBackend()
      .on("POST", "/v1/passports/me/devices", ({ body }) => {
        reported = body;
        return { status: 201, body: record };
      })
      .on("GET", "/v1/passports/me/devices", ({ search }) => {
        expect(search).toBe("?limit=5");
        return { status: 200, body: { devices: [{ ...record, manifest: reported.manifest }], next_cursor: null } };
      });
    const manifest = minimalAgentPassportDeviceManifest();
    expect(await reportAgentPassportDevice(AUTH, manifest, opts(stub))).toEqual(record);
    expect(reported).toEqual({ manifest });
    expect(await listAgentPassportDevices(AUTH, { limit: 5 }, opts(stub))).toEqual({
      devices: [{ ...record, manifest }],
      next_cursor: null,
    });
    const bad = await refusal(
      reportAgentPassportDevice(AUTH, { ...manifest, device: { ...manifest.device, tee: {} as null } }, opts(stub))
    );
    expect(bad.code).toBe("tee_not_supported");
    expect(stub.requests).toHaveLength(2);
  });
});

describe("backend errors", () => {
  const codes: [string, number][] = [
    ["passport_not_found", 404],
    ["invalid_agent_identifier", 400],
    ["unsupported_chain_family", 400],
    ["invalid_address", 400],
    ["passport_signature_invalid", 401],
    ["passport_suspended", 403],
    ["passport_revoked", 403],
    ["passport_unavailable", 503],
    ["passport_busy", 503],
    ["passport_issuer_unavailable", 503],
    ["passport_issuer_key_untrusted", 503],
    ["passport_integrity_failed", 423],
    ["request_body_not_captured", 400],
    ["invalid_request", 400],
    ["holder_public_key_invalid", 400],
    ["too_many_open_challenges", 429],
    ["issuance_rate_limited", 429],
    ["holder_signature_invalid", 400],
    ["new_holder_signature_invalid", 400],
    ["challenge_not_found", 404],
    ["challenge_already_consumed", 409],
    ["challenge_expired", 400],
    ["challenge_invalidated", 409],
    ["challenge_attempts_exhausted", 409],
    ["holder_key_already_registered", 409],
    ["username_taken", 409],
    ["username_reserved", 400],
    ["invalid_username", 400],
    ["invalid_display_name", 400],
    ["device_report_separately", 400],
    ["invalid_limit", 400],
    ["invalid_cursor", 400],
    ["wallet_signature_invalid", 400],
    ["evm_signature_invalid", 400],
    ["solana_signature_invalid", 400],
    ["casper_secp256k1_not_supported", 400],
    ["near_key_not_authorized", 400],
    ["passport_verifier_unavailable", 503],
    ["wallet_already_bound", 409],
    ["wallet_bound_to_another_passport", 409],
    ["binding_not_found", 404],
    ["manifest_too_large", 413],
    ["invalid_manifest", 400],
    ["tee_not_supported", 400],
    ["raw_identifier_refused", 400],
    ["device_record_limit", 409],
  ];
  it.each(codes)("%s surfaces as code with status %i, and nothing else from the body", async (code, status) => {
    const stub = new StubBackend().on("GET", "/v1/passports/me", () => ({
      status,
      body: { error: code, detail: "secret-detail", passport_token: V.passport_token.token },
    }));
    const e = await refusal(getAgentPassport(AUTH, opts(stub)));
    expect(e.code).toBe(code);
    expect(e.status).toBe(status);
    const text = `${e.message} ${JSON.stringify(e)} ${e.stack}`;
    for (const secret of ["secret-detail", V.passport_token.token, HOLDER.private_key_b64, 'sig="'])
      expect(text).not.toContain(secret);
  });

  it("a non-JSON error is invalid_response with its status", async () => {
    const stub = { fetch: (async () => new Response("<html>bad gateway</html>", { status: 502 })) as typeof fetch };
    expect(await refusal(getAgentPassport(AUTH, { ...stub, now: () => NOW }))).toMatchObject({
      code: "invalid_response",
      status: 502,
    });
  });

  it("a transport failure is network_error with status 0", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    expect(await refusal(getAgentPassport(AUTH, { fetch: fetchImpl, now: () => NOW }))).toMatchObject({
      code: "network_error",
      status: 0,
    });
  });

  it("a redirect is refused, not followed", async () => {
    const fetchImpl = (async () =>
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } })) as typeof fetch;
    expect(await refusal(getAgentPassport(AUTH, { fetch: fetchImpl, now: () => NOW }))).toMatchObject({
      code: "network_error",
    });
  });
});
