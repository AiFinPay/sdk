/** Aptos and NEAR JSON-RPC access and live contract views. */
import { settlementHttp } from "../../lib/settlementHttp.js";
import { AccountV14Pin, canonicalUint, fail, need, unavailable } from "./types.js";

// RPC

export interface AccountV14Rpc {
  get(path: string): Promise<unknown>;
  /** Aptos JSON or BCS POST under the node's /v1 base. */
  post(path: string, body: unknown, contentType?: string): Promise<unknown>;
  /** NEAR JSON-RPC. */
  call(method: string, params: unknown): Promise<unknown>;
}

export class AccountV14HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "AccountV14HttpStatusError";
  }
}

export function accountV14Rpc(url: string, fetchImpl: typeof fetch = fetch): AccountV14Rpc {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fail("invalid account chain RPC URL");
  }
  need(["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password, "invalid RPC URL");
  const base = url.replace(/\/+$/, "");
  let id = 0;
  const json = async (target: string, init: RequestInit): Promise<unknown> => {
    const { response, text } = await settlementHttp(fetchImpl, target, init);
    if (!response.ok)
      throw new AccountV14HttpStatusError(response.status, `account chain RPC answered ${response.status}`);
    return JSON.parse(text);
  };
  return {
    get: (path) => json(`${base}/${path.replace(/^\/+/, "")}`, { headers: { accept: "application/json" } }),
    post: (path, body, contentType = "application/json") =>
      json(`${base}/${path.replace(/^\/+/, "")}`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": contentType },
        body: body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
      }),
    call: async (method, params) => {
      const data = (await json(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      })) as { error?: unknown; result?: { error?: unknown } };
      if (data.error || data.result?.error || !Object.hasOwn(data, "result"))
        unavailable(`NEAR RPC ${method} refused the request`);
      return data.result;
    },
  };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function aptosView(
  rpc: AccountV14Rpc,
  pin: Pick<AccountV14Pin, "contract">,
  name: string,
  args: unknown[]
): Promise<unknown[]> {
  const result = await rpc.post("view", {
    function: `${pin.contract}::splitter::${name}`,
    type_arguments: [],
    arguments: args,
  });
  need(Array.isArray(result), `Aptos view ${name} returned an unexpected shape`);
  return result;
}
export async function nearView(
  rpc: AccountV14Rpc,
  pin: Pick<AccountV14Pin, "contract">,
  name: string,
  args: unknown
): Promise<unknown> {
  const result = (await rpc.call("query", {
    request_type: "call_function",
    finality: "final",
    account_id: pin.contract,
    method_name: name,
    args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
  })) as { result?: unknown };
  need(Array.isArray(result?.result), `NEAR view ${name} returned an unexpected shape`);
  return JSON.parse(Buffer.from(result.result as number[]).toString("utf8"));
}
export function liveUint(value: unknown, width = 8): bigint {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return canonicalUint(text, width);
}
