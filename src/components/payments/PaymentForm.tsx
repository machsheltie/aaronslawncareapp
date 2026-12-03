import { useState } from 'react'
import { Elements, PaymentElement, useStripe, useElements } from '@stripe/react-stripe-js'
import type { PaymentIntent, StripeError } from '@stripe/stripe-js'
import { stripePromise } from '@/lib/stripe'
import { api } from '@/lib/api'
import type { InvoiceWithCustomer } from '@/hooks/useInvoices'

export type PaymentMethod = 'card' | 'us_bank_account'

/** The PaymentIntent status Stripe returned once the payment was confirmed (alc-yk8). */
export type PaymentResultStatus = PaymentIntent.Status

type StripeCallbacks = {
  /** Called when Stacey taps Done on the result, with the PaymentIntent status. */
  onSuccess: (status: PaymentResultStatus) => void
  /**
   * The payment was handed to Stripe (Pay pressed). From here money may move even if the popup is
   * closed before Stripe answers, so the parent page must not offer another way to pay (alc-yk8).
   */
  onSubmitted?: () => void
  /** Stripe answered with a PaymentIntent status. Fires even if the popup was closed meanwhile. */
  onResult?: (status: PaymentResultStatus, method: PaymentMethod) => void
  /** Stripe refused or could not confirm the payment; the form shows the error. */
  onFailed?: (error: StripeError) => void
}

export default function PaymentForm({
  invoice,
  onSuccess,
  onSubmitted,
  onResult,
  onFailed,
}: { invoice: InvoiceWithCustomer } & StripeCallbacks) {
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('card')
  const [clientSecret, setClientSecret] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!stripePromise) {
    return (
      <div className="bg-yellow-50 border border-yellow-200 text-yellow-700 px-4 py-3 rounded">
        Stripe is not configured. Add VITE_STRIPE_PUBLISHABLE_KEY to your .env file.
      </div>
    )
  }

  const handleStartPayment = async () => {
    setLoading(true)
    setError(null)
    try {
      const { data, error: fnError } = await api.functions.invoke('create-payment-intent', {
        body: { invoiceId: invoice.id, paymentMethodType: paymentMethod },
      })
      if (fnError) throw fnError
      if (data?.error) throw new Error(data.error)
      setClientSecret(data.clientSecret)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start payment')
    } finally {
      setLoading(false)
    }
  }

  if (!clientSecret) {
    return (
      <div className="space-y-4">
        <div className="bg-gray-50 rounded-lg p-4 border border-gray-200">
          <p className="text-sm text-gray-600 mb-1">Amount Due</p>
          <p className="text-2xl font-bold text-gray-800">${Number(invoice.total).toFixed(2)}</p>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-2">Payment Method</label>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => setPaymentMethod('card')}
              className={`flex-1 py-3 px-4 rounded-lg border-2 text-sm font-medium transition-colors ${
                paymentMethod === 'card'
                  ? 'border-brand-green bg-green-50 text-brand-green'
                  : 'border-gray-200 text-gray-600 hover:border-gray-300'
              }`}
            >
              Credit/Debit Card
            </button>
            <button
              type="button"
              onClick={() => setPaymentMethod('us_bank_account')}
              className={`flex-1 py-3 px-4 rounded-lg border-2 text-sm font-medium transition-colors ${
                paymentMethod === 'us_bank_account'
                  ? 'border-brand-green bg-green-50 text-brand-green'
                  : 'border-gray-200 text-gray-600 hover:border-gray-300'
              }`}
            >
              Bank Account (ACH)
            </button>
          </div>
        </div>

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded text-sm">
            {error}
          </div>
        )}

        <button
          onClick={handleStartPayment}
          disabled={loading}
          className="w-full bg-brand-green text-white py-3 rounded-md font-medium hover:bg-brand-accent transition-colors disabled:opacity-50"
        >
          {loading ? 'Setting up...' : 'Continue to Payment'}
        </button>
      </div>
    )
  }

  return (
    <Elements
      stripe={stripePromise}
      options={{
        clientSecret,
        appearance: {
          theme: 'stripe',
          variables: { colorPrimary: '#2D5016' },
        },
      }}
    >
      <CheckoutForm
        amount={Number(invoice.total)}
        method={paymentMethod}
        returnUrl={`${window.location.origin}/documents/invoices/${invoice.id}`}
        onSuccess={onSuccess}
        onSubmitted={onSubmitted}
        onResult={onResult}
        onFailed={onFailed}
        onBack={() => setClientSecret(null)}
      />
    </Elements>
  )
}

function CheckoutForm({
  amount,
  method,
  returnUrl,
  onSuccess,
  onSubmitted,
  onResult,
  onFailed,
  onBack,
}: {
  amount: number
  method: PaymentMethod
  returnUrl: string
  onBack: () => void
} & StripeCallbacks) {
  const stripe = useStripe()
  const elements = useElements()
  const [processing, setProcessing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<PaymentResultStatus | null>(null)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!stripe || !elements) return

    setProcessing(true)
    setError(null)
    onSubmitted?.()

    // A redirect-based method leaves the app here and Stripe sends the browser back to this
    // invoice's page (alc-yk8: it used to be /invoices, which the app has no route for).
    const { error: submitError, paymentIntent } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: returnUrl },
      redirect: 'if_required',
    })

    if (submitError) {
      setError(submitError.message ?? 'Payment failed')
      setProcessing(false)
      onFailed?.(submitError)
      return
    }
    // alc-yk8: what Stripe says happened decides the message. The popup stays open until Done,
    // so a card charge, a bank debit that takes days, and a bank account still to be verified
    // never all look like the same silent close.
    setResult(paymentIntent.status)
    onResult?.(paymentIntent.status, method)
  }

  if (result) {
    return <PaymentResult status={result} method={method} amount={amount} onDone={() => onSuccess(result)} />
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="bg-gray-50 rounded-lg p-4 border border-gray-200">
        <p className="text-sm text-gray-600 mb-1">Paying</p>
        <p className="text-2xl font-bold text-gray-800">${amount.toFixed(2)}</p>
      </div>

      <PaymentElement />

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded text-sm">
          {error}
        </div>
      )}

      <div className="flex gap-3">
        <button
          type="submit"
          disabled={!stripe || processing}
          className="flex-1 bg-brand-green text-white py-3 rounded-md font-medium hover:bg-brand-accent transition-colors disabled:opacity-50"
        >
          {processing ? 'Processing...' : `Pay $${amount.toFixed(2)}`}
        </button>
        <button
          type="button"
          onClick={onBack}
          className="px-4 py-3 border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50 transition-colors"
        >
          Back
        </button>
      </div>
    </form>
  )
}

const RESULT_COPY: Partial<Record<PaymentResultStatus, { title: string; body: string; tone: 'ok' | 'wait' }>> = {
  succeeded: {
    title: 'Payment received',
    body: 'The payment went through. The invoice changes to Paid as soon as Stripe confirms it, usually within a few seconds.',
    tone: 'ok',
  },
  processing: {
    title: 'Bank payment submitted',
    body: 'A bank payment takes 3-5 business days to clear. The invoice shows Processing until then, and changes to Paid on its own when it clears.',
    tone: 'wait',
  },
  requires_action: {
    title: 'Bank account not verified yet',
    body: 'The customer needs to verify their bank account before this payment can go through. Stripe emails them how to confirm two small deposits, which arrive in 1-2 business days. Nothing is taken from the account until they do.',
    tone: 'wait',
  },
}

// alc-mf0: a card Stripe asks to confirm again (not a bank account) must not talk about the bank.
const CARD_ACTION_COPY = {
  title: 'Card needs another step',
  body: "The card issuer asked for one more confirmation before this payment can go through. Nothing is charged until it is done, and the invoice stays Unpaid. Check the invoice before taking another payment.",
  tone: 'wait' as const,
}

function PaymentResult({
  status,
  method,
  amount,
  onDone,
}: {
  status: PaymentResultStatus
  method: PaymentMethod
  amount: number
  onDone: () => void
}) {
  const copy = (status === 'requires_action' && method === 'card' ? CARD_ACTION_COPY : RESULT_COPY[status]) ?? {
    title: 'Payment sent to Stripe',
    body: `Stripe reported the payment as "${status.replace(/_/g, ' ')}". Check the invoice before taking another payment.`,
    tone: 'wait' as const,
  }
  const box = copy.tone === 'ok' ? 'bg-green-50 border-green-200' : 'bg-yellow-50 border-yellow-200'
  const titleColor = copy.tone === 'ok' ? 'text-green-800' : 'text-yellow-900'
  const bodyColor = copy.tone === 'ok' ? 'text-green-700' : 'text-yellow-800'
  return (
    <div className="space-y-4">
      <div role="status" className={`rounded-lg border px-4 py-3 ${box}`}>
        <p className={`font-semibold ${titleColor}`}>{copy.title}</p>
        <p className={`mt-1 text-lg font-bold ${titleColor}`}>${amount.toFixed(2)}</p>
        <p className={`mt-1 text-sm ${bodyColor}`}>{copy.body}</p>
      </div>
      <button
        type="button"
        onClick={onDone}
        autoFocus
        className="w-full bg-brand-green text-white py-3 rounded-md font-medium hover:bg-brand-accent transition-colors"
      >
        Done
      </button>
    </div>
  )
}
