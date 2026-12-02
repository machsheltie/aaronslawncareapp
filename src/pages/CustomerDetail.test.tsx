import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Routes, Route } from 'react-router-dom'
import { fakeApi } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import CustomerDetail from './CustomerDetail'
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
  property_size: 'medium',
  notes: null,
  is_active: true,
  created_at: '2026-01-01T00:00:00Z',
  archived_at: null,
}

function ui() {
  return (
    <Routes>
      <Route path="/customers/:id" element={<CustomerDetail />} />
      <Route path="/customers" element={<p>CUSTOMER LIST PAGE</p>} />
    </Routes>
  )
}

describe('CustomerDetail', () => {
  beforeEach(() => {
    fakeApi.reset()
  })

  it('shows the error and stays on the page when archiving fails', async () => {
    fakeApi.respond = (op) => {
      if (op.table === 'customers' && op.action === 'update') return { data: null, error: new Error('Server unreachable') }
      if (op.table === 'customers') return { data: customer, error: null }
      return { data: [], error: null }
    }
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderWithProviders(ui(), { route: '/customers/c1' })

    await user.click(await screen.findByRole('button', { name: 'Archive' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Couldn't archive the customer: Server unreachable/)
    expect(screen.queryByText('CUSTOMER LIST PAGE')).not.toBeInTheDocument()
  })

  it('shows the error when unarchiving fails', async () => {
    fakeApi.respond = (op) => {
      if (op.table === 'customers' && op.action === 'update') return { data: null, error: new Error('Server unreachable') }
      if (op.table === 'customers') return { data: { ...customer, archived_at: '2026-12-01T00:00:00Z' }, error: null }
      return { data: [], error: null }
    }
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderWithProviders(ui(), { route: '/customers/c1' })

    await user.click(await screen.findByRole('button', { name: 'Unarchive' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't unarchive the customer: Server unreachable/)
  })

  it('links to the Recurring schedules page when the customer has a schedule', async () => {
    fakeApi.respond = (op) => {
      if (op.table === 'customers') return { data: customer, error: null }
      if (op.table === 'recurring_schedules') {
        return { data: [{ id: 's1', service_type: 'mowing', frequency: 'weekly', is_active: true, paused_at: null }], error: null }
      }
      return { data: [], error: null }
    }
    renderWithProviders(ui(), { route: '/customers/c1' })

    const link = await screen.findByRole('link', { name: /recurring schedule/i })
    expect(link).toHaveAttribute('href', '/schedules')
    expect(await screen.findByText(/Mowing/)).toBeInTheDocument()
  })

  it('shows no schedule link for a customer without a schedule', async () => {
    fakeApi.respond = (op) => (op.table === 'customers' ? { data: customer, error: null } : { data: [], error: null })
    renderWithProviders(ui(), { route: '/customers/c1' })

    await screen.findByText('John Smith')
    expect(screen.queryByRole('link', { name: /recurring schedule/i })).not.toBeInTheDocument()
  })
})
