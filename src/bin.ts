#!/usr/bin/env node
/** Start the self-contained ACP composition shipped by this package. */

import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { finished } from 'node:stream'
import { boot, installFailLoud, loadLayeredEnv } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { loadUserPatches, runDeepSeekApiKeySetup } from './setup.js'
import { cliUsageText, isHelpInvocation, isT3InstallInvocation, runT3InstallCli } from './t3-install.js'

const binPath = fileURLToPath(import.meta.url)
const packageRoot = dirname(binPath)
const args = process.argv.slice(2)
if (isHelpInvocation(args)) {
  process.stderr.write(cliUsageText())
} else if (isT3InstallInvocation(args)) {
  process.exitCode = runT3InstallCli(args, {
    binPath,
    argv1: process.argv[1],
    execPath: process.execPath,
    themePath: join(packageRoot, '..', 'integrations', 't3', 'dsh-clawd.json'),
  })
} else {
  const configPath = join(packageRoot, '..', 'config', 'cordis.yml')
  const setupConfigPath = join(packageRoot, '..', 'config', 'setup.yml')
  installFailLoud('dsh-acp-interactive')
  const environment = loadLayeredEnv('dsh-acp-interactive')
  const setup = args.includes('--setup')
  const home = environment.get('DSH_HOME')?.value ?? resolveDshHome()
  const userPatches = loadUserPatches('dsh-acp-interactive', home)
  const ctx = await boot(
    'dsh-acp-interactive',
    setup ? setupConfigPath : configPath,
    userPatches,
    host => {
      host.provide(DSH_LAUNCH_ENVIRONMENT_KEY, environment)
      if (!setup) {
        const stop = (code: number): void => {
          void host.fiber.dispose().finally(() => process.exit(code))
        }
        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
          process.once(signal, () => stop(signal === 'SIGINT' ? 130 : 0))
        }
        // The client owns the transport: once our stdin has ended (even while
        // optional user-patched plugins such as remote MCP servers are still
        // starting inside boot), dispose the host immediately so hanging
        // startups, watchers, and indexes cannot keep this process alive.
        finished(process.stdin, () => stop(0))
      }
    },
  )
  if (setup) {
    try {
      await runDeepSeekApiKeySetup(ctx.credentials)
    } finally {
      await ctx.fiber.dispose()
    }
  }
}
