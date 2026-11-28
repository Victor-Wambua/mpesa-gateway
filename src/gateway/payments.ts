import { canonicalJson, hmacHex, randomId } from '../core/crypto';
import { hashPhone, maskPhone } from '../core/phone';
import { redact } from '../core/redact';
import { validatePaymentRequest } from '../core/validate';
import { parseStkCallback } from '../daraja/callback';
import type { DarajaClient, StkQueryResult } from '../daraja/types';
import type { Config } from '../env';
import { ApiError } from './errors';
import { hit } from './ratelimit';
import {
  appendEvents,
  applyTransition,
  getPayment,
  insertEvent,
  toPublic,
  type Payment,
  type PaymentRow,
} from './store';

export interface Deps {
  db: D1Database;
  cfg: Config;
  now: () => number;
  daraja: DarajaClient;
}

export interface Auth {
  merchantId: string;
  kind: 'publishable' | 'secret';
}

export interface CreateResult {
  status: 200 | 202;
  payment: Payment;
}

const MINUTE = 60_000;

export async function createPayment(
  deps: Deps,
  auth: Auth,
  idempotencyKey: string | undefined,
  body: unknown,
  ip: string,
): Promise<CreateResult> {
  const { db, cfg } = deps;
  if (!idempotencyKey) {
    throw new ApiError(
      400,
      'idempotency_key_required',
      'The Idempotency-Key header is required.',
      'Idempotency-Key',
    );
  }
  if (!/^[\x21-\x7e]{8,128}$/.test(idempotencyKey)) {
    throw new ApiError(
      400,
      'validation_error',
      'Idempotency-Key must be 8-128 printable ASCII characters.',
      'Idempotency-Key',
    );
  }
  const v = validatePaymentRequest(body, cfg.mode);
  if (!v.ok) throw new ApiError(422, 'validation_error', v.message, v.field);
  const req = v.value;
  if (auth.kind === 'publishable' && req.amount > cfg.publishableMaxAmount) {
    throw new ApiError(
      422,
      'amount_exceeds_key_cap',
      `Publishable keys are capped at ${cfg.publishableMaxAmount} KES.`,
      'amount',
    );
  }

  if (cfg.approvedPhones && !cfg.approvedPhones.has(req.phone)) {
    throw new ApiError(
      403,
      'phone_not_approved',
      'This sandbox is restricted to approved test numbers. Use the mock gateway for any other number.',
      'phone',
    );
  }

  // Keyed hash of the canonical body: same body in any key order matches; the hash
  // cannot be used to recover the phone number.
  const requestHash = await hmacHex(cfg.phoneHashSecret, `idem:${canonicalJson(body)}`);
  const replay = await findIdempotent(deps, auth, idempotencyKey, requestHash);
  if (replay) return replay;

  const now = deps.now();
  const phoneHash = await hashPhone(cfg.phoneHashSecret, req.phone);
  const ipLimit = await hit(db, `ip:${ip}`, cfg.ipPerMinute, MINUTE, now);
  if (!ipLimit.allowed) throw rateLimited(ipLimit.retryAfterSeconds, 'Too many payments from this address.');
  const phoneLimit = await hit(db, `phone:${phoneHash}`, cfg.phonePer10Min, 10 * MINUTE, now);
  if (!phoneLimit.allowed)
    throw rateLimited(phoneLimit.retryAfterSeconds, 'Too many payments for this phone number.');

  const id = randomId('pay');
  const row: PaymentRow = {
    id,
    merchant_id: auth.merchantId,
    key_kind: auth.kind,
    reference: req.reference,
    amount: req.amount,
    currency: 'KES',
    phone_hash: phoneHash,
    phone_masked: maskPhone(req.phone),
    description: req.description,
    scenario: req.scenario,
    state: 'created',
    version: 0,
    result_code: null,
    result_desc: null,
    mpesa_receipt: null,
    checkout_request_id: null,
    merchant_request_id: null,
    flags: '[]',
    duplicate_callbacks: 0,
    awaiting_verification: 0,
    query_count: 0,
    last_query_at: null,
    created_at: now,
    updated_at: now,
    expires_at: now + cfg.timeoutMs,
  };
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO payments (id, merchant_id, key_kind, reference, amount, currency, phone_hash, phone_masked, description,
           scenario, state, version, flags, created_at, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'KES', ?, ?, ?, ?, 'created', 0, '[]', ?, ?, ?)`,
        )
        .bind(
          id,
          row.merchant_id,
          row.key_kind,
          row.reference,
          row.amount,
          row.phone_hash,
          row.phone_masked,
          row.description,
          row.scenario,
          now,
          now,
          row.expires_at,
        ),
      db
        .prepare(
          'INSERT INTO idempotency_keys (merchant_id, idem_key, request_hash, payment_id, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .bind(auth.merchantId, idempotencyKey, requestHash, id, now),
      insertEvent(db, id, now, {
        kind: 'state_changed',
        summary: 'Payment created',
        detail: {
          amount: row.amount,
          reference: row.reference,
          phone_masked: row.phone_masked,
          scenario: row.scenario,
        },
        from_state: null,
        to_state: 'created',
      }),
    ]);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (!msg.includes('UNIQUE constraint failed')) throw e;
    // A concurrent request with the same key may have won the race: answer as a replay.
    const again = await findIdempotent(deps, auth, idempotencyKey, requestHash);
    if (again) return again;
    if (msg.includes('payments.reference')) {
      throw new ApiError(
        409,
        'reference_pending',
        'A payment for this reference is already in progress.',
        'reference',
      );
    }
    throw e;
  }

  const sent = await applyTransition(db, row, { type: 'push_sent' }, now);
  if (!sent.applied) throw new Error('could not mark payment requested');
  const final = await sendPush(deps, sent.row, req.phone);
  return { status: 202, payment: toPublic(final) };
}

async function findIdempotent(
  deps: Deps,
  auth: Auth,
  key: string,
  requestHash: string,
): Promise<CreateResult | null> {
  const existing = await deps.db
    .prepare('SELECT request_hash, payment_id FROM idempotency_keys WHERE merchant_id = ? AND idem_key = ?')
    .bind(auth.merchantId, key)
    .first<{ request_hash: string; payment_id: string }>();
  if (!existing) return null;
  if (existing.request_hash !== requestHash) {
    throw new ApiError(
      409,
      'idempotency_conflict',
      'This Idempotency-Key was already used with a different request body.',
      'Idempotency-Key',
    );
  }
  const row = await getPayment(deps.db, existing.payment_id);
  if (!row) throw new Error('idempotency key points to a missing payment');
  return { status: 200, payment: toPublic(row) };
}

function rateLimited(retryAfter: number, message: string): ApiError {
  return new ApiError(429, 'rate_limited', message, undefined, { 'Retry-After': String(retryAfter) });
}

function callbackUrl(cfg: Config): string {
  const base = cfg.publicBaseUrl ?? 'https://gateway.invalid';
  return `${base}/v1/daraja/callback/${cfg.callbackToken}`;
}

/** requested -> pending | failed | needs_review. The full phone number exists only in this outbound call. */
async function sendPush(deps: Deps, row: PaymentRow, phone: string): Promise<PaymentRow> {
  const { db } = deps;
  const result = await deps.daraja.stkPush({
    amount: row.amount,
    phone,
    reference: row.reference,
    description: row.description ?? 'Payment',
    callbackUrl: callbackUrl(deps.cfg),
    scenario: (row.scenario as never) ?? null,
  });
  const at = deps.now();
  const requestEvent = {
    kind: 'request_sent' as const,
    summary: `STK Push sent to Daraja (${deps.daraja.mode})`,
    detail: { request: result.request },
  };
  if (result.kind === 'accepted') {
    const r = await applyTransition(db, row, { type: 'push_accepted' }, at, {
      extra: { checkout_request_id: result.checkoutRequestId, merchant_request_id: result.merchantRequestId },
      events: [
        requestEvent,
        {
          kind: 'daraja_accepted',
          summary: 'Daraja accepted the request',
          detail: { response: result.response },
        },
      ],
    });
    return r.row;
  }
  if (result.kind === 'rejected') {
    const r = await applyTransition(db, row, { type: 'push_rejected' }, at, {
      extra: { result_desc: result.desc },
      events: [requestEvent],
      summary: 'Daraja rejected the request',
      detail: { response: result.response },
    });
    return r.row;
  }
  const r = await applyTransition(db, row, { type: 'push_unknown' }, at, {
    extra: { result_desc: 'Outcome of the STK Push is unknown' },
    events: [requestEvent],
    summary: 'No usable answer from Daraja; a prompt may or may not have been sent',
    detail: { error: result.desc },
  });
  return r.row;
}

// ---------------------------------------------------------------------------
// Callbacks
// ---------------------------------------------------------------------------

export type CallbackOutcome =
  'invalid' | 'unknown_checkout' | 'duplicate' | 'applied' | 'ignored' | 'awaiting_verification';

/**
 * Handles an STK result callback idempotently. The HTTP route always answers 200
 * regardless of the outcome; this function never throws for bad input.
 */
export async function handleCallback(deps: Deps, rawBody: string): Promise<CallbackOutcome> {
  const { db } = deps;
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return 'invalid';
  }
  const cb = parseStkCallback(json);
  if (!cb) return 'invalid';
  const now = deps.now();
  const row = await db
    .prepare('SELECT * FROM payments WHERE checkout_request_id = ?')
    .bind(cb.checkoutRequestId)
    .first<PaymentRow>();

  const insert = await db
    .prepare(
      `INSERT INTO callbacks (checkout_request_id, kind, payment_id, result_code, body_redacted, received_at)
       VALUES (?, 'stk_result', ?, ?, ?, ?) ON CONFLICT (checkout_request_id, kind) DO NOTHING`,
    )
    .bind(cb.checkoutRequestId, row?.id ?? null, cb.resultCode, JSON.stringify(redact(json)), now)
    .run();

  if (insert.meta.changes === 0) {
    if (row) {
      await db.batch([
        db
          .prepare('UPDATE payments SET duplicate_callbacks = duplicate_callbacks + 1 WHERE id = ?')
          .bind(row.id),
        insertEvent(db, row.id, now, {
          kind: 'callback_received',
          summary: 'Duplicate callback acknowledged and ignored',
          detail: { duplicate: true, callback: json },
        }),
      ]);
    }
    return 'duplicate';
  }
  if (!row) return 'unknown_checkout';

  const received = {
    kind: 'callback_received' as const,
    summary: `Callback received: ResultCode ${cb.resultCode}`,
    detail: { callback: json },
  };

  if (cb.resultCode !== 0) {
    const r = await applyTransition(
      db,
      row,
      { type: 'result', code: cb.resultCode, source: 'callback' },
      now,
      {
        extra: { result_code: cb.resultCode, result_desc: cb.resultDesc },
        events: [received],
      },
    );
    if (!r.applied) {
      await appendEvents(db, row.id, now, [
        { ...received, summary: `${received.summary} (ignored: payment already ${r.row.state})` },
      ]);
      return 'ignored';
    }
    return 'applied';
  }

  // Success callback.
  if (row.state === 'timed_out') {
    const r = await applyTransition(db, row, { type: 'verified_success' }, now, {
      extra: { result_code: 0, result_desc: cb.resultDesc, mpesa_receipt: cb.receipt },
      events: [received],
      summary: 'Success callback arrived after the payment timed out: needs review, not posted',
    });
    return r.applied ? 'applied' : 'ignored';
  }
  if (row.state !== 'pending') {
    await appendEvents(db, row.id, now, [
      { ...received, summary: `${received.summary} (ignored: payment already ${row.state})` },
    ]);
    return 'ignored';
  }

  // Trust but verify, step 1: the callback must match what we asked for.
  const mismatches: string[] = [];
  if (cb.amount !== row.amount) mismatches.push('amount');
  if (cb.phone !== null) {
    const h = await hashPhone(deps.cfg.phoneHashSecret, cb.phone);
    if (h !== row.phone_hash) mismatches.push('phone');
  }
  if (mismatches.length) {
    const r = await applyTransition(db, row, { type: 'mismatch', flag: 'callback_field_mismatch' }, now, {
      extra: { result_code: 0, result_desc: cb.resultDesc, mpesa_receipt: cb.receipt },
      events: [received],
      summary: `Success callback does not match the request (${mismatches.join(', ')})`,
      detail: { mismatched_fields: mismatches, phone_checked: cb.phone !== null },
    });
    return r.applied ? 'applied' : 'ignored';
  }

  // Step 2: hold the success until an STK Query agrees.
  await db.batch([
    db
      .prepare(
        "UPDATE payments SET awaiting_verification = 1, mpesa_receipt = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND state = 'pending'",
      )
      .bind(cb.receipt, now, row.id, row.version),
    insertEvent(db, row.id, now, {
      ...received,
      summary: `Success callback received (fields match${cb.phone === null ? '; no phone in callback' : ''}); verifying with STK Query`,
    }),
  ]);
  const fresh = await getPayment(db, row.id);
  if (!fresh || fresh.state !== 'pending') return 'ignored';
  const after = await queryAndApply(deps, fresh);
  return after.state === 'pending' ? 'awaiting_verification' : 'applied';
}

// ---------------------------------------------------------------------------
// STK Query
// ---------------------------------------------------------------------------

/**
 * Runs one STK Query for a pending payment and applies the answer.
 * - final 0 + success callback waiting  -> succeeded (verified)
 * - final 0, no callback                 -> succeeded (settled by query)
 * - final non-zero + success callback    -> needs_review (callback_query_mismatch): the query wins
 * - final non-zero, no callback          -> failed / cancelled / timed_out by code
 * - processing / error                   -> unchanged; the cron retries
 */
export async function queryAndApply(deps: Deps, row: PaymentRow): Promise<PaymentRow> {
  const { db } = deps;
  if (row.state !== 'pending' || !row.checkout_request_id) return row;
  const startedAt = deps.now();
  await db
    .prepare('UPDATE payments SET query_count = query_count + 1, last_query_at = ? WHERE id = ?')
    .bind(startedAt, row.id)
    .run();
  const q: StkQueryResult = await deps.daraja.stkQuery(row.checkout_request_id);
  const at = deps.now();
  const sent = { kind: 'query_sent' as const, summary: 'STK Query sent', detail: { request: q.request } };
  const res = {
    kind: 'query_result' as const,
    summary:
      q.kind === 'final'
        ? `STK Query result: ResultCode ${q.resultCode}`
        : q.kind === 'processing'
          ? 'STK Query: still being processed'
          : `STK Query failed: ${q.desc}`,
    detail: { response: q.response ?? null },
  };
  const current = (await getPayment(db, row.id)) ?? row;
  if (q.kind !== 'final') {
    await appendEvents(db, row.id, at, [sent, res]);
    return current;
  }
  const awaiting = current.awaiting_verification === 1;
  if (awaiting && q.resultCode === 0) {
    const r = await applyTransition(db, current, { type: 'verified_success' }, at, {
      extra: { result_code: 0, result_desc: q.resultDesc, awaiting_verification: 0 },
      events: [sent, res],
      summary: 'Payment succeeded: callback verified by STK Query',
    });
    return r.row;
  }
  if (awaiting) {
    const r = await applyTransition(db, current, { type: 'mismatch', flag: 'callback_query_mismatch' }, at, {
      extra: { result_code: q.resultCode, result_desc: q.resultDesc, awaiting_verification: 0 },
      events: [sent, res],
      summary: 'Callback said success but STK Query disagrees: trusting the query, needs review',
      detail: { callback_result_code: 0, query_result_code: q.resultCode },
    });
    return r.row;
  }
  const r = await applyTransition(db, current, { type: 'result', code: q.resultCode, source: 'query' }, at, {
    extra: { result_code: q.resultCode, result_desc: q.resultDesc },
    events: [sent, res],
  });
  if (!r.applied) await appendEvents(db, row.id, at, [sent, res]);
  return r.row;
}

/** Applies the deadline to a payment that has had no final result in time. */
export async function expire(deps: Deps, row: PaymentRow): Promise<PaymentRow> {
  const r = await applyTransition(
    deps.db,
    row,
    { type: 'deadline', unverifiedSuccess: row.awaiting_verification === 1 },
    deps.now(),
    {
      extra:
        row.state === 'pending' && row.awaiting_verification !== 1
          ? { result_desc: 'No result before the deadline' }
          : {},
      summary:
        row.awaiting_verification === 1
          ? 'Deadline passed with an unverified success callback: needs review'
          : row.state === 'pending'
            ? 'No result before the deadline: timed out'
            : 'STK Push never confirmed: needs review',
    },
  );
  return r.row;
}

/** One payment's worth of follow-up: query if due, expire if past the deadline. */
export async function advance(
  deps: Deps,
  row: PaymentRow,
  opts: { forceQuery?: boolean } = {},
): Promise<PaymentRow> {
  const now = deps.now();
  let current = row;
  if (current.state === 'created' || current.state === 'requested') {
    return now >= current.expires_at ? expire(deps, current) : current;
  }
  if (current.state !== 'pending') return current;
  const age = now - current.created_at;
  const sinceQuery = current.last_query_at === null ? Infinity : now - current.last_query_at;
  const pastDeadline = now >= current.expires_at;
  const due =
    opts.forceQuery ||
    (current.awaiting_verification === 1 && sinceQuery >= 5000) ||
    (age >= deps.cfg.stuckQueryAfterMs && sinceQuery >= 20_000) ||
    (pastDeadline && sinceQuery >= 5000);
  if (due) current = await queryAndApply(deps, current);
  if (current.state === 'pending' && deps.now() >= current.expires_at) current = await expire(deps, current);
  return current;
}

export async function refreshPayment(deps: Deps, auth: Auth, id: string): Promise<Payment> {
  const row = await getOwned(deps, auth, id);
  const limit = await hit(deps.db, `refresh:${id}`, 1, deps.cfg.refreshMinIntervalMs, deps.now());
  if (!limit.allowed) {
    throw rateLimited(limit.retryAfterSeconds, 'This payment was refreshed moments ago.');
  }
  const next = await advance(deps, row, { forceQuery: true });
  return toPublic(next);
}

export async function getOwned(deps: Deps, auth: Auth, id: string): Promise<PaymentRow> {
  const row = await getPayment(deps.db, id);
  if (!row || row.merchant_id !== auth.merchantId) {
    throw new ApiError(404, 'not_found', 'No such payment.');
  }
  return row;
}
