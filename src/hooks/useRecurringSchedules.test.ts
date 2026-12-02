// @vitest-environment jsdom
// alc-nrs: pausing a schedule cancels its future visits, and deleting a schedule never goes ahead
// when cancelling its visits failed. alc-a66: the pause marks the visits it cancels
// (cancel_reason 'paused') and resuming puts back only those, leaving skip dates out.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

// A recording stand-in for `api`. Plain functions (the vitest config resets vi.fn() between tests).
type Call = { table: string; action: string; values?: unknown; options?: unknown; filters: [string, string, unknown][] }
const fake = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (_c: Call): { data: unknown; error: unknown } => ({ data: [], error: null }),
}))

vi.mock('@/lib/api', () => {
  class Builder implements PromiseLike<unknown> {
    private call: Call
    constructor(table: string) {
      this.call = { table, action: 'select', filters: [] }
    }
    private filter(col: string, op: string, value: unknown) { this.call.filters.push([col, op, value]); return this }
    select() { return this }
    insert(values: unknown, options?: unknown) { this.call.action = 'insert'; this.call.values = values; this.call.options = options; return this }
    update(values: unknown) { this.call.action = 'update'; this.call.values = values; return this }
    delete() { this.call.action = 'delete'; return this }
    eq(col: string, value: unknown) { return this.filter(col, 'eq', value) }
    gte(col: string, value: unknown) { return this.filter(col, 'gte', value) }
    in(col: string, value: unknown) { return this.filter(col, 'in', value) }
    is(col: string, value: unknown) { return this.filter(col, 'is', value) }
    order() { return this }
    limit() { return this }
    single() { return this }
    then<A = unknown, B = never>(
      onfulfilled?: ((v: unknown) => A | PromiseLike<A>) | null,
      onrejected?: ((r: unknown) => B | PromiseLike<B>) | null,
    ): PromiseLike<A | B> {
      fake.calls.push(this.call)
      return Promise.resolve(fake.respond(this.call)).then(onfulfilled, onrejected)
    }
  }
  return { api: { from: (table: string) => new Builder(table) } }
})

import { usePauseSchedule, useDeleteRecurringSchedule } from './useRecurringSchedules'

// 21:30 on 2 Dec in Louisville is already 3 Dec in UTC: the "today" the hooks use must be Dec 2.
const NOW = '2026-12-03T02:30:00Z'
const LOUISVILLE_TODAY = '2026-12-02'

function wrap() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
}

const callsTo = (table: string, action: string) => fake.calls.filter((c) => c.table === table && c.action === action)
const filtersOf = (c: Call) => c.filters.map(([col, op, value]) => ({ col, op, value }))

const SCHEDULE = {
  id: 's-1', customer_id: 'c-1', service_type: 'mowing', frequency: 'weekly', start_date: '2026-11-04', end_date: null,
  preferred_time: null, estimated_price: null, notes: null, customer_instructions: null, last_generated_date: null,
  is_active: false, paused_at: '2026-12-01T00:00:00Z', pause_reason: null,
}

beforeEach(() => {
  fake.calls = []
  fake.respond = () => ({ data: [], error: null })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(NOW))
})
afterEach(() => vi.useRealTimers())

describe('usePauseSchedule: pausing', () => {
  it("cancels that schedule's still-scheduled visits from the Louisville today, marked cancel_reason 'paused', with nothing else touched", async () => {
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', pause: true, reason: 'Vacation' })

    const cancels = callsTo('jobs', 'update')
    expect(cancels).toHaveLength(1)
    expect(cancels[0].values).toEqual({ status: 'cancelled', cancel_reason: 'paused' })
    expect(filtersOf(cancels[0])).toEqual(
      expect.arrayContaining([
        { col: 'recurring_schedule_id', op: 'eq', value: 's-1' },
        { col: 'status', op: 'eq', value: 'scheduled' },
        { col: 'scheduled_date', op: 'gte', value: LOUISVILLE_TODAY },
      ]),
    )
    expect(callsTo('jobs', 'delete')).toHaveLength(0)
  })

  it('then marks the schedule paused, in that order', async () => {
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', pause: true, reason: 'Vacation' })

    const cancel = fake.calls.findIndex((c) => c.table === 'jobs' && c.action === 'update')
    const pause = fake.calls.findIndex((c) => c.table === 'recurring_schedules' && c.action === 'update')
    expect(cancel).toBeGreaterThanOrEqual(0)
    expect(pause).toBeGreaterThan(cancel)
    expect(fake.calls[pause].values).toMatchObject({ is_active: false, pause_reason: 'Vacation' })
  })

  it('when cancelling the visits fails, the schedule is not paused and the mutation rejects with that error', async () => {
    fake.respond = (c) => (c.table === 'jobs' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : { data: [], error: null })
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })

    await expect(result.current.mutateAsync({ id: 's-1', pause: true })).rejects.toThrow('Server unreachable')
    expect(callsTo('recurring_schedules', 'update')).toHaveLength(0)
  })
})

describe('usePauseSchedule: resuming', () => {
  // The schedule row the hook reads back, and the cancelled visits that are still ahead.
  function reply(cancelledAhead: { id: string; scheduled_date: string }[], skipDates: string[]) {
    fake.respond = (c) => {
      if (c.table === 'recurring_schedules' && c.action === 'select') return { data: SCHEDULE, error: null }
      if (c.table === 'schedule_skips') return { data: skipDates.map((d) => ({ skip_date: d })), error: null }
      if (c.table === 'jobs' && c.action === 'select') return { data: cancelledAhead, error: null }
      return { data: null, error: null }
    }
  }

  it('runs generation for that schedule: new visits are inserted, ignoring ones that already exist', async () => {
    reply([], [])
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', pause: false })

    const inserts = callsTo('jobs', 'insert')
    expect(inserts).toHaveLength(1)
    expect(inserts[0].options).toMatchObject({ ignoreConflicts: true })
    const rows = inserts[0].values as { recurring_schedule_id: string; scheduled_date: string }[]
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => r.recurring_schedule_id === 's-1' && r.scheduled_date >= LOUISVILLE_TODAY)).toBe(true)
  })

  it("restores only visits the pause cancelled that are still to come: cancel_reason 'paused', from the Louisville today, not deleted", async () => {
    reply([{ id: 'j-1', scheduled_date: '2026-12-09' }], [])
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', pause: false })

    const finds = callsTo('jobs', 'select').filter((c) => c.filters.some(([col]) => col === 'cancel_reason'))
    expect(finds).toHaveLength(1)
    expect(filtersOf(finds[0])).toEqual(
      expect.arrayContaining([
        { col: 'recurring_schedule_id', op: 'eq', value: 's-1' },
        { col: 'status', op: 'eq', value: 'cancelled' },
        { col: 'cancel_reason', op: 'eq', value: 'paused' },
        { col: 'scheduled_date', op: 'gte', value: LOUISVILLE_TODAY },
        { col: 'deleted_at', op: 'is', value: null },
      ]),
    )
    // Put back by id, and only while it is still a pause-cancelled visit (a visit cancelled by
    // hand, cancel_reason 'manual', is never matched).
    const restores = callsTo('jobs', 'update')
    expect(restores).toHaveLength(1)
    expect(restores[0].values).toEqual({ status: 'scheduled', cancel_reason: null })
    expect(filtersOf(restores[0])).toEqual([
      { col: 'id', op: 'in', value: ['j-1'] },
      { col: 'status', op: 'eq', value: 'cancelled' },
      { col: 'cancel_reason', op: 'eq', value: 'paused' },
    ])
  })

  it('leaves a pause-cancelled visit on a skip date cancelled', async () => {
    reply([{ id: 'j-1', scheduled_date: '2026-12-09' }, { id: 'j-2', scheduled_date: '2026-12-16' }], ['2026-12-16'])
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', pause: false })

    const restores = callsTo('jobs', 'update')
    expect(restores).toHaveLength(1)
    expect(filtersOf(restores[0])[0]).toEqual({ col: 'id', op: 'in', value: ['j-1'] })
  })

  it('sends no restore when there is nothing to put back', async () => {
    reply([{ id: 'j-2', scheduled_date: '2026-12-16' }], ['2026-12-16'])
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', pause: false })
    expect(callsTo('jobs', 'update')).toHaveLength(0)
  })

  it('marks the schedule active, then restores, then generates', async () => {
    reply([{ id: 'j-1', scheduled_date: '2026-12-09' }], [])
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', pause: false })

    const active = fake.calls.findIndex((c) => c.table === 'recurring_schedules' && c.action === 'update')
    const restore = fake.calls.findIndex((c) => c.table === 'jobs' && c.action === 'update')
    const insert = fake.calls.findIndex((c) => c.table === 'jobs' && c.action === 'insert')
    expect(active).toBeGreaterThanOrEqual(0)
    expect(restore).toBeGreaterThan(active)
    expect(insert).toBeGreaterThan(restore)
  })

  it('rejects, with that error, when the visits cannot be restored', async () => {
    reply([{ id: 'j-1', scheduled_date: '2026-12-09' }], [])
    const base = fake.respond
    fake.respond = (c) => (c.table === 'jobs' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await expect(result.current.mutateAsync({ id: 's-1', pause: false })).rejects.toThrow('Server unreachable')
  })

  it('rejects when the schedule cannot be resumed', async () => {
    fake.respond = (c) => (c.table === 'recurring_schedules' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : { data: [], error: null })
    const { result } = renderHook(() => usePauseSchedule(), { wrapper: wrap() })
    await expect(result.current.mutateAsync({ id: 's-1', pause: false })).rejects.toThrow('Server unreachable')
  })
})

describe('useDeleteRecurringSchedule', () => {
  it('cancels the future visits, then deletes the schedule', async () => {
    const { result } = renderHook(() => useDeleteRecurringSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', cancelFutureJobs: true })

    const cancel = fake.calls.findIndex((c) => c.table === 'jobs' && c.action === 'update')
    const del = fake.calls.findIndex((c) => c.table === 'recurring_schedules' && c.action === 'delete')
    expect(cancel).toBeGreaterThanOrEqual(0)
    expect(del).toBeGreaterThan(cancel)
    expect(filtersOf(fake.calls[cancel])).toEqual(
      expect.arrayContaining([{ col: 'scheduled_date', op: 'gte', value: LOUISVILLE_TODAY }]),
    )
    // Not a pause: these visits are never put back, so they carry no 'paused' reason.
    expect(fake.calls[cancel].values).toEqual({ status: 'cancelled' })
  })

  it('when the cancel-future-visits update resolves to { error }, no delete is sent and the mutation rejects', async () => {
    fake.respond = (c) => (c.table === 'jobs' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : { data: [], error: null })
    const { result } = renderHook(() => useDeleteRecurringSchedule(), { wrapper: wrap() })

    await expect(result.current.mutateAsync({ id: 's-1', cancelFutureJobs: true })).rejects.toThrow('Server unreachable')
    expect(callsTo('recurring_schedules', 'delete')).toHaveLength(0)
  })
})
