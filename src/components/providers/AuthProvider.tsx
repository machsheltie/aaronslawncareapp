import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  checkSessionWithRetry,
  signIn,
  signOut,
  onAuthStateChange,
  clearCacheOnSignOut,
  getRememberedUser,
  forgetRememberedUser,
  type AppUser
} from '@/lib/auth'
import { OFFLINE_SESSION_MAX_MS, clearPersistedCache } from '@/lib/offlineCache'

interface AuthContextType {
  user: AppUser | null
  loading: boolean
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>
  signOut: () => Promise<void>
  /** Opened as the remembered user because the server could not be reached; the server has not confirmed the sign-in yet. */
  sessionUnverified: boolean
  /** The server ended the session (401) while this phone was signed in; Login says so. */
  sessionExpired: boolean
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AppUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [unreachable, setUnreachable] = useState(false)
  const [sessionUnverified, setSessionUnverified] = useState(false)
  const [sessionExpired, setSessionExpired] = useState(false)
  const queryClient = useQueryClient()
  const active = useRef(true)
  const userRef = useRef<AppUser | null>(null)
  const signingOut = useRef(false)
  const unverifiedRef = useRef(false)

  const applyUser = useCallback((next: AppUser | null) => {
    userRef.current = next
    setUser(next)
  }, [])
  const setUnverified = useCallback((v: boolean) => {
    unverifiedRef.current = v
    setSessionUnverified(v)
  }, [])

  useEffect(() => clearCacheOnSignOut(queryClient), [queryClient])

  // Startup session check. Only a real "no session" (401) shows the login form. When the server cannot
  // be reached, the remembered user (alc-yi5) opens the app within OFFLINE_SESSION_MAX_MS; otherwise
  // the "can't reach the server" alert with a Retry button stays.
  const checkSession = useCallback(() => {
    setUnreachable(false)
    setLoading(true)
    checkSessionWithRetry()
      .catch(() => ({ status: 'unreachable' as const }))
      .then(async (result) => {
        if (!active.current) return
        if (result.status === 'unreachable') {
          const remembered = await getRememberedUser()
          if (!active.current) return
          if (remembered && Date.now() - remembered.verifiedAt <= OFFLINE_SESSION_MAX_MS) {
            applyUser({ id: remembered.id, email: remembered.email })
            setUnverified(true)
            setLoading(false)
          } else {
            if (remembered) {
              // too long since the server confirmed it: forget him and the phone copy of his data
              await forgetRememberedUser()
              await clearPersistedCache()
            }
            setUnreachable(true)
          }
        } else {
          if (!result.user) await forgetRememberedUser()
          setUnverified(false)
          applyUser(result.user)
          setLoading(false)
        }
      })
  }, [applyUser, setUnverified])

  // While the sign-in is unconfirmed: one quiet re-check when the signal may be back.
  const recheck = useCallback(async () => {
    if (!unverifiedRef.current) return
    try {
      const checked = await checkSessionWithRetry([])
      if (!active.current || checked.status !== 'ok') return // still unreachable: stay as is
      if (checked.user) {
        applyUser(checked.user)
        setUnverified(false)
      } else {
        // the server says there is no session (a 401 has already wiped the cache; a bare null has not)
        await forgetRememberedUser()
        await clearPersistedCache()
        queryClient.clear()
        setUnverified(false)
        setSessionExpired(true)
        applyUser(null)
      }
    } catch {
      // stay as is
    }
  }, [applyUser, setUnverified, queryClient])

  useEffect(() => {
    active.current = true
    const off = onAuthStateChange((next) => {
      if (!next && userRef.current && !signingOut.current) setSessionExpired(true)
      if (next) setSessionExpired(false)
      if (!next) setUnverified(false)
      applyUser(next)
      setUnreachable(false)
      setLoading(false)
    })
    const onOnline = () => void recheck()
    const onVisible = () => {
      if (document.visibilityState === 'visible') void recheck()
    }
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisible)
    checkSession()
    return () => {
      active.current = false
      off()
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [checkSession, recheck, applyUser, setUnverified])

  const handleSignOut = useCallback(async () => {
    signingOut.current = true
    try {
      await signOut()
    } finally {
      signingOut.current = false
    }
  }, [])

  if (unreachable) {
    return (
      <div role="alert" className="flex flex-col items-center justify-center min-h-screen gap-4 p-6 text-center">
        <p className="text-lg font-medium text-gray-900">Can't reach the server. Check your connection.</p>
        <button
          type="button"
          onClick={checkSession}
          className="px-6 py-3 rounded-lg bg-brand-green text-white font-medium"
        >
          Retry
        </button>
      </div>
    )
  }

  return (
    <AuthContext.Provider value={{ user, loading, signIn, signOut: handleSignOut, sessionUnverified, sessionExpired }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
