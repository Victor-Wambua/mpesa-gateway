import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { createApp, type AppOptions } from '../src/app';
import type { Env } from '../src/env';

export const PK = 'pk_sandbox_duka_demo_4f9c2a7e';
export const SK = 'sk_test_gateway_secret_key';
export const CALLBACK_TOKEN = 'test-callback-token-0123456789abcdef';

let seq = 0;
// Every harness in a test file gets its own Nairobi day, so per-day reconciliation in one
// test never counts another test's payments. Random base per file, then sequential.
const DAY_BASE = Math.floor(Math.random() * 10_000) * 100;
let dayCounter = 0;
function nextDay(): number {
  return DAY_BASE + dayCounter++;
}
/** A unique, valid Kenyan number per call, so per-phone rate limits never collide across tests. */
export function uniquePhone(): string {
  seq++;
  const n = (Math.floor(Math.random() * 9_000_000) + seq) % 10_000_000;
  return `07${String(n).padStart(8, '0').slice(0, 8)}`;
}
export function uniqueRef(prefix = 'order'): string {
  seq++;
  return `${prefix}-${Date.now().toString(36)}-${seq}-${Math.floor(Math.random() * 1e6)}`;
}

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export interface Harness {
  env: Env;
  now(): number;
  advance(ms: number): void;
  request<T = any>(
    method: string,
    path: string,
    o?: {
      body?: unknown;
      key?: string | null;
      idem?: string;
      ip?: string;
      headers?: Record<string, string>;
      raw?: string;
    },
  ): Promise<Res<T>>;
  /** Advance the clock and run the cron job once. */
  tick(ms: number): Promise<void>;
  cron(): Promise<void>;
  pay(o?: {
    scenario?: string;
    amount?: number;
    phone?: string;
    reference?: string;
    key?: string;
    idem?: string;
  }): Promise<Res>;
  events(id: string): Promise<{ kind: string; summary: string; detail: any; to_state?: string }[]>;
  get(id: string): Promise<any>;
  ip: string;
}

/**
 * A gateway with a fake clock and mock callbacks delivered only when the test advances
 * time and runs the cron. Each harness starts on its own random day, so per-day
 * reconciliation is not polluted by other tests.
 */
export function harness(opts: { start?: number; env?: Partial<Env>; fetch?: typeof fetch } = {}): Harness {
  let t = opts.start ?? Date.UTC(2027, 0, 1, 6) + nextDay() * 86_400_000;
  const e = { ...(env as unknown as Env), ...(opts.env ?? {}) } as Env;
  const appOpts: AppOptions = { now: () => t, autoDeliverMock: false, fetch: opts.fetch };
  const { app, scheduled } = createApp(appOpts);
  const ip = `10.${seq % 250}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  seq++;

  const h: Harness = {
    env: e,
    ip,
    now: () => t,
    advance(ms) {
      t += ms;
    },
    async request(method, path, o = {}) {
      const headers: Record<string, string> = { 'CF-Connecting-IP': o.ip ?? ip, ...(o.headers ?? {}) };
      const key = o.key === undefined ? PK : o.key;
      if (key) headers.Authorization = `Bearer ${key}`;
      if (o.idem) headers['Idempotency-Key'] = o.idem;
      let body: string | undefined;
      if (o.raw !== undefined) body = o.raw;
      else if (o.body !== undefined) {
        body = JSON.stringify(o.body);
        headers['Content-Type'] = 'application/json';
      }
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`https://gw.test${path}`, { method, headers, body }), e, ctx);
      await waitOnExecutionContext(ctx);
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: res.status, body: parsed as any, headers: res.headers };
    },
    async cron() {
      const ctx = createExecutionContext();
      await scheduled(e, ctx);
      await waitOnExecutionContext(ctx);
    },
    async tick(ms) {
      t += ms;
      await h.cron();
    },
    async pay(o = {}) {
      const body: Record<string, unknown> = {
        amount: o.amount ?? 100,
        phone: o.phone ?? uniquePhone(),
        reference: o.reference ?? uniqueRef(),
      };
      if (o.scenario !== undefined) body.scenario = o.scenario;
      return h.request('POST', '/v1/payments', {
        body,
        key: o.key,
        idem: o.idem ?? crypto.randomUUID(),
      });
    },
    async events(id) {
      const r = await h.request('GET', `/v1/payments/${id}/events`);
      return r.body.data;
    },
    async get(id) {
      const r = await h.request('GET', `/v1/payments/${id}`);
      return r.body.data;
    },
  };
  return h;
}

export async function journalFor(e: Env, paymentId: string) {
  const r = await e.DB.prepare(
    'SELECT account, direction, amount_cents FROM journal_entries WHERE payment_id = ? ORDER BY id',
  )
    .bind(paymentId)
    .all<{ account: string; direction: string; amount_cents: number }>();
  return r.results;
}
