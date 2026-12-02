import { describe, it, expect } from 'vitest'
import { duplicateCandidateFilters, isLikelyDuplicate, samePhone } from './customerDuplicates'

const base = { name: 'John Smith', phone: '502-555-0100', property_address: '123 Main St' }

describe('samePhone', () => {
  it('compares digits only and ignores a leading 1', () => {
    expect(samePhone('(502) 555-0100', '502-555-0100')).toBe(true)
    expect(samePhone('+1 502 555 0100', '5025550100')).toBe(true)
    expect(samePhone('502-555-0100', '502-555-0101')).toBe(false)
  })
  it('never matches on too few digits', () => {
    expect(samePhone('555', '555')).toBe(false)
    expect(samePhone('', '')).toBe(false)
  })
})

describe('isLikelyDuplicate', () => {
  it('matches on phone, or on name plus address ignoring case and spacing', () => {
    expect(isLikelyDuplicate({ ...base, name: 'Other', property_address: 'x' }, base)).toBe(true)
    expect(isLikelyDuplicate({ ...base, phone: '999', name: ' john  SMITH ', property_address: '123 main st' }, base)).toBe(true)
  })
  it('does not match on name alone or address alone', () => {
    expect(isLikelyDuplicate({ ...base, phone: '502-111-2222', property_address: '9 Elm' }, base)).toBe(false)
    expect(isLikelyDuplicate({ ...base, phone: '502-111-2222', name: 'Pat Lee' }, base)).toBe(false)
  })
})

describe('duplicateCandidateFilters', () => {
  it('searches name and the last 7 phone digits, escaping like wildcards', () => {
    expect(duplicateCandidateFilters({ ...base, name: '50%_off' })).toEqual([
      { col: 'name', op: 'ilike', value: '%50\%\_off%' },
      { col: 'phone', op: 'ilike', value: '%555%0100%' },
    ])
  })
  it('skips the phone filter when fewer than 7 digits were typed', () => {
    expect(duplicateCandidateFilters({ ...base, phone: '555-01' }).map((f) => f.col)).toEqual(['name'])
  })
})
