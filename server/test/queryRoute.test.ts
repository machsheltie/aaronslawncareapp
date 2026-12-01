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

const ORIGIN = 'https://app.example';
const config = { databaseUrl: 'x', appOrigin: ORIGIN, port: 0, cookieSecure: true, trustedProxyHops: 1 };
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
    create table jobs (id uuid primary key default gen_random_uuid(), customer_id uuid references customers(id), status text, meta jsonb);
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

test('mutations without returning give data null; filters, in, count', async () => {
  const { query } = await setup();
  const ins = await query({ table: 'customers', action: 'insert', values: [{ name: 'A' }, { name: 'B', phone: '1' }, { name: 'C' }] });
  assert.deepEqual(ins, { status: 200, json: { data: null } });

  const count = await query({ table: 'customers', action: 'select', count: 'exact', head: true, filters: [{ col: 'name', op: 'in', value: ['A', 'B'] }] });
  assert.deepEqual(count, { status: 200, json: { data: null, count: 2 } });

  const upd = await query({ table: 'customers', action: 'update', values: { phone: '9' }, filters: [{ col: 'phone', op: 'is', value: null }], returning: 'name' });
  assert.deepEqual(
    (upd.json.data as { name: string }[]).map((r) => r.name).sort(),
    ['A', 'C'],
  );

  const ordered = await query({ table: 'customers', action: 'select', select: 'name', order: [{ col: 'name', ascending: false }], limit: 2 });
  assert.deepEqual(ordered.json.data, [{ name: 'C' }, { name: 'B' }]);

  const del = await query({ table: 'customers', action: 'delete', filters: [{ col: 'name', op: 'ilike', value: 'a' }] });
  assert.deepEqual(del.json, { data: null });
  const left = await query({ table: 'customers', action: 'select', count: 'exact', head: true });
  assert.equal(left.json.count, 2);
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
