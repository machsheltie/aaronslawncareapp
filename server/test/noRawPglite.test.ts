import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';

// alc-3a2: every PGlite instance holds its own WASM heap that --max-old-space-size does not cap.
// Tests get theirs from test/helpers.ts, which tracks and closes each one when its test ends.
const serverDir = new URL('..', import.meta.url);
const root = fileURLToPath(serverDir);
const allowed = new Set(['test/helpers.ts']);
const raw = /new\s+PG[l]ite\s*\(/; // [l] keeps this very line from matching itself

function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.tmp') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (/\.(ts|js|mjs|cjs|tsx)$/.test(e.name)) yield p;
  }
}

test('no file in server/ creates a PGlite outside test/helpers.ts', () => {
  const files = [...sources(root)];
  assert.ok(files.length > 20, 'the scan found the server sources');
  const offenders = files
    .map((f) => relative(root, f).split(sep).join('/'))
    .filter((rel) => !allowed.has(rel) && raw.test(readFileSync(join(root, rel), 'utf8')));
  assert.deepEqual(offenders, [], 'use createTestDb() or newTestPglite() from test/helpers.ts');
});

test('test/helpers.ts is the one place that creates a PGlite', () => {
  assert.match(readFileSync(join(root, 'test/helpers.ts'), 'utf8'), raw);
});
