/** Seed-derived identities beyond EVM and Solana (Casper), and byte helpers. */
import nacl from "tweetnacl";
import { blake2b } from "@noble/hashes/blake2.js";
import { createHash } from "node:crypto";
import { AiFinPayError } from "../lib/errors.js";

// ── Internal hex helpers (small, no extra deps) ────────────────────────────

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}

export function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, "0");
  return s;
}

/**
 * Derive a 32-byte EVM private key from a 32-byte seed using a domain-separated
 * SHA-256 hash. Independent of the Solana keypair; same seed reproduces the
 * same EVM key.
 *
 * Domain separator: "aifinpay:evm:v1\0"  prevents accidental key collision with
 * any other system that hashes this seed.
 *
 * TODO(phase-1): swap to a real BIP-44 path (`m/44'/60'/0'/0/0`) once we ship
 * BIP-39 mnemonic support. This helper is stop-gap so the unified API can ship
 * before audit-grade derivation lands.
 */

/**
 * Casper identity for the agent, derived from the same seed as everything else.
 *
 * The SDK produced EVM and Solana addresses and nothing for Casper, while the
 * project publicly counts Casper among its live networks — a contract is
 * deployed there and has settled real payments. Anyone integrating had no way
 * to get an address, and deriving one by hand is the dangerous path: Casper
 * tags the key type and hashes with blake2b, so a plausible-looking guess
 * produces a valid-looking address for a keypair that controls nothing.
 *
 * Derivation is verified against Casper mainnet, not against documentation.
 * Public key 01000e6fce75…eeee resolves on chain to account hash
 * e386a6e2d67ab4c7…807a, and this code reproduces that exactly.
 *
 * Domain-separated like the EVM path rather than reusing the Solana key: the
 * two chains stay independent, so a compromise on one does not carry.
 */
export function domainSeed(domain: string, seed: Uint8Array, index?: number): Uint8Array {
  if (index !== undefined && (!Number.isInteger(index) || index < 0 || index > 0xffffffff)) {
    throw new AiFinPayError("derivationIndex must be an integer from 0 to 4294967295");
  }
  const h = createHash("sha256");
  h.update(domain);
  if (index !== undefined) h.update(String(index));
  h.update(seed);
  return new Uint8Array(h.digest());
}

function casperSeed(seed: Uint8Array, index?: number): Uint8Array {
  return domainSeed("aifinpay:casper:v1\0", seed, index);
}

/** Casper account hash: blake2b256(algorithm-name || 0x00 || public key). */
function casperAccountHash(publicKey: Uint8Array): string {
  const name = new TextEncoder().encode("ed25519");
  const buf = new Uint8Array(name.length + 1 + publicKey.length);
  buf.set(name, 0);
  buf[name.length] = 0;
  buf.set(publicKey, name.length + 1);
  return bytesToHex(blake2b(buf, { dkLen: 32 }));
}

/** The pair Casper tooling expects: tagged public key and account hash. */
export function casperIdentityFromSeed(
  seed: Uint8Array,
  index?: number
): {
  publicKey: string;
  accountHash: string;
} {
  const kp = nacl.sign.keyPair.fromSeed(casperSeed(seed, index));
  return {
    // 01 tags ed25519; 02 would be secp256k1. Casper rejects an untagged key.
    publicKey: "01" + bytesToHex(kp.publicKey),
    accountHash: "account-hash-" + casperAccountHash(kp.publicKey),
  };
}

export function crypto32(seed: Uint8Array, index?: number): Uint8Array {
  return domainSeed("aifinpay:evm:v1\0", seed, index);
}
