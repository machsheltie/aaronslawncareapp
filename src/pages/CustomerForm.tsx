import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useCustomer, useCreateCustomer, useUpdateCustomer, findDuplicateCustomers } from '@/hooks/useCustomers'
import { useCustomerServices, useAddCustomerService, useDeleteCustomerService } from '@/hooks/useCustomerServices'
import { SERVICE_TYPES } from '@/hooks/useJobs'
import FormError from '@/components/common/FormError'
import type { Database } from '@/types/supabase'

const customerSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  phone: z.string().min(1, 'Phone is required'),
  email: z.string().email('Invalid email').or(z.literal('')).optional(),
  property_address: z.string().min(1, 'Address is required'),
  property_city: z.string().min(1, 'City is required'),
  property_state: z.string().min(1, 'State is required'),
  property_zip: z.string().min(1, 'Zip is required'),
  property_size: z.string().min(1, 'Property size is required'),
  notes: z.string().optional(),
})

type Customer = Database['public']['Tables']['customers']['Row']
type CustomerFormData = z.infer<typeof customerSchema>

type PendingService = {
  service_type: string
  frequency: string
  service_day: string
  /** true once this service is on the server, so a retry skips it */
  saved?: boolean
}

const errorText = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Unknown error')

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const FREQUENCIES = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'biweekly', label: 'Biweekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'one_time', label: 'One-time' },
]

export default function CustomerForm() {
  const { id } = useParams()
  const navigate = useNavigate()
  const isEditing = !!id

  const { data: customer, isLoading: loadingCustomer } = useCustomer(id)
  const { data: existingServices } = useCustomerServices(id)
  const createCustomer = useCreateCustomer()
  const updateCustomer = useUpdateCustomer()
  const addService = useAddCustomerService()
  const deleteService = useDeleteCustomerService()

  // Services to add (for new customers, or new services on existing)
  const [pendingServices, setPendingServices] = useState<PendingService[]>([])
  const [newService, setNewService] = useState<PendingService>({
    service_type: 'mowing',
    frequency: 'weekly',
    service_day: '',
  })

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<CustomerFormData>({
    resolver: zodResolver(customerSchema),
    defaultValues: {
      property_city: 'Louisville',
      property_state: 'KY',
    },
  })

  // Populate form when editing
  useEffect(() => {
    if (customer) {
      reset({
        name: customer.name,
        phone: customer.phone,
        email: customer.email ?? '',
        property_address: customer.property_address,
        property_city: customer.property_city ?? 'Louisville',
        property_state: customer.property_state ?? 'KY',
        property_zip: customer.property_zip ?? '',
        property_size: (customer.property_size as CustomerFormData['property_size']) ?? undefined,
        notes: customer.notes ?? '',
      })
    }
  }, [customer, reset])

  const addPendingService = () => {
    if (!newService.service_type) return
    setPendingServices((prev) => [...prev, { ...newService }])
    setNewService({ service_type: 'mowing', frequency: 'weekly', service_day: '' })
  }

  const removePendingService = (index: number) => {
    setPendingServices((prev) => prev.filter((_, i) => i !== index))
  }

  const handleDeleteExisting = (serviceId: string) => {
    if (id) {
      deleteService.mutate({ id: serviceId, customerId: id })
    }
  }

  // Once the customer row exists (created here, or opened for editing) every later save targets that id,
  // so saving again after a partial failure never creates a second customer.
  const [savedId, setSavedId] = useState<string | null>(null)
  const lastSavedPayload = useRef<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [needsRetry, setNeedsRetry] = useState(false)
  const [duplicates, setDuplicates] = useState<Customer[]>([])

  const save = async (data: CustomerFormData, skipDuplicateCheck: boolean) => {
    setSaveError(null)
    setDuplicates([])
    const payload = {
      ...data,
      email: data.email || null,
      notes: data.notes || null,
    }
    const payloadKey = JSON.stringify(payload)
    let customerId = isEditing ? (id as string) : savedId

    if (!customerId) {
      if (!skipDuplicateCheck) {
        const found = await findDuplicateCustomers(payload)
        if (found.length > 0) {
          setDuplicates(found)
          return
        }
      }
      try {
        const created = await createCustomer.mutateAsync(payload)
        customerId = created.id
      } catch (e) {
        setSaveError(`Couldn't save the customer: ${errorText(e)}. Nothing was saved, so it is safe to try again.`)
        return
      }
      setSavedId(customerId)
      lastSavedPayload.current = payloadKey
    } else if (lastSavedPayload.current !== payloadKey) {
      try {
        await updateCustomer.mutateAsync({ id: customerId, ...payload })
      } catch (e) {
        setSaveError(
          isEditing
            ? `Couldn't save your changes: ${errorText(e)}`
            : `The customer was saved, but your latest edits were not: ${errorText(e)}`,
        )
        setNeedsRetry(!isEditing)
        return
      }
      lastSavedPayload.current = payloadKey
    }

    // Add only the services that are not on the server yet.
    const next = [...pendingServices]
    let failed = 0
    let firstError = ''
    for (let i = 0; i < next.length; i++) {
      if (next[i].saved) continue
      try {
        await addService.mutateAsync({
          customer_id: customerId,
          service_type: next[i].service_type,
          frequency: next[i].frequency,
          service_day: next[i].service_day || null,
        })
        next[i] = { ...next[i], saved: true }
      } catch (e) {
        failed++
        firstError ||= errorText(e)
      }
    }
    setPendingServices(next)
    if (failed > 0) {
      setNeedsRetry(true)
      setSaveError(
        `${isEditing ? 'Changes saved' : 'Customer saved'}, but ${failed} service${failed === 1 ? ' was' : 's were'} not saved (${firstError}). ` +
          `Press Save Again to retry ${failed === 1 ? 'it' : 'them'}.`,
      )
      return
    }
    navigate(isEditing ? `/customers/${customerId}` : '/customers')
  }

  const onSubmit = (data: CustomerFormData) => save(data, false)
  const createAnyway = handleSubmit((data) => save(data, true))

  if (isEditing && loadingCustomer) {
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
      </div>
    )
  }

  return (
    <div className="max-w-lg mx-auto">
      <h2 className="text-2xl font-bold text-gray-800 mb-6">
        {isEditing ? 'Edit Customer' : 'New Customer'}
      </h2>

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        {/* Name */}
        <Field label="Name" error={errors.name?.message}>
          <input {...register('name')} className={inputClass} placeholder="John Doe" />
        </Field>

        {/* Phone */}
        <Field label="Phone" error={errors.phone?.message}>
          <input {...register('phone')} type="tel" className={inputClass} placeholder="502-555-0100" />
        </Field>

        {/* Email */}
        <Field label="Email" error={errors.email?.message} optional>
          <input {...register('email')} type="email" className={inputClass} placeholder="john@example.com" />
        </Field>

        {/* Address */}
        <Field label="Property Address" error={errors.property_address?.message}>
          <input {...register('property_address')} className={inputClass} placeholder="123 Main St" />
        </Field>

        {/* City / State / Zip row */}
        <div className="grid grid-cols-6 gap-3">
          <div className="col-span-3">
            <Field label="City" error={errors.property_city?.message}>
              <input {...register('property_city')} className={inputClass} />
            </Field>
          </div>
          <div className="col-span-1">
            <Field label="State" error={errors.property_state?.message}>
              <input {...register('property_state')} className={inputClass} />
            </Field>
          </div>
          <div className="col-span-2">
            <Field label="Zip" error={errors.property_zip?.message}>
              <input {...register('property_zip')} className={inputClass} placeholder="40202" />
            </Field>
          </div>
        </div>

        {/* Property Size */}
        <Field label="Property Size" error={errors.property_size?.message}>
          <select {...register('property_size')} className={inputClass}>
            <option value="">Select size...</option>
            <option value="small">Small</option>
            <option value="medium">Medium</option>
            <option value="large">Large</option>
            <option value="not_sure">Not Sure</option>
          </select>
        </Field>

        {/* === Services Section === */}
        <div className="border-t border-gray-200 pt-4 mt-4">
          <h3 className="text-sm font-semibold text-gray-800 mb-3">Services</h3>

          {/* Existing services (edit mode only) */}
          {isEditing && existingServices && existingServices.length > 0 && (
            <div className="space-y-2 mb-3">
              {existingServices.map((svc) => {
                const typeLabel = SERVICE_TYPES.find(s => s.value === svc.service_type)?.label ?? svc.service_type
                const freqLabel = FREQUENCIES.find(f => f.value === svc.frequency)?.label ?? svc.frequency
                return (
                  <div
                    key={svc.id}
                    className="flex items-center justify-between rounded-lg border border-green-200 p-2 px-3"
                    style={{ backgroundColor: '#c0efbf' }}
                  >
                    <div className="text-sm">
                      <span className="font-medium text-gray-800">{typeLabel}</span>
                      <span className="text-gray-500 mx-1">·</span>
                      <span className="text-gray-600">{freqLabel}</span>
                      {svc.service_day && (
                        <>
                          <span className="text-gray-500 mx-1">·</span>
                          <span className="text-gray-600">{svc.service_day}</span>
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteExisting(svc.id)}
                      className="text-red-400 hover:text-red-600 text-lg leading-none ml-2"
                    >
                      &times;
                    </button>
                  </div>
                )
              })}
            </div>
          )}

          {/* Pending services (not yet saved) */}
          {pendingServices.length > 0 && (
            <div className="space-y-2 mb-3">
              {pendingServices.map((svc, i) => {
                const typeLabel = SERVICE_TYPES.find(s => s.value === svc.service_type)?.label ?? svc.service_type
                const freqLabel = FREQUENCIES.find(f => f.value === svc.frequency)?.label ?? svc.frequency
                return (
                  <div
                    key={i}
                    className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50 p-2 px-3"
                  >
                    <div className="text-sm">
                      <span className="font-medium text-gray-800">{typeLabel}</span>
                      <span className="text-gray-500 mx-1">·</span>
                      <span className="text-gray-600">{freqLabel}</span>
                      {svc.service_day && (
                        <>
                          <span className="text-gray-500 mx-1">·</span>
                          <span className="text-gray-600">{svc.service_day}</span>
                        </>
                      )}
                      {svc.saved ? (
                        <span className="text-xs text-green-700 ml-2">(saved)</span>
                      ) : (
                        <span className="text-xs text-blue-500 ml-2">(new)</span>
                      )}
                    </div>
                    {!svc.saved && (
                      <button
                        type="button"
                        onClick={() => removePendingService(i)}
                        aria-label={`Remove ${typeLabel}`}
                        className="text-red-400 hover:text-red-600 text-lg leading-none ml-2"
                      >
                        &times;
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {/* Add service row */}
          <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 space-y-2">
            <div className="grid grid-cols-3 gap-2">
              <select
                value={newService.service_type}
                onChange={(e) => setNewService(prev => ({ ...prev, service_type: e.target.value }))}
                className={inputClass + ' text-sm'}
              >
                {SERVICE_TYPES.map(s => (
                  <option key={s.value} value={s.value}>{s.label}</option>
                ))}
              </select>
              <select
                value={newService.frequency}
                onChange={(e) => setNewService(prev => ({ ...prev, frequency: e.target.value }))}
                className={inputClass + ' text-sm'}
              >
                {FREQUENCIES.map(f => (
                  <option key={f.value} value={f.value}>{f.label}</option>
                ))}
              </select>
              <select
                value={newService.service_day}
                onChange={(e) => setNewService(prev => ({ ...prev, service_day: e.target.value }))}
                className={inputClass + ' text-sm'}
              >
                <option value="">Any day</option>
                {DAYS.map(d => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
            <button
              type="button"
              onClick={addPendingService}
              className="w-full text-sm bg-brand-green text-white py-1.5 rounded-md font-medium hover:bg-brand-accent transition-colors"
            >
              + Add Service
            </button>
          </div>
        </div>

        {/* Notes */}
        <Field label="Notes" optional>
          <textarea {...register('notes')} rows={3} className={inputClass} placeholder="Any special instructions..." />
        </Field>

        {duplicates.length > 0 && (
          <div role="alert" className="rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <p className="font-medium">
              {duplicates.length === 1
                ? 'This looks like a customer you already have:'
                : 'These look like customers you already have:'}
            </p>
            <ul className="mt-2 space-y-2">
              {duplicates.map((d) => (
                <li key={d.id} className="flex items-center justify-between gap-3">
                  <span>
                    <strong>{d.name}</strong>, {d.property_address}, {d.phone}
                  </span>
                  <Link to={`/customers/${d.id}`} className="shrink-0 font-medium text-brand-green underline">
                    Open existing
                  </Link>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => createAnyway()}
              className="mt-3 rounded-md border border-amber-400 bg-white px-3 py-1.5 font-medium text-amber-900 hover:bg-amber-100"
            >
              Create anyway
            </button>
          </div>
        )}

        <FormError message={saveError} />
        <FormError message={deleteService.error ? `Couldn't remove that service: ${errorText(deleteService.error)}` : null} />

        {/* Actions */}
        <div className="flex gap-3 pt-4">
          <button
            type="submit"
            disabled={isSubmitting}
            className="flex-1 bg-brand-green text-white py-2 px-4 rounded-md font-medium hover:bg-brand-accent transition-colors disabled:opacity-50"
          >
            {isSubmitting ? 'Saving...' : needsRetry ? 'Save Again' : isEditing ? 'Update Customer' : 'Add Customer'}
          </button>
          <button
            type="button"
            onClick={() => navigate('/customers')}
            className="px-4 py-2 border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50 transition-colors"
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  )
}

const inputClass = 'w-full px-3 py-2 bg-white border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-green focus:border-transparent'

function Field({
  label,
  error,
  optional,
  children,
}: {
  label: string
  error?: string
  optional?: boolean
  children: React.ReactNode
}) {
  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">
        {label}
        {optional && <span className="text-gray-400 font-normal ml-1">(optional)</span>}
      </label>
      {children}
      {error && <p className="text-red-500 text-xs mt-1">{error}</p>}
    </div>
  )
}
