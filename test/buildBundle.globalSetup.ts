import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    testBundle: string
  }
}

/**
 * Builds the bundle the compiled-CLI tests run once, into a private temporary folder.
 * It never touches dist/, which may hold a packaged executable another step is testing.
 */
export default async function setup(project: TestProject): Promise<(() => Promise<void>) | void> {
  if (process.env.EXTRABRAIN_TEST_CLI) return
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-cli-test-bundle-'))
  await promisify(execFile)(process.execPath, ['scripts/build-bundle.mjs', '--out-dir', directory])
  project.provide('testBundle', join(directory, 'extrabrain.cjs'))
  return () => rm(directory, { recursive: true, force: true })
}
