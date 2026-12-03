import { test } from 'node:test';

// alc-s8n: run only by memoryGuardSampler.test.ts, in a child process with a small TEST_RSS_BUDGET_MB.
// One test that grows rss past the budget and then keeps running for 20 s: the guard must stop it long before.
test('balloons mid-test and keeps running', async () => {
  const hog = Buffer.alloc(300 * 1024 * 1024, 1); // fill = touch every page, so rss really grows
  await new Promise((resolve) => setTimeout(resolve, 20_000));
  console.log('FIXTURE-FINISHED', hog.length);
});
