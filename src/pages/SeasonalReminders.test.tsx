import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { fakeApi } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import SeasonalReminders from './SeasonalReminders'
import { renderWithProviders } from '@/test/render'

const template = {
  id: 't1',
  name: 'Fall Aeration Reminder',
  category: 'aeration',
  subject: 'Time to aerate',
  body: 'Book your fall aeration now.',
  created_at: '2026-12-01T00:00:00Z',
}

describe('Seasonal Reminders', () => {
  beforeEach(() => {
    fakeApi.reset()
    fakeApi.respond = () => ({ data: [template], error: null })
  })

  it('does not offer a Send and says email sending is not set up', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const user = userEvent.setup()
    renderWithProviders(<SeasonalReminders />, { route: '/seasonal-reminders' })

    await screen.findByText('Fall Aeration Reminder')
    expect(screen.getAllByText("Email sending isn't set up yet").length).toBeGreaterThan(0)

    const send = screen.queryByRole('button', { name: /send/i })
    if (send) {
      expect(send).toBeDisabled()
      await user.click(send)
    }
    expect(alertSpy).not.toHaveBeenCalled()
    expect(fakeApi.calls.some((o) => o.table === 'customers')).toBe(false)
  })

  it('still lists the template with Edit and Create Template links', async () => {
    renderWithProviders(<SeasonalReminders />, { route: '/seasonal-reminders' })

    expect(await screen.findByText('Fall Aeration Reminder')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Edit' })).toHaveAttribute('href', '/seasonal-reminders/t1/edit')
    expect(screen.getByRole('link', { name: '+ Create Template' })).toBeInTheDocument()
  })
})
