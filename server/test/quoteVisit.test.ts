import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from './helpers.ts';

async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

const insertJob = (jobType: string) =>
  `insert into jobs (customer_id, service_type, scheduled_date, job_type) values ($1, 'mow', '2026-01-01', '${jobType}') returning id`;

test('a quote visit can be saved with no customer (a prospect)', async () => {
  const db = await createTestDb({ business: true });
  const r = await db.query<{ id: string }>(insertJob('quote_visit'), [null]);
  assert.equal(r.rows.length, 1);
  await db.close();
});

test('a service job with no customer is rejected by the check constraint', async () => {
  const db = await createTestDb({ business: true });
  assert.equal(await sqlState(db.query(insertJob('service'), [null])), '23514');
  await db.close();
});

test('a service job with a customer still inserts', async () => {
  const db = await createTestDb({ business: true });
  const c = await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`,
  );
  const r = await db.query<{ id: string }>(insertJob('service'), [c.rows[0].id]);
  assert.equal(r.rows.length, 1);
  await db.close();
});

test('the empty string is still not a valid customer_id', async () => {
  const db = await createTestDb({ business: true });
  assert.equal(await sqlState(db.query(insertJob('quote_visit'), [''])), '22P02');
  await db.close();
});

test('the migration runs unchanged over existing service jobs and a quote visit that has a customer', async () => {
  const db = await createTestDb({ business: true });
  const c = await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`,
  );
  await db.query(insertJob('service'), [c.rows[0].id]);
  await db.query(insertJob('quote_visit'), [c.rows[0].id]);
  const n = await db.query<{ n: number }>(`select count(*)::int as n from jobs`);
  assert.equal(n.rows[0].n, 2);
  await db.close();
});
