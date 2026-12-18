import { CliApiError, type DocumentApiClient } from './apiClient.service'
import { usageError } from './cliError'
import { assertDestinationAvailable } from './destination'
import { ANALYSIS_FIELDS, continuationCommand, parseFields, project, SESSION_FIELDS, SESSION_SEARCH_FIELDS } from './outputBounds'
import { requireSessionCapabilities } from './protocol'
import { MESSAGES_COLLECTION, SESSION_COLLECTIONS, SessionDataService, type SessionCollection } from './sessionData.service'
import { SessionExportService } from './sessionExport.service'
import { CliExitCode, type CliResult, type ParsedArguments, type SessionCapability } from './types'

interface SessionRequest {
  action: 'list' | 'search' | 'current' | 'get' | 'collection' | 'content' | 'analyses-list' | 'analyses-get' | 'session-export' | 'analysis-export' | 'screenshot-export'
  capabilities: SessionCapability[]
  sessionId?: string
  analysisId?: string
  collection?: SessionCollection
  query?: string
  output?: string
  representation?: string
  options: { limit?: number; cursor?: string; since?: number; until?: number; snapshot?: string; offset?: number; maxChars?: number }
  /** Fields kept in each listed item, from `--fields`. */
  fields?: string[]
  /** The command that reads the page after `cursor`. */
  nextCommand: (cursor: string) => string
  /** Output is text, so rows can be marked with what `sessions current` reports. */
  text: boolean
}

const numberFlag = (parsed: ParsedArguments, name: string): number | undefined => {
  const value = parsed.flags.get(name)
  return typeof value === 'string' ? Number(value) : undefined
}
const valueFlag = (parsed: ParsedArguments, name: string): string | undefined => {
  const value = parsed.flags.get(name)
  return typeof value === 'string' ? value : undefined
}

/**
 * Builds a sessions request from a command the command table has already checked
 * (flags, integer ranges and argument counts), and checks the rules that span flags.
 */
export const parseSessionCommand = (parsed: ParsedArguments): SessionRequest => {
  const [, noun, ...rest] = parsed.command
  let action: SessionRequest['action']
  let capabilities: SessionCapability[]
  let args = rest
  if (noun === 'list' || noun === 'search') {
    action = noun
    capabilities = [noun === 'list' ? 'sessionMetadata' : 'sessionSearch']
  } else if (noun === 'current') {
    action = 'current'; capabilities = ['sessionCurrent']
  } else if (noun === 'get') {
    action = 'get'; capabilities = ['sessionMetadata']
  } else if (noun === 'content') {
    action = 'content'; capabilities = ['sessionData']
  } else if (SESSION_COLLECTIONS.includes(noun as (typeof SESSION_COLLECTIONS)[number])) {
    action = 'collection'; capabilities = ['sessionData']
  } else if (noun === MESSAGES_COLLECTION) {
    action = 'collection'; capabilities = ['sessionData', 'sessionMessages']
  } else if (noun === 'analyses') {
    const verb = rest[0]
    args = rest.slice(1)
    if (verb === 'list') { action = 'analyses-list'; capabilities = ['analysisData'] }
    else if (verb === 'get') { action = 'analyses-get'; capabilities = ['analysisData'] }
    else if (verb === 'export') { action = 'analysis-export'; capabilities = ['analysisData', 'screenshotExport'] }
    else throw usageError('UNKNOWN_COMMAND', `Unknown sessions analyses command '${verb}'`)
  } else if (noun === 'export') {
    action = 'session-export'; capabilities = ['sessionMetadata', 'sessionData', 'analysisData', 'screenshotExport']
  } else if (noun === 'screenshot') {
    args = rest.slice(1)
    action = 'screenshot-export'; capabilities = ['sessionMetadata', 'sessionData', 'screenshotExport']
  } else throw usageError('UNKNOWN_COMMAND', `Unknown sessions command '${noun}'`)
  const options = {
    limit: numberFlag(parsed, 'limit'),
    cursor: valueFlag(parsed, 'cursor'),
    since: numberFlag(parsed, 'since'),
    until: numberFlag(parsed, 'until'),
    snapshot: valueFlag(parsed, 'snapshot'),
    offset: numberFlag(parsed, 'offset'),
    maxChars: numberFlag(parsed, 'max-chars')
  }
  if (options.since !== undefined && options.until !== undefined && options.since > options.until) {
    throw usageError('INVALID_VALUE', '--since must be at or before --until')
  }
  const request: SessionRequest = {
    action, capabilities, options, output: valueFlag(parsed, 'output'), representation: valueFlag(parsed, 'representation'),
    fields: parseFields(parsed, action === 'search' ? SESSION_SEARCH_FIELDS : action === 'analyses-list' ? ANALYSIS_FIELDS : SESSION_FIELDS),
    nextCommand: (cursor) => continuationCommand(parsed, { cursor }),
    text: !parsed.json
  }
  if (action === 'list') return request
  if (action === 'search') return { ...request, query: args[0] }
  if (action === 'content') return { ...request, sessionId: args[0], query: args[1] }
  if (action === 'collection') return { ...request, sessionId: args[0], collection: noun as SessionCollection }
  return { ...request, sessionId: args[0], analysisId: args[1] }
}

/** Checks local state a sessions request needs, such as a free export destination. */
export const prepareSessionCommand = async (request: SessionRequest): Promise<void> => {
  if (request.output !== undefined) await assertDestinationAvailable(request.output)
}

/** Which session is open in the app and which one is listening. */
const currentMessage = (data: Record<string, unknown>): string => {
  const { selectedSessionId: selected, activeSessionId: active } = data
  if (data.selectionReported === false) {
    return active === null
      ? 'No session is listening. This ExtraBrain app does not report which session is open; update the app to see it.'
      : `Session ${active} is listening.`
  }
  if (selected === null) return active === null ? 'No session is open.' : `No session is open; session ${active} is listening.`
  if (active === null) return `Session ${selected} is open; not listening.`
  return active === selected ? `Session ${selected} is open and listening.` : `Session ${selected} is open; session ${active} is listening.`
}

const exportMessage = (request: SessionRequest, data: Record<string, unknown>): string => {
  const omitted = (data.retrieval as Record<string, unknown> | undefined)?.omittedCollections
  const note = Array.isArray(omitted) && omitted.includes(MESSAGES_COLLECTION)
    ? ' Typed chat messages were not included: this ExtraBrain app does not serve them.'
    : ''
  return `Export complete at ${request.output}; snapshot ${data.snapshot}; retrieval complete.${note}`
}

/** Text-mode columns: rows come in the app's order, so show what it orders by. */
const columnsFor = (request: SessionRequest, items: readonly Record<string, unknown>[]): string[] | undefined => {
  const has = (key: string): boolean => items.some((item) => key in item)
  if (request.action === 'list' || request.action === 'search') {
    // Apps without `title` order by start time and lack these fields.
    // `status` and `endedAt` describe listening only, so the table shows `now` from `sessions current` instead.
    const summary = has('title') ? ['id', 'title', 'now', 'lastActivityAt', 'pinnedAt'] : ['id', 'summaryTitle', 'now', 'status', 'summaryStatus', 'startedAt']
    return request.action === 'search' ? [...summary, 'snippetSource', 'snippet'] : summary
  }
  if (request.action === 'analyses-list' && has('prompt')) return ['id', 'status', 'actionName', 'createdAt', 'prompt']
  if (request.collection === MESSAGES_COLLECTION) return ['id', 'createdAt', 'actionName', 'analysisId', 'prompt']
  return undefined
}

/** Whether a session is open in the app and listening, from `sessions current`; null when it is neither. */
const nowFor = (sessionId: unknown, current: Record<string, unknown> | undefined): string | null => {
  if (!current) return null
  const open = current.selectionReported !== false && current.selectedSessionId === sessionId
  const listening = current.activeSessionId === sessionId
  return open && listening ? 'open, listening' : open ? 'open' : listening ? 'listening' : null
}

/** Reads `sessions current` for text-mode markers. They are extras, so any failure just leaves them out. */
const readCurrent = async (service: SessionDataService, discovery: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
  if ((discovery.capabilities as Record<string, unknown>).sessionCurrent !== true) return undefined
  try {
    return await service.current()
  } catch {
    return undefined
  }
}

/**
 * Text-mode view of a session or its summaries: marks the session open or listening now, and says
 * that `status` and `endedAt` describe listening, so "completed" does not read as finished for good.
 */
const textView = (request: SessionRequest, data: Record<string, unknown>, current: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  if (request.action === 'list' || request.action === 'search') {
    const items = data.items as Record<string, unknown>[]
    if (!items.some((item) => nowFor(item.id, current))) return undefined
    return { ...data, items: items.map((item) => ('id' in item ? { ...item, now: nowFor(item.id, current) } : item)) }
  }
  if (request.action === 'get') {
    const view: Record<string, unknown> = {}
    const now = current ? nowFor(data.id ?? data.sessionId, current) ?? (current.selectionReported === false ? 'not listening' : 'not open, not listening') : undefined
    for (const [key, value] of Object.entries(data)) {
      if (key === 'status' && typeof value === 'string') view[key] = `${value} (${value === 'in_progress' ? 'listening' : 'not listening'})`
      else if (key === 'endedAt' && typeof value === 'number') view[key] = `${value} (when listening last stopped)`
      else view[key] = value
      if (key === 'id' && now) view.now = now
    }
    return view
  }
  return undefined
}

/**
 * Text-mode summary of an export: the manifest in the folder has every detail, and its content
 * entries are keyed by long IDs that would stretch every line.
 */
const exportView = (request: SessionRequest, data: Record<string, unknown>): Record<string, unknown> => {
  const size = (value: unknown): number => (Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 0)
  const shared = { output: request.output, manifest: `${request.output}/manifest.json`, sessionId: data.sessionId, snapshot: data.snapshot }
  const files = { contentFiles: size(data.content), screenshotFiles: size(data.assets), retrieval: data.retrieval }
  if (request.action === 'analysis-export') {
    const parts = Array.isArray(data.parts) ? (data.parts as Record<string, unknown>[]).map(({ id, role, totalCount, available }) => ({ id, role, totalCount, available })) : []
    return { ...shared, analysisId: data.analysisId, provenance: (data.provenance as Record<string, unknown> | undefined)?.status, ...files, parts }
  }
  return { ...shared, counts: data.counts, analyses: size(data.analyses), ...files }
}

const messageFor = (request: SessionRequest, data: Record<string, unknown>): string => {
  if (request.action === 'current') return currentMessage(data)
  if (request.action === 'session-export' || request.action === 'analysis-export') return exportMessage(request, data)
  if (request.action === 'screenshot-export') return `Screenshot ${data.screenshotId} exported to ${request.output}; ${data.representation}, ${data.byteLength} bytes.`
  if ('items' in data) return `${request.action}: ${(data.items as unknown[]).length}/${data.totalCount} records; snapshot ${data.snapshot}; next cursor ${data.nextCursor ?? 'none'}.`
  if (request.action === 'analyses-get') {
    const provenance = data.provenance as Record<string, unknown>
    return `Analysis ${request.analysisId}: retrieval complete; provenance ${provenance.status}; missing ${JSON.stringify(provenance.missing)}.`
  }
  if (request.action === 'content') return `Content ${data.contentId}: offset ${data.offset}, next ${data.nextOffset ?? 'none'}, total ${data.totalChars}.`
  return `Session ${request.sessionId}: snapshot ${data.snapshot}; ${JSON.stringify(data.counts ?? {})}.`
}

export const executeSessionCommand = async (
  request: SessionRequest,
  client: DocumentApiClient,
  discovery: Record<string, unknown>
): Promise<CliResult> => {
  requireSessionCapabilities(discovery, request.capabilities)
  const service = new SessionDataService(client)
  const { action, options, sessionId, analysisId } = request
  let data: Record<string, unknown>
  const messages = (discovery.capabilities as Record<string, unknown>).sessionMessages === true
  if (action === 'session-export') data = await new SessionExportService(client).exportSession(request.output!, sessionId!, { messages })
  else if (action === 'analysis-export') data = await new SessionExportService(client).exportAnalysis(request.output!, sessionId!, analysisId!)
  else if (action === 'screenshot-export') data = await new SessionExportService(client).exportScreenshot(request.output!, sessionId!, analysisId!, request.representation)
  else if (action === 'list') data = await service.list(options)
  else if (action === 'search') data = await service.search(request.query!, options)
  else if (action === 'current') data = await service.current()
  else if (action === 'get') data = await service.get(sessionId!)
  else if (action === 'collection') data = await service.collection(sessionId!, request.collection!, options)
  else if (action === 'content') data = await service.content(sessionId!, request.query!, options.snapshot!, options.offset, options.maxChars)
  else if (action === 'analyses-list') data = await service.analyses(sessionId!, options)
  else if (action === 'analyses-get') data = await service.getAnalysis(sessionId!, analysisId!)
  else throw new CliApiError('INVALID_COMMAND', 'Unknown session action')
  if (Array.isArray(data.items)) {
    const nextCursor = data.nextCursor as string | null
    data = {
      ...data,
      items: project(data.items as Record<string, unknown>[], request.fields),
      truncated: nextCursor !== null,
      nextCommand: nextCursor === null ? null : request.nextCommand(nextCursor)
    }
  }
  const message = messageFor(request, data)
  // Text mode prints a content page's text itself, like `documents text`, and its range on stderr.
  if (action === 'content') return { code: CliExitCode.SUCCESS, data, message, content: data.text as string, notice: message }
  const columns = Array.isArray(data.items) ? columnsFor(request, data.items as Record<string, unknown>[]) : undefined
  const marked = action === 'session-export' || action === 'analysis-export'
    ? exportView(request, data)
    : request.text && ['list', 'search', 'get'].includes(action) && !request.fields
      ? textView(request, data, await readCurrent(service, discovery))
      : undefined
  return { code: CliExitCode.SUCCESS, data, message, ...(columns ? { columns } : {}), ...(marked ? { textData: marked } : {}) }
}
