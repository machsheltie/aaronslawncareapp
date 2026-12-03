// alc-d50: the schedule form, for a new schedule (/schedules/new) and for editing one
// (/schedules/:id/edit). Saving an edit updates the schedule and its upcoming visits.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Routes, Route } from 'react-router-dom'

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

import ScheduleForm from './ScheduleForm'
import { renderWithProviders } from '@/test/render'

const NOW = '2026-12-03T02:30:00Z' // Wed 2 Dec, 21:30 in Louisville
const SCHEDULE = {
  id: 's-1', customer_id: 'c-1', service_type: 'mowing', frequency: 'weekly', start_date: '2026-11-04', end_date: null,
  preferred_time: '08:00:00', estimated_price: 60, notes: 'Gate code 1234', customer_instructions: 'Dog in yard',
  last_generated_date: '2026-12-30', is_active: true, paused_at: null, pause_reason: null, created_at: '2026-11-01T00:00:00Z',
  customers: { name: 'Ann Lee', property_address: '1 Main St' },
}
const AHEAD = [{ id: 'j-1', scheduled_date: '2026-12-09' }, { id: 'j-2', scheduled_date: '2026-12-16' }]

const callsTo = (table: string, action: string) => fake.calls.filter((c) => c.table === table && c.action === action)

function serve(schedule: Record<string, unknown> = SCHEDULE, failOn?: (c: Call) => boolean) {
  fake.respond = (c) => {
    if (failOn?.(c)) return { data: null, error: new Error('Server unreachable') }
    if (c.table === 'recurring_schedules' && c.action === 'select') return { data: schedule, error: null }
    if (c.table === 'jobs' && c.action === 'select') {
      // no visit an earlier edit cancelled; the scheduled ones still to come
      const editCancelled = c.filters.some(([col, , v]) => col === 'cancel_reason' && v === 'schedule_edit')
      return { data: editCancelled ? [] : AHEAD, error: null }
    }
    if (c.table === 'customers') return { data: [{ id: 'c-1', name: 'Ann Lee', property_address: '1 Main St' }], error: null }
    return { data: [], error: null }
  }
}

function ui() {
  return (
    <Routes>
      <Route path="/schedules/new" element={<ScheduleForm />} />
      <Route path="/schedules/:id/edit" element={<ScheduleForm />} />
      <Route path="/schedules" element={<p>SCHEDULES PAGE</p>} />
    </Routes>
  )
}
const editPage = () => renderWithProviders(ui(), { route: '/schedules/s-1/edit' })

beforeEach(() => {
  fake.calls = []
  serve()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(NOW))
})
afterEach(() => vi.useRealTimers())

describe('ScheduleForm: editing (/schedules/:id/edit)', () => {
  it('acceptance 1: shows the form filled in from the schedule', async () => {
    editPage()

    expect(await screen.findByRole('heading', { name: 'Edit Recurring Schedule' })).toBeInTheDocument()
    expect(screen.getByText(/Ann Lee/)).toBeInTheDocument()
    expect(screen.getByLabelText('Service')).toHaveValue('mowing')
    expect(screen.getByLabelText('Frequency')).toHaveValue('weekly')
    expect(screen.getByLabelText('Start Date')).toHaveValue('2026-11-04')
    expect(screen.getByLabelText(/End Date/)).toHaveValue('')
    expect(screen.getByLabelText(/Preferred Time/)).toHaveValue('08:00')
    expect(screen.getByLabelText(/Price per Visit/)).toHaveValue(60)
    expect(screen.getByLabelText(/^Notes/)).toHaveValue('Gate code 1234')
    expect(screen.getByLabelText(/Customer Instructions/)).toHaveValue('Dog in yard')
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument()
  })

  it('saving a new price updates the schedule and its upcoming scheduled visits, then returns to the list', async () => {
    const user = userEvent.setup()
    editPage()
    const price = await screen.findByLabelText(/Price per Visit/)
    await user.clear(price)
    await user.type(price, '85')
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await screen.findByText('SCHEDULES PAGE')
    expect(callsTo('recurring_schedules', 'update')[0].values).toEqual({ estimated_price: 85 })
    const visits = callsTo('jobs', 'update')
    expect(visits).toHaveLength(1)
    expect(visits[0].values).toEqual({ estimated_price: 85 })
    expect(visits[0].filters).toEqual(
      expect.arrayContaining([
        ['recurring_schedule_id', 'eq', 's-1'],
        ['status', 'eq', 'scheduled'],
        ['scheduled_date', 'gte', '2026-12-02'],
      ]),
    )
  })

  it('saving without changing anything sends no update', async () => {
    const user = userEvent.setup()
    editPage()
    await user.click(await screen.findByRole('button', { name: 'Save Changes' }))
    await screen.findByText('SCHEDULES PAGE')
    expect(fake.calls.filter((c) => c.action !== 'select')).toEqual([])
  })

  it('a blank price clears it (null), not 0 or NaN', async () => {
    const user = userEvent.setup()
    editPage()
    await user.clear(await screen.findByLabelText(/Price per Visit/))
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))
    await screen.findByText('SCHEDULES PAGE')
    expect(callsTo('recurring_schedules', 'update')[0].values).toEqual({ estimated_price: null })
  })

  it('changing the frequency says what will happen to the upcoming visits, and saves it', async () => {
    const user = userEvent.setup()
    editPage()
    await user.selectOptions(await screen.findByLabelText('Frequency'), 'biweekly')
    expect(screen.getByText(/that do not fit the new pattern will be cancelled/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await screen.findByText('SCHEDULES PAGE')
    expect(callsTo('recurring_schedules', 'update')[0].values).toMatchObject({ frequency: 'biweekly', last_generated_date: null })
    expect(callsTo('jobs', 'update').some((c) => (c.values as { status?: string }).status === 'cancelled')).toBe(true)
  })

  it('when saving fails, it shows an alert and stays on the form', async () => {
    serve(SCHEDULE, (c) => c.table === 'jobs' && c.action === 'update')
    const user = userEvent.setup()
    editPage()
    const price = await screen.findByLabelText(/Price per Visit/)
    await user.clear(price)
    await user.type(price, '85')
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Server unreachable/)
    expect(screen.getByRole('heading', { name: 'Edit Recurring Schedule' })).toBeInTheDocument()
    expect(screen.queryByText('SCHEDULES PAGE')).not.toBeInTheDocument()
  })

  it("when the schedule is saved but its visits could not be refreshed, the alert says the changes were saved, not that saving failed", async () => {
    const saved = () => fake.calls.some((c) => c.table === 'recurring_schedules' && c.action === 'update')
    serve(SCHEDULE, (c) => c.table === 'jobs' && c.action === 'select' && saved())
    const user = userEvent.setup()
    editPage()
    const price = await screen.findByLabelText(/Price per Visit/)
    await user.clear(price)
    await user.type(price, '85')
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/changes were saved/i)
    expect(alert).not.toHaveTextContent(/Couldn't save/i)
    expect(alert).toHaveTextContent(/Server unreachable/)
  })

  it('a paused schedule: how often it repeats and its dates cannot be edited, and the page says why', async () => {
    serve({ ...SCHEDULE, is_active: false, paused_at: '2026-12-01T00:00:00Z' })
    editPage()
    expect(await screen.findByText(/paused/i)).toBeInTheDocument()
    expect(screen.getByLabelText('Frequency')).toBeDisabled()
    expect(screen.getByLabelText('Start Date')).toBeDisabled()
    expect(screen.getByLabelText(/End Date/)).toBeDisabled()
    expect(screen.getByLabelText(/Price per Visit/)).toBeEnabled()
  })

  it('a paused schedule still saves a new price, and sends no frequency or date', async () => {
    serve({ ...SCHEDULE, is_active: false, paused_at: '2026-12-01T00:00:00Z' })
    const user = userEvent.setup()
    editPage()
    const price = await screen.findByLabelText(/Price per Visit/)
    await user.clear(price)
    await user.type(price, '85')
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))
    await screen.findByText('SCHEDULES PAGE')
    expect(callsTo('recurring_schedules', 'update')[0].values).toEqual({ estimated_price: 85 })
  })

  it('a one-time schedule: its date and frequency are shown but cannot be edited', async () => {
    serve({ ...SCHEDULE, frequency: 'one_time' })
    editPage()
    await screen.findByRole('heading', { name: 'Edit Recurring Schedule' })
    expect(screen.getByLabelText('Frequency')).toBeDisabled()
    expect(screen.getByLabelText('Start Date')).toBeDisabled()
    expect(screen.queryByLabelText(/End Date/)).not.toBeInTheDocument()
  })

  it('shows an alert when the schedule cannot be loaded', async () => {
    fake.respond = (c) => (c.table === 'recurring_schedules' ? { data: null, error: new Error('Server unreachable') } : { data: [], error: null })
    editPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(/Server unreachable/)
  })
})

describe('ScheduleForm: new schedule (/schedules/new)', () => {
  it('still creates a schedule', async () => {
    const user = userEvent.setup()
    renderWithProviders(ui(), { route: '/schedules/new' })

    expect(await screen.findByRole('heading', { name: 'New Recurring Schedule' })).toBeInTheDocument()
    await screen.findByRole('option', { name: /Ann Lee/ })
    await user.selectOptions(screen.getByLabelText('Customer'), 'c-1')
    await user.selectOptions(screen.getByLabelText('Service'), 'mowing')
    await user.selectOptions(screen.getByLabelText('Frequency'), 'weekly')
    await user.type(screen.getByLabelText('Start Date'), '2026-12-09')
    await user.click(screen.getByRole('button', { name: 'Create Schedule' }))

    await waitFor(() => expect(callsTo('recurring_schedules', 'insert')).toHaveLength(1))
    expect(callsTo('recurring_schedules', 'insert')[0].values).toMatchObject({
      customer_id: 'c-1', service_type: 'mowing', frequency: 'weekly', start_date: '2026-12-09',
    })
  })
})
