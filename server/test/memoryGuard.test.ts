import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assertRssWithinBudget, budgetMb, DEFAULT_BUDGET_MB } from './memoryGuard.ts';

// alc-3a2: a leaking test must fail at the budget, not run on until Windows is out of memory.
const MB = 1024 * 1024;

test('the default budget never exceeds 1536 MB', () => {
  assert.ok(DEFAULT_BUDGET_MB > 0 && DEFAULT_BUDGET_MB <= 1536);
  assert.equal(budgetMb({}), DEFAULT_BUDGET_MB);
});

test('TEST_RSS_BUDGET_MB overrides the budget; junk values fall back to the default', () => {
  assert.equal(budgetMb({ TEST_RSS_BUDGET_MB: '200' }), 200);
  for (const bad of ['', 'abc', '0', '-5']) assert.equal(budgetMb({ TEST_RSS_BUDGET_MB: bad }), DEFAULT_BUDGET_MB);
});

test('rss under the budget passes', () => {
  assertRssWithinBudget({ rssBytes: 100 * MB, budget: 200, file: 'a.test.ts', name: 'quiet' });
});

test('rss over the budget fails with the file, test name and rss in MB', () => {
  assert.throws(
    () => assertRssWithinBudget({ rssBytes: 350 * MB, budget: 200, file: 'a.test.ts', name: 'leaky one' }),
    (e: Error) => /memory guard/.test(e.message) && e.message.includes('a.test.ts') && e.message.includes('leaky one') && e.message.includes('350 MB') && e.message.includes('200 MB'),
  );
});

test('the guard trips for real: a fixture that holds 400 MB fails under a 200 MB budget', () => {
  // NODE_TEST_CONTEXT makes a nested node --test report to its parent runner instead of printing.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const run = (budget: string) =>
    spawnSync(process.execPath, ['--test', '--import', './test/memoryGuard.ts', 'test/fixtures/leak.fixture.ts'], {
      env: { ...env, TEST_RSS_BUDGET_MB: budget },
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      timeout: 120_000,
    });
  const tripped = run('200');
  assert.notEqual(tripped.status, 0, tripped.stdout);
  assert.match(tripped.stdout + tripped.stderr, /memory guard/);
  assert.match(tripped.stdout + tripped.stderr, /holds 400 MB/);
  // Same fixture, roomy budget: passes, so the failure above is the guard and not the fixture.
  const roomy = run('1536');
  assert.equal(roomy.status, 0, roomy.stdout + roomy.stderr);
});
