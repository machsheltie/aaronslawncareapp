import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, newTestPglite } from './helpers.ts';

// alc-2hb: a test database must not outlive its test (stripeRoutes kept ~100 of them open).
type Probe = { query(text: string): Promise<unknown> };
const left: { db?: Probe; pg?: Probe } = {};

test('a test database created in a test is usable during that test', async () => {
  const db = await createTestDb();
  left.db = db;
  await db.query('select 1');
});

test('the previous test\'s createTestDb database is closed once that test ended', async () => {
  await assert.rejects(left.db!.query('select 1'));
});

test('a raw test PGlite is usable during its test', async () => {
  const pg = newTestPglite();
  left.pg = { query: (t) => pg.query(t) };
  await pg.query('select 1');
});

test('the previous test\'s raw PGlite is closed once that test ended', async () => {
  await assert.rejects(left.pg!.query('select 1'));
});

test('closing a test database twice is harmless', async () => {
  const db = await createTestDb();
  await db.close();
  await db.close();
});
