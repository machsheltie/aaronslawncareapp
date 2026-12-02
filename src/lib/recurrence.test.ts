import { describe, it, expect } from 'vitest'
import { scheduleDatesToGenerate, nthOccurrence } from './recurrence'
import { weekdayOf } from './dates'

const none = new Set<string>()

describe('scheduleDatesToGenerate', () => {
  it('weekly visits keep the same weekday across the March DST change (2026-03-08)', () => {
    const dates = scheduleDatesToGenerate({ start_date: '2026-02-23', frequency: 'weekly' }, none, '2026-02-23', 56)
    expect(dates).toEqual([
      '2026-02-23', '2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23', '2026-03-30', '2026-04-06', '2026-04-13', '2026-04-20',
    ])
    expect(new Set(dates.map(weekdayOf))).toEqual(new Set([1])) // all Mondays
  })

  it('weekly visits keep the same weekday across the November DST change (2026-11-01)', () => {
    const dates = scheduleDatesToGenerate({ start_date: '2026-10-14', frequency: 'weekly' }, none, '2026-10-14', 56)
    expect(dates).toEqual([
      '2026-10-14', '2026-10-21', '2026-10-28', '2026-11-04', '2026-11-11', '2026-11-18', '2026-11-25', '2026-12-02', '2026-12-09',
    ])
    expect(new Set(dates.map(weekdayOf))).toEqual(new Set([3])) // all Wednesdays
  })

  it('biweekly stays on its weekday across both changes', () => {
    const spring = scheduleDatesToGenerate({ start_date: '2026-02-20', frequency: 'biweekly' }, none, '2026-02-20', 56)
    expect(spring).toEqual(['2026-02-20', '2026-03-06', '2026-03-20', '2026-04-03', '2026-04-17'])
    expect(new Set(spring.map(weekdayOf))).toEqual(new Set([5]))
    const fall = scheduleDatesToGenerate({ start_date: '2026-10-16', frequency: 'biweekly' }, none, '2026-10-16', 56)
    expect(fall).toEqual(['2026-10-16', '2026-10-30', '2026-11-13', '2026-11-27', '2026-12-11'])
    expect(new Set(fall.map(weekdayOf))).toEqual(new Set([5]))
  })

  it('starts at today when the schedule began long ago, and includes today itself', () => {
    const dates = scheduleDatesToGenerate({ start_date: '2026-01-07', frequency: 'weekly' }, none, '2026-06-03')
    expect(dates).toEqual(['2026-06-03', '2026-06-10', '2026-06-17', '2026-06-24', '2026-07-01'])
  })

  it('honours skip dates and the end date', () => {
    const dates = scheduleDatesToGenerate(
      { start_date: '2026-06-03', frequency: 'weekly', end_date: '2026-06-17' },
      new Set(['2026-06-10']),
      '2026-06-03',
    )
    expect(dates).toEqual(['2026-06-03', '2026-06-17'])
  })

  it('monthly is anchored on the start day (Jan 31 -> Feb 28 -> Mar 31)', () => {
    expect([0, 1, 2].map((k) => nthOccurrence('2026-01-31', 'monthly', k))).toEqual(['2026-01-31', '2026-02-28', '2026-03-31'])
  })

  it('returns nothing for one_time or unknown frequencies', () => {
    expect(scheduleDatesToGenerate({ start_date: '2026-06-03', frequency: 'one_time' }, none, '2026-06-03')).toEqual([])
  })
})
