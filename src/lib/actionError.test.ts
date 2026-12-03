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

  it('alc-5gy: for an action the server repeats safely, no signal does not claim nothing was saved (the reply may be what was lost)', () => {
    const msg = failureMessage("Couldn't add Pat Lee to the schedule", new TypeError('Failed to fetch'), { repeatIsSafe: true })
    expect(msg).toBe(
      "Couldn't add Pat Lee to the schedule. No signal, so it may or may not have been saved. Try again when you have signal: sending it again will not add it twice.",
    )
    expect(msg).not.toMatch(/nothing was saved/i)
  })

  it('alc-5gy: an answer from the server is still a plain failure, with repeatIsSafe or without', () => {
    const msg = failureMessage("Couldn't add Pat Lee to the schedule", new ApiError('Database unavailable', 'DB_UNAVAILABLE', 503), { repeatIsSafe: true })
    expect(msg).toBe("Couldn't add Pat Lee to the schedule. Nothing was saved (Database unavailable). Try again.")
  })

  it('still reads cleanly when the error carries no message', () => {
    expect(failureMessage("Couldn't start Pat Lee", {})).toBe("Couldn't start Pat Lee. Nothing was saved. Try again.")
  })
})
