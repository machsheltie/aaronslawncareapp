import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import type { MutationNetworkOptions } from '@/lib/queryClient'
import { todayInLouisville } from '@/lib/dates'
import {
  generateJobsForSchedule as generate,
  datesTheScheduleNeeds,
  reviveNeededVisits,
  type GeneratorStore,
  type UpcomingVisit,
} from '@/lib/generateJobs'
import type { Database } from '@/types/supabase'

type RecurringSchedule = Database['public']['Tables']['recurring_schedules']['Row']
type RecurringInsert = Database['public']['Tables']['recurring_schedules']['Insert']

export type RecurringWithCustomer = RecurringSchedule & {
  customers: { name: string; property_address: string } | null
}

const ID_BATCH = 100 // the most ids /api/query takes in one update

export const FREQUENCY_OPTIONS = [
  { value: 'one_time', label: 'One Time' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'biweekly', label: 'Every 2 Weeks' },
  { value: 'monthly', label: 'Monthly' },
] as const

export function useRecurringSchedules() {
  return useQuery({
    queryKey: ['recurring_schedules'],
    queryFn: async () => {
      const { data, error } = await api
        .from('recurring_schedules')
        .select('*, customers(name, property_address)')
        .order('created_at', { ascending: false })
      if (error) throw error
      return data as RecurringWithCustomer[]
    },
  })
}

export type CustomerScheduleSummary = Pick<RecurringSchedule, 'id' | 'service_type' | 'frequency' | 'is_active' | 'paused_at'>

/** One schedule with its customer, for the edit form. */
export function useRecurringSchedule(id: string | undefined) {
  return useQuery({
    queryKey: ['recurring_schedules', 'detail', id],
    enabled: !!id,
    queryFn: async () => {
      const { data, error } = await api
        .from('recurring_schedules')
        .select('*, customers(name, property_address)')
        .eq('id', id!)
        .single()
      if (error) throw error
      return data as RecurringWithCustomer
    },
  })
}

/** One customer's recurring schedules (paused ones too, so they can be resumed from the Schedules page). */
export function useCustomerSchedules(customerId: string | undefined) {
  return useQuery({
    queryKey: ['recurring_schedules', 'customer', customerId],
    enabled: !!customerId,
    queryFn: async () => {
      const { data, error } = await api
        .from('recurring_schedules')
        .select('id, service_type, frequency, is_active, paused_at')
        .eq('customer_id', customerId!)
        .order('created_at', { ascending: false })
      if (error) throw error
      return (data ?? []) as CustomerScheduleSummary[]
    },
  })
}

export function useCreateRecurringSchedule() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (schedule: RecurringInsert) => {
      const { data, error } = await api
        .from('recurring_schedules')
        .insert(schedule)
        .select()
        .single()
      if (error) throw error

      // Generate jobs immediately for this schedule
      await generateOrDefer(data as RecurringSchedule)

      return data as RecurringSchedule
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

export function usePauseSchedule() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, pause, reason }: { id: string; pause: boolean; reason?: string }) =>
      pause ? pauseSchedule(id, reason) : resumeSchedule(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

/** Pauses a schedule: cancels its visits still to come, then marks it paused. Throws on failure. */
export async function pauseSchedule(id: string, reason?: string) {
  // Cancel the visits first. If that fails, the schedule is left running (and the error is
  // shown) rather than "paused" with its visits still on My Day. Cancelled, not deleted, and
  // marked 'paused' so resuming can put back exactly these.
  await cancelFutureVisits(id, 'paused')
  const { error } = await api
    .from('recurring_schedules')
    .update({ paused_at: new Date().toISOString(), pause_reason: reason || null, is_active: false })
    .eq('id', id)
  if (error) throw error
}

/**
 * Resumes a paused schedule: marks it active, puts back the visits still to come that its pause
 * cancelled, then generates any visits after those. Throws if it cannot be resumed or the visits
 * cannot be put back (both are safe to retry).
 */
export async function resumeSchedule(id: string) {
  const { error } = await api
    .from('recurring_schedules')
    .update({ paused_at: null, pause_reason: null, is_active: true })
    .eq('id', id)
  if (error) throw error

  // The generator only creates dates after last_generated_date, and a cancelled visit still holds
  // its (schedule, date) slot, so without this the weeks up to that date would have no visits.
  await restorePausedVisits(id)

  const { data: schedule } = await api
    .from('recurring_schedules')
    .select('*')
    .eq('id', id)
    .single()
  if (schedule) await generateOrDefer(schedule as RecurringSchedule)
}

/** What a schedule edit can change. */
export type ScheduleChanges = Partial<
  Pick<
    RecurringSchedule,
    'service_type' | 'frequency' | 'start_date' | 'end_date' | 'preferred_time' | 'estimated_price' | 'notes' | 'customer_instructions'
  >
>

export function useUpdateRecurringSchedule() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, changes }: { id: string; changes: ScheduleChanges }) => updateRecurringSchedule(id, changes),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
    // The schedule saved but its visits could not be refreshed: the lists still have to show the save.
    onError: (error) => {
      if (error instanceof ScheduleSavedError) {
        queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
        queryClient.invalidateQueries({ queryKey: ['jobs'] })
      }
    },
  })
}

// The schedule columns that its visits carry a copy of, and the visit column each one goes to.
const VISIT_COLUMN: Partial<Record<keyof ScheduleChanges, string>> = {
  service_type: 'service_type',
  preferred_time: 'scheduled_time_start',
  estimated_price: 'estimated_price',
  notes: 'notes',
  customer_instructions: 'customer_instructions',
}

// A schedule value as it is compared and saved: blanks are null, a time is HH:MM (the database
// returns HH:MM:SS), a price is a number.
function normalised(field: keyof ScheduleChanges, value: unknown): string | number | null {
  if (value === null || value === undefined || value === '') return null
  if (field === 'preferred_time') return String(value).slice(0, 5)
  if (field === 'estimated_price') return Number(value)
  return String(value)
}

/** The schedule row was saved, but bringing its visits back failed; a retry or the next My Day visit finishes it. */
export class ScheduleSavedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'unknown error')
    this.name = 'ScheduleSavedError'
  }
}

/**
 * Saves a change to a recurring schedule and brings its visits still to come in line. Throws on
 * failure.
 *
 *  - Price, time, service, notes and instructions: updates the visits still 'scheduled' from
 *    today (Louisville), sending only the fields that changed.
 *  - Frequency or start date: cancels the visits that are not on the new pattern (cancel_reason
 *    'schedule_edit') and generates the pattern again from the start date. A visit already on a
 *    date the new pattern needs is kept, not cancelled and re-created: a cancelled visit would
 *    still hold its (schedule, date) slot and the generator would skip that date.
 *  - End date: cancels the visits after it ('schedule_edit'); a later end date lets generation
 *    carry on.
 *  - Every save of an active schedule (any field, even none changed) brings back, as scheduled
 *    and with the new values, the visits an earlier edit cancelled ('schedule_edit') on a date the
 *    schedule now needs. Otherwise a correction (biweekly and back to weekly, or an end date cut
 *    and then lifted), or an edit that failed after cancelling its stale visits, would leave
 *    those dates without a visit for good. The My Day generator does the same. A revived visit
 *    keeps a note of its own; one that only had the schedule's old note gets the new one (a notes
 *    edit also reaches the edit-cancelled visits that still carry the old schedule note).
 *  - Never touched: a visit in progress, completed, cancelled for any other reason (by hand, a
 *    skip, a pause) or deleted, one before today, one on a skip date, or one that already has an
 *    invoice.
 *
 * The visits change first (scheduled ones, then the notes of the earlier-cancelled ones), then the
 * schedule row, then the visits that come back. What happens when a step fails:
 *  - A step before the row's save fails (looking up or updating the scheduled visits, cancelling
 *    the stale ones, or moving the earlier-cancelled visits' note): the row is not saved and the
 *    save rejects with that error, but nothing already written to the visits is undone. The visits
 *    keep the new price, time, service, note and instructions, and any stale ones stay cancelled,
 *    while the row keeps the old values. This is a known gap (alc-yon).
 *  - The row's save fails: the earlier-cancelled visits that took the new note get the old one
 *    back, the visits this edit cancelled are put back, and the scheduled visits (or a paused
 *    schedule's paused ones) that took a new price, time, service, note or customer instructions
 *    get the schedule's old value for it, so they match the row again. (A value written on a single
 *    visit by hand and overwritten by the edit is not recovered: the edit overwrote it either way.)
 *    These undo steps are best effort; the save rejects with the save's own error.
 *  - Bringing the visits back after the save fails: the row stays saved with the new values and the
 *    save rejects with a ScheduleSavedError. The visits that were not brought back stay cancelled.
 */
export async function updateRecurringSchedule(id: string, changes: ScheduleChanges): Promise<RecurringSchedule> {
  const { data, error } = await api.from('recurring_schedules').select('*').eq('id', id).single()
  if (error) throw error
  if (!data) throw new Error('That schedule no longer exists.')
  const current = data as RecurringSchedule

  const saved: Record<string, string | number | null> = {}
  for (const field of Object.keys(changes) as (keyof ScheduleChanges)[]) {
    if (changes[field] === undefined) continue // not given (a locked form field): leave it as it is
    const next = normalised(field, changes[field])
    if (next !== normalised(field, current[field])) saved[field] = next
  }
  const changed = Object.keys(saved) as (keyof ScheduleChanges)[]
  const today = todayInLouisville()
  if (changed.length === 0) {
    await reviveFor(current, today) // saving with nothing changed still heals an edit that stopped half way
    return current
  }

  const isPaused = !!current.paused_at
  const isOneTime = current.frequency === 'one_time'
  const patternMoves = changed.some((f) => f === 'frequency' || f === 'start_date')
  if (patternMoves && (isOneTime || saved.frequency === 'one_time')) {
    throw new Error("A one-time visit's date, and whether it repeats, are changed on the job itself, not on its schedule.")
  }
  const endMoves = !isOneTime && changed.includes('end_date')
  if ((patternMoves || endMoves) && isPaused) {
    throw new Error('Resume this schedule before changing how often it repeats or when it starts and ends.')
  }

  const merged = { ...current, ...saved, ...(patternMoves ? { last_generated_date: null } : {}) } as RecurringSchedule
  const visitValues: Record<string, string | number | null> = {}
  for (const f of changed) {
    const column = VISIT_COLUMN[f]
    if (column) visitValues[column] = saved[f]
  }
  const updatesVisits = Object.keys(visitValues).length > 0
  let cancelledByThisEdit: string[] = [] // the visits this edit cancels, put back if the schedule save fails
  // The visit values this edit changes, with the schedule's old value for each, set back if the save fails.
  const undoValues: { target: VisitTarget; ids: string[]; values: Record<string, unknown> }[] = []

  if (updatesVisits || patternMoves || endMoves) {
    // A paused schedule's visits are the ones its pause cancelled: resuming brings them back, so
    // they must carry the new values by then.
    const target: VisitTarget = isPaused ? { status: 'cancelled', cancel_reason: 'paused' } : { status: 'scheduled' }
    const skips = await generatorStore.skipDates(id)
    const visits = await futureVisits(id, today, target)
    const invoiced = await invoicedVisits(visits.map((v) => v.id))
    const untouchable = (v: { id: string; scheduled_date: string }) => invoiced.has(v.id) || skips.has(v.scheduled_date)
    const editable = visits.filter((v) => !untouchable(v))

    // The dates the schedule needs from today, counted from its start date and not from the old
    // marker. A visit on one of them stays (or comes back, below); one that is not on them goes.
    let stale: typeof editable = []
    if (patternMoves || endMoves) {
      const needed = new Set(datesTheScheduleNeeds(merged, skips, today))
      if (patternMoves) {
        stale = editable.filter((v) => !needed.has(v.scheduled_date))
      } else if (saved.end_date) {
        // only the visits past the new end: one a rain day moved to another day is not stale
        stale = editable.filter((v) => v.scheduled_date > String(saved.end_date))
      }
    }
    // The stale visits get the new values too, before they are cancelled: a note they carry must
    // match the schedule's, so a later revive can tell it from a note written on the visit. The
    // schedule's notes only go to a visit that still carries the schedule's previous notes (or none):
    // a note written on the visit is never overwritten.
    if (updatesVisits) {
      if ('notes' in visitValues) {
        const follows = editable.filter((v) => followsScheduleNote(v.notes, current.notes))
        const own = editable.filter((v) => !followsScheduleNote(v.notes, current.notes))
        const { notes: _own, ...withoutNotes } = visitValues
        await updateVisits(id, today, target, follows.map((v) => v.id), visitValues)
        undoValues.push({ target, ids: follows.map((v) => v.id), values: oldVisitValues(current, Object.keys(visitValues)) })
        if (Object.keys(withoutNotes).length > 0) {
          await updateVisits(id, today, target, own.map((v) => v.id), withoutNotes)
          undoValues.push({ target, ids: own.map((v) => v.id), values: oldVisitValues(current, Object.keys(withoutNotes)) })
        }
      } else {
        await updateVisits(id, today, target, editable.map((v) => v.id), visitValues)
        undoValues.push({ target, ids: editable.map((v) => v.id), values: oldVisitValues(current, Object.keys(visitValues)) })
      }
    }
    // Cancelled with a reason, not left bare: the row keeps its (schedule, date) slot, and a later
    // edit that needs the date again must be able to tell it from a skip or a visit cancelled by hand.
    cancelledByThisEdit = stale.map((v) => v.id)
    await updateVisits(id, today, EDIT_SCHEDULED, cancelledByThisEdit, { status: 'cancelled', cancel_reason: 'schedule_edit' })
  }

  // The visits an earlier edit cancelled keep the note they have until they come back. Those that
  // only had the schedule's old note take the new one now, before the save. If this fails the row is
  // not saved, but the visit writes above are not undone (see alc-yon). A note written on the visit
  // is never overwritten.
  const movedNotes = 'notes' in saved ? await syncEditCancelledNotes(id, today, current.notes, merged.notes) : []
  const { error: saveError } = await api
    .from('recurring_schedules')
    .update(patternMoves ? { ...saved, last_generated_date: null } : saved)
    .eq('id', id)
  if (saveError) {
    // The row still has the old pattern and values. In this order: the earlier-cancelled visits
    // that took the new note get the old one back; the visits this edit just cancelled are put back
    // (a moved visit sits off the pattern, so neither the generator nor a plain save would bring it
    // back); the visits that took a new value get the old one. Best effort: if a step fails, the
    // original error is the one reported.
    await updateVisits(id, today, EDIT_CANCELLED, movedNotes, { notes: current.notes }).catch(() => {})
    await updateVisits(id, today, EDIT_CANCELLED, cancelledByThisEdit, { status: 'scheduled', cancel_reason: null }).catch(() => {})
    for (const u of undoValues) await updateVisits(id, today, u.target, u.ids, u.values).catch(() => {})
    throw saveError
  }

  // Brought back (from any save, as the generator does) carrying the schedule's values as they are
  // after this edit, since a cancelled visit missed every update made meanwhile. After the save, not
  // before. If this step fails the row is already saved, and the error says so.
  try {
    await reviveFor(merged, today)
  } catch (e) {
    throw new ScheduleSavedError(e)
  }

  // After a new frequency or start date the marker was cleared, so this generates from the next due
  // date of the new pattern; after a later end date it carries on past the old marker. If it
  // fails, the next My Day / Dashboard visit generates the same dates.
  if (patternMoves || endMoves) await generateOrDefer(merged)
  return { ...current, ...saved } as RecurringSchedule
}

// The schedule's current values for these visit columns, to set visits back to if the save fails.
function oldVisitValues(schedule: RecurringSchedule, visitColumns: string[]): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const [field, column] of Object.entries(VISIT_COLUMN)) {
    if (column && visitColumns.includes(column)) values[column] = normalised(field as keyof ScheduleChanges, schedule[field as keyof ScheduleChanges])
  }
  return values
}

// Brings back the edit-cancelled visits an active schedule needs. A paused schedule's visits come back on resume; a one-time schedule has no pattern.
async function reviveFor(schedule: RecurringSchedule, today: string) {
  if (schedule.paused_at || schedule.frequency === 'one_time') return
  const skips = await generatorStore.skipDates(schedule.id)
  await reviveNeededVisits(generatorStore, schedule, skips, today, await generatorStore.upcomingVisits([schedule.id], today))
}

const blank = (note: string | null | undefined) => !note || note.trim() === ''

// A visit note that is just the schedule's note as it was (or empty when the schedule had none).
const followsScheduleNote = (visitNote: string | null, scheduleNote: string | null) =>
  blank(scheduleNote) ? blank(visitNote) : visitNote === scheduleNote

// Moves the edit-cancelled visits that still carry the schedule's old note to its new note; returns the ones moved.
async function syncEditCancelledNotes(scheduleId: string, today: string, oldNote: string | null, newNote: string | null): Promise<string[]> {
  const cancelled = await futureVisits(scheduleId, today, EDIT_CANCELLED)
  const ids = cancelled.filter((v) => followsScheduleNote(v.notes, oldNote)).map((v) => v.id)
  await updateVisits(scheduleId, today, EDIT_CANCELLED, ids, { notes: newNote })
  return ids
}

type VisitTarget = { status: 'scheduled' } | { status: 'cancelled'; cancel_reason: 'paused' | 'schedule_edit' }
const EDIT_SCHEDULED: VisitTarget = { status: 'scheduled' }
const EDIT_CANCELLED: VisitTarget = { status: 'cancelled', cancel_reason: 'schedule_edit' }

// One schedule's visits of that kind still to come (from `today`), not deleted.
async function futureVisits(scheduleId: string, today: string, target: VisitTarget) {
  let query = api.from('jobs').select('id, scheduled_date, notes').eq('recurring_schedule_id', scheduleId).eq('status', target.status)
  if ('cancel_reason' in target) query = query.eq('cancel_reason', target.cancel_reason)
  const { data, error } = await query.gte('scheduled_date', today).is('deleted_at', null)
  if (error) throw error
  return (data ?? []) as { id: string; scheduled_date: string; notes: string | null }[]
}

// Those of these visits that have an invoice (of any state).
async function invoicedVisits(ids: string[]): Promise<Set<string>> {
  const found = new Set<string>()
  for (let i = 0; i < ids.length; i += ID_BATCH) {
    const { data, error } = await api.from('invoices').select('job_id').in('job_id', ids.slice(i, i + ID_BATCH))
    if (error) throw error
    for (const row of (data ?? []) as { job_id: string | null }[]) if (row.job_id) found.add(row.job_id)
  }
  return found
}

// Updates these visits by id. Every update repeats the guards (the schedule, the status, from
// today), so a visit that has since started, finished or been cancelled is never matched.
async function updateVisits(scheduleId: string, today: string, target: VisitTarget, ids: string[], values: Record<string, unknown>) {
  for (let i = 0; i < ids.length; i += ID_BATCH) {
    let query = api
      .from('jobs')
      .update(values)
      .in('id', ids.slice(i, i + ID_BATCH))
      .eq('recurring_schedule_id', scheduleId)
      .eq('status', target.status)
    if ('cancel_reason' in target) query = query.eq('cancel_reason', target.cancel_reason)
    const { error } = await query.gte('scheduled_date', today)
    if (error) throw error
  }
}

export function useSkipWeek(options?: MutationNetworkOptions) {
  const queryClient = useQueryClient()

  return useMutation({
    ...options,
    mutationFn: skipScheduleDate,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

/** Skips one date of a schedule: records the skip and cancels that date's visit. Throws on failure. */
export async function skipScheduleDate({ scheduleId, skipDate, reason }: { scheduleId: string; skipDate: string; reason?: string }) {
  // Add skip record. A 23505 unique violation means this date was already skipped
  // (a retry), which is the state we want, so carry on and make sure the job is cancelled.
  const { error: skipError } = await api
    .from('schedule_skips')
    .insert({ recurring_schedule_id: scheduleId, skip_date: skipDate, reason: reason || null })
  if (skipError && (skipError as { code?: unknown }).code !== '23505') throw skipError

  // Cancel the job for that date if it exists. Keep its notes (gate codes, dog warnings)
  // and add the skip line after them.
  const skipLine = `Skipped: ${reason || 'No reason given'}`
  const { data: found, error: findError } = await api
    .from('jobs')
    .select('id, notes')
    .eq('recurring_schedule_id', scheduleId)
    .eq('scheduled_date', skipDate)
    .eq('status', 'scheduled')
  if (findError) throw findError

  for (const job of (found ?? []) as { id: string; notes: string | null }[]) {
    const { error: jobError } = await api
      .from('jobs')
      .update({ status: 'cancelled', notes: job.notes ? `${job.notes}
${skipLine}` : skipLine })
      .eq('id', job.id)
      .eq('recurring_schedule_id', scheduleId)
      .eq('scheduled_date', skipDate)
      .eq('status', 'scheduled')
    if (jobError) throw jobError
  }
}

export function useDeleteRecurringSchedule() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, cancelFutureJobs }: { id: string; cancelFutureJobs: boolean }) => {
      // Delete the schedule only once its future visits are cancelled. Otherwise they would stay
      // scheduled with no schedule behind them.
      if (cancelFutureJobs) await cancelFutureVisits(id)

      const { error } = await api
        .from('recurring_schedules')
        .delete()
        .eq('id', id)
      if (error) throw error
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

// Cancels one schedule's visits that are still to come (from today, Louisville time). The visits
// are kept as cancelled, not deleted. A pause passes reason 'paused'. Throws if the update fails.
async function cancelFutureVisits(scheduleId: string, reason?: 'paused') {
  const { error } = await api
    .from('jobs')
    .update(reason ? { status: 'cancelled', cancel_reason: reason } : { status: 'cancelled' })
    .eq('recurring_schedule_id', scheduleId)
    .eq('status', 'scheduled')
    .gte('scheduled_date', todayInLouisville())
  if (error) throw error
}

// Puts back one schedule's visits that a pause cancelled and that are still to come (from today,
// Louisville time). Left cancelled: a visit cancelled by hand ('manual'), one cancelled with no
// recorded reason (before alc-a66, a skip, an archived customer), one on a skip date (a date
// skipped while the schedule was paused), a deleted one, and the days the pause already covered.
// Each update names its visits by id and only changes one still cancelled by a pause. Throws on
// failure.
async function restorePausedVisits(scheduleId: string) {
  const { data, error } = await api
    .from('jobs')
    .select('id, scheduled_date')
    .eq('recurring_schedule_id', scheduleId)
    .eq('status', 'cancelled')
    .eq('cancel_reason', 'paused')
    .gte('scheduled_date', todayInLouisville())
    .is('deleted_at', null)
  if (error) throw error
  const found = (data ?? []) as { id: string; scheduled_date: string }[]
  if (found.length === 0) return

  const skips = await generatorStore.skipDates(scheduleId)
  const ids = found.filter((j) => !skips.has(j.scheduled_date)).map((j) => j.id)
  for (let i = 0; i < ids.length; i += ID_BATCH) {
    const { error: restoreError } = await api
      .from('jobs')
      .update({ status: 'scheduled', cancel_reason: null })
      .in('id', ids.slice(i, i + ID_BATCH))
      .eq('status', 'cancelled')
      .eq('cancel_reason', 'paused')
    if (restoreError) throw restoreError
  }
}

// The generator's database access. Each call throws if the request fails (api returns errors
// instead of throwing), so a failure can never look like "nothing to do".
export const generatorStore: GeneratorStore = {
  async skipDates(scheduleId) {
    const { data, error } = await api.from('schedule_skips').select('skip_date').eq('recurring_schedule_id', scheduleId)
    if (error) throw error
    return new Set<string>((data ?? []).map((s: { skip_date: string }) => s.skip_date))
  },
  async hasAnyJob(scheduleId) {
    const { data, error } = await api.from('jobs').select('id').eq('recurring_schedule_id', scheduleId).limit(1)
    if (error) throw error
    return (data ?? []).length > 0
  },
  async insertJobs(rows) {
    // ignoreConflicts: a visit that already exists (unique schedule + date) is skipped, not an error
    const { error } = await api.from('jobs').insert(rows, { ignoreConflicts: true })
    if (error) throw error
  },
  async setMarker(scheduleId, date) {
    const { error } = await api.from('recurring_schedules').update({ last_generated_date: date }).eq('id', scheduleId)
    if (error) throw error
  },
  async upcomingVisits(scheduleIds, today) {
    const found: UpcomingVisit[] = []
    for (let i = 0; i < scheduleIds.length; i += ID_BATCH) {
      const { data, error } = await api
        .from('jobs')
        .select('id, recurring_schedule_id, scheduled_date, status, cancel_reason, notes, is_rescheduled')
        .in('recurring_schedule_id', scheduleIds.slice(i, i + ID_BATCH))
        .in('status', ['scheduled', 'cancelled'])
        .gte('scheduled_date', today)
        .is('deleted_at', null)
      if (error) throw error
      found.push(...((data ?? []) as UpcomingVisit[]))
    }
    return found
  },
  async reviveEditCancelled(schedule, dates, today, visits) {
    const cancelled = visits.filter((v) => v.status === 'cancelled' && v.cancel_reason === 'schedule_edit' && dates.has(v.scheduled_date))
    if (cancelled.length === 0) return
    const invoiced = await invoicedVisits(cancelled.map((v) => v.id))
    const wanted = cancelled.filter((v) => !invoiced.has(v.id))
    const values = {
      status: 'scheduled',
      cancel_reason: null,
      service_type: schedule.service_type,
      scheduled_time_start: schedule.preferred_time,
      estimated_price: schedule.estimated_price,
      customer_instructions: schedule.customer_instructions,
    }
    // A visit with a note of its own keeps it; one with none takes the schedule's.
    const ownNote = wanted.filter((v) => !blank(v.notes)).map((v) => v.id)
    const noNote = wanted.filter((v) => blank(v.notes)).map((v) => v.id)
    await updateVisits(schedule.id, today, EDIT_CANCELLED, ownNote, values)
    await updateVisits(schedule.id, today, EDIT_CANCELLED, noNote, { ...values, notes: schedule.notes })
  },
}

// Generate jobs for a schedule, 4 weeks ahead (see lib/generateJobs.ts). Throws on failure.
function generateJobsForSchedule(schedule: RecurringSchedule, upcoming?: readonly UpcomingVisit[]) {
  return generate(generatorStore, schedule, todayInLouisville(), upcoming)
}

// Creating or resuming a schedule has already succeeded when generation runs. If generation
// fails, the next My Day / Dashboard visit generates the missing visits, so don't report the
// whole action as failed (the user would retry it and create a second schedule).
async function generateOrDefer(schedule: RecurringSchedule) {
  try {
    await generateJobsForSchedule(schedule)
  } catch (e) {
    console.error('Could not generate jobs yet; will retry on the next visit', e)
  }
}

// Call this on app load to keep schedules populated
export function useGenerateUpcomingJobs(options?: MutationNetworkOptions) {
  const queryClient = useQueryClient()

  return useMutation({
    ...options,
    mutationFn: async () => {
      const { data: schedules, error } = await api
        .from('recurring_schedules')
        .select('*')
        .eq('is_active', true)
      if (error) throw error
      if (!schedules) return

      // One jobs lookup for every schedule (not one each), then each schedule gets its own visits.
      const upcoming = await generatorStore.upcomingVisits(schedules.map((s: { id: string }) => s.id), todayInLouisville())
      const byScheduleId = new Map<string, UpcomingVisit[]>()
      for (const v of upcoming) byScheduleId.set(v.recurring_schedule_id, [...(byScheduleId.get(v.recurring_schedule_id) ?? []), v])

      // One schedule failing must not stop the others; report after all have been tried.
      const failures: unknown[] = []
      for (const schedule of schedules) {
        try {
          await generateJobsForSchedule(schedule as RecurringSchedule, byScheduleId.get(schedule.id) ?? [])
        } catch (e) {
          failures.push(e)
        }
      }
      if (failures.length > 0) {
        console.error('Job generation failed for', failures.length, 'schedule(s)', failures)
        throw failures[0]
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}
