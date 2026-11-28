import { describe, expect, it } from 'vitest';
import { harness, CALLBACK_TOKEN } from './helpers';

/**
 * The sandbox client against a scripted fake of the Daraja HTTP API. This checks our
 * own request construction, token caching and response handling. It says nothing about
 * whether Safaricom's real sandbox behaves this way: that is not verified.
 */

const SANDBOX_ENV = {
  DARAJA_MODE: 'sandbox',
  PUBLIC_BASE_URL: 'https://gw.example',
  DARAJA_CONSUMER_KEY: 'fake-key',
  DARAJA_CONSUMER_SECRET: 'fake-secret',
  DARAJA_SHORTCODE: '000111',
  DARAJA_PASSKEY: 'fake-passkey',
};

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function fakeDaraja(handlers: Record<string, Handler>) {
  const calls: { path: string; init: RequestInit }[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, init });
    const h = handlers[url.pathname];
    if (!h) return new Response('not found', { status: 404 });
    return h(url, init);
  }) as typeof fetch;
  return { calls, f };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const oauth: Handler = () => json({ access_token: 'tok-123', expires_in: '3599' });

describe('sandbox mode', () => {
  it('sends a well-formed STK Push, caches the token, and settles via callback + query', async () => {
    let queryAnswer: unknown = {
      errorCode: '500.001.1001',
      errorMessage: 'The transaction is being processed',
    };
    const d = fakeDaraja({
      '/oauth/v1/generate': oauth,
      '/mpesa/stkpush/v1/processrequest': () =>
        json({
          MerchantRequestID: 'mr-1',
          CheckoutRequestID: 'ws_CO_TEST_1',
          ResponseCode: '0',
          ResponseDescription: 'Success. Request accepted for processing',
        }),
      '/mpesa/stkpushquery/v1/query': () =>
        json(queryAnswer, 'errorCode' in (queryAnswer as object) ? 500 : 200),
    });
    const start = Date.UTC(2026, 10, 28, 9, 0, 0);
    const h = harness({ env: SANDBOX_ENV, fetch: d.f, start });
    const r = await h.request('POST', '/v1/payments', {
      body: { amount: 10, phone: '0712345678', reference: 'sbx-1' },
      idem: crypto.randomUUID(),
    });
    expect(r.status).toBe(202);
    expect(r.body.data).toMatchObject({ status: 'pending', checkout_request_id: 'ws_CO_TEST_1' });

    const push = d.calls.find((c) => c.path === '/mpesa/stkpush/v1/processrequest')!;
    expect(new Headers(push.init.headers).get('Authorization')).toBe('Bearer tok-123');
    const body = JSON.parse(String(push.init.body));
    expect(body).toMatchObject({
      BusinessShortCode: '000111',
      Timestamp: '20261128120000',
      TransactionType: 'CustomerPayBillOnline',
      Amount: 10,
      PartyA: '254712345678',
      PartyB: '000111',
      PhoneNumber: '254712345678',
      CallBackURL: `https://gw.example/v1/daraja/callback/${CALLBACK_TOKEN}`,
    });
    expect(atob(body.Password)).toBe('000111fake-passkey20261128120000');
    const oauthCall = d.calls.find((c) => c.path === '/oauth/v1/generate')!;
    expect(new Headers(oauthCall.init.headers).get('Authorization')).toBe(
      `Basic ${btoa('fake-key:fake-secret')}`,
    );

    // Success callback arrives; the query still says processing -> stays pending, awaiting verification.
    const cb = {
      Body: {
        stkCallback: {
          MerchantRequestID: 'mr-1',
          CheckoutRequestID: 'ws_CO_TEST_1',
          ResultCode: 0,
          ResultDesc: 'ok',
          CallbackMetadata: {
            Item: [
              { Name: 'Amount', Value: 10 },
              { Name: 'MpesaReceiptNumber', Value: 'SBX0000001' },
              { Name: 'PhoneNumber', Value: 254712345678 },
            ],
          },
        },
      },
    };
    h.advance(5000);
    await h.request('POST', `/v1/daraja/callback/${CALLBACK_TOKEN}`, { key: null, body: cb });
    expect((await h.get(r.body.data.id)).status).toBe('pending');

    // Later the query agrees -> succeeded.
    queryAnswer = {
      ResponseCode: '0',
      ResultCode: '0',
      ResultDesc: 'processed',
      CheckoutRequestID: 'ws_CO_TEST_1',
    };
    await h.tick(10_000);
    const p = await h.get(r.body.data.id);
    expect(p).toMatchObject({ status: 'succeeded', mpesa_receipt: 'SBX0000001' });

    // One OAuth call for push + queries: the token is cached in D1.
    expect(d.calls.filter((c) => c.path === '/oauth/v1/generate')).toHaveLength(1);
    const stored = await h.env.DB.prepare('SELECT expires_at FROM daraja_tokens').first<{
      expires_at: number;
    }>();
    expect(stored?.expires_at).toBe(start + 3599_000);
  });

  it('refreshes the token shortly before it expires', async () => {
    const d = fakeDaraja({
      '/oauth/v1/generate': () => json({ access_token: `tok-${Math.random()}`, expires_in: '600' }),
      '/mpesa/stkpush/v1/processrequest': () =>
        json({ MerchantRequestID: 'm', CheckoutRequestID: `c-${Math.random()}`, ResponseCode: '0' }),
    });
    const h = harness({ env: SANDBOX_ENV, fetch: d.f });
    await h.env.DB.prepare('DELETE FROM daraja_tokens').run();
    await h.pay({ phone: '0712345678' });
    h.advance(400_000); // 120 s before expiry is the refresh threshold; still valid
    await h.pay({ phone: '0712345678' });
    expect(d.calls.filter((c) => c.path === '/oauth/v1/generate')).toHaveLength(1);
    h.advance(100_000); // inside the refresh window
    await h.pay({ phone: '0712345678' });
    expect(d.calls.filter((c) => c.path === '/oauth/v1/generate')).toHaveLength(2);
  });

  it('a 4xx rejection from Daraja fails the payment', async () => {
    const d = fakeDaraja({
      '/oauth/v1/generate': oauth,
      '/mpesa/stkpush/v1/processrequest': () =>
        json(
          { requestId: 'r', errorCode: '400.002.02', errorMessage: 'Bad Request - Invalid PhoneNumber' },
          400,
        ),
    });
    const h = harness({ env: SANDBOX_ENV, fetch: d.f });
    await h.env.DB.prepare('DELETE FROM daraja_tokens').run();
    const r = await h.pay({ phone: '0712345678' });
    expect(r.status).toBe(202);
    expect(r.body.data).toMatchObject({ status: 'failed', result_desc: 'Bad Request - Invalid PhoneNumber' });
  });

  it('a network error or 5xx on push is flagged for review, never assumed failed or succeeded', async () => {
    for (const handler of [
      () => {
        throw new TypeError('network down');
      },
      () => json({ error: 'boom' }, 503),
    ] as Handler[]) {
      const d = fakeDaraja({ '/oauth/v1/generate': oauth, '/mpesa/stkpush/v1/processrequest': handler });
      const h = harness({ env: SANDBOX_ENV, fetch: d.f });
      await h.env.DB.prepare('DELETE FROM daraja_tokens').run();
      const r = await h.pay({ phone: '0712345678' });
      expect(r.body.data).toMatchObject({ status: 'needs_review', flags: ['push_outcome_unknown'] });
    }
  });

  it('a success callback that the query contradicts goes to needs_review', async () => {
    const d = fakeDaraja({
      '/oauth/v1/generate': oauth,
      '/mpesa/stkpush/v1/processrequest': () =>
        json({ MerchantRequestID: 'm', CheckoutRequestID: 'ws_CO_TEST_X', ResponseCode: '0' }),
      '/mpesa/stkpushquery/v1/query': () =>
        json({ ResponseCode: '0', ResultCode: '1032', ResultDesc: 'cancelled' }),
    });
    const h = harness({ env: SANDBOX_ENV, fetch: d.f });
    await h.env.DB.prepare('DELETE FROM daraja_tokens').run();
    const r = await h.request('POST', '/v1/payments', {
      body: { amount: 10, phone: '0712345678', reference: `sbx-${crypto.randomUUID()}` },
      idem: crypto.randomUUID(),
    });
    await h.request('POST', `/v1/daraja/callback/${CALLBACK_TOKEN}`, {
      key: null,
      body: {
        Body: {
          stkCallback: {
            CheckoutRequestID: 'ws_CO_TEST_X',
            ResultCode: 0,
            CallbackMetadata: { Item: [{ Name: 'Amount', Value: 10 }] },
          },
        },
      },
    });
    const p = await h.get(r.body.data.id);
    expect(p).toMatchObject({
      status: 'needs_review',
      flags: ['callback_query_mismatch'],
      result_code: 1032,
    });
  });

  it('rejects the scenario field outside mock mode', async () => {
    const h = harness({ env: SANDBOX_ENV, fetch: fakeDaraja({}).f });
    const r = await h.pay({ scenario: 'success' });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatchObject({ code: 'validation_error', field: 'scenario' });
  });

  it('never stores the full phone number or the password', async () => {
    const d = fakeDaraja({
      '/oauth/v1/generate': oauth,
      '/mpesa/stkpush/v1/processrequest': () =>
        json({
          MerchantRequestID: 'm',
          CheckoutRequestID: `ws_CO_${crypto.randomUUID()}`,
          ResponseCode: '0',
        }),
    });
    const h = harness({ env: SANDBOX_ENV, fetch: d.f });
    const r = await h.request('POST', '/v1/payments', {
      body: { amount: 10, phone: '0798765432', reference: `sbx-${crypto.randomUUID()}` },
      idem: crypto.randomUUID(),
    });
    const id = r.body.data.id;
    const rows = await h.env.DB.batch([
      h.env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(id),
      h.env.DB.prepare('SELECT * FROM payment_events WHERE payment_id = ?').bind(id),
      h.env.DB.prepare('SELECT * FROM idempotency_keys WHERE payment_id = ?').bind(id),
    ]);
    const dump = JSON.stringify(rows.map((x) => x.results));
    expect(dump).not.toContain('798765432');
    expect(dump).not.toContain('fake-passkey');
    expect(dump).not.toContain(btoa('000111fake-passkey').slice(0, 12));
  });
});

describe('sandbox approved numbers (opt-in)', () => {
  const approved = { APPROVED_PHONES: '0712345678, +254798765432' };
  const run = async (env: Record<string, string>, phone: string) => {
    const d = fakeDaraja({
      '/oauth/v1/generate': oauth,
      '/mpesa/stkpush/v1/processrequest': () =>
        json({
          MerchantRequestID: 'mr-1',
          CheckoutRequestID: `ws_CO_TEST_${crypto.randomUUID()}`,
          ResponseCode: '0',
          ResponseDescription: 'Success. Request accepted for processing',
        }),
    });
    const h = harness({ env: { ...SANDBOX_ENV, ...env }, fetch: d.f });
    const r = await h.request('POST', '/v1/payments', {
      body: { amount: 1, phone, reference: `sbx-${crypto.randomUUID()}` },
      idem: crypto.randomUUID(),
    });
    return { r, d };
  };

  it('allows any number when the owner has not set a list', async () => {
    const envs: Record<string, string>[] = [{}, { APPROVED_PHONES: '' }, { APPROVED_PHONES: '   ' }];
    for (const env of envs) {
      const { r } = await run(env, '0700000001');
      expect(r.status).toBe(202);
    }
  });

  it('with a list: refuses other numbers before anything is sent to Safaricom', async () => {
    const { r, d } = await run(approved, '0700000001');
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: 'phone_not_approved', field: 'phone' });
    expect(d.calls).toHaveLength(0);
  });

  it('a list with no valid number refuses everyone instead of silently allowing everyone', async () => {
    const { r, d } = await run({ APPROVED_PHONES: 'not-a-number, 123' }, '0712345678');
    expect(r.status).toBe(403);
    expect(d.calls).toHaveLength(0);
  });

  it('matches an approved number whatever format it is written in, on either side', async () => {
    for (const phone of ['0712345678', '+254 712 345 678', '254712345678', '0798765432']) {
      const { r } = await run(approved, phone);
      expect(r.status, phone).toBe(202);
    }
  });

  it('reports the policy in the public config and never lists the numbers', async () => {
    const open = await harness({ env: SANDBOX_ENV }).request('GET', '/v1/config');
    expect(open.body.data).toMatchObject({ phone_policy: 'any_number', moves_real_money: null });
    const closed = await harness({ env: { ...SANDBOX_ENV, ...approved } }).request('GET', '/v1/config');
    expect(closed.body.data).toMatchObject({ mode: 'sandbox', phone_policy: 'approved_numbers_only' });
    expect(JSON.stringify(closed.body)).not.toContain('712345678');
  });
});
