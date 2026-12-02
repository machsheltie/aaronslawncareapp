import { createHmac, timingSafeEqual } from 'node:crypto';

// A real x-nf-sign is a few hundred characters; anything far longer is not worth parsing.
const MAX_TOKEN_LENGTH = 4096;
const SEGMENT = /^[A-Za-z0-9_-]+$/;

function decodeJsonObject(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * True only for an x-nf-sign header that Netlify's signed proxy redirect made with this secret and
 * that has not expired. The header is a compact JWS: base64url(header).base64url(payload).signature,
 * HMAC-SHA256 with the secret, payload { deploy_context, exp, iss: "netlify", netlify_id, site_url }.
 * Only alg HS256 is accepted, `iss` must be "netlify", and `exp` (Unix seconds) must be a number
 * later than `nowMs`. With no secret configured nothing is valid (fail closed). Never throws.
 */
export function verifyNetlifySignature(token: string | undefined, secret: string | null, nowMs: number): boolean {
  if (!secret || typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((p) => SEGMENT.test(p))) return false;
  const [headerB64, payloadB64, signatureB64] = parts;

  const header = decodeJsonObject(headerB64);
  if (header?.alg !== 'HS256') return false;

  const given = Buffer.from(signatureB64, 'base64url');
  const expected = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;

  const payload = decodeJsonObject(payloadB64);
  if (payload?.iss !== 'netlify') return false;
  const exp = payload.exp;
  return typeof exp === 'number' && Number.isFinite(exp) && exp * 1000 > nowMs;
}
