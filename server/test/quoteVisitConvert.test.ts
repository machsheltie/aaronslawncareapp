// alc-34e: "Won — Add to Schedule" turns a quote visit into a customer and a service job in one
// request. POST /api/quote-visits/:id/convert creates the customer, creates the job and closes the
// quote visit in one transaction, so a failure part-way leaves nothing behind, and a retry (or a
// double tap) returns the first result instead of a second customer.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import type { Db, TxDb } from '../src/db.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { registerQuoteVisitRoutes } from '../src/quoteVisits/routes.ts';
import { QUERYABLE_TABLES, loadSchema } from '../src/query/schema.ts';
import { createTestDb } from './helpers.ts';

const ORIGIN = 'https://app.example';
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

const config: Config = {
  databaseUrl: 'x',
  appOrigin: ORIGIN,
  port: 0,
  cookieSecure: true,
  netlifyProxySecret: null,
  storage: null,
  photoLinkSecret: null,
  stripe: null,
};

// failJobInsert: the route's INSERT INTO jobs throws inside the transaction, after the customer
// insert went through (a dropped connection, a constraint the request could not know about).
async function setup(opts: { failJobInsert?: boolean | Error; interleaved?: boolean } = {}) {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  await db.query('insert into app_users (email, password_hash) values ($1, $2)', [EMAIL, await hashPassword(PASSWORD)]);
  const failing = (tx: Db): Db => ({
    async query<R>(text: string, params?: unknown[]) {
      if (opts.failJobInsert && /^\s*insert into jobs/i.test(text)) {
        throw opts.failJobInsert instanceof Error ? opts.failJobInsert : new Error('connection terminated unexpectedly');
      }
      return tx.query<R>(text, params);
    },
  });
  const routeDb: TxDb = {
    query: (text, params) => db.query(text, params),
    transaction: opts.interleaved ? interleavedTransaction(db) : (fn) => db.transaction((tx) => fn(failing(tx))),
  };
  const server = http.createServer(
    createApp({
      db,
      config,
      resolveUser: (token) => getSessionUser(db, token, new Date()),
      routes: (r) => {
        registerAuthRoutes(r, { db, config });
        registerQuoteVisitRoutes(r, { db: routeDb });
      },
    }),
  );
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

  const convert = async (id: string, body: unknown, init: { auth?: boolean; origin?: string | null } = {}) => {
    const origin = init.origin === undefined ? ORIGIN : init.origin;
    const res = await fetch(`${base}/api/quote-visits/${id}/convert`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(origin === null ? {} : { origin }),
        ...(init.auth === false ? {} : { cookie }),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };
  return { db, convert };
}

// alc-2da: PGlite is one connection, so its transactions queue up and can never overlap; that hides
// a missing row lock. This stand-in lets two transactions run at once, as two Railway Postgres
// connections would: every query yields to the other transaction, and `select ... for update`
// takes a per-row lock (keyed by its first parameter, the row id) that is held until the
// transaction ends, exactly what Postgres does. No ROLLBACK is emulated; these tests only commit.
// Without the `for update`, both transactions read "not converted" and both insert a customer.
function interleavedTransaction(db: Db): TxDb['transaction'] {
  const locks = new Map<string, Promise<void>>();
  return async (fn) => {
    const held: Array<() => void> = [];
    const tx: Db = {
      async query<R>(text: string, params?: unknown[]) {
        await new Promise((res) => setImmediate(res));
        if (/for update/i.test(text)) {
          const key = String(params?.[0]);
          while (locks.has(key)) await locks.get(key);
          let release!: () => void;
          locks.set(key, new Promise<void>((res) => (release = res)));
          held.push(() => {
            locks.delete(key);
            release();
          });
        }
        const out = await db.query<R>(text, params);
        await new Promise((res) => setImmediate(res));
        return out;
      },
    };
    try {
      return await fn(tx);
    } finally {
      for (const release of held) release();
    }
  };
}

type TestDb = Awaited<ReturnType<typeof setup>>['db'];

async function insertQuoteVisit(db: TestDb, extra: { status?: string; job_type?: string; deleted?: boolean } = {}) {
  const customerId = extra.job_type && extra.job_type !== 'quote_visit' ? await insertCustomer(db) : null;
  const { rows } = await db.query<{ id: string }>(
    `insert into jobs (customer_id, service_type, scheduled_date, job_type, status, notes, customer_instructions, deleted_at)
     values ($1, 'mowing', '2026-12-02', $2, $3, 'Prospect: Pat Lee | 502-555-0100', '9 Elm St', $4) returning id`,
    [customerId, extra.job_type ?? 'quote_visit', extra.status ?? 'in_progress', extra.deleted ? new Date().toISOString() : null],
  );
  return rows[0].id;
}

async function insertCustomer(db: TestDb) {
  const { rows } = await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Existing', '502-555-0199', '1 Main St') returning id`,
  );
  return rows[0].id;
}

const body = (job: Record<string, unknown> = {}, customer: Record<string, unknown> = {}) => ({
  customer: {
    name: 'Pat Lee',
    phone: '502-555-0100',
    property_address: '9 Elm St',
    property_city: 'Louisville',
    property_state: 'KY',
    property_zip: '',
    email: null,
    property_size: 'medium',
    ...customer,
  },
  job: { service_type: 'mowing', scheduled_date: '2026-12-09', estimated_price: 45, notes: null, ...job },
});

const count = async (db: TestDb, sql: string, params: unknown[] = []) =>
  (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0].n;

async function visitRow(db: TestDb, id: string) {
  const { rows } = await db.query<Record<string, any>>('select * from jobs where id = $1', [id]);
  return rows[0];
}

// --- 1. one request, one customer, one job, the visit closed ---------------------------------

test('a convert creates exactly one customer and one service job, and completes the quote visit with converted_customer_id', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);

  const r = await convert(visitId, body());
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const { customer, job } = r.json.data;

  assert.equal(await count(db, 'customers'), 1);
  const c = (await db.query<Record<string, any>>('select * from customers')).rows[0];
  assert.equal(c.id, customer.id);
  assert.equal(c.name, 'Pat Lee');
  assert.equal(c.phone, '502-555-0100');
  assert.equal(c.property_address, '9 Elm St');
  assert.equal(c.property_size, 'medium');

  assert.equal(await count(db, `jobs where job_type <> 'quote_visit'`), 1);
  const j = (await db.query<Record<string, any>>(`select * from jobs where job_type <> 'quote_visit'`)).rows[0];
  assert.equal(j.id, job.id);
  assert.equal(j.customer_id, customer.id);
  assert.equal(j.job_type, 'service');
  assert.equal(j.status, 'scheduled');
  assert.equal(j.service_type, 'mowing');
  assert.equal(j.scheduled_date, '2026-12-09');
  assert.equal(j.estimated_price, 45);

  const visit = await visitRow(db, visitId);
  assert.equal(visit.status, 'completed');
  assert.equal(visit.converted_customer_id, customer.id);
  assert.equal(visit.converted_job_id, job.id);
  assert.ok(visit.actual_end_time, 'the visit gets an end time, as Done gives it');
});

test('a quote visit that is still scheduled (not started) converts too', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db, { status: 'scheduled' });
  const r = await convert(visitId, body());
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await visitRow(db, visitId)).status, 'completed');
});

// --- 2. a retry returns the first result ------------------------------------------------------

test('the same convert sent twice yields one customer and one job, and the second reply returns the same ids', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);

  const first = await convert(visitId, body());
  const second = await convert(visitId, body());
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.data.customer.id, first.json.data.customer.id);
  assert.equal(second.json.data.job.id, first.json.data.job.id);
  assert.equal(await count(db, 'customers'), 1);
  assert.equal(await count(db, `jobs where job_type <> 'quote_visit'`), 1);
});

test('a retry with edited fields still returns the first result and changes nothing', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  const first = await convert(visitId, body());
  const second = await convert(visitId, body({ service_type: 'edging' }, { name: 'Someone Else' }));
  assert.equal(second.status, 200);
  assert.equal(second.json.data.customer.id, first.json.data.customer.id);
  assert.equal(second.json.data.customer.name, 'Pat Lee');
  assert.equal(second.json.data.job.service_type, 'mowing');
  assert.equal(await count(db, 'customers'), 1);
});

test('two converts sent at once (a double tap) still make one customer and one job', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  const [a, b] = await Promise.all([convert(visitId, body()), convert(visitId, body())]);
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(b.status, 200, JSON.stringify(b.json));
  assert.equal(a.json.data.customer.id, b.json.data.customer.id);
  assert.equal(a.json.data.job.id, b.json.data.job.id);
  assert.equal(await count(db, 'customers'), 1);
  assert.equal(await count(db, `jobs where job_type <> 'quote_visit'`), 1);
});

// --- 3. a failure part-way rolls everything back ----------------------------------------------

async function assertUntouched(db: TestDb, visitId: string, status = 'in_progress') {
  assert.equal(await count(db, 'customers'), 0, 'no customer row is left behind');
  assert.equal(await count(db, 'jobs'), 1, 'only the quote visit exists');
  const visit = await visitRow(db, visitId);
  assert.equal(visit.status, status);
  assert.equal(visit.converted_customer_id, null);
  assert.equal(visit.converted_job_id, null);
  assert.equal(visit.actual_end_time, null);
}

test('when the job insert fails the transaction rolls back: no customer, the visit keeps its status', async () => {
  const { db, convert } = await setup({ failJobInsert: true });
  const visitId = await insertQuoteVisit(db);
  const r = await convert(visitId, body());
  assert.ok(r.status >= 500, `expected a server error, got ${r.status}`);
  await assertUntouched(db, visitId);
});

test('a job the database rejects (an impossible date) rolls the customer back and answers 400', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  const r = await convert(visitId, body({ scheduled_date: '2026-02-30' }));
  assert.equal(r.status, 400, JSON.stringify(r.json));
  await assertUntouched(db, visitId);
});

test('a job the database rejects (a price too large for the column) rolls the customer back', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db, { status: 'scheduled' });
  const r = await convert(visitId, body({ estimated_price: 1e12 }));
  assert.equal(r.status, 400, JSON.stringify(r.json));
  await assertUntouched(db, visitId, 'scheduled');
});

test('after a failed convert, a corrected retry makes exactly one customer', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  assert.equal((await convert(visitId, body({ scheduled_date: '2026-02-30' }))).status, 400);
  const r = await convert(visitId, body());
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(await count(db, 'customers'), 1);
});

test('a request with an invalid service_type is refused before anything is written', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  for (const service_type of ['', '   ', 42, null]) {
    const r = await convert(visitId, body({ service_type }));
    assert.equal(r.status, 400, `service_type ${JSON.stringify(service_type)}: ${JSON.stringify(r.json)}`);
  }
  await assertUntouched(db, visitId);
});

test('missing customer fields are refused with 400 and nothing is written', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  for (const bad of [{ name: '' }, { phone: '  ' }, { property_address: undefined }, { property_size: 'huge' }]) {
    const r = await convert(visitId, body({}, bad));
    assert.equal(r.status, 400, `${JSON.stringify(bad)}: ${JSON.stringify(r.json)}`);
  }
  assert.equal((await convert(visitId, { customer: null, job: null })).status, 400);
  assert.equal((await convert(visitId, body({ scheduled_date: 'next week' }))).status, 400);
  assert.equal((await convert(visitId, body({ estimated_price: 'free' }))).status, 400);
  await assertUntouched(db, visitId);
});

// --- 4. who may call it, and on what ----------------------------------------------------------

test('an unauthenticated request gets 401 and writes nothing', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  const r = await convert(visitId, body(), { auth: false });
  assert.equal(r.status, 401);
  await assertUntouched(db, visitId);
});

test('converting a job whose job_type is not quote_visit gets 400 and writes nothing', async () => {
  const { db, convert } = await setup();
  const jobId = await insertQuoteVisit(db, { job_type: 'service' });
  const r = await convert(jobId, body());
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(await count(db, 'customers'), 1, 'only the service job’s own customer');
  assert.equal(await count(db, 'jobs'), 1);
  assert.equal((await visitRow(db, jobId)).status, 'in_progress');
});

test('a request from another Origin gets 403', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  assert.equal((await convert(visitId, body(), { origin: 'https://evil.example' })).status, 403);
  assert.equal((await convert(visitId, body(), { origin: null })).status, 403);
  await assertUntouched(db, visitId);
});

test('an unknown, malformed or deleted quote visit gets 404', async () => {
  const { db, convert } = await setup();
  assert.equal((await convert('00000000-0000-4000-8000-000000000000', body())).status, 404);
  assert.equal((await convert('not-a-uuid', body())).status, 404);
  const deleted = await insertQuoteVisit(db, { deleted: true });
  assert.equal((await convert(deleted, body())).status, 404);
  assert.equal(await count(db, 'customers'), 0);
});

test('a quote visit that was cancelled, or closed without converting, gets 409 and writes nothing', async () => {
  const { db, convert } = await setup();
  for (const status of ['cancelled', 'completed']) {
    const id = await insertQuoteVisit(db, { status });
    const r = await convert(id, body());
    assert.equal(r.status, 409, `${status}: ${JSON.stringify(r.json)}`);
    assert.equal((await visitRow(db, id)).status, status);
  }
  assert.equal(await count(db, 'customers'), 0);
});

// --- the migration ----------------------------------------------------------------------------

test('converted_customer_id is set to null when that customer row is deleted', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  const r = await convert(visitId, body());
  await db.query('delete from jobs where id = $1', [r.json.data.job.id]);
  await db.query('delete from customers where id = $1', [r.json.data.customer.id]);
  const visit = await visitRow(db, visitId);
  assert.equal(visit.converted_customer_id, null);
  assert.equal(visit.converted_job_id, null);
});

test('the new links do not change the jobs <-> customers embeds /api/query uses (customer_id stays the relation)', async () => {
  const db = await createTestDb({ business: true });
  dbs.push(db);
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  assert.deepEqual(schema.relations.jobs.customers, { kind: 'one', table: 'customers', localCol: 'customer_id', foreignCol: 'id' });
  assert.deepEqual(schema.relations.customers.jobs, { kind: 'many', table: 'jobs', localCol: 'id', foreignCol: 'customer_id' });
});

// --- 4. alc-5gy: retries and lock failures ----------------------------------------------------

test('alc-5gy: a retry whose body is invalid (a field cleared) still returns the first result, not a 400', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  const first = await convert(visitId, body());
  assert.equal(first.status, 200, JSON.stringify(first.json));

  const retry = await convert(visitId, body({ scheduled_date: 'next week' }, { name: '' }));
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
  assert.equal(retry.json.data.customer.id, first.json.data.customer.id);
  assert.equal(retry.json.data.job.id, first.json.data.job.id);
  assert.equal(await count(db, 'customers'), 1);
});

test('alc-5gy: an invalid body on a first convert is still a 400 and writes nothing', async () => {
  const { db, convert } = await setup();
  const visitId = await insertQuoteVisit(db);
  const r = await convert(visitId, body({}, { name: '' }));
  assert.equal(r.status, 400, JSON.stringify(r.json));
  await assertUntouched(db, visitId);
});

const pgError = (code: string, message: string) => Object.assign(new Error(message), { code, severity: 'ERROR' });

test('alc-5gy: a deadlock or serialization failure answers 503 (retry later), not 400, and rolls back', async () => {
  for (const [code, message] of [['40P01', 'deadlock detected'], ['40001', 'could not serialize access']] as const) {
    const { db, convert } = await setup({ failJobInsert: pgError(code, message) });
    const visitId = await insertQuoteVisit(db);
    const r = await convert(visitId, body());
    assert.equal(r.status, 503, `${code}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error.code, 'DB_UNAVAILABLE');
    await assertUntouched(db, visitId);
  }
});

test('alc-5gy: a value the database refuses (class 22 data exception) is still a 400', async () => {
  const { db, convert } = await setup({ failJobInsert: pgError('22003', 'numeric field overflow') });
  const visitId = await insertQuoteVisit(db);
  const r = await convert(visitId, body());
  assert.equal(r.status, 400, JSON.stringify(r.json));
  await assertUntouched(db, visitId);
});

// --- alc-2da: two connections at once ---------------------------------------------------------

test('alc-2da: two converts on two overlapping connections make one customer and one job (the row lock serializes them)', async () => {
  const { db, convert } = await setup({ interleaved: true });
  const visitId = await insertQuoteVisit(db);

  const [a, b] = await Promise.all([convert(visitId, body()), convert(visitId, body())]);

  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(b.status, 200, JSON.stringify(b.json));
  assert.equal(a.json.data.customer.id, b.json.data.customer.id, 'the loser gets the winner customer, not a new one');
  assert.equal(a.json.data.job.id, b.json.data.job.id);
  assert.equal(await count(db, 'customers'), 1);
  assert.equal(await count(db, "jobs where job_type = 'service'"), 1);
});
