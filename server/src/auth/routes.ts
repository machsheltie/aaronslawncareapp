import bcrypt from 'bcryptjs';
import type { Db } from '../db.ts';
import type { Config } from '../config.ts';
import { HttpError, type Router } from '../http/router.ts';
import { clearSessionCookie, sessionCookie } from '../http/cookies.ts';
import {
  TRUSTED_COOKIE_NAME,
  signTrustedDevice,
  trustedDeviceCookie,
  verifyTrustedDevice,
} from './trustedDevice.ts';
import { verifyPassword } from './passwords.ts';
import { createSession, deleteSession } from './sessions.ts';
import { markAttemptSucceeded, reserveLoginAttempt } from './rateLimit.ts';

// Compared against when the email is unknown so both failure paths cost one bcrypt compare.
// Cost 10 matches the hashes migrated from Supabase (nearly every real user): a cost-12 dummy
// made unknown emails ~4x slower than known ones, revealing which emails exist.
// New hashes (passwords.ts) stay at cost 12.
export const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10);

// RFC 5321 limit on an email address. Longer input is rejected before it is stored or hashed against.
const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_LENGTH = 1024;

export function registerAuthRoutes(
  r: Router,
  deps: {
    db: Db;
    config: Config;
    now?: () => Date;
    // HMAC key for the trusted-device cookie. Null or absent turns the feature off: no cookie is set
    // or honored, and the normal limits apply to every device.
    trustedDeviceSecret?: string | null;
  },
): void {
  const { db, config } = deps;
  const trustedSecret = deps.trustedDeviceSecret ?? null;
  const now = deps.now ?? (() => new Date());

  r.add('POST', '/api/auth/login', async (ctx) => {
    const body = (ctx.body ?? {}) as { email?: unknown; password?: unknown };
    if (typeof body.email !== 'string' || typeof body.password !== 'string' || !body.email.trim() || !body.password) {
      throw new HttpError(400, 'BAD_REQUEST', 'Email and password are required');
    }
    if (body.email.length > MAX_EMAIL_LENGTH * 4 || body.password.length > MAX_PASSWORD_LENGTH) {
      throw new HttpError(400, 'BAD_REQUEST', 'Email or password is too long');
    }
    const email = body.email.trim().toLowerCase();
    if (email.length > MAX_EMAIL_LENGTH) {
      throw new HttpError(400, 'BAD_REQUEST', 'Email is too long');
    }

    // Cheap checks first: one indexed lookup and an HMAC, then the limit counters, and only then bcrypt.
    const { rows } = await db.query<{ id: string; email: string; password_hash: string }>(
      'select id, email, password_hash from app_users where lower(email) = $1',
      [email],
    );
    const user = rows[0];
    const trusted =
      user !== undefined && verifyTrustedDevice(ctx.cookies[TRUSTED_COOKIE_NAME], trustedSecret, now()) === user.id;

    const attempt = await reserveLoginAttempt(db, email, ctx.ip, now(), { trusted });
    if (attempt.blocked) {
      throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts. Try again later.');
    }

    const ok = await verifyPassword(body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      throw new HttpError(401, 'INVALID_LOGIN', 'Invalid email or password');
    }

    await markAttemptSucceeded(db, attempt.id);
    const { token } = await createSession(db, user.id, now());
    return {
      status: 200,
      json: { user: { id: user.id, email: user.email } },
      headers: {
        'Set-Cookie': [
          sessionCookie(token, config.cookieSecure),
          ...(trustedSecret
            ? [trustedDeviceCookie(signTrustedDevice(user.id, trustedSecret, now()), config.cookieSecure)]
            : []),
        ],
      },
    };
  });

  r.add('POST', '/api/auth/logout', async (ctx) => {
    const token = ctx.cookies.alc_session;
    if (token) await deleteSession(db, token);
    return { status: 200, json: { ok: true }, headers: { 'Set-Cookie': clearSessionCookie(config.cookieSecure) } };
  });

  r.add('GET', '/api/auth/session', async (ctx) => ({ status: 200, json: { user: ctx.user } }), { auth: true });
}
