# Zed 兼容矩阵

[中文](compatibility.md) | [English](compatibility.en.md)

本矩阵对应 `deepseekharness-acp-interactive 2.0.3`、稳定 ACP v1（同时支持面向 T3 Code `driver: "acpRegistry"` 等客户端的 v2/v1 混合 `initialize` 协商）和 `@agentclientprotocol/sdk 1.4.0`。版本结论以 Zed 发布说明、当前 Zed ACP client 能力声明，以及本仓库真实 NDJSON launcher/连接测试为依据。

| Zed 版本 | 状态 | 能力范围 |
| --- | --- | --- |
| `1.16.x` | 推荐；本机检测 `1.16.3` | message ID、request cancellation、usage、稳定 form elicitation、select/boolean config capability 和 session lifecycle 全部按 ACP v1 协商。 |
| `1.12.x`–`1.15.x` | 支持的最低完整阶段 A 范围 | `1.12.0` 起稳定 elicitation 默认启用；session config 与 boolean toggle 已进入稳定版。建议升级到最新补丁版本。 |
| `0.223.x`–`1.11.x` | 兼容但功能不完整 | 基础 ACP 和 select config 可用；较旧版本可能不声明稳定 elicitation 或 boolean config，插件会隐藏相应可选能力，不做宽松降级。 |
| `< 0.223` | 不支持 | 缺少本插件依赖的完整 session config UI 基线。 |

## 验证范围

- 初始化接受 `protocolVersion >= 1`（包含发送 `info` / `capabilities` 的 v2/v1 混合客户端），统一以 `protocolVersion: 1` 应答，并公布已组合的 `loadSession`、list/resume/close、按光栅 MIME（`image/png`、`image/jpeg`、`image/webp`、`image/gif`）门控的 prompt 图片模态和 MCP HTTP capability；stdio MCP 是稳定 v1 基线。SSE、ACP transport、delete 和 additional directories 不公布或明确拒绝，纯文字模型上的图片 prompt 在写入任何字节前以 `-32602` 快速失败。
- 真实 MCP 测试覆盖 stdio/HTTP 映射（使用 `McpClient.Config` 包装并配置 `closeTimeoutMs: 5000`、`expandTemplates: false`、`toolCallTimeoutMs: 60000`）、路径含空格的可执行文件（`shell: false`）、显式 env 传递（`T3_ACP_MCP_ENDPOINT` / `T3_ACP_MCP_AUTHORIZATION`）、`server/discover -> -32601` 回退至 `initialize`、工具发现与调用、同名跨 session 隔离、new/load/resume、取消、失败回滚、连接 teardown 和子进程退出。
- SDK schema conformance 测试覆盖 message ID、`usage_update`/cost 字段、`model_config`、boolean set 请求、稳定 elicitation extensible union 和 `$/cancel_request`。
- request cancellation 测试通过真实 NDJSON 连接取消一个长 prompt，验证另一个 session 不受影响，两个 session 随后都可继续使用。
- Session 生命周期测试通过两个同时启动、共享 JSONL 真源且各自持有内存 SQLite 派生索引的真实 launcher，验证 close 后可立即跨进程 list/load/resume，且重复 close/restore 不删除历史；同时覆盖 `t3-code-provider-test` / `t3-code-provider-probe`（`mcpServers: []`）探针切换模型和思考档位后关闭不留文件，首次提示、权限预设变更或模式变更时才创建代理。
- 当前没有真实 boolean 领域配置，因此即使 Zed 声明支持也不会显示虚构开关。cost 同样只在 Harness 提供可信累计金额时发送。
- Subagent 覆盖：真实 launcher 在 `read-only` preset 下完成一次真实 `subagent` 委托；内存连接覆盖并行与嵌套委托、子 agent 运行中的 `session/cancel` 与 bridge 释放。每条路径都证明受管异步 activation（`delivery: 'parent'`）在父 turn 树内完成结算（`waitForTreeWork` / `drainDescendants` 静止、`subagent/end` 结算），子 agent 不发起 permission request，`dsh-user-questions` 强制校验 `DELEGATED_CALLER`，结算后不再有更新。Zed 的 ACP client 对 `tool_call_update` 的 content 按替换处理，且只为其原生 agent 保存 `subagent_session_info` meta，因此子 transcript 整体重发，子 agent 身份放在 `_meta.dsh_subagent` 中。

## 固定上游基线

组合的 Harness 包固定在 `0.3.0-rc.5`，`config/upstream-baseline.json` 记录对应的官方 git ref `dsh-v0.3.0-rc.5`，`npm run test:harness` 从该 ref 提取 spec。

在 `0.1.2-rc.1`，官方 `@deepseek-ai/dsh-acp` transport 向本服务器的设计大幅收敛：新增了 `session/list`、`session/resume`、`session/close`、`session/set_config_option`、按会话组合 MCP 和 `usage_update`。后续基线（0.1.5 至 0.3.0-rc.5）没有再移动这层外部协议面：官方包仍固定 ACP SDK `1.4.0`，发布的仍是同样十一个 spec 文件，也仍是 automation-only transport，因此本面向编辑器的服务器仍然公布严格更多的能力：`session/load`、slash 命令与 skill、带 diff 和终端内容的工具自有展示卡片、form elicitation、权限配置和终端认证。

`0.2.0-rc.1` 移动的是底下的运行时：一等公民 `role: 'tool'` `ToolResultMessage` 取代嵌入 user 消息的 `tool-result` content block，profile 拥有的实时配置补丁取代全局 `settings.yaml`，shell 执行收敛至 `execute()` 并支持超时任务自动晋升为后台 job，以及迁移至 `@modelcontextprotocol/client`（MCP SDK 2.0）并启用自动版本协商；`0.2.0-rc.2` 则是同线的补丁级预发布。见 [Upstream 0.2.0-rc.1 Baseline Agent Note](agent-notes/2026-09-28-upstream-0.2.0-rc.1-baseline.md) 与 [Upstream 0.2.0-rc.2 Baseline Agent Note](agent-notes/2026-09-29-upstream-0.2.0-rc.2-baseline.md)。

`0.2.2-rc.5` 进一步更新了运行时契约与精选组合：上游删除 `dsh-invariants`（本仓库移除 `src/invariant.ts` 与 `*/invariant` 行），新增 `dsh-working-directory`（同步从 `system-prompt` 移除 `{{cwd}}`）与 `dsh-tool-executor-native`，将 `ModelSelectionRef` 替换为按 step 生效的 `agent.model`（`installModelSelection` / `current()` / `select()`），将 `dsh-subagent` / `dsh-tool-subagent` 切换为异步受管 activation（`waitForTreeWork` / `drainDescendants` / `interrupt`，以 `origin === 'subagent'` 排除子会话，`dsh-user-questions` 强制 `DELEGATED_CALLER`，移除 `enableRunInBackground` 与 `toolFilter`），把 `session-title-first-prompt-llm` 的 `maxOutputTokens` 提高到 `4096`，并使 `llm-deepseek` 默认使用 `DEFAULT_MODELS` 与 `/models` 实时目录。见 [Upstream 0.2.2-rc.5 & T3 Compatibility Agent Note](agent-notes/2026-11-19-upstream-0.2.2-rc.5-and-t3-compat.md)。

`0.3.0-rc.1` 升级了底层 Cordis `4.2.0` / Schemastery `3.20.0` 及核心插件契约：将 `dsh-session` 拆分为纯定义库 + `@deepseek-ai/dsh-session-store` + `@deepseek-ai/dsh-session-data-persisted`（探针会话通过 `ArraySessionData` 构造并传给 `ctx.sessions.prepare(data, { mode: 'create' })`），以可组合根工具注册表 `@deepseek-ai/dsh-tool-registry-native` 替换已删除的 `dsh-tool-executor-native`（并将 `tools.definitions()` / `schemas()` 收敛为 `tools.getAll()`），新增 `@deepseek-ai/dsh-deepseek-auth` 与 `@deepseek-ai/dsh-working-directory-context`，移除 `agent-loop` 声明式 `agents` 配置，启用 `tool-fs` 默认的 `apply_patch`，并将 `SessionHeader.cwd` 通过 `ctx.get('fs')` 规范化。见 [Upstream 0.3.0-rc.1 Baseline Agent Note](agent-notes/2026-12-12-upstream-0.3.0-rc.1-baseline.md)。

`0.3.0-rc.5` 无需修改本仓库源码。官方 11 个 spec、官方 harness 与共享的 MCP client 测试夹具均与 rc.1 逐字节相同。组合包的变化涉及 bash 与 pwsh 的参数处理、转入后台任务的显示，以及弃用 `agents` 配置时的警告。见 [Upstream 0.3.0-rc.5 and T3 Code 0.1.17 Agent Note](agent-notes/2026-12-23-upstream-0.3.0-rc.5-and-t3-0.1.17.md)。

这个差异决定了只有 `config/upstream-baseline.json` 中标记为 aligned 的 spec 会原样运行（`codec.spec.ts` 在 `0.2.0-rc.2..0.3.0-rc.5` 期间仍逐字节相同）。其余逐个记录为两类显式分歧：

- `composition` — 官方 `tests/harness.ts` 未组合 `commands`、`skills`、`sessionQuery`，而本服务器为了提供 slash 命令、skill 和 `session/load` 对这三个服务声明了 inject。在该 harness 下本插件 fiber 永不激活，因此这些 spec 无法在此执行；每一项都由本仓库自有的对应套件覆盖。
- `internal-api` — spec 引用官方私有模块名，或 `0.1.2-rc.1` 重构新引入的模块（`src/model-control.ts`、`src/updates.ts`，其中 `0.2.2-rc.5` 将 `model-control.ts` 更新为操作 `agent.model` 的 `AgentModel`）。对应的协议行为在本仓库以自有的模块划分存在。

记录分歧是经过评审的结论，而不是跳过：当固定 ref 新增、移除或重命名 spec 时门会失败，且禁止为了保持绿色而重新分类。

Zed 的稳定版发布记录见其[发布页](https://zed.dev/releases/stable)，当前 ACP client 的能力声明见 [Zed ACP 实现](https://github.com/zed-industries/zed/blob/main/crates/agent_servers/src/acp.rs)。
