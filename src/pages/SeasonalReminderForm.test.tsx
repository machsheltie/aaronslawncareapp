import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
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

import SeasonalReminderForm from './SeasonalReminderForm'
import { renderWithProviders } from '@/test/render'

let insertResult: FakeResult
beforeEach(() => {
  fakeApi.reset()
  insertResult = { data: null, error: { message: 'network down' } as unknown as Error }
  fakeApi.respond = (op: FakeOp) => (op.action === 'insert' ? insertResult : { data: [], error: null })
})

describe('SeasonalReminderForm save failure', () => {
  it('shows an alert, keeps what was typed and does not navigate when the save fails', async () => {
    const user = userEvent.setup()
    renderWithProviders(<SeasonalReminderForm />, { route: '/seasonal-reminders/new' })
    await user.type(screen.getByPlaceholderText('e.g. Spring Aeration Reminder'), 'Spring aeration')
    await user.type(screen.getByPlaceholderText(/Spring is here/), 'Time to aerate')
    await user.type(screen.getByPlaceholderText('Write the email body here...'), 'Hello there')
    await user.click(screen.getByRole('button', { name: 'Create Template' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toBeVisible()
    expect(alert).toHaveTextContent(/couldn.t save the template/i)
    expect(alert).not.toHaveTextContent('network down')
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('e.g. Spring Aeration Reminder')).toHaveValue('Spring aeration')
    expect(screen.getByRole('button', { name: 'Create Template' })).toBeEnabled()
  })
})
