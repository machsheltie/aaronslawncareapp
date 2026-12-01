import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from './helpers.ts';
import { QUERYABLE_TABLES, loadSchema } from '../src/query/schema.ts';

async function fixture() {
  const db = await createTestDb();
  await db.query(`
    create table customers (id uuid primary key, name text, prefs jsonb, tags text[]);
    create table jobs (id uuid primary key, customer_id uuid references customers(id), extra json);
    create table equipment (id uuid primary key);
    create table maintenance_log (id uuid primary key, equipment_id uuid references equipment(id));
  `);
  return db;
}

test('QUERYABLE_TABLES never includes auth tables', () => {
  for (const t of ['app_users', 'sessions', 'login_attempts', 'schema_migrations']) {
    assert.ok(!QUERYABLE_TABLES.includes(t), t);
  }
  assert.equal(QUERYABLE_TABLES.length, 16);
});

test('loads columns, skipping missing tables', async () => {
  const db = await fixture();
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  assert.deepEqual(Object.keys(schema.columns).sort(), ['customers', 'equipment', 'jobs', 'maintenance_log']);
  assert.deepEqual([...schema.columns.customers].sort(), ['id', 'name', 'prefs', 'tags']);
  await db.close();
});

test('json and jsonb columns are listed per table, with an entry for every loaded table', async () => {
  const db = await fixture();
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  assert.deepEqual(Object.keys(schema.jsonColumns).sort(), Object.keys(schema.columns).sort());
  assert.deepEqual([...schema.jsonColumns.customers], ['prefs']);
  assert.deepEqual([...schema.jsonColumns.jobs], ['extra']);
  assert.equal(schema.jsonColumns.equipment.size, 0);
  await db.close();
});

test('many-to-one relation', async () => {
  const db = await fixture();
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  assert.deepEqual(schema.relations.jobs.customers, {
    kind: 'one',
    table: 'customers',
    localCol: 'customer_id',
    foreignCol: 'id',
  });
  await db.close();
});

test('one-to-many relation', async () => {
  const db = await fixture();
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  assert.deepEqual(schema.relations.equipment.maintenance_log, {
    kind: 'many',
    table: 'maintenance_log',
    localCol: 'id',
    foreignCol: 'equipment_id',
  });
  assert.deepEqual(schema.relations.customers.jobs, {
    kind: 'many',
    table: 'jobs',
    localCol: 'id',
    foreignCol: 'customer_id',
  });
  await db.close();
});

test('tables outside the list are not exposed, even as relation targets', async () => {
  const db = await fixture();
  await db.query(`create table secret (id uuid primary key, customer_id uuid references customers(id))`);
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  assert.equal(schema.columns.secret, undefined);
  assert.equal(schema.columns.app_users, undefined);
  assert.equal(schema.relations.customers?.secret, undefined);
  assert.equal(schema.relations.secret, undefined);
  await db.close();
});

test('ambiguous relation keeps the first constraint by name', async () => {
  const db = await createTestDb();
  await db.query(`
    create table customers (id uuid primary key);
    create table jobs (
      id uuid primary key,
      customer_id uuid,
      billing_id uuid,
      constraint b_fk foreign key (billing_id) references customers(id),
      constraint a_fk foreign key (customer_id) references customers(id)
    );
  `);
  const schema = await loadSchema(db, ['jobs', 'customers']);
  assert.equal(schema.relations.jobs.customers.localCol, 'customer_id');
  assert.equal(schema.relations.customers.jobs.foreignCol, 'customer_id');
  await db.close();
});
