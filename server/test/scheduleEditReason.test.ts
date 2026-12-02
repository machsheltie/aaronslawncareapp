// alc-d50: migration 010 lets jobs.cancel_reason be 'schedule_edit': a visit cancelled because a
// schedule edit (frequency, start date, end date) took its date out of the pattern. An edit that
// puts the date back brings it back; it is never mixed up with 'manual' or 'paused'. The change
// only widens the check, so every existing row still passes and no row is rewritten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { runMigrations } from '../src/migrate.ts';
import { wrapPglite } from './helpers.ts';

const dir = new URL('../migrations/', import.meta.url);
const MIGRATION = '010_jobs_cancel_reason_schedule_edit.sql';

async function setup(upTo: (f: string) => boolean) {
  const pg = new PGlite();
  const db = wrapPglite(pg);
  await runMigrations(db, dir, upTo);
  return { pg, db };
}

const seed = async (db: ReturnType<typeof wrapPglite>) => {
  const customer = (await db.query<{ id: string }>(`insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`)).rows[0].id;
  const insert = (date: string, reason: string | null) =>
    db.query(
      `insert into jobs (customer_id, service_type, scheduled_date, status, cancel_reason) values ($1, 'mowing', $2, 'cancelled', $3)`,
      [customer, date, reason],
    );
  return { insert };
};

test("before 010, 'schedule_edit' is refused; after it, it is accepted beside paused, manual and null, and anything else is still refused", async () => {
  const before = await setup((f) => f < MIGRATION);
  const s = await seed(before.db);
  await assert.rejects(s.insert('2027-01-06', 'schedule_edit'), (e: unknown) => (e as { code?: string }).code === '23514');
  await s.insert('2027-01-13', 'paused');
  await s.insert('2027-01-20', 'manual');
  await s.insert('2027-01-27', null);
  const rowsBefore = (await before.db.query('select * from jobs order by scheduled_date')).rows;

  await runMigrations(before.db, dir, (f) => f <= MIGRATION);
  assert.deepEqual((await before.db.query('select * from jobs order by scheduled_date')).rows, rowsBefore, 'no existing row is changed');
  await s.insert('2027-02-03', 'schedule_edit');
  await assert.rejects(s.insert('2027-02-10', 'archived'), (e: unknown) => (e as { code?: string }).code === '23514');
  await before.pg.close();
});
