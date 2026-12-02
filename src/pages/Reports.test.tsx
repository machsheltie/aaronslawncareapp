import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const state = vi.hoisted(() => ({ fail: true, fromCalls: 0 }))

vi.mock('@/lib/api', () => ({
  api: {
    from: vi.fn((table: string) => {
      if (table === 'invoices') state.fromCalls++
      const b: Record<string, unknown> = {}
      let outstanding = false
      for (const m of ['select', 'is', 'gte', 'lte', 'eq']) b[m] = () => b
      b.in = () => ((outstanding = true), b)
      b.then = (resolve: (v: unknown) => unknown) => {
        if (state.fail) return resolve({ data: null, error: { message: 'boom' }, count: null })
        if (table === 'invoices') {
          return resolve({
            data: outstanding
              ? [{ total: 25 }]
              : [
                  { subtotal: 100, tax: 6, invoice_date: '2026-11-03', paid_at: '2026-11-03T15:00:00Z' },
                  { subtotal: 50, tax: 3, invoice_date: '2026-11-20', paid_at: '2026-11-20T15:00:00Z' },
                ],
            error: null,
          })
        }
        if (table === 'jobs') {
          return resolve({
            data: [{ status: 'completed', service_type: 'mowing', scheduled_date: '2026-11-03' }],
            error: null,
          })
        }
        return resolve({ data: null, error: null, count: 4 })
      }
      return b
    }),
  },
}))

import Reports, { buildReportCsv } from './Reports'
import { renderWithProviders } from '@/test/render'

describe('Reports', () => {
  beforeEach(() => {
    state.fail = true
    state.fromCalls = 0
  })

  it('shows a retryable error, no zero figures and no Export CSV when loading fails', async () => {
    renderWithProviders(<Reports />)
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText(/Couldn't load reports/)).toBeTruthy()
    expect(screen.queryByText('$0.00')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull()

    const callsBefore = state.fromCalls
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(state.fromCalls).toBeGreaterThan(callsBefore))
  })

  it('shows the figures and Export CSV after a successful load', async () => {
    state.fail = false
    renderWithProviders(<Reports />)
    expect((await screen.findAllByText('$150.00')).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('labels revenue before tax, sales tax collected and all-time outstanding', async () => {
    state.fail = false
    renderWithProviders(<Reports />)
    await screen.findByText('Revenue (before tax)')
    expect(screen.getByText('Sales tax collected')).toBeTruthy()
    expect(screen.getByText('Outstanding (all time)')).toBeTruthy()
    expect(screen.getByText('$9.00')).toBeTruthy()
  })

  it('has a sales tax column in the CSV and revokes the URL late', async () => {
    state.fail = false
    renderWithProviders(<Reports />)
    await screen.findByText('Revenue (before tax)')
    let csv = ''
    const createSpy = vi.fn((blob: Blob) => {
      const reader = new FileReader()
      reader.onload = () => { csv = String(reader.result) }
      reader.readAsText(blob)
      return 'blob:test'
    })
    URL.createObjectURL = createSpy as unknown as typeof URL.createObjectURL
    const revokeSpy = vi.fn()
    URL.revokeObjectURL = revokeSpy
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }))

    await waitFor(() => expect(csv).not.toBe(''))
    expect(csv).toContain('Sales tax collected,$9.00')
    // not revoked synchronously after click(): Safari can cancel the download
    expect(revokeSpy).not.toHaveBeenCalled()
    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith('blob:test'), { timeout: 3000 })
  })

  it('quotes a CSV field that contains a comma and doubles embedded quotes', () => {
    const csv = buildReportCsv(
      {
        totalRevenue: 100, salesTax: 6, outstandingAmount: 0, jobsCompleted: 0, jobsScheduled: 0, activeCustomers: 0,
        revenueByMonth: [], jobsByService: [{ service: 'Smith, John', count: 2 }, { service: 'The \"big\" one', count: 1 }],
      },
      '2026-07-01',
      '2026-12-02',
    )
    expect(csv).toContain('"Smith, John",2')
    expect(csv).toContain('"The ""big"" one",1')
    expect(csv).toContain('Sales tax collected,$6.00')
  })
})
