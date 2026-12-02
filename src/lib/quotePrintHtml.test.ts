import { describe, it, expect } from 'vitest'
import { buildQuotePrintHtml } from './quotePrintHtml'

const base = {
  quoteData: {
    customerName: 'Jo',
    customerAddress: '1 Main St',
    quoteNumber: 'ALC-2026-101',
    dateFormatted: 'December 2, 2026',
    notes: '',
  },
  items: [{ description: 'Mowing', qty: 1, unitPrice: 50 }],
  discounts: [],
  subtotal: 50,
  total: 50,
  logoSrc: 'data:image/png;base64,AAAA',
}

describe('buildQuotePrintHtml', () => {
  it('escapes the quote number in the title and header', () => {
    const html: string = buildQuotePrintHtml({
      ...base,
      quoteData: { ...base.quoteData, quoteNumber: '<img src=x onerror=alert(1)>' },
    })
    expect(html).toContain('&lt;img src=x')
    expect(html).not.toContain('<img src=x')
  })

  it('prints a normal quote number and total', () => {
    const html: string = buildQuotePrintHtml(base)
    expect(html).toContain('<title>Quote - ALC-2026-101</title>')
    expect(html).toContain('$50.00')
  })
})
