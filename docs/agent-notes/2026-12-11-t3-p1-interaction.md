# T3 Code P1：提问、计划评审与技能交互适配

2026-12-11 · 基线 `1.5.1` · Harness `0.2.2-rc.5` · T3 Code `0.1.15`

## 范围与设计边界

本阶段面向 T3 Code `0.1.15`（`acpRegistry` 驱动）完成三项交互适配，同时保持 Zed 等标准 ACP v1 客户端契约不变，并严守本仓库与 DeepSeek Harness 的职责边界：

1. **单选表单“其他”项双向折叠（`qN_other`）**：仅在客户端为 T3 Code 且于 `initialize` 声明 `elicitation.form` 能力时生效。
2. **计划评审与原生模式生命周期对齐**：复用 `ctx.planMode` 与 `ctx.userQuestions`，不新增模式、不修改任何 sandbox / approval / permission preset 授权。
3. **T3 Skills 列表（`$name`）发现与安全往返**：仅在 T3 连接上把可由用户调用的技能发布为 `$name`，并在 prompt 准入阶段把用户正文里经当前会话实时校验的 `$name` 适配为 Harness 原生 `/name` 手势，由 `dsh-tool-skill` 拥有持久化 `<skill_content>` 注入。

客户端识别统一在 [src/t3-skills.ts](../../src/t3-skills.ts) 的 `isT3CodeClient(clientName)` 中处理，覆盖 T3 0.1.15 的实时线程客户端（`t3-code`）以及探针、认证和会话管理客户端（严格匹配 `t3-code-provider-test`、`t3-code-provider-probe`、`t3-code-provider-auth` 和 `t3-code-session-manager`）。

## 1. 表单提问与 `qN_other` 双向映射

- **上游依据**：T3 0.1.15 的 `packages/provider-acp/src/server/elicitationForm.ts`（`parseElicitationForm`）会把可选单选字段 `<id>`（`type: "string"` + `oneOf`/`enum`，不在 `required`）与紧随其后的可选文本字段 `<id>_other` / `<id>__other` 折叠为同一个带原生自由输入控件的问题；用户手写内容回到 `<id>_other`，选中预设项回到 `<id>`。多选题（`type: "array"`）因可同时携带多选与补充文本，T3 保留两个独立问题。
- **实现决定**：
  - [src/elicitation.ts](../../src/elicitation.ts) 的 `acpQuestionAnswerer` 新增可选第四参数 `collapsibleSingleChoiceOther: () => boolean = () => false`。
  - [src/index.ts](../../src/index.ts) 传入 `() => isT3CodeClient(clientName)`；且仅当 `elicitationEnabled`（客户端声明了 `elicitation.form`）为真时才生成表单。
  - 当 `collapsibleSingleChoiceOther()` 为真且问题为单选（`options.length > 0 && question.multiSelect !== true`）时，发出可选字段 `qN_other`，`acceptedAnswer` 同步按 `customKey` 回收自由文本至 `AskUserQuestionAnswerItem.custom`。
  - 多选题（`multiSelect: true`）继续使用 `qN_custom`；自由文本题（无 `options`）无伴随字段且保持 `required`；非 T3 客户端（如 Zed）全部沿用 `qN_custom`。
  - `dsh-plan-mode` 的 `exit_plan_mode` 发起单选计划评审（`Approve` / `Keep planning`），因此在 T3 中也自动折叠为单问题卡片，用户手写修改意见经 `q0_other` 准确回流至 `item.custom`。

## 2. 计划评审与原生模式生命周期

- **上游依据**：
  - T3 0.1.15 的 `packages/provider-acp/src/server/adapter.ts`（`isAcpPlanModeId`、`configureSession`）已直接识别 `plan` 模式并在切换 `interactionMode` 时调用 `session/set_mode`，并在收到 `current_mode_update` 时刷新会话配置。
  - Harness `dsh-plan-mode`（`0.2.2-rc.5`）在空闲时立即写入 `plan/mode` 事件；在运行中 turn 内把切换暂存在内存 `pendingIntents`（含 `exit_plan_mode` 批准后的 `{ active: false, narrate: false }`），并于下一次被接受的 `agent/pre-step` 提交 `plan/mode`；若反向切换命中已落盘状态则返回 `'cancelled'` 并清除 `pendingIntents`，**不追加新的 `plan/mode` 事件**。
- **发现与修复**：
  - 原实现仅在 `session/event` 收到 `plan/mode` 与 `setSessionMode` 入口发送 `current_mode_update`。如果用户在 turn 内排队切换模式后取消 turn，随后执行 `/plan off` 撤销该待提交状态，或 `exit_plan_mode` 批准后在下一步 `agent/pre-step` 之前被取消，`dsh-plan-mode` 不会发出 `plan/mode` 事件，导致 `record.mode` 与客户端状态漂移。
  - [src/modes.ts](../../src/modes.ts) 抽出 `currentModeId(ctx, target)`（读取 `state.pending ?? state.active`），[src/index.ts](../../src/index.ts) 新增 `syncMode(record)`，并在 `setSessionMode`、`runCommand` 结算前以及 `settleAfterQuiescence`（正常停稳及非关闭取消后）同步并冲洗 `outputTail`。
- **完整验证矩阵**（见 [tests/t3-p1-interaction.spec.ts](../../tests/t3-p1-interaction.spec.ts)）：
  - 接受（`Approve`）→ 提交 `plan/mode { active: false }`、发送 `current_mode_update: 'default'`、下一步移除 `plan:policy`；
  - 拒绝（`Keep planning`）→ 返回工具错误并保持 `plan` 模式与 `plan:policy`；
  - 修改（经 T3 `q0_other` 自由文本）→ 反馈原文送回模型工具结果并保持 `plan` 模式；
  - 关闭弹窗（`decline` / `cancel`）→ `exit_plan_mode` 调用 `exec.concludeTurn()` 以 `end_turn` 正常结束并保持 `plan` 模式；
  - 评审中取消（`session/cancel`）→ 以 `cancelled` 结算并保持 `plan` 模式；
  - 撤销（turn 内 `setSessionMode` 排队后切回；以及取消 turn 后 `/plan off` 撤销待提交切换）→ 同步回 `default` 且不落盘多余 `plan/mode`；
  - 批准后抢先取消（pre-step 前）→ `syncMode` 同步内存待提交态，关闭后恢复按持久日志回到已提交态；
  - 恢复（`session/load` / `session/resume`）→ 正确恢复已提交的 `plan` 或 `default` 模式；全程断言零新增 `permission/preset` / `sandbox/mode` / `approval/policy` 事件，且权限配置选项值保持不变。

## 3. T3 Skills 列表（`$name`）发现与安全往返

- **上游路径核查（T3 0.1.15）**：
  - 发现：`packages/provider-acp-registry/src/server/probe.ts`（`normalizeAcpRegistryCommands`）与 `adapter.ts`（`onAvailableCommandsUpdate`）消费 `available_commands_update`，将 `$` 前缀条目归入 T3 原生 Skills 列表（`path: acp://skill/<name>`），其余归入斜杠命令列表。`t3-code-provider-test` 探针与 `t3-code` 实时会话共用同一解析器。
  - 插入与发送：`apps/web/src/components/chat/ChatComposer.tsx` 选中技能后插入字面文本 `$<name> `；`packages/provider-acp/src/server/adapter.ts`（`resolvePromptParts`）仅把 `/` 开头视为原生斜杠命令，因此包含 `$<name>` 的首轮或模式变更后消息会被 `t3AcpPromptWithInstructions` 包裹为 `<t3_code_instructions>...</t3_code_instructions>\n\n<user_request>\n...\n</user_request>`，并可能伴随独立的 `<external_*>` 应用上下文块与 `<runtime_info>` 运行时指令块；后续轮次则直接发送用户正文。T3 不发送任何结构化技能 `_meta` 或专用内容块。
- **实现决定**：
  - **目录发布**：在 [src/index.ts](../../src/index.ts) 的 `availableCommands` 中，先由真实 `ctx.commands` 去除同名碰撞，再对剩余的 `isUserInvocable` 技能调用 `formatSkillCommandName(skill.name, isT3CodeClient(clientName))`（T3 发 `$name`，非 T3 发 `name`）。`model-only` 技能与被命令遮蔽的技能绝不进入 T3 Skills 列表。
  - **安全解析与 Harness 持久往返**：在 `prompt` 的 `admission` 阶段、确认非直接斜杠命令（`!dispatchCommand`）且连接为 T3 时，调用 [src/t3-skills.ts](../../src/t3-skills.ts) 的 `adaptT3SkillPrompt`：
    1. 逐原始 wire text block 识别用户正文区间（`userAuthoredSpan`）：完全跳过 `<external_*>` 块与 `<runtime_info>` 块；对 `<t3_code_instructions>...\n\n<user_request>\n...\n</user_request>` 仅扫描 `<user_request>` 内部正文。
    2. 词法扫描（`findT3SkillMentions`）仅匹配空白边界且符合 Harness 小写 kebab-case 技能语法的 `$name`，过滤纯数字/货币简写（如 `$20`、`$20k`、`$1e5`）与大写/带符号 Shell 变量（`$HOME`、`"$file"`、`${var}`），并跳过 Markdown 围栏代码块（`` ``` `` / `~~~`）、行内代码（`` `...` ``）与 TeX 数学区间（`$$...$$` / `$...$`）。
    3. 每个候选名称均按**当前 session 的 `cwd`、`scope: agent` 与 `admission.controller.signal`** 实时校验：`commands.find(agent, name) === undefined`、且 `skills.get(name, { cwd, scope, signal })` 返回 `isUserInvocable(skill) === true`。不信任客户端缓存，不扩展 `model-only` 技能权限，不跨会话或跨目录越权，取消时在 `agent.followup` 之前中止且零事件落盘。
    4. 仅将校验通过的 `$name` 前缀改写为 `/name`（保留图片引用与 `resource_link`），随后进入标准 `agent.followup` 路径，由 `dsh-tool-skill` 在 `agent/pre-step` 中完成权威加载、去重与持久 `source: { kind: 'skill-invocation', name, form: 'instructions' }` 消息写入。

## 上游限制与残余风险

1. **T3 0.1.15 缺少结构化技能调用协议字段**：T3 插入技能后只发送纯文本 `$name`，未提供 `_meta` 或专用内容块。尽管本适配排除了系统包裹块、代码块、行内代码、数学公式、Shell 环境变量、货币简写及非 T3 客户端，若用户在普通无反引号文本中手写与当前工作区已安装用户可调用技能**完全同名且空白边界**的 `$name`，服务端在协议层无法区分其是否来自 T3 Skills 菜单（与 `dsh-tool-skill` 对正文中 `/name` 的语义一致）。
2. **持久日志中的用户消息语法归一化**：由于 `dsh-tool-skill` 仅在 `agent/pre-step` 扫描 `/name` 手势，本适配将通过校验的 `$name` 归一化为 `/name` 再写入持久 `user/message`。T3 UI 自身读取其本地线程历史保留 `$name` chip，且标准会话恢复走 `session/resume` 不重放历史；但若通过 `session/load` 重放该会话，`user_message_chunk` 会显示规范化后的 `/name`（同时兼容 Harness CLI / Zed）。若未来 `dsh-tool-skill` 或 ACP 引入结构化技能调用语义，可移除该文本归一化。
3. **T3 实例级命令/技能目录缓存**：T3 `acpRegistry` 将 `available_commands_update` 按 `instanceId` 缓存，而非按线程 `cwd` 隔离。本服务端每次执行均以当前会话的 `cwd` 与 `agent` scope 实时重查，因此跨目录线程在菜单里即使看到其他目录的残留技能名，也不会越权加载或注入。
4. **T3 多选表单与 Plan UI 开关同步**：T3 `parseElicitationForm` 仅折叠可选单选的 `_other` 伴随字段，多选仍呈现两个独立问题；此外 `current_mode_update` 会更新 T3 runtime 的 `modeState`，但不会强制改写 T3 前端输入框的 `interactionMode` 开关，用户切回默认模式以 T3 端自身状态机为准。
5. **Harness `dsh-plan-mode` 内存待提交意图不跨进程持久化**：`pendingIntents` 存于 `PlanModeController` 内存 `WeakMap` 中，直至下一次被接受的 `agent/pre-step` 才写入 `plan/mode` 事件。因此若在 `exit_plan_mode` 批准或 turn 内排队模式后、尚未进入下一步前关闭会话，重新 `session/load` / `session/resume` 只能恢复日志中最后已提交的 `plan/mode`。
