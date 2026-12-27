import { createHash, randomUUID } from 'node:crypto'
import { CliApiError, type DocumentApiClient } from './apiClient.service'
import { usageError } from './cliError'
import { requestJson } from './request.service'
import { CliExitCode, type CliResult, type ParsedArguments, type SessionCapability } from './types'

/** `sessions prepare` and `sessions preparations`: sessions set up ahead of time. */

type JsonObject = Record<string, unknown>

const PATH = '/api/v1/session-preparations'
const MAX_DOCUMENTS = 100
const MAX_NAME_LENGTH = 120
/** The app uses a timed preparation until an hour after its start. */
const CLOSES_AFTER_START_SECONDS = 60 * 60

export interface PreparedPreparationCommand {
  capabilities: SessionCapability[]
  execute: (client: DocumentApiClient) => Promise<CliResult>
}

interface Preparation extends JsonObject {
  id: string
  name: string
  revision: number
}

const stringFlag = (parsed: ParsedArguments, name: string): string | undefined => {
  const value = parsed.flags.get(name)
  return typeof value === 'string' ? value : undefined
}

const invalid = (flag: string, message: string, hint?: string): never => {
  throw usageError('INVALID_VALUE', message, { ...(hint ? { hint } : {}), details: { flag } })
}

const preparationsOf = (data: JsonObject): Preparation[] => {
  const items = data.preparations
  const valid = Array.isArray(items) && items.every((item) =>
    item && typeof item === 'object' && typeof item.id === 'string' && typeof item.name === 'string' && Number.isSafeInteger(item.revision))
  if (!valid) throw new CliApiError('INVALID_RESPONSE', 'ExtraBrain did not return the prepared sessions')
  return items as Preparation[]
}

/** Local time as an agent or a person would check it, such as 2026-12-29T11:00:00+01:00. */
const isoLocal = (seconds: number): string => {
  const date = new Date(seconds * 1000)
  const offset = -date.getTimezoneOffset()
  const two = (value: number): string => String(Math.floor(Math.abs(value))).padStart(2, '0')
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19)
  return `${local}${offset < 0 ? '-' : '+'}${two(offset / 60)}:${two(offset % 60)}`
}

const AT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/

/** An ISO 8601 date and time. Without a time zone it is this computer's local time. */
const startTime = (value: string | undefined, now: number): number | null => {
  if (value === undefined) return null
  const match = AT_PATTERN.exec(value)
  const milliseconds = match ? Date.parse(value) : Number.NaN
  // Date.parse moves a day that does not exist, such as 30 February, to the next month.
  const dayExists = match && new Date(Date.UTC(+match[1]!, +match[2]! - 1, +match[3]!)).getUTCDate() === +match[3]!
  if (!dayExists || Number.isNaN(milliseconds)) {
    invalid('--at', `--at must be an ISO 8601 date and time, not '${value}'`, 'For example --at 2026-12-29T11:00 (local time) or --at 2026-12-29T11:00:00+01:00.')
  }
  const seconds = Math.floor(milliseconds / 1000)
  if (seconds + CLOSES_AFTER_START_SECONDS < now) {
    invalid('--at', `--at ${value} is more than an hour in the past`, 'Check the date, the year and the time zone.')
  }
  return seconds
}

const profileRef = (value: string): { kind: 'system' | 'custom'; id: string } => {
  const match = /^(system|custom):([a-zA-Z0-9_-]{1,128})$/.exec(value)
  if (!match) {
    invalid('--profile', '--profile must be system:<profile-id> or custom:<profile-id>', 'Run `extrabrain --json profiles list` to get the kind and ID of each profile.')
  }
  return { kind: match![1] as 'system' | 'custom', id: match![2]! }
}

/** Explicit either way: a session that lists no documents searches none, which is easy to do by accident. */
const documentIds = (parsed: ParsedArguments): string[] => {
  const value = stringFlag(parsed, 'documents')
  const none = parsed.flags.has('no-documents')
  if (value !== undefined && none) invalid('--no-documents', '--documents and --no-documents are mutually exclusive')
  if (value === undefined && !none) {
    throw usageError('MISSING_ARGUMENT', '--documents is required for sessions prepare', {
      hint: 'The session searches only these documents. Pass their IDs from `extrabrain --json documents list` as --documents <id,id,...>, or --no-documents for a session that searches none.',
      details: { flag: '--documents', command: 'sessions prepare', alternatives: ['--documents <id,id,...>', '--no-documents'] }
    })
  }
  const ids = (value ?? '').split(',').map((id) => id.trim()).filter(Boolean)
  if (value !== undefined && (!ids.length || ids.some((id) => !/^[a-zA-Z0-9_-]{1,128}$/.test(id)))) {
    invalid('--documents', '--documents must be document IDs separated by commas', 'Run `extrabrain --json documents list` to get document IDs; names are not accepted.')
  }
  if (new Set(ids).size !== ids.length) invalid('--documents', '--documents lists a document more than once')
  if (ids.length > MAX_DOCUMENTS) invalid('--documents', `--documents accepts at most ${MAX_DOCUMENTS} documents`)
  return ids
}

const requestIdFlag = (parsed: ParsedArguments, fallback: () => string): string => {
  const requestId = stringFlag(parsed, 'request-id') ?? fallback()
  if (requestId.length > 200) invalid('--request-id', '--request-id must contain 1 to 200 characters')
  return requestId
}

const describeTiming = (startsAt: number | null): string =>
  startsAt === null
    ? 'It has no start time, so the user must choose Use on the start screen, and it is used once.'
    : 'Listen uses it from 15 minutes before that time to 60 minutes after.'

const summarize = (ids: readonly string[]): string =>
  ids.length ? `It searches only ${ids.length === 1 ? 'the 1 chosen document' : `the ${ids.length} chosen documents`}.` : 'It searches no documents.'

const prepareCommand = (parsed: ParsedArguments, now: number): PreparedPreparationCommand => {
  const name = stringFlag(parsed, 'name')!.trim()
  if (name.length > MAX_NAME_LENGTH) invalid('--name', `--name must contain at most ${MAX_NAME_LENGTH} characters`)
  const preparation = {
    name,
    startsAt: startTime(stringFlag(parsed, 'at'), now),
    profile: profileRef(stringFlag(parsed, 'profile')!),
    documentIds: documentIds(parsed)
  }
  const requestId = requestIdFlag(parsed, randomUUID)
  const when = preparation.startsAt === null ? '' : ` for ${isoLocal(preparation.startsAt)}`
  const rules = `${describeTiming(preparation.startsAt)} ${summarize(preparation.documentIds)}`
  if (parsed.flags.has('dry-run')) {
    return {
      capabilities: ['sessionPreparations'],
      execute: async () => ({
        code: CliExitCode.SUCCESS,
        data: { dryRun: true, displayName: name, wouldPrepare: preparation },
        message: `Dry run: would prepare session '${name}'${when}. ${rules} Nothing was changed; the app checks the profile and documents when it saves.`
      })
    }
  }
  return {
    capabilities: ['sessionPreparations'],
    execute: async (client) => {
      const data = await requestJson(client, PATH, 'POST', { requestId, preparation })
      const [saved] = preparationsOf({ preparations: [data.preparation] })
      return {
        code: CliExitCode.SUCCESS,
        data: { ...data, displayName: saved!.name, requestId },
        message: `Prepared session '${saved!.name}' (${saved!.id})${when}${data.replayed === true ? ' (replayed)' : ''}. ${rules}`
      }
    }
  }
}

const listCommand = (parsed: ParsedArguments): PreparedPreparationCommand => ({
  capabilities: ['sessionPreparations'],
  execute: async (client) => {
    const data = await requestJson(client, PATH)
    const preparations = preparationsOf(data)
    const next = preparations.find(({ id }) => id === data.nextPreparationId)
    const upNext = next ? `Listen will use '${next.name}'.` : 'None is up next, so Listen makes a plain recording.'
    return {
      code: CliExitCode.SUCCESS,
      data,
      message: preparations.length
        ? `${preparations.length} prepared session${preparations.length === 1 ? '' : 's'}. ${upNext}`
        : 'No sessions are prepared.',
      ...(parsed.json || !preparations.length
        ? {}
        : {
            columns: ['id', 'name', 'startsAt', 'next', 'profile', 'documents', 'revision', 'problem'],
            textData: {
              items: preparations.map((item) => ({
                id: item.id,
                name: item.name,
                startsAt: typeof item.startsAt === 'number' ? isoLocal(item.startsAt) : null,
                next: item.id === data.nextPreparationId ? 'up next' : null,
                profile: `${(item.profile as JsonObject).kind}:${(item.profile as JsonObject).id}`,
                documents: Array.isArray(item.documentIds) ? item.documentIds.length : null,
                revision: item.revision,
                problem: item.problem
              }))
            }
          })
    }
  }
})

const discardCommand = (parsed: ParsedArguments): PreparedPreparationCommand => {
  const id = parsed.command[3]!
  const given = stringFlag(parsed, 'revision')
  const forceLatest = parsed.flags.has('force-latest')
  if (given !== undefined && forceLatest) invalid('--force-latest', '--revision and --force-latest are mutually exclusive for sessions preparations discard')
  if (given === undefined && !forceLatest) {
    throw usageError('MISSING_ARGUMENT', '--revision is required for sessions preparations discard', {
      hint: 'Pass --revision <n> from `extrabrain --json sessions preparations list`, or --force-latest to discard whatever it holds now.',
      details: { flag: '--revision', command: 'sessions preparations discard', alternatives: ['--revision <n>', '--force-latest'] }
    })
  }
  const dryRun = parsed.flags.has('dry-run')
  requestIdFlag(parsed, String)
  return {
    capabilities: ['sessionPreparations'],
    execute: async (client) => {
      const current = preparationsOf(await requestJson(client, PATH)).find((item) => item.id === id)
      const expectedRevision = given === undefined ? current?.revision : Number(given)
      // The app answers a repeat of a discard that went through, so only an unknown target stops here.
      if (!current && (dryRun || expectedRevision === undefined)) {
        throw new CliApiError('NOT_FOUND', `No prepared session has the ID ${id}`, 404)
      }
      if (dryRun) {
        if (expectedRevision !== current!.revision) {
          throw new CliApiError('REVISION_CONFLICT', `The prepared session changed: --revision ${expectedRevision} is not the current revision ${current!.revision}`, 409, { currentRevision: current!.revision, expectedRevision }, true)
        }
        return {
          code: CliExitCode.SUCCESS,
          data: { dryRun: true, displayName: current!.name, wouldDiscard: current },
          message: `Dry run: would discard prepared session '${current!.name}' (${id}). Nothing was changed.`
        }
      }
      // Derived from the target, so repeating the same command returns its first result.
      const requestId = requestIdFlag(parsed, () => createHash('sha256').update(`sessions.preparations.discard:${id}:${expectedRevision}`).digest('hex'))
      const data = await requestJson(client, `${PATH}/${encodeURIComponent(id)}`, 'DELETE', undefined, {
        'x-extrabrain-expected-revision': String(expectedRevision),
        'x-extrabrain-request-id': requestId
      })
      const displayName = current?.name ?? String((data.preparation as JsonObject | undefined)?.name ?? id)
      return {
        code: CliExitCode.SUCCESS,
        data: { ...data, displayName, expectedRevision, requestId, ...(forceLatest ? { forcedLatest: true } : {}) },
        message: `Discarded prepared session '${displayName}' (${id})${data.replayed === true ? ' (replayed)' : ''}. Its profile and documents stay.`
      }
    }
  }
}

export const isPreparationCommand = (id: string): boolean => id === 'sessions.prepare' || id.startsWith('sessions.preparations.')

/** Checks a preparation command completely before any request; only `execute` talks to the app. */
export const preparePreparationCommand = (parsed: ParsedArguments, now = Math.floor(Date.now() / 1000)): PreparedPreparationCommand => {
  if (parsed.words[1] === 'prepare') return prepareCommand(parsed, now)
  return parsed.words[2] === 'discard' ? discardCommand(parsed) : listCommand(parsed)
}
