import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { todayInLouisville } from '@/lib/dates'
import { generateJobsForSchedule as generate, type GeneratorStore } from '@/lib/generateJobs'
import type { Database } from '@/types/supabase'

type RecurringSchedule = Database['public']['Tables']['recurring_schedules']['Row']
type RecurringInsert = Database['public']['Tables']['recurring_schedules']['Insert']

export type RecurringWithCustomer = RecurringSchedule & {
  customers: { name: string; property_address: string } | null
}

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
    mutationFn: async ({ id, pause, reason }: { id: string; pause: boolean; reason?: string }) => {
      if (pause) {
        // Cancel the visits first. If that fails, the schedule is left running (and the error is
        // shown) rather than "paused" with its visits still on My Day. Cancelled, not deleted.
        await cancelFutureVisits(id)
        const { error } = await api
          .from('recurring_schedules')
          .update({ paused_at: new Date().toISOString(), pause_reason: reason || null, is_active: false })
          .eq('id', id)
        if (error) throw error
        return
      }

      const { error } = await api
        .from('recurring_schedules')
        .update({ paused_at: null, pause_reason: null, is_active: true })
        .eq('id', id)
      if (error) throw error

      // Resuming: bring back the visits the pause cancelled, then generate the ones still to come.
      await restorePausedVisits(id)
      const { data: schedule } = await api
        .from('recurring_schedules')
        .select('*')
        .eq('id', id)
        .single()
      if (schedule) await generateOrDefer(schedule as RecurringSchedule)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

export function useSkipWeek() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ scheduleId, skipDate, reason }: { scheduleId: string; skipDate: string; reason?: string }) => {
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
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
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
// are kept as cancelled, not deleted. Throws if the update fails.
async function cancelFutureVisits(scheduleId: string) {
  const { error } = await api
    .from('jobs')
    .update({ status: 'cancelled' })
    .eq('recurring_schedule_id', scheduleId)
    .eq('status', 'scheduled')
    .gte('scheduled_date', todayInLouisville())
  if (error) throw error
}

// Resuming a schedule: the generator never re-creates a cancelled visit, so put back the ones the
// pause cancelled. A future cancelled visit with no skip date was cancelled by the pause (a skip,
// from Skip Week or cancelling a recurring visit, always leaves a skip date). Throws on failure.
async function restorePausedVisits(scheduleId: string) {
  const { data: cancelled, error: findError } = await api
    .from('jobs')
    .select('id, scheduled_date')
    .eq('recurring_schedule_id', scheduleId)
    .eq('status', 'cancelled')
    .gte('scheduled_date', todayInLouisville())
    .is('deleted_at', null)
  if (findError) throw findError

  const skipped = await generatorStore.skipDates(scheduleId)
  const ids = ((cancelled ?? []) as { id: string; scheduled_date: string }[])
    .filter((j) => !skipped.has(j.scheduled_date))
    .map((j) => j.id)
  if (ids.length === 0) return

  const { error } = await api
    .from('jobs')
    .update({ status: 'scheduled' })
    .in('id', ids)
    .eq('status', 'cancelled')
  if (error) throw error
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
}

// Generate jobs for a schedule, 4 weeks ahead (see lib/generateJobs.ts). Throws on failure.
function generateJobsForSchedule(schedule: RecurringSchedule) {
  return generate(generatorStore, schedule, todayInLouisville())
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
export function useGenerateUpcomingJobs() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async () => {
      const { data: schedules, error } = await api
        .from('recurring_schedules')
        .select('*')
        .eq('is_active', true)
      if (error) throw error
      if (!schedules) return

      // One schedule failing must not stop the others; report after all have been tried.
      const failures: unknown[] = []
      for (const schedule of schedules) {
        try {
          await generateJobsForSchedule(schedule as RecurringSchedule)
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
