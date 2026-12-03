import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { fakeApi } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import { prefetchOfflineWindow, jobsQueryOptions, jobQueryOptions, type JobWithCustomer } from '@/hooks/useJobs'
import { addDays, todayInLouisville } from '@/lib/dates'

const today = todayInLouisville()
const tomorrow = addDays(today, 1)
const job = (id: string, date: string, extra: Record<string, unknown> = {}) =>
  ({ id, scheduled_date: date, status: 'scheduled', customers: { name: 'Ann' }, ...extra }) as unknown as JobWithCustomer

let client: QueryClient
beforeEach(() => {
  fakeApi.reset()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => client.clear())

describe('query options shared with the offline prefetch', () => {
  it('jobsQueryOptions and jobQueryOptions use the keys the hooks use', () => {
    expect(jobsQueryOptions({ date: today }).queryKey).toEqual(['jobs', { date: today }])
    expect(jobQueryOptions('j1').queryKey).toEqual(['jobs', 'j1'])
  })
})

describe('prefetchOfflineWindow after an online My Day load', () => {
  it("caches tomorrow's list and ['jobs', id] for every job in today's and tomorrow's lists", async () => {
    fakeApi.respond = () => ({ data: [job('jt', tomorrow)], error: null })
    await prefetchOfflineWindow(client, [job('j1', today), job('j2', today)])

    expect(client.getQueryData(['jobs', { date: tomorrow }])).toEqual([job('jt', tomorrow)])
    expect(client.getQueryData(['jobs', 'j1'])).toEqual(job('j1', today))
    expect(client.getQueryData(['jobs', 'j2'])).toEqual(job('j2', today))
    expect(client.getQueryData(['jobs', 'jt'])).toEqual(job('jt', tomorrow))
  })

  it('does not overwrite a job detail that is already cached', async () => {
    fakeApi.respond = () => ({ data: [], error: null })
    const fuller = job('j1', today, { notes: 'detail fetch' })
    client.setQueryData(['jobs', 'j1'], fuller)
    await prefetchOfflineWindow(client, [job('j1', today)])
    expect(client.getQueryData(['jobs', 'j1'])).toBe(fuller)
  })

  it("still seeds today's job details when tomorrow's list cannot be fetched", async () => {
    fakeApi.respond = () => ({ data: null, error: new Error('no signal') })
    await expect(prefetchOfflineWindow(client, [job('j1', today)])).resolves.toBeUndefined()
    expect(client.getQueryData(['jobs', 'j1'])).toEqual(job('j1', today))
    expect(client.getQueryData(['jobs', { date: tomorrow }])).toBeUndefined()
  })
})
