// Server twin of the app's src/lib/dates.ts: calendar dates in America/Louisville, whatever the
// server's own timezone is (Railway runs UTC, so a plain toISOString() is "tomorrow" after 7-8 pm
// in Louisville). A date is a 'YYYY-MM-DD' string, and day arithmetic uses UTC-noon Dates so DST
// can never shift the day. Real timestamps (paid_at, created_at) stay ISO UTC and do not use this.

export const LOUISVILLE_TZ = 'America/Louisville';

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const ymdFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: LOUISVILLE_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The Louisville calendar date ('YYYY-MM-DD') of a moment in time. */
export function louisvilleYmd(moment: Date): string {
  const parts = ymdFormatter.formatToParts(moment);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Today's date in Louisville. Pass `now` only in tests. */
export function todayInLouisville(now: Date = new Date()): string {
  return louisvilleYmd(now);
}

/** Add (or subtract) whole days to a 'YYYY-MM-DD' date. DST-safe. */
export function addDays(ymd: string, days: number): string {
  if (!Number.isInteger(days)) throw new Error(`Invalid day count: ${String(days)}`);
  const m = YMD_RE.exec(ymd);
  if (!m) throw new Error(`Invalid date (expected YYYY-MM-DD): ${ymd}`);
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days, 12));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}
