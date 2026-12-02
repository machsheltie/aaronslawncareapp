import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fetchCustomers, archiveCustomer, unarchiveCustomer } from '@/hooks/useCustomers'
import { archiveConfirmText, unarchiveConfirmText, archiveValues, unarchiveValues } from '@/lib/customerArchive'

// Component tests (rendering the page and clicking) need jsdom + Testing Library, which are not on
// main yet, so the behaviour is proven here at the hook and logic level: the exact request the page
// sends, and the exact text the dialog shows.

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

describe('customer archive (hooks and dialog text)', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  const body = (n = 0) => JSON.parse(fetchMock.mock.calls[n][1].body as string)

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('the default customer list hides archived customers', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [] }))
    await fetchCustomers('')
    const sent = body()
    expect(sent.table).toBe('customers')
    expect(sent.action).toBe('select')
    expect(sent.filters).toEqual([{ col: 'archived_at', op: 'is', value: null }])
    // the old soft-delete flag is no longer what hides a customer
    expect(JSON.stringify(sent.filters)).not.toContain('deleted_at')
  })

  it('search keeps the archived filter and adds the text match', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [] }))
    await fetchCustomers('smith')
    const filters = body().filters
    expect(filters[0]).toEqual({ col: 'archived_at', op: 'is', value: null })
    expect(filters[1].or).toHaveLength(3)
  })

  it('"Show archived" lists only archived customers', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [] }))
    await fetchCustomers('', true)
    expect(body().filters).toEqual([{ not: { col: 'archived_at', op: 'is', value: null } }])
  })

  it('a failed list request throws so the page shows the error', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'X', message: 'boom' } }), { status: 500 }))
    await expect(fetchCustomers('')).rejects.toThrow('boom')
  })

  it('archiving sends an update by id that sets archived_at, never a delete', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: null }))
    await archiveCustomer('c1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const sent = body()
    expect(sent.action).toBe('update')
    expect(sent.table).toBe('customers')
    expect(sent.filters).toEqual([{ col: 'id', op: 'eq', value: 'c1' }])
    expect(typeof sent.values.archived_at).toBe('string')
    expect(Number.isNaN(Date.parse(sent.values.archived_at))).toBe(false)
    expect(sent.values.is_active).toBe(false)
  })

  it('unarchiving clears archived_at (and the legacy deleted_at) by id', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: null }))
    await unarchiveCustomer('c1')
    const sent = body()
    expect(sent.action).toBe('update')
    expect(sent.filters).toEqual([{ col: 'id', op: 'eq', value: 'c1' }])
    expect(sent.values).toEqual({ archived_at: null, deleted_at: null, is_active: true })
  })

  it('a failed archive throws', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'X', message: 'nope' } }), { status: 400 }))
    await expect(archiveCustomer('c1')).rejects.toThrow('nope')
  })

  it('the archive confirm text says what happens, and does not claim it can be undone as a delete', () => {
    const text = archiveConfirmText('Ann')
    expect(text).toContain('Archive "Ann"')
    expect(text).toMatch(/hidden from your customer list/)
    expect(text).toMatch(/schedules will be paused/)
    expect(text).toMatch(/upcoming scheduled visits will be cancelled/)
    expect(text).toMatch(/invoices, past jobs and photos are kept/)
    expect(text).toMatch(/unarchive/i)
    expect(text).toMatch(/not restored automatically/)
    expect(text).not.toMatch(/delete/i)
  })

  it('the unarchive confirm text says schedules and visits are not restored', () => {
    const text = unarchiveConfirmText('Ann')
    expect(text).toContain('Unarchive "Ann"')
    expect(text).toMatch(/appear in your customer list again/)
    expect(text).toMatch(/stay paused/)
    expect(text).toMatch(/stay cancelled/)
  })

  it('archive and unarchive values are inverses of each other', () => {
    const when = new Date('2026-12-02T15:00:00Z')
    expect(archiveValues(when)).toEqual({ archived_at: '2026-12-02T15:00:00.000Z', is_active: false })
    expect(unarchiveValues()).toMatchObject({ archived_at: null, is_active: true })
  })
})
