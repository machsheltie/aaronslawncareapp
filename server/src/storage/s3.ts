/**
 * AWS Signature Version 4 for the Railway storage bucket (S3 API), with node:crypto and no SDK.
 * Ported from Equoria's s3RequestSigner.mjs (header signing, signing key), plus query-string
 * presigning (UNSIGNED-PAYLOAD), DELETE and HEAD. Only single-object PUT, DELETE, HEAD and presigned GET.
 *
 * Secrets never leave this module except inside a signature, and nothing here logs.
 */
import { createHash, createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import type { Config } from '../config.ts';

const ALGORITHM = 'AWS4-HMAC-SHA256';
const REGION = 'auto';
const MAX_PRESIGN_SECONDS = 604_800; // SigV4's limit: 7 days

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

// kSigning = HMAC(HMAC(HMAC(HMAC("AWS4" + secret, date), region), service), "aws4_request")
export function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Buffer {
  const dateKey = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, service);
  return hmac(serviceKey, 'aws4_request');
}

// SigV4 URI encoding: every byte except A-Z a-z 0-9 - . _ ~ is %XX with upper-case hex.
function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

// 'job-photos/a b.jpg' -> '/job-photos/a%20b.jpg' (slashes kept).
export function encodeObjectPath(key: string): string {
  return `/${key.replace(/^\/+/, '').split('/').map(uriEncode).join('/')}`;
}

function amzDateParts(now: Date): { amzDate: string; dateStamp: string } {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

type Credentials = { region: string; accessKeyId: string; secretAccessKey: string; service?: string };

function sign(c: Credentials, now: Date, canonicalRequest: string) {
  const service = c.service ?? 's3';
  const { amzDate, dateStamp } = amzDateParts(now);
  const scope = `${dateStamp}/${c.region}/${service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', deriveSigningKey(c.secretAccessKey, dateStamp, c.region, service))
    .update(stringToSign, 'utf8')
    .digest('hex');
  return { signature, credential: `${c.accessKeyId}/${scope}` };
}

/**
 * Signs one request in the Authorization header. Returns the headers to send: the extra
 * headers (lower-cased), host, x-amz-content-sha256, x-amz-date and authorization.
 * `path` is already encoded (encodeObjectPath); `host` is the Host header exactly as sent.
 */
export function signHeaders(
  input: Credentials & {
    method: string;
    host: string;
    path: string;
    headers?: Record<string, string>;
    payloadHash: string;
    now: Date;
  },
): Record<string, string> {
  const { amzDate } = amzDateParts(input.now);
  const toSign = new Map<string, string>();
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    toSign.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '));
  }
  toSign.set('host', input.host);
  toSign.set('x-amz-content-sha256', input.payloadHash);
  toSign.set('x-amz-date', amzDate);

  const names = [...toSign.keys()].sort();
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    input.method.toUpperCase(),
    input.path,
    '', // no query string
    names.map((n) => `${n}:${toSign.get(n)}\n`).join(''),
    signedHeaders,
    input.payloadHash,
  ].join('\n');
  const { signature, credential } = sign(input, input.now, canonicalRequest);

  const out: Record<string, string> = Object.fromEntries(toSign);
  out.authorization = `${ALGORITHM} Credential=${credential}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

/** A presigned URL (query-string auth, UNSIGNED-PAYLOAD, only `host` signed). */
export function presignUrl(
  input: Credentials & {
    method: string;
    protocol: string;
    host: string;
    path: string;
    expiresSeconds: number;
    now: Date;
  },
): string {
  const { expiresSeconds } = input;
  if (!Number.isInteger(expiresSeconds) || expiresSeconds < 1 || expiresSeconds > MAX_PRESIGN_SECONDS) {
    throw new RangeError(`expiresSeconds must be an integer from 1 to ${MAX_PRESIGN_SECONDS}`);
  }
  const { amzDate, dateStamp } = amzDateParts(input.now);
  const params: Record<string, string> = {
    'X-Amz-Algorithm': ALGORITHM,
    'X-Amz-Credential': `${input.accessKeyId}/${dateStamp}/${input.region}/${input.service ?? 's3'}/aws4_request`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSeconds),
    'X-Amz-SignedHeaders': 'host',
  };
  const query = Object.keys(params)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(params[k])}`)
    .join('&');
  const canonicalRequest = [
    input.method.toUpperCase(),
    input.path,
    query,
    `host:${input.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const { signature } = sign(input, input.now, canonicalRequest);
  return `${input.protocol}//${input.host}${input.path}?${query}&X-Amz-Signature=${signature}`;
}

export type S3 = {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** True if the object exists (200), false if not (404); any other status throws. */
  head(key: string): Promise<boolean>;
  presignGet(key: string, expiresSeconds: number, now?: Date): string;
};

export function createS3(cfg: NonNullable<Config['storage']>, fetchImpl: typeof fetch = fetch): S3 {
  const endpoint = new URL(cfg.endpoint);
  const creds: Credentials = { region: REGION, accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey };
  // Railway is virtual-host style (<bucket>.<endpoint host>/<key>); an IP or localhost endpoint (a local fake) gets path style (<host>/<bucket>/<key>).
  const pathStyle = endpoint.hostname === 'localhost' || isIP(endpoint.hostname.replace(/^\[|\]$/g, '')) !== 0;

  function target(key: string) {
    const host = pathStyle ? endpoint.host : `${cfg.bucket}.${endpoint.host}`;
    const path = encodeObjectPath(pathStyle ? `${cfg.bucket}/${key}` : key);
    return { host, path, url: `${endpoint.protocol}//${host}${path}` };
  }

  async function send(method: 'PUT' | 'DELETE' | 'HEAD', key: string, body?: Buffer, contentType?: string): Promise<number> {
    const t = target(key);
    const headers = signHeaders({
      ...creds,
      method,
      host: t.host,
      path: t.path,
      headers: contentType ? { 'content-type': contentType } : {},
      payloadHash: sha256Hex(body ?? ''),
      now: new Date(),
    });
    delete headers.host; // fetch sets Host from the URL; it is the same value that was signed.
    // A Uint8Array view over the same bytes (no copy): fetch's BodyInit type does not take Buffer.
    const payload = body && new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.length);
    const res = await fetchImpl(t.url, { method, headers, body: payload });
    await res.arrayBuffer(); // drain so the connection can be reused
    return res.status;
  }

  return {
    async put(key, body, contentType) {
      const status = await send('PUT', key, body, contentType);
      if (status < 200 || status > 299) throw new Error(`S3 PUT failed with status ${status}`);
    },
    async remove(key) {
      const status = await send('DELETE', key);
      if ((status < 200 || status > 299) && status !== 404) throw new Error(`S3 DELETE failed with status ${status}`);
    },
    async head(key) {
      const status = await send('HEAD', key);
      if (status === 404) return false;
      if (status < 200 || status > 299) throw new Error(`S3 HEAD failed with status ${status}`);
      return true;
    },
    presignGet(key, expiresSeconds, now = new Date()) {
      const t = target(key);
      return presignUrl({ ...creds, method: 'GET', protocol: endpoint.protocol, host: t.host, path: t.path, expiresSeconds, now });
    },
  };
}
