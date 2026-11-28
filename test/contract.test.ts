import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/core/crypto';
import { nairobiDate } from '../src/core/time';
import { CALLBACK_TOKEN, SK, harness, uniquePhone, uniqueRef } from './helpers';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PAYMENT_KEYS = [
  'id',
  'reference',
  'amount',
  'currency',
  'phone_masked',
  'status',
  'created_at',
  'updated_at',
  'expires_at',
  'flags',
];
const OPTIONAL_KEYS = ['result_code', 'result_desc', 'mpesa_receipt', 'checkout_request_id'];

function expectPaymentShape(p: Record<string, unknown>) {
  for (const k of PAYMENT_KEYS) expect(p).toHaveProperty(k);
  for (const k of Object.keys(p)) expect([...PAYMENT_KEYS, ...OPTIONAL_KEYS]).toContain(k);
  expect(p.id).toMatch(/^pay_[0-9a-f]{24}$/);
  expect(p.currency).toBe('KES');
  expect(Number.isInteger(p.amount)).toBe(true);
  expect(p.phone_masked).toMatch(/^254[17]\*{4}\d{3}$/);
  expect(['pending', 'succeeded', 'failed', 'cancelled', 'timed_out', 'needs_review']).toContain(p.status);
  expect(p.created_at).toMatch(ISO);
  expect(p.updated_at).toMatch(ISO);
  expect(p.expires_at).toMatch(ISO);
  expect(Array.isArray(p.flags)).toBe(true);
}

function expectError(body: any, code: string, field?: string) {
  expect(Object.keys(body)).toEqual(['error']);
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe('string');
  if (field) expect(body.error.field).toBe(field);
}

async function addMerchant(
  h: ReturnType<typeof harness>,
  id: string,
  key: string,
  webhookUrl: string | null = null,
) {
  await h.env.DB.batch([
    h.env.DB.prepare('INSERT OR IGNORE INTO merchants (id, name, webhook_url) VALUES (?, ?, ?)').bind(
      id,
      id,
      webhookUrl,
    ),
    h.env.DB.prepare(
      "INSERT OR IGNORE INTO api_keys (key_hash, merchant_id, kind, label, created_at) VALUES (?, ?, 'secret', 'test', 0)",
    ).bind(await sha256Hex(key), id),
  ]);
}

describe('public endpoints', () => {
  it('GET /v1/health', async () => {
    const r = await harness().request('GET', '/v1/health', { key: null });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ data: { ok: true, mode: 'mock', db: true, configured: true } });
  });

  it('GET /v1/config is public and contains no secrets', async () => {
    const h = harness();
    const r = await h.request('GET', '/v1/config', { key: null });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({
      mode: 'mock',
      currency: 'KES',
      moves_real_money: false,
      limits: { amount_min: 1, amount_max: 150000, publishable_key_max_amount: 1000 },
    });
    expect(r.body.data.scenarios).toHaveLength(8);
    const s = JSON.stringify(r.body);
    for (const secret of [CALLBACK_TOKEN, SK, 'test-phone-hash-secret', 'whsec_test_signing_secret']) {
      expect(s).not.toContain(secret);
    }
  });

  it('unknown routes are JSON 404s', async () => {
    const r = await harness().request('GET', '/nope', { key: null });
    expect(r.status).toBe(404);
    expectError(r.body, 'not_found');
  });
});

describe('auth', () => {
  it('requires a bearer key', async () => {
    const h = harness();
    const r = await h.request('GET', '/v1/payments', { key: null });
    expect(r.status).toBe(401);
    expectError(r.body, 'unauthorized');
    const bad = await h.request('GET', '/v1/payments', { key: 'pk_not_a_real_key' });
    expect(bad.status).toBe(401);
  });

  it('publishable keys are capped; the secret key is not', async () => {
    const h = harness();
    const capped = await h.pay({ amount: 1001 });
    expect(capped.status).toBe(422);
    expectError(capped.body, 'amount_exceeds_key_cap', 'amount');
    const secret = await h.pay({ amount: 1001, key: SK });
    expect(secret.status).toBe(202);
  });

  it('a merchant cannot read another merchant’s payments', async () => {
    const h = harness();
    const otherKey = `sk_other_${crypto.randomUUID()}`;
    await addMerchant(h, 'm_other', otherKey);
    const p = await h.pay();
    const r = await h.request('GET', `/v1/payments/${p.body.data.id}`, { key: otherKey });
    expect(r.status).toBe(404);
    expectError(r.body, 'not_found');
    const ev = await h.request('GET', `/v1/payments/${p.body.data.id}/events`, { key: otherKey });
    expect(ev.status).toBe(404);
  });
});

describe('POST /v1/payments', () => {
  it('returns 202 { data: Payment } with a masked phone and nothing internal', async () => {
    const h = harness();
    const r = await h.request('POST', '/v1/payments', {
      body: { amount: 120, phone: '+254 712 000 321', reference: uniqueRef(), description: 'Unga 2kg' },
      idem: crypto.randomUUID(),
    });
    expect(r.status).toBe(202);
    expect(Object.keys(r.body)).toEqual(['data']);
    expectPaymentShape(r.body.data);
    expect(r.body.data.phone_masked).toBe('2547****321');
    expect(JSON.stringify(r.body)).not.toMatch(/phone_hash|scenario|version|712000321/);
  });

  it('validates with a field-level error', async () => {
    const h = harness();
    const r = await h.request('POST', '/v1/payments', {
      body: { amount: 10, phone: '0812345678', reference: uniqueRef() },
      idem: crypto.randomUUID(),
    });
    expect(r.status).toBe(422);
    expectError(r.body, 'validation_error', 'phone');
    const j = await h.request('POST', '/v1/payments', {
      raw: '{not json',
      idem: crypto.randomUUID(),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(j.status).toBe(400);
    expectError(j.body, 'invalid_json');
  });

  it('rate limits per IP with Retry-After', async () => {
    const h = harness({ env: { RATE_LIMIT_IP_PER_MINUTE: '3' } });
    for (let i = 0; i < 3; i++) expect((await h.pay()).status).toBe(202);
    const r = await h.pay();
    expect(r.status).toBe(429);
    expectError(r.body, 'rate_limited');
    const ra = Number(r.headers.get('Retry-After'));
    expect(ra).toBeGreaterThanOrEqual(1);
    expect(ra).toBeLessThanOrEqual(60);
    h.advance(60_000);
    expect((await h.pay()).status).toBe(202);
  });

  it('rate limits per phone across IPs', async () => {
    const h = harness();
    const phone = uniquePhone();
    for (let i = 0; i < 5; i++) {
      const r = await h.request('POST', '/v1/payments', {
        body: { amount: 5, phone, reference: uniqueRef() },
        idem: crypto.randomUUID(),
        ip: `192.0.2.${i + 1}`,
      });
      expect(r.status).toBe(202);
    }
    const r = await h.request('POST', '/v1/payments', {
      body: { amount: 5, phone, reference: uniqueRef() },
      idem: crypto.randomUUID(),
      ip: '192.0.2.99',
    });
    expect(r.status).toBe(429);
    expect(r.headers.get('Retry-After')).toBeTruthy();
  });
});

describe('reads', () => {
  it('GET /v1/payments/:id', async () => {
    const h = harness();
    const p = await h.pay();
    const r = await h.request('GET', `/v1/payments/${p.body.data.id}`);
    expect(r.status).toBe(200);
    expectPaymentShape(r.body.data);
    expect((await h.request('GET', '/v1/payments/pay_doesnotexist')).status).toBe(404);
  });

  it('GET /v1/payments filters by reference and paginates with a cursor', async () => {
    const h = harness();
    const reference = uniqueRef();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const p = await h.pay({ reference, scenario: 'insufficient_funds' });
      ids.push(p.body.data.id);
      await h.tick(3000); // settle so the reference is free again
    }
    const page1 = await h.request('GET', `/v1/payments?reference=${reference}&limit=2`);
    expect(page1.status).toBe(200);
    expect(page1.body.data.items.map((p: any) => p.id)).toEqual([ids[2], ids[1]]);
    expect(page1.body.data.next_cursor).toBeTruthy();
    const page2 = await h.request(
      'GET',
      `/v1/payments?reference=${reference}&limit=2&cursor=${page1.body.data.next_cursor}`,
    );
    expect(page2.body.data.items.map((p: any) => p.id)).toEqual([ids[0]]);
    expect(page2.body.data.next_cursor).toBeNull();
    expect((await h.request('GET', '/v1/payments?limit=0')).status).toBe(400);
    expect((await h.request('GET', '/v1/payments?cursor=%%%')).status).toBe(400);
  });

  it('GET /v1/payments/:id/events returns a redacted, ordered timeline', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'success' });
    await h.tick(3000);
    const r = await h.request('GET', `/v1/payments/${p.body.data.id}/events`);
    expect(r.status).toBe(200);
    const kinds = [
      'request_sent',
      'daraja_accepted',
      'callback_received',
      'query_sent',
      'query_result',
      'state_changed',
      'webhook_sent',
      'flagged',
    ];
    for (const e of r.body.data) {
      expect(e.at).toMatch(ISO);
      expect(kinds).toContain(e.kind);
      expect(typeof e.summary).toBe('string');
      expect(e).toHaveProperty('detail');
    }
    const req = r.body.data.find((e: any) => e.kind === 'request_sent').detail.request;
    expect(req.Password).toBe('[redacted]');
    expect(req.PhoneNumber).toMatch(/^254[17]\*{4}\d{3}$/);
    expect(req.PartyA).toMatch(/^254[17]\*{4}\d{3}$/);
    expect(req.CallBackURL).not.toContain(CALLBACK_TOKEN);
    const cb = r.body.data.find((e: any) => e.kind === 'callback_received').detail.callback;
    const phoneItem = cb.Body.stkCallback.CallbackMetadata.Item.find((i: any) => i.Name === 'PhoneNumber');
    expect(String(phoneItem.Value)).toMatch(/\*{4}/);
  });

  it('GET /v1/feed returns state changes in order with a resumable cursor', async () => {
    const h = harness();
    const first = await h.request('GET', '/v1/feed?limit=200');
    let cursor = first.body.data.next_cursor;
    while (true) {
      const more = await h.request('GET', `/v1/feed?since=${cursor}&limit=200`);
      if (more.body.data.items.length === 0) break;
      cursor = more.body.data.next_cursor;
    }
    const p = await h.pay({ scenario: 'success' });
    await h.tick(3000);
    const r = await h.request('GET', `/v1/feed?since=${cursor}`);
    expect(r.status).toBe(200);
    const mine = r.body.data.items.filter((i: any) => i.payment.id === p.body.data.id);
    expect(mine.map((i: any) => i.to_state)).toEqual(['created', 'requested', 'pending', 'succeeded']);
    expect(mine[0].type).toBe('payment.created');
    expect(mine[3]).toMatchObject({ type: 'payment.state_changed', status: 'succeeded' });
    const cursors = r.body.data.items.map((i: any) => Number(i.cursor));
    expect([...cursors].sort((a, b) => a - b)).toEqual(cursors);
    const after = await h.request('GET', `/v1/feed?since=${r.body.data.next_cursor}`);
    expect(after.body.data.items.filter((i: any) => i.payment.id === p.body.data.id)).toEqual([]);
    expect((await h.request('GET', '/v1/feed?since=abc')).status).toBe(400);
  });

  it('GET /v1/reconciliation reports counts, totals, ledger balance and exceptions', async () => {
    const h = harness();
    for (const [scenario, amount] of [
      ['success', 100],
      ['success', 50],
      ['insufficient_funds', 30],
      ['callback_then_query_disagree', 20],
    ] as const) {
      await h.pay({ scenario, amount });
    }
    await h.tick(3000);
    const r = await h.request('GET', `/v1/reconciliation?date=${nairobiDate(h.now())}`);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.timezone).toBe('Africa/Nairobi');
    expect(d.totals).toEqual({ count: 4, amount_kes: 200 });
    expect(d.by_status.succeeded).toEqual({ count: 2, amount_kes: 150 });
    expect(d.by_status.failed).toEqual({ count: 1, amount_kes: 30 });
    expect(d.by_status.needs_review).toEqual({ count: 1, amount_kes: 20 });
    expect(d.ledger.day).toEqual({ debit_cents: 15000, credit_cents: 15000, balanced: true });
    expect(d.ledger.balanced).toBe(true);
    expect(d.ledger.succeeded_without_posting).toEqual([]);
    expect(d.exceptions).toHaveLength(1);
    expect(d.exceptions[0]).toMatchObject({ type: 'callback_query_mismatch', amount: 20 });
    expect((await h.request('GET', '/v1/reconciliation?date=2026-13-01')).status).toBe(400);
    expect((await h.request('GET', '/v1/reconciliation')).status).toBe(400);
  });

  it('reconciliation flags payments stuck in pending', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'timeout_no_callback' });
    // Simulate a cron outage: jump far past the deadline without running anything.
    h.advance(10 * 60_000);
    const r = await h.request('GET', `/v1/reconciliation?date=${nairobiDate(h.now() - 10 * 60_000)}`);
    expect(r.body.data.exceptions).toContainEqual(
      expect.objectContaining({ type: 'stuck_pending', payment_id: p.body.data.id }),
    );
  });
});

describe('refresh', () => {
  it('forces an STK Query and is rate limited', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'timeout_no_callback' });
    const id = p.body.data.id;
    h.advance(61_000);
    const r = await h.request('POST', `/v1/payments/${id}/refresh`);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'timed_out', result_code: 1037 });
    const again = await h.request('POST', `/v1/payments/${id}/refresh`);
    expect(again.status).toBe(429);
    expect(again.headers.get('Retry-After')).toBeTruthy();
  });
});

describe('Daraja callback route', () => {
  const cbPath = `/v1/daraja/callback/${CALLBACK_TOKEN}`;

  it('always answers 200 Accepted, even for a wrong token or garbage', async () => {
    const h = harness();
    for (const [path, raw] of [
      ['/v1/daraja/callback/wrong-token', '{}'],
      [cbPath, 'not json'],
      [cbPath, '{"Body":{}}'],
    ]) {
      const r = await h.request('POST', path!, { key: null, raw });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ResultCode: 0, ResultDesc: 'Accepted' });
    }
  });

  it('a wrong token cannot settle a payment', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'timeout_no_callback', amount: 10 });
    const forged = {
      Body: {
        stkCallback: {
          MerchantRequestID: 'x',
          CheckoutRequestID: p.body.data.checkout_request_id,
          ResultCode: 1032,
          ResultDesc: 'forged',
        },
      },
    };
    await h.request('POST', '/v1/daraja/callback/not-the-token-0000000000000', {
      key: null,
      body: forged,
    });
    expect((await h.get(p.body.data.id)).status).toBe('pending');
  });

  it('unknown CheckoutRequestIDs are acknowledged and counted as unmatched', async () => {
    const h = harness();
    const r = await h.request('POST', cbPath, {
      key: null,
      body: {
        Body: { stkCallback: { CheckoutRequestID: `ws_CO_UNKNOWN_${crypto.randomUUID()}`, ResultCode: 0 } },
      },
    });
    expect(r.status).toBe(200);
    const rec = await h.request('GET', `/v1/reconciliation?date=${nairobiDate(h.now())}`);
    expect(rec.body.data.unmatched_callbacks).toBeGreaterThanOrEqual(1);
  });

  it('a success callback with the wrong amount goes to needs_review (callback_field_mismatch)', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'timeout_no_callback', amount: 100 });
    await h.request('POST', cbPath, {
      key: null,
      body: {
        Body: {
          stkCallback: {
            MerchantRequestID: 'x',
            CheckoutRequestID: p.body.data.checkout_request_id,
            ResultCode: 0,
            ResultDesc: 'ok',
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 1 },
                { Name: 'MpesaReceiptNumber', Value: 'FAKE123' },
              ],
            },
          },
        },
      },
    });
    const after = await h.get(p.body.data.id);
    expect(after.status).toBe('needs_review');
    expect(after.flags).toEqual(['callback_field_mismatch']);
  });

  it('a success callback from a different phone goes to needs_review', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'timeout_no_callback', amount: 100, phone: '0700000001' });
    await h.request('POST', cbPath, {
      key: null,
      body: {
        Body: {
          stkCallback: {
            CheckoutRequestID: p.body.data.checkout_request_id,
            ResultCode: 0,
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 100 },
                { Name: 'PhoneNumber', Value: 254799999999 },
              ],
            },
          },
        },
      },
    });
    expect((await h.get(p.body.data.id)).flags).toEqual(['callback_field_mismatch']);
  });

  it('a conflicting replay after a final state is counted as a duplicate and changes nothing', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'success' });
    await h.tick(3000);
    // Same CheckoutRequestID, different body (a failure): the (checkout_request_id, kind)
    // constraint treats it as a replay, so it cannot overturn the settled result.
    const before = await h.get(p.body.data.id);
    expect(before.status).toBe('succeeded');
    await h.request('POST', cbPath, {
      key: null,
      body: { Body: { stkCallback: { CheckoutRequestID: p.body.data.checkout_request_id, ResultCode: 1 } } },
    });
    expect((await h.get(p.body.data.id)).status).toBe('succeeded');
  });
});

describe('CORS', () => {
  it('echoes allowed origins only', async () => {
    const h = harness({ env: { ALLOWED_ORIGINS: 'https://shop.example' } });
    const ok = await h.request('GET', '/v1/config', {
      key: null,
      headers: { Origin: 'https://shop.example' },
    });
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe('https://shop.example');
    const no = await h.request('GET', '/v1/config', {
      key: null,
      headers: { Origin: 'https://evil.example' },
    });
    expect(no.headers.get('Access-Control-Allow-Origin')).toBeNull();
    const pre = await h.request('OPTIONS', '/v1/payments', {
      key: null,
      headers: {
        Origin: 'https://shop.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,idempotency-key,content-type',
      },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain('idempotency-key');
  });
});

describe('configuration safety', () => {
  it('sandbox mode without credentials refuses API calls and reports unhealthy', async () => {
    const h = harness({ env: { DARAJA_MODE: 'sandbox' } });
    const health = await h.request('GET', '/v1/health', { key: null });
    expect(health.status).toBe(503);
    expect(health.body.data.configured).toBe(false);
    const r = await h.pay();
    expect(r.status).toBe(503);
    expectError(r.body, 'not_configured');
    expect(JSON.stringify(r.body)).not.toContain('DARAJA_');
  });
});
