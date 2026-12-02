import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { firstOfMonthsAgo, todayInLouisville } from '@/lib/dates'

export interface ReportStats {
  totalRevenue: number
  outstandingAmount: number
  jobsCompleted: number
  jobsScheduled: number
  activeCustomers: number
  revenueByMonth: { month: string; total: number }[]
  jobsByService: { service: string; count: number }[]
}

export async function fetchReportStats(dateRange?: { from: string; to: string }): Promise<ReportStats> {
  const from = dateRange?.from ?? firstOfMonthsAgo(5)
  const to = dateRange?.to ?? todayInLouisville()

  // Fetch invoices
  const { data: invoices, error: invoicesError } = await api
    .from('invoices')
    .select('total, payment_status, invoice_date')
    .is('deleted_at', null)
    .gte('invoice_date', from)
    .lte('invoice_date', to)

  if (invoicesError) throw invoicesError

  // Fetch jobs
  const { data: jobs, error: jobsError } = await api
    .from('jobs')
    .select('status, service_type, scheduled_date')
    .is('deleted_at', null)
    .gte('scheduled_date', from)
    .lte('scheduled_date', to)

  if (jobsError) throw jobsError

  // Fetch active customers
  const { count: activeCustomers, error: customersError } = await api
    .from('customers')
    .select('*', { count: 'exact', head: true })
    .is('archived_at', null)

  if (customersError) throw customersError

  // Calculate revenue
  const totalRevenue = invoices
    ?.filter((i: any) => i.payment_status === 'paid')
    .reduce((sum: any, i: any) => sum + Number(i.total), 0) ?? 0

  const outstandingAmount = invoices
    ?.filter((i: any) => i.payment_status === 'unpaid')
    .reduce((sum: any, i: any) => sum + Number(i.total), 0) ?? 0

  // Jobs by status
  const jobsCompleted = jobs?.filter((j: any) => j.status === 'completed').length ?? 0
  const jobsScheduled = jobs?.filter((j: any) => j.status === 'scheduled').length ?? 0

  // Revenue by month
  const monthMap = new Map<string, number>()
  invoices?.filter((i: any) => i.payment_status === 'paid').forEach((i: any) => {
    const month = i.invoice_date.substring(0, 7) // YYYY-MM
    monthMap.set(month, (monthMap.get(month) ?? 0) + Number(i.total))
  })
  const revenueByMonth = Array.from(monthMap.entries())
    .map(([month, total]) => ({ month, total }))
    .sort((a, b) => a.month.localeCompare(b.month))

  // Jobs by service type
  const serviceMap = new Map<string, number>()
  jobs?.forEach((j: any) => {
    serviceMap.set(j.service_type, (serviceMap.get(j.service_type) ?? 0) + 1)
  })
  const jobsByService = Array.from(serviceMap.entries())
    .map(([service, count]) => ({ service, count }))
    .sort((a, b) => b.count - a.count)

  return {
    totalRevenue,
    outstandingAmount,
    jobsCompleted,
    jobsScheduled,
    activeCustomers: activeCustomers ?? 0,
    revenueByMonth,
    jobsByService,
  }
}

export function useReportStats(dateRange?: { from: string; to: string }) {
  return useQuery({
    queryKey: ['reports', dateRange],
    queryFn: () => fetchReportStats(dateRange),
  })
}
