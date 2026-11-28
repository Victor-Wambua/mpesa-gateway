import { describe, expect, it } from 'vitest';
import { applyTransition, getPayment } from '../src/gateway/store';
import { SK, harness, journalFor } from './helpers';

/**
 * Two workers holding the same stale row race to apply a transition. Exactly one wins,
 * and only the winner's events, journal lines and webhook rows are written.
 * (Regression: the guard used to check only the new version number, which the loser
 * computes too, so the loser's events were attached to the winner's update.)
 */
describe('concurrent transitions', () => {
  it('a timeout raced twice writes one state change and one flag', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'timeout_no_callback' });
    const row = (await getPayment(h.env.DB, p.body.data.id))!;
    const results = await Promise.all([
      applyTransition(h.env.DB, row, { type: 'deadline', unverifiedSuccess: false }, h.now()),
      applyTransition(h.env.DB, row, { type: 'deadline', unverifiedSuccess: false }, h.now()),
      applyTransition(h.env.DB, row, { type: 'deadline', unverifiedSuccess: false }, h.now()),
    ]);
    expect(results.filter((r) => r.applied)).toHaveLength(1);
    const events = await h.events(p.body.data.id);
    expect(events.filter((e) => e.to_state === 'timed_out')).toHaveLength(1);
    expect(events.filter((e) => e.kind === 'flagged')).toHaveLength(1);
  });

  it('a success raced twice posts to the journal once', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'timeout_no_callback', amount: 400, key: SK });
    const row = (await getPayment(h.env.DB, p.body.data.id))!;
    const results = await Promise.all([
      applyTransition(h.env.DB, row, { type: 'result', code: 0, source: 'query' }, h.now()),
      applyTransition(h.env.DB, row, { type: 'result', code: 0, source: 'query' }, h.now()),
    ]);
    expect(results.filter((r) => r.applied)).toHaveLength(1);
    expect(await journalFor(h.env, p.body.data.id)).toHaveLength(2);
    const events = await h.events(p.body.data.id);
    expect(events.filter((e) => e.to_state === 'succeeded')).toHaveLength(1);
  });

  it('parallel polls of a payment past its deadline time it out once', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'late_success' });
    h.advance(91_000);
    await Promise.all([
      h.request('GET', `/v1/payments/${p.body.data.id}`),
      h.request('GET', `/v1/payments/${p.body.data.id}`),
      h.request('GET', `/v1/payments/${p.body.data.id}/events`),
    ]);
    const events = await h.events(p.body.data.id);
    expect(events.filter((e) => e.to_state === 'timed_out')).toHaveLength(1);
  });
});
