import { describe, expect, it } from 'vitest';
import { nairobiDate } from '../src/core/time';
import { harness, journalFor, type Harness } from './helpers';

/**
 * Every mock scenario, end to end through the real HTTP routes: create -> mock Daraja ->
 * callback delivered to the real callback route -> STK Query -> state, journal, events.
 * Time is driven by the test; the cron job runs on each tick.
 */

async function start(h: Harness, scenario: string, amount = 100) {
  const r = await h.pay({ scenario, amount });
  expect(r.status).toBe(202);
  expect(r.body.data).toMatchObject({ status: 'pending', amount, currency: 'KES', flags: [] });
  expect(r.body.data.checkout_request_id).toMatch(/^ws_CO_MOCK_/);
  return r.body.data.id as string;
}

async function noFullPhoneAnywhere(h: Harness, id: string) {
  const events = await h.events(id);
  const s = JSON.stringify(events);
  expect(s).not.toMatch(/254[17]\d{8}/);
  expect(s).not.toMatch(/"Password":"(?!\[redacted\])/);
  const row = await h.env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(id).first();
  expect(JSON.stringify(row)).not.toMatch(/254[17]\d{8}/);
  const cbs = await h.env.DB.prepare('SELECT body_redacted FROM callbacks WHERE payment_id = ?')
    .bind(id)
    .all();
  expect(JSON.stringify(cbs.results)).not.toMatch(/254[17]\d{8}/);
}

describe('mock scenarios end to end', () => {
  it('success: callback verified by STK Query, posted once to the journal', async () => {
    const h = harness();
    const id = await start(h, 'success', 250);
    expect((await h.get(id)).status).toBe('pending');
    await h.tick(3000);
    const p = await h.get(id);
    expect(p).toMatchObject({ status: 'succeeded', result_code: 0, flags: [] });
    expect(p.mpesa_receipt).toMatch(/^MOCK[0-9A-F]{6}$/);
    expect(await journalFor(h.env, id)).toEqual([
      { account: 'mpesa_clearing', direction: 'debit', amount_cents: 25000 },
      { account: 'merchant_payable', direction: 'credit', amount_cents: 25000 },
    ]);
    const kinds = (await h.events(id)).map((e) => e.kind);
    expect(kinds).toEqual([
      'state_changed', // -> created
      'state_changed', // created -> requested
      'request_sent',
      'daraja_accepted',
      'state_changed', // requested -> pending
      'callback_received',
      'query_sent',
      'query_result',
      'state_changed', // pending -> succeeded
    ]);
    await noFullPhoneAnywhere(h, id);
  });

  it.each([
    ['insufficient_funds', 'failed', 1],
    ['wrong_pin', 'failed', 2001],
    ['cancelled_by_user', 'cancelled', 1032],
  ])('%s -> %s with ResultCode %i and no journal posting', async (scenario, status, code) => {
    const h = harness();
    const id = await start(h, scenario);
    await h.tick(3000);
    const p = await h.get(id);
    expect(p).toMatchObject({ status, result_code: code });
    expect(p.result_desc).toBeTruthy();
    expect(p.mpesa_receipt).toBeUndefined();
    expect(await journalFor(h.env, id)).toEqual([]);
    await noFullPhoneAnywhere(h, id);
  });

  it('timeout_no_callback: no callback ever; STK Query later says 1037 -> timed_out', async () => {
    const h = harness();
    const id = await start(h, 'timeout_no_callback');
    await h.tick(3000);
    expect((await h.get(id)).status).toBe('pending');
    await h.tick(57_000); // 60 s: the cron queries stuck payments
    const p = await h.get(id);
    expect(p).toMatchObject({ status: 'timed_out', result_code: 1037 });
    const events = await h.events(id);
    expect(events.some((e) => e.kind === 'callback_received')).toBe(false);
    expect(events.some((e) => e.kind === 'query_result' && /1037/.test(e.summary))).toBe(true);
    expect(await journalFor(h.env, id)).toEqual([]);
  });

  it('duplicate_callback: the replay is acknowledged, counted and ignored; one posting', async () => {
    const h = harness();
    const id = await start(h, 'duplicate_callback');
    await h.tick(3000);
    expect((await h.get(id)).status).toBe('succeeded');
    await h.tick(1000); // second, identical callback
    const p = await h.get(id);
    expect(p.status).toBe('succeeded');
    expect(await journalFor(h.env, id)).toHaveLength(2);
    const row = await h.env.DB.prepare('SELECT duplicate_callbacks FROM payments WHERE id = ?')
      .bind(id)
      .first<{ duplicate_callbacks: number }>();
    expect(row?.duplicate_callbacks).toBe(1);
    const cbs = await h.env.DB.prepare('SELECT COUNT(*) AS n FROM callbacks WHERE payment_id = ?')
      .bind(id)
      .first<{ n: number }>();
    expect(cbs?.n).toBe(1);
    const events = await h.events(id);
    expect(events.filter((e) => e.kind === 'callback_received')).toHaveLength(2);
    expect(events.some((e) => /Duplicate callback/.test(e.summary))).toBe(true);
    const rec = await h.request('GET', `/v1/reconciliation?date=${nairobiDate(h.now())}`);
    expect(rec.body.data.exceptions).toContainEqual(
      expect.objectContaining({ type: 'duplicate_callbacks_ignored', payment_id: id, count: 1 }),
    );
  });

  it('late_success: timed out first, then the success callback -> needs_review (late_success), not posted', async () => {
    const h = harness();
    const id = await start(h, 'late_success', 75);
    await h.tick(3000);
    await h.tick(57_000); // 60 s: query says still processing
    expect((await h.get(id)).status).toBe('pending');
    await h.tick(30_000); // 90 s: deadline
    const timedOut = await h.get(id);
    expect(timedOut.status).toBe('timed_out');
    expect(timedOut.flags).toContain('no_result_before_deadline');
    await h.tick(15_000); // 105 s: the late success callback lands
    const p = await h.get(id);
    expect(p.status).toBe('needs_review');
    expect(p.flags).toContain('late_success');
    expect(p.mpesa_receipt).toMatch(/^MOCK/);
    expect(await journalFor(h.env, id)).toEqual([]);
    const events = await h.events(id);
    expect(events.map((e) => e.to_state).filter(Boolean)).toEqual([
      'created',
      'requested',
      'pending',
      'timed_out',
      'needs_review',
    ]);
    expect(events.some((e) => e.kind === 'flagged' && e.detail.flag === 'late_success')).toBe(true);
    const rec = await h.request('GET', `/v1/reconciliation?date=${nairobiDate(h.now())}`);
    expect(rec.body.data.exceptions).toContainEqual(
      expect.objectContaining({ type: 'late_success', payment_id: id, amount: 75 }),
    );
    expect(rec.body.data.ledger.balanced).toBe(true);
  });

  it('callback_then_query_disagree: callback says success, query says failed -> trust the query, needs_review', async () => {
    const h = harness();
    const id = await start(h, 'callback_then_query_disagree');
    await h.tick(3000);
    const p = await h.get(id);
    expect(p.status).toBe('needs_review');
    expect(p.flags).toEqual(['callback_query_mismatch']);
    expect(p.result_code).toBe(1); // the query's code, not the callback's
    expect(await journalFor(h.env, id)).toEqual([]);
    const rec = await h.request('GET', `/v1/reconciliation?date=${nairobiDate(h.now())}`);
    expect(rec.body.data.exceptions).toContainEqual(
      expect.objectContaining({ type: 'callback_query_mismatch', payment_id: id }),
    );
  });

  it('every scenario is deterministic: two runs give identical outcomes', async () => {
    const run = async () => {
      const h = harness();
      const out: Record<string, unknown> = {};
      const ids: Record<string, string> = {};
      for (const s of [
        'success',
        'insufficient_funds',
        'wrong_pin',
        'cancelled_by_user',
        'timeout_no_callback',
        'duplicate_callback',
        'late_success',
        'callback_then_query_disagree',
      ]) {
        ids[s] = await start(h, s);
      }
      for (const step of [3000, 1000, 56_000, 30_000, 15_000]) await h.tick(step);
      for (const [s, id] of Object.entries(ids)) {
        const p = await h.get(id);
        out[s] = { status: p.status, code: p.result_code, flags: p.flags };
      }
      return out;
    };
    const a = await run();
    expect(await run()).toEqual(a);
    expect(a).toMatchObject({
      success: { status: 'succeeded' },
      insufficient_funds: { status: 'failed', code: 1 },
      wrong_pin: { status: 'failed', code: 2001 },
      cancelled_by_user: { status: 'cancelled', code: 1032 },
      timeout_no_callback: { status: 'timed_out', code: 1037 },
      duplicate_callback: { status: 'succeeded' },
      late_success: { status: 'needs_review', flags: ['no_result_before_deadline', 'late_success'] },
      callback_then_query_disagree: { status: 'needs_review', flags: ['callback_query_mismatch'] },
    });
  });
});
