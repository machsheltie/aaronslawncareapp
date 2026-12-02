import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// alc-1ev: a failed invoice gets the same quick action as an unpaid one, and the summary counts
// every outstanding invoice (unpaid, failed, processing) whatever the status filter shows.

const state = vi.hoisted(() => ({
  invoices: [] as Array<Record<string, unknown>>,
  queries: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/api', () => {
  // A read-only query builder that applies .eq() filters, like the server does, so a summary built
  // from the filtered list would show the wrong totals.
  const builder = (): unknown => {
    const eq: Record<string, unknown> = {}
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'is', 'order', 'like', 'limit', 'single', 'maybeSingle', 'in', 'neq']) b[m] = () => b
    b.eq = (col: string, val: unknown) => {
      eq[col] = val
      return b
    }
    b.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => {
      state.queries.push({ ...eq })
      const rows = state.invoices.filter((r) => Object.entries(eq).every(([k, v]) => r[k] === v))
      return Promise.resolve({ data: rows, error: null }).then(ok, bad)
    }
    return b
  }
  return {
    api: {
      from: () => builder(),
      storage: { from: () => ({}) },
      functions: { invoke: async () => ({ data: { success: true }, error: null }) },
    },
  }
})

import Invoices from '@/pages/Invoices'
import { renderWithProviders } from '@/test/render'

function inv(n: number, payment_status: string, total: number) {
  return {
    id: `00000000-0000-4000-8000-00000000000${n}`,
    invoice_number: `INV-20261202-00${n}`,
    invoice_date: '2026-11-28',
    due_date: '2026-12-28',
    subtotal: total,
    tax: 0,
    total,
    payment_status,
    payment_conflict: null,
    customers: { name: `Customer ${payment_status}`, email: null, phone: '502-555-0100' },
  }
}

function row(number: string): HTMLElement {
  // The row card holds the invoice link and its quick actions.
  return screen.getByText(number).closest('div.rounded-lg') as HTMLElement
}

function summary(label: 'Outstanding' | 'Collected'): string {
  return screen.getByText(label).nextElementSibling?.textContent ?? ''
}

beforeEach(() => {
  state.queries = []
  state.invoices = [inv(1, 'unpaid', 40), inv(2, 'failed', 30), inv(3, 'processing', 20), inv(4, 'paid', 100)]
})

describe('Invoices list (alc-1ev)', () => {
  it('a failed invoice row shows the same Mark Paid quick action as an unpaid row', async () => {
    renderWithProviders(<Invoices />)
    await screen.findByText('INV-20261202-001')
    expect(within(row('INV-20261202-001')).getByRole('button', { name: 'Mark Paid' })).toBeVisible()
    expect(within(row('INV-20261202-002')).getByRole('button', { name: 'Mark Paid' })).toBeVisible()
    // A bank payment clearing, and a paid invoice, take no manual payment.
    expect(within(row('INV-20261202-003')).queryByRole('button', { name: 'Mark Paid' })).not.toBeInTheDocument()
    expect(within(row('INV-20261202-004')).queryByRole('button', { name: 'Mark Paid' })).not.toBeInTheDocument()
  })

  it('Mark Paid on a failed row opens the record-payment dialog for that invoice', async () => {
    const user = userEvent.setup()
    renderWithProviders(<Invoices />)
    await screen.findByText('INV-20261202-002')
    await user.click(within(row('INV-20261202-002')).getByRole('button', { name: 'Mark Paid' }))
    expect(await screen.findByText('How was this invoice paid?')).toBeVisible()
  })

  it('Outstanding is $90.00 (unpaid 40 + failed 30 + processing 20) with no filter', async () => {
    renderWithProviders(<Invoices />)
    await screen.findByText('INV-20261202-004')
    await waitFor(() => expect(summary('Outstanding')).toBe('$90.00'))
    expect(summary('Collected')).toBe('$100.00')
  })

  it("Outstanding stays $90.00 with the 'Paid' filter selected, while the list shows only paid", async () => {
    const user = userEvent.setup()
    renderWithProviders(<Invoices />)
    await screen.findByText('INV-20261202-001')
    await user.selectOptions(screen.getByRole('combobox'), 'paid')
    // The filter is real: the list now holds only the paid invoice.
    await waitFor(() => expect(screen.queryByText('INV-20261202-001')).not.toBeInTheDocument())
    expect(screen.getByText('INV-20261202-004')).toBeVisible()
    expect(state.queries).toContainEqual({ payment_status: 'paid' })
    expect(summary('Outstanding')).toBe('$90.00')
    expect(summary('Collected')).toBe('$100.00')
  })

  it("Collected stays $100.00 with the 'Unpaid' filter selected", async () => {
    const user = userEvent.setup()
    renderWithProviders(<Invoices />)
    await screen.findByText('INV-20261202-004')
    await user.selectOptions(screen.getByRole('combobox'), 'unpaid')
    await waitFor(() => expect(screen.queryByText('INV-20261202-004')).not.toBeInTheDocument())
    expect(summary('Outstanding')).toBe('$90.00')
    expect(summary('Collected')).toBe('$100.00')
  })
})
