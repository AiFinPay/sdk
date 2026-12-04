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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import bs58 from "bs58";

// Mirrors @aifinpay/agent's Agent Passport checks; both replay contract-fixtures/aifp3/.

export type IssuerKey = { key_id: string; public_key_spki_der_b64: string; not_after?: number };

export type PassportVerdict =
  | "ok"
  | "integrity_failed"
  | "schema_unsupported"
  | "issuer_key_not_trusted"
  | "issuer_key_retired"
  | "passport_expired"
  | "validity_too_long"
  | "payload_hash_mismatch"
  | "issuer_signature_invalid";

export const PASSPORT_SCHEMA = "aifp3.passport.vnext.2";

/** Production issuer keys this server trusts. */
export const PASSPORT_ISSUER_KEYS: readonly IssuerKey[] = Object.freeze([
  {
    key_id: "aifp3-ed25519-e465f7c8fdb3a9e7",
    public_key_spki_der_b64: "MCowBQYDK2VwAyEA6TLi1Dem7nZ6uhCrQ+m2mKirBqOkoLFS9kIaizfFHUM=",
  },
]);

const CLOCK_SKEW_S = 300;
const MAX_VALIDITY_S = 86400;
const SPKI_ED25519_PREFIX = "302a300506032b6570032100";
export const AGENT_ID_RE = /^aifp_agent_[0-9a-f]{32}$/;
const NONCE_RE = /^[0-9a-f]{48}$/;
const CHAIN_REF_RE = /^[a-z0-9]+:[A-Za-z0-9]+$/;

export const EVM_PASSPORT_NETWORKS = Object.freeze([
  "polygon",
  "avalanche",
  "arbitrum",
  "bnb",
  "base",
  "unichain",
  "optimism",
  "botchain",
  "xrplevm",
  "robinhood",
  "arc",
]);

/** An MCP wallet as the issuer stores it: EVM lowercased, Solana a base58 32-byte key; null when refused. */
export function normalizeOwnWallet(network: string, address: string): { network: string; address: string } | null {
  const name = typeof network === "string" ? network.trim().toLowerCase() : "";
  const raw = typeof address === "string" ? address.trim() : "";
  if (EVM_PASSPORT_NETWORKS.includes(name))
    return /^0x[a-fA-F0-9]{40}$/.test(raw) ? { network: name, address: raw.toLowerCase() } : null;
  if (name !== "solana" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) return null;
  try {
    return bs58.decode(raw).length === 32 ? { network: name, address: raw } : null;
  } catch {
    return null;
  }
}

export function issuerKeyId(publicKeySpkiDerB64: string): string {
  return `aifp3-ed25519-${createHash("sha256").update(Buffer.from(publicKeySpkiDerB64, "base64")).digest("hex").slice(0, 16)}`;
}

export function holderFingerprint(holderPublicKeyB64: string): string {
  return createHash("sha256").update(Buffer.from(holderPublicKeyB64, "base64")).digest("hex").slice(0, 16);
}

export function issueMessage(input: { holder_public_key: string; display_name: string | null; issued_at: number }) {
  return [
    "AiFinPay AIFP-3 Passport Issue",
    `holder_public_key=${input.holder_public_key}`,
    `display_name=${input.display_name === null ? "null" : JSON.stringify(input.display_name)}`,
    `issued_at=${input.issued_at}`,
  ].join("\n");
}

export function walletChallengeRequestMessage(input: {
  agent_id: string;
  network: string;
  address: string;
  requested_at: number;
}) {
  return [
    "AiFinPay AIFP-3 Wallet Challenge Request",
    `agent_id=${input.agent_id}`,
    `network=${input.network}`,
    `address=${input.address}`,
    `requested_at=${input.requested_at}`,
  ].join("\n");
}

export function walletBindingMessage(input: {
  agent_id: string;
  holder_key: string;
  network: string;
  chain_ref: string;
  address: string;
  nonce: string;
  expires_at: number;
}) {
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

/** A binding challenge for exactly this passport, holder and wallet, or null. */
export function checkedBindingChallenge(
  challenge: any,
  expected: { agent_id: string; holder_public_key: string; network: string; address: string }
): { challenge_id: string; message: string } | null {
  if (
    !challenge ||
    typeof challenge !== "object" ||
    typeof challenge.challenge_id !== "string" ||
    challenge.agent_id !== expected.agent_id ||
    challenge.network !== expected.network ||
    challenge.address !== expected.address ||
    typeof challenge.chain_ref !== "string" ||
    !CHAIN_REF_RE.test(challenge.chain_ref) ||
    typeof challenge.nonce !== "string" ||
    !NONCE_RE.test(challenge.nonce) ||
    !Number.isSafeInteger(challenge.expires_at)
  )
    return null;
  const message = walletBindingMessage({
    agent_id: expected.agent_id,
    holder_key: holderFingerprint(expected.holder_public_key),
    network: expected.network,
    chain_ref: challenge.chain_ref,
    address: expected.address,
    nonce: challenge.nonce,
    expires_at: challenge.expires_at,
  });
  return challenge.message === message ? { challenge_id: challenge.challenge_id, message } : null;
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

function protectedPayload(passport: any): Record<string, unknown> {
  const wallets = (passport.wallets as any[])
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

/** Why a served passport is or is not vouched for, now, by a pinned issuer key named by its issuer.key_id. */
export function checkPassport(
  passport: any,
  trusted: readonly IssuerKey[] = PASSPORT_ISSUER_KEYS,
  now = Math.floor(Date.now() / 1000)
): PassportVerdict {
  try {
    if (!passport || typeof passport !== "object" || passport.integrity_state !== "ok") return "integrity_failed";
    if (passport.schema !== PASSPORT_SCHEMA) return "schema_unsupported";
    const issuer = passport.issuer ?? {};
    const pin = trusted.find((k) => k.key_id === issuer.key_id && issuerKeyId(k.public_key_spki_der_b64) === k.key_id);
    if (!pin || issuer.public_key !== pin.public_key_spki_der_b64) return "issuer_key_not_trusted";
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
    const key = ed25519Spki(pin.public_key_spki_der_b64);
    const signature = Buffer.from(String(issuer.signature), "base64");
    if (!key || signature.length !== 64 || signature.toString("base64") !== issuer.signature)
      return "issuer_signature_invalid";
    return verify(null, canonical, key, signature) ? "ok" : "issuer_signature_invalid";
  } catch {
    return "issuer_signature_invalid";
  }
}

/** Whether a verified passport is the one an identifier names. */
export function passportMatches(passport: any, identifier: string): boolean {
  try {
    if (identifier.startsWith("aifp_agent_")) return passport.agent_id === identifier;
    if (/^AIFP-\d{1,18}$/i.test(identifier)) return BigInt(identifier.slice(5)) === BigInt(passport.agent_number);
    const username = identifier.startsWith("@") ? identifier.toLowerCase() : `@${identifier.toLowerCase()}`;
    return passport.username === username;
  } catch {
    return false;
  }
}

export type HolderKey = { public_key_b64: string; private_key_b64: string };
export type OwnWallets = { evm: string; solana: string };

export function generateHolderKey(): HolderKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    public_key_b64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    private_key_b64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

export function signHolder(privateKeyB64: string, message: string): string {
  const key = createPrivateKey({ key: Buffer.from(privateKeyB64, "base64"), format: "der", type: "pkcs8" });
  return sign(null, Buffer.from(message, "utf8"), key).toString("base64");
}

const FILE_KIND = "aifinpay-agent-passport-holder";
const ENC = "scrypt-aes-256-gcm";

/** Where the holder key lives: beside the wallet keystore. */
export function holderKeyPath(walletHome?: string): string {
  return join(walletHome || join(homedir(), ".aifinpay"), "agent-passport.json");
}

function scryptKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

function sealedFields(agentId: string | null, holderPublicKey: string, wallets: OwnWallets) {
  return { version: 1, kind: FILE_KIND, agent_id: agentId, holder_public_key: holderPublicKey, wallets };
}

function sealHolder(agentId: string | null, holder: HolderKey, wallets: OwnWallets, passphrase: string): string {
  const fields = sealedFields(agentId, holder.public_key_b64, {
    evm: wallets.evm.toLowerCase(),
    solana: wallets.solana,
  });
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptKey(passphrase, salt), iv);
  cipher.setAAD(Buffer.from(canonicalize(fields), "utf8"));
  const ct = Buffer.concat([cipher.update(Buffer.from(holder.private_key_b64, "utf8")), cipher.final()]);
  return `${JSON.stringify(
    {
      ...fields,
      enc: ENC,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ct: ct.toString("base64"),
    },
    null,
    2
  )}\n`;
}

export class HolderKeyError extends Error {}

/** Create the holder key file; never replaces an existing one. */
export function createHolderFile(path: string, holder: HolderKey, wallets: OwnWallets, passphrase: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, sealHolder(null, holder, wallets, passphrase), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new HolderKeyError(`${path} already exists`);
    throw e;
  }
}

/** Record the issued agent_id, re-sealing the same key. */
export function finishHolderFile(
  path: string,
  agentId: string,
  holder: HolderKey,
  wallets: OwnWallets,
  passphrase: string
): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, sealHolder(agentId, holder, wallets, passphrase), { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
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
  if (agentId === undefined || typeof file.holder_public_key !== "string" || !ed25519Spki(file.holder_public_key))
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
    decipher.setAAD(Buffer.from(canonicalize(fields), "utf8"));
    decipher.setAuthTag(Buffer.from(file.tag, "base64"));
    privateKeyB64 = Buffer.concat([decipher.update(Buffer.from(file.ct, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new HolderKeyError("cannot decrypt the holder key with AIFINPAY_WALLET_PASSPHRASE");
  }
  const derived = createPublicKey(
    createPrivateKey({ key: Buffer.from(privateKeyB64, "base64"), format: "der", type: "pkcs8" })
  )
    .export({ format: "der", type: "spki" })
    .toString("base64");
  if (derived !== file.holder_public_key)
    throw new HolderKeyError("the stored holder key does not match its public key");
  return { agent_id: agentId, holder: { public_key_b64: file.holder_public_key, private_key_b64: privateKeyB64 } };
}
