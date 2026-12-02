import { createHmac, timingSafeEqual } from 'node:crypto';

export const TRUSTED_COOKIE_NAME = 'alc_trusted';
export const TRUSTED_MAX_AGE_S = 180 * 24 * 60 * 60;
const MIN_SECRET_LENGTH = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The HMAC key for trusted-device cookies, from TRUSTED_DEVICE_SECRET. Null when unset or shorter
 * than 32 characters: the feature is then off (no cookie is issued, none is honored) and the
 * normal login limits apply to everyone.
 */
export function loadTrustedDeviceSecret(env: NodeJS.ProcessEnv): string | null {
  const s = env.TRUSTED_DEVICE_SECRET;
  return s && s.length >= MIN_SECRET_LENGTH ? s : null;
}

const mac = (secret: string, payload: string): Buffer => createHmac('sha256', secret).update(payload).digest();

// Cookie value: <user id>.<expiry, unix seconds>.<base64url HMAC-SHA256 over the first two parts>.
export function signTrustedDevice(userId: string, secret: string, now: Date): string {
  const exp = Math.floor(now.getTime() / 1000) + TRUSTED_MAX_AGE_S;
  const payload = `${userId}.${exp}`;
  return `${payload}.${mac(secret, payload).toString('base64url')}`;
}

/** Returns the user id the cookie is bound to, or null if it is malformed, forged or expired. */
export function verifyTrustedDevice(value: string | undefined, secret: string | null, now: Date): string | null {
  if (!value || !secret) return null;
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [userId, expRaw, sig] = parts;
  if (!UUID.test(userId) || !/^\d{1,12}$/.test(expRaw)) return null;
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(secret, `${userId}.${expRaw}`);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (Number(expRaw) * 1000 <= now.getTime()) return null;
  return userId.toLowerCase();
}

export function trustedDeviceCookie(value: string, secure: boolean): string {
  return [
    `${TRUSTED_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${TRUSTED_MAX_AGE_S}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}
