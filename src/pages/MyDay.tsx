import { useState, useEffect, useRef, useCallback } from 'react'
import { useRainDayFlow } from '@/hooks/useRainDayFlow'
import RainDayOutcome from '@/components/RainDayOutcome'
import { useJobs, usePrefetchOfflineWindow, useUpdateJob, useConvertQuoteVisit, useRescheduleJob, SERVICE_TYPES, SERVICE_EQUIPMENT, parseServiceTypes, getServiceLabels } from '@/hooks/useJobs'
import { useTodayReminders, useCompleteReminder } from '@/hooks/useReminders'
import FollowUpForm from '@/components/FollowUpForm'
import PaymentMethodModal from '@/components/payments/PaymentMethodModal'
import PaymentForm, { type PaymentResultStatus } from '@/components/payments/PaymentForm'
import type { InvoiceWithCustomer } from '@/hooks/useInvoices'
import { useQueryClient } from '@tanstack/react-query'
import { useGenerateUpcomingJobs } from '@/hooks/useRecurringSchedules'
import { useSkipWeek } from '@/hooks/useRecurringSchedules'
import { geocodeAddress, optimizeRoute, openInMapsApp } from '@/lib/routeOptimizer'
import type { Stop } from '@/lib/routeOptimizer'
import type { JobWithCustomer, ConvertQuoteVisitInput } from '@/hooks/useJobs'
import { addDays, formatDate, todayInLouisville } from '@/lib/dates'
import { getJobAddress, getJobDisplayName } from '@/lib/prospect'
import { setBusy } from '@/lib/swUpdate'
import { ActionError, useActionError } from '@/components/common/ActionError'
import FormError from '@/components/common/FormError'
import { failureMessage } from '@/lib/actionError'
import { FIELD_MUTATION } from '@/lib/queryClient'

function getToday() {
  return todayInLouisville()
}

/** '7:42 AM', in Louisville time, for the moment the saved jobs were last fetched. */
function formatSavedTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Louisville' })
}

type WorkflowState =
  | { step: 'idle' }
  | { step: 'in_progress'; jobId: string }
  | { step: 'photo_prompt'; jobId: string }
  | { step: 'payment_method'; jobId: string; photoFile?: File }

export default function MyDay() {
  const { data: todayJobs, isLoading, isError: jobsFailed, isSuccess: jobsLoaded, isFetching: jobsFetching, fetchStatus: jobsFetchStatus, dataUpdatedAt: jobsSavedAt, refetch } = useJobs({ date: getToday() })
  // Offline with a copy kept on the phone (alc-2rv): react-query pauses the refetch and keeps the restored rows.
  const showingSavedJobs = !!todayJobs && jobsSavedAt > 0 && (jobsFetchStatus === 'paused' || !navigator.onLine)
  usePrefetchOfflineWindow(todayJobs, jobsLoaded && !showingSavedJobs && !jobsFetching)
  const updateJob = useUpdateJob(FIELD_MUTATION)
  const generateJobs = useGenerateUpcomingJobs(FIELD_MUTATION)
  const skipWeek = useSkipWeek(FIELD_MUTATION)
  const rescheduleJob = useRescheduleJob(FIELD_MUTATION)
  const rainDay = useRainDayFlow(() => refetch())
  const actionError = useActionError()

  const [workflow, setWorkflow] = useState<WorkflowState>({ step: 'idle' })
  const [showRainDay, setShowRainDay] = useState(false)
  const [rainDayDate, setRainDayDate] = useState('')
  const [rescheduleJobId, setRescheduleJobId] = useState<string | null>(null)
  const [rescheduleDate, setRescheduleDate] = useState('')
  const [showFollowUp, setShowFollowUp] = useState(false)
  const [convertJobId, setConvertJobId] = useState<string | null>(null)
  const convertQuoteVisit = useConvertQuoteVisit(FIELD_MUTATION)

  const { data: reminders } = useTodayReminders()
  const completeReminder = useCompleteReminder(FIELD_MUTATION)
  const [checkedItems, setCheckedItems] = useState<Set<string>>(new Set())
  const [checklistExpanded, setChecklistExpanded] = useState(false)
  const [routeOrder, setRouteOrder] = useState<string[]>([])
  const [totalMiles, setTotalMiles] = useState<number | null>(null)
  const [optimizing, setOptimizing] = useState(false)
  const [photoFile, setPhotoFile] = useState<File | null>(null)
  const [cardPaymentInvoice, setCardPaymentInvoice] = useState<InvoiceWithCustomer | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const hasGenerated = useRef(false)
  const queryClient = useQueryClient()

  // Hold the "Update ready" banner while a completion (photo, payment) is open
  const completionOpen = workflow.step !== 'idle' || cardPaymentInvoice !== null
  useEffect(() => {
    setBusy(completionOpen)
  }, [completionOpen])
  useEffect(() => () => setBusy(false), [])

  // Auto-generate upcoming jobs on load
  useEffect(() => {
    if (!hasGenerated.current) {
      hasGenerated.current = true
      generateJobs.mutate(undefined, {
        onSuccess: () => refetch(),
        onError: (err) => actionError.report('page', "Couldn't check for recurring visits. Today's list may be missing some", err),
      })
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Optimize route when jobs load
  const optimizeJobRoute = useCallback(async (jobs: JobWithCustomer[]) => {
    const pendingJobs = jobs.filter(j => j.status === 'scheduled' || j.status === 'in_progress')
    if (pendingJobs.length === 0) {
      setRouteOrder([])
      return
    }

    setOptimizing(true)

    // Get current location
    let startLat = 38.2527 // Louisville default
    let startLng = -85.7585
    try {
      const pos = await new Promise<GeolocationPosition>((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 5000 })
      )
      startLat = pos.coords.latitude
      startLng = pos.coords.longitude
    } catch {
      // use Louisville default
    }

    // Geocode all addresses
    const stops: Stop[] = await Promise.all(
      pendingJobs.map(async (job) => {
        const addr = getJobAddress(job)
        const geo = await geocodeAddress(addr)
        return {
          id: job.id,
          address: addr,
          lat: geo?.lat,
          lng: geo?.lng,
        }
      })
    )

    // Check if we got any geocoded results
    const hasGeoData = stops.some(s => s.lat != null)

    if (hasGeoData) {
      const { ordered, totalMiles: miles } = optimizeRoute(stops, startLat, startLng)
      setRouteOrder(ordered.map(s => s.id))
      setTotalMiles(miles)
    } else {
      // No geocoding — keep original order (by scheduled time)
      setRouteOrder(pendingJobs.map(j => j.id))
      setTotalMiles(null)
    }

    setOptimizing(false)
  }, [])

  useEffect(() => {
    if (todayJobs && todayJobs.length > 0 && routeOrder.length === 0) {
      optimizeJobRoute(todayJobs)
    }
  }, [todayJobs, routeOrder.length, optimizeJobRoute])

  // Sort jobs by route order, completed jobs at bottom
  const sortedJobs = todayJobs ? [...todayJobs].sort((a, b) => {
    // Completed/cancelled at the bottom
    const aDone = a.status === 'completed' || a.status === 'cancelled'
    const bDone = b.status === 'completed' || b.status === 'cancelled'
    if (aDone && !bDone) return 1
    if (!aDone && bDone) return -1
    if (aDone && bDone) return 0

    const aIdx = routeOrder.indexOf(a.id)
    const bIdx = routeOrder.indexOf(b.id)
    if (aIdx === -1 && bIdx === -1) return 0
    if (aIdx === -1) return 1
    if (bIdx === -1) return -1
    return aIdx - bIdx
  }) : []

  // --- Actions ---

  const handleStart = (job: JobWithCustomer) => {
    actionError.clear()
    updateJob.mutate(
      { id: job.id, status: 'in_progress', actual_start_time: new Date().toISOString() },
      {
        onSuccess: () => {
          setWorkflow({ step: 'in_progress', jobId: job.id })
          // Open maps to the address (a prospect's address lives in customer_instructions)
          const address = getJobAddress(job)
          if (address) openInMapsApp(address)
        },
        onError: (err) => actionError.report(job.id, `Couldn't start ${getJobDisplayName(job) ?? 'this job'}`, err),
      }
    )
  }

  const handleFinished = (jobId: string) => {
    setWorkflow({ step: 'photo_prompt', jobId })
  }

  const handlePhotoTaken = () => {
    if (!photoFile || workflow.step !== 'photo_prompt') return
    setWorkflow({ step: 'payment_method', jobId: workflow.jobId, photoFile })
  }

  // Skip is for a visit of a recurring schedule: this date is dropped and the schedule carries on
  // at its next date. A one-time job has no next date, so it is moved (Move), not skipped.
  const handleSkip = (job: JobWithCustomer) => {
    const scheduleId = job.recurring_schedule_id
    if (!scheduleId) return
    const who = getJobDisplayName(job) ?? 'this customer'
    if (!confirm(`Skip ${who} today? Today's visit is cancelled and their regular schedule carries on.`)) return

    skipWeek.mutate(
      { scheduleId, skipDate: job.scheduled_date, reason: 'Skipped from field app' },
      {
        onSuccess: () => { refetch() },
        onError: () => {
          alert(`Couldn't skip ${who}. Check your signal and try again.`)
          refetch()
        },
      }
    )
  }

  const handleSkipPhoto = () => {
    if (workflow.step !== 'photo_prompt') return
    setWorkflow({ step: 'payment_method', jobId: workflow.jobId, photoFile: undefined })
  }

  const paymentMethodJob =
    workflow.step === 'payment_method'
      ? todayJobs?.find(j => j.id === workflow.jobId) ?? null
      : null

  // --- Render ---

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
      </div>
    )
  }

  // Show the day-off message only after a successful load. No data and no
  // success means the request failed, or is paused waiting for signal.
  if (!jobsLoaded && !todayJobs) {
    return (
      <div className="max-w-lg mx-auto">
        <div role="alert" className="bg-red-50 border-2 border-red-300 rounded-lg p-6 text-center">
          <p className="text-xl font-bold text-red-800 mb-2">
            {jobsFailed ? "Couldn't load today's jobs" : "No signal: can't load today's jobs"}
          </p>
          <p className="text-base text-red-900 mb-5">
            {jobsFailed
              ? 'Your jobs are not gone. Check your signal, then tap Retry.'
              : "They'll appear when you're back online."}
          </p>
          <button
            type="button"
            disabled={jobsFetching}
            onClick={() => refetch()}
            className="w-full min-h-14 bg-brand-green text-white text-lg font-semibold rounded-lg px-6 py-3 hover:opacity-90 transition-opacity disabled:opacity-60"
          >
            {jobsFetching ? 'Retrying...' : 'Retry'}
          </button>
        </div>
      </div>
    )
  }

  const activeJob = todayJobs?.find(j => j.status === 'in_progress')
  const completedCount = todayJobs?.filter(j => j.status === 'completed').length ?? 0
  const totalCount = todayJobs?.length ?? 0

  return (
    <div className="max-w-lg mx-auto">
      {/* Header */}
      <div className="mb-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-2xl font-bold text-gray-800">My Day</h2>
            <p className="text-sm text-gray-500">
              {formatDate(todayInLouisville(), { weekday: 'long', month: 'long', day: 'numeric' })}
            </p>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => setShowFollowUp(true)}
              className="px-3 py-2 rounded-md text-sm font-medium transition-colors"
              style={{ backgroundColor: '#f0e6d9', color: '#8B7355' }}
              onMouseEnter={(e) => e.currentTarget.style.backgroundColor = '#e5d6c4'}
              onMouseLeave={(e) => e.currentTarget.style.backgroundColor = '#f0e6d9'}
            >
              + Follow-Up
            </button>
            {totalCount > 0 && sortedJobs.some(j => j.status === 'scheduled') && (
              <button
                onClick={() => {
                  setRainDayDate(addDays(todayInLouisville(), 1))
                  setShowRainDay(true)
                }}
                className="px-3 py-2 rounded-md text-sm font-medium transition-colors"
                style={{ backgroundColor: '#dff7df', color: '#2D5016' }}
                onMouseEnter={(e) => e.currentTarget.style.backgroundColor = '#c0efbf'}
                onMouseLeave={(e) => e.currentTarget.style.backgroundColor = '#dff7df'}
              >
                Rain Day
              </button>
            )}
          </div>
        </div>
        {showingSavedJobs && (
          <p role="status" className="mt-2 rounded-md bg-orange-50 border border-orange-200 px-3 py-2 text-sm text-orange-900">
            No signal. Showing jobs saved at {formatSavedTime(jobsSavedAt)}
          </p>
        )}
        <div className="flex items-center gap-3 mt-2">
          <span className="text-sm font-medium text-gray-600">
            {completedCount}/{totalCount} jobs done
          </span>
          {totalMiles !== null && (
            <span className="text-xs px-2 py-0.5 rounded-full" style={{ backgroundColor: '#dff7df', color: '#2D5016' }}>
              ~{totalMiles} mi route
            </span>
          )}
          {optimizing && (
            <span className="text-xs text-gray-400">Optimizing route...</span>
          )}
        </div>
        {totalCount > 0 && (
          <div className="w-full bg-gray-200 rounded-full h-2 mt-2">
            <div
              className="bg-brand-green rounded-full h-2 transition-all"
              style={{ width: `${totalCount > 0 ? (completedCount / totalCount) * 100 : 0}%` }}
            />
          </div>
        )}
      </div>

      {/* Before You Get Started — Equipment Checklist */}
      {totalCount > 0 && sortedJobs.some(j => j.status === 'scheduled' || j.status === 'in_progress') && (() => {
        // Collect all service types from today's pending jobs
        const allTypes = new Set<string>()
        sortedJobs.forEach(j => {
          if (j.status === 'scheduled' || j.status === 'in_progress') {
            parseServiceTypes(j.service_type).forEach(t => allTypes.add(t))
          }
        })

        // Aggregate equipment — deduplicated
        const equipmentSet = new Set<string>()
        allTypes.forEach(t => {
          const items = SERVICE_EQUIPMENT[t]
          if (items) items.forEach(item => equipmentSet.add(item))
        })

        const equipmentList = [...equipmentSet].sort()

        if (equipmentList.length === 0) return null

        // Service labels for the header
        const typeLabels = [...allTypes].map(t => SERVICE_TYPES.find(s => s.value === t)?.label ?? t)

        const allChecked = equipmentList.every(item => checkedItems.has(item))
        const COLLAPSED_COUNT = 4 // items per column when collapsed
        const maxVisible = COLLAPSED_COUNT * 2 // 2 columns
        const needsExpand = equipmentList.length > maxVisible
        const visibleItems = checklistExpanded || !needsExpand ? equipmentList : equipmentList.slice(0, maxVisible)

        return (
          <div className="mb-4 rounded-lg border-2 border-green-300 p-4" style={{ backgroundColor: '#dff7df' }}>
            <div className="flex items-center justify-between mb-1">
              <h3 className="font-bold text-sm" style={{ color: '#2D5016' }}>
                Before You Get Started
              </h3>
              <button
                type="button"
                onClick={() => {
                  if (allChecked) {
                    setCheckedItems(new Set())
                  } else {
                    setCheckedItems(new Set(equipmentList))
                  }
                }}
                className={`text-xs font-medium px-2.5 py-1 rounded-md transition-colors ${
                  allChecked
                    ? 'bg-green-600 text-white hover:bg-green-700'
                    : 'text-white hover:opacity-90'
                }`}
                style={allChecked ? undefined : { backgroundColor: '#2D5016' }}
              >
                {allChecked ? 'Uncheck All' : 'Check All'}
              </button>
            </div>
            <p className="text-xs mb-3" style={{ color: '#2D5016' }}>
              Today's jobs: {typeLabels.join(', ')}
            </p>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1">
              {visibleItems.map(item => (
                <label key={item} className="flex items-center gap-2 text-sm text-gray-700">
                  <input
                    type="checkbox"
                    checked={checkedItems.has(item)}
                    onChange={() => {
                      setCheckedItems(prev => {
                        const next = new Set(prev)
                        if (next.has(item)) next.delete(item)
                        else next.add(item)
                        return next
                      })
                    }}
                    className="w-4 h-4 rounded border-gray-300 text-brand-green focus:ring-brand-green"
                  />
                  <span className={checkedItems.has(item) ? 'line-through text-gray-400' : ''}>{item}</span>
                </label>
              ))}
            </div>
            {needsExpand && (
              <button
                type="button"
                onClick={() => setChecklistExpanded(prev => !prev)}
                className="mt-2 text-xs font-medium hover:opacity-80"
                style={{ color: '#2D5016' }}
              >
                {checklistExpanded ? `Show less` : `Show all ${equipmentList.length} items`}
              </button>
            )}
            {allChecked && (
              <p className="mt-2 text-xs font-semibold text-green-700">All loaded up — go get it!</p>
            )}
          </div>
        )
      })()}

      <ActionError reported={actionError.reported} forKey="page" onDismiss={actionError.clear} />

      {rainDay.outcome && (
        <RainDayOutcome outcome={rainDay.outcome} onRetry={rainDay.retry} onDismiss={rainDay.dismiss} retrying={rainDay.isPending} />
      )}

      {/* Rain Day Modal */}
      {showRainDay && (
        <div className="border-2 border-green-300 rounded-lg p-4 mb-4" style={{ backgroundColor: '#dff7df' }}>
          <h3 className="font-semibold mb-2" style={{ color: '#2D5016' }}>Rain Day — Move All Scheduled Jobs</h3>
          <p className="text-sm mb-3" style={{ color: '#4A7D26' }}>Jobs already in progress or completed won't be moved.</p>
          <input
            type="date"
            value={rainDayDate}
            onChange={(e) => setRainDayDate(e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm mb-3 focus:outline-none focus:ring-2 focus:ring-brand-green"
          />
          <div className="flex gap-2">
            <button
              onClick={() => {
                if (!rainDayDate) return
                setShowRainDay(false)
                rainDay.start(getToday(), rainDayDate)
              }}
              disabled={rainDay.isPending}
              className="flex-1 bg-brand-green text-white py-2 rounded-md font-medium text-sm hover:bg-brand-accent transition-colors"
            >
              {rainDay.isPending ? 'Moving...' : 'Move All Jobs'}
            </button>
            <button
              onClick={() => setShowRainDay(false)}
              className="px-4 py-2 text-sm text-gray-500 hover:text-gray-700"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Reschedule Single Job Modal */}
      {rescheduleJobId && (
        <div className="bg-yellow-50 border-2 border-yellow-300 rounded-lg p-4 mb-4">
          <h3 className="font-semibold text-yellow-800 mb-2">
            Reschedule — {(() => {
              const target = todayJobs?.find(j => j.id === rescheduleJobId)
              return (target && getJobDisplayName(target)) ?? 'Job'
            })()}
          </h3>
          <input
            type="date"
            value={rescheduleDate}
            onChange={(e) => setRescheduleDate(e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm mb-3 focus:outline-none focus:ring-2 focus:ring-yellow-400"
          />
          <div className="flex gap-2">
            <button
              onClick={() => {
                if (!rescheduleDate) return
                actionError.clear()
                const target = todayJobs?.find(j => j.id === rescheduleJobId)
                rescheduleJob.mutate(
                  { jobId: rescheduleJobId, newDate: rescheduleDate },
                  {
                    onSuccess: () => {
                      setRescheduleJobId(null)
                      refetch()
                    },
                    onError: (err) =>
                      actionError.report('reschedule', `Couldn't move ${(target && getJobDisplayName(target)) ?? 'this job'}`, err),
                  }
                )
              }}
              disabled={rescheduleJob.isPending}
              className="flex-1 bg-yellow-500 text-white py-2 rounded-md font-medium text-sm hover:bg-yellow-600 transition-colors"
            >
              {rescheduleJob.isPending ? 'Moving...' : 'Move to This Date'}
            </button>
            <button
              onClick={() => setRescheduleJobId(null)}
              className="px-4 py-2 text-sm text-gray-500 hover:text-gray-700"
            >
              Cancel
            </button>
          </div>
          <ActionError reported={actionError.reported} forKey="reschedule" onDismiss={actionError.clear} />
        </div>
      )}

      {/* Follow-Up Reminders */}
      {reminders && reminders.filter(r => !r.is_completed).length > 0 && (
        <div className="mb-4 space-y-2">
          <h3 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">Follow-Ups</h3>
          <ActionError reported={actionError.reported} forKey="reminder" onDismiss={actionError.clear} />
          {reminders.filter(r => !r.is_completed).map((rem) => {
            const isOverdue = rem.reminder_date < getToday()
            const name = rem.customers?.name ?? rem.prospect_name ?? 'Unknown'
            return (
              <div
                key={rem.id}
                className="flex items-start gap-3 rounded-lg border-l-4 p-3"
                style={{ borderColor: '#8B7355', backgroundColor: '#f8f3ed' }}
              >
                <button
                  onClick={() => {
                    actionError.clear()
                    completeReminder.mutate(rem.id, {
                      onError: (err) => actionError.report('reminder', `Couldn't mark the follow-up for ${name} done`, err),
                    })
                  }}
                  aria-label={`Mark follow-up for ${name} done`}
                  className="mt-0.5 w-5 h-5 rounded border-2 flex-shrink-0 transition-colors"
                  style={{ borderColor: '#8B7355' }}
                  onMouseEnter={(e) => e.currentTarget.style.backgroundColor = '#e5d6c4'}
                  onMouseLeave={(e) => e.currentTarget.style.backgroundColor = 'transparent'}
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-semibold text-gray-800">{name}</p>
                    {isOverdue && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-red-500 text-white font-medium">
                        Overdue
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-gray-600">{rem.note}</p>
                  {rem.customers?.phone && (
                    <a href={`tel:${rem.customers.phone}`} className="text-xs text-blue-600 hover:underline">
                      {rem.customers.phone}
                    </a>
                  )}
                  {rem.prospect_phone && !rem.customers && (
                    <a href={`tel:${rem.prospect_phone}`} className="text-xs text-blue-600 hover:underline">
                      {rem.prospect_phone}
                    </a>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Follow-Up Form Modal */}
      {showFollowUp && <FollowUpForm onClose={() => setShowFollowUp(false)} />}

      {/* Convert Quote Modal */}
      {convertJobId && <ConvertQuoteModal
        job={todayJobs?.find(j => j.id === convertJobId) ?? null}
        onClose={() => setConvertJobId(null)}
        onConvert={async (customer, job) => {
          // One request: customer, service job and closing the visit commit together or not at all.
          await convertQuoteVisit.mutateAsync({ quoteVisitId: convertJobId, customer, job })
          setConvertJobId(null)
          refetch()
        }}
      />}

      {/* No jobs */}
      {totalCount === 0 && (
        <div className="bg-white rounded-lg border border-gray-100 p-8 text-center">
          <p className="text-gray-400 text-lg mb-1">No jobs today</p>
          <p className="text-gray-300 text-sm">Enjoy your day off!</p>
        </div>
      )}

      {/* Photo prompt overlay */}
      {workflow.step === 'photo_prompt' && (
        <div className="bg-yellow-50 border-2 border-yellow-300 rounded-lg p-4 mb-4">
          <h3 className="font-semibold text-yellow-800 mb-2">Job Complete — Take a Photo</h3>
          <p className="text-sm text-yellow-700 mb-3">
            Snap a photo of the completed work. The photo is saved to the job once you pick how the customer pays.
          </p>

          {photoFile && (
            <div className="mb-3">
              <img
                src={URL.createObjectURL(photoFile)}
                alt="Preview"
                className="w-full aspect-[4/3] object-cover rounded-lg"
              />
            </div>
          )}

          <div className="flex gap-2">
            <button
              onClick={() => fileInputRef.current?.click()}
              className="flex-1 bg-brand-green text-white py-3 rounded-md font-medium hover:bg-brand-accent transition-colors"
            >
              {photoFile ? 'Retake Photo' : 'Take Photo'}
            </button>
            {photoFile && (
              <button
                onClick={handlePhotoTaken}
                className="flex-1 bg-green-600 text-white py-3 rounded-md font-medium hover:bg-green-700 transition-colors"
              >
                Complete & Invoice
              </button>
            )}
          </div>
          <button
            onClick={handleSkipPhoto}
            className="w-full mt-2 bg-gray-200 text-gray-700 py-3 rounded-md font-medium text-sm hover:bg-gray-300 transition-colors"
          >
            Skip Photo — Just Complete &amp; Invoice
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => setPhotoFile(e.target.files?.[0] ?? null)}
            className="hidden"
          />
        </div>
      )}

      {/* Payment Method Modal — drives job completion */}
      {paymentMethodJob && workflow.step === 'payment_method' && (
        <PaymentMethodModal
          isOpen={true}
          job={paymentMethodJob}
          photoFile={workflow.photoFile}
          onClose={() => setWorkflow({ step: 'photo_prompt', jobId: workflow.jobId })}
          onCardNow={(invoice) => setCardPaymentInvoice(invoice)}
          // The modal marks the job completed itself and calls this only once that succeeded; if it
          // fails, the modal stays open with the error (never the photo prompt) (alc-lwo).
          onComplete={() => {
            setPhotoFile(null)
            setWorkflow({ step: 'idle' })
            refetch()
          }}
        />
      )}

      {/* On-site Card Payment Modal — opens after Card Now creates invoice */}
      {cardPaymentInvoice && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
          <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-gray-800">
                Payment — {cardPaymentInvoice.invoice_number}
              </h3>
              <button
                onClick={() => {
                  // Closed with × (perhaps after a charge): refresh invoices as Done does (alc-yk8).
                  setCardPaymentInvoice(null)
                  queryClient.invalidateQueries({ queryKey: ['invoices'] })
                }}
                className="text-gray-400 hover:text-gray-600 text-xl"
                aria-label="Close"
              >
                &times;
              </button>
            </div>
            <PaymentForm
              invoice={cardPaymentInvoice}
              // alc-yk8: called when Aaron taps Done on the result PaymentForm shows (paid, bank
              // payment submitted, or bank account to verify); the invoice page shows the rest.
              onSuccess={(_status: PaymentResultStatus) => {
                setCardPaymentInvoice(null)
                queryClient.invalidateQueries({ queryKey: ['invoices'] })
              }}
            />
          </div>
        </div>
      )}

      {/* Job list */}
      <div className="space-y-3">
        {sortedJobs.map((job, index) => {
          const isQuoteVisit = job.job_type === 'quote_visit'
          const service = isQuoteVisit ? 'Quote Visit' : getServiceLabels(job.service_type)
          const isActive = job.status === 'in_progress'
          const isDone = job.status === 'completed' || job.status === 'cancelled'
          const isNext = !isDone && !isActive && !activeJob && sortedJobs.filter(j => j.status === 'scheduled').indexOf(job) === 0

          return (
            <div
              key={job.id}
              className={`rounded-lg border-2 p-4 transition-all ${
                isActive
                  ? 'border-yellow-400 shadow-md'
                  : isDone
                  ? 'border-gray-200 opacity-60'
                  : isNext
                  ? 'border-brand-green shadow-sm'
                  : 'border-green-200'
              }`}
              style={{ backgroundColor: isDone ? '#e8f5e8' : '#c0efbf' }}
            >
              {/* Stop number + service */}
              <div className="flex items-start justify-between mb-2">
                <div className="flex items-center gap-2">
                  {!isDone && (
                    <span className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold ${
                      isActive ? 'bg-yellow-400 text-yellow-900' : 'bg-gray-200 text-gray-600'
                    }`}>
                      {index + 1}
                    </span>
                  )}
                  {isDone && (
                    <span className="w-7 h-7 rounded-full flex items-center justify-center text-xs bg-green-100 text-green-600">
                      &#10003;
                    </span>
                  )}
                  <div>
                    <div className="flex items-center gap-1.5">
                      <p className="font-semibold text-gray-800 text-sm">{service}</p>
                      {isQuoteVisit && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-purple-100 text-purple-700 font-medium">
                          Quote
                        </span>
                      )}
                      {job.is_rescheduled && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-yellow-100 text-yellow-700 font-medium">
                          Rescheduled
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-gray-500">{getJobDisplayName(job)}</p>
                    {job.is_rescheduled && job.original_date && (
                      <p className="text-[10px] text-yellow-600">
                        Originally {formatDate(job.original_date, { month: 'short', day: 'numeric' })}
                      </p>
                    )}
                  </div>
                </div>
                {job.estimated_price && (
                  <span className="text-sm font-medium text-gray-600">
                    ${Number(job.estimated_price).toFixed(0)}
                  </span>
                )}
              </div>

              {/* Address */}
              <p className="text-xs font-medium mb-3 pl-9" style={{ color: '#132b13' }}>
                {getJobAddress(job)}
              </p>

              {/* Action buttons */}
              {!isDone && (workflow.step === 'idle' || (workflow.step === 'in_progress' && isActive)) && (
                <div className="flex gap-2 pl-9">
                  {job.status === 'scheduled' && !activeJob && (
                    <button
                      onClick={() => handleStart(job)}
                      disabled={updateJob.isPending}
                      className={`flex-1 py-2.5 rounded-md font-medium text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-brand-green disabled:opacity-50 disabled:cursor-not-allowed ${
                        isNext
                          ? 'bg-brand-green text-white hover:bg-brand-accent'
                          : 'bg-brand-gold text-brand-green hover:bg-brand-goldLight'
                      }`}
                    >
                      Start &rarr; Navigate
                    </button>
                  )}
                  {job.status === 'scheduled' && (
                    <>
                      <button
                        onClick={() => {
                          setRescheduleDate(addDays(todayInLouisville(), 1))
                          setRescheduleJobId(job.id)
                        }}
                        className="px-3 py-2.5 border border-yellow-300 text-yellow-700 rounded-md text-sm font-medium hover:bg-yellow-100 transition-colors"
                      >
                        Move
                      </button>
                      {job.recurring_schedule_id && (
                        <button
                          onClick={() => handleSkip(job)}
                          className="px-4 py-2.5 border rounded-md text-sm font-medium transition-colors"
                          style={{ backgroundColor: '#fff25c', color: '#132b13', borderColor: '#e6d94f' }}
                          onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = '#fff8a9')}
                          onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = '#fff25c')}
                        >
                          Skip
                        </button>
                      )}
                    </>
                  )}
                  {isActive && job.job_type === 'quote_visit' && (
                    <>
                      <button
                        onClick={() => setConvertJobId(job.id)}
                        className="flex-1 bg-purple-600 text-white py-2.5 rounded-md font-medium text-sm hover:bg-purple-700 transition-colors"
                      >
                        Won — Add to Schedule
                      </button>
                      <button
                        onClick={() => {
                          const address = getJobAddress(job)
                          if (address) openInMapsApp(address)
                        }}
                        className="px-3 py-2.5 border border-blue-300 text-blue-600 rounded-md text-sm hover:bg-blue-50 transition-colors"
                      >
                        Navigate
                      </button>
                      <button
                        onClick={() => {
                          actionError.clear()
                          updateJob.mutate(
                            { id: job.id, status: 'completed', actual_end_time: new Date().toISOString() },
                            {
                              onSuccess: () => { setWorkflow({ step: 'idle' }); refetch() },
                              onError: (err) =>
                                actionError.report(job.id, `Couldn't mark the quote visit for ${getJobDisplayName(job) ?? 'this customer'} done`, err),
                            }
                          )
                        }}
                        disabled={updateJob.isPending}
                        className="px-3 py-2.5 border border-gray-300 text-gray-600 rounded-md text-sm hover:bg-gray-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        Done
                      </button>
                    </>
                  )}
                  {isActive && job.job_type !== 'quote_visit' && (
                    <>
                      <button
                        onClick={() => handleFinished(job.id)}
                        className="flex-1 bg-green-600 text-white py-2.5 rounded-md font-medium text-sm hover:bg-green-700 transition-colors"
                      >
                        Finished
                      </button>
                      <button
                        onClick={() => {
                          const address = getJobAddress(job)
                          if (address) openInMapsApp(address)
                        }}
                        className="px-3 py-2.5 border border-blue-300 text-blue-600 rounded-md text-sm hover:bg-blue-50 transition-colors"
                      >
                        Navigate
                      </button>
                    </>
                  )}
                </div>
              )}

              <div className="pl-9">
                <ActionError reported={actionError.reported} forKey={job.id} onDismiss={actionError.clear} />
              </div>

              {/* Status for completed */}
              {job.status === 'completed' && (
                <p className="text-xs text-green-600 font-medium pl-9">
                  {isQuoteVisit ? 'Quote completed' : 'Completed & invoiced'}
                </p>
              )}
              {job.status === 'cancelled' && (
                <p className="text-xs text-gray-400 font-medium pl-9">Skipped</p>
              )}
            </div>
          )
        })}
      </div>

      {/* Completed Reminders */}
      {reminders && reminders.filter(r => r.is_completed).length > 0 && (
        <div className="mt-4 space-y-2 opacity-50">
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Completed Follow-Ups</h3>
          {reminders.filter(r => r.is_completed).map((rem) => (
            <div key={rem.id} className="flex items-start gap-3 rounded-lg border-l-4 border-green-300 bg-green-50 p-3">
              <span className="mt-0.5 w-5 h-5 rounded border-2 border-green-400 bg-green-400 flex-shrink-0 flex items-center justify-center text-white text-xs">
                &#10003;
              </span>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-gray-600 line-through">
                  {rem.customers?.name ?? rem.prospect_name ?? 'Unknown'}
                </p>
                <p className="text-sm text-gray-400">{rem.note}</p>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* All done message */}
      {totalCount > 0 && completedCount === totalCount && (
        <div className="bg-green-50 border border-green-200 rounded-lg p-6 mt-4 text-center">
          <p className="text-green-800 font-bold text-lg">All done for today!</p>
          <p className="text-green-600 text-sm mt-1">{completedCount} jobs completed</p>
        </div>
      )}
    </div>
  )
}

/** Modal to convert a quote visit into a customer + scheduled job */
function ConvertQuoteModal({
  job,
  onClose,
  onConvert,
}: {
  job: JobWithCustomer | null
  onClose: () => void
  onConvert: (customer: ConvertQuoteVisitInput['customer'], job: ConvertQuoteVisitInput['job']) => Promise<void>
}) {
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [address, setAddress] = useState('')
  const [serviceType, setServiceType] = useState('')
  const [schedDate, setSchedDate] = useState('')
  const [price, setPrice] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Pre-fill from quote visit notes
  useEffect(() => {
    if (!job) return
    const notes = job.notes ?? ''
    const prospectMatch = notes.match(/Prospect: (.+?) \| (.+)/)
    const addressMatch = notes.match(/Address: (.+)/)
    if (prospectMatch) {
      setName(prospectMatch[1])
      setPhone(prospectMatch[2])
    }
    if (addressMatch) setAddress(addressMatch[1])
    if (job.service_type) setServiceType(job.service_type)
    // Default to next week
    setSchedDate(addDays(todayInLouisville(), 7))
  }, [job])

  if (!job) return null

  const handleSubmit = async () => {
    if (!name || !phone || !address || !serviceType || !schedDate) return
    setSaving(true)
    setError(null)
    try {
      await onConvert(
        {
          name,
          phone,
          property_address: address,
          property_city: 'Louisville',
          property_state: 'KY',
          property_zip: '',
          email: null,
          property_size: 'medium',
        },
        {
          service_type: serviceType,
          scheduled_date: schedDate,
          estimated_price: price ? parseFloat(price) : null,
          notes: null,
        }
      )
    } catch (err) {
      // An error from the server means it rolled the whole convert back. With no reply it may have
      // gone through, and a retry returns the first result, so the message says so. The form stays.
      setError(failureMessage(`Couldn't add ${name} to the schedule`, err, { repeatIsSafe: true }))
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
      <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-gray-800">Add to Schedule</h3>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl">&times;</button>
        </div>

        <div className="space-y-3">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Customer Name</label>
            <input value={name} onChange={e => setName(e.target.value)} className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Phone</label>
            <input value={phone} onChange={e => setPhone(e.target.value)} type="tel" className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Property Address</label>
            <input value={address} onChange={e => setAddress(e.target.value)} className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Service</label>
            <select value={serviceType} onChange={e => setServiceType(e.target.value)} className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm">
              <option value="">Select service...</option>
              {SERVICE_TYPES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">First Service Date</label>
            <input value={schedDate} onChange={e => setSchedDate(e.target.value)} type="date" className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Price <span className="text-gray-400 font-normal">(optional)</span></label>
            <input value={price} onChange={e => setPrice(e.target.value)} type="number" step="0.01" placeholder="0.00" className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm" />
          </div>
        </div>

        <FormError message={error} className="mt-4" />

        <div className="flex gap-2 mt-4">
          <button
            onClick={handleSubmit}
            disabled={saving || !name || !phone || !address || !serviceType || !schedDate}
            className="flex-1 bg-purple-600 text-white py-2 rounded-md font-medium text-sm hover:bg-purple-700 transition-colors disabled:opacity-50"
          >
            {saving ? 'Creating...' : 'Create Customer & Job'}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-sm text-gray-500 hover:text-gray-700">Cancel</button>
        </div>
      </div>
    </div>
  )
}
