import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import manifest from '../package.json'
import { CliApiError, type DocumentApiClient } from '../src/apiClient.service'
import { COMMANDS, GLOBAL_FLAGS } from '../src/commandTable'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import {
  asSpooled,
  buildEvent,
  detectAgent,
  detectCaller,
  detectInstallChannel,
  detectShell,
  durationBucket,
  outputBytesBucket,
  readSpool,
  sendTelemetry,
  spoolPath,
  telemetryDisabledBy,
  trimSpool,
  SPOOL_MAX_AGE_SECONDS,
  type CliRunRecord,
  type TelemetryContext
} from '../src/telemetry.service'
import { CLI_COMMANDS, CLI_FLAGS, type CliInvocationEvent } from '../src/telemetryContract'
import type { CliDependencies, CliResult } from '../src/types'

const NOW = 1_800_000_000_000
const NOW_SECONDS = NOW / 1000
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const temporaryHome = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-telemetry-'))
  temporaryDirectories.push(directory)
  return directory
}

const context = (overrides: Partial<TelemetryContext> = {}): TelemetryContext => ({
  env: {},
  platform: 'darwin',
  arch: 'arm64',
  home: '/Users/someone',
  stdoutTty: false,
  packaged: true,
  durationMs: 42,
  now: NOW,
  ...overrides
})

const record = (overrides: Partial<CliRunRecord> = {}): CliRunRecord => ({
  command: 'documents.search',
  flags: ['json', 'limit'],
  positionalCount: 1,
  exitCode: 0,
  json: true,
  outputBytes: 2048,
  ...overrides
})

describe('event building', () => {
  it('builds every field from the run and the environment', () => {
    const event = buildEvent(
      record({ exitCode: 3, errorType: 'APP_NOT_RUNNING' }),
      context({ env: { SHELL: '/bin/zsh', CLAUDECODE: '1', EXTRABRAIN_CALLER: 'skill:extrabrain-review-interview' } })
    )
    expect(event).toEqual({
      occurred_at: NOW_SECONDS,
      exit_code: 3,
      spooled: false,
      command: 'documents.search',
      flags: ['json', 'limit'],
      positional_count: 1,
      error_type: 'APP_NOT_RUNNING',
      duration_bucket: '<100ms',
      output_bytes_bucket: '1k-10k',
      json_mode: true,
      stdout_tty: false,
      app_reachable: true,
      caller: 'skill:extrabrain-review-interview',
      agent_hint: 'claude-code',
      'cli.version': manifest.version,
      'cli.arch': 'arm64',
      'cli.shell': 'zsh',
      'cli.install_channel': 'install.sh'
    })
  })

  it('never carries values, paths or message text', () => {
    const event = buildEvent(
      record({ command: '/Users/someone/secret.pdf', flags: ['json', 'secret-flag', 'secret-flag', 'limit'], errorType: 'Document was not found' }),
      context({ env: { PWD: '/Users/someone/private' } })
    )
    expect(event.command).toBe('unknown')
    expect(event.flags).toEqual(['json', 'unknown', 'limit'])
    expect(event).not.toHaveProperty('error_type')
    expect(JSON.stringify(event)).not.toMatch(/someone|secret|private|not found/)
  })

  it('caps flags and positional counts and keeps exit codes in range', () => {
    const flags = CLI_FLAGS.slice(0, 40)
    const event = buildEvent(record({ flags, positionalCount: 50_000, exitCode: 300 }), context())
    expect(event.flags).toHaveLength(32)
    expect(event.positional_count).toBe(10_000)
    expect(event.exit_code).toBe(1)
  })

  it('buckets duration and output size', () => {
    expect([0, 99, 100, 999, 1000, 9999, 10_000].map(durationBucket)).toEqual(['<100ms', '<100ms', '100ms-1s', '100ms-1s', '1-10s', '1-10s', '>10s'])
    expect([0, 1, 1023, 1024, 10_239, 10_240, 102_400, 1_048_575, 1_048_576].map(outputBytesBucket)).toEqual(
      ['0', '<1k', '<1k', '1k-10k', '1k-10k', '10k-100k', '100k-1m', '100k-1m', '>1m']
    )
  })

  it('maps the architecture and install channel', () => {
    expect(buildEvent(record(), context({ arch: 'x64' }))['cli.arch']).toBe('x64')
    expect(buildEvent(record(), context({ arch: 'riscv64' }))['cli.arch']).toBe('unknown')
    expect(detectInstallChannel(true, 'darwin')).toBe('install.sh')
    expect(detectInstallChannel(true, 'win32')).toBe('install.ps1')
    expect(detectInstallChannel(true, 'linux')).toBe('unknown')
    expect(detectInstallChannel(false, 'darwin')).toBe('source')
  })
})

describe('caller and agent hint', () => {
  it('takes a valid EXTRABRAIN_CALLER and reports anything else as unknown', () => {
    expect(detectCaller({ EXTRABRAIN_CALLER: 'skill:extrabrain-review-interview' }, false)).toBe('skill:extrabrain-review-interview')
    expect(detectCaller({ EXTRABRAIN_CALLER: 'none' }, false)).toBe('none')
    expect(detectCaller({ EXTRABRAIN_CALLER: 'skill:Bad Name' }, true)).toBe('unknown')
    expect(detectCaller({ EXTRABRAIN_CALLER: `skill:${'a'.repeat(65)}` }, true)).toBe('unknown')
    expect(detectCaller({ EXTRABRAIN_CALLER: '/tmp/path' }, true)).toBe('unknown')
  })

  it('is none in a terminal and unknown otherwise when nothing is set', () => {
    expect(detectCaller({}, true)).toBe('none')
    expect(detectCaller({}, false)).toBe('unknown')
    expect(detectAgent({}, true)).toBe('none')
    expect(detectAgent({}, false)).toBe('unknown')
  })

  it.each([
    [{ CLAUDECODE: '1' }, 'claude-code'],
    [{ AI_AGENT: 'claude-code_2-1-345_agent' }, 'claude-code'],
    [{ AGENT: 'amp' }, 'amp'],
    [{ AGENT: 'goose' }, 'goose'],
    [{ AGENT: 'gemini' }, 'gemini-cli'],
    [{ CODEX_SANDBOX: 'seatbelt' }, 'codex'],
    [{ CODEX_THREAD_ID: 'x' }, 'codex'],
    [{ GEMINI_CLI: '1' }, 'gemini-cli'],
    [{ COPILOT_CLI: '1' }, 'copilot'],
    [{ OPENCODE: '1' }, 'opencode'],
    [{ CLINE_ACTIVE: 'true' }, 'cline'],
    [{ GOOSE_TERMINAL: '1' }, 'goose'],
    [{ AMP_CURRENT_THREAD_ID: 'T-1' }, 'amp'],
    [{ CURSOR_AGENT: '1' }, 'cursor'],
    [{ CURSOR_TRACE_ID: 'x' }, 'cursor'],
    [{ __CFBundleIdentifier: 'com.exafunction.windsurf' }, 'windsurf'],
    [{ ORCA_TERMINAL_HANDLE: 'x' }, 'orca'],
    // The agent wins over the editor or host it runs in.
    [{ ORCA_AGENT_SESSION_ID: 'x', CURSOR_TRACE_ID: 'y', CLAUDECODE: '1' }, 'claude-code'],
    [{ AGENT: 'some-new-agent' }, 'unknown'],
    [{ CLAUDECODE: '' }, 'unknown']
  ])('maps %o to %s', (env, expected) => {
    expect(detectAgent(env, false)).toBe(expected)
  })
})

describe('shell', () => {
  it('names the shell from SHELL on a Mac', () => {
    expect(detectShell({ SHELL: '/bin/zsh' }, 'darwin')).toBe('zsh')
    expect(detectShell({ SHELL: '/opt/homebrew/bin/fish' }, 'darwin')).toBe('fish')
    expect(detectShell({ SHELL: '/bin/csh' }, 'darwin')).toBe('unknown')
    expect(detectShell({}, 'darwin')).toBe('unknown')
  })

  it('tells PowerShell 7, Windows PowerShell and cmd apart on Windows', () => {
    const system = 'C:\\Program Files\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules'
    expect(detectShell({ PSModulePath: `C:\\Users\\a\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\Modules;c:\\program files\\powershell\\7\\Modules;${system}` }, 'win32')).toBe('pwsh')
    expect(detectShell({ PSModulePath: `C:\\Users\\a\\OneDrive\\Documents\\WindowsPowerShell\\Modules;${system}` }, 'win32')).toBe('powershell')
    expect(detectShell({ PSModulePath: system, PROMPT: '$P$G' }, 'win32')).toBe('cmd')
    expect(detectShell({ PSModulePath: system }, 'win32')).toBe('unknown')
  })
})

describe('opt-out and spool location', () => {
  it.each([
    [{}, null],
    [{ EXTRABRAIN_TELEMETRY: '1' }, null],
    [{ EXTRABRAIN_TELEMETRY: '0' }, 'EXTRABRAIN_TELEMETRY'],
    [{ EXTRABRAIN_TELEMETRY: 'false' }, 'EXTRABRAIN_TELEMETRY'],
    [{ EXTRABRAIN_TELEMETRY: 'OFF' }, 'EXTRABRAIN_TELEMETRY'],
    [{ DO_NOT_TRACK: '1' }, 'DO_NOT_TRACK'],
    [{ DO_NOT_TRACK: 'true' }, 'DO_NOT_TRACK'],
    [{ DO_NOT_TRACK: '0' }, null],
    [{ DO_NOT_TRACK: '' }, null]
  ])('%o disables telemetry by %s', (env, expected) => {
    expect(telemetryDisabledBy(env)).toBe(expected)
  })

  it('keeps the spool in the state folder on each platform', () => {
    expect(spoolPath({}, 'darwin', '/Users/a')).toBe('/Users/a/.local/state/extrabrain/telemetry.jsonl')
    expect(spoolPath({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32', 'C:\\Users\\a')).toBe('C:\\Users\\a\\AppData\\Local\\ExtraBrain\\state\\telemetry.jsonl')
    expect(spoolPath({}, 'win32', 'C:\\Users\\a')).toBe('C:\\Users\\a\\AppData\\Local\\ExtraBrain\\state\\telemetry.jsonl')
  })
})

const spooledEvent = (occurredAt: number, command = 'documents.list'): CliInvocationEvent =>
  asSpooled({ ...buildEvent(record({ command }), context()), occurred_at: occurredAt })

describe('spool trimming', () => {
  it('keeps the newest 200 events from the last 7 days, oldest first', () => {
    const tooOld = spooledEvent(NOW_SECONDS - SPOOL_MAX_AGE_SECONDS - 1)
    const events = Array.from({ length: 250 }, (_, index) => spooledEvent(NOW_SECONDS - 250 + index))
    const trimmed = trimSpool([...events.slice().reverse(), tooOld], NOW_SECONDS)
    expect(trimmed).toHaveLength(200)
    expect(trimmed[0]!.occurred_at).toBe(NOW_SECONDS - 200)
    expect(trimmed.at(-1)!.occurred_at).toBe(NOW_SECONDS - 1)
  })

  it('skips torn and foreign lines', async () => {
    const home = await temporaryHome()
    const path = spoolPath({}, 'darwin', home)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify(spooledEvent(NOW_SECONDS - 5))}\n{"occurred_at":\nnot json\n{"exit_code":1}\n`)
    expect(await readSpool(path, NOW_SECONDS)).toHaveLength(1)
  })
})

interface Exchange {
  method: string
  path: string
  events?: CliInvocationEvent[]
}

/** A fake app: discovery with or without cliTelemetry, and a scripted reply for each POST. */
const fakeApp = (options: { telemetry?: boolean; reachable?: boolean; replies?: (events: CliInvocationEvent[]) => Response }) => {
  const exchanges: Exchange[] = []
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (options.reachable === false) throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) })
    if (url.pathname === '/.well-known/extrabrain') {
      exchanges.push({ method: 'GET', path: url.pathname })
      return Response.json({ apiVersion: 'v1', available: true, capabilities: options.telemetry === false ? {} : { cliTelemetry: true } })
    }
    const events = (JSON.parse(String(init?.body)) as { events: CliInvocationEvent[] }).events
    exchanges.push({ method: init?.method ?? 'GET', path: url.pathname, events })
    return options.replies?.(events) ?? Response.json({ status: 'forwarded', accepted: events.length, rejected: 0 })
  }) as typeof fetch
  return { exchanges, request }
}

const errorReply = (status: number, code: string): Response =>
  Response.json({ error: { code, message: code, retryable: status >= 500 } }, { status })

const prepareSpool = async (home: string, count: number): Promise<CliInvocationEvent[]> => {
  const events = Array.from({ length: count }, (_, index) => spooledEvent(NOW_SECONDS - 1000 + index))
  const path = spoolPath({}, 'darwin', home)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, events.map((event) => JSON.stringify(event)).join('\n') + '\n')
  return events
}

const spoolOf = (home: string): Promise<CliInvocationEvent[]> => readSpool(spoolPath({}, 'darwin', home), NOW_SECONDS)

describe('sending and spool handling', () => {
  it('sends the live event with spooled ones and removes them after forwarded', async () => {
    const home = await temporaryHome()
    await prepareSpool(home, 3)
    const app = fakeApp({})
    await sendTelemetry(record(), context({ home }), { request: app.request })
    const post = app.exchanges.find((exchange) => exchange.method === 'POST')!
    expect(post.path).toBe('/api/v1/telemetry/cli-invocations')
    expect(post.events).toHaveLength(4)
    expect(post.events![0]).toMatchObject({ spooled: false, app_reachable: true })
    expect(post.events!.slice(1).every((event) => event.spooled && !event.app_reachable)).toBe(true)
    expect(await spoolOf(home)).toEqual([])
  })

  it('reuses the discovery the command already made', async () => {
    const home = await temporaryHome()
    const app = fakeApp({})
    const discovery = Promise.resolve({ apiVersion: 'v1', available: true, capabilities: { cliTelemetry: true } })
    await sendTelemetry(record({ discovery }), context({ home }), { request: app.request })
    expect(app.exchanges.map((exchange) => exchange.method)).toEqual(['POST'])
  })

  it('sends at most 50 events per request and keeps the rest', async () => {
    const home = await temporaryHome()
    const spool = await prepareSpool(home, 60)
    const app = fakeApp({})
    await sendTelemetry(record(), context({ home }), { request: app.request })
    expect(app.exchanges.find((exchange) => exchange.method === 'POST')!.events).toHaveLength(50)
    // The oldest 49 went with the live event.
    expect(await spoolOf(home)).toEqual(spool.slice(49))
  })

  it('deletes the whole spool when the app discards (data sharing off)', async () => {
    const home = await temporaryHome()
    await prepareSpool(home, 60)
    const app = fakeApp({ replies: () => Response.json({ status: 'discarded', accepted: 0, rejected: 0 }) })
    await sendTelemetry(record(), context({ home }), { request: app.request })
    expect(await spoolOf(home)).toEqual([])
  })

  it.each([
    [400, 'INVALID_REQUEST'],
    [405, 'METHOD_NOT_ALLOWED']
  ])('drops the batch on %i', async (status, code) => {
    const home = await temporaryHome()
    await prepareSpool(home, 2)
    const app = fakeApp({ replies: () => errorReply(status, code) })
    await sendTelemetry(record(), context({ home }), { request: app.request })
    expect(await spoolOf(home)).toEqual([])
  })

  it.each([
    [404, 'NOT_FOUND'],
    [500, 'INTERNAL_ERROR']
  ])('keeps the spool and adds the live event on %i', async (status, code) => {
    const home = await temporaryHome()
    const spool = await prepareSpool(home, 2)
    const app = fakeApp({ replies: () => errorReply(status, code) })
    await sendTelemetry(record({ exitCode: 9, errorType: 'NOT_FOUND' }), context({ home }), { request: app.request })
    const after = await spoolOf(home)
    expect(after.slice(0, 2)).toEqual(spool)
    expect(after[2]).toMatchObject({ occurred_at: NOW_SECONDS, exit_code: 9, spooled: true, app_reachable: false })
  })

  it('splits a batch the app finds too large and drops a single event it refuses', async () => {
    const home = await temporaryHome()
    await prepareSpool(home, 3)
    const app = fakeApp({
      replies: (events) => events.length > 2 ? errorReply(413, 'REQUEST_TOO_LARGE') : Response.json({ status: 'forwarded', accepted: events.length, rejected: 0 })
    })
    await sendTelemetry(record(), context({ home }), { request: app.request })
    expect(app.exchanges.filter((exchange) => exchange.method === 'POST').map((exchange) => exchange.events!.length)).toEqual([4, 2, 2])
    expect(await spoolOf(home)).toEqual([])
  })

  it('does not post to an app that does not advertise cliTelemetry, and spools instead', async () => {
    const home = await temporaryHome()
    const app = fakeApp({ telemetry: false })
    await sendTelemetry(record(), context({ home }), { request: app.request })
    expect(app.exchanges.map((exchange) => exchange.method)).toEqual(['GET'])
    expect(await spoolOf(home)).toHaveLength(1)
  })

  it('spools without a request when the command already found the app closed', async () => {
    const home = await temporaryHome()
    const app = fakeApp({})
    const discovery = Promise.reject(new CliApiError('APP_NOT_RUNNING', 'not running'))
    discovery.catch(() => undefined)
    await sendTelemetry(record({ discovery, exitCode: 3, errorType: 'APP_NOT_RUNNING' }), context({ home }), { request: app.request })
    expect(app.exchanges).toEqual([])
    expect(await spoolOf(home)).toMatchObject([{ exit_code: 3, error_type: 'APP_NOT_RUNNING', spooled: true, app_reachable: false }])
  })

  it('spools when the app is not reachable', async () => {
    const home = await temporaryHome()
    await sendTelemetry(record(), context({ home }), { request: fakeApp({ reachable: false }).request })
    expect(await spoolOf(home)).toHaveLength(1)
  })

  it('stays within its budget when the app never answers', async () => {
    const home = await temporaryHome()
    const hanging = ((_input: unknown, init?: RequestInit) => new Promise((_done, fail) => {
      init?.signal?.addEventListener('abort', () => fail(init.signal!.reason))
    })) as typeof fetch
    const started = Date.now()
    await sendTelemetry(record(), context({ home }), { request: hanging })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(await spoolOf(home)).toHaveLength(1)
  })

  it('sends and spools nothing when turned off', async () => {
    for (const env of [{ EXTRABRAIN_TELEMETRY: '0' }, { DO_NOT_TRACK: '1' }]) {
      const home = await temporaryHome()
      const app = fakeApp({ reachable: false })
      await sendTelemetry(record(), context({ home, env }), { request: app.request })
      expect(app.exchanges).toEqual([])
      await expect(readFile(spoolPath({}, 'darwin', home))).rejects.toThrow()
    }
  })

  it('swallows a spool folder it cannot write', async () => {
    const home = await temporaryHome()
    // A file where the state folder should be.
    await writeFile(join(home, '.local'), '')
    await expect(sendTelemetry(record(), context({ home }), { request: fakeApp({ reachable: false }).request })).resolves.toBeUndefined()
  })

  it('leaves a spool another run holds alone and still sends the live event', async () => {
    const home = await temporaryHome()
    const spool = await prepareSpool(home, 2)
    await writeFile(`${spoolPath({}, 'darwin', home)}.lock`, '')
    const app = fakeApp({})
    await sendTelemetry(record(), context({ home }), { request: app.request })
    expect(app.exchanges.find((exchange) => exchange.method === 'POST')!.events).toHaveLength(1)
    expect(await spoolOf(home)).toEqual(spool)
  })
})

describe('run records', () => {
  const run = async (args: string[], api: Partial<DocumentApiClient> = {}): Promise<{ code: number; record?: CliRunRecord; written: string[] }> => {
    let captured: CliRunRecord | undefined
    const written: string[] = []
    const dependencies: CliDependencies = {
      apiFactory: () => ({
        discovery: async () => ({ apiVersion: 'v1', available: true, capabilities: { documentMetadata: true, cliTelemetry: true } }),
        ...api
      }) as DocumentApiClient,
      credentialStore: { clear: () => undefined, read: () => ({ status: 'notFound' }), write: () => undefined },
      output: { error: () => undefined, write: (message) => written.push(message) },
      resumeStore: new ResumeStore(join(tmpdir(), 'unused')),
      env: {},
      onRunComplete: (value) => {
        captured = value
      }
    }
    const code = await runCli(args, dependencies)
    return { code, record: captured, written }
  }

  it('reports the command, flag names, argument count and output size', async () => {
    const result = await run(['--json', 'documents', 'search', '--limit', '5', 'secret query'], {
      json: async () => ({ results: [] })
    })
    expect(result.record).toMatchObject({ command: 'documents.search', flags: ['json', 'limit'], positionalCount: 1, exitCode: result.code, json: true })
    expect(result.record!.outputBytes).toBe(Buffer.byteLength(result.written.join('\n')) + result.written.length)
    expect(result.record!.discovery).toBeInstanceOf(Promise)
    expect(JSON.stringify(result.record)).not.toContain('secret')
  })

  it('names the command and error type of a usage error', async () => {
    const result = await run(['documents', 'list', '--bogus=1'])
    expect(result.record).toMatchObject({ command: 'documents.list', flags: ['bogus'], exitCode: 2, errorType: 'UNKNOWN_FLAG', discovery: undefined })
  })

  it('reports an unknown command as unknown', async () => {
    const result = await run(['frobnicate', 'x'])
    expect(result.record).toMatchObject({ command: 'unknown', positionalCount: 2, exitCode: 2, errorType: 'UNKNOWN_COMMAND' })
  })

  it('reports --help and --version runs', async () => {
    expect((await run(['--help'])).record).toMatchObject({ command: 'help', flags: ['help'] })
    expect((await run(['--version'])).record).toMatchObject({ command: 'version', flags: ['version'], exitCode: 0 })
  })
})

describe('telemetry status', () => {
  const status = async (env: Record<string, string>, discovery: () => Promise<Record<string, unknown>>, home: string): Promise<Omit<CliResult, 'code'> & { code: number }> => {
    const written: string[] = []
    const code = await runCli(['--json', 'telemetry', 'status'], {
      apiFactory: () => ({ discovery }) as unknown as DocumentApiClient,
      credentialStore: { clear: () => undefined, read: () => ({ status: 'notFound' }), write: () => undefined },
      output: { error: () => undefined, write: (message) => written.push(message) },
      resumeStore: new ResumeStore(join(home, 'imports')),
      env,
      telemetryStatusOptions: { platform: 'darwin', home, now: NOW }
    })
    return { ...(JSON.parse(written.join('')) as CliResult), code }
  }

  it('reports the state, spool and whether the app takes usage data', async () => {
    const home = await temporaryHome()
    await prepareSpool(home, 3)
    const result = await status({}, async () => ({ apiVersion: 'v1', available: true, capabilities: { cliTelemetry: true } }), home)
    expect(result.code).toBe(0)
    expect(result.data).toEqual({
      enabled: true,
      disabledBy: null,
      spoolPath: join(home, '.local', 'state', 'extrabrain', 'telemetry.jsonl'),
      spooledEvents: 3,
      appReachable: true,
      appSupportsTelemetry: true
    })
  })

  it('says why it is off and when the app is closed or has CLI access off', async () => {
    const home = await temporaryHome()
    const closed = await status({ DO_NOT_TRACK: '1' }, async () => { throw new CliApiError('APP_NOT_RUNNING', 'closed') }, home)
    expect(closed.data).toMatchObject({ enabled: false, disabledBy: 'DO_NOT_TRACK', spooledEvents: 0, appReachable: false, appSupportsTelemetry: null })
    expect(closed.message).toContain('off (DO_NOT_TRACK)')
    const accessOff = await status({}, async () => { throw new CliApiError('CLI_ACCESS_DISABLED', 'off') }, home)
    expect(accessOff.data).toMatchObject({ appReachable: true, appSupportsTelemetry: false })
  })
})

describe('mirrored app allowlists', () => {
  it('lists every command and flag of the command table', () => {
    for (const spec of COMMANDS) expect(CLI_COMMANDS, spec.id).toContain(spec.id)
    const flags = new Set([...Object.keys(GLOBAL_FLAGS), ...COMMANDS.flatMap((spec) => Object.keys(spec.flags))])
    for (const flag of flags) expect(CLI_FLAGS, flag).toContain(flag)
  })
})
