# 上游贴合、公开 CI 与客户端验证规范

中文 | [English](upstream-alignment.en.md)

本文定义 `dsh-acp-interactive` 在 `1.0.3` 之后的产品方向和质量优化顺序。项目不以追赶其他社区 ACP 实现的功能数量为目标，而以贴近已发布的 DeepSeek Harness 架构、提供可审计的独立发行包、建立公开持续验证和提供真实 T3 Code 使用证据并保持 Zed 兼容性为优先事项。

相关架构决定见 [Upstream-Aligned Product Direction Agent Note](agent-notes/2026-09-08-upstream-aligned-product-direction.md)。具体协议能力仍以[设计说明](design.md)、[开发路线图](roadmap.md)和 [Zed 兼容矩阵](compatibility.md)为准。

## 产品原则

### 1. 上游领域所有权优先

Harness 已经提供的模型调用、agent loop、工具执行、凭据、权限、沙箱、skill、持久化、session query、compaction 和生命周期行为，只通过其已发布插件组合和消费。本仓库不在 ACP transport 中复制这些领域实现。

ACP 层只拥有编辑器协议适配、能力协商、事件投影、连接输出排序，以及 ACP 请求与精确 Harness session/agent 生命周期之间的绑定。

### 2. 组合优先于重新实现

新增能力必须先确认 Harness 是否已经提供稳定且已发布的 Service Definition、Provider、Consumer 和生命周期策略。完整闭包可用时，由 editor profile 显式评审后组合；闭包不存在时，能力保持不公布、明确拒绝或延期，不为了补齐功能表而在本仓库建立平行领域实现。

`config/cordis.yml`、`config/editor-profile.json`、`package.json` 和 lockfile 共同构成发行组合。每个 bare plugin 都必须是直接 runtime dependency，profile 漂移只能报告，不能未经评审自动改变用户行为。

### 3. 完整能力闭包后才公布

可选 ACP 能力只有同时满足以下条件才可以 advertise：

1. 对应 Harness 服务已完整组合；
2. 客户端声明支持所需的稳定 ACP 能力或经评审的兼容字段；
3. 安装包中的真实 launcher 已验证该路径；
4. session、连接、agent、cwd、skill、审批、模型、MCP 和取消所有权保持精确隔离；
5. 取消、失败、恢复和 teardown 有确定行为。

内部 Harness 策略不因为已组合就自动成为 ACP capability。ACP 只投影其可见结果和明确错误。

### 4. 正确性和上游兼容优先于功能数量

session fork、LSP、未保存缓冲区、embedded context、compaction UI 或其他社区实现已经提供的能力，不自动进入本项目路线图。只有在以下条件成立时才评估：

- T3 Code 或其他受支持的 ACP 客户端存在明确需求和稳定的协议面；
- Harness 上游已经提供适合复用的领域闭包；
- editor profile 能维持安装独立性、能力协商和生命周期隔离；
- 维护成本不会迫使 ACP transport 接管上游领域行为。

不以功能数量、方法数量或与其他 Agent 的表格对齐作为发布标准。

### 5. 安装产物独立，上游源码仅作开发夹具

发布到 npm 的包必须在没有 DeepSeek Harness 源码 checkout 的干净目录中安装、启动和完成核心 ACP 流程。官方 checkout 只用于兼容测试、profile 对账和候选能力评审，不能成为安装、启动或运行时依赖。

### 6. 模型上下文与 UI 投影分离

模型可见内容必须先由 Harness 写入 durable session log，再进入请求组装。只服务于客户端 UI 的 ACP message、thought、tool card、diff、terminal、plan、title、usage 和目录更新不进入模型上下文，也不能改变 Harness 的权限或文件访问边界。

### 7. 证据分级，不把推断写成实测

文档必须区分：

- schema/type 层协议兼容；
- 模拟 T3 Code 或 Zed 能力的自动契约测试；
- 真实打包 launcher 的 ACP 测试；
- 真实 T3 Code 或 Zed UI 人工验收。

只有最后一层可以标记对应客户端和版本已实测。源码分析、组件测试和 SDK 契约各自注明范围。

### 8. 来源与许可证采用最小、可审计处理

本项目原创部分继续采用 MIT。上游删除历史文件不作为判断当前代码来源的唯一依据；对仍保留的历史衍生内容按实际代码来源审计，并只保留适用于这些内容的必要版权和许可证声明。项目不因局部第三方声明而整体切换许可证，也不恢复与当前发行无关的历史许可结构。

## 持续验证模型

### 发行包验证：阻塞合并和发布

该路径只使用本仓库和 lockfile 安装的公开 npm 包，必须在支持的平台上通过：

1. `npm ci`
2. `npm run typecheck`
3. `npm test`
4. `npm pack --dry-run`
5. `npm run verify:packed`
6. packed tarball 干净安装
7. 真实 launcher 的 `initialize → session/new → session/prompt → session/cancel/close` ACP smoke flow
8. Registry stable/legacy terminal-auth initialize probe
9. `git diff --check`

这条路径证明用户实际获得的发布产物可以独立运行，不允许通过 sibling checkout、workspace link 或未打包文件补齐依赖。

### 固定上游兼容：阻塞发布

仓库记录一个已知兼容的 DeepSeek Harness 官方 tag 或 commit。CI 使用该固定版本运行可用的官方兼容测试和 editor-profile reconciliation。固定基线升级必须经过显式 PR，说明：

- 官方包和服务变化；
- profile 新增、移除或继续延期的候选能力；
- 破坏性协议或生命周期变化；
- package/profile/lockfile 是否同步。

官方版本不再提供某个历史测试路径时，脚本必须给出明确的 `fixture unavailable` 诊断；不得把“测试不存在”伪装成通过，也不得为了保持绿色而修改官方 checkout。

### 最新上游观察：定时、可见、初期不阻塞

定时任务和手动 workflow 对 DeepSeek Harness 默认分支执行 profile drift、类型或兼容观察。该任务用于尽早发现上游变化，不自动升级依赖或修改发行组合。

初期允许它作为非阻塞任务，但失败必须在 Actions 中可见并形成可跟踪事项。某个最新上游版本被正式纳入支持范围前，必须先转化为固定基线并通过完整发行验证。

## 公开 CI 优化

### Required CI

GitHub Actions 使用以下矩阵：

| 平台 | Node |
| --- | --- |
| Ubuntu | 最低支持的 `22.19.x`、当前 `24.x` |
| macOS | 最低支持的 `22.19.x`、当前 `24.x` |
| Windows | 最低支持的 `22.19.x`、当前 `24.x` |

每条矩阵腿至少运行 `npm ci`、typecheck、项目测试、build、pack dry-run 和 packed-install 验证。真实平台 shell、stdout 纯净性和取消测试不能因为 runner 环境不方便而静默 skip；平台前置能力缺失时应明确失败或拆到有完整前置能力的专用任务。

### 独立质量任务

- `registry-auth`：用 Registry 的 initialize payload 验证 terminal auth；
- `launcher-smoke`：从 tarball 安装并运行核心 ACP 会话；
- `upstream-pinned`：验证固定 Harness 基线；
- `upstream-latest`：定时观察官方默认分支；
- `package-audit`：核对 Cordis bare plugins、runtime dependencies、packlist 和版本；
- `release`：只由显式版本 tag 触发，生成 GitHub Release，并使用 npm trusted publishing/provenance；普通 CI 不持有发布 token。

README 应公开显示 npm version、CI 和许可证状态，但 badge 只能代表对应 workflow 实际执行的范围。

## 真实 T3 Code 验证

以安装后的本地命令分别验证无 MCP 的模型探测和携带 T3 MCP bridge 的真实线程。覆盖多供应商切换、思考档位、计划评审、权限、压缩、双线程取消隔离和恢复。分别记录默认主题与可选主题下的选择器结果，注明客户端、系统、Node、包版本及未测项。源码与组件验证进度见 [T3 适配记录](agent-notes/2026-12-11-t3-code.md)。

## 真实 Zed 验证

### 自动契约层

从受支持 Zed 版本的源码或捕获握手中维护版本化 `clientCapabilities` fixture。真实打包 launcher 至少验证：

- 按客户端能力协商的 terminal auth 公布，以及 agent 类型回退方法；
- prompt modality、MCP 和 session lifecycle capability；
- message ID 与 request cancellation；
- model、reasoning 和 permission config；
- form elicitation；
- terminal presentation fallback；
- 未声明能力时不公布、不调用或明确拒绝。

fixture 必须记录来源 Zed 版本和 commit，升级 fixture 时评审 capability 差异。

### Stable/Preview 人工验收层

每个准备对外声明 Zed 兼容的行为版本，至少在一个受支持操作系统上对 Zed Stable 完成真实安装验证；影响能力协商、终端认证或新 ACP 字段的版本还应验证 Zed Preview。

验收清单至少包括：

1. 从 pack/npm 产物启动，而不是从源码目录启动；
2. `initialize` 和首次 `--setup` Terminal Auth；
3. 新建会话并收到流式 message/reasoning；
4. shell terminal card 和文件 diff；
5. permission allow/reject；
6. model/permission selector；
7. session close 后 list/load/resume；
8. 取消一个 session 的请求且另一 session 不受影响；
9. MCP 启动、调用、取消和 teardown（发布涉及 MCP 时）；
10. stdout 只包含 ACP JSON-RPC frames。

结果记录在版本化报告中，包含 Zed、操作系统、Node、npm 包版本、每项结论和必要的脱敏证据。失败项和未测项必须保留，不能用协议推断替代。

## 优化步骤与验收门

### Q0：来源审计与声明边界

- 比较当前仍保留的实现与历史上游来源；
- 记录原创、修改和仍可识别的衍生部分；
- 只为实际保留内容加入必要第三方声明；
- 不改变本项目原创代码的 MIT 许可。

验收：来源决定可由文件和历史证据复核，发布包包含所有适用声明，没有把“上游已删除”当作唯一判断。

### Q1：公开跨平台 CI

- 建立 Ubuntu/macOS/Windows 与 Node 22.19/24 矩阵；
- 增加 Registry auth、packed launcher、package closure 和 stdout guard；
- 将 required checks 设为分支合并门；
- README 展示真实 CI 状态。

验收：新贡献者和 Registry 维护者无需访问开发机即可查看支持平台的完整结果。

### Q2：上游兼容流水线

- 记录固定 Harness tag/commit；
- 让 `check:profile` 和可用的 `test:harness` 在固定基线上运行；
- 增加最新上游定时观察；
- 为 fixture 缺失、profile drift 和真实失败定义不同诊断。

验收：已支持上游与最新上游的状态不会混淆，任何升级都通过显式评审进入发行基线。

### Q3：真实客户端验证

- 建立版本化 T3 Code 与 Zed capability fixture；
- 增加契约测试；
- 在 T3 Code 执行人工验收，按兼容性声明回归 Zed Stable/Preview；
- 保存脱敏报告、截图或短视频。

验收：Registry PR 和 README 可以链接到对应版本的真实客户端验证记录。

### Q4：发行与 Registry 证据

- 创建正式 GitHub Release；
- 建立可审计、无长期 npm token 的发布流程；
- 在 Registry PR 中链接公开 CI、上游基线和客户端报告；
- 将项目描述聚焦为 composition-first、upstream-aligned，而不是功能最多。

验收：Registry 审核者可以从公开链接确认包来源、测试、上游关系、认证和真实客户端行为。

## 当前非目标

- 不为了与其他社区实现对齐而复制 session fork、LSP、未保存缓冲区或 compaction UI；
- 不把 DeepSeek Harness 源码 checkout 变成用户安装条件；
- 不在 ACP transport 中修补 Harness 领域服务缺口；
- 不声称获得 DeepSeek 或 Zed 官方背书；
- 不把自动契约测试描述成真实 Zed UI 验收；
- 不通过长期个人 npm token 完成自动发布。

## 当前优先顺序

在恢复路线图中的新功能开发前，质量工作按 `Q0 → Q1 → Q2 → Q3 → Q4` 推进。Q0 只解决当前仍保留内容的来源与声明边界；Q1 建立公开证据；Q2 固定与观察上游；Q3 验证真实客户端；Q4 汇总为发行和 Registry 审核材料。除正确性、安全或上游兼容修复外，功能丰富度不应打断该顺序。

截至 `1.0.4`：Q1 的跳平台 CI 矩阵、Q4 的 tag 驱动发布流程，以及保存在仓库内并由 Registry 自身校验脚本复查的 Registry 条目均已落地，见 [Public CI and Registry Evidence Agent Note](agent-notes/2026-09-09-public-ci-and-registry-evidence.md)。

截至 `1.1.0`：Q2 的固定上游基线已落地。`config/upstream-baseline.json` 记录已评审的官方 ref，`npm run test:harness` 从该 ref 提取 spec 而不再读取 checkout 工作树，每个官方 spec 必须被分类为 aligned 或附理由的 divergent，未分类或消失的 spec 以 `fixture unavailable` 失败，见 [Upstream 0.1.2-rc.1 Baseline Agent Note](agent-notes/2026-09-09-upstream-0.1.2-rc.1-baseline.md)。

截至 `1.2.0`：固定基线经由 `1.1.0` 那道门所要求的评审移到了 `dsh-v0.1.5-rc.1`。官方包发布的 spec 集合不变，aligned 的 `codec.spec.ts` 逐字节相同，因此该门在仅改 ref 的情况下即通过；运行时的工作在别处——实时流式输出改由进程内的 `agent/assistant-stream` frame 提供而非耐久的逐 token 事件，v0 格式的 session 日志在首次读取时旁路迁移为 v3，`check:profile` 也已修复（其官方参照文件在 `0.1.2-rc.1` 之前就已搬走，所以自 `1.1.0` 起它一直是崩溃而非运行）。见 [Upstream 0.1.5-rc.1 Baseline Agent Note](agent-notes/2026-09-10-upstream-0.1.5-rc.1-baseline.md)。trusted publishing 的启用、Q0、Q2 的最新上游定时观察和 Q3 仍待完成。

截至 `1.3.0` 后续跟进：固定基线进一步经评审移至 `dsh-v0.1.5-rc.3`。官方包发布的 spec 集合与内容和 `0.1.5-rc.1` 保持完全一致；上游变动仅涉及 Web 前端反馈交互/产物图标回退及 monorepo vendor 依赖规范化锁定，ACP 与运行时行为保持零偏差。见 [Upstream 0.1.5-rc.3 Baseline Agent Note](agent-notes/2026-09-10-upstream-0.1.5-rc.3-baseline.md)。

截至 `1.4.0`：固定基线经评审移至 `dsh-v0.2.0-rc.1`。运行时升级包括：一等公民 `role: 'tool'` `ToolResultMessage` 取代嵌入 user 消息的 `tool-result` content block，profile 拥有的实时配置补丁取代全局 `settings.yaml`，shell 执行收敛至 `execute()` 并支持超时自动晋升，以及迁移至 `@modelcontextprotocol/client`（MCP SDK 2.0）。见 [Upstream 0.2.0-rc.1 Baseline Agent Note](agent-notes/2026-09-28-upstream-0.2.0-rc.1-baseline.md)。

截至 `1.4.1`：固定基线经评审移至 `dsh-v0.2.0-rc.2`，属同一产品线的补丁级预发布，无需运行时适配——十二个官方 spec 与 `rc.1` 逐字节相同，session format 仍止于 v4，preset patch 文件未变，组合中唯一有源码改动的包是 `llm-pi-ai`（catalog 与 replay）。移动 pin 的原因是 `^0.2.0-rc.1` 在新装时本就解析到 `rc.2`。见 [Upstream 0.2.0-rc.2 Baseline Agent Note](agent-notes/2026-09-29-upstream-0.2.0-rc.2-baseline.md)。

截至 `1.5.0`：固定基线经评审移至 `dsh-v0.2.2-rc.5`，`codec.spec.ts` 保持原样对齐并通过，其余 10 项显式分歧完成复审。运行时与 profile 组合纳入 `@deepseek-ai/dsh-working-directory`（取代被移除的 `{{cwd}}` 提示变量）与 `@deepseek-ai/dsh-tool-executor-native`，移除上游已删除的 `@deepseek-ai/dsh-invariants`（删除 `src/invariant.ts` 与 `*/invariant` 行），将模型切换迁移至按 step 生效的 `agent.model`（`installModelSelection`），接入受管 subagent activation（`waitForTreeWork` / `drainDescendants` / `interrupt`，父卡片在 `subagent/end` 前保持打开，按 `origin === 'subagent'` 过滤，`dsh-user-questions` 强制 `DELEGATED_CALLER`），将 `session-title-first-prompt-llm` 的 `maxOutputTokens` 提升至 `4096`，跟随 `llm-deepseek` 的 `DEFAULT_MODELS` 目录，并在 `config/editor-profile.json` 中审计 `61` 个已组合 bare 插件与 `7` 项已评审能力，同时将 `0.2.2-rc.5` 新候选包（`@deepseek-ai/dsh-web-deepseek-api`、`@deepseek-ai/dsh-agent-team` / `@deepseek-ai/dsh-tool-agent-team`、`@deepseek-ai/dsh-tool-working-directory`、`@deepseek-ai/dsh-tool-executor-ptc`、spill/pruning 策略及额外工具）保持为显式暂缓。`1.5.0` 同时落地四项 T3 Code（`driver: "acpRegistry"`）兼容修复（v2/v1 混合 `initialize`、含空格路径 stdio MCP bridge 与 env 保留、零磁盘残留临时探针会话，以及按光栅 MIME 门控的图片准入与纯文字模型 `-32602` 快速失败）。见 [Upstream 0.2.2-rc.5 & T3 Compatibility Agent Note](agent-notes/2026-11-19-upstream-0.2.2-rc.5-and-t3-compat.md)。

截至 `2.0.1`：固定基线经评审移至 `dsh-v0.3.0-rc.1`，`codec.spec.ts` 继续逐字节对齐并通过，其余 10 项显式分歧完成复审。运行时升级至 Cordis `4.2.0` / Schemastery `3.20.0` 并适配核心插件拆分：将 `dsh-session` 运行时替换为 `@deepseek-ai/dsh-session-store` 与 `@deepseek-ai/dsh-session-data-persisted`（探针会话改用 `ArraySessionData` 构造并传给 `ctx.sessions.prepare(data, { mode: 'create' })`，仍保持零落盘），以可组合工具注册表 `@deepseek-ai/dsh-tool-registry-native` 替换已删除的 `dsh-tool-executor-native`（`tools.definitions()` / `schemas()` 迁移至 `tools.getAll()`），补充 `@deepseek-ai/dsh-deepseek-auth` 与 `@deepseek-ai/dsh-working-directory-context`，移除已废弃的 `agent-loop` `agents: []` 配置与 `tool-fs` `applyPatch: false` 覆盖，按上游契约通过 `ctx.get('fs')` 规范化 `SessionHeader.cwd`（在 `list`/`load`/`resume` 中兼容符号链接别名），并在 `config/editor-profile.json` 中审计 `64` 个已组合 bare 插件与 `7` 项已评审能力，同时将 `0.3.0-rc.1` 新增或更名候选（`@deepseek-ai/dsh-session-persistence-sqlite`、`@deepseek-ai/dsh-tool-registry-ptc`、`@deepseek-ai/dsh-tool-document`、`@deepseek-ai/dsh-tool-cordis`、`@deepseek-ai/dsh-tool-session-control`、`@deepseek-ai/dsh-tool-session-list` 等）保持为显式暂缓；同时同步了内置 `DSH Clawd` 主题针对 T3 Code `0.1.16` 模型选择器横向栏与弹窗包裹层的修复（[SunkenInTime/t3-themes#273](https://github.com/SunkenInTime/t3-themes/pull/273)）。见 [Upstream 0.3.0-rc.1 Baseline Agent Note](agent-notes/2026-12-12-upstream-0.3.0-rc.1-baseline.md)。

截至 `2.0.3`：固定基线经评审移至 `dsh-v0.3.0-rc.5`。官方 11 个 spec、官方 harness 与共享的 MCP client 测试夹具均与 rc.1 逐字节相同，`codec.spec.ts` 继续原样通过，其余 10 项显式分歧的分类不变。组合包升级无需修改源码，`check:profile` 对照 rc.5 参考文件通过（`64` 个 bare 插件、`7` 项已评审能力）。同一版本适配 T3 Code `0.1.17` 的结构化命令行与计划评审卡片。见 [Upstream 0.3.0-rc.5 and T3 Code 0.1.17 Agent Note](agent-notes/2026-12-23-upstream-0.3.0-rc.5-and-t3-0.1.17.md)。
