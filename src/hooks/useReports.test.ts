import { describe, it, expect, vi, beforeEach } from 'vitest'

type Result = { data: unknown; error: unknown; count?: number | null }
const state = vi.hoisted(() => ({
  results: {} as Record<string, { data: unknown; error: unknown; count?: number | null }>,
  fromCalls: [] as string[],
}))

vi.mock('@/lib/api', () => ({
  api: {
    from: vi.fn((table: string) => {
      state.fromCalls.push(table)
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'is', 'gte', 'lte']) b[m] = () => b
      b.then = (resolve: (v: unknown) => unknown) => resolve(state.results[table])
      return b
    }),
  },
}))

import { fetchReportStats } from './useReports'

const ok = (data: unknown): Result => ({ data, error: null })
const boom: Result = { data: null, error: { message: 'boom' } }
const range = { from: '2026-07-01', to: '2026-12-02' }

function setResults(r: Partial<Record<'invoices' | 'jobs' | 'customers', Result>>) {
  state.results = {
    invoices: ok([]),
    jobs: ok([]),
    customers: { data: null, error: null, count: 0 },
    ...r,
  }
}

describe('fetchReportStats', () => {
  beforeEach(() => {
    state.fromCalls = []
  })

  it('rejects with the error when the invoices query fails', async () => {
    setResults({ invoices: boom })
    await expect(fetchReportStats(range)).rejects.toMatchObject({ message: 'boom' })
  })

  it('rejects with the error when the jobs query fails', async () => {
    setResults({ jobs: boom })
    await expect(fetchReportStats(range)).rejects.toMatchObject({ message: 'boom' })
  })

  it('rejects with the error when the customers count query fails', async () => {
    setResults({ customers: boom })
    await expect(fetchReportStats(range)).rejects.toMatchObject({ message: 'boom' })
  })

  it('still counts paid revenue, outstanding and job statuses as before', async () => {
    setResults({
      invoices: ok([
        { total: 100, payment_status: 'paid', invoice_date: '2026-11-03' },
        { total: 50, payment_status: 'paid', invoice_date: '2026-11-20' },
        { total: 25, payment_status: 'unpaid', invoice_date: '2026-12-01' },
      ]),
      jobs: ok([
        { status: 'completed', service_type: 'mowing', scheduled_date: '2026-11-03' },
        { status: 'completed', service_type: 'mowing', scheduled_date: '2026-11-10' },
        { status: 'scheduled', service_type: 'edging', scheduled_date: '2026-12-05' },
      ]),
    })
    const stats = await fetchReportStats(range)
    expect(stats.totalRevenue).toBe(150)
    expect(stats.outstandingAmount).toBe(25)
    expect(stats.jobsCompleted).toBe(2)
    expect(stats.jobsScheduled).toBe(1)
  })
})
