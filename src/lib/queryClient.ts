import { QueryClient } from '@tanstack/react-query'
import { OFFLINE_CACHE_MAX_AGE_MS } from '@/lib/offlineCache'

/**
 * Pass to a mutation hook on a field screen (My Day, Job detail, Jobs). The app has no offline queue,
 * and react-query's default ('online') parks a mutation made without signal as paused: it never runs,
 * never fails, and the button sits disabled with no message. 'always' tries the request at once, so a
 * missing signal fails immediately and the screen can say so (alc-9ii). Not the app-wide default:
 * office forms have no error handling and rely on the pause (the save is replayed on reconnect).
 */
export type MutationNetworkOptions = { networkMode?: 'online' | 'always' | 'offlineFirst' }

export const FIELD_MUTATION: MutationNetworkOptions = { networkMode: 'always' }

export function createQueryClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5 * 60 * 1000, // 5 minutes
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        retry: 1,
      },
    },
  })
  // A restored query is thrown away once unused for its gcTime (5 minutes by default), so the families
  // the phone keeps must outlive the persisted maxAge (alc-2rv).
  for (const family of ['jobs', 'reminders', 'photos']) {
    client.setQueryDefaults([family], { gcTime: OFFLINE_CACHE_MAX_AGE_MS })
  }
  return client
}
