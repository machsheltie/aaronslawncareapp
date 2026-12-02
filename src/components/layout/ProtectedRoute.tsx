import { Navigate, useLocation } from 'react-router-dom'
import { useAuth } from '@/components/providers/AuthProvider'

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth()
  const location = useLocation()

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
      </div>
    )
  }

  if (!user) {
    // Login sends him back here (state.from) once he has signed in again.
    return <Navigate to="/login" replace state={{ from: location }} />
  }

  return <>{children}</>
}
