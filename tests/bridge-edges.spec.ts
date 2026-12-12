import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import {
  LlmAttemptId,
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog, SessionId, SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import ApprovalService, { type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import {
  errorResponse,
  makeHarness,
  maxTokensResponse,
  textResponse,
  type BridgeHarness,
} from './harness.js'

const packageVersion = (JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string }).version

async function initialize(harness: BridgeHarness, terminal = false): Promise<void> {
  await harness.client.initialize({
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: terminal ? { _meta: { terminal_output: true } } : {},
  })
}

async function newSession(harness: BridgeHarness): Promise<string> {
  await initialize(harness)
  return (await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })).sessionId
}

function ownedAgent(harness: BridgeHarness, sessionId: string): Agent {
  const agent = harness.ctx.agents.get(SessionId(sessionId))
  if (agent === undefined) throw new Error('missing bridge-owned agent')
  return agent
}

function emitOwned(harness: BridgeHarness, agent: Agent, event: SessionEvent): void {
  harness.ctx.emit('session/event', agent.session, event)
}

function toolCallResponse(): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: ToolCallId('call-1'), name: 'echo', argumentsDelta: '{"text":"hi"}' },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: ToolCallId('call-1'), name: 'echo', arguments: '{"text":"hi"}' },
    },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

describe('interactive ACP bridge edges', () => {
  let harness: BridgeHarness | undefined

  afterEach(async () => {
    await harness?.dispose().catch(() => undefined)
    harness = undefined
  })

  it('negotiates capabilities, terminal authentication, and omitted agent targets', async () => {
    harness = await makeHarness([])
    const response = await harness.client.initialize({
      protocolVersion: 0,
      clientCapabilities: { auth: { terminal: true } },
    })
    expect(response).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'dsh-acp-interactive', version: packageVersion },
      agentCapabilities: { promptCapabilities: { image: false, audio: false, embeddedContext: false } },
    })
    expect(response.authMethods).toHaveLength(1)
    expect(response.authMethods?.[0]).toMatchObject({
      id: 'deepseek-api-key',
      name: 'Configure DeepSeek API key',
      description: 'Store DEEPSEEK_API_KEY in the local DeepSeek Harness credential store.',
      type: 'terminal',
      args: ['--setup'],
      // Zed's stable releases launch terminal auth only through this legacy object.
      _meta: {
        'terminal-auth': {
          label: 'Configure DeepSeek API key',
          command: process.execPath,
          args: [expect.stringContaining('bin.js'), '--setup'],
        },
      },
    })
    await expect(harness.client.authenticate({ methodId: 'unused' })).resolves.toEqual({})

    const blank = await makeHarness([], {})
    try {
      const blankResponse = await blank.client.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      })
      // No terminal-auth capability: the same method is offered as a plain
      // agent-type entry so the client never sees an empty list.
      expect(blankResponse.authMethods).toEqual([{
        id: 'deepseek-api-key',
        name: 'Configure DeepSeek API key',
        description: 'Run `dsh-acp-interactive --setup` in a terminal to store DEEPSEEK_API_KEY in the local DeepSeek Harness credential store, or set DEEPSEEK_API_KEY in the environment.',
      }])
      await expect(blank.client.authenticate({ methodId: 'deepseek-api-key' })).resolves.toEqual({})
      const { sessionId } = await blank.client.newSession({ cwd: process.cwd(), mcpServers: [] })
      expect(blank.ctx.agents.get(SessionId(sessionId))?.options).toEqual({})
    } finally {
      await blank.dispose()
    }

    const registry = await makeHarness([])
    try {
      const registryResponse = await registry.client.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { _meta: { 'terminal-auth': true } },
      })
      expect(registryResponse.authMethods?.[0]).toMatchObject({
        id: 'deepseek-api-key',
        type: 'terminal',
        args: ['--setup'],
      })
    } finally {
      await registry.dispose()
    }
  })

  it('gates session/new on the DeepSeek credential only for the official default route', async () => {
    let configured = false
    const credentials = { describe: () => Promise.resolve({ configured, writable: true }) }

    // The official route as the only provider, without a key: auth_required before any agent exists.
    harness = await makeHarness([], { provider: 'deepseek-official', model: 'mock' }, ['deepseek-official'])
    harness.ctx.provide('credentials', credentials)
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    await expect(harness.client.newSession({ cwd: process.cwd(), mcpServers: [] }))
      .rejects.toMatchObject({ code: -32000, message: expect.stringContaining('--setup') })
    expect(harness.persisted.size).toBe(0)

    // The next session/new re-reads the configured state on the same connection.
    configured = true
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    expect(typeof created.sessionId).toBe('string')

    // Another default provider is never gated, whatever the DeepSeek key state.
    const other = await makeHarness([])
    try {
      other.ctx.provide('credentials', { describe: () => Promise.resolve({ configured: false, writable: true }) })
      await other.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      await expect(other.client.newSession({ cwd: process.cwd(), mcpServers: [] }))
        .resolves.toMatchObject({ sessionId: expect.any(String) })
    } finally {
      await other.dispose()
    }

    // Without a composed credentials service the transport does not guess.
    const bare = await makeHarness([], { provider: 'deepseek-official', model: 'mock' }, ['deepseek-official'])
    try {
      await bare.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      await expect(bare.client.newSession({ cwd: process.cwd(), mcpServers: [] }))
        .resolves.toMatchObject({ sessionId: expect.any(String) })
    } finally {
      await bare.dispose()
    }

    // A directory with other providers is not gated at session/new, but a prompt on
    // the DeepSeek route without a key is answered with auth_required rather than a
    // model-call failure; once the key exists the same session proceeds.
    let routeConfigured = false
    const routes = await makeHarness([textResponse('ok')], { provider: 'deepseek-official', model: 'mock' }, ['deepseek-official', 'mock'])
    try {
      routes.ctx.provide('credentials', { describe: () => Promise.resolve({ configured: routeConfigured, writable: true }) })
      await routes.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      const session = await routes.client.newSession({ cwd: process.cwd(), mcpServers: [] })
      await expect(routes.client.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'hi' }] }))
        .rejects.toMatchObject({ code: -32000, message: expect.stringContaining('--setup') })
      routeConfigured = true
      await expect(routes.client.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'hi' }] }))
        .resolves.toMatchObject({ stopReason: 'end_turn' })
    } finally {
      await routes.dispose()
    }
  })

  it('validates session parameters and unknown session operations', async () => {
    harness = await makeHarness([])
    await initialize(harness)
    await expect(harness.client.newSession({ cwd: 'relative', mcpServers: [] })).rejects.toThrow(/absolute path/)
    await expect(harness.client.newSession({
      cwd: process.cwd(), mcpServers: [], additionalDirectories: [process.cwd()],
    })).rejects.toThrow(/additionalDirectories/)
    await expect(harness.client.newSession({
      cwd: process.cwd(),
      mcpServers: [{ type: 'sse', name: 'x', url: 'https://example.test/mcp', headers: [] }],
    })).rejects.toThrow(/SSE transport is not supported/)
    await expect(harness.client.newSession({ cwd: process.cwd(), mcpServers: [], additionalDirectories: [] }))
      .resolves.toHaveProperty('sessionId')
    await expect(harness.client.prompt({ sessionId: 'missing', prompt: [{ type: 'text', text: 'go' }] }))
      .rejects.toThrow(/unknown session/)
    await expect(harness.client.cancel({ sessionId: 'missing' })).resolves.toBeUndefined()
  })

  it('enforces one in-flight prompt and maps max-token, blocked, and error endings', async () => {
    harness = await makeHarness(['hang', maxTokensResponse('cut'), errorResponse('provider failed')])
    const sessionId = await newSession(harness)
    const pending = harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'wait' }] })
    await vi.waitFor(() => { expect(ownedAgent(harness!, sessionId).status).toBe('running') })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'again' }] }))
      .rejects.toThrow(/already in flight/)
    await harness.client.cancel({ sessionId })
    await expect(pending).resolves.toEqual({ stopReason: 'cancelled' })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'limit' }] }))
      .resolves.toEqual({ stopReason: 'max_tokens' })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'fail' }] }))
      .rejects.toThrow(/provider failed/)

    const blocked = await makeHarness([])
    try {
      blocked.ctx.on('agent/pre-step', async () => ({ kind: 'reject' as const }))
      const blockedId = await newSession(blocked)
      await expect(blocked.client.prompt({ sessionId: blockedId, prompt: [{ type: 'text', text: 'blocked' }] }))
        .resolves.toEqual({ stopReason: 'end_turn' })
    } finally {
      await blocked.dispose()
    }
  })

  it('reports a disposed destination and contains a synchronous followup failure', async () => {
    harness = await makeHarness([])
    const sessionId = await newSession(harness)
    await harness.loopFiber.dispose()
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] }))
      .rejects.toThrow(/disposed outside the bridge/)

    const throwing = await makeHarness([])
    try {
      const throwingId = await newSession(throwing)
      const agent = ownedAgent(throwing, throwingId)
      const unrenderable = { toString: () => { throw new Error('no string') } }
      vi.spyOn(agent, 'followup').mockImplementationOnce(() => { throw unrenderable })
      await expect(throwing.client.prompt({ sessionId: throwingId, prompt: [{ type: 'text', text: 'go' }] }))
        .rejects.toThrow(/<unrenderable thrown value>/)
    } finally {
      await throwing.dispose()
    }
  })

  it('settles a prompt removed before claim and reports an interval agent failure', async () => {
    harness = await makeHarness([])
    const sessionId = await newSession(harness)
    const remove = harness.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (message.source.kind === 'user') agent.inbox.remove(message.id)
    })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'remove' }] }))
      .resolves.toEqual({ stopReason: 'cancelled' })
    remove()

    const failed = await makeHarness([textResponse('partial')])
    try {
      const failedId = await newSession(failed)
      const agent = ownedAgent(failed, failedId)
      const append = agent.session.append.bind(agent.session)
      vi.spyOn(agent.session, 'append').mockImplementation(((type: string, ...rest: never[]) => {
        if (type === 'turn/end') throw new Error('interval failed')
        return (append as (...args: never[]) => unknown)(type as never, ...rest)
      }) as never)
      const prompt = failed.client.prompt({ sessionId: failedId, prompt: [{ type: 'text', text: 'run' }] })
      await expect(prompt).rejects.toThrow(/interval failed/)
    } finally {
      await failed.dispose()
    }
  })

  it('renders unknown, error, empty, throwing, and cancelled commands', async () => {
    harness = await makeHarness([])
    harness.ctx.commands.register({ name: 'error', description: 'Error', handler: () => ({ kind: 'error', text: 'bad input' }) })
    harness.ctx.commands.register({ name: 'empty', description: 'Empty', handler: () => ({ kind: 'success' }) })
    harness.ctx.commands.register({ name: 'throw', description: 'Throw', handler: () => { throw new Error('command exploded') } })
    const started = Promise.withResolvers<undefined>()
    harness.ctx.commands.register({
      name: 'wait',
      description: 'Wait',
      handler: ({ signal }) => {
        started.resolve(undefined)
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => { reject(new Error('cancelled')) }, { once: true })
        })
      },
    })
    const sessionId = await newSession(harness)
    harness.ctx.commands.register({ name: 'late', description: 'Late', handler: () => ({ kind: 'success' }) })
    await vi.waitFor(() => {
      expect(harness!.updates.some(item => item.update.sessionUpdate === 'available_commands_update'
        && item.update.availableCommands.some(command => command.name === 'late'))).toBe(true)
    })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: '/missing' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: '/error' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: '/empty' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: '/throw' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })
    const waiting = harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: '/wait' }] })
    await started.promise
    await harness.client.cancel({ sessionId })
    await expect(waiting).resolves.toEqual({ stopReason: 'cancelled' })
    const output = harness.updates.flatMap(item => item.update.sessionUpdate === 'agent_message_chunk'
      && item.update.content.type === 'text' ? [item.update.content.text] : [])
    expect(output).toContain('Error: unknown command: /missing')
    expect(output).toContain('Error: bad input')
    expect(output).toContain('Error: command failed: Error: command exploded')
  })

  it('maps approval cancellation and rejection while delegating foreign requests', async () => {
    harness = await makeHarness([])
    await harness.ctx.plugin(ApprovalService)
    const sessionId = await newSession(harness)
    const agent = ownedAgent(harness, sessionId)
    agent.session.append('turn/start', { turn: 1 })
    const request: ApprovalRequest = { agent, toolName: 'bash', callId: ToolCallId('call-1') }
    harness.onPermission = () => ({ outcome: { outcome: 'cancelled' } })
    await expect(harness.ctx.approval.request(request)).resolves.toBe('cancelled')
    harness.onPermission = () => ({ outcome: { outcome: 'selected', optionId: 'unknown' } })
    await expect(harness.ctx.approval.request(request)).resolves.toBe('rejected')

    const foreign = { session: agent.session } as unknown as Agent
    const before = harness.permissionRequests.length
    await expect(harness.ctx.waterfall('approval/request', {
      agent: foreign, toolName: 'bash', callId: ToolCallId('foreign'),
    }, () => Promise.resolve('unavailable' as const))).resolves.toBe('unavailable')
    await expect(harness.ctx.waterfall('approval/request', {
      agent, toolName: 'bash',
    }, () => Promise.resolve('unavailable' as const))).resolves.toBe('unavailable')
    expect(harness.permissionRequests).toHaveLength(before)
  })

  it('projects real generic tool calls and results with persisted metadata', async () => {
    harness = await makeHarness([toolCallResponse(), textResponse('done')])
    harness.ctx.tools.register(defineContentToolFixture({
      name: 'echo',
      description: 'Echo text',
      parameters: { text: { type: 'string' } },
      presentCall: args => ({ card: 'generic', title: `Echo ${args.text}`, kind: 'other' }),
      presentResult: (_args, result) => ({ card: 'generic', title: 'Echoed', content: result.content }),
      execute: () => Promise.resolve([{ type: 'text', text: 'tool output' }]),
    }))
    const sessionId = await newSession(harness)
    await harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'use echo' }] })
    const own = harness.updates.filter(item => item.sessionId === sessionId).map(item => item.update)
    expect(own).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Echo hi', status: 'in_progress',
    }))
    expect(own).toContainEqual(expect.objectContaining({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-1', title: 'Echoed', status: 'completed',
    }))
  })

  it('contains malformed event projection and faulty tool presentation', async () => {
    harness = await makeHarness([])
    const warnings: string[] = []
    harness.ctx.logger.warn = (message: string) => { warnings.push(message) }
    harness.ctx.tools.register(defineContentToolFixture({
      name: 'broken-card',
      description: 'Broken presenter',
      parameters: {},
      presentCall: () => { throw new Error('presenter failed') },
      execute: () => Promise.resolve([]),
    }))
    const sessionId = await newSession(harness)
    const agent = ownedAgent(harness, sessionId)
    emitOwned(harness, agent, {
      type: 'tool/call', seq: SessionSeq(0), time: 1,
      data: { turn: 1, step: 1, callId: ToolCallId('broken'), name: 'broken-card', arguments: '{}' },
    })
    emitOwned(harness, agent, {
      type: 'tool/result', seq: SessionSeq(1), time: 2, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: null as never },
    })
    await vi.waitFor(() => {
      expect(warnings.some(message => message.includes('presenter failed'))).toBe(true)
      expect(warnings.some(message => message.includes('event projection failed'))).toBe(true)
    })
  })

  it('projects live stream frames and direct event variants, deduplicates usage, and ignores foreign/replacement events', async () => {
    harness = await makeHarness([])
    const sessionId = await newSession(harness)
    const agent = ownedAgent(harness, sessionId)
    const foreignId = SessionId('foreign')
    const foreign = Session.fromData(
      new ArraySessionData(
        checkSessionLog(foreignId, buildSessionHeader(foreignId), [], SessionLogOffset(0), 'snapshot'),
        harness.ctx.sessionData,
      ),
      { mode: 'create' },
    )
    const attempt = LlmAttemptId(`${sessionId}:1`)
    const emitFrame = (frame: AssistantStreamFrame, subject: Agent = agent): void => {
      harness!.ctx.emit('agent/assistant-stream', { agent: subject, frame })
    }
    const chunk = (index: number, chunk: StreamChunk, attemptId = attempt): AssistantStreamFrame => (
      { type: 'chunk', attemptId, revision: index + 1, index, time: index, chunk }
    )
    // A delta before its attempt's start frame names no turn or step.
    emitFrame(chunk(0, { type: 'text-delta', index: 0, text: 'orphan' }))
    emitFrame({ type: 'start', attemptId: attempt, revision: 1, turn: 1, step: 1 })
    // A frame owned by an agent outside this bridge is not projected.
    emitFrame({ type: 'start', attemptId: attempt, revision: 1, turn: 9, step: 9 }, { session: foreign } as unknown as Agent)
    emitFrame(chunk(0, { type: 'block-start', index: 0, blockType: 'text' }))
    emitFrame(chunk(1, { type: 'text-delta', index: 0, text: 'live' }))
    emitFrame(chunk(2, { type: 'reasoning-delta', index: 1, text: 'thinking' }))
    // Another attempt's chunk is not the live one.
    emitFrame(chunk(0, { type: 'text-delta', index: 0, text: 'stale' }, LlmAttemptId(`${sessionId}:2`)))
    emitOwned(harness, agent, {
      type: 'assistant/message', seq: SessionSeq(0), time: 2, surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: createAssistantMessage({ content: [], source: { provider: 'mock', model: 'mock' } }),
        stream: [],
      },
    })
    const usageFrame = chunk(3, { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } })
    emitFrame(usageFrame)
    emitOwned(harness, agent, {
      type: 'request/context', seq: SessionSeq(1), time: 4,
      data: { provider: 'mock', model: 'mock' },
    })
    emitOwned(harness, agent, {
      type: 'request/context', seq: SessionSeq(2), time: 5,
      data: { provider: 'mock', model: 'mock', contextWindow: 100 },
    })
    emitFrame(usageFrame)
    emitOwned(harness, agent, {
      type: 'assistant/message', seq: SessionSeq(3), time: 6, surfaceOp: 'append',
      data: {
        turn: 1,
        step: 2,
        message: createAssistantMessage({ content: [], source: { provider: 'mock', model: 'mock' } }),
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1 },
        stream: [],
      },
    })
    // Log-only attempt evidence never reaches the editor.
    emitOwned(harness, agent, {
      type: 'assistant/attempt', seq: SessionSeq(4), time: 7,
      data: { turn: 1, step: 2, stream: [] },
    })
    emitOwned(harness, agent, {
      type: 'tool/result', seq: SessionSeq(5), time: 8, surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
      data: {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: ToolCallId('ignored'), content: [{ type: 'text', text: 'x' }], isError: false }),
      },
    })
    emitFrame({
      type: 'end', attemptId: attempt, revision: 5, index: 4,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: SessionSeq(3) },
    })
    // After the end frame the attempt is gone, so a late delta is dropped; an
    // end for an attempt that never started changes nothing.
    emitFrame(chunk(4, { type: 'text-delta', index: 0, text: 'late' }))
    emitFrame({ type: 'end', attemptId: LlmAttemptId(`${sessionId}:3`), revision: 6, index: 0, outcome: { kind: 'abandoned' } })
    harness.ctx.emit('session/event', foreign, {
      type: 'todo/write', seq: SessionSeq(0), time: 0, data: { todos: [{ content: 'foreign', status: 'pending' }] },
    })
    await vi.waitFor(() => {
      expect(harness!.updates.filter(item => item.update.sessionUpdate === 'usage_update').length).toBe(2)
    })
    const usage = harness.updates.filter(item => item.update.sessionUpdate === 'usage_update')
    expect(usage.map(item => item.update)).toEqual([
      { sessionUpdate: 'usage_update', size: 100, used: 2 },
      { sessionUpdate: 'usage_update', size: 100, used: 3 },
    ])
    const texts = harness.updates.flatMap(item => (
      item.update.sessionUpdate === 'agent_message_chunk' && item.update.content.type === 'text'
        ? [{ text: item.update.content.text, messageId: item.update.messageId }]
        : []
    ))
    expect(texts).toEqual([{ text: 'live', messageId: `${sessionId}:assistant:1:1` }])
    const thoughts = harness.updates.flatMap(item => (
      item.update.sessionUpdate === 'agent_thought_chunk' && item.update.content.type === 'text'
        ? [{ text: item.update.content.text, messageId: item.update.messageId }]
        : []
    ))
    expect(thoughts).toEqual([{ text: 'thinking', messageId: `${sessionId}:assistant:1:1:thought` }])
    expect(harness.updates.some(item => item.update.sessionUpdate === 'plan'
      && item.update.entries.some(entry => entry.content === 'foreign'))).toBe(false)
    expect(harness.updates.some(item => item.update.sessionUpdate === 'tool_call_update'
      && item.update.toolCallId === 'ignored')).toBe(false)
  })

  it('ignores mismatched agent lifecycle events and cancels autonomous work', async () => {
    harness = await makeHarness(['hang'])
    const sessionId = await newSession(harness)
    const agent = ownedAgent(harness, sessionId)
    const foreign = { session: agent.session } as unknown as Agent
    harness.ctx.emit('agent/error', { agent: foreign, turn: 1, step: 1, error: new Error('foreign') })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'autonomous' }],
      source: { kind: 'user' },
    }))
    await vi.waitFor(() => { expect(agent.status).toBe('running') })
    await harness.client.cancel({ sessionId })
    await agent.whenIdle()
    expect(agent.status).toBe('idle')
  })

  it('finishes cancellation if a custom subagent provider fails while joining its tree', async () => {
    harness = await makeHarness(['hang'])
    const sessionId = await newSession(harness)
    const agent = ownedAgent(harness, sessionId)
    const warnings: string[] = []
    harness.ctx.logger.warn = message => { warnings.push(String(message)) }
    harness.ctx.provide('subagents', {
      drainDescendants: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn(),
      waitForTreeWork: vi.fn().mockRejectedValue(new Error('join failed')),
    } as never)
    const prompt = harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'start' }] })
    await vi.waitFor(() => { expect(agent.status).toBe('running') })
    await harness.client.cancel({ sessionId })
    await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' })
    expect(warnings).toContainEqual(expect.stringContaining('join failed'))
  })

  it('handles multi-turn waitForTreeWork wakeups cleanly', async () => {
    harness = await makeHarness([textResponse('first'), textResponse('summary')])
    const sessionId = await newSession(harness)
    const agent = ownedAgent(harness, sessionId)
    let treeWaits = 0
    harness.ctx.provide('subagents', {
      drainDescendants: vi.fn().mockResolvedValue(undefined),
      waitForTreeWork: () => {
        treeWaits += 1
        if (treeWaits === 1) {
          agent.followup(createUserMessage({ content: [{ type: 'text', text: 'wake' }], source: { kind: 'user' } }))
          return Promise.resolve(true)
        }
        return Promise.resolve(false)
      },
    } as never)
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'start' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })
    expect(treeWaits).toBe(2)
  })

  it('re-checks quiescence when new root work starts while outputTail is draining', { timeout: 5000 }, async () => {
    const attachment = {
      attachmentId: AttachmentId('slow-img'),
      mediaType: 'image/png' as const,
      bytes: 1,
      width: 1,
      height: 1,
    }
    harness = await makeHarness([
      [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id: ToolCallId('img-call'), name: 'emit_image', argumentsDelta: '{}' },
        {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: ToolCallId('img-call'), name: 'emit_image', arguments: '{}' },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textResponse('turn-one-done'),
      textResponse('late-followup'),
    ])
    const readingImage = Promise.withResolvers<void>()
    const releaseImage = Promise.withResolvers<{ ref: typeof attachment; data: Uint8Array }>()
    harness.ctx.provide('attachments', {
      readImage: () => {
        readingImage.resolve()
        return releaseImage.promise
      },
    } as never)
    const tailSessionId = await newSession(harness)
    const tailAgent = ownedAgent(harness, tailSessionId)
    harness.ctx.tools.register(defineContentToolFixture({
      name: 'emit_image',
      description: 'Emit an assistant image event',
      parameters: {},
      execute: () => {
        tailAgent.session.append(
          'assistant/message',
          {
            turn: 1,
            step: 1,
            message: createAssistantMessage({
              content: [{ type: 'image', attachment }],
              source: { provider: 'mock', model: 'mock' },
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        )
        return Promise.resolve([{ type: 'text', text: 'queued-image' }])
      },
    }))
    const tailPrompt = harness.client.prompt({ sessionId: tailSessionId, prompt: [{ type: 'text', text: 'go' }] })
    await readingImage.promise
    await vi.waitFor(() => {
      expect(tailAgent.status).toBe('idle')
      expect(tailAgent.session.snapshotEvents().some(event => event.type === 'turn/end')).toBe(true)
    })
    const seqAfterOne = tailAgent.session.seq
    tailAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'late' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(tailAgent.session.seq).toBeGreaterThan(seqAfterOne) })
    releaseImage.resolve({ ref: attachment, data: new Uint8Array([1]) })
    await expect(tailPrompt).resolves.toEqual({ stopReason: 'end_turn' })
  })

  it('handles non-idle status while idle-cancel is active and ignores duplicate cancels', { timeout: 5000 }, async () => {
    const attachment = {
      attachmentId: AttachmentId('cancel-img'),
      mediaType: 'image/png' as const,
      bytes: 1,
      width: 1,
      height: 1,
    }
    harness = await makeHarness([
      [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id: ToolCallId('img-call'), name: 'emit_image', argumentsDelta: '{}' },
        {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: ToolCallId('img-call'), name: 'emit_image', arguments: '{}' },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textResponse('first'),
    ])
    const readingImage = Promise.withResolvers<void>()
    const releaseImage = Promise.withResolvers<{ ref: typeof attachment; data: Uint8Array }>()
    harness.ctx.provide('attachments', {
      readImage: () => {
        readingImage.resolve()
        return releaseImage.promise
      },
    } as never)
    const slowId = await newSession(harness)
    const slowAgent = ownedAgent(harness, slowId)
    harness.ctx.tools.register(defineContentToolFixture({
      name: 'emit_image',
      description: 'Emit an assistant image event',
      parameters: {},
      execute: () => {
        slowAgent.session.append(
          'assistant/message',
          {
            turn: 1,
            step: 1,
            message: createAssistantMessage({
              content: [{ type: 'image', attachment }],
              source: { provider: 'mock', model: 'mock' },
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        )
        return Promise.resolve([{ type: 'text', text: 'queued-image' }])
      },
    }))
    let waited = false
    const releaseWait = Promise.withResolvers<boolean>()
    harness.ctx.provide('subagents', {
      drainDescendants: vi.fn().mockResolvedValue(undefined),
      waitForTreeWork: () => {
        if (!waited) {
          waited = true
          return releaseWait.promise
        }
        return Promise.resolve(false)
      },
    } as never)
    const cancelSpy = vi.spyOn(slowAgent, 'cancel')
    const prompt = harness.client.prompt({ sessionId: slowId, prompt: [{ type: 'text', text: 'go' }] })
    await readingImage.promise
    await vi.waitFor(() => { expect(waited).toBe(true) })
    await harness.client.cancel({ sessionId: slowId })
    await vi.waitFor(() => { expect(cancelSpy).toHaveBeenCalledTimes(1) })
    harness.ctx.emit('agent/status', { agent: slowAgent, status: 'running' })
    await harness.client.cancel({ sessionId: slowId })
    await vi.waitFor(() => { expect(cancelSpy).toHaveBeenCalledTimes(2) })
    releaseImage.resolve({ ref: attachment, data: new Uint8Array([1]) })
    releaseWait.resolve(false)
    await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it('ignores non-idle status during running cancel, logs presenter failures, and ignores pre-start catalog events', async () => {
    harness = await makeHarness([
      [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id: ToolCallId('bad-pres'), name: 'broken_presenter', argumentsDelta: '{}' },
        {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: ToolCallId('bad-pres'), name: 'broken_presenter', arguments: '{}' },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
      textResponse('ok'),
      'hang',
    ])
    const sessionId = await newSession(harness)
    const agent = ownedAgent(harness, sessionId)
    const tool = defineContentToolFixture({
      name: 'broken_presenter',
      description: 'Broken presenter',
      parameters: {},
      presentCall: () => { throw new Error('presenter crash') },
      execute: () => Promise.resolve([{ type: 'text', text: 'ran' }]),
    })
    harness.ctx.tools.register(tool)
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'run' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })

    // Pre-start subagent/catalog event with no active link is ignored gracefully.
    agent.session.append('subagent/catalog', {
      version: 3,
      childId: SessionId('unstarted-child'),
      childCreatedAt: 1,
      mode: 'continuable',
      label: 'Early Label',
      name: 'early-child',
    })

    // Running cancel with intermediate non-idle status stays pending until idle.
    const ctx = harness.ctx
    const origCancel = agent.cancel.bind(agent)
    vi.spyOn(agent, 'cancel').mockImplementation((reason) => {
      ctx.emit('agent/status', { agent, status: 'running' })
      return origCancel(reason)
    })
    const hangPrompt = harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'hang' }] })
    await vi.waitFor(() => { expect(agent.status).toBe('running') })
    await harness.client.cancel({ sessionId })
    await expect(hangPrompt).resolves.toEqual({ stopReason: 'cancelled' })
  })
})
