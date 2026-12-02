// Calendar dates for Aaron's Lawn Care, always in America/Louisville time, whatever the device
// timezone is. A "date" here is a 'YYYY-MM-DD' string (what the database stores in date columns).
// Real moments (created_at, paid_at, actual_start_time...) stay full ISO UTC timestamps and do
// not go through this module.
//
// Date-only arithmetic is done on UTC-noon Date objects so a DST change can never move the day.

export const LOUISVILLE_TZ = 'America/Louisville'

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/

const ymdFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: LOUISVILLE_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: LOUISVILLE_TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
})

const pad2 = (n: number) => String(n).padStart(2, '0')

/** The Louisville calendar date ('YYYY-MM-DD') of a moment in time. */
export function louisvilleYmd(moment: Date): string {
  const parts = ymdFormatter.formatToParts(moment)
  const get = (type: string) => parts.find((p) => p.type === type)!.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** Today's date in Louisville. Pass `now` only in tests; it defaults to the real clock. */
export function todayInLouisville(now: Date = new Date()): string {
  return louisvilleYmd(now)
}

export function isValidYmd(ymd: string): boolean {
  const m = YMD_RE.exec(ymd)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const date = new Date(Date.UTC(y, mo - 1, d, 12))
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
}

// A UTC-noon Date for a 'YYYY-MM-DD' string. Throws on anything malformed.
function toNoonUtc(ymd: string): Date {
  if (!isValidYmd(ymd)) throw new Error(`Invalid date (expected YYYY-MM-DD): ${ymd}`)
  const [y, mo, d] = ymd.split('-').map(Number)
  return new Date(Date.UTC(y, mo - 1, d, 12))
}

function fromNoonUtc(date: Date): string {
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

/** Add (or subtract) whole days to a 'YYYY-MM-DD' date. DST-safe. */
export function addDays(ymd: string, days: number): string {
  if (!Number.isInteger(days)) throw new Error(`Invalid day count: ${String(days)}`)
  const date = toNoonUtc(ymd)
  date.setUTCDate(date.getUTCDate() + days)
  return fromNoonUtc(date)
}

/** Add whole calendar months, clamping to the last day of a shorter month (Jan 31 + 1 = Feb 28). */
export function addMonths(ymd: string, months: number): string {
  toNoonUtc(ymd)
  const [y, mo, d] = ymd.split('-').map(Number)
  const total = y * 12 + (mo - 1) + months
  const ny = Math.floor(total / 12)
  const nm = total - ny * 12
  const lastDay = new Date(Date.UTC(ny, nm + 1, 0, 12)).getUTCDate()
  return `${String(ny).padStart(4, '0')}-${pad2(nm + 1)}-${pad2(Math.min(d, lastDay))}`
}

/** Day of week of a 'YYYY-MM-DD' date: 0 = Sunday ... 6 = Saturday. */
export function weekdayOf(ymd: string): number {
  return toNoonUtc(ymd).getUTCDay()
}

/** The current month in Louisville as 'YYYY-MM'. */
export function currentMonthInLouisville(now: Date = new Date()): string {
  return todayInLouisville(now).slice(0, 7)
}

/** The first day ('YYYY-MM-01') of the month that is `monthsAgo` months before the current one. */
export function firstOfMonthsAgo(monthsAgo: number, now: Date = new Date()): string {
  return addMonths(`${currentMonthInLouisville(now)}-01`, -monthsAgo)
}

function tzOffsetMs(ms: number): number {
  const parts = partsFormatter.formatToParts(new Date(ms))
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return asUtc - Math.floor(ms / 1000) * 1000
}

/** The UTC instant (ISO string) at which a Louisville calendar day begins (local midnight). */
export function startOfLouisvilleDay(ymd: string): string {
  toNoonUtc(ymd)
  const [y, mo, d] = ymd.split('-').map(Number)
  const wallAsUtc = Date.UTC(y, mo - 1, d, 0, 0, 0)
  const first = wallAsUtc - tzOffsetMs(wallAsUtc)
  return new Date(wallAsUtc - tzOffsetMs(first)).toISOString()
}

/**
 * Display a date-only value. Never parses it as a moment in time, so it can not slip a day in
 * any timezone. Defaults to numeric M/D/YYYY, like toLocaleDateString().
 */
export function formatDate(
  ymd: string | null | undefined,
  options?: Intl.DateTimeFormatOptions,
  locale = 'en-US',
): string {
  if (!ymd) return '—'
  const datePart = ymd.slice(0, 10)
  // Display must never crash a page: a malformed value is shown as it came.
  if (!isValidYmd(datePart)) return String(ymd)
  const date = toNoonUtc(datePart)
  return date.toLocaleDateString(locale, { ...(options ?? {}), timeZone: 'UTC' })
}

/** 'YYYY-MM' -> e.g. "Jun 2026" (or any month options). */
export function formatMonth(
  month: string,
  options: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'short' },
): string {
  if (!isValidYmd(`${month}-01`)) return String(month)
  return formatDate(`${month}-01`, options)
}
