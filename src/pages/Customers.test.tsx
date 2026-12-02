import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { fakeApi } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import Customers from './Customers'
import { renderWithProviders } from '@/test/render'

const customer = {
  id: 'c1',
  name: 'John Smith',
  phone: '502-555-0100',
  email: null,
  property_address: '123 Main St',
  property_city: 'Louisville',
  property_state: 'KY',
  property_zip: '40202',
  notes: null,
  archived_at: null,
}

describe('Customers list', () => {
  beforeEach(() => {
    fakeApi.reset()
  })

  it('shows the error when archiving fails', async () => {
    fakeApi.respond = (op) =>
      op.action === 'update'
        ? { data: null, error: new Error('Server unreachable') }
        : { data: [customer], error: null }
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderWithProviders(<Customers />, { route: '/customers' })

    await user.click(await screen.findByRole('button', { name: 'Archive' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Couldn't archive the customer/)
    expect(alert).toHaveTextContent('Server unreachable')
  })

  it('shows the error when unarchiving fails', async () => {
    fakeApi.respond = (op) =>
      op.action === 'update'
        ? { data: null, error: new Error('Server unreachable') }
        : { data: [{ ...customer, archived_at: '2026-12-01T00:00:00Z' }], error: null }
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderWithProviders(<Customers />, { route: '/customers' })

    await user.click(await screen.findByRole('checkbox', { name: /show archived/i }))
    await user.click(await screen.findByRole('button', { name: 'Unarchive' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't unarchive the customer: Server unreachable/)
  })
})
