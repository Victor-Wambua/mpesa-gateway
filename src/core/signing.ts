import { hmacHex, timingSafeEqual } from './crypto';

/** X-Gateway-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${body}`)> */
export async function signWebhook(secret: string, body: string, unixSeconds: number): Promise<string> {
  const v1 = await hmacHex(secret, `${unixSeconds}.${body}`);
  return `t=${unixSeconds},v1=${v1}`;
}

/** Receiver-side check, exported for clients and tests. Rejects signatures older than toleranceSeconds. */
export async function verifyWebhook(
  secret: string,
  body: string,
  header: string,
  nowUnixSeconds: number,
  toleranceSeconds = 300,
): Promise<boolean> {
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || typeof parts.v1 !== 'string') return false;
  if (Math.abs(nowUnixSeconds - t) > toleranceSeconds) return false;
  const expected = await hmacHex(secret, `${t}.${body}`);
  return timingSafeEqual(expected, parts.v1);
}
