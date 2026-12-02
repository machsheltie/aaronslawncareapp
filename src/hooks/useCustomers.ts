import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api, type OrFilter } from '@/lib/api'
import { archiveValues, unarchiveValues } from '@/lib/customerArchive'
import { duplicateCandidateFilters, isLikelyDuplicate, type DuplicateProbe } from '@/lib/customerDuplicates'
import type { Database } from '@/types/supabase'

/** ilike filters over name, phone and address; `\`, `%` and `_` are escaped so they match literally. */
export function customerSearchFilters(search: string): OrFilter[] {
  const value = `%${search.replace(/[\\%_]/g, '\\$&')}%`
  return ['name', 'phone', 'property_address'].map((col) => ({ col, op: 'ilike' as const, value }))
}

type Customer = Database['public']['Tables']['customers']['Row']
type CustomerInsert = Database['public']['Tables']['customers']['Insert']
type CustomerUpdate = Database['public']['Tables']['customers']['Update']

/** Active customers, or (archived = true) only archived ones. Archived customers are hidden by default. */
export async function fetchCustomers(search?: string, archived = false): Promise<Customer[]> {
  let query = api.from('customers').select('*')
  query = archived ? query.not('archived_at', 'is', null) : query.is('archived_at', null)
  query = query.order('name')

  if (search) {
    query = query.or(customerSearchFilters(search))
  }

  const { data, error } = await query
  if (error) throw error
  return data as Customer[]
}

/**
 * Active (not archived) customers that look like the one being entered: same phone digits, or same name
 * and address. A failed lookup returns [] because a warning must never stop someone adding a customer.
 */
export async function findDuplicateCustomers(probe: DuplicateProbe): Promise<Customer[]> {
  const filters = duplicateCandidateFilters(probe)
  if (filters.length === 0) return []
  const { data, error } = await api.from('customers').select('*').is('archived_at', null).or(filters)
  if (error || !Array.isArray(data)) return []
  return (data as Customer[]).filter((c) => isLikelyDuplicate(probe, c))
}

export function useCustomers(search?: string, opts?: { archived?: boolean }) {
  const archived = opts?.archived ?? false
  return useQuery({
    queryKey: ['customers', 'list', { search, archived }],
    queryFn: () => fetchCustomers(search, archived),
  })
}

export function useCustomer(id: string | undefined) {
  return useQuery({
    queryKey: ['customers', id],
    queryFn: async () => {
      if (!id) return null
      const { data, error } = await api
        .from('customers')
        .select('*')
        .eq('id', id)
        .single()
      if (error) throw error
      return data as Customer
    },
    enabled: !!id,
  })
}

export function useCreateCustomer() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (customer: CustomerInsert) => {
      const { data, error } = await api
        .from('customers')
        .insert(customer)
        .select()
        .single()
      if (error) throw error
      return data as Customer
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['customers'] })
    },
  })
}

export function useUpdateCustomer() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, ...updates }: CustomerUpdate & { id: string }) => {
      const { data, error } = await api
        .from('customers')
        .update(updates)
        .eq('id', id)
        .select()
        .single()
      if (error) throw error
      return data as Customer
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['customers'] })
      queryClient.setQueryData(['customers', data.id], data)
    },
  })
}

/**
 * Archive a customer. The server pauses their recurring schedules and cancels their upcoming
 * scheduled visits in the same step; invoices, past jobs and photos are kept.
 */
export async function archiveCustomer(id: string): Promise<void> {
  const { error } = await api.from('customers').update(archiveValues()).eq('id', id)
  if (error) throw error
}

export async function unarchiveCustomer(id: string): Promise<void> {
  const { error } = await api.from('customers').update(unarchiveValues()).eq('id', id)
  if (error) throw error
}

function useInvalidateAfterArchive() {
  const queryClient = useQueryClient()
  return () => {
    queryClient.invalidateQueries({ queryKey: ['customers'] })
    // archiving pauses schedules and cancels visits
    queryClient.invalidateQueries({ queryKey: ['recurring_schedules'] })
    queryClient.invalidateQueries({ queryKey: ['jobs'] })
  }
}

export function useArchiveCustomer() {
  const invalidate = useInvalidateAfterArchive()
  return useMutation({ mutationFn: archiveCustomer, onSuccess: invalidate })
}

export function useUnarchiveCustomer() {
  const invalidate = useInvalidateAfterArchive()
  return useMutation({ mutationFn: unarchiveCustomer, onSuccess: invalidate })
}
