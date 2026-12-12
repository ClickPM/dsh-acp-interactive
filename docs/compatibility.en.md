# Zed Compatibility Matrix

[中文](compatibility.md) | [English](compatibility.en.md)

This matrix applies to `deepseekharness-acp-interactive 2.0.0`, stable ACP v1 (with hybrid v2/v1 `initialize` support for clients such as T3 Code `driver: "acpRegistry"`), and `@agentclientprotocol/sdk 1.4.0`. Results are based on Zed release notes, the current Zed ACP client capability declaration, and this repository's real NDJSON launcher/connection tests.

| Zed version | Status | Capability scope |
| --- | --- | --- |
| `1.16.x` | Recommended; `1.16.3` detected locally | Message IDs, request cancellation, usage, stable form elicitation, select/boolean config capability, and session lifecycle are negotiated through ACP v1. |
| `1.12.x`–`1.15.x` | Minimum supported range for complete Stage A behavior | Stable elicitation is enabled by default from `1.12.0`; session config and boolean toggles had already reached stable releases. Upgrade to the newest patch release. |
| `0.223.x`–`1.11.x` | Compatible with reduced features | Core ACP and select config work. Older clients may omit stable elicitation or boolean-config capabilities, so the bridge hides those optional paths rather than using a permissive fallback. |
| `< 0.223` | Unsupported | These releases lack the complete session-config UI baseline required by this plugin. |

## Verification scope

- Initialization accepts `protocolVersion >= 1` (including hybrid v2/v1 clients sending `info` / `capabilities`), responds with `protocolVersion: 1`, and advertises composed load/list/resume/close, raster-gated image prompt modalities (`image/png`, `image/jpeg`, `image/webp`, `image/gif`), and the MCP HTTP capability; stdio MCP is part of the stable-v1 baseline. SSE, ACP transport, delete, and additional directories remain unadvertised or explicitly rejected, and image prompts on text-only models fail closed with `-32602` before saving bytes.
- Real MCP tests cover stdio/HTTP mapping (wrapped in `McpClient.Config` with `closeTimeoutMs: 5000`, `expandTemplates: false`, `toolCallTimeoutMs: 60000`), executable paths with spaces (`shell: false`), explicit env propagation (`T3_ACP_MCP_ENDPOINT` / `T3_ACP_MCP_AUTHORIZATION`), `server/discover -> -32601` fallback to `initialize`, tool discovery and invocation, same-name cross-session isolation, new/load/resume, cancellation, failure rollback, connection teardown, and child-process exit.
- SDK schema-conformance tests cover message IDs, `usage_update`/cost fields, `model_config`, boolean set requests, the stable elicitation extensible union, and `$/cancel_request`.
- Request-cancellation tests cancel one long prompt over a real NDJSON connection, prove that another session is unaffected, and then reuse both sessions.
- Session-lifecycle coverage runs two real launchers concurrently with one shared JSONL source and separate in-memory SQLite derived indexes, proving immediate cross-process list/load/resume after close and non-destructive repeated close/restore, plus zero-disk-residue ephemeral probes for `t3-code-provider-test` / `t3-code-provider-probe` (`mcpServers: []`) even after model and reasoning changes. The first prompt, permission preset change, or mode change creates the agent.
- The current composition has no real boolean domain option, so it displays no invented toggle even when Zed advertises support. Cost is likewise sent only when Harness supplies a trustworthy cumulative amount.
- Subagent coverage drives the built launcher under the `read-only` preset through one real `subagent` delegation and, over in-memory connections, parallel and nested delegations, `session/cancel`, and bridge disposal while a child is running. Each proves the async managed activation (`delivery: 'parent'`) settles inside the parent turn tree (`waitForTreeWork` / `drainDescendants` quiescence, `subagent/end` settlement) with no child permission request, `DELEGATED_CALLER` protection in `dsh-user-questions`, and no update after settlement. Zed's ACP client replaces card content on `tool_call_update` and stores a `subagent_session_info` meta only for its native agent, so the child transcript is resent whole and the child identity travels in `_meta.dsh_subagent`.

## Pinned upstream baseline

The composed Harness packages are pinned to `0.2.2-rc.5`, and `config/upstream-baseline.json` records the matching official git ref `dsh-v0.2.2-rc.5` that `npm run test:harness` extracts its specs from.

At `0.1.2-rc.1` the official `@deepseek-ai/dsh-acp` transport converged on much of this server's design — it gained `session/list`, `session/resume`, `session/close`, `session/set_config_option`, per-session MCP composition, and `usage_update`. Subsequent baselines (0.1.5 through 0.2.2-rc.5) leave that protocol surface where it was: the official package still pins ACP SDK `1.4.0`, publishes the same twelve spec files, and remains an automation-only transport, so this editor-facing server still advertises strictly more: `session/load`, slash commands and skills, tool-owned presentation cards with diffs and terminal content, form elicitation, permission configuration, and terminal authentication.

What moved at `0.2.0-rc.1` is the runtime underneath: first-class `role: 'tool'` `ToolResultMessage` replacing user-embedded `tool-result` content blocks, profile-owned live configuration replacing global `settings.yaml`, shell execution converging on `execute()` with timeout promotion to jobs, and `@modelcontextprotocol/client` (MCP SDK 2.0) with auto version negotiation. `0.2.0-rc.2` remained a patch-level prerelease on that line. See the [Upstream 0.2.0-rc.1 Baseline Agent Note](agent-notes/2026-09-28-upstream-0.2.0-rc.1-baseline.md) and [Upstream 0.2.0-rc.2 Baseline Agent Note](agent-notes/2026-09-29-upstream-0.2.0-rc.2-baseline.md).

`0.2.2-rc.5` updates both runtime contracts and the curated profile: upstream removed `dsh-invariants` (`src/invariant.ts` and `*/invariant` rows removed), added `dsh-working-directory` (removing `{{cwd}}` from `system-prompt`) and `dsh-tool-executor-native`, replaced `ModelSelectionRef` with per-step `agent.model` (`installModelSelection` / `current()` / `select()`), switched `dsh-subagent` / `dsh-tool-subagent` to async managed activations (`waitForTreeWork` / `drainDescendants` / `interrupt`, `origin === 'subagent'` exclusion, `DELEGATED_CALLER` in `dsh-user-questions`, `enableRunInBackground` and `toolFilter` removed), raised `session-title-first-prompt-llm` `maxOutputTokens` to `4096`, and switched `llm-deepseek` to `DEFAULT_MODELS` and live `/models` listing. See the [Upstream 0.2.2-rc.5 & T3 Compatibility Agent Note](agent-notes/2026-11-19-upstream-0.2.2-rc.5-and-t3-compat.md).

That difference is why only the specs classified as aligned in `config/upstream-baseline.json` run verbatim (`codec.spec.ts` remains byte-identical across `0.2.0-rc.2..0.2.2-rc.5`). The rest are recorded as explicit divergences of two kinds:

- `composition` — the official `tests/harness.ts` composes neither `commands`, `skills`, nor `sessionQuery`, which this server injects to serve slash commands, skills, and `session/load`. Its plugin fiber never activates in that harness, so those specs cannot execute here. Each is covered by this repository's own equivalent suite.
- `internal-api` — the spec imports official private module names or modules introduced by the `0.1.2-rc.1` refactor (`src/model-control.ts`, `src/updates.ts`, updated at `0.2.2-rc.5` for `AgentModel` over `agent.model`). The protocol behavior exists here under this repository's own decomposition.

A recorded divergence is a reviewed statement, not a skip: the gate fails whenever the pinned ref adds, removes, or renames a spec, and reclassifying a spec purely to keep the gate green is prohibited.

See Zed's [stable release notes](https://zed.dev/releases/stable) and its current [ACP client implementation](https://github.com/zed-industries/zed/blob/main/crates/agent_servers/src/acp.rs).
