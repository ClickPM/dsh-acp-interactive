/**
 * Session-owned composition of the published Harness MCP client.
 *
 * The MCP package intentionally reserves server names per Cordis root. ACP,
 * however, permits two sessions to use the same stable server name. Each
 * session therefore receives a private Cordis host while a narrow tools
 * adapter delegates every registration through that agent's scoped context.
 * Protocol handling, discovery, invocation, reconnection, result conversion,
 * and transport teardown remain entirely owned by dsh-mcp-client.
 * @module
 */

import { Context } from '@deepseek-ai/cordis'
import type { McpServer } from '@agentclientprotocol/sdk'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import type { Config as McpClientConfig } from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

/** Reliable MCP server/tool identity recorded from a session-owned MCP registration. */
export interface McpToolIdentity {
  readonly serverId: string
  readonly toolName: string
}

/** A fully quiescent, idempotent session MCP teardown capability. */
export interface SessionMcpHandle {
  dispose(): Promise<void>
  resolveToolIdentity(publicName: string): McpToolIdentity | undefined
}

/** No-op MCP handle used when a session has no client-provided MCP servers. */
export const EMPTY_SESSION_MCP: SessionMcpHandle = {
  dispose: () => Promise.resolve(),
  resolveToolIdentity: () => undefined,
}

/**
 * Derive verified MCP card identity from a tool registered by `dsh-mcp-client`
 * under this session's exact configured `serverName`.
 */
export function deriveSessionMcpIdentity(
  serverName: string,
  publicName: string,
): McpToolIdentity | undefined {
  const prefix = `mcp__${serverName}__`
  if (!publicName.startsWith(prefix)) return undefined
  const toolName = publicName.slice(prefix.length)
  // dsh-mcp-client appends a 12-hex digest after normalizing or shortening a
  // name. Its original spelling cannot be recovered from the registration.
  if (toolName.length === 0 || /_[0-9a-f]{12}$/.test(toolName)) return undefined
  return { serverId: serverName, toolName }
}

/**
 * Wrap `agentCtx.tools.register` for one session-owned MCP server so only tools
 * genuinely registered by that server populate this session's card-identity map.
 */
export function createScopedMcpTools(
  agentTools: Pick<Context['tools'], 'register'>,
  serverName: string,
  identities: Map<string, McpToolIdentity>,
): { register(definition: ToolDefinition): () => void } {
  return {
    register(definition: ToolDefinition): () => void {
      const unregister = agentTools.register(definition)
      const identity = deriveSessionMcpIdentity(serverName, definition.name)
      if (identity !== undefined) identities.set(definition.name, identity)
      return () => {
        if (identity !== undefined && identities.get(definition.name) === identity) {
          identities.delete(definition.name)
        }
        unregister()
      }
    },
  }
}

/** Error caused by an ACP MCP configuration rather than a server failure. */
export class McpConfigError extends Error {}

/** Secret-safe startup failure for one explicitly requested MCP server. */
export class McpStartupError extends Error {
  constructor(serverName: string) {
    super(`MCP server "${serverName}" initial connection or tool discovery failed`)
    this.name = 'McpStartupError'
  }
}

/** Map and validate the complete live MCP configuration for one session. */
export function mapMcpServers(servers: readonly McpServer[], cwd: string): McpClientConfig[] {
  const names = new Set<string>()
  return servers.map((server, index) => {
    const path = `mcpServers[${index}]`
    if (!SERVER_NAME_PATTERN.test(server.name)) {
      throw new McpConfigError(`${path}.name must match [A-Za-z0-9_-]{1,32}`)
    }
    if (names.has(server.name)) throw new McpConfigError(`${path}.name duplicates MCP server "${server.name}"`)
    names.add(server.name)

    if (!('type' in server) || server.type === undefined) {
      if (server.command.length === 0 || server.command.includes('\0')) {
        throw new McpConfigError(`${path}.command must be a non-empty executable without NUL bytes`)
      }
      if (server.args.some(arg => arg.includes('\0'))) {
        throw new McpConfigError(`${path}.args must not contain NUL bytes`)
      }
      const env = entriesToRecord(server.env, `${path}.env`, false)
      const config = McpClient.Config({
        transport: 'stdio',
        serverName: server.name,
        command: server.command,
        args: [...server.args],
        env,
        cwd,
        closeTimeoutMs: 5_000,
        expandTemplates: false,
        toolCallTimeoutMs: 60_000,
        failOnStartupError: true,
      })
      return { ...config, env }
    }

    if (server.type === 'http') {
      let url: URL
      try {
        url = new URL(server.url)
      } catch {
        throw new McpConfigError(`${path}.url must be a valid HTTP or HTTPS URL`)
      }
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') {
        throw new McpConfigError(`${path}.url must be an HTTP or HTTPS URL without embedded credentials`)
      }
      const headers = entriesToRecord(server.headers, `${path}.headers`, true)
      const config = McpClient.Config({
        transport: 'streamable-http',
        serverName: server.name,
        url: url.href,
        headers,
        closeTimeoutMs: 5_000,
        expandTemplates: false,
        toolCallTimeoutMs: 60_000,
        failOnStartupError: true,
      })
      return { ...config, headers }
    }

    if (server.type === 'sse') throw new McpConfigError(`${path}: SSE transport is not supported`)
    if (server.type === 'acp') throw new McpConfigError(`${path}: ACP transport is not supported`)
    /* v8 ignore next -- ACP 1.4.0 validates its closed transport union before dispatch. */
    throw new McpConfigError(`${path}: unsupported MCP transport ${JSON.stringify((server as { type?: unknown }).type)}`)
  })
}

/** Close every private server, including slow peers of a failed transport. */
export async function disposeMcpHosts(hosts: readonly Context[]): Promise<void> {
  const results = await Promise.allSettled(hosts.map(async host => host.fiber.dispose()))
  const failures = results.filter(result => result.status === 'rejected')
  if (failures.length > 0) {
    throw new AggregateError(failures.map(result => result.reason), 'session MCP teardown failed')
  }
}

/**
 * Install every requested server before the unpublished agent is published.
 * A failure rolls back every private server host before returning.
 */
export async function installSessionMcp(
  agentCtx: Context,
  configs: readonly McpClientConfig[],
  signal: AbortSignal,
): Promise<SessionMcpHandle> {
  if (configs.length === 0) return EMPTY_SESSION_MCP

  const identities = new Map<string, McpToolIdentity>()
  const serverHosts: Context[] = []
  const attachments = agentCtx.get('attachments')
  const llm = agentCtx.get('llm')
  const systemPrompt = agentCtx.get('systemPrompt')

  let disposing: Promise<void> | undefined
  const dispose = (): Promise<void> => (disposing ??= disposeMcpHosts(serverHosts).finally(() => {
    identities.clear()
  }))
  // Link the foreign private roots to the agent scope. AgentHandle disposal
  // cannot finish until every MCP supervisor has closed and unregistered.
  agentCtx.effect(() => dispose, 'acp-interactive.session-mcp')
  /* v8 ignore next -- the owning request awaits and reports the same disposal failure. */
  const abort = (): void => { void dispose().catch(() => undefined) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    for (const config of configs) {
      const serverHost = new Context()
      serverHosts.push(serverHost)
      serverHost.provide('tools', createScopedMcpTools(agentCtx.tools, config.serverName, identities) as never)
      if (attachments !== undefined) serverHost.provide('attachments', attachments)
      /* v8 ignore next -- acp-interactive injects llm; retained for custom composition diagnostics. */
      if (llm !== undefined) serverHost.provide('llm', llm)
      /* v8 ignore next -- tools injects systemPrompt; retained for custom composition diagnostics. */
      if (systemPrompt !== undefined) {
        serverHost.provide('systemPrompt', {
          section: (section: Parameters<typeof systemPrompt.section>[0]) => {
            const off = agentCtx.systemPrompt.section(section)
            serverHost.effect(() => off, 'acp-interactive.session-mcp.prompt-section')
            return off
          },
          getSectionOrder: (orderName: Parameters<typeof systemPrompt.getSectionOrder>[0]) => (
            systemPrompt.getSectionOrder(orderName)
          ),
        } as never)
      }
      try {
        // Each server owns its own private root Fiber so multiple session MCP
        // servers get independent status cells and AbortSignal can dispose
        // in-flight connects immediately.
        await McpClient.apply(serverHost, config)
      } catch {
        signal.throwIfAborted()
        throw new McpStartupError(config.serverName)
      }
      signal.throwIfAborted()
    }
    installGlobalMcpShadow(agentCtx, configs)
    return {
      dispose,
      resolveToolIdentity: (publicName: string) => identities.get(publicName),
    }
  } catch (error: unknown) {
    await dispose()
    signal.throwIfAborted()
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Convert ACP name/value arrays without prototype keys, duplicates, or header injection. */
function entriesToRecord(
  entries: readonly { name: string; value: string }[],
  path: string,
  headers: boolean,
): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<string, string>
  const names = new Set<string>()
  for (const [index, entry] of entries.entries()) {
    const key = headers || process.platform === 'win32' ? entry.name.toLowerCase() : entry.name
    if (entry.name.length === 0 || entry.name === '__proto__' || entry.name === 'constructor'
      || (!headers && /[=\0]/.test(entry.name))
      || (headers && !HTTP_HEADER_NAME_PATTERN.test(entry.name))) {
      throw new McpConfigError(`${path}[${index}].name is invalid`)
    }
    if ((headers && /[\r\n]/.test(entry.value)) || entry.value.includes('\0')) {
      throw new McpConfigError(`${path}[${index}].value is invalid`)
    }
    if (names.has(key)) throw new McpConfigError(`${path}[${index}].name is duplicated`)
    names.add(key)
    result[entry.name] = entry.value
  }
  return result
}

/**
 * Mask root-level MCP tools whose server namespace matches a client-provided
 * session MCP server so a per-session override cleanly replaces (rather than
 * mixes with) a user-patched global server of the same `serverName`.
 * `tools.restrict()` filters only inherited global tools, leaving the agent's
 * own session-scoped registrations visible.
 */
function installGlobalMcpShadow(
  agentCtx: Context,
  configs: readonly McpClientConfig[],
): void {
  const prefixes = configs.map(config => `mcp__${config.serverName}__`)
  let currentNames: string[] = []
  let releaseMask: (() => void) | undefined
  let syncing = false

  const sync = (): void => {
    if (syncing) return
    const nextNames = agentCtx.tools.definitions()
      .map(definition => definition.name)
      .filter(name => prefixes.some(prefix => name.startsWith(prefix)))
      .sort()
    if (nextNames.length === currentNames.length
      && nextNames.every((name, index) => name === currentNames[index])) {
      return
    }
    syncing = true
    try {
      releaseMask?.()
      releaseMask = nextNames.length === 0
        ? undefined
        : agentCtx.tools.restrict({ deny: nextNames })
      currentNames = nextNames
    } finally {
      syncing = false
    }
  }

  sync()
  agentCtx.on('tools/change', sync)
}
