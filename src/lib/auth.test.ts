import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { api } from '@/lib/api'
import {
  getSession,
  checkSessionWithRetry,
  ServerUnreachableError,
  signIn,
  signOut,
  onAuthStateChange,
  clearCacheOnSignOut
} from '@/lib/auth'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

describe('auth client', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('signIn maps 401 to "Invalid login credentials" and does not notify', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'INVALID_LOGIN', message: 'x' } }))
    const cb = vi.fn()
    const off = onAuthStateChange(cb)
    const { error } = await signIn('a@b.com', 'bad')
    off()
    expect(error?.message).toBe('Invalid login credentials')
    expect(cb).not.toHaveBeenCalled()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/auth/login')
    expect(JSON.parse(init.body)).toEqual({ email: 'a@b.com', password: 'bad' })
  })

  it('signIn maps 429 to the too-many-attempts message', async () => {
    fetchMock.mockResolvedValue(jsonResponse(429, { error: { code: 'TOO_MANY_ATTEMPTS', message: 'x' } }))
    const { error } = await signIn('a@b.com', 'bad')
    expect(error?.message).toBe('Too many failed attempts. Try again in 15 minutes.')
  })

  it('signIn passes network failures through as-is', async () => {
    const boom = new TypeError('Failed to fetch')
    fetchMock.mockRejectedValue(boom)
    const { error } = await signIn('a@b.com', 'pw')
    expect(error).toBe(boom)
  })

  it('signIn on 200 notifies listeners with the user', async () => {
    const user = { id: 'u1', email: 'a@b.com' }
    fetchMock.mockResolvedValue(jsonResponse(200, { user }))
    const cb = vi.fn()
    const off = onAuthStateChange(cb)
    const { error } = await signIn('a@b.com', 'pw')
    off()
    expect(error).toBeNull()
    expect(cb).toHaveBeenCalledWith(user)
  })

  it('getSession returns the user, or null on 401', async () => {
    const user = { id: 'u1', email: 'a@b.com' }
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { user }))
    expect(await getSession()).toEqual(user)
    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }))
    expect(await getSession()).toBeNull()
  })

  it('getSession: a network failure is unreachable, not signed out', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(getSession()).rejects.toBeInstanceOf(ServerUnreachableError)
  })

  it('getSession: a 5xx or a non-JSON reply is unreachable, not signed out', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: { code: 'INTERNAL', message: 'x' } }))
    await expect(getSession()).rejects.toBeInstanceOf(ServerUnreachableError)
    fetchMock.mockResolvedValueOnce(jsonResponse(503, { error: { code: 'X', message: 'x' } }))
    await expect(getSession()).rejects.toBeInstanceOf(ServerUnreachableError)
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 200 }))
    await expect(getSession()).rejects.toBeInstanceOf(ServerUnreachableError)
  })

  it('checkSessionWithRetry retries an unreachable server after each delay, then reports unreachable', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const sleep = vi.fn().mockResolvedValue(undefined)
    expect(await checkSessionWithRetry([1000, 2000, 4000], sleep)).toEqual({ status: 'unreachable' })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000, 4000])
  })

  it('checkSessionWithRetry stops at the first real answer (user or 401)', async () => {
    const user = { id: 'u1', email: 'a@b.com' }
    const sleep = vi.fn().mockResolvedValue(undefined)
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonResponse(502, {}))
      .mockResolvedValueOnce(jsonResponse(200, { user }))
    expect(await checkSessionWithRetry([1000, 2000, 4000], sleep)).toEqual({ status: 'ok', user })
    expect(sleep).toHaveBeenCalledTimes(2)

    fetchMock.mockReset()
    sleep.mockClear()
    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }))
    expect(await checkSessionWithRetry([1000, 2000, 4000], sleep)).toEqual({ status: 'ok', user: null })
    expect(sleep).not.toHaveBeenCalled()
  })

  it('checkSessionWithRetry: with no signal, one try and no retry wait', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { onLine: false })
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await checkSessionWithRetry([1000, 2000, 4000], sleep)).toEqual({ status: 'unreachable' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('a 401 from a data query notifies listeners with null (expired session)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }))
    const cb = vi.fn()
    const off = onAuthStateChange(cb)
    await api.from('jobs').select()
    off()
    expect(cb).toHaveBeenCalledWith(null)
  })

  it('signOut posts logout and notifies listeners with null', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }))
    const cb = vi.fn()
    const off = onAuthStateChange(cb)
    await signOut()
    off()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/logout')
    expect(fetchMock.mock.calls[0][1].method).toBe('POST')
    expect(cb).toHaveBeenCalledWith(null)
  })

  it('unsubscribe stops notifications', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }))
    const cb = vi.fn()
    onAuthStateChange(cb)()
    await signOut()
    expect(cb).not.toHaveBeenCalled()
  })

  const SIGN_OUT_MSG = 'Could not sign out. Check your connection and try again.'

  it('signOut does not notify and rejects on a network failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const cb = vi.fn()
    const off = onAuthStateChange(cb)
    await expect(signOut()).rejects.toThrow(SIGN_OUT_MSG)
    off()
    expect(cb).not.toHaveBeenCalled()
  })

  it('signOut does not notify and rejects on a 500', async () => {
    fetchMock.mockResolvedValue(jsonResponse(500, { error: { code: 'X', message: 'x' } }))
    const cb = vi.fn()
    const off = onAuthStateChange(cb)
    await expect(signOut()).rejects.toThrow(SIGN_OUT_MSG)
    off()
    expect(cb).not.toHaveBeenCalled()
  })

  it('signOut treats 401 (session already gone) as signed out', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }))
    const cb = vi.fn()
    const off = onAuthStateChange(cb)
    await expect(signOut()).resolves.toBeUndefined()
    off()
    expect(cb).toHaveBeenCalledWith(null)
  })

  it('signIn rejects a 200 without a valid user and does not notify', async () => {
    const cb = vi.fn()
    const off = onAuthStateChange(cb)
    for (const body of [{}, { user: { id: 1, email: 'a@b.com' } }, { user: { id: 'u' } }]) {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, body))
      const { error } = await signIn('a@b.com', 'pw')
      expect(error?.message).toBe('Unexpected response from the server.')
    }
    off()
    expect(cb).not.toHaveBeenCalled()
  })

  it('clearCacheOnSignOut clears on null and not on a user; unsubscribes', async () => {
    const client = { clear: vi.fn() }
    const off = clearCacheOnSignOut(client)
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { user: { id: 'u1', email: 'a@b.com' } }))
    await signIn('a@b.com', 'pw')
    expect(client.clear).not.toHaveBeenCalled()
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    await signOut()
    expect(client.clear).toHaveBeenCalledTimes(1)
    off()
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    await signOut()
    expect(client.clear).toHaveBeenCalledTimes(1)
  })
})
