import { createHash } from 'node:crypto'
import { CliApiError, type DocumentApiClient } from './apiClient.service'
import { usageError } from './cliError'
import { assertDestinationAvailable } from './destination'
import { expandInputPaths, type ExpandedFile } from './fileExpansion.service'
import { executeImport, startImport } from './importCommand.service'
import {
  continuationCommand, DOCUMENT_FIELDS, LIST_DEFAULT_LIMIT, parseFields, project, SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT,
  SEARCH_RESULT_FIELDS, TEXT_DEFAULT_MAX_CHARS
} from './outputBounds'
import { requestJson } from './request.service'
import type { DocumentCapability } from './protocol'
import type { ResumeManifest } from './resumeStore.service'
import { CliExitCode, type CliDependencies, type CliResult, type ParsedArguments } from './types'

/** A command whose arguments and local inputs are checked; only `execute` talks to the app. */
export interface PreparedDocumentsCommand {
  capabilities: DocumentCapability[]
  execute: (client: DocumentApiClient) => Promise<CliResult>
}

const stringFlag = (parsed: ParsedArguments, name: string): string | undefined => {
  const value = parsed.flags.get(name)
  return typeof value === 'string' ? value : undefined
}

const textPath = (parsed: ParsedArguments): string => {
  const query = new URLSearchParams({ generation: stringFlag(parsed, 'generation')! })
  const offset = stringFlag(parsed, 'offset')
  if (offset !== undefined) query.set('offset', offset)
  query.set('maxChars', stringFlag(parsed, 'max-chars') ?? String(TEXT_DEFAULT_MAX_CHARS))
  return `/api/v1/documents/${encodeURIComponent(parsed.command[2]!)}/text?${query}`
}

const invalidResponse = (message: string): never => {
  throw new CliApiError('INVALID_RESPONSE', message)
}

const records = (value: unknown, name: string): Record<string, unknown>[] => {
  if (!Array.isArray(value) || value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) invalidResponse(`Invalid ${name}`)
  return value as Record<string, unknown>[]
}

const prepareText = (parsed: ParsedArguments): PreparedDocumentsCommand => ({
  capabilities: ['extractedText'],
  execute: async (client) => {
    const data = await requestJson(client, textPath(parsed))
    const text = typeof data.text === 'string' ? data.text : invalidResponse('Invalid text')
    const nextOffset = data.nextOffset ?? null
    if (nextOffset !== null && !Number.isSafeInteger(nextOffset)) invalidResponse('Invalid nextOffset')
    const nextCommand = nextOffset === null ? null : continuationCommand(parsed, { offset: String(nextOffset) })
    const offset = Number(data.offset ?? 0)
    const range = `Characters ${offset}-${offset + text.length} of ${data.totalChars}.`
    return {
      code: CliExitCode.SUCCESS,
      data: { ...data, nextOffset, truncated: nextOffset !== null, nextCommand },
      // The text is in data.text, so JSON output does not repeat it in the message.
      message: nextCommand ? `${range} Next: ${nextCommand}` : range,
      content: text,
      ...(nextCommand ? { notice: `${range} Next: ${nextCommand}` } : {})
    }
  }
})

const MAX_SEARCH_DOCUMENTS = 100

type SearchScope = { kind: 'documents'; ids: string[] } | { kind: 'group'; name: string } | { kind: 'groupId'; id: string }

/** --documents, --group or --group-id limits a search, as a prepared session limits its documents. */
const parseSearchScope = (parsed: ParsedArguments): SearchScope | undefined => {
  const documents = stringFlag(parsed, 'documents')
  const name = stringFlag(parsed, 'group')
  const id = stringFlag(parsed, 'group-id')
  if ([documents, name, id].filter((value) => value !== undefined).length > 1) {
    throw usageError('INVALID_VALUE', '--documents, --group and --group-id are mutually exclusive')
  }
  if (documents !== undefined) {
    const ids = [...new Set(documents.split(',').map((value) => value.trim()).filter(Boolean))]
    if (ids.length === 0 || ids.length > MAX_SEARCH_DOCUMENTS) {
      throw usageError('INVALID_VALUE', `--documents must list 1 to ${MAX_SEARCH_DOCUMENTS} document IDs`, { details: { flag: '--documents' } })
    }
    return { kind: 'documents', ids }
  }
  if (name !== undefined) return { kind: 'group', name }
  return id === undefined ? undefined : { kind: 'groupId', id }
}

const resolveSearchScope = async (client: DocumentApiClient, scope: SearchScope | undefined): Promise<Record<string, string>> => {
  if (!scope) return {}
  if (scope.kind === 'documents') return { documentIds: scope.ids.join(',') }
  if (scope.kind === 'groupId') return { groupId: scope.id }
  const group = records((await requestJson(client, '/api/v1/document-groups')).groups, 'document groups')
    .find((item) => item.name === scope.name)
  if (!group) {
    throw new CliApiError('GROUP_NOT_FOUND', `No document group is named '${scope.name}'`, 404)
  }
  return { groupId: String(group.id) }
}

const prepareSearch = (parsed: ParsedArguments): PreparedDocumentsCommand => {
  const fields = parseFields(parsed, SEARCH_RESULT_FIELDS)
  const limit = Number(stringFlag(parsed, 'limit') ?? SEARCH_DEFAULT_LIMIT)
  const scope = parseSearchScope(parsed)
  return {
    capabilities: !scope ? ['indexedSearch'] : scope.kind === 'group' ? ['indexedSearch', 'documentSearchScope', 'documentGroups'] : ['indexedSearch', 'documentSearchScope'],
    execute: async (client) => {
      const query = new URLSearchParams({
        q: parsed.command.slice(2).join(' '),
        limit: String(limit),
        ...(await resolveSearchScope(client, scope))
      })
      const data = await requestJson(client, `/api/v1/documents/search?${query}`)
      const results = records(data.results, 'search results')
      // The app has no search offset, so a full page can only be widened up to the cap.
      const truncated = results.length >= limit
      const nextCommand = truncated && limit < SEARCH_MAX_LIMIT ? continuationCommand(parsed, { limit: String(SEARCH_MAX_LIMIT) }) : null
      const message = `Search found ${results.length} result${results.length === 1 ? '' : 's'}${
        truncated ? `; more may exist. ${nextCommand ? `Next: ${nextCommand}` : 'Refine the query to narrow them.'}` : '.'}`
      return { code: CliExitCode.SUCCESS, data: { ...data, results: project(results, fields), truncated, nextCommand }, message }
    }
  }
}

/** Pages the app's full document list here, because the app route has no paging yet. */
const prepareList = (parsed: ParsedArguments): PreparedDocumentsCommand => {
  const fields = parseFields(parsed, DOCUMENT_FIELDS)
  const limit = Number(stringFlag(parsed, 'limit') ?? LIST_DEFAULT_LIMIT)
  const cursor = stringFlag(parsed, 'cursor')
  if (cursor !== undefined && !/^(0|[1-9][0-9]*)$/.test(cursor)) {
    throw usageError('INVALID_VALUE', '--cursor must be a nextCursor value from an earlier documents list', { details: { flag: '--cursor' } })
  }
  const start = Number(cursor ?? 0)
  return {
    capabilities: ['documentMetadata'],
    execute: async (client) => {
      const data = await requestJson(client, '/api/v1/documents')
      const documents = records(data.documents, 'documents')
      const page = documents.slice(start, start + limit)
      const end = start + page.length
      const nextCursor = end < documents.length ? String(end) : null
      const nextCommand = nextCursor === null ? null : continuationCommand(parsed, { cursor: nextCursor })
      const message = `Listed ${page.length} of ${documents.length} documents${nextCommand ? `. Next: ${nextCommand}` : '.'}`
      return {
        code: CliExitCode.SUCCESS,
        data: { ...data, documents: project(page, fields), totalCount: documents.length, nextCursor, truncated: nextCursor !== null, nextCommand },
        message
      }
    }
  }
}

const read = (path: string, message: string, capability: DocumentCapability): PreparedDocumentsCommand => ({
  capabilities: [capability],
  execute: async (client) => ({ code: CliExitCode.SUCCESS, data: await requestJson(client, path), message })
})

const MAX_DISPLAY_NAME_CHARS = 255

const importCapabilities = (grouped: boolean, named: boolean): DocumentCapability[] => [
  'documentImport',
  ...(grouped ? ['documentGroups' as const] : []),
  ...(named ? ['documentImportName' as const] : [])
]

const prepareImport = async (parsed: ParsedArguments, dependencies: CliDependencies): Promise<PreparedDocumentsCommand> => {
  const name = stringFlag(parsed, 'group')
  const id = stringFlag(parsed, 'group-id')
  if (name !== undefined && id !== undefined) throw usageError('INVALID_VALUE', '--group and --group-id are mutually exclusive')
  const selector: NonNullable<ResumeManifest['group']>['selector'] | undefined =
    name !== undefined ? { kind: 'name', value: name } : id !== undefined ? { kind: 'id', value: id } : undefined
  const displayName = stringFlag(parsed, 'name')
  if (displayName !== undefined && (!displayName.trim() || displayName.length > MAX_DISPLAY_NAME_CHARS)) {
    throw usageError('INVALID_VALUE', `--name must be 1 to ${MAX_DISPLAY_NAME_CHARS} characters`, { details: { flag: '--name' } })
  }
  const files = await expandInputPaths(parsed.command.slice(2), parsed.flags.has('recursive'))
  if (displayName !== undefined && files.length !== 1) {
    throw usageError('INVALID_VALUE', `--name works with one file, but ${files.length} were given`, {
      hint: 'Import each file with its own --name.', details: { flag: '--name' }
    })
  }
  return {
    capabilities: importCapabilities(selector !== undefined, displayName !== undefined),
    execute: parsed.flags.has('dry-run')
      ? (client) => planImport(client, files, selector, displayName)
      : (client) => startImport(client, files, dependencies.resumeStore, selector, displayName)
  }
}

/** What an import would do, from reads only: it saves no resume state and creates no group. */
const planImport = async (
  client: DocumentApiClient,
  files: readonly ExpandedFile[],
  selector: NonNullable<ResumeManifest['group']>['selector'] | undefined,
  documentName: string | undefined
): Promise<CliResult> => {
  let group: { id: string | null; name: string; wouldCreate: boolean } | null = null
  if (selector?.kind === 'id') {
    const found = (await requestJson(client, `/api/v1/document-groups/${encodeURIComponent(selector.value)}`)).group as Record<string, unknown> | undefined
    if (typeof found?.id !== 'string' || typeof found.name !== 'string') invalidResponse('Group response did not identify the requested destination')
    group = { id: found!.id as string, name: found!.name as string, wouldCreate: false }
  } else if (selector) {
    // The app resolves a name to an existing group the same way: exact name, else a new group.
    const existing = records((await requestJson(client, '/api/v1/document-groups')).groups, 'document groups')
      .find((item) => item.name === selector.value)
    group = existing
      ? { id: String(existing.id), name: String(existing.name), wouldCreate: false }
      : { id: null, name: selector.value, wouldCreate: true }
  }
  const destination = group ? ` into ${group.wouldCreate ? 'a new group' : 'group'} '${group.name}'` : ''
  return {
    code: CliExitCode.SUCCESS,
    data: {
      dryRun: true,
      displayName: documentName ?? (files.length === 1 ? files[0]!.fileName : `${files.length} files`),
      wouldImport: { count: files.length, files: files.map(({ fileName, path, size }) => ({ fileName, path, size })), group }
    },
    message: `Dry run: would import ${files.length} file(s)${destination}. Nothing was changed.`
  }
}

const prepareResume = async (parsed: ParsedArguments, dependencies: CliDependencies): Promise<PreparedDocumentsCommand> => {
  const manifest = await dependencies.resumeStore.load(parsed.command[2]!)
  return {
    capabilities: importCapabilities(manifest.group !== undefined, manifest.items.some((item) => item.displayName !== undefined)),
    execute: (client) => executeImport(client, manifest, dependencies.resumeStore)
  }
}

const prepareExport = async (parsed: ParsedArguments): Promise<PreparedDocumentsCommand> => {
  const documentId = parsed.command[2]!
  const output = stringFlag(parsed, 'output')!
  await assertDestinationAvailable(output)
  return {
    capabilities: ['originalExport'],
    execute: async (client) => {
      await client.exportOriginal(documentId, output)
      return { code: CliExitCode.SUCCESS, data: { documentId, output }, message: `Original exported to ${output}.` }
    }
  }
}

const prepareDelete = (parsed: ParsedArguments): PreparedDocumentsCommand => {
  const documentId = parsed.command[2]!
  const revision = stringFlag(parsed, 'revision')!
  const idempotencyKey = createHash('sha256').update(`documents.delete:${documentId}:${revision}`).digest('hex')
  const path = `/api/v1/documents/${encodeURIComponent(documentId)}`
  return {
    capabilities: ['revisionSafeDelete', 'documentMetadata'],
    execute: async (client) => {
      // The delete response does not name the document, so one read names it first.
      const document = (await requestJson(client, path)).document as Record<string, unknown> | undefined
      if (!document || typeof document !== 'object') invalidResponse('Invalid document')
      const displayName = String(document!.displayName ?? document!.fileName ?? documentId)
      const label = `document '${displayName}' (${documentId})`
      if (parsed.flags.has('dry-run')) {
        const currentRevision = document!.revision
        if (currentRevision !== Number(revision)) {
          throw new CliApiError('REVISION_CONFLICT', `Document revision changed: --revision ${revision} is not the current revision ${String(currentRevision)}`, 409, { currentRevision, expectedRevision: Number(revision) }, true)
        }
        return {
          code: CliExitCode.SUCCESS,
          data: { dryRun: true, displayName, wouldDelete: { id: documentId, displayName, revision: currentRevision } },
          message: `Dry run: would delete ${label} at revision ${revision}. Nothing was changed.`
        }
      }
      const data = await requestJson(client, path, 'DELETE', undefined, {
        'x-extrabrain-expected-revision': revision,
        'x-idempotency-key': idempotencyKey
      })
      return { code: CliExitCode.SUCCESS, data: { ...data, documentId, displayName }, message: `Deleted ${label}.` }
    }
  }
}

const DRY_RUN_STEP = (groupId: string): string => `extrabrain --json documents groups delete --dry-run --force-latest ${groupId}`

interface GroupRead {
  id: string
  name: string
  revision: number
  memberCount: number
}

const readGroup = async (client: DocumentApiClient, groupId: string): Promise<GroupRead> => {
  const group = (await requestJson(client, `/api/v1/document-groups/${encodeURIComponent(groupId)}`)).group as Record<string, unknown> | undefined
  if (
    !group || typeof group.id !== 'string' || typeof group.name !== 'string' ||
    !Number.isSafeInteger(group.revision) || !Number.isSafeInteger(group.memberCount)
  ) invalidResponse('ExtraBrain did not return the group with its name, revision and memberCount')
  return group as unknown as GroupRead
}

const groupConflict = (groupId: string, expectedRevision: number, currentRevision: number): CliApiError =>
  new CliApiError(
    'GROUP_REVISION_CONFLICT',
    `Document group changed: --revision ${expectedRevision} is not the current revision ${currentRevision}`,
    409, { groupId, currentRevision, expectedRevision }, true
  )

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

const CLEANUP_NOTES: Record<string, string> = {
  pending: ' ExtraBrain is still removing the stored files in the background; the documents are already gone.',
  failed: ' ExtraBrain could not remove some stored files; the documents are deleted and will not come back.'
}

/**
 * Deletes a document group together with every document in it, as the app's Delete group
 * action does. Like the other writes that remove what exists, it needs --revision (the group's
 * revision from a dry run or `documents groups`) or --force-latest.
 */
const prepareGroupDelete = (parsed: ParsedArguments): PreparedDocumentsCommand => {
  const groupId = parsed.command[3]!
  const given = stringFlag(parsed, 'revision')
  const forceLatest = parsed.flags.has('force-latest')
  const dryRun = parsed.flags.has('dry-run')
  if (given !== undefined && forceLatest) {
    throw usageError('INVALID_VALUE', '--revision and --force-latest are mutually exclusive for documents groups delete', { details: { flag: '--force-latest' } })
  }
  if (given === undefined && !forceLatest) {
    throw usageError('MISSING_ARGUMENT', '--revision is required for documents groups delete', {
      hint: `This deletes the group and every document in it. Run \`${DRY_RUN_STEP(groupId)}\` to see the group, its revision and its documents, confirm with the user, then pass --revision <n>. --force-latest deletes whatever the group holds now.`,
      details: { flag: '--revision', command: 'documents groups delete', alternatives: ['--revision <n>', '--force-latest'] }
    })
  }
  const requestId = stringFlag(parsed, 'request-id')
  if (requestId !== undefined && requestId.length > 256) {
    throw usageError('INVALID_VALUE', '--request-id must contain 1 to 256 characters', { details: { flag: '--request-id' } })
  }
  const expected = given === undefined ? undefined : Number(given)
  return {
    capabilities: dryRun ? ['documentGroupDelete', 'documentGroups', 'documentMetadata'] : ['documentGroupDelete', 'documentGroups'],
    execute: async (client) => {
      let group: GroupRead | undefined
      try {
        group = await readGroup(client, groupId)
      } catch (error) {
        // Repeating a delete that went through: the same key replays its result.
        const replayable = !dryRun && expected !== undefined && error instanceof CliApiError && error.code === 'GROUP_DELETED'
        if (!replayable) throw error
      }
      if (dryRun) {
        const current = group!
        if (expected !== undefined && expected !== current.revision) throw groupConflict(groupId, expected, current.revision)
        const documents = records((await requestJson(client, '/api/v1/documents')).documents, 'documents')
          .filter((document) => document.groupId === groupId)
          .map(({ id, displayName, fileName, extractionStatus, revision }) => ({ id, displayName, fileName, extractionStatus, revision }))
        return {
          code: CliExitCode.SUCCESS,
          data: {
            dryRun: true,
            displayName: current.name,
            wouldDelete: {
              id: current.id, displayName: current.name, revision: current.revision, memberCount: current.memberCount,
              documentCount: documents.length, documents
            }
          },
          message: `Dry run: would delete ${current.memberCount ? '' : 'empty '}group '${current.name}' (${groupId}) at revision ${current.revision}${current.memberCount ? ` and ${current.memberCount === 1 ? 'the 1 document' : `all ${current.memberCount} documents`} in it` : ''}. Nothing was changed.`
        }
      }
      const expectedRevision = expected ?? group!.revision
      const key = requestId ?? createHash('sha256').update(`documents.groups.delete:${groupId}:${expectedRevision}`).digest('hex')
      let data: Record<string, unknown>
      try {
        data = await requestJson(client, `/api/v1/document-groups/${encodeURIComponent(groupId)}`, 'DELETE', undefined, {
          'x-extrabrain-expected-revision': String(expectedRevision),
          'x-idempotency-key': key
        })
      } catch (error) {
        // Name the group in the conflict, so its hint can give the exact command to look again.
        if (!(error instanceof CliApiError) || error.code !== 'GROUP_REVISION_CONFLICT') throw error
        throw new CliApiError(error.code, error.message, error.status, { ...error.details, groupId, expectedRevision }, error.retryable)
      }
      if (data.status !== 'deleted' || !Array.isArray(data.deletedDocumentIds)) invalidResponse('ExtraBrain did not confirm the group deletion')
      // A replay finds the group already deleted, so only the app's answer can name it. Older apps
      // do not send groupName: then say the name is unknown rather than show the ID as a name.
      const displayName = group?.name ?? (typeof data.groupName === 'string' && data.groupName ? data.groupName : null)
      const count = (data.deletedDocumentIds as unknown[]).length
      const revisionNote = forceLatest ? `the latest revision ${expectedRevision} (--force-latest)` : `expected revision ${expectedRevision}`
      return {
        code: CliExitCode.SUCCESS,
        data: {
          ...data, displayName, ...(displayName === null ? { nameUnknown: true } : {}),
          expectedRevision, requestId: key, ...(forceLatest ? { forcedLatest: true } : {})
        },
        message: `Deleted ${count ? '' : 'empty '}group ${displayName === null ? groupId : `'${displayName}' (${groupId})`}${count ? ` and ${plural(count, 'document')} in it` : ''} at ${revisionNote}${data.replayed === true ? ' (replayed)' : ''}.${displayName === null ? ' This ExtraBrain app does not report the name of a group that was already deleted.' : ''}${CLEANUP_NOTES[String(data.cleanupState)] ?? ''}`
      }
    }
  }
}

/**
 * Checks a documents command completely before any request: the command table has already
 * checked flags, value types and argument counts, and this reads local files and saved state.
 */
export const prepareDocumentsCommand = async (
  parsed: ParsedArguments,
  dependencies: CliDependencies
): Promise<PreparedDocumentsCommand> => {
  const action = parsed.command[1]
  if (action === 'import') return prepareImport(parsed, dependencies)
  if (action === 'resume') return prepareResume(parsed, dependencies)
  if (action === 'export') return prepareExport(parsed)
  if (action === 'delete') return prepareDelete(parsed)
  if (action === 'groups' && parsed.words[2] === 'delete') return prepareGroupDelete(parsed)
  if (action === 'groups') return read('/api/v1/document-groups', 'Document groups listed.', 'documentGroups')
  if (action === 'list') return prepareList(parsed)
  if (action === 'status') {
    const kind = parsed.flags.has('item') ? 'items' : 'batches'
    return read(`/api/v1/document-imports/${kind}/${encodeURIComponent(parsed.command[2]!)}`, 'Import status retrieved.', 'documentImport')
  }
  if (action === 'search') return prepareSearch(parsed)
  if (action === 'text') return prepareText(parsed)
  throw usageError('UNKNOWN_COMMAND', `Unknown documents command '${action}'`)
}
