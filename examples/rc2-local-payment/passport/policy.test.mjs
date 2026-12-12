import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  encodePaymentSignatureHeader,
  decodePaymentResponseHeader,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { createServer, paymentIdFor } from '../server/index.mjs';
import { createLocalChain } from '../chain/index.mjs';
import { createPassportPolicy, grantMessage, holderMessage } from './index.mjs';

const keypair = () => generateKeyPairSync('ed25519');
const pub = (key) => key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const signed = (key, text) => sign(null, Buffer.from(text), key.privateKey).toString('base64');
const sha = (data) => createHash('sha256').update(data).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const request = {
  payer: '0x' + '11'.repeat(20),
  asset: '0x' + '22'.repeat(20),
  network: 'eip155:31337',
  payTo: '0x' + '33'.repeat(20),
  merchantId: 'mrch_local',
  resource: 'http://127.0.0.1:9999/licensed',
  amount: '500',
  paymentId: '0x' + 'aa'.repeat(32),
};

// Test-only issuer for Anvil, which is not a registered AiFinPay wallet network.
// Live registration must go through the backend holder + wallet verification flow.
function fixture(payment = request) {
  const issuer = keypair(),
    owner = keypair(),
    holder = keypair();
  const agentId = 'aifp_agent_' + randomUUID().replaceAll('-', '');
  const fields = {
    schema: 'aifp3.passport.vnext.2',
    agent_id: agentId,
    agent_number: 1,
    agent_number_display: 'AIFP-000000001',
    username: null,
    display_name: null,
    status: 'active',
    verification_level: 'self_verified',
    holder_public_key: pub(holder),
    issuer_key_id: 'aifp3-ed25519-' + sha(Buffer.from(pub(issuer), 'base64')).slice(0, 16),
    version: 1,
    created_at: now() - 20,
    updated_at: now() - 2,
    valid_until: now() + 3500,
    wallets: [
      {
        network: 'local',
        chain_family: 'evm',
        chain_ref: payment.network,
        address: payment.payer,
        public_key: null,
        is_primary: true,
        status: 'active',
        verified_at: now() - 5,
      },
    ],
  };
  function attest(update = {}) {
    const values = { ...fields, ...update };
    const canonical = JSON.stringify(
      values,
      [...new Set([...Object.keys(values), ...Object.keys(fields.wallets[0])])].sort(),
    );
    const { issuer_key_id, ...claims } = values;
    return {
      ...claims,
      issuer: { key_id: issuer_key_id, public_key: pub(issuer), signature: signed(issuer, canonical) },
      integrity_state: 'ok',
      protected_payload_hash: sha(canonical),
    };
  }
  const grant = {
    id: randomUUID(),
    action: 'pay',
    agentId,
    passportVersion: 1,
    holder: pub(holder),
    merchantId: payment.merchantId,
    resource: payment.resource,
    networkName: 'local',
    network: payment.network,
    payer: payment.payer,
    asset: payment.asset,
    payTo: payment.payTo,
    perCall: '500',
    budget: '500',
    expires: now() + 600,
  };
  function approve(ctx, g = grant, expires = now() + 120) {
    return {
      passport: attest(),
      grant: g,
      ownerSignature: signed(owner, grantMessage(g)),
      revoked: false,
      expires,
      holderSignature: signed(holder, holderMessage(g, ctx, expires)),
    };
  }
  const options = { ownerPublicKey: owner.publicKey, issuerPublicKeyB64: pub(issuer), dbPath: ':memory:' };
  return { grant, attest, approve, options };
}

test('no strict policy without independent trust pins and current approval resolver', () => {
  const { options } = fixture();
  assert.throws(() => createPassportPolicy(options), /trust pins/);
  assert.throws(
    () =>
      createPassportPolicy({
        ...options,
        resolve: async () => null,
        issuerPublicKeyB64: pub({ publicKey: options.ownerPublicKey }),
      }),
    /trust pins/,
  );
});

test('strict policy checks current issuer, holder, operator, permission, binding, exact terms and expiry', async (t) => {
  const f = fixture();
  let record;
  const policy = createPassportPolicy({ ...f.options, resolve: async () => record });
  t.after(() => policy.close());
  const valid = f.approve(request);
  for (const input of [
    null,
    { ...valid, revoked: true },
    { ...valid, ownerSignature: valid.holderSignature },
    { ...valid, holderSignature: valid.ownerSignature },
    { ...valid, passport: fixture().attest() },
    { ...valid, passport: f.attest({ status: 'suspended' }) },
    { ...valid, passport: f.attest({ status: 'revoked' }) },
    { ...valid, passport: f.attest({ version: 2 }) },
    { ...valid, passport: f.attest({ valid_until: now() }) },
    { ...valid, passport: f.attest({ wallets: [] }) },
    { ...valid, passport: f.attest({ wallets: [{ ...valid.passport.wallets[0], status: 'blocked' }] }) },
    {
      ...valid,
      passport: f.attest({ wallets: [{ ...valid.passport.wallets[0], chain_ref: 'eip155:137' }] }),
    },
    f.approve(request, f.grant, now() - 1),
    f.approve(request, { ...f.grant, action: 'read' }),
    f.approve(request, { ...f.grant, perCall: '499' }),
    f.approve(request, { ...f.grant, expires: now() - 1 }),
  ]) {
    record = input;
    assert.equal(await policy.authorize(request), false);
  }
  record = valid;
  for (const change of [
    { merchantId: 'other' },
    { resource: request.resource + '?other' },
    { asset: request.payTo },
    { payTo: request.asset },
    { payer: request.asset },
    { network: 'eip155:137' },
    { amount: '499' },
    { amount: '501' },
    { paymentId: '0x' + 'bb'.repeat(32) },
  ]) {
    assert.equal(await policy.authorize({ ...request, ...change }), false);
  }
  assert.equal(await policy.authorize(request), true);
});

test('concurrent orders cannot exceed a one-call grant, duplicate checks and restarts preserve its reservation', async (t) => {
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'aifp3-local-'));
  const dbPath = join(dir, 'holds.db');
  const inputs = [request, { ...request, paymentId: '0x' + 'bb'.repeat(32) }];
  const records = new Map(inputs.map((c) => [c.paymentId, f.approve(c)]));
  const open = () =>
    createPassportPolicy({ ...f.options, dbPath, resolve: async (c) => records.get(c.paymentId) });
  let first = open();
  const second = open();
  t.after(() => {
    first.close();
    second.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const results = await Promise.all([first.authorize(inputs[0]), second.authorize(inputs[1])]);
  assert.equal(results.filter(Boolean).length, 1);
  first.close();
  first = open();
  assert.deepEqual(await Promise.all(inputs.map((c) => first.authorize(c))), results);
  const winner = inputs[results.indexOf(true)];
  records.set(winner.paymentId, f.approve(winner, { ...f.grant, budget: '2000' }));
  assert.equal(await first.authorize(winner), false);
});

test('atomic budget has no float rounding and remains reserved when the resolver fails', async (t) => {
  const f = fixture();
  const value = '9007199254740993';
  const grant = { ...f.grant, perCall: value, budget: value };
  const first = { ...request, amount: '9007199254740992' };
  const second = { ...request, amount: '1', paymentId: '0x' + 'bb'.repeat(32) };
  const third = { ...request, amount: '1', paymentId: '0x' + 'cc'.repeat(32) };
  let offline = false;
  const policy = createPassportPolicy({
    ...f.options,
    resolve: async (ctx) => {
      if (offline) throw new Error('registry unavailable');
      return f.approve(ctx, grant);
    },
  });
  t.after(() => policy.close());
  assert.equal(await policy.authorize(first), true);
  offline = true;
  await assert.rejects(policy.authorize(first), /registry unavailable/);
  offline = false;
  assert.equal(await policy.authorize(second), true);
  assert.equal(await policy.authorize(third), false);
});

test('local AIFP-3 policy with official x402 buyer and local EVM: refusal, approval, retry, revocation, no second charge', async (t) => {
  const chain = await createLocalChain();
  let policy;
  const resource = '/licensed?title=Arrival';
  let executions = 0;
  const server = createServer({
    chain,
    merchantId: request.merchantId,
    resource,
    amount: request.amount,
    strict: true,
    serve: async () => {
      executions++;
      return { title: 'Arrival' };
    },
    authorize: (ctx) => policy.authorize(ctx),
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    policy?.close();
    await chain.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + resource;
  const ctx = {
    ...request,
    resource: url,
    payer: chain.payer.address,
    asset: chain.asset,
    payTo: chain.merchant,
  };
  const f = fixture(ctx);
  const approvals = new Map();
  policy = createPassportPolicy({ ...f.options, resolve: async ({ paymentId }) => approvals.get(paymentId) });
  const buyer = x402Client.fromConfig({
    schemes: [{ network: chain.network, client: new ExactEvmScheme(chain.payer) }],
    spendControls: {
      allowedAssets: [{ network: chain.network, asset: chain.asset, maxAmountPerPayment: ctx.amount }],
    },
  });
  async function order() {
    const response = await fetch(url, { redirect: 'error' });
    assert.equal(response.status, 402);
    const required = decodePaymentRequiredHeader(response.headers.get('payment-required'));
    await response.body.cancel();
    const price = required.accepts[0];
    assert.equal(required.accepts.length, 1);
    assert.equal(required.x402Version, 2);
    assert.equal(price.scheme, 'exact');
    assert.equal(price.extra.aifp2.protocol, 'AIFP-2');
    assert.equal(price.extra.aifp2.version, '0.1');
    assert.equal(price.extra.aifp2.fee_bps, 0);
    assert.equal(price.extra.aifp2.merchant_id, ctx.merchantId);
    assert.equal(price.extra.aifp2.resource, 'GET ' + url);
    assert.equal(price.extra.aifp2.runtime_hash, chain.runtimeHash);
    assert.equal(price.extra.decimals, chain.decimals);
    assert.match(price.extra.aifp2.nonce, /^0x[a-f0-9]{64}$/);
    assert(Date.parse(price.extra.aifp2.expires_at) > Date.now());
    await chain.assertReady();
    assert.equal(price.extra.aifp2.access.identity, 'AIFP-3 required');
    assert.equal(required.resource.url, url);
    assert.equal(price.network, ctx.network);
    assert.equal(price.asset, ctx.asset);
    assert.equal(price.amount, ctx.amount);
    assert.equal(price.payTo, ctx.payTo);
    const payload = await buyer.createPaymentPayload(required);
    const paymentId = paymentIdFor(price, payload.payload.authorization);
    const headers = { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload) };
    return { paymentId, call: () => fetch(url, { headers, redirect: 'error' }) };
  }
  const before = await chain.balances(),
    first = await order();
  assert.equal((await first.call()).status, 403);
  assert.equal(executions, 0);
  assert.deepEqual(await chain.balances(), before);
  const approval = f.approve({ ...ctx, paymentId: first.paymentId });
  approvals.set(first.paymentId, approval);
  const paid = await first.call();
  assert.equal(paid.status, 200);
  assert.deepEqual(await paid.json(), { title: 'Arrival' });
  const settlement = decodePaymentResponseHeader(paid.headers.get('payment-response'));
  assert.equal((await chain.reconcile(settlement.transaction)).merchantAmount, ctx.amount);
  const after = await chain.balances();
  assert.equal(BigInt(before.payer) - BigInt(after.payer), BigInt(ctx.amount));
  assert.equal((await first.call()).status, 200);
  const second = await order();
  approvals.set(second.paymentId, f.approve({ ...ctx, paymentId: second.paymentId }));
  assert.equal((await second.call()).status, 403);
  approval.revoked = true;
  assert.equal((await first.call()).status, 403);
  assert.equal(executions, 1);
  assert.deepEqual(await chain.balances(), after);
});
