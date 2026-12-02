import { describe, it, expect } from 'vitest'
import { parseProspect, getJobDisplayName, getJobAddress, getJobPhone } from './prospect'

const customer = {
  name: 'Ann Smith',
  property_address: '1 Main St',
  property_city: 'Louisville',
  property_state: 'KY',
  property_zip: '40202',
  phone: '502-555-0111',
}

describe('parseProspect', () => {
  it('reads the name and phone JobForm writes into notes', () => {
    expect(parseProspect('Address: 9 Elm St\nProspect: Pat Lee | 502-555-0100\nGate is open')).toEqual({
      name: 'Pat Lee',
      phone: '502-555-0100',
    })
  })
  it('copes with a missing phone and with no prospect line', () => {
    expect(parseProspect('Prospect: Pat Lee')).toEqual({ name: 'Pat Lee', phone: '' })
    expect(parseProspect('just a note')).toBeNull()
    expect(parseProspect(null)).toBeNull()
  })
})

describe('job display helpers', () => {
  const quote = { notes: 'Prospect: Pat Lee | 502-555-0100', customer_instructions: '9 Elm St, Louisville', customers: null }

  it('use the customer when there is one', () => {
    const job = { notes: null, customer_instructions: 'Gate code 1234', customers: customer }
    expect(getJobDisplayName(job)).toBe('Ann Smith')
    expect(getJobAddress(job)).toBe('1 Main St, Louisville, KY, 40202')
    expect(getJobPhone(job)).toBe('502-555-0111')
  })

  it('fall back to the prospect for a job with no customer', () => {
    expect(getJobDisplayName(quote)).toBe('Pat Lee')
    expect(getJobAddress(quote)).toBe('9 Elm St, Louisville')
    expect(getJobPhone(quote)).toBe('502-555-0100')
  })

  it('return empty values rather than throwing when nothing is known', () => {
    const bare = { notes: null, customer_instructions: null, customers: null }
    expect(getJobDisplayName(bare)).toBeNull()
    expect(getJobAddress(bare)).toBe('')
    expect(getJobPhone(bare)).toBe('')
  })
})
