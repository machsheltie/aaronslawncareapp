import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { registerQueryRoutes } from '../src/query/routes.ts';
import { QUERYABLE_TABLES, loadSchema } from '../src/query/schema.ts';
import type { Db } from '../src/db.ts';
import type { Schema } from '../src/query/schema.ts';
import { createTestDb } from './helpers.ts';

const ORIGIN = 'https://app.example';
const config = { databaseUrl: 'x', appOrigin: ORIGIN, port: 0, cookieSecure: true, netlifyProxySecret: null, storage: null, photoLinkSecret: null, stripe: null };
const PASSWORD = 'correct horse battery';
const EMAIL = 'aaron@example.com';

const servers: http.Server[] = [];
const dbs: { close(): Promise<void> }[] = [];

after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((res) => s.close(res));
  }
  for (const d of dbs) await d.close();
});

type Json = { data?: unknown; count?: number; error?: { code: string; message: string } };

async function setup() {
  const db = await createTestDb();
  dbs.push(db);
  await db.query(`
    create table customers (id uuid primary key default gen_random_uuid(), name text not null, phone text, tags text[]);
    create table quotes (id uuid primary key default gen_random_uuid(), items jsonb not null default '[]', discounts jsonb);
    create table jobs (id uuid primary key default gen_random_uuid(), customer_id uuid references customers(id), status text, meta jsonb,
      scheduled_date date, price numeric(10,2), visits bigint);
    create table equipment (id uuid primary key default gen_random_uuid(), name text);
    create table maintenance_log (id uuid primary key default gen_random_uuid(), equipment_id uuid references equipment(id), notes text);
  `);
  await db.query('insert into app_users (email, password_hash) values ($1, $2)', [EMAIL, await hashPassword(PASSWORD)]);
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
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

  const query = async (body: unknown, withCookie = true) => {
    const res = await fetch(base + '/api/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, ...(withCookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  return { db, query };
}

test('insert with returning, then select with a many-to-one embed', async () => {
  const { query } = await setup();
  const ins = await query({ table: 'customers', action: 'insert', values: { name: 'Ann', phone: '5' }, returning: '*' });
  assert.equal(ins.status, 200);
  const rows = ins.json.data as { id: string; name: string; phone: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Ann');
  const customerId = rows[0].id;

  const job = await query({
    table: 'jobs',
    action: 'insert',
    values: { customer_id: customerId, status: 'open', meta: { crew: 2 } },
    returning: 'id',
    single: 'one',
  });
  assert.equal(job.status, 200);
  assert.equal(typeof (job.json.data as { id: string }).id, 'string');

  const sel = await query({ table: 'jobs', action: 'select', select: '*, customers(name)' });
  assert.equal(sel.status, 200);
  const jobs = sel.json.data as { status: string; meta: unknown; customers: unknown }[];
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].customers, { name: 'Ann' });
  assert.deepEqual(jobs[0].meta, { crew: 2 });

  const many = await query({ table: 'customers', action: 'select', select: 'name, jobs(status)' });
  assert.deepEqual(many.json.data, [{ name: 'Ann', jobs: [{ status: 'open' }] }]);
});

test('date is a YYYY-MM-DD string, numeric and int8 are numbers, top-level and embedded', async () => {
  const { query } = await setup();
  const cust = await query({ table: 'customers', action: 'insert', values: { name: 'Ann' }, returning: 'id', single: 'one' });
  const customerId = (cust.json.data as { id: string }).id;
  const job = { customer_id: customerId, scheduled_date: '2026-12-01', price: 40.5, visits: 3 };
  const ins = await query({ table: 'jobs', action: 'insert', values: job });
  assert.equal(ins.status, 200, JSON.stringify(ins.json));

  const top = await query({ table: 'jobs', action: 'select', select: 'scheduled_date, price, visits', single: 'one' });
  assert.deepEqual(top.json.data, { scheduled_date: '2026-12-01', price: 40.5, visits: 3 });

  const embedded = await query({ table: 'customers', action: 'select', select: 'name, jobs(scheduled_date, price)', single: 'one' });
  assert.deepEqual(embedded.json.data, { name: 'Ann', jobs: [{ scheduled_date: '2026-12-01', price: 40.5 }] });

  const star = await query({ table: 'jobs', action: 'select', select: '*', single: 'one' });
  const row = star.json.data as Record<string, unknown>;
  assert.equal(row.scheduled_date, '2026-12-01');
  assert.equal(row.price, 40.5);
});

test('insert and update with returning embeds give the nested object back', async () => {
  const { query } = await setup();
  const cust = await query({ table: 'customers', action: 'insert', values: { name: 'Ann', phone: '5' }, returning: 'id', single: 'one' });
  const customerId = (cust.json.data as { id: string }).id;

  const ins = await query({
    table: 'jobs',
    action: 'insert',
    values: { customer_id: customerId, status: 'open', scheduled_date: '2026-12-01' },
    returning: '*, customers(name)',
    single: 'one',
  });
  assert.equal(ins.status, 200, JSON.stringify(ins.json));
  const job = ins.json.data as { id: string; status: string; scheduled_date: string; customers: unknown };
  assert.equal(job.status, 'open');
  assert.equal(job.scheduled_date, '2026-12-01');
  assert.deepEqual(job.customers, { name: 'Ann' });

  const upd = await query({
    table: 'jobs',
    action: 'update',
    values: { status: 'done' },
    filters: [{ col: 'id', op: 'eq', value: job.id }],
    returning: 'id, status, customers(name, phone)',
    single: 'one',
  });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  assert.deepEqual(upd.json.data, { id: job.id, status: 'done', customers: { name: 'Ann', phone: '5' } });

  const many = await query({ table: 'jobs', action: 'insert', values: [{ status: 'a' }, { status: 'b' }], returning: 'status, customers(name)' });
  assert.deepEqual(many.json.data, [{ status: 'a', customers: null }, { status: 'b', customers: null }]);
});

test('mutations without returning give data null; filters, in, count', async () => {
  const { query } = await setup();
  const ins = await query({ table: 'customers', action: 'insert', values: [{ name: 'A' }, { name: 'B', phone: '1' }, { name: 'C' }] });
  assert.deepEqual(ins, { status: 200, json: { data: null } });

  const count = await query({ table: 'customers', action: 'select', count: 'exact', head: true, filters: [{ col: 'name', op: 'in', value: ['A', 'B'] }] });
  assert.deepEqual(count, { status: 200, json: { data: null, count: 2 } });

  // An update must name its rows by id (alc-qts); other filters beside it only narrow the set.
  const all = await query({ table: 'customers', action: 'select', select: 'id' });
  const ids = (all.json.data as { id: string }[]).map((r) => r.id);
  const upd = await query({
    table: 'customers',
    action: 'update',
    values: { phone: '9' },
    filters: [{ col: 'id', op: 'in', value: ids }, { col: 'phone', op: 'is', value: null }],
    returning: 'name',
  });
  assert.deepEqual(
    (upd.json.data as { name: string }[]).map((r) => r.name).sort(),
    ['A', 'C'],
  );

  const ordered = await query({ table: 'customers', action: 'select', select: 'name', order: [{ col: 'name', ascending: false }], limit: 2 });
  assert.deepEqual(ordered.json.data, [{ name: 'C' }, { name: 'B' }]);

  await query({ table: 'equipment', action: 'insert', values: [{ name: 'Mower' }, { name: 'Edger' }] });
  const e = await query({ table: 'equipment', action: 'select', select: 'id', filters: [{ col: 'name', op: 'eq', value: 'Mower' }], single: 'one' });
  const eId = (e.json.data as { id: string }).id;
  const del = await query({ table: 'equipment', action: 'delete', filters: [{ col: 'id', op: 'eq', value: eId }] });
  assert.deepEqual(del.json, { data: null });
  const left = await query({ table: 'equipment', action: 'select', count: 'exact', head: true });
  assert.equal(left.json.count, 1);
});

test('a delete with no id filter, or a filter that matches every row, is a 400 and deletes nothing', async () => {
  const { query } = await setup();
  await query({ table: 'equipment', action: 'insert', values: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] });
  const count = async () => (await query({ table: 'equipment', action: 'select', count: 'exact', head: true })).json.count;
  assert.equal(await count(), 3);

  const bodies: unknown[] = [
    { table: 'equipment', action: 'delete' },
    { table: 'equipment', action: 'delete', filters: [] },
    { table: 'equipment', action: 'delete', filters: [{ col: 'name', op: 'ilike', value: '%' }] },
    { table: 'equipment', action: 'delete', filters: [{ col: 'name', op: 'neq', value: 'zzz' }] },
    { table: 'equipment', action: 'delete', filters: [{ not: { col: 'name', op: 'eq', value: 'zzz' } }] },
    { table: 'equipment', action: 'delete', filters: [{ col: 'id', op: 'neq', value: '00000000-0000-0000-0000-000000000000' }] },
  ];
  for (const body of bodies) {
    const res = await query(body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(await count(), 3);
});

test('jsonb arrays store as JSON; text[] still binds as a Postgres array', async () => {
  const { query } = await setup();
  const items = [{ description: 'Mow', price: 40 }];
  const ins = await query({ table: 'quotes', action: 'insert', values: { items, discounts: [] }, returning: '*', single: 'one' });
  assert.equal(ins.status, 200, JSON.stringify(ins.json));
  assert.deepEqual((ins.json.data as { items: unknown }).items, items);
  const id = (ins.json.data as { id: string }).id;

  const back = await query({ table: 'quotes', action: 'select', select: 'items, discounts', filters: [{ col: 'id', op: 'eq', value: id }], single: 'one' });
  assert.deepEqual(back.json.data, { items, discounts: [] });

  const upd = await query({ table: 'quotes', action: 'update', values: { discounts: [{ pct: 10 }] }, filters: [{ col: 'id', op: 'eq', value: id }], returning: 'discounts' });
  assert.deepEqual(upd.json.data, [{ discounts: [{ pct: 10 }] }]);

  const def = await query({ table: 'quotes', action: 'insert', values: {}, returning: 'items', single: 'one' });
  assert.deepEqual(def.json.data, { items: [] });

  const cust = await query({ table: 'customers', action: 'insert', values: { name: 'T', tags: ['vip', 'weekly'] }, returning: 'tags', single: 'one' });
  assert.equal(cust.status, 200, JSON.stringify(cust.json));
  assert.deepEqual(cust.json.data, { tags: ['vip', 'weekly'] });
});

test('single one / maybe', async () => {
  const { query } = await setup();
  const none = { table: 'customers', action: 'select', filters: [{ col: 'name', op: 'eq', value: 'zzz' }] };
  const one = await query({ ...none, single: 'one' });
  assert.equal(one.status, 406);
  assert.equal(one.json.error?.code, 'PGRST116');
  assert.equal(typeof one.json.error?.message, 'string');
  assert.deepEqual(await query({ ...none, single: 'maybe' }), { status: 200, json: { data: null } });

  await query({ table: 'customers', action: 'insert', values: [{ name: 'A' }, { name: 'B' }] });
  for (const single of ['one', 'maybe']) {
    const two = await query({ table: 'customers', action: 'select', single });
    assert.equal(two.status, 406);
    assert.equal(two.json.error?.code, 'PGRST116');
  }
  const exact = await query({ table: 'customers', action: 'select', select: 'name', single: 'maybe', filters: [{ col: 'name', op: 'eq', value: 'B' }] });
  assert.deepEqual(exact, { status: 200, json: { data: { name: 'B' } } });
});

test('no cookie gives 401', async () => {
  const { query } = await setup();
  const res = await query({ table: 'customers', action: 'select' }, false);
  assert.equal(res.status, 401);
});

test('postgres errors become 400 with the sqlstate, no SQL', async () => {
  const { query } = await setup();
  const res = await query({ table: 'customers', action: 'insert', values: { phone: '1' } });
  assert.equal(res.status, 400);
  assert.equal(res.json.error?.code, '23502');
  assert.match(res.json.error?.message ?? '', /not-null/);
  assert.doesNotMatch(JSON.stringify(res.json), /insert into|\$1|stack/i);

  const badUuid = await query({ table: 'jobs', action: 'select', filters: [{ col: 'id', op: 'eq', value: 'nope' }] });
  assert.equal(badUuid.status, 400);
  assert.equal(badUuid.json.error?.code, '22P02');
});

test('app_users is UNKNOWN_TABLE even though it exists', async () => {
  const { query } = await setup();
  const res = await query({ table: 'app_users', action: 'select' });
  assert.equal(res.status, 400);
  assert.equal(res.json.error?.code, 'UNKNOWN_TABLE');
});

test('non-object body gives BAD_REQUEST', async () => {
  const { query } = await setup();
  for (const body of [[], 'x', 5, null]) {
    const res = await query(body);
    assert.equal(res.status, 400);
    assert.equal(res.json.error?.code, 'BAD_REQUEST');
  }
});

// A pg-shaped error, as node-postgres raises it.
const pgError = (code: string, message: string, severity = 'ERROR') => Object.assign(new Error(message), { code, severity });

async function stubServer(error: unknown) {
  const db: Db = { query: async () => Promise.reject(error) };
  const schema: Schema = { columns: { customers: new Set(['id', 'name']) }, jsonColumns: { customers: new Set() }, relations: {} };
  const app = createApp({
    db,
    config,
    resolveUser: async () => ({ id: 'u', email: EMAIL }),
    routes: (r) => registerQueryRoutes(r, { db, schema }),
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ table: 'customers', action: 'select' }),
  });
  return { status: res.status, text: await res.text() };
}

test('client-class SQLSTATEs (22, 23, 40, 42, P0) are 400 with the pg code and message', async () => {
  for (const [code, message] of [
    ['23502', 'null value in column "name" of relation "customers" violates not-null constraint'],
    ['22P02', 'invalid input syntax for type uuid: "nope"'],
    ['40001', 'could not serialize access due to concurrent update'],
    ['42703', 'column "x" does not exist'],
    ['P0001', 'raised by a trigger'],
  ]) {
    const res = await stubServer(pgError(code, message));
    assert.equal(res.status, 400, code);
    assert.deepEqual(JSON.parse(res.text), { error: { code, message } });
  }
});

test('other postgres errors are 503 DB_UNAVAILABLE, logged server-side, with no detail in the body', async () => {
  const logged = mock.method(console, 'error', () => {});
  try {
    const cases = [
      pgError('28P01', 'password authentication failed for user "railway_role"', 'FATAL'),
      pgError('08006', 'connection failure', 'FATAL'),
      pgError('53300', 'sorry, too many clients already', 'FATAL'),
      pgError('57P01', 'terminating connection due to administrator command', 'FATAL'),
      pgError('58030', 'could not write to file', 'ERROR'),
      pgError('XX000', 'internal error', 'ERROR'),
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' }),
      new Error('timeout exceeded when trying to connect'),
    ];
    for (const err of cases) {
      const res = await stubServer(err);
      assert.equal(res.status, 503, err.message);
      assert.deepEqual(JSON.parse(res.text), { error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable' } });
    }
    const auth = await stubServer(cases[0]);
    assert.doesNotMatch(auth.text, /railway_role|password|28P01/);
    assert.ok(logged.mock.calls.some((c) => c.arguments.some((a) => a === cases[0])), 'the real error is logged');
  } finally {
    logged.mock.restore();
  }
});

test('insert with onConflict ignore skips rows that hit a unique index, without an error (alc-h49)', async () => {
  const { db, query } = await setup();
  await db.query('create unique index jobs_status_date on jobs (status, scheduled_date)');
  const row = (status: string, scheduled_date: string) => ({ status, scheduled_date });
  const first = await query({ table: 'jobs', action: 'insert', values: [row('a', '2026-06-03'), row('a', '2026-06-10')], onConflict: 'ignore', returning: 'status, scheduled_date' });
  assert.equal(first.status, 200);
  assert.equal((first.json.data as unknown[]).length, 2);
  // one new row and one duplicate: the duplicate is skipped, the new row still lands
  const second = await query({ table: 'jobs', action: 'insert', values: [row('a', '2026-06-10'), row('a', '2026-06-17')], onConflict: 'ignore', returning: 'scheduled_date' });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json.data, [{ scheduled_date: '2026-06-17' }]);
  assert.equal((await db.query('select 1 from jobs')).rows.length, 3);
  // without the option the same duplicate is still rejected
  const plain = await query({ table: 'jobs', action: 'insert', values: row('a', '2026-06-03') });
  assert.equal(plain.status, 400);
  assert.equal(plain.json.error?.code, '23505');
});
