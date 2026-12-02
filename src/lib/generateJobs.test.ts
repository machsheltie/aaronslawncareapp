import { describe, it, expect } from 'vitest'
import { generateJobsForSchedule, type GeneratorStore, type GeneratedJob, type ScheduleToGenerate } from './generateJobs'

type Row = GeneratedJob & { id: number; status: string }

/**
 * In-memory stand-in for the database. insertJobs behaves like the server's
 * "insert ... on conflict do nothing" over the unique (recurring_schedule_id, scheduled_date) index:
 * existing rows (cancelled ones too) win, new rows land, nothing throws.
 */
function fakeStore(opts: { sleep?: boolean } = {}) {
  const jobs: Row[] = []
  const markers = new Map<string, string>()
  const skips = new Map<string, Set<string>>()
  const fail = { skips: false, hasAnyJob: false, insert: false, marker: false }
  let nextId = 1
  const tick = () => (opts.sleep ? new Promise<void>((r) => setTimeout(r, 0)) : Promise.resolve())

  const store: GeneratorStore = {
    async skipDates(scheduleId) {
      await tick()
      if (fail.skips) throw new Error('skip lookup failed')
      return new Set(skips.get(scheduleId) ?? [])
    },
    async hasAnyJob(scheduleId) {
      await tick()
      if (fail.hasAnyJob) throw new Error('existence check failed')
      return jobs.some((j) => j.recurring_schedule_id === scheduleId)
    },
    async insertJobs(rows) {
      await tick()
      if (fail.insert) throw new Error('insert failed')
      for (const r of rows) {
        const taken = jobs.some((j) => j.recurring_schedule_id === r.recurring_schedule_id && j.scheduled_date === r.scheduled_date)
        if (!taken) jobs.push({ ...r, id: nextId++, status: 'scheduled' })
      }
    },
    async setMarker(scheduleId, date) {
      await tick()
      if (fail.marker) throw new Error('marker update failed')
      markers.set(scheduleId, date)
    },
  }
  return { store, jobs, markers, skips, fail }
}

function schedule(over: Partial<ScheduleToGenerate> = {}): ScheduleToGenerate {
  return {
    id: 's1',
    customer_id: 'c1',
    service_type: 'mowing',
    frequency: 'weekly',
    start_date: '2026-06-03',
    end_date: null,
    preferred_time: '09:00:00',
    estimated_price: 45,
    notes: null,
    customer_instructions: null,
    last_generated_date: null,
    ...over,
  }
}

const dates = (jobs: Row[]) => jobs.map((j) => j.scheduled_date).sort()

describe('generateJobsForSchedule: first dates', () => {
  it('a weekly schedule starting today gets today\'s job, then 4 more weeks', async () => {
    const { store, jobs, markers } = fakeStore()
    await generateJobsForSchedule(store, schedule(), '2026-06-03')
    expect(dates(jobs)).toEqual(['2026-06-03', '2026-06-10', '2026-06-17', '2026-06-24', '2026-07-01'])
    expect(markers.get('s1')).toBe('2026-07-01')
    expect(jobs[0]).toMatchObject({ customer_id: 'c1', service_type: 'mowing', scheduled_time_start: '09:00:00', estimated_price: 45, recurring_schedule_id: 's1' })
  })

  it('a biweekly schedule starting today gets today, +14 and +28 days', async () => {
    const { store, jobs } = fakeStore()
    await generateJobsForSchedule(store, schedule({ frequency: 'biweekly' }), '2026-06-03')
    expect(dates(jobs)).toEqual(['2026-06-03', '2026-06-17', '2026-07-01'])
  })

  it('a monthly schedule starting today gets today, and next month only when it is inside the window', async () => {
    const june = fakeStore()
    await generateJobsForSchedule(june.store, schedule({ frequency: 'monthly' }), '2026-06-03')
    expect(dates(june.jobs)).toEqual(['2026-06-03']) // Jul 3 is 30 days out
    const jan = fakeStore()
    await generateJobsForSchedule(jan.store, schedule({ frequency: 'monthly', start_date: '2026-01-31' }), '2026-01-31')
    expect(dates(jan.jobs)).toEqual(['2026-01-31', '2026-02-28']) // anchored on the 31st, clamped in February
  })

  it('a schedule that started in the past begins at today, never in the past', async () => {
    const { store, jobs } = fakeStore()
    await generateJobsForSchedule(store, schedule({ start_date: '2026-01-07' }), '2026-06-03')
    expect(dates(jobs)[0]).toBe('2026-06-03')
  })

  it('honours skip dates', async () => {
    const { store, jobs, skips } = fakeStore()
    skips.set('s1', new Set(['2026-06-10']))
    await generateJobsForSchedule(store, schedule(), '2026-06-03')
    expect(dates(jobs)).not.toContain('2026-06-10')
    expect(jobs).toHaveLength(4)
  })
})

describe('generateJobsForSchedule: never loses or repeats a visit', () => {
  it('a failed insert leaves the marker unchanged, so the next run creates the missing visits', async () => {
    const { store, jobs, markers, fail } = fakeStore()
    fail.insert = true
    await expect(generateJobsForSchedule(store, schedule(), '2026-06-03')).rejects.toThrow('insert failed')
    expect(jobs).toHaveLength(0)
    expect(markers.has('s1')).toBe(false)

    fail.insert = false
    await generateJobsForSchedule(store, schedule({ last_generated_date: markers.get('s1') ?? null }), '2026-06-03')
    expect(dates(jobs)).toEqual(['2026-06-03', '2026-06-10', '2026-06-17', '2026-06-24', '2026-07-01'])
    expect(markers.get('s1')).toBe('2026-07-01')
  })

  it('a failed marker update after a good insert is repaired by the next run without duplicates', async () => {
    const { store, jobs, markers, fail } = fakeStore()
    fail.marker = true
    await expect(generateJobsForSchedule(store, schedule(), '2026-06-03')).rejects.toThrow('marker update failed')
    expect(jobs).toHaveLength(5)
    expect(markers.has('s1')).toBe(false)

    fail.marker = false
    await generateJobsForSchedule(store, schedule(), '2026-06-03')
    expect(jobs).toHaveLength(5)
    expect(markers.get('s1')).toBe('2026-07-01')
  })

  it('a failed skip lookup inserts nothing and moves nothing', async () => {
    const { store, jobs, markers, fail } = fakeStore()
    fail.skips = true
    await expect(generateJobsForSchedule(store, schedule(), '2026-06-03')).rejects.toThrow('skip lookup failed')
    expect(jobs).toHaveLength(0)
    expect(markers.size).toBe(0)
  })

  it('a visit cancelled on the latest generated date is not re-created, now or later', async () => {
    const { store, jobs, markers } = fakeStore()
    await generateJobsForSchedule(store, schedule(), '2026-06-03')
    const latest = jobs.find((j) => j.scheduled_date === '2026-07-01')!
    latest.status = 'cancelled'

    // same day again, from a stale schedule row and from a fresh one
    await generateJobsForSchedule(store, schedule({ last_generated_date: markers.get('s1')! }), '2026-06-03')
    await generateJobsForSchedule(store, schedule(), '2026-06-03')
    expect(jobs.filter((j) => j.scheduled_date === '2026-07-01')).toHaveLength(1)
    expect(latest.status).toBe('cancelled')
    expect(jobs).toHaveLength(5)

    // a week later the window grows by exactly one new date
    await generateJobsForSchedule(store, schedule({ last_generated_date: markers.get('s1')! }), '2026-06-10')
    expect(dates(jobs).slice(-2)).toEqual(['2026-07-01', '2026-07-08'])
    expect(jobs).toHaveLength(6)
    expect(latest.status).toBe('cancelled')
  })

  it('two concurrent generations for the same schedule produce one set of jobs', async () => {
    const { store, jobs, markers } = fakeStore({ sleep: true })
    await Promise.all([
      generateJobsForSchedule(store, schedule(), '2026-06-03'),
      generateJobsForSchedule(store, schedule(), '2026-06-03'),
    ])
    expect(dates(jobs)).toEqual(['2026-06-03', '2026-06-10', '2026-06-17', '2026-06-24', '2026-07-01'])
    expect(markers.get('s1')).toBe('2026-07-01')
  })

  it('does not write the marker when there is nothing new to generate', async () => {
    const { store, markers } = fakeStore()
    await generateJobsForSchedule(store, schedule({ last_generated_date: '2026-07-01' }), '2026-06-03')
    expect(markers.size).toBe(0)
  })
})

describe('generateJobsForSchedule: one-time schedules', () => {
  const oneTime = (over: Partial<ScheduleToGenerate> = {}) => schedule({ frequency: 'one_time', ...over })

  it('creates the single job once, however many times it runs', async () => {
    const { store, jobs, markers } = fakeStore()
    await generateJobsForSchedule(store, oneTime(), '2026-06-03')
    await generateJobsForSchedule(store, oneTime(), '2026-06-03')
    expect(dates(jobs)).toEqual(['2026-06-03'])
    expect(markers.get('s1')).toBe('2026-06-03')
  })

  it('does not re-create a one-time job that was moved or cancelled (old schedules have no marker)', async () => {
    const { store, jobs } = fakeStore()
    await generateJobsForSchedule(store, oneTime(), '2026-06-03')
    jobs[0].scheduled_date = '2026-06-04' // rescheduled by hand
    await generateJobsForSchedule(store, oneTime(), '2026-06-05')
    expect(jobs).toHaveLength(1)
  })

  it('a failed existence check creates nothing', async () => {
    const { store, jobs, fail } = fakeStore()
    fail.hasAnyJob = true
    await expect(generateJobsForSchedule(store, oneTime(), '2026-06-03')).rejects.toThrow('existence check failed')
    expect(jobs).toHaveLength(0)
  })

  it('a failed insert leaves the marker unset and the next run creates the job', async () => {
    const { store, jobs, markers, fail } = fakeStore()
    fail.insert = true
    await expect(generateJobsForSchedule(store, oneTime(), '2026-06-03')).rejects.toThrow('insert failed')
    expect(markers.size).toBe(0)
    fail.insert = false
    await generateJobsForSchedule(store, oneTime(), '2026-06-03')
    expect(jobs).toHaveLength(1)
  })
})
