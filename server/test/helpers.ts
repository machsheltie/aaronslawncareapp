import { createHmac } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { PG_TYPE_PARSERS, type Db, type TxDb } from '../src/db.ts';
import { runMigrations } from '../src/migrate.ts';

// Same result shapes as createPgDb: date as 'YYYY-MM-DD', numeric and int8 as numbers.
const options = { parsers: PG_TYPE_PARSERS as Record<number, (value: string) => unknown> };

type PgliteLike = Pick<PGlite, 'query' | 'exec'>;

// Wraps PGlite (or one of its transactions) as a Db. Param-less calls use exec() (simple protocol)
// so multi-statement migration files run, matching node-postgres behaviour.
function wrapQueries(pg: PgliteLike): Db {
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

// PGlite as a TxDb: transaction() runs on PGlite's own transaction (BEGIN/COMMIT, ROLLBACK on a
// throw). PGlite is one connection, so a second transaction waits for the first to finish.
export function wrapPglite(pg: PGlite): TxDb {
  return {
    ...wrapQueries(pg),
    transaction: (fn) => pg.transaction((tx) => fn(wrapQueries(tx))),
  };
}

// Migrations that need the business tables; the default test db skips them.
const BUSINESS_MIGRATIONS = new Set(['002_business.sql', '003_customer_archive.sql', '004_jobs_unique_schedule_date.sql', '005_quote_visit_prospects.sql', '006_invoice_payment_conflict.sql', '007_invoice_one_live_per_job.sql', '008_jobs_cancel_reason.sql', '009_invoice_conflict_link_open.sql', '010_jobs_cancel_reason_schedule_edit.sql', '011_customer_soft_delete_archives.sql', '012_quote_visit_converted.sql']);

export async function createTestDb(opts: { business?: boolean } = {}): Promise<TxDb & { close(): Promise<void> }> {
  const pg = new PGlite();
  const db = wrapPglite(pg);
  await runMigrations(db, new URL('../migrations/', import.meta.url), (f) =>
    Boolean(opts.business) || !BUSINESS_MIGRATIONS.has(f),
  );
  return { ...db, close: () => pg.close() };
}

// The secret tests configure as NETLIFY_PROXY_SECRET (at least 32 characters).
export const PROXY_SECRET = 'test-netlify-proxy-secret-0123456789abcdef';

// An x-nf-sign value built the way Netlify's signed proxy redirects send it: a compact JWS,
// HMAC-SHA256 over base64url(header).base64url(payload), with Netlify's documented claims.
// Written here independently of src/, so the tests hold the server to the format, not to itself.
export function netlifySign(
  secret: string,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' },
): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const payload = {
    deploy_context: 'production',
    exp: Math.floor(Date.now() / 1000) + 300,
    iss: 'netlify',
    netlify_id: '00000000-0000-4000-8000-000000000000',
    site_url: 'https://site.example',
    ...claims,
  };
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}
