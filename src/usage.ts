/**
 * Context usage projection across provider samples, compaction, and history replay.
 *
 * Provider usage reports exact prompt tokens on model steps. Immediately after a
 * successful compaction, the durable surface shrinks before the next model step
 * runs; when `ctx.tokenMeter` is composed, reading its surface measurement keeps
 * the editor gauge accurate both live and after `session/load` recovery without
 * mutating the session log or fabricating numbers when no meter is mounted.
 * @module dsh-acp-interactive/usage
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionNotification, Usage } from '@agentclientprotocol/sdk'
import { errorChain, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'

/** Per-session projected context window and token usage state. */
export interface UsageState {
  size: number | undefined
  used: number
  lastSample: string | undefined
}

/** Project one provider usage sample into a deduplicated ACP `usage_update`. */
export function projectUsageSample(
  state: UsageState,
  turn: number,
  step: number,
  usage: TokenUsage,
): SessionNotification['update'][] {
  const used = usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
  const sample = `${turn}:${step}:${used}`
  if (state.lastSample === sample) return []
  state.lastSample = sample
  state.used = used
  return state.size === undefined
    ? []
    : [{ sessionUpdate: 'usage_update', size: state.size, used }]
}

/**
 * Recompute post-compaction context usage from the mounted `tokenMeter` service.
 * Returns no update when the context window is unknown, `tokenMeter` is absent,
 * or measurement fails (contained via `ctx.logger.warn`).
 */
export function projectCompactionUsage(
  ctx: Context,
  session: Session,
  state: UsageState,
): SessionNotification['update'][] {
  const meter = ctx.get('tokenMeter')
  if (meter === undefined || state.size === undefined) return []
  try {
    const used = meter.measure(session).totalTokens
    state.used = used
    state.lastSample = undefined
    return [{ sessionUpdate: 'usage_update', size: state.size, used }]
  } catch (error: unknown) {
    ctx.logger.warn(`acp-interactive: post-compaction usage measurement failed: ${errorChain(error)}`)
    return []
  }
}

/** Per-turn token usage accumulator projected onto `PromptResponse.usage`. */
export interface TurnUsageAccumulator {
  steps: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cachedReadTokens: number | undefined
  cachedWriteTokens: number | undefined
  thoughtTokens: number | undefined
}

/** Create an empty per-turn token usage accumulator. */
export function createTurnUsage(): TurnUsageAccumulator {
  return {
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedReadTokens: undefined,
    cachedWriteTokens: undefined,
    thoughtTokens: undefined,
  }
}

/** Add one committed model step's token usage to the active turn accumulator. */
export function recordTurnUsage(acc: TurnUsageAccumulator, usage: TokenUsage): void {
  acc.steps += 1
  acc.inputTokens += usage.inputTokens
  acc.outputTokens += usage.outputTokens
  acc.totalTokens += usage.totalTokens ?? (
    usage.inputTokens
    + usage.outputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
  )
  if (usage.cacheReadTokens !== undefined) {
    acc.cachedReadTokens = (acc.cachedReadTokens ?? 0) + usage.cacheReadTokens
  }
  if (usage.cacheWriteTokens !== undefined) {
    acc.cachedWriteTokens = (acc.cachedWriteTokens ?? 0) + usage.cacheWriteTokens
  }
  if (usage.reasoningTokens !== undefined) {
    acc.thoughtTokens = (acc.thoughtTokens ?? 0) + usage.reasoningTokens
  }
}

/** Finalize accumulated per-turn token usage for `PromptResponse.usage`, or `undefined` when no step reported usage. */
export function finalizeTurnUsage(acc: TurnUsageAccumulator): Usage | undefined {
  if (acc.steps === 0) return undefined
  return {
    totalTokens: acc.totalTokens,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    ...acc.thoughtTokens === undefined ? {} : { thoughtTokens: acc.thoughtTokens },
    ...acc.cachedReadTokens === undefined ? {} : { cachedReadTokens: acc.cachedReadTokens },
    ...acc.cachedWriteTokens === undefined ? {} : { cachedWriteTokens: acc.cachedWriteTokens },
  }
}
