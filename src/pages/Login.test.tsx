import { describe, it, expect, vi } from 'vitest'
import { createContext, useContext, useState } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

type User = { id: string; email: string }
type TestAuth = {
  user: User | null
  loading: boolean
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>
  signOut: () => Promise<void>
}
const signIn = vi.fn<(email: string, password: string) => Promise<{ error: Error | null }>>()
const TestAuthContext = createContext<TestAuth | null>(null)

// A stand-in AuthProvider: signIn resolves through the mock, and on success the user is set the way
// the real provider does it (onAuthStateChange -> setUser), which re-renders Login through context.
vi.mock('@/components/providers/AuthProvider', () => ({
  useAuth: () => useContext(TestAuthContext),
}))

import Login from './Login'

function AuthHarness({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const value: TestAuth = {
    user,
    loading: false,
    signIn: async (email, password) => {
      const result = await signIn(email, password)
      if (!result.error) setUser({ id: 'u1', email })
      return result
    },
    signOut: async () => {},
  }
  return <TestAuthContext.Provider value={value}>{children}</TestAuthContext.Provider>
}

function Where() {
  const location = useLocation()
  return (
    <>
      <p data-testid="where">{location.pathname}</p>
      <p data-testid="full">{location.pathname + location.search + location.hash}</p>
    </>
  )
}

type Entry = string | { pathname: string; state?: unknown }

function renderLogin(entry: Entry) {
  return render(
    <AuthHarness>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </AuthHarness>
  )
}

async function submit() {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Email'), 'aaron@example.com')
  await user.type(screen.getByLabelText('Password'), 'correct horse')
  await user.click(screen.getByRole('button', { name: 'Sign In' }))
}

describe('Login', () => {
  it('returns to state.from.pathname after a successful sign-in', async () => {
    signIn.mockResolvedValue({ error: null })
    renderLogin({ pathname: '/login', state: { from: { pathname: '/jobs/abc' } } })

    await submit()

    expect(signIn).toHaveBeenCalledWith('aaron@example.com', 'correct horse')
    expect(await screen.findByTestId('where')).toHaveTextContent('/jobs/abc')
  })

  it('keeps the query string and hash of the original location', async () => {
    signIn.mockResolvedValue({ error: null })
    renderLogin({ pathname: '/login', state: { from: { pathname: '/jobs/abc', search: '?tab=photos', hash: '#notes' } } })

    await submit()

    expect(await screen.findByTestId('full')).toHaveTextContent('/jobs/abc?tab=photos#notes')
  })

  it('goes to / after a successful sign-in when there is no state', async () => {
    signIn.mockResolvedValue({ error: null })
    renderLogin('/login')

    await submit()

    expect(await screen.findByTestId('where')).toHaveTextContent(/^\/$/)
  })

  it('ignores a from that is not an in-app path and goes to /', async () => {
    signIn.mockResolvedValue({ error: null })
    renderLogin({ pathname: '/login', state: { from: { pathname: '//evil.example/x' } } })

    await submit()

    expect(await screen.findByTestId('where')).toHaveTextContent(/^\/$/)
  })

  it('stays on the login page and shows the error when sign-in fails', async () => {
    signIn.mockResolvedValue({ error: new Error('Invalid login credentials') })
    renderLogin({ pathname: '/login', state: { from: { pathname: '/jobs/abc' } } })

    await submit()

    expect(await screen.findByText('Incorrect email or password.')).toBeInTheDocument()
    expect(screen.queryByTestId('where')).not.toBeInTheDocument()
  })

  it('has no "Remember me" checkbox', () => {
    renderLogin('/login')

    expect(screen.queryByRole('checkbox', { name: /remember me/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/remember me/i)).not.toBeInTheDocument()
  })
})
