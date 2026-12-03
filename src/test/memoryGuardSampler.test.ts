import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { startRssSampler } from './memoryGuard'

// alc-s8n: rss was sampled only after each test, so one test that balloons mid-test ran on unchecked.
const MB = 1024 * 1024
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('memory guard sampler', () => {
  it('reports a breach from a timer while the test is still running, once', async () => {
    let rss = 10 * MB
    const breaches: string[] = []
    const stop = startRssSampler({
      budget: 100,
      intervalMs: 10,
      readRss: () => rss,
      currentTest: () => ({ file: 'a.test.ts', name: 'long test' }),
      onBreach: (m) => breaches.push(m),
    })
    await sleep(60)
    expect(breaches).toEqual([])
    rss = 500 * MB
    await sleep(60)
    stop()
    expect(breaches).toHaveLength(1)
    expect(breaches[0]).toMatch(/a\.test\.ts > long test/)
    expect(breaches[0]).toMatch(/500 MB/)
  })

  it('stops sampling after stop()', async () => {
    const breaches: string[] = []
    const stop = startRssSampler({ budget: 1, intervalMs: 10, readRss: () => 500 * MB, currentTest: () => ({ file: 'f', name: 'n' }), onBreach: (m) => breaches.push(m) })
    stop()
    await sleep(50)
    expect(breaches).toEqual([])
  })

  it('a single test that allocates past a small budget is stopped before it ends', () => {
    const vitest = path.resolve('node_modules/vitest/vitest.mjs')
    const t0 = Date.now()
    const r = spawnSync(process.execPath, [vitest, 'run', '--config', 'src/test/fixtures/balloon.vitest.config.ts', '--reporter=default'], {
      env: { ...process.env, TEST_RSS_BUDGET_MB: '250', TEST_RSS_INTERVAL_MS: '100' },
      encoding: 'utf8',
      timeout: 120_000,
    })
    const elapsed = Date.now() - t0
    const out = r.stdout + r.stderr
    expect(r.status, out).not.toBe(0)
    expect(out).toMatch(/memory guard: .*balloons mid-test and keeps running/)
    expect(out).not.toMatch(/FIXTURE-FINISHED/)
    expect(elapsed).toBeLessThan(18_000)
  }, 150_000)
})
