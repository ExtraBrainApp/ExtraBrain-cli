import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { CliApiError } from './apiClient.service'

export type AppProcessState = 'running' | 'notRunning' | 'unknown'

export interface ProbeResult {
  /** The exit status, or null when the probe could not start or was stopped. */
  status: number | null
  stdout: string
}

export type Probe = (file: string, args: string[]) => Promise<ProbeResult>

/** pgrep takes about 10 ms and tasklist about 100 ms; past this the answer is "unknown". */
const PROBE_TIMEOUT_MS = 1000

const runProbe: Probe = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (!error) return resolve({ status: 0, stdout })
      resolve({ status: typeof error.code === 'number' && !error.killed ? error.code : null, stdout: stdout ?? '' })
    })
  })

// The Store app runs as app\extrabrain.exe, the same image name as the CLI, so match its package.
const WINDOWS_APP_PACKAGE = /"ExtraBrain\.ExtraBrain_[^"]*"\s*$/im

/**
 * Says whether the ExtraBrain app is running, without prompting and by absolute tool paths,
 * because agent harnesses can run the CLI with an empty PATH.
 */
export const detectAppProcess = async (
  platform: NodeJS.Platform = process.platform,
  probe: Probe = runProbe,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<AppProcessState> => {
  if (platform === 'darwin') {
    const { status } = await probe('/usr/bin/pgrep', ['-x', 'ExtraBrain'])
    if (status === 0) return 'running'
    return status === 1 ? 'notRunning' : 'unknown'
  }
  if (platform === 'win32') {
    const root = env.SystemRoot || env.windir || 'C:\\Windows'
    const { status, stdout } = await probe(win32.join(root, 'System32', 'tasklist.exe'), ['/apps', '/fo', 'csv', '/nh'])
    if (status !== 0) return 'unknown'
    return WINDOWS_APP_PACKAGE.test(stdout) ? 'running' : 'notRunning'
  }
  return 'unknown'
}

/**
 * A refused connection means nothing listens on the port. The app starts no listener while CLI
 * access is off, so whether its process runs tells "app closed" from "CLI access off". When the
 * check cannot decide, the original error stands.
 */
export const diagnoseRefusedConnection = async (
  error: unknown,
  detect: () => Promise<AppProcessState>
): Promise<unknown> => {
  if (!(error instanceof CliApiError) || error.code !== 'CONNECTION_REFUSED') return error
  const state = await detect().catch((): AppProcessState => 'unknown')
  if (state === 'notRunning') return new CliApiError('APP_NOT_RUNNING', 'ExtraBrain is not running.', null, error.details)
  if (state === 'running') return new CliApiError('CLI_ACCESS_DISABLED', 'ExtraBrain is open, but CLI access is off.', null, error.details)
  return error
}
