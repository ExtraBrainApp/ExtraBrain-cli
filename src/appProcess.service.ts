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
// Release, beta and Mac App Store builds run as ExtraBrain; `npm run build:v2:mac:dev` as ExtraBrain Dev.
const MAC_APP_NAMES = new Set(['ExtraBrain', 'ExtraBrain Dev'])
// An unpackaged app (`electron .`) runs as Electron and cannot be told apart from other Electron apps.
const MAC_PROBE_PATTERN = 'ExtraBrain|ExtraBrain Dev|Electron'
// The non-Store Windows build (NSIS) is extrabrain.exe like the CLI, and an unpackaged one is electron.exe.
const WINDOWS_AMBIGUOUS_IMAGES = new Set(['extrabrain.exe', 'electron.exe'])

const detectMac = async (probe: Probe): Promise<AppProcessState> => {
  const { status, stdout } = await probe('/usr/bin/pgrep', ['-lx', MAC_PROBE_PATTERN])
  if (status === 1) return 'notRunning'
  if (status !== 0) return 'unknown'
  const names = stdout.split('\n').map((line) => line.trim().replace(/^\d+\s+/, '')).filter(Boolean)
  return names.some((name) => MAC_APP_NAMES.has(name)) ? 'running' : 'unknown'
}

const detectWindows = async (
  probe: Probe,
  env: Readonly<Record<string, string | undefined>>,
  ownPid: number
): Promise<AppProcessState> => {
  const tasklist = win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'tasklist.exe')
  // Filtered listings are much faster than a full one, and all three run at once.
  const [apps, ...images] = await Promise.all([
    probe(tasklist, ['/apps', '/fo', 'csv', '/nh']),
    ...[...WINDOWS_AMBIGUOUS_IMAGES].map((image) => probe(tasklist, ['/fo', 'csv', '/nh', '/fi', `imagename eq ${image}`]))
  ])
  if (apps!.status !== 0) return 'unknown'
  if (WINDOWS_APP_PACKAGE.test(apps!.stdout)) return 'running'
  // Without a path per process, another extrabrain.exe may be the non-Store app or just another
  // CLI call, so only "none at all" proves the app is closed.
  if (images.some((listing) => listing.status !== 0)) return 'unknown'
  const others = images.flatMap((listing) => listing.stdout.split(/\r?\n/)).some((line) => {
    const match = /^"([^"]+)","(\d+)"/.exec(line.trim())
    return match !== null && WINDOWS_AMBIGUOUS_IMAGES.has(match[1]!.toLowerCase()) && Number(match[2]) !== ownPid
  })
  return others ? 'unknown' : 'notRunning'
}

/**
 * Says whether the ExtraBrain app is running, without prompting and by absolute tool paths,
 * because agent harnesses can run the CLI with an empty PATH. It answers "notRunning" only when
 * no process could be the app, so the agent never asks the user to open an app that is open.
 */
export const detectAppProcess = async (
  platform: NodeJS.Platform = process.platform,
  probe: Probe = runProbe,
  env: Readonly<Record<string, string | undefined>> = process.env,
  ownPid: number = process.pid
): Promise<AppProcessState> => {
  if (platform === 'darwin') return detectMac(probe)
  if (platform === 'win32') return detectWindows(probe, env, ownPid)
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
