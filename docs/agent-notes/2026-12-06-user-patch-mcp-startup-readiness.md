# User-Patched MCP Startup Readiness and Shadowing

Date: 2026-12-06

## Context

Users who share one `$DSH_HOME/cordis.patch.yml` across `dsh` CLI, `dsh headless`, `dsh desktop`, and `dsh-acp-interactive` register shared MCP servers under `- insert:` as `@deepseek-ai/dsh-mcp-client` instances. Because `bin.ts` passes `$DSH_HOME/cordis.patch.yml` to `@deepseek-ai/dsh-app-boot`'s `boot()`, the Cordis Loader already mounts those inserted MCP plugins on the root context, and `@deepseek-ai/dsh-tools`'s `ToolsService.view(scope)` already inherits global tools into every ACP session agent as well as every in-process subagent (`spawn` and `fork`).

However, Turn 1 of a freshly launched `dsh-acp-interactive` server missed user-patched MCP tools whenever a client pipelined `initialize` → `session/new` (`mcpServers: []`) → `session/prompt` back-to-back:

1. **Startup race**: `acp-interactive.apply()` is synchronous and immediately binds stdio JSON-RPC once its 8 core services are available, while async sibling plugins in the Cordis Loader tree (such as `@deepseek-ai/dsh-mcp-client` performing Streamable HTTP handshake + `tools/list`) are still in `loading` state. Turn 1 assembled its tool catalog before `dsh-mcp-client` finished, whereas Turn 2 suddenly saw all patched MCP tools. (Official `@deepseek-ai/dsh-headless` avoids this by awaiting `ctx.get('loader')?.await()` before creating its agent.)
2. **Shutdown deferral in `bin.ts`**: `src/bin.ts` previously registered `SIGINT`, `SIGTERM`, and `finished(process.stdin, ...)` only *after* `await boot(...)` returned. If a user-patched remote MCP server hung (for example an off-LAN TCP blackhole with `failOnStartupError: false` and no `startupTimeoutMs`), closing `stdin` after a fast probe could wait for the hanging connect timeout instead of disposing immediately.
3. **Same-name collision between root-level and session-scoped MCP**: If a user-patched root `dsh-mcp-client` and a client-supplied ACP `mcpServers` entry share the same `serverName`, session-scoped registrations in `agent.ctx` would shadow overlapping tool names while still inheriting non-overlapping global tools (and global server instructions) from the same namespace.

## Decision

Keep user-patched MCP plugins owned natively by Cordis (`dsh-app-boot` + `@deepseek-ai/dsh-mcp-client` + `@deepseek-ai/dsh-tools`) rather than duplicating or re-mounting `cordis.patch.yml` entries inside per-session `installSessionMcp`:

1. **Bounded, per-caller-abortable composition startup barrier (`src/startup.ts`, `src/index.ts`)**:
   - `createStartupGate(ctx, timeoutMs, warn)` wraps `ctx.get('loader', false)?.await()` in a single shared promise with a default `LOADER_READY_TIMEOUT_MS = 10_000` (configurable via `AcpInteractiveConfig.startupReadyTimeoutMs`), `.unref()` timer cleanup, and per-caller `AbortSignal` racing.
   - `newSession` (non-probe), `loadSession`, `resumeSession`, and `materializeProbeRecord` await `startupGate.wait(operationSignal)` before `agents.create()` / `agents.resume()`.
   - `initialize` and unmaterialized `t3-code-provider-test` / `t3-code-provider-probe` sessions (`isProbe`) intentionally skip the barrier so handshake and T3 provider discovery stay fast even when an optional remote MCP server is unreachable.
   - A hanging optional plugin warns once after `timeoutMs` and never re-blocks subsequent sessions; `quiesce()` aborts pending starts and disposes the gate timer.
2. **Early `stdin` / signal teardown in `src/bin.ts`**:
   - Wire `SIGINT`, `SIGTERM`, and `finished(process.stdin, ...)` inside `boot()`'s `prepare(host)` callback (when not `--setup`). Because `dsh-app-boot` cleanly exits `boot()` when the surface disposes the tree mid-startup, closing `stdin` immediately cancels any hanging remote MCP handshake and exits `0`.
3. **Same-name global/session MCP shadowing (`src/mcp.ts`)**:
   - When a session supplies explicit ACP `mcpServers`, `installGlobalMcpShadow` masks inherited global tools matching `mcp__<serverName>__` via `agentCtx.tools.restrict({ deny })` and tracks subsequent `tools/change` updates. Because `ToolsService.view()` applies restrictions only to inherited global tools, the session's own scoped registrations stay visible while sibling sessions without that override continue inheriting global MCP tools.
   - `installSessionMcp` also forwards `systemPrompt` (`section` + `getSectionOrder`, with disposers bound to the private `host` fiber) so session-scoped MCP servers both surface their own `instructions` and shadow any same-name global `mcp:<serverName>` section.

## Alternatives Considered

- **Re-mounting `cordis.patch.yml`'s `dsh-mcp-client` entries inside each session's `installSessionMcp`**: Rejected. It would either duplicate connections alongside Cordis's root mount or require stripping entries before `boot()` (breaking `!!js` expressions and credential-template semantics), multiply HTTP handshakes and schema listings per session, prevent `spawn`/`fork` in-process subagents from inheriting the MCP tools (`dsh-subagent` does not invoke `acp-interactive`'s session setup), and cause `session/cancel` (`record.mcp.dispose()`) to destroy shared user-patched MCP servers mid-thread.
- **Standalone wrapper / proxy process between T3 Code and `dsh-acp-interactive`**: Explicitly rejected; all adaptation belongs inside the Cordis composition and ACP bridge.

## Consequences

- User-patched `- insert:` `@deepseek-ai/dsh-mcp-client` entries work identically across `dsh` CLI, `dsh headless`, `dsh desktop`, and `dsh-acp-interactive` with one shared config source and zero duplicated credentials.
- Turn 1 of every `session/new`, `session/load`, `session/resume`, materialized probe, and in-process `subagent` (`spawn`/`fork`) deterministically sees user-patched MCP tools, while prompt cancellation aborts only the active tool call without disconnecting shared root-level MCP servers.
- Fast-failing or hanging optional MCP servers (`failOnStartupError: false`) never break sessions, probes, or `stdin`-EOF shutdown.
