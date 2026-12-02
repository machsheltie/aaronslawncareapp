import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../..')
const netlify = readFileSync(resolve(root, 'netlify.toml'), 'utf8')
const vite = readFileSync(resolve(root, 'vite.config.ts'), 'utf8')

describe('netlify.toml', () => {
  it('proxies /api/* to Railway before the SPA fallback', () => {
    const api = netlify.indexOf('from = "/api/*"')
    const spa = netlify.indexOf('from = "/*"')
    expect(api).toBeGreaterThanOrEqual(0)
    expect(spa).toBeGreaterThan(api)
    const block = netlify.slice(api, spa)
    expect(block).toContain('to = "https://api-production-4511959c.up.railway.app/api/:splat"')
    expect(block).toMatch(/status = 200/)
    expect(block).toMatch(/force = true/)
  })
})

describe('vite.config.ts', () => {
  it('has no supabase caching and denies /api navigation fallback', () => {
    expect(vite).not.toContain('supabase.co')
    expect(vite).toContain('navigateFallbackDenylist')
  })

  it('proxies /api in dev with optional origin override', () => {
    expect(vite).toContain("process.env.VITE_API_TARGET ?? 'http://localhost:3000'")
    expect(vite).toContain('VITE_API_ORIGIN')
    expect(vite).toContain("setHeader('origin'")
  })
})
