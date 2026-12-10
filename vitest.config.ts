import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Builds dist/extrabrain.cjs once for every compiled-CLI test file. Building per file
    // races: the build empties dist/ while another file's CLI is still running.
    globalSetup: ['test/buildBundle.globalSetup.ts']
  }
})
