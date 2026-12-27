import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PROTOCOL_VERSION, type SessionNotification } from '@agentclientprotocol/sdk'
import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import * as commandCompact from '@deepseek-ai/dsh-command-compact'
import * as toolTodo from '@deepseek-ai/dsh-tool-todo'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as shellEnv from '@deepseek-ai/dsh-shell-env'
import * as toolBash from '@deepseek-ai/dsh-tool-bash'
import * as toolCallTimeoutPolicy from '@deepseek-ai/dsh-tool-call-timeout-policy'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MAX_TOOL_CARD_TEXT_CHARS, TOOL_CARD_TRUNCATION_MARKER } from '../src/presentation.js'
import { projectCompactionUsage, projectUsageSample, type UsageState } from '../src/usage.js'
import { makeHarness, textResponse, type BridgeHarness } from './harness.js'

type Update = SessionNotification['update']
type UsageUpdate = Extract<Update, { sessionUpdate: 'usage_update' }>
type ToolCallUpdate = Extract<Update, { sessionUpdate: 'tool_call_update' }>

function usageResponse(text: string, inputTokens: number, outputTokens = 20): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens, outputTokens } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallStep(callId: string, name: string, args: unknown, inputTokens?: number): StreamChunk[] {
  const serialized = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: ToolCallId(callId), name, argumentsDelta: serialized },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(callId), name, arguments: serialized } },
    ...inputTokens === undefined ? [] : [{ type: 'usage' as const, usage: { inputTokens, outputTokens: 10 } }],
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function ownUpdates(harness: BridgeHarness, sessionId: string, since = 0): Update[] {
  return harness.updates.slice(since)
    .filter(item => item.sessionId === sessionId)
    .map(item => item.update)
}

function usageUpdates(updates: readonly Update[]): UsageUpdate[] {
  return updates.filter((u): u is UsageUpdate => u.sessionUpdate === 'usage_update')
}

describe('P2 usage projection helper', () => {
  it('deduplicates provider samples and guards missing meter, window, and measurement errors', () => {
    const state: UsageState = { size: undefined, used: 0, lastSample: undefined }
    expect(projectUsageSample(state, 1, 1, { inputTokens: 10, outputTokens: 2 })).toEqual([])
    expect(state.used).toBe(10)

    state.size = 1_000
    expect(projectUsageSample(state, 1, 1, { inputTokens: 10, outputTokens: 2 })).toEqual([])
    expect(projectUsageSample(state, 1, 2, {
      inputTokens: 10,
      cacheReadTokens: 5,
      cacheWriteTokens: 3,
      outputTokens: 2,
    })).toEqual([{ sessionUpdate: 'usage_update', size: 1_000, used: 18 }])

    const warnings: string[] = []
    const ctx = new Context()
    ctx.logger.warn = (message: string) => { warnings.push(message) }
    const session = { id: SessionId('usage-unit') } as Session

    // No tokenMeter mounted -> no fabricated usage update.
    expect(projectCompactionUsage(ctx, session, state)).toEqual([])

    // Mounted tokenMeter with unknown context window -> no update.
    ctx.provide('tokenMeter', { measure: () => ({ totalTokens: 42 }) } as never)
    expect(projectCompactionUsage(ctx, session, { size: undefined, used: 18, lastSample: '1:2:18' })).toEqual([])

    // Mounted tokenMeter with known window -> updates used, clears lastSample, emits usage_update.
    expect(projectCompactionUsage(ctx, session, state)).toEqual([
      { sessionUpdate: 'usage_update', size: 1_000, used: 42 },
    ])
    expect(state.used).toBe(42)
    expect(state.lastSample).toBeUndefined()

    // Measurement error is contained as a warning without throwing.
    const failingCtx = new Context()
    failingCtx.logger.warn = (message: string) => { warnings.push(message) }
    failingCtx.provide('tokenMeter', { measure: () => { throw new Error('meter boom') } } as never)
    expect(projectCompactionUsage(failingCtx, session, state)).toEqual([])
    expect(warnings.some(message => message.includes('meter boom'))).toBe(true)
  })
})

describe('P2 compaction usage, long logs, and T3 preview/cwd isolation', () => {
  let harness: BridgeHarness | undefined
  let tempDir: string | undefined
  const childProcesses: ChildProcess[] = []

  afterEach(async () => {
    for (const proc of childProcesses.splice(0)) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    }
    await harness?.dispose().catch(() => undefined)
    harness = undefined
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true })
      tempDir = undefined
    }
  })

  it('projects pre/post-compaction usage, preserves todos/title across /compact, and recovers accurately on session/load', async () => {
    const longTopic = 'architecture-constraint '.repeat(350)
    harness = await makeHarness([
      // Turn 1: write todo plan, then answer with large pre-compaction provider usage
      // (below the default 128_000 - 65_536 = 62_464 auto-compaction pressure threshold).
      toolCallStep('todo-1', 'todo_write', {
        todos: [
          { content: 'Audit compaction usage', status: 'in_progress' },
          { content: 'Verify reload', status: 'pending' },
        ],
      }, 42_000),
      usageResponse(`Captured full baseline notes: ${longTopic}`, 48_500, 120),
      // Turn 2: add another large turn so /compact has a useful range to shrink.
      usageResponse(`Extended verification transcript: ${longTopic}`, 54_000, 150),
      // Compaction summarizer call triggered by `/compact`.
      textResponse('## Goal\nVerify compaction usage and recovery.\n\n## Next Action\nConfirm reloaded gauge.'),
      // Post-reload turn 3: fresh post-compaction provider usage.
      usageResponse('Confirmed post-compaction continuation.', 1_450, 35),
    ])
    await harness.ctx.plugin(TokenMeter)
    await harness.ctx.plugin(BasicCompactionEngine)
    await harness.ctx.plugin(commandCompact)
    await harness.ctx.plugin(toolTodo, { allowParallelInProgress: true })

    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const sessionId = created.sessionId
    const agent = harness.ctx.agents.get(SessionId(sessionId))!
    agent.session.append('session/title', {
      title: 'Compaction Audit',
      messageSeqs: [],
      source: { kind: 'user' },
    })

    // Turn 1 + Turn 2 build pre-compaction context pressure and todo plan.
    await expect(harness.client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: `Start audit: ${longTopic}` }],
    })).resolves.toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 90_500, outputTokens: 130, totalTokens: 90_630 },
    })
    await expect(harness.client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: `Add build details: ${longTopic}` }],
    })).resolves.toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 54_000, outputTokens: 150, totalTokens: 54_150 },
    })

    const preCompactionUsage = usageUpdates(ownUpdates(harness, sessionId))
    expect(preCompactionUsage.at(-1)).toEqual({ sessionUpdate: 'usage_update', size: 128_000, used: 54_000 })

    // Execute advertised `/compact` command.
    const beforeCompact = harness.updates.length
    await expect(harness.client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: '/compact' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })

    const compactUpdates = ownUpdates(harness, sessionId, beforeCompact)
    const postCompactLiveUsage = usageUpdates(compactUpdates)
    expect(postCompactLiveUsage.length).toBeGreaterThanOrEqual(1)
    const meteredUsed = postCompactLiveUsage.at(-1)!.used
    expect(postCompactLiveUsage.at(-1)!.size).toBe(128_000)
    expect(meteredUsed).toBeGreaterThan(0)
    expect(meteredUsed).toBeLessThan(54_000)
    // Compaction checkpoint framing stays in the durable session log and is never emitted as a user message.
    expect(agent.session.snapshotEvents().some(e => e.type === 'compaction/end' && e.data.error === undefined)).toBe(true)
    expect(compactUpdates.some(u => u.sessionUpdate === 'user_message_chunk')).toBe(false)

    // Persist, close, and reload via session/load BEFORE any new post-compaction model step.
    await harness.client.closeSession({ sessionId })
    const beforeFirstLoad = harness.updates.length
    await harness.client.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] })

    const firstLoadUpdates = ownUpdates(harness, sessionId, beforeFirstLoad)
    // Reload restores last plan, last title, and post-compaction usage (never stale 54_000!).
    expect(firstLoadUpdates).toContainEqual({
      sessionUpdate: 'plan',
      entries: [
        { content: 'Audit compaction usage', priority: 'medium', status: 'in_progress' },
        { content: 'Verify reload', priority: 'medium', status: 'pending' },
      ],
    })
    expect(firstLoadUpdates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'session_info_update',
      title: 'Compaction Audit',
    }))
    expect(usageUpdates(firstLoadUpdates)).toEqual([
      { sessionUpdate: 'usage_update', size: 128_000, used: meteredUsed },
    ])
    // Internal compact-checkpoint replacement user/message is never replayed as a user chat bubble.
    const replayedUserTexts = firstLoadUpdates
      .filter(u => u.sessionUpdate === 'user_message_chunk' && u.content.type === 'text')
      .map(u => (u as Extract<Update, { sessionUpdate: 'user_message_chunk' }>).content)
    expect(JSON.stringify(replayedUserTexts)).not.toContain('automatically generated checkpoint')
    expect(JSON.stringify(replayedUserTexts)).not.toContain('<compacted-summary>')

    // Run a post-compaction turn and verify fresh provider usage replaces the estimate and survives a second load.
    const beforePostTurn = harness.updates.length
    await expect(harness.client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'continue after reload' }],
    })).resolves.toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 1_450, outputTokens: 35, totalTokens: 1_485 },
    })
    expect(usageUpdates(ownUpdates(harness, sessionId, beforePostTurn)).at(-1)).toEqual({
      sessionUpdate: 'usage_update',
      size: 128_000,
      used: 1_450,
    })

    await harness.client.closeSession({ sessionId })
    const beforeSecondLoad = harness.updates.length
    await harness.client.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] })
    expect(usageUpdates(ownUpdates(harness, sessionId, beforeSecondLoad))).toEqual([
      { sessionUpdate: 'usage_update', size: 128_000, used: 1_450 },
    ])

    // A failed compaction/end (with `error`) leaves both live and reloaded usage untouched.
    const reloadedAgent = harness.ctx.agents.get(SessionId(sessionId))!
    const beforeFailedCompact = harness.updates.length
    reloadedAgent.session.append('compaction/end', {
      compactionId: 'cmp-failed' as never,
      turn: null,
      error: 'summary too large',
    })
    expect(usageUpdates(ownUpdates(harness, sessionId, beforeFailedCompact))).toEqual([])
    await harness.client.closeSession({ sessionId })
    const beforeThirdLoad = harness.updates.length
    await harness.client.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] })
    expect(usageUpdates(ownUpdates(harness, sessionId, beforeThirdLoad))).toEqual([
      { sessionUpdate: 'usage_update', size: 128_000, used: 1_450 },
    ])
  })

  it('bounds huge tool logs in ACP UI cards while preserving full verbatim output in session log and model context', async () => {
    const buildHeader = 'BUILD-START-SENTINEL\n'
    const buildBody = `${'step: compiling module chunk 0123456789abcdef\n'.repeat(1_800)}`
    const buildTail = 'FATAL: build failed at src/main.ts:99'
    const fullLog = `${buildHeader}${buildBody}${buildTail}`
    expect(fullLog.length).toBeGreaterThan(MAX_TOOL_CARD_TEXT_CHARS * 2)

    harness = await makeHarness([
      toolCallStep('big-build', 'big_build_log', { cmd: 'npm run build' }),
      textResponse('Saw the full log'),
    ])
    harness.ctx.tools.register(defineContentToolFixture({
      name: 'big_build_log',
      description: 'Emit a large build log',
      parameters: { cmd: { type: 'string' } },
      presentCall: () => ({ card: 'terminal', title: 'npm run build' }),
      presentResult: () => ({ card: 'terminal', output: fullLog, exitCode: 1 }),
      execute: () => Promise.resolve([{ type: 'text', text: fullLog }]),
    }))

    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
      clientInfo: { name: 't3-code', version: '0.1.15' },
    })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const sessionId = created.sessionId

    await expect(harness.client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'run build' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })

    const liveResultCard = ownUpdates(harness, sessionId).find(
      (u): u is ToolCallUpdate => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'big-build',
    )!
    expect(liveResultCard).toBeDefined()
    const projectedText = (liveResultCard.content?.[0] as { content: { text: string } }).content.text
    expect(projectedText).toContain(TOOL_CARD_TRUNCATION_MARKER)
    expect(projectedText).toContain(buildTail)
    expect(projectedText).not.toContain(buildHeader)
    expect(projectedText.length).toBeLessThanOrEqual(
      MAX_TOOL_CARD_TEXT_CHARS + TOOL_CARD_TRUNCATION_MARKER.length + 32,
    )

    // Durable session log and the next model request keep the COMPLETE untruncated log.
    const agent = harness.ctx.agents.get(SessionId(sessionId))!
    const durableResult = agent.session.snapshotEvents().find(e => e.type === 'tool/result')!
    const durableText = (durableResult.data.message.content[0] as { text: string }).text
    expect(durableText).toBe(fullLog)
    const secondRequestToolMsg = harness.adapter.requests[1]?.messages.find(m => m.role === 'tool')
    const modelSeenText = secondRequestToolMsg?.content
      .flatMap(b => b.type === 'text' ? [b.text] : [])
      .join('')
    expect(modelSeenText).toBe(fullLog)

    // session/load replays the same bounded card without corrupting the durable log.
    await harness.client.closeSession({ sessionId })
    const beforeLoad = harness.updates.length
    await harness.client.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] })
    const replayedCard = ownUpdates(harness, sessionId, beforeLoad).find(
      (u): u is ToolCallUpdate => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'big-build',
    )!
    const replayedText = (replayedCard.content?.[0] as { content: { text: string } }).content.text
    expect(replayedText).toBe(projectedText)
  })

  it('preserves T3CODE_THREAD_ID through scrubbedParentEnv and isolates DSH subprocesses, cwds, and stop lifecycles', async () => {
    const saved = {
      T3CODE_THREAD_ID: process.env.T3CODE_THREAD_ID,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      MY_SECRET_TOKEN: process.env.MY_SECRET_TOKEN,
      DSH_INTERNAL_TEST: process.env.DSH_INTERNAL_TEST,
    }
    try {
      process.env.T3CODE_THREAD_ID = 'thread-verify-preview'
      process.env.DEEPSEEK_API_KEY = 'sk-never-leak'
      process.env.MY_SECRET_TOKEN = 'tok-never-leak'
      process.env.DSH_INTERNAL_TEST = 'dsh-never-leak'
      const scrubbed = scrubbedParentEnv()
      expect(scrubbed.T3CODE_THREAD_ID).toBe('thread-verify-preview')
      expect(scrubbed.DEEPSEEK_API_KEY).toBeUndefined()
      expect(scrubbed.MY_SECRET_TOKEN).toBeUndefined()
      expect(scrubbed.DSH_INTERNAL_TEST).toBeUndefined()
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }

    if (process.platform === 'win32') return

    tempDir = await mkdtemp(join(tmpdir(), 'dsh-acp-p2-preview-'))
    const dirA = await realpath(await mkdir(join(tempDir, 'workspace-a'), { recursive: true }).then(() => join(tempDir!, 'workspace-a')))
    const dirB = await realpath(await mkdir(join(tempDir, 'workspace-b'), { recursive: true }).then(() => join(tempDir!, 'workspace-b')))

    // 1. Verify two ACP sessions with different cwds run real dsh-tool-bash through
    //    dsh-working-directory + dsh-bash-sandbox + dsh-subprocess-local with isolated cwds
    //    and inherited T3CODE_THREAD_ID (while secrets & DSH_* are scrubbed).
    const prevThread = process.env.T3CODE_THREAD_ID
    const prevKey = process.env.DEEPSEEK_API_KEY
    process.env.T3CODE_THREAD_ID = 'thread-shared-proc'
    process.env.DEEPSEEK_API_KEY = 'sk-must-be-scrubbed'
    try {
      harness = await makeHarness([
        toolCallStep('bash-a', 'bash', {
          description: 'inspect env and cwd in A',
          command: 'printf "cwd=%s|tid=%s|key=%s" "$(pwd -P)" "${T3CODE_THREAD_ID:-}" "${DEEPSEEK_API_KEY:-}"',
        }),
        textResponse('A ok'),
        toolCallStep('bash-b', 'bash', {
          description: 'inspect env and cwd in B',
          command: 'printf "cwd=%s|tid=%s|key=%s" "$(pwd -P)" "${T3CODE_THREAD_ID:-}" "${DEEPSEEK_API_KEY:-}"',
        }),
        textResponse('B ok'),
      ])
      await harness.ctx.plugin(LocalSandboxProvider)
      await harness.ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: tempDir })
      await harness.ctx.plugin(LocalSubprocessRuntime)
      await harness.ctx.plugin(toolCallTimeoutPolicy)
      await harness.ctx.plugin(SandboxBashExecutor, { timeoutMs: 15_000 })
      await harness.ctx.plugin(LocalJobRegistry)
      await harness.ctx.plugin(shellEnv)
      await harness.ctx.plugin(WorkingDirectoryService, { defaultDirectory: tempDir })
      await harness.ctx.plugin(toolBash)

      await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      const sessionA = await harness.client.newSession({ cwd: dirA, mcpServers: [] })
      const sessionB = await harness.client.newSession({ cwd: dirB, mcpServers: [] })

      await harness.client.prompt({ sessionId: sessionA.sessionId, prompt: [{ type: 'text', text: 'check A' }] })
      await harness.client.prompt({ sessionId: sessionB.sessionId, prompt: [{ type: 'text', text: 'check B' }] })

      const resultA = ownUpdates(harness, sessionA.sessionId).find(
        (u): u is ToolCallUpdate => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'bash-a',
      )!
      const resultB = ownUpdates(harness, sessionB.sessionId).find(
        (u): u is ToolCallUpdate => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'bash-b',
      )!
      expect(JSON.stringify(resultA)).toContain(`cwd=${dirA}|tid=thread-shared-proc|key=`)
      expect(JSON.stringify(resultB)).toContain(`cwd=${dirB}|tid=thread-shared-proc|key=`)
      expect(JSON.stringify(harness.updates)).not.toContain('sk-must-be-scrubbed')
    } finally {
      if (prevThread === undefined) delete process.env.T3CODE_THREAD_ID
      else process.env.T3CODE_THREAD_ID = prevThread
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prevKey
    }

    // 2. Simulate two independent T3 threads (two separate Node processes with distinct
    //    T3CODE_THREAD_ID env vars), each launching a local HTTP dev server via real
    //    dsh-subprocess-local; verify independent thread attribution, cwd, and stop/cancel.
    const workerScript = join(tempDir, 'preview-worker.mjs')
    const serverScript = join(tempDir, 'dev-server.mjs')
    await writeFile(serverScript, [
      "import { createServer } from 'node:http'",
      "import { realpathSync } from 'node:fs'",
      "const server = createServer((_req, res) => {",
      "  res.writeHead(200, { 'content-type': 'application/json' })",
      "  res.end(JSON.stringify({",
      "    pid: process.pid,",
      "    cwd: realpathSync(process.cwd()),",
      "    threadId: process.env.T3CODE_THREAD_ID ?? null,",
      "    leakedKey: process.env.DEEPSEEK_API_KEY ?? null,",
      "    leakedDsh: process.env.DSH_SECRET_MARKER ?? null,",
      "  }))",
      "})",
      "server.listen(0, '127.0.0.1', () => {",
      "  const addr = server.address()",
      "  console.log('READY:' + addr.port)",
      "})",
    ].join('\n'))
    const cordisUrl = import.meta.resolve('@deepseek-ai/cordis')
    const subprocessLocalUrl = import.meta.resolve('@deepseek-ai/dsh-subprocess-local')
    await writeFile(workerScript, [
      `import { Context } from ${JSON.stringify(cordisUrl)}`,
      `import LocalSubprocessRuntime from ${JSON.stringify(subprocessLocalUrl)}`,
      "const ctx = new Context()",
      "await ctx.plugin(LocalSubprocessRuntime)",
      "const controller = new AbortController()",
      "const handle = ctx.subprocess.spawn({",
      "  argv: [process.execPath, process.argv[2]],",
      "  cwd: process.argv[3],",
      "  stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },",
      "  graceMs: 2000,",
      "  signal: controller.signal,",
      "})",
      "let buf = ''",
      "handle.stdout.on('data', chunk => {",
      "  buf += chunk.toString('utf8')",
      "  const match = /READY:(\\d+)/.exec(buf)",
      "  if (match) process.stdout.write('LISTENING:' + match[1] + '\\n')",
      "})",
      "process.stdin.on('data', chunk => {",
      "  if (chunk.toString('utf8').includes('STOP')) {",
      "    controller.abort()",
      "    void handle.waitForExit().then(() => ctx.fiber.dispose()).then(() => process.exit(0))",
      "  }",
      "})",
    ].join('\n'))

    const launchThreadWorker = (threadId: string, cwd: string) => new Promise<{
      proc: ChildProcess
      port: number
    }>((resolveWorker, rejectWorker) => {
      const proc = spawn(process.execPath, [workerScript, serverScript, cwd], {
        cwd: process.cwd(),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          T3CODE_THREAD_ID: threadId,
          DEEPSEEK_API_KEY: 'sk-worker-secret',
          DSH_SECRET_MARKER: 'dsh-worker-secret',
        },
      })
      childProcesses.push(proc)
      let out = ''
      let err = ''
      proc.stderr.on('data', (chunk: Buffer) => { err += chunk.toString('utf8') })
      proc.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
        const match = /LISTENING:(\d+)/.exec(out)
        if (match !== null) resolveWorker({ proc, port: Number(match[1]) })
      })
      proc.once('exit', (code) => {
        if (!out.includes('LISTENING:')) rejectWorker(new Error(`worker ${threadId} exited ${code}: ${err}`))
      })
    })

    const workerA = await launchThreadWorker('thread-alpha', dirA)
    const workerB = await launchThreadWorker('thread-beta', dirB)

    const infoA = await fetch(`http://127.0.0.1:${workerA.port}`).then(r => r.json()) as Record<string, unknown>
    const infoB = await fetch(`http://127.0.0.1:${workerB.port}`).then(r => r.json()) as Record<string, unknown>
    expect(infoA).toMatchObject({ cwd: dirA, threadId: 'thread-alpha', leakedKey: null, leakedDsh: null })
    expect(infoB).toMatchObject({ cwd: dirB, threadId: 'thread-beta', leakedKey: null, leakedDsh: null })
    expect(infoA.pid).not.toBe(infoB.pid)

    // Cancelling/stopping thread A terminates thread A's server while thread B stays live.
    const exitA = new Promise<number | null>(resolveExit => workerA.proc.once('exit', resolveExit))
    workerA.proc.stdin?.write('STOP\n')
    expect(await exitA).toBe(0)
    await expect(fetch(`http://127.0.0.1:${workerA.port}`)).rejects.toThrow()

    const stillAliveB = await fetch(`http://127.0.0.1:${workerB.port}`).then(r => r.json()) as Record<string, unknown>
    expect(stillAliveB).toMatchObject({ cwd: dirB, threadId: 'thread-beta' })

    const exitB = new Promise<number | null>(resolveExit => workerB.proc.once('exit', resolveExit))
    workerB.proc.stdin?.write('STOP\n')
    expect(await exitB).toBe(0)
  })
})
