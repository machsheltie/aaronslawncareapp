import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { createTestDb } from './helpers.ts';

const ORIGIN = 'https://app.example';
const config = { databaseUrl: 'x', appOrigin: ORIGIN, port: 0, cookieSecure: true, trustedProxyHops: 1, storage: null, photoLinkSecret: null, stripe: null };
const PASSWORD = 'correct horse battery';
const EMAIL = 'aaron@example.com';

const servers: http.Server[] = [];
const dbs: { close(): Promise<void> }[] = [];
let passwordHash: string | undefined;

after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((res) => s.close(res));
  }
  for (const d of dbs) await d.close();
});

async function setup() {
  passwordHash ??= await hashPassword(PASSWORD);
  const db = await createTestDb();
  dbs.push(db);
  const { rows } = await db.query<{ id: string }>(
    'insert into app_users (email, password_hash) values ($1, $2) returning id',
    [EMAIL, passwordHash],
  );
  const clock = { now: new Date() };
  const app = createApp({
    db,
    config,
    resolveUser: (token) => getSessionUser(db, token, clock.now),
    routes: (r) => registerAuthRoutes(r, { db, config, now: () => clock.now }),
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { db, base, clock, userId: rows[0].id };
}

const login = (base: string, email: unknown, password: unknown, ip = '1.1.1.1') =>
  fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': ip },
    body: JSON.stringify({ email, password }),
  });

const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0];
const session = (base: string, cookie?: string) =>
  fetch(base + '/api/auth/session', { headers: cookie ? { cookie } : {} });

test('login normalizes email, sets cookie, stores only the token hash', async () => {
  const { db, base } = await setup();
  const res = await login(base, '  Aaron@Example.com ', PASSWORD);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { user: { id: string; email: string } };
  assert.equal(body.user.email, EMAIL);
  const setCookie = res.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /^alc_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Secure/);
  const token = decodeURIComponent(cookieOf(res).slice('alc_session='.length));
  const { rows } = await db.query<{ token_hash: string }>('select token_hash from sessions');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].token_hash, createHash('sha256').update(token).digest('hex'));
  assert.notEqual(rows[0].token_hash, token);
});

test('wrong password and unknown email give identical 401', async () => {
  const { base } = await setup();
  const a = await login(base, EMAIL, 'nope');
  const b = await login(base, 'ghost@example.com', 'nope');
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  const ja = (await a.json()) as { error: { code: string } };
  assert.equal(ja.error.code, 'INVALID_LOGIN');
  assert.deepEqual(ja, await b.json());
});

test('login validates body', async () => {
  const { base } = await setup();
  for (const [e, p] of [
    ['', PASSWORD],
    [EMAIL, ''],
    [5, PASSWORD],
    [EMAIL, undefined],
  ]) {
    const res = await login(base, e, p);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'BAD_REQUEST');
  }
});

test('five failures for one email block the sixth attempt, even with the right password', async () => {
  const { base, db } = await setup();
  for (let i = 0; i < 5; i++) assert.equal((await login(base, EMAIL, 'bad')).status, 401);
  const blocked = await login(base, ' AARON@example.com', PASSWORD);
  assert.equal(blocked.status, 429);
  assert.equal(((await blocked.json()) as { error: { code: string } }).error.code, 'TOO_MANY_ATTEMPTS');
  // blocked attempts are not recorded
  const { rows } = await db.query<{ n: string }>('select count(*)::text as n from login_attempts');
  assert.equal(rows[0].n, '5');
});

test('twenty failures from one IP across emails block that IP only', async () => {
  const { base } = await setup();
  for (let i = 0; i < 20; i++) assert.equal((await login(base, `u${i}@example.com`, 'bad', '9.9.9.9')).status, 401);
  assert.equal((await login(base, EMAIL, PASSWORD, '9.9.9.9')).status, 429);
  assert.equal((await login(base, EMAIL, PASSWORD, '8.8.8.8')).status, 200);
});

test('failures older than 15 minutes do not count', async () => {
  const { base, clock } = await setup();
  for (let i = 0; i < 5; i++) await login(base, EMAIL, 'bad');
  assert.equal((await login(base, EMAIL, PASSWORD)).status, 429);
  clock.now = new Date(clock.now.getTime() + 16 * 60_000);
  assert.equal((await login(base, EMAIL, PASSWORD)).status, 200);
});

test('successful logins do not count toward or reset the failure counters', async () => {
  const { base } = await setup();
  for (let i = 0; i < 4; i++) await login(base, EMAIL, 'bad');
  assert.equal((await login(base, EMAIL, PASSWORD)).status, 200);
  assert.equal((await login(base, EMAIL, 'bad')).status, 401); // 5th failure
  assert.equal((await login(base, EMAIL, PASSWORD)).status, 429);
});

test('session endpoint: valid, garbage, expired, and after logout', async () => {
  const { base, clock } = await setup();
  const res = await login(base, EMAIL, PASSWORD);
  const cookie = cookieOf(res);

  const ok = await session(base, cookie);
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { user: { email: string } }).user.email, EMAIL);

  const garbage = await session(base, 'alc_session=garbage');
  assert.equal(garbage.status, 401);
  assert.equal(((await garbage.json()) as { error: { code: string } }).error.code, 'UNAUTHENTICATED');
  assert.equal((await session(base)).status, 401);

  const realNow = clock.now;
  clock.now = new Date(realNow.getTime() + 30 * 86_400_000 + 1000);
  assert.equal((await session(base, cookie)).status, 401);
  clock.now = realNow;

  const out = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { origin: ORIGIN, cookie } });
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);
  assert.equal((await session(base, cookie)).status, 401);
});

test('logout without a session still returns 200 with the clear cookie', async () => {
  const { base } = await setup();
  const out = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { origin: ORIGIN } });
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

test('deleting the user cascades to sessions', async () => {
  const { base, db, userId } = await setup();
  await login(base, EMAIL, PASSWORD);
  await db.query('delete from app_users where id = $1', [userId]);
  const { rows } = await db.query<{ n: string }>('select count(*)::text as n from sessions');
  assert.equal(rows[0].n, '0');
});

test('parallel wrong-password burst cannot exceed the per-email cap', async () => {
  const { base } = await setup();
  const results = await Promise.all(Array.from({ length: 10 }, () => login(base, EMAIL, 'bad', '7.7.7.7')));
  const statuses = results.map((r) => r.status);
  assert.ok(statuses.filter((s) => s === 401).length <= 5, statuses.join(','));
  assert.equal(statuses.filter((s) => s === 401 || s === 429).length, 10);
  assert.equal((await login(base, EMAIL, PASSWORD, '7.7.7.7')).status, 429);
});
