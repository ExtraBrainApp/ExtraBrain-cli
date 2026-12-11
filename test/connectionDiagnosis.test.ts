import { describe, expect, it, vi } from 'vitest'
import { CliApiError, FETCH_BLOCKED_PORTS, resolveApiOrigin, type DocumentApiClient } from '../src/apiClient.service'
import { detectAppProcess, type AppProcessState } from '../src/appProcess.service'
import { CliError } from '../src/cliError'
import { ResumeStore } from '../src/resumeStore.service'
import { runCli } from '../src/run.service'
import { CliExitCode, type CliDependencies } from '../src/types'

const refused = (origin = 'http://127.0.0.1:37373') => async () => {
  throw new CliApiError('CONNECTION_REFUSED', 'Could not connect to ExtraBrain.', null, { origin, networkCodes: ['ECONNREFUSED'] })
}

const run = async (
  appProcess: () => Promise<AppProcessState>,
  discovery: () => Promise<unknown> = refused()
): Promise<{ code: number; body: Record<string, any> }> => {
  const out: string[] = []
  const dependencies: CliDependencies = {
    apiFactory: () => ({ discovery, json: discovery }) as unknown as DocumentApiClient,
    credentialStore: { clear: vi.fn(), read: vi.fn(() => ({ status: 'notFound' as const })), write: vi.fn() },
    output: { write: (value) => out.push(value), error: vi.fn() },
    resumeStore: new ResumeStore('/tmp/extrabrain-diagnosis-test'),
    appProcess
  }
  const code = await runCli(['--json', 'capabilities'], dependencies)
  expect(out).toHaveLength(1)
  return { code, body: JSON.parse(out[0]!) }
}

describe('fix 10: a refused connection says whether the app is closed or CLI access is off', () => {
  it('reports APP_NOT_RUNNING when no app process exists', async () => {
    const { code, body } = await run(async () => 'notRunning')
    expect(code).toBe(CliExitCode.APP_NOT_RUNNING)
    expect(body.error).toMatchObject({ type: 'APP_NOT_RUNNING', hint: 'Open the ExtraBrain app.', retryable: false })
    expect(body.data).toMatchObject({ error: 'APP_NOT_RUNNING', details: { networkCodes: ['ECONNREFUSED'] } })
  })

  it('reports CLI_ACCESS_DISABLED when the app runs but nothing listens', async () => {
    const { code, body } = await run(async () => 'running')
    expect(code).toBe(CliExitCode.APP_NOT_RUNNING)
    expect(body.error).toMatchObject({ type: 'CLI_ACCESS_DISABLED', hint: 'Turn on CLI access in Settings > Agent Skills.', retryable: false })
  })

  it('mentions EXTRABRAIN_PORT for CLI_ACCESS_DISABLED only when a custom port is used', async () => {
    const { body } = await run(async () => 'running', refused('http://127.0.0.1:40000'))
    expect(body.error.hint).toBe('Turn on CLI access in Settings > Agent Skills. If EXTRABRAIN_PORT is set, check that it matches the app.')
  })

  it.each<[string, () => Promise<AppProcessState>]>([
    ['undecided', async () => 'unknown'],
    ['failing', async () => { throw new Error('probe failed') }]
  ])('keeps CONNECTION_REFUSED when the check is %s', async (_name, appProcess) => {
    const { code, body } = await run(appProcess)
    expect(code).toBe(CliExitCode.APP_NOT_RUNNING)
    expect(body.error.type).toBe('CONNECTION_REFUSED')
    expect(body.message).toContain('Could not connect to ExtraBrain')
  })

  it('checks the process only for a refused connection', async () => {
    const appProcess = vi.fn(async (): Promise<AppProcessState> => 'notRunning')
    const { body } = await run(appProcess, async () => { throw new CliApiError('CONNECTION_FAILED', 'Could not connect', null, { networkCodes: [] }) })
    expect(body.error.type).toBe('CONNECTION_FAILED')
    expect(appProcess).not.toHaveBeenCalled()
  })

  it('gives the discovery CLI_ACCESS_DISABLED the same hint without repeating it', async () => {
    const { body } = await run(async () => 'unknown', async () => { throw new CliApiError('CLI_ACCESS_DISABLED', 'CLI access is off in ExtraBrain.') })
    expect(body.error.hint).toBe('Turn on CLI access in Settings > Agent Skills.')
    expect(body.message).toBe('CLI access is off in ExtraBrain. Turn on CLI access in Settings > Agent Skills.')
  })
})

describe('detectAppProcess', () => {
  const probe = (result: { status: number | null; stdout?: string }) =>
    vi.fn(async () => ({ status: result.status, stdout: result.stdout ?? '' }))

  /** A probe that answers each command by its file name. */
  const probes = (answers: Record<string, { status: number | null; stdout?: string }>) =>
    vi.fn(async (file: string, args: string[]) => {
      const key = Object.keys(answers).find((name) => `${file} ${args.join(' ')}`.includes(name))
      const answer = key ? answers[key]! : { status: null }
      return { status: answer.status, stdout: answer.stdout ?? '' }
    })

  it('finds the release and dev builds on macOS by exact process name', async () => {
    const found = probe({ status: 0, stdout: '123 ExtraBrain\n' })
    await expect(detectAppProcess('darwin', found)).resolves.toBe('running')
    expect(found).toHaveBeenCalledWith('/usr/bin/pgrep', ['-lx', 'ExtraBrain|ExtraBrain Dev|Electron'])
    await expect(detectAppProcess('darwin', probe({ status: 0, stdout: '77 ExtraBrain Dev\n' }))).resolves.toBe('running')
    await expect(detectAppProcess('darwin', probe({ status: 1 }))).resolves.toBe('notRunning')
    await expect(detectAppProcess('darwin', probe({ status: 3 }))).resolves.toBe('unknown')
    await expect(detectAppProcess('darwin', probe({ status: null }))).resolves.toBe('unknown')
  })

  it('cannot rule out an unpackaged macOS app run by Electron', async () => {
    await expect(detectAppProcess('darwin', probe({ status: 0, stdout: '55 Electron\n' }))).resolves.toBe('unknown')
  })

  const STORE_ROW = '"extrabrain.exe (ExtraBrain)","4242","90.000 K","ExtraBrain.ExtraBrain_0.9.19.0_x64__72kmmjpsycy94"'
  const OTHER_APP_ROW = '"SearchHost.exe (CortanaUI)","10700","20.072 K","MicrosoftWindows.Client.CBS_1000.26100.506.0_x64__cw5n1h2txyewy"'
  const row = (image: string, pid: number) => `"${image}","${pid}","Console","1","90.000 K"`

  it('finds the Microsoft Store package with tasklist /apps, not the CLI that shares its image name', async () => {
    const found = probes({ '/apps': { status: 0, stdout: [OTHER_APP_ROW, STORE_ROW].join('\r\n') } })
    await expect(detectAppProcess('win32', found, { SystemRoot: 'C:\\Windows' }, 100)).resolves.toBe('running')
    expect(found).toHaveBeenCalledWith('C:\\Windows\\System32\\tasklist.exe', ['/apps', '/fo', 'csv', '/nh'])
  })

  it('reports notRunning on Windows only when no other extrabrain.exe or electron.exe runs', async () => {
    const alone = probes({
      '/apps': { status: 0, stdout: OTHER_APP_ROW },
      'eq extrabrain.exe': { status: 0, stdout: row('extrabrain.exe', 100) },
      'eq electron.exe': { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.' }
    })
    await expect(detectAppProcess('win32', alone, {}, 100)).resolves.toBe('notRunning')
    expect(alone).toHaveBeenCalledWith('C:\\Windows\\System32\\tasklist.exe', ['/fo', 'csv', '/nh', '/fi', 'imagename eq extrabrain.exe'])
    expect(alone).toHaveBeenCalledWith('C:\\Windows\\System32\\tasklist.exe', ['/fo', 'csv', '/nh', '/fi', 'imagename eq electron.exe'])
  })

  it.each([
    ['a non-Store app or another CLI call', row('extrabrain.exe', 200)],
    ['an unpackaged app', row('electron.exe', 300)],
    ['an image name in another case', row('ExtraBrain.exe', 400)]
  ])('returns unknown on Windows when %s may be running', async (_name, other) => {
    const found = probes({
      '/apps': { status: 0, stdout: OTHER_APP_ROW },
      'eq extrabrain.exe': { status: 0, stdout: [row('extrabrain.exe', 100), other].join('\r\n') },
      'eq electron.exe': { status: 0, stdout: '' }
    })
    await expect(detectAppProcess('win32', found, {}, 100)).resolves.toBe('unknown')
  })

  it('returns unknown on Windows when either listing fails', async () => {
    await expect(detectAppProcess('win32', probes({ '/apps': { status: 1 } }), {}, 100)).resolves.toBe('unknown')
    await expect(detectAppProcess('win32', probes({ '/apps': { status: 0, stdout: OTHER_APP_ROW } }), {}, 100)).resolves.toBe('unknown')
  })

  it('cannot decide on other platforms', async () => {
    const never = probe({ status: 0 })
    await expect(detectAppProcess('linux', never)).resolves.toBe('unknown')
    expect(never).not.toHaveBeenCalled()
  })
})

describe('EXTRABRAIN_PORT rejects ports that fetch blocks', () => {
  it('rejects a blocked port with INVALID_ENVIRONMENT', () => {
    const error = (() => { try { resolveApiOrigin('1') } catch (caught) { return caught } })() as CliError
    expect(error).toBeInstanceOf(CliError)
    expect(error.type).toBe('INVALID_ENVIRONMENT')
    expect(error.message).toBe('EXTRABRAIN_PORT 1 is a port that HTTP clients block; ExtraBrain never uses it')
    expect(resolveApiOrigin('37373')).toBe('http://127.0.0.1:37373')
  })

  it('matches the ports this runtime\'s fetch refuses', async () => {
    const refusedPorts: number[] = []
    for (const port of [...FETCH_BLOCKED_PORTS, 2, 80, 8080, 10081, 37373]) {
      try {
        await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) })
      } catch (error) {
        if ((error as { cause?: Error }).cause?.message === 'bad port') refusedPorts.push(port)
      }
    }
    expect(refusedPorts).toEqual([...FETCH_BLOCKED_PORTS])
  })
})
