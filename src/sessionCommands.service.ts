import { CliApiError, type DocumentApiClient } from './apiClient.service'
import { usageError } from './cliError'
import { assertDestinationAvailable } from './destination'
import { continuationCommand, parseFields, project, SESSION_FIELDS, SESSION_SEARCH_FIELDS } from './outputBounds'
import { requireSessionCapabilities } from './protocol'
import { BASE_SESSION_COLLECTIONS, SESSION_COLLECTIONS, SessionDataService, type SessionCollection } from './sessionData.service'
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
  } else if (SESSION_COLLECTIONS.includes(noun as SessionCollection)) {
    action = 'collection'; capabilities = noun === 'messages' ? ['sessionData', 'sessionMessages'] : ['sessionData']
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
    fields: parseFields(parsed, action === 'search' ? SESSION_SEARCH_FIELDS : SESSION_FIELDS),
    nextCommand: (cursor) => continuationCommand(parsed, { cursor })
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

/** Apps with `sessionMessages` also say which session is open; older apps report only the one being listened in. */
const currentMessage = (data: Record<string, unknown>): string => {
  if (typeof data.activeSessionId === 'string') return `Listening in session: ${data.activeSessionId}`
  if (typeof data.selectedSessionId === 'string') return `Session ${data.selectedSessionId} is open; ExtraBrain is not listening.`
  return data.selectedSessionId === null ? 'No session is open in ExtraBrain.' : 'ExtraBrain is not listening in any session.'
}

const messageFor = (request: SessionRequest, data: Record<string, unknown>): string => {
  if (request.action === 'current') return currentMessage(data)
  if (request.action === 'session-export' || request.action === 'analysis-export') return `Export complete at ${request.output}; snapshot ${data.snapshot}; retrieval complete.`
  if (request.action === 'screenshot-export') return `Screenshot ${data.screenshotId} exported to ${request.output}; ${data.representation}, ${data.byteLength} bytes.`
  if ('items' in data) return `${request.action}: ${(data.items as unknown[]).length}/${data.totalCount} records; snapshot ${data.snapshot}; next cursor ${data.nextCursor ?? 'none'}.`
  if (request.action === 'analyses-get') {
    const provenance = data.provenance as Record<string, unknown>
    return `Analysis ${request.analysisId}: retrieval complete; provenance ${provenance.status}; missing ${JSON.stringify(provenance.missing)}.`
  }
  if (request.action === 'content') return `Content ${data.contentId}: offset ${data.offset}, next ${data.nextOffset ?? 'none'}, total ${data.totalChars}.`
  return `Session ${request.sessionId}: snapshot ${data.snapshot}; ${JSON.stringify(data.counts ?? {})}.`
}

const hasMessages = (discovery: Record<string, unknown>): boolean =>
  (discovery.capabilities as Record<string, unknown> | undefined)?.sessionMessages === true

export const executeSessionCommand = async (
  request: SessionRequest,
  client: DocumentApiClient,
  discovery: Record<string, unknown>
): Promise<CliResult> => {
  requireSessionCapabilities(discovery, request.capabilities)
  const service = new SessionDataService(client)
  const { action, options, sessionId, analysisId } = request
  let data: Record<string, unknown>
  if (action === 'session-export') data = await new SessionExportService(client).exportSession(request.output!, sessionId!, hasMessages(discovery) ? SESSION_COLLECTIONS : BASE_SESSION_COLLECTIONS)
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
  return { code: CliExitCode.SUCCESS, data, message }
}
