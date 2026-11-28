import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/core/crypto';
import { verifyWebhook } from '../src/core/signing';
import { backoffMs, MAX_WEBHOOK_ATTEMPTS } from '../src/gateway/webhooks';
import { harness } from './helpers';

const SECRET = 'whsec_test_signing_secret';

async function merchantWithHook(h: ReturnType<typeof harness>, url: string) {
  const id = `m_hook_${crypto.randomUUID().slice(0, 8)}`;
  const key = `sk_hook_${crypto.randomUUID()}`;
  await h.env.DB.batch([
    h.env.DB.prepare('INSERT INTO merchants (id, name, webhook_url) VALUES (?, ?, ?)').bind(id, id, url),
    h.env.DB.prepare(
      "INSERT INTO api_keys (key_hash, merchant_id, kind, label, created_at) VALUES (?, ?, 'secret', 'test', 0)",
    ).bind(await sha256Hex(key), id),
  ]);
  return key;
}

function recorder(statuses: number[]) {
  const calls: { url: string; body: string; headers: Headers }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body), headers: new Headers(init?.headers) });
    const status = statuses.length ? statuses.shift()! : 200;
    return new Response('ok', { status });
  }) as typeof fetch;
  return { calls, f };
}

describe('outbound webhooks', () => {
  it('signs payment.succeeded with X-Gateway-Signature over "t.body"', async () => {
    const rec = recorder([200]);
    const h = harness({ fetch: rec.f });
    const key = await merchantWithHook(h, 'https://merchant.example/hooks');
    const p = await h.pay({ scenario: 'success', key });
    await h.tick(3000); // settles; the same cron run delivers the webhook
    expect(rec.calls).toHaveLength(1);
    const call = rec.calls[0]!;
    expect(call.url).toBe('https://merchant.example/hooks');
    const sig = call.headers.get('X-Gateway-Signature')!;
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(await verifyWebhook(SECRET, call.body, sig, Math.floor(h.now() / 1000))).toBe(true);
    const payload = JSON.parse(call.body);
    expect(payload).toMatchObject({
      type: 'payment.succeeded',
      data: { id: p.body.data.id, status: 'succeeded' },
    });
    expect(call.body).not.toMatch(/254[17]\d{8}/);
    const events = await h.request('GET', `/v1/payments/${p.body.data.id}/events`, { key });
    expect(events.body.data.some((e: any) => e.kind === 'webhook_sent')).toBe(true);
  });

  it.each([
    ['insufficient_funds', 'payment.failed'],
    ['cancelled_by_user', 'payment.cancelled'],
    ['callback_then_query_disagree', 'payment.flagged'],
  ])('%s emits %s', async (scenario, type) => {
    const rec = recorder([]);
    const h = harness({ fetch: rec.f });
    const key = await merchantWithHook(h, 'https://merchant.example/hooks');
    await h.pay({ scenario, key });
    await h.tick(3000);
    expect(rec.calls.map((c) => JSON.parse(c.body).type)).toEqual([type]);
  });

  it('emits payment.timed_out then payment.flagged for a late success', async () => {
    const rec = recorder([]);
    const h = harness({ fetch: rec.f });
    const key = await merchantWithHook(h, 'https://merchant.example/hooks');
    await h.pay({ scenario: 'late_success', key });
    for (const step of [3000, 57_000, 30_000, 15_000, 1000]) await h.tick(step);
    expect(rec.calls.map((c) => JSON.parse(c.body).type)).toEqual(['payment.timed_out', 'payment.flagged']);
  });

  it('retries failures with backoff from the cron job, then stops', async () => {
    const rec = recorder([500, 500, 200]);
    const h = harness({ fetch: rec.f });
    const key = await merchantWithHook(h, 'https://merchant.example/hooks');
    const p = await h.pay({ scenario: 'success', key });
    await h.tick(3000); // attempt 1 -> 500
    expect(rec.calls).toHaveLength(1);
    await h.tick(30_000); // not due yet (1 minute backoff)
    expect(rec.calls).toHaveLength(1);
    await h.tick(31_000); // attempt 2 -> 500
    expect(rec.calls).toHaveLength(2);
    await h.tick(2 * 60_000); // attempt 3 -> 200
    expect(rec.calls).toHaveLength(3);
    await h.tick(60 * 60_000);
    expect(rec.calls).toHaveLength(3);
    const row = await h.env.DB.prepare(
      'SELECT status, attempts, last_status_code FROM webhook_deliveries WHERE payment_id = ?',
    )
      .bind(p.body.data.id)
      .first();
    expect(row).toEqual({ status: 'delivered', attempts: 3, last_status_code: 200 });
  });

  it('gives up after the maximum attempts', async () => {
    const rec = recorder(Array(20).fill(503));
    const h = harness({ fetch: rec.f });
    const key = await merchantWithHook(h, 'https://merchant.example/hooks');
    const p = await h.pay({ scenario: 'success', key });
    await h.tick(3000);
    for (let i = 0; i < 12; i++) await h.tick(61 * 60_000);
    expect(rec.calls).toHaveLength(MAX_WEBHOOK_ATTEMPTS);
    const row = await h.env.DB.prepare('SELECT status FROM webhook_deliveries WHERE payment_id = ?')
      .bind(p.body.data.id)
      .first<{ status: string }>();
    expect(row?.status).toBe('failed');
  });

  it('does not create deliveries for merchants without a webhook URL', async () => {
    const rec = recorder([]);
    const h = harness({ fetch: rec.f });
    const p = await h.pay({ scenario: 'success' });
    await h.tick(3000);
    const n = await h.env.DB.prepare('SELECT COUNT(*) AS n FROM webhook_deliveries WHERE payment_id = ?')
      .bind(p.body.data.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
    expect(rec.calls).toHaveLength(0);
  });

  it('backoff doubles from one minute and caps at an hour', () => {
    expect([1, 2, 3, 4, 7, 8, 20].map((a) => backoffMs(a) / 60_000)).toEqual([1, 2, 4, 8, 60, 60, 60]);
  });
});
