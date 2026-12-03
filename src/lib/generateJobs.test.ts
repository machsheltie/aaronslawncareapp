import { describe, it, expect } from 'vitest'
import { generateJobsForSchedule, reviveNeededVisits, type GeneratorStore, type GeneratedJob, type ScheduleToGenerate, type UpcomingVisit } from './generateJobs'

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
  const revived: { scheduleId: string; dates: string[]; today: string; before: number }[] = []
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
    async upcomingVisits() {
      await tick()
      return []
    },
    async reviveEditCancelled(sched, wanted, today) {
      await tick()
      revived.push({ scheduleId: sched.id, dates: [...wanted].sort(), today, before: jobs.length })
    },
  }
  return { store, jobs, markers, skips, fail, revived }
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

describe('generateJobsForSchedule: heals a half-finished edit (alc-8v3)', () => {
  it('asks the store to bring back edit-cancelled visits on the dates the whole pattern needs, before it inserts', async () => {
    const { store, revived, skips } = fakeStore()
    skips.set('s1', new Set(['2026-06-10']))
    // the marker is already at the end of the window: nothing new to insert, yet the pattern is still checked
    await generateJobsForSchedule(store, schedule({ last_generated_date: '2026-07-01' }), '2026-06-03')
    expect(revived).toEqual([
      { scheduleId: 's1', dates: ['2026-06-03', '2026-06-17', '2026-06-24', '2026-07-01'], today: '2026-06-03', before: 0 },
    ])
  })

  it('a failed revive stops the run before anything is inserted', async () => {
    const { store, jobs } = fakeStore()
    store.reviveEditCancelled = async () => { throw new Error('revive failed') }
    await expect(generateJobsForSchedule(store, schedule(), '2026-06-03')).rejects.toThrow('revive failed')
    expect(jobs).toHaveLength(0)
  })

  it('a one-time schedule has no pattern to heal', async () => {
    const { store, revived } = fakeStore()
    await generateJobsForSchedule(store, schedule({ frequency: 'one_time' }), '2026-06-03')
    expect(revived).toHaveLength(0)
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

describe('reviveNeededVisits (alc-5gy)', () => {
  const TODAY = '2026-12-02'
  const visit = (id: string, date: string, over: Partial<UpcomingVisit> = {}): UpcomingVisit => ({
    id, recurring_schedule_id: 's1', scheduled_date: date, status: 'scheduled', cancel_reason: null, notes: null, is_rescheduled: false, ...over,
  })
  const biweekly = schedule({ frequency: 'biweekly', start_date: '2026-12-02' }) // Dec 2, 16, 30

  it('hands the store only the visits of this schedule, with the dates it needs, and has no way to cancel a visit', async () => {
    const { store, revived } = fakeStore()
    expect(Object.keys(store)).not.toContain('cancelOffPattern')
    const visits = [visit('a', '2026-12-10'), visit('b', '2026-12-16', { status: 'cancelled', cancel_reason: 'schedule_edit' }), visit('c', '2026-12-16', { recurring_schedule_id: 's2' })]
    let seen: readonly UpcomingVisit[] = []
    store.reviveEditCancelled = async (_s, _d, _t, v) => { seen = v }
    await reviveNeededVisits(store, biweekly, new Set(), TODAY, visits)
    expect(seen.map((v) => v.id)).toEqual(['a', 'b'])
    expect(revived).toHaveLength(0)
  })

  it('asks for the dates the saved schedule needs, without its skip dates', async () => {
    const { store, revived } = fakeStore()
    await reviveNeededVisits(store, biweekly, new Set(['2026-12-16']), TODAY, [])
    expect(revived[0].dates).toEqual(['2026-12-02', '2026-12-30'])
  })
})
