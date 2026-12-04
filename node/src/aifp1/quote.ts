/** /v1/quote: requesting and validating signed quotes. */
import { randomBytes } from "node:crypto";
import { parseUnits } from "viem";
import { paymentChain, paymentStableAsset } from "../config/paymentChains.js";
import { validateV14SettlementCall, type V14SettlementCall } from "../settlement/evm.js";
import { protocolFeeUnits } from "../config/feeBps.js";
import { settlementHttp } from "../lib/settlementHttp.js";
import type { SolanaNetwork } from "../generated/solanaV14Deployments.generated.js";
import { reportingHeaders } from "../agent/base.js";
import { SDK_USER_AGENT } from "../config/version.js";
import { Aifp1ActiveReceiptError, Aifp1QuoteError, Aifp1SettlementUnsupportedError } from "./errors.js";
import { sleep } from "../lib/sleep.js";
import { Aifp1Deps, Aifp1FetchOptions, Aifp1V14Chain, emitFlowEvent, refusalEvent } from "./options.js";
import { requireFeeBps } from "./settle.js";
import { Aifp1Quote } from "./types.js";

// ── /v1/quote ─────────────────────────────────────────────────────────────

/** Trusted input only: neither a quote nor a receipt may choose a payment chain. */
export function authorizedV14Chain(chain: Aifp1V14Chain | undefined): Aifp1V14Chain {
  if (chain === undefined) return "polygon";
  if (!paymentChain(chain)) throw new Aifp1QuoteError(`unsupported v1.4 chain "${chain}"`);
  return chain;
}

/** Native by default; stablecoin symbols must be pinned for the selected chain.
 * On a stablecoinOnly chain the native symbol names the token, never msg.value.
 * On a noNativePayment chain the native token pays gas only. */
export function pinnedStableAsset(asset: string | undefined, chain: Aifp1V14Chain): string | null {
  const descriptor = paymentChain(chain)!;
  const noNative = descriptor.noNativePayment === true;
  if (asset === undefined) {
    if (!descriptor.stablecoinOnly && !noNative) return null;
    throw new Aifp1QuoteError(`${descriptor.label} has no native payment; set v14.asset to a pinned stablecoin`);
  }
  if (noNative && asset === descriptor.native) {
    throw new Aifp1QuoteError(
      `${descriptor.label} has no native payment: ${descriptor.native} has no USD price to check a quote against; set v14.asset to a pinned stablecoin`
    );
  }
  if (!descriptor.stablecoinOnly && asset === descriptor.native) return null;
  const pinned = paymentStableAsset(chain, asset);
  if (!pinned) {
    throw new Aifp1QuoteError(`v14.asset "${asset}" is not a stablecoin pinned for ${chain} v1.4`);
  }
  return pinned.symbol;
}

/**
 * Check a v1.4 stablecoin quote before any budget is reserved. A token quote
 * has no FX to cross-check, so the binding is exact instead: the signed gross
 * equals the pinned-decimal conversion of the stated USD micro-dollars;
 * optional token metadata is checked in exact token units; the approval is for
 * exactly that gross; and the quote accepts nothing else.
 */
export function validateStableV14Quote(
  quote: Aifp1Quote,
  asset: string,
  payer: `0x${string}`,
  quoteExpiryMs: number,
  chain: Aifp1V14Chain
): void {
  const call = quote.settlement_call;
  if (!call || call.splitter_version !== "1.4") {
    throw new Aifp1SettlementUnsupportedError("a stablecoin purchase requires a signed v1.4 quote; no legacy fallback");
  }
  const signed = call as V14SettlementCall;
  validateV14SettlementCall(signed, { orderId: quote.quote_id, payer });
  const pin = paymentStableAsset(chain, asset);
  const token = pin?.address;
  const merchant = quote.pay_to[chain] ?? quote.pay_to.evm;
  const q = signed.args.quote;
  let micro: bigint;
  try {
    if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(String(quote.amount))) throw new Error("non-exact USD amount");
    micro = parseUnits(String(quote.amount), 6);
  } catch {
    throw new Aifp1QuoteError(`quote ${quote.quote_id} has an unusable amount "${quote.amount}"`);
  }
  const units = quote.settlement?.total_units;
  const gross = pin ? micro * 10n ** BigInt(pin.decimals - 6) : 0n;
  const metadata = quote.token_settlement;
  // Split the actual token gross, not the rounded legacy micro-dollar legs.
  const treasury = protocolFeeUnits(gross, requireFeeBps(quote));
  if (
    (pin?.decimals === 18 && metadata === undefined) ||
    (metadata !== undefined &&
      (!metadata ||
        typeof metadata !== "object" ||
        metadata.asset !== asset ||
        metadata.token?.toLowerCase() !== token?.toLowerCase() ||
        metadata.decimals !== pin?.decimals ||
        metadata.settlement_semantics !== "gross-inclusive" ||
        metadata.total_units !== String(gross) ||
        metadata.merchant_units !== String(gross - treasury) ||
        metadata.protocol_fee_units !== String(treasury) ||
        metadata.creator_units !== "0"))
  )
    throw new Aifp1QuoteError("token_settlement disagrees with pinned token, decimals or exact gross-inclusive split");
  if (
    signed.chain !== chain ||
    signed.asset !== asset ||
    signed.route !== "merchant-aifp1" ||
    !token ||
    q.token.toLowerCase() !== token.toLowerCase() ||
    quote.accepted_chains.length !== 1 ||
    quote.accepted_chains[0] !== chain ||
    !merchant ||
    q.merchant.toLowerCase() !== merchant.toLowerCase() ||
    quote.native_settlement !== undefined ||
    quote.accepted_assets.length !== 1 ||
    quote.accepted_assets[0] !== asset ||
    units === undefined ||
    units !== String(micro) ||
    q.grossAmount !== String(gross) ||
    gross >= 2n ** 256n ||
    micro <= 0n ||
    !signed.approval ||
    signed.approval.token.toLowerCase() !== token.toLowerCase() ||
    signed.approval.spender.toLowerCase() !== signed.contract.toLowerCase() ||
    String(signed.approval.amount) !== q.grossAmount ||
    BigInt(q.validUntil) !== BigInt(Math.floor(quoteExpiryMs / 1000))
  ) {
    throw new Aifp1QuoteError(
      "signed v1.4 stablecoin call disagrees with the requested asset, merchant, amount, approval or expiry"
    );
  }
}

export async function requestQuote(
  deps: Aifp1Deps,
  apiBase: string,
  body: Record<string, unknown> | string,
  timeoutMs?: number,
  onRefusal?: (status: number, detail: Record<string, unknown> | null) => Promise<void>,
  reportingToken?: string,
  onFlowEvent?: Aifp1FetchOptions["onFlowEvent"]
): Promise<Aifp1Quote> {
  let r: Response;
  let text: string;
  try {
    ({ response: r, text } = await settlementHttp(
      deps.fetchImpl,
      `${apiBase}/v1/quote`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "User-Agent": SDK_USER_AGENT,
          "AIFP-Agent-Id": deps.agentId,
          ...(deps.framework ? { "AIFP-Agent-Framework": deps.framework } : {}),
          ...reportingHeaders(reportingToken, `${apiBase}/v1/quote`),
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
      timeoutMs
    ));
  } catch (e) {
    throw new Aifp1QuoteError(`POST ${apiBase}/v1/quote failed: ${(e as Error).message}`);
  }
  if (!r.ok) {
    emitFlowEvent(onFlowEvent, refusalEvent("quote_refused", r.status, text));
    let detail = null;
    try {
      detail = JSON.parse(text);
    } catch {
      /* Unknown response keeps the admission. */
    }
    await onRefusal?.(r.status, detail);
    // The server's own detail is the useful part — a scope refused for a
    // non-flat-rated tier, a batch under the minimum, an owner policy — and
    // none of that is guessable from the status alone.
    throw new Aifp1QuoteError(`POST /v1/quote → ${r.status}: ${text.slice(0, 400)}`);
  }
  let quote: Aifp1Quote;
  try {
    quote = JSON.parse(text) as Aifp1Quote;
  } catch {
    throw new Aifp1QuoteError(`POST /v1/quote → 200 but not JSON: ${text.slice(0, 200)}`);
  }
  const active = quote as unknown as Record<string, unknown>;
  if (active.active_receipt === true && typeof active.receipt_id === "string" && /^rcpt_/.test(active.receipt_id)) {
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    throw new Aifp1ActiveReceiptError(
      active.receipt_id,
      str(active.tx_ref),
      str(active.chain),
      str(active.merchant_id),
      str(active.resource),
      str(active.settled_at)
    );
  }
  if (!quote.quote_id) {
    throw new Aifp1QuoteError(`POST /v1/quote → 200 without a quote_id: ${text.slice(0, 200)}`);
  }
  return quote;
}

/** A signed nonce reserves budget: resend the same bytes when uncertain; re-sign only an expired one, once. */
export async function requestEvmQuote(
  deps: Aifp1Deps,
  apiBase: string,
  body: Record<string, unknown>,
  issuer: string,
  timeoutMs?: number,
  reportingToken?: string,
  onFlowEvent?: Aifp1FetchOptions["onFlowEvent"]
): Promise<Aifp1Quote> {
  const signed = async () => {
    const auth = {
      payer: deps.payerAddress.toLowerCase(),
      nonce: randomBytes(32).toString("hex"),
      expires_at: Math.floor(Date.now() / 1000) + 240,
    };
    const signature = await deps.signPaymentAuthorization(evmQuoteAuthorizationMessage(body, auth, issuer));
    return JSON.stringify({ ...body, quote_authorization: { ...auth, signature } });
  };
  let request = await signed();
  let resigned = false;
  for (let attempt = 1; ; attempt++) {
    const refusal: { status?: number; detail?: Record<string, unknown> | null } = {};
    try {
      return await requestQuote(
        deps,
        apiBase,
        request,
        timeoutMs,
        async (status, detail) => {
          refusal.status = status;
          refusal.detail = detail;
        },
        reportingToken,
        onFlowEvent
      );
    } catch (e) {
      if (e instanceof Aifp1ActiveReceiptError) throw e;
      if (refusal.status === 410 && refusal.detail?.reason === "evm_quote_authorization_expired" && !resigned) {
        resigned = true;
        request = await signed();
        continue;
      }
      if ((refusal.status !== undefined && refusal.status < 500) || attempt >= 3) throw e;
      await sleep(250 * attempt);
    }
  }
}

/** The statement an EVM payer signs for /v1/quote, byte for byte as the backend rebuilds it. */
export function evmQuoteAuthorizationMessage(
  body: Record<string, unknown>,
  auth: { payer: string; nonce: string; expires_at: number },
  issuer: string
): string {
  return JSON.stringify([
    "AiFinPay EVM quote authorization v1",
    issuer,
    body.merchant_id,
    body.resource ?? null,
    body.tier ?? "standard",
    body.requests ?? null,
    body.units ?? null,
    body.currency ?? "USD",
    body.scope ?? "exact",
    body.settlement_chain ?? null,
    body.settlement_version ?? null,
    body.asset ?? null,
    body.force ?? false,
    auth.payer,
    auth.nonce,
    auth.expires_at,
  ]);
}

/** Sign only this locally constructed request; a server cannot choose the
 * ownership statement. Retry the same body/nonce after an uncertain response. */
export function solanaQuoteAuthorizationMessage(
  body: Record<string, unknown>,
  auth: {
    network: SolanaNetwork;
    network_mode: "live" | "test";
    payer: string;
    nonce: string;
    expires_at: number;
  },
  issuer: string
): string {
  return JSON.stringify([
    "AiFinPay quote authorization v1",
    issuer,
    auth.network,
    auth.network_mode,
    body.merchant_id,
    body.resource ?? null,
    body.tier ?? "standard",
    body.requests ?? null,
    body.units ?? null,
    body.currency ?? "USD",
    body.scope ?? "exact",
    "solana",
    body.asset ?? "SOL",
    auth.payer,
    auth.nonce,
    auth.expires_at,
  ]);
}
