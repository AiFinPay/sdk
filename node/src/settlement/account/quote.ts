/** Aptos and NEAR v1.4 quote and deployment pin validation. */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import type { SdkEnvironment } from "../../deployments/evm.js";
import {
  getAptosDeployment,
  getNearDeployment,
  resolveAptosDeployment,
  resolveNearDeployment,
} from "../../deployments/account.js";
import type { AptosV14Deployment } from "../../generated/aptosV14Deployments.generated.js";
import type { NearV14Deployment } from "../../generated/nearV14Deployments.generated.js";
import { protocolFeeUnits, quotedFeeBps } from "../../config/feeBps.js";
import { aptosV14Digest } from "./aptos.js";
import { nearV14Digest } from "./near.js";
import {
  APTOS_ACCOUNT,
  APTOS_ROUTE,
  APTOS_ZERO,
  AccountV14Family,
  AccountV14NativeSettlement,
  AccountV14Pin,
  AccountV14QuoteFields,
  AccountV14SettlementCall,
  AptosV14Quote,
  MAX_QUOTE_LIFETIME_S,
  NEAR_ACCOUNT,
  NEAR_GAS,
  NEAR_ROUTE,
  NearV14Quote,
  SECP256K1_HALF_N,
  byteArray,
  canonicalUint,
  exactKeys,
  hexBytes,
  need,
  sameJson,
  sha256,
} from "./types.js";

function recoverQuoteSigner(digest: Uint8Array, signature: Uint8Array): string {
  need(
    signature.length === 65 && (signature[64] === 27 || signature[64] === 28),
    "invalid quote signature recovery id"
  );
  const s = BigInt(`0x${Buffer.from(signature.subarray(32, 64)).toString("hex")}`);
  need(s <= SECP256K1_HALF_N, "non-canonical quote signature");
  const recovered = secp256k1.Signature.fromBytes(signature.subarray(0, 64), "compact")
    .addRecoveryBit(signature[64]! - 27)
    .recoverPublicKey(digest)
    .toBytes(false);
  return Buffer.from(recovered).toString("hex");
}

// Deployment selection

function pinOf(family: AccountV14Family, d: AptosV14Deployment | NearV14Deployment): AccountV14Pin {
  if (family === "aptos") {
    const a = d as AptosV14Deployment;
    const hash = a.modules.find((m) => m.name === "splitter")?.bytecodeHash;
    need(hash, "registry has no splitter module hash");
    return {
      family,
      network: a.network,
      networkMode: a.testnet ? "test" : "live",
      contract: a.packageAddress,
      chainId: a.chainId,
      codeHash: hash,
      asset: "APT",
      decimals: 8,
    };
  }
  const n = d as NearV14Deployment;
  return {
    family,
    network: n.network,
    networkMode: n.testnet ? "test" : "live",
    contract: n.contractAccountId,
    chainId: n.network,
    codeHash: n.wasmCodeHash,
    asset: "NEAR",
    decimals: 24,
    ...(n.treasuryAccountId ? { treasury: n.treasuryAccountId } : {}),
  };
}
export function accountV14Family(value: unknown): AccountV14Family | undefined {
  return value === "aptos" || value === "near" ? value : undefined;
}
/** Owner selection for a new payment; refuses a disabled registry record. */
export function authorizedAccountV14Pin(
  family: AccountV14Family,
  environment: SdkEnvironment,
  network: string
): AccountV14Pin {
  need(accountV14Family(family), "unknown account chain family");
  const options = { environment, network, version: "v1.4" as const };
  return pinOf(family, family === "aptos" ? resolveAptosDeployment(options) : resolveNearDeployment(options));
}
/** Registry identity for recovering an existing payment, even if later disabled. */
export function accountV14InventoryPin(
  family: AccountV14Family,
  environment: SdkEnvironment,
  network: string
): AccountV14Pin {
  need(accountV14Family(family), "unknown account chain family");
  const options = { environment, network, version: "v1.4" as const };
  return pinOf(family, family === "aptos" ? getAptosDeployment(options) : getNearDeployment(options));
}
export function validAccountV14Payer(family: AccountV14Family, payer: unknown): boolean {
  if (typeof payer !== "string") return false;
  if (family === "aptos") return APTOS_ACCOUNT.test(payer) && payer !== APTOS_ZERO;
  return payer.length >= 2 && payer.length <= 64 && NEAR_ACCOUNT.test(payer);
}

const CALL_KEYS = [
  "chain",
  "network",
  "network_mode",
  "contract",
  "chain_id",
  "runtime_code_hash",
  "splitter_version",
  "asset",
  "token_decimals",
  "args",
  "signer_public_key",
  "treasury_owner",
  "order_id",
  "bound_to_payer",
];
const APTOS_QUOTE_KEYS = [
  "payer",
  "merchant",
  "token",
  "gross_amount",
  "ip_creator",
  "valid_until",
  "order_id_hash",
  "nonce",
  "route_id",
];
const NEAR_QUOTE_KEYS = [
  "payer",
  "merchant",
  "token",
  "gross_amount",
  "ip_creator",
  "valid_until_ms",
  "order_id_hash",
  "nonce",
  "route_id",
  "payment_id",
];

export function normalizedMerchant(family: AccountV14Family, value: unknown): string {
  need(typeof value === "string", "merchant has no payout destination on this chain");
  if (family === "near") return value;
  need(/^0x[0-9a-fA-F]{1,64}$/.test(value), "invalid Aptos merchant");
  return `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
}

/**
 * Binds the server's call to the pinned deployment, the quote and the wallet.
 * Throws before anything is signed; `historical` skips only the clock.
 */
export function validateAccountV14Quote(
  quote: AccountV14QuoteFields,
  pin: AccountV14Pin,
  payer: string,
  historical = false
): AccountV14SettlementCall {
  const call = quote.settlement_call as AccountV14SettlementCall;
  need(call && typeof call === "object", "quote has no settlement call");
  need(validAccountV14Payer(pin.family, payer), "invalid payer account");
  need(call.chain === pin.family, "call chain mismatch");
  need(call.network === pin.network, "call network mismatch");
  need(call.network_mode === pin.networkMode, "call network mode mismatch");
  need(call.contract === pin.contract, "call contract is not the pinned deployment");
  need(call.chain_id === pin.chainId, "call chain id mismatch");
  need(call.runtime_code_hash === pin.codeHash, "call code hash is not the pinned deployment");
  need(call.splitter_version === "1.4", "call is not splitter v1.4");
  need(call.asset === pin.asset, "call asset mismatch");
  need(call.token_decimals === pin.decimals, "call decimals mismatch");
  need(call.bound_to_payer === true, "call is not bound to the payer");
  need(call.order_id === quote.quote_id, "call order id does not bind the quote id");
  need(typeof quote.quote_id === "string" && quote.quote_id.length > 0, "quote id missing");
  need(exactKeys(call.args, ["quote", "signature"]), "unexpected call arguments");

  need(quote.accepted_chains?.length === 1 && quote.accepted_chains[0] === pin.family, "quote chain mismatch");
  need(quote.accepted_assets?.length === 1 && quote.accepted_assets[0] === pin.asset, "quote asset mismatch");
  need((quote.network_mode ?? "live") === pin.networkMode, "quote network mode mismatch");
  need(quote.payer === payer, "quote names a different payer");
  need(quote.token_settlement === undefined, "account quotes settle in the native asset only");
  need(quote.payment_authorization?.scheme === "wallet-signature-v1", "unsupported receipt authorization");
  need(
    quote.payment_authorization?.signature_encoding === (pin.family === "aptos" ? "hex-ed25519" : "base58-ed25519"),
    "unexpected receipt signature encoding"
  );
  need(quote.payment_authorization?.public_key_required === true, "receipt authorization must bind the public key");

  const n = quote.native_settlement as AccountV14NativeSettlement | undefined;
  need(n && typeof n === "object", "quote has no native settlement");
  need(n.asset === pin.asset, "native settlement asset mismatch");
  need(n.decimals === pin.decimals, "native settlement decimals mismatch");
  need(n.settlement_semantics === "gross-inclusive", "native settlement is not gross-inclusive");

  const q = call.args.quote;
  need(q && typeof q === "object", "call has no quote");
  const gross = canonicalUint(q.gross_amount, pin.family === "aptos" ? 8 : 16);
  const feeBps = quotedFeeBps(quote);
  need(feeBps !== undefined, "quote states no usable protocol fee");
  const treasury = protocolFeeUnits(gross, feeBps!);
  need(gross > 0n && treasury > 0n, "gross is too small for the protocol fee");
  need(q.gross_amount === n.total_units, "signed gross differs from the native total");
  need(n.merchant_units === (gross - treasury).toString(), "merchant leg does not match the quoted fee");
  need(n.treasury_units === treasury.toString(), "treasury leg does not match the quoted fee");
  need(n.creator_units === "0", "creator leg is not zero");

  need(q.payer === payer, "signed payer is not this wallet");
  const merchant = normalizedMerchant(pin.family, quote.pay_to?.[pin.family]);
  need(q.merchant === merchant, "signed merchant differs from the quoted payout destination");
  need(validAccountV14Payer(pin.family, q.merchant), "invalid signed merchant");
  need(q.merchant !== payer, "merchant equals payer");
  need(q.merchant !== pin.contract, "merchant equals the contract");
  need(call.treasury_owner !== payer, "treasury equals payer");
  need(call.treasury_owner !== q.merchant, "treasury equals merchant");
  need(call.treasury_owner !== pin.contract, "treasury equals the contract");

  const expiresAt = Math.floor(Date.parse(quote.expires_at) / 1000);
  need(Number.isSafeInteger(expiresAt), "invalid quote expiry");
  let validUntil: number;
  let digest: Buffer;
  let signature: Buffer;
  const orderHash = sha256(Buffer.from(quote.quote_id, "utf8"));

  if (call.chain === "aptos") {
    const a = q as AptosV14Quote;
    need(exactKeys(call, [...CALL_KEYS, "function", "payload"]), "unexpected Aptos call fields");
    need(exactKeys(a, APTOS_QUOTE_KEYS), "unexpected Aptos quote fields");
    need(a.token === APTOS_ZERO, "Aptos token is not the native marker");
    need(a.ip_creator === APTOS_ZERO, "Aptos creator is not zero");
    need(a.route_id === APTOS_ROUTE, "Aptos route is not merchant-aifp1");
    need(hexBytes(a.order_id_hash, 32).equals(orderHash), "Aptos order hash does not bind the quote id");
    canonicalUint(a.nonce, 8);
    validUntil = Number(canonicalUint(a.valid_until, 8));
    signature = hexBytes(call.args.signature, 65);
    need(call.function === "settle_native", "Aptos function mismatch");
    need(
      sameJson(call.payload, {
        type: "entry_function_payload",
        function: `${pin.contract}::splitter::settle_native`,
        type_arguments: [],
        arguments: [
          a.merchant,
          a.gross_amount,
          a.ip_creator,
          a.valid_until,
          a.order_id_hash,
          a.nonce,
          a.route_id,
          call.args.signature,
        ],
      }),
      "Aptos payload disagrees with the signed quote"
    );
    digest = aptosV14Digest(pin.contract, a);
  } else {
    const b = q as NearV14Quote;
    need(exactKeys(call, [...CALL_KEYS, "method_name", "deposit", "gas"]), "unexpected NEAR call fields");
    need(exactKeys(b, NEAR_QUOTE_KEYS), "unexpected NEAR quote fields");
    need(b.token === "NEAR", "NEAR token is not the native marker");
    need(b.ip_creator === null, "NEAR creator is not absent");
    need(b.route_id === NEAR_ROUTE, "NEAR route is not merchant-aifp1");
    need(b.payment_id === quote.quote_id, "NEAR payment id does not bind the quote id");
    need(/^[A-Za-z0-9_.:-]{1,128}$/.test(b.payment_id), "invalid NEAR payment id");
    need(byteArray(b.order_id_hash, 32).equals(orderHash), "NEAR order hash does not bind the quote id");
    need(Number.isSafeInteger(b.nonce) && b.nonce >= 0, "invalid NEAR nonce");
    need(Number.isSafeInteger(b.valid_until_ms) && b.valid_until_ms % 1000 === 0, "invalid NEAR expiry");
    validUntil = b.valid_until_ms / 1000;
    signature = byteArray(call.args.signature, 65);
    need(call.method_name === "pay", "NEAR method mismatch");
    need(call.deposit === b.gross_amount, "NEAR deposit differs from gross");
    need(call.gas === NEAR_GAS, "NEAR gas is not the reviewed amount");
    digest = nearV14Digest(pin.contract, b);
  }
  need(validUntil === expiresAt, "signed expiry differs from the quote expiry");
  const now = Math.floor(Date.now() / 1000);
  if (!historical) {
    need(validUntil > now, "quote expired");
    need(validUntil <= now + MAX_QUOTE_LIFETIME_S, "quote exceeds the maximum lifetime");
  }
  need(
    recoverQuoteSigner(digest, signature) === String(call.signer_public_key).replace(/^0x/, ""),
    "quote signature does not recover the stated signer"
  );
  return call;
}
