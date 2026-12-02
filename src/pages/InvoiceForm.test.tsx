import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { fakeApi, type FakeOp, type FakeResult } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))
const navigate = vi.hoisted(() => vi.fn())
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}))

import InvoiceForm from './InvoiceForm'
import { renderWithProviders } from '@/test/render'

const customer = { id: 'c1', name: 'Pat Jones', property_address: '1 Main St' }
let insertResult: FakeResult
const failWith = (e: object) => ({ data: null, error: e as unknown as Error })

beforeEach(() => {
  fakeApi.reset()
  insertResult = failWith({ message: 'network down' })
  fakeApi.respond = (op: FakeOp) => {
    if (op.action === 'insert') return insertResult
    if (op.table === 'customers') return { data: [customer], error: null }
    return { data: [], error: null }
  }
})

const submit = () => screen.getByRole('button', { name: 'Create Invoice' })
const subtotal = () => screen.getAllByPlaceholderText('0.00')[0]

async function fillValid(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole('option', { name: /Pat Jones/ })
  await user.selectOptions(screen.getAllByRole('combobox')[0], 'c1')
  await user.type(subtotal(), '45')
}

describe('InvoiceForm save failure', () => {
  it('shows an alert, keeps the typed amount and does not navigate when the save fails', async () => {
    const user = userEvent.setup()
    renderWithProviders(<InvoiceForm />, { route: '/documents/invoices/new' })
    await fillValid(user)
    await user.click(submit())

    const alert = await screen.findByRole('alert')
    expect(alert).toBeVisible()
    expect(alert).toHaveTextContent(/couldn.t create the invoice/i)
    expect(alert).not.toHaveTextContent('network down')
    expect(navigate).not.toHaveBeenCalled()
    expect(subtotal()).toHaveValue(45)
    expect(submit()).toBeEnabled()
  })

  it('tells Stacey to press Save again when the invoice number was taken (23505), not the raw Postgres text', async () => {
    insertResult = failWith({
      code: '23505',
      message: 'duplicate key value violates unique constraint "invoices_invoice_number_key"',
    })
    const user = userEvent.setup()
    renderWithProviders(<InvoiceForm />, { route: '/documents/invoices/new' })
    await fillValid(user)
    await user.click(submit())

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/another invoice just took that number/i)
    expect(alert).toHaveTextContent(/press save again/i)
    expect(alert).not.toHaveTextContent(/duplicate key|violates|constraint/i)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('saves and navigates once when the retry succeeds', async () => {
    const user = userEvent.setup()
    renderWithProviders(<InvoiceForm />, { route: '/documents/invoices/new' })
    await fillValid(user)
    await user.click(submit())
    await screen.findByRole('alert')
    expect(navigate).not.toHaveBeenCalled()

    insertResult = { data: { id: 'inv-1' }, error: null }
    await user.click(submit())
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(navigate).toHaveBeenCalledWith('/documents/invoices')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
