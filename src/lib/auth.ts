// Cookie-session auth client for the Railway server.
import { apiFetch, onUnauthenticated, toApiError } from '@/lib/api'
import { clearPersistedCache } from '@/lib/offlineCache'

export type AppUser = { id: string; email: string }

type AuthListener = (user: AppUser | null) => void
const listeners = new Set<AuthListener>()

function notify(user: AppUser | null) {
  listeners.forEach((cb) => {
    try {
      cb(user)
    } catch {
      // a faulty listener must not break the others
    }
  })
}

// Any 401 from the API means the session is gone.
onUnauthenticated(() => notify(null))

/** The server could not answer the session check (offline, weak signal, 5xx, bad reply). */
export class ServerUnreachableError extends Error {
  constructor() {
    super("Can't reach the server. Check your connection.")
    this.name = 'ServerUnreachableError'
  }
}

/**
 * The current user, or null only when the server says there is no session (401).
 * Anything else that is not a good answer throws ServerUnreachableError, so a weak signal
 * is never mistaken for being signed out.
 */
export async function getSession(): Promise<AppUser | null> {
  let res: Response
  try {
    res = await apiFetch('/api/auth/session')
  } catch {
    throw new ServerUnreachableError()
  }
  if (res.status === 401) return null
  if (!res.ok) throw new ServerUnreachableError()
  let json: any
  try {
    json = await res.json()
  } catch {
    throw new ServerUnreachableError()
  }
  const u = json?.user
  if (u == null) return null
  if (typeof u.id !== 'string' || typeof u.email !== 'string') throw new ServerUnreachableError()
  return { id: u.id, email: u.email }
}

export type SessionCheck = { status: 'ok'; user: AppUser | null } | { status: 'unreachable' }

export const SESSION_RETRY_DELAYS_MS = [1000, 2000, 4000]

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * getSession, retried after each of `delays` while the server is unreachable.
 * Resolves 'unreachable' once every try has failed; never rejects for a ServerUnreachableError.
 */
export async function checkSessionWithRetry(
  delays: number[] = SESSION_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = wait
): Promise<SessionCheck> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { status: 'ok', user: await getSession() }
    } catch (e) {
      if (!(e instanceof ServerUnreachableError)) throw e
      if (attempt >= delays.length) return { status: 'unreachable' }
      await sleep(delays[attempt])
    }
  }
}

export async function signIn(email: string, password: string): Promise<{ error: Error | null }> {
  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password })
    })
    if (res.status === 401) return { error: new Error('Invalid login credentials') }
    if (res.status === 429) {
      return { error: new Error('Too many failed attempts. Try again in 15 minutes.') }
    }
    if (!res.ok) return { error: await toApiError(res) }
    const json = await res.json().catch(() => null)
    const u = json?.user
    if (!u || typeof u.id !== 'string' || typeof u.email !== 'string') {
      return { error: new Error('Unexpected response from the server.') }
    }
    notify({ id: u.id, email: u.email })
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e : new Error(String(e)) }
  }
}

/** Signs out. Only reports logged-out once the server confirmed (ok) or the session was already gone (401). */
export async function signOut(): Promise<void> {
  let res: Response
  try {
    res = await apiFetch('/api/auth/logout', { method: 'POST' })
  } catch {
    throw new Error(SIGN_OUT_FAILED)
  }
  if (!res.ok && res.status !== 401) throw new Error(SIGN_OUT_FAILED)
  notify(null)
}

const SIGN_OUT_FAILED = 'Could not sign out. Check your connection and try again.'

/**
 * Clear the query cache, and the phone copy of it (alc-2rv), whenever the user becomes null
 * (sign-out or a 401), so the next login on a shared phone never sees the last person's data.
 */
export function clearCacheOnSignOut(client: { clear(): void }): () => void {
  return onAuthStateChange((user) => {
    if (!user) {
      client.clear()
      void clearPersistedCache()
    }
  })
}

export function onAuthStateChange(cb: AuthListener): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}
