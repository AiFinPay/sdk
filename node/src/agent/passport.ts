import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import bs58 from "bs58";
import { DEFAULT_API_BASE } from "../aifp1/options.js";
import { SDK_USER_AGENT, SDK_VERSION } from "../config/version.js";
import { settlementHttp } from "../lib/settlementHttp.js";

export type AgentPassportChainFamily = "evm" | "solana" | "near" | "aptos" | "casper";
export type AgentPassportStatus = "active" | "suspended" | "revoked";
export type AgentPassportVerificationLevel = "self_verified" | "organization_verified" | "enhanced_verified";

/** What anyone may read about a passport, with a fresh issuer-signed token. */
export interface AgentPassportPublicView {
  agent_id: string;
  agent_number: string;
  username: string | null;
  display_name: string | null;
  status: AgentPassportStatus;
  verification_level: AgentPassportVerificationLevel;
  wallets_public: boolean;
  wallet_count: number;
  wallets: { chain_family: AgentPassportChainFamily; address: string; bound_at: number }[] | null;
  created_at: number;
  passport_token: string;
}

/** One wallet binding in the agent's own record, history included. */
export interface AgentPassportWallet {
  binding_id: string;
  chain_family: AgentPassportChainFamily;
  address: string;
  status: "active" | "revoked" | "blocked";
  blocked_reason: "passport_suspended" | "admin" | null;
  bound_at: number;
  revoked_at: number | null;
}

/** The binding a successful wallet bind answers with. */
export interface AgentPassportBinding {
  binding_id: string;
  chain_family: AgentPassportChainFamily;
  address: string;
  wallet_public_key: string | null;
  status: "active" | "revoked" | "blocked";
  bound_at: number;
  revoked_at: number | null;
}

/** The agent's own passport record. */
export interface AgentPassportView {
  agent_id: string;
  agent_number: string;
  username: string | null;
  display_name: string | null;
  email: string;
  email_delivery: string;
  status: AgentPassportStatus;
  verification_level: AgentPassportVerificationLevel;
  holder_public_key: string;
  wallets_public: boolean;
  wallets: AgentPassportWallet[];
  latest_device: Omit<AgentPassportDeviceRecord, "manifest"> | null;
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
  status: AgentPassportStatus;
  verification_level: AgentPassportVerificationLevel;
  holder_public_key: string;
  version: number;
  wallets_public: boolean;
  wallet_count: number;
  wallets?: { chain_family: AgentPassportChainFamily; address: string }[];
}

/** Signs agent requests: the passport id and the holder's base64 PKCS#8 DER Ed25519 private key. */
export interface AgentPassportAuth {
  agentId: string;
  holderPrivateKey: string;
}

/** Ed25519 holder key: base64 SPKI DER public key, base64 PKCS#8 DER private key. */
export interface AgentPassportHolderKeypair {
  public_key_b64: string;
  private_key_b64: string;
}

export interface AgentPassportEvent {
  event_id: string;
  event_type: string;
  severity: "info" | "warning" | "critical";
  actor: "agent" | "system" | "admin";
  chain_family: string | null;
  address: string | null;
  detail: string | null;
  reason: string | null;
  created_at: number;
}

export interface AgentPassportDeviceManifest {
  schema: "aifp.device.v1";
  device: {
    platform?: string;
    arch?: string;
    cpu_model?: string;
    gpu_models?: string[];
    components?: { kind: "board" | "cpu" | "gpu" | "tpm_ek" | "disk" | "nic" | "other"; id_hash: string }[];
    tee?: null;
  };
  runtime?: {
    os?: string;
    os_version?: string;
    container_image_digest?: string | null;
    sdk_name?: string;
    sdk_version?: string;
    framework?: string;
  };
  model?: { provider?: string; name?: string; version?: string | null; weights_hash?: string | null };
  software?: { name: string; version?: string; sha256?: string | null }[];
}

export interface AgentPassportDeviceRecord {
  device_record_id: string;
  manifest_hash: string;
  manifest: AgentPassportDeviceManifest;
  assurance: "self_reported";
  reported_at: number;
}

export interface AgentPassportRequestOptions {
  /** The AiFinPay API origin; also the token issuer whose JWKS is trusted. */
  baseUrl?: string;
  fetch?: typeof fetch;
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
const FAMILIES: readonly AgentPassportChainFamily[] = ["evm", "solana", "near", "aptos", "casper"];
const STATUSES: readonly string[] = ["active", "suspended", "revoked"];
const LEVELS: readonly string[] = ["self_verified", "organization_verified", "enhanced_verified"];
const AGENT_ID_RE = /^agt_[0-9a-f]{32}$/;
const AGENT_NUMBER_IN_RE = /^AIFP-([0-9]{1,18})$/i;
const AGENT_NUMBER_RE = /^AIFP-[0-9]{9,18}$/;
const USERNAME_RE = /^[a-z][a-z0-9_-]{1,30}[a-z0-9]$/;
const BINDING_ID_RE = /^wbd_[0-9a-f]{24}$/;
const DEVICE_RECORD_ID_RE = /^dev_[0-9a-f]{24}$/;
const EVENT_ID_RE = /^pev_[0-9a-f]{24}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CURSOR_RE = /^[A-Za-z0-9_-]{1,128}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;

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
const isFamily = (v: unknown): v is AgentPassportChainFamily =>
  typeof v === "string" && (FAMILIES as readonly string[]).includes(v);
const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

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
export function normalizeAgentPassportIdentifier(identifier: string): string {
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
export function normalizeAgentPassportWallet(chainFamily: string, address: string): string {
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

/** Generate the holder key locally; the private key never leaves this process through the SDK. */
export function generateAgentPassportHolderKeypair(): AgentPassportHolderKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    public_key_b64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    private_key_b64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

/** Canonical base64 of the 64-byte Ed25519 signature over the UTF-8 message. */
export function signAgentPassportHolderMessage(privateKeyB64: string, message: string): string {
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
    sha256Hex(typeof body === "string" ? Buffer.from(body, "utf8") : body),
  ].join("\n");
  const sig = signAgentPassportHolderMessage(input.holderPrivateKey, baseString);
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
function expectedChallengeMessage(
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

const baseOf = (options: AgentPassportRequestOptions) => (options.baseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
const nowOf = (options: AgentPassportRequestOptions) => (options.now ? options.now() : Math.floor(Date.now() / 1000));

/** One request through the payment HTTP boundary; the body is serialized once and those bytes are signed and sent. */
async function passportRequest(
  method: string,
  path: string,
  options: AgentPassportRequestOptions,
  extra: { auth?: AgentPassportAuth; body?: unknown } = {}
): Promise<{ status: number; body: unknown }> {
  const url = `${baseOf(options)}${path}`;
  const bytes = extra.body === undefined ? undefined : Buffer.from(JSON.stringify(extra.body), "utf8");
  const headers: Record<string, string> = { accept: "application/json", "User-Agent": SDK_USER_AGENT };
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
    ({ response, text } = await settlementHttp(options.fetch ?? fetch, url, { method, headers, body: bytes }));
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

async function loadJwks(options: AgentPassportRequestOptions): Promise<unknown[]> {
  if (options.jwks) return Array.isArray(options.jwks.keys) ? options.jwks.keys : [];
  let response: Response;
  let text: string;
  try {
    ({ response, text } = await settlementHttp(options.fetch ?? fetch, `${baseOf(options)}/.well-known/jwks.json`, {
      headers: { "User-Agent": SDK_USER_AGENT },
    }));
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
  token: string,
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportTokenClaims> {
  const refuse = (reason: string): never => {
    throw new AgentPassportError("passport_token_invalid", 0, reason);
  };
  if (typeof token !== "string" || token.length > 16384 || !JWT_RE.test(token)) refuse("malformed");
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
    status: v.status as AgentPassportStatus,
    verification_level: v.verification_level as AgentPassportVerificationLevel,
    wallets_public: v.wallets_public,
    wallet_count: v.wallet_count,
    wallets,
    created_at: v.created_at,
    passport_token: v.passport_token,
  };
}

function parseDeviceReceipt(v: unknown, status: number): Omit<AgentPassportDeviceRecord, "manifest"> {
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
      status: w.status as AgentPassportWallet["status"],
      blocked_reason: w.blocked_reason as AgentPassportWallet["blocked_reason"],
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
    status: v.status as AgentPassportStatus,
    verification_level: v.verification_level as AgentPassportVerificationLevel,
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
function assertViewMatchesToken(view: AgentPassportPublicView, claims: AgentPassportTokenClaims): void {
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

/** Resolve by `agt_…`, `AIFP-…` or `@username`; the view is returned only with its verified token unless `verify: false`. */
export async function resolveAgentPassport(
  identifier: string,
  options: AgentPassportRequestOptions & { verify?: boolean } = {}
): Promise<{ view: AgentPassportPublicView; claims: AgentPassportTokenClaims | null; verified: boolean }> {
  const id = normalizeAgentPassportIdentifier(identifier);
  const { status, body } = await passportRequest("GET", `/v1/passports/${encodeURIComponent(id)}`, options);
  const view = parsePublicView(body, status);
  if (options.verify === false) return { view, claims: null, verified: false };
  const claims = await verifyAgentPassportToken(view.passport_token, options);
  assertViewMatchesToken(view, claims);
  return { view, claims, verified: true };
}

/** The passport behind a public, active wallet binding. */
export async function findAgentPassportByWallet(
  chainFamily: AgentPassportChainFamily,
  address: string,
  options: AgentPassportRequestOptions = {}
): Promise<{ agent_id: string; agent_number: string; status: AgentPassportStatus }> {
  const normalized = normalizeAgentPassportWallet(chainFamily, address);
  const { status, body } = await passportRequest(
    "GET",
    `/v1/passports/by-wallet/${chainFamily}/${encodeURIComponent(normalized)}`,
    options
  );
  if (
    !isObj(body) ||
    !isText(body.agent_id, AGENT_ID_RE) ||
    !isText(body.agent_number, AGENT_NUMBER_RE) ||
    !STATUSES.includes(body.status as string)
  )
    return badResponse(status);
  return { agent_id: body.agent_id, agent_number: body.agent_number, status: body.status as AgentPassportStatus };
}

function holderOf(holder: AgentPassportHolderKeypair): { publicKey: string; privateKey: string } {
  const key = holderPrivateKey(holder?.private_key_b64);
  if (!holderPublicKey(holder.public_key_b64) || publicKeyOf(key) !== holder.public_key_b64)
    invalidArgument("holder_public_key");
  return { publicKey: holder.public_key_b64, privateKey: holder.private_key_b64 };
}

/** Issue a passport to a holder key generated by the caller; the holder signs only the message it expects. */
export async function issueAgentPassport(
  input: { holder: AgentPassportHolderKeypair; displayName?: string; username?: string },
  options: AgentPassportRequestOptions = {}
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
      holder_signature: signAgentPassportHolderMessage(holder.privateKey, message),
      ...(input.displayName !== undefined ? { display_name: input.displayName } : {}),
      ...(input.username !== undefined ? { username: input.username } : {}),
    },
  });
  const agentId = isObj(body) && isText(body.agent_id, AGENT_ID_RE) ? body.agent_id : badResponse(status);
  const view = parseAgentView(body, status, agentId);
  if (view.holder_public_key !== holder.publicKey) badResponse(status);
  return view;
}

function checkAuth(auth: AgentPassportAuth): string {
  if (!isObj(auth) || !isText(auth.agentId, AGENT_ID_RE)) invalidArgument("agent_id");
  return publicKeyOf(holderPrivateKey(auth.holderPrivateKey));
}

export async function getAgentPassport(
  auth: AgentPassportAuth,
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportView> {
  checkAuth(auth);
  const { status, body } = await passportRequest("GET", "/v1/passports/me", options, { auth });
  return parseAgentView(body, status, auth.agentId);
}

/** The agent's e-mail and active wallets. */
export async function getAgentPassportAddresses(
  auth: AgentPassportAuth,
  options: AgentPassportRequestOptions = {}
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
  auth: AgentPassportAuth,
  patch: { displayName?: string; username?: string | null; walletsPublic?: boolean },
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportView> {
  checkAuth(auth);
  const body: Obj = {};
  if (patch?.displayName !== undefined) {
    if (typeof patch.displayName !== "string") invalidArgument("display_name");
    body.display_name = patch.displayName;
  }
  if (patch?.username !== undefined) {
    if (patch.username !== null && typeof patch.username !== "string") invalidArgument("username");
    body.username = patch.username;
  }
  if (patch?.walletsPublic !== undefined) {
    if (typeof patch.walletsPublic !== "boolean") invalidArgument("wallets_public");
    body.wallets_public = patch.walletsPublic;
  }
  if (Object.keys(body).length === 0) invalidArgument("patch");
  const answer = await passportRequest("PATCH", "/v1/passports/me", options, { auth, body });
  return parseAgentView(answer.body, answer.status, auth.agentId);
}

/** A fresh, short-lived passport token to hand to a merchant; it is a public credential. */
export async function getAgentPassportToken(
  auth: AgentPassportAuth,
  options: AgentPassportRequestOptions = {}
): Promise<{ passport_token: string; expires_at: number }> {
  checkAuth(auth);
  const { status, body } = await passportRequest("GET", "/v1/passports/me/token", options, { auth });
  if (!isObj(body) || !isText(body.passport_token, JWT_RE) || !isCount(body.expires_at)) return badResponse(status);
  return { passport_token: body.passport_token, expires_at: body.expires_at };
}

function pageQuery(page: { limit?: number; cursor?: string }): string {
  const query = new URLSearchParams();
  if (page?.limit !== undefined) {
    if (!Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 100) invalidArgument("limit");
    query.set("limit", String(page.limit));
  }
  if (page?.cursor !== undefined) {
    if (!isText(page.cursor, CURSOR_RE)) invalidArgument("cursor");
    query.set("cursor", page.cursor);
  }
  return query.size ? `?${query}` : "";
}

/** The agent's own events, newest first; follow `next_cursor`. */
export async function listAgentPassportEvents(
  auth: AgentPassportAuth,
  page: { limit?: number; cursor?: string } = {},
  options: AgentPassportRequestOptions = {}
): Promise<{ events: AgentPassportEvent[]; next_cursor: string | null }> {
  checkAuth(auth);
  const { status, body } = await passportRequest("GET", `/v1/passports/me/events${pageQuery(page)}`, options, {
    auth,
  });
  if (!isObj(body) || !Array.isArray(body.events) || !isNullableText(body.next_cursor, CURSOR_RE))
    return badResponse(status);
  const events = body.events.map((e): AgentPassportEvent => {
    if (
      !isObj(e) ||
      !isText(e.event_id, EVENT_ID_RE) ||
      !isText(e.event_type) ||
      !["info", "warning", "critical"].includes(e.severity as string) ||
      !["agent", "system", "admin"].includes(e.actor as string) ||
      !isNullableText(e.chain_family) ||
      !isNullableText(e.address) ||
      !isNullableText(e.detail) ||
      !isNullableText(e.reason) ||
      !isCount(e.created_at)
    )
      return badResponse(status);
    return {
      event_id: e.event_id,
      event_type: e.event_type,
      severity: e.severity as AgentPassportEvent["severity"],
      actor: e.actor as AgentPassportEvent["actor"],
      chain_family: e.chain_family as string | null,
      address: e.address as string | null,
      detail: e.detail as string | null,
      reason: e.reason as string | null,
      created_at: e.created_at,
    };
  });
  return { events, next_cursor: body.next_cursor as string | null };
}

const DEFAULT_ENCODING: Record<Exclude<AgentPassportChainFamily, "evm">, "base58" | "hex"> = {
  solana: "base58",
  near: "base58",
  aptos: "hex",
  casper: "hex",
};

/** The wallet signature in the encoding the backend reads for this family, else refused before sending. */
function checkWalletSignature(family: AgentPassportChainFamily, signature: unknown, encoding: string): string {
  if (typeof signature !== "string" || signature.length > 300) return invalidArgument("wallet_signature");
  if (family === "evm")
    return /^0x[0-9a-fA-F]{128,130}$/.test(signature) ? signature : invalidArgument("wallet_signature");
  let length = 0;
  if (encoding === "hex") {
    const hex = signature.replace(/^0x/, "");
    length = /^(?:[0-9a-fA-F]{2})+$/.test(hex) ? hex.length / 2 : 0;
  } else if (encoding === "base58") {
    try {
      length = BASE58_RE.test(signature) ? bs58.decode(signature).length : 0;
    } catch {
      length = 0;
    }
  } else length = strictBase64(signature)?.length ?? 0;
  return length === 64 ? signature : invalidArgument("wallet_signature");
}

/** Bind a wallet: holder and wallet sign the rebuilt challenge; `signWallet` answers EIP-191 hex (evm), base58 (solana, near) or hex (aptos, casper). */
export async function bindAgentPassportWallet(
  auth: AgentPassportAuth,
  input: {
    chainFamily: AgentPassportChainFamily;
    address: string;
    signWallet: (message: string) => string | Promise<string>;
    walletPublicKey?: string;
    walletSignatureEncoding?: "base64" | "base58" | "hex";
  },
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportBinding> {
  checkAuth(auth);
  const family = input?.chainFamily;
  const address = normalizeAgentPassportWallet(family, input?.address);
  if (typeof input.signWallet !== "function") invalidArgument("sign_wallet");
  const encoding = input.walletSignatureEncoding;
  if (encoding !== undefined && (family === "evm" || !["base64", "base58", "hex"].includes(encoding)))
    invalidArgument("wallet_signature_encoding");
  if (family === "near" && !isText(input.walletPublicKey, /^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/))
    invalidArgument("wallet_public_key");
  if (family === "aptos" && !isText(input.walletPublicKey, /^(?:0x)?[0-9a-fA-F]{64}$/))
    invalidArgument("wallet_public_key");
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
  const holderSignature = signAgentPassportHolderMessage(auth.holderPrivateKey, message);
  const walletSignature = checkWalletSignature(
    family,
    await input.signWallet(message),
    encoding ?? (family === "evm" ? "hex" : DEFAULT_ENCODING[family])
  );
  const { status, body } = await passportRequest("POST", "/v1/passports/me/wallets", options, {
    auth,
    body: {
      challenge_id: c.challenge_id,
      holder_signature: holderSignature,
      wallet_signature: walletSignature,
      ...(input.walletPublicKey !== undefined ? { wallet_public_key: input.walletPublicKey } : {}),
      ...(encoding !== undefined ? { wallet_signature_encoding: encoding } : {}),
    },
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
    status: body.status as AgentPassportBinding["status"],
    bound_at: body.bound_at,
    revoked_at: body.revoked_at as number | null,
  };
}

/** Revoke one active binding; the history stays. */
export async function revokeAgentPassportWallet(
  auth: AgentPassportAuth,
  bindingId: string,
  options: AgentPassportRequestOptions = {}
): Promise<void> {
  checkAuth(auth);
  if (!isText(bindingId, BINDING_ID_RE)) invalidArgument("binding_id");
  const { status } = await passportRequest("DELETE", `/v1/passports/me/wallets/${bindingId}`, options, { auth });
  if (status !== 204) badResponse(status);
}

/** Replace the holder key: both keys sign the rebuilt challenge; the request is signed with the current key. */
export async function rotateAgentPassportHolderKey(
  auth: AgentPassportAuth,
  newHolder: AgentPassportHolderKeypair,
  options: AgentPassportRequestOptions = {}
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
      old_holder_signature: signAgentPassportHolderMessage(auth.holderPrivateKey, message),
      new_holder_signature: signAgentPassportHolderMessage(next.privateKey, message),
    },
  });
  const view = parseAgentView(body, status, auth.agentId);
  if (view.holder_public_key !== next.publicKey) badResponse(status);
  return view;
}

/** The component hash the backend stores; the raw identifier never leaves the agent. */
export function agentPassportDeviceIdHash(rawId: string): string {
  if (typeof rawId !== "string" || !rawId) invalidArgument("raw_id");
  return sha256Hex(`aifp-device-v1:${rawId}`);
}

const MAC_RE = /(?:^|[^0-9a-f])[0-9a-f]{2}([:-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}(?![0-9a-f])/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const PRINTABLE_RE = /^[\x20-\x7e]{1,120}$/;
const COMPONENT_KINDS = ["board", "cpu", "gpu", "tpm_ek", "disk", "nic", "other"];

/** Refuse what the backend refuses: unknown fields, raw MAC or UUID values, unhashed ids, `tee`. */
export function validateAgentPassportDeviceManifest(manifest: unknown): AgentPassportDeviceManifest {
  const invalid = (): never => {
    throw new AgentPassportError("invalid_manifest");
  };
  const rawIdentifier = (): never => {
    throw new AgentPassportError("raw_identifier_refused");
  };
  const known = (value: unknown, fields: string[]): Obj => {
    if (!isObj(value) || Object.keys(value).some((key) => !fields.includes(key))) return invalid();
    return value;
  };
  const text = (value: unknown, nullable = false) => {
    if (value === undefined || (value === null && nullable)) return;
    if (typeof value !== "string") return invalid();
    if (MAC_RE.test(value) || UUID_RE.test(value)) rawIdentifier();
    if (!PRINTABLE_RE.test(value)) invalid();
  };
  const hex64 = (value: unknown) => {
    if (value !== undefined && value !== null && !isText(value, HEX64_RE)) invalid();
  };
  const list = (value: unknown, max: number): unknown[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > max) return invalid();
    return value;
  };
  const m = known(manifest, ["schema", "device", "runtime", "model", "software"]);
  if (m.schema !== "aifp.device.v1") invalid();
  const device = known(m.device, ["platform", "arch", "cpu_model", "gpu_models", "components", "tee"]);
  text(device.platform);
  text(device.arch);
  text(device.cpu_model);
  for (const gpu of list(device.gpu_models, 16)) text(gpu);
  if (device.tee !== undefined && device.tee !== null) throw new AgentPassportError("tee_not_supported");
  const seen = new Set<string>();
  for (const raw of list(device.components, 64)) {
    const component = known(raw, ["kind", "id_hash"]);
    if (!COMPONENT_KINDS.includes(component.kind as string)) invalid();
    if (!isText(component.id_hash, HEX64_RE)) rawIdentifier();
    if (seen.has(component.id_hash as string)) invalid();
    seen.add(component.id_hash as string);
  }
  if (m.runtime !== undefined) {
    const runtime = known(m.runtime, [
      "os",
      "os_version",
      "container_image_digest",
      "sdk_name",
      "sdk_version",
      "framework",
    ]);
    for (const key of ["os", "os_version", "sdk_name", "sdk_version", "framework"]) text(runtime[key]);
    const digest = runtime.container_image_digest;
    if (digest !== undefined && digest !== null && !isText(digest, /^sha256:[0-9a-f]{64}$/)) invalid();
  }
  if (m.model !== undefined) {
    const model = known(m.model, ["provider", "name", "version", "weights_hash"]);
    text(model.provider);
    text(model.name);
    text(model.version, true);
    hex64(model.weights_hash);
  }
  for (const raw of list(m.software, 128)) {
    const entry = known(raw, ["name", "version", "sha256"]);
    if (entry.name === undefined) invalid();
    text(entry.name);
    text(entry.version);
    hex64(entry.sha256);
  }
  if (Buffer.byteLength(JSON.stringify({ manifest })) > 16 * 1024) throw new AgentPassportError("manifest_too_large");
  return manifest as AgentPassportDeviceManifest;
}

/** A manifest of non-identifying facts only: platform, architecture, SDK name and version. */
export function minimalAgentPassportDeviceManifest(): AgentPassportDeviceManifest {
  return {
    schema: "aifp.device.v1",
    device: { platform: process.platform, arch: process.arch },
    runtime: { sdk_name: "@aifinpay/agent", sdk_version: SDK_VERSION },
  };
}

/** Report a self-reported device manifest under the request signature; the same manifest again returns its record. */
export async function reportAgentPassportDevice(
  auth: AgentPassportAuth,
  manifest: AgentPassportDeviceManifest,
  options: AgentPassportRequestOptions = {}
): Promise<Omit<AgentPassportDeviceRecord, "manifest">> {
  checkAuth(auth);
  validateAgentPassportDeviceManifest(manifest);
  const { status, body } = await passportRequest("POST", "/v1/passports/me/devices", options, {
    auth,
    body: { manifest },
  });
  return parseDeviceReceipt(body, status);
}

export async function listAgentPassportDevices(
  auth: AgentPassportAuth,
  page: { limit?: number; cursor?: string } = {},
  options: AgentPassportRequestOptions = {}
): Promise<{ devices: AgentPassportDeviceRecord[]; next_cursor: string | null }> {
  checkAuth(auth);
  const { status, body } = await passportRequest("GET", `/v1/passports/me/devices${pageQuery(page)}`, options, {
    auth,
  });
  if (!isObj(body) || !Array.isArray(body.devices) || !isNullableText(body.next_cursor, CURSOR_RE))
    return badResponse(status);
  const devices = body.devices.map((d): AgentPassportDeviceRecord => {
    if (!isObj(d) || !isObj(d.manifest)) return badResponse(status);
    return { ...parseDeviceReceipt(d, status), manifest: d.manifest as unknown as AgentPassportDeviceManifest };
  });
  return { devices, next_cursor: body.next_cursor as string | null };
}
