import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { fakeApi, type FakeOp, type FakeResult } from '@/test/fakeApi'

type UploadResult = { error: unknown }
const storage = vi.hoisted(() => ({ upload: undefined as unknown as (...a: unknown[]) => Promise<UploadResult> }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: {
    ...(await import('@/test/fakeApi')).fakeApi.api,
    storage: { from: () => ({ upload: (...a: unknown[]) => storage.upload(...a) }) },
  },
}))
const navigate = vi.hoisted(() => vi.fn())
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}))

import ExpenseForm from './ExpenseForm'
import { renderWithProviders } from '@/test/render'

let insertResult: FakeResult
let uploadResult: UploadResult
let uploadCalls: number
beforeEach(() => {
  fakeApi.reset()
  insertResult = { data: null, error: { message: 'network down' } as unknown as Error }
  uploadResult = { error: null }
  uploadCalls = 0
  storage.upload = async () => {
    uploadCalls++
    return uploadResult
  }
  fakeApi.respond = (op: FakeOp) => (op.action === 'insert' ? insertResult : { data: [], error: null })
})

const amountInput = () => screen.getAllByPlaceholderText('0.00')[0]
const submit = () => screen.getByRole('button', { name: 'Add Expense' })
const receipt = () => new File(['x'], 'receipt.jpg', { type: 'image/jpeg' })

describe('ExpenseForm save failure', () => {
  it('shows an alert, keeps the typed amount and does not navigate when the save fails, then saves on retry', async () => {
    const user = userEvent.setup()
    renderWithProviders(<ExpenseForm />, { route: '/expenses/new' })
    await user.type(amountInput(), '12.50')
    await user.click(submit())

    const alert = await screen.findByRole('alert')
    expect(alert).toBeVisible()
    expect(alert).toHaveTextContent(/couldn.t save the expense/i)
    expect(alert).not.toHaveTextContent('network down')
    expect(navigate).not.toHaveBeenCalled()
    expect(amountInput()).toHaveValue(12.5)
    expect(submit()).toBeEnabled()

    insertResult = { data: { id: 'e1' }, error: null }
    await user.click(submit())
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(navigate).toHaveBeenCalledWith('/expenses')
  })

  it('says the receipt could not be uploaded and the expense was not saved, and never inserts', async () => {
    uploadResult = { error: { message: 'payload too large' } }
    const user = userEvent.setup()
    const { container } = renderWithProviders(<ExpenseForm />, { route: '/expenses/new' })
    await user.type(amountInput(), '12.50')
    await user.upload(container.querySelector('input[type="file"]') as HTMLInputElement, receipt())
    await user.click(submit())

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/receipt could not be uploaded/i)
    expect(alert).toHaveTextContent(/expense was not saved/i)
    expect(alert).not.toHaveTextContent('payload too large')
    expect(fakeApi.inserts('expenses')).toHaveLength(0)
    expect(navigate).not.toHaveBeenCalled()
    expect(amountInput()).toHaveValue(12.5)
  })

  it('does not upload the receipt a second time when only the insert failed', async () => {
    const user = userEvent.setup()
    const { container } = renderWithProviders(<ExpenseForm />, { route: '/expenses/new' })
    await user.type(amountInput(), '12.50')
    await user.upload(container.querySelector('input[type="file"]') as HTMLInputElement, receipt())
    await user.click(submit())
    await screen.findByRole('alert')
    insertResult = { data: { id: 'e1' }, error: null }
    await user.click(submit())
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(uploadCalls).toBe(1)
  })
})
