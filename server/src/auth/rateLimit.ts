import type { Db } from '../db.ts';

const WINDOW_MS = 15 * 60 * 1000;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_PER_EMAIL = 5;
const MAX_PER_IP = 20;
// A trusted device skips the normal limits so strangers' failures cannot lock it out. Its own
// failures are still recorded, and past this many in the window even it is stopped, so a stolen
// cookie cannot be used to guess passwords (and burn bcrypt CPU) without limit. Strangers are
// capped at MAX_PER_EMAIL recorded failures, so only trusted-device failures can reach this.
const MAX_PER_EMAIL_TRUSTED = 50;

// Reserve-first: insert the attempt as a failure before any slow work so concurrent
// requests see it. Counts include the reserved row, so blocked means count > max.
// A blocked reservation is deleted (blocked attempts are not recorded).
// Callers pass an already-normalized (trim + lowercase) email.
// Also prunes attempts older than 24 hours, so the table stays small.
export async function reserveLoginAttempt(
  db: Db,
  email: string,
  ip: string,
  now: Date,
  opts: { trusted?: boolean } = {},
): Promise<{ id: string; blocked: boolean }> {
  await db.query('delete from login_attempts where attempted_at < $1', [new Date(now.getTime() - RETENTION_MS)]);
  const { rows: inserted } = await db.query<{ id: string }>(
    'insert into login_attempts (email, ip, succeeded, attempted_at) values ($1, $2, false, $3) returning id::text as id',
    [email, ip, now],
  );
  const id = inserted[0].id;
  const since = new Date(now.getTime() - WINDOW_MS);
  const { rows } = await db.query<{ by_email: string; by_ip: string }>(
    `select
       count(*) filter (where email = $1)::text as by_email,
       count(*) filter (where ip = $2)::text as by_ip
     from login_attempts
     where succeeded = false and attempted_at > $3 and (email = $1 or ip = $2)`,
    [email, ip, since],
  );
  const byEmail = Number(rows[0].by_email);
  const blocked = opts.trusted
    ? byEmail > MAX_PER_EMAIL_TRUSTED
    : byEmail > MAX_PER_EMAIL || Number(rows[0].by_ip) > MAX_PER_IP;
  if (blocked) await db.query('delete from login_attempts where id = $1', [id]);
  return { id, blocked };
}

export async function markAttemptSucceeded(db: Db, id: string): Promise<void> {
  await db.query('update login_attempts set succeeded = true where id = $1', [id]);
}
