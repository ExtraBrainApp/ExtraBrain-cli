import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliApiError, type DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode } from '../src/types'

const CAPABILITIES = ['documentGroups', 'documentGroupDelete', 'documentMetadata']
const discovery = (capabilities = CAPABILITIES) => ({
  apiVersion: 'v1', available: true, capabilities: Object.fromEntries(capabilities.map((name) => [name, true]))
})

const GROUP = { id: 'grp_1', name: 'Acme interview', revision: 3, memberCount: 2, createdAt: 1, updatedAt: 2 }
const DOCUMENTS = [
  { id: 'doc_1', fileName: 'resume.pdf', displayName: 'Resume', extractionStatus: 'indexed', revision: 1, groupId: 'grp_1', fileSize: 10 },
  { id: 'doc_2', fileName: 'notes.md', displayName: 'Notes', extractionStatus: 'failed', revision: 2, groupId: 'grp_1', fileSize: 20 },
  { id: 'doc_3', fileName: 'other.md', displayName: 'Other', extractionStatus: 'indexed', revision: 1, groupId: null, fileSize: 30 }
]
const DELETED = { status: 'deleted', replayed: false, groupId: 'grp_1', groupName: 'Acme interview', deletedRevision: 3, deletedDocumentIds: ['doc_1', 'doc_2'], cleanupState: 'complete' }

const apiError = (status: number, code: string, message: string, retryable = false, details?: Record<string, unknown>) =>
  new CliApiError(code, message, status, details, retryable)

interface MockOptions {
  capabilities?: string[]
  /** What the group read returns, or the error it fails with. */
  group?: unknown
  /** What the DELETE returns, or the error it fails with. */
  remove?: unknown
  documents?: unknown[]
}

const calls: { method: string; path: string; headers?: Record<string, string> }[] = []
afterEach(() => {
  calls.length = 0
})

const run = async (args: string[], options: MockOptions = {}) => {
  const out: string[] = []
  const err: string[] = []
  const respond = (value: unknown) => {
    if (value instanceof Error) throw value
    return value
  }
  const json = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ method, path, ...(init?.headers ? { headers: init.headers as Record<string, string> } : {}) })
    if (method === 'GET' && path === '/api/v1/document-groups/grp_1') return respond(options.group ?? { group: GROUP })
    if (method === 'GET' && path === '/api/v1/documents') return { documents: options.documents ?? DOCUMENTS, groups: [GROUP] }
    if (method === 'DELETE' && path === '/api/v1/document-groups/grp_1') return respond(options.remove ?? DELETED)
    throw apiError(404, 'GROUP_NOT_FOUND', 'Document group was not found')
  })
  const client = { discovery: vi.fn(async () => discovery(options.capabilities)), json }
  const code = await runCli(args, {
    apiFactory: () => client as unknown as DocumentApiClient,
    credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
    output: { write: (value) => out.push(value), error: (value) => err.push(value) },
    resumeStore: new ResumeStore('/nonexistent-extrabrain-state'),
    env: {}
  })
  return { code, body: out[0]?.startsWith('{') ? JSON.parse(out[0]) : undefined, out, err, client }
}

const deletes = () => calls.filter((call) => call.method === 'DELETE')
const DELETE_GROUP = ['--json', 'documents', 'groups', 'delete']

describe('documents groups delete: arguments', () => {
  it('requires --revision or --force-latest before any request, and says how to look first', async () => {
    const result = await run([...DELETE_GROUP, 'grp_1'])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(result.body.error).toMatchObject({ type: 'MISSING_ARGUMENT', details: { alternatives: ['--revision <n>', '--force-latest'] } })
    expect(result.body.error.hint).toContain('extrabrain --json documents groups delete --dry-run --force-latest grp_1')
    expect(result.body.error.hint).toContain('every document in it')
    expect(result.client.discovery).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('requires the same for a dry run, as every guarded write does', async () => {
    const result = await run([...DELETE_GROUP, '--dry-run', 'grp_1'])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(calls).toEqual([])
  })

  it.each([
    [['--revision', '3', '--force-latest', 'grp_1'], 'INVALID_VALUE'],
    [['--revision', 'x', 'grp_1'], 'INVALID_VALUE'],
    [['--revision', '3', '--request-id', 'k'.repeat(257), 'grp_1'], 'INVALID_VALUE'],
    [['--revision', '3', '--yes', 'grp_1'], 'UNKNOWN_FLAG'],
    [['--revision', '3'], 'MISSING_ARGUMENT'],
    [['--revision', '3', 'grp_1', 'grp_2'], 'UNEXPECTED_ARGUMENT']
  ])('rejects %j with %s before any request', async (args, type) => {
    const result = await run([...DELETE_GROUP, ...args])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(result.body.error.type).toBe(type)
    expect(result.client.discovery).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('suggests the delete command for an unknown documents groups word', async () => {
    const result = await run(['--json', 'documents', 'groups', 'delet', 'grp_1'])
    expect(result.code).toBe(CliExitCode.USAGE)
    expect(result.body.error).toMatchObject({ type: 'UNKNOWN_COMMAND', details: { suggestion: 'documents groups delete' } })
  })
})

describe('documents groups delete: capability gate', () => {
  it.each([
    [['--dry-run', '--force-latest', 'grp_1']],
    [['--revision', '3', 'grp_1']]
  ])('fails with exit 8 on an app without documentGroupDelete (%j) and sends nothing', async (args) => {
    const result = await run([...DELETE_GROUP, ...args], { capabilities: ['documentGroups', 'documentMetadata'] })
    expect(result.code).toBe(CliExitCode.UNSUPPORTED)
    expect(result.body.error).toMatchObject({ type: 'UNSUPPORTED_CAPABILITY', details: { capability: 'documentGroupDelete' } })
    expect(result.body.error.message).toContain('newer ExtraBrain app')
    expect(result.body.error.hint).toContain('Update the ExtraBrain app')
    expect(calls).toEqual([])
  })
})

describe('documents groups delete: dry run', () => {
  it('names the group and every document it would delete, and changes nothing', async () => {
    const result = await run([...DELETE_GROUP, '--dry-run', '--force-latest', 'grp_1'])
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(result.body.data).toEqual({
      dryRun: true,
      displayName: 'Acme interview',
      wouldDelete: {
        id: 'grp_1', displayName: 'Acme interview', revision: 3, memberCount: 2, documentCount: 2,
        documents: [
          { id: 'doc_1', displayName: 'Resume', fileName: 'resume.pdf', extractionStatus: 'indexed', revision: 1 },
          { id: 'doc_2', displayName: 'Notes', fileName: 'notes.md', extractionStatus: 'failed', revision: 2 }
        ]
      }
    })
    expect(result.body.message).toBe("Dry run: would delete group 'Acme interview' (grp_1) at revision 3 and all 2 documents in it. Nothing was changed.")
    expect(deletes()).toEqual([])
  })

  it('names a single document plainly', async () => {
    const result = await run([...DELETE_GROUP, '--dry-run', '--force-latest', 'grp_1'], { group: { group: { ...GROUP, memberCount: 1 } }, documents: DOCUMENTS.slice(0, 1) })
    expect(result.body.message).toBe("Dry run: would delete group 'Acme interview' (grp_1) at revision 3 and the 1 document in it. Nothing was changed.")
  })

  it('accepts the current --revision', async () => {
    const result = await run([...DELETE_GROUP, '--dry-run', '--revision', '3', 'grp_1'])
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(result.body.data.wouldDelete.revision).toBe(3)
  })

  it('fails a stale --revision with exit 5, as the delete would', async () => {
    const result = await run([...DELETE_GROUP, '--dry-run', '--revision', '2', 'grp_1'])
    expect(result.code).toBe(CliExitCode.CONFLICT)
    expect(result.body.error).toMatchObject({ type: 'GROUP_REVISION_CONFLICT', details: { currentRevision: 3, expectedRevision: 2 } })
    expect(result.body.error.hint).toContain('`extrabrain --json documents groups delete --dry-run --force-latest grp_1`')
    expect(deletes()).toEqual([])
  })

  it('shows an empty group in text mode', async () => {
    const result = await run(['documents', 'groups', 'delete', '--dry-run', '--force-latest', 'grp_1'], {
      group: { group: { ...GROUP, memberCount: 0 } },
      documents: DOCUMENTS.slice(2)
    })
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(result.out.join('\n')).toMatch(/wouldDelete\.memberCount:\s+0/)
    expect(result.out.join('\n')).toMatch(/wouldDelete\.documents:\s+\(none\)/)
    expect(result.out.join('\n')).toContain("Dry run: would delete empty group 'Acme interview' (grp_1) at revision 3. Nothing was changed.")
  })
})

describe('documents groups delete: delete', () => {
  it('sends the given revision and an idempotency key derived from the group and revision', async () => {
    const first = await run([...DELETE_GROUP, '--revision', '3', 'grp_1'])
    expect(first.code).toBe(CliExitCode.SUCCESS)
    const [call] = deletes()
    expect(call!.headers!['x-extrabrain-expected-revision']).toBe('3')
    const key = call!.headers!['x-idempotency-key']!
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(first.body.data).toEqual({ ...DELETED, displayName: 'Acme interview', expectedRevision: 3, requestId: key })
    expect(first.body.message).toBe("Deleted group 'Acme interview' (grp_1) and 2 documents in it at expected revision 3.")
    calls.length = 0
    await run([...DELETE_GROUP, '--revision', '3', 'grp_1'])
    expect(deletes()[0]!.headers!['x-idempotency-key']).toBe(key)
  })

  it('names an empty group as empty', async () => {
    const result = await run([...DELETE_GROUP, '--revision', '3', 'grp_1'], { remove: { ...DELETED, deletedDocumentIds: [], cleanupState: 'not_required' } })
    expect(result.body.message).toBe("Deleted empty group 'Acme interview' (grp_1) at expected revision 3.")
  })

  it('reads the current revision for --force-latest and says so', async () => {
    const result = await run([...DELETE_GROUP, '--force-latest', 'grp_1'])
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /api/v1/document-groups/grp_1', 'DELETE /api/v1/document-groups/grp_1'])
    expect(deletes()[0]!.headers!['x-extrabrain-expected-revision']).toBe('3')
    expect(result.body.data).toMatchObject({ forcedLatest: true, expectedRevision: 3 })
    expect(result.body.message).toContain('at the latest revision 3 (--force-latest)')
  })

  it('uses --request-id as the idempotency key', async () => {
    const result = await run([...DELETE_GROUP, '--revision', '3', '--request-id', 'agent-key-1', 'grp_1'])
    expect(deletes()[0]!.headers!['x-idempotency-key']).toBe('agent-key-1')
    expect(result.body.data.requestId).toBe('agent-key-1')
  })

  it('replays a delete that already went through when the same command is repeated, naming the group', async () => {
    const result = await run([...DELETE_GROUP, '--revision', '3', 'grp_1'], {
      group: apiError(409, 'GROUP_DELETED', 'Document group was deleted'),
      remove: { ...DELETED, replayed: true }
    })
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(result.body.data).toMatchObject({ replayed: true, displayName: 'Acme interview' })
    expect(result.body.data).not.toHaveProperty('nameUnknown')
    expect(result.body.message).toBe("Deleted group 'Acme interview' (grp_1) and 2 documents in it at expected revision 3 (replayed).")
  })

  it.each([
    ['omits groupName', (({ groupName: _, ...rest }) => rest)(DELETED)],
    ['sends groupName null', { ...DELETED, groupName: null }]
  ])('says the name is unknown, never shows the ID as a name, when a replay from an app that %s', async (_, remove) => {
    const result = await run([...DELETE_GROUP, '--revision', '3', 'grp_1'], {
      group: apiError(409, 'GROUP_DELETED', 'Document group was deleted'),
      remove: { ...remove, replayed: true }
    })
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(result.body.data).toMatchObject({ replayed: true, groupId: 'grp_1', displayName: null, nameUnknown: true })
    expect(result.body.message).toBe(
      'Deleted group grp_1 and 2 documents in it at expected revision 3 (replayed). This ExtraBrain app does not report the name of a group that was already deleted.'
    )
  })

  it.each([
    ['pending', 'still removing the stored files'],
    ['failed', 'could not remove some stored files']
  ])('reports cleanupState %s without failing', async (cleanupState, note) => {
    const result = await run([...DELETE_GROUP, '--revision', '3', 'grp_1'], { remove: { ...DELETED, cleanupState } })
    expect(result.code).toBe(CliExitCode.SUCCESS)
    expect(result.body.data.cleanupState).toBe(cleanupState)
    expect(result.body.message).toContain(note)
  })

  it('rejects a response that does not confirm the deletion', async () => {
    const result = await run([...DELETE_GROUP, '--revision', '3', 'grp_1'], { remove: { ok: true } })
    expect(result.code).toBe(CliExitCode.FAILURE)
    expect(result.body.error.type).toBe('INVALID_RESPONSE')
  })
})

describe('documents groups delete: app errors', () => {
  it.each([
    ['delete', apiError(400, 'INVALID_REQUEST', 'X-Idempotency-Key is required'), CliExitCode.FAILURE, 'Update the ExtraBrain app and the CLI'],
    ['read', apiError(404, 'GROUP_NOT_FOUND', 'Document group was not found'), CliExitCode.NOT_FOUND, 'extrabrain --json documents groups'],
    ['delete', apiError(404, 'GROUP_NOT_FOUND', 'Document group was not found'), CliExitCode.NOT_FOUND, 'extrabrain --json documents groups'],
    ['delete', apiError(409, 'GROUP_DELETED', 'Document group was deleted'), CliExitCode.NOT_FOUND, 'already deleted'],
    ['delete', apiError(409, 'GROUP_REVISION_CONFLICT', 'Document group revision changed', true, { currentRevision: 4 }), CliExitCode.CONFLICT, 'confirm the documents it lists with the user'],
    ['delete', apiError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key was used for a different request'), CliExitCode.CONFLICT, 'Pass a new --request-id']
  ])('maps a %s failure %s to its exit code and next step', async (stage, error, code, hint) => {
    const result = await run([...DELETE_GROUP, '--revision', '3', 'grp_1'], stage === 'read' ? { group: error } : { remove: error })
    expect(result.code).toBe(code)
    expect(result.body.error).toMatchObject({ type: (error as CliApiError).code, message: (error as CliApiError).message, retryable: (error as CliApiError).retryable })
    expect(result.body.error.hint).toContain(hint)
    if ((error as CliApiError).code === 'GROUP_REVISION_CONFLICT') {
      expect(result.body.error.details).toEqual({ currentRevision: 4, groupId: 'grp_1', expectedRevision: 3 })
      expect(result.body.error.hint).toContain('--dry-run --force-latest grp_1`')
    }
  })

  it('reports an already deleted group on --force-latest without sending a delete', async () => {
    const result = await run([...DELETE_GROUP, '--force-latest', 'grp_1'], { group: apiError(409, 'GROUP_DELETED', 'Document group was deleted') })
    expect(result.code).toBe(CliExitCode.NOT_FOUND)
    expect(result.body.error.type).toBe('GROUP_DELETED')
    expect(deletes()).toEqual([])
  })

  it('reports an already deleted group on a dry run', async () => {
    const result = await run([...DELETE_GROUP, '--dry-run', '--revision', '3', 'grp_1'], { group: apiError(409, 'GROUP_DELETED', 'Document group was deleted') })
    expect(result.code).toBe(CliExitCode.NOT_FOUND)
    expect(deletes()).toEqual([])
  })
})

describe('documents groups delete: help', () => {
  it('says the documents are deleted too and how to delete safely', async () => {
    const result = await run(['help', 'documents', 'groups', 'delete'])
    const text = result.out.join('\n')
    expect(text).toContain('documents groups delete <group-id> (--revision <n> | --force-latest)')
    expect(text).toContain('removes the group AND every document in it')
    expect(text).toContain('--dry-run --force-latest first')
  })
})
