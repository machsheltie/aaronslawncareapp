import type { api as realApi } from '@/lib/api'

export type RainDayApi = Pick<typeof realApi, 'from'>

export interface RainDayResult {
  moved: string[]
  failed: string[]
}

/**
 * Move the scheduled jobs on `fromDate` to `toDate`. The api never rejects (it resolves to
 * `{ data, error }`), so each update's result is checked and the ids split into moved/failed.
 * With `jobIds`, only those jobs are touched (used to retry just the failed ones).
 * Rejects only if the initial select fails.
 */
export async function moveJobsToDate(
  api: RainDayApi,
  fromDate: string,
  toDate: string,
  jobIds?: string[]
): Promise<RainDayResult> {
  let query = api
    .from('jobs')
    .select('id, scheduled_date, original_date')
    .eq('scheduled_date', fromDate)
    .eq('status', 'scheduled')
    .is('deleted_at', null)
  if (jobIds) query = query.in('id', jobIds)
  const { data: jobs, error: fetchError } = await query
  if (fetchError) throw fetchError
  if (!jobs || jobs.length === 0) return { moved: [], failed: [] }

  const results = await Promise.all(
    jobs.map(async (job: any) => {
      const { error } = await api
        .from('jobs')
        .update({
          scheduled_date: toDate,
          original_date: job.original_date ?? job.scheduled_date,
          is_rescheduled: true,
        })
        .eq('id', job.id)
      return { id: job.id as string, ok: !error }
    })
  )
  return {
    moved: results.filter((r) => r.ok).map((r) => r.id),
    failed: results.filter((r) => !r.ok).map((r) => r.id),
  }
}
