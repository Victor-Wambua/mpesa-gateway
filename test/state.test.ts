import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  STATES,
  TERMINAL,
  outcomeForResultCode,
  publicStatus,
  transition,
  type PaymentEvent,
  type State,
} from '../src/core/state';

describe('result code mapping', () => {
  it('maps the documented codes', () => {
    expect(outcomeForResultCode(0)).toBe('succeeded');
    expect(outcomeForResultCode(1032)).toBe('cancelled');
    expect(outcomeForResultCode(1037)).toBe('timed_out');
    expect(outcomeForResultCode(1)).toBe('failed');
    expect(outcomeForResultCode(2001)).toBe('failed');
  });

  it('never turns an unknown or malformed code into success', () => {
    fc.assert(
      fc.property(fc.anything(), (code) => {
        if (code === 0) return;
        expect(outcomeForResultCode(code)).not.toBe('succeeded');
      }),
    );
    expect(outcomeForResultCode('0')).toBe('failed');
    expect(outcomeForResultCode(0.5)).toBe('failed');
    expect(outcomeForResultCode(null)).toBe('failed');
  });
});

describe('happy path', () => {
  it('created -> requested -> pending -> succeeded', () => {
    const a = transition('created', { type: 'push_sent' });
    expect(a).toEqual({ ok: true, to: 'requested', flags: [] });
    const b = transition('requested', { type: 'push_accepted' });
    expect(b).toEqual({ ok: true, to: 'pending', flags: [] });
    const c = transition('pending', { type: 'verified_success' });
    expect(c).toEqual({ ok: true, to: 'succeeded', flags: [] });
  });

  it('internal states read as pending in the API', () => {
    expect(publicStatus('created')).toBe('pending');
    expect(publicStatus('requested')).toBe('pending');
    expect(publicStatus('pending')).toBe('pending');
    expect(publicStatus('needs_review')).toBe('needs_review');
  });
});

describe('results while pending', () => {
  it('a success callback alone is never final', () => {
    expect(transition('pending', { type: 'result', code: 0, source: 'callback' }).ok).toBe(false);
  });
  it('a success from the STK Query settles, with a flag', () => {
    expect(transition('pending', { type: 'result', code: 0, source: 'query' })).toEqual({
      ok: true,
      to: 'succeeded',
      flags: ['settled_by_query'],
    });
  });
  it.each([
    [1, 'failed'],
    [2001, 'failed'],
    [1032, 'cancelled'],
    [1037, 'timed_out'],
    [9999, 'failed'],
  ] as const)('code %i -> %s', (code, to) => {
    for (const source of ['callback', 'query'] as const) {
      const t = transition('pending', { type: 'result', code, source });
      expect(t.ok && t.to).toBe(to);
    }
  });
  it('a callback/query disagreement goes to needs_review', () => {
    expect(transition('pending', { type: 'mismatch', flag: 'callback_query_mismatch' })).toEqual({
      ok: true,
      to: 'needs_review',
      flags: ['callback_query_mismatch'],
    });
  });
});

describe('deadline', () => {
  it('times out a pending payment with no result', () => {
    expect(transition('pending', { type: 'deadline', unverifiedSuccess: false })).toEqual({
      ok: true,
      to: 'timed_out',
      flags: ['no_result_before_deadline'],
    });
  });
  it('an unverified success at the deadline is flagged, not succeeded and not lost', () => {
    expect(transition('pending', { type: 'deadline', unverifiedSuccess: true })).toEqual({
      ok: true,
      to: 'needs_review',
      flags: ['unverified_success'],
    });
  });
  it('a push that never confirmed is flagged', () => {
    for (const s of ['created', 'requested'] as const) {
      const t = transition(s, { type: 'deadline', unverifiedSuccess: false });
      expect(t).toEqual({ ok: true, to: 'needs_review', flags: ['push_outcome_unknown'] });
    }
  });
});

describe('terminal states', () => {
  it('late success after timed_out -> needs_review with late_success', () => {
    for (const e of [
      { type: 'result', code: 0, source: 'callback' },
      { type: 'result', code: 0, source: 'query' },
      { type: 'verified_success' },
    ] as PaymentEvent[]) {
      expect(transition('timed_out', e)).toEqual({ ok: true, to: 'needs_review', flags: ['late_success'] });
    }
  });

  it('a late failure after timed_out is ignored', () => {
    expect(transition('timed_out', { type: 'result', code: 1032, source: 'callback' })).toEqual({
      ok: false,
      reason: 'ignored_terminal',
    });
  });

  const anyEvent: fc.Arbitrary<PaymentEvent> = fc.oneof(
    fc.constant<PaymentEvent>({ type: 'push_sent' }),
    fc.constant<PaymentEvent>({ type: 'push_accepted' }),
    fc.constant<PaymentEvent>({ type: 'push_rejected' }),
    fc.constant<PaymentEvent>({ type: 'push_unknown' }),
    fc.record({
      type: fc.constant('result' as const),
      code: fc.integer({ min: -5, max: 5000 }),
      source: fc.constantFrom('callback' as const, 'query' as const),
    }),
    fc.constant<PaymentEvent>({ type: 'verified_success' }),
    fc.constant<PaymentEvent>({ type: 'mismatch', flag: 'callback_query_mismatch' }),
    fc.record({ type: fc.constant('deadline' as const), unverifiedSuccess: fc.boolean() }),
  );

  it('terminal states never change, except timed_out -> needs_review on late success', () => {
    fc.assert(
      fc.property(fc.constantFrom(...TERMINAL), anyEvent, (from, event) => {
        const t = transition(from, event);
        if (!t.ok) return;
        expect(from).toBe('timed_out');
        expect(t.to).toBe('needs_review');
        expect(t.flags).toEqual(['late_success']);
      }),
    );
  });

  it('succeeded is reachable only from pending', () => {
    fc.assert(
      fc.property(fc.constantFrom(...STATES), anyEvent, (from: State, event) => {
        const t = transition(from, event);
        if (t.ok && t.to === 'succeeded') expect(from).toBe('pending');
      }),
    );
  });

  it('any random walk ends in a valid state and never leaves a terminal state except via late success', () => {
    fc.assert(
      fc.property(fc.array(anyEvent, { maxLength: 30 }), (events) => {
        let s: State = 'created';
        for (const e of events) {
          const t = transition(s, e);
          if (!t.ok) continue;
          if (TERMINAL.has(s)) expect(s === 'timed_out' && t.to === 'needs_review').toBe(true);
          s = t.to;
        }
        expect(STATES).toContain(s);
      }),
    );
  });
});
