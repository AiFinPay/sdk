/** Aptos v1.4: BCS transaction encoding and quote digests. */
import { sha3_256 } from "@noble/hashes/sha3.js";
import { AptosV14Quote, canonicalUint, concat, hexBytes, need, sha256, uintLe } from "./types.js";

// Aptos BCS

function uleb128(value: number): Buffer {
  const out: number[] = [];
  let n = value;
  do {
    const byte = n & 0x7f;
    n >>>= 7;
    out.push(n ? byte | 0x80 : byte);
  } while (n);
  return Buffer.from(out);
}
function bcsBytes(bytes: Uint8Array): Buffer {
  return concat(uleb128(bytes.length), bytes);
}
function bcsString(value: string): Buffer {
  return bcsBytes(Buffer.from(value, "utf8"));
}

export interface AptosRawTransactionFields {
  sender: string;
  sequenceNumber: bigint;
  contract: string;
  quote: Pick<
    AptosV14Quote,
    "merchant" | "gross_amount" | "ip_creator" | "valid_until" | "order_id_hash" | "nonce" | "route_id"
  >;
  signature: string;
  maxGasAmount: bigint;
  gasUnitPrice: bigint;
  expirationTimestampSecs: bigint;
  chainId: number;
}

export function aptosPayload(contract: string, q: AptosRawTransactionFields["quote"], signature: string): Buffer {
  const args = [
    hexBytes(q.merchant, 32),
    uintLe(BigInt(q.gross_amount), 8),
    hexBytes(q.ip_creator, 32),
    uintLe(BigInt(q.valid_until), 8),
    bcsBytes(hexBytes(q.order_id_hash, 32)),
    uintLe(BigInt(q.nonce), 8),
    bcsBytes(hexBytes(q.route_id, 32)),
    bcsBytes(hexBytes(signature, 65)),
  ];
  return concat(
    uleb128(2),
    hexBytes(contract, 32),
    bcsString("splitter"),
    bcsString("settle_native"),
    uleb128(0),
    uleb128(args.length),
    ...args.map(bcsBytes)
  );
}
export function encodeAptosRawTransaction(t: AptosRawTransactionFields): Buffer {
  need(Number.isInteger(t.chainId) && t.chainId > 0 && t.chainId < 256, "invalid Aptos chain id");
  return concat(
    hexBytes(t.sender, 32),
    uintLe(t.sequenceNumber, 8),
    aptosPayload(t.contract, t.quote, t.signature),
    uintLe(t.maxGasAmount, 8),
    uintLe(t.gasUnitPrice, 8),
    uintLe(t.expirationTimestampSecs, 8),
    Buffer.from([t.chainId])
  );
}
export function aptosSigningMessage(raw: Uint8Array): Buffer {
  return concat(sha3_256(Buffer.from("APTOS::RawTransaction")), raw);
}
export function encodeAptosSignedTransaction(raw: Uint8Array, publicKey: Uint8Array, signature: Uint8Array): Buffer {
  need(publicKey.length === 32 && signature.length === 64, "invalid Ed25519 authenticator");
  return concat(raw, uleb128(0), bcsBytes(publicKey), bcsBytes(signature));
}
export function aptosTransactionHash(signed: Uint8Array): string {
  const hash = sha3_256(concat(sha3_256(Buffer.from("APTOS::Transaction")), Buffer.from([0]), signed));
  return `0x${Buffer.from(hash).toString("hex")}`;
}
export function aptosAddressFromPublicKey(publicKey: Uint8Array): string {
  return `0x${Buffer.from(sha3_256(concat(publicKey, Buffer.from([0])))).toString("hex")}`;
}

// Quote digests, as the contracts compute them

function encodeAptosQuoteBytes(q: AptosV14Quote): Buffer {
  return concat(
    hexBytes(q.payer, 32),
    hexBytes(q.merchant, 32),
    hexBytes(q.token, 32),
    uintLe(canonicalUint(q.gross_amount, 8), 8),
    hexBytes(q.ip_creator, 32),
    uintLe(canonicalUint(q.valid_until, 8), 8),
    hexBytes(q.order_id_hash, 32),
    uintLe(canonicalUint(q.nonce, 8), 8),
    hexBytes(q.route_id, 32)
  );
}
export function aptosV14Digest(contract: string, q: AptosV14Quote): Buffer {
  return sha256(Buffer.from("AiFinPay-Aptos-v1.4"), hexBytes(contract, 32), encodeAptosQuoteBytes(q));
}
