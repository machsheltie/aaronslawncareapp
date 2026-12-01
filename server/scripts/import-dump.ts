// Imports a Supabase plain-SQL dump into the Railway Postgres business tables and app_users.
//
// Usage: node scripts/import-dump.ts <dumpPath> [--replace]
// Reads DATABASE_PUBLIC_URL, then DATABASE_URL. Prints per-table counts only, never row data.
import fs from 'node:fs';
import pg from 'pg';
import { pgTypes } from '../src/db.ts';
import { runMigrations } from '../src/migrate.ts';
import { importDump } from '../src/importDump.ts';
import { cliDatabaseUrl } from './passwordInput.ts';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const replace = args.includes('--replace');
  const dumpPath = args.find((a) => !a.startsWith('--'));
  if (!dumpPath) throw new Error('Usage: node scripts/import-dump.ts <dumpPath> [--replace]');
  const sql = fs.readFileSync(dumpPath, 'utf8');
  // One client, not a pool: begin/commit must stay on the same connection.
  const client = new pg.Client({ connectionString: cliDatabaseUrl(process.env), types: pgTypes });
  await client.connect();
  try {
    const db = {
      async query<R = Record<string, unknown>>(text: string, params?: unknown[]) {
        const res = await client.query(text, params);
        return { rows: res.rows as R[] };
      },
    };
    await runMigrations(db, new URL('../migrations/', import.meta.url));
    const { counts, users } = await importDump(db, sql, { replace });
    for (const [table, n] of Object.entries(counts)) console.log(`${table}: ${n}`);
    for (const email of users.imported) console.log(`user imported: ${email}`);
    for (const u of users.skipped) console.log(`user skipped: ${u.email ?? '(no email)'} (${u.reason})`);
  } finally {
    await client.end();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
