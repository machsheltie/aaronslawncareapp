import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'

let online = false
let pending = 0

vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => online }))
vi.mock('@/lib/offlineDb', () => ({ getPendingCount: async () => pending }))
vi.mock('@/lib/offlineSync', () => ({ syncOfflineQueue: async () => ({ synced: 0 }) }))
vi.mock('@/components/providers/AuthProvider', () => ({
  useAuth: () => ({ user: { email: 'aaron@example.com' }, signOut: async () => {} }),
}))
vi.mock('./UpdateBanner', () => ({ UpdateBanner: () => null }))

import { AppLayout } from './AppLayout'
import { renderWithProviders } from '@/test/render'

describe('AppLayout offline banner', () => {
  beforeEach(() => {
    online = false
    pending = 0
  })

  it("says changes can't be saved, and never promises a sync, when offline with nothing queued", async () => {
    renderWithProviders(<AppLayout />)
    const banner = await screen.findByText(/You're offline/)
    expect(banner.textContent).toBe("You're offline. Changes can't be saved until you're back online.")
    expect(banner.textContent).not.toMatch(/sync/i)
  })

  it('still reports a real queue when something is pending', async () => {
    pending = 2
    renderWithProviders(<AppLayout />)
    expect(await screen.findByText("You're offline. 2 changes pending sync.")).toBeInTheDocument()
  })

  it('shows no banner when online', () => {
    online = true
    renderWithProviders(<AppLayout />)
    expect(screen.queryByText(/You're offline/)).not.toBeInTheDocument()
  })
})
