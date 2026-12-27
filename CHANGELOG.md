# Changelog

Release notes for [dsh-acp-interactive](README.md). 中文版见 [CHANGELOG.zh.md](CHANGELOG.zh.md).

## 2.1.0

Version `2.1.0` upgrades the composed DeepSeek Harness baseline from `0.3.0-rc.5` to `0.4.0-rc.1` (with Cordis `4.3.0`, Schemastery `3.21.0`, and `pi-ai` `1.11.0`) and adapts to T3 Code `0.1.18` per-turn prompt usage reporting. The ACP SDK stays on `1.4.0`.

- **Harness `0.4.0-rc.1`**:
  - Upgraded all `@deepseek-ai/dsh-*` dependencies to `^0.4.0-rc.1` alongside Cordis `4.3.0` and Schemastery `3.21.0`, and added `@deepseek-ai/dsh-auxiliary-model` as a runtime dependency for `dsh-session-title-llm` (keeping primary-model fallback by default).
  - Pinned `config/upstream-baseline.json` to `dsh-v0.4.0-rc.1`; `codec.spec.ts` remains aligned and passes against `src/codec.ts`.
  - Added an explicit post-admission cancellation guard in `src/index.ts` so a prompt cancelled while `admitPrompt` resolves never proceeds to `agent.followup()`.
- **T3 Code `0.1.18` per-turn `PromptResponse.usage`**:
  - Accumulated per-step token usage (`inputTokens`, `outputTokens`, `totalTokens`, and optional `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`) across committed `assistant/message` steps of each live turn and returned it on `PromptResponse.usage` (omitted when no step reported usage, and never accumulated during history replay).

**Upgrade** by installing `deepseekharness-acp-interactive@2.1.0` and restarting the agent. The DSH Clawd theme is unchanged and works with T3 Code `0.1.18`. See the [Upstream 0.4.0-rc.1 and T3 Code 0.1.18 Agent Note](docs/agent-notes/2026-12-26-upstream-0.4.0-rc.1-and-t3-0.1.18.md).

## 2.0.3

Version `2.0.3` moves the composed DeepSeek Harness baseline from `0.3.0-rc.1` to `0.3.0-rc.5`, the latest rc. Cordis moves to `4.2.1` and Schemastery to `3.20.1`. It also adapts to T3 Code `0.1.17` command rows and plan cards. The ACP SDK stays on `1.4.0`.

- **Harness `0.3.0-rc.5`**: no source change was needed. The pinned compatibility baseline moves to `dsh-v0.3.0-rc.5`, whose eleven official ACP specs are byte-identical to rc.1. The editor profile still composes 64 plugins.
- **T3 command rows**: for T3 clients only:
  - shell calls send `rawInput` as `{ command, description }`;
  - results send `rawOutput` as `{ output, exitCode }`;
  - result text drops the console code fence.

  T3 now shows the real command, its description and exit status, and plain output instead of `Tool`, title fragments, or fenced text. Zed output is unchanged.
- **T3 plan cards**: when the client advertises `plan` updates, a plan review from `exit_plan_mode` first shows the plan as a T3 proposed-plan card. The card leaves once the review is answered, dismissed, or cancelled. It is display-only and never enters the session log or model context.
- **Not adapted**: T3 next-prompt suggestions need a Harness provider. No published plugin offers one.

**Upgrade** by installing `deepseekharness-acp-interactive@2.0.3` and restarting the agent. The DSH Clawd theme is unchanged and works with T3 Code `0.1.17`. See the [Upstream 0.3.0-rc.5 and T3 Code 0.1.17 Agent Note](docs/agent-notes/2026-12-23-upstream-0.3.0-rc.5-and-t3-0.1.17.md).

## 2.0.2

Version `2.0.2` adds a one-click T3 Code registration command (`dsh-acp-interactive install-t3`) and aligns T3 Code model display names with Pi by passing through each provider's raw `model.name` verbatim without appending disambiguation suffixes. DeepSeek Harness stays on `0.3.0-rc.1` and `@agentclientprotocol/sdk` stays on `1.4.0`.

- **One-click T3 Code installer (`dsh-acp-interactive install-t3` / `--install-t3`)**:
  - Probes whether T3 Code is installed on the machine (`$T3CODE_HOME`, T3 CLI shims, or desktop app bundles) and exits with a clear message without creating files if T3 Code is absent.
  - Resolves platform-safe launch commands automatically (global executable path on macOS/Linux; `node.exe` + `lib/bin.js` on Windows; warns when invoked from an ephemeral `npx` cache) and atomically registers or updates `providerInstances["dsh-acp-interactive"]` in `$T3CODE_HOME/userdata/settings.json` while preserving unrelated settings, custom instance fields, and the user's active theme.
  - Supports `--t3-home`/`--base-dir`, `--instance-id`, `--name`, and `--help`/`-h`, writing all CLI text to `stderr` so `stdout` remains strictly reserved for ACP JSON-RPC frames.
- **Raw model display name passthrough for T3 Code**:
  - Removed `disambiguateModelNames` and its helper fields in `src/config-options.ts` so both `configOptions` (`category: "model"`) and compat `models.availableModels` preserve each model's original `name` unchanged across same-provider and cross-provider collisions — matching Pi and avoiding redundancy with T3 Code's model ID display.
  - Preserved reversible route IDs (`encodeModelValue` / `decodeModelValue`) so identically named models remain independently selectable, and retained T3 catalog-limit diagnostics (`warnClientCatalogLimits` for >256 models or >128-character route IDs).
  - Cleaned up the unused `t3Client` argument from `sessionConfigOptions` and expanded unit and built-launcher test coverage (`tests/config-options.spec.ts`, `tests/t3-p0-model-probe.spec.ts`, `tests/t3-install.spec.ts`).

**Upgrade** by installing `deepseekharness-acp-interactive@2.0.2`, running `dsh-acp-interactive install-t3` if not yet registered in T3 Code, and restarting the agent. See [T3 Code Raw Model Display Name Passthrough](docs/agent-notes/2026-12-13-t3-raw-model-names.md) and [One-Click T3 Code Registration](docs/agent-notes/2026-12-13-t3-one-click-install.md).

## 2.0.1

Version `2.0.1` upgrades the composed DeepSeek Harness baseline from `0.2.2-rc.5` to `0.3.0-rc.1` (with Cordis `4.2.0` and Schemastery `3.20.0`) and updates the bundled **DSH Clawd** theme for the T3 Code `0.1.16` model picker DOM changes. The advertised ACP surface stays on `@agentclientprotocol/sdk` `1.4.0`.

- **DeepSeek Harness `0.3.0-rc.1` composition & runtime alignment**:
  - Migrated from the split `@deepseek-ai/dsh-session` runtime to `@deepseek-ai/dsh-session-store` + `@deepseek-ai/dsh-session-data-persisted`, keeping zero-disk-residue T3 probe sessions via in-memory `ArraySessionData` passed to `ctx.sessions.prepare(data, { mode: 'create' })`.
  - Replaced the deleted `@deepseek-ai/dsh-tool-executor-native` with composable `@deepseek-ai/dsh-tool-registry-native` and migrated `src/mcp.ts` from `tools.definitions()` to `tools.getAll()`.
  - Composed `@deepseek-ai/dsh-deepseek-auth` (for DeepSeek API auth; upstream provider display name updated to `DeepSeek API`) and `@deepseek-ai/dsh-working-directory-context` (`working-directory:current`), removed deprecated `agent-loop` `agents: []` config and the `tool-fs` `applyPatch: false` override (`apply_patch` now enabled by default), and canonicalized `SessionHeader.cwd` via `ctx.get('fs')` while retaining symlink compatibility across `list`/`load`/`resume`.
  - Updated `config/editor-profile.json` (`64` composed plugins, `7` reviewed capabilities) and pinned `config/upstream-baseline.json` to `dsh-v0.3.0-rc.1`.
- **Bundled DSH Clawd theme fix for T3 Code `0.1.16`** (synced from [SunkenInTime/t3-themes#273](https://github.com/SunkenInTime/t3-themes/pull/273)):
  - Restored the horizontal provider icon rail in `[data-model-picker-sidebar]` after T3 `0.1.16` added the `+` Add provider wrapper, pinning the `+` button cleanly on the right with a hairline divider and converting the Favorites divider to a vertical hairline.
  - Updated the popover wrapper selector for T3 `0.1.16`'s `[data-slot="popover-viewport"]` with `width: 100%` to prevent inner overflow while keeping standalone model pickers unaffected and preserving the `dsh-acp-interactive`-only whale icon scope.

**Upgrade** by installing `deepseekharness-acp-interactive@2.0.1` and restarting the agent. If you use **DSH Clawd** on T3 Code `0.1.16`, re-import the updated `dsh-clawd.json` under **Settings → Themes**. See the [Upstream 0.3.0-rc.1 Baseline Agent Note](docs/agent-notes/2026-12-12-upstream-0.3.0-rc.1-baseline.md).

## 2.0.0

**DeepSeek Harness for T3 Code** makes T3 the primary client. The npm package name, executable, data directories, and ACP v1 support stay the same. This release retains DeepSeek Harness `0.2.2-rc.5` and ACP SDK `1.4.0`.

- Ship **DSH Clawd** with light and dark palettes and particle effects in the npm package and GitHub Release. Once imported, the whale replaces only the generic ACP icon for the `dsh-acp-interactive` instance in the model picker.
- Distinguish duplicate model names and expose reasoning levels per model. MCP-free T3 probes can switch models and reasoning levels without leaving empty sessions. The first real request uses the selected settings.
- Accept custom text on single-choice cards, sync mode after plan review, and keep permission policy independent. T3 Skills entries use `$name`. The bridge validates each invocation in the current workspace and session before translating it to Harness's `/name`.
- Isolate multiple MCP servers in one session and identify verified tools on live cards. Wait for descendants on cancellation, refresh usage after compaction, and shorten T3 log previews while preserving full tool records.

**Upgrade** by installing `deepseekharness-acp-interactive@2.0.0` and restarting the agent. Standalone `$name` mentions in T3 can invoke skills. Use inline code for literal examples. Import the optional theme in T3 under **Settings → Themes**.

## 1.5.1

Version `1.5.1` resolves startup readiness races for user-patched plugins and credentials while adding per-model reasoning metadata and same-name MCP shadowing. The composed DeepSeek Harness baseline stays on `0.2.2-rc.5` and `@agentclientprotocol/sdk` `1.4.0`.

- **User-patched MCP startup readiness**: Non-probe `session/new`, `session/load`, `session/resume`, and lazy probe materialization now await initial Cordis Loader settlement (`src/startup.ts`, bounded by `startupReadyTimeoutMs`, default `10000ms`, and per-request abortable) before creating an agent, so Turn 1 deterministically sees `- insert:` `@deepseek-ai/dsh-mcp-client` tools from `$DSH_HOME/cordis.patch.yml` (inherited by sessions and in-process `spawn`/`fork` subagents) while `initialize` and unmaterialized T3 probes stay fast.
- **Same-name global/session MCP shadowing**: When a client supplies a session `mcpServers` entry with the same `serverName` as a root-level patched `dsh-mcp-client`, `installGlobalMcpShadow` masks inherited global tools under `mcp__<serverName>__` (tracking `tools/change` dynamically) and forwards `systemPrompt` to shadow global `mcp:<serverName>` instructions without affecting sibling sessions.
- **Early launcher teardown**: `src/bin.ts` registers `SIGINT`, `SIGTERM`, and `finished(process.stdin)` inside `boot()`'s host-preparation hook so closing `stdin` disposes the host immediately even while an optional remote MCP server is still connecting.
- **Credentials readiness & T3 per-model reasoning metadata**: `waitForCredentialsReady` ensures pipelined `session/new` and `configOptions` wait for `dsh-credentials-local` before building provider catalogs (`dsh-llm-pi-ai` routes), and `sessionConfiguration` projects per-model reasoning metadata (`models.availableModels[]._meta`) alongside authoritative `configOptions` on `session/new`, `session/load`, and `session/resume`.

See the [User-Patched MCP Startup Readiness Agent Note](docs/agent-notes/2026-12-06-user-patch-mcp-startup-readiness.md) and [Upstream 0.2.2-rc.5 & T3 Compatibility Agent Note](docs/agent-notes/2026-11-19-upstream-0.2.2-rc.5-and-t3-compat.md).

## 1.5.0

Version `1.5.0` moves the composed DeepSeek Harness baseline from `0.2.0-rc.2` to `0.2.2-rc.5` and resolves four ACP client integration issues surfaced with T3 Code (`driver: "acpRegistry"`). The advertised ACP surface remains grounded in `@agentclientprotocol/sdk` `1.4.0`.

Key updates for upstream `0.2.2-rc.5`:
- **Composition and schema alignment**: Removed the deleted `@deepseek-ai/dsh-invariants` package, `*/invariant` config rows, and `src/invariant.ts`; added `@deepseek-ai/dsh-working-directory` (removing the deleted `{{cwd}}` prompt variable from `system-prompt`) and `@deepseek-ai/dsh-tool-executor-native`; raised `session-title-first-prompt-llm` `maxOutputTokens` to `4096` (`timeoutMs: 60000`); dropped the hardcoded `llm-deepseek` `models:` override to track upstream `DEFAULT_MODELS` (`deepseek-flash` `[text, image]`, `deepseek-v4-pro` `[text]`) and live `/models` listing; and updated `config/editor-profile.json` (`61` composed plugins, `7` reviewed capabilities) and `config/upstream-baseline.json` (`dsh-v0.2.2-rc.5`, `codec.spec.ts` unchanged and passing).
- **Per-step model selection (`agent.model`)**: Replaced the removed `ModelSelectionRef` API with `installModelSelection(agentCtx)` and `agent.model.current()` / `agent.model.select()`, applying route and reasoning changes on the next model step rather than only per turn.
- **Managed subagent activations and quiescence**: Replaced `drainContinuableDescendants` with `subagents.waitForTreeWork` and `subagents.drainDescendants` (plus non-destructive `subagents.interrupt` on user `session/cancel`), updated `agent/error` / `agent/status` / `turn/start` state handling, dropped obsolete `enableRunInBackground` and `toolFilter` options from `tool-subagent`, updated `SubagentTracker` / `SubagentCard` to fold live child events until `subagent/end` settles the parent card (with `subagent/descriptor` fallback and post-start `subagent/catalog` v3 updates), narrowed `isDelegatedSession` to `header.origin === 'subagent'`, and aligned with `dsh-user-questions` `DELEGATED_CALLER` enforcement.
- **MCP config alignment**: Wrapped stdio and Streamable HTTP declarations with `McpClient.Config` (`closeTimeoutMs: 5000`, `expandTemplates: false`, `toolCallTimeoutMs: 60000`, `failOnStartupError: true`) while preserving null-prototype `env` and `headers` records.

Key T3 Code compatibility fixes:
- **Hybrid v2/v1 `initialize` negotiation**: Accepts `protocolVersion >= 1` and v2 `info` / `capabilities` fallbacks (`clientCapabilities ?? capabilities`, `clientInfo?.name ?? info?.name`) without `.strict()` rejection while replying with `protocolVersion: 1`.
- **Space-containing stdio MCP bridge paths**: Executes stdio commands directly with `shell: false`, explicit `env` preservation (such as `T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION`), and MCP SDK `2.2.0` `server/discover -> -32601` fallback to `initialize`.
- **Zero-disk-residue ephemeral probe sessions**: Prepares sessions for `t3-code-provider-test` / `t3-code-provider-probe` (`mcpServers: []`) via `ctx.sessions.prepare` without `agents.create()`, serving real `configOptions`, `modes`, and `available_commands_update`, leaving zero files under `$DSH_HOME/acp-sessions` on teardown, and lazily materializing an `Agent` only if `prompt`, `setSessionConfigOption`, or `setSessionMode` is called.
- **Raster-gated image admission**: Tightened `imagePromptEnabled` to require a mounted attachment store supporting raster image MIME types (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) and rejects image blocks on text-only routes (`-32602`) before saving attachment bytes.

See the [Upstream 0.2.2-rc.5 & T3 Compatibility Agent Note](docs/agent-notes/2026-11-19-upstream-0.2.2-rc.5-and-t3-compat.md).

## 1.4.1

Version `1.4.1` moves the composed DeepSeek Harness baseline from `0.2.0-rc.1` to `0.2.0-rc.2` and corrects the official DeepSeek model directory. The advertised ACP surface remains on `@agentclientprotocol/sdk` `1.4.0`, and no runtime source changed: `rc.2` is a patch-level prerelease of the same line, published about twenty-one hours after `rc.1`.

- **Baseline moved deliberately**: `package.json` declared `^0.2.0-rc.1`, so a fresh install already resolved `0.2.0-rc.2` while the lockfile and the compatibility gate still reported on `0.2.0-rc.1`. The range, `package-lock.json`, and `config/upstream-baseline.json` now name `0.2.0-rc.2`. Because every `rc.2` package pins its siblings with exact `peerDependencies`, moving the tree needed a clean resolution rather than an incremental install.
- **No runtime adaptation needed**: the twelve official ACP specs are byte-identical to `rc.1`, the session format still ends at `session-format-v3-to-v4`, the preset patch files `check:profile` audits are unchanged, and `app-boot` patch semantics are untouched. Within the composed set, only `llm-pi-ai` changed source (catalog and replay).
- **Official DeepSeek directory corrected**: the `llm-deepseek` row now advertises the two models the service actually serves — `deepseek-flash` (DeepSeek V4.1 Flash, image-capable) and `deepseek-v4-pro` — instead of three, which included the retired `deepseek-v4-flash-vision-exp` multimodal beta. The user patch layer is still `$DSH_HOME/cordis.patch.yml`, whose routes are unaffected.

See the [Upstream 0.2.0-rc.2 Baseline Agent Note](docs/agent-notes/2026-09-29-upstream-0.2.0-rc.2-baseline.md).

## 1.4.0

Version `1.4.0` moves the composed DeepSeek Harness baseline from `0.1.5-rc.3` to `0.2.0-rc.1`. The advertised ACP surface remains on `@agentclientprotocol/sdk` `1.4.0`.

Key runtime adaptations for upstream 0.2.0-rc.1:
- **First-class ToolResultMessage**: Tool results are now represented as top-level `role: 'tool'` messages (`ToolResultMessage`) rather than user-embedded `tool-result` content blocks. Event projection and history replay validation now read `toolCallId`, `isError`, and output `content` directly from the message.
- **Profile-owned live configuration**: Adapting to upstream's removal of global `settings.yaml` and `@deepseek-ai/dsh-settings-file`, the standalone launcher now resolves user patches from `$DSH_HOME/cordis.patch.yml`, while transparently importing legacy `$DSH_HOME/settings.yaml` as patch layers. Replaced `@deepseek-ai/dsh-llm-deepseek` with the `@deepseek-ai/dsh-llm-deepseek-api-key` plugin.
- **Shell execution convergence**: Followed upstream's convergence from `ctx.shell.run()` to `ctx.shell.execute()`, supporting timeout command promotion to background jobs.
- **MCP Client 2.0**: `@deepseek-ai/dsh-mcp-client@0.2.0-rc.1` migrated to `@modelcontextprotocol/client` (MCP SDK 2.0) with auto version negotiation.
- **Editor profile and baseline reconciliation**: Preset reference files point to `packages/bundle/web-app/presets/standard.patch.yml`, and `dsh-workflow-ptc` replaces the former worker thread package in the deferred workflow review boundary.

See the [Upstream 0.2.0-rc.1 Baseline Agent Note](docs/agent-notes/2026-09-28-upstream-0.2.0-rc.1-baseline.md).

## 1.3.2

Version `1.3.2` moves the default JSONL sessions root from `./.sessions`, which resolved against the server process's working directory at startup, to `acp-sessions` in the dsh home (`$DSH_HOME`, or the current user's default `.dsh` directory). Logs were already partitioned by each session's own cwd beneath the root, so the process directory only decided which sessions a process could see: a client that served several workspaces from one server process, or restarted the server from another workspace, could no longer list or load the sessions it had written, and every launch directory gained a `.sessions` folder. `DSH_ACP_SESSIONS_ROOT` still overrides the root, and a blank value now counts as unset.

Existing sessions are not moved. To keep using a previous location, set `DSH_ACP_SESSIONS_ROOT` to it; to carry old history over, move the project directories under an old `.sessions` into the new root, since the layout beneath the root is unchanged. See the [Home Sessions Root Agent Note](docs/agent-notes/2026-09-24-home-sessions-root.md).

## 1.3.1

Version `1.3.1` moves the composed DeepSeek Harness baseline from `0.1.5-rc.1` to `0.1.5-rc.3`. The advertised ACP surface and runtime behaviors remain unchanged: the ACP SDK pin stays at `1.4.0`, and all twelve official ACP specs remain byte-for-byte identical to `0.1.5-rc.1`.

Upstream changes between `0.1.5-rc.1` and `0.1.5-rc.3` were confined to web deliverables, feedback dialog refinements, and monorepo vendor dependency pinning (`workspace:^` to `workspace:*` for packages like schemastery and cordis). The agent loop, session persistence format (v3), tools, subagents, and prompt engines have zero breaking changes or behavioral shifts. See the [Upstream 0.1.5-rc.3 Baseline Agent Note](docs/agent-notes/2026-09-10-upstream-0.1.5-rc.3-baseline.md).

## 1.3.0

Version `1.3.0` adds in-process subagents. The composed profile now mounts the published `@deepseek-ai/dsh-subagent` registry with its `spawn` and `fork` backends and two delegation tools, `subagent` and `subagent_fork`: the model delegates a self-contained or conversation-seeded task and receives the child's final answer as the tool result, exactly as upstream defines it. In Zed a delegation is one tool card. The card takes the delegation's description as its title once the child is published, the child's own tool calls, replies, nested delegations, and settlement are folded into a bounded transcript inside the card while it runs, and the parent's own tool result settles the card with that transcript kept ahead of the result. The card's `_meta.dsh_subagent` names the child session, so its log can be found under the sessions root.

Every delegation waits in the foreground inside the parent's turn, so `session/cancel`, `session/close`, and connection teardown stop the children before the parent reports idle; a cancelled delegation settles as a failed card whose transcript ends with `Subagent aborted`, and no child event can reach a card after its call has settled. Children inherit the parent's sandbox mode with approval pinned to `never` and lose `ask_user_question`, so a child never raises an ACP permission request or question; escalation stays with the parent. Child sessions are not editor sessions: `session/list` omits them and `session/load` and `session/resume` refuse them. Background jobs, continuable children, and the out-of-process backends stay deferred. See the [In-Process Subagents Agent Note](docs/agent-notes/2026-09-10-in-process-subagents.md).

## 1.2.0

Version `1.2.0` moves the composed DeepSeek Harness baseline from `0.1.2-rc.1` to `0.1.5-rc.1`. The advertised ACP surface is unchanged: the ACP SDK pin stays at `1.4.0`, and `initialize` answers exactly as before.

Upstream's session format is now v3. It embeds each model attempt's provider stream in one durable settlement and no longer writes per-token events, so live text and reasoning now reach the editor from the harness's process-local `agent/assistant-stream` frames while the assembled message stays the replay source; message ids are unchanged between live output and `session/load`. A log-only failed or retried attempt is never shown as a message. Sessions written by `1.1.0` and earlier are migrated on first read into a sibling `session.v3.jsonl.zstd` file — the original stays intact, so `session/list` and `session/load` keep working and a rollback still reads the old file. The profile's system-prompt persona follows an upstream rename (`persona` → `personaPrefix`) that would otherwise have been dropped silently, and `check:profile`, whose official reference file had moved before `0.1.2-rc.1`, runs again and records the resulting drift. See the [Upstream 0.1.5-rc.1 Baseline Agent Note](docs/agent-notes/2026-09-10-upstream-0.1.5-rc.1-baseline.md).

## 1.1.0

Version `1.1.0` moves the composed DeepSeek Harness baseline from `0.1.1-rc.2` to `0.1.2-rc.1`. The advertised ACP surface is unchanged.

Upstream deleted the `@deepseek-ai/dsh-agent-spine-demo` example package, which this deployment used to mount as one profile row, and replaced it with a launcher-resolved bundle patch layer. This release keeps `config/cordis.yml` a single flat, fully auditable composition instead: the spine's former children are now 25 explicit plugin rows with the same set and configuration, so the shipped composition stays comparable against its review manifest. Adapting to that release also required following three upstream contract changes — `Session.snapshotEvents()` replacing the removed `events` accessor, permission presets reading their state through the session projection registry, and user questions moving from provider registration to a scope-filtered answerer waterfall.

The official compatibility gate is repaired and scoped. It previously copied a test path that no upstream release publishes, so it had been reporting `fixture unavailable` rather than running, and it read whichever revision a local checkout happened to have. It now extracts the official specs from the pinned git ref recorded in `config/upstream-baseline.json`. Because `0.1.2-rc.1` converged toward this server's design while remaining automation-only — it still implements no `session/load`, slash commands, skills, presentation cards, or elicitation — only the specs classified as aligned run verbatim, and every other official spec is recorded as an explicit divergence with a reason. The gate fails whenever the pinned ref adds, removes, or renames a spec, so the next upstream release is reviewed rather than silently skipped. See [Zed Compatibility Matrix](docs/compatibility.en.md) and the [Upstream 0.1.2-rc.1 Baseline Agent Note](docs/agent-notes/2026-09-09-upstream-0.1.2-rc.1-baseline.md).

## 1.0.9

Version `1.0.9` answers a `session/prompt` on the official DeepSeek route with `auth_required` while `DEEPSEEK_API_KEY` is not configured, regardless of other providers in the model directory. `1.0.7` deliberately stopped gating `session/new` for multi-provider deployments so those users could open a session and switch routes, but a prompt on the DeepSeek route then failed as an internal model-call error; clients such as Zed show the authentication action for `auth_required` from `session/prompt` too. Direct slash commands never reach the model and are not gated.

## 1.0.8

Version `1.0.8` makes the `Configure DeepSeek API key` action actually launch `--setup` in Zed. Zed's stable releases run terminal authentication only through the legacy `_meta["terminal-auth"]` object on the method (its handling of the stable `type: "terminal"` method sits behind a beta flag), and that object must name an executable itself; the method now carries it, pointing at the Node executable running the server and this package's own `bin.js --setup`, which holds for a global install, a Registry `npx` install, and a checkout alike, with `DSH_HOME` forwarded when the server was started with one. `session/new` also keeps re-reading an unconfigured key for one second before answering `auth_required`, so the retry Zed issues the instant the setup terminal exits sees the key the credential provider's watcher loads about 100 ms after the write. The launcher now also exits on its own when the client closes its stdin; previously the composition's file watchers kept the process alive until a signal arrived.

## 1.0.7

Version `1.0.7` narrows the `auth_required` gate to deployments whose model directory offers only the official DeepSeek provider. A user whose `settings.yaml` adds `llm-pi-ai` routes is no longer blocked from opening a session and switching to those routes when no DeepSeek key is stored; a missing DeepSeek key then fails only when the DeepSeek route is actually used. Fresh installations still see the `Configure DeepSeek API key` action before the first prompt.

## 1.0.6

Version `1.0.6` makes `session/new` return the ACP `auth_required` error while the composition's default route is the official DeepSeek provider and `DEEPSEEK_API_KEY` is not configured. Clients render `authMethods` only on that error, so `1.0.5`'s always-advertised method was still invisible in Zed until the first prompt failed; now the `Configure DeepSeek API key` action appears when a new thread is opened without a key, and the key stored by `--setup` is picked up by the next `session/new`. The check uses the credential store's `describe()` (configured state only, never the value) and applies only to the DeepSeek default route. See the [Auth Method Fallback and Registry Id Agent Note](docs/agent-notes/2026-09-09-auth-method-fallback-and-registry-id.md).

## 1.0.5

Version `1.0.5` always advertises the `deepseek-api-key` authentication method: as a `terminal` method when the client declares terminal authentication, and otherwise as an agent-type method whose description points at `--setup` and `DEEPSEEK_API_KEY`, so clients that do not declare the capability (for example JetBrains IDEs, whose `initialize` carries no terminal-auth flag) still see how to configure the key instead of an empty list. `agentInfo` now reports the package version from `package.json` instead of a hardcoded string, and `agentInfo.name` matches the ACP Registry id `dsh-acp-interactive`, which the Registry entry now uses together with a description that states the community-maintained, unofficial status. See the [Auth Method Fallback and Registry Id Agent Note](docs/agent-notes/2026-09-09-auth-method-fallback-and-registry-id.md).

## 1.0.4

Version `1.0.4` makes this English README the default document on GitHub and npm (the Chinese counterpart is [README.zh.md](README.zh.md)), adds public cross-platform CI, a tag-driven release workflow with npm trusted publishing, and keeps the ACP Registry entry (`registry/agent.json` and `icon.svg`) in this repository, where the Registry's own validator scripts re-check it daily. See [Verification and ACP Registry](README.md#verification-and-acp-registry). The test suite and the packed-install verifier now pass on Linux and macOS as well as Windows; the fixes were confined to test fixtures and the verifier script. Runtime behavior is unchanged from `1.0.3`, which recognizes both the stable ACP v1 terminal-auth capability and the ACP Registry validator's legacy `_meta["terminal-auth"]` compatibility flag; supporting clients configure an official DeepSeek API key through an isolated `--setup` process, and the ordinary ACP transport never handles or prints the secret.
