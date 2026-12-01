import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword } from '../src/auth/passwords.ts';

// Generated once with bcryptjs.hashSync('correct horse', 10) using a $2a$ salt,
// matching the format of hashes migrated from Supabase.
const SUPABASE_FIXTURE = '$2a$10$OfAaEhSImZ2dMig6RKYIa.cpWUe7myJdfhwPkoKmLxk6tohH2Pdq2';

test('fixture is a $2a$10$ bcrypt hash', () => {
  assert.ok(SUPABASE_FIXTURE.startsWith('$2a$10$'));
});

test('a hashed password verifies and a wrong password fails', async () => {
  const hash = await hashPassword('correct horse');
  assert.ok(hash.startsWith('$2'));
  assert.equal(await verifyPassword('correct horse', hash), true);
  assert.equal(await verifyPassword('wrong horse', hash), false);
});

test('verifies a Supabase $2a$10$ hash unchanged', async () => {
  assert.equal(await verifyPassword('correct horse', SUPABASE_FIXTURE), true);
  assert.equal(await verifyPassword('wrong horse', SUPABASE_FIXTURE), false);
});

test('a malformed hash verifies as false without throwing', async () => {
  assert.equal(await verifyPassword('x', 'not-a-hash'), false);
});

test('the unknown-email dummy hash costs the same as migrated Supabase hashes; new hashes stay at 12', async () => {
  const bcrypt = (await import('bcryptjs')).default;
  const { DUMMY_HASH } = await import('../src/auth/routes.ts');
  assert.equal(bcrypt.getRounds(DUMMY_HASH), bcrypt.getRounds(SUPABASE_FIXTURE));
  assert.equal(bcrypt.getRounds(DUMMY_HASH), 10);
  assert.equal(bcrypt.getRounds(await hashPassword('x')), 12);
});
