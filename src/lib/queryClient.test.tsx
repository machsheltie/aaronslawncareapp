import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClientProvider, onlineManager } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { fakeApi } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import { createQueryClient, FIELD_MUTATION } from './queryClient'
import { useCreateCustomer } from '@/hooks/useCustomers'
import { useUpdateJob, useDeleteJob, useRescheduleJob } from '@/hooks/useJobs'
import { useCompleteReminder } from '@/hooks/useReminders'
import { useGenerateUpcomingJobs, useSkipWeek } from '@/hooks/useRecurringSchedules'

function wrapper() {
  const client = createQueryClient()
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

// Without signal react-query parks a mutation as paused (it runs when signal returns, while the app
// stays open). Office forms rely on that and have no error handling, so the app-wide default must stay.
// The field screens (My Day, Job detail, Jobs) have no queue and must instead fail at once and say so
// (alc-9ii), so they opt in per mutation with FIELD_MUTATION.
describe('mutations without signal', () => {
  beforeEach(() => {
    fakeApi.reset()
    onlineManager.setOnline(false)
  })
  afterEach(() => onlineManager.setOnline(true))

  it('an office-form mutation (create customer) still pauses: not run, not failed, replayed on reconnect', async () => {
    const { result } = renderHook(() => useCreateCustomer(), { wrapper: wrapper() })
    act(() => {
      result.current.mutate({ name: 'Pat Lee' } as never)
    })
    await waitFor(() => expect(result.current.isPaused).toBe(true))
    expect(result.current.isError).toBe(false)
    expect(fakeApi.calls).toHaveLength(0)
  })

  it('the app-wide default does not set networkMode always', () => {
    expect(createQueryClient().getDefaultOptions().mutations?.networkMode).not.toBe('always')
  })

  it('a field mutation opted in with FIELD_MUTATION runs at once and fails visibly instead of pausing', async () => {
    fakeApi.respond = () => ({ data: null, error: new TypeError('Failed to fetch') })
    const { result } = renderHook(() => useUpdateJob(FIELD_MUTATION), { wrapper: wrapper() })
    act(() => {
      result.current.mutate({ id: 'j1', status: 'in_progress' })
    })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.isPaused).toBe(false)
    expect(fakeApi.calls.length).toBeGreaterThan(0)
  })

  it.each([
    ['useUpdateJob', () => useUpdateJob(FIELD_MUTATION)],
    ['useDeleteJob', () => useDeleteJob(FIELD_MUTATION)],
    ['useRescheduleJob', () => useRescheduleJob(FIELD_MUTATION)],
    ['useCompleteReminder', () => useCompleteReminder(FIELD_MUTATION)],
    ['useGenerateUpcomingJobs', () => useGenerateUpcomingJobs(FIELD_MUTATION)],
    ['useSkipWeek', () => useSkipWeek(FIELD_MUTATION)],
  ])('%s accepts FIELD_MUTATION and is not paused offline', async (_name, useHook) => {
    fakeApi.respond = () => ({ data: null, error: new TypeError('Failed to fetch') })
    const { result } = renderHook(() => useHook() as { mutate: (v?: never) => void; isPaused: boolean; isError: boolean }, { wrapper: wrapper() })
    act(() => {
      result.current.mutate({ id: 'x', jobId: 'x', newDate: '2026-12-11', scheduleId: 'x', skipDate: '2026-12-11' } as never)
    })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.isPaused).toBe(false)
  })

  it('the same hooks called with no options still pause (other pages are unchanged)', async () => {
    const { result } = renderHook(() => useUpdateJob(), { wrapper: wrapper() })
    act(() => {
      result.current.mutate({ id: 'j1', status: 'in_progress' })
    })
    await waitFor(() => expect(result.current.isPaused).toBe(true))
    expect(fakeApi.calls).toHaveLength(0)
  })
})
