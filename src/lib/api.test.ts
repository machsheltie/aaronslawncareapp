import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { api, ApiError, onUnauthenticated } from '@/lib/api'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

describe('api query client', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  const lastBody = (n = 0) => JSON.parse(fetchMock.mock.calls[n][1].body as string)

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps filters in call order even when added after order()', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: [] }))
    await api
      .from('jobs')
      .select('*, customers(name)')
      .is('deleted_at', null)
      .order('scheduled_date', { ascending: true })
      .eq('status', 'scheduled')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/query')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('same-origin')
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json')
    expect(lastBody()).toEqual({
      table: 'jobs',
      action: 'select',
      select: '*, customers(name)',
      filters: [
        { col: 'deleted_at', op: 'is', value: null },
        { col: 'status', op: 'eq', value: 'scheduled' }
      ],
      order: [{ col: 'scheduled_date', ascending: true }]
    })
  })

  it('defaults order to ascending and supports descending and limit', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: [] }))
    await api.from('customers').select().order('name').order('created_at', { ascending: false }).limit(5)
    expect(lastBody()).toEqual({
      table: 'customers',
      action: 'select',
      select: '*',
      order: [
        { col: 'name', ascending: true },
        { col: 'created_at', ascending: false }
      ],
      limit: 5
    })
  })

  it('encodes all filter operators, not and or', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: [] }))
    await api
      .from('t')
      .select()
      .neq('a', 1)
      .gte('b', 2)
      .lte('c', 3)
      .like('d', 'x%')
      .in('e', [1, 2])
      .not('f', 'is', null)
      .or([
        { col: 'g', op: 'eq', value: 'v' },
        { col: 'h', op: 'ilike', value: '%w%' }
      ])
    expect(lastBody().filters).toEqual([
      { col: 'a', op: 'neq', value: 1 },
      { col: 'b', op: 'gte', value: 2 },
      { col: 'c', op: 'lte', value: 3 },
      { col: 'd', op: 'like', value: 'x%' },
      { col: 'e', op: 'in', value: [1, 2] },
      { not: { col: 'f', op: 'is', value: null } },
      {
        or: [
          { col: 'g', op: 'eq', value: 'v' },
          { col: 'h', op: 'ilike', value: '%w%' }
        ]
      }
    ])
  })

  it('insert().select().single() sets returning and single', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { id: 'r1', a: 1 } }))
    const res = await api.from('jobs').insert({ a: 1 }).select().single()
    expect(lastBody()).toEqual({
      table: 'jobs',
      action: 'insert',
      values: { a: 1 },
      returning: '*',
      single: 'one'
    })
    expect(res).toEqual({ data: { id: 'r1', a: 1 }, error: null })
  })

  it('insert(values, { ignoreConflicts }) sends onConflict ignore; plain insert does not', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: null }))
    await api.from('jobs').insert([{ a: 1 }], { ignoreConflicts: true })
    expect(lastBody()).toEqual({ table: 'jobs', action: 'insert', values: [{ a: 1 }], onConflict: 'ignore' })
    await api.from('jobs').insert([{ a: 1 }])
    expect(lastBody(1)).not.toHaveProperty('onConflict')
  })

  it('update with select(cols) sets returning; delete uses action delete', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: null }))
    await api.from('jobs').update({ x: 1 }).eq('id', '1').select('id, x')
    expect(lastBody()).toEqual({
      table: 'jobs',
      action: 'update',
      values: { x: 1 },
      filters: [{ col: 'id', op: 'eq', value: '1' }],
      returning: 'id, x'
    })
    await api.from('jobs').delete().eq('id', '2')
    expect(lastBody(1)).toEqual({
      table: 'jobs',
      action: 'delete',
      filters: [{ col: 'id', op: 'eq', value: '2' }]
    })
  })

  it('chained updates post once each when awaited', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(200, { data: null }))
    const b1 = api.from('jobs').update({ x: 1 }).eq('id', '1')
    const b2 = api.from('jobs').update({ x: 2 }).eq('id', '2')
    expect(fetchMock).not.toHaveBeenCalled()
    const [r1, r2] = await Promise.all([b1, b2])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(r1).toEqual({ data: null, error: null })
    expect(r2).toEqual({ data: null, error: null })
    expect(lastBody(0).values).toEqual({ x: 1 })
    expect(lastBody(1).values).toEqual({ x: 2 })
  })

  it('count + head resolves count', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: null, count: 7 }))
    const res = await api.from('jobs').select('*', { count: 'exact', head: true })
    expect(lastBody()).toEqual({
      table: 'jobs',
      action: 'select',
      select: '*',
      count: 'exact',
      head: true
    })
    expect(res).toEqual({ data: null, count: 7, error: null })
  })

  it('returns server errors as ApiError', async () => {
    fetchMock.mockResolvedValue(jsonResponse(400, { error: { code: '23505', message: 'dup' } }))
    const res = await api.from('jobs').insert({ a: 1 })
    expect(res.data).toBeNull()
    expect(res.error).toBeInstanceOf(ApiError)
    const err = res.error as ApiError
    expect(err.message).toBe('dup')
    expect(err.code).toBe('23505')
    expect(err.status).toBe(400)
  })

  it('tolerates string-shaped errors', async () => {
    fetchMock.mockResolvedValue(jsonResponse(500, { error: 'boom' }))
    const res = await api.from('jobs').select()
    const err = res.error as ApiError
    expect(err).toBeInstanceOf(ApiError)
    expect(err.message).toBe('boom')
    expect(err.code).toBe('ERROR')
  })

  it('returns network failures as the original error and never throws', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const res = await api.from('jobs').select()
    expect(res.data).toBeNull()
    expect(res.error).toBeInstanceOf(TypeError)
    expect(res.error?.message).toContain('fetch')
  })

  it('notifies onUnauthenticated listeners once on 401', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }))
    const cb = vi.fn()
    const off = onUnauthenticated(cb)
    const res = await api.from('jobs').select()
    expect(cb).toHaveBeenCalledTimes(1)
    expect((res.error as ApiError).status).toBe(401)
    off()
    await api.from('jobs').select()
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('a throwing listener does not stop later listeners or replace the 401 error', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }))
    const bad = vi.fn(() => {
      throw new Error('listener boom')
    })
    const good = vi.fn()
    const offBad = onUnauthenticated(bad)
    const offGood = onUnauthenticated(good)
    const res = await api.from('jobs').select()
    offBad()
    offGood()
    expect(bad).toHaveBeenCalledTimes(1)
    expect(good).toHaveBeenCalledTimes(1)
    expect(res.error).toBeInstanceOf(ApiError)
    expect((res.error as ApiError).status).toBe(401)
  })

  it('awaiting the same builder twice posts twice', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(200, { data: [] }))
    const b = api.from('jobs').select()
    await b
    await b
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('api storage and functions', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('upload POSTs the raw body with the file type', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { path: 'j1/1-before.jpg' } }))
    const blob = new Blob(['x'], { type: 'image/jpeg' })
    const res = await api.storage.from('job-photos').upload('j1/1-before.jpg', blob)
    expect(res).toEqual({ data: { path: 'j1/1-before.jpg' }, error: null })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/storage/upload?bucket=job-photos&path=j1%2F1-before.jpg')
    expect(init.method).toBe('POST')
    expect(init.body).toBe(blob)
    expect(init.headers['content-type']).toBe('image/jpeg')
  })

  it('upload rejects oversized files client-side without calling fetch', async () => {
    const big = { size: 6_000_001, type: 'image/jpeg' } as Blob
    const res = await api.storage.from('receipts').upload('a.jpg', big)
    expect(res.data).toBeNull()
    expect((res.error as ApiError).code).toBe('FILE_TOO_LARGE')
    expect(res.error?.message).toBe('Photo is too large to upload (max 6 MB).')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('upload returns server errors', async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'nope' } }))
    const res = await api.storage.from('job-photos').upload('a', new Blob(['x'], { type: 'image/png' }))
    expect(res.data).toBeNull()
    expect((res.error as ApiError).code).toBe('NOT_FOUND')
  })

  it('createSignedUrl posts bucket, path, expiresIn', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { signedUrl: 'https://s/x' } }))
    const res = await api.storage.from('job-photos').createSignedUrl('j/a.jpg', 3600)
    expect(res).toEqual({ data: { signedUrl: 'https://s/x' }, error: null })
    expect(fetchMock.mock.calls[0][0]).toBe('/api/storage/sign')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ bucket: 'job-photos', path: 'j/a.jpg', expiresIn: 3600 })
  })

  it('remove posts bucket and paths', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: null }))
    const res = await api.storage.from('job-photos').remove(['a', 'b'])
    expect(res.error).toBeNull()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/storage/remove')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ bucket: 'job-photos', paths: ['a', 'b'] })
  })

  it('functions.invoke maps names to stripe routes and returns data', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { clientSecret: 'cs' }))
    const res = await api.functions.invoke('create-payment-intent', { body: { invoiceId: 'i' } })
    expect(res).toEqual({ data: { clientSecret: 'cs' }, error: null })
    expect(fetchMock.mock.calls[0][0]).toBe('/api/stripe/create-payment-intent')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ invoiceId: 'i' })
  })

  it('functions.invoke non-2xx gives error with readable raw Response context', async () => {
    fetchMock.mockResolvedValue(jsonResponse(400, { error: 'bad phone' }))
    const res = await api.functions.invoke('send-invoice-sms', { body: { a: 1 } })
    expect(fetchMock.mock.calls[0][0]).toBe('/api/stripe/send-invoice')
    expect(res.data).toBeNull()
    const err = res.error as ApiError
    expect(err.status).toBe(400)
    expect(await err.context!.text()).toBe('{"error":"bad phone"}')
  })

  it('functions.invoke rejects unknown function names', async () => {
    const res = await api.functions.invoke('nope', { body: {} })
    expect(res.data).toBeNull()
    expect(res.error).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
