/** Aptos and NEAR v1.4: native asset, owner-selected network, server call treated as untrusted. */
import bs58 from "bs58";
import nacl from "tweetnacl";
import { quotedFeeBps } from "../../config/feeBps.js";
import {
  AptosRawTransactionFields,
  aptosAddressFromPublicKey,
  aptosPayload,
  aptosSigningMessage,
  aptosTransactionHash,
  aptosV14Digest,
  encodeAptosRawTransaction,
  encodeAptosSignedTransaction,
} from "./aptos.js";
import {
  encodeNearSignedTransaction,
  encodeNearTransaction,
  nearPayArgs,
  nearPublicKeyString,
  nearTransactionHash,
} from "./near.js";
import { accountV14Family, normalizedMerchant, validateAccountV14Quote } from "./quote.js";
import { AccountV14HttpStatusError, AccountV14Rpc, aptosView, isObject, liveUint, nearView, sleep } from "./rpc.js";
import {
  APTOS_MAX_GAS,
  APTOS_MIN_GAS,
  APTOS_ROUTE,
  APTOS_TX_LIFETIME_S,
  AccountV14Error,
  AccountV14Family,
  AccountV14Pin,
  AccountV14Prepared,
  AccountV14QuoteFields,
  AccountV14Signer,
  AptosV14SettlementCall,
  CONFIRM_POLL_MS,
  NEAR_FEE_GAS,
  NEAR_ROUTE,
  NEAR_STORAGE_PRICE_PER_BYTE,
  NearV14SettlementCall,
  PLAN_MAX_AGE_MS,
  byteArray,
  hexBytes,
  need,
  sha256,
} from "./types.js";

export interface AptosV14Plan {
  family: "aptos";
  pin: AccountV14Pin;
  quoteId: string;
  payer: string;
  publicKey: Uint8Array;
  raw: Buffer;
  settlementNonce: string;
  transactionNonce: string;
  /** Consensus cap: max_gas_amount * gas_unit_price. */
  feeUnits: bigint;
  maxFeeUnits: bigint;
  createdAtMs: number;
}
export interface NearV14Plan {
  family: "near";
  pin: AccountV14Pin;
  quoteId: string;
  payer: string;
  publicKey: Uint8Array;
  transaction: Buffer;
  settlementNonce: string;
  transactionNonce: string;
  /** Pre-flight bound at the current gas price; unused gas is refunded. */
  feeUnits: bigint;
  maxFeeUnits: bigint;
  createdAtMs: number;
}
export type AccountV14Plan = AptosV14Plan | NearV14Plan;

export interface PrepareAccountV14Context {
  rpc: AccountV14Rpc;
  pin: AccountV14Pin;
  payer: string;
  publicKey: Uint8Array;
  maxFeeUnits: bigint;
}

function assertLiveQuoteSigner(liveSigner: Buffer, stated: string): void {
  need(liveSigner.length === 64, "live quote signer has an unexpected length");
  need(`04${liveSigner.toString("hex")}` === stated.replace(/^0x/, ""), "quote signer is not the contract's signer");
}

async function prepareAptos(
  quote: AccountV14QuoteFields,
  call: AptosV14SettlementCall,
  ctx: PrepareAccountV14Context
): Promise<AptosV14Plan> {
  const { rpc, pin, payer, maxFeeUnits, publicKey } = ctx;
  const q = call.args.quote;
  const ledger = (await rpc.get("")) as { chain_id?: unknown; ledger_timestamp?: unknown };
  need(ledger?.chain_id === pin.chainId, "RPC serves a different Aptos network");
  const module = (await rpc.get(`accounts/${pin.contract}/module/splitter`)) as { bytecode?: unknown };
  need(
    typeof module?.bytecode === "string" && /^0x(?:[0-9a-f]{2})+$/.test(module.bytecode),
    "live module has no bytecode"
  );
  need(
    `0x${sha256(Buffer.from(module.bytecode.slice(2), "hex")).toString("hex")}` === pin.codeHash,
    "live module differs from the pinned code hash"
  );
  const account = (await rpc.get(`accounts/${payer}`)) as {
    sequence_number?: unknown;
    authentication_key?: unknown;
  };
  need(account?.authentication_key === aptosAddressFromPublicKey(publicKey), "payer key is not the account's auth key");
  const sequenceNumber = liveUint(account.sequence_number);

  const [paused] = await aptosView(rpc, pin, "is_paused", []);
  need(paused === false, "contract is paused");
  const [liveSigner] = await aptosView(rpc, pin, "get_signer", []);
  assertLiveQuoteSigner(Buffer.from(String(liveSigner).replace(/^0x/, ""), "hex"), call.signer_public_key);
  const route = await aptosView(rpc, pin, "get_route_profile", [APTOS_ROUTE]);
  need(route.length === 5, "Aptos route profile has an unexpected shape");
  need(route[2] === true, "route is disabled");
  need(Number(route[0]) === quotedFeeBps(quote), "live route treasury fee differs from the quoted fee");
  need(Number(route[1]) === 0, "live route creator fee is not zero");
  const [treasury] = await aptosView(rpc, pin, "get_treasury", []);
  const override = String(route[4]);
  const effective = /^0x0+$/.test(override) ? treasury : override;
  need(normalizedMerchant("aptos", effective) === call.treasury_owner, "call treasury differs from the live treasury");
  const [nonce] = await aptosView(rpc, pin, "get_payer_nonce", [payer]);
  need(String(nonce) === q.nonce, "signed nonce is not the live payer nonce");
  const [consumed] = await aptosView(rpc, pin, "is_consumed", [payer, q.nonce]);
  need(consumed === false, "signed nonce was already consumed");
  const [remoteDigest] = await aptosView(rpc, pin, "quote_digest", [
    q.payer,
    q.merchant,
    q.token,
    q.gross_amount,
    q.ip_creator,
    q.valid_until,
    q.order_id_hash,
    q.nonce,
    q.route_id,
  ]);
  need(
    hexBytes(remoteDigest, 32).equals(aptosV14Digest(pin.contract, q)),
    "local quote digest differs from the contract's"
  );

  const estimate = (await rpc.get("estimate_gas_price")) as { gas_estimate?: unknown };
  const gasUnitPrice = liveUint(estimate?.gas_estimate);
  need(gasUnitPrice > 0n, "invalid Aptos gas price");
  const budgetGas = maxFeeUnits / gasUnitPrice < APTOS_MAX_GAS ? maxFeeUnits / gasUnitPrice : APTOS_MAX_GAS;
  need(budgetGas >= APTOS_MIN_GAS, "Aptos fee budget cannot cover the minimum gas");
  const ledgerSeconds = liveUint(ledger.ledger_timestamp) / 1_000_000n;
  const validUntil = BigInt(q.valid_until);
  const candidate = ledgerSeconds + BigInt(APTOS_TX_LIFETIME_S);
  const fields: AptosRawTransactionFields = {
    sender: payer,
    sequenceNumber,
    contract: pin.contract,
    quote: q,
    signature: call.args.signature,
    maxGasAmount: budgetGas,
    gasUnitPrice,
    expirationTimestampSecs: candidate < validUntil ? candidate : validUntil,
    chainId: pin.chainId as number,
  };
  const simulate = async (raw: Buffer) => {
    const results = (await rpc.post(
      "transactions/simulate",
      encodeAptosSignedTransaction(raw, publicKey, Buffer.alloc(64)),
      "application/x.aptos.signed_transaction+bcs"
    )) as { success?: unknown; gas_used?: unknown; vm_status?: unknown }[];
    need(Array.isArray(results) && results.length === 1 && isObject(results[0]), "unexpected Aptos simulation shape");
    need(results[0]!.success === true, `Aptos simulation failed: ${String(results[0]!.vm_status).slice(0, 200)}`);
    return liveUint(results[0]!.gas_used);
  };
  const used = await simulate(encodeAptosRawTransaction(fields));
  need(used > 0n, "Aptos simulation reports no gas");
  const padded = (used * 3n) / 2n < APTOS_MIN_GAS ? APTOS_MIN_GAS : (used * 3n) / 2n;
  fields.maxGasAmount = padded < budgetGas ? padded : budgetGas;
  const raw = encodeAptosRawTransaction(fields);
  await simulate(raw);
  const feeUnits = fields.maxGasAmount * gasUnitPrice;
  need(feeUnits <= maxFeeUnits, "Aptos fee cap exceeded");
  return {
    family: "aptos",
    pin,
    quoteId: quote.quote_id,
    payer,
    publicKey,
    raw,
    settlementNonce: q.nonce,
    transactionNonce: sequenceNumber.toString(),
    feeUnits,
    maxFeeUnits,
    createdAtMs: Date.now(),
  };
}

async function prepareNear(
  quote: AccountV14QuoteFields,
  call: NearV14SettlementCall,
  ctx: PrepareAccountV14Context
): Promise<NearV14Plan> {
  const { rpc, pin, payer, maxFeeUnits, publicKey } = ctx;
  const q = call.args.quote;
  const status = (await rpc.call("status", [])) as { chain_id?: unknown };
  need(status?.chain_id === pin.network, "RPC serves a different NEAR network");
  const contract = (await rpc.call("query", {
    request_type: "view_account",
    finality: "final",
    account_id: pin.contract,
  })) as { code_hash?: unknown };
  need(typeof contract?.code_hash === "string", "live contract has no code hash");
  need(
    Buffer.from(bs58.decode(contract.code_hash)).toString("hex") === pin.codeHash,
    "live contract differs from the pinned code hash"
  );
  const paused = await nearView(rpc, pin, "is_paused", {});
  need(paused === false, "contract is paused");
  const liveSigner = byteArray(await nearView(rpc, pin, "get_signer", {}), 64);
  assertLiveQuoteSigner(liveSigner, call.signer_public_key);
  const route = (await nearView(rpc, pin, "get_route", { route_id: NEAR_ROUTE })) as {
    treasury_bps?: unknown;
    ip_creator_bps?: unknown;
    enabled?: unknown;
    route_treasury?: unknown;
  } | null;
  need(isObject(route), "route is unknown");
  need(route.enabled === true, "route is disabled");
  need(Number(route.treasury_bps) === quotedFeeBps(quote), "live route treasury fee differs from the quoted fee");
  need(Number(route.ip_creator_bps) === 0, "live route creator fee is not zero");
  const treasury = route.route_treasury ?? (await nearView(rpc, pin, "get_treasury", {}));
  need(treasury === call.treasury_owner, "call treasury differs from the live treasury");
  if (pin.treasury) need(treasury === pin.treasury, "live treasury differs from the pinned treasury");
  const nonce = await nearView(rpc, pin, "get_payer_nonce", { payer });
  need(nonce === q.nonce, "signed nonce is not the live payer nonce");
  const paymentStatus = await nearView(rpc, pin, "get_payment_status", { payment_id: q.payment_id });
  need(paymentStatus === null, "payment id was already consumed");

  const publicKeyString = nearPublicKeyString(publicKey);
  const access = (await rpc.call("query", {
    request_type: "view_access_key",
    finality: "final",
    account_id: payer,
    public_key: publicKeyString,
  })) as { nonce?: unknown; permission?: unknown };
  need(access?.permission === "FullAccess", "payer key is not a full access key");
  const txNonce = liveUint(access.nonce) + 1n;

  const gas = (await rpc.call("gas_price", [null])) as { gas_price?: unknown };
  const gasPrice = liveUint(gas?.gas_price, 16);
  need(gasPrice > 0n, "invalid NEAR gas price");
  const feeUnits = NEAR_FEE_GAS * gasPrice;
  need(feeUnits <= maxFeeUnits, "NEAR fee cap exceeded");

  const payerAccount = (await rpc.call("query", {
    request_type: "view_account",
    finality: "final",
    account_id: payer,
  })) as { amount?: unknown; locked?: unknown; storage_usage?: unknown };
  const amount = liveUint(payerAccount?.amount, 16);
  const locked = liveUint(payerAccount?.locked, 16);
  const gross = BigInt(q.gross_amount);
  need(amount >= gross + feeUnits, "payer balance cannot cover the gross and the fee");
  need(
    amount + locked - gross - feeUnits >= liveUint(payerAccount?.storage_usage) * NEAR_STORAGE_PRICE_PER_BYTE,
    "payment would leave the payer below its storage reserve"
  );

  const block = (await rpc.call("block", { finality: "final" })) as { header?: { hash?: unknown } };
  need(typeof block?.header?.hash === "string", "NEAR block has no hash");
  const blockHash = bs58.decode(block.header.hash);
  need(blockHash.length === 32, "NEAR block hash has an unexpected length");

  return {
    family: "near",
    pin,
    quoteId: quote.quote_id,
    payer,
    publicKey,
    settlementNonce: String(q.nonce),
    transactionNonce: txNonce.toString(),
    transaction: encodeNearTransaction({
      signerId: payer,
      publicKey,
      nonce: txNonce,
      receiverId: pin.contract,
      blockHash,
      args: nearPayArgs(call),
      gas: BigInt(call.gas),
      deposit: gross,
    }),
    feeUnits,
    maxFeeUnits,
    createdAtMs: Date.now(),
  };
}

/** Validates, reads live state and builds the exact unsigned transaction. Signs nothing. */
export async function prepareAccountV14Settlement(
  quote: AccountV14QuoteFields,
  ctx: PrepareAccountV14Context
): Promise<AccountV14Plan> {
  need(typeof ctx.maxFeeUnits === "bigint" && ctx.maxFeeUnits > 0n, "explicit fee budget required");
  need(ctx.publicKey?.length === 32, "invalid payer public key");
  if (ctx.pin.family === "near" && /^[0-9a-f]{64}$/.test(ctx.payer))
    need(Buffer.from(ctx.publicKey).toString("hex") === ctx.payer, "payer key is not this implicit account's key");
  const call = validateAccountV14Quote(quote, ctx.pin, ctx.payer);
  return call.chain === "aptos" ? prepareAptos(quote, call, ctx) : prepareNear(quote, call, ctx);
}

function feeFromAptos(tx: { gas_used?: unknown; gas_unit_price?: unknown }): bigint {
  return liveUint(tx.gas_used) * liveUint(tx.gas_unit_price);
}
function feeFromNear(result: {
  transaction_outcome?: { outcome?: { tokens_burnt?: unknown } };
  receipts_outcome?: { outcome?: { tokens_burnt?: unknown } }[];
}): bigint {
  let total = liveUint(result.transaction_outcome?.outcome?.tokens_burnt, 16);
  need(Array.isArray(result.receipts_outcome), "NEAR outcome has no receipts");
  for (const r of result.receipts_outcome) total += liveUint(r?.outcome?.tokens_burnt, 16);
  return total;
}

/** `held`: failed on chain, but a fee-only debit is not proven. */
type AccountOutcome = { state: "pending" | "success" | "held" } | { state: "reverted"; fee: bigint };

async function readAptosOutcome(rpc: AccountV14Rpc, p: AccountV14Prepared, payer: string): Promise<AccountOutcome> {
  let tx: {
    type?: unknown;
    hash?: unknown;
    success?: unknown;
    sender?: unknown;
    sequence_number?: unknown;
    payload?: { function?: unknown };
    gas_used?: unknown;
    gas_unit_price?: unknown;
  };
  try {
    tx = (await rpc.get(`transactions/by_hash/${p.hash}`)) as typeof tx;
  } catch (error) {
    if (error instanceof AccountV14HttpStatusError && error.status === 404) return { state: "pending" };
    throw error;
  }
  if (tx?.type === "pending_transaction") return { state: "pending" };
  need(tx?.type === "user_transaction", "Aptos hash resolves to an unexpected transaction type");
  need(tx.hash === p.hash, "Aptos RPC returned a different transaction");
  // The REST API trims leading zero nibbles from addresses; hashes and vector<u8> stay full length.
  need(
    typeof tx.sender === "string" &&
      /^0x[0-9a-f]{1,64}$/.test(tx.sender) &&
      normalizedMerchant("aptos", tx.sender) === payer,
    "Aptos transaction has a different sender"
  );
  if (tx.success === true) return { state: "success" };
  need(tx.success === false, "Aptos transaction has no outcome");
  // Same node, so this catches inconsistency, not a node that lies coherently.
  if (tx.sequence_number !== p.transactionNonce) return { state: "held" };
  if (tx.payload?.function !== `${p.contract}::splitter::settle_native`) return { state: "held" };
  const account = (await rpc.get(`accounts/${payer}`)) as { sequence_number?: unknown };
  if (liveUint(account?.sequence_number) <= BigInt(p.transactionNonce)) return { state: "held" };
  const [consumed] = await aptosView(rpc, p, "is_consumed", [payer, p.settlementNonce]);
  if (consumed !== false) return { state: "held" };
  return { state: "reverted", fee: feeFromAptos(tx) };
}

interface NearReceiptOutcome {
  id?: unknown;
  outcome?: { tokens_burnt?: unknown; executor_id?: unknown; logs?: unknown; status?: { Failure?: unknown } };
}

/** pay is not atomic: only a failed root call, with nothing else run, leaves the funds with the payer. */
async function nearRevertIsFeeOnly(
  rpc: AccountV14Rpc,
  p: AccountV14Prepared,
  payer: string,
  rootId: unknown,
  receipts: NearReceiptOutcome[] | undefined
): Promise<boolean> {
  if (typeof rootId !== "string" || !Array.isArray(receipts)) return false;
  const root = receipts.find((r) => r?.id === rootId);
  if (root?.outcome?.status?.Failure === undefined || root.outcome.executor_id !== p.contract) return false;
  if (!Array.isArray(root.outcome.logs) || root.outcome.logs.some((log) => String(log).startsWith("AIFP_PAYMENT_")))
    return false;
  // Whatever else ran must be the protocol's refund to the payer.
  if (receipts.some((r) => r !== root && r?.outcome?.executor_id !== payer)) return false;
  if ((await nearView(rpc, p, "get_payment_status", { payment_id: p.orderId })) !== null) return false;
  return String(await nearView(rpc, p, "get_payer_nonce", { payer })) === p.settlementNonce;
}

async function readNearOutcome(rpc: AccountV14Rpc, p: AccountV14Prepared, payer: string): Promise<AccountOutcome> {
  let result: {
    final_execution_status?: unknown;
    status?: { Failure?: unknown };
    transaction?: { hash?: unknown; signer_id?: unknown; receiver_id?: unknown };
    transaction_outcome?: { outcome?: { tokens_burnt?: unknown; status?: { SuccessReceiptId?: unknown } } };
    receipts_outcome?: NearReceiptOutcome[];
  };
  try {
    result = (await rpc.call("EXPERIMENTAL_tx_status", {
      tx_hash: p.hash,
      sender_account_id: payer,
      // Waiting for FINAL on a transaction the node has not seen blocks until the HTTP timeout.
      wait_until: "NONE",
    })) as typeof result;
  } catch (error) {
    if (error instanceof AccountV14Error && error.code === "ACCOUNT_V14_UNAVAILABLE") return { state: "pending" };
    throw error;
  }
  if (result?.final_execution_status !== "FINAL") return { state: "pending" };
  need(result.transaction?.hash === p.hash, "NEAR RPC returned a different transaction");
  need(result.transaction?.signer_id === payer, "NEAR transaction has a different signer");
  need(result.transaction?.receiver_id === p.contract, "NEAR transaction has a different receiver");
  if (result.status?.Failure === undefined) return { state: "success" };
  const rootId = result.transaction_outcome?.outcome?.status?.SuccessReceiptId;
  return (await nearRevertIsFeeOnly(rpc, p, payer, rootId, result.receipts_outcome))
    ? { state: "reverted", fee: feeFromNear(result) }
    : { state: "held" };
}

function readOutcome(rpc: AccountV14Rpc, p: AccountV14Prepared, payer: string) {
  return p.family === "aptos" ? readAptosOutcome(rpc, p, payer) : readNearOutcome(rpc, p, payer);
}

/** Signed bytes and the hash reach onPrepared before the single broadcast. */
export async function executeAccountV14Settlement(
  plan: AccountV14Plan,
  ctx: {
    rpc: AccountV14Rpc;
    signer: AccountV14Signer;
    onPrepared: (p: AccountV14Prepared) => Promise<void>;
    confirmMs?: number;
  }
): Promise<AccountV14Prepared> {
  need(ctx.signer.family === plan.family, "signer family mismatch");
  need(ctx.signer.address === plan.payer, "signer is not the planned payer");
  need(Buffer.from(ctx.signer.publicKey).equals(Buffer.from(plan.publicKey)), "signer key is not the planned key");
  need(Date.now() - plan.createdAtMs <= PLAN_MAX_AGE_MS, "stale preparation");
  need(plan.feeUnits <= plan.maxFeeUnits, "fee cap exceeded");
  const message = plan.family === "aptos" ? aptosSigningMessage(plan.raw) : sha256(plan.transaction);
  const signature = await ctx.signer.sign(message);
  need(signature?.length === 64, "wallet returned an invalid signature");
  need(nacl.sign.detached.verify(message, signature, plan.publicKey), "wallet signature does not verify");
  const signed =
    plan.family === "aptos"
      ? encodeAptosSignedTransaction(plan.raw, plan.publicKey, signature)
      : encodeNearSignedTransaction(plan.transaction, signature);
  const prepared: AccountV14Prepared = {
    family: plan.family,
    network: plan.pin.network,
    contract: plan.pin.contract,
    hash: plan.family === "aptos" ? aptosTransactionHash(signed) : nearTransactionHash(plan.transaction),
    signedTransactionBase64: signed.toString("base64"),
    publicKey:
      plan.family === "aptos"
        ? `0x${Buffer.from(plan.publicKey).toString("hex")}`
        : nearPublicKeyString(plan.publicKey),
    maxFeeUnits: plan.maxFeeUnits.toString(),
    orderId: plan.quoteId,
    settlementNonce: plan.settlementNonce,
    transactionNonce: plan.transactionNonce,
  };
  await ctx.onPrepared(prepared);
  const pending = () =>
    new AccountV14Error("ACCOUNT_V14_PENDING", "Unknown outcome; recover this transaction without resending", prepared);
  try {
    if (plan.family === "aptos") {
      const sent = (await ctx.rpc.post("transactions", signed, "application/x.aptos.signed_transaction+bcs")) as {
        hash?: unknown;
      };
      need(sent?.hash === prepared.hash, "Aptos RPC returned a different hash");
    } else {
      await ctx.rpc.call("send_tx", { signed_tx_base64: prepared.signedTransactionBase64, wait_until: "NONE" });
    }
    const deadline = Date.now() + (ctx.confirmMs ?? 60_000);
    for (;;) {
      let outcome: AccountOutcome = { state: "pending" };
      try {
        outcome = await readOutcome(ctx.rpc, prepared, plan.payer);
      } catch (error) {
        if (error instanceof AccountV14Error) throw error;
      }
      if (outcome.state === "success") return prepared;
      if (outcome.state === "held") throw pending();
      if (outcome.state === "reverted") {
        need(outcome.fee <= plan.maxFeeUnits, "reverted transaction burned more than the fee cap");
        throw new AccountV14Error(
          "ACCOUNT_V14_TRANSACTION_REVERTED",
          "Original transaction reverted; fee retained, do not pay again with this quote",
          prepared,
          outcome.fee
        );
      }
      if (Date.now() >= deadline) throw pending();
      await sleep(CONFIRM_POLL_MS);
    }
  } catch (error) {
    if (error instanceof AccountV14Error && error.code === "ACCOUNT_V14_TRANSACTION_REVERTED") throw error;
    throw pending();
  }
}

/** Read-only reconciliation of the saved transaction; null means no proven revert. */
export async function readAccountV14Revert(
  rpc: AccountV14Rpc,
  p: AccountV14Prepared,
  payer: string,
  maxFeeUnits: bigint
): Promise<bigint | null> {
  const outcome = await readOutcome(rpc, p, payer);
  if (outcome.state !== "reverted") return null;
  need(outcome.fee <= maxFeeUnits, "reverted transaction burned more than the fee cap");
  return outcome.fee;
}

class Cursor {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}
  take(length: number): Buffer {
    need(length >= 0 && this.offset + length <= this.bytes.length, "truncated signed transaction");
    const out = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }
  u64(): bigint {
    return this.take(8).readBigUInt64LE();
  }
  done(): boolean {
    return this.offset === this.bytes.length;
  }
}

/** Offline proof that saved bytes are exactly this quote's payment by this wallet. */
export function assertPreparedAccountV14Recovery(
  quote: AccountV14QuoteFields,
  p: AccountV14Prepared,
  pin: AccountV14Pin,
  payer: string
): void {
  const call = validateAccountV14Quote(quote, pin, payer, true);
  need(p?.family === pin.family, "recovery family mismatch");
  need(p.network === pin.network, "recovery network mismatch");
  need(p.contract === pin.contract, "recovery contract mismatch");
  need(/^[1-9][0-9]*$/.test(p.maxFeeUnits), "recovery has no fee cap");
  need(p.orderId === quote.quote_id, "recovery order differs from the quote");
  need(p.settlementNonce === String(call.args.quote.nonce), "recovery nonce differs from the quote");
  need(typeof p.signedTransactionBase64 === "string", "recovery has no signed bytes");
  const bytes = Buffer.from(p.signedTransactionBase64, "base64");
  need(bytes.length > 0 && bytes.toString("base64") === p.signedTransactionBase64, "invalid signed bytes");

  if (call.chain === "aptos") {
    const key = hexBytes(p.publicKey, 32);
    need(aptosAddressFromPublicKey(key) === payer, "recovery key is not this payer's");
    const cursor = new Cursor(bytes);
    cursor.take(32);
    const sequenceNumber = cursor.u64();
    need(sequenceNumber.toString() === p.transactionNonce, "recovery sequence number differs from the signed bytes");
    const payload = aptosPayload(pin.contract, call.args.quote, call.args.signature);
    need(cursor.take(payload.length).equals(payload), "signed payload differs from the quote");
    const maxGasAmount = cursor.u64();
    const gasUnitPrice = cursor.u64();
    const expirationTimestampSecs = cursor.u64();
    cursor.take(1);
    const raw = encodeAptosRawTransaction({
      sender: payer,
      sequenceNumber,
      contract: pin.contract,
      quote: call.args.quote,
      signature: call.args.signature,
      maxGasAmount,
      gasUnitPrice,
      expirationTimestampSecs,
      chainId: pin.chainId as number,
    });
    need(maxGasAmount * gasUnitPrice <= BigInt(p.maxFeeUnits), "signed fee exceeds the saved cap");
    cursor.take(1);
    cursor.take(1);
    cursor.take(32);
    cursor.take(1);
    const signature = cursor.take(64);
    need(cursor.done(), "trailing bytes in signed transaction");
    need(
      encodeAptosSignedTransaction(raw, key, signature).equals(bytes),
      "signed authenticator differs from this payment"
    );
    need(nacl.sign.detached.verify(aptosSigningMessage(raw), signature, key), "signature does not verify");
    need(aptosTransactionHash(bytes) === p.hash, "saved hash differs from the signed bytes");
    return;
  }

  need(typeof p.publicKey === "string" && p.publicKey.startsWith("ed25519:"), "invalid NEAR recovery key");
  const key = bs58.decode(p.publicKey.slice(8));
  need(key.length === 32, "invalid NEAR recovery key");
  const signerLength = bytes.readUInt32LE(0);
  const receiverOffset = 4 + signerLength + 33 + 8;
  need(bytes.length > receiverOffset + 4, "truncated signed transaction");
  const nonce = bytes.readBigUInt64LE(4 + signerLength + 33);
  need(nonce.toString() === p.transactionNonce, "recovery nonce differs from the signed bytes");
  const receiverLength = bytes.readUInt32LE(receiverOffset);
  const blockOffset = receiverOffset + 4 + receiverLength;
  need(bytes.length >= blockOffset + 32, "truncated signed transaction");
  const transaction = encodeNearTransaction({
    signerId: payer,
    publicKey: key,
    nonce,
    receiverId: pin.contract,
    blockHash: bytes.subarray(blockOffset, blockOffset + 32),
    args: nearPayArgs(call),
    gas: BigInt(call.gas),
    deposit: BigInt(call.args.quote.gross_amount),
  });
  need(bytes.length === transaction.length + 65, "signed transaction has an unexpected length");
  need(bytes.subarray(0, transaction.length).equals(transaction), "signed transaction differs from this payment");
  need(bytes[transaction.length] === 0, "unexpected signature type");
  const signature = bytes.subarray(transaction.length + 1);
  need(nacl.sign.detached.verify(sha256(transaction), signature, key), "signature does not verify");
  need(nearTransactionHash(transaction) === p.hash, "saved hash differs from the signed bytes");
}

/** Whole USD micros of a native amount, rounded up. */
export function accountV14CostUsd(units: bigint, decimals: number, rate: string): number {
  need(
    typeof rate === "string" && /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(rate) && units >= 0n,
    "invalid exact USD rate"
  );
  need(Number(rate) > 0 && Number(rate) < 100_000, "invalid USD rate");
  const [whole, fraction = ""] = rate.split(".");
  const numerator = BigInt(whole! + fraction);
  const denominator = 10n ** BigInt(fraction.length + decimals);
  const micros = (units * numerator * 1_000_000n + denominator - 1n) / denominator;
  need(micros <= BigInt(Number.MAX_SAFE_INTEGER), "unsafe USD accounting");
  return Number(micros) / 1e6;
}

/** Local Ed25519 signer from a domain-separated seed. */
export function accountV14SignerFromSeed(family: AccountV14Family, seed: Uint8Array): AccountV14Signer {
  need(accountV14Family(family) && seed?.length === 32, "invalid account signer seed");
  const pair = nacl.sign.keyPair.fromSeed(seed);
  return {
    family,
    address:
      family === "aptos" ? aptosAddressFromPublicKey(pair.publicKey) : Buffer.from(pair.publicKey).toString("hex"),
    publicKey: pair.publicKey,
    sign: async (message) => nacl.sign.detached(message, pair.secretKey),
  };
}
/** /v1/pay encoding of an Ed25519 signature over the receipt statement. */
export function encodeAccountV14AuthSignature(family: AccountV14Family, signature: Uint8Array): string {
  return family === "aptos" ? `0x${Buffer.from(signature).toString("hex")}` : bs58.encode(signature);
}
export function accountV14PublicKeyString(family: AccountV14Family, publicKey: Uint8Array): string {
  return family === "aptos" ? `0x${Buffer.from(publicKey).toString("hex")}` : nearPublicKeyString(publicKey);
}
