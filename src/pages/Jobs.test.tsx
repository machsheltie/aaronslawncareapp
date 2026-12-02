// alc-nrs: the Recurring Schedules page is only reachable through a link, because the installed
// app has no address bar.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import { fakeApi } from '@/test/fakeApi'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: (await import('@/test/fakeApi')).fakeApi.api,
}))

import Jobs from './Jobs'
import { renderWithProviders } from '@/test/render'

describe('Jobs', () => {
  beforeEach(() => {
    fakeApi.reset()
  })

  it('links to the Recurring schedules page', async () => {
    renderWithProviders(<Jobs />, { route: '/jobs' })

    const link = await screen.findByRole('link', { name: 'Recurring schedules' })
    expect(link).toHaveAttribute('href', '/schedules')
  })
})
