import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Builds the test bundle once, outside dist/, for every compiled-CLI test file. Building per file
    // races (the build empties its folder while another file's CLI runs), and dist/ may hold a packaged executable under test.
    globalSetup: ['test/buildBundle.globalSetup.ts'],
    // CLI runs that tests start never send usage data or write a spool in the real home folder.
    // Usage data tests pass their own environment.
    env: { EXTRABRAIN_TELEMETRY: '0' }
  }
})
