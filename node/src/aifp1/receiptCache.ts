/** In-memory cache of AIFP-1 receipts. */
import { Aifp1MerchantPinStore, MemoryMerchantPinStore } from "./merchantPins.js";
import { readPath, readResource, sameAccount, scopeCovers } from "./scope.js";
import { Aifp1Scope } from "./types.js";

// ── Receipt cache ─────────────────────────────────────────────────────────

export interface Aifp1CachedReceipt {
  /** The gate refused another case of this spelling, so it reads case literally. */
  literalCase?: boolean;
  /** origin + slug, as parseGatewayUrl() computes it. */
  site: string;
  merchantId: string;
  receiptId: string;
  /** The bearer JWT. Never log this. */
  jwt: string;
  scope: Aifp1Scope;
  resource: string;
  unitQuota: number;
  /** Billing units we believe are left. Corrected from AIFP-Quota-Remaining. */
  remaining: number;
  /** JWT expiry, ms epoch. */
  expiresAt: number;
  amountUsd: number;
  /** The account that paid: a gate refuses this batch from any other. */
  payer?: string;
}

/**
 * How close to expiry a receipt is still worth sending.
 *
 * A JWT that expires while the request is in flight comes back as a 402 with
 * `receipt expired`, which costs a round-trip and, worse, looks exactly like
 * an exhausted batch — so the client would re-quote and pay for a batch it
 * still had. Ten seconds of margin is cheap insurance against clock skew.
 */
const EXPIRY_MARGIN_MS = 10_000;

/**
 * The receipts this agent holds, and the rules for spending them.
 *
 * In-memory and per-agent-instance: a receipt is a bearer credential, and
 * writing one to disk by default would be a bigger decision than a cache
 * deserves. An agent that wants batches to survive a restart can hold the
 * entries itself (they are plain data) and re-seed a cache.
 *
 * `merchantPins` is not a credential, and a pin a restart forgets protects
 * nothing, so AiFinPayAgent backs it with files; a bare cache keeps it in memory.
 */
export class Aifp1ReceiptCache {
  private readonly entries: Aifp1CachedReceipt[] = [];

  constructor(readonly merchantPins: Aifp1MerchantPinStore = new MemoryMerchantPinStore()) {}

  /**
   * Batch purchases in flight, keyed by site.
   *
   * The cache is empty between deciding to buy and the receipt arriving, so
   * ten workers sharing one agent all missed, all got a 402, and all settled
   * their own batch — ten on-chain payments and ten minimum charges where one
   * would have covered every worker. It recurred at each quota boundary, so
   * the more traffic an agent had the more it overpaid.
   *
   * Second and later callers await the first purchase, then re-check the
   * cache: whoever wins buys a batch wide enough that the rest find it
   * covering their path too. If it does not cover them (a different prefix)
   * they fall through and buy their own, which is correct — that is a
   * different batch, not a duplicate.
   */
  private readonly inflight = new Map<string, Promise<unknown>>();

  /** Run `buy` for `site`, or await the purchase already running for it. */
  async coalesce<T>(site: string, buy: () => Promise<T>): Promise<T | "retry"> {
    const running = this.inflight.get(site);
    if (running) {
      // The winner may already have paid. Share its failure and recovery
      // context; swallowing it would let every waiter buy another batch.
      await running;
      return "retry";
    }
    const p = buy().finally(() => {
      this.inflight.delete(site);
    });
    this.inflight.set(site, p);
    return p;
  }

  /**
   * The receipt to send for this request, if we hold one.
   *
   * Three conditions, all necessary:
   *   • same merchant — a receipt's `aud` is the merchant id, so sending one
   *     elsewhere is at best a 403 and at worst paying the wrong party;
   *   • the scope covers the path — the same test the gateway will apply;
   *   • quota left and not expired.
   *
   * `remaining > 0` rather than `remaining >= weight`: we only learn a route's
   * weight from a 402 refusing it, so the weight of a path we have not been
   * refused on is genuinely unknown here. The gateway's meter is authoritative
   * and answers 402 "quota exhausted" when the batch cannot cover the call —
   * at which point we re-quote. Guessing a weight would only add a way to be
   * wrong in the direction of not spending a batch we own.
   */
  find(site: string, restPath: string, merchantId?: string, payer?: string): Aifp1CachedReceipt | undefined {
    const now = Date.now();
    const asked = readPath(restPath);
    const literal = readPath(restPath, { literalCase: true });
    return this.entries.find(
      (e) =>
        e.site === site &&
        (merchantId === undefined || e.merchantId === merchantId) &&
        (payer === undefined || e.payer === undefined || sameAccount(e.payer, payer)) &&
        e.remaining > 0 &&
        e.expiresAt - EXPIRY_MARGIN_MS > now &&
        (e.literalCase
          ? scopeCovers(e.scope, readResource(e.resource, { literalCase: true }), literal)
          : scopeCovers(e.scope, readResource(e.resource), asked))
    );
  }

  put(entry: Aifp1CachedReceipt): void {
    this.entries.push(entry);
  }

  /** The gateway's own count wins over ours — it is the one doing the metering. */
  noteQuotaRemaining(entry: Aifp1CachedReceipt, remaining: number): void {
    if (Number.isFinite(remaining)) entry.remaining = Math.max(0, remaining);
  }

  evict(entry: Aifp1CachedReceipt): void {
    const i = this.entries.indexOf(entry);
    if (i >= 0) this.entries.splice(i, 1);
  }

  /** Everything we still hold, expired entries dropped. Plain data, copyable. */
  list(): Aifp1CachedReceipt[] {
    const now = Date.now();
    return this.entries.filter((e) => e.expiresAt > now);
  }

  /**
   * Redacted view for dashboards and MCP tools: everything except the bearer
   * `jwt` (a credential — only the paying agent holds it). Safe to log.
   */
  summary(): Omit<Aifp1CachedReceipt, "jwt">[] {
    return this.list().map(({ jwt: _jwt, ...rest }) => rest);
  }

  get size(): number {
    return this.entries.length;
  }
}
