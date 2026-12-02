// Cookie-session auth client for the Railway server.
import { apiFetch, onUnauthenticated, toApiError } from '@/lib/api'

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

export async function getSession(): Promise<AppUser | null> {
  const res = await apiFetch('/api/auth/session')
  if (!res.ok) return null
  const json = await res.json()
  return json?.user ?? null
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

/** Clear a query cache whenever the user becomes null, so the next login never sees stale data. */
export function clearCacheOnSignOut(client: { clear(): void }): () => void {
  return onAuthStateChange((user) => {
    if (!user) client.clear()
  })
}

export function onAuthStateChange(cb: AuthListener): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}
