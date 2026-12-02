import { describe, it, expect, vi } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import type { JobWithCustomer } from '@/hooks/useJobs'

const updateMutate = vi.fn()
let job: JobWithCustomer

vi.mock('@/hooks/useJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useJobs')>()),
  useJob: () => ({ data: job, isLoading: false, error: null }),
  useUpdateJob: () => ({ mutate: updateMutate }),
  useDeleteJob: () => ({ mutate: vi.fn() }),
  useRescheduleJob: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/components/photos/JobPhotos', () => ({ default: () => null }))
vi.mock('@/components/payments/PaymentForm', () => ({ default: () => null }))

import JobDetail from './JobDetail'
import { renderWithProviders } from '@/test/render'

function prospectVisit(status: string): JobWithCustomer {
  return {
    id: 'job-1',
    customer_id: null,
    service_type: 'mowing',
    scheduled_date: '2026-12-10',
    status,
    job_type: 'quote_visit',
    estimated_price: null,
    actual_price: null,
    notes: 'Address: 9 Elm St\nProspect: Pat Lee | 502-555-0100',
    customer_instructions: '9 Elm St, Louisville KY',
    customers: null,
  } as unknown as JobWithCustomer
}

function renderDetail() {
  return renderWithProviders(
    <Routes>
      <Route path="/jobs/:id" element={<JobDetail />} />
    </Routes>,
    { route: '/jobs/job-1' },
  )
}

describe('JobDetail for a quote visit with no customer', () => {
  it('shows the prospect and completes without opening the payment modal', async () => {
    job = prospectVisit('in_progress')
    const user = userEvent.setup()
    renderDetail()

    expect(screen.getByText('Pat Lee')).toBeInTheDocument()
    expect(screen.getByText('502-555-0100')).toBeInTheDocument()
    expect(screen.getByText('Address').nextElementSibling).toHaveTextContent('9 Elm St, Louisville KY')

    await user.click(screen.getByRole('button', { name: 'Complete Job' }))
    expect(screen.queryByText(/How is/)).not.toBeInTheDocument()
    expect(updateMutate).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1', status: 'completed' }))
  })

  it('does not offer to create an invoice once completed', () => {
    job = prospectVisit('completed')
    renderDetail()
    expect(screen.queryByText('Create Invoice for This Job')).not.toBeInTheDocument()
  })
})
