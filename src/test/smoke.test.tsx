import { describe, it, expect, vi } from 'vitest'

vi.mock('@/components/providers/AuthProvider', () => ({
  useAuth: () => ({ user: null, loading: false }),
}))

import Login from '@/pages/Login'
import { screen } from '@testing-library/react'
import { renderWithProviders } from './render'

describe('component test harness', () => {
  it('renders the Login page in jsdom', () => {
    renderWithProviders(<Login />, { route: '/login' })
    expect(screen.getByRole('button', { name: 'Sign In' })).toBeInTheDocument()
  })
})
