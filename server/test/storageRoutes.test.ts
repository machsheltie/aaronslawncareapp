import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { photoLinkSig, registerStorageRoutes } from '../src/storage/routes.ts';
import { createTestDb } from './helpers.ts';

const ORIGIN = 'https://app.example';
const PASSWORD = 'correct horse battery';
const EMAIL = 'aaron@example.com';
const SECRET = 'photo-link-test-secret';

const servers: http.Server[] = [];
const dbs: { close(): Promise<void> }[] = [];

after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((res) => s.close(res));
  }
  for (const d of dbs) await d.close();
});

async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Seen = { method: string; url: string; contentType: string | undefined; bytes: number };

async function fakeS3() {
  const seen: Seen[] = [];
  // `missing`: object URLs (e.g. '/test-bucket/job-photos/a.jpg') the bucket answers 404 for.
  const state = { failWith: 0, missing: new Set<string>() };
  const endpoint = await listen(
    http.createServer(async (req, res) => {
      let bytes = 0;
      for await (const c of req) bytes += (c as Buffer).length;
      seen.push({ method: req.method!, url: req.url!, contentType: req.headers['content-type'], bytes });
      const missing = req.method === 'HEAD' && state.missing.has(req.url!);
      res.writeHead(state.failWith || (missing ? 404 : req.method === 'DELETE' ? 204 : 200));
      res.end();
    }),
  );
  return { seen, endpoint, state };
}

async function setup(opts: { storage?: boolean; secret?: boolean } = {}) {
  const fake = await fakeS3();
  const config: Config = {
    databaseUrl: 'x',
    appOrigin: ORIGIN,
    port: 0,
    cookieSecure: true,
    netlifyProxySecret: null,
    storage:
      opts.storage === false
        ? null
        : { endpoint: fake.endpoint, bucket: 'test-bucket', accessKeyId: 'AKID', secretAccessKey: 'sk-test' },
    photoLinkSecret: opts.secret === false ? null : SECRET,
    stripe: null,
  };
  const db = await createTestDb({ business: true });
  dbs.push(db);
  await db.query('insert into app_users (email, password_hash) values ($1, $2)', [EMAIL, await hashPassword(PASSWORD)]);
  const base = await listen(
    http.createServer(
      createApp({
        db,
        config,
        resolveUser: (token) => getSessionUser(db, token, new Date()),
        routes: (r) => {
          registerAuthRoutes(r, { db, config });
          registerStorageRoutes(r, { db, config });
        },
      }),
    ),
  );
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

  const call = async (path: string, init: { body?: BodyInit; type?: string; auth?: boolean } = {}) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': init.type ?? 'application/json',
        ...(init.auth === false ? {} : { cookie }),
      },
      body: init.body,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };
  const upload = (bucket: string, path: string, body: BodyInit = Buffer.from('jpeg-bytes'), auth = true) =>
    call(`/api/storage/upload?bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(path)}`, {
      body,
      type: 'image/jpeg',
      auth,
    });
  const sign = (body: unknown, auth = true) => call('/api/storage/sign', { body: JSON.stringify(body), auth });
  const remove = (body: unknown, auth = true) => call('/api/storage/remove', { body: JSON.stringify(body), auth });
  const photoLink = (query: string) => fetch(`${base}/api/p?${query}`, { redirect: 'manual' });
  return { db, fake, base, cookie, upload, sign, remove, photoLink };
}

async function insertPhoto(db: Awaited<ReturnType<typeof setup>>['db'], storagePath: string, deleted = false) {
  const { rows } = await db.query<{ id: string }>(
    `insert into photos (photo_type, storage_path, deleted_at) values ('before', $1, ${deleted ? 'now()' : 'null'}) returning id`,
    [storagePath],
  );
  return rows[0].id;
}

test('upload stores the raw body at <bucket>/<path> and replies with the path', async () => {
  const { fake, upload } = await setup();
  const photo = await upload('job-photos', 'abc/1-before.jpg', Buffer.from([0xff, 0xd8, 0x7b, 0x00]));
  assert.equal(photo.status, 200);
  assert.deepEqual(photo.json, { data: { path: 'abc/1-before.jpg' } });
  const receipt = await upload('receipts', 'receipts/1700000000000.jpg');
  assert.deepEqual(receipt.json, { data: { path: 'receipts/1700000000000.jpg' } });
  assert.deepEqual(fake.seen, [
    { method: 'PUT', url: '/test-bucket/job-photos/abc/1-before.jpg', contentType: 'image/jpeg', bytes: 4 },
    { method: 'PUT', url: '/test-bucket/receipts/receipts/1700000000000.jpg', contentType: 'image/jpeg', bytes: 10 },
  ]);
});

test('bucket and path validation', async () => {
  const { fake, upload, sign, remove } = await setup();
  for (const bucket of ['avatars', '', 'job-photos/..', 'JOB-PHOTOS']) {
    const res = await upload(bucket, 'abc/1.jpg');
    assert.equal(res.status, 400, bucket);
    assert.equal(res.json.error.code, 'BAD_BUCKET', bucket);
  }
  const badPaths = ['', '../x.jpg', 'a/../b.jpg', 'a/..', '/abs.jpg', '.hidden', 'a b.jpg', 'a?b', 'a%2Fb', 'x'.repeat(201)];
  for (const path of badPaths) {
    const res = await upload('job-photos', path);
    assert.equal(res.status, 400, path);
    assert.equal(res.json.error.code, 'BAD_PATH', path);
  }
  assert.equal((await upload('job-photos', 'x'.repeat(200))).status, 200);
  assert.equal((await sign({ bucket: 'avatars', path: 'a.jpg', expiresIn: 60 })).json.error.code, 'BAD_BUCKET');
  assert.equal((await sign({ bucket: 'job-photos', path: '../a.jpg', expiresIn: 60 })).json.error.code, 'BAD_PATH');
  assert.equal((await remove({ bucket: 'receipts', paths: ['ok.jpg', '../a.jpg'] })).json.error.code, 'BAD_PATH');
  assert.equal((await remove({ bucket: 'receipts', paths: 'ok.jpg' })).json.error.code, 'BAD_PATH');
  assert.equal((await remove({ bucket: 'receipts', paths: [] })).json.error.code, 'BAD_PATH');
  // Only the one valid 200-char upload reached the bucket.
  assert.deepEqual(fake.seen.map((s) => s.method), ['PUT']);
});

// The server answers 413 and closes the socket; if body bytes are still unread at that point
// the OS resets the connection and the client may never see the 413. So these requests send
// no bytes past the point where the server rejects, and read the response before ending.
function postUnfinished(url: string, headers: Record<string, string>, send: (req: http.ClientRequest) => void) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers });
    req.on('response', async (res) => {
      let text = '';
      for await (const c of res) text += c;
      req.destroy();
      resolve({ status: res.statusCode!, json: JSON.parse(text) });
    });
    req.on('error', reject);
    send(req);
  });
}

test('an upload past 6,000,000 bytes is 413 and never reaches the bucket', async () => {
  const { fake, upload, base, cookie } = await setup();
  const url = `${base}/api/storage/upload?bucket=job-photos&path=abc%2Fbig.jpg`;
  const headers = { origin: ORIGIN, cookie, 'content-type': 'image/jpeg' };
  // Declared too large: rejected before any body byte is read.
  const declared = await postUnfinished(url, { ...headers, 'content-length': '6000001' }, (req) => req.flushHeaders());
  assert.equal(declared.status, 413);
  assert.equal(declared.json.error.code, 'TOO_LARGE');
  // Chunked, no length: rejected once the bytes read pass the limit.
  const streamed = await postUnfinished(url, headers, (req) => req.write(Buffer.alloc(6_000_001)));
  assert.equal(streamed.status, 413);
  assert.equal(streamed.json.error.code, 'TOO_LARGE');
  const ok = await upload('job-photos', 'abc/max.jpg', Buffer.alloc(6_000_000));
  assert.equal(ok.status, 200);
  assert.deepEqual(fake.seen.map((s) => `${s.url} ${s.bytes}`), ['/test-bucket/job-photos/abc/max.jpg 6000000']);
});

test('sign needs a live DB row for the path; a missing one is 404 and the bucket is never asked about it', async () => {
  const { db, fake, sign } = await setup();
  await insertPhoto(db, 'abc/1-before.jpg');
  await insertPhoto(db, 'abc/2-after.jpg', true);
  await db.query(`insert into expenses (date, amount, category, receipt_path) values ('2026-11-30', 12.5, 'fuel', 'receipts/9.jpg')`);

  const ok = await sign({ bucket: 'job-photos', path: 'abc/1-before.jpg', expiresIn: 3600 });
  assert.equal(ok.status, 200);
  const url = new URL(ok.json.data.signedUrl);
  assert.equal(url.pathname, '/test-bucket/job-photos/abc/1-before.jpg');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  const short = await sign({ bucket: 'job-photos', path: 'abc/1-before.jpg', expiresIn: 60 });
  assert.equal(new URL(short.json.data.signedUrl).searchParams.get('X-Amz-Expires'), '60');
  const receipt = await sign({ bucket: 'receipts', path: 'receipts/9.jpg', expiresIn: 60 });
  assert.equal(new URL(receipt.json.data.signedUrl).pathname, '/test-bucket/receipts/receipts/9.jpg');

  for (const body of [
    { bucket: 'job-photos', path: 'lost/in-the-pause.jpg', expiresIn: 60 }, // Review Focus 5
    { bucket: 'job-photos', path: 'abc/2-after.jpg', expiresIn: 60 }, // soft-deleted
    { bucket: 'receipts', path: 'abc/1-before.jpg', expiresIn: 60 }, // a photo path, wrong bucket
    { bucket: 'job-photos', path: 'receipts/9.jpg', expiresIn: 60 }, // a receipt path, wrong bucket
  ]) {
    const res = await sign(body);
    assert.equal(res.status, 404, body.path);
    assert.equal(res.json.error.code, 'NOT_FOUND', body.path);
  }
  for (const expiresIn of [0, -5, '60', null, Number.NaN]) {
    const res = await sign({ bucket: 'job-photos', path: 'abc/1-before.jpg', expiresIn });
    assert.equal(res.status, 400, String(expiresIn));
    assert.equal(res.json.error.code, 'BAD_EXPIRES', String(expiresIn));
  }
  // Only the paths the DB holds were checked in the bucket (one HEAD per signed link).
  assert.deepEqual(fake.seen.map((s) => `${s.method} ${s.url}`), [
    'HEAD /test-bucket/job-photos/abc/1-before.jpg',
    'HEAD /test-bucket/job-photos/abc/1-before.jpg',
    'HEAD /test-bucket/receipts/receipts/9.jpg',
  ]);
});

test('a DB row whose file is missing from the bucket: sign and the photo link are 404', async () => {
  const { db, fake, sign, photoLink } = await setup();
  const id = await insertPhoto(db, 'lost/1-before.jpg');
  await db.query(`insert into expenses (date, amount, category, receipt_path) values ('2026-11-30', 12.5, 'fuel', 'receipts/lost.jpg')`);
  fake.state.missing.add('/test-bucket/job-photos/lost/1-before.jpg');
  fake.state.missing.add('/test-bucket/receipts/receipts/lost.jpg');

  for (const body of [
    { bucket: 'job-photos', path: 'lost/1-before.jpg', expiresIn: 60 },
    { bucket: 'receipts', path: 'receipts/lost.jpg', expiresIn: 60 },
  ]) {
    const res = await sign(body);
    assert.equal(res.status, 404, body.path);
    assert.deepEqual(res.json, { error: { code: 'NOT_FOUND', message: 'Not found' } }, body.path);
  }
  const link = await photoLink(`id=${id}&sig=${photoLinkSig(SECRET, id)}`);
  assert.equal(link.status, 404);
  assert.equal(link.headers.get('location'), null);
  assert.deepEqual(await link.json(), { error: { code: 'NOT_FOUND', message: 'Not found' } });
  assert.deepEqual(fake.seen.map((s) => `${s.method} ${s.url}`), [
    'HEAD /test-bucket/job-photos/lost/1-before.jpg',
    'HEAD /test-bucket/receipts/receipts/lost.jpg',
    'HEAD /test-bucket/job-photos/lost/1-before.jpg',
  ]);

  // Once the file is back (re-uploaded), the same row signs and redirects.
  fake.state.missing.clear();
  assert.equal((await sign({ bucket: 'job-photos', path: 'lost/1-before.jpg', expiresIn: 60 })).status, 200);
  assert.equal((await photoLink(`id=${id}&sig=${photoLinkSig(SECRET, id)}`)).status, 302);
});

test('a bucket failure on the existence check is 502, not a link', async () => {
  const { db, fake, sign, photoLink } = await setup();
  const id = await insertPhoto(db, 'abc/1-before.jpg');
  const logged = mock.method(console, 'error', () => {});
  fake.state.failWith = 500;
  const signed = await sign({ bucket: 'job-photos', path: 'abc/1-before.jpg', expiresIn: 60 });
  const link = await photoLink(`id=${id}&sig=${photoLinkSig(SECRET, id)}`);
  logged.mock.restore();
  assert.equal(signed.status, 502);
  assert.equal(signed.json.error.code, 'STORAGE_ERROR');
  assert.equal(link.status, 502);
  assert.equal(link.headers.get('location'), null);
});

test('remove deletes each <bucket>/<path> and replies data null', async () => {
  const { fake, remove } = await setup();
  const res = await remove({ bucket: 'job-photos', paths: ['abc/1-before.jpg', 'customers/c1/2-after.jpg'] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { data: null });
  assert.deepEqual(fake.seen.map((s) => `${s.method} ${s.url}`), [
    'DELETE /test-bucket/job-photos/abc/1-before.jpg',
    'DELETE /test-bucket/job-photos/customers/c1/2-after.jpg',
  ]);
});

test('a bucket failure is 502 STORAGE_ERROR, logged without URLs or credentials', async () => {
  const { fake, upload, remove } = await setup();
  const logged = mock.method(console, 'error', () => {});
  fake.state.failWith = 500;
  const up = await upload('job-photos', 'abc/1-before.jpg');
  const rm = await remove({ bucket: 'job-photos', paths: ['abc/1-before.jpg'] });
  logged.mock.restore();
  for (const res of [up, rm]) {
    assert.equal(res.status, 502);
    assert.deepEqual(res.json, { error: { code: 'STORAGE_ERROR', message: 'Storage request failed' } });
  }
  assert.equal(logged.mock.callCount(), 2);
  const text = JSON.stringify(logged.mock.calls.map((c) => c.arguments));
  assert.match(text, /status 500/);
  for (const leak of ['sk-test', 'AKID', '127.0.0.1', 'abc/1-before']) assert.ok(!text.includes(leak), leak);
});

test('photo link: valid sig redirects to a 300-second link; anything else is 404', async () => {
  const { db, fake, photoLink } = await setup();
  const live = await insertPhoto(db, 'abc/1-before.jpg');
  const gone = await insertPhoto(db, 'abc/2-after.jpg', true);
  const unknown = '00000000-0000-4000-8000-000000000000';

  const res = await photoLink(`id=${live}&sig=${photoLinkSig(SECRET, live)}`);
  assert.equal(res.status, 302);
  assert.equal(await res.text(), '');
  const location = new URL(res.headers.get('location')!);
  assert.equal(location.pathname, '/test-bucket/job-photos/abc/1-before.jpg');
  assert.equal(location.searchParams.get('X-Amz-Expires'), '300');

  const sig = photoLinkSig(SECRET, live);
  const tampered = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
  for (const query of [
    `id=${live}&sig=${tampered}`,
    `id=${live}&sig=${sig.toUpperCase()}`,
    `id=${live}&sig=${sig}00`,
    `id=${live}&sig=${sig.slice(0, 32)}`,
    `id=${live}&sig=${photoLinkSig('other-secret', live)}`,
    `id=${live}`,
    `id=${gone}&sig=${photoLinkSig(SECRET, gone)}`,
    `id=${unknown}&sig=${photoLinkSig(SECRET, unknown)}`,
    `id=not-a-uuid&sig=${photoLinkSig(SECRET, 'not-a-uuid')}`,
    '',
  ]) {
    const bad = await photoLink(query);
    assert.equal(bad.status, 404, query);
    assert.equal(bad.headers.get('location'), null, query);
    assert.equal(((await bad.json()) as { error: { code: string } }).error.code, 'NOT_FOUND', query);
  }
  // Only the one valid link asked the bucket whether the file exists.
  assert.deepEqual(fake.seen.map((s) => `${s.method} ${s.url}`), ['HEAD /test-bucket/job-photos/abc/1-before.jpg']);
});

test('photoLinkSig is hex HMAC-SHA256 of the photo id', () => {
  // HMAC-SHA256(key="key", "The quick brown fox jumps over the lazy dog"), the RFC/Wikipedia example.
  assert.equal(
    photoLinkSig('key', 'The quick brown fox jumps over the lazy dog'),
    'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8',
  );
});

test('upload, sign and remove need a session', async () => {
  const { fake, upload, sign, remove } = await setup();
  for (const res of [
    await upload('job-photos', 'abc/1.jpg', Buffer.from('x'), false),
    await sign({ bucket: 'job-photos', path: 'abc/1.jpg', expiresIn: 60 }, false),
    await remove({ bucket: 'job-photos', paths: ['abc/1.jpg'] }, false),
  ]) {
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'UNAUTHENTICATED');
  }
  assert.deepEqual(fake.seen, []);
});

test('without S3 config the storage routes answer 503 STORAGE_UNCONFIGURED', async () => {
  const { db, upload, sign, remove, photoLink } = await setup({ storage: false });
  const id = await insertPhoto(db, 'abc/1-before.jpg');
  for (const res of [
    await upload('job-photos', 'abc/1.jpg'),
    await sign({ bucket: 'job-photos', path: 'abc/1-before.jpg', expiresIn: 60 }),
    await remove({ bucket: 'job-photos', paths: ['abc/1.jpg'] }),
  ]) {
    assert.equal(res.status, 503);
    assert.equal(res.json.error.code, 'STORAGE_UNCONFIGURED');
  }
  const link = await photoLink(`id=${id}&sig=${photoLinkSig(SECRET, id)}`);
  assert.equal(link.status, 503);
});

test('without PHOTO_LINK_SECRET the photo link is 503 and no signature is accepted', async () => {
  const { db, photoLink } = await setup({ secret: false });
  const id = await insertPhoto(db, 'abc/1-before.jpg');
  assert.equal((await photoLink(`id=${id}&sig=${photoLinkSig('', id)}`)).status, 503);
});
