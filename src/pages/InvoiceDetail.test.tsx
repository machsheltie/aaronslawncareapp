import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Routes, Route } from 'react-router-dom'

// alc-a3h: the invoice page shows a Stripe payment that arrived for a settled invoice, and Mark Paid
// / Delete show the server's error when the texted Stripe invoice cannot be voided.

const ID = '22222222-2222-4222-8222-222222222222'
const VOID_FAILED = 'Could not cancel the payment link texted for this invoice, so nothing was changed. Please try again.'

const state = vi.hoisted(() => ({
  invoice: null as Record<string, unknown> | null,
  invoke: [] as Array<{ name: string; body: unknown }>,
  writes: [] as string[],
  invokeReply: null as null | { status: number; body: unknown },
}))

vi.mock('@/lib/api', () => {
  // A read-only query builder: every chain method returns itself and the chain resolves to the invoice.
  const builder = (table: string): unknown => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'is', 'order', 'like', 'limit', 'single', 'maybeSingle', 'in', 'neq']) b[m] = () => b
    for (const m of ['update', 'insert', 'delete', 'upsert']) {
      b[m] = () => {
        state.writes.push(`${table}.${m}`)
        return b
      }
    }
    b.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve({ data: table === 'invoices' ? state.invoice : null, error: null }).then(ok, bad)
    return b
  }
  return {
    api: {
      from: (table: string) => builder(table),
      storage: { from: () => ({}) },
      functions: {
        invoke: async (name: string, opts: { body?: unknown } = {}) => {
          state.invoke.push({ name, body: opts.body })
          const reply = state.invokeReply ?? { status: 200, body: { success: true } }
          if (reply.status >= 300) {
            const res = new Response(JSON.stringify(reply.body), { status: reply.status })
            return { data: null, error: Object.assign(new Error('Request failed'), { context: res }) }
          }
          return { data: reply.body, error: null }
        },
      },
    },
  }
})
vi.mock('@/lib/stripe', () => ({ stripePromise: null }))
vi.mock('@/lib/generateInvoicePdf', () => ({ downloadInvoicePdf: () => {} }))

import InvoiceDetail from '@/pages/InvoiceDetail'
import { renderWithProviders } from '@/test/render'

function invoice(extra: Record<string, unknown> = {}) {
  return {
    id: ID,
    invoice_number: 'INV-20261202-001',
    invoice_date: '2026-11-28',
    due_date: '2026-12-05',
    subtotal: 80,
    tax: 0,
    total: 80,
    amount_paid: 0,
    payment_status: 'unpaid',
    payment_method: null,
    paid_at: null,
    notes: null,
    stripe_invoice_id: 'in_texted',
    stripe_invoice_url: 'https://invoice.stripe.com/i/in_texted',
    payment_conflict: null,
    payment_conflict_note: null,
    customers: { name: 'Jane Doe', email: null, phone: '502-555-0100' },
    ...extra,
  }
}

function renderPage() {
  return renderWithProviders(
    <Routes>
      <Route path="/documents/invoices/:id" element={<InvoiceDetail />} />
      <Route path="/documents/invoices" element={<p>Invoice list</p>} />
    </Routes>,
    { route: `/documents/invoices/${ID}` },
  )
}

beforeEach(() => {
  state.invoice = null
  state.invoke = []
  state.writes = []
  state.invokeReply = null
})

describe('InvoiceDetail payment conflict (alc-a3h)', () => {
  it("shows 'Paid twice, refund needed' with the note when the invoice is flagged paid twice", async () => {
    state.invoice = invoice({
      payment_status: 'paid',
      payment_method: 'cash',
      paid_at: '2026-11-28T15:00:00Z',
      amount_paid: 80,
      payment_conflict: 'paid_twice',
      payment_conflict_note:
        '2026-12-02: Stripe invoice in_texted paid $80.00 by card, but this invoice was already paid by cash. Refund needed.',
    })
    renderPage()
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('Paid twice, refund needed')).toBeVisible()
    expect(within(alert).getByText(/Stripe invoice in_texted paid \$80\.00 by card/)).toBeVisible()
    // The cash record is what the page reports as the payment.
    expect(screen.getByText('Cash')).toBeInTheDocument()
  })

  it('shows no conflict message for an invoice without the flag', async () => {
    state.invoice = invoice({ payment_status: 'paid', payment_method: 'cash', amount_paid: 80 })
    renderPage()
    await screen.findByText('INV-20261202-001')
    expect(screen.queryByText('Paid twice, refund needed')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows an underpaid Stripe payment as needing review, not as paid twice', async () => {
    state.invoice = invoice({
      payment_conflict: 'underpaid',
      payment_conflict_note: '2026-12-02: Stripe invoice in_texted paid $79.99, less than the $80.00 total. Not marked paid; review needed.',
    })
    renderPage()
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('Stripe payment below the invoice total, review needed')).toBeVisible()
    expect(screen.queryByText('Paid twice, refund needed')).not.toBeInTheDocument()
  })

  it('alc-0xd: shows a texted link the webhook could not void as needing a void in Stripe, not as paid twice', async () => {
    state.invoice = invoice({
      payment_status: 'paid',
      payment_method: 'credit_card',
      paid_at: '2026-12-02T15:00:00Z',
      amount_paid: 80,
      payment_conflict: 'link_open',
      payment_conflict_note:
        '2026-12-02: Payment pi_app settled this invoice, but its texted Stripe invoice in_texted could not be voided. Void it in Stripe so the customer cannot pay twice.',
    })
    renderPage()
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('Texted payment link still open, void it in Stripe')).toBeVisible()
    expect(within(alert).getByText(/texted Stripe invoice in_texted could not be voided/)).toBeVisible()
    expect(screen.queryByText('Paid twice, refund needed')).not.toBeInTheDocument()
  })
})

describe('InvoiceDetail Mark Paid and Delete when the Stripe void fails (alc-a3h)', () => {
  it('Mark Paid shows the server error and the invoice stays unpaid', async () => {
    const user = userEvent.setup()
    state.invoice = invoice()
    state.invokeReply = { status: 502, body: { error: VOID_FAILED } }
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Mark Paid' }))
    await user.click(screen.getByRole('button', { name: /Cash/ }))

    expect(await screen.findByText(VOID_FAILED)).toBeVisible()
    expect(state.invoke).toEqual([{ name: 'record-payment', body: { invoiceId: ID, paymentMethod: 'cash' } }])
    // The app no longer writes the invoice row itself.
    expect(state.writes).toEqual([])
    // The modal stays open so Stacey can retry.
    expect(screen.getByText('How was this invoice paid?')).toBeVisible()
  })

  it('Mark Paid records the payment through the server and closes when it succeeds', async () => {
    const user = userEvent.setup()
    state.invoice = invoice()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Mark Paid' }))
    await user.click(screen.getByRole('button', { name: /Check/ }))
    await waitFor(() => expect(screen.queryByText('How was this invoice paid?')).not.toBeInTheDocument())
    expect(state.invoke).toEqual([{ name: 'record-payment', body: { invoiceId: ID, paymentMethod: 'check' } }])
    expect(state.writes).toEqual([])
  })

  it('Delete shows the server error and stays on the invoice', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    state.invoice = invoice()
    state.invokeReply = { status: 502, body: { error: VOID_FAILED } }
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Delete' }))

    expect(await screen.findByText(VOID_FAILED)).toBeVisible()
    expect(state.invoke).toEqual([{ name: 'delete-invoice', body: { invoiceId: ID } }])
    expect(state.writes).toEqual([])
    expect(screen.queryByText('Invoice list')).not.toBeInTheDocument()
  })
})

describe('InvoiceDetail after a failed or processing payment (alc-1ev)', () => {
  const ACTIONS = ['Mark Paid', /Text Invoice/, /Collect Payment/] as const

  it("a failed payment shows 'The last payment attempt failed' and every payment action", async () => {
    state.invoice = invoice({ payment_status: 'failed', stripe_payment_status: 'failed' })
    renderPage()
    expect(await screen.findByText('The last payment attempt failed')).toBeVisible()
    for (const name of ACTIONS) expect(screen.getByRole('button', { name })).toBeVisible()
  })

  it('a failed invoice can be marked paid through the server (record-payment), like an unpaid one', async () => {
    const user = userEvent.setup()
    state.invoice = invoice({ payment_status: 'failed', stripe_payment_status: 'failed' })
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Mark Paid' }))
    await user.click(screen.getByRole('button', { name: /Cash/ }))
    await waitFor(() => expect(screen.queryByText('How was this invoice paid?')).not.toBeInTheDocument())
    expect(state.invoke).toEqual([{ name: 'record-payment', body: { invoiceId: ID, paymentMethod: 'cash' } }])
    expect(state.writes).toEqual([])
  })

  it('a failed invoice opens the card / bank payment form from Collect Payment', async () => {
    const user = userEvent.setup()
    state.invoice = invoice({ payment_status: 'failed', stripe_payment_status: 'failed' })
    renderPage()
    await user.click(await screen.findByRole('button', { name: /Collect Payment/ }))
    expect(screen.getByRole('heading', { name: /Payment — INV-20261202-001/ })).toBeVisible()
  })

  it("a processing payment shows 'Bank payment in progress' with '3-5 business days' and no payment actions", async () => {
    state.invoice = invoice({ payment_status: 'processing', stripe_payment_status: 'processing', payment_method: 'ach' })
    renderPage()
    expect(await screen.findByText('Bank payment in progress')).toBeVisible()
    expect(screen.getByText(/3-5 business days/)).toBeVisible()
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.queryByText('The last payment attempt failed')).not.toBeInTheDocument()
  })

  it('an unpaid invoice shows neither banner', async () => {
    state.invoice = invoice()
    renderPage()
    await screen.findByText('INV-20261202-001')
    expect(screen.queryByText('The last payment attempt failed')).not.toBeInTheDocument()
    expect(screen.queryByText('Bank payment in progress')).not.toBeInTheDocument()
    for (const name of ACTIONS) expect(screen.getByRole('button', { name })).toBeVisible()
  })

  it('a paid invoice shows no payment actions', async () => {
    state.invoice = invoice({ payment_status: 'paid', payment_method: 'cash', amount_paid: 80 })
    renderPage()
    await screen.findByText('INV-20261202-001')
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })
})

describe('InvoiceDetail Text Invoice (alc-lwo)', () => {
  it('asks the server for the current link even when one is stored, and texts the link it returns', async () => {
    const user = userEvent.setup()
    // Texted before at another total; the server voids that one and returns a new link.
    state.invoice = invoice()
    const NEW_LINK = 'https://invoice.stripe.com/i/in_new'
    state.invokeReply = { status: 200, body: { success: true, invoiceId: ID, stripe_invoice_id: 'in_new', hosted_invoice_url: NEW_LINK } }
    const clicked: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.href)
    })
    renderPage()

    await user.click(await screen.findByRole('button', { name: /Text Invoice/ }))
    await waitFor(() => expect(clicked).toHaveLength(1))
    expect(state.invoke).toEqual([{ name: 'send-invoice-sms', body: { existingInvoiceId: ID } }])
    expect(decodeURIComponent(clicked[0])).toContain(NEW_LINK)
    expect(decodeURIComponent(clicked[0])).not.toContain('in_texted')
  })
})
