import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { isOverdue, canTakePayment, isOutstanding, OUTSTANDING_STATUSES } from '@/lib/invoiceStatus'
import { todayInLouisville } from '@/lib/dates'

// alc-1ev: one module decides which invoices are owed, which can take a payment, and which are
// overdue, for both the invoice list and the invoice page.

describe('isOverdue (alc-1ev)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // 2026-12-02 12:00 in Louisville (EST, UTC-5) is 17:00 UTC.
    vi.setSystemTime(new Date('2026-12-02T17:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('pins the clock to 2026-12-02 in Louisville', () => {
    expect(todayInLouisville()).toBe('2026-12-02')
  })

  it('is not overdue on the due date itself', () => {
    const inv = { payment_status: 'unpaid', due_date: '2026-12-02' }
    expect(isOverdue(inv, todayInLouisville())).toBe(false)
    expect(isOverdue(inv)).toBe(false)
  })

  it('is overdue the day after the due date', () => {
    const inv = { payment_status: 'unpaid', due_date: '2026-12-01' }
    expect(isOverdue(inv, todayInLouisville())).toBe(true)
    expect(isOverdue(inv)).toBe(true)
  })

  it('a paid invoice is never overdue', () => {
    const inv = { payment_status: 'paid', due_date: '2026-11-01' }
    expect(isOverdue(inv, todayInLouisville())).toBe(false)
    expect(isOverdue(inv)).toBe(false)
  })

  it('a failed payment past its due date is still overdue; a refunded one is not', () => {
    expect(isOverdue({ payment_status: 'failed', due_date: '2026-11-01' })).toBe(true)
    expect(isOverdue({ payment_status: 'refunded', due_date: '2026-11-01' })).toBe(false)
  })

  it('a bank payment in progress is not shown as overdue (the customer has paid; it is clearing)', () => {
    expect(isOverdue({ payment_status: 'processing', due_date: '2026-11-01' })).toBe(false)
  })

  it('a due date stored as a timestamp is compared by its date part', () => {
    expect(isOverdue({ payment_status: 'unpaid', due_date: '2026-12-02T00:00:00Z' })).toBe(false)
    expect(isOverdue({ payment_status: 'unpaid', due_date: '2026-12-01T23:59:59Z' })).toBe(true)
  })
})

describe('invoice status groups (alc-1ev)', () => {
  it('outstanding is unpaid, failed and processing', () => {
    expect([...OUTSTANDING_STATUSES]).toEqual(['unpaid', 'failed', 'processing'])
    for (const s of ['unpaid', 'failed', 'processing']) expect(isOutstanding(s)).toBe(true)
    for (const s of ['paid', 'refunded']) expect(isOutstanding(s)).toBe(false)
  })

  it('a payment can be taken or recorded for unpaid and failed invoices only', () => {
    expect(canTakePayment('unpaid')).toBe(true)
    expect(canTakePayment('failed')).toBe(true)
    for (const s of ['processing', 'paid', 'refunded']) expect(canTakePayment(s)).toBe(false)
  })
})
