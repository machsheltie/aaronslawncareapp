import type { Db } from '../db.ts';
import { ipBucketKey } from '../http/ipBucket.ts';

// Deletes the recorded failed login attempts that keep an email (and optionally an IP) locked out.
// With dryRun it only counts them. Used by scripts/unlock-login.ts.
export async function unlockLogin(
  db: Db,
  email: string,
  opts: { ip?: string; dryRun?: boolean } = {},
): Promise<{ email: string; ip: string | null; matched: number; deleted: number }> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) throw new Error('Email is required');
  // Attempts are stored under the address's bucket key (an IPv6 /64), so look it up the same way.
  const ip = opts.ip?.trim() ? ipBucketKey(opts.ip.trim()) : null;
  const where = 'succeeded = false and (email = $1 or ($2::text is not null and ip = $2))';
  const { rows } = await db.query<{ n: string }>(`select count(*)::text as n from login_attempts where ${where}`, [normalized, ip]);
  const matched = Number(rows[0].n);
  if (opts.dryRun || matched === 0) return { email: normalized, ip, matched, deleted: 0 };
  // `deleted` is the delete's own row count; `matched` is the earlier count, which can differ.
  const { rows: gone } = await db.query(`delete from login_attempts where ${where} returning 1`, [normalized, ip]);
  return { email: normalized, ip, matched, deleted: gone.length };
}
