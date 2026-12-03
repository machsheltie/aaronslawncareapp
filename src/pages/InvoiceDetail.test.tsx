import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Routes, Route } from 'react-router-dom'
import type { ReactNode } from 'react'

// alc-a3h: the invoice page shows a Stripe payment that arrived for a settled invoice, and Mark Paid
// / Delete show the server's error when the texted Stripe invoice cannot be voided.

const ID = '22222222-2222-4222-8222-222222222222'
const VOID_FAILED = 'Could not cancel the payment link texted for this invoice, so nothing was changed. Please try again.'

const state = vi.hoisted(() => ({
  invoice: null as Record<string, unknown> | null,
  invoke: [] as Array<{ name: string; body: unknown }>,
  writes: [] as string[],
  invokeReply: null as null | { status: number; body: unknown },
  // alc-yk8: each invoice read takes the next queued row (the last one repeats), and is counted.
  invoiceQueue: [] as Array<Record<string, unknown>>,
  invoiceReads: 0,
  confirmResult: {} as Record<string, unknown>,
  // alc-yk8 round 2: when set, confirmPayment waits for it (Stripe still processing).
  confirmGate: null as null | Promise<void>,
  // alc-dfl: what the server does to the invoice on a successful call (the page then refetches it).
  onInvoke: null as null | ((name: string, body: unknown) => void),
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
    b.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => {
      if (table === 'invoices') {
        state.invoiceReads++
        if (state.invoiceQueue.length > 1) state.invoice = state.invoiceQueue.shift()!
        else if (state.invoiceQueue.length === 1) state.invoice = state.invoiceQueue[0]
      }
      return Promise.resolve({ data: table === 'invoices' ? state.invoice : null, error: null }).then(ok, bad)
    }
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
          state.onInvoke?.(name, opts.body)
          return { data: reply.body, error: null }
        },
      },
    },
  }
})
vi.mock('@/lib/stripe', () => ({ stripePromise: Promise.resolve({}) }))
// alc-yk8: the real Stripe bindings load Stripe.js from the network. confirmPayment resolves with
// what Stripe documents for the outcome under test.
vi.mock('@stripe/react-stripe-js', () => ({
  Elements: ({ children }: { children: ReactNode }) => <>{children}</>,
  PaymentElement: () => <div data-testid="payment-element" />,
  useStripe: () => ({
    confirmPayment: async () => {
      if (state.confirmGate) await state.confirmGate
      return state.confirmResult
    },
  }),
  useElements: () => ({}),
}))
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
  state.invoiceQueue = []
  state.invoiceReads = 0
  state.confirmResult = {}
  state.confirmGate = null
  state.onInvoke = null
})

afterEach(() => {
  vi.useRealTimers()
})

describe('InvoiceDetail underpaid invoice: record the rest in cash (alc-dfl)', () => {
  const UNDERPAID = {
    amount_paid: 50,
    payment_conflict: 'underpaid',
    payment_conflict_note: '2026-12-02: Stripe invoice in_texted paid $50.00, less than the $80.00 total. Not marked paid; review needed.',
  }

  it('Mark Paid shows what Stripe collected and the remaining balance, records it as cash, and the invoice becomes paid in full', async () => {
    const user = userEvent.setup()
    state.invoice = invoice(UNDERPAID)
    // The server's record-payment: amount_paid becomes the total and the underpaid flag clears.
    state.onInvoke = (name) => {
      if (name !== 'record-payment') return
      state.invoice = invoice({
        payment_status: 'paid',
        payment_method: 'cash',
        paid_at: '2026-12-02T15:00:00Z',
        amount_paid: 80,
        payment_conflict: null,
        payment_conflict_note: `${UNDERPAID.payment_conflict_note}\n2026-12-02: Remaining $30.00 paid by cash. With $50.00 paid through Stripe, the $80.00 total is paid.`,
      })
    }
    renderPage()
    // Before: $50.00 paid of $80.00.
    expect(await screen.findByText('$50.00')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Mark Paid' }))
    expect(screen.getByText('How was this invoice paid?')).toBeVisible()
    expect(screen.getByText(/\$50\.00 of the \$80\.00 total was already paid through Stripe/)).toBeVisible()
    expect(screen.getByText(/Remaining balance: \$30\.00/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Cash/ }))

    await waitFor(() => expect(screen.queryByText('How was this invoice paid?')).not.toBeInTheDocument())
    expect(state.invoke).toEqual([{ name: 'record-payment', body: { invoiceId: ID, paymentMethod: 'cash' } }])
    // After: paid, and the amount paid is the whole total.
    expect(await screen.findByText('Paid')).toBeVisible()
    expect(screen.getByText('Amount Paid').nextElementSibling).toHaveTextContent('$80.00')
    expect(screen.queryByText('Stripe payment below the invoice total, review needed')).not.toBeInTheDocument()
    expect(state.writes).toEqual([])
  })

  it('an invoice part paid through Stripe offers Mark Paid only, not Text Invoice or Collect Payment for the full total', async () => {
    state.invoice = invoice(UNDERPAID)
    renderPage()
    expect(await screen.findByRole('button', { name: 'Mark Paid' })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Text Invoice/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Collect Payment/ })).not.toBeInTheDocument()
  })

  it('Mark Paid on an invoice with nothing paid yet shows no remaining-balance line', async () => {
    const user = userEvent.setup()
    state.invoice = invoice()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Mark Paid' }))
    expect(screen.queryByText(/Remaining balance/)).not.toBeInTheDocument()
  })
})

describe("InvoiceDetail 'Refund recorded' (alc-dfl)", () => {
  const PAID_TWICE = {
    payment_status: 'paid',
    payment_method: 'cash',
    paid_at: '2026-11-28T15:00:00Z',
    amount_paid: 80,
    payment_conflict: 'paid_twice',
    payment_conflict_note: '2026-12-02: Stripe invoice in_texted paid $80.00 by card, but this invoice was already paid by cash. Refund needed.',
  }

  it('records the refund with a note through the server, and the paid-twice banner goes away', async () => {
    const user = userEvent.setup()
    state.invoice = invoice(PAID_TWICE)
    state.onInvoke = (name, body) => {
      if (name !== 'record-refund') return
      state.invoice = invoice({
        ...PAID_TWICE,
        payment_conflict: null,
        payment_conflict_note: `${PAID_TWICE.payment_conflict_note}\n2026-12-02: Refund recorded. ${(body as { note: string }).note}`,
      })
    }
    renderPage()
    const alert = await screen.findByRole('alert')
    await user.click(within(alert).getByRole('button', { name: 'Refund recorded' }))
    await user.type(within(alert).getByLabelText(/How was it refunded/), 'Refunded the card payment in Stripe')
    await user.click(within(alert).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByText('Paid twice, refund needed')).not.toBeInTheDocument())
    expect(state.invoke).toEqual([{ name: 'record-refund', body: { invoiceId: ID, note: 'Refunded the card payment in Stripe' } }])
    expect(state.writes).toEqual([])
  })

  it("shows the server's error and keeps the banner when the refund cannot be recorded", async () => {
    const user = userEvent.setup()
    state.invoice = invoice(PAID_TWICE)
    state.invokeReply = { status: 409, body: { error: 'This invoice is not flagged as paid twice, so there is no refund to record.' } }
    renderPage()
    const alert = await screen.findByRole('alert')
    await user.click(within(alert).getByRole('button', { name: 'Refund recorded' }))
    await user.click(within(alert).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('This invoice is not flagged as paid twice, so there is no refund to record.')).toBeVisible()
    expect(screen.getByText('Paid twice, refund needed')).toBeVisible()
    expect(state.invoke).toEqual([{ name: 'record-refund', body: { invoiceId: ID, note: '' } }])
  })

  it('Cancel closes the form without calling the server', async () => {
    const user = userEvent.setup()
    state.invoice = invoice(PAID_TWICE)
    renderPage()
    const alert = await screen.findByRole('alert')
    await user.click(within(alert).getByRole('button', { name: 'Refund recorded' }))
    await user.click(within(alert).getByRole('button', { name: 'Cancel' }))
    expect(within(alert).queryByLabelText(/How was it refunded/)).not.toBeInTheDocument()
    expect(state.invoke).toEqual([])
  })

  it('offers no Refund recorded action for an underpaid or open-link flag', async () => {
    for (const flag of ['underpaid', 'link_open']) {
      state.invoice = invoice({ payment_conflict: flag, payment_conflict_note: 'x' })
      const { unmount } = renderPage()
      await screen.findByRole('alert')
      expect(screen.queryByRole('button', { name: 'Refund recorded' })).not.toBeInTheDocument()
      unmount()
    }
  })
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

describe('InvoiceDetail after a card or bank payment in the app (alc-yk8)', () => {
  const ACTIONS = ['Mark Paid', /Text Invoice/, /Collect Payment/] as const
  // alc-mf0: while a payment waits on the customer (bank verification, card step) the server still
  // takes cash when Stripe has nothing in flight, and refuses with an explanation when it has. So
  // Mark Paid stays reachable; only the ways to start another charge go.
  const CHARGE_ACTIONS = [/Text Invoice/, /Collect Payment/] as const
  const CONFIRMING = 'Confirming payment…'

  // Real timers while the form is filled in; fake ones from the moment the result is dismissed,
  // so the 3 s polls and the 60 s limit can be stepped through.
  async function payInApp(status: string, close: 'Done' | 'Close' = 'Done', method: 'card' | 'bank' = 'card') {
    const user = userEvent.setup()
    state.confirmResult = { paymentIntent: { id: 'pi_app', status } }
    state.invokeReply = { status: 200, body: { clientSecret: 'pi_app_secret_test' } }
    const rendered = renderPage()
    await user.click(await screen.findByRole('button', { name: /Collect Payment/ }))
    if (method === 'bank') await user.click(screen.getByRole('button', { name: 'Bank Account (ACH)' }))
    await user.click(screen.getByRole('button', { name: 'Continue to Payment' }))
    await user.click(await screen.findByRole('button', { name: 'Pay $80.00' }))
    await screen.findByRole('button', { name: 'Done' })
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: close }))
    return rendered
  }
  // react-query hands a poll's result to React through setTimeout(cb, 0), which the fake clock
  // runs 1 ms later when it is set during a tick. Step a few extra milliseconds after each advance
  // so that result renders (a few ms against 3 s polls and the 60 s limit).
  const tick = async (ms: number) => {
    await act(() => vi.advanceTimersByTimeAsync(ms))
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(1))
  }

  it("polls every 3 s showing 'Confirming payment…' with no payment actions, then shows Paid and stops at 3 fetches", async () => {
    state.invoiceQueue = [invoice(), invoice(), invoice({ payment_status: 'paid', payment_method: 'credit_card', amount_paid: 80 })]
    await payInApp('succeeded')
    expect(state.invoiceReads).toBe(1)

    // The modal is gone and the page says Stripe is confirming; nothing can be paid twice meanwhile.
    expect(screen.queryByRole('heading', { name: /Payment — / })).not.toBeInTheDocument()
    expect(screen.getByText(CONFIRMING)).toBeVisible()
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    await tick(3000)
    expect(state.invoiceReads).toBe(2)
    expect(screen.getByText(CONFIRMING)).toBeVisible()
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    await tick(3000)
    expect(state.invoiceReads).toBe(3)
    expect(screen.getByText('Paid')).toBeVisible()
    expect(screen.queryByText('Unpaid')).not.toBeInTheDocument()
    expect(screen.queryByText(CONFIRMING)).not.toBeInTheDocument()

    await tick(30_000)
    expect(state.invoiceReads).toBe(3)
  })

  it('once Stripe confirms, the cached invoice list is marked stale so it shows Paid too, without refetching this page again', async () => {
    state.invoiceQueue = [invoice(), invoice({ payment_status: 'paid', payment_method: 'credit_card', amount_paid: 80 })]
    const { queryClient } = await payInApp('succeeded')
    // The invoice list as cached before the payment (the app keeps it fresh for 5 minutes).
    const LIST_KEY = ['invoices', { status: undefined }]
    queryClient.setQueryData(LIST_KEY, [invoice()])
    expect(queryClient.getQueryState(LIST_KEY)?.isInvalidated).toBe(false)

    await tick(3000)
    expect(screen.getByText('Paid')).toBeVisible()
    expect(queryClient.getQueryState(LIST_KEY)?.isInvalidated).toBe(true)
    await tick(30_000)
    expect(state.invoiceReads).toBe(2)
  })

  it("after 60 s still unpaid, says 'Stripe is still confirming this payment', advises against Mark Paid, and stops polling", async () => {
    state.invoiceQueue = [invoice()]
    await payInApp('succeeded')

    await tick(30_000)
    expect(state.invoiceReads).toBeGreaterThan(5)
    expect(screen.getByText(CONFIRMING)).toBeVisible()

    await tick(30_000)
    const reads = state.invoiceReads
    expect(screen.getByText('Stripe is still confirming this payment')).toBeVisible()
    expect(screen.getByText(/Don.t mark it paid by hand/)).toBeVisible()
    expect(screen.queryByText(CONFIRMING)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark Paid' })).not.toBeInTheDocument()

    await tick(60_000)
    expect(state.invoiceReads).toBe(reads)
  })

  it('a bank payment: polling ends when the webhook marks it processing, and the 3-5 day notice shows', async () => {
    state.invoiceQueue = [invoice(), invoice({ payment_status: 'processing', stripe_payment_status: 'processing' })]
    await payInApp('processing')
    expect(screen.getByText(CONFIRMING)).toBeVisible()

    await tick(3000)
    expect(state.invoiceReads).toBe(2)
    expect(screen.getByText('Bank payment in progress')).toBeVisible()
    expect(screen.queryByText(CONFIRMING)).not.toBeInTheDocument()

    await tick(30_000)
    expect(state.invoiceReads).toBe(2)
  })

  it('alc-1ev finding: after paying a failed invoice, the failed banner and Mark Paid are hidden while Stripe confirms', async () => {
    // create-payment-intent resets stripe_payment_status to the new intent's status (alc-mf0).
    const failed = invoice({ payment_status: 'failed', stripe_payment_status: 'failed' })
    const retrying = invoice({ payment_status: 'failed', stripe_payment_status: 'requires_payment_method' })
    state.invoiceQueue = [failed, retrying, invoice({ payment_status: 'paid', payment_method: 'credit_card', amount_paid: 80 })]
    await payInApp('succeeded')

    expect(screen.getByText(CONFIRMING)).toBeVisible()
    expect(screen.queryByText('The last payment attempt failed')).not.toBeInTheDocument()
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    await tick(3000)
    expect(screen.queryByText('The last payment attempt failed')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark Paid' })).not.toBeInTheDocument()

    await tick(3000)
    expect(screen.getByText('Paid')).toBeVisible()
  })

  it('once the webhook has moved the invoice on, a later failure shows the failed banner and actions again', async () => {
    const processing = invoice({ payment_status: 'processing', stripe_payment_status: 'processing' })
    state.invoiceQueue = [invoice(), processing]
    const { queryClient } = await payInApp('processing')
    await tick(3000)
    expect(screen.getByText('Bank payment in progress')).toBeVisible()

    // Days later in the same session the bank returns the debit and the webhook marks it failed.
    state.invoiceQueue = [invoice({ payment_status: 'failed', stripe_payment_status: 'failed' })]
    await act(() => queryClient.invalidateQueries({ queryKey: ['invoices'] }))
    await tick(0)
    expect(screen.getByText('The last payment attempt failed')).toBeVisible()
    expect(screen.queryByText(CONFIRMING)).not.toBeInTheDocument()
    expect(screen.queryByText('Stripe is still confirming this payment')).not.toBeInTheDocument()
    for (const name of ACTIONS) expect(screen.getByRole('button', { name })).toBeVisible()
  })

  it('closing the popup with × after the result also waits for Stripe instead of showing Mark Paid', async () => {
    state.invoiceQueue = [invoice()]
    await payInApp('succeeded', 'Close')
    expect(screen.getByText(CONFIRMING)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Mark Paid' })).not.toBeInTheDocument()
  })

  it('a bank account awaiting verification says the customer needs to verify, hides the payment actions and does not poll', async () => {
    state.invoiceQueue = [invoice()]
    await payInApp('requires_action', 'Done', 'bank')

    expect(screen.getByText(/needs to verify/)).toBeVisible()
    expect(screen.queryByText(CONFIRMING)).not.toBeInTheDocument()
    for (const name of CHARGE_ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark Paid' })).toBeVisible()

    await tick(30_000)
    expect(state.invoiceReads).toBe(1)
  })

  // alc-yk8 round 2: Stacey closes the popup with × while Stripe is still processing the charge.
  async function closeWhileProcessing(result: Record<string, unknown>, method: 'card' | 'bank' = 'card') {
    const user = userEvent.setup()
    let release!: () => void
    state.confirmGate = new Promise<void>((r) => (release = r))
    state.confirmResult = result
    state.invokeReply = { status: 200, body: { clientSecret: 'pi_app_secret_test' } }
    renderPage()
    await user.click(await screen.findByRole('button', { name: /Collect Payment/ }))
    if (method === 'bank') await user.click(screen.getByRole('button', { name: 'Bank Account (ACH)' }))
    await user.click(screen.getByRole('button', { name: 'Continue to Payment' }))
    await user.click(await screen.findByRole('button', { name: 'Pay $80.00' }))
    await screen.findByRole('button', { name: 'Processing...' })
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    return async () => {
      await act(async () => release())
      await tick(0)
    }
  }

  it('round 2: × while Stripe is processing a charge that then succeeds: the page confirms and polls, with no Mark Paid or Collect Payment', async () => {
    state.invoiceQueue = [invoice(), invoice(), invoice({ payment_status: 'paid', payment_method: 'credit_card', amount_paid: 80 })]
    const stripeAnswers = await closeWhileProcessing({ paymentIntent: { id: 'pi_app', status: 'succeeded' } })

    // The popup is gone, the charge is still in flight: no second way to take or record a payment.
    expect(screen.queryByRole('heading', { name: /Payment — / })).not.toBeInTheDocument()
    expect(screen.getByText(CONFIRMING)).toBeVisible()
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    await stripeAnswers()
    expect(screen.getByText(CONFIRMING)).toBeVisible()
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    await tick(3000)
    expect(state.invoiceReads).toBe(2)
    expect(screen.queryByRole('button', { name: 'Mark Paid' })).not.toBeInTheDocument()
    await tick(3000)
    expect(state.invoiceReads).toBe(3)
    expect(screen.getByText('Paid')).toBeVisible()
    await tick(30_000)
    expect(state.invoiceReads).toBe(3)
  })

  it('round 2: × while processing, then Stripe declines the card: no money moved, so the payment actions come back', async () => {
    state.invoiceQueue = [invoice()]
    const stripeAnswers = await closeWhileProcessing({ error: { type: 'card_error', message: 'Your card was declined.' } })
    expect(screen.getByText(CONFIRMING)).toBeVisible()

    await stripeAnswers()
    expect(screen.queryByText(CONFIRMING)).not.toBeInTheDocument()
    for (const name of ACTIONS) expect(screen.getByRole('button', { name })).toBeVisible()
  })

  it('round 2: × while processing, then Stripe says the bank account needs verifying: the verification notice shows', async () => {
    state.invoiceQueue = [invoice()]
    const stripeAnswers = await closeWhileProcessing({ paymentIntent: { id: 'pi_app', status: 'requires_action' } }, 'bank')
    await stripeAnswers()
    expect(screen.getByText(/needs to verify/)).toBeVisible()
    for (const name of CHARGE_ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark Paid' })).toBeVisible()
  })

  it('alc-mf0 (1): a card that needs another step says so on the page, without bank account wording', async () => {
    state.invoiceQueue = [invoice()]
    await payInApp('requires_action', 'Done', 'card')
    const notice = screen.getByText(/card needs another step/i).closest('[role="status"]')!
    expect(notice).toBeVisible()
    expect(notice.textContent).not.toMatch(/bank/i)
    // alc-mf0 round 2: a card left at its extra step must not leave the page with no way out.
    for (const name of CHARGE_ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark Paid' })).toBeVisible()
  })

  it("alc-mf0 (2): the webhook marks the invoice failed while the page is confirming: the poll stops and the failure shows, not 'Confirming payment'", async () => {
    state.invoiceQueue = [invoice(), invoice({ payment_status: 'failed', stripe_payment_status: 'failed' })]
    await payInApp('succeeded')
    expect(screen.getByText(CONFIRMING)).toBeVisible()

    await tick(3000)
    expect(screen.getByText('The last payment attempt failed')).toBeVisible()
    expect(screen.queryByText(CONFIRMING)).not.toBeInTheDocument()
    for (const name of ACTIONS) expect(screen.getByRole('button', { name })).toBeVisible()
    const reads = state.invoiceReads
    await tick(30_000)
    expect(state.invoiceReads).toBe(reads)
  })

  it('round 2: while the popup shows the result, the payment actions on the page are already gone', async () => {
    const user = userEvent.setup()
    state.invoice = invoice()
    state.confirmResult = { paymentIntent: { id: 'pi_app', status: 'succeeded' } }
    state.invokeReply = { status: 200, body: { clientSecret: 'pi_app_secret_test' } }
    renderPage()
    await user.click(await screen.findByRole('button', { name: /Collect Payment/ }))
    await user.click(screen.getByRole('button', { name: 'Continue to Payment' }))
    await user.click(await screen.findByRole('button', { name: 'Pay $80.00' }))
    await screen.findByRole('button', { name: 'Done' })
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })
})

describe('InvoiceDetail reloaded during bank verification (alc-mf0 3)', () => {
  const ACTIONS = ['Mark Paid', /Text Invoice/, /Collect Payment/] as const
  const CHARGE_ACTIONS = [/Text Invoice/, /Collect Payment/] as const

  it('an unpaid invoice whose bank payment awaits verification shows the notice and offers no payment action, with no polling', async () => {
    state.invoice = invoice({ stripe_payment_status: 'requires_action' })
    renderPage()
    expect(await screen.findByText(/needs to verify/)).toBeVisible()
    for (const name of CHARGE_ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark Paid' })).toBeVisible()
    expect(state.invoiceReads).toBe(1)
  })

  it('a failed invoice whose retried bank payment awaits verification also hides the actions and the failed banner', async () => {
    state.invoice = invoice({ payment_status: 'failed', stripe_payment_status: 'requires_action' })
    renderPage()
    expect(await screen.findByText(/needs to verify/)).toBeVisible()
    expect(screen.queryByText('The last payment attempt failed')).not.toBeInTheDocument()
    for (const name of CHARGE_ACTIONS) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark Paid' })).toBeVisible()
  })

  it("alc-mf0 round 3: Text Invoice refused by the server (a bank payment is open at Stripe) shows its reason, and Mark Paid stays", async () => {
    // The live webhook has not stored the wait, so the page still offers Text Invoice.
    state.invoice = invoice()
    const reason = 'A bank payment for this invoice is waiting for the customer to verify their bank account. Wait for them to verify it, or cancel the pending payment in the Stripe dashboard before texting a new link (this app cannot cancel it). Nothing was sent.'
    state.invokeReply = { status: 409, body: { error: reason } }
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: /Text Invoice/ }))
    expect(await screen.findByText(reason)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Mark Paid' })).toBeVisible()
  })

  it('a canceled bank payment (stripe_payment_status canceled) gives every payment action back', async () => {
    state.invoice = invoice({ stripe_payment_status: 'canceled' })
    renderPage()
    for (const name of ACTIONS) expect(await screen.findByRole('button', { name })).toBeVisible()
    expect(screen.queryByText(/needs to verify/)).not.toBeInTheDocument()
  })

  it('an unpaid invoice with an intent that was only created still offers every action', async () => {
    state.invoice = invoice({ stripe_payment_status: 'requires_payment_method' })
    renderPage()
    for (const name of ACTIONS) expect(await screen.findByRole('button', { name })).toBeVisible()
    expect(screen.queryByText(/needs to verify/)).not.toBeInTheDocument()
  })
})
