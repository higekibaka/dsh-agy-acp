# 变更日志

## [0.2.7] - 2026-12-19

### 新增

- `src/protocol.js` 的静态兜底目录 `DEFAULT_KNOWN_MODELS` 与 `MODEL_ALIASES` 补齐 `Gemini Helium` 四档（`gemini-helium-{high,xhigh,medium,low}` 与 `helium` 短别名），使冷启动未探测前的 `peekModels()` 即可发现 Helium（保留 `hydrogen` 向后兼容）。

## [0.2.6] - 2026-12-13

### 修复

- 修复 DSH 0.3 RC1 下图片因缺少 `maxImageBytes`、`imageTargetBytes` 被静默替换成文字占位的问题。投影与附件读取共用等比缩放和 1 MiB 编码上限，保留旧版 `maxBytes`。新增严格附件校验、实际图像块和投影一致性测试。

## [0.2.5] - 2026-12-12

### 安全与测试加固 · `kb_inspect` 参数级只读闸门与沙盒/子进程测试分流

- **`readOnlyMcpTools` 新增 `kb_inspect` 参数级守卫**：`src/service.js` 在 `matchesReadOnlyMcpAllowlist` 及主会话 / Swarm 后台权限判官处同步引入 `isKbInspectArgsReadOnly` 与 `isBlockedKbInspectWriteCall`：当命中 `kb_inspect`（含 `call_mcp_tool` 包装、`mcp_<server>_kb_inspect`、`<server>/kb_inspect` 与直连 `kb_inspect`）且 `mode === 'sync'`（大小写不敏感）而未严格传入布尔值 `dry_run: true` 时一律拦截（即使 ACP 上报只读 `toolKind` 亦拒绝自动放行），同时继续放行 `stats` / `context` / `relations` / `trace` 与 `sync` + `dry_run: true`；对缺失参数、畸形 JSON 或 `args`/`rawInput` 双源冲突严格 fail-closed。
- **拆分 `test:sandbox` 与 `test:spawn` 测试脚本**：`package.json` 新增 `npm run test:sandbox`（零 `child_process.spawn` 纯内存单测）与 `npm run test:spawn`（真实子进程集成测试），`npm test` 保持运行全量套件。
- **补齐 Swarm 后台成员权限文档**：`README.md` 新增「后台成员的权限（Swarm 协同）」小节，完整说明父会话有效权限与 `agy_mode` 映射、逐轮权限收紧边界、后台裁决矩阵（`plan` / `default` / `accept-edits` / `auto` 与 `autoApproveReadOnly`）、`readOnlyMcpTools` 与 `kb_inspect` 参数守卫以及单次批准项要求。

## [0.2.4] - 2026-12-06

### 优化与修复 · 思考与工具展示分家、轮尾可折叠只读工具卡片与上下文占用归一

- **思考区默认保持纯净（严守 Antigravity ToS 第 6(b) 条，绝不向主聊天流 emit `tool-call` chunk）**：将 `showToolProgressInReasoning` 默认值由 `true` 调整为 `false`（`src/protocol.js`、`client.js`、设置页提示与 `locale/*.json` 同步更新，仍保留该热更新开关供用户按需手动开启）。
- **升级轮尾摘要卡片（`conversation.chat.turnTail` · `AcpTurnTailCard`）**：收起态保持紧凑一行胶囊（含模型、工具数、耗时、速度、Token、缓存命中率、拒绝/失败徽章及「查看工具轨迹 →」）；当本轮存在工具调用时新增「展开/收起工具明细」按钮，展开后在主聊天流内渲染纯展示型只读工具明细列表（按顺序呈现状态徽章、工具类型/名称、规范化标题、耗时与脱敏错误摘要，点击单条或按钮均可直达右侧栏查看完整参数与 Diff）；清晰区分历史轮次（`T<n>` 标记）与最新轮次，0 工具轮次不渲染多余展开控件；前端只读白名单校验正则同步对齐后端 `dsh_swarm_(?:bridge|coord)` 前缀规则。
- **修复多跳工具循环导致 DSH 主输入框误报上下文 100% 满载**：`src/protocol.js` 新增 `normalizeHostUsageForContext`（最大余数法按原比例精确归一缩放，零舍入漂移），`src/service.js` 在单轮 `runChatTurn` 跟踪本轮 `usage_update` 的 `turnContextUsed`：当本轮存在 `contextUsed > 0` 且整轮累计 prompt 输入（`inputTokens + cacheReadTokens + cacheWriteTokens`）大于 `contextUsed` 时，仅将发往 DSH 宿主的 `type: 'usage'` 按原比例归一使三者之和等于 `contextUsed`（`totalTokens` 同步自洽），单跳或无 `contextUsed` 轮次保持原值不变；右侧栏 `rec.usage` 与 `lastTurn.usage` 继续精确累计整轮真实计费消耗。
- **加固轮次隔离与会话重置状态**：`src/service.js` 新增单调递增 `_allocateTurnIndex`，使异常/超时/取消轮次后重试不会发生 `turnIndex` 碰撞而把上一轮失败工具混入新成功轮卡片；`contextReset` 重建新 ACP 会话时同步清零陈旧 `rec.usage.contextUsed`。
- **补充离线回归测试（54/54 全绿）**：在 `test/mock-acp-server.mjs`、`test/adapter.test.mjs`、`test/service.test.mjs` 与 `test/client.test.mjs` 补齐默认关闭思考区工具进度、多跳上下文归一且右侧栏保留真实账单、单调 `turnIndex` 与 `contextReset` 清零、`AcpTurnTailCard` 展开/收起/历史轮次隔离/错误脱敏/0 工具守卫及 `dsh_swarm_coord` 前端校验单测。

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
