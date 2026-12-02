import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_MS = 30 * DAY_MS;
// Sliding sessions: a session used with less than this left is pushed out to a full SESSION_MS again,
// so an active user is never logged out. Above it nothing is written, which keeps most requests read-only.
const RENEW_WITHIN_MS = 7 * DAY_MS;

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export async function createSession(db: Db, userId: string, now: Date): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + SESSION_MS);
  await db.query('insert into sessions (token_hash, user_id, created_at, expires_at) values ($1, $2, $3, $4)', [
    hashToken(token),
    userId,
    now,
    expiresAt,
  ]);
  return { token, expiresAt };
}

/**
 * The user a session token belongs to, or null when it is missing, unknown or expired.
 * A valid session with less than 7 days left is extended to now + 30 days (one update, only then);
 * `renewed` is true when that happened, so the caller re-issues the cookie with the new lifetime.
 */
export async function getSessionUser(
  db: Db,
  token: string | undefined,
  now: Date,
): Promise<{ id: string; email: string; renewed: boolean } | null> {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const { rows } = await db.query<{ id: string; email: string; expires_at: Date | string }>(
    `select u.id, u.email, s.expires_at from sessions s join app_users u on u.id = s.user_id
     where s.token_hash = $1 and s.expires_at > $2`,
    [tokenHash, now],
  );
  const row = rows[0];
  if (!row) return null;
  const user = { id: row.id, email: row.email };
  if (new Date(row.expires_at).getTime() - now.getTime() >= RENEW_WITHIN_MS) return { ...user, renewed: false };

  // Guarded on expires_at so a session deleted (logout) or expired since the select is not revived.
  const extended = await db.query<{ token_hash: string }>(
    'update sessions set expires_at = $2 where token_hash = $1 and expires_at > $3 returning token_hash',
    [tokenHash, new Date(now.getTime() + SESSION_MS), now],
  );
  return { ...user, renewed: extended.rows.length > 0 };
}

export async function deleteSession(db: Db, token: string): Promise<void> {
  await db.query('delete from sessions where token_hash = $1', [hashToken(token)]);
}
