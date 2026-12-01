import type { Db } from '../db.ts';

const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_EMAIL = 5;
const MAX_PER_IP = 20;

// Callers pass an already-normalized (trim + lowercase) email.
export async function isLoginBlocked(db: Db, email: string, ip: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - WINDOW_MS);
  const { rows } = await db.query<{ by_email: string; by_ip: string }>(
    `select
       count(*) filter (where email = $1)::text as by_email,
       count(*) filter (where ip = $2)::text as by_ip
     from login_attempts
     where succeeded = false and attempted_at > $3 and (email = $1 or ip = $2)`,
    [email, ip, since],
  );
  return Number(rows[0].by_email) >= MAX_PER_EMAIL || Number(rows[0].by_ip) >= MAX_PER_IP;
}

export async function recordLoginAttempt(db: Db, email: string, ip: string, succeeded: boolean): Promise<void> {
  await db.query('insert into login_attempts (email, ip, succeeded) values ($1, $2, $3)', [email, ip, succeeded]);
}
