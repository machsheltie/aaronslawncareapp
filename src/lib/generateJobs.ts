import { scheduleDatesToGenerate } from './recurrence'

/** A job row as the generator inserts it. */
export type GeneratedJob = {
  customer_id: string
  service_type: string
  scheduled_date: string
  scheduled_time_start: string | null
  estimated_price: number | null
  notes: string | null
  customer_instructions: string | null
  recurring_schedule_id: string
}

export type ScheduleToGenerate = {
  id: string
  customer_id: string
  service_type: string
  frequency: string
  start_date: string
  end_date: string | null
  preferred_time: string | null
  estimated_price: number | null
  notes: string | null
  customer_instructions: string | null
  last_generated_date: string | null
}

/**
 * What the generator needs from the database. Every method throws on failure, so a failed read
 * or write can never be mistaken for "nothing there" or "all done".
 */
export interface GeneratorStore {
  skipDates(scheduleId: string): Promise<Set<string>>
  /** True when ANY job (cancelled, moved or deleted too) exists for the schedule. */
  hasAnyJob(scheduleId: string): Promise<boolean>
  /**
   * Insert all rows in one statement, skipping rows that already exist for the same
   * (recurring_schedule_id, scheduled_date). Atomic: it either lands or throws.
   */
  insertJobs(rows: GeneratedJob[]): Promise<void>
  setMarker(scheduleId: string, date: string): Promise<void>
  /**
   * Brings back, as scheduled and carrying the schedule's values, the visits of this schedule that
   * a schedule edit cancelled ('schedule_edit') and that are on one of `dates` (from `today` on).
   * A visit that already has a note of its own keeps it. Never touches a visit cancelled any other
   * way, one with an invoice, or one that is not on `dates`.
   */
  reviveEditCancelled(schedule: ScheduleToGenerate, dates: ReadonlySet<string>, today: string): Promise<void>
}

/**
 * The dates a schedule needs a visit on, from `today` to 4 weeks ahead: its whole pattern counted
 * from the start date (not from the generation marker), without its skip dates.
 */
export function datesTheScheduleNeeds(schedule: ScheduleToGenerate, skips: ReadonlySet<string>, today: string): string[] {
  return scheduleDatesToGenerate({ ...schedule, last_generated_date: null }, skips, today, 28)
}

function jobFor(schedule: ScheduleToGenerate, scheduledDate: string): GeneratedJob {
  return {
    customer_id: schedule.customer_id,
    service_type: schedule.service_type,
    scheduled_date: scheduledDate,
    scheduled_time_start: schedule.preferred_time,
    estimated_price: schedule.estimated_price,
    notes: schedule.notes,
    customer_instructions: schedule.customer_instructions,
    recurring_schedule_id: schedule.id,
  }
}

/**
 * Creates the upcoming jobs for one recurring schedule (4 weeks ahead of `today`).
 *
 * Safe to run any number of times, from any device, at the same time:
 *  - inserts ignore a visit that already exists (database unique index), so races and retries
 *    cannot make duplicates, and nothing is checked-then-inserted;
 *  - `last_generated_date` only moves forward AFTER the insert succeeded, so a failed insert is
 *    retried in full on the next run;
 *  - dates at or before that marker are never generated again, so a visit that was cancelled or
 *    moved stays that way, except one a schedule edit cancelled on a date the schedule still needs
 *    (an edit that failed part-way): that one is brought back.
 * Throws on any database failure.
 */
export async function generateJobsForSchedule(
  store: GeneratorStore,
  schedule: ScheduleToGenerate,
  today: string,
): Promise<void> {
  if (schedule.frequency === 'one_time') {
    // A one-time schedule has exactly one job, created once. Schedules from before the marker
    // existed may already have a job (maybe moved or cancelled), so look at any job, not the date.
    if (schedule.last_generated_date) return
    if (await store.hasAnyJob(schedule.id)) return
    await store.insertJobs([jobFor(schedule, schedule.start_date)])
    await store.setMarker(schedule.id, schedule.start_date)
    return
  }

  const skips = await store.skipDates(schedule.id)
  // First heal a schedule edit that stopped half way: its stale visits were cancelled but the
  // schedule kept the old pattern, so those dates would otherwise stay empty (a cancelled visit
  // holds its slot, and dates up to the marker are never generated again).
  const needed = datesTheScheduleNeeds(schedule, skips, today)
  if (needed.length > 0) await store.reviveEditCancelled(schedule, new Set(needed), today)
  const dates = scheduleDatesToGenerate(schedule, skips, today, 28)
  if (dates.length === 0) return

  await store.insertJobs(dates.map((d) => jobFor(schedule, d)))
  await store.setMarker(schedule.id, dates[dates.length - 1])
}
