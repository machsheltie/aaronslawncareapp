import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { runMigrations } from '../src/migrate.ts';
import { wrapPglite } from './helpers.ts';
import type { Db } from '../src/db.ts';

const dir = new URL('../migrations/', import.meta.url);
const UNIQUE = '004_jobs_unique_schedule_date.sql';

async function dbBeforeUnique() {
  const pg = new PGlite();
  const db = wrapPglite(pg);
  await runMigrations(db, dir, (f) => f < UNIQUE);
  return { pg, db };
}

async function seed(db: Db) {
  const cust = await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`,
  );
  const sch = await db.query<{ id: string }>(
    `insert into recurring_schedules (customer_id, service_type, frequency, start_date) values ($1, 'mowing', 'weekly', '2026-06-03') returning id`,
    [cust.rows[0].id],
  );
  return { customerId: cust.rows[0].id, scheduleId: sch.rows[0].id };
}

const addJob = (db: Db, customerId: string, scheduleId: string | null, date: string, status = 'scheduled') =>
  db.query(
    `insert into jobs (customer_id, service_type, scheduled_date, recurring_schedule_id, status) values ($1, 'mowing', $2, $3, $4)`,
    [customerId, date, scheduleId, status],
  );

const isUniqueViolation = (e: unknown) => (e as { code?: string }).code === '23505';

test('migration makes (recurring_schedule_id, scheduled_date) unique and leaves one-off jobs alone', async () => {
  const { pg, db } = await dbBeforeUnique();
  const { customerId, scheduleId } = await seed(db);
  await addJob(db, customerId, scheduleId, '2026-06-03'); // a pre-existing, unique row
  // Up to and including UNIQUE only: later migrations (e.g. 006) are not part of this step.
  assert.deepEqual(await runMigrations(db, dir, (f) => f <= UNIQUE), [UNIQUE]);

  await assert.rejects(addJob(db, customerId, scheduleId, '2026-06-03'), isUniqueViolation);
  // a cancelled job still holds its slot, so that visit can never be generated a second time
  await addJob(db, customerId, scheduleId, '2026-06-10', 'cancelled');
  await assert.rejects(addJob(db, customerId, scheduleId, '2026-06-10'), isUniqueViolation);
  // another date is fine; jobs with no schedule (one-off jobs) may share a date freely
  await addJob(db, customerId, scheduleId, '2026-06-17');
  await addJob(db, customerId, null, '2026-06-03');
  await addJob(db, customerId, null, '2026-06-03');
  await pg.close();
});

test('on conflict do nothing: two concurrent generations produce one set of jobs', async () => {
  const { pg, db } = await dbBeforeUnique();
  const { customerId, scheduleId } = await seed(db);
  await runMigrations(db, dir);
  const dates = ['2026-06-03', '2026-06-10', '2026-06-17', '2026-06-24'];
  const insertAll = () =>
    db.query(
      `insert into jobs (customer_id, service_type, scheduled_date, recurring_schedule_id)
       select $1::uuid, 'mowing', d::date, $2::uuid from unnest($3::text[]) as d on conflict do nothing returning id`,
      [customerId, scheduleId, dates],
    );
  const [a, b] = await Promise.all([insertAll(), insertAll()]);
  assert.equal(a.rows.length + b.rows.length, dates.length);
  const { rows } = await db.query<{ n: number }>('select count(*)::int as n from jobs where recurring_schedule_id = $1', [scheduleId]);
  assert.equal(rows[0].n, 4);
  await pg.close();
});

test('migration with existing duplicates fails, lists them and deletes nothing', async () => {
  const { pg, db } = await dbBeforeUnique();
  const { customerId, scheduleId } = await seed(db);
  await addJob(db, customerId, scheduleId, '2026-06-03');
  await addJob(db, customerId, scheduleId, '2026-06-03');
  await addJob(db, customerId, scheduleId, '2026-06-10', 'cancelled');
  await addJob(db, customerId, scheduleId, '2026-06-10');
  await addJob(db, customerId, scheduleId, '2026-06-17'); // not a duplicate

  let message = '';
  await assert.rejects(runMigrations(db, dir), (e: Error) => {
    message = e.message;
    return true;
  });
  assert.match(message, /2 duplicate/i);
  assert.ok(message.includes(scheduleId), 'names the schedule');
  assert.ok(message.includes('2026-06-03') && message.includes('2026-06-10'), 'names both dates');
  assert.ok(!message.includes('2026-06-17'), 'does not list the non-duplicate');
  assert.match(message, /cancelled/, 'shows the job statuses so the orchestrator can decide');

  // nothing deleted or changed, the migration is not recorded, and no index is left behind
  assert.equal((await db.query<{ n: number }>('select count(*)::int as n from jobs')).rows[0].n, 5);
  assert.equal((await db.query('select 1 from schema_migrations where name = $1', [UNIQUE])).rows.length, 0);
  assert.equal(
    (await db.query(`select 1 from pg_indexes where tablename = 'jobs' and indexname = 'jobs_recurring_schedule_date_key'`)).rows.length,
    0,
  );
  await pg.close();
});
