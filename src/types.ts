import type { AppProcessState } from './appProcess.service'
import type { UpdateService } from './update'

export const CliExitCode = {
  SUCCESS: 0,
  USAGE: 2,
  APP_NOT_RUNNING: 3,
  AUTHENTICATION: 4,
  CONFLICT: 5,
  PARTIAL_SUCCESS: 6,
  PROTECTED_STORAGE_UNAVAILABLE: 7,
  UNSUPPORTED: 8,
  NOT_FOUND: 9,
  FAILURE: 1
} as const

export type CliExitCodeType = (typeof CliExitCode)[keyof typeof CliExitCode]

export interface CliOutput {
  error: (message: string) => void
  write: (message: string) => void
}

export interface CliErrorBody {
  type: string
  message: string
  hint: string | null
  retryable: boolean
  details: Record<string, unknown> | null
}

export interface CliResult {
  code: CliExitCodeType
  data?: unknown
  /** Present only on failures. */
  error?: CliErrorBody
  message: string
  /** What text mode prints on stdout instead of `message`, such as a document's text. */
  content?: string
  /** A one-line note for stderr in text mode, such as how to read the next page. */
  notice?: string
  /** Text-mode table columns for listed items when `--fields` is not given; absent ones are skipped. */
  columns?: readonly string[]
  /** What text mode renders instead of `data`, such as data with a derived column; JSON output never uses it. */
  textData?: unknown
}

export type SessionCapability =
  | 'sessionMetadata'
  | 'sessionSearch'
  | 'sessionCurrent'
  | 'sessionData'
  | 'sessionMessages'
  | 'sessionPreparations'
  | 'analysisData'
  | 'screenshotExport'

export interface SessionDiscovery {
  apiVersion: 'v1'
  sessionApiVersion: 'v1'
  capabilities: Partial<Record<SessionCapability, boolean>> & Record<string, unknown>
}

export interface CredentialStore {
  clear: () => void
  read: () => { status: 'failed' | 'notFound' } | { status: 'found'; value: string }
  write: (credential: string) => void
}

export interface CliDependencies {
  apiFactory: (credential: string | null) => DocumentApiClient
  credentialStore: CredentialStore
  output: CliOutput
  resumeStore: ResumeStore
  /** Environment variables, such as EXTRABRAIN_OUTPUT; defaults to process.env. */
  env?: Readonly<Record<string, string | undefined>>
  /** Whether the ExtraBrain app process runs, checked after a refused connection; replaced in tests. */
  appProcess?: () => Promise<AppProcessState>
  /** Reads all of stdin, for `--input -`; replaced in tests. */
  stdin?: () => Promise<string>
  /** The platform for platform-specific hints; defaults to process.platform. */
  platform?: NodeJS.Platform
  /** Replaces the real self-update in tests. */
  update?: UpdateService
  /** Receives a summary of the finished run for usage data; the entry point sends it. */
  onRunComplete?: (record: CliRunRecord) => void
  /** Where `telemetry status` looks for the spool; replaced in tests. */
  telemetryStatusOptions?: { platform?: NodeJS.Platform; home?: string; now?: number }
}

/** A command that passed the command table: its words, positional arguments and flags. */
export interface ParsedArguments {
  /** The command's own words, such as `documents list`. */
  words: readonly string[]
  /** The command words followed by every positional argument, including those after `--`. */
  command: string[]
  flags: Map<string, string | true>
  json: boolean
  /** `--json` (true) or `--json=false` (false) as given; undefined when absent. */
  jsonFlag?: boolean
}
import type { DocumentApiClient } from './apiClient.service'
import type { CliRunRecord } from './telemetry.service'
import type { ResumeStore } from './resumeStore.service'
