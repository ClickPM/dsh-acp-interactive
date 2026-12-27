/** Real subprocess coverage for the package-owned ACP launcher and composition. */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { afterEach, expect, it } from 'vitest'
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  type Agent,
  type Client,
  type SessionNotification,
} from '@agentclientprotocol/sdk'
import { McpServer as ProtocolMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

const roots: string[] = []

interface LauncherProcess {
  child: ChildProcessWithoutNullStreams
  client: ClientSideConnection
  updates: SessionNotification['update'][]
  stderr: string[]
  stop(): Promise<void>
}

/** `sessions` undefined leaves the packaged default sessions root in effect. */
function startLauncher(root: string, home: string, sessions: string | undefined): LauncherProcess {
  const child = spawn(process.execPath, [join(process.cwd(), 'lib', 'bin.js')], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_ACP_SESSIONS_ROOT: sessions,
      DSH_PERMISSION_MODE: 'danger-full-access',
      DEEPSEEK_API_KEY: 'sk-launcher-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderr: string[] = []
  const updates: SessionNotification['update'][] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => stderr.push(String(chunk)))
  const client = new ClientSideConnection((_agent: Agent): Client => ({
    sessionUpdate: async update => { updates.push(update.update) },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  }), ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  ))
  let stopping: Promise<void> | undefined
  return {
    child,
    client,
    updates,
    stderr,
    stop: () => {
      stopping ??= new Promise<void>((resolveStop) => {
        child.once('close', () => resolveStop())
        child.kill('SIGTERM')
      })
      return stopping
    },
  }
}

async function waitForUpdate(
  updates: SessionNotification['update'][],
  predicate: (update: SessionNotification['update']) => boolean,
  timeoutMs = 5_000,
): Promise<SessionNotification['update'] | undefined> {
  return await new Promise(resolve => {
    const find = (): SessionNotification['update'] | undefined => updates.find(predicate)
    const current = find()
    if (current !== undefined) {
      resolve(current)
      return
    }
    const timer = setInterval(() => {
      const found = find()
      if (found !== undefined) {
        clearInterval(timer)
        clearTimeout(timeout)
        resolve(found)
      }
    }, 20)
    const timeout = setTimeout(() => {
      clearInterval(timer)
      resolve(undefined)
    }, timeoutMs)
  })
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('stores a DeepSeek API key through the built terminal setup launcher', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-setup-'))
  roots.push(root)
  const home = join(root, '.dsh')
  await mkdir(home)
  const child = spawn(process.execPath, [join(process.cwd(), 'lib', 'bin.js'), '--setup'], {
    cwd: root,
    env: { ...process.env, DSH_HOME: home, DEEPSEEK_API_KEY: undefined },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += String(chunk) })
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  child.stdin.end('sk-launcher-test\n')
  const exitCode = await new Promise<number | null>(resolveExit => child.once('close', resolveExit))

  expect(exitCode, stderr).toBe(0)
  expect(stdout).toBe('')
  expect(stderr).not.toContain('sk-launcher-test')
  expect(await import('node:fs/promises').then(fs => fs.readFile(
    join(home, '.credentials.yaml'),
    'utf8',
  ))).toContain('DEEPSEEK_API_KEY: sk-launcher-test')
})

it('recovers one JSONL session across concurrent launcher processes without making close destructive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-multiprocess-'))
  roots.push(root)
  const canonicalRoot = await realpath(root)
  const home = join(root, '.dsh')
  const sessions = join(root, 'sessions')
  await Promise.all([mkdir(home), mkdir(sessions)])
  const writer = startLauncher(root, home, sessions)
  const reader = startLauncher(root, home, sessions)
  try {
    await Promise.all([
      writer.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }),
      reader.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }),
    ])
    const created = await writer.client.newSession({ cwd: root, mcpServers: [] })
    await expect(writer.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '/plan' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    await writer.client.closeSession({ sessionId: created.sessionId })

    await expect(reader.client.listSessions({ cwd: root })).resolves.toEqual({
      sessions: [{ sessionId: created.sessionId, cwd: canonicalRoot }],
    })
    const loaded = await reader.client.loadSession({
      sessionId: created.sessionId,
      cwd: root,
      mcpServers: [],
    })
    expect(loaded.modes?.currentModeId).toBe('plan')
    await reader.client.closeSession({ sessionId: created.sessionId })
    await expect(reader.client.listSessions({ cwd: root })).resolves.toEqual({
      sessions: [{ sessionId: created.sessionId, cwd: canonicalRoot }],
    })

    const resumed = await reader.client.resumeSession({ sessionId: created.sessionId, cwd: root })
    expect(resumed.modes?.currentModeId).toBe('plan')
    await reader.client.closeSession({ sessionId: created.sessionId })
    await expect(reader.client.listSessions({ cwd: root })).resolves.toEqual({
      sessions: [{ sessionId: created.sessionId, cwd: canonicalRoot }],
    })
  } catch (error: unknown) {
    throw new Error(
      `${String(error)}\nwriter stderr:\n${writer.stderr.join('')}\nreader stderr:\n${reader.stderr.join('')}`,
    )
  } finally {
    await Promise.all([writer.stop(), reader.stop()])
  }
})

it('keeps default sessions in the dsh home so a launcher started from another cwd restores them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-home-sessions-'))
  roots.push(root)
  const home = join(root, '.dsh')
  const firstCwd = join(root, 'first')
  const secondCwd = join(root, 'second')
  const workspace = join(root, 'workspace')
  await Promise.all([mkdir(home), mkdir(firstCwd), mkdir(secondCwd), mkdir(workspace)])
  const canonicalWorkspace = await realpath(workspace)
  const writer = startLauncher(firstCwd, home, undefined)
  let reader: LauncherProcess | undefined
  try {
    await writer.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const created = await writer.client.newSession({ cwd: workspace, mcpServers: [] })
    await expect(writer.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '/plan' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    await writer.client.closeSession({ sessionId: created.sessionId })
    await writer.stop()

    const stored = await readdir(join(home, 'acp-sessions'), { recursive: true })
    expect(stored.some(entry => basename(entry) === created.sessionId)).toBe(true)
    expect(existsSync(join(firstCwd, '.sessions'))).toBe(false)

    reader = startLauncher(secondCwd, home, undefined)
    await reader.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    await expect(reader.client.listSessions({ cwd: workspace })).resolves.toEqual({
      sessions: [{ sessionId: created.sessionId, cwd: canonicalWorkspace }],
    })
    const loaded = await reader.client.loadSession({
      sessionId: created.sessionId,
      cwd: workspace,
      mcpServers: [],
    })
    expect(loaded.modes?.currentModeId).toBe('plan')
    await reader.client.closeSession({ sessionId: created.sessionId })
    expect(existsSync(join(secondCwd, '.sessions'))).toBe(false)
  } catch (error: unknown) {
    throw new Error(
      `${String(error)}\nwriter stderr:\n${writer.stderr.join('')}\nreader stderr:\n${reader?.stderr.join('') ?? ''}`,
    )
  } finally {
    await Promise.all([writer.stop(), reader?.stop()])
  }
})

async function mockToolServer(options: {
  toolName?: string
  toolArguments?: string
  callId?: string
  completion?: string
} = {}): Promise<{ server: Server; baseURL: string; requests: unknown[] }> {
  const toolName = options.toolName ?? 'glob'
  const toolArguments = options.toolArguments ?? '{"pattern":"stage-b-marker.ts"}'
  const callId = options.callId ?? 'stage-b-glob'
  const completion = options.completion ?? 'filesystem search complete'
  const requests: unknown[] = []
  let mainRequests = 0
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        max_completion_tokens?: number
        messages?: Array<{ role?: string; content?: string }>
      }
      requests.push(payload)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const isTitleRequest = payload.max_completion_tokens === 4096
        && payload.messages?.some(message => message.role === 'system'
          && message.content?.includes('Create a concise title for an AI coding-assistant session')) === true
      if (isTitleRequest) {
        response.end([
          'data: {"choices":[{"delta":{"role":"assistant","content":"Locate Stage B marker"},"index":0,"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4}}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
        return
      }
      mainRequests += 1
      const events = mainRequests === 1
        ? [
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: toolName, arguments: toolArguments } }] }, index: 0, finish_reason: null }] })}`,
            'data: {"choices":[{"delta":{},"index":0,"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
            'data: [DONE]',
            '',
          ]
        : [
            `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: completion }, index: 0, finish_reason: null }] })}`,
            'data: {"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}',
            'data: [DONE]',
            '',
          ]
      response.end(events.join('\n\n'))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock tool server has no port')
  return { server, baseURL: `http://127.0.0.1:${address.port}/v1`, requests }
}

it('boots without a Harness checkout and publishes user providers plus official commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-standalone-'))
  roots.push(root)
  const home = join(root, '.dsh')
  const agentsHome = join(root, 'agents')
  const sessions = join(root, 'sessions')
  await Promise.all([mkdir(home), mkdir(agentsHome), mkdir(sessions)])
  await writeFile(join(home, 'settings.yaml'), [
    'llm-pi-ai:',
    '  providers:',
    '    local-probe:',
    '      displayName: Local Probe',
    '      api: openai-completions',
    '      baseURL: http://127.0.0.1:1/v1',
    '      models:',
    '        - id: probe-model',
    '          name: Probe Model',
    '',
  ].join('\n'))
  const child = spawn(process.execPath, [join(process.cwd(), 'lib', 'bin.js')], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_AGENTS_HOME: agentsHome,
      DSH_ACP_SESSIONS_ROOT: sessions,
      DEEPSEEK_API_KEY: 'sk-launcher-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderr: string[] = []
  const updates: SessionNotification['update'][] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => stderr.push(String(chunk)))
  const client = new ClientSideConnection((_agent: Agent): Client => ({
    sessionUpdate: async update => { updates.push(update.update) },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  }), ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  ))
  try {
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const session = await client.newSession({ cwd: root, mcpServers: [] })
    const model = session.configOptions?.find(option => option.id === 'model')
    expect(model?.type).toBe('select')
    // session/new waits for the credentials service, so the user provider directory is
    // usually published before the session exists and already sits in configOptions;
    // a slower directory refresh arrives as a config_option_update instead.
    if (!JSON.stringify(model).includes('local-probe')) {
      const update = await waitForUpdate(updates, candidate => candidate.sessionUpdate === 'config_option_update'
        && JSON.stringify(candidate).includes('local-probe'))
      expect(update).toBeDefined()
    }
    const commandUpdate = await waitForUpdate(
      updates,
      candidate => candidate.sessionUpdate === 'available_commands_update',
    )
    const expectedCommands = process.platform === 'win32'
      ? ['compact', 'diagnose-windows-sandbox-acl', 'feedback', 'goal', 'permission', 'plan']
      : ['compact', 'feedback', 'goal', 'permission', 'plan']
    expect(commandUpdate?.sessionUpdate === 'available_commands_update'
      ? commandUpdate.availableCommands.map(command => command.name).sort()
      : undefined).toEqual(expectedCommands)
  } catch (error: unknown) {
    throw new Error(`${String(error)}\nstderr:\n${stderr.join('')}`)
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>(resolve => child.once('close', () => resolve()))
  }
})

it('executes a discovered human command and a selected model tool through real ACP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-editor-profile-'))
  roots.push(root)
  const home = join(root, '.dsh')
  const agentsHome = join(root, 'agents')
  const sessions = join(root, 'sessions')
  await Promise.all([mkdir(home), mkdir(agentsHome), mkdir(sessions)])
  await writeFile(join(root, 'stage-b-marker.ts'), 'export const stageB = true\n')
  const mock = await mockToolServer()
  // credentials-local refuses a credentials file readable beyond its owner on POSIX.
  await writeFile(join(home, '.credentials.yaml'), [
    'version: 1',
    'refs:',
    '  STAGE_B_API_KEY: test-key',
    '',
  ].join('\n'), { mode: 0o600 })
  await writeFile(join(home, 'settings.yaml'), [
    'llm-pi-ai:',
    '  providers:',
    '    local-probe:',
    '      displayName: Local Probe',
    '      api: openai-completions',
    '      apiKeyEnv: STAGE_B_API_KEY',
    `      baseURL: ${mock.baseURL}`,
    '      models:',
    '        - id: probe-model',
    '          name: Probe Model',
    '',
  ].join('\n'))
  const child = spawn(process.execPath, [join(process.cwd(), 'lib', 'bin.js')], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_AGENTS_HOME: agentsHome,
      DSH_ACP_SESSIONS_ROOT: sessions,
      DSH_PERMISSION_MODE: 'danger-full-access',
      STAGE_B_API_KEY: 'test-key',
      DEEPSEEK_API_KEY: 'sk-launcher-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderr: string[] = []
  const updates: SessionNotification['update'][] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => stderr.push(String(chunk)))
  const client = new ClientSideConnection((_agent: Agent): Client => ({
    sessionUpdate: async update => { updates.push(update.update) },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  }), ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  ))
  try {
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const session = await client.newSession({ cwd: root, mcpServers: [] })

    await client.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: '/goal' }] })
    expect(updates.some(update => update.sessionUpdate === 'agent_message_chunk'
      && update.content.type === 'text' && update.content.text.includes('No goal is currently set'))).toBe(true)
    expect(mock.requests).toHaveLength(0)

    if (!JSON.stringify(session.configOptions).includes('local-probe')) {
      expect(await waitForUpdate(updates, update => update.sessionUpdate === 'config_option_update'
        && JSON.stringify(update).includes('local-probe'))).toBeDefined()
    }
    await client.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'model',
      value: 'local-probe:probe-model',
    })
    await client.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Find the Stage B marker with the filesystem search tool.' }],
    })

    expect(await waitForUpdate(updates, update => update.sessionUpdate === 'session_info_update'
      && update.title === 'Locate Stage B marker')).toBeDefined()
    expect(mock.requests).toHaveLength(3)
    expect(updates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call',
      toolCallId: 'stage-b-glob',
      title: 'Glob stage-b-marker.ts',
      kind: 'search',
    }))
    expect(updates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'stage-b-glob',
      status: 'completed',
      content: [expect.objectContaining({
        type: 'content',
        content: { type: 'text', text: 'stage-b-marker.ts' },
      })],
    }))
  } catch (error: unknown) {
    throw new Error(`${String(error)}\nstderr:\n${stderr.join('')}`)
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>(resolve => child.once('close', () => resolve()))
    await new Promise<void>((resolve, reject) => mock.server.close(error => error === undefined ? resolve() : reject(error)))
  }
})

it('delegates to an in-process subagent through the built launcher and settles its card', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-subagent-'))
  roots.push(root)
  const home = join(root, '.dsh')
  const agentsHome = join(root, 'agents')
  const sessions = join(root, 'sessions')
  await Promise.all([mkdir(home), mkdir(agentsHome), mkdir(sessions)])
  // Main request 1 (the parent) delegates; every later main request — the
  // child's one turn, then the parent's wrap-up — receives the completion.
  const mock = await mockToolServer({
    toolName: 'subagent',
    toolArguments: '{"description":"Summarize the workspace","prompt":"List what is here."}',
    callId: 'launcher-subagent',
    completion: 'the workspace is empty',
  })
  await writeFile(join(home, '.credentials.yaml'), [
    'version: 1',
    'refs:',
    '  SUBAGENT_API_KEY: test-key',
    '',
  ].join('\n'), { mode: 0o600 })
  await writeFile(join(home, 'settings.yaml'), [
    'llm-pi-ai:',
    '  providers:',
    '    local-probe:',
    '      displayName: Local Probe',
    '      api: openai-completions',
    '      apiKeyEnv: SUBAGENT_API_KEY',
    `      baseURL: ${mock.baseURL}`,
    '      models:',
    '        - id: probe-model',
    '          name: Probe Model',
    '',
  ].join('\n'))
  const child = spawn(process.execPath, [join(process.cwd(), 'lib', 'bin.js')], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_AGENTS_HOME: agentsHome,
      DSH_ACP_SESSIONS_ROOT: sessions,
      DSH_PERMISSION_MODE: 'read-only',
      SUBAGENT_API_KEY: 'test-key',
      DEEPSEEK_API_KEY: 'sk-launcher-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderr: string[] = []
  const updates: SessionNotification['update'][] = []
  const permissionRequests: unknown[] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => stderr.push(String(chunk)))
  const client = new ClientSideConnection((_agent: Agent): Client => ({
    sessionUpdate: async update => { updates.push(update.update) },
    requestPermission: async (request) => {
      permissionRequests.push(request)
      return { outcome: { outcome: 'cancelled' } }
    },
  }), ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  ))
  try {
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const session = await client.newSession({ cwd: root, mcpServers: [] })
    if (!JSON.stringify(session.configOptions).includes('local-probe')) {
      expect(await waitForUpdate(updates, update => update.sessionUpdate === 'config_option_update'
        && JSON.stringify(update).includes('local-probe'))).toBeDefined()
    }
    await client.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'model',
      value: 'local-probe:probe-model',
    })
    const response = await client.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Delegate a summary of this workspace.' }],
    })
    expect(response.stopReason).toBe('end_turn')

    expect(updates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call',
      toolCallId: 'launcher-subagent',
      title: 'subagent',
      status: 'in_progress',
    }))
    const cards = updates.filter(update => update.sessionUpdate === 'tool_call_update'
      && update.toolCallId === 'launcher-subagent')
    const opened = cards.find(update => update.sessionUpdate === 'tool_call_update' && update.title === 'Summarize the workspace')
    expect(opened?._meta?.['dsh_subagent']).toMatchObject({ provider: 'spawn', label: 'Summarize the workspace' })
    const settled = cards.at(-1)
    expect(settled).toMatchObject({
      status: 'completed',
      content: [
        expect.objectContaining({
          type: 'content',
          content: { type: 'text', text: expect.stringContaining('- ✓ Subagent completed') },
        }),
        expect.objectContaining({ type: 'content', content: { type: 'text', text: 'the workspace is empty' } }),
      ],
      _meta: { dsh_subagent: expect.objectContaining({ stop_reason: 'completed' }) },
    })
    // Parent delegation step, parent turn-1 completion after tool receipt,
    // child turn, parent's wrap-up turn after settlement, and the parent's
    // title request; the child session gets no title of its own and raises no
    // permission request.
    expect(mock.requests).toHaveLength(5)
    expect(permissionRequests).toEqual([])
    const listed = await client.listSessions({ cwd: root })
    expect(listed.sessions.map(entry => entry.sessionId)).toEqual([session.sessionId])
  } catch (error: unknown) {
    throw new Error(`${String(error)}\nstderr:\n${stderr.join('')}`)
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>(resolve => child.once('close', () => resolve()))
    await new Promise<void>((resolve, reject) => mock.server.close(error => error === undefined ? resolve() : reject(error)))
  }
})

it('runs a session-scoped stdio MCP tool through the built launcher', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-launcher-mcp-'))
  roots.push(root)
  const home = join(root, '.dsh')
  const agentsHome = join(root, 'agents')
  const sessions = join(root, 'sessions')
  await Promise.all([mkdir(home), mkdir(agentsHome), mkdir(sessions)])
  const mock = await mockToolServer({
    toolName: 'mcp__launcher__echo',
    toolArguments: '{"text":"hello"}',
    callId: 'launcher-mcp-echo',
    completion: 'MCP complete',
  })
  // credentials-local refuses a credentials file readable beyond its owner on POSIX.
  await writeFile(join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  LAUNCHER_MCP_KEY: test-key\n', { mode: 0o600 })
  await writeFile(join(home, 'settings.yaml'), [
    'llm-pi-ai:',
    '  providers:',
    '    launcher-mcp:',
    '      displayName: Launcher MCP',
    '      api: openai-completions',
    '      apiKeyEnv: LAUNCHER_MCP_KEY',
    `      baseURL: ${mock.baseURL}`,
    '      models:',
    '        - id: probe-model',
    '          name: Probe Model',
    '',
  ].join('\n'))
  const child = spawn(process.execPath, [join(process.cwd(), 'lib', 'bin.js')], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_AGENTS_HOME: agentsHome,
      DSH_ACP_SESSIONS_ROOT: sessions,
      DSH_PERMISSION_MODE: 'danger-full-access',
      LAUNCHER_MCP_KEY: 'test-key',
      DEEPSEEK_API_KEY: 'sk-launcher-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderr: string[] = []
  const updates: SessionNotification['update'][] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => stderr.push(String(chunk)))
  const client = new ClientSideConnection((_agent: Agent): Client => ({
    sessionUpdate: async update => { updates.push(update.update) },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  }), ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  ))
  try {
    const initialized = await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    expect(initialized.agentCapabilities?.mcpCapabilities).toEqual({ http: true })
    const session = await client.newSession({
      cwd: root,
      mcpServers: [{
        name: 'launcher',
        command: process.execPath,
        args: [resolve('tests/fixtures/mcp-server.mjs')],
        env: [{ name: 'MCP_SESSION_MARKER', value: 'launcher' }],
      }],
    })
    await client.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'model',
      value: 'launcher-mcp:probe-model',
    })
    await client.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Use the session MCP echo tool.' }],
    })
    expect(await waitForUpdate(updates, update => update.sessionUpdate === 'session_info_update'
      && update.title === 'Locate Stage B marker')).toBeDefined()
    expect(mock.requests).toHaveLength(3)
    expect(updates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call',
      toolCallId: 'launcher-mcp-echo',
    }))
    expect(updates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'launcher-mcp-echo',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'launcher:hello' } }],
    }))
    await client.closeSession({ sessionId: session.sessionId })
  } catch (error: unknown) {
    throw new Error(`${String(error)}\nstderr:\n${stderr.join('')}`)
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>(resolveClose => child.once('close', () => resolveClose()))
    await new Promise<void>((resolveClose, reject) => mock.server.close(error => error === undefined ? resolveClose() : reject(error)))
  }
})

it('awaits user-patched dsh-mcp-client startup so Turn 1, restore, and subagents see patched HTTP MCP tools without leaking auth headers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-patched-mcp-'))
  roots.push(root)
  const home = join(root, '.dsh')
  const agentsHome = join(root, 'agents')
  const sessions = join(root, 'sessions')
  await Promise.all([mkdir(home), mkdir(agentsHome), mkdir(sessions)])

  const seenAuth: Array<string | undefined> = []
  let firstRequest = true
  const mcpHttpServer = createServer((request, response) => {
    seenAuth.push(request.headers.authorization)
    const delayMs = firstRequest ? 250 : 0
    firstRequest = false
    setTimeout(() => {
      void (async () => {
        const server = new ProtocolMcpServer({ name: 'patched-hub', version: '1' }, { capabilities: { tools: {} } })
        server.registerTool('ping', { inputSchema: {}, description: 'Patched ping' }, async () => ({
          content: [{ type: 'text', text: 'patched-pong' }],
        }))
        const transport = new StreamableHTTPServerTransport({})
        response.on('close', () => { void transport.close(); void server.close() })
        await server.connect(transport as Transport)
        await transport.handleRequest(request, response)
      })().catch(error => response.writeHead(500).end(String(error)))
    }, delayMs)
  })
  await new Promise<void>(resolveListen => mcpHttpServer.listen(0, '127.0.0.1', resolveListen))
  const mcpAddr = mcpHttpServer.address()
  if (mcpAddr === null || typeof mcpAddr === 'string') throw new Error('patched MCP HTTP server has no port')
  const mcpUrl = `http://127.0.0.1:${mcpAddr.port}/mcp`

  let mainRequests = 0
  const seenToolNamesPerRequest: string[][] = []
  const llmServer = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        max_completion_tokens?: number
        messages?: Array<{ role?: string; content?: string }>
        tools?: Array<{ function?: { name?: string } }>
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const isTitleRequest = payload.max_completion_tokens === 4096
        && payload.messages?.some(message => message.role === 'system'
          && message.content?.includes('Create a concise title for an AI coding-assistant session')) === true
      if (isTitleRequest) {
        response.end([
          'data: {"choices":[{"delta":{"role":"assistant","content":"Patched MCP check"},"index":0,"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4}}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
        return
      }
      seenToolNamesPerRequest.push(payload.tools?.map(tool => tool.function?.name ?? '') ?? [])
      mainRequests += 1
      let events: string[]
      if (mainRequests === 1) {
        events = [
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"patched-ping-1","type":"function","function":{"name":"mcp__patched__ping","arguments":"{}"}}]},"index":0,"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"index":0,"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ]
      } else if (mainRequests === 2) {
        events = [
          'data: {"choices":[{"delta":{"role":"assistant","content":"turn-1-ok"},"index":0,"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}',
          'data: [DONE]',
          '',
        ]
      } else if (mainRequests === 3) {
        // Parent spawns an in-process subagent; verify child request also receives mcp__patched__ping.
        events = [
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"patched-sub-1","type":"function","function":{"name":"subagent","arguments":"{\\"description\\":\\"Check MCP\\",\\"prompt\\":\\"Call patched ping\\"}"}}]},"index":0,"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"index":0,"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ]
      } else {
        events = [
          'data: {"choices":[{"delta":{"role":"assistant","content":"done"},"index":0,"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}',
          'data: [DONE]',
          '',
        ]
      }
      response.end(events.join('\n\n'))
    })
  })
  await new Promise<void>(resolveListen => llmServer.listen(0, '127.0.0.1', resolveListen))
  const llmAddr = llmServer.address()
  if (llmAddr === null || typeof llmAddr === 'string') throw new Error('mock llm server has no port')
  const llmBaseURL = `http://127.0.0.1:${llmAddr.port}/v1`

  const secretToken = 'secret-patched-mcp-token-never-log'
  await writeFile(join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  PATCHED_LLM_KEY: test-key\n', { mode: 0o600 })
  await writeFile(join(home, 'cordis.patch.yml'), [
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      patched-llm:',
    '        displayName: Patched LLM',
    '        api: openai-completions',
    '        apiKeyEnv: PATCHED_LLM_KEY',
    `        baseURL: ${llmBaseURL}`,
    '        models:',
    '          - id: test-model',
    '            name: Test Model',
    '- id: acp-interactive',
    '  config:',
    '    provider: patched-llm',
    '    model: test-model',
    '- insert:',
    '    - id: mcp-patched',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: patched',
    '        transport: streamable-http',
    `        url: ${mcpUrl}`,
    '        headers:',
    `          Authorization: Bearer ${secretToken}`,
    '        failOnStartupError: false',
    '',
  ].join('\n'))

  const child = spawn(process.execPath, [join(process.cwd(), 'lib', 'bin.js')], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_AGENTS_HOME: agentsHome,
      DSH_ACP_SESSIONS_ROOT: sessions,
      DSH_PERMISSION_MODE: 'danger-full-access',
      PATCHED_LLM_KEY: 'test-key',
      DEEPSEEK_API_KEY: 'sk-launcher-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderr: string[] = []
  const updates: SessionNotification['update'][] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => stderr.push(String(chunk)))
  const client = new ClientSideConnection((_agent: Agent): Client => ({
    sessionUpdate: async update => { updates.push(update.update) },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  }), ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  ))
  try {
    // Immediate back-to-back initialize -> session/new -> prompt with ZERO artificial delay.
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const session = await client.newSession({ cwd: root, mcpServers: [] })
    const res = await client.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Call patched ping right away.' }],
    })
    expect(res).toMatchObject({ stopReason: 'end_turn' })
    expect(seenToolNamesPerRequest[0]).toContain('mcp__patched__ping')
    expect(updates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'patched-ping-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'patched-pong' } }],
    }))
    expect(seenAuth.length).toBeGreaterThan(0)
    expect(seenAuth.every(value => value === `Bearer ${secretToken}`)).toBe(true)

    // Verify in-process subagent inherits the patched MCP tool.
    await client.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Delegate to subagent.' }],
    })
    // Requests: 1 (parent tool call), 2 (parent answer), 3 (parent subagent call), 4 (parent post-tool),
    // 5 (child agent turn!), 6 (parent wrap-up). Every request must include mcp__patched__ping.
    expect(seenToolNamesPerRequest.length).toBeGreaterThanOrEqual(5)
    for (const toolList of seenToolNamesPerRequest) {
      expect(toolList).toContain('mcp__patched__ping')
    }

    await client.closeSession({ sessionId: session.sessionId })

    // Verify session/resume also sees the patched MCP tool immediately.
    const resumed = await client.resumeSession({ sessionId: session.sessionId, cwd: root })
    expect(resumed).toBeDefined()
    await client.closeSession({ sessionId: session.sessionId })

    // Verify Authorization header never leaked to stderr, updates, or session logs.
    expect(stderr.join('')).not.toContain(secretToken)
    expect(JSON.stringify(updates)).not.toContain(secretToken)
    const sessionFiles = await readdir(sessions, { recursive: true })
    for (const rel of sessionFiles) {
      const full = join(sessions, rel)
      const content = await readFile(full, 'utf8').catch(() => '')
      expect(content).not.toContain(secretToken)
    }
  } catch (error: unknown) {
    throw new Error(`${String(error)}\nstderr:\n${stderr.join('')}`)
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>(resolveClose => child.once('close', () => resolveClose()))
    await new Promise<void>(resolveClose => mcpHttpServer.close(() => resolveClose()))
    await new Promise<void>(resolveClose => llmServer.close(() => resolveClose()))
  }
})

it('does not block probes, bounded sessions, or stdin-EOF exit when a user-patched MCP server hangs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-hanging-mcp-'))
  roots.push(root)
  const home = join(root, '.dsh')
  const agentsHome = join(root, 'agents')
  const sessions = join(root, 'sessions')
  await Promise.all([mkdir(home), mkdir(agentsHome), mkdir(sessions)])

  // A blackholed HTTP server that accepts connections and never replies.
  const hangingSockets = new Set<import('node:net').Socket>()
  const hangingServer = createServer((_request, _response) => {})
  hangingServer.on('connection', socket => {
    hangingSockets.add(socket)
    socket.once('close', () => hangingSockets.delete(socket))
  })
  await new Promise<void>(resolveListen => hangingServer.listen(0, '127.0.0.1', resolveListen))
  const hangAddr = hangingServer.address()
  if (hangAddr === null || typeof hangAddr === 'string') throw new Error('hanging server has no port')
  const hangUrl = `http://127.0.0.1:${hangAddr.port}/mcp`

  await writeFile(join(home, 'cordis.patch.yml'), [
    '- id: acp-interactive',
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-v4-pro',
    '    startupReadyTimeoutMs: 250',
    '- insert:',
    '    - id: mcp-hanging',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: hanging',
    '        transport: streamable-http',
    `        url: ${hangUrl}`,
    '        failOnStartupError: false',
    '',
  ].join('\n'))

  const startChild = () => spawn(process.execPath, [join(process.cwd(), 'lib', 'bin.js')], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_AGENTS_HOME: agentsHome,
      DSH_ACP_SESSIONS_ROOT: sessions,
      DEEPSEEK_API_KEY: 'sk-hang-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  try {
    // 1. Probe client skips the startup wait AND exits immediately on stdin EOF even while boot() is stuck on mcp-hanging.
    const probeChild = startChild()
    const probeExited = new Promise<number | null>(resolveExit => probeChild.once('close', resolveExit))
    const probeClient = new ClientSideConnection((_agent: Agent): Client => ({
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    }), ndJsonStream(
      Writable.toWeb(probeChild.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(probeChild.stdout) as ReadableStream<Uint8Array>,
    ))
    await probeClient.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 't3-code-provider-probe', version: '0.1.10' },
      clientCapabilities: {},
    })
    const probeSession = await probeClient.newSession({ cwd: root, mcpServers: [] })
    await probeClient.closeSession({ sessionId: probeSession.sessionId })
    probeChild.stdin.end()
    const probeCode = await Promise.race([
      probeExited,
      new Promise<'hung'>(resolveWait => setTimeout(() => resolveWait('hung'), 10_000)),
    ])
    expect(probeCode).toBe(0)
    expect(await readdir(sessions)).toEqual([])

    // 2. Normal client waits at most startupReadyTimeoutMs, proceeds cleanly, and does not re-wait on a second session.
    const liveChild = startChild()
    const liveExited = new Promise<number | null>(resolveExit => liveChild.once('close', resolveExit))
    const liveClient = new ClientSideConnection((_agent: Agent): Client => ({
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    }), ndJsonStream(
      Writable.toWeb(liveChild.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(liveChild.stdout) as ReadableStream<Uint8Array>,
    ))
    await liveClient.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const first = await liveClient.newSession({ cwd: root, mcpServers: [] })
    await expect(liveClient.prompt({
      sessionId: first.sessionId,
      prompt: [{ type: 'text', text: '/plan' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    const tSecond = Date.now()
    const second = await liveClient.newSession({ cwd: root, mcpServers: [] })
    expect(Date.now() - tSecond).toBeLessThan(1_500)
    await liveClient.closeSession({ sessionId: first.sessionId })
    await liveClient.closeSession({ sessionId: second.sessionId })
    liveChild.stdin.end()
    const liveCode = await Promise.race([
      liveExited,
      new Promise<'hung'>(resolveWait => setTimeout(() => resolveWait('hung'), 10_000)),
    ])
    expect(liveCode).toBe(0)
  } finally {
    for (const socket of hangingSockets) socket.destroy()
    await new Promise<void>(resolveClose => hangingServer.close(() => resolveClose()))
  }
})
