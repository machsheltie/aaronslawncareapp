import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JobWithCustomer } from '@/hooks/useJobs'

// alc-lwo: finishing a job on weak signal. The real hooks and the real api client run against a
// fake server (global fetch). A "dropped reply" means the server did the work but the phone never
// heard back, so the app sees a network error and Aaron taps again.

vi.mock('@/hooks/usePhotos', () => ({ useUploadPhoto: () => ({ mutateAsync: vi.fn() }) }))

import PaymentMethodModal from './PaymentMethodModal'
import { renderWithProviders } from '@/test/render'

type Row = Record<string, unknown>
type Filter = { col: string; op: string; value: unknown }

const JOB_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CUSTOMER = { name: 'Jane Doe', email: null, phone: '502-555-0100' }

const server = {
  invoices: [] as Row[],
  jobUpdates: [] as Row[],
  calls: [] as Array<{ path: string; body: any }>,
  // Requests whose next reply is dropped after the server has done the work, and requests whose
  // next attempt fails outright with a server error. Keyed by path, or 'table.action' for /api/query.
  dropNext: new Set<string>(),
  failNext: new Set<string>(),
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const matches = (row: Row, filters: Filter[] = []) =>
  filters.every((f) => {
    if (f.op === 'eq') return row[f.col] === f.value
    if (f.op === 'is') return (row[f.col] ?? null) === f.value
    if (f.op === 'like') return String(row[f.col]).startsWith(String(f.value).replace(/%$/, ''))
    throw new Error(`fake server: unsupported filter ${f.op}`)
  })

const withCustomer = (row: Row) => ({ ...row, customers: CUSTOMER })
const liveForJob = (jobId: unknown) => server.invoices.find((r) => r.job_id === jobId && r.deleted_at == null)

function handleQuery(body: any): Response {
  if (body.table === 'invoices' && body.action === 'insert') {
    const v = body.values as Row
    if (v.job_id && liveForJob(v.job_id)) {
      return json(400, {
        error: { code: '23505', message: 'duplicate key value violates unique constraint "invoices_one_live_per_job"' },
      })
    }
    const row: Row = { id: crypto.randomUUID(), payment_status: 'unpaid', deleted_at: null, stripe_invoice_url: null, ...v }
    server.invoices.push(row)
    return json(200, { data: body.single ? withCustomer(row) : [withCustomer(row)] })
  }
  if (body.table === 'invoices' && body.action === 'select') {
    let rows = server.invoices.filter((r) => matches(r, body.filters)).map(withCustomer)
    if (body.limit !== undefined) rows = rows.slice(0, body.limit)
    if (body.single) return rows.length === 1 ? json(200, { data: rows[0] }) : json(400, { error: { code: 'PGRST116', message: 'not one row' } })
    return json(200, { data: rows })
  }
  if (body.table === 'jobs' && body.action === 'update') {
    server.jobUpdates.push({ ...(body.values as Row), filters: body.filters })
    return json(200, { data: { id: JOB_ID, ...(body.values as Row), customers: CUSTOMER } })
  }
  throw new Error(`fake server: unexpected query ${JSON.stringify(body)}`)
}

function handleRecordPayment(body: any): Response {
  const row = server.invoices.find((r) => r.id === body.invoiceId)
  if (!row) return json(404, { error: 'Invoice not found' })
  if (row.payment_status === 'paid') return json(400, { error: 'Invoice already paid' })
  row.payment_status = 'paid'
  row.payment_method = body.paymentMethod
  return json(200, { success: true, invoiceId: row.id, stripe_invoice: 'none' })
}

// The real route: a retry with the same id, or a job that already has a live invoice, gets that invoice.
function handleSendInvoice(body: any): Response {
  let row = server.invoices.find((r) => r.id === body.invoiceId) ?? liveForJob(body.jobData.job_id)
  if (row?.payment_status === 'paid') return json(200, { error: 'Invoice already paid', alreadyPaid: true, invoiceId: row.id })
  if (!row) {
    row = { id: body.invoiceId, job_id: body.jobData.job_id, customer_id: body.jobData.customer_id, payment_status: 'unpaid', deleted_at: null }
    server.invoices.push(row)
  }
  row.stripe_invoice_id ??= `in_${server.invoices.length}`
  row.stripe_invoice_url ??= `https://invoice.stripe.com/i/${row.stripe_invoice_id}`
  return json(200, { success: true, invoiceId: row.id, stripe_invoice_id: row.stripe_invoice_id, hosted_invoice_url: row.stripe_invoice_url })
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = String(input)
  const body = init?.body ? JSON.parse(String(init.body)) : undefined
  server.calls.push({ path, body })
  const key = path === '/api/query' ? `${body.table}.${body.action}` : path
  if (server.failNext.delete(key)) return json(503, { error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable' } })
  let res: Response
  if (path === '/api/query') res = handleQuery(body)
  else if (path === '/api/stripe/record-payment') res = handleRecordPayment(body)
  else if (path === '/api/stripe/send-invoice') res = handleSendInvoice(body)
  else throw new Error(`fake server: unexpected ${path}`)
  // The work is done; the reply is lost on the way back.
  if (server.dropNext.delete(key)) throw new TypeError('Failed to fetch')
  return res
}

const customerJob = {
  id: JOB_ID,
  customer_id: CUSTOMER_ID,
  service_type: 'mowing',
  job_type: 'service',
  status: 'in_progress',
  estimated_price: 45,
  actual_price: null,
  customers: { ...CUSTOMER },
} as unknown as JobWithCustomer

function renderModal() {
  const onComplete = vi.fn()
  const onClose = vi.fn()
  renderWithProviders(<PaymentMethodModal isOpen job={customerJob} onClose={onClose} onComplete={onComplete} />)
  return { onComplete, onClose }
}

const invoiceInserts = () => server.calls.filter((c) => c.path === '/api/query' && c.body.table === 'invoices' && c.body.action === 'insert')

beforeEach(() => {
  server.invoices = []
  server.jobUpdates = []
  server.calls = []
  server.dropNext.clear()
  server.failNext.clear()
  vi.stubGlobal('fetch', vi.fn(fakeFetch))
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('PaymentMethodModal on weak signal (alc-lwo)', () => {
  it('Cash retried after the invoice reply was dropped ends with one paid invoice and the job completed once', async () => {
    const user = userEvent.setup()
    const { onComplete } = renderModal()
    server.dropNext.add('invoices.insert') // the invoice insert succeeds, its reply is lost

    await user.click(screen.getByRole('button', { name: /Cash/ }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(server.invoices).toHaveLength(1)
    expect(server.jobUpdates).toHaveLength(0)
    expect(onComplete).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /Cash/ }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))

    expect(invoiceInserts()).toHaveLength(2) // the retry tried, and the database refused a second
    expect(server.invoices).toHaveLength(1)
    expect(server.invoices[0]).toMatchObject({ job_id: JOB_ID, payment_status: 'paid', payment_method: 'cash' })
    expect(server.jobUpdates).toHaveLength(1)
    expect(server.jobUpdates[0]).toMatchObject({ status: 'completed', filters: [{ col: 'id', op: 'eq', value: JOB_ID }] })
  })

  it('Cash retried after the record-payment reply was dropped does not record it twice', async () => {
    const user = userEvent.setup()
    const { onComplete } = renderModal()
    server.dropNext.add('/api/stripe/record-payment')

    await user.click(screen.getByRole('button', { name: /Cash/ }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Cash/ }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))

    expect(server.invoices).toHaveLength(1)
    expect(server.calls.filter((c) => c.path === '/api/stripe/record-payment')).toHaveLength(1)
    expect(server.jobUpdates).toHaveLength(1)
  })

  it('Text Invoice retried after a dropped reply resends the same invoice id and gets the same link', async () => {
    const user = userEvent.setup()
    renderModal()
    server.dropNext.add('/api/stripe/send-invoice')

    await user.click(screen.getByRole('button', { name: /Text Invoice/ }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Text Invoice/ }))
    expect(await screen.findByText('Invoice ready to text')).toBeInTheDocument()

    const sends = server.calls.filter((c) => c.path === '/api/stripe/send-invoice')
    expect(sends).toHaveLength(2)
    expect(sends[1].body.invoiceId).toBe(sends[0].body.invoiceId)
    expect(server.invoices).toHaveLength(1)
    expect(screen.getByText(/https:\/\/invoice\.stripe\.com\/i\/in_1/)).toBeInTheDocument()
  })

  it('Card Now after Cash already recorded the job is not charged again; the job is completed once', async () => {
    server.invoices.push({ id: 'inv-paid', job_id: JOB_ID, customer_id: CUSTOMER_ID, payment_status: 'paid', deleted_at: null })
    const user = userEvent.setup()
    const onCardNow = vi.fn()
    const onComplete = vi.fn()
    renderWithProviders(
      <PaymentMethodModal isOpen job={customerJob} onClose={vi.fn()} onComplete={onComplete} onCardNow={onCardNow} />,
    )
    await user.click(screen.getByRole('button', { name: /Card Now/ }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    expect(onCardNow).not.toHaveBeenCalled()
    expect(server.invoices).toHaveLength(1)
    expect(server.jobUpdates).toHaveLength(1)
  })

  it('Text Invoice for a job whose invoice is already paid completes the job without a text', async () => {
    server.invoices.push({ id: 'inv-paid', job_id: JOB_ID, customer_id: CUSTOMER_ID, payment_status: 'paid', deleted_at: null })
    const user = userEvent.setup()
    const { onComplete } = renderModal()
    await user.click(screen.getByRole('button', { name: /Text Invoice/ }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Invoice ready to text')).not.toBeInTheDocument()
    expect(server.jobUpdates).toHaveLength(1)
  })

  it('when marking the job complete fails, it says so, keeps the invoice, and retrying completes it once', async () => {
    const user = userEvent.setup()
    const { onComplete, onClose } = renderModal()
    server.failNext.add('jobs.update')

    await user.click(screen.getByRole('button', { name: /Cash/ }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/not marked complete/i)
    expect(onComplete).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    // the payment options are gone: only finishing the job is offered
    expect(screen.queryByRole('button', { name: /Cash/ })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Mark job complete/ }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    expect(server.invoices).toHaveLength(1)
    expect(invoiceInserts()).toHaveLength(1)
    expect(server.jobUpdates).toHaveLength(1)
  })
})
