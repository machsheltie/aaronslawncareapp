import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { installMemoryGuard } from './memoryGuard'

installMemoryGuard()

afterEach(() => {
  cleanup()
})
