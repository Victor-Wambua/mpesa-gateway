import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { timingSafeEqual } from '../src/core/crypto';
import { balance, capturePosting, kesToCents } from '../src/core/journal';
import { stkCredentials, stkPassword } from '../src/core/password';
import { hashPhone, maskPhone, normalisePhone } from '../src/core/phone';
import { redact } from '../src/core/redact';
import { signWebhook, verifyWebhook } from '../src/core/signing';
import { nairobiDate, nairobiDayBounds, nairobiTimestamp } from '../src/core/time';
import { validatePaymentRequest } from '../src/core/validate';

describe('phone normalisation', () => {
  it.each([
    ['0712345678', '254712345678'],
    ['0112345678', '254112345678'],
    ['+254712345678', '254712345678'],
    ['254712345678', '254712345678'],
    ['+254 712 345 678', '254712345678'],
    ['0712-345-678', '254712345678'],
    ['254112345678', '254112345678'],
  ])('%s -> %s', (input, out) => {
    expect(normalisePhone(input)).toBe(out);
  });

  it.each([
    '0812345678',
    '071234567',
    '07123456789',
    '255712345678',
    '+254812345678',
    '712345678',
    '',
    'abc',
    '25471234567x',
  ])('rejects %s', (input) => {
    expect(normalisePhone(input)).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(normalisePhone(712345678)).toBeNull();
    expect(normalisePhone(null)).toBeNull();
  });

  it('every accepted input normalises to 12 digits starting 2547 or 2541', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const n = normalisePhone(s);
        if (n !== null) expect(n).toMatch(/^254[17]\d{8}$/);
      }),
    );
  });

  it('masks to 2547****678', () => {
    expect(maskPhone('254712345678')).toBe('2547****678');
  });

  it('hashes with a key: same number + key is stable, a different key differs', async () => {
    const a = await hashPhone('k1', '254712345678');
    expect(a).toBe(await hashPhone('k1', '254712345678'));
    expect(a).not.toBe(await hashPhone('k2', '254712345678'));
    expect(a).not.toContain('712345678');
  });
});

describe('STK password and timestamp', () => {
  it('timestamp is YYYYMMDDHHmmss in Africa/Nairobi (UTC+3)', () => {
    expect(nairobiTimestamp(Date.UTC(2026, 0, 1, 21, 30, 5))).toBe('20260102003005');
    expect(nairobiTimestamp(Date.UTC(2026, 10, 28, 9, 0, 0))).toBe('20261128120000');
  });

  it('agrees with the fixed +03:00 offset for any instant', () => {
    fc.assert(
      fc.property(fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2100, 0, 1) }), (ms) => {
        const shifted = new Date(ms + 3 * 3600_000).toISOString();
        const expected = shifted.slice(0, 19).replace(/[-T:]/g, '');
        expect(nairobiTimestamp(ms)).toBe(expected);
      }),
    );
  });

  it('password is base64(shortcode + passkey + timestamp)', () => {
    const p = stkPassword('600000', 'passkey', '20260102003005');
    expect(atob(p)).toBe('600000passkey20260102003005');
  });

  it('stkCredentials uses the same timestamp for both fields', () => {
    const c = stkCredentials('600000', 'pk', Date.UTC(2026, 5, 1, 0, 0, 0));
    expect(c.Timestamp).toBe('20260601030000');
    expect(atob(c.Password)).toBe(`600000pk${c.Timestamp}`);
  });
});

describe('Nairobi day bounds', () => {
  it('a Nairobi day starts at 21:00 UTC the previous day', () => {
    const b = nairobiDayBounds('2026-11-28');
    expect(b && new Date(b.start).toISOString()).toBe('2026-11-27T21:00:00.000Z');
    expect(b && new Date(b.end).toISOString()).toBe('2026-11-28T21:00:00.000Z');
  });
  it('rejects invalid dates', () => {
    expect(nairobiDayBounds('2026-02-30')).toBeNull();
    expect(nairobiDayBounds('28-11-2026')).toBeNull();
  });
  it('nairobiDate is consistent with the bounds', () => {
    fc.assert(
      fc.property(fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2040, 0, 1) }), (ms) => {
        const b = nairobiDayBounds(nairobiDate(ms));
        expect(b && ms >= b.start && ms < b.end).toBe(true);
      }),
    );
  });
});

describe('redaction', () => {
  it('removes passwords and tokens and masks phones everywhere', () => {
    const out = redact({
      BusinessShortCode: '600000',
      Password: 'c2VjcmV0',
      Timestamp: '20260101000000',
      PartyA: '254712345678',
      PhoneNumber: '254712345678',
      access_token: 'abc',
      Authorization: 'Bearer x',
      nested: [{ passkey: 'p' }, '254711111111', 254722222222],
      Body: {
        stkCallback: {
          CallbackMetadata: {
            Item: [
              { Name: 'Amount', Value: 10 },
              { Name: 'PhoneNumber', Value: 254712345678 },
            ],
          },
        },
      },
    });
    const s = JSON.stringify(out);
    expect(s).not.toContain('c2VjcmV0');
    expect(s).not.toContain('712345678');
    expect(s).not.toContain('711111111');
    expect(s).not.toContain('722222222');
    expect(s).not.toContain('"abc"');
    expect(s).toContain('2547****678');
    expect(s).toContain('"BusinessShortCode":"600000"');
    expect(s).toContain('{"Name":"Amount","Value":10}');
  });

  it('removes the callback token from callback URLs', () => {
    const out = redact({ CallBackURL: 'https://gw.example/v1/daraja/callback/s3cr3t-token?x=1' });
    expect(out).toEqual({ CallBackURL: 'https://gw.example/v1/daraja/callback/[redacted]?x=1' });
  });

  it('never leaks a full Kenyan mobile number in any position', () => {
    const phone = fc
      .tuple(fc.constantFrom('7', '1'), fc.integer({ min: 0, max: 99_999_999 }))
      .map(([p, n]) => `254${p}${String(n).padStart(8, '0')}`);
    fc.assert(
      fc.property(phone, fc.string(), (p, k) => {
        const s = JSON.stringify(redact({ [k || 'x']: p, list: [p], deep: { PhoneNumber: Number(p) } }));
        expect(s).not.toContain(p);
      }),
    );
  });
});

describe('webhook signing', () => {
  it('produces t=<unix>,v1=<hex> and verifies', async () => {
    const body = '{"type":"payment.succeeded"}';
    const h = await signWebhook('s3cret', body, 1_700_000_000);
    expect(h).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    expect(await verifyWebhook('s3cret', body, h, 1_700_000_010)).toBe(true);
  });
  it('rejects tampering, wrong secret and stale timestamps', async () => {
    const body = '{"a":1}';
    const h = await signWebhook('s3cret', body, 1_700_000_000);
    expect(await verifyWebhook('s3cret', '{"a":2}', h, 1_700_000_000)).toBe(false);
    expect(await verifyWebhook('other', body, h, 1_700_000_000)).toBe(false);
    expect(await verifyWebhook('s3cret', body, h, 1_700_001_000)).toBe(false);
    expect(await verifyWebhook('s3cret', body, 'garbage', 1_700_000_000)).toBe(false);
  });
  it('matches an independent HMAC-SHA256 over "t.body"', async () => {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode('k'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('42.hello')));
    const hex = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(await signWebhook('k', 'hello', 42)).toBe(`t=42,v1=${hex}`);
  });
  it('timingSafeEqual', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('payment request validation', () => {
  const ok = { amount: 100, phone: '0712345678', reference: 'order-1' };
  it('accepts and normalises a valid request; scenario defaults to success in mock mode', () => {
    expect(validatePaymentRequest(ok, 'mock')).toEqual({
      ok: true,
      value: {
        amount: 100,
        phone: '254712345678',
        reference: 'order-1',
        description: null,
        scenario: 'success',
      },
    });
  });
  it.each([
    [{ ...ok, amount: 0 }, 'amount'],
    [{ ...ok, amount: 150_001 }, 'amount'],
    [{ ...ok, amount: 10.5 }, 'amount'],
    [{ ...ok, amount: '100' }, 'amount'],
    [{ ...ok, phone: '0812345678' }, 'phone'],
    [{ ...ok, reference: '' }, 'reference'],
    [{ ...ok, reference: 'x'.repeat(65) }, 'reference'],
    [{ ...ok, reference: 'has space' }, 'reference'],
    [{ ...ok, description: 'x'.repeat(41) }, 'description'],
    [{ ...ok, scenario: 'free_money' }, 'scenario'],
    [{ ...ok, extra: 1 }, 'extra'],
  ])('rejects %j on %s', (body, field) => {
    const v = validatePaymentRequest(body, 'mock');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.field).toBe(field);
  });
  it('accepts the boundaries 1 and 150000', () => {
    expect(validatePaymentRequest({ ...ok, amount: 1 }, 'mock').ok).toBe(true);
    expect(validatePaymentRequest({ ...ok, amount: 150_000 }, 'mock').ok).toBe(true);
  });
  it('refuses scenario outside mock mode', () => {
    const v = validatePaymentRequest({ ...ok, scenario: 'success' }, 'sandbox');
    expect(v).toMatchObject({ ok: false, field: 'scenario' });
    expect(validatePaymentRequest(ok, 'sandbox')).toMatchObject({ ok: true, value: { scenario: null } });
  });
});

describe('journal (pure)', () => {
  it('a capture is Dr mpesa_clearing / Cr merchant_payable in integer cents', () => {
    expect(capturePosting(123)).toEqual([
      { account: 'mpesa_clearing', direction: 'debit', amount_cents: 12300 },
      { account: 'merchant_payable', direction: 'credit', amount_cents: 12300 },
    ]);
  });
  it('rejects non-integer and non-positive amounts', () => {
    expect(() => kesToCents(1.5)).toThrow();
    expect(() => kesToCents(0)).toThrow();
    expect(() => kesToCents(-1)).toThrow();
  });
  it('any collection of captures balances, and totals equal the sum of amounts', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 150_000 }), { maxLength: 200 }), (amounts) => {
        const entries = amounts.flatMap(capturePosting);
        const b = balance(entries);
        expect(b.balanced).toBe(true);
        expect(b.debit_cents).toBe(amounts.reduce((a, x) => a + x * 100, 0));
        expect(Number.isSafeInteger(b.debit_cents)).toBe(true);
      }),
    );
  });
  it('a single dropped leg is detected', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 150_000 }), { minLength: 1, maxLength: 50 }),
        fc.nat(),
        (amounts, i) => {
          const entries = amounts.flatMap(capturePosting);
          entries.splice(i % entries.length, 1);
          expect(balance(entries).balanced).toBe(false);
        },
      ),
    );
  });
});
