import { describe, it, expect } from 'vitest'
import { registerSW } from 'virtual:pwa-register'

describe('virtual:pwa-register stub', () => {
  it('resolves and exports registerSW as a function', () => {
    expect(typeof registerSW).toBe('function')
  })
})
