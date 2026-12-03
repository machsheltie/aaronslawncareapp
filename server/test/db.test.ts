import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createPgDb, poolConfig } from '../src/db.ts';

const URL = 'postgres://u:p@127.0.0.1:1/none';

test('pool config: per-pool date/numeric/int8 parsers and a connect timeout, no connection made', () => {
  const cfg = poolConfig(URL);
  assert.equal(cfg.connectionString, URL);
  assert.equal(cfg.connectionTimeoutMillis, 10_000);
  const get = cfg.types!.getTypeParser as (oid: number, format?: string) => (v: string) => unknown;
  assert.equal(get(1082)('2026-12-01'), '2026-12-01');
  assert.equal(get(1700)('40.50'), 40.5);
  assert.equal(get(20)('9007'), 9007);
  // timestamptz keeps the default parser.
  assert.ok(get(1184)('2026-12-01 10:00:00+00') instanceof Date);
  // The global registry is untouched.
  assert.ok(pg.types.getTypeParser(1082)('2026-12-01') instanceof Date);
  assert.equal(pg.types.getTypeParser(1700)('40.50'), '40.50');
});

test('createPgDb logs idle-client pool errors instead of crashing', async () => {
  const listeners: [string, (...a: unknown[]) => void][] = [];
  const proto = pg.Pool.prototype as unknown as { on: (ev: string, fn: (...a: unknown[]) => void) => unknown };
  const original = proto.on;
  proto.on = function (this: unknown, ev: string, fn: (...a: unknown[]) => void) {
    listeners.push([ev, fn]);
    return original.call(this, ev, fn);
  };
  let db: ReturnType<typeof createPgDb>;
  try {
    db = createPgDb(URL);
  } finally {
    proto.on = original;
  }
  const onError = listeners.find(([ev]) => ev === 'error');
  assert.ok(onError, 'an error listener is registered');
  const logged = mock.method(console, 'error', () => {});
  try {
    onError[1](new Error('terminating connection due to administrator command'));
    assert.deepEqual(logged.mock.calls[0].arguments, ['pg pool error:', 'terminating connection due to administrator command']);
  } finally {
    logged.mock.restore();
  }
  await db.end();
});

// alc-34e: db.transaction runs a function on one pooled connection between BEGIN and COMMIT.
function fakePoolClient(opts: { failOn?: RegExp } = {}) {
  const sent: string[] = [];
  const released: unknown[] = [];
  const client = {
    async query(text: string, params?: unknown[]) {
      sent.push(params ? `${text} ${JSON.stringify(params)}` : text);
      if (opts.failOn?.test(text)) throw new Error(`failed: ${text}`);
      return { rows: [{ text }] };
    },
    release(err?: unknown) {
      released.push(err ?? null);
    },
  };
  return { client, sent, released };
}

async function withFakeConnect<T>(client: unknown, fn: (db: ReturnType<typeof createPgDb>) => Promise<T>): Promise<T> {
  const proto = pg.Pool.prototype as unknown as { connect: () => Promise<unknown> };
  const original = proto.connect;
  proto.connect = async () => client;
  const db = createPgDb(URL);
  try {
    return await fn(db);
  } finally {
    proto.connect = original;
    await db.end();
  }
}

test('transaction: BEGIN, the work on the same connection, COMMIT, then the connection goes back', async () => {
  const { client, sent, released } = fakePoolClient();
  const result = await withFakeConnect(client, (db) =>
    db.transaction(async (tx) => {
      const { rows } = await tx.query<{ text: string }>('select $1::int', [1]);
      return rows[0].text;
    }),
  );
  assert.equal(result, 'select $1::int');
  assert.deepEqual(sent, ['BEGIN', 'select $1::int [1]', 'COMMIT']);
  assert.deepEqual(released, [null]);
});

test('transaction: a throw inside rolls back, releases the connection and rethrows', async () => {
  const { client, sent, released } = fakePoolClient();
  const boom = new Error('job insert failed');
  await assert.rejects(
    withFakeConnect(client, (db) =>
      db.transaction(async (tx) => {
        await tx.query('insert into customers default values');
        throw boom;
      }),
    ),
    (e) => e === boom,
  );
  assert.deepEqual(sent, ['BEGIN', 'insert into customers default values', 'ROLLBACK']);
  assert.deepEqual(released, [null]);
});

test('transaction: when ROLLBACK itself fails the connection is discarded, and the first error is the one thrown', async () => {
  const { client, released } = fakePoolClient({ failOn: /ROLLBACK/ });
  const boom = new Error('job insert failed');
  await assert.rejects(
    withFakeConnect(client, (db) =>
      db.transaction(async () => {
        throw boom;
      }),
    ),
    (e) => e === boom,
  );
  assert.equal(released.length, 1);
  assert.ok(released[0] instanceof Error, 'release(err) tells the pool to destroy the connection');
});
