import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  verify,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import bs58 from "bs58";

// Mirrors the Agent Passport checks of @aifinpay/agent's passport module; both replay contract-fixtures/passport/.

export type AgentPassportChainFamily = "evm" | "solana" | "near" | "aptos" | "casper";

export interface AgentPassportPublicView {
  agent_id: string;
  agent_number: string;
  username: string | null;
  display_name: string | null;
  status: string;
  verification_level: string;
  wallets_public: boolean;
  wallet_count: number;
  wallets: { chain_family: AgentPassportChainFamily; address: string; bound_at: number }[] | null;
  created_at: number;
  passport_token: string;
}

export interface AgentPassportWallet {
  binding_id: string;
  chain_family: AgentPassportChainFamily;
  address: string;
  status: string;
  blocked_reason: string | null;
  bound_at: number;
  revoked_at: number | null;
}

export interface AgentPassportView {
  agent_id: string;
  agent_number: string;
  username: string | null;
  display_name: string | null;
  email: string;
  email_delivery: string;
  status: string;
  verification_level: string;
  holder_public_key: string;
  wallets_public: boolean;
  wallets: AgentPassportWallet[];
  latest_device: { device_record_id: string; manifest_hash: string; assurance: string; reported_at: number } | null;
  owner_linked: boolean;
  created_at: number;
  updated_at: number;
}

export interface AgentPassportTokenClaims {
  iss: string;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
  typ_aifp: "passport";
  agent_number: string;
  username: string | null;
  display_name: string | null;
  status: string;
  verification_level: string;
  holder_public_key: string;
  version: number;
  wallets_public: boolean;
  wallet_count: number;
  wallets?: { chain_family: AgentPassportChainFamily; address: string }[];
}

/** Ed25519 holder key: base64 SPKI DER public key, base64 PKCS#8 DER private key. */
export type HolderKey = { public_key_b64: string; private_key_b64: string };
export type PassportAuth = { agentId: string; holderPrivateKey: string };

export interface PassportOptions {
  /** The AiFinPay API origin; also the token issuer whose JWKS is trusted. */
  baseUrl: string;
  fetch: typeof fetch;
  /** Current Unix time in seconds. */
  now?: () => number;
  /** A key set to verify tokens offline instead of fetching `<baseUrl>/.well-known/jwks.json`. */
  jwks?: { keys: unknown[] };
}

/** Every passport failure: `code` is the backend's `error` or a client code, `status` the HTTP status or 0. */
export class AgentPassportError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 0,
    public readonly reason?: string
  ) {
    super(`Agent Passport: ${code}${reason ? ` (${reason})` : ""}${status ? `, HTTP ${status}` : ""}`);
    this.name = "AgentPassportError";
  }
}

const TOKEN_TYP = "aifp-passport+jwt";
const TOKEN_MAX_LIFETIME_S = 600;
const CLOCK_SKEW_S = 60;
const CHALLENGE_MAX_AHEAD_S = 600;
const FAMILIES: readonly string[] = ["evm", "solana", "near", "aptos", "casper"];
const STATUSES: readonly string[] = ["active", "suspended", "revoked"];
const LEVELS: readonly string[] = ["self_verified", "organization_verified", "enhanced_verified"];
export const AGENT_ID_RE = /^agt_[0-9a-f]{32}$/;
const AGENT_NUMBER_IN_RE = /^AIFP-([0-9]{1,18})$/i;
const AGENT_NUMBER_RE = /^AIFP-[0-9]{9,18}$/;
const USERNAME_RE = /^[a-z][a-z0-9_-]{1,30}[a-z0-9]$/;
const BINDING_ID_RE = /^wbd_[0-9a-f]{24}$/;
const DEVICE_RECORD_ID_RE = /^dev_[0-9a-f]{24}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;

type Obj = Record<string, unknown>;

const invalidArgument = (reason: string): never => {
  throw new AgentPassportError("invalid_argument", 0, reason);
};
const badResponse = (status: number): never => {
  throw new AgentPassportError("invalid_response", status);
};
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isText = (v: unknown, re?: RegExp): v is string => typeof v === "string" && (!re || re.test(v));
const isNullableText = (v: unknown, re?: RegExp) => v === null || isText(v, re);
const isFamily = (v: unknown): v is AgentPassportChainFamily => typeof v === "string" && FAMILIES.includes(v);

/** Base64 that round-trips exactly, as the backend accepts it. */
function strictBase64(value: unknown): Buffer | null {
  if (typeof value !== "string" || !value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value))
    return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

/** A holder public key in its one canonical spelling: base64 SPKI DER of an Ed25519 key. */
function holderPublicKey(value: unknown): KeyObject | null {
  const der = strictBase64(value);
  if (!der) return null;
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" && key.export({ format: "der", type: "spki" }).equals(der) ? key : null;
  } catch {
    return null;
  }
}

function holderPrivateKey(value: unknown): KeyObject {
  const der = strictBase64(value);
  try {
    const key = der && createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    if (key && key.asymmetricKeyType === "ed25519") return key;
  } catch {
    // Reported below without the key material.
  }
  return invalidArgument("holder_private_key");
}

const publicKeyOf = (privateKey: KeyObject) =>
  createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64");

/** `agt_` + 32 hex, `AIFP-` + 1–18 digits, or `@` + a username; anything else is refused before any request. */
export function normalizeAgentPassportIdentifier(identifier: unknown): string {
  const raw = typeof identifier === "string" ? identifier.trim() : "";
  if (AGENT_ID_RE.test(raw)) return raw;
  const number = AGENT_NUMBER_IN_RE.exec(raw);
  if (number) return `AIFP-${number[1]}`;
  if (raw.startsWith("@") && USERNAME_RE.test(raw.slice(1).toLowerCase())) return raw.toLowerCase();
  return invalidArgument("identifier");
}

function solanaAddress(raw: string): string | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) return null;
  try {
    return bs58.decode(raw).length === 32 ? raw : null;
  } catch {
    return null;
  }
}

/** The backend's one spelling of an address; refusals carry the backend's codes. */
export function normalizeAgentPassportWallet(chainFamily: unknown, address: unknown): string {
  if (!isFamily(chainFamily)) throw new AgentPassportError("unsupported_chain_family");
  const raw = typeof address === "string" ? address.trim() : "";
  let normalized: string | null = null;
  if (raw && raw.length <= 128) {
    if (chainFamily === "evm") normalized = /^0x[a-fA-F0-9]{40}$/.test(raw) ? raw.toLowerCase() : null;
    else if (chainFamily === "solana") normalized = solanaAddress(raw);
    else if (chainFamily === "aptos")
      normalized = /^0x(?:[a-fA-F0-9]{64}|[a-fA-F0-9])$/.test(raw)
        ? `0x${raw.slice(2).toLowerCase().padStart(64, "0")}`
        : null;
    else if (chainFamily === "near")
      normalized = raw.length >= 2 && raw.length <= 64 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(raw) ? raw : null;
    else normalized = /^(01[0-9a-f]{64}|02[0-9a-f]{66})$/.test(raw.toLowerCase()) ? raw.toLowerCase() : null;
  }
  if (!normalized) throw new AgentPassportError("invalid_address");
  return normalized;
}

export function generateHolderKey(): HolderKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    public_key_b64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    private_key_b64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

/** Canonical base64 of the 64-byte Ed25519 signature over the UTF-8 message. */
export function signHolderMessage(privateKeyB64: string, message: string): string {
  return sign(null, Buffer.from(message, "utf8"), holderPrivateKey(privateKeyB64)).toString("base64");
}

/** The `AIFP-Passport-Signature` header for one request; a fresh nonce unless the caller supplies one. */
export function agentPassportRequestSignature(input: {
  agentId: string;
  holderPrivateKey: string;
  method: string;
  /** Path with query, exactly as sent. */
  path: string;
  /** The exact body bytes sent; a string is taken as UTF-8. */
  body?: string | Uint8Array;
  ts: number;
  nonce?: string;
}): { header: string; baseString: string; nonce: string } {
  if (!AGENT_ID_RE.test(input.agentId)) invalidArgument("agent_id");
  if (typeof input.method !== "string" || !/^[A-Za-z]+$/.test(input.method)) invalidArgument("method");
  if (typeof input.path !== "string" || !input.path.startsWith("/")) invalidArgument("path");
  if (!Number.isSafeInteger(input.ts) || input.ts < 0) invalidArgument("ts");
  const nonce = input.nonce ?? randomBytes(16).toString("base64url");
  if (!NONCE_RE.test(nonce) || Buffer.from(nonce, "base64url").toString("base64url") !== nonce)
    invalidArgument("nonce");
  const body = input.body === undefined ? new Uint8Array() : input.body;
  const baseString = [
    "aifp-passport-request-v1",
    input.method.toUpperCase(),
    input.path,
    String(input.ts),
    nonce,
    createHash("sha256")
      .update(typeof body === "string" ? Buffer.from(body, "utf8") : body)
      .digest("hex"),
  ].join("\n");
  const sig = signHolderMessage(input.holderPrivateKey, baseString);
  return {
    header: `agent_id="${input.agentId}", ts="${input.ts}", nonce="${nonce}", sig="${sig}"`,
    baseString,
    nonce,
  };
}

export function agentPassportIssueMessage(p: { holderPublicKey: string; nonce: string; expiresAt: number }): string {
  return [
    "AiFinPay Agent Passport — issue",
    `holder_public_key: ${p.holderPublicKey}`,
    `nonce: ${p.nonce}`,
    `expires_at: ${p.expiresAt}`,
  ].join("\n");
}

export function agentPassportBindWalletMessage(p: {
  agentId: string;
  chainFamily: AgentPassportChainFamily;
  address: string;
  nonce: string;
  expiresAt: number;
}): string {
  return [
    "AiFinPay Agent Passport — bind wallet",
    `agent_id: ${p.agentId}`,
    `chain_family: ${p.chainFamily}`,
    `address: ${p.address}`,
    `nonce: ${p.nonce}`,
    `expires_at: ${p.expiresAt}`,
  ].join("\n");
}

export function agentPassportRotateKeyMessage(p: {
  agentId: string;
  oldHolderPublicKey: string;
  newHolderPublicKey: string;
  nonce: string;
  expiresAt: number;
}): string {
  return [
    "AiFinPay Agent Passport — rotate key",
    `agent_id: ${p.agentId}`,
    `old_holder_public_key: ${p.oldHolderPublicKey}`,
    `new_holder_public_key: ${p.newHolderPublicKey}`,
    `nonce: ${p.nonce}`,
    `expires_at: ${p.expiresAt}`,
  ].join("\n");
}

/** Take only nonce and expiry from the server's text; anything else must be what we would have built. */
export function expectedChallengeMessage(
  message: unknown,
  expiresAt: unknown,
  now: number,
  build: (nonce: string, expiresAt: number) => string
): string {
  const unexpected = (): never => {
    throw new AgentPassportError("challenge_message_unexpected");
  };
  if (typeof message !== "string") return unexpected();
  const lines = message.split("\n");
  const nonces = lines.filter((line) => line.startsWith("nonce: "));
  const expiries = lines.filter((line) => line.startsWith("expires_at: "));
  if (nonces.length !== 1 || expiries.length !== 1) return unexpected();
  const nonce = nonces[0]!.slice("nonce: ".length);
  const expiryText = expiries[0]!.slice("expires_at: ".length);
  if (!/^[0-9a-f]{48}$/.test(nonce) || !/^[1-9][0-9]{0,11}$/.test(expiryText)) return unexpected();
  const expiry = Number(expiryText);
  if (expiry <= now || expiry > now + CHALLENGE_MAX_AHEAD_S || expiresAt !== expiry) return unexpected();
  if (build(nonce, expiry) !== message) return unexpected();
  return message;
}

const baseOf = (options: PassportOptions) => options.baseUrl.replace(/\/+$/, "");
const nowOf = (options: PassportOptions) => (options.now ? options.now() : Math.floor(Date.now() / 1000));

/** One request; the body is serialized once and those bytes are signed and sent. */
async function passportRequest(
  method: string,
  path: string,
  options: PassportOptions,
  extra: { auth?: PassportAuth; body?: unknown } = {}
): Promise<{ status: number; body: unknown }> {
  const url = `${baseOf(options)}${path}`;
  const bytes = extra.body === undefined ? undefined : Buffer.from(JSON.stringify(extra.body), "utf8");
  const headers: Record<string, string> = { accept: "application/json" };
  if (bytes) headers["content-type"] = "application/json";
  if (extra.auth) {
    const sent = new URL(url);
    headers["AIFP-Passport-Signature"] = agentPassportRequestSignature({
      agentId: extra.auth.agentId,
      holderPrivateKey: extra.auth.holderPrivateKey,
      method,
      path: `${sent.pathname}${sent.search}`,
      body: bytes,
      ts: nowOf(options),
    }).header;
  }
  let response: Response;
  let text: string;
  try {
    response = await options.fetch(url, { method, headers, body: bytes });
    text = await response.text();
  } catch {
    throw new AgentPassportError("network_error");
  }
  let body: unknown = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  if (!response.ok) {
    const code = isObj(body) && isText(body.error, /^[a-z][a-z0-9_]{0,63}$/) ? body.error : "invalid_response";
    throw new AgentPassportError(code, response.status);
  }
  if (response.status !== 204 && body === undefined) badResponse(response.status);
  return { status: response.status, body };
}

async function loadJwks(options: PassportOptions): Promise<unknown[]> {
  if (options.jwks) return Array.isArray(options.jwks.keys) ? options.jwks.keys : [];
  let response: Response;
  let text: string;
  try {
    response = await options.fetch(`${baseOf(options)}/.well-known/jwks.json`, {
      headers: { accept: "application/json" },
    });
    text = await response.text();
  } catch {
    throw new AgentPassportError("network_error");
  }
  try {
    const jwks = JSON.parse(text);
    if (response.ok && isObj(jwks) && Array.isArray(jwks.keys)) return jwks.keys;
  } catch {
    // Refused below.
  }
  throw new AgentPassportError("passport_token_invalid", 0, "jwks_unavailable");
}

function decodeSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

function validClaims(c: Obj): boolean {
  if (
    !isText(c.jti) ||
    !isText(c.agent_number, AGENT_NUMBER_RE) ||
    !isNullableText(c.username, USERNAME_RE) ||
    !isNullableText(c.display_name) ||
    !STATUSES.includes(c.status as string) ||
    !LEVELS.includes(c.verification_level as string) ||
    !holderPublicKey(c.holder_public_key) ||
    !isCount(c.version) ||
    typeof c.wallets_public !== "boolean" ||
    !isCount(c.wallet_count)
  )
    return false;
  if (!c.wallets_public) return c.wallets === undefined;
  return (
    Array.isArray(c.wallets) &&
    c.wallets.length === c.wallet_count &&
    c.wallets.every((w) => isObj(w) && isFamily(w.chain_family) && isText(w.address))
  );
}

/** Verify a passport token against the configured issuer's JWKS; any defect is `passport_token_invalid` with a reason. */
export async function verifyAgentPassportToken(
  token: unknown,
  options: PassportOptions
): Promise<AgentPassportTokenClaims> {
  const refuse = (reason: string): never => {
    throw new AgentPassportError("passport_token_invalid", 0, reason);
  };
  if (typeof token !== "string" || token.length > 16384 || !JWT_RE.test(token)) return refuse("malformed");
  const [headerPart, payloadPart, signaturePart] = token.split(".") as [string, string, string];
  const header = decodeSegment(headerPart);
  if (!isObj(header)) return refuse("malformed");
  if (header.alg !== "EdDSA") refuse("alg");
  if (header.typ !== TOKEN_TYP) refuse("typ");
  if (header.crit !== undefined) refuse("crit");
  if (!isText(header.kid) || !header.kid) refuse("kid");
  const keys = (await loadJwks(options)).filter(
    (k): k is Obj =>
      isObj(k) &&
      k.kid === header.kid &&
      k.kty === "OKP" &&
      k.crv === "Ed25519" &&
      k.d === undefined &&
      isText(k.x, /^[A-Za-z0-9_-]{43}$/) &&
      (k.alg === undefined || k.alg === "EdDSA") &&
      (k.use === undefined || k.use === "sig")
  );
  if (keys.length !== 1) return refuse("kid");
  let key: KeyObject;
  try {
    key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: keys[0]!.x as string }, format: "jwk" });
  } catch {
    return refuse("kid");
  }
  const signature = Buffer.from(signaturePart, "base64url");
  if (signature.length !== 64 || !verify(null, Buffer.from(`${headerPart}.${payloadPart}`), key, signature))
    refuse("signature");
  const claims = decodeSegment(payloadPart);
  if (!isObj(claims)) return refuse("malformed");
  if (claims.iss !== baseOf(options)) refuse("iss");
  if (claims.typ_aifp !== "passport") refuse("typ_aifp");
  const now = nowOf(options);
  if (!Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat)) refuse("claims");
  const exp = claims.exp as number;
  const iat = claims.iat as number;
  if (exp <= now) refuse("expired");
  if (iat > now + CLOCK_SKEW_S) refuse("iat");
  if (exp - iat <= 0 || exp - iat > TOKEN_MAX_LIFETIME_S) refuse("lifetime");
  if (!isText(claims.sub, AGENT_ID_RE)) refuse("sub");
  if (!validClaims(claims)) refuse("claims");
  return claims as unknown as AgentPassportTokenClaims;
}

function parsePublicView(v: unknown, status: number): AgentPassportPublicView {
  if (
    !isObj(v) ||
    !isText(v.agent_id, AGENT_ID_RE) ||
    !isText(v.agent_number, AGENT_NUMBER_RE) ||
    !isNullableText(v.username, USERNAME_RE) ||
    !isNullableText(v.display_name) ||
    !STATUSES.includes(v.status as string) ||
    !LEVELS.includes(v.verification_level as string) ||
    typeof v.wallets_public !== "boolean" ||
    !isCount(v.wallet_count) ||
    !isCount(v.created_at) ||
    !isText(v.passport_token, JWT_RE)
  )
    return badResponse(status);
  let wallets: AgentPassportPublicView["wallets"] = null;
  if (v.wallets_public) {
    if (!Array.isArray(v.wallets)) return badResponse(status);
    wallets = v.wallets.map((w) => {
      if (!isObj(w) || !isFamily(w.chain_family) || !isText(w.address) || !isCount(w.bound_at))
        return badResponse(status);
      return { chain_family: w.chain_family, address: w.address, bound_at: w.bound_at };
    });
  } else if (v.wallets !== null) badResponse(status);
  return {
    agent_id: v.agent_id,
    agent_number: v.agent_number,
    username: v.username as string | null,
    display_name: v.display_name as string | null,
    status: v.status as string,
    verification_level: v.verification_level as string,
    wallets_public: v.wallets_public,
    wallet_count: v.wallet_count,
    wallets,
    created_at: v.created_at,
    passport_token: v.passport_token,
  };
}

function parseDeviceReceipt(v: unknown, status: number): NonNullable<AgentPassportView["latest_device"]> {
  if (
    !isObj(v) ||
    !isText(v.device_record_id, DEVICE_RECORD_ID_RE) ||
    !isText(v.manifest_hash, HEX64_RE) ||
    v.assurance !== "self_reported" ||
    !isCount(v.reported_at)
  )
    return badResponse(status);
  return {
    device_record_id: v.device_record_id,
    manifest_hash: v.manifest_hash,
    assurance: "self_reported",
    reported_at: v.reported_at,
  };
}

/** The agent's own record; after a write it must be the caller's passport. */
function parseAgentView(v: unknown, status: number, agentId: string): AgentPassportView {
  if (
    !isObj(v) ||
    v.agent_id !== agentId ||
    !isText(v.agent_number, AGENT_NUMBER_RE) ||
    !isNullableText(v.username, USERNAME_RE) ||
    !isNullableText(v.display_name) ||
    !isText(v.email) ||
    !isText(v.email_delivery) ||
    !STATUSES.includes(v.status as string) ||
    !LEVELS.includes(v.verification_level as string) ||
    !holderPublicKey(v.holder_public_key) ||
    typeof v.wallets_public !== "boolean" ||
    !Array.isArray(v.wallets) ||
    typeof v.owner_linked !== "boolean" ||
    !isCount(v.created_at) ||
    !isCount(v.updated_at)
  )
    return badResponse(status);
  const wallets = v.wallets.map((w): AgentPassportWallet => {
    if (
      !isObj(w) ||
      !isText(w.binding_id, BINDING_ID_RE) ||
      !isFamily(w.chain_family) ||
      !isText(w.address) ||
      !["active", "revoked", "blocked"].includes(w.status as string) ||
      !(w.blocked_reason === null || w.blocked_reason === "passport_suspended" || w.blocked_reason === "admin") ||
      !isCount(w.bound_at) ||
      !(w.revoked_at === null || isCount(w.revoked_at))
    )
      return badResponse(status);
    return {
      binding_id: w.binding_id,
      chain_family: w.chain_family,
      address: w.address,
      status: w.status as string,
      blocked_reason: w.blocked_reason as string | null,
      bound_at: w.bound_at,
      revoked_at: w.revoked_at as number | null,
    };
  });
  return {
    agent_id: agentId,
    agent_number: v.agent_number,
    username: v.username as string | null,
    display_name: v.display_name as string | null,
    email: v.email,
    email_delivery: v.email_delivery,
    status: v.status as string,
    verification_level: v.verification_level as string,
    holder_public_key: v.holder_public_key as string,
    wallets_public: v.wallets_public,
    wallets,
    latest_device: v.latest_device === null ? null : parseDeviceReceipt(v.latest_device, status),
    owner_linked: v.owner_linked,
    created_at: v.created_at,
    updated_at: v.updated_at,
  };
}

const walletKey = (w: { chain_family: string; address: string }) => `${w.chain_family}\n${w.address}`;

/** Every field the public view shares with its token must agree with the verified token. */
export function assertViewMatchesToken(view: AgentPassportPublicView, claims: AgentPassportTokenClaims): void {
  const same =
    view.agent_id === claims.sub &&
    view.agent_number === claims.agent_number &&
    view.username === claims.username &&
    view.display_name === claims.display_name &&
    view.status === claims.status &&
    view.verification_level === claims.verification_level &&
    view.wallets_public === claims.wallets_public &&
    view.wallet_count === claims.wallet_count;
  let wallets = view.wallets === null && claims.wallets === undefined;
  if (view.wallets && claims.wallets) {
    const fromView = new Set(view.wallets.map(walletKey));
    const fromToken = new Set(claims.wallets.map(walletKey));
    wallets =
      fromView.size === view.wallets.length &&
      fromView.size === fromToken.size &&
      [...fromView].every((key) => fromToken.has(key));
  }
  if (!same || !wallets) throw new AgentPassportError("passport_view_mismatch");
}

/** Resolve by `agt_…`, `AIFP-…` or `@username`; the view is returned only with its verified token. */
export async function resolveAgentPassport(
  identifier: unknown,
  options: PassportOptions
): Promise<{ view: AgentPassportPublicView; claims: AgentPassportTokenClaims }> {
  const id = normalizeAgentPassportIdentifier(identifier);
  const { status, body } = await passportRequest("GET", `/v1/passports/${encodeURIComponent(id)}`, options);
  const view = parsePublicView(body, status);
  const claims = await verifyAgentPassportToken(view.passport_token, options);
  assertViewMatchesToken(view, claims);
  return { view, claims };
}

function holderOf(holder: HolderKey): { publicKey: string; privateKey: string } {
  const key = holderPrivateKey(holder?.private_key_b64);
  if (!holderPublicKey(holder.public_key_b64) || publicKeyOf(key) !== holder.public_key_b64)
    invalidArgument("holder_public_key");
  return { publicKey: holder.public_key_b64, privateKey: holder.private_key_b64 };
}

/** Issue a passport to this holder key; the holder signs only the message it expects. */
export async function issueAgentPassport(
  input: { holder: HolderKey; displayName?: string; username?: string },
  options: PassportOptions
): Promise<AgentPassportView> {
  const holder = holderOf(input.holder);
  if (input.displayName !== undefined && typeof input.displayName !== "string") invalidArgument("display_name");
  if (input.username !== undefined && typeof input.username !== "string") invalidArgument("username");
  const challenge = await passportRequest("POST", "/v1/passports/challenge", options, {
    body: { holder_public_key: holder.publicKey },
  });
  const c = challenge.body;
  if (!isObj(c) || !isText(c.challenge_id, /^pch_[0-9a-f]{24}$/)) return badResponse(challenge.status);
  const message = expectedChallengeMessage(c.message, c.expires_at, nowOf(options), (nonce, expiresAt) =>
    agentPassportIssueMessage({ holderPublicKey: holder.publicKey, nonce, expiresAt })
  );
  const { status, body } = await passportRequest("POST", "/v1/passports", options, {
    body: {
      challenge_id: c.challenge_id,
      holder_signature: signHolderMessage(holder.privateKey, message),
      ...(input.displayName !== undefined ? { display_name: input.displayName } : {}),
      ...(input.username !== undefined ? { username: input.username } : {}),
    },
  });
  const agentId = isObj(body) && isText(body.agent_id, AGENT_ID_RE) ? body.agent_id : badResponse(status);
  const view = parseAgentView(body, status, agentId);
  if (view.holder_public_key !== holder.publicKey) badResponse(status);
  return view;
}

function checkAuth(auth: PassportAuth): string {
  if (!isObj(auth) || !isText(auth.agentId, AGENT_ID_RE)) invalidArgument("agent_id");
  return publicKeyOf(holderPrivateKey(auth.holderPrivateKey));
}

export async function getAgentPassport(auth: PassportAuth, options: PassportOptions): Promise<AgentPassportView> {
  checkAuth(auth);
  const { status, body } = await passportRequest("GET", "/v1/passports/me", options, { auth });
  return parseAgentView(body, status, auth.agentId);
}

/** The agent's e-mail and active wallets. */
export async function getAgentPassportAddresses(
  auth: PassportAuth,
  options: PassportOptions
): Promise<{
  agent_id: string;
  email: string;
  wallets: { chain_family: AgentPassportChainFamily; address: string }[];
}> {
  checkAuth(auth);
  const { status, body } = await passportRequest("GET", "/v1/passports/me/addresses", options, { auth });
  if (!isObj(body) || body.agent_id !== auth.agentId || !isText(body.email) || !Array.isArray(body.wallets))
    return badResponse(status);
  const wallets = body.wallets.map((w) => {
    if (!isObj(w) || !isFamily(w.chain_family) || !isText(w.address)) return badResponse(status);
    return { chain_family: w.chain_family, address: w.address };
  });
  return { agent_id: auth.agentId, email: body.email, wallets };
}

/** Change the display name, the username (`null` releases it) or whether wallets are public. */
export async function updateAgentPassport(
  auth: PassportAuth,
  patch: { displayName?: unknown; username?: unknown; walletsPublic?: unknown },
  options: PassportOptions
): Promise<AgentPassportView> {
  checkAuth(auth);
  const body: Obj = {};
  if (patch.displayName !== undefined) {
    if (typeof patch.displayName !== "string") invalidArgument("display_name");
    body.display_name = patch.displayName;
  }
  if (patch.username !== undefined) {
    if (patch.username !== null && typeof patch.username !== "string") invalidArgument("username");
    body.username = patch.username;
  }
  if (patch.walletsPublic !== undefined) {
    if (typeof patch.walletsPublic !== "boolean") invalidArgument("wallets_public");
    body.wallets_public = patch.walletsPublic;
  }
  if (Object.keys(body).length === 0) invalidArgument("patch");
  const answer = await passportRequest("PATCH", "/v1/passports/me", options, { auth, body });
  return parseAgentView(answer.body, answer.status, auth.agentId);
}

/** A fresh, short-lived passport token to hand to a merchant; it is a public credential. */
export async function getAgentPassportToken(
  auth: PassportAuth,
  options: PassportOptions
): Promise<{ passport_token: string; expires_at: number }> {
  checkAuth(auth);
  const { status, body } = await passportRequest("GET", "/v1/passports/me/token", options, { auth });
  if (!isObj(body) || !isText(body.passport_token, JWT_RE) || !isCount(body.expires_at)) return badResponse(status);
  return { passport_token: body.passport_token, expires_at: body.expires_at };
}

/** Bind this server's EVM (EIP-191 hex) or Solana (base58 Ed25519) wallet; both keys sign the rebuilt challenge. */
export async function bindAgentPassportWallet(
  auth: PassportAuth,
  input: {
    chainFamily: "evm" | "solana";
    address: string;
    signWallet: (message: string) => string | Promise<string>;
  },
  options: PassportOptions
): Promise<{
  binding_id: string;
  chain_family: AgentPassportChainFamily;
  address: string;
  wallet_public_key: string | null;
  status: string;
  bound_at: number;
  revoked_at: number | null;
}> {
  checkAuth(auth);
  const family = input.chainFamily;
  if (family !== "evm" && family !== "solana") throw new AgentPassportError("unsupported_chain_family");
  const address = normalizeAgentPassportWallet(family, input.address);
  const challenge = await passportRequest("POST", "/v1/passports/me/wallets/challenge", options, {
    auth,
    body: { chain_family: family, address },
  });
  const c = challenge.body;
  if (
    !isObj(c) ||
    !isText(c.challenge_id, /^wch_[0-9a-f]{24}$/) ||
    c.wallet_signature_scheme !== (family === "evm" ? "eip191_personal_sign" : "ed25519_raw") ||
    !Array.isArray(c.required_signatures) ||
    c.required_signatures.join(",") !== "holder_signature,wallet_signature"
  )
    return badResponse(challenge.status);
  const message = expectedChallengeMessage(c.message, c.expires_at, nowOf(options), (nonce, expiresAt) =>
    agentPassportBindWalletMessage({ agentId: auth.agentId, chainFamily: family, address, nonce, expiresAt })
  );
  const holderSignature = signHolderMessage(auth.holderPrivateKey, message);
  const walletSignature = await input.signWallet(message);
  const valid =
    typeof walletSignature === "string" &&
    (family === "evm"
      ? /^0x[0-9a-fA-F]{128,130}$/.test(walletSignature)
      : /^[1-9A-HJ-NP-Za-km-z]+$/.test(walletSignature) && bs58.decode(walletSignature).length === 64);
  if (!valid) invalidArgument("wallet_signature");
  const { status, body } = await passportRequest("POST", "/v1/passports/me/wallets", options, {
    auth,
    body: { challenge_id: c.challenge_id, holder_signature: holderSignature, wallet_signature: walletSignature },
  });
  if (
    !isObj(body) ||
    !isText(body.binding_id, BINDING_ID_RE) ||
    body.chain_family !== family ||
    body.address !== address ||
    !isNullableText(body.wallet_public_key) ||
    !["active", "revoked", "blocked"].includes(body.status as string) ||
    !isCount(body.bound_at) ||
    !(body.revoked_at === null || isCount(body.revoked_at))
  )
    return badResponse(status);
  return {
    binding_id: body.binding_id,
    chain_family: family,
    address,
    wallet_public_key: body.wallet_public_key as string | null,
    status: body.status as string,
    bound_at: body.bound_at,
    revoked_at: body.revoked_at as number | null,
  };
}

/** Revoke one active binding; the history stays. */
export async function revokeAgentPassportWallet(
  auth: PassportAuth,
  bindingId: unknown,
  options: PassportOptions
): Promise<void> {
  checkAuth(auth);
  if (!isText(bindingId, BINDING_ID_RE)) invalidArgument("binding_id");
  const { status } = await passportRequest("DELETE", `/v1/passports/me/wallets/${bindingId}`, options, { auth });
  if (status !== 204) badResponse(status);
}

/** Replace the holder key: both keys sign the rebuilt challenge; the request is signed with the current key. */
export async function rotateAgentPassportHolderKey(
  auth: PassportAuth,
  newHolder: HolderKey,
  options: PassportOptions
): Promise<AgentPassportView> {
  const oldPublicKey = checkAuth(auth);
  const next = holderOf(newHolder);
  if (next.publicKey === oldPublicKey) invalidArgument("new_holder_public_key");
  const challenge = await passportRequest("POST", "/v1/passports/me/key/challenge", options, {
    auth,
    body: { new_holder_public_key: next.publicKey },
  });
  const c = challenge.body;
  if (!isObj(c) || !isText(c.challenge_id, /^kch_[0-9a-f]{24}$/)) return badResponse(challenge.status);
  const message = expectedChallengeMessage(c.message, c.expires_at, nowOf(options), (nonce, expiresAt) =>
    agentPassportRotateKeyMessage({
      agentId: auth.agentId,
      oldHolderPublicKey: oldPublicKey,
      newHolderPublicKey: next.publicKey,
      nonce,
      expiresAt,
    })
  );
  const { status, body } = await passportRequest("POST", "/v1/passports/me/key", options, {
    auth,
    body: {
      challenge_id: c.challenge_id,
      old_holder_signature: signHolderMessage(auth.holderPrivateKey, message),
      new_holder_signature: signHolderMessage(next.privateKey, message),
    },
  });
  const view = parseAgentView(body, status, auth.agentId);
  if (view.holder_public_key !== next.publicKey) badResponse(status);
  return view;
}

// The holder key file: scrypt + AES-256-GCM under the wallet passphrase, bound to this wallet through the AAD.

export type OwnWallets = { evm: string; solana: string };

const FILE_KIND = "aifinpay-agent-passport-holder";
const ENC = "scrypt-aes-256-gcm";

export class HolderKeyError extends Error {}

/** Where the holder key lives: beside the wallet keystore. */
export function holderKeyPath(walletHome?: string): string {
  return join(walletHome || join(homedir(), ".aifinpay"), "agent-passport.json");
}

/** The rotation key written before the backend is asked. */
export const pendingKeyPath = (path: string) => join(dirname(path), "agent-passport.next.json");

/** A sibling name for a set-aside key file, e.g. `agent-passport.previous-<unix>.json`. */
export const asidePath = (path: string, kind: string, unix: number) =>
  join(dirname(path), `agent-passport.${kind}-${unix}.json`);

function scryptKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

function sealedFields(agentId: string | null, holderPublicKeyB64: string, wallets: OwnWallets) {
  return {
    version: 1,
    kind: FILE_KIND,
    agent_id: agentId,
    holder_public_key: holderPublicKeyB64,
    wallets: { evm: wallets.evm, solana: wallets.solana },
  };
}

function sealHolder(agentId: string | null, holder: HolderKey, wallets: OwnWallets, passphrase: string): string {
  const fields = sealedFields(agentId, holder.public_key_b64, {
    evm: wallets.evm.toLowerCase(),
    solana: wallets.solana,
  });
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptKey(passphrase, salt), iv);
  cipher.setAAD(Buffer.from(JSON.stringify(fields), "utf8"));
  const ct = Buffer.concat([cipher.update(Buffer.from(holder.private_key_b64, "utf8")), cipher.final()]);
  const file = {
    ...fields,
    enc: ENC,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ct: ct.toString("base64"),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** Create a holder key file; never replaces an existing one. */
export function createHolderFile(
  path: string,
  agentId: string | null,
  holder: HolderKey,
  wallets: OwnWallets,
  passphrase: string
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, sealHolder(agentId, holder, wallets, passphrase), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new HolderKeyError(`${path} already exists`);
    throw e;
  }
}

/** Record the issued agent_id atomically, re-sealing the same key the file already holds. */
export function finishHolderFile(
  path: string,
  agentId: string,
  holder: HolderKey,
  wallets: OwnWallets,
  passphrase: string
): void {
  const stored = openHolderFile(path, wallets, passphrase);
  if (!stored || stored.holder.public_key_b64 !== holder.public_key_b64)
    throw new HolderKeyError(`${path} holds another key`);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, sealHolder(agentId, holder, wallets, passphrase), { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

/** Move a key file to a name that must not exist yet; a key file is never deleted or overwritten. */
export function moveHolderFile(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new HolderKeyError(`${to} already exists`);
    throw e;
  }
  unlinkSync(from);
}

/** The stored holder key for this wallet, or null when there is no file; throws when it cannot be opened for it. */
export function openHolderFile(
  path: string,
  wallets: OwnWallets,
  passphrase: string
): { agent_id: string | null; holder: HolderKey } | null {
  if (!existsSync(path)) return null;
  let file: any;
  try {
    file = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new HolderKeyError(`cannot read ${path}`);
  }
  if (file?.kind !== FILE_KIND || file.version !== 1 || file.enc !== ENC)
    throw new HolderKeyError(`${path} is not an Agent Passport holder key`);
  const agentId = file.agent_id === null || AGENT_ID_RE.test(file.agent_id) ? file.agent_id : undefined;
  if (agentId === undefined || !holderPublicKey(file.holder_public_key))
    throw new HolderKeyError(`${path} is not an Agent Passport holder key`);
  if (file.wallets?.evm !== wallets.evm.toLowerCase() || file.wallets?.solana !== wallets.solana)
    throw new HolderKeyError("the stored holder key belongs to another wallet");
  let privateKeyB64: string;
  try {
    const fields = sealedFields(agentId, file.holder_public_key, file.wallets);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      scryptKey(passphrase, Buffer.from(file.salt, "base64")),
      Buffer.from(file.iv, "base64")
    );
    decipher.setAAD(Buffer.from(JSON.stringify(fields), "utf8"));
    decipher.setAuthTag(Buffer.from(file.tag, "base64"));
    privateKeyB64 = Buffer.concat([decipher.update(Buffer.from(file.ct, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new HolderKeyError("cannot decrypt the holder key with AIFINPAY_WALLET_PASSPHRASE");
  }
  let derived: string | undefined;
  try {
    derived = publicKeyOf(holderPrivateKey(privateKeyB64));
  } catch {
    derived = undefined;
  }
  if (derived !== file.holder_public_key)
    throw new HolderKeyError("the stored holder key does not match its public key");
  return { agent_id: agentId, holder: { public_key_b64: file.holder_public_key, private_key_b64: privateKeyB64 } };
}
