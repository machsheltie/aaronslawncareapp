import { describe, it, expect, vi, beforeEach } from 'vitest'

type Row = Record<string, any>
type Result = { data: unknown; error: unknown; count?: number | null }
const state = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>,
  errors: {} as Record<string, unknown>,
  count: 0,
  fromCalls: [] as string[],
}))

// A small in-memory stand-in for the API client: it really applies the filters the code asks for,
// so a test only passes when the query itself is right (no date filter on Outstanding, deleted
// rows excluded, and so on).
vi.mock('@/lib/api', () => ({
  api: {
    from: vi.fn((table: string) => {
      state.fromCalls.push(table)
      const preds: ((r: Row) => boolean)[] = []
      const b: Record<string, any> = {}
      b.select = () => b
      b.is = (c: string, v: null) => (preds.push((r) => (r[c] ?? null) === v), b)
      b.gte = (c: string, v: string) => (preds.push((r) => r[c] != null && r[c] >= v), b)
      b.lte = (c: string, v: string) => (preds.push((r) => r[c] != null && r[c] <= v), b)
      b.lt = (c: string, v: string) => (preds.push((r) => r[c] != null && r[c] < v), b)
      b.eq = (c: string, v: unknown) => (preds.push((r) => r[c] === v), b)
      b.in = (c: string, vs: unknown[]) => (preds.push((r) => vs.includes(r[c])), b)
      b.then = (resolve: (v: Result) => unknown) => {
        if (state.errors[table]) return resolve({ data: null, error: state.errors[table] })
        if (table === 'customers') return resolve({ data: null, error: null, count: state.count })
        return resolve({ data: (state.rows[table] ?? []).filter((r) => preds.every((p) => p(r))), error: null })
      }
      return b
    }),
  },
}))

import { fetchReportStats } from './useReports'

const boom = { message: 'boom' }
const range = { from: '2026-07-01', to: '2026-12-02' }

const inv = (o: Row): Row => ({
  subtotal: 0, tax: 0, payment_status: 'unpaid', invoice_date: '2026-11-01', paid_at: null, deleted_at: null, ...o,
})

function setData(d: { invoices?: Row[]; jobs?: Row[] } = {}) {
  state.rows = { invoices: d.invoices ?? [], jobs: d.jobs ?? [] }
  state.errors = {}
  state.count = 0
}

describe('fetchReportStats', () => {
  beforeEach(() => {
    state.fromCalls = []
    setData()
  })

  it('rejects with the error when the invoices query fails', async () => {
    state.errors.invoices = boom
    await expect(fetchReportStats(range)).rejects.toMatchObject({ message: 'boom' })
  })

  it('rejects with the error when the jobs query fails', async () => {
    state.errors.jobs = boom
    await expect(fetchReportStats(range)).rejects.toMatchObject({ message: 'boom' })
  })

  it('rejects with the error when the customers count query fails', async () => {
    state.errors.customers = boom
    await expect(fetchReportStats(range)).rejects.toMatchObject({ message: 'boom' })
  })

  it('still counts paid revenue, outstanding and job statuses', async () => {
    setData({
      invoices: [
        inv({ subtotal: 100, tax: 6, total: 106, payment_status: 'paid', paid_at: '2026-11-03T15:00:00Z' }),
        inv({ subtotal: 50, tax: 3, total: 53, payment_status: 'paid', paid_at: '2026-11-20T15:00:00Z' }),
        inv({ subtotal: 25, total: 25, payment_status: 'unpaid', invoice_date: '2026-12-01' }),
      ],
      jobs: [
        { status: 'completed', service_type: 'mowing', scheduled_date: '2026-11-03' },
        { status: 'completed', service_type: 'mowing', scheduled_date: '2026-11-10' },
        { status: 'scheduled', service_type: 'edging', scheduled_date: '2026-12-01' },
      ],
    })
    const stats = await fetchReportStats(range)
    expect(stats.totalRevenue).toBe(150)
    expect(stats.outstandingAmount).toBe(25)
    expect(stats.jobsCompleted).toBe(2)
    expect(stats.jobsScheduled).toBe(1)
  })

  describe('Outstanding', () => {
    it('includes old unpaid, failed and processing invoices whatever the range, and skips deleted ones', async () => {
      setData({
        invoices: [
          inv({ total: 400, subtotal: 400, payment_status: 'unpaid', invoice_date: '2026-03-10' }),
          inv({ total: 30, subtotal: 30, payment_status: 'failed', invoice_date: '2026-09-01' }),
          inv({ total: 20, subtotal: 20, payment_status: 'processing', invoice_date: '2026-10-01' }),
          inv({ total: 999, subtotal: 999, payment_status: 'unpaid', invoice_date: '2026-10-02', deleted_at: '2026-10-03T00:00:00Z' }),
          inv({ total: 77, subtotal: 77, payment_status: 'refunded', invoice_date: '2026-10-02' }),
        ],
      })
      const stats = await fetchReportStats({ from: '2026-07-01', to: '2026-12-31' })
      expect(stats.outstandingAmount).toBe(450)
    })
  })

  describe('Outstanding counts the balance due (alc-85m)', () => {
    it('a part-paid invoice adds only what is still owed', async () => {
      setData({
        invoices: [
          inv({ total: 80, subtotal: 80, payment_status: 'unpaid', amount_paid: 50 }),
          inv({ total: 40, subtotal: 40, payment_status: 'failed', amount_paid: null }),
        ],
      })
      expect((await fetchReportStats(range)).outstandingAmount).toBe(70)
    })
  })

  describe('Revenue and sales tax', () => {
    it('reports revenue before tax and sales tax separately', async () => {
      setData({
        invoices: [inv({ subtotal: 100, tax: 6, total: 106, payment_status: 'paid', paid_at: '2026-11-03T15:00:00Z' })],
      })
      const stats = await fetchReportStats(range)
      expect(stats.totalRevenue).toBe(100)
      expect(stats.salesTax).toBe(6)
    })
  })

  // Month basis chosen by Stacey (Desk q41): CASH basis, the month the money came in (paid_at in
  // America/Louisville). Accrual (invoice_date) stays available for comparison.
  describe('month basis: cash (paid_at, Louisville), per Desk q41', () => {
    const lateInvoice = () =>
      inv({
        subtotal: 100, tax: 6, payment_status: 'paid',
        invoice_date: '2027-01-15',
        paid_at: '2027-03-01T03:00:00Z', // Feb 28, 10 pm Louisville
      })
    const r = { from: '2027-01-01', to: '2027-03-31' }

    it('defaults to cash: the invoice lands in 2027-02, not 2027-01', async () => {
      setData({ invoices: [lateInvoice()] })
      const stats = await fetchReportStats(r)
      expect(stats.revenueByMonth).toEqual([{ month: '2027-02', total: 100 }])
    })

    it('accrual puts it in 2027-01', async () => {
      setData({ invoices: [lateInvoice()] })
      const stats = await fetchReportStats(r, 'accrual')
      expect(stats.revenueByMonth).toEqual([{ month: '2027-01', total: 100 }])
    })

    it('both returns the cash and accrual columns', async () => {
      setData({ invoices: [lateInvoice()] })
      const stats = await fetchReportStats(r, 'both')
      expect(stats.revenueByMonth).toEqual([{ month: '2027-02', total: 100 }])
      expect(stats.revenueByMonthAccrual).toEqual([{ month: '2027-01', total: 100 }])
    })

    it('counts a January invoice paid in March toward March only', async () => {
      setData({
        invoices: [inv({ subtotal: 80, payment_status: 'paid', invoice_date: '2027-01-05', paid_at: '2027-03-10T16:00:00Z' })],
      })
      expect((await fetchReportStats({ from: '2027-01-01', to: '2027-02-28' })).totalRevenue).toBe(0)
      expect((await fetchReportStats({ from: '2027-03-01', to: '2027-03-31' })).totalRevenue).toBe(80)
    })
  })

  describe('Jobs by service', () => {
    it('splits multi-service jobs into each service', async () => {
      setData({
        jobs: [
          { status: 'completed', service_type: 'mowing,edging', scheduled_date: '2026-11-03' },
          { status: 'completed', service_type: 'mowing', scheduled_date: '2026-11-10' },
        ],
      })
      const stats = await fetchReportStats(range)
      expect(stats.jobsByService).toEqual([
        { service: 'mowing', count: 2 },
        { service: 'edging', count: 1 },
      ])
    })
  })
})
