# @aifinpay/gate

Put your own API behind AIFP-1, in your own process. No proxy, no traffic
through us. Receipt signatures verify locally; v3 admission uses your shared durable database.

An AI agent calls your endpoint. It has no account with you and no API key. It
gets a `402` that tells it exactly what the call costs and how to buy a batch,
pays on-chain from its own wallet, and retries with a signed receipt. Your gate
verifies that receipt locally and counts the prepaid units down.

```
npm install @aifinpay/gate
```

Requires Node 22+. Express is an optional peer (4 or 5); the core has no
framework dependency at all.

---

## 1. Sixty seconds

```js
import express from "express";
import { aifpGate, postgresReceiptJournal } from "@aifinpay/gate";
import { Pool } from "pg"; // install separately; migration must already be applied
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const app = express();

app.get(
  "/api/search",
  aifpGate({
    merchantId: process.env.AIFP_MERCHANT_ID, // "mrch_…"
    resource: "/api/search",
    tier: "complex", // standard | complex | premium
    receiptJournal: postgresReceiptJournal(pool),
  }),
  (req, res) => {
    res.json({ results: [], billed_units: req.aifp.weight });
  }
);

app.listen(3000);
```

Before serving v3 receipts, apply the explicit journal migration and configure
the runtime database permissions in §3. Every replica must share that journal.

**A charging gate needs one of the two**: a receipt journal or a shared durable
store (`redisStore`, §3). Without either, the gate throws `GateStoreError` when
it is built, because an agent would pay and then get a 503. The default
`MemoryStore` is enough only for `mode: "shadow"`.

---

## 1a. Start in shadow — see the traffic before you charge for it

The first step should not touch the money path. Add one option and the gate
**observes**: it classifies every request, emits the same events it would in
enforce — who asked, which route, what the answer would have been — and then
serves the request anyway. No 402, no 403, no 503, nothing metered for a call
it would have refused. With the reporter wired (below), the dashboard shows
which operators hit your site within minutes; when the numbers say it is worth
it, add a store (§3) and flip the one word.

```js
app.use(
  "/articles",
  aifpGate({
    merchantId: process.env.AIFP_MERCHANT_ID,
    registry,
    shouldCharge: knownAiAgent,
    mode: "shadow", // → "enforce" when you are ready to charge; that also needs `store` (§3)
    onEvent: reporter.onEvent,
  })
);
```

What shadow changes, exactly:

- A request the gate **would refuse** is served with `AIFP-Mode: shadow` and
  `AIFP-Shadow-Status: 402` (or `403`, `503`); your handler gets
  `req.aifp.mode === "shadow"` and the refusal in `req.aifp.shadow`
  (`status`, `error`, `detail`, the `weight` it would have cost).
- A **good receipt** is verified and reported as in enforce, and nothing is
  spent: a shadow site promises not to touch money, and the page is free here
  anyway. `req.aifp.mode === "shadow"` with no `req.aifp.shadow`. An exhausted
  batch therefore reads as a serve until you enforce.
- An open route and an exempt human reader are served exactly as in enforce,
  plus the `AIFP-Mode: shadow` header.
- The event stream is **the same** as enforce, request for request, up to the
  point enforce would spend (the test suite runs the same script through both
  and compares). The reporter sends
  the same `402` / `serve` events to the same endpoint, so the Funnel and the
  per-operator counts mean the same thing in both modes.
- **Omitting `mode` is enforce.** Nothing flips a live paywall into shadow; a typo
  (`"Shadow"`, `"observe"`) throws at construction instead of guessing.

Not on Node, or not ready to touch the app? The same observe-only step exists
as a [Cloudflare Worker](../examples/cloudflare-worker-shadow) and as an
[nginx log shipper](../examples/nginx-shadow), both built on
`@aifinpay/gate/edge` — the dependency-free part of this package
(`classifyAgent`, `matchResource`, `scopeCovers`) for runtimes without Node
built-ins. Reporting v2 observes actual HTTP outcomes and therefore records no
challenge for a shadow pass-through; shadow reports through `onEvent` and
`createGateReporter`.

**On Cloudflare?** Since 2026-09-15 a zone that ticks "I monetize pages that
serve ads" gets _AI Agents: Block on pages with ads_ by default. A blocked
agent never reaches the gate, so the shadow report under-counts and, later, a
paying agent is refused at the edge before it can see your 402. Set the AI
Crawl Control policy to _Allow_ for the sections you observe or charge; our
own agents identify as `aifinpay-agent` and must not be blocked either.

---

## 1b. Next.js, and the two ways it silently earns you nothing

Next.js runs middleware only on paths matched by `config.matcher`, and the gate
charges every request unless you tell it not to. Both defaults are reasonable on
their own and together they produce the two failure modes we see most often in
real integrations — each of which leaves the dashboard showing
`paywall_enabled: true` while the truth is very different.

`aifpGate` is Express middleware and does not run in `middleware.ts`. Use
`createGate` and turn its decision into a `NextResponse` yourself:

```ts
// middleware.ts
import { NextResponse, type NextRequest } from "next/server";
import { createGate, knownAiAgent } from "@aifinpay/gate";

const gate = createGate({
  merchantId: process.env.AIFP_MERCHANT_ID!,
  registry,
  receiptJournal, // shared authoritative journal — see §3
  shouldCharge: knownAiAgent, // ← see below
});

export async function middleware(req: NextRequest) {
  const result = await gate({
    path: req.nextUrl.pathname,
    header: (name) => req.headers.get(name) ?? undefined,
  });
  const res = result.ok ? NextResponse.next() : NextResponse.json(result.body, { status: result.status });
  // On BOTH branches. A paid 200 carries AIFP-Quota-Remaining here, and an
  // agent that cannot see it cannot tell a working batch from an empty one.
  for (const [name, value] of Object.entries(result.headers)) res.headers.set(name, value);
  return res;
}

export const config = {
  matcher: [
    "/api/:path*",
    // Every PAGE you registered has to be here too. A page resource that the
    // matcher does not cover is never seen by the gate, and serves free.
    "/",
    "/movies/:path*",
  ],
};
```

**Without the matcher entry**, the middleware never runs on that path. The
resource is registered, priced, and shown as enabled — and enforcement is zero.
Nothing reports this; the endpoint simply answers 200 forever.

**Without `shouldCharge`**, every request is charged, including human visitors
and Googlebot. On an API that is usually right — agents are the only callers.
On a **page** it is almost never right: you have put a 402 in front of your own
readers and your search ranking.

`knownAiAgent` returns true for the self-identifying AI crawlers — GPTBot,
ClaudeBot, PerplexityBot, CCBot, Bytespider, Google-Extended and the rest — plus
anything already speaking AIFP. A browser passes through free.

That is a decision about **who is asked** to pay, not enforcement. The
User-Agent is whatever the client says it is: a scraper that sends a browser's
User-Agent reads your pages free, exactly like a human. What it cannot do is
get a paid API route (no `shouldCharge`) without a receipt. So put the content
you must be paid for behind API routes that charge everyone, and use pages for
what you are content to show a browser. If you need pages enforced, the signal
has to come from something a client cannot simply claim — your edge's bot
verification, a signed agent request — added to the predicate below.

Extend it rather than replacing it when you have your own signal:

```ts
shouldCharge: (req) => knownAiAgent(req) || myEdgeStampedAiHeader(req),
```

A predicate that **throws** charges the request. Of the two wrong answers a
broken detector can give, a 402 to one human is visible and recoverable; a
crawler served free is silent and permanent.

### Unproven pays

Who reads for free is one of three modes:

| Mode                 | `shouldCharge`    | Who pays                                                                                     |
| -------------------- | ----------------- | -------------------------------------------------------------------------------------------- |
| **AI agents only**   | `knownAiAgent`    | Clients that say they are AI agents pay. Everyone else reads.                                |
| **Strict**           | `unprovenPays(…)` | Only readers who passed a silent check and verified search engines read. Everyone else pays. |
| **AiFinPay decides** | `hostedDetect(…)` | AiFinPay's detection service decides per request; on failure `knownAiAgent` decides.         |
| **Everyone pays**    | omitted           | Every request without a receipt pays. For APIs, catalogs and data feeds.                     |

`knownAiAgent` charges whoever names itself an agent. `unprovenPays` charges
whoever has not proven it may read free: a reader with a signed cookie, or a
search crawler confirmed by DNS. Everyone else gets the 402 with the price.

```ts
import { aifpGate, createReaderProof, unprovenPays } from "@aifinpay/gate";

const readerProof = createReaderProof({ key: process.env.AIFP_READER_KEY! }); // 32+ bytes
app.set("trust proxy", "loopback"); // so req.ip is the client, not your proxy
app.use("/articles", aifpGate({ merchantId, registry, store, shouldCharge: unprovenPays({ readerProof }) }));

// After your own browser check passes:
res.setHeader("Set-Cookie", readerProof.setCookie(readerProof.issue(req.get("user-agent"))));
```

- **Reader cookie** `__aifp_human` = `<exp>.<sig>`: HMAC-SHA-256 of
  `<exp>\n<user-agent>` with your reader key, base64url without padding, valid
  30 days for the User-Agent it was issued to. The bytes are shared with the
  Python gate and the Cloudflare Worker:
  [`conformance/vectors/reader-proof-v1.json`](../conformance/vectors/reader-proof-v1.json).
  This package does not run the browser check; it issues and verifies the cookie.
- **Verified search crawler** (`verifySearchBot`): the User-Agent names exactly
  one operator in `SEARCH_BOT_TABLE`, the PTR of the client address ends with
  that operator's domain, and that name resolves back to the same address.
  Answers are cached per operator and address, 24 h verified and 1 h refused,
  at most `SEARCH_BOT_CACHE_MAX` entries. A DNS error or timeout is not
  verified: the crawler pays. `freeBots` (default `search`, `preview`,
  `monitoring`) says which categories read free; a verified AI crawler never does.
- **The client address** is `GateRequest.ip`. `aifpGate` fills it from Express
  `req.ip`, which behind a proxy or load balancer is the proxy unless you set
  [`trust proxy`](https://expressjs.com/en/guide/behind-proxies.html). A
  hand-built `GateRequest` must pass the real client address; without one no
  crawler is verified and all of them pay.
- `AIFP-Receipt` or `AIFP-Agent-Id` on the request is charged whatever else it
  carries, so a receipt is always metered.

### AiFinPay decides

`hostedDetect` asks AiFinPay's detection service whether a visitor request
pays. The rules run on our side and improve without a release of this package.

```ts
import { aifpGate, hostedDetect } from "@aifinpay/gate";

app.set("trust proxy", "loopback"); // so req.ip is the visitor, not your proxy
const shouldCharge = hostedDetect({ merchantId, merchantSecret: process.env.AIFP_MERCHANT_SECRET! });
app.use("/articles", aifpGate({ merchantId, registry, store, shouldCharge }));
```

- **On failure it falls back to a local rule.** A network error, an answer
  other than 200 (a 429 included), or no answer within `timeoutMs` (150 ms) is
  decided by `fallback`, default `knownAiAgent`: a crawler that names itself
  pays, a browser reads free. The fallback's answer is not cached; a fallback
  that throws serves free. `fallback: () => false` serves every failure free.
- **It pauses.** After `pauseAfterFailures` (5) failures in a row it does not
  call the service for `pauseMs` (30000 ms) and uses the fallback at once, so
  an outage does not cost every visitor the timeout. The first call after the
  pause decides whether it resumes.
- **It caches.** An answer is reused for the same address, User-Agent and
  forwarded headers (`Signature` and `Signature-Agent` only as present or
  absent, `Signature-Input` only by whether it declares an agent;
  `AIFP-Edge-Signal` only by its `vb`, `cat` and `score`)
  for the time the service allows, in memory, at most `cacheMax` (10000) entries.
- **What leaves your server:** the visitor's address, User-Agent, the request
  method, the path without its query and the headers in `DETECT_HEADERS`.
  Never cookies, an Authorization header or a receipt. AiFinPay stores these
  requests for a limited time to improve detection.
- A request carrying `AIFP-Receipt` or `AIFP-Agent-Id` is charged without a call.
- **Behind a proxy**, `req.ip` must be the visitor. A loopback, private,
  link-local or unspecified address is never sent: the fallback decides and
  nothing is cached. `aifpGate` warns once if Express `trust proxy` is `true`,
  and once if it is not set while requests arrive with `X-Forwarded-For` or
  `CF-Connecting-IP`: `req.ip` is then your proxy for every visitor.
- **Behind Cloudflare** it gets better: deploy the
  [edge signal Worker](../examples/cloudflare-edge-signal) with the secret from
  `POST /v1/merchants/:id/edge-secret`. Cloudflare's verified-bot flag and, with
  Bot Management, its bot score then reach the detection service signed, so a
  stealth browser with a perfect User-Agent still pays when Cloudflare scores it
  as automated.

### Tell agents what a page is

The 402 says the price and how to pay. `about` lets it also say what the page
is, so an agent can decide whether it is worth buying:

```ts
aifpGate({
  merchantId,
  registry,
  store,
  about: async (req) => {
    const page = await pages.byPath(req.path); // your own lookup; null when it is not one page
    return page ? { title: page.title, description: page.summary } : null;
  },
});
```

```json
{ "error": "AIFP-402", "resource": "/articles/*", "about": { "title": "Fish and chips", "description": "Where to eat them." }, "tier": "standard", … }
```

- Return `{ title?, description? }` or nothing, sync or async. Use the page's
  own title and a summary you wrote; never an excerpt of the paid text, which
  gives away what is being sold. Return nothing for an archive, a feed or an
  API route.
- The gate makes it plain text: tags stripped, entities decoded, control
  characters removed, whitespace collapsed, the title cut at 200 and the
  description at 300 characters, with nothing added. The rules and the bytes are
  shared with the Python gate:
  [`conformance/vectors/about-v1.json`](../conformance/vectors/about-v1.json).
- Information only: the quote, the receipt, the meter and the events do not
  depend on it. A function that throws or returns another shape leaves the 402
  as it would be without it. Without the option the 402 does not change.
- Shadow sends no 402, so it does not call the function; neither does a reader
  who reads free.

### robots.txt decides whether any of this runs at all

```
User-agent: *
Disallow: /
```

A well-behaved AI crawler reads that and leaves — before it ever reaches your
paywall. You cannot forbid a crawler and bill it at the same time; those are
opposite instructions to the same client, and robots.txt is the one it reads
first.

If you arrived here from "block the AI scrapers", this line is probably already
in your site and it guarantees zero revenue. Monetising AI traffic means
**stop blocking, start charging** — a business decision, not a config toggle.

---

## 2. Register your endpoints with your API key

Your routes live in code and change in pull requests. Their prices should too.

For a **new self-hosted merchant**, include `metering_authority: "self_hosted"`
in the `POST /v1/merchants` registration request. Keep the returned management
credentials private. For an existing merchant, reconcile outstanding paid
entitlements before any operator-approved authority change; this SDK never
switches an existing merchant automatically.

`ensureResources` first reads the merchant record and refuses
setup if its authority is central, missing or unrecognized. You can run the same
read-only check explicitly with `await merchant.assertSelfHostedMetering()`.
A setup refusal must not be worked around by asking the agent to pay again.

v3 self-hosted receipts are metered by `receiptJournal` when you configure one.
Without it they are metered by the store, but only by a store that is shared and
durable (`redisStore`). With a process-local `MemoryStore` the gate does not start
in enforce mode, since every worker would hold its own copy of the budget. A configured journal that is
unavailable returns 503 even with `onStoreError: "open"`. Every replica and
endpoint covered by a receipt must use the same journal or the same store.

```js
import { AifpMerchant, ResourceRegistry, aifpGate, postgresReceiptJournal } from "@aifinpay/gate";
import { Pool } from "pg"; // separately installed; apply migration before boot
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// reads AIFP_MERCHANT_ID and AIFP_MERCHANT_SECRET from the environment
const merchant = new AifpMerchant();

await merchant.ensureResources([
  { route_pattern: "/api/search", type: "api", tier: "complex" },
  { route_pattern: "/api/lookup/*", type: "api", tier: "standard" },
  { route_pattern: "/api/report", type: "api", tier: "premium", name: "Generate report" },
  { route_pattern: "/api/health", type: "api", paywall_enabled: false },
]);

const registry = new ResourceRegistry({ merchant });
registry.start(); // refreshes every 60s

app.use(aifpGate({ merchantId: merchant.merchantId, registry, receiptJournal: postgresReceiptJournal(pool) }));
```

`ensureResources` is idempotent by `route_pattern`, so this belongs in your boot
script and is safe on every deploy. Re-running it converges instead of piling up
duplicates — which matters, because two records for the same path with different
weights would charge unpredictably.

**These endpoints appear in your AiFinPay dashboard immediately.** Not through a
sync job — there is nothing to sync. The SDK writes the same endpoint registry
the dashboard's Paywall Builder writes and the dashboard reads, so a route
registered from a deploy script and a route registered by clicking are the same
record, in the same table, on the same Insights charts. Register from code,
tune prices in the panel, or both.

One prerequisite: **the merchant must be linked to a dashboard account.** The
simplest path is to create the merchant in the dashboard, copy the secret from
there, and give it to the SDK. A merchant created purely over the API has no
owner, and the panel will not show you what your key registered under it.

The rest of the management surface, for scripts and internal tooling:

```js
await merchant.listResources();
await merchant.getResource("res_…");
await merchant.createResource({ route_pattern: "/api/new", type: "api" }); // 409 if it exists
await merchant.updateResource("res_…", { tier: "premium" });
await merchant.deleteResource("res_…");
await merchant.merchant(); // name, payout wallets — log this on boot so
await merchant.stats(); //   you can see WHICH merchant you configured
await merchant.activity(50);
await merchant.setWebhook("https://you.example/aifp-webhook");
```

Errors are typed, so a deploy script can tell a mistake from an outage:
`AifpValidationError` (your input, with the server's own hint), `AifpAuthError`
(wrong or rotated secret), `AifpConflictError` (duplicate `route_pattern`, and
it carries the existing `resource_id`). The secret is stored non-enumerably and
never appears in an error message, a stack, or `JSON.stringify(merchant)`.

---

## 3. Choose a store

The gate meters a prepaid batch by counting billing units against the receipt.
The store is where that count lives, and it has exactly two rules:

1. **`incrBy` is atomic and returns the value AFTER the add.** The gate never
   reads a counter and writes it back — it adds the call's weight and compares
   what comes back. That is what makes overspend arithmetically impossible under
   concurrency: whichever request receives the value that crosses the limit is
   the one refused, exactly once.
2. **The TTL is set on the first write only.** The counter must expire _with_
   the receipt. A counter that outlives its receipt refuses paid calls; one that
   expires early makes the whole batch spendable a second time.

**V3 authoritative admission — `postgresReceiptJournal`.** The adapter takes an
application-owned PostgreSQL Pool (or equivalent `query` interface), with no
required `pg` dependency. It performs one atomic SQL function call for quota,
usage identity and single-use nonce admission. Redis flushes and process
restarts do not reset this SQL history. No memory/Redis fallback is permitted.

Apply `POSTGRES_RECEIPT_JOURNAL_MIGRATION` once through your reviewed database
migration pipeline, using the owner role. The adapter never creates tables or
functions at runtime. The SQL creates fixed, schema-qualified `public.aifp_receipt_*_v1`
objects; choose a dedicated database/schema security policy before applying it.
It uses invoker security with a pinned search path. Revoke public function execution,
and grant only the dedicated runtime role access. For example, replace
`aifp_gate_runtime` with your separately provisioned role:

```sql
REVOKE EXECUTE ON FUNCTION public.aifp_receipt_admit_v1(text,text,text,bigint,bigint,text,text,bigint,text,integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.aifp_receipt_refund_v1(text,text,text,text,text) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO aifp_gate_runtime;
GRANT SELECT, INSERT ON public.aifp_receipt_grants_v1, public.aifp_receipt_usages_v1, public.aifp_receipt_nonces_v1 TO aifp_gate_runtime;
GRANT UPDATE (used) ON public.aifp_receipt_grants_v1 TO aifp_gate_runtime;
GRANT UPDATE (refunded) ON public.aifp_receipt_usages_v1 TO aifp_gate_runtime;
GRANT EXECUTE ON FUNCTION public.aifp_receipt_admit_v1(text,text,text,bigint,bigint,text,text,bigint,text,integer) TO aifp_gate_runtime;
GRANT EXECUTE ON FUNCTION public.aifp_receipt_refund_v1(text,text,text,text,text) TO aifp_gate_runtime;
```

Do not grant runtime DELETE, TRUNCATE, DDL, owner privileges or membership in an
owner role. Admission assumes PostgreSQL autocommit, durable acknowledgements
(`synchronous_commit=on`), and replication/failover that retains acknowledged
writes. Do not inject a client already inside an application transaction.
Database clock checks expiry, including a second check after waiting for a lock.
Quota, usage, and nonce changes commit together.

The immutable grant binds receipt ID, merchant, network, quota, signed expiry,
and SHA-256 of the exact verified JWT. An issuer must retain and return that
original JWT on recovery. Re-signing the same ID produces a conflict, including
a key-rotation reissue. Reconcile such entitlements explicitly; never delete the
grant to make a replacement pass. Existing spent receipts need a reconciled
initial journal history before migration: an empty journal cannot infer their
previous Redis consumption. Pause v3 admission during that migration.

An uncertain database acknowledgement returns 503 and does not refund a possibly
committed usage. Each granted request receives a server-generated `usage_id`.
`refundUnits` accepts the exact context object returned by the gate, binds the
refund to that usage, and refunds it at most once in SQL. A refund never releases
a single-use nonce; reconstructed/serialized contexts cannot mint refunds.
A failed/uncertain refund does not fall back to a legacy counter.

There is no automatic deletion/TTL on journal history. Retain it through every
receipt's acceptance window, including clock tolerance, and retain enough audit
history to reconcile refunds and recovery. Database loss, rollback restore or
unsafe failover requires stopping admission and reconciliation before resuming;
this adapter cannot prove history survived a database disaster. JWTs remain
bearer credentials; durable quota does not bind possession to the payer's key.

**Shadow mode and tests — `MemoryStore`.** It cannot meter the receipts AiFinPay
issues today, so a charging gate refuses to start with it. Correct on one process,
and only on one process.
It is genuinely atomic there (the read-add-write runs with no `await` in the
middle, so the event loop serializes it), it is capped so a flood of receipt ids
cannot exhaust memory, and it needs no infrastructure.

> Its two hard limits: counters are lost on restart, and **every process gets
> its own copy**. Under `pm2 -i 4`, `node:cluster`, or two pods behind a load
> balancer, a 200-unit batch will serve up to 800 calls, and nothing in the
> request path can detect it. If you run more than one process, use a shared
> store.

**The simplest production store — `redisStore`.** Pass your own client; this package declares no redis
dependency and will not touch your connection policy.

```js
import Redis from "ioredis";
import { redisStore } from "@aifinpay/gate";

const store = redisStore(new Redis(process.env.REDIS_URL));
app.use(aifpGate({ merchantId, registry, store }));
```

It is one `EVAL` per call — increment and TTL in a single atomic script, and the
script repairs a counter that somehow lost its expiry. Redis errors **propagate**
rather than falling back to local memory: a silent downgrade would reopen the
overspend race the counter exists to close. `onStoreError` decides what happens
(`"closed"` → `503`, the default; `"open"` → serve and flag), and whatever it
decides is visible.

**Anything else.** DynamoDB, Postgres, Cloudflare KV — implement `incrBy` and
prove it before it meters real money. Set `durable: true` when the counters
survive a restart and `sharedAcrossProcesses: true` when every process sees the
same ones; a charging gate starts only with both:

```js
import { assertStoreContract } from "@aifinpay/gate/testing";
await assertStoreContract(() => myStore(), { equal: assert.equal, ok: assert.ok });
```

Six cases, each of which maps to a way a merchant loses revenue. Adapter
skeletons for DynamoDB and Postgres are in the source of
`@aifinpay/gate/stores`.

---

## 4. What the gate does per request

| #   | Condition                                                                                                                                                        | Answer                                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1   | Resolve the resource and its weight — the registry record for this path, or the mount's `resource`/`tier`. An unregistered path stays **paywalled**, never free. | —                                                                 |
| 2   | The resource is registered with `paywall_enabled: false`                                                                                                         | `200`, header `AIFP-Paywall: off`, no units spent                 |
| 3   | No `AIFP-Receipt` header                                                                                                                                         | `402` + the full challenge                                        |
| 4   | Receipt expired                                                                                                                                                  | `402` — `receipt expired — prepay a new batch`                    |
| 4   | Bad signature, issuer, or audience                                                                                                                               | `403` — `receipt verification failed (signature/issuer/audience)` |
| 4   | Our JWKS is unreachable and nothing is cached                                                                                                                    | `503 AIFP-503-METER` — fails **closed**                           |
| 5   | Receipt is scoped to another path                                                                                                                                | `403` — names both the receipt's scope and the path               |
| 6   | Single-use receipt replayed                                                                                                                                      | `403` — `receipt already spent (single-use)`                      |
| 7   | `used + weight > unit_quota`                                                                                                                                     | `402` — `quota exhausted — prepay the next batch`                 |
| 8   | Otherwise                                                                                                                                                        | `200`, header `AIFP-Quota-Remaining`, `req.aifp` populated        |

A receipt bought under a content licence carries a `lic` claim. The `200` it opens
then also has `AIFP-License: id=…; rev=…; sha256=…; url="…"` and
`Link: <…/text>; rel="license"`, and `req.aifp.license`. A refusal never has them.

Verification is local and stateless: an Ed25519 signature checked against our
published JWKS, in your process, pinned to `EdDSA`. Your latency never depends
on ours. Pass `jwks: { keys: [...] }` to remove even the JWKS fetch (at the cost
of a redeploy when we rotate keys).

**The 402 an agent sees:**

```json
{
  "error": "AIFP-402",
  "detail": "Payment Required — prepay a batch of requests and retry with the AIFP-Receipt header",
  "protocol": "AIFP-1",
  "documentation_url": "https://github.com/AiFinPay/sdk/blob/main/AGENT-FLOW.md",
  "instructions_url": "https://raw.githubusercontent.com/AiFinPay/skill/main/agent/skills/aifinpay/SKILL.md",
  "merchant_instructions_url": "https://raw.githubusercontent.com/AiFinPay/skill/main/agent/skills/aifinpay-merchant/SKILL.md",
  "merchant_id": "mrch_acme",
  "resource": "/api/search",
  "tier": "complex",
  "unit_weight": 4,
  "unit_price_usd": "0.002",
  "min_requests": 10,
  "scope": "exact",
  "no_minimum_fee": true,
  "settlement_terms_from": "POST https://api.aifinpay.io/v1/quote — returns accepted_chains, accepted_assets, amount, order_id and expiry",
  "how_to_pay": [
    "POST https://api.aifinpay.io/v1/quote {\"merchant_id\":\"mrch_acme\",\"resource\":\"/api/search\",\"tier\":\"complex\",\"scope\":\"exact\",\"requests\":10,\"payer\":\"<your wallet address>\",\"quote_authorization\":\"<signed by the payer wallet>\"} — payer and quote_authorization are required: quote_authorization is {payer, nonce, expires_at, signature}, the payer wallet's signature of the statement documented for POST /v1/quote in https://api.aifinpay.io/openapi.json; raise requests to buy more than the minimum batch; check amount, scope, expiry and payer before paying",
    "settle the quoted batch on-chain from your own wallet by sending the quote's settlement_call exactly as returned; a quote without settlement_call is not payable",
    "POST https://api.aifinpay.io/v1/pay {quote_id, chain, asset, tx_ref, payment_authorization} + Idempotency-Key header -> quota receipt (wallet-signature-v1). Keep the quote until you hold the receipt; on a timeout retry with the same key and tx_ref — never pay again",
    "retry this request with headers: AIFP-Receipt: <receipt JWT> and AIFP-Agent-Id: <the address that paid>"
  ],
  "no_wallet": "npx @aifinpay/mcp init — creates or selects a local wallet; read instructions_url for supported clients and payment availability. Wallet setup alone does not enable settlement."
}
```

**And what your handler gets on a paid call:**

```js
req.aifp;
// { agent: "agt_…", receipt_id: "rcpt_…", resource: "/api/search",
//   weight: 4, unit_quota: 200, used: 8, remaining: 192, mode: "paid" }
```

### Pricing

Three fixed settings, per call. The displayed/quoted AIFP-1 price is the
**gross amount paid by the agent**. A protocol fee is included in that price,
never added on top. The fee is set per merchant, so the 402 does not state it:
each quote and the on-chain transaction show the exact split between the
merchant and the protocol.

| Tier       | Gross price paid by agent | Billing units per call |
| ---------- | ------------------------: | ---------------------: |
| `standard` |                   $0.0005 |                      1 |
| `complex`  |                    $0.002 |                      4 |
| `premium`  |                    $0.005 |                     10 |

AIFP-2/x402 is a separate route with a current fee of 0%: the provider receives
its whole price. A non-zero fee requires a versioned AIFP-2 settlement profile;
it is deducted from the price, and only a stated network cost may come on top.

> **Which splitter a merchant settles on.** The gross-inclusive model above is
> what a v1.4 quote settles: the backend publishes the gross and the fee bps,
> checks them against the live v1.4 profile, and the agent pays exactly that
> gross. A new live merchant is registered on v1.4 unless it asks
> for something else. Merchants registered before `settlement_version` existed
> still read as the legacy v1.2 splitter (deprecated, not recommended), whose split is immutable in that
> contract and whose quotes the backend grosses up so the merchant is made
> whole. The MCP `payable_fetch`, Node `fetchPaid`,
> Python `fetch_paid`) refuse v1.2 quotes, so such a merchant needs to move to
> v1.4 before those agents can pay it. v1.4 profile fees and treasury can be
> changed by the contract administrators; clients verify the current values
> before paying. Nothing in this package's API depends on which splitter
> settles.

Weight is always price ÷ base price. That equality is what lets one prepaid
batch be spent across endpoints of different tiers and still drain at each
endpoint's real rate. Override per route with `unit_weight` when a call is
genuinely more expensive than its tier.

### Custom billing weights

Set `weight` to a whole number from 1 through 2,000,000. For static
mounts, repeat that value in `DiscoveryResource.weight`. For dashboard
routes, pass the same `registry` to `aifpDiscovery` and `aifpGate` so a
change to `unit_weight` also changes the advertised price.

When the weight differs from the tier preset, send `units` in the
`POST /v1/quote` body in place of `tier` and `requests`. Keep the merchant,
resource, scope, payer and signed `quote_authorization`. For example, at
weight 7 the default minimum requires 6 calls, so request 42 billing units.
Use whole calls and at most 100,000,000 units per quote. Check the returned
amount before authorizing settlement.

### Standard x402 buyers

By default only an AIFP-1 client can pay this gate. Set `standardX402` and any
x402 v2 client can pay too, without an AiFinPay SDK:

```ts
aifpGate({
  merchantId: process.env.AIFP_MERCHANT_ID,
  resource: "/api/search",
  tier: "complex",
  store,
  standardX402: {
    payTo: process.env.X402_PAY_TO, // your own wallet
    asset: {
      network: "eip155:<chainId>", // CAIP-2
      asset: "0x<token contract>", // a 6-decimal USD stablecoin with EIP-3009
      name: "<token EIP-712 name>",
      version: "<token EIP-712 version>",
    },
    facilitatorUrl: "https://<your x402 facilitator>",
    facilitatorHeaders: () => ({ Authorization: `Bearer ${process.env.X402_FACILITATOR_KEY}` }), // if it needs one
    origin: "https://your-site.example",
    // gasAmount: "2000", // only if your facilitator charges the buyer for the network cost
  },
});
```

What changes, and what does not:

- The 402 gains a `PAYMENT-REQUIRED` header: one call of this resource under
  the `exact` scheme, at the same per-call price the AIFP-1 body states. The
  body itself is unchanged. With `gasAmount` the offer is that price plus the
  stated network cost, shown in `extra.gasAmount`.
- A request with `PAYMENT-SIGNATURE` is checked against that offer, sent to the
  facilitator's `/verify` and `/settle`, and served only after settlement, with
  `PAYMENT-RESPONSE`. A header that was already settled buys nothing.
- The money moves from the buyer to `payTo` directly. AiFinPay is not in the
  flow, takes no fee on it and issues no receipt: `req.aifp.receipt_id` is
  `x402:<transaction>`, and every call is a separate payment, not a batch.
- The facilitator is yours to choose and to trust: the gate serves when it
  reports `success`. If it does not answer, the caller gets the 402 again.
- Operator rules, `shouldCharge` and shadow mode apply first, as for any
  request. An `AIFP-Receipt` on the same request wins.
- One settled transaction opens one call. The gate remembers it in your store
  for 30 days, so use a shared store when you run more than one process.
- Settlement comes before your handler. A buyer has paid and got nothing when
  your handler then fails, or when the facilitator settles but its answer is
  lost on the way; the gate cannot tell either from a failure and sends no
  money back. `refundOnError` does not apply to these calls.
- `networkMode` is not applied: the option takes whatever token you configure,
  on a test site too.
- Refunds and disputes for these payments are between you and the buyer.

Node gate only; the Python gate and the hosted gateway do not have it.

### Options worth knowing

| Option              | Default       | Why you would change it                                                                                                                                                                                          |
| ------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`              | `"enforce"`   | `"shadow"` observes: same decisions and events, every request served, nothing refused or metered for a would-be refusal. See §1a.                                                                                |
| `store`             | `MemoryStore` | Required to charge, unless you pass `receiptJournal`: `redisStore` or another shared durable store. See §3.                                                                                                      |
| `registry`          | —             | Path-matched pricing from your registered endpoints, and the operator rules saved on the dashboard (below).                                                                                                      |
| `operatorPolicy`    | from registry | The merchant's allow / charge / block per operator for a gate without a registry; an object, or a function returning the current one.                                                                            |
| `onStoreError`      | `"closed"`    | `"open"` trades metering for availability, visibly.                                                                                                                                                              |
| `onEvent`           | —             | `402` / `serve` / `403` / `meter_error` / `pricing_unavailable` for your own metrics; each carries who asked (below).                                                                                            |
| `allow`             | —             | Your own veto, evaluated **before** any unit is metered, so a refused call costs the agent nothing.                                                                                                              |
| `jwks`              | fetched       | Pin the key set; removes all runtime network dependency on us.                                                                                                                                                   |
| `requireAgentMatch` | `true`        | Refuses a caller whose `AIFP-Agent-Id` names someone other than the receipt's payer. A caller naming nobody is served. `false` switches it off. Anti-accident, not anti-theft — the header is not authenticated. |
| `caseSensitive`     | `false`       | Paths and patterns are compared in lower case, as most origins serve them. `true` for an origin where `/A` and `/a` are two pages.                                                                               |
| `networkMode`       | from registry | `"live"` or `"test"`, or a function returning it, for a gate without a registry: a testnet receipt does not open a live site or the reverse. Unknown refuses a testnet receipt.                                  |
| `receiptJournal`    | —             | Admission journal for v3 self-hosted receipts; without it a shared durable store meters them.                                                                                                                    |
| `refundOnError`     | `false`       | Give the call's units back on a 5xx (Express adapter). Read the warning below first.                                                                                                                             |
| `minBatchUnits`     | `20000`       | Minimum batch the 402 advertises, in 6-dp stable minor units ($0.02). Match the server's minimum; never go below it.                                                                                             |
| `about`             | —             | `(req) => ({ title, description })` for the 402: what the page is, as plain text. See "Tell agents what a page is".                                                                                              |

**How a path is read.** A pattern is matched against the path as an origin
could resolve it: percent-decoded, `;params` dropped, empty segments and a
trailing slash dropped, in lower case. So `/PAID/PREMIUM/x` and `/%70aid/premium/x`
are the premium section, at its price, and a receipt for it opens them. A path
with a dot segment means different things to different servers, so in enforce
an agent gets a 400 `noncanonical_path` and a reader gets the page. `inspectPath`
is exported. A static `resource` mount charges whatever it is handed and reads no path.

**Operator rules.** Once a site sees which operators read it, the owner
decides per operator on the dashboard (Access rules → Operators): `allow` —
served free, unmetered, `req.aifp.mode === "exempt"`; `charge` — the gate's
own decision below, `shouldCharge` and then the receipt; `block` — 403
`AIFP-403`. The gate reads the rules from the public merchant view on every
registry refresh and applies them right after classifying the request, before
`shouldCharge`. Precedence: the rule for the caller's operator, then the rule
for its class (`ua_class`), then the default for everyone else — which is
`charge` until the owner changes it, so a site with no rules is the site it
was. A `verified_only` rule applies only once this request's AIFP receipt
verified; a User-Agent, an `AIFP-Agent-Id`, a receipt that did not verify are
claims and fall through to the next rule. Readers (`ua_class: human`) are
never matched: who pays on a page with human readers is your `shouldCharge`.
Every decision is in the event `detail` — `operator policy: block
(operator=openai)` — in shadow as in enforce, which is how the dashboard says
what a shadow gate would have done.

Every event also says **who asked**, normalised: `operator` (`openai`,
`anthropic`, `perplexity`, `google`, `microsoft`, `meta`, `bytedance`, `apple`,
`amazon`, `commoncrawl`, `aifinpay`, `unknown`), `ua_class` (`ai_crawler`,
`ai_agent_browser`, `aifp_agent`, `human`, `unknown`) and `verified`. The
mapping is `AI_AGENT_UA_TABLE` in `agents.ts` — the same table `knownAiAgent`
charges from, exported with `classifyAgent(req)`. `verified` is **true only
when the request's AIFP receipt verified**; a User-Agent is a claim, and
vulnerability scanners send `ChatGPT-User` and `Claude-SearchBot` to look
trusted. The raw User-Agent, IP and headers never appear in an event.

`refundOnError` fires after your response has already gone out. If the agent
received a body, the refunded units are units it got served for free — a slow
double-spend. Enable it only when your upstream fails _before_ doing any work,
and understand that you are trading exact metering for generosity.

---

### Shared caches

A 402, a 403, a 503, a paid response and a shadow would-be refusal carry
`Cache-Control: private, no-store, max-age=0`. `aifpGate` keeps it on a paid
response whose handler sets its own. An exempt reader's page keeps whatever your
app sets, so a CDN in front of this process can still answer an agent with a
copy it stored for a reader, and the gate never runs. Keep protected paths out
of that cache, or run the decision in front of it.

## 5. What this package does **not** do

- **It does not hold money or keys.** No custody, no funds movement. Agents
  settle on-chain to your own wallet; this package verifies a receipt and counts.
- **It does not enforce per-agent merchant policies.** Free-unit allowances,
  per-agent daily caps, blocklists and unlimited-access rules are evaluated by
  the hosted AiFinPay gateway. A second implementation of a rule you edit in our
  dashboard would be a second source of truth, and the two would disagree on
  the day it mattered. The one exception is the per-operator allow / charge /
  block policy (§4), which only this gate can apply — it is read from the
  control plane, never re-stated here. Use `allow` for rules that are
  genuinely yours.
- **Self-hosted request counters need explicit reporting.** Wire the opt-in
  `createGateReporter` below to `onEvent` to populate the dashboard's request
  counters. It does not report geography, user agents or general website visits;
  those charts require traffic through the hosted gateway.
- **It cannot bind a receipt to a caller.** A receipt is a bearer token. Anyone
  who obtains the JWT can spend the batch. The honest guarantee is **bounded
  loss**: a stolen receipt can spend at most the units the payer prepaid, and
  the post-increment counter makes overspending impossible. It is not
  non-repudiation, and `requireAgentMatch` does not make it so.

---

## Related

- [`@aifinpay/agent`](https://www.npmjs.com/package/@aifinpay/agent) — the other
  side: an SDK for the agent that pays your paywall.
- [`@aifinpay/mcp`](https://www.npmjs.com/package/@aifinpay/mcp) — MCP server
  for agents that pay through an MCP host.

MIT © AiFinPay

## Agent instructions and route discovery

Use the [payer skill](https://raw.githubusercontent.com/AiFinPay/skill/main/agent/skills/aifinpay/SKILL.md)
for an agent buying access, or the
[merchant skill](https://raw.githubusercontent.com/AiFinPay/skill/main/agent/skills/aifinpay-merchant/SKILL.md)
for a site owner integrating the gate. Skills are instructions; they do not
install or enable a payment executor.

`buildDiscoveryDocument` and HTTP 402 challenges include `instructions_url`,
`merchant_instructions_url` and `documentation_url`. A deployed integration
must use a package version that exposes these fields.
The skill at a stable linked URL can then be updated independently; installed
skill copies need updating in the agent client.

Publish `/.well-known/x402.json` on **each origin that serves gated resources**.
The helper generates it from the `resources` array supplied by your app; it
does not inspect your router or register that catalog in a central database.
Use the same resource configuration for discovery and gates to prevent drift.
Keep discovery and an API parameter catalog publicly readable. Link them from
`/llms.txt` using the same origin (or relative URLs), including on staging.
A production URL in a staging `llms.txt` can send agents to a missing catalog.

The discovery file lists resource prices and scopes. A fresh quote supplies
settlement terms; discovery is neither a receipt nor proof that a particular
client can execute the offered route.

### The home page points at both

An agent usually lands on your home page, not on a gated API path, and only
the 402 carries `how_to_pay`. So `aifpGate` and `aifpDiscovery` add one header
to every **HTML** response they let through:

```
Link: </llms.txt>; rel="alternate"; type="text/markdown"; title="AI agents: access and payment",
      </.well-known/x402.json>; rel="describedby"; type="application/json"
```

JSON responses — your API, the gate's own 402 / 403 / 503 — never carry it, a
page's own `Link` is kept beside it, and mounting both middlewares sends it
once. Mount `aifpDiscovery` with `app.use` so it sees the home page too. The
header is on by default; `discoveryLink: false` switches it off and
`discoveryLink: { llmsTxt: "/agents.md", x402: false }` moves or drops either
link. It never changes a decision, a status or a metered unit. Publish the
`llms.txt` it points at (the dashboard generates one under Integration → Agent
instructions); put the "How to pay" steps at the top of it.

## Opt-in dashboard request reporting

The reporter sends `402` challenges and gate-admitted `serve` events to the
merchant analytics API, each with the normalised `operator`, `ua_class` and
`verified` above — so the dashboard can say which operators hit your site and
whether they paid. Since 0.5.0 a `serve` that `shouldCharge` exempted is also
sent, flagged `exempt: true`, when the exempted caller was an AI crawler,
agent browser or AIFP agent (a merchant serving agents free still wants to see
them); a human reader's page view is never sent. A `serve` is emitted before
your route handler runs; it does **not** prove a successful response or
delivered content. Errors, receipt JWTs, payer IDs, IPs, User-Agents, headers
and customer content are excluded. Payments and revenue continue to come from
confirmed settlements. Against an API that predates the identity fields the
reporter falls back to the four-field shape (and stops sending exempt serves)
instead of stopping.

```ts
import { createGateReporter, aifpGate } from "@aifinpay/gate";

const merchantId = process.env.AIFP_MERCHANT_ID!;
// Keep the existing server-side merchant secret in the environment.
const reporter = createGateReporter({
  merchantId,
  merchantSecret: process.env.AIFP_MERCHANT_SECRET!,
});
// Share this reporter across all mounts in this worker process.
app.use(
  "/api/agent/genres/list",
  aifpGate({
    merchantId,
    resource: "/api/agent/genres/list",
    receiptJournal, // existing shared authoritative journal
    onEvent: reporter.onEvent,
  })
);
// In the application's existing shutdown handler, after stopping new requests:
await reporter.close();
```

Use your existing gate and authoritative journal; adding `onEvent` is sufficient.
Register the same static or prefix pattern in the merchant dashboard first.
Registry mode already emits its matched `route_pattern`; for a static mount,
set `resource` explicitly. The reporter rejects full URLs, query strings,
fragments, encoded paths and invalid patterns instead of changing their
identity. The API also rejects patterns not registered for this merchant.
The merchant secret belongs only on the server, never in browser code.
If you already have a metrics hook, compose it with `reporter.onEvent`.
Do not configure two reporters for the same gate event or combine hosted and
self-hosted reporting for a single request: that would report it twice with
different IDs.

`apiBase` defaults to `https://api.aifinpay.io` and accepts an HTTPS origin
only. The reporting API must be deployed before enabling this hook. Redirects
are never followed, so a redirect cannot forward the merchant secret.
The callback enqueues synchronously; HTTP runs later in batches of at most 50
with a 3 second request deadline. The queue includes in-flight events and holds
at most 1000; overflow drops new events. Transient errors keep the original UUID
and UTC timestamp for deduplicated retries (at most 5 attempts/15 minutes).
Permanent 4xx (except 408/429) or redirects stop reporting and discard the queue.
Create a new reporter only after fixing its credentials/configuration.

`reporter.stats` exposes `queued`, `delivered` (API acknowledgements, including
retry duplicates), `dropped`, `retries`, `lastError` (a sanitized code), `stopped`
and `closed`. Monitor these locally; an outage or overflow loses telemetry,
never payment access. This queue is in memory, so abrupt process termination
loses unsent events. No historical requests are backfilled from purchased quota.
`await reporter.flush()` attempts each event in its queue snapshot once,
returns stats and retains transient failures for background retries.
`await reporter.close()` stops acceptance, performs that one flush, then drops
remaining events and stops timers. Neither method promises delivery; with a
full queue a flush can take up to 60 seconds plus a current 3 second attempt.

### Receipt use

The same reporter tells AiFinPay how much of each receipt your gate has spent,
so the agent, the dashboard and AiFinPay's receipt record show what your
counter shows. After every paid `serve` it holds the receipt's id (never the
receipt itself) and the units left, keeping only the lowest per receipt, and
sends them on the same schedule to `POST /v1/merchants/:id/receipt-use`:

```json
{ "uses": [{ "receipt_id": "rcpt_0123456789abcdef", "remaining": 34 }] }
```

Batches hold at most 100 receipts, ordered by id. This is accounting, not
request reporting: it carries no reader data. A 404 (an API that predates the
route), a refusal or a redirect drops what is held and the next spend tries
again; a network error, timeout, 408, 429 or 5xx keeps it for the next attempt
(at most 5). Gate events are untouched either way, and no outcome reaches a
request. `reporter.stats.uses` has `queued`, `delivered`, `dropped` and
`lastError`. `conformance/vectors/receipt-use-v1.json` holds the exact bodies.

## What the gate tells AiFinPay

Every request the gate makes with your merchant secret names the gate. That is
the resource registry poll, gate events, receipt use, reporting v2 and traffic
summaries. Two headers carry it:

```text
User-Agent: aifinpay-gate-node/<version>
AIFP-Gate: pkg=node; ver=<version>; platform=express; mode=enforce; charge=agents
```

`platform` is `express` under `aifpGate` and `node` for a bare `createGate`.
`charge` is `agents` for `knownAiAgent`, `unproven` for `unprovenPays`,
`everyone` without `shouldCharge`, and `custom` for your own rule. A registry
poll made before any gate is built carries only the User-Agent.

What each request contains:

| Request     | Contains                                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| Identity    | Package, version, platform, mode and charge rule.                                                          |
| Events      | Challenges and admissions on registered patterns, with the operator and class. Never a reader's page view. |
| Receipt use | Receipt id and the units left.                                                                             |
| Traffic     | Counts per five minutes, described below.                                                                  |

Traffic summaries go out whenever a reporter is wired to the gate. Every
request the gate decides is counted once, by class (`human`, `ai_crawler`, and
so on) and outcome (`served`, `challenged`, `paid`, `blocked`, `error`). Readers
are counted too, though they are never sent as events. A script, image or font
served free is not counted. A request carrying `AIFP-Edge-Counted: 1` was
already counted by the site's edge gate and is left out of this summary, and
only out of it. For agents the summary also counts the operator
and the section: the first segment of the path, such as `/blog`. A language
prefix like `/en` is skipped.

Country comes from the `cf-ipcountry` header by default. Name another header
with `countryHeader`, or pass `countryHeader: null` to send none. The caller's
network comes only from a header you name with `networkHeader`, and it is never
sent for readers. Both must be set by your own CDN: the gate never looks an
address up.

The summary is counted in memory and sent outside the request, at most once
per five minutes. It has its own state. A 404 from an API without the route
pauses it for 6 hours, any other refusal for 24 hours; events and receipt use
carry on. `await reporter.flushTraffic()` closes the current window and sends
it, and `close()` does the same. `reporter.stats.traffic` shows what is held,
sent and dropped.

What never leaves your site: IP addresses, full paths and query strings,
User-Agents, headers, cookies, receipts and agent ids.

Turn traffic summaries off with `traffic: false` on the gate:

```ts
aifpGate({ merchantId, registry, store, onEvent: reporter.onEvent, traffic: false });
```

The identity headers are always sent.
