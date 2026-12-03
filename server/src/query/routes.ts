import type { Db } from '../db.ts';
import { HttpError, type Router } from '../http/router.ts';
import { compileQuery, type QueryRequest } from './compile.ts';
import type { Schema } from './schema.ts';

const SQLSTATE = /^[0-9A-Z]{5}$/;
// SQLSTATE classes caused by the request itself: data exception, integrity constraint,
// transaction rollback, syntax/access rule, and PL/pgSQL raise. These are safe to echo.
export const CLIENT_CLASSES = new Set(['22', '23', '40', '42', 'P0']);

// Errors raised by Postgres (pg or PGlite) carry a 5-character SQLSTATE and a severity.
export function isPgError(e: unknown): e is { code: string; message: string } {
  if (!(e instanceof Error)) return false;
  const { code, severity } = e as { code?: unknown; severity?: unknown };
  return typeof code === 'string' && SQLSTATE.test(code) && typeof severity === 'string';
}

export function registerQueryRoutes(r: Router, deps: { db: Db; schema: Schema }): void {
  r.add(
    'POST',
    '/api/query',
    async (ctx) => {
      const body = ctx.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new HttpError(400, 'BAD_REQUEST', 'Body must be a query object');
      }
      const q = body as QueryRequest;
      const compiled = compileQuery(q, deps.schema);

      let rows: Record<string, unknown>[];
      try {
        ({ rows } = await deps.db.query(compiled.text, compiled.values));
      } catch (e) {
        // Only the SQLSTATE and Postgres's own message go back: never SQL text or a stack.
        if (isPgError(e) && CLIENT_CLASSES.has(e.code.slice(0, 2))) throw new HttpError(400, e.code, e.message);
        // Anything else (connection, auth, resources, shutdown, internal, or a driver error
        // such as ECONNREFUSED) is the database's problem, and its message can name roles or
        // hosts, so it is logged here and the client only learns the database is unavailable.
        console.error('query failed:', e);
        throw new HttpError(503, 'DB_UNAVAILABLE', 'Database unavailable');
      }

      if (compiled.shape === 'bulk') {
        const n = Number(rows[0]?.n ?? 0);
        if (n > compiled.maxRows) {
          throw new HttpError(
            400,
            'BULK_UPDATE_TOO_MANY',
            `This update would change more than ${compiled.maxRows} rows, so nothing was changed`,
          );
        }
        return { status: 200, json: { data: null } };
      }
      if (compiled.shape === 'count') return { status: 200, json: { data: null, count: rows[0]?.count ?? 0 } };
      if (q.action !== 'select' && q.returning === undefined) return { status: 200, json: { data: null } };
      if (q.single === undefined) return { status: 200, json: { data: rows } };

      if (rows.length === 1) return { status: 200, json: { data: rows[0] } };
      if (rows.length === 0 && q.single === 'maybe') return { status: 200, json: { data: null } };
      throw new HttpError(
        406,
        'PGRST116',
        `JSON object requested, multiple (or no) rows returned (${rows.length > 1 ? 'more than 1' : '0'} rows)`,
      );
    },
    { auth: true },
  );
}
