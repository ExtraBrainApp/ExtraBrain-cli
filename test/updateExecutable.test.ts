import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import manifest from '../package.json'
import { packRelease, startReleaseMock, type ReleasePlatform } from './releaseMock'

/**
 * Runs the packaged executable named by EXTRABRAIN_TEST_EXECUTABLE (CI on macOS and Windows) against a
 * local release mock. PATH is emptied, as in an SSH session or a trimmed agent environment, so the update
 * cannot depend on powershell.exe, sh or any other tool being found on PATH.
 */
const packaged = process.env.EXTRABRAIN_TEST_EXECUTABLE
const platform = process.platform as ReleasePlatform
const arch = process.arch
const name = platform === 'win32' ? 'extrabrain.exe' : 'extrabrain'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

const sha256 = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex')

const setup = async () => {
  const mock = await startReleaseMock()
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'extrabrain-packaged-update-')))
  cleanups.push(() => mock.close(), () => rm(directory, { recursive: true, force: true, maxRetries: 5 }))
  const bin = join(directory, 'bin')
  await mkdir(bin)
  const executable = join(bin, name)
  await copyFile(packaged!, executable)
  const env = (extra: Record<string, string> = {}) => ({
    ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' } : {}),
    HOME: directory,
    TMPDIR: directory,
    TEMP: directory,
    TMP: directory,
    PATH: '',
    EXTRABRAIN_RELEASE_BASE: mock.base,
    ...extra
  })
  // Asynchronous, so the release mock in this process keeps answering while the CLI runs.
  const run = (args: string[], extra: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(executable, args, { env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
      child.on('error', reject)
      child.on('close', (status) => resolve({ status, stdout, stderr }))
    })
  const publish = async (tag: string, payload: string | Buffer, checksum?: string) =>
    mock.publish(tag, platform, arch, await packRelease(payload, platform), checksum)
  return { mock, bin, executable, env, run, publish }
}

/** An executable whose --version differs from the CLI's: a shell script on macOS, Node itself on Windows. */
const otherExecutable = (): { payload: string | Buffer; version: string } => platform === 'win32'
  ? { payload: process.execPath, version: process.version }
  : { payload: Buffer.from('#!/bin/sh\necho 9.9.9\n'), version: '9.9.9' }

describe.skipIf(!packaged)('packaged executable update', () => {
  it('installs the latest release in place, with no tools on PATH, and reports the result', async () => {
    const state = await setup()
    const other = otherExecutable()
    await state.publish('v99.0.0', other.payload)
    state.mock.latest = 'v99.0.0'
    const result = await state.run(['--json', 'update'])
    expect(result, result.stdout).toMatchObject({ status: 0, stderr: '' })
    const body = JSON.parse(result.stdout)
    expect(body).toMatchObject({ code: 0, data: { from: manifest.version, to: '99.0.0', updated: true } })
    // The reported path is the replaced executable (compared by contents: Windows may report a short path).
    expect(await sha256(body.data.path)).toBe(await sha256(state.executable))
    expect(spawnSync(state.executable, ['--version'], { encoding: 'utf8' }).stdout.trim()).toBe(other.version)
  }, 120_000)

  it('moves the running Windows executable aside and removes it on the next start', async () => {
    const state = await setup()
    await state.publish('v0.0.1', packaged!)
    const result = await state.run(['--json', 'update'], { EXTRABRAIN_VERSION: 'v0.0.1' })
    expect(result, result.stdout).toMatchObject({ status: 0, stderr: '' })
    expect(JSON.parse(result.stdout).data).toMatchObject({ from: manifest.version, to: '0.0.1', updated: true })
    const sideFiles = (await readdir(state.bin)).filter((file) => file !== name)
    if (platform === 'win32') expect(sideFiles).toHaveLength(1)
    else expect(sideFiles).toEqual([])
    expect((await state.run(['--version'])).stdout.trim()).toBe(manifest.version)
    expect(await readdir(state.bin)).toEqual([name])
  }, 120_000)

  it('reports an available update with --check and changes nothing', async () => {
    const state = await setup()
    state.mock.latest = 'v99.0.0'
    const before = await sha256(state.executable)
    const result = await state.run(['--json', 'update', '--check'])
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout).data).toEqual({ current: manifest.version, latest: '99.0.0', updateAvailable: true })
    expect(state.mock.requests).toEqual(['/releases/latest'])
    expect(await sha256(state.executable)).toBe(before)
  }, 120_000)

  it('fails on a checksum mismatch without replacing the executable', async () => {
    const state = await setup()
    await state.publish('v99.0.0', otherExecutable().payload, '0'.repeat(64))
    const before = await sha256(state.executable)
    const result = await state.run(['--json', 'update'], { EXTRABRAIN_VERSION: 'v99.0.0' })
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({ code: 1, error: { type: 'UPDATE_CHECKSUM_MISMATCH' } })
    expect(await sha256(state.executable)).toBe(before)
    expect(await readdir(state.bin)).toEqual([name])
  }, 120_000)

  it('fails with exit 9 for a version that does not exist', async () => {
    const state = await setup()
    const result = await state.run(['--json', 'update'], { EXTRABRAIN_VERSION: 'v9.9.9' })
    expect(result.status).toBe(9)
    expect(JSON.parse(result.stdout)).toMatchObject({ code: 9, error: { type: 'UPDATE_VERSION_NOT_FOUND' } })
    expect(result.stderr).toBe('')
  }, 120_000)

  it('finishes the update with its own exit code when stdout is already closed', async () => {
    const state = await setup()
    const other = otherExecutable()
    await state.publish('v99.0.0', other.payload)
    const child = spawn(state.executable, ['--json', 'update'], { env: state.env({ EXTRABRAIN_VERSION: 'v99.0.0' }), stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.destroy()
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
    expect(stderr).toBe('')
    expect(code).toBe(0)
    expect(spawnSync(state.executable, ['--version'], { encoding: 'utf8' }).stdout.trim()).toBe(other.version)
  }, 120_000)
})
