import bcrypt from 'bcryptjs';
import type { Db } from '../db.ts';
import type { Config } from '../config.ts';
import { HttpError, type Router } from '../http/router.ts';
import { clearSessionCookie, sessionCookie } from '../http/cookies.ts';
import { verifyPassword } from './passwords.ts';
import { createSession, deleteSession } from './sessions.ts';
import { markAttemptSucceeded, reserveLoginAttempt } from './rateLimit.ts';

// Compared against when the email is unknown so both failure paths cost one bcrypt compare.
// Cost 10 matches the hashes migrated from Supabase (nearly every real user): a cost-12 dummy
// made unknown emails ~4x slower than known ones, revealing which emails exist.
// New hashes (passwords.ts) stay at cost 12.
export const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10);

export function registerAuthRoutes(r: Router, deps: { db: Db; config: Config; now?: () => Date }): void {
  const { db, config } = deps;
  const now = deps.now ?? (() => new Date());

  r.add('POST', '/api/auth/login', async (ctx) => {
    const body = (ctx.body ?? {}) as { email?: unknown; password?: unknown };
    if (typeof body.email !== 'string' || typeof body.password !== 'string' || !body.email.trim() || !body.password) {
      throw new HttpError(400, 'BAD_REQUEST', 'Email and password are required');
    }
    const email = body.email.trim().toLowerCase();

    const attempt = await reserveLoginAttempt(db, email, ctx.ip, now());
    if (attempt.blocked) {
      throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts. Try again later.');
    }

    const { rows } = await db.query<{ id: string; email: string; password_hash: string }>(
      'select id, email, password_hash from app_users where lower(email) = $1',
      [email],
    );
    const user = rows[0];
    const ok = await verifyPassword(body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      throw new HttpError(401, 'INVALID_LOGIN', 'Invalid email or password');
    }

    await markAttemptSucceeded(db, attempt.id);
    const { token } = await createSession(db, user.id, now());
    return {
      status: 200,
      json: { user: { id: user.id, email: user.email } },
      headers: { 'Set-Cookie': sessionCookie(token, config.cookieSecure) },
    };
  });

  r.add('POST', '/api/auth/logout', async (ctx) => {
    const token = ctx.cookies.alc_session;
    if (token) await deleteSession(db, token);
    return { status: 200, json: { ok: true }, headers: { 'Set-Cookie': clearSessionCookie(config.cookieSecure) } };
  });

  r.add('GET', '/api/auth/session', async (ctx) => ({ status: 200, json: { user: ctx.user } }), { auth: true });
}
