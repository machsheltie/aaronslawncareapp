import { useState } from 'react'
import { Link, useParams, useNavigate } from 'react-router-dom'
import { useJob, useUpdateJob, useDeleteJob, useRescheduleJob, STATUS_OPTIONS, getServiceLabels, CANCELLED_BY_HAND } from '@/hooks/useJobs'
import JobPhotos from '@/components/photos/JobPhotos'
import PaymentMethodModal from '@/components/payments/PaymentMethodModal'
import PaymentForm, { type PaymentResultStatus } from '@/components/payments/PaymentForm'
import type { InvoiceWithCustomer } from '@/hooks/useInvoices'
import { useQueryClient } from '@tanstack/react-query'
import { addDays, formatDate, todayInLouisville } from '@/lib/dates'
import { getJobAddress, getJobDisplayName, getJobPhone } from '@/lib/prospect'
import { ActionError, useActionError } from '@/components/common/ActionError'
import { FIELD_MUTATION } from '@/lib/queryClient'

export default function JobDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { data: job, isLoading, isFetching, error, refetch } = useJob(id)
  const updateJob = useUpdateJob(FIELD_MUTATION)
  const deleteJob = useDeleteJob(FIELD_MUTATION)
  const rescheduleJob = useRescheduleJob(FIELD_MUTATION)
  const [editingNotes, setEditingNotes] = useState(false)
  const [noteText, setNoteText] = useState('')
  const [showReschedule, setShowReschedule] = useState(false)
  const [rescheduleDate, setRescheduleDate] = useState('')
  const [paymentModalOpen, setPaymentModalOpen] = useState(false)
  const [cardPaymentInvoice, setCardPaymentInvoice] = useState<InvoiceWithCustomer | null>(null)
  const queryClient = useQueryClient()
  const actionError = useActionError()

  const handleStatusChange = (newStatus: string) => {
    if (!job) return
    const updates: Record<string, unknown> = { id: job.id, status: newStatus }
    if (newStatus === 'in_progress') updates.actual_start_time = new Date().toISOString()
    if (newStatus === 'completed') updates.actual_end_time = new Date().toISOString()
    if (newStatus === 'cancelled') Object.assign(updates, CANCELLED_BY_HAND)
    const verb = newStatus === 'in_progress' ? 'start' : newStatus === 'completed' ? 'complete' : 'cancel'
    actionError.clear()
    updateJob.mutate(updates as Parameters<typeof updateJob.mutate>[0], {
      onError: (err) => actionError.report('job', `Couldn't ${verb} this job`, err),
    })
  }

  const handleCancelJob = () => {
    if (!confirm("Cancel this job? It will not be rescheduled. To put it on another day, use Reschedule instead.")) return
    handleStatusChange('cancelled')
  }

  const handleDelete = () => {
    if (job && confirm('Delete this job?')) {
      actionError.clear()
      deleteJob.mutate(job.id, {
        onSuccess: () => navigate('/jobs'),
        onError: (err) => actionError.report('job', "Couldn't delete this job", err),
      })
    }
  }

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
      </div>
    )
  }

  // The API answers a .single() with no matching row as 406 / PGRST116 (a
  // malformed id gets 400/404). Anything else (network drop, 5xx, timeout) is
  // a failed load, not a missing job. No error and no data means the request
  // is paused waiting for signal.
  const errStatus = (error as { status?: unknown } | null)?.status
  const notFound =
    error != null &&
    typeof error === 'object' &&
    ((error as { code?: unknown }).code === 'PGRST116' || errStatus === 400 || errStatus === 404)
  const loadFailed = !job && !notFound && (error != null || id !== undefined)

  if (loadFailed) {
    return (
      <div className="max-w-lg mx-auto py-8">
        <div role="alert" className="bg-red-50 border-2 border-red-300 rounded-lg p-6 text-center">
          <p className="text-xl font-bold text-red-800 mb-2">
            {error != null ? "Couldn't load this job" : "No signal: can't load this job"}
          </p>
          <p className="text-base text-red-900 mb-5">
            {error != null
              ? 'The job is not gone. Check your signal, then tap Retry.'
              : "It will appear when you're back online."}
          </p>
          <button
            type="button"
            disabled={isFetching}
            onClick={() => refetch()}
            className="w-full min-h-14 bg-brand-green text-white text-lg font-semibold rounded-lg px-6 py-3 hover:opacity-90 transition-opacity disabled:opacity-60"
          >
            {isFetching ? 'Retrying...' : 'Retry'}
          </button>
        </div>
        <div className="text-center mt-4">
          <Link to="/jobs" className="text-brand-green hover:underline">Back to jobs</Link>
        </div>
      </div>
    )
  }

  if (!job) {
    return (
      <div className="text-center py-12">
        <p className="text-red-500 mb-4">Job not found.</p>
        <Link to="/jobs" className="text-brand-green hover:underline">Back to jobs</Link>
      </div>
    )
  }

  const serviceLabel = getServiceLabels(job.service_type)
  const statusInfo = STATUS_OPTIONS.find(s => s.value === job.status)

  return (
    <div className="max-w-2xl mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <Link to="/jobs" className="text-sm text-brand-green hover:underline mb-1 inline-block">
            &larr; All Jobs
          </Link>
          <h2 className="text-2xl font-bold text-gray-800">{serviceLabel}</h2>
          <div className="flex items-center gap-2 mt-1">
            <span className={`inline-block text-xs px-2 py-0.5 rounded-full font-medium ${statusInfo?.color ?? ''}`}>
              {statusInfo?.label ?? job.status}
            </span>
            {job.is_rescheduled && job.original_date && (
              <span className="text-xs px-2 py-0.5 rounded-full bg-yellow-100 text-yellow-700 font-medium">
                Rescheduled from {formatDate(job.original_date, { month: 'short', day: 'numeric' })}
              </span>
            )}
          </div>
        </div>
        <div className="flex gap-2">
          {(job.status === 'scheduled' || job.status === 'in_progress') && (
            <button
              onClick={() => {
                setRescheduleDate(addDays(todayInLouisville(), 1))
                setShowReschedule(true)
              }}
              className="bg-yellow-100 text-yellow-800 px-4 py-2 rounded-md text-sm font-medium hover:bg-yellow-200 transition-colors"
            >
              Reschedule
            </button>
          )}
          <Link
            to={`/jobs/${job.id}/edit`}
            className="bg-brand-green text-white px-4 py-2 rounded-md text-sm font-medium hover:bg-brand-accent transition-colors"
          >
            Edit
          </Link>
          <button
            onClick={handleDelete}
            className="border border-red-300 text-red-600 px-4 py-2 rounded-md text-sm font-medium hover:bg-red-50 transition-colors"
          >
            Delete
          </button>
        </div>
      </div>

      <ActionError reported={actionError.reported} forKey="job" onDismiss={actionError.clear} />

      {/* Status Actions */}
      {(job.status === 'scheduled' || job.status === 'in_progress') && (
        <div className="bg-white rounded-lg shadow-sm border border-gray-100 p-4 mb-4 flex gap-3">
          {job.status === 'scheduled' && (
            <button
              onClick={() => handleStatusChange('in_progress')}
              disabled={updateJob.isPending}
              className="flex-1 bg-yellow-100 text-yellow-800 py-2 rounded-md font-medium hover:bg-yellow-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Start Job
            </button>
          )}
          {job.status === 'in_progress' && (
            <button
              onClick={() => (job.customer_id ? setPaymentModalOpen(true) : handleStatusChange('completed'))}
              disabled={updateJob.isPending}
              className="flex-1 bg-green-100 text-green-800 py-2 rounded-md font-medium hover:bg-green-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Complete Job
            </button>
          )}
          <button
            onClick={handleCancelJob}
            disabled={updateJob.isPending}
            className="px-4 py-2 border border-gray-300 text-gray-600 rounded-md text-sm hover:bg-gray-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel job
          </button>
        </div>
      )}

      {/* Create Invoice for completed jobs */}
      {job.status === 'completed' && job.customer_id && (
        <Link
          to={`/documents/invoices/new?customer=${job.customer_id}&job=${job.id}`}
          className="block bg-brand-green text-white text-center py-3 rounded-lg font-medium hover:bg-brand-accent transition-colors mb-4"
        >
          Create Invoice for This Job
        </Link>
      )}

      {/* Reschedule Panel */}
      {showReschedule && (
        <div className="bg-yellow-50 border-2 border-yellow-300 rounded-lg p-4 mb-4">
          <h3 className="font-semibold text-yellow-800 mb-2">Reschedule Job</h3>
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
                rescheduleJob.mutate(
                  { jobId: job.id, newDate: rescheduleDate },
                  {
                    onSuccess: () => setShowReschedule(false),
                    onError: (err) => actionError.report('reschedule', "Couldn't move this job", err),
                  }
                )
              }}
              disabled={rescheduleJob.isPending}
              className="flex-1 bg-yellow-500 text-white py-2 rounded-md font-medium text-sm hover:bg-yellow-600 transition-colors"
            >
              {rescheduleJob.isPending ? 'Moving...' : 'Move to This Date'}
            </button>
            <button
              onClick={() => setShowReschedule(false)}
              className="px-4 py-2 text-sm text-gray-500 hover:text-gray-700"
            >
              Cancel
            </button>
          </div>
          <ActionError reported={actionError.reported} forKey="reschedule" onDismiss={actionError.clear} />
        </div>
      )}

      {/* Info Card */}
      <div className="bg-white rounded-lg shadow-sm border border-gray-100 p-6 space-y-4">
        <Section title={job.customers ? 'Customer' : 'Prospect'}>
          <InfoRow label="Name" value={getJobDisplayName(job) ?? '—'} />
          <InfoRow label="Address" value={job.customers?.property_address ?? (getJobAddress(job) || '—')} />
          {getJobPhone(job) && <InfoRow label="Phone" value={getJobPhone(job)} />}
        </Section>

        <Section title="Schedule">
          <InfoRow
            label="Date"
            value={formatDate(job.scheduled_date, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
          />
          {job.scheduled_time_start && (
            <InfoRow label="Time" value={`${job.scheduled_time_start.slice(0, 5)}${job.scheduled_time_end ? ' – ' + job.scheduled_time_end.slice(0, 5) : ''}`} />
          )}
        </Section>

        <Section title="Pricing">
          <InfoRow label="Estimated" value={job.estimated_price ? `$${Number(job.estimated_price).toFixed(2)}` : '—'} />
          <InfoRow label="Actual" value={job.actual_price ? `$${Number(job.actual_price).toFixed(2)}` : '—'} />
        </Section>

        {job.actual_start_time && (
          <Section title="Time Tracking">
            <InfoRow label="Started" value={new Date(job.actual_start_time).toLocaleString()} />
            {job.actual_end_time && (
              <InfoRow label="Completed" value={new Date(job.actual_end_time).toLocaleString()} />
            )}
          </Section>
        )}

        <Section title="Notes">
          {job.notes && <NoteBlock label="Job Notes" text={job.notes} />}
          {job.customer_instructions && <NoteBlock label="Customer Instructions" text={job.customer_instructions} />}
          {job.completion_notes && <NoteBlock label="Completion Notes" text={job.completion_notes} />}

          {editingNotes ? (
            <div className="mt-2">
              <textarea
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                rows={3}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-brand-green"
                placeholder="Add a note..."
                autoFocus
              />
              <div className="flex gap-2 mt-2">
                <button
                  onClick={() => {
                    // The editor stays open, with the typed text, until the save is confirmed.
                    actionError.clear()
                    updateJob.mutate(
                      { id: job.id, notes: noteText || null },
                      {
                        onSuccess: () => setEditingNotes(false),
                        onError: (err) => actionError.report('note', "Couldn't save the note", err),
                      }
                    )
                  }}
                  disabled={updateJob.isPending}
                  className="px-3 py-1.5 bg-brand-green text-white text-sm rounded-md font-medium hover:bg-brand-accent transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {updateJob.isPending ? 'Saving...' : 'Save'}
                </button>
                <button
                  onClick={() => setEditingNotes(false)}
                  className="px-3 py-1.5 text-sm text-gray-500 hover:text-gray-700"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => { setNoteText(job.notes ?? ''); setEditingNotes(true) }}
              className="text-sm text-brand-green hover:underline mt-2"
            >
              {job.notes ? 'Edit note' : '+ Add note'}
            </button>
          )}
          <ActionError reported={actionError.reported} forKey="note" onDismiss={actionError.clear} />
        </Section>

        <JobPhotos jobId={job.id} />
      </div>

      {paymentModalOpen && (
        <PaymentMethodModal
          isOpen={paymentModalOpen}
          job={job}
          onClose={() => setPaymentModalOpen(false)}
          onCardNow={(invoice) => setCardPaymentInvoice(invoice)}
          // The modal has already marked the job completed (alc-lwo).
          onComplete={() => setPaymentModalOpen(false)}
        />
      )}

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
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-2">{title}</h3>
      {children}
    </div>
  )
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between py-1">
      <span className="text-sm text-gray-500">{label}</span>
      <span className="text-sm text-gray-800 font-medium">{value}</span>
    </div>
  )
}

function NoteBlock({ label, text }: { label: string; text: string }) {
  return (
    <div className="mb-2">
      <p className="text-xs text-gray-400 mb-0.5">{label}</p>
      <p className="text-sm text-gray-700">{text}</p>
    </div>
  )
}
