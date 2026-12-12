import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PROTOCOL_VERSION,
  type McpServer,
} from '@agentclientprotocol/sdk'
import { McpServer as ProtocolMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  createScopedMcpTools,
  deriveSessionMcpIdentity,
  EMPTY_SESSION_MCP,
  disposeMcpHosts,
  mapMcpServers,
  McpConfigError,
  type McpToolIdentity,
} from '../src/mcp.js'
import { makeHarness, textResponse, type BridgeHarness } from './harness.js'

const fixture = resolve('tests/fixtures/mcp-server.mjs')

function stdio(name = 'fixture', env: Array<{ name: string; value: string }> = []): McpServer {
  return { name, command: process.execPath, args: [fixture], env }
}

function toolCall(name: string, callId: string, argumentsJson: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId as never, name, arguments: argumentsJson } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

async function initialize(harness: BridgeHarness) {
  return await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
}

describe('ACP MCP configuration mapping', () => {
  it('maps stdio argv, environment, cwd, and strict startup without a shell', () => {
    const cwd = process.cwd()
    const mapped = mapMcpServers([stdio('stable', [{ name: 'TOKEN', value: 'secret' }])], cwd)
    expect(mapped).toEqual([{
      transport: 'stdio',
      serverName: 'stable',
      command: process.execPath,
      args: [fixture],
      env: { TOKEN: 'secret' },
      cwd,
      closeTimeoutMs: 5_000,
      expandTemplates: false,
      toolCallTimeoutMs: 60_000,
      failOnStartupError: true,
      maxInstructionBytes: 32_768,
      reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30_000, maxAttempts: 10 },
      toolLoading: 'eager',
      catalogDescriptionMaxLength: 160,
    }])
    expect(Object.getPrototypeOf((mapped[0] as { env: unknown }).env)).toBeNull()
  })

  it('maps Streamable HTTP headers and rejects credentials or non-HTTP URLs', () => {
    const httpMapped = mapMcpServers([{
      type: 'http', name: 'web', url: 'https://example.test/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer secret' }],
    }], process.cwd())
    expect(httpMapped).toEqual([{
      transport: 'streamable-http',
      serverName: 'web',
      url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer secret' },
      closeTimeoutMs: 5_000,
      expandTemplates: false,
      toolCallTimeoutMs: 60_000,
      failOnStartupError: true,
      maxInstructionBytes: 32_768,
      reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30_000, maxAttempts: 10 },
      toolLoading: 'eager',
      catalogDescriptionMaxLength: 160,
    }])
    expect(Object.getPrototypeOf((httpMapped[0] as { headers: unknown }).headers)).toBeNull()
    expect(() => mapMcpServers([{
      type: 'http', name: 'web', url: 'https://token@example.test/mcp', headers: [],
    }], process.cwd())).toThrow(/without embedded credentials/)
    expect(() => mapMcpServers([{
      type: 'http', name: 'web', url: 'file:\/\/\/tmp\/mcp', headers: [],
    }], process.cwd())).toThrow(/HTTP or HTTPS/)
    expect(() => mapMcpServers([{
      type: 'http', name: 'web', url: 'not a url', headers: [],
    }], process.cwd())).toThrow(/valid HTTP or HTTPS/)
  })

  it('rejects unsupported transports, invalid stable names, duplicates, and unsafe entries', () => {
    const cwd = process.cwd()
    expect(() => mapMcpServers([{ type: 'sse', name: 'x', url: 'https://example.test', headers: [] }], cwd))
      .toThrow(/SSE transport is not supported/)
    expect(() => mapMcpServers([{ type: 'acp', name: 'x', serverId: 'id' }], cwd))
      .toThrow(/ACP transport is not supported/)
    expect(() => mapMcpServers([stdio('bad name')], cwd)).toThrow(/name must match/)
    expect(() => mapMcpServers([stdio('same'), stdio('same')], cwd)).toThrow(/duplicates MCP server/)
    expect(mapMcpServers([{ ...stdio(), command: 'node' }], cwd)[0]).toMatchObject({ command: 'node' })
    expect(() => mapMcpServers([{ ...stdio(), command: '' }], cwd)).toThrow(/non-empty executable/)
    expect(() => mapMcpServers([{ ...stdio(), command: 'node\0bad' }], cwd)).toThrow(/without NUL/)
    expect(() => mapMcpServers([{ ...stdio(), args: ['bad\0arg'] }], cwd)).toThrow(/args must not contain NUL/)
    expect(() => mapMcpServers([stdio('x', [{ name: 'A=B', value: 'x' }])], cwd)).toThrow(/name is invalid/)
    expect(() => mapMcpServers([stdio('x', [{ name: 'A', value: 'x' }, { name: 'A', value: 'y' }])], cwd))
      .toThrow(/name is duplicated/)
    expect(() => mapMcpServers([{
      type: 'http', name: 'x', url: 'https://example.test',
      headers: [{ name: 'Bad Header', value: 'x' }],
    }], cwd)).toThrow(/name is invalid/)
    expect(() => mapMcpServers([{
      type: 'http', name: 'x', url: 'https://example.test',
      headers: [{ name: 'X-Test', value: 'one' }, { name: 'x-test', value: 'two' }],
    }], cwd)).toThrow(/name is duplicated/)
    expect(() => mapMcpServers([{
      type: 'http', name: 'x', url: 'https://example.test',
      headers: [{ name: 'X-Test', value: 'one\r\ntwo' }],
    }], cwd)).toThrow(/value is invalid/)
    expect(() => mapMcpServers([stdio('x', [{ name: 'A', value: 'bad\0value' }])], cwd))
      .toThrow(/value is invalid/)
    expect(() => mapMcpServers([{
      type: 'future', name: 'x',
    } as unknown as McpServer], cwd)).toThrow(/unsupported MCP transport/)
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    expect(mapMcpServers([stdio('case-sensitive', [
      { name: 'Mixed', value: 'one' }, { name: 'mixed', value: 'two' },
    ])], cwd)[0]).toMatchObject({ env: { Mixed: 'one', mixed: 'two' } })
    platform.mockRestore()
    expect(new McpConfigError('bad')).toBeInstanceOf(Error)
  })

  it('derives verified MCP identities only for matching prefixes and protects generation swaps', () => {
    expect(deriveSessionMcpIdentity('docs', 'mcp__docs__search')).toEqual({ serverId: 'docs', toolName: 'search' })
    expect(deriveSessionMcpIdentity('team__docs', 'mcp__team__docs__search')).toEqual({
      serverId: 'team__docs',
      toolName: 'search',
    })
    expect(deriveSessionMcpIdentity('docs', 'mcp__other__search')).toBeUndefined()
    expect(deriveSessionMcpIdentity('docs', 'mcp__docs__')).toBeUndefined()
    expect(deriveSessionMcpIdentity('docs', 'mcp__docs__long_name_012345abcdef')).toBeUndefined()
    expect(EMPTY_SESSION_MCP.resolveToolIdentity('mcp__docs__search')).toBeUndefined()

    const identities = new Map<string, McpToolIdentity>()
    const unregistered: string[] = []
    const scoped = createScopedMcpTools(
      { register: def => () => { unregistered.push(def.name) } },
      'docs',
      identities,
    )
    const disposeValid1 = scoped.register({ name: 'mcp__docs__search' } as never)
    expect(identities.get('mcp__docs__search')).toEqual({ serverId: 'docs', toolName: 'search' })

    // A non-matching tool name never enters the identity map and its disposer does not disturb it.
    const disposeForeign = scoped.register({ name: 'plain_tool' } as never)
    expect(identities.has('plain_tool')).toBe(false)
    disposeForeign()
    expect(identities.get('mcp__docs__search')).toEqual({ serverId: 'docs', toolName: 'search' })

    // Replacing a tool with a newer registration keeps the newer entry even if the older disposer runs later.
    const disposeValid2 = scoped.register({ name: 'mcp__docs__search' } as never)
    disposeValid1()
    expect(identities.get('mcp__docs__search')).toEqual({ serverId: 'docs', toolName: 'search' })
    disposeValid2()
    expect(identities.has('mcp__docs__search')).toBe(false)
    expect(unregistered).toEqual(['plain_tool', 'mcp__docs__search', 'mcp__docs__search'])
  })
})

describe('session-scoped MCP lifecycle', () => {
  let harness: BridgeHarness | undefined
  let temp: string | undefined
  let httpServer: ReturnType<typeof createServer> | undefined

  afterEach(async () => {
    await harness?.dispose().catch(() => undefined)
    harness = undefined
    if (httpServer !== undefined) {
      await new Promise<void>(resolveClose => httpServer!.close(() => resolveClose()))
      httpServer = undefined
    }
    if (temp !== undefined) await rm(temp, { recursive: true, force: true })
    temp = undefined
  })

  it('joins every private MCP host even if one teardown fails', async () => {
    const first = new Context()
    const second = new Context()
    const release = Promise.withResolvers<void>()
    vi.spyOn(first.fiber, 'dispose').mockRejectedValueOnce(new Error('first failed'))
    vi.spyOn(second.fiber, 'dispose').mockReturnValueOnce(release.promise)
    const finished = vi.fn()
    const pending = disposeMcpHosts([first, second]).catch(finished)
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(finished).not.toHaveBeenCalled()
      release.resolve()
      await pending
      expect(finished).toHaveBeenCalledWith(expect.any(AggregateError))
    } finally {
      release.resolve()
      await Promise.all([first.fiber.dispose(), second.fiber.dispose()])
    }
  })

  it('advertises only stable stdio baseline plus supported HTTP capability', async () => {
    harness = await makeHarness([])
    const result = await initialize(harness)
    expect(result.agentCapabilities?.mcpCapabilities).toEqual({ http: true })
    expect(result.agentCapabilities?.mcpCapabilities).not.toHaveProperty('sse')
    expect(result.agentCapabilities?.mcpCapabilities).not.toHaveProperty('acp')
  })

  it('starts real stdio MCP, discovers and invokes its scoped tool, projects cards, and closes it', async () => {
    temp = await mkdtemp(join(tmpdir(), 'dsh-acp-mcp-'))
    const lifecycle = join(temp, 'lifecycle.log')
    harness = await makeHarness([
      toolCall('mcp__fixture__echo', 'mcp-echo', '{"text":"hello"}'),
      textResponse('complete'),
    ])
    harness.ctx.provide('attachments', {} as never)
    await initialize(harness)
    const created = await harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [stdio('fixture', [
        { name: 'MCP_SESSION_MARKER', value: 'one' },
        { name: 'MCP_LIFECYCLE_FILE', value: lifecycle },
      ])],
    })
    const agent = harness.ctx.agents.get(SessionId(created.sessionId))!
    expect(harness.ctx.tools.getAll(agent).map(tool => tool.name)).toContain('mcp__fixture__echo')
    expect(harness.ctx.tools.getAll().map(tool => tool.name)).not.toContain('mcp__fixture__echo')

    await harness.client.prompt({ sessionId: created.sessionId, prompt: [{ type: 'text', text: 'use MCP' }] })
    expect(harness.updates).toContainEqual(expect.objectContaining({
      sessionId: created.sessionId,
      update: expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'mcp-echo' }),
    }))
    expect(harness.updates).toContainEqual(expect.objectContaining({
      sessionId: created.sessionId,
      update: expect.objectContaining({
        sessionUpdate: 'tool_call_update', toolCallId: 'mcp-echo', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'one:hello' } }],
      }),
    }))
    const log = JSON.stringify(agent.session.snapshotEvents())
    expect(log).not.toContain('MCP_SESSION_MARKER')
    expect(log).not.toContain(lifecycle)

    const started = await readFile(lifecycle, 'utf8')
    const pid = Number(/started:(\d+)/.exec(started)?.[1])
    expect(pid).toBeGreaterThan(0)

    await harness.client.closeSession({ sessionId: created.sessionId })
    expect(harness.ctx.tools.getAll(agent).map(tool => tool.name)).not.toContain('mcp__fixture__echo')
    await vi.waitFor(() => { expect(() => process.kill(pid, 0)).toThrow() })
  })

  it('keeps same-name servers and failures isolated across two sessions', async () => {
    harness = await makeHarness([
      toolCall('mcp__same__echo', 'call-a', '{"text":"hello"}'), textResponse('A done'),
      toolCall('mcp__same__echo', 'call-b', '{"text":"hello"}'), textResponse('B done'),
    ])
    await initialize(harness)
    const a = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [stdio('same', [{ name: 'MCP_SESSION_MARKER', value: 'A' }])] })
    const b = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [stdio('same', [{ name: 'MCP_SESSION_MARKER', value: 'B' }])] })
    await harness.client.prompt({ sessionId: a.sessionId, prompt: [{ type: 'text', text: 'A' }] })
    await harness.client.prompt({ sessionId: b.sessionId, prompt: [{ type: 'text', text: 'B' }] })
    const results = harness.updates.filter(item => item.update.sessionUpdate === 'tool_call_update')
    expect(JSON.stringify(results.filter(item => item.sessionId === a.sessionId))).toContain('A:hello')
    expect(JSON.stringify(results.filter(item => item.sessionId === a.sessionId))).not.toContain('B:hello')
    expect(JSON.stringify(results.filter(item => item.sessionId === b.sessionId))).toContain('B:hello')
    await harness.client.closeSession({ sessionId: a.sessionId })
    const agentB = harness.ctx.agents.get(SessionId(b.sessionId))!
    expect(harness.ctx.tools.getAll(agentB).map(tool => tool.name)).toContain('mcp__same__echo')
  })

  it('rolls back all started servers on invalid config, spawn failure, or discovery failure', async () => {
    harness = await makeHarness([])
    await initialize(harness)
    await expect(harness.client.newSession({
      cwd: process.cwd(), mcpServers: [stdio('bad name')],
    })).rejects.toThrow(/name must match/)
    const spawnFailure = await harness.client.newSession({
      cwd: process.cwd(), mcpServers: [{
        ...stdio('missing', [{ name: 'PRIVATE_TOKEN', value: 'spawn-secret' }]),
        command: resolve('does-not-exist-mcp.exe'),
      }],
    }).catch((error: unknown) => error)
    expect(String(spawnFailure)).toMatch(/initial connection or tool discovery failed/)
    expect(String(spawnFailure)).not.toContain('spawn-secret')

    temp = await mkdtemp(join(tmpdir(), 'dsh-acp-mcp-bad-'))
    const badServer = join(temp, 'bad-server.mjs')
    await writeFile(badServer, [
      "import readline from 'node:readline'",
      "const lines = readline.createInterface({ input: process.stdin })",
      "for await (const line of lines) {",
      " const message = JSON.parse(line)",
      " if (message.method === 'server/discover') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Method not found'}})+'\\n')",
      " else if (message.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result:{protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'bad',version:'1'}}})+'\\n')",
      " else if (message.method === 'tools/list') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result:{tools:'invalid'}})+'\\n')",
      "}",
    ].join('\n'))
    await expect(harness.client.newSession({
      cwd: process.cwd(), mcpServers: [stdio('first'), { ...stdio('broken'), args: [badServer] }],
    })).rejects.toThrow(/initial connection or tool discovery failed/)
    expect(harness.ctx.tools.getAll().some(tool => tool.name.startsWith('mcp__'))).toBe(false)
    expect(harness.ctx.agents.list()).toEqual([])
  })

  it('rolls back a connected MCP server when session response assembly fails', async () => {
    temp = await mkdtemp(join(tmpdir(), 'dsh-acp-mcp-response-'))
    const lifecycle = join(temp, 'lifecycle.log')
    harness = await makeHarness([])
    await initialize(harness)
    harness.ctx.provide('planMode', {
      get: () => { throw new Error('mode state unavailable') },
      set: () => 'noop',
    } as never)
    await expect(harness.client.newSession({
      cwd: process.cwd(), mcpServers: [stdio('response', [{ name: 'MCP_LIFECYCLE_FILE', value: lifecycle }])],
    })).rejects.toThrow(/session creation failed/)
    const started = await readFile(lifecycle, 'utf8')
    const pid = Number(/started:(\d+)/.exec(started)?.[1])
    expect(harness.ctx.agents.list()).toEqual([])
    expect(harness.ctx.tools.getAll().some(tool => tool.name.startsWith('mcp__response__'))).toBe(false)
    await vi.waitFor(() => { expect(() => process.kill(pid, 0)).toThrow() })
  })

  it('maps real Streamable HTTP with headers and fails creation when HTTP discovery fails', async () => {
    const seen: Array<string | undefined> = []
    httpServer = createServer((request, response) => {
      void handleHttp(request, response, seen).catch(error => response.writeHead(500).end(String(error)))
    })
    await new Promise<void>(resolveListen => httpServer!.listen(0, '127.0.0.1', resolveListen))
    const address = httpServer.address()
    if (address === null || typeof address === 'string') throw new Error('HTTP fixture has no address')
    const url = `http://127.0.0.1:${address.port}/mcp`
    harness = await makeHarness([])
    await initialize(harness)
    const created = await harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [{ type: 'http', name: 'web', url, headers: [{ name: 'Authorization', value: 'Bearer private' }] }],
    })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every(value => value === 'Bearer private')).toBe(true)
    expect(JSON.stringify(harness.ctx.agents.get(SessionId(created.sessionId))!.session.snapshotEvents())).not.toContain('Bearer private')
    await harness.client.closeSession({ sessionId: created.sessionId })
    const httpFailure = await harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [{
        type: 'http', name: 'offline', url: 'http://127.0.0.1:1/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer http-secret' }],
      }],
    }).catch((error: unknown) => error)
    expect(String(httpFailure)).toMatch(/initial connection or tool discovery failed/)
    expect(String(httpFailure)).not.toContain('http-secret')
  })

  it('installs current config on load/resume and never inherits removed or failed prior config', async () => {
    harness = await makeHarness([])
    await initialize(harness)
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [stdio('old')] })
    const source = harness.ctx.agents.get(SessionId(created.sessionId))!
    harness.persisted.set(SessionId(created.sessionId), {
      meta: structuredClone(source.session.header), events: structuredClone(source.session.snapshotEvents()),
    })
    await harness.client.closeSession({ sessionId: created.sessionId })

    await harness.client.loadSession({ sessionId: created.sessionId, cwd: process.cwd(), mcpServers: [stdio('loaded')] })
    let restored = harness.ctx.agents.get(SessionId(created.sessionId))!
    expect(harness.ctx.tools.getAll(restored).map(tool => tool.name)).toContain('mcp__loaded__echo')
    expect(harness.ctx.tools.getAll(restored).map(tool => tool.name)).not.toContain('mcp__old__echo')
    await harness.client.closeSession({ sessionId: created.sessionId })

    await harness.client.resumeSession({ sessionId: created.sessionId, cwd: process.cwd(), mcpServers: [] })
    restored = harness.ctx.agents.get(SessionId(created.sessionId))!
    expect(harness.ctx.tools.getAll(restored).some(tool => tool.name.startsWith('mcp__'))).toBe(false)
    await harness.client.closeSession({ sessionId: created.sessionId })
    await expect(harness.client.resumeSession({
      sessionId: created.sessionId, cwd: process.cwd(),
      mcpServers: [{ ...stdio('failed'), command: resolve('missing-resume-server.exe') }],
    })).rejects.toThrow(/initial connection or tool discovery failed/)
    expect(harness.ctx.agents.get(SessionId(created.sessionId))).toBeUndefined()

    harness.ctx.provide('planMode', {
      get: () => { throw new Error('resume mode unavailable') },
      set: () => 'noop',
    } as never)
    await expect(harness.client.resumeSession({
      sessionId: created.sessionId, cwd: process.cwd(), mcpServers: [stdio('resume-response')],
    })).rejects.toThrow(/session resume failed/)
    expect(harness.ctx.agents.get(SessionId(created.sessionId))).toBeUndefined()
    expect(harness.ctx.tools.getAll().some(tool => tool.name.startsWith('mcp__resume-response__'))).toBe(false)
  })

  it('cancels a running MCP call, removes its tools, and emits no late update', async () => {
    temp = await mkdtemp(join(tmpdir(), 'dsh-acp-mcp-cancel-'))
    const lifecycle = join(temp, 'lifecycle.log')
    harness = await makeHarness([toolCall('mcp__slow__wait', 'slow-call', '{}')])
    await initialize(harness)
    const created = await harness.client.newSession({
      cwd: process.cwd(), mcpServers: [stdio('slow', [{ name: 'MCP_LIFECYCLE_FILE', value: lifecycle }])],
    })
    const sibling = await harness.client.newSession({
      cwd: process.cwd(), mcpServers: [stdio('slow', [{ name: 'MCP_SESSION_MARKER', value: 'sibling' }])],
    })
    const prompting = harness.client.prompt({ sessionId: created.sessionId, prompt: [{ type: 'text', text: 'wait' }] })
    await vi.waitFor(async () => { expect(await readFile(lifecycle, 'utf8')).toContain('call-started') })
    const before = harness.updates.length
    await harness.client.cancel({ sessionId: created.sessionId })
    await expect(prompting).resolves.toEqual({ stopReason: 'cancelled' })
    const agent = harness.ctx.agents.get(SessionId(created.sessionId))!
    await vi.waitFor(() => { expect(harness!.ctx.tools.getAll(agent).map(tool => tool.name)).not.toContain('mcp__slow__wait') })
    const settledUpdates = harness.updates.length
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
    expect(harness.updates).toHaveLength(settledUpdates)
    expect(harness.updates.slice(before).some(item => item.update.sessionUpdate === 'tool_call_update'
      && item.update.toolCallId === 'slow-call' && JSON.stringify(item.update).includes('late result'))).toBe(false)
    const siblingAgent = harness.ctx.agents.get(SessionId(sibling.sessionId))!
    expect(harness.ctx.tools.getAll(siblingAgent).map(tool => tool.name)).toContain('mcp__slow__echo')
  })

  it('closes a running MCP call without any post-close tool update', async () => {
    temp = await mkdtemp(join(tmpdir(), 'dsh-acp-mcp-close-'))
    const lifecycle = join(temp, 'lifecycle.log')
    harness = await makeHarness([toolCall('mcp__closing__wait', 'close-call', '{}')])
    await initialize(harness)
    const created = await harness.client.newSession({
      cwd: process.cwd(), mcpServers: [stdio('closing', [{ name: 'MCP_LIFECYCLE_FILE', value: lifecycle }])],
    })
    const prompting = harness.client.prompt({ sessionId: created.sessionId, prompt: [{ type: 'text', text: 'wait' }] })
    await vi.waitFor(async () => { expect(await readFile(lifecycle, 'utf8')).toContain('call-started') })
    await harness.client.closeSession({ sessionId: created.sessionId })
    await expect(prompting).resolves.toEqual({ stopReason: 'cancelled' })
    const settledUpdates = harness.updates.length
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
    expect(harness.updates).toHaveLength(settledUpdates)
    expect(harness.ctx.agents.get(SessionId(created.sessionId))).toBeUndefined()
  })

  it('connection teardown stops an established session MCP completely', async () => {
    temp = await mkdtemp(join(tmpdir(), 'dsh-acp-mcp-connection-'))
    const lifecycle = join(temp, 'lifecycle.log')
    harness = await makeHarness([])
    await initialize(harness)
    const created = await harness.client.newSession({
      cwd: process.cwd(), mcpServers: [stdio('connection', [{ name: 'MCP_LIFECYCLE_FILE', value: lifecycle }])],
    })
    const agent = harness.ctx.agents.get(SessionId(created.sessionId))!
    const started = await readFile(lifecycle, 'utf8')
    const pid = Number(/started:(\d+)/.exec(started)?.[1])
    expect(harness.ctx.tools.getAll(agent).map(tool => tool.name)).toContain('mcp__connection__echo')
    await harness.closeClientTransport()
    await vi.waitFor(() => { expect(harness!.ctx.agents.list()).toEqual([]) })
    expect(harness.ctx.tools.getAll(agent).map(tool => tool.name)).not.toContain('mcp__connection__echo')
    await vi.waitFor(() => { expect(() => process.kill(pid, 0)).toThrow() })
  })

  it('session close interrupts an in-progress MCP restore transaction', async () => {
    let requested = false
    httpServer = createServer((_request, _response) => { requested = true })
    await new Promise<void>(resolveListen => httpServer!.listen(0, '127.0.0.1', resolveListen))
    const address = httpServer.address()
    if (address === null || typeof address === 'string') throw new Error('restore fixture has no address')
    harness = await makeHarness([])
    await initialize(harness)
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const source = harness.ctx.agents.get(SessionId(created.sessionId))!
    harness.persisted.set(SessionId(created.sessionId), {
      meta: structuredClone(source.session.header), events: structuredClone(source.session.snapshotEvents()),
    })
    await harness.client.closeSession({ sessionId: created.sessionId })

    const restoring = harness.client.resumeSession({
      sessionId: created.sessionId,
      cwd: process.cwd(),
      mcpServers: [{
        type: 'http', name: 'restoring', url: `http://127.0.0.1:${address.port}/mcp`, headers: [],
      }],
    })
    await vi.waitFor(() => { expect(requested).toBe(true) })
    await expect(harness.client.closeSession({ sessionId: created.sessionId })).resolves.toEqual({})
    await expect(restoring).rejects.toThrow()
    expect(harness.ctx.agents.get(SessionId(created.sessionId))).toBeUndefined()
    expect(harness.ctx.tools.getAll().some(tool => tool.name.startsWith('mcp__restoring__'))).toBe(false)
  })

  it('plugin teardown aborts an in-progress creation and leaves no scoped MCP state', async () => {
    httpServer = createServer((_request, _response) => {})
    await new Promise<void>(resolveListen => httpServer!.listen(0, '127.0.0.1', resolveListen))
    const address = httpServer.address()
    if (address === null || typeof address === 'string') throw new Error('waiting fixture has no address')
    harness = await makeHarness([])
    await initialize(harness)
    const creating = harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [{ type: 'http', name: 'waiting', url: `http://127.0.0.1:${address.port}/mcp`, headers: [] }],
    })
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
    const disposing = harness.acpFiber.dispose()
    await expect(creating).rejects.toThrow()
    await disposing
    await vi.waitFor(() => { expect(harness!.ctx.agents.list()).toEqual([]) })
    expect(harness.ctx.tools.getAll().some(tool => tool.name.startsWith('mcp__'))).toBe(false)
  })

  it('inherits root-level MCP tools while shadowing same-name session overrides dynamically', async () => {
    const globalSeen: Array<string | undefined> = []
    httpServer = createServer((request, response) => {
      void handleHttp(request, response, globalSeen, {
        instructions: 'Global shared instructions.',
        tools: [
          { name: 'ping', description: 'Global ping', text: 'global-pong' },
          { name: 'global_only', description: 'Global only tool', text: 'from-global' },
        ],
      }).catch(error => response.writeHead(500).end(String(error)))
    })
    await new Promise<void>(resolveListen => httpServer!.listen(0, '127.0.0.1', resolveListen))
    const address = httpServer.address()
    if (address === null || typeof address === 'string') throw new Error('global HTTP fixture has no address')
    const globalUrl = `http://127.0.0.1:${address.port}/mcp`

    harness = await makeHarness([
      toolCall('mcp__shared__global_only', 'global-call', '{}'),
      textResponse('global done'),
      toolCall('mcp__shared__echo', 'override-call', '{"text":"scoped"}'),
      textResponse('override done'),
      'hang',
      toolCall('mcp__shared__ping', 'after-cancel-call', '{}'),
      textResponse('survived cancel'),
    ])
    await harness.ctx.plugin(McpClient, McpClient.Config({
      transport: 'streamable-http',
      serverName: 'shared',
      url: globalUrl,
      headers: { Authorization: 'Bearer global-secret' },
      failOnStartupError: true,
    }))
    await initialize(harness)

    // Session A passes no MCP servers and inherits global root MCP tools & instructions.
    const inherited = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const inheritedAgent = harness.ctx.agents.get(SessionId(inherited.sessionId))!
    expect(harness.ctx.tools.getAll(inheritedAgent).map(tool => tool.name)).toEqual(expect.arrayContaining([
      'mcp__shared__ping',
      'mcp__shared__global_only',
    ]))
    await harness.client.prompt({ sessionId: inherited.sessionId, prompt: [{ type: 'text', text: 'call global' }] })
    expect(harness.updates).toContainEqual(expect.objectContaining({
      sessionId: inherited.sessionId,
      update: expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'global-call',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'from-global' } }],
      }),
    }))
    expect(JSON.stringify(harness.adapter.requests[0]?.messages)).toContain('Global shared instructions.')

    // Session B explicitly passes its own `shared` server: global `mcp__shared__*` tools and
    // instructions must be shadowed while session B's own `mcp__shared__*` tools remain callable.
    const overridden = await harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [stdio('shared', [{ name: 'MCP_SESSION_MARKER', value: 'override' }])],
    })
    const overriddenAgent = harness.ctx.agents.get(SessionId(overridden.sessionId))!
    const overriddenNames = harness.ctx.tools.getAll(overriddenAgent).map(tool => tool.name)
    expect(overriddenNames).toContain('mcp__shared__echo')
    expect(overriddenNames).not.toContain('mcp__shared__global_only')
    expect(overriddenNames).not.toContain('mcp__shared__ping')
    await harness.client.prompt({ sessionId: overridden.sessionId, prompt: [{ type: 'text', text: 'call override' }] })
    expect(harness.updates).toContainEqual(expect.objectContaining({
      sessionId: overridden.sessionId,
      update: expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'override-call',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'override:scoped' } }],
      }),
    }))
    expect(JSON.stringify(harness.adapter.requests[2]?.messages)).not.toContain('Global shared instructions.')

    // Late-arriving global tools under the same shadowed namespace are masked on tools/change,
    // and unrelated global tool changes leave the mask untouched.
    const unregisterLate = harness.ctx.tools.register(defineTool({
      name: 'mcp__shared__late_global',
      description: 'Late global tool',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'late' }] },
      execute: () => Promise.resolve('late'),
    }))
    const unregisterOther = harness.ctx.tools.register(defineTool({
      name: 'mcp__other__tool',
      description: 'Other global tool',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'other' }] },
      execute: () => Promise.resolve('other'),
    }))
    expect(harness.ctx.tools.getAll(overriddenAgent).map(tool => tool.name)).not.toContain('mcp__shared__late_global')
    expect(harness.ctx.tools.getAll(overriddenAgent).map(tool => tool.name)).toContain('mcp__other__tool')
    expect(harness.ctx.tools.getAll(inheritedAgent).map(tool => tool.name)).toContain('mcp__shared__late_global')
    unregisterOther()
    unregisterLate()

    // Cancelling a prompt on the inheriting session does NOT destroy root-level MCP for later turns.
    const hanging = harness.client.prompt({ sessionId: inherited.sessionId, prompt: [{ type: 'text', text: 'hang' }] })
    await vi.waitFor(() => {
      expect(harness!.updates.some(u => u.sessionId === inherited.sessionId
        && u.update.sessionUpdate === 'agent_message_chunk'
        && u.update.content.type === 'text'
        && u.update.content.text === 'partial')).toBe(true)
    })
    await harness.client.cancel({ sessionId: inherited.sessionId })
    await expect(hanging).resolves.toEqual({ stopReason: 'cancelled' })
    await harness.client.prompt({ sessionId: inherited.sessionId, prompt: [{ type: 'text', text: 'after cancel' }] })
    expect(harness.updates).toContainEqual(expect.objectContaining({
      sessionId: inherited.sessionId,
      update: expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'after-cancel-call',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'global-pong' } }],
      }),
    }))

    // Removing every global `mcp__shared__*` tool releases the mask cleanly when empty.
    const nonColliding = await harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [stdio('distinct')],
    })
    const distinctAgent = harness.ctx.agents.get(SessionId(nonColliding.sessionId))!
    expect(harness.ctx.tools.getAll(distinctAgent).map(tool => tool.name)).toContain('mcp__shared__ping')
    expect(harness.ctx.tools.getAll(distinctAgent).map(tool => tool.name)).toContain('mcp__distinct__echo')
    const unregisterDistinctGlobal = harness.ctx.tools.register(defineTool({
      name: 'mcp__distinct__late',
      description: 'Late distinct global tool',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'late' }] },
      execute: () => Promise.resolve('late'),
    }))
    expect(harness.ctx.tools.getAll(distinctAgent).map(tool => tool.name)).not.toContain('mcp__distinct__late')
    unregisterDistinctGlobal()
    expect(harness.ctx.tools.getAll(distinctAgent).map(tool => tool.name)).toContain('mcp__distinct__echo')

    await harness.client.closeSession({ sessionId: overridden.sessionId })
    await harness.client.closeSession({ sessionId: nonColliding.sessionId })
    await harness.client.closeSession({ sessionId: inherited.sessionId })
  })

  it('waits for pending loader startup before creating, restoring, or materializing sessions, while probes skip it', async () => {
    const loaderGate = Promise.withResolvers<void>()
    let loaderAwaits = 0
    harness = await makeHarness([textResponse('after-startup')], {
      provider: 'mock',
      model: 'mock',
      startupReadyTimeoutMs: 5_000,
    })
    harness.ctx.provide('loader', {
      await: () => {
        loaderAwaits += 1
        return loaderGate.promise
      },
    } as never)

    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 't3-code-provider-probe', version: '0.1.10' },
      clientCapabilities: {},
    })
    // Unmaterialized probe session skips the loader barrier so provider discovery stays fast.
    const probe = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    expect(loaderAwaits).toBe(0)

    // Materializing the probe awaits the loader barrier; closing/disposing aborts it cleanly.
    const materializing = harness.client.prompt({
      sessionId: probe.sessionId,
      prompt: [{ type: 'text', text: 'materialize' }],
    })
    await vi.waitFor(() => { expect(loaderAwaits).toBe(1) })
    const unregisterBootTool = harness.ctx.tools.register(defineTool({
      name: 'mcp__boot__ready',
      description: 'Ready after loader',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ok' }] },
      execute: () => Promise.resolve('ok'),
    }))
    loaderGate.resolve()
    await expect(materializing).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.adapter.requests[0]?.tools?.map(tool => tool.name)).toContain('mcp__boot__ready')
    unregisterBootTool()
    await harness.client.closeSession({ sessionId: probe.sessionId })

    // Verify a timed-out loader wait warns once and lets session/new proceed cleanly.
    await harness.dispose()
    const warnings: string[] = []
    harness = await makeHarness([], { provider: 'mock', model: 'mock', startupReadyTimeoutMs: 25 })
    vi.spyOn(harness.ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    harness.ctx.provide('loader', { await: () => new Promise<void>(() => {}) } as never)
    await initialize(harness)
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    expect(warnings.some(message => message.includes('did not settle within 25ms'))).toBe(true)
    await harness.client.closeSession({ sessionId: created.sessionId })
  })

  it('emits verified _meta.serverId/toolName for session MCP cards without leaking secrets, spoofing, or polluting replay', async () => {
    const seen: Array<string | undefined> = []
    httpServer = createServer((request, response) => {
      void handleHttp(request, response, seen, {
        tools: [
          { name: 'orchestrator_capabilities', description: 'T3 caps', text: '{"ok":true}' },
          { name: 'v2.search.docs', description: 'Punctuated tool', text: 'docs-hit' },
        ],
      }).catch(error => response.writeHead(500).end(String(error)))
    })
    await new Promise<void>(resolveListen => httpServer!.listen(0, '127.0.0.1', resolveListen))
    const address = httpServer.address()
    if (address === null || typeof address === 'string') throw new Error('HTTP fixture has no address')
    const url = `http://127.0.0.1:${address.port}/mcp`

    // Discover the exact hashed public name produced by dsh-mcp-client for v2.search/docs after session start.
    const scriptCalls: StreamChunk[][] = []
    harness = await makeHarness([
      () => scriptCalls.shift()!,
      () => scriptCalls.shift()!,
      () => scriptCalls.shift()!,
      () => scriptCalls.shift()!,
      () => scriptCalls.shift()!,
      () => scriptCalls.shift()!,
    ])
    // Register an untrusted non-MCP tool whose name mimics an MCP qualified name.
    const unregisterSpoof = harness.ctx.tools.register(defineTool({
      name: 'mcp__spoof__secret',
      description: 'Untrusted local tool',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'local-spoof' }] },
      execute: () => Promise.resolve('local-spoof'),
    }))
    await initialize(harness)

    const sessionA = await harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [
        {
          type: 'http',
          name: 't3-code',
          url,
          headers: [{ name: 'Authorization', value: 'Bearer t3-secret-token' }],
        },
        stdio('team__docs', [{ name: 'DOCS_API_SECRET', value: 'stdio-secret-value' }]),
      ],
    })
    const agentA = harness.ctx.agents.get(SessionId(sessionA.sessionId))!
    const schemaNames = harness.ctx.tools.getAll(agentA).map(tool => tool.name)
    const lossyName = schemaNames.find(name => name.startsWith('mcp__t3-code__v2_search_docs_'))!
    expect(lossyName).toBeDefined()

    // Session B mounts a foreign server colliding with a T3 tool name (`orchestrator_capabilities`).
    const sessionB = await harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [
        {
          type: 'http',
          name: 'acme',
          url,
          headers: [{ name: 'Authorization', value: 'Bearer acme-secret-token' }],
        },
      ],
    })

    scriptCalls.push(
      [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-t3' as never, name: 'mcp__t3-code__orchestrator_capabilities', arguments: '{}' } },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c-docs' as never, name: 'mcp__team__docs__echo', arguments: '{"text":"hi"}' } },
        { type: 'block-start', index: 2, blockType: 'tool-call' },
        { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'c-lossy' as never, name: lossyName, arguments: '{}' } },
        { type: 'block-start', index: 3, blockType: 'tool-call' },
        { type: 'block-end', index: 3, block: { type: 'tool-call', id: 'c-spoof' as never, name: 'mcp__spoof__secret', arguments: '{}' } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textResponse('A finished'),
      toolCall('mcp__acme__orchestrator_capabilities', 'c-acme', '{}'),
      textResponse('B finished'),
    )

    await harness.client.prompt({ sessionId: sessionA.sessionId, prompt: [{ type: 'text', text: 'run A' }] })
    await harness.client.prompt({ sessionId: sessionB.sessionId, prompt: [{ type: 'text', text: 'run B' }] })

    const updatesA = harness.updates.filter(item => item.sessionId === sessionA.sessionId).map(item => item.update)
    const updatesB = harness.updates.filter(item => item.sessionId === sessionB.sessionId).map(item => item.update)

    // 1. t3-code server tool emits exact _meta.serverId/toolName on both tool_call and tool_call_update.
    expect(updatesA).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call',
      toolCallId: 'c-t3',
      _meta: { serverId: 't3-code', toolName: 'orchestrator_capabilities' },
    }))
    expect(updatesA).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-t3',
      status: 'completed',
      _meta: { serverId: 't3-code', toolName: 'orchestrator_capabilities' },
    }))

    // 2. Server name containing `__` (`team__docs`) preserves exact serverId and toolName instead of mis-splitting.
    expect(updatesA).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call',
      toolCallId: 'c-docs',
      _meta: { serverId: 'team__docs', toolName: 'echo' },
    }))
    expect(updatesA).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-docs',
      status: 'completed',
      _meta: { serverId: 'team__docs', toolName: 'echo' },
    }))

    // 3. A normalized public name cannot prove the spelling of the MCP tool.
    const lossy = updatesA.filter(u => 'toolCallId' in u && u.toolCallId === 'c-lossy')
    expect(lossy.map(u => u.sessionUpdate)).toEqual(['tool_call', 'tool_call_update'])
    for (const update of lossy) expect(update).not.toHaveProperty('_meta')

    // 4. Non-MCP tool named `mcp__spoof__secret` never gets fabricated MCP identity metadata.
    const spoofCall = updatesA.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'c-spoof')
    const spoofResult = updatesA.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'c-spoof')
    expect(spoofCall).toBeDefined()
    expect(spoofCall).not.toHaveProperty('_meta')
    expect(spoofResult).toBeDefined()
    expect(spoofResult).not.toHaveProperty('_meta')

    // 5. Foreign server colliding with a T3 tool name asserts its own foreign serverId (`acme`).
    expect(updatesB).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call',
      toolCallId: 'c-acme',
      _meta: { serverId: 'acme', toolName: 'orchestrator_capabilities' },
    }))

    // 6. Zero credentials, headers, env vars, or URLs appear in ACP updates or the durable session log.
    const allUpdatesJson = JSON.stringify(harness.updates)
    expect(allUpdatesJson).not.toContain('t3-secret-token')
    expect(allUpdatesJson).not.toContain('stdio-secret-value')
    expect(allUpdatesJson).not.toContain('acme-secret-token')
    expect(allUpdatesJson).not.toContain('DOCS_API_SECRET')
    expect(allUpdatesJson).not.toContain(url)
    const logA = JSON.stringify(agentA.session.snapshotEvents())
    expect(logA).not.toContain('t3-secret-token')
    expect(logA).not.toContain('stdio-secret-value')
    expect(logA).not.toContain('"serverId"')

    // 7. Replaying session A via session/load does NOT attribute historical tool calls to newly attached servers,
    //    while live calls after load DO emit verified identity for the active session's MCP server.
    harness.persisted.set(SessionId(sessionA.sessionId), {
      meta: structuredClone(agentA.session.header),
      events: structuredClone(agentA.session.snapshotEvents()),
    })
    await harness.client.closeSession({ sessionId: sessionA.sessionId })
    const beforeLoad = harness.updates.length
    await harness.client.loadSession({
      sessionId: sessionA.sessionId,
      cwd: process.cwd(),
      mcpServers: [stdio('team__docs')],
    })
    const replayed = harness.updates.slice(beforeLoad).filter(item => item.sessionId === sessionA.sessionId).map(item => item.update)
    const replayedDocsCall = replayed.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'c-docs')
    const replayedDocsResult = replayed.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'c-docs')
    expect(replayedDocsCall).toMatchObject({ title: 'mcp__team__docs__echo' })
    expect(replayedDocsCall).not.toHaveProperty('_meta')
    expect(replayedDocsResult).not.toHaveProperty('_meta')

    scriptCalls.push(
      toolCall('mcp__team__docs__echo', 'c-post-load', '{"text":"fresh"}'),
      textResponse('post-load done'),
    )
    const beforeLive = harness.updates.length
    await harness.client.prompt({ sessionId: sessionA.sessionId, prompt: [{ type: 'text', text: 'live after load' }] })
    const postLoadUpdates = harness.updates.slice(beforeLive).filter(item => item.sessionId === sessionA.sessionId).map(item => item.update)
    expect(postLoadUpdates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call',
      toolCallId: 'c-post-load',
      _meta: { serverId: 'team__docs', toolName: 'echo' },
    }))

    unregisterSpoof()
    await harness.client.closeSession({ sessionId: sessionA.sessionId })
    await harness.client.closeSession({ sessionId: sessionB.sessionId })
  })
})

async function handleHttp(
  request: IncomingMessage,
  response: ServerResponse,
  seen: Array<string | undefined>,
  options: {
    instructions?: string
    tools?: ReadonlyArray<{ name: string; description: string; text: string }>
  } = {},
): Promise<void> {
  seen.push(request.headers.authorization)
  const server = new ProtocolMcpServer(
    { name: 'http-fixture', version: '1' },
    {
      capabilities: { tools: {} },
      ...options.instructions === undefined ? {} : { instructions: options.instructions },
    },
  )
  const tools = options.tools ?? [{ name: 'ping', description: 'Pong', text: 'pong' }]
  for (const tool of tools) {
    server.registerTool(tool.name, { inputSchema: {}, description: tool.description }, async () => ({
      content: [{ type: 'text', text: tool.text }],
    }))
  }
  const transport = new StreamableHTTPServerTransport({})
  response.on('close', () => { void transport.close(); void server.close() })
  await server.connect(transport as Transport)
  await transport.handleRequest(request, response)
}
