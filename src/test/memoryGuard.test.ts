import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { assertRssWithinBudget, budgetMb, DEFAULT_BUDGET_MB } from './memoryGuard'

// alc-3a2: a leaking test must fail at the budget, not run on until Windows is out of memory.
const MB = 1024 * 1024

describe('memory guard', () => {
  it('the default budget never exceeds 1536 MB', () => {
    expect(DEFAULT_BUDGET_MB).toBeGreaterThan(0)
    expect(DEFAULT_BUDGET_MB).toBeLessThanOrEqual(1536)
    expect(budgetMb({})).toBe(DEFAULT_BUDGET_MB)
  })

  it('TEST_RSS_BUDGET_MB overrides the budget; junk values fall back to the default', () => {
    expect(budgetMb({ TEST_RSS_BUDGET_MB: '200' })).toBe(200)
    for (const bad of ['', 'abc', '0', '-5']) expect(budgetMb({ TEST_RSS_BUDGET_MB: bad })).toBe(DEFAULT_BUDGET_MB)
  })

  it('rss under the budget passes', () => {
    expect(() => assertRssWithinBudget({ rssBytes: 100 * MB, budget: 200, file: 'a.test.ts', name: 'quiet' })).not.toThrow()
  })

  it('rss over the budget fails with the file, test name and rss in MB', () => {
    expect(() => assertRssWithinBudget({ rssBytes: 350 * MB, budget: 200, file: 'a.test.ts', name: 'leaky one' })).toThrow(
      /memory guard: a\.test\.ts > leaky one: process rss is 350 MB, over the 200 MB budget/,
    )
  })

  it('trips for real: a fixture that holds 400 MB fails under a 200 MB budget', () => {
    const vitest = path.resolve('node_modules/vitest/vitest.mjs')
    const run = (budget: string) =>
      spawnSync(process.execPath, [vitest, 'run', '--config', 'src/test/fixtures/leak.vitest.config.ts', '--reporter=default'], {
        env: { ...process.env, TEST_RSS_BUDGET_MB: budget },
        encoding: 'utf8',
        timeout: 120_000,
      })
    const tripped = run('200')
    const out = tripped.stdout + tripped.stderr
    expect(tripped.status, out).not.toBe(0)
    expect(out).toMatch(/memory guard/)
    expect(out).toMatch(/holds 400 MB/)
    // Same fixture, roomy budget: passes, so the failure above is the guard and not the fixture.
    const roomy = run('1536')
    expect(roomy.status, roomy.stdout + roomy.stderr).toBe(0)
  }, 150_000)
})
