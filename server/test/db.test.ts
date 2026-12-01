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
