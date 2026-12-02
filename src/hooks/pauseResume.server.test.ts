// alc-a66: pause, then resume, end to end. The app's own pause/resume/skip code talks to the real
// /api/query server (its bulk-update allow-list included) on a real database with every
// migration (PGlite), so the unique (schedule, date) index and the generator are the real ones.
//
// The story: a weekly Wednesday mowing schedule generated on Wed 2 Dec (visits Dec 2, 9, 16, 23,
// 30; last_generated_date Dec 30). Stacey pauses it on Fri 4 Dec and resumes it on Mon 14 Dec.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { api } from '@/lib/api'
import { CANCELLED_BY_HAND } from '@/hooks/useJobs'
import { pauseSchedule, resumeSchedule, skipScheduleDate, generatorStore } from './useRecurringSchedules'
import { generateJobsForSchedule } from '@/lib/generateJobs'
import { todayInLouisville } from '@/lib/dates'

// The server's own modules, loaded by path at run time. A static import would pull the server's
// sources into the app's type-check (tsconfig.json, different compiler settings); the server's
// own tsc checks them.
const SERVER = '../../server/'
const fromServer = (path: string) => import(/* @vite-ignore */ SERVER + path)
// node:http the same way: the app's type-check has no Node types.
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
type JobRow = { id: string; scheduled_date: string; status: string; cancel_reason: string | null; notes: string | null }

const ORIGIN = 'https://app.example'
const config = { databaseUrl: 'x', appOrigin: ORIGIN, port: 0, cookieSecure: true, netlifyProxySecret: null, storage: null, photoLinkSecret: null, stripe: null }

// 10:00 in Louisville on each day (15:00 UTC in December).
const at = (date: string) => vi.setSystemTime(new Date(`${date}T15:00:00Z`))

let db: TestDb
let server: HttpServer
let scheduleId: string

async function startServer(): Promise<string> {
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
  // The app calls fetch('/api/query', ...) same-origin; send it to this server, logged in.
  vi.stubGlobal('fetch', (path: string, init: RequestInit = {}) =>
    realFetch(base + path, { ...init, headers: { ...(init.headers as Record<string, string>), origin: ORIGIN, cookie } }),
  )
  return base
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2026-12-02')
  const { createTestDb } = await fromServer('test/helpers.ts')
  db = (await createTestDb({ business: true })) as TestDb
  await startServer()
  const customer = (await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`,
  )).rows[0].id
  const { rows } = await db.query<Parameters<typeof generateJobsForSchedule>[1]>(
    `insert into recurring_schedules (customer_id, service_type, frequency, start_date, notes)
     values ($1, 'mowing', 'weekly', '2026-11-04', 'Gate code 1234') returning *`,
    [customer],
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
    'select id, scheduled_date, status, cancel_reason, notes from jobs where recurring_schedule_id = $1 order by scheduled_date',
    [scheduleId],
  )
  return Object.fromEntries(rows.map((r) => [r.scheduled_date, r]))
}
const statuses = async () => Object.fromEntries(Object.entries(await jobs()).map(([d, j]) => [d, j.status]))
const marker = async () =>
  (await db.query<{ d: string | null }>('select last_generated_date::text as d from recurring_schedules where id = $1', [scheduleId])).rows[0].d

describe('pause then resume (alc-a66)', () => {
  it('pausing cancels the visits still to come with cancel_reason "paused", and nothing else', async () => {
    at('2026-12-04')
    await pauseSchedule(scheduleId, 'Vacation')

    const j = await jobs()
    expect(j['2026-12-02']).toMatchObject({ status: 'scheduled', cancel_reason: null }) // before the pause day
    for (const d of ['2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30']) {
      expect(j[d], d).toMatchObject({ status: 'cancelled', cancel_reason: 'paused', notes: 'Gate code 1234' })
    }
  }, 60_000)

  it('acceptance 2: resuming puts every future visit the pause cancelled back to scheduled, none missing up to the old last_generated_date', async () => {
    at('2026-12-04')
    await pauseSchedule(scheduleId, 'Vacation')
    at('2026-12-14')
    await resumeSchedule(scheduleId)

    const j = await jobs()
    // Every weekly date from the resume day (Mon 14 Dec) to the old marker (Wed 30 Dec) has its visit, scheduled.
    for (const d of ['2026-12-16', '2026-12-23', '2026-12-30']) {
      expect(j[d], d).toMatchObject({ status: 'scheduled', cancel_reason: null, notes: 'Gate code 1234' })
    }
    // No future visit the pause cancelled is left cancelled.
    expect(Object.values(j).filter((r) => r.cancel_reason === 'paused' && r.scheduled_date >= '2026-12-14')).toEqual([])
    // The week that fell inside the pause stays cancelled; generation carries on after the old marker.
    expect(j['2026-12-09']).toMatchObject({ status: 'cancelled', cancel_reason: 'paused' })
    expect(j['2027-01-06']).toMatchObject({ status: 'scheduled', cancel_reason: null })
    expect(await marker()).toBe('2027-01-06')
    // One visit per date: the unique index held, nothing was inserted twice.
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from jobs where recurring_schedule_id = $1', [scheduleId])
    expect(rows[0].n).toBe(Object.keys(j).length)
    expect(Object.keys(j)).toEqual(['2026-12-02', '2026-12-09', '2026-12-16', '2026-12-23', '2026-12-30', '2027-01-06'])
    // The schedule is running again.
    const s = (await db.query<{ is_active: boolean; paused_at: string | null }>('select is_active, paused_at from recurring_schedules where id = $1', [scheduleId])).rows[0]
    expect(s).toEqual({ is_active: true, paused_at: null })
  }, 60_000)

  it('acceptance 3: a visit cancelled by hand (JobDetail) before the pause stays cancelled after resume', async () => {
    at('2026-12-03')
    const id = (await jobs())['2026-12-23'].id
    // The exact update JobDetail's "Cancel job" sends (useUpdateJob: values by id).
    const { error } = await api.from('jobs').update(CANCELLED_BY_HAND).eq('id', id).select('*').single()
    expect(error).toBeNull()

    at('2026-12-04')
    await pauseSchedule(scheduleId)
    at('2026-12-14')
    await resumeSchedule(scheduleId)

    const j = await jobs()
    expect(j['2026-12-23']).toMatchObject({ status: 'cancelled', cancel_reason: 'manual' })
    // ...while the visits the pause cancelled around it are back.
    expect(j['2026-12-16'].status).toBe('scheduled')
    expect(j['2026-12-30'].status).toBe('scheduled')
  }, 60_000)

  it('acceptance 4: a visit with a skip date stays skipped after resume (skipped before the pause, and while paused)', async () => {
    at('2026-12-03')
    await skipScheduleDate({ scheduleId, skipDate: '2026-12-30', reason: 'Family visiting' }) // before the pause
    at('2026-12-04')
    await pauseSchedule(scheduleId)
    at('2026-12-08')
    await skipScheduleDate({ scheduleId, skipDate: '2026-12-16', reason: 'Vacation' }) // while paused
    at('2026-12-14')
    await resumeSchedule(scheduleId)

    const j = await jobs()
    expect(j['2026-12-16'].status).toBe('cancelled')
    expect(j['2026-12-30']).toMatchObject({ status: 'cancelled', notes: 'Gate code 1234\nSkipped: Family visiting' })
    // ...while the week between them, which the pause cancelled and nobody skipped, is back.
    expect(j['2026-12-23']).toMatchObject({ status: 'scheduled', cancel_reason: null })
    const skips = await db.query<{ d: string }>('select skip_date::text as d from schedule_skips where recurring_schedule_id = $1 order by 1', [scheduleId])
    expect(skips.rows.map((r) => r.d)).toEqual(['2026-12-16', '2026-12-30'])
  }, 60_000)

  it('resuming twice changes nothing more, and a second pause/resume works the same way', async () => {
    at('2026-12-04')
    await pauseSchedule(scheduleId)
    at('2026-12-14')
    await resumeSchedule(scheduleId)
    const once = await statuses()
    await resumeSchedule(scheduleId)
    expect(await statuses()).toEqual(once)

    at('2026-12-15')
    await pauseSchedule(scheduleId)
    at('2026-12-21')
    await resumeSchedule(scheduleId)
    const j = await jobs()
    expect(j['2026-12-16']).toMatchObject({ status: 'cancelled', cancel_reason: 'paused' }) // inside the second pause
    for (const d of ['2026-12-23', '2026-12-30', '2027-01-06', '2027-01-13']) expect(j[d]?.status, d).toBe('scheduled')
  }, 60_000)
})
