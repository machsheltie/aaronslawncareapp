import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// alc-1ev: a failed invoice gets the same quick action as an unpaid one, and the summary counts
// every outstanding invoice (unpaid, failed, processing) whatever the status filter shows.

const state = vi.hoisted(() => ({
  invoices: [] as Array<Record<string, unknown>>,
  queries: [] as Array<Record<string, unknown>>,
  // alc-dfl: the unfiltered query (the summary's) fails.
  failUnfiltered: false,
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
      if (state.failUnfiltered && Object.keys(eq).length === 0) {
        return Promise.resolve({ data: null, error: new Error('Database unavailable') }).then(ok, bad)
      }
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
  state.failUnfiltered = false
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

  it('alc-85m: Outstanding counts a part-paid invoice by its balance, not its total', async () => {
    state.invoices = [{ ...inv(1, 'unpaid', 80), amount_paid: 50 }, inv(2, 'failed', 30), inv(4, 'paid', 100)]
    renderWithProviders(<Invoices />)
    await screen.findByText('INV-20261202-004')
    await waitFor(() => expect(summary('Outstanding')).toBe('$60.00'))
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

describe('Invoices list flags and summary errors (alc-dfl)', () => {
  it('every payment flag shows a badge on its row, not only on the invoice page', async () => {
    state.invoices = [
      { ...inv(1, 'paid', 80), payment_conflict: 'paid_twice' },
      { ...inv(2, 'paid', 80), payment_conflict: 'link_open' },
      { ...inv(3, 'unpaid', 80), payment_conflict: 'underpaid', amount_paid: 50 },
      inv(4, 'unpaid', 80),
    ]
    renderWithProviders(<Invoices />)
    await screen.findByText('INV-20261202-001')
    expect(within(row('INV-20261202-001')).getByText('Refund needed')).toBeVisible()
    expect(within(row('INV-20261202-002')).getByText('Link still open')).toBeVisible()
    expect(within(row('INV-20261202-003')).getByText('Part paid')).toBeVisible()
    for (const label of ['Refund needed', 'Link still open', 'Part paid']) {
      expect(within(row('INV-20261202-004')).queryByText(label)).not.toBeInTheDocument()
    }
  })

  it('a summary that could not load says so instead of showing $0.00', async () => {
    state.failUnfiltered = true
    renderWithProviders(<Invoices />)
    expect(await screen.findByText(/Could not load the invoice totals/)).toBeVisible()
    expect(summary('Outstanding')).toBe('—')
    expect(summary('Collected')).toBe('—')
  })
})
