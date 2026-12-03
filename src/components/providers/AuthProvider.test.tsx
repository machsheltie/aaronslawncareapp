import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { AuthProvider, useAuth } from '@/components/providers/AuthProvider'
import { ProtectedRoute } from '@/components/layout/ProtectedRoute'
import Login from '@/pages/Login'
import { db } from '@/lib/offlineDb'
import { OFFLINE_CACHE_ROW_KEY, OFFLINE_SESSION_MAX_MS } from '@/lib/offlineCache'
import { onSessionVerified, SESSION_RETRY_DELAYS_MS } from '@/lib/auth'

const DAY = 24 * 60 * 60 * 1000
const user = { id: 'u1', email: 'aaron@example.com' }

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let fetchMock: ReturnType<typeof vi.fn>
let online = true
const clients: QueryClient[] = []

function Probe() {
  const { user: u, loading, sessionUnverified, signOut } = useAuth()
  return (
    <div>
      <p data-testid="who">{loading ? 'loading' : (u?.email ?? 'nobody')}</p>
      <p data-testid="unverified">{String(sessionUnverified)}</p>
      <button onClick={() => void signOut()}>Sign Out</button>
    </div>
  )
}

function renderApp(ui: React.ReactNode = <Probe />, route = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>
        <AuthProvider>{ui}</AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

const remember = (verifiedAt: number) => db.meta.put({ key: 'rememberedUser', value: { ...user, verifiedAt } })
const remembered = async () => (await db.meta.get('rememberedUser'))?.value as Record<string, unknown> | undefined
const seedCache = () => db.queryCache.put({ key: OFFLINE_CACHE_ROW_KEY, value: '{"jobs":1}' })
const cacheRow = () => db.queryCache.get(OFFLINE_CACHE_ROW_KEY)
const seedOutbox = () =>
  db.outbox.add({
    mutationId: 'm1', userId: 'u1', entityKey: 'jobs:j1', kind: 'row.update', table: 'jobs', rowId: 'j1',
    changes: { status: 'in_progress' }, dependsOn: [], createdAt: 1, status: 'pending', attempts: 0,
  })

beforeEach(async () => {
  online = true
  vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online)
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  await db.open()
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clients.splice(0).forEach((c) => c.clear())
  await db.delete()
})

describe('AuthProvider cold start with no signal', () => {
  it('opens as the remembered user, with no retry wait and no alert', async () => {
    await remember(Date.now() - DAY)
    online = false
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    // Fake timers would also freeze IndexedDB (Dexie schedules with setTimeout), so watch the timer
    // instead: the 1+2+4 s retry sleep is never scheduled, and the app opens inside the first 1 s step.
    const timers = vi.spyOn(globalThis, 'setTimeout')

    renderApp()

    expect(await screen.findByText(user.email, {}, { timeout: 500 })).toBeInTheDocument()
    expect(screen.getByTestId('unverified')).toHaveTextContent('true')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const retryWaits = timers.mock.calls.filter(([, ms]) => typeof ms === 'number' && SESSION_RETRY_DELAYS_MS.includes(ms))
    expect(retryWaits).toEqual([])
  })

  it('past OFFLINE_SESSION_MAX_MS shows the alert and deletes the persisted cache', async () => {
    await remember(Date.now() - OFFLINE_SESSION_MAX_MS - 60_000)
    await seedCache()
    online = false
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    renderApp()

    expect(await screen.findByRole('alert')).toHaveTextContent("Can't reach the server")
    await waitFor(async () => expect(await cacheRow()).toBeUndefined())
  })

  it('with nobody remembered shows the alert as before, and the cache is untouched', async () => {
    await seedCache()
    online = false
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    renderApp()

    expect(await screen.findByRole('alert')).toHaveTextContent("Can't reach the server")
    expect(await cacheRow()).toBeDefined()
  })

  it('ignores a malformed remembered record', async () => {
    await db.meta.put({ key: 'rememberedUser', value: { id: 'u1', verifiedAt: Date.now() } })
    online = false
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    renderApp()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })

  it('online but the server errors out: after the retries, the remembered user still opens the app', async () => {
    await remember(Date.now() - DAY)
    fetchMock.mockResolvedValue(json(503, {}))
    // shorten the 1+2+4 s waits for this test only
    const original = [...SESSION_RETRY_DELAYS_MS]
    SESSION_RETRY_DELAYS_MS.splice(0, 3, 5, 5, 5)

    try {
      renderApp()
      expect(await screen.findByText(user.email)).toBeInTheDocument()
    } finally {
      SESSION_RETRY_DELAYS_MS.splice(0, 3, ...original)
    }
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(screen.getByTestId('unverified')).toHaveTextContent('true')
  })
})

describe('AuthProvider re-check while the session is unverified', () => {
  async function bootOffline() {
    await remember(Date.now() - DAY)
    online = false
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    renderApp()
    await screen.findByText(user.email)
    fetchMock.mockReset()
  }

  it('on the online event, a 200 refreshes verifiedAt and clears the flag, and fires onSessionVerified', async () => {
    await bootOffline()
    const verified = vi.fn()
    const off = onSessionVerified(verified)
    fetchMock.mockResolvedValue(json(200, { user }))
    online = true
    const before = Date.now()

    window.dispatchEvent(new Event('online'))

    await waitFor(() => expect(screen.getByTestId('unverified')).toHaveTextContent('false'))
    off()
    expect(screen.getByTestId('who')).toHaveTextContent(user.email)
    expect((await remembered())!.verifiedAt as number).toBeGreaterThanOrEqual(before)
    expect(verified).toHaveBeenCalledWith(user)
  })

  it('on visibilitychange to visible it checks again', async () => {
    await bootOffline()
    fetchMock.mockResolvedValue(json(200, { user }))
    online = true
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')

    document.dispatchEvent(new Event('visibilitychange'))

    await waitFor(() => expect(screen.getByTestId('unverified')).toHaveTextContent('false'))
  })

  it('still unreachable: stays as it is, one try and no retry wait', async () => {
    await bootOffline()
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    window.dispatchEvent(new Event('online'))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.getByTestId('unverified')).toHaveTextContent('true')
    expect(screen.getByTestId('who')).toHaveTextContent(user.email)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a 401 lands on Login with the sign-in-again text; remembered user and read cache go, the outbox stays', async () => {
    await remember(Date.now() - DAY)
    await seedCache()
    await seedOutbox()
    online = false
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    renderApp(
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<ProtectedRoute><p>My Day</p></ProtectedRoute>} />
      </Routes>
    )
    await screen.findByText('My Day')
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(json(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }))
    online = true

    window.dispatchEvent(new Event('online'))

    expect(await screen.findByText('Your sign-in expired. Sign in again to send your saved changes.')).toBeInTheDocument()
    await waitFor(async () => expect(await remembered()).toBeUndefined())
    await waitFor(async () => expect(await cacheRow()).toBeUndefined())
    expect(await db.outbox.count()).toBe(1)
  })
})

describe('AuthProvider remembers the signed-in user', () => {
  it('a good session check stores exactly id, email and verifiedAt', async () => {
    fetchMock.mockResolvedValue(json(200, { user }))
    const before = Date.now()
    renderApp()
    await screen.findByText(user.email)
    await waitFor(async () => expect(await remembered()).toBeDefined())
    const row = (await remembered())!
    expect(Object.keys(row).sort()).toEqual(['email', 'id', 'verifiedAt'])
    expect(row.id).toBe(user.id)
    expect(row.email).toBe(user.email)
    expect(row.verifiedAt as number).toBeGreaterThanOrEqual(before)
  })

  it('Sign Out deletes the remembered user and the persisted cache', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/auth/logout' ? json(200, { ok: true }) : json(200, { user })
    )
    await seedCache()
    renderApp()
    await screen.findByText(user.email)
    await waitFor(async () => expect(await remembered()).toBeDefined())

    await userEvent.click(screen.getByRole('button', { name: 'Sign Out' }))

    await waitFor(async () => expect(await remembered()).toBeUndefined())
    await waitFor(async () => expect(await cacheRow()).toBeUndefined())
  })

  it('stores nothing secret: no password or token keys in meta', async () => {
    fetchMock.mockResolvedValue(json(200, { user: { ...user, token: 'abc', password: 'pw' } }))
    renderApp()
    await screen.findByText(user.email)
    await waitFor(async () => expect(await remembered()).toBeDefined())
    expect(JSON.stringify(await db.meta.toArray())).not.toMatch(/token|password|abc/)
  })
})
