import { CliExitCode, type CliExitCodeType } from './types'

export interface CliErrorOptions {
  details?: Record<string, unknown>
  exitCode?: CliExitCodeType
  hint?: string
  retryable?: boolean
}

/**
 * An error the CLI itself detects, such as bad arguments or a local file problem. It carries
 * its own error type and exit code; errors from the app arrive as CliApiError instead.
 */
export class CliError extends Error {
  readonly details?: Record<string, unknown>
  readonly exitCode: CliExitCodeType
  readonly hint?: string
  readonly retryable: boolean

  constructor(readonly type: string, message: string, options: CliErrorOptions = {}) {
    super(message)
    this.name = 'CliError'
    this.details = options.details
    this.exitCode = options.exitCode ?? CliExitCode.USAGE
    this.hint = options.hint
    this.retryable = options.retryable ?? false
  }
}

/** A usage error (exit 2) that the caller fixes by changing the command. */
export const usageError = (
  type: string,
  message: string,
  options: Omit<CliErrorOptions, 'exitCode'> = {}
): CliError => new CliError(type, message, options)

/** Throws a generic usage error for a semantic argument problem. */
export const invalidValue = (message: string, details?: Record<string, unknown>): never => {
  throw usageError('INVALID_VALUE', message, details ? { details } : {})
}
