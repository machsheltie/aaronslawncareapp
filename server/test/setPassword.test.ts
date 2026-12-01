import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { setPassword } from '../src/auth/setPassword.ts';
import { verifyPassword } from '../src/auth/passwords.ts';
import { createSession, getSessionUser } from '../src/auth/sessions.ts';
import { createTestDb } from './helpers.ts';

const dbs: { close(): Promise<void> }[] = [];
after(async () => {
  for (const d of dbs) await d.close();
});
async function fresh() {
  const db = await createTestDb();
  dbs.push(db);
  return db;
}
const hashFor = async (db: Awaited<ReturnType<typeof fresh>>, email: string) =>
  (await db.query<{ id: string; password_hash: string }>('select id, password_hash from app_users where lower(email) = $1', [email])).rows[0];

test('create, then update replaces the hash and deletes sessions', async () => {
  const db = await fresh();
  assert.equal(await setPassword(db, 'a@example.com', 'first-password-1'), 'created');
  const u = await hashFor(db, 'a@example.com');
  assert.ok(await verifyPassword('first-password-1', u.password_hash));
  const { token } = await createSession(db, u.id, new Date());
  assert.ok(await getSessionUser(db, token, new Date()));

  assert.equal(await setPassword(db, 'a@example.com', 'second-password-2'), 'updated');
  const u2 = await hashFor(db, 'a@example.com');
  assert.equal(await verifyPassword('first-password-1', u2.password_hash), false);
  assert.ok(await verifyPassword('second-password-2', u2.password_hash));
  assert.equal(await getSessionUser(db, token, new Date()), null);
  const n = await db.query<{ n: string }>('select count(*)::text as n from sessions where user_id = $1', [u.id]);
  assert.equal(n.rows[0].n, '0');
});

test('email is normalized: trimmed and lowercased', async () => {
  const db = await fresh();
  assert.equal(await setPassword(db, ' Aaron@Example.com ', 'long-enough-pw'), 'created');
  const u = await hashFor(db, 'aaron@example.com');
  assert.ok(u);
  assert.equal(await setPassword(db, 'AARON@example.com', 'another-long-pw'), 'updated');
  const { rows } = await db.query<{ email: string }>('select email from app_users');
  assert.deepEqual(rows, [{ email: 'aaron@example.com' }]);
});

test('password shorter than 10 characters throws', async () => {
  const db = await fresh();
  await assert.rejects(() => setPassword(db, 'a@example.com', 'short'), /at least 10/);
  const { rows } = await db.query('select 1 from app_users');
  assert.equal(rows.length, 0);
});
