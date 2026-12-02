import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  todayInLouisville,
  louisvilleYmd,
  addDays,
  addMonths,
  formatDate,
  formatMonth,
  currentMonthInLouisville,
  firstOfMonthsAgo,
  startOfLouisvilleDay,
  weekdayOf,
  isValidYmd,
} from './dates'

afterEach(() => {
  vi.useRealTimers()
})

function at(iso: string) {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(iso))
}

describe('todayInLouisville', () => {
  it('23:30 EST is still the same Louisville day (04:30Z next UTC day)', () => {
    at('2026-01-16T04:30:00Z') // Jan 15, 23:30 EST
    expect(todayInLouisville()).toBe('2026-01-15')
  })

  it('20:30 EDT is still the same Louisville day (00:30Z next UTC day)', () => {
    at('2026-06-04T00:30:00Z') // Jun 3, 20:30 EDT
    expect(todayInLouisville()).toBe('2026-06-03')
    // the old UTC computation would have said tomorrow
    expect(new Date().toISOString().startsWith('2026-06-04')).toBe(true)
  })

  it('Dec 31 23:00 Louisville is still Dec 31 (04:00Z Jan 1 UTC)', () => {
    at('2027-01-01T04:00:00Z')
    expect(todayInLouisville()).toBe('2026-12-31')
  })

  it('rolls over at local midnight, not UTC midnight', () => {
    expect(louisvilleYmd(new Date('2026-12-01T04:59:59Z'))).toBe('2026-11-30')
    expect(louisvilleYmd(new Date('2026-12-01T05:00:00Z'))).toBe('2026-12-01')
    expect(louisvilleYmd(new Date('2026-06-01T03:59:59Z'))).toBe('2026-05-31')
    expect(louisvilleYmd(new Date('2026-06-01T04:00:00Z'))).toBe('2026-06-01')
  })

  it('DST spring-forward day (2026-03-08) and fall-back day (2026-11-01)', () => {
    // spring forward: 2am EST -> 3am EDT, at 07:00Z
    expect(louisvilleYmd(new Date('2026-03-08T05:00:00Z'))).toBe('2026-03-08') // midnight EST
    expect(louisvilleYmd(new Date('2026-03-08T06:59:00Z'))).toBe('2026-03-08') // 01:59 EST
    expect(louisvilleYmd(new Date('2026-03-08T07:00:00Z'))).toBe('2026-03-08') // 03:00 EDT
    expect(louisvilleYmd(new Date('2026-03-09T03:59:00Z'))).toBe('2026-03-08') // 23:59 EDT
    expect(louisvilleYmd(new Date('2026-03-09T04:00:00Z'))).toBe('2026-03-09')
    // fall back: 2am EDT -> 1am EST, at 06:00Z
    expect(louisvilleYmd(new Date('2026-11-01T04:00:00Z'))).toBe('2026-11-01') // midnight EDT
    expect(louisvilleYmd(new Date('2026-11-01T06:30:00Z'))).toBe('2026-11-01') // 01:30 EST (second pass)
    expect(louisvilleYmd(new Date('2026-11-02T04:59:00Z'))).toBe('2026-11-01') // 23:59 EST
    expect(louisvilleYmd(new Date('2026-11-02T05:00:00Z'))).toBe('2026-11-02')
  })
})

describe('addDays', () => {
  it('adds and subtracts plain days', () => {
    expect(addDays('2026-06-03', 1)).toBe('2026-06-04')
    expect(addDays('2026-06-03', 0)).toBe('2026-06-03')
    expect(addDays('2026-06-03', -3)).toBe('2026-05-31')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
  })

  it('across the spring-forward DST change (2026-03-08)', () => {
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08')
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09')
    expect(addDays('2026-03-01', 14)).toBe('2026-03-15')
    expect(addDays('2026-03-09', -1)).toBe('2026-03-08')
    expect(addDays('2026-03-01', 28)).toBe('2026-03-29')
  })

  it('across the fall-back DST change (2026-11-01)', () => {
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01')
    expect(addDays('2026-11-01', 1)).toBe('2026-11-02')
    expect(addDays('2026-10-25', 14)).toBe('2026-11-08')
    expect(addDays('2026-11-02', -1)).toBe('2026-11-01')
    expect(addDays('2026-10-04', 28)).toBe('2026-11-01')
  })

  it('does not depend on the process timezone', () => {
    // Runs under whatever TZ vitest has; the answer must be the same.
    expect(addDays('2026-03-07', 2)).toBe('2026-03-09')
    expect(addDays('2026-11-01', -1)).toBe('2026-10-31')
  })

  it('rejects malformed input', () => {
    expect(() => addDays('06/03/2026', 1)).toThrow()
    expect(() => addDays('2026-02-30', 1)).toThrow()
  })
})

describe('addMonths', () => {
  it('moves by calendar month and clamps to the end of a short month', () => {
    expect(addMonths('2026-01-15', 1)).toBe('2026-02-15')
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28')
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15')
    expect(addMonths('2026-03-15', -5)).toBe('2025-10-15')
  })
})

describe('weekdayOf / isValidYmd', () => {
  it('returns 0 (Sunday) to 6 (Saturday)', () => {
    expect(weekdayOf('2026-06-03')).toBe(3) // Wednesday
    expect(weekdayOf('2026-03-08')).toBe(0)
  })
  it('validates', () => {
    expect(isValidYmd('2026-06-03')).toBe(true)
    expect(isValidYmd('2026-6-3')).toBe(false)
    expect(isValidYmd('2026-02-30')).toBe(false)
  })
})

describe('formatDate (date-only display)', () => {
  it("renders a stored '2026-06-03' as Jun 3, whatever the device timezone", () => {
    expect(formatDate('2026-06-03', { month: 'short', day: 'numeric' })).toBe('Jun 3')
    expect(formatDate('2026-06-03')).toBe('6/3/2026')
    expect(formatDate('2026-06-03', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })).toBe(
      'Wednesday, June 3, 2026',
    )
    expect(formatDate('2026-01-01', { month: 'short', day: 'numeric' })).toBe('Jan 1')
    expect(formatDate('2026-12-31', { month: 'short', day: 'numeric' })).toBe('Dec 31')
  })

  it('tolerates a full timestamp string by using its date part', () => {
    expect(formatDate('2026-06-03T00:00:00.000Z', { month: 'short', day: 'numeric' })).toBe('Jun 3')
  })

  it('does not throw on a malformed date: it shows the value as it came', () => {
    expect(formatDate('not-a-date')).toBe('not-a-date')
    expect(formatDate('2026-02-30', { month: 'short', day: 'numeric' })).toBe('2026-02-30')
    expect(formatDate('6/3/2026')).toBe('6/3/2026')
    expect(() => formatDate('2026-13-45')).not.toThrow()
    expect(formatMonth('garbage')).toBe('garbage')
    expect(formatMonth('2026-06')).toBe('Jun 2026')
  })

  it('returns an em dash for empty input', () => {
    expect(formatDate(null)).toBe('—')
    expect(formatDate(undefined)).toBe('—')
    expect(formatDate('')).toBe('—')
  })
})

describe('month helpers', () => {
  it('currentMonthInLouisville uses Louisville time (Dec 31 23:00 is still December)', () => {
    at('2027-01-01T04:00:00Z')
    expect(currentMonthInLouisville()).toBe('2026-12')
  })

  it('firstOfMonthsAgo gives the first day, n months back', () => {
    at('2026-06-04T00:30:00Z') // Jun 3 Louisville
    expect(firstOfMonthsAgo(5)).toBe('2026-01-01')
    expect(firstOfMonthsAgo(0)).toBe('2026-06-01')
    at('2027-01-01T04:00:00Z') // Dec 31 Louisville
    expect(firstOfMonthsAgo(5)).toBe('2026-07-01')
  })
})

describe('startOfLouisvilleDay', () => {
  it('is local midnight as a UTC instant, EST and EDT', () => {
    expect(startOfLouisvilleDay('2026-01-15')).toBe('2026-01-15T05:00:00.000Z')
    expect(startOfLouisvilleDay('2026-06-03')).toBe('2026-06-03T04:00:00.000Z')
  })
  it('handles the DST change days', () => {
    expect(startOfLouisvilleDay('2026-03-08')).toBe('2026-03-08T05:00:00.000Z') // midnight is still EST
    expect(startOfLouisvilleDay('2026-03-09')).toBe('2026-03-09T04:00:00.000Z')
    expect(startOfLouisvilleDay('2026-11-01')).toBe('2026-11-01T04:00:00.000Z') // midnight is still EDT
    expect(startOfLouisvilleDay('2026-11-02')).toBe('2026-11-02T05:00:00.000Z')
  })
})
