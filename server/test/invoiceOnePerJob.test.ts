import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { runMigrations } from '../src/migrate.ts';
import { wrapPglite } from './helpers.ts';
import type { Db } from '../src/db.ts';

// alc-lwo: one job has at most one live (not deleted) invoice, guaranteed by the database.

const dir = new URL('../migrations/', import.meta.url);
const ONE_PER_JOB = '007_invoice_one_live_per_job.sql';

async function dbBefore() {
  const pg = new PGlite();
  const db = wrapPglite(pg);
  await runMigrations(db, dir, (f) => f < ONE_PER_JOB);
  return { pg, db };
}

async function seed(db: Db) {
  const cust = await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`,
  );
  const customerId = cust.rows[0].id;
  const job = async () =>
    (
      await db.query<{ id: string }>(
        `insert into jobs (customer_id, service_type, scheduled_date) values ($1, 'mowing', '2026-12-01') returning id`,
        [customerId],
      )
    ).rows[0].id;
  return { customerId, jobA: await job(), jobB: await job() };
}

let n = 0;
const addInvoice = (db: Db, customerId: string, jobId: string | null, extra: { deleted?: boolean; status?: string } = {}) =>
  db.query<{ id: string }>(
    `insert into invoices (customer_id, job_id, invoice_number, due_date, subtotal, total, payment_status, deleted_at)
     values ($1, $2, $3, '2026-12-08', 10, 10, $4, $5) returning id`,
    [customerId, jobId, `T-${++n}`, extra.status ?? 'unpaid', extra.deleted ? new Date().toISOString() : null],
  );

const isOnePerJobViolation = (e: unknown) =>
  (e as { code?: string }).code === '23505' && /invoices_one_live_per_job/.test((e as Error).message);

test('migration 007: a second live invoice for the same job fails; deleted and job-less invoices are free', async () => {
  const { pg, db } = await dbBefore();
  const { customerId, jobA, jobB } = await seed(db);
  await addInvoice(db, customerId, jobA, { deleted: true }); // a deleted (voided) invoice from before
  assert.deepEqual(await runMigrations(db, dir, (f) => f <= ONE_PER_JOB), [ONE_PER_JOB]);

  await addInvoice(db, customerId, jobA);
  await assert.rejects(addInvoice(db, customerId, jobA), isOnePerJobViolation);
  // paid counts as live too: a paid job is still invoiced
  await assert.rejects(addInvoice(db, customerId, jobA, { status: 'paid' }), isOnePerJobViolation);
  // another job, a deleted row for the same job, and invoices with no job are all fine
  await addInvoice(db, customerId, jobB);
  await addInvoice(db, customerId, jobA, { deleted: true });
  await addInvoice(db, customerId, null);
  await addInvoice(db, customerId, null);
  // un-deleting a second invoice for the job is refused as well
  const { rows } = await db.query<{ id: string }>('select id from invoices where job_id = $1 and deleted_at is not null limit 1', [jobA]);
  await assert.rejects(db.query('update invoices set deleted_at = null where id = $1', [rows[0].id]), isOnePerJobViolation);
  await pg.close();
});

test('migration 007 with existing duplicate live invoices fails, lists them and changes nothing', async () => {
  const { pg, db } = await dbBefore();
  const { customerId, jobA, jobB } = await seed(db);
  const a1 = (await addInvoice(db, customerId, jobA, { status: 'paid' })).rows[0].id;
  const a2 = (await addInvoice(db, customerId, jobA)).rows[0].id;
  await addInvoice(db, customerId, jobB);
  await addInvoice(db, customerId, jobB, { deleted: true }); // deleted: not a duplicate

  let message = '';
  await assert.rejects(runMigrations(db, dir), (e: Error) => {
    message = e.message;
    return true;
  });
  assert.match(message, /1 job\(s\)/);
  assert.ok(message.includes(jobA) && message.includes(a1) && message.includes(a2), 'names the job and both invoices');
  assert.ok(!message.includes(jobB), 'does not list a job with one live invoice');
  assert.match(message, /paid/, 'shows the payment status so a person can decide');

  assert.equal((await db.query<{ n: number }>('select count(*)::int as n from invoices')).rows[0].n, 4);
  assert.equal((await db.query('select 1 from schema_migrations where name = $1', [ONE_PER_JOB])).rows.length, 0);
  assert.equal(
    (await db.query(`select 1 from pg_indexes where tablename = 'invoices' and indexname = 'invoices_one_live_per_job'`)).rows.length,
    0,
  );
  await pg.close();
});
