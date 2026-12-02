import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const createJob = vi.fn()

vi.mock('@/hooks/useJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useJobs')>()),
  useJob: () => ({ data: undefined, isLoading: false }),
  useCreateJob: () => ({ mutateAsync: createJob }),
  useUpdateJob: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('@/hooks/useRecurringSchedules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useRecurringSchedules')>()),
  useCreateRecurringSchedule: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('@/hooks/useCustomers', () => ({
  useCustomers: () => ({ data: [] }),
}))

import JobForm from './JobForm'
import { renderWithProviders } from '@/test/render'

describe('JobForm quote visit', () => {
  beforeEach(() => {
    createJob.mockResolvedValue({ id: 'new-job' })
  })

  it('saves a quote visit for a prospect with customer_id null', async () => {
    const user = userEvent.setup()
    const { container } = renderWithProviders(<JobForm />, { route: '/jobs/new' })

    await user.click(screen.getByRole('button', { name: 'Quote Visit' }))
    await user.type(screen.getByPlaceholderText('First & last name'), 'Pat Lee')
    await user.type(screen.getByPlaceholderText('502-555-0100'), '502-555-0100')
    await user.type(screen.getByPlaceholderText('123 Main St, Louisville KY'), '9 Elm St, Louisville KY')
    const date = container.querySelector('input[type="date"]') as HTMLInputElement
    await user.type(date, '2026-12-10')
    await user.click(screen.getByRole('button', { name: 'Schedule Quote Visit' }))

    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1))
    const sent = createJob.mock.calls[0][0]
    expect(sent.customer_id).toBeNull()
    expect(sent.job_type).toBe('quote_visit')
    expect(sent.customer_instructions).toBe('9 Elm St, Louisville KY')
    expect(sent.notes).toContain('Prospect: Pat Lee | 502-555-0100')
  })
})
