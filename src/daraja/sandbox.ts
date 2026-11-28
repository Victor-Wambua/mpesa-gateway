import { toInt } from './callback';
import { stkPushBody, stkQueryBody } from './bodies';
import type { DarajaClient, StkPushInput, StkPushResult, StkQueryResult } from './types';

/**
 * Daraja sandbox client (https://sandbox.safaricom.co.ke). Endpoint paths, field names
 * and response handling follow the commonly documented contract and have NOT been
 * verified against Safaricom's official docs or exercised against the real sandbox
 * by this project. Treat it as untested until the owner runs it.
 */
export const SANDBOX_BASE = 'https://sandbox.safaricom.co.ke';
const TOKEN_ID = 'daraja_sandbox';
/** Refresh the cached token this long before it expires. */
const TOKEN_SKEW_MS = 120_000;
const HTTP_TIMEOUT_MS = 8000;

export interface SandboxOptions {
  db: D1Database;
  now: () => number;
  consumerKey: string;
  consumerSecret: string;
  shortcode: string;
  passkey: string;
  fetch?: typeof fetch;
  base?: string;
}

export class SandboxDaraja implements DarajaClient {
  readonly mode = 'sandbox' as const;
  private readonly f: typeof fetch;
  private readonly base: string;
  constructor(private readonly o: SandboxOptions) {
    this.f = o.fetch ?? ((...a) => fetch(...a));
    this.base = o.base ?? SANDBOX_BASE;
  }

  /** OAuth token, cached in D1 until shortly before expiry. */
  async token(): Promise<string> {
    const now = this.o.now();
    const cached = await this.o.db
      .prepare('SELECT access_token, expires_at FROM daraja_tokens WHERE id = ?')
      .bind(TOKEN_ID)
      .first<{ access_token: string; expires_at: number }>();
    if (cached && cached.expires_at - TOKEN_SKEW_MS > now) return cached.access_token;
    const res = await this.f(`${this.base}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${btoa(`${this.o.consumerKey}:${this.o.consumerSecret}`)}` },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`oauth failed with HTTP ${res.status}`);
    const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    const ttl = toInt(body.expires_in) ?? 3599;
    if (typeof body.access_token !== 'string') throw new Error('oauth response had no token');
    await this.o.db
      .prepare(
        'INSERT INTO daraja_tokens (id, access_token, expires_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET access_token = excluded.access_token, expires_at = excluded.expires_at',
      )
      .bind(TOKEN_ID, body.access_token, now + ttl * 1000)
      .run();
    return body.access_token;
  }

  async stkPush(input: StkPushInput): Promise<StkPushResult> {
    const request = stkPushBody(this.o, input, this.o.now());
    let res: Response;
    try {
      const token = await this.token();
      res = await this.post('/mpesa/stkpush/v1/processrequest', request, token);
    } catch (e) {
      return { kind: 'unknown', desc: describe(e), request };
    }
    const response = await res.json().catch(() => null);
    const r = (response ?? {}) as Record<string, unknown>;
    if (
      res.ok &&
      String(r.ResponseCode) === '0' &&
      typeof r.CheckoutRequestID === 'string' &&
      typeof r.MerchantRequestID === 'string'
    ) {
      return {
        kind: 'accepted',
        merchantRequestId: r.MerchantRequestID,
        checkoutRequestId: r.CheckoutRequestID,
        request,
        response,
      };
    }
    if (res.status >= 500 || response === null) {
      // We cannot tell whether a prompt reached the phone. The gateway flags this for review.
      return { kind: 'unknown', desc: `HTTP ${res.status}`, request };
    }
    const desc = String(r.errorMessage ?? r.ResponseDescription ?? `HTTP ${res.status}`).slice(0, 200);
    return { kind: 'rejected', desc, request, response };
  }

  async stkQuery(checkoutRequestId: string): Promise<StkQueryResult> {
    const request = stkQueryBody(this.o, checkoutRequestId, this.o.now());
    let res: Response;
    try {
      const token = await this.token();
      res = await this.post('/mpesa/stkpushquery/v1/query', request, token);
    } catch (e) {
      return { kind: 'error', desc: describe(e), request };
    }
    const response = await res.json().catch(() => null);
    const r = (response ?? {}) as Record<string, unknown>;
    const code = toInt(r.ResultCode);
    if (res.ok && code !== null) {
      return {
        kind: 'final',
        resultCode: code,
        resultDesc: String(r.ResultDesc ?? '').slice(0, 200),
        request,
        response,
      };
    }
    if (r.errorCode === '500.001.1001') {
      return { kind: 'processing', desc: String(r.errorMessage ?? 'processing'), request, response };
    }
    return { kind: 'error', desc: `HTTP ${res.status}`, request, response };
  }

  private post(path: string, body: unknown, token: string): Promise<Response> {
    return this.f(`${this.base}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  }
}

function describe(e: unknown): string {
  // Never include request contents in error text.
  return e instanceof Error ? e.name : 'network error';
}
