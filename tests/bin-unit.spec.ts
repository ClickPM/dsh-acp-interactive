/** Unit coverage for launcher wiring that a child-process coverage collector cannot observe. */

import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  boot: vi.fn(),
  dispose: vi.fn(() => Promise.resolve()),
  environment: { values: new Map(), get: vi.fn() },
  installFailLoud: vi.fn(),
  loadLayeredEnv: vi.fn(),
  loadUserPatches: vi.fn(() => undefined),
  runDeepSeekApiKeySetup: vi.fn(() => Promise.resolve()),
  runT3InstallCli: vi.fn(() => 0),
  provide: vi.fn(),
  launchEnvironmentKey: Symbol('launch-environment'),
  /** Callbacks the launcher hands to stream.finished(process.stdin, ...). */
  stdinFinished: [] as Array<() => void>,
}))

vi.mock('@deepseek-ai/dsh-app-boot', () => ({
  boot: mocks.boot,
  installFailLoud: mocks.installFailLoud,
  loadLayeredEnv: mocks.loadLayeredEnv,
}))

vi.mock('../src/setup.js', () => ({
  loadUserPatches: mocks.loadUserPatches,
  runDeepSeekApiKeySetup: mocks.runDeepSeekApiKeySetup,
}))

vi.mock('../src/t3-install.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/t3-install.js')>()
  return {
    ...actual,
    runT3InstallCli: mocks.runT3InstallCli,
  }
})

vi.mock('node:stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:stream')>()
  return {
    ...actual,
    finished: (stream: unknown, callback: () => void) => {
      if (stream === process.stdin) mocks.stdinFinished.push(callback)
      else actual.finished(stream as NodeJS.ReadableStream, callback)
      return () => {}
    },
  }
})

vi.mock('@deepseek-ai/dsh-launch-environment', () => ({
  DSH_LAUNCH_ENVIRONMENT_KEY: mocks.launchEnvironmentKey,
}))

afterEach(() => {
  vi.restoreAllMocks()
})

it('boots the package config and disposes on both supported process signals', async () => {
  const listeners = new Map<string, () => void>()
  vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    listeners.set(String(event), listener as () => void)
    return process
  })
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  mocks.loadLayeredEnv.mockReturnValue(mocks.environment)
  mocks.boot.mockImplementation(async (_name, _configPath, _overlay, configureHost) => {
    const host = { provide: mocks.provide, fiber: { dispose: mocks.dispose } }
    configureHost(host)
    return host
  })

  await import('../src/bin.js')

  expect(mocks.installFailLoud).toHaveBeenCalledWith('dsh-acp-interactive')
  expect(mocks.loadLayeredEnv).toHaveBeenCalledWith('dsh-acp-interactive')
  expect(mocks.boot).toHaveBeenCalledWith(
    'dsh-acp-interactive',
    expect.stringMatching(/[\\/]config[\\/]cordis\.yml$/),
    undefined,
    expect.any(Function),
  )
  expect(mocks.provide).toHaveBeenCalledWith(mocks.launchEnvironmentKey, mocks.environment)

  listeners.get('SIGTERM')?.()
  await vi.waitFor(() => { expect(exit).toHaveBeenCalledWith(0) })
  listeners.get('SIGINT')?.()
  await vi.waitFor(() => { expect(exit).toHaveBeenCalledWith(130) })
  expect(mocks.dispose).toHaveBeenCalledTimes(2)

  // The client closing our stdin ends the process the same way.
  expect(mocks.stdinFinished).toHaveLength(1)
  exit.mockClear()
  mocks.stdinFinished[0]?.()
  await vi.waitFor(() => { expect(exit).toHaveBeenCalledWith(0) })
  expect(mocks.dispose).toHaveBeenCalledTimes(3)
})

it('runs --setup with explicit DSH_HOME and disposes without wiring ACP stdin shutdown', async () => {
  vi.resetModules()
  mocks.boot.mockReset()
  mocks.dispose.mockClear()
  mocks.provide.mockClear()
  mocks.loadUserPatches.mockClear()
  mocks.runDeepSeekApiKeySetup.mockClear()
  mocks.stdinFinished.length = 0
  const credentials = { describe: vi.fn(), set: vi.fn() }
  const originalArgv = process.argv
  process.argv = ['node', 'bin.js', '--setup']
  mocks.environment.get.mockReturnValue({ value: '/tmp/custom-dsh-home' })
  mocks.loadLayeredEnv.mockReturnValue(mocks.environment)
  mocks.boot.mockImplementation(async (_name, _configPath, _overlay, configureHost) => {
    const host = { provide: mocks.provide, credentials, fiber: { dispose: mocks.dispose } }
    configureHost(host)
    return host
  })
  try {
    await import('../src/bin.js')
    expect(mocks.loadUserPatches).toHaveBeenCalledWith('dsh-acp-interactive', '/tmp/custom-dsh-home')
    expect(mocks.boot).toHaveBeenCalledWith(
      'dsh-acp-interactive',
      expect.stringMatching(/[\\/]config[\\/]setup\.yml$/),
      undefined,
      expect.any(Function),
    )
    expect(mocks.runDeepSeekApiKeySetup).toHaveBeenCalledWith(credentials)
    expect(mocks.dispose).toHaveBeenCalledTimes(1)
    expect(mocks.stdinFinished).toHaveLength(0)
  } finally {
    process.argv = originalArgv
  }
})

it('handles --help and install-t3 in bin.ts without booting Cordis', async () => {
  vi.resetModules()
  mocks.boot.mockReset()
  mocks.runT3InstallCli.mockReset()
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const originalArgv = process.argv
  const originalExitCode = process.exitCode
  try {
    process.argv = ['node', 'bin.js', '--help']
    await import('../src/bin.js')
    expect(mocks.boot).not.toHaveBeenCalled()
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('dsh-acp-interactive install-t3'))

    vi.resetModules()
    mocks.runT3InstallCli.mockReturnValue(1)
    process.argv = ['node', 'bin.js', 'install-t3']
    await import('../src/bin.js')
    expect(mocks.boot).not.toHaveBeenCalled()
    expect(mocks.runT3InstallCli).toHaveBeenCalledWith(['install-t3'], expect.objectContaining({
      argv1: 'bin.js',
      execPath: process.execPath,
      themePath: expect.stringMatching(/[\\/]integrations[\\/]t3[\\/]dsh-clawd\.json$/),
    }))
    expect(process.exitCode).toBe(1)
  } finally {
    process.argv = originalArgv
    process.exitCode = originalExitCode
  }
})
