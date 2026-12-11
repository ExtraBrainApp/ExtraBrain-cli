import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { CliApiError, type DocumentApiClient } from './apiClient.service'
import { usageError } from './cliError'
import type { ProfileCapability } from './protocol'
import { requestJson } from './request.service'
import { CliExitCode, type CliResult, type ParsedArguments } from './types'

type JsonObject = Record<string, unknown>
type ProfileKind = 'system' | 'custom'

const PROFILE_SETTINGS = [
  'expandWindowOnAnalysis',
  'analyzeOnRegionCapture',
  'useFullSessionContext',
  'autoAnalyzeTopics',
  'autoAnalyzeQuestions'
] as const

const PROFILE_ICONS = new Set([
  'assistant', 'interview', 'system_design', 'behavioral', 'meeting', 'hr_screen', 'bug',
  'search', 'braces', 'database', 'sparkles', 'terminal', 'lightbulb', 'target',
  'message_square', 'brain', 'book_open', 'presentation', 'rocket', 'shield', 'wrench',
  'flask', 'chart', 'cpu', 'camera', 'microphone', 'pen_tool', 'palette',
  'graduation_cap', 'clipboard_check', 'list_checks', 'network', 'git_branch', 'hammer',
  'puzzle', 'file_text', 'bot', 'compass', 'life_buoy', 'zap', 'trophy', 'star',
  'megaphone', 'headphones', 'monitor', 'globe', 'map', 'workflow'
])
const ACTION_ICONS = new Set([
  'book_open_text', 'circle_question', 'message_reply', 'messages_square', 'pen_line',
  'clipboard_list', 'wand', ...PROFILE_ICONS
])

const SYSTEM_PROFILE_FLAGS = new Set(['json', 'revision', 'request-id', 'input', 'input-file', 'enabled', 'disabled'])

const flag = (parsed: ParsedArguments, name: string): string | undefined => {
  const value = parsed.flags.get(name)
  if (value === true) throw usageError('INVALID_VALUE', `--${name} requires a value`)
  return value
}

const kind = (value: string): ProfileKind => {
  if (value === 'system' || value === 'custom') return value
  throw usageError('INVALID_VALUE', 'profile kind must be system or custom')
}

const id = (value: string, label: string): string => {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw usageError('INVALID_VALUE', `${label} must be a valid profile or action ID`)
  return value
}

const revision = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw usageError('INVALID_VALUE', '--revision must be a nonnegative safe integer')
  }
  return Number(value)
}

/** Where JSON input comes from besides the arguments, and the platform for hints. */
export interface InputSource {
  stdin: () => Promise<string>
  platform: NodeJS.Platform
}

/** Reads all of stdin. A terminal has no piped input, so it fails instead of waiting for typing. */
export const readStdin = async (): Promise<string> => {
  if (process.stdin.isTTY) throw usageError('INVALID_VALUE', '--input - reads JSON from stdin, but nothing was piped in')
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks).toString('utf8')
}

const QUOTE_HINT = 'PowerShell 5.1 strips embedded quotes; use --input-file <path> or --input -.'

const readInput = async (parsed: ParsedArguments, source: InputSource): Promise<JsonObject | undefined> => {
  const inline = flag(parsed, 'input')
  const file = flag(parsed, 'input-file')
  if (inline !== undefined && file !== undefined) throw usageError('INVALID_VALUE', '--input and --input-file are mutually exclusive')
  let text = inline === '-' ? await source.stdin() : inline
  if (file !== undefined) {
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw usageError('INVALID_FILE', code === 'ENOENT' ? `Input file not found: ${file}` : `Cannot read input file ${file}${code ? ` (${code})` : ''}`)
    }
  }
  if (text === undefined) return undefined
  let parsedInput: unknown
  try {
    // Windows editors and PowerShell 5.1 often write UTF-8 with a byte order mark.
    parsedInput = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    const quotesStripped = source.platform === 'win32' && inline !== undefined && inline !== '-'
    throw usageError('INVALID_VALUE', 'input must contain valid JSON', quotesStripped ? { hint: QUOTE_HINT } : {})
  }
  if (!parsedInput || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) {
    throw usageError('INVALID_VALUE', 'input must be a JSON object')
  }
  return parsedInput as JsonObject
}

const assertKeys = (input: JsonObject, allowed: readonly string[], label: string): void => {
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key))
  if (unknown.length) throw usageError('INVALID_VALUE', `${label} contains unsupported fields: ${unknown.join(', ')}`)
}

const text = (input: JsonObject, key: string, max: number, requiredField: boolean): void => {
  const value = input[key]
  if (value === undefined) {
    if (requiredField) throw usageError('INVALID_VALUE', `${key} is required`)
    return
  }
  if (typeof value !== 'string' || value.length > max) throw usageError('INVALID_VALUE', `${key} must be text of at most ${max} characters`)
}

const boolean = (input: JsonObject, key: string): void => {
  if (input[key] !== undefined && typeof input[key] !== 'boolean') throw usageError('INVALID_VALUE', `${key} must be true or false`)
}

const settings = (input: JsonObject): void => {
  if (input.settings === undefined) return
  if (!input.settings || typeof input.settings !== 'object' || Array.isArray(input.settings)) throw usageError('INVALID_VALUE', 'settings must be an object')
  const settingInput = input.settings as JsonObject
  assertKeys(settingInput, PROFILE_SETTINGS, 'settings')
  for (const key of PROFILE_SETTINGS) {
    if (settingInput[key] !== undefined && settingInput[key] !== null && typeof settingInput[key] !== 'boolean') {
      throw usageError('INVALID_VALUE', `settings.${key} must be true, false, or null`)
    }
  }
}

const validateProfile = (input: JsonObject, create: boolean): void => {
  assertKeys(input, ['name', 'description', 'prompt', 'icon', 'enabled', 'settings'], 'profile input')
  text(input, 'name', 64, create)
  text(input, 'description', 300, create)
  text(input, 'prompt', 2000, create)
  if (input.icon !== undefined && (typeof input.icon !== 'string' || !PROFILE_ICONS.has(input.icon))) throw usageError('INVALID_VALUE', 'icon is not a supported profile icon')
  boolean(input, 'enabled')
  settings(input)
  if (!create && (Object.keys(input).length === 0 || (Object.keys(input).length === 1 && Object.keys(input.settings as JsonObject ?? {}).length === 0))) {
    throw usageError('INVALID_VALUE', 'profile patch must contain an editable field')
  }
}

const validateAction = (input: JsonObject, create: boolean): void => {
  assertKeys(input, ['name', 'prompt', 'icon', 'enabled'], 'action input')
  text(input, 'name', 40, create)
  text(input, 'prompt', 1000, create)
  if (input.icon !== undefined && (typeof input.icon !== 'string' || !ACTION_ICONS.has(input.icon))) throw usageError('INVALID_VALUE', 'icon is not a supported action icon')
  boolean(input, 'enabled')
  if (!create && Object.keys(input).length === 0) throw usageError('INVALID_VALUE', 'action patch must contain an editable field')
}

const commandFields = (parsed: ParsedArguments, action: 'profile' | 'action'): JsonObject => {
  const fields: JsonObject = {}
  for (const name of ['name', 'description', 'prompt', 'icon']) {
    const value = flag(parsed, name)
    if (value !== undefined) fields[name] = value
  }
  if (parsed.flags.has('enabled') && parsed.flags.has('disabled')) throw usageError('INVALID_VALUE', '--enabled and --disabled are mutually exclusive')
  if (parsed.flags.has('enabled')) fields.enabled = true
  if (parsed.flags.has('disabled')) fields.enabled = false
  if (action === 'profile') {
    const value: JsonObject = {}
    for (const name of PROFILE_SETTINGS) {
      const cliName = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
      const reset = `reset-${cliName}`
      if (parsed.flags.has(cliName) && parsed.flags.has(`no-${cliName}`)) throw usageError('INVALID_VALUE', `--${cliName} and --no-${cliName} are mutually exclusive`)
      if (parsed.flags.has(cliName)) value[name] = true
      if (parsed.flags.has(`no-${cliName}`)) value[name] = false
      if (parsed.flags.has(reset)) {
        if (value[name] !== undefined) throw usageError('INVALID_VALUE', `--${reset} cannot be combined with --${cliName}`)
        value[name] = null
      }
    }
    if (Object.keys(value).length) fields.settings = value
  }
  return fields
}

const mergeInput = async (parsed: ParsedArguments, action: 'profile' | 'action', source: InputSource): Promise<JsonObject> => {
  const json = await readInput(parsed, source)
  const flags = commandFields(parsed, action)
  if (json && Object.keys(flags).length) throw usageError('INVALID_VALUE', 'JSON input cannot be combined with field flags')
  return json ?? flags
}

const currentRevision = async (client: DocumentApiClient, path: string): Promise<number> => {
  const data = await requestJson(client, path)
  const value = data.revision
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new CliApiError('INVALID_RESPONSE', 'ExtraBrain did not return a valid settings revision')
  }
  return value
}

interface MutationIntent {
  /** The revision to expect; when omitted, the current one is read first. */
  revision?: number
  requestId: string
}

const mutationIntent = (parsed: ParsedArguments): MutationIntent => {
  const requestId = flag(parsed, 'request-id') ?? randomUUID()
  if (requestId.length < 1 || requestId.length > 200) throw usageError('INVALID_VALUE', '--request-id must contain 1 to 200 characters')
  return { revision: revision(flag(parsed, 'revision')), requestId }
}

const mutation = (
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  revisionPath: string,
  intent: MutationIntent,
  field: string,
  value?: unknown
) => async (client: DocumentApiClient): Promise<CliResult> => {
  const expectedRevision = intent.revision ?? await currentRevision(client, revisionPath)
  const { requestId } = intent
  const data = method === 'DELETE'
    ? await requestJson(client, path, method, undefined, {
      'x-extrabrain-expected-revision': String(expectedRevision),
      'x-extrabrain-request-id': requestId
    })
    : await requestJson(client, path, method, { requestId, expectedRevision, [field]: value })
  return {
    code: CliExitCode.SUCCESS,
    data: { ...data, expectedRevision, requestId },
    message: `Profile operation completed. Request ID: ${requestId}; expected revision: ${expectedRevision}${data.replayed === true ? ' (replayed)' : ''}.`
  }
}

const profilePath = (profileKind: ProfileKind, profileId: string): string =>
  `/api/v1/profiles/${profileKind}/${encodeURIComponent(profileId)}`

const actionsPath = (profileKind: ProfileKind, profileId: string): string =>
  `${profilePath(profileKind, profileId)}/actions`

/** A profiles command whose arguments and input are checked; only `execute` talks to the app. */
export interface PreparedProfileCommand {
  capabilities: ProfileCapability[]
  execute: (client: DocumentApiClient) => Promise<CliResult>
}

const read = (capability: ProfileCapability, path: string, message: string): PreparedProfileCommand => ({
  capabilities: [capability],
  execute: async (client) => ({ code: CliExitCode.SUCCESS, data: await requestJson(client, path), message })
})

const write = (capability: ProfileCapability, execute: PreparedProfileCommand['execute']): PreparedProfileCommand => ({
  capabilities: [capability],
  execute
})

/**
 * Checks a profiles command completely before any request. The command table has already
 * checked flags, value types and argument counts; this checks kinds, IDs and JSON input.
 */
export const prepareProfileCommand = async (
  parsed: ParsedArguments,
  source: InputSource = { stdin: readStdin, platform: process.platform }
): Promise<PreparedProfileCommand> => {
  const command = parsed.command
  const operation = command[1]
  if (operation === 'list') return read('profileRead', '/api/v1/profiles', 'Profiles listed.')
  if (operation === 'get') {
    return read('profileRead', profilePath(kind(command[2]!), id(command[3]!, 'profile ID')), 'Profile retrieved.')
  }
  if (operation === 'selection') return read('profileSelection', '/api/v1/profiles/selection', 'Profile selection retrieved.')
  if (operation === 'pin') {
    const profileKind = kind(command[2]!)
    const profileId = id(command[3]!, 'profile ID')
    return write('profileSelection', mutation('PATCH', '/api/v1/profiles/selection', '/api/v1/profiles/selection', mutationIntent(parsed), 'selection', { mode: 'pinned', profile: { kind: profileKind, id: profileId } }))
  }
  if (operation === 'auto') {
    return write('profileSelection', mutation('PATCH', '/api/v1/profiles/selection', '/api/v1/profiles/selection', mutationIntent(parsed), 'selection', { mode: 'auto' }))
  }
  if (operation === 'create') {
    const intent = mutationIntent(parsed)
    const input = await mergeInput(parsed, 'profile', source)
    validateProfile(input, true)
    return write('profileWrite', mutation('POST', '/api/v1/profiles/custom', '/api/v1/profiles', intent, 'profile', input))
  }
  if (operation === 'update') {
    const profileKind = kind(command[2]!)
    const profileId = id(command[3]!, 'profile ID')
    if (profileKind === 'system') {
      const unsupported = [...parsed.flags.keys()].find((name) => !SYSTEM_PROFILE_FLAGS.has(name))
      if (unsupported) throw usageError('UNKNOWN_FLAG', `--${unsupported} is not supported for system profiles; they accept only --enabled or --disabled`, { details: { flag: `--${unsupported}` } })
    }
    const intent = mutationIntent(parsed)
    const input = await mergeInput(parsed, 'profile', source)
    if (profileKind === 'system') {
      if (Object.keys(input).length !== 1 || typeof input.enabled !== 'boolean') throw usageError('INVALID_VALUE', 'system profile updates require exactly --enabled or --disabled')
      if (profileId === 'assistant' && input.enabled === false) throw usageError('INVALID_VALUE', 'Assistant must remain enabled')
    } else validateProfile(input, false)
    return write('profileWrite', mutation('PATCH', profilePath(profileKind, profileId), profilePath(profileKind, profileId), intent, 'patch', input))
  }
  if (operation === 'delete') {
    const profileKind = kind(command[2]!)
    const profileId = id(command[3]!, 'profile ID')
    if (profileKind === 'system') throw usageError('INVALID_VALUE', 'system profiles cannot be deleted')
    return write('profileWrite', mutation('DELETE', profilePath(profileKind, profileId), profilePath(profileKind, profileId), mutationIntent(parsed), 'unused'))
  }
  if (operation !== 'actions') throw usageError('UNKNOWN_COMMAND', `Unknown profiles command '${operation}'`)
  const action = command[2]
  const profileKind = kind(command[3]!)
  const profileId = id(command[4]!, 'profile ID')
  const base = actionsPath(profileKind, profileId)
  if (action === 'list') return read('profileActions', base, 'Profile actions listed.')
  if (action === 'get') {
    return read('profileActions', `${base}/${encodeURIComponent(id(command[5]!, 'action ID'))}`, 'Profile action retrieved.')
  }
  if (action === 'create') {
    const intent = mutationIntent(parsed)
    const input = await mergeInput(parsed, 'action', source)
    validateAction(input, true)
    return write('profileActions', mutation('POST', base, base, intent, 'action', input))
  }
  if (action === 'update') {
    const actionId = id(command[5]!, 'action ID')
    const intent = mutationIntent(parsed)
    const input = await mergeInput(parsed, 'action', source)
    validateAction(input, false)
    return write('profileActions', mutation('PATCH', `${base}/${encodeURIComponent(actionId)}`, `${base}/${encodeURIComponent(actionId)}`, intent, 'patch', input))
  }
  if (action === 'delete') {
    const actionId = id(command[5]!, 'action ID')
    return write('profileActions', mutation('DELETE', `${base}/${encodeURIComponent(actionId)}`, `${base}/${encodeURIComponent(actionId)}`, mutationIntent(parsed), 'unused'))
  }
  if (action === 'order') {
    const actionIds = command.slice(5).map((value) => id(value, 'action ID'))
    return write('profileActions', mutation('PUT', `${base}/order`, base, mutationIntent(parsed), 'actionIds', actionIds))
  }
  throw usageError('UNKNOWN_COMMAND', `Unknown profiles actions command '${action}'`)
}
