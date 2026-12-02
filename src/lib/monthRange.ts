import { addMonths } from './dates'

/**
 * Half-open date range for a 'YYYY-MM' month: [start, nextStart).
 * Uses the shared addMonths helper, so month-end and leap years are handled there.
 * Never filter with a day-31 upper bound: short months have no 31st.
 */
export function monthRange(month: string): { start: string; nextStart: string } {
  if (!/^\d{4}-\d{2}$/.test(month)) {
    throw new Error(`Invalid month (expected YYYY-MM): ${month}`)
  }
  const start = `${month}-01`
  return { start, nextStart: addMonths(start, 1) }
}
