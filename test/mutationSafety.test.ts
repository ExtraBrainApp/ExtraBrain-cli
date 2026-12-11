import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliApiError, type DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode } from '../src/types'

const DISCOVERY = {
  apiVersion: 'v1',
  profileApiVersion: 'v1',
  available: true,
  capabilities: Object.fromEntries([
    'documentImport', 'documentGroups', 'documentMetadata', 'revisionSafeDelete',
    'profileRead', 'profileWrite', 'profileSelection', 'profileActions'
  ].map((name) => [name, true]))
}

const selection = { mode: 'auto', pinned: null, selected: { kind: 'system', id: 'assistant' } }
const recruiter = { kind: 'custom', id: 'p1', name: 'Recruiter', description: 'Screens', prompt: 'Ask', enabled: true, settings: {} }
const assistant = { kind: 'system', id: 'assistant', name: 'Assistant', description: 'Helps', enabled: true, settings: {} }
const summarize = { kind: 'custom', id: 'a1', name: 'Summarize', prompt: 'Sum', icon: 'wand', enabled: true }
const draft = { kind: 'custom', id: 'a2', name: 'Draft reply', prompt: 'Draft', icon: 'wand', enabled: true }

/** The app's read routes, as the app returns them, at settings revision 7. */
const READS: Record<string, unknown> = {
  '/api/v1/profiles': { revision: 7, system: [assistant], custom: [recruiter], selection },
  '/api/v1/profiles/selection': { revision: 7, selection },
  '/api/v1/profiles/custom/p1': { revision: 7, profile: recruiter, selection },
  '/api/v1/profiles/system/assistant': { revision: 7, profile: assistant, selection },
  '/api/v1/profiles/custom/p1/actions': { revision: 7, actions: [summarize, draft] },
  '/api/v1/profiles/custom/p1/actions/a1': { revision: 7, action: summarize },
  '/api/v1/documents/doc_1': { document: { id: 'doc_1', fileName: 'q3.pdf', displayName: 'Q3 plan.pdf', revision: 4 } },
  '/api/v1/document-groups': { groups: [{ id: 'grp_1', name: 'Acme interview' }] }
}

/** The app's write responses: none of them names the target except create and update. */
const WRITES: Record<string, unknown> = {
  'POST /api/v1/profiles/custom': { revision: 8, profile: { ...recruiter, id: 'p9', name: 'Research' }, selection, replayed: false },
  'PATCH /api/v1/profiles/custom/p1': { revision: 8, profile: { ...recruiter, name: 'Recruiter 2' }, selection, replayed: false },
  'DELETE /api/v1/profiles/custom/p1': { revision: 8, deletedId: 'p1', selection, replayed: false },
  'PATCH /api/v1/profiles/selection': { revision: 8, selection, replayed: false },
  'POST /api/v1/profiles/custom/p1/actions': { revision: 8, action: { ...summarize, id: 'a9', name: 'Explain' }, replayed: false },
  'PATCH /api/v1/profiles/custom/p1/actions/a1': { revision: 8, action: { ...summarize, name: 'Summarize 2' }, replayed: false },
  'DELETE /api/v1/profiles/custom/p1/actions/a1': { revision: 8, deletedId: 'a1', replayed: false },
  'PUT /api/v1/profiles/custom/p1/actions/order': { revision: 8, actions: [draft, summarize], replayed: false },
  'DELETE /api/v1/documents/doc_1': { status: 'deleted', documentId: 'doc_1' }
}

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

/** A mock app. With `readOnly`, any request with side effects fails the test. */
const app = async (options: { readOnly?: boolean } = {}) => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-mutation-'))
  directories.push(directory)
  const out: string[] = []
  const err: string[] = []
  const sideEffects: string[] = []
  const json = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') {
      if (path in READS) return READS[path]
      throw new CliApiError('NOT_FOUND', `No route ${path}`, 404)
    }
    sideEffects.push(`${method} ${path}`)
    if (options.readOnly) throw new Error(`Side effect sent during a dry run: ${method} ${path}`)
    const key = `${method} ${path}`
    if (key in WRITES) return WRITES[key]
    throw new CliApiError('NOT_FOUND', `No route ${key}`, 404)
  })
  const refuse = (name: string) => vi.fn(async () => {
    sideEffects.push(name)
    if (options.readOnly) throw new Error(`Side effect sent during a dry run: ${name}`)
    return {}
  })
  const client = { discovery: vi.fn(async () => DISCOVERY), json, upload: refuse('upload'), exportOriginal: refuse('exportOriginal') }
  const state = join(directory, 'state')
  const run = async (args: string[]) => {
    out.length = 0
    err.length = 0
    const code = await runCli(args, {
      apiFactory: () => client as unknown as DocumentApiClient,
      credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
      output: { write: (value) => out.push(value), error: (value) => err.push(value) },
      resumeStore: new ResumeStore(state),
      env: {}
    })
    return { code, body: out[0]?.startsWith('{') ? JSON.parse(out[0]) : undefined, out: [...out], err: [...err] }
  }
  return { run, json, sideEffects, directory, state }
}

const REVISIONED = [
  ['profiles', 'update', 'custom', 'p1', '--name', 'Recruiter 2'],
  ['profiles', 'delete', 'custom', 'p1'],
  ['profiles', 'actions', 'update', 'custom', 'p1', 'a1', '--name', 'Summarize 2'],
  ['profiles', 'actions', 'delete', 'custom', 'p1', 'a1'],
  ['profiles', 'actions', 'order', 'custom', 'p1', 'a2', 'a1']
]

describe('revision-guarded profile writes', () => {
  it.each(REVISIONED)('requires --revision or --force-latest for %s %s %s', async (...command) => {
    const mock = await app()
    const result = await mock.run(['--json', ...command])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(result.body.error.type).toBe('MISSING_ARGUMENT')
    expect(result.body.error.hint).toContain('--revision <n>')
    expect(result.body.error.hint).toContain('--force-latest')
    expect(mock.json).not.toHaveBeenCalled()
  })

  it('rejects --revision together with --force-latest', async () => {
    const mock = await app()
    const result = await mock.run(['--json', 'profiles', 'delete', 'custom', 'p1', '--revision', '7', '--force-latest'])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(result.body.error.message).toContain('--force-latest')
    expect(mock.json).not.toHaveBeenCalled()
  })

  it('with --force-latest, fetches the current revision and says so in the result', async () => {
    const mock = await app()
    const result = await mock.run(['--json', 'profiles', 'delete', 'custom', 'p1', '--force-latest'])
    expect(result.code).toBe(0)
    expect(mock.json.mock.calls.map(([path, init]) => `${init?.method ?? 'GET'} ${path}`)).toEqual([
      'GET /api/v1/profiles/custom/p1',
      'DELETE /api/v1/profiles/custom/p1'
    ])
    expect(new Headers(mock.json.mock.calls[1]![1]!.headers).get('x-extrabrain-expected-revision')).toBe('7')
    expect(result.body.data).toMatchObject({ deletedId: 'p1', displayName: 'Recruiter', expectedRevision: 7, forcedLatest: true })
    expect(result.body.message).toContain('--force-latest')
    expect(result.body.message).toContain('revision 7')
  })

  it('with --revision, sends that revision and does not claim it was forced', async () => {
    const mock = await app()
    const result = await mock.run(['--json', 'profiles', 'actions', 'order', 'custom', 'p1', 'a2', 'a1', '--revision', '6'])
    expect(result.code).toBe(0)
    const put = mock.json.mock.calls.find(([, init]) => init?.method === 'PUT')!
    expect(JSON.parse(String(put[1]!.body))).toMatchObject({ expectedRevision: 6, actionIds: ['a2', 'a1'] })
    expect(result.body.data.forcedLatest).toBeUndefined()
    expect(result.body.data.displayName).toBe('Recruiter')
  })

  it('still reads the current revision for create, pin and auto, which overwrite nothing by revision', async () => {
    const mock = await app()
    expect((await mock.run(['--json', 'profiles', 'auto'])).code).toBe(0)
    expect((await mock.run(['--json', 'profiles', 'pin', 'custom', 'p1'])).code).toBe(0)
    expect((await mock.run(['--json', 'profiles', 'actions', 'create', 'custom', 'p1', '--name', 'Explain', '--prompt', 'Why'])).code).toBe(0)
  })
})

describe('every mutation result names its target', () => {
  const cases: Array<[string[], string, string]> = [
    [['documents', 'delete', '--revision', '4', 'doc_1'], 'Q3 plan.pdf', 'DELETE /api/v1/documents/doc_1'],
    [['profiles', 'create', '--name', 'Research', '--description', 'd', '--prompt', 'p'], 'Research', 'POST /api/v1/profiles/custom'],
    [['profiles', 'update', 'custom', 'p1', '--revision', '7', '--name', 'Recruiter 2'], 'Recruiter 2', 'PATCH /api/v1/profiles/custom/p1'],
    [['profiles', 'delete', 'custom', 'p1', '--revision', '7'], 'Recruiter', 'DELETE /api/v1/profiles/custom/p1'],
    [['profiles', 'pin', 'custom', 'p1', '--revision', '7'], 'Recruiter', 'PATCH /api/v1/profiles/selection'],
    [['profiles', 'auto', '--revision', '7'], 'Automatic profile selection', 'PATCH /api/v1/profiles/selection'],
    [['profiles', 'actions', 'create', 'custom', 'p1', '--revision', '7', '--name', 'Explain', '--prompt', 'Why'], 'Explain', 'POST /api/v1/profiles/custom/p1/actions'],
    [['profiles', 'actions', 'update', 'custom', 'p1', 'a1', '--revision', '7', '--name', 'Summarize 2'], 'Summarize 2', 'PATCH /api/v1/profiles/custom/p1/actions/a1'],
    [['profiles', 'actions', 'delete', 'custom', 'p1', 'a1', '--revision', '7'], 'Summarize', 'DELETE /api/v1/profiles/custom/p1/actions/a1'],
    [['profiles', 'actions', 'order', 'custom', 'p1', 'a2', 'a1', '--revision', '7'], 'Recruiter', 'PUT /api/v1/profiles/custom/p1/actions/order']
  ]

  it.each(cases)('%j names %s', async (command, displayName, write) => {
    const mock = await app()
    const result = await mock.run(['--json', ...command])
    expect(result.code).toBe(0)
    expect(mock.sideEffects).toEqual([write])
    expect(result.body.data.displayName).toBe(displayName)
    expect(result.body.message).toContain(displayName)
  })

  it('names the deleted document in text mode too', async () => {
    const mock = await app()
    const result = await mock.run(['documents', 'delete', '--revision', '4', 'doc_1'])
    expect(result.code).toBe(0)
    expect(result.out.join('\n')).toContain("Deleted document 'Q3 plan.pdf' (doc_1).")
  })
})

describe('--dry-run sends no request with side effects', () => {
  const cases: Array<[string[], string, Record<string, unknown>]> = [
    [['documents', 'delete', '--revision', '4', 'doc_1'], 'wouldDelete', { id: 'doc_1', displayName: 'Q3 plan.pdf', revision: 4 }],
    [['profiles', 'create', '--name', 'Research', '--description', 'd', '--prompt', 'p'], 'wouldCreate', { kind: 'custom', displayName: 'Research', revision: 7 }],
    [['profiles', 'update', 'custom', 'p1', '--revision', '7', '--name', 'Recruiter 2'], 'wouldUpdate', { kind: 'custom', id: 'p1', displayName: 'Recruiter', revision: 7, patch: { name: 'Recruiter 2' } }],
    [['profiles', 'delete', 'custom', 'p1', '--force-latest'], 'wouldDelete', { kind: 'custom', id: 'p1', displayName: 'Recruiter', revision: 7 }],
    [['profiles', 'pin', 'system', 'assistant'], 'wouldPin', { kind: 'system', id: 'assistant', displayName: 'Assistant', revision: 7 }],
    [['profiles', 'auto'], 'wouldSelect', { mode: 'auto', displayName: 'Automatic profile selection', revision: 7 }],
    [['profiles', 'actions', 'create', 'custom', 'p1', '--name', 'Explain', '--prompt', 'Why'], 'wouldCreate', { displayName: 'Explain', profile: { kind: 'custom', id: 'p1', displayName: 'Recruiter' }, revision: 7 }],
    [['profiles', 'actions', 'update', 'custom', 'p1', 'a1', '--revision', '7', '--disabled'], 'wouldUpdate', { id: 'a1', displayName: 'Summarize', revision: 7, patch: { enabled: false } }],
    [['profiles', 'actions', 'delete', 'custom', 'p1', 'a1', '--force-latest'], 'wouldDelete', { id: 'a1', displayName: 'Summarize', revision: 7 }],
    [['profiles', 'actions', 'order', 'custom', 'p1', 'a2', 'a1', '--revision', '7'], 'wouldOrder', { profile: { kind: 'custom', id: 'p1', displayName: 'Recruiter' }, actionIds: ['a2', 'a1'], revision: 7 }]
  ]

  it.each(cases)('%j reports %s', async (command, key, expected) => {
    const mock = await app({ readOnly: true })
    const result = await mock.run(['--json', ...command, '--dry-run'])
    expect(result.err).toEqual([])
    expect(result.code).toBe(0)
    expect(mock.sideEffects).toEqual([])
    expect(result.body.data).toMatchObject({ dryRun: true, [key]: expected })
    expect(result.body.message).toMatch(/^Dry run: would /)
  })

  it('reports the import plan without uploading or saving a resume manifest', async () => {
    const mock = await app({ readOnly: true })
    const file = join(mock.directory, 'notes.md')
    await writeFile(file, '# Notes\n')
    const resolved = await realpath(file)
    const existing = await mock.run(['--json', 'documents', 'import', '--group', 'Acme interview', '--dry-run', '--', file])
    expect(existing.code).toBe(0)
    expect(existing.body.data).toMatchObject({
      dryRun: true,
      wouldImport: { count: 1, files: [{ fileName: 'notes.md', path: resolved, size: 8 }], group: { id: 'grp_1', name: 'Acme interview', wouldCreate: false } }
    })
    const created = await mock.run(['--json', 'documents', 'import', '--group', 'New group', '--dry-run', file])
    expect(created.body.data.wouldImport.group).toEqual({ id: null, name: 'New group', wouldCreate: true })
    const plain = await mock.run(['--json', 'documents', 'import', '--dry-run', file])
    expect(plain.body.data.wouldImport.group).toBeNull()
    expect(mock.sideEffects).toEqual([])
    await expect(readdir(mock.state)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails a dry run whose --revision is stale, as the real write would', async () => {
    const mock = await app({ readOnly: true })
    const result = await mock.run(['--json', 'profiles', 'delete', 'custom', 'p1', '--revision', '6', '--dry-run'])
    expect(result.code).toBe(CliExitCode.CONFLICT)
    expect(result.body.error.type).toBe('REVISION_CONFLICT')
    expect(result.body.error.details).toMatchObject({ currentRevision: 7, expectedRevision: 6 })
    const document = await mock.run(['--json', 'documents', 'delete', '--revision', '3', '--dry-run', 'doc_1'])
    expect(document.code).toBe(CliExitCode.CONFLICT)
    expect(mock.sideEffects).toEqual([])
  })

  it('fails a dry run on a missing target with not found', async () => {
    const mock = await app({ readOnly: true })
    const result = await mock.run(['--json', 'profiles', 'actions', 'delete', 'custom', 'p1', 'nope', '--force-latest', '--dry-run'])
    expect(result.code).toBe(CliExitCode.NOT_FOUND)
    expect(mock.sideEffects).toEqual([])
  })

  it('accepts a profile patch of one field', async () => {
    const mock = await app()
    const result = await mock.run(['--json', 'profiles', 'update', 'custom', 'p1', '--revision', '7', '--description', 'New'])
    expect(result.code).toBe(0)
    const patch = mock.json.mock.calls.find(([, init]) => init?.method === 'PATCH')!
    expect(JSON.parse(String(patch[1]!.body)).patch).toEqual({ description: 'New' })
  })

  it('still requires --revision or --force-latest in a dry run', async () => {
    const mock = await app({ readOnly: true })
    const result = await mock.run(['--json', 'profiles', 'delete', 'custom', 'p1', '--dry-run'])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(result.body.error.type).toBe('MISSING_ARGUMENT')
  })
})
