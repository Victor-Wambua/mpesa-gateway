import { normalisePhone } from './core/phone';
import { SCENARIOS } from './core/validate';

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  // vars
  DARAJA_MODE?: string;
  ALLOWED_ORIGINS?: string;
  PAYMENT_TIMEOUT_SECONDS?: string;
  STUCK_QUERY_AFTER_SECONDS?: string;
  MOCK_CALLBACK_DELAY_MS?: string;
  PUBLISHABLE_MAX_AMOUNT?: string;
  RATE_LIMIT_IP_PER_MINUTE?: string;
  RATE_LIMIT_PHONE_PER_10_MINUTES?: string;
  DEMO_PUBLISHABLE_KEY?: string;
  PUBLIC_BASE_URL?: string;
  // secrets
  CALLBACK_TOKEN?: string;
  PHONE_HASH_SECRET?: string;
  GATEWAY_SECRET_KEY?: string;
  WEBHOOK_SIGNING_SECRET?: string;
  /** Sandbox only, optional: comma-separated phone numbers that may be sent a prompt. Unset means no restriction. */
  APPROVED_PHONES?: string;
  DARAJA_CONSUMER_KEY?: string;
  DARAJA_CONSUMER_SECRET?: string;
  DARAJA_SHORTCODE?: string;
  DARAJA_PASSKEY?: string;
}

export interface Config {
  mode: 'mock' | 'sandbox';
  allowedOrigins: string[];
  timeoutMs: number;
  stuckQueryAfterMs: number;
  mockCallbackDelayMs: number;
  publishableMaxAmount: number;
  ipPerMinute: number;
  phonePer10Min: number;
  refreshMinIntervalMs: number;
  demoPublishableKey: string | null;
  publicBaseUrl: string | null;
  callbackToken: string;
  phoneHashSecret: string;
  gatewaySecretKey: string | null;
  webhookSigningSecret: string | null;
  daraja: { consumerKey: string; consumerSecret: string; shortcode: string; passkey: string } | null;
  /**
   * Sandbox mode only, opt-in. The Safaricom sandbox can send a real prompt to a real phone. When the owner sets
   * APPROVED_PHONES, a prompt is only sent to those numbers (normalised); a list with no valid number refuses
   * everyone rather than silently allowing everyone. Null means no restriction: always null in mock mode, where
   * nothing leaves this server.
   */
  approvedPhones: Set<string> | null;
  /** Names of required settings that are missing. Empty when the deployment is usable. */
  problems: string[];
}

function int(v: string | undefined, fallback: number, min: number, max: number): number {
  const n = v === undefined || v === '' ? fallback : Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function loadConfig(env: Env): Config {
  const mode = env.DARAJA_MODE === 'sandbox' ? 'sandbox' : 'mock';
  const problems: string[] = [];
  const need = (name: keyof Env): string => {
    const v = env[name];
    if (typeof v !== 'string' || v.length === 0) {
      problems.push(name);
      return '';
    }
    return v;
  };
  const callbackToken = need('CALLBACK_TOKEN');
  const phoneHashSecret = need('PHONE_HASH_SECRET');
  if (callbackToken && callbackToken.length < 24) problems.push('CALLBACK_TOKEN (min 24 chars)');
  let daraja: Config['daraja'] = null;
  let publicBaseUrl = env.PUBLIC_BASE_URL?.replace(/\/+$/, '') || null;
  if (mode === 'sandbox') {
    daraja = {
      consumerKey: need('DARAJA_CONSUMER_KEY'),
      consumerSecret: need('DARAJA_CONSUMER_SECRET'),
      shortcode: need('DARAJA_SHORTCODE'),
      passkey: need('DARAJA_PASSKEY'),
    };
    publicBaseUrl = need('PUBLIC_BASE_URL').replace(/\/+$/, '') || null;
  }
  const approvedRaw = (env.APPROVED_PHONES ?? '').trim();
  const approvedPhones =
    mode === 'sandbox' && approvedRaw !== ''
      ? new Set(
          approvedRaw
            .split(',')
            .map((s) => normalisePhone(s.trim()))
            .filter((s): s is string => s !== null),
        )
      : null;
  return {
    mode,
    allowedOrigins: (env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    timeoutMs: int(env.PAYMENT_TIMEOUT_SECONDS, 90, 30, 3600) * 1000,
    stuckQueryAfterMs: int(env.STUCK_QUERY_AFTER_SECONDS, 60, 10, 3600) * 1000,
    mockCallbackDelayMs: int(env.MOCK_CALLBACK_DELAY_MS, 3000, 0, 60_000),
    publishableMaxAmount: int(env.PUBLISHABLE_MAX_AMOUNT, 1000, 1, 150_000),
    ipPerMinute: int(env.RATE_LIMIT_IP_PER_MINUTE, 20, 1, 10_000),
    phonePer10Min: int(env.RATE_LIMIT_PHONE_PER_10_MINUTES, 5, 1, 10_000),
    refreshMinIntervalMs: 5000,
    demoPublishableKey: env.DEMO_PUBLISHABLE_KEY || null,
    publicBaseUrl,
    callbackToken,
    phoneHashSecret,
    gatewaySecretKey: env.GATEWAY_SECRET_KEY || null,
    webhookSigningSecret: env.WEBHOOK_SIGNING_SECRET || null,
    daraja,
    approvedPhones,
    problems,
  };
}

/** The public view of configuration: never contains secrets. */
export function publicConfig(cfg: Config) {
  return {
    mode: cfg.mode,
    currency: 'KES',
    limits: {
      amount_min: 1,
      amount_max: 150_000,
      publishable_key_max_amount: cfg.publishableMaxAmount,
      payments_per_ip_per_minute: cfg.ipPerMinute,
      payments_per_phone_per_10_minutes: cfg.phonePer10Min,
      refresh_min_interval_seconds: cfg.refreshMinIntervalMs / 1000,
    },
    timeouts: {
      payment_timeout_seconds: cfg.timeoutMs / 1000,
      stuck_query_after_seconds: cfg.stuckQueryAfterMs / 1000,
      mock_callback_delay_ms: cfg.mode === 'mock' ? cfg.mockCallbackDelayMs : null,
    },
    scenarios: cfg.mode === 'mock' ? [...SCENARIOS] : [],
    demo_publishable_key: cfg.demoPublishableKey,
    configured: cfg.problems.length === 0,
    // Mock mode sends nothing anywhere. Sandbox mode talks to Safaricom's sandbox, which has been seen to send a real
    // prompt to a real phone; whether a sandbox success can debit a real wallet has not been tested, so: unknown.
    moves_real_money: cfg.mode === 'mock' ? false : null,
    phone_policy:
      cfg.mode === 'mock'
        ? 'any_number_simulated'
        : cfg.approvedPhones
          ? 'approved_numbers_only'
          : 'any_number',
  };
}
