# P2：T3 Code 长任务、MCP 工具卡片身份、子代理取消与隔离验证

2026-12-11 · 基线 `1.5.1` · Harness `0.2.2-rc.5` · 参考 [T3 Code 0.1.15](https://github.com/pingdotgg/t3code/tree/4a68c84103da3859d8b363a009216590b1b795ed)

## 会话 MCP 工具归属

[T3 的身份解析](https://github.com/pingdotgg/t3code/blob/v0.1.15/packages/provider-acp/src/server/runtimeModel.ts#L1183-L1260) 读取卡片中的 `_meta.serverId` 与 `_meta.toolName`。仅按标题切分会把 `team__docs` 这样的服务器名拆错，还可能给同名普通工具加上错误身份。

[会话 MCP 适配](../../src/mcp.ts) 为每个服务器创建独立的 Cordis 上下文。Harness 以 Fiber 标识状态单元，共用一个 Fiber 会导致同会话内第二个服务启动冲突。服务按配置顺序启动，失败时一起回收。关闭时等待全部服务，即使其中一个报错。每个上下文只代理本服务器需要的工具注册接口。

注册时用已知的完整服务器名移除前缀，按注册代次撤销映射。实时调用将映射绑定到 `callId`，开始和结果使用同一身份。元数据仅包含这两个字段，不复制环境变量、URL 或认证头。

- Harness 对包含特殊字符或整体超过 64 字符的工具名附加 12 位摘要，注册对象没有原名。匹配该后缀时省略身份元数据，原名碰巧以相同格式结尾的工具也会使用普通卡片。
- 全局补丁 MCP、历史重放及普通工具都缺少这次会话的注册证据，保留原有标题。T3 仍可能自行解析标题。

[回归测试](../../tests/mcp.spec.ts) 覆盖同会话多个服务、同名遮蔽、代次更新、特殊名称、凭据隔离、历史重放和关闭失败。

## 子任务与取消

[子任务卡片](../../src/subagents.ts) 保持父调用与子树的对应关系。直属子任务先结束时，卡片继续收集后代的结束事件。已结束的直属任务即使仍在等父工具结果，也不会被再次中断。

[取消路径](../../src/index.ts) 用精确的祖先 agent 请求中断。取消期间新启动的后代也会收到中断。后代结束时再次取消父代理，避免结算唤醒触发额外模型请求。普通取消通过 Harness 的 `waitForTreeWork` 等待任务树，再等父代理空闲和输出发送完毕。关闭时用 `drainDescendants`。卡片缺失或父工具结果迟到不会阻塞取消。

[子任务测试](../../tests/subagents.spec.ts) 覆盖并发根代理、嵌套任务、抢先结束和延迟启动。DSH 子任务仍显示在父卡片中，可跳转的子线程和跨进程独立控制需与 T3 协同。

## 长日志和上下文用量

T3 0.1.15 对一般工具内容[保留末尾 8,000 字符](https://github.com/pingdotgg/t3code/blob/v0.1.15/packages/provider-acp/src/server/runtimeModel.ts#L662-L663)。为降低大日志的传输开销，[卡片投影](../../src/presentation.ts) 只在 T3 连接上将普通工具和终端输出的预览限制为末尾 32,768 个 UTF-16 代码单元，另加截断提示。切点避免拆开代理对。结构化 diff、其他客户端、会话日志和模型输入保持原样。存储与模型上下文的裁剪仍由 Harness 管理。

成功压缩后，旧请求的 token 数已过时。[用量投影](../../src/usage.ts) 在已知窗口大小且已组合 `tokenMeter` 时读取 `measure(session).totalTokens`，发送新的 `usage_update`。这是本地计量值，下一次供应商样本会取代它。失败的压缩保持原有用量。重载会比较最后一次成功压缩与最后一次供应商样本的顺序，恢复计划和标题，跳过内部检查点。

## Preview 归属与验证范围

[T3 的 ACP 桥接](https://github.com/pingdotgg/t3code/blob/v0.1.15/packages/provider-acp/src/server/adapter.ts#L1346-L1357) 设置 `T3CODE_THREAD_ID`，[预览服务](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/server/src/preview/PortScanner.ts#L80-L85) 据此关联线程。Harness 的 `scrubbedParentEnv()` 保留此标记。适配器不改写全局环境，也不将线程标记用于授权。

[长任务与隔离测试](../../tests/p2-long-tasks-and-isolation.spec.ts) 验证真实 `/compact`、重载、长日志的模型输入和卡片差异。Unix 测试还分别验证了同一进程两个 ACP 会话的独立工作目录，以及两个独立进程启动本地 HTTP 服务并单独停止的行为。单进程中的多个会话共享进程级线程标记。Windows 的服务进程路径与 T3 桌面 Preview 面板尚未实测。
