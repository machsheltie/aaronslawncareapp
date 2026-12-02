import { describe, it, expect, vi, beforeEach } from 'vitest'

const builder = vi.hoisted(() => {
  const calls: Record<string, unknown[][]> = {}
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'order', 'eq', 'gte', 'lt', 'lte']) {
    b[m] = (...args: unknown[]) => {
      ;(calls[m] ??= []).push(args)
      return b
    }
  }
  b.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null })
  return { b, calls }
})

vi.mock('@/lib/api', () => ({
  api: { from: vi.fn(() => builder.b) },
}))

import { fetchExpenses } from './useExpenses'

describe('fetchExpenses', () => {
  beforeEach(() => {
    for (const k of Object.keys(builder.calls)) delete builder.calls[k]
  })

  it('filters a month with gte(first) and lt(first of next month), never lte', async () => {
    await fetchExpenses({ month: '2027-02' })
    expect(builder.calls.gte).toEqual([['date', '2027-02-01']])
    expect(builder.calls.lt).toEqual([['date', '2027-03-01']])
    expect(builder.calls.lte).toBeUndefined()
  })
})
