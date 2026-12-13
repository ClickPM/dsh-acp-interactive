import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cliUsageText,
  DEFAULT_T3_ACCENT_COLOR,
  DEFAULT_T3_DISPLAY_NAME,
  DEFAULT_T3_INSTANCE_ID,
  detectT3Installation,
  installIntoT3,
  isHelpInvocation,
  isT3InstallInvocation,
  parseT3InstallArgs,
  resolveT3Home,
  resolveT3LaunchCommand,
  runT3InstallCli,
  t3InstallUsageText,
} from '../src/t3-install.js'

const BIN_PATH = resolve('lib/bin.js')
const roots: string[] = []
const protectedDirs: string[] = []

function makeTempRoot(prefix = 'dsh-t3-install-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function makeOutput(): { output: { write(chunk: string): boolean }; text(): string } {
  const chunks: string[] = []
  return {
    output: {
      write(chunk: string) {
        chunks.push(chunk)
        return true
      },
    },
    text: () => chunks.join(''),
  }
}

function runBuiltCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', rejectRun)
    child.once('close', code => resolveRun({ code, stdout, stderr }))
  })
}

afterEach(() => {
  for (const dir of protectedDirs.splice(0)) {
    try { chmodSync(dir, 0o700) } catch { /* ignore */ }
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('T3 Code one-click installer', () => {
  it('recognizes install-t3 and help invocations and parses flags', () => {
    expect(isT3InstallInvocation(['install-t3'])).toBe(true)
    expect(isT3InstallInvocation(['--install-t3'])).toBe(true)
    expect(isT3InstallInvocation(['--t3-home', '/tmp/t3', '--install-t3'])).toBe(true)
    expect(isT3InstallInvocation(['--setup'])).toBe(false)
    expect(isT3InstallInvocation([])).toBe(false)

    expect(isHelpInvocation(['--help'])).toBe(true)
    expect(isHelpInvocation(['-h'])).toBe(true)
    expect(isHelpInvocation(['install-t3', '--help'])).toBe(false)
    expect(cliUsageText()).toContain('dsh-acp-interactive install-t3')
    expect(t3InstallUsageText()).toContain('--t3-home')

    expect(parseT3InstallArgs(['install-t3'])).toEqual({ help: false })
    expect(parseT3InstallArgs(['--install-t3', '-h'])).toEqual({ help: true })
    expect(parseT3InstallArgs([
      'install-t3',
      '--t3-home', '/tmp/custom-t3',
      '--instance-id=my_dsh-2',
      '--name', '  My DeepSeek  ',
    ])).toEqual({
      help: false,
      t3Home: '/tmp/custom-t3',
      instanceId: 'my_dsh-2',
      displayName: 'My DeepSeek',
    })
    expect(parseT3InstallArgs(['install-t3', '--base-dir=/tmp/base'])).toEqual({
      help: false,
      t3Home: '/tmp/base',
    })

    expect(() => parseT3InstallArgs(['install-t3', '--unknown'])).toThrow(/Unknown option/)
    expect(() => parseT3InstallArgs(['install-t3', '--t3-home'])).toThrow(/requires a value/)
    expect(() => parseT3InstallArgs(['install-t3', '--t3-home', '--help'])).toThrow(/requires a value/)
    expect(() => parseT3InstallArgs(['install-t3', '--t3-home='])).toThrow(/non-empty value/)
    expect(() => parseT3InstallArgs(['install-t3', '--instance-id', '9bad'])).toThrow(/Invalid --instance-id/)
    expect(() => parseT3InstallArgs(['install-t3', '--name', '   '])).toThrow(/must not be blank/)
  })

  it('resolves T3 home with explicit flag, T3CODE_HOME, tilde expansion, and default ~/.t3', () => {
    const home = makeTempRoot('dsh-t3-home-')
    expect(resolveT3Home({ homedir: home, env: {} })).toBe(join(home, '.t3'))
    expect(resolveT3Home({ homedir: home, env: { T3CODE_HOME: '~/custom-t3' } })).toBe(join(home, 'custom-t3'))
    expect(resolveT3Home({ homedir: home, env: { T3CODE_HOME: '~/ignored' }, t3Home: '~' })).toBe(resolve(home))
    expect(resolveT3Home({ homedir: home, env: {}, t3Home: join(home, 'explicit') })).toBe(join(home, 'explicit'))
    // Default options path falls back to os.homedir() without throwing.
    expect(resolveT3Home()).toBeTruthy()
  })

  it('detects T3 Code via userdata, runtime, CLI shim/symlink, and desktop app paths, and reports absent otherwise', () => {
    const root = makeTempRoot('dsh-t3-detect-')
    const home = join(root, 'home')
    const binDir = join(root, 'bin')
    const installBinDir = join(root, 'install-bin')
    mkdirSync(home, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    mkdirSync(installBinDir, { recursive: true })

    // 1. Not installed anywhere (isolated home, empty PATH, empty desktopAppPaths).
    const absent = detectT3Installation({
      homedir: home,
      env: { PATH: binDir },
      platform: 'linux',
      desktopAppPaths: [],
    })
    expect(absent).toEqual({
      installed: false,
      t3Home: join(home, '.t3'),
      settingsPath: join(home, '.t3', 'userdata', 'settings.json'),
    })

    // Unrelated t3 files/dirs/broken symlinks must NOT produce false positives.
    mkdirSync(join(binDir, 't3'))
    expect(detectT3Installation({ homedir: home, env: { PATH: binDir }, platform: 'linux', desktopAppPaths: [] }).installed).toBe(false)
    rmSync(join(binDir, 't3'), { recursive: true })

    writeFileSync(join(binDir, 't3'), '#!/bin/sh\necho unrelated\n')
    expect(detectT3Installation({ homedir: home, env: { PATH: binDir }, platform: 'linux', desktopAppPaths: [] }).installed).toBe(false)

    writeFileSync(join(binDir, 't3'), Buffer.alloc(70_000, 0x41))
    expect(detectT3Installation({ homedir: home, env: { PATH: binDir }, platform: 'linux', desktopAppPaths: [] }).installed).toBe(false)
    rmSync(join(binDir, 't3'))

    symlinkSync(join(root, 'missing-target'), join(binDir, 't3'))
    expect(detectT3Installation({ homedir: home, env: { PATH: binDir }, platform: 'linux', desktopAppPaths: [] }).installed).toBe(false)
    rmSync(join(binDir, 't3'))

    // 2. CLI shim script with T3 marker in T3CODE_INSTALL_BIN_DIR.
    const shimPath = join(installBinDir, 't3')
    writeFileSync(shimPath, '#!/bin/sh\n# Written by T3 Code\nexec /opt/t3 "$@"\n')
    const byShim = detectT3Installation({
      homedir: home,
      env: { PATH: '', T3CODE_INSTALL_BIN_DIR: installBinDir },
      platform: 'linux',
      desktopAppPaths: [],
    })
    expect(byShim).toMatchObject({ installed: true, detectedBy: shimPath })
    rmSync(shimPath)

    // 3. CLI symlink pointing into .t3/runtime (even when file is large binary).
    const runtimeTarget = join(root, '.t3', 'runtime', 'versions', '0.1.16', 't3')
    mkdirSync(join(root, '.t3', 'runtime', 'versions', '0.1.16'), { recursive: true })
    writeFileSync(runtimeTarget, Buffer.alloc(70_000, 0x42))
    const linkPath = join(binDir, 't3')
    symlinkSync(runtimeTarget, linkPath)
    const bySymlink = detectT3Installation({
      homedir: home,
      env: { PATH: binDir },
      platform: 'darwin',
      desktopAppPaths: [],
    })
    expect(bySymlink).toMatchObject({ installed: true, detectedBy: linkPath })
    rmSync(linkPath)

    // 4. Desktop app paths across darwin / win32 / linux (including defaultDesktopAppPaths branches).
    const fakeApp = join(root, 'T3 Code (Beta).app')
    mkdirSync(fakeApp)
    const byDesktop = detectT3Installation({
      homedir: home,
      env: {},
      platform: 'darwin',
      desktopAppPaths: [fakeApp],
    })
    expect(byDesktop).toMatchObject({ installed: true, detectedBy: fakeApp })

    // Exercise defaultDesktopAppPaths on darwin, win32 (LOCALAPPDATA + ProgramFiles + Path), and linux.
    const winLocalAppData = join(root, 'LocalAppData')
    const winProgramFiles = join(root, 'ProgramFiles')
    const winAppDir = join(winProgramFiles, 'T3 Code (Beta)')
    mkdirSync(winAppDir, { recursive: true })
    expect(detectT3Installation({
      homedir: home,
      env: { LOCALAPPDATA: winLocalAppData, ProgramFiles: winProgramFiles, Path: `${binDir};${installBinDir}` },
      platform: 'win32',
    })).toMatchObject({ installed: true, detectedBy: winAppDir })
    expect(detectT3Installation({
      homedir: home,
      env: {},
      platform: 'win32',
    }).installed).toBe(false)

    const linuxDesktopFile = join(home, '.local', 'share', 'applications', 't3-code.desktop')
    mkdirSync(join(home, '.local', 'share', 'applications'), { recursive: true })
    writeFileSync(linuxDesktopFile, '[Desktop Entry]\nName=T3 Code\n')
    expect(detectT3Installation({
      homedir: home,
      env: {},
      platform: 'linux',
    })).toMatchObject({ installed: true, detectedBy: linuxDesktopFile })

    // Darwin defaultDesktopAppPaths check using ~/Applications.
    const macAppDir = join(home, 'Applications', 'T3 Code.app')
    mkdirSync(macAppDir, { recursive: true })
    expect(detectT3Installation({
      homedir: home,
      env: {},
      platform: 'darwin',
    })).toMatchObject({ installed: true, detectedBy: macAppDir })

    // 5. T3 home runtime/userdata marker.
    const t3Home = join(home, '.t3')
    mkdirSync(join(t3Home, 'runtime'), { recursive: true })
    expect(detectT3Installation({
      homedir: home,
      env: {},
      platform: 'linux',
      desktopAppPaths: [],
    })).toMatchObject({ installed: true, detectedBy: join(t3Home, 'runtime') })

    // Default arguments path runs cleanly.
    expect(detectT3Installation().t3Home).toBeTruthy()
  })

  it('resolves stable POSIX, Windows node+bin.js, direct bin.js, and npx fallback launch commands', () => {
    const root = makeTempRoot('dsh-t3-launch-')
    const binDir = join(root, 'global-bin')
    const npxDir = join(root, '_npx', 'abc123', 'node_modules', '.bin')
    const npxLib = join(root, '_npx', 'abc123', 'node_modules', 'pkg', 'lib', 'bin.js')
    const localLib = join(root, 'pkg', 'lib', 'bin.js')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(npxDir, { recursive: true })
    mkdirSync(join(root, '_npx', 'abc123', 'node_modules', 'pkg', 'lib'), { recursive: true })
    mkdirSync(join(root, 'pkg', 'lib'), { recursive: true })

    writeFileSync(localLib, '#!/usr/bin/env node\n')
    chmodSync(localLib, 0o755)
    writeFileSync(npxLib, '#!/usr/bin/env node\n')
    chmodSync(npxLib, 0o755)

    const globalBin = join(binDir, DEFAULT_T3_INSTANCE_ID)
    writeFileSync(globalBin, '#!/usr/bin/env node\n')
    chmodSync(globalBin, 0o755)

    const npxBin = join(npxDir, DEFAULT_T3_INSTANCE_ID)
    writeFileSync(npxBin, '#!/usr/bin/env node\n')
    chmodSync(npxBin, 0o755)

    // 1. Windows always emits node.exe + [binPath].
    expect(resolveT3LaunchCommand({
      binPath: localLib,
      argv1: globalBin,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      env: {},
    })).toEqual({
      commandPath: 'C:\\Program Files\\nodejs\\node.exe',
      commandArgs: [resolve(localLib)],
      ephemeral: false,
    })
    expect(resolveT3LaunchCommand({
      binPath: npxLib,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      env: {},
    })).toEqual({
      commandPath: 'C:\\Program Files\\nodejs\\node.exe',
      commandArgs: [resolve(npxLib)],
      ephemeral: true,
    })

    // 2. POSIX global launcher via argv1 keeps the clean symlink path without commandArgs.
    expect(resolveT3LaunchCommand({
      binPath: localLib,
      argv1: globalBin,
      execPath: '/usr/local/bin/node',
      platform: 'darwin',
      env: {},
    })).toEqual({
      commandPath: resolve(globalBin),
      ephemeral: false,
    })

    // 3. POSIX invoked from _npx prefers a stable global launcher on PATH when present (skipping _npx entries & symlinks into _npx).
    const npxLinkDir = join(root, 'link-bin')
    mkdirSync(npxLinkDir)
    symlinkSync(npxLib, join(npxLinkDir, DEFAULT_T3_INSTANCE_ID))
    expect(resolveT3LaunchCommand({
      binPath: npxLib,
      argv1: npxBin,
      execPath: '/usr/local/bin/node',
      platform: 'linux',
      env: { PATH: [npxDir, npxLinkDir, binDir].join(delimiter) },
    })).toEqual({
      commandPath: resolve(globalBin),
      ephemeral: false,
    })

    // 4. POSIX invoked from _npx without any global launcher falls back to node + binPath with ephemeral: true.
    expect(resolveT3LaunchCommand({
      binPath: npxLib,
      argv1: npxBin,
      execPath: '/usr/local/bin/node',
      platform: 'linux',
      env: { PATH: npxDir },
    })).toEqual({
      commandPath: '/usr/local/bin/node',
      commandArgs: [resolve(npxLib)],
      ephemeral: true,
    })

    // 5. POSIX invoked directly via executable lib/bin.js (e.g. `node lib/bin.js install-t3`).
    expect(resolveT3LaunchCommand({
      binPath: localLib,
      argv1: localLib,
      execPath: '/usr/local/bin/node',
      platform: 'linux',
      env: {},
    })).toEqual({
      commandPath: resolve(localLib),
      ephemeral: false,
    })

    // 6. POSIX non-executable or absent binPath falls back to execPath + [binPath].
    const missingBin = join(root, 'pkg', 'lib', 'nonexistent.js')
    expect(resolveT3LaunchCommand({
      binPath: missingBin,
      execPath: '/usr/local/bin/node',
      platform: 'linux',
      env: {},
    })).toEqual({
      commandPath: '/usr/local/bin/node',
      commandArgs: [resolve(missingBin)],
      ephemeral: false,
    })

    // 7. Non-file directory with same name is rejected as executable.
    const dirNamedBin = join(root, 'dir-as-bin', DEFAULT_T3_INSTANCE_ID)
    mkdirSync(dirNamedBin, { recursive: true })
    expect(resolveT3LaunchCommand({
      binPath: localLib,
      argv1: dirNamedBin,
      execPath: '/usr/local/bin/node',
      platform: 'linux',
      env: {},
    })).toEqual({
      commandPath: resolve(localLib),
      ephemeral: false,
    })

    // 8. Default platform/env fallbacks work cleanly.
    expect(resolveT3LaunchCommand({ binPath: localLib, execPath: process.execPath }).commandPath).toBeTruthy()
  })

  it('installs and updates providerInstances atomically while preserving unrelated settings and user overrides', () => {
    const root = makeTempRoot('dsh-t3-write-')
    const home = join(root, 'home')
    const t3Home = join(home, '.t3')
    const userdata = join(t3Home, 'userdata')
    const settingsPath = join(userdata, 'settings.json')
    const fakeBin = join(root, 'bin', DEFAULT_T3_INSTANCE_ID)
    mkdirSync(join(root, 'bin'), { recursive: true })
    writeFileSync(fakeBin, '#!/usr/bin/env node\n')
    chmodSync(fakeBin, 0o755)

    // Not installed -> refuses without creating ~/.t3.
    const notInstalled = installIntoT3({
      homedir: home,
      env: {},
      platform: 'darwin',
      desktopAppPaths: [],
      binPath: fakeBin,
      argv1: fakeBin,
      execPath: process.execPath,
    })
    expect(notInstalled).toEqual({
      status: 't3-not-installed',
      t3Home,
      settingsPath,
    })
    expect(existsSync(t3Home)).toBe(false)

    // Installed via desktop app before first launch (no settings.json yet) -> creates userdata/settings.json.
    const fakeDesktopApp = join(root, 'T3 Code (Beta).app')
    mkdirSync(fakeDesktopApp)
    const first = installIntoT3({
      homedir: home,
      env: {},
      platform: 'win32',
      desktopAppPaths: [fakeDesktopApp],
      binPath: fakeBin,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
    })
    expect(first).toEqual({
      status: 'installed',
      t3Home,
      settingsPath,
      instanceId: DEFAULT_T3_INSTANCE_ID,
      displayName: DEFAULT_T3_DISPLAY_NAME,
      commandPath: 'C:\\Program Files\\nodejs\\node.exe',
      commandArgs: [resolve(fakeBin)],
      ephemeral: false,
    })
    const initialWritten = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    expect(initialWritten).toEqual({
      providerInstances: {
        [DEFAULT_T3_INSTANCE_ID]: {
          driver: 'acpRegistry',
          displayName: DEFAULT_T3_DISPLAY_NAME,
          accentColor: DEFAULT_T3_ACCENT_COLOR,
          enabled: true,
          config: {
            source: 'local',
            commandPath: 'C:\\Program Files\\nodejs\\node.exe',
            commandArgs: [resolve(fakeBin)],
          },
        },
      },
    })

    // Simulate existing unrelated settings + user customizations on the instance (environment, accentColor, authMethodId, customModels).
    writeFileSync(settingsPath, JSON.stringify({
      favorites: ['pi:gpt-6'],
      defaultTheme: 'custom-user-theme',
      providerInstances: {
        pi: { driver: 'pi', enabled: true },
        [DEFAULT_T3_INSTANCE_ID]: {
          driver: 'acpRegistry',
          displayName: 'My Custom DSH',
          accentColor: '#123456',
          usageAccess: 'allowed',
          environment: [{ name: 'DSH_HOME', value: '/custom/dsh', sensitive: false }],
          enabled: false,
          config: {
            source: 'local',
            commandPath: '/old/path',
            commandArgs: ['stale-arg'],
            authMethodId: 'deepseek-api-key',
          },
        },
      },
    }, null, 2))

    // Update on POSIX: drops stale commandArgs, re-enables, preserves custom displayName/accentColor/environment/authMethodId/other providers/theme.
    const updated = installIntoT3({
      homedir: home,
      env: {},
      platform: 'darwin',
      desktopAppPaths: [fakeDesktopApp],
      binPath: fakeBin,
      argv1: fakeBin,
      execPath: '/usr/local/bin/node',
    })
    expect(updated).toEqual({
      status: 'updated',
      t3Home,
      settingsPath,
      instanceId: DEFAULT_T3_INSTANCE_ID,
      displayName: 'My Custom DSH',
      commandPath: resolve(fakeBin),
      ephemeral: false,
    })
    const afterUpdate = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    expect(afterUpdate).toEqual({
      favorites: ['pi:gpt-6'],
      defaultTheme: 'custom-user-theme',
      providerInstances: {
        pi: { driver: 'pi', enabled: true },
        [DEFAULT_T3_INSTANCE_ID]: {
          driver: 'acpRegistry',
          displayName: 'My Custom DSH',
          accentColor: '#123456',
          usageAccess: 'allowed',
          environment: [{ name: 'DSH_HOME', value: '/custom/dsh', sensitive: false }],
          enabled: true,
          config: {
            source: 'local',
            commandPath: resolve(fakeBin),
            authMethodId: 'deepseek-api-key',
          },
        },
      },
    })

    // Existing entry with blank displayName/accentColor and non-object config falls back cleanly to defaults.
    writeFileSync(settingsPath, JSON.stringify({
      providerInstances: {
        [DEFAULT_T3_INSTANCE_ID]: {
          driver: 'acpRegistry',
          displayName: '   ',
          accentColor: '',
          config: 'invalid',
        },
      },
    }))
    const normalized = installIntoT3({
      homedir: home,
      env: {},
      platform: 'darwin',
      desktopAppPaths: [],
      binPath: fakeBin,
      argv1: fakeBin,
      execPath: '/usr/local/bin/node',
    })
    expect(normalized).toMatchObject({ status: 'updated', displayName: DEFAULT_T3_DISPLAY_NAME })
    const afterNormalize = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      providerInstances: Record<string, { accentColor: string; displayName: string; config: Record<string, unknown> }>
    }
    expect(afterNormalize.providerInstances[DEFAULT_T3_INSTANCE_ID]?.accentColor).toBe(DEFAULT_T3_ACCENT_COLOR)
  })

  it('fails loudly on malformed settings.json, non-object providerInstances, unreadable settings, or write errors', () => {
    const root = makeTempRoot('dsh-t3-errors-')
    const home = join(root, 'home')
    const t3Home = join(home, '.t3')
    const userdata = join(t3Home, 'userdata')
    const settingsPath = join(userdata, 'settings.json')
    mkdirSync(userdata, { recursive: true })

    const baseOpts = {
      homedir: home,
      env: {},
      platform: 'linux' as const,
      desktopAppPaths: [],
      binPath: BIN_PATH,
      execPath: process.execPath,
    }

    // Malformed JSON.
    writeFileSync(settingsPath, '{not json')
    expect(() => installIntoT3(baseOpts)).toThrow(/Could not parse/)

    // Non-object top-level JSON.
    writeFileSync(settingsPath, '[]')
    expect(() => installIntoT3(baseOpts)).toThrow(/top-level JSON object/)

    // Non-object providerInstances.
    writeFileSync(settingsPath, JSON.stringify({ providerInstances: ['bad'] }))
    expect(() => installIntoT3(baseOpts)).toThrow(/"providerInstances" must be a JSON object/)

    // Unreadable settingsPath (a directory where settings.json is expected -> EISDIR).
    rmSync(settingsPath)
    mkdirSync(settingsPath)
    expect(() => installIntoT3(baseOpts)).toThrow(/Could not read/)
    rmSync(settingsPath, { recursive: true })

    // Atomic write failure when destination directory is read-only (POSIX).
    if (process.platform !== 'win32') {
      chmodSync(userdata, 0o500)
      protectedDirs.push(userdata)
      expect(() => installIntoT3(baseOpts)).toThrow()
    }
  })

  it('runT3InstallCli handles help, parse errors, missing T3, ephemeral npx warning, update, and IO failures', () => {
    const root = makeTempRoot('dsh-t3-cli-')
    const home = join(root, 'home')
    const t3Home = join(home, '.t3')
    const npxLib = join(root, '_npx', '123', 'lib', 'bin.js')
    mkdirSync(join(root, '_npx', '123', 'lib'), { recursive: true })
    writeFileSync(npxLib, '#!/usr/bin/env node\n')

    // 1. --help (also exercises default process.stderr output sink).
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      expect(runT3InstallCli(['install-t3', '--help'], {
        binPath: BIN_PATH,
        execPath: process.execPath,
      })).toBe(0)
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('Usage: dsh-acp-interactive install-t3'))
    } finally {
      stderrSpy.mockRestore()
    }

    // 2. Invalid CLI arg
    const badArgOut = makeOutput()
    expect(runT3InstallCli(['install-t3', '--nope'], {
      binPath: BIN_PATH,
      execPath: process.execPath,
      output: badArgOut.output,
    })).toBe(1)
    expect(badArgOut.text()).toContain('Unknown option: --nope')

    // 3. T3 not installed
    const absentOut = makeOutput()
    expect(runT3InstallCli(['install-t3'], {
      homedir: home,
      env: {},
      platform: 'linux',
      desktopAppPaths: [],
      binPath: BIN_PATH,
      execPath: process.execPath,
      output: absentOut.output,
    })).toBe(1)
    expect(absentOut.text()).toContain('T3 Code is not installed on this machine.')
    expect(absentOut.text()).toContain('https://t3.codes')

    // 4. Installed from ephemeral npx cache (emits Args + Warning + theme hint).
    mkdirSync(join(t3Home, 'userdata'), { recursive: true })
    const npxOut = makeOutput()
    expect(runT3InstallCli(['install-t3', '--t3-home', t3Home, '--instance-id', 'dsh-alt', '--name', 'Alt DSH'], {
      homedir: home,
      env: {},
      platform: 'linux',
      desktopAppPaths: [],
      binPath: npxLib,
      execPath: '/usr/local/bin/node',
      themePath: '/path/to/dsh-clawd.json',
      output: npxOut.output,
    })).toBe(0)
    expect(npxOut.text()).toContain('Installed "Alt DSH" (dsh-alt) in T3 Code.')
    expect(npxOut.text()).toContain('Args:')
    expect(npxOut.text()).toContain('ephemeral npx cache')
    expect(npxOut.text()).toContain('/path/to/dsh-clawd.json')

    // 5. Update existing without args or themePath.
    const updateOut = makeOutput()
    expect(runT3InstallCli(['install-t3', '--t3-home', t3Home, '--instance-id', 'dsh-alt'], {
      homedir: home,
      env: {},
      platform: 'darwin',
      desktopAppPaths: [],
      binPath: BIN_PATH,
      execPath: process.execPath,
      output: updateOut.output,
    })).toBe(0)
    expect(updateOut.text()).toContain('Updated "Alt DSH" (dsh-alt) in T3 Code.')
    expect(updateOut.text()).not.toContain('Args:')
    expect(updateOut.text()).not.toContain('Optional theme')

    // 6. Malformed settings.json surfaces cleanly with exit code 1.
    writeFileSync(join(t3Home, 'userdata', 'settings.json'), '{broken')
    const errOut = makeOutput()
    expect(runT3InstallCli(['install-t3', '--t3-home', t3Home], {
      homedir: home,
      env: {},
      platform: 'linux',
      desktopAppPaths: [],
      binPath: BIN_PATH,
      execPath: process.execPath,
      output: errOut.output,
    })).toBe(1)
    expect(errOut.text()).toContain('dsh-acp-interactive install-t3 failed:')
  })

  it('built launcher: runs `lib/bin.js --help` and `lib/bin.js install-t3` with empty stdout and updates T3 settings', async () => {
    const root = makeTempRoot('dsh-t3-built-')
    const t3Home = join(root, '.t3')
    const userdata = join(t3Home, 'userdata')
    const settingsPath = join(userdata, 'settings.json')
    mkdirSync(userdata, { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({
      providerInstances: {
        pi: { driver: 'pi', enabled: true },
      },
    }, null, 2))

    const help = await runBuiltCli(['--help'], { ...process.env })
    expect(help.code).toBe(0)
    expect(help.stdout).toBe('')
    expect(help.stderr).toContain('dsh-acp-interactive install-t3')

    const installed = await runBuiltCli(['install-t3', '--t3-home', t3Home], {
      ...process.env,
      T3CODE_HOME: undefined,
    })
    expect(installed.code).toBe(0)
    expect(installed.stdout).toBe('')
    expect(installed.stderr).toContain('Installed "DeepSeek Harness" (dsh-acp-interactive) in T3 Code.')
    expect(installed.stderr).toContain('dsh-clawd.json')

    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      providerInstances: Record<string, {
        driver: string
        displayName?: string
        enabled?: boolean
        config?: { source?: string; commandPath?: string; commandArgs?: string[] }
      }>
    }
    expect(parsed.providerInstances.pi).toEqual({ driver: 'pi', enabled: true })
    expect(parsed.providerInstances['dsh-acp-interactive']).toMatchObject({
      driver: 'acpRegistry',
      displayName: 'DeepSeek Harness',
      accentColor: '#4D6BFE',
      enabled: true,
      config: {
        source: 'local',
        ...(process.platform === 'win32'
          ? { commandPath: process.execPath, commandArgs: [BIN_PATH] }
          : { commandPath: BIN_PATH }),
      },
    })

    // Built launcher rejects invalid flag without polluting stdout.
    const invalid = await runBuiltCli(['install-t3', '--bad-flag'], { ...process.env })
    expect(invalid.code).toBe(1)
    expect(invalid.stdout).toBe('')
    expect(invalid.stderr).toContain('Unknown option: --bad-flag')
  })
})
