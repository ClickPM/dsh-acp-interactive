/**
 * One-command registration of `dsh-acp-interactive` into a local T3 Code
 * installation (`$T3CODE_HOME/userdata/settings.json`).
 *
 * Refuses to fabricate a T3 data directory when T3 Code is not installed on the
 * machine, preserves unrelated T3 settings and provider customizations, writes
 * `settings.json` atomically, and leaves the user's active T3 theme untouched.
 * @module dsh-acp-interactive/t3-install
 */

import { randomBytes } from 'node:crypto'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir as osHomedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'

/** Default T3 provider instance id; matches Registry id and DSH Clawd icon scoping. */
export const DEFAULT_T3_INSTANCE_ID = 'dsh-acp-interactive'
/** Default display name written when creating a new T3 provider instance. */
export const DEFAULT_T3_DISPLAY_NAME = 'DeepSeek Harness'
/** Default accent color written when creating a new T3 provider instance. */
export const DEFAULT_T3_ACCENT_COLOR = '#4D6BFE'

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const NPX_CACHE_PATTERN = /[\\/]_npx[\\/]/
const T3_CLI_MARKER = /T3 Code|T3CODE_|[\\/]\.t3[\\/]runtime[\\/]/i
const MAX_SHIM_INSPECT_BYTES = 65_536

/** Options controlling T3 Code installation detection. */
export interface T3DetectOptions {
  readonly t3Home?: string | undefined
  readonly env?: NodeJS.ProcessEnv
  readonly homedir?: string
  readonly platform?: NodeJS.Platform
  /** Override standard desktop app probe paths (used by tests to isolate from the host). */
  readonly desktopAppPaths?: readonly string[]
}

/** Result of probing whether T3 Code is installed on this machine. */
export type T3DetectionResult =
  | {
    readonly installed: true
    readonly t3Home: string
    readonly settingsPath: string
    readonly detectedBy: string
  }
  | {
    readonly installed: false
    readonly t3Home: string
    readonly settingsPath: string
  }

/** Inputs used to determine the `commandPath` / `commandArgs` T3 should launch. */
export interface T3LaunchCommandOptions {
  readonly binPath: string
  readonly argv1?: string | undefined
  readonly execPath: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
}

/** Resolved T3 `acpRegistry` local command configuration. */
export interface T3LaunchCommand {
  readonly commandPath: string
  readonly commandArgs?: readonly string[]
  readonly ephemeral: boolean
}

/** Options for {@link installIntoT3}. */
export interface T3InstallOptions extends T3DetectOptions, T3LaunchCommandOptions {
  readonly instanceId?: string
  readonly displayName?: string
}

/** Structured outcome of {@link installIntoT3}. */
export type T3InstallResult =
  | {
    readonly status: 't3-not-installed'
    readonly t3Home: string
    readonly settingsPath: string
  }
  | {
    readonly status: 'installed' | 'updated'
    readonly t3Home: string
    readonly settingsPath: string
    readonly instanceId: string
    readonly displayName: string
    readonly commandPath: string
    readonly commandArgs?: readonly string[]
    readonly ephemeral: boolean
  }

/** Parsed flags for `dsh-acp-interactive install-t3`. */
export interface ParsedT3InstallArgs {
  readonly help: boolean
  readonly t3Home?: string
  readonly instanceId?: string
  readonly displayName?: string
}

/** Writable output sink for CLI status and diagnostic text (never stdout). */
export interface T3InstallCliOptions extends T3LaunchCommandOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly homedir?: string
  readonly desktopAppPaths?: readonly string[]
  readonly themePath?: string
  readonly output?: Pick<NodeJS.WritableStream, 'write'>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function expandHome(input: string, home: string): string {
  if (input === '~') return home
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(home, input.slice(2))
  return input
}

function isEphemeralNpxPath(filePath: string): boolean {
  return NPX_CACHE_PATTERN.test(filePath)
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function isT3CliCandidate(filePath: string): boolean {
  try {
    const stats = statSync(filePath)
    if (!stats.isFile()) return false
    if (T3_CLI_MARKER.test(realpathSync(filePath))) return true
    if (stats.size <= MAX_SHIM_INSPECT_BYTES) {
      return T3_CLI_MARKER.test(readFileSync(filePath, 'utf8'))
    }
    return false
  } catch {
    return false
  }
}

function defaultDesktopAppPaths(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/T3 Code.app',
      '/Applications/T3 Code (Beta).app',
      join(home, 'Applications', 'T3 Code.app'),
      join(home, 'Applications', 'T3 Code (Beta).app'),
    ]
  }
  if (platform === 'win32') {
    const candidates: string[] = []
    if (env.LOCALAPPDATA) {
      candidates.push(
        join(env.LOCALAPPDATA, 'Programs', 'T3 Code'),
        join(env.LOCALAPPDATA, 'Programs', 'T3 Code (Beta)'),
        join(env.LOCALAPPDATA, 'Programs', 't3-code'),
      )
    }
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES
    if (programFiles) {
      candidates.push(
        join(programFiles, 'T3 Code'),
        join(programFiles, 'T3 Code (Beta)'),
      )
    }
    return candidates
  }
  return [
    join(home, '.local', 'share', 'applications', 't3-code.desktop'),
    '/usr/share/applications/t3-code.desktop',
  ]
}

function pathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? (platform === 'win32' ? env.Path : undefined)
  if (!raw) return []
  return raw.split(platform === 'win32' ? ';' : delimiter).filter(entry => entry.length > 0)
}

function findGlobalPosixLauncher(env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of pathEntries(env, 'linux')) {
    const candidate = join(dir, DEFAULT_T3_INSTANCE_ID)
    if (isEphemeralNpxPath(candidate) || !isExecutableFile(candidate)) continue
    if (isEphemeralNpxPath(realpathSync(candidate))) continue
    return resolve(candidate)
  }
  return undefined
}

/**
 * Whether CLI arguments invoke the T3 Code installation command.
 * @param args - arguments after `node <script>` (`process.argv.slice(2)`).
 */
export function isT3InstallInvocation(args: readonly string[]): boolean {
  return args[0] === 'install-t3' || args.includes('--install-t3')
}

/**
 * Whether CLI arguments request general usage help.
 * @param args - arguments after `node <script>` (`process.argv.slice(2)`).
 */
export function isHelpInvocation(args: readonly string[]): boolean {
  return args.length === 1 && (args[0] === '--help' || args[0] === '-h')
}

/** General CLI usage summary (written to stderr so stdout stays reserved for ACP). */
export function cliUsageText(): string {
  return [
    'Usage:',
    '  dsh-acp-interactive                 Start the ACP JSON-RPC server over stdio',
    '  dsh-acp-interactive --setup         Configure DEEPSEEK_API_KEY in the Harness credential store',
    '  dsh-acp-interactive install-t3      Register dsh-acp-interactive as a local ACP provider in T3 Code',
    '',
    'Run `dsh-acp-interactive install-t3 --help` for T3 installation options.',
    '',
  ].join('\n')
}

/** Detailed usage text for `install-t3`. */
export function t3InstallUsageText(): string {
  return [
    'Usage: dsh-acp-interactive install-t3 [options]',
    '',
    'Register dsh-acp-interactive in T3 Code ($T3CODE_HOME/userdata/settings.json).',
    'Exits with status 1 without modifying files if T3 Code is not installed on this machine.',
    '',
    'Options:',
    '  --t3-home, --base-dir <dir>   Explicit T3 Code data directory (defaults to T3CODE_HOME or ~/.t3)',
    `  --instance-id <id>            T3 provider instance ID (default: ${DEFAULT_T3_INSTANCE_ID})`,
    `  --name <label>                Display name in T3 Code (default: ${DEFAULT_T3_DISPLAY_NAME})`,
    '  -h, --help                    Show this help text',
    '',
  ].join('\n')
}

/**
 * Parse and validate CLI arguments for `install-t3`.
 * @param args - raw arguments (`process.argv.slice(2)`).
 */
export function parseT3InstallArgs(args: readonly string[]): ParsedT3InstallArgs {
  let help = false
  let t3Home: string | undefined
  let instanceId: string | undefined
  let displayName: string | undefined

  const readFlagValue = (flag: string, inlineValue: string | undefined, index: number): { value: string; next: number } => {
    if (inlineValue !== undefined) {
      if (inlineValue.length === 0) throw new Error(`${flag} requires a non-empty value.`)
      return { value: inlineValue, next: index }
    }
    const nextValue = args[index + 1]
    if (nextValue === undefined || nextValue.startsWith('-')) {
      throw new Error(`${flag} requires a value.`)
    }
    return { value: nextValue, next: index + 1 }
  }

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === 'install-t3' || token === '--install-t3') continue
    if (token === '--help' || token === '-h') {
      help = true
      continue
    }
    const eqIndex = token.indexOf('=')
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined

    if (flag === '--t3-home' || flag === '--base-dir') {
      const parsed = readFlagValue(flag, inlineValue, i)
      t3Home = parsed.value
      i = parsed.next
    } else if (flag === '--instance-id') {
      const parsed = readFlagValue(flag, inlineValue, i)
      const trimmed = parsed.value.trim()
      if (!INSTANCE_ID_PATTERN.test(trimmed)) {
        throw new Error(
          `Invalid --instance-id "${parsed.value}": must start with a letter and contain 1-64 letters, digits, "_" or "-".`,
        )
      }
      instanceId = trimmed
      i = parsed.next
    } else if (flag === '--name') {
      const parsed = readFlagValue(flag, inlineValue, i)
      const trimmed = parsed.value.trim()
      if (trimmed.length === 0) throw new Error('--name must not be blank.')
      displayName = trimmed
      i = parsed.next
    } else {
      throw new Error(`Unknown option: ${token}`)
    }
  }

  return {
    help,
    ...t3Home === undefined ? {} : { t3Home },
    ...instanceId === undefined ? {} : { instanceId },
    ...displayName === undefined ? {} : { displayName },
  }
}

/**
 * Resolve T3 Code's home directory following T3's own precedence:
 * explicit flag > `T3CODE_HOME` > `~/.t3`.
 */
export function resolveT3Home(options: Pick<T3DetectOptions, 't3Home' | 'env' | 'homedir'> = {}): string {
  const home = options.homedir ?? osHomedir()
  const raw = options.t3Home?.trim() || options.env?.T3CODE_HOME?.trim()
  return raw ? resolve(expandHome(raw, home)) : join(home, '.t3')
}

/**
 * Probe whether T3 Code (data directory, CLI shim/binary, or desktop app) is
 * installed on this machine. Never creates files or directories.
 */
export function detectT3Installation(options: T3DetectOptions = {}): T3DetectionResult {
  const env = options.env ?? process.env
  const home = options.homedir ?? osHomedir()
  const platform = options.platform ?? process.platform
  const t3Home = resolveT3Home({ t3Home: options.t3Home, env, homedir: home })
  const userdataDir = join(t3Home, 'userdata')
  const settingsPath = join(userdataDir, 'settings.json')

  for (const marker of [settingsPath, userdataDir, join(t3Home, 'runtime')]) {
    if (existsSync(marker)) {
      return { installed: true, t3Home, settingsPath, detectedBy: marker }
    }
  }

  const cliDirs = new Set<string>()
  const explicitBinDir = env.T3CODE_INSTALL_BIN_DIR?.trim()
  if (explicitBinDir) cliDirs.add(resolve(expandHome(explicitBinDir, home)))
  cliDirs.add(join(home, '.local', 'bin'))
  for (const dir of pathEntries(env, platform)) cliDirs.add(dir)

  const cliNames = platform === 'win32' ? ['t3.exe', 't3.cmd'] : ['t3']
  for (const dir of cliDirs) {
    for (const name of cliNames) {
      const candidate = join(dir, name)
      if (isT3CliCandidate(candidate)) {
        return { installed: true, t3Home, settingsPath, detectedBy: candidate }
      }
    }
  }

  const desktopPaths = options.desktopAppPaths ?? defaultDesktopAppPaths(platform, home, env)
  for (const appPath of desktopPaths) {
    if (existsSync(appPath)) {
      return { installed: true, t3Home, settingsPath, detectedBy: appPath }
    }
  }

  return { installed: false, t3Home, settingsPath }
}

/**
 * Resolve the executable and arguments T3 Code should spawn for this launcher.
 * Windows always launches `node.exe` + `lib/bin.js` because T3 rejects `.cmd`/`.bat`.
 * POSIX prefers a stable `dsh-acp-interactive` launcher path when available.
 */
export function resolveT3LaunchCommand(options: T3LaunchCommandOptions): T3LaunchCommand {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const resolvedBin = resolve(options.binPath)

  if (platform === 'win32') {
    return {
      commandPath: options.execPath,
      commandArgs: [resolvedBin],
      ephemeral: isEphemeralNpxPath(resolvedBin),
    }
  }

  const resolvedArgv1 = options.argv1 ? resolve(options.argv1) : undefined
  if (
    resolvedArgv1 !== undefined
    && basename(resolvedArgv1) === DEFAULT_T3_INSTANCE_ID
    && !isEphemeralNpxPath(resolvedArgv1)
    && isExecutableFile(resolvedArgv1)
  ) {
    return { commandPath: resolvedArgv1, ephemeral: false }
  }

  if (isEphemeralNpxPath(resolvedBin) || (resolvedArgv1 !== undefined && isEphemeralNpxPath(resolvedArgv1))) {
    const globalLauncher = findGlobalPosixLauncher(env)
    if (globalLauncher !== undefined) {
      return { commandPath: globalLauncher, ephemeral: false }
    }
    return {
      commandPath: options.execPath,
      commandArgs: [resolvedBin],
      ephemeral: true,
    }
  }

  if (isExecutableFile(resolvedBin)) {
    return { commandPath: resolvedBin, ephemeral: false }
  }
  return {
    commandPath: options.execPath,
    commandArgs: [resolvedBin],
    ephemeral: false,
  }
}

function readExistingSettings(settingsPath: string): Record<string, unknown> {
  let raw: string
  try {
    raw = readFileSync(settingsPath, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`Could not read ${settingsPath}: ${(error as Error).message}`, { cause: error })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    throw new Error(`Could not parse ${settingsPath} as JSON: ${(error as Error).message}`, { cause: error })
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Cannot update ${settingsPath}: expected a top-level JSON object.`)
  }
  return parsed
}

function writeJsonAtomically(filePath: string, payload: Record<string, unknown>): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tempPath = join(dir, `.settings.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tempPath, filePath)
  } catch (error: unknown) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

/**
 * Register or update `dsh-acp-interactive` inside T3 Code's `settings.json`.
 */
export function installIntoT3(options: T3InstallOptions): T3InstallResult {
  const detection = detectT3Installation(options)
  if (!detection.installed) {
    return {
      status: 't3-not-installed',
      t3Home: detection.t3Home,
      settingsPath: detection.settingsPath,
    }
  }

  const instanceId = options.instanceId ?? DEFAULT_T3_INSTANCE_ID
  const launch = resolveT3LaunchCommand(options)
  const settings = readExistingSettings(detection.settingsPath)
  const existingInstances = settings.providerInstances
  if (existingInstances !== undefined && !isPlainObject(existingInstances)) {
    throw new Error(`Cannot update ${detection.settingsPath}: "providerInstances" must be a JSON object.`)
  }

  const providerInstances: Record<string, unknown> = { ...(existingInstances ?? {}) }
  const existingEntry = providerInstances[instanceId]
  const previous = isPlainObject(existingEntry) ? existingEntry : undefined
  const previousConfig = previous !== undefined && isPlainObject(previous.config) ? previous.config : {}

  const existingDisplayName = typeof previous?.displayName === 'string' && previous.displayName.trim().length > 0
    ? previous.displayName.trim()
    : undefined
  const displayName = options.displayName ?? existingDisplayName ?? DEFAULT_T3_DISPLAY_NAME

  const existingAccentColor = typeof previous?.accentColor === 'string' && previous.accentColor.trim().length > 0
    ? previous.accentColor.trim()
    : undefined
  const accentColor = existingAccentColor ?? DEFAULT_T3_ACCENT_COLOR

  const nextConfig: Record<string, unknown> = {
    ...previousConfig,
    source: 'local',
    commandPath: launch.commandPath,
  }
  if (launch.commandArgs !== undefined && launch.commandArgs.length > 0) {
    nextConfig.commandArgs = [...launch.commandArgs]
  } else {
    delete nextConfig.commandArgs
  }

  providerInstances[instanceId] = {
    ...(previous ?? {}),
    driver: 'acpRegistry',
    displayName,
    accentColor,
    enabled: true,
    config: nextConfig,
  }

  writeJsonAtomically(detection.settingsPath, {
    ...settings,
    providerInstances,
  })

  return {
    status: previous === undefined ? 'installed' : 'updated',
    t3Home: detection.t3Home,
    settingsPath: detection.settingsPath,
    instanceId,
    displayName,
    commandPath: launch.commandPath,
    ...launch.commandArgs === undefined ? {} : { commandArgs: launch.commandArgs },
    ephemeral: launch.ephemeral,
  }
}

/**
 * CLI entrypoint for `dsh-acp-interactive install-t3`.
 * Writes all human-readable output to `stderr` so `stdout` remains reserved for ACP frames.
 * @returns POSIX process exit code (`0` on success, `1` on failure or missing T3 Code).
 */
export function runT3InstallCli(args: readonly string[], options: T3InstallCliOptions): number {
  const output = options.output ?? process.stderr
  let parsed: ParsedT3InstallArgs
  try {
    parsed = parseT3InstallArgs(args)
  } catch (error: unknown) {
    output.write(`dsh-acp-interactive install-t3: ${(error as Error).message}\n`)
    output.write(`Run \`dsh-acp-interactive install-t3 --help\` for usage.\n`)
    return 1
  }

  if (parsed.help) {
    output.write(t3InstallUsageText())
    return 0
  }

  try {
    const result = installIntoT3({
      ...options,
      ...parsed.t3Home === undefined ? {} : { t3Home: parsed.t3Home },
      ...parsed.instanceId === undefined ? {} : { instanceId: parsed.instanceId },
      ...parsed.displayName === undefined ? {} : { displayName: parsed.displayName },
    })

    if (result.status === 't3-not-installed') {
      output.write('T3 Code is not installed on this machine.\n')
      output.write(`Checked T3 home (${result.t3Home}) and standard T3 Code CLI / desktop locations.\n`)
      output.write('Install T3 Code first from https://t3.codes, or pass --t3-home <dir> if T3 Code uses another directory.\n')
      return 1
    }

    const verb = result.status === 'installed' ? 'Installed' : 'Updated'
    output.write(`${verb} "${result.displayName}" (${result.instanceId}) in T3 Code.\n`)
    output.write(`  Settings: ${result.settingsPath}\n`)
    output.write(`  Command:  ${result.commandPath}\n`)
    if (result.commandArgs !== undefined) {
      output.write(`  Args:     ${JSON.stringify(result.commandArgs)}\n`)
    }
    if (result.ephemeral) {
      output.write(
        'Warning: command points inside an ephemeral npx cache. For a permanent install, run:\n'
        + '  npm install --global deepseekharness-acp-interactive && dsh-acp-interactive install-t3\n',
      )
    }
    output.write('Next steps:\n')
    output.write('  - Run `dsh-acp-interactive --setup` if DEEPSEEK_API_KEY is not configured yet.\n')
    if (options.themePath !== undefined) {
      output.write(`  - Optional theme (DSH Clawd): import ${options.themePath} in T3 Code Settings -> Themes.\n`)
    }
    output.write('  - Restart or reload T3 Code if it is already running to refresh the model list.\n')
    return 0
  } catch (error: unknown) {
    output.write(`dsh-acp-interactive install-t3 failed: ${(error as Error).message}\n`)
    return 1
  }
}
