// alc-qts: an update through /api/query must name its rows by id, or match one of the
// allow-listed bulk shapes the app really sends, and a bulk update is capped.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { registerQueryRoutes } from '../src/query/routes.ts';
import { BULK_UPDATE_MAX_ROWS } from '../src/query/compile.ts';
import { QUERYABLE_TABLES, loadSchema } from '../src/query/schema.ts';
import { createTestDb } from './helpers.ts';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;
type Res = { status: number; json: { data?: any; error?: { code: string; message: string } } };

const ORIGIN = 'https://app.example';
const config = { databaseUrl: 'x', appOrigin: ORIGIN, port: 0, cookieSecure: true, netlifyProxySecret: null, storage: null, photoLinkSecret: null, stripe: null };

const servers: http.Server[] = [];
const dbs: TestDb[] = [];

after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((res) => s.close(res));
  }
  for (const d of dbs) await d.close();
});

async function day(db: TestDb, offset: number): Promise<string> {
  const r = await db.query<{ d: string }>(
    `select ((now() at time zone 'America/Kentucky/Louisville')::date + $1::int)::text as d`,
    [offset],
  );
  return r.rows[0].d;
}

async function seed(db: TestDb) {
  const one = async (sql: string, params: unknown[] = []) => (await db.query<{ id: string }>(sql, params)).rows[0].id;
  const ann = await one(`insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`);
  const bob = await one(`insert into customers (name, phone, property_address) values ('Bob', '556', '2 Main St') returning id`);
  const mkSchedule = (cust: string) =>
    one(
      `insert into recurring_schedules (customer_id, service_type, frequency, start_date) values ($1, 'mowing', 'weekly', '2026-01-01') returning id`,
      [cust],
    );
  const schedule = await mkSchedule(ann);
  const bobSchedule = await mkSchedule(bob);
  const mkJob = async (cust: string, offset: number, status: string, sched: string | null) =>
    one(
      `insert into jobs (customer_id, service_type, scheduled_date, status, recurring_schedule_id) values ($1, 'mowing', $2, $3, $4) returning id`,
      [cust, await day(db, offset), status, sched],
    );
  const jobs = {
    past: await mkJob(ann, -7, 'scheduled', schedule),
    next: await mkJob(ann, 7, 'scheduled', schedule),
    later: await mkJob(ann, 14, 'scheduled', schedule),
    laterDone: await mkJob(ann, 21, 'completed', schedule),
    bobNext: await mkJob(bob, 7, 'scheduled', bobSchedule),
  };
  const mkInvoice = (cust: string, n: string) =>
    one(
      `insert into invoices (customer_id, invoice_number, due_date, subtotal, total) values ($1, $2, '2026-12-31', 40, 40) returning id`,
      [cust, n],
    );
  const invoices = [await mkInvoice(ann, 'INV-1'), await mkInvoice(bob, 'INV-2')];
  return { ann, bob, schedule, bobSchedule, jobs, invoices };
}

async function appFor(db: TestDb) {
  const email = 'aaron@example.com';
  const password = 'correct horse battery';
  await db.query('insert into app_users (email, password_hash) values ($1, $2)', [email, await hashPassword(password)]);
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  const app = createApp({
    db,
    config,
    resolveUser: (token) => getSessionUser(db, token, new Date()),
    routes: (r) => {
      registerAuthRoutes(r, { db, config });
      registerQueryRoutes(r, { db, schema });
    },
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  return async (body: unknown): Promise<Res> => {
    const res = await fetch(base + '/api/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Res['json'] };
  };
}

async function setup() {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);
  const query = await appFor(db);
  return { db, s, query };
}

// Everything an update could have touched, so "changes no rows" can be checked exactly.
async function snapshot(db: TestDb) {
  const rows = async (sql: string) => (await db.query(sql)).rows;
  return {
    invoices: await rows('select id, deleted_at, notes from invoices order by id'),
    customers: await rows('select id, archived_at, is_active, deleted_at, name from customers order by id'),
    jobs: await rows('select id, status, notes, deleted_at, scheduled_date, cancel_reason from jobs order by id'),
    schedules: await rows('select id, is_active, paused_at from recurring_schedules order by id'),
  };
}

// Filters that name no rows by id: absent, matching every row, or hiding the id test in not/or.
const ALL_ROWS_FILTERS = (col: string): unknown[][] => [
  [{ col: 'id', op: 'neq', value: '00000000-0000-0000-0000-000000000000' }],
  [{ col: 'id', op: 'is', value: null }],
  [{ not: { col: 'id', op: 'is', value: null } }],
  [{ col, op: 'is', value: null }],
  [{ or: [{ col: 'id', op: 'eq', value: '00000000-0000-0000-0000-000000000000' }, { not: { col: 'id', op: 'is', value: null } }] }],
  [{ not: { col: 'id', op: 'eq', value: '00000000-0000-0000-0000-000000000000' } }],
  [{ col: 'id', op: 'gte', value: '00000000-0000-0000-0000-000000000000' }],
  // `not`/`or` beside col/op: compileFilter honours the not/or, so this is no id filter
  [{ col: 'id', op: 'eq', value: '00000000-0000-0000-0000-000000000000', not: { col: 'id', op: 'is', value: null } }],
];

test('acceptance 1: hiding every invoice (deleted_at with no id filter) is refused with 400 and changes no rows', async () => {
  const { db, query } = await setup();
  const before = await snapshot(db);
  const values = { deleted_at: new Date().toISOString() };

  const none = await query({ table: 'invoices', action: 'update', values });
  assert.equal(none.status, 400);
  assert.equal(none.json.error?.code, 'MISSING_FILTER');

  for (const filters of [...ALL_ROWS_FILTERS('deleted_at'), [{ col: 'invoice_number', op: 'like', value: '%' }]]) {
    const r = await query({ table: 'invoices', action: 'update', values, filters });
    assert.equal(r.status, 400, JSON.stringify(filters));
    assert.equal(r.json.error?.code, 'UPDATE_NEEDS_ID', JSON.stringify(filters));
    assert.match(r.json.error?.message ?? '', /id/);
  }
  assert.deepEqual(await snapshot(db), before);
});

test('acceptance 1: archiving every customer is refused with 400; no schedule pauses and no job is cancelled', async () => {
  const { db, query } = await setup();
  const before = await snapshot(db);
  const values = { archived_at: new Date().toISOString(), is_active: false };

  const none = await query({ table: 'customers', action: 'update', values });
  assert.equal(none.status, 400);

  for (const filters of [...ALL_ROWS_FILTERS('archived_at'), [{ col: 'name', op: 'ilike', value: '%' }]]) {
    const r = await query({ table: 'customers', action: 'update', values, filters });
    assert.equal(r.status, 400, JSON.stringify(filters));
    assert.equal(r.json.error?.code, 'UPDATE_NEEDS_ID', JSON.stringify(filters));
  }
  assert.deepEqual(await snapshot(db), before);
});

test('an id in list over the cap is refused; within it, only the named rows change', async () => {
  const { db, s, query } = await setup();
  const before = await snapshot(db);
  const tooMany = Array.from({ length: 101 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`);
  const big = await query({ table: 'invoices', action: 'update', values: { notes: 'void' }, filters: [{ col: 'id', op: 'in', value: tooMany }] });
  assert.equal(big.status, 400);
  assert.equal(big.json.error?.code, 'UPDATE_TOO_MANY');
  assert.deepEqual(await snapshot(db), before);

  const ok = await query({ table: 'invoices', action: 'update', values: { notes: 'void' }, filters: [{ col: 'id', op: 'in', value: [s.invoices[0]] }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const st = await db.query<{ invoice_number: string; notes: string | null }>('select invoice_number, notes from invoices order by invoice_number');
  assert.deepEqual(st.rows.map((r) => r.notes), ['void', null]);
});

// ---- acceptance 2: every bulk update the app sends still works ----

test('acceptance 2: useSkipWeek (src/hooks/useRecurringSchedules.ts:105) cancels that schedule\'s visit on that date only', async () => {
  const { db, s, query } = await setup();
  const skipDate = await day(db, 7);
  // The exact body the app's QueryBuilder sends for this call.
  const r = await query({
    table: 'jobs',
    action: 'update',
    values: { status: 'cancelled', notes: 'Skipped: Vacation' },
    filters: [
      { col: 'recurring_schedule_id', op: 'eq', value: s.schedule },
      { col: 'scheduled_date', op: 'eq', value: skipDate },
      { col: 'status', op: 'eq', value: 'scheduled' },
    ],
  });
  assert.deepEqual(r, { status: 200, json: { data: null } });
  const jobs = await db.query<{ id: string; status: string; notes: string | null }>('select id, status, notes from jobs');
  const byId = Object.fromEntries(jobs.rows.map((j) => [j.id, j]));
  assert.equal(byId[s.jobs.next].status, 'cancelled');
  assert.equal(byId[s.jobs.next].notes, 'Skipped: Vacation');
  for (const id of [s.jobs.past, s.jobs.later, s.jobs.bobNext]) assert.equal(byId[id].status, 'scheduled');
  assert.equal(byId[s.jobs.laterDone].status, 'completed');
});

test('acceptance 2: useDeleteRecurringSchedule (src/hooks/useRecurringSchedules.ts:128) cancels that schedule\'s future scheduled visits only', async () => {
  const { db, s, query } = await setup();
  const r = await query({
    table: 'jobs',
    action: 'update',
    values: { status: 'cancelled' },
    filters: [
      { col: 'recurring_schedule_id', op: 'eq', value: s.schedule },
      { col: 'status', op: 'eq', value: 'scheduled' },
      { col: 'scheduled_date', op: 'gte', value: await day(db, 0) },
    ],
  });
  assert.deepEqual(r, { status: 200, json: { data: null } });
  const st = async (id: string) => (await db.query<{ status: string }>('select status from jobs where id = $1', [id])).rows[0].status;
  assert.equal(await st(s.jobs.next), 'cancelled');
  assert.equal(await st(s.jobs.later), 'cancelled');
  assert.equal(await st(s.jobs.past), 'scheduled');
  assert.equal(await st(s.jobs.laterDone), 'completed');
  assert.equal(await st(s.jobs.bobNext), 'scheduled');
});

test('the bulk allow-list is exact: other columns, values or filters on the same shape are refused and change nothing', async () => {
  const { db, s, query } = await setup();
  const before = await snapshot(db);
  const sched = { col: 'recurring_schedule_id', op: 'eq', value: s.schedule };
  const scheduled = { col: 'status', op: 'eq', value: 'scheduled' };
  const cases: [string, unknown][] = [
    ['sets another column', { values: { status: 'cancelled', deleted_at: new Date().toISOString() }, filters: [sched, scheduled] }],
    ['sets another status', { values: { status: 'completed' }, filters: [sched, scheduled] }],
    ['sets only notes', { values: { notes: 'x' }, filters: [sched, scheduled] }],
    ['no schedule filter', { values: { status: 'cancelled' }, filters: [scheduled] }],
    ['no status filter', { values: { status: 'cancelled' }, filters: [sched] }],
    ['status filter is not scheduled', { values: { status: 'cancelled' }, filters: [sched, { col: 'status', op: 'eq', value: 'completed' }] }],
    ['schedule filter by neq', { values: { status: 'cancelled' }, filters: [{ ...sched, op: 'neq' }, scheduled] }],
    ['schedule filter by in', { values: { status: 'cancelled' }, filters: [{ ...sched, op: 'in', value: [s.schedule, s.bobSchedule] }, scheduled] }],
    ['schedule filter is null', { values: { status: 'cancelled' }, filters: [{ col: 'recurring_schedule_id', op: 'is', value: null }, scheduled] }],
    ['schedule filter inside or', { values: { status: 'cancelled' }, filters: [{ or: [sched, { col: 'status', op: 'eq', value: 'x' }] }, scheduled] }],
    ['schedule filter inside not', { values: { status: 'cancelled' }, filters: [{ not: sched }, scheduled] }],
    ['schedule filter carrying not', { values: { status: 'cancelled' }, filters: [{ ...sched, not: { col: 'status', op: 'is', value: null } }, scheduled] }],
    ['on another table', { table: 'invoices', values: { notes: 'cancelled' }, filters: [{ col: 'customer_id', op: 'eq', value: s.ann }, { col: 'payment_status', op: 'eq', value: 'unpaid' }] }],
  ];
  for (const [name, c] of cases) {
    const r = await query({ table: 'jobs', action: 'update', ...(c as object) });
    assert.equal(r.status, 400, name);
    assert.equal(r.json.error?.code, 'UPDATE_NEEDS_ID', name);
  }
  // returning is not part of any allowed bulk shape
  const ret = await query({ table: 'jobs', action: 'update', values: { status: 'cancelled' }, filters: [sched, scheduled], returning: '*' });
  assert.equal(ret.status, 400);
  assert.equal(ret.json.error?.code, 'UNSUPPORTED');
  assert.deepEqual(await snapshot(db), before);
});

test('acceptance 2: the app\'s id-filtered updates still work, with returning and embeds', async () => {
  const { db, s, query } = await setup();
  // useJobs.ts:103 (useUpdateJob): id eq, returning with an embed, single
  const job = await query({
    table: 'jobs',
    action: 'update',
    values: { notes: 'gate code 12' },
    filters: [{ col: 'id', op: 'eq', value: s.jobs.next }],
    returning: '*, customers(name, phone)',
    single: 'one',
  });
  assert.equal(job.status, 200, JSON.stringify(job.json));
  assert.equal(job.json.data.notes, 'gate code 12');
  assert.deepEqual(job.json.data.customers, { name: 'Ann', phone: '555' });
  // useInvoices.ts:212 (useDeleteInvoice): soft delete one invoice
  const del = await query({ table: 'invoices', action: 'update', values: { deleted_at: new Date().toISOString() }, filters: [{ col: 'id', op: 'eq', value: s.invoices[0] }] });
  assert.deepEqual(del, { status: 200, json: { data: null } });
  const hidden = await db.query<{ invoice_number: string }>('select invoice_number from invoices where deleted_at is not null');
  assert.deepEqual(hidden.rows, [{ invoice_number: 'INV-1' }]);
  // useCustomers.ts:101 (archiveCustomer): archive one customer
  const arch = await query({ table: 'customers', action: 'update', values: { archived_at: new Date().toISOString(), is_active: false }, filters: [{ col: 'id', op: 'eq', value: s.bob }] });
  assert.equal(arch.status, 200, JSON.stringify(arch.json));
  const archived = await db.query<{ name: string }>('select name from customers where archived_at is not null');
  assert.deepEqual(archived.rows, [{ name: 'Bob' }]);
  // useRecurringSchedules.ts:166 (setMarker)
  const marker = await query({ table: 'recurring_schedules', action: 'update', values: { last_generated_date: '2026-12-30' }, filters: [{ col: 'id', op: 'eq', value: s.schedule }] });
  assert.equal(marker.status, 200, JSON.stringify(marker.json));
});

// ---- acceptance 3: the row cap ----

async function scheduleWithFutureJobs(db: TestDb, customer: string, n: number): Promise<string> {
  const sched = (
    await db.query<{ id: string }>(
      `insert into recurring_schedules (customer_id, service_type, frequency, start_date) values ($1, 'mowing', 'weekly', '2026-01-01') returning id`,
      [customer],
    )
  ).rows[0].id;
  await db.query(
    `insert into jobs (customer_id, service_type, scheduled_date, status, recurring_schedule_id)
     select $1, 'mowing', (now() at time zone 'America/Kentucky/Louisville')::date + g, 'scheduled', $2
     from generate_series(1, $3::int) g`,
    [customer, sched, n],
  );
  return sched;
}

const cancelFuture = async (db: TestDb, sched: string) => ({
  table: 'jobs',
  action: 'update',
  values: { status: 'cancelled' },
  filters: [
    { col: 'recurring_schedule_id', op: 'eq', value: sched },
    { col: 'status', op: 'eq', value: 'scheduled' },
    { col: 'scheduled_date', op: 'gte', value: await day(db, 0) },
  ],
});

test('acceptance 3: an allowed bulk update that would touch more than the cap is refused (400) and changes no rows', async () => {
  const { db, s, query } = await setup();
  assert.equal(BULK_UPDATE_MAX_ROWS, 100);
  const sched = await scheduleWithFutureJobs(db, s.ann, BULK_UPDATE_MAX_ROWS + 1);
  const before = await snapshot(db);
  const r = await query(await cancelFuture(db, sched));
  assert.equal(r.status, 400);
  assert.equal(r.json.error?.code, 'BULK_UPDATE_TOO_MANY');
  assert.match(r.json.error?.message ?? '', /100/);
  assert.deepEqual(await snapshot(db), before);
});

test('acceptance 3: exactly the cap is allowed', async () => {
  const { db, s, query } = await setup();
  const sched = await scheduleWithFutureJobs(db, s.ann, BULK_UPDATE_MAX_ROWS);
  const r = await query(await cancelFuture(db, sched));
  assert.deepEqual(r, { status: 200, json: { data: null } });
  const n = await db.query<{ n: number }>(`select count(*)::int as n from jobs where recurring_schedule_id = $1 and status = 'cancelled'`, [sched]);
  assert.equal(n.rows[0].n, BULK_UPDATE_MAX_ROWS);
});

// ---- alc-a66: a pause marks the visits it cancels; resume puts back only those, by id ----

const pauseBody = async (db: TestDb, sched: string) => ({
  table: 'jobs',
  action: 'update',
  values: { status: 'cancelled', cancel_reason: 'paused' },
  filters: [
    { col: 'recurring_schedule_id', op: 'eq', value: sched },
    { col: 'status', op: 'eq', value: 'scheduled' },
    { col: 'scheduled_date', op: 'gte', value: await day(db, 0) },
  ],
});

const jobsById = async (db: TestDb) =>
  Object.fromEntries(
    (await db.query<{ id: string; status: string; cancel_reason: string | null }>('select id, status, cancel_reason from jobs')).rows.map(
      (j) => [j.id, { status: j.status, cancel_reason: j.cancel_reason }],
    ),
  );

test("alc-a66: pausing (usePauseSchedule, src/hooks/useRecurringSchedules.ts) cancels that schedule's future scheduled visits with cancel_reason 'paused', nothing else", async () => {
  const { db, s, query } = await setup();
  const r = await query(await pauseBody(db, s.schedule));
  assert.deepEqual(r, { status: 200, json: { data: null } });
  const j = await jobsById(db);
  assert.deepEqual(j[s.jobs.next], { status: 'cancelled', cancel_reason: 'paused' });
  assert.deepEqual(j[s.jobs.later], { status: 'cancelled', cancel_reason: 'paused' });
  assert.deepEqual(j[s.jobs.past], { status: 'scheduled', cancel_reason: null });
  assert.deepEqual(j[s.jobs.laterDone], { status: 'completed', cancel_reason: null });
  assert.deepEqual(j[s.jobs.bobNext], { status: 'scheduled', cancel_reason: null });
});

test('alc-a66: a bulk update may set cancel_reason only to paused, with status cancelled; any other reason, or restoring in bulk, is refused', async () => {
  const { db, s, query } = await setup();
  await query(await pauseBody(db, s.schedule)); // some rows to try to restore
  const before = await snapshot(db);
  const sched = { col: 'recurring_schedule_id', op: 'eq', value: s.schedule };
  const scheduled = { col: 'status', op: 'eq', value: 'scheduled' };
  const cancelled = { col: 'status', op: 'eq', value: 'cancelled' };
  const paused = { col: 'cancel_reason', op: 'eq', value: 'paused' };
  const cases: [string, unknown][] = [
    ['manual reason in bulk', { values: { status: 'cancelled', cancel_reason: 'manual' }, filters: [sched, scheduled] }],
    ['null reason in bulk', { values: { status: 'cancelled', cancel_reason: null }, filters: [sched, scheduled] }],
    ['reason without status', { values: { cancel_reason: 'paused' }, filters: [sched, scheduled] }],
    ['paused reason with notes', { values: { status: 'cancelled', cancel_reason: 'paused', notes: 'x' }, filters: [sched, scheduled] }],
    ['restore in bulk', { values: { status: 'scheduled', cancel_reason: null }, filters: [sched, cancelled, paused] }],
    ['restore status only, in bulk', { values: { status: 'scheduled' }, filters: [sched, cancelled, paused] }],
    ['pause without the schedule filter', { values: { status: 'cancelled', cancel_reason: 'paused' }, filters: [scheduled] }],
    ['pause without the scheduled filter', { values: { status: 'cancelled', cancel_reason: 'paused' }, filters: [sched] }],
  ];
  for (const [name, c] of cases) {
    const r = await query({ table: 'jobs', action: 'update', ...(c as object) });
    assert.equal(r.status, 400, name);
    assert.equal(r.json.error?.code, 'UPDATE_NEEDS_ID', name);
  }
  assert.deepEqual(await snapshot(db), before);
});

test('alc-a66: resuming restores the pause-cancelled visits by id; its guards leave a visit cancelled any other way alone', async () => {
  const { db, s, query } = await setup();
  await query(await pauseBody(db, s.schedule)); // next and later: cancelled, 'paused'
  // bob's visit cancelled by hand (JobDetail sends this by id)
  const manual = await query({ table: 'jobs', action: 'update', values: { status: 'cancelled', cancel_reason: 'manual' }, filters: [{ col: 'id', op: 'eq', value: s.jobs.bobNext }] });
  assert.equal(manual.status, 200, JSON.stringify(manual.json));

  // The exact body the resume sends: the ids it found, still guarded by status and reason.
  const r = await query({
    table: 'jobs',
    action: 'update',
    values: { status: 'scheduled', cancel_reason: null },
    filters: [
      { col: 'id', op: 'in', value: [s.jobs.next, s.jobs.later, s.jobs.laterDone, s.jobs.bobNext] },
      { col: 'status', op: 'eq', value: 'cancelled' },
      { col: 'cancel_reason', op: 'eq', value: 'paused' },
    ],
  });
  assert.deepEqual(r, { status: 200, json: { data: null } });
  const j = await jobsById(db);
  assert.deepEqual(j[s.jobs.next], { status: 'scheduled', cancel_reason: null });
  assert.deepEqual(j[s.jobs.later], { status: 'scheduled', cancel_reason: null });
  assert.deepEqual(j[s.jobs.laterDone], { status: 'completed', cancel_reason: null });
  assert.deepEqual(j[s.jobs.bobNext], { status: 'cancelled', cancel_reason: 'manual' });
});
