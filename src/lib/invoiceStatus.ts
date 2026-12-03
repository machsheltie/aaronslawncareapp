// Which invoices are owed, which can take a payment, and which are overdue (alc-1ev). The invoice
// list, the invoice page and the Reports page all use these, so they never disagree.
import { todayInLouisville } from '@/lib/dates'

/** Money still owed: not yet paid, a payment that failed, or a bank (ACH) debit still clearing. */
export const OUTSTANDING_STATUSES = ['unpaid', 'failed', 'processing'] as const

/**
 * A payment can be taken or recorded (Mark Paid, Text Invoice, Collect Payment): unpaid, or the
 * last card or bank payment failed. Not while a bank payment is processing: it may still clear,
 * and a second payment would charge the customer twice. The server refuses it too.
 */
const PAYABLE_STATUSES: readonly string[] = ['unpaid', 'failed']

export function isOutstanding(paymentStatus: string): boolean {
  return (OUTSTANDING_STATUSES as readonly string[]).includes(paymentStatus)
}

export function canTakePayment(paymentStatus: string): boolean {
  return PAYABLE_STATUSES.includes(paymentStatus)
}

/**
 * Overdue from the day after the due date (Louisville calendar days), while a payment can still be
 * taken. A bank payment in progress is not overdue: the customer has paid and it is clearing.
 */
export function isOverdue(
  invoice: { payment_status: string; due_date: string },
  todayYmd: string = todayInLouisville(),
): boolean {
  return canTakePayment(invoice.payment_status) && invoice.due_date.slice(0, 10) < todayYmd
}

/**
 * alc-dfl: part of the total was already paid through Stripe (an underpaid card or bank payment),
 * and the rest is still owed. Only Mark Paid takes the rest: a new card payment or texted link
 * would charge the whole total again.
 */
export function isPartPaid(invoice: { payment_status: string; amount_paid: number | null }): boolean {
  return canTakePayment(invoice.payment_status) && Number(invoice.amount_paid ?? 0) > 0
}

/**
 * alc-85m: what is still owed on an invoice: the total less any part already paid through Stripe
 * (an underpaid card or bank payment). Whole cents, never below zero. The Outstanding totals add
 * this up, not the full totals.
 */
export function balanceDue(invoice: { total: number; amount_paid?: number | null }): number {
  const cents = Math.round(Number(invoice.total) * 100) - Math.round(Number(invoice.amount_paid ?? 0) * 100)
  return Math.max(0, cents) / 100
}
