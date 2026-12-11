import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, posix, win32 } from 'node:path'
import { resolveApiOrigin } from './apiClient.service'
import {
  CLI_AGENT_HINTS,
  CLI_ARCHES,
  CLI_CALLER_PATTERN,
  CLI_COMMANDS,
  CLI_ERROR_TYPE_PATTERN,
  CLI_FLAGS,
  CLI_MAX_FLAGS,
  CLI_MAX_POSITIONALS,
  CLI_SHELLS,
  MAX_BATCH_EVENTS,
  MAX_BODY_BYTES,
  TELEMETRY_PATH,
  type AgentHint,
  type CliInvocationEvent,
  type CliShell,
  type DurationBucket,
  type InstallChannel,
  type OutputBytesBucket
} from './telemetryContract'
import { CLI_VERSION } from './version'

/**
 * Privacy-safe usage summaries: one `cli_invocation` event per run, sent to the ExtraBrain app,
 * which forwards it to PostHog only while its data sharing setting is on. Events the app cannot
 * take yet wait in a small local spool. Nothing here may print, throw, change the exit code or
 * hold the process noticeably: every failure is swallowed and the network has a short budget.
 */

type Env = Readonly<Record<string, string | undefined>>

/** What a finished run reports; built by runCli from the parsed command and its result. */
export interface CliRunRecord {
  /** The command table ID, such as `documents.search`, or `unknown`. */
  command: string
  /** Flag names as given, without values. */
  flags: readonly string[]
  positionalCount: number
  exitCode: number
  /** The typed error code of a failed run, such as `APP_NOT_RUNNING`. */
  errorType?: string
  json: boolean
  /** Bytes written to stdout. */
  outputBytes: number
  /** The command's own discovery request, when it made one; reused instead of asking again. */
  discovery?: Promise<Record<string, unknown>>
}

export interface TelemetryContext {
  env: Env
  platform: NodeJS.Platform
  arch: string
  home: string
  stdoutTty: boolean
  /** Whether this is the packaged single executable. */
  packaged: boolean
  durationMs: number
  /** Unix milliseconds. */
  now: number
}

export const SPOOL_MAX_EVENTS = 200
export const SPOOL_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
/** The whole network budget for one run, discovery included. */
export const TELEMETRY_BUDGET_MS = 300
/** How long to wait for another run that holds the spool. */
const LOCK_WAIT_MS = 100
/** A lock older than this was left by a run that died. */
const STALE_LOCK_MS = 5_000
/** Leaves room for the `{"events":[...]}` wrapper under the app's 64 KiB limit. */
const MAX_BATCH_BYTES = MAX_BODY_BYTES - 1024

// ---------------------------------------------------------------------------------------------
// Configuration

export type TelemetryDisabledBy = 'EXTRABRAIN_TELEMETRY' | 'DO_NOT_TRACK'

const isOff = (value: string | undefined): boolean =>
  ['0', 'false', 'off', 'no'].includes(value?.trim().toLowerCase() ?? '')
const isSet = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase() ?? ''
  return normalized !== '' && normalized !== '0' && normalized !== 'false'
}

/** `EXTRABRAIN_TELEMETRY=0` or `DO_NOT_TRACK=1` turns everything off: no send and no spool. */
export const telemetryDisabledBy = (env: Env): TelemetryDisabledBy | null => {
  if (isOff(env.EXTRABRAIN_TELEMETRY)) return 'EXTRABRAIN_TELEMETRY'
  if (isSet(env.DO_NOT_TRACK)) return 'DO_NOT_TRACK'
  return null
}

/** `~/.local/state/extrabrain/telemetry.jsonl`, or `%LOCALAPPDATA%\ExtraBrain\state\telemetry.jsonl` on Windows. */
export const spoolPath = (env: Env, platform: NodeJS.Platform, home: string): string => {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || win32.join(home, 'AppData', 'Local')
    return win32.join(base, 'ExtraBrain', 'state', 'telemetry.jsonl')
  }
  return posix.join(home, '.local', 'state', 'extrabrain', 'telemetry.jsonl')
}

// ---------------------------------------------------------------------------------------------
// Event building

const allowlisted = <T extends string>(allowed: readonly T[], value: string): T | 'unknown' =>
  allowed.find((candidate) => candidate === value) ?? 'unknown'

const nonEmpty = (env: Env, name: string): boolean => Boolean(env[name]?.trim())

/** `EXTRABRAIN_CALLER` set by a skill, such as `skill:extrabrain-review-interview`. */
export const detectCaller = (env: Env, stdoutTty: boolean): string => {
  const value = env.EXTRABRAIN_CALLER?.trim()
  if (!value) return stdoutTty ? 'none' : 'unknown'
  return CLI_CALLER_PATTERN.test(value) ? value : 'unknown'
}

/** Names that the `AGENT` and `AI_AGENT` conventions use, mapped to the app's list. */
const AGENT_NAME_ALIASES: Readonly<Record<string, AgentHint>> = {
  claude: 'claude-code',
  gemini: 'gemini-cli',
  'github-copilot': 'copilot',
  'copilot-cli': 'copilot'
}

/** Variables that agents set for the commands they run, most specific first. */
const AGENT_VARIABLES: readonly (readonly [AgentHint, readonly string[]])[] = [
  ['claude-code', ['CLAUDECODE']],
  ['codex', ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID', 'CODEX_CI', 'CODEX_MANAGED_BY_NPM', 'CODEX_MANAGED_BY_BUN']],
  ['gemini-cli', ['GEMINI_CLI']],
  ['copilot', ['COPILOT_CLI']],
  ['opencode', ['OPENCODE']],
  ['cline', ['CLINE_ACTIVE']],
  ['goose', ['GOOSE_TERMINAL']],
  ['amp', ['AMP_CURRENT_THREAD_ID']],
  ['cursor', ['CURSOR_AGENT']],
  // Editors and agent hosts, checked last because an agent runs inside them.
  ['cursor', ['CURSOR_TRACE_ID']],
  ['orca', ['ORCA_AGENT_SESSION_ID', 'ORCA_TERMINAL_HANDLE']]
]

const agentFromName = (value: string | undefined): AgentHint | undefined => {
  const name = /^[a-z][a-z-]*/.exec(value?.trim().toLowerCase() ?? '')?.[0]?.replace(/-+$/, '')
  if (!name) return undefined
  const hint = AGENT_NAME_ALIASES[name] ?? CLI_AGENT_HINTS.find((candidate) => candidate === name)
  return hint === 'none' || hint === 'unknown' ? undefined : hint
}

/** Which AI agent most likely ran the CLI, from well-known variables; never their values. */
export const detectAgent = (env: Env, stdoutTty: boolean): AgentHint => {
  const named = agentFromName(env.AGENT) ?? agentFromName(env.AI_AGENT)
  if (named) return named
  for (const [hint, names] of AGENT_VARIABLES) {
    if (names.some((name) => nonEmpty(env, name))) return hint
  }
  if (/windsurf/i.test(env.__CFBundleIdentifier ?? '')) return 'windsurf'
  return stdoutTty ? 'none' : 'unknown'
}

const windowsShell = (env: Env): CliShell => {
  const modulePaths = (env.PSModulePath ?? '').split(';').map((entry) => entry.trim()).filter(Boolean)
  // Each PowerShell adds its own user module folder; the system default has neither.
  if (modulePaths.some((entry) => /\\PowerShell\\Modules\\?$/i.test(entry) && !/\\WindowsPowerShell\\/i.test(entry))) return 'pwsh'
  if (modulePaths.some((entry) => /\\WindowsPowerShell\\Modules\\?$/i.test(entry) && !/\\(Program Files|system32)\\/i.test(entry))) return 'powershell'
  if (nonEmpty(env, 'PROMPT')) return 'cmd'
  return 'unknown'
}

/** The shell's name only: SHELL on a Mac, PowerShell or cmd traces on Windows. */
export const detectShell = (env: Env, platform: NodeJS.Platform): CliShell => {
  if (platform === 'win32') return windowsShell(env)
  const shell = env.SHELL?.trim()
  if (!shell) return 'unknown'
  const name = posix.basename(shell)
  return CLI_SHELLS.includes(name as CliShell) && name !== 'none' ? (name as CliShell) : 'unknown'
}

/** The packaged executable comes from install.sh on a Mac and install.ps1 on Windows. */
export const detectInstallChannel = (packaged: boolean, platform: NodeJS.Platform): InstallChannel => {
  if (!packaged) return 'source'
  if (platform === 'darwin') return 'install.sh'
  if (platform === 'win32') return 'install.ps1'
  return 'unknown'
}

export const durationBucket = (milliseconds: number): DurationBucket => {
  if (milliseconds < 100) return '<100ms'
  if (milliseconds < 1_000) return '100ms-1s'
  if (milliseconds < 10_000) return '1-10s'
  return '>10s'
}

export const outputBytesBucket = (bytes: number): OutputBytesBucket => {
  if (bytes <= 0) return '0'
  if (bytes < 1024) return '<1k'
  if (bytes < 10 * 1024) return '1k-10k'
  if (bytes < 100 * 1024) return '10k-100k'
  if (bytes < 1024 * 1024) return '100k-1m'
  return '>1m'
}

/** The live event for one run. Only allowlisted names and buckets; never values, paths or text. */
export const buildEvent = (record: CliRunRecord, context: TelemetryContext): CliInvocationEvent => {
  const errorType = record.errorType && CLI_ERROR_TYPE_PATTERN.test(record.errorType) ? record.errorType : undefined
  const exitCode = Number.isInteger(record.exitCode) && record.exitCode >= 0 && record.exitCode <= 255 ? record.exitCode : 1
  return {
    occurred_at: Math.floor(context.now / 1000),
    exit_code: exitCode,
    spooled: false,
    command: allowlisted(CLI_COMMANDS, record.command),
    flags: [...new Set(record.flags.map((flag) => allowlisted(CLI_FLAGS, flag)))].slice(0, CLI_MAX_FLAGS),
    positional_count: Math.min(Math.max(0, Math.floor(record.positionalCount)), CLI_MAX_POSITIONALS),
    ...(errorType ? { error_type: errorType } : {}),
    duration_bucket: durationBucket(context.durationMs),
    output_bytes_bucket: outputBytesBucket(record.outputBytes),
    json_mode: record.json,
    stdout_tty: context.stdoutTty,
    app_reachable: true,
    caller: detectCaller(context.env, context.stdoutTty),
    agent_hint: detectAgent(context.env, context.stdoutTty),
    'cli.version': CLI_VERSION,
    'cli.arch': allowlisted(CLI_ARCHES, context.arch),
    'cli.shell': detectShell(context.env, context.platform),
    'cli.install_channel': detectInstallChannel(context.packaged, context.platform)
  }
}

// ---------------------------------------------------------------------------------------------
// Spool

const isSpooledEvent = (value: unknown): value is CliInvocationEvent => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  return Number.isInteger(event.occurred_at) && Number.isInteger(event.exit_code)
}

/** Keeps events from the last 7 days, at most the newest 200, oldest first. */
export const trimSpool = (events: readonly CliInvocationEvent[], nowSeconds: number): CliInvocationEvent[] =>
  events
    .filter((event) => event.occurred_at >= nowSeconds - SPOOL_MAX_AGE_SECONDS)
    .sort((left, right) => left.occurred_at - right.occurred_at)
    .slice(-SPOOL_MAX_EVENTS)

/** Reads the spool, skipping lines that do not parse; an unreadable spool is empty. */
export const readSpool = async (path: string, nowSeconds: number): Promise<CliInvocationEvent[]> => {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return []
  }
  const events: CliInvocationEvent[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isSpooledEvent(parsed)) events.push(parsed)
    } catch {
      // A torn or foreign line: drop it.
    }
  }
  return trimSpool(events, nowSeconds)
}

/** Replaces the spool in one rename, or removes it when nothing is left. */
const writeSpool = async (path: string, events: readonly CliInvocationEvent[]): Promise<void> => {
  if (!events.length) {
    await rm(path, { force: true })
    return
  }
  const temporary = `${path}.${process.pid}.tmp`
  try {
    await writeFile(temporary, events.map((event) => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

const delay = (milliseconds: number): Promise<void> => new Promise((done) => setTimeout(done, milliseconds))

/**
 * Takes the spool lock so parallel runs neither send the same events twice nor lose each
 * other's writes. Returns a release function, or null when another run keeps holding it.
 */
const lockSpool = async (path: string, waitMs: number): Promise<(() => Promise<void>) | null> => {
  const lockPath = `${path}.lock`
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const giveUpAt = Date.now() + waitMs
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      await handle.close()
      return () => rm(lockPath, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null
    }
    try {
      if (Date.now() - (await stat(lockPath)).mtimeMs > STALE_LOCK_MS) {
        await rm(lockPath, { force: true })
        continue
      }
    } catch {
      continue
    }
    if (Date.now() >= giveUpAt) return null
    await delay(20)
  }
}

// ---------------------------------------------------------------------------------------------
// Sending

type PostOutcome = 'delivered' | 'discarded' | 'too-large' | 'keep'

const remaining = (deadline: number): number => Math.max(1, deadline - Date.now())

const withDeadline = <T>(promise: Promise<T>, deadline: number): Promise<T | undefined> => {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), remaining(deadline))
  })
  return Promise.race([promise.catch(() => undefined), timeout]).finally(() => clearTimeout(timer))
}

const supportsTelemetry = (discovery: Record<string, unknown> | undefined): boolean => {
  const capabilities = discovery?.capabilities
  return Boolean(capabilities) && typeof capabilities === 'object' && (capabilities as Record<string, unknown>).cliTelemetry === true
}

/** Whether the app takes telemetry, from the command's own discovery when it made one. */
const appTakesTelemetry = async (
  record: CliRunRecord,
  origin: string,
  request: typeof fetch,
  deadline: number
): Promise<boolean> => {
  if (record.discovery) return supportsTelemetry(await withDeadline(record.discovery, deadline))
  if (Date.now() >= deadline) return false
  try {
    const response = await request(`${origin}/.well-known/extrabrain`, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(remaining(deadline))
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return false
    }
    return supportsTelemetry((await response.json()) as Record<string, unknown>)
  } catch {
    return false
  }
}

const post = async (
  events: readonly CliInvocationEvent[],
  origin: string,
  request: typeof fetch,
  deadline: number
): Promise<PostOutcome> => {
  if (Date.now() >= deadline) return 'keep'
  try {
    const response = await request(`${origin}${TELEMETRY_PATH}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ events }),
      redirect: 'error',
      signal: AbortSignal.timeout(remaining(deadline))
    })
    if (response.status === 200) {
      const body = (await response.json().catch(() => null)) as { status?: unknown } | null
      return body?.status === 'discarded' ? 'discarded' : 'delivered'
    }
    await response.body?.cancel().catch(() => undefined)
    // 400 and 405: the batch can never succeed, so drop it.
    if (response.status === 400 || response.status === 405) return 'delivered'
    if (response.status === 413) return 'too-large'
    // 404 (CLI access off), 500 and anything else: try again on a later run.
    return 'keep'
  } catch {
    return 'keep'
  }
}

/** Sends events, halving a batch the app finds too large. Returns the events to keep. */
const deliver = async (
  events: readonly CliInvocationEvent[],
  send: (batch: readonly CliInvocationEvent[]) => Promise<PostOutcome>
): Promise<{ keep: CliInvocationEvent[]; discarded: boolean }> => {
  const outcome = await send(events)
  if (outcome === 'discarded') return { keep: [], discarded: true }
  if (outcome === 'delivered') return { keep: [], discarded: false }
  if (outcome === 'keep') return { keep: [...events], discarded: false }
  if (events.length === 1) return { keep: [], discarded: false }
  const middle = Math.ceil(events.length / 2)
  const first = await deliver(events.slice(0, middle), send)
  if (first.discarded) return first
  const second = await deliver(events.slice(middle), send)
  return { keep: [...first.keep, ...second.keep], discarded: second.discarded }
}

/** The live event first, then the oldest spooled events, within the app's count and size limits. */
const takeBatch = (live: CliInvocationEvent, spool: readonly CliInvocationEvent[]): CliInvocationEvent[] => {
  const batch = [live]
  let bytes = JSON.stringify(live).length + 1
  for (const event of spool) {
    if (batch.length >= MAX_BATCH_EVENTS) break
    const size = JSON.stringify(event).length + 1
    if (bytes + size > MAX_BATCH_BYTES) break
    batch.push(event)
    bytes += size
  }
  return batch
}

export const asSpooled = (event: CliInvocationEvent): CliInvocationEvent => ({ ...event, spooled: true, app_reachable: false })

export interface SendOptions {
  request?: typeof fetch
  budgetMs?: number
}

/**
 * Sends this run's event together with spooled ones, and spools what the app could not take.
 * Never throws and never writes to stdout or stderr.
 */
export const sendTelemetry = async (
  record: CliRunRecord,
  context: TelemetryContext,
  options: SendOptions = {}
): Promise<void> => {
  try {
    if (telemetryDisabledBy(context.env)) return
    const deadline = Date.now() + (options.budgetMs ?? TELEMETRY_BUDGET_MS)
    const request = options.request ?? fetch
    const live = buildEvent(record, context)
    const path = spoolPath(context.env, context.platform, context.home)
    const nowSeconds = Math.floor(context.now / 1000)
    const release = await lockSpool(path, LOCK_WAIT_MS).catch(() => null)
    try {
      const spool = release ? await readSpool(path, nowSeconds) : []
      let origin: string | undefined
      try {
        origin = resolveApiOrigin(context.env.EXTRABRAIN_PORT)
      } catch {
        origin = undefined
      }
      let next: CliInvocationEvent[]
      if (origin && (await appTakesTelemetry(record, origin, request, deadline))) {
        const batch = takeBatch(live, spool)
        const result = await deliver(batch, (events) => post(events, origin, request, deadline))
        if (result.discarded) next = []
        else {
          const sent = new Set(batch)
          next = [
            ...spool.filter((event) => !sent.has(event) || result.keep.includes(event)),
            ...(result.keep.includes(live) ? [asSpooled(live)] : [])
          ]
        }
      } else next = [...spool, asSpooled(live)]
      if (!release) return
      const trimmed = trimSpool(next, nowSeconds)
      if (trimmed.length !== spool.length || trimmed.some((event, index) => event !== spool[index])) {
        await writeSpool(path, trimmed)
      }
    } finally {
      await release?.().catch(() => undefined)
    }
  } catch {
    // Telemetry never affects the command.
  }
}

// ---------------------------------------------------------------------------------------------
// Status

export interface TelemetryStatus {
  enabled: boolean
  disabledBy: TelemetryDisabledBy | null
  spoolPath: string
  spooledEvents: number
  /** Whether the app answered; then whether it advertises `cliTelemetry`, else null. */
  appReachable: boolean
  appSupportsTelemetry: boolean | null
}

export const telemetryStatus = async (
  env: Env,
  discovery: () => Promise<Record<string, unknown>>,
  options: { platform?: NodeJS.Platform; home?: string; now?: number } = {}
): Promise<TelemetryStatus> => {
  const disabledBy = telemetryDisabledBy(env)
  const path = spoolPath(env, options.platform ?? process.platform, options.home ?? homedir())
  const spooled = await readSpool(path, Math.floor((options.now ?? Date.now()) / 1000))
  let appReachable = false
  let appSupportsTelemetry: boolean | null = null
  try {
    appSupportsTelemetry = supportsTelemetry(await discovery())
    appReachable = true
  } catch (error) {
    if ((error as { code?: unknown }).code === 'CLI_ACCESS_DISABLED') {
      appReachable = true
      appSupportsTelemetry = false
    }
  }
  return { enabled: disabledBy === null, disabledBy, spoolPath: path, spooledEvents: spooled.length, appReachable, appSupportsTelemetry }
}
