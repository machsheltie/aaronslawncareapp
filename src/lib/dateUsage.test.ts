import { describe, it, expect } from 'vitest'
import { formatDate } from './dates'

// Every app source file's text, via Vite's ?raw (the app has no @types/node). Test files and the
// date module itself are left out of the scan.
const modules = import.meta.glob(['../**/*.{ts,tsx,js,jsx}', '!../**/*.test.*', '!../lib/dates.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

const files = Object.entries(modules)

function scan(pattern: RegExp) {
  return files.flatMap(([file, text]) =>
    text
      .split('\n')
      .map((line, i) => ({ file, line: i + 1, text: line }))
      .filter((l) => pattern.test(l.text)),
  )
}

describe('no UTC calendar dates in the app source', () => {
  it('scans the real source tree', () => {
    expect(files.length).toBeGreaterThan(30)
    expect(files.some(([f]) => f.endsWith('pages/MyDay.tsx'))).toBe(true)
  })

  it('has no UTC-date slicing of a Date used as a calendar date', () => {
    expect(scan(/toISOString\(\)\s*\.(split|slice|substring)/)).toEqual([])
  })

  it("never parses a stored 'YYYY-MM-DD' with new Date(x + 'T00:00:00') or new Date(job.scheduled_date)", () => {
    expect(scan(/T00:00:00'\)|new Date\(\w+\.(scheduled_date|invoice_date|due_date|quote_date)\)/)).toEqual([])
  })
})

describe('customer service history', () => {
  const entry = files.find(([f]) => f.endsWith('pages/CustomerDetail.tsx'))
  const source = entry ? entry[1] : ''

  it('CustomerDetail renders job dates through the date-only formatter', () => {
    expect(source).toMatch(/import \{[^}]*\bformatDate\b[^}]*\} from '@\/lib\/dates'/)
    expect(source).toContain('formatDate(job.scheduled_date)')
    expect(source).not.toMatch(/new Date\(job\.scheduled_date/)
  })

  it("a stored job date '2026-06-03' shows as 6/3/2026 (Jun 3), not Jun 2, in this process timezone", () => {
    // Run this file under TZ=UTC and under TZ=America/Louisville: the result must be identical.
    expect(formatDate('2026-06-03')).toBe('6/3/2026')
    expect(formatDate('2026-06-03', { month: 'short', day: 'numeric' })).toBe('Jun 3')
  })
})
