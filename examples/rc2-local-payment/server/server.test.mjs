import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { x402Client } from '@x402/core/client';
import { isPaymentRequiredV2, isPaymentPayloadV2 } from '@x402/core/schemas';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { createLocalChain } from '../chain/index.mjs';
import { createServer, verifyReceipt, paymentIdFor } from './index.mjs';

let chain, client;
before(async () => {
  chain = await createLocalChain();
  client = x402Client.fromConfig({
    schemes:[{network:chain.network,client:new ExactEvmScheme(chain.payer)}],
    spendControls:{allowedAssets:[{network:chain.network,asset:chain.asset,maxAmountPerPayment:amount}]},
  });
});
after(async () => { await chain?.close(); });

const resource = '/api/agent/movies/search?query=Arrival', amount = '500', merchantId = 'mrch_local';
const response = {results:[{title:'Arrival',year:2016}]};
const stop = async server => {
  if (server.listening) {
    server.close();
    await once(server,'close');
  }
};
async function start(t, options = {}, port = 0) {
  const events = [];
  const server = createServer({chain, resource, merchantId, amount, serve:async () => response,
    onEvent:event => events.push(event), ...options});
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  t.after(() => stop(server));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = origin + resource;
  const get = (signature, path = url) => fetch(path, {headers:{'PAYMENT-SIGNATURE':signature, Connection:'close'}});
  async function sign() {
    const unpaid = await fetch(url);
    assert.equal(unpaid.status,402);
    assert.equal(unpaid.headers.has('X-PAYMENT'),false);
    const required = decodePaymentRequiredHeader(unpaid.headers.get('payment-required'));
    assert.ok(isPaymentRequiredV2(required));
    assert.equal(required.resource.url,url);
    assert.equal(required.accepts.length,1);
    const invoice = await unpaid.json();
    assert.equal(invoice.protocol,'AIFP-2');
    assert.equal(invoice.nonce, required.accepts[0].extra.aifp2.nonce);
    assert.equal(invoice.accepts[0].amount_atomic, amount);
    assert.equal(invoice.accepts[0].fee_bps,0);
    const payload = await client.createPaymentPayload(required);
    assert.ok(isPaymentPayloadV2(payload));
    return {required, payload, signature:encodePaymentSignatureHeader(payload)};
  }
  return {server,events,origin,url,get,sign};
}

test('official x402 v2 client, receipt, exact idempotent replay, one execution and one transfer',async t => {
  let runs = 0;
  const {origin,url,server,events,get,sign} = await start(t,{serve: () => { runs++; return response; }});
  const info = await (await fetch(origin+'/.well-known/aifinpay.json')).json();
  assert.equal(info.resources[0].identity,'wallet');
  assert.equal(info.resources[0].accepts[0].amount,amount);
  assert.equal(info.resources[0].accepts[0].extra.aifp2.fee_bps,0);
  const {payload,signature} = await sign();
  assert.equal(runs,0);
  const pre = await chain.balances();
  const first = await get(signature);
  assert.equal(first.status,200);
  const body = await first.text();
  assert.deepEqual(JSON.parse(body),response);
  const settlement = decodePaymentResponseHeader(first.headers.get('payment-response'));
  const receipt = settlement.extensions.aifp2.info;
  const context = {resource:url,payer:chain.payer.address,transaction:settlement.transaction,merchantId,amount,
    network:chain.network, asset:chain.asset,payTo:chain.merchant,paymentId:paymentIdFor(payload.accepted,payload.payload.authorization),body};
  assert.equal(verifyReceipt(receipt,server.receiptPublicKey,context),true);
  for (const changes of [{merchantId:'other'},{amount:'999'},{body:'{}'},{resource:url+'2'},{paymentId:'x'}]) {
    assert.equal(verifyReceipt(receipt,server.receiptPublicKey,{...context,...changes}),false);
  }
  const forged = structuredClone(receipt);
  forged.proof.block_number = '900';
  assert.equal(verifyReceipt(forged,server.receiptPublicKey,context),false);
  assert.equal(verifyReceipt(null,server.receiptPublicKey,context),false);
  const replay = await get(signature);
  assert.equal(replay.status,200);
  assert.equal(await replay.text(),body);
  assert.equal(first.headers.get('payment-response'), replay.headers.get('payment-response'));
  assert.equal((await get(signature,url+'2')).status,404);
  assert.equal((await get(settlement.transaction)).status,400);
  assert.equal((await get(context.paymentId)).status,400);
  const post = await chain.balances();
  assert.equal(BigInt(pre.payer)-BigInt(post.payer),500n);
  assert.equal(BigInt(post.merchant)-BigInt(pre.merchant),500n);
  assert.equal(post.treasury,pre.treasury);
  assert.equal(runs,1);
  for (const stage of ['quote_created','payment_attempt','payment_retry','receipt_issued','delivery']) assert.equal(events.filter(e=>e.stage===stage).length,1);
  assert.equal(events.filter(e=>e.stage==='request' && e.status===402).length,1);
  assert.equal(JSON.stringify(events).includes(payload.accepted.extra.aifp2.nonce),false);
});

test('rejects invalid transport, different price or URL, unknown critical extension and invalid signature',async t => {
  const {sign,get,url} = await start(t);
  const {payload} = await sign();
  const pre = await chain.balances();
  for (const edit of [
    p=>p.accepted.amount='1', p=>p.accepted.extra.aifp2.fee_bps=1, p=>p.resource.url=url+'2',
    p=>p.extensions={other:{critical:true}}, p=>p.x402Version=1, p=>p.accepted.extra.paymentFlow='upfront',
    p=>p.accepted.extra.aifp2.nonce='0x'+'01'.repeat(32),
  ]) {
    const changed = structuredClone(payload); edit(changed);
    assert.equal((await get(encodePaymentSignatureHeader(changed))).status,400);
  }
  const invalid = structuredClone(payload); invalid.payload.signature='0x'+'00'.repeat(65);
  const denied = await get(encodePaymentSignatureHeader(invalid));
  assert.equal(denied.status,402);
  assert.ok(isPaymentRequiredV2(decodePaymentRequiredHeader(denied.headers.get('payment-required'))));
  assert.equal(decodePaymentResponseHeader(denied.headers.get('payment-response')).success,false);
  assert.equal((await fetch(url,{method:'POST'})).status,405);
  assert.deepEqual(await chain.balances(),pre);
});

test('strict authorization is enforced before processing and on proof reuse',async t => {
  let allowed=false;
  const {get,sign,origin} = await start(t,{strict:true,authorize:async () => allowed});
  assert.equal((await (await fetch(origin+'/.well-known/x402.json')).json()).resources[0].identity,'AIFP-3 required');
  const {signature} = await sign();
  const pre = await chain.balances();
  assert.equal((await get(signature)).status,403);
  assert.deepEqual(await chain.balances(),pre);
  allowed = true;
  assert.equal((await get(signature)).status,200);
  allowed = false;
  assert.equal((await get(signature)).status,403);
  assert.throws(() => createServer({chain,amount,resource,merchantId,serve:()=>response,strict:true}));
});

test('no transfer on application error, concurrent retries never pay twice',async t => {
  let offline = true;
  const {get,sign} = await start(t,{serve:async () => {
    if (offline) throw Error('origin unavailable');
    return response;
  }});
  const {signature,required} = await sign();
  const pre = await chain.balances();
  assert.equal((await get(signature)).status,502);
  assert.deepEqual(await chain.balances(),pre);
  offline=false;
  const statuses = (await Promise.all(Array.from({length:6},()=>get(signature)))).map(r=>r.status);
  assert.ok(statuses.includes(200) && statuses.every(s=>s===200 || s===409));
  const other = await client.createPaymentPayload(required);
  assert.equal((await get(encodePaymentSignatureHeader(other))).status,409);
  assert.equal(BigInt(pre.payer)-BigInt((await chain.balances()).payer),500n);
});

test('ambiguous post-broadcast result survives restart and reconciles without re-broadcast',async t => {
  const dir = mkdtempSync(join(tmpdir(),'aifp2-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const dbPath = join(dir,'state.db');
  const issuerKeys = generateKeyPairSync('ed25519');
  let attempts = 0;
  const first = await start(t,{dbPath,issuerKeys,chain:{...chain,settle:async (...args) => {
    attempts++;
    const ok = await chain.settle(...args);
    return {...ok,success:false,errorReason:'settlement_pending'};
  }}});
  const {signature} = await first.sign();
  const pre = await chain.balances();
  const pending = await first.get(signature);
  assert.equal(pending.status,503);
  const failed = decodePaymentResponseHeader(pending.headers.get('payment-response'));
  assert.equal(failed.errorReason,'settlement_pending');
  assert.ok(failed.transaction);
  const port = first.server.address().port;
  await stop(first.server);
  const second = await start(t,{dbPath,issuerKeys,serve:()=>{throw Error('must use saved bytes');}},port);
  const recovery = await second.get(signature);
  assert.equal(recovery.status,200);
  assert.equal(decodePaymentResponseHeader(recovery.headers.get('payment-response')).transaction,failed.transaction);
  assert.deepEqual(await recovery.json(),response);
  assert.equal(attempts,1);
  assert.equal(BigInt(pre.payer)-BigInt((await chain.balances()).payer),500n);
  const db = new DatabaseSync(dbPath);
  db.exec("UPDATE rc2_orders SET body='{}'");
  db.close();
  assert.equal((await second.get(signature)).status,403);
});

test('revocation during preparation cancels payment, and wrong local issuer pair fails early', async t => {
  let active = true;
  const {sign,get} = await start(t,{strict:true,authorize:()=>active,
    serve:async()=>{active=false;return response;}});
  const {signature} = await sign();
  const pre = await chain.balances();
  assert.equal((await get(signature)).status,403);
  assert.deepEqual(await chain.balances(),pre);
  const {privateKey} = generateKeyPairSync('ed25519');
  const {publicKey} = generateKeyPairSync('ed25519');
  assert.throws(()=>createServer({chain,merchantId,amount,resource,serve:()=>response,issuerKeys:{privateKey,publicKey}}));
});

test('the local rail must be available to advertise, even for a known exact resource', async t => {
  const {url} = await start(t,{chain:{...chain,assertReady:async()=>{ throw Error('offline'); }}});
  const unavailable = await fetch(url);
  assert.equal(unavailable.status,503);
  assert.equal(unavailable.headers.has('payment-required'),false);
});

test('cached paid response is denied after the local transfer disappears from the canonical chain',async t => {
  const {get,sign} = await start(t);
  const snapshot = await chain.publicClient.request({method:'evm_snapshot'});
  const pre = await chain.balances();
  const {signature} = await sign();
  assert.equal((await get(signature)).status,200);
  await chain.publicClient.request({method:'evm_revert',params:[snapshot]});
  assert.deepEqual(await chain.balances(),pre);
  assert.equal((await get(signature)).status,503);
  assert.deepEqual(await chain.balances(),pre);
});
