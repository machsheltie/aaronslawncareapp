import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'

// alc-yk8: after Stripe confirms a card or bank payment, the form shows what happened and waits
// for Done. It used to call onSuccess (which closes the modal) for every outcome, with no message.

const ID = '33333333-3333-4333-8333-333333333333'

const state = vi.hoisted(() => ({
  confirmCalls: [] as Array<Record<string, unknown>>,
  confirmResult: {} as Record<string, unknown>,
  invoke: [] as Array<{ name: string; body: unknown }>,
}))

// Stripe's React bindings: the real ones load Stripe.js from the network. Only confirmPayment
// matters here; the result is what Stripe documents for each outcome.
vi.mock('@stripe/react-stripe-js', () => ({
  Elements: ({ children }: { children: ReactNode }) => <>{children}</>,
  PaymentElement: () => <div data-testid="payment-element" />,
  useStripe: () => ({
    confirmPayment: async (opts: Record<string, unknown>) => {
      state.confirmCalls.push(opts)
      return state.confirmResult
    },
  }),
  useElements: () => ({ elements: true }),
}))
vi.mock('@/lib/stripe', () => ({ stripePromise: Promise.resolve({}) }))
vi.mock('@/lib/api', () => ({
  api: {
    functions: {
      invoke: async (name: string, opts: { body?: unknown } = {}) => {
        state.invoke.push({ name, body: opts.body })
        return { data: { clientSecret: 'pi_test_secret_abc' }, error: null }
      },
    },
  },
}))

import PaymentForm from '@/components/payments/PaymentForm'
import type { InvoiceWithCustomer } from '@/hooks/useInvoices'

const invoice = {
  id: ID,
  invoice_number: 'INV-20261202-007',
  total: 80,
  payment_status: 'unpaid',
  customers: { name: 'Jane Doe', email: null, phone: null },
} as unknown as InvoiceWithCustomer

function renderForm() {
  const done: unknown[][] = []
  render(<PaymentForm invoice={invoice} onSuccess={(...args: unknown[]) => done.push(args)} />)
  return done
}

async function pay(user: ReturnType<typeof userEvent.setup>, method: 'card' | 'bank' = 'card') {
  if (method === 'bank') await user.click(screen.getByRole('button', { name: 'Bank Account (ACH)' }))
  await user.click(screen.getByRole('button', { name: 'Continue to Payment' }))
  await user.click(await screen.findByRole('button', { name: 'Pay $80.00' }))
}

beforeEach(() => {
  state.confirmCalls = []
  state.confirmResult = {}
  state.invoke = []
})

describe('PaymentForm result step (alc-yk8)', () => {
  it("a card payment that succeeded shows 'Payment received' and waits for Done, then reports 'succeeded'", async () => {
    const user = userEvent.setup()
    state.confirmResult = { paymentIntent: { id: 'pi_1', status: 'succeeded' } }
    const done = renderForm()
    await pay(user)

    expect(await screen.findByText('Payment received')).toBeVisible()
    // The modal must not close on its own: Stacey has to see the result first.
    expect(done).toEqual([])
    expect(screen.queryByRole('button', { name: /^Pay / })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(done).toEqual([['succeeded']])
  })

  it("a bank payment still processing shows 'Bank payment submitted' with '3-5 business days', then reports 'processing'", async () => {
    const user = userEvent.setup()
    state.confirmResult = { paymentIntent: { id: 'pi_2', status: 'processing' } }
    const done = renderForm()
    await pay(user)

    expect(await screen.findByText('Bank payment submitted')).toBeVisible()
    expect(screen.getByText(/3-5 business days/)).toBeVisible()
    expect(screen.queryByText('Payment received')).not.toBeInTheDocument()
    expect(done).toEqual([])

    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(done).toEqual([['processing']])
  })

  it("a bank account waiting on microdeposits says the customer 'needs to verify', then reports 'requires_action'", async () => {
    const user = userEvent.setup()
    state.confirmResult = {
      paymentIntent: { id: 'pi_3', status: 'requires_action', next_action: { type: 'verify_with_microdeposits' } },
    }
    const done = renderForm()
    await pay(user, 'bank')

    expect(await screen.findByText(/needs to verify/)).toBeVisible()
    expect(screen.queryByText('Payment received')).not.toBeInTheDocument()
    expect(screen.queryByText('Bank payment submitted')).not.toBeInTheDocument()
    expect(done).toEqual([])

    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(done).toEqual([['requires_action']])
  })

  it('alc-mf0: a card that needs another step says so, with no bank account wording, then reports requires_action', async () => {
    const user = userEvent.setup()
    state.confirmResult = { paymentIntent: { id: 'pi_4', status: 'requires_action', next_action: { type: 'use_stripe_sdk' } } }
    const done = renderForm()
    await pay(user, 'card')

    expect(await screen.findByText('Card needs another step')).toBeVisible()
    expect(document.body.textContent).not.toMatch(/bank/i)
    expect(screen.queryByText('Bank account not verified yet')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(done).toEqual([['requires_action']])
  })

  it('a declined payment shows the Stripe error, keeps the form open and never reports success', async () => {
    const user = userEvent.setup()
    state.confirmResult = { error: { type: 'card_error', message: 'Your card was declined.' } }
    const done = renderForm()
    await pay(user)

    expect(await screen.findByText('Your card was declined.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Pay $80.00' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument()
    expect(done).toEqual([])
  })

  it('sends Stripe a return_url that is the invoice page, which the app routes', async () => {
    const user = userEvent.setup()
    state.confirmResult = { paymentIntent: { id: 'pi_1', status: 'succeeded' } }
    renderForm()
    await pay(user)

    await waitFor(() => expect(state.confirmCalls).toHaveLength(1))
    const call = state.confirmCalls[0] as { confirmParams: { return_url: string }; redirect: string }
    expect(call.confirmParams.return_url).toBe(`${window.location.origin}/documents/invoices/${ID}`)
    expect(call.redirect).toBe('if_required')
    expect(state.invoke).toEqual([
      { name: 'create-payment-intent', body: { invoiceId: ID, paymentMethodType: 'card' } },
    ])
  })

  // alc-yk8 round 2: the parent page has to know a charge is in flight even if the popup closes.
  it('tells the parent the payment was submitted before Stripe answers, then the result', async () => {
    const user = userEvent.setup()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const events: unknown[][] = []
    const stripeResult = { paymentIntent: { id: 'pi_1', status: 'processing' } }
    // Stripe's answer is held until the test releases it (the mocked confirmPayment returns this
    // thenable, which async code adopts).
    state.confirmResult = { then: (ok: (v: unknown) => void) => gate.then(() => ok(stripeResult)) }
    // 'submitted' records how many confirmPayment calls had happened: it must fire before Stripe is asked.
    const confirmCalls = state.confirmCalls
    render(
      <PaymentForm
        invoice={invoice}
        onSuccess={(...a: unknown[]) => events.push(['success', ...a])}
        onSubmitted={() => events.push(['submitted', confirmCalls.length])}
        onResult={(...a: unknown[]) => events.push(['result', ...a])}
        onFailed={(...a: unknown[]) => events.push(['failed', ...a])}
      />,
    )
    await pay(user)
    await waitFor(() => expect(events).toEqual([['submitted', 0]]))
    release()
    expect(await screen.findByText('Bank payment submitted')).toBeVisible()
    expect(events).toEqual([['submitted', 0], ['result', 'processing', 'card']])
  })

  it('tells the parent when Stripe refuses the payment, with the Stripe error', async () => {
    const user = userEvent.setup()
    const events: unknown[][] = []
    const declined = { type: 'card_error', message: 'Your card was declined.' }
    state.confirmResult = { error: declined }
    render(
      <PaymentForm
        invoice={invoice}
        onSuccess={(...a: unknown[]) => events.push(['success', ...a])}
        onSubmitted={() => events.push(['submitted'])}
        onFailed={(...a: unknown[]) => events.push(['failed', ...a])}
      />,
    )
    await pay(user)
    expect(await screen.findByText('Your card was declined.')).toBeVisible()
    expect(events).toEqual([['submitted'], ['failed', declined]])
  })
})
