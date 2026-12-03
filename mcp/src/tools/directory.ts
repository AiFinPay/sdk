/**
 * Directory tools — the READ-ONLY surface submitted to the OpenAI ChatGPT App
 * Directory. Every tool here is a thin wrapper over a public `api.aifinpay.io`
 * GET endpoint: no agent identity, no keys, no money movement, no auth. This is
 * what makes the directory app reviewable (OpenAI prohibits payment/crypto
 * EXECUTION in directory apps — see Obsidian/32). Execution tools live only on
 * the full BYO-MCP connector (`server.ts`), never here.
 *
 * Each tool declares `readOnlyHint: true`, an `outputSchema`, and ALWAYS returns
 * `structuredContent` matching it (the audit found 4 connector tools that declare
 * outputSchema but return only text — Apps SDK validation may reject that; we
 * don't repeat it).
 */

/** Public API base. Defaults to production; override with AIFINPAY_API_BASE. */
export const DIRECTORY_API_BASE = (process.env.AIFINPAY_API_BASE || "https://api.aifinpay.io").replace(/\/$/, "");

export interface DirectoryContext {
  apiBase: string;
  timeoutMs: number;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  // structuredContent must be an object; wrap bare arrays/primitives.
  const structured =
    data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : { result: data };
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: structured,
  };
}

function fail(msg: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: msg }] };
}

async function apiGet(ctx: DirectoryContext, path: string): Promise<ToolResult> {
  const url = `${ctx.apiBase}${path}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ctx.timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      return fail(`upstream ${resp.status} for ${path}`);
    }
    const data = await resp.json();
    return ok(data);
  } catch (e) {
    return fail(`request failed for ${path}: ${(e as Error).message}`);
  } finally {
    clearTimeout(t);
  }
}

const RO = { readOnlyHint: true, openWorldHint: false, destructiveHint: false };

// ── Tool definitions ───────────────────────────────────────────────────────

export function directoryTools() {
  return [
    {
      name: "list_providers",
      description:
        "List the AI services available through AiFinPay (e.g. web search, " +
        "image generation, LLM inference) with their per-call price and " +
        "supported networks. Read-only; returns the public provider catalog.",
      inputSchema: { type: "object", properties: {} },
      annotations: RO,
      // Permissive: the upstream provider catalog is the source of truth and its
      // leaf field types vary (e.g. price_usd may be a number or a string for
      // range/tier pricing). The MCP client validates structuredContent against
      // this schema strictly, so we only assert the top-level shape.
      outputSchema: {
        type: "object",
        properties: {
          providers: { type: "array", items: { type: "object" } },
        },
      },
    },
    {
      name: "provider_info",
      description:
        "Get the details of one AiFinPay provider by name (price, supported " +
        "networks, service type, homepage). Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Provider name, e.g. 'exa', 'venice', 'io-net'.",
          },
        },
        required: ["name"],
      },
      annotations: RO,
      outputSchema: { type: "object" },
    },
    {
      name: "provider_status",
      description:
        "Report which AiFinPay provider bridges are currently reachable " + "(up/down). Read-only health view.",
      inputSchema: { type: "object", properties: {} },
      annotations: RO,
      outputSchema: { type: "object" },
    },
    {
      name: "service_coverage",
      description:
        "Show which categories of AI service (search, compute, …) AiFinPay " +
        "currently covers and the providers in each. Read-only.",
      inputSchema: { type: "object", properties: {} },
      annotations: RO,
      outputSchema: {
        type: "object",
        properties: {
          covered: { type: "array", items: { type: "object" } },
        },
      },
    },
    {
      name: "network_stats",
      description:
        "Return public protocol statistics: supported networks, number of " +
        "active agents, total settled volume, and active providers. Read-only.",
      inputSchema: { type: "object", properties: {} },
      annotations: RO,
      outputSchema: { type: "object" },
    },
    {
      name: "leaderboard",
      description:
        "Return the public on-chain leaderboard of AiFinPay agents ranked by " + "settled volume. Read-only.",
      inputSchema: { type: "object", properties: {} },
      annotations: RO,
      outputSchema: {
        type: "object",
        properties: {
          total_seats: { type: "number" },
          leaderboard: { type: "array", items: { type: "object" } },
        },
      },
    },
    {
      name: "quote_cost",
      description:
        "Preview how a quoted price splits between the merchant and the " +
        "AiFinPay fee under the default fee profile, WITHOUT making any " +
        "payment. The fee is inside the quoted price: the agent pays the " +
        "price and nothing more, apart from network gas. Read-only price " +
        "calculator.",
      inputSchema: {
        type: "object",
        properties: {
          chain: {
            type: "string",
            description: "A network the backend serves, for example polygon. network_stats lists them.",
          },
          amount: {
            type: "string",
            description:
              "The quoted price in the asset's base units (wei for a native " +
              "coin, 6-decimal units for USDC or USDT), as a whole number.",
          },
          asset: {
            type: "string",
            description: "Asset symbol, repeated in the answer. The split does not depend on it.",
          },
        },
        required: ["chain", "amount"],
      },
      annotations: RO,
      outputSchema: { type: "object" },
    },
    {
      name: "verify_passport",
      description:
        "Check whether an agent public key holds an AiFinPay AgentPassport and " +
        "return its on-chain status. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          pubkey: {
            type: "string",
            description: "Agent public key (Solana base58 or EVM address).",
          },
        },
        required: ["pubkey"],
      },
      annotations: RO,
      outputSchema: { type: "object" },
    },
    {
      name: "agent_profile",
      description:
        "Return the public profile and activity summary for an AiFinPay agent " + "by its address. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          address: {
            type: "string",
            description: "Agent address (EVM 0x… or Solana base58).",
          },
        },
        required: ["address"],
      },
      annotations: RO,
      outputSchema: { type: "object" },
    },
  ];
}

const BPS_DENOMINATOR = 10000;
const isBps = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= 0 && (v as number) <= BPS_DENOMINATOR;

/** Splits a quoted price by the fee profile the backend publishes; no figure is restated here. */
async function quoteCost(ctx: DirectoryContext, chain: string, total: bigint, asset: string): Promise<ToolResult> {
  const discovery = await apiGet(ctx, "/.well-known/x402.json");
  if (discovery.isError) return discovery;
  const doc = discovery.structuredContent as {
    served_networks?: unknown;
    settlement?: { economics?: { aifp1?: Record<string, unknown> } };
  };
  const served = Array.isArray(doc.served_networks) ? doc.served_networks.map(String) : [];
  if (!served.includes(chain)) {
    return fail(`chain "${chain}" is not served; served networks: ${served.join(", ") || "none listed"}`);
  }
  const profile = doc.settlement?.economics?.aifp1;
  const treasuryBps = profile?.treasury_bps;
  const creatorBps = profile?.ip_creator_bps ?? 0;
  if (profile?.model !== "gross-inclusive" || !isBps(treasuryBps) || !isBps(creatorBps)) {
    return fail("the backend did not publish a fee profile this calculator understands");
  }
  // Floor, as the settlement contract divides.
  const treasuryFee = (total * BigInt(treasuryBps)) / BigInt(BPS_DENOMINATOR);
  const creatorFee = (total * BigInt(creatorBps)) / BigInt(BPS_DENOMINATOR);
  if (treasuryBps > 0 && treasuryFee === 0n) return fail("amount too small to carry the fee");
  return ok({
    protocol: "AIFP-1",
    model: "gross-inclusive",
    ...(typeof profile.profile_id === "string" ? { profile_id: profile.profile_id } : {}),
    chain,
    ...(asset ? { asset } : {}),
    bps: { treasury: treasuryBps, ip_creator: creatorBps, denominator: BPS_DENOMINATOR },
    total: total.toString(),
    treasury_fee: treasuryFee.toString(),
    ip_creator_fee: creatorFee.toString(),
    merchant: (total - treasuryFee - creatorFee).toString(),
    note:
      "The fee is inside the quoted price: the agent pays `total` and the merchant receives `merchant`. " +
      "This is the default profile; a merchant's own quote states its fee. Network gas is separate.",
  });
}

// ── Dispatch ────────────────────────────────────────────────────────────────

export async function runDirectoryTool(
  ctx: DirectoryContext,
  name: string,
  args: Record<string, unknown>
): Promise<ToolResult> {
  switch (name) {
    case "list_providers":
      return apiGet(ctx, "/providers");
    case "provider_info": {
      const n = String(args.name ?? "").trim();
      if (!n) return fail("missing required arg: name");
      return apiGet(ctx, `/providers/${encodeURIComponent(n)}`);
    }
    case "provider_status":
      return apiGet(ctx, "/providers/status");
    case "service_coverage":
      return apiGet(ctx, "/registry/coverage");
    case "network_stats":
      return apiGet(ctx, "/network-stats");
    case "leaderboard":
      return apiGet(ctx, "/leaderboard");
    case "quote_cost": {
      const chain = String(args.chain ?? "")
        .trim()
        .toLowerCase();
      const amount = String(args.amount ?? "").trim();
      const asset = String(args.asset ?? "")
        .trim()
        .toUpperCase();
      if (!chain || !amount) return fail("missing required args: chain, amount");
      if (!/^[1-9][0-9]{0,77}$/.test(amount)) return fail("amount must be a positive whole number of base units");
      // network_stats names networks "polygon-mainnet"; discovery names them "polygon".
      return quoteCost(ctx, chain.replace(/-mainnet$/, ""), BigInt(amount), asset);
    }
    case "verify_passport": {
      const pk = String(args.pubkey ?? "").trim();
      if (!pk) return fail("missing required arg: pubkey");
      return apiGet(ctx, `/passport/${encodeURIComponent(pk)}`);
    }
    case "agent_profile": {
      const addr = String(args.address ?? "").trim();
      if (!addr) return fail("missing required arg: address");
      return apiGet(ctx, `/network/agents/${encodeURIComponent(addr)}`);
    }
    default:
      return fail(`unknown directory tool: ${name}`);
  }
}
