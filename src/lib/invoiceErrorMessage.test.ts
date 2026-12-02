import { describe, it, expect } from 'vitest'
import { invoiceErrorMessage, INVOICE_ERROR_FALLBACK } from '@/lib/invoiceErrorMessage'

describe('invoiceErrorMessage', () => {
  it('uses a string error as-is', () => {
    expect(invoiceErrorMessage('{"error":"Customer has no phone number"}')).toBe('Customer has no phone number')
  })

  it('uses the message of a server-level {code, message} error', () => {
    expect(invoiceErrorMessage('{"error":{"code":"STRIPE_UNCONFIGURED","message":"Payments are not configured"}}')).toBe(
      'Payments are not configured'
    )
  })

  it('falls back to the generic message for non-JSON or unusable bodies, never raw text', () => {
    for (const body of [
      '',
      '<html>502 Bad Gateway</html>',
      'Internal Server Error',
      'null',
      '[]',
      '{}',
      '{"error":""}',
      '{"error":{"code":"X"}}',
      '{"error":42}',
      '{"message":"x"}'
    ]) {
      expect(invoiceErrorMessage(body)).toBe(INVOICE_ERROR_FALLBACK)
    }
  })
})
