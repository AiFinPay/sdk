/** Receipt scope and gateway URL rules, ported from the server. */
import { Aifp1Error } from "./errors.js";

// ── Scope, ported from the server ─────────────────────────────────────────
//
// backend/aifp/scope.js decides whether a receipt covers a request, and this
// is the same decision made one round-trip earlier. It is a port, not an
// approximation: a client that is *stricter* wastes money on batches it
// already owns, and one that is *looser* sends a receipt the gateway answers
// 403 for. Keep the two in step.

/** Mirror of scope.js scopeCovers(). */
export function scopeCovers(scope: string | undefined, resource: string, path: string): boolean {
  if (scope === "merchant") return true;
  if (scope === "prefix") {
    // A discovery document lists a section as "/x/*" with scope prefix.
    const base = resource.endsWith("/*") ? resource.slice(0, -1) : resource;
    if (base === "/") return true; // whole site, spelled as a prefix
    if (path === base) return true; // the prefix path itself
    // The trailing slash is what stops /articles covering /articles-internal.
    const boundary = base.endsWith("/") ? base : base + "/";
    // "/paid/" is bought for a "/paid/*" 402, and that wildcard covers "/paid" itself.
    return path === boundary.slice(0, -1) || path.startsWith(boundary);
  }
  return patternCovers(resource, path); // 'exact', and anything unrecognised
}

/**
 * Mirror of scope.js patternCovers(): a merchant registers "/movies/*" as ONE
 * resource, and both the 402 and the receipt name that pattern rather than the
 * URL. It covers "/movies" and everything under "/movies/".
 *
 * This port stopped at `path === resource` while the server and @aifinpay/gate
 * learnt wildcards, so a direct Raters page (402 for "/movies/*" on
 * "/movies/11/that-70s-show") was refused before quoting, and a receipt bought
 * for the pattern was never found in the cache for the next page.
 */
export function patternCovers(pattern: string, path: string): boolean {
  const pat = String(pattern || "");
  if (!pat.endsWith("/*")) return path === pat;
  return path === pat.slice(0, -2) || path.startsWith(pat.slice(0, -1));
}

function decodeAscii(text: string): string {
  return text.replace(/%([0-9a-f]{2})/gi, (match, hex: string) => {
    const code = parseInt(hex, 16);
    return code < 0x80 && code !== 0x3f && code !== 0x23 ? String.fromCharCode(code) : match;
  });
}

/** Mirror of inspectPath in @aifinpay/gate: the page a gate reads a spelling as. */
export function readPath(raw: string, { literalCase = false }: { literalCase?: boolean } = {}): string {
  let path = String(raw ?? "/").split(/[?#]/, 1)[0] || "/";
  for (let round = 0; round < 3; round++) {
    const next = decodeAscii(path).replace(/\\/g, "/");
    if (next === path) break;
    path = next;
  }
  const out: string[] = [];
  for (const piece of path.split("/")) {
    const segment = piece.split(";", 1)[0] as string;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  const read = ("/" + out.join("/")).replace(/[^\x00-\x7f]+/g, (run) =>
    Array.from(new TextEncoder().encode(run), (b) => `%${b.toString(16).padStart(2, "0")}`).join("")
  );
  return literalCase ? read.replace(/%[0-9a-f]{2}/gi, (hex) => hex.toLowerCase()) : read.toLowerCase();
}

/** A gate prices a page with an escaped mark as the page before it, so its 402 may name that page. */
export function challengeCovers(resource: string, restPath: string): boolean {
  const asked = readPath(restPath);
  const at = asked.search(/%(3f|23)/);
  return (
    patternCovers(readResource(resource), asked) ||
    (at >= 0 && patternCovers(readResource(resource), readPath(asked.slice(0, at))))
  );
}

/** Mirror of spelledAsPath in @aifinpay/gate: a pattern or a receipt's resource, read the way a path is. */
export function readResource(resource: string, options: { literalCase?: boolean } = {}): string {
  const text = String(resource ?? "");
  if (!text.startsWith("/")) return text;
  if (!text.endsWith("/*")) return readPath(text, options);
  const base = readPath(text.slice(0, -2), options);
  return base === "/" ? "/*" : `${base}/*`;
}

/** One account in the spelling each chain allows: an EVM address has no case. */
export function sameAccount(a: string, b: string): boolean {
  const evm = /^0x[0-9a-fA-F]{40}$/;
  return evm.test(a) && evm.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Mirror of routes/gateway.js prefixHint(): /articles/2026/thing → /articles/,
 * and a single-segment path → "/" (the whole site).
 */
export function prefixHint(path: string): string {
  const segs = String(path || "/")
    .split("/")
    .filter(Boolean);
  return segs.length > 1 ? `/${segs[0]}/` : "/";
}

/**
 * Split a gateway URL the way routes/gateway.js splits it: first path segment
 * is the merchant slug, the rest is the merchant-relative resource, and the
 * query string is not part of either.
 *
 * `site` (origin + slug) is the cache key. It is the only merchant identity
 * available before the first 402 answers with a merchant_id. The gateway
 * repeats the slug → merchant lookup on every request and a slug can change
 * hands, so a site is pinned to the merchant it was first paid as (see Merchant
 * pins).
 */
/**
 * Gateway origins this client will settle against.
 *
 * Without this the client paid whoever answered. parseGatewayUrl looked only
 * at the path, so ANY host could return {error:"AIFP-402", protocol:"AIFP-1",
 * merchant_id:"mrch_theirs"} and the agent would quote, settle real POL to the
 * address in that quote, and hand over a receipt. The 402 is unauthenticated
 * by construction — it is the answer to a request that carried no credentials —
 * so the only thing separating a paywall from a trap is knowing whose paywall
 * it is.
 *
 * Override for self-hosted gateways; an empty list is refused rather than
 * treated as "allow all", because that is the shape a config bug takes.
 */
export const DEFAULT_GATEWAY_ORIGINS = ["https://gateway.aifinpay.io"] as const;

export function parseGatewayUrl(
  url: string,
  allowedOrigins: readonly string[] = DEFAULT_GATEWAY_ORIGINS,
  resourcePathMode: "gateway" | "direct" = "gateway"
): { site: string; slug: string; restPath: string } {
  if (resourcePathMode !== "gateway" && resourcePathMode !== "direct") {
    throw new Aifp1Error("resourcePathMode must be 'gateway' or 'direct'");
  }
  const u = new URL(url);
  if (!allowedOrigins.length) {
    throw new Aifp1Error(
      "no allowed gateway origins configured — refusing to pay any host. " +
        "Pass gatewayOrigins explicitly for a self-hosted gateway."
    );
  }
  if (!allowedOrigins.includes(u.origin)) {
    throw new Aifp1Error(
      `${u.origin} is not a known AiFinPay gateway (allowed: ${allowedOrigins.join(", ")}). ` +
        "Refusing to settle: a 402 is unauthenticated, so paying an unrecognised host " +
        "means paying whoever answered."
    );
  }
  if (resourcePathMode === "direct") {
    return { site: u.origin, slug: "", restPath: u.pathname };
  }
  const segments = u.pathname.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new Aifp1Error(
      `${url} has no merchant slug — a gateway URL looks like https://gateway.aifinpay.io/{slug}/path`
    );
  }
  const slug = segments[0]!;
  return {
    site: `${u.origin}/${slug}`,
    slug,
    restPath: "/" + segments.slice(1).join("/"),
  };
}

/**
 * The `exp` of a receipt JWT, in ms, without verifying it — we are not
 * authenticating the token here, only recovering a expiry the response failed
 * to state. Returns null if the claim is absent or unreadable.
 */
export function jwtExpiryMs(jwt: string): number | null {
  try {
    const payload = jwt.split(".")[1];
    if (!payload) return null;
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof json.exp === "number" ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}
