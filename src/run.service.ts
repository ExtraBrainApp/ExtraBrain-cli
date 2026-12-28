import { LocalPrincipalScope } from './scopes'
import { CliApiError, type DocumentApiClient } from './apiClient.service'
import { detectAppProcess, diagnoseRefusedConnection } from './appProcess.service'
import { usageError } from './cliError'
import { findCommand, helpText, resolveCommand, tokenize, unknownCommand, type CommandSpec, type ResolvedCommand, type Tokens } from './commandTable'
import { prepareDocumentsCommand } from './documentCommands.service'
import { toErrorResult } from './errorContract'
import { isPreparationCommand, preparePreparationCommand } from './preparationCommands.service'
import { prepareProfileCommand, readStdin } from './profileCommands.service'
import { requireCapabilities, requireProfileCapabilities, requireSessionCapabilities } from './protocol'
import { SESSION_COLLECTIONS } from './sessionData.service'
import { executeSessionCommand, parseSessionCommand, prepareSessionCommand } from './sessionCommands.service'
import { telemetryStatus } from './telemetry.service'
import { renderText } from './textOutput'
import { updateService } from './update'
import { CLI_VERSION } from './version'
import type { CliRunRecord } from './telemetry.service'
import {
  CliExitCode,
  type CliDependencies,
  type CliOutput,
  type CliResult,
  type ParsedArguments
} from './types'

const DOCUMENT_SCOPES = [
  LocalPrincipalScope.DOCUMENTS_METADATA_READ,
  LocalPrincipalScope.DOCUMENTS_TEXT_READ,
  LocalPrincipalScope.DOCUMENTS_IMPORT,
  LocalPrincipalScope.DOCUMENTS_DELETE,
  LocalPrincipalScope.DOCUMENTS_ORIGINAL_EXPORT
] as const
const DEFAULT_DOCUMENT_SCOPES = [
  LocalPrincipalScope.DOCUMENTS_METADATA_READ,
  LocalPrincipalScope.DOCUMENTS_IMPORT
] as const

const getPairingScopes = (scopeFlag: string | true | undefined): readonly string[] => {
  if (scopeFlag === undefined) return DEFAULT_DOCUMENT_SCOPES
  if (scopeFlag === true) throw usageError('MISSING_ARGUMENT', '--scope requires a value')
  const requested = [
    ...new Set(
      scopeFlag
        .split(',')
        .map((scope) => scope.trim())
        .filter(Boolean)
    )
  ]
  if (
    requested.length === 0 ||
    requested.some((scope) => !DOCUMENT_SCOPES.includes(scope as (typeof DOCUMENT_SCOPES)[number]))
  ) {
    throw usageError('INVALID_VALUE', `--scope must be one of: ${DOCUMENT_SCOPES.join(', ')}`)
  }
  return requested
}

// Current apps retired the pairing routes and accept the CLI without a credential.
const PAIRING_NOT_NEEDED: CliResult = {
  code: CliExitCode.SUCCESS,
  data: { paired: false, pairingRequired: false },
  message: 'This version of ExtraBrain needs no pairing. You can use the CLI now.'
}

const pair = async (
  dependencies: CliDependencies,
  connection: Connection,
  scopeFlag: string | true | undefined
): Promise<CliResult> => {
  const scopes = getPairingScopes(scopeFlag)
  if (dependencies.credentialStore.read().status === 'failed') {
    throw new CliApiError(
      'PROTECTED_STORAGE_UNAVAILABLE',
      'Protected credential storage is unavailable'
    )
  }
  const publicClient = connection.client()
  requireCapabilities(await connection.discovery(), [
    ...new Set(
      scopes.map((scope) => {
        if (scope === LocalPrincipalScope.DOCUMENTS_IMPORT) return 'documentImport'
        if (scope === LocalPrincipalScope.DOCUMENTS_TEXT_READ) return 'extractedText'
        if (scope === LocalPrincipalScope.DOCUMENTS_DELETE) return 'revisionSafeDelete'
        if (scope === LocalPrincipalScope.DOCUMENTS_ORIGINAL_EXPORT) return 'originalExport'
        return 'documentMetadata'
      })
    )
  ])
  let payload: Awaited<ReturnType<DocumentApiClient['pair']>>
  try {
    payload = await publicClient.pair({
      clientName: 'ExtraBrain CLI',
      clientVersion: CLI_VERSION,
      scopes
    })
  } catch (error) {
    if (error instanceof CliApiError && error.status === 404) return PAIRING_NOT_NEEDED
    throw error
  }
  const token = payload.token
  if (typeof token !== 'string' || !token) {
    throw new CliApiError('INVALID_RESPONSE', 'Pairing did not return a credential')
  }
  try {
    dependencies.credentialStore.write(token)
  } catch {
    throw new CliApiError('PROTECTED_STORAGE_UNAVAILABLE', 'Protected credential storage is unavailable')
  }
  const verified = dependencies.credentialStore.read()
  if (verified.status === 'failed') {
    throw new CliApiError('PROTECTED_STORAGE_UNAVAILABLE', 'Protected credential storage could not be verified')
  }
  if (verified.status !== 'found' || verified.value !== token) {
    dependencies.credentialStore.clear()
    throw new CliApiError(
      'PROTECTED_STORAGE_UNAVAILABLE',
      'Protected credential storage could not be verified'
    )
  }
  return {
    code: CliExitCode.SUCCESS,
    data: { paired: true, principalId: payload.principalId, scopes: payload.scopes },
    message: 'ExtraBrain CLI paired successfully.'
  }
}

/** One app client and one discovery request per process, created only when a command needs them. */
interface Connection {
  client: () => DocumentApiClient
  discovery: () => Promise<Record<string, unknown>>
  /** The discovery request, if the command made one. */
  madeDiscovery: () => Promise<Record<string, unknown>> | undefined
}

const connect = (dependencies: CliDependencies): Connection => {
  let client: DocumentApiClient | undefined
  let discovery: Promise<Record<string, unknown>> | undefined
  const getClient = (): DocumentApiClient => (client ??= dependencies.apiFactory(null))
  return {
    client: getClient,
    discovery: () => (discovery ??= getClient().discovery()),
    madeDiscovery: () => discovery
  }
}

/** Commands whose message already says everything their data holds. */
const MESSAGE_ONLY = new Set(['help', 'version', 'pair', 'update'])
/** Read commands print only their data; other commands add their message after it. */
const READ_COMMANDS = new Set([
  'capabilities', 'documents.status', 'documents.groups', 'documents.list', 'documents.search',
  'sessions.list', 'sessions.search', 'sessions.get', 'sessions.analyses.list', 'sessions.analyses.get',
  ...SESSION_COLLECTIONS.map((collection) => `sessions.${collection}`), 'sessions.messages',
  'profiles.list', 'profiles.get', 'profiles.selection', 'profiles.actions.list', 'profiles.actions.get',
  'telemetry.status'
])

const successText = (result: CliResult, resolved: ResolvedCommand | undefined): string => {
  if (result.content !== undefined) return result.content
  if (!resolved || MESSAGE_ONLY.has(resolved.spec.id)) return result.message
  return renderText(result, { fields: resolved.flags.has('fields'), message: !READ_COMMANDS.has(resolved.spec.id) })
}

/**
 * JSON with every non-ASCII character escaped as \uXXXX. It parses to the same value, and a
 * reader that decodes stdout with the wrong code page, such as Windows PowerShell 5.1, still
 * gets it intact.
 */
const asciiJson = (value: unknown): string =>
  JSON.stringify(value).replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

const render = (
  result: CliResult,
  json: boolean,
  output: CliOutput,
  options: { resolved?: ResolvedCommand; helpTopic?: readonly string[] } = {}
): void => {
  if (json) {
    output.write(asciiJson(
      result.error
        ? { code: result.code, data: result.data ?? null, error: result.error, message: result.message }
        : { code: result.code, data: result.data ?? null, message: result.message }
    ))
  } else if (result.code === CliExitCode.SUCCESS || result.code === CliExitCode.PARTIAL_SUCCESS) {
    output.write(successText(result, options.resolved))
    if (result.notice) output.error(result.notice)
  } else if (options.helpTopic) {
    output.error(`${result.error?.message ?? result.message}\n\n${helpText(options.helpTopic) || helpText()}`)
  } else output.error(result.message)
}

/**
 * Applies EXTRABRAIN_OUTPUT (json or text) when the arguments give neither `--json` nor
 * `--json=false`, so a harness can choose JSON for every call.
 */
const applyOutputDefault = (tokens: Tokens, env: Readonly<Record<string, string | undefined>>): void => {
  if (tokens.jsonFlag !== undefined) return
  const value = env.EXTRABRAIN_OUTPUT?.trim().toLowerCase()
  if (!value || value === 'text') return
  if (value === 'json') tokens.json = true
  else tokens.error ??= usageError('INVALID_ENVIRONMENT', 'EXTRABRAIN_OUTPUT must be json or text', {
    hint: 'Unset EXTRABRAIN_OUTPUT to use text output, or pass --json.'
  })
}

const toParsed = (resolved: ResolvedCommand): ParsedArguments => ({
  words: resolved.spec.words,
  command: [...resolved.spec.words, ...resolved.positionals],
  flags: resolved.flags,
  json: resolved.json,
  jsonFlag: resolved.jsonFlag
})

const executeCommand = async (
  resolved: ResolvedCommand,
  dependencies: CliDependencies,
  connection: Connection
): Promise<CliResult> => {
  const { spec } = resolved
  const parsed = toParsed(resolved)
  if (spec.id === 'version') return { code: CliExitCode.SUCCESS, data: { version: CLI_VERSION }, message: CLI_VERSION }
  if (spec.id === 'help') {
    const text = helpText(resolved.positionals)
    if (!text) throw unknownCommand(resolved.positionals)
    return { code: CliExitCode.SUCCESS, data: { version: CLI_VERSION }, message: text || helpText() }
  }
  if (spec.id === 'pair') return pair(dependencies, connection, parsed.flags.get('scope'))
  if (spec.id === 'capabilities') {
    const data = await connection.discovery()
    requireCapabilities(data, [])
    return { code: CliExitCode.SUCCESS, data, message: 'Capabilities retrieved.' }
  }
  if (spec.id === 'telemetry.status') {
    const status = await telemetryStatus(dependencies.env ?? process.env, connection.discovery, dependencies.telemetryStatusOptions)
    return {
      code: CliExitCode.SUCCESS,
      data: status,
      message: status.enabled ? 'Usage data sharing with ExtraBrain is on.' : `Usage data sharing with ExtraBrain is off (${status.disabledBy}).`
    }
  }
  if (spec.id === 'update') {
    const updater = dependencies.update ?? updateService
    if (parsed.flags.has('check')) {
      const check = await updater.check()
      return {
        code: CliExitCode.SUCCESS,
        data: check,
        message: check.updateAvailable
          ? `extrabrain ${check.latest} is available (current ${check.current}). Run \`extrabrain update\` to install it.`
          : `extrabrain ${check.current} is up to date (latest ${check.latest}).`
      }
    }
    const result = await updater.install()
    return {
      code: CliExitCode.SUCCESS,
      data: result,
      message: result.updated
        ? `Updated extrabrain from ${result.from} to ${result.to} at ${result.path}.`
        : `extrabrain ${result.from} is already up to date.`
    }
  }
  if (spec.words[0] === 'documents') {
    const prepared = await prepareDocumentsCommand(parsed, dependencies)
    requireCapabilities(await connection.discovery(), prepared.capabilities)
    return prepared.execute(connection.client())
  }
  if (isPreparationCommand(spec.id)) {
    const prepared = preparePreparationCommand(parsed)
    requireSessionCapabilities(await connection.discovery(), prepared.capabilities)
    return prepared.execute(connection.client())
  }
  if (spec.words[0] === 'sessions') {
    const request = parseSessionCommand(parsed)
    await prepareSessionCommand(request)
    return executeSessionCommand(request, connection.client(), await connection.discovery())
  }
  if (spec.words[0] === 'profiles') {
    const prepared = await prepareProfileCommand(parsed, {
      stdin: dependencies.stdin ?? readStdin,
      platform: dependencies.platform ?? process.platform
    })
    requireProfileCapabilities(await connection.discovery(), prepared.capabilities)
    return prepared.execute(connection.client())
  }
  throw usageError('UNKNOWN_COMMAND', `Unknown command '${spec.words.join(' ')}'.`)
}

/**
 * Runs one command. Output format is decided from the parsed flags before anything can fail,
 * then the command is fully checked locally before the first request to the app.
 */
export const runCli = async (
  args: readonly string[],
  dependencies: CliDependencies
): Promise<number> => {
  const tokens = tokenize(args)
  applyOutputDefault(tokens, dependencies.env ?? process.env)
  let outputBytes = 0
  const output: CliOutput = {
    error: dependencies.output.error,
    write: (message) => {
      outputBytes += Buffer.byteLength(message) + 1
      dependencies.output.write(message)
    }
  }
  const connection = connect(dependencies)
  let resolved: ResolvedCommand | undefined
  let result: CliResult
  try {
    resolved = resolveCommand(tokens)
    result = await executeCommand(resolved, dependencies, connection)
    render(result, tokens.json, output, { resolved })
  } catch (caught) {
    const error = await diagnoseRefusedConnection(caught, dependencies.appProcess ?? (() => detectAppProcess()))
    result = toErrorResult(error, resolved?.spec)
    const showHelp = result.error?.type === 'UNKNOWN_COMMAND' && !resolved
    render(result, tokens.json, output, { helpTopic: showHelp ? tokens.words : undefined })
  }
  dependencies.onRunComplete?.({
    ...describeRun(tokens, resolved),
    exitCode: result.code,
    errorType: result.error?.type,
    json: tokens.json,
    outputBytes,
    discovery: connection.madeDiscovery()
  })
  return result.code
}

/** The command and argument shape for usage data: names and counts, never values. */
const describeRun = (tokens: Tokens, resolved: ResolvedCommand | undefined): Pick<CliRunRecord, 'command' | 'flags' | 'positionalCount'> => {
  const flags = [...tokens.flags.keys()]
  if (resolved) return { command: resolved.spec.id, flags, positionalCount: resolved.positionals.length }
  // The arguments did not pass the command table; name the command they start with, if any.
  const spec = tokens.flags.has('help') ? findCommand(['help']) : tokens.flags.has('version') ? findCommand(['version']) : findCommand(tokens.words)
  const words = spec && tokens.words[0] === spec.words[0] ? spec.words.length : 0
  return { command: spec?.id ?? 'unknown', flags, positionalCount: Math.max(0, tokens.words.length - words) + tokens.separated.length }
}

