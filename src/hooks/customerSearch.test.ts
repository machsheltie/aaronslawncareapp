import { describe, it, expect } from 'vitest'
import { customerSearchFilters } from '@/hooks/useCustomers'

describe('customerSearchFilters', () => {
  it('escapes LIKE wildcards and keeps commas inside one value', () => {
    const f = customerSearchFilters('50% off, a_b')
    expect(f).toHaveLength(3)
    expect(f.map((x) => x.col)).toEqual(['name', 'phone', 'property_address'])
    for (const x of f) {
      expect(x.op).toBe('ilike')
      expect(x.value).toBe('%50\\% off, a\\_b%')
    }
  })

  it('escapes backslashes', () => {
    expect(customerSearchFilters('a\\b')[0].value).toBe('%a\\\\b%')
  })
})
