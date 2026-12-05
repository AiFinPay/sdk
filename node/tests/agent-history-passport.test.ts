// History by passport reads a public wallet of the right chain family from a verified passport token.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAgentHistory } from "../src/agent/history.js";
import { ISS, NOW, V, mint } from "./passport-fixture.js";

const claims = JSON.parse(Buffer.from(V.passport_token.token.split(".")[1], "base64url").toString("utf8"));
const EVM = "0xabcdef0123456789abcdef0123456789abcdef01";
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function view(over: Record<string, unknown> = {}) {
  return {
    agent_id: V.agent_id,
    agent_number: claims.agent_number,
    username: claims.username,
    display_name: claims.display_name,
    status: claims.status,
    verification_level: claims.verification_level,
    wallets_public: true,
    wallet_count: 3,
    wallets: claims.wallets.map((w: Record<string, unknown>) => ({ ...w, bound_at: NOW - 10 })),
    created_at: NOW - 3600,
    passport_token: V.passport_token.token,
    ...over,
  };
}

function backend(passport: unknown) {
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    urls.push(url.origin + url.pathname);
    if (url.pathname.startsWith("/v1/passports/")) return json(passport);
    if (url.pathname === "/.well-known/jwks.json") return json(V.passport_token.jwks);
    if (url.pathname.startsWith("/v1/agents/")) return json({ transactions: [] });
    return json({ error: "not_found" }, 404);
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("getAgentHistory with a passport", () => {
  it("reads the passport's only public EVM wallet from the issuer and verifies its token", async () => {
    const { urls, fetchImpl } = backend(view());
    const out = await getAgentHistory({ passport: "AIFP-42", fetchImpl });
    expect(out.address).toBe(EVM);
    expect(urls.slice(0, 2)).toEqual([`${ISS}/v1/passports/AIFP-42`, `${ISS}/.well-known/jwks.json`]);
    expect(urls[2]).toBe(`https://aifinpay.io/v1/agents/${EVM}/transactions`);
  });

  it("checks a given address against the passport's wallets", async () => {
    const { fetchImpl } = backend(view());
    await expect(getAgentHistory({ passport: V.agent_id, address: "0x" + "1".repeat(40), fetchImpl })).rejects.toThrow(
      "not a public evm wallet"
    );
    await expect(
      getAgentHistory({ passport: V.agent_id, address: EVM.toUpperCase().replace("0X", "0x"), fetchImpl })
    ).resolves.toMatchObject({ address: EVM });
  });

  it("needs an address to choose between several wallets of the family", async () => {
    const { fetchImpl } = backend(view());
    await expect(
      getAgentHistory({ passport: V.agent_id, network: "solana", solanaNetwork: "mainnet", fetchImpl })
    ).rejects.toThrow("several solana wallets");
  });

  it("answers that a passport keeps its wallets private", async () => {
    const token = mint({}, { wallets_public: false, wallets: undefined });
    const { fetchImpl } = backend(view({ wallets_public: false, wallets: null, passport_token: token }));
    await expect(getAgentHistory({ passport: V.agent_id, fetchImpl })).rejects.toThrow("keeps its wallets private");
  });

  it("refuses a view that disagrees with its token", async () => {
    const { fetchImpl } = backend(
      view({ wallets: [{ chain_family: "evm", address: "0x" + "2".repeat(40), bound_at: 1 }] })
    );
    await expect(getAgentHistory({ passport: V.agent_id, fetchImpl })).rejects.toMatchObject({
      code: "passport_view_mismatch",
    });
  });

  it("refuses the old identifier grammar before any request", async () => {
    const { urls, fetchImpl } = backend(view());
    await expect(getAgentHistory({ passport: `aifp_agent_${"1".repeat(32)}`, fetchImpl })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(urls).toHaveLength(0);
  });
});
