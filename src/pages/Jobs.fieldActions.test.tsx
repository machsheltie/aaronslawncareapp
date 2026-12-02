import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { JobWithCustomer } from '@/hooks/useJobs'

const updateMutate = vi.fn()
const deleteMutate = vi.fn()
let updatePending = false
const hookOptions: Record<string, unknown> = {}
let jobs: JobWithCustomer[] = []

vi.mock('@/hooks/useJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useJobs')>()),
  useJobs: () => ({ data: jobs, isLoading: false, error: null }),
  useUpdateJob: (o?: unknown) => (hookOptions.update = o, { mutate: updateMutate, isPending: updatePending }),
  useDeleteJob: (o?: unknown) => (hookOptions.delete = o, { mutate: deleteMutate, isPending: false }),
}))

import Jobs from './Jobs'
import { renderWithProviders } from '@/test/render'
import { FIELD_MUTATION } from '@/lib/queryClient'

function job(id: string, status: string, name: string): JobWithCustomer {
  return {
    id,
    customer_id: `c-${id}`,
    service_type: 'mowing',
    scheduled_date: '2026-12-10',
    scheduled_time_start: null,
    status,
    estimated_price: null,
    actual_start_time: null,
    actual_end_time: null,
    is_rescheduled: false,
    notes: null,
    customer_instructions: null,
    customers: { name, property_address: '1 Oak St', property_city: 'Louisville', property_state: 'KY', property_zip: '40202' },
  } as unknown as JobWithCustomer
}

const noSignal = () => new TypeError('Failed to fetch')

describe('Jobs list quick actions that fail (alc-9ii)', () => {
  beforeEach(() => {
    updatePending = false
    jobs = [job('j1', 'scheduled', 'Pat Lee'), job('j2', 'in_progress', 'Sam Roe')]
  })

  it('a quick Start that fails shows an alert naming the job\'s customer, on that job only', async () => {
    updateMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderWithProviders(<Jobs />)
    await user.click(screen.getByRole('button', { name: 'Start' }))

    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent("Couldn't start Pat Lee")
    expect(alerts[0]).toHaveTextContent('No signal')
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument()
  })

  it('a quick Complete that fails shows an alert naming the customer', async () => {
    updateMutate.mockImplementation((_vars, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderWithProviders(<Jobs />)
    await user.click(screen.getByRole('button', { name: 'Complete' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't complete Sam Roe")
  })

  it('a quick Start that goes through shows no alert', async () => {
    updateMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.())
    const user = userEvent.setup()
    renderWithProviders(<Jobs />)
    await user.click(screen.getByRole('button', { name: 'Start' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('Start and Complete are disabled while an update is pending, so a double tap cannot send twice', () => {
    updatePending = true
    renderWithProviders(<Jobs />)
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Complete' })).toBeDisabled()
  })

  it('Delete that fails shows an alert naming the customer', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    deleteMutate.mockImplementation((_id, opts) => opts?.onError?.(noSignal()))
    const user = userEvent.setup()
    renderWithProviders(<Jobs />)
    await user.click(screen.getAllByRole('button', { name: 'Delete' })[0])
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't delete Pat Lee")
  })
})

describe('Jobs mutations fail fast without signal (alc-9ii)', () => {
  it('every field mutation opts in to FIELD_MUTATION, so none is parked as paused', () => {
    jobs = []
    renderWithProviders(<Jobs />)
    expect(hookOptions).toEqual({ update: FIELD_MUTATION, delete: FIELD_MUTATION })
  })
})
