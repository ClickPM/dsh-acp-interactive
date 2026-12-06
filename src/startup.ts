/**
 * Process-level composition startup barrier.
 *
 * The ACP bridge activates as soon as its core registries are provided, while
 * optional sibling plugins loaded via `$DSH_HOME/cordis.patch.yml` (such as
 * `@deepseek-ai/dsh-mcp-client` servers inserted under `- insert:`) may still
 * be finishing asynchronous startup. Waiting for the Cordis Loader once per
 * process (bounded and abortable) ensures the first turn of every session sees
 * user-patched tools without stalling indefinitely on an unreachable server.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'

/** Default ceiling for waiting on initial Cordis Loader startup tasks. */
export const LOADER_READY_TIMEOUT_MS = 10_000

/** Minimal Loader slice needed to await pending startup tasks. */
export interface LoaderLike {
  await(): Promise<void>
}

/** Shared startup barrier owned by one ACP bridge instance. */
export interface CompositionStartupGate {
  /** Wait for initial Loader startup to settle, bounded by timeout and caller abort. */
  wait(signal?: AbortSignal): Promise<void>
  /** Clear any active startup wait timer during bridge teardown. */
  dispose(): void
}

type LoaderLookup = Pick<Context, 'get'>

/**
 * Create a shared, bounded, per-caller-abortable startup gate over `ctx.loader`.
 *
 * One hanging optional plugin cannot stall every session indefinitely, and
 * cancelling one session request aborts only that caller without cancelling
 * the shared startup wait for sibling requests.
 */
export function createStartupGate(
  ctx: LoaderLookup,
  timeoutMs = LOADER_READY_TIMEOUT_MS,
  warn?: (message: string) => void,
): CompositionStartupGate {
  let settled = false
  let pending: Promise<void> | undefined
  let stopTimer: (() => void) | undefined

  const start = (loader: LoaderLike): Promise<void> => {
    pending ??= new Promise<void>((resolve) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (timedOut: boolean): void => {
        if (done) return
        done = true
        settled = true
        clearTimeout(timer)
        timer = undefined
        stopTimer = undefined
        if (timedOut) {
          warn?.(`acp-interactive: composition startup did not settle within ${timeoutMs}ms; continuing with available plugins`)
        }
        resolve()
      }
      stopTimer = () => { finish(false) }
      timer = setTimeout(() => { finish(true) }, timeoutMs)
      timer.unref()
      void Promise.resolve().then(() => loader.await()).then(
        () => { finish(false) },
        (error: unknown) => {
          warn?.(`acp-interactive: composition startup wait failed: ${String(error)}`)
          finish(false)
        },
      )
    })
    return pending
  }

  return {
    async wait(signal?: AbortSignal): Promise<void> {
      signal?.throwIfAborted()
      if (settled) return
      const loader = ctx.get('loader', false) as LoaderLike | undefined
      if (typeof loader?.await !== 'function') {
        settled = true
        return
      }
      const ready = start(loader)
      if (signal === undefined) {
        await ready
        return
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => { reject(signal.reason) }
        signal.addEventListener('abort', onAbort, { once: true })
        void ready.then(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        })
      })
    },
    dispose(): void {
      stopTimer?.()
    },
  }
}
