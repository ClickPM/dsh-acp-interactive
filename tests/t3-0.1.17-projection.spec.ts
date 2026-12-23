import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type SessionNotification } from '@agentclientprotocol/sdk'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as shellEnv from '@deepseek-ai/dsh-shell-env'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as toolBash from '@deepseek-ai/dsh-tool-bash'
import * as toolCallTimeoutPolicy from '@deepseek-ai/dsh-tool-call-timeout-policy'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { makeHarness, textResponse, type BridgeHarness } from './harness.js'

type Update = SessionNotification['update']

function toolCallStep(callId: string, name: string, args: unknown): StreamChunk[] {
  const serialized = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(callId), name, arguments: serialized } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function ownUpdates(harness: BridgeHarness, sessionId: string, since = 0): Update[] {
  return harness.updates.slice(since).filter(item => item.sessionId === sessionId).map(item => item.update)
}

/** Same pending and result views the published `bash` tool returns for a foreground command. */
function registerShellFixture(harness: BridgeHarness): void {
  harness.ctx.tools.register(defineContentToolFixture({
    name: 'shell_fixture',
    description: 'Run a shell command',
    parameters: { command: { type: 'string' }, description: { type: 'string' } },
    presentCall: (args: { command: string; description?: string }) => ({
      card: 'terminal',
      title: args.command,
      ...args.description === undefined ? {} : { description: args.description },
    }),
    presentResult: () => ({ card: 'terminal', output: 'hello\n', exitCode: 3 }),
    execute: () => Promise.resolve([{ type: 'text', text: 'hello\nEXIT:3' }]),
  }))
}

async function mountPlanMode(harness: BridgeHarness): Promise<void> {
  harness.ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new Error('plan test does not execute shell') },
    run() { throw new Error('plan test does not execute shell') },
    start() { throw new Error('plan test does not execute shell') },
  })
  await harness.ctx.plugin(ApprovalService)
  await harness.ctx.plugin(PermissionPresetService, {})
  await harness.ctx.plugin(UserQuestionService)
  await harness.ctx.plugin(PlanModeController, { section: 'PLAN_GUIDANCE_MARKER' })
}

describe('T3 Code 0.1.17 projection', () => {
  let harness: BridgeHarness | undefined
  let tempDir: string | undefined

  afterEach(async () => {
    await harness?.dispose()
    harness = undefined
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true })
    tempDir = undefined
  })

  it.skipIf(process.platform === 'win32')('projects the published bash tool as a structured T3 command row', async () => {
    tempDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-acp-t3-bash-')))
    const args = { description: 'Print a greeting and fail', command: 'printf "hello\\n"; exit 3' }
    harness = await makeHarness([toolCallStep('bash-1', 'bash', args), textResponse('done')])
    await harness.ctx.plugin(LocalSandboxProvider)
    await harness.ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: tempDir })
    await harness.ctx.plugin(LocalSubprocessRuntime)
    await harness.ctx.plugin(toolCallTimeoutPolicy)
    await harness.ctx.plugin(SandboxBashExecutor, { timeoutMs: 15_000 })
    await harness.ctx.plugin(LocalJobRegistry)
    await harness.ctx.plugin(shellEnv)
    await harness.ctx.plugin(WorkingDirectoryService, { defaultDirectory: tempDir })
    await harness.ctx.plugin(toolBash)
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 't3-code', version: '0.1.17' },
    })
    const { sessionId } = await harness.client.newSession({ cwd: tempDir, mcpServers: [] })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'run it' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })
    const updates = ownUpdates(harness, sessionId)
    expect(updates.find(update => update.sessionUpdate === 'tool_call' && update.toolCallId === 'bash-1'))
      .toMatchObject({ kind: 'execute', title: args.command, rawInput: { command: args.command, description: args.description } })
    const result = updates.find(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'bash-1')
    expect(result).toMatchObject({ rawOutput: { output: 'hello', exitCode: 3 } })
    expect(JSON.stringify(result)).not.toContain('```console')
  })

  it('sends T3 structured command input, exit status, and unfenced output while Zed keeps the console text', async () => {
    const args = { command: 'echo hello; exit 3', description: 'Print a greeting' }
    for (const clientInfo of [{ name: 't3-code', version: '0.1.17' }, { name: 'zed', version: '0.200.0' }]) {
      harness = await makeHarness([toolCallStep('sh-1', 'shell_fixture', args), textResponse('done')])
      registerShellFixture(harness)
      await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo })
      const { sessionId } = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
      await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'run it' }] }))
        .resolves.toEqual({ stopReason: 'end_turn' })
      const updates = ownUpdates(harness, sessionId)
      const call = updates.find(update => update.sessionUpdate === 'tool_call' && update.toolCallId === 'sh-1')
      const result = updates.find(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'sh-1')
      if (clientInfo.name === 't3-code') {
        expect(call).toMatchObject({ kind: 'execute', title: args.command, rawInput: args })
        expect(result).toMatchObject({
          status: 'completed',
          rawOutput: { output: 'hello', exitCode: 3 },
          content: [{ type: 'content', content: { type: 'text', text: 'hello' } }],
        })

        // History replay projects the same structured card.
        await harness.client.closeSession({ sessionId })
        const before = harness.updates.length
        await harness.client.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] })
        const replayed = ownUpdates(harness, sessionId, before)
        expect(replayed.find(update => update.sessionUpdate === 'tool_call')).toMatchObject({ rawInput: args })
        expect(replayed.find(update => update.sessionUpdate === 'tool_call_update'))
          .toMatchObject({ rawOutput: { output: 'hello', exitCode: 3 } })
      } else {
        expect(call).toMatchObject({ kind: 'execute', rawInput: args.command })
        expect(result).not.toHaveProperty('rawOutput')
        expect(result).toMatchObject({
          content: [{ type: 'content', content: { type: 'text', text: '```console\nhello\n```' } }],
        })
      }
      await harness.dispose()
      harness = undefined
    }
  })

  it('shows the reviewed plan as a T3 plan card before the question and removes it after the answer', async () => {
    const plan = '# Migration Plan\n\n1. Update adapter\n2. Run tests'
    const call = (callId: string): StreamChunk[] => toolCallStep(callId, 'exit_plan_mode', { plan })
    harness = await makeHarness([call('review-1'), call('review-2'), textResponse('implemented')])
    await mountPlanMode(harness)
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { elicitation: { form: {} }, plan: {} },
      clientInfo: { name: 't3-code', version: '0.1.17' },
    })
    const { sessionId } = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    await harness.client.setSessionMode({ sessionId, modeId: 'plan' })

    const seenAtElicitation: Update[][] = []
    let step = 0
    harness.onElicitation = () => {
      seenAtElicitation.push(ownUpdates(harness!, sessionId))
      step += 1
      return step === 1
        ? { action: 'accept', content: { q0: 'Keep planning' } }
        : { action: 'accept', content: { q0: 'Approve' } }
    }
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'plan it' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })

    // Each card is on the wire before its question opens.
    for (const [index, callId] of ['review-1', 'review-2'].entries()) {
      expect(seenAtElicitation[index]?.at(-1)).toEqual({
        sessionUpdate: 'plan_update',
        plan: { type: 'markdown', planId: `plan-review:${callId}`, content: plan },
      })
    }
    const cards = ownUpdates(harness, sessionId).filter(update => (
      update.sessionUpdate === 'plan_update' || update.sessionUpdate === 'plan_removed'
    ))
    expect(cards).toEqual([
      { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'plan-review:review-1', content: plan } },
      { sessionUpdate: 'plan_removed', planId: 'plan-review:review-1' },
      { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'plan-review:review-2', content: plan } },
      { sessionUpdate: 'plan_removed', planId: 'plan-review:review-2' },
    ])

    // Plan cards are UI-only: no durable event and no model-visible message mentions them.
    const agent = harness.ctx.agents.get(SessionId(sessionId))!
    expect(agent.session.snapshotEvents().some(event => event.type.startsWith('plan/') && event.type !== 'plan/mode'))
      .toBe(false)
    const modelText = harness.adapter.requests.flatMap(request => request.messages)
      .filter(message => message.role === 'user')
      .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
      .join('\n')
    expect(modelText).not.toContain('plan-review:')

    // History replay does not resend transient review cards.
    await harness.client.closeSession({ sessionId })
    const before = harness.updates.length
    await harness.client.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] })
    expect(ownUpdates(harness, sessionId, before).some(update => update.sessionUpdate === 'plan_update')).toBe(false)
  })

  it('sends no plan card to a client that did not advertise plan updates', async () => {
    const plan = '# Plan\n\n1. Do it'
    harness = await makeHarness([toolCallStep('review-1', 'exit_plan_mode', { plan }), textResponse('done')])
    await mountPlanMode(harness)
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { elicitation: { form: {} }, plan: null },
      clientInfo: { name: 't3-code', version: '0.1.16' },
    })
    const { sessionId } = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    await harness.client.setSessionMode({ sessionId, modeId: 'plan' })
    harness.onElicitation = () => ({ action: 'accept', content: { q0: 'Approve' } })
    await expect(harness.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'plan it' }] }))
      .resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.elicitationRequests).toHaveLength(1)
    expect(ownUpdates(harness, sessionId).some(update => (
      update.sessionUpdate === 'plan_update' || update.sessionUpdate === 'plan_removed'
    ))).toBe(false)
  })
})
