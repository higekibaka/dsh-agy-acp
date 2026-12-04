# 变更日志

## [0.2.0] - 2026-12-04

**破坏性变更：** 0.2.0 按 Google Antigravity 服务条款第 6 条从零重写，采用 Route A：启动未经修改的官方 `agy acp`，由它负责模型、工具和权限请求。npm 上的 0.1.x（0.1.0～0.1.3）使用 SQLite token ledger 和四层权限门禁，已不再维护。两套架构不兼容，不提供旧配置或数据迁移路径。

- **主聊天**：`agy-acp/<model>` 通过标准输入输出交换 JSON-RPC 2.0 消息（NDJSON）。只转发用户内容，过滤跨块、嵌套或未闭合的 `<system-reminder>` 及运行时上下文；不转发 DSH 的系统提示、工具表和工具历史，也不输出工具调用块。图片由宿主授权的 `attachments.readImageRequest` 提供，单张不超过 1 MiB。支持跨重启续接会话、污染会话隔离、无法判明 Plan 模式时收紧权限，以及按请求用途缓存标题。
- **桌面交互**：审批栏可展开脱敏后的完整命令或查看编辑差异。右侧面板显示工具时间线、Token 用量、生成速度、缓存命中率和上下文占用，并支持中断。套餐额度来自官方 `agy -p /usage`，缓存五分钟。顶栏显示当前状态，每轮末尾附摘要；插件详情页的八项设置支持热更新。
- **Swarm 协作**：可选服务 `ctx.agyAcp` 提供 `normalizeModelSpec`、`peekModels`、`listModels`、`runDirectTurn` 和 `stopWorker`。队友继承父沙盒限制；工作区写入按真实路径校验，不自动选择永久授权。`autoApproveToolNames` 仅对白名单工具生效。
- **打包与发布**：公开包名为 `dsh-agy-acp`，保留本地 Route A 实现的 Cordis 条目 ID `local-dsh-agy-acp`。新增 Linux CI 离线单测入口和支持 OIDC、来源证明的 GitHub Actions 发布流程。
