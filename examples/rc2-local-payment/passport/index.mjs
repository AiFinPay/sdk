// Opt-in policy adapter for the loopback example. No changes to the x402 wire format.
// The merchant resolves current registry data and an authenticated approval out of band.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { verifyAgentPassportIssuerSignature } from '../../../node/dist/agent/passport.js';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const amount = (value) =>
  typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 2n ** 256n;
const hexAddress = (value) => typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value);
const addressEqual = (a, b) => hexAddress(a) && hexAddress(b) && a.toLowerCase() === b.toLowerCase();
const current = (expiry, now) => Number.isSafeInteger(expiry) && expiry > now;

function signedBy(key, bytes, signature) {
  if (typeof signature !== 'string' || signature.length !== 88) return false;
  const decoded = Buffer.from(signature, 'base64');
  return (
    key.type === 'public' &&
    key.asymmetricKeyType === 'ed25519' &&
    decoded.length === 64 &&
    decoded.toString('base64') === signature &&
    verify(null, Buffer.from(bytes), key, decoded)
  );
}

// These are local approval records, never x402 extensions or a portable passport.
export function grantMessage(g) {
  return JSON.stringify([
    'RC2 local owner grant',
    g.id,
    g.action,
    g.agentId,
    g.passportVersion,
    g.holder,
    g.merchantId,
    g.resource,
    g.networkName,
    g.network,
    g.payer,
    g.asset,
    g.payTo,
    g.perCall,
    g.budget,
    g.expires,
  ]);
}

export function holderMessage(g, payment, expires) {
  return JSON.stringify([
    'RC2 local holder approval',
    sha(grantMessage(g)),
    payment.paymentId,
    payment.amount,
    expires,
  ]);
}

/** The resolver must use a trusted source for the *current* passport and unrevoked grant.
 * Owner public key comes from independently authenticated merchant configuration.
 * Keep the same database across restarts. Unknown outcomes remain reserved.
 */
export function createPassportPolicy({ issuerPublicKeyB64, ownerPublicKey, resolve, dbPath }) {
  if (
    typeof resolve !== 'function' ||
    !dbPath ||
    !issuerPublicKeyB64 ||
    ownerPublicKey?.type !== 'public' ||
    ownerPublicKey.asymmetricKeyType !== 'ed25519' ||
    ownerPublicKey.export({ type: 'spki', format: 'der' }).toString('base64') === issuerPublicKeyB64
  ) {
    throw new TypeError('Require independent trust pins, current resolver and budget database');
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS rc2_passport_grants(
      id TEXT PRIMARY KEY, commitment TEXT NOT NULL, remaining TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rc2_passport_holds(
      payment TEXT PRIMARY KEY, id TEXT NOT NULL, amount TEXT NOT NULL
    );
  `);

  function reserve(g, paymentId, value) {
    const id = sha(g.id);
    const commitment = sha(grantMessage(g));
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT OR IGNORE INTO rc2_passport_grants VALUES(?,?,?)').run(id, commitment, g.budget);
      const budget = db.prepare('SELECT * FROM rc2_passport_grants WHERE id=?').get(id);
      const hold = db.prepare('SELECT * FROM rc2_passport_holds WHERE payment=?').get(paymentId);
      if (budget.commitment !== commitment || (hold && (hold.id !== id || hold.amount !== value)))
        return false;
      if (!hold) {
        const next = BigInt(budget.remaining) - BigInt(value);
        if (next < 0n) return false;
        db.prepare('INSERT INTO rc2_passport_holds VALUES(?,?,?)').run(paymentId, id, value);
        db.prepare('UPDATE rc2_passport_grants SET remaining=? WHERE id=?').run(String(next), id);
      }
      db.exec('COMMIT');
      return true;
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  }

  async function authorize(ctx) {
    // Lookup on each check, including receipt retries. The client cannot supply registry state.
    const record = await resolve(ctx);
    if (!record || record.revoked !== false) return false;
    const { passport: p, grant: g, ownerSignature, holderSignature, expires } = record;
    const now = Math.floor(Date.now() / 1000);
    if (
      !g ||
      !p ||
      p.schema !== 'aifp3.passport.vnext.2' ||
      p.status !== 'active' ||
      !verifyAgentPassportIssuerSignature(p, issuerPublicKeyB64) ||
      p.agent_id !== g.agentId ||
      p.version !== g.passportVersion ||
      p.holder_public_key !== g.holder ||
      !current(g.expires, now) ||
      !current(expires, now) ||
      expires > g.expires ||
      expires > now + 300 ||
      g.action !== 'pay' ||
      typeof g.id !== 'string' ||
      !g.id ||
      g.merchantId !== ctx.merchantId ||
      g.resource !== ctx.resource ||
      g.network !== ctx.network ||
      ctx.network !== 'eip155:31337' ||
      !addressEqual(g.payer, ctx.payer) ||
      !addressEqual(g.payTo, ctx.payTo) ||
      !addressEqual(g.asset, ctx.asset) ||
      !amount(ctx.amount) ||
      !amount(g.perCall) ||
      !amount(g.budget) ||
      BigInt(ctx.amount) > BigInt(g.perCall) ||
      !/^0x[0-9a-f]{64}$/.test(ctx.paymentId) ||
      !signedBy(ownerPublicKey, grantMessage(g), ownerSignature)
    )
      return false;
    const wallets = p.wallets.filter(
      (w) =>
        w.network === g.networkName &&
        w.chain_ref === ctx.network &&
        w.chain_family === 'evm' &&
        addressEqual(w.address, ctx.payer),
    );
    if (wallets.length !== 1 || wallets[0].status !== 'active' || wallets[0].verified_at > now) return false;
    const holder = createPublicKey({ key: Buffer.from(g.holder, 'base64'), format: 'der', type: 'spki' });
    if (
      g.holder === issuerPublicKeyB64 ||
      holder.equals(ownerPublicKey) ||
      holder.export({ type: 'spki', format: 'der' }).toString('base64') !== g.holder ||
      !signedBy(holder, holderMessage(g, ctx, expires), holderSignature)
    )
      return false;
    return reserve(g, ctx.paymentId, ctx.amount);
  }
  return { authorize, close: () => db.close() };
}
