import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen } from '@testing-library/react'
import { QueryClient, onlineManager } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import type { JobWithCustomer } from '@/hooks/useJobs'

const updateMutate = vi.fn()
const deleteMutate = vi.fn()
const rescheduleMutate = vi.fn()
let updatePending = false
const hookOptions: Record<string, unknown> = {}
let job: JobWithCustomer | undefined
let jobError: unknown = null
let useRealJob = false
const refetchJob = vi.fn()

vi.mock('@/hooks/useJobs', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/hooks/useJobs')>()
  return {
  ...original,
  useJob: (id: string | undefined) => useRealJob ? original.useJob(id) : ({ data: job, isLoading: false, error: jobError, isError: jobError != null, isFetching: false, refetch: refetchJob }),
  useUpdateJob: (o?: unknown) => (hookOptions.update = o, { mutate: updateMutate, isPending: updatePending }),
  useDeleteJob: (o?: unknown) => (hookOptions.delete = o, { mutate: deleteMutate, isPending: false }),
  useRescheduleJob: (o?: unknown) => (hookOptions.reschedule = o, { mutate: rescheduleMutate, isPending: false }),
  }
})
vi.mock('@/components/photos/JobPhotos', () => ({ default: () => null }))
vi.mock('@/components/payments/PaymentForm', () => ({ default: () => null }))

import JobDetail from './JobDetail'
import { renderWithProviders } from '@/test/render'
import { ApiError } from '@/lib/api'
import { FIELD_MUTATION } from '@/lib/queryClient'
import { seedJobDetails } from '@/hooks/useJobs'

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
    expect(updateMutate).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1', status: 'completed' }), expect.anything())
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

  it("confirming sends an update with status cancelled, marked cancel_reason 'manual' so resuming a paused schedule never brings it back (alc-a66)", async () => {
    jobError = null
    job = prospectVisit('in_progress')
    updateMutate.mockClear()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderDetail()

    await user.click(screen.getByRole('button', { name: 'Cancel job' }))
    expect(updateMutate).toHaveBeenCalledTimes(1)
    expect(updateMutate).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1', status: 'cancelled', cancel_reason: 'manual' }), expect.anything())
  })
})

const noSignal = () => new TypeError('Failed to fetch')

describe('JobDetail actions that fail (alc-9ii)', () => {
  beforeEach(() => {
    jobError = null
    updatePending = false
    job = { ...prospectVisit('scheduled'), notes: null } as JobWithCustomer
  })

  async function typeNote(user: ReturnType<typeof userEvent.setup>, text: string) {
    await user.click(screen.getByRole('button', { name: '+ Add note' }))
    await user.type(screen.getByPlaceholderText('Add a note...'), text)
  }

  it('a note Save that fails keeps the editor open with the typed text and shows an alert', async () => {
    updateMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderDetail()
    await typeNote(user, 'Gate code 4471')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByPlaceholderText('Add a note...')).toHaveValue('Gate code 4471')
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save the note")
    expect(screen.getByRole('alert')).toHaveTextContent('No signal')
  })

  it('a note Save that goes through closes the editor', async () => {
    updateMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.())
    const user = userEvent.setup()
    renderDetail()
    await typeNote(user, 'Gate code 4471')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.queryByPlaceholderText('Add a note...')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('the note Save button is disabled and says Saving while the update is pending', async () => {
    updatePending = true
    const user = userEvent.setup()
    renderDetail()
    await typeNote(user, 'Gate code 4471')
    expect(screen.getByRole('button', { name: 'Saving...' })).toBeDisabled()
  })

  it('Start Job that fails shows an alert and the button stays', async () => {
    updateMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderDetail()
    await user.click(screen.getByRole('button', { name: 'Start Job' }))

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't start this job")
    expect(screen.getByRole('button', { name: 'Start Job' })).toBeInTheDocument()
  })

  it('Start Job is disabled while the update is pending', () => {
    updatePending = true
    renderDetail()
    expect(screen.getByRole('button', { name: 'Start Job' })).toBeDisabled()
  })

  it('Complete Job (no customer) that fails shows an alert', async () => {
    job = prospectVisit('in_progress')
    updateMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderDetail()
    await user.click(screen.getByRole('button', { name: 'Complete Job' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't complete this job")
  })

  it('Cancel job that fails shows an alert and the job stays open for action', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    updateMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderDetail()
    await user.click(screen.getByRole('button', { name: 'Cancel job' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't cancel this job")
    expect(screen.getByRole('button', { name: 'Start Job' })).toBeInTheDocument()
  })

  it('Delete that fails shows an alert and stays on the page', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    deleteMutate.mockImplementation((_id, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderDetail()
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't delete this job")
  })

  it('Reschedule that fails shows an alert inside the panel', async () => {
    rescheduleMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderDetail()
    await user.click(screen.getByRole('button', { name: 'Reschedule' }))
    await user.click(screen.getByRole('button', { name: 'Move to This Date' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't move this job")
    expect(screen.getByRole('button', { name: 'Move to This Date' })).toBeInTheDocument()
  })
})

describe('JobDetail mutations fail fast without signal (alc-9ii)', () => {
  it('every field mutation opts in to FIELD_MUTATION, so none is parked as paused', () => {
    jobError = null
    job = prospectVisit('scheduled')
    renderDetail()
    expect(hookOptions).toEqual({ update: FIELD_MUTATION, delete: FIELD_MUTATION, reschedule: FIELD_MUTATION })
  })
})

describe('JobDetail with no signal, from the phone copy saved by My Day', () => {
  let client: QueryClient
  beforeEach(() => {
    useRealJob = true
    onlineManager.setOnline(false)
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })
  afterEach(() => {
    useRealJob = false
    onlineManager.setOnline(true)
    client.clear()
  })

  it('opens a job that My Day saved, with no request made', async () => {
    const fetchSpy = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    vi.stubGlobal('fetch', fetchSpy)
    seedJobDetails(client, [prospectVisit('scheduled')])
    renderWithProviders(
      <Routes>
        <Route path="/jobs/:id" element={<JobDetail />} />
      </Routes>,
      { route: '/jobs/job-1', client },
    )
    expect((await screen.findAllByText(/Pat Lee/)).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/9 Elm St/).length).toBeGreaterThan(0)
    expect(screen.queryByText(/not found|couldn't load/i)).not.toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
