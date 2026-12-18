# dsh-agy-acp

DeepSeek Harness (DSH) 的合规 Google Antigravity ACP（路线 A）插件：通过启动**未修改的官方 `agy acp`**（JSON-RPC 2.0 over stdio / NDJSON），在 DSH 主界面直接驱动 Antigravity 原生 Agent Loop，并向 `dsh-agy-swarm` 提供可选的 `ctx.agyAcp` 协同后端。

## 安装

先安装并登录官方 `agy` CLI，确认 `agy acp` 可用。0.2.0 上线后，在 DSH Profile 项目中安装：

```sh
npm install dsh-agy-acp@latest
```

将 `dsh-agy-acp` 加入该 Profile 的 bundle 列表。npm 上的 0.1.x 是不兼容的旧架构，配置和数据不能迁移。详见[变更日志](./docs/changelog.md)。

## 架构概览（路线 A）

- **Provider 路由**：在 DSH 模型选择器暴露 `agy-acp/<model>`（例如 `agy-acp/gemini-4-neon-high`、`agy-acp/gemini-helium-high`、`agy-acp/claude-opus-5-5-high`），动态同步 `agy acp` 的 `models.availableModels`。
- **原生 Agent Loop**：用户输入（文本 / 图片）经 `AgyAcpAdapter` 发往官方 `agy acp` 的 `session/prompt`，由 AGY 自主完成思考、工具调用、编辑与最终回复。
- **实时流式呈现与交互审批**：
  - `agent_thought_chunk` → DSH `reasoning-delta`（默认保持思考区纯净，不再混入工具日志；可按需开启 `showToolProgressInReasoning` 附加单行 `[AGY Tool]` 进度摘要）
  - `agent_message_chunk` → DSH `text-delta`
  - `tool_call` / `tool_call_update` / `session/request_permission`（含编辑类 `diff` 与动态 `options[]`）→ 经 `dsh-agy-acp` Typert 实时流推送至主输入框上方审批 Dock、每轮末尾可折叠只读工具明细卡片（`conversation.chat.turnTail`，收起态紧凑一行胶囊、有工具时可就地展开只读列表）与右侧栏轨迹面板（`dsh-resource://agy-acp/<sessionId>`）
  - **上下文窗口占用归一**：多跳工具循环结束时，右侧栏 `usage` 与 `lastTurn.usage` 精确保留整轮真实累计计费消耗；上报给 DSH 宿主单条消息的 `type: 'usage'` 在已知本轮 `contextUsed` 且累计 prompt 输入大于 `contextUsed` 时，按原比例归一缩放 `inputTokens` / `cacheReadTokens` / `cacheWriteTokens` 使三者之和等于 `contextUsed`（`totalTokens` 同步自洽），避免 DSH 主输入框上下文进度条误判为 100% 满载。
  - 辅助调用（如 DSH 会话标题生成，带 `options.purpose`）**绝不启动 AGY 轮次**：仅 `/title` 类用途返回已缓存的 `session_info_update.title`，其余用途直接返回空 `stop`，绝不污染主会话上下文与工具时间线。
- **断线无感续连**：持久化 DSH `sessionId ↔ acpSessionId` 映射；进程意外退出或重启后优先经 `session/resume`（零历史重放）恢复会话，必要时自动回退 `session/new`。

## 图片附件

图片投影和实际传给 AGY 的预览使用同一份参数：长边最多 2048 像素，不放大小图，单图编码上限 1 MiB。兼容 DSH 0.3 RC1 与旧版附件字段。仍只通过宿主附件服务读取；读取失败时保留文字占位，不直接读盘。

## Antigravity ToS 第 6 条合规边界

本插件严格遵守新版 Google Antigravity ToS 第 6 条要求：

1. **未修改官方运行时**：仅通过 `child_process.spawn`（强制 `windowsHide: true`、`stdio: ['pipe','pipe','pipe']`）拉起本地官方 `agy acp`，绝不读取/提取/缓存 OAuth token，绝不修改官方二进制或轮换账号。
2. **禁止 Raw Model Proxy（第 6(b) 条）**：
   - `AgyAcpAdapter.stream()` **完全忽略** DSH 传入的 `options.system`、`options.tools`、`options.toolHistory` 以及 DSH `system` / `developer` / `tool` / `runtime-context` 消息；
   - **绝不** emit 会驱动 DSH 宿主工具执行器的 `tool-call` chunk；
   - 仅将当前轮最新用户消息与附件交给 `agy acp`，由 AGY 原生 loop 独立执行。
3. **Swarm 合规协同（支持主会话协调员 + 外部队友）**：向 `dsh-agy-swarm` 暴露 `ctx.agyAcp`（`normalizeModelSpec`、`peekModels`、`listModels`、`runDirectTurn`、`stopWorker`，以及通用的每轮扩展槽 `registerChatTurnProvider`）。无论主会话还是外部队友，均通过官方 ACP 标准 `mcpServers` 注入 Stdio MCP Server，由官方 `agy acp` 原生循环完成全部协作轮次，依然严格遵守 ToS 第 6(b) 条（绝不向 AGY 转发 DSH `options.system` / `options.tools` / `options.toolHistory`）。

## 配置项（全部支持 `.volatile()` 热更新）

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `agyExecutable` | `string` | `""` | 自定义 `agy` 可执行文件路径；留空自动查找 `%LOCALAPPDATA%\agy\bin\agy.EXE` 或 `PATH` |
| `defaultMode` | `"default" \| "accept-edits" \| "auto" \| "plan"` | `"default"` | 主会话默认权限模式（DSH 开启 Plan 模式时自动切为 `plan`） |
| `autoApproveReadOnly` | `boolean` | `true` | 自动放行只读工具（ACP `read` / `search` / `fetch` 及下方精确白名单内的只读 MCP 工具）；编辑、命令执行和其他工具仍按模式拦截或弹审批卡 |
| `readOnlyMcpTools` | `string[]` | `[]` | 精确只读 MCP 工具白名单（`serverName/toolName`，默认空、严格 fail-closed、禁止通配符及 `dsh_swarm_bridge*`），用于让 `plan` / 只读沙盒下的只读 MCP 工具（经 `call_mcp_tool` 报 `execute` 时）安全放行 |
| `showToolProgressInReasoning` | `boolean` | `false` | 默认关闭以保持主界面思考区纯净；开启后在思考流（`reasoning-delta`）附带紧凑单行 `[AGY Tool]` 进度摘要 |
| `processPerSession` | `boolean` | `false` | 是否启用 `--process-per-session` 强隔离（默认单进程多会话，新建会话仅约 18ms） |
| `customAgent` | `string` | `""` | 非空时向 `agy acp` 传入 `--agent <name>` |
| `permissionTimeoutMs` | `number` | `300000` | 交互式权限审批等待超时（ms），超时自动回 `cancelled` 防止挂起 |
| `requestTimeoutMs` | `number` | `600000` | 单轮 ACP 活动空闲超时（ms；收到 `session/update` 自动续期，审批等待期间暂停）。若 AGY 需要执行超过 10 分钟且无输出的静默构建命令，可在设置页调高（最高 1 小时 / `3600000`） |

## 后台成员的权限（Swarm 协同）

主会话与 Swarm 后台成员的审批路径不同。交互式主会话可按配置请求用户审批；后台成员**不会等待用户点选**，凡不符合自动批准条件的请求均直接拒绝（返回 `cancelled`）。以下说明的是**当 AGY 发起 `session/request_permission` 时，后台成员能否获得批准**，不是对工具可用性、操作系统隔离或命令执行结果的保证。

### 父会话有效权限与成员模式

| 派单时适用的父会话有效权限 | 省略 `agy_mode` | 显式指定时的限制 |
| --- | --- | --- |
| 开启 Plan，或沙盒为 `read-only` | `plan` | `default` 也收紧为 `plan`；拒绝 `accept-edits`、`auto` |
| `workspace-write`，未开启 Plan | `accept-edits` | 拒绝 `auto`；`default` 保留为 `default`；普通 `edit` 须能核实全部目标位于成员工作目录内 |
| `danger-full-access`，未开启 Plan | `accept-edits` | 四种模式均可选；完全访问不等于自动采用 `auto` |

- **有效权限与失败闭环**：经 ACP 协调员桥派单时，取调用方当前策略与授权快照中更严格者；无法解析父沙盒策略时直接拒绝派单。`action:"model"` 省略 `agy_mode` 时保留成员原有模式，不按新建成员的省略规则重算。
- **逐轮核对边界**：每轮派发前会尝试读取在线协调员当前策略，并与成员已保存权限取更严格者（只收紧、不提权，不改写持久化上限）。① 权限在每轮派发前确定，不会中途撤权；② 协调员未加载时沿用已保存权限（查询协调员对象抛错时 fail-closed 降为 `plan`；协调员在线但沙盒策略解析失败时拒绝启动该轮）；③ 非协调员原生成员派单时按调用方权限校验，后续轮次核对在线协调员策略；④ 原先保存为可写的成员临时收紧后，协调员权限放宽可在下轮恢复至原上限，仅持久化本来就是 `plan` 的成员不会自行变为可写（`status.agy_mode` 展示保存值，当轮提示词与实际审批按收紧后有效模式执行）。

### 后台请求裁决矩阵

前提：请求属于有效活动轮次且提供合格的单次批准项，且未命中专属桥或只读 MCP 分类。

| 有效模式与访问级别 | 普通只读（`read`/`search`/`fetch`） | 普通 `edit` | 普通 `execute` | 其他类型（`delete`/`move`/`think`/`other`） |
| --- | --- | --- | --- | --- |
| `plan` / `read-only` | 开启只读自动批准时批准 | 拒绝（含报告与日志） | 拒绝 | 拒绝 |
| `default` / 任意可写访问 | 开启只读自动批准时批准 | 拒绝 | 拒绝 | 拒绝 |
| `accept-edits` / `workspace-write` | 开启只读自动批准时批准 | 批准（至少 1 个可识别目标且全在成员工作目录内） | 拒绝 | 拒绝 |
| `accept-edits` / `danger-full-access` | 批准（不依赖只读开关） | 批准（**不检查**工作目录路径） | 拒绝 | 拒绝 |
| `auto` / `danger-full-access`（仅限完全访问且未开启 Plan） | 批准（不依赖只读开关） | 批准（**不检查**工作目录路径） | 批准 | 批准 |

> `autoApproveReadOnly` 默认开启；关闭时，`plan`、`default` 与 `workspace-write` 下的 `accept-edits` 不再自动批准普通只读请求。`danger-full-access` 下的 `accept-edits` 与 `auto` 按模式规则批准，不依赖该开关。

- **省略模式 ≠ 显式 `default`**：需要只读保证请明确传 `plan`（`default` 在可写父会话下虽同样在后台拒绝写与执行，但不强制切入 AGY 的 `plan` 模式）。不要为写报告或跑一次测试就把成员切到 `auto`。
- **按工具类型判断**：在非 `auto` 模式下，终端列目录命令（如 `ls` / `Get-ChildItem`）仍按 `execute` 拒绝，优先用内置读取/搜索工具；`accept-edits` 仅涵盖精确的 `edit` 类型，不自动涵盖 `delete`/`move`。
- **看板与外部 MCP 分开判断**：本成员专属桥（`dsh_swarm_bridge_<id>`）的 `read_board` / `post_message` 优先精确匹配，`plan` 也能汇报；其他成员桥或协调员桥即使在 `auto` 下也一律硬拒。其余工具按 ACP 上报的 `read`/`search`/`fetch` **或** `readOnlyMcpTools` 精确名单认定为只读，并非要求同时满足。`call_mcp_tool` 的目标缺失、格式错误或双源冲突时，即使标为 `read` 也不自动按只读批准。名单不对一般 MCP 做通用业务参数审查；当前仅对 `kb_inspect` 内置参数级守卫（仅 `stats`/`context`/`relations`/`trace`，或 `sync` 且严格布尔 `dry_run: true`）。`auto` 在完全访问下除未授权 Swarm 桥与单次批准项要求外，不再套用只读名单和工作区路径检查。
- **单次批准项要求**：后台仅接受 `kind === "allow_once"`（或无 `kind` 的旧格式 `optionId === "allow"`），绝不自动选择 `allow_always`；缺少合格选项时一律拒绝。实际执行结果仍以退出码和实际产物为准。

## 本地校验与测试

```powershell
# 语法检查
npm run check

# 离线确定性单元测试（Windows 受限沙盒须加 --test-isolation=none）
node --test --test-isolation=none test/acp-client.test.mjs test/adapter.test.mjs test/service.test.mjs test/client.test.mjs

# 分别运行纯内存测试和子进程集成测试
npm run test:sandbox
npm run test:spawn

# Linux CI
npm run test:ci
```

许可：[MIT](./LICENSE)。
