import { appendFileSync } from 'node:fs';
import { afterEach, beforeEach } from 'node:test';

// alc-3a2: hard memory guard. --max-old-space-size caps only the V8 heap, not WebAssembly (PGlite),
// ArrayBuffers or native memory, so a leaking test used to run until Windows ran out of memory
// (14-22 GB, 2026-12-02). After every test this checks the process's rss and fails that test
// once it passes the budget.
//
// Wired in by the "test" script (--import ./test/memoryGuard.ts), so every test file gets it, and
// by test/helpers.ts, so a file run on its own gets it too.
//
// Budget: DEFAULT_BUDGET_MB, or TEST_RSS_BUDGET_MB. The default is about 2x the measured peak of a
// full server run (see the alc-3a2 report), and never above 1536 MB.
// Measured 2026-12-03, full server suite (383 tests, 35 files): peak rss per test process 1116 MB
// (stripeRoutes.test.ts, the heaviest); next heaviest quoteVisitConvert 640 MB. 2x the peak is above the
// 1536 MB ceiling, so the budget is the ceiling. stripeRoutes sits at 73% of it: a fix target, not a reason to raise it.
export const DEFAULT_BUDGET_MB = 1536;

const MB = 1024 * 1024;

export function budgetMb(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.TEST_RSS_BUDGET_MB);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BUDGET_MB;
}

export function assertRssWithinBudget(o: { rssBytes: number; budget: number; file: string; name: string }): void {
  if (o.rssBytes <= o.budget * MB) return;
  throw new Error(
    `memory guard: ${o.file} > ${o.name}: process rss is ${Math.round(o.rssBytes / MB)} MB, over the ${o.budget} MB budget (TEST_RSS_BUDGET_MB). ` +
      'Something in this file keeps memory: close the databases, servers and timers the tests open.',
  );
}

export const DEFAULT_INTERVAL_MS = 2000;

// alc-s8n: afterEach alone only sees a test that has already ended. This timer (unref-ed, so it never
// keeps the process alive) samples rss while a test runs and reports the first breach through onBreach.
export function startRssSampler(o: {
  budget: number;
  intervalMs: number;
  readRss: () => number;
  currentTest: () => { file: string; name: string };
  onBreach: (message: string) => void;
}): () => void {
  let reported = false;
  const timer = setInterval(() => {
    const rssBytes = o.readRss();
    if (reported || rssBytes <= o.budget * MB) return;
    reported = true;
    const { file, name } = o.currentTest();
    try {
      assertRssWithinBudget({ rssBytes, budget: o.budget, file, name });
    } catch (e) {
      o.onBreach((e as Error).message);
    }
  }, o.intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

const installed = Symbol.for('alc.memoryGuard.installed');
const g = globalThis as Record<symbol, unknown>;

if (!g[installed]) {
  g[installed] = true;
  let peak = 0;
  let lastFile = '';
  // Optional: TEST_RSS_PEAK_FILE collects "<peak MB> <file>" per test process, for measuring budgets.
  process.on('exit', () => {
    if (process.env.TEST_RSS_PEAK_FILE && peak > 0) {
      appendFileSync(process.env.TEST_RSS_PEAK_FILE, `${Math.round(peak / MB)} ${lastFile}\n`);
    }
  });
  let current = { file: 'unknown file', name: 'unknown test' };
  const interval = Number(process.env.TEST_RSS_INTERVAL_MS);
  startRssSampler({
    budget: budgetMb(),
    intervalMs: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_INTERVAL_MS,
    readRss: () => process.memoryUsage().rss,
    currentTest: () => current,
    // A running test cannot be failed from outside, so stop the run: this is the early stop.
    onBreach: (message) => {
      process.stderr.write(`${message}
`);
      process.exit(1);
    },
  });
  beforeEach((t: { name: string; filePath?: string }) => {
    current = { file: t.filePath ?? current.file, name: t.name };
  });
  afterEach((t: { name: string; filePath?: string }) => {
    const rssBytes = process.memoryUsage().rss;
    peak = Math.max(peak, rssBytes);
    lastFile = t.filePath ?? lastFile;
    assertRssWithinBudget({ rssBytes, budget: budgetMb(), file: t.filePath ?? 'unknown file', name: t.name });
  });
}
