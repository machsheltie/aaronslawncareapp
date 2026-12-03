import { useEffect, useRef, useState } from 'react'
import { Link, useParams, useNavigate } from 'react-router-dom'
import { useInvoice, useDeleteInvoice, useCreateStripeInvoice, useRecordRefund, PAYMENT_STATUS_OPTIONS } from '@/hooks/useInvoices'
import PaymentForm, { type PaymentMethod, type PaymentResultStatus } from '@/components/payments/PaymentForm'
import MarkPaidModal from '@/components/payments/MarkPaidModal'
import { useQueryClient } from '@tanstack/react-query'
import { downloadInvoicePdf } from '@/lib/generateInvoicePdf'
import { normalizeToE164 } from '@/lib/phone'
import { formatDate } from '@/lib/dates'
import { canTakePayment, isOverdue, isPartPaid } from '@/lib/invoiceStatus'

// alc-yk8: after a card or bank payment taken here, the invoice only changes once Stripe's webhook
// lands. From the moment Pay is pressed the page itself (not only the popup) waits: it hides every
// way to take or record a second payment, and once the popup is closed, by Done or by ×, before or
// after Stripe answered, it polls the invoice.
const POLL_MS = 3000
const POLL_LIMIT_MS = 60_000
type AfterPayment = 'confirming' | 'slow' | 'verify' | 'verifyCard'
// Stripe errors that mean the payment was refused and no money moved. Anything else (a lost
// connection, a Stripe outage) may still have charged, so the page keeps waiting on the webhook.
const REFUSED_ERRORS: ReadonlySet<string> = new Set(['card_error', 'validation_error'])

export default function InvoiceDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [afterPayment, setAfterPayment] = useState<AfterPayment | null>(null)
  const [pollUntilPaid, setPollUntilPaid] = useState(false)
  // When Pay was pressed: a 'failed' read from before then is the old failure, not this payment's.
  const submittedAt = useRef(0)
  const { data: invoice, isLoading, error, dataUpdatedAt } = useInvoice(id, { pollMs: pollUntilPaid ? POLL_MS : false })
  const deleteInvoice = useDeleteInvoice()
  const createStripeInvoice = useCreateStripeInvoice()
  const [showPayment, setShowPayment] = useState(false)
  const [paymentResult, setPaymentResult] = useState<PaymentResultStatus | null>(null)
  const [showMarkPaid, setShowMarkPaid] = useState(false)
  const [textError, setTextError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  // Still waiting while the invoice can take a payment; once the webhook marks it paid or
  // processing (or anything else), the page shows that instead.
  const stillPayable = !!invoice && canTakePayment(invoice.payment_status)
  // While the popup is open it shows Stripe's answer; the page polls once it is closed.
  const polling = afterPayment === 'confirming' && stillPayable && !showPayment
  useEffect(() => {
    setPollUntilPaid(polling)
  }, [polling])
  // The webhook has landed (paid, processing, ...): the wait is over. A later change, such as a
  // bank debit returned days on, then shows as it normally would.
  // The invoice list and other cached invoices are refreshed too; this one was just fetched.
  useEffect(() => {
    if (!invoice || stillPayable || afterPayment === null) return
    setAfterPayment(null)
    queryClient.invalidateQueries({
      queryKey: ['invoices'],
      predicate: (query) => query.queryKey[1] !== invoice.id,
    })
  }, [invoice, stillPayable, afterPayment, queryClient])
  // alc-mf0: the webhook marked this payment failed while the page was confirming. It was read after
  // Pay was pressed (create-payment-intent resets stripe_payment_status, so an old failure reads
  // differently), so the wait is over: show the failure and the payment actions again.
  const failedSinceSubmit =
    !!invoice &&
    (afterPayment === 'confirming' || afterPayment === 'slow') &&
    invoice.payment_status === 'failed' &&
    invoice.stripe_payment_status === 'failed' &&
    dataUpdatedAt >= submittedAt.current
  useEffect(() => {
    if (failedSinceSubmit) setAfterPayment(null)
  }, [failedSinceSubmit])
  useEffect(() => {
    if (afterPayment !== 'confirming' || showPayment) return
    const timer = setTimeout(() => setAfterPayment('slow'), POLL_LIMIT_MS)
    return () => clearTimeout(timer)
  }, [afterPayment, showPayment])

  // The popup reports each step; these keep the page's own state, which outlives the popup.
  const paymentSubmitted = () => {
    submittedAt.current = Date.now()
    setAfterPayment('confirming')
  }
  const paymentAnswered = (status: PaymentResultStatus, method: PaymentMethod) => {
    setPaymentResult(status)
    const verify = method === 'card' ? 'verifyCard' : 'verify'
    setAfterPayment((prev) => (status === 'requires_action' ? verify : (prev ?? 'confirming')))
  }
  const paymentFailed = (err: { type: string }) => {
    if (REFUSED_ERRORS.has(err.type)) setAfterPayment(null)
  }
  // Done, or × at any point: the page state above decides what shows next.
  const closePayment = () => {
    setShowPayment(false)
    setPaymentResult(null)
  }

  const handleDelete = () => {
    if (invoice && confirm('Delete this invoice?')) {
      setDeleteError(null)
      deleteInvoice.mutate(invoice.id, {
        onSuccess: () => navigate('/documents/invoices'),
        onError: (err) => setDeleteError(err instanceof Error ? err.message : 'Could not delete the invoice.'),
      })
    }
  }

  const handleTextInvoice = async () => {
    if (!invoice) return
    const phone = invoice.customers?.phone
    if (!phone) {
      setTextError('Customer has no phone number on file')
      return
    }
    setTextError(null)
    try {
      // Always ask the server: it reuses the texted Stripe invoice, or voids it and makes a new
      // one if the total changed since it was texted (alc-lwo).
      const result = await createStripeInvoice.mutateAsync({ existingInvoiceId: invoice.id })
      queryClient.invalidateQueries({ queryKey: ['invoices'] })
      if (result.alreadyPaid) {
        setTextError('This invoice is already paid.')
        return
      }
      const hostedUrl = result.hosted_invoice_url
      const firstName = (invoice.customers?.name ?? '').split(' ')[0] || 'there'
      const body = `Hi ${firstName}, your invoice from Aaron's Lawn Care is ready: ${hostedUrl}`
      const smsUri = `sms:${normalizeToE164(phone)}?body=${encodeURIComponent(body)}`
      // Synthetic anchor click — more reliable than window.location.href
      // on iOS PWAs for launching the native SMS app after an async chain.
      const a = document.createElement('a')
      a.href = smsUri
      a.rel = 'noopener'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
    } catch (err) {
      setTextError(err instanceof Error ? err.message : 'Failed to create invoice')
    }
  }

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
      </div>
    )
  }

  if (error || !invoice) {
    return (
      <div className="text-center py-12">
        <p className="text-red-500 mb-4">Invoice not found.</p>
        <Link to="/documents/invoices" className="text-brand-green hover:underline">Back to invoices</Link>
      </div>
    )
  }

  const statusInfo = PAYMENT_STATUS_OPTIONS.find(s => s.value === invoice.payment_status)
  const overdue = isOverdue(invoice)
  // Waiting on Stripe after a payment taken here (alc-yk8): no second payment meanwhile.
  // alc-mf0: after a reload the page no longer knows a payment was taken here, but the webhook has
  // stored that a bank payment awaits microdeposit verification (stripe_payment_status).
  const bankVerifying = stillPayable && invoice.stripe_payment_status === 'requires_action'
  const awaitingStripe = (afterPayment !== null && stillPayable) || bankVerifying
  // Unpaid, or the last card or bank payment failed (alc-1ev). Not while a bank payment is clearing.
  // alc-mf0: a bank payment waiting on verification or a card at its extra step never leaves the page
  // without a way out: the charge actions go, Mark Paid stays. The server records cash when Stripe has
  // nothing in flight, and otherwise refuses with what to do (wait, or cancel in Stripe).
  const waitingOnCustomer = stillPayable && (afterPayment === 'verify' || afterPayment === 'verifyCard' || bankVerifying)
  const payable = canTakePayment(invoice.payment_status) && !awaitingStripe
  // alc-dfl: part already paid through Stripe. Only Mark Paid takes the rest; a texted link or a card
  // payment would charge the whole total again (the server refuses the card payment too).
  const chargeable = payable && !isPartPaid(invoice)

  return (
    <div className="max-w-2xl mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <Link to="/documents/invoices" className="text-sm text-brand-green hover:underline mb-1 inline-block">
            &larr; All Invoices
          </Link>
          <h2 className="text-2xl font-bold text-gray-800">{invoice.invoice_number}</h2>
          <div className="flex items-center gap-2 mt-1">
            <span className={`inline-block text-xs px-2 py-0.5 rounded-full font-medium ${statusInfo?.color ?? ''}`}>
              {statusInfo?.label ?? invoice.payment_status}
            </span>
            {overdue && (
              <span className="text-xs px-2 py-0.5 rounded-full bg-red-500 text-white font-medium">
                Overdue
              </span>
            )}
          </div>
        </div>
        <div className="flex gap-2">
          {(payable || waitingOnCustomer) && (
            <button
              onClick={() => setShowMarkPaid(true)}
              className="bg-green-600 text-white px-4 py-2 rounded-md text-sm font-medium hover:bg-green-700 transition-colors"
            >
              Mark Paid
            </button>
          )}
          <button
            onClick={() => downloadInvoicePdf(invoice)}
            className="bg-brand-green text-white px-4 py-2 rounded-md text-sm font-medium hover:bg-brand-accent transition-colors"
          >
            Download PDF
          </button>
          <button
            onClick={handleDelete}
            disabled={deleteInvoice.isPending}
            className="border border-red-300 text-red-600 px-4 py-2 rounded-md text-sm font-medium hover:bg-red-50 transition-colors disabled:opacity-50"
          >
            Delete
          </button>
        </div>
      </div>

      {deleteError && (
        <p role="alert" className="mb-4 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">
          {deleteError}
        </p>
      )}

      {invoice.payment_conflict && (
        <PaymentConflict invoiceId={invoice.id} kind={invoice.payment_conflict} note={invoice.payment_conflict_note} />
      )}

      {awaitingStripe && afterPayment === 'confirming' && <PaymentConfirmingNotice />}
      {awaitingStripe && afterPayment === 'slow' && (
        <PaymentSlowNotice
          onCheckAgain={() => {
            setAfterPayment('confirming')
            queryClient.invalidateQueries({ queryKey: ['invoices', invoice.id] })
          }}
        />
      )}
      {awaitingStripe && (afterPayment === 'verify' || (bankVerifying && afterPayment === null)) && <BankVerificationNotice />}
      {awaitingStripe && afterPayment === 'verifyCard' && <CardActionNotice />}

      {invoice.payment_status === 'failed' && !awaitingStripe && <PaymentFailedNotice />}
      {invoice.payment_status === 'processing' && <PaymentProcessingNotice />}

      {/* Invoice Card */}
      <div className="bg-white rounded-lg shadow-sm border border-gray-100 p-6 space-y-4">
        <Section title="Customer">
          <InfoRow label="Name" value={invoice.customers?.name ?? '—'} />
          {invoice.customers?.email && <InfoRow label="Email" value={invoice.customers.email} />}
          {invoice.customers?.phone && <InfoRow label="Phone" value={invoice.customers.phone} />}
          {(invoice.customers as unknown as { property_address?: string })?.property_address && (
            <InfoRow label="Address" value={(invoice.customers as unknown as { property_address: string }).property_address} />
          )}
        </Section>

        <Section title="Dates">
          <InfoRow
            label="Invoice Date"
            value={formatDate(invoice.invoice_date, { year: 'numeric', month: 'long', day: 'numeric' })}
          />
          <InfoRow
            label="Due Date"
            value={formatDate(invoice.due_date, { year: 'numeric', month: 'long', day: 'numeric' })}
          />
          {invoice.paid_at && (
            <InfoRow label="Paid On" value={new Date(invoice.paid_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })} />
          )}
        </Section>

        <Section title="Amount">
          <InfoRow label="Subtotal" value={`$${Number(invoice.subtotal).toFixed(2)}`} />
          <InfoRow label="Tax" value={`$${Number(invoice.tax).toFixed(2)}`} />
          <div className="border-t border-gray-200 mt-1 pt-1">
            <InfoRow label="Total" value={`$${Number(invoice.total).toFixed(2)}`} bold />
          </div>
          {invoice.amount_paid !== null && invoice.amount_paid !== undefined && Number(invoice.amount_paid) > 0 && (
            <InfoRow label="Amount Paid" value={`$${Number(invoice.amount_paid).toFixed(2)}`} />
          )}
        </Section>

        {invoice.payment_method && (
          <Section title="Payment">
            <InfoRow label="Method" value={invoice.payment_method.replace('_', ' ').replace(/\b\w/g, c => c.toUpperCase())} />
          </Section>
        )}

        {invoice.notes && (
          <Section title="Notes">
            <p className="text-sm text-gray-700">{invoice.notes}</p>
          </Section>
        )}
      </div>

      {/* Adaptive Text Invoice + Collect Payment */}
      {chargeable && (
        <div className="mt-4 space-y-2">
          <button
            onClick={handleTextInvoice}
            disabled={createStripeInvoice.isPending}
            className="w-full bg-brand-green text-white py-3 rounded-lg font-medium hover:bg-brand-accent transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {createStripeInvoice.isPending ? (
              <>
                <span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                Preparing invoice…
              </>
            ) : (
              <>📱 Text Invoice</>
            )}
          </button>
          {textError && (
            <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2">
              {textError}
            </p>
          )}
          <button
            onClick={() => {
              setPaymentResult(null)
              setShowPayment(true)
            }}
            className="w-full border border-gray-300 text-gray-700 py-3 rounded-lg font-medium hover:bg-gray-50 transition-colors"
          >
            Collect Payment (Card / ACH)
          </button>
        </div>
      )}

      <MarkPaidModal
        isOpen={showMarkPaid}
        onClose={() => setShowMarkPaid(false)}
        invoiceId={invoice.id}
        invoiceNumber={invoice.invoice_number}
        total={Number(invoice.total)}
        amountPaid={invoice.amount_paid}
      />

      {/* Payment Modal */}
      {/* Unmounts if the invoice stops taking payments (paid elsewhere) or is part paid (alc-dfl),
          unless a payment was already handed to Stripe here: then its answer stays on screen (alc-yk8). */}
      {showPayment && ((canTakePayment(invoice.payment_status) && !isPartPaid(invoice)) || afterPayment !== null || paymentResult !== null) && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
          <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-gray-800">
                Payment — {invoice.invoice_number}
              </h3>
              <button
                onClick={closePayment}
                className="text-gray-400 hover:text-gray-600 text-xl"
                aria-label="Close"
              >
                &times;
              </button>
            </div>
            <PaymentForm
              invoice={invoice}
              onSubmitted={paymentSubmitted}
              onResult={paymentAnswered}
              onFailed={paymentFailed}
              onSuccess={closePayment}
            />
          </div>
        </div>
      )}
    </div>
  )
}

// alc-a3h: the webhook flags a Stripe payment it would not apply. paid_twice means money came in
// for an invoice already settled (paid another way, refunded or deleted), so a refund is owed.
// alc-0xd: link_open means a payment settled the invoice but its texted Stripe invoice could not be
// voided, so the customer may still be able to pay that link.
const CONFLICT_TITLES: Record<string, string> = {
  underpaid: 'Stripe payment below the invoice total, review needed',
  link_open: 'Texted payment link still open, void it in Stripe',
}
function PaymentConflict({ invoiceId, kind, note }: { invoiceId: string; kind: string; note: string | null }) {
  const title = CONFLICT_TITLES[kind] ?? 'Paid twice, refund needed'
  return (
    <div role="alert" className="mb-4 rounded-lg border-2 border-red-300 bg-red-50 px-4 py-3">
      <p className="font-semibold text-red-800">{title}</p>
      {note && <p className="mt-1 whitespace-pre-line text-sm text-red-700">{note}</p>}
      {kind === 'paid_twice' && <RecordRefund invoiceId={invoiceId} />}
    </div>
  )
}

// alc-dfl: once the duplicate payment is refunded (in Stripe, or by hand), Stacey records it here.
// The server clears the paid-twice flag and keeps a dated line with her note.
const REFUND_NOTE_MAX = 500
function RecordRefund({ invoiceId }: { invoiceId: string }) {
  const recordRefund = useRecordRefund()
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-3 rounded-md border border-red-300 bg-white px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-100 transition-colors"
      >
        Refund recorded
      </button>
    )
  }

  const save = async () => {
    setError(null)
    try {
      await recordRefund.mutateAsync({ id: invoiceId, note: note.trim() })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record the refund. Please try again.')
    }
  }

  return (
    <div className="mt-3 space-y-2">
      <label htmlFor="refund-note" className="block text-sm font-medium text-red-800">
        How was it refunded? (optional)
      </label>
      <textarea
        id="refund-note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        maxLength={REFUND_NOTE_MAX}
        rows={2}
        placeholder="e.g. Refunded the card payment in Stripe"
        className="w-full rounded-md border border-red-200 bg-white px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-brand-green"
      />
      {error && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={save}
          disabled={recordRefund.isPending}
          className="rounded-md bg-red-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-800 transition-colors disabled:opacity-50"
        >
          {recordRefund.isPending ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false)
            setError(null)
          }}
          disabled={recordRefund.isPending}
          className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 transition-colors disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

// alc-1ev: a card or bank payment the webhook reported as failed. The invoice is still owed, and
// every way to settle it stays available.
function PaymentFailedNotice() {
  return (
    <div role="status" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3">
      <p className="font-semibold text-red-800">The last payment attempt failed</p>
      <p className="mt-1 text-sm text-red-700">
        The card or bank payment did not go through, so this invoice is still owed. Try again with Collect Payment,
        text the customer a new link, or use Mark Paid if they paid another way.
      </p>
    </div>
  )
}

// alc-1ev: a bank (ACH) debit is clearing. Taking another payment now could charge the customer
// twice, so the payment actions are hidden until the webhook marks it paid or failed.
function PaymentProcessingNotice() {
  return (
    <div role="status" className="mb-4 rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3">
      <p className="font-semibold text-yellow-900">Bank payment in progress</p>
      <p className="mt-1 text-sm text-yellow-800">
        A bank payment takes 3-5 business days to clear. This invoice changes to Paid on its own when it does, or
        shows the failure if the bank returns it. Nothing to do until then.
      </p>
    </div>
  )
}

// alc-yk8: Stripe answered, the webhook has not reached the invoice yet. Polling every 3 s.
function PaymentConfirmingNotice() {
  return (
    <div role="status" className="mb-4 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
      <p className="flex items-center gap-2 font-semibold text-blue-900">
        <span
          aria-hidden="true"
          className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-blue-700 border-t-transparent motion-reduce:animate-none"
        />
        Confirming payment…
      </p>
      <p className="mt-1 text-sm text-blue-800">
        Stripe is confirming the payment. This page updates on its own, usually within a few seconds.
      </p>
    </div>
  )
}

// alc-yk8: 60 s of polling and the invoice is still unpaid. Recording cash now would leave the
// customer paying twice if the card or bank payment went through.
function PaymentSlowNotice({ onCheckAgain }: { onCheckAgain: () => void }) {
  return (
    <div role="status" className="mb-4 rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3">
      <p className="font-semibold text-yellow-900">Stripe is still confirming this payment</p>
      <p className="mt-1 text-sm text-yellow-800">
        It has not reached this invoice yet. Don't mark it paid by hand: if the card or bank payment went through, the
        customer would pay twice. Check again in a minute, or look the payment up in Stripe.
      </p>
      <button
        type="button"
        onClick={onCheckAgain}
        className="mt-2 rounded-md border border-yellow-300 bg-white px-3 py-1.5 text-sm font-medium text-yellow-900 hover:bg-yellow-100"
      >
        Check again
      </button>
    </div>
  )
}

// alc-yk8: a bank (ACH) payment waiting on microdeposit verification. Nothing reaches the invoice
// until the customer verifies, which takes days, so the page does not poll.
function BankVerificationNotice() {
  return (
    <div role="status" className="mb-4 rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3">
      <p className="font-semibold text-yellow-900">Waiting for the customer's bank verification</p>
      <p className="mt-1 text-sm text-yellow-800">
        The customer needs to verify their bank account before the bank payment can go through. This invoice stays
        Unpaid until it clears. Don't mark it paid by hand or take another payment meanwhile, or they could pay twice.
      </p>
    </div>
  )
}

// alc-mf0: a card Stripe asked to confirm again. No days of waiting, so no bank wording.
function CardActionNotice() {
  return (
    <div role="status" className="mb-4 rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3">
      <p className="font-semibold text-yellow-900">The customer's card needs another step</p>
      <p className="mt-1 text-sm text-yellow-800">
        The card issuer asked for one more confirmation. This invoice stays Unpaid until the payment goes through.
        Check it before marking it paid or taking another payment, or they could pay twice.
      </p>
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-2">{title}</h3>
      {children}
    </div>
  )
}

function InfoRow({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className="flex justify-between py-1">
      <span className={`text-sm ${bold ? 'font-semibold text-gray-700' : 'text-gray-500'}`}>{label}</span>
      <span className={`text-sm ${bold ? 'font-bold text-gray-900' : 'text-gray-800 font-medium'}`}>{value}</span>
    </div>
  )
}
