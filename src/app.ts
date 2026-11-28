import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { sha256Hex, timingSafeEqual } from './core/crypto';
import { MockDaraja, flushMockOutbox, nextMockDelivery } from './daraja/mock';
import { SandboxDaraja } from './daraja/sandbox';
import type { DarajaClient } from './daraja/types';
import { loadConfig, publicConfig, type Config, type Env } from './env';
import { ApiError } from './gateway/errors';
import {
  advance,
  createPayment,
  getOwned,
  handleCallback,
  refreshPayment,
  type Auth,
  type Deps,
} from './gateway/payments';
import { feed, listEvents, listPayments, reconciliation } from './gateway/reads';
import { toPublic } from './gateway/store';
import { sweep } from './gateway/sweep';

export interface AppOptions {
  /** Clock override for tests. */
  now?: () => number;
  /** In mock mode, schedule callback delivery with waitUntil timers (live demo). Tests turn this off and drive time. */
  autoDeliverMock?: boolean;
  /** Outbound fetch override for the sandbox client and webhooks (tests). */
  fetch?: typeof fetch;
}

type Vars = { deps: Deps; auth: Auth };
type AppEnv = { Bindings: Env; Variables: Vars };

const CALLBACK_ACK = { ResultCode: 0, ResultDesc: 'Accepted' };
/** Host used for in-process mock callback delivery. Never resolved on the network. */
const INTERNAL_ORIGIN = 'https://gateway.internal';

export function makeDaraja(env: Env, cfg: Config, now: () => number, f?: typeof fetch): DarajaClient {
  if (cfg.mode === 'sandbox' && cfg.daraja) {
    return new SandboxDaraja({ db: env.DB, now, ...cfg.daraja, fetch: f });
  }
  return new MockDaraja({
    db: env.DB,
    now,
    callbackDelayMs: cfg.mockCallbackDelayMs,
    timeoutMs: cfg.timeoutMs,
  });
}

export function makeDeps(env: Env, opts: AppOptions = {}): Deps {
  const cfg = loadConfig(env);
  const now = opts.now ?? (() => Date.now());
  return { db: env.DB, cfg, now, daraja: makeDaraja(env, cfg, now, opts.fetch) };
}

function errorBody(code: string, message: string, field?: string) {
  return { error: field ? { code, message, field } : { code, message } };
}

export function createApp(opts: AppOptions = {}) {
  const app = new Hono<AppEnv>();
  const autoDeliver = opts.autoDeliverMock ?? true;

  /** Delivers due mock callbacks through this same app, so they hit the real callback route. */
  const deliverMock = (env: Env, ctx: ExecutionContext | undefined) => (path: string, body: string) =>
    Promise.resolve(
      app.fetch(
        new Request(`${INTERNAL_ORIGIN}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        }),
        env,
        ctx,
      ),
    ).then(() => undefined);

  /** Mock mode only: bring a payment up to date on read, so the demo does not depend on cron cadence. */
  const tickMock = async (c: Context<AppEnv>, id: string) => {
    const deps = c.get('deps');
    if (deps.cfg.mode !== 'mock') return;
    await flushMockOutbox(deps.db, deps.now(), deliverMock(c.env, safeCtx(c)));
    const row = await getOwned(deps, c.get('auth'), id);
    await advance(deps, row);
  };

  const scheduleMockDeliveries = (c: Context<AppEnv>) => {
    const deps = c.get('deps');
    const ctx = safeCtx(c);
    if (!autoDeliver || deps.cfg.mode !== 'mock' || !ctx) return;
    ctx.waitUntil(
      (async () => {
        // Deliver anything due within the next 25 s (waitUntil's useful lifetime).
        // Later deliveries (late_success) are picked up on read or by the cron.
        const horizon = Date.now() + 25_000;
        for (;;) {
          const next = await nextMockDelivery(deps.db);
          if (next === null || next > horizon) return;
          const wait = Math.max(0, next - deps.now());
          await new Promise((r) => setTimeout(r, wait + 20));
          await flushMockOutbox(deps.db, deps.now(), deliverMock(c.env, ctx));
        }
      })().catch(() => undefined),
    );
  };

  app.use('*', async (c, next) => {
    c.set('deps', makeDeps(c.env, opts));
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-store');
  });

  // CORS for browser clients (storefront, admin). The callback route is not CORS-enabled.
  app.use('/v1/*', async (c, next) => {
    if (c.req.path.startsWith('/v1/daraja/')) return next();
    const allowed = c.get('deps').cfg.allowedOrigins;
    return cors({
      origin: (origin) => (allowed.includes(origin) ? origin : null),
      allowHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      exposeHeaders: ['Retry-After'],
      maxAge: 600,
    })(c, next);
  });

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      return c.json(errorBody(err.code, err.message, err.field), err.status);
    }
    console.error('unhandled error', err instanceof Error ? err.name : 'unknown');
    return c.json(errorBody('internal_error', 'Something went wrong.'), 500);
  });

  app.notFound((c) => c.json(errorBody('not_found', 'No such route.'), 404));

  // ---- public ----------------------------------------------------------------
  app.get('/v1/health', async (c) => {
    const deps = c.get('deps');
    const db = await deps.db
      .prepare('SELECT 1 AS ok')
      .first<{ ok: number }>()
      .then((r) => r?.ok === 1)
      .catch(() => false);
    const ok = db && deps.cfg.problems.length === 0;
    return c.json(
      { data: { ok, mode: deps.cfg.mode, db, configured: deps.cfg.problems.length === 0 } },
      ok ? 200 : 503,
    );
  });

  app.get('/v1/config', (c) => c.json({ data: publicConfig(c.get('deps').cfg) }));

  // ---- Daraja callback ---------------------------------------------------------
  app.post('/v1/daraja/callback/:token', async (c) => {
    const deps = c.get('deps');
    const token = c.req.param('token');
    // Always the same 200 answer: a wrong token, bad JSON or an unknown checkout reveals nothing.
    if (deps.cfg.callbackToken && timingSafeEqual(token, deps.cfg.callbackToken)) {
      try {
        const raw = await c.req.text();
        if (raw.length <= 16_384) await handleCallback(deps, raw);
      } catch (e) {
        console.error('callback processing failed', e instanceof Error ? e.name : 'unknown');
      }
    }
    return c.json(CALLBACK_ACK, 200);
  });

  // ---- authenticated -----------------------------------------------------------
  app.use('/v1/*', async (c, next) => {
    const deps = c.get('deps');
    if (deps.cfg.problems.length) {
      throw new ApiError(503, 'not_configured', 'This deployment is missing required settings.');
    }
    const header = c.req.header('Authorization') ?? '';
    const m = /^Bearer\s+(\S{8,200})$/.exec(header);
    if (!m?.[1]) throw new ApiError(401, 'unauthorized', 'Send Authorization: Bearer <api key>.');
    const key = m[1];
    const hash = await sha256Hex(key);
    const row = await deps.db
      .prepare('SELECT merchant_id, kind FROM api_keys WHERE key_hash = ?')
      .bind(hash)
      .first<{ merchant_id: string; kind: 'publishable' | 'secret' }>();
    if (row) {
      c.set('auth', { merchantId: row.merchant_id, kind: row.kind });
    } else if (deps.cfg.gatewaySecretKey && timingSafeEqual(key, deps.cfg.gatewaySecretKey)) {
      c.set('auth', { merchantId: 'm_demo', kind: 'secret' });
    } else {
      throw new ApiError(401, 'unauthorized', 'Unknown API key.');
    }
    await next();
  });

  app.post('/v1/payments', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new ApiError(400, 'invalid_json', 'Body must be valid JSON.', 'body');
    }
    const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
    const r = await createPayment(c.get('deps'), c.get('auth'), c.req.header('Idempotency-Key'), body, ip);
    if (r.status === 202) scheduleMockDeliveries(c);
    return c.json({ data: r.payment }, r.status);
  });

  app.get('/v1/payments', async (c) => {
    const r = await listPayments(c.get('deps'), c.get('auth'), {
      reference: c.req.query('reference'),
      limit: c.req.query('limit'),
      cursor: c.req.query('cursor'),
    });
    return c.json({ data: r });
  });

  app.get('/v1/payments/:id', async (c) => {
    const id = c.req.param('id');
    await tickMock(c, id);
    const row = await getOwned(c.get('deps'), c.get('auth'), id);
    return c.json({ data: toPublic(row) });
  });

  app.post('/v1/payments/:id/refresh', async (c) => {
    const p = await refreshPayment(c.get('deps'), c.get('auth'), c.req.param('id'));
    return c.json({ data: p });
  });

  app.get('/v1/payments/:id/events', async (c) => {
    const id = c.req.param('id');
    await tickMock(c, id);
    await getOwned(c.get('deps'), c.get('auth'), id);
    return c.json({ data: await listEvents(c.get('deps'), id) });
  });

  app.get('/v1/feed', async (c) => {
    const r = await feed(c.get('deps'), c.get('auth'), {
      since: c.req.query('since'),
      limit: c.req.query('limit'),
    });
    return c.json({ data: r });
  });

  app.get('/v1/reconciliation', async (c) => {
    const r = await reconciliation(c.get('deps'), c.get('auth'), c.req.query('date'));
    return c.json({ data: r });
  });

  return {
    app,
    /** Cron entry point: mock deliveries (mock mode), stuck-payment queries, timeouts, webhook retries. */
    async scheduled(env: Env, ctx?: ExecutionContext) {
      const deps = makeDeps(env, opts);
      if (deps.cfg.problems.length) return null;
      if (deps.cfg.mode === 'mock') await flushMockOutbox(deps.db, deps.now(), deliverMock(env, ctx), 20);
      return sweep(deps, { fetch: opts.fetch });
    },
  };
}

function safeCtx(c: Context<AppEnv>): ExecutionContext | undefined {
  try {
    return c.executionCtx as ExecutionContext;
  } catch {
    return undefined;
  }
}
