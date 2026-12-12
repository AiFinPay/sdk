import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { decodePaymentResponseHeader } from '@x402/fetch';
import { purchase } from './buyer.mjs';
import { createLocalChain } from './chain/index.mjs';
import { createServer, verifyReceipt, paymentIdFor } from './server/index.mjs';

const catalog = [
  { title: 'Arrival', year: 2016, director: 'Denis Villeneuve' },
  { title: 'Solaris', year: 1972, director: 'Andrei Tarkovsky' },
];

const resource = '/api/agent/movies/search?query=Arrival';
const amount = '500';
const digest = data => createHash('sha256').update(data).digest('hex');
export async function demo({register}={}) {
  const chain = await createLocalChain();
  let merchantId = 'mrch_rc2_local';
  if (register) {
    try { merchantId = await register(chain.merchant); }
    catch (error) { await chain.close(); throw error; }
  }
  let calls = 0;
  const events = [];
  const start = new Date().toISOString();
  const scope = {merchant_id:merchantId, network_mode:'test', protocol:'AIFP-2', resource:resource.split('?')[0]};
  const server = createServer({chain, merchantId, resource, amount,
    serve: async ({resource: target}) => {
      calls++;
      const query = new URL(target).searchParams.get('query');
      return {source:'local movie fixture', results:catalog.filter(item => item.title === query)};
    },
    onEvent: e => events.push({...scope,...e,timestamp:new Date().toISOString()})
  });
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const url = origin + resource;
    const discovery = await (await fetch(origin + '/.well-known/aifinpay.json',{redirect:'error'})).json();
    const offer = discovery.resources.find(r=>r.url === url);
    assert.equal(offer.accepts[0].amount,amount);
    assert.equal(offer.identity,'wallet');
    await chain.assertReady();
    const before = await chain.balances();
    const result = await purchase({url, signer:chain.payer, payTo:chain.merchant, asset:chain.asset,
      budgetAtomic:amount, network:chain.network, ...chain.extra,
      approveOffer: price => {
        const policy = price.extra.aifp2;
        return policy?.protocol === 'AIFP-2' && policy.version === '0.1' && policy.fee_bps === 0 &&
          policy.merchant_id === merchantId && policy.resource === 'GET ' + url &&
          policy.runtime_hash === chain.runtimeHash && policy.access?.identity === 'wallet' &&
          policy.access.scope === 'exact' && policy.access.executions === 1 &&
          Date.parse(policy.expires_at) > Date.now() && /^0x[a-f0-9]{64}$/i.test(policy.nonce);
      }});
    assert.deepEqual(result.statuses,[402,200]);
    assert.deepEqual(JSON.parse(result.body).results, [catalog[0]]);
    const {transaction, extensions} = result.settlement;
    const proof = await chain.reconcile(transaction);
    const {asset,network,payer,payTo,merchantAmount,fee} = proof;
    const info = extensions.aifp2.info;
    const paymentId = paymentIdFor({network,asset},{from:payer,nonce:proof.nonce});
    const ctx = {merchantId, resource:url, transaction, network, asset, payer, payTo, amount, paymentId, body:result.body};
    assert(verifyReceipt(info,server.receiptPublicKey,ctx));
    assert(!verifyReceipt(info,server.receiptPublicKey,{...ctx, body:'altered'}));
    assert.equal(info.proof.block_hash,proof.blockHash);
    assert.equal(proof.amount,amount);
    assert.equal(merchantAmount,amount);
    assert.equal(fee,'0');
    const after = await chain.balances();
    assert.equal(BigInt(before.payer)-BigInt(after.payer),BigInt(amount));
    assert.equal(BigInt(after.merchant)-BigInt(before.merchant),BigInt(amount));
    assert.equal(after.treasury,before.treasury);
    const retry = await result.retry();
    assert.equal(retry.status,200);
    assert.equal(await retry.text(),result.body);
    assert.equal(decodePaymentResponseHeader(retry.headers.get('PAYMENT-RESPONSE')).transaction,transaction);
    assert.equal(calls,1);
    assert.deepEqual(await chain.balances(),after);
    const counts = stage => events.filter(e=>e.stage===stage).length;
    assert.equal(counts('payment_attempt'),1);
    assert.equal(counts('payment_retry'),1);
    assert.equal(counts('delivery'),1);
    assert.equal(counts('receipt_issued'),1);
    const settlement = {...scope,status:'settled', chain:network,asset,tx_ref:transaction,
      gross_atomic:proof.amount, merchant_atomic:merchantAmount, fee_atomic:fee,
      wallet_id:digest(payer.toLowerCase()),timestamp:new Date().toISOString()};
    return {
      scope:'local only', client:'@x402/fetch + @x402/evm', statuses:result.statuses,
      discovery:true, signed_receipt_verified:true, receipt_id:paymentId,
      response_sha256:digest(result.body), data:JSON.parse(result.body), repeat_status:retry.status,
      provider_executions:calls, unit_decimals:chain.decimals, confirmations:proof.confirmations,
      block:proof.blockNumber, block_hash:proof.blockHash, before, after,
      funnelInput:{merchantId,mode:'test',from:start,to:new Date(Date.now()+1).toISOString(),
        events,settlements:[settlement],samples:[]}
    };
  } finally {
    if (server.listening) await new Promise(resolve=>server.close(resolve));
    await chain.close();
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)
  console.log(JSON.stringify(await demo(),null,2));
