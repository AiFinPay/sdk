// Receipts and passport tokens never cross: each verifier refuses the other kind, both signed by keys in one JWKS.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { aifp1Fetch } from "../src/aifp1/fetch.js";
import { Aifp1PayError } from "../src/aifp1/errors.js";
import { Aifp1ReceiptCache } from "../src/aifp1/receiptCache.js";
import { type Aifp1Deps, type Aifp1FetchOptions } from "../src/aifp1/options.js";
import { PAYMENT_CHAINS, type PaymentChain } from "../src/config/paymentChains.js";
import { AgentPassportError, verifyAgentPassportToken } from "../src/agent/passport.js";
import { V } from "./passport-fixture.js";

const AIFP1 = new URL("../../contract-fixtures/aifp1/", import.meta.url);
const receiptFixtures = Object.keys(JSON.parse(readFileSync(new URL("MANIFEST.json", AIFP1), "utf8")).files);
const loadReceiptFixture = (name: string) => JSON.parse(readFileSync(new URL(name, AIFP1), "utf8"));
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  vi.useRealTimers();
});

/** The backend's real purchase, replayed through aifp1Fetch, with /v1/pay answering `receipt`. */
async function buyWith(f: any, receipt: string) {
  vi.useFakeTimers({ now: Date.parse(f.generated_at) + 1000, toFake: ["Date"] });
  const chain = f.quote.settlement_call.chain as PaymentChain;
  const asset = f.quote.settlement_call.asset as string;
  const stable = asset !== PAYMENT_CHAINS[chain].native;
  const url = f.merchant_origin + f.challenge_402.resource;
  const txRef = f.pay_response.tx_ref as string;
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = String(input);
    if (target === `${f.api_base}/v1/quote`) return json(f.quote);
    if (target === `${f.api_base}/.well-known/jwks.json`)
      return json({ keys: [f.issuer_jwk, ...V.passport_token.jwks.keys] });
    if (target === `${f.api_base}/v1/pay`) return json({ ...f.pay_response, receipt });
    if (target === url)
      return new Headers(init?.headers).has("AIFP-Receipt") ? json({ ok: true }) : json(f.challenge_402, 402);
    throw new Error(`unexpected request ${target}`);
  }) as unknown as typeof fetch;
  const deps: Aifp1Deps = {
    fetchImpl,
    cache: new Aifp1ReceiptCache(),
    agentId: f.payer,
    payerAddress: f.payer,
    signPaymentAuthorization: vi.fn(async () => "0xsignature"),
    settle: vi.fn(async (p) => {
      await p.onPrepared?.({ hash: txRef, serializedTransaction: f.signed_transaction });
      return txRef;
    }),
    checkPerCall: () => true,
    reserveDaily: vi.fn(async () => "reservation"),
    commit: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    prepareReservation: vi.fn(async () => {}),
    assertReservation: vi.fn(async () => {}),
    completeReservation: vi.fn(async () => {}),
  };
  const opts: Aifp1FetchOptions = {
    gatewayOrigins: [f.merchant_origin],
    resourcePathMode: "direct",
    scope: "exact",
    maxAmountUsd: Number(f.quote.amount) + 0.01,
    ...(stable
      ? {}
      : {
          nativeUsdPrice: async () => ({ usd: Number(f.quote.native_settlement.rate_usd), observedAtMs: Date.now() }),
        }),
    v14: { chain, maxGasWei: 50000000000000000n, onPrepared: vi.fn(async () => {}), ...(stable ? { asset } : {}) },
  };
  return aifp1Fetch(deps, url, {}, opts);
}

describe.each(receiptFixtures)("%s", (name) => {
  it("the purchase path accepts its real receipt with both kinds of key in the JWKS", async () => {
    const f = loadReceiptFixture(name);
    expect((await buyWith(f, f.receipt_jwt_parts.join(".")))?.status).toBe(200);
  });

  it("the purchase path refuses the passport token offered as the receipt", async () => {
    const f = loadReceiptFixture(name);
    const error = await buyWith(f, V.passport_token.token).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Aifp1PayError);
    expect((error as Error).message).toContain("receipt signature or purchase binding could not be verified");
  });

  it("verifyAgentPassportToken refuses the receipt, even with the receipt key trusted", async () => {
    const f = loadReceiptFixture(name);
    const error = await verifyAgentPassportToken(f.receipt_jwt_parts.join("."), {
      baseUrl: f.api_base,
      jwks: { keys: [f.issuer_jwk, ...V.passport_token.jwks.keys] },
      now: () => Math.floor(Date.parse(f.generated_at) / 1000) + 1,
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(AgentPassportError);
    expect(error).toMatchObject({ code: "passport_token_invalid", reason: "typ" });
  });
});
