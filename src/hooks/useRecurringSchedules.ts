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
      const updates = pause
        ? { paused_at: new Date().toISOString(), pause_reason: reason || null, is_active: false }
        : { paused_at: null, pause_reason: null, is_active: true }

      const { error } = await api
        .from('recurring_schedules')
        .update(updates)
        .eq('id', id)
      if (error) throw error

      // If unpausing, regenerate upcoming jobs
      if (!pause) {
        const { data: schedule } = await api
          .from('recurring_schedules')
          .select('*')
          .eq('id', id)
          .single()
        if (schedule) await generateOrDefer(schedule as RecurringSchedule)
      }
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
      if (cancelFutureJobs) {
        // Cancel all future scheduled jobs for this recurring schedule
        const today = todayInLouisville()
        await api
          .from('jobs')
          .update({ status: 'cancelled' })
          .eq('recurring_schedule_id', id)
          .eq('status', 'scheduled')
          .gte('scheduled_date', today)
      }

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
