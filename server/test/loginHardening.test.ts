import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { signTrustedDevice, verifyTrustedDevice, loadTrustedDeviceSecret } from '../src/auth/trustedDevice.ts';
import { unlockLogin } from '../src/auth/unlockLogin.ts';
import { PROXY_SECRET, createTestDb, netlifySign } from './helpers.ts';

const ORIGIN = 'https://app.example';
const SECRET = 'test-trusted-device-secret-0123456789abcdef';
const config = { databaseUrl: 'x', appOrigin: ORIGIN, port: 0, cookieSecure: true, netlifyProxySecret: PROXY_SECRET, storage: null, photoLinkSecret: null, stripe: null };
const PASSWORD = 'correct horse battery';
const EMAIL = 'aaron@example.com';
const DAY = 86_400_000;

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

async function setup(opts: { secret?: string | null } = {}) {
  passwordHash ??= await hashPassword(PASSWORD);
  const db = await createTestDb();
  dbs.push(db);
  const { rows } = await db.query<{ id: string }>(
    'insert into app_users (email, password_hash) values ($1, $2) returning id',
    [EMAIL, passwordHash],
  );
  const other = await db.query<{ id: string }>(
    'insert into app_users (email, password_hash) values ($1, $2) returning id',
    ['stacey@example.com', passwordHash],
  );
  const clock = { now: new Date() };
  const trustedDeviceSecret = opts.secret === undefined ? SECRET : opts.secret;
  const app = createApp({
    db,
    config,
    resolveUser: (token) => getSessionUser(db, token, clock.now),
    routes: (r) => registerAuthRoutes(r, { db, config, now: () => clock.now, trustedDeviceSecret }),
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { db, base, clock, userId: rows[0].id, otherId: other.rows[0].id };
}

// A login as it arrives through the Netlify proxy: signed, with the visitor's address in
// x-nf-client-connection-ip, so each `ip` gets its own rate-limit bucket.
const login = (base: string, email: unknown, password: unknown, ip = '1.1.1.1', cookie?: string) =>
  fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      'x-nf-client-connection-ip': ip,
      'x-nf-sign': netlifySign(PROXY_SECRET),
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ email, password }),
  });

const setCookies = (res: Response) => res.headers.getSetCookie();
const trustedCookieOf = (res: Response) => {
  const c = setCookies(res).find((s) => s.startsWith('alc_trusted='));
  return c ? c.split(';')[0] : undefined;
};
const attemptCount = async (db: { query: (t: string) => Promise<{ rows: { n: string }[] }> }) =>
  (await db.query('select count(*)::text as n from login_attempts')).rows[0].n;

test('successful login sets a signed, httpOnly, Secure, SameSite=Lax, 180-day trusted-device cookie', async () => {
  const { base, userId } = await setup();
  const res = await login(base, EMAIL, PASSWORD);
  assert.equal(res.status, 200);
  const raw = setCookies(res).find((s) => s.startsWith('alc_trusted='));
  assert.ok(raw, 'trusted cookie is set');
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /Secure/);
  assert.match(raw, /SameSite=Lax/);
  assert.match(raw, new RegExp(`Max-Age=${180 * 86400}\\b`));
  assert.ok(setCookies(res).some((s) => s.startsWith('alc_session=')), 'session cookie still set');
  const value = decodeURIComponent(raw.split(';')[0].slice('alc_trusted='.length));
  assert.equal(verifyTrustedDevice(value, SECRET, new Date()), userId);
});

test('10 failures from other devices do not lock out a trusted device (forged IP), correct password succeeds', async () => {
  const { base, db } = await setup();
  const first = await login(base, EMAIL, PASSWORD);
  const cookie = trustedCookieOf(first);
  assert.ok(cookie);
  for (let i = 0; i < 10; i++) await login(base, EMAIL, 'bad', `66.66.66.${i}`);
  // strangers are now locked out ...
  assert.equal((await login(base, EMAIL, PASSWORD, '66.66.66.200')).status, 429);
  // ... but the trusted device gets in, even from yet another forged IP
  const ok = await login(base, EMAIL, PASSWORD, '66.66.66.201', cookie);
  assert.equal(ok.status, 200);
  assert.ok(setCookies(ok).some((s) => s.startsWith('alc_session=')));
  // and its own typo gets a normal 401, not a 429
  assert.equal((await login(base, EMAIL, 'typo', '66.66.66.202', cookie)).status, 401);
});

test('without the cookie the lockout still applies after the threshold', async () => {
  const { base } = await setup();
  for (let i = 0; i < 5; i++) assert.equal((await login(base, EMAIL, 'bad', `5.5.5.${i}`)).status, 401);
  assert.equal((await login(base, EMAIL, PASSWORD, '5.5.5.99')).status, 429);
});

test('a trusted cookie for another user, a tampered cookie, or an expired cookie does not bypass the lockout', async () => {
  const { base, clock, userId, otherId } = await setup();
  for (let i = 0; i < 5; i++) await login(base, EMAIL, 'bad', `4.4.4.${i}`);
  const enc = (v: string) => `alc_trusted=${encodeURIComponent(v)}`;
  const now = clock.now;

  const otherUser = signTrustedDevice(otherId, SECRET, now);
  assert.equal((await login(base, EMAIL, PASSWORD, '4.4.4.50', enc(otherUser))).status, 429);

  const good = signTrustedDevice(userId, SECRET, now);
  const tampered = good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA');
  assert.equal((await login(base, EMAIL, PASSWORD, '4.4.4.51', enc(tampered))).status, 429);

  const wrongSecret = signTrustedDevice(userId, 'another-secret-another-secret-another', now);
  assert.equal((await login(base, EMAIL, PASSWORD, '4.4.4.52', enc(wrongSecret))).status, 429);

  const old = signTrustedDevice(userId, SECRET, new Date(now.getTime() - 181 * DAY));
  assert.equal((await login(base, EMAIL, PASSWORD, '4.4.4.53', enc(old))).status, 429);

  assert.equal((await login(base, EMAIL, PASSWORD, '4.4.4.54', 'alc_trusted=garbage')).status, 429);
  // sanity: the good one works
  assert.equal((await login(base, EMAIL, PASSWORD, '4.4.4.55', enc(good))).status, 200);
});

test('with no trusted-device secret configured nothing is set and nothing bypasses (fail closed)', async () => {
  const { base, userId } = await setup({ secret: null });
  const res = await login(base, EMAIL, PASSWORD);
  assert.equal(res.status, 200);
  assert.equal(trustedCookieOf(res), undefined);
  for (let i = 0; i < 5; i++) await login(base, EMAIL, 'bad', `3.3.3.${i}`);
  const forged = signTrustedDevice(userId, SECRET, new Date());
  const r = await login(base, EMAIL, PASSWORD, '3.3.3.99', `alc_trusted=${encodeURIComponent(forged)}`);
  assert.equal(r.status, 429);
});

test('a short secret is treated as unset', () => {
  assert.equal(loadTrustedDeviceSecret({}), null);
  assert.equal(loadTrustedDeviceSecret({ TRUSTED_DEVICE_SECRET: '' }), null);
  assert.equal(loadTrustedDeviceSecret({ TRUSTED_DEVICE_SECRET: 'short' }), null);
  assert.equal(loadTrustedDeviceSecret({ TRUSTED_DEVICE_SECRET: SECRET }), SECRET);
});

test('a trusted device cannot be used to guess passwords without limit', async () => {
  const { base } = await setup();
  const cookie = trustedCookieOf(await login(base, EMAIL, PASSWORD));
  assert.ok(cookie);
  let blockedAt = -1;
  for (let i = 0; i < 60; i++) {
    const res = await login(base, EMAIL, 'bad', '2.2.2.2', cookie);
    if (res.status === 429) {
      blockedAt = i;
      break;
    }
  }
  assert.ok(blockedAt > 5 && blockedAt <= 55, `trusted device capped at ${blockedAt}`);
});

test('emails over 254 characters are rejected before bcrypt and never stored', async () => {
  const { base, db } = await setup();
  const long = 'a'.repeat(250) + '@example.com';
  const res = await login(base, long, PASSWORD);
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'BAD_REQUEST');
  const huge = await login(base, 'b'.repeat(500_000) + '@example.com', PASSWORD);
  assert.equal(huge.status, 400);
  assert.equal(await attemptCount(db), '0');
  // exactly 254 is accepted (and a failure is stored)
  const edge = 'c'.repeat(254 - '@example.com'.length) + '@example.com';
  assert.equal(edge.length, 254);
  assert.equal((await login(base, edge, 'bad')).status, 401);
  assert.equal(await attemptCount(db), '1');
});

test('attempts older than 24 hours are pruned on write', async () => {
  const { base, db, clock } = await setup();
  const hoursAgo = (h: number) => new Date(clock.now.getTime() - h * 3_600_000);
  await db.query('insert into login_attempts (email, ip, succeeded, attempted_at) values ($1,$2,false,$3)', ['old@x.com', '1.2.3.4', hoursAgo(25)]);
  await db.query('insert into login_attempts (email, ip, succeeded, attempted_at) values ($1,$2,true,$3)', ['old2@x.com', '1.2.3.4', hoursAgo(48)]);
  await db.query('insert into login_attempts (email, ip, succeeded, attempted_at) values ($1,$2,false,$3)', ['recent@x.com', '1.2.3.4', hoursAgo(23)]);
  assert.equal((await login(base, EMAIL, 'bad')).status, 401);
  const { rows } = await db.query<{ email: string }>('select email from login_attempts order by email');
  assert.deepEqual(rows.map((r) => r.email), [EMAIL, 'recent@x.com']);
});

test('unlockLogin clears an email lockout, leaves other emails alone, and dry-run deletes nothing', async () => {
  const { base, db } = await setup();
  for (let i = 0; i < 5; i++) await login(base, EMAIL, 'bad', `7.7.7.${i}`);
  await login(base, 'stacey@example.com', 'bad', '7.7.7.100');
  assert.equal((await login(base, EMAIL, PASSWORD, '7.7.7.101')).status, 429);

  const dry = await unlockLogin(db, ' AARON@example.com ', { dryRun: true });
  assert.equal(dry.email, EMAIL);
  assert.equal(dry.matched, 5);
  assert.equal(dry.deleted, 0);
  assert.equal((await login(base, EMAIL, PASSWORD, '7.7.7.102')).status, 429);

  const real = await unlockLogin(db, ' AARON@example.com ');
  assert.equal(real.matched, 5);
  assert.equal(real.deleted, 5);
  assert.equal((await login(base, EMAIL, PASSWORD, '7.7.7.103')).status, 200);
  const { rows } = await db.query<{ n: string }>("select count(*)::text as n from login_attempts where email = 'stacey@example.com'");
  assert.equal(rows[0].n, '1');
});

test('unlockLogin with an ip also clears that IP lockout', async () => {
  const { base, db } = await setup();
  for (let i = 0; i < 20; i++) await login(base, `u${i}@example.com`, 'bad', '9.9.9.9');
  assert.equal((await login(base, EMAIL, PASSWORD, '9.9.9.9')).status, 429);
  const res = await unlockLogin(db, EMAIL, { ip: '9.9.9.9' });
  assert.equal(res.deleted, 20);
  assert.equal((await login(base, EMAIL, PASSWORD, '9.9.9.9')).status, 200);
});

test('unlockLogin with an IPv6 address clears the lockout of its whole /64', async () => {
  const { base, db } = await setup();
  for (let i = 0; i < 20; i++) await login(base, `u${i}@example.com`, 'bad', `2001:db8:abcd:12::${i + 1}`);
  assert.equal((await login(base, EMAIL, PASSWORD, '2001:db8:abcd:12::99')).status, 429);
  const res = await unlockLogin(db, EMAIL, { ip: '2001:db8:abcd:12::5' });
  assert.equal(res.deleted, 20);
  assert.equal((await login(base, EMAIL, PASSWORD, '2001:db8:abcd:12::99')).status, 200);
});

test('unlockLogin rejects an empty email', async () => {
  const { db } = await setup();
  await assert.rejects(() => unlockLogin(db, '  '), /Email is required/);
});

test('a 15,000-character client-IP header stores at most 45 characters (falls back to the socket address)', async () => {
  const { base, db } = await setup();
  // Signed, so the Netlify header is in play and only its length and form decide.
  const post = (headers: Record<string, string>) =>
    fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-nf-sign': netlifySign(PROXY_SECRET), ...headers },
      body: JSON.stringify({ email: EMAIL, password: 'bad' }),
    });
  const junk = 'x'.repeat(15_000);
  assert.equal((await post({ 'x-nf-client-connection-ip': junk })).status, 401);
  assert.equal((await post({ 'x-forwarded-for': junk })).status, 401);
  assert.equal((await post({ 'x-nf-client-connection-ip': '1.2.3.4.5', 'x-forwarded-for': '999.1.1.1' })).status, 401);
  assert.equal((await post({ 'x-nf-client-connection-ip': '2001:db8::1' })).status, 401);
  const { rows } = await db.query<{ ip: string }>('select ip from login_attempts order by id');
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.ip.length <= 45), rows.map((r) => r.ip.length).join(','));
  assert.deepEqual(rows.map((r) => r.ip), [rows[0].ip, rows[0].ip, rows[0].ip, '2001:db8::']); // an IPv6 client is keyed by its /64
  assert.match(rows[0].ip, /127\.0\.0\.1$/);
});

test('unlockLogin reports the delete\'s own row count', async () => {
  const { base, db } = await setup();
  for (let i = 0; i < 3; i++) await login(base, EMAIL, 'bad', `8.8.8.${i}`);
  await db.query('insert into login_attempts (email, ip, succeeded) values ($1, $2, true)', [EMAIL, '8.8.8.9']);
  const res = await unlockLogin(db, EMAIL);
  assert.equal(res.deleted, 3); // the successful row is not touched
  const { rows } = await db.query<{ n: string }>('select count(*)::text as n from login_attempts');
  assert.equal(rows[0].n, '1');
});

// The per-IP limit in src/auth/rateLimit.ts (MAX_PER_IP).
const IP_THRESHOLD = 20;

// A direct call to the API, bypassing Netlify: every client-IP header is the caller's to choose.
const forgedLogin = (base: string, i: number, sign?: string) =>
  fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      'x-forwarded-for': `66.${i}.1.1, 66.${i}.2.2`,
      'x-real-ip': `77.${i}.1.1`,
      'x-nf-client-connection-ip': `88.${i}.1.1`,
      ...(sign === undefined ? {} : { 'x-nf-sign': sign }),
    },
    // A new email every time, so the per-email limit never applies and only the per-IP one can.
    body: JSON.stringify({ email: `stranger${i}@example.com`, password: 'bad' }),
  });

test('25 logins with forged IP headers and no valid signature share one bucket and are refused before bcrypt after the threshold', async () => {
  const { base, db } = await setup();
  const expired = netlifySign(PROXY_SECRET, { exp: Math.floor(Date.now() / 1000) - 60 });
  const wrongKey = netlifySign('another-secret-another-secret-another-1');
  const signs = [undefined, 'garbage', wrongKey, expired];
  const compare = mock.method(bcrypt, 'compare');
  const statuses: number[] = [];
  try {
    for (let i = 0; i < 25; i++) statuses.push((await forgedLogin(base, i, signs[i % signs.length])).status);
  } finally {
    compare.mock.restore();
  }
  assert.deepEqual(statuses, [...Array(IP_THRESHOLD).fill(401), ...Array(25 - IP_THRESHOLD).fill(429)]);
  assert.ok(compare.mock.callCount() <= IP_THRESHOLD, `bcrypt ran ${compare.mock.callCount()} times`);
  const { rows } = await db.query<{ ip: string }>('select distinct ip from login_attempts');
  assert.equal(rows.length, 1, rows.map((r) => r.ip).join(','));
  assert.match(rows[0].ip, /^(::ffff:)?127\.0\.0\.1$/);
});

test('the same 25 logins correctly signed by Netlify each get their own IP bucket', async () => {
  const { base, db } = await setup();
  for (let i = 0; i < 25; i++) assert.equal((await forgedLogin(base, i, netlifySign(PROXY_SECRET))).status, 401);
  const { rows } = await db.query<{ n: string }>('select count(distinct ip)::text as n from login_attempts');
  assert.equal(rows[0].n, '25');
});

// One home connection owns a whole /64, so a signed login from each of 21 addresses in it must
// still count as one client.
const signedLogin = (base: string, i: number, ip: string) =>
  fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      'x-nf-client-connection-ip': ip,
      'x-nf-sign': netlifySign(PROXY_SECRET),
    },
    body: JSON.stringify({ email: `stranger${i}@example.com`, password: 'bad' }),
  });

test('21 bad logins from 21 addresses in one IPv6 /64, validly signed, hit the limit on the 21st and bcrypt runs at most 20 times', async () => {
  const { base, db } = await setup();
  const compare = mock.method(bcrypt, 'compare');
  const statuses: number[] = [];
  try {
    for (let i = 0; i < 21; i++) statuses.push((await signedLogin(base, i, `2001:db8:abcd:12::${(i + 1).toString(16)}`)).status);
  } finally {
    compare.mock.restore();
  }
  assert.deepEqual(statuses, [...Array(IP_THRESHOLD).fill(401), 429]);
  assert.ok(compare.mock.callCount() <= IP_THRESHOLD, `bcrypt ran ${compare.mock.callCount()} times`);
  const { rows } = await db.query<{ ip: string }>('select distinct ip from login_attempts');
  assert.deepEqual(rows.map((r) => r.ip), ['2001:db8:abcd:12::']);
});

test('addresses in different IPv6 /64s, IPv4 addresses and IPv4-mapped IPv6 addresses each keep their own bucket', async () => {
  const { base, db } = await setup();
  const ips = ['2001:db8:abcd:12::1', '2001:db8:abcd:13::1', '2001:db8:abcd:14:ffff::1', '1.2.3.4', '1.2.3.5', '::ffff:1.2.3.6'];
  for (const [i, ip] of ips.entries()) assert.equal((await signedLogin(base, i, ip)).status, 401, ip);
  const { rows } = await db.query<{ ip: string }>('select distinct ip from login_attempts order by ip');
  assert.deepEqual(rows.map((r) => r.ip).sort(), ['1.2.3.4', '1.2.3.5', '2001:db8:abcd:12::', '2001:db8:abcd:13::', '2001:db8:abcd:14::', '::ffff:1.2.3.6'].sort());
});
