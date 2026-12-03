import pg from 'pg';

export type Db = {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
};

/**
 * A Db that can also run several queries as one transaction (alc-34e). `fn` gets a Db bound to one
 * connection between BEGIN and COMMIT; if `fn` throws, everything it did is rolled back and the
 * error is rethrown. Queries made through the outer Db inside `fn` run outside the transaction.
 */
export type TxDb = Db & {
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
};

type PoolClientLike = {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  release(err?: Error | boolean): void;
};

async function inTransaction<T>(client: PoolClientLike, fn: (tx: Db) => Promise<T>): Promise<T> {
  const tx: Db = {
    async query<R = Record<string, unknown>>(text: string, params?: unknown[]) {
      const res = await client.query(text, params);
      return { rows: res.rows as R[] };
    },
  };
  let result: T;
  try {
    await client.query('BEGIN');
    result = await fn(tx);
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // The connection is in an unknown state: tell the pool to destroy it, not reuse it.
      client.release(rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr)));
      throw err;
    }
    client.release();
    throw err;
  }
  client.release();
  return result;
}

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

export function createPgDb(url: string): TxDb & { end(): Promise<void> } {
  const pool = new pg.Pool(poolConfig(url));
  // Without a listener, an idle client's error (e.g. a Postgres restart) crashes the process.
  pool.on('error', (e) => console.error('pg pool error:', e.message));
  return {
    async query<R = Record<string, unknown>>(text: string, params?: unknown[]) {
      const res = await pool.query(text, params);
      return { rows: res.rows as R[] };
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>) {
      return inTransaction((await pool.connect()) as PoolClientLike, fn);
    },
    end: () => pool.end(),
  };
}
