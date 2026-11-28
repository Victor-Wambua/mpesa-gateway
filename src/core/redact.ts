import { maskPhone } from './phone';

const SECRET_KEY = /pass(word|key)|token|secret|authorization|credential/i;
const PHONE_KEY = /^(PhoneNumber|PartyA|MSISDN|phone)$/i;
const PHONE_VALUE = /^254[17]\d{8}$/;
/** The callback URL carries the per-deployment CALLBACK_TOKEN as its last path segment. */
const CALLBACK_PATH = /(\/v1\/daraja\/callback\/)[^/?#]+/g;

function maskAny(v: unknown): unknown {
  const s = typeof v === 'number' ? String(v) : v;
  return typeof s === 'string' && PHONE_VALUE.test(s) ? maskPhone(s) : '[masked]';
}

/**
 * Deep-copies a Daraja request/response/callback body for storage and display:
 * passwords, passkeys, tokens and secrets are removed; phone numbers are masked
 * wherever they appear (by key, as a CallbackMetadata item, or as a bare value);
 * the callback token is removed from any callback URL.
 */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    // CallbackMetadata item: { Name: "PhoneNumber", Value: 2547... }
    if (typeof obj.Name === 'string' && PHONE_KEY.test(obj.Name) && 'Value' in obj) {
      return { ...obj, Value: maskAny(obj.Value) };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEY.test(k)) out[k] = '[redacted]';
      else if (PHONE_KEY.test(k)) out[k] = maskAny(v);
      else out[k] = redact(v);
    }
    return out;
  }
  if (typeof value === 'string' && PHONE_VALUE.test(value)) return maskPhone(value);
  if (typeof value === 'string' && value.includes('/v1/daraja/callback/')) {
    return value.replace(CALLBACK_PATH, '$1[redacted]');
  }
  if (typeof value === 'number' && PHONE_VALUE.test(String(value))) return maskPhone(String(value));
  return value;
}
