# T3 Code P0: Zero-Residue Model Probe, Staged Selection, and Catalog Disambiguation

Date: 2026-12-11
Scope: `src/config-options.ts`, `src/index.ts`, `tests/config-options.spec.ts`, `tests/t3-compat.spec.ts`, `tests/t3-p0-model-probe.spec.ts`
Reference client: T3 Code `0.1.15` (`packages/provider-acp-registry/src/server/probe.ts`, `driver.ts`, `learnedModelOptions.ts`)

## Context

In `1.5.0`/`1.5.1`, MCP-free probe sessions (`t3-code-provider-test` and `t3-code-provider-probe` with `mcpServers: []`) avoided agent creation on `session/new`, so read-only probes left zero session files on disk. However, T3 Code `0.1.15` runs `discoverAcpRegistryModelOptions` during cold-cache discovery or whenever a route lacks an inline `thought_level` descriptor (including any model without reasoning efforts, and every reasoning model when the session's default route itself has no reasoning efforts). That discovery loop calls `session/set_config_option` to switch across candidate models and then restores the original default model before closing.

Previously, `setSessionConfigOption` for `model` and `reasoning_effort` called `materializeProbeRecord`, which invoked `agents.create()` and left an empty persisted JSONL session file on disk (because `dsh-acp-interactive` does not advertise `session/delete` and T3's `isolateDeepSeekProbeHistory` only matches the `dsh` executable name).

Separately, T3's `acpRegistry` picker flattens grouped `category: "model"` options into a single list per instance, making identically named models across providers (e.g., official `DeepSeek-V4-Pro` vs. a custom `llm-pi-ai` gateway route with the same display name) indistinguishable by label alone, and enforces client-side caps of 256 models and 128-character opaque IDs.

## Decisions

### 1. Stage validated `model` / `reasoning_effort` selections on unmaterialized probes

- `SessionRecord` carries a per-session `pendingSelection: ModelSelection | undefined`.
- `currentSelection(record)` resolves `record.pendingSelection ?? record.agent?.model.current() ?? fallbackSelection(config)`.
- In `setSessionConfigOption`:
  - Both `model` and `reasoning_effort` continue to serialize inside `serializeConfig(record, ...)` and validate through Harness `ctx.llm.resolveCallConfig(callConfig, signal)` before mutating any state.
  - Passing the request `signal` into `ctx.llm.resolveCallConfig` and checking `signal.throwIfAborted()` ensures cancelled config requests neither mutate staged state nor wrap cancellation as a validation error.
  - When `record.agent === undefined`, `applyModelSelection` writes only to `record.pendingSelection` without calling `materializeProbeRecord`. Switching models resets explicit `reasoningEffort` (matching Harness `agent.model.select`).
  - `session/close`, `session/cancel`, `$/cancel_request`, and abrupt stdin EOF / bridge disposal tear down unmaterialized probes without creating an `Agent` or writing any file under `$DSH_ACP_SESSIONS_ROOT`, `$DSH_HOME/acp-sessions`, or `$DSH_AGENTS_HOME`.
- When the first operation requiring an `Agent` runs (`session/prompt`, `session/set_mode`, or `session/set_config_option` for `permission`), `materializeProbeRecord` retains the handle, session and disposer before applying the pending selection. A failed append leaves the selection staged for retry on that same agent. See [selection recovery](../../tests/t3-selection-recovery.spec.ts).
  - If `agents.create` fails or is aborted, `record.pendingSelection` is left intact.
  - If a `set_config_option(model|reasoning_effort)` races an in-flight `set_mode` materialization, it either stages before `record.agent` is assigned (consumed atomically by `materializeProbeRecord`) or sees `record.agent !== undefined` and delegates directly to `record.agent.model.select(...)`.
- Normal sessions (`t3-code`, Zed, etc.) and probe sessions with non-empty `mcpServers` still materialize immediately on `session/new` and keep all existing Harness model, permission, and plan-mode write paths unchanged.

### 2. Disambiguate colliding model names without altering route IDs

> **Superseded (2026-12-13)**: T3 Code already displays each model's encoded `modelId` (slug) alongside its name, and Pi passes through raw `model.name` verbatim. `disambiguateModelNames` has been removed so all clients receive original model display names while keeping unique reversible route IDs. See [2026-12-13-t3-raw-model-names.md](2026-12-13-t3-raw-model-names.md).

- `encodeModelValue(provider, model)` and `decodeModelValue(value)` stay unchanged and reversible.
- `disambiguateModelNames` in `src/config-options.ts` groups T3 entries by the case-insensitive first 160 characters of the trimmed name and appends a short suffix **only** when two or more entries collide:
  - Cross-provider collisions with unique provider display names: `<Name> (<ProviderName>)` (falling back to `<providerId>` if a provider's display name is blank or shared by multiple colliding providers).
  - Same-provider collisions: `<Name> (<modelId>)`, or `<Name> (<ProviderLabel> / <modelId>)` when a collision bucket spans multiple providers and one provider has multiple entries in the bucket.
- If a generated label still collides after clipping, a numeric prefix keeps it distinct. Updating the shared option record ensures both `configOptions` (`category: "model"`) and compat `models.availableModels` carry identical display names while non-colliding entries remain unchanged.

### 3. Truthful metadata on non-reasoning default routes and honest client-limit diagnostics

- When the active default route has no reasoning efforts, `configOptions` omits `reasoning_effort` (`thought_level`) — we never fabricate a placeholder effort option. `models.availableModels[]._meta` still reports truthful per-model `supportsReasoningEffort` and `reasoningEfforts` for every cataloged route.
- **T3 Code `0.1.15` client limitation**: `advertisedReasoningEffort` (`probe.ts#L77-L104`) requires an active `thought_level` config option in the initial `session/new` response as a template to parse other models' `_meta`. When the default route has no reasoning effort, T3 ignores `_meta` on the first pass and discovers each route's options by calling `set_config_option` across the catalog and restoring the original default. With Decision 1, that discovery loop succeeds cleanly with zero disk residue and without fabricating options.
- **T3 Code `0.1.15` catalog caps**: T3 drops entries past 256 models (except keeping the running model at slot 256) and drops any opaque model ID longer than 128 characters (`probe.ts#L47-L48,L123-L144`). `sessionConfiguration` logs a diagnostic warning via `ctx.logger.warn` with exact counts whenever a catalog exceeds 256 entries or contains encoded route IDs over 128 characters, while preserving all entries and full reversible route IDs without truncation (avoiding cross-route collisions and preserving full catalogs for clients without those caps).

## Verification

- `tests/config-options.spec.ts`: unit coverage for cross-provider, duplicate-provider-name, blank-provider-name, same-provider, and mixed display-name collisions; non-reasoning default route metadata; and `> 256` model / `> 128`-char route ID diagnostic warnings with full reversible ID preservation.
- `tests/t3-compat.spec.ts`: updated probe lazy-materialization assertions (`model` and `reasoning_effort` stage without creating an agent; `permission`/`mode`/`prompt` materialize and preserve staged route + effort) and zero-file check after pipelined probe model + effort switches.
- `tests/t3-p0-model-probe.spec.ts`:
  - In-process bridge tests covering both `t3-code-provider-test` and `t3-code-provider-probe`, switch/switch-back, `cancel`, `closeSession`, EOF/disposal, Harness `resolveCallConfig` negative paths, `$/cancel_request` aborts during `resolveCallConfig`, concurrent `prompt`-vs-config rejection, first real prompt (including image modality check against the staged route), concurrent `set_mode` vs `set_config_option` materialization race, two-probe concurrency isolation, and non-regression for normal `t3-code` sessions.
  - Real built-launcher (`lib/bin.js`) tests with local DeepSeek `/models` and OpenAI-compatible `llm-pi-ai` HTTP stubs: non-reasoning default route (`custom-gateway:plain-b`), duplicate display name (`DeepSeek-V4-Pro` on both official and custom gateways), >128-char route preservation, full T3 discovery loop with `cancel + close` and immediate `stdin` EOF both leaving zero files on disk, and first real `session/prompt` delivering the exact staged `model` and `reasoning_effort` on the wire.
- Per-file V8 coverage on `src/config-options.ts` and the P0-modified sections of `src/index.ts`: 100% statements, branches, functions, and lines with zero new ignore directives.

## Residual Risks

- **T3 Code `0.1.15` client-side limits remain client-owned**:
  - Models whose `encodeModelValue(provider, model)` exceeds 128 characters or whose position exceeds 256 (when not current) are still filtered out by T3 `0.1.15`; our server warns via `ctx.logger.warn` rather than truncating IDs. Note that the default launcher profile does not attach a stderr logger exporter, so `ctx.logger.warn` is surfaced only when a logging exporter is composed.
  - When the default route lacks reasoning efforts, T3 `0.1.15` still performs sequential `set_config_option` discovery switches on a cold cache until T3 relaxes `advertisedReasoningEffort` to not require an active `thought_level` template.
- **Unmaterialized probe + `session/list`**: Because unmaterialized probes never create an `Agent` or write to persistence, they intentionally do not appear in `session/list` until materialized by a real `prompt`, `set_mode`, or `permission` switch.
