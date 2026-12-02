import { useRef, useState } from 'react'
import { useUploadPhoto } from '@/hooks/usePhotos'
import {
  useCreateInvoice,
  useCreateStripeInvoice,
  useRecordPayment,
  type InvoiceWithCustomer,
} from '@/hooks/useInvoices'
import { getServiceLabels, useUpdateJob } from '@/hooks/useJobs'
import type { JobWithCustomer } from '@/hooks/useJobs'
import { normalizeToE164 } from '@/lib/phone'
import { todayInLouisville } from '@/lib/dates'

type Props = {
  isOpen: boolean
  /** The user backed out without finishing the job. */
  onClose: () => void
  /**
   * The job is now marked completed (the modal marks it); the parent closes the modal. Never
   * called if marking it failed: the modal then shows the error and a retry.
   */
  onComplete: () => void
  /** Invoked with a newly created app invoice when user chose Card Now — parent opens PaymentForm. */
  onCardNow?: (invoice: InvoiceWithCustomer) => void
  job: JobWithCustomer
  /** The after photo: saved to the job once a payment method is picked, whichever one (alc-wum). */
  photoFile?: File
}

type UiState =
  | { kind: 'idle' }
  | { kind: 'loading'; method: 'text' | 'cash' | 'check' | 'card' | 'complete' | 'photo' }
  | { kind: 'text_ready'; smsUri: string; hostedUrl: string; copied: boolean }
  | { kind: 'success' }
  | { kind: 'error'; message: string }
  // The job could not be marked completed. `invoiced`: its invoice is already saved.
  | { kind: 'complete_failed'; message: string; invoiced: boolean }
  // The job is done and paid for, but the after photo did not upload. The File is kept for Retry.
  | { kind: 'photo_failed' }

// A request that never got a reply (no signal, or the connection dropped mid-way) may still have
// been done by the server; retrying is safe because a job keeps one invoice (alc-lwo).
function errorText(err: unknown, fallback: string): string {
  if (err instanceof TypeError || (err instanceof Error && /failed to fetch|network/i.test(err.message))) {
    return 'No signal, or the connection dropped. Check your signal and try again. The customer will not be invoiced twice.'
  }
  return err instanceof Error && err.message ? err.message : fallback
}

export default function PaymentMethodModal({
  isOpen,
  onClose,
  onComplete,
  onCardNow,
  job,
  photoFile,
}: Props) {
  const [state, setState] = useState<UiState>({ kind: 'idle' })
  const uploadPhoto = useUploadPhoto()
  const createStripeInvoice = useCreateStripeInvoice()
  const createInvoice = useCreateInvoice()
  const recordPayment = useRecordPayment()
  const updateJob = useUpdateJob()
  // One app invoice id and one photo upload per modal, so a Text Invoice retried after a lost
  // reply sends the same invoice again instead of a new one.
  const textInvoiceId = useRef<string | null>(null)
  const uploadedPhotoPath = useRef<string | undefined>(undefined)
  // What to do once the job is finished, held while the photo warning is on screen.
  const afterFinish = useRef<(() => void) | null>(null)

  if (!isOpen) return null

  const customer = job.customers
  // A job with no customer (a quote visit for a prospect) has nobody to invoice.
  const customerId = job.customer_id
  const customerName = customer?.name ?? 'Customer'
  const firstName = customerName.split(' ')[0]
  const phone = customer?.phone ?? ''
  const hasPhone = Boolean(phone)

  const amount = Number(job.actual_price ?? job.estimated_price ?? 0)
  const notes = `${getServiceLabels(job.service_type)} — ${todayInLouisville()}`

  const disabled = state.kind === 'loading' || state.kind === 'success'

  const flashSuccessThenClose = (after: () => void) => {
    setState({ kind: 'success' })
    setTimeout(() => {
      after()
      setState({ kind: 'idle' })
    }, 500)
  }

  // Saves the after photo to the job, once. A failure never blocks payment or completion: it
  // returns false and the warning with a Retry is shown when the job is finished.
  const savePhoto = async (): Promise<boolean> => {
    if (!photoFile || uploadedPhotoPath.current) return true
    try {
      const uploaded = await uploadPhoto.mutateAsync({ jobId: job.id, file: photoFile, photoType: 'after' })
      uploadedPhotoPath.current = uploaded.storage_path
      return true
    } catch {
      return false
    }
  }

  const photoPending = () => Boolean(photoFile) && !uploadedPhotoPath.current

  const finish = (then?: () => void) =>
    flashSuccessThenClose(() => {
      then?.()
      onComplete()
    })

  const handleRetryPhoto = async () => {
    setState({ kind: 'loading', method: 'photo' })
    if (await savePhoto()) finish(afterFinish.current ?? undefined)
    else setState({ kind: 'photo_failed' })
  }

  const handleSkipPhoto = () => finish(afterFinish.current ?? undefined)

  // Marks the job completed, then hands back to the parent. On failure the modal stays open with
  // the error and a retry that only marks the job (the invoice is never created again).
  const completeJob = async ({ invoiced, then }: { invoiced: boolean; then?: () => void }) => {
    setState({ kind: 'loading', method: 'complete' })
    try {
      await updateJob.mutateAsync({ id: job.id, status: 'completed', actual_end_time: new Date().toISOString() })
    } catch (err) {
      setState({ kind: 'complete_failed', invoiced, message: errorText(err, 'Could not mark the job completed.') })
      return
    }
    if (photoPending()) {
      afterFinish.current = then ?? null
      setState({ kind: 'photo_failed' })
      return
    }
    finish(then)
  }

  // The job's invoice: a new one, or the one an earlier attempt saved if its reply was lost.
  const jobInvoice = (forCustomer: string) =>
    createInvoice.mutateAsync({
      customer_id: forCustomer,
      job_id: job.id,
      subtotal: amount,
      notes,
      reuseJobInvoice: true,
    })

  const launchSmsUri = (uri: string) => {
    // iOS Safari (and PWAs especially) blocks sms: navigation via
    // window.location when the user-gesture chain has been broken by
    // setTimeout. A synthetic anchor click is the most reliable trigger.
    const a = document.createElement('a')
    a.href = uri
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  }

  const handleTextInvoice = async () => {
    if (!hasPhone || !customerId) return
    setState({ kind: 'loading', method: 'text' })
    try {
      await savePhoto()

      textInvoiceId.current ??= crypto.randomUUID()
      const result = await createStripeInvoice.mutateAsync({
        invoiceId: textInvoiceId.current,
        jobData: {
          customer_id: customerId,
          job_id: job.id,
          service_type: job.service_type,
          amount,
          notes,
          due_days: 7,
        },
        photoPath: uploadedPhotoPath.current,
      })

      // The job's invoice is already paid (e.g. cash recorded on an earlier attempt): nothing to text.
      if (result.alreadyPaid) {
        await completeJob({ invoiced: true })
        return
      }
      if (!result.hosted_invoice_url) throw new Error('The invoice link did not come back. Please try again.')

      const body = `Hi ${firstName}, your invoice from Aaron's Lawn Care is ready: ${result.hosted_invoice_url}`
      const smsUri = `sms:${normalizeToE164(phone)}?body=${encodeURIComponent(body)}`

      // Stop here — do NOT auto-launch sms: or tear down the modal. iOS
      // Safari/PWA regularly blocks sms: navigation when the initiating
      // gesture was consumed by awaits above. Hand the user an explicit
      // "Open Messages" button that fires the URI from a fresh tap.
      setState({ kind: 'text_ready', smsUri, hostedUrl: result.hosted_invoice_url, copied: false })
    } catch (err) {
      setState({ kind: 'error', message: errorText(err, 'Failed to create invoice') })
    }
  }

  const handleOpenMessages = () => {
    if (state.kind !== 'text_ready') return
    launchSmsUri(state.smsUri)
  }

  const handleCopyLink = async () => {
    if (state.kind !== 'text_ready') return
    try {
      await navigator.clipboard.writeText(state.hostedUrl)
      setState({ ...state, copied: true })
    } catch {
      // Clipboard API unavailable (insecure context, older browser) — fall
      // back to a visible URL the user can long-press to copy manually.
      setState({ ...state, copied: false })
    }
  }

  const handleFinishText = () => completeJob({ invoiced: true })

  const handleCashOrCheck = async (method: 'cash' | 'check') => {
    if (!customerId) return
    setState({ kind: 'loading', method })
    await savePhoto()
    try {
      const invoice = await jobInvoice(customerId)
      // Already paid: an earlier attempt recorded it and its reply was lost.
      if (invoice.payment_status !== 'paid') {
        await recordPayment.mutateAsync({ id: invoice.id, paymentMethod: method })
      }
    } catch (err) {
      setState({ kind: 'error', message: errorText(err, `Failed to record ${method} payment`) })
      return
    }
    await completeJob({ invoiced: true })
  }

  const handleCardNow = async () => {
    if (!customerId) return
    setState({ kind: 'loading', method: 'card' })
    await savePhoto()
    let invoice: InvoiceWithCustomer
    try {
      invoice = await jobInvoice(customerId)
    } catch (err) {
      setState({ kind: 'error', message: errorText(err, 'Failed to create invoice') })
      return
    }
    // Already paid: never open the card form for it.
    await completeJob({ invoiced: true, then: invoice.payment_status === 'paid' ? undefined : () => onCardNow?.(invoice) })
  }

  if (state.kind === 'photo_failed' || (state.kind === 'loading' && state.method === 'photo')) {
    const retrying = state.kind === 'loading'
    return (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
        <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
          <h3 className="text-lg font-semibold text-gray-800 mb-3">Job complete</h3>
          <div role="alert" className="mb-4 bg-yellow-50 border border-yellow-300 text-yellow-800 px-3 py-2 rounded-md text-sm">
            <p className="font-medium">Photo didn't save</p>
            <p className="mt-1">The payment and the job are saved. The photo is still on this phone: tap Retry to save it to the job.</p>
          </div>
          <button
            type="button"
            onClick={handleRetryPhoto}
            disabled={retrying}
            className="w-full bg-brand-green text-white py-4 rounded-md font-semibold text-base hover:bg-brand-accent transition-colors disabled:opacity-50 mb-3"
          >
            {retrying ? 'Saving photo…' : 'Retry'}
          </button>
          <button
            type="button"
            onClick={handleSkipPhoto}
            disabled={retrying}
            className="w-full px-4 py-3 border border-gray-300 text-gray-600 rounded-md text-sm hover:bg-gray-50 transition-colors disabled:opacity-50"
          >
            Continue without the photo
          </button>
        </div>
      </div>
    )
  }

  const finishing = state.kind === 'complete_failed' || (state.kind === 'loading' && state.method === 'complete')
  if (finishing) {
    const failed = state.kind === 'complete_failed' ? state : null
    return (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
        <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
          <h3 className="text-lg font-semibold text-gray-800 mb-3">Finishing the job</h3>
          {failed && (
            <div role="alert" className="mb-4 bg-red-50 border border-red-200 text-red-700 px-3 py-2 rounded-md text-sm">
              <p className="font-medium">
                {failed.invoiced ? 'The invoice is saved, but the job was not marked complete.' : 'The job was not marked complete.'}
              </p>
              <p className="mt-1">{failed.message}</p>
              <p className="mt-1">Tap Mark job complete to try again.</p>
            </div>
          )}
          <button
            type="button"
            onClick={() => completeJob({ invoiced: failed?.invoiced ?? true })}
            disabled={!failed}
            className="w-full bg-brand-green text-white py-4 rounded-md font-semibold text-base hover:bg-brand-accent transition-colors disabled:opacity-50 mb-3"
          >
            {failed ? 'Mark job complete' : 'Marking job complete…'}
          </button>
          {failed && (
            <button
              type="button"
              onClick={onClose}
              className="w-full px-4 py-3 border border-gray-300 text-gray-600 rounded-md text-sm hover:bg-gray-50 transition-colors"
            >
              Close
            </button>
          )}
        </div>
      </div>
    )
  }

  const loadingText = state.kind === 'loading' && state.method === 'text'
  const loadingCash = state.kind === 'loading' && state.method === 'cash'
  const loadingCheck = state.kind === 'loading' && state.method === 'check'
  const loadingCard = state.kind === 'loading' && state.method === 'card'

  if (!customerId) {
    return (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
        <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
          <h3 className="text-lg font-semibold text-gray-800 mb-2">No customer to invoice</h3>
          <p className="text-sm text-gray-600 mb-4">
            This visit is for a prospect, not a customer yet, so there is nothing to bill. You can mark it completed.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => completeJob({ invoiced: false })}
              className="flex-1 bg-brand-green text-white py-3 rounded-md font-medium hover:bg-brand-accent transition-colors"
            >
              Mark completed
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-3 border border-gray-300 text-gray-600 rounded-md text-sm hover:bg-gray-50 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (state.kind === 'text_ready') {
    return (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
        <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-lg font-semibold text-gray-800">
              Invoice ready to text
            </h3>
          </div>

          <p className="text-sm text-gray-600 mb-3">
            Invoice created for <span className="font-medium">{customerName}</span>.
            Tap <span className="font-medium">Open Messages</span> to launch your texting app with the link pre-filled.
          </p>

          <button
            type="button"
            onClick={handleOpenMessages}
            className="w-full bg-brand-green text-white py-4 rounded-md font-semibold text-base hover:bg-brand-accent transition-colors mb-3"
          >
            📱 Open Messages
          </button>

          <div className="flex gap-2 mb-3">
            <button
              type="button"
              onClick={handleCopyLink}
              className="flex-1 border-2 border-gray-200 text-gray-700 py-2 rounded-md text-sm font-medium hover:bg-gray-50 transition-colors"
            >
              {state.copied ? '✓ Copied' : 'Copy Link'}
            </button>
            <a
              href={state.hostedUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 border-2 border-gray-200 text-gray-700 py-2 rounded-md text-sm font-medium hover:bg-gray-50 transition-colors text-center"
            >
              Preview
            </a>
          </div>

          <p className="text-xs text-gray-500 break-all mb-4 select-all">{state.hostedUrl}</p>

          <button
            type="button"
            onClick={handleFinishText}
            className="w-full bg-gray-100 text-gray-700 py-3 rounded-md font-medium hover:bg-gray-200 transition-colors"
          >
            Done — mark job completed
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
      <div className="bg-white rounded-lg shadow-xl p-6 w-full max-w-md">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-gray-800">
            How is {customerName} paying?
          </h3>
          <button
            onClick={() => {
              if (disabled) return
              onClose()
            }}
            disabled={disabled}
            className="text-gray-400 hover:text-gray-600 text-xl disabled:opacity-50"
            aria-label="Close"
          >
            &times;
          </button>
        </div>

        {amount > 0 && (
          <p className="text-sm text-gray-500 mb-3">
            Total: <span className="font-semibold text-gray-800">${amount.toFixed(2)}</span>
          </p>
        )}

        {state.kind === 'success' && (
          <div className="mb-3 flex items-center justify-center py-3">
            <div className="w-10 h-10 rounded-full bg-green-100 flex items-center justify-center text-green-600 text-2xl">
              &#10003;
            </div>
          </div>
        )}

        {state.kind === 'error' && (
          <div role="alert" className="mb-3 bg-red-50 border border-red-200 text-red-700 px-3 py-2 rounded-md text-sm">
            {state.message}
          </div>
        )}

        {/* Text Invoice — PRIMARY */}
        <button
          type="button"
          onClick={handleTextInvoice}
          disabled={disabled || !hasPhone}
          title={!hasPhone ? 'No phone number on file' : undefined}
          className="w-full bg-brand-green text-white py-4 rounded-md font-semibold text-base hover:bg-brand-accent transition-colors disabled:opacity-50 disabled:cursor-not-allowed mb-3"
        >
          {loadingText ? (
            <span className="inline-flex items-center justify-center gap-2">
              <span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              Creating invoice…
            </span>
          ) : (
            <span>📱 Text Invoice</span>
          )}
        </button>
        {!hasPhone && (
          <p className="text-xs text-gray-500 mb-3 -mt-2">No phone number on file</p>
        )}

        {/* Cash / Check — SECONDARY row */}
        <div className="grid grid-cols-2 gap-2 mb-3">
          <button
            type="button"
            onClick={() => handleCashOrCheck('cash')}
            disabled={disabled}
            className="border-2 border-gray-200 text-gray-700 py-3 rounded-md font-medium hover:bg-gray-50 transition-colors disabled:opacity-50"
          >
            {loadingCash ? (
              <span className="inline-block w-4 h-4 border-2 border-gray-500 border-t-transparent rounded-full animate-spin" />
            ) : (
              <span>💵 Cash</span>
            )}
          </button>
          <button
            type="button"
            onClick={() => handleCashOrCheck('check')}
            disabled={disabled}
            className="border-2 border-gray-200 text-gray-700 py-3 rounded-md font-medium hover:bg-gray-50 transition-colors disabled:opacity-50"
          >
            {loadingCheck ? (
              <span className="inline-block w-4 h-4 border-2 border-gray-500 border-t-transparent rounded-full animate-spin" />
            ) : (
              <span>🧾 Check</span>
            )}
          </button>
        </div>

        {/* Card Now — TERTIARY */}
        <button
          type="button"
          onClick={handleCardNow}
          disabled={disabled}
          className="w-full border border-gray-300 text-gray-600 py-2 rounded-md text-sm font-medium hover:bg-gray-50 transition-colors disabled:opacity-50"
        >
          {loadingCard ? (
            <span className="inline-block w-4 h-4 border-2 border-gray-500 border-t-transparent rounded-full animate-spin" />
          ) : (
            <span>💳 Card Now (on-site)</span>
          )}
        </button>
      </div>
    </div>
  )
}
