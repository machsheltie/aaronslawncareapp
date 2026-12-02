import { describe, expect, it } from 'vitest'
// Vite ?raw imports: the files' text, typed by vite/client (the app has no @types/node).
import netlify from '../../netlify.toml?raw'
import vite from '../../vite.config.ts?raw'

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

  it('signs the /api/* proxy with NETLIFY_PROXY_SECRET, so the API can trust its client IP header', () => {
    const block = netlify.slice(netlify.indexOf('from = "/api/*"'), netlify.indexOf('from = "/*"'))
    expect(block).toMatch(/^\s*signed = "NETLIFY_PROXY_SECRET"\s*$/m)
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
