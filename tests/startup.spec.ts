import { describe, expect, it, vi } from 'vitest'
import { createStartupGate, LOADER_READY_TIMEOUT_MS } from '../src/startup.js'

describe('composition startup gate', () => {
  it('returns immediately when no loader service is composed', async () => {
    const get = vi.fn(() => undefined)
    const gate = createStartupGate({ get })
    await gate.wait()
    await gate.wait()
    expect(get).toHaveBeenCalledTimes(1)
    gate.dispose()
  })

  it('awaits loader startup once and shares the pending wait across callers', async () => {
    const ready = Promise.withResolvers<void>()
    const awaitLoader = vi.fn(() => ready.promise)
    const gate = createStartupGate({ get: () => ({ await: awaitLoader }) as never }, 5_000)

    const first = gate.wait()
    const second = gate.wait(new AbortController().signal)
    await Promise.resolve()
    expect(awaitLoader).toHaveBeenCalledTimes(1)

    ready.resolve()
    await Promise.all([first, second])
    await gate.wait()
    expect(awaitLoader).toHaveBeenCalledTimes(1)
  })

  it('aborts only the cancelled caller without aborting sibling waiters', async () => {
    const ready = Promise.withResolvers<void>()
    const gate = createStartupGate({ get: () => ({ await: () => ready.promise }) as never }, 5_000)

    const preAborted = new AbortController()
    preAborted.abort(new Error('already cancelled'))
    await expect(gate.wait(preAborted.signal)).rejects.toThrow('already cancelled')

    const cancelled = new AbortController()
    const waitingA = gate.wait(cancelled.signal)
    const waitingB = gate.wait(new AbortController().signal)

    cancelled.abort(new Error('caller cancelled'))
    await expect(waitingA).rejects.toThrow('caller cancelled')

    ready.resolve()
    await expect(waitingB).resolves.toBeUndefined()
  })

  it('bounds hanging startup by timeoutMs, warns once, and does not re-wait', async () => {
    const ready = Promise.withResolvers<void>()
    const warnings: string[] = []
    const awaitLoader = vi.fn(() => ready.promise)
    const gate = createStartupGate(
      { get: () => ({ await: awaitLoader }) as never },
      30,
      message => warnings.push(message),
    )

    await gate.wait()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('did not settle within 30ms')

    // Subsequent calls return immediately without waiting again.
    await gate.wait()
    expect(awaitLoader).toHaveBeenCalledTimes(1)

    // Late settlement after timeout is safely ignored.
    ready.resolve()
    await Promise.resolve()
    expect(warnings).toHaveLength(1)
  })

  it('warns and resolves cleanly when loader.await rejects', async () => {
    const warnings: string[] = []
    const gate = createStartupGate(
      { get: () => ({ await: () => Promise.reject(new Error('loader boom')) }) as never },
      5_000,
      message => warnings.push(message),
    )

    await expect(gate.wait()).resolves.toBeUndefined()
    expect(warnings).toEqual(['acp-interactive: composition startup wait failed: Error: loader boom'])
  })

  it('clears an active wait cleanly on dispose and uses default timeout constant', async () => {
    expect(LOADER_READY_TIMEOUT_MS).toBeGreaterThan(0)
    const never = new Promise<void>(() => {})
    const warnings: string[] = []
    const gate = createStartupGate(
      { get: () => ({ await: () => never }) as never },
      undefined,
      message => warnings.push(message),
    )

    const waiting = gate.wait()
    gate.dispose()
    await expect(waiting).resolves.toBeUndefined()
    expect(warnings).toEqual([])
  })
})
