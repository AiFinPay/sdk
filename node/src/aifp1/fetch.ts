// ──────────────────────────────────────────────────────────────────────────
// AIFP-1 client — paying a merchant paywall at gateway.aifinpay.io.
//
// The SDK could already pay a *bridge* (the x402 / pay_matic 402 handled inside
// AiFinPayAgent.call()), but not a *merchant paywall*. Those are different
// protocols with different money shapes, and only the second one is what a
// merchant switches on when they put their site behind AiFinPay:
//
//   GET https://gateway.aifinpay.io/{slug}/some/path
//     → 402 {error:"AIFP-402", protocol:"AIFP-1", merchant_id, resource,
//            unit_weight, how_to_pay[], scopes{}}          (routes/gateway.js)
//     → POST /v1/quote  → a binding quote                  (routes/aifp.js)
//     → settle the quote on-chain yourself, order_id = quote_id
//     → POST /v1/pay    → an Ed25519 JWT receipt
//     → retry with `AIFP-Receipt: <jwt>`
//
// THE PART THAT MATTERS: a receipt is a prepaid BATCH, not a ticket.
//
// It carries `unit_quota` billing units and each call spends the weight of the
// route it hits (routes/gateway.js meters `aifp:used:<receipt_id>` by the
// weight from the merchant's own registry). Every batch has a server-side
// minimum (aifp/pricing.js MIN_BATCH_UNITS) and settling costs gas on top, so a
// client that quotes-settles-pays per request pays that minimum plus a chain
// transaction for every page view. Reuse is not an optimisation here; it is the
// difference between a payable site and an unpayable one.
//
// So this module keeps receipts and spends them down: it matches on merchant +
// scope, tracks the quota the gateway reports back in `AIFP-Quota-Remaining`,
// and only re-quotes when the batch is genuinely spent or expired.
//
// Deliberately a free function over a `deps` bag rather than a method: the
// money-moving step (settleSplitterNative) and the budget ledger live on
// AiFinPayAgent, but nothing else here does, and a test should be able to drive
// the whole protocol without an RPC endpoint.
// ──────────────────────────────────────────────────────────────────────────
import { createHash, createPublicKey, randomBytes, verify as verifySignature } from "node:crypto";
import bs58 from "bs58";
import { keccak256, parseUnits, zeroAddress } from "viem";
import { paymentChain } from "../config/paymentChains.js";
import { validateV14SettlementCall, V14SettlementError, type V14SettlementCall } from "../settlement/evm.js";
import { protocolFeeUnits } from "../config/feeBps.js";
import { SettlementConfirmationPendingError } from "../settlement/errors.js";
import type { SpendLedgerBinding, QuoteAdmission } from "../agent/spendLedger.js";
import {
  authorizedSolanaV14Inventory,
  solanaStableMint,
  solanaLamportCostUsd,
  SolanaV14Error,
  type SolanaV14SettlementCall,
  type SolanaV14Plan,
} from "../settlement/solana.js";
import { accountV14CostUsd, type AccountV14Plan } from "../settlement/account/execute.js";
import { authorizedAccountV14Pin, validAccountV14Payer, validateAccountV14Quote } from "../settlement/account/quote.js";
import { SDK_USER_AGENT } from "../config/version.js";
import {
  Aifp1Error,
  Aifp1GatewayRetiredError,
  Aifp1MerchantChangedError,
  Aifp1PayError,
  Aifp1QuoteError,
  Aifp1ReceiptRejectedError,
  Aifp1SettlementUnsupportedError,
} from "./errors.js";
import {
  Aifp1Deps,
  Aifp1FetchOptions,
  DEFAULT_API_BASE,
  defaultUnitsFor,
  emitFlowEvent,
  resolveScope,
} from "./options.js";
import { submitPayment, trustedPaymentIssuer } from "./pay.js";
import {
  authorizedV14Chain,
  pinnedStableAsset,
  requestEvmQuote,
  requestQuote,
  solanaQuoteAuthorizationMessage,
  validateStableV14Quote,
} from "./quote.js";
import { Aifp1CachedReceipt } from "./receiptCache.js";
import { Aifp1EvmPaymentRecovery, Aifp1SettlementChain, paymentBudgetBinding } from "./recovery.js";
import {
  DEFAULT_GATEWAY_ORIGINS,
  challengeCovers,
  jwtExpiryMs,
  parseGatewayUrl,
  readPath,
  readResource,
  scopeCovers,
} from "./scope.js";
import {
  requireFeeBps,
  settleAccountBatch,
  settleSolanaBatch,
  validateCanonicalQuoteEconomics,
  validateSolanaQuote,
} from "./settle.js";
import { Aifp1Challenge, Aifp1EvmNativeSettlement, Aifp1PayResult, Aifp1Quote } from "./types.js";

/** Is this response the AIFP-1 paywall asking for money? */
function isAifp1Challenge(body: unknown): body is Aifp1Challenge {
  const b = body as Partial<Aifp1Challenge> | null;
  return !!b && b.protocol === "AIFP-1" && typeof b.merchant_id === "string" && typeof b.resource === "string";
}

/** Billing units the gateway says are left, or null when it did not say. */
function quotaRemaining(resp: Response): number | null {
  const raw = resp.headers.get("AIFP-Quota-Remaining");
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

/**
 * Fetch a gateway URL, paying the AIFP-1 paywall if it asks.
 *
 * Returns the merchant's response. Returns null only when a budget cap was hit
 * and `on_limit_exceeded` is "skip" — the same contract AiFinPayAgent.call()
 * already has.
 */
export async function aifp1Fetch(
  deps: Aifp1Deps,
  url: string,
  init: RequestInit = {},
  opts: Aifp1FetchOptions = {}
): Promise<Response | null> {
  if (opts.maxAmountUsd !== undefined && (!Number.isFinite(opts.maxAmountUsd) || opts.maxAmountUsd < 0)) {
    throw new Aifp1QuoteError("maxAmountUsd must be nonnegative and finite");
  }
  if ([opts.v14, opts.solanaV14, opts.accountV14].filter(Boolean).length > 1)
    throw new Aifp1QuoteError("Only one payment family may be authorized");
  if (
    opts.expectedMerchantId !== undefined &&
    (typeof opts.expectedMerchantId !== "string" || !opts.expectedMerchantId)
  )
    throw new Aifp1QuoteError("expectedMerchantId must be a non-empty merchant id");
  const sol = opts.solanaV14;
  const evmChain = authorizedV14Chain(opts.v14?.chain);
  const acct = opts.accountV14;
  const chain: Aifp1SettlementChain = sol ? "solana" : acct ? acct.family : evmChain;
  const solDeployment = sol ? authorizedSolanaV14Inventory(sol.environment, sol.network) : undefined;
  if (sol && (typeof sol.maxFeeLamports !== "bigint" || sol.maxFeeLamports <= 0n))
    throw new Aifp1QuoteError("Explicit positive Solana fee plus rent budget required");
  const acctPin = acct ? authorizedAccountV14Pin(acct.family, acct.environment, acct.network) : undefined;
  if (acct && (typeof acct.maxFeeUnits !== "bigint" || acct.maxFeeUnits <= 0n))
    throw new Aifp1QuoteError("Explicit positive account chain fee budget required");
  if (acct && typeof acct.onPrepared !== "function")
    throw new Aifp1QuoteError("Account chain payments require a durable onPrepared journal");
  const nativeAsset = sol ? "SOL" : acctPin ? acctPin.asset : paymentChain(evmChain)!.native;
  const direct = opts.resourcePathMode === "direct";
  const parsed = parseGatewayUrl(url, opts.gatewayOrigins ?? DEFAULT_GATEWAY_ORIGINS, opts.resourcePathMode);
  let site = parsed.site;
  const restPath = parsed.restPath;
  let directMerchant: string | undefined;

  // A paid flow sends the request twice, so the body has to survive being sent
  // twice. A stream cannot, and finding that out after paying would mean money
  // moved for a request that can no longer be made.
  if (
    init.body !== undefined &&
    init.body !== null &&
    typeof init.body === "object" &&
    typeof (init.body as { getReader?: unknown }).getReader === "function"
  ) {
    throw new Aifp1Error(
      "aifp1Fetch cannot use a stream body: a paywalled request is sent twice " +
        "(once to learn the price, once with the receipt) and a stream can only " +
        "be read once. Pass a string, Buffer, or URLSearchParams."
    );
  }

  const send = (receiptJwt?: string): Promise<Response> => {
    // new Headers() rather than a spread: RequestInit.headers is legally a
    // Headers instance or an array of pairs, and spreading either yields {} —
    // silently dropping every header the caller set, including their auth.
    const headers = new Headers(init.headers);
    // Reporting capability cannot ride to a partner/gateway or a redirect.
    headers.delete("AIFP-Reporting-Token");
    headers.set("AIFP-Agent-Id", deps.agentId);
    if (deps.framework) headers.set("AIFP-Agent-Framework", deps.framework);
    const callerAgent = headers.get("User-Agent");
    if (!callerAgent) headers.set("User-Agent", SDK_USER_AGENT);
    else if (!callerAgent.split(/\s+/).includes(SDK_USER_AGENT))
      headers.set("User-Agent", `${callerAgent} ${SDK_USER_AGENT}`);
    if (direct) headers.delete("AIFP-Receipt");
    if (receiptJwt) {
      headers.set("AIFP-Receipt", receiptJwt);
      // A receipt is bound to the account that paid, whatever this agent calls itself.
      headers.set("AIFP-Agent-Id", deps.payerAddress);
    }
    return deps.fetchImpl(url, {
      ...init,
      headers,
      // The receipt is a bearer token. fetch follows redirects by default and
      // only strips authorization/cookie/host on a cross-origin hop — a custom
      // header rides along, so one 302 from a merchant upstream would hand the
      // batch to another host. All initial probes also stop here: a redirect must
      // not turn an untrusted origin's 402 into an authorized purchase.
      redirect: "manual",
    });
  };

  // 1. Spend a batch we already own, if one covers this path.
  let held = direct ? undefined : deps.cache.find(site, restPath, undefined, deps.payerAddress);
  let resp = await send(held?.jwt);
  if (direct && resp.status === 402) {
    // A direct origin can serve several merchants. Learn this resource's
    // merchant before attaching a bearer receipt, even for a cached batch.
    const probe = await resp
      .clone()
      .json()
      .catch(() => null);
    if (isAifp1Challenge(probe)) {
      // The resource may be the merchant's pattern ("/movies/*") rather than
      // the URL, but it must cover the URL: never buy a batch for a path other
      // than the one that refused us.
      if (!challengeCovers(probe.resource, restPath)) {
        throw new Aifp1QuoteError("direct AIFP-1 challenge resource must cover the full URL pathname");
      }
      directMerchant = probe.merchant_id;
      site = `direct:${JSON.stringify([site, directMerchant])}`;
      held = deps.cache.find(site, restPath, undefined, deps.payerAddress);
      if (held) resp = await send(held.jwt);
    }
  }
  emitFlowEvent(opts.onFlowEvent, { type: "receipt_cache", hit: held !== undefined });
  if (held) {
    // Absent header, not "zero left": the gateway sets AIFP-Quota-Remaining
    // only on a metered paid call, and `Number(null)` is 0 — reading it
    // unguarded would retire a full batch the first time a route was free.
    const remaining = quotaRemaining(resp);
    if (remaining !== null) deps.cache.noteQuotaRemaining(held, remaining);
  }

  // find() folds case, as a gate does by default. One set to read case literally
  // refuses another spelling, and the batch is still good for its own.
  if (
    held &&
    resp.status === 403 &&
    !scopeCovers(
      held.scope,
      readResource(held.resource, { literalCase: true }),
      readPath(restPath, { literalCase: true })
    )
  ) {
    const refusal = await resp
      .clone()
      .json()
      .catch(() => null);
    // Only a refusal about the scope: a policy block or a bad token is not cured by buying.
    if (refusal?.error === "AIFP-403" && String(refusal.detail ?? "").includes("scoped to")) {
      held.literalCase = true;
      held = undefined;
      resp = await send(undefined);
    }
  }

  if (resp.status !== 402) {
    if (resp.status === 410) {
      // gateway-routing.js: a slug its site published and no longer serves.
      // It is never handed to another site, so no retry or purchase can
      // succeed. A held batch stays — the site may take its slug back.
      const detail = await resp
        .clone()
        .json()
        .catch(() => null);
      if (detail?.error === "gateway_retired") throw new Aifp1GatewayRetiredError(site);
    }
    // Not a paywall refusal. That includes a 403, which for a receipt we sent
    // means the gateway disagreed with our coverage or our receipt is not
    // valid for this merchant. Drop it rather than keep re-sending a token the
    // server has already refused, and say so — paying again to work around a
    // coverage disagreement would settle a second batch for the same content.
    if (held && resp.status === 403) {
      // Not every 403 here is about the receipt. routes/gateway.js proxies the
      // merchant's upstream status verbatim, so hotlink protection or an
      // expired API key on their side arrives as a 403 too — and the gateway's
      // own refusals include merchant policy "block", which is checked before
      // the receipt is even read. Evicting a valid batch on any of those throws
      // away a paid receipt and settles a second one on the next call.
      //
      // The gateway labels its own answers: {"error":"AIFP-403", ...}.
      const detail = await resp
        .clone()
        .text()
        .catch(() => "");
      let ours = false;
      try {
        ours = JSON.parse(detail)?.error === "AIFP-403";
      } catch {
        /* upstream body, not ours */
      }
      if (!ours) return resp; // the merchant's 403, receipt intact

      deps.cache.evict(held);
      throw new Aifp1ReceiptRejectedError(
        `gateway refused receipt ${held.receiptId} for ${restPath} (403): ${detail.slice(0, 300)}`
      );
    }
    return resp;
  }

  // 402 — but only AIFP-1 is ours. x402 and anything else passes through
  // untouched; call() owns those flows.
  const challenge = await resp
    .clone()
    .json()
    .catch(() => null);
  if (!isAifp1Challenge(challenge)) return resp;
  if (direct && (challenge.merchant_id !== directMerchant || !challengeCovers(challenge.resource, restPath))) {
    throw new Aifp1QuoteError("direct AIFP-1 resource or merchant changed during receipt verification");
  }
  emitFlowEvent(opts.onFlowEvent, { type: "challenge_received", direct });

  // The batch we were spending is spent (or expired) — the gateway just said
  // so. Forget it before quoting the next one, or find() would keep handing
  // back a receipt that cannot pay for anything.
  if (held) deps.cache.evict(held);

  // Buying a batch, serialised per site.
  //
  // Ten workers sharing one agent used to arrive here together, all miss the
  // cache, and all settle their own batch: ten on-chain payments and ten
  // minimum charges where one covered every one of them. Losers await the
  // winner and then re-check — if the batch it bought covers their path they
  // spend it, and if it does not they buy their own, which is a different
  // batch rather than a duplicate.
  const buyBatch = async (): Promise<Response | null> => {
    // The merchant this site may be paid as: the caller's, else the one it was
    // first paid as. A direct site key already names its merchant.
    const pinned =
      direct || opts.allowMerchantChange || opts.expectedMerchantId !== undefined
        ? undefined
        : await deps.cache.merchantPins.get(site);
    const expected = opts.expectedMerchantId ?? pinned;
    if (expected !== undefined && expected !== challenge.merchant_id) {
      throw new Aifp1MerchantChangedError(site, expected, challenge.merchant_id);
    }
    if (opts.maxAmountUsd === 0)
      throw new Aifp1QuoteError("No payment budget remains; cached access can still be used");
    let validPayer = /^0x[0-9a-fA-F]{40}$/.test(deps.payerAddress || "");
    if (acct) validPayer = validAccountV14Payer(acct.family, deps.payerAddress);
    if (sol) {
      try {
        validPayer =
          bs58.decode(deps.payerAddress).length === 32 &&
          bs58.encode(bs58.decode(deps.payerAddress)) === deps.payerAddress;
      } catch {
        validPayer = false;
      }
    }
    if (typeof deps.signPaymentAuthorization !== "function" || !validPayer) {
      throw new Aifp1QuoteError("a settlement wallet signer is required to receive a payment receipt");
    }
    // 2. Quote.
    const stableAsset = acct
      ? null
      : sol
        ? sol.asset && sol.asset !== "SOL"
          ? (solanaStableMint(sol.network, sol.asset), sol.asset)
          : null
        : pinnedStableAsset(opts.v14?.asset, evmChain);
    const apiBase = (opts.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/$/, "");
    const { scope, resource } = resolveScope(opts, challenge);
    const quoteBody: Record<string, unknown> = {
      merchant_id: challenge.merchant_id,
      payer: deps.payerAddress,
      ...(resource !== undefined ? { resource } : {}),
      scope,
      units: opts.units ?? defaultUnitsFor(challenge),
      agent_id: deps.agentId,
      ...(opts.v14 || sol || acct ? { asset: stableAsset ?? nativeAsset } : {}),
      ...(sol || acct || opts.v14?.chain !== undefined ? { settlement_chain: chain } : {}),
    };
    let admission: QuoteAdmission | undefined;
    let admissionBinding: SpendLedgerBinding | undefined;
    let admissionContext: string | undefined;
    if (sol) {
      if (
        !deps.beginQuoteAdmission ||
        !deps.adoptQuoteAdmission ||
        !deps.closeQuoteAdmission ||
        !deps.quoteOwnerContext
      )
        throw new Aifp1QuoteError("Solana requires a durable quote-admission ledger and independent owner context");
      admissionBinding = {
        apiBaseUrl: apiBase,
        paymentIssuer: opts.paymentIssuer ?? DEFAULT_API_BASE,
        payer: deps.payerAddress,
        merchantId: challenge.merchant_id,
        scope,
        resource: resource ?? "*",
        networkMode: sol.network === "devnet" ? "test" : "live",
        chain: `solana:${sol.network}:${solDeployment!.programId}:${solDeployment!.idl.sha256}`,
        asset: stableAsset ?? nativeAsset,
        token: stableAsset ? solanaStableMint(sol.network, stableAsset) : "11111111111111111111111111111111",
        grossAmount: "0",
        quoteId: "quote-admission",
        quoteAdmissionVersion: "1",
        ...(deps.walletIdentity ? { walletIdentity: deps.walletIdentity } : {}),
      };
      admissionContext = JSON.stringify([
        deps.quoteOwnerContext,
        sol.environment,
        sol.network,
        solDeployment!.programId,
        solDeployment!.idl.sha256,
        sol.maxFeeLamports.toString(),
        opts.maxAmountUsd ?? null,
        new URL(url).origin,
        { ...quoteBody, units: opts.units ?? null },
      ]);
      admission = await deps.beginQuoteAdmission(admissionBinding, admissionContext, async () => {
        const authorization = {
          payer: deps.payerAddress,
          network: sol.network,
          network_mode: sol.network === "devnet" ? ("test" as const) : ("live" as const),
          nonce: randomBytes(32).toString("hex"),
          expires_at: Math.floor(Date.now() / 1000) + 240,
        };
        const statement = solanaQuoteAuthorizationMessage(
          quoteBody,
          authorization,
          opts.paymentIssuer ?? DEFAULT_API_BASE
        );
        const signature = await deps.signPaymentAuthorization(statement);
        return {
          requestBody: JSON.stringify({ ...quoteBody, quote_authorization: { ...authorization, signature } }),
          statement,
        };
      });
      // The file contains no authority to change the owner-selected request or key.
      try {
        const body = JSON.parse(admission.requestBody),
          auth = body.quote_authorization;
        const expected = { ...quoteBody, ...(opts.units === undefined ? { units: body.units } : {}) };
        const { quote_authorization: _auth, ...originalBody } = body;
        const statement = solanaQuoteAuthorizationMessage(body, auth, opts.paymentIssuer ?? DEFAULT_API_BASE);
        const publicKey = createPublicKey({
          key: Buffer.concat([
            Buffer.from("302a300506032b6570032100", "hex"),
            Buffer.from(bs58.decode(deps.payerAddress)),
          ]),
          format: "der",
          type: "spki",
        });
        if (
          admission.phase !== "pending" ||
          JSON.stringify(originalBody) !== JSON.stringify(expected) ||
          auth.payer !== deps.payerAddress ||
          auth.network !== sol.network ||
          auth.network_mode !== admissionBinding.networkMode ||
          !/^[0-9a-f]{64}$/.test(auth.nonce) ||
          !Number.isSafeInteger(auth.expires_at) ||
          auth.expires_at <= 0 ||
          !Number.isSafeInteger(body.units) ||
          body.units <= 0 ||
          statement !== admission.statement ||
          bs58.decode(auth.signature).length !== 64 ||
          bs58.encode(bs58.decode(auth.signature)) !== auth.signature ||
          !verifySignature(null, Buffer.from(statement), publicKey, bs58.decode(auth.signature))
        )
          throw new Error("binding");
      } catch {
        throw new Aifp1QuoteError("Stored quote admission does not match the exact owner-authorized request");
      }
    }
    const quote = admission?.quoteJson
      ? (JSON.parse(admission.quoteJson) as Aifp1Quote)
      : !sol && !acct
        ? await requestEvmQuote(
            deps,
            apiBase,
            quoteBody,
            opts.paymentIssuer ?? DEFAULT_API_BASE,
            opts.apiTimeoutMs,
            opts.reportingToken,
            opts.onFlowEvent
          )
        : await requestQuote(
            deps,
            apiBase,
            admission?.requestBody ?? quoteBody,
            opts.apiTimeoutMs,
            admission
              ? async (status, detail) => {
                  const body = JSON.parse(admission!.requestBody),
                    auth = body.quote_authorization;
                  if (
                    status === 410 &&
                    detail?.error === "AIFP-410-SOLANA" &&
                    detail.reason === "solana_quote_authorization_expired" &&
                    detail.admission_status === "not_admitted" &&
                    auth.expires_at <= Math.floor(Date.now() / 1000) &&
                    detail.authorization_nonce === auth.nonce &&
                    detail.authorization_statement_hash ===
                      createHash("sha256").update(admission!.statement).digest("hex") &&
                    detail.network === auth.network &&
                    detail.network_mode === auth.network_mode &&
                    detail.payer === deps.payerAddress
                  )
                    await deps.closeQuoteAdmission!(
                      admission!.id,
                      admissionBinding!,
                      admissionContext!,
                      "not-admitted"
                    );
                }
              : undefined,
            opts.reportingToken,
            opts.onFlowEvent
          );
    if (admission && !admission.quoteJson) {
      const quoteJson = JSON.stringify(quote);
      await deps.adoptQuoteAdmission!(admission.id, admissionBinding!, admissionContext!, quoteJson);
      admission.quoteJson = quoteJson;
    }
    if (
      quote.payer &&
      (sol || acct ? quote.payer !== deps.payerAddress : quote.payer.toLowerCase() !== deps.payerAddress.toLowerCase())
    ) {
      throw new Aifp1QuoteError("quote names a different paying wallet");
    }
    if (quote.payment_authorization && quote.payment_authorization.scheme !== "wallet-signature-v1") {
      throw new Aifp1QuoteError("unsupported receipt authorization scheme");
    }
    trustedPaymentIssuer(quote, opts.paymentIssuer);
    const merchantWallet = sol
      ? quote.pay_to.solana
      : acct
        ? quote.pay_to[acct.family]
        : (quote.pay_to[chain] ?? quote.pay_to.evm);
    if (
      (opts.v14 || sol || acct) &&
      (quote.accepted_chains.length !== 1 ||
        quote.accepted_chains[0] !== chain ||
        quote.settlement_call?.chain !== chain ||
        !merchantWallet ||
        (!sol &&
          !acct &&
          quote.pay_to[chain] !== undefined &&
          quote.pay_to.evm !== undefined &&
          quote.pay_to[chain].toLowerCase() !== quote.pay_to.evm.toLowerCase()))
    ) {
      throw new Aifp1QuoteError("quote does not match the independently selected payment chain");
    }

    // The merchant we are about to pay must be the merchant that refused us.
    // Cheap, and the failure it catches is the one worth catching.
    if (quote.merchant_id !== challenge.merchant_id) {
      throw new Aifp1QuoteError(
        `quote ${quote.quote_id} is for merchant ${quote.merchant_id} but ${site} refused as ${challenge.merchant_id} — refusing to pay`
      );
    }

    if (
      (opts.v14 || sol || acct) &&
      (quote.scope !== scope ||
        quote.resource !== (resource ?? "*") ||
        quote.currency !== "USD" ||
        (quote.network_mode ?? "live") !==
          ((sol ? sol.network === "devnet" : acct ? acct.network === "testnet" : paymentChain(evmChain)!.testnet)
            ? "test"
            : "live") ||
        !Number.isSafeInteger(quote.unit_quota) ||
        quote.unit_quota <= 0)
    ) {
      throw new Aifp1QuoteError("v1.4 quote does not match the requested scope, resource or live currency");
    }
    validateCanonicalQuoteEconomics(quote);
    const quoteExpiryMs = Date.parse(quote.expires_at);
    if (!Number.isFinite(quoteExpiryMs)) throw new Aifp1QuoteError("Quote has invalid expiry; retain its admission");
    if (quoteExpiryMs <= Date.now()) {
      if (sol && admission && !admission.wasReserved) {
        validateSolanaQuote(quote, sol, deps.payerAddress, quoteExpiryMs, solDeployment!, true);
        if (!deps.verifyHistoricalSolanaQuote)
          throw new Aifp1QuoteError("Historical quote signer verification is required");
        try {
          await deps.verifyHistoricalSolanaQuote(quote.settlement_call as SolanaV14SettlementCall, sol, quote.quote_id);
        } catch (error) {
          // Never reserved, so never signed: a quote that cannot verify was never payable and must not block the payer.
          if (!(error instanceof SolanaV14Error && error.code === "SOLANA_V14_INVALID")) throw error;
        }
        await deps.closeQuoteAdmission!(
          admission.id,
          admissionBinding!,
          admissionContext!,
          "expired-unbroadcast",
          admission.quoteJson
        );
      }
      throw new Aifp1QuoteError(`quote ${quote.quote_id} is expired; no transaction or new quote was submitted`);
    }

    // 3. Budget. The quote states the batch total in USD, so both caps are
    // checked against the real figure, before anything is signed.
    let amountUsd = Number(quote.amount);
    if (!Number.isFinite(amountUsd) || amountUsd < 0) {
      throw new Aifp1QuoteError(`quote ${quote.quote_id} has an unusable amount "${quote.amount}"`);
    }
    let solPlan: SolanaV14Plan | undefined;
    let solRate: string | undefined;
    let acctPlan: AccountV14Plan | undefined;
    let acctRate: string | undefined;
    if (sol) {
      validateSolanaQuote(quote, sol, deps.payerAddress, quoteExpiryMs, solDeployment!);
      const price = typeof opts.nativeUsdPrice === "function" ? await opts.nativeUsdPrice() : opts.nativeUsdPrice;
      const age = price ? Date.now() - price.observedAtMs : NaN;
      if (
        !price ||
        !Number.isFinite(price.usd) ||
        price.usd <= 0 ||
        !Number.isFinite(age) ||
        age < -5000 ||
        age > 60000
      )
        throw new Aifp1QuoteError("Fresh independent SOL/USD price required for gross and fee/rent budgeting");
      solRate = String(price.usd);
      solanaLamportCostUsd(0n, solRate); // Exact finite independently sourced rate.
      const gross = BigInt((quote.settlement_call as SolanaV14SettlementCall).args.quote.grossAmount);
      if (!stableAsset) {
        const debitUsd = solanaLamportCostUsd(gross, solRate);
        const quotedRate = Number(quote.native_settlement?.rate_usd);
        if (
          !Number.isFinite(debitUsd) ||
          debitUsd <= 0 ||
          !Number.isFinite(quotedRate) ||
          quotedRate <= 0 ||
          Math.abs(debitUsd - amountUsd) > Math.max(amountUsd * 0.02, 1e-6) ||
          Math.abs(solanaLamportCostUsd(gross, String(quotedRate)) - amountUsd) > Math.max(amountUsd * 0.02, 1e-6)
        )
          throw new Aifp1QuoteError("SOL gross disagrees with independent/quoted USD rate");
        amountUsd = Math.max(amountUsd, Math.ceil(debitUsd * 1e6) / 1e6);
      }
      if (!deps.prepareSolana || !deps.settleSolana)
        throw new Aifp1SettlementUnsupportedError("Solana executor unavailable");
      solPlan = await deps.prepareSolana(
        quote.settlement_call as SolanaV14SettlementCall,
        sol,
        quote.quote_id,
        requireFeeBps(quote)
      );
      if (solPlan.feeRentLamports < 0n || solPlan.feeRentLamports > sol.maxFeeLamports)
        throw new Aifp1QuoteError("Solana fee/rent cap exceeded");
      amountUsd += solanaLamportCostUsd(solPlan.feeRentLamports, solRate);
    } else if (acct) {
      const signedCall = validateAccountV14Quote(quote, acctPin!, deps.payerAddress);
      if (quote.settlement.total_units !== parseUnits(quote.amount, 6).toString())
        throw new Aifp1QuoteError("Account chain quote amount differs from its stable total");
      const price = typeof opts.nativeUsdPrice === "function" ? await opts.nativeUsdPrice() : opts.nativeUsdPrice;
      const age = price ? Date.now() - price.observedAtMs : NaN;
      if (
        !price ||
        !Number.isFinite(price.usd) ||
        price.usd <= 0 ||
        !Number.isFinite(age) ||
        age < -5000 ||
        age > 60000
      )
        throw new Aifp1QuoteError("Fresh independent native USD price required for gross and fee budgeting");
      acctRate = String(price.usd);
      const gross = BigInt(signedCall.args.quote.gross_amount);
      const debitUsd = accountV14CostUsd(gross, acctPin!.decimals, acctRate);
      const quotedRate = quote.native_settlement?.rate_usd;
      if (
        debitUsd <= 0 ||
        typeof quotedRate !== "string" ||
        Math.abs(debitUsd - amountUsd) > Math.max(amountUsd * 0.02, 1e-6) ||
        Math.abs(accountV14CostUsd(gross, acctPin!.decimals, quotedRate) - amountUsd) > Math.max(amountUsd * 0.02, 1e-6)
      )
        throw new Aifp1QuoteError("Native gross disagrees with the independent or quoted USD rate");
      amountUsd = Math.max(amountUsd, debitUsd);
      if (!deps.prepareAccount || !deps.settleAccount)
        throw new Aifp1SettlementUnsupportedError("Account chain executor unavailable");
      acctPlan = await deps.prepareAccount(quote, acct, acctPin!);
      if (acctPlan.feeUnits <= 0n || acctPlan.feeUnits > acct.maxFeeUnits)
        throw new Aifp1QuoteError("Account chain fee cap exceeded");
      amountUsd += accountV14CostUsd(acctPlan.feeUnits, acctPin!.decimals, acctRate);
    } else if (stableAsset) {
      validateStableV14Quote(quote, stableAsset, deps.payerAddress as `0x${string}`, quoteExpiryMs, evmChain);
    } else if (opts.v14) {
      const price = typeof opts.nativeUsdPrice === "function" ? await opts.nativeUsdPrice() : opts.nativeUsdPrice;
      const age = price ? Date.now() - price.observedAtMs : NaN;
      if (
        !price ||
        !Number.isFinite(price.usd) ||
        price.usd <= 0 ||
        !Number.isFinite(age) ||
        age < -5_000 ||
        age > 60_000
      ) {
        throw new Aifp1QuoteError(
          "a fresh independent nativeUsdPrice is required before native payment; quote-provided FX is not trusted"
        );
      }
      const native = quote.native_settlement as Aifp1EvmNativeSettlement | undefined;
      if (!native || !/^[0-9]{1,78}$/.test(native.total_wei)) {
        throw new Aifp1QuoteError("quote has no valid native debit to check against the independent price");
      }
      const debitUsd = (Number(BigInt(native.total_wei)) / 1e18) * price.usd;
      if (
        !Number.isFinite(debitUsd) ||
        debitUsd <= 0 ||
        Math.abs(debitUsd - amountUsd) > Math.max(0.02 * amountUsd, 1e-6)
      ) {
        throw new Aifp1QuoteError("native debit disagrees with the independent USD price");
      }
      // Reserve and charge the larger amount, so rounding/FX tolerance cannot
      // turn into a cumulative bypass of the user's daily USD budget.
      amountUsd = Math.max(amountUsd, debitUsd);
      const call = quote.settlement_call;
      if (
        quote.token_settlement !== undefined ||
        native.asset !== nativeAsset ||
        native.decimals !== 18 ||
        quote.accepted_assets.length !== 1 ||
        quote.accepted_assets[0] !== nativeAsset
      ) {
        throw new Aifp1QuoteError(`native receipt settlement requires accepted ${nativeAsset} with 18 decimals`);
      }
      if (!call || call.splitter_version !== "1.4") {
        throw new Aifp1SettlementUnsupportedError("v1.4 authorization requires a v1.4 quote; no legacy fallback");
      }
      const signed = call as V14SettlementCall;
      validateV14SettlementCall(signed, { orderId: quote.quote_id, payer: deps.payerAddress as `0x${string}` });
      if (
        signed.chain !== chain ||
        signed.asset !== nativeAsset ||
        signed.args.quote.token.toLowerCase() !== zeroAddress ||
        signed.route !== "merchant-aifp1" ||
        signed.args.quote.merchant.toLowerCase() !== merchantWallet?.toLowerCase() ||
        signed.args.quote.grossAmount !== native.total_wei ||
        BigInt(signed.args.quote.validUntil) !== BigInt(Math.floor(quoteExpiryMs / 1000))
      ) {
        throw new Aifp1QuoteError("signed v1.4 call disagrees with the requested merchant, debit or expiry");
      }
    } else {
      throw new Aifp1SettlementUnsupportedError("EVM native payment requires opts.v14 authorization");
    }
    if (opts.maxAmountUsd !== undefined && amountUsd > opts.maxAmountUsd) {
      throw new Aifp1QuoteError(
        `quote ${quote.quote_id} costs $${amountUsd}, above maxAmountUsd $${opts.maxAmountUsd}`
      );
    }
    if (!deps.checkPerCall(amountUsd)) return null;
    const budgetContext = {
      apiBaseUrl: apiBase,
      quote,
      asset: stableAsset ?? nativeAsset,
      chain,
      paymentIssuer: opts.paymentIssuer,
      ...(sol
        ? {
            admissionSolUsdPrice: solRate!,
            maxFeeLamports: sol.maxFeeLamports.toString(),
            transactionFeeLamports: solPlan!.transactionFeeLamports.toString(),
          }
        : {}),
      ...(acct ? { admissionUsdPrice: acctRate!, maxFeeUnits: acct.maxFeeUnits.toString() } : {}),
    };
    const binding =
      opts.v14 || sol || acct ? paymentBudgetBinding(budgetContext, deps.payerAddress, deps.walletIdentity) : undefined;
    const reservation = await deps.reserveDaily(amountUsd, binding, admission?.id);
    if (reservation === "skip") return null;
    if (acct && reservation === null)
      throw new Aifp1QuoteError("Account chain payments require a durable journal; refusing to pay unguarded");

    let settled = false;
    let preparedTx: { hash: `0x${string}`; serializedTransaction: `0x${string}` } | undefined;
    const recoveryFor = (txRef: `0x${string}`): Aifp1EvmPaymentRecovery => ({
      ...budgetContext,
      chain: evmChain,
      txRef,
      ...(deps.walletIdentity ? { budgetBindingVersion: 2 as const } : {}),
      ...(binding && typeof reservation === "string" ? { budgetReservationId: reservation } : {}),
      ...(preparedTx?.hash === txRef ? { serializedTransaction: preparedTx.serializedTransaction } : {}),
    });
    try {
      // Pin before money moves: a pin that cannot be written stops the payment.
      if (!direct && pinned !== challenge.merchant_id) await deps.cache.merchantPins.set(site, challenge.merchant_id);
      if (sol) {
        return await settleSolanaBatch(
          deps,
          opts,
          quote,
          solPlan!,
          amountUsd,
          binding!,
          reservation,
          site,
          send,
          () => {
            settled = true;
          }
        );
      }
      if (acct) {
        return await settleAccountBatch(
          deps,
          opts,
          quote,
          acctPlan!,
          amountUsd,
          acctRate!,
          binding!,
          reservation!,
          site,
          send,
          () => {
            settled = true;
          }
        );
      }
      if (
        binding &&
        typeof reservation === "string" &&
        (!deps.prepareReservation || !deps.assertReservation || !deps.completeReservation)
      ) {
        throw new Aifp1QuoteError("Capped v1.4 payments require durable bound-journal ledger hooks before broadcast");
      }
      // 4. Settle on-chain, then exchange the tx for a receipt.
      let settleParams: {
        merchantWallet: `0x${string}`;
        grossWei: bigint;
        merchantWei: bigint;
        treasuryWei: bigint;
        creatorWei: bigint;
        validUntil: bigint;
        token?: `0x${string}`;
      };
      let paidAsset: string;
      if (stableAsset) {
        // Every figure here was checked against the signed quote, the pinned
        // token and the USD amount in validateStableV14Quote before budgeting.
        const signed = (quote.settlement_call as V14SettlementCall).args.quote;
        const gross = BigInt(signed.grossAmount);
        const treasury = protocolFeeUnits(gross, requireFeeBps(quote));
        settleParams = {
          merchantWallet: merchantWallet as `0x${string}`,
          grossWei: gross,
          merchantWei: gross - treasury,
          treasuryWei: treasury,
          creatorWei: 0n,
          validUntil: BigInt(signed.validUntil),
          token: signed.token as `0x${string}`,
        };
        paidAsset = stableAsset;
      } else {
        const native = quote.native_settlement as Aifp1EvmNativeSettlement | undefined;
        if (!native) {
          throw new Aifp1SettlementUnsupportedError(
            `quote ${quote.quote_id} carries no native_settlement for ${nativeAsset}; ` +
              `retry when a live ${nativeAsset} rate is available or request a pinned stablecoin explicitly.`
          );
        }
        if (!quote.accepted_chains.includes(chain) || !merchantWallet) {
          throw new Aifp1SettlementUnsupportedError(`quote ${quote.quote_id} does not accept ${chain}`);
        }

        // The caps above were checked in USD; the wallet is about to be debited in
        // wei. Nothing tied the two together, so a quote could pass a $0.10 cap and
        // spend any amount of POL — the client had no reason to notice, because it
        // never converted one into the other.
        //
        // The quote states the rate it used and fixes it for its lifetime
        // (routes/aifp.js: rate_fixed_at, "a quote that repriced itself would let a
        // payment that was correct when sent become underpaid"). So the three
        // numbers must agree, and if they do not, the safe reading is not "trust
        // the USD" — it is that this quote is not what it says it is.
        const quotedRate = Number(native.rate_usd);
        const weiUsd =
          Number.isFinite(quotedRate) && quotedRate > 0 ? (Number(BigInt(native.total_wei)) / 1e18) * quotedRate : NaN;
        if (!Number.isFinite(weiUsd)) {
          throw new Aifp1QuoteError(
            `quote ${quote.quote_id} states total_wei ${native.total_wei} at rate "${native.rate_usd}" — ` +
              `unusable, and the caps were checked against $${amountUsd}`
          );
        }
        // 2% covers native conversion rounding and a
        // rate printed to six places; anything wider is a disagreement, not drift.
        if (Math.abs(weiUsd - amountUsd) > Math.max(0.02 * amountUsd, 1e-6)) {
          throw new Aifp1QuoteError(
            `quote ${quote.quote_id} would debit ${native.total_wei} wei ≈ $${weiUsd.toFixed(6)} ` +
              `but states $${amountUsd} — refusing to sign a payment the budget caps did not see`
          );
        }

        const nativeGross = BigInt(native.gross_wei ?? native.total_wei);
        const nativeMerchant = BigInt(native.merchant_wei);
        const nativeTreasury = BigInt(native.treasury_wei);
        const nativeCreator = BigInt(native.creator_wei);
        if (
          native.settlement_semantics !== "gross-inclusive" ||
          BigInt(native.payer_total_wei ?? native.total_wei) !== nativeGross ||
          BigInt(native.total_wei) !== nativeGross ||
          nativeCreator !== 0n ||
          nativeTreasury !== protocolFeeUnits(nativeGross, requireFeeBps(quote)) ||
          nativeMerchant !== nativeGross - nativeTreasury
        ) {
          throw new Aifp1QuoteError(
            `quote ${quote.quote_id} native settlement does not match canonical AIFP-1 gross split`
          );
        }
        const validUntil = BigInt(native.valid_until ?? Math.floor(quoteExpiryMs / 1000));
        if (validUntil !== BigInt(Math.floor(quoteExpiryMs / 1000))) {
          throw new Aifp1QuoteError(`quote ${quote.quote_id} valid_until does not match expires_at`);
        }
        settleParams = {
          merchantWallet: merchantWallet as `0x${string}`,
          grossWei: nativeGross,
          merchantWei: nativeMerchant,
          treasuryWei: nativeTreasury,
          creatorWei: nativeCreator,
          validUntil,
        };
        paidAsset = native.asset;
      }

      let txRef: `0x${string}`;
      try {
        txRef = await deps.settle({
          ...settleParams,
          feeBps: requireFeeBps(quote),
          // The binding the server verifies on-chain: the Payment event's orderId
          // must equal the quote id, or /v1/pay answers order_id_mismatch.
          orderId: quote.quote_id,
          settlementCall: quote.settlement_call,
          ...(opts.v14
            ? {
                onPrepared: async (tx: { hash: `0x${string}`; serializedTransaction: `0x${string}` }) => {
                  if (
                    !/^0x(?:[0-9a-fA-F]{2})+$/.test(tx.serializedTransaction) ||
                    keccak256(tx.serializedTransaction) !== tx.hash
                  ) {
                    throw new Aifp1QuoteError("Prepared transaction hash disagrees with its signed bytes");
                  }
                  if (binding && typeof reservation === "string")
                    await deps.prepareReservation!(reservation, tx.hash, binding);
                  await opts.v14!.onPrepared({
                    ...recoveryFor(tx.hash),
                    serializedTransaction: tx.serializedTransaction,
                  });
                  preparedTx = tx;
                },
              }
            : {}),
        });
      } catch (error) {
        const pending = error instanceof SettlementConfirmationPendingError && error.stage === "settlement";
        const provenRevert = error instanceof V14SettlementError && error.code === "V14_TRANSACTION_REVERTED";
        if (pending || (preparedTx && !provenRevert)) {
          // Treat unknown confirmation as spent until reconciliation. Releasing
          // the reservation here would let a retry spend the same budget again.
          settled = true;
          const hash = pending ? error.txHash : preparedTx!.hash;
          throw new Aifp1PayError(
            "payment broadcast; recover its confirmation and receipt without paying again",
            hash,
            quote.quote_id,
            recoveryFor(hash)
          );
        }
        throw error;
      }

      // Money has moved. The reservation becomes settled spend here and not one
      // line later — everything below can still fail, and none of those failures
      // give the funds back.
      settled = true;
      try {
        if (typeof reservation === "string") await deps.commit(reservation, amountUsd);
      } catch {
        throw new Aifp1PayError(
          "payment settled; budget reconciliation and receipt recovery required",
          txRef,
          quote.quote_id,
          recoveryFor(txRef)
        );
      }

      let paid: Aifp1PayResult;
      try {
        paid = await submitPayment(deps, apiBase, quote, txRef, paidAsset, chain, opts);
        if (binding && typeof reservation === "string") await deps.completeReservation!(reservation, txRef, binding);
      } catch (error) {
        throw new Aifp1PayError(
          error instanceof Error ? error.message : "Payment receipt/budget recovery required",
          txRef,
          quote.quote_id,
          recoveryFor(txRef)
        );
      }

      // 6. Keep the batch. This is the whole point of the design: the next call
      // this receipt covers costs a header, not a transaction.
      const entry: Aifp1CachedReceipt = {
        site,
        merchantId: paid.merchant_id,
        receiptId: paid.receipt_id,
        jwt: paid.receipt,
        scope: paid.scope,
        resource: paid.resource,
        unitQuota: paid.unit_quota,
        remaining: paid.unit_quota,
        expiresAt: Date.parse(paid.expires_at),
        amountUsd,
        payer: deps.payerAddress,
      };
      // Cache unconditionally. This used to be guarded on a finite expiresAt,
      // which meant an unparseable expires_at silently binned a batch that had
      // just been settled on-chain — money spent, JWT existing nowhere else,
      // and the next call settling another one. A bad timestamp is a reason to
      // distrust the expiry, not the receipt: fall back to the JWT's own exp,
      // and to "expired" only if that is missing too, so find() re-quotes
      // instead of the entry lingering forever.
      if (!Number.isFinite(entry.expiresAt)) {
        // Prefer the token's own exp; if that is unreadable too, keep the batch
        // rather than dating it into the past. The asymmetry decides it: assume
        // expired and we settle a second batch for certain, assume valid and the
        // worst case is one wasted request, because the gateway is the authority
        // and answers 402 the moment the receipt really is spent or stale.
        entry.expiresAt = jwtExpiryMs(paid.receipt) ?? Number.POSITIVE_INFINITY;
      }
      // Store the purchased access BEFORE contacting the merchant again. A
      // transport failure here must not discard a paid batch and buy it twice.
      deps.cache.put(entry);
      let receiptResp: Response;
      try {
        receiptResp = await send(paid.receipt);
      } catch {
        throw new Aifp1PayError(
          "payment settled and receipt cached; content request failed, retry without paying again",
          txRef,
          quote.quote_id,
          recoveryFor(txRef)
        );
      }
      if (receiptResp.status === 402) {
        throw new Aifp1ReceiptRejectedError(
          `gateway still answered 402 for ${restPath} with settled receipt ${paid.receipt_id} (tx ${txRef}); recover the existing payment`
        );
      }
      // The gateway's own count if it gave one; otherwise the batch minus the
      // weight of the route that refused us, which is the only figure we can
      // justify locally.
      const remaining = quotaRemaining(receiptResp);
      entry.remaining = remaining !== null ? remaining : Math.max(0, paid.unit_quota - challenge.unit_weight);

      deps.onPaid?.({
        merchantId: paid.merchant_id,
        amountUsd,
        txRef,
        receiptId: paid.receipt_id,
      });
      return receiptResp;
    } finally {
      // Only a proven prebroadcast failure/reverted settlement gives the cap back.
      if (typeof reservation === "string" && !settled) await deps.release(reservation);
    }
  };

  const outcome = await deps.cache.coalesce(site, buyBatch);
  if (outcome !== "retry") return outcome;

  const fresh = deps.cache.find(site, restPath, undefined, deps.payerAddress);
  if (fresh) return send(fresh.jwt);
  return buyBatch();
}
