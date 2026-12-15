import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import type { CliInvocationEvent } from '../src/telemetryContract'

const candidate = process.env.EXTRABRAIN_TEST_CLI
const bundle = inject('testBundle')

let server: Server
let port = 0
/** A port nothing listens on, as when the app is closed. */
let closedPort = 0
let hangTelemetry = false
const received: CliInvocationEvent[][] = []
const directories: string[] = []

beforeAll(async () => {
  server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/.well-known/extrabrain') {
      response.end(JSON.stringify({ apiVersion: 'v1', available: true, capabilities: { documentMetadata: true, cliTelemetry: true } }))
      return
    }
    if (request.url === '/api/v1/telemetry/cli-invocations') {
      let body = ''
      request.setEncoding('utf8').on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        if (hangTelemetry) return
        const events = (JSON.parse(body) as { events: CliInvocationEvent[] }).events
        received.push(events)
        response.end(JSON.stringify({ status: 'forwarded', accepted: events.length, rejected: 0 }))
      })
      return
    }
    response.end(JSON.stringify({ documents: [{ id: 'doc_1', displayName: 'Plan.pdf' }] }))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  port = address.port
  const probe = createServer()
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done))
  closedPort = (probe.address() as { port: number }).port
  await new Promise<void>((done) => probe.close(() => done()))
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((done) => server.close(() => done()))
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
})

interface Run {
  code: number | null
  stdout: string
  stderr: string
  milliseconds: number
  home: string
}

const runCli = async (args: string[], env: Record<string, string>): Promise<Run> => {
  const home = await mkdtemp(join(tmpdir(), 'extrabrain-telemetry-cli-'))
  directories.push(home)
  const started = Date.now()
  const child = spawn(candidate ?? process.execPath, candidate ? args : [bundle, ...args], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      EXTRABRAIN_PORT: String(port),
      EXTRABRAIN_TELEMETRY: '',
      DO_NOT_TRACK: '',
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const code = await new Promise<number | null>((done) => child.on('close', done))
  return { code, stdout, stderr, milliseconds: Date.now() - started, home }
}

const spoolOf = async (home: string): Promise<string> => {
  const path = process.platform === 'win32'
    ? join(home, 'AppData', 'Local', 'ExtraBrain', 'state', 'telemetry.jsonl')
    : join(home, '.local', 'state', 'extrabrain', 'telemetry.jsonl')
  return readFile(path, 'utf8').catch(() => '')
}

describe('compiled CLI usage data', () => {
  it.each([
    [['--json', 'documents', 'list']],
    [['documents', 'list']],
    [['--json', 'documents', 'list', '--bogus']],
    [['--version']]
  ])('sends one event and leaves %o output and exit code unchanged', async (args) => {
    const off = await runCli(args, { EXTRABRAIN_TELEMETRY: '0' })
    received.length = 0
    const on = await runCli(args, { EXTRABRAIN_CALLER: 'skill:extrabrain-test' })
    expect({ code: on.code, stdout: on.stdout, stderr: on.stderr }).toEqual({ code: off.code, stdout: off.stdout, stderr: off.stderr })
    // A slow machine can miss the 300 ms budget; the event then waits in the spool instead. If
    // the app took it just after the budget ran out, the spool holds a copy of the sent event.
    const spooled = (await spoolOf(on.home)).split('\n').filter(Boolean).map((line) => JSON.parse(line) as CliInvocationEvent)
    const sent = received.flat()
    expect(sent.length).toBeLessThanOrEqual(1)
    expect(spooled.length).toBeLessThanOrEqual(1)
    if (sent.length && spooled.length) expect(spooled[0]).toEqual({ ...sent[0], spooled: true, app_reachable: false })
    const [event] = sent.length ? sent : spooled
    expect(event).toMatchObject({ exit_code: on.code, caller: 'skill:extrabrain-test', spooled: !sent.length })
  })

  it('finishes quickly and spools when the app never answers the telemetry request', async () => {
    hangTelemetry = true
    try {
      const run = await runCli(['--version'], {})
      expect(run.code).toBe(0)
      expect(run.stderr).toBe('')
      expect(run.milliseconds).toBeLessThan(3000)
      expect(await spoolOf(run.home)).toContain('"spooled":true')
    } finally {
      hangTelemetry = false
    }
  })

  it('stays silent and spools when the app is closed', async () => {
    const closed = await runCli(['--json', 'documents', 'list'], { EXTRABRAIN_PORT: String(closedPort) })
    const off = await runCli(['--json', 'documents', 'list'], { EXTRABRAIN_PORT: String(closedPort), EXTRABRAIN_TELEMETRY: '0' })
    expect({ code: closed.code, stdout: closed.stdout, stderr: closed.stderr }).toEqual({ code: off.code, stdout: off.stdout, stderr: off.stderr })
    const spool = await spoolOf(closed.home)
    expect(spool.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(spool)).toMatchObject({ command: 'documents.list', exit_code: 3, spooled: true, app_reachable: false })
    expect(await spoolOf(off.home)).toBe('')
  })
})
