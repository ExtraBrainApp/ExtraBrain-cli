import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'

const candidate = process.env.EXTRABRAIN_TEST_CLI
const bundle = inject('testBundle')

let server: Server
let port = 0

beforeAll(async () => {
  const documents = Array.from({ length: 5000 }, (_, index) => ({ id: `doc_${index}`, description: 'x'.repeat(2000) }))
  server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/.well-known/extrabrain') {
      response.end(JSON.stringify({ apiVersion: 'v1', available: true, capabilities: { documentMetadata: true } }))
    } else response.end(JSON.stringify({ documents }))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  port = address.port
})

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()))
})

describe('compiled CLI output pipe', () => {
  it('exits quietly when the reader closes stdout early', async () => {
    const args = ['--json', 'documents', 'list', '--limit', '200']
    const child = spawn(candidate ?? process.execPath, candidate ? args : [bundle, ...args], {
      env: { ...process.env, EXTRABRAIN_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    // Read a few bytes and close the pipe, as `| head -c 50` does.
    child.stdout.once('data', () => child.stdout.destroy())
    const code = await new Promise<number | null>((done) => child.on('close', done))
    expect(stderr).toBe('')
    expect(code).toBe(0)
  })
  it('keeps the usage exit code when stdout is closed before the CLI writes', async () => {
    const args = ['--json', 'documents', 'list', '--bogus']
    const child = spawn(candidate ?? process.execPath, candidate ? args : [bundle, ...args], {
      env: { ...process.env, EXTRABRAIN_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.stdout.destroy()
    const code = await new Promise<number | null>((done) => child.on('close', done))
    expect(stderr).toBe('')
    expect(code).toBe(2)
  })
})
