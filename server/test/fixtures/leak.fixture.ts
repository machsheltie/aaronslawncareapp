import { test } from 'node:test';

// Not a *.test.ts file, so the suite never picks it up: memoryGuard.test.ts runs it in a child
// process under a small TEST_RSS_BUDGET_MB to prove the guard fails a test that goes over.
const held: Buffer[] = [];

test('holds 400 MB', () => {
  held.push(Buffer.alloc(400 * 1024 * 1024, 1)); // fill = touch every page, so it counts in rss
});
