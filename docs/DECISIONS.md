# Decisions

Short records of the choices that shape this gateway, and why.

## 1. Cloudflare Worker + Hono + D1 + one Cron Trigger

One deployable serves the API, the callback route and the inspector (Workers static assets). D1 gives real
SQL constraints and transactions (`batch()`), which the money rules lean on. One cron trigger every minute
covers stuck payments, timeouts and webhook retries, well inside the free plan's five.

## 2. A `DarajaClient` interface with a mock and a sandbox implementation

The gateway only knows `stkPush()` and `stkQuery()`. The mock and the sandbox client both implement them, so
the tests run the real gateway code (state machine, verification, journal) and only the last hop differs.
The mock builds the same request bodies as the sandbox client (password, timestamp and all), so the
inspector shows realistic, redacted traffic.

## 3. The mock is deterministic and delivers callbacks through the real route

Each scenario's behaviour is a pure function of `(scenario, time since the push)`. Callbacks are written to
a `mock_outbox` table with a delivery time and sent, in-process, to `POST /v1/daraja/callback/:token`, so
the callback route is exercised exactly as Daraja would exercise it. Tests drive a fake clock; the live
demo uses `waitUntil` timers for near-term deliveries and catches up on read and in the cron for later ones
(`late_success`). In-process delivery also avoids a Worker fetching its own URL.

## 4. A success callback is a claim, not a fact

A success callback is held until (a) amount and phone hash match what we sent and (b) an STK Query returns 0. The spec asks for the query in sandbox mode; we do it in both modes so there is one code path and the
mock can demonstrate the disagreement case. If the query disagrees, the query wins and a person reviews
it (`callback_query_mismatch`). Failure callbacks are accepted directly: wrongly failing is recoverable
(the customer retries), wrongly succeeding ships goods for money that never arrived.

## 5. Terminal means terminal, except late success

After `succeeded`, `failed`, `cancelled`, `timed_out` or `needs_review`, events are recorded but ignored.
The one exception is a success after `timed_out`: money may really have moved, so dropping it would lose
it and accepting it would contradict what the shop was already told. It goes to `needs_review` with
`late_success` and appears in reconciliation exceptions.

## 6. Unknown outcomes go to review, not to failure

If the STK Push call times out, errors at the network level, or returns 5xx, we cannot know whether a
prompt reached the phone, and we have no CheckoutRequestID to query. Marking it `failed` invites a second
charge on retry, so it is `needs_review` (`push_outcome_unknown`). An explicit 4xx rejection is `failed`.

## 7. Optimistic locking plus guarded writes in one transaction

Every transition is one D1 batch: `UPDATE payments ... SET version = version + 1, transition_id = <fresh
random token> WHERE id = ? AND version = ?`, followed by events, journal lines and webhook rows that are each
inserted only `WHERE EXISTS (payment at the new version with that token)`. If the update lost a race,
nothing else lands. The token matters: an earlier version of this code guarded on the version number alone,
which a losing writer computes too, so parallel polls could attach a second "timed out" event to the
winner's update. `test/concurrency.test.ts` pins this. The journal's
`UNIQUE (payment_id, posting_kind, direction)` is a second guarantee against double posting.

## 8. Idempotency in the same transaction as the payment

The `Idempotency-Key` row and the payment row are inserted in one batch. The stored request hash is an HMAC
of the canonical JSON body (keys sorted), so key order and whitespace do not matter and the hash cannot be
reversed to a phone number. Same key + same body returns the existing payment with 200; a different body
is 409. Concurrent duplicates lose on the primary key and are answered as replays. Validation failures do
not consume the key.

## 9. One in-flight payment per reference

A partial unique index on `(merchant_id, reference) WHERE state IN ('created','requested','pending')` makes
a second concurrent payment for the same order impossible at the database level, while still allowing a
retry once the first is final.

## 10. Append-only journal and audit tables

Double entry, integer cents, Dr `mpesa_clearing` / Cr `merchant_payable` on a verified success. D1 triggers
abort `UPDATE`/`DELETE` on `journal_entries`, `payment_events` and `callbacks`, and `DELETE` on `payments`.
Corrections, when they exist, will be new postings, never edits. `needs_review` payments are not posted:
the money's status is unknown until a person decides, and reconciliation lists them.

## 11. Privacy: hash and mask, never store the number

The full phone number is needed only in the STK Push request. We store an HMAC (`PHONE_HASH_SECRET`; a plain
hash of a 9-digit space is trivially reversible) for matching callbacks and rate limiting, plus a masked
form for display. Stored Daraja bodies pass through one `redact()` function that masks phone numbers by key,
by callback item and by value, and removes passwords, tokens and the callback token.

## 12. The callback route always says 200

Daraja's retry behaviour and timeouts are not verified here, and an informative error tells an attacker
what exists. So the route answers the same `200 Accepted` for a wrong token, bad JSON, an unknown
CheckoutRequestID, a replay or a real result, and does its work idempotently. The token is compared in
constant time.

## 13. Publishable and secret keys

The storefront and admin demos are static sites; anything in them is public. Instead of pretending
otherwise, the demo uses a publishable key with hard limits (demo merchant only, small amounts, per-IP and
per-phone rate limits, masked reads, no refunds) and the gateway is sandbox-only. Server-side integrations
use a secret key from a Worker secret. Keys are stored as SHA-256 hashes.

## 14. Webhooks: signed, stored, retried by the cron

`X-Gateway-Signature: t=<unix>,v1=<hex HMAC-SHA256 over "t.body">`, the familiar Stripe-style scheme, so
receivers can reject replays by timestamp. Delivery rows are created in the same transaction as the state
change, then sent by the cron with exponential backoff (1 to 60 minutes, 8 attempts). Sending from the cron
keeps request latency low and the per-invocation subrequest count bounded.

## 15. Free-plan budget

10 ms CPU and 50 subrequests per invocation. Requests do a few indexed D1 queries and WebCrypto digests. The
cron caps itself at 20 queries and 20 webhooks per run; the OAuth token is cached in D1 until two minutes
before expiry. Nothing financial is ever pruned; only rate-limit windows older than a day are deleted.

## 16. Mock-mode reads catch up

`wrangler dev` does not fire crons, and a visitor should not wait for the next minute boundary. In mock
mode, reading a payment delivers due mock callbacks and runs any due query or timeout for
that payment. It is the same `advance()` the cron uses. Sandbox mode never calls Daraja from a read.

## 17. Honest verification boundaries

The official Daraja documentation could not be read while building this. Field names, the password
construction, result codes and the "still processing" error follow the commonly documented contract and
are labelled "not verified against Safaricom" in code and docs. The sandbox client is tested only against a
scripted fake. Until the owner runs it against the real sandbox, it is untested there.
