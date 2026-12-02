import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JobWithCustomer } from '@/hooks/useJobs'

const createInvoice = vi.fn()
const createStripeInvoice = vi.fn()

vi.mock('@/hooks/useInvoices', () => ({
  useCreateInvoice: () => ({ mutateAsync: createInvoice }),
  useCreateStripeInvoice: () => ({ mutateAsync: createStripeInvoice }),
  useUpdateInvoiceStatus: () => ({ mutateAsync: vi.fn() }),
  useRecordPayment: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('@/hooks/usePhotos', () => ({
  useUploadPhoto: () => ({ mutateAsync: vi.fn() }),
}))

import PaymentMethodModal from './PaymentMethodModal'
import { renderWithProviders } from '@/test/render'

const prospectVisit = {
  id: 'job-1',
  customer_id: null,
  service_type: 'mowing',
  job_type: 'quote_visit',
  estimated_price: 100,
  actual_price: null,
  notes: 'Prospect: Pat Lee | 502-555-0100',
  customer_instructions: '9 Elm St',
  customers: null,
} as unknown as JobWithCustomer

describe('PaymentMethodModal with no customer', () => {
  beforeEach(() => {
    createInvoice.mockReset()
    createStripeInvoice.mockReset()
  })

  it('offers no payment options and never creates an invoice', async () => {
    const onComplete = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()
    renderWithProviders(<PaymentMethodModal isOpen job={prospectVisit} onClose={onClose} onComplete={onComplete} />)

    expect(screen.queryByRole('button', { name: /Text Invoice/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Cash/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Card/ })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Mark completed' }))
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(createInvoice).not.toHaveBeenCalled()
    expect(createStripeInvoice).not.toHaveBeenCalled()
  })
})
