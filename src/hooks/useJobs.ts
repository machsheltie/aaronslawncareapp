import { useEffect } from 'react'
import { useQuery, useMutation, useQueryClient, queryOptions, type QueryClient } from '@tanstack/react-query'
import { api, apiFetch, toApiError } from '@/lib/api'
import type { MutationNetworkOptions } from '@/lib/queryClient'
import { moveJobsToDate } from '@/lib/rainDay'
import { addDays, todayInLouisville } from '@/lib/dates'
import type { Database } from '@/types/supabase'

type Job = Database['public']['Tables']['jobs']['Row']
type JobInsert = Database['public']['Tables']['jobs']['Insert']
type JobUpdate = Database['public']['Tables']['jobs']['Update']

// Job with customer name joined
export type JobWithCustomer = Job & {
  customers: {
    name: string
    property_address: string
    property_city: string | null
    property_state: string | null
    property_zip: string | null
    phone?: string
    email?: string | null
  } | null
}

/** Build full address string from customer fields */
export function getFullAddress(customer: JobWithCustomer['customers']): string {
  if (!customer) return ''
  const parts = [customer.property_address]
  if (customer.property_city) parts.push(customer.property_city)
  if (customer.property_state) parts.push(customer.property_state)
  if (customer.property_zip) parts.push(customer.property_zip)
  return parts.join(', ')
}

export type JobFilters = { date?: string; status?: string; customerId?: string }

/** The list query. Shared with the offline prefetch so both build the same key and fetch. */
export function jobsQueryOptions(filters?: JobFilters) {
  return queryOptions({
    queryKey: ['jobs', filters] as const,
    queryFn: async () => {
      let query = api
        .from('jobs')
        .select('*, customers(name, property_address, property_city, property_state, property_zip, phone, email)')
        .is('deleted_at', null)
        .order('scheduled_date', { ascending: true })
        .order('scheduled_time_start', { ascending: true })

      if (filters?.date) {
        query = query.eq('scheduled_date', filters.date)
      }
      if (filters?.status) {
        query = query.eq('status', filters.status)
      }
      if (filters?.customerId) {
        query = query.eq('customer_id', filters.customerId)
      }

      const { data, error } = await query
      if (error) throw error
      return data as JobWithCustomer[]
    },
  })
}

export function useJobs(filters?: JobFilters) {
  return useQuery(jobsQueryOptions(filters))
}

/** The single-job query (key ['jobs', id]). Shared with the offline prefetch. */
export function jobQueryOptions(id: string | undefined) {
  return queryOptions({
    queryKey: ['jobs', id] as const,
    queryFn: async () => {
      if (!id) return null
      const { data, error } = await api
        .from('jobs')
        .select('*, customers(name, property_address, phone)')
        .eq('id', id)
        .single()
      if (error) throw error
      return data as JobWithCustomer
    },
    enabled: !!id,
  })
}

export function useJob(id: string | undefined) {
  return useQuery(jobQueryOptions(id))
}

/**
 * Put each listed job in the cache under ['jobs', id], unless a fetch already put one there, so a
 * job opens with no signal. The list rows carry a superset of the detail query's columns.
 */
export function seedJobDetails(client: QueryClient, jobs: JobWithCustomer[]) {
  for (const job of jobs) {
    if (client.getQueryData(['jobs', job.id]) === undefined) client.setQueryData(['jobs', job.id], job)
  }
}

/**
 * After an online My Day load (alc-2rv): fetch tomorrow's list and make every listed job (today and
 * tomorrow) openable with no signal. Never throws: with no signal tomorrow's list just stays out of
 * the cache, and today's jobs are still seeded.
 */
export async function prefetchOfflineWindow(client: QueryClient, todayJobs: JobWithCustomer[]): Promise<void> {
  const tomorrow = addDays(todayInLouisville(), 1)
  const options = jobsQueryOptions({ date: tomorrow })
  await client.prefetchQuery(options)
  seedJobDetails(client, [...todayJobs, ...(client.getQueryData(options.queryKey) ?? [])])
}

/** Run the prefetch once today's list is fresh from the server (not restored from the phone). */
export function usePrefetchOfflineWindow(todayJobs: JobWithCustomer[] | undefined, fresh: boolean) {
  const client = useQueryClient()
  useEffect(() => {
    if (fresh && todayJobs) void prefetchOfflineWindow(client, todayJobs)
  }, [client, fresh, todayJobs])
}

export function useCreateJob() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (job: JobInsert) => {
      const { data, error } = await api
        .from('jobs')
        .insert(job)
        .select('*, customers(name, property_address, property_city, property_state, property_zip, phone, email)')
        .single()
      if (error) throw error
      return data as JobWithCustomer
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

export function useUpdateJob(options?: MutationNetworkOptions) {
  const queryClient = useQueryClient()

  return useMutation({
    ...options,
    mutationFn: async ({ id, ...updates }: JobUpdate & { id: string }) => {
      const { data, error } = await api
        .from('jobs')
        .update(updates)
        .eq('id', id)
        .select('*, customers(name, property_address, property_city, property_state, property_zip, phone, email)')
        .single()
      if (error) throw error
      return data as JobWithCustomer
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      queryClient.setQueryData(['jobs', data.id], data)
    },
  })
}

/** What "Won — Add to Schedule" collects: the new customer and their first service job. */
export type ConvertQuoteVisitInput = {
  quoteVisitId: string
  customer: {
    name: string
    phone: string
    property_address: string
    property_city: string
    property_state: string
    property_zip: string
    email: string | null
    property_size: string
  }
  job: { service_type: string; scheduled_date: string; estimated_price: number | null; notes: string | null }
}

/**
 * Turns a quote visit into a customer and a service job, and closes the visit, in one server request
 * (one transaction, alc-34e). The server answers a repeat for the same visit with the first result,
 * so retrying after a failure never makes a second customer.
 */
export function useConvertQuoteVisit(options?: MutationNetworkOptions) {
  const queryClient = useQueryClient()

  return useMutation({
    ...options,
    mutationFn: async ({ quoteVisitId, customer, job }: ConvertQuoteVisitInput) => {
      const res = await apiFetch(`/api/quote-visits/${encodeURIComponent(quoteVisitId)}/convert`, {
        method: 'POST',
        body: JSON.stringify({ customer, job }),
      })
      if (!res.ok) throw await toApiError(res)
      const json = await res.json()
      return json.data as { customer: { id: string }; job: Job | null }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      queryClient.invalidateQueries({ queryKey: ['customers'] })
    },
  })
}

export function useDeleteJob(options?: MutationNetworkOptions) {
  const queryClient = useQueryClient()

  return useMutation({
    ...options,
    mutationFn: async (id: string) => {
      const { error } = await api
        .from('jobs')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', id)
      if (error) throw error
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

export function useRescheduleJob(options?: MutationNetworkOptions) {
  const queryClient = useQueryClient()

  return useMutation({
    ...options,
    mutationFn: async ({ jobId, newDate }: { jobId: string; newDate: string }) => {
      // First get the current job to save original_date
      const { data: job, error: fetchError } = await api
        .from('jobs')
        .select('scheduled_date, original_date')
        .eq('id', jobId)
        .single()
      if (fetchError) throw fetchError

      const { error } = await api
        .from('jobs')
        .update({
          scheduled_date: newDate,
          original_date: job.original_date ?? job.scheduled_date,
          is_rescheduled: true,
        })
        .eq('id', jobId)
      if (error) throw error
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

export function useRainDay() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ fromDate, toDate, jobIds }: { fromDate: string; toDate: string; jobIds?: string[] }) =>
      moveJobsToDate(api, fromDate, toDate, jobIds),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
}

export const SERVICE_TYPES = [
  { value: 'mowing', label: 'Mowing' },
  { value: 'edging', label: 'Edging' },
  { value: 'leaf_removal', label: 'Leaf Removal' },
  { value: 'aeration', label: 'Aeration' },
  { value: 'landscaping', label: 'Landscaping' },
  { value: 'garden_bed_design', label: 'Garden Bed Design' },
  { value: 'hedge_trimming', label: 'Hedge Trimming' },
  { value: 'tree_removal', label: 'Tree Removal' },
  { value: 'tilling', label: 'Tilling' },
  { value: 'snow_removal', label: 'Snow Removal' },
  { value: 'spraying', label: 'Spraying' },
  { value: 'weed_removal', label: 'Weed Removal' },
  { value: 'mulching', label: 'Mulching' },
  { value: 'seeding_grass', label: 'Seeding Grass' },
  { value: 'french_drain', label: 'French Drain Installation' },
] as const

/** Equipment needed per service type — Aaron's checklist */
export const SERVICE_EQUIPMENT: Record<string, string[]> = {
  mowing: ['Push mower', 'Riding mower', 'Gas can', 'Ear protection', 'Trimmer line'],
  edging: ['Edger', 'Gas can', 'Safety glasses', 'Ear protection'],
  leaf_removal: ['Leaf blower', 'Rakes', 'Tarps', 'Trash bags', 'Ear protection'],
  aeration: ['Aerator', 'Flags/markers'],
  landscaping: ['Shovels', 'Wheelbarrow', 'Gloves', 'Landscape fabric', 'Stakes'],
  garden_bed_design: ['Shovels', 'Rake', 'Wheelbarrow', 'Edging material', 'Mulch', 'Gloves'],
  hedge_trimming: ['Hedge trimmer', 'Ladder', 'Tarps', 'Safety glasses', 'Ear protection'],
  tree_removal: ['Chainsaw', 'Pole saw', 'Ropes', 'Ladder', 'Safety glasses', 'Ear protection', 'Chaps', 'Hard hat'],
  tilling: ['Tiller', 'Rake', 'Gas can', 'Gloves'],
  snow_removal: ['Snow blower', 'Snow shovel', 'Ice melt/salt', 'Gloves'],
  spraying: ['Backpack sprayer', 'Herbicide/pesticide', 'Gloves', 'Safety glasses', 'Respirator mask'],
  weed_removal: ['Gloves', 'Weed puller', 'Knee pad', 'Trash bags', 'Herbicide'],
  mulching: ['Wheelbarrow', 'Shovels', 'Rake', 'Gloves', 'Mulch'],
  seeding_grass: ['Seed spreader', 'Grass seed', 'Rake', 'Topsoil', 'Straw/cover'],
  french_drain: ['Shovels', 'Trencher', 'Gravel', 'Perforated pipe', 'Landscape fabric', 'Level', 'Wheelbarrow', 'Gloves', 'Safety glasses'],
}

/** Parse comma-separated service_type string into array */
export function parseServiceTypes(serviceType: string): string[] {
  return serviceType.split(',').map(s => s.trim()).filter(Boolean)
}

/** Get label(s) for a potentially multi-value service_type */
export function getServiceLabels(serviceType: string): string {
  const types = parseServiceTypes(serviceType)
  return types.map(t => SERVICE_TYPES.find(s => s.value === t)?.label ?? t).join(', ')
}

/**
 * What "Cancel job" (JobDetail) sets: cancelled by hand. The reason keeps it cancelled when a
 * paused schedule is resumed, which puts back only the visits the pause cancelled (alc-a66).
 */
export const CANCELLED_BY_HAND = { status: 'cancelled', cancel_reason: 'manual' } as const

export const STATUS_OPTIONS = [
  { value: 'scheduled', label: 'Scheduled', color: 'bg-blue-100 text-blue-700' },
  { value: 'in_progress', label: 'In Progress', color: 'bg-yellow-100 text-yellow-700' },
  { value: 'completed', label: 'Completed', color: 'bg-green-100 text-green-700' },
  { value: 'cancelled', label: 'Cancelled', color: 'bg-gray-100 text-gray-500' },
] as const
