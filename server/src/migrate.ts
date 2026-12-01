import { readdir, readFile } from 'node:fs/promises';
import type { Db } from './db.ts';

export async function runMigrations(
  db: Db,
  dir: URL,
  filter: (file: string) => boolean = () => true,
): Promise<string[]> {
  await db.query(
    'create table if not exists schema_migrations (name text primary key, applied_at timestamptz default now())',
  );
  const done = new Set(
    (await db.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name),
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql') && filter(f)).sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await readFile(new URL(file, dir), 'utf8');
    // One param-less multi-statement query runs as a single implicit transaction
    // (all-or-nothing) on one connection, so it is safe with a connection pool.
    const record = `insert into schema_migrations (name) values ('${file.replaceAll("'", "''")}');`;
    await db.query(`${sql}
;
${record}`);
    applied.push(file);
  }
  return applied;
}
