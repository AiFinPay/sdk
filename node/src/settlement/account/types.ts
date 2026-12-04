/** Aptos and NEAR v1.4 settlement: shared types, limits, errors and byte helpers. */
import { createHash } from "node:crypto";

export type AccountV14Family = "aptos" | "near";
export type AccountV14Network = "mainnet" | "testnet";

export const APTOS_ROUTE = "0xb9dbf587b0df69870df1e60b22fba0317f53eb19d78a573abf94fc384a339a89";
export const NEAR_ROUTE = "ROUTE_MERCHANT_AIFP1";
export const APTOS_ZERO = `0x${"00".repeat(32)}`;
export const NEAR_GAS = "300000000000000";
// Prepaid gas plus the conversion cost of the outer function call.
export const NEAR_FEE_GAS = 305_000_000_000_000n;
export const NEAR_STORAGE_PRICE_PER_BYTE = 10_000_000_000_000_000_000n;
export const MAX_QUOTE_LIFETIME_S = 3600;
export const APTOS_TX_LIFETIME_S = 60;
export const APTOS_MAX_GAS = 2_000_000n;
export const APTOS_MIN_GAS = 2_000n;
export const PLAN_MAX_AGE_MS = 15_000;
export const CONFIRM_POLL_MS = 1_000;
export const NEAR_ACCOUNT = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
export const APTOS_ACCOUNT = /^0x[0-9a-f]{64}$/;
export const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export interface AptosV14Quote {
  payer: string;
  merchant: string;
  token: string;
  gross_amount: string;
  ip_creator: string;
  valid_until: string;
  order_id_hash: string;
  nonce: string;
  route_id: string;
}
export interface NearV14Quote {
  payer: string;
  merchant: string;
  token: "NEAR";
  gross_amount: string;
  ip_creator: null;
  valid_until_ms: number;
  order_id_hash: number[];
  nonce: number;
  route_id: string;
  payment_id: string;
}
interface AccountCallBase {
  network: AccountV14Network;
  network_mode: "live" | "test";
  contract: string;
  runtime_code_hash: string;
  splitter_version: "1.4";
  token_decimals: number;
  signer_public_key: string;
  treasury_owner: string;
  order_id: string;
  bound_to_payer: true;
}
export interface AptosV14SettlementCall extends AccountCallBase {
  chain: "aptos";
  chain_id: number;
  asset: "APT";
  args: { quote: AptosV14Quote; signature: string };
  function: "settle_native";
  payload: {
    type: "entry_function_payload";
    function: string;
    type_arguments: never[];
    arguments: string[];
  };
}
export interface NearV14SettlementCall extends AccountCallBase {
  chain: "near";
  chain_id: AccountV14Network;
  asset: "NEAR";
  args: { quote: NearV14Quote; signature: number[] };
  method_name: "pay";
  deposit: string;
  gas: string;
}
export type AccountV14SettlementCall = AptosV14SettlementCall | NearV14SettlementCall;

export interface AccountV14NativeSettlement {
  asset: "APT" | "NEAR";
  decimals: number;
  total_units: string;
  merchant_units: string;
  treasury_units: string;
  creator_units: string;
  settlement_semantics: "gross-inclusive";
  rate_usd: string;
  rate_fixed_at?: string;
}

/** The fields of a /v1/quote answer this module binds. */
export interface AccountV14QuoteFields {
  quote_id: string;
  payer?: string;
  amount: string;
  expires_at: string;
  network_mode?: string;
  accepted_chains: string[];
  accepted_assets: string[];
  pay_to: Record<string, string>;
  settlement_call?: unknown;
  native_settlement?: unknown;
  token_settlement?: unknown;
  payment_authorization?: {
    scheme: string;
    signature_encoding?: string;
    public_key_required?: boolean;
  };
  fee_bps?: number | null;
  fee_policy?: { treasury_bps?: number } | null;
}

export interface AccountV14Pin {
  family: AccountV14Family;
  network: AccountV14Network;
  networkMode: "live" | "test";
  contract: string;
  chainId: number | AccountV14Network;
  codeHash: string;
  asset: "APT" | "NEAR";
  decimals: 8 | 24;
  treasury?: string;
}

export interface AccountV14Signer {
  family: AccountV14Family;
  /** Canonical chain account, derived from publicKey unless the key was rotated. */
  address: string;
  publicKey: Uint8Array;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface AccountV14Prepared {
  family: AccountV14Family;
  network: AccountV14Network;
  contract: string;
  hash: string;
  signedTransactionBase64: string;
  /** Aptos 0x hex; NEAR ed25519:base58. */
  publicKey: string;
  maxFeeUnits: string;
  orderId: string;
  /** The contract's payer nonce the quote signs. */
  settlementNonce: string;
  /** Aptos sequence number or NEAR access key nonce of the signed transaction. */
  transactionNonce: string;
}

export class AccountV14Error extends Error {
  constructor(
    public readonly code:
      "ACCOUNT_V14_INVALID" | "ACCOUNT_V14_UNAVAILABLE" | "ACCOUNT_V14_PENDING" | "ACCOUNT_V14_TRANSACTION_REVERTED",
    message: string,
    public readonly prepared?: AccountV14Prepared,
    public readonly actualFeeUnits?: bigint
  ) {
    super(message);
    this.name = "AccountV14Error";
  }
}

export function fail(message: string): never {
  throw new AccountV14Error("ACCOUNT_V14_INVALID", message);
}
export function need(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}
export function unavailable(message: string): never {
  throw new AccountV14Error("ACCOUNT_V14_UNAVAILABLE", message);
}

export function sha256(...parts: Uint8Array[]): Buffer {
  const h = createHash("sha256");
  for (const part of parts) h.update(part);
  return h.digest();
}
export function concat(...parts: Uint8Array[]): Buffer {
  return Buffer.concat(parts);
}
export function uintLe(value: bigint, width: number): Buffer {
  need(value >= 0n && value < 1n << BigInt(width * 8), "integer overflow");
  const out = Buffer.alloc(width);
  for (let i = 0; i < width; i++) out[i] = Number((value >> BigInt(i * 8)) & 255n);
  return out;
}
export function canonicalUint(value: unknown, width: number): bigint {
  need(typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value), "amount must be a canonical integer string");
  const n = BigInt(value);
  need(n < 1n << BigInt(width * 8), "integer overflow");
  return n;
}
export function hexBytes(value: unknown, length: number): Buffer {
  need(typeof value === "string" && new RegExp(`^0x[0-9a-f]{${length * 2}}$`).test(value), "invalid canonical bytes");
  return Buffer.from(value.slice(2), "hex");
}
export function byteArray(value: unknown, length: number): Buffer {
  need(
    Array.isArray(value) && value.length === length && value.every((v) => Number.isInteger(v) && v >= 0 && v <= 255),
    "invalid byte array"
  );
  return Buffer.from(value as number[]);
}
export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
export function exactKeys(value: unknown, keys: readonly string[]): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    sameJson(Object.keys(value).sort(), [...keys].sort())
  );
}
