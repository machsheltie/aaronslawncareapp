import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generatorStore } from './useRecurringSchedules'
import { generateJobsForSchedule } from '@/lib/generateJobs'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const schedule = {
  id: 's1', customer_id: 'c1', service_type: 'mowing', frequency: 'weekly', start_date: '2026-06-03', end_date: null,
  preferred_time: null, estimated_price: null, notes: null, customer_instructions: null, last_generated_date: null,
}

describe('generator wiring to the API', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  const bodies = () => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body as string))

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('inserts with conflicts ignored, in one request, then moves the marker', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const b = JSON.parse(init.body as string)
      return json(200, { data: b.action === 'select' ? [] : null })
    })
    await generateJobsForSchedule(generatorStore, schedule, '2026-06-03')
    const sent = bodies()
    const inserts = sent.filter((b) => b.action === 'insert')
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).toMatchObject({ table: 'jobs', onConflict: 'ignore' })
    expect(inserts[0].values).toHaveLength(5)
    const update = sent.find((b) => b.action === 'update')
    expect(update).toMatchObject({ table: 'recurring_schedules', values: { last_generated_date: '2026-07-01' } })
    expect(sent.indexOf(update)).toBeGreaterThan(sent.indexOf(inserts[0]))
  })

  it('a rejected insert throws and the marker is never written', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const b = JSON.parse(init.body as string)
      if (b.action === 'insert') return json(503, { error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable' } })
      return json(200, { data: [] })
    })
    await expect(generateJobsForSchedule(generatorStore, schedule, '2026-06-03')).rejects.toThrow('Database unavailable')
    expect(bodies().some((b) => b.action === 'update')).toBe(false)
  })

  it('a failed skip lookup throws instead of being read as "no skips"', async () => {
    fetchMock.mockResolvedValue(json(503, { error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable' } }))
    await expect(generateJobsForSchedule(generatorStore, schedule, '2026-06-03')).rejects.toThrow()
    expect(bodies().every((b) => b.action === 'select')).toBe(true)
  })
})
