import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  checkSessionWithRetry,
  signIn,
  signOut,
  onAuthStateChange,
  clearCacheOnSignOut,
  type AppUser
} from '@/lib/auth'

interface AuthContextType {
  user: AppUser | null
  loading: boolean
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AppUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [unreachable, setUnreachable] = useState(false)
  const queryClient = useQueryClient()
  const active = useRef(true)

  useEffect(() => clearCacheOnSignOut(queryClient), [queryClient])

  // Startup session check. Only a real "no session" (401) shows the login form; a weak signal
  // or a server error is retried, then shown as "can't reach the server" with a Retry button.
  const checkSession = useCallback(() => {
    setUnreachable(false)
    setLoading(true)
    checkSessionWithRetry()
      .catch(() => ({ status: 'unreachable' as const }))
      .then((result) => {
        if (!active.current) return
        if (result.status === 'unreachable') {
          setUnreachable(true)
        } else {
          setUser(result.user)
          setLoading(false)
        }
      })
  }, [])

  useEffect(() => {
    active.current = true
    const off = onAuthStateChange((next) => {
      setUser(next)
      setUnreachable(false)
      setLoading(false)
    })
    checkSession()
    return () => {
      active.current = false
      off()
    }
  }, [checkSession])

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
    <AuthContext.Provider value={{ user, loading, signIn, signOut }}>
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
