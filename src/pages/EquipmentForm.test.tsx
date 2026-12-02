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

import EquipmentForm from './EquipmentForm'
import { renderWithProviders } from '@/test/render'

let insertResult: FakeResult
beforeEach(() => {
  fakeApi.reset()
  insertResult = { data: null, error: { message: 'network down' } as unknown as Error }
  fakeApi.respond = (op: FakeOp) => (op.action === 'insert' ? insertResult : { data: [], error: null })
})

describe('EquipmentForm save failure', () => {
  it('shows an alert, keeps what was typed and stays put when the save fails, then saves on retry', async () => {
    const user = userEvent.setup()
    renderWithProviders(<EquipmentForm />, { route: '/equipment/new' })
    await user.type(screen.getByPlaceholderText('e.g. Husqvarna Z254'), 'Big Mower')
    await user.click(screen.getByRole('button', { name: 'Add Equipment' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toBeVisible()
    expect(alert).toHaveTextContent(/couldn.t save the equipment/i)
    expect(alert).not.toHaveTextContent('network down')
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('e.g. Husqvarna Z254')).toHaveValue('Big Mower')
    expect(screen.getByRole('button', { name: 'Add Equipment' })).toBeEnabled()

    insertResult = { data: { id: 'eq-1' }, error: null }
    await user.click(screen.getByRole('button', { name: 'Add Equipment' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(navigate).toHaveBeenCalledWith('/equipment/eq-1')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
