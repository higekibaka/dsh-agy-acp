# 变更日志

## [0.2.3] - 2026-12-06

### 新增 · 通用主会话每轮扩展槽与双向桥隔离

- **通用主会话每轮扩展契约（零业务耦合）**：`src/service.js` 新增 `registerChatTurnProvider(id, provider)`、`resolveChatTurnExtensions(turnContext)`、`hasMappedAcpSession(dshSessionId)` 与 `hasActiveChatTurn(dshSessionId)`；`runChatTurn` 支持按轮传入标准 ACP `mcpServers` 与精确 `autoApproveToolNames` 白名单；`src/adapter.js` 新增同会话并发重入前置短路保护（`_preparingChatSessions` + `hasActiveChatTurn`）、受控 `acceptMessage` 中继放行、可选 `promptPreambles` 拼接及全退出路径 `finally` `dispose()` 兜底，严格保持 Antigravity ToS 第 6 条（零转发 DSH `system` / `tools` / `toolHistory`）。
- **双向 Swarm MCP 桥强隔离**：`src/protocol.js` 与 `src/service.js` 同步扩展桥前缀拦截覆盖 `dsh_swarm_bridge*` 与 `dsh_swarm_coord*`（含直连名、`<server>/<tool>` 斜杠形态与 `call_mcp_tool` 包装调用），主会话仅对本轮精确白名单单次放行 `allow_once`，未授权或跨会话/跨角色的桥调用一律硬拒绝。
- **补齐回归测试**：`test/adapter.test.mjs` 与 `test/service.test.mjs` 新增纯内存扩展槽、ToS 6(b) 全量 6 类注入零泄漏、同会话并发重入防吊销与双向桥隔离单测。

## [0.2.2] - 2026-12-06

### 兼容性与只读权限增强 · 纯只读工具类型与精确只读 MCP 白名单

- **扩展纯只读 ACP 工具类型集合**：`src/protocol.js` 新增 `READ_ONLY_TOOL_KINDS`（`read` / `search` / `fetch`）与 `isReadOnlyToolKind`，主会话与 Swarm 后台非交互轮次在 `plan` / `read-only` / `workspace-write` 与 `autoApproveReadOnly` 下统一放行上述三类纯只读工具；`edit` / `delete` / `move` / `execute` / `other` 保持原有严格拦截。
- **新增精确只读 MCP 白名单（`readOnlyMcpTools`，默认 `[]`，严格向后兼容）**：
  - 支持用户显式声明 `serverName/toolName` 精确条目（拒绝通配符、非法格式及 `dsh_swarm_bridge*` 任何前缀；`args`/`rawInput` 双源或别名字段冲突一律 fail-closed），兼容 `call_mcp_tool`（上报 `kind: 'execute'` 时）与直连展平工具名（`mcp_<server>_<tool>` / `<server>/<tool>`），解决只读 `plan` / 沙盒队友调用只读 MCP 工具（如文档/知识库检索）被误拒的问题。
  - 同步补充 Schemastery `.volatile()` 配置定义、桌面端插件详情页多行编辑与校验 UI（9 项设置完整重置回滚）、中英文 locale 文案、[README.md](../README.md) 配置说明及离线回归测试（`48/48 pass`）。

## [0.2.1] - 2026-12-04

### 修复与安全加固 · 桌面端 Plan 模式投影读取与跨队友 Swarm 桥隔离

- **修复 DSH 桌面端主会话 Plan 模式漏检**：`src/adapter.js` 的 `readHostPlanMode` 在 `planMode` 服务被 Agent Preset 的 `isolate: { planMode: true }` 隔离返回 `null`/`undefined` 时，回退读取宿主平面 `ctx.sessionProjections.snapshot(agent.session, ['plan']).values.plan`（支持 `{ active, pending }` 判定与异常/脏值 fail-closed，兼容未注册 `plan` 投影的极简宿主），补齐桌面端主会话开启 `/plan` 时的只读模式联动。
- **加固共享 `agy acp` 进程下的跨队友 Swarm 桥隔离**：`src/service.js` 新增 `isSwarmBridgeToolReference`，在 `_decideDirectTurnPermission`（命中本轮 `autoApproveToolNames` 白名单之后）与主会话 `_handlePermissionRequest` 中，对所有未获本轮白名单授权但指向 `dsh_swarm_bridge` / `dsh_swarm_bridge_*`（直连名或 `call_mcp_tool` 包装参数）的调用一律硬拒绝（`{ outcome: 'cancelled' }`），彻底杜绝 `danger-full-access` + `auto` 模式或主会话 `defaultMode: "auto"` 下跨调同伴留言板桥。
- **补齐回归测试**：在 `test/adapter.test.mjs` 与 `test/service.test.mjs` 新增桌面端 `sessionProjections` 回退矩阵、每轮唯一 `mcpServers[0].name` + 闭包白名单 `resumeSession` / `newSession` 联调与跨队友桥硬拒绝回归。

## [0.2.0] - 2026-12-04

**破坏性变更：** 0.2.0 按 Google Antigravity 服务条款第 6 条从零重写，采用 Route A：启动未经修改的官方 `agy acp`，由它负责模型、工具和权限请求。npm 上的 0.1.x（0.1.0～0.1.3）使用 SQLite token ledger 和四层权限门禁，已不再维护。两套架构不兼容，不提供旧配置或数据迁移路径。

- **主聊天**：`agy-acp/<model>` 通过标准输入输出交换 JSON-RPC 2.0 消息（NDJSON）。只转发用户内容，过滤跨块、嵌套或未闭合的 `<system-reminder>` 及运行时上下文；不转发 DSH 的系统提示、工具表和工具历史，也不输出工具调用块。图片由宿主授权的 `attachments.readImageRequest` 提供，单张不超过 1 MiB。支持跨重启续接会话、污染会话隔离、无法判明 Plan 模式时收紧权限，以及按请求用途缓存标题。
- **桌面交互**：审批栏可展开脱敏后的完整命令或查看编辑差异。右侧面板显示工具时间线、Token 用量、生成速度、缓存命中率和上下文占用，并支持中断。套餐额度来自官方 `agy -p /usage`，缓存五分钟。顶栏显示当前状态，每轮末尾附摘要；插件详情页的八项设置支持热更新。
- **Swarm 协作**：可选服务 `ctx.agyAcp` 提供 `normalizeModelSpec`、`peekModels`、`listModels`、`runDirectTurn` 和 `stopWorker`。队友继承父沙盒限制；工作区写入按真实路径校验，不自动选择永久授权。`autoApproveToolNames` 仅对白名单工具生效。
- **打包与发布**：公开包名为 `dsh-agy-acp`，保留本地 Route A 实现的 Cordis 条目 ID `local-dsh-agy-acp`。新增 Linux CI 离线单测入口和支持 OIDC、来源证明的 GitHub Actions 发布流程。
