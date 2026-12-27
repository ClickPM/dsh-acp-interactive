import { describe, expect, it } from 'vitest'
import { createTurnUsage, finalizeTurnUsage, recordTurnUsage } from '../src/usage.js'

describe('turn usage accumulation for PromptResponse.usage', () => {
  it('returns undefined when no model step reported usage', () => {
    const acc = createTurnUsage()
    expect(finalizeTurnUsage(acc)).toBeUndefined()
  })

  it('accumulates multi-step token usage and optional cache/reasoning counters', () => {
    const acc = createTurnUsage()
    recordTurnUsage(acc, {
      inputTokens: 100,
      outputTokens: 25,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
      reasoningTokens: 12,
    })
    recordTurnUsage(acc, {
      inputTokens: 50,
      outputTokens: 15,
      totalTokens: 70,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
      reasoningTokens: 8,
    })
    expect(finalizeTurnUsage(acc)).toEqual({
      totalTokens: 245,
      inputTokens: 150,
      outputTokens: 40,
      cachedReadTokens: 45,
      cachedWriteTokens: 10,
      thoughtTokens: 20,
    })
  })

  it('omits optional cache and thought fields when no step reports them', () => {
    const acc = createTurnUsage()
    recordTurnUsage(acc, {
      inputTokens: 120,
      outputTokens: 30,
    })
    expect(finalizeTurnUsage(acc)).toEqual({
      totalTokens: 150,
      inputTokens: 120,
      outputTokens: 30,
    })
  })
})
