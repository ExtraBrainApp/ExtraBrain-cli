import { usageError } from './cliError'
import type { ParsedArguments } from './types'

/**
 * Keeps command output within what an AI agent's tool output can hold: default page sizes,
 * field projection, and the exact command that reads the next page.
 */

/** Matches the app's own limits, so the CLI rejects what the app would reject. */
export const TEXT_DEFAULT_MAX_CHARS = 20_000
export const TEXT_MAX_CHARS = 50_000
export const SEARCH_DEFAULT_LIMIT = 10
export const SEARCH_MAX_LIMIT = 20
export const LIST_DEFAULT_LIMIT = 25
export const LIST_MAX_LIMIT = 200

export const DOCUMENT_FIELDS = [
  'id', 'fileName', 'displayName', 'fileType', 'fileSize', 'description', 'enabled', 'extractionStatus',
  'extractionError', 'chunkCount', 'tokenCount', 'revision', 'indexGeneration', 'ingestionChannel',
  'ingestionClientLabel', 'importOperationId', 'groupId', 'sourceState', 'sourceAvailable', 'indexedAt',
  'updatedAt', 'createdAt'
] as const
export const SEARCH_RESULT_FIELDS = ['documentId', 'documentName', 'description', 'chunkId', 'chunkIndex', 'content', 'score'] as const
/**
 * Session summary fields. `title`, `lastActivityAt`, `pinnedAt` and `transcriptCount` come from
 * apps with `sessionMessages`; on older apps they are simply absent from each item.
 */
export const SESSION_FIELDS = [
  'id', 'title', 'lastActivityAt', 'pinnedAt', 'startedAt', 'endedAt', 'status', 'transcriptCount',
  'summaryTitle', 'summaryDescription', 'summaryBullets', 'summaryStatus', 'summaryError', 'summaryGeneratedAt'
] as const
export const SESSION_SEARCH_FIELDS = [...SESSION_FIELDS, 'snippet', 'snippetSource'] as const
/** Analysis list fields; `prompt` and `actionName` come from apps with `sessionMessages`. */
export const ANALYSIS_FIELDS = [
  'id', 'analysisId', 'sessionId', 'status', 'selectedProfile', 'prompt', 'actionName', 'createdAt', 'updatedAt'
] as const

/** Reads `--fields a,b,c`, or undefined when absent. Unknown or empty names are usage errors. */
export const parseFields = (parsed: ParsedArguments, allowed: readonly string[]): string[] | undefined => {
  const value = parsed.flags.get('fields')
  if (typeof value !== 'string') return undefined
  const names = value.split(',').map((name) => name.trim())
  if (names.some((name) => !name)) {
    throw usageError('INVALID_VALUE', '--fields must be a comma-separated list of field names', {
      details: { flag: '--fields', allowed: [...allowed] }
    })
  }
  const unknown = names.filter((name) => !allowed.includes(name))
  if (unknown.length) {
    throw usageError('INVALID_VALUE', `Unknown field${unknown.length > 1 ? 's' : ''} for --fields: ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}`, {
      details: { flag: '--fields', unknown, allowed: [...allowed] }
    })
  }
  return [...new Set(names)]
}

/** Keeps only the named fields of each item, in the order given. */
export const project = (items: readonly Record<string, unknown>[], fields: readonly string[] | undefined): Record<string, unknown>[] =>
  fields ? items.map((item) => Object.fromEntries(fields.filter((name) => name in item).map((name) => [name, item[name]]))) : [...items]

const SAFE_ARGUMENT = /^[A-Za-z0-9_./:@%+=,-]+$/

/** Quotes an argument for POSIX shells; single quotes also work in PowerShell when the value has none. */
const quote = (value: string): string => (SAFE_ARGUMENT.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`)

/**
 * The command that repeats this one with some flags changed, for example the next page.
 * It keeps every flag the caller gave, in order, and puts the arguments last.
 */
export const continuationCommand = (parsed: ParsedArguments, changes: Record<string, string>): string => {
  const flags = new Map(parsed.flags)
  flags.delete('json')
  for (const [name, value] of Object.entries(changes)) flags.set(name, value)
  const positionals = parsed.command.slice(parsed.words.length)
  const format = parsed.json ? ['--json'] : parsed.jsonFlag === false ? ['--json=false'] : []
  const parts = ['extrabrain', ...format, ...parsed.words]
  for (const [name, value] of flags) parts.push(`--${name}`, ...(value === true ? [] : [quote(value)]))
  if (positionals.some((value) => value.startsWith('-'))) parts.push('--')
  parts.push(...positionals.map(quote))
  return parts.join(' ')
}
