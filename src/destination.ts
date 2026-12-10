import { lstat } from 'node:fs/promises'
import { usageError } from './cliError'

/** Fails before any request when an export destination already exists; exports never overwrite. */
export const assertDestinationAvailable = async (path: string): Promise<void> => {
  try {
    await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw usageError('INVALID_FILE', `Cannot use ${path} as an export destination (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`)
  }
  throw usageError('DESTINATION_EXISTS', `Destination already exists: ${path}`, {
    hint: 'Choose a new --output path; exports never overwrite existing files.',
    details: { output: path }
  })
}
