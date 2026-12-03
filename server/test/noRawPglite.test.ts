import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { findRawPglite } from './noRawPgliteScan.ts';

// alc-3a2: every PGlite instance holds its own WASM heap that --max-old-space-size does not cap.
// Tests get theirs from test/helpers.ts, which tracks and closes each one when its test ends.
// alc-s8n: the scan catches every construction form (qualified, dynamic import, static create), not only the plain one.
const root = fileURLToPath(new URL('..', import.meta.url));
const allowed = new Set(['test/helpers.ts']);

test('no file in server/ creates a PGlite outside test/helpers.ts', () => {
  const { scanned, offenders } = findRawPglite(root, allowed);
  assert.ok(scanned > 20, 'the scan found the server sources');
  assert.deepEqual(offenders, [], 'use createTestDb() or newTestPglite() from test/helpers.ts');
});

test('test/helpers.ts is the one place that creates a PGlite', () => {
  const { offenders } = findRawPglite(root, new Set());
  assert.ok(offenders.includes('test/helpers.ts'));
});

test('the scan flags every way of constructing a PGlite in a scratch copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alc-s8n-'));
  try {
    mkdirSync(join(dir, 'test'));
    const bad: Record<string, string> = {
      'qualified.ts': 'const db = new x.PG' + 'lite();',
      'deep.ts': 'const db = new a.b.PG' + 'lite({});',
      'spaced.ts': 'const db = new   PG' + 'lite (   );',
      'create.ts': 'const db = await PG' + 'lite.create();',
      'dynamic.ts': "const db = new (await import('@electric-sql/pglite')).PG" + 'lite();',
      'plain.ts': 'const db = new PG' + 'lite();',
    };
    for (const [n, src] of Object.entries(bad)) writeFileSync(join(dir, 'test', n), src);
    writeFileSync(join(dir, 'test', 'fine.ts'), "import { createTestDb } from './helpers.ts'; // PGlite is created there\n");
    const { offenders } = findRawPglite(dir, new Set());
    assert.deepEqual(offenders, Object.keys(bad).map((n) => `test/${n}`).sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the real helpers file still passes the guard allowlist read', () => {
  assert.ok(readFileSync(join(root, 'test/helpers.ts'), 'utf8').length > 0);
});
