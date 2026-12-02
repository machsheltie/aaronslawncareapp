import { applyUpdate, useUpdateReady } from '@/lib/swUpdate'

// Small, non-blocking: it floats above the bottom nav on phones and never takes focus.
export function UpdateBanner() {
  const updateReady = useUpdateReady()
  if (!updateReady) return null

  return (
    <div
      role="status"
      className="fixed inset-x-0 bottom-20 sm:bottom-4 z-40 flex justify-center px-4 pointer-events-none"
    >
      <button
        type="button"
        // applyUpdate reloads the page on success; on failure the banner stays so Aaron can tap again.
        onClick={() => {
          applyUpdate().catch(() => {})
        }}
        className="pointer-events-auto min-h-[44px] rounded-full bg-brand-green px-5 py-2 text-sm font-semibold text-white shadow-lg hover:bg-brand-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-brand-green transition-colors"
      >
        Update ready — tap to reload
      </button>
    </div>
  )
}
