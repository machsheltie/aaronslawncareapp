import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRssSampler } from './memoryGuard.ts';

// alc-s8n: rss was sampled only after each test, so one test that balloons mid-test ran on unchecked.
const MB = 1024 * 1024;
const serverDir = fileURLToPath(new URL('..', import.meta.url));

test('the sampler reports a breach from a timer while the test is still running', async () => {
  let rss = 10 * MB;
  const breaches: string[] = [];
  const stop = startRssSampler({
    budget: 100,
    intervalMs: 10,
    readRss: () => rss,
    currentTest: () => ({ file: 'a.test.ts', name: 'long test' }),
    onBreach: (m) => breaches.push(m),
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(breaches, [], 'under budget: silent');
  rss = 500 * MB;
  await new Promise((r) => setTimeout(r, 60));
  stop();
  assert.equal(breaches.length, 1, 'reports once, not on every tick');
  assert.match(breaches[0], /a\.test\.ts > long test/);
  assert.match(breaches[0], /500 MB/);
});

test('the sampler timer is unref-ed and stop() clears it', () => {
  const stop = startRssSampler({ budget: 100, intervalMs: 10, readRss: () => 0, currentTest: () => ({ file: '', name: '' }), onBreach: () => {} });
  stop(); // a ref-ed live timer would hang this process; reaching the end proves it is gone
});

test('a single test that allocates past a small budget is stopped before it ends', () => {
  const t0 = Date.now();
  const env: Record<string, string | undefined> = { ...process.env, TEST_RSS_BUDGET_MB: '150', TEST_RSS_INTERVAL_MS: '100' };
  delete env.NODE_TEST_CONTEXT; // else the child runner thinks it is nested and skips the file
  const r = spawnSync(
    process.execPath,
    ['--import', './test/memoryGuard.ts', '--test', 'test/fixtures/rssBalloon.fixture.ts'],
    { cwd: serverDir, encoding: 'utf8', timeout: 60_000, env },
  );
  const elapsed = Date.now() - t0;
  const out = `${r.stdout}${r.stderr}`;
  assert.notEqual(r.status, 0, out);
  assert.match(out, /memory guard: .*balloons mid-test and keeps running/);
  assert.doesNotMatch(out, /FIXTURE-FINISHED/);
  assert.ok(elapsed < 15_000, `stopped after ${elapsed} ms, the test alone would run 20000 ms`);
});
