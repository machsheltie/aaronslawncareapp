import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JobWithCustomer } from '@/hooks/useJobs'

const createInvoice = vi.fn()
const createStripeInvoice = vi.fn()
const recordPayment = vi.fn()
const uploadPhoto = vi.fn()

vi.mock('@/hooks/useInvoices', () => ({
  useCreateInvoice: () => ({ mutateAsync: createInvoice }),
  useCreateStripeInvoice: () => ({ mutateAsync: createStripeInvoice }),
  useUpdateInvoiceStatus: () => ({ mutateAsync: vi.fn() }),
  useRecordPayment: () => ({ mutateAsync: recordPayment }),
}))
vi.mock('@/hooks/usePhotos', () => ({
  useUploadPhoto: () => ({ mutateAsync: uploadPhoto }),
}))
// The modal marks the job completed itself (alc-lwo).
const updateJob = vi.fn()
vi.mock('@/hooks/useJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useJobs')>()),
  useUpdateJob: () => ({ mutateAsync: updateJob }),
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

    updateJob.mockResolvedValue({ ...prospectVisit, status: 'completed' })
    await user.click(screen.getByRole('button', { name: 'Mark completed' }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    expect(updateJob).toHaveBeenCalledTimes(1)
    expect(updateJob.mock.calls[0][0]).toMatchObject({ id: 'job-1', status: 'completed' })
    // onClose means backing out; the parent closes the modal on onComplete
    expect(onClose).not.toHaveBeenCalled()
    expect(createInvoice).not.toHaveBeenCalled()
    expect(createStripeInvoice).not.toHaveBeenCalled()
  })
})

const customerJob = {
  id: 'job-9',
  customer_id: 'cust-1',
  service_type: 'mowing',
  job_type: 'service',
  estimated_price: 80,
  actual_price: null,
  customers: { name: 'Dana Fox', phone: '502-555-0111' },
} as unknown as JobWithCustomer

const photo = new File(['x'], 'yard.jpg', { type: 'image/jpeg' })

describe('PaymentMethodModal after photo (alc-wum)', () => {
  beforeEach(() => {
    for (const m of [createInvoice, createStripeInvoice, recordPayment, uploadPhoto, updateJob]) m.mockReset()
    createInvoice.mockResolvedValue({ id: 'inv-1', payment_status: 'unpaid' })
    recordPayment.mockResolvedValue({})
    updateJob.mockResolvedValue({})
    uploadPhoto.mockResolvedValue({ storage_path: 'job-9/1-after.jpg' })
  })

  const open = (props: Partial<React.ComponentProps<typeof PaymentMethodModal>> = {}) =>
    renderWithProviders(
      <PaymentMethodModal isOpen job={customerJob} photoFile={photo} onClose={vi.fn()} onComplete={vi.fn()} {...props} />,
    )

  it.each([
    ['Cash', /Cash/],
    ['Check', /Check/],
    ['Card', /Card Now/],
  ])('%s uploads the photo once as an after photo', async (_name, button) => {
    const user = userEvent.setup()
    open({ onCardNow: vi.fn() })
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(updateJob).toHaveBeenCalled())
    expect(uploadPhoto).toHaveBeenCalledTimes(1)
    expect(uploadPhoto).toHaveBeenCalledWith({ jobId: 'job-9', file: photo, photoType: 'after' })
  })

  it('Text uploads once and gives the same path to the Stripe invoice', async () => {
    createStripeInvoice.mockResolvedValue({ hosted_invoice_url: 'https://pay.example/i/1' })
    const user = userEvent.setup()
    open()
    await user.click(screen.getByRole('button', { name: /Text Invoice/ }))
    await screen.findByText('Invoice ready to text')
    expect(uploadPhoto).toHaveBeenCalledTimes(1)
    expect(createStripeInvoice.mock.calls[0][0].photoPath).toBe('job-9/1-after.jpg')
  })

  it('closing without choosing a method uploads nothing', async () => {
    const onClose = vi.fn()
    const user = userEvent.setup()
    open({ onClose })
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
    expect(uploadPhoto).not.toHaveBeenCalled()
  })

  it('a failed upload still records the payment, warns, and Retry saves the photo', async () => {
    uploadPhoto.mockRejectedValueOnce(new Error('storage down'))
    const onComplete = vi.fn()
    const user = userEvent.setup()
    open({ onComplete })
    await user.click(screen.getByRole('button', { name: /Cash/ }))
    await screen.findByText(/Photo didn't save/)
    expect(recordPayment).toHaveBeenCalledTimes(1)
    expect(updateJob).toHaveBeenCalledTimes(1)
    expect(onComplete).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    expect(uploadPhoto).toHaveBeenCalledTimes(2)
    expect(recordPayment).toHaveBeenCalledTimes(1)
  })

  it('the warning can be dismissed without the photo', async () => {
    uploadPhoto.mockRejectedValue(new Error('storage down'))
    const onComplete = vi.fn()
    const user = userEvent.setup()
    open({ onComplete })
    await user.click(screen.getByRole('button', { name: /Check/ }))
    await screen.findByText(/Photo didn't save/)
    await user.click(screen.getByRole('button', { name: /Continue without the photo/ }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
  })
})
