import pg from 'pg';

export type Db = {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
};

// Top-level columns get the same shapes as row_to_json/json_build_object embeds:
// date stays 'YYYY-MM-DD' (a JS Date would serialize as ...T00:00:00.000Z, breaking
// `new Date(x + 'T00:00:00')` and string dedupe in the app), numeric and int8 become numbers.
// timestamptz keeps pg's default (a Date). The PGlite test wrapper uses this same map.
export const PG_TYPE_PARSERS: Readonly<Record<number, (value: string) => unknown>> = {
  1082: (value) => value, // date
  1700: parseFloat, // numeric
  20: Number, // int8
};

// Per-pool type config, so the global pg.types stays untouched.
export const pgTypes: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    (format === undefined || format === 'text') && Object.hasOwn(PG_TYPE_PARSERS, oid)
      ? PG_TYPE_PARSERS[oid]
      : pg.types.getTypeParser(oid, format)) as pg.CustomTypesConfig['getTypeParser'],
};

export function poolConfig(url: string): pg.PoolConfig {
  return { connectionString: url, types: pgTypes, connectionTimeoutMillis: 10_000 };
}

export function createPgDb(url: string): Db & { end(): Promise<void> } {
  const pool = new pg.Pool(poolConfig(url));
  // Without a listener, an idle client's error (e.g. a Postgres restart) crashes the process.
  pool.on('error', (e) => console.error('pg pool error:', e.message));
  return {
    async query<R = Record<string, unknown>>(text: string, params?: unknown[]) {
      const res = await pool.query(text, params);
      return { rows: res.rows as R[] };
    },
    end: () => pool.end(),
  };
}
