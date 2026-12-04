import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import bs58 from "bs58";
import { aifinpayApiUrl } from "../config/apiUrl.js";
import { SDK_USER_AGENT } from "../config/version.js";

/**
 * Networks supported in Agent Passport.
 */
export type AgentPassportNetwork =
  | "polygon"
  | "avalanche"
  | "arbitrum"
  | "bnb"
  | "base"
  | "unichain"
  | "optimism"
  | "botchain"
  | "robinhood"
  | "arc"
  | "xrplevm"
  | "solana"
  | "near"
  | "aptos"
  | "casper";

export type AgentPassportChainFamily = "evm" | "solana" | "near" | "aptos" | "casper";
export type AgentPassportStatus = "active" | "suspended" | "revoked";
export type AgentPassportWalletStatus = "active" | "revoked" | "blocked";

export interface AgentPassportWalletBinding {
  network: AgentPassportNetwork;
  chain_family: AgentPassportChainFamily;
  chain_ref: string | null;
  address: string;
  public_key: string | null;
  is_primary: boolean;
  status: AgentPassportWalletStatus;
  verified_at: number;
}

export interface AgentPassportIssuerProof {
  key_id: string;
  public_key: string;
  signature: string;
}

export interface AgentPassportIdentity {
  schema: "aifp3.passport.vnext.2" | string;
  agent_id: string;
  agent_number: number;
  agent_number_display: string;
  username: string | null;
  display_name: string | null;
  status: AgentPassportStatus;
  verification_level: "self_verified" | "organization_verified" | "enhanced_verified";
  holder_public_key: string;
  issuer: AgentPassportIssuerProof;
  protected_payload_hash: string;
  integrity_state: "ok" | "failed";
  version: number;
  created_at: number;
  updated_at: number;
  /** Unix seconds; the issuer's signature is not accepted after it. */
  valid_until: number;
  wallets: AgentPassportWalletBinding[];
}

export interface AgentPassportHolderKeypair {
  public_key_b64: string;
  private_key_b64: string;
}

export interface AgentPassportWalletChallenge {
  challenge_id: string;
  agent_id: string;
  network: AgentPassportNetwork;
  chain_family: AgentPassportChainFamily;
  chain_ref: string | null;
  address: string;
  nonce: string;
  message: string;
  expires_at: number;
  required_signatures: ["holder_signature", "wallet_signature"] | string[];
}

/** An AiFinPay issuer key: Ed25519 SPKI DER in base64, and for a retired key the last second it may vouch for. */
export interface AgentPassportIssuerKey {
  key_id: string;
  public_key_spki_der_b64: string;
  not_after?: number;
}

export interface AgentPassportVerifyOptions {
  /** Keys to trust instead of AGENT_PASSPORT_ISSUER_KEYS, e.g. a staging issuer. */
  trustedIssuerKeys?: readonly AgentPassportIssuerKey[];
  /** Unix seconds; the system clock when unset. */
  now?: number;
}

export interface AgentPassportRequestOptions extends AgentPassportVerifyOptions {
  fetchImpl?: typeof fetch;
}

export type AgentPassportWalletProof = {
  signature: string;
  encoding?: "base64" | "base58" | "hex";
  public_key?: string;
};

export type AgentPassportVerdict =
  | "ok"
  | "integrity_failed"
  | "schema_unsupported"
  | "issuer_key_not_trusted"
  | "issuer_key_retired"
  | "passport_expired"
  | "validity_too_long"
  | "payload_hash_mismatch"
  | "issuer_signature_invalid";

export class AgentPassportError extends Error {
  constructor(
    message: string,
    public readonly code = "agent_passport_error"
  ) {
    super(message);
    this.name = "AgentPassportError";
  }
}

export const AGENT_PASSPORT_SCHEMA = "aifp3.passport.vnext.2";

/** Production issuer keys this SDK trusts; trustedIssuerKeys replaces them. */
export const AGENT_PASSPORT_ISSUER_KEYS: readonly AgentPassportIssuerKey[] = Object.freeze([
  {
    key_id: "aifp3-ed25519-e465f7c8fdb3a9e7",
    public_key_spki_der_b64: "MCowBQYDK2VwAyEA6TLi1Dem7nZ6uhCrQ+m2mKirBqOkoLFS9kIaizfFHUM=",
  },
]);

const DEFAULT_BASE = "https://aifinpay.io";
const CLOCK_SKEW_S = 300;
const MAX_VALIDITY_S = 86400;
const AGENT_ID_RE = /^aifp_agent_[0-9a-f]{32}$/;
const AGENT_NUMBER_RE = /^AIFP-\d{1,18}$/i;
const USERNAME_RE = /^@[a-z][a-z0-9_]{2,31}$/;
const KEY_ID_RE = /^aifp3-ed25519-[0-9a-f]{16}$/;
const NONCE_RE = /^[0-9a-f]{48}$/;
const CHAIN_REF_RE = /^[a-z0-9]+:[A-Za-z0-9]+$/;
const SPKI_ED25519_PREFIX = "302a300506032b6570032100";

const NETWORK_FAMILY: Readonly<Record<AgentPassportNetwork, AgentPassportChainFamily>> = Object.freeze({
  polygon: "evm",
  avalanche: "evm",
  arbitrum: "evm",
  bnb: "evm",
  base: "evm",
  unichain: "evm",
  optimism: "evm",
  botchain: "evm",
  xrplevm: "evm",
  robinhood: "evm",
  arc: "evm",
  solana: "solana",
  near: "near",
  aptos: "aptos",
  casper: "casper",
});

export function normalizeAgentPassportIdentifier(identifier: string): string {
  const raw = String(identifier || "").trim();
  if (AGENT_ID_RE.test(raw)) return raw;
  if (AGENT_NUMBER_RE.test(raw)) return `AIFP-${raw.split("-")[1]}`;
  const username = raw.startsWith("@") ? raw.toLowerCase() : `@${raw.toLowerCase()}`;
  if (!USERNAME_RE.test(username)) {
    throw new AgentPassportError(
      "identifier must be an immutable aifp_agent_* id, AIFP number, or 3-32 character @username",
      "invalid_agent_identifier"
    );
  }
  return username;
}

/** The network and address exactly as the issuer stores and signs them; throws unsupported_network or invalid_address. */
export function normalizeAgentPassportWallet(
  network: string,
  address: string
): { network: AgentPassportNetwork; address: string } {
  const name = (typeof network === "string" ? network.trim().toLowerCase() : "") as AgentPassportNetwork;
  if (!Object.hasOwn(NETWORK_FAMILY, name))
    throw new AgentPassportError(`unsupported Agent Passport network: ${String(network)}`, "unsupported_network");
  const family = NETWORK_FAMILY[name];
  const raw = typeof address === "string" ? address.trim() : "";
  let normalized: string | null = null;
  if (raw && raw.length <= 128) {
    if (family === "evm") normalized = /^0x[a-fA-F0-9]{40}$/.test(raw) ? raw.toLowerCase() : null;
    else if (family === "solana") normalized = solanaAddress(raw);
    else if (family === "aptos")
      normalized = /^0x(?:[a-fA-F0-9]{64}|[a-fA-F0-9])$/.test(raw)
        ? `0x${raw.slice(2).toLowerCase().padStart(64, "0")}`
        : null;
    else if (family === "near")
      normalized = raw.length >= 2 && raw.length <= 64 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(raw) ? raw : null;
    else normalized = /^(01[0-9a-f]{64}|02[0-9a-f]{66})$/.test(raw.toLowerCase()) ? raw.toLowerCase() : null;
  }
  if (!normalized) throw new AgentPassportError(`invalid ${name} address for Agent Passport`, "invalid_address");
  return { network: name, address: normalized };
}

function solanaAddress(raw: string): string | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) return null;
  try {
    return bs58.decode(raw).length === 32 ? raw : null;
  } catch {
    return null;
  }
}

/** key_id of an issuer key: aifp3-ed25519- and the first 16 hex of sha256 over its SPKI DER. */
export function agentPassportIssuerKeyId(publicKeySpkiDerB64: string): string {
  return `aifp3-ed25519-${createHash("sha256").update(Buffer.from(publicKeySpkiDerB64, "base64")).digest("hex").slice(0, 16)}`;
}

/** The holder_key line of challenge messages: the first 16 hex of sha256 over the holder SPKI DER. */
export function agentPassportHolderFingerprint(holderPublicKeyB64: string): string {
  return createHash("sha256").update(Buffer.from(holderPublicKeyB64, "base64")).digest("hex").slice(0, 16);
}

export function agentPassportIssueMessage(input: {
  holder_public_key: string;
  display_name: string | null;
  issued_at: number;
}): string {
  return [
    "AiFinPay AIFP-3 Passport Issue",
    `holder_public_key=${input.holder_public_key}`,
    `display_name=${input.display_name === null ? "null" : JSON.stringify(input.display_name)}`,
    `issued_at=${input.issued_at}`,
  ].join("\n");
}

export function agentPassportWalletChallengeRequestMessage(input: {
  agent_id: string;
  network: string;
  address: string;
  requested_at: number;
}): string {
  return [
    "AiFinPay AIFP-3 Wallet Challenge Request",
    `agent_id=${input.agent_id}`,
    `network=${input.network}`,
    `address=${input.address}`,
    `requested_at=${input.requested_at}`,
  ].join("\n");
}

export function agentPassportWalletBindingMessage(input: {
  agent_id: string;
  holder_key: string;
  network: string;
  chain_ref: string;
  address: string;
  nonce: string;
  expires_at: number;
}): string {
  return [
    "AiFinPay AIFP-3 Wallet Binding",
    `agent_id=${input.agent_id}`,
    `holder_key=${input.holder_key}`,
    `network=${input.network}`,
    `chain_ref=${input.chain_ref}`,
    `address=${input.address}`,
    `nonce=${input.nonce}`,
    `expires_at=${input.expires_at}`,
  ].join("\n");
}

export type AgentPassportActionPayload =
  | { action: "revoke_wallet"; network: string; chain_ref: string; address: string }
  | { action: "rotate_holder"; new_holder_public_key: string };

function actionLines(payload: AgentPassportActionPayload): string[] {
  if (payload.action === "revoke_wallet")
    return [`network=${payload.network}`, `chain_ref=${payload.chain_ref}`, `address=${payload.address}`];
  return [`new_holder_public_key=${payload.new_holder_public_key}`];
}

export function agentPassportActionRequestMessage(input: {
  agent_id: string;
  payload: AgentPassportActionPayload;
  requested_at: number;
}): string {
  return [
    "AiFinPay AIFP-3 Passport Action Request",
    `agent_id=${input.agent_id}`,
    `action=${input.payload.action}`,
    ...actionLines(input.payload),
    `requested_at=${input.requested_at}`,
  ].join("\n");
}

export function agentPassportActionMessage(input: {
  agent_id: string;
  holder_key: string;
  payload: AgentPassportActionPayload;
  nonce: string;
  expires_at: number;
}): string {
  return [
    "AiFinPay AIFP-3 Passport Action",
    `agent_id=${input.agent_id}`,
    `holder_key=${input.holder_key}`,
    `action=${input.payload.action}`,
    ...actionLines(input.payload),
    `nonce=${input.nonce}`,
    `expires_at=${input.expires_at}`,
  ].join("\n");
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("canonical_non_finite_number");
    if (value === undefined || typeof value === "function") throw new TypeError("canonical_unsupported_type");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalize(record[k])}`)
    .join(",")}}`;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** The issuer-signed fields; every listed wallet, in code-unit order of network, then address. */
function protectedPayload(passport: AgentPassportIdentity): Record<string, unknown> {
  const wallets = passport.wallets
    .map((w) => ({
      network: String(w.network),
      chain_family: String(w.chain_family),
      chain_ref: w.chain_ref == null ? null : String(w.chain_ref),
      address: String(w.address),
      public_key: w.public_key == null ? null : String(w.public_key),
      is_primary: Boolean(w.is_primary),
      status: String(w.status),
      verified_at: w.verified_at == null ? null : Number(w.verified_at),
    }))
    .sort((a, b) => compareCodeUnits(a.network, b.network) || compareCodeUnits(a.address, b.address));
  return {
    schema: passport.schema,
    agent_id: passport.agent_id,
    agent_number: Number(passport.agent_number),
    agent_number_display: passport.agent_number_display,
    username: passport.username ?? null,
    display_name: passport.display_name ?? null,
    status: passport.status,
    verification_level: passport.verification_level,
    holder_public_key: passport.holder_public_key,
    issuer_key_id: passport.issuer.key_id,
    version: Number(passport.version),
    created_at: Number(passport.created_at),
    updated_at: Number(passport.updated_at),
    valid_until: passport.valid_until,
    wallets,
  };
}

function trustedKeys(
  trusted: string | readonly AgentPassportIssuerKey[] | undefined
): readonly AgentPassportIssuerKey[] {
  if (trusted === undefined) return AGENT_PASSPORT_ISSUER_KEYS;
  if (typeof trusted === "string")
    return [{ key_id: agentPassportIssuerKeyId(trusted), public_key_spki_der_b64: trusted }];
  return trusted;
}

function ed25519Spki(b64: string) {
  const der = Buffer.from(b64, "base64");
  if (
    der.length !== 44 ||
    der.subarray(0, 12).toString("hex") !== SPKI_ED25519_PREFIX ||
    der.toString("base64") !== b64
  )
    return null;
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

/** Why a passport is or is not vouched for by a trusted issuer key named by its issuer.key_id, now. */
export function checkAgentPassport(
  passport: AgentPassportIdentity,
  options: AgentPassportVerifyOptions & { trusted?: string | readonly AgentPassportIssuerKey[] } = {}
): AgentPassportVerdict {
  if (passport.integrity_state !== "ok") return "integrity_failed";
  if (passport.schema !== AGENT_PASSPORT_SCHEMA) return "schema_unsupported";
  const keys = trustedKeys(options.trusted ?? options.trustedIssuerKeys);
  const pin = keys.find(
    (k) => k.key_id === passport.issuer.key_id && agentPassportIssuerKeyId(k.public_key_spki_der_b64) === k.key_id
  );
  if (!pin || passport.issuer.public_key !== pin.public_key_spki_der_b64) return "issuer_key_not_trusted";
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const validUntil = passport.valid_until;
  if (!Number.isSafeInteger(validUntil) || now > validUntil + CLOCK_SKEW_S) return "passport_expired";
  if (validUntil - now > MAX_VALIDITY_S) return "validity_too_long";
  if (pin.not_after !== undefined && (now > pin.not_after || validUntil > pin.not_after)) return "issuer_key_retired";
  let canonical: Buffer;
  try {
    canonical = Buffer.from(canonicalize(protectedPayload(passport)), "utf8");
  } catch {
    return "payload_hash_mismatch";
  }
  if (createHash("sha256").update(canonical).digest("hex") !== passport.protected_payload_hash)
    return "payload_hash_mismatch";
  try {
    const key = ed25519Spki(pin.public_key_spki_der_b64);
    const signature = Buffer.from(passport.issuer.signature, "base64");
    if (!key || signature.length !== 64 || signature.toString("base64") !== passport.issuer.signature)
      return "issuer_signature_invalid";
    return verify(null, canonical, key, signature) ? "ok" : "issuer_signature_invalid";
  } catch {
    return "issuer_signature_invalid";
  }
}

/** True when signature, hash and validity check out against a pinned issuer key, never the passport's own. */
export function verifyAgentPassportIssuerSignature(
  passport: AgentPassportIdentity,
  trusted?: string | readonly AgentPassportIssuerKey[],
  options: { now?: number } = {}
): boolean {
  return checkAgentPassport(passport, { ...options, trusted }) === "ok";
}

function requireVerified(passport: AgentPassportIdentity, options: AgentPassportVerifyOptions): AgentPassportIdentity {
  const verdict = checkAgentPassport(passport, options);
  if (verdict !== "ok") throw new AgentPassportError(`Agent Passport not verified: ${verdict}`, verdict);
  return passport;
}

function validateResolvedIdentity(value: unknown): AgentPassportIdentity {
  if (!value || typeof value !== "object") throw new AgentPassportError("invalid Agent Passport response");
  const v = value as Record<string, unknown>;
  if (typeof v.agent_id !== "string" || !AGENT_ID_RE.test(v.agent_id))
    throw new AgentPassportError("invalid agent_id in Agent Passport response");
  if (typeof v.agent_number !== "number" || !Number.isSafeInteger(v.agent_number) || v.agent_number <= 0)
    throw new AgentPassportError("invalid agent_number in Agent Passport response");
  if (typeof v.agent_number_display !== "string" || !AGENT_NUMBER_RE.test(v.agent_number_display))
    throw new AgentPassportError("invalid agent_number_display in Agent Passport response");
  if (v.username !== null && (typeof v.username !== "string" || !USERNAME_RE.test(v.username)))
    throw new AgentPassportError("invalid username in Agent Passport response");
  const issuer = v.issuer as Record<string, unknown> | null;
  if (
    !issuer ||
    typeof issuer !== "object" ||
    typeof issuer.key_id !== "string" ||
    !KEY_ID_RE.test(issuer.key_id) ||
    typeof issuer.public_key !== "string" ||
    typeof issuer.signature !== "string"
  )
    throw new AgentPassportError("Agent Passport response has no issuer proof");
  if (typeof v.valid_until !== "number" || !Number.isSafeInteger(v.valid_until))
    throw new AgentPassportError("Agent Passport response has no valid_until");
  if (!Array.isArray(v.wallets)) throw new AgentPassportError("Agent Passport response has no wallets array");
  const wallets = v.wallets.map((raw) => {
    if (!raw || typeof raw !== "object") throw new AgentPassportError("invalid wallet binding");
    const w = raw as Record<string, unknown>;
    if (typeof w.network !== "string" || typeof w.chain_family !== "string" || typeof w.address !== "string")
      throw new AgentPassportError("invalid wallet binding fields");
    return raw as AgentPassportWalletBinding;
  });
  return { ...(value as AgentPassportIdentity), wallets };
}

/** The resolved passport must be the one asked for: same id, number or alias. */
function requireIdentifier(passport: AgentPassportIdentity, identifier: string): AgentPassportIdentity {
  const matches = identifier.startsWith("aifp_agent_")
    ? passport.agent_id === identifier
    : identifier.startsWith("@")
      ? passport.username === identifier
      : BigInt(identifier.slice(5)) === BigInt(passport.agent_number);
  if (!matches) throw new AgentPassportError("Agent Passport response is for another agent", "agent_mismatch");
  return passport;
}

async function jsonRequest(url: string, init?: RequestInit, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const response = await fetchImpl(url, {
    ...init,
    headers: {
      accept: "application/json",
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers || {}),
      "user-agent": SDK_USER_AGENT,
    },
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AgentPassportError(
      `Agent Passport endpoint returned non-JSON HTTP ${response.status}`,
      "agent_passport_non_json"
    );
  }
  if (!response.ok) {
    const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    throw new AgentPassportError(
      typeof rec.error === "string" ? rec.error : `Agent Passport HTTP ${response.status}`,
      typeof rec.error === "string" ? rec.error : "agent_passport_http_error"
    );
  }
  return body;
}

function post(baseUrl: string, path: string, body: unknown, options: AgentPassportRequestOptions) {
  return jsonRequest(
    aifinpayApiUrl(baseUrl, path),
    { method: "POST", body: JSON.stringify(body) },
    options.fetchImpl
  ) as Promise<Record<string, unknown>>;
}

const passportPath = (agentId: string, rest: string) => `/api/aifp3/passports/${encodeURIComponent(agentId)}${rest}`;
const nowSeconds = (options: AgentPassportVerifyOptions) => options.now ?? Math.floor(Date.now() / 1000);

/** Resolve by immutable agent_id, permanent AIFP number or @username; the answer must verify under a pinned issuer key. */
export async function resolveAgentPassport(
  identifier: string,
  baseUrl = DEFAULT_BASE,
  fetchImpl: typeof fetch = fetch,
  options: AgentPassportVerifyOptions = {}
): Promise<AgentPassportIdentity> {
  const normalized = normalizeAgentPassportIdentifier(identifier);
  const body = (await jsonRequest(
    aifinpayApiUrl(baseUrl, `/api/agent/resolve/${encodeURIComponent(normalized)}`),
    undefined,
    fetchImpl
  )) as Record<string, unknown>;
  return requireIdentifier(requireVerified(validateResolvedIdentity(body.agent), options), normalized);
}

/** Generate the holder key locally. The private key is never sent to AiFinPay. */
export function generateAgentPassportHolderKeypair(): AgentPassportHolderKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    public_key_b64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    private_key_b64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

export function signAgentPassportHolderMessage(privateKeyB64: string, message: string): string {
  const key = createPrivateKey({
    key: Buffer.from(privateKeyB64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return sign(null, Buffer.from(message, "utf8"), key).toString("base64");
}

/** Issue a passport to a holder key that signs the issue message; a username is never self-assigned. */
export async function issueAgentPassport(
  input: { holder: AgentPassportHolderKeypair; display_name?: string | null },
  baseUrl = DEFAULT_BASE,
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportIdentity> {
  const displayName = input.display_name == null ? null : String(input.display_name).normalize("NFC");
  const issuedAt = nowSeconds(options);
  const message = agentPassportIssueMessage({
    holder_public_key: input.holder.public_key_b64,
    display_name: displayName,
    issued_at: issuedAt,
  });
  const body = await post(
    baseUrl,
    "/api/aifp3/passports",
    {
      holder_public_key: input.holder.public_key_b64,
      display_name: displayName,
      issued_at: issuedAt,
      holder_signature: signAgentPassportHolderMessage(input.holder.private_key_b64, message),
    },
    options
  );
  const passport = requireVerified(validateResolvedIdentity(body.passport), options);
  if (passport.holder_public_key !== input.holder.public_key_b64 || passport.display_name !== displayName)
    throw new AgentPassportError("issued Agent Passport does not carry this holder", "agent_mismatch");
  return passport;
}

export async function createAgentPassport(
  input: { display_name?: string | null } = {},
  baseUrl = DEFAULT_BASE,
  options: AgentPassportRequestOptions = {}
): Promise<{ passport: AgentPassportIdentity; holder: AgentPassportHolderKeypair }> {
  const holder = generateAgentPassportHolderKeypair();
  const passport = await issueAgentPassport({ ...input, holder }, baseUrl, options);
  return { passport, holder };
}

/** The passport a holder acts on: verified, and held by this holder key. */
async function heldPassport(
  identifier: string,
  holder: AgentPassportHolderKeypair,
  baseUrl: string,
  options: AgentPassportRequestOptions
): Promise<AgentPassportIdentity> {
  const passport = await resolveAgentPassport(identifier, baseUrl, options.fetchImpl, options);
  if (passport.holder_public_key !== holder.public_key_b64)
    throw new AgentPassportError("this holder key does not hold the Agent Passport", "holder_mismatch");
  return passport;
}

/** Ask for a wallet-binding challenge; the holder never signs a message it did not rebuild itself. */
export async function requestAgentPassportWalletBinding(
  identifier: string,
  input: { holder: AgentPassportHolderKeypair; network: string; address: string; wallet_public_key?: string },
  baseUrl = DEFAULT_BASE,
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportWalletChallenge> {
  const { agent_id } = await heldPassport(identifier, input.holder, baseUrl, options);
  const wallet = normalizeAgentPassportWallet(input.network, input.address);
  const requestedAt = nowSeconds(options);
  const request = agentPassportWalletChallengeRequestMessage({ agent_id, ...wallet, requested_at: requestedAt });
  const body = await post(
    baseUrl,
    passportPath(agent_id, "/wallets/challenge"),
    {
      ...wallet,
      ...(input.wallet_public_key ? { wallet_public_key: input.wallet_public_key } : {}),
      requested_at: requestedAt,
      holder_signature: signAgentPassportHolderMessage(input.holder.private_key_b64, request),
    },
    options
  );
  const challenge = body.challenge as AgentPassportWalletChallenge;
  if (
    !challenge ||
    typeof challenge !== "object" ||
    typeof challenge.challenge_id !== "string" ||
    challenge.agent_id !== agent_id ||
    challenge.network !== wallet.network ||
    challenge.address !== wallet.address ||
    typeof challenge.chain_ref !== "string" ||
    !CHAIN_REF_RE.test(challenge.chain_ref) ||
    typeof challenge.nonce !== "string" ||
    !NONCE_RE.test(challenge.nonce) ||
    !Number.isSafeInteger(challenge.expires_at) ||
    challenge.message !==
      agentPassportWalletBindingMessage({
        agent_id,
        holder_key: agentPassportHolderFingerprint(input.holder.public_key_b64),
        network: wallet.network,
        chain_ref: challenge.chain_ref,
        address: wallet.address,
        nonce: challenge.nonce,
        expires_at: challenge.expires_at,
      })
  )
    throw new AgentPassportError(
      "wallet challenge is not a binding for this passport and wallet",
      "challenge_mismatch"
    );
  return challenge;
}

/** Confirm a binding with the holder's and the wallet's signatures over the challenge message. */
export async function confirmAgentPassportWalletBinding(
  identifier: string,
  input: {
    holder: AgentPassportHolderKeypair;
    challenge: AgentPassportWalletChallenge;
    wallet_signature: string;
    wallet_signature_encoding?: "base64" | "base58" | "hex";
    wallet_public_key?: string;
  },
  baseUrl = DEFAULT_BASE,
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportIdentity> {
  const { challenge } = input;
  const body = await post(
    baseUrl,
    passportPath(normalizeAgentPassportIdentifier(identifier), "/wallets/confirm"),
    {
      challenge_id: challenge.challenge_id,
      holder_signature: signAgentPassportHolderMessage(input.holder.private_key_b64, challenge.message),
      wallet_signature: input.wallet_signature,
      ...(input.wallet_signature_encoding ? { wallet_signature_encoding: input.wallet_signature_encoding } : {}),
      ...(input.wallet_public_key ? { wallet_public_key: input.wallet_public_key } : {}),
    },
    options
  );
  const passport = requireVerified(validateResolvedIdentity(body.passport), options);
  const bound = passport.wallets.some(
    (w) => w.network === challenge.network && w.address === challenge.address && w.status === "active"
  );
  if (passport.agent_id !== challenge.agent_id || !bound)
    throw new AgentPassportError("confirmed Agent Passport does not show the wallet bound", "agent_mismatch");
  return passport;
}

/** Bind a wallet in one call: challenge, the wallet's own signature over it, confirm. */
export async function bindAgentPassportWallet(
  identifier: string,
  input: {
    holder: AgentPassportHolderKeypair;
    network: string;
    address: string;
    wallet_public_key?: string;
    signWallet: (message: string) => Promise<AgentPassportWalletProof> | AgentPassportWalletProof;
  },
  baseUrl = DEFAULT_BASE,
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportIdentity> {
  const challenge = await requestAgentPassportWalletBinding(identifier, input, baseUrl, options);
  const proof = await input.signWallet(challenge.message);
  return confirmAgentPassportWalletBinding(
    identifier,
    {
      holder: input.holder,
      challenge,
      wallet_signature: proof.signature,
      wallet_signature_encoding: proof.encoding,
      wallet_public_key: proof.public_key ?? input.wallet_public_key,
    },
    baseUrl,
    options
  );
}

async function holderAction(
  passport: AgentPassportIdentity,
  holder: AgentPassportHolderKeypair,
  payload: AgentPassportActionPayload,
  baseUrl: string,
  options: AgentPassportRequestOptions,
  newHolder?: AgentPassportHolderKeypair
): Promise<AgentPassportIdentity> {
  const agentId = passport.agent_id;
  const requestedAt = nowSeconds(options);
  const fields =
    payload.action === "revoke_wallet"
      ? { action: payload.action, network: payload.network, address: payload.address }
      : payload;
  const request = agentPassportActionRequestMessage({ agent_id: agentId, payload, requested_at: requestedAt });
  const opened = await post(
    baseUrl,
    passportPath(agentId, "/actions/challenge"),
    {
      ...fields,
      requested_at: requestedAt,
      holder_signature: signAgentPassportHolderMessage(holder.private_key_b64, request),
    },
    options
  );
  const challenge = opened.challenge as Record<string, unknown> | undefined;
  const nonce = challenge?.nonce;
  const expiresAt = challenge?.expires_at;
  if (
    !challenge ||
    typeof challenge.challenge_id !== "string" ||
    challenge.agent_id !== agentId ||
    typeof nonce !== "string" ||
    !NONCE_RE.test(nonce) ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    challenge.message !==
      agentPassportActionMessage({
        agent_id: agentId,
        holder_key: agentPassportHolderFingerprint(holder.public_key_b64),
        payload,
        nonce,
        expires_at: expiresAt,
      })
  )
    throw new AgentPassportError("action challenge is not the action this holder asked for", "challenge_mismatch");
  const message = challenge.message as string;
  const done = await post(
    baseUrl,
    passportPath(agentId, "/actions/confirm"),
    {
      challenge_id: challenge.challenge_id,
      holder_signature: signAgentPassportHolderMessage(holder.private_key_b64, message),
      ...(newHolder
        ? { new_holder_signature: signAgentPassportHolderMessage(newHolder.private_key_b64, message) }
        : {}),
    },
    options
  );
  const result = requireVerified(validateResolvedIdentity(done.passport), options);
  if (result.agent_id !== agentId)
    throw new AgentPassportError("Agent Passport response is for another agent", "agent_mismatch");
  return result;
}

/** Revoke one of the passport's active wallets; the issuer frees it for any passport. */
export async function revokeAgentPassportWallet(
  identifier: string,
  input: { holder: AgentPassportHolderKeypair; network: string; address: string },
  baseUrl = DEFAULT_BASE,
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportIdentity> {
  const passport = await heldPassport(identifier, input.holder, baseUrl, options);
  const wallet = normalizeAgentPassportWallet(input.network, input.address);
  const binding = passport.wallets.find(
    (w) => w.network === wallet.network && w.address === wallet.address && w.status === "active"
  );
  if (!binding || !binding.chain_ref)
    throw new AgentPassportError("no such active wallet on this Agent Passport", "active_wallet_binding_not_found");
  const result = await holderAction(
    passport,
    input.holder,
    { action: "revoke_wallet", network: wallet.network, chain_ref: binding.chain_ref, address: wallet.address },
    baseUrl,
    options
  );
  if (result.wallets.some((w) => w.network === wallet.network && w.address === wallet.address))
    throw new AgentPassportError("Agent Passport still lists the revoked wallet", "agent_mismatch");
  return result;
}

/** Move the passport to a new holder key; both keys sign the action. */
export async function rotateAgentPassportHolder(
  identifier: string,
  input: { holder: AgentPassportHolderKeypair; new_holder: AgentPassportHolderKeypair },
  baseUrl = DEFAULT_BASE,
  options: AgentPassportRequestOptions = {}
): Promise<AgentPassportIdentity> {
  const passport = await heldPassport(identifier, input.holder, baseUrl, options);
  const result = await holderAction(
    passport,
    input.holder,
    { action: "rotate_holder", new_holder_public_key: input.new_holder.public_key_b64 },
    baseUrl,
    options,
    input.new_holder
  );
  if (result.holder_public_key !== input.new_holder.public_key_b64)
    throw new AgentPassportError("Agent Passport did not move to the new holder key", "agent_mismatch");
  return result;
}

export function agentPassportWallet(
  passport: AgentPassportIdentity,
  network: AgentPassportNetwork
): AgentPassportWalletBinding {
  if (passport.status !== "active" || passport.integrity_state !== "ok") {
    throw new AgentPassportError(
      `Agent Passport is ${passport.integrity_state !== "ok" ? "integrity_failed" : passport.status}`,
      "agent_not_active"
    );
  }
  const candidates = passport.wallets.filter((w) => w.network === network && w.status === "active");
  const selected = candidates.find((w) => w.is_primary) ?? candidates[0];
  if (!selected)
    throw new AgentPassportError(`Agent Passport has no verified ${network} wallet`, "wallet_binding_missing");
  return selected;
}
