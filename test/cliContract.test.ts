import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliApiError, type DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { COMMANDS } from '../src/commandTable'
import { runCli } from '../src/run.service'
import { CliError } from '../src/cliError'
import { CliExitCode, type CliDependencies } from '../src/types'

const FULL_DISCOVERY = {
  apiVersion: 'v1',
  sessionApiVersion: 'v1',
  profileApiVersion: 'v1',
  available: true,
  capabilities: Object.fromEntries([
    'documentImport', 'documentGroups', 'documentMetadata', 'extractedText', 'indexedSearch',
    'originalExport', 'revisionSafeDelete', 'sessionMetadata', 'sessionSearch', 'sessionCurrent',
    'sessionData', 'analysisData', 'screenshotExport', 'profileRead', 'profileWrite',
    'profileSelection', 'profileActions'
  ].map((name) => [name, true]))
}

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

interface Harness {
  dependencies: CliDependencies
  discovery: ReturnType<typeof vi.fn>
  json: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  check: ReturnType<typeof vi.fn>
  out: string[]
  err: string[]
  directory: string
  /** The single JSON envelope written to stdout. */
  envelope: () => Record<string, any>
}

const harness = async (api: Partial<Record<keyof DocumentApiClient, unknown>> = {}): Promise<Harness> => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-contract-'))
  directories.push(directory)
  const out: string[] = []
  const err: string[] = []
  const discovery = vi.fn(async () => FULL_DISCOVERY)
  const json = vi.fn(async () => ({ deleted: true }))
  const update = vi.fn(async () => ({ from: '0.1.11', to: '0.1.12', updated: true, path: '/bin/extrabrain' }))
  const check = vi.fn(async () => ({ current: '0.1.11', latest: '0.1.12', updateAvailable: true }))
  const client = { discovery, json, upload: vi.fn(), exportOriginal: vi.fn(), ...api }
  return {
    dependencies: {
      apiFactory: () => client as unknown as DocumentApiClient,
      credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
      output: { write: (value) => out.push(value), error: (value) => err.push(value) },
      resumeStore: new ResumeStore(join(directory, 'state')),
      update: { install: update, check },
      appProcess: async () => 'unknown'
    },
    discovery: (api.discovery as ReturnType<typeof vi.fn>) ?? discovery,
    json: (api.json as ReturnType<typeof vi.fn>) ?? json,
    update,
    check,
    out,
    err,
    directory,
    envelope: () => {
      expect(out).toHaveLength(1)
      return JSON.parse(out[0]!)
    }
  }
}

const appClosed = (): Partial<Record<keyof DocumentApiClient, unknown>> => {
  const refused = async () => {
    throw new CliApiError('CONNECTION_REFUSED', 'Could not connect to ExtraBrain.', null, { networkCodes: ['ECONNREFUSED'] })
  }
  return { discovery: vi.fn(refused), json: vi.fn(refused) }
}

describe('fix 1: strict flags and arguments for every command', () => {
  it('rejects a guessed safety flag on documents delete instead of deleting', async () => {
    const h = await harness()
    await expect(runCli(['--json', 'documents', 'delete', '--revision', '4', '--yes', '--dry-run', 'doc_1'], h.dependencies))
      .resolves.toBe(CliExitCode.USAGE)
    expect(h.json).not.toHaveBeenCalled()
    expect(h.discovery).not.toHaveBeenCalled()
    const body = h.envelope()
    expect(body.error).toMatchObject({ type: 'UNKNOWN_FLAG', retryable: false })
    expect(body.error.message).toContain('--yes')
    expect(body.data.error).toBe('UNKNOWN_FLAG')
  })

  it('suggests the closest flag', async () => {
    const h = await harness()
    await expect(runCli(['--json', 'documents', 'delete', '--revison', '4', 'doc_1'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    const body = h.envelope()
    expect(body.error.type).toBe('UNKNOWN_FLAG')
    expect(body.error.details.suggestion).toBe('--revision')
    expect(body.message).toContain('Did you mean --revision?')
  })

  it('rejects extra positional arguments instead of silently dropping them', async () => {
    const h = await harness()
    await expect(runCli(['--json', 'documents', 'delete', '--revision', '4', 'doc_1', 'doc_2'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.json).not.toHaveBeenCalled()
    expect(h.envelope().error).toMatchObject({ type: 'UNEXPECTED_ARGUMENT', details: { argument: 'doc_2' } })
  })

  it('rejects unknown flags on documents list even next to its paging flags', async () => {
    const h = await harness()
    await expect(runCli(['--json', 'documents', 'list', '--limit', '5', '--cursor', 'x', '--frobnicate'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.json).not.toHaveBeenCalled()
    expect(h.envelope().error.type).toBe('UNKNOWN_FLAG')
  })

  it('rejects unknown flags on update without running the update', async () => {
    const h = await harness()
    await expect(runCli(['--json', 'update', '--dry-run'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.update).not.toHaveBeenCalled()
    expect(h.envelope().error.type).toBe('UNKNOWN_FLAG')
  })

  it('reports the update result with from, to and updated', async () => {
    const h = await harness()
    await expect(runCli(['--json', 'update'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(h.envelope()).toEqual({
      code: 0,
      data: { from: '0.1.11', to: '0.1.12', updated: true, path: '/bin/extrabrain' },
      message: 'Updated extrabrain from 0.1.11 to 0.1.12 at /bin/extrabrain.'
    })
  })

  it('update --check reports versions without installing', async () => {
    const h = await harness()
    await expect(runCli(['--json', 'update', '--check'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(h.update).not.toHaveBeenCalled()
    expect(h.envelope().data).toEqual({ current: '0.1.11', latest: '0.1.12', updateAvailable: true })
  })

  it('returns a failed update as an error with its own exit code', async () => {
    const h = await harness()
    h.update.mockRejectedValueOnce(new CliError('UPDATE_VERSION_NOT_FOUND', 'CLI release v9.9.9 does not exist', { exitCode: CliExitCode.NOT_FOUND }))
    await expect(runCli(['--json', 'update'], h.dependencies)).resolves.toBe(CliExitCode.NOT_FOUND)
    expect(h.envelope()).toMatchObject({ code: 9, error: { type: 'UPDATE_VERSION_NOT_FOUND' } })
  })

  it.each([
    [['capabilities', '--all']],
    [['capabilities', 'extra']],
    [['pair', '--force']],
    [['version', 'extra']],
    [['--version', '--frobnicate']],
    [['documents', 'groups', 'extra']],
    [['documents', 'status', '--item', 'a', 'b']],
    [['documents', 'export', '--output', 'x.pdf', '--force', 'doc']],
    [['documents', 'resume', '--group', 'Other', '00000000-0000-0000-0000-000000000000']],
    [['documents', 'text', '--generation', '1', '--limit', '3', 'doc']]
  ])('rejects %j before any request', async (command) => {
    const h = await harness()
    await expect(runCli(['--json', ...command], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.discovery).not.toHaveBeenCalled()
    expect(h.json).not.toHaveBeenCalled()
    expect(['UNKNOWN_FLAG', 'UNEXPECTED_ARGUMENT', 'UNKNOWN_COMMAND']).toContain(h.envelope().error.type)
  })

  it.each([
    [['documents', 'delete', '--revision', 'abc', 'doc_1'], '--revision'],
    [['documents', 'delete', '--revision', '-1', 'doc_1'], '--revision'],
    [['documents', 'delete', '--revision', '1.5', 'doc_1'], '--revision'],
    [['documents', 'text', '--generation', 'two', 'doc_1'], '--generation'],
    [['documents', 'text', '--generation', '2', '--offset', 'x', 'doc_1'], '--offset'],
    [['documents', 'text', '--generation', '2', '--max-chars', '0', 'doc_1'], '--max-chars'],
    [['documents', 'search', '--limit', 'ten', 'q'], '--limit'],
    [['profiles', 'delete', 'custom', 'p1', '--revision', 'x'], '--revision']
  ])('validates integer flags on the client: %j', async (command, flag) => {
    const h = await harness()
    await expect(runCli(['--json', ...command], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.json).not.toHaveBeenCalled()
    const body = h.envelope()
    expect(body.error.type).toBe('INVALID_VALUE')
    expect(body.error.message).toContain(flag)
  })

  it('treats a short flag as an unknown flag with a suggestion', async () => {
    const h = await harness()
    await expect(runCli(['--json', '-h'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.envelope().error).toMatchObject({ type: 'UNKNOWN_FLAG', details: { suggestion: '--help' } })
  })

  it('accepts a quoted search phrase that begins with a dash, and single dash words after --', async () => {
    const h = await harness({ json: vi.fn(async () => ({ results: [] })) })
    await expect(runCli(['--json', 'documents', 'search', '-leading dash words'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    await expect(runCli(['--json', 'documents', 'search', '--', '-word'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(h.json.mock.calls.map(([path]) => path)).toEqual([
      '/api/v1/documents/search?q=-leading+dash+words&limit=10',
      '/api/v1/documents/search?q=-word&limit=10'
    ])
  })

  it('still accepts help on any command', async () => {
    const h = await harness()
    await expect(runCli(['documents', 'delete', '--help'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(h.out[0]).toContain('documents delete --revision <n> [--dry-run] <document-id>')
    expect(h.out[0]).not.toContain('sessions list')
  })
})

describe('fix 2: validate before any network request', () => {
  it.each([
    [['documents', 'bogus'], 'UNKNOWN_COMMAND'],
    [['documents', 'import'], 'MISSING_ARGUMENT'],
    [['documents', 'delete', 'abc'], 'MISSING_ARGUMENT'],
    [['documents', 'text', 'doc'], 'MISSING_ARGUMENT'],
    [['documents', 'export', 'doc'], 'MISSING_ARGUMENT'],
    [['documents', 'search'], 'MISSING_ARGUMENT'],
    [['documents', 'resume', 'not-a-resume-id'], 'INVALID_VALUE'],
    [['profiles', 'bogus'], 'UNKNOWN_COMMAND'],
    [['profiles', 'create', '--name', 'R'], 'INVALID_VALUE'],
    [['profiles', 'get', 'other', 'p1'], 'INVALID_VALUE'],
    [['profiles', 'create', '--input', '{nope'], 'INVALID_VALUE'],
    [['sessions', 'bogus'], 'UNKNOWN_COMMAND']
  ])('returns a usage error for %j while the app is closed', async (command, type) => {
    const h = await harness(appClosed())
    await expect(runCli(['--json', ...command], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.discovery).not.toHaveBeenCalled()
    expect(h.envelope().error.type).toBe(type)
  })

  it('checks local import files before connecting', async () => {
    const h = await harness(appClosed())
    await expect(runCli(['--json', 'documents', 'import', '--', join(h.directory, 'a b.md')], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.discovery).not.toHaveBeenCalled()
    expect(h.envelope().error).toMatchObject({ type: 'INVALID_FILE' })
  })

  it('checks a profile input file before connecting', async () => {
    const h = await harness(appClosed())
    await expect(runCli(['--json', 'profiles', 'create', '--input-file', join(h.directory, 'missing.json')], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.discovery).not.toHaveBeenCalled()
    expect(h.envelope().error.type).toBe('INVALID_FILE')
  })

  it('reports a well-formed but unknown resume ID as not found before connecting', async () => {
    const h = await harness(appClosed())
    await expect(runCli(['--json', 'documents', 'resume', '00000000-0000-0000-0000-000000000000'], h.dependencies)).resolves.toBe(CliExitCode.NOT_FOUND)
    expect(h.discovery).not.toHaveBeenCalled()
    expect(h.envelope().error.type).toBe('RESUME_NOT_FOUND')
  })

  it.each([
    [['documents', 'export', '--output', 'EXISTING', 'doc']],
    [['sessions', 'export', '--output', 'EXISTING', 's1']],
    [['sessions', 'analyses', 'export', '--output', 'EXISTING', 's1', 'a1']],
    [['sessions', 'screenshot', 'export', '--output', 'EXISTING', 's1', 'shot']]
  ])('refuses an existing export destination before connecting: %j', async (command) => {
    const h = await harness(appClosed())
    const existing = join(h.directory, 'existing.pdf')
    await writeFile(existing, 'keep')
    await expect(runCli(['--json', ...command.map((part) => (part === 'EXISTING' ? existing : part))], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.discovery).not.toHaveBeenCalled()
    expect(h.envelope().error.type).toBe('DESTINATION_EXISTS')
  })

  it('runs discovery once per process, including grouped imports', async () => {
    const h = await harness({
      json: vi.fn(async (path: string) => {
        if (path.includes('document-groups')) return { group: { id: 'g1', name: 'Group' } }
        if (path.endsWith('/batches')) return { batch: { id: 'b1' } }
        return { documentId: 'd1', operationId: 'o1' }
      }),
      upload: vi.fn(async () => ({ status: 'completed' }))
    })
    const source = join(h.directory, 'notes.md')
    await writeFile(source, 'notes')
    await expect(runCli(['--json', 'documents', 'import', '--group', 'Group', '--', source], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(h.discovery).toHaveBeenCalledTimes(1)
  })
})

describe('fix 5: one error envelope with correct mappings', () => {
  it('maps NOT_FOUND to its own exit code with a per-command hint', async () => {
    const h = await harness({ json: vi.fn(async () => { throw new CliApiError('NOT_FOUND', 'Document was not found', 404, undefined, false) }) })
    await expect(runCli(['--json', 'documents', 'text', '--generation', '2', 'missing'], h.dependencies)).resolves.toBe(CliExitCode.NOT_FOUND)
    expect(CliExitCode.NOT_FOUND).toBe(9)
    const body = h.envelope()
    expect(body).toMatchObject({
      code: 9,
      data: { error: 'NOT_FOUND' },
      error: { type: 'NOT_FOUND', message: 'Document was not found', retryable: false }
    })
    expect(body.error.hint).toContain('extrabrain --json documents list')
  })

  it('maps GROUP_NOT_FOUND to the not-found exit code', async () => {
    const h = await harness({ json: vi.fn(async () => { throw new CliApiError('GROUP_NOT_FOUND', 'Group was not found', 404) }) })
    const source = join(h.directory, 'notes.md')
    await writeFile(source, 'notes')
    await expect(runCli(['--json', 'documents', 'import', '--group-id', 'missing', '--', source], h.dependencies)).resolves.toBe(CliExitCode.NOT_FOUND)
    expect(h.envelope()).toMatchObject({ code: 9, data: { error: 'GROUP_NOT_FOUND' }, error: { type: 'GROUP_NOT_FOUND' } })
  })

  it.each([
    [['sessions', 'get', 'missing'], 'extrabrain --json sessions list'],
    [['profiles', 'get', 'custom', 'missing'], 'extrabrain --json profiles list']
  ])('gives a not-found hint for %j', async (command, hint) => {
    const h = await harness({ json: vi.fn(async () => { throw new CliApiError('NOT_FOUND', 'Missing', 404) }) })
    await expect(runCli(['--json', ...command], h.dependencies)).resolves.toBe(CliExitCode.NOT_FOUND)
    expect(h.envelope().error.hint).toContain(hint)
  })

  it('keeps exit 8 for unsupported versions and capabilities', async () => {
    const h = await harness({ discovery: vi.fn(async () => ({ apiVersion: 'v2', available: true, capabilities: {} })) })
    await expect(runCli(['--json', 'documents', 'list'], h.dependencies)).resolves.toBe(CliExitCode.UNSUPPORTED)
    expect(h.envelope().error.type).toBe('UNSUPPORTED_API_VERSION')
  })

  it('does not tell agents to pair when authentication fails', async () => {
    const h = await harness({ json: vi.fn(async () => { throw new CliApiError('AUTHENTICATION_REQUIRED', 'Authentication is required', 401) }) })
    await expect(runCli(['--json', 'documents', 'list'], h.dependencies)).resolves.toBe(CliExitCode.AUTHENTICATION)
    const body = h.envelope()
    expect(body.error.type).toBe('AUTHENTICATION_REQUIRED')
    expect(JSON.stringify(body)).not.toMatch(/pair/i)
    expect(body.error.hint).toMatch(/update/i)
  })

  it('gives document delete conflicts advice without a request ID', async () => {
    const h = await harness({ json: vi.fn(async () => { throw new CliApiError('REVISION_CONFLICT', 'Document revision changed', 409, { currentRevision: 4 }) }) })
    await expect(runCli(['--json', 'documents', 'delete', '--revision', '3', 'doc_1'], h.dependencies)).resolves.toBe(CliExitCode.CONFLICT)
    const body = h.envelope()
    expect(body.message).not.toMatch(/request ID/i)
    expect(body.error.hint).toMatch(/confirm/i)
    expect(body.error.details).toEqual({ currentRevision: 4 })
  })

  it('keeps request ID advice for profile conflicts', async () => {
    const h = await harness({ json: vi.fn(async () => { throw new CliApiError('REVISION_CONFLICT', 'Stale', 409) }) })
    await expect(runCli(['--json', 'profiles', 'delete', 'custom', 'p1', '--revision', '3'], h.dependencies)).resolves.toBe(CliExitCode.CONFLICT)
    expect(h.envelope().error.hint).toMatch(/request ID/i)
  })

  it('reports unexpected exceptions as failures, not usage errors', async () => {
    const h = await harness({ json: vi.fn(async () => { throw new TypeError('Cannot read properties of undefined') }) })
    await expect(runCli(['--json', 'documents', 'list'], h.dependencies)).resolves.toBe(CliExitCode.FAILURE)
    expect(h.envelope().error).toMatchObject({ type: 'UNEXPECTED_ERROR', message: 'Cannot read properties of undefined' })
  })

  it('passes the app retryable value through', async () => {
    const h = await harness({ json: vi.fn(async () => { throw new CliApiError('GENERATION_CONFLICT', 'Document generation changed', 409, { currentGeneration: 3 }, true) }) })
    await expect(runCli(['--json', 'documents', 'text', '--generation', '2', 'doc'], h.dependencies)).resolves.toBe(CliExitCode.CONFLICT)
    expect(h.envelope().error).toMatchObject({ type: 'GENERATION_CONFLICT', retryable: true, details: { currentGeneration: 3 } })
  })

  it.each([['--json=true'], ['--json']])('decides JSON once for errors too: %s', async (flag) => {
    const h = await harness(appClosed())
    await expect(runCli([flag, 'documents', 'list'], h.dependencies)).resolves.toBe(CliExitCode.APP_NOT_RUNNING)
    expect(h.err).toEqual([])
    expect(h.envelope()).toMatchObject({ code: 3, data: { error: 'CONNECTION_REFUSED' }, error: { type: 'CONNECTION_REFUSED' } })
  })

  it('reports JSON for a usage error that happens while reading flags', async () => {
    const h = await harness()
    await expect(runCli(['documents', 'delete', 'doc', '--json', '--revision'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.envelope().error.type).toBe('MISSING_ARGUMENT')
  })

  it('does not treat --json after -- as the JSON flag', async () => {
    const h = await harness()
    await expect(runCli(['documents', 'import', '--', '--json'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.out).toEqual([])
    expect(h.err[0]).toContain('--json')
  })

  it('prints a one-line reason before help for an unknown command', async () => {
    const h = await harness()
    await expect(runCli(['bogus'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.err[0]!.split('\n')[0]).toBe("Unknown command 'bogus'.")
    expect(h.err[0]).toContain('Usage: extrabrain')
  })

  it('suggests a close command', async () => {
    const h = await harness()
    await expect(runCli(['--json', 'documents', 'serch', 'x'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    const body = h.envelope()
    expect(body.error).toMatchObject({ type: 'UNKNOWN_COMMAND', details: { suggestion: 'documents search' } })
  })

  it('keeps the success envelope unchanged', async () => {
    const h = await harness({ json: vi.fn(async () => ({ documents: [] })) })
    await expect(runCli(['--json', 'documents', 'list'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(h.envelope()).toEqual({
      code: 0,
      data: { documents: [], totalCount: 0, nextCursor: null, truncated: false, nextCommand: null },
      message: 'Listed 0 of 0 documents.'
    })
  })

  it('marks connection timeouts retryable only for reads', async () => {
    const timeout = (method: string) => async () => { throw new CliApiError('REQUEST_TIMEOUT', 'ExtraBrain took too long to respond.', null, { method }, method === 'GET') }
    const read = await harness({ json: vi.fn(timeout('GET')) })
    await expect(runCli(['--json', 'documents', 'list'], read.dependencies)).resolves.toBe(CliExitCode.APP_NOT_RUNNING)
    expect(read.envelope().error).toMatchObject({ type: 'REQUEST_TIMEOUT', retryable: true })
    const write = await harness({ json: vi.fn(timeout('DELETE')) })
    await expect(runCli(['--json', 'documents', 'delete', '--revision', '1', 'doc'], write.dependencies)).resolves.toBe(CliExitCode.APP_NOT_RUNNING)
    expect(write.envelope().error).toMatchObject({ type: 'REQUEST_TIMEOUT', retryable: false })
  })
})

describe('command table', () => {
  it.each(COMMANDS.map((spec) => [spec.id, spec.words] as const))('%s rejects an unknown flag before any request', async (_id, words) => {
    const h = await harness(appClosed())
    await expect(runCli(['--json', ...words, '--not-a-flag'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(h.discovery).not.toHaveBeenCalled()
    expect(h.update).not.toHaveBeenCalled()
    expect(h.envelope().error.type).toBe('UNKNOWN_FLAG')
  })

  it('lists every visible command in help', async () => {
    const h = await harness()
    await expect(runCli(['--help'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    for (const spec of COMMANDS.filter((command) => !command.hidden)) expect(h.out[0]).toContain(spec.usage)
  })
})
