import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliApiError, type DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode } from '../src/types'

/**
 * The session model from ExtraBrain 0.9.27 on (`sessionMessages`): continued and typed-only
 * sessions, an open session apart from the listening one, and typed chat as `messages`.
 * Every command must also keep working against v0.9.26, which has none of it.
 */

const BASE_CAPABILITIES = ['sessionMetadata', 'sessionSearch', 'sessionCurrent', 'sessionData', 'analysisData', 'screenshotExport']
const discovery = (app: 'old' | 'new') => ({
  apiVersion: 'v1',
  sessionApiVersion: 'v1',
  available: true,
  capabilities: Object.fromEntries([...BASE_CAPABILITIES, ...(app === 'new' ? ['sessionMessages'] : [])].map((name) => [name, true]))
})

const OLD_SUMMARY = { startedAt: 100, endedAt: 200, status: 'completed', summaryTitle: null, summaryDescription: null, summaryBullets: null, summaryStatus: null, summaryError: null, summaryGeneratedAt: null }
const SESSIONS = {
  old: [
    { ...OLD_SUMMARY, id: 'heron', startedAt: 300, endedAt: 400, summaryTitle: 'Heron hiring debrief' },
    { ...OLD_SUMMARY, id: 'pelican', summaryTitle: 'Pelican roadmap review' }
  ],
  new: [
    // Continued today: ordered first by last activity although it started first.
    { ...OLD_SUMMARY, id: 'pelican', summaryTitle: 'Pelican roadmap review', title: 'Pelican roadmap review', lastActivityAt: 900, pinnedAt: null, transcriptCount: 5 },
    { ...OLD_SUMMARY, id: 'typed', startedAt: 800, endedAt: 800, title: 'Draft a zebra budget', lastActivityAt: 850, pinnedAt: null, transcriptCount: 0 },
    { ...OLD_SUMMARY, id: 'heron', startedAt: 300, endedAt: 400, summaryTitle: 'Heron hiring debrief', title: 'Heron hiring debrief', lastActivityAt: 400, pinnedAt: 950, transcriptCount: 5 }
  ]
}
const CURRENT = {
  old: { activeSessionId: null, state: 'live', persistedHistory: 'separate' },
  new: { activeSessionId: null, selectedSessionId: 'heron', isListening: false, state: 'live', persistedHistory: 'separate' }
}
const MESSAGE = { id: 'm1', sessionId: 'typed', prompt: 'Draft a zebra budget', actionId: null, actionName: null, attachments: [], analysisId: 'a1', createdAt: 800 }
const LONG_MESSAGE = { ...MESSAGE, id: 'm2', prompt: { contentId: 'c-long', totalChars: 30037, sha256: 'a'.repeat(64) }, createdAt: 801 }
const ANALYSES = {
  old: [{ id: 'a1', analysisId: 'a1', sessionId: 'typed', status: 'completed', selectedProfile: 'assistant', createdAt: 800, updatedAt: 800 }],
  new: [{ id: 'a1', analysisId: 'a1', sessionId: 'typed', status: 'completed', selectedProfile: 'assistant', prompt: 'Summarize the topic', actionName: 'Explain', createdAt: 800, updatedAt: 800 }]
}

const page = (items: unknown[], extra: Record<string, unknown> = {}) => ({ ...extra, items, totalCount: items.length, nextCursor: null, snapshot: 'snap1' })

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

const run = async (app: 'old' | 'new', args: string[], options: { current?: Record<string, unknown> | Error } = {}) => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-session-model-'))
  directories.push(directory)
  const out: string[] = []
  const err: string[] = []
  const json = vi.fn(async (path: string) => {
    const url = new URL(path, 'http://app')
    const route = url.pathname
    if (route === '/api/v1/sessions') return page(SESSIONS[app])
    if (route === '/api/v1/sessions/search') {
      const items = SESSIONS[app].slice(0, 1).map((item) => ({ ...item, snippet: 'zebra budget', ...(app === 'new' ? { snippetSource: 'messages' } : {}) }))
      return page(items)
    }
    if (route === '/api/v1/sessions/current') {
      const current = options.current ?? CURRENT[app]
      if (current instanceof Error) throw current
      return current
    }
    if (route === '/api/v1/sessions/pelican') {
      const summary = SESSIONS[app].find((item) => item.id === 'pelican')!
      return { sessionId: 'pelican', snapshot: 'snap1', ...summary, counts: { transcripts: 5 } }
    }
    if (route === '/api/v1/sessions/typed/analyses') return page(ANALYSES[app], { sessionId: 'typed' })
    if (route === '/api/v1/sessions/typed/messages' && app === 'new') return page([MESSAGE], { sessionId: 'typed' })
    if (route === '/api/v1/sessions/long/messages' && app === 'new') return page([LONG_MESSAGE], { sessionId: 'long' })
    throw new CliApiError('NOT_FOUND', 'Not found', 404)
  })
  const client = { discovery: vi.fn(async () => discovery(app)), json }
  const code = await runCli(args, {
    apiFactory: () => client as unknown as DocumentApiClient,
    credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
    output: { write: (value) => out.push(value), error: (value) => err.push(value) },
    resumeStore: new ResumeStore(join(directory, 'state')),
    env: {}
  })
  const paths = json.mock.calls.map(([path]) => path)
  return { code, out, err, text: out.join('\n'), envelope: () => JSON.parse(out[0]!), paths }
}

describe('--fields with the new session fields', () => {
  it.each([
    [['sessions', 'list', '--fields', 'id,title,lastActivityAt,pinnedAt,transcriptCount']],
    [['sessions', 'search', '--fields', 'id,title,snippetSource,snippet', 'zebra']],
    [['sessions', 'analyses', 'list', '--fields', 'id,prompt,actionName', 'typed']]
  ])('accepts %j on the new app', async (args) => {
    const r = await run('new', ['--json', ...args])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    const fields = args[args.indexOf('--fields') + 1]!.split(',')
    for (const item of r.envelope().data.items) expect(Object.keys(item)).toEqual(fields)
  })

  it('leaves the new fields out on an old app instead of failing', async () => {
    const r = await run('old', ['--json', 'sessions', 'list', '--fields', 'id,title,lastActivityAt,summaryTitle'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.envelope().data.items[0]).toEqual({ id: 'heron', summaryTitle: 'Heron hiring debrief' })
    const analyses = await run('old', ['--json', 'sessions', 'analyses', 'list', '--fields', 'id,prompt,actionName', 'typed'])
    expect(analyses.envelope().data.items).toEqual([{ id: 'a1' }])
  })

  it('still rejects unknown field names, listing the allowed ones', async () => {
    const r = await run('new', ['--json', 'sessions', 'analyses', 'list', '--fields', 'id,bogus', 'typed'])
    expect(r.code).toBe(CliExitCode.USAGE)
    expect(r.envelope().error.details).toMatchObject({ unknown: ['bogus'], allowed: expect.arrayContaining(['prompt', 'actionName']) })
  })
})

describe('session tables in text mode', () => {
  it('shows title, open or listening now, last activity and pin, in the app order', async () => {
    const r = await run('new', ['sessions', 'list'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.text).toBe([
      'snapshot:  snap1',
      '',
      'id       title                   now   lastActivityAt  pinnedAt',
      'pelican  Pelican roadmap review  -     900             -',
      'typed    Draft a zebra budget    -     850             -',
      'heron    Heron hiring debrief    open  400             950',
      '',
      'Showing 3 of 3.'
    ].join('\n'))
  })

  it('marks the listening session, and keeps JSON values as the app sent them', async () => {
    const current = { activeSessionId: 'pelican', selectedSessionId: 'pelican', isListening: true, state: 'live' }
    const text = await run('new', ['sessions', 'list'], { current })
    expect(text.text).toContain('pelican  Pelican roadmap review  open, listening  900')
    const json = await run('new', ['--json', 'sessions', 'list'], { current })
    expect(json.envelope().data.items).toEqual(SESSIONS.new)
    expect(json.paths).not.toContain('/api/v1/sessions/current')
  })

  it('shows the snippet source in search', async () => {
    const r = await run('new', ['sessions', 'search', 'zebra'])
    expect(r.text.split('\n')[2]).toBe('id       title                   lastActivityAt  pinnedAt  snippetSource  snippet')
    expect(r.text.split('\n')[3]).toBe('pelican  Pelican roadmap review  900             -         messages       zebra budget')
  })

  it('falls back to summaryTitle and startedAt on an old app', async () => {
    const r = await run('old', ['sessions', 'list'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.text.split('\n').slice(2, 5)).toEqual([
      'id       summaryTitle            status     summaryStatus  startedAt',
      'heron    Heron hiring debrief    completed  -              300',
      'pelican  Pelican roadmap review  completed  -              100'
    ])
  })

  it('still lists sessions when sessions current fails', async () => {
    const r = await run('new', ['sessions', 'list'], { current: new CliApiError('INTERNAL_ERROR', 'Broken', 500) })
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.text).toContain('heron    Heron hiring debrief')
  })

  it('says in sessions get that status and endedAt describe listening', async () => {
    const r = await run('new', ['sessions', 'get', 'pelican'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.text).toContain('now:                 not open, not listening')
    expect(r.text).toContain('status:              completed (not listening)')
    expect(r.text).toContain('endedAt:             200 (when listening last stopped)')
    const json = await run('new', ['--json', 'sessions', 'get', 'pelican'])
    expect(json.envelope().data).toMatchObject({ status: 'completed', endedAt: 200 })
    expect(json.envelope().data).not.toHaveProperty('now')
  })

  it('shows the prompt and action name of each analysis', async () => {
    const r = await run('new', ['sessions', 'analyses', 'list', 'typed'])
    expect(r.text.split('\n').slice(3, 5)).toEqual([
      'id  status     actionName  createdAt  prompt',
      'a1  completed  Explain     800        Summarize the topic'
    ])
  })
})

describe('sessions current', () => {
  it('reports the open session apart from the one receiving audio', async () => {
    const r = await run('new', ['--json', 'sessions', 'current'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.envelope().data).toEqual({ selectedSessionId: 'heron', isListening: false, activeSessionId: null, state: 'live', persistedHistory: 'separate' })
    expect(r.envelope().message).toBe('Session heron is open; not listening.')
  })

  it.each([
    [{ activeSessionId: 'heron', selectedSessionId: 'heron', isListening: true }, 'Session heron is open and listening.'],
    [{ activeSessionId: null, selectedSessionId: null, isListening: false }, 'No session is open.'],
    [{ activeSessionId: 'pelican', selectedSessionId: 'heron', isListening: true }, 'Session heron is open; session pelican is listening.']
  ])('describes %j', async (current, message) => {
    const r = await run('new', ['--json', 'sessions', 'current'], { current })
    expect(r.envelope().message).toBe(message)
  })

  it('prints the fields and the summary in text mode', async () => {
    const r = await run('new', ['sessions', 'current'])
    expect(r.text).toBe([
      'selectedSessionId:  heron',
      'isListening:        false',
      'activeSessionId:    -',
      'state:              live',
      'persistedHistory:   separate',
      '',
      'Session heron is open; not listening.'
    ].join('\n'))
  })

  it('keeps activeSessionId and says the open session is unknown on an old app', async () => {
    const r = await run('old', ['--json', 'sessions', 'current'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.envelope().data).toEqual({ selectedSessionId: null, isListening: false, activeSessionId: null, state: 'live', persistedHistory: 'separate', selectionReported: false })
    expect(r.envelope().message).toBe('No session is listening. This ExtraBrain app does not report which session is open; update the app to see it.')
    const listening = await run('old', ['--json', 'sessions', 'current'], { current: { activeSessionId: 'heron', state: 'live' } })
    expect(listening.envelope().data).toMatchObject({ selectedSessionId: 'heron', isListening: true, activeSessionId: 'heron', selectionReported: false })
    expect(listening.envelope().message).toBe('Session heron is listening.')
  })

  it('rejects a malformed answer', async () => {
    const r = await run('new', ['--json', 'sessions', 'current'], { current: { activeSessionId: null, selectedSessionId: 7, isListening: false } })
    expect(r.code).toBe(CliExitCode.FAILURE)
    expect(r.envelope().error.type).toBe('INVALID_RESPONSE')
  })
})

describe('sessions messages', () => {
  it('pages typed chat like the other collections', async () => {
    const r = await run('new', ['--json', 'sessions', 'messages', '--limit', '5', 'typed'])
    expect(r.code).toBe(CliExitCode.SUCCESS)
    expect(r.envelope().data).toMatchObject({ items: [MESSAGE], totalCount: 1, nextCursor: null, truncated: false, nextCommand: null })
    expect(r.paths).toContain('/api/v1/sessions/typed/messages?limit=5')
  })

  it('shows the prompt last in text mode', async () => {
    const r = await run('new', ['sessions', 'messages', 'typed'])
    expect(r.text.split('\n').slice(3, 5)).toEqual([
      'id  createdAt  actionName  analysisId  prompt',
      'm1  800        -           a1          Draft a zebra budget'
    ])
  })

  it('says how long a long prompt is and where to read it in text mode', async () => {
    const r = await run('new', ['sessions', 'messages', 'long'])
    expect(r.text).toContain('m2  801        -           a1          (30037 characters; --json shows its contentId for sessions content)')
    const json = await run('new', ['--json', 'sessions', 'messages', 'long'])
    expect(json.envelope().data.items[0].prompt).toEqual(LONG_MESSAGE.prompt)
  })

  it('fails with exit 8 and a hint on an app without sessionMessages, without calling the route', async () => {
    const r = await run('old', ['--json', 'sessions', 'messages', 'typed'])
    expect(r.code).toBe(CliExitCode.UNSUPPORTED)
    const error = r.envelope().error
    expect(error).toMatchObject({ type: 'UNSUPPORTED_CAPABILITY', details: { capability: 'sessionMessages' } })
    expect(error.message).toContain('reading typed chat messages needs a newer ExtraBrain app')
    expect(error.hint).toContain('Update the ExtraBrain app')
    expect(error.hint).toContain('sessions chat-turns <session-id>')
    expect(r.paths.some((path) => path.includes('/messages'))).toBe(false)
  })
})

describe('sessions help', () => {
  it('explains order, date filters, current vs open, status, and messages vs chat-turns', async () => {
    const r = await run('new', ['help', 'sessions'])
    const help = r.out.join('\n').replace(/\s+/g, ' ')
    expect(help).toContain('sessions messages [--limit <n>] [--cursor <cursor>] <session-id>')
    expect(help).toContain('by last activity, newest first')
    expect(help).toContain('--since <seconds> keeps sessions whose last activity is at or after it')
    expect(help).toContain('--until <seconds> keeps sessions started at or before it')
    expect(help).toContain('"selectedSessionId" is the session open in the app')
    expect(help).toContain('"status" and "endedAt" describe listening only')
    expect(help).toContain('chat-turns holds chat from older releases')
  })
})
