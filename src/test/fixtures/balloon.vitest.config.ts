import { defineConfig } from 'vitest/config'
import base from '../../../vitest.config'

export default defineConfig({
  ...base,
  test: { ...base.test, include: ['src/test/fixtures/balloon.fixture.ts'], environmentMatchGlobs: [], testTimeout: 60_000 },
})
