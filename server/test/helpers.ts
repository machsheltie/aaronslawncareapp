import { PGlite } from '@electric-sql/pglite';
import { PG_TYPE_PARSERS, type Db } from '../src/db.ts';
import { runMigrations } from '../src/migrate.ts';

// Same result shapes as createPgDb: date as 'YYYY-MM-DD', numeric and int8 as numbers.
const options = { parsers: PG_TYPE_PARSERS as Record<number, (value: string) => unknown> };

// Wraps PGlite as a Db. Param-less calls use exec() (simple protocol) so
// multi-statement migration files run, matching node-postgres behaviour.
export function wrapPglite(pg: PGlite): Db {
  return {
    async query<R = Record<string, unknown>>(text: string, params?: unknown[]) {
      if (!params || params.length === 0) {
        const results = await pg.exec(text, options);
        const last = results[results.length - 1];
        return { rows: (last?.rows ?? []) as R[] };
      }
      const res = await pg.query<R>(text, params, options);
      return { rows: res.rows };
    },
  };
}

// Migrations that need the business tables; the default test db skips them.
const BUSINESS_MIGRATIONS = new Set(['002_business.sql', '003_customer_archive.sql', '004_jobs_unique_schedule_date.sql', '005_quote_visit_prospects.sql', '006_invoice_payment_conflict.sql', '007_invoice_one_live_per_job.sql', '008_jobs_cancel_reason.sql', '009_invoice_conflict_link_open.sql']);

export async function createTestDb(opts: { business?: boolean } = {}): Promise<Db & { close(): Promise<void> }> {
  const pg = new PGlite();
  const db = wrapPglite(pg);
  await runMigrations(db, new URL('../migrations/', import.meta.url), (f) =>
    Boolean(opts.business) || !BUSINESS_MIGRATIONS.has(f),
  );
  return { ...db, close: () => pg.close() };
}
