// alc-a66: jobs.cancel_reason records why a visit was cancelled ('paused' by a schedule pause,
// 'manual' by hand from JobDetail), so resuming a schedule can bring back only the visits its
// pause cancelled. Existing rows keep a null reason (null = cancelled before this column existed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { runMigrations } from '../src/migrate.ts';
import { wrapPglite } from './helpers.ts';
import type { Db } from '../src/db.ts';

const dir = new URL('../migrations/', import.meta.url);
const MIGRATION = '008_jobs_cancel_reason.sql';

async function dbBefore008() {
  const pg = new PGlite();
  const db = wrapPglite(pg);
  await runMigrations(db, dir, (f) => f < MIGRATION);
  return { pg, db };
}

async function seed(db: Db) {
  const one = async (sql: string, params: unknown[] = []) => (await db.query<{ id: string }>(sql, params)).rows[0].id;
  const customer = await one(`insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`);
  const schedule = await one(
    `insert into recurring_schedules (customer_id, service_type, frequency, start_date, last_generated_date)
     values ($1, 'mowing', 'weekly', '2026-11-04', '2026-12-30') returning id`,
    [customer],
  );
  const job = (date: string, status: string, sched: string | null, notes: string | null) =>
    one(
      `insert into jobs (customer_id, service_type, scheduled_date, status, recurring_schedule_id, notes)
       values ($1, 'mowing', $2, $3, $4, $5) returning id`,
      [customer, date, status, sched, notes],
    );
  await job('2026-11-25', 'completed', schedule, null);
  await job('2026-12-02', 'scheduled', schedule, 'Gate code 1234');
  await job('2026-12-09', 'cancelled', schedule, 'Gate code 1234'); // cancelled before 008: no reason known
  await job('2026-12-16', 'cancelled', schedule, 'Skipped: Vacation');
  await job('2026-12-10', 'in_progress', null, null); // a one-off job
  return { customer, schedule };
}

const allJobs = async (db: Db) => (await db.query<Record<string, unknown>>('select * from jobs order by scheduled_date, id')).rows;

test('acceptance 1: migration 008 adds jobs.cancel_reason as a nullable text column with no default', async () => {
  const { pg, db } = await dbBefore008();
  await seed(db);
  assert.deepEqual(await runMigrations(db, dir, (f) => f <= MIGRATION), [MIGRATION]);

  const { rows } = await db.query<{ data_type: string; is_nullable: string; column_default: string | null }>(
    `select data_type, is_nullable, column_default from information_schema.columns
     where table_schema = 'public' and table_name = 'jobs' and column_name = 'cancel_reason'`,
  );
  assert.deepEqual(rows, [{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
  await pg.close();
});

test('acceptance 1: migration 008 leaves every existing row untouched (cancel_reason null, every other column the same)', async () => {
  const { pg, db } = await dbBefore008();
  await seed(db);
  const before = await allJobs(db);
  assert.equal(before.length, 5);
  const otherTables = async () => ({
    customers: (await db.query('select * from customers order by id')).rows,
    schedules: (await db.query('select * from recurring_schedules order by id')).rows,
  });
  const othersBefore = await otherTables();

  await runMigrations(db, dir, (f) => f <= MIGRATION);

  const after = await allJobs(db);
  assert.equal(after.length, before.length);
  after.forEach((row, i) => {
    const { cancel_reason, ...rest } = row;
    assert.equal(cancel_reason, null, `row ${i} gets a null reason`);
    assert.deepEqual(rest, before[i], `row ${i} is otherwise unchanged`);
  });
  assert.deepEqual(await otherTables(), othersBefore);
  await pg.close();
});

test("cancel_reason takes 'paused', 'manual' or null, and refuses anything else", async () => {
  const { pg, db } = await dbBefore008();
  const { customer, schedule } = await seed(db);
  await runMigrations(db, dir, (f) => f <= MIGRATION);
  const insert = (date: string, reason: string | null) =>
    db.query(
      `insert into jobs (customer_id, service_type, scheduled_date, status, recurring_schedule_id, cancel_reason)
       values ($1, 'mowing', $2, 'cancelled', $3, $4)`,
      [customer, date, schedule, reason],
    );
  await insert('2027-01-06', 'paused');
  await insert('2027-01-13', 'manual');
  await insert('2027-01-20', null);
  await assert.rejects(insert('2027-01-27', 'archived'), (e: unknown) => (e as { code?: string }).code === '23514');
  // a new row that does not name the column gets null
  await db.query(`insert into jobs (customer_id, service_type, scheduled_date) values ($1, 'mowing', '2027-02-03')`, [customer]);
  const { rows } = await db.query<{ cancel_reason: string | null }>(`select cancel_reason from jobs where scheduled_date = '2027-02-03'`);
  assert.deepEqual(rows, [{ cancel_reason: null }]);
  await pg.close();
});
