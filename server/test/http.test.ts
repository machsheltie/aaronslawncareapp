import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { HttpError } from '../src/http/router.ts';
import { sessionCookie, clearSessionCookie, parseCookies } from '../src/http/cookies.ts';
import { featureSummary, loadConfig } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { PROXY_SECRET, netlifySign } from './helpers.ts';

const ORIGIN = 'https://app.example';
const config = {
  databaseUrl: 'x', appOrigin: ORIGIN, port: 0, cookieSecure: true, netlifyProxySecret: PROXY_SECRET, storage: null, photoLinkSecret: null, stripe: null,
};
const db: Db = { query: async () => ({ rows: [] }) };
const servers: http.Server[] = [];

async function start(
  secret: string | null = PROXY_SECRET,
  resolveUser = async (_t: string | undefined) => null as { id: string; email: string } | null,
) {
  const app = createApp({
    db,
    config: { ...config, netlifyProxySecret: secret },
    resolveUser,
    routes: (r) => {
      r.add('POST', '/api/echo', async (ctx) => ({ status: 200, json: { body: ctx.body, ip: ctx.ip } }));
      r.add(
        'POST',
        '/api/raw',
        async (ctx) => ({
          status: 200,
          json: { isBuffer: Buffer.isBuffer(ctx.body), text: (ctx.body as Buffer).toString('latin1') },
        }),
        { rawBody: 10 },
      );
      r.add('GET', '/api/private', async (ctx) => ({ status: 200, json: { user: ctx.user } }), { auth: true });
      r.add('GET', '/api/boom', async () => {
        throw new Error('secret stack detail');
      });
      r.add('GET', '/api/teapot', async () => {
        throw new HttpError(418, 'TEAPOT', 'short and stout');
      });
    },
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((res) => s.close(res));
  }
});

const post = (base: string, path: string, body: string, origin?: string) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body,
  });

test('GET /api/health is ok with JSON and no-store headers', async () => {
  const base = await start();
  const res = await fetch(base + '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('unknown path is 404 NOT_FOUND', async () => {
  const base = await start();
  const res = await fetch(base + '/nope');
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as any).error.code, 'NOT_FOUND');
});

test('POST without or with wrong Origin is 403 BAD_ORIGIN', async () => {
  const base = await start();
  for (const origin of [undefined, 'https://evil.example']) {
    const res = await post(base, '/api/echo', '{}', origin);
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as any).error.code, 'BAD_ORIGIN');
  }
});

test('POST with matching Origin reaches the handler', async () => {
  const base = await start();
  const res = await post(base, '/api/echo', '{"a":1}', ORIGIN);
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as any).body, { a: 1 });
});

// The client IP the handler sees for a request carrying these headers.
const ipOf = async (base: string, headers: Record<string, string> = {}) => {
  const res = await fetch(base + '/api/echo', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers },
    body: '{}',
  });
  return ((await res.json()) as any).ip as string;
};
// The test client's own address: what the server falls back to when no header can be trusted.
const SOCKET = /^(::ffff:)?127\.0\.0\.1$/;
// Netlify's /api/* proxy sends X-Forwarded-For as "<netlify egress>, <railway edge>" and the
// visitor's address only in x-nf-client-connection-ip (observed in production, 2026-12-02).
// A direct caller can send all of these too, with any values.
const forged = {
  'x-forwarded-for': '34.197.1.2, 152.233.3.4',
  'x-real-ip': '9.9.9.9',
  'x-nf-client-connection-ip': ' 104.12.5.6 ',
};

test('a request with a valid x-nf-sign has its x-nf-client-connection-ip used as the client IP', async () => {
  const base = await start();
  assert.equal(await ipOf(base, { ...forged, 'x-nf-sign': netlifySign(PROXY_SECRET) }), '104.12.5.6');
  assert.equal(
    await ipOf(base, { 'x-nf-client-connection-ip': '2001:db8::1', 'x-nf-sign': netlifySign(PROXY_SECRET) }),
    '2001:db8::', // an IPv6 client is keyed by its /64
  );
});

test('a request with no, invalid or expired x-nf-sign ignores x-nf-client-connection-ip and X-Forwarded-For', async () => {
  const base = await start();
  const expired = netlifySign(PROXY_SECRET, { exp: Math.floor(Date.now() / 1000) - 60 });
  const wrongKey = netlifySign('another-secret-another-secret-another-1');
  const notNetlify = netlifySign(PROXY_SECRET, { iss: 'someone-else' });
  for (const sign of [undefined, 'garbage', wrongKey, expired, notNetlify]) {
    const withSign = (h: Record<string, string>) => (sign === undefined ? h : { ...h, 'x-nf-sign': sign });
    assert.match(await ipOf(base, withSign(forged)), SOCKET, String(sign).slice(0, 20));
    assert.match(await ipOf(base, withSign({ 'x-forwarded-for': '6.6.6.6, 1.2.3.4' })), SOCKET);
    assert.match(await ipOf(base, withSign({ 'x-forwarded-for': '1.2.3.4' })), SOCKET);
  }
  assert.match(await ipOf(base), SOCKET);
});

test('with no proxy secret configured even a correctly signed request is not trusted (fail closed)', async () => {
  const base = await start(null);
  assert.match(await ipOf(base, { ...forged, 'x-nf-sign': netlifySign(PROXY_SECRET) }), SOCKET);
});

test('a non-IP client address header is ignored, never stored as the client IP', async () => {
  const base = await start();
  const junk = 'x'.repeat(15_000);
  const sign = netlifySign(PROXY_SECRET);
  const ip = await ipOf(base, { 'x-nf-client-connection-ip': junk, 'x-forwarded-for': 'not-an-ip', 'x-nf-sign': sign });
  assert.ok(ip.length <= 45);
  assert.match(ip, SOCKET);
  assert.match(await ipOf(base, { 'x-nf-client-connection-ip': '1.2.3.4.5', 'x-nf-sign': sign }), SOCKET);
});

test('oversized body is 413', async () => {
  const base = await start();
  const res = await post(base, '/api/echo', 'x'.repeat(1_000_001), ORIGIN);
  assert.equal(res.status, 413);
});

test('rawBody routes get the bytes as a Buffer, unparsed, with their own limit', async () => {
  const base = await start();
  const json = await post(base, '/api/raw', '{"a":1}', ORIGIN);
  assert.deepEqual(await json.json(), { isBuffer: true, text: '{"a":1}' });
  const notJson = await post(base, '/api/raw', '{nope', ORIGIN);
  assert.deepEqual(await notJson.json(), { isBuffer: true, text: '{nope' });
  const empty = await post(base, '/api/raw', '', ORIGIN);
  assert.deepEqual(await empty.json(), { isBuffer: true, text: '' });
  assert.equal((await post(base, '/api/raw', 'x'.repeat(10), ORIGIN)).status, 200);
  const big = await post(base, '/api/raw', 'x'.repeat(11), ORIGIN);
  assert.equal(big.status, 413);
  assert.equal(((await big.json()) as any).error.code, 'TOO_LARGE');
  assert.equal((await post(base, '/api/raw', 'x', 'https://evil.example')).status, 403);
});

test('malformed JSON is 400 BAD_JSON', async () => {
  const base = await start();
  const res = await post(base, '/api/echo', '{nope', ORIGIN);
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as any).error.code, 'BAD_JSON');
});

test('auth route without cookie is 401; with cookie resolves user', async () => {
  const seen: (string | undefined)[] = [];
  const base = await start(PROXY_SECRET, async (t) => {
    seen.push(t);
    return t === 'good' ? { id: 'u1', email: 'a@b.c' } : null;
  });
  const anon = await fetch(base + '/api/private');
  assert.equal(anon.status, 401);
  assert.equal(((await anon.json()) as any).error.code, 'UNAUTHENTICATED');
  const bad = await fetch(base + '/api/private', { headers: { cookie: 'alc_session=bad' } });
  assert.equal(bad.status, 401);
  const ok = await fetch(base + '/api/private', { headers: { cookie: 'alc_session=good' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { user: { id: 'u1', email: 'a@b.c' } });
  assert.deepEqual(seen, [undefined, 'bad', 'good']);
});

test('plain Error is 500 INTERNAL without stack; HttpError keeps status', async () => {
  const base = await start();
  const logged: unknown[][] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => void logged.push(a);
  const res = await fetch(base + '/api/boom').finally(() => {
    console.error = origError;
  });
  assert.equal(logged.length, 1);
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'INTERNAL');
  assert.ok(!text.includes('secret stack detail'));
  assert.ok(!text.includes('at '));
  const t = await fetch(base + '/api/teapot');
  assert.equal(t.status, 418);
  assert.deepEqual(await t.json(), { error: { code: 'TEAPOT', message: 'short and stout' } });
});

test('cookie helpers', () => {
  const c = sessionCookie('abc', true);
  for (const part of ['alc_session=abc', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=2592000']) {
    assert.ok(c.includes(part), part);
  }
  assert.ok(!sessionCookie('abc', false).includes('Secure'));
  assert.ok(clearSessionCookie(true).includes('Max-Age=0'));
  assert.deepEqual(parseCookies('a=1; alc_session=x%20y; bad'), { a: '1', alc_session: 'x y' });
  assert.deepEqual(parseCookies(undefined), {});
});

test('loadConfig', () => {
  assert.throws(() => loadConfig({ APP_ORIGIN: 'x' }));
  assert.throws(() => loadConfig({ DATABASE_URL: 'x' }));
  const O = 'https://x.netlify.app';
  assert.deepEqual(loadConfig({ DATABASE_URL: 'd', APP_ORIGIN: O }), {
    databaseUrl: 'd', appOrigin: O, port: 3000, cookieSecure: true, netlifyProxySecret: null, storage: null, photoLinkSecret: null, stripe: null,
  });
  const c = loadConfig({ DATABASE_URL: 'd', APP_ORIGIN: O, PORT: '8080', COOKIE_SECURE: 'false' });
  assert.equal(c.port, 8080);
  assert.equal(c.cookieSecure, false);
  // TRUSTED_PROXY_HOPS is gone: X-Forwarded-For no longer decides the client IP, so a leftover
  // value on the service is ignored rather than failing the boot.
  assert.equal('trustedProxyHops' in loadConfig({ DATABASE_URL: 'd', APP_ORIGIN: O, TRUSTED_PROXY_HOPS: '2' }), false);
  assert.doesNotThrow(() => loadConfig({ DATABASE_URL: 'd', APP_ORIGIN: O, TRUSTED_PROXY_HOPS: 'abc' }));
});

test('loadConfig storage settings and photo link secret', () => {
  const base = { DATABASE_URL: 'd', APP_ORIGIN: 'https://x.netlify.app' };
  const s3 = {
    S3_ENDPOINT: 'https://t3.storageapi.dev',
    S3_BUCKET: 'bkt',
    S3_ACCESS_KEY_ID: 'AKID',
    S3_SECRET_ACCESS_KEY: 'sk',
  };
  assert.deepEqual(loadConfig({ ...base, ...s3 }).storage, {
    endpoint: 'https://t3.storageapi.dev', bucket: 'bkt', accessKeyId: 'AKID', secretAccessKey: 'sk',
  });
  for (const name of Object.keys(s3)) {
    assert.equal(loadConfig({ ...base, ...s3, [name]: undefined }).storage, null, name);
    assert.equal(loadConfig({ ...base, ...s3, [name]: '' }).storage, null, name);
  }
  for (const bad of ['t3.storageapi.dev', 'ftp://t3.storageapi.dev', 'nope']) {
    assert.throws(() => loadConfig({ ...base, ...s3, S3_ENDPOINT: bad }), /S3_ENDPOINT/, bad);
  }
  assert.equal(loadConfig(base).photoLinkSecret, null);
  assert.equal(loadConfig({ ...base, PHOTO_LINK_SECRET: '' }).photoLinkSecret, null);
  assert.equal(loadConfig({ ...base, PHOTO_LINK_SECRET: 'abc' }).photoLinkSecret, 'abc');
});

test('loadConfig Stripe settings', () => {
  const base = { DATABASE_URL: 'd', APP_ORIGIN: 'https://x.netlify.app' };
  assert.equal(loadConfig(base).stripe, null);
  assert.equal(loadConfig({ ...base, STRIPE_SECRET_KEY: '' }).stripe, null);
  assert.equal(loadConfig({ ...base, STRIPE_WEBHOOK_SECRET: 'whsec_1' }).stripe, null);
  assert.deepEqual(loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_1' }).stripe, { secretKey: 'sk_1', webhookSecret: null });
  assert.deepEqual(loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_1', STRIPE_WEBHOOK_SECRET: '' }).stripe, {
    secretKey: 'sk_1',
    webhookSecret: null,
  });
  assert.deepEqual(loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_1', STRIPE_WEBHOOK_SECRET: 'whsec_1' }).stripe, {
    secretKey: 'sk_1',
    webhookSecret: 'whsec_1',
  });
});

test('loadConfig normalizes APP_ORIGIN to a bare origin', () => {
  const origin = (v: string) => loadConfig({ DATABASE_URL: 'd', APP_ORIGIN: v }).appOrigin;
  assert.equal(origin('https://x.netlify.app/'), 'https://x.netlify.app');
  assert.equal(origin('https://x.netlify.app'), 'https://x.netlify.app');
  assert.equal(origin('HTTPS://X.Netlify.App:443'), 'https://x.netlify.app');
  assert.equal(origin('http://localhost:5173'), 'http://localhost:5173');
  for (const bad of ['garbage', 'x.netlify.app', 'ftp://x.netlify.app', 'https://x.netlify.app/app', 'https://x.netlify.app/?a=1', 'https://x.netlify.app/#h', 'https://x.netlify.app?', 'https://u:p@x.netlify.app']) {
    assert.throws(() => origin(bad), /APP_ORIGIN must be an http\(s\) origin/, bad);
  }
});

test('featureSummary names each optional feature on/off and never a secret', () => {
  const base = { DATABASE_URL: 'postgres://u:dbpass@h/db', APP_ORIGIN: 'https://app.example' };
  assert.equal(featureSummary(loadConfig(base)), 'features: storage=off stripe=off webhook=off photoLinks=off proxySignature=off');
  const full = {
    ...base,
    S3_ENDPOINT: 'https://t3.storageapi.dev',
    S3_BUCKET: 'bkt',
    S3_ACCESS_KEY_ID: 'AKIDSECRET',
    S3_SECRET_ACCESS_KEY: 's3-secret',
    STRIPE_SECRET_KEY: 'sk_test_secret',
    STRIPE_WEBHOOK_SECRET: 'whsec_secret',
    PHOTO_LINK_SECRET: 'link-secret',
    NETLIFY_PROXY_SECRET: 'netlify-proxy-secret-0123456789abcdef',
  };
  const line = featureSummary(loadConfig(full));
  assert.equal(line, 'features: storage=on stripe=on webhook=on photoLinks=on proxySignature=on');
  assert.equal(
    featureSummary(loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_test_secret' })),
    'features: storage=off stripe=on webhook=off photoLinks=off proxySignature=off',
  );
  for (const secret of Object.values(full)) assert.ok(!line.includes(secret), secret);
});

// alc-34e: a route path may name a segment (`:id`); the handler gets it in ctx.params.
async function startWithParams() {
  const app = createApp({
    db,
    config,
    resolveUser: async () => null,
    routes: (r) => {
      r.add('POST', '/api/things/:id/act', async (ctx) => ({ status: 200, json: { params: ctx.params } }));
      r.add('GET', '/api/things/:id', async (ctx) => ({ status: 200, json: { params: ctx.params } }));
      r.add('GET', '/api/things/list', async (ctx) => ({ status: 200, json: { exact: true, params: ctx.params } }));
    },
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('a :param route matches one path segment and passes it to the handler', async () => {
  const base = await startWithParams();
  const res = await post(base, '/api/things/abc-123/act', '{}', ORIGIN);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { params: { id: 'abc-123' } });
  const got = await fetch(base + '/api/things/a%20b');
  assert.deepEqual(await got.json(), { params: { id: 'a b' } });
});

test('an exact route wins over a :param route, and gets empty params', async () => {
  const base = await startWithParams();
  const res = await fetch(base + '/api/things/list');
  assert.deepEqual(await res.json(), { exact: true, params: {} });
});

test('a :param route does not match an empty, extra or malformed segment', async () => {
  const base = await startWithParams();
  assert.equal((await post(base, '/api/things//act', '{}', ORIGIN)).status, 404);
  assert.equal((await post(base, '/api/things/a/b/act', '{}', ORIGIN)).status, 404);
  assert.equal((await post(base, '/api/things/%E0%A4%A/act', '{}', ORIGIN)).status, 404);
  assert.equal((await fetch(base + '/api/things/x/act')).status, 404, 'method must match too');
});

test('a :param route still needs the app Origin for a POST', async () => {
  const base = await startWithParams();
  assert.equal((await post(base, '/api/things/abc/act', '{}')).status, 403);
  assert.equal((await post(base, '/api/things/abc/act', '{}', 'https://evil.example')).status, 403);
});
