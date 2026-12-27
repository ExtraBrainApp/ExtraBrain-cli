import { createReadStream } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { CliError, usageError } from './cliError'
import { collectNetworkCodes, describeConnectionFailure, REQUEST_TIMEOUT_MESSAGE } from './connectionError.service'

/**
 * Ports that `fetch` refuses to connect to (the WHATWG "bad port" list). Without this check
 * they fail as CONNECTION_FAILED with no network code.
 */
export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080
])

const PORT_HINT = 'Unset EXTRABRAIN_PORT to use the default port 37373, or set it to the port ExtraBrain uses.'

export const resolveApiOrigin = (port = process.env.EXTRABRAIN_PORT): string => {
  if (port === undefined || port === '') return 'http://127.0.0.1:37373'
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    throw usageError('INVALID_ENVIRONMENT', 'EXTRABRAIN_PORT must be a number from 1 to 65535', { hint: PORT_HINT })
  }
  if (FETCH_BLOCKED_PORTS.has(Number(port))) {
    throw usageError('INVALID_ENVIRONMENT', `EXTRABRAIN_PORT ${port} is a port that HTTP clients block; ExtraBrain never uses it`, { hint: PORT_HINT })
  }
  return `http://127.0.0.1:${port}`
}

export interface RequestTimeouts {
  discoveryMs: number
  jsonMs: number
  /** Uploads, original exports and screenshot downloads. */
  transferMs: number
}

/** Default request timeouts; EXTRABRAIN_TIMEOUT_MS replaces all of them. */
export const resolveRequestTimeouts = (value = process.env.EXTRABRAIN_TIMEOUT_MS): RequestTimeouts => {
  if (value === undefined || value === '') return { discoveryMs: 10_000, jsonMs: 30_000, transferMs: 300_000 }
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw usageError('INVALID_ENVIRONMENT', 'EXTRABRAIN_TIMEOUT_MS must be a whole number of milliseconds greater than 0', { hint: 'Unset EXTRABRAIN_TIMEOUT_MS to use the default timeouts.' })
  }
  const timeout = Number(value)
  return { discoveryMs: timeout, jsonMs: timeout, transferMs: timeout }
}

type TimeoutKind = keyof RequestTimeouts

const isReadMethod = (method: string | undefined): boolean => !method || method === 'GET' || method === 'HEAD'

interface ApiErrorBody {
  error?: {
    code?: string
    details?: Record<string, unknown>
    message?: string
    retryable?: boolean
  }
}

export class CliApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number | null = null,
    readonly details?: Record<string, unknown>,
    /** Whether repeating the same request may succeed, as reported by the app or the CLI. */
    readonly retryable = false
  ) {
    super(message)
    this.name = 'CliApiError'
  }
}

const parseResponse = async (response: Response): Promise<unknown> => {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new CliApiError('INVALID_RESPONSE', 'ExtraBrain returned an invalid response')
  }
}

const isStructuredConflict = (
  response: Response,
  payload: unknown
): payload is Record<string, unknown> & { status: string } =>
  response.status === 409 &&
  Boolean(payload) &&
  typeof payload === 'object' &&
  !Array.isArray(payload) &&
  typeof (payload as { status?: unknown }).status === 'string'

const toFailedResponseError = async (response: Response): Promise<CliApiError> => {
  const parsed = await parseResponse(response)
  if (isStructuredConflict(response, parsed)) {
    const { status } = parsed
    return new CliApiError(
      status.toUpperCase(),
      `Import item was not accepted: ${status}`,
      response.status,
      parsed as Record<string, unknown>
    )
  }
  const payload = parsed as ApiErrorBody | null
  return new CliApiError(
    payload?.error?.code ?? `HTTP_${response.status}`,
    payload?.error?.message ?? `ExtraBrain request failed (${response.status})`,
    response.status,
    payload?.error?.details,
    payload?.error?.retryable === true
  )
}

export class DocumentApiClient {
  private readonly timeouts = resolveRequestTimeouts()

  constructor(
    private readonly credential: string | null,
    private readonly origin = resolveApiOrigin(),
    private readonly request: typeof fetch = fetch
  ) {}

  /** Maps a transport failure (timeout, refused connection) to a CliApiError. */
  private transportError(error: unknown, method: string | undefined): CliApiError {
    if (error instanceof CliApiError) return error
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      return new CliApiError('REQUEST_TIMEOUT', REQUEST_TIMEOUT_MESSAGE, null, { method: method ?? 'GET' }, isReadMethod(method))
    }
    const networkCodes = collectNetworkCodes(error)
    const { code, message } = describeConnectionFailure(networkCodes)
    const retryable = code === 'REQUEST_TIMEOUT' && isReadMethod(method)
    return new CliApiError(code, message, null, { origin: this.origin, networkCodes }, retryable)
  }

  /**
   * Sends one request with a timeout that also covers reading the body, then lets `read`
   * consume the response while the timeout still applies.
   */
  private async exchange<T>(
    path: string,
    init: RequestInit,
    timeout: TimeoutKind,
    read: (response: Response) => Promise<T>,
    authenticated = false
  ): Promise<T> {
    const headers = new Headers(init.headers)
    if (!headers.has('accept')) headers.set('accept', 'application/json')
    if (authenticated) {
      if (!this.credential) throw new CliApiError('PAIRING_REQUIRED', 'Pair the CLI first')
      headers.set('authorization', `Bearer ${this.credential}`)
    }
    let response: Response
    try {
      response = await this.request(`${this.origin}${path}`, {
        ...init,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeouts[timeout])
      })
    } catch (error) {
      throw this.transportError(error, init.method)
    }
    try {
      if (!response.ok) throw await toFailedResponseError(response)
      return await read(response)
    } catch (error) {
      // Reading the body can still time out or lose the connection; other errors are the reader's own.
      const timedOut = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
      const disconnected = error instanceof TypeError && (error.message === 'terminated' || collectNetworkCodes(error).length > 0)
      throw timedOut || disconnected ? this.transportError(error, init.method) : error
    }
  }

  async json(
    path: string,
    init: RequestInit = {},
    authenticated = false
  ): Promise<Record<string, unknown>> {
    return this.jsonWithTimeout(path, init, 'jsonMs', authenticated)
  }

  private async jsonWithTimeout(
    path: string,
    init: RequestInit,
    timeout: TimeoutKind,
    authenticated = false
  ): Promise<Record<string, unknown>> {
    const payload = await this.exchange(path, init, timeout, parseResponse, authenticated)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new CliApiError('INVALID_RESPONSE', 'ExtraBrain returned an invalid response')
    }
    return payload as Record<string, unknown>
  }

  async discovery(): Promise<Record<string, unknown>> {
    const result = await this.jsonWithTimeout('/.well-known/extrabrain', {}, 'discoveryMs')
    if (result.apiVersion === 'v1' && result.available === false) {
      throw new CliApiError('CLI_ACCESS_DISABLED', 'CLI access is off in ExtraBrain.')
    }
    return result
  }

  /** Downloads one screenshot and hands its response to `consume` while the timeout applies. */
  sessionAsset<T>(
    sessionId: string,
    screenshotId: string,
    representation: string,
    snapshot: string,
    consume: (response: Response) => Promise<T>
  ): Promise<T> {
    const query = new URLSearchParams({ representation, snapshot })
    return this.exchange(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/screenshots/${encodeURIComponent(screenshotId)}/image?${query}`,
      { method: 'GET', headers: { accept: 'image/*' } },
      'transferMs',
      consume
    )
  }

  pair(input: {
    clientName: string
    clientVersion: string
    scopes: readonly string[]
  }): Promise<Record<string, unknown>> {
    return this.json(
      '/api/v1/pairing/requests',
      {
        body: JSON.stringify(input),
        headers: { 'content-type': 'application/json' },
        method: 'POST'
      },
      false
    )
  }

  async upload(itemId: string, path: string, size: number): Promise<Record<string, unknown>> {
    return this.jsonWithTimeout(`/api/v1/document-imports/items/${encodeURIComponent(itemId)}/content`, {
      body: createReadStream(path) as unknown as BodyInit,
      duplex: 'half',
      headers: {
        'content-length': String(size),
        'content-type': 'application/octet-stream'
      },
      method: 'PUT'
    } as RequestInit & { duplex: 'half' }, 'transferMs')
  }

  /** Sends a new version of a document's file; the document keeps its ID. */
  async replaceDocument(
    documentId: string,
    file: { fileName: string; path: string; size: number },
    headers: Record<string, string>
  ): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ fileName: file.fileName })
    return this.jsonWithTimeout(`/api/v1/documents/${encodeURIComponent(documentId)}/content?${query}`, {
      body: createReadStream(file.path) as unknown as BodyInit,
      duplex: 'half',
      headers: { ...headers, 'content-length': String(file.size), 'content-type': 'application/octet-stream' },
      method: 'PUT'
    } as RequestInit & { duplex: 'half' }, 'transferMs')
  }

  async exportOriginal(documentId: string, outputPath: string): Promise<void> {
    const bytes = await this.exchange(
      `/api/v1/documents/${encodeURIComponent(documentId)}/original`,
      { method: 'GET' },
      'transferMs',
      async (response) => Buffer.from(await response.arrayBuffer())
    )
    try {
      await writeFile(outputPath, bytes, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new CliError('DESTINATION_EXISTS', `Destination already exists: ${outputPath}`, { hint: 'Choose a new --output path; export never overwrites a file.' })
      }
      throw error
    }
  }
}
