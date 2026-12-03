// @vitest-environment jsdom
// alc-nrs: pausing a schedule cancels its future visits, and deleting a schedule never goes ahead
// when cancelling its visits failed. alc-a66: the pause marks the visits it cancels
// (cancel_reason 'paused') and resuming puts back only those, leaving skip dates out.
// alc-d50: editing a schedule brings its future visits in line.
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

import { usePauseSchedule, useDeleteRecurringSchedule, useUpdateRecurringSchedule, useGenerateUpcomingJobs } from './useRecurringSchedules'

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
      if (c.table === 'jobs' && c.action === 'select') {
        // the visits the pause cancelled; none were cancelled by an edit
        const byEdit = c.filters.some(([col, , v]) => col === 'cancel_reason' && v === 'schedule_edit')
        return { data: byEdit ? [] : cancelledAhead, error: null }
      }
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

    const finds = callsTo('jobs', 'select').filter((c) => c.filters.some(([col, , v]) => col === 'cancel_reason' && v === 'paused'))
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

// alc-d50: editing a schedule. Weekly on Wednesdays from Wed 4 Nov; generated on Wed 2 Dec: visits
// Dec 2, 9, 16, 23, 30 (last_generated_date Dec 30), all still 'scheduled'.
describe('useUpdateRecurringSchedule: editing a schedule', () => {
  const EDITABLE = {
    id: 's-1', customer_id: 'c-1', service_type: 'mowing', frequency: 'weekly', start_date: '2026-11-04', end_date: null,
    preferred_time: '08:00:00', estimated_price: 60, notes: 'Gate code 1234', customer_instructions: null,
    last_generated_date: '2026-12-30', is_active: true, paused_at: null, pause_reason: null,
  }
  // Each carries the schedule's own note, as a generated visit does.
  const AHEAD = ['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30'].map((d) => ({ id: `j-${d.slice(5)}`, scheduled_date: d, notes: 'Gate code 1234' }))
  const jobId = (date: string) => `j-${date.slice(5)}`

  type Visit = { id: string; scheduled_date: string; notes?: string | null; is_rescheduled?: boolean }
  type Setup = { schedule?: Record<string, unknown>; ahead?: Visit[]; editCancelled?: Visit[]; invoiced?: string[]; skips?: string[] }
  // The schedule row, the visits still to come (scheduled, or cancelled by an earlier edit), the
  // invoices on them and the skip dates, as the server holds them. `ahead` answers the lookups of
  // scheduled visits and `editCancelled` the lookups of edit-cancelled ones; the lookup of both
  // together (the generator's) gets both, with a visit this edit cancelled moved from one to the other.
  function serve({ schedule = EDITABLE, ahead = AHEAD, editCancelled: editCancelledAtStart = [], invoiced = [], skips = [] }: Setup = {}) {
    let editCancelled = editCancelledAtStart
    const cancelledByThisEdit = new Set<string>()
    fake.respond = (c) => {
      if (c.table === 'jobs' && c.action === 'update' && (c.values as { status?: string }).status === 'cancelled') {
        const ids = c.filters.find(([col, op]) => col === 'id' && op === 'in')?.[2] as string[] | undefined
        for (const id of ids ?? []) cancelledByThisEdit.add(id)
      }
      if (c.table === 'jobs' && c.action === 'update' && (c.values as { status?: string }).status === 'scheduled') {
        // a visit brought back is not edit-cancelled any more, as on the server
        const brought = c.filters.find(([col, op]) => col === 'id' && op === 'in')?.[2] as string[] | undefined
        editCancelled = editCancelled.filter((v) => !brought?.includes(v.id))
      }
      if (c.table === 'recurring_schedules' && c.action === 'select') return { data: schedule, error: null }
      if (c.table === 'jobs' && c.action === 'select') {
        const edited = c.filters.some(([col, , v]) => col === 'cancel_reason' && v === 'schedule_edit')
        const both = c.filters.some(([col, op]) => col === 'status' && op === 'in')
        if (both) {
          const row = { recurring_schedule_id: 's-1', notes: null, is_rescheduled: false }
          const cancelledNow = ahead.filter((v) => cancelledByThisEdit.has(v.id))
          return {
            data: [
              ...ahead.filter((v) => !cancelledByThisEdit.has(v.id)).map((v) => ({ ...row, ...v, status: 'scheduled', cancel_reason: null })),
              ...[...editCancelled, ...cancelledNow].map((v) => ({ ...row, ...v, status: 'cancelled', cancel_reason: 'schedule_edit' })),
            ],
            error: null,
          }
        }
        return { data: edited ? editCancelled : ahead, error: null }
      }
      if (c.table === 'invoices') return { data: invoiced.map((job_id) => ({ job_id })), error: null }
      if (c.table === 'schedule_skips') return { data: skips.map((d) => ({ skip_date: d })), error: null }
      return { data: null, error: null }
    }
  }
  const edit = async (changes: Record<string, unknown>) => {
    const { result } = renderHook(() => useUpdateRecurringSchedule(), { wrapper: wrap() })
    return result.current.mutateAsync({ id: 's-1', changes })
  }
  const jobUpdates = () => callsTo('jobs', 'update')
  const scheduleUpdates = () => callsTo('recurring_schedules', 'update')
  const cancelsOf = () => jobUpdates().filter((u) => (u.values as { status?: string }).status === 'cancelled')
  const generatedDates = () => (callsTo('jobs', 'insert')[0]?.values as { scheduled_date: string }[] | undefined)?.map((r) => r.scheduled_date) ?? []
  const idsOf = (c: Call) => filtersOf(c).find((f) => f.col === 'id' && f.op === 'in')?.value
  const ONLY_FUTURE_SCHEDULED = [
    { col: 'recurring_schedule_id', op: 'eq', value: 's-1' },
    { col: 'status', op: 'eq', value: 'scheduled' },
    { col: 'scheduled_date', op: 'gte', value: LOUISVILLE_TODAY },
  ]

  beforeEach(() => serve())

  describe('price, time, service, notes', () => {
    it("acceptance 2: a new price updates the schedule row, then sends one jobs update with the new price, limited to that schedule's scheduled visits from the Louisville today", async () => {
      await edit({ estimated_price: 85 })

      expect(scheduleUpdates()).toHaveLength(1)
      expect(scheduleUpdates()[0].values).toMatchObject({ estimated_price: 85 })
      expect(filtersOf(scheduleUpdates()[0])).toEqual([{ col: 'id', op: 'eq', value: 's-1' }])

      expect(jobUpdates()).toHaveLength(1)
      expect(jobUpdates()[0].values).toEqual({ estimated_price: 85 })
      expect(filtersOf(jobUpdates()[0])).toEqual(expect.arrayContaining(ONLY_FUTURE_SCHEDULED))
      // named by id, so a visit that stopped being scheduled meanwhile is not matched
      expect(idsOf(jobUpdates()[0])).toEqual(AHEAD.map((j) => j.id))
      // price is not a change of pattern: nothing is cancelled or generated
      expect(callsTo('jobs', 'insert')).toHaveLength(0)
      expect(scheduleUpdates()[0].values).not.toHaveProperty('last_generated_date')
    })

    it('acceptance 2: sends only the fields that changed, so an unchanged schedule note does not overwrite a hand-edited one on a visit', async () => {
      await edit({ estimated_price: 85, notes: 'Gate code 1234', preferred_time: '08:00', service_type: 'mowing' })
      expect(jobUpdates()[0].values).toEqual({ estimated_price: 85 })
    })

    it('a new time, service, notes and instructions reach the visits under the visit column names', async () => {
      await edit({ preferred_time: '09:30', service_type: 'edging', notes: 'Use the side gate', customer_instructions: 'Dog in yard' })
      expect(jobUpdates()).toHaveLength(1)
      expect(jobUpdates()[0].values).toEqual({
        scheduled_time_start: '09:30', service_type: 'edging', notes: 'Use the side gate', customer_instructions: 'Dog in yard',
      })
    })

    it('clearing the price clears it on the visits too', async () => {
      await edit({ estimated_price: null })
      expect(jobUpdates()[0].values).toEqual({ estimated_price: null })
    })

    it('acceptance 2: every update to jobs carries the schedule, status scheduled and from-today filters; none is sent without them', async () => {
      await edit({ estimated_price: 85, frequency: 'biweekly', end_date: '2027-03-01' })
      expect(jobUpdates().length).toBeGreaterThan(0)
      for (const u of jobUpdates()) expect(filtersOf(u)).toEqual(expect.arrayContaining(ONLY_FUTURE_SCHEDULED))
    })

    it('acceptance 4: the visits it targets are looked up as scheduled ones (or ones an earlier edit cancelled), and each update re-checks that, so a completed or in-progress visit is never in the target set', async () => {
      await edit({ estimated_price: 85, frequency: 'biweekly' })
      const status = (c: Call) => filtersOf(c).find((f) => f.col === 'status')
      const reason = (c: Call) => filtersOf(c).find((f) => f.col === 'cancel_reason')
      const lookups = callsTo('jobs', 'select')
      expect(lookups.length).toBeGreaterThan(0)
      const isTarget = (c: Call) =>
        status(c)?.value === 'scheduled' || (status(c)?.value === 'cancelled' && reason(c)?.value === 'schedule_edit')
      // the generator's one lookup reads scheduled and cancelled visits and picks the edit-cancelled ones itself
      const isCombined = (c: Call) => status(c)?.op === 'in' && JSON.stringify(status(c)?.value) === JSON.stringify(['scheduled', 'cancelled'])
      for (const c of lookups) expect(isTarget(c) || isCombined(c)).toBe(true)
      for (const c of jobUpdates()) expect(isTarget(c)).toBe(true) // every update re-checks it
    })

    it('leaves a visit that already has an invoice alone', async () => {
      serve({ invoiced: [jobId('2026-12-09')] })
      await edit({ estimated_price: 85 })
      expect(idsOf(jobUpdates()[0])).toEqual(AHEAD.filter((j) => j.scheduled_date !== '2026-12-09').map((j) => j.id))
    })

    it('a time written 08:00 is the same as the stored 08:00:00: nothing is sent', async () => {
      await edit({ preferred_time: '08:00', estimated_price: 60 })
      expect(jobUpdates()).toHaveLength(0)
      expect(scheduleUpdates()).toHaveLength(0)
    })

    it('with no visits to come, the schedule is still updated and no visit update is sent', async () => {
      serve({ ahead: [] })
      await edit({ estimated_price: 85 })
      expect(scheduleUpdates()).toHaveLength(1)
      expect(jobUpdates()).toHaveLength(0)
    })

    it('updates the visits before the schedule row, so a failed save can be retried and still reach the visits', async () => {
      await edit({ estimated_price: 85 })
      const visits = fake.calls.findIndex((c) => c.table === 'jobs' && c.action === 'update')
      const row = fake.calls.findIndex((c) => c.table === 'recurring_schedules' && c.action === 'update')
      expect(visits).toBeGreaterThanOrEqual(0)
      expect(row).toBeGreaterThan(visits)
    })

    it('when the visits cannot be updated, the schedule is not changed and the save rejects with that error', async () => {
      const base = fake.respond
      fake.respond = (c) => (c.table === 'jobs' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
      await expect(edit({ estimated_price: 85 })).rejects.toThrow('Server unreachable')
      expect(scheduleUpdates()).toHaveLength(0)
    })

    it('when the schedule cannot be saved, it rejects with that error', async () => {
      const base = fake.respond
      fake.respond = (c) => (c.table === 'recurring_schedules' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
      await expect(edit({ estimated_price: 85 })).rejects.toThrow('Server unreachable')
    })

    it('alc-kvz: when the schedule cannot be saved, the visits that took the new price get the old one back, so they match the row', async () => {
      const base = fake.respond
      fake.respond = (c) => (c.table === 'recurring_schedules' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
      await expect(edit({ estimated_price: 85 })).rejects.toThrow('Server unreachable')
      const priceUpdates = jobUpdates().filter((u) => 'estimated_price' in (u.values as object))
      expect(priceUpdates.map((u) => (u.values as { estimated_price: number }).estimated_price)).toEqual([85, 60])
      const undo = priceUpdates[1]
      expect(idsOf(undo)).toEqual(AHEAD.map((v) => v.id))
      expect(filtersOf(undo)).toEqual(expect.arrayContaining(ONLY_FUTURE_SCHEDULED))
      const row = fake.calls.findIndex((c) => c.table === 'recurring_schedules' && c.action === 'update')
      expect(fake.calls.indexOf(undo)).toBeGreaterThan(row)
    })

    it('alc-kvz: when the schedule cannot be saved, a new note goes back only to the visits that took it, and a note written on a visit is left alone', async () => {
      serve({ ahead: [{ ...AHEAD[0], notes: 'Own note' }, ...AHEAD.slice(1)] })
      const base = fake.respond
      fake.respond = (c) => (c.table === 'recurring_schedules' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
      await expect(edit({ notes: 'Side gate' })).rejects.toThrow('Server unreachable')
      const noteUpdates = jobUpdates().filter((u) => 'notes' in (u.values as object))
      const undo = noteUpdates[noteUpdates.length - 1]
      expect(undo.values).toEqual({ notes: 'Gate code 1234' })
      expect(idsOf(undo)).toEqual(AHEAD.slice(1).map((v) => v.id))
    })
  })

  describe('frequency, start date, end date', () => {
    it('acceptance 3: weekly to biweekly cancels the visits that are not on the new pattern, then generates from the next due date, 14 days apart', async () => {
      await edit({ frequency: 'biweekly' })

      // Dec 9 and Dec 23 are not on the new pattern; Dec 2, 16, 30 already are and stay.
      expect(cancelsOf()).toHaveLength(1)
      // with its own reason, so a later edit can tell it from a skip or a cancel by hand
      expect(cancelsOf()[0].values).toEqual({ status: 'cancelled', cancel_reason: 'schedule_edit' })
      expect(idsOf(cancelsOf()[0])).toEqual([jobId('2026-12-09'), jobId('2026-12-23')])
      expect(filtersOf(cancelsOf()[0])).toEqual(expect.arrayContaining(ONLY_FUTURE_SCHEDULED))

      // generation runs for the new pattern, conflicts with kept visits ignored
      const inserts = callsTo('jobs', 'insert')
      expect(inserts).toHaveLength(1)
      expect(inserts[0].options).toMatchObject({ ignoreConflicts: true })
      expect(generatedDates()).toEqual(['2026-12-02', '2026-12-16', '2026-12-30'])
      expect(scheduleUpdates()[0].values).toMatchObject({ frequency: 'biweekly' })
    })

    it('acceptance 3: the order is cancel, then save the schedule, then generate', async () => {
      await edit({ frequency: 'biweekly' })
      const cancel = fake.calls.findIndex((c) => c.table === 'jobs' && c.action === 'update')
      const save = fake.calls.findIndex((c) => c.table === 'recurring_schedules' && c.action === 'update')
      const insert = fake.calls.findIndex((c) => c.table === 'jobs' && c.action === 'insert')
      expect(cancel).toBeGreaterThanOrEqual(0)
      expect(save).toBeGreaterThan(cancel)
      expect(insert).toBeGreaterThan(save)
    })

    it('generation starts again from the start date: the old marker (Dec 30) is cleared so it cannot cut the new pattern off', async () => {
      await edit({ frequency: 'monthly' })
      expect(scheduleUpdates()[0].values).toMatchObject({ frequency: 'monthly', last_generated_date: null })
      // the generator then moves the marker to the last date it generated
      const marker = scheduleUpdates()[1]
      expect(marker.values).toEqual({ last_generated_date: expect.any(String) })
    })

    it('a skip date is not generated again', async () => {
      serve({ skips: ['2026-12-16'] })
      await edit({ frequency: 'biweekly' })
      expect(generatedDates()).toEqual(['2026-12-02', '2026-12-30'])
    })

    it('a new start date is regenerated the same way, from that date', async () => {
      await edit({ start_date: '2026-12-10' })
      // Thursdays from Dec 10: Dec 2 to 9 are not on the pattern, Dec 10, 17, 24 (and 31) are.
      expect(idsOf(cancelsOf()[0])).toEqual(AHEAD.map((j) => j.id))
      expect(generatedDates()).toEqual(['2026-12-10', '2026-12-17', '2026-12-24'])
    })

    it('an earlier end date cancels the visits after it, and the old marker stays', async () => {
      await edit({ end_date: '2026-12-16' })
      expect(cancelsOf()).toHaveLength(1)
      expect(idsOf(cancelsOf()[0])).toEqual([jobId('2026-12-23'), jobId('2026-12-30')])
      expect(callsTo('jobs', 'insert')).toHaveLength(0)
      expect(scheduleUpdates()[0].values).toEqual({ end_date: '2026-12-16' })
    })

    it('a later end date cancels nothing, and a visit a rain day moved to another day survives the change', async () => {
      serve({ ahead: [...AHEAD, { id: 'j-moved', scheduled_date: '2026-12-10', is_rescheduled: true }] })
      await edit({ end_date: '2027-06-01' })
      expect(jobUpdates()).toHaveLength(0)
      expect(scheduleUpdates()[0].values).toEqual({ end_date: '2027-06-01' })
    })

    it('a visit that has an invoice is not cancelled either', async () => {
      serve({ invoiced: [jobId('2026-12-09')] })
      await edit({ frequency: 'biweekly' })
      expect(idsOf(cancelsOf()[0])).toEqual([jobId('2026-12-23')])
    })

    it('when cancelling the stale visits fails, the schedule is not changed and the save rejects with that error', async () => {
      const base = fake.respond
      fake.respond = (c) => (c.table === 'jobs' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
      await expect(edit({ frequency: 'biweekly' })).rejects.toThrow('Server unreachable')
      expect(scheduleUpdates()).toHaveLength(0)
      expect(callsTo('jobs', 'insert')).toHaveLength(0)
    })

    it('when generation fails after the schedule is saved, the save still succeeds (the next My Day visit generates the rest)', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const base = fake.respond
      fake.respond = (c) => (c.table === 'jobs' && c.action === 'insert' ? { data: null, error: new Error('Server unreachable') } : base(c))
      await expect(edit({ frequency: 'biweekly' })).resolves.toBeDefined()
      expect(scheduleUpdates()[0].values).toMatchObject({ frequency: 'biweekly', last_generated_date: null })
    })

    it('alc-kvz: price and frequency together, a failed schedule save puts back the cancelled visits and the old price', async () => {
      const base = fake.respond
      fake.respond = (c) => (c.table === 'recurring_schedules' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
      await expect(edit({ estimated_price: 85, frequency: 'biweekly' })).rejects.toThrow('Server unreachable')
      const afterRow = jobUpdates().slice(jobUpdates().findIndex((u) => (u.values as { status?: string }).status === 'cancelled') + 1)
      expect(afterRow.map((u) => JSON.stringify(u.values))).toEqual(
        expect.arrayContaining([JSON.stringify({ status: 'scheduled', cancel_reason: null }), JSON.stringify({ estimated_price: 60 })]),
      )
      // the stale visits must be 'scheduled' again before the price goes back, as the undo only matches scheduled ones
      const values = jobUpdates().map((u) => JSON.stringify(u.values))
      const putBack = values.lastIndexOf(JSON.stringify({ status: 'scheduled', cancel_reason: null }))
      expect(putBack).toBeGreaterThan(-1)
      expect(values.lastIndexOf(JSON.stringify({ estimated_price: 60 }))).toBeGreaterThan(putBack)
    })

    it('price and frequency together: the price goes onto the visits first, then the stale ones are cancelled', async () => {
      await edit({ estimated_price: 85, frequency: 'biweekly' })
      expect(jobUpdates().map((u) => Object.keys(u.values as object).join(','))).toEqual(['estimated_price', 'status,cancel_reason'])
    })
    describe('visits an earlier edit cancelled (round 2)', () => {
      // biweekly now, Dec 9 and Dec 23 cancelled by the edit that made it so; going back to weekly
      const BIWEEKLY = { ...EDITABLE, frequency: 'biweekly' }
      const EDITED = [jobId('2026-12-09'), jobId('2026-12-23')].map((id, i) => ({ id, scheduled_date: ['2026-12-09', '2026-12-23'][i] }))
      const ON_BIWEEKLY = AHEAD.filter((v) => ['2026-12-02', '2026-12-16', '2026-12-30'].includes(v.scheduled_date))
      const revives = () => jobUpdates().filter((u) => (u.values as { status?: string }).status === 'scheduled')

      it('weekly again: brings back the visits the first edit cancelled, as scheduled, only while they are still edit-cancelled, with the schedule values', async () => {
        serve({ schedule: BIWEEKLY, ahead: ON_BIWEEKLY, editCancelled: EDITED })
        await edit({ frequency: 'weekly', estimated_price: 95 })

        expect(revives()).toHaveLength(1)
        expect(revives()[0].values).toEqual({
          status: 'scheduled', cancel_reason: null, service_type: 'mowing', scheduled_time_start: '08:00:00',
          estimated_price: 95, notes: 'Gate code 1234', customer_instructions: null,
        })
        expect(idsOf(revives()[0])).toEqual(EDITED.map((v) => v.id))
        expect(filtersOf(revives()[0])).toEqual(
          expect.arrayContaining([
            { col: 'recurring_schedule_id', op: 'eq', value: 's-1' },
            { col: 'status', op: 'eq', value: 'cancelled' },
            { col: 'cancel_reason', op: 'eq', value: 'schedule_edit' },
            { col: 'scheduled_date', op: 'gte', value: LOUISVILLE_TODAY },
          ]),
        )
        expect(cancelsOf()).toHaveLength(0)
      })

      it('reads only visits still to come, not deleted, and puts back only ones an edit cancelled, never a pause, hand or skip cancel', async () => {
        serve({ schedule: BIWEEKLY, ahead: ON_BIWEEKLY, editCancelled: EDITED })
        await edit({ frequency: 'weekly' })
        const lookup = callsTo('jobs', 'select').find((c) => filtersOf(c).some((f) => f.col === 'status' && f.op === 'in'))
        expect(filtersOf(lookup!)).toEqual(
          expect.arrayContaining([
            { col: 'recurring_schedule_id', op: 'in', value: ['s-1'] },
            { col: 'status', op: 'in', value: ['scheduled', 'cancelled'] },
            { col: 'scheduled_date', op: 'gte', value: LOUISVILLE_TODAY },
            { col: 'deleted_at', op: 'is', value: null },
          ]),
        )
        // what is put back is named by id and re-checked as edit-cancelled by the update itself
        expect(idsOf(revives()[0])).toEqual(EDITED.map((v) => v.id))
        expect(filtersOf(revives()[0])).toEqual(expect.arrayContaining([{ col: 'cancel_reason', op: 'eq', value: 'schedule_edit' }]))
      })

      it('brings back only the dates the schedule now needs: not a skip date, not one with an invoice', async () => {
        serve({ schedule: BIWEEKLY, ahead: ON_BIWEEKLY, editCancelled: EDITED, skips: ['2026-12-09'], invoiced: [jobId('2026-12-23')] })
        await edit({ frequency: 'weekly' })
        expect(revives()).toHaveLength(0)
      })

      it('a start date moved back brings back the visits on the restored dates, and cancels the ones the other date generated', async () => {
        const THURSDAYS = ['2026-12-10', '2026-12-17', '2026-12-24'].map((d) => ({ id: `t-${d.slice(5)}`, scheduled_date: d }))
        serve({ schedule: { ...EDITABLE, start_date: '2026-12-10', last_generated_date: '2026-12-24' }, ahead: THURSDAYS, editCancelled: AHEAD })
        await edit({ start_date: '2026-11-04' })
        expect(idsOf(revives()[0])).toEqual(AHEAD.map((v) => v.id))
        expect(idsOf(cancelsOf()[0])).toEqual(THURSDAYS.map((v) => v.id))
      })

      it('a later end date brings back the visits an earlier end date cut, and keeps the old marker', async () => {
        const CUT = ['2026-12-23', '2026-12-30'].map((d) => ({ id: `j-${d.slice(5)}`, scheduled_date: d }))
        serve({ schedule: { ...EDITABLE, end_date: '2026-12-16' }, ahead: AHEAD.slice(0, 3), editCancelled: CUT })
        await edit({ end_date: '2027-06-01' })
        expect(idsOf(revives()[0])).toEqual(CUT.map((v) => v.id))
        expect(scheduleUpdates()[0].values).toEqual({ end_date: '2027-06-01' })
      })

      it('alc-8v3: a price-only edit also brings back the visits an edit cancelled on dates the schedule still needs (healing a failed edit)', async () => {
        serve({ editCancelled: EDITED })
        await edit({ estimated_price: 85 })
        expect(revives()).toHaveLength(1)
        expect(idsOf(revives()[0])).toEqual(EDITED.map((v) => v.id))
        expect(revives()[0].values).toMatchObject({ status: 'scheduled', cancel_reason: null, estimated_price: 85 })
        // after the schedule row is saved, so a failed save never leaves visits on a pattern the row lacks
        const revive = fake.calls.findIndex((c) => c.table === 'jobs' && c.action === 'update' && (c.values as { status?: string }).status === 'scheduled')
        const save = fake.calls.findIndex((c) => c.table === 'recurring_schedules' && c.action === 'update')
        expect(revive).toBeGreaterThan(save)
      })

      it('alc-8v3: a visit with a note of its own keeps it; one with none takes the schedule note', async () => {
        const WITH_NOTE = [{ ...EDITED[0], notes: 'Dog in the yard' }, { ...EDITED[1], notes: null }]
        serve({ editCancelled: WITH_NOTE })
        await edit({ estimated_price: 85 })
        const [keeps, takes] = revives()
        expect(idsOf(keeps)).toEqual([EDITED[0].id])
        expect(keeps.values).not.toHaveProperty('notes')
        expect(idsOf(takes)).toEqual([EDITED[1].id])
        expect(takes.values).toMatchObject({ notes: 'Gate code 1234' })
      })

      it('alc-8v3: a paused schedule brings nothing back by an edit (resuming does)', async () => {
        serve({ schedule: { ...EDITABLE, is_active: false, paused_at: '2026-12-01T00:00:00Z' }, editCancelled: EDITED })
        await edit({ estimated_price: 85 })
        expect(revives()).toHaveLength(0)
      })

      it('alc-8v3: saving with nothing changed still brings them back, and sends no schedule update', async () => {
        serve({ editCancelled: EDITED })
        await edit({ estimated_price: 60 })
        expect(revives()).toHaveLength(1)
        expect(scheduleUpdates()).toHaveLength(0)
      })

      it('alc-8v3: a notes edit moves the schedule old note to the edit-cancelled visits that still carry it, and only those', async () => {
        const MIXED = [{ ...EDITED[0], notes: 'Gate code 1234' }, { ...EDITED[1], notes: 'Dog in the yard' }]
        serve({ schedule: BIWEEKLY, ahead: ON_BIWEEKLY, editCancelled: MIXED })
        await edit({ notes: 'Use the side gate' })
        const sync = jobUpdates().find((u) => !('status' in (u.values as object)) && 'notes' in (u.values as object) && filtersOf(u).some((f) => f.col === 'cancel_reason'))
        expect(sync?.values).toEqual({ notes: 'Use the side gate' })
        expect(idsOf(sync!)).toEqual([EDITED[0].id])
      })

      it('alc-kvz: when bringing them back fails, the schedule and job lists are still refreshed, since the schedule was saved', async () => {
        serve({ schedule: BIWEEKLY, ahead: ON_BIWEEKLY, editCancelled: EDITED })
        const base = fake.respond
        fake.respond = (c) => (c.table === 'jobs' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const spy = vi.spyOn(client, 'invalidateQueries')
        const { result } = renderHook(() => useUpdateRecurringSchedule(), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) })
        await expect(result.current.mutateAsync({ id: 's-1', changes: { frequency: 'weekly' } })).rejects.toThrow('Server unreachable')
        const keys = spy.mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey[0])
        expect(keys).toEqual(expect.arrayContaining(['recurring_schedules', 'jobs']))
      })

      it('alc-kvz: a failure that left the schedule unsaved does not refresh the lists', async () => {
        const base = fake.respond
        fake.respond = (c) => (c.table === 'recurring_schedules' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const spy = vi.spyOn(client, 'invalidateQueries')
        const { result } = renderHook(() => useUpdateRecurringSchedule(), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) })
        await expect(result.current.mutateAsync({ id: 's-1', changes: { estimated_price: 85 } })).rejects.toThrow('Server unreachable')
        expect(spy).not.toHaveBeenCalled()
      })

      describe('alc-kvz round 3: the earlier-cancelled visits notes, before the save', () => {
        const OLD = 'Gate code 1234'
        const setup = () => serve({ schedule: BIWEEKLY, ahead: ON_BIWEEKLY, editCancelled: EDITED.map((v) => ({ ...v, notes: OLD })) })
        const noteWrites = () => jobUpdates().filter((u) => 'notes' in (u.values as object) && EDITED.some((v) => (idsOf(u) as string[] | undefined)?.includes(v.id)))
        const failWhen = (pred: (c: Call) => boolean) => {
          const base = fake.respond
          fake.respond = (c) => (pred(c) ? { data: null, error: new Error('Server unreachable') } : base(c))
        }
        it('(a) when moving their note fails, the schedule row is not saved, the earlier-cancelled visits are not written to again and nothing is brought back', async () => {
          setup()
          failWhen((c) => c.table === 'jobs' && c.action === 'update' && (c.values as { notes?: string }).notes === 'Side gate' && c.filters.some(([col, , v]) => col === 'cancel_reason' && v === 'schedule_edit'))
          await expect(edit({ notes: 'Side gate' })).rejects.toThrow('Server unreachable')
          expect(scheduleUpdates()).toHaveLength(0)
          expect(noteWrites()).toHaveLength(1) // the one failed attempt; no undo, nothing was written
          expect(jobUpdates().filter((u) => (u.values as { status?: string }).status === 'scheduled')).toHaveLength(0) // nothing brought back
        })
        it('(b) when the save fails after their note moved, it goes back to the old note, before they could come back', async () => {
          setup()
          failWhen((c) => c.table === 'recurring_schedules' && c.action === 'update')
          await expect(edit({ notes: 'Side gate' })).rejects.toThrow('Server unreachable')
          const writes = noteWrites().map((u) => (u.values as { notes: string }).notes)
          expect(writes).toEqual(['Side gate', OLD])
          expect(callsTo('jobs', 'insert')).toHaveLength(0)
        })
        it('(c) when everything succeeds, they have the new note and nothing is put back', async () => {
          setup()
          await edit({ notes: 'Side gate' })
          expect(noteWrites().map((u) => (u.values as { notes: string }).notes)).toEqual(['Side gate'])
          expect(scheduleUpdates()).toHaveLength(1)
        })
      })

      it('alc-kvz round 2: when the schedule cannot be saved, the visits an earlier edit cancelled keep the note they had', async () => {
        serve({ schedule: BIWEEKLY, ahead: ON_BIWEEKLY, editCancelled: EDITED.map((v) => ({ ...v, notes: 'Gate code 1234' })) })
        const base = fake.respond
        fake.respond = (c) => (c.table === 'recurring_schedules' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
        await expect(edit({ notes: 'Use the side gate' })).rejects.toThrow('Server unreachable')
        const onEditCancelled = jobUpdates().filter((u) => EDITED.some((v) => (idsOf(u) as string[] | undefined)?.includes(v.id)) && 'notes' in (u.values as object))
        const finalNote = onEditCancelled.length ? (onEditCancelled[onEditCancelled.length - 1].values as { notes: string }).notes : 'Gate code 1234'
        expect(finalNote).toBe('Gate code 1234')
      })

      it('when bringing them back fails, the save rejects with that error; the schedule is saved, and a plain save or the generator brings them back', async () => {
        serve({ schedule: BIWEEKLY, ahead: ON_BIWEEKLY, editCancelled: EDITED })
        const base = fake.respond
        fake.respond = (c) => (c.table === 'jobs' && c.action === 'update' ? { data: null, error: new Error('Server unreachable') } : base(c))
        await expect(edit({ frequency: 'weekly' })).rejects.toThrow('Server unreachable')
        expect(scheduleUpdates()).toHaveLength(1) // saved before the visits are brought back
      })
    })
  })

  describe('a paused schedule', () => {
    const PAUSED = { ...EDITABLE, is_active: false, paused_at: '2026-12-01T00:00:00Z' }
    const PAUSED_VISITS = AHEAD.slice(1)

    it("a new price goes onto the visits the pause cancelled (still to come), so resuming brings them back at the new price; no 'scheduled' visit is targeted", async () => {
      serve({ schedule: PAUSED, ahead: PAUSED_VISITS })
      await edit({ estimated_price: 85 })
      expect(jobUpdates()).toHaveLength(1)
      expect(jobUpdates()[0].values).toEqual({ estimated_price: 85 })
      expect(filtersOf(jobUpdates()[0])).toEqual(
        expect.arrayContaining([
          { col: 'recurring_schedule_id', op: 'eq', value: 's-1' },
          { col: 'status', op: 'eq', value: 'cancelled' },
          { col: 'cancel_reason', op: 'eq', value: 'paused' },
          { col: 'scheduled_date', op: 'gte', value: LOUISVILLE_TODAY },
        ]),
      )
      expect(scheduleUpdates()[0].values).toEqual({ estimated_price: 85 })
    })

    it('a visit on a date skipped while paused is not changed: only the other paused visits take the new price', async () => {
      serve({ schedule: PAUSED, ahead: PAUSED_VISITS, skips: ['2026-12-16'] })
      await edit({ estimated_price: 85, notes: 'New note' })
      expect(jobUpdates()).toHaveLength(1)
      expect(idsOf(jobUpdates()[0])).toEqual(PAUSED_VISITS.filter((v) => v.scheduled_date !== '2026-12-16').map((v) => v.id))
    })

    it('changing how often it repeats is refused until it is resumed, and nothing is written', async () => {
      serve({ schedule: PAUSED, ahead: PAUSED_VISITS })
      await expect(edit({ frequency: 'biweekly' })).rejects.toThrow(/resume/i)
      expect(jobUpdates()).toHaveLength(0)
      expect(scheduleUpdates()).toHaveLength(0)
    })
  })

  describe('a one-time schedule', () => {
    it('takes a price change, but its frequency and date are refused (change the job itself)', async () => {
      serve({ schedule: { ...EDITABLE, frequency: 'one_time', last_generated_date: '2026-12-09' } })
      await expect(edit({ frequency: 'weekly' })).rejects.toThrow(/one-time/i)
      await expect(edit({ start_date: '2026-12-10' })).rejects.toThrow(/one-time/i)
      expect(scheduleUpdates()).toHaveLength(0)
      await edit({ estimated_price: 85 })
      expect(jobUpdates()[0].values).toEqual({ estimated_price: 85 })
    })
  })

  it('changing nothing sends nothing', async () => {
    await edit({ estimated_price: 60, notes: 'Gate code 1234' })
    expect(jobUpdates()).toHaveLength(0)
    expect(scheduleUpdates()).toHaveLength(0)
  })

  it('rejects when the schedule cannot be read', async () => {
    fake.respond = (c) => (c.table === 'recurring_schedules' ? { data: null, error: new Error('Server unreachable') } : { data: [], error: null })
    await expect(edit({ estimated_price: 85 })).rejects.toThrow('Server unreachable')
    expect(jobUpdates()).toHaveLength(0)
  })
})

describe('useUpdateRecurringSchedule: fields not given (alc-d50)', () => {
  it('a field left out (undefined, as a disabled form input gives) is not a change to blank', async () => {
    fake.respond = (c) =>
      c.table === 'recurring_schedules' && c.action === 'select'
        ? { data: { ...SCHEDULE, is_active: true, paused_at: null, estimated_price: 60, frequency: 'weekly', notes: 'Gate code 1234' }, error: null }
        : { data: [], error: null }
    const { result } = renderHook(() => useUpdateRecurringSchedule(), { wrapper: wrap() })
    await result.current.mutateAsync({ id: 's-1', changes: { estimated_price: 85, frequency: undefined, start_date: undefined, notes: undefined } })

    expect(callsTo('recurring_schedules', 'update')[0].values).toEqual({ estimated_price: 85 })
  })
})

describe('useGenerateUpcomingJobs: one jobs lookup per load (alc-5gy)', () => {
  const active = (id: string) => ({ ...SCHEDULE, id, is_active: true, paused_at: null })
  const jobSelects = () => callsTo('jobs', 'select')

  async function load(count: number) {
    const schedules = Array.from({ length: count }, (_, i) => active(`s-${i + 1}`))
    fake.respond = (c) => (c.table === 'recurring_schedules' && c.action === 'select' ? { data: schedules, error: null } : { data: [], error: null })
    const { result } = renderHook(() => useGenerateUpcomingJobs(), { wrapper: wrap() })
    await result.current.mutateAsync()
  }

  it('acceptance 4: the same number of jobs lookups for 1 schedule and for 6', async () => {
    await load(1)
    const one = jobSelects().length
    fake.calls = []
    await load(6)
    expect(jobSelects().length).toBe(one)
    expect(one).toBe(1)
  })

  it('asks for the visits of every schedule in that one lookup', async () => {
    await load(3)
    const lookup = jobSelects()[0]
    const ids = filtersOf(lookup).find((f) => f.col === 'recurring_schedule_id' && f.op === 'in')
    expect(ids?.value).toEqual(['s-1', 's-2', 's-3'])
  })
})
