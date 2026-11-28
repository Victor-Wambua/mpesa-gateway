import { randomId } from '../core/crypto';
import { capturePosting } from '../core/journal';
import { redact } from '../core/redact';
import {
  publicStatus,
  transition,
  webhookEventFor,
  type PaymentEvent,
  type PublicStatus,
  type State,
} from '../core/state';
import { iso } from '../core/time';

export interface PaymentRow {
  id: string;
  merchant_id: string;
  key_kind: 'publishable' | 'secret';
  reference: string;
  amount: number;
  currency: 'KES';
  phone_hash: string;
  phone_masked: string;
  description: string | null;
  scenario: string | null;
  state: State;
  version: number;
  result_code: number | null;
  result_desc: string | null;
  mpesa_receipt: string | null;
  checkout_request_id: string | null;
  merchant_request_id: string | null;
  flags: string;
  duplicate_callbacks: number;
  awaiting_verification: number;
  query_count: number;
  last_query_at: number | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export interface Payment {
  id: string;
  reference: string;
  amount: number;
  currency: 'KES';
  phone_masked: string;
  status: PublicStatus;
  result_code?: number;
  result_desc?: string;
  mpesa_receipt?: string;
  checkout_request_id?: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  flags: string[];
}

export function parseFlags(row: Pick<PaymentRow, 'flags'>): string[] {
  try {
    const f = JSON.parse(row.flags) as unknown;
    return Array.isArray(f) ? f.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** The public Payment object. Phone is always masked; internal states read as "pending". */
export function toPublic(row: PaymentRow): Payment {
  const p: Payment = {
    id: row.id,
    reference: row.reference,
    amount: row.amount,
    currency: 'KES',
    phone_masked: row.phone_masked,
    status: publicStatus(row.state),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    expires_at: iso(row.expires_at),
    flags: parseFlags(row),
  };
  if (row.result_code !== null) p.result_code = row.result_code;
  if (row.result_desc !== null) p.result_desc = row.result_desc;
  if (row.mpesa_receipt !== null) p.mpesa_receipt = row.mpesa_receipt;
  if (row.checkout_request_id !== null) p.checkout_request_id = row.checkout_request_id;
  return p;
}

export type EventKind =
  | 'request_sent'
  | 'daraja_accepted'
  | 'callback_received'
  | 'query_sent'
  | 'query_result'
  | 'state_changed'
  | 'webhook_sent'
  | 'flagged';

export interface NewEvent {
  kind: EventKind;
  summary: string;
  detail?: unknown;
  from_state?: State | null;
  to_state?: State | null;
}

const EVENT_COLS = 'payment_id, at, kind, summary, detail, from_state, to_state';

function eventValues(paymentId: string, at: number, e: NewEvent) {
  return [
    paymentId,
    at,
    e.kind,
    e.summary,
    JSON.stringify(redact(e.detail ?? {})),
    e.from_state ?? null,
    e.to_state ?? null,
  ];
}

export function insertEvent(db: D1Database, paymentId: string, at: number, e: NewEvent) {
  return db
    .prepare(`INSERT INTO payment_events (${EVENT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(...eventValues(paymentId, at, e));
}

export async function appendEvents(db: D1Database, paymentId: string, at: number, events: NewEvent[]) {
  if (events.length) await db.batch(events.map((e) => insertEvent(db, paymentId, at, e)));
}

export async function getPayment(db: D1Database, id: string): Promise<PaymentRow | null> {
  return db.prepare('SELECT * FROM payments WHERE id = ?').bind(id).first<PaymentRow>();
}

export interface TransitionExtra {
  result_code?: number | null;
  result_desc?: string | null;
  mpesa_receipt?: string | null;
  checkout_request_id?: string;
  merchant_request_id?: string;
  awaiting_verification?: 0 | 1;
}

export type ApplyResult =
  | { applied: true; row: PaymentRow }
  | { applied: false; reason: 'ignored_terminal' | 'illegal' | 'conflict'; row: PaymentRow };

const STATE_SUMMARY: Record<State, string> = {
  created: 'Payment created',
  requested: 'STK Push being sent',
  pending: 'Waiting for the customer to approve on their phone',
  succeeded: 'Payment succeeded',
  failed: 'Payment failed',
  cancelled: 'Customer cancelled the prompt',
  timed_out: 'Payment timed out',
  needs_review: 'Flagged for manual review',
};

/**
 * Applies a state-machine event atomically. One D1 batch (a single transaction):
 *   1. UPDATE payments ... WHERE id = ? AND version = ?   (optimistic lock)
 *   2. append events, journal postings and webhook rows, each guarded by
 *      EXISTS(payment at the new version with this transition's token), so they
 *      land only if this call's step 1 did.
 * The journal's unique (payment_id, posting_kind, direction) constraint is a second
 * guarantee that a payment is never posted twice.
 */
export async function applyTransition(
  db: D1Database,
  row: PaymentRow,
  event: PaymentEvent,
  at: number,
  opts: { extra?: TransitionExtra; events?: NewEvent[]; summary?: string; detail?: unknown } = {},
): Promise<ApplyResult> {
  const t = transition(row.state, event);
  if (!t.ok) return { applied: false, reason: t.reason, row };
  const extra = opts.extra ?? {};
  const oldFlags = parseFlags(row);
  const newFlags = t.flags.filter((f) => !oldFlags.includes(f));
  const flags = [...oldFlags, ...newFlags];
  const nextVersion = row.version + 1;
  const next: PaymentRow = {
    ...row,
    state: t.to,
    version: nextVersion,
    flags: JSON.stringify(flags),
    updated_at: at,
    result_code: extra.result_code !== undefined ? extra.result_code : row.result_code,
    result_desc: extra.result_desc !== undefined ? extra.result_desc : row.result_desc,
    mpesa_receipt: extra.mpesa_receipt !== undefined ? extra.mpesa_receipt : row.mpesa_receipt,
    checkout_request_id: extra.checkout_request_id ?? row.checkout_request_id,
    merchant_request_id: extra.merchant_request_id ?? row.merchant_request_id,
    awaiting_verification: extra.awaiting_verification ?? row.awaiting_verification,
  };

  // Guard on a token unique to this transition, not just the version number: a concurrent
  // writer holding the same stale row computes the same next version, and must not be able
  // to attach its events or postings to the winner's update.
  const transitionId = randomId('tr');
  const guard = 'EXISTS (SELECT 1 FROM payments WHERE id = ? AND version = ? AND transition_id = ?)';
  const guarded = (sql: string, values: unknown[]) =>
    db.prepare(`${sql} WHERE ${guard}`).bind(...values, row.id, nextVersion, transitionId);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE payments SET state = ?, version = ?, flags = ?, updated_at = ?, result_code = ?, result_desc = ?,
         mpesa_receipt = ?, checkout_request_id = ?, merchant_request_id = ?, awaiting_verification = ?,
         transition_id = ?
         WHERE id = ? AND version = ?`,
      )
      .bind(
        next.state,
        next.version,
        next.flags,
        at,
        next.result_code,
        next.result_desc,
        next.mpesa_receipt,
        next.checkout_request_id,
        next.merchant_request_id,
        next.awaiting_verification,
        transitionId,
        row.id,
        row.version,
      ),
  ];

  const events: NewEvent[] = [
    ...(opts.events ?? []),
    {
      kind: 'state_changed',
      summary: opts.summary ?? STATE_SUMMARY[t.to],
      detail: opts.detail ?? {},
      from_state: row.state,
      to_state: t.to,
    },
    ...newFlags.map((f): NewEvent => ({ kind: 'flagged', summary: `Flagged: ${f}`, detail: { flag: f } })),
  ];
  for (const e of events) {
    stmts.push(
      guarded(
        `INSERT INTO payment_events (${EVENT_COLS}) SELECT ?, ?, ?, ?, ?, ?, ?`,
        eventValues(row.id, at, e),
      ),
    );
  }

  if (t.to === 'succeeded') {
    const postingId = randomId('post');
    for (const e of capturePosting(row.amount)) {
      stmts.push(
        guarded(
          `INSERT INTO journal_entries (posting_id, payment_id, posting_kind, account, direction, amount_cents, created_at)
           SELECT ?, ?, 'capture', ?, ?, ?, ?`,
          [postingId, row.id, e.account, e.direction, e.amount_cents, at],
        ),
      );
    }
  }

  const hook = webhookEventFor(t.to);
  if (hook) {
    const payload = JSON.stringify({
      id: randomId('evt'),
      type: hook,
      created_at: iso(at),
      data: toPublic(next),
    });
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO webhook_deliveries (id, payment_id, merchant_id, event, url, payload, status, attempts, next_attempt_at, created_at)
           SELECT ?, ?, m.id, ?, m.webhook_url, ?, 'pending', 0, ?, ? FROM merchants m
           WHERE m.id = ? AND m.webhook_url IS NOT NULL AND ${guard}`,
        )
        .bind(
          randomId('whd'),
          row.id,
          hook,
          payload,
          at,
          at,
          row.merchant_id,
          row.id,
          nextVersion,
          transitionId,
        ),
    );
  }

  const results = await db.batch(stmts);
  if ((results[0]?.meta.changes ?? 0) !== 1) {
    const fresh = (await getPayment(db, row.id)) ?? row;
    return { applied: false, reason: 'conflict', row: fresh };
  }
  return { applied: true, row: next };
}
