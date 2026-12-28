// Directory profile — the surface submitted to the OpenAI ChatGPT App
// Directory. OpenAI reviews it as a read-only app, so the tool list is a
// contract: exactly these nine tools, every one read-only, no payment tool.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDirectoryServer } from "../src/index.js";

const DIRECTORY_TOOLS = [
  "agent_profile",
  "leaderboard",
  "list_providers",
  "network_stats",
  "provider_info",
  "provider_status",
  "quote_cost",
  "service_coverage",
  "verify_passport",
];

async function connect() {
  const { server } = await createDirectoryServer({ apiBase: "https://api.example.test", log: () => {} });
  const client = new Client({ name: "directory-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(left), client.connect(right)]);
  return client;
}

function stubFetch(body: unknown = { ok: true }, status = 200) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify(body), { status });
    })
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createDirectoryServer", () => {
  it("lists exactly the nine read-only directory tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(DIRECTORY_TOOLS);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("states the read-only contract in its instructions", async () => {
    const client = await connect();
    expect(client.getInstructions()).toContain("does NOT move money");
  });

  it("describes the current fee model and names no network of its own", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const text = [client.getInstructions(), ...tools.map((t) => t.description)].join("\n");
    expect(text).not.toMatch(/fee-on-top|on top of|creator fee|Solana mainnet/i);
    expect(tools.find((t) => t.name === "quote_cost")?.description).toContain("inside the quoted price");
  });

  it("wraps a public GET and returns structuredContent", async () => {
    const calls = stubFetch({ providers: [{ name: "exa" }] });
    const client = await connect();
    const res = await client.callTool({ name: "list_providers", arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({ providers: [{ name: "exa" }] });
    expect(calls).toEqual(["https://api.example.test/providers"]);
  });

  it("encodes path arguments instead of letting them change the route", async () => {
    const calls = stubFetch({});
    const client = await connect();
    await client.callTool({ name: "provider_info", arguments: { name: "../admin?x=1" } });
    expect(calls).toEqual(["https://api.example.test/providers/..%2Fadmin%3Fx%3D1"]);
  });

  const DISCOVERY = {
    served_networks: ["polygon", "base"],
    settlement: {
      economics: {
        aifp1: {
          model: "gross-inclusive",
          profile_id: "aifp1-gross-inclusive-100-0-v1",
          treasury_bps: 100,
          ip_creator_bps: 0,
        },
      },
    },
  };

  it("quote_cost splits the quoted price by the published fee profile, nothing on top", async () => {
    const calls = stubFetch(DISCOVERY);
    const client = await connect();
    const res = await client.callTool({
      name: "quote_cost",
      arguments: { chain: "Polygon", amount: "1000000", asset: "usdc" },
    });
    expect(res.isError).toBeFalsy();
    expect(calls).toEqual(["https://api.example.test/.well-known/x402.json"]);
    expect(res.structuredContent).toMatchObject({
      protocol: "AIFP-1",
      model: "gross-inclusive",
      profile_id: "aifp1-gross-inclusive-100-0-v1",
      chain: "polygon",
      asset: "USDC",
      bps: { treasury: 100, ip_creator: 0, denominator: 10000 },
      total: "1000000",
      treasury_fee: "10000",
      ip_creator_fee: "0",
      merchant: "990000",
    });
    expect(JSON.stringify(res.structuredContent)).not.toMatch(/fee-on-top|quote-split/i);
  });

  it("quote_cost floors the fee as the settlement contract does", async () => {
    stubFetch(DISCOVERY);
    const client = await connect();
    const res = await client.callTool({ name: "quote_cost", arguments: { chain: "base", amount: "199" } });
    expect(res.structuredContent).toMatchObject({ total: "199", treasury_fee: "1", merchant: "198" });
  });

  it("quote_cost takes a network name in the form network_stats prints", async () => {
    stubFetch(DISCOVERY);
    const client = await connect();
    const res = await client.callTool({ name: "quote_cost", arguments: { chain: "base-mainnet", amount: "1000" } });
    expect(res.structuredContent).toMatchObject({ chain: "base", merchant: "990" });
  });

  it("quote_cost refuses a network the backend does not serve", async () => {
    stubFetch(DISCOVERY);
    const client = await connect();
    const res = await client.callTool({ name: "quote_cost", arguments: { chain: "solana", amount: "1000" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("polygon, base");
  });

  it.each([
    ["no economics", { served_networks: ["polygon"], settlement: {} }],
    [
      "another model",
      {
        ...DISCOVERY,
        settlement: { economics: { aifp1: { model: "fee-on-top", treasury_bps: 100, ip_creator_bps: 1 } } },
      },
    ],
    [
      "a fee that is not basis points",
      { ...DISCOVERY, settlement: { economics: { aifp1: { model: "gross-inclusive", treasury_bps: "1%" } } } },
    ],
  ])("quote_cost gives no figures when discovery has %s", async (_why, body) => {
    stubFetch(body);
    const client = await connect();
    const res = await client.callTool({ name: "quote_cost", arguments: { chain: "polygon", amount: "1000" } });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toBeUndefined();
  });

  it.each(["0", "-5", "1.5", "1e6", ""])(
    "quote_cost refuses the amount %j without calling upstream",
    async (amount) => {
      const calls = stubFetch(DISCOVERY);
      const client = await connect();
      const res = await client.callTool({ name: "quote_cost", arguments: { chain: "polygon", amount } });
      expect(res.isError).toBe(true);
      expect(calls).toEqual([]);
    }
  );

  it("quote_cost refuses an amount too small to carry the fee", async () => {
    stubFetch(DISCOVERY);
    const client = await connect();
    const res = await client.callTool({ name: "quote_cost", arguments: { chain: "polygon", amount: "50" } });
    expect(res.isError).toBe(true);
  });

  it("reports an upstream error as a tool error", async () => {
    stubFetch({ error: "nope" }, 503);
    const client = await connect();
    const res = await client.callTool({ name: "network_stats", arguments: {} });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("upstream 503");
  });

  it("refuses a tool outside the directory set, such as payable_fetch", async () => {
    const calls = stubFetch({});
    const client = await connect();
    const res = await client.callTool({ name: "payable_fetch", arguments: { url: "https://example.test" } });
    expect(res.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("refuses the connector's passport tools, which hold a key", async () => {
    const calls = stubFetch({});
    const client = await connect();
    for (const name of ["agent_passport_issue", "agent_passport_token", "agent_passport_rotate_key"]) {
      const res = await client.callTool({ name, arguments: {} });
      expect(res.isError, name).toBe(true);
    }
    expect(calls).toEqual([]);
  });
});
