import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliApiError, type DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { renderTable, renderText } from '../src/textOutput'
import { CliExitCode } from '../src/types'

const DISCOVERY = {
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

const doc = (index: number, displayName = `Document ${index}`) => ({
  id: `doc_${index}`, fileName: `file_${index}.md`, displayName, fileType: 'md', fileSize: 1000, description: 'About it',
  enabled: true, extractionStatus: 'indexed', extractionError: null, chunkCount: 3, tokenCount: 900, revision: 4,
  indexGeneration: 2, ingestionChannel: 'cli', ingestionClientLabel: 'ExtraBrain CLI', importOperationId: null, groupId: null,
  sourceState: 'managed', sourceAvailable: true, indexedAt: 1, updatedAt: 1, createdAt: 1
})

const ROUTES: Record<string, unknown> = {
  '/api/v1/documents': { documents: [doc(0), doc(1, 'Résumé 日本語')] },
  '/api/v1/document-groups': { groups: [{ id: 'grp_1', name: 'Acme interview', revision: 1, memberCount: 2, createdAt: 1, updatedAt: 1 }] },
  '/api/v1/profiles': {
    revision: 7,
    profiles: [
      { kind: 'system', id: 'assistant', name: 'Assistant', description: 'Helps', enabled: true, settings: {}, effectiveSettings: {} },
      { kind: 'custom', id: 'p_1', name: 'Recruiter', description: 'Screens', enabled: false, settings: {}, effectiveSettings: {} }
    ]
  },
  '/api/v1/profiles/selection': { revision: 7, selection: { mode: 'pinned', pinned: { kind: 'custom', id: 'p_1' }, selected: { kind: 'custom', id: 'p_1' } } },
  '/api/v1/sessions/ses_1': { id: 'ses_1', summaryTitle: 'Standup', startedAt: 100, snapshot: 'snap1', counts: { transcripts: 3, screenshots: 0 } }
}

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

const run = async (args: string[], options: { env?: Record<string, string>; json?: (path: string, init?: RequestInit) => unknown } = {}) => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-text-'))
  directories.push(directory)
  const out: string[] = []
  const err: string[] = []
  const json = vi.fn(async (path: string, init?: RequestInit) => {
    if (options.json) return options.json(path, init)
    const route = path.split('?')[0]!
    if (route.startsWith('/api/v1/sessions') && route !== '/api/v1/sessions/ses_1') {
      const limit = Number(new URL(path, 'http://x').searchParams.get('limit'))
      return { items: [{ id: 'ses_1', summaryTitle: 'Standup', startedAt: 100, status: 'ended' }, { id: 'ses_2', summaryTitle: 'Interview', startedAt: 200, status: 'ended' }].slice(0, limit), totalCount: 3, nextCursor: limit < 3 ? 'c2' : null, snapshot: 'snap1' }
    }
    if (route === '/api/v1/documents/search') {
      return { results: [{ documentId: 'doc_0', documentName: 'Document 0', description: null, chunkId: 'c0', chunkIndex: 0, content: `release risks\n${'y'.repeat(300)}`, score: 0.5 }] }
    }
    if (route === '/api/v1/documents/doc_1' && init?.method === 'DELETE') return { deleted: true, documentId: 'doc_1' }
    if (route === '/api/v1/documents/doc_1') return { document: doc(1, 'Résumé 日本語') }
    if (route in ROUTES) return ROUTES[route]
    throw new CliApiError('NOT_FOUND', 'Document was not found', 404)
  })
  const client = { discovery: vi.fn(async () => DISCOVERY), json, upload: vi.fn(), exportOriginal: vi.fn() }
  const code = await runCli(args, {
    apiFactory: () => client as unknown as DocumentApiClient,
    credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
    output: { write: (value) => out.push(value), error: (value) => err.push(value) },
    resumeStore: new ResumeStore(join(directory, 'state')),
    env: options.env ?? {}
  })
  return { code, out, err, text: out.join('\n') }
}

describe('text mode shows the data, not just a status line', () => {
  it('prints documents list as an aligned table with the key columns', async () => {
    const r = await run(['documents', 'list'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    const lines = r.text.split('\n')
    expect(lines[0]).toMatch(/^id\s+displayName\s+fileType\s+extractionStatus\s+enabled\s+revision\s+indexGeneration$/)
    expect(lines[1]).toMatch(/^doc_0\s+Document 0\s+md\s+indexed\s+true\s+4\s+2$/)
    expect(r.text).toContain('Résumé 日本語')
    expect(r.text).not.toContain('About it')
    expect(lines.at(-1)).toBe('Showing 2 of 2.')
    expect(r.err).toEqual([])
  })

  it('aligns columns by display width, counting wide characters as two', async () => {
    const r = await run(['documents', 'list', '--fields', 'displayName,id'])
    const [header, first, second] = r.text.split('\n')
    expect(header).toBe('displayName    id')
    expect(first).toBe('Document 0     doc_0')
    expect(second).toBe('Résumé 日本語  doc_1')
  })

  it('honors --fields and shows full values', async () => {
    const r = await run(['documents', 'search', '--fields', 'documentId,content', 'release'])
    const lines = r.text.split('\n')
    expect(lines[0]).toMatch(/^documentId\s+content$/)
    expect(lines[1]).toBe(`doc_0       release risks ${'y'.repeat(300)}`)
  })

  it('shortens long cells in the default view with plain ASCII dots', async () => {
    const r = await run(['documents', 'search', 'release'])
    expect(r.text.split('\n')[0]).toMatch(/^documentId\s+documentName\s+chunkIndex\s+score\s+content$/)
    expect(r.text).toContain('release risks yyy')
    expect(r.text).toContain('...')
    expect(r.text).not.toContain('y'.repeat(300))
    expect(r.text).not.toContain('Showing')
  })

  it('ends a cut list with the exact next command', async () => {
    const r = await run(['sessions', 'list', '--limit', '2'])
    const lines = r.text.split('\n')
    expect(lines.slice(0, 2)).toEqual(['snapshot:  snap1', ''])
    expect(lines[2]).toMatch(/^id\s+summaryTitle\s+status\s+startedAt$/)
    expect(lines[3]).toMatch(/^ses_1\s+Standup\s+ended\s+100$/)
    expect(lines.slice(-2)).toEqual(['Showing 2 of 3.', 'Next: extrabrain sessions list --limit 2 --cursor c2'])
  })

  it('prints profiles list with the revision a mutation needs', async () => {
    const r = await run(['profiles', 'list'])
    expect(r.text).toMatch(/^revision:\s+7\n\nkind\s+id\s+name\s+enabled\nsystem\s+assistant\s+Assistant\s+true\ncustom\s+p_1\s+Recruiter\s+false$/)
  })

  it('prints documents groups as a table', async () => {
    const r = await run(['documents', 'groups'])
    expect(r.text.split('\n')[0]).toMatch(/^id\s+name\s+revision\s+memberCount$/)
    expect(r.text).toMatch(/grp_1\s+Acme interview\s+1\s+2/)
  })

  it('prints a single object as key: value lines, nested keys dotted', async () => {
    const r = await run(['sessions', 'get', 'ses_1'])
    expect(r.text).toBe([
      'id:                  ses_1',
      'summaryTitle:        Standup',
      'startedAt:           100',
      'snapshot:            snap1',
      'counts.transcripts:  3',
      'counts.screenshots:  0'
    ].join('\n'))
  })

  it('prints profiles selection and capabilities as key: value lines', async () => {
    const selection = await run(['profiles', 'selection'])
    expect(selection.text).toMatch(/^revision:\s+7$/m)
    expect(selection.text).toMatch(/^selection\.mode:\s+pinned$/m)
    expect(selection.text).toMatch(/^selection\.pinned\.id:\s+p_1$/m)
    const capabilities = await run(['capabilities'])
    expect(capabilities.text).toMatch(/^capabilities\.documentImport:\s+true$/m)
    expect(capabilities.text).not.toContain('Capabilities retrieved.')
  })

  it('prints a mutation result followed by its status line', async () => {
    const r = await run(['documents', 'delete', '--revision', '4', 'doc_1'])
    expect(r.text).toBe(['deleted:      true', 'documentId:   doc_1', 'displayName:  Résumé 日本語', '', "Deleted document 'Résumé 日本語' (doc_1)."].join('\n'))
  })

  it('keeps errors on stderr in text mode', async () => {
    const r = await run(['documents', 'text', '--generation', '2', 'missing'])
    expect(r.code).toBe(CliExitCode.NOT_FOUND)
    expect(r.out).toEqual([])
    expect(r.err.join('\n')).toContain('Document was not found')
  })
})

describe('renderText', () => {
  it('falls back to pretty JSON for data without a renderer', () => {
    expect(renderText({ code: 0, data: [1, { a: 2 }], message: 'Done.' })).toBe(JSON.stringify([1, { a: 2 }], null, 2))
  })

  it('falls back to the message when the data is empty', () => {
    expect(renderText({ code: 0, data: {}, message: 'Done.' })).toBe('Done.')
  })

  it('shows an empty list instead of nothing', () => {
    expect(renderText({ code: 0, data: { documents: [], totalCount: 0, truncated: false, nextCommand: null }, message: 'Listed 0.' }))
      .toBe('(no items)\n\nShowing 0 of 0.')
  })

  it('aligns the lines of a multi-line value under its first line', () => {
    expect(renderText({ code: 0, data: { id: 'p_1', prompt: 'Be brief.\r\nAsk follow-ups.' }, message: 'Done.' })).toBe(
      'id:      p_1\nprompt:  Be brief.\n         Ask follow-ups.'
    )
  })

  it('strips terminal control sequences from values', () => {
    expect(renderText({ code: 0, data: { name: 'a\u001b[31mred' }, message: 'Done.' })).toBe('name:  a [31mred')
  })

  it('renders cells as one line and null as a dash', () => {
    expect(renderTable([{ id: 'a', note: 'two\nlines', missing: null }], ['id', 'note', 'missing'])).toEqual([
      'id  note       missing',
      'a   two lines  -'
    ])
  })
})

describe('EXTRABRAIN_OUTPUT chooses the default format', () => {
  it('EXTRABRAIN_OUTPUT=json gives the JSON envelope without --json', async () => {
    const r = await run(['profiles', 'list'], { env: { EXTRABRAIN_OUTPUT: 'json' } })
    expect(JSON.parse(r.out[0]!)).toMatchObject({ code: 0, message: 'Profiles listed.' })
  })

  it('is case-insensitive and EXTRABRAIN_OUTPUT=text is the default', async () => {
    expect(JSON.parse((await run(['profiles', 'list'], { env: { EXTRABRAIN_OUTPUT: 'JSON' } })).out[0]!).code).toBe(0)
    expect((await run(['profiles', 'list'], { env: { EXTRABRAIN_OUTPUT: 'text' } })).text).toMatch(/^kind\s+id/m)
  })

  it('--json=false wins over EXTRABRAIN_OUTPUT=json, and --json wins over text', async () => {
    expect((await run(['--json=false', 'profiles', 'list'], { env: { EXTRABRAIN_OUTPUT: 'json' } })).text).toMatch(/^kind\s+id/m)
    expect(JSON.parse((await run(['--json', 'profiles', 'list'], { env: { EXTRABRAIN_OUTPUT: 'text' } })).out[0]!).code).toBe(0)
  })

  it('keeps the chosen format in nextCommand', async () => {
    const forced = await run(['sessions', 'list', '--limit', '2'], { env: { EXTRABRAIN_OUTPUT: 'json' } })
    expect(JSON.parse(forced.out[0]!).data.nextCommand).toBe('extrabrain --json sessions list --limit 2 --cursor c2')
    const off = await run(['--json=false', 'sessions', 'list', '--limit', '2'], { env: { EXTRABRAIN_OUTPUT: 'json' } })
    expect(off.text.split('\n').at(-1)).toBe('Next: extrabrain --json=false sessions list --limit 2 --cursor c2')
  })

  it('rejects an unknown value as a usage error before any request', async () => {
    const r = await run(['profiles', 'list'], { env: { EXTRABRAIN_OUTPUT: 'yaml' } })
    expect(r.code).toBe(CliExitCode.USAGE)
    expect(r.err.join('\n')).toContain('EXTRABRAIN_OUTPUT must be json or text')
    const json = await run(['profiles', 'list'], { env: { EXTRABRAIN_OUTPUT: 'yaml' }, json: () => { throw new Error('no request expected') } })
    expect(json.code).toBe(CliExitCode.USAGE)
  })

  it('ignores an unknown value when --json decides the format', async () => {
    const r = await run(['--json', 'profiles', 'list'], { env: { EXTRABRAIN_OUTPUT: 'yaml' } })
    expect(r.code).toBe(CliExitCode.SUCCESS)
  })
})

describe('JSON output stays byte-for-byte the same', () => {
  it('documents list', async () => {
    const r = await run(['--json', 'documents', 'list', '--fields', 'id,revision'])
    expect(r.out).toEqual([
      '{"code":0,"data":{"documents":[{"id":"doc_0","revision":4},{"id":"doc_1","revision":4}],"totalCount":2,"nextCursor":null,"truncated":false,"nextCommand":null},"message":"Listed 2 of 2 documents."}'
    ])
  })

  it('sessions list with a next page', async () => {
    const r = await run(['--json', 'sessions', 'list', '--limit', '1', '--fields', 'id'])
    expect(r.out).toEqual([
      '{"code":0,"data":{"items":[{"id":"ses_1"}],"totalCount":3,"nextCursor":"c2","snapshot":"snap1","truncated":true,"nextCommand":"extrabrain --json sessions list --limit 1 --fields id --cursor c2"},"message":"list: 1/3 records; snapshot snap1; next cursor c2."}'
    ])
  })

  it('profiles selection', async () => {
    const r = await run(['--json', 'profiles', 'selection'])
    expect(r.out).toEqual([
      '{"code":0,"data":{"revision":7,"selection":{"mode":"pinned","pinned":{"kind":"custom","id":"p_1"},"selected":{"kind":"custom","id":"p_1"}}},"message":"Profile selection retrieved."}'
    ])
  })

  it('an error', async () => {
    const r = await run(['--json', 'documents', 'text', '--generation', '2', 'missing'])
    expect(r.out).toEqual([
      '{"code":9,"data":{"error":"NOT_FOUND","details":null},"error":{"type":"NOT_FOUND","message":"Document was not found","hint":"Run `extrabrain --json documents list` to get current document IDs.","retryable":false,"details":null},"message":"Document was not found. Run `extrabrain --json documents list` to get current document IDs."}'
    ])
  })
})
