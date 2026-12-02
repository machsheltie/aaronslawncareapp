import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { monthRange } from '@/lib/monthRange'
import type { Database } from '@/types/supabase'

type Expense = Database['public']['Tables']['expenses']['Row']
type ExpenseInsert = Database['public']['Tables']['expenses']['Insert']
type ExpenseUpdate = Database['public']['Tables']['expenses']['Update']

export const EXPENSE_CATEGORIES = [
  { value: 'gas', label: 'Gas' },
  { value: 'food', label: 'Food' },
  { value: 'equipment', label: 'Equipment' },
  { value: 'equipment_maintenance', label: 'Equipment Maintenance' },
  { value: 'vehicle_maintenance', label: 'Vehicle Maintenance' },
  { value: 'cell_phone', label: 'Cell Phone Service' },
  { value: 'office_supplies', label: 'Office Supplies' },
  { value: 'advertising', label: 'Advertising' },
  { value: 'job_supplies', label: 'Job Supplies' },
  { value: 'rental_equipment', label: 'Rental Equipment' },
  { value: 'other', label: 'Other' },
] as const

export async function fetchExpenses(filters?: { category?: string; month?: string }): Promise<Expense[]> {
  let query = api
    .from('expenses')
    .select('*')
    .order('date', { ascending: false })

  if (filters?.category) query = query.eq('category', filters.category)
  if (filters?.month) {
    // Half-open range [first of month, first of next month): short months have no 31st.
    const { start, nextStart } = monthRange(filters.month)
    query = query.gte('date', start).lt('date', nextStart)
  }

  const { data, error } = await query
  if (error) throw error
  return data as Expense[]
}

export function useExpenses(filters?: { category?: string; month?: string }) {
  return useQuery({
    queryKey: ['expenses', filters],
    queryFn: () => fetchExpenses(filters),
  })
}

export function useCreateExpense() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: ExpenseInsert) => {
      const { data, error } = await api.from('expenses').insert(input).select().single()
      if (error) throw error
      return data as Expense
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['expenses'] }),
  })
}

export function useUpdateExpense() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, ...updates }: ExpenseUpdate & { id: string }) => {
      const { data, error } = await api.from('expenses').update(updates).eq('id', id).select().single()
      if (error) throw error
      return data as Expense
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['expenses'] }),
  })
}

export function useDeleteExpense() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await api.from('expenses').delete().eq('id', id)
      if (error) throw error
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['expenses'] }),
  })
}
