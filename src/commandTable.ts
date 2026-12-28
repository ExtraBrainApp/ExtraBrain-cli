import { usageError, type CliError } from './cliError'
import { LIST_MAX_LIMIT, SEARCH_MAX_LIMIT, TEXT_MAX_CHARS } from './outputBounds'
import { MESSAGES_COLLECTION, SESSION_COLLECTIONS } from './sessionData.service'

/**
 * The one table of every command: its words, the flags it accepts with their value types,
 * and how many positional arguments it takes. Parsing, validation, suggestions and help
 * all come from here, so a command cannot accept input that the table does not list.
 */

export type FlagSpec =
  | { type: 'boolean' }
  | { type: 'string'; required?: boolean; allowEmpty?: boolean; repeatable?: boolean; placeholder?: string }
  | { type: 'integer'; required?: boolean; min: number; max?: number }

export interface CommandSpec {
  /** Stable identifier, such as `documents.delete`. */
  id: string
  words: readonly string[]
  /** The help line, without the leading `extrabrain `. */
  usage: string
  flags: Readonly<Record<string, FlagSpec>>
  positionals: { names: readonly string[]; min: number; max: number }
  /** Hidden commands still work but share a help line with a sibling. */
  hidden?: boolean
}

const bool: FlagSpec = { type: 'boolean' }
const text = (options: { required?: boolean; allowEmpty?: boolean; repeatable?: boolean } = {}): FlagSpec => ({ type: 'string', ...options })
const integer = (min: number, options: { required?: boolean; max?: number } = {}): FlagSpec => ({ type: 'integer', min, ...options })
const args = (names: readonly string[], min = names.length, max = names.length) => ({ names, min, max })
const NONE = args([])

/** Flags every command accepts. `--help` and `--version` are handled before command lookup. */
export const GLOBAL_FLAGS: Readonly<Record<string, FlagSpec>> = { json: bool, help: bool, version: bool }

const SESSION_PAGE_FLAGS = { limit: integer(1, { max: 200 }), cursor: text() }
const SESSION_LIST_FLAGS = { ...SESSION_PAGE_FLAGS, since: integer(0), until: integer(0), fields: text() }
const MUTATION_FLAGS = { revision: integer(0), 'request-id': text(), 'dry-run': bool }
/** Writes that replace or remove what exists: they need --revision, or --force-latest to use the current one. */
const GUARDED_FLAGS = { ...MUTATION_FLAGS, 'force-latest': bool }
const PROFILE_SETTING_FLAGS = Object.fromEntries(
  ['expand-window-on-analysis', 'analyze-on-region-capture', 'use-full-session-context', 'auto-analyze-topics', 'auto-analyze-questions']
    .flatMap((name) => [name, `no-${name}`, `reset-${name}`])
    .map((name) => [name, bool])
)
const INPUT_FLAGS = { input: text(), 'input-file': text(), enabled: bool, disabled: bool }
const PROFILE_FIELD_FLAGS = {
  ...INPUT_FLAGS,
  name: text({ allowEmpty: true }), description: text({ allowEmpty: true }), prompt: text({ allowEmpty: true }), icon: text(),
  ...PROFILE_SETTING_FLAGS
}
const ACTION_FIELD_FLAGS = { ...INPUT_FLAGS, name: text({ allowEmpty: true }), prompt: text({ allowEmpty: true }), icon: text() }
const PROFILE = ['system|custom', 'profile-id'] as const

export const COMMANDS: readonly CommandSpec[] = [
  { id: 'help', words: ['help'], usage: 'help [<command>]', flags: {}, positionals: args(['command'], 0, Infinity) },
  { id: 'version', words: ['version'], usage: '--version', flags: {}, positionals: NONE },
  { id: 'capabilities', words: ['capabilities'], usage: 'capabilities', flags: {}, positionals: NONE },
  { id: 'update', words: ['update'], usage: 'update [--check]', flags: { check: bool }, positionals: NONE },
  { id: 'telemetry.status', words: ['telemetry', 'status'], usage: 'telemetry status', flags: {}, positionals: NONE },
  { id: 'pair', words: ['pair'], usage: 'pair [--scope <scope>]...  (older app versions only)', flags: { scope: text({ repeatable: true }) }, positionals: NONE },

  {
    id: 'documents.import', words: ['documents', 'import'],
    usage: 'documents import [--group <name> | --new-group <name> | --group-id <id>] [--recursive] [--dry-run] [--] <files-or-directories...>',
    flags: { group: text(), 'new-group': text(), 'group-id': text(), recursive: bool, 'dry-run': bool }, positionals: args(['files-or-directories'], 1, Infinity)
  },
  { id: 'documents.resume', words: ['documents', 'resume'], usage: 'documents resume <resume-id>', flags: {}, positionals: args(['resume-id']) },
  { id: 'documents.status', words: ['documents', 'status'], usage: 'documents status [--item] <batch-or-item-id>', flags: { item: bool }, positionals: args(['batch-or-item-id']) },
  { id: 'documents.groups', words: ['documents', 'groups'], usage: 'documents groups', flags: {}, positionals: NONE },
  {
    id: 'documents.groups.delete', words: ['documents', 'groups', 'delete'],
    usage: 'documents groups delete <group-id> (--revision <n> | --force-latest) [--request-id <id>] [--dry-run]  (also deletes its documents)',
    flags: GUARDED_FLAGS, positionals: args(['group-id'])
  },
  {
    id: 'documents.list', words: ['documents', 'list'], usage: 'documents list [--limit <n>] [--cursor <cursor>] [--fields <a,b,...>]',
    flags: { limit: integer(1, { max: LIST_MAX_LIMIT }), cursor: text(), fields: text() }, positionals: NONE
  },
  {
    id: 'documents.text', words: ['documents', 'text'], usage: 'documents text --generation <n> [--offset <n>] [--max-chars <n>] <document-id>',
    flags: { generation: integer(0, { required: true }), offset: integer(0), 'max-chars': integer(1, { max: TEXT_MAX_CHARS }) }, positionals: args(['document-id'])
  },
  { id: 'documents.search', words: ['documents', 'search'], usage: 'documents search [--limit <n>] [--fields <a,b,...>] <query>', flags: { limit: integer(1, { max: SEARCH_MAX_LIMIT }), fields: text() }, positionals: args(['query'], 1, Infinity) },
  { id: 'documents.export', words: ['documents', 'export'], usage: 'documents export --output <new-file> <document-id>', flags: { output: text({ required: true }) }, positionals: args(['document-id']) },
  {
    id: 'documents.rename', words: ['documents', 'rename'],
    usage: 'documents rename --name <text> (--revision <n> | --force-latest) [--request-id <id>] [--dry-run] <document-id>',
    flags: { name: text({ required: true }), ...GUARDED_FLAGS }, positionals: args(['document-id'])
  },
  {
    id: 'documents.replace', words: ['documents', 'replace'],
    usage: 'documents replace (--revision <n> | --force-latest) [--request-id <id>] [--dry-run] <document-id> <file>',
    flags: GUARDED_FLAGS, positionals: args(['document-id', 'file'])
  },
  {
    id: 'documents.move', words: ['documents', 'move'],
    usage: 'documents move (--group <name> | --group-id <id> | --ungrouped) (--revision <n> | --force-latest) [--allow-same-name] [--request-id <id>] [--dry-run] <document-id...>',
    flags: { group: text(), 'group-id': text(), ungrouped: bool, 'allow-same-name': bool, ...GUARDED_FLAGS },
    positionals: args(['document-id'], 1, Infinity)
  },
  { id: 'documents.delete', words: ['documents', 'delete'], usage: 'documents delete --revision <n> [--dry-run] <document-id>', flags: { revision: integer(0, { required: true }), 'dry-run': bool }, positionals: args(['document-id']) },

  { id: 'sessions.list', words: ['sessions', 'list'], usage: 'sessions list [--limit <n>] [--cursor <cursor>] [--since <seconds>] [--until <seconds>] [--fields <a,b,...>]', flags: SESSION_LIST_FLAGS, positionals: NONE },
  { id: 'sessions.search', words: ['sessions', 'search'], usage: 'sessions search [--limit <n>] [--cursor <cursor>] [--since <seconds>] [--until <seconds>] [--fields <a,b,...>] <query>', flags: SESSION_LIST_FLAGS, positionals: args(['query']) },
  { id: 'sessions.current', words: ['sessions', 'current'], usage: 'sessions current', flags: {}, positionals: NONE },
  { id: 'sessions.get', words: ['sessions', 'get'], usage: 'sessions get <session-id>', flags: {}, positionals: args(['session-id']) },
  ...SESSION_COLLECTIONS.map((collection, index): CommandSpec => ({
    id: `sessions.${collection}`, words: ['sessions', collection],
    usage: `sessions <${SESSION_COLLECTIONS.join('|')}> [--limit <n>] [--cursor <cursor>] <session-id>`,
    flags: SESSION_PAGE_FLAGS, positionals: args(['session-id']), hidden: index > 0
  })),
  {
    id: `sessions.${MESSAGES_COLLECTION}`, words: ['sessions', MESSAGES_COLLECTION],
    usage: `sessions ${MESSAGES_COLLECTION} [--limit <n>] [--cursor <cursor>] <session-id>`,
    flags: SESSION_PAGE_FLAGS, positionals: args(['session-id'])
  },
  {
    id: 'sessions.content', words: ['sessions', 'content'], usage: 'sessions content --snapshot <snapshot> [--offset <n>] [--max-chars <n>] <session-id> <content-id>',
    flags: { snapshot: text({ required: true }), offset: integer(0), 'max-chars': integer(1, { max: 100_000 }) }, positionals: args(['session-id', 'content-id'])
  },
  { id: 'sessions.analyses.list', words: ['sessions', 'analyses', 'list'], usage: 'sessions analyses list [--limit <n>] [--cursor <cursor>] [--fields <a,b,...>] <session-id>', flags: { ...SESSION_PAGE_FLAGS, fields: text() }, positionals: args(['session-id']) },
  { id: 'sessions.analyses.get', words: ['sessions', 'analyses', 'get'], usage: 'sessions analyses get <session-id> <analysis-id>', flags: {}, positionals: args(['session-id', 'analysis-id']) },
  { id: 'sessions.export', words: ['sessions', 'export'], usage: 'sessions export --output <new-directory> <session-id>', flags: { output: text({ required: true }) }, positionals: args(['session-id']) },
  {
    id: 'sessions.screenshot.export', words: ['sessions', 'screenshot', 'export'], usage: 'sessions screenshot export --output <new-file> [--representation <name>] <session-id> <screenshot-id>',
    flags: { output: text({ required: true }), representation: text() }, positionals: args(['session-id', 'screenshot-id'])
  },
  {
    id: 'sessions.prepare', words: ['sessions', 'prepare'],
    usage: 'sessions prepare --name <text> [--at <iso-time>] --profile <system|custom>:<profile-id> (--documents <id,id,...> | --no-documents) [--request-id <id>] [--dry-run]',
    flags: {
      name: text({ required: true }), at: text(), profile: text({ required: true }),
      documents: text(), 'no-documents': bool, 'request-id': text(), 'dry-run': bool
    },
    positionals: NONE
  },
  { id: 'sessions.preparations.list', words: ['sessions', 'preparations', 'list'], usage: 'sessions preparations list', flags: {}, positionals: NONE },
  {
    id: 'sessions.preparations.discard', words: ['sessions', 'preparations', 'discard'],
    usage: 'sessions preparations discard (--revision <n> | --force-latest) [--request-id <id>] [--dry-run] <preparation-id>',
    flags: GUARDED_FLAGS, positionals: args(['preparation-id'])
  },
  { id: 'sessions.analyses.export', words: ['sessions', 'analyses', 'export'], usage: 'sessions analyses export --output <new-directory> <session-id> <analysis-id>', flags: { output: text({ required: true }) }, positionals: args(['session-id', 'analysis-id']) },

  { id: 'profiles.list', words: ['profiles', 'list'], usage: 'profiles list', flags: {}, positionals: NONE },
  { id: 'profiles.get', words: ['profiles', 'get'], usage: 'profiles get <system|custom> <profile-id>', flags: {}, positionals: args(PROFILE) },
  { id: 'profiles.selection', words: ['profiles', 'selection'], usage: 'profiles selection', flags: {}, positionals: NONE },
  { id: 'profiles.pin', words: ['profiles', 'pin'], usage: 'profiles pin <system|custom> <profile-id> [mutation flags]', flags: MUTATION_FLAGS, positionals: args(PROFILE) },
  { id: 'profiles.auto', words: ['profiles', 'auto'], usage: 'profiles auto [mutation flags]', flags: MUTATION_FLAGS, positionals: NONE },
  {
    id: 'profiles.create', words: ['profiles', 'create'],
    usage: 'profiles create (--input <json> | --input-file <path> | --name <text> --description <text> --prompt <text>) [profile flags] [mutation flags]',
    flags: { ...PROFILE_FIELD_FLAGS, ...MUTATION_FLAGS }, positionals: NONE
  },
  { id: 'profiles.update', words: ['profiles', 'update'], usage: 'profiles update <system|custom> <profile-id> (--revision <n> | --force-latest) [profile flags] [mutation flags]', flags: { ...PROFILE_FIELD_FLAGS, ...GUARDED_FLAGS }, positionals: args(PROFILE) },
  { id: 'profiles.delete', words: ['profiles', 'delete'], usage: 'profiles delete custom <profile-id> (--revision <n> | --force-latest) [mutation flags]', flags: GUARDED_FLAGS, positionals: args(PROFILE) },
  { id: 'profiles.actions.list', words: ['profiles', 'actions', 'list'], usage: 'profiles actions list <system|custom> <profile-id>', flags: {}, positionals: args(PROFILE) },
  { id: 'profiles.actions.get', words: ['profiles', 'actions', 'get'], usage: 'profiles actions get <system|custom> <profile-id> <action-id>', flags: {}, positionals: args([...PROFILE, 'action-id']) },
  { id: 'profiles.actions.create', words: ['profiles', 'actions', 'create'], usage: 'profiles actions create <system|custom> <profile-id> [action flags] [mutation flags]', flags: { ...ACTION_FIELD_FLAGS, ...MUTATION_FLAGS }, positionals: args(PROFILE) },
  { id: 'profiles.actions.update', words: ['profiles', 'actions', 'update'], usage: 'profiles actions update <system|custom> <profile-id> <action-id> (--revision <n> | --force-latest) [action flags] [mutation flags]', flags: { ...ACTION_FIELD_FLAGS, ...GUARDED_FLAGS }, positionals: args([...PROFILE, 'action-id']) },
  { id: 'profiles.actions.delete', words: ['profiles', 'actions', 'delete'], usage: 'profiles actions delete <system|custom> <profile-id> <action-id> (--revision <n> | --force-latest) [mutation flags]', flags: GUARDED_FLAGS, positionals: args([...PROFILE, 'action-id']) },
  { id: 'profiles.actions.order', words: ['profiles', 'actions', 'order'], usage: 'profiles actions order <system|custom> <profile-id> <action-id>... (--revision <n> | --force-latest) [mutation flags]', flags: GUARDED_FLAGS, positionals: args([...PROFILE, 'action-id'], 3, Infinity) }
]

/** Whether each known flag takes a value. A flag name means the same thing in every command. */
const FLAG_TAKES_VALUE: ReadonlyMap<string, boolean> = (() => {
  const kinds = new Map<string, boolean>()
  for (const flags of [GLOBAL_FLAGS, ...COMMANDS.map((command) => command.flags)]) {
    for (const [name, spec] of Object.entries(flags)) {
      const takesValue = spec.type !== 'boolean'
      if (kinds.has(name) && kinds.get(name) !== takesValue) throw new Error(`Flag --${name} has conflicting types`)
      kinds.set(name, takesValue)
    }
  }
  return kinds
})()

export interface Tokens {
  /** Positional words before `--`. */
  words: string[]
  /** Positional words after `--`. */
  separated: string[]
  flags: Map<string, string | true>
  /** Whether output is JSON: `--json` when given, else the caller's default. */
  json: boolean
  /** `--json` (true) or `--json=false` (false) as given; undefined when absent. */
  jsonFlag?: boolean
  /** The first problem found while reading the arguments, reported after `json` is known. */
  error?: CliError
}

const BOOLEAN_VALUES: Readonly<Record<string, boolean>> = { true: true, false: false, '1': true, '0': false }

/**
 * Splits arguments into words and flags. It never throws: it records the first problem and
 * keeps reading, so `--json` anywhere before `--` still decides the output format.
 */
export const tokenize = (args: readonly string[]): Tokens => {
  const tokens: Tokens = { words: [], separated: [], flags: new Map(), json: false }
  const fail = (error: CliError): void => {
    tokens.error ??= error
  }
  let afterSeparator = false
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!
    if (afterSeparator) {
      tokens.separated.push(value)
      continue
    }
    if (value === '--') {
      afterSeparator = true
      continue
    }
    if (value.startsWith('--')) {
      const equals = value.indexOf('=')
      const name = value.slice(2, equals < 0 ? undefined : equals)
      const inline = equals < 0 ? undefined : value.slice(equals + 1)
      const takesValue = FLAG_TAKES_VALUE.get(name)
      let flagValue: string | true | undefined
      if (takesValue === false) {
        if (inline === undefined) flagValue = true
        else if (inline in BOOLEAN_VALUES) flagValue = BOOLEAN_VALUES[inline] ? true : undefined
        else fail(usageError('INVALID_VALUE', `--${name} does not take a value; use --${name} or --${name}=false`))
      } else if (takesValue === true) {
        if (inline !== undefined) flagValue = inline
        else {
          const next = args[index + 1]
          if (next === undefined || next.startsWith('--')) {
            fail(usageError('MISSING_ARGUMENT', `--${name} requires a value`))
          } else {
            flagValue = next
            index += 1
          }
        }
      } else flagValue = inline ?? true
      if (flagValue === undefined) {
        if (name === 'json') tokens.jsonFlag = false
        tokens.flags.delete(name)
        continue
      }
      const existing = tokens.flags.get(name)
      if (existing !== undefined) {
        if (name === 'scope' && typeof existing === 'string' && typeof flagValue === 'string') {
          tokens.flags.set(name, `${existing},${flagValue}`)
        } else fail(usageError('DUPLICATE_FLAG', `--${name} may only be supplied once`))
        continue
      }
      tokens.flags.set(name, flagValue)
      continue
    }
    // A dash word such as `-h` or `-notes.md` before `--` is treated as a flag; a quoted phrase
    // with spaces (a search query) is not.
    if (value.length > 1 && value.startsWith('-') && !/\s/.test(value)) {
      const suggestion = suggestShortFlag(value)
      fail(usageError('UNKNOWN_FLAG', `Unknown flag ${value}.${suggestion ? ` Did you mean ${suggestion}?` : ''} Put arguments that begin with - after --.`, {
        details: { flag: value, ...(suggestion ? { suggestion } : {}) }
      }))
      continue
    }
    tokens.words.push(value)
  }
  if (tokens.flags.get('json') === true) tokens.jsonFlag = true
  tokens.json = tokens.jsonFlag === true
  return tokens
}

const suggestShortFlag = (value: string): string | undefined => {
  const letter = value.slice(1)
  if (letter === 'h') return '--help'
  if (letter === 'v' || letter === 'V') return '--version'
  return closest(letter.replace(/^-+/, ''), [...FLAG_TAKES_VALUE.keys()])?.replace(/^/, '--')
}

const distance = (left: string, right: string): number => {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0]!
    previous[0] = i
    for (let j = 1; j <= right.length; j += 1) {
      const above = previous[j]!
      previous[j] = Math.min(above + 1, previous[j - 1]! + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1))
      diagonal = above
    }
  }
  return previous[right.length]!
}

/** The closest candidate within a small edit distance, or a candidate the input is a prefix of. */
export const closest = (input: string, candidates: readonly string[]): string | undefined => {
  let best: { candidate: string; score: number } | undefined
  for (const candidate of candidates) {
    const score = candidate.startsWith(input) && input.length >= 2 ? 0.5 : distance(input, candidate)
    if (score <= Math.max(1, Math.floor(candidate.length / 3)) && (!best || score < best.score)) best = { candidate, score }
  }
  return best?.candidate
}

export interface ResolvedCommand {
  spec: CommandSpec
  /** All positional arguments, including those after `--`. */
  positionals: string[]
  flags: Map<string, string | true>
  json: boolean
  /** `--json` (true) or `--json=false` (false) as given; undefined when absent. */
  jsonFlag?: boolean
}

export const usageHint = (spec: CommandSpec): string => `Usage: extrabrain ${spec.usage}`

const commandName = (spec: CommandSpec): string => spec.words.join(' ')

export const unknownCommand = (words: readonly string[]): CliError => {
  // Find the longest group prefix (such as `documents` or `profiles actions`) that exists.
  let depth = 0
  while (depth < words.length && COMMANDS.some((spec) => spec.words.length > depth + 1 && words.slice(0, depth + 1).every((word, index) => spec.words[index] === word))) {
    depth += 1
  }
  const group = words.slice(0, depth)
  const options = [...new Set(COMMANDS
    .filter((spec) => spec.words.length > depth && group.every((word, index) => spec.words[index] === word) && spec.id !== 'version')
    .map((spec) => spec.words[depth]!))]
  const attempted = words[depth]
  const prefix = group.length ? `${group.join(' ')} ` : ''
  if (attempted === undefined) {
    return usageError('UNKNOWN_COMMAND', `Missing ${prefix}command. Use one of: ${options.join(', ')}.`, {
      hint: `Run \`extrabrain help ${group.join(' ')}\` to see the commands.`,
      details: { command: group.join(' '), options }
    })
  }
  const match = closest(attempted, options)
  const suggestion = match ? `${prefix}${match}` : undefined
  return usageError('UNKNOWN_COMMAND', `Unknown ${prefix}command '${attempted}'.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`, {
    hint: group.length ? `Run \`extrabrain help ${group.join(' ')}\` to see the commands.` : 'Run `extrabrain --help` to see the commands.',
    details: { command: [...group, attempted].join(' '), options, ...(suggestion ? { suggestion } : {}) }
  })
}

const validateFlag = (spec: CommandSpec, name: string, value: string | true): void => {
  const flag = spec.flags[name] ?? GLOBAL_FLAGS[name]
  if (!flag) {
    const suggestion = closest(name, [...Object.keys(spec.flags), 'json'])
    throw usageError('UNKNOWN_FLAG', `Unknown flag --${name} for ${commandName(spec)}.${suggestion ? ` Did you mean --${suggestion}?` : ''}`, {
      hint: usageHint(spec),
      details: { flag: `--${name}`, command: commandName(spec), ...(suggestion ? { suggestion: `--${suggestion}` } : {}) }
    })
  }
  if (flag.type === 'boolean') return
  if (typeof value !== 'string') throw usageError('MISSING_ARGUMENT', `--${name} requires a value`, { hint: usageHint(spec) })
  if (flag.type === 'string') {
    if (!flag.allowEmpty && !value.trim()) throw usageError('INVALID_VALUE', `--${name} requires a value`, { hint: usageHint(spec) })
    return
  }
  const number = Number(value)
  const inRange = /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(number) && number >= flag.min && (flag.max === undefined || number <= flag.max)
  if (!inRange) {
    const range = flag.max === undefined ? `of at least ${flag.min}` : `from ${flag.min} to ${flag.max}`
    throw usageError('INVALID_VALUE', `--${name} must be a whole number ${range}`, {
      hint: usageHint(spec),
      details: { flag: `--${name}`, value }
    })
  }
}

/** The command whose words start `words`, the longest match first; flags and arguments are not checked. */
export const findCommand = (words: readonly string[]): CommandSpec | undefined =>
  COMMANDS
    .filter((candidate) => candidate.id !== 'version' || words[0] === 'version')
    .filter((candidate) => candidate.words.every((word, index) => words[index] === word))
    .sort((left, right) => right.words.length - left.words.length)[0]

/** Finds the command and checks its flags, value types and argument count. */
export const resolveCommand = (tokens: Tokens): ResolvedCommand => {
  if (tokens.error) throw tokens.error
  const { words, flags } = tokens
  const help = COMMANDS.find((spec) => spec.id === 'help')!
  if (flags.has('help')) return { spec: help, positionals: words.filter((word) => word !== 'help'), flags, json: tokens.json, jsonFlag: tokens.jsonFlag }
  if (flags.has('version')) {
    const version = COMMANDS.find((spec) => spec.id === 'version')!
    if (words.length) throw usageError('UNEXPECTED_ARGUMENT', `Unexpected argument '${words[0]}' with --version`, { details: { argument: words[0] } })
    for (const [name, value] of flags) if (name !== 'version') validateFlag(version, name, value)
    return { spec: version, positionals: [], flags, json: tokens.json, jsonFlag: tokens.jsonFlag }
  }
  if (!words.length) {
    throw usageError('UNKNOWN_COMMAND', 'No command given.', { hint: 'Run `extrabrain --help` to see the commands.' })
  }
  const spec = findCommand(words)
  if (!spec) throw unknownCommand(words)
  const positionals = [...words.slice(spec.words.length), ...tokens.separated]
  for (const [name, value] of flags) validateFlag(spec, name, value)
  if (positionals.length > spec.positionals.max) {
    // A group command such as `documents bogus` is an unknown command, not an extra argument.
    if (spec.positionals.max === 0 && words.length > spec.words.length && COMMANDS.some((other) => other.words.length > spec.words.length && spec.words.every((word, index) => other.words[index] === word))) {
      throw unknownCommand(words)
    }
    const argument = positionals[spec.positionals.max]!
    throw usageError('UNEXPECTED_ARGUMENT', `Unexpected argument '${argument}' for ${commandName(spec)}`, {
      hint: usageHint(spec),
      details: { argument, command: commandName(spec) }
    })
  }
  if (positionals.length < spec.positionals.min) {
    const missing = spec.positionals.names[Math.min(positionals.length, spec.positionals.names.length - 1)]!
    throw usageError('MISSING_ARGUMENT', `Missing <${missing}> for ${commandName(spec)}`, {
      hint: usageHint(spec),
      details: { argument: missing, command: commandName(spec) }
    })
  }
  if (positionals.some((value) => !value.trim())) {
    throw usageError('INVALID_VALUE', `Arguments to ${commandName(spec)} must not be empty`, { hint: usageHint(spec) })
  }
  for (const [name, flag] of Object.entries(spec.flags)) {
    if ('required' in flag && flag.required && !flags.has(name)) {
      throw usageError('MISSING_ARGUMENT', `--${name} is required for ${commandName(spec)}`, {
        hint: usageHint(spec),
        details: { flag: `--${name}`, command: commandName(spec) }
      })
    }
  }
  return { spec, positionals, flags, json: tokens.json, jsonFlag: tokens.jsonFlag }
}

const PROFILE_NOTES = `Profile flags: --name <text> --description <text> --prompt <text> --icon <name>
  --enabled | --disabled, and --<setting>, --no-<setting> or --reset-<setting> for
  expand-window-on-analysis, analyze-on-region-capture, use-full-session-context,
  auto-analyze-topics and auto-analyze-questions. --input <json>, --input - (JSON from
  stdin) or --input-file <path> replaces the field flags. In Windows PowerShell 5.1, which
  strips quotes inside arguments, use --input - or --input-file.
Action flags: --input <json> | --input - | --input-file <path> | --name <text> --prompt <text>
  --icon <name> --enabled | --disabled.
Mutation flags: --revision <n> --request-id <id> (retry an exact request safely) --dry-run.
  update, delete and order replace or remove what exists, so they require --revision <n>
  (the "revision" from profiles get or profiles actions list) or --force-latest, which reads
  the current revision and applies the change to it; the result then has "forcedLatest": true.
  create, pin and auto read the current revision when --revision is not given.`

const SAFETY_NOTES = `Safety: --dry-run on every command that changes something checks the input, resolves the
  target and reports what would happen ("dryRun": true and "wouldDelete", "wouldUpdate",
  "wouldCreate", "wouldPin", "wouldSelect", "wouldOrder", "wouldImport", "wouldRename",
  "wouldReplace", "wouldPrepare" or "wouldDiscard") without changing anything. A stale
  --revision fails the dry run with exit 5, as the write would. Every write result has
  "displayName", the name of what it changed. Nothing ever prompts.`

const GROUP_DELETE_NOTES = `Group delete: documents groups delete removes the group AND every document in it, as the
  app's Delete group action does; there is no way to keep or move them. It cannot be undone.
  Run it with --dry-run --force-latest first: "wouldDelete" has the group's name, "revision",
  "memberCount" and "documents". Confirm with the user, then pass --revision <n> from the dry
  run, so a group that changed since is not deleted (exit 5, GROUP_REVISION_CONFLICT).
  --force-latest deletes whatever the group holds at that moment. Repeating the same command
  with the same --revision returns the first result with "replayed": true and the group's
  name in "displayName"; an older app cannot name a group that is already deleted, so a
  replay from it has "displayName": null and "nameUnknown": true. Exit 8 means the app is
  too old: update the ExtraBrain app.`

const UPDATE_NOTES = `Update: \`update\` replaces this executable with the latest release, checked against
  its SHA256SUMS, and reports {"from","to","updated","path"}. \`update --check\` changes
  nothing and reports {"current","latest","updateAvailable"}. Set EXTRABRAIN_VERSION=vX.Y.Z
  to choose a release.`

const SESSION_NOTES = `Sessions: list and search return sessions by last activity, newest first, as the app's
  sidebar does, so a session continued today comes before one started yesterday. Each item
  has "title" (the summary title, else the first typed message or action), "lastActivityAt"
  and "pinnedAt"; search adds "snippet" and "snippetSource" (summary, transcripts, messages,
  analyses or chat-turns). --since <seconds> keeps sessions whose last activity is at or
  after it and --until <seconds> keeps sessions started at or before it, so a range finds
  every session active in it. Times are Unix seconds. Apps older than these fields order by
  start time and lack them; text output then shows summaryTitle and startedAt.
  "status" and "endedAt" describe listening only: status is in_progress while a session
  listens and completed otherwise, and endedAt is when listening last stopped (for a
  typed-only session, its start). A completed session can still be open, or be continued
  later by typing or listening; lastActivityAt moves on, status and endedAt may not.
  current: "selectedSessionId" is the session open in the app; "activeSessionId" is the
  session receiving audio, null while nothing listens; "isListening" says which. An older
  app reports only activeSessionId; the CLI then adds "selectionReported": false. In text
  output, list, search and get mark the session current reports as open or listening.
  messages: chat typed in the composer, with each answer as an analysis (sessions analyses
  list shows its "prompt" and "actionName"). chat-turns holds chat from older releases and
  is empty for new sessions. messages needs a newer app (exit 8 otherwise); on an older
  app, sessions export leaves it out and its manifest lists it in
  "retrieval.omittedCollections".
  Long values arrive as {"contentId","totalChars","sha256"}; read them with sessions content.
  Paging: --limit <n> (1-200, default 50) --cursor <cursor>. --fields <a,b,...> keeps only
  those fields of each item in list, search and analyses list.`

const PREPARATION_NOTES = `Prepared sessions: sessions prepare sets up a named session ahead of time and records
  nothing. Prepare as many as you need, one for each call.
  Start time: --at takes an ISO 8601 time; without a time zone it is this computer's local
  time. Listen uses the preparation nearest to its start time, from 15 minutes before it to
  60 minutes after, and it stays until then, so a broken recording can start again with it.
  Outside that time, on an exact tie, or without --at, Listen makes a plain recording unless
  the user chooses Use on the start screen. A preparation without a start time is used once.
  Listen in an open conversation continues it; only a new one takes a preparation.
  Documents: the session searches ONLY the documents in --documents. With --no-documents it
  searches none. Profile: --profile is used instead of the pinned or automatic profile.
  preparations list: "nextPreparationId" is the one Listen uses now, or null; "problem" says
  why a preparation cannot be used. discard keeps the profile and the documents.
  To change a preparation, prepare it again and discard the old one.`

const DOCUMENT_IMPORT_NOTES = `Import: --group adds to the group with that name, creating it if needed; when the group
  already had documents, the result says so ("created": false). --new-group refuses an existing
  name (exit 5, GROUP_NAME_CONFLICT). A file already in the destination with the same content
  and name counts as "unchanged" and is not an error.
  Move: keeps document IDs, and moves all the listed documents or none. Content or a file name
  the destination already has fails with exit 5 (DUPLICATE or NAME_CONFLICT); --allow-same-name
  accepts a repeated name.`

const DOCUMENT_UPDATE_NOTES = `Rename and replace: both keep the document ID, so prepared sessions that use the document
  stay valid. replace swaps the file and its searchable text and keeps the name, description
  and group; if the new file cannot be read, the old version stays. Repeating a command with
  the same --revision returns the first result with "replayed": true.`

const DOCUMENT_NOTES = `Output bounds: documents list shows 25 (--limit up to 200), search 10 (--limit up to 20),
  and text 20000 characters (--max-chars up to 50000). When output is cut, --json data has
  "truncated": true and "nextCommand", the exact command for the next part; text output
  ends with "Next: <command>".
  --fields <a,b,...> keeps only those fields of each listed document or search result.`

const GENERAL_NOTES = `Without --json, lists print as tables (--fields picks the columns) and single results
as key: value lines. Add --json anywhere before -- for {"code","data","message"} output;
errors add "error": {"type","message","hint","retryable","details"}. JSON output escapes
non-ASCII characters as \\uXXXX, so it parses the same under any console code page.
Unknown flags and extra arguments are rejected. Put arguments that begin with - after --.
Environment: EXTRABRAIN_OUTPUT=json makes JSON the default (--json=false still gives text),
EXTRABRAIN_PORT (default 37373), EXTRABRAIN_TIMEOUT_MS (request timeout;
default 30000, uploads and exports 300000, discovery 10000).

Usage data: each run sends the app a summary with no arguments, paths or content, which
the app forwards only while its data sharing is on. EXTRABRAIN_TELEMETRY=0 or
DO_NOT_TRACK=1 turns it off; \`telemetry status\` shows the state. Skills set
EXTRABRAIN_CALLER=skill:<name>.

Exit codes: 0 success, 1 failure, 2 usage, 3 cannot connect to the app (APP_NOT_RUNNING:
open the app; CLI_ACCESS_DISABLED: turn on CLI access; others: see error.hint),
4 authentication, 5 conflict, 6 partial success,
7 protected storage unavailable, 8 unsupported API version or capability,
9 not found or unavailable.`

const isPreparation = (spec: CommandSpec): boolean => spec.words[1] === 'prepare' || spec.words[1] === 'preparations'

/** Global help, or only the commands under `topic` (such as `documents` or `documents delete`). */
export const helpText = (topic: readonly string[] = []): string => {
  const visible = COMMANDS.filter((spec) => !spec.hidden && spec.id !== 'help')
  let depth = Math.min(topic.length, 3)
  let selected: CommandSpec[] = []
  for (; depth > 0; depth -= 1) {
    selected = visible.filter((spec) => topic.slice(0, depth).every((word, index) => spec.words[index] === word))
    if (selected.length) break
  }
  if (depth === 0 && topic.length) return ''
  const shown = depth ? selected : [...visible, COMMANDS.find((spec) => spec.id === 'help')!]
  const notes = [
    shown.some((spec) => spec.words[0] === 'profiles') ? PROFILE_NOTES : undefined,
    shown.some((spec) => 'dry-run' in spec.flags) ? SAFETY_NOTES : undefined,
    shown.some((spec) => spec.id === 'documents.list') ? DOCUMENT_NOTES : undefined,
    shown.some((spec) => spec.id === 'documents.import' || spec.id === 'documents.move') ? DOCUMENT_IMPORT_NOTES : undefined,
    shown.some((spec) => spec.id === 'documents.rename' || spec.id === 'documents.replace') ? DOCUMENT_UPDATE_NOTES : undefined,
    shown.some((spec) => spec.id === 'documents.groups.delete') ? GROUP_DELETE_NOTES : undefined,
    shown.some((spec) => spec.words[0] === 'sessions' && !isPreparation(spec)) ? SESSION_NOTES : undefined,
    shown.some(isPreparation) ? PREPARATION_NOTES : undefined,
    shown.some((spec) => spec.id === 'update') ? UPDATE_NOTES : undefined,
    GENERAL_NOTES
  ].filter(Boolean)
  const lines = shown.map((spec) => `  ${spec.usage}`)
  return `Usage: extrabrain [--json] <command>\n\nCommands:\n${lines.join('\n')}\n\n${notes.join('\n\n')}`
}
