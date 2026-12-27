import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ClientSideConnection,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type Agent,
  type Client,
  type SessionNotification,
} from '@agentclientprotocol/sdk'
import AttachmentStore, {
  AttachmentId,
  type ImageAttachmentLimits,
  type ImageAttachmentRef,
  type SaveImageAttachment,
  type StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import {
  LlmAdapter,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import { SessionId } from '@deepseek-ai/dsh-session'
import { decodeModelValue, encodeModelValue } from '../src/config-options.js'
import { makeHarness, textResponse, type BridgeHarness } from './harness.js'

const BIN_PATH = resolve('lib/bin.js')

class ProbeTestAttachments extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 1024,
    maxImagesPerMessage: 2,
    maxMessageImageBytes: 2048,
    maxImagePixels: 100,
    maxImageDimension: 10,
    mediaTypes: ['image/png'],
  }

  validateImage(): Promise<void> {
    return Promise.resolve()
  }

  saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.resolve({
      attachmentId: AttachmentId('probe-img-0'),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
    })
  }

  readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return Promise.reject(new Error('not used'))
  }
}

class MultiModelProbeAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly providerDisplay: Record<string, string>
  private readonly modelsByProvider: Record<string, readonly LlmResolvedModelInfo[]>

  constructor(
    providerDisplay: Record<string, string>,
    modelsByProvider: Record<string, readonly LlmResolvedModelInfo[]>,
  ) {
    super()
    this.providerDisplay = providerDisplay
    this.modelsByProvider = modelsByProvider
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.providerDisplay[provider] ?? provider }
  }

  override listModels(provider: string): Promise<readonly LlmResolvedModelInfo[]> {
    return Promise.resolve(this.modelsByProvider[provider] ?? [])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const found = (this.modelsByProvider[provider] ?? []).find(candidate => candidate.id === model)
    if (found === undefined) return Promise.reject(new Error(`unknown model ${provider}/${model}`))
    return Promise.resolve(found)
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    for (const chunk of textResponse(`ok:${options.provider}:${options.model}:${options.reasoningEffort ?? 'default'}`)) {
      yield chunk
    }
  }
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    const nested = await Promise.all(entries.map(async (entry) => {
      const full = join(dir, entry.name)
      return entry.isDirectory() ? await listFilesRecursive(full) : [full]
    }))
    return nested.flat()
  } catch {
    return []
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
}

describe('P0: T3 zero-residue model probe, staged selection, and raw model names', () => {
  let harness: BridgeHarness | undefined
  const roots: string[] = []

  afterEach(async () => {
    await harness?.dispose().catch(() => undefined)
    harness = undefined
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  })

  it('stages model and reasoning_effort switches and switch-backs on MCP-free probes without creating agents or persisted records', async () => {
    const low = ReasoningEffortId('low')
    const high = ReasoningEffortId('high')
    const max = ReasoningEffortId('max')

    for (const probeClientName of ['t3-code-provider-test', 't3-code-provider-probe'] as const) {
      harness = await makeHarness([], { provider: 'custom', model: 'plain-b' })
      const adapter = new MultiModelProbeAdapter(
        { official: 'DeepSeek', custom: 'Custom Gateway' },
        {
          official: [{
            provider: 'official',
            id: 'deepseek-v4-pro',
            name: 'DeepSeek V4 Pro',
            context: { contextWindow: 128_000 },
            inputModalities: ['text'],
            reasoning: { efforts: [{ id: low, name: 'Low' }, { id: high, name: 'High' }, { id: max, name: 'Max' }] },
          }],
          custom: [
            {
              provider: 'custom',
              id: 'deepseek-v4-pro',
              name: 'DeepSeek V4 Pro',
              context: { contextWindow: 128_000 },
              inputModalities: ['text', 'image'],
              reasoning: { efforts: [{ id: low, name: 'Low' }, { id: high, name: 'High' }] },
            },
            {
              provider: 'custom',
              id: 'deepseek-v4-pro-mirror',
              name: 'DeepSeek V4 Pro',
              context: { contextWindow: 128_000 },
              inputModalities: ['text'],
              reasoning: { efforts: [{ id: low, name: 'Low' }] },
            },
            {
              provider: 'custom',
              id: 'plain-b',
              name: 'Plain B',
              context: { contextWindow: 64_000 },
              inputModalities: ['text'],
            },
          ],
        },
      )
      harness.ctx.llm.registerAdapter(['official', 'custom'], adapter)

      await harness.client.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: probeClientName, version: '0.1.15' },
        clientCapabilities: {},
      })

      // Default route has NO reasoning effort: omit thought_level (do not fabricate),
      // while still advertising truthful per-model _meta and raw model display names.
      const created = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] }) as {
        sessionId: string
        configOptions?: Array<{ id: string; currentValue?: string; options?: Array<{ group?: string; options?: Array<{ value: string; name: string }> }> }>
        models?: {
          currentModelId: string
          availableModels: Array<{ modelId: string; name: string; _meta?: Record<string, unknown> }>
        }
      }
      expect(harness.ctx.agents.list()).toEqual([])
      expect(harness.persisted.size).toBe(0)
      expect(created.configOptions?.find(option => option.id === 'reasoning_effort')).toBeUndefined()
      expect(created.models?.currentModelId).toBe('custom:plain-b')
      const createdModelOption = created.configOptions?.find(option => option.id === 'model')
      const createdModelNames = new Map(
        (createdModelOption?.options ?? []).flatMap(group => (group.options ?? []).map(opt => [opt.value, opt.name] as const)),
      )
      expect(createdModelNames.get('official:deepseek-v4-pro')).toBe('DeepSeek V4 Pro')
      expect(createdModelNames.get('custom:deepseek-v4-pro')).toBe('DeepSeek V4 Pro')
      expect(createdModelNames.get('custom:deepseek-v4-pro-mirror')).toBe('DeepSeek V4 Pro')
      expect(createdModelNames.get('custom:plain-b')).toBe('Plain B')
      expect(created.models?.availableModels).toEqual(expect.arrayContaining([
        expect.objectContaining({
          modelId: 'official:deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          _meta: expect.objectContaining({ supportsReasoningEffort: true, reasoningEffort: 'default' }),
        }),
        expect.objectContaining({
          modelId: 'custom:deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          _meta: expect.objectContaining({ supportsReasoningEffort: true, reasoningEffort: 'default' }),
        }),
        expect.objectContaining({
          modelId: 'custom:deepseek-v4-pro-mirror',
          name: 'DeepSeek V4 Pro',
          _meta: expect.objectContaining({ supportsReasoningEffort: true, reasoningEffort: 'default' }),
        }),
        expect.objectContaining({
          modelId: 'custom:plain-b',
          name: 'Plain B',
          _meta: { supportsReasoningEffort: false },
        }),
      ]))

      // Switch to official reasoning model -> thought_level appears, still zero agents.
      const toOfficial = await harness.client.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: 'model',
        value: 'official:deepseek-v4-pro',
      })
      expect(toOfficial.configOptions).toContainEqual(expect.objectContaining({
        id: 'model',
        currentValue: 'official:deepseek-v4-pro',
      }))
      expect(toOfficial.configOptions).toContainEqual(expect.objectContaining({
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'default',
      }))
      expect(harness.ctx.agents.list()).toEqual([])
      expect(harness.persisted.size).toBe(0)

      // Set reasoning effort -> effort:high, then back to default -> still zero agents.
      const toHigh = await harness.client.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: 'reasoning_effort',
        value: 'effort:high',
      })
      expect(toHigh.configOptions).toContainEqual(expect.objectContaining({
        id: 'reasoning_effort',
        currentValue: 'effort:high',
      }))
      const toDefaultEffort = await harness.client.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: 'reasoning_effort',
        value: 'default',
      })
      expect(toDefaultEffort.configOptions).toContainEqual(expect.objectContaining({
        id: 'reasoning_effort',
        currentValue: 'default',
      }))
      expect(harness.ctx.agents.list()).toEqual([])

      // Switch to custom reasoning model, set effort:low, then switch back to plain-b -> thought_level disappears.
      await harness.client.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: 'model',
        value: 'custom:deepseek-v4-pro',
      })
      await harness.client.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: 'reasoning_effort',
        value: 'effort:low',
      })
      // Switch to same-provider duplicate route -> distinct route ID stays switchable with raw name preserved.
      const toCustomMirror = await harness.client.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: 'model',
        value: 'custom:deepseek-v4-pro-mirror',
      })
      expect(toCustomMirror.configOptions).toContainEqual(expect.objectContaining({
        id: 'model',
        currentValue: 'custom:deepseek-v4-pro-mirror',
      }))
      const backToPlain = await harness.client.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: 'model',
        value: 'custom:plain-b',
      })
      expect(backToPlain.configOptions).toContainEqual(expect.objectContaining({
        id: 'model',
        currentValue: 'custom:plain-b',
      }))
      expect(backToPlain.configOptions.find(option => option.id === 'reasoning_effort')).toBeUndefined()
      expect(harness.ctx.agents.list()).toEqual([])
      expect(harness.persisted.size).toBe(0)

      // Negative path: setting reasoning_effort on non-reasoning route fails without creating an agent.
      await expect(harness.client.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: 'reasoning_effort',
        value: 'effort:high',
      })).rejects.toMatchObject({ code: -32602 })
      expect(harness.ctx.agents.list()).toEqual([])

      // Cancel + close leaves zero agents and zero persisted sessions.
      await harness.client.cancel({ sessionId: created.sessionId })
      await harness.client.closeSession({ sessionId: created.sessionId })
      expect(harness.ctx.agents.list()).toEqual([])
      expect(harness.persisted.size).toBe(0)

      // A second probe closed only by abrupt transport EOF also leaves zero residue.
      const eofProbe = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
      await harness.client.setSessionConfigOption({
        sessionId: eofProbe.sessionId,
        configId: 'model',
        value: 'official:deepseek-v4-pro',
      })
      await harness.client.setSessionConfigOption({
        sessionId: eofProbe.sessionId,
        configId: 'reasoning_effort',
        value: 'effort:max',
      })
      await harness.closeClientTransport()
      await harness.acpFiber.dispose()
      expect(harness.ctx.agents.list()).toEqual([])
      expect(harness.persisted.size).toBe(0)

      await harness.dispose()
      harness = undefined
    }
  })

  it('reuses Harness resolveCallConfig validation, rejects invalid or aborted switches, and preserves staged state', async () => {
    const high = ReasoningEffortId('high')
    harness = await makeHarness([], { provider: 'custom', model: 'reasoning-a' })
    const adapter = new MultiModelProbeAdapter(
      { custom: 'Custom' },
      {
        custom: [
          {
            provider: 'custom',
            id: 'reasoning-a',
            name: 'Reasoning A',
            context: { contextWindow: 64_000 },
            reasoning: { efforts: [{ id: high, name: 'High' }] },
          },
          {
            provider: 'custom',
            id: 'offline-b',
            name: 'Offline B',
            context: { contextWindow: 64_000 },
          },
        ],
      },
    )
    harness.ctx.llm.registerAdapter(['custom'], adapter)

    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 't3-code-provider-test', version: '0.1.15' },
      clientCapabilities: {},
    })
    const probe = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })

    // Non-string values and unknown route values reject without creating an agent.
    await expect(harness.client.setSessionConfigOption({
      sessionId: probe.sessionId,
      configId: 'model',
      value: true as never,
    })).rejects.toMatchObject({ code: -32602 })
    await expect(harness.client.setSessionConfigOption({
      sessionId: probe.sessionId,
      configId: 'model',
      value: 'custom:unlisted',
    })).rejects.toMatchObject({ code: -32602 })
    await expect(harness.client.setSessionConfigOption({
      sessionId: probe.sessionId,
      configId: 'reasoning_effort',
      value: true as never,
    })).rejects.toMatchObject({ code: -32602 })

    // Harness resolveCallConfig rejection blocks model & reasoning switches without mutating state.
    const baseResolve = harness.ctx.llm.resolveCallConfig.bind(harness.ctx.llm)
    const resolveSpy = vi.spyOn(harness.ctx.llm, 'resolveCallConfig').mockImplementation((callConfig, signal) => {
      if (callConfig.model === 'offline-b') return Promise.reject(new Error('route offline'))
      if (callConfig.reasoningEffort === high) return Promise.reject(new Error('effort rejected by harness'))
      return baseResolve(callConfig, signal)
    })
    await expect(harness.client.setSessionConfigOption({
      sessionId: probe.sessionId,
      configId: 'model',
      value: 'custom:offline-b',
    })).rejects.toThrow(/model is unavailable.*route offline/)
    await expect(harness.client.setSessionConfigOption({
      sessionId: probe.sessionId,
      configId: 'reasoning_effort',
      value: 'effort:high',
    })).rejects.toThrow(/reasoning effort is unavailable.*effort rejected by harness/)
    expect(harness.ctx.agents.list()).toEqual([])
    expect(harness.persisted.size).toBe(0)

    // Cancelling an in-flight set_config_option(model) via request cancellation leaves state unchanged and creates no agent.
    const modelGate = Promise.withResolvers<void>()
    const modelStarted = Promise.withResolvers<void>()
    resolveSpy.mockImplementationOnce(async (callConfig, signal) => {
      modelStarted.resolve()
      await new Promise<void>((resolveWait, rejectWait) => {
        const abort = (): void => { rejectWait(signal?.reason ?? new Error('aborted')) }
        signal?.addEventListener('abort', abort, { once: true })
        void modelGate.promise.then(resolveWait)
      })
      return baseResolve(callConfig, signal)
    })
    const modelAbort = new AbortController()
    const cancelledModel = harness.client.request(
      methods.agent.session.setConfigOption,
      { sessionId: probe.sessionId, configId: 'model', value: 'custom:offline-b' },
      { cancellationSignal: modelAbort.signal },
    )
    await modelStarted.promise
    // A prompt racing an in-flight config switch must still be rejected cleanly.
    await expect(harness.client.prompt({
      sessionId: probe.sessionId,
      prompt: [{ type: 'text', text: 'too early' }],
    })).rejects.toThrow(/configuration change is in flight/)
    modelAbort.abort(new Error('client cancelled model switch'))
    await expect(cancelledModel).rejects.toThrow()
    expect(harness.ctx.agents.list()).toEqual([])

    // Cancelling an in-flight set_config_option(reasoning_effort) via request cancellation leaves state unchanged.
    const effortGate = Promise.withResolvers<void>()
    const effortStarted = Promise.withResolvers<void>()
    resolveSpy.mockImplementationOnce(async (callConfig, signal) => {
      effortStarted.resolve()
      await new Promise<void>((resolveWait, rejectWait) => {
        const abort = (): void => { rejectWait(signal?.reason ?? new Error('aborted')) }
        signal?.addEventListener('abort', abort, { once: true })
        void effortGate.promise.then(resolveWait)
      })
      return baseResolve(callConfig, signal)
    })
    const effortAbort = new AbortController()
    const cancelledEffort = harness.client.request(
      methods.agent.session.setConfigOption,
      { sessionId: probe.sessionId, configId: 'reasoning_effort', value: 'effort:high' },
      { cancellationSignal: effortAbort.signal },
    )
    await effortStarted.promise
    effortAbort.abort(new Error('client cancelled reasoning switch'))
    await expect(cancelledEffort).rejects.toThrow()
    resolveSpy.mockRestore()

    expect(harness.ctx.agents.list()).toEqual([])
    expect(harness.persisted.size).toBe(0)
    await harness.client.closeSession({ sessionId: probe.sessionId })
  })

  it('applies staged probe selection on first real prompt, mode switch, and permission switch, and isolates concurrent sessions', async () => {
    const low = ReasoningEffortId('low')
    const high = ReasoningEffortId('high')
    harness = await makeHarness([], { provider: 'custom', model: 'plain-text' })
    const adapter = new MultiModelProbeAdapter(
      { custom: 'Custom' },
      {
        custom: [
          {
            provider: 'custom',
            id: 'plain-text',
            name: 'Plain Text',
            context: { contextWindow: 64_000 },
            inputModalities: ['text'],
          },
          {
            provider: 'custom',
            id: 'vision-thinker',
            name: 'Vision Thinker',
            context: { contextWindow: 128_000 },
            inputModalities: ['text', 'image'],
            reasoning: { efforts: [{ id: low, name: 'Low' }, { id: high, name: 'High' }] },
          },
        ],
      },
    )
    harness.ctx.llm.registerAdapter(['custom'], adapter)
    await harness.ctx.plugin(ProbeTestAttachments)
    await harness.ctx.plugin(PlanModeController, { section: 'Plan.' })
    harness.ctx.provide('permissionPresets', {
      names: ['read-only', 'auto'],
      current: () => 'read-only',
      optionOf: (name: string) => ({ value: name, name }),
    } as never)
    harness.ctx.commands.register({
      name: 'permission',
      description: 'Switch permission preset',
      handler: () => ({ kind: 'success', text: 'switched' }),
    })

    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 't3-code-provider-test', version: '0.1.15' },
      clientCapabilities: {},
    })

    // Two concurrent probes stay completely isolated.
    const probeA = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const probeB = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })

    await harness.client.setSessionConfigOption({
      sessionId: probeA.sessionId,
      configId: 'model',
      value: 'custom:vision-thinker',
    })
    await harness.client.setSessionConfigOption({
      sessionId: probeA.sessionId,
      configId: 'reasoning_effort',
      value: 'effort:high',
    })
    // probeB remains on plain-text with no reasoning option.
    await expect(harness.client.setSessionConfigOption({
      sessionId: probeB.sessionId,
      configId: 'reasoning_effort',
      value: 'effort:high',
    })).rejects.toMatchObject({ code: -32602 })
    expect(harness.ctx.agents.list()).toEqual([])

    // Closing probeB must not affect probeA or persist probeB.
    await harness.client.closeSession({ sessionId: probeB.sessionId })
    expect(harness.persisted.has(SessionId(probeB.sessionId))).toBe(false)

    // First real prompt (with image!) on probeA materializes ONLY probeA and applies vision-thinker + effort:high.
    await expect(harness.client.prompt({
      sessionId: probeA.sessionId,
      prompt: [
        { type: 'image', data: 'AQ==', mimeType: 'image/png' },
        { type: 'text', text: 'describe' },
      ],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]).toMatchObject({
      provider: 'custom',
      model: 'vision-thinker',
      reasoningEffort: 'high',
    })
    expect(harness.persisted.has(SessionId(probeA.sessionId))).toBe(true)
    expect(harness.persisted.has(SessionId(probeB.sessionId))).toBe(false)

    // Concurrent race: setSessionConfigOption(model) completes while setSessionMode is awaiting agents.create.
    const probeC = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const createOrig = harness.ctx.agents.create.bind(harness.ctx.agents)
    const createStarted = Promise.withResolvers<void>()
    const createGate = Promise.withResolvers<void>()
    const createSpy = vi.spyOn(harness.ctx.agents, 'create').mockImplementationOnce(async (opts) => {
      createStarted.resolve()
      await createGate.promise
      return createOrig(opts)
    })
    const modePromise = harness.client.setSessionMode({ sessionId: probeC.sessionId, modeId: 'plan' })
    await createStarted.promise
    await harness.client.setSessionConfigOption({
      sessionId: probeC.sessionId,
      configId: 'model',
      value: 'custom:vision-thinker',
    })
    await harness.client.setSessionConfigOption({
      sessionId: probeC.sessionId,
      configId: 'reasoning_effort',
      value: 'effort:low',
    })
    createGate.resolve()
    await expect(modePromise).resolves.toEqual({})
    createSpy.mockRestore()

    await expect(harness.client.prompt({
      sessionId: probeC.sessionId,
      prompt: [{ type: 'text', text: 'after race' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(adapter.requests[1]).toMatchObject({
      provider: 'custom',
      model: 'vision-thinker',
      reasoningEffort: 'low',
    })

    // A third unmaterialized probe still untouched has zero agent and zero persistence.
    const probeD = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    expect(harness.ctx.agents.get(SessionId(probeD.sessionId))).toBeUndefined()
    await harness.client.closeSession({ sessionId: probeD.sessionId })
    expect(harness.persisted.has(SessionId(probeD.sessionId))).toBe(false)
  })

  it('keeps normal non-probe sessions and mode/permission write paths unchanged', async () => {
    const high = ReasoningEffortId('high')
    harness = await makeHarness([textResponse('normal-ok')])
    await harness.ctx.plugin(PlanModeController, { section: 'Plan.' })
    harness.ctx.provide('permissionPresets', {
      names: ['read-only', 'auto'],
      current: () => 'read-only',
      optionOf: (name: string) => ({ value: name, name }),
    } as never)
    harness.ctx.commands.register({
      name: 'permission',
      description: 'Switch permission preset',
      handler: () => ({ kind: 'success', text: 'switched' }),
    })

    await harness.client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 't3-code', version: '0.1.15' },
      clientCapabilities: {},
    })
    const normal = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    // Normal sessions materialize immediately on newSession.
    const agent = harness.ctx.agents.get(SessionId(normal.sessionId))
    expect(agent).toBeDefined()
    expect(harness.persisted.has(SessionId(normal.sessionId))).toBe(true)

    await harness.client.setSessionConfigOption({
      sessionId: normal.sessionId,
      configId: 'model',
      value: 'mock:alternate',
    })
    await harness.client.setSessionConfigOption({
      sessionId: normal.sessionId,
      configId: 'reasoning_effort',
      value: 'effort:high',
    })
    expect(agent?.model.current()).toEqual({
      provider: 'mock',
      model: 'alternate',
      reasoningEffort: high,
    })

    await harness.client.setSessionMode({ sessionId: normal.sessionId, modeId: 'plan' })
    await harness.client.setSessionConfigOption({
      sessionId: normal.sessionId,
      configId: 'permission',
      value: 'auto',
    })
    await expect(harness.client.prompt({
      sessionId: normal.sessionId,
      prompt: [{ type: 'text', text: 'hello normal' }],
    })).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.adapter.requests[0]).toMatchObject({
      provider: 'mock',
      model: 'alternate',
      reasoningEffort: 'high',
    })
    await harness.client.closeSession({ sessionId: normal.sessionId })
  })

  it('built launcher: runs T3 discovery on a non-reasoning default route, preserves raw duplicate model names, leaves zero files on close/cancel/EOF, and applies staged selection on first real prompt', { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-p0-launcher-'))
    roots.push(root)
    const home = join(root, '.dsh')
    const agentsHome = join(root, 'agents')
    const sessionsRoot = join(root, 'acp-sessions')
    const workspace = join(root, 'workspace')
    await Promise.all([mkdir(home), mkdir(agentsHome), mkdir(sessionsRoot), mkdir(workspace)])

    const officialRequests: Array<{ url: string; body?: Record<string, unknown> }> = []
    const officialServer = createServer(async (req, res) => {
      if (req.url?.includes('/models')) {
        officialRequests.push({ url: req.url })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }] }))
        return
      }
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>
      officialRequests.push({ url: req.url ?? '', body })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end([
        'data: {"id":"off-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"official ok"},"finish_reason":null}]}',
        '',
        'data: {"id":"off-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n'))
    })

    const customRequests: Array<Record<string, unknown>> = []
    const customServer = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>
      customRequests.push(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end([
        'data: {"id":"cust-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"custom staged reply"},"finish_reason":null}]}',
        '',
        'data: {"id":"cust-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n'))
    })

    await Promise.all([
      new Promise<void>(r => officialServer.listen(0, '127.0.0.1', r)),
      new Promise<void>(r => customServer.listen(0, '127.0.0.1', r)),
    ])
    const officialAddr = officialServer.address() as { port: number }
    const customAddr = customServer.address() as { port: number }

    const longModelId = 'org/department/long-model-id-segment-one/long-model-id-segment-two/long-model-id-segment-three/final-route'
    const encodedLongId = encodeModelValue('custom-gateway', longModelId)
    expect(encodedLongId.length).toBeGreaterThan(128)

    await writeFile(
      join(home, '.credentials.yaml'),
      [
        'version: 1',
        'refs:',
        '  DEEPSEEK_API_KEY: sk-p0-official',
        '  CUSTOM_GW_KEY: sk-p0-custom',
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    await chmod(join(home, '.credentials.yaml'), 0o600)

    // Configure default route to plain-b (no reasoning efforts) and a duplicate display name
    // "DeepSeek-V4-Pro" on custom-gateway to exercise full P0 semantics on the real launcher.
    await writeFile(
      join(home, 'cordis.patch.yml'),
      [
        '- id: acp-interactive',
        '  config:',
        '    provider: custom-gateway',
        '    model: plain-b',
        '- id: llm-pi-ai',
        '  name: "@deepseek-ai/dsh-llm-pi-ai"',
        '  config:',
        '    providers:',
        '      custom-gateway:',
        '        displayName: Custom Gateway',
        '        api: openai-completions',
        `        baseURL: http://127.0.0.1:${customAddr.port}/v1`,
        '        apiKeyEnv: CUSTOM_GW_KEY',
        '        models:',
        '          - id: deepseek-v4-pro',
        '            name: DeepSeek-V4-Pro',
        '            contextWindow: 128000',
        '            maxTokens: 16384',
        '            input: [text]',
        '            reasoningEfforts:',
        '              low: low',
        '              high: high',
        '          - id: deepseek-v4-pro-mirror',
        '            name: DeepSeek-V4-Pro',
        '            contextWindow: 128000',
        '            maxTokens: 16384',
        '            input: [text]',
        '            reasoningEfforts:',
        '              low: low',
        '          - id: plain-b',
        '            name: Plain B',
        '            contextWindow: 64000',
        '            maxTokens: 8192',
        '            input: [text]',
        `          - id: "${longModelId}"`,
        '            name: Long Route Model',
        '            contextWindow: 64000',
        '            maxTokens: 8192',
        '            input: [text]',
        '',
      ].join('\n'),
    )

    const spawnLauncher = () => {
      const stderrLines: string[] = []
      const child = spawn(process.execPath, [BIN_PATH], {
        cwd: workspace,
        env: {
          ...process.env,
          DSH_HOME: home,
          DSH_AGENTS_HOME: agentsHome,
          DSH_ACP_SESSIONS_ROOT: sessionsRoot,
          DEEPSEEK_BASE_URL: `http://127.0.0.1:${officialAddr.port}`,
          DEEPSEEK_API_KEY: undefined,
          CUSTOM_GW_KEY: undefined,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      createInterface({ input: child.stderr }).on('line', line => stderrLines.push(line))
      const updates: SessionNotification['update'][] = []
      const client = new ClientSideConnection((_agent: Agent): Client => ({
        sessionUpdate: async update => { updates.push(update.update) },
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      }), ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ))
      return { child, client, updates, stderrLines }
    }

    try {
      // 1. T3 discovery probe: switch through models + reasoning efforts + switch back + cancel + close -> 0 files.
      {
        const { child, client, stderrLines } = spawnLauncher()
        try {
          await client.initialize({
            protocolVersion: 2 as never,
            clientInfo: { name: 't3-code-provider-test', version: '0.1.15' },
            clientCapabilities: {},
          })
          const created = await client.newSession({ cwd: workspace, mcpServers: [] }) as {
            sessionId: string
            configOptions?: Array<{ id: string; currentValue?: string; options?: Array<{ group?: string; options?: Array<{ value: string; name: string }> }> }>
            models?: {
              currentModelId: string
              availableModels: Array<{ modelId: string; name: string; _meta?: { supportsReasoningEffort: boolean; reasoningEfforts?: Array<{ value: string }> } }>
            }
          }
          // Default route plain-b has no reasoning efforts: thought_level must be omitted, never fabricated.
          expect(created.configOptions?.find(option => option.id === 'reasoning_effort')).toBeUndefined()
          expect(created.models?.currentModelId).toBe('custom-gateway:plain-b')
          // Duplicate display names preserve raw model.name verbatim in both configOptions and models.availableModels.
          const modelOpt = created.configOptions?.find(option => option.id === 'model')
          const flatModelNames = new Map(
            (modelOpt?.options ?? []).flatMap(group => (group.options ?? []).map(opt => [opt.value, opt.name] as const)),
          )
          expect(flatModelNames.get('deepseek-official:deepseek-v4-pro')).toBe('DeepSeek-V4-Pro')
          expect(flatModelNames.get('custom-gateway:deepseek-v4-pro')).toBe('DeepSeek-V4-Pro')
          expect(flatModelNames.get('custom-gateway:deepseek-v4-pro-mirror')).toBe('DeepSeek-V4-Pro')
          expect(flatModelNames.get('custom-gateway:plain-b')).toBe('Plain B')
          expect(flatModelNames.get(encodedLongId)).toBe('Long Route Model')
          expect(decodeModelValue(encodedLongId)).toEqual({ provider: 'custom-gateway', model: longModelId })

          const availById = new Map((created.models?.availableModels ?? []).map(model => [model.modelId, model] as const))
          expect(availById.get('deepseek-official:deepseek-v4-pro')?.name).toBe('DeepSeek-V4-Pro')
          expect(availById.get('deepseek-official:deepseek-v4-pro')?._meta?.supportsReasoningEffort).toBe(true)
          expect(availById.get('custom-gateway:deepseek-v4-pro')?.name).toBe('DeepSeek-V4-Pro')
          expect(availById.get('custom-gateway:deepseek-v4-pro')?._meta?.supportsReasoningEffort).toBe(true)
          expect(availById.get('custom-gateway:deepseek-v4-pro-mirror')?.name).toBe('DeepSeek-V4-Pro')
          expect(availById.get('custom-gateway:deepseek-v4-pro-mirror')?._meta?.supportsReasoningEffort).toBe(true)
          expect(availById.get('custom-gateway:plain-b')?._meta).toEqual({ supportsReasoningEffort: false })
          expect(availById.get(encodedLongId)?.modelId).toBe(encodedLongId)
          expect(stderrLines.every(line => !line.includes('sk-p0-'))).toBe(true)

          // T3 discovery switches through each reasoning route, exercises effort selection, and restores plain-b.
          const officialSwitch = await client.setSessionConfigOption({
            sessionId: created.sessionId,
            configId: 'model',
            value: 'deepseek-official:deepseek-v4-pro',
          })
          expect(officialSwitch.configOptions).toContainEqual(expect.objectContaining({
            id: 'reasoning_effort',
            category: 'thought_level',
            currentValue: 'default',
          }))
          const officialSwitchModelOpt = officialSwitch.configOptions.find(option => option.id === 'model')
          if (officialSwitchModelOpt?.type !== 'select') throw new Error('missing model option after switch')
          const switchedModelNames = new Map(
            officialSwitchModelOpt.options.flatMap(entry => 'group' in entry
              ? entry.options.map(opt => [opt.value, opt.name] as const)
              : [[entry.value, entry.name] as const]),
          )
          expect(switchedModelNames.get('deepseek-official:deepseek-v4-pro')).toBe('DeepSeek-V4-Pro')
          expect(switchedModelNames.get('custom-gateway:deepseek-v4-pro')).toBe('DeepSeek-V4-Pro')
          expect(switchedModelNames.get('custom-gateway:deepseek-v4-pro-mirror')).toBe('DeepSeek-V4-Pro')
          const longSwitch = await client.setSessionConfigOption({
            sessionId: created.sessionId,
            configId: 'model',
            value: encodedLongId,
          })
          expect(longSwitch.configOptions).toContainEqual(expect.objectContaining({
            id: 'model',
            currentValue: encodedLongId,
          }))
          expect(longSwitch.configOptions.find(option => option.id === 'reasoning_effort')).toBeUndefined()
          const mirrorSwitch = await client.setSessionConfigOption({
            sessionId: created.sessionId,
            configId: 'model',
            value: 'custom-gateway:deepseek-v4-pro-mirror',
          })
          expect(mirrorSwitch.configOptions).toContainEqual(expect.objectContaining({
            id: 'model',
            currentValue: 'custom-gateway:deepseek-v4-pro-mirror',
          }))
          expect(mirrorSwitch.configOptions).toContainEqual(expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'default',
          }))
          const customSwitch = await client.setSessionConfigOption({
            sessionId: created.sessionId,
            configId: 'model',
            value: 'custom-gateway:deepseek-v4-pro',
          })
          expect(customSwitch.configOptions).toContainEqual(expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'default',
          }))
          const effortSwitch = await client.setSessionConfigOption({
            sessionId: created.sessionId,
            configId: 'reasoning_effort',
            value: 'effort:high',
          })
          expect(effortSwitch.configOptions).toContainEqual(expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'effort:high',
          }))
          const restored = await client.setSessionConfigOption({
            sessionId: created.sessionId,
            configId: 'model',
            value: 'custom-gateway:plain-b',
          })
          expect(restored.configOptions.find(option => option.id === 'reasoning_effort')).toBeUndefined()

          await client.cancel({ sessionId: created.sessionId })
          await client.closeSession({ sessionId: created.sessionId })
        } finally {
          child.stdin.end()
          await new Promise<void>(r => child.once('close', () => r()))
        }
        expect(await listFilesRecursive(sessionsRoot)).toEqual([])
        expect(await listFilesRecursive(join(home, 'acp-sessions'))).toEqual([])
        expect(await listFilesRecursive(agentsHome)).toEqual([])
      }

      // 2. T3 discovery probe ending with immediate stdin EOF (no session/close) -> 0 files.
      {
        const { child, client } = spawnLauncher()
        await client.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: 't3-code-provider-probe', version: '0.1.15' },
          clientCapabilities: {},
        })
        const created = await client.newSession({ cwd: workspace, mcpServers: [] })
        await client.setSessionConfigOption({
          sessionId: created.sessionId,
          configId: 'model',
          value: 'custom-gateway:deepseek-v4-pro',
        })
        await client.setSessionConfigOption({
          sessionId: created.sessionId,
          configId: 'reasoning_effort',
          value: 'effort:low',
        })
        child.stdin.end()
        const exitCode = await new Promise<number | null>(r => child.once('close', code => r(code)))
        expect(exitCode).toBe(0)
        expect(await listFilesRecursive(sessionsRoot)).toEqual([])
        expect(await listFilesRecursive(join(home, 'acp-sessions'))).toEqual([])
        expect(await listFilesRecursive(agentsHome)).toEqual([])
      }

      // 3. Probe stages custom-gateway:deepseek-v4-pro + effort:high, then sends first real prompt ->
      //    real launcher materializes and sends exact model + reasoning_effort to custom HTTP stub.
      {
        const { child, client, updates } = spawnLauncher()
        try {
          await client.initialize({
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: 't3-code-provider-test', version: '0.1.15' },
            clientCapabilities: {},
          })
          const created = await client.newSession({ cwd: workspace, mcpServers: [] })
          await client.setSessionConfigOption({
            sessionId: created.sessionId,
            configId: 'model',
            value: 'custom-gateway:deepseek-v4-pro',
          })
          await client.setSessionConfigOption({
            sessionId: created.sessionId,
            configId: 'reasoning_effort',
            value: 'effort:high',
          })
          expect(await listFilesRecursive(sessionsRoot)).toEqual([])

          const response = await client.prompt({
            sessionId: created.sessionId,
            prompt: [{ type: 'text', text: 'verify staged route' }],
          })
          expect(response).toMatchObject({ stopReason: 'end_turn' })
          expect(customRequests.length).toBeGreaterThanOrEqual(1)
          expect(customRequests[0]).toMatchObject({
            model: 'deepseek-v4-pro',
            reasoning_effort: 'high',
          })
          expect(updates.some(
            update => update.sessionUpdate === 'agent_message_chunk'
              && update.content.type === 'text'
              && update.content.text.includes('custom staged reply'),
          )).toBe(true)
          await client.closeSession({ sessionId: created.sessionId })
        } finally {
          child.stdin.end()
          await new Promise<void>(r => child.once('close', () => r()))
        }
        // After a real prompt + close, the materialized session IS durably persisted.
        expect((await listFilesRecursive(sessionsRoot)).length).toBeGreaterThan(0)
      }
    } finally {
      await Promise.all([
        new Promise<void>(r => officialServer.close(() => r())),
        new Promise<void>(r => customServer.close(() => r())),
      ])
    }
  })
})
