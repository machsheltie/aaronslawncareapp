import { useSyncExternalStore } from 'react'
import { registerSW } from 'virtual:pwa-register'

// Owns service-worker registration and the "new version is waiting" state.
// A new version never reloads the app by itself: the page reloads only when Aaron taps
// the banner, and the banner is held back while a job completion (photo, payment) is open.

let updateSW: ((reloadPage?: boolean) => Promise<void>) | null = null
let needRefresh = false
let busy = false
// useSyncExternalStore needs a stable snapshot between changes.
let snapshot = false
const listeners = new Set<() => void>()

function publish() {
  const next = needRefresh && !busy
  if (next === snapshot) return
  snapshot = next
  listeners.forEach((listener) => listener())
}

/** Register the service worker. Call once at startup; calling again starts from a clean state. */
export function initSwUpdate(): void {
  needRefresh = false
  busy = false
  updateSW = registerSW({
    onNeedRefresh() {
      needRefresh = true
      publish()
    },
    onOfflineReady() {
      console.log('App ready to work offline')
    },
  })
  publish()
}

/** True while a job-completion workflow is open; the update banner waits until it ends. */
export function setBusy(value: boolean): void {
  busy = value
  publish()
}

export function isBusy(): boolean {
  return busy
}

/** Activate the waiting version and reload. Only ever called from a tap. */
export async function applyUpdate(): Promise<void> {
  if (!updateSW) return
  await updateSW(true)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** True when a new version is waiting and it is safe to show the banner. */
export function useUpdateReady(): boolean {
  return useSyncExternalStore(subscribe, () => snapshot)
}
