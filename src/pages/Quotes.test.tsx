import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { fakeApi, type FakeOp } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import Quotes from './Quotes'
import { renderWithProviders } from '@/test/render'

const quoteInserts = () => fakeApi.inserts('quotes')

describe('Quotes Save & PDF', () => {
  let openSpy: { mock: { calls: unknown[] } }

  beforeEach(() => {
    fakeApi.reset()
    openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    // jsdom has no object URLs
    ;(URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:test'
    ;(URL as unknown as Record<string, unknown>).revokeObjectURL = () => {}
  })

  it('does not print and shows an alert when saving the quote fails', async () => {
    fakeApi.respond = (op) =>
      op.table === 'quotes'
        ? { data: null, error: { message: 'db down' } as unknown as Error }
        : { data: [], error: null }
    const user = userEvent.setup()
    renderWithProviders(<Quotes />)

    await user.click(screen.getByRole('button', { name: 'SAVE & PDF' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('db down')
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('prints once when saving succeeds', async () => {
    fakeApi.respond = (op) =>
      op.table === 'quotes' ? { data: { id: 'q1' }, error: null } : { data: [], error: null }
    const user = userEvent.setup()
    renderWithProviders(<Quotes />)

    await user.click(screen.getByRole('button', { name: 'SAVE & PDF' }))

    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('saves once when tapped twice while the insert is pending, and shows Saving…', async () => {
    let release: (v: { data: unknown; error: null }) => void = () => {}
    const pending = new Promise<{ data: unknown; error: null }>((r) => (release = r))
    fakeApi.respond = ((op: FakeOp) =>
      op.table === 'quotes' ? pending : { data: [], error: null }) as never
    const user = userEvent.setup()
    renderWithProviders(<Quotes />)

    await user.click(screen.getByRole('button', { name: 'SAVE & PDF' }))
    const busy = await screen.findByRole('button', { name: 'Saving…' })
    expect(busy).toBeDisabled()
    await user.click(busy)
    await user.click(busy)

    expect(quoteInserts()).toHaveLength(1)
    release({ data: { id: 'q1' }, error: null })
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'SAVE & PDF' })).toBeEnabled()
    expect(quoteInserts()).toHaveLength(1)
  })
})
