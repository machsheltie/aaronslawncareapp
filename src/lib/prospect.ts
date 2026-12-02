import { getFullAddress } from '@/hooks/useJobs'
import type { JobWithCustomer } from '@/hooks/useJobs'

/**
 * A quote visit is for a prospect, who is not a customer yet, so the job has no customer row.
 * JobForm records who they are in the notes ("Prospect: Name | phone") and where the visit is
 * in customer_instructions. These helpers read that back so every screen that shows a job can
 * cope with `customers: null`.
 */
type JobLike = Pick<JobWithCustomer, 'notes' | 'customer_instructions' | 'customers'>

export function parseProspect(notes: string | null | undefined): { name: string; phone: string } | null {
  const match = notes?.match(/^Prospect: (.+?)(?: \| (.*))?$/m)
  if (!match) return null
  return { name: match[1].trim(), phone: (match[2] ?? '').trim() }
}

export function getJobDisplayName(job: JobLike): string | null {
  return job.customers?.name ?? parseProspect(job.notes)?.name ?? null
}

export function getJobAddress(job: JobLike): string {
  if (job.customers) return getFullAddress(job.customers)
  return job.customer_instructions?.trim() ?? ''
}

export function getJobPhone(job: JobLike): string {
  return job.customers?.phone ?? parseProspect(job.notes)?.phone ?? ''
}
