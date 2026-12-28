import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import type { DocumentApiClient } from './apiClient.service'
import { CliApiError } from './apiClient.service'
import { CliError } from './cliError'
import type { ExpandedFile } from './fileExpansion.service'
import { requestJson } from './request.service'
import type { ResumeItem, ResumeManifest, ResumeStore } from './resumeStore.service'
import { CliExitCode, type CliResult } from './types'

const fingerprintCurrentFile = async (
  item: ResumeItem
): Promise<{ hash: string; size: number }> => {
  const stat = await lstat(item.path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Source is no longer a regular file')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(item.path)) hash.update(chunk as Buffer)
  return { hash: hash.digest('hex'), size: stat.size }
}

const recordImportFailure = (item: ResumeItem, error: unknown): void => {
  item.status = 'failed'
  item.errorCode = error instanceof CliApiError ? error.code : 'FILE_ERROR'
  if (error instanceof CliApiError && typeof error.details?.existingDocumentId === 'string') {
    item.existingDocumentId = error.details.existingDocumentId
  }
}

const admitImportItem = async (
  client: DocumentApiClient,
  manifest: ResumeManifest,
  item: ResumeItem
): Promise<Record<string, unknown>> =>
  requestJson(
    client,
    `/api/v1/document-imports/batches/${encodeURIComponent(String(manifest.batchId))}/items`,
    'POST',
    {
      declaredHash: item.hash,
      declaredSize: item.size,
      fileName: item.fileName,
      idempotencyKey: item.idempotencyKey
    }
  )

const processImportItem = async (
  client: DocumentApiClient,
  manifest: ResumeManifest,
  item: ResumeItem,
  store: ResumeStore
): Promise<void> => {
  if (item.status === 'succeeded' || item.status === 'unchanged') return
  try {
    const current = await fingerprintCurrentFile(item)
    if (current.hash !== item.hash || current.size !== item.size) {
      item.status = 'failed'
      item.errorCode = 'CHANGED_FILE_REQUIRES_NEW_INTENT'
      await store.save(manifest)
      return
    }
    const admission = await admitImportItem(client, manifest, item)
    if (admission.status === 'unchanged') {
      // Newer apps answer an identical re-import this way instead of with a duplicate error.
      item.status = 'unchanged'
      delete item.errorCode
      if (typeof admission.existingDocumentId === 'string') {
        item.existingDocumentId = admission.existingDocumentId
        item.documentId = admission.existingDocumentId
      }
      await store.save(manifest)
      return
    }
    const operationId = admission.operationId
    if (typeof operationId !== 'string') {
      if (admission.status !== 'completed') {
        throw new CliApiError('INVALID_RESPONSE', 'Import admission omitted its operation ID')
      }
      item.status = 'succeeded'
      if (typeof admission.documentId === 'string') item.documentId = admission.documentId
      await store.save(manifest)
      return
    }
    item.operationId = operationId
    if (typeof admission.documentId === 'string') item.documentId = admission.documentId
    await store.save(manifest)
    await client.upload(operationId, item.path, item.size)
    item.status = 'succeeded'
    delete item.errorCode
  } catch (error) {
    recordImportFailure(item, error)
  }
  await store.save(manifest)
}

const runWithConcurrency = async (
  jobs: Array<() => Promise<void>>,
  limit: number
): Promise<void> => {
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < jobs.length) {
      const index = cursor
      cursor += 1
      await jobs[index]()
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker))
}

const createBatch = async (
  client: DocumentApiClient,
  manifest: ResumeManifest,
  store: ResumeStore
): Promise<void> => {
  if (manifest.batchId) return
  const response = await requestJson(client, '/api/v1/document-imports/batches', 'POST', {
    idempotencyKey: manifest.batchIdempotencyKey,
    itemCount: manifest.items.length,
    ...(manifest.group ? { groupId: manifest.group.resolved?.id } : {})
  })
  const batch = response.batch as { id?: unknown } | undefined
  if (typeof batch?.id !== 'string') {
    throw new CliApiError('INVALID_RESPONSE', 'Import batch omitted its ID')
  }
  manifest.batchId = batch.id
  await store.save(manifest)
}

const resolveDestination = async (
  client: DocumentApiClient,
  manifest: ResumeManifest,
  store: ResumeStore
): Promise<void> => {
  const intent = manifest.group
  if (!intent) return
  const savedId = intent.resolved?.id
  const explicitId = intent.selector.kind === 'id' ? intent.selector.value : undefined
  if (!savedId && !explicitId && Math.floor(Date.now() / 1000) - manifest.createdAt >= 7 * 24 * 60 * 60) {
    throw new CliApiError('EXPIRED_GROUP_INTENT', 'Unresolved group intent expired; start a new import explicitly')
  }
  const targetId = savedId ?? explicitId
  const response = targetId
    ? await requestJson(client, `/api/v1/document-groups/${encodeURIComponent(targetId)}`)
    : await requestJson(client, '/api/v1/document-groups/resolve', 'POST', {
        name: intent.selector.value,
        idempotencyKey: intent.resolutionKey,
        ...(intent.createOnly ? { createOnly: true } : {})
      })
  const group = response.group as { id?: unknown; name?: unknown; memberCount?: unknown } | undefined
  if (typeof group?.id !== 'string' || !group.id || typeof group.name !== 'string' || !group.name || (targetId && group.id !== targetId)) {
    throw new CliApiError('INVALID_RESPONSE', 'Group response did not identify the requested destination')
  }
  intent.resolved = { id: group.id, name: group.name }
  // Older apps omit `created`; only a name that found a group with documents is worth a warning.
  if (!targetId && response.created === false && Number.isSafeInteger(group.memberCount) && Number(group.memberCount) > 0) {
    intent.existingDocumentCount = Number(group.memberCount)
  }
  await store.save(manifest)
}

export const executeImport = async (
  client: DocumentApiClient,
  manifest: ResumeManifest,
  store: ResumeStore
): Promise<CliResult> => {
  try {
    await resolveDestination(client, manifest, store)
    await createBatch(client, manifest, store)
  } catch (error) {
    // Resuming cannot get past a name that a --new-group import refuses.
    if (error instanceof CliApiError && error.code === 'GROUP_NAME_CONFLICT') throw error
    const message = `${error instanceof Error ? error.message : 'Import failed'}. Resume with: extrabrain documents resume ${manifest.id}`
    if (error instanceof CliApiError) throw new CliApiError(error.code, message, error.status, error.details, error.retryable)
    if (error instanceof CliError) throw new CliError(error.type, message, { details: error.details, exitCode: error.exitCode, hint: error.hint, retryable: error.retryable })
    throw new Error(message)
  }
  await runWithConcurrency(
    manifest.items.map((item) => () => processImportItem(client, manifest, item, store)),
    2
  )
  const succeeded = manifest.items.filter((item) => item.status === 'succeeded').length
  const unchanged = manifest.items.filter((item) => item.status === 'unchanged').length
  const failed = manifest.items.length - succeeded - unchanged
  const items = manifest.items.map(
    ({ fileName, documentId, errorCode, existingDocumentId, operationId, status }) => ({
      documentId: documentId ?? null,
      errorCode: errorCode ?? null,
      existingDocumentId: existingDocumentId ?? null,
      fileName,
      operationId: operationId ?? null,
      status
    })
  )
  const existing = manifest.group?.existingDocumentCount
  const destination = manifest.group?.resolved
    ? ` into ${existing ? 'existing group ' : ''}“${manifest.group.resolved.name}” (${manifest.group.resolved.id})`
    : ''
  const existingNote = existing
    ? ` The group already had ${existing} document${existing === 1 ? '' : 's'}; use --new-group to require a new group.`
    : ''
  const unchangedNote = unchanged ? `; ${unchanged} already there, unchanged` : ''
  const group = manifest.group?.resolved
    ? { ...manifest.group.resolved, ...(existing ? { created: false, existingDocumentCount: existing } : {}) }
    : null
  return {
    code: failed ? CliExitCode.PARTIAL_SUCCESS : CliExitCode.SUCCESS,
    data: { batchId: manifest.batchId, failed, items, resumeId: manifest.id, succeeded, unchanged, group },
    message: failed
      ? `Imported ${succeeded} file(s)${destination}${unchangedNote}; ${failed} failed. Resume with: extrabrain documents resume ${manifest.id}${existingNote}`
      : `Imported ${succeeded} file(s)${destination}${unchangedNote}.${existingNote}`
  }
}

/** Starts an import of files that were already checked and fingerprinted. */
export const startImport = async (
  client: DocumentApiClient,
  files: readonly ExpandedFile[],
  store: ResumeStore,
  selector?: NonNullable<ResumeManifest['group']>['selector'],
  createOnly = false
): Promise<CliResult> => {
  const manifest = store.create(files)
  if (selector) {
    manifest.schemaVersion = 2
    manifest.group = { selector, resolutionKey: randomUUID(), ...(createOnly ? { createOnly: true } : {}) }
  }
  await store.save(manifest)
  return executeImport(client, manifest, store)
}
