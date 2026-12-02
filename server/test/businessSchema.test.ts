import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from './helpers.ts';
import { QUERYABLE_TABLES, loadSchema } from '../src/query/schema.ts';


async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

async function insertCustomer(db: Awaited<ReturnType<typeof createTestDb>>) {
  const r = await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Ann', '555', '1 Main St') returning id`,
  );
  return r.rows[0].id;
}

test('business migration creates every queryable table plus reviews', async () => {
  const db = await createTestDb({ business: true });
  const schema = await loadSchema(db, [...QUERYABLE_TABLES, 'reviews']);
  for (const t of [...QUERYABLE_TABLES, 'reviews']) assert.ok(schema.columns[t], t);
  assert.equal(QUERYABLE_TABLES.length, 16);
  await db.close();
});

test('customers columns and relations come from the dump', async () => {
  const db = await createTestDb({ business: true });
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  assert.ok(schema.columns.customers.has('property_location'));
  assert.ok(schema.columns.customers.has('stripe_customer_id'));
  const r = await db.query<{ data_type: string }>(
    `select data_type from information_schema.columns where table_name = 'customers' and column_name = 'property_location'`,
  );
  assert.equal(r.rows[0].data_type, 'text');
  assert.deepEqual(schema.relations.jobs.customers, {
    kind: 'one',
    table: 'customers',
    localCol: 'customer_id',
    foreignCol: 'id',
  });
  assert.equal(schema.relations.equipment.maintenance_log.kind, 'many');
  await db.close();
});

test('updated_at trigger fires on update', async () => {
  const db = await createTestDb({ business: true });
  const id = await insertCustomer(db);
  await db.query(`update customers set updated_at = '2000-01-01' where id = $1`, [id]);
  // the trigger overrides an explicit updated_at with now()
  const r = await db.query<{ changed: boolean }>(
    `select updated_at > '2001-01-01' as changed from customers where id = $1`,
    [id],
  );
  assert.equal(r.rows[0].changed, true);
  await db.query(`update customers set name = 'Bob' where id = $1`, [id]);
  const r2 = await db.query<{ name: string }>(`select name from customers where id = $1`, [id]);
  assert.equal(r2.rows[0].name, 'Bob');
  await db.close();
});

test('jobs status check rejects unknown values', async () => {
  const db = await createTestDb({ business: true });
  const id = await insertCustomer(db);
  const code = await sqlState(
    db.query(
      `insert into jobs (customer_id, service_type, scheduled_date, status) values ($1, 'mow', '2026-01-01', 'bogus')`,
      [id],
    ),
  );
  assert.equal(code, '23514');
  await db.close();
});

test('schedule_skips is unique per schedule and date', async () => {
  const db = await createTestDb({ business: true });
  const id = await insertCustomer(db);
  const s = await db.query<{ id: string }>(
    `insert into recurring_schedules (customer_id, service_type, frequency, start_date) values ($1, 'mow', 'weekly', '2026-01-01') returning id`,
    [id],
  );
  const sql = `insert into schedule_skips (recurring_schedule_id, skip_date) values ($1, '2026-02-01')`;
  await db.query(sql, [s.rows[0].id]);
  assert.equal(await sqlState(db.query(sql, [s.rows[0].id])), '23505');
  await db.close();
});

test('default test db skips the business migration', async () => {
  const db = await createTestDb();
  const r = await db.query<{ n: number }>(`select count(*)::int as n from pg_tables where tablename = 'customers'`);
  assert.equal(r.rows[0].n, 0);
  await db.close();
});

test('alc-a3h: invoices carry a queryable payment conflict flag and note; only known kinds are allowed', async () => {
  const db = await createTestDb({ business: true });
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  assert.ok(schema.columns.invoices.has('payment_conflict'));
  assert.ok(schema.columns.invoices.has('payment_conflict_note'));
  const customer = await insertCustomer(db);
  const insert = (conflict: string | null) =>
    db.query<{ id: string; payment_conflict: string | null; payment_conflict_note: string | null }>(
      `insert into invoices (customer_id, invoice_number, due_date, subtotal, total, payment_conflict)
       values ($1, 'C-' || substr(md5(random()::text), 1, 6), '2026-12-07', 10, 10, $2)
       returning id, payment_conflict, payment_conflict_note`,
      [customer, conflict],
    );
  const plain = (await insert(null)).rows[0];
  assert.equal(plain.payment_conflict, null);
  assert.equal(plain.payment_conflict_note, null);
  // alc-0xd (migration 009): link_open, a texted Stripe invoice the webhook could not void.
  for (const kind of ['paid_twice', 'underpaid', 'link_open']) assert.equal((await insert(kind)).rows[0].payment_conflict, kind);
  assert.equal(await sqlState(insert('refund_me')), '23514');
  await db.close();
});
