import { describe, it, expect, vi } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import type { JobWithCustomer } from '@/hooks/useJobs'

const updateMutate = vi.fn()
let job: JobWithCustomer | undefined
let jobError: unknown = null
const refetchJob = vi.fn()

vi.mock('@/hooks/useJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useJobs')>()),
  useJob: () => ({ data: job, isLoading: false, error: jobError, isError: jobError != null, isFetching: false, refetch: refetchJob }),
  useUpdateJob: () => ({ mutate: updateMutate }),
  useDeleteJob: () => ({ mutate: vi.fn() }),
  useRescheduleJob: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/components/photos/JobPhotos', () => ({ default: () => null }))
vi.mock('@/components/payments/PaymentForm', () => ({ default: () => null }))

import JobDetail from './JobDetail'
import { renderWithProviders } from '@/test/render'
import { ApiError } from '@/lib/api'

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
    jobError = null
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
    jobError = null
    job = prospectVisit('completed')
    renderDetail()
    expect(screen.queryByText('Create Invoice for This Job')).not.toBeInTheDocument()
  })
})

describe('JobDetail when the job does not load', () => {
  it.each([
    ['a network failure', new TypeError('Failed to fetch')],
    ['a 502', new ApiError('Bad Gateway', 'ERROR', 502)],
    ['a 503', new ApiError('Database unavailable', 'DB_UNAVAILABLE', 503)],
  ])('%s shows a retryable error, not "Job not found."', async (_name, err) => {
    job = undefined
    jobError = err
    refetchJob.mockClear()
    const user = userEvent.setup()
    renderDetail()
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this job")
    expect(screen.queryByText('Job not found.')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetchJob).toHaveBeenCalledTimes(1)
  })

  it('the API not-found reply (406 PGRST116) shows "Job not found."', () => {
    job = undefined
    jobError = new ApiError('JSON object requested, multiple (or no) rows returned (0 rows)', 'PGRST116', 406)
    renderDetail()
    expect(screen.getByText('Job not found.')).toBeInTheDocument()
    expect(screen.queryByText("Couldn't load this job")).not.toBeInTheDocument()
  })

  it('offline (paused, no error, no data) says no signal, not "Job not found."', () => {
    job = undefined
    jobError = null
    renderDetail()
    expect(screen.getByRole('alert')).toHaveTextContent("No signal: can't load this job")
    expect(screen.queryByText('Job not found.')).not.toBeInTheDocument()
  })

  it('a failed background refetch keeps showing the cached job', () => {
    job = prospectVisit('scheduled')
    jobError = new ApiError('Bad Gateway', 'ERROR', 502)
    renderDetail()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Pat Lee')).toBeInTheDocument()
  })

  it('a malformed job id (400) shows "Job not found."', () => {
    job = undefined
    jobError = new ApiError('bad id', 'BAD_REQUEST', 400)
    renderDetail()
    expect(screen.getByText('Job not found.')).toBeInTheDocument()
  })
})

describe('JobDetail Cancel job', () => {
  it('is named "Cancel job" and asks first, saying the job will not be rescheduled; declining sends nothing', async () => {
    jobError = null
    job = prospectVisit('scheduled')
    updateMutate.mockClear()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const user = userEvent.setup()
    renderDetail()

    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel job' }))

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(String(confirmSpy.mock.calls[0][0])).toMatch(/not be rescheduled/i)
    expect(updateMutate).not.toHaveBeenCalled()
  })

  it('confirming sends an update with status cancelled', async () => {
    jobError = null
    job = prospectVisit('in_progress')
    updateMutate.mockClear()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderDetail()

    await user.click(screen.getByRole('button', { name: 'Cancel job' }))
    expect(updateMutate).toHaveBeenCalledTimes(1)
    expect(updateMutate).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1', status: 'cancelled' }))
  })
})
