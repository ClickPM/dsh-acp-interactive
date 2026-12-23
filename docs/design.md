# T3 Code 与 DeepSeek Harness 的 ACP 集成

## 目标

T3 Code 是首要交互目标。内置的 `acpRegistry` 驱动通过 JSON-RPC stdio 启动 `dsh-acp-interactive`，负责线程、模型选择器、流式内容、工具卡片、审批和计划界面。DeepSeek Harness（dsh）通过 Cordis 组合提供模型调用、agent loop、工具、工作目录、沙箱、权限和持久化。Zed 等客户端继续使用同一套 ACP v1 协议。

本仓库负责能力协商、事件投影、安装组合和会话生命周期绑定。T3 的可选主题通过客户端导入，启动器不读取或写入主题。设计依据及待验证的改进见 [T3 Code 适配分析](agent-notes/2026-12-11-t3-code.md)、[开发路线图](roadmap.md)与[客户端验证规范](upstream-alignment.md)。下文的历史阶段保留各自交付时的客户端与协议条件。

## 是否需要官方支持

T3 Code 使用本地 ACP 命令即可启动，Zed 则通过 `agent_servers` 启动。客户端决定如何展示消息和控件。只有客户端已经消费的兼容字段才值得适配，新增展示能力需在对应版本上验证。

DeepSeek 官方同样不需要修改 API。适配器连接的是 dsh 的 agent 和事件模型；实际模型由外围 Cordis 组合注册的 provider 选择。通过 `$DSH_HOME/cordis.patch.yml`（并在缺失或为空时向后兼容映射旧版 `settings.yaml`）配合 `@deepseek-ai/dsh-credentials-local` 与 `@deepseek-ai/dsh-llm-pi-ai`，ACP server 可以读取当前用户 dsh home 中与 Pi Agent 桌面版相同的 provider profile 和凭据引用，同时保留各进程与 session 的隔离。

## 包边界

- `@deepseek-ai/dsh-acp` 保持 automation-only，继续服务程序化 ACP 客户端和进程外 subagent。
- `dsh-acp-interactive` 是面向编辑器和人的独立 UI transport，不被 automation ACP 的最小协议面约束。
- 本仓库发布 `dsh-acp-interactive` launcher 与 `config/cordis.yml` 完整组合；Zed 与 T3 Code（`driver: "acpRegistry"`）直接启动安装后的命令，不依赖 DeepSeek Harness 源码 checkout。
- [DSH Clawd](../integrations/t3/dsh-clawd.json) 是 npm 包内置的 T3 主题，发布流程也把同一文件作为附件。图标样式只匹配选择器中实例 ID 与 Registry ID 完全一致的 ACP 回退图标。主题导入和启用由 T3 管理。
- ACP 只投影 dsh 已经拥有的状态，不让编辑器代替 dsh 执行工具或扩大文件访问范围。

独立 launcher 使用经过评审的 editor profile，不自动复制官方完整 profile。`config/editor-profile.json` 固化准入规则、选入能力、暂缓能力和官方参考快照；对账检查只报告候选包、人类命令、必要 provider 与关键 consumer 的变化，必须经显式评审后才修改 `config/cordis.yml`。当前基线（`0.3.0-rc.5`）选入 `64` 个已发布的 bare 插件与 `7` 项已评审能力——涵盖本地 filesystem search 及其 cooperative timeout policy、web（经 `dsh-deepseek-auth`）、原生根工具注册表（`dsh-tool-registry-native`）、会话存储与数据层（`dsh-session-store` / `dsh-session-data-persisted`）、会话工作目录及其运行时上下文（`dsh-working-directory` / `dsh-working-directory-context`），以及进程内 subagent；LSP、持久终端、continuable 控制工具与进程外 subagent backend、workflow、`web-deepseek-api`、`agent-team`、`tool-registry-ptc`、`session-persistence-sqlite`、spill/pruning 策略及辅助上下文／文档／控制工具继续暂缓。相关决定见 [Editor Profile Agent Note](agent-notes/2026-08-26-editor-profile.md)、[In-Process Subagents Agent Note](agent-notes/2026-09-10-in-process-subagents.md)、[Upstream 0.2.2-rc.5 & T3 Compatibility Agent Note](agent-notes/2026-11-19-upstream-0.2.2-rc.5-and-t3-compat.md) 与 [Upstream 0.3.0-rc.1 Baseline Agent Note](agent-notes/2026-12-12-upstream-0.3.0-rc.1-baseline.md)。

自包含启动器的长期约束记录在 [Agent Note](agent-notes/2026-08-26-self-contained-launcher.md)。

## 数据流

```text
T3 Code (acpRegistry) / Zed Agent Panel
    | ACP JSON-RPC over stdio
    v
dsh-acp-interactive
    | create/followup/cancel + session event projection
    v
dsh agent loop -> selected provider (DeepSeek or user-configured route)
    |
    +-> dsh tools -> sandbox / subprocess / filesystem
    +-> approval/request -> ACP permission dialog -> decision returned to dsh
```

工具展示不按工具名分支。插件读取工具注册表中的 `presentCall`、`presentResult` 和持久化的 `presentationMeta`，再按 `generic`、`terminal`、`diff` 等工具自有展示意图映射到 ACP。

## 第一阶段

第一阶段交付一个可由 Zed 启动的新会话通路，并覆盖最影响编码体验的投影：

- `session/new`、`session/prompt`、`session/cancel` 和精确的单次请求结算；
- assistant 文本增量映射为 `agent_message_chunk`；
- reasoning 增量映射为 `agent_thought_chunk`；
- `tool/call` / `tool/result` 映射为带状态、位置和内容的工具卡片；
- 文件修改映射为 ACP diff，文件位置保留给 follow-along；
- 终端展示意图映射为 Zed terminal card；不支持该能力的客户端得到文本回退；
- `approval/request` 映射为 `session/request_permission`，只提供单次允许或拒绝；
- `todo/write` 映射为完整 ACP plan；
- `session/title` 映射为 `session_info_update`；独立 launcher 组合 Harness 的 first-prompt LLM provider，在即时确定性回退之后通过主请求已记录的精确 route 异步生成并持久化标题，ACP transport 不实现标题领域逻辑；
- 请求上下文与用量映射为 `usage_update`；
- `ctx.commands` 映射为 `available_commands_update`，并支持直接执行斜杠命令。

第一阶段的普通 prompt 只接受 ACP text block。图片、音频、embedded resource、额外工作目录和客户端提供的 MCP server 会被明确拒绝，不会静默丢弃。

## 第二阶段

第二阶段交付持久会话发现、恢复与关闭：

- `session/list` 从 `ctx.sessionQuery` 的 live 优先语料库返回按创建时间倒序排列的会话，支持精确 cwd 过滤与日志标题；缺少绝对 cwd 的会话不进入 ACP 结果；
- `session/load` 先校验持久会话及其 cwd，再通过 `ctx.agents.resume()` 恢复 agent，并重放已组装的用户／assistant 消息、reasoning、工具卡片、最后的 plan、标题、用量和命令目录；
- `session/resume` 恢复相同的 dsh 上下文，但不重放历史，只发送当前命令目录；
- `session/close` 取消正在执行的命令或模型轮次，等待 agent、ACP 输出队列和活跃 subagent 后代完全停稳（`drainDescendants`），通过标准 session flush durability barrier，再释放精确归属的 `AgentHandle`；checkpoint 失败仍完成在线资源释放并明确失败；
- 恢复历史包含 ACP 无法无损表示的丰富内容时明确失败，不会静默丢弃内容；
- 示例组合加入 JSONL persistence、checkpoint policy 和每进程内存 SQLite session query，并由真实 Loader 快照覆盖 list/load；并发编辑器 server 只共享 JSONL 真源，不共享单 owner 的派生索引。

本阶段不声明 `session/delete`。`SessionPersistence` 尚未提供跨后端删除操作；transport 直接删除 JSONL 文件或修改 SQLite 私有表会绕过持久化所有权与对账。`session/list` 目前返回完整单页且不伪造 `updatedAt`，稳定 cursor 和低成本最后活动时间由 session-query 能力提供后再接入。

## 第三阶段

第三阶段交付 ACP session config options 形式的模型与权限控制：

- `session/new`、`session/load` 和 `session/resume` 返回完整 `configOptions`，模型按 provider 分组，权限来自 `ctx.permissionPresets` 的部署配置；
- `session/set_config_option` 的模型值编码完整 provider/model route，只接受当前目录公布的值，并通过 `installModelSelection(agentCtx)` 与 `agent.model.current()` / `agent.model.select()` 在下一个进入 prompt assembly 的 model step 生效；
- 恢复会话以最后一条 `request/header` 的 route 作为当前模型；目录不再公布该 route 时仍显示一个 current-only 选项，不会把历史选择改写成默认值；
- 权限 selector 复用 `/permission` 的唯一在线写路径，把 preset、sandbox mode 和 approval policy 一起持久化；运行中的 session 也接受切换，事件立即落账，对后续受限调用与审批请求生效；
- LLM adapter topology 变化后发送完整 `config_option_update`，直接执行 `/permission` 后也刷新 selector；
- selector 请求按 session 串行化，prompt 不会越过尚未结算的配置切换。

本阶段不增加独立 reasoning-effort selector。选择模型时采用 adapter 为该模型解析出的默认 effort。

## 第四阶段

第四阶段补齐编辑器内的协作与丰富输入：

- 组合 `ctx.planMode` 时，`session/new`、`session/load` 和 `session/resume` 返回原生 ACP `default`／`plan` modes，`session/set_mode` 委托标准 plan-mode 服务，`plan/mode` 事件发布 `current_mode_update`；
- 所选精确模型公布 reasoning efforts 时增加 `thought_level` selector，切换在下一次 prompt assembly 生效，切换模型清除显式 effort 并采用新 route 默认值，恢复会话保留最后 request header 中的精确 effort；
- baseline `resource_link` 变成持久用户消息中的明确引用；组合 attachment store 后公布 inline image 能力，图片在消息排队前校验模型 route、批量持久化并替换为 durable reference，加载历史时重新校验并投影图片字节；
- 组合 `ctx.userQuestions` 后，为本连接精确拥有的根 agent 注册稳定 ACP form elicitation provider，结构化投影普通问题、多选、自由文本和 plan-review detail，并区分用户关闭、turn 取消与 request cancellation；
- 示例组合加入 attachment store、plan mode、user-questions 与 `ask_user_question` consumer，并公布可选 vision route。

该版本阶段尚未接入 MCP server；`0.8.0` 的当前设计见下文第六阶段。Additional directories 的多根沙箱与跨能力强制执行已划归独立的 `dsh-additional-directories` DSH 插件项目，本仓库在其完整能力闭包可用前继续明确拒绝非空值。音频、embedded resource 和工具结果图片卡片明确失败或保持文字投影；form elicitation 只在客户端声明对应稳定 ACP capability 时启用。

## 第五阶段

第五阶段把 user-invocable skill 接入 Zed 的斜杠菜单，同时保留真实命令的直接执行语义：

- ACP 目录合并精确 agent scope 下的 `ctx.commands` 与按 session cwd 发现的 `userInvocable` skills，真实命令与 skill 同名时由命令胜出；
- `commands/change` 与 `skills/change` 分别刷新各 session 的完整目录，skill provider 返回不完整结果或失败时保留上一次完整 skill 目录，连接关闭会取消进行中的发现；
- 真实命令继续由 `commands.execute()` 直接执行；精确匹配的 user-invocable skill 作为普通用户消息进入 agent，由 `dsh-tool-skill` 完成已落账的 `agent/pre-step` 内容注入；未知斜杠名称保持 unknown command，不会进入模型；
- 每次目录查询和显式 skill 解析都携带精确 agent scope、cwd 与请求取消信号，不共享 session 间的目录或调用状态。

## 第六阶段：Session-scoped MCP（0.8.0）

- ACP v1 stdio 是基线能力，初始化仅额外公布真实组合支持的 HTTP capability；SSE、ACP 代理和未知 transport 明确拒绝；
- new/load/resume 请求中的完整 MCP 配置先完成校验，再在尚未发布的 agent setup 中安装；stdio executable 与 argv 直接传递，env 与 HTTP headers 不写 session log、不进入普通诊断或模型上下文；
- 每个 session 使用私有 Cordis root 运行已发布的 `dsh-mcp-client`，`tools.register` 通过窄 adapter 委托给精确 agent scope。这样 `activeServerNames` 保持逐私有 root 隔离，同名 server 可跨 session 并存，模型可见工具名仍是稳定的 `mcp__<server>__<tool>`；
- 初始连接和工具发现采用 strict startup，任一 server 失败会销毁整个私有 host 并回滚先前 server。Load/resume 不持久化、不继承历史进程或认证配置，只使用当前请求；
- 取消、session close、连接 teardown 与创建中断等待工具调用、transport、重连 timer、工具注册和 stdio 子进程静止。MCP 工具仍通过 Harness registry 的展示函数进入通用 ACP tool card 投影。

## 第七阶段：进程内 subagent（1.3.0，并于 1.5.0 对齐 0.2.2-rc.5）

- 组合已发布的 `dsh-subagent` 注册表、`spawn`／`fork` 进程内 backend 与两条 `dsh-tool-subagent` 行（`subagent`、`subagent_fork`）。委托语义完全由 Harness 拥有：子 agent 是同一注册表上的普通 Agent，拥有自己的 Session、`origin: 'subagent'` 与 `parentSession` 血统，父 agent 通过受管 activation 投递收到子 agent 的最终输出；
- 每次委托启动一条受管 activation（`delivery: 'parent'`）并立即返回 `{ kind: 'activation', name }`；在 `0.2.2-rc.5` 中，`enableRunInBackground` 已从 `dsh-tool-subagent` 移除。Host 通过 `settleAfterQuiescence` 循环等待 `agent.whenIdle()` 与 `subagents.waitForTreeWork(agent)` 直到父 agent 空闲且 `session.seq` 不再变化；用户 `session/cancel` 通过 `subagents.interrupt` 中断子树，而 `session/close` 与连接拆卸调用 `drainDescendants`；
- 子 agent 继承父 session 的 sandbox 覆盖，approval policy 固定为 `never`；`toolFilter` 与 `persona` 已在 `0.2.2-rc.5` 移除并改为在 `dsh-user-questions` 中对 `origin === 'subagent'` 的存活子 agent 强制抛出 `DELEGATED_CALLER`；bridge 的 `approval/request` 与 `user-questions/request` 监听器也只回答精确归属的根 agent，升级路径仍归父 agent；
- ACP 层只做归属与投影。seam 不携带父工具调用 id，因此每个 `tools/execute` 分发都在自己的 delegation origin（Node `AsyncLocalStorage`）中运行，`subagent/start` 在同一异步链上发布，从而精确归属到各自的 `tool/call`；初始 label 优先读取缓存身份或子 session 的 `subagent/descriptor`，start 之后到达的 `subagent/catalog`（v3，含 `name` 与 `label`）会就地更新已链接卡片与后代条目；子 session 及其后代的 `tool/call`、`tool/result`、`assistant/message` 与 `subagent/end` 折叠为父卡片内有界的 transcript，并以替换 content 的 `tool_call_update` 整体重发；父 agent 收到非错误的 `tool/result`（`"started subagent <name>"`）时若直属子 agent 仍在运行，卡片保持 `in_progress` 并继续折叠实时事件，直到 `subagent/end` 到来才携带 `[transcriptBlock, ...finalOutput]` 与 `stop_reason` 结算并解除链接；子 agent 销毁事件（`agent/disposed`）保留链接直到尾部 `subagent/end` 完成结算；不投影子 agent 的 reasoning 与实时增量，只以已落账的 `assistant/message` 为来源；
- 卡片 `_meta.dsh_subagent` 记录子 session id、provider、label、name 与最终 stop reason；不发送 Zed 私有的 `subagent_session_info`；`session/list` 与 `session/load`／`session/resume` 仅依据 `origin === 'subagent'` 过滤并拒绝子会话（移除 `parentSession` 检查），与官方 `dsh-acp` 一致；
- continuable 控制工具（`dsh-tool-subagent-control` 中的 `send_message`／`interrupt_agent`／`list_agents`）、`dsh-agent-team` 与进程外 ACP／Codex／Claude Code backend 暂缓：它们的生命周期越过父 turn，稳定 ACP v1 尚无对应表达（上游 subagents RFD agentclientprotocol/agent-client-protocol#1992 仍未合并，`claude-code-acp` 的嵌套 transcript 也依赖它）。

## 第八阶段：0.2.2-rc.5 运行时升级与 T3 Code 兼容（1.5.0）

- 组合与基线升级至 `0.2.2-rc.5`：移除上游已删除的 `@deepseek-ai/dsh-invariants`、`*/invariant` 行与 `src/invariant.ts`；加入 `@deepseek-ai/dsh-working-directory`（取代已废弃的 `{{cwd}}` 系统提示变量）与 `@deepseek-ai/dsh-tool-executor-native`；将 `session-title-first-prompt-llm` 的 `maxOutputTokens` 提升至 `4096`（`timeoutMs: 60000`）；移除 `llm-deepseek` 的静态 `models:` 覆盖以遵循上游 `DEFAULT_MODELS` 与 `/models` 目录；在 `src/mcp.ts` 中使用 `McpClient.Config`（默认 `closeTimeoutMs: 5000`、`expandTemplates: false`、`toolCallTimeoutMs: 60000`）包装配置；
- **T3 Code v2/v1 混合 `initialize` 协商**：`parseHybridInitializeRequest` 校验非数组对象与 `[0, 65535]` 整数 `protocolVersion`（非法参数返回 `-32602`），接受 `protocolVersion >= 1` 与 v2 的 `info`/`capabilities` 回退字段（`clientCapabilities ?? capabilities`、`clientInfo?.name ?? info?.name`），并统一返回 `protocolVersion: 1`；
- **含空格路径 stdio MCP bridge**：通过 `shell: false` 直接启动含空格可执行路径，将零原型显式 `env`（如 `T3_ACP_MCP_ENDPOINT`、`T3_ACP_MCP_AUTHORIZATION`）叠加到去敏后的父环境，并兼容 `server/discover -> -32601` 自动回退至 `initialize`；
- **零磁盘残留探针会话**：识别 `clientName === 't3-code-provider-test' || clientName === 't3-code-provider-probe'` 且 `mcpServers: []` 的探针会话，通过 `ctx.sessions.prepare` 构造未物化的 `SessionRecord`（不调用 `agents.create()`），正常计算并响应 `configOptions`、`modes` 与 `available_commands_update`，在取消、关闭或拆卸时零刷盘且不在 `$DSH_HOME/acp-sessions` 下留下任何文件；仅当后续收到 `prompt`、`setSessionConfigOption` 或 `setSessionMode` 时才通过 `materializeProbeRecord` 惰性创建 `Agent`；
- **严格图片能力声明与纯文字路由快速拒绝**：`imagePromptEnabled` 要求挂载了 `attachments` 且 `imageLimits.mediaTypes` 至少包含一种 ACP 光栅格式（`image/png`、`image/jpeg`、`image/webp`、`image/gif`），并在 `admitPrompt` 调用 `saveImages` 持久化字节前对纯文字模型（如 `deepseek-v4-pro`）以 `-32602` 拒绝图片。

## T3 Code 适配（2.0.0）

无 MCP 的 T3 探针在会话配置队列里校验和暂存模型与档位。只有首次提示、权限预设或模式变更才需要创建代理。适配器在写入暂存选择前接管代理，写入失败时重试仍使用同一个代理和选择。模型目录直接透传各 provider 的原始模型显示名（与 Pi 一致），T3 单选表单、技能目录和目录上限诊断只对已识别的客户端生效。计划模式和权限继续分别由 Harness 管理。详见[实现与审计记录](agent-notes/2026-12-11-t3-code.md)与[模型名称透传记录](agent-notes/2026-12-13-t3-raw-model-names.md)。

## T3 Code 0.1.17 适配（2.0.3）

仅对 T3 客户端，终端卡片在调用中以 `rawInput: { command, description }` 发送命令，在结果中以 `rawOutput: { output, exitCode }` 发送输出，结果文本不再带 console 代码块标记。客户端声明 `plan` 能力时，`dsh-plan-mode` 的计划评审会先以 markdown `plan_update` 展示计划，作答、关闭或取消后发送 `plan_removed`。卡片只用于界面，不写入会话日志，也不进入模型上下文。Zed 与其他客户端的载荷保持不变。详见 [Agent Note](agent-notes/2026-12-23-upstream-0.3.0-rc.5-and-t3-0.1.17.md)。

## 后续阶段

后续开发优先处理 T3 模型探测、会话隔离与交互适配，范围和验收条件见[后续开发路线图](roadmap.md)。Additional directories 由独立 DSH 插件项目负责。

## T3 Code 连接方式

运行 `dsh-acp-interactive install-t3` 可自动检测本机 T3 Code（未安装时明确提示且不写盘）并将 `dsh-acp-interactive` 原子写入 `$T3CODE_HOME/userdata/settings.json` 的 `providerInstances`，同时保持用户主题设置不变（详见[一键安装记录](agent-notes/2026-12-13-t3-one-click-install.md)）。也可在 Providers 中手动添加本地命令，按[安装说明](../README.zh.md#在-t3-code-中使用)指定可执行文件和参数。T3 的实例 ID 标识选择器中的一个入口。该入口可以包含多个 Harness provider，切换路由仍使用 ACP 返回的完整模型 ID。可选主题只依赖客户端展示的数据，未导入主题时可用相同的模型和思考档位。

## Zed 连接方式

全局安装后，在 Zed 的 settings 中登记一个自定义 agent server。Windows 示例：

```json
{
  "agent_servers": {
    "dsh-acp-interactive": {
      "type": "custom",
      "command": "C:/Users/you/AppData/Roaming/npm/dsh-acp-interactive.cmd",
      "args": []
    }
  }
}
```

启动命令加载包内 `config/cordis.yml`，不依赖 DeepSeek Harness 源码 checkout。stdio 的 stdout 只承载 ACP 帧；诊断必须写 stderr。

## 第一阶段验收

1. Zed 能创建 session、提交文字任务并取消正在运行的任务。
2. 文字与思考在生成时分别流式出现，不等待最终消息。
3. 读文件、修改文件和 shell 命令使用工具声明的卡片、位置、diff 与终端内容展示。
4. dsh 的 ask 策略在 Zed 中出现审批控件，拒绝不会被解释成允许。
5. todo、标题、命令目录与上下文占用变化能刷新 Zed UI。
6. 多个 Zed session 之间不串流、不串审批、不互相取消。
7. 插件卸载或 stdio 断开时，所有由它创建的 agent 先停止并达到静止，再解除注册。

## 第二阶段验收

1. Zed 能发现同一 cwd 下的持久会话，并显示日志中已有的标题。
2. `session/load` 只重放组装后的消息一次，同时恢复工具卡片、计划、标题、用量与命令目录。
3. `session/resume` 恢复模型上下文但不重复发送历史。
4. `session/close` 在 prompt、斜杠命令、恢复中、连接断开及并发关闭场景下都能达到完全停稳，成功返回前已完成标准持久化 checkpoint，且不会释放其他连接拥有的 agent。
5. 无法无损投影的持久内容和不受支持的分页 cursor 明确失败。
6. 真实 Loader 组合能在新进程中列出并加载磁盘上的 JSONL 会话。

## 第三阶段验收

1. Zed 新建、加载或恢复 session 后能看到按 provider 分组的模型和当前权限 preset。
2. 模型切换只影响下一次进入 prompt assembly 的 step，运行中的 step 保持已组装 route。
3. 未公布的模型值、未知权限 preset 和未知 config id 明确失败，不改变当前选择。
4. 权限切换写入 preset、sandbox mode 和 approval policy 的标准 session 事件，运行中的 session 也允许切换，切换从后续受限调用与审批请求开始生效。
5. 多个 session 的模型选择、权限选择和串行化队列互相隔离。
6. 真实 Loader 快照覆盖新建与加载响应中的完整 config options。

## 第四阶段验收

1. Zed 新建、加载和恢复 session 后能看到 `default`／`plan` mode，切换只通过 `ctx.planMode` 生效且日志事件会刷新当前 mode。
2. 支持 reasoning effort 的模型显示 `thought_level` selector；effort 切换影响下一次 step，模型切换重置显式 effort，恢复保留已记录 effort。
3. Resource link 作为明确引用进入模型历史；inline 图片只在 attachment store 和精确 route 都支持时准入，取消不会排入迟到消息，持久历史能重放图片。
4. `ask_user_question` 与 plan review 通过 ACP form elicitation 往返选项、多选与自由文本；外部 agent、不支持 elicitation 的客户端、关闭和取消都明确失败。
5. 多个 session 的 mode、effort、图片准入和 elicitation 不串流，连接拆卸会注销 provider 并等待正在进行的准入静止。
6. 真实 Loader 快照覆盖 modes、reasoning selector、图片能力、plan 与 ask 命令目录、`session/set_mode` 更新，以及一次经 ACP form elicitation 完成的两步模型／工具往返。

## 第五阶段验收

1. 真实 filesystem provider 发现的 user-invocable skill 出现在菜单中，`/<skill-name>` 经标准 pre-step 注入完成一个模型轮次；model-only skill 不出现。
2. 同名 command/skill 由 command 胜出；未知名称明确报错，不会成为普通 prompt。
3. skill 注册、注销和 provider invalidation 会刷新对应 session 的 ACP 目录；不完整观察不清空最后一次稳定目录。
4. 显式 skill 解析可取消，两个 session 的 scoped skill 目录与调用互不影响。

## 第六阶段验收

1. 真实 stdio 与 HTTP MCP 完成配置映射、启动、工具发现、调用、通用结果投影和关闭；初始化不公布 SSE 或 ACP transport。
2. 两个 session 可同时安装同名 server，工具注册、执行结果、失败、取消与关闭互不影响，恢复后的模型可见名称保持稳定。
3. new/load/resume 的任一 startup 或响应组装失败都会回滚所有已启动 server；resume 移除、更换或失败时不复用旧连接。
4. prompt 取消、session close、连接断开和创建中断均不产生迟到工具更新，并在返回前确认 transport、timer、注册和子进程完全静止。
5. Packed install 在 Harness checkout 外解析 MCP runtime closure 并通过真实 launcher ACP 会话。

## 第七阶段验收

1. 真实 launcher 在 `read-only` preset 下完成一次 `subagent` 委托：卡片以 description 为标题，`_meta.dsh_subagent` 指向子 session，结算时 transcript 在结果之前，且没有任何 permission request。
2. 同一步骤内并行的两次委托各自归属到自己的卡片，transcript 与结果互不串流；嵌套委托在直接子 agent 之下缩进呈现。
3. `session/cancel` 与 bridge 释放都在父 turn 内停掉子 agent，prompt 以 `cancelled` 结算，卡片状态为 `failed` 且 transcript 以 `Subagent aborted` 结尾；结算后的子事件不再产生更新。
4. 子 session 不出现在 `session/list`，`session/load`／`session/resume` 明确拒绝；子 agent 文本不会成为顶层 `agent_message_chunk`。

## 第八阶段验收

1. 真实 launcher 接受 T3 Code 的 v2/v1 混合 `initialize`（`protocolVersion: 2` 返回 `1`，支持 `capabilities`/`info` 回退），并拒绝非法 `initialize` 参数（`-32602`）。
2. 含空格路径的 stdio MCP bridge 可正确启动、保留 `T3_ACP_MCP_ENDPOINT`/`T3_ACP_MCP_AUTHORIZATION` 环境变量、完成 `server/discover -> -32601` 协商回退并执行工具调用。
3. 真实 launcher 上 `t3-code-provider-test` 与 `t3-code-provider-probe`（`mcpServers: []`）完整走完 `session/new → cancel → session/close → exit` 后，在 `$DSH_ACP_SESSIONS_ROOT`、`$DSH_HOME/acp-sessions` 与 `$DSH_AGENTS_HOME` 下零文件残留；若对该探针继续调用 `prompt`、`setSessionConfigOption` 或 `setSessionMode`，则惰性物化 `Agent` 并正常工作。
4. 仅声明非光栅图片 MIME 的 store 不公布 `promptCapabilities.image`；纯文字模型在收到图片 prompt 时于持久化字节前返回 `-32602`。
