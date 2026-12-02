// Duplicate detection for New Customer. The query is deliberately loose (it only has to find
// candidates); isLikelyDuplicate then decides in JS, so formatting differences in stored phones
// ("502-555-0100", "(502) 555-0100", "+1 502 555 0100") cannot hide a duplicate.

import type { OrFilter } from '@/lib/api'

export type DuplicateProbe = { name: string; phone: string; property_address: string }
export type DuplicateCandidate = DuplicateProbe & { id: string }

export const digitsOnly = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '')
const norm = (s: string | null | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

/** Compare phones by digits; a leading country code 1 is ignored. Too few digits never match. */
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const strip = (s: string) => (s.length === 11 && s.startsWith('1') ? s.slice(1) : s)
  const x = strip(digitsOnly(a))
  const y = strip(digitsOnly(b))
  return x.length >= 7 && x === y
}

export function isLikelyDuplicate(probe: DuplicateProbe, other: DuplicateProbe): boolean {
  if (samePhone(probe.phone, other.phone)) return true
  return (
    norm(probe.name) !== '' &&
    norm(probe.name) === norm(other.name) &&
    norm(probe.property_address) === norm(other.property_address)
  )
}

/**
 * Filters that find candidates: a name containing the typed name, or a phone containing the last 7 typed
 * digits. The 7 digits are matched as "555" then "0100" with anything between, because stored phones
 * carry punctuation ("555-0100").
 */
export function duplicateCandidateFilters(probe: DuplicateProbe): OrFilter[] {
  const filters: OrFilter[] = []
  const name = probe.name.trim()
  if (name) filters.push({ col: 'name', op: 'ilike', value: `%${name.replace(/[\%_]/g, '\$&')}%` })
  const last7 = digitsOnly(probe.phone).slice(-7)
  if (last7.length === 7) filters.push({ col: 'phone', op: 'ilike', value: `%${last7.slice(0, 3)}%${last7.slice(3)}%` })
  return filters
}
