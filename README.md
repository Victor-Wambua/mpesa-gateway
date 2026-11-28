# mpesa-gateway

**Sandbox only. The gateway has no production mode and can only call Safaricom's sandbox. Mock mode sends nothing anywhere. In sandbox mode a prompt has been seen to reach a real phone (see "Observed" below), so use only a number you own.**

A small M-Pesa STK Push gateway on Cloudflare Workers (TypeScript, Hono, D1, a Cron Trigger). It takes a
payment request, sends an STK Push, receives Daraja's callback, double-checks it with an STK Query, keeps a
strict state machine and an append-only double-entry journal, and shows all of it in a live inspector page.

It is the money core behind three portfolio demos: `duka-storefront` (shop), `duka-admin` (back office) and
`kiosk-pay` (kiosk sales app). Its default mode is a deterministic **mock Daraja** that runs inside the Worker.
A **sandbox** mode for Safaricom's test environment is unit-tested against a fake and has been run against the
real Daraja sandbox: real prompts, cancelled and no-response results, and two KES 1 payments completed with a
PIN. That is a small sample; see "What is verified, and what is not" below.

![Inspector after a success](docs/screenshots/inspector-success.png)

## What it is, and what it is not

| It is                                                             | It is not                                                  |
| ----------------------------------------------------------------- | ---------------------------------------------------------- |
| A sandbox gateway that shows how an STK Push flow can fail safely | A production payment service. There is no production mode  |
| Idempotent creates, a state machine, a balanced journal, webhooks | Refunds, reversals, B2C payouts, settlement or bank files  |
| Honest about what it has and has not verified                     | Verified against Safaricom's official Daraja documentation |
| Usable from a static demo with a capped, publishable key          | A place to keep secrets in a browser (no browser can)      |

## Architecture

```
 duka-storefront / duka-admin / inspector (browser, publishable key)
            |  POST /v1/payments (Idempotency-Key)     GET /v1/payments/:id, /events, /feed
            v
 +---------------------------- Cloudflare Worker (Hono) ----------------------------+
 |  auth + CORS + rate limits ->  gateway core  -> DarajaClient interface             |
 |                                 |  state machine (pure)        |                    |
 |                                 |  journal (double entry)      +-> MockDaraja       |
 |                                 |  webhooks (signed, retried)  |   (in-Worker,      |
 |                                 v                              |    deterministic)  |
 |                           D1 (SQLite)                          +-> SandboxDaraja    |
 |   payments, payment_events*, callbacks*, journal_entries*,         (sandbox.        |
 |   idempotency_keys, webhook_deliveries, rate_limits               safaricom.co.ke) |
 |   (* append-only, enforced by triggers)                                            |
 |                                                                                    |
 |  POST /v1/daraja/callback/:CALLBACK_TOKEN  <-- Daraja (or the mock) result callback |
 |  Cron, every minute: query stuck payments, time out, retry webhooks                |
 |  Static assets: the inspector at /                                                 |
 +------------------------------------------------------------------------------------+
```

Both modes share one code path above `DarajaClient` (`src/daraja/types.ts`), so every test exercises the real
gateway logic. In mock mode the simulated callbacks are delivered through the gateway's real callback route.

## The state machine

```
created -> requested -> pending -> succeeded | failed | cancelled | timed_out
                 \            \
                  \            +-> needs_review   (callback/query disagree, callback fields mismatch,
                   \                               unverified success at the deadline)
                    +-> needs_review              (STK Push outcome unknown: network error or 5xx)

timed_out -> needs_review                         (late success only, flag late_success)
```

- `created` and `requested` are internal; the API reports them as `pending`.
- Terminal states never change, with one exception: a success that arrives after `timed_out` moves the
  payment to `needs_review` with the flag `late_success`. It is never silently turned into `succeeded`, and
  never dropped.
- ResultCode mapping: `0` succeeded, `1032` cancelled, `1037` timed out, everything else (including `1`,
  `2001` and unknown codes) failed, with the raw code and description stored. An unknown code never becomes
  success.
- A **success callback is not final on its own**. It must match the stored amount and (when the callback
  carries one) the phone hash, and an STK Query must agree. If the query disagrees, the gateway trusts the
  query and flags `callback_query_mismatch`.
- Only a verified success posts to the journal: Dr `mpesa_clearing` / Cr `merchant_payable`, integer cents,
  in the same D1 transaction as the state change. `needs_review` payments are never posted.

The transition table is a pure function in `src/core/state.ts`, covered by property tests.

A `late_success` run in the inspector: two "still processing" queries, the deadline, then the success
callback, flagged for review and not posted:

![Inspector after a late success](docs/screenshots/inspector-late-success.png)

## Failure modes

| What happens                           | What the gateway does                                                                                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The callback never arrives             | After 60 s the cron sends an STK Query. If the query gives a final code, that settles it. At the deadline (90 s by default) it queries once more, then marks `timed_out`. |
| The callback arrives twice             | A unique constraint on `(checkout_request_id, kind)` catches the replay. It is acknowledged with 200, counted, shown in the timeline and listed in reconciliation.        |
| The callback arrives late              | If the payment already timed out, a success moves it to `needs_review` (`late_success`) and into the exceptions list. Late failures are ignored.                          |
| Callback and query disagree            | The query wins. The payment goes to `needs_review` with `callback_query_mismatch`, and nothing is posted.                                                                 |
| Callback fields do not match           | Wrong amount or phone: `needs_review` with `callback_field_mismatch`.                                                                                                     |
| Success callback, query unavailable    | Stays `pending` with the callback held; the cron retries the query. If the deadline passes first: `needs_review` with `unverified_success`.                               |
| The STK Push call fails in transit     | Unknown outcome (a prompt may have reached the phone): `needs_review` with `push_outcome_unknown`. An explicit 4xx rejection is `failed`.                                 |
| Callback arrives before our push reply | It cannot be matched yet; it is stored as unmatched and the payment is settled by the STK Query instead.                                                                  |
| A wrong callback token                 | Same 200 answer as always; nothing is processed. The route never reveals internals.                                                                                       |
| The cron stops running                 | Reconciliation lists payments still pending two minutes past their deadline as `stuck_pending`.                                                                           |

## Security and privacy

- **No secrets in the repo.** Secrets come from Worker secrets. `.dev.vars.example` holds names and fake
  values only.
- The **full phone number exists only in the outbound STK Push request**. The gateway stores an HMAC of it
  (`PHONE_HASH_SECRET`) and a masked form (`2547****123`). Every read response and every timeline entry is
  masked. Passwords, passkeys, tokens and the callback token are redacted from stored Daraja bodies.
  (Mock mode only: the simulated Daraja keeps the number inside an undelivered callback body, and deletes
  that row as it delivers it.)
- The callback URL contains an unguessable per-deployment `CALLBACK_TOKEN`, compared in constant time.
- **A static browser app cannot keep a secret.** The inspector and the shop demo use a _publishable_ key,
  which is public by design. It can create payments for the demo merchant only, capped at
  `PUBLISHABLE_MAX_AMOUNT` (1,000 KES by default), rate limited per IP and per phone, and read those
  payments back with phone numbers masked. Because every visitor shares that key, visitors can see each
  other's demo payments (masked). It cannot refund anything (nothing can). Server-side callers use
  the secret key (`GATEWAY_SECRET_KEY`). The demo merchant is sandbox only.
- Outbound webhooks are signed: `X-Gateway-Signature: t=<unix>,v1=<hex HMAC-SHA256 over "t.body">`.
  `verifyWebhook` in `src/core/signing.ts` shows the receiver side, including a replay window.
- The journal, events and callbacks tables are append-only: D1 triggers abort any `UPDATE` or `DELETE`, and
  payments can never be deleted.
- The inspector makes no third-party requests and ships a strict Content-Security-Policy (`public/_headers`).

## Free-plan limits

Designed for the Workers Free plan as described at the time of writing (check Cloudflare's current limits):

- **10 ms CPU per request.** Work per request is a handful of D1 queries, a few HMAC/SHA-256 digests via
  WebCrypto and small JSON bodies. No heavy crypto or parsing.
- **50 subrequests per invocation.** The cron caps itself at 20 STK Queries (plus at most one OAuth refresh)
  and 20 webhook attempts per run; whatever it does not reach is picked up next minute. The OAuth token is
  cached in D1 until two minutes before it expires, so most calls do not refresh it. Mock mode makes no
  external calls at all.
- **5 cron triggers.** One is used (`* * * * *`).
- In mock mode, reading a payment (`GET /v1/payments/:id`) also brings it up to date (delivers due mock callbacks, runs a due query
  or timeout for that one payment), so the live demo does not depend on cron cadence. Sandbox mode calls
  Daraja only from the create call, the callback's verification query, the cron and the explicit refresh
  endpoint (rate limited to once per 5 s per payment).

## Run locally (mock mode)

Requires Node 22+.

```sh
npm install
npm run dev        # copies .dev.vars.example to .dev.vars, applies D1 migrations locally, starts wrangler dev
open http://localhost:8787
```

Other scripts: `npm test` (Vitest in the Workers runtime against a real local D1), `npm run test:e2e`
(Playwright against `wrangler dev`; set `PW_CHROMIUM` or `CHROME_PATH` to use a local Chromium),
`npm run lint`, `npm run typecheck`, `npm run build` (`wrangler deploy --dry-run`).

`wrangler dev` does not fire the cron on its own. Mock mode does not need it (see above). To run it by hand,
start with `npx wrangler dev --test-scheduled` and call `curl "http://localhost:8787/__scheduled"`.

## Switch to sandbox mode

Set these (names only; never commit the values):

| Name                     | Kind   | Purpose                                                          |
| ------------------------ | ------ | ---------------------------------------------------------------- |
| `DARAJA_MODE`            | var    | `sandbox` (default `mock`)                                       |
| `PUBLIC_BASE_URL`        | var    | The Worker's public origin, used to build the callback URL       |
| `DARAJA_CONSUMER_KEY`    | secret | Daraja app consumer key                                          |
| `DARAJA_CONSUMER_SECRET` | secret | Daraja app consumer secret                                       |
| `DARAJA_SHORTCODE`       | secret | Business short code                                              |
| `DARAJA_PASSKEY`         | secret | Lipa na M-Pesa Online passkey                                    |
| `CALLBACK_TOKEN`         | secret | Unguessable path segment for the callback route (24+ characters) |
| `PHONE_HASH_SECRET`      | secret | Key for the stored phone-number HMAC                             |
| `GATEWAY_SECRET_KEY`     | secret | Optional. Server-side API key for the demo merchant              |
| `APPROVED_PHONES`        | secret | Optional, sandbox only. Comma-separated numbers allowed a prompt |
| `WEBHOOK_SIGNING_SECRET` | secret | Optional. Signs outbound webhooks                                |
| `ALLOWED_ORIGINS`        | var    | Comma-separated browser origins allowed by CORS                  |

Tunables (vars, see `wrangler.jsonc`): `PAYMENT_TIMEOUT_SECONDS`, `STUCK_QUERY_AFTER_SECONDS`,
`MOCK_CALLBACK_DELAY_MS`, `PUBLISHABLE_MAX_AMOUNT`, `RATE_LIMIT_IP_PER_MINUTE`,
`RATE_LIMIT_PHONE_PER_10_MINUTES`, `DEMO_PUBLISHABLE_KEY`.

In sandbox mode a missing required setting makes `/v1/health` return 503 and the API answer
`503 not_configured`; it never falls back to mock silently.

## Deploy

There is no deploy step in CI on purpose. To deploy by hand:

```sh
npx wrangler login
npx wrangler d1 create mpesa-gateway            # paste the database_id into wrangler.jsonc
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put CALLBACK_TOKEN          # repeat for each secret in the table above
npx wrangler secret put PHONE_HASH_SECRET
npx wrangler deploy
```

Secrets can also be set in the Cloudflare dashboard. Set `ALLOWED_ORIGINS` to the storefront and admin
origins. For sandbox mode, also set `DARAJA_MODE=sandbox` and `PUBLIC_BASE_URL`, and register nothing else:
the callback URL is sent with each STK Push.

## API

See [docs/API.md](docs/API.md) for every endpoint with request and response examples. In short:

`POST /v1/payments`, `GET /v1/payments/:id`, `GET /v1/payments?reference=`, `POST /v1/payments/:id/refresh`,
`GET /v1/payments/:id/events`, `GET /v1/feed`, `GET /v1/reconciliation?date=`, `GET /v1/health`,
`GET /v1/config`, and the callback route `POST /v1/daraja/callback/:token`.

Design choices and their reasons are in [docs/DECISIONS.md](docs/DECISIONS.md).

## What is verified, and what is not

**Verified by tests** (Vitest in the Workers runtime with a real local D1, plus Playwright):

- the state machine, including property tests that terminal states never change except by late success and
  that unknown codes never become success;
- idempotency (replay, conflict, concurrent requests with one key, one in-flight payment per reference);
- every mock scenario end to end through the real HTTP routes, including duplicate callback, late success
  and callback/query disagreement, and that two runs give identical results;
- journal invariants: property tests over random mixes of scenarios that the books balance and every
  success has exactly one posting; triggers that block updates and deletes;
- phone normalisation, the STK password and Nairobi timestamp, redaction, rate limits, webhook signing,
  delivery, backoff and give-up; API response shapes, auth, CORS and the callback route;
- the sandbox client's request construction, token caching and response handling, against a scripted fake;
- the inspector loads, runs a payment to success, makes no third-party requests and has no horizontal scroll
  at 320 px.

**Observed against the real Safaricom sandbox (2026-11-28, two payments to the published test number, KES 1 and
KES 10, through the separate `--env sandbox` Worker):**

- OAuth with the consumer key and secret returned a token; the STK Push body (password
  `base64(shortcode + passkey + timestamp)`, Nairobi timestamp) was accepted with `ResponseCode "0"` and a real
  `CheckoutRequestID`.
- One payment received a real callback after about 16 seconds (`Body.stkCallback`, `ResultCode 1032`,
  "Request Cancelled by user."), which the gateway recorded as `cancelled`.
- The other received no callback at all. The STK Query then answered HTTP 429 (a spike-arrest fault) and, on later
  tries, `500.001.1001` "The transaction does not Exist", which the gateway treated as "still being processed";
  it timed the payment out at the deadline and flagged `no_result_before_deadline`.
- A later test by the owner showed the sandbox sends a real STK prompt to a real Safaricom phone. Two payments
  to the owner's own number ended with real results: `1032` "Request Cancelled by user" (callback after about
  8 seconds) and `1037` "No response from user" (callback after about 26 seconds, mapped to `timed_out`). An
  earlier version of these docs implied the sandbox would not prompt a phone; that was an assumption, and it
  was wrong.
- **Two successes, completed by the owner with a PIN (2026-11-28):** two KES 1 payments from the owner's own numbers.
  - First (direct from the inspector): the callback arrived 9 seconds after the push with `ResultCode 0`, a real
    receipt number and `CallbackMetadata.Item` entries for `Amount`, `MpesaReceiptNumber`, `Balance` (present with
    no `Value`), `TransactionDate` and `PhoneNumber`. The first STK Query, 6 seconds later, answered `500.001.1001`
    with an empty message (treated as still being processed); the second, 15 seconds after that, answered
    `ResultCode 0`. Only then did the gateway mark the payment `succeeded` and post it to the journal, which
    balanced.
  - Second (through the Duka storefront's sandbox option): a first attempt was cancelled (`1032`); a retry the same
    minute succeeded, with the callback after 11 seconds and an STK Query `ResultCode 0` 3 seconds later.
  - Two payments are a small sample. This project has not checked whether a sandbox success debits a real wallet.
- **A payment taken through KioskPay (the kiosk app) to the sandbox:** the prompt reached the owner's phone and was
  not approved in time, so Safaricom sent `1037` "No response from user" after 26 seconds; the gateway and the app
  both recorded it as timed out.

**Checked against Safaricom's official "M-Pesa Express Simulate" page (read in the Daraja portal on 2026-11-28):**

- The STK Push request fields, the password construction `base64(Shortcode + Passkey + Timestamp)`, the
  `YYYYMMDDHHmmss` timestamp, the `2547XXXXXXXX` phone format, the `AccountReference` limit of 12 characters and
  the `TransactionDesc` limit of 13 (the gateway truncates both), the response fields, and the unsuccessful and
  successful callback shapes (`Body.stkCallback`, `CallbackMetadata.Item` with `Amount`, `MpesaReceiptNumber`,
  `TransactionDate`, `PhoneNumber`) all match what the gateway sends and parses.
- The page documents `500.001.1001` under three different meanings (merchant does not exist, wrong credentials,
  and "Unable to lock subscriber, a transaction is already in process", with advice to wait at least a minute
  between requests to the same subscriber). The gateway also saw `500.001.1001` "The transaction does not Exist"
  from the STK Query, which that page does not list. So that code cannot be read as one thing.
- The page does not say how to obtain a success in the sandbox. It points to the in-portal Daraja Simulator
  (with predefined test data) and a Postman collection. Neither was used here.

**Still not verified:**

- More than two successful payments, larger amounts, and whether a sandbox success debits a real wallet.
- The STK Query documentation page, and result-code meanings other than 0 and 1032.
- The sandbox's retry behaviour and timing under load.
- The mock's result descriptions and timings are illustrative, not Safaricom's.
- Cloudflare free-plan limits are as described when this was written.

## Licence

MIT. All sample data is synthetic.
