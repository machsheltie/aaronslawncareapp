import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JobWithCustomer } from '@/hooks/useJobs'

const openInMapsApp = vi.fn()
const updateJob = vi.fn()
const skipMutate = vi.fn()
const rainMutate = vi.fn()
const generateMutate = vi.fn()
const rescheduleMutate = vi.fn()
const completeReminderMutate = vi.fn()
const createCustomerMutate = vi.fn()
const createJobMutate = vi.fn()
let updatePending = false
const hookOptions: Record<string, unknown> = {}
let reminders: { id: string; reminder_date: string; note: string; is_completed: boolean; customers: { name: string } | null; prospect_name: string | null }[] = []
let jobs: JobWithCustomer[] | undefined = []
let jobsError = false
let jobsPaused = false
let jobsRestored = false
let jobsSavedAt = 0
const prefetchOfflineWindowHook = vi.fn()
const refetchJobs = vi.fn()

vi.mock('@/hooks/useJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useJobs')>()),
  useJobs: () => ({ data: jobs, isLoading: false, isError: jobsError, isSuccess: !jobsError && (!jobsPaused || jobsRestored), isFetching: false, fetchStatus: jobsPaused ? 'paused' : 'idle', dataUpdatedAt: jobsSavedAt, refetch: refetchJobs }),
  usePrefetchOfflineWindow: (...a: unknown[]) => prefetchOfflineWindowHook(...a),
  useUpdateJob: (o?: unknown) => (hookOptions.updateJob = o, { mutate: updateJob, isPending: updatePending }),
  useCreateJob: () => ({ mutateAsync: createJobMutate, mutate: createJobMutate }),
  useRescheduleJob: (o?: unknown) => (hookOptions.reschedule = o, { mutate: rescheduleMutate, isPending: false }),
  useRainDay: () => ({ mutate: rainMutate, isPending: false }),
}))
vi.mock('@/hooks/useCustomers', () => ({
  useCreateCustomer: () => ({ mutateAsync: createCustomerMutate, mutate: createCustomerMutate }),
  useCustomers: () => ({ data: [] }),
}))
vi.mock('@/hooks/useReminders', () => ({
  useTodayReminders: () => ({ data: reminders }),
  useCompleteReminder: (o?: unknown) => (hookOptions.reminder = o, { mutate: completeReminderMutate }),
  useCreateReminder: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('@/hooks/useRecurringSchedules', () => ({
  useGenerateUpcomingJobs: (o?: unknown) => (hookOptions.generate = o, { mutate: generateMutate }),
  useSkipWeek: (o?: unknown) => (hookOptions.skip = o, { mutate: skipMutate, isPending: false }),
}))
vi.mock('@/components/payments/PaymentMethodModal', () => ({
  // Stand-in for the real modal (its Stripe/invoice hooks are not under test here).
  default: ({ onComplete }: { onComplete: () => void }) => (
    <button onClick={onComplete}>Stub: payment taken</button>
  ),
}))
vi.mock('@/lib/routeOptimizer', () => ({
  geocodeAddress: async () => null,
  optimizeRoute: () => ({ ordered: [], totalMiles: 0 }),
  openInMapsApp: (address: string) => openInMapsApp(address),
}))

import MyDay from './MyDay'
import { renderWithProviders } from '@/test/render'
import { setBusy, isBusy } from '@/lib/swUpdate'
import { FIELD_MUTATION } from '@/lib/queryClient'

function quoteVisit(status: 'scheduled' | 'in_progress'): JobWithCustomer {
  return {
    id: 'job-1',
    created_at: null,
    updated_at: null,
    customer_id: null,
    service_type: 'mowing',
    scheduled_date: '2026-12-10',
    scheduled_time_start: null,
    scheduled_time_end: null,
    actual_start_time: null,
    actual_end_time: null,
    status,
    cancel_reason: null,
    estimated_price: null,
    actual_price: null,
    notes: 'Address: 9 Elm St, Louisville KY\nProspect: Pat Lee | 502-555-0100',
    customer_instructions: '9 Elm St, Louisville KY',
    completion_notes: null,
    sync_status: 'synced',
    last_sync_attempt: null,
    deleted_at: null,
    recurring_schedule_id: null,
    is_rescheduled: false,
    original_date: null,
    job_type: 'quote_visit',
    customers: null,
  }
}

describe('MyDay quote visit for a prospect (no customer)', () => {
  beforeEach(() => {
    jobs = [quoteVisit('in_progress')]
    jobsError = false
    jobsPaused = false
  })

  it('shows the prospect name on the card', () => {
    renderWithProviders(<MyDay />)
    expect(screen.getByText('Pat Lee')).toBeInTheDocument()
    expect(screen.getByText('9 Elm St, Louisville KY')).toBeInTheDocument()
  })

  it('Navigate opens Maps with the address from customer_instructions', async () => {
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Navigate' }))
    expect(openInMapsApp).toHaveBeenCalledWith('9 Elm St, Louisville KY')
  })

  it('Start opens Maps with the same address once the visit is started', async () => {
    jobs = [quoteVisit('scheduled')]
    updateJob.mockImplementation((_vars, opts) => opts?.onSuccess?.())
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: /Start/ }))
    expect(openInMapsApp).toHaveBeenCalledWith('9 Elm St, Louisville KY')
  })
})

describe('MyDay when the jobs request fails', () => {
  beforeEach(() => {
    refetchJobs.mockClear()
    jobsPaused = false
  })

  it('shows a retryable error, never the day-off message', () => {
    jobs = undefined
    jobsError = true
    renderWithProviders(<MyDay />)
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load today's jobs")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByText(/No jobs today/)).not.toBeInTheDocument()
  })

  it('Retry calls refetch exactly once', async () => {
    jobs = undefined
    jobsError = true
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetchJobs).toHaveBeenCalledTimes(1)
  })

  it('shows the day-off message and no alert when the query succeeded with zero jobs', () => {
    jobs = []
    jobsError = false
    renderWithProviders(<MyDay />)
    expect(screen.getByText(/No jobs today/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('offline (paused, no data) says there is no signal, not a day off', async () => {
    jobs = undefined
    jobsError = false
    jobsPaused = true
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    expect(screen.getByRole('alert')).toHaveTextContent("No signal: can't load today's jobs")
    expect(screen.queryByText(/No jobs today/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetchJobs).toHaveBeenCalledTimes(1)
  })
})

describe('MyDay offline, showing jobs restored from the phone', () => {
  beforeEach(() => {
    jobs = [quoteVisit('scheduled')]
    jobsError = false
    jobsPaused = true
    jobsRestored = true
    // 12:42 UTC on 10 Dec is 7:42 AM in Louisville (EST)
    jobsSavedAt = Date.UTC(2026, 11, 10, 12, 42)
  })
  afterEach(() => {
    jobsRestored = false
    jobsPaused = false
    jobsSavedAt = 0
  })

  it("lists the jobs and says when they were saved, instead of the can't-load alert", () => {
    renderWithProviders(<MyDay />)
    expect(screen.getByText('Pat Lee')).toBeInTheDocument()
    expect(screen.getByText('No signal. Showing jobs saved at 7:42 AM')).toBeInTheDocument()
    expect(screen.queryByText(/can't load today's jobs/)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('says nothing about signal when online', () => {
    jobsPaused = false
    renderWithProviders(<MyDay />)
    expect(screen.queryByText(/No signal/)).not.toBeInTheDocument()
  })

  it("asks for tomorrow's prefetch only once today's list is fresh from the server", () => {
    prefetchOfflineWindowHook.mockClear()
    renderWithProviders(<MyDay />)
    expect(prefetchOfflineWindowHook).toHaveBeenLastCalledWith(jobs, false)
    jobsPaused = false
    prefetchOfflineWindowHook.mockClear()
    renderWithProviders(<MyDay />)
    expect(prefetchOfflineWindowHook).toHaveBeenLastCalledWith(jobs, true)
  })
})

describe('MyDay holds the service-worker update banner while a completion is in progress', () => {
  beforeEach(() => {
    jobs = [{ ...quoteVisit('in_progress'), job_type: 'regular', notes: null }]
    jobsError = false
    jobsPaused = false
    setBusy(false)
  })

  it('the photo prompt says the photo is saved to the job, not that an invoice is sent automatically', async () => {
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Finished' }))
    expect(screen.getByText(/saved to the job/i)).toBeInTheDocument()
    expect(screen.queryByText(/sent to the customer automatically/i)).not.toBeInTheDocument()
  })

  it('sets busy when the photo_prompt step opens and clears it when the workflow returns to idle', async () => {
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    expect(isBusy()).toBe(false)

    await user.click(screen.getByRole('button', { name: 'Finished' }))
    expect(screen.getByText('Job Complete — Take a Photo')).toBeInTheDocument()
    expect(isBusy()).toBe(true)

    // Skip photo -> payment step: still busy.
    await user.click(screen.getByRole('button', { name: /Skip Photo/ }))
    expect(screen.getByRole('button', { name: 'Stub: payment taken' })).toBeInTheDocument()
    expect(isBusy()).toBe(true)

    // Payment taken -> job completed -> workflow idle: busy clears.
    updateJob.mockImplementation((_vars, opts) => opts?.onSuccess?.())
    await user.click(screen.getByRole('button', { name: 'Stub: payment taken' }))
    expect(screen.queryByText('Job Complete — Take a Photo')).not.toBeInTheDocument()
    expect(isBusy()).toBe(false)
  })

  it('clears busy when MyDay unmounts mid-workflow', async () => {
    const user = userEvent.setup()
    const { unmount } = renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Finished' }))
    expect(isBusy()).toBe(true)

    unmount()
    expect(isBusy()).toBe(false)
  })
})

describe('MyDay Skip and Move on a scheduled job', () => {
  const oneTime = (): JobWithCustomer => ({ ...quoteVisit('scheduled'), job_type: 'regular', notes: null, recurring_schedule_id: null })
  const recurring = (): JobWithCustomer => ({ ...oneTime(), recurring_schedule_id: 'sched-7' })

  beforeEach(() => {
    jobsError = false
    jobsPaused = false
  })

  it('a one-time job offers Move and no Skip', () => {
    jobs = [oneTime()]
    renderWithProviders(<MyDay />)
    expect(screen.getByRole('button', { name: 'Move' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument()
  })

  it('a recurring job offers both Move and Skip', () => {
    jobs = [recurring()]
    renderWithProviders(<MyDay />)
    expect(screen.getByRole('button', { name: 'Move' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
  })

  it('Skip asks without promising a move, then runs useSkipWeek once for that schedule and date', async () => {
    jobs = [recurring()]
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Skip' }))

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(String(confirmSpy.mock.calls[0][0])).not.toMatch(/moved to their next scheduled date/i)
    expect(skipMutate).toHaveBeenCalledTimes(1)
    expect(skipMutate.mock.calls[0][0]).toMatchObject({ scheduleId: 'sched-7', skipDate: '2026-12-10' })
    // useSkipWeek cancels the job itself; My Day must not cancel it a second way.
    expect(updateJob).not.toHaveBeenCalled()
  })

  it('declining the confirm skips nothing', async () => {
    jobs = [recurring()]
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(skipMutate).not.toHaveBeenCalled()
  })

  it('shows an alert when the skip fails', async () => {
    jobs = [recurring()]
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    skipMutate.mockImplementation((_vars, opts) => opts?.onError?.(new Error('Failed to fetch')))
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(alertSpy).toHaveBeenCalledTimes(1)
    expect(String(alertSpy.mock.calls[0][0])).toMatch(/couldn't skip/i)
  })

  it('refreshes today after a successful skip', async () => {
    jobs = [recurring()]
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    skipMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.())
    refetchJobs.mockClear()
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(refetchJobs).toHaveBeenCalled()
  })
})

describe('MyDay Rain Day outcome', () => {
  const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`)
  const alertSpy = vi.fn()

  beforeEach(() => {
    jobs = [quoteVisit('scheduled')]
    jobsError = false
    jobsPaused = false
    rainMutate.mockReset()
    alertSpy.mockReset()
    vi.stubGlobal('alert', alertSpy)
  })

  async function runRainDay(result: { moved: string[]; failed: string[] }) {
    rainMutate.mockImplementationOnce((_vars, opts) => opts.onSuccess(result))
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Rain Day' }))
    await user.click(screen.getByRole('button', { name: 'Move All Jobs' }))
    return user
  }

  it('says how many moved and how many could not, with a Retry that re-sends only the failed ids', async () => {
    const moved = ids('ok', 5)
    const failed = ids('bad', 3)
    const user = await runRainDay({ moved, failed })
    expect(screen.getByRole('alert')).toHaveTextContent('5 jobs moved')
    expect(screen.getByRole('alert')).toHaveTextContent("3 couldn't be moved")
    rainMutate.mockImplementationOnce((_vars, opts) => opts.onSuccess({ moved: failed, failed: [] }))
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(rainMutate).toHaveBeenLastCalledWith(expect.objectContaining({ jobIds: failed }), expect.anything())
    expect(screen.getByRole('status')).toHaveTextContent('8 jobs moved')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('shows plain success with no Retry and no window.alert when all 8 move', async () => {
    await runRainDay({ moved: ids('ok', 8), failed: [] })
    expect(screen.getByRole('status')).toHaveTextContent('8 jobs moved')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(alertSpy).not.toHaveBeenCalled()
  })
})

const noSignal = () => new TypeError('Failed to fetch')

describe('MyDay field actions that fail (alc-9ii)', () => {
  beforeEach(() => {
    jobsError = false
    jobsPaused = false
    updatePending = false
    reminders = []
    openInMapsApp.mockClear()
    refetchJobs.mockClear()
  })

  it("Start that fails shows a \"Couldn't start\" alert, keeps the Start button and never opens Maps", async () => {
    jobs = [quoteVisit('scheduled')]
    updateJob.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: /Start/ }))

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't start Pat Lee")
    expect(screen.getByRole('alert')).toHaveTextContent('No signal')
    expect(screen.getByRole('button', { name: /Start/ })).toBeInTheDocument()
    expect(openInMapsApp).not.toHaveBeenCalled()
  })

  it('a second Start attempt clears the old alert once it goes through', async () => {
    jobs = [quoteVisit('scheduled')]
    updateJob.mockImplementationOnce((_vars, opts) => opts?.onError?.(noSignal()))
    updateJob.mockImplementationOnce((_vars, opts) => opts?.onSuccess?.())
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: /Start/ }))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Start/ }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(openInMapsApp).toHaveBeenCalledTimes(1)
  })

  it('the Start button is disabled while an update is pending, so a double tap cannot send twice', () => {
    jobs = [quoteVisit('scheduled')]
    updatePending = true
    renderWithProviders(<MyDay />)
    expect(screen.getByRole('button', { name: /Start/ })).toBeDisabled()
  })

  it('quote-visit Done that fails shows an alert and the visit stays in progress', async () => {
    jobs = [quoteVisit('in_progress')]
    updateJob.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Done' }))

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't mark the quote visit for Pat Lee done")
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Won/ })).toBeInTheDocument()
    expect(screen.getByText('Pat Lee')).toBeInTheDocument()
    expect(refetchJobs).not.toHaveBeenCalled()
  })

  it('quote-visit Done is disabled while an update is pending', () => {
    jobs = [quoteVisit('in_progress')]
    updatePending = true
    renderWithProviders(<MyDay />)
    expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled()
  })

  it('Move that fails shows an alert inside the open reschedule panel', async () => {
    jobs = [{ ...quoteVisit('scheduled'), job_type: 'regular', notes: null }]
    rescheduleMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: 'Move' }))
    await user.click(screen.getByRole('button', { name: 'Move to This Date' }))

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't move")
    expect(screen.getByRole('button', { name: 'Move to This Date' })).toBeInTheDocument()
  })

  it('checking off a follow-up that fails shows an alert naming the follow-up', async () => {
    jobs = []
    reminders = [{ id: 'r1', reminder_date: '2099-01-01', note: 'Call about gate', is_completed: false, customers: null, prospect_name: 'Sam Roe' }]
    completeReminderMutate.mockImplementation((_id, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: /Mark follow-up for Sam Roe done/ }))

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't mark the follow-up for Sam Roe done")
  })

  it("auto-adding recurring visits that fails tells Aaron today's list may be missing some", () => {
    jobs = [quoteVisit('scheduled')]
    generateMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    renderWithProviders(<MyDay />)
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check for recurring visits")
  })
})

describe('MyDay Won — Add to Schedule converts in one request (alc-34e)', () => {
  const CONVERT_URL = '/api/quote-visits/job-1/convert'
  let fetchMock: ReturnType<typeof vi.fn>
  const convertCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/quote-visits/'))
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  beforeEach(() => {
    jobs = [quoteVisit('in_progress')]
    jobsError = false
    jobsPaused = false
    reminders = []
    refetchJobs.mockClear()
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  async function submitConvert() {
    const user = userEvent.setup()
    renderWithProviders(<MyDay />)
    await user.click(screen.getByRole('button', { name: /Won/ }))
    expect(screen.getByRole('heading', { name: 'Add to Schedule' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create Customer & Job' }))
    return user
  }

  it('makes one call to the convert endpoint and no createCustomer, createJob or updateJob calls', async () => {
    fetchMock.mockResolvedValue(json(200, { data: { customer: { id: 'cust-1' }, job: { id: 'job-9' } } }))
    await submitConvert()

    await vi.waitFor(() => expect(screen.queryByRole('heading', { name: 'Add to Schedule' })).not.toBeInTheDocument())
    expect(convertCalls()).toHaveLength(1)
    const [url, init] = convertCalls()[0]
    expect(url).toBe(CONVERT_URL)
    expect(init.method).toBe('POST')
    const sent = JSON.parse(init.body)
    expect(sent.customer).toMatchObject({ name: 'Pat Lee', phone: '502-555-0100', property_address: '9 Elm St, Louisville KY' })
    expect(sent.job).toMatchObject({ service_type: 'mowing', estimated_price: null })
    expect(sent.job.scheduled_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(createCustomerMutate).not.toHaveBeenCalled()
    expect(createJobMutate).not.toHaveBeenCalled()
    expect(updateJob).not.toHaveBeenCalled()
    expect(refetchJobs).toHaveBeenCalled()
  })

  it('when the convert fails, the modal stays open with an error alert and can be sent again', async () => {
    fetchMock.mockResolvedValue(json(503, { error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable' } }))
    await submitConvert()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't add Pat Lee to the schedule")
    expect(alert).toHaveTextContent('Nothing was saved (Database unavailable)')
    expect(screen.getByRole('heading', { name: 'Add to Schedule' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create Customer & Job' })).toBeEnabled()
    expect(convertCalls()).toHaveLength(1)
    expect(createCustomerMutate).not.toHaveBeenCalled()
    expect(createJobMutate).not.toHaveBeenCalled()
    expect(refetchJobs).not.toHaveBeenCalled()
  })

  it('with no signal, the alert says there is no signal and the add may or may not have gone through', async () => {
    fetchMock.mockRejectedValue(noSignal())
    await submitConvert()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't add Pat Lee to the schedule")
    expect(alert).toHaveTextContent('No signal')
    expect(alert).toHaveTextContent('may or may not have been saved')
    expect(alert).not.toHaveTextContent(/nothing was saved/i)
    expect(screen.getByRole('heading', { name: 'Add to Schedule' })).toBeInTheDocument()
  })

  it('a second attempt that goes through clears the alert and closes the modal', async () => {
    fetchMock
      .mockRejectedValueOnce(noSignal())
      .mockResolvedValueOnce(json(200, { data: { customer: { id: 'cust-1' }, job: { id: 'job-9' } } }))
    const user = await submitConvert()
    await screen.findByRole('alert')
    await user.click(screen.getByRole('button', { name: 'Create Customer & Job' }))

    await vi.waitFor(() => expect(screen.queryByRole('heading', { name: 'Add to Schedule' })).not.toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(convertCalls()).toHaveLength(2)
  })
})

describe('MyDay mutations fail fast without signal (alc-9ii)', () => {
  it('every field mutation opts in to FIELD_MUTATION, so none is parked as paused', () => {
    jobs = []
    renderWithProviders(<MyDay />)
    expect(hookOptions).toEqual({
      updateJob: FIELD_MUTATION,
      reschedule: FIELD_MUTATION,
      reminder: FIELD_MUTATION,
      generate: FIELD_MUTATION,
      skip: FIELD_MUTATION,
    })
  })
})
