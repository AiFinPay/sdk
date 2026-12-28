import { describe, expect, it, vi } from "vitest";
import { runAgentHistory } from "../src/tools/agent-history.js";
import { getAgentHistory } from "@aifinpay/agent";
import type { ToolContext } from "../src/server.js";
import { NOW, V, fixtureClaims } from "./passport-fixture.js";

const ADDRESS = "0x" + "ab".repeat(20);
const PASSPORT_EVM = "0xabcdef0123456789abcdef0123456789abcdef01";
const claims = fixtureClaims() as Record<string, any>;
// A public view consistent with the backend fixture's passport token.
const PASSPORT_VIEW = {
  agent_id: V.agent_id,
  agent_number: claims.agent_number,
  username: claims.username,
  display_name: claims.display_name,
  status: claims.status,
  verification_level: claims.verification_level,
  wallets_public: true,
  wallet_count: claims.wallet_count,
  wallets: claims.wallets.map((w: Record<string, unknown>) => ({ ...w, bound_at: NOW - 10 })),
  created_at: NOW - 3600,
  passport_token: V.passport_token.token,
};
const passportBackend = (calls: string[], history: () => Response) =>
  (async (url: any) => {
    calls.push(String(url));
    const path = new URL(String(url)).pathname;
    if (path.startsWith("/v1/passports/")) return Response.json(PASSPORT_VIEW);
    if (path === "/.well-known/jwks.json") return Response.json(V.passport_token.jwks);
    return history();
  }) as typeof fetch;

for (const implementation of ["MCP", "SDK"])
  describe(`${implementation} payment history`, () => {
    // The published agent predates /v1/passports; node/tests/agent-history-passport.test.ts covers the SDK.
    const passportIt = it.skipIf(implementation === "SDK");
    async function run(args: any, fetchImpl: typeof fetch) {
      if (implementation === "SDK") return getAgentHistory({ ...args, baseUrl: "https://api.aifinpay.io", fetchImpl });
      const result = await runAgentHistory(
        {
          config: { baseUrl: "https://api.aifinpay.io" },
          agent: { evmAddress: ADDRESS, inner: { fetchImpl } },
          log: () => {},
        } as unknown as ToolContext,
        args
      );
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    it("gets address history with bounded paging and preserves exact amounts", async () => {
      const fetchImpl = (async (url: any) => {
        expect(String(url)).toBe(
          `https://api.aifinpay.io/v1/agents/${ADDRESS}/transactions?limit=2&offset=4&chain=polygon`
        );
        return Response.json({
          transactions: [{ tx_hash: "hash", total_amount: (2n ** 255n).toString() }],
          next_offset: 6,
        });
      }) as typeof fetch;
      const result = await run({ address: ADDRESS.toUpperCase().replace("0X", "0x"), limit: 2, offset: 4 }, fetchImpl);
      expect(result.items[0].total_amount).toBe((2n ** 255n).toString());
      expect(result.next_offset).toBe(6);
    });
    passportIt("resolves a passport through its verified token first, without the API host double-prefix", async () => {
      const calls: string[] = [];
      vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
      try {
        const result = await run(
          { passport: "AIFP-42" },
          passportBackend(calls, () => Response.json({ transactions: [] }))
        );
        expect(calls[0]).toBe("https://api.aifinpay.io/v1/passports/AIFP-42");
        expect(calls[1]).toBe("https://api.aifinpay.io/.well-known/jwks.json");
        expect(calls[2]).toContain(`/v1/agents/${PASSPORT_EVM}/transactions`);
        expect(result.address).toBe(PASSPORT_EVM);
      } finally {
        vi.useRealTimers();
      }
    });
    passportIt("refuses an address that is not the passport's wallet before fetching history", async () => {
      const calls: string[] = [];
      vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
      try {
        await expect(
          run(
            { passport: "AIFP-42", address: "0x" + "cd".repeat(20) },
            passportBackend(calls, () => Response.json({ transactions: [] }))
          )
        ).rejects.toThrow(/not a public evm wallet/);
        expect(calls.some((url) => url.includes("/v1/agents/"))).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
    it("does not disguise absent passport support as an empty history", async () => {
      await expect(
        run({ passport: "AIFP-42" }, (async () =>
          Response.json({ error: "not_found" }, { status: 404 })) as typeof fetch)
      ).rejects.toThrow();
    });
    it("strips bearer tokens and unrecognized secret fields from metadata", async () => {
      const result = await run({ address: ADDRESS, source: "receipts" }, (async () =>
        Response.json({
          receipts: [
            {
              receipt_id: "rcpt_one",
              remaining: 2,
              receipt: "bearer-sentinel",
              secret: "private-sentinel",
            },
          ],
          token: "top-level-sentinel",
        })) as typeof fetch);
      expect(result.items[0].remaining).toBe(2);
      expect(JSON.stringify(result)).not.toContain("sentinel");
    });
    it("rejects invalid pagination without making a request", async () => {
      await expect(
        run({ address: ADDRESS, limit: 1000 }, (async () => {
          throw new Error("unexpected network");
        }) as typeof fetch)
      ).rejects.toThrow(/limit|pagination/i);
    });
  });
