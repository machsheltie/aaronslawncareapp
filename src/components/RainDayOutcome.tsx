import { formatDate } from '@/lib/dates'
import type { RainDayOutcome as Outcome } from '@/hooks/useRainDayFlow'

interface Props {
  outcome: Outcome
  onRetry: () => void
  onDismiss: () => void
  retrying: boolean
}

export default function RainDayOutcome({ outcome, onRetry, onDismiss, retrying }: Props) {
  const dateLabel = formatDate(outcome.toDate, { weekday: 'long', month: 'long', day: 'numeric' })
  const failedCount = outcome.failed.length
  const movedText = `${outcome.movedCount} job${outcome.movedCount !== 1 ? 's' : ''} moved to ${dateLabel}`

  if (failedCount === 0 && !outcome.lookupFailed) {
    return (
      <div role="status" className="border-2 border-green-300 rounded-lg p-3 mb-3 text-sm flex items-center justify-between gap-2" style={{ backgroundColor: '#dff7df', color: '#2D5016' }}>
        <span>{movedText}.</span>
        <button onClick={onDismiss} className="text-gray-600 underline">Dismiss</button>
      </div>
    )
  }

  const problem = outcome.lookupFailed
    ? "Couldn't load today's jobs to move them."
    : `${failedCount} couldn't be moved.`
  return (
    <div role="alert" className="border-2 border-red-300 rounded-lg p-3 mb-3 text-sm bg-red-50 text-red-900">
      <p className="mb-2">{outcome.lookupFailed && outcome.movedCount === 0 ? problem : `${movedText}. ${problem}`}</p>
      <div className="flex gap-2">
        <button
          onClick={onRetry}
          disabled={retrying}
          className="bg-brand-green text-white px-3 py-1.5 rounded-md font-medium"
        >
          {retrying ? 'Retrying...' : 'Retry'}
        </button>
        <button onClick={onDismiss} className="px-3 py-1.5 text-gray-600">Dismiss</button>
      </div>
    </div>
  )
}
