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
    const json = await res.json()
    notify(json.user)
    return { error: null }
  } catch (e) {
    return { error: e instanceof Error ? e : new Error(String(e)) }
  }
}

export async function signOut(): Promise<void> {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' })
  } finally {
    notify(null)
  }
}

export function onAuthStateChange(cb: AuthListener): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}
