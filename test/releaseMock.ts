import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type ReleasePlatform = 'darwin' | 'win32'

export const assetName = (tag: string, platform: ReleasePlatform, arch: string): string =>
  `extrabrain-${tag}-${platform}-${arch}.${platform === 'win32' ? 'zip' : 'tar.gz'}`

/**
 * Packs `payload` the way the release workflow does: `tar -czf` on macOS and
 * Compress-Archive on Windows. Other hosts build the zip with bsdtar.
 */
export const packRelease = async (payload: string | Buffer, platform: ReleasePlatform): Promise<Buffer> => {
  const directory = await mkdtemp(join(tmpdir(), 'extrabrain-release-pack-'))
  try {
    const name = platform === 'win32' ? 'extrabrain.exe' : 'extrabrain'
    const file = join(directory, name)
    if (typeof payload === 'string') await copyFile(payload, file)
    else await writeFile(file, payload, { mode: 0o755 })
    const archive = join(directory, platform === 'win32' ? 'release.zip' : 'release.tar.gz')
    const result = platform === 'win32' && process.platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -LiteralPath '${file}' -DestinationPath '${archive}'`])
      // Windows' own bsdtar: a GNU tar earlier on PATH would read C:\ paths as remote hosts.
      : spawnSync(process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar', platform === 'win32' ? ['-a', '-cf', archive, '-C', directory, name] : ['-czf', archive, '-C', directory, name])
    if (result.status !== 0) throw new Error(`Packing failed: ${result.stderr?.toString()}`)
    return await readFile(archive)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export interface ReleaseMock {
  base: string
  requests: string[]
  /** Publishes a release; `checksum` replaces the real SHA-256 in SHA256SUMS. */
  publish: (tag: string, platform: ReleasePlatform, arch: string, archive: Buffer, checksum?: string) => void
  latest: string | null
  /** Answers every request with this status instead, when set. */
  failWith: number | null
  close: () => Promise<void>
}

/** A local stand-in for GitHub releases: `/latest` redirects to `/tag/<tag>`, files live under `/download/<tag>/`. */
export const startReleaseMock = async (): Promise<ReleaseMock> => {
  const files = new Map<string, Buffer>()
  const sums = new Map<string, string[]>()
  const mock: ReleaseMock = {
    base: '',
    requests: [],
    latest: null,
    failWith: null,
    publish: (tag, platform, arch, archive, checksum) => {
      const name = assetName(tag, platform, arch)
      files.set(`/releases/download/${tag}/${name}`, archive)
      const lines = sums.get(tag) ?? []
      lines.push(`${checksum ?? createHash('sha256').update(archive).digest('hex')}  ${name}`)
      sums.set(tag, lines)
      files.set(`/releases/download/${tag}/SHA256SUMS`, Buffer.from(`${lines.join('\n')}\n`))
    },
    close: async () => {}
  }
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://mock').pathname
    mock.requests.push(path)
    if (mock.failWith) return response.writeHead(mock.failWith).end()
    if (path === '/releases/latest') {
      if (!mock.latest) return response.writeHead(302, { location: '/releases' }).end()
      return response.writeHead(302, { location: `/releases/tag/${mock.latest}` }).end()
    }
    const file = files.get(path)
    if (!file) return response.writeHead(404).end('Not Found')
    response.writeHead(200, { 'content-length': file.length }).end(file)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Mock address is invalid')
  mock.base = `http://127.0.0.1:${address.port}/releases`
  mock.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return mock
}
