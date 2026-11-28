import { hmacHex } from './crypto';

/**
 * Kenyan mobile numbers. Accepts 07XXXXXXXX, 01XXXXXXXX, +2547XXXXXXXX, +2541XXXXXXXX,
 * 2547XXXXXXXX and 2541XXXXXXXX (spaces and dashes ignored) and normalises to 2547XXXXXXXX
 * or 2541XXXXXXXX. Anything else is rejected.
 */
export function normalisePhone(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.replace(/[\s-]/g, '');
  let m = /^0([17]\d{8})$/.exec(s);
  if (m) return `254${m[1]}`;
  m = /^\+?254([17]\d{8})$/.exec(s);
  if (m) return `254${m[1]}`;
  return null;
}

/** 254712345678 -> 2547****678. Not reversible. */
export function maskPhone(normalised: string): string {
  return `${normalised.slice(0, 4)}****${normalised.slice(-3)}`;
}

/** Keyed hash, so the stored value cannot be brute-forced from the small phone-number space without the secret. */
export function hashPhone(secret: string, normalised: string): Promise<string> {
  return hmacHex(secret, `phone:${normalised}`);
}
