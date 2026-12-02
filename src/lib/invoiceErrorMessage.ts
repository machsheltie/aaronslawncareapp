export const INVOICE_ERROR_FALLBACK = 'Could not create the invoice. Please try again.'

/**
 * The message to show for a failed send-invoice reply body. The route answers
 * `{error: 'text'}`; server-level failures answer `{error: {code, message}}`.
 * Never returns raw JSON or HTML: anything else becomes the generic message (`fallback`).
 */
export function invoiceErrorMessage(bodyText: string, fallback: string = INVOICE_ERROR_FALLBACK): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return fallback
  }
  const error = (parsed as { error?: unknown } | null)?.error
  if (typeof error === 'string' && error.trim()) return error
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return message
  }
  return fallback
}
