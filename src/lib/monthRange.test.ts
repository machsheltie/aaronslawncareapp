import { describe, it, expect } from 'vitest'
import { monthRange } from './monthRange'

describe('monthRange', () => {
  it('2027-02 (non-leap, 28 days) ends on 2027-03-01', () => {
    expect(monthRange('2027-02')).toEqual({ start: '2027-02-01', nextStart: '2027-03-01' })
  })
  it('2028-02 (leap year) ends on 2028-03-01', () => {
    expect(monthRange('2028-02')).toEqual({ start: '2028-02-01', nextStart: '2028-03-01' })
  })
  it('2027-04 (30 days) ends on 2027-05-01', () => {
    expect(monthRange('2027-04')).toEqual({ start: '2027-04-01', nextStart: '2027-05-01' })
  })
  it('2026-12 rolls over to 2027-01-01', () => {
    expect(monthRange('2026-12')).toEqual({ start: '2026-12-01', nextStart: '2027-01-01' })
  })
  it('2027-01 ends on 2027-02-01', () => {
    expect(monthRange('2027-01')).toEqual({ start: '2027-01-01', nextStart: '2027-02-01' })
  })
  it('throws on input that is not YYYY-MM', () => {
    expect(() => monthRange('2027-2')).toThrow()
    expect(() => monthRange('2027-02-01')).toThrow()
    expect(() => monthRange('Feb 2027')).toThrow()
    expect(() => monthRange('2027-13')).toThrow()
  })
})
