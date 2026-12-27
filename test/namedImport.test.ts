import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode } from '../src/types'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

const harness = async (documentImportName = true) => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-named-'))
  directories.push(directory)
  const files = [join(directory, 'one.md'), join(directory, 'two.md')]
  await Promise.all(files.map((file) => writeFile(file, file)))
  const store = new ResumeStore(join(directory, 'state'))
  const output: string[] = []
  const items: Array<Record<string, unknown>> = []
  const json = vi.fn(async (path: string, init?: RequestInit): Promise<Record<string, unknown>> => {
    if (path.endsWith('/batches')) return { batch: { id: 'batch-1' } }
    items.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return { documentId: 'document-1', operationId: 'operation-1' }
  })
  const upload = vi.fn(async () => ({ status: 'completed' }))
  const discovery = async () => ({ apiVersion: 'v1', available: true, capabilities: { documentImport: true, documentImportName } })
  const dependencies = {
    apiFactory: () => ({ discovery, json, upload }) as unknown as DocumentApiClient,
    credentialStore: { read: () => ({ status: 'found' as const, value: 'test-token' }), write: () => {}, clear: () => {} },
    output: { write: (value: string) => output.push(value), error: (value: string) => output.push(value) },
    resumeStore: store
  }
  const run = (args: string[]) => runCli(['--json', 'documents', ...args], dependencies)
  const resumeId = async () => (await readdir(join(directory, 'state')))[0]!.replace('.json', '')
  return { files, items, json, output, resumeId, run, upload }
}

describe('documents import --name', () => {
  it('sends the name, and sends it again when the import is resumed', async () => {
    const h = await harness()
    h.upload.mockRejectedValueOnce(new Error('connection lost'))
    expect(await h.run(['import', '--name', 'Ledger deep dive', '--', h.files[0]!])).toBe(CliExitCode.PARTIAL_SUCCESS)
    expect(await h.run(['resume', await h.resumeId()])).toBe(0)
    expect(h.items.map(({ displayName }) => displayName)).toEqual(['Ledger deep dive', 'Ledger deep dive'])
  })

  it('leaves the name out when none is given', async () => {
    const h = await harness()
    expect(await h.run(['import', '--', ...h.files])).toBe(0)
    expect(h.items).toHaveLength(2)
    expect(h.items.some((item) => 'displayName' in item)).toBe(false)
  })

  it('shows the name in a dry run', async () => {
    const h = await harness()
    expect(await h.run(['import', '--dry-run', '--name', 'Ledger deep dive', '--', h.files[0]!])).toBe(0)
    expect(JSON.parse(h.output.at(-1)!)).toMatchObject({ data: { displayName: 'Ledger deep dive' } })
    expect(h.items).toEqual([])
  })

  it('rejects a name for several files and an unusable name before any request', async () => {
    const h = await harness()
    expect(await h.run(['import', '--name', 'Both', '--', ...h.files])).toBe(2)
    expect(await h.run(['import', '--name', '  ', '--', h.files[0]!])).toBe(2)
    expect(await h.run(['import', '--name', 'x'.repeat(256), '--', h.files[0]!])).toBe(2)
    expect(h.json).not.toHaveBeenCalled()
  })

  it('stops before importing when the app is too old to use the name', async () => {
    const h = await harness(false)
    expect(await h.run(['import', '--name', 'Ledger deep dive', '--', h.files[0]!])).toBe(8)
    expect(h.output.at(-1)).toContain('naming an imported document needs a newer ExtraBrain app')
    expect(h.json).not.toHaveBeenCalled()
  })
})
