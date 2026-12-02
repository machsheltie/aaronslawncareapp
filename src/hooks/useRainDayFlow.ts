import { useState } from 'react'
import { useRainDay } from '@/hooks/useJobs'

export interface RainDayOutcome {
  toDate: string
  fromDate: string
  movedCount: number
  failed: string[]
  /** The lookup itself failed, so nothing is known to have moved. */
  lookupFailed?: boolean
}

/** Runs Rain Day and keeps what happened, so the page can say which jobs did not move and retry just those. */
export function useRainDayFlow(onDone?: () => void) {
  const rainDay = useRainDay()
  const [outcome, setOutcome] = useState<RainDayOutcome | null>(null)

  function run(fromDate: string, toDate: string, jobIds?: string[], priorMoved = 0) {
    rainDay.mutate(
      { fromDate, toDate, ...(jobIds ? { jobIds } : {}) },
      {
        onSuccess: (result) => {
          setOutcome({ fromDate, toDate, movedCount: priorMoved + result.moved.length, failed: result.failed })
          onDone?.()
        },
        onError: () => {
          setOutcome({ fromDate, toDate, movedCount: priorMoved, failed: jobIds ?? [], lookupFailed: true })
        },
      }
    )
  }

  return {
    isPending: rainDay.isPending,
    outcome,
    start: (fromDate: string, toDate: string) => {
      setOutcome(null)
      run(fromDate, toDate)
    },
    retry: () => {
      if (!outcome) return
      // After a lookup failure we do not know which jobs failed, so re-run the whole day.
      run(outcome.fromDate, outcome.toDate, outcome.lookupFailed ? undefined : outcome.failed, outcome.movedCount)
    },
    dismiss: () => setOutcome(null),
  }
}
