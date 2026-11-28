/**
 * The payment state machine. Pure functions only: no I/O, no clock.
 *
 * created -> requested -> pending -> succeeded | failed | cancelled | timed_out
 * plus needs_review, reachable from pending (verification problems), from
 * requested (push outcome unknown) and from timed_out (late success only).
 */

export const STATES = [
  'created',
  'requested',
  'pending',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'needs_review',
] as const;
export type State = (typeof STATES)[number];

export const TERMINAL: ReadonlySet<State> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'needs_review',
]);

export type PublicStatus = 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'needs_review';

/** created and requested are internal; the API contract reports them as pending. */
export function publicStatus(state: State): PublicStatus {
  return state === 'created' || state === 'requested' ? 'pending' : state;
}

export type Outcome = 'succeeded' | 'failed' | 'cancelled' | 'timed_out';

/**
 * Daraja ResultCode -> outcome. 0 is the only success. Unknown codes are failures,
 * never successes. A non-integer or missing code is also a failure.
 */
export function outcomeForResultCode(code: unknown): Outcome {
  if (typeof code !== 'number' || !Number.isInteger(code)) return 'failed';
  switch (code) {
    case 0:
      return 'succeeded';
    case 1032:
      return 'cancelled';
    case 1037:
      return 'timed_out';
    default:
      return 'failed';
  }
}

export type PaymentEvent =
  | { type: 'push_sent' }
  | { type: 'push_accepted' }
  | { type: 'push_rejected' }
  | { type: 'push_unknown' }
  /** A final result from a trusted source: a non-success callback or an STK Query. */
  | { type: 'result'; code: number; source: 'callback' | 'query' }
  /** A success callback whose fields matched and that an STK Query confirmed. */
  | { type: 'verified_success' }
  /** A success callback that disagrees with the stored request or the STK Query. */
  | { type: 'mismatch'; flag: string }
  /** No final result before the deadline. */
  | { type: 'deadline'; unverifiedSuccess: boolean };

export type Transition =
  { ok: true; to: State; flags: string[] } | { ok: false; reason: 'ignored_terminal' | 'illegal' };

const ok = (to: State, flags: string[] = []): Transition => ({ ok: true, to, flags });

export function transition(from: State, event: PaymentEvent): Transition {
  switch (event.type) {
    case 'push_sent':
      return from === 'created' ? ok('requested') : illegal(from);
    case 'push_accepted':
      return from === 'requested' ? ok('pending') : illegal(from);
    case 'push_rejected':
      return from === 'requested' ? ok('failed') : illegal(from);
    case 'push_unknown':
      return from === 'requested' || from === 'created'
        ? ok('needs_review', ['push_outcome_unknown'])
        : illegal(from);
    case 'result': {
      const outcome = outcomeForResultCode(event.code);
      if (from === 'pending') {
        // A raw success result is only final when it came from the STK Query.
        if (outcome === 'succeeded' && event.source === 'callback') return illegal(from);
        return ok(outcome, outcome === 'succeeded' ? ['settled_by_query'] : []);
      }
      if (from === 'timed_out' && outcome === 'succeeded') {
        // Late success: never silently succeeded, never lost.
        return ok('needs_review', ['late_success']);
      }
      return TERMINAL.has(from) ? ignored() : illegal(from);
    }
    case 'verified_success':
      if (from === 'pending') return ok('succeeded');
      if (from === 'timed_out') return ok('needs_review', ['late_success']);
      return TERMINAL.has(from) ? ignored() : illegal(from);
    case 'mismatch':
      if (from === 'pending') return ok('needs_review', [event.flag]);
      return TERMINAL.has(from) ? ignored() : illegal(from);
    case 'deadline':
      if (from === 'pending') {
        return event.unverifiedSuccess
          ? ok('needs_review', ['unverified_success'])
          : ok('timed_out', ['no_result_before_deadline']);
      }
      if (from === 'created' || from === 'requested') return ok('needs_review', ['push_outcome_unknown']);
      return TERMINAL.has(from) ? ignored() : illegal(from);
  }
}

function ignored(): Transition {
  return { ok: false, reason: 'ignored_terminal' };
}
function illegal(_from: State): Transition {
  return { ok: false, reason: 'illegal' };
}

/** Which outbound webhook event a state produces, if any. */
export function webhookEventFor(state: State): string | null {
  switch (state) {
    case 'succeeded':
      return 'payment.succeeded';
    case 'failed':
      return 'payment.failed';
    case 'cancelled':
      return 'payment.cancelled';
    case 'timed_out':
      return 'payment.timed_out';
    case 'needs_review':
      return 'payment.flagged';
    default:
      return null;
  }
}
