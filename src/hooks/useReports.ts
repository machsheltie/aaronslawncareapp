import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { addDays, firstOfMonthsAgo, louisvilleYmd, todayInLouisville } from '@/lib/dates'
import { OUTSTANDING_STATUSES, balanceDue } from '@/lib/invoiceStatus'

/** Which date puts a paid invoice in a month: cash = paid_at (Louisville), accrual = invoice_date. */
export type MonthBasis = 'cash' | 'accrual' | 'both'

type MonthTotal = { month: string; total: number }

export interface ReportStats {
  /** Paid invoices before sales tax. */
  totalRevenue: number
  /** Sales tax collected on those paid invoices. */
  salesTax: number
  /** Unpaid, failed and processing invoices, all time (the date range does not apply). */
  outstandingAmount: number
  jobsCompleted: number
  jobsScheduled: number
  activeCustomers: number
  /** Cash basis by default (the month the money came in); accrual when basis is 'accrual'. */
  revenueByMonth: MonthTotal[]
  /** Only set when basis is 'both'. */
  revenueByMonthAccrual?: MonthTotal[]
  jobsByService: { service: string; count: number }[]
}


// Louisville is 4 or 5 hours behind UTC, so a day's paid_at moments all fall within one day
// either side of that day in UTC. Query that wider window, then trim by Louisville date.
async function paidInvoices(basis: 'cash' | 'accrual', from: string, to: string): Promise<any[]> {
  let q = api
    .from('invoices')
    .select('subtotal, tax, invoice_date, paid_at')
    .is('deleted_at', null)
    .eq('payment_status', 'paid')
  q =
    basis === 'cash'
      ? q.gte('paid_at', `${addDays(from, -1)}T00:00:00Z`).lte('paid_at', `${addDays(to, 1)}T23:59:59Z`)
      : q.gte('invoice_date', from).lte('invoice_date', to)
  const { data, error } = await q
  if (error) throw error
  const rows: any[] = data ?? []
  if (basis === 'accrual') return rows
  return rows.filter((r) => {
    const day = louisvilleYmd(new Date(r.paid_at))
    return day >= from && day <= to
  })
}

function byMonth(rows: any[], basis: 'cash' | 'accrual'): MonthTotal[] {
  const map = new Map<string, number>()
  for (const r of rows) {
    const month = basis === 'cash' ? louisvilleYmd(new Date(r.paid_at)).substring(0, 7) : String(r.invoice_date).substring(0, 7)
    map.set(month, (map.get(month) ?? 0) + Number(r.subtotal))
  }
  return Array.from(map.entries())
    .map(([month, total]) => ({ month, total }))
    .sort((a, b) => a.month.localeCompare(b.month))
}

const sum = (rows: any[], col: string) => rows.reduce((t, r) => t + Number(r[col] ?? 0), 0)

export async function fetchReportStats(
  dateRange?: { from: string; to: string },
  basis: MonthBasis = 'cash',
): Promise<ReportStats> {
  const from = dateRange?.from ?? firstOfMonthsAgo(5)
  const to = dateRange?.to ?? todayInLouisville()
  const primary = basis === 'accrual' ? 'accrual' : 'cash'

  const paid = await paidInvoices(primary, from, to)
  const paidAccrual = basis === 'both' ? await paidInvoices('accrual', from, to) : null

  // Outstanding is what is owed right now, so it ignores the date range.
  const { data: owed, error: owedError } = await api
    .from('invoices')
    .select('total, amount_paid')
    .is('deleted_at', null)
    .in('payment_status', [...OUTSTANDING_STATUSES])

  if (owedError) throw owedError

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

  const totalRevenue = sum(paid, 'subtotal')
  const salesTax = sum(paid, 'tax')
  const outstandingAmount = (owed ?? []).reduce((t: number, r: any) => t + balanceDue(r), 0)

  // Jobs by status
  const jobsCompleted = jobs?.filter((j: any) => j.status === 'completed').length ?? 0
  const jobsScheduled = jobs?.filter((j: any) => j.status === 'scheduled').length ?? 0

  const revenueByMonth = byMonth(paid, primary)

  // Jobs by service type
  const serviceMap = new Map<string, number>()
  jobs?.forEach((j: any) => {
    // A job can hold several services ('mowing,edging'); each one counts.
    const services = new Set<string>(String(j.service_type ?? '').split(',').map((t) => t.trim()).filter(Boolean))
    services.forEach((service) => serviceMap.set(service, (serviceMap.get(service) ?? 0) + 1))
  })
  const jobsByService = Array.from(serviceMap.entries())
    .map(([service, count]) => ({ service, count }))
    .sort((a, b) => b.count - a.count)

  return {
    totalRevenue,
    salesTax,
    outstandingAmount,
    jobsCompleted,
    jobsScheduled,
    activeCustomers: activeCustomers ?? 0,
    revenueByMonth,
    ...(paidAccrual ? { revenueByMonthAccrual: byMonth(paidAccrual, 'accrual') } : {}),
    jobsByService,
  }
}

export function useReportStats(dateRange?: { from: string; to: string }) {
  return useQuery({
    queryKey: ['reports', dateRange],
    queryFn: () => fetchReportStats(dateRange),
  })
}
