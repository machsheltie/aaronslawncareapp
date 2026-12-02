import { describe, expect, it, vi } from 'vitest'
import { dropLegacyCaches } from './legacyCaches'

describe('dropLegacyCaches', () => {
  it('deletes the supabase-api cache', () => {
    const del = vi.fn().mockResolvedValue(true)
    dropLegacyCaches({ delete: del })
    expect(del).toHaveBeenCalledWith('supabase-api')
  })

  it('does not throw when caches is undefined', () => {
    expect(() => dropLegacyCaches(undefined)).not.toThrow()
  })

  it('swallows a rejected delete', async () => {
    const del = vi.fn().mockRejectedValue(new Error('nope'))
    expect(() => dropLegacyCaches({ delete: del })).not.toThrow()
    await Promise.resolve()
  })
})
