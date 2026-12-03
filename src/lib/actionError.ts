// The message for a field action (Start, Done, Save note...) that did not go through. The app has no
// offline queue, so the honest answer to a failure is: it was not saved, and why (alc-9ii).

function isNoSignal(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  if (err instanceof TypeError) return true // fetch() rejects with a TypeError when there is no reply
  return err instanceof Error && /failed to fetch|network/i.test(err.message)
}

/** `lead` is the sentence to open with, without a full stop, e.g. "Couldn't start Pat Lee". */
export function failureMessage(lead: string, err: unknown, options: { repeatIsSafe?: boolean } = {}): string {
  // With no reply, an action may still have gone through. When the server answers a repeat with the
  // first result (a convert), say so; otherwise the honest answer is that nothing was saved.
  if (isNoSignal(err) && options.repeatIsSafe) {
    return `${lead}. No signal, so it may or may not have been saved. Try again when you have signal: sending it again will not add it twice.`
  }
  if (isNoSignal(err)) return `${lead}. No signal, so nothing was saved. Try again when you have signal.`
  const reason = err instanceof Error ? err.message.trim() : ''
  return `${lead}. Nothing was saved${reason ? ` (${reason})` : ''}. Try again.`
}
