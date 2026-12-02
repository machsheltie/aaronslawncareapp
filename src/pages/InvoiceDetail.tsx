import { useState } from 'react'
import { Link, useParams, useNavigate } from 'react-router-dom'
import { useInvoice, useDeleteInvoice, useCreateStripeInvoice, PAYMENT_STATUS_OPTIONS } from '@/hooks/useInvoices'
import PaymentForm from '@/components/payments/PaymentForm'
import MarkPaidModal from '@/components/payments/MarkPaidModal'
import { useQueryClient } from '@tanstack/react-query'
import { downloadInvoicePdf } from '@/lib/generateInvoicePdf'
import { normalizeToE164 } from '@/lib/phone'
import { formatDate } from '@/lib/dates'
import { canTakePayment, isOverdue } from '@/lib/invoiceStatus'

export default function InvoiceDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { data: invoice, isLoading, error } = useInvoice(id)
  const deleteInvoice = useDeleteInvoice()
  const createStripeInvoice = useCreateStripeInvoice()
  const [showPayment, setShowPayment] = useState(false)
  const [showMarkPaid, setShowMarkPaid] = useState(false)
  const [textError, setTextError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)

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
  // Unpaid, or the last card or bank payment failed (alc-1ev). Not while a bank payment is clearing.
  const payable = canTakePayment(invoice.payment_status)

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
          {payable && (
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

      {invoice.payment_conflict && <PaymentConflict kind={invoice.payment_conflict} note={invoice.payment_conflict_note} />}

      {invoice.payment_status === 'failed' && <PaymentFailedNotice />}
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
      {payable && (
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
            onClick={() => setShowPayment(true)}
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
      />

      {/* Payment Modal */}
      {showPayment && payable && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
          <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-gray-800">
                Payment — {invoice.invoice_number}
              </h3>
              <button
                onClick={() => setShowPayment(false)}
                className="text-gray-400 hover:text-gray-600 text-xl"
              >
                &times;
              </button>
            </div>
            <PaymentForm
              invoice={invoice}
              onSuccess={() => {
                setShowPayment(false)
                queryClient.invalidateQueries({ queryKey: ['invoices'] })
              }}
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
function PaymentConflict({ kind, note }: { kind: string; note: string | null }) {
  const title = CONFLICT_TITLES[kind] ?? 'Paid twice, refund needed'
  return (
    <div role="alert" className="mb-4 rounded-lg border-2 border-red-300 bg-red-50 px-4 py-3">
      <p className="font-semibold text-red-800">{title}</p>
      {note && <p className="mt-1 whitespace-pre-line text-sm text-red-700">{note}</p>}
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
