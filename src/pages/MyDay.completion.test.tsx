import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JobWithCustomer } from '@/hooks/useJobs'

// alc-lwo: if the job cannot be marked complete after the invoice is saved, Aaron sees why, and
// My Day does not fall back to the 'Take a Photo' prompt (which led him to invoice the job again).

const updateJob = vi.fn()
const updateJobAsync = vi.fn()
const createInvoice = vi.fn()
const recordPayment = vi.fn()
const refetchJobs = vi.fn()
let jobs: JobWithCustomer[] = []

vi.mock('@/hooks/useJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useJobs')>()),
  useJobs: () => ({ data: jobs, isLoading: false, isError: false, isSuccess: true, isFetching: false, refetch: refetchJobs }),
  useUpdateJob: () => ({ mutate: updateJob, mutateAsync: updateJobAsync, isPending: false }),
  useCreateJob: () => ({ mutateAsync: vi.fn() }),
  useRescheduleJob: () => ({ mutate: vi.fn(), isPending: false }),
  useRainDay: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/hooks/useInvoices', () => ({
  useCreateInvoice: () => ({ mutateAsync: createInvoice }),
  useCreateStripeInvoice: () => ({ mutateAsync: vi.fn() }),
  useRecordPayment: () => ({ mutateAsync: recordPayment }),
}))
vi.mock('@/hooks/usePhotos', () => ({ useUploadPhoto: () => ({ mutateAsync: vi.fn() }) }))
vi.mock('@/hooks/useCustomers', () => ({
  useCreateCustomer: () => ({ mutateAsync: vi.fn() }),
  useCustomers: () => ({ data: [] }),
}))
vi.mock('@/hooks/useReminders', () => ({
  useTodayReminders: () => ({ data: [] }),
  useCompleteReminder: () => ({ mutate: vi.fn() }),
  useCreateReminder: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('@/hooks/useRecurringSchedules', () => ({
  useGenerateUpcomingJobs: () => ({ mutate: vi.fn() }),
  useSkipWeek: () => ({ mutate: vi.fn() }),
}))
vi.mock('@/lib/routeOptimizer', () => ({
  geocodeAddress: async () => null,
  optimizeRoute: () => ({ ordered: [], totalMiles: 0 }),
  openInMapsApp: () => {},
}))

import MyDay from './MyDay'
import { renderWithProviders } from '@/test/render'

const mowing = {
  id: 'job-9',
  customer_id: 'cust-9',
  service_type: 'mowing',
  scheduled_date: '2026-12-02',
  status: 'in_progress',
  job_type: 'service',
  estimated_price: 45,
  actual_price: null,
  notes: null,
  customer_instructions: null,
  recurring_schedule_id: null,
  customers: { name: 'Jane Doe', phone: '502-555-0100', email: null, property_address: '1 Main St', property_city: null, property_state: null, property_zip: null },
} as unknown as JobWithCustomer

async function finishWithCash(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Finished' }))
  expect(screen.getByText(/Take a Photo/)).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: /Skip Photo/ }))
  await user.click(screen.getByRole('button', { name: /Cash/ }))
}

describe('MyDay finishing a job (alc-lwo)', () => {
  beforeEach(() => {
    jobs = [mowing]
    createInvoice.mockResolvedValue({ id: 'inv-1', payment_status: 'unpaid' })
    recordPayment.mockResolvedValue(undefined)
  })

  it('when marking the job complete fails, shows the error and not the Take a Photo prompt', async () => {
    updateJobAsync.mockRejectedValueOnce(new Error('Database unavailable'))
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await finishWithCash(user)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/not marked complete/i)
    expect(alert).toHaveTextContent('Database unavailable')
    expect(screen.queryByText(/Take a Photo/)).not.toBeInTheDocument()
    expect(createInvoice).toHaveBeenCalledTimes(1)
    expect(recordPayment).toHaveBeenCalledTimes(1)

    // Retrying finishes the job without invoicing it again.
    updateJobAsync.mockResolvedValueOnce({ ...mowing, status: 'completed' })
    await user.click(screen.getByRole('button', { name: /Mark job complete/ }))
    await waitFor(() => expect(screen.queryByText(/How is Jane Doe paying/)).not.toBeInTheDocument())
    expect(screen.queryByText(/Take a Photo/)).not.toBeInTheDocument()
    expect(createInvoice).toHaveBeenCalledTimes(1)
    expect(recordPayment).toHaveBeenCalledTimes(1)
    expect(updateJobAsync).toHaveBeenCalledTimes(2)
    expect(updateJobAsync.mock.calls[1][0]).toMatchObject({ id: 'job-9', status: 'completed' })
  })

  it('while the job is being marked complete, the Take a Photo prompt does not come back', async () => {
    let finish: (v: unknown) => void = () => {}
    updateJobAsync.mockImplementationOnce(() => new Promise((res) => (finish = res)))
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await finishWithCash(user)

    await waitFor(() => expect(updateJobAsync).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/Take a Photo/)).not.toBeInTheDocument()
    finish({ ...mowing, status: 'completed' })
    await waitFor(() => expect(refetchJobs).toHaveBeenCalled())
    expect(screen.queryByText(/Take a Photo/)).not.toBeInTheDocument()
  })
})
