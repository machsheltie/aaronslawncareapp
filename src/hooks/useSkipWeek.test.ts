// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

// A recording stand-in for `api`. Plain functions (the vitest config resets vi.fn() between tests).
type Call = { table: string; action: string; values?: unknown; filters: [string, unknown][] }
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
    select() { return this }
    insert(values: unknown) { this.call.action = 'insert'; this.call.values = values; return this }
    update(values: unknown) { this.call.action = 'update'; this.call.values = values; return this }
    eq(col: string, value: unknown) { this.call.filters.push([col, value]); return this }
    order() { return this }
    limit() { return this }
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

import { useSkipWeek } from './useRecurringSchedules'

function run(vars: { scheduleId: string; skipDate: string; reason?: string }) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
  const { result } = renderHook(() => useSkipWeek(), { wrapper })
  return { result, promise: result.current.mutateAsync(vars) }
}

const jobUpdates = () => fake.calls.filter((c) => c.table === 'jobs' && c.action === 'update')

// Replies for a schedule whose one scheduled visit has the given notes.
function reply(notes: string | null, skipError: unknown = null) {
  fake.respond = (c) => {
    if (c.table === 'schedule_skips') return { data: null, error: skipError }
    if (c.table === 'jobs' && c.action === 'select') return { data: [{ id: 'job-9', notes }], error: null }
    return { data: null, error: null }
  }
}

describe('useSkipWeek notes', () => {
  beforeEach(() => {
    fake.calls = []
  })

  it('appends the skip line after the existing notes instead of replacing them', async () => {
    reply('Gate code 1234')
    await run({ scheduleId: 's-1', skipDate: '2026-12-10', reason: 'Rain' }).promise
    expect(jobUpdates()).toHaveLength(1)
    expect(jobUpdates()[0].values).toEqual({ status: 'cancelled', notes: 'Gate code 1234\nSkipped: Rain' })
  })

  it('writes just the skip line when the job has no notes', async () => {
    reply(null)
    await run({ scheduleId: 's-1', skipDate: '2026-12-10', reason: 'Rain' }).promise
    expect(jobUpdates()[0].values).toEqual({ status: 'cancelled', notes: 'Skipped: Rain' })
  })

  it('touches only the job of that schedule and date that is still scheduled', async () => {
    reply('Dog in yard')
    await run({ scheduleId: 's-1', skipDate: '2026-12-10', reason: 'Rain' }).promise
    const filters = Object.fromEntries(jobUpdates()[0].filters)
    expect(filters).toMatchObject({ recurring_schedule_id: 's-1', scheduled_date: '2026-12-10', status: 'scheduled' })
  })
})

describe('useSkipWeek when the skip was already recorded', () => {
  beforeEach(() => {
    fake.calls = []
  })

  it('treats a 23505 unique violation on the skip insert as done and still cancels the job', async () => {
    reply('Gate code 1234', Object.assign(new Error('duplicate key'), { code: '23505' }))
    const { result, promise } = run({ scheduleId: 's-1', skipDate: '2026-12-10', reason: 'Rain' })
    await expect(promise).resolves.toBeUndefined()
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(jobUpdates()).toHaveLength(1)
    expect(jobUpdates()[0].values).toMatchObject({ status: 'cancelled' })
  })

  it('rejects on any other insert error and does not touch the job', async () => {
    reply('Gate code 1234', Object.assign(new Error('boom'), { code: '08006' }))
    await expect(run({ scheduleId: 's-1', skipDate: '2026-12-10' }).promise).rejects.toThrow('boom')
    expect(jobUpdates()).toHaveLength(0)
  })

  it('rejects on an insert error that carries no code', async () => {
    reply(null, new Error('Failed to fetch'))
    await expect(run({ scheduleId: 's-1', skipDate: '2026-12-10' }).promise).rejects.toThrow('Failed to fetch')
    expect(jobUpdates()).toHaveLength(0)
  })
})
