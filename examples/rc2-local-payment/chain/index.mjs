// Test-only AIFP-2 facilitator for the x402 exact EVM / ERC-3009 transfer profile.
// The resource server owns the invoice, resource binding, idempotency and signed receipt.
import { isDeepStrictEqual } from 'node:util';
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
  parseEventLogs,
  parseSignature,
  zeroAddress,
} from 'viem';
import { boot } from './local.mjs';

const network = 'eip155:31337';
const extra = Object.freeze({ name: 'RC2 Test USD', version: '2' });
const decimals = 6;
const uint = (s) => typeof s === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(s) && BigInt(s) < 2n ** 256n;
const same = (a, b) => isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);
function ensure(ok, reason) {
  if (!ok) throw new Error(reason);
}

/** One throwaway Anvil instance. Payer is for the independent test wallet only. Always call close(). */
export async function createLocalChain() {
  const { publicClient: rpc, wallet, payer, merchant, treasury, abi, runtimeHash, asset, close } = await boot();
  const read = (functionName, args = [], blockNumber) =>
    rpc.readContract({ address: asset, abi, functionName, args, blockNumber });

  async function assertReady() {
    const [id, code, dp, name] = await Promise.all([
      rpc.getChainId(),
      rpc.getCode({ address: asset }),
      read('decimals'),
      read('name'),
    ]);
    ensure(
      id === 31337 && code && keccak256(code) === runtimeHash && dp === decimals && name === extra.name,
      'trusted_pin_mismatch',
    );
  }

  async function balances() {
    const block = await rpc.getBlockNumber();
    const result = await Promise.all(
      [payer.address, merchant, treasury].map((a) => read('balanceOf', [a], block)),
    );
    return { payer: String(result[0]), merchant: String(result[1]), treasury: String(result[2]) };
  }

  // Check the trusted requirement, then the wire payload. Time-sensitive checks are
  // separate because a finalized transaction can be recovered after authorization expiry.
  function transfer(payload, req) {
    const profile = req?.extra?.aifp2;
    ensure(
      payload?.x402Version === 2 &&
        req?.scheme === 'exact' &&
        req.network === network &&
        same(req.asset, asset) &&
        same(req.payTo, merchant) &&
        req.extra?.name === extra.name &&
        req.extra.version === extra.version &&
        (req.extra.decimals === undefined || req.extra.decimals === decimals) &&
        (profile === undefined ||
          (profile?.protocol === 'AIFP-2' &&
            profile.version === '0.1' &&
            profile.fee_bps === 0 &&
            profile.runtime_hash === runtimeHash)) &&
        (req.extra.assetTransferMethod === undefined || req.extra.assetTransferMethod === 'eip3009') &&
        Number.isSafeInteger(req.maxTimeoutSeconds) &&
        req.maxTimeoutSeconds > 0 &&
        req.maxTimeoutSeconds <= 3600 &&
        uint(req.amount) &&
        req.amount !== '0' &&
        isDeepStrictEqual(payload.accepted, req),
      'invalid_requirements',
    );
    const { authorization: a, signature } = payload.payload;
    ensure(
      isAddress(a.from) &&
        a.from !== zeroAddress &&
        !same(a.from, merchant) &&
        same(a.to, merchant) &&
        uint(a.validAfter) &&
        uint(a.validBefore) &&
        a.value === req.amount &&
        typeof a.nonce === 'string' &&
        /^0x[0-9a-fA-F]{64}$/.test(a.nonce) &&
        typeof signature === 'string' &&
        /^0x[0-9a-fA-F]{130}$/.test(signature),
      'invalid_authorization',
    );
    const { r, s, yParity } = parseSignature(signature);
    return {
      address: asset,
      abi,
      functionName: 'transferWithAuthorization',
      args: [
        a.from,
        a.to,
        BigInt(a.value),
        BigInt(a.validAfter),
        BigInt(a.validBefore),
        a.nonce,
        27 + yParity,
        r,
        s,
      ],
    };
  }

  async function verify(payload, req) {
    try {
      const call = transfer(payload, req);
      const [from, , amount, after, before, nonce] = call.args;
      const now = BigInt(Math.floor(Date.now() / 1000));
      if (after >= now || before <= now || before > now + BigInt(req.maxTimeoutSeconds))
        return { isValid: false, invalidReason: 'invalid_authorization_window' };
      await assertReady();
      if (await read('authorizationState', [from, nonce]))
        return { isValid: false, invalidReason: 'payment_replayed' };
      if ((await read('balanceOf', [from])) < amount)
        return { isValid: false, invalidReason: 'insufficient_funds' };
      // The actual token checks the EIP-712 signer, domain, nonce and validity window in eth_call.
      await rpc.simulateContract({ ...call, account: wallet.account.address });
      return { isValid: true, payer: from };
    } catch {
      return { isValid: false, invalidReason: 'invalid_payment' };
    }
  }

  // Read the chain independently. Each automined block in this fixture contains one transfer.
  async function reconcile(transaction) {
    await assertReady();
    const [receipt, tx, head] = await Promise.all([
      rpc.getTransactionReceipt({ hash: transaction }),
      rpc.getTransaction({ hash: transaction }),
      rpc.getBlockNumber(),
    ]);
    const blockNumber = receipt.blockNumber;
    const confirmations = head - blockNumber + 1n;
    ensure(confirmations >= 2n, 'settlement_pending');
    const block = await rpc.getBlock({ blockNumber });
    ensure(
      receipt.status === 'success' &&
        receipt.blockHash === block.hash &&
        tx.blockHash === block.hash &&
        tx.chainId === 31337 &&
        tx.value === 0n &&
        same(tx.to, asset) &&
        same(receipt.to, asset) &&
        block.transactions.length === 1 &&
        block.transactions[0] === transaction,
      'settlement_invalid',
    );
    const { functionName, args } = decodeFunctionData({ abi, data: tx.input });
    ensure(functionName === 'transferWithAuthorization', 'settlement_invalid');
    const [from, to, value, validAfter, validBefore, nonce] = args;
    ensure(
      value > 0n &&
        same(to, merchant) &&
        !same(from, to) &&
        block.timestamp > validAfter &&
        block.timestamp < validBefore,
      'settlement_invalid',
    );
    const logs = parseEventLogs({
      abi,
      logs: receipt.logs.filter((l) => same(l.address, asset)),
      strict: true,
    });
    ensure(
      logs.length === 2 &&
        logs[0].eventName === 'AuthorizationUsed' &&
        same(logs[0].args.authorizer, from) &&
        logs[0].args.nonce === nonce &&
        logs[1].eventName === 'Transfer' &&
        same(logs[1].args.from, from) &&
        same(logs[1].args.to, to) &&
        logs[1].args.value === value,
      'settlement_invalid',
    );
    const delta = async (a) =>
      (await read('balanceOf', [a], blockNumber)) - (await read('balanceOf', [a], blockNumber - 1n));
    const [paid, received, fee, used] = await Promise.all([
      delta(from),
      delta(to),
      delta(treasury),
      read('authorizationState', [from, nonce], blockNumber),
    ]);
    ensure(used && paid === -value && received === value && fee === 0n, 'balance_mismatch');
    return {
      network,
      asset,
      transaction,
      payer: from,
      payTo: to,
      amount: String(value),
      nonce,
      blockNumber: String(blockNumber),
      blockHash: block.hash,
      confirmations: Number(confirmations),
      feeBps: 0,
      fee: String(fee),
      merchantAmount: String(received),
    };
  }

  async function confirm(transaction, call) {
    const proof = await reconcile(transaction);
    const tx = await rpc.getTransaction({ hash: transaction });
    ensure(tx.input.toLowerCase() === encodeFunctionData(call).toLowerCase(), 'calldata_mismatch');
    return { success: true, payer: proof.payer, network, transaction, amount: proof.amount };
  }

  async function findTransfer(payload, req) {
    const call = transfer(payload, req);
    const logs = await rpc.getLogs({
      address: asset,
      event: abi.find((e) => e.name === 'AuthorizationUsed'),
      args: { authorizer: call.args[0], nonce: call.args[5] },
      fromBlock: 0n,
      toBlock: 'latest',
      strict: true,
    });
    if (logs.length !== 1) return null;
    try {
      return await confirm(logs[0].transactionHash, call);
    } catch (e) {
      if (e.message === 'settlement_pending') return null;
      throw e;
    }
  }

  async function submit(payload, req) {
    const verdict = await verify(payload, req);
    if (!verdict.isValid)
      return { success: false, network, transaction: '', errorReason: verdict.invalidReason };
    const call = transfer(payload, req);
    let transaction = '';
    try {
      transaction = await wallet.writeContract(call);
      const receipt = await rpc.waitForTransactionReceipt({ hash: transaction, timeout: 10_000 });
      if (receipt.status !== 'success')
        return { success: false, network, transaction, errorReason: 'settlement_failed' };
      await rpc.request({ method: 'evm_mine', params: [] });
      return await confirm(transaction, call);
    } catch {
      // The caller must reconcile by nonce. Never auto-resubmit after an uncertain broadcast.
      return { success: false, network, transaction, errorReason: 'settlement_pending' };
    }
  }

  // Single local relay account. Keep its transaction nonces serialized and inputs immutable.
  let tail = Promise.resolve();
  function settle(payload, req) {
    const data = structuredClone([payload, req]);
    const pending = tail.then(() => submit(...data));
    tail = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  try {
    await assertReady();
    return Object.freeze({
      payer,
      merchant,
      asset,
      network,
      extra,
      decimals,
      runtimeHash,
      publicClient: rpc,
      assertReady,
      verify,
      settle,
      reconcile,
      findTransfer,
      balances,
      close,
    });
  } catch (e) {
    await close();
    throw e;
  }
}
