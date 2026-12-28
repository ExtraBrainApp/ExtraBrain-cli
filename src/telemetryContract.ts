/**
 * The app's `cli_invocation` contract, mirrored from the ExtraBrain app
 * (`v2/src/shared/types/cliInvocationAnalytics.ts` and `docs/CLI_TELEMETRY_API.md`).
 * The app enforces these lists again and turns anything else into `unknown`, so a command or
 * flag added here must also be added to the app before it shows up by name.
 */

export const TELEMETRY_PATH = '/api/v1/telemetry/cli-invocations'
export const MAX_BATCH_EVENTS = 50
export const MAX_BODY_BYTES = 64 * 1024

export const CLI_COMMANDS = [
  'help', 'version', 'capabilities', 'update', 'pair', 'telemetry.status',
  'documents.import', 'documents.resume', 'documents.status', 'documents.groups', 'documents.list',
  'documents.text', 'documents.search', 'documents.export', 'documents.rename', 'documents.replace', 'documents.move', 'documents.delete',
  'documents.groups.delete',
  'sessions.list', 'sessions.search', 'sessions.current', 'sessions.get', 'sessions.transcripts',
  'sessions.screenshots', 'sessions.facts', 'sessions.topics', 'sessions.questions', 'sessions.chat-turns',
  'sessions.insights', 'sessions.messages', 'sessions.content', 'sessions.analyses.list', 'sessions.analyses.get',
  'sessions.analyses.export', 'sessions.export', 'sessions.screenshot.export',
  'sessions.prepare', 'sessions.preparations.list', 'sessions.preparations.discard',
  'profiles.list', 'profiles.get', 'profiles.selection', 'profiles.pin', 'profiles.auto', 'profiles.create',
  'profiles.update', 'profiles.delete', 'profiles.actions.list', 'profiles.actions.get',
  'profiles.actions.create', 'profiles.actions.update', 'profiles.actions.delete', 'profiles.actions.order',
  'unknown'
] as const

const PROFILE_SETTING_FLAGS = [
  'expand-window-on-analysis', 'analyze-on-region-capture', 'use-full-session-context',
  'auto-analyze-topics', 'auto-analyze-questions'
].flatMap((name) => [name, `no-${name}`, `reset-${name}`])

/** Flag names only, never values. */
export const CLI_FLAGS: readonly string[] = [
  'json', 'help', 'version', 'check', 'scope', 'group', 'group-id', 'recursive', 'dry-run', 'item', 'limit',
  'cursor', 'fields', 'generation', 'offset', 'max-chars', 'output', 'revision', 'since', 'until', 'snapshot',
  'representation', 'request-id', 'force-latest', 'input', 'input-file', 'enabled', 'disabled', 'name',
  'description', 'prompt', 'icon', 'at', 'profile', 'documents', 'no-documents', 'new-group', 'ungrouped',
  'allow-same-name', ...PROFILE_SETTING_FLAGS, 'unknown'
]

export const CLI_AGENT_HINTS = [
  'claude-code', 'codex', 'cursor', 'gemini-cli', 'copilot', 'opencode', 'aider', 'cline', 'windsurf',
  'goose', 'amp', 'orca', 'none', 'unknown'
] as const
export type AgentHint = (typeof CLI_AGENT_HINTS)[number]

export const CLI_ARCHES = ['x64', 'arm64', 'ia32', 'arm', 'unknown'] as const
export const CLI_SHELLS = ['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'nu', 'pwsh', 'powershell', 'cmd', 'none', 'unknown'] as const
export type CliShell = (typeof CLI_SHELLS)[number]
export type InstallChannel = 'install.sh' | 'install.ps1' | 'npm' | 'source' | 'unknown'

export type DurationBucket = '<100ms' | '100ms-1s' | '1-10s' | '>10s'
export type OutputBytesBucket = '0' | '<1k' | '1k-10k' | '10k-100k' | '100k-1m' | '>1m'

export const CLI_CALLER_PATTERN = /^(?:skill:[a-z0-9-]{1,64}|none|unknown)$/
export const CLI_ERROR_TYPE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/
export const CLI_MAX_FLAGS = 32
export const CLI_MAX_POSITIONALS = 10_000

/** One `cli_invocation` event as the CLI sends it and keeps it in the spool. */
export interface CliInvocationEvent {
  occurred_at: number
  exit_code: number
  spooled: boolean
  command: string
  flags: string[]
  positional_count: number
  error_type?: string
  duration_bucket: DurationBucket
  output_bytes_bucket: OutputBytesBucket
  json_mode: boolean
  stdout_tty: boolean
  app_reachable: boolean
  caller: string
  agent_hint: AgentHint
  'cli.version': string
  'cli.arch': (typeof CLI_ARCHES)[number]
  'cli.shell': CliShell
  'cli.install_channel': InstallChannel
}
