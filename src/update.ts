import { createHash, randomBytes } from 'node:crypto'
import { readdirSync, unlinkSync } from 'node:fs'
import { chmod, chown, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isSea } from 'node:sea'
import { crc32, gunzipSync, inflateRawSync } from 'node:zlib'
import { CliError, usageError } from './cliError'
import { CliExitCode, type CliExitCodeType } from './types'
import { CLI_VERSION } from './version'

/**
 * Self-update runs inside this process from start to finish: resolve the release, download the
 * archive for this platform, check it against the release's SHA256SUMS, and swap the executable.
 * Nothing is handed to a background script, so the exit code and JSON report what really happened.
 */

const DEFAULT_RELEASE_BASE = 'https://github.com/ExtraBrainApp/ExtraBrain-cli/releases'
const METADATA_TIMEOUT_MS = 30_000
const ARCHIVE_TIMEOUT_MS = 600_000
/** Windows cannot delete a running executable, so the replaced one is renamed to this prefix and removed on a later start. */
const REPLACED_PREFIX = '.extrabrain-replaced-'
const STAGING_PREFIX = '.extrabrain-update-'
const RELEASE_TAG = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/
const REINSTALL_HINT = 'Run the install one-liner from https://github.com/ExtraBrainApp/ExtraBrain-cli#install to reinstall.'

export interface UpdateCheck {
  current: string
  latest: string
  updateAvailable: boolean
}

export interface UpdateResult {
  from: string
  to: string
  updated: boolean
  path: string
}

export interface UpdateService {
  check: () => Promise<UpdateCheck>
  install: () => Promise<UpdateResult>
}

export interface UpdateContext {
  currentVersion: string
  /** The installed executable to replace, or null when the CLI is not running as one. */
  executablePath: string | null
  platform: NodeJS.Platform
  arch: string
  releaseBase: string
  /** A release tag such as v0.1.12 that replaces the latest release, from EXTRABRAIN_VERSION. */
  pinnedVersion: string | null
}

const failure = (
  type: string,
  message: string,
  options: { exitCode?: CliExitCodeType; hint?: string; retryable?: boolean; details?: Record<string, unknown> } = {}
): CliError => new CliError(type, message, { exitCode: CliExitCode.FAILURE, ...options })

export const resolveUpdateContext = (env: NodeJS.ProcessEnv = process.env): UpdateContext => {
  const pinned = env.EXTRABRAIN_VERSION || null
  if (pinned && !RELEASE_TAG.test(pinned)) {
    throw usageError('INVALID_ENVIRONMENT', 'EXTRABRAIN_VERSION must be a release tag such as v0.1.12', { hint: 'Unset EXTRABRAIN_VERSION to use the latest release.' })
  }
  const base = env.EXTRABRAIN_RELEASE_BASE || DEFAULT_RELEASE_BASE
  if (!/^https?:\/\/[^/]/.test(base)) {
    throw usageError('INVALID_ENVIRONMENT', 'EXTRABRAIN_RELEASE_BASE must be an http or https URL', { hint: 'Unset EXTRABRAIN_RELEASE_BASE to use the GitHub releases.' })
  }
  return {
    currentVersion: CLI_VERSION,
    executablePath: isSea() ? process.execPath : null,
    platform: process.platform,
    arch: process.arch,
    releaseBase: base.replace(/\/+$/, ''),
    pinnedVersion: pinned
  }
}

const parseVersion = (version: string): number[] => version.replace(/^v/, '').split('.').map(Number)

const isNewer = (candidate: string, current: string): boolean => {
  const [a, b] = [parseVersion(candidate), parseVersion(current)]
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return (a[index] ?? 0) > (b[index] ?? 0)
  }
  return false
}

/** A pinned version is installed whenever it differs; the latest release only when it is newer. */
const shouldInstall = (context: UpdateContext, tag: string): boolean => {
  const target = tag.slice(1)
  return context.pinnedVersion ? target !== context.currentVersion : isNewer(target, context.currentVersion)
}

const describeNetworkError = (error: unknown): string => {
  if ((error as Error | null)?.name === 'TimeoutError') return 'the request timed out'
  const cause = (error as { cause?: { code?: string; message?: string } } | null)?.cause
  return cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error))
}

const downloadFailed = (url: string, reason: string, retryable: boolean): CliError =>
  failure('UPDATE_DOWNLOAD_FAILED', `Could not download ${url}: ${reason}`, {
    retryable,
    hint: retryable ? 'Check the internet connection and retry.' : `Retry later. ${REINSTALL_HINT}`,
    details: { url }
  })

const request = async (url: string, timeoutMs: number, redirect: RequestRedirect = 'follow'): Promise<Response> => {
  try {
    return await fetch(url, { redirect, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    throw downloadFailed(url, describeNetworkError(error), true)
  }
}

/** Downloads a release file. Returns null when the server answers 404. */
const download = async (url: string, timeoutMs: number): Promise<Buffer | null> => {
  const response = await request(url, timeoutMs)
  if (response.status === 404) return null
  if (!response.ok) throw downloadFailed(url, `HTTP ${response.status}`, response.status >= 500 || response.status === 429)
  try {
    return Buffer.from(await response.arrayBuffer())
  } catch (error) {
    throw downloadFailed(url, describeNetworkError(error), true)
  }
}

/** `<base>/latest` redirects to `<base>/tag/<version>` on GitHub and on the test mocks. */
const resolveLatestTag = async (releaseBase: string): Promise<string> => {
  const url = `${releaseBase}/latest`
  const response = await request(url, METADATA_TIMEOUT_MS, 'manual')
  await response.body?.cancel()
  const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : response.url
  const tag = location ? new URL(location, url).pathname.split('/').filter(Boolean).at(-1) : undefined
  if (tag && RELEASE_TAG.test(tag)) return tag
  if (response.status >= 500 || response.status === 429) throw downloadFailed(url, `HTTP ${response.status}`, true)
  throw failure('UPDATE_VERSION_NOT_FOUND', `Could not find the latest CLI release at ${url}`, {
    exitCode: CliExitCode.NOT_FOUND,
    hint: 'Set EXTRABRAIN_VERSION to a release tag, or retry later.',
    details: { url }
  })
}

const targetTag = (context: UpdateContext): Promise<string> =>
  context.pinnedVersion ? Promise.resolve(context.pinnedVersion) : resolveLatestTag(context.releaseBase)

const assetName = (context: UpdateContext, tag: string): string => {
  if (context.platform === 'darwin') return `extrabrain-${tag}-darwin-${context.arch}.tar.gz`
  if (context.platform === 'win32') return `extrabrain-${tag}-win32-${context.arch}.zip`
  throw failure('UPDATE_UNSUPPORTED', `Self-update is not available on ${context.platform}`)
}

const unsupportedArchive = (message: string): CliError =>
  failure('UPDATE_INVALID_ARCHIVE', message, { hint: `Retry later. ${REINSTALL_HINT}` })

const nullTerminated = (bytes: Buffer): string => {
  const end = bytes.indexOf(0)
  return bytes.toString('utf8', 0, end === -1 ? bytes.length : end)
}

const paxPath = (data: Buffer): string | undefined => {
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    const length = Number.parseInt(data.toString('utf8', offset, space), 10)
    if (space === -1 || !Number.isFinite(length) || length <= 0) return undefined
    const record = data.toString('utf8', space + 1, offset + length - 1)
    if (record.startsWith('path=')) return record.slice('path='.length)
    offset += length
  }
  return undefined
}

/** Returns one regular file from an uncompressed tar archive (ustar, pax and GNU long names). */
export const extractFromTar = (tar: Buffer, wanted: string): Buffer => {
  let offset = 0
  let longName: string | undefined
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const size = Number.parseInt(nullTerminated(header.subarray(124, 136)).trim() || '0', 8)
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) throw unsupportedArchive('The release archive is truncated or invalid')
    const type = String.fromCharCode(header[156])
    const data = tar.subarray(offset + 512, offset + 512 + size)
    const prefix = header.toString('latin1', 257, 262) === 'ustar' ? nullTerminated(header.subarray(345, 500)) : ''
    const name = longName ?? [prefix, nullTerminated(header.subarray(0, 100))].filter(Boolean).join('/')
    longName = undefined
    if (type === 'x') longName = paxPath(data)
    else if (type === 'L') longName = nullTerminated(data)
    else if ((type === '0' || type === '\0') && name.replace(/^\.\//, '') === wanted) return Buffer.from(data)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  throw unsupportedArchive(`The release archive does not contain ${wanted}`)
}

/** Returns one file from a zip archive, read through its central directory. */
export const extractFromZip = (zip: Buffer, wanted: string): Buffer => {
  const invalid = () => unsupportedArchive('The release archive is truncated or invalid')
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end === -1 || end + 22 > zip.length) throw invalid()
  const count = zip.readUInt16LE(end + 10)
  let entry = zip.readUInt32LE(end + 16)
  for (let index = 0; index < count; index += 1) {
    if (entry + 46 > zip.length || zip.readUInt32LE(entry) !== 0x02014b50) throw invalid()
    const nameLength = zip.readUInt16LE(entry + 28)
    const name = zip.toString('utf8', entry + 46, entry + 46 + nameLength).replaceAll('\\', '/')
    if (name === wanted) {
      const flags = zip.readUInt16LE(entry + 8)
      const method = zip.readUInt16LE(entry + 10)
      const checksum = zip.readUInt32LE(entry + 16)
      const compressedSize = zip.readUInt32LE(entry + 20)
      const size = zip.readUInt32LE(entry + 24)
      const local = zip.readUInt32LE(entry + 42)
      if (flags & 1) throw unsupportedArchive('The release archive is encrypted')
      if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw invalid()
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
      if (start + compressedSize > zip.length) throw invalid()
      const raw = zip.subarray(start, start + compressedSize)
      let contents: Buffer
      if (method === 0) contents = Buffer.from(raw)
      else if (method === 8) {
        try {
          contents = inflateRawSync(raw)
        } catch {
          throw invalid()
        }
      } else throw unsupportedArchive(`The release archive uses unsupported compression method ${method}`)
      if (contents.length !== size || crc32(contents) !== checksum) throw invalid()
      return contents
    }
    entry += 46 + nameLength + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32)
  }
  throw unsupportedArchive(`The release archive does not contain ${wanted}`)
}

const extractExecutable = (context: UpdateContext, archive: Buffer): Buffer => {
  if (context.platform === 'win32') return extractFromZip(archive, 'extrabrain.exe')
  let tar: Buffer
  try {
    tar = gunzipSync(archive)
  } catch {
    throw unsupportedArchive('The release archive is not a valid gzip file')
  }
  return extractFromTar(tar, 'extrabrain')
}

const isPermissionError = (error: unknown): boolean =>
  ['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes((error as NodeJS.ErrnoException | null)?.code ?? '')

const writeFailed = (context: UpdateContext, path: string, error: unknown): CliError => {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const reason = error instanceof Error ? error.message : String(error)
  if (!isPermissionError(error)) {
    return failure('UPDATE_INSTALL_FAILED', `Could not replace ${path}: ${reason}`, { hint: REINSTALL_HINT, details: { path, code: code ?? null } })
  }
  return failure('UPDATE_PERMISSION_DENIED', `No permission to replace ${path} (${code})`, {
    hint: context.platform === 'win32'
      ? 'Close other programs that are running extrabrain.exe and retry, or rerun the install one-liner.'
      : `Run \`sudo ${path} update\` if an administrator installed it, or rerun the install one-liner.`,
    details: { path, code: code ?? null }
  })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Renames on Windows, retrying for a few seconds while another process (usually antivirus scanning
 * the new executable) briefly holds the file open.
 */
const renameWithRetry = async (from: string, to: string): Promise<void> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rename(from, to)
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await sleep(250)
    }
  }
}

/**
 * Puts `binary` at `target`. macOS renames a staged copy over the target, which is atomic.
 * Windows cannot overwrite a running executable but can rename it, so the running file moves
 * aside first and is deleted on a later start.
 */
const replaceExecutable = async (context: UpdateContext, target: string, binary: Buffer): Promise<void> => {
  const directory = dirname(target)
  const suffix = randomBytes(8).toString('hex')
  const staging = join(directory, `${STAGING_PREFIX}${suffix}${context.platform === 'win32' ? '.exe' : ''}`)
  try {
    await writeFile(staging, binary, { flag: 'wx', mode: 0o755 })
    if (context.platform === 'win32') {
      const replaced = join(directory, `${REPLACED_PREFIX}${suffix}.exe`)
      await renameWithRetry(target, replaced)
      try {
        await renameWithRetry(staging, target)
      } catch (error) {
        await renameWithRetry(replaced, target).catch(() => undefined)
        throw error
      }
      await unlink(replaced).catch(() => undefined)
    } else {
      // Keep the installed file's mode and, where allowed (such as under sudo), its owner.
      const current = await stat(target).catch(() => null)
      await chmod(staging, current ? current.mode & 0o777 : 0o755)
      if (current) await chown(staging, current.uid, current.gid).catch(() => undefined)
      await rename(staging, target)
    }
  } catch (error) {
    throw writeFailed(context, target, error)
  } finally {
    await rm(staging, { force: true }).catch(() => undefined)
  }
}

export const checkForUpdate = async (context: UpdateContext): Promise<UpdateCheck> => {
  const tag = await targetTag(context)
  return { current: context.currentVersion, latest: tag.slice(1), updateAvailable: shouldInstall(context, tag) }
}

export const installUpdate = async (context: UpdateContext): Promise<UpdateResult> => {
  const target = context.executablePath
  if (!target) {
    throw failure('UPDATE_UNSUPPORTED', 'Only the installed extrabrain executable can update itself', { hint: REINSTALL_HINT })
  }
  const tag = await targetTag(context)
  const result = (updated: boolean): UpdateResult => ({ from: context.currentVersion, to: tag.slice(1), updated, path: target })
  if (!shouldInstall(context, tag)) return result(false)
  const asset = assetName(context, tag)
  const releaseUrl = `${context.releaseBase}/download/${tag}`
  const sums = await download(`${releaseUrl}/SHA256SUMS`, METADATA_TIMEOUT_MS)
  if (!sums) {
    throw failure('UPDATE_VERSION_NOT_FOUND', `CLI release ${tag} does not exist`, {
      exitCode: CliExitCode.NOT_FOUND,
      hint: 'Check the tag at https://github.com/ExtraBrainApp/ExtraBrain-cli/releases, or unset EXTRABRAIN_VERSION to use the latest release.',
      details: { version: tag }
    })
  }
  const expected = sums.toString('utf8').split(/\r?\n/)
    .map((line) => /^([a-fA-F0-9]{64}) [ *](.+)$/.exec(line.trim()))
    .find((match) => match?.[2] === asset)?.[1].toLowerCase()
  const archive = expected ? await download(`${releaseUrl}/${asset}`, ARCHIVE_TIMEOUT_MS) : null
  if (!expected || !archive) {
    throw failure('UPDATE_VERSION_NOT_FOUND', `CLI release ${tag} has no build named ${asset}`, {
      exitCode: CliExitCode.NOT_FOUND,
      hint: 'Choose another release with EXTRABRAIN_VERSION, or unset it to use the latest release.',
      details: { version: tag, asset }
    })
  }
  const actual = createHash('sha256').update(archive).digest('hex')
  if (actual !== expected) {
    throw failure('UPDATE_CHECKSUM_MISMATCH', `Release checksum mismatch for ${asset}`, {
      hint: `The download was corrupted or changed. Nothing was replaced. Retry later; if it keeps failing, report it at https://github.com/ExtraBrainApp/ExtraBrain-cli/issues.`,
      details: { asset, expected, actual }
    })
  }
  await replaceExecutable(context, target, extractExecutable(context, archive))
  return result(true)
}

/** Deletes executables that earlier Windows updates moved aside. Errors are ignored: a still-running copy is removed next time. */
export const removeReplacedExecutables = (executablePath: string = process.execPath): void => {
  if (process.platform !== 'win32' || !isSea()) return
  const directory = dirname(executablePath)
  try {
    for (const name of readdirSync(directory)) {
      if (name.startsWith(REPLACED_PREFIX) && name.endsWith('.exe') && name !== basename(executablePath)) {
        try {
          unlinkSync(join(directory, name))
        } catch {
          // Another process may still be running it.
        }
      }
    }
  } catch {
    // The folder may be unreadable; this cleanup is best effort.
  }
}

export const updateService: UpdateService = {
  check: () => checkForUpdate(resolveUpdateContext()),
  install: () => installUpdate(resolveUpdateContext())
}
