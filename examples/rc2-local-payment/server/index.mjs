// Isolated resource server for one read-only GET and a local EIP-3009 rail.
// Never mount in front of an existing Gate or use a production signing key.
import { randomBytes, randomUUID, generateKeyPairSync, createHash, createPublicKey } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { canonicalRequestHash } from '../../exa-x402-bridge/request-binding.js';
import { paymentIdFor, issueReceipt, verifyReceipt, receiptSeconds } from './receipt.mjs';
export { paymentIdFor, verifyReceipt };

const word = /^0x[\da-f]{64}$/i;
const address = /^0x[\da-f]{40}$/i;
const same = (a,b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const encode = object => Buffer.from(JSON.stringify(object)).toString('base64');
const sha = input => createHash('sha256').update(input).digest('hex');
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const timeout = 60;

function parse(header) {
  if (typeof header !== 'string' || header.length > 12288) return null;
  try {
    const bytes = Buffer.from(header,'base64');
    if (bytes.toString('base64') !== header) return null;
    const payment = JSON.parse(new TextDecoder('utf8', {fatal:true}).decode(bytes));
    if (!object(payment) || payment.x402Version !== 2 || !object(payment.accepted)) return null;
    if (payment.extensions != null && (!object(payment.extensions)
        || Object.values(payment.extensions).some(e => e?.critical || e?.info?.critical))) return null;
    const auth = payment.payload?.authorization;
    if (!object(auth) || typeof auth.from !== 'string' || typeof auth.nonce !== 'string'
        || typeof payment.payload.signature !== 'string' || typeof payment.accepted.extra?.aifp2?.nonce !== 'string'
        || !address.test(auth.from) || !word.test(auth.nonce)
        || !/^0x[\da-f]{130}$/i.test(payment.payload?.signature)
        || !word.test(payment.accepted.extra?.aifp2?.nonce)) return null;
    return payment;
  } catch {
    return null;
  }
}

function receiptContext({payer, network, asset, payTo, amount}, nonce, settlement, fact) {
  if (settlement?.success !== true || !word.test(settlement.transaction) || settlement.network !== network
      || settlement.amount !== amount || !same(settlement.payer, payer) || !same(fact.transaction, settlement.transaction)
      || !same(fact.payer,payer) || !same(fact.nonce,nonce) || !same(fact.asset,asset)
      || !same(fact.payTo,payTo) || fact.network !== network || fact.amount !== amount
      || fact.merchantAmount !== amount || fact.feeBps !== 0 || fact.fee !== '0'
      || !word.test(fact.blockHash) || !Number.isSafeInteger(fact.confirmations) || fact.confirmations < 2) {
    throw new Error('settlement_invalid');
  }
  return settlement.transaction;
}

/**
 * Single-process stand. For restarts pass the same dbPath, issuerKeys and port.
 * serve prepares a JSON result without side effects, authorize must be idempotent
 * per paymentId and enforce current grants. No external RPCs or live routes.
 */
export function createServer({
  chain, merchantId, resource, amount, serve, authorize, strict = false, dbPath = ':memory:',
  issuerKeys = generateKeyPairSync('ed25519'), onEvent = () => {},
}) {
  const {network, asset, merchant:payTo, decimals, runtimeHash} = chain;
  if (network !== 'eip155:31337' || !address.test(asset) || !address.test(payTo) || decimals !== 6
      || !word.test(runtimeHash) || !chain.extra?.name || !chain.extra.version
      || ['assertReady','verify','settle','reconcile','findTransfer'].some(name => typeof chain[name] !== 'function')
      || typeof merchantId !== 'string' || !merchantId || typeof serve !== 'function'
      || typeof amount !== 'string' || !/^[1-9][0-9]{0,77}$/.test(amount) || BigInt(amount) >= 2n**256n
      || typeof resource !== 'string' || !/^\/(?!\/)[^#\s\\]+$/.test(resource)
      || new URL(resource, 'http://127.0.0.1').href !== 'http://127.0.0.1' + resource
      || typeof strict !== 'boolean' || strict !== (typeof authorize === 'function')
      || issuerKeys.publicKey?.asymmetricKeyType !== 'ed25519' || issuerKeys.privateKey?.asymmetricKeyType !== 'ed25519'
      || !issuerKeys.publicKey.equals(createPublicKey(issuerKeys.privateKey))) {
    throw new TypeError('Invalid local AIFP-2 route, policy, or issuer');
  }
  const requirement = {scheme:'exact', network, asset, amount, payTo, maxTimeoutSeconds:timeout,
    extra:{name:chain.extra.name, version:chain.extra.version, decimals, assetTransferMethod:'eip3009', paymentFlow:'authorization'}};
  const access = {scope:'exact', method:'GET', model:'pay_per_call', executions:1, sign_within_seconds:timeout,
    retry:'same PAYMENT-SIGNATURE, same URL, cached result', receipt_seconds:receiptSeconds,
    identity:strict?'AIFP-3 required':'wallet', receipt:'PAYMENT-RESPONSE.extensions.aifp2.info'};
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS rc2_orders(
      quote TEXT PRIMARY KEY, expires INTEGER NOT NULL, terms TEXT NOT NULL,
      payment TEXT UNIQUE, proof TEXT, body TEXT, tx TEXT UNIQUE, result TEXT, delivered INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS rc2_expiry ON rc2_orders(expires);
  `);
  const busy = new Set();
  const server = httpServer((req,res) => {
    const request_id = randomUUID();
    let quote_id, receipt_id;
    function event(stage, data = {}, id = request_id) {
      const record = {event_id:stage + '-' + id, stage, request_id, quote_id, receipt_id, ...data};
      // Telemetry cannot override settlement or introduce a second delivery.
      try { Promise.resolve(onEvent(record)).catch(() => {}); } catch {}
    }
    res.setHeader('Content-Type','application/json');
    res.setHeader('Cache-Control','private, no-store');
    const respond = (status, body) => { res.statusCode=status; res.end(body); };
    function fail(status, reason, tx = '') {
      event('failure',{status,reason});
      if (req.headers['payment-signature'] !== undefined) {
        res.setHeader('PAYMENT-RESPONSE', encode({success:false, network, errorReason:reason, transaction:tx}));
      }
      return respond(status, JSON.stringify({error:reason, ...([502,503,409].includes(status)
        ? {retry:'Reconcile using the original PAYMENT-SIGNATURE. Do not authorize a new transfer.'} : {})}));
    }
    const origin = 'http://127.0.0.1:' + req.socket.localPort;
    const url = origin + resource;
    const descriptor = {url, description:'One exact GET', mimeType:'application/json'};
    const terms = nonce => ({...requirement, extra:{...requirement.extra, aifp2:{
      protocol:'AIFP-2', version:'0.1', fee_bps:0, merchant_id:merchantId, resource:'GET ' + url,
      runtime_hash:runtimeHash, access, ...nonce,
    }}});
    async function challenge(reason) {
      event('quote_attempt');
      try { await chain.assertReady(); } catch { return fail(503,'route_not_active'); }
      const nonce = '0x' + randomBytes(32).toString('hex');
      quote_id = sha(nonce);
      const expires = Date.now() + 2 * timeout * 1000;
      const expires_at = new Date(expires).toISOString();
      const offer = terms({nonce,expires_at});
      db.prepare('DELETE FROM rc2_orders WHERE expires <= ? AND payment IS NULL').run(Date.now());
      db.prepare('INSERT INTO rc2_orders(quote,expires,terms) VALUES(?,?,?)')
        .run(quote_id, expires, sha(JSON.stringify(offer)));
      event('quote_created',{},quote_id);
      res.setHeader('PAYMENT-REQUIRED', encode({x402Version:2,error:reason,resource:descriptor,accepts:[offer]}));
      const invoice = {protocol:'AIFP-2', version:'0.1', resource:'GET ' + url, nonce, expires_at,
        accepts:[{scheme:'x402-exact', network, asset, amount_atomic:amount, pay_to:payTo, fee_bps:0, extra:{access}}]};
      return respond(402, JSON.stringify(invoice));
    }
    async function run() {
      if (req.socket.localAddress !== '127.0.0.1' || req.headers.host !== origin.slice(7)) return fail(400,'invalid_host');
      if (req.method !== 'GET') return fail(405,'method_not_allowed');
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) return fail(400,'unexpected_body');
      if (req.url === '/.well-known/aifinpay.json' || req.url === '/.well-known/x402.json') {
        await chain.assertReady();
        return respond(200, JSON.stringify({merchant_id:merchantId, protocols:['AIFP-2','x402-v2'],
          resources:[{...descriptor, ...access, accepts:[terms({})], discovery:'GET for a fresh PAYMENT-REQUIRED'}]}));
      }
      if (req.url !== resource) return fail(404,'resource_not_found');
      res.once('finish', () => {
        event('request',{status:res.statusCode});
        try {
          if (receipt_id && res.statusCode === 200 && db.prepare(
            'UPDATE rc2_orders SET delivered=1 WHERE payment=? AND delivered=0').run(receipt_id).changes) {
            event('delivery',{status:200},receipt_id);
          }
        } catch { event('failure',{status:res.statusCode,reason:'delivery_record_unavailable'}); }
      });
      res.once('close', () => { if (!res.writableFinished) event('request',{reason:'aborted'}); });
      const header = req.headers['payment-signature'];
      if (header === undefined) {
        return challenge('PAYMENT-SIGNATURE required');
      }
      const payment = parse(header);
      if (!payment) return fail(400,'invalid_payload');
      const {nonce,expires_at} = payment.accepted.extra.aifp2;
      quote_id = sha(nonce);
      const offer = terms({nonce,expires_at});
      const row = db.prepare('SELECT * FROM rc2_orders WHERE quote=?').get(quote_id);
      if (!row || row.terms !== sha(JSON.stringify(offer)) || !isDeepStrictEqual(payment.accepted,offer)
          || (payment.resource != null && payment.resource.url !== url)) return fail(400,'invalid_payment_requirements');
      const auth = payment.payload.authorization;
      const paymentId = paymentIdFor(offer, auth);
      const proofHash = canonicalRequestHash({method:'GET',path:url,body:payment.payload});
      const context = {resource:url, merchantId, payer:auth.from, paymentId, amount, asset, network, payTo};
      if (row.payment && (row.payment !== paymentId || row.proof !== proofHash)) return fail(409,'payment_replayed');
      if (busy.has(quote_id) || busy.has(paymentId)) return fail(409,'payment_in_progress');
      busy.add(quote_id); busy.add(paymentId);
      try {
        const allowed = async () => !strict || (await authorize({...context,req})) === true;
        // A cached retrieval or pending lookup is not a new payment attempt.
        if (row.payment) event('payment_retry',{kind:row.result?'cached':'reconcile'});
        else event('payment_attempt');
        let result = row.result && JSON.parse(row.result);
        let body = row.body;
        if (!result) {
          let settlement;
          if (!row.payment) {
            if (Date.now() >= row.expires || Number(auth.validBefore) > Math.floor(row.expires/1000)) {
              return fail(410,'invoice_expired');
            }
            if (db.prepare('SELECT 1 FROM rc2_orders WHERE payment=?').get(paymentId)) return fail(409,'payment_replayed');
            const checked = await chain.verify(payment,offer);
            if (checked?.isValid !== true || !same(checked.payer,auth.from)) {
              const reason = /^[a-z0-9_]{1,80}$/.test(checked?.invalidReason ?? '') ? checked.invalidReason : 'invalid_payload';
              res.setHeader('PAYMENT-RESPONSE',encode({success:false,network,errorReason:reason,transaction:''}));
              event('failure',{status:402,reason});
              return challenge(reason);
            }
            if (!await allowed()) return fail(403,'policy_denied');
            try {
              const prepared = await serve({resource:url,payer:auth.from,paymentId});
              if (!object(prepared) && !Array.isArray(prepared)) return fail(502,'resource_failed');
              body = JSON.stringify(prepared);
              if (Buffer.byteLength(body) > 1024*1024) return fail(502,'resource_too_large');
            } catch { return fail(502,'resource_failed'); }
            if (Date.now() >= row.expires || Date.now() >= Number(auth.validBefore)*1000) return fail(410,'invoice_expired');
            if (!await allowed()) return fail(403,'policy_denied');
            if ((req.destroyed && !req.complete) || res.destroyed) return;
            // Persist the exact bytes and dedup keys before calling the committing method.
            if (!db.prepare('UPDATE OR IGNORE rc2_orders SET payment=?,proof=?,body=? WHERE quote=? AND payment IS NULL')
                .run(paymentId,proofHash,body,quote_id).changes) return fail(409,'payment_replayed');
            settlement = await chain.settle(payment,offer);
          } else {
            // Ambiguous broadcast, lost response or restart: lookup only; never resubmit.
            settlement = await chain.findTransfer(payment,offer);
          }
          if (settlement?.success !== true) {
            if (word.test(settlement?.transaction)) return fail(503,'settlement_pending',settlement.transaction);
            return fail(503,'confirmation_pending');
          }
          const fact = await chain.reconcile(settlement.transaction);
          const transaction = receiptContext(context, auth.nonce, settlement, fact);
          const info = issueReceipt({...context,transaction}, fact, body, issuerKeys);
          result = {success:true, transaction, network, payer:auth.from, amount,
            extensions:{aifp2:{info, schema:{type:'object',required:['receipt','proof']}}}};
          if (!db.prepare('UPDATE OR IGNORE rc2_orders SET tx=?,result=? WHERE payment=? AND result IS NULL')
              .run(transaction.toLowerCase(),JSON.stringify(result),paymentId).changes) return fail(409,'payment_replayed');
          receipt_id = paymentId;
          event('receipt_issued',{},paymentId);
        }
        const info = result.extensions?.aifp2?.info;
        if (!verifyReceipt(info, issuerKeys.publicKey, {...context, transaction:result.transaction, body})
            || (row.tx && row.tx !== result.transaction.toLowerCase())) return fail(403,'receipt_invalid');
        if (row.result) {
          // A cached payload cannot outlive the canonical transfer it represents.
          const fresh = await chain.reconcile(row.tx);
          receiptContext(context, auth.nonce, result, fresh);
          if (fresh.blockHash !== info.proof.block_hash || fresh.blockNumber !== info.proof.block_number)
            return fail(503,'settlement_invalid');
        }
        if (!await allowed()) return fail(403,'policy_denied');
        receipt_id = paymentId;
        res.setHeader('PAYMENT-RESPONSE',encode(result));
        return respond(200,body);
      } finally {
        busy.delete(quote_id); busy.delete(paymentId);
      }
    }
    run().catch(() => {
      if (!res.headersSent && !res.destroyed) fail(503,'reconciliation_required');
    });
  });
  server.receiptPublicKey = issuerKeys.publicKey;
  server.once('close', () => db.close());
  return server;
}
