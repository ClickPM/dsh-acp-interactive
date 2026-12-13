# DeepSeek Harness · T3 Code 特别适配版

[English](README.md) | **简体中文** · [安装](#安装或升级) · [下载主题](https://github.com/ClickPM/dsh-acp-interactive/releases/download/v2.0.2/dsh-clawd.json) · [2.0.2 更新记录](CHANGELOG.zh.md#202)

[![npm](https://img.shields.io/npm/v/deepseekharness-acp-interactive)](https://www.npmjs.com/package/deepseekharness-acp-interactive)
[![CI](https://github.com/ClickPM/dsh-acp-interactive/actions/workflows/ci.yml/badge.svg)](https://github.com/ClickPM/dsh-acp-interactive/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

在 **T3 Code** 里选择 DeepSeek 模型和思考强度，评审计划，调用项目技能，跟踪工具与子任务。`dsh-acp-interactive` 通过 T3 内置的 `acpRegistry` 驱动连接 DeepSeek Harness。T3 负责交互，Harness 在运行代理的机器上执行工具、处理审批并保存会话。

**2.0.0** 将 T3 Code 作为首要客户端，随包提供 **DSH Clawd** 粒子主题。启动器已包含所需的 Harness 插件和 Cordis 配置，无需下载 Harness 源码。项目由社区独立维护，与 DeepSeek 和 T3 Code 均无隶属关系。

## 安装或升级

在运行代理的机器上安装 Node.js `22.19.0` 及以上的 22.x 版本，或 Node.js `24` 及以上版本。远端工作区需要在远端安装。

```sh
npm install --global deepseekharness-acp-interactive@2.0.2
dsh-acp-interactive install-t3
dsh-acp-interactive --setup
```

首次配置时，按提示输入 DeepSeek API Key。输入不会回显，密钥由 Harness 凭据服务保存。若该进程已能读取 `DEEPSEEK_API_KEY`，可以跳过 `--setup`。

从 1.x 升级时可沿用原命令、凭据和会话目录。重启 T3 中的代理进程，让新版本生效。

## 在 T3 Code 中使用

运行一键安装命令即可自动将 `dsh-acp-interactive` 注册到本机 T3 Code：

```sh
dsh-acp-interactive install-t3
```

该命令会先检测本机是否已安装 T3 Code（未安装时明确提示且不会创建任何文件），按 macOS、Linux 或 Windows 自动解析正确的启动命令与参数，并原子更新 `$T3CODE_HOME/userdata/settings.json` 中的 `providerInstances["dsh-acp-interactive"]`，保留其他提供商配置与当前主题不变。可选参数：`--t3-home <dir>`、`--instance-id <id>`、`--name <label>`。

### 手动配置

以下菜单路径以 T3 Code `0.1.15`+ 为准。

1. 打开 **Settings → Providers → Add provider → Show more → Use local command**。
2. 按下表填写可执行文件和参数。表中的命令在代理所在机器的终端运行，把输出的绝对路径填入 T3。
3. 建议将 **Instance ID** 设为 `dsh-acp-interactive`，方便主题准确识别。保存后新建线程，在模型选择器中选中该实例和模型。

| 平台 | 查找可执行文件 | 查找启动参数 |
| --- | --- | --- |
| macOS / Linux | `command -v dsh-acp-interactive` | 留空 |
| Windows PowerShell | `(Get-Command node.exe).Source` | `Join-Path (npm root -g) 'deepseekharness-acp-interactive/lib/bin.js'` |

Windows 上直接启动 `node.exe`，将 `lib/bin.js` 的完整路径作为**单个参数**传入，即使路径包含空格。T3 的本地命令入口不接受 `.cmd` 或 `.bat` 启动器。`--setup` 仅用于配置凭据，请勿放进启动参数。

## 在一个线程里完成开发任务

例如，先在 Plan 模式下发送「检查这个仓库的测试，找出最慢的一组，给出优化计划」。评审时可以直接写修改意见。明确批准计划后，Harness 才会退出计划模式，文件写入和命令执行仍受原权限策略约束。

| 操作 | T3 中的行为 |
| --- | --- |
| 切换模型和思考强度 | 模型直接保留原始显示名称，并使用唯一路由 ID 切换。`Default` 使用提供商默认值，`Off` 仅在模型支持时显示。切换在下一次模型请求生效。 |
| 回答问题 | 单选题的选项和「其他」输入框位于同一张卡片。多选题保留独立补充栏。 |
| 调用技能 | 从 **Skills** 选择 `$name`。执行前按当前目录和会话重新校验，真实命令与技能重名时命令优先。 |
| 检查工具与子任务 | 查看文件差异、终端结果和会话 MCP 工具来源。嵌套子任务汇总到父卡片，取消时一并中断。 |
| 继续长任务 | 使用 `/compact` 压缩上下文并刷新用量。长日志卡片保留尾部，持久记录和模型输入仍保留完整工具输出。 |

还可使用 `/plan`、`/permission`、`/goal` 和 `/feedback`。Harness 的 `Permission` 管理沙箱与审批，和 T3 自身的权限设置相互独立。

## 内置 T3 主题

[下载 DSH Clawd](https://github.com/ClickPM/dsh-acp-interactive/releases/download/v2.0.2/dsh-clawd.json) · [查看主题源码](integrations/t3/dsh-clawd.json) · [下载 SHA-256 校验清单](https://github.com/ClickPM/dsh-acp-interactive/releases/download/v2.0.2/SHA256SUMS.txt)

在使用 T3 界面的设备上，打开 **Settings → Themes**，导入并启用 `dsh-clawd.json`。全局安装的 npm 包也包含同一文件，位于 `npm root -g` 返回的目录下的 `deepseekharness-acp-interactive/integrations/t3/dsh-clawd.json`。

- **鲸鱼图标只替换本项目的通用 ACP 图标。** 模型选择器只匹配实例 ID `dsh-acp-interactive`。已有图标、账号徽标、输入框图标和其他实例均保持原样。
- 明暗配色、紧凑布局、思考强度滑轨和粒子效果适用于整个主题。可选档位由模型提供。系统开启减少动态效果时，粒子动画停用。
- 安装或更新 npm 包不会自动切换主题。若已导入旧版主题，请重新导入新版 JSON。

## 配置与数据

默认数据目录为 `~/.dsh`，可通过 `DSH_HOME` 指定。多个 T3 实例需要独立的模型目录或凭据时，可为每个代理进程设置不同的 `DSH_HOME`。

| 路径 | 用途 |
| --- | --- |
| `cordis.patch.yml` | 自定义模型提供商和 MCP 服务。文件缺失或为空时回退到旧版 `settings.yaml`。 |
| `.credentials.yaml` | Harness 管理的凭据。自定义提供商的 `apiKeyEnv` 应与对应的凭据引用名一致。 |
| `acp-sessions/` | 按工作目录保存 JSONL 会话。可用 `DSH_ACP_SESSIONS_ROOT` 单独更改位置。 |

无 MCP 的 T3 目录探针可切换模型和思考档位，关闭后不会留下空会话。会话 MCP 支持 stdio 与 Streamable HTTP。同名服务以当前会话传入的配置为准，其他会话不受影响。

## 使用提示

- **找不到模型或思考档位**　T3 Code `0.1.15` 最多列出 256 个模型，会过滤编码后超过 128 个字符的路由 ID。默认模型没有思考档位时，首次发现可能逐个探测其他模型。
- **图片被拒绝**　请切换到声明支持图片的模型。自定义模型需要在目录条目中配置 `inputModalities: [text, image]`。
- **希望展示技能名而不调用它**　T3 以纯文本发送技能。手写独立的 `$name` 也会触发可用技能，展示示例时请用反引号包裹。Harness 重放历史时会显示转换后的 `/name`。

## 文档与开发

[行为参考](docs/reference.md) · [T3 适配与验证记录](docs/agent-notes/2026-12-11-t3-code.md) · [路线图](docs/roadmap.md) · [更新日志](CHANGELOG.zh.md)

本版本基于 DeepSeek Harness `0.3.0-rc.1` 和 ACP SDK `1.4.0`。同一启动器仍支持 [Zed 等 ACP v1 客户端](docs/compatibility.md)。

### 验证与 ACP Registry

[持续集成](https://github.com/ClickPM/dsh-acp-interactive/actions/workflows/ci.yml) 在 Linux、macOS 和 Windows 上构建测试，并在仓库外安装打包产物。[Registry 认证检查](https://github.com/ClickPM/dsh-acp-interactive/actions/workflows/registry-auth.yml) 使用 ACP Registry 的脚本校验[清单](registry/agent.json)、[图标](icon.svg)和已发布 npm 包的认证握手。可在本地运行以下检查。

```sh
npm ci
npm run typecheck
npm test
npm run check:profile
npm run check:registry
npm run verify:packed
```

运行 `npm run test:harness` 时，将 `DSH_HARNESS_ROOT` 指向官方仓库的只读副本，默认路径为 `../deepseek-harness`。兼容性测试使用[固定基线](config/upstream-baseline.json)。

[MIT 许可证](LICENSE)
