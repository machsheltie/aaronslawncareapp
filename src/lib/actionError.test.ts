import { describe, it, expect, afterEach, vi } from 'vitest'
import { failureMessage } from './actionError'
import { ApiError } from './api'

describe('failureMessage', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('says there is no signal and nothing was saved when the request never got a reply', () => {
    const msg = failureMessage("Couldn't start Pat Lee", new TypeError('Failed to fetch'))
    expect(msg).toBe("Couldn't start Pat Lee. No signal, so nothing was saved. Try again when you have signal.")
  })

  it('treats a browser that reports offline as no signal, whatever the error was', () => {
    vi.stubGlobal('navigator', { onLine: false })
    expect(failureMessage("Couldn't start Pat Lee", new Error('boom'))).toMatch(/^Couldn't start Pat Lee\. No signal/)
  })

  it('names a server failure and keeps the reason, never "No signal"', () => {
    const msg = failureMessage("Couldn't start Pat Lee", new ApiError('Bad Gateway', 'ERROR', 502))
    expect(msg).toBe("Couldn't start Pat Lee. Nothing was saved (Bad Gateway). Try again.")
    expect(msg).not.toMatch(/signal/i)
  })

  it('still reads cleanly when the error carries no message', () => {
    expect(failureMessage("Couldn't start Pat Lee", {})).toBe("Couldn't start Pat Lee. Nothing was saved. Try again.")
  })
})
