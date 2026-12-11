import { DocumentApiClient } from '../src/apiClient.service'
import { credentialStore } from '../src/credentialStore'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { removeReplacedExecutables } from '../src/update'

removeReplacedExecutables()

/**
 * A reader that stops early (`extrabrain ... | head`) closes the pipe. That is not a CLI
 * failure: drop further output quietly and let the command finish, so the process still exits
 * with the command's own code instead of a stack trace or a premature 0.
 */
// macOS gives child processes socket pairs, which report a closed reader as ENOTCONN.
const isClosedOutput = (error: unknown): boolean =>
  ['EPIPE', 'ENOTCONN', 'ERR_STREAM_DESTROYED'].includes((error as NodeJS.ErrnoException | null)?.code ?? '')
const closed = new Set<NodeJS.WriteStream>()
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error) => {
    if (!isClosedOutput(error)) throw error
    closed.add(stream)
  })
}
const writeLine = (stream: NodeJS.WriteStream, message: string): void => {
  if (closed.has(stream) || stream.destroyed) return
  try {
    stream.write(`${message}\n`)
  } catch (error) {
    if (!isClosedOutput(error)) throw error
    closed.add(stream)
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
