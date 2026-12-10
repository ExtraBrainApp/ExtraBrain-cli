import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

/** Builds the bundle the compiled-CLI tests run, unless they test a given executable. */
export default async function setup(): Promise<void> {
  if (process.env.EXTRABRAIN_TEST_CLI) return
  await promisify(execFile)(process.execPath, ['scripts/build-bundle.mjs'])
}
