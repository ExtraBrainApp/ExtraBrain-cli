import { CliApiError } from './apiClient.service'
import { CliError } from './cliError'
import { usageHint, type CommandSpec } from './commandTable'
import { CONNECTION_ERROR_CODES } from './connectionError.service'
import { FileExpansionError } from './fileExpansion.service'
import { CliExitCode, type CliErrorBody, type CliExitCodeType, type CliResult } from './types'

const UPDATE_APP = 'Update the ExtraBrain app from https://extrabrain.app; `extrabrain --json capabilities` shows what it supports.'
const REPORT = 'If this keeps happening, report it at https://github.com/ExtraBrainApp/ExtraBrain-cli/issues with the command you ran.'

const NOT_FOUND_CODES = new Set(['NOT_FOUND', 'GROUP_NOT_FOUND', 'GROUP_DELETED', 'ORIGINAL_UNAVAILABLE', 'TEXT_UNAVAILABLE', 'REPRESENTATION_UNAVAILABLE'])
const UNSUPPORTED_CODES = new Set(['UNSUPPORTED_API_VERSION', 'UNSUPPORTED_CAPABILITY'])
const AUTH_CODES = new Set(['PAIRING_REQUIRED', 'AUTHENTICATION_REQUIRED', 'FORBIDDEN'])

const exitCodeFor = (error: CliApiError): CliExitCodeType => {
  if (CONNECTION_ERROR_CODES.has(error.code)) return CliExitCode.APP_NOT_RUNNING
  if (error.code === 'PROTECTED_STORAGE_UNAVAILABLE') return CliExitCode.PROTECTED_STORAGE_UNAVAILABLE
  if (error.code === 'DESTINATION_EXISTS') return CliExitCode.USAGE
  if (error.code === 'PRO_REQUIRED' || error.code === 'READ_ONLY') return CliExitCode.FAILURE
  if (UNSUPPORTED_CODES.has(error.code)) return CliExitCode.UNSUPPORTED
  if (NOT_FOUND_CODES.has(error.code) || error.status === 404) return CliExitCode.NOT_FOUND
  if (AUTH_CODES.has(error.code) || error.status === 401 || error.status === 403) return CliExitCode.AUTHENTICATION
  if (error.status === 409) return CliExitCode.CONFLICT
  return CliExitCode.FAILURE
}

/** Where to find current IDs for a command, used for not-found errors. */
const listHint = (spec: CommandSpec | undefined): string | undefined => {
  const id = spec?.id ?? ''
  if (id === 'documents.status') return 'Use the batch or item ID from the import result.'
  if (id === 'sessions.prepare') return 'The profile or a document no longer exists. Run `extrabrain --json profiles list` and `extrabrain --json documents list` to get current IDs.'
  if (id === 'sessions.preparations.discard') return 'It was used, discarded, or is over. Run `extrabrain --json sessions preparations list` to see the current ones.'
  if (id.startsWith('documents.')) return 'Run `extrabrain --json documents list` to get current document IDs.'
  if (id === 'sessions.analyses.get' || id === 'sessions.analyses.export') return 'Run `extrabrain --json sessions analyses list <session-id>` to get current analysis IDs.'
  if (id === 'sessions.screenshot.export') return 'Run `extrabrain --json sessions screenshots <session-id>` to get current screenshot IDs.'
  if (id.startsWith('sessions.')) return 'Run `extrabrain --json sessions list` to get current session IDs.'
  if (id.startsWith('profiles.actions.')) return 'Run `extrabrain --json profiles actions list <system|custom> <profile-id>` to get current action IDs.'
  if (id.startsWith('profiles.')) return 'Run `extrabrain --json profiles list` to get current profile IDs.'
  return undefined
}

const PORT_CHECK = 'If EXTRABRAIN_PORT is set, check that it matches the app.'
const DEFAULT_ORIGIN = 'http://127.0.0.1:37373'

const apiHint = (error: CliApiError, spec: CommandSpec | undefined): string | undefined => {
  const id = spec?.id
  switch (error.code) {
    case 'APP_NOT_RUNNING':
      return 'Open the ExtraBrain app.'
    case 'CLI_ACCESS_DISABLED': {
      // A refused custom port can also mean EXTRABRAIN_PORT points somewhere else.
      const origin = error.details?.origin
      const enable = 'Turn on CLI access in Settings > Agent Skills.'
      return typeof origin === 'string' && origin !== DEFAULT_ORIGIN ? `${enable} ${PORT_CHECK}` : enable
    }
    case 'REQUEST_TIMEOUT':
      return error.retryable
        ? 'Retry once. If it times out again, tell the user ExtraBrain took too long to respond.'
        : 'Do not repeat the change blindly: check whether it went through first.'
    case 'CONNECTION_REFUSED':
    case 'CONNECTION_FAILED':
      return PORT_CHECK
    case 'TEXT_UNAVAILABLE':
      return 'The document has no extracted text. Check its extractionStatus with `extrabrain --json documents list`.'
    case 'ORIGINAL_UNAVAILABLE':
      return 'ExtraBrain no longer has the original file. Use `extrabrain --json documents text` for its extracted text.'
    case 'REPRESENTATION_UNAVAILABLE':
      return 'Run `extrabrain --json sessions screenshots <session-id>` to see which representations are available.'
    case 'GENERATION_CONFLICT':
      return 'Run `extrabrain --json documents list` and use the document\'s current indexGeneration.'
    case 'SNAPSHOT_CONFLICT':
      return 'The session data changed during the read. Start again from the first page.'
    case 'GROUP_NOT_FOUND':
      return 'Run `extrabrain --json documents groups` to get current group IDs.'
    case 'GROUP_DELETED':
      return id === 'documents.groups.delete'
        ? 'The group and its documents are already deleted; there is nothing left to delete. Run `extrabrain --json documents groups` to see the current groups.'
        : 'The group was deleted. Run `extrabrain --json documents groups` to get current group IDs.'
    case 'GROUP_REVISION_CONFLICT': {
      const groupId = typeof error.details?.groupId === 'string' ? error.details.groupId : '<group-id>'
      return `The group was renamed or its documents changed since that revision. Run the dry run again (\`extrabrain --json documents groups delete --dry-run --force-latest ${groupId}\`), confirm the documents it lists with the user, then delete with the new --revision.`
    }
    case 'GROUP_NAME_CONFLICT':
      return 'Choose another name for the new group, or pass --group instead of --new-group to add to the existing one. `extrabrain --json documents groups` lists the groups.'
    case 'DUPLICATE':
      return id === 'documents.move'
        ? 'The destination already has a document with this content (error.details.existingDocumentId). Nothing was moved; leave this document out or delete one of the copies.'
        : undefined
    case 'NAME_CONFLICT':
      return id === 'documents.move'
        ? 'The destination already has a document with this file name (error.details.existingDocumentId). Nothing was moved; pass --allow-same-name to keep both, or rename one.'
        : undefined
    case 'IMPORT_IN_PROGRESS':
      return id === 'documents.move' ? 'A listed document is still importing. Wait for `extrabrain --json documents list` to show it as indexed or failed, then move it.' : undefined
    case 'IDEMPOTENCY_CONFLICT':
      if (id === 'documents.move') return 'This --request-id was already used for a different move. Pass a new one, or omit it to let the CLI derive one from the move.'
      if (id === 'documents.rename' || id === 'documents.replace') return 'This --request-id was already used for a different change. Pass a new one, or omit it to let the CLI derive one from the change.'
      return 'This --request-id was already used to delete a different group or revision. Pass a new --request-id, or omit it to let the CLI derive one from the group and revision.'
    case 'INVALID_REQUEST':
      return id === 'documents.groups.delete' ? `ExtraBrain rejected the delete request. Update the ExtraBrain app and the CLI to their latest versions. ${REPORT}` : undefined
    case 'REVISION_CONFLICT':
      if (id === 'documents.move') return 'A document changed since you read it (error.details.documentId). Read it again with `extrabrain --json documents list`, check that the move is still right, and pass its current revision.'
      if (id === 'documents.rename' || id === 'documents.replace') return 'The document changed since that revision. Read it again with `extrabrain --json documents list`, check that the change is still right, and pass its current revision.'
      if (id === 'sessions.preparations.discard') return 'The preparation changed since that revision. Read it again with `extrabrain --json sessions preparations list` before discarding it.'
      return id === 'documents.delete'
        ? 'Read the document again with `extrabrain --json documents list` and confirm with the user before deleting the changed document. Do not retry automatically.'
        : 'Read the latest resource revision, merge the change, and submit a new request ID.'
    case 'OPERATION_STATE_UNKNOWN':
      return 'Inspect current profiles or actions before deciding whether a new intent is necessary.'
    case 'REQUEST_ID_REUSE':
      return 'Retry only with the exact original route, body, revision, and request ID; otherwise use a new intent.'
    case 'PRO_REQUIRED':
      if (id === 'sessions.prepare') return 'Custom profiles need ExtraBrain Pro. Use a system profile, such as --profile system:interview.'
      return 'This mutation requires ExtraBrain Pro; reads and eligible system controls remain available.'
    case 'READ_ONLY':
      return 'Read the resource and use only its editable fields.'
    case 'PROTECTED_STORAGE_UNAVAILABLE':
      return 'Restore access to the macOS Keychain, or on Windows to the protected credential file under %LOCALAPPDATA%\\ExtraBrain.'
    case 'INVALID_RESPONSE':
      return `Update the ExtraBrain app and the CLI to their latest versions. ${REPORT}`
    case 'UNSUPPORTED_CAPABILITY':
      if (error.details?.capability === 'sessionMessages') {
        return `${UPDATE_APP} Until then, \`extrabrain --json sessions chat-turns <session-id>\` shows chat stored by older releases.`
      }
      break
    case 'DESTINATION_EXISTS':
      return 'Choose a new --output path; exports never overwrite existing files.'
  }
  const exitCode = exitCodeFor(error)
  if (exitCode === CliExitCode.UNSUPPORTED) return UPDATE_APP
  if (exitCode === CliExitCode.NOT_FOUND) return listHint(spec)
  if (exitCode === CliExitCode.AUTHENTICATION) return 'ExtraBrain refused the CLI. Update the ExtraBrain app and the CLI to their latest versions.'
  return undefined
}

/** Joins a message and its next step into one readable line. */
const withHint = (message: string, hint: string | null): string => {
  if (!hint) return message
  return `${/[.?!]$/.test(message) ? message : `${message}.`} ${hint}`
}

const result = (code: CliExitCodeType, body: CliErrorBody): CliResult => ({
  code,
  data: { error: body.type, details: body.details },
  error: body,
  message: withHint(body.message, body.hint)
})

/**
 * Maps any failure to the one error envelope. `spec` is the command being run, when known,
 * so hints can name that command's next step.
 */
export const toErrorResult = (error: unknown, spec?: CommandSpec): CliResult => {
  if (error instanceof CliError) {
    const hint = error.hint ?? (error.exitCode === CliExitCode.USAGE && spec ? usageHint(spec) : null)
    return result(error.exitCode, { type: error.type, message: error.message, hint, retryable: error.retryable, details: error.details ?? null })
  }
  if (error instanceof FileExpansionError) {
    return result(CliExitCode.USAGE, { type: 'INVALID_FILE', message: error.message, hint: 'Check the path. The CLI reads files from its own filesystem, so a sandboxed or remote shell cannot see desktop-only paths.', retryable: false, details: null })
  }
  if (error instanceof CliApiError) {
    return result(exitCodeFor(error), {
      type: error.code,
      message: error.message,
      hint: apiHint(error, spec) ?? null,
      retryable: error.retryable,
      details: error.details ?? null
    })
  }
  return result(CliExitCode.FAILURE, {
    type: 'UNEXPECTED_ERROR',
    message: error instanceof Error ? error.message : 'CLI command failed',
    hint: REPORT,
    retryable: false,
    details: null
  })
}
