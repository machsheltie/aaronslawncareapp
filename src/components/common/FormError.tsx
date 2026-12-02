import type { ReactNode } from 'react'

/** A red error box that screen readers announce. Renders nothing when there is no message. */
export default function FormError({
  message,
  children,
  className = '',
}: {
  message?: string | null
  children?: ReactNode
  className?: string
}) {
  if (!message && !children) return null
  return (
    <div
      role="alert"
      className={`bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded text-sm ${className}`}
    >
      {message}
      {children}
    </div>
  )
}
