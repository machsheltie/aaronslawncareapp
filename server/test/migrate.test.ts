import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { runMigrations } from '../src/migrate.ts';
import { createTestDb, wrapPglite } from './helpers.ts';

const dir = new URL('../migrations/', import.meta.url);

test('applies each migration once', async () => {
  const pg = new PGlite();
  const db = wrapPglite(pg);
  assert.deepEqual(await runMigrations(db, dir), ['001_auth.sql', '002_business.sql', '003_customer_archive.sql', '004_jobs_unique_schedule_date.sql', '005_quote_visit_prospects.sql', '006_invoice_payment_conflict.sql', '007_invoice_one_live_per_job.sql', '008_jobs_cancel_reason.sql', '009_invoice_conflict_link_open.sql', '010_jobs_cancel_reason_schedule_edit.sql', '011_customer_soft_delete_archives.sql', '012_quote_visit_converted.sql']);
  assert.deepEqual(await runMigrations(db, dir), []);
  await pg.close();
});

test('creates auth tables', async () => {
  const db = await createTestDb();
  const { rows } = await db.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema='public'",
  );
  const names = rows.map((r) => r.table_name);
  for (const t of ['app_users', 'sessions', 'login_attempts', 'schema_migrations']) {
    assert.ok(names.includes(t), `missing ${t}`);
  }
  await db.close();
});

test('email is unique case-insensitively', async () => {
  const db = await createTestDb();
  await db.query("insert into app_users (email, password_hash) values ('a@x.com', 'h')");
  await assert.rejects(db.query("insert into app_users (email, password_hash) values ('A@X.com', 'h')"));
  await db.close();
});
