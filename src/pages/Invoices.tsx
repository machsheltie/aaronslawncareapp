import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useInvoices, useDeleteInvoice, PAYMENT_STATUS_OPTIONS } from '@/hooks/useInvoices'
import MarkPaidModal from '@/components/payments/MarkPaidModal'
import { formatDate } from '@/lib/dates'
import { balanceDue, canTakePayment, isOutstanding, isOverdue } from '@/lib/invoiceStatus'

// Each payment flag the webhook sets shows on its row (alc-a3h, alc-0xd; list badges alc-dfl), so
// Stacey sees it without opening every invoice. The invoice page explains each one.
const CONFLICT_BADGES: Record<string, string> = {
  paid_twice: 'Refund needed',
  link_open: 'Link still open',
  underpaid: 'Part paid',
}

export default function Invoices() {
  const [statusFilter, setStatusFilter] = useState('')
  const { data: invoices, isLoading, error } = useInvoices(statusFilter ? { status: statusFilter } : undefined)
  // The summary covers every invoice, whatever the filter shows (alc-1ev). With no filter this is
  // the same query as the list, so it is fetched once.
  const { data: allInvoices, error: summaryError } = useInvoices()
  const deleteInvoice = useDeleteInvoice()
  const [markPaidTarget, setMarkPaidTarget] = useState<{
    id: string
    number: string
    total: number
    amountPaid: number | null
  } | null>(null)

  const [deleteError, setDeleteError] = useState<string | null>(null)

  const handleDelete = (id: string) => {
    if (!confirm('Delete this invoice?')) return
    setDeleteError(null)
    deleteInvoice.mutate(id, {
      onError: (err) => setDeleteError(err instanceof Error ? err.message : 'Could not delete the invoice.'),
    })
  }

  // Summary stats: Outstanding is the balance due on unpaid, failed and processing invoices (the same as Reports).
  const unpaidTotal = allInvoices?.filter(i => isOutstanding(i.payment_status)).reduce((sum, i) => sum + balanceDue(i), 0) ?? 0
  const paidTotal = allInvoices?.filter(i => i.payment_status === 'paid').reduce((sum, i) => sum + Number(i.total), 0) ?? 0
  // alc-dfl (from the alc-1ev review): a summary that failed to load shows a dash and says so,
  // never $0.00, which would read as nothing owed.
  const money = (amount: number) => (summaryError ? '—' : `$${amount.toFixed(2)}`)

  return (
    <div>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
        <h2 className="text-2xl font-bold text-gray-800">Invoices</h2>
        <Link
          to="/documents/invoices/new"
          className="inline-flex items-center justify-center bg-brand-green text-white px-4 py-2 rounded-md font-medium hover:bg-brand-accent transition-colors"
        >
          + New Invoice
        </Link>
      </div>

      {/* Summary */}
      <div className="grid grid-cols-2 gap-4 mb-4">
        <div className="bg-red-50 rounded-lg p-3 border border-red-100">
          <p className="text-xs text-red-500 font-medium">Outstanding</p>
          <p className="text-xl font-bold text-red-700">{money(unpaidTotal)}</p>
        </div>
        <div className="bg-green-50 rounded-lg p-3 border border-green-100">
          <p className="text-xs text-green-500 font-medium">Collected</p>
          <p className="text-xl font-bold text-green-700">{money(paidTotal)}</p>
        </div>
      </div>
      {summaryError && (
        <p role="alert" className="text-sm text-red-700 mb-4">
          Could not load the invoice totals: {summaryError.message}
        </p>
      )}

      {/* Filter */}
      <div className="flex gap-3 mb-4">
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-3 py-2 bg-white border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-brand-green"
        >
          <option value="">All Statuses</option>
          {PAYMENT_STATUS_OPTIONS.map((s) => (
            <option key={s.value} value={s.value}>{s.label}</option>
          ))}
        </select>
        {statusFilter && (
          <button onClick={() => setStatusFilter('')} className="text-sm text-red-500 hover:text-red-700">
            Clear
          </button>
        )}
      </div>

      {isLoading && (
        <div className="flex justify-center py-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
        </div>
      )}

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">
          Failed to load invoices: {error.message}
        </div>
      )}

      {deleteError && (
        <div role="alert" className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">
          {deleteError}
        </div>
      )}

      {invoices && invoices.length === 0 && (
        <div className="text-center py-12 text-gray-500">
          No invoices yet. Create one from a completed job!
        </div>
      )}

      <MarkPaidModal
        isOpen={markPaidTarget !== null}
        onClose={() => setMarkPaidTarget(null)}
        invoiceId={markPaidTarget?.id ?? ''}
        invoiceNumber={markPaidTarget?.number}
        total={markPaidTarget?.total}
        amountPaid={markPaidTarget?.amountPaid}
      />

      {invoices && invoices.length > 0 && (
        <div className="space-y-3">
          {invoices.map((invoice) => {
            const statusInfo = PAYMENT_STATUS_OPTIONS.find(s => s.value === invoice.payment_status)
            const overdue = isOverdue(invoice)

            return (
              <div key={invoice.id} className="rounded-lg shadow-sm border border-green-200 p-4 hover:shadow-md transition-shadow" style={{ backgroundColor: '#c0efbf' }}>
                <div className="flex items-start justify-between">
                  <Link to={`/documents/invoices/${invoice.id}`} className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <h3 className="font-semibold text-gray-800">{invoice.invoice_number}</h3>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${statusInfo?.color ?? ''}`}>
                        {statusInfo?.label}
                      </span>
                      {overdue && (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-red-500 text-white font-medium">
                          Overdue
                        </span>
                      )}
                      {invoice.payment_conflict && CONFLICT_BADGES[invoice.payment_conflict] && (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-red-700 text-white font-medium">
                          {CONFLICT_BADGES[invoice.payment_conflict]}
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-gray-600">{invoice.customers?.name}</p>
                    <div className="flex gap-4 mt-1 text-xs text-gray-500">
                      <span>{formatDate(invoice.invoice_date)}</span>
                      <span>Due: {formatDate(invoice.due_date)}</span>
                    </div>
                  </Link>

                  <div className="flex items-center gap-2 ml-4">
                    <span className="text-lg font-bold text-gray-800">${Number(invoice.total).toFixed(2)}</span>
                    {canTakePayment(invoice.payment_status) && (
                      <button
                        onClick={() =>
                          setMarkPaidTarget({
                            id: invoice.id,
                            number: invoice.invoice_number,
                            total: Number(invoice.total),
                            amountPaid: invoice.amount_paid,
                          })
                        }
                        className="text-xs bg-green-100 text-green-700 px-2 py-1 rounded hover:bg-green-200 transition-colors"
                      >
                        Mark Paid
                      </button>
                    )}
                    <button
                      onClick={() => handleDelete(invoice.id)}
                      className="text-xs text-red-500 hover:text-red-700 px-2 py-1"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
