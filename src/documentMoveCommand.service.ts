import { createHash } from 'node:crypto'
import { CliApiError, type DocumentApiClient } from './apiClient.service'
import { usageError } from './cliError'
import type { DocumentCapability } from './protocol'
import { requestJson } from './request.service'
import { CliExitCode, type CliResult, type ParsedArguments } from './types'

/** `documents move`: moves documents into a group, or to Ungrouped, and keeps their IDs. */

type Destination =
  | { kind: 'name'; value: string }
  | { kind: 'id'; value: string }
  | { kind: 'ungrouped' }

interface MoveIntent {
  documentIds: string[]
  destination: Destination
  /** The revision to expect for a single document; when omitted, the current ones are used. */
  revision?: number
  allowSameName: boolean
  requestId?: string
  dryRun: boolean
}

interface DocumentRead {
  id: string
  displayName: string
  groupId: string | null
  revision: number
}

export interface PreparedDocumentMove {
  capabilities: DocumentCapability[]
  execute: (client: DocumentApiClient) => Promise<CliResult>
}

const MAX_DOCUMENTS = 100

const stringFlag = (parsed: ParsedArguments, name: string): string | undefined => {
  const value = parsed.flags.get(name)
  return typeof value === 'string' ? value : undefined
}

const invalidResponse = (message: string): never => {
  throw new CliApiError('INVALID_RESPONSE', message)
}

const readDestination = (parsed: ParsedArguments): Destination => {
  const name = stringFlag(parsed, 'group')
  const id = stringFlag(parsed, 'group-id')
  const ungrouped = parsed.flags.has('ungrouped')
  const given = [name !== undefined, id !== undefined, ungrouped].filter(Boolean).length
  if (given > 1) throw usageError('INVALID_VALUE', '--group, --group-id and --ungrouped are mutually exclusive')
  if (given === 0) {
    throw usageError('MISSING_ARGUMENT', 'documents move needs a destination', {
      hint: 'Pass --group <name> or --group-id <id> for a group (see `extrabrain --json documents groups`), or --ungrouped.',
      details: { command: 'documents move', alternatives: ['--group <name>', '--group-id <id>', '--ungrouped'] }
    })
  }
  if (name !== undefined) return { kind: 'name', value: name }
  return id !== undefined ? { kind: 'id', value: id } : { kind: 'ungrouped' }
}

const readIntent = (parsed: ParsedArguments): MoveIntent => {
  const documentIds = parsed.command.slice(2)
  if (new Set(documentIds).size !== documentIds.length) {
    throw usageError('INVALID_VALUE', 'documents move lists a document more than once')
  }
  if (documentIds.length > MAX_DOCUMENTS) {
    throw usageError('INVALID_VALUE', `documents move takes at most ${MAX_DOCUMENTS} documents at a time`)
  }
  const revision = stringFlag(parsed, 'revision')
  const forceLatest = parsed.flags.has('force-latest')
  if (revision !== undefined && forceLatest) {
    throw usageError('INVALID_VALUE', '--revision and --force-latest are mutually exclusive for documents move', { details: { flag: '--force-latest' } })
  }
  if (revision === undefined && !forceLatest) {
    throw usageError('MISSING_ARGUMENT', '--revision is required for documents move', {
      hint: 'Pass --revision <n> with the document\'s "revision" from `extrabrain --json documents list`, or pass --force-latest to move whatever the current versions are.',
      details: { flag: '--revision', command: 'documents move', alternatives: ['--revision <n>', '--force-latest'] }
    })
  }
  if (revision !== undefined && documentIds.length > 1) {
    throw usageError('INVALID_VALUE', '--revision applies to one document; pass --force-latest to move several', { details: { flag: '--revision' } })
  }
  const requestId = stringFlag(parsed, 'request-id')
  if (requestId !== undefined && requestId.length > 256) {
    throw usageError('INVALID_VALUE', '--request-id must contain 1 to 256 characters', { details: { flag: '--request-id' } })
  }
  return {
    documentIds,
    destination: readDestination(parsed),
    allowSameName: parsed.flags.has('allow-same-name'),
    dryRun: parsed.flags.has('dry-run'),
    ...(revision !== undefined ? { revision: Number(revision) } : {}),
    ...(requestId !== undefined ? { requestId } : {})
  }
}

const readDocuments = async (client: DocumentApiClient, ids: readonly string[]): Promise<DocumentRead[]> => {
  const listed = (await requestJson(client, '/api/v1/documents')).documents
  if (!Array.isArray(listed)) invalidResponse('Invalid documents')
  const documents = listed as Record<string, unknown>[]
  return ids.map((id) => {
    const document = documents.find((item) => item?.id === id)
    if (!document) throw new CliApiError('NOT_FOUND', `Document ${id} was not found`, 404, { documentId: id })
    if (!Number.isSafeInteger(document.revision)) invalidResponse('ExtraBrain did not return the document with its revision')
    return {
      id,
      displayName: String(document.displayName ?? document.fileName ?? id),
      groupId: typeof document.groupId === 'string' ? document.groupId : null,
      revision: Number(document.revision)
    }
  })
}

/** Group names compare as the app compares them: trimmed, NFC and lowercase. */
export const sameGroupName = (left: string, right: string): boolean =>
  left.trim().normalize('NFC').toLowerCase() === right.trim().normalize('NFC').toLowerCase()

const resolveGroup = async (client: DocumentApiClient, destination: Destination): Promise<{ id: string; name: string } | null> => {
  if (destination.kind === 'ungrouped') return null
  if (destination.kind === 'id') {
    const group = (await requestJson(client, `/api/v1/document-groups/${encodeURIComponent(destination.value)}`)).group as Record<string, unknown> | undefined
    if (typeof group?.id !== 'string' || typeof group.name !== 'string') invalidResponse('Group response did not identify the requested destination')
    return { id: String(group!.id), name: String(group!.name) }
  }
  const groups = (await requestJson(client, '/api/v1/document-groups')).groups
  if (!Array.isArray(groups)) invalidResponse('Invalid document groups')
  const found = (groups as Record<string, unknown>[])
    .find((group) => typeof group?.name === 'string' && sameGroupName(group.name, destination.value))
  if (!found) {
    throw new CliApiError('GROUP_NOT_FOUND', `No document group is named '${destination.value}'`, 404, { name: destination.value })
  }
  return { id: String(found.id), name: String(found.name) }
}

const plural = (count: number): string => `${count} document${count === 1 ? '' : 's'}`

const describe = (group: { id: string; name: string } | null): string =>
  group ? `group '${group.name}' (${group.id})` : 'Ungrouped'

const execute = (intent: MoveIntent) => async (client: DocumentApiClient): Promise<CliResult> => {
  const group = await resolveGroup(client, intent.destination)
  const documents = await readDocuments(client, intent.documentIds)
  const groupId = group?.id ?? null
  const staying = documents.filter((document) => document.groupId === groupId)
  if (intent.dryRun) {
    const current = documents[0]!
    if (intent.revision !== undefined && intent.revision !== current.revision) {
      throw new CliApiError(
        'REVISION_CONFLICT',
        `Document revision changed: --revision ${intent.revision} is not the current revision ${current.revision}`,
        409, { documentId: current.id, currentRevision: current.revision, expectedRevision: intent.revision }, true
      )
    }
    const moving = documents.length - staying.length
    return {
      code: CliExitCode.SUCCESS,
      data: {
        dryRun: true,
        displayName: documents.length === 1 ? current.displayName : plural(documents.length),
        wouldMove: { group, documents, unchangedDocumentIds: staying.map(({ id }) => id) }
      },
      message: `Dry run: would move ${plural(moving)} to ${describe(group)}${staying.length ? `; ${staying.length} already there` : ''}. Nothing was changed.`
    }
  }
  const targets = documents.map(({ id, revision }) => ({ id, expectedRevision: intent.revision ?? revision }))
  const requestId = intent.requestId ??
    createHash('sha256').update(JSON.stringify(['documents.move', groupId, intent.allowSameName, targets])).digest('hex')
  const data = await requestJson(client, '/api/v1/documents/move', 'POST', {
    idempotencyKey: requestId,
    groupId,
    documents: targets,
    ...(intent.allowSameName ? { allowSameName: true } : {})
  })
  if (data.status !== 'moved' || !Array.isArray(data.documents)) invalidResponse('ExtraBrain did not confirm the move')
  const moved = (data.documents as unknown[]).length
  const unchanged = Array.isArray(data.unchangedDocumentIds) ? data.unchangedDocumentIds.length : 0
  const forced = intent.revision === undefined
  return {
    code: CliExitCode.SUCCESS,
    data: { ...data, group, requestId, ...(forced ? { forcedLatest: true } : {}) },
    message: `Moved ${plural(moved)} to ${describe(group)}${unchanged ? `; ${unchanged} already there` : ''}${data.replayed === true ? ' (replayed)' : ''}. Document IDs are unchanged.`
  }
}

export const prepareMove = (parsed: ParsedArguments): PreparedDocumentMove => {
  const intent = readIntent(parsed)
  return {
    capabilities: intent.destination.kind === 'ungrouped'
      ? ['documentMove', 'documentMetadata']
      : ['documentMove', 'documentMetadata', 'documentGroups'],
    execute: execute(intent)
  }
}
