import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api, type OrFilter } from '@/lib/api'
import type { Database } from '@/types/supabase'

/** ilike filters over name, phone and address; `\`, `%` and `_` are escaped so they match literally. */
export function customerSearchFilters(search: string): OrFilter[] {
  const value = `%${search.replace(/[\\%_]/g, '\\$&')}%`
  return ['name', 'phone', 'property_address'].map((col) => ({ col, op: 'ilike' as const, value }))
}

type Customer = Database['public']['Tables']['customers']['Row']
type CustomerInsert = Database['public']['Tables']['customers']['Insert']
type CustomerUpdate = Database['public']['Tables']['customers']['Update']

export function useCustomers(search?: string) {
  return useQuery({
    queryKey: ['customers', search],
    queryFn: async () => {
      let query = api
        .from('customers')
        .select('*')
        .is('deleted_at', null)
        .order('name')

      if (search) {
        query = query.or(customerSearchFilters(search))
      }

      const { data, error } = await query
      if (error) throw error
      return data as Customer[]
    },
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

export function useDeleteCustomer() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      // Soft delete
      const { error } = await api
        .from('customers')
        .update({ deleted_at: new Date().toISOString(), is_active: false })
        .eq('id', id)
      if (error) throw error
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['customers'] })
    },
  })
}
