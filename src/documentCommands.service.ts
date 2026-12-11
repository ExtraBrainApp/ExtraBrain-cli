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

const prepareSearch = (parsed: ParsedArguments): PreparedDocumentsCommand => {
  const fields = parseFields(parsed, SEARCH_RESULT_FIELDS)
  const limit = Number(stringFlag(parsed, 'limit') ?? SEARCH_DEFAULT_LIMIT)
  const query = new URLSearchParams({ q: parsed.command.slice(2).join(' '), limit: String(limit) })
  return {
    capabilities: ['indexedSearch'],
    execute: async (client) => {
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

const prepareImport = async (parsed: ParsedArguments, dependencies: CliDependencies): Promise<PreparedDocumentsCommand> => {
  const name = stringFlag(parsed, 'group')
  const id = stringFlag(parsed, 'group-id')
  if (name !== undefined && id !== undefined) throw usageError('INVALID_VALUE', '--group and --group-id are mutually exclusive')
  const selector: NonNullable<ResumeManifest['group']>['selector'] | undefined =
    name !== undefined ? { kind: 'name', value: name } : id !== undefined ? { kind: 'id', value: id } : undefined
  const files = await expandInputPaths(parsed.command.slice(2), parsed.flags.has('recursive'))
  return {
    capabilities: selector ? ['documentImport', 'documentGroups'] : ['documentImport'],
    execute: parsed.flags.has('dry-run')
      ? (client) => planImport(client, files, selector)
      : (client) => startImport(client, files, dependencies.resumeStore, selector)
  }
}

/** What an import would do, from reads only: it saves no resume state and creates no group. */
const planImport = async (
  client: DocumentApiClient,
  files: readonly ExpandedFile[],
  selector: NonNullable<ResumeManifest['group']>['selector'] | undefined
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
      displayName: files.length === 1 ? files[0]!.fileName : `${files.length} files`,
      wouldImport: { count: files.length, files: files.map(({ fileName, path, size }) => ({ fileName, path, size })), group }
    },
    message: `Dry run: would import ${files.length} file(s)${destination}. Nothing was changed.`
  }
}

const prepareResume = async (parsed: ParsedArguments, dependencies: CliDependencies): Promise<PreparedDocumentsCommand> => {
  const manifest = await dependencies.resumeStore.load(parsed.command[2]!)
  return {
    capabilities: manifest.group ? ['documentImport', 'documentGroups'] : ['documentImport'],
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
