/**
 * Africa/Nairobi is UTC+03:00 all year (East Africa Time, no daylight saving).
 * We use Intl with the IANA zone for the Daraja timestamp, and the fixed offset
 * for day boundaries, and test that the two agree.
 */
export const NAIROBI_OFFSET_MS = 3 * 60 * 60 * 1000;

const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Nairobi',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** YYYYMMDDHHmmss in Africa/Nairobi time, as used for the STK password. */
export function nairobiTimestamp(ms: number): string {
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`;
}

/** YYYY-MM-DD of the Nairobi calendar day containing ms. */
export function nairobiDate(ms: number): string {
  return new Date(ms + NAIROBI_OFFSET_MS).toISOString().slice(0, 10);
}

/** [start, end) in UTC ms for a Nairobi calendar day, or null for an invalid date. */
export function nairobiDayBounds(date: string): { start: number; end: number } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const utcMidnight = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(utcMidnight) || new Date(utcMidnight).toISOString().slice(0, 10) !== date) return null;
  const start = utcMidnight - NAIROBI_OFFSET_MS;
  return { start, end: start + 24 * 60 * 60 * 1000 };
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}
