import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode } from '../src/types'

const DISCOVERY = {
  apiVersion: 'v1',
  sessionApiVersion: 'v1',
  available: true,
  capabilities: Object.fromEntries(
    ['documentMetadata', 'extractedText', 'indexedSearch', 'sessionMetadata', 'sessionSearch', 'sessionData', 'analysisData'].map((name) => [name, true])
  )
}

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

const run = async (args: string[], respond: (path: string) => unknown) => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-bounds-'))
  directories.push(directory)
  const out: string[] = []
  const err: string[] = []
  const json = vi.fn(async (path: string) => respond(path))
  const client = { discovery: vi.fn(async () => DISCOVERY), json }
  const code = await runCli(args, {
    apiFactory: () => client as unknown as DocumentApiClient,
    credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
    output: { write: (value) => out.push(value), error: (value) => err.push(value) },
    resumeStore: new ResumeStore(join(directory, 'state'))
  })
  const paths = json.mock.calls.map(([path]) => path)
  return { code, out, err, paths, body: () => JSON.parse(out[0]!) as Record<string, any> }
}

const TEXT = 'a'.repeat(45_000)
const textPage = (path: string) => {
  const url = new URL(path, 'http://fixture')
  const offset = Number(url.searchParams.get('offset') ?? 0)
  const maxChars = Number(url.searchParams.get('maxChars') ?? 10_000)
  return {
    documentId: 'doc_1',
    generation: 2,
    offset,
    text: TEXT.slice(offset, offset + maxChars),
    nextOffset: offset + maxChars < TEXT.length ? offset + maxChars : null,
    totalChars: TEXT.length
  }
}

const doc = (index: number) => ({
  id: `doc_${index}`, fileName: `f${index}.md`, displayName: `Doc ${index}`, description: 'd', extractionStatus: 'indexed',
  revision: 1, indexGeneration: 2, groupId: null
})
const DOCUMENTS = Array.from({ length: 60 }, (_, index) => doc(index))
const GROUPS = [{ id: 'g1', name: 'Group' }]

const hit = (index: number) => ({
  documentId: `doc_${index}`, documentName: `Doc ${index}`, description: 'd', chunkId: `c${index}`, chunkIndex: 0, content: 'text', score: 1
})
const searchResults = (path: string) => {
  const limit = Number(new URL(path, 'http://fixture').searchParams.get('limit') ?? 10)
  return { results: Array.from({ length: Math.min(limit, 30) }, (_, index) => hit(index)) }
}

describe('documents text bounds', () => {
  it('reads 20000 characters by default and returns the next step', async () => {
    const r = await run(['--json', 'documents', 'text', '--generation', '2', 'doc_1'], textPage)
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.paths).toEqual(['/api/v1/documents/doc_1/text?generation=2&maxChars=20000'])
    const { data } = r.body()
    expect(data.text).toHaveLength(20_000)
    expect(data).toMatchObject({
      offset: 0,
      nextOffset: 20_000,
      totalChars: 45_000,
      truncated: true,
      nextCommand: 'extrabrain --json documents text --generation 2 --offset 20000 doc_1'
    })
    expect(r.body().message).toBe('Characters 0-20000 of 45000. Next: extrabrain --json documents text --generation 2 --offset 20000 doc_1')
  })

  it('reports the last page as not truncated', async () => {
    const r = await run(['--json', 'documents', 'text', '--generation', '2', '--offset', '40000', 'doc_1'], textPage)
    expect(r.body().data).toMatchObject({ nextOffset: null, truncated: false, nextCommand: null })
  })

  it('keeps an explicit --max-chars in the next command', async () => {
    const r = await run(['--json', 'documents', 'text', '--generation', '2', '--max-chars', '5000', 'doc_1'], textPage)
    expect(r.body().data.nextCommand).toBe('extrabrain --json documents text --generation 2 --max-chars 5000 --offset 5000 doc_1')
  })

  it('prints the text on stdout and a one-line next step on stderr in text mode', async () => {
    const r = await run(['documents', 'text', '--generation', '2', 'doc_1'], textPage)
    expect(r.out).toEqual(['a'.repeat(20_000)])
    expect(r.err).toHaveLength(1)
    expect(r.err[0]).not.toContain('\n')
    expect(r.err[0]).toContain('extrabrain documents text --generation 2 --offset 20000 doc_1')
    expect(r.err[0]).toContain('Characters 0-20000 of 45000')
  })

  it('prints no hint for a complete read in text mode', async () => {
    const r = await run(['documents', 'text', '--generation', '2', '--offset', '40000', 'doc_1'], textPage)
    expect(r.err).toEqual([])
  })

  it('rejects --max-chars above the app limit before any request', async () => {
    const r = await run(['--json', 'documents', 'text', '--generation', '2', '--max-chars', '50001', 'doc_1'], textPage)
    expect(r.code).toBe(CliExitCode.USAGE)
    expect(r.paths).toEqual([])
    expect(r.body().error).toMatchObject({ type: 'INVALID_VALUE', message: expect.stringContaining('--max-chars must be a whole number from 1 to 50000') })
  })
})

describe('documents search bounds', () => {
  it('sends a default limit of 10 and flags a full page as truncated', async () => {
    const r = await run(['--json', 'documents', 'search', 'release risks'], searchResults)
    expect(r.paths).toEqual(['/api/v1/documents/search?q=release+risks&limit=10'])
    expect(r.body().data).toMatchObject({
      truncated: true,
      nextCommand: "extrabrain --json documents search --limit 20 'release risks'"
    })
    expect(r.body().data.results).toHaveLength(10)
  })

  it('has no next command at the cap', async () => {
    const r = await run(['--json', 'documents', 'search', '--limit', '20', 'q'], searchResults)
    expect(r.body().data).toMatchObject({ truncated: true, nextCommand: null })
  })

  it('is not truncated when fewer results than the limit come back', async () => {
    const r = await run(['--json', 'documents', 'search', 'q'], () => ({ results: [hit(1)] }))
    expect(r.body().data).toMatchObject({ truncated: false, nextCommand: null })
  })

  it('rejects --limit above 20 with the allowed range', async () => {
    const r = await run(['--json', 'documents', 'search', '--limit', '21', 'q'], searchResults)
    expect(r.code).toBe(CliExitCode.USAGE)
    expect(r.paths).toEqual([])
    expect(r.body().error).toMatchObject({ type: 'INVALID_VALUE', message: expect.stringContaining('--limit must be a whole number from 1 to 20') })
  })

  it('projects --fields and rejects unknown names', async () => {
    const r = await run(['--json', 'documents', 'search', '--fields', 'documentId,score', 'q'], searchResults)
    expect(r.body().data.results[0]).toEqual({ documentId: 'doc_0', score: 1 })
    const bad = await run(['--json', 'documents', 'search', '--fields', 'documentId,nope', 'q'], searchResults)
    expect(bad.code).toBe(CliExitCode.USAGE)
    expect(bad.paths).toEqual([])
    expect(bad.body().error).toMatchObject({ type: 'INVALID_VALUE', details: { flag: '--fields', unknown: ['nope'] } })
    expect(bad.body().error.details.allowed).toContain('documentName')
  })
})

describe('documents list paging', () => {
  const list = () => ({ documents: DOCUMENTS, groups: GROUPS })

  it('returns the first 25 documents by default with a cursor to the next page', async () => {
    const r = await run(['--json', 'documents', 'list'], list)
    expect(r.paths).toEqual(['/api/v1/documents'])
    const { data, message } = r.body()
    expect(data.documents.map((item: { id: string }) => item.id)).toEqual(DOCUMENTS.slice(0, 25).map((item) => item.id))
    expect(data).toMatchObject({
      groups: GROUPS,
      totalCount: 60,
      nextCursor: '25',
      truncated: true,
      nextCommand: 'extrabrain --json documents list --cursor 25'
    })
    expect(message).toContain('25 of 60')
  })

  it('pages with --limit and --cursor to the end', async () => {
    const r = await run(['--json', 'documents', 'list', '--limit', '20', '--cursor', '40'], list)
    const { data } = r.body()
    expect(data.documents.map((item: { id: string }) => item.id)).toEqual(DOCUMENTS.slice(40).map((item) => item.id))
    expect(data).toMatchObject({ totalCount: 60, nextCursor: null, truncated: false, nextCommand: null })
  })

  it('keeps other flags in the next command', async () => {
    const r = await run(['--json', 'documents', 'list', '--limit', '10', '--fields', 'id,groupId'], list)
    expect(r.body().data.nextCommand).toBe('extrabrain --json documents list --limit 10 --fields id,groupId --cursor 10')
    expect(r.body().data.documents[0]).toEqual({ id: 'doc_0', groupId: null })
  })

  it.each([
    [['--limit', '201'], '--limit must be a whole number from 1 to 200'],
    [['--limit', '0'], '--limit must be a whole number from 1 to 200'],
    [['--cursor', 'abc'], '--cursor'],
    [['--cursor', '-1'], '--cursor'],
    [['--fields', 'id,,groupId'], '--fields'],
    [['--fields', 'id,bogus'], 'bogus']
  ])('rejects %j before any request', async (flags, message) => {
    const r = await run(['--json', 'documents', 'list', ...flags], list)
    expect(r.code).toBe(CliExitCode.USAGE)
    expect(r.paths).toEqual([])
    expect(r.body().error).toMatchObject({ type: 'INVALID_VALUE', message: expect.stringContaining(message) })
  })

  it('prints the next command in text mode', async () => {
    const r = await run(['documents', 'list'], list)
    expect(r.out[0]).toContain('extrabrain documents list --cursor 25')
  })

  it('rejects a malformed list response', async () => {
    const r = await run(['--json', 'documents', 'list'], () => ({ text: 'x' }))
    expect(r.code).toBe(CliExitCode.FAILURE)
    expect(r.body().error.type).toBe('INVALID_RESPONSE')
  })
})

describe('sessions paging hints and fields', () => {
  const session = { id: 's1', startedAt: 1, endedAt: 2, status: 'ended', summaryTitle: 'T', summaryDescription: 'D', summaryBullets: [] }
  const page = (nextCursor: string | null) => () => ({ items: [session], totalCount: 2, nextCursor, snapshot: 'rev-1' })

  it('adds truncated and the next command when more pages exist', async () => {
    const r = await run(['--json', 'sessions', 'search', '--limit', '1', 'weekly sync'], page('c 2'))
    expect(r.body().data).toMatchObject({
      truncated: true,
      nextCommand: "extrabrain --json sessions search --limit 1 --cursor 'c 2' 'weekly sync'"
    })
  })

  it('reports the last page as not truncated', async () => {
    const r = await run(['--json', 'sessions', 'transcripts', 's1'], page(null))
    expect(r.body().data).toMatchObject({ truncated: false, nextCommand: null })
  })

  it('projects --fields on sessions list and rejects unknown names', async () => {
    const r = await run(['--json', 'sessions', 'list', '--fields', 'id,summaryTitle'], page(null))
    expect(r.body().data.items).toEqual([{ id: 's1', summaryTitle: 'T' }])
    const bad = await run(['--json', 'sessions', 'list', '--fields', 'snippet'], page(null))
    expect(bad.code).toBe(CliExitCode.USAGE)
    expect(bad.paths).toEqual([])
  })

  it('accepts snippet on sessions search', async () => {
    const r = await run(['--json', 'sessions', 'search', '--fields', 'id,snippet', 'q'], () => ({ items: [{ ...session, snippet: 'x' }], totalCount: 1, nextCursor: null, snapshot: 'rev-1' }))
    expect(r.body().data.items).toEqual([{ id: 's1', snippet: 'x' }])
  })
})

describe('help', () => {
  it('documents the defaults, caps and --fields', async () => {
    const r = await run(['help', 'documents'], () => ({}))
    expect(r.out[0]).toContain('documents list [--limit <n>] [--cursor <cursor>] [--fields <a,b,...>]')
    expect(r.out[0]).toContain('text 20000 characters (--max-chars up to 50000)')
    expect(r.out[0]).toContain('"nextCommand"')
  })
})
