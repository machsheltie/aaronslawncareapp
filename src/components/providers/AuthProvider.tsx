import { createContext, useContext, useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  getSession,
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
  const queryClient = useQueryClient()

  useEffect(() => clearCacheOnSignOut(queryClient), [queryClient])

  useEffect(() => {
    let active = true
    const off = onAuthStateChange((next) => {
      setUser(next)
      setLoading(false)
    })
    getSession()
      .catch(() => null)
      .then((u) => {
        if (!active) return
        setUser(u)
        setLoading(false)
      })
    return () => {
      active = false
      off()
    }
  }, [])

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
