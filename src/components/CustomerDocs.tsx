import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { useInvoices, PAYMENT_STATUS_OPTIONS } from '@/hooks/useInvoices'
import FormError from '@/components/common/FormError'
import { formatDate } from '@/lib/dates'

/** The Docs tab on a customer: their quotes and invoices. A failed query is reported, never shown as "No documents yet". */
export default function CustomerDocs({ customerId }: { customerId: string }) {
  const invoicesQuery = useInvoices({ customerId })
  const quotesQuery = useQuery({
    queryKey: ['quotes', { customerId }],
    queryFn: async () => {
      const { data, error } = await api
        .from('quotes')
        .select('*')
        .eq('customer_id', customerId)
        .order('created_at', { ascending: false })
      if (error) throw error
      return (data ?? []) as any[]
    },
  })

  const invoices = invoicesQuery.data
  const quotes = quotesQuery.data ?? []
  const failed = invoicesQuery.isError || quotesQuery.isError
  const isLoading = invoicesQuery.isLoading || quotesQuery.isLoading
  const hasInvoices = !!invoices && invoices.length > 0
  const hasQuotes = quotes.length > 0

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
      </div>
    )
  }

  const errorBox = failed && (
    <FormError className="mb-3">
      <p className="font-medium">Couldn't load documents</p>
      <p>
        {quotesQuery.isError && invoicesQuery.isError
          ? 'Neither quotes nor invoices could be loaded.'
          : quotesQuery.isError
            ? 'Quotes could not be loaded, so the list below may be incomplete.'
            : 'Invoices could not be loaded, so the list below may be incomplete.'}{' '}
        <button
          type="button"
          onClick={() => {
            if (quotesQuery.isError) quotesQuery.refetch()
            if (invoicesQuery.isError) invoicesQuery.refetch()
          }}
          className="font-medium underline"
        >
          Try again
        </button>
      </p>
    </FormError>
  )

  if (!hasInvoices && !hasQuotes) {
    if (failed) return <div>{errorBox}</div>
    return (
      <div className="text-center py-12 text-gray-500">
        <p className="text-lg mb-1">No documents yet</p>
        <p className="text-sm">Quotes and invoices for this customer will appear here.</p>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      {errorBox}

      {/* Quotes */}
      {quotes.map((q) => (
        <div
          key={q.id}
          className="flex items-center justify-between bg-white rounded-lg border border-gray-100 p-3"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 mb-0.5">
              <span className="text-xs px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 font-medium">Quote</span>
              <span className="text-sm font-semibold text-gray-800">{q.quote_number}</span>
              <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-gray-100 text-gray-600">
                {q.status}
              </span>
            </div>
            <p className="text-xs text-gray-500">
              {formatDate(q.quote_date, { month: 'short', day: 'numeric', year: 'numeric' })}
            </p>
          </div>
          <span className="text-sm font-bold text-gray-800 ml-4">${Number(q.total).toFixed(2)}</span>
        </div>
      ))}

      {/* Invoices */}
      {invoices?.map((inv) => {
        const statusInfo = PAYMENT_STATUS_OPTIONS.find((s) => s.value === inv.payment_status)
        return (
          <Link
            key={inv.id}
            to={`/documents/invoices/${inv.id}`}
            className="flex items-center justify-between bg-white rounded-lg border border-gray-100 p-3 hover:shadow-sm transition-shadow"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 mb-0.5">
                <span className="text-xs px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-medium">Invoice</span>
                <span className="text-sm font-semibold text-gray-800">{inv.invoice_number}</span>
                <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${statusInfo?.color ?? ''}`}>
                  {statusInfo?.label ?? inv.payment_status}
                </span>
              </div>
              <p className="text-xs text-gray-500">
                {formatDate(inv.invoice_date, { month: 'short', day: 'numeric', year: 'numeric' })}
              </p>
            </div>
            <span className="text-sm font-bold text-gray-800 ml-4">${Number(inv.total).toFixed(2)}</span>
          </Link>
        )
      })}
    </div>
  )
}
