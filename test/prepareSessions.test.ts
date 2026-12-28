import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliApiError, type DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode } from '../src/types'

const CAPABILITIES = ['documentMetadata', 'documentUpdate', 'documentReplace', 'sessionPreparations']
const DOCUMENT = { id: 'doc_1', fileName: 'brief.md', displayName: 'Brief', revision: 4 }
const PREPARATION = {
  id: 'prep_1', revision: 2, name: 'Round 2', startsAt: 1_900_000_000, problem: null,
  profile: { kind: 'custom', id: 'prof_1' }, documentIds: ['doc_1'], documents: []
}
const PATH = '/api/v1/session-preparations'

interface Call { method: string; path: string; headers?: Record<string, string>; body?: unknown }
const calls: Call[] = []
afterEach(() => { calls.length = 0 })

interface MockOptions { capabilities?: string[]; preparations?: unknown[]; nextId?: string | null; fail?: Error }

const run = async (args: string[], options: MockOptions = {}) => {
  const out: string[] = []
  const err: string[] = []
  const json = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({
      method, path,
      ...(init?.headers ? { headers: init.headers as Record<string, string> } : {}),
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {})
    })
    if (method !== 'GET' && options.fail) throw options.fail
    if (path === '/api/v1/documents/doc_1') {
      return method === 'GET'
        ? { document: DOCUMENT }
        : { status: 'updated', replayed: false, document: { ...DOCUMENT, displayName: 'New name', revision: 5 } }
    }
    if (path === PATH && method === 'GET') {
      return { nextPreparationId: options.nextId ?? null, preparations: options.preparations ?? [PREPARATION] }
    }
    if (path === PATH) {
      const { preparation } = JSON.parse(String(init?.body)) as { preparation: object }
      return { status: 'prepared', replayed: false, preparation: { id: 'prep_new', revision: 1, ...preparation } }
    }
    if (method === 'DELETE') return { status: 'discarded', replayed: false, preparation: { id: 'prep_1', name: 'Round 2' } }
    throw new CliApiError('NOT_FOUND', 'Not found', 404)
  })
  const replaceDocument = vi.fn(async (id: string, file: { fileName: string }, headers: Record<string, string>) => {
    calls.push({ method: 'PUT', path: id, headers, body: file.fileName })
    return { status: 'replaced', replayed: false, document: { ...DOCUMENT, revision: 5 } }
  })
  const capabilities = Object.fromEntries((options.capabilities ?? CAPABILITIES).map((name) => [name, true]))
  const client = {
    discovery: vi.fn(async () => ({ apiVersion: 'v1', sessionApiVersion: 'v1', available: true, capabilities })),
    json,
    replaceDocument
  }
  const code = await runCli(args, {
    apiFactory: () => client as unknown as DocumentApiClient,
    credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
    output: { write: (value) => out.push(value), error: (value) => err.push(value) },
    resumeStore: new ResumeStore('/nonexistent-extrabrain-state'),
    env: {}
  })
  return { code, body: out[0]?.startsWith('{') ? JSON.parse(out[0]) : undefined, out: out.join('\n'), err: err.join('\n') }
}

const writes = () => calls.filter(({ method }) => method !== 'GET')

describe('documents rename', () => {
  const RENAME = ['--json', 'documents', 'rename', '--name', 'New name']

  it('renames at the given revision and keeps the document ID', async () => {
    const result = await run([...RENAME, '--revision', '4', 'doc_1'])
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(writes()).toEqual([expect.objectContaining({
      method: 'PATCH', path: '/api/v1/documents/doc_1', body: { displayName: 'New name' },
      headers: expect.objectContaining({ 'x-extrabrain-expected-revision': '4' })
    })])
    expect(result.body.data).toMatchObject({ displayName: 'New name', expectedRevision: 4, document: { id: 'doc_1' } })
  })

  it('derives the same request ID for the same change, and another for a different one', async () => {
    await run([...RENAME, '--revision', '4', 'doc_1'])
    await run([...RENAME, '--revision', '4', 'doc_1'])
    await run(['--json', 'documents', 'rename', '--name', 'Other', '--revision', '4', 'doc_1'])
    const [first, second, third] = writes().map(({ headers }) => headers!['x-idempotency-key'])
    expect(second).toBe(first)
    expect(third).not.toBe(first)
  })

  it('uses the current revision with --force-latest and says so', async () => {
    const result = await run([...RENAME, '--force-latest', 'doc_1'])
    expect(result.body.data).toMatchObject({ expectedRevision: 4, forcedLatest: true })
  })

  it('needs a revision choice before any request', async () => {
    const result = await run([...RENAME, 'doc_1'])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(result.body.error).toMatchObject({ type: 'MISSING_ARGUMENT' })
    expect(calls).toEqual([])
  })

  it('changes nothing in a dry run and rejects a stale revision there', async () => {
    const preview = await run([...RENAME, '--dry-run', '--revision', '4', 'doc_1'])
    expect(preview.body.data).toMatchObject({ dryRun: true, wouldRename: { id: 'doc_1', newDisplayName: 'New name' } })
    const stale = await run([...RENAME, '--dry-run', '--revision', '3', 'doc_1'])
    expect(stale.code).toBe(CliExitCode.CONFLICT)
    expect(writes()).toEqual([])
  })

  it('asks for an app update when the app cannot rename', async () => {
    const result = await run([...RENAME, '--revision', '4', 'doc_1'], { capabilities: ['documentMetadata'] })
    expect(result.code).toBe(CliExitCode.UNSUPPORTED)
    expect(writes()).toEqual([])
  })
})

describe('documents replace', () => {
  let folder: string
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'extrabrain-replace-'))
    await writeFile(join(folder, 'brief.md'), '# New text\n')
  })
  afterEach(() => rm(folder, { recursive: true, force: true }))

  it('sends the file to the same document', async () => {
    const result = await run(['--json', 'documents', 'replace', '--revision', '4', 'doc_1', join(folder, 'brief.md')])
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(writes()).toEqual([expect.objectContaining({
      method: 'PUT', path: 'doc_1', body: 'brief.md', headers: expect.objectContaining({ 'x-extrabrain-expected-revision': '4' })
    })])
    expect(result.body.data.document).toMatchObject({ id: 'doc_1', revision: 5 })
  })

  it('previews the change without sending it', async () => {
    const result = await run(['--json', 'documents', 'replace', '--dry-run', '--revision', '4', 'doc_1', join(folder, 'brief.md')])
    expect(result.body.data.wouldReplace).toMatchObject({ id: 'doc_1', file: { fileName: 'brief.md', size: 11 } })
    expect(writes()).toEqual([])
  })

  it('rejects a missing file and a directory before any request', async () => {
    for (const path of ['absent.md', '.']) {
      const result = await run(['--json', 'documents', 'replace', '--revision', '4', 'doc_1', join(folder, path)])
      expect(result.code).toBe(CliExitCode.USAGE)
    }
    expect(calls).toEqual([])
  })
})

describe('sessions prepare', () => {
  const PREPARE = ['--json', 'sessions', 'prepare', '--name', 'Round 2', '--profile', 'custom:prof_1']

  it('sends the name, start time, profile and documents', async () => {
    const result = await run([...PREPARE, '--at', '2030-03-17T18:46:40+01:00', '--documents', 'doc_1, doc_2'])
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(writes()[0]).toMatchObject({
      method: 'POST', path: PATH,
      body: {
        requestId: expect.any(String),
        preparation: { name: 'Round 2', startsAt: 1_900_000_000, profile: { kind: 'custom', id: 'prof_1' }, documentIds: ['doc_1', 'doc_2'] }
      }
    })
    expect(result.body.message).toContain('from 15 minutes before that time to 60 minutes after')
    expect(result.body.message).toContain('searches only the 2 chosen documents')
  })

  it('says that a session without a start time waits for the user', async () => {
    const result = await run([...PREPARE, '--no-documents'])
    expect(writes()[0]).toMatchObject({ body: { preparation: { startsAt: null, documentIds: [] } } })
    expect(result.body.message).toContain('the user must choose Use on the start screen')
    expect(result.body.message).toContain('It searches no documents')
  })

  it('reads a time without a zone as local time', async () => {
    await run([...PREPARE, '--at', '2030-03-17T18:46', '--no-documents'])
    expect(writes()[0]).toMatchObject({
      body: { preparation: { startsAt: new Date(2030, 2, 17, 18, 46).getTime() / 1000 } }
    })
  })

  it('needs an explicit choice about documents', async () => {
    const result = await run(PREPARE)
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(result.body.error).toMatchObject({ details: { alternatives: ['--documents <id,id,...>', '--no-documents'] } })
    expect(calls).toEqual([])
  })

  it.each([
    [['--at', 'tomorrow', '--no-documents']],
    [['--at', '2030-02-30T10:00', '--no-documents']],
    [['--at', '2020-01-01T10:00', '--no-documents']],
    [['--profile', 'Round 2', '--no-documents']],
    [['--documents', 'doc_1,doc_1']],
    [['--documents', 'Brief.md']],
    [['--documents', 'doc_1', '--no-documents']]
  ])('rejects %j before any request', async (args) => {
    const base = args.includes('--profile') ? PREPARE.slice(0, -2) : PREPARE
    const result = await run([...base, ...args])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(calls).toEqual([])
  })

  it('previews without saving, and explains a missing Pro plan', async () => {
    const preview = await run([...PREPARE, '--dry-run', '--no-documents'])
    expect(preview.body.data).toMatchObject({ dryRun: true, wouldPrepare: { name: 'Round 2' } })
    expect(writes()).toEqual([])
    const free = await run([...PREPARE, '--no-documents'], {
      fail: new CliApiError('PRO_REQUIRED', 'Custom profiles require active ExtraBrain Pro access', 403)
    })
    expect(free.body.error.hint).toContain('--profile system:interview')
  })
})

describe('sessions preparations', () => {
  it('lists what is prepared and what Listen will use', async () => {
    const result = await run(['sessions', 'preparations', 'list'], { nextId: 'prep_1' })
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(result.out).toContain('custom:prof_1')
    expect(result.out).toContain('up next')
    expect(`${result.out}${result.err}`).toContain("Listen will use 'Round 2'")
  })

  it('says when Listen makes a plain recording', async () => {
    const result = await run(['--json', 'sessions', 'preparations', 'list'])
    expect(result.body.data.nextPreparationId).toBeNull()
    expect(result.body.message).toContain('Listen makes a plain recording')
  })

  it('discards at the given revision and derives a stable request ID', async () => {
    const discard = ['--json', 'sessions', 'preparations', 'discard', '--revision', '2', 'prep_1']
    const result = await run(discard)
    await run(discard, { preparations: [] })
    expect(result.body.data).toMatchObject({ status: 'discarded', displayName: 'Round 2' })
    const [first, second] = writes()
    expect(first).toMatchObject({ method: 'DELETE', path: `${PATH}/prep_1`, headers: { 'x-extrabrain-expected-revision': '2' } })
    expect(second!.headers).toEqual(first!.headers)
  })

  it('stops on an unknown ID and previews without discarding', async () => {
    const unknown = await run(['--json', 'sessions', 'preparations', 'discard', '--force-latest', 'prep_9'])
    expect(unknown.code).toBe(CliExitCode.NOT_FOUND)
    const preview = await run(['--json', 'sessions', 'preparations', 'discard', '--dry-run', '--revision', '2', 'prep_1'])
    expect(preview.body.data).toMatchObject({ dryRun: true, wouldDiscard: { id: 'prep_1' } })
    const stale = await run(['--json', 'sessions', 'preparations', 'discard', '--dry-run', '--revision', '1', 'prep_1'])
    expect(stale.code).toBe(CliExitCode.CONFLICT)
    expect(writes()).toEqual([])
  })
})
