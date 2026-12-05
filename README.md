# dsh-agy-acp

DeepSeek Harness (DSH) 的合规 Google Antigravity ACP（路线 A）插件：通过启动**未修改的官方 `agy acp`**（JSON-RPC 2.0 over stdio / NDJSON），在 DSH 主界面直接驱动 Antigravity 原生 Agent Loop，并向 `dsh-agy-swarm` 提供可选的 `ctx.agyAcp` 协同后端。

## 安装

先安装并登录官方 `agy` CLI，确认 `agy acp` 可用。0.2.0 上线后，在 DSH Profile 项目中安装：

```sh
npm install dsh-agy-acp@0.2.0
```

将 `dsh-agy-acp` 加入该 Profile 的 bundle 列表。npm 上的 0.1.x 是不兼容的旧架构，配置和数据不能迁移。详见[变更日志](./docs/changelog.md)。

## 架构概览（路线 A）

- **Provider 路由**：在 DSH 模型选择器暴露 `agy-acp/<model>`（例如 `agy-acp/gemini-4-neon-high`、`agy-acp/claude-opus-5-5-high`），动态同步 `agy acp` 的 `models.availableModels`。
- **原生 Agent Loop**：用户输入（文本 / 图片）经 `AgyAcpAdapter` 发往官方 `agy acp` 的 `session/prompt`，由 AGY 自主完成思考、工具调用、编辑与最终回复。
- **实时流式呈现与交互审批**：
  - `agent_thought_chunk` → DSH `reasoning-delta`（并可按配置附加单行 `[AGY Tool]` 进度摘要）
  - `agent_message_chunk` → DSH `text-delta`
  - `tool_call` / `tool_call_update` / `session/request_permission`（含编辑类 `diff` 与动态 `options[]`）→ 经 `dsh-agy-acp` Typert 实时流推送至主输入框上方审批 Dock 与右侧栏轨迹面板（`dsh-resource://agy-acp/<sessionId>`）
  - 辅助调用（如 DSH 会话标题生成，带 `options.purpose`）**绝不启动 AGY 轮次**：仅 `/title` 类用途返回已缓存的 `session_info_update.title`，其余用途直接返回空 `stop`，绝不污染主会话上下文与工具时间线。
- **断线无感续连**：持久化 DSH `sessionId ↔ acpSessionId` 映射；进程意外退出或重启后优先经 `session/resume`（零历史重放）恢复会话，必要时自动回退 `session/new`。

## Antigravity ToS 第 6 条合规边界

本插件严格遵守新版 Google Antigravity ToS 第 6 条要求：

1. **未修改官方运行时**：仅通过 `child_process.spawn`（强制 `windowsHide: true`、`stdio: ['pipe','pipe','pipe']`）拉起本地官方 `agy acp`，绝不读取/提取/缓存 OAuth token，绝不修改官方二进制或轮换账号。
2. **禁止 Raw Model Proxy（第 6(b) 条）**：
   - `AgyAcpAdapter.stream()` **完全忽略** DSH 传入的 `options.system`、`options.tools`、`options.toolHistory` 以及 DSH `system` / `developer` / `tool` / `runtime-context` 消息；
   - **绝不** emit 会驱动 DSH 宿主工具执行器的 `tool-call` chunk；
   - 仅将当前轮最新用户消息与附件交给 `agy acp`，由 AGY 原生 loop 独立执行。
3. **Swarm 合规协同**：向 `dsh-agy-swarm` 暴露 `ctx.agyAcp`（`normalizeModelSpec`、`peekModels`、`listModels`、`runDirectTurn`、`stopWorker`），通过官方 ACP `session/new` 的 `mcpServers` 注入标准 Stdio MCP Server，由官方 `agy acp` 完成全部协作轮次。
   > **注意**：`agy-acp/*` 为合规 UI / 子代理通道，严格遵循 ToS 第 6(b) 条不向 AGY 暴露 DSH 原生工具（如 `swarm`、`post_message`、`swarm_wait`），因此**只能用作 Swarm Worker 队友，不能充当 Swarm 协调员主模型**。

## 配置项（全部支持 `.volatile()` 热更新）

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `agyExecutable` | `string` | `""` | 自定义 `agy` 可执行文件路径；留空自动查找 `%LOCALAPPDATA%\agy\bin\agy.EXE` 或 `PATH` |
| `defaultMode` | `"default" \| "accept-edits" \| "auto" \| "plan"` | `"default"` | 主会话默认权限模式（DSH 开启 Plan 模式时自动切为 `plan`） |
| `autoApproveReadOnly` | `boolean` | `true` | 自动放行只读工具（ACP `read` / `search` / `fetch` 及下方精确白名单内的只读 MCP 工具）；编辑、命令执行和其他工具仍按模式拦截或弹审批卡 |
| `readOnlyMcpTools` | `string[]` | `[]` | 精确只读 MCP 工具白名单（`serverName/toolName`，默认空、严格 fail-closed、禁止通配符及 `dsh_swarm_bridge*`），用于让 `plan` / 只读沙盒下的只读 MCP 工具（经 `call_mcp_tool` 报 `execute` 时）安全放行 |
| `showToolProgressInReasoning` | `boolean` | `true` | 在主界面思考区（`reasoning-delta`）附带紧凑单行 `[AGY Tool]` 进度摘要 |
| `processPerSession` | `boolean` | `false` | 是否启用 `--process-per-session` 强隔离（默认单进程多会话，新建会话仅约 18ms） |
| `customAgent` | `string` | `""` | 非空时向 `agy acp` 传入 `--agent <name>` |
| `permissionTimeoutMs` | `number` | `300000` | 交互式权限审批等待超时（ms），超时自动回 `cancelled` 防止挂起 |
| `requestTimeoutMs` | `number` | `600000` | 单轮 ACP 活动空闲超时（ms；收到 `session/update` 自动续期，审批等待期间暂停）。若 AGY 需要执行超过 10 分钟且无输出的静默构建命令，可在设置页调高（最高 1 小时 / `3600000`） |

## 本地校验与测试

```powershell
# 语法检查
npm run check

# 离线确定性单元测试（Windows 受限沙盒须加 --test-isolation=none）
node --test --test-isolation=none test/acp-client.test.mjs test/adapter.test.mjs test/service.test.mjs test/client.test.mjs

# Linux CI
npm run test:ci
```

许可：[MIT](./LICENSE)。
