import { scheduleDatesToGenerate } from './recurrence'

const LOOKAHEAD_DAYS = 28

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

/** A visit still to come (not deleted) as the generator reads it: scheduled, or cancelled for any reason. */
export type UpcomingVisit = {
  id: string
  recurring_schedule_id: string
  scheduled_date: string
  status: string
  cancel_reason: string | null
  notes: string | null
  is_rescheduled: boolean
}

/**
 * What the generator needs from the database. Every method throws on failure, so a failed read
 * or write can never be mistaken for "nothing there" or "all done".
 */
export interface GeneratorStore {
  skipDates(scheduleId: string): Promise<Set<string>>
  /**
   * The visits from `today` on of these schedules, in one lookup (one per 100 schedules at most): every
   * visit that is scheduled or cancelled, not deleted. The generator reads this once per load
   * instead of once per schedule.
   */
  upcomingVisits(scheduleIds: string[], today: string): Promise<UpcomingVisit[]>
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
   * way, one with an invoice, or one that is not on `dates`. `visits` is what `upcomingVisits`
   * returned for this schedule.
   */
  reviveEditCancelled(
    schedule: ScheduleToGenerate,
    dates: ReadonlySet<string>,
    today: string,
    visits: readonly UpcomingVisit[],
  ): Promise<void>
}

/**
 * The dates a schedule needs a visit on, from `today` to 4 weeks ahead: its whole pattern counted
 * from the start date (not from the generation marker), without its skip dates.
 */
export function datesTheScheduleNeeds(schedule: ScheduleToGenerate, skips: ReadonlySet<string>, today: string): string[] {
  return scheduleDatesToGenerate({ ...schedule, last_generated_date: null }, skips, today, LOOKAHEAD_DAYS)
}

/**
 * Heals a schedule edit that stopped half way: an edit-cancelled visit ('schedule_edit') on a date
 * the saved schedule needs comes back, so that date is not left empty for good. It only ever brings
 * visits back; it never cancels one. (The edit saves the schedule row before it brings visits back,
 * so no failure leaves visits on a pattern the row does not have, and nothing needs cancelling. A
 * visit moved by hand, by a rain day or by a reschedule is never touched here.)
 */
export async function reviveNeededVisits(
  store: GeneratorStore,
  schedule: ScheduleToGenerate,
  skips: ReadonlySet<string>,
  today: string,
  visits: readonly UpcomingVisit[],
): Promise<void> {
  const needed = new Set(datesTheScheduleNeeds(schedule, skips, today))
  const own = visits.filter((v) => v.recurring_schedule_id === schedule.id)
  if (needed.size > 0) await store.reviveEditCancelled(schedule, needed, today, own)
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
 * `upcoming` is the schedule's visits from `store.upcomingVisits`; a caller that runs many
 * schedules reads them for all of them at once and passes each its own, so the load makes one jobs
 * lookup. Without it, the schedule's visits are read here.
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
  upcoming?: readonly UpcomingVisit[],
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
  // holds its slot, and dates up to the marker are never generated again); or its revive worked and
  // the save did not, so visits sit on a pattern the schedule does not have.
  await reviveNeededVisits(store, schedule, skips, today, upcoming ?? (await store.upcomingVisits([schedule.id], today)))
  const dates = scheduleDatesToGenerate(schedule, skips, today, LOOKAHEAD_DAYS)
  if (dates.length === 0) return

  await store.insertJobs(dates.map((d) => jobFor(schedule, d)))
  await store.setMarker(schedule.id, dates[dates.length - 1])
}
