/**
 * ACP session configuration projection for model routes and permission presets.
 *
 * Model values encode the complete provider/model pair because model ids are
 * provider-local. Permission values remain the preset table keys owned by the
 * optional permission-presets service.
 * @module dsh-acp-interactive/config-options
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  LlmReasoningEffortInfo,
  LlmResolvedModelInfo,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

/** ACP config id for the provider/model selector. */
export const MODEL_CONFIG_ID = 'model'
/** ACP config id for the exact route's reasoning-effort selector. */
export const REASONING_CONFIG_ID = 'reasoning_effort'
/** ACP config id for the sandbox/approval preset selector. */
export const PERMISSION_CONFIG_ID = 'permission'
/** Selector value that restores adapter/provider default reasoning behavior. */
export const DEFAULT_REASONING_VALUE = 'default'
/** Known T3 Code 0.1.15 catalog ceiling; full entries are preserved without truncation. */
const CLIENT_CATALOG_MAX_MODELS = 256
/** Known T3 Code 0.1.15 opaque model-id ceiling; full reversible route ids are preserved. */
const CLIENT_CATALOG_MAX_ID_LENGTH = 128
const CLIENT_CATALOG_MAX_NAME_LENGTH = 160

/**
 * Encode an adapter-owned effort id without colliding with the default row.
 * @param value - adapter-owned reasoning effort id.
 * @returns reversible ACP selector value.
 */
export function encodeReasoningValue(value: string): string {
  return `effort:${encodeURIComponent(value)}`
}

/**
 * Decode one advertised reasoning selector value.
 * @param value - ACP selector value.
 * @returns adapter-owned effort id, or undefined for the route default.
 */
export function decodeReasoningValue(value: string): ReasoningEffortId | undefined {
  if (value === DEFAULT_REASONING_VALUE) return undefined
  if (!value.startsWith('effort:') || value.length === 'effort:'.length) {
    throw new Error('reasoning value must identify an advertised effort or the route default')
  }
  try {
    return brandString<ReasoningEffortId>(decodeURIComponent(value.slice('effort:'.length)))
  } catch (error: unknown) {
    throw new Error('reasoning value contains invalid encoding', { cause: error })
  }
}

/** Advertised reasoning-effort entry inside per-model ACP compat metadata. */
export interface SessionModelReasoningOptionMeta {
  readonly value: string
  readonly label: string
  readonly description?: string
}

/** Per-model reasoning-effort compat metadata carried on ACP `models.availableModels[]._meta`. */
export interface SessionModelMeta {
  readonly supportsReasoningEffort: boolean
  readonly reasoningEffort?: string
  readonly reasoningEfforts?: readonly SessionModelReasoningOptionMeta[]
}

/** Compat ACP model entry carrying per-model capability metadata alongside `configOptions`. */
export interface SessionModelInfo {
  readonly modelId: string
  readonly name: string
  readonly description?: string
  readonly _meta?: SessionModelMeta
}

/** Compat ACP `SessionModelState` returned alongside authoritative `configOptions` on session setup. */
export interface SessionModelState {
  readonly currentModelId: string
  readonly availableModels: readonly SessionModelInfo[]
}

/** Complete ACP configuration payload projected for session creation, load, and resume. */
export interface SessionConfiguration {
  readonly configOptions: SessionConfigOption[]
  readonly models?: SessionModelState
}

interface ReasoningSelectOption {
  readonly value: string
  readonly name: string
  readonly description?: string
}

/** Build normalized reasoning choices, preserving any restored effort omitted by the current catalog. */
function reasoningSelectChoices(
  advertised: readonly LlmReasoningEffortInfo[],
  reasoningEffort?: ReasoningEffortId,
): { options: ReasoningSelectOption[]; currentValue: string } {
  const options: ReasoningSelectOption[] = [
    {
      value: DEFAULT_REASONING_VALUE,
      name: 'Default',
      description: 'Use the adapter or provider default for this model.',
    },
    ...advertised.map(effort => ({
      value: encodeReasoningValue(effort.id),
      name: effort.name,
      ...effort.description === undefined ? {} : { description: effort.description },
    })),
  ]
  const currentValue = reasoningEffort === undefined
    ? DEFAULT_REASONING_VALUE
    : encodeReasoningValue(reasoningEffort)
  if (!options.some(option => option.value === currentValue)) {
    options.push({
      value: currentValue,
      name: reasoningEffort as string,
      description: 'Current effort; the model no longer advertises this value.',
    })
  }
  return { options, currentValue }
}

/** Build the exact route's reasoning selector, retaining a restored effort the current catalog omits. */
function reasoningConfigOption(
  selection: ModelSelection,
  advertised: readonly LlmReasoningEffortInfo[],
): Extract<SessionConfigOption, { type: 'select' }> {
  const { options, currentValue } = reasoningSelectChoices(advertised, selection.reasoningEffort)
  return {
    type: 'select',
    id: REASONING_CONFIG_ID,
    name: 'Reasoning effort',
    description: 'Reasoning effort used by the next step that enters prompt assembly.',
    category: 'thought_level',
    currentValue,
    options,
  }
}

/** Project one model's per-model reasoning metadata for clients that read compat `models[]._meta`. */
function modelReasoningMeta(
  resolved: LlmResolvedModelInfo | undefined,
  activeEffort?: ReasoningEffortId,
): SessionModelMeta | undefined {
  if (resolved?.reasoning !== undefined || activeEffort !== undefined) {
    const { options, currentValue } = reasoningSelectChoices(resolved?.reasoning?.efforts ?? [], activeEffort)
    return {
      supportsReasoningEffort: true,
      reasoningEffort: currentValue,
      reasoningEfforts: options.map(({ value, name, description }) => ({
        value,
        label: name,
        ...description === undefined ? {} : { description },
      })),
    }
  }
  if (resolved !== undefined) return { supportsReasoningEffort: false }
  return undefined
}

/** Read face of the optional permission-presets service used by this transport. */
export interface PermissionPresetDirectory {
  /** Switchable preset names in display order. */
  readonly names: readonly string[]
  /**
   * Resolve the effective preset for one session. The service reads the folded
   * permission projection from the session itself, so it takes the Session
   * rather than a detached event log.
   */
  current(session: Session): string
  /** Resolve presentation metadata for one preset. */
  optionOf(name: string): { value: string; name: string; description?: string }
}

/**
 * Return the optional permission directory without making it a required injection.
 * @param ctx - composition that may provide permission presets.
 * @returns the directory, or undefined when the capability is absent.
 */
export function permissionDirectory(ctx: Context): PermissionPresetDirectory | undefined {
  return ctx.get('permissionPresets') as PermissionPresetDirectory | undefined
}

/**
 * Encode one exact route as an opaque ACP configuration value.
 * @param provider - registered provider route.
 * @param model - provider-local model id.
 * @returns a reversible value safe for ACP selection ids.
 */
export function encodeModelValue(provider: string, model: string): string {
  return `${encodeURIComponent(provider)}:${encodeURIComponent(model)}`
}

/**
 * Decode one ACP model value into its exact route.
 * @param value - opaque value previously returned by {@link encodeModelValue}.
 * @returns the provider/model pair.
 * @throws when the value does not contain two non-empty encoded components.
 */
export function decodeModelValue(value: string): { provider: string; model: string } {
  const separator = value.indexOf(':')
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error('model value must identify a provider and model')
  }
  try {
    const provider = decodeURIComponent(value.slice(0, separator))
    const model = decodeURIComponent(value.slice(separator + 1))
    return { provider, model }
  } catch (error: unknown) {
    throw new Error('model value contains invalid encoding', { cause: error })
  }
}

interface CatalogModelOption {
  readonly value: string
  name: string
  readonly description?: string
}

interface CatalogModelEntry {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly option: CatalogModelOption
}

interface CatalogProviderGroup {
  readonly group: string
  readonly name: string
  readonly options: CatalogModelOption[]
}

interface ModelCatalog {
  readonly groups: CatalogProviderGroup[]
  readonly entries: CatalogModelEntry[]
  readonly currentValue: string | undefined
}

function modelLabelKey(name: string): string {
  return name.trim().slice(0, CLIENT_CATALOG_MAX_NAME_LENGTH).toLowerCase()
}

/**
 * Append a short provider (or model-id) suffix only to colliding display names
 * so flat pickers can distinguish routes without altering encoded route ids.
 */
function disambiguateModelNames(entries: readonly CatalogModelEntry[]): void {
  const byName = Map.groupBy(entries, entry => modelLabelKey(entry.option.name))
  const used = new Set(byName.keys())
  for (const bucket of byName.values()) {
    if (bucket.length < 2) continue
    const byProvider = Map.groupBy(bucket, entry => entry.provider)
    const byLabel = Map.groupBy(byProvider.values(), group => modelLabelKey(group[0]!.providerName))
    for (const entry of bucket) {
      const providerLabel = byLabel.get(modelLabelKey(entry.providerName))!.length > 1
        ? entry.provider
        : entry.providerName
      const sameProviderCollision = byProvider.get(entry.provider)!.length > 1
      const suffix = byProvider.size > 1
        ? sameProviderCollision ? `${providerLabel} / ${entry.model}` : providerLabel
        : entry.model
      // A provider may already use the generated label as another model's name.
      // Keep the distinguishing part visible even when T3 clips long labels.
      const base = `${entry.option.name.trim()} (${suffix})`
      let label = base
      let index = 1
      while (used.has(modelLabelKey(label))) label = `[${index++}] ${base}`
      used.add(modelLabelKey(label))
      entry.option.name = label
    }
  }
}

/** Report client catalog limits in diagnostics while keeping every full reversible route id. */
function warnClientCatalogLimits(ctx: Context, entries: readonly CatalogModelEntry[]): void {
  const excessModels = entries.length - CLIENT_CATALOG_MAX_MODELS
  const oversizedIds = entries.filter(entry => entry.option.value.length > CLIENT_CATALOG_MAX_ID_LENGTH).length
  if (excessModels <= 0 && oversizedIds === 0) return
  const details: string[] = []
  if (excessModels > 0) {
    details.push(`${entries.length} models exceed the ${CLIENT_CATALOG_MAX_MODELS}-model client cap (${excessModels} over limit)`)
  }
  if (oversizedIds > 0) {
    details.push(`${oversizedIds} encoded route id(s) exceed the ${CLIENT_CATALOG_MAX_ID_LENGTH}-character client limit`)
  }
  ctx.logger.warn(
    `acp-interactive: model catalog exceeds T3 Code 0.1.15 limits (${details.join('; ')}); `
    + 'preserving full reversible route ids without truncation',
  )
}

async function collectModelCatalog(
  ctx: Context,
  selection: ModelSelection | undefined,
): Promise<ModelCatalog> {
  const providerNames = new Map<string, string>()
  const providerCatalogs = (await Promise.all(ctx.llm.listProviders().map(async (provider) => {
    const providerName = provider.name.trim() || provider.id
    providerNames.set(provider.id, providerName)
    try {
      const models = await ctx.llm.listModels(provider.id)
      if (models.length === 0) return undefined
      const entries: CatalogModelEntry[] = models.map(model => ({
        provider: provider.id,
        providerName,
        model: model.id,
        option: {
          value: encodeModelValue(provider.id, model.id),
          name: model.name,
          ...model.description === undefined ? {} : { description: model.description },
        },
      }))
      return {
        entries,
        group: {
          group: provider.id,
          name: provider.name,
          options: entries.map(entry => entry.option),
        } satisfies CatalogProviderGroup,
      }
    } catch (error: unknown) {
      ctx.logger.warn(`acp-interactive: model catalog unavailable for provider ${provider.id}: ${String(error)}`)
      return undefined
    }
  }))).filter(item => item !== undefined)

  const groups = providerCatalogs.map(item => item.group)
  const entries = providerCatalogs.flatMap(item => item.entries)
  let currentValue: string | undefined
  if (selection !== undefined) {
    currentValue = encodeModelValue(selection.provider, selection.model)
    if (!entries.some(entry => entry.option.value === currentValue)) {
      const currentOption: CatalogModelOption = {
        value: currentValue,
        name: selection.model,
        description: 'Current route; the provider catalog does not advertise this model.',
      }
      const providerName = providerNames.get(selection.provider) ?? selection.provider
      entries.push({ provider: selection.provider, providerName, model: selection.model, option: currentOption })
      const providerGroup = groups.find(group => group.group === selection.provider)
      if (providerGroup === undefined) {
        groups.push({ group: selection.provider, name: selection.provider, options: [currentOption] })
      } else {
        providerGroup.options.push(currentOption)
      }
    }
  }
  return { groups, entries, currentValue }
}

function permissionConfigOption(
  ctx: Context,
  target: Agent | Session,
): SessionConfigOption | undefined {
  const permissions = permissionDirectory(ctx)
  if (permissions === undefined || permissions.names.length === 0) return undefined
  const session = 'session' in target ? target.session : target
  const currentValue = permissions.current(session)
  const presetNames = [
    ...permissions.names,
    ...permissions.names.includes(currentValue) ? [] : [currentValue],
  ]
  return {
    type: 'select',
    id: PERMISSION_CONFIG_ID,
    name: 'Permission',
    description: 'Sandbox mode and approval policy for later tool calls.',
    category: '_permission',
    currentValue,
    options: presetNames.map((name) => {
      const option = permissions.optionOf(name)
      return {
        value: option.value,
        name: option.name,
        ...option.description === undefined ? {} : { description: option.description },
      }
    }),
  }
}

async function resolveRouteInfo(
  ctx: Context,
  provider: string,
  model: string,
  warnOnError: boolean,
): Promise<LlmResolvedModelInfo | undefined> {
  try {
    return await ctx.llm.resolveModelInfo(provider, model)
  } catch (error: unknown) {
    if (warnOnError) {
      ctx.logger.warn(`acp-interactive: reasoning catalog unavailable for ${provider}/${model}: ${String(error)}`)
    }
    return undefined
  }
}

function buildConfigOptions(
  ctx: Context,
  target: Agent | Session,
  selection: ModelSelection | undefined,
  catalog: ModelCatalog,
  activeResolved: LlmResolvedModelInfo | undefined,
): SessionConfigOption[] {
  const options: SessionConfigOption[] = []
  if (selection !== undefined) {
    options.push({
      type: 'select',
      id: MODEL_CONFIG_ID,
      name: 'Model',
      description: 'Provider and model used by the next step that enters prompt assembly.',
      category: 'model',
      currentValue: catalog.currentValue as string,
      options: catalog.groups,
    })
    if (activeResolved?.reasoning !== undefined || selection.reasoningEffort !== undefined) {
      options.push(reasoningConfigOption(selection, activeResolved?.reasoning?.efforts ?? []))
    }
  }
  const permission = permissionConfigOption(ctx, target)
  if (permission !== undefined) options.push(permission)
  return options
}

/**
 * Build the complete ACP configuration list for one live session. Catalog
 * failures remove only their provider group; the selected route remains a
 * routing fact even when an advisory catalog no longer advertises it.
 * @param ctx - context carrying the LLM registry and optional permission presets.
 * @param target - live agent or prepared session whose permission state is projected.
 * @param selection - model route selected for the next assembled step.
 * @param t3Client - disambiguate names in T3's flattened picker.
 * @returns every currently available session configuration option.
 */
export async function sessionConfigOptions(
  ctx: Context,
  target: Agent | Session,
  selection: ModelSelection | undefined,
  t3Client = false,
): Promise<SessionConfigOption[]> {
  const catalog = await collectModelCatalog(ctx, selection)
  if (t3Client) disambiguateModelNames(catalog.entries)
  const activeResolved = selection === undefined
    ? undefined
    : await resolveRouteInfo(ctx, selection.provider, selection.model, true)
  return buildConfigOptions(ctx, target, selection, catalog, activeResolved)
}

/**
 * Build the initial session setup configuration, including compat `models`
 * per-model reasoning metadata alongside authoritative `configOptions`.
 * @param ctx - context carrying the LLM registry and optional permission presets.
 * @param target - live agent or prepared session whose permission state is projected.
 * @param selection - model route selected for the next assembled step.
 * @param t3Client - apply T3 picker labels and report T3 catalog limits.
 * @returns complete `configOptions` plus optional `models` (`SessionModelState`).
 */
export async function sessionConfiguration(
  ctx: Context,
  target: Agent | Session,
  selection: ModelSelection | undefined,
  t3Client = false,
): Promise<SessionConfiguration> {
  const catalog = await collectModelCatalog(ctx, selection)
  if (selection === undefined) {
    return { configOptions: buildConfigOptions(ctx, target, undefined, catalog, undefined) }
  }
  if (t3Client) {
    disambiguateModelNames(catalog.entries)
    warnClientCatalogLimits(ctx, catalog.entries)
  }
  const currentValue = catalog.currentValue as string
  let activeResolved: LlmResolvedModelInfo | undefined
  const resolvedEntries = await Promise.all(catalog.entries.map(async (entry) => {
    const isCurrent = entry.option.value === currentValue
    const resolved = await resolveRouteInfo(ctx, entry.provider, entry.model, isCurrent)
    if (isCurrent) activeResolved = resolved
    return { entry, resolved, isCurrent }
  }))
  const availableModels: SessionModelInfo[] = resolvedEntries.map(({ entry, resolved, isCurrent }) => {
    const meta = modelReasoningMeta(resolved, isCurrent ? selection.reasoningEffort : undefined)
    return {
      modelId: entry.option.value,
      name: entry.option.name,
      ...entry.option.description === undefined ? {} : { description: entry.option.description },
      ...meta === undefined ? {} : { _meta: meta },
    }
  })
  return {
    configOptions: buildConfigOptions(ctx, target, selection, catalog, activeResolved),
    models: {
      currentModelId: currentValue,
      availableModels,
    },
  }
}

/**
 * Whether a value belongs to the current reasoning selector.
 * @param options - complete ACP configuration list.
 * @param value - untrusted selector value received from the client.
 * @returns true only when the reasoning selector advertises the value.
 */
export function hasReasoningValue(options: readonly SessionConfigOption[], value: string): boolean {
  const reasoning = options.find(option => option.id === REASONING_CONFIG_ID)
  return reasoning?.type === 'select'
    && reasoning.options.some(option => !('group' in option) && option.value === value)
}

/**
 * Test whether a value is selectable in the projected model option.
 * @param options - one complete ACP configuration list.
 * @param value - untrusted model value received from the client.
 * @returns true only when the value was advertised in the model selector.
 */
export function hasModelValue(options: readonly SessionConfigOption[], value: string): boolean {
  for (const option of options) {
    if (option.id !== MODEL_CONFIG_ID || option.type !== 'select') continue
    return option.options.some(entry => 'group' in entry
      ? entry.options.some(candidate => candidate.value === value)
      : entry.value === value)
  }
  return false
}
