// The message for a field action (Start, Done, Save note...) that did not go through. The app has no
// offline queue, so the honest answer to a failure is: it was not saved, and why (alc-9ii).

function isNoSignal(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  if (err instanceof TypeError) return true // fetch() rejects with a TypeError when there is no reply
  return err instanceof Error && /failed to fetch|network/i.test(err.message)
}

/** `lead` is the sentence to open with, without a full stop, e.g. "Couldn't start Pat Lee". */
export function failureMessage(lead: string, err: unknown): string {
  if (isNoSignal(err)) return `${lead}. No signal, so nothing was saved. Try again when you have signal.`
  const reason = err instanceof Error ? err.message.trim() : ''
  return `${lead}. Nothing was saved${reason ? ` (${reason})` : ''}. Try again.`
}
