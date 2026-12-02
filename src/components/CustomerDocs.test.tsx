import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import { fakeApi, type FakeOp, type FakeResult } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import CustomerDocs from './CustomerDocs'
import { renderWithProviders } from '@/test/render'

const invoice = {
  id: 'inv-1',
  invoice_number: 'INV-0001',
  invoice_date: '2026-11-01',
  payment_status: 'unpaid',
  total: 120,
  customers: { name: 'John Smith', email: null, phone: '502-555-0100' },
}
const quote = { id: 'q-1', quote_number: 'Q-0001', status: 'sent', quote_date: '2026-11-02', total: 80 }

const down = (): FakeResult => ({ data: null, error: new Error('Server unreachable') })
const rows = (data: unknown[]) => (): FakeResult => ({ data, error: null })

function respondWith(handlers: { quotes: () => FakeResult; invoices: () => FakeResult }) {
  fakeApi.respond = (op: FakeOp) => (op.table === 'quotes' ? handlers.quotes() : handlers.invoices())
}

describe('CustomerDocs', () => {
  beforeEach(() => {
    fakeApi.reset()
  })

  it('says documents could not be loaded, not "No documents yet", when the quotes query fails', async () => {
    respondWith({ quotes: down, invoices: rows([]) })
    renderWithProviders(<CustomerDocs customerId="c1" />)
    expect(await screen.findByText("Couldn't load documents")).toBeInTheDocument()
    expect(screen.queryByText('No documents yet')).not.toBeInTheDocument()
  })

  it('says documents could not be loaded when the invoices query fails', async () => {
    respondWith({ quotes: rows([]), invoices: down })
    renderWithProviders(<CustomerDocs customerId="c1" />)
    expect(await screen.findByText("Couldn't load documents")).toBeInTheDocument()
    expect(screen.queryByText('No documents yet')).not.toBeInTheDocument()
  })

  it('still lists what loaded, with the warning, when only one query fails', async () => {
    respondWith({ quotes: down, invoices: rows([invoice]) })
    renderWithProviders(<CustomerDocs customerId="c1" />)
    expect(await screen.findByText("Couldn't load documents")).toBeInTheDocument()
    expect(screen.getByText('INV-0001')).toBeInTheDocument()
  })

  it('shows "No documents yet" only when both queries succeed and are empty', async () => {
    respondWith({ quotes: rows([]), invoices: rows([]) })
    renderWithProviders(<CustomerDocs customerId="c1" />)
    expect(await screen.findByText('No documents yet')).toBeInTheDocument()
    expect(screen.queryByText("Couldn't load documents")).not.toBeInTheDocument()
  })

  it('lists quotes and invoices when both load', async () => {
    respondWith({ quotes: rows([quote]), invoices: rows([invoice]) })
    renderWithProviders(<CustomerDocs customerId="c1" />)
    expect(await screen.findByText('Q-0001')).toBeInTheDocument()
    expect(screen.getByText('INV-0001')).toBeInTheDocument()
  })
})
