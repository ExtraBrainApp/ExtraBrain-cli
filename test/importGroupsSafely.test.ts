import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliApiError, DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

const CAPABILITIES = {
  documentImport: true, documentGroups: true, documentGroupCreateOnly: true, documentMetadata: true, documentMove: true
}

const harness = async (respond: (path: string, body: Record<string, unknown>) => Record<string, unknown> | undefined = () => undefined) => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-safe-groups-'))
  directories.push(directory)
  const source = join(directory, 'notes.md')
  await writeFile(source, '# Notes')
  const store = new ResumeStore(join(directory, 'state'))
  const output: string[] = []
  const requests: Array<{ path: string; method: string; body: Record<string, unknown> }> = []
  const discovery = vi.fn(async () => ({ apiVersion: 'v1', available: true, capabilities: { ...CAPABILITIES } as Record<string, boolean> }))
  const json = vi.fn(async (path: string, init?: RequestInit): Promise<Record<string, unknown>> => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    requests.push({ path, method: init?.method ?? 'GET', body })
    const custom = respond(path, body)
    if (custom) return custom
    if (path.endsWith('/resolve')) return { created: true, group: { id: 'group-1', name: 'Monzo', memberCount: 0 } }
    if (path.endsWith('/batches')) return { batch: { id: 'batch-1' } }
    return { status: 'accepted', documentId: 'document-1', operationId: 'operation-1' }
  })
  const upload = vi.fn(async () => ({ status: 'completed' }))
  const api = { discovery, json, upload } as unknown as DocumentApiClient
  const dependencies = {
    apiFactory: () => api,
    credentialStore: { read: () => ({ status: 'found' as const, value: 'test-token' }), write: () => {}, clear: () => {} },
    output: { write: (value: string) => output.push(value), error: (value: string) => output.push(value) },
    resumeStore: store
  }
  const run = (args: string[]) => runCli(['--json', 'documents', ...args], dependencies)
  const last = () => JSON.parse(output.at(-1)!) as { code: number; data: Record<string, any>; message: string; error?: { type: string; hint: string } }
  const saved = async () => store.load((await readdir(join(directory, 'state')))[0].replace('.json', ''))
  return { source, requests, discovery, json, upload, run, last, saved }
}

describe('imports into existing groups', () => {
  it('says when a group name found a group that already had documents', async () => {
    const h = await harness((path) => path.endsWith('/resolve')
      ? { created: false, group: { id: 'group-1', name: 'Monzo', memberCount: 3 } }
      : undefined)
    expect(await h.run(['import', '--group', 'monzo', '--', h.source])).toBe(0)
    expect(h.last().data.group).toEqual({ id: 'group-1', name: 'Monzo', created: false, existingDocumentCount: 3 })
    expect(h.last().message).toContain('into existing group “Monzo” (group-1)')
    expect(h.last().message).toContain('already had 3 documents; use --new-group')
    expect((await h.saved()).group?.existingDocumentCount).toBe(3)
  })

  it('keeps the plain result for a new group and for apps that do not report created', async () => {
    const h = await harness()
    expect(await h.run(['import', '--group', 'Monzo', '--', h.source])).toBe(0)
    expect(h.last().data.group).toEqual({ id: 'group-1', name: 'Monzo' })
    expect(h.last().message).not.toContain('existing')
  })

  it('asks for a new group with --new-group and stops on an existing name', async () => {
    const h = await harness((path) => {
      if (path.endsWith('/resolve')) throw new CliApiError('GROUP_NAME_CONFLICT', 'A document group with this name already exists', 409)
      return undefined
    })
    expect(await h.run(['import', '--new-group', 'Monzo', '--', h.source])).toBe(5)
    expect(h.requests[0].body).toMatchObject({ name: 'Monzo', createOnly: true })
    expect(h.last().error?.hint).toContain('pass --group instead of --new-group')
    expect(h.last().message).not.toContain('Resume with')
    expect(h.requests.some(({ path }) => path.endsWith('/batches'))).toBe(false)
    expect((await h.saved()).group).toMatchObject({ createOnly: true, selector: { kind: 'name', value: 'Monzo' } })
  })

  it('needs a newer app for --new-group and rejects it with another group flag', async () => {
    const h = await harness()
    h.discovery.mockResolvedValue({ apiVersion: 'v1', available: true, capabilities: { ...CAPABILITIES, documentGroupCreateOnly: false } })
    expect(await h.run(['import', '--new-group', 'Monzo', '--', h.source])).toBe(8)
    expect(h.json).not.toHaveBeenCalled()
    expect(await h.run(['import', '--new-group', 'Monzo', '--group', 'Monzo', '--', h.source])).toBe(2)
  })

  it('reports an existing name in a --new-group dry run without changing anything', async () => {
    const h = await harness((path) => path.endsWith('/document-groups')
      ? { groups: [{ id: 'group-1', name: 'Monzo', memberCount: 2 }] }
      : undefined)
    expect(await h.run(['import', '--dry-run', '--new-group', ' MONZO ', '--', h.source])).toBe(5)
    expect(h.last().error?.type).toBe('GROUP_NAME_CONFLICT')
    expect(await h.run(['import', '--dry-run', '--group', 'monzo', '--', h.source])).toBe(0)
    expect(h.last().data.wouldImport.group).toEqual({ id: 'group-1', name: 'Monzo', wouldCreate: false, existingDocumentCount: 2 })
    expect(h.requests.every(({ method }) => method === 'GET')).toBe(true)
  })
})

describe('identical re-imports', () => {
  it('counts a file the app reports as unchanged as success, without uploading or retrying it', async () => {
    const h = await harness((path) => path.endsWith('/items')
      ? { status: 'unchanged', operationId: 'operation-1', existingDocumentId: 'document-9' }
      : undefined)
    expect(await h.run(['import', '--', h.source])).toBe(0)
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.last().data).toMatchObject({ succeeded: 0, unchanged: 1, failed: 0 })
    expect(h.last().data.items[0]).toMatchObject({ status: 'unchanged', documentId: 'document-9', existingDocumentId: 'document-9' })
    expect(h.last().message).toBe('Imported 0 file(s); 1 already there, unchanged.')
    const manifest = await h.saved()
    h.json.mockClear()
    expect(await h.run(['resume', manifest.id])).toBe(0)
    expect(h.json.mock.calls.some(([path]) => String(path).endsWith('/items'))).toBe(false)
  })
})

describe('documents move', () => {
  const documents = {
    documents: [
      { id: 'doc-1', displayName: 'Notes', groupId: 'group-1', revision: 4 },
      { id: 'doc-2', displayName: 'Stories', groupId: null, revision: 2 }
    ]
  }
  const groups = { groups: [{ id: 'group-2', name: 'Second round', memberCount: 1 }] }
  const moveHarness = (onMove: (body: Record<string, unknown>) => Record<string, unknown> = (body) => ({
    status: 'moved', replayed: false, groupId: body.groupId,
    documents: (body.documents as Array<{ id: string }>).filter(({ id }) => id !== 'doc-2' || body.groupId !== null).map(({ id }) => ({ id })),
    unchangedDocumentIds: body.groupId === null ? ['doc-2'] : []
  })) => harness((path, body) => {
    if (path === '/api/v1/documents') return documents
    if (path === '/api/v1/document-groups') return groups
    if (path === '/api/v1/document-groups/group-2') return { group: groups.groups[0] }
    if (path === '/api/v1/documents/move') return onMove(body)
    return undefined
  })

  it('moves to Ungrouped with the current revisions and keeps document IDs', async () => {
    const h = await moveHarness()
    expect(await h.run(['move', '--ungrouped', '--force-latest', 'doc-1', 'doc-2'])).toBe(0)
    const move = h.requests.find(({ path }) => path.endsWith('/move'))!
    expect(move.body).toEqual({
      idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      groupId: null,
      documents: [{ id: 'doc-1', expectedRevision: 4 }, { id: 'doc-2', expectedRevision: 2 }]
    })
    expect(h.last().message).toBe('Moved 1 document to Ungrouped; 1 already there. Document IDs are unchanged.')
    expect(h.last().data).toMatchObject({ group: null, forcedLatest: true })
  })

  it('finds a group by name the way the app compares names, and passes one revision', async () => {
    const h = await moveHarness()
    expect(await h.run(['move', '--group', ' second ROUND ', '--revision', '4', '--allow-same-name', 'doc-1'])).toBe(0)
    expect(h.requests.find(({ path }) => path.endsWith('/move'))!.body).toMatchObject({
      groupId: 'group-2', allowSameName: true, documents: [{ id: 'doc-1', expectedRevision: 4 }]
    })
    expect(h.last().message).toContain("to group 'Second round' (group-2)")
    expect(await h.run(['move', '--group', 'Third round', '--force-latest', 'doc-1'])).toBe(9)
  })

  it('checks the destination and revision flags before talking to the app', async () => {
    const h = await moveHarness()
    expect(await h.run(['move', '--force-latest', 'doc-1'])).toBe(2)
    expect(await h.run(['move', '--ungrouped', 'doc-1'])).toBe(2)
    expect(await h.run(['move', '--ungrouped', '--group-id', 'group-2', '--force-latest', 'doc-1'])).toBe(2)
    expect(await h.run(['move', '--ungrouped', '--revision', '4', 'doc-1', 'doc-2'])).toBe(2)
    expect(await h.run(['move', '--ungrouped', '--force-latest', 'doc-1', 'doc-1'])).toBe(2)
    expect(h.json).not.toHaveBeenCalled()
    h.discovery.mockResolvedValue({ apiVersion: 'v1', available: true, capabilities: { ...CAPABILITIES, documentMove: false } })
    expect(await h.run(['move', '--ungrouped', '--force-latest', 'doc-1'])).toBe(8)
  })

  it('describes a move in a dry run and sends nothing', async () => {
    const h = await moveHarness()
    expect(await h.run(['move', '--dry-run', '--group-id', 'group-2', '--force-latest', 'doc-1', 'doc-2'])).toBe(0)
    expect(h.last().message).toBe("Dry run: would move 2 documents to group 'Second round' (group-2). Nothing was changed.")
    expect(h.requests.every(({ method }) => method === 'GET')).toBe(true)
    expect(await h.run(['move', '--dry-run', '--ungrouped', '--revision', '3', 'doc-1'])).toBe(5)
  })

  it('explains a conflict that moved nothing', async () => {
    const h = await moveHarness(() => {
      throw new CliApiError('NAME_CONFLICT', 'The destination has this name', 409, { documentId: 'doc-1', existingDocumentId: 'doc-7' })
    })
    expect(await h.run(['move', '--group-id', 'group-2', '--force-latest', 'doc-1'])).toBe(5)
    expect(h.last().error?.hint).toContain('pass --allow-same-name')
  })
})
