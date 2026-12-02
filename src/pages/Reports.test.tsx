import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const state = vi.hoisted(() => ({ fail: true, fromCalls: 0 }))

vi.mock('@/lib/api', () => ({
  api: {
    from: vi.fn((table: string) => {
      if (table === 'invoices') state.fromCalls++
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'is', 'gte', 'lte']) b[m] = () => b
      b.then = (resolve: (v: unknown) => unknown) => {
        if (state.fail) return resolve({ data: null, error: { message: 'boom' }, count: null })
        if (table === 'invoices') {
          return resolve({
            data: [
              { total: 100, payment_status: 'paid', invoice_date: '2026-11-03' },
              { total: 50, payment_status: 'paid', invoice_date: '2026-11-20' },
              { total: 25, payment_status: 'unpaid', invoice_date: '2026-12-01' },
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

import Reports from './Reports'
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
})
