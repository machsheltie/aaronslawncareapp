import pg from 'pg';

export type Db = {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
};

export function createPgDb(url: string): Db & { end(): Promise<void> } {
  const pool = new pg.Pool({ connectionString: url });
  return {
    async query<R = Record<string, unknown>>(text: string, params?: unknown[]) {
      const res = await pool.query(text, params);
      return { rows: res.rows as R[] };
    },
    end: () => pool.end(),
  };
}
