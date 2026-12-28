import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode } from '../src/types'

const capabilities = (scoped: boolean) => ({
  apiVersion: 'v1',
  available: true,
  capabilities: { indexedSearch: true, documentGroups: true, documentSearchScope: scoped }
})

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

const run = async (args: string[], options: { scoped?: boolean } = {}) => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-scope-'))
  directories.push(directory)
  const out: string[] = []
  const err: string[] = []
  const json = vi.fn(async (path: string) =>
    path === '/api/v1/document-groups'
      ? { groups: [{ id: 'grp_1', name: 'Monzo interview' }, { id: 'grp_2', name: 'Other' }] }
      : { results: [{ documentId: 'doc_1', text: 'passage' }] })
  const client = { discovery: vi.fn(async () => capabilities(options.scoped ?? true)), json }
  const code = await runCli(['--json', ...args], {
    apiFactory: () => client as unknown as DocumentApiClient,
    credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
    output: { write: (value) => out.push(value), error: (value) => err.push(value) },
    resumeStore: new ResumeStore(join(directory, 'state'))
  })
  return { code, paths: json.mock.calls.map(([path]) => path), body: () => JSON.parse((out[0] ?? err[0])!) as Record<string, any> }
}

describe('documents search scope', () => {
  it('searches only the listed documents', async () => {
    const r = await run(['documents', 'search', '--documents', 'doc_1, doc_2,doc_1', 'release risks'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.paths).toEqual(['/api/v1/documents/search?q=release+risks&limit=10&documentIds=doc_1%2Cdoc_2'])
  })

  it('resolves a group name to its ID', async () => {
    const r = await run(['documents', 'search', '--group', 'Monzo interview', 'q'])
    expect(r.paths).toEqual(['/api/v1/document-groups', '/api/v1/documents/search?q=q&limit=10&groupId=grp_1'])
  })

  it('passes a group ID as given', async () => {
    const r = await run(['documents', 'search', '--group-id', 'grp_2', 'q'])
    expect(r.paths).toEqual(['/api/v1/documents/search?q=q&limit=10&groupId=grp_2'])
  })

  it('reports a group name that does not exist', async () => {
    const r = await run(['documents', 'search', '--group', 'Missing', 'q'])
    expect(r.code).not.toBe(CliExitCode.SUCCESS)
    expect(r.body().error.type).toBe('GROUP_NOT_FOUND')
    expect(r.paths).toEqual(['/api/v1/document-groups'])
  })

  it('rejects more than one scope', async () => {
    const r = await run(['documents', 'search', '--documents', 'doc_1', '--group-id', 'grp_1', 'q'])
    expect(r.code).toBe(CliExitCode.USAGE)
    expect(r.paths).toEqual([])
  })

  it('needs an app that can limit a search', async () => {
    const r = await run(['documents', 'search', '--group-id', 'grp_1', 'q'], { scoped: false })
    expect(r.code).not.toBe(CliExitCode.SUCCESS)
    expect(r.paths).toEqual([])
  })

  it('keeps an unscoped search working on an app without scope support', async () => {
    const r = await run(['documents', 'search', 'q'], { scoped: false })
    expect(r.code).toBe(CliExitCode.SUCCESS)
  })
})
