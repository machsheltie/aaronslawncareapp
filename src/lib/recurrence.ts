import { addDays, addMonths } from './dates'

export type RecurrenceFrequency = 'weekly' | 'biweekly' | 'monthly' | string

/** The k-th occurrence of a schedule, counted from its start date. Pure date-only math (DST-safe). */
export function nthOccurrence(startDate: string, frequency: RecurrenceFrequency, k: number): string {
  switch (frequency) {
    case 'weekly':
      return addDays(startDate, 7 * k)
    case 'biweekly':
      return addDays(startDate, 14 * k)
    case 'monthly':
      // Counted from the start date, so Jan 31 gives Feb 28, then Mar 31 (no drift to the 28th).
      return addMonths(startDate, k)
    default:
      return startDate
  }
}

/**
 * Dates a recurring schedule should get new jobs on, in order, up to `lookaheadDays` after
 * `today`. All values are 'YYYY-MM-DD'.
 *
 * Only dates AFTER `last_generated_date` are returned (from the start date when the schedule has
 * never generated). A job that was later moved (Rain Day, reschedule) or cancelled is therefore
 * not re-created on its old date. Dates before `today`, skip dates and dates past the end date
 * are left out.
 */
export function scheduleDatesToGenerate(
  schedule: {
    start_date: string
    frequency: RecurrenceFrequency
    end_date?: string | null
    last_generated_date?: string | null
  },
  skipDates: ReadonlySet<string>,
  today: string,
  lookaheadDays = 28,
): string[] {
  if (schedule.frequency !== 'weekly' && schedule.frequency !== 'biweekly' && schedule.frequency !== 'monthly') {
    return []
  }
  const horizon = addDays(today, lookaheadDays)
  const dates: string[] = []
  for (let k = 0; ; k++) {
    const date = nthOccurrence(schedule.start_date, schedule.frequency, k)
    if (date > horizon) break
    if (schedule.end_date && date > schedule.end_date) break
    if (date < today) continue
    if (schedule.last_generated_date && date <= schedule.last_generated_date) continue
    if (!skipDates.has(date)) dates.push(date)
  }
  return dates
}
