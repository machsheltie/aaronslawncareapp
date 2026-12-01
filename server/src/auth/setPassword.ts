import type { Db } from '../db.ts';
import { hashPassword } from './passwords.ts';

export const MIN_PASSWORD_LENGTH = 10;

// Creates the user or replaces their password. On update every session for that user is deleted.
// Db has no transactions, so the hash update and session delete are two sequential queries;
// if the second fails the new password is already in force and the caller sees the error.
export async function setPassword(db: Db, email: string, password: string): Promise<'created' | 'updated'> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) throw new Error('Email is required');
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const hash = await hashPassword(password);
  const { rows } = await db.query<{ id: string }>('select id from app_users where lower(email) = $1', [normalized]);
  const existing = rows[0];
  if (!existing) {
    await db.query('insert into app_users (email, password_hash) values ($1, $2)', [normalized, hash]);
    return 'created';
  }
  await db.query('update app_users set password_hash = $1 where id = $2', [hash, existing.id]);
  await db.query('delete from sessions where user_id = $1', [existing.id]);
  return 'updated';
}
