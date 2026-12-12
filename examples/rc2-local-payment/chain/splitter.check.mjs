// Optional check requiring a sibling evm-contract Git checkout. Run explicitly via node --test.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalSplitter, sourceCommit } from './splitter.mjs';

let c;
before(async () => {
  c = await createLocalSplitter();
});
after(async () => {
  await c?.close();
});

for (const [tier, price, requests] of [
  ['standard', 500n, 40n],
  ['complex', 2000n, 10n],
  ['premium', 5000n, 4n],
]) {
  test('AIFP-1 local B2BSplitterV14 / ' + tier, async () => {
    const pre = await c.balances();
    const terms = {
      orderId: 'test-' + tier,
      grossAmount: String(price * requests),
      validUntil: Math.floor(Date.now() / 1000) + 120,
    };
    const signed = await c.quote(terms);
    const results = await Promise.allSettled([c.settle(signed), c.settle(signed)]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results[1].reason.message, 'payment_replayed');
    const proof = results[0].value;
    assert.equal(proof.amount, '20000');
    assert.equal(proof.merchantAmount, '19800');
    assert.equal(proof.fee, '200');
    assert.equal(proof.feeBps, 100);
    assert.equal(proof.confirmations, 2);
    const post = await c.balances();
    assert.equal(BigInt(pre.payer) - BigInt(post.payer), 20000n);
    assert.equal(BigInt(post.merchant) - BigInt(pre.merchant), 19800n);
    assert.equal(BigInt(post.treasury) - BigInt(pre.treasury), 200n);
    assert.deepEqual(await c.reconcile(proof.transaction, signed), proof);
    const other = structuredClone(signed);
    other.quote.orderIdHash = '0x' + '00'.repeat(32);
    await assert.rejects(c.reconcile(proof.transaction, other), /settlement_invalid/);
    await assert.rejects(c.settle(await c.quote(terms)), /payment_replayed/);
    await assert.rejects(c.quote({ ...terms, grossAmount: '40000' }), /order_conflict/);
    assert.deepEqual(await c.balances(), post);
    console.log(JSON.stringify({ scenario: 'AIFP-1 local fixture', tier, sourceCommit, proof, pre, post }));
  });
}

test('fixture checks minimum gross, integer fee rounding, quote binding and expiry', async () => {
  const terms = {
    orderId: 'test-rounding',
    grossAmount: '20099',
    validUntil: Math.floor(Date.now() / 1000) + 120,
  };
  await assert.rejects(c.quote({ ...terms, grossAmount: '19999' }), /invalid_quote/);
  await assert.rejects(c.quote({ ...terms, validUntil: 1 }), /invalid_quote/);
  const q = await c.quote(terms);
  const pre = await c.balances();
  const invalid = structuredClone(q);
  invalid.quote.grossAmount = '30000';
  await assert.rejects(c.settle(invalid), /invalid_quote/);
  assert.deepEqual(pre, await c.balances());
  const proof = await c.settle(q);
  assert.equal(proof.merchantAmount, '19899');
  assert.equal(proof.fee, '200');
});
