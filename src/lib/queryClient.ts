import { QueryClient } from '@tanstack/react-query'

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
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5 * 60 * 1000, // 5 minutes
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        retry: 1,
      },
    },
  })
}
