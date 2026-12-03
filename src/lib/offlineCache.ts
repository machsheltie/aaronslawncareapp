import type { Query, QueryClient } from '@tanstack/react-query'
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister'
import { db } from '@/lib/offlineDb'
import { addDays, todayInLouisville } from '@/lib/dates'

// alc-2rv: what the phone keeps so My Day opens with no signal.

/**
 * How long cached job data may stay on the phone before it is no longer restored.
 * PLACEHOLDER: 48 hours until Stacey answers desk q58 ("how long may cached job data stay on the
 * phone"). Change this one line to apply her answer. The persisted data also expires on its own at
 * this age, and the query gc time for the cached families follows it (see queryClient.ts).
 */
export const OFFLINE_CACHE_MAX_AGE_MS = 48 * 60 * 60 * 1000

/**
 * How long the app may open without signing in again, when the server cannot be reached (used by the
 * cold-start bead alc-yi5). PLACEHOLDER: 7 days until Stacey answers desk q58. It must stay below
 * the server's 30-day session. Change this one line to apply her answer.
 */
export const OFFLINE_SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000

/** The one queryCache row that holds the persisted React Query cache. */
export const OFFLINE_CACHE_ROW_KEY = 'react-query'

declare const __APP_BUILD__: string | undefined
/** Build id. A release that changes a row shape drops the old phone copy (persist-client `buster`). */
export const APP_BUILD: string = typeof __APP_BUILD__ === 'string' ? __APP_BUILD__ : 'dev'

type Key = readonly unknown[]

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Today's and tomorrow's dates in Louisville: the whole window the phone keeps. */
function offlineDates(): string[] {
  const today = todayInLouisville()
  return [today, addDays(today, 1)]
}

function isDateListKey(key: Key, dates: string[]): boolean {
  const filters = key[1]
  if (!isPlainObject(filters)) return false
  const names = Object.keys(filters)
  // only {date}: a status or customer filter is a different list the phone does not keep
  return names.length === 1 && names[0] === 'date' && typeof filters.date === 'string' && dates.includes(filters.date)
}

/** Job ids in the cached today/tomorrow lists. */
function offlineJobIds(client: QueryClient, dates: string[]): Set<string> {
  const ids = new Set<string>()
  for (const date of dates) {
    const list = client.getQueryData<{ id: string }[]>(['jobs', { date }])
    if (Array.isArray(list)) list.forEach((j) => ids.add(j.id))
  }
  return ids
}

/**
 * The allow-list for what reaches IndexedDB (dehydrateOptions.shouldDehydrateQuery). Only successful
 * queries of these kinds are kept:
 *   ['jobs', {date}] for today and tomorrow
 *   ['jobs', id] for a job scheduled today or tomorrow
 *   ['reminders', 'today', today]
 *   ['photos', jobId] for a job in those lists (rows only; signed URLs are separate queries and never kept)
 * Customers lists, invoices, reports and everything else stay off the phone. `client` is needed only
 * to find which jobs are in the lists, for photos.
 */
export function isOfflineQuery(query: Query, client?: QueryClient): boolean {
  if (query.state.status !== 'success') return false
  const key = query.queryKey as Key
  const dates = offlineDates()
  switch (key[0]) {
    case 'jobs': {
      if (typeof key[1] === 'string') {
        const data = query.state.data as { scheduled_date?: unknown } | null | undefined
        return typeof data?.scheduled_date === 'string' && dates.includes(data.scheduled_date)
      }
      return isDateListKey(key, dates)
    }
    case 'reminders':
      return key.length === 3 && key[1] === 'today' && key[2] === todayInLouisville()
    case 'photos':
      return typeof key[1] === 'string' && !!client && offlineJobIds(client, dates).has(key[1])
    default:
      return false
  }
}

/** Dexie as the async storage under the persister: one row. */
const rowStorage = {
  getItem: async (key: string) => (await db.queryCache.get(key))?.value ?? null,
  setItem: async (key: string, value: string) => {
    await db.queryCache.put({ key, value })
  },
  removeItem: async (key: string) => {
    await db.queryCache.delete(key)
  },
}

/** Counts wipes of the phone copy. A restore that started before a wipe must not bring the old data back. */
let wipeEpoch = 0

export function createOfflinePersister(throttleTime?: number) {
  const persister = createAsyncStoragePersister({ storage: rowStorage, key: OFFLINE_CACHE_ROW_KEY, throttleTime })
  const restoreClient = persister.restoreClient
  return {
    ...persister,
    // A 401 (or sign-out) always wins: if the cache was wiped while the read was in flight, restore nothing.
    restoreClient: async () => {
      const epoch = wipeEpoch
      const restored = await restoreClient()
      return epoch === wipeEpoch ? restored : undefined
    },
  }
}

/** Options for PersistQueryClientProvider (and persistQueryClientSave/Restore in tests). */
export function offlinePersistOptions(client: QueryClient, buster: string = APP_BUILD) {
  return {
    persister: createOfflinePersister(),
    maxAge: OFFLINE_CACHE_MAX_AGE_MS,
    buster,
    dehydrateOptions: { shouldDehydrateQuery: (q: Query) => isOfflineQuery(q, client) },
  }
}

/**
 * Delete the phone copy of the read cache. Called on sign-out and on any 401, so the next person on a
 * shared phone never sees it. Never throws: where IndexedDB is missing there is nothing to delete.
 */
export async function clearPersistedCache(): Promise<void> {
  wipeEpoch++
  try {
    await db.queryCache.clear()
  } catch {
    // no IndexedDB (private mode, old browser, tests in node): nothing was persisted
  }
}
