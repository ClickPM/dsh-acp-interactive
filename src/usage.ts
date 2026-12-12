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
import type { SessionNotification } from '@agentclientprotocol/sdk'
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
