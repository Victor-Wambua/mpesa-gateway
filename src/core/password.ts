import { nairobiTimestamp } from './time';

/**
 * STK Push password: base64(shortcode + passkey + timestamp), timestamp YYYYMMDDHHmmss
 * in Africa/Nairobi time. This is the widely documented construction; it has NOT been
 * verified against Safaricom's official Daraja documentation by this project.
 */
export function stkPassword(shortcode: string, passkey: string, timestamp: string): string {
  return btoa(`${shortcode}${passkey}${timestamp}`);
}

export function stkCredentials(
  shortcode: string,
  passkey: string,
  nowMs: number,
): { Password: string; Timestamp: string } {
  const Timestamp = nairobiTimestamp(nowMs);
  return { Password: stkPassword(shortcode, passkey, Timestamp), Timestamp };
}
