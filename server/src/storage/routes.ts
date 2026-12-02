import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.ts';
import type { Config } from '../config.ts';
import { HttpError, type Router } from '../http/router.ts';
import { createS3, type S3 } from './s3.ts';

const BUCKETS = new Set(['job-photos', 'receipts']);
const PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/;
const UPLOAD_LIMIT = 6_000_000;
const MAX_LINK_SECONDS = 300;
const MAX_REMOVE_PATHS = 100;

/** Hex HMAC-SHA256 of the photo id: the `sig` of an invoice photo link `/api/p?id=&sig=`. */
export function photoLinkSig(secret: string, photoId: string): string {
  return createHmac('sha256', secret).update(photoId, 'utf8').digest('hex');
}

function checkBucket(value: unknown): string {
  if (typeof value !== 'string' || !BUCKETS.has(value)) throw new HttpError(400, 'BAD_BUCKET', 'Unknown bucket');
  return value;
}

function checkPath(value: unknown): string {
  if (typeof value !== 'string' || !PATH_RE.test(value) || value.includes('..')) {
    throw new HttpError(400, 'BAD_PATH', 'Invalid file path');
  }
  return value;
}

// The app's bucket names become top-level prefixes inside the one Railway bucket.
const objectKey = (bucket: string, path: string) => `${bucket}/${path}`;

const notFound = () => new HttpError(404, 'NOT_FOUND', 'Not found');

function fields(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

export function registerStorageRoutes(r: Router, deps: { db: Db; config: Config; fetchImpl?: typeof fetch }): void {
  const { db, config } = deps;
  const s3 = config.storage ? createS3(config.storage, deps.fetchImpl) : null;

  function requireS3(): S3 {
    if (!s3) throw new HttpError(503, 'STORAGE_UNCONFIGURED', 'File storage is not configured');
    return s3;
  }

  // Bucket failures become 502; only the status/message is logged, never a URL or credential.
  async function bucketCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      console.error('storage request failed:', err instanceof Error ? err.message : 'unknown error');
      throw new HttpError(502, 'STORAGE_ERROR', 'Storage request failed');
    }
  }

  // Signing needs a DB row that holds the path, so the bucket is never asked about a key the
  // app does not know. Only then is the bucket asked (HEAD) whether the file is really there:
  // a row whose file was lost in the Supabase pause gives a clean 404, not a link to a 404.
  async function pathIsLive(bucket: string, path: string): Promise<boolean> {
    const sql =
      bucket === 'job-photos'
        ? 'select 1 from photos where storage_path = $1 and deleted_at is null limit 1'
        : 'select 1 from expenses where receipt_path = $1 limit 1';
    const { rows } = await db.query(sql, [path]);
    return rows.length > 0;
  }

  r.add(
    'POST',
    '/api/storage/upload',
    async (ctx) => {
      const store = requireS3();
      const bucket = checkBucket(ctx.url.searchParams.get('bucket'));
      const path = checkPath(ctx.url.searchParams.get('path'));
      const declared = (ctx.req.headers['content-type'] ?? '').split(';')[0].trim();
      const contentType = CONTENT_TYPE_RE.test(declared) ? declared : 'application/octet-stream';
      await bucketCall(() => store.put(objectKey(bucket, path), ctx.body as Buffer, contentType));
      return { status: 200, json: { data: { path } } };
    },
    { auth: true, rawBody: UPLOAD_LIMIT },
  );

  r.add(
    'POST',
    '/api/storage/sign',
    async (ctx) => {
      const store = requireS3();
      const body = fields(ctx.body);
      const bucket = checkBucket(body.bucket);
      const path = checkPath(body.path);
      const expiresIn = body.expiresIn;
      if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn < 1) {
        throw new HttpError(400, 'BAD_EXPIRES', 'expiresIn must be a positive number of seconds');
      }
      if (!(await pathIsLive(bucket, path))) throw notFound();
      const key = objectKey(bucket, path);
      if (!(await bucketCall(() => store.head(key)))) throw notFound();
      const seconds = Math.min(MAX_LINK_SECONDS, Math.floor(expiresIn));
      return { status: 200, json: { data: { signedUrl: store.presignGet(key, seconds) } } };
    },
    { auth: true },
  );

  r.add(
    'POST',
    '/api/storage/remove',
    async (ctx) => {
      const store = requireS3();
      const body = fields(ctx.body);
      const bucket = checkBucket(body.bucket);
      const { paths } = body;
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_REMOVE_PATHS) {
        throw new HttpError(400, 'BAD_PATH', `paths must be a list of 1 to ${MAX_REMOVE_PATHS} file paths`);
      }
      const checked = paths.map(checkPath);
      for (const path of checked) await bucketCall(() => store.remove(objectKey(bucket, path)));
      return { status: 200, json: { data: null } };
    },
    { auth: true },
  );

  // Invoice photo link: no session (the customer opens it from the Stripe invoice). The HMAC
  // is checked before the DB is touched, so a caller without the secret learns nothing.
  r.add('GET', '/api/p', async (ctx) => {
    const secret = config.photoLinkSecret;
    const store = requireS3();
    if (!secret) throw new HttpError(503, 'STORAGE_UNCONFIGURED', 'Photo links are not configured');
    const id = ctx.url.searchParams.get('id') ?? '';
    const given = Buffer.from(ctx.url.searchParams.get('sig') ?? '', 'utf8');
    const expected = Buffer.from(photoLinkSig(secret, id), 'utf8');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw notFound();
    if (!UUID_RE.test(id)) throw notFound();
    const { rows } = await db.query<{ storage_path: string }>(
      'select storage_path from photos where id = $1 and deleted_at is null',
      [id],
    );
    if (rows.length === 0) throw notFound();
    const key = objectKey('job-photos', rows[0].storage_path);
    if (!(await bucketCall(() => store.head(key)))) throw notFound();
    const location = store.presignGet(key, MAX_LINK_SECONDS);
    return { status: 302, headers: { Location: location } };
  });
}
