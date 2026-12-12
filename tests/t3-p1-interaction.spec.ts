import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION, type AvailableCommand, type ContentBlock as AcpContentBlock } from '@agentclientprotocol/sdk'
import AttachmentStore, {
  AttachmentId,
  type ImageAttachmentLimits,
  type ImageAttachmentRef,
  type SaveImageAttachment,
  type StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { ToolCallId, type ContentBlock, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as skillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { PERMISSION_CONFIG_ID } from '../src/config-options.js'
import {
  adaptT3SkillPrompt,
  findT3SkillMentions,
  formatSkillCommandName,
  isT3CodeClient,
  userAuthoredSpan,
} from '../src/t3-skills.js'
import { makeHarness, textResponse, type BridgeHarness, type ScriptEntry } from './harness.js'

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

class MemoryImageStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 1024,
    maxImagesPerMessage: 2,
    maxMessageImageBytes: 2048,
    maxImagePixels: 100,
    maxImageDimension: 10,
    mediaTypes: ['image/png'],
  }

  private readonly stored = new Map<string, StoredImageAttachment>()

  validateImage(): Promise<void> {
    return Promise.resolve()
  }

  saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    const id = AttachmentId(`img-${this.stored.size}`)
    const ref: ImageAttachmentRef = {
      attachmentId: id,
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
    }
    this.stored.set(id, { ref, data: input.data })
    return Promise.resolve(ref)
  }

  readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    const found = this.stored.get(ref.attachmentId)
    return found === undefined ? Promise.reject(new Error('missing image')) : Promise.resolve(found)
  }
}

function exitPlanModeCall(callId: string, plan: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: ToolCallId(callId),
        name: 'exit_plan_mode',
        arguments: JSON.stringify({ plan }),
      },
    },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function commandSnapshots(harness: BridgeHarness, sessionId: string): AvailableCommand[][] {
  return harness.updates.flatMap(item => item.sessionId === sessionId
    && item.update.sessionUpdate === 'available_commands_update'
    ? [item.update.availableCommands]
    : [])
}

function modeUpdates(harness: BridgeHarness, sessionId: string): string[] {
  return harness.updates.flatMap(item => item.sessionId === sessionId
    && item.update.sessionUpdate === 'current_mode_update'
    ? [item.update.currentModeId]
    : [])
}

async function mountPlanAndPermissions(harness: BridgeHarness): Promise<void> {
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

function systemPromptText(request: BridgeHarness['adapter']['requests'][number] | undefined): string {
  const systemMessages = request?.messages.filter(message => message.role === 'system') ?? []
  const last = systemMessages.at(-1)
  return last?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
}

function permissionEventCount(harness: BridgeHarness, sessionId: string): number {
  const agent = harness.ctx.agents.get(SessionId(sessionId))
  const events = agent?.session.snapshotEvents() ?? []
  return events.filter(event => event.type === 'permission/preset'
    || (event.type as string) === 'sandbox/mode'
    || event.type === 'approval/policy').length
}

describe('T3 P1 skills helper unit coverage', () => {
  it('identifies T3 clients, formats skill command names, and unwraps T3 user-authored spans', () => {
    expect(isT3CodeClient('t3-code')).toBe(true)
    expect(isT3CodeClient('t3-code-provider-test')).toBe(true)
    expect(isT3CodeClient('t3-code-provider-probe')).toBe(true)
    expect(isT3CodeClient('t3-code-lookalike')).toBe(false)
    expect(isT3CodeClient('zed')).toBe(false)
    expect(isT3CodeClient(undefined)).toBe(false)

    expect(formatSkillCommandName('review-pr', true)).toBe('$review-pr')
    expect(formatSkillCommandName('review-pr', false)).toBe('review-pr')

    expect(userAuthoredSpan('<external_selection>echo $deploy</external_selection>')).toBeUndefined()
    expect(userAuthoredSpan('<external_file updated_at="2026-12-11">$deploy</external_file>')).toBeUndefined()
    expect(userAuthoredSpan('<runtime_info>T3 runtime $deploy</runtime_info>')).toBeUndefined()

    const wrapped = '<t3_code_instructions>\nrules $deploy\n</t3_code_instructions>\n\n<user_request>\n$deploy now\n</user_request>'
    const span = userAuthoredSpan(wrapped)
    expect(span).toBeDefined()
    expect(wrapped.slice(span!.start, span!.end)).toBe('$deploy now')

    // A malformed wrapper remains verbatim and cannot supply skill gestures.
    const malformed = '<t3_code_instructions>\nonly prefix\n</user_request>'
    expect(userAuthoredSpan(malformed)).toBeUndefined()
    expect(userAuthoredSpan('plain $deploy')).toEqual({ start: 0, end: 13 })
  })

  it('finds candidate $name mentions while excluding fences, inline code, math, escapes, and currency', () => {
    expect(findT3SkillMentions('no dollar here')).toEqual([])

    const complex = [
      'Start $alpha and $beta',
      'Escaped \\$escaped and \\`not-code\\` $gamma',
      'Inline code `$in-code` and ``a`b $in-double``',
      'Display math $$ \\$x + $in-display $$',
      'Inline math $in-inline + \\$y$ and $a + b$5 and $m + $n$$ and $line-break\n$after-newline',
      'Trailing dollar $',
      'Currency $20 $20k $5m $1e5 $123 $1-2 $HOME "$quoted" ${braced} $path/sub',
      '```bash',
      'echo $in-backtick-fence',
      '```',
      '~~~sh',
      'echo $in-tilde-fence',
      '~~~',
    ].join('\n')

    expect(findT3SkillMentions(complex).map(item => item.name)).toEqual([
      'alpha',
      'beta',
      'gamma',
      'a',
      'm',
      'line-break',
      'after-newline',
    ])

    // Unclosed inline code, unclosed display math, bad backtick info fence, and unclosed fence.
    expect(findT3SkillMentions('`unclosed $after-unclosed').map(item => item.name)).toEqual(['after-unclosed'])
    expect(findT3SkillMentions('$$ unclosed $after-unclosed-display').map(item => item.name)).toEqual([
      'after-unclosed-display',
    ])
    expect(findT3SkillMentions('```info`with-tick $after-bad-fence').map(item => item.name)).toEqual([
      'after-bad-fence',
    ])
    expect(findT3SkillMentions('```\n$in-unclosed-fence')).toEqual([])
    expect(findT3SkillMentions('$before-eof-fence\n```').map(item => item.name)).toEqual(['before-eof-fence'])

    // Inline math ending at EOF still excludes its interior.
    expect(findT3SkillMentions('compute $x + y$')).toEqual([])
    // Unclosed single dollar at EOF still allows earlier or non-math tokens.
    expect(findT3SkillMentions('keep $valid')).toEqual([{ start: 5, end: 11, name: 'valid' }])
  })

  it('does not rewrite partial skill names across adjacent text blocks', async () => {
    const prompt = ['$foo', '', 'bar', '$demo', ' ', '$valid'].map(text => ({ type: 'text' as const, text }))
    const resolve = vi.fn(async () => true)
    const adapted = await adaptT3SkillPrompt(
      prompt, [{ type: 'text', text: '$foobar$demo $valid' }], resolve, new AbortController().signal,
    )
    expect(resolve.mock.calls).toEqual([['valid']])
    expect(adapted).toEqual([{ type: 'text', text: '$foobar$demo /valid' }])
  })

  it('separates a follow-up skill gesture from T3 app context and runtime info', async () => {
    const prefix = '<external_selection>ignore $demo here</external_selection>'
    const suffix = '<runtime_info>ignore $demo here</runtime_info>\nMore instructions'
    for (const [before, after] of [[prefix, suffix], [' ', ' ']] as const) {
      const prompt = [before, '$demo', after].map(text => ({ type: 'text' as const, text }))
      const adapted = await adaptT3SkillPrompt(
        prompt, [], async name => name === 'demo', new AbortController().signal,
      )
      const expected = before === prefix ? prefix + '\n/demo\n' + suffix : ' /demo '
      expect(adapted).toEqual([{ type: 'text', text: expected }])
    }
  })

  it('adapts mixed prompt blocks (text, resource_link, image) and preserves unchanged blocks', async () => {
    const controller = new AbortController()
    const imageRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('img-1'),
      mediaType: 'image/png',
      bytes: 4,
      width: 1,
      height: 1,
    }
    const prompt: AcpContentBlock[] = [
      { type: 'text', text: '<external_ctx>$alpha</external_ctx>' },
      { type: 'text', text: '' },
      { type: 'text', text: 'Only $unknown here' },
      { type: 'text', text: 'Run $alpha and $alpha and $unknown' },
      { type: 'resource_link', name: 'spec.md', uri: 'file:///spec.md' },
      { type: 'image', mimeType: 'image/png', data: PNG_1X1_BASE64 },
      { type: 'text', text: 'Plain tail without mentions' },
    ]
    const admitted: ContentBlock[] = [
      {
        type: 'text',
        text: '<external_ctx>$alpha</external_ctx>Only $unknown hereRun $alpha and $alpha and $unknown\n[resource_link name="spec.md" uri="file:///spec.md"]\n',
      },
      { type: 'image', attachment: imageRef },
      { type: 'text', text: 'Plain tail without mentions' },
    ]

    const resolved: string[] = []
    const adapted = await adaptT3SkillPrompt(
      prompt,
      admitted,
      async (name) => {
        resolved.push(name)
        return name === 'alpha'
      },
      controller.signal,
    )
    expect(resolved).toEqual(['unknown', 'alpha'])
    expect(adapted).toEqual([
      {
        type: 'text',
        text: '<external_ctx>$alpha</external_ctx>Only $unknown hereRun /alpha and /alpha and $unknown\n[resource_link name="spec.md" uri="file:///spec.md"]\n',
      },
      { type: 'image', attachment: imageRef },
      { type: 'text', text: 'Plain tail without mentions' },
    ])

    // When no candidate resolves as valid, returns the exact original array reference.
    const unchanged = await adaptT3SkillPrompt(
      [{ type: 'text', text: 'Only $unknown' }],
      [{ type: 'text', text: 'Only $unknown' }],
      async () => false,
      controller.signal,
    )
    expect(unchanged).toEqual([{ type: 'text', text: 'Only $unknown' }])

    // When no candidate exists at all, returns without calling resolver.
    const noCandidates: ContentBlock[] = [{ type: 'text', text: 'plain text' }]
    expect(await adaptT3SkillPrompt(
      [{ type: 'text', text: 'plain text' }],
      noCandidates,
      async () => { throw new Error('should not run') },
      controller.signal,
    )).toBe(noCandidates)
  })
})

describe('T3 P1 elicitation, plan review, and skills integration', () => {
  let harness: BridgeHarness | undefined
  const tempDirs: string[] = []

  afterEach(async () => {
    await harness?.dispose()
    harness = undefined
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  it('routes T3 form elicitation with qN_other for single-choice while keeping multi-select and non-T3 contracts', async () => {
    harness = await makeHarness([])
    await harness.ctx.plugin(UserQuestionService)
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 't3-code', version: '0.1.15' },
    })
    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const baselinePermEvents = permissionEventCount(harness, created.sessionId)
    const agent = harness.ctx.agents.get(SessionId(created.sessionId))!

    harness.onElicitation = () => ({
      action: 'accept',
      content: {
        q0_other: 'Custom single-choice text',
        q1: ['Tests', 'Docs'],
        q1_custom: 'Keep it fast',
      },
    })

    const answer = await harness.ctx.userQuestions.ask({
      agent,
      questions: [
        {
          id: 'single',
          header: 'Route',
          question: 'Pick a route',
          options: [{ label: 'Fast' }, { label: 'Safe' }],
        },
        {
          id: 'multi',
          header: 'Checks',
          question: 'Pick checks',
          options: [{ label: 'Tests' }, { label: 'Docs' }],
          multiSelect: true,
        },
      ],
    })

    expect(answer).toEqual({
      answers: [
        { id: 'single', selected: [], custom: 'Custom single-choice text' },
        { id: 'multi', selected: ['Tests', 'Docs'], custom: 'Keep it fast' },
      ],
    })
    const firstReq = harness.elicitationRequests[0]
    expect(firstReq?.mode).toBe('form')
    if (firstReq?.mode !== 'form') throw new Error('expected form elicitation')
    const properties = (firstReq.requestedSchema as { properties: Record<string, unknown> }).properties
    expect(properties).toHaveProperty('q0')
    expect(properties).toHaveProperty('q0_other')
    expect(properties).not.toHaveProperty('q0_custom')
    expect(properties).toHaveProperty('q1')
    expect(properties).toHaveProperty('q1_custom')
    expect(properties).not.toHaveProperty('q1_other')
  })

  it('covers plan review accept, reject, revise via q0_other, dismiss, and restore without changing permissions', async () => {
    const planText = '# Migration Plan\n\n1. Update adapter\n2. Run tests'
    const script: ScriptEntry[] = [
      // Turn 1: reject ("Keep planning"), then revise via T3 q0_other, then approve -> Step 4 executes in default mode.
      exitPlanModeCall('call-reject', planText),
      exitPlanModeCall('call-revise', planText),
      exitPlanModeCall('call-approve', planText),
      textResponse('implemented approved plan'),
      // Turn 2 (after re-entering plan mode): user dismisses plan review -> turn concludes cleanly, stays in plan mode.
      exitPlanModeCall('call-dismiss', planText),
    ]
    harness = await makeHarness(script)
    await mountPlanAndPermissions(harness)
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 't3-code', version: '0.1.15' },
    })

    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    expect(created.modes?.currentModeId).toBe('default')
    expect(created.configOptions).toContainEqual(expect.objectContaining({
      id: PERMISSION_CONFIG_ID,
      currentValue: 'workspace-write',
    }))

    const baselinePermEvents = permissionEventCount(harness, created.sessionId)
    await harness.client.setSessionMode({ sessionId: created.sessionId, modeId: 'plan' })
    expect(modeUpdates(harness, created.sessionId)).toEqual(['plan'])
    expect(permissionEventCount(harness, created.sessionId)).toBe(baselinePermEvents)

    let elicitationStep = 0
    harness.onElicitation = (req) => {
      if (req.mode !== 'form') throw new Error('expected form elicitation')
      const properties = (req.requestedSchema as { properties: Record<string, unknown> }).properties
      expect(properties).toHaveProperty('q0')
      expect(properties).toHaveProperty('q0_other')
      expect(properties).not.toHaveProperty('q0_custom')
      elicitationStep += 1
      if (elicitationStep === 1) return { action: 'accept', content: { q0: 'Keep planning' } }
      if (elicitationStep === 2) return { action: 'accept', content: { q0_other: 'Add rollback verification' } }
      if (elicitationStep === 3) return { action: 'accept', content: { q0: 'Approve' } }
      return { action: 'cancel' }
    }

    await expect(harness.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'Draft a migration plan.' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })

    // Step 1..3 ran in plan mode (guidance present); Step 4 ran in default mode after approval (guidance absent).
    expect(harness.adapter.requests).toHaveLength(4)
    expect(systemPromptText(harness.adapter.requests[0])).toContain('PLAN_GUIDANCE_MARKER')
    expect(systemPromptText(harness.adapter.requests[1])).toContain('PLAN_GUIDANCE_MARKER')
    expect(systemPromptText(harness.adapter.requests[2])).toContain('PLAN_GUIDANCE_MARKER')
    expect(systemPromptText(harness.adapter.requests[3])).not.toContain('PLAN_GUIDANCE_MARKER')

    // Verify revision feedback from T3 q0_other reached the model in the tool result.
    const step3ToolResults = harness.adapter.requests[2]?.messages.filter(message => message.role === 'tool') ?? []
    expect(step3ToolResults.some(message => message.content.some(block =>
      block.type === 'text' && block.text.includes('Add rollback verification'),
    ))).toBe(true)

    expect(modeUpdates(harness, created.sessionId)).toEqual(['plan', 'default'])
    expect(permissionEventCount(harness, created.sessionId)).toBe(baselinePermEvents)

    // Close and restore after approval: committed default mode is restored via session/load.
    await harness.client.closeSession({ sessionId: created.sessionId })
    const loadedDefault = await harness.client.loadSession({
      sessionId: created.sessionId,
      cwd: process.cwd(),
      mcpServers: [],
    })
    expect(loadedDefault.modes?.currentModeId).toBe('default')
    expect(loadedDefault.configOptions).toContainEqual(expect.objectContaining({
      id: PERMISSION_CONFIG_ID,
      currentValue: 'workspace-write',
    }))

    // Re-enter plan mode and dismiss review dialog: concludes turn cleanly and stays in plan mode.
    const loadedPermEvents = permissionEventCount(harness, created.sessionId)
    await harness.client.setSessionMode({ sessionId: created.sessionId, modeId: 'plan' })
    await expect(harness.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'Present the plan again.' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.adapter.requests).toHaveLength(5)
    expect(modeUpdates(harness, created.sessionId)).toEqual(['plan', 'default', 'plan'])
    expect(permissionEventCount(harness, created.sessionId)).toBe(loadedPermEvents)

    // Close and resume while in plan mode: committed plan mode is preserved on session/resume.
    await harness.client.closeSession({ sessionId: created.sessionId })
    const resumedPlan = await harness.client.resumeSession({
      sessionId: created.sessionId,
      cwd: process.cwd(),
      mcpServers: [],
    })
    expect(resumedPlan.modes?.currentModeId).toBe('plan')
    expect(resumedPlan.configOptions).toContainEqual(expect.objectContaining({
      id: PERMISSION_CONFIG_ID,
      currentValue: 'workspace-write',
    }))
  })

  it('handles plan review turn cancellation, in-turn mode undo, /plan off pending undo, and post-approval cancel', async () => {
    const planText = '# Cancel Plan\n\n1. Step one'
    const elicitationOpened = Promise.withResolvers<void>()
    let cancelOnSecondCall = false

    const script: ScriptEntry[] = [
      // Turn 1: hang while we queue plan mode and undo it back to default in-turn.
      'hang',
      // Turn 2: hang while we queue plan mode, then cancel turn so pending stays active for /plan off undo.
      'hang',
      // Turn 3: enter plan mode, call exit_plan_mode, cancel during elicitation -> stays in plan mode.
      exitPlanModeCall('call-cancel-review', planText),
      // Turn 4: call exit_plan_mode -> approve -> cancel before Step 2 finishes -> syncMode reflects pending default, then undo to plan.
      exitPlanModeCall('call-approve-then-cancel', planText),
      'hang',
    ]
    harness = await makeHarness(script)
    await mountPlanAndPermissions(harness)
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 't3-code', version: '0.1.15' },
    })

    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const baselinePermEvents = permissionEventCount(harness, created.sessionId)

    // 1) In-turn queued switch + undo via session/set_mode before next step.
    const turn1 = harness.client.prompt({ sessionId: created.sessionId, prompt: [{ type: 'text', text: 't1' }] })
    await vi.waitFor(() => { expect(harness!.adapter.requests).toHaveLength(1) })
    await harness.client.setSessionMode({ sessionId: created.sessionId, modeId: 'plan' })
    await harness.client.setSessionMode({ sessionId: created.sessionId, modeId: 'default' })
    await harness.client.cancel({ sessionId: created.sessionId })
    await expect(turn1).resolves.toEqual({ stopReason: 'cancelled' })
    expect(modeUpdates(harness, created.sessionId)).toEqual(['plan', 'default'])
    const agent = harness.ctx.agents.get(SessionId(created.sessionId))!
    expect(agent.session.snapshotEvents().some(event => event.type === 'plan/mode')).toBe(false)

    // 2) In-turn queued switch -> cancel turn -> /plan off cancels pending without plan/mode event, syncing mode back to default!
    const turn2 = harness.client.prompt({ sessionId: created.sessionId, prompt: [{ type: 'text', text: 't2' }] })
    await vi.waitFor(() => { expect(harness!.adapter.requests).toHaveLength(2) })
    await harness.client.setSessionMode({ sessionId: created.sessionId, modeId: 'plan' })
    await harness.client.cancel({ sessionId: created.sessionId })
    await expect(turn2).resolves.toEqual({ stopReason: 'cancelled' })
    expect(modeUpdates(harness, created.sessionId)).toEqual(['plan', 'default', 'plan'])

    await expect(harness.client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '/plan off' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(modeUpdates(harness, created.sessionId)).toEqual(['plan', 'default', 'plan', 'default'])
    expect(agent.session.snapshotEvents().some(event => event.type === 'plan/mode')).toBe(false)

    // 3) Enter committed plan mode, then cancel while plan review elicitation is open.
    await harness.client.setSessionMode({ sessionId: created.sessionId, modeId: 'plan' })
    const neverReply = new Promise<never>(() => {})
    harness.onElicitation = () => {
      if (!cancelOnSecondCall) {
        elicitationOpened.resolve()
        return neverReply as never
      }
      return { action: 'accept', content: { q0: 'Approve' } }
    }
    const turn3 = harness.client.prompt({ sessionId: created.sessionId, prompt: [{ type: 'text', text: 't3' }] })
    await elicitationOpened.promise
    await harness.client.cancel({ sessionId: created.sessionId })
    await expect(turn3).resolves.toEqual({ stopReason: 'cancelled' })
    expect(harness.ctx.get('planMode')?.get(agent)).toEqual({ active: true })

    // 4) Approve exit_plan_mode, then cancel during Step 2 (after plan/mode committed default).
    cancelOnSecondCall = true
    const turn4 = harness.client.prompt({ sessionId: created.sessionId, prompt: [{ type: 'text', text: 't4' }] })
    await vi.waitFor(() => { expect(harness!.adapter.requests).toHaveLength(5) })
    await harness.client.cancel({ sessionId: created.sessionId })
    await expect(turn4).resolves.toEqual({ stopReason: 'cancelled' })
    expect(modeUpdates(harness, created.sessionId).at(-1)).toBe('default')
    expect(permissionEventCount(harness, created.sessionId)).toBe(baselinePermEvents)
  })

  it('syncs uncommitted pending exit when cancelled before pre-step and restores only committed mode', async () => {
    const planText = '# Pending Exit Plan\n\n1. Do work'
    harness = await makeHarness([
      exitPlanModeCall('call-pending-exit', planText),
      'hang',
    ])
    await mountPlanAndPermissions(harness)
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 't3-code', version: '0.1.15' },
    })

    const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const baselinePermEvents = permissionEventCount(harness, created.sessionId)
    await harness.client.setSessionMode({ sessionId: created.sessionId, modeId: 'plan' })

    // Pause before Step 2's pre-step runs, cancel the turn right after exit_plan_mode sets pending: false.
    const agent = harness.ctx.agents.get(SessionId(created.sessionId))!
    const step2Reached = Promise.withResolvers<void>()
    let preStepCount = 0
    harness.ctx.on('agent/pre-step', async (args, next) => {
      preStepCount += 1
      if (preStepCount === 2) {
        step2Reached.resolve()
        await new Promise<void>((resolve) => {
          args.signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
        return { kind: 'reject' as const, reason: 'cancelled before pre-step commit' }
      }
      return next()
    })

    harness.onElicitation = () => ({ action: 'accept', content: { q0: 'Approve' } })
    const turn = harness.client.prompt({ sessionId: created.sessionId, prompt: [{ type: 'text', text: 'plan it' }] })
    await step2Reached.promise
    await harness.client.cancel({ sessionId: created.sessionId })
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })

    // Pending exit is still active in memory, so syncMode reported 'default'.
    expect(harness.ctx.get('planMode')?.get(agent)).toEqual({ active: true, pending: false })
    expect(modeUpdates(harness, created.sessionId)).toEqual(['plan', 'default'])

    // Close before committing the pending exit; restore reflects the durable committed 'plan' state.
    await harness.client.closeSession({ sessionId: created.sessionId })
    const restored = await harness.client.resumeSession({
      sessionId: created.sessionId,
      cwd: process.cwd(),
      mcpServers: [],
    })
    expect(restored.modes?.currentModeId).toBe('plan')
  })

  it('supports T3 probe $name skills, attachments, cancellation, command precedence, and cwd/session isolation', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'dsh-p1-skill-a-'))
    const dirB = await mkdtemp(join(tmpdir(), 'dsh-p1-skill-b-'))
    const emptyHome = await mkdtemp(join(tmpdir(), 'dsh-p1-home-'))
    const emptyAgents = await mkdtemp(join(tmpdir(), 'dsh-p1-agents-'))
    tempDirs.push(dirA, dirB, emptyHome, emptyAgents)
    await mkdir(join(dirA, '.agents', 'skills', 'cwd-only-a'), { recursive: true })
    await writeFile(
      join(dirA, '.agents', 'skills', 'cwd-only-a', 'SKILL.md'),
      '---\nname: cwd-only-a\ndescription: Skill only in dirA\n---\nInstructions strictly for dirA.\n',
    )
    await mkdir(join(dirB, '.agents', 'skills', 'cwd-only-b'), { recursive: true })
    await writeFile(
      join(dirB, '.agents', 'skills', 'cwd-only-b', 'SKILL.md'),
      '---\nname: cwd-only-b\ndescription: Skill only in dirB\n---\nInstructions strictly for dirB.\n',
    )

    harness = await makeHarness([
      textResponse('image + skill ok'),
      textResponse('mixed / and $ ok'),
      textResponse('dirB isolated'),
    ])
    await harness.ctx.plugin(MemoryImageStore)
    await harness.ctx.plugin(skillFilesystem, {
      dshHome: emptyHome,
      agentsHome: emptyAgents,
      watch: false,
    })
    harness.ctx.skills.register({
      name: 'skill-a',
      description: 'Global skill A',
      invocation: { modelInvocable: false, userInvocable: true },
      source: 'runtime',
      content: 'Body of skill A.',
    })
    harness.ctx.commands.register({
      name: 'shared-cmd',
      description: 'Real command',
      handler: ({ rawInput }) => ({ kind: 'success', text: `cmd:${rawInput.trim()}` }),
    })

    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 't3-code-provider-test', version: '0.1.15' },
    })

    const sessionA = (await harness.client.newSession({ cwd: dirA, mcpServers: [] })).sessionId
    const sessionB = (await harness.client.newSession({ cwd: dirB, mcpServers: [] })).sessionId

    await vi.waitFor(() => {
      expect(commandSnapshots(harness!, sessionA).at(-1)?.map(c => c.name)).toEqual([
        '$cwd-only-a',
        '$skill-a',
        'shared-cmd',
      ])
      expect(commandSnapshots(harness!, sessionB).at(-1)?.map(c => c.name)).toEqual([
        '$cwd-only-b',
        '$skill-a',
        'shared-cmd',
      ])
    })

    // Image + resource_link + $cwd-only-a preserves attachments and invokes durable skill.
    await expect(harness.client.prompt({
      sessionId: sessionA,
      prompt: [
        { type: 'text', text: 'Inspect $cwd-only-a please' },
        { type: 'resource_link', name: 'notes.md', uri: 'file:///notes.md' },
        { type: 'image', mimeType: 'image/png', data: PNG_1X1_BASE64 },
      ],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.adapter.requests[0]?.messages).toContainEqual(expect.objectContaining({
      source: { kind: 'skill-invocation', name: 'cwd-only-a', form: 'instructions' },
    }))
    expect(harness.adapter.requests[0]?.messages.some(message =>
      message.content.some(block => block.type === 'image'),
    )).toBe(true)

    // Mixed /skill-a and $cwd-only-a invokes both durably.
    await expect(harness.client.prompt({
      sessionId: sessionA,
      prompt: [{ type: 'text', text: '/skill-a together with $cwd-only-a' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    const mixedSources = harness.adapter.requests[1]?.messages
      .filter(message => message.source?.kind === 'skill-invocation')
      .map(message => (message.source as { name: string }).name)
    expect(mixedSources).toContain('skill-a')
    expect(mixedSources).toContain('cwd-only-a')

    // Real slash command with $skill-a argument runs command directly without skill injection.
    await expect(harness.client.prompt({
      sessionId: sessionA,
      prompt: [{ type: 'text', text: '/shared-cmd $skill-a' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.adapter.requests).toHaveLength(2)
    expect(harness.updates).toContainEqual({
      sessionId: sessionA,
      update: expect.objectContaining({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'cmd:$skill-a' },
      }),
    })

    // Session B (dirB) cannot invoke dirA's skill via $cwd-only-a.
    await expect(harness.client.prompt({
      sessionId: sessionB,
      prompt: [{ type: 'text', text: 'Try $cwd-only-a in dirB' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.adapter.requests[2]?.messages.some(message =>
      message.source?.kind === 'skill-invocation',
    )).toBe(false)

    // Cancellation while resolving $slow-skill cancels cleanly before enqueuing any user message.
    const originalGet = harness.ctx.skills.get.bind(harness.ctx.skills)
    const started = Promise.withResolvers<void>()
    vi.spyOn(harness.ctx.skills, 'get').mockImplementation((name, options = {}) => {
      if (name !== 'slow-t3-skill' || options.signal === undefined) return originalGet(name, options)
      started.resolve()
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          reject(options.signal?.reason instanceof Error ? options.signal.reason : new Error('aborted'))
        }, { once: true })
      })
    })

    const pendingPrompt = harness.client.prompt({
      sessionId: sessionB,
      prompt: [{ type: 'text', text: 'Run $slow-t3-skill now' }],
    })
    await started.promise
    await harness.client.cancel({ sessionId: sessionB })
    await expect(pendingPrompt).resolves.toEqual({ stopReason: 'cancelled' })
    expect(harness.adapter.requests).toHaveLength(3)
  })

  it('keeps $name untouched as plain text for non-T3 clients', async () => {
    harness = await makeHarness([textResponse('non-t3 plain')])
    harness.ctx.skills.register({
      name: 'user-only',
      description: 'User-only skill',
      invocation: { modelInvocable: false, userInvocable: true },
      source: 'runtime',
      content: 'Should not load from $name on non-T3.',
    })
    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'zed', version: '0.180.0' },
    })
    const { sessionId } = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    await vi.waitFor(() => {
      expect(commandSnapshots(harness!, sessionId).at(-1)).toEqual([
        { name: 'user-only', description: 'User-only skill' },
      ])
    })

    await expect(harness.client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: '$user-only should stay plain on Zed' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.adapter.requests[0]?.messages.some(message =>
      message.source?.kind === 'skill-invocation',
    )).toBe(false)
  })
})
