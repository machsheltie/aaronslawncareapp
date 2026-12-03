// alc-d50: editing a recurring schedule, end to end. The app's own edit code talks to the real
// /api/query server (its update rules included) on a real database with every migration (PGlite),
// so the unique (schedule, date) index, the invoices table and the generator are the real ones.
//
// The story: a weekly Wednesday mowing schedule at $60, generated on Wed 2 Dec (visits Dec 2, 9,
// 16, 23, 30; last_generated_date Dec 30). Aaron edits it on Wed 2 Dec.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { api } from '@/lib/api'
import { CANCELLED_BY_HAND } from '@/hooks/useJobs'
import { updateRecurringSchedule, resumeSchedule, pauseSchedule, skipScheduleDate, generatorStore } from './useRecurringSchedules'
import { generateJobsForSchedule } from '@/lib/generateJobs'
import { todayInLouisville } from '@/lib/dates'

// The server's own modules, loaded by path at run time (see pauseResume.server.test.ts).
const SERVER = '../../server/'
const fromServer = (path: string) => import(/* @vite-ignore */ SERVER + path)
const NODE_HTTP = 'node:http'
type HttpServer = {
  listen(port: number, host: string, cb: () => void): void
  address(): { port: number }
  closeAllConnections(): void
  close(cb: () => void): void
}
type TestDb = {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>
  close(): Promise<void>
}
type JobRow = {
  id: string
  scheduled_date: string
  status: string
  cancel_reason: string | null
  estimated_price: string | null
  scheduled_time_start: string | null
  notes: string | null
}

const ORIGIN = 'https://app.example'
const config = { databaseUrl: 'x', appOrigin: ORIGIN, port: 0, cookieSecure: true, trustedProxyHops: 1, storage: null, photoLinkSecret: null, stripe: null }

// 10:00 in Louisville on each day (15:00 UTC in December).
const at = (date: string) => vi.setSystemTime(new Date(`${date}T15:00:00Z`))

let db: TestDb
let server: HttpServer
let scheduleId: string
let customerId: string

async function startServer(): Promise<void> {
  const [{ createApp }, { hashPassword }, { getSessionUser }, { registerAuthRoutes }, { registerQueryRoutes }, { QUERYABLE_TABLES, loadSchema }] =
    await Promise.all([
      fromServer('src/app.ts'),
      fromServer('src/auth/passwords.ts'),
      fromServer('src/auth/sessions.ts'),
      fromServer('src/auth/routes.ts'),
      fromServer('src/query/routes.ts'),
      fromServer('src/query/schema.ts'),
    ])
  const http = await import(/* @vite-ignore */ NODE_HTTP)
  const email = 'aaron@example.com'
  const password = 'correct horse battery'
  await db.query('insert into app_users (email, password_hash) values ($1, $2)', [email, await hashPassword(password)])
  const schema = await loadSchema(db, QUERYABLE_TABLES)
  const app = createApp({
    db,
    config,
    resolveUser: (token: string) => getSessionUser(db, token, new Date()),
    routes: (r: unknown) => {
      registerAuthRoutes(r, { db, config })
      registerQueryRoutes(r, { db, schema })
    },
  })
  server = http.createServer(app) as HttpServer
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
  const base = `http://127.0.0.1:${server.address().port}`
  const realFetch = globalThis.fetch
  const login = await realFetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  })
  expect(login.status).toBe(200)
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
  vi.stubGlobal('fetch', (path: string, init: RequestInit = {}) =>
    realFetch(base + path, { ...init, headers: { ...(init.headers as Record<string, string>), origin: ORIGIN, cookie } }),
  )
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2026-12-02')
  const { createTestDb } = await fromServer('test/helpers.ts')
  db = (await createTestDb({ business: true })) as TestDb
  await startServer()
  customerId = (await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`,
  )).rows[0].id
  const { rows } = await db.query<Parameters<typeof generateJobsForSchedule>[1]>(
    `insert into recurring_schedules (customer_id, service_type, frequency, start_date, estimated_price, preferred_time, notes)
     values ($1, 'mowing', 'weekly', '2026-11-04', 60, '08:00', 'Gate code 1234') returning *`,
    [customerId],
  )
  scheduleId = (rows[0] as { id: string }).id
  // The first generation, as My Day runs it on Wed 2 Dec.
  await generateJobsForSchedule(generatorStore, rows[0], todayInLouisville())
  expect(await marker()).toBe('2026-12-30')
}, 60_000)

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  server.closeAllConnections()
  await new Promise<void>((res) => server.close(() => res()))
  await db.close()
})

async function jobs(): Promise<Record<string, JobRow>> {
  const { rows } = await db.query<JobRow>(
    `select id, scheduled_date, status, cancel_reason, estimated_price::text, scheduled_time_start::text, notes
       from jobs where recurring_schedule_id = $1 order by scheduled_date`,
    [scheduleId],
  )
  return Object.fromEntries(rows.map((r) => [r.scheduled_date, r]))
}
const marker = async () =>
  (await db.query<{ d: string | null }>('select last_generated_date::text as d from recurring_schedules where id = $1', [scheduleId])).rows[0].d
const setStatus = (date: string, status: string) =>
  db.query('update jobs set status = $1 where recurring_schedule_id = $2 and scheduled_date = $3', [status, scheduleId, date])
const live = (j: Record<string, JobRow>) =>
  Object.values(j).filter((r) => r.status === 'scheduled').map((r) => r.scheduled_date)

describe('editing a schedule (alc-d50)', () => {
  it('acceptance 2: a new price reaches every visit still scheduled from today, and no other visit', async () => {
    at('2026-12-03') // Dec 2 is now in the past
    await setStatus('2026-12-09', 'in_progress')
    await setStatus('2026-12-16', 'completed')
    const manual = (await jobs())['2026-12-23'].id
    await api.from('jobs').update(CANCELLED_BY_HAND).eq('id', manual).select('*').single() // cancelled by hand

    await updateRecurringSchedule(scheduleId, { estimated_price: 85 })

    const j = await jobs()
    expect(j['2026-12-30']).toMatchObject({ status: 'scheduled', estimated_price: '85.00' }) // the one visit left to change
    expect(j['2026-12-02'].estimated_price).toBe('60.00') // before today
    expect(j['2026-12-09']).toMatchObject({ status: 'in_progress', estimated_price: '60.00' })
    expect(j['2026-12-16']).toMatchObject({ status: 'completed', estimated_price: '60.00' })
    expect(j['2026-12-23']).toMatchObject({ status: 'cancelled', cancel_reason: 'manual', estimated_price: '60.00' }) // never revived or repriced
    const s = (await db.query<{ estimated_price: string }>('select estimated_price::text from recurring_schedules where id = $1', [scheduleId])).rows[0]
    expect(s.estimated_price).toBe('85.00')
    expect(await marker()).toBe('2026-12-30') // no regeneration
  }, 60_000)

  it('a new time and note reach the scheduled visits, and a visit with an invoice is left alone', async () => {
    const invoiced = (await jobs())['2026-12-09'].id
    await db.query(
      `insert into invoices (customer_id, job_id, invoice_number, due_date, subtotal, total) values ($1, $2, 'INV-1', '2026-12-31', 60, 60)`,
      [customerId, invoiced],
    )

    await updateRecurringSchedule(scheduleId, { preferred_time: '09:30', notes: 'Use the side gate', estimated_price: 90 })

    const j = await jobs()
    for (const d of ['2026-12-02', '2026-12-16', '2026-12-23', '2026-12-30']) {
      expect(j[d], d).toMatchObject({ status: 'scheduled', scheduled_time_start: '09:30:00', notes: 'Use the side gate', estimated_price: '90.00' })
    }
    expect(j['2026-12-09']).toMatchObject({ status: 'scheduled', scheduled_time_start: '08:00:00', notes: 'Gate code 1234', estimated_price: '60.00' })
  }, 60_000)

  it('acceptance 3: weekly to biweekly leaves the visits on the new pattern, cancels the others, and generates 14 days apart with no duplicates', async () => {
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })

    const j = await jobs()
    expect(live(j)).toEqual(['2026-12-02', '2026-12-16', '2026-12-30'])
    expect(j['2026-12-09']).toMatchObject({ status: 'cancelled' })
    expect(j['2026-12-23']).toMatchObject({ status: 'cancelled' })
    const { rows } = await db.query<{ n: number; d: number }>(
      'select count(*)::int as n, count(distinct scheduled_date)::int as d from jobs where recurring_schedule_id = $1',
      [scheduleId],
    )
    expect(rows[0].n).toBe(rows[0].d)
    expect(await marker()).toBe('2026-12-30')

    // Later days generate on, 14 days apart from the same start.
    at('2026-12-16')
    const s = (await api.from('recurring_schedules').select('*').eq('id', scheduleId).single()).data as Parameters<typeof generateJobsForSchedule>[1]
    await generateJobsForSchedule(generatorStore, s, todayInLouisville())
    expect(live(await jobs())).toEqual(['2026-12-02', '2026-12-16', '2026-12-30', '2027-01-13'])
  }, 60_000)

  it('a visit cancelled by hand on a date the new pattern needs stays cancelled and gets no duplicate; a skip date stays skipped', async () => {
    const manual = (await jobs())['2026-12-16'].id
    await api.from('jobs').update(CANCELLED_BY_HAND).eq('id', manual).select('*').single()
    await skipScheduleDate({ scheduleId, skipDate: '2026-12-30', reason: 'Family visiting' })

    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })

    const j = await jobs()
    expect(j['2026-12-16']).toMatchObject({ status: 'cancelled', cancel_reason: 'manual' })
    expect(j['2026-12-30'].status).toBe('cancelled') // the skip
    expect(live(j)).toEqual(['2026-12-02'])
    expect(Object.keys(j)).toEqual(['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30'])
  }, 60_000)

  it('a visit that is already done or under way is never cancelled by a frequency change', async () => {
    await setStatus('2026-12-02', 'in_progress')
    await setStatus('2026-12-09', 'completed')
    await updateRecurringSchedule(scheduleId, { frequency: 'monthly' })
    const j = await jobs()
    expect(j['2026-12-02'].status).toBe('in_progress')
    expect(j['2026-12-09'].status).toBe('completed')
  }, 60_000)

  it('an earlier end date cancels the visits after it, and generation stops there', async () => {
    await updateRecurringSchedule(scheduleId, { end_date: '2026-12-16' })
    expect(live(await jobs())).toEqual(['2026-12-02', '2026-12-09', '2026-12-16'])
    at('2026-12-16')
    const s = (await api.from('recurring_schedules').select('*').eq('id', scheduleId).single()).data as Parameters<typeof generateJobsForSchedule>[1]
    await generateJobsForSchedule(generatorStore, s, todayInLouisville())
    expect(live(await jobs())).toEqual(['2026-12-02', '2026-12-09', '2026-12-16'])
  }, 60_000)

  it('a paused schedule: the new price is on the visits when it is resumed; its frequency cannot be changed until then', async () => {
    at('2026-12-04')
    await pauseSchedule(scheduleId, 'Vacation')
    await updateRecurringSchedule(scheduleId, { estimated_price: 85 })
    await expect(updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })).rejects.toThrow(/resume/i)

    at('2026-12-14')
    await resumeSchedule(scheduleId)
    const j = await jobs()
    for (const d of ['2026-12-16', '2026-12-23', '2026-12-30']) expect(j[d], d).toMatchObject({ status: 'scheduled', estimated_price: '85.00' })
    expect(j['2027-01-06']).toMatchObject({ status: 'scheduled', estimated_price: '85.00' }) // generated after the edit
  }, 60_000)

  it('saving the same values again changes nothing more', async () => {
    await updateRecurringSchedule(scheduleId, { estimated_price: 85, frequency: 'biweekly' })
    const once = await jobs()
    await updateRecurringSchedule(scheduleId, { estimated_price: 85, frequency: 'biweekly' })
    expect(await jobs()).toEqual(once)
  }, 60_000)
  // Round 2 (blind review 1): a visit an edit cancelled must come back when a later edit needs its date.
  const WEDNESDAYS = ['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30']

  it('weekly, then biweekly, then weekly again: every weekly date has a visit again, none twice', async () => {
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    const mid = await jobs()
    expect(mid['2026-12-09']).toMatchObject({ status: 'cancelled', cancel_reason: 'schedule_edit' })

    await updateRecurringSchedule(scheduleId, { frequency: 'weekly' })

    const j = await jobs()
    expect(live(j)).toEqual(WEDNESDAYS)
    expect(Object.keys(j)).toEqual(WEDNESDAYS) // one row per date: the cancelled rows were brought back, not duplicated
    expect(j['2026-12-09'].cancel_reason).toBeNull()
  }, 60_000)

  it('start date moved Wednesday to Thursday and back (a typo corrected): the Wednesday visits all come back', async () => {
    await updateRecurringSchedule(scheduleId, { start_date: '2026-12-10' })
    expect(live(await jobs()).sort()).toEqual(['2026-12-10', '2026-12-17', '2026-12-24'])

    await updateRecurringSchedule(scheduleId, { start_date: '2026-11-04' })

    const j = await jobs()
    expect(live(j).sort()).toEqual(['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30'])
    // the Thursday visits the first edit generated are the ones now cancelled
    for (const d of ['2026-12-10', '2026-12-17', '2026-12-24']) expect(j[d], d).toMatchObject({ status: 'cancelled', cancel_reason: 'schedule_edit' })
  }, 60_000)

  it('an earlier end date and then a later one: the cut dates come back', async () => {
    await updateRecurringSchedule(scheduleId, { end_date: '2026-12-16' })
    expect(live(await jobs())).toEqual(['2026-12-02', '2026-12-09', '2026-12-16'])

    await updateRecurringSchedule(scheduleId, { end_date: '2027-06-01' })

    expect(live(await jobs())).toEqual(WEDNESDAYS)
  }, 60_000)

  it('the end date taken away altogether also brings the cut dates back', async () => {
    await updateRecurringSchedule(scheduleId, { end_date: '2026-12-16' })
    await updateRecurringSchedule(scheduleId, { end_date: null })
    expect(live(await jobs())).toEqual(WEDNESDAYS)
  }, 60_000)

  it('the round trip leaves a visit cancelled by hand cancelled, and a skip date skipped', async () => {
    const manual = (await jobs())['2026-12-16'].id
    await api.from('jobs').update(CANCELLED_BY_HAND).eq('id', manual).select('*').single()
    await skipScheduleDate({ scheduleId, skipDate: '2026-12-30', reason: 'Family visiting' })

    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    await updateRecurringSchedule(scheduleId, { frequency: 'weekly' })

    const j = await jobs()
    expect(j['2026-12-16']).toMatchObject({ status: 'cancelled', cancel_reason: 'manual' })
    expect(j['2026-12-30'].status).toBe('cancelled')
    expect(j['2026-12-30'].cancel_reason).toBeNull() // the skip, not an edit
    expect(live(j)).toEqual(['2026-12-02', '2026-12-09', '2026-12-23'])
    expect(Object.keys(j)).toEqual(WEDNESDAYS)
  }, 60_000)

  it('a visit that came back carries the schedule new price, time and notes', async () => {
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' }) // Dec 9 and 23 cancelled
    await updateRecurringSchedule(scheduleId, { frequency: 'weekly', estimated_price: 95, preferred_time: '10:15', notes: 'Use the side gate' })

    const j = await jobs()
    for (const d of WEDNESDAYS) {
      expect(j[d], d).toMatchObject({ status: 'scheduled', estimated_price: '95.00', scheduled_time_start: '10:15:00', notes: 'Use the side gate' })
    }
  }, 60_000)

  it('a visit that has an invoice is not brought back or cancelled by an edit', async () => {
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    const cancelled = (await jobs())['2026-12-09'].id
    await db.query(
      `insert into invoices (customer_id, job_id, invoice_number, due_date, subtotal, total) values ($1, $2, 'INV-9', '2026-12-31', 60, 60)`,
      [customerId, cancelled],
    )
    await updateRecurringSchedule(scheduleId, { frequency: 'weekly' })
    expect((await jobs())['2026-12-09']).toMatchObject({ status: 'cancelled', cancel_reason: 'schedule_edit' })
  }, 60_000)

  it('a paused schedule: a visit on a date skipped while paused keeps its old price and notes; the others take the new ones', async () => {
    at('2026-12-04')
    await pauseSchedule(scheduleId, 'Vacation')
    await skipScheduleDate({ scheduleId, skipDate: '2026-12-23', reason: 'Family' })

    await updateRecurringSchedule(scheduleId, { estimated_price: 85, notes: 'New note' })

    const j = await jobs()
    expect(j['2026-12-23']).toMatchObject({ estimated_price: '60.00', notes: 'Gate code 1234' })
    for (const d of ['2026-12-09', '2026-12-16', '2026-12-30']) expect(j[d], d).toMatchObject({ estimated_price: '85.00', notes: 'New note' })
  }, 60_000)

  it('on an active schedule, visits cancelled by hand or by a pause are not repriced or revived by an edit', async () => {
    const manual = (await jobs())['2026-12-16'].id
    await api.from('jobs').update(CANCELLED_BY_HAND).eq('id', manual).select('*').single()
    await db.query(`update jobs set status = 'cancelled', cancel_reason = 'paused' where recurring_schedule_id = $1 and scheduled_date = '2026-12-23'`, [scheduleId])

    await updateRecurringSchedule(scheduleId, { estimated_price: 85, preferred_time: '10:00' })
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    await updateRecurringSchedule(scheduleId, { frequency: 'weekly' })

    const j = await jobs()
    expect(j['2026-12-16']).toMatchObject({ status: 'cancelled', cancel_reason: 'manual', estimated_price: '60.00', scheduled_time_start: '08:00:00' })
    expect(j['2026-12-23']).toMatchObject({ status: 'cancelled', cancel_reason: 'paused', estimated_price: '60.00', scheduled_time_start: '08:00:00' })
  }, 60_000)
})

// alc-8v3: an edit that fails part-way must not leave dates without a visit, and a visit that
// comes back keeps the notes written on it.
describe('a schedule edit that fails part-way, and revived visits (alc-8v3)', () => {
  const WEDNESDAYS = ['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30']

  // From now on saving the schedule row itself fails (the visits before it have already changed).
  function failScheduleSaves() {
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : {}
      if (body.table === 'recurring_schedules' && body.action === 'update') {
        return new Response(JSON.stringify({ error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      }
      return inner(path, init)
    })
    return () => vi.stubGlobal('fetch', inner)
  }
  const setNote = (date: string, note: string | null) =>
    db.query('update jobs set notes = $1 where recurring_schedule_id = $2 and scheduled_date = $3', [note, scheduleId, date])
  const scheduleRow = async () =>
    (await api.from('recurring_schedules').select('*').eq('id', scheduleId).single()).data as Parameters<typeof generateJobsForSchedule>[1]

  it('acceptance 1: a frequency edit whose schedule save fails puts back the visits it cancelled; a plain price edit then leaves one live visit on every date', async () => {
    const restore = failScheduleSaves()
    await expect(updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })).rejects.toThrow()
    restore()
    const half = await jobs()
    expect(half['2026-12-09']).toMatchObject({ status: 'scheduled', cancel_reason: null }) // put back, not left cancelled
    expect(live(half)).toEqual(WEDNESDAYS)
    expect((await scheduleRow()).frequency).toBe('weekly')

    await updateRecurringSchedule(scheduleId, { estimated_price: 85 })

    const j = await jobs()
    expect(live(j)).toEqual(WEDNESDAYS)
    expect(Object.keys(j)).toEqual(WEDNESDAYS) // each date once
    for (const d of WEDNESDAYS) expect(j[d], d).toMatchObject({ status: 'scheduled', cancel_reason: null, estimated_price: '85.00' })
  }, 60_000)

  it('acceptance 1: an end-date edit whose schedule save fails puts back the visits it cut', async () => {
    const restore = failScheduleSaves()
    await expect(updateRecurringSchedule(scheduleId, { end_date: '2026-12-16' })).rejects.toThrow()
    restore()
    expect(live(await jobs())).toEqual(WEDNESDAYS)

    await updateRecurringSchedule(scheduleId, { estimated_price: 85 })

    expect(live(await jobs())).toEqual(WEDNESDAYS)
  }, 60_000)

  it('acceptance 2: after a failed edit the My Day generator finds every visit in place and adds none', async () => {
    const restore = failScheduleSaves()
    await expect(updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })).rejects.toThrow()
    restore()
    expect(live(await jobs())).toEqual(WEDNESDAYS)

    await generateJobsForSchedule(generatorStore, await scheduleRow(), todayInLouisville())

    const j = await jobs()
    expect(live(j)).toEqual(WEDNESDAYS)
    expect(Object.keys(j)).toEqual(WEDNESDAYS)
  }, 60_000)

  it('the generator leaves visits an edit really dropped alone (the schedule is biweekly now)', async () => {
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    await generateJobsForSchedule(generatorStore, await scheduleRow(), todayInLouisville())
    expect(live(await jobs())).toEqual(['2026-12-02', '2026-12-16', '2026-12-30'])
  }, 60_000)

  it('acceptance 5: the generator never revives a visit cancelled by hand, by a pause or for a skip date, nor one with an invoice', async () => {
    const j0 = await jobs()
    await api.from('jobs').update(CANCELLED_BY_HAND).eq('id', j0['2026-12-09'].id).select('*').single()
    await db.query(`update jobs set status = 'cancelled', cancel_reason = 'paused' where recurring_schedule_id = $1 and scheduled_date = '2026-12-16'`, [scheduleId])
    await skipScheduleDate({ scheduleId, skipDate: '2026-12-23', reason: 'Family' })
    await db.query(`update jobs set status = 'cancelled', cancel_reason = 'schedule_edit' where recurring_schedule_id = $1 and scheduled_date = '2026-12-30'`, [scheduleId])
    await db.query(
      `insert into invoices (customer_id, job_id, invoice_number, due_date, subtotal, total) values ($1, $2, 'INV-7', '2027-01-31', 60, 60)`,
      [customerId, j0['2026-12-30'].id],
    )

    await generateJobsForSchedule(generatorStore, await scheduleRow(), todayInLouisville())

    const j = await jobs()
    expect(j['2026-12-09']).toMatchObject({ status: 'cancelled', cancel_reason: 'manual' })
    expect(j['2026-12-16']).toMatchObject({ status: 'cancelled', cancel_reason: 'paused' })
    expect(j['2026-12-23'].status).toBe('cancelled')
    expect(j['2026-12-30']).toMatchObject({ status: 'cancelled', cancel_reason: 'schedule_edit' })
  }, 60_000)

  it('acceptance 3: a visit with a hand-written note keeps it when it is cancelled by an edit and revived', async () => {
    await setNote('2026-12-09', 'Dog in the yard, call first')
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    await updateRecurringSchedule(scheduleId, { frequency: 'weekly' })

    const j = await jobs()
    expect(live(j)).toEqual(WEDNESDAYS)
    expect(j['2026-12-09'].notes).toBe('Dog in the yard, call first')
    expect(j['2026-12-23'].notes).toBe('Gate code 1234') // no note of its own: the schedule note
  }, 60_000)

  it('acceptance 3: the same when the generator revives the visit', async () => {
    await setNote('2026-12-09', 'Dog in the yard, call first')
    const restore = failScheduleSaves()
    await expect(updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })).rejects.toThrow()
    restore()

    await generateJobsForSchedule(generatorStore, await scheduleRow(), todayInLouisville())

    const j = await jobs()
    expect(live(j)).toEqual(WEDNESDAYS)
    expect(j['2026-12-09'].notes).toBe('Dog in the yard, call first')
  }, 60_000)

  it('a visit with no note of its own gets the schedule note when revived', async () => {
    await setNote('2026-12-09', null)
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    await updateRecurringSchedule(scheduleId, { frequency: 'weekly' })
    expect((await jobs())['2026-12-09'].notes).toBe('Gate code 1234')
  }, 60_000)

  it('a note edited on the schedule while a visit is cancelled reaches it, but a hand-written note still stays', async () => {
    await setNote('2026-12-09', 'Dog in the yard, call first')
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' }) // Dec 9 and 23 cancelled
    await updateRecurringSchedule(scheduleId, { notes: 'Use the side gate' })
    await updateRecurringSchedule(scheduleId, { frequency: 'weekly' })

    const j = await jobs()
    expect(live(j)).toEqual(WEDNESDAYS)
    expect(j['2026-12-23'].notes).toBe('Use the side gate') // the visit had only the old schedule note
    expect(j['2026-12-09'].notes).toBe('Dog in the yard, call first')
  }, 60_000)

  it('a price edit on a schedule with nothing to revive changes nothing else', async () => {
    await updateRecurringSchedule(scheduleId, { estimated_price: 85 })
    const j = await jobs()
    expect(live(j)).toEqual(WEDNESDAYS)
    expect(await marker()).toBe('2026-12-30')
  }, 60_000)
})

describe('schedule-edit edge cases (alc-5gy)', () => {
  const WEDNESDAYS = ['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30']

  const setNote = (date: string, note: string | null) =>
    db.query('update jobs set notes = $1 where recurring_schedule_id = $2 and scheduled_date = $3', [note, scheduleId, date])
  const scheduleRow = async () =>
    (await api.from('recurring_schedules').select('*').eq('id', scheduleId).single()).data as Parameters<typeof generateJobsForSchedule>[1]
  // From now on saving the schedule row itself fails (the visits before it have already changed).
  function failScheduleSaves() {
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : {}
      if (body.table === 'recurring_schedules' && body.action === 'update') {
        return new Response(JSON.stringify({ error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      }
      return inner(path, init)
    })
    return () => vi.stubGlobal('fetch', inner)
  }
  // A rain day: the visit moves to another date and is marked as moved.
  const rainMove = (from: string, to: string) =>
    db.query(
      `update jobs set scheduled_date = $1, original_date = $2, is_rescheduled = true where recurring_schedule_id = $3 and scheduled_date = $2`,
      [to, from, scheduleId],
    )
  // Biweekly saved (Dec 9 and 23 cancelled by that edit), then a weekly edit whose schedule save fails.
  async function weeklyEditNotSaved() {
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    const restore = failScheduleSaves()
    await expect(updateRecurringSchedule(scheduleId, { frequency: 'weekly' })).rejects.toThrow()
    restore()
  }
  // The visits as the saved (biweekly) schedule row has them.
  const MATCH_BIWEEKLY = ['2026-12-02', '2026-12-16', '2026-12-30']

  it('acceptance 1: a live visit with its own note keeps it through a schedule-notes edit; visits that follow the schedule note take the new one', async () => {
    await setNote('2026-12-09', 'Dog in the yard, call first')
    await updateRecurringSchedule(scheduleId, { notes: 'Use the side gate' })

    const j = await jobs()
    expect(j['2026-12-09'].notes).toBe('Dog in the yard, call first')
    expect(j['2026-12-16'].notes).toBe('Use the side gate')
    expect(j['2026-12-02'].notes).toBe('Use the side gate')
  }, 60_000)

  it('acceptance 1: one save that changes the notes and the frequency keeps the own note of a visit it cancels, also after it is revived', async () => {
    await setNote('2026-12-09', 'Dog in the yard, call first')
    await updateRecurringSchedule(scheduleId, { notes: 'Use the side gate', frequency: 'biweekly' })

    const cancelled = await jobs()
    expect(cancelled['2026-12-09']).toMatchObject({ status: 'cancelled', cancel_reason: 'schedule_edit', notes: 'Dog in the yard, call first' })

    await updateRecurringSchedule(scheduleId, { frequency: 'weekly' })

    const j = await jobs()
    expect(live(j)).toEqual(WEDNESDAYS)
    expect(j['2026-12-09'].notes).toBe('Dog in the yard, call first')
    expect(j['2026-12-23'].notes).toBe('Use the side gate')
  }, 60_000)

  it('acceptance 2: when the schedule save fails the visits still match the saved row, and the My Day generator and a plain save keep them so, leaving a rain-day move alone', async () => {
    await weeklyEditNotSaved()
    expect((await scheduleRow()).frequency).toBe('biweekly')
    expect(live(await jobs())).toEqual(MATCH_BIWEEKLY) // the revive waits for the save, so nothing is on the new pattern
    await rainMove('2026-12-16', '2026-12-17')

    await generateJobsForSchedule(generatorStore, await scheduleRow(), todayInLouisville())
    await updateRecurringSchedule(scheduleId, { estimated_price: 85 })

    const j = await jobs()
    expect(live(j)).toEqual(['2026-12-02', '2026-12-17', '2026-12-30'])
    expect(j['2026-12-09']).toMatchObject({ status: 'cancelled', cancel_reason: 'schedule_edit' })
    expect(j['2026-12-23']).toMatchObject({ status: 'cancelled', cancel_reason: 'schedule_edit' })
  }, 60_000)

  it('acceptance 2: the save works but bringing the visits back fails; the next generation brings them back', async () => {
    await updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : {}
      if (body.table === 'jobs' && body.action === 'update' && JSON.stringify(body).includes('"status":"scheduled"')) {
        return new Response(JSON.stringify({ error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      }
      return inner(path, init)
    })
    await expect(updateRecurringSchedule(scheduleId, { frequency: 'weekly' })).rejects.toThrow()
    vi.stubGlobal('fetch', inner)
    expect((await scheduleRow()).frequency).toBe('weekly') // saved
    expect(live(await jobs())).toEqual(MATCH_BIWEEKLY) // the dates are still empty

    await generateJobsForSchedule(generatorStore, await scheduleRow(), todayInLouisville())

    expect(live(await jobs())).toEqual(WEDNESDAYS)
  }, 60_000)

  it('alc-kzl acceptance 1: a moved visit and a frequency edit whose schedule save fails; the visit stays scheduled on its moved date, through a generation and a plain save', async () => {
    await rainMove('2026-12-09', '2026-12-10')
    const restore = failScheduleSaves()
    await expect(updateRecurringSchedule(scheduleId, { frequency: 'biweekly' })).rejects.toThrow()
    restore()
    expect((await scheduleRow()).frequency).toBe('weekly') // not saved

    const afterFailure = await jobs()
    expect(afterFailure['2026-12-10']).toMatchObject({ status: 'scheduled', cancel_reason: null })
    expect(live(afterFailure)).toEqual(['2026-12-02', '2026-12-10', '2026-12-16', '2026-12-23', '2026-12-30'])

    await generateJobsForSchedule(generatorStore, await scheduleRow(), todayInLouisville())
    await updateRecurringSchedule(scheduleId, { estimated_price: 85 })

    const j = await jobs()
    expect(j['2026-12-10']).toMatchObject({ status: 'scheduled', cancel_reason: null })
    expect(live(j)).toEqual(['2026-12-02', '2026-12-10', '2026-12-16', '2026-12-23', '2026-12-30'])
  }, 60_000)

  it('regression: a visit Aaron moves by hand on the Edit Job form (no moved flag) is not cancelled by the generator or a save', async () => {
    // what JobForm sends: a new scheduled_date and nothing else about moving
    const moved = (await jobs())['2026-12-09']
    await api.from('jobs').update({ scheduled_date: '2026-12-10' }).eq('id', moved.id)

    await generateJobsForSchedule(generatorStore, await scheduleRow(), todayInLouisville())
    await updateRecurringSchedule(scheduleId, { estimated_price: 85 })

    const j = await jobs()
    expect(j['2026-12-10']).toMatchObject({ status: 'scheduled', cancel_reason: null })
    expect(live(j)).toEqual(['2026-12-02', '2026-12-10', '2026-12-16', '2026-12-23', '2026-12-30'])
  }, 60_000)
})
