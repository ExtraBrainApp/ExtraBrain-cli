import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentApiClient } from '../src/apiClient.service'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode, type CliDependencies } from '../src/types'

const DISCOVERY = {
  apiVersion: 'v1',
  profileApiVersion: 'v1',
  available: true,
  capabilities: { documentMetadata: true, profileRead: true, profileWrite: true, profileSelection: true, profileActions: true }
}

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

const harness = (overrides: Partial<CliDependencies> = {}, payload: Record<string, unknown> = { revision: 1 }) => {
  const out: string[] = []
  const err: string[] = []
  const json = vi.fn(async (_path: string, _init?: RequestInit) => payload)
  const dependencies: CliDependencies = {
    apiFactory: () => ({ discovery: async () => DISCOVERY, json }) as unknown as DocumentApiClient,
    credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
    output: { write: (value) => out.push(value), error: (value) => err.push(value) },
    resumeStore: new ResumeStore('/tmp/extrabrain-powershell-test'),
    ...overrides
  }
  return { dependencies, json, out, err }
}

const sentBody = (json: ReturnType<typeof harness>['json']): unknown => JSON.parse(String(json.mock.calls.at(-1)![1]!.body))

describe('fix 9: JSON output survives any console code page', () => {
  it('escapes every non-ASCII character in --json output', async () => {
    const text = 'ünï 日本語 😀'
    const h = harness({}, { documents: [{ id: 'doc', title: text }], nextCursor: null })
    await expect(runCli(['--json', 'documents', 'list'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(h.out).toHaveLength(1)
    expect(h.out[0]).toMatch(/^[\x00-\x7f]*$/)
    expect(h.out[0]).toContain('\\u00fcn\\u00ef \\u65e5\\u672c\\u8a9e \\ud83d\\ude00')
    expect(JSON.parse(h.out[0]!).data.documents[0].title).toBe(text)
  })

  it('leaves text mode as UTF-8', async () => {
    const h = harness({}, { documents: [{ id: 'doc', title: 'ünï' }], nextCursor: null })
    await expect(runCli(['documents', 'list'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(h.out.join('\n')).toContain('ünï')
  })
})

describe('fix 9: profile JSON input without shell quoting', () => {
  const input = { name: 'Résumé "R"', description: 'D', prompt: 'P' }

  it('reads --input - from stdin', async () => {
    const stdin = vi.fn(async () => JSON.stringify(input))
    const h = harness({ stdin })
    await expect(runCli(['--json', 'profiles', 'create', '--input', '-'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(stdin).toHaveBeenCalledOnce()
    expect(sentBody(h.json)).toMatchObject({ profile: input })
  })

  it('accepts a UTF-8 byte order mark from stdin and from --input-file', async () => {
    const h = harness({ stdin: async () => `﻿${JSON.stringify(input)}` })
    await expect(runCli(['--json', 'profiles', 'create', '--input', '-'], h.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(sentBody(h.json)).toMatchObject({ profile: input })

    const directory = await mkdtemp(join(tmpdir(), 'extrabrain-input-'))
    directories.push(directory)
    const file = join(directory, 'profile.json')
    await writeFile(file, `﻿${JSON.stringify(input)}`)
    const h2 = harness()
    await expect(runCli(['--json', 'profiles', 'create', '--input-file', file], h2.dependencies)).resolves.toBe(CliExitCode.SUCCESS)
    expect(sentBody(h2.json)).toMatchObject({ profile: input })
  })

  it('reports empty stdin as a usage error before contacting the app', async () => {
    const h = harness({ stdin: async () => '' })
    await expect(runCli(['--json', 'profiles', 'create', '--input', '-'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(JSON.parse(h.out[0]!).error).toMatchObject({ type: 'INVALID_VALUE', message: 'input must contain valid JSON' })
    expect(h.json).not.toHaveBeenCalled()
  })

  it('on Windows, explains PowerShell 5.1 quote stripping when --input is not JSON', async () => {
    const h = harness({ platform: 'win32' })
    await expect(runCli(['--json', 'profiles', 'create', '--input', '{name:R,description:D,prompt:P}'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(JSON.parse(h.out[0]!).error).toMatchObject({
      type: 'INVALID_VALUE',
      hint: 'PowerShell 5.1 strips embedded quotes; use --input-file <path> or --input -.'
    })
  })

  it('keeps the usual usage hint on other platforms', async () => {
    const h = harness({ platform: 'darwin' })
    await expect(runCli(['--json', 'profiles', 'create', '--input', '{name:R}'], h.dependencies)).resolves.toBe(CliExitCode.USAGE)
    expect(JSON.parse(h.out[0]!).error.hint).not.toContain('PowerShell')
  })
})
