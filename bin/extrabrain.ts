import { DocumentApiClient } from '../src/apiClient.service'
import { credentialStore } from '../src/credentialStore'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'

/**
 * A reader that stops early (`extrabrain ... | head`) closes the pipe. That is not a CLI
 * failure, so exit quietly with the command's own code instead of printing a stack trace.
 */
const isBrokenPipe = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'EPIPE'
const exitQuietly = (): never => process.exit(process.exitCode ?? 0)
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error) => {
    if (isBrokenPipe(error)) exitQuietly()
    throw error
  })
}
const writeLine = (stream: NodeJS.WriteStream, message: string): void => {
  try {
    stream.write(`${message}\n`)
  } catch (error) {
    if (isBrokenPipe(error)) exitQuietly()
    throw error
  }
}

void runCli(process.argv.slice(2), {
  apiFactory: (credential) => new DocumentApiClient(credential),
  credentialStore,
  output: {
    error: (message) => writeLine(process.stderr, message),
    write: (message) => writeLine(process.stdout, message)
  },
  resumeStore: new ResumeStore()
}).then((code) => {
  process.exitCode = code
})
