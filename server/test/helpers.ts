import { PGlite } from '@electric-sql/pglite';
import type { Db } from '../src/db.ts';
import { runMigrations } from '../src/migrate.ts';

// Wraps PGlite as a Db. Param-less calls use exec() (simple protocol) so
// multi-statement migration files run, matching node-postgres behaviour.
export function wrapPglite(pg: PGlite): Db {
  return {
    async query<R = Record<string, unknown>>(text: string, params?: unknown[]) {
      if (!params || params.length === 0) {
        const results = await pg.exec(text);
        const last = results[results.length - 1];
        return { rows: (last?.rows ?? []) as R[] };
      }
      const res = await pg.query<R>(text, params);
      return { rows: res.rows };
    },
  };
}

export async function createTestDb(): Promise<Db & { close(): Promise<void> }> {
  const pg = new PGlite();
  const db = wrapPglite(pg);
  await runMigrations(db, new URL('../migrations/', import.meta.url));
  return { ...db, close: () => pg.close() };
}
