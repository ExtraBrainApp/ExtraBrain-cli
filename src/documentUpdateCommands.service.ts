import { stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { CliApiError, type DocumentApiClient } from './apiClient.service'
import { usageError } from './cliError'
import { expandInputPaths, FileExpansionError } from './fileExpansion.service'
import type { DocumentCapability } from './protocol'
import { requestJson } from './request.service'
import { CliExitCode, type CliResult, type ParsedArguments } from './types'

/** `documents rename` and `documents replace`: both change a document and keep its ID. */

interface UpdateIntent {
  documentId: string
  /** The revision to expect; when omitted, the current one is used (--force-latest). */
  revision?: number
  requestId?: string
  dryRun: boolean
}

interface UpdatePlan {
  command: 'documents rename' | 'documents replace'
  capability: DocumentCapability
  /** What the change is, hashed into the default request ID so repeating a command replays it. */
  fingerprint: string
  /** The dry-run key and what it adds to the document's identity. */
  dryRunKey: 'wouldRename' | 'wouldReplace'
  dryRunExtra: Record<string, unknown>
  send: (client: DocumentApiClient, headers: Record<string, string>) => Promise<Record<string, unknown>>
  done: (before: DocumentRead, after: DocumentRead) => string
  would: (document: DocumentRead) => string
}

interface DocumentRead extends Record<string, unknown> {
  id: string
  displayName: string
  revision: number
}

export interface PreparedDocumentUpdate {
  capabilities: DocumentCapability[]
  execute: (client: DocumentApiClient) => Promise<CliResult>
}

const documentPath = (documentId: string): string => `/api/v1/documents/${encodeURIComponent(documentId)}`

const documentOf = (data: Record<string, unknown>): DocumentRead => {
  const document = data.document as Record<string, unknown> | undefined
  if (!document || typeof document.id !== 'string' || !Number.isSafeInteger(document.revision)) {
    throw new CliApiError('INVALID_RESPONSE', 'ExtraBrain did not return the document with its revision')
  }
  return { ...document, displayName: String(document.displayName ?? document.fileName ?? document.id) } as DocumentRead
}

const updateIntent = (parsed: ParsedArguments, command: UpdatePlan['command']): UpdateIntent => {
  const revision = parsed.flags.get('revision')
  const forceLatest = parsed.flags.has('force-latest')
  if (revision !== undefined && forceLatest) {
    throw usageError('INVALID_VALUE', `--revision and --force-latest are mutually exclusive for ${command}`, { details: { flag: '--force-latest' } })
  }
  if (revision === undefined && !forceLatest) {
    throw usageError('MISSING_ARGUMENT', `--revision is required for ${command}`, {
      hint: 'Pass --revision <n> with the document\'s "revision" from `extrabrain --json documents list`, or pass --force-latest to change whatever the current version is.',
      details: { flag: '--revision', command, alternatives: ['--revision <n>', '--force-latest'] }
    })
  }
  const requestId = parsed.flags.get('request-id')
  if (typeof requestId === 'string' && requestId.length > 200) {
    throw usageError('INVALID_VALUE', '--request-id must contain 1 to 200 characters', { details: { flag: '--request-id' } })
  }
  return {
    documentId: parsed.command[2]!,
    dryRun: parsed.flags.has('dry-run'),
    ...(typeof revision === 'string' ? { revision: Number(revision) } : {}),
    ...(typeof requestId === 'string' ? { requestId } : {})
  }
}

const executeUpdate = (plan: UpdatePlan, intent: UpdateIntent) => async (client: DocumentApiClient): Promise<CliResult> => {
  const { documentId } = intent
  const before = documentOf(await requestJson(client, documentPath(documentId)))
  if (intent.dryRun) {
    if (intent.revision !== undefined && intent.revision !== before.revision) {
      throw new CliApiError(
        'REVISION_CONFLICT',
        `Document revision changed: --revision ${intent.revision} is not the current revision ${before.revision}`,
        409, { currentRevision: before.revision, expectedRevision: intent.revision }, true
      )
    }
    return {
      code: CliExitCode.SUCCESS,
      data: {
        dryRun: true,
        displayName: before.displayName,
        [plan.dryRunKey]: { id: documentId, displayName: before.displayName, revision: before.revision, ...plan.dryRunExtra }
      },
      message: `Dry run: would ${plan.would(before)} at revision ${before.revision}. Nothing was changed.`
    }
  }
  const expectedRevision = intent.revision ?? before.revision
  const requestId = intent.requestId ??
    createHash('sha256').update(JSON.stringify([plan.command, documentId, expectedRevision, plan.fingerprint])).digest('hex')
  const data = await plan.send(client, {
    'x-extrabrain-expected-revision': String(expectedRevision),
    'x-idempotency-key': requestId
  })
  const after = documentOf(data)
  const forced = intent.revision === undefined
  return {
    code: CliExitCode.SUCCESS,
    data: { ...data, displayName: after.displayName, expectedRevision, requestId, ...(forced ? { forcedLatest: true } : {}) },
    message: `${plan.done(before, after)}${data.replayed === true ? ' (replayed)' : ''}. The document ID is unchanged; its revision is now ${after.revision}.`
  }
}

const prepared = (plan: UpdatePlan, intent: UpdateIntent): PreparedDocumentUpdate => ({
  capabilities: [plan.capability, 'documentMetadata'],
  execute: executeUpdate(plan, intent)
})

export const prepareRename = (parsed: ParsedArguments): PreparedDocumentUpdate => {
  const intent = updateIntent(parsed, 'documents rename')
  const name = String(parsed.flags.get('name')).trim()
  return prepared({
    command: 'documents rename',
    capability: 'documentUpdate',
    fingerprint: name,
    dryRunKey: 'wouldRename',
    dryRunExtra: { newDisplayName: name },
    send: (client, headers) => requestJson(client, documentPath(intent.documentId), 'PATCH', { displayName: name }, headers),
    done: (_before, after) => `Renamed document ${intent.documentId} to '${after.displayName}'`,
    would: (document) => `rename document '${document.displayName}' (${intent.documentId}) to '${name}'`
  }, intent)
}

export const prepareReplace = async (parsed: ParsedArguments): Promise<PreparedDocumentUpdate> => {
  const intent = updateIntent(parsed, 'documents replace')
  const path = parsed.command[3]!
  // A missing path is reported by the expansion below.
  if (await stat(path).then((entry) => entry.isDirectory(), () => false)) {
    throw new FileExpansionError('documents replace takes one file, not a directory')
  }
  const file = (await expandInputPaths([path], false))[0]!
  return prepared({
    command: 'documents replace',
    capability: 'documentReplace',
    fingerprint: `${file.fileName}\n${file.hash}`,
    dryRunKey: 'wouldReplace',
    dryRunExtra: { file: { fileName: file.fileName, path: file.path, size: file.size } },
    send: (client, headers) => client.replaceDocument(intent.documentId, file, headers),
    done: (_before, after) => `Replaced the text of document '${after.displayName}' (${intent.documentId}) with ${file.fileName}`,
    would: (document) => `replace the text of document '${document.displayName}' (${intent.documentId}) with ${file.fileName}`
  }, intent)
}
