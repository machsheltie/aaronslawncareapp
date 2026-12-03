import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { invoiceErrorMessage } from '@/lib/invoiceErrorMessage'
import type { Database } from '@/types/supabase'
import { addDays, todayInLouisville } from '@/lib/dates'

type Invoice = Database['public']['Tables']['invoices']['Row']
type InvoiceInsert = Database['public']['Tables']['invoices']['Insert']

export type InvoiceWithCustomer = Invoice & {
  customers: { name: string; email: string | null; phone: string } | null
}

export const PAYMENT_STATUS_OPTIONS = [
  { value: 'unpaid', label: 'Unpaid', color: 'bg-red-100 text-red-700' },
  { value: 'processing', label: 'Processing', color: 'bg-yellow-100 text-yellow-700' },
  { value: 'paid', label: 'Paid', color: 'bg-green-100 text-green-700' },
  { value: 'failed', label: 'Failed', color: 'bg-red-100 text-red-700' },
  { value: 'refunded', label: 'Refunded', color: 'bg-gray-100 text-gray-500' },
] as const

export function useInvoices(filters?: { status?: string; customerId?: string }) {
  return useQuery({
    queryKey: ['invoices', filters],
    queryFn: async () => {
      let query = api
        .from('invoices')
        .select('*, customers(name, email, phone)')
        .is('deleted_at', null)
        .order('invoice_date', { ascending: false })

      if (filters?.status) query = query.eq('payment_status', filters.status)
      if (filters?.customerId) query = query.eq('customer_id', filters.customerId)

      const { data, error } = await query
      if (error) throw error
      return data as InvoiceWithCustomer[]
    },
  })
}

/** pollMs: refetch every pollMs while set (alc-yk8: after a payment, until Stripe's webhook lands). */
export function useInvoice(id: string | undefined, { pollMs = false }: { pollMs?: number | false } = {}) {
  return useQuery({
    queryKey: ['invoices', id],
    refetchInterval: pollMs,
    queryFn: async () => {
      if (!id) return null
      const { data, error } = await api
        .from('invoices')
        .select('*, customers(name, email, phone, property_address)')
        .eq('id', id)
        .single()
      if (error) throw error
      return data as InvoiceWithCustomer
    },
    enabled: !!id,
  })
}

// Generate next invoice number: INV-YYYYMMDD-NNN
async function getNextInvoiceNumber(): Promise<string> {
  const today = todayInLouisville().replace(/-/g, '')
  const prefix = `INV-${today}`

  const { data } = await api
    .from('invoices')
    .select('invoice_number')
    .like('invoice_number', `${prefix}%`)
    .order('invoice_number', { ascending: false })
    .limit(1)

  if (data && data.length > 0) {
    const lastNum = parseInt(data[0].invoice_number.split('-')[2] || '0', 10)
    return `${prefix}-${String(lastNum + 1).padStart(3, '0')}`
  }
  return `${prefix}-001`
}

// The database allows one live (not deleted) invoice per job (alc-lwo, migration 007).
const ONE_LIVE_PER_JOB = 'invoices_one_live_per_job'
export const JOB_ALREADY_INVOICED = 'This job already has an invoice. Open it from the invoice list.'

const isUniqueViolation = (error: unknown, constraint: string) =>
  (error as { code?: unknown } | null)?.code === '23505' && String((error as Error).message).includes(constraint)

async function liveInvoiceForJob(jobId: string): Promise<InvoiceWithCustomer | null> {
  const { data, error } = await api
    .from('invoices')
    .select('*, customers(name, email, phone)')
    .eq('job_id', jobId)
    .is('deleted_at', null)
    .limit(1)
  if (error) throw error
  return ((data as InvoiceWithCustomer[] | null) ?? [])[0] ?? null
}

export function useCreateInvoice() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (input: {
      customer_id: string
      job_id?: string
      subtotal: number
      tax?: number
      notes?: string
      due_days?: number
      /**
       * Finishing a job: if the job already has a live invoice (an earlier attempt whose reply was
       * lost on weak signal), return that invoice instead of failing. Without it, a second invoice
       * for a job is refused with JOB_ALREADY_INVOICED.
       */
      reuseJobInvoice?: boolean
    }) => {
      const tax = input.tax ?? 0
      const total = input.subtotal + tax
      const invoiceDate = todayInLouisville()
      const dueDate = addDays(invoiceDate, input.due_days ?? 30)

      // Two invoices numbered at the same moment collide on invoice_number; take the next one.
      for (let attempt = 1; ; attempt++) {
        const invoice: InvoiceInsert = {
          customer_id: input.customer_id,
          job_id: input.job_id || null,
          invoice_number: await getNextInvoiceNumber(),
          invoice_date: invoiceDate,
          due_date: dueDate,
          subtotal: input.subtotal,
          tax,
          total,
          notes: input.notes || null,
        }

        const { data, error } = await api
          .from('invoices')
          .insert(invoice)
          .select('*, customers(name, email, phone)')
          .single()
        if (!error) return data as InvoiceWithCustomer
        if (attempt < 3 && isUniqueViolation(error, 'invoices_invoice_number_key')) continue
        if (input.job_id && isUniqueViolation(error, ONE_LIVE_PER_JOB)) {
          const existing = input.reuseJobInvoice ? await liveInvoiceForJob(input.job_id) : null
          if (existing) return existing
          throw new Error(JOB_ALREADY_INVOICED)
        }
        throw error
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoices'] })
    },
  })
}

// Calls an invoice route on the server; a non-2xx throws an Error carrying the server's message
// (never the raw body), or `fallback` when there is none.
async function invokeInvoiceRoute(name: string, body: unknown, fallback: string): Promise<unknown> {
  const { data, error } = await api.functions.invoke(name, { body })
  if (error) {
    const ctx = (error as { context?: Response }).context
    const raw = ctx && typeof ctx.text === 'function' ? await ctx.text().catch(() => '') : ''
    throw new Error(invoiceErrorMessage(raw, fallback))
  }
  return data
}

export type ManualPaymentMethod = 'cash' | 'check' | 'ach' | 'credit_card'

export const RECORD_PAYMENT_FALLBACK = 'Could not record the payment. Please try again.'
export const DELETE_INVOICE_FALLBACK = 'Could not delete the invoice. Please try again.'

/**
 * Records a payment taken outside the app's card form (cash, check, or a card or bank payment
 * taken elsewhere). The server voids the Stripe invoice texted to the customer first, so it
 * cannot be paid twice; if Stripe refuses, nothing changes and this throws the server's message.
 */
export function useRecordPayment() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, paymentMethod }: { id: string; paymentMethod: ManualPaymentMethod }) => {
      await invokeInvoiceRoute('record-payment', { invoiceId: id, paymentMethod }, RECORD_PAYMENT_FALLBACK)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoices'] })
    },
  })
}

export const RECORD_REFUND_FALLBACK = 'Could not record the refund. Please try again.'

/**
 * alc-dfl: Stacey refunded a payment the webhook flagged as paid twice. The server clears the flag
 * and keeps a dated line with her note; the invoice's payment record is not changed.
 */
export function useRecordRefund() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, note }: { id: string; note: string }) => {
      await invokeInvoiceRoute('record-refund', { invoiceId: id, note }, RECORD_REFUND_FALLBACK)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoices'] })
    },
  })
}

export type CreateStripeInvoiceInput =
  | {
      invoiceId: string
      jobData: {
        customer_id: string
        job_id?: string
        service_type: string
        amount: number
        notes?: string
        due_days?: number
      }
      photoPath?: string
    }
  | { existingInvoiceId: string }

export type CreateStripeInvoiceResult = {
  success: boolean
  invoiceId: string
  stripe_invoice_id: string
  hosted_invoice_url: string
  /** The invoice (for this id, or the job's existing one) is already paid; there is nothing to text. */
  alreadyPaid?: boolean
}

export function useCreateStripeInvoice() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: CreateStripeInvoiceInput): Promise<CreateStripeInvoiceResult> => {
      const { data, error } = await api.functions.invoke('send-invoice-sms', {
        body: input,
      })
      // A non-2xx comes back as an ApiError with the raw Response on `error.context`. Show
      // the real failure (Stripe rejection, missing customer, server error) from its body,
      // never the raw body itself.
      if (error) {
        const ctx = (error as { context?: Response }).context
        if (ctx && typeof ctx.text === 'function') {
          const raw = await ctx.text().catch(() => '')
          throw new Error(invoiceErrorMessage(raw))
        }
        throw error
      }
      if (data?.error && !data?.alreadyPaid) throw new Error(invoiceErrorMessage(JSON.stringify(data)))
      return data as CreateStripeInvoiceResult
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoices'] })
    },
  })
}

/** Deletes (soft) an invoice. The server voids its texted Stripe invoice first; if Stripe refuses, nothing changes. */
export function useDeleteInvoice() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      await invokeInvoiceRoute('delete-invoice', { invoiceId: id }, DELETE_INVOICE_FALLBACK)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoices'] })
    },
  })
}
