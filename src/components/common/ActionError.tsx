import { useCallback, useState } from 'react'
import { failureMessage } from '@/lib/actionError'
import FormError from './FormError'

type Reported = { key: string; message: string }

/**
 * One place for "this action did not go through" on the field screens (alc-9ii). `report` stores the
 * message under a `key` (a job id, or a name for a panel); render `<ActionError>` next to the action
 * with the same key. Only one message is held at a time, and the next attempt clears it.
 */
export function useActionError() {
  const [reported, setReported] = useState<Reported | null>(null)
  const report = useCallback(
    (key: string, lead: string, err: unknown) => setReported({ key, message: failureMessage(lead, err) }),
    [],
  )
  const clear = useCallback(() => setReported(null), [])
  return { reported, report, clear }
}

export function ActionError({
  reported,
  forKey,
  onDismiss,
}: {
  reported: Reported | null
  forKey: string
  onDismiss: () => void
}) {
  if (!reported || reported.key !== forKey) return null
  return (
    <FormError message={reported.message} className="mt-3">
      <button
        type="button"
        onClick={onDismiss}
        className="block mt-2 min-h-11 px-1 text-sm font-semibold underline"
      >
        Dismiss
      </button>
    </FormError>
  )
}
