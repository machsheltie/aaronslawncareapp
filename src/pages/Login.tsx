import { useState } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { useAuth } from '@/components/providers/AuthProvider'

/**
 * Where to go after signing in: the page ProtectedRoute sent him away from (state.from), with its
 * query and hash, or '/' when there is none. Only an in-app path is accepted ('/x', never '//host').
 */
function returnPath(state: unknown): string {
  const from = (state as { from?: { pathname?: unknown; search?: unknown; hash?: unknown } } | null)?.from
  const pathname = from?.pathname
  if (typeof pathname !== 'string' || !/^\/(?![/\\])/.test(pathname) || pathname === '/login') return '/'
  const search = typeof from?.search === 'string' ? from.search : ''
  const hash = typeof from?.hash === 'string' ? from.hash : ''
  return pathname + search + hash
}

export default function Login() {
  const { user, signIn, loading, sessionExpired } = useAuth()
  const location = useLocation()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  // Signed in (just now, or already): back to where he was, else My Day.
  if (user && !loading) {
    return <Navigate to={returnPath(location.state)} replace />
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setSubmitting(true)

    const { error } = await signIn(email, password)

    if (error) {
      setError(error.message === 'Invalid login credentials'
        ? 'Incorrect email or password.'
        : error.message
      )
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
      <div className="w-full max-w-sm">
        {/* Logo / Header */}
        <div className="text-center mb-8">
          <h1 className="text-3xl font-bold text-brand-green">Aaron's Lawn Care</h1>
          <p className="text-gray-500 mt-1">Business Management</p>
        </div>

        {/* Login Card */}
        <div className="bg-green-200 rounded-lg shadow-md p-6">
          <h2 className="text-xl font-semibold text-gray-800 mb-6">Sign In</h2>

          {sessionExpired && !error && (
            <div role="status" className="bg-amber-50 border border-amber-200 text-amber-900 px-4 py-3 rounded mb-4 text-sm">
              Your sign-in expired. Sign in again to send your saved changes.
            </div>
          )}

          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4 text-sm">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="email" className="block text-sm font-medium text-gray-700 mb-1">
                Email
              </label>
              <input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoComplete="email"
                className="w-full px-3 py-2 bg-green-50/50 border border-green-200 rounded-md shadow-[inset_0_1px_4px_rgba(45,80,22,0.12)] focus:outline-none focus:ring-2 focus:ring-brand-green focus:border-transparent"
                placeholder="you@example.com"
              />
            </div>

            <div>
              <label htmlFor="password" className="block text-sm font-medium text-gray-700 mb-1">
                Password
              </label>
              <input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="current-password"
                className="w-full px-3 py-2 bg-green-50/50 border border-green-200 rounded-md shadow-[inset_0_1px_4px_rgba(45,80,22,0.12)] focus:outline-none focus:ring-2 focus:ring-brand-green focus:border-transparent"
                placeholder="Enter your password"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full bg-brand-green text-white py-2 px-4 rounded-md font-medium hover:bg-brand-accent transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
        </div>

        <p className="text-center text-xs text-gray-400 mt-6">
          Staff access only
        </p>
      </div>
    </div>
  )
}
