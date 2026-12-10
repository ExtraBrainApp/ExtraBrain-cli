import { createHash } from 'node:crypto'
import type { DocumentApiClient } from './apiClient.service'
import { usageError } from './cliError'
import { assertDestinationAvailable } from './destination'
import { expandInputPaths } from './fileExpansion.service'
import { executeImport, startImport } from './importCommand.service'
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
  const maxChars = stringFlag(parsed, 'max-chars')
  if (offset !== undefined) query.set('offset', offset)
  if (maxChars !== undefined) query.set('maxChars', maxChars)
  return `/api/v1/documents/${encodeURIComponent(parsed.command[2]!)}/text?${query}`
}

const searchPath = (parsed: ParsedArguments): string => {
  const query = new URLSearchParams({ q: parsed.command.slice(2).join(' ') })
  const limit = stringFlag(parsed, 'limit')
  if (limit !== undefined) query.set('limit', limit)
  return `/api/v1/documents/search?${query}`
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
    execute: (client) => startImport(client, files, dependencies.resumeStore, selector)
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
  return {
    capabilities: ['revisionSafeDelete'],
    execute: async (client) => {
      const data = await requestJson(client, `/api/v1/documents/${encodeURIComponent(documentId)}`, 'DELETE', undefined, {
        'x-extrabrain-expected-revision': revision,
        'x-idempotency-key': idempotencyKey
      })
      return { code: CliExitCode.SUCCESS, data, message: 'Document deleted.' }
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
  if (action === 'list') return read('/api/v1/documents', 'Documents listed.', 'documentMetadata')
  if (action === 'status') {
    const kind = parsed.flags.has('item') ? 'items' : 'batches'
    return read(`/api/v1/document-imports/${kind}/${encodeURIComponent(parsed.command[2]!)}`, 'Import status retrieved.', 'documentImport')
  }
  if (action === 'search') return read(searchPath(parsed), 'Search completed.', 'indexedSearch')
  if (action === 'text') {
    return {
      capabilities: ['extractedText'],
      execute: async (client) => {
        const data = await requestJson(client, textPath(parsed))
        return { code: CliExitCode.SUCCESS, data, message: String(data.text ?? '') }
      }
    }
  }
  throw usageError('UNKNOWN_COMMAND', `Unknown documents command '${action}'`)
}
