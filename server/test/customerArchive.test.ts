import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { registerQueryRoutes } from '../src/query/routes.ts';
import { QUERYABLE_TABLES, loadSchema } from '../src/query/schema.ts';
import { createTestDb } from './helpers.ts';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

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

// Today and offsets in the business's own calendar (the trigger uses America/Kentucky/Louisville).
async function day(db: TestDb, offset: number): Promise<string> {
  const r = await db.query<{ d: string }>(
    `select ((now() at time zone 'America/Kentucky/Louisville')::date + $1::int)::text as d`,
    [offset],
  );
  return r.rows[0].d;
}

async function seed(db: TestDb) {
  const one = async (sql: string, params: unknown[] = []) => (await db.query<{ id: string }>(sql, params)).rows[0].id;
  const customer = await one(`insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`);
  const other = await one(`insert into customers (name, phone, property_address) values ('Bob', '556', '2 Main St') returning id`);

  const mkSchedule = (cust: string) =>
    one(
      `insert into recurring_schedules (customer_id, service_type, frequency, start_date) values ($1, 'mowing', 'weekly', $2) returning id`,
      [cust, '2026-01-01'],
    );
  const schedule = await mkSchedule(customer);
  const otherSchedule = await mkSchedule(other);

  const mkJob = (cust: string, date: string, status: string, sched: string | null = null) =>
    one(
      `insert into jobs (customer_id, service_type, scheduled_date, status, recurring_schedule_id) values ($1, 'mowing', $2, $3, $4) returning id`,
      [cust, date, status, sched],
    );
  const jobs = {
    past: await mkJob(customer, await day(db, -7), 'completed', schedule),
    pastScheduled: await mkJob(customer, await day(db, -3), 'scheduled'),
    today: await mkJob(customer, await day(db, 0), 'scheduled', schedule),
    next: await mkJob(customer, await day(db, 7), 'scheduled', schedule),
    inProgress: await mkJob(customer, await day(db, 7), 'in_progress'),
    otherNext: await mkJob(other, await day(db, 7), 'scheduled', otherSchedule),
  };

  const invoice = await one(
    `insert into invoices (customer_id, job_id, invoice_number, due_date, subtotal, total) values ($1, $2, 'INV-1', '2026-12-31', 40, 40) returning id`,
    [customer, jobs.past],
  );
  return { customer, other, schedule, otherSchedule, jobs, invoice };
}

const count = async (db: TestDb, table: string) =>
  Number((await db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0].n);

async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

test('archiving a customer keeps every invoice and job row', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);
  const before = { invoices: await count(db, 'invoices'), jobs: await count(db, 'jobs'), customers: await count(db, 'customers') };

  await db.query('update customers set archived_at = now(), is_active = false where id = $1', [s.customer]);

  assert.deepEqual(
    { invoices: await count(db, 'invoices'), jobs: await count(db, 'jobs'), customers: await count(db, 'customers') },
    before,
  );
  // The invoice still points at the archived customer, so it can show the name.
  const inv = await db.query<{ name: string }>(
    'select c.name from invoices i join customers c on c.id = i.customer_id where i.id = $1',
    [s.invoice],
  );
  assert.equal(inv.rows[0].name, 'Ann');
});

test('archiving stops the customer\'s active schedules and cancels future scheduled jobs only', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);

  await db.query('update customers set archived_at = now(), is_active = false where id = $1', [s.customer]);

  const sched = await db.query<{ is_active: boolean; paused_at: string | null; pause_reason: string | null }>(
    'select is_active, paused_at, pause_reason from recurring_schedules where id = $1',
    [s.schedule],
  );
  assert.equal(sched.rows[0].is_active, false);
  assert.ok(sched.rows[0].paused_at);
  assert.match(sched.rows[0].pause_reason ?? '', /archived/i);

  const status = async (id: string) =>
    (await db.query<{ status: string }>('select status from jobs where id = $1', [id])).rows[0].status;
  assert.equal(await status(s.jobs.today), 'cancelled');
  assert.equal(await status(s.jobs.next), 'cancelled');
  // History, work already done or under way, and stale past visits are left alone.
  assert.equal(await status(s.jobs.past), 'completed');
  assert.equal(await status(s.jobs.pastScheduled), 'scheduled');
  assert.equal(await status(s.jobs.inProgress), 'in_progress');
  // Another customer is untouched.
  assert.equal(await status(s.jobs.otherNext), 'scheduled');
  const other = await db.query<{ is_active: boolean }>('select is_active from recurring_schedules where id = $1', [s.otherSchedule]);
  assert.equal(other.rows[0].is_active, true);
});

test('re-saving an archived customer does not touch their jobs again, and unarchiving restores the customer', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);
  await db.query('update customers set archived_at = now(), is_active = false where id = $1', [s.customer]);
  // A job a person deliberately re-opens afterwards stays as they set it.
  await db.query(`update jobs set status = 'scheduled' where id = $1`, [s.jobs.next]);
  await db.query(`update customers set notes = 'moved away' where id = $1`, [s.customer]);
  const status = (await db.query<{ status: string }>('select status from jobs where id = $1', [s.jobs.next])).rows[0].status;
  assert.equal(status, 'scheduled');

  await db.query('update customers set archived_at = null, is_active = true where id = $1', [s.customer]);
  const c = await db.query<{ archived_at: string | null; is_active: boolean }>('select archived_at, is_active from customers where id = $1', [s.customer]);
  assert.deepEqual(c.rows[0], { archived_at: null, is_active: true });
  // Unarchiving does not silently restart the paused schedule.
  const sched = await db.query<{ is_active: boolean }>('select is_active from recurring_schedules where id = $1', [s.schedule]);
  assert.equal(sched.rows[0].is_active, false);
});

test('a schedule cannot be switched on, or created active, for an archived customer', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);
  await db.query('update customers set archived_at = now(), is_active = false where id = $1', [s.customer]);

  assert.equal(await sqlState(db.query('update recurring_schedules set is_active = true where id = $1', [s.schedule])), 'P0001');
  assert.equal(
    await sqlState(
      db.query(`insert into recurring_schedules (customer_id, service_type, frequency, start_date) values ($1, 'mowing', 'weekly', '2026-01-01')`, [s.customer]),
    ),
    'P0001',
  );
  // Housekeeping updates that leave is_active alone still work (the job generator does this).
  await db.query(`update recurring_schedules set last_generated_date = '2026-12-01' where id = $1`, [s.schedule]);
  // A paused schedule can still be added.
  await db.query(
    `insert into recurring_schedules (customer_id, service_type, frequency, start_date, is_active) values ($1, 'mowing', 'weekly', '2026-01-01', false)`,
    [s.customer],
  );
});

test('a customer who has invoices or jobs cannot be hard-deleted, and nothing is lost', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);
  const before = { invoices: await count(db, 'invoices'), jobs: await count(db, 'jobs'), customers: await count(db, 'customers') };

  assert.equal(await sqlState(db.query('delete from customers where id = $1', [s.customer])), '23001');
  assert.deepEqual(
    { invoices: await count(db, 'invoices'), jobs: await count(db, 'jobs'), customers: await count(db, 'customers') },
    before,
  );

  // Even the invoice on its own blocks the delete.
  await db.query('delete from jobs where customer_id = $1', [s.customer]);
  assert.equal(await sqlState(db.query('delete from customers where id = $1', [s.customer])), '23001');
  assert.equal(await count(db, 'invoices'), 1);
});

test('a customer with no jobs or invoices can still be deleted (mistaken entry)', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const id = (await db.query<{ id: string }>(`insert into customers (name, phone, property_address) values ('Typo', '1', 'x') returning id`)).rows[0].id;
  await db.query(`insert into customer_communications (customer_id, note) values ($1, 'hi')`, [id]);
  await db.query('delete from customers where id = $1', [id]);
  assert.equal(await count(db, 'customers'), 0);
});

test('the migration is additive: existing rows survive, soft-deleted customers become archived, their schedules stop', async () => {
  // Build a database at the state before 003, load rows, then apply 003.
  const { PGlite } = await import('@electric-sql/pglite');
  const { runMigrations } = await import('../src/migrate.ts');
  const { wrapPglite } = await import('./helpers.ts');
  const pg = new PGlite();
  const db = wrapPglite(pg);
  const dir = new URL('../migrations/', import.meta.url);
  await runMigrations(db, dir, (f) => f !== '003_customer_archive.sql' && f !== '011_customer_soft_delete_archives.sql');

  const one = async (sql: string, p: unknown[] = []) => (await db.query<{ id: string }>(sql, p)).rows[0].id;
  const live = await one(`insert into customers (name, phone, property_address) values ('Live', '1', 'a') returning id`);
  const gone = await one(
    `insert into customers (name, phone, property_address, deleted_at, is_active) values ('Gone', '2', 'b', '2026-06-01', false) returning id`,
  );
  const goneSchedule = await one(`insert into recurring_schedules (customer_id, service_type, frequency, start_date) values ($1, 'mowing', 'weekly', '2026-01-01') returning id`, [gone]);
  const liveSchedule = await one(`insert into recurring_schedules (customer_id, service_type, frequency, start_date) values ($1, 'mowing', 'weekly', '2026-01-01') returning id`, [live]);
  await db.query(
    `insert into jobs (customer_id, service_type, scheduled_date, status) values ($1, 'mowing', '2099-01-01', 'scheduled'), ($2, 'mowing', '2099-01-01', 'scheduled')`,
    [gone, live],
  );
  await db.query(`insert into invoices (customer_id, invoice_number, due_date, subtotal, total) values ($1, 'I-1', '2026-12-31', 1, 1), ($2, 'I-2', '2026-12-31', 1, 1)`, [gone, live]);

  const counts = async () => ({
    customers: Number((await db.query<{ n: number }>('select count(*)::int as n from customers')).rows[0].n),
    jobs: Number((await db.query<{ n: number }>('select count(*)::int as n from jobs')).rows[0].n),
    invoices: Number((await db.query<{ n: number }>('select count(*)::int as n from invoices')).rows[0].n),
    schedules: Number((await db.query<{ n: number }>('select count(*)::int as n from recurring_schedules')).rows[0].n),
  });
  const before = await counts();

  assert.deepEqual(await runMigrations(db, dir), ['003_customer_archive.sql', '011_customer_soft_delete_archives.sql']);
  assert.deepEqual(await counts(), before);

  const rows = await db.query<{ name: string; archived: boolean }>('select name, archived_at is not null as archived from customers order by name');
  assert.deepEqual(rows.rows, [{ name: 'Gone', archived: true }, { name: 'Live', archived: false }]);
  const sched = async (id: string) => (await db.query<{ is_active: boolean }>('select is_active from recurring_schedules where id = $1', [id])).rows[0].is_active;
  assert.equal(await sched(goneSchedule), false);
  assert.equal(await sched(liveSchedule), true);
  const jobStatus = await db.query<{ name: string; status: string }>('select c.name, j.status from jobs j join customers c on c.id = j.customer_id order by c.name');
  assert.deepEqual(jobStatus.rows, [{ name: 'Gone', status: 'cancelled' }, { name: 'Live', status: 'scheduled' }]);
  await pg.close();
});

// ---- through the real /api/query route ----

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
  return async (body: unknown) => {
    const res = await fetch(base + '/api/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as { data?: any; error?: { code: string } } };
  };
}

test('/api/query: deleting a customer who has invoices is refused (400) and keeps every row', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);
  const query = await appFor(db);
  const before = { invoices: await count(db, 'invoices'), jobs: await count(db, 'jobs'), customers: await count(db, 'customers') };

  const res = await query({ table: 'customers', action: 'delete', filters: [{ col: 'id', op: 'eq', value: s.customer }] });
  assert.equal(res.status, 400);
  assert.deepEqual(
    { invoices: await count(db, 'invoices'), jobs: await count(db, 'jobs'), customers: await count(db, 'customers') },
    before,
  );

  // And a whole-table delete of invoices is refused before it reaches the database.
  const wipe = await query({ table: 'invoices', action: 'delete', filters: [{ col: 'invoice_number', op: 'like', value: '%' }] });
  assert.equal(wipe.status, 400);
  assert.equal(await count(db, 'invoices'), 1);
});

test('/api/query: archive and unarchive through the app\'s own update; archived customers drop out of the default list but stay on invoices', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);
  const query = await appFor(db);

  const archive = await query({
    table: 'customers',
    action: 'update',
    values: { archived_at: new Date().toISOString(), is_active: false },
    filters: [{ col: 'id', op: 'eq', value: s.customer }],
  });
  assert.equal(archive.status, 200, JSON.stringify(archive.json));

  const active = await query({ table: 'customers', action: 'select', select: 'name', filters: [{ col: 'archived_at', op: 'is', value: null }], order: [{ col: 'name', ascending: true }] });
  assert.deepEqual(active.json.data, [{ name: 'Bob' }]);
  const archived = await query({ table: 'customers', action: 'select', select: 'name', filters: [{ not: { col: 'archived_at', op: 'is', value: null } }] });
  assert.deepEqual(archived.json.data, [{ name: 'Ann' }]);

  const invoices = await query({ table: 'invoices', action: 'select', select: 'invoice_number, customers(name)' });
  assert.deepEqual(invoices.json.data, [{ invoice_number: 'INV-1', customers: { name: 'Ann' } }]);

  const restore = await query({
    table: 'customers',
    action: 'update',
    values: { archived_at: null, is_active: true },
    filters: [{ col: 'id', op: 'eq', value: s.customer }],
  });
  assert.equal(restore.status, 200);
  const back = await query({ table: 'customers', action: 'select', select: 'name', filters: [{ col: 'archived_at', op: 'is', value: null }], order: [{ col: 'name', ascending: true }] });
  assert.deepEqual(back.json.data, [{ name: 'Ann' }, { name: 'Bob' }]);
});

// ---- alc-qbw: leftovers ----

test('setting deleted_at (a cached old app copy "deleting" a customer) archives them and pauses their schedules', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const s = await seed(db);

  await db.query('update customers set deleted_at = now() where id = $1', [s.customer]);

  const c = await db.query<{ archived: boolean; deleted_at: string }>(
    'select archived_at is not null as archived, deleted_at from customers where id = $1',
    [s.customer],
  );
  assert.equal(c.rows[0].archived, true);
  const sched = await db.query<{ is_active: boolean }>('select is_active from recurring_schedules where id = $1', [s.schedule]);
  assert.equal(sched.rows[0].is_active, false);
  const status = async (id: string) =>
    (await db.query<{ status: string }>('select status from jobs where id = $1', [id])).rows[0].status;
  assert.equal(await status(s.jobs.next), 'cancelled');
  assert.equal(await status(s.jobs.past), 'completed');
  // Another customer is untouched.
  assert.equal(await status(s.jobs.otherNext), 'scheduled');
  assert.equal(
    (await db.query<{ archived_at: string | null }>('select archived_at from customers where id = $1', [s.other])).rows[0].archived_at,
    null,
  );
});

test('/api/query: a delete on customers is refused even by id, and their photos and notes stay', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const query = await appFor(db);
  const id = (await db.query<{ id: string }>(`insert into customers (name, phone, property_address) values ('Typo', '1', 'x') returning id`)).rows[0].id;
  await db.query(`insert into photos (customer_id, photo_type, storage_path) values ($1, 'before', 'a/b.jpg')`, [id]);
  await db.query(`insert into customer_communications (customer_id, note) values ($1, 'hi')`, [id]);

  for (const filters of [[{ col: 'id', op: 'eq', value: id }], [{ col: 'id', op: 'in', value: [id] }]]) {
    const res = await query({ table: 'customers', action: 'delete', filters });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.error?.code, 'DELETE_NOT_ALLOWED');
  }
  assert.equal(await count(db, 'customers'), 1);
  assert.equal(await count(db, 'photos'), 1);
  assert.equal(await count(db, 'customer_communications'), 1);
});
