/** NEAR v1.4: Borsh transaction encoding and quote digests. */
import bs58 from "bs58";
import {
  NearV14Quote,
  NearV14SettlementCall,
  byteArray,
  canonicalUint,
  concat,
  need,
  sha256,
  uintLe,
} from "./types.js";

// NEAR borsh

function borshBytes(bytes: Uint8Array): Buffer {
  return concat(uintLe(BigInt(bytes.length), 4), bytes);
}
function borshString(value: string): Buffer {
  return borshBytes(Buffer.from(value, "utf8"));
}

export interface NearTransactionFields {
  signerId: string;
  publicKey: Uint8Array;
  nonce: bigint;
  receiverId: string;
  blockHash: Uint8Array;
  args: Uint8Array;
  gas: bigint;
  deposit: bigint;
}
export function encodeNearTransaction(t: NearTransactionFields): Buffer {
  need(t.publicKey.length === 32 && t.blockHash.length === 32, "invalid NEAR key or block hash");
  return concat(
    borshString(t.signerId),
    Buffer.from([0]),
    t.publicKey,
    uintLe(t.nonce, 8),
    borshString(t.receiverId),
    t.blockHash,
    uintLe(1n, 4),
    Buffer.from([2]),
    borshString("pay"),
    borshBytes(t.args),
    uintLe(t.gas, 8),
    uintLe(t.deposit, 16)
  );
}
export function encodeNearSignedTransaction(transaction: Uint8Array, signature: Uint8Array): Buffer {
  need(signature.length === 64, "invalid NEAR signature");
  return concat(transaction, Buffer.from([0]), signature);
}
export function nearTransactionHash(transaction: Uint8Array): string {
  return bs58.encode(sha256(transaction));
}
export function nearPublicKeyString(publicKey: Uint8Array): string {
  return `ed25519:${bs58.encode(publicKey)}`;
}
export function nearPayArgs(call: NearV14SettlementCall): Buffer {
  const q = call.args.quote;
  return Buffer.from(
    JSON.stringify({
      quote: {
        payer: q.payer,
        merchant: q.merchant,
        token: q.token,
        gross_amount: q.gross_amount,
        ip_creator: q.ip_creator,
        valid_until_ms: q.valid_until_ms,
        order_id_hash: q.order_id_hash,
        nonce: q.nonce,
        route_id: q.route_id,
        payment_id: q.payment_id,
      },
      signature: call.args.signature,
    }),
    "utf8"
  );
}
export function nearV14Digest(contract: string, q: NearV14Quote): Buffer {
  need(q.ip_creator === null, "NEAR creator must be absent");
  return sha256(
    Buffer.from("AiFinPay-NEAR-v1.4"),
    Buffer.from(contract),
    borshString(q.payer),
    borshString(q.merchant),
    borshString(q.token),
    uintLe(canonicalUint(q.gross_amount, 16), 16),
    Buffer.from([0]),
    uintLe(BigInt(q.valid_until_ms), 8),
    byteArray(q.order_id_hash, 32),
    uintLe(BigInt(q.nonce), 8),
    borshString(q.route_id),
    borshString(q.payment_id)
  );
}
