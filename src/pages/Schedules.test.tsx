// alc-nrs: the Schedules page. Cancelling the pause prompt aborts, and a failed cancel of a
// schedule's visits is shown in an alert instead of the schedule being paused or deleted.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type Call = { table: string; action: string; values?: unknown; filters: [string, string, unknown][] }
const fake = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (_c: Call): { data: unknown; error: unknown } => ({ data: [], error: null }),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  class Builder implements PromiseLike<unknown> {
    private call: Call
    constructor(table: string) {
      this.call = { table, action: 'select', filters: [] }
    }
    private filter(col: string, op: string, value: unknown) { this.call.filters.push([col, op, value]); return this }
    select() { return this }
    insert(values: unknown) { this.call.action = 'insert'; this.call.values = values; return this }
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
  return { ...(await importOriginal<typeof import('@/lib/api')>()), api: { from: (table: string) => new Builder(table) } }
})

import Schedules from './Schedules'
import { renderWithProviders } from '@/test/render'

const SCHEDULE = {
  id: 's-1', customer_id: 'c-1', service_type: 'mowing', frequency: 'weekly', start_date: '2026-11-04', end_date: null,
  preferred_time: null, estimated_price: null, notes: null, customer_instructions: null, last_generated_date: null,
  is_active: true, paused_at: null, pause_reason: null, created_at: '2026-11-01T00:00:00Z',
  customers: { name: 'Ann Lee', property_address: '1 Main St' },
}

const callsTo = (table: string, action: string) => fake.calls.filter((c) => c.table === table && c.action === action)

// The list holds one schedule; every other request succeeds unless `fail` says the request fails.
function serve(fail?: (c: Call) => boolean, schedule: Record<string, unknown> = SCHEDULE) {
  fake.respond = (c) => {
    if (fail?.(c)) return { data: null, error: new Error('Server unreachable') }
    if (c.table === 'recurring_schedules' && c.action === 'select') return { data: [schedule], error: null }
    return { data: [], error: null }
  }
}
const cancelFails = (c: Call) => c.table === 'jobs' && c.action === 'update'

beforeEach(() => {
  fake.calls = []
  serve()
})

describe('Schedules: Pause', () => {
  it('does nothing when the reason prompt is cancelled', async () => {
    vi.spyOn(window, 'prompt').mockReturnValue(null)
    const user = userEvent.setup()
    renderWithProviders(<Schedules />)

    await user.click(await screen.findByRole('button', { name: 'Pause' }))

    expect(window.prompt).toHaveBeenCalled()
    expect(fake.calls.filter((c) => c.action === 'update')).toEqual([])
  })

  it('says resuming brings the cancelled visits back (alc-a66), not that it only schedules new ones', async () => {
    vi.spyOn(window, 'prompt').mockReturnValue(null)
    const user = userEvent.setup()
    renderWithProviders(<Schedules />)

    await user.click(await screen.findByRole('button', { name: 'Pause' }))

    const text = String(vi.mocked(window.prompt).mock.calls[0][0])
    expect(text).toMatch(/upcoming scheduled visits will be cancelled/i)
    expect(text).toMatch(/Resuming brings back the ones still to come/i)
    expect(text).not.toMatch(/new visits after those/i)
  })

  it('pauses with no reason when the prompt is confirmed empty', async () => {
    vi.spyOn(window, 'prompt').mockReturnValue('')
    const user = userEvent.setup()
    renderWithProviders(<Schedules />)

    await user.click(await screen.findByRole('button', { name: 'Pause' }))

    await waitFor(() => expect(callsTo('recurring_schedules', 'update')).toHaveLength(1))
    expect(callsTo('recurring_schedules', 'update')[0].values).toMatchObject({ is_active: false, pause_reason: null })
    expect(callsTo('jobs', 'update')[0].values).toEqual({ status: 'cancelled', cancel_reason: 'paused' })
  })

  it('pauses with the typed reason', async () => {
    vi.spyOn(window, 'prompt').mockReturnValue('Vacation')
    const user = userEvent.setup()
    renderWithProviders(<Schedules />)

    await user.click(await screen.findByRole('button', { name: 'Pause' }))

    await waitFor(() => expect(callsTo('recurring_schedules', 'update')).toHaveLength(1))
    expect(callsTo('recurring_schedules', 'update')[0].values).toMatchObject({ is_active: false, pause_reason: 'Vacation' })
  })

  it('shows an alert, and does not pause, when the visits cannot be cancelled', async () => {
    serve(cancelFails)
    vi.spyOn(window, 'prompt').mockReturnValue('Vacation')
    const user = userEvent.setup()
    renderWithProviders(<Schedules />)

    await user.click(await screen.findByRole('button', { name: 'Pause' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't pause the schedule: Server unreachable/)
    expect(callsTo('recurring_schedules', 'update')).toHaveLength(0)
  })
})

describe('Schedules: Resume', () => {
  it('shows an alert when the schedule cannot be resumed', async () => {
    serve((c) => c.table === 'recurring_schedules' && c.action === 'update', { ...SCHEDULE, is_active: false, paused_at: '2026-12-01T00:00:00Z' })
    const user = userEvent.setup()
    renderWithProviders(<Schedules />)

    await user.click(await screen.findByRole('button', { name: 'Resume' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't resume the schedule: Server unreachable/)
  })
})

describe('Schedules: Delete', () => {
  it('shows the error in an alert, and does not delete, when the visits cannot be cancelled', async () => {
    serve(cancelFails)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderWithProviders(<Schedules />)

    await user.click(await screen.findByRole('button', { name: 'Delete' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't delete the schedule: Server unreachable/)
    expect(callsTo('recurring_schedules', 'delete')).toHaveLength(0)
  })

  it('deletes the schedule once its visits are cancelled', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    renderWithProviders(<Schedules />)

    await user.click(await screen.findByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(callsTo('recurring_schedules', 'delete')).toHaveLength(1))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('Schedules: Edit (alc-d50)', () => {
  it('acceptance 1: every schedule row has an Edit link to /schedules/:id/edit, paused or not', async () => {
    serve(undefined, { ...SCHEDULE, is_active: false, paused_at: '2026-12-01T00:00:00Z' })
    renderWithProviders(<Schedules />)
    const edit = await screen.findByRole('link', { name: /^Edit/ })
    expect(edit).toHaveAttribute('href', '/schedules/s-1/edit')
  })

  it('alc-8v3 acceptance 4: each Edit link is named for its own schedule, so a screen reader can tell them apart', async () => {
    const other = {
      ...SCHEDULE, id: 's-2', service_type: 'leaf_removal', frequency: 'monthly',
      customers: { name: 'Bob Ray', property_address: '9 Oak Ave' },
    }
    fake.respond = (c) =>
      c.table === 'recurring_schedules' && c.action === 'select'
        ? { data: [SCHEDULE, other, { ...SCHEDULE, id: 's-3', service_type: 'aeration' }], error: null }
        : { data: [], error: null }
    renderWithProviders(<Schedules />)

    const annMowing = await screen.findByRole('link', { name: 'Edit schedule: Ann Lee, Mowing, Weekly' })
    expect(annMowing).toHaveAttribute('href', '/schedules/s-1/edit')
    expect(screen.getByRole('link', { name: 'Edit schedule: Bob Ray, Leaf Removal, Monthly' })).toHaveAttribute('href', '/schedules/s-2/edit')
    expect(screen.getByRole('link', { name: 'Edit schedule: Ann Lee, Aeration, Weekly' })).toHaveAttribute('href', '/schedules/s-3/edit')
    expect(screen.getAllByRole('link', { name: /^Edit/ })).toHaveLength(3)
  })

  it('alc-5gy acceptance 3: two schedules with the same customer, service and frequency get distinct Edit link names', async () => {
    const second = { ...SCHEDULE, id: 's-2', start_date: '2026-12-09' }
    fake.respond = (c) =>
      c.table === 'recurring_schedules' && c.action === 'select' ? { data: [SCHEDULE, second], error: null } : { data: [], error: null }
    renderWithProviders(<Schedules />)

    const first = await screen.findByRole('link', { name: 'Edit schedule: Ann Lee, Mowing, Weekly, starting 11/4/2026' })
    expect(first).toHaveAttribute('href', '/schedules/s-1/edit')
    expect(screen.getByRole('link', { name: 'Edit schedule: Ann Lee, Mowing, Weekly, starting 12/9/2026' })).toHaveAttribute('href', '/schedules/s-2/edit')
  })

  it('alc-5gy acceptance 3: even two identical schedules (same start date too) have distinct names', async () => {
    fake.respond = (c) =>
      c.table === 'recurring_schedules' && c.action === 'select'
        ? { data: [SCHEDULE, { ...SCHEDULE, id: 's-2' }], error: null }
        : { data: [], error: null }
    renderWithProviders(<Schedules />)

    await screen.findAllByRole('link', { name: /^Edit/ })
    const names = screen.getAllByRole('link', { name: /^Edit/ }).map((l) => l.getAttribute('aria-label'))
    expect(new Set(names).size).toBe(2)
  })

  it('links to the new-schedule form', async () => {
    renderWithProviders(<Schedules />)
    expect(await screen.findByRole('link', { name: '+ New Schedule' })).toHaveAttribute('href', '/schedules/new')
  })
})
