// AIFP-2 0.1's closed receipt schema is carried unchanged. The signature
// also binds the proof sidecar, including wallet, finality and audience.
import { createHash, sign, verify } from 'node:crypto';
import { canonicalRequestHash } from '../../exa-x402-bridge/request-binding.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const keyId = key => sha(key.export({ format: 'der', type: 'spki' }));
const requestDigest = url => canonicalRequestHash({ method: 'GET', path: url });
const signingBytes = (receipt, proof) => Buffer.from(canonicalRequestHash({
  method: 'GET', path: receipt.resource, body: { receipt, proof, purpose: 'AIFP-2 receipt 0.1' },
}), 'hex');
const word = /^0x[0-9a-f]{64}$/i;
const address = /^0x[0-9a-f]{40}$/i;
export const receiptSeconds = 300;

export function paymentIdFor({network, asset}, {from, nonce}) {
  return '0x' + sha(JSON.stringify([network, asset.toLowerCase(), from.toLowerCase(), nonce.toLowerCase()]));
}

export function issueReceipt(context, finality, body, keys) {
  const {resource, merchantId, payer, transaction, network, asset, payTo, amount, paymentId} = context;
  const now = Date.now();
  const receipt = {
    protocol: 'AIFP-2', version: '0.1', payment_id: paymentId, resource: 'GET ' + resource,
    network, asset, amount_atomic: amount, pay_to: payTo, settlement_ref: transaction,
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + receiptSeconds * 1000).toISOString(),
    issuer: new URL(resource).origin, kid: keyId(keys.publicKey),
  };
  const proof = {
    payer, audience: merchantId, fee_bps: 0, request_digest: requestDigest(resource),
    response_sha256: sha(body), block_hash: finality.blockHash, block_number: finality.blockNumber,
    confirmations: finality.confirmations,
  };
  receipt.signature = sign(null, signingBytes(receipt, proof), keys.privateKey).toString('base64');
  return {receipt, proof};
}

/** Public key and expected payment context must come from trusted callers. */
export function verifyReceipt(info, publicKey, context) {
  try {
    const {resource, merchantId, payer, transaction, network, asset, payTo, amount, paymentId, body} = context;
    const {receipt: {signature, ...r}, proof: p} = info;
    const now = Date.now();
    const created = Date.parse(r.issued_at);
    const expires = Date.parse(r.expires_at);
    return publicKey.asymmetricKeyType === 'ed25519' && publicKey.type === 'public'
      && r.protocol === 'AIFP-2' && r.version === '0.1' && r.kid === keyId(publicKey)
      && r.issuer === new URL(resource).origin && r.resource === 'GET ' + resource
      && p.audience === merchantId && p.request_digest === requestDigest(resource) && p.fee_bps === 0
      && word.test(paymentId) && r.payment_id === paymentId && word.test(transaction) && r.settlement_ref === transaction
      && r.network === network && address.test(asset) && r.asset.toLowerCase() === asset.toLowerCase()
      && address.test(payTo) && r.pay_to.toLowerCase() === payTo.toLowerCase() && r.amount_atomic === amount
      && address.test(payer) && p.payer.toLowerCase() === payer.toLowerCase()
      && word.test(p.block_hash) && /^[0-9]+$/.test(p.block_number)
      && Number.isSafeInteger(p.confirmations) && p.confirmations >= 2
      && created <= now && now < expires && expires - created === receiptSeconds * 1000
      && (body === undefined || p.response_sha256 === sha(body))
      && typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(signature)
      && verify(null, signingBytes(r, p), publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}
