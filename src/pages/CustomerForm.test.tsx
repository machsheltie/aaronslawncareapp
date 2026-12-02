import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Routes, Route } from 'react-router-dom'
import { fakeApi, type FakeOp, type FakeResult } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import CustomerForm from './CustomerForm'
import { renderWithProviders } from '@/test/render'

const ok = (data: unknown): FakeResult => ({ data, error: null })
const fail = (message: string): FakeResult => ({ data: null, error: new Error(message) })

const existing = {
  id: 'dup-1',
  name: 'John Smith',
  phone: '502-555-0100',
  email: null,
  property_address: '123 Main St',
  property_city: 'Louisville',
  property_state: 'KY',
  property_zip: '40202',
  property_size: 'medium',
  notes: null,
  archived_at: null,
}

function ui() {
  return (
    <Routes>
      <Route path="/customers/new" element={<CustomerForm />} />
      <Route path="/customers/:id/edit" element={<CustomerForm />} />
      <Route path="/customers" element={<p>CUSTOMER LIST PAGE</p>} />
      <Route path="/customers/:id" element={<p>CUSTOMER DETAIL PAGE</p>} />
    </Routes>
  )
}

async function fillNewCustomer(
  user: ReturnType<typeof userEvent.setup>,
  container: HTMLElement,
  v: { name: string; phone: string; address: string },
) {
  await user.type(screen.getByPlaceholderText('John Doe'), v.name)
  await user.type(screen.getByPlaceholderText('502-555-0100'), v.phone)
  await user.type(screen.getByPlaceholderText('123 Main St'), v.address)
  await user.type(screen.getByPlaceholderText('40202'), '40202')
  await user.selectOptions(container.querySelector('select') as HTMLSelectElement, 'medium')
}

// selects in the form, in order: property size, then the add-service row (type, frequency, day)
async function addService(user: ReturnType<typeof userEvent.setup>, container: HTMLElement, type: string) {
  const selects = container.querySelectorAll('select')
  await user.selectOptions(selects[1], type)
  await user.click(screen.getByRole('button', { name: '+ Add Service' }))
}

const customerInserts = () => fakeApi.inserts('customers')
const serviceInserts = () => fakeApi.inserts('customer_services')

describe('CustomerForm: new customer', () => {
  beforeEach(() => {
    fakeApi.reset()
  })

  it('treats the customer as saved when a later service fails, and retries only the missing service', async () => {
    let edgingAttempts = 0
    fakeApi.respond = (op: FakeOp) => {
      if (op.table === 'customers' && op.action === 'insert') return ok({ ...existing, id: 'new-1' })
      if (op.table === 'customer_services' && op.action === 'insert') {
        const row = op.values as { service_type: string }
        if (row.service_type === 'edging' && ++edgingAttempts === 1) return fail('network down')
        return ok({ id: `svc-${row.service_type}`, customer_id: 'new-1', ...row })
      }
      return ok([])
    }
    const user = userEvent.setup()
    const { container } = renderWithProviders(ui(), { route: '/customers/new' })
    await fillNewCustomer(user, container, { name: 'John Smith', phone: '502-555-0100', address: '123 Main St' })
    await addService(user, container, 'mowing')
    await addService(user, container, 'edging')

    await user.click(screen.getByRole('button', { name: 'Add Customer' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/customer saved, but 1 service was not saved/i)
    expect(screen.getByRole('heading', { name: 'New Customer' })).toBeInTheDocument()
    expect(customerInserts()).toHaveLength(1)
    expect(serviceInserts()).toHaveLength(2)

    // Save again: no second customer, and only the failed service is sent again
    await user.click(screen.getByRole('button', { name: 'Save Again' }))
    await screen.findByText('CUSTOMER LIST PAGE')
    expect(customerInserts()).toHaveLength(1)
    expect(serviceInserts()).toHaveLength(3)
    expect(serviceInserts().filter((c) => (c.values as { service_type: string }).service_type === 'mowing')).toHaveLength(1)
    const retried = serviceInserts()[2].values as { service_type: string; customer_id: string }
    expect(retried.service_type).toBe('edging')
    expect(retried.customer_id).toBe('new-1')
  })

  it('stays on the form with an alert when the customer insert itself fails, and nothing is half-saved', async () => {
    let attempts = 0
    fakeApi.respond = (op) => {
      if (op.table === 'customers' && op.action === 'insert') return ++attempts === 1 ? fail('server error') : ok({ ...existing, id: 'new-2' })
      return ok([])
    }
    const user = userEvent.setup()
    const { container } = renderWithProviders(ui(), { route: '/customers/new' })
    await fillNewCustomer(user, container, { name: 'Pat Lee', phone: '502-555-0199', address: '9 Elm St' })
    await user.click(screen.getByRole('button', { name: 'Add Customer' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/server error/)
    expect(screen.getByRole('heading', { name: 'New Customer' })).toBeInTheDocument()
    expect(serviceInserts()).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Add Customer' }))
    await screen.findByText('CUSTOMER LIST PAGE')
    expect(customerInserts()).toHaveLength(2) // the first never existed
  })

  it('warns about a duplicate by phone digits and only creates after Create anyway', async () => {
    fakeApi.respond = (op) => {
      if (op.table === 'customers' && op.action === 'select') return ok([existing])
      if (op.table === 'customers' && op.action === 'insert') return ok({ ...existing, id: 'new-3' })
      return ok([])
    }
    const user = userEvent.setup()
    const { container } = renderWithProviders(ui(), { route: '/customers/new' })
    await fillNewCustomer(user, container, { name: 'Jon Smyth', phone: '(502) 555-0100', address: '5 Oak Ave' })
    await user.click(screen.getByRole('button', { name: 'Add Customer' }))

    const warning = await screen.findByRole('alert')
    expect(warning).toHaveTextContent('John Smith')
    expect(warning).toHaveTextContent('502-555-0100')
    const open = within(warning).getByRole('link', { name: 'Open existing' })
    expect(open).toHaveAttribute('href', '/customers/dup-1')
    expect(customerInserts()).toHaveLength(0)

    await user.click(within(warning).getByRole('button', { name: 'Create anyway' }))
    await screen.findByText('CUSTOMER LIST PAGE')
    expect(customerInserts()).toHaveLength(1)
  })

  it('warns when the name and address match even though the phone differs', async () => {
    fakeApi.respond = (op) => {
      if (op.table === 'customers' && op.action === 'select') return ok([existing])
      return ok({ ...existing, id: 'new-4' })
    }
    const user = userEvent.setup()
    const { container } = renderWithProviders(ui(), { route: '/customers/new' })
    await fillNewCustomer(user, container, { name: '  john smith ', phone: '502-555-9999', address: '123 MAIN ST' })
    await user.click(screen.getByRole('button', { name: 'Add Customer' }))
    expect(await screen.findByRole('link', { name: 'Open existing' })).toBeInTheDocument()
    expect(customerInserts()).toHaveLength(0)
  })

  it('does not warn when the lookup only returns a loose match (different phone, name and address)', async () => {
    fakeApi.respond = (op) => {
      if (op.table === 'customers' && op.action === 'select') return ok([{ ...existing, name: 'John Smithson', property_address: '77 Other Rd', phone: '502-111-0100' }])
      return ok({ ...existing, id: 'new-5' })
    }
    const user = userEvent.setup()
    const { container } = renderWithProviders(ui(), { route: '/customers/new' })
    await fillNewCustomer(user, container, { name: 'John Smith', phone: '502-555-0100', address: '123 Main St' })
    await user.click(screen.getByRole('button', { name: 'Add Customer' }))
    await screen.findByText('CUSTOMER LIST PAGE')
    expect(customerInserts()).toHaveLength(1)
  })

  it('looks up duplicates among active customers only, by name and by the last 7 phone digits', async () => {
    fakeApi.respond = (op) => (op.action === 'insert' ? ok({ ...existing, id: 'new-6' }) : ok([]))
    const user = userEvent.setup()
    const { container } = renderWithProviders(ui(), { route: '/customers/new' })
    await fillNewCustomer(user, container, { name: 'Ann Poe', phone: '(502) 555-0142', address: '8 Pine St' })
    await user.click(screen.getByRole('button', { name: 'Add Customer' }))
    await screen.findByText('CUSTOMER LIST PAGE')
    const lookup = fakeApi.calls.find((c) => c.table === 'customers' && c.action === 'select')
    expect(lookup?.or?.map((f) => f.col)).toEqual(['name', 'phone'])
    expect(lookup?.or?.[0].value).toBe('%Ann Poe%')
    expect(lookup?.or?.[1].value).toBe('%555%0142%')
  })
})

describe('CustomerForm: edit customer', () => {
  beforeEach(() => {
    fakeApi.reset()
  })

  it('shows an alert and does not navigate when the update fails', async () => {
    fakeApi.respond = (op) => {
      if (op.table === 'customers' && op.action === 'select') return ok(existing)
      if (op.table === 'customers' && op.action === 'update') return fail('update refused')
      return ok([])
    }
    const user = userEvent.setup()
    renderWithProviders(ui(), { route: '/customers/dup-1/edit' })
    await screen.findByRole('heading', { name: 'Edit Customer' })
    await waitFor(() => expect(screen.getByPlaceholderText('John Doe')).toHaveValue('John Smith'))
    await user.click(screen.getByRole('button', { name: 'Update Customer' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/update refused/)
    expect(screen.queryByText('CUSTOMER DETAIL PAGE')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Edit Customer' })).toBeInTheDocument()
  })

  it('does not run the duplicate check when editing', async () => {
    fakeApi.respond = (op) => {
      if (op.table === 'customers' && op.action === 'select') return ok(existing)
      if (op.table === 'customers' && op.action === 'update') return ok(existing)
      return ok([])
    }
    const user = userEvent.setup()
    renderWithProviders(ui(), { route: '/customers/dup-1/edit' })
    await waitFor(() => expect(screen.getByPlaceholderText('John Doe')).toHaveValue('John Smith'))
    const selectsBefore = fakeApi.calls.filter((c) => c.table === 'customers' && c.or).length
    await user.click(screen.getByRole('button', { name: 'Update Customer' }))
    await screen.findByText('CUSTOMER DETAIL PAGE')
    expect(fakeApi.calls.filter((c) => c.table === 'customers' && c.or)).toHaveLength(selectsBefore)
  })
})
