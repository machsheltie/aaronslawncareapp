import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') }
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    clearMocks: true,
    mockReset: true,
    restoreMocks: true,
    // vitest 2: --maxWorkers=2 conflicts with the default min unless pinned
    minWorkers: 1,
    maxWorkers: 2,
    pool: 'forks',
    // The user's rule for Node test runners: cap each worker's heap.
    poolOptions: {
      forks: { execArgv: ['--max-old-space-size=1536'] }
    }
  }
})
