import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/core/crypto';
import { harness, uniquePhone, uniqueRef } from './helpers';

describe('canonical JSON', () => {
  it('ignores key order and whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: 'x' } })).toBe(
      canonicalJson({ a: { c: 'x', d: [1, 2] }, b: 1 }),
    );
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
  });
});

describe('Idempotency-Key', () => {
  it('is required', async () => {
    const h = harness();
    const r = await h.request('POST', '/v1/payments', {
      body: { amount: 10, phone: uniquePhone(), reference: uniqueRef() },
    });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: 'idempotency_key_required', field: 'Idempotency-Key' });
  });

  it('same key + same body returns the same payment (202 then 200) and sends one STK Push', async () => {
    const h = harness();
    const body = { amount: 50, phone: uniquePhone(), reference: uniqueRef(), scenario: 'success' };
    const idem = crypto.randomUUID();
    const first = await h.request('POST', '/v1/payments', { body, idem });
    expect(first.status).toBe(202);
    const reordered = {
      scenario: body.scenario,
      reference: body.reference,
      phone: body.phone,
      amount: body.amount,
    };
    const second = await h.request('POST', '/v1/payments', { body: reordered, idem });
    expect(second.status).toBe(200);
    expect(second.body.data.id).toBe(first.body.data.id);
    const pushes = (await h.events(first.body.data.id)).filter((e) => e.kind === 'request_sent');
    expect(pushes).toHaveLength(1);
    const count = await h.env.DB.prepare('SELECT COUNT(*) AS n FROM payments WHERE reference = ?')
      .bind(body.reference)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it('same key + different body is 409 idempotency_conflict', async () => {
    const h = harness();
    const idem = crypto.randomUUID();
    const phone = uniquePhone();
    const reference = uniqueRef();
    const a = await h.request('POST', '/v1/payments', { body: { amount: 10, phone, reference }, idem });
    expect(a.status).toBe(202);
    const b = await h.request('POST', '/v1/payments', { body: { amount: 11, phone, reference }, idem });
    expect(b.status).toBe(409);
    expect(b.body.error.code).toBe('idempotency_conflict');
  });

  it('a replay after the payment settled still returns it (200), with the current status', async () => {
    const h = harness();
    const idem = crypto.randomUUID();
    const body = { amount: 10, phone: uniquePhone(), reference: uniqueRef(), scenario: 'success' };
    const a = await h.request('POST', '/v1/payments', { body, idem });
    await h.tick(5000);
    const b = await h.request('POST', '/v1/payments', { body, idem });
    expect(b.status).toBe(200);
    expect(b.body.data).toMatchObject({ id: a.body.data.id, status: 'succeeded' });
  });

  it('concurrent requests with one key create exactly one payment', async () => {
    const h = harness();
    const idem = crypto.randomUUID();
    const body = { amount: 10, phone: uniquePhone(), reference: uniqueRef() };
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => h.request('POST', '/v1/payments', { body, idem })),
    );
    const ids = new Set(results.map((r) => r.body.data?.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.every((r) => r.status === 202 || r.status === 200)).toBe(true);
  });

  it('a request rejected by validation does not consume the key', async () => {
    const h = harness();
    const idem = crypto.randomUUID();
    const bad = await h.request('POST', '/v1/payments', {
      body: { amount: 0, phone: uniquePhone(), reference: 'x' },
      idem,
    });
    expect(bad.status).toBe(422);
    const good = await h.request('POST', '/v1/payments', {
      body: { amount: 5, phone: uniquePhone(), reference: uniqueRef() },
      idem,
    });
    expect(good.status).toBe(202);
  });

  it('allows only one in-flight payment per reference (different keys)', async () => {
    const h = harness();
    const reference = uniqueRef();
    const a = await h.pay({ reference });
    expect(a.status).toBe(202);
    const b = await h.pay({ reference });
    expect(b.status).toBe(409);
    expect(b.body.error).toMatchObject({ code: 'reference_pending', field: 'reference' });
    // Once the first is final, the reference can be retried.
    await h.tick(5000);
    expect((await h.get(a.body.data.id)).status).toBe('succeeded');
    const c = await h.pay({ reference });
    expect(c.status).toBe(202);
  });
});
