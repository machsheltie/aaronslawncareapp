import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { persistQueryClientSave, persistQueryClientRestore } from '@tanstack/react-query-persist-client'
import { db } from '@/lib/offlineDb'
import { addDays, todayInLouisville } from '@/lib/dates'
import {
  OFFLINE_CACHE_MAX_AGE_MS,
  OFFLINE_SESSION_MAX_MS,
  OFFLINE_CACHE_ROW_KEY,
  offlinePersistOptions,
  isOfflineQuery,
  clearPersistedCache,
} from '@/lib/offlineCache'
import { signOut, clearCacheOnSignOut } from '@/lib/auth'
import { apiFetch } from '@/lib/api'

const today = todayInLouisville()
const tomorrow = addDays(today, 1)
const job = (id: string, date: string) => ({ id, scheduled_date: date, status: 'scheduled', customers: { name: 'Ann' } })

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
}

async function persistedRow() {
  return db.queryCache.get(OFFLINE_CACHE_ROW_KEY)
}

async function persistedKeys(): Promise<string[]> {
  const row = await persistedRow()
  if (!row) return []
  const parsed = JSON.parse(row.value)
  return parsed.clientState.queries.map((q: { queryKey: unknown }) => JSON.stringify(q.queryKey))
}

let clients: QueryClient[] = []
function track(c: QueryClient) {
  clients.push(c)
  return c
}

beforeEach(async () => {
  await db.open()
  await db.queryCache.clear()
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clients.forEach((c) => c.clear())
  clients = []
  db.close()
})

describe('persisted field cache', () => {
  it("restores today's jobs into a new client, and never writes customers or invoices to the phone", async () => {
    const a = track(newClient())
    await a.fetchQuery({ queryKey: ['jobs', { date: today }], queryFn: async () => [job('j1', today)] })
    await a.fetchQuery({ queryKey: ['customers', 'list', {}], queryFn: async () => [{ id: 'c1', name: 'Ann' }] })
    await a.fetchQuery({ queryKey: ['invoices', 'list'], queryFn: async () => [{ id: 'i1' }] })

    const opts = offlinePersistOptions(a)
    await persistQueryClientSave({ queryClient: a, ...opts })

    const keys = await persistedKeys()
    expect(keys).toContain(JSON.stringify(['jobs', { date: today }]))
    expect(keys.some((k) => k.includes('customers'))).toBe(false)
    expect(keys.some((k) => k.includes('invoices'))).toBe(false)
   

    const b = track(newClient())
    await persistQueryClientRestore({ queryClient: b, ...offlinePersistOptions(b) })
    expect(b.getQueryData(['jobs', { date: today }])).toEqual([job('j1', today)])
    expect(b.getQueryData(['customers', 'list', {}])).toBeUndefined()
  })

  it('persists only the allow-listed families, for today and tomorrow, successful only', async () => {
    const a = track(newClient())
    const yesterday = addDays(today, -1)
    const ok = (key: unknown[], data: unknown) => a.fetchQuery({ queryKey: key, queryFn: async () => data })
    await ok(['jobs', { date: tomorrow }], [job('j2', tomorrow)])
    await ok(['jobs', { date: yesterday }], [job('j0', yesterday)])
    await ok(['jobs', { date: today, status: 'completed' }], [])
    await ok(['jobs', 'j1'], job('j1', today))
    await ok(['jobs', 'j9'], job('j9', addDays(today, 5)))
    await ok(['reminders', 'today', today], [])
    await ok(['reminders', 'today', yesterday], [])
    await ok(['photos', 'j1'], [{ id: 'p1', job_id: 'j1' }])
    await ok(['photos', 'j9'], [])
    await ok(['jobs', { date: today }], [job('j1', today)])
    await a.fetchQuery({ queryKey: ['jobs', 'jbad'], queryFn: async () => { throw new Error('x') } }).catch(() => {})

    await persistQueryClientSave({ queryClient: a, ...offlinePersistOptions(a) })
    const keys = (await persistedKeys()).sort()
    expect(keys).toEqual(
      [
        ['jobs', { date: tomorrow }],
        ['jobs', 'j1'],
        ['reminders', 'today', today],
        ['photos', 'j1'],
        ['jobs', { date: today }],
      ].map((k) => JSON.stringify(k)).sort(),
    )
  })

  it('isOfflineQuery rejects a query that has no data yet', () => {
    const a = track(newClient())
    const q = a.getQueryCache().build(a, { queryKey: ['jobs', { date: today }] as readonly unknown[] })
    expect(isOfflineQuery(q, a)).toBe(false)
  })

  it('does not restore a cache older than OFFLINE_CACHE_MAX_AGE_MS', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const a = track(newClient())
    await a.fetchQuery({ queryKey: ['jobs', { date: today }], queryFn: async () => [job('j1', today)] })
    await persistQueryClientSave({ queryClient: a, ...offlinePersistOptions(a) })

    vi.setSystemTime(Date.now() + OFFLINE_CACHE_MAX_AGE_MS - 1000)
    const fresh = track(newClient())
    await persistQueryClientRestore({ queryClient: fresh, ...offlinePersistOptions(fresh) })
    expect(fresh.getQueryData(['jobs', { date: today }])).toBeDefined()

    vi.setSystemTime(Date.now() + 2000)
    const stale = track(newClient())
    await persistQueryClientRestore({ queryClient: stale, ...offlinePersistOptions(stale) })
    expect(stale.getQueryData(['jobs', { date: today }])).toBeUndefined()
  })

  it('OFFLINE_CACHE_MAX_AGE_MS is 48 hours until Stacey answers q58', () => {
    expect(OFFLINE_CACHE_MAX_AGE_MS).toBe(48 * 60 * 60 * 1000)
  })

  it('OFFLINE_SESSION_MAX_MS is 7 days, below the server session of 30 days, until Stacey answers q58', () => {
    expect(OFFLINE_SESSION_MAX_MS).toBe(7 * 24 * 60 * 60 * 1000)
    expect(OFFLINE_SESSION_MAX_MS).toBeLessThan(30 * 24 * 60 * 60 * 1000)
  })

  it('does not restore a cache saved by a different build (buster)', async () => {
    const a = track(newClient())
    await a.fetchQuery({ queryKey: ['jobs', { date: today }], queryFn: async () => [job('j1', today)] })
    await persistQueryClientSave({ queryClient: a, ...offlinePersistOptions(a, 'build-1') })
    const b = track(newClient())
    await persistQueryClientRestore({ queryClient: b, ...offlinePersistOptions(b, 'build-2') })
    expect(b.getQueryData(['jobs', { date: today }])).toBeUndefined()
  })
})

describe('a 401 wins over a restore that is still reading', () => {
  it('a wipe that lands while the restore reads IndexedDB is not undone by the restore', async () => {
    const a = track(newClient())
    await a.fetchQuery({ queryKey: ['jobs', { date: today }], queryFn: async () => [job('j1', today)] })
    await persistQueryClientSave({ queryClient: a, ...offlinePersistOptions(a) })

    const b = track(newClient())
    // restore starts reading the old row, and the 401 wipe starts before the read comes back
    const restoring = persistQueryClientRestore({ queryClient: b, ...offlinePersistOptions(b) })
    const wiping = clearPersistedCache()
    await Promise.all([restoring, wiping])

    expect(b.getQueryData(['jobs', { date: today }])).toBeUndefined()
    expect(await persistedRow()).toBeUndefined()
  })
})

describe('sign-out wipes the phone copy', () => {
  async function seed() {
    const a = track(newClient())
    await a.fetchQuery({ queryKey: ['jobs', { date: today }], queryFn: async () => [job('j1', today)] })
    await persistQueryClientSave({ queryClient: a, ...offlinePersistOptions(a) })
    expect(await persistedRow()).toBeDefined()
    return a
  }

  it('deletes the persisted row on sign-out', async () => {
    const a = await seed()
    const stop = clearCacheOnSignOut(a)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    await signOut()
    await vi.waitFor(async () => expect(await persistedRow()).toBeUndefined())
    expect(a.getQueryData(['jobs', { date: today }])).toBeUndefined()
    stop()
  })

  it('deletes the persisted row when a 401 sets the user to null', async () => {
    const a = await seed()
    const stop = clearCacheOnSignOut(a)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })))
    await apiFetch('/api/query')
    await vi.waitFor(async () => expect(await persistedRow()).toBeUndefined())
    stop()
  })
})
