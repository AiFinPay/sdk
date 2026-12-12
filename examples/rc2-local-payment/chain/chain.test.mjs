import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { createLocalChain } from './index.mjs';

let chain, requirement;
before(async () => {
  chain = await createLocalChain();
  requirement = {
    scheme: 'exact',
    network: chain.network,
    asset: chain.asset,
    payTo: chain.merchant,
    amount: '500',
    maxTimeoutSeconds: 90,
    extra: { ...chain.extra, decimals: chain.decimals, assetTransferMethod: 'eip3009' },
  };
});
after(async () => {
  await chain?.close();
});

async function sign(req = requirement) {
  const signed = await new ExactEvmScheme(chain.payer).createPaymentPayload(2, req);
  return { ...signed, accepted: req };
}

test('direct ERC-3009 payment reconciles once on Anvil even for simultaneous retries', async () => {
  const p = await sign();
  const pre = await chain.balances();
  assert.equal(await chain.findTransfer(p, requirement), null);
  assert.deepEqual(await chain.verify(p, requirement), { isValid: true, payer: chain.payer.address });
  const results = await Promise.all(Array.from({ length: 4 }, () => chain.settle(p, requirement)));
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.equal(results.filter((r) => r.errorReason === 'payment_replayed').length, 3);
  const settled = results.find((r) => r.success);
  const proof = await chain.reconcile(settled.transaction);
  assert.equal(proof.nonce, p.payload.authorization.nonce);
  assert.equal(proof.payTo, chain.merchant);
  assert.equal(proof.asset, chain.asset);
  assert.equal(proof.confirmations, 2);
  assert.equal(proof.feeBps, 0);
  assert.equal(proof.merchantAmount, requirement.amount);
  assert.deepEqual(await chain.findTransfer(p, requirement), settled);
  const post = await chain.balances();
  assert.equal(BigInt(pre.payer) - BigInt(post.payer), 500n);
  assert.equal(BigInt(post.merchant) - BigInt(pre.merchant), 500n);
  assert.equal(post.treasury, pre.treasury);
  // An authorization lookup must bind the entire signed transfer, even when its nonce matches.
  const changed = structuredClone(p);
  changed.payload.authorization.validBefore = String(Number(p.payload.authorization.validBefore) - 1);
  await assert.rejects(chain.findTransfer(changed, requirement), /calldata_mismatch/);
  assert.deepEqual(await chain.balances(), post);
  console.log(JSON.stringify({ scenario: 'local-erc3009', proof, pre, post }));
});

test('invalid amount, recipient, asset, chain, signature, nonce and transfer method do not debit', async () => {
  const pre = await chain.balances();
  const p = await sign();
  for (const change of [
    (x) => {
      x.payload.authorization.value = '501';
    },
    (x) => {
      x.payload.authorization.to = chain.payer.address;
    },
    (x) => {
      x.accepted.asset = chain.merchant;
    },
    (x) => {
      x.accepted.network = 'eip155:1';
    },
    (x) => {
      x.accepted.extra.assetTransferMethod = 'permit2';
    },
    (x) => {
      x.accepted.extra.version = 'wrong';
    },
    (x) => {
      x.payload.signature = '0x' + '00'.repeat(64) + '1b';
    },
    (x) => {
      x.payload.authorization.nonce = '0x' + '00'.repeat(32);
    },
  ]) {
    const copy = structuredClone(p);
    change(copy);
    assert.equal((await chain.verify(copy, requirement)).isValid, false);
    assert.equal((await chain.settle(copy, requirement)).success, false);
  }
  for (const metadata of [
    { decimals: 18 },
    { aifp2: { protocol: 'AIFP-2', version: '0.1', fee_bps: 100, runtime_hash: chain.runtimeHash } },
    { aifp2: { protocol: 'AIFP-2', version: '0.1', fee_bps: 0, runtime_hash: '0x' + 'ff'.repeat(32) } },
  ]) {
    const bad = { ...requirement, extra: { ...requirement.extra, ...metadata } };
    assert.equal((await chain.verify({ ...p, accepted: bad }, bad)).isValid, false);
  }
  assert.deepEqual(await chain.balances(), pre);
});

test('expiry, future validAfter and excessive timeout fail before broadcast', async () => {
  const pre = await chain.balances();
  const p = await sign();
  const now = Math.floor(Date.now() / 1000);
  for (const patch of [
    { validBefore: String(now) },
    { validAfter: String(now + 10) },
    { validBefore: String(now + 200) },
  ]) {
    const copy = structuredClone(p);
    Object.assign(copy.payload.authorization, patch);
    assert.equal((await chain.settle(copy, requirement)).errorReason, 'invalid_authorization_window');
  }
  assert.deepEqual(await chain.balances(), pre);
});

test('insufficient test-token balance and noncanonical amounts fail', async () => {
  const pre = await chain.balances();
  const req = { ...requirement, amount: String(BigInt(pre.payer) + 1n) };
  const p = await sign(req);
  assert.equal((await chain.verify(p, req)).invalidReason, 'insufficient_funds');
  for (const amount of ['0', '01', '-3', '1.0', '1e6', String(1n << 256n), 500]) {
    const invalid = { ...req, amount };
    assert.equal((await chain.verify({ ...p, accepted: invalid }, invalid)).isValid, false);
  }
  assert.deepEqual(await chain.balances(), pre);
});

test('distinct authorizations settle exactly at three unit prices and one atomic unit', async () => {
  const pre = await chain.balances();
  const amounts = ['500', '2000', '5000', '1'];
  const settled = await Promise.all(
    amounts.map(async (amount) => {
      const req = { ...requirement, amount };
      return chain.settle(await sign(req), req);
    }),
  );
  assert.equal(new Set(settled.map((r) => r.transaction)).size, amounts.length);
  for (const [i, row] of settled.entries()) {
    assert.equal(row.success, true);
    const fact = await chain.reconcile(row.transaction);
    assert.equal(fact.merchantAmount, amounts[i]);
    assert.equal(fact.fee, '0');
  }
  const post = await chain.balances();
  assert.equal(BigInt(pre.payer) - BigInt(post.payer), 7501n);
  assert.equal(BigInt(post.merchant) - BigInt(pre.merchant), 7501n);
  assert.equal(post.treasury, pre.treasury);
});

test('local chain rollback invalidates previously confirmed payment evidence', async () => {
  const before = await chain.balances();
  const snapshot = await chain.publicClient.request({ method: 'evm_snapshot', params: [] });
  const p = await sign();
  const r = await chain.settle(p, requirement);
  assert.equal(r.success, true);
  assert.ok(await chain.findTransfer(p, requirement));
  assert.equal(await chain.publicClient.request({ method: 'evm_revert', params: [snapshot] }), true);
  await assert.rejects(chain.reconcile(r.transaction));
  assert.equal(await chain.findTransfer(p, requirement), null);
  assert.deepEqual(await chain.balances(), before);
});

test('real pending transfer is recovered by nonce after mining resumes, without another broadcast', async () => {
  const pre = await chain.balances();
  const p = await sign();
  const rpc = chain.publicClient;
  await rpc.request({ method: 'evm_setAutomine', params: [false] });
  try {
    const result = await chain.settle(p, requirement);
    assert.equal(result.success, false);
    assert.equal(result.errorReason, 'settlement_pending');
    assert.match(result.transaction, /^0x[0-9a-f]{64}$/);
    assert.deepEqual(await chain.balances(), pre);
    assert.equal(await chain.findTransfer(p, requirement), null);
    await rpc.request({ method: 'evm_mine', params: [] });
    await assert.rejects(chain.reconcile(result.transaction), /settlement_pending/);
    assert.equal(await chain.findTransfer(p, requirement), null);
    await rpc.request({ method: 'evm_mine', params: [] });
    const found = await chain.findTransfer(p, requirement);
    assert.equal(found.success, true);
    assert.equal(found.transaction, result.transaction);
    const post = await chain.balances();
    assert.equal(BigInt(post.merchant) - BigInt(pre.merchant), 500n);
    assert.equal(BigInt(pre.payer) - BigInt(post.payer), 500n);
    assert.equal(post.treasury, pre.treasury);
  } finally {
    await rpc.request({ method: 'evm_setAutomine', params: [true] });
  }
});
