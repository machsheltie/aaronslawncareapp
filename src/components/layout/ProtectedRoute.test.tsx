import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

let auth: { user: { id: string; email: string } | null; loading: boolean }

vi.mock('@/components/providers/AuthProvider', () => ({
  useAuth: () => auth,
}))

import { ProtectedRoute } from './ProtectedRoute'

// Stands in for the login page: shows where the router is and the state it was handed.
function LoginProbe() {
  const location = useLocation()
  return (
    <div>
      <p data-testid="path">{location.pathname}</p>
      <p data-testid="from">{(location.state as { from?: { pathname?: string } } | null)?.from?.pathname ?? 'none'}</p>
    </div>
  )
}

function renderAt(route: string) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/login" element={<LoginProbe />} />
        <Route
          path="/jobs/:id"
          element={
            <ProtectedRoute>
              <p>Job page</p>
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>
  )
}

describe('ProtectedRoute', () => {
  it('redirects an unauthenticated visit to /jobs/abc to /login, remembering /jobs/abc in state.from', () => {
    auth = { user: null, loading: false }
    renderAt('/jobs/abc')

    expect(screen.getByTestId('path')).toHaveTextContent('/login')
    expect(screen.getByTestId('from')).toHaveTextContent('/jobs/abc')
    expect(screen.queryByText('Job page')).not.toBeInTheDocument()
  })

  it('renders the page for a signed-in user', () => {
    auth = { user: { id: 'u1', email: 'aaron@example.com' }, loading: false }
    renderAt('/jobs/abc')

    expect(screen.getByText('Job page')).toBeInTheDocument()
  })
})
