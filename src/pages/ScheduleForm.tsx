import { useId, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import {
  useCreateRecurringSchedule,
  useUpdateRecurringSchedule,
  useRecurringSchedule,
  FREQUENCY_OPTIONS,
  ScheduleSavedError,
  type RecurringWithCustomer,
  type ScheduleChanges,
} from '@/hooks/useRecurringSchedules'
import { useCustomers } from '@/hooks/useCustomers'
import { SERVICE_TYPES } from '@/hooks/useJobs'
import FormError from '@/components/common/FormError'

const baseSchema = z.object({
  service_type: z.string().min(1, 'Select a service'),
  frequency: z.string().min(1, 'Select a frequency'),
  start_date: z.string().min(1, 'Start date is required'),
  preferred_time: z.string().optional(),
  end_date: z.string().optional(),
  estimated_price: z.string().optional(),
  notes: z.string().optional(),
  customer_instructions: z.string().optional(),
})
const createSchema = baseSchema.extend({ customer_id: z.string().min(1, 'Select a customer') })
const editSchema = baseSchema.extend({ customer_id: z.string().optional() })

type ScheduleFormData = z.infer<typeof editSchema>

/** /schedules/new makes a schedule; /schedules/:id/edit changes one and its upcoming visits. */
export default function ScheduleForm() {
  const { id } = useParams()
  const { data: schedule, isLoading, error } = useRecurringSchedule(id)

  if (id && isLoading) {
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
      </div>
    )
  }
  if (id && !schedule) {
    return <FormError message={`Couldn't load this schedule: ${error?.message ?? 'it was not found.'}`} />
  }
  return <ScheduleFields schedule={schedule} />
}

function ScheduleFields({ schedule }: { schedule?: RecurringWithCustomer }) {
  const navigate = useNavigate()
  const isEditing = !!schedule
  const { data: customers } = useCustomers()
  const createSchedule = useCreateRecurringSchedule()
  const updateSchedule = useUpdateRecurringSchedule()
  const [saveError, setSaveError] = useState<string | null>(null)
  const ids = useId()

  const isOneTime = schedule?.frequency === 'one_time'
  const isPaused = !!schedule?.paused_at
  // A one-time visit's date is changed on the job itself; a paused schedule's pattern can only
  // change once it is running again (resuming brings back the visits the pause cancelled).
  const lockFrequency = isEditing && (isOneTime || isPaused)
  const lockDates = isEditing && isPaused
  const startLocked = isEditing && (isOneTime || isPaused)

  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<ScheduleFormData>({
    resolver: zodResolver(isEditing ? editSchema : createSchema),
    defaultValues: schedule
      ? {
          service_type: schedule.service_type,
          frequency: schedule.frequency,
          start_date: schedule.start_date,
          end_date: schedule.end_date ?? '',
          preferred_time: schedule.preferred_time?.slice(0, 5) ?? '',
          estimated_price: schedule.estimated_price == null ? '' : Number(schedule.estimated_price).toFixed(2),
          notes: schedule.notes ?? '',
          customer_instructions: schedule.customer_instructions ?? '',
        }
      : undefined,
  })

  const frequency = watch('frequency')
  const startDate = watch('start_date')
  const patternChanged = isEditing && !lockFrequency && (frequency !== schedule.frequency || startDate !== schedule.start_date)

  const onSubmit = async (data: ScheduleFormData) => {
    setSaveError(null)
    const price = data.estimated_price ? parseFloat(data.estimated_price) : null
    try {
      if (schedule) {
        const changes: ScheduleChanges = {
          service_type: data.service_type,
          preferred_time: data.preferred_time || null,
          estimated_price: price,
          notes: data.notes || null,
          customer_instructions: data.customer_instructions || null,
          // Locked fields are left out, so they are not mistaken for a change.
          ...(lockFrequency ? {} : { frequency: data.frequency }),
          ...(startLocked ? {} : { start_date: data.start_date }),
          ...(lockDates || isOneTime ? {} : { end_date: data.end_date || null }),
        }
        await updateSchedule.mutateAsync({ id: schedule.id, changes })
      } else {
        await createSchedule.mutateAsync({
          customer_id: data.customer_id as string,
          service_type: data.service_type,
          frequency: data.frequency,
          start_date: data.start_date,
          preferred_time: data.preferred_time || null,
          end_date: data.end_date || null,
          estimated_price: price,
          notes: data.notes || null,
          customer_instructions: data.customer_instructions || null,
        })
      }
      navigate('/schedules')
    } catch (e) {
      if (e instanceof ScheduleSavedError) {
        setSaveError(`The changes were saved, but some upcoming visits could not be refreshed yet (${e.message}). Save again to finish, or they are fixed the next time My Day opens.`)
        return
      }
      setSaveError(`Couldn't ${isEditing ? 'save the changes' : 'create the schedule'}: ${e instanceof Error ? e.message : 'unknown error'}`)
    }
  }

  return (
    <div className="max-w-lg mx-auto">
      <h2 className="text-2xl font-bold text-gray-800 mb-2">{isEditing ? 'Edit Recurring Schedule' : 'New Recurring Schedule'}</h2>
      <p className="text-sm text-gray-500 mb-6">
        {isEditing
          ? "Saving also updates this schedule's upcoming scheduled visits. Visits that are done, under way, cancelled or invoiced are not changed."
          : 'Jobs will be automatically created on the calendar based on the frequency you set.'}
      </p>

      {isPaused && (
        <p className="mb-4 rounded border border-orange-200 bg-orange-50 px-4 py-3 text-sm text-orange-800">
          This schedule is paused. Resume it to change how often it repeats or its dates. Other changes are saved now and apply to its visits when it resumes.
        </p>
      )}
      {isEditing && isOneTime && (
        <p className="mb-4 rounded border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-600">
          A one-time visit&apos;s date is changed on the job itself.
        </p>
      )}

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        {/* Customer */}
        {schedule ? (
          <div>
            <p className="block text-sm font-medium text-gray-700 mb-1">Customer</p>
            <p className="text-gray-800">{schedule.customers?.name}</p>
            <p className="text-xs text-gray-400">{schedule.customers?.property_address}</p>
          </div>
        ) : (
          <Field id={`${ids}-customer`} label="Customer" error={errors.customer_id?.message}>
            <select id={`${ids}-customer`} {...register('customer_id')} className={inputClass}>
              <option value="">Select customer...</option>
              {customers?.map((c) => (
                <option key={c.id} value={c.id}>{c.name} — {c.property_address}</option>
              ))}
            </select>
          </Field>
        )}

        {/* Service */}
        <Field id={`${ids}-service`} label="Service" error={errors.service_type?.message}>
          <select id={`${ids}-service`} {...register('service_type')} className={inputClass}>
            <option value="">Select service...</option>
            {SERVICE_TYPES.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </select>
        </Field>

        {/* Frequency */}
        <Field id={`${ids}-frequency`} label="Frequency" error={errors.frequency?.message}>
          <select id={`${ids}-frequency`} {...register('frequency')} disabled={lockFrequency} className={inputClass}>
            <option value="">How often?</option>
            {FREQUENCY_OPTIONS.filter((f) => !isEditing || isOneTime || f.value !== 'one_time').map((f) => (
              <option key={f.value} value={f.value}>{f.label}</option>
            ))}
          </select>
        </Field>

        {/* Start Date */}
        <Field id={`${ids}-start`} label="Start Date" error={errors.start_date?.message}>
          <input id={`${ids}-start`} {...register('start_date')} type="date" disabled={startLocked} className={inputClass} />
          {isEditing && !startLocked && (
            <p className="text-xs text-gray-400 mt-1">Visits are counted from this date, every week or two or month.</p>
          )}
        </Field>

        {/* End Date - only for recurring */}
        {frequency && frequency !== 'one_time' && (
          <Field id={`${ids}-end`} label="End Date" optional>
            <input id={`${ids}-end`} {...register('end_date')} type="date" disabled={lockDates} className={inputClass} />
            <p className="text-xs text-gray-400 mt-1">Leave blank for ongoing service</p>
          </Field>
        )}

        {patternChanged && (
          <p className="rounded border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800">
            Upcoming visits that do not fit the new pattern will be cancelled, and the new pattern&apos;s visits added from the start date.
          </p>
        )}

        {/* Preferred Time */}
        <Field id={`${ids}-time`} label="Preferred Time" optional>
          <input id={`${ids}-time`} {...register('preferred_time')} type="time" className={inputClass} />
        </Field>

        {/* Price */}
        <Field id={`${ids}-price`} label="Price per Visit" optional>
          <div className="relative">
            <span className="absolute left-3 top-2 text-gray-400">$</span>
            <input
              id={`${ids}-price`}
              {...register('estimated_price')}
              type="number"
              step="0.01"
              min="0"
              className={`${inputClass} pl-7`}
              placeholder="0.00"
            />
          </div>
        </Field>

        {/* Notes */}
        <Field id={`${ids}-notes`} label="Notes" optional>
          <textarea id={`${ids}-notes`} {...register('notes')} rows={2} className={inputClass} placeholder="Internal notes..." />
        </Field>

        {/* Customer Instructions */}
        <Field id={`${ids}-instructions`} label="Customer Instructions" optional>
          <textarea id={`${ids}-instructions`} {...register('customer_instructions')} rows={2} className={inputClass} placeholder="Gate code, dog in yard, etc." />
        </Field>

        <FormError message={saveError} />

        {/* Actions */}
        <div className="flex gap-3 pt-4">
          <button
            type="submit"
            disabled={isSubmitting}
            className="flex-1 bg-brand-green text-white py-2 px-4 rounded-md font-medium hover:bg-brand-accent transition-colors disabled:opacity-50"
          >
            {isEditing ? (isSubmitting ? 'Saving...' : 'Save Changes') : isSubmitting ? 'Creating...' : 'Create Schedule'}
          </button>
          <button
            type="button"
            onClick={() => navigate('/schedules')}
            className="px-4 py-2 border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50 transition-colors"
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  )
}

const inputClass = 'w-full px-3 py-2 bg-white border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-green focus:border-transparent disabled:bg-gray-100 disabled:text-gray-500'

function Field({
  id,
  label,
  error,
  optional,
  children,
}: {
  id: string
  label: string
  error?: string
  optional?: boolean
  children: React.ReactNode
}) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-gray-700 mb-1">
        {label}
        {optional && <span className="text-gray-400 font-normal ml-1">(optional)</span>}
      </label>
      {children}
      {error && <p className="text-red-500 text-xs mt-1">{error}</p>}
    </div>
  )
}
