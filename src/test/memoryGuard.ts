import { appendFileSync } from 'node:fs'
import { afterAll, afterEach, beforeEach } from 'vitest'

// alc-3a2: hard memory guard. --max-old-space-size caps only the V8 heap, not WebAssembly,
// ArrayBuffers or native memory, so a leaking test used to run until Windows ran out of memory
// (14-22 GB, 2026-12-02). After every test this checks the worker's rss and fails that test once
// it passes the budget. Installed from src/test/setup.ts, so every test file gets it.
//
// Budget: DEFAULT_BUDGET_MB, or TEST_RSS_BUDGET_MB. The default is about 2x the measured peak of a
// full run (see the alc-3a2 report), and never above 1536 MB.
// Measured 2026-12-03, full app suite (496 tests, 59 files): peak rss per test worker 506 MB
// (hooks/pauseResume.server.test.ts), next updateSchedule.server.test.ts 471 MB. Budget = 2x, rounded: 1024 MB.
export const DEFAULT_BUDGET_MB = 1024

const MB = 1024 * 1024

export function budgetMb(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.TEST_RSS_BUDGET_MB)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BUDGET_MB
}

export function assertRssWithinBudget(o: { rssBytes: number; budget: number; file: string; name: string }): void {
  if (o.rssBytes <= o.budget * MB) return
  throw new Error(
    `memory guard: ${o.file} > ${o.name}: process rss is ${Math.round(o.rssBytes / MB)} MB, over the ${o.budget} MB budget (TEST_RSS_BUDGET_MB). ` +
      'Something in this file keeps memory: close the databases, servers and timers the tests open.',
  )
}

export const DEFAULT_INTERVAL_MS = 2000

// alc-s8n: afterEach alone only sees a test that has already ended. This timer (unref-ed, so it never
// keeps the worker alive) samples rss while a test runs and reports the first breach through onBreach.
export function startRssSampler(o: {
  budget: number
  intervalMs: number
  readRss: () => number
  currentTest: () => { file: string; name: string }
  onBreach: (message: string) => void
}): () => void {
  let reported = false
  const timer = setInterval(() => {
    const rssBytes = o.readRss()
    if (reported || rssBytes <= o.budget * MB) return
    reported = true
    const { file, name } = o.currentTest()
    try {
      assertRssWithinBudget({ rssBytes, budget: o.budget, file, name })
    } catch (e) {
      o.onBreach((e as Error).message)
    }
  }, o.intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}

export function installMemoryGuard(): void {
  let logged = 0
  let current = { file: 'unknown file', name: 'unknown test' }
  const interval = Number(process.env.TEST_RSS_INTERVAL_MS)
  const stop = startRssSampler({
    budget: budgetMb(),
    intervalMs: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_INTERVAL_MS,
    readRss: () => process.memoryUsage().rss,
    currentTest: () => current,
    // A running test cannot be failed from outside, so stop the worker: this is the early stop.
    onBreach: (message) => {
      process.stderr.write(`${message}
`)
      process.kill(process.pid, 'SIGKILL') // vitest intercepts process.exit, so end the worker outright
    },
  })
  // vitest keeps a worker per pool slot for many files; one sampler per file's setup would stack, so clear it with the file.
  afterAll(stop)
  beforeEach(({ task }) => {
    current = { file: task.file?.name ?? current.file, name: task.name }
  })
  afterEach(({ task }) => {
    const rssBytes = process.memoryUsage().rss
    const file = task.file?.name ?? 'unknown file'
    // Optional: TEST_RSS_PEAK_FILE collects "<rss MB> <file>" whenever a worker's rss grows by 16 MB
    // or more, for measuring budgets (vitest kills workers without an exit event, so log as we go).
    if (process.env.TEST_RSS_PEAK_FILE && rssBytes - logged >= 16 * MB) {
      logged = rssBytes
      appendFileSync(process.env.TEST_RSS_PEAK_FILE, `${Math.round(rssBytes / MB)} ${file}
`)
    }
    assertRssWithinBudget({ rssBytes, budget: budgetMb(), file, name: task.name })
  })
}
