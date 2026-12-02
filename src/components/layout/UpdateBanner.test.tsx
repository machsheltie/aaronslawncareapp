import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// Drive the real swUpdate module through a mocked registerSW that hands us its callbacks.
type RegisterOptions = { onNeedRefresh?: () => void; onOfflineReady?: () => void }
let options: RegisterOptions = {}
const updateSW = vi.fn().mockResolvedValue(undefined)

vi.mock('virtual:pwa-register', () => ({
  registerSW: (opts: RegisterOptions) => {
    options = opts
    return updateSW
  },
}))

import { UpdateBanner } from './UpdateBanner'
import { initSwUpdate, setBusy } from '@/lib/swUpdate'

const BANNER = { name: 'Update ready — tap to reload' }

describe('UpdateBanner', () => {
  beforeEach(() => {
    options = {}
    updateSW.mockClear()
    updateSW.mockResolvedValue(undefined)
    initSwUpdate()
  })

  it('shows nothing until a new version is waiting', () => {
    render(<UpdateBanner />)
    expect(screen.queryByRole('button', BANNER)).not.toBeInTheDocument()
  })

  it('shows the banner button when onNeedRefresh fires, and never calls window.confirm', () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    render(<UpdateBanner />)

    act(() => options.onNeedRefresh!())

    expect(screen.getByRole('button', BANNER)).toBeInTheDocument()
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('does not reload by itself, and clicking the button calls updateSW(true) once', async () => {
    const user = userEvent.setup()
    render(<UpdateBanner />)
    act(() => options.onNeedRefresh!())
    expect(updateSW).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', BANNER))

    expect(updateSW).toHaveBeenCalledTimes(1)
    expect(updateSW).toHaveBeenCalledWith(true)
  })

  it('shows no banner while busy, then shows it once busy ends', () => {
    render(<UpdateBanner />)
    act(() => setBusy(true))

    act(() => options.onNeedRefresh!())
    expect(screen.queryByRole('button', BANNER)).not.toBeInTheDocument()

    act(() => setBusy(false))
    expect(screen.getByRole('button', BANNER)).toBeInTheDocument()
  })

  it('hides the banner again if a job starts while it is showing', () => {
    render(<UpdateBanner />)
    act(() => options.onNeedRefresh!())
    expect(screen.getByRole('button', BANNER)).toBeInTheDocument()

    act(() => setBusy(true))
    expect(screen.queryByRole('button', BANNER)).not.toBeInTheDocument()
  })

  it('keeps the banner visible if the reload attempt fails, so Aaron can tap again', async () => {
    updateSW.mockRejectedValueOnce(new Error('sw gone'))
    const user = userEvent.setup()
    render(<UpdateBanner />)
    act(() => options.onNeedRefresh!())

    await user.click(screen.getByRole('button', BANNER))

    expect(screen.getByRole('button', BANNER)).toBeInTheDocument()
  })

  it('onOfflineReady does not show the banner', () => {
    render(<UpdateBanner />)
    act(() => options.onOfflineReady!())
    expect(screen.queryByRole('button', BANNER)).not.toBeInTheDocument()
  })
})
