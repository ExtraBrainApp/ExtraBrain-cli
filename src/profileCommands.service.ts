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

const SYSTEM_PROFILE_FLAGS = new Set(['json', 'revision', 'request-id', 'force-latest', 'dry-run', 'input', 'input-file', 'enabled', 'disabled'])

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
  const onlyEmptySettings = Object.keys(input).length === 1 && input.settings !== undefined && Object.keys(input.settings as JsonObject).length === 0
  if (!create && (Object.keys(input).length === 0 || onlyEmptySettings)) {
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

const invalidResponse = (message: string): never => {
  throw new CliApiError('INVALID_RESPONSE', message)
}

const revisionOf = (data: JsonObject): number => {
  const value = data.revision
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidResponse('ExtraBrain did not return a valid settings revision')
  return value as number
}

const named = (data: JsonObject, key: 'profile' | 'action'): { kind?: ProfileKind; id: string; displayName: string } => {
  const item = data[key] as JsonObject | undefined
  if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.name !== 'string') {
    invalidResponse(`ExtraBrain did not return the ${key} with its name`)
  }
  const value = item as { kind?: unknown; id: string; name: string }
  return { ...(value.kind === 'system' || value.kind === 'custom' ? { kind: value.kind } : {}), id: value.id, displayName: value.name }
}

/** How a write gets its expected revision. */
type RevisionPolicy =
  /** Writes that replace or remove what exists: --revision or --force-latest is required. */
  | 'guarded'
  /** Writes that add or select: the current revision is read when --revision is not given. */
  | 'current'

interface MutationIntent {
  /** The revision to expect; when omitted, the current one is used. */
  revision?: number
  /** --force-latest: the current revision was asked for explicitly. */
  forceLatest: boolean
  dryRun: boolean
  requestId: string
}

const mutationIntent = (parsed: ParsedArguments, policy: RevisionPolicy): MutationIntent => {
  const requestId = flag(parsed, 'request-id') ?? randomUUID()
  if (requestId.length < 1 || requestId.length > 200) throw usageError('INVALID_VALUE', '--request-id must contain 1 to 200 characters')
  const given = revision(flag(parsed, 'revision'))
  const forceLatest = parsed.flags.has('force-latest')
  const name = parsed.words.join(' ')
  if (given !== undefined && forceLatest) {
    throw usageError('INVALID_VALUE', `--revision and --force-latest are mutually exclusive for ${name}`, { details: { flag: '--force-latest' } })
  }
  if (policy === 'guarded' && given === undefined && !forceLatest) {
    throw usageError('MISSING_ARGUMENT', `--revision is required for ${name}`, {
      hint: `Pass --revision <n> with the "revision" from \`extrabrain --json profiles get\` or \`profiles actions list\`, or pass --force-latest to apply the change to whatever the current revision is.`,
      details: { flag: '--revision', command: name, alternatives: ['--revision <n>', '--force-latest'] }
    })
  }
  return { revision: given, forceLatest, dryRun: parsed.flags.has('dry-run'), requestId }
}

/** The target of a write, as one read before the write names it. */
type Target = JsonObject & { displayName: string }

interface MutationPlan {
  capability: ProfileCapability
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  path: string
  /** The body field that carries the change; DELETE has none. */
  field?: string
  value?: unknown
  /** A read that reports the current settings revision and names the target. */
  readPath: string
  target: (read: JsonObject) => Target
  /** The name after the write, when the write renames or creates the target. */
  nameAfter?: (data: JsonObject) => string | undefined
  /** Checks a dry run makes that the app would make on the write. */
  check?: (read: JsonObject, client: DocumentApiClient) => Promise<void> | void
  /** The dry-run key, such as `wouldDelete`, and what else it reports. */
  dryRunKey: string
  dryRunExtra?: JsonObject
  /** Past and future phrasing, such as `Deleted custom profile 'Recruiter' (p1)`. */
  done: (name: string) => string
  would: (name: string) => string
}

const conflict = (expectedRevision: number, currentRevision: number): CliApiError =>
  new CliApiError('REVISION_CONFLICT', `Settings changed: --revision ${expectedRevision} is not the current revision ${currentRevision}`, 409, { currentRevision, expectedRevision }, true)

const executeMutation = (plan: MutationPlan, intent: MutationIntent) => async (client: DocumentApiClient): Promise<CliResult> => {
  // One read names the target and gives the current revision for --force-latest and dry runs.
  const read = await requestJson(client, plan.readPath)
  const target = plan.target(read)
  const currentRevision = revisionOf(read)
  if (intent.dryRun) {
    if (intent.revision !== undefined && intent.revision !== currentRevision) throw conflict(intent.revision, currentRevision)
    await plan.check?.(read, client)
    return {
      code: CliExitCode.SUCCESS,
      data: { dryRun: true, displayName: target.displayName, [plan.dryRunKey]: { ...target, revision: currentRevision, ...plan.dryRunExtra } },
      message: `Dry run: would ${plan.would(target.displayName)} at revision ${currentRevision}. Nothing was changed.`
    }
  }
  const expectedRevision = intent.revision ?? currentRevision
  const { requestId } = intent
  const data = plan.method === 'DELETE'
    ? await requestJson(client, plan.path, plan.method, undefined, {
      'x-extrabrain-expected-revision': String(expectedRevision),
      'x-extrabrain-request-id': requestId
    })
    : await requestJson(client, plan.path, plan.method, { requestId, expectedRevision, [plan.field!]: plan.value })
  const displayName = plan.nameAfter?.(data) ?? target.displayName
  const revisionNote = intent.forceLatest
    ? `the latest revision ${expectedRevision} (--force-latest)`
    : `expected revision ${expectedRevision}`
  return {
    code: CliExitCode.SUCCESS,
    data: { ...data, displayName, expectedRevision, requestId, ...(intent.forceLatest ? { forcedLatest: true } : {}) },
    message: `${plan.done(displayName)} at ${revisionNote}${data.replayed === true ? ' (replayed)' : ''}. Request ID: ${requestId}.`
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

/** Commands that replace or remove what exists, by their last word. */
const GUARDED_OPERATIONS = new Set(['update', 'delete', 'order'])
const WRITE_OPERATIONS = new Set([...GUARDED_OPERATIONS, 'create', 'pin', 'auto'])

const quoted = (name: string): string => `'${name}'`
const AUTO_SELECTION = 'Automatic profile selection'

const readOnly = (message: string): CliApiError => new CliApiError('READ_ONLY', message, 400)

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
  const last = parsed.words.at(-1)!
  // Checked first, so a missing --revision fails before any input is read.
  const intent = WRITE_OPERATIONS.has(last) ? mutationIntent(parsed, GUARDED_OPERATIONS.has(last) ? 'guarded' : 'current') : undefined
  const write = (plan: MutationPlan): PreparedProfileCommand => ({ capabilities: [plan.capability], execute: executeMutation(plan, intent!) })
  if (operation === 'list') return read('profileRead', '/api/v1/profiles', 'Profiles listed.')
  if (operation === 'get') {
    return read('profileRead', profilePath(kind(command[2]!), id(command[3]!, 'profile ID')), 'Profile retrieved.')
  }
  if (operation === 'selection') return read('profileSelection', '/api/v1/profiles/selection', 'Profile selection retrieved.')
  if (operation === 'pin') {
    const profileKind = kind(command[2]!)
    const profileId = id(command[3]!, 'profile ID')
    return write({
      capability: 'profileSelection', method: 'PATCH', path: '/api/v1/profiles/selection',
      field: 'selection', value: { mode: 'pinned', profile: { kind: profileKind, id: profileId } },
      readPath: profilePath(profileKind, profileId), target: (data) => named(data, 'profile'),
      check: (data) => {
        if ((data.profile as JsonObject).enabled === false) throw new CliApiError('INVALID_REQUEST', 'Disabled profiles cannot be pinned', 400)
      },
      dryRunKey: 'wouldPin',
      done: (name) => `Pinned ${profileKind} profile ${quoted(name)} (${profileId})`,
      would: (name) => `pin ${profileKind} profile ${quoted(name)} (${profileId})`
    })
  }
  if (operation === 'auto') {
    return write({
      capability: 'profileSelection', method: 'PATCH', path: '/api/v1/profiles/selection',
      field: 'selection', value: { mode: 'auto' },
      readPath: '/api/v1/profiles/selection', target: () => ({ mode: 'auto', displayName: AUTO_SELECTION }),
      dryRunKey: 'wouldSelect',
      done: (name) => `Switched to ${quoted(name)}`,
      would: (name) => `switch to ${quoted(name)}`
    })
  }
  if (operation === 'create') {
    const input = await mergeInput(parsed, 'profile', source)
    validateProfile(input, true)
    return write({
      capability: 'profileWrite', method: 'POST', path: '/api/v1/profiles/custom', field: 'profile', value: input,
      readPath: '/api/v1/profiles', target: () => ({ kind: 'custom', displayName: input.name as string }),
      nameAfter: (data) => (data.profile as JsonObject | undefined)?.name as string | undefined,
      dryRunKey: 'wouldCreate', dryRunExtra: { input },
      done: (name) => `Created custom profile ${quoted(name)}`,
      would: (name) => `create custom profile ${quoted(name)}`
    })
  }
  if (operation === 'update') {
    const profileKind = kind(command[2]!)
    const profileId = id(command[3]!, 'profile ID')
    if (profileKind === 'system') {
      const unsupported = [...parsed.flags.keys()].find((name) => !SYSTEM_PROFILE_FLAGS.has(name))
      if (unsupported) throw usageError('UNKNOWN_FLAG', `--${unsupported} is not supported for system profiles; they accept only --enabled or --disabled`, { details: { flag: `--${unsupported}` } })
    }
    const input = await mergeInput(parsed, 'profile', source)
    if (profileKind === 'system') {
      if (Object.keys(input).length !== 1 || typeof input.enabled !== 'boolean') throw usageError('INVALID_VALUE', 'system profile updates require exactly --enabled or --disabled')
      if (profileId === 'assistant' && input.enabled === false) throw usageError('INVALID_VALUE', 'Assistant must remain enabled')
    } else validateProfile(input, false)
    return write({
      capability: 'profileWrite', method: 'PATCH', path: profilePath(profileKind, profileId), field: 'patch', value: input,
      readPath: profilePath(profileKind, profileId), target: (data) => named(data, 'profile'),
      nameAfter: (data) => (data.profile as JsonObject | undefined)?.name as string | undefined,
      dryRunKey: 'wouldUpdate', dryRunExtra: { patch: input },
      done: (name) => `Updated ${profileKind} profile ${quoted(name)} (${profileId})`,
      would: (name) => `update ${profileKind} profile ${quoted(name)} (${profileId})`
    })
  }
  if (operation === 'delete') {
    const profileKind = kind(command[2]!)
    const profileId = id(command[3]!, 'profile ID')
    if (profileKind === 'system') throw usageError('INVALID_VALUE', 'system profiles cannot be deleted')
    return write({
      capability: 'profileWrite', method: 'DELETE', path: profilePath(profileKind, profileId),
      readPath: profilePath(profileKind, profileId), target: (data) => named(data, 'profile'),
      dryRunKey: 'wouldDelete',
      done: (name) => `Deleted custom profile ${quoted(name)} (${profileId})`,
      would: (name) => `delete custom profile ${quoted(name)} (${profileId})`
    })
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
  const owner = (data: JsonObject): Target => named(data, 'profile')
  if (action === 'create') {
    const input = await mergeInput(parsed, 'action', source)
    validateAction(input, true)
    return write({
      capability: 'profileActions', method: 'POST', path: base, field: 'action', value: input,
      readPath: profilePath(profileKind, profileId),
      target: (data) => ({ displayName: input.name as string, profile: owner(data) }),
      nameAfter: (data) => (data.action as JsonObject | undefined)?.name as string | undefined,
      dryRunKey: 'wouldCreate', dryRunExtra: { input },
      done: (name) => `Created action ${quoted(name)} in ${profileKind} profile ${profileId}`,
      would: (name) => `create action ${quoted(name)} in ${profileKind} profile ${profileId}`
    })
  }
  if (action === 'update') {
    const actionId = id(command[5]!, 'action ID')
    const input = await mergeInput(parsed, 'action', source)
    validateAction(input, false)
    const path = `${base}/${encodeURIComponent(actionId)}`
    return write({
      capability: 'profileActions', method: 'PATCH', path, field: 'patch', value: input,
      readPath: path, target: (data) => named(data, 'action'),
      nameAfter: (data) => (data.action as JsonObject | undefined)?.name as string | undefined,
      check: (data) => {
        if ((data.action as JsonObject).kind === 'system' && Object.keys(input).some((key) => key !== 'enabled')) throw readOnly('Built-in action content is read-only')
      },
      dryRunKey: 'wouldUpdate', dryRunExtra: { patch: input },
      done: (name) => `Updated action ${quoted(name)} (${actionId})`,
      would: (name) => `update action ${quoted(name)} (${actionId})`
    })
  }
  if (action === 'delete') {
    const actionId = id(command[5]!, 'action ID')
    const path = `${base}/${encodeURIComponent(actionId)}`
    return write({
      capability: 'profileActions', method: 'DELETE', path,
      readPath: path, target: (data) => named(data, 'action'),
      check: (data) => {
        if ((data.action as JsonObject).kind === 'system') throw readOnly('Built-in actions cannot be deleted')
      },
      dryRunKey: 'wouldDelete',
      done: (name) => `Deleted action ${quoted(name)} (${actionId})`,
      would: (name) => `delete action ${quoted(name)} (${actionId})`
    })
  }
  if (action === 'order') {
    const actionIds = command.slice(5).map((value) => id(value, 'action ID'))
    return write({
      capability: 'profileActions', method: 'PUT', path: `${base}/order`, field: 'actionIds', value: actionIds,
      readPath: profilePath(profileKind, profileId),
      target: (data) => ({ displayName: owner(data).displayName, profile: owner(data) }),
      check: async (_data, client) => {
        const actions = (await requestJson(client, base)).actions
        const owned = new Set(Array.isArray(actions) ? actions.map((item) => (item as JsonObject).id) : [])
        if (actionIds.length !== owned.size || new Set(actionIds).size !== owned.size || actionIds.some((value) => !owned.has(value))) {
          throw new CliApiError('INVALID_REQUEST', `actionIds must contain every action of the profile exactly once: ${[...owned].join(' ')}`, 400)
        }
      },
      dryRunKey: 'wouldOrder', dryRunExtra: { actionIds },
      done: (name) => `Reordered the actions of ${profileKind} profile ${quoted(name)} (${profileId})`,
      would: (name) => `reorder the actions of ${profileKind} profile ${quoted(name)} (${profileId})`
    })
  }
  throw usageError('UNKNOWN_COMMAND', `Unknown profiles actions command '${action}'`)
}
