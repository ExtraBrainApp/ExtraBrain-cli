import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliError } from '../src/cliError'
import { CliExitCode } from '../src/types'
import { checkForUpdate, installUpdate, resolveUpdateContext, type UpdateContext } from '../src/update'
import { packRelease, startReleaseMock, type ReleaseMock, type ReleasePlatform } from './releaseMock'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

const setup = async (platform: ReleasePlatform, overrides: Partial<UpdateContext> = {}) => {
  const mock = await startReleaseMock()
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-update-'))
  cleanups.push(() => mock.close(), () => rm(directory, { recursive: true, force: true }))
  const bin = join(directory, 'bin')
  await mkdir(bin)
  const executable = join(bin, platform === 'win32' ? 'extrabrain.exe' : 'extrabrain')
  await writeFile(executable, 'installed 0.1.11', { mode: 0o755 })
  const context: UpdateContext = {
    currentVersion: '0.1.11',
    executablePath: executable,
    platform,
    arch: 'x64',
    releaseBase: mock.base,
    pinnedVersion: null,
    ...overrides
  }
  const release = async (tag: string, contents: string, checksum?: string) =>
    mock.publish(tag, platform, 'x64', await packRelease(Buffer.from(contents), platform), checksum)
  return { mock, bin, executable, context, release }
}

const rejection = async (promise: Promise<unknown>): Promise<CliError> => {
  const error = await promise.then(() => undefined, (failure: unknown) => failure)
  expect(error).toBeInstanceOf(CliError)
  return error as CliError
}

const leftovers = async (bin: string) => (await readdir(bin)).filter((name) => name.startsWith('.extrabrain'))

describe.each(['darwin', 'win32'] as const)('in-process update for %s releases', (platform) => {
  it('installs a newer latest release in place and reports from, to and updated', async () => {
    const state = await setup(platform)
    await state.release('v0.1.12', 'new 0.1.12')
    state.mock.latest = 'v0.1.12'
    await expect(installUpdate(state.context)).resolves.toEqual({ from: '0.1.11', to: '0.1.12', updated: true, path: state.executable })
    expect(await readFile(state.executable, 'utf8')).toBe('new 0.1.12')
    // On the Windows path the replaced file can be deleted at once because it is not running here.
    expect(await leftovers(state.bin)).toEqual([])
  })

  it('does not download anything when already on the latest release', async () => {
    const state = await setup(platform)
    state.mock.latest = 'v0.1.11'
    await expect(installUpdate(state.context)).resolves.toMatchObject({ from: '0.1.11', to: '0.1.11', updated: false })
    expect(state.mock.requests).toEqual(['/releases/latest'])
    expect(await readFile(state.executable, 'utf8')).toBe('installed 0.1.11')
  })

  it('installs a pinned older release', async () => {
    const state = await setup(platform, { pinnedVersion: 'v0.1.10' })
    await state.release('v0.1.10', 'old 0.1.10')
    await expect(installUpdate(state.context)).resolves.toMatchObject({ from: '0.1.11', to: '0.1.10', updated: true })
    expect(await readFile(state.executable, 'utf8')).toBe('old 0.1.10')
  })

  it('fails with exit 9 for a version that does not exist', async () => {
    const state = await setup(platform, { pinnedVersion: 'v9.9.9' })
    const error = await rejection(installUpdate(state.context))
    expect(error).toMatchObject({ type: 'UPDATE_VERSION_NOT_FOUND', exitCode: CliExitCode.NOT_FOUND })
    expect(await readFile(state.executable, 'utf8')).toBe('installed 0.1.11')
  })

  it('fails with exit 9 when the release has no build for this platform', async () => {
    const state = await setup(platform, { pinnedVersion: 'v0.1.12', arch: 'arm64' })
    await state.release('v0.1.12', 'x64 only')
    const error = await rejection(installUpdate(state.context))
    expect(error).toMatchObject({ type: 'UPDATE_VERSION_NOT_FOUND', exitCode: CliExitCode.NOT_FOUND })
  })

  it('refuses an archive that does not match SHA256SUMS and keeps the executable', async () => {
    const state = await setup(platform, { pinnedVersion: 'v0.1.12' })
    await state.release('v0.1.12', 'tampered', '0'.repeat(64))
    const error = await rejection(installUpdate(state.context))
    expect(error).toMatchObject({ type: 'UPDATE_CHECKSUM_MISMATCH', exitCode: CliExitCode.FAILURE, retryable: false })
    expect(await readFile(state.executable, 'utf8')).toBe('installed 0.1.11')
    expect(await leftovers(state.bin)).toEqual([])
  })

  it('reports a server failure as a retryable download failure', async () => {
    const state = await setup(platform, { pinnedVersion: 'v0.1.12' })
    state.mock.failWith = 503
    const error = await rejection(installUpdate(state.context))
    expect(error).toMatchObject({ type: 'UPDATE_DOWNLOAD_FAILED', exitCode: CliExitCode.FAILURE, retryable: true })
  })

  it('reports an unreachable release server as a retryable download failure', async () => {
    const state = await setup(platform, { pinnedVersion: 'v0.1.12' })
    await state.mock.close()
    const error = await rejection(installUpdate(state.context))
    expect(error).toMatchObject({ type: 'UPDATE_DOWNLOAD_FAILED', retryable: true })
    expect(error.message).toContain('ECONNREFUSED')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a folder it cannot write as a permission error', async () => {
    const state = await setup(platform, { pinnedVersion: 'v0.1.12' })
    await state.release('v0.1.12', 'new')
    await chmod(state.bin, 0o555)
    try {
      const error = await rejection(installUpdate(state.context))
      expect(error).toMatchObject({ type: 'UPDATE_PERMISSION_DENIED', exitCode: CliExitCode.FAILURE })
      expect(await readFile(state.executable, 'utf8')).toBe('installed 0.1.11')
    } finally {
      await chmod(state.bin, 0o755)
    }
  })

  it('check reports current, latest and whether an update is available without changing anything', async () => {
    const state = await setup(platform)
    state.mock.latest = 'v0.2.0'
    await expect(checkForUpdate(state.context)).resolves.toEqual({ current: '0.1.11', latest: '0.2.0', updateAvailable: true })
    state.mock.latest = 'v0.1.11'
    await expect(checkForUpdate(state.context)).resolves.toEqual({ current: '0.1.11', latest: '0.1.11', updateAvailable: false })
    expect(state.mock.requests).toEqual(['/releases/latest', '/releases/latest'])
    expect(await readFile(state.executable, 'utf8')).toBe('installed 0.1.11')
  })

  it('fails with exit 9 when there is no latest release', async () => {
    const state = await setup(platform)
    const error = await rejection(checkForUpdate(state.context))
    expect(error).toMatchObject({ type: 'UPDATE_VERSION_NOT_FOUND', exitCode: CliExitCode.NOT_FOUND })
  })
})

describe('update context', () => {
  it('rejects a malformed EXTRABRAIN_VERSION as a usage error', () => {
    expect(() => resolveUpdateContext({ EXTRABRAIN_VERSION: '0.1.12' })).toThrow(expect.objectContaining({ type: 'INVALID_ENVIRONMENT', exitCode: 2 }))
  })

  it('rejects a release base that is not http or https', () => {
    expect(() => resolveUpdateContext({ EXTRABRAIN_RELEASE_BASE: 'file:///tmp/releases' })).toThrow(expect.objectContaining({ type: 'INVALID_ENVIRONMENT' }))
  })

  it('uses the GitHub releases and the latest release by default', () => {
    expect(resolveUpdateContext({})).toMatchObject({ releaseBase: 'https://github.com/ExtraBrainApp/ExtraBrain-cli/releases', pinnedVersion: null })
  })

  it('refuses to update when not running as the installed executable', async () => {
    const error = await rejection(installUpdate({ ...resolveUpdateContext({ EXTRABRAIN_VERSION: 'v0.1.12' }), executablePath: null }))
    expect(error).toMatchObject({ type: 'UPDATE_UNSUPPORTED', exitCode: CliExitCode.FAILURE })
  })
})
