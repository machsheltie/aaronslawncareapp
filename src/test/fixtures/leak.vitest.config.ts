import { defineConfig } from 'vitest/config'
import base from '../../../vitest.config'

// The same config and setup as the real suite, pointed at the leak fixture only
// (mergeConfig would concatenate the include lists and run the whole suite).
export default defineConfig({
  ...base,
  test: { ...base.test, include: ['src/test/fixtures/leak.fixture.ts'], environmentMatchGlobs: [] },
})
