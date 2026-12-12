import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId, type LlmProviderInfo, type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import {
  decodeModelValue,
  decodeReasoningValue,
  encodeModelValue,
  encodeReasoningValue,
  hasModelValue,
  hasReasoningValue,
  MODEL_CONFIG_ID,
  permissionDirectory,
  PERMISSION_CONFIG_ID,
  REASONING_CONFIG_ID,
  sessionConfigOptions,
  sessionConfiguration,
} from '../src/config-options.js'

function fixture(options: {
  providers?: LlmProviderInfo[]
  models?: Record<string, LlmResolvedModelInfo[] | Error>
  permission?: {
    names: readonly string[]
    current: string
    description?: string
  }
} = {}): { ctx: Context; agent: Agent; warnings: string[] } {
  const warnings: string[] = []
  const permission = options.permission === undefined ? undefined : {
    names: options.permission.names,
    current: () => options.permission!.current,
    optionOf: (value: string) => ({
      value,
      name: value.toUpperCase(),
      ...options.permission!.description === undefined ? {} : { description: options.permission!.description },
    }),
  }
  const ctx = {
    llm: {
      listProviders: () => options.providers ?? [],
      listModels: (provider: string) => {
        const value = options.models?.[provider] ?? []
        return value instanceof Error ? Promise.reject(value) : Promise.resolve(value)
      },
      resolveModelInfo: (provider: string, model: string) => {
        const value = options.models?.[provider] ?? []
        if (value instanceof Error) return Promise.reject(value)
        const info = value.find(candidate => candidate.id === model)
        return info === undefined
          ? Promise.reject(new Error('model absent'))
          : Promise.resolve(info)
      },
    },
    logger: { warn: (message: string) => { warnings.push(message) } },
    get: (name: string) => name === 'permissionPresets' ? permission : undefined,
  } as unknown as Context
  const session = { id: SessionId('config-options') } as Session
  return { ctx, agent: { session } as Agent, warnings }
}

describe('interactive ACP configuration projection', () => {
  it('round-trips encoded routes and rejects malformed encodings', () => {
    const encoded = encodeModelValue('provider:one', 'model/two')
    expect(decodeModelValue(encoded)).toEqual({ provider: 'provider:one', model: 'model/two' })
    expect(() => decodeModelValue('missing-separator')).toThrow(/provider and model/)
    expect(() => decodeModelValue('%:model')).toThrow(/invalid encoding/)
  })

  it('groups advertised models, descriptions, and permission presets', async () => {
    const { ctx, agent } = fixture({
      providers: [{ id: 'p', name: 'Provider' }],
      models: { p: [{ provider: 'p', id: 'm', name: 'Model', description: 'Fast' }] },
      permission: { names: ['safe'], current: 'safe', description: 'Confined' },
    })
    const options = await sessionConfigOptions(ctx, agent, { provider: 'p', model: 'm' })
    expect(options).toEqual([
      expect.objectContaining({ id: MODEL_CONFIG_ID, currentValue: 'p:m' }),
      expect.objectContaining({ id: PERMISSION_CONFIG_ID, currentValue: 'safe' }),
    ])
    expect(options[0]).toMatchObject({
      options: [{ options: [{ value: 'p:m', name: 'Model', description: 'Fast' }] }],
    })
    expect(options[1]).toMatchObject({
      options: [{ value: 'safe', name: 'SAFE', description: 'Confined' }],
    })
    expect(hasModelValue(options, 'p:m')).toBe(true)
    expect(hasModelValue([{
      type: 'select', id: MODEL_CONFIG_ID, name: 'Model', currentValue: 'p:m',
      options: [{ value: 'p:m', name: 'Model' }],
    }], 'p:m')).toBe(true)
  })

  it('projects and round-trips reasoning efforts for the selected exact route', async () => {
    const high = ReasoningEffortId('high')
    const low = ReasoningEffortId('low')
    const { ctx, agent } = fixture({
      providers: [{ id: 'p', name: 'Provider' }],
      models: { p: [{
        provider: 'p', id: 'm', name: 'Model',
        reasoning: {
          efforts: [
            { id: high, name: 'High', description: 'Think longer' },
            { id: low, name: 'Low' },
          ],
        },
      }] },
    })
    const options = await sessionConfigOptions(ctx, agent, { provider: 'p', model: 'm', reasoningEffort: high })
    expect(options).toContainEqual(expect.objectContaining({
      id: REASONING_CONFIG_ID,
      category: 'thought_level',
      currentValue: 'effort:high',
    }))
    expect(hasReasoningValue(options, encodeReasoningValue(high))).toBe(true)
    const defaults = await sessionConfigOptions(ctx, agent, { provider: 'p', model: 'm' })
    expect(defaults).toContainEqual(expect.objectContaining({
      id: REASONING_CONFIG_ID,
      currentValue: 'default',
    }))
    expect(decodeReasoningValue('default')).toBeUndefined()
    expect(decodeReasoningValue(encodeReasoningValue(high))).toBe(high)
    expect(() => decodeReasoningValue('high')).toThrow(/advertised effort/)
    expect(() => decodeReasoningValue('effort:%')).toThrow(/invalid encoding/)
  })

  it('keeps a restored effort current when reasoning metadata is absent or unavailable', async () => {
    const remembered = ReasoningEffortId('remembered')
    const absent = fixture({
      providers: [{ id: 'p', name: 'Provider' }],
      models: { p: [{ provider: 'p', id: 'm', name: 'Model' }] },
    })
    const absentOptions = await sessionConfigOptions(
      absent.ctx,
      absent.agent,
      { provider: 'p', model: 'm', reasoningEffort: remembered },
    )
    expect(absentOptions).toContainEqual(expect.objectContaining({
      id: REASONING_CONFIG_ID,
      currentValue: 'effort:remembered',
      options: [
        expect.objectContaining({ value: 'default' }),
        expect.objectContaining({ value: 'effort:remembered' }),
      ],
    }))
    const absentReasoning = absentOptions.find(option => option.id === REASONING_CONFIG_ID)
    if (absentReasoning?.type !== 'select') throw new Error('missing reasoning selector')
    const rememberedOption = absentReasoning.options.find(option => 'value' in option && option.value === 'effort:remembered')
    if (rememberedOption === undefined || !('value' in rememberedOption)) throw new Error('missing remembered effort')
    expect(rememberedOption.description).toContain('Current effort')

    const unavailable = fixture({
      providers: [{ id: 'p', name: 'Provider' }],
      models: { p: new Error('catalog failed') },
    })
    const unavailableOptions = await sessionConfigOptions(
      unavailable.ctx,
      unavailable.agent,
      { provider: 'p', model: 'm', reasoningEffort: remembered },
    )
    expect(unavailableOptions).toContainEqual(expect.objectContaining({
      id: REASONING_CONFIG_ID,
      currentValue: 'effort:remembered',
    }))
  })

  it('keeps unadvertised selections current in an existing or synthetic provider group', async () => {
    const models = { p: [{ provider: 'p', id: 'listed', name: 'Listed' }] }
    const existing = fixture({ providers: [{ id: 'p', name: 'Provider' }], models })
    const existingOptions = await sessionConfigOptions(
      existing.ctx,
      existing.agent,
      { provider: 'p', model: 'unlisted' },
    )
    expect(existingOptions[0]).toMatchObject({
      currentValue: 'p:unlisted',
      options: [{ options: [{ value: 'p:listed' }, { value: 'p:unlisted' }] }],
    })

    const missing = fixture({ providers: [{ id: 'p', name: 'Provider' }], models })
    const missingOptions = await sessionConfigOptions(
      missing.ctx,
      missing.agent,
      { provider: 'gone', model: 'remembered' },
    )
    expect(missingOptions[0]).toMatchObject({
      currentValue: 'gone:remembered',
      options: [{ group: 'p' }, { group: 'gone', options: [{ value: 'gone:remembered' }] }],
    })
  })

  it('contains catalog failures and omits empty or unavailable selectors', async () => {
    const { ctx, agent, warnings } = fixture({
      providers: [{ id: 'empty', name: 'Empty' }, { id: 'bad', name: 'Bad' }],
      models: { bad: new Error('catalog failed') },
      permission: { names: [], current: 'none' },
    })
    await expect(sessionConfigOptions(ctx, agent, undefined)).resolves.toEqual([])
    expect(warnings).toEqual([expect.stringContaining('catalog failed')])
    expect(permissionDirectory(ctx)).toBeDefined()
    expect(hasModelValue([{ type: 'boolean', id: 'flag', name: 'Flag', currentValue: false }], 'x')).toBe(false)

    const absent = fixture()
    expect(permissionDirectory(absent.ctx)).toBeUndefined()
  })

  it('keeps a derived custom permission value as the current-only option', async () => {
    const { ctx, agent } = fixture({
      permission: { names: ['safe'], current: 'custom' },
    })
    const options = await sessionConfigOptions(ctx, agent, undefined)
    expect(options).toEqual([expect.objectContaining({
      id: PERMISSION_CONFIG_ID,
      currentValue: 'custom',
      options: [expect.objectContaining({ value: 'safe' }), expect.objectContaining({ value: 'custom' })],
    })])
  })

  it('projects per-model compat reasoning metadata for active, non-active, non-reasoning, and unresolvable models', async () => {
    const low = ReasoningEffortId('low')
    const high = ReasoningEffortId('high')
    const max = ReasoningEffortId('max')
    const { ctx, agent, warnings } = fixture({
      providers: [
        { id: 'p', name: 'Primary' },
        { id: 'q', name: 'Secondary' },
      ],
      models: {
        p: [
          {
            provider: 'p',
            id: 'active-reasoning',
            name: 'Active Reasoning',
            description: 'Default route',
            reasoning: {
              efforts: [
                { id: low, name: 'Low' },
                { id: high, name: 'High', description: 'Balanced reasoning' },
              ],
            },
          },
          {
            provider: 'p',
            id: 'no-reasoning',
            name: 'No Reasoning',
          },
        ],
        q: [
          {
            provider: 'q',
            id: 'other-reasoning',
            name: 'Other Reasoning',
            reasoning: { efforts: [{ id: max, name: 'Max' }] },
          },
          {
            provider: 'q',
            id: 'unresolvable',
            name: 'Unresolvable',
          },
        ],
      },
      permission: { names: ['safe'], current: 'safe' },
    })
    const baseResolve = ctx.llm.resolveModelInfo.bind(ctx.llm)
    ctx.llm.resolveModelInfo = (provider: string, model: string) => {
      if (provider === 'q' && model === 'unresolvable') {
        return Promise.reject(new Error('non-active route unavailable'))
      }
      return baseResolve(provider, model)
    }

    const setup = await sessionConfiguration(ctx, agent, {
      provider: 'p',
      model: 'active-reasoning',
      reasoningEffort: high,
    })
    expect(warnings).toEqual([])
    expect(setup.configOptions).toContainEqual(expect.objectContaining({
      id: REASONING_CONFIG_ID,
      category: 'thought_level',
      currentValue: 'effort:high',
    }))
    expect(setup.models).toEqual({
      currentModelId: 'p:active-reasoning',
      availableModels: [
        {
          modelId: 'p:active-reasoning',
          name: 'Active Reasoning',
          description: 'Default route',
          _meta: {
            supportsReasoningEffort: true,
            reasoningEffort: 'effort:high',
            reasoningEfforts: [
              {
                value: 'default',
                label: 'Default',
                description: 'Use the adapter or provider default for this model.',
              },
              { value: 'effort:low', label: 'Low' },
              { value: 'effort:high', label: 'High', description: 'Balanced reasoning' },
            ],
          },
        },
        {
          modelId: 'p:no-reasoning',
          name: 'No Reasoning',
          _meta: { supportsReasoningEffort: false },
        },
        {
          modelId: 'q:other-reasoning',
          name: 'Other Reasoning',
          _meta: {
            supportsReasoningEffort: true,
            reasoningEffort: 'default',
            reasoningEfforts: [
              {
                value: 'default',
                label: 'Default',
                description: 'Use the adapter or provider default for this model.',
              },
              { value: 'effort:max', label: 'Max' },
            ],
          },
        },
        {
          modelId: 'q:unresolvable',
          name: 'Unresolvable',
        },
      ],
    })
  })

  it('preserves a restored active effort in compat models metadata when active resolution lacks or fails reasoning metadata', async () => {
    const remembered = ReasoningEffortId('remembered')
    const plain = fixture({
      providers: [{ id: 'p', name: 'Provider' }],
      models: { p: [{ provider: 'p', id: 'plain', name: 'Plain Model' }] },
    })
    const plainSetup = await sessionConfiguration(plain.ctx, plain.agent, {
      provider: 'p',
      model: 'plain',
      reasoningEffort: remembered,
    })
    expect(plainSetup.models?.availableModels[0]?._meta).toEqual({
      supportsReasoningEffort: true,
      reasoningEffort: 'effort:remembered',
      reasoningEfforts: [
        {
          value: 'default',
          label: 'Default',
          description: 'Use the adapter or provider default for this model.',
        },
        {
          value: 'effort:remembered',
          label: 'remembered',
          description: 'Current effort; the model no longer advertises this value.',
        },
      ],
    })

    const failing = fixture({
      providers: [{ id: 'p', name: 'Provider' }],
      models: { p: new Error('catalog offline') },
    })
    const failingSetup = await sessionConfiguration(failing.ctx, failing.agent, {
      provider: 'p',
      model: 'offline',
      reasoningEffort: remembered,
    })
    expect(failing.warnings).toEqual([
      expect.stringContaining('catalog offline'),
      expect.stringContaining('reasoning catalog unavailable for p/offline'),
    ])
    expect(failingSetup.models?.currentModelId).toBe('p:offline')
    expect(failingSetup.models?.availableModels[0]?._meta?.reasoningEffort).toBe('effort:remembered')

    const empty = await sessionConfiguration(plain.ctx, plain.agent, undefined)
    expect(empty.models).toBeUndefined()
    expect(empty.configOptions).toEqual([])
  })

  it('disambiguates colliding model names across providers, duplicate provider names, and same-provider routes without altering route ids', async () => {
    const { ctx, agent } = fixture({
      providers: [
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'custom-gw', name: 'Custom Gateway' },
        { id: 'proxy-a', name: 'Shared Proxy' },
        { id: 'proxy-b', name: 'Shared Proxy' },
        { id: 'blank-name', name: '   ' },
      ],
      models: {
        'deepseek-official': [
          { provider: 'deepseek-official', id: 'deepseek-v4', name: 'DeepSeek V4' },
          { provider: 'deepseek-official', id: 'unique', name: 'Unique Model' },
        ],
        'custom-gw': [
          { provider: 'custom-gw', id: 'deepseek-v4', name: 'DeepSeek V4' },
          { provider: 'custom-gw', id: 'dup-1', name: 'Same Provider' },
          { provider: 'custom-gw', id: 'dup-2', name: 'Same Provider' },
          { provider: 'custom-gw', id: 'mix-1', name: 'Mixed Collision' },
          { provider: 'custom-gw', id: 'mix-2', name: 'Mixed Collision' },
        ],
        'proxy-a': [
          { provider: 'proxy-a', id: 'm1', name: 'Proxy Model' },
        ],
        'proxy-b': [
          { provider: 'proxy-b', id: 'm1', name: 'Proxy Model' },
        ],
        'blank-name': [
          { provider: 'blank-name', id: 'mix-other', name: 'Mixed Collision' },
        ],
      },
    })

    const setup = await sessionConfiguration(ctx, agent, {
      provider: 'deepseek-official',
      model: 'deepseek-v4',
    }, true)
    const modelOption = setup.configOptions.find(option => option.id === MODEL_CONFIG_ID)
    if (modelOption?.type !== 'select') throw new Error('missing model selector')
    const flattened = modelOption.options.flatMap(entry => 'group' in entry ? entry.options : [entry])
    const expectedPairs: ReadonlyArray<readonly [string, string]> = [
      ['deepseek-official:deepseek-v4', 'DeepSeek V4 (DeepSeek)'],
      ['deepseek-official:unique', 'Unique Model'],
      ['custom-gw:deepseek-v4', 'DeepSeek V4 (Custom Gateway)'],
      ['custom-gw:dup-1', 'Same Provider (dup-1)'],
      ['custom-gw:dup-2', 'Same Provider (dup-2)'],
      ['custom-gw:mix-1', 'Mixed Collision (Custom Gateway / mix-1)'],
      ['custom-gw:mix-2', 'Mixed Collision (Custom Gateway / mix-2)'],
      ['proxy-a:m1', 'Proxy Model (proxy-a)'],
      ['proxy-b:m1', 'Proxy Model (proxy-b)'],
      ['blank-name:mix-other', 'Mixed Collision (blank-name)'],
    ]
    expect(flattened.map(option => [option.value, option.name])).toEqual(expectedPairs)
    expect(setup.models?.availableModels.map(model => [model.modelId, model.name])).toEqual(expectedPairs)
    for (const [encoded] of expectedPairs) {
      expect(decodeModelValue(encoded)).toBeDefined()
    }
  })

  it('keeps generated names distinct from real labels after T3 trims to 160 characters', async () => {
    const long = 'L'.repeat(160)
    const { ctx, agent } = fixture({
      providers: [{ id: 'p', name: 'Gateway' }],
      models: { p: ['Twin', 'Twin', 'Twin (0)', long + 'A', long + 'B'].map((name, i) => ({
        provider: 'p', id: String(i), name,
      })) },
    })
    const selection = { provider: 'p', model: '0' }
    const setup = await sessionConfiguration(ctx, agent, selection, true)
    expect(await sessionConfigOptions(ctx, agent, selection, true)).toEqual(setup.configOptions)
    const generic = await sessionConfiguration(ctx, agent, selection)
    expect(generic.models!.availableModels.slice(0, 2).map(model => model.name)).toEqual(['Twin', 'Twin'])
    const displayed = setup.models!.availableModels.map(model => model.name.trim().slice(0, 160))
    expect(new Set(displayed).size).toBe(5)
    expect(displayed[2]).toBe('Twin (0)')
  })

  it('omits thought_level when the active default route has no reasoning while still projecting per-model reasoning metadata', async () => {
    const high = ReasoningEffortId('high')
    const { ctx, agent } = fixture({
      providers: [
        { id: 'official', name: 'DeepSeek' },
        { id: 'custom', name: 'Custom' },
      ],
      models: {
        official: [{
          provider: 'official',
          id: 'pro',
          name: 'DeepSeek V4 Pro',
          reasoning: { efforts: [{ id: high, name: 'High' }] },
        }],
        custom: [{
          provider: 'custom',
          id: 'plain',
          name: 'Plain Model',
        }],
      },
    })
    const setup = await sessionConfiguration(ctx, agent, { provider: 'custom', model: 'plain' })
    expect(setup.configOptions.find(option => option.id === REASONING_CONFIG_ID)).toBeUndefined()
    expect(setup.models).toEqual({
      currentModelId: 'custom:plain',
      availableModels: [
        {
          modelId: 'official:pro',
          name: 'DeepSeek V4 Pro',
          _meta: {
            supportsReasoningEffort: true,
            reasoningEffort: 'default',
            reasoningEfforts: [
              expect.objectContaining({ value: 'default', label: 'Default' }),
              { value: 'effort:high', label: 'High' },
            ],
          },
        },
        {
          modelId: 'custom:plain',
          name: 'Plain Model',
          _meta: { supportsReasoningEffort: false },
        },
      ],
    })
  })

  it('reports known client catalog limits in diagnostics while preserving all full reversible route ids', async () => {
    // 1. Oversized encoded route id (> 128 chars) alone.
    const longProvider = 'provider-with-a-very-long-route-name-for-diagnostic-testing'
    const longModel = 'model/with/encoded/segments/that/pushes/the/complete/route/id/past/128/characters'
    const encodedLong = encodeModelValue(longProvider, longModel)
    expect(encodedLong.length).toBeGreaterThan(128)
    const longFixture = fixture({
      providers: [{ id: longProvider, name: 'Long Provider' }],
      models: { [longProvider]: [{ provider: longProvider, id: longModel, name: 'Long Route' }] },
    })
    const longSetup = await sessionConfiguration(longFixture.ctx, longFixture.agent, {
      provider: longProvider,
      model: longModel,
    }, true)
    expect(longSetup.models?.availableModels[0]?.modelId).toBe(encodedLong)
    expect(decodeModelValue(longSetup.models!.availableModels[0]!.modelId)).toEqual({
      provider: longProvider,
      model: longModel,
    })
    expect(longFixture.warnings).toEqual([
      expect.stringContaining('1 encoded route id(s) exceed the 128-character client limit'),
    ])
    expect(longFixture.warnings[0]).not.toContain('256-model')

    // 2. Excess model count (> 256 models) alone.
    const manyModels = Array.from({ length: 257 }, (_, index) => ({
      provider: 'bulk',
      id: `m-${index}`,
      name: `Model ${index}`,
    }))
    const manyFixture = fixture({
      providers: [{ id: 'bulk', name: 'Bulk' }],
      models: { bulk: manyModels },
    })
    const manySetup = await sessionConfiguration(manyFixture.ctx, manyFixture.agent, {
      provider: 'bulk',
      model: 'm-0',
    }, true)
    expect(manySetup.models?.availableModels).toHaveLength(257)
    expect(manyFixture.warnings).toEqual([
      expect.stringContaining('257 models exceed the 256-model client cap (1 over limit)'),
    ])
    expect(manyFixture.warnings[0]).not.toContain('128-character')

    // 3. Both limits exceeded together.
    const combinedFixture = fixture({
      providers: [{ id: 'bulk', name: 'Bulk' }, { id: longProvider, name: 'Long' }],
      models: {
        bulk: manyModels,
        [longProvider]: [{ provider: longProvider, id: longModel, name: 'Long Route' }],
      },
    })
    const combinedSetup = await sessionConfiguration(combinedFixture.ctx, combinedFixture.agent, {
      provider: 'bulk',
      model: 'm-0',
    }, true)
    expect(combinedSetup.models?.availableModels).toHaveLength(258)
    expect(combinedFixture.warnings).toEqual([
      expect.stringMatching(/258 models exceed the 256-model client cap \(2 over limit\); 1 encoded route id\(s\) exceed the 128-character client limit/),
    ])
  })
})
