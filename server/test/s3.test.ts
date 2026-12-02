import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createS3, deriveSigningKey, presignUrl, sha256Hex, signHeaders } from '../src/storage/s3.ts';

// AWS's published SigV4 examples (S3 docs: "Signature Calculations for the Authorization
// Header" and "Authenticating Requests: Using Query Parameters").
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const AWS_NOW = new Date('2013-05-24T00:00:00Z');

const RAILWAY = { endpoint: 'https://t3.storageapi.dev', bucket: 'bkt', accessKeyId: 'AKID', secretAccessKey: 'shh' };
const FIXED_NOW = new Date('2026-12-01T10:20:30Z');

const servers: http.Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((res) => s.close(res));
  }
});

test('deriveSigningKey matches the AWS example', () => {
  const key = deriveSigningKey('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', '20120215', 'us-east-1', 'iam');
  assert.equal(key.toString('hex'), 'f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d');
});

test('signHeaders matches the AWS GET-object example', () => {
  const headers = signHeaders({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    headers: { Range: 'bytes=0-9' },
    payloadHash: sha256Hex(''),
    region: 'us-east-1',
    accessKeyId: AWS_KEY,
    secretAccessKey: AWS_SECRET,
    now: AWS_NOW,
  });
  assert.equal(
    headers.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
      'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
      'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
});

test('presignUrl matches the AWS presigned-URL example', () => {
  const url = presignUrl({
    method: 'GET',
    protocol: 'https:',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    expiresSeconds: 86400,
    region: 'us-east-1',
    accessKeyId: AWS_KEY,
    secretAccessKey: AWS_SECRET,
    now: AWS_NOW,
  });
  assert.equal(
    url,
    'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
      '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
      '&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
      '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
  );
});

test('presignGet gives a 300-second virtual-host link on the Railway endpoint', () => {
  const url = new URL(createS3(RAILWAY).presignGet('job-photos/abc/1-before.jpg', 300, FIXED_NOW));
  assert.equal(url.protocol, 'https:');
  assert.equal(url.host, 'bkt.t3.storageapi.dev');
  assert.equal(url.pathname, '/job-photos/abc/1-before.jpg');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  assert.equal(url.searchParams.get('X-Amz-Credential'), 'AKID/20261201/auto/s3/aws4_request');
  assert.ok(url.searchParams.get('X-Amz-Credential')!.includes('/auto/s3/aws4_request'));
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
  assert.equal(url.searchParams.get('X-Amz-Date'), '20261201T102030Z');
  assert.match(url.searchParams.get('X-Amz-Signature')!, /^[0-9a-f]{64}$/);
  assert.ok(!url.href.includes('shh'));
});

test('presignGet rejects expiry outside 1..604800 seconds', () => {
  const s3 = createS3(RAILWAY);
  for (const bad of [0, -1, 1.5, 604801]) assert.throws(() => s3.presignGet('k', bad), RangeError);
});

test('put and remove go to the virtual-host URL on the Railway endpoint', async () => {
  const seen: { url: string; method: string }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), method: init?.method ?? 'GET' });
    return new Response(null, { status: init?.method === 'DELETE' ? 204 : 200 });
  }) as typeof fetch;
  const s3 = createS3(RAILWAY, fakeFetch);
  await s3.put('job-photos/abc/1-before.jpg', Buffer.from('x'), 'image/jpeg');
  await s3.remove('job-photos/abc/1-before.jpg');
  assert.deepEqual(seen, [
    { url: 'https://bkt.t3.storageapi.dev/job-photos/abc/1-before.jpg', method: 'PUT' },
    { url: 'https://bkt.t3.storageapi.dev/job-photos/abc/1-before.jpg', method: 'DELETE' },
  ]);
});

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };

async function fakeS3(status: (req: http.IncomingMessage) => number) {
  const seen: Seen[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(status(req));
    res.end();
  });
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, endpoint };
}

test('put sends a signed PUT over real HTTP (path style on a local endpoint)', async () => {
  const fake = await fakeS3(() => 200);
  const s3 = createS3({ ...RAILWAY, endpoint: fake.endpoint });
  const body = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01, 0x02]);
  await s3.put('job-photos/abc/1-before.jpg', body, 'image/jpeg');

  assert.equal(fake.seen.length, 1);
  const got = fake.seen[0];
  assert.equal(got.method, 'PUT');
  assert.equal(got.url, '/bkt/job-photos/abc/1-before.jpg');
  assert.deepEqual(got.body, body);
  assert.equal(got.headers['x-amz-content-sha256'], createHash('sha256').update(body).digest('hex'));
  assert.equal(got.headers['content-type'], 'image/jpeg');
  assert.match(String(got.headers.authorization), /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request, /);

  // Re-sign from what actually arrived (including the Host header fetch sent): it must match.
  const amzDate = String(got.headers['x-amz-date']);
  const resigned = signHeaders({
    method: 'PUT',
    host: String(got.headers.host),
    path: got.url,
    headers: { 'content-type': String(got.headers['content-type']) },
    payloadHash: String(got.headers['x-amz-content-sha256']),
    region: 'auto',
    accessKeyId: 'AKID',
    secretAccessKey: 'shh',
    now: new Date(`${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`),
  });
  assert.equal(got.headers.authorization, resigned.authorization);
});

test('remove sends DELETE and tolerates 404; failures reject without leaking secrets', async () => {
  const fake = await fakeS3((req) => (req.method === 'DELETE' ? (req.url!.includes('gone') ? 404 : 204) : 403));
  const s3 = createS3({ ...RAILWAY, endpoint: fake.endpoint });
  await s3.remove('receipts/receipts/1.jpg');
  await s3.remove('receipts/gone.jpg');
  assert.deepEqual(
    fake.seen.map((s) => `${s.method} ${s.url}`),
    ['DELETE /bkt/receipts/receipts/1.jpg', 'DELETE /bkt/receipts/gone.jpg'],
  );
  await assert.rejects(s3.put('k', Buffer.from('x'), 'image/jpeg'), (err: Error) => {
    assert.match(err.message, /403/);
    assert.ok(!err.message.includes('shh'));
    return true;
  });
});

test('head is a signed HEAD: 200 is true, 404 is false, anything else rejects', async () => {
  const fake = await fakeS3((req) => (req.url!.includes('gone') ? 404 : req.url!.includes('boom') ? 403 : 200));
  const s3 = createS3({ ...RAILWAY, endpoint: fake.endpoint });
  assert.equal(await s3.head('job-photos/abc/1-before.jpg'), true);
  assert.equal(await s3.head('job-photos/gone.jpg'), false);
  await assert.rejects(s3.head('job-photos/boom.jpg'), (err: Error) => {
    assert.match(err.message, /HEAD failed with status 403/);
    assert.ok(!err.message.includes('shh'));
    return true;
  });
  assert.deepEqual(
    fake.seen.map((s) => `${s.method} ${s.url}`),
    ['HEAD /bkt/job-photos/abc/1-before.jpg', 'HEAD /bkt/job-photos/gone.jpg', 'HEAD /bkt/job-photos/boom.jpg'],
  );
  assert.match(String(fake.seen[0].headers.authorization), /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, /);
  assert.equal(fake.seen[0].headers['x-amz-content-sha256'], sha256Hex(''));
});
