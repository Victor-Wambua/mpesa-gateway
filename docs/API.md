# API

Base path `/v1`. JSON in and out. Amounts are whole **KES integers**; times are **ISO-8601 UTC**.
This contract is fixed: `duka-storefront` and `duka-admin` are built against it, and
`test/contract.test.ts` pins the shapes below.

Every response is either

```json
{ "data": ... }
```

or

```json
{
  "error": {
    "code": "validation_error",
    "message": "phone must be a Kenyan mobile number: ...",
    "field": "phone"
  }
}
```

`field` is present only when one input is to blame. Examples below use synthetic data from a local mock run.

## Authentication

`Authorization: Bearer <key>` on every endpoint except `/v1/health`, `/v1/config` and the Daraja callback.

| Key kind      | Where it lives                                 | Can do                                                                                                  |
| ------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `publishable` | In browser code. Public by design              | Create payments for its merchant up to `PUBLISHABLE_MAX_AMOUNT` (default 1,000 KES); read its payments. |
| `secret`      | Server side only (`GATEWAY_SECRET_KEY` secret) | Create payments up to 150,000 KES; read its payments.                                                   |

Neither kind can refund: there is no refund endpoint. Phone numbers are masked in every response for both.
A static browser app cannot keep a secret, so the demos use the publishable key, and the demo merchant is
sandbox-only, capped and rate limited.

## CORS

Browser origins listed in `ALLOWED_ORIGINS` (comma-separated) are allowed. Allowed request headers:
`Authorization`, `Content-Type`, `Idempotency-Key`. `Retry-After` is exposed.

## Error codes

| HTTP | `code`                     | When                                                                         |
| ---- | -------------------------- | ---------------------------------------------------------------------------- |
| 400  | `idempotency_key_required` | `POST /v1/payments` without `Idempotency-Key`                                |
| 400  | `invalid_json`             | Body is not JSON                                                             |
| 400  | `validation_error`         | Bad query parameter or a malformed `Idempotency-Key` (8-128 printable chars) |
| 401  | `unauthorized`             | Missing or unknown key                                                       |
| 404  | `not_found`                | No such payment for this merchant, or no such route                          |
| 409  | `idempotency_conflict`     | Same `Idempotency-Key`, different body                                       |
| 409  | `reference_pending`        | A payment for this `reference` is still in flight                            |
| 422  | `validation_error`         | Body field invalid (see `field`)                                             |
| 422  | `amount_exceeds_key_cap`   | Publishable key over its cap                                                 |
| 429  | `rate_limited`             | Too many requests; see `Retry-After` (seconds)                               |
| 500  | `internal_error`           | Unexpected. No internals are returned                                        |
| 503  | `not_configured`           | Required settings are missing on this deployment                             |

## The Payment object

```json
{
  "id": "pay_26ab820276ecd6c6e58b17e1",
  "reference": "curl-1",
  "amount": 150,
  "currency": "KES",
  "phone_masked": "2547****111",
  "status": "succeeded",
  "result_code": 0,
  "result_desc": "The service request is processed successfully.",
  "mpesa_receipt": "MOCKEBFCD9",
  "checkout_request_id": "ws_CO_MOCK_ced2ff1d343bf01c795e",
  "created_at": "2026-11-28T11:46:52.581Z",
  "updated_at": "2026-11-28T11:46:55.615Z",
  "expires_at": "2026-11-28T11:48:22.581Z",
  "flags": []
}
```

- `status`: `pending` | `succeeded` | `failed` | `cancelled` | `timed_out` | `needs_review`.
- `result_code`, `result_desc`, `mpesa_receipt`, `checkout_request_id` are omitted until known.
- `flags` explain anything unusual: `settled_by_query`, `no_result_before_deadline`, `late_success`,
  `callback_query_mismatch`, `callback_field_mismatch`, `unverified_success`, `push_outcome_unknown`.
- Mock receipts start with `MOCK` and are synthetic.

## POST /v1/payments

Headers: `Authorization`, **`Idempotency-Key` (required)**, `Content-Type: application/json`.

```json
{
  "amount": 150,
  "phone": "0712000111",
  "reference": "order-1042",
  "description": "Unga 2kg",
  "scenario": "success"
}
```

| Field         | Rules                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| `amount`      | Integer, 1 to 150000. Publishable keys: up to `PUBLISHABLE_MAX_AMOUNT`.                                    |
| `phone`       | `07XXXXXXXX`, `01XXXXXXXX`, `+2547XXXXXXXX`, `2547XXXXXXXX` (and `2541...`). Normalised to `2547XXXXXXXX`. |
| `reference`   | Your order id, 1-64 chars of `A-Z a-z 0-9 . _ : -`. At most one in-flight payment per reference.           |
| `description` | Optional, at most 40 chars.                                                                                |
| `scenario`    | Mock mode only (rejected otherwise). One of the scenarios in `/v1/config`. Default `success`.              |

Unknown fields are rejected.

Responses:

- **202** `{ "data": Payment }`: a new payment. Usually `pending` with a `checkout_request_id`. It can also be
  `failed` (Daraja rejected the push) or `needs_review` with `push_outcome_unknown` (no usable answer).
- **200** `{ "data": Payment }`: the same `Idempotency-Key` and the same body (key order and whitespace do
  not matter) were seen before. You get that payment, in its current state, and no new STK Push is sent.
- **409** `idempotency_conflict`: same key, different body.
- **409** `reference_pending`, **422**, **429** as above.

Rate limits (defaults): 20 creates per minute per client IP, 5 per 10 minutes per phone number.

```sh
curl -X POST http://localhost:8787/v1/payments \
  -H 'Authorization: Bearer pk_sandbox_duka_demo_4f9c2a7e' \
  -H 'Idempotency-Key: 6c0f8a8e-6a43-4c1e-9a43-0d0f2b6b1e57' \
  -H 'Content-Type: application/json' \
  -d '{"amount":150,"phone":"0712000111","reference":"curl-1","scenario":"success"}'
```

```json
{
  "data": {
    "id": "pay_26ab820276ecd6c6e58b17e1",
    "reference": "curl-1",
    "amount": 150,
    "currency": "KES",
    "phone_masked": "2547****111",
    "status": "pending",
    "created_at": "2026-11-28T11:46:52.581Z",
    "updated_at": "2026-11-28T11:46:52.586Z",
    "expires_at": "2026-11-28T11:48:22.581Z",
    "flags": [],
    "checkout_request_id": "ws_CO_MOCK_ced2ff1d343bf01c795e"
  }
}
```

## GET /v1/payments/:id

`{ "data": Payment }`. The poll target for the shop: poll about once a second while `pending`, then stop.
404 if the payment does not belong to the key's merchant.

## GET /v1/payments?reference=&limit=&cursor=

Newest first. `limit` 1-100 (default 20). Pass `next_cursor` back as `cursor` for the next page.

```json
{ "data": { "items": [Payment, ...], "next_cursor": "MTc5NjQ3NDQxMjU4MXxwYXlfMjZhYjgy" } }
```

`next_cursor` is `null` on the last page.

## POST /v1/payments/:id/refresh

Forces an STK Query now (and applies the deadline if it has passed). Returns `{ "data": Payment }`.
Rate limited to once per 5 seconds per payment (429 with `Retry-After`). A settled payment is returned as is.

## GET /v1/payments/:id/events

The timeline for the inspector, oldest first. `detail` holds the real Daraja request, response or callback
body, redacted: phone numbers masked, `Password` and tokens replaced with `[redacted]`, and the callback
token removed from `CallBackURL`.

```json
{
  "data": [
    {
      "id": 3,
      "at": "2026-11-28T11:46:52.586Z",
      "kind": "request_sent",
      "summary": "STK Push sent to Daraja (mock)",
      "detail": {
        "request": {
          "BusinessShortCode": "600000",
          "Password": "[redacted]",
          "Timestamp": "20261128144652",
          "TransactionType": "CustomerPayBillOnline",
          "Amount": 150,
          "PartyA": "2547****111",
          "PartyB": "600000",
          "PhoneNumber": "2547****111",
          "CallBackURL": "https://gateway.invalid/v1/daraja/callback/[redacted]",
          "AccountReference": "curl-1",
          "TransactionDesc": "Payment"
        }
      }
    },
    {
      "id": 6,
      "at": "2026-11-28T11:46:55.612Z",
      "kind": "callback_received",
      "summary": "Success callback received (fields match); verifying with STK Query",
      "detail": {
        "callback": {
          "Body": {
            "stkCallback": {
              "MerchantRequestID": "mock-mr_22f94cf25b858a46",
              "CheckoutRequestID": "ws_CO_MOCK_ced2ff1d343bf01c795e",
              "ResultCode": 0,
              "ResultDesc": "The service request is processed successfully.",
              "CallbackMetadata": {
                "Item": [
                  { "Name": "Amount", "Value": 150 },
                  { "Name": "MpesaReceiptNumber", "Value": "MOCKEBFCD9" },
                  { "Name": "TransactionDate", "Value": 20261128144652 },
                  { "Name": "PhoneNumber", "Value": "2547****111" }
                ]
              }
            }
          }
        }
      }
    },
    {
      "id": 9,
      "at": "2026-11-28T11:46:55.615Z",
      "kind": "state_changed",
      "summary": "Payment succeeded: callback verified by STK Query",
      "detail": {},
      "from_state": "pending",
      "to_state": "succeeded"
    }
  ]
}
```

`kind` is one of `request_sent`, `daraja_accepted`, `callback_received`, `query_sent`, `query_result`,
`state_changed`, `webhook_sent`, `flagged`. `state_changed` events carry `from_state`/`to_state`, which use
the internal state names (including `created` and `requested`). In mock mode, `CallBackURL` shows
`gateway.invalid` because callbacks are delivered in-process.

## GET /v1/feed?since=&limit=

Payment creations and state changes for the key's merchant, in order, for the admin to poll. Start without
`since`; then pass the returned `next_cursor` each time. `limit` 1-200 (default 50). When there is nothing
new, `items` is empty and `next_cursor` is unchanged.

```json
{
  "data": {
    "items": [
      {
        "cursor": "1",
        "at": "2026-11-28T11:46:52.581Z",
        "type": "payment.created",
        "from_state": null,
        "to_state": "created",
        "status": "pending",
        "payment": { "id": "pay_26ab820276ecd6c6e58b17e1", "status": "succeeded", "...": "..." }
      },
      {
        "cursor": "9",
        "at": "2026-11-28T11:46:55.615Z",
        "type": "payment.state_changed",
        "from_state": "pending",
        "to_state": "succeeded",
        "status": "succeeded",
        "payment": { "...": "..." }
      }
    ],
    "next_cursor": "9"
  }
}
```

`status` is the public status after that change; `payment` is the payment's **current** snapshot.

## GET /v1/reconciliation?date=YYYY-MM-DD

Payments created on that **Africa/Nairobi** calendar day (00:00-24:00 EAT, UTC+3).

```json
{
  "data": {
    "date": "2026-11-28",
    "timezone": "Africa/Nairobi",
    "from": "2026-11-27T21:00:00.000Z",
    "to": "2026-11-28T21:00:00.000Z",
    "totals": { "count": 5, "amount_kes": 690 },
    "by_status": {
      "pending": { "count": 0, "amount_kes": 0 },
      "succeeded": { "count": 4, "amount_kes": 540 },
      "failed": { "count": 0, "amount_kes": 0 },
      "cancelled": { "count": 0, "amount_kes": 0 },
      "timed_out": { "count": 0, "amount_kes": 0 },
      "needs_review": { "count": 1, "amount_kes": 150 }
    },
    "ledger": {
      "balanced": true,
      "day": { "debit_cents": 54000, "credit_cents": 54000, "balanced": true },
      "all_time": { "debit_cents": 54000, "credit_cents": 54000, "balanced": true },
      "succeeded_without_posting": [],
      "postings_without_success": [],
      "note": "needs_review payments are never posted; they wait for a person to resolve them."
    },
    "exceptions": [
      {
        "type": "late_success",
        "payment_id": "pay_3b4f0308a0fec4a97feaf929",
        "reference": "demo-mx0cizdt-b8j4",
        "amount": 150,
        "status": "needs_review",
        "created_at": "2026-11-28T11:47:48.512Z"
      }
    ],
    "unmatched_callbacks": 0
  }
}
```

`ledger.balanced` is true only when debits equal credits (for the day and all time), every succeeded
payment has exactly one capture posting of the right amount, and nothing else is posted.

Exception `type`s: `late_success`, `callback_query_mismatch`, `callback_field_mismatch`,
`unverified_success`, `push_outcome_unknown`, `stuck_pending` (still pending two minutes past its deadline),
`duplicate_callbacks_ignored` (with `count`). `unmatched_callbacks` counts callbacks that day whose
CheckoutRequestID matched no payment.

## GET /v1/health

No auth. `200 { "data": { "ok": true, "mode": "mock", "db": true, "configured": true } }`, or 503 with
`ok: false` when D1 is unreachable or required settings are missing (their names are not revealed).

## GET /v1/config

No auth. Mode, limits, timeouts, mock scenarios and the demo publishable key. Never secrets.

```json
{
  "data": {
    "mode": "mock",
    "currency": "KES",
    "limits": {
      "amount_min": 1,
      "amount_max": 150000,
      "publishable_key_max_amount": 1000,
      "payments_per_ip_per_minute": 20,
      "payments_per_phone_per_10_minutes": 5,
      "refresh_min_interval_seconds": 5
    },
    "timeouts": {
      "payment_timeout_seconds": 90,
      "stuck_query_after_seconds": 60,
      "mock_callback_delay_ms": 3000
    },
    "scenarios": [
      "success",
      "insufficient_funds",
      "wrong_pin",
      "cancelled_by_user",
      "timeout_no_callback",
      "duplicate_callback",
      "late_success",
      "callback_then_query_disagree"
    ],
    "demo_publishable_key": "pk_sandbox_duka_demo_4f9c2a7e",
    "configured": true,
    "moves_real_money": false,
    "phone_policy": "any_number_simulated"
  }
}
```

In sandbox mode `moves_real_money` is `null` (unknown: Safaricom's sandbox has been seen to send a real prompt to a
real phone, and what a sandbox success does has not been tested) and `phone_policy` is `"any_number"`, or
`"approved_numbers_only"` when the owner has set the optional `APPROVED_PHONES` secret. A payment for any other number
is then refused with `403 phone_not_approved` before anything is sent to Safaricom. The numbers are never listed.

## Mock scenarios

| `scenario`                     | Callback                                    | STK Query says                   | Ends as                                           |
| ------------------------------ | ------------------------------------------- | -------------------------------- | ------------------------------------------------- |
| `success`                      | ResultCode 0 after `MOCK_CALLBACK_DELAY_MS` | 0                                | `succeeded`, posted                               |
| `insufficient_funds`           | ResultCode 1                                | 1                                | `failed`                                          |
| `wrong_pin`                    | ResultCode 2001                             | 2001                             | `failed`                                          |
| `cancelled_by_user`            | ResultCode 1032                             | 1032                             | `cancelled`                                       |
| `timeout_no_callback`          | never                                       | processing, then 1037 after 60 s | `timed_out`                                       |
| `duplicate_callback`           | ResultCode 0, delivered twice (1 s apart)   | 0                                | `succeeded`, posted once, replay counted          |
| `late_success`                 | ResultCode 0, 15 s after the deadline       | processing until the callback    | `timed_out`, then `needs_review` (`late_success`) |
| `callback_then_query_disagree` | ResultCode 0                                | 1                                | `needs_review` (`callback_query_mismatch`)        |

Deterministic: the outcome depends only on the scenario and the elapsed time. Result descriptions are
illustrative, not Safaricom's.

## Daraja callback: POST /v1/daraja/callback/:token

For Daraja (or the mock) only. `:token` is the deployment's `CALLBACK_TOKEN`. Always answers
`200 {"ResultCode":0,"ResultDesc":"Accepted"}`, whatever the token or body, and never returns internals.
Processing is idempotent: one row per `(CheckoutRequestID, kind)`; replays are acknowledged and counted.
Expected body shape (not verified against Safaricom):

```json
{
  "Body": {
    "stkCallback": {
      "MerchantRequestID": "...",
      "CheckoutRequestID": "...",
      "ResultCode": 0,
      "ResultDesc": "...",
      "CallbackMetadata": {
        "Item": [
          { "Name": "Amount", "Value": 150 },
          { "Name": "MpesaReceiptNumber", "Value": "..." },
          { "Name": "TransactionDate", "Value": 20261128144652 },
          { "Name": "PhoneNumber", "Value": 254700000000 }
        ]
      }
    }
  }
}
```

## Outbound webhooks

Optional, per merchant (`merchants.webhook_url`, https only). Events: `payment.succeeded`, `payment.failed`,
`payment.cancelled`, `payment.timed_out`, `payment.flagged` (any move to `needs_review`).

```http
POST <webhook_url>
Content-Type: application/json
X-Gateway-Event: payment.succeeded
X-Gateway-Signature: t=1796474415,v1=5f1c...e9

{"id":"evt_...","type":"payment.succeeded","created_at":"2026-11-28T11:46:55.615Z","data":{ Payment }}
```

`v1` is the hex HMAC-SHA256, keyed with `WEBHOOK_SIGNING_SECRET`, over `"<t>.<raw body>"`. Verify it in
constant time and reject old `t` values (see `verifyWebhook` in `src/core/signing.ts`). Answer 2xx to
acknowledge. Failures are retried by the cron job after 1, 2, 4, 8, 16, 32 and 60 minutes; after 8
attempts the delivery is marked `failed`. Deliveries are stored in `webhook_deliveries`. Each event is
delivered at most once successfully, but you may receive a retry of one you already processed if your 2xx
was lost: deduplicate on `id`.
