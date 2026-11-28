import { balance, type Entry } from '../core/journal';
import { publicStatus, type PublicStatus, type State } from '../core/state';
import { iso, nairobiDayBounds } from '../core/time';
import { ApiError } from './errors';
import type { Auth, Deps } from './payments';
import { parseFlags, toPublic, type Payment, type PaymentRow } from './store';

function parseLimit(raw: string | undefined, def: number, max: number): number {
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new ApiError(400, 'validation_error', `limit must be an integer between 1 and ${max}.`, 'limit');
  }
  return n;
}

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s: string): string {
  return atob(s.replace(/-/g, '+').replace(/_/g, '/'));
}

export async function listPayments(
  deps: Deps,
  auth: Auth,
  q: { reference?: string; limit?: string; cursor?: string },
): Promise<{ items: Payment[]; next_cursor: string | null }> {
  const limit = parseLimit(q.limit, 20, 100);
  let before: { t: number; id: string } | null = null;
  if (q.cursor) {
    try {
      const [t, id] = unb64url(q.cursor).split('|');
      if (!t || !id || !Number.isInteger(Number(t))) throw new Error('bad');
      before = { t: Number(t), id };
    } catch {
      throw new ApiError(400, 'validation_error', 'cursor is invalid.', 'cursor');
    }
  }
  if (q.reference !== undefined && (q.reference.length < 1 || q.reference.length > 64)) {
    throw new ApiError(400, 'validation_error', 'reference must be 1-64 characters.', 'reference');
  }
  const where = ['merchant_id = ?'];
  const args: unknown[] = [auth.merchantId];
  if (q.reference !== undefined) {
    where.push('reference = ?');
    args.push(q.reference);
  }
  if (before) {
    where.push('(created_at < ? OR (created_at = ? AND id < ?))');
    args.push(before.t, before.t, before.id);
  }
  const rows = await deps.db
    .prepare(`SELECT * FROM payments WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .bind(...args, limit + 1)
    .all<PaymentRow>();
  const page = rows.results.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toPublic),
    next_cursor: rows.results.length > limit && last ? b64url(`${last.created_at}|${last.id}`) : null,
  };
}

export interface TimelineEvent {
  id: number;
  at: string;
  kind: string;
  summary: string;
  detail: unknown;
  from_state?: State;
  to_state?: State;
}

export async function listEvents(deps: Deps, paymentId: string): Promise<TimelineEvent[]> {
  const rows = await deps.db
    .prepare(
      'SELECT id, at, kind, summary, detail, from_state, to_state FROM payment_events WHERE payment_id = ? ORDER BY id LIMIT 500',
    )
    .bind(paymentId)
    .all<{
      id: number;
      at: number;
      kind: string;
      summary: string;
      detail: string;
      from_state: State | null;
      to_state: State | null;
    }>();
  return rows.results.map((r) => {
    const e: TimelineEvent = {
      id: r.id,
      at: iso(r.at),
      kind: r.kind,
      summary: r.summary,
      detail: JSON.parse(r.detail) as unknown,
    };
    if (r.from_state) e.from_state = r.from_state;
    if (r.to_state) e.to_state = r.to_state;
    return e;
  });
}

export async function feed(
  deps: Deps,
  auth: Auth,
  q: { since?: string; limit?: string },
): Promise<{ items: unknown[]; next_cursor: string }> {
  const limit = parseLimit(q.limit, 50, 200);
  const since = q.since === undefined || q.since === '' ? 0 : Number(q.since);
  if (!Number.isInteger(since) || since < 0) {
    throw new ApiError(400, 'validation_error', 'since must be a cursor returned by this endpoint.', 'since');
  }
  const rows = await deps.db
    .prepare(
      `SELECT e.id AS event_id, e.at AS event_at, e.from_state, e.to_state, p.*
       FROM payment_events e JOIN payments p ON p.id = e.payment_id
       WHERE e.kind = 'state_changed' AND p.merchant_id = ? AND e.id > ?
       ORDER BY e.id LIMIT ?`,
    )
    .bind(auth.merchantId, since, limit)
    .all<PaymentRow & { event_id: number; event_at: number; from_state: State | null; to_state: State }>();
  const items = rows.results.map((r) => ({
    cursor: String(r.event_id),
    at: iso(r.event_at),
    type: r.from_state === null ? 'payment.created' : 'payment.state_changed',
    from_state: r.from_state,
    to_state: r.to_state,
    status: publicStatus(r.to_state),
    payment: toPublic(r),
  }));
  const last = rows.results[rows.results.length - 1];
  return { items, next_cursor: last ? String(last.event_id) : String(since) };
}

const EXCEPTION_FLAGS = [
  'late_success',
  'callback_query_mismatch',
  'callback_field_mismatch',
  'unverified_success',
  'push_outcome_unknown',
];

export async function reconciliation(deps: Deps, auth: Auth, date: string | undefined) {
  if (!date) throw new ApiError(400, 'validation_error', 'date (YYYY-MM-DD) is required.', 'date');
  const bounds = nairobiDayBounds(date);
  if (!bounds) throw new ApiError(400, 'validation_error', 'date must be a valid YYYY-MM-DD.', 'date');
  const { db } = deps;
  const now = deps.now();
  const [payments, dayEntries, allEntries, unmatched] = await db.batch([
    db
      .prepare(
        'SELECT * FROM payments WHERE merchant_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at',
      )
      .bind(auth.merchantId, bounds.start, bounds.end),
    db
      .prepare(
        `SELECT j.payment_id, j.account, j.direction, j.amount_cents FROM journal_entries j
         JOIN payments p ON p.id = j.payment_id
         WHERE p.merchant_id = ? AND p.created_at >= ? AND p.created_at < ?`,
      )
      .bind(auth.merchantId, bounds.start, bounds.end),
    db
      .prepare(
        `SELECT j.direction, SUM(j.amount_cents) AS amount_cents FROM journal_entries j
         JOIN payments p ON p.id = j.payment_id WHERE p.merchant_id = ? GROUP BY j.direction`,
      )
      .bind(auth.merchantId),
    db
      .prepare(
        'SELECT COUNT(*) AS n FROM callbacks WHERE payment_id IS NULL AND received_at >= ? AND received_at < ?',
      )
      .bind(bounds.start, bounds.end),
  ]);
  const rows = (payments?.results ?? []) as unknown as PaymentRow[];
  const entries = (dayEntries?.results ?? []) as unknown as (Entry & { payment_id: string })[];

  const statuses: PublicStatus[] = [
    'pending',
    'succeeded',
    'failed',
    'cancelled',
    'timed_out',
    'needs_review',
  ];
  const byStatus = Object.fromEntries(statuses.map((s) => [s, { count: 0, amount_kes: 0 }])) as Record<
    PublicStatus,
    { count: number; amount_kes: number }
  >;
  for (const r of rows) {
    const s = byStatus[publicStatus(r.state)];
    s.count++;
    s.amount_kes += r.amount;
  }

  const entriesByPayment = new Map<string, Entry[]>();
  for (const e of entries) {
    const list = entriesByPayment.get(e.payment_id) ?? [];
    list.push(e);
    entriesByPayment.set(e.payment_id, list);
  }
  const succeededWithoutPosting: string[] = [];
  const postingsWithoutSuccess: string[] = [];
  for (const r of rows) {
    const list = entriesByPayment.get(r.id) ?? [];
    const ok =
      list.length === 2 &&
      list.some(
        (e) => e.account === 'mpesa_clearing' && e.direction === 'debit' && e.amount_cents === r.amount * 100,
      ) &&
      list.some(
        (e) =>
          e.account === 'merchant_payable' && e.direction === 'credit' && e.amount_cents === r.amount * 100,
      );
    if (r.state === 'succeeded' && !ok) succeededWithoutPosting.push(r.id);
    if (r.state !== 'succeeded' && list.length > 0) postingsWithoutSuccess.push(r.id);
  }
  const day = balance(entries);
  let allDebit = 0;
  let allCredit = 0;
  for (const r of (allEntries?.results ?? []) as { direction: string; amount_cents: number }[]) {
    if (r.direction === 'debit') allDebit = r.amount_cents;
    else allCredit = r.amount_cents;
  }

  const exceptions: unknown[] = [];
  for (const r of rows) {
    const flags = parseFlags(r);
    for (const f of flags.filter((x) => EXCEPTION_FLAGS.includes(x))) {
      exceptions.push(exception(f, r));
    }
    if (
      (r.state === 'pending' || r.state === 'created' || r.state === 'requested') &&
      now > r.expires_at + 2 * 60_000
    ) {
      exceptions.push(exception('stuck_pending', r));
    }
    if (r.duplicate_callbacks > 0) {
      exceptions.push({ ...exception('duplicate_callbacks_ignored', r), count: r.duplicate_callbacks });
    }
  }

  const balanced =
    day.balanced &&
    allDebit === allCredit &&
    succeededWithoutPosting.length === 0 &&
    postingsWithoutSuccess.length === 0;
  return {
    date,
    timezone: 'Africa/Nairobi',
    from: iso(bounds.start),
    to: iso(bounds.end),
    totals: { count: rows.length, amount_kes: rows.reduce((a, r) => a + r.amount, 0) },
    by_status: byStatus,
    ledger: {
      balanced,
      day: day,
      all_time: { debit_cents: allDebit, credit_cents: allCredit, balanced: allDebit === allCredit },
      succeeded_without_posting: succeededWithoutPosting,
      postings_without_success: postingsWithoutSuccess,
      note: 'needs_review payments are never posted; they wait for a person to resolve them.',
    },
    exceptions,
    unmatched_callbacks: Number((unmatched?.results?.[0] as { n?: number } | undefined)?.n ?? 0),
  };
}

function exception(type: string, r: PaymentRow) {
  return {
    type,
    payment_id: r.id,
    reference: r.reference,
    amount: r.amount,
    status: publicStatus(r.state),
    created_at: iso(r.created_at),
  };
}
