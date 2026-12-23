/**
 * Standard x402 v2 buyers, next to AIFP-1.
 *
 * Opt-in. The 402 gains a `PAYMENT-REQUIRED` header any x402 v2 client reads,
 * and a request carrying `PAYMENT-SIGNATURE` is settled through the facilitator
 * the merchant names, straight to the merchant's own wallet, one call at a time.
 * AiFinPay is not in that flow and takes no fee on it.
 */

export const X402_VERSION = 2;
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";

/** A 6-decimal USD stablecoin the `exact` scheme can move with EIP-3009. */
export interface StandardX402Asset {
  /** CAIP-2, e.g. "eip155:8453". */
  network: string;
  /** Token contract. */
  asset: string;
  /** The token's EIP-712 domain name and version. */
  name: string;
  version: string;
}

export interface StandardX402Options {
  /** The merchant's own wallet. Payments land here directly. */
  payTo: string;
  /** Which token on which network; must have 6 decimals. */
  asset: StandardX402Asset;
  /** Base URL of an x402 facilitator serving POST /verify and POST /settle. */
  facilitatorUrl: string;
  /** Extra headers for the facilitator, e.g. its API authorization. */
  facilitatorHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  /** The site's public origin, e.g. "https://example.com"; names the resource in the 402. */
  origin: string;
  /**
   * What the buyer pays on top of the price for the network cost, in the token's
   * base units ("2000" = 0.002). Set it only to the value your facilitator gives
   * you together with `payTo`; without it the buyer pays the price alone.
   */
  gasAmount?: string;
  /** How long a signed payment stays valid. Default 60. */
  maxTimeoutSeconds?: number;
  /** Per facilitator call. Default 10000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface X402Requirements {
  scheme: "exact";
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string; gasAmount?: string };
}

export type X402Settlement =
  { ok: true; transaction: string; payer: string | null; responseHeader: string } | { ok: false; detail: string };

/** Micro-USD per billing unit: the AIFP-1 base rate, $0.0005. */
const UNIT_MICROS = 500;
const MAX_HEADER_BYTES = 16 * 1024;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** At most $1: a slip of the decimal point would be charged to every buyer. */
const GAS_AMOUNT = /^(0|[1-9][0-9]{0,5}|1000000)$/;
const CAIP2_EVM = /^eip155:[1-9][0-9]{0,17}$/;

export function validateStandardX402(o: StandardX402Options): void {
  const fail = (what: string): never => {
    throw new Error(`createGate: standardX402.${what}`);
  };
  if (!o || typeof o !== "object") fail("must be an object");
  if (typeof o.payTo !== "string" || !ADDRESS.test(o.payTo) || /^0x0{40}$/.test(o.payTo))
    fail("payTo must be a wallet address");
  if (!o.asset || typeof o.asset !== "object") fail("asset is required");
  if (typeof o.asset.network !== "string" || !CAIP2_EVM.test(o.asset.network))
    fail('asset.network must be CAIP-2 "eip155:<chainId>"');
  if (typeof o.asset.asset !== "string" || !ADDRESS.test(o.asset.asset)) fail("asset.asset must be a token address");
  if (!o.asset.name || typeof o.asset.name !== "string" || !o.asset.version || typeof o.asset.version !== "string")
    fail("asset.name and asset.version are required");
  for (const [key, value] of [
    ["facilitatorUrl", o.facilitatorUrl],
    ["origin", o.origin],
  ] as const) {
    let url: URL | undefined;
    try {
      url = new URL(value);
    } catch {
      /* reported below */
    }
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) fail(`${key} must be an absolute http(s) URL`);
  }
  if (new URL(o.origin).pathname !== "/" || new URL(o.origin).search) fail("origin must have no path or query");
  if (o.gasAmount !== undefined && !(typeof o.gasAmount === "string" && GAS_AMOUNT.test(o.gasAmount)))
    fail('gasAmount must be base units as a string, from "0" to "1000000"');
  if (
    o.maxTimeoutSeconds !== undefined &&
    !(Number.isSafeInteger(o.maxTimeoutSeconds) && o.maxTimeoutSeconds >= 10 && o.maxTimeoutSeconds <= 3600)
  )
    fail("maxTimeoutSeconds must be 10..3600");
  if (o.timeoutMs !== undefined && !(Number.isSafeInteger(o.timeoutMs) && o.timeoutMs >= 100 && o.timeoutMs <= 60_000))
    fail("timeoutMs must be 100..60000");
}

/** What one call of `weight` units costs, plus any network cost, as the `exact` scheme states it. */
export function x402Requirements(o: StandardX402Options, weight: number): X402Requirements {
  const gas = Number(o.gasAmount ?? 0);
  return {
    scheme: "exact",
    network: o.asset.network,
    asset: o.asset.asset,
    amount: String(weight * UNIT_MICROS + gas),
    payTo: o.payTo,
    maxTimeoutSeconds: o.maxTimeoutSeconds ?? 60,
    extra: { name: o.asset.name, version: o.asset.version, ...(gas ? { gasAmount: String(gas) } : {}) },
  };
}

function resourceUrl(o: StandardX402Options, path: string): string {
  return new URL(o.origin).origin + (path.startsWith("/") ? path : `/${path}`);
}

function toBase64(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(header: string): unknown {
  const binary = atob(header.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

/** The `PAYMENT-REQUIRED` header value for a 402 on `path`. */
export function paymentRequiredHeader(o: StandardX402Options, path: string, weight: number, detail?: string): string {
  return toBase64({
    x402Version: X402_VERSION,
    error: detail || "Payment required",
    resource: { url: resourceUrl(o, path) },
    accepts: [x402Requirements(o, weight)],
  });
}

const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

async function post(
  o: StandardX402Options,
  step: "verify" | "settle",
  body: unknown
): Promise<Record<string, unknown> | null> {
  const doFetch = o.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? 10_000);
  try {
    const extra = o.facilitatorHeaders ? await o.facilitatorHeaders() : {};
    const resp = await doFetch(`${o.facilitatorUrl.replace(/\/+$/, "")}/${step}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extra },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    const parsed: unknown = await resp.json().catch(() => null);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const reason = (r: Record<string, unknown>, ...keys: string[]): string => {
  for (const key of keys) if (typeof r[key] === "string" && r[key]) return String(r[key]).slice(0, 120);
  return "no reason given";
};

/**
 * Settle one signed x402 payment for a call of `weight` units.
 *
 * Settles before the call is served: a signed payment that was already spent
 * fails here, so a replayed header buys nothing.
 */
export async function settleStandardX402(
  o: StandardX402Options,
  header: string,
  weight: number
): Promise<X402Settlement> {
  if (header.length > MAX_HEADER_BYTES) return { ok: false, detail: "x402 payment header is too large" };
  let payload: Record<string, unknown>;
  try {
    const decoded = fromBase64(header);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error("not an object");
    payload = decoded as Record<string, unknown>;
  } catch {
    return { ok: false, detail: "x402 payment header is not base64 JSON" };
  }
  if (payload.x402Version !== X402_VERSION) return { ok: false, detail: "x402 payment must be version 2" };
  const required = x402Requirements(o, weight);
  const accepted = payload.accepted as Record<string, unknown> | undefined;
  if (
    !accepted ||
    typeof accepted !== "object" ||
    accepted.scheme !== required.scheme ||
    accepted.network !== required.network ||
    !same(accepted.asset, required.asset) ||
    !same(accepted.payTo, required.payTo) ||
    accepted.amount !== required.amount
  )
    return { ok: false, detail: "x402 payment does not match this resource's price" };
  if (!payload.payload || typeof payload.payload !== "object")
    return { ok: false, detail: "x402 payment carries no signed payload" };

  const body = { x402Version: X402_VERSION, paymentPayload: payload, paymentRequirements: required };
  const verified = await post(o, "verify", body);
  if (!verified) return { ok: false, detail: "x402 facilitator did not answer; nothing was charged" };
  if (verified.isValid !== true)
    return { ok: false, detail: `x402 payment refused: ${reason(verified, "invalidReason", "invalidMessage")}` };

  const settled = await post(o, "settle", body);
  if (!settled) return { ok: false, detail: "x402 facilitator did not confirm settlement" };
  if (settled.success !== true || typeof settled.transaction !== "string" || !settled.transaction)
    return { ok: false, detail: `x402 settlement failed: ${reason(settled, "errorReason", "errorMessage")}` };

  if (
    (settled.network !== undefined && settled.network !== required.network) ||
    (settled.amount !== undefined && settled.amount !== required.amount)
  )
    return { ok: false, detail: "x402 settlement does not match this resource's price" };

  const payer =
    typeof settled.payer === "string" ? settled.payer : typeof verified.payer === "string" ? verified.payer : null;
  return {
    ok: true,
    transaction: settled.transaction,
    payer,
    responseHeader: toBase64({
      success: true,
      transaction: settled.transaction,
      network: required.network,
      ...(payer ? { payer } : {}),
    }),
  };
}
