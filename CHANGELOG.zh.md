# 更新日志

[dsh-acp-interactive](README.zh.md) 的版本说明。English: [CHANGELOG.md](CHANGELOG.md).

## 2.1.0

`2.1.0` 将组合的 DeepSeek Harness 基线从 `0.3.0-rc.5` 升级到 `0.4.0-rc.1`（同步升级 Cordis `4.3.0`、Schemastery `3.21.0` 与 `pi-ai` `1.11.0`），并适配 T3 Code `0.1.18` 的按轮次 prompt token 用量上报。ACP SDK 保持 `1.4.0`。

- **Harness `0.4.0-rc.1`**：
  - 将所有 `@deepseek-ai/dsh-*` 依赖升级至 `^0.4.0-rc.1`，同步升级 Cordis `4.3.0` 与 Schemastery `3.21.0`，并补齐 `dsh-session-title-llm` 运行时依赖 `@deepseek-ai/dsh-auxiliary-model`（默认保持主模型回退）。
  - 兼容性基线 `config/upstream-baseline.json` 固定到 `dsh-v0.4.0-rc.1`，`codec.spec.ts` 保持 aligned 并全部通过。
  - 在 `src/index.ts` 增加 admission 后显式取消守卫，确保在 `admitPrompt` 阶段取消且正常 resolve 时不再继续派发 `agent.followup()`。
- **T3 Code `0.1.18` 按轮次 `PromptResponse.usage`**：
  - 在每个实时 turn 中按已提交的 `assistant/message` step 累加 `inputTokens`、`outputTokens`、`totalTokens` 及可选 `cachedReadTokens`、`cachedWriteTokens`、`thoughtTokens`，并在 `PromptResponse.usage` 中返回（无 step 上报时省略，历史回放不累加）。

**升级**：安装 `deepseekharness-acp-interactive@2.1.0` 后重启 agent。DSH Clawd 主题未变，可直接用于 T3 Code `0.1.18`。详见 [Upstream 0.4.0-rc.1 and T3 Code 0.1.18 Agent Note](docs/agent-notes/2026-12-26-upstream-0.4.0-rc.1-and-t3-0.1.18.md)。

## 2.0.3

`2.0.3` 将组合的 DeepSeek Harness 基线从 `0.3.0-rc.1` 升级到最新 rc `0.3.0-rc.5`，Cordis 升至 `4.2.1`，Schemastery 升至 `3.20.1`，并适配 T3 Code `0.1.17` 的命令行显示和计划卡片。ACP SDK 保持 `1.4.0`。

- **Harness `0.3.0-rc.5`**：无需修改源码。兼容性基线固定到 `dsh-v0.3.0-rc.5`，其 11 个官方 ACP spec 与 rc.1 逐字节相同。编辑器配置仍组合 64 个插件。
- **T3 命令行**：仅对 T3 客户端生效：
  - shell 调用以 `{ command, description }` 发送 `rawInput`；
  - 结果以 `{ output, exitCode }` 发送 `rawOutput`；
  - 结果文本去掉 console 代码块标记。

  T3 因此能显示真实命令、描述、退出状态和纯文本输出，不再显示 `Tool`、标题片段或带代码块标记的文本。Zed 的输出保持不变。
- **T3 计划卡片**：客户端声明支持 `plan` 更新时，`exit_plan_mode` 发起的计划评审会先以 T3 计划卡片展示计划，作答、关闭或取消后移除卡片。卡片只用于界面，不写入会话日志，也不进入模型上下文。
- **未适配**：T3 的下一句提示建议需要 Harness 提供生成能力，目前没有已发布的插件提供。

**升级**：安装 `deepseekharness-acp-interactive@2.0.3` 后重启 agent。DSH Clawd 主题未变，可直接用于 T3 Code `0.1.17`。详见 [Upstream 0.3.0-rc.5 and T3 Code 0.1.17 Agent Note](docs/agent-notes/2026-12-23-upstream-0.3.0-rc.5-and-t3-0.1.17.md)。

## 2.0.2

`2.0.2` 新增一键注册到 T3 Code 的安装命令（`dsh-acp-interactive install-t3`），并将 T3 Code 的模型名称展示与 Pi 对齐：直接原样透传各 provider 的原始 `model.name`，不再附加消歧后缀。组合的 DeepSeek Harness 基线保持在 `0.3.0-rc.1`，ACP SDK 保持 `1.4.0`。

- **T3 Code 一键安装命令（`dsh-acp-interactive install-t3` / `--install-t3`）**：
  - 自动检测本机是否已安装 T3 Code（检查 `$T3CODE_HOME`、T3 CLI shim 与桌面应用路径）；若未安装则明确提示并直接返回非零状态，不创建任何目录或文件。
  - 按平台自动解析正确的本地启动命令（macOS/Linux 使用稳定可执行路径；Windows 使用 `node.exe` + `lib/bin.js`；从临时 `npx` 缓存执行时给出全局安装提示），原子更新 `$T3CODE_HOME/userdata/settings.json` 中的 `providerInstances["dsh-acp-interactive"]`，保留其他提供商设置、已有自定义字段与当前主题不变。
  - 支持 `--t3-home`/`--base-dir`、`--instance-id`、`--name` 与 `--help`/`-h`，所有提示输出至 `stderr`，严格保持 `stdout` 仅用于 ACP JSON-RPC 帧。
- **T3 Code 原样透传模型显示名**：
  - 移除 `src/config-options.ts` 中的 `disambiguateModelNames` 及相关辅助逻辑，使 `configOptions`（`category: "model"`）与 compat `models.availableModels` 在同 provider 和跨 provider 重名场景下均原样保留模型原始 `name`，与 Pi 展示风格一致，避免与 T3 Code 旁注的 modelId 信息冗余。
  - 保留可逆路由 ID 编码（`encodeModelValue` / `decodeModelValue`），确保同名模型仍可按唯一路由 ID 独立切换；保留面向 T3 的目录上限诊断告警（`warnClientCatalogLimits`，超过 256 个模型或 128 字符路由 ID 时记录告警）。
  - 清理 `sessionConfigOptions` 不再需要的 `t3Client` 参数，并补充单元测试与真实 built launcher 回归验证（`tests/config-options.spec.ts`、`tests/t3-p0-model-probe.spec.ts`、`tests/t3-install.spec.ts`）。

**升级提示**　安装 `deepseekharness-acp-interactive@2.0.2` 后重启代理；首次接入 T3 Code 可直接运行 `dsh-acp-interactive install-t3`。详见 [模型名称透传记录](docs/agent-notes/2026-12-13-t3-raw-model-names.md) 与 [T3 一键安装记录](docs/agent-notes/2026-12-13-t3-one-click-install.md)。

## 2.0.1

`2.0.1` 将组合的 DeepSeek Harness 基线从 `0.2.2-rc.5` 升级至 `0.3.0-rc.1`（同步升级 Cordis `4.2.0` 与 Schemastery `3.20.0`），并同步更新内置 **DSH Clawd** 主题以适配 T3 Code `0.1.16` 的模型选择器 DOM 变更。公布的 ACP 能力面继续保持 `@agentclientprotocol/sdk` `1.4.0`。

- **DeepSeek Harness `0.3.0-rc.1` 组合与运行时适配**：
  - 跟进 `dsh-session` 拆分，将运行时切换至 `@deepseek-ai/dsh-session-store` + `@deepseek-ai/dsh-session-data-persisted`，并通过内存态 `ArraySessionData` 传入 `ctx.sessions.prepare(data, { mode: 'create' })`，保持 T3 无 MCP 探针零落盘。
  - 以可组合工具注册表 `@deepseek-ai/dsh-tool-registry-native` 替换已删除的 `@deepseek-ai/dsh-tool-executor-native`，并将 `src/mcp.ts` 从 `tools.definitions()` 迁移至 `tools.getAll()`。
  - 新增组合 `@deepseek-ai/dsh-deepseek-auth`（上游 DeepSeek 官方 API provider 显示名更新为 `DeepSeek API`）与 `@deepseek-ai/dsh-working-directory-context`（`working-directory:current`）；移除已废弃的 `agent-loop` `agents: []` 配置与 `tool-fs` `applyPatch: false` 覆盖（默认启用 `apply_patch`）；按上游契约通过 `ctx.get('fs')` 规范化 `SessionHeader.cwd`，并在 `list`/`load`/`resume` 中兼容符号链接别名。
  - 更新 `config/editor-profile.json`（`64` 个组合插件、`7` 项已评审能力），并将 `config/upstream-baseline.json` 固定基线推进至 `dsh-v0.3.0-rc.1`。
- **内置 DSH Clawd 主题适配 T3 Code `0.1.16`**（同步自 [SunkenInTime/t3-themes#273](https://github.com/SunkenInTime/t3-themes/pull/273)）：
  - 修复 T3 `0.1.16` 在 `[data-model-picker-sidebar]` 内新增「添加 Provider（`+`）」容器后导致的顶部横向图标栏塌陷：将侧栏改为横向排列，固定右侧 `38×38px` `+` 按钮槽位与细分割线，并将收藏星标分隔线改为竖向细线。
  - 修正外层弹窗选择器以适配 T3 `0.1.16` 的 `[data-slot="popover-viewport"]` 包裹层并改为 `width: 100%` 消除溢出，同时保持独立模型选择器不受影响，保留仅匹配 `dsh-acp-interactive` 的鲸鱼图标作用域。

**升级提示**　安装 `deepseekharness-acp-interactive@2.0.1` 后重启代理。若在 T3 Code `0.1.16` 使用 **DSH Clawd** 主题，请在 **Settings → Themes** 重新导入新版 `dsh-clawd.json`。详见 [Upstream 0.3.0-rc.1 Baseline Agent Note](docs/agent-notes/2026-12-12-upstream-0.3.0-rc.1-baseline.md)。

## 2.0.0

**DeepSeek Harness · T3 Code 特别适配版**。T3 Code 成为首要客户端。npm 包名、启动命令、数据目录和 ACP v1 兼容性保持不变。继续使用 DeepSeek Harness `0.2.2-rc.5` 和 ACP SDK `1.4.0`。

- 随 npm 包和 GitHub Release 提供 **DSH Clawd** 明暗主题与粒子动效。导入后，鲸鱼图标只替换模型选择器中 `dsh-acp-interactive` 实例的通用 ACP 图标。
- 区分同名模型，按模型提供思考档位。无 MCP 的 T3 探针切换模型和档位后关闭不留空会话，首次正式请求使用所选配置。
- T3 的单选卡片支持直接填写其他答案。评审计划后同步模式，权限策略保持独立。Skills 列表中的 `$name` 在当前目录和会话中校验后转为 Harness 的 `/name`。
- 隔离同一会话中的多个 MCP 服务，在工具卡片上标记可验证的来源。取消父任务时等待后代任务结束，压缩后刷新上下文用量，缩短 T3 长日志预览并保留完整工具记录。

**升级提示**　安装 `deepseekharness-acp-interactive@2.0.0` 后重启代理。T3 会把独立的 `$name` 识别为技能调用，字面示例请使用行内代码。主题需要在 T3 的 **Settings → Themes** 中手动导入。

## 1.5.1

`1.5.1` 修复用户补丁插件与本地凭据的启动就绪竞态，并补充按模型粒度的思考档位元数据与同名 MCP 遮蔽。组合的 DeepSeek Harness 基线保持在 `0.2.2-rc.5`，ACP SDK 保持 `1.4.0`。

- **用户补丁 MCP 启动就绪门闩**：非探针 `session/new`、`session/load`、`session/resume` 以及探针惰性物化在创建 agent 前会等待初始 Cordis Loader 启动完成（`src/startup.ts`，默认上限 `startupReadyTimeoutMs: 10000ms`，支持按请求取消），保证首轮即稳定可见 `$DSH_HOME/cordis.patch.yml` 中 `- insert:` 挂载的 `@deepseek-ai/dsh-mcp-client` 工具（会话与进程内 `spawn`/`fork` subagent 均自动继承），同时保持 `initialize` 与未物化 T3 探针快速返回。
- **同名根级／会话级 MCP 遮蔽**：当客户端在某个 session 中显式传入与根级补丁同名的 `serverName` 时，`installGlobalMcpShadow` 会按 `mcp__<serverName>__` 动态遮蔽继承的根级工具（随 `tools/change` 更新）并转发 `systemPrompt` 遮蔽根级 `mcp:<serverName>` 指令，且不影响其他 session。
- **提前挂载启动器退出处理**：`src/bin.ts` 改为在 `boot()` 的宿主准备回调中即注册 `SIGINT`、`SIGTERM` 与 `finished(process.stdin)`，即使远端可选 MCP 仍在连接中，关闭 `stdin` 也能立即销毁宿主并干净退出。
- **凭据就绪屏障与 T3 每模型思考档位元数据**：`waitForCredentialsReady` 确保紧跟 `initialize` 发送的 `session/new` 与 `configOptions` 等待 `dsh-credentials-local` 加载完成再构建多 provider 目录；`sessionConfiguration` 在 `session/new`、`session/load`、`session/resume` 中同步输出各模型的兼容思考档位元数据（`models.availableModels[]._meta`）。

详见 [User-Patched MCP Startup Readiness Agent Note](docs/agent-notes/2026-12-06-user-patch-mcp-startup-readiness.md) 与 [Upstream 0.2.2-rc.5 & T3 Compatibility Agent Note](docs/agent-notes/2026-11-19-upstream-0.2.2-rc.5-and-t3-compat.md)。

## 1.5.0

`1.5.0` 将组合的 DeepSeek Harness 基线从 `0.2.0-rc.2` 升级至 `0.2.2-rc.5`，并解决与 T3 Code（`driver: "acpRegistry"`）集成时发现的四项兼容问题。公布的 ACP 能力面仍基于 `@agentclientprotocol/sdk` `1.4.0`。

上游 `0.2.2-rc.5` 基线升级要点：
- **组合与配置对齐**：移除上游已删除的 `@deepseek-ai/dsh-invariants`、`*/invariant` 配置行与 `src/invariant.ts`；新增 `@deepseek-ai/dsh-working-directory`（同步从 `system-prompt` 移除已废弃的 `{{cwd}}` 变量）与 `@deepseek-ai/dsh-tool-executor-native`；将 `session-title-first-prompt-llm` 的 `maxOutputTokens` 提高到 `4096`（`timeoutMs: 60000`）；移除 `llm-deepseek` 的静态 `models:` 覆盖以跟随上游 `DEFAULT_MODELS`（`deepseek-flash` `[text, image]`、`deepseek-v4-pro` `[text]`）及 `/models` 实时目录；同步更新 `config/editor-profile.json`（`61` 个组合插件、`7` 项已评审能力）与 `config/upstream-baseline.json`（`dsh-v0.2.2-rc.5`，`codec.spec.ts` 保持一致并通过）。
- **按 step 生效的模型选择（`agent.model`）**：使用 `installModelSelection(agentCtx)` 与 `agent.model.current()` / `agent.model.select()` 替代被移除的 `ModelSelectionRef`，模型与 reasoning 切换从下一个 model step 起生效。
- **受管 subagent activation 与树静止**：以 `subagents.waitForTreeWork` 和 `subagents.drainDescendants` 取代 `drainContinuableDescendants`（用户 `session/cancel` 时发送非破坏性 `subagents.interrupt`）；更新 `agent/error`、`agent/status` 与 `turn/start` 状态复位处理；从 `tool-subagent` 移除已废弃的 `enableRunInBackground` 与 `toolFilter`；更新 `SubagentTracker` / `SubagentCard`，在 `subagent/end` 之前保持父卡片为 `in_progress` 并持续折叠子事件（支持 `subagent/descriptor` 回退与 start 后的 `subagent/catalog` v3 更新）；将 `isDelegatedSession` 收窄为 `header.origin === 'subagent'`，并配合 `dsh-user-questions` 的 `DELEGATED_CALLER` 校验。
- **MCP 配置规范化**：在 `src/mcp.ts` 中使用 `McpClient.Config` 包装 stdio 与 Streamable HTTP 配置（默认 `closeTimeoutMs: 5000`、`expandTemplates: false`、`toolCallTimeoutMs: 60000`、`failOnStartupError: true`），同时保留零原型 `env` 与 `headers` 字典。

T3 Code 兼容性修复：
- **v2/v1 混合 `initialize` 协商**：接受 `protocolVersion >= 1` 与 v2 的 `info` / `capabilities` 字段回退（`clientCapabilities ?? capabilities`、`clientInfo?.name ?? info?.name`），避免 `.strict()` 拒绝，并统一返回 `protocolVersion: 1`。
- **含空格路径 stdio MCP bridge 支持**：通过 `shell: false` 直接启动含空格可执行路径、完整保留显式 `env`（如 `T3_ACP_MCP_ENDPOINT` 与 `T3_ACP_MCP_AUTHORIZATION`），并兼容 MCP SDK `2.2.0` 的 `server/discover -> -32601` 自动回退至 `initialize`。
- **零磁盘残留临时探针会话**：对 `t3-code-provider-test` / `t3-code-provider-probe`（且 `mcpServers: []`）改用 `ctx.sessions.prepare` 而非 `agents.create()`，照常提供 `configOptions`、`modes` 与 `available_commands_update`，在探针退出后于 `$DSH_HOME/acp-sessions` 下不留任何文件；仅当实际调用 `prompt`、`setSessionConfigOption` 或 `setSessionMode` 时才惰性创建 `Agent`。
- **严格光栅图片准入校验**：`imagePromptEnabled` 要求挂载支持光栅图片 MIME 类型（`image/png`、`image/jpeg`、`image/webp`、`image/gif`）的 attachment store，并在持久化图片字节之前对纯文字模型返回 `-32602`。

详见 [Upstream 0.2.2-rc.5 & T3 Compatibility Agent Note](docs/agent-notes/2026-11-19-upstream-0.2.2-rc.5-and-t3-compat.md)。

## 1.4.1

`1.4.1` 将组合的 DeepSeek Harness 基线从 `0.2.0-rc.1` 升级至 `0.2.0-rc.2`，并修正 DeepSeek 官方模型目录。公布的 ACP 能力面仍基于 `@agentclientprotocol/sdk` `1.4.0`，运行时源码零改动：`rc.2` 是同一产品线的补丁级预发布，发布仅比 `rc.1` 晚约 21 小时。

- **基线是主动移动的**：`package.json` 声明的是 `^0.2.0-rc.1`，因此新装本就解析到 `0.2.0-rc.2`，而 lockfile 与兼容性门禁仍在 `0.2.0-rc.1` 上作报告。现在依赖范围、`package-lock.json` 与 `config/upstream-baseline.json` 统一为 `0.2.0-rc.2`。由于每个 `rc.2` 包都以精确 `peerDependencies` 固定同版兄弟包，升级依赖树必须重新解析而不能增量安装。
- **无需运行时适配**：十二个官方 ACP spec 与 `rc.1` 逐字节相同，session format 仍止于 `session-format-v3-to-v4`，`check:profile` 审计的 preset patch 文件未变，`app-boot` 的补丁语义也未改动。组合范围内只有 `llm-pi-ai` 有源码改动（catalog 与 replay）。
- **修正 DeepSeek 官方模型目录**：`llm-deepseek` 行现在只公布服务实际提供的两个模型——`deepseek-flash`（DeepSeek V4.1 Flash，支持图片）与 `deepseek-v4-pro`，不再包含已停用的 `deepseek-v4-flash-vision-exp` 多模态内测版。用户 patch 层仍为 `$DSH_HOME/cordis.patch.yml`，其 route 不受影响。

详见 [Upstream 0.2.0-rc.2 Baseline Agent Note](docs/agent-notes/2026-09-29-upstream-0.2.0-rc.2-baseline.md)。

## 1.4.0

`1.4.0` 将组合的 DeepSeek Harness 基线从 `0.1.5-rc.3` 升级至 `0.2.0-rc.1`。公布的 ACP 能力面仍基于 `@agentclientprotocol/sdk` `1.4.0`。

适配 0.2.0-rc.1 运行时的核心调整：
- **一等公民 ToolResultMessage**：工具结果从原先嵌入 user 消息的 `tool-result` content block 重构为顶层的 `role: 'tool'` 消息（`ToolResultMessage`）。事件投影与历史回放校验改为直接从消息提取 `toolCallId`、`isError` 与输出 `content`。
- **Profile 声明式实时配置**：因上游删除了全局 `settings.yaml` 与 `@deepseek-ai/dsh-settings-file`，独立启动器改为支持从 `$DSH_HOME/cordis.patch.yml` 加载用户配置补丁，并无缝兼容自动迁移旧版 `$DSH_HOME/settings.yaml`；将官方插件入口更新为 `@deepseek-ai/dsh-llm-deepseek-api-key`。
- **Shell 执行收敛至 `execute()`**：跟进上游对 `ctx.shell.run()` 的废弃，全面收敛至 `ctx.shell.execute()` 并支持超时任务自动晋升为后台 job。
- **MCP Client 2.0**：`@deepseek-ai/dsh-mcp-client@0.2.0-rc.1` 迁移至 `@modelcontextprotocol/client`（MCP SDK 2.0）并启用自动版本协商（`server/discover`）。
- **Editor Profile 对账更新**：预设参照文件更新为 `packages/bundle/web-app/presets/standard.patch.yml`，并将暂缓审查的 workflow 伴生包调整为 `dsh-workflow-ptc`。

详见 [Upstream 0.2.0-rc.1 Baseline Agent Note](docs/agent-notes/2026-09-28-upstream-0.2.0-rc.1-baseline.md)。

## 1.3.2

`1.3.2` 把 JSONL session 的默认根目录从 `./.sessions`（启动时按 server 进程的工作目录解析）改为 dsh home（`$DSH_HOME`，未设置时为当前用户默认的 `.dsh` 目录）下的 `acp-sessions`。根目录之下本来就按各 session 自己的 cwd 分目录，进程工作目录只决定了一个进程能看到哪些 session：客户端用同一个 server 进程服务多个工作区、或换到另一个工作区重启 server 后，就再也列不出、载不回它自己写过的 session，而且每个启动目录都会多出一个 `.sessions` 文件夹。`DSH_ACP_SESSIONS_ROOT` 仍可覆盖根目录，空值现在视为未设置。

已有的 session 不会被搬动。想继续用旧位置，把 `DSH_ACP_SESSIONS_ROOT` 设为它；想把旧历史带过来，把旧 `.sessions` 下的项目目录移到新根目录下即可，根目录之下的布局没有变化。见 [Home Sessions Root Agent Note](docs/agent-notes/2026-09-24-home-sessions-root.md)。

## 1.3.1

`1.3.1` 将组合的 DeepSeek Harness 基线从 `0.1.5-rc.1` 提升至 `0.1.5-rc.3`。公布的 ACP 能力面与运行时行为保持完全一致：ACP SDK 仍固定在 `1.4.0`，且官方发布的全部 12 个 ACP spec 与 `0.1.5-rc.1` 逐字节相同。

上游在 `0.1.5-rc.1` 至 `0.1.5-rc.3` 之间的变更集中于 Web 交付物交互、反馈对话框细节优化以及 monorepo 内部 vendor 依赖的规范化锁定（如 schemastery 与 cordis 从 `workspace:^` 锁定为 `workspace:*`）。底层 Agent Loop、Session v3 耐久持久化、工具、子 agent 及系统提示词引擎均无破坏性变更或行为漂移。见 [Upstream 0.1.5-rc.3 Baseline Agent Note](docs/agent-notes/2026-09-10-upstream-0.1.5-rc.3-baseline.md)。

## 1.3.0

`1.3.0` 加入进程内 subagent。组合 profile 现在装配已发布的 `@deepseek-ai/dsh-subagent` 注册表、`spawn` 与 `fork` 两个 backend，以及 `subagent`、`subagent_fork` 两个委托工具：模型把一个独立任务或需要沿用本对话的任务委托出去，并以工具结果收到子 agent 的最终回答，语义与上游完全一致。在 Zed 中，一次委托就是一张工具卡片：子 agent 发布后卡片以委托的 description 作为标题，运行期间子 agent 自己的工具调用、回复、嵌套委托与结算折叠为卡片内有界的 transcript，父 agent 自己的工具结果结算卡片，transcript 保留在结果之前。卡片的 `_meta.dsh_subagent` 记录子 session id，可据此在 sessions 根目录下找到它的日志。

每次委托都在父 turn 内前台等待，因此 `session/cancel`、`session/close` 与连接拆卸都会先停掉子 agent，父 agent 才报告空闲；被取消的委托以失败卡片结算，transcript 以 `Subagent aborted` 结尾，调用结算后不再有任何子事件到达卡片。子 agent 继承父 session 的 sandbox mode，approval 固定为 `never`，并移除 `ask_user_question`，因此子 agent 不会发起 ACP permission request 或提问；升级路径仍归父 agent。子 session 不是编辑器会话：`session/list` 不列出它们，`session/load` 与 `session/resume` 明确拒绝。后台 job、continuable child 与进程外 backend 继续暂缓。见 [In-Process Subagents Agent Note](docs/agent-notes/2026-09-10-in-process-subagents.md)。

## 1.2.0

`1.2.0` 将组合的 DeepSeek Harness 基线从 `0.1.2-rc.1` 移到 `0.1.5-rc.1`，公布的 ACP 能力面不变：ACP SDK 仍固定在 `1.4.0`，`initialize` 的应答与之前完全一致。

上游的 session 格式现为 v3：每次模型 attempt 的 provider 流内嵌进一条耐久结算事件，不再写逐 token 事件，因此实时的文本与推理增量改由 harness 进程内的 `agent/assistant-stream` frame 送达编辑器，而组装后的消息仍是重放来源；实时输出与 `session/load` 之间的 message id 不变。仅存日志的失败或重试 attempt 永远不会作为消息展示。`1.1.0` 及更早版本写下的 session 在首次读取时迁移为同目录的 `session.v3.jsonl.zstd`，原文件保持不动，因此 `session/list` 与 `session/load` 继续可用，回滚后仍读取旧文件。profile 的系统提示 persona 跟进了上游的改名（`persona` → `personaPrefix`），否则会被静默丢弃；`check:profile` 的官方参照文件在 `0.1.2-rc.1` 之前就已搬走，现已修复并记录了由此产生的差异。见 [Upstream 0.1.5-rc.1 Baseline Agent Note](docs/agent-notes/2026-09-10-upstream-0.1.5-rc.1-baseline.md)。

## 1.1.0

`1.1.0` 将组合的 DeepSeek Harness 基线从 `0.1.1-rc.2` 移到 `0.1.2-rc.1`，公布的 ACP 能力面不变。

上游删除了本部署原本以单行挂载的 `@deepseek-ai/dsh-agent-spine-demo` 示例包，改为由 launcher 在运行时解析的 bundle patch 分层。本版本不采用该机制，而是保持 `config/cordis.yml` 为单一、扁平、完全可审计的组合：原 bundle 的子插件现为 25 条显式插件行，集合与配置保持一致，使发行组合仍可与评审清单逐项比对。适配该版本同时需要跟进三项上游契约变更：`Session.snapshotEvents()` 取代被移除的 `events` 读面、权限预设改为通过 session projection 注册表读取状态、用户提问从 provider 注册改为按作用域过滤的 answerer waterfall。

官方兼容测试门已修复并界定范围。它原先复制的测试路径在任何上游版本都不存在，因此一直在报 `fixture unavailable` 而从未真正运行，且会读取本地 checkout 恰好处于的任意版本；现在改为按 `config/upstream-baseline.json` 记录的固定 git ref 提取官方 spec。由于 `0.1.2-rc.1` 向本服务器的设计收敛但仍为 automation-only——仍未实现 `session/load`、slash 命令、skill、展示卡片和 elicitation——只有标记为 aligned 的 spec 会原样运行，其余官方 spec 逐个记录为附理由的显式分歧。当固定 ref 新增、移除或重命名 spec 时该门失败，使下一个上游版本进入评审而不是被静默跳过。参见 [Zed 兼容矩阵](docs/compatibility.md) 和 [Upstream 0.1.2-rc.1 Baseline Agent Note](docs/agent-notes/2026-09-09-upstream-0.1.2-rc.1-baseline.md)。

## 1.0.9

`1.0.9` 让当前 route 为 DeepSeek 官方 provider 的 `session/prompt` 在 `DEEPSEEK_API_KEY` 未配置时返回 `auth_required`，不论模型目录里是否还有其他 provider。`1.0.7` 特意不再在多 provider 部署上拦 `session/new`，让这类用户能先开会话再切换路由，但此后在 DeepSeek 路由上提问会以内部模型调用错误失败；Zed 等客户端对来自 `session/prompt` 的 `auth_required` 同样会展示认证操作。直接的斜杠命令不经过模型，不做门控。

## 1.0.8

`1.0.8` 让 `Configure DeepSeek API key` 操作在 Zed 里真正拉起 `--setup`。Zed 的稳定版只通过方法上旧的 `_meta["terminal-auth"]` 对象执行终端认证（对稳定 `type: "terminal"` 方法的处理在 beta 标志之后），且该对象必须自带可执行文件；方法现在携带它，指向运行本服务的 Node 可执行文件和本包自己的 `bin.js --setup`——全局安装、Registry 的 `npx` 安装、源码检出都成立，服务以 `DSH_HOME` 启动时会转发该变量。`session/new` 在回答 `auth_required` 前还会持续一秒重读未配置的 key，因为 Zed 在 setup 终端退出的瞬间就重试，而凭据 provider 的 watcher 要在写入后约 100 ms 才加载到。launcher 现在还会在客户端关闭其 stdin 后自行退出；此前组合中的文件 watcher 会让进程一直活到收到信号为止。

## 1.0.7

`1.0.7` 把 `auth_required` 门控收窄到模型目录里只有 DeepSeek 官方 provider 的部署。`settings.yaml` 里加了 `llm-pi-ai` 路由的用户在没有 DeepSeek key 时不再被挡在 session 之外，可以先开会话再切换到那些路由；缺少 DeepSeek key 只在真正使用 DeepSeek 路由时才报错。全新安装仍会在第一次提问前看到 `Configure DeepSeek API key` 操作。

## 1.0.6

`1.0.6` 让 `session/new` 在组合默认 route 为 DeepSeek 官方 provider 且 `DEEPSEEK_API_KEY` 未配置时返回 ACP 的 `auth_required` 错误。客户端只在收到该错误时才渲染 `authMethods`，所以 `1.0.5` 始终公布的方法在 Zed 里直到第一次提问失败前仍然不可见；现在没有 key 时新开线程就会出现 `Configure DeepSeek API key` 操作，`--setup` 存入的 key 会被下一次 `session/new` 直接采用。检查只用凭据存储的 `describe()`（仅"已配置"状态，不读值），且只作用于 DeepSeek 默认 route。见 [Auth Method Fallback and Registry Id Agent Note](docs/agent-notes/2026-09-09-auth-method-fallback-and-registry-id.md)。

## 1.0.5

`1.0.5` 始终公布 `deepseek-api-key` 认证方法：客户端声明 terminal authentication 时为 `terminal` 类型，否则为 agent 类型方法，其描述指向 `--setup` 与 `DEEPSEEK_API_KEY`，因此未声明该能力的客户端（例如 JetBrains IDE，其 `initialize` 不带 terminal-auth 标志）看到的是配置说明而不是空列表。`agentInfo` 改为从 `package.json` 读取包版本，`agentInfo.name` 与 ACP Registry id `dsh-acp-interactive` 一致；Registry 条目也改用该 id，并在描述中声明社区维护、非官方的身份。见 [Auth Method Fallback and Registry Id Agent Note](docs/agent-notes/2026-09-09-auth-method-fallback-and-registry-id.md)。

## 1.0.4

`1.0.4` 把英文 README 设为 GitHub 与 npm 的默认文档（中文版见 [README.zh.md](README.zh.md)），新增公开的跨平台 CI、由 tag 驱动并使用 npm trusted publishing 的发布流程，并把 ACP Registry 条目（`registry/agent.json` 与 `icon.svg`）保存在本仓库，由 Registry 自己的校验脚本每日复查。详见[验证与 ACP Registry](README.zh.md#验证与-acp-registry)。测试套件与 packed-install 校验脚本现在在 Linux 和 macOS 上也能通过，修改仅限测试夹具与校验脚本。运行时行为与 `1.0.3` 一致：terminal authentication 同时识别稳定 ACP v1 能力字段和 ACP Registry validator 的旧 `_meta["terminal-auth"]` 兼容字段；支持该能力的客户端通过独立的 `--setup` 进程配置 DeepSeek 官方 API key，普通 ACP transport 不接触或输出密钥。
