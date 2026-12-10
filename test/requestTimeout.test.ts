import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliApiError, DocumentApiClient, resolveRequestTimeouts } from '../src/apiClient.service'

/** A fetch that never answers until its signal aborts, like a hung app. */
const hangingFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
  })) as unknown as typeof fetch

const capture = async (promise: Promise<unknown>): Promise<CliApiError> => {
  try {
    await promise
  } catch (error) {
    return error as CliApiError
  }
  throw new Error('Expected the request to fail')
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('request timeouts', () => {
  it('uses about 30 s for JSON, longer for transfers, and 10 s for discovery by default', () => {
    expect(resolveRequestTimeouts(undefined)).toEqual({ discoveryMs: 10_000, jsonMs: 30_000, transferMs: 300_000 })
  })

  it('lets EXTRABRAIN_TIMEOUT_MS override every request timeout', () => {
    expect(resolveRequestTimeouts('1500')).toEqual({ discoveryMs: 1500, jsonMs: 1500, transferMs: 1500 })
  })

  it.each(['0', '-1', 'abc', '1.5'])('rejects an invalid EXTRABRAIN_TIMEOUT_MS %s', (value) => {
    expect(() => resolveRequestTimeouts(value)).toThrow(/EXTRABRAIN_TIMEOUT_MS/)
  })

  it('times out a hung read as a retryable REQUEST_TIMEOUT', async () => {
    vi.stubEnv('EXTRABRAIN_TIMEOUT_MS', '50')
    const client = new DocumentApiClient(null, 'http://127.0.0.1:1', hangingFetch)
    const error = await capture(client.json('/api/v1/documents'))
    expect(error).toBeInstanceOf(CliApiError)
    expect(error.code).toBe('REQUEST_TIMEOUT')
    expect(error.retryable).toBe(true)
  })

  it('times out a hung write as a non-retryable REQUEST_TIMEOUT', async () => {
    vi.stubEnv('EXTRABRAIN_TIMEOUT_MS', '50')
    const client = new DocumentApiClient(null, 'http://127.0.0.1:1', hangingFetch)
    const error = await capture(client.json('/api/v1/documents/doc', { method: 'DELETE' }))
    expect(error.code).toBe('REQUEST_TIMEOUT')
    expect(error.retryable).toBe(false)
  })

  it('times out a response body that stalls after its headers', async () => {
    vi.stubEnv('EXTRABRAIN_TIMEOUT_MS', '50')
    const stalledBody = ((_url: string | URL | Request, init?: RequestInit) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason))
        }
      })
      return Promise.resolve(new Response(body, { status: 200 }))
    }) as unknown as typeof fetch
    const client = new DocumentApiClient(null, 'http://127.0.0.1:1', stalledBody)
    const error = await capture(client.json('/api/v1/documents'))
    expect(error.code).toBe('REQUEST_TIMEOUT')
  })

  it('passes the app retryable flag through', async () => {
    const failing = (async () => new Response(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Boom', retryable: true } }), { status: 500 })) as unknown as typeof fetch
    const client = new DocumentApiClient(null, 'http://127.0.0.1:1', failing)
    const error = await capture(client.json('/api/v1/documents'))
    expect(error).toMatchObject({ code: 'INTERNAL_ERROR', retryable: true, status: 500 })
  })
})
