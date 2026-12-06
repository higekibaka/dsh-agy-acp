/* Classic-script browser bundle + CommonJS exports for Node's test runner.
 * DSH Desktop loads lazy client factories via classic <script>, NOT ESM import(). */
(function () {
  'use strict';

  const PLUGIN_ID = 'dsh-agy-acp';
  const ACP_SERVICE = 'dsh-agy-acp';
  const ACP_TYPERT_PACKAGE = 'dsh-agy-acp';
  const ACP_RESOURCE_PROTOCOL = 'agy-acp';
  const RESOURCE_SCHEME = 'dsh-resource:';
  const ACP_RESOURCE_PREFIX = 'dsh-resource://agy-acp/';
  const ACP_TAB_ID = 'dsh-agy-acp/pane';
  const ACP_SETTINGS_ID = 'local-dsh-agy-acp';
  const ACP_SETTINGS_NS = 'settings.dshAgyAcp';
  const ACP_SETTINGS_ORDER = 38;

  const COMPOSER_DOCK_SLOT = 'conversation.composer.dock';
  const HEADER_ACTION_SLOT = 'conversation.session.header.actions';
  const TURN_TAIL_SLOT = 'conversation.chat.turnTail';
  const SIDEBAR_TAB_SLOT = 'sidebar.right.pane.tab';
  const BUNDLE_CONFIG_SLOT = 'plugins.bundle.config';
  /** `plugins.bundle.config` 的 key 必须与 package.json 的 name 完全一致。 */
  const ACP_BUNDLE_KEY = 'dsh-agy-acp';

  const ACP_METHODS = Object.freeze([
    'getSessionSnapshot',
    'watchSession',
    'respondPermission',
    'cancelTurn',
    'listAcpModels',
    'getAccountQuota',
  ]);

  const ACP_MODES = Object.freeze(['default', 'accept-edits', 'auto', 'plan']);

  const ACP_PHASES = Object.freeze([
    'idle',
    'starting',
    'thinking',
    'tool',
    'awaiting_permission',
    'responding',
    'completed',
    'error',
    'cancelled',
  ]);

  const PHASE_META = Object.freeze({
    idle: { label: '待命', tone: 'idle' },
    starting: { label: '启动中', tone: 'working' },
    thinking: { label: '思考中', tone: 'working' },
    tool: { label: '执行工具', tone: 'working' },
    awaiting_permission: { label: '等待审批', tone: 'warn' },
    responding: { label: '回复中', tone: 'working' },
    completed: { label: '已完成', tone: 'success' },
    error: { label: '出错', tone: 'error' },
    cancelled: { label: '已取消', tone: 'muted' },
  });

  const TOOL_STATUS_META = Object.freeze({
    pending: { label: '待审批', tone: 'warn' },
    in_progress: { label: '执行中', tone: 'working' },
    completed: { label: '已完成', tone: 'success' },
    failed: { label: '失败', tone: 'error' },
  });

  const TOOL_KIND_LABELS = Object.freeze({
    read: '读取',
    search: '检索',
    fetch: '抓取',
    edit: '编辑',
    execute: '执行',
    other: '工具',
  });

  const SETTINGS_DEFAULTS = Object.freeze({
    agyExecutable: '',
    defaultMode: 'default',
    autoApproveReadOnly: true,
    showToolProgressInReasoning: false,
    processPerSession: false,
    customAgent: '',
    permissionTimeoutMs: 300000,
    requestTimeoutMs: 600000,
    readOnlyMcpTools: Object.freeze([]),
  });

  const READ_ONLY_MCP_ENTRY_RE = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
  const SWARM_BRIDGE_SERVER_PREFIX_RE = /^dsh_swarm_(?:bridge|coord)(?:_|$)/i;
  const MAX_READ_ONLY_MCP_TOOLS = 100;

  function normalizeReadOnlyMcpToolsClient(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const clean = item.trim();
      if (!clean || clean.length > 200) continue;
      const match = READ_ONLY_MCP_ENTRY_RE.exec(clean);
      if (!match) continue;
      if (SWARM_BRIDGE_SERVER_PREFIX_RE.test(match[1])) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
      if (out.length >= MAX_READ_ONLY_MCP_TOOLS) break;
    }
    return out;
  }

  function parseReadOnlyMcpToolsDraft(rawText) {
    const tokens = String(rawText ?? '')
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const out = [];
    const seen = new Set();
    for (const token of tokens) {
      const match = READ_ONLY_MCP_ENTRY_RE.exec(token);
      if (!match || token.length > 200 || SWARM_BRIDGE_SERVER_PREFIX_RE.test(match[1])) {
        return { ok: false, invalidToken: token, items: [] };
      }
      const key = token.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(token);
      }
      if (out.length > MAX_READ_ONLY_MCP_TOOLS) {
        return { ok: false, invalidToken: token, items: [] };
      }
    }
    return { ok: true, items: out };
  }

  const PERMISSION_TIMEOUT_BOUNDS = Object.freeze({ min: 5000, max: 3600000 });
  const REQUEST_TIMEOUT_BOUNDS = Object.freeze({ min: 10000, max: 3600000 });
  const PERMISSION_TIMEOUT_PRESETS = Object.freeze([60000, 300000, 600000]);
  const REQUEST_TIMEOUT_PRESETS = Object.freeze([120000, 600000, 1800000]);

  const SETTINGS_DICTS = {
    zh: {
      title: 'Antigravity ACP',
      subtitle: '通过官方未修改的 agy acp 完整运行时接入 DSH：保留 Antigravity 原生代理循环，提供交互式权限审批卡片、右侧栏实时工具与 Diff 轨迹面板以及 Swarm 队友支持。',
      summaryLabel: '当前配置摘要',
      loading: '正在读取配置…',
      unavailable: '此连接无法读取宿主设置。',
      readonlyBanner: '只读模式：当前连接只能查看设置，不能修改。',
      saving: '保存中…',
      saved: '已保存（对后续新请求生效）',
      error: '保存失败，已恢复原值，请重试。',
      resetRollbackError: '恢复默认途中写入失败，已尝试回滚之前修改的字段。',
      resetDefaults: '恢复默认设置',
      saveBtn: '保存',
      on: '已开启',
      off: '已关闭',
      runtimeSectionTitle: '1. 运行时与权限模式',
      agyExecutableLabel: 'agy 可执行文件路径',
      agyExecutablePlaceholder: '留空自动从 PATH 或本机默认路径探测 agy',
      agyExecutableHint: '默认留空自动查找 PATH 中的 agy 或 %LOCALAPPDATA%\\agy\\bin\\agy.EXE；仅在安装了多个版本或自定义目录时需要手动填写。',
      defaultModeLabel: '默认权限模式（defaultMode）',
      defaultModeHint: '控制新 ACP 会话启动时的默认审批策略。',
      mode_default: 'default（按操作审批）',
      mode_accept_edits: 'accept-edits（自动放行编辑）',
      mode_auto: 'auto（全自动放行）',
      mode_plan: 'plan（只读规划）',
      autoApproveReadOnlyLabel: 'default / plan 模式下自动放行只读工具',
      autoApproveReadOnlyHint: '开启后，自动放行只读类（read / search / fetch）及下方精确白名单中的只读 MCP 工具；编辑、命令执行和其他工具仍按模式拦截或弹出审批卡。',
      readOnlyMcpToolsLabel: '只读 MCP 工具精确白名单（readOnlyMcpTools）',
      readOnlyMcpToolsPlaceholder: '每行一条 serverName/toolName，例如：\nworkspace-kb_workspace-kb/kb_search',
      readOnlyMcpToolsHint: '默认空列表（严格 fail-closed）。仅填精确 serverName/toolName（不支持通配符，且禁止 dsh_swarm_bridge*），用于让 plan / 只读沙盒下的只读 MCP 工具不被 call_mcp_tool 拦截。',
      readOnlyMcpToolsInvalid: '条目格式无效（须为精确 serverName/toolName，不含通配符且不可包含 dsh_swarm_bridge）：',
      showToolProgressLabel: '在思考区附加单行工具进度',
      showToolProgressHint: '默认关闭，保持主聊天思考区纯净；工具明细可在每轮末尾卡片内展开查看，完整参数与 Diff 始终在右侧栏查看。开启后会在思考流中附加紧凑单行工具进度（如 [AGY Tool] read_file: path (completed)）。',
      isolationSectionTitle: '2. 进程模型、Agent 与超时',
      processPerSessionLabel: '每会话独立 agy acp 进程（processPerSession）',
      processPerSessionHint: '默认关闭：常驻单进程复享冷启动，新开对话约 18ms；开启后每个会话隔离独立进程（新建约 2.5s），适合强崩溃或内存隔离场景。',
      customAgentLabel: '自定义 Agent 名称（customAgent）',
      customAgentPlaceholder: '留空使用默认 Agent（非空时传 --agent <name>）',
      customAgentHint: '对应 agy agents 列表中的自定义 Agent 名称；留空则不传 --agent 参数。',
      permissionTimeoutLabel: '权限审批等待超时（毫秒）',
      permissionTimeoutHint: '范围 5,000 ~ 3,600,000 ms（默认 300,000 ms = 5 分钟）。超时未响应会自动取消该审批避免挂死。',
      requestTimeoutLabel: '无活动空闲超时（毫秒）',
      requestTimeoutHint: '范围 10,000 ~ 3,600,000 ms（默认 600,000 ms = 10 分钟）。无活动空闲超时（收到会话更新自动重置，等待审批期间暂停计时）。',
      timeoutInvalid: '请输入合法范围内的整数毫秒值。',
      modelsSectionTitle: '3. ACP 模型目录探测',
      modelsHint: '通过官方 agy acp 惰性查询当前账号可用模型列表（不会发送聊天消息或修改配置）。',
      probeModelsBtn: '探测可用 ACP 模型',
      probingModels: '正在探测模型目录…',
      modelsEmpty: '暂未探测到可用模型。',
      modelsErrorPrefix: '探测模型失败：',
      modelsFoundPrefix: '已发现模型数：',
      quotaSectionTitle: '4. 账号套餐剩余额度（官方 agy -p /usage）',
      quotaHint: '通过官方无头 CLI `agy -p /usage --output-format json` 惰性查询当前账号 Gemini / Claude 剩余额度（零 Token 消耗，Host 侧缓存 5 分钟，不调用内部 HTTP API）。',
      quotaFetchBtn: '查询套餐额度',
      quotaFetching: '正在查询额度…',
      quotaErrorPrefix: '查询额度失败：',
      complianceTitle: '合规与运行边界说明',
      complianceNote: '本插件严格仅启动官方未修改的 agy acp，不转发 DSH system prompt 或 DSH 工具清单给 AGY，也不触碰任何 OAuth 凭据；每轮只提交用户本轮输入并完整保留 AGY 原生代理循环。',
    },
    en: {
      title: 'Antigravity ACP',
      subtitle: 'Connect DSH to the unmodified official agy acp runtime: preserves Antigravity native agent loop with interactive permission cards, a live right-sidebar tool/diff timeline, and Swarm worker support.',
      summaryLabel: 'Current configuration',
      loading: 'Loading configuration…',
      unavailable: 'This connection cannot read host settings.',
      readonlyBanner: 'Read-only mode: this connection can view settings but cannot modify them.',
      saving: 'Saving…',
      saved: 'Saved (applies to subsequent requests)',
      error: 'Save failed; restored previous value. Please retry.',
      resetRollbackError: 'Failed while restoring defaults; attempted rollback of partial writes.',
      resetDefaults: 'Restore defaults',
      saveBtn: 'Save',
      on: 'Enabled',
      off: 'Disabled',
      runtimeSectionTitle: '1. Runtime & Permission Mode',
      agyExecutableLabel: 'agy executable path',
      agyExecutablePlaceholder: 'Leave empty to auto-detect agy from PATH or default install path',
      agyExecutableHint: 'Leave empty to auto-locate agy in PATH or %LOCALAPPDATA%\\agy\\bin\\agy.EXE; set manually only when pinning a custom path.',
      defaultModeLabel: 'Default permission mode (defaultMode)',
      defaultModeHint: 'Controls the initial approval mode for newly created ACP sessions.',
      mode_default: 'default (prompt for actions)',
      mode_accept_edits: 'accept-edits (auto-allow edits)',
      mode_auto: 'auto (allow all)',
      mode_plan: 'plan (read-only planning)',
      autoApproveReadOnlyLabel: 'Auto-approve read-only tools in default / plan mode',
      autoApproveReadOnlyHint: 'When enabled, automatically approves read-only kinds (read / search / fetch) and exact MCP tools listed below; edits, shell commands, and other tools remain gated.',
      readOnlyMcpToolsLabel: 'Read-only MCP tool allowlist (readOnlyMcpTools)',
      readOnlyMcpToolsPlaceholder: 'One serverName/toolName per line, e.g.:\ncontext7/query-docs',
      readOnlyMcpToolsHint: 'Empty by default (strict fail-closed). Exact serverName/toolName entries only (no wildcards; dsh_swarm_bridge* is always rejected), allowing read-only MCP tools invoked via call_mcp_tool in plan / read-only mode.',
      readOnlyMcpToolsInvalid: 'Invalid entry (must be exact serverName/toolName, no wildcards or dsh_swarm_bridge): ',
      showToolProgressLabel: 'Show compact tool progress in reasoning',
      showToolProgressHint: 'Off by default to keep the reasoning block clean; inspect per-turn tools inline from the turn summary card or open the right sidebar for full arguments and diffs. Enable to append one-line tool progress markers to the reasoning stream.',
      isolationSectionTitle: '2. Process Model, Agent & Timeouts',
      processPerSessionLabel: 'Dedicated agy acp process per session (processPerSession)',
      processPerSessionHint: 'Off by default: shares one warm daemon (~18ms per new session). Enable for strict per-session process isolation (~2.5s startup per session).',
      customAgentLabel: 'Custom agent name (customAgent)',
      customAgentPlaceholder: 'Leave empty for default agent (passes --agent <name>)',
      customAgentHint: 'Matches an agent name from agy agents; leave blank to omit --agent.',
      permissionTimeoutLabel: 'Permission approval timeout (ms)',
      permissionTimeoutHint: 'Range 5,000 ~ 3,600,000 ms (default 300,000 ms = 5 min). Unanswered requests cancel automatically on timeout.',
      requestTimeoutLabel: 'Inactivity idle timeout (ms)',
      requestTimeoutHint: 'Range 10,000 ~ 3,600,000 ms (default 600,000 ms = 10 min). Inactivity idle timeout (resets on session updates and pauses while awaiting permission approval).',
      timeoutInvalid: 'Enter a valid integer millisecond value within range.',
      modelsSectionTitle: '3. ACP Model Catalog Probe',
      modelsHint: 'Lazily query models available to your official agy acp installation without sending a chat turn or editing settings.',
      probeModelsBtn: 'Probe ACP Models',
      probingModels: 'Probing model catalog…',
      modelsEmpty: 'No models returned.',
      modelsErrorPrefix: 'Model probe failed: ',
      modelsFoundPrefix: 'Models discovered: ',
      quotaSectionTitle: '4. Account Quota (Official agy -p /usage)',
      quotaHint: 'Lazily queries remaining Gemini / Claude quotas via official headless CLI `agy -p /usage --output-format json` (zero token cost, cached 5 minutes on host, no internal HTTP APIs).',
      quotaFetchBtn: 'Check Quota',
      quotaFetching: 'Checking quota…',
      quotaErrorPrefix: 'Quota check failed: ',
      complianceTitle: 'Compliance & Runtime Boundary',
      complianceNote: 'Spawns only the unmodified official agy acp CLI, never forwards DSH system prompts or DSH tools to AGY, and never accesses OAuth tokens.',
    },
  };

  // ── Pure Utilities & Normalization ──────────────────────────────────────

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  /**
   * Unwrap `@deepseek-ai/dsh-api-gateway` unary response envelope `{ ok: true, value }`.
   * Direct / fallback / test implementations returning bare payloads are also accepted.
   */
  function unwrapRemoteResult(res) {
    if (isPlainObject(res) && res.ok === true && 'value' in res && res.value !== undefined) {
      return res.value;
    }
    return res;
  }

  function isRemoteFailureEnvelope(res) {
    return isPlainObject(res) && res.ok === false;
  }

  function formatErrorMessage(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string') return err.trim() || '未知错误';
    if (err instanceof Error) return err.message || String(err);
    if (isPlainObject(err)) {
      if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
      if (typeof err.error === 'string' && err.error.trim()) return err.error.trim();
      if (isPlainObject(err.error) && typeof err.error.message === 'string' && err.error.message.trim()) {
        return err.error.message.trim();
      }
      try {
        return JSON.stringify(err);
      } catch {
        return '未知错误';
      }
    }
    return String(err);
  }

  function isValidSessionId(value) {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 160 &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
    );
  }

  function safeDecodeSegment(segment) {
    if (typeof segment !== 'string' || segment === '') return null;
    try {
      const decoded = decodeURIComponent(segment).trim();
      if (!decoded || /[\u0000-\u001f\u007f]/.test(decoded)) return null;
      return decoded;
    } catch {
      return null;
    }
  }

  /**
   * Normalize Windows paths that ACP reports with a leading slash such as `/O:/AI/foo.js`
   * or `file:///O:/AI/foo.js` while leaving genuine POSIX paths (`/etc/hosts`) untouched.
   */
  function normalizeWindowsPath(rawPath) {
    if (typeof rawPath !== 'string') return '';
    let text = rawPath.trim();
    if (!text) return '';
    if (/^file:\/\/\/[A-Za-z]:[\/\\]/.test(text)) {
      text = text.slice('file:///'.length);
    }
    const winLeading = /^[\/\\]+([A-Za-z]:[\/\\].*)$/.exec(text);
    if (winLeading) {
      text = winLeading[1];
    }
    return text;
  }

  function normalizeEmbeddedWindowsPaths(text) {
    if (typeof text !== 'string' || !text) return '';
    return text
      .replace(/(^|[\s"'(\[])file:\/\/\/([A-Za-z]:[\/\\])/g, '$1$2')
      .replace(/(^|[\s"'(\[])\/+([A-Za-z]:[\/\\])/g, '$1$2');
  }

  const CLIENT_BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi;
  const CLIENT_PREFIX_TOKEN_RE =
    /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|ya29\.[A-Za-z0-9._-]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
  const CLIENT_CLI_FLAG_RE =
    /(--(?:token|access-token|refresh-token|api-key|apikey|secret|password|auth-token|auth-file|cookie)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi;
  const CLIENT_KV_SECRET_RE =
    /(["']?(?:token|access_token|refresh_token|api_key|apiKey|secret|client_secret|password|authorization|cookie|auth_token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;})\]]+)/gi;
  const CLIENT_URL_AUTH_RE = /([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi;
  const CLIENT_WIN_USER_RE = /[A-Za-z]:\\Users\\[^\\\s"']+/g;
  const CLIENT_WIN_USER_SLASH_RE = /[A-Za-z]:\/Users\/[^/\s"']+/g;
  const CLIENT_MAC_USER_RE = /\/Users\/[^/\s"']+/g;
  const CLIENT_LINUX_USER_RE = /\/home\/[^/\s"']+/g;

  function redactDisplayText(input, maxChars) {
    if (input === null || input === undefined) return '';
    let text = typeof input === 'string' ? input : String(input);
    text = text.replace(/[\r\n]+/g, ' ').trim();
    if (!text) return '';
    text = text
      .replace(CLIENT_URL_AUTH_RE, '$1<redacted>@')
      .replace(CLIENT_BEARER_RE, '$1 [REDACTED]')
      .replace(CLIENT_PREFIX_TOKEN_RE, '[REDACTED]')
      .replace(CLIENT_CLI_FLAG_RE, '$1[REDACTED]')
      .replace(CLIENT_KV_SECRET_RE, '$1[REDACTED]')
      .replace(CLIENT_WIN_USER_RE, '~')
      .replace(CLIENT_WIN_USER_SLASH_RE, '~')
      .replace(CLIENT_MAC_USER_RE, '~')
      .replace(CLIENT_LINUX_USER_RE, '~');
    const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : 160;
    if (text.length > limit) {
      text = text.slice(0, limit - 1) + '…';
    }
    return text;
  }

  function acpAddress(sessionId) {
    const clean = typeof sessionId === 'string' ? sessionId.trim() : String(sessionId ?? '').trim();
    if (!clean) throw new TypeError('acpAddress requires a non-empty sessionId');
    return ACP_RESOURCE_PREFIX + encodeURIComponent(clean);
  }

  function parseAcpAddress(input) {
    if (typeof input !== 'string' || input.trim() === '') return null;
    let url;
    try {
      url = new URL(input.trim());
    } catch {
      return null;
    }
    if (url.protocol !== RESOURCE_SCHEME) return null;
    if (url.username !== '' || url.password !== '' || url.port !== '') return null;
    if (url.hostname.toLowerCase() !== ACP_RESOURCE_PROTOCOL) return null;

    const rawSegments = url.pathname.split('/').filter(Boolean);
    let targetSegment = null;
    if (rawSegments.length === 1) {
      targetSegment = rawSegments[0];
    } else if (rawSegments.length === 2 && rawSegments[0] === 'session') {
      targetSegment = rawSegments[1];
    } else {
      return null;
    }

    const sessionId = safeDecodeSegment(targetSegment);
    if (!sessionId || !isValidSessionId(sessionId)) return null;

    return {
      protocol: ACP_RESOURCE_PROTOCOL,
      sessionId,
      address: acpAddress(sessionId),
    };
  }

  function normalizeDiff(raw) {
    if (!isPlainObject(raw)) return undefined;
    const path = normalizeWindowsPath(typeof raw.path === 'string' ? raw.path : '');
    const hasOld = typeof raw.oldText === 'string';
    const hasNew = typeof raw.newText === 'string';
    if (!path && !hasOld && !hasNew) return undefined;
    const out = { path };
    if (hasOld) out.oldText = raw.oldText;
    if (hasNew) out.newText = raw.newText;
    if (raw.truncated === true || raw.diffTruncated === true) out.truncated = true;
    return out;
  }

  function normalizeLocations(raw) {
    if (!Array.isArray(raw)) return undefined;
    const out = [];
    for (const item of raw) {
      let candidate = '';
      if (typeof item === 'string') candidate = item;
      else if (isPlainObject(item) && typeof item.path === 'string') candidate = item.path;
      const clean = normalizeWindowsPath(candidate);
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out.length > 0 ? out : undefined;
  }

  function normalizeToolStatus(status) {
    if (status === 'pending' || status === 'in_progress' || status === 'completed' || status === 'failed') {
      return status;
    }
    return 'in_progress';
  }

  function normalizeToolRecord(raw) {
    if (!isPlainObject(raw)) return null;
    const toolCallId = typeof raw.toolCallId === 'string' && raw.toolCallId.trim() ? raw.toolCallId.trim() : '';
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '';
    if (!toolCallId && !name) return null;
    const diff = normalizeDiff(raw.diff);
    const diffTruncated = raw.diffTruncated === true || Boolean(diff && diff.truncated === true);
    if (diff && diffTruncated) diff.truncated = true;
    const locations = normalizeLocations(raw.locations);
    const startedAt = Number.isFinite(raw.startedAt) ? Number(raw.startedAt) : 0;
    const updatedAt = Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : startedAt;
    const turnIndex = Number.isSafeInteger(raw.turnIndex) && raw.turnIndex >= 0 ? raw.turnIndex : 0;
    return {
      toolCallId: toolCallId || name + '-' + String(startedAt),
      name: name || 'tool',
      title: typeof raw.title === 'string' ? normalizeEmbeddedWindowsPaths(raw.title) : '',
      kind: typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : 'other',
      status: normalizeToolStatus(raw.status),
      argsSummary: typeof raw.argsSummary === 'string' ? raw.argsSummary : '',
      outputSummary: typeof raw.outputSummary === 'string' ? raw.outputSummary : '',
      ...(diff ? { diff } : {}),
      ...(diffTruncated ? { diffTruncated: true } : {}),
      ...(locations ? { locations } : {}),
      startedAt,
      updatedAt,
      turnIndex,
    };
  }

  function normalizePermissionOption(raw) {
    if (!isPlainObject(raw)) return null;
    const optionId = typeof raw.optionId === 'string' && raw.optionId.trim() ? raw.optionId.trim() : '';
    if (!optionId) return null;
    return {
      optionId,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : optionId,
      kind: typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : '',
    };
  }

  function normalizePermissionRequest(raw) {
    if (!isPlainObject(raw)) return null;
    const requestId = typeof raw.requestId === 'string' && raw.requestId.trim() ? raw.requestId.trim() : '';
    if (!requestId) return null;
    const diff = normalizeDiff(raw.diff);
    const diffTruncated = raw.diffTruncated === true || Boolean(diff && diff.truncated === true);
    if (diff && diffTruncated) diff.truncated = true;
    const locations = normalizeLocations(raw.locations);
    const options = Array.isArray(raw.options)
      ? raw.options.map(normalizePermissionOption).filter(Boolean)
      : [];
    const fullCommand = typeof raw.fullCommand === 'string' && raw.fullCommand.trim()
      ? raw.fullCommand
      : '';
    return {
      requestId,
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
      acpSessionId: typeof raw.acpSessionId === 'string' ? raw.acpSessionId : '',
      toolCallId: typeof raw.toolCallId === 'string' ? raw.toolCallId : '',
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'tool',
      title: typeof raw.title === 'string' ? normalizeEmbeddedWindowsPaths(raw.title) : '',
      kind: typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : 'other',
      argsSummary: typeof raw.argsSummary === 'string' ? raw.argsSummary : '',
      ...(fullCommand ? { fullCommand } : {}),
      ...(diff ? { diff } : {}),
      ...(diffTruncated ? { diffTruncated: true } : {}),
      ...(locations ? { locations } : {}),
      options,
      createdAt: Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : 0,
    };
  }

  function nonNegInt(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  }

  function normalizeTurnUsage(raw) {
    if (!isPlainObject(raw)) return undefined;
    const inputTokens = nonNegInt(raw.inputTokens);
    const cacheReadTokens = nonNegInt(raw.cacheReadTokens ?? raw.cachedReadTokens);
    const cacheWriteTokens = nonNegInt(raw.cacheWriteTokens ?? raw.cachedWriteTokens);
    const outputTokens = nonNegInt(raw.outputTokens);
    const reasoningTokens = nonNegInt(raw.reasoningTokens ?? raw.thoughtTokens);
    const fallbackTotal = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
    const totalTokens = raw.totalTokens !== undefined ? nonNegInt(raw.totalTokens) : fallbackTotal;
    return {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
    };
  }

  function normalizeLastTurn(raw) {
    if (!isPlainObject(raw)) return null;
    const usage = normalizeTurnUsage(raw.usage);
    return {
      turnIndex: Number.isSafeInteger(raw.turnIndex) && raw.turnIndex >= 0 ? raw.turnIndex : 0,
      startedAt: Number.isFinite(raw.startedAt) ? Number(raw.startedAt) : 0,
      ...(Number.isFinite(raw.completedAt) ? { completedAt: Number(raw.completedAt) } : {}),
      ...(Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? { durationMs: Number(raw.durationMs) } : {}),
      status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'completed',
      toolCount: nonNegInt(raw.toolCount),
      deniedCount: nonNegInt(raw.deniedCount),
      ...(typeof raw.modelId === 'string' && raw.modelId.trim() ? { modelId: raw.modelId.trim() } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  function normalizeAggregateUsage(raw) {
    if (!isPlainObject(raw)) {
      return {
        turns: 0,
        totalInput: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalOutput: 0,
        thinking: 0,
        totalTokens: 0,
        totalDurationMs: 0,
        contextUsed: 0,
        contextSize: 0,
      };
    }
    const totalInput = nonNegInt(raw.totalInput);
    const cacheRead = nonNegInt(raw.cacheRead);
    const cacheWrite = nonNegInt(raw.cacheWrite);
    const totalOutput = nonNegInt(raw.totalOutput);
    const thinking = nonNegInt(raw.thinking);
    const fallbackTotal = totalInput + cacheRead + cacheWrite + totalOutput;
    const totalTokens = raw.totalTokens !== undefined ? nonNegInt(raw.totalTokens) : fallbackTotal;
    return {
      turns: nonNegInt(raw.turns),
      totalInput,
      cacheRead,
      cacheWrite,
      totalOutput,
      thinking,
      totalTokens,
      totalDurationMs: nonNegInt(raw.totalDurationMs),
      contextUsed: nonNegInt(raw.contextUsed),
      contextSize: nonNegInt(raw.contextSize),
    };
  }

  function normalizeAcpSnapshot(input, fallbackSessionId) {
    let candidate = unwrapRemoteResult(input);
    if (isPlainObject(candidate) && candidate.ok === true && isPlainObject(candidate.snapshot)) {
      candidate = candidate.snapshot;
    }
    const fallbackSid = typeof fallbackSessionId === 'string' ? fallbackSessionId : '';
    if (!isPlainObject(candidate)) {
      return {
        sessionId: fallbackSid,
        acpSessionId: null,
        active: false,
        running: false,
        phase: 'idle',
        modelId: null,
        modeId: null,
        lastError: null,
        contextReset: false,
        tools: [],
        pendingPermissions: [],
        lastTurn: null,
        usage: normalizeAggregateUsage(null),
      };
    }

    const tools = Array.isArray(candidate.tools)
      ? candidate.tools.map(normalizeToolRecord).filter(Boolean).slice(-100)
      : [];
    const pendingPermissions = Array.isArray(candidate.pendingPermissions)
      ? candidate.pendingPermissions.map(normalizePermissionRequest).filter(Boolean)
      : [];
    const phase = typeof candidate.phase === 'string' && ACP_PHASES.includes(candidate.phase)
      ? candidate.phase
      : (pendingPermissions.length > 0 ? 'awaiting_permission' : (candidate.running === true ? 'thinking' : 'idle'));

    return {
      sessionId: typeof candidate.sessionId === 'string' && candidate.sessionId ? candidate.sessionId : fallbackSid,
      acpSessionId: typeof candidate.acpSessionId === 'string' && candidate.acpSessionId ? candidate.acpSessionId : null,
      active: candidate.active === true,
      running: candidate.running === true,
      phase,
      modelId: typeof candidate.modelId === 'string' && candidate.modelId ? candidate.modelId : null,
      modeId: typeof candidate.modeId === 'string' && candidate.modeId ? candidate.modeId : null,
      lastError: typeof candidate.lastError === 'string' && candidate.lastError ? candidate.lastError : null,
      contextReset: candidate.contextReset === true,
      tools,
      pendingPermissions,
      lastTurn: normalizeLastTurn(candidate.lastTurn),
      usage: normalizeAggregateUsage(candidate.usage),
    };
  }

  function normalizeAcpModelEntry(raw) {
    if (!isPlainObject(raw)) return null;
    const id = typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : (typeof raw.modelId === 'string' && raw.modelId.trim() ? raw.modelId.trim() : '');
    if (!id) return null;
    const out = {
      id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
    };
    if (typeof raw.baseModel === 'string' && raw.baseModel.trim()) out.baseModel = raw.baseModel.trim();
    if (typeof raw.thoughtLevel === 'string' && raw.thoughtLevel.trim()) out.thoughtLevel = raw.thoughtLevel.trim();
    return out;
  }

  function normalizeQuotaResetTime(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms) || ms <= 86400000) return null;
    return new Date(ms).toISOString();
  }

  function normalizeQuotaBucket(raw) {
    if (!isPlainObject(raw)) return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    if (!id && !name) return null;
    const rawFrac = typeof raw.remainingFraction === 'number'
      ? raw.remainingFraction
      : (typeof raw.remaining_fraction === 'number' ? raw.remaining_fraction : NaN);
    const remainingFraction = Number.isFinite(rawFrac) ? Math.max(0, Math.min(1, rawFrac)) : 0;
    const remainingPercent = Number.isSafeInteger(raw.remainingPercent) && raw.remainingPercent >= 0 && raw.remainingPercent <= 100
      ? raw.remainingPercent
      : Math.round(remainingFraction * 100);
    const windowName = typeof raw.window === 'string' && raw.window.trim()
      ? raw.window.trim()
      : (id.includes('5h') ? '5h' : (id.includes('weekly') ? 'weekly' : 'other'));
    const out = {
      id: id || windowName + '-' + name,
      name: name || id,
      window: windowName,
      remainingFraction,
      remainingPercent,
      resetTime: normalizeQuotaResetTime(raw.resetTime ?? raw.reset_time),
    };
    if (typeof raw.description === 'string' && raw.description.trim()) {
      out.description = raw.description.trim();
    }
    return out;
  }

  function normalizeQuotaGroup(raw) {
    if (!isPlainObject(raw)) return null;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) return null;
    const order = { '5h': 0, weekly: 1 };
    const buckets = Array.isArray(raw.buckets)
      ? raw.buckets.map(normalizeQuotaBucket).filter(Boolean)
      : [];
    buckets.sort((a, b) => (order[a.window] ?? 99) - (order[b.window] ?? 99));
    const out = { name, buckets };
    if (typeof raw.description === 'string' && raw.description.trim()) {
      out.description = raw.description.trim();
    }
    return out;
  }

  function normalizeAccountQuota(raw) {
    if (!isPlainObject(raw)) return null;
    const groups = Array.isArray(raw.groups)
      ? raw.groups.map(normalizeQuotaGroup).filter(Boolean)
      : [];
    const fetchedAt = Number.isSafeInteger(raw.fetchedAt) && raw.fetchedAt >= 0 ? raw.fetchedAt : Date.now();
    return { fetchedAt, groups };
  }

  function formatQuotaGroupLabel(name) {
    const raw = typeof name === 'string' ? name.trim() : '';
    const lower = raw.toLowerCase();
    if (lower.includes('gemini')) return 'Gemini';
    if (lower.includes('claude')) return 'Claude / GPT';
    return raw || 'Quota';
  }

  function formatQuotaWindowLabel(windowName) {
    if (windowName === '5h') return '5h';
    if (windowName === 'weekly') return '周';
    return windowName || '';
  }

  function formatQuotaResetCountdown(resetTime, nowMs) {
    if (!resetTime) return '满额';
    const target = Date.parse(resetTime);
    if (!Number.isFinite(target)) return '';
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const diffMs = target - now;
    if (diffMs <= 60000) return '即将刷新';
    const totalMins = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMins / (60 * 24));
    const hours = Math.floor((totalMins % (60 * 24)) / 60);
    const mins = totalMins % 60;
    if (days > 0) return days + 'd ' + hours + 'h 后刷新';
    if (hours > 0) return hours + 'h ' + mins + 'm 后刷新';
    return mins + 'm 后刷新';
  }

  function quotaToneForPercent(pct) {
    if (pct <= 15) return 'error';
    if (pct <= 35) return 'warn';
    return 'success';
  }

  function formatQuotaAge(fetchedAt, nowMs) {
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return '';
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const diffSec = Math.max(0, Math.floor((now - fetchedAt) / 1000));
    if (diffSec < 45) return '刚刚更新';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + ' 分钟前';
    return Math.floor(mins / 60) + ' 小时前';
  }

  function formatDurationMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
    if (ms < 1000) return Math.round(ms) + 'ms';
    if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's';
    const mins = Math.floor(ms / 60000);
    const secs = Math.round((ms % 60000) / 1000);
    return mins + 'm' + (secs > 0 ? secs + 's' : '');
  }

  function formatTokenCount(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '0';
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
    if (n >= 10000) return (n / 1000).toFixed(1) + 'k';
    return String(Math.round(n));
  }

  function formatPercent(numerator, denominator) {
    if (typeof numerator !== 'number' || typeof denominator !== 'number') return '0%';
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return '0%';
    const pct = Math.max(0, Math.min(100, Math.round((numerator / denominator) * 100)));
    return pct + '%';
  }

  function formatTokensPerSec(outputTokens, durationMs) {
    if (typeof outputTokens !== 'number' || typeof durationMs !== 'number') return '';
    if (!Number.isFinite(outputTokens) || !Number.isFinite(durationMs) || outputTokens <= 0 || durationMs <= 0) {
      return '';
    }
    const rate = Math.max(1, Math.round((outputTokens * 1000) / durationMs));
    return rate + ' tok/s';
  }

  /**
   * Build compact diff preview lines from `{ oldText?, newText? }`.
   */
  function buildDiffLines(diff, maxLines) {
    if (!isPlainObject(diff)) return { lines: [], truncated: false, total: 0 };
    const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 40;
    const rawLines = [];
    const oldLines = typeof diff.oldText === 'string' && diff.oldText.length > 0
      ? diff.oldText.replace(/\r\n/g, '\n').split('\n')
      : [];
    const newLines = typeof diff.newText === 'string' && diff.newText.length > 0
      ? diff.newText.replace(/\r\n/g, '\n').split('\n')
      : [];

    if (oldLines.length > 0 && newLines.length > 0) {
      let prefix = 0;
      const minLen = Math.min(oldLines.length, newLines.length);
      while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1;
      let suffix = 0;
      while (
        suffix < minLen - prefix &&
        oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
      ) {
        suffix += 1;
      }
      if (prefix > 0) {
        const ctxStart = Math.max(0, prefix - 2);
        if (ctxStart > 0) rawLines.push({ kind: 'meta', text: '@@ …' + ctxStart + ' 行已省略 @@' });
        for (let i = ctxStart; i < prefix; i += 1) rawLines.push({ kind: 'ctx', text: ' ' + oldLines[i] });
      }
      for (let i = prefix; i < oldLines.length - suffix; i += 1) {
        rawLines.push({ kind: 'del', text: '-' + oldLines[i] });
      }
      for (let i = prefix; i < newLines.length - suffix; i += 1) {
        rawLines.push({ kind: 'add', text: '+' + newLines[i] });
      }
      if (suffix > 0) {
        const ctxCount = Math.min(2, suffix);
        for (let i = 0; i < ctxCount; i += 1) {
          rawLines.push({ kind: 'ctx', text: ' ' + newLines[newLines.length - suffix + i] });
        }
        if (suffix > ctxCount) {
          rawLines.push({ kind: 'meta', text: '@@ …后续 ' + (suffix - ctxCount) + ' 行已省略 @@' });
        }
      }
    } else if (oldLines.length > 0) {
      for (const line of oldLines) rawLines.push({ kind: 'del', text: '-' + line });
    } else if (newLines.length > 0) {
      for (const line of newLines) rawLines.push({ kind: 'add', text: '+' + line });
    }

    const total = rawLines.length;
    const truncated = total > limit;
    return {
      lines: truncated ? rawLines.slice(0, limit) : rawLines,
      truncated,
      total,
    };
  }

  /**
   * Decide whether a `conversation.chat.turnTail` slot should render an ACP summary card
   * for `turn` (or the latest turn when `turn` is omitted).
   * Keeps permission denials (`deniedCount`) distinct from ordinary tool failures (`failedCount`).
   */
  function summarizeTurnForTail(snapshot, turn) {
    if (!snapshot || snapshot.active !== true) return null;
    const hasTurnNum = typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0;
    const last = snapshot.lastTurn;
    const allTools = Array.isArray(snapshot.tools) ? snapshot.tools : [];

    const getToolsForTurn = (turnIdx) =>
      allTools.filter((item) => item && item.turnIndex === turnIdx);

    const countFailedTools = (list) => {
      let failed = 0;
      for (const item of list) {
        if (item && item.status === 'failed') failed += 1;
      }
      return failed;
    };

    if (!hasTurnNum) {
      if (!last) return null;
      const turnTools = last.toolCount > 0 ? getToolsForTurn(last.turnIndex) : [];
      return {
        turnIndex: last.turnIndex,
        toolCount: last.toolCount,
        deniedCount: last.deniedCount,
        failedCount: countFailedTools(turnTools),
        durationMs: last.durationMs,
        status: last.status,
        modelId: last.modelId || snapshot.modelId || '',
        usage: last.usage || null,
        tools: turnTools,
        isLatest: true,
      };
    }

    if (last && last.turnIndex === turn) {
      const turnTools = last.toolCount > 0 ? getToolsForTurn(last.turnIndex) : [];
      return {
        turnIndex: last.turnIndex,
        toolCount: last.toolCount,
        deniedCount: last.deniedCount,
        failedCount: countFailedTools(turnTools),
        durationMs: last.durationMs,
        status: last.status,
        modelId: last.modelId || snapshot.modelId || '',
        usage: last.usage || null,
        tools: turnTools,
        isLatest: true,
      };
    }

    // Earlier turn: aggregate from retained tool records if any belong to this turn.
    // Permission denials are not inferred from generic tool failures.
    const turnTools = getToolsForTurn(turn);
    if (turnTools.length === 0) return null;

    let minStart = Infinity;
    let maxEnd = 0;
    let failedCount = 0;
    for (const item of turnTools) {
      if (item.startedAt > 0 && item.startedAt < minStart) minStart = item.startedAt;
      if (item.updatedAt > maxEnd) maxEnd = item.updatedAt;
      if (item.status === 'failed') failedCount += 1;
    }
    const durationMs = minStart < Infinity && maxEnd >= minStart ? maxEnd - minStart : undefined;
    return {
      turnIndex: turn,
      toolCount: turnTools.length,
      deniedCount: 0,
      failedCount,
      durationMs,
      status: 'completed',
      modelId: snapshot.modelId || '',
      usage: null,
      tools: turnTools,
      isLatest: false,
    };
  }

  // ── Typert Protocol Descriptors & Strict Codecs ─────────────────────────

  function parseSessionRequest(value) {
    const fail = (detail) => {
      const err = new Error('dsh-agy-acp invalid request: ' + detail);
      err.code = 'DSH_AGY_ACP_INVALID_REQUEST';
      return err;
    };
    if (!isPlainObject(value)) throw fail('expected a JSON object');
    for (const key of Object.keys(value)) {
      if (key !== 'sessionId') throw fail('unexpected key "' + key + '"');
    }
    if (!isValidSessionId(value.sessionId)) {
      throw fail('invalid sessionId');
    }
    return { sessionId: value.sessionId };
  }

  function parseRespondPermissionRequest(value) {
    const fail = (detail) => {
      const err = new Error('dsh-agy-acp invalid respondPermission request: ' + detail);
      err.code = 'DSH_AGY_ACP_INVALID_REQUEST';
      return err;
    };
    if (!isPlainObject(value)) throw fail('expected a JSON object');
    for (const key of Object.keys(value)) {
      if (key !== 'requestId' && key !== 'optionId' && key !== 'cancelled') {
        throw fail('unexpected key "' + key + '"');
      }
    }
    if (typeof value.requestId !== 'string' || !value.requestId.trim() || value.requestId.length > 200) {
      throw fail('invalid requestId');
    }
    const out = { requestId: value.requestId.trim() };
    if (value.optionId !== undefined) {
      if (typeof value.optionId !== 'string' || !value.optionId.trim() || value.optionId.length > 128) {
        throw fail('invalid optionId');
      }
      out.optionId = value.optionId.trim();
    }
    if (value.cancelled !== undefined) {
      if (typeof value.cancelled !== 'boolean') throw fail('cancelled must be boolean');
      out.cancelled = value.cancelled;
    }
    if (!out.optionId && out.cancelled !== true) {
      throw fail('either optionId or cancelled: true is required');
    }
    return out;
  }

  function parseListModelsRequest(value) {
    const fail = (detail) => {
      const err = new Error('dsh-agy-acp invalid listAcpModels request: ' + detail);
      err.code = 'DSH_AGY_ACP_INVALID_REQUEST';
      return err;
    };
    if (value === undefined || value === null) return {};
    if (!isPlainObject(value)) throw fail('expected a JSON object');
    const out = {};
    if (value.probe !== undefined) {
      if (typeof value.probe !== 'boolean') throw fail('probe must be boolean');
      out.probe = value.probe;
    }
    return out;
  }

  function parseGetQuotaRequest(value) {
    const fail = (detail) => {
      const err = new Error('dsh-agy-acp invalid getAccountQuota request: ' + detail);
      err.code = 'DSH_AGY_ACP_INVALID_REQUEST';
      return err;
    };
    if (value === undefined || value === null) return {};
    if (!isPlainObject(value)) throw fail('expected a JSON object');
    const out = {};
    if (value.force !== undefined) {
      if (typeof value.force !== 'boolean') throw fail('force must be boolean');
      out.force = value.force;
    }
    return out;
  }

  function parseSnapshotResult(value) {
    const fail = (detail) => {
      const err = new Error('dsh-agy-acp invalid snapshot response: ' + detail);
      err.code = 'DSH_AGY_ACP_INVALID_RESPONSE';
      return err;
    };
    const unwrapped = unwrapRemoteResult(value);
    if (!isPlainObject(unwrapped)) throw fail('expected object');
    if (typeof unwrapped.sessionId !== 'string' || unwrapped.sessionId.length > 160) {
      throw fail('invalid sessionId');
    }
    if (typeof unwrapped.active !== 'boolean') throw fail('active must be boolean');
    if (typeof unwrapped.running !== 'boolean') throw fail('running must be boolean');
    if (!Array.isArray(unwrapped.tools) || !Array.isArray(unwrapped.pendingPermissions)) {
      throw fail('tools and pendingPermissions must be arrays');
    }
    return normalizeAcpSnapshot(unwrapped);
  }

  function parseActionResult(value) {
    const fail = (detail) => {
      const err = new Error('dsh-agy-acp invalid action response: ' + detail);
      err.code = 'DSH_AGY_ACP_INVALID_RESPONSE';
      return err;
    };
    const unwrapped = unwrapRemoteResult(value);
    if (!isPlainObject(unwrapped) || typeof unwrapped.ok !== 'boolean') {
      throw fail('expected { ok: boolean, error?: string }');
    }
    const out = { ok: unwrapped.ok };
    if (typeof unwrapped.error === 'string' && unwrapped.error) out.error = unwrapped.error;
    return out;
  }

  function parseListModelsResult(value) {
    const fail = (detail) => {
      const err = new Error('dsh-agy-acp invalid listAcpModels response: ' + detail);
      err.code = 'DSH_AGY_ACP_INVALID_RESPONSE';
      return err;
    };
    const unwrapped = unwrapRemoteResult(value);
    if (!isPlainObject(unwrapped)) throw fail('expected object');
    if (!Array.isArray(unwrapped.models)) throw fail('models must be an array');
    const out = {
      models: unwrapped.models.map(normalizeAcpModelEntry).filter(Boolean),
    };
    if (typeof unwrapped.error === 'string' && unwrapped.error) out.error = unwrapped.error;
    return out;
  }

  function parseGetQuotaResult(value) {
    const fail = (detail) => {
      const err = new Error('dsh-agy-acp invalid getAccountQuota response: ' + detail);
      err.code = 'DSH_AGY_ACP_INVALID_RESPONSE';
      return err;
    };
    const unwrapped = unwrapRemoteResult(value);
    if (!isPlainObject(unwrapped)) throw fail('expected object');
    const quota = unwrapped.quota === null || unwrapped.quota === undefined
      ? null
      : normalizeAccountQuota(unwrapped.quota);
    if (unwrapped.quota !== null && unwrapped.quota !== undefined && !quota) {
      throw fail('invalid quota payload');
    }
    const out = { quota };
    if (typeof unwrapped.cached === 'boolean') out.cached = unwrapped.cached;
    if (typeof unwrapped.error === 'string' && unwrapped.error) out.error = unwrapped.error;
    return out;
  }

  function createStrictCodec(method, direction) {
    const isReq = direction === 'request';
    const parse = (value) => {
      if (method === 'getSessionSnapshot' || method === 'watchSession') {
        return isReq ? parseSessionRequest(value) : parseSnapshotResult(value);
      }
      if (method === 'respondPermission') {
        return isReq ? parseRespondPermissionRequest(value) : parseActionResult(value);
      }
      if (method === 'cancelTurn') {
        return isReq ? parseSessionRequest(value) : parseActionResult(value);
      }
      if (method === 'listAcpModels') {
        return isReq ? parseListModelsRequest(value) : parseListModelsResult(value);
      }
      if (method === 'getAccountQuota') {
        return isReq ? parseGetQuotaRequest(value) : parseGetQuotaResult(value);
      }
      throw new Error('dsh-agy-acp unknown method: ' + String(method));
    };
    const schema = { parse };
    return {
      mode: 'strict',
      typeSymbol: ACP_TYPERT_PACKAGE + '/' + method + (isReq ? 'Request' : 'Result'),
      schema,
      create: () => schema,
    };
  }

  function createAcpDescriptor(method) {
    const isStream = method === 'watchSession';
    const reqCodec = createStrictCodec(method, 'request');
    const resCodec = createStrictCodec(method, 'result');
    return {
      id: ACP_TYPERT_PACKAGE + '#' + ACP_SERVICE + '/' + method,
      service: ACP_SERVICE,
      namespace: ACP_SERVICE,
      method,
      ...(isStream
        ? {
            mode: 'stream',
            cancellation: { parameter: 'signal' },
          }
        : {}),
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'request',
        wire: 'request',
        source: 'json',
        codec: reqCodec,
        strictCodec: reqCodec,
      }],
      result: resCodec,
    };
  }

  const ACP_REMOTE = Object.freeze({
    package: ACP_TYPERT_PACKAGE,
    descriptors: Object.freeze(ACP_METHODS.map(createAcpDescriptor)),
  });

  // ── Service Resolution & Resource Helpers ───────────────────────────────

  function resolveService(ctx, name) {
    if (!ctx || typeof ctx !== 'object') return undefined;
    if (typeof ctx.get === 'function') {
      try {
        const val = ctx.get(name);
        if (val !== undefined) return val;
      } catch {
        // Cordis throws when accessing uninjected service directly
      }
    }
    try {
      const direct = ctx[name];
      if (direct !== undefined) return direct;
    } catch {
      return undefined;
    }
    return undefined;
  }

  function makeRemoteFailureFrame(code, message, detail) {
    return {
      ok: false,
      failure: {
        kind: 'remote',
        code,
        message: message || code,
        ...(detail !== undefined ? { detail } : {}),
      },
    };
  }

  function sleepWithAbort(ms, signal) {
    if (signal && signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        resolve();
      }
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  function formWritable(form) {
    if (!form || typeof form.getSnapshot !== 'function') return false;
    const snap = form.getSnapshot();
    return Boolean(snap && snap.status === 'ready' && snap.writable === true);
  }

  function optionButtonTone(option) {
    const kind = typeof option?.kind === 'string' ? option.kind.toLowerCase() : '';
    const id = typeof option?.optionId === 'string' ? option.optionId.toLowerCase() : '';
    if (kind.startsWith('allow') || id === 'allow' || id.startsWith('allow')) return 'allow';
    if (kind.startsWith('reject') || kind.startsWith('deny') || id === 'deny' || id.startsWith('reject')) return 'deny';
    return 'neutral';
  }

  function formatPermissionOptionLabel(option) {
    if (!option) return '';
    if (option.name && option.name !== option.optionId) return option.name;
    const kind = (option.kind || '').toLowerCase();
    if (kind === 'allow_once') return '允许一次';
    if (kind === 'allow_always') return '始终允许';
    if (kind === 'reject_once') return '拒绝本次';
    if (kind === 'reject_always') return '始终拒绝';
    return option.name || option.optionId;
  }

  // ── Scoped Stylesheet (100% Host CSS Tokens, Light/Dark Adaptive) ───────

  const ACP_CSS = [
    '@keyframes dsh-agy-pulse{0%,100%{transform:scale(1);opacity:.9}50%{transform:scale(1.45);opacity:.3}}',
    '.dsh-agy-dot{position:relative;display:inline-flex;width:8px;height:8px;border-radius:999px;flex:none}',
    '.dsh-agy-dot-working{background:var(--dsw-alias-state-success-primary,#10b981)}',
    '.dsh-agy-dot-working::after{content:"";position:absolute;inset:-3px;border-radius:999px;background:var(--dsw-alias-state-success-primary,#10b981);animation:dsh-agy-pulse 1.6s ease-in-out infinite}',
    '.dsh-agy-dot-warn{background:var(--dsw-alias-state-warn-primary,#f59e0b)}',
    '.dsh-agy-dot-warn::after{content:"";position:absolute;inset:-3px;border-radius:999px;background:var(--dsw-alias-state-error-primary,#ef4444);animation:dsh-agy-pulse 1.2s ease-in-out infinite}',
    '.dsh-agy-dot-success{background:var(--dsw-alias-state-success-primary,#10b981);opacity:.85}',
    '.dsh-agy-dot-error{background:var(--dsw-alias-state-error-primary,#ef4444)}',
    '.dsh-agy-dot-idle{background:var(--dsw-alias-state-business-primary,#3b82f6)}',
    '.dsh-agy-dot-muted{background:var(--dsw-alias-label-tertiary,#6b7280);opacity:.65}',

    // Header capsule button
    '.dsh-agy-hdr-btn{min-height:28px;display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));border-radius:7px;background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:16px;cursor:pointer;font-variant-numeric:tabular-nums;transition:color .15s,background .15s,border-color .15s}',
    '.dsh-agy-hdr-btn:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.38))}',
    '.dsh-agy-hdr-btn[data-has-pending="true"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 10%,var(--dsw-alias-bg-layer-2,transparent));color:var(--dsw-alias-label-primary,inherit)}',
    '.dsh-agy-hdr-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:1px}',
    '.dsh-agy-hdr-meta{color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85));font-size:11.5px}',
    '.dsh-agy-hdr-badge{display:inline-flex;align-items:center;justify-content:center;padding:0 6px;border-radius:999px;font-size:11px;font-weight:600;color:var(--dsw-alias-state-error-primary,#ef4444);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 16%,transparent)}',

    // Composer permission dock
    '.dsh-agy-dock{display:flex;flex-direction:column;gap:8px;padding:10px 12px;margin-bottom:6px;border-radius:11px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 48%,var(--dsw-alias-border-l2,rgba(128,128,128,.25)));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 7%,var(--dsw-alias-bg-layer-2,transparent));color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.5;box-sizing:border-box}',
    '.dsh-agy-dock-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap}',
    '.dsh-agy-dock-title{font-weight:600;font-size:12.5px;color:var(--dsw-alias-label-primary)}',
    '.dsh-agy-dock-count{display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;font-size:11px;font-weight:600;color:var(--dsw-alias-state-warn-primary,#f59e0b);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 16%,transparent);font-variant-numeric:tabular-nums}',
    '.dsh-agy-dock-list{display:flex;flex-direction:column;gap:8px;max-height:320px;overflow-y:auto}',

    // Shared permission card (used in Dock & Sidebar)
    '.dsh-agy-perm-card{padding:9px 11px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-layer-2,transparent));display:flex;flex-direction:column;gap:6px}',
    '.dsh-agy-perm-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px}',
    '.dsh-agy-perm-title{font-weight:600;font-size:12.5px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
    '.dsh-agy-perm-path{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.12));padding:2px 7px;border-radius:5px;overflow-wrap:anywhere}',
    '.dsh-agy-perm-args{margin:0;padding:6px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));background:var(--dsw-alias-bg-layer-2,transparent);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:120px;overflow-y:auto}',
    '.dsh-agy-cmd-box{border:1px solid var(--dsw-alias-border-l2);border-radius:7px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,transparent)}',
    '.dsh-agy-cmd-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.08))}',
    '.dsh-agy-cmd-pre{margin:0;padding:6px 8px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.48;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:110px;overflow-y:auto}',
    '.dsh-agy-cmd-pre.is-expanded{max-height:360px}',
    '.dsh-agy-notice-warn{margin:0;padding:5px 9px;border-radius:7px;font-size:11.5px;line-height:1.45;color:var(--dsw-alias-state-warn-primary,#f59e0b);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 11%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 34%,transparent)}',
    '.dsh-agy-perm-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:2px}',
    '.dsh-agy-perm-err{margin:0;padding:4px 8px;border-radius:6px;font-size:11.5px;color:var(--dsw-alias-state-error-primary,#ef4444);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 11%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 30%,transparent)}',

    // Buttons & Badges
    '.dsh-agy-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:4px 10px;font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary);transition:background .14s,border-color .14s,color .14s}',
    '.dsh-agy-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));border-color:var(--dsw-alias-border-l3)}',
    '.dsh-agy-btn:disabled{opacity:.55;cursor:not-allowed}',
    '.dsh-agy-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:1px}',
    '.dsh-agy-btn-allow{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#10b981) 52%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#10b981) 14%,transparent);color:var(--dsw-alias-state-success-primary,#10b981)}',
    '.dsh-agy-btn-allow:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#10b981) 22%,transparent);border-color:var(--dsw-alias-state-success-primary,#10b981)}',
    '.dsh-agy-btn-deny{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 48%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 12%,transparent);color:var(--dsw-alias-state-error-primary,#ef4444)}',
    '.dsh-agy-btn-deny:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 20%,transparent);border-color:var(--dsw-alias-state-error-primary,#ef4444)}',
    '.dsh-agy-btn-sm{padding:2px 8px;font-size:11.5px;border-radius:6px}',
    '.dsh-agy-badge{display:inline-flex;align-items:center;gap:3px;font-size:10.5px;line-height:15px;padding:1px 6px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary)}',
    '.dsh-agy-badge-working{color:var(--dsw-alias-state-business-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 14%,transparent)}',
    '.dsh-agy-badge-success{color:var(--dsw-alias-state-success-primary,#10b981);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#10b981) 14%,transparent)}',
    '.dsh-agy-badge-warn{color:var(--dsw-alias-state-warn-primary,#f59e0b);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 15%,transparent)}',
    '.dsh-agy-badge-error{color:var(--dsw-alias-state-error-primary,#ef4444);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 14%,transparent)}',

    // Diff block
    '.dsh-agy-diff{border:1px solid var(--dsw-alias-border-l2);border-radius:7px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,transparent)}',
    '.dsh-agy-diff-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.08))}',
    '.dsh-agy-diff-body{margin:0;padding:4px 0;max-height:170px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.45}',
    '.dsh-agy-diff-line{padding:0 8px;white-space:pre;min-width:max-content}',
    '.dsh-agy-diff-add{color:var(--dsw-alias-state-success-primary,#10b981);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#10b981) 12%,transparent)}',
    '.dsh-agy-diff-del{color:var(--dsw-alias-state-error-primary,#ef4444);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 12%,transparent)}',
    '.dsh-agy-diff-ctx{color:var(--dsw-alias-label-secondary)}',
    '.dsh-agy-diff-meta{color:var(--dsw-alias-label-tertiary);font-style:italic}',
    '.dsh-agy-diff-truncated{padding:4px 8px;border-top:1px dashed color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 40%,var(--dsw-alias-border-l2));font-size:11px;color:var(--dsw-alias-state-warn-primary,#f59e0b);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 8%,transparent)}',
    '.dsh-agy-diff-capped{padding:4px 8px;border-top:1px dashed var(--dsw-alias-border-l2);font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.08))}',

    // Right sidebar pane
    '.dsh-agy-pane{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.55;box-sizing:border-box}',
    '.dsh-agy-pane-top{flex:none;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2,transparent);display:flex;flex-direction:column;gap:8px}',
    '.dsh-agy-pane-row{display:flex;align-items:center;gap:7px;flex-wrap:wrap}',
    '.dsh-agy-pane-title{font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary)}',
    '.dsh-agy-pane-body{flex:1;min-height:0;overflow-y:auto;padding:10px 14px 16px;display:flex;flex-direction:column;gap:10px}',
    '.dsh-agy-usage-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(108px,1fr));gap:6px}',
    '.dsh-agy-usage-cell{padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-2,transparent);display:flex;flex-direction:column;gap:2px;min-width:0}',
    '.dsh-agy-usage-label{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}',
    '.dsh-agy-usage-val{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.dsh-agy-usage-sub{font-size:10.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.dsh-agy-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
    '.dsh-agy-section-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
    '.dsh-agy-filterbar{display:flex;align-items:center;gap:4px;flex-wrap:wrap}',
    '.dsh-agy-chip{appearance:none;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:2px 8px;font:inherit;font-size:11px;line-height:15px;cursor:pointer;background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-secondary)}',
    '.dsh-agy-chip[data-active="true"]{color:var(--dsw-alias-state-business-primary,#3b82f6);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 13%,transparent);font-weight:500}',
    '.dsh-agy-tool{border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-2,transparent);overflow:hidden}',
    '.dsh-agy-tool-summary{width:100%;box-sizing:border-box;text-align:left;appearance:none;border:0;background:transparent;color:inherit;font:inherit;padding:8px 10px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;cursor:pointer}',
    '.dsh-agy-tool-summary:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.07))}',
    '.dsh-agy-tool-name{font-weight:600;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}',
    '.dsh-agy-tool-title{color:var(--dsw-alias-label-secondary);font-size:12px;flex:1;min-width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dsh-agy-tool-dur{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
    '.dsh-agy-tool-detail{padding:0 10px 10px;border-top:1px dashed var(--dsw-alias-border-l2);display:flex;flex-direction:column;gap:6px}',
    '.dsh-agy-tool-pre{margin:0;padding:6px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-layer-3,rgba(128,128,128,.08)));border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow-y:auto;color:var(--dsw-alias-label-secondary)}',
    '.dsh-agy-empty{padding:20px 12px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12.5px}',

    // Turn tail summary card
    '.dsh-agy-tail{margin:6px 0 2px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2,transparent);display:flex;flex-direction:column;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
    '.dsh-agy-tail-row{display:flex;align-items:center;flex-wrap:wrap;gap:7px;width:100%}',
    '.dsh-agy-tail-brand{font-weight:600;color:var(--dsw-alias-label-primary)}',
    '.dsh-agy-tail-actions{margin-left:auto;display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}',
    '.dsh-agy-tail-tools{border-top:1px dashed var(--dsw-alias-border-l2);padding-top:6px;display:flex;flex-direction:column;gap:4px}',
    '.dsh-agy-tail-tool-row{display:block}',
    '.dsh-agy-tail-tool-btn{width:100%;box-sizing:border-box;text-align:left;appearance:none;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));border-radius:6px;background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font:inherit;padding:5px 8px;display:flex;flex-direction:column;gap:3px;cursor:pointer;transition:background .14s,border-color .14s}',
    '.dsh-agy-tail-tool-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08));border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}',
    '.dsh-agy-tail-tool-btn:disabled{cursor:default}',
    '.dsh-agy-tail-tool-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:1px}',
    '.dsh-agy-tail-tool-main{display:flex;align-items:center;flex-wrap:wrap;gap:6px;width:100%}',
    '.dsh-agy-tail-tool-name{font-weight:600;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;color:var(--dsw-alias-label-primary)}',
    '.dsh-agy-tail-tool-title{color:var(--dsw-alias-label-secondary);font-size:11.5px;flex:1;min-width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dsh-agy-tail-tool-dur{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
    '.dsh-agy-tail-tool-err{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:1.4;color:var(--dsw-alias-state-error-primary,#ef4444);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 9%,transparent);border-radius:4px;padding:2px 6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dsh-agy-tail-tools-note{font-size:11px;color:var(--dsw-alias-label-tertiary);padding:2px 2px 0}',

    // Settings section
    '.dsh-agy-settings{max-width:100%;display:flex;flex-direction:column;gap:10px;padding:4px 0 0;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary)}',
    '.dsh-agy-settings h2{margin:0;font-size:18px;font-weight:600}',
    '.dsh-agy-settings h3{margin:0 0 4px;font-size:13.5px;font-weight:600}',
    '.dsh-agy-settings-summary{padding:8px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2,transparent);font-size:12px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
    '.dsh-agy-settings-card{padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-2,transparent);display:flex;flex-direction:column;gap:8px}',
    '.dsh-agy-settings-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
    '.dsh-agy-settings-group{display:inline-flex;flex-wrap:wrap;gap:6px;align-items:center}',
    '.dsh-agy-settings-input-row{display:flex;gap:6px;align-items:center;width:100%}',
    '.dsh-agy-settings input,.dsh-agy-settings textarea{flex:1;min-width:0;box-sizing:border-box;padding:6px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px}',
    '.dsh-agy-settings textarea{min-height:60px;resize:vertical;font-family:var(--dsw-font-mono,ui-monospace,Consolas,monospace);line-height:1.45}',
    '.dsh-agy-settings input:disabled,.dsh-agy-settings textarea:disabled{opacity:.55;cursor:not-allowed}',
    '.dsh-agy-settings-chip{appearance:none;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer;background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);transition:border-color .14s,background .14s}',
    '.dsh-agy-settings-chip:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary,#3b82f6);color:var(--dsw-alias-state-business-primary,#3b82f6)}',
    '.dsh-agy-settings-chip[aria-pressed="true"],.dsh-agy-settings-chip[aria-checked="true"]{border-color:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#3b82f6));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 14%,transparent);color:var(--dsw-alias-state-business-primary,#3b82f6);font-weight:600}',
    '.dsh-agy-settings-chip:disabled{opacity:.55;cursor:not-allowed}',
    '.dsh-agy-settings-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}',
    '.dsh-agy-settings-status{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
    '.dsh-agy-settings-status.is-error{color:var(--dsw-alias-state-error-primary,#ef4444)}',
    '.dsh-agy-settings-models{margin:4px 0 0;padding:0;list-style:none;display:flex;flex-wrap:wrap;gap:5px}',

    // Account quota strip (Sidebar & Settings)
    '.dsh-agy-quota{padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2,transparent);display:flex;flex-direction:column;gap:7px}',
    '.dsh-agy-quota-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
    '.dsh-agy-quota-meta{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
    '.dsh-agy-quota-groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:8px}',
    '.dsh-agy-quota-group{padding:7px 9px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));border-radius:7px;background:var(--dsw-alias-bg-layer-1,transparent);display:flex;flex-direction:column;gap:5px;min-width:0}',
    '.dsh-agy-quota-gname{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-primary)}',
    '.dsh-agy-quota-bucket{display:flex;flex-direction:column;gap:3px}',
    '.dsh-agy-quota-brow{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;font-variant-numeric:tabular-nums}',
    '.dsh-agy-quota-bwin{color:var(--dsw-alias-label-secondary);font-weight:500}',
    '.dsh-agy-quota-bpct{font-weight:600;color:var(--dsw-alias-label-primary)}',
    '.dsh-agy-quota-bpct-warn{color:var(--dsw-alias-state-warn-primary,#f59e0b)}',
    '.dsh-agy-quota-bpct-error{color:var(--dsw-alias-state-error-primary,#ef4444)}',
    '.dsh-agy-quota-breset{color:var(--dsw-alias-label-tertiary);font-size:10.5px;margin-left:auto}',
    '.dsh-agy-quota-track{width:100%;height:5px;border-radius:999px;background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.2));overflow:hidden}',
    '.dsh-agy-quota-fill{height:100%;border-radius:999px;transition:width .25s ease}',
    '.dsh-agy-quota-fill-success{background:var(--dsw-alias-state-success-primary,#10b981)}',
    '.dsh-agy-quota-fill-warn{background:var(--dsw-alias-state-warn-primary,#f59e0b)}',
    '.dsh-agy-quota-fill-error{background:var(--dsw-alias-state-error-primary,#ef4444)}',
  ].join('\n');

  function renderQuotaGroups(h, quota) {
    if (!quota || !Array.isArray(quota.groups) || quota.groups.length === 0) return null;
    const nowMs = Date.now();
    return h('div', { className: 'dsh-agy-quota-groups', 'data-acp-quota-groups': 'true' },
      ...quota.groups.map((group) => h('div', {
        key: group.name,
        className: 'dsh-agy-quota-group',
        'data-acp-quota-group': group.name,
        title: group.description || group.name,
      },
        h('div', { className: 'dsh-agy-quota-gname' }, formatQuotaGroupLabel(group.name)),
        ...(Array.isArray(group.buckets) ? group.buckets : []).map((bucket) => {
          const pct = bucket.remainingPercent;
          const tone = quotaToneForPercent(pct);
          const resetLabel = formatQuotaResetCountdown(bucket.resetTime, nowMs);
          const pctCls = 'dsh-agy-quota-bpct' + (tone === 'warn' ? ' dsh-agy-quota-bpct-warn' : (tone === 'error' ? ' dsh-agy-quota-bpct-error' : ''));
          return h('div', {
            key: bucket.id,
            className: 'dsh-agy-quota-bucket',
            'data-acp-quota-bucket': bucket.id,
            title: bucket.description || bucket.name,
          },
            h('div', { className: 'dsh-agy-quota-brow' },
              h('span', { className: 'dsh-agy-quota-bwin' }, formatQuotaWindowLabel(bucket.window)),
              h('span', { className: pctCls }, pct + '%'),
              resetLabel ? h('span', { className: 'dsh-agy-quota-breset' }, resetLabel) : null
            ),
            h('div', {
              className: 'dsh-agy-quota-track',
              role: 'progressbar',
              'aria-valuemin': 0,
              'aria-valuemax': 100,
              'aria-valuenow': pct,
            },
              h('div', {
                className: 'dsh-agy-quota-fill dsh-agy-quota-fill-' + tone,
                style: { width: Math.max(0, Math.min(100, pct)) + '%' },
              })
            )
          );
        })
      ))
    );
  }

  // ── Settings Section Factory ────────────────────────────────────────────

  function createAcpSettingsSection(React, h) {
    const { useState, useEffect, useRef } = React;
    const useSyncExternalStore = React.useSyncExternalStore;

    return function AcpSettingsSection({ form, t, listModels, fetchQuota }) {
      const state = typeof useSyncExternalStore === 'function'
        ? useSyncExternalStore(
            (listener) => (form && typeof form.subscribe === 'function' ? form.subscribe(listener) : () => {}),
            () => (form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : { status: 'unavailable', writable: false, value: {} }),
            () => (form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : { status: 'unavailable', writable: false, value: {} })
          )
        : (form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : { status: 'unavailable', writable: false, value: {} });

      const val = isPlainObject(state && state.value) ? state.value : {};
      const agyExecutable = typeof val.agyExecutable === 'string' ? val.agyExecutable : SETTINGS_DEFAULTS.agyExecutable;
      const defaultMode = ACP_MODES.includes(val.defaultMode) ? val.defaultMode : SETTINGS_DEFAULTS.defaultMode;
      const autoApproveReadOnly = typeof val.autoApproveReadOnly === 'boolean'
        ? val.autoApproveReadOnly
        : SETTINGS_DEFAULTS.autoApproveReadOnly;
      const showToolProgressInReasoning = typeof val.showToolProgressInReasoning === 'boolean'
        ? val.showToolProgressInReasoning
        : SETTINGS_DEFAULTS.showToolProgressInReasoning;
      const processPerSession = typeof val.processPerSession === 'boolean'
        ? val.processPerSession
        : SETTINGS_DEFAULTS.processPerSession;
      const customAgent = typeof val.customAgent === 'string' ? val.customAgent : SETTINGS_DEFAULTS.customAgent;
      const permissionTimeoutMs = Number.isSafeInteger(val.permissionTimeoutMs) && val.permissionTimeoutMs > 0
        ? val.permissionTimeoutMs
        : SETTINGS_DEFAULTS.permissionTimeoutMs;
      const requestTimeoutMs = Number.isSafeInteger(val.requestTimeoutMs) && val.requestTimeoutMs > 0
        ? val.requestTimeoutMs
        : SETTINGS_DEFAULTS.requestTimeoutMs;
      const readOnlyMcpTools = normalizeReadOnlyMcpToolsClient(val.readOnlyMcpTools);
      const readOnlyMcpKey = readOnlyMcpTools.join('\n');

      const [execDraft, setExecDraft] = useState(agyExecutable);
      const [agentDraft, setAgentDraft] = useState(customAgent);
      const [permTimeoutDraft, setPermTimeoutDraft] = useState(String(permissionTimeoutMs));
      const [reqTimeoutDraft, setReqTimeoutDraft] = useState(String(requestTimeoutMs));
      const [readOnlyMcpDraft, setReadOnlyMcpDraft] = useState(readOnlyMcpKey);
      const [pending, setPending] = useState(false);
      const [notice, setNotice] = useState('');
      const [noticeError, setNoticeError] = useState(false);

      const [probingModels, setProbingModels] = useState(false);
      const [modelsList, setModelsList] = useState(null);
      const [modelsError, setModelsError] = useState('');

      const [fetchingQuota, setFetchingQuota] = useState(false);
      const [quotaData, setQuotaData] = useState(null);
      const [quotaError, setQuotaError] = useState('');

      const writingRef = useRef(false);
      const aliveRef = useRef(true);

      useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; };
      }, []);

      useEffect(() => { setExecDraft(agyExecutable); }, [agyExecutable]);
      useEffect(() => { setAgentDraft(customAgent); }, [customAgent]);
      useEffect(() => { setPermTimeoutDraft(String(permissionTimeoutMs)); }, [permissionTimeoutMs]);
      useEffect(() => { setReqTimeoutDraft(String(requestTimeoutMs)); }, [requestTimeoutMs]);
      useEffect(() => { setReadOnlyMcpDraft(readOnlyMcpKey); }, [readOnlyMcpKey]);

      const isReady = state && state.status === 'ready';
      const isReadonly = isReady && !state.writable;
      const disabled = pending || !isReady || !state.writable;

      const resetDraftsFromSnapshot = () => {
        const snapVal = isPlainObject(form?.getSnapshot?.()?.value) ? form.getSnapshot().value : {};
        setExecDraft(typeof snapVal.agyExecutable === 'string' ? snapVal.agyExecutable : SETTINGS_DEFAULTS.agyExecutable);
        setAgentDraft(typeof snapVal.customAgent === 'string' ? snapVal.customAgent : SETTINGS_DEFAULTS.customAgent);
        setPermTimeoutDraft(String(
          Number.isSafeInteger(snapVal.permissionTimeoutMs) && snapVal.permissionTimeoutMs > 0
            ? snapVal.permissionTimeoutMs
            : SETTINGS_DEFAULTS.permissionTimeoutMs
        ));
        setReqTimeoutDraft(String(
          Number.isSafeInteger(snapVal.requestTimeoutMs) && snapVal.requestTimeoutMs > 0
            ? snapVal.requestTimeoutMs
            : SETTINGS_DEFAULTS.requestTimeoutMs
        ));
        setReadOnlyMcpDraft(normalizeReadOnlyMcpToolsClient(snapVal.readOnlyMcpTools).join('\n'));
      };

      const saveSingleField = async (key, nextValue) => {
        if (!aliveRef.current || disabled || writingRef.current || !formWritable(form)) return false;
        writingRef.current = true;
        setPending(true);
        setNotice('');
        setNoticeError(false);
        try {
          const ok = await form.set(key, nextValue);
          if (!aliveRef.current) return false;
          if (ok === true) {
            setNotice(t('saved'));
            setNoticeError(false);
            return true;
          }
          resetDraftsFromSnapshot();
          setNotice(t('error'));
          setNoticeError(true);
          return false;
        } catch {
          if (aliveRef.current) {
            resetDraftsFromSnapshot();
            setNotice(t('error'));
            setNoticeError(true);
          }
          return false;
        } finally {
          writingRef.current = false;
          if (aliveRef.current) setPending(false);
        }
      };

      const saveTimeoutField = async (key, rawText, bounds) => {
        const trimmed = String(rawText ?? '').trim();
        if (!/^\d+$/.test(trimmed)) {
          setNotice(t('timeoutInvalid'));
          setNoticeError(true);
          return false;
        }
        const parsed = Number(trimmed);
        if (!Number.isSafeInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
          setNotice(t('timeoutInvalid'));
          setNoticeError(true);
          return false;
        }
        return saveSingleField(key, parsed);
      };

      const saveReadOnlyMcpTools = async () => {
        const parsed = parseReadOnlyMcpToolsDraft(readOnlyMcpDraft);
        if (!parsed.ok) {
          setNotice(t('readOnlyMcpToolsInvalid') + parsed.invalidToken);
          setNoticeError(true);
          return false;
        }
        return saveSingleField('readOnlyMcpTools', parsed.items);
      };

      const resetAll = async () => {
        if (!aliveRef.current || disabled || writingRef.current || !formWritable(form)) return false;
        writingRef.current = true;
        setPending(true);
        setNotice('');
        setNoticeError(false);

        const snapVal = isPlainObject(form?.getSnapshot?.()?.value) ? { ...form.getSnapshot().value } : {};
        const entries = Object.entries(SETTINGS_DEFAULTS);
        const applied = [];

        try {
          for (const [key, defaultVal] of entries) {
            const prevVal = key in snapVal ? snapVal[key] : defaultVal;
            const nextVal = Array.isArray(defaultVal) ? [...defaultVal] : defaultVal;
            const ok = await form.set(key, nextVal);
            if (ok !== true) {
              throw new Error('Failed to reset ' + key);
            }
            applied.push([key, Array.isArray(prevVal) ? [...prevVal] : prevVal]);
          }
          if (aliveRef.current) {
            setExecDraft(SETTINGS_DEFAULTS.agyExecutable);
            setAgentDraft(SETTINGS_DEFAULTS.customAgent);
            setPermTimeoutDraft(String(SETTINGS_DEFAULTS.permissionTimeoutMs));
            setReqTimeoutDraft(String(SETTINGS_DEFAULTS.requestTimeoutMs));
            setReadOnlyMcpDraft('');
            setNotice(t('saved'));
            setNoticeError(false);
          }
          return true;
        } catch {
          // Roll back any fields that already succeeded before the failure.
          for (let i = applied.length - 1; i >= 0; i -= 1) {
            const [key, prevVal] = applied[i];
            try {
              if (formWritable(form)) await form.set(key, prevVal);
            } catch {}
          }
          if (aliveRef.current) {
            resetDraftsFromSnapshot();
            setNotice(applied.length > 0 ? t('resetRollbackError') : t('error'));
            setNoticeError(true);
          }
          return false;
        } finally {
          writingRef.current = false;
          if (aliveRef.current) setPending(false);
        }
      };

      const handleProbeModels = async () => {
        if (probingModels || typeof listModels !== 'function') return;
        setProbingModels(true);
        setModelsError('');
        try {
          const result = await listModels({ probe: true });
          if (!aliveRef.current) return;
          if (result && result.error && (!Array.isArray(result.models) || result.models.length === 0)) {
            setModelsError(result.error);
            setModelsList([]);
          } else {
            setModelsList(Array.isArray(result?.models) ? result.models : []);
            if (result && result.error) setModelsError(result.error);
          }
        } catch (err) {
          if (aliveRef.current) setModelsError(formatErrorMessage(err));
        } finally {
          if (aliveRef.current) setProbingModels(false);
        }
      };

      const handleFetchQuota = async () => {
        if (fetchingQuota || typeof fetchQuota !== 'function') return;
        setFetchingQuota(true);
        setQuotaError('');
        try {
          const result = await fetchQuota({ force: true });
          if (!aliveRef.current) return;
          if (result && result.quota) setQuotaData(result.quota);
          if (result && result.error) setQuotaError(result.error);
        } catch (err) {
          if (aliveRef.current) setQuotaError(formatErrorMessage(err));
        } finally {
          if (aliveRef.current) setFetchingQuota(false);
        }
      };

      const statusText = !isReady
        ? (state && state.status === 'loading' ? t('loading') : t('unavailable'))
        : (pending ? t('saving') : (notice || (isReadonly ? t('readonlyBanner') : '')));

      const modeKey = (mode) => 'mode_' + mode.replace(/-/g, '_');

      return h('section', { className: 'dsh-agy-settings', 'aria-label': t('title'), 'data-settings-id': ACP_SETTINGS_ID },
        h('style', null, ACP_CSS),
        isReady
          ? h('div', { className: 'dsh-agy-settings-summary', role: 'region', 'aria-label': t('summaryLabel') },
              h('strong', null, t('summaryLabel') + '：'),
              'mode=' + defaultMode +
              ' · readOnly=' + (autoApproveReadOnly ? t('on') : t('off')) +
              ' · reasoningProgress=' + (showToolProgressInReasoning ? t('on') : t('off')) +
              ' · perSession=' + (processPerSession ? t('on') : t('off')) +
              ' · permTimeout=' + formatDurationMs(permissionTimeoutMs) +
              ' · reqTimeout=' + formatDurationMs(requestTimeoutMs) +
              (readOnlyMcpTools.length > 0 ? ' · readOnlyMcp=' + readOnlyMcpTools.length : '')
            )
          : h('p', { className: 'dsh-agy-settings-summary', role: 'status' },
              state && state.status === 'loading' ? t('loading') : t('unavailable')),
        isReadonly ? h('p', { className: 'dsh-agy-settings-status', role: 'status', 'data-role': 'readonly-banner' }, t('readonlyBanner')) : null,

        // Section 1: Runtime & Permission Mode
        h('div', { className: 'dsh-agy-settings-card' },
          h('h3', null, t('runtimeSectionTitle')),
          h('div', { className: 'dsh-agy-settings-row' },
            h('strong', { id: 'agy-acp-mode-label' }, t('defaultModeLabel')),
            h('div', {
              className: 'dsh-agy-settings-group',
              role: 'group',
              'aria-labelledby': 'agy-acp-mode-label',
              'data-field': 'defaultMode',
            },
              ...ACP_MODES.map((mode) => h('button', {
                key: mode,
                type: 'button',
                className: 'dsh-agy-settings-chip',
                'aria-pressed': defaultMode === mode,
                'data-mode': mode,
                disabled,
                onClick: () => saveSingleField('defaultMode', mode),
              }, t(modeKey(mode))))
            )
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('defaultModeHint')),

          h('div', { className: 'dsh-agy-settings-row' },
            h('strong', { id: 'agy-acp-autoread-label' }, t('autoApproveReadOnlyLabel')),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-agy-settings-chip',
              'aria-checked': autoApproveReadOnly,
              'aria-labelledby': 'agy-acp-autoread-label',
              'data-field': 'autoApproveReadOnly',
              disabled,
              onClick: () => saveSingleField('autoApproveReadOnly', !autoApproveReadOnly),
            }, t(autoApproveReadOnly ? 'on' : 'off'))
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('autoApproveReadOnlyHint')),

          h('strong', { id: 'agy-acp-readonly-mcp-label' }, t('readOnlyMcpToolsLabel')),
          h('div', { className: 'dsh-agy-settings-input-row' },
            h('textarea', {
              rows: 3,
              'aria-labelledby': 'agy-acp-readonly-mcp-label',
              'data-field': 'readOnlyMcpTools',
              value: readOnlyMcpDraft,
              placeholder: t('readOnlyMcpToolsPlaceholder'),
              disabled,
              onChange: (e) => setReadOnlyMcpDraft(e && e.target ? e.target.value : ''),
            }),
            h('button', {
              type: 'button',
              className: 'dsh-agy-settings-chip',
              'data-save-field': 'readOnlyMcpTools',
              disabled,
              onClick: saveReadOnlyMcpTools,
            }, t('saveBtn'))
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('readOnlyMcpToolsHint')),

          h('div', { className: 'dsh-agy-settings-row' },
            h('strong', { id: 'agy-acp-reasoning-label' }, t('showToolProgressLabel')),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-agy-settings-chip',
              'aria-checked': showToolProgressInReasoning,
              'aria-labelledby': 'agy-acp-reasoning-label',
              'data-field': 'showToolProgressInReasoning',
              disabled,
              onClick: () => saveSingleField('showToolProgressInReasoning', !showToolProgressInReasoning),
            }, t(showToolProgressInReasoning ? 'on' : 'off'))
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('showToolProgressHint')),

          h('strong', { id: 'agy-acp-exec-label' }, t('agyExecutableLabel')),
          h('div', { className: 'dsh-agy-settings-input-row' },
            h('input', {
              type: 'text',
              'aria-labelledby': 'agy-acp-exec-label',
              'data-field': 'agyExecutable',
              value: execDraft,
              placeholder: t('agyExecutablePlaceholder'),
              disabled,
              onChange: (e) => setExecDraft(e && e.target ? e.target.value : ''),
            }),
            h('button', {
              type: 'button',
              className: 'dsh-agy-settings-chip',
              'data-save-field': 'agyExecutable',
              disabled,
              onClick: () => saveSingleField('agyExecutable', execDraft.trim()),
            }, t('saveBtn'))
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('agyExecutableHint'))
        ),

        // Section 2: Process isolation, Custom Agent & Timeouts
        h('div', { className: 'dsh-agy-settings-card' },
          h('h3', null, t('isolationSectionTitle')),
          h('div', { className: 'dsh-agy-settings-row' },
            h('strong', { id: 'agy-acp-proc-label' }, t('processPerSessionLabel')),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-agy-settings-chip',
              'aria-checked': processPerSession,
              'aria-labelledby': 'agy-acp-proc-label',
              'data-field': 'processPerSession',
              disabled,
              onClick: () => saveSingleField('processPerSession', !processPerSession),
            }, t(processPerSession ? 'on' : 'off'))
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('processPerSessionHint')),

          h('strong', { id: 'agy-acp-agent-label' }, t('customAgentLabel')),
          h('div', { className: 'dsh-agy-settings-input-row' },
            h('input', {
              type: 'text',
              'aria-labelledby': 'agy-acp-agent-label',
              'data-field': 'customAgent',
              value: agentDraft,
              placeholder: t('customAgentPlaceholder'),
              disabled,
              onChange: (e) => setAgentDraft(e && e.target ? e.target.value : ''),
            }),
            h('button', {
              type: 'button',
              className: 'dsh-agy-settings-chip',
              'data-save-field': 'customAgent',
              disabled,
              onClick: () => saveSingleField('customAgent', agentDraft.trim()),
            }, t('saveBtn'))
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('customAgentHint')),

          h('div', { className: 'dsh-agy-settings-row' },
            h('strong', { id: 'agy-acp-perm-timeout-label' }, t('permissionTimeoutLabel')),
            h('div', { className: 'dsh-agy-settings-group' },
              ...PERMISSION_TIMEOUT_PRESETS.map((ms) => h('button', {
                key: ms,
                type: 'button',
                className: 'dsh-agy-settings-chip',
                'aria-pressed': permissionTimeoutMs === ms,
                'data-preset-field': 'permissionTimeoutMs',
                'data-preset-ms': String(ms),
                disabled,
                onClick: () => saveSingleField('permissionTimeoutMs', ms),
              }, formatDurationMs(ms)))
            )
          ),
          h('div', { className: 'dsh-agy-settings-input-row' },
            h('input', {
              type: 'number',
              min: PERMISSION_TIMEOUT_BOUNDS.min,
              max: PERMISSION_TIMEOUT_BOUNDS.max,
              step: 1000,
              'aria-labelledby': 'agy-acp-perm-timeout-label',
              'data-field': 'permissionTimeoutMs',
              value: permTimeoutDraft,
              disabled,
              onChange: (e) => setPermTimeoutDraft(e && e.target ? e.target.value : ''),
            }),
            h('button', {
              type: 'button',
              className: 'dsh-agy-settings-chip',
              'data-save-field': 'permissionTimeoutMs',
              disabled,
              onClick: () => saveTimeoutField('permissionTimeoutMs', permTimeoutDraft, PERMISSION_TIMEOUT_BOUNDS),
            }, t('saveBtn'))
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('permissionTimeoutHint')),

          h('div', { className: 'dsh-agy-settings-row' },
            h('strong', { id: 'agy-acp-req-timeout-label' }, t('requestTimeoutLabel')),
            h('div', { className: 'dsh-agy-settings-group' },
              ...REQUEST_TIMEOUT_PRESETS.map((ms) => h('button', {
                key: ms,
                type: 'button',
                className: 'dsh-agy-settings-chip',
                'aria-pressed': requestTimeoutMs === ms,
                'data-preset-field': 'requestTimeoutMs',
                'data-preset-ms': String(ms),
                disabled,
                onClick: () => saveSingleField('requestTimeoutMs', ms),
              }, formatDurationMs(ms)))
            )
          ),
          h('div', { className: 'dsh-agy-settings-input-row' },
            h('input', {
              type: 'number',
              min: REQUEST_TIMEOUT_BOUNDS.min,
              max: REQUEST_TIMEOUT_BOUNDS.max,
              step: 5000,
              'aria-labelledby': 'agy-acp-req-timeout-label',
              'data-field': 'requestTimeoutMs',
              value: reqTimeoutDraft,
              disabled,
              onChange: (e) => setReqTimeoutDraft(e && e.target ? e.target.value : ''),
            }),
            h('button', {
              type: 'button',
              className: 'dsh-agy-settings-chip',
              'data-save-field': 'requestTimeoutMs',
              disabled,
              onClick: () => saveTimeoutField('requestTimeoutMs', reqTimeoutDraft, REQUEST_TIMEOUT_BOUNDS),
            }, t('saveBtn'))
          ),
          h('p', { className: 'dsh-agy-settings-hint' }, t('requestTimeoutHint'))
        ),

        // Section 3: Model Catalog Probe
        typeof listModels === 'function'
          ? h('div', { className: 'dsh-agy-settings-card' },
              h('div', { className: 'dsh-agy-settings-row' },
                h('h3', null, t('modelsSectionTitle')),
                h('button', {
                  type: 'button',
                  className: 'dsh-agy-settings-chip',
                  'data-action': 'probe-models',
                  disabled: probingModels,
                  onClick: handleProbeModels,
                }, probingModels ? t('probingModels') : t('probeModelsBtn'))
              ),
              h('p', { className: 'dsh-agy-settings-hint' }, t('modelsHint')),
              modelsError
                ? h('p', { className: 'dsh-agy-settings-status is-error', role: 'alert' }, t('modelsErrorPrefix') + modelsError)
                : null,
              Array.isArray(modelsList)
                ? (modelsList.length === 0
                    ? h('p', { className: 'dsh-agy-settings-hint' }, t('modelsEmpty'))
                    : h(React.Fragment, null,
                        h('p', { className: 'dsh-agy-settings-status' }, t('modelsFoundPrefix') + modelsList.length),
                        h('ul', { className: 'dsh-agy-settings-models' },
                          ...modelsList.map((m) => h('li', { key: m.id, className: 'dsh-agy-badge', title: m.id }, m.name || m.id))
                        )
                      ))
                : null
            )
          : null,

        // Section 4: Account Quota Check (official `agy -p /usage --output-format json`)
        typeof fetchQuota === 'function'
          ? h('div', { className: 'dsh-agy-settings-card' },
              h('div', { className: 'dsh-agy-settings-row' },
                h('h3', null, t('quotaSectionTitle')),
                h('button', {
                  type: 'button',
                  className: 'dsh-agy-settings-chip',
                  'data-action': 'fetch-quota',
                  disabled: fetchingQuota,
                  onClick: handleFetchQuota,
                }, fetchingQuota ? t('quotaFetching') : t('quotaFetchBtn'))
              ),
              h('p', { className: 'dsh-agy-settings-hint' }, t('quotaHint')),
              quotaError
                ? h('p', { className: 'dsh-agy-settings-status is-error', role: 'alert' }, t('quotaErrorPrefix') + quotaError)
                : null,
              quotaData ? renderQuotaGroups(h, quotaData) : null
            )
          : null,

        // Status & Reset Footer
        h('div', { className: 'dsh-agy-settings-card' },
          h('div', { className: 'dsh-agy-settings-row' },
            h('p', {
              className: 'dsh-agy-settings-status' + (noticeError ? ' is-error' : ''),
              role: noticeError ? 'alert' : 'status',
              'aria-live': 'polite',
              'data-role': 'notice',
            }, statusText),
            h('button', {
              type: 'button',
              className: 'dsh-agy-settings-chip',
              'data-action': 'reset-defaults',
              disabled,
              onClick: resetAll,
            }, t('resetDefaults'))
          )
        ),

        h('details', { className: 'dsh-agy-settings-card' },
          h('summary', null, t('complianceTitle')),
          h('p', { className: 'dsh-agy-settings-hint' }, t('complianceNote'))
        )
      );
    };
  }

  // ── Client Plugin Class ─────────────────────────────────────────────────

  class AcpClientPlugin {
    static inject = ['slots', 'resources', 'sidebarRightTabs', 'sidebarRight', 'configForms', 'locale'];

    constructor(ctx, runtime) {
      if (!ctx || typeof ctx !== 'object') {
        throw new TypeError('AcpClientPlugin requires a Cordis client context');
      }
      const rt = isPlainObject(runtime) ? runtime : {};
      const React = rt.React;
      if (!React || typeof React.createElement !== 'function') {
        throw new TypeError('AcpClientPlugin requires React with createElement');
      }
      const h = React.createElement;
      const { useState, useEffect, useMemo, useRef } = React;

      this.ctx = ctx;
      this.React = React;
      this.disposed = false;
      this._cleanups = [];
      this._resetListeners = new Set();
      this._sessionEntries = new Map();
      this._inFlightPermissions = new Set();
      this._inFlightCancels = new Set();

      let active = true;
      let mountEpoch = 1;
      let mountedRemoteIdentity = null;
      let pendingMount = null;
      let pendingMountEpoch = 0;
      let disposeMount = null;

      const makeStaleEpochError = () => {
        const err = new Error('dsh-agy-acp connection reset (stale epoch)');
        err.code = 'DSH_AGY_ACP_STALE_EPOCH';
        return err;
      };

      const originalIdentity = (remote) => (remote && remote[Symbol.for('cordis.original')]) || remote;
      const getRemoteService = () => resolveService(ctx, 'remote');
      const getAcpApi = () => {
        const direct = resolveService(ctx, 'remote.' + ACP_SERVICE) || resolveService(ctx, ACP_SERVICE);
        if (direct) return direct;
        const remote = getRemoteService();
        if (remote) {
          try {
            const sub = remote[ACP_SERVICE];
            if (isPlainObject(sub)) return sub;
          } catch {
            // Cordis namespace proxy throws before $mount completes
          }
        }
        return undefined;
      };

      const ensureRemoteMounted = async (expectedEpoch) => {
        if (!active) throw new Error('dsh-agy-acp 客户端已卸载');
        const epoch = typeof expectedEpoch === 'number' ? expectedEpoch : mountEpoch;
        if (epoch !== mountEpoch) throw makeStaleEpochError();

        const remote = getRemoteService();
        const currentId = originalIdentity(remote);
        if (getAcpApi() && (!remote || (mountedRemoteIdentity === currentId && currentId !== null))) {
          return;
        }
        if (pendingMount && pendingMountEpoch === epoch) return pendingMount;
        if (!remote || typeof remote.$mount !== 'function') {
          if (getAcpApi()) return;
          throw new Error('dsh-agy-acp 远程连接尚未就绪');
        }
        if (mountedRemoteIdentity && mountedRemoteIdentity === currentId && getAcpApi()) return;

        let myMountPromise = null;
        myMountPromise = (async () => {
          const prevDispose = disposeMount;
          disposeMount = null;
          mountedRemoteIdentity = null;
          if (typeof prevDispose === 'function') {
            try { await prevDispose(); } catch {}
          }
          if (!active) throw new Error('dsh-agy-acp 客户端已卸载');
          if (epoch !== mountEpoch) throw makeStaleEpochError();

          const unmount = await remote.$mount(ACP_REMOTE);
          if (!active || epoch !== mountEpoch) {
            if (typeof unmount === 'function') {
              try { await unmount(); } catch {}
            }
            if (!active) throw new Error('dsh-agy-acp 客户端已卸载');
            throw makeStaleEpochError();
          }
          disposeMount = unmount;
          mountedRemoteIdentity = currentId;
        })();

        pendingMount = myMountPromise;
        pendingMountEpoch = epoch;

        try {
          await myMountPromise;
        } finally {
          if (pendingMount === myMountPromise) {
            pendingMount = null;
            pendingMountEpoch = 0;
          }
        }
      };

      const fetchSnapshotOnce = async (sessionId, expectedEpoch) => {
        const cleanReq = parseSessionRequest({ sessionId });
        const epoch = typeof expectedEpoch === 'number' ? expectedEpoch : mountEpoch;
        await ensureRemoteMounted(epoch);
        if (epoch !== mountEpoch) throw makeStaleEpochError();
        const api = getAcpApi();
        if (!api || typeof api.getSessionSnapshot !== 'function') {
          throw new Error('Host 端 dsh-agy-acp.getSessionSnapshot 服务未就绪');
        }
        const raw = await api.getSessionSnapshot(cleanReq);
        if (epoch !== mountEpoch) throw makeStaleEpochError();
        if (isRemoteFailureEnvelope(raw)) {
          throw new Error(formatErrorMessage(raw.error || raw.failure || raw));
        }
        const unwrapped = unwrapRemoteResult(raw);
        if (isRemoteFailureEnvelope(unwrapped)) {
          throw new Error(formatErrorMessage(unwrapped.error || unwrapped.failure || unwrapped));
        }
        const snap = parseSnapshotResult(unwrapped);
        if (snap.sessionId && snap.sessionId !== cleanReq.sessionId) {
          throw new Error('dsh-agy-acp snapshot sessionId mismatch');
        }
        return snap.sessionId ? snap : { ...snap, sessionId: cleanReq.sessionId };
      };

      const respondPermission = async (payload) => {
        let req;
        try {
          req = parseRespondPermissionRequest(payload);
        } catch (err) {
          return { ok: false, error: formatErrorMessage(err) };
        }
        if (this._inFlightPermissions.has(req.requestId)) {
          return { ok: false, error: '该审批正在提交中，请勿重复点击' };
        }
        this._inFlightPermissions.add(req.requestId);
        try {
          await ensureRemoteMounted();
          const api = getAcpApi();
          if (!api || typeof api.respondPermission !== 'function') {
            return { ok: false, error: 'Host 端 dsh-agy-acp.respondPermission 服务未就绪' };
          }
          const raw = await api.respondPermission(req);
          if (isRemoteFailureEnvelope(raw)) {
            return { ok: false, error: formatErrorMessage(raw.error) };
          }
          const unwrapped = unwrapRemoteResult(raw);
          if (isPlainObject(unwrapped) && unwrapped.ok === false) {
            return { ok: false, error: formatErrorMessage(unwrapped.error || '审批提交失败') };
          }
          const parsed = parseActionResult(unwrapped);
          return parsed;
        } catch (err) {
          return { ok: false, error: formatErrorMessage(err) };
        } finally {
          this._inFlightPermissions.delete(req.requestId);
        }
      };

      const cancelTurn = async (sessionId) => {
        let req;
        try {
          req = parseSessionRequest({ sessionId });
        } catch (err) {
          return { ok: false, error: formatErrorMessage(err) };
        }
        if (this._inFlightCancels.has(req.sessionId)) {
          return { ok: false, error: '中断请求正在处理中' };
        }
        this._inFlightCancels.add(req.sessionId);
        try {
          await ensureRemoteMounted();
          const api = getAcpApi();
          if (!api || typeof api.cancelTurn !== 'function') {
            return { ok: false, error: 'Host 端 dsh-agy-acp.cancelTurn 服务未就绪' };
          }
          const raw = await api.cancelTurn(req);
          if (isRemoteFailureEnvelope(raw)) {
            return { ok: false, error: formatErrorMessage(raw.error) };
          }
          const unwrapped = unwrapRemoteResult(raw);
          if (isPlainObject(unwrapped) && unwrapped.ok === false) {
            return { ok: false, error: formatErrorMessage(unwrapped.error || '中断失败') };
          }
          return parseActionResult(unwrapped);
        } catch (err) {
          return { ok: false, error: formatErrorMessage(err) };
        } finally {
          this._inFlightCancels.delete(req.sessionId);
        }
      };

      const listAcpModels = async (opts) => {
        const req = parseListModelsRequest(opts);
        await ensureRemoteMounted();
        const api = getAcpApi();
        if (!api || typeof api.listAcpModels !== 'function') {
          throw new Error('Host 端 dsh-agy-acp.listAcpModels 服务未就绪');
        }
        const raw = await api.listAcpModels(req);
        if (isRemoteFailureEnvelope(raw)) {
          throw new Error(formatErrorMessage(raw.error));
        }
        return parseListModelsResult(unwrapRemoteResult(raw));
      };

      const getAccountQuota = async (opts) => {
        const req = parseGetQuotaRequest(opts);
        await ensureRemoteMounted();
        const api = getAcpApi();
        if (!api || typeof api.getAccountQuota !== 'function') {
          return { quota: null, unavailable: true };
        }
        const raw = await api.getAccountQuota(req);
        if (isRemoteFailureEnvelope(raw)) {
          return { quota: null, error: formatErrorMessage(raw.error) };
        }
        return parseGetQuotaResult(unwrapRemoteResult(raw));
      };

      const openAcpPane = (sessionId) => {
        if (this.disposed) return { ok: false, error: 'ACP 面板已卸载' };
        const cleanSession = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (!cleanSession || !isValidSessionId(cleanSession)) {
          return { ok: false, error: '缺少有效会话标识 sessionId' };
        }
        const sidebarRight = resolveService(ctx, 'sidebarRight');
        if (!sidebarRight) {
          return { ok: false, error: '右侧边栏服务 sidebarRight 暂不可用' };
        }
        const address = acpAddress(cleanSession);
        try {
          if (typeof sidebarRight.toggleResource === 'function') {
            sidebarRight.toggleResource(address, { kind: ACP_RESOURCE_PROTOCOL });
            return { ok: true, address, toggled: true };
          }
          if (typeof sidebarRight.openResource === 'function') {
            sidebarRight.openResource(address, { kind: ACP_RESOURCE_PROTOCOL });
            return { ok: true, address, toggled: false };
          }
          return { ok: false, error: '右侧边栏不支持 openResource' };
        } catch (err) {
          return { ok: false, error: formatErrorMessage(err) };
        }
      };

      this.ensureRemoteMounted = ensureRemoteMounted;
      this.fetchSnapshotOnce = fetchSnapshotOnce;
      this.respondPermission = respondPermission;
      this.cancelTurn = cancelTurn;
      this.listAcpModels = listAcpModels;
      this.getAccountQuota = getAccountQuota;
      this.openAcpPane = openAcpPane;

      // ── Live Resource Provider (dsh-resource://agy-acp/<sessionId>) ─────

      const createAcpResourceProvider = () => ({
        protocol: ACP_RESOURCE_PROTOCOL,
        open: async function* (address, context) {
          const signal = context && context.signal ? context.signal : undefined;
          if (signal && signal.aborted) return;

          const parsed = parseAcpAddress(address);
          if (!parsed) {
            yield makeRemoteFailureFrame('dsh-agy-acp/unsupported-address', '无效的 ACP 资源地址：' + String(address), { address });
            return;
          }

          const sessionId = parsed.sessionId;
          let backoffMs = 600;
          let currentStreamAbort = null;
          let resetPending = false;

          const onConnectionReset = () => {
            resetPending = true;
            backoffMs = 200;
            if (currentStreamAbort) {
              try { currentStreamAbort.abort(); } catch {}
            }
          };
          this._resetListeners.add(onConnectionReset);

          try {
            while (!signal || !signal.aborted) {
              resetPending = false;
              const loopEpoch = mountEpoch;
              try {
                const initial = await fetchSnapshotOnce(sessionId, loopEpoch);
                if (signal && signal.aborted) return;
                if (loopEpoch !== mountEpoch || resetPending) continue;
                yield { ok: true, value: initial };
                backoffMs = 600;
              } catch (err) {
                if (signal && signal.aborted) return;
                if ((err && err.code === 'DSH_AGY_ACP_STALE_EPOCH') || loopEpoch !== mountEpoch || resetPending) {
                  continue;
                }
                yield makeRemoteFailureFrame('dsh-agy-acp/read-failed', formatErrorMessage(err), { sessionId });
              }

              if (signal && signal.aborted) return;
              if (loopEpoch !== mountEpoch || resetPending) continue;

              const api = getAcpApi();
              if (api && typeof api.watchSession === 'function') {
                const streamAbort = new AbortController();
                currentStreamAbort = streamAbort;
                const onCallerAbort = () => streamAbort.abort();
                if (signal && typeof signal.addEventListener === 'function') {
                  signal.addEventListener('abort', onCallerAbort, { once: true });
                }
                let streamHandle = null;
                try {
                  streamHandle = api.watchSession({ sessionId }, streamAbort.signal);
                  if (streamHandle && typeof streamHandle.then === 'function') {
                    streamHandle = await streamHandle;
                  }
                  if (loopEpoch !== mountEpoch || resetPending) {
                    continue;
                  }
                  if (streamHandle && typeof streamHandle[Symbol.asyncIterator] === 'function') {
                    for await (const rawFrame of streamHandle) {
                      if ((signal && signal.aborted) || loopEpoch !== mountEpoch || resetPending) break;
                      if (isRemoteFailureEnvelope(rawFrame)) {
                        yield makeRemoteFailureFrame(
                          'dsh-agy-acp/stream-error',
                          formatErrorMessage(rawFrame.error || rawFrame.failure || rawFrame),
                          { sessionId }
                        );
                        continue;
                      }
                      const unwrappedFrame = unwrapRemoteResult(rawFrame);
                      if (isRemoteFailureEnvelope(unwrappedFrame)) {
                        yield makeRemoteFailureFrame(
                          'dsh-agy-acp/stream-error',
                          formatErrorMessage(unwrappedFrame.error || unwrappedFrame.failure || unwrappedFrame),
                          { sessionId }
                        );
                        continue;
                      }
                      let snap;
                      try {
                        snap = parseSnapshotResult(unwrappedFrame);
                      } catch (parseErr) {
                        yield makeRemoteFailureFrame(
                          'dsh-agy-acp/invalid-frame',
                          formatErrorMessage(parseErr),
                          { sessionId }
                        );
                        continue;
                      }
                      if (snap.sessionId && snap.sessionId !== sessionId) {
                        yield makeRemoteFailureFrame(
                          'dsh-agy-acp/session-mismatch',
                          'snapshot sessionId mismatch',
                          { sessionId, receivedSessionId: snap.sessionId }
                        );
                        continue;
                      }
                      yield { ok: true, value: snap.sessionId ? snap : { ...snap, sessionId } };
                      backoffMs = 600;
                      if ((signal && signal.aborted) || loopEpoch !== mountEpoch || resetPending) break;
                    }
                  }
                } catch (streamErr) {
                  if (!(signal && signal.aborted) && loopEpoch === mountEpoch && !resetPending) {
                    yield makeRemoteFailureFrame('dsh-agy-acp/stream-error', formatErrorMessage(streamErr), { sessionId });
                  }
                } finally {
                  if (signal && typeof signal.removeEventListener === 'function') {
                    signal.removeEventListener('abort', onCallerAbort);
                  }
                  currentStreamAbort = null;
                  streamAbort.abort();
                  if (streamHandle && typeof streamHandle.dispose === 'function') {
                    try { streamHandle.dispose(); } catch {}
                  }
                }
              } else {
                await sleepWithAbort(1500, signal);
                continue;
              }

              if (signal && signal.aborted) return;
              if (resetPending || loopEpoch !== mountEpoch) continue;
              await sleepWithAbort(backoffMs, signal);
              backoffMs = Math.min(4000, Math.round(backoffMs * 1.6));
            }
          } finally {
            this._resetListeners.delete(onConnectionReset);
          }
        }.bind(this),
      });

      this.createAcpResourceProvider = createAcpResourceProvider;

      // ── Shared Per-Session Hub (Fallback when slot has no useResource) ──

      const subscribeSessionHub = (sessionId, listener) => {
        if (!sessionId || !isValidSessionId(sessionId) || typeof listener !== 'function') {
          return () => {};
        }
        let entry = this._sessionEntries.get(sessionId);
        if (!entry) {
          const controller = new AbortController();
          entry = {
            sessionId,
            controller,
            listeners: new Set(),
            state: { sessionId, status: 'loading', snapshot: null, failure: null },
          };
          this._sessionEntries.set(sessionId, entry);
          const provider = createAcpResourceProvider();
          const address = acpAddress(sessionId);
          void (async () => {
            try {
              for await (const frame of provider.open(address, { signal: controller.signal })) {
                if (controller.signal.aborted) break;
                if (frame && frame.ok === true) {
                  const snap = frame.value;
                  if (!snap || (snap.sessionId && snap.sessionId !== sessionId)) continue;
                  entry.state = { sessionId, status: 'live', snapshot: snap, failure: null };
                } else if (frame && frame.ok === false) {
                  entry.state = {
                    sessionId,
                    status: 'failed',
                    snapshot: null,
                    failure: frame.failure || { message: '读取失败' },
                  };
                }
                for (const fn of [...entry.listeners]) {
                  try { fn(entry.state); } catch {}
                }
              }
            } catch {}
          })();
        }
        entry.listeners.add(listener);
        if (entry.state.snapshot || entry.state.status === 'failed') {
          listener(entry.state);
        }
        return () => {
          entry.listeners.delete(listener);
          if (entry.listeners.size === 0) {
            entry.controller.abort();
            this._sessionEntries.delete(sessionId);
          }
        };
      };

      // Separate hook-safe bridge components: never invoke `useResource` conditionally.
      function SessionSnapshotResourceBridge({ sessionId, useResource, render }) {
        const res = useResource(acpAddress(sessionId));
        if (!res) {
          return render({ sessionId, status: 'loading', snapshot: null, failure: null });
        }
        if (isRemoteFailureEnvelope(res) || res.status === 'failed') {
          return render({
            sessionId,
            status: 'failed',
            snapshot: null,
            failure: res.failure || res.error || { message: '读取失败' },
          });
        }
        if (res.value !== undefined && res.value !== null) {
          if (isRemoteFailureEnvelope(res.value)) {
            return render({
              sessionId,
              status: 'failed',
              snapshot: null,
              failure: res.value.failure || res.value.error || { message: '读取失败' },
            });
          }
          const snap = normalizeAcpSnapshot(res.value, sessionId);
          if (snap.sessionId && snap.sessionId !== sessionId) {
            return render({
              sessionId,
              status: 'loading',
              snapshot: null,
              failure: null,
            });
          }
          return render({
            sessionId,
            status: res.status || 'live',
            snapshot: snap,
            failure: res.failure || null,
          });
        }
        return render({
          sessionId,
          status: res.status || 'loading',
          snapshot: null,
          failure: res.failure || null,
        });
      }

      function SessionSnapshotHubBridge({ sessionId, render }) {
        const [hubState, setHubState] = useState(() => ({
          sessionId,
          status: 'loading',
          snapshot: null,
          failure: null,
        }));

        useEffect(() => {
          let cancelled = false;
          setHubState({ sessionId, status: 'loading', snapshot: null, failure: null });
          if (!active) return undefined;
          const off = subscribeSessionHub(sessionId, (next) => {
            if (cancelled) return;
            if (!next || next.sessionId !== sessionId) return;
            if (next.snapshot && next.snapshot.sessionId && next.snapshot.sessionId !== sessionId) return;
            setHubState(next);
          });
          return () => {
            cancelled = true;
            off();
          };
        }, [sessionId]);

        const matched =
          hubState &&
          hubState.sessionId === sessionId &&
          (!hubState.snapshot || !hubState.snapshot.sessionId || hubState.snapshot.sessionId === sessionId);

        const safeState = matched
          ? hubState
          : { sessionId, status: 'loading', snapshot: null, failure: null };

        return render(safeState);
      }

      function WithSessionSnapshot({ sourceProps, sessionId, render }) {
        const validSid = isValidSessionId(sessionId) ? sessionId : '';
        if (sourceProps && isPlainObject(sourceProps.snapshotOverride)) {
          if (isRemoteFailureEnvelope(sourceProps.snapshotOverride)) {
            return render({
              sessionId: validSid,
              status: 'failed',
              snapshot: null,
              failure: sourceProps.snapshotOverride.failure || sourceProps.snapshotOverride.error || { message: '读取失败' },
            });
          }
          const overrideSnap = normalizeAcpSnapshot(sourceProps.snapshotOverride, validSid);
          if (validSid && overrideSnap.sessionId && overrideSnap.sessionId !== validSid) {
            return render({ sessionId: validSid, status: 'loading', snapshot: null, failure: null });
          }
          return render({ sessionId: validSid, status: 'live', snapshot: overrideSnap, failure: null });
        }
        if (!validSid) {
          return render({ sessionId: '', status: 'idle', snapshot: null, failure: null });
        }
        if (sourceProps && typeof sourceProps.useResource === 'function') {
          return h(SessionSnapshotResourceBridge, {
            key: 'res:' + validSid,
            sessionId: validSid,
            useResource: sourceProps.useResource,
            render,
          });
        }
        return h(SessionSnapshotHubBridge, {
          key: 'hub:' + validSid,
          sessionId: validSid,
          render,
        });
      }

      // ── Shared Visual Subcomponents ─────────────────────────────────────

      function PhaseDot({ phase }) {
        const meta = PHASE_META[phase] || PHASE_META.idle;
        return h('span', {
          className: 'dsh-agy-dot dsh-agy-dot-' + meta.tone,
          title: meta.label,
          'aria-label': meta.label,
        });
      }

      const COMMAND_PREVIEW_MAX_CHARS = 200;
      const COMMAND_PREVIEW_MAX_LINES = 4;
      const FRONTEND_DIFF_MAX_LINES = 400;

      function DiffPreview({ diff, diffTruncated, defaultMaxLines }) {
        const [expanded, setExpanded] = useState(false);
        const collapsedLimit = defaultMaxLines || 24;
        const limit = expanded ? FRONTEND_DIFF_MAX_LINES : collapsedLimit;
        const built = useMemo(() => buildDiffLines(diff, limit), [diff, limit]);
        if (!diff) return null;
        const displayPath = normalizeWindowsPath(diff.path || '');
        const isServerTruncated = diffTruncated === true || diff.truncated === true;
        const isFrontendCapped = expanded && built.truncated;
        const expandLabel = built.total > FRONTEND_DIFF_MAX_LINES
          ? ('展开前 ' + FRONTEND_DIFF_MAX_LINES + ' 行（共 ' + built.total + ' 行）')
          : ('展开全部 ' + built.total + ' 行');
        return h('div', { className: 'dsh-agy-diff', 'data-acp-diff': displayPath || 'diff' },
          h('div', { className: 'dsh-agy-diff-head' },
            h('span', { title: displayPath }, displayPath || 'Diff 预览'),
            built.total > collapsedLimit
              ? h('button', {
                  type: 'button',
                  className: 'dsh-agy-btn dsh-agy-btn-sm',
                  'data-acp-toggle-diff': 'true',
                  onClick: () => setExpanded(!expanded),
                }, expanded ? '收起 Diff' : expandLabel)
              : null
          ),
          built.lines.length > 0
            ? h('div', { className: 'dsh-agy-diff-body', role: 'region', 'aria-label': 'Diff 预览' },
                ...built.lines.map((line, idx) => h('div', {
                  key: idx,
                  className: 'dsh-agy-diff-line dsh-agy-diff-' + line.kind,
                }, line.text))
              )
            : null,
          isFrontendCapped
            ? h('div', {
                className: 'dsh-agy-diff-capped',
                role: 'note',
                'data-acp-diff-frontend-capped': 'true',
              }, 'ℹ 前端仅展示前 ' + FRONTEND_DIFF_MAX_LINES + ' 行（共 ' + built.total + ' 行）')
            : null,
          isServerTruncated
            ? h('div', {
                className: 'dsh-agy-diff-truncated',
                role: 'note',
                'data-acp-diff-truncated': 'true',
              }, '⚠ Diff 已截断，仅展示部分内容')
            : null
        );
      }

      function PermissionCard({ perm, compact, expectedSessionId }) {
        const [submitting, setSubmitting] = useState(false);
        const [errorMsg, setErrorMsg] = useState('');
        const [cmdExpanded, setCmdExpanded] = useState(false);
        const aliveRef = useRef(true);
        useEffect(() => {
          aliveRef.current = true;
          return () => { aliveRef.current = false; };
        }, []);

        const normalizedPaths = useMemo(() => {
          const out = [];
          if (perm.diff && perm.diff.path) out.push(normalizeWindowsPath(perm.diff.path));
          if (Array.isArray(perm.locations)) {
            for (const loc of perm.locations) {
              const p = normalizeWindowsPath(loc);
              if (p && !out.includes(p)) out.push(p);
            }
          }
          return out;
        }, [perm.diff, perm.locations]);

        const sessionMismatch = Boolean(
          expectedSessionId && perm.sessionId && perm.sessionId !== expectedSessionId
        );
        if (sessionMismatch) return null;

        const handleSelect = async (payload) => {
          if (submitting || sessionMismatch) return;
          setSubmitting(true);
          setErrorMsg('');
          const res = await respondPermission({ requestId: perm.requestId, ...payload });
          if (!aliveRef.current) return;
          if (!res || res.ok !== true) {
            setSubmitting(false);
            setErrorMsg((res && res.error) ? res.error : '审批提交失败，请重试');
          }
        };

        const options = Array.isArray(perm.options) ? perm.options : [];
        const kindLabel = TOOL_KIND_LABELS[perm.kind] || perm.kind || '工具';
        const fullCommand = typeof perm.fullCommand === 'string' && perm.fullCommand.trim()
          ? perm.fullCommand
          : '';
        const commandLines = fullCommand ? fullCommand.split(/\r?\n/) : [];
        const commandChars = fullCommand ? Array.from(fullCommand).length : 0;
        const isLongCommand = Boolean(
          fullCommand && (commandChars > COMMAND_PREVIEW_MAX_CHARS || commandLines.length > COMMAND_PREVIEW_MAX_LINES)
        );
        const commandDisplayText = !isLongCommand || cmdExpanded
          ? fullCommand
          : Array.from(commandLines.slice(0, COMMAND_PREVIEW_MAX_LINES).join('\n'))
              .slice(0, COMMAND_PREVIEW_MAX_CHARS)
              .join('')
              .replace(/\s+$/, '') + '…';
        const showArgsSummary = Boolean(
          perm.argsSummary &&
          (!fullCommand || (perm.kind !== 'execute' && !fullCommand.includes(perm.argsSummary.replace(/…$/, ''))))
        );
        const diffTruncated = perm.diffTruncated === true || Boolean(perm.diff && perm.diff.truncated === true);

        return h('article', {
          className: 'dsh-agy-perm-card',
          'data-acp-permission-id': perm.requestId,
          'data-acp-tool': perm.name,
        },
          h('div', { className: 'dsh-agy-perm-head' },
            h('span', { className: 'dsh-agy-badge dsh-agy-badge-warn' }, kindLabel),
            h('span', { className: 'dsh-agy-badge' }, perm.name),
            h('span', { className: 'dsh-agy-perm-title' }, perm.title || perm.name)
          ),
          normalizedPaths.length > 0
            ? h('div', { className: 'dsh-agy-perm-path', 'data-acp-paths': normalizedPaths.join(',') }, normalizedPaths.join(' · '))
            : null,
          fullCommand
            ? h('div', { className: 'dsh-agy-cmd-box', 'data-acp-full-command': 'true' },
                h('div', { className: 'dsh-agy-cmd-head' },
                  h('span', null, '待执行命令（共 ' + commandChars + ' 字符）'),
                  isLongCommand
                    ? h('button', {
                        type: 'button',
                        className: 'dsh-agy-btn dsh-agy-btn-sm',
                        'data-acp-toggle-command': 'true',
                        'aria-expanded': cmdExpanded,
                        onClick: () => setCmdExpanded(!cmdExpanded),
                      }, cmdExpanded ? '收起命令' : '展开完整命令')
                    : null
                ),
                h('pre', {
                  className: 'dsh-agy-cmd-pre' + (cmdExpanded ? ' is-expanded' : ''),
                  'data-acp-command-text': 'true',
                }, commandDisplayText)
              )
            : null,
          showArgsSummary
            ? h('pre', { className: 'dsh-agy-perm-args' }, perm.argsSummary)
            : null,
          perm.diff
            ? h(DiffPreview, { diff: perm.diff, diffTruncated, defaultMaxLines: compact ? 16 : 36 })
            : null,
          h('div', { className: 'dsh-agy-perm-actions', role: 'group', 'aria-label': '权限审批操作' },
            ...options.map((opt) => {
              const tone = optionButtonTone(opt);
              const cls = 'dsh-agy-btn' + (tone === 'allow' ? ' dsh-agy-btn-allow' : (tone === 'deny' ? ' dsh-agy-btn-deny' : ''));
              return h('button', {
                key: opt.optionId,
                type: 'button',
                className: cls,
                'data-acp-option-id': opt.optionId,
                'data-acp-option-kind': opt.kind || '',
                disabled: submitting,
                onClick: () => handleSelect({ optionId: opt.optionId }),
              }, submitting ? '提交中…' : formatPermissionOptionLabel(opt));
            }),
            h('button', {
              type: 'button',
              className: 'dsh-agy-btn dsh-agy-btn-deny',
              'data-acp-cancel-permission': 'true',
              disabled: submitting,
              onClick: () => handleSelect({ cancelled: true }),
            }, submitting ? '提交中…' : '取消 / 拒绝')
          ),
          errorMsg
            ? h('p', { className: 'dsh-agy-perm-err', role: 'alert', 'data-acp-perm-error': 'true' }, errorMsg)
            : null
        );
      }

      // ── 1. Composer Permission Dock (conversation.composer.dock) ────────

      function AcpPermissionDockContent({ sessionId, snapshot }) {
        if (!snapshot || !Array.isArray(snapshot.pendingPermissions) || snapshot.pendingPermissions.length === 0) {
          return null;
        }
        if (sessionId && snapshot.sessionId && snapshot.sessionId !== sessionId) {
          return null;
        }
        const matchedPermissions = snapshot.pendingPermissions.filter(
          (perm) => !sessionId || !perm.sessionId || perm.sessionId === sessionId
        );
        if (matchedPermissions.length === 0) return null;

        return h('section', {
          className: 'dsh-agy-dock',
          role: 'region',
          'aria-label': 'Antigravity 权限审批',
          'data-dsh-agy-permission-dock': 'true',
          'data-session-id': snapshot.sessionId || sessionId,
        },
          h('div', { className: 'dsh-agy-dock-head' },
            h(PhaseDot, { phase: 'awaiting_permission' }),
            h('span', { className: 'dsh-agy-dock-title' }, 'Antigravity 请求执行权限'),
            h('span', { className: 'dsh-agy-dock-count' }, String(matchedPermissions.length) + ' 项待审批'),
            sessionId
              ? h('button', {
                  type: 'button',
                  className: 'dsh-agy-btn dsh-agy-btn-sm',
                  style: { marginLeft: 'auto' },
                  'data-acp-open-sidebar': 'true',
                  onClick: () => openAcpPane(sessionId),
                }, '右侧栏详情')
              : null
          ),
          h('div', { className: 'dsh-agy-dock-list' },
            ...matchedPermissions.map((perm) => h(PermissionCard, {
              key: perm.requestId,
              perm,
              compact: true,
              expectedSessionId: sessionId,
            }))
          )
        );
      }

      function AcpPermissionDock(props) {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
        return h(WithSessionSnapshot, {
          sourceProps: props,
          sessionId,
          render: ({ snapshot }) => h(AcpPermissionDockContent, { key: sessionId || 'none', sessionId, snapshot }),
        });
      }

      // ── 2. Right Sidebar Timeline Pane (sidebar.right.pane.tab) ─────────

      function ToolTimelineItem({ tool }) {
        const [expanded, setExpanded] = useState(tool.status === 'failed' || tool.status === 'pending');
        const statusMeta = TOOL_STATUS_META[tool.status] || TOOL_STATUS_META.in_progress;
        const kindLabel = TOOL_KIND_LABELS[tool.kind] || tool.kind || '工具';
        const durationMs = tool.startedAt > 0 && tool.updatedAt >= tool.startedAt
          ? tool.updatedAt - tool.startedAt
          : undefined;
        const locations = Array.isArray(tool.locations)
          ? tool.locations.map(normalizeWindowsPath).filter(Boolean)
          : [];
        const hasDetails = Boolean(tool.argsSummary || tool.outputSummary || tool.diff || locations.length > 0);

        return h('article', {
          className: 'dsh-agy-tool',
          'data-acp-tool-id': tool.toolCallId,
          'data-acp-tool-status': tool.status,
        },
          h('button', {
            type: 'button',
            className: 'dsh-agy-tool-summary',
            'aria-expanded': expanded,
            onClick: () => setExpanded(!expanded),
          },
            h('span', { className: 'dsh-agy-badge dsh-agy-badge-' + statusMeta.tone }, statusMeta.label),
            h('span', { className: 'dsh-agy-badge' }, kindLabel),
            h('span', { className: 'dsh-agy-tool-name' }, tool.name),
            tool.title ? h('span', { className: 'dsh-agy-tool-title', title: tool.title }, tool.title) : null,
            tool.turnIndex > 0 ? h('span', { className: 'dsh-agy-badge' }, 'T' + tool.turnIndex) : null,
            h('span', { className: 'dsh-agy-tool-dur' }, durationMs !== undefined ? formatDurationMs(durationMs) : '—'),
            hasDetails ? h('span', { 'aria-hidden': true }, expanded ? '▾' : '▸') : null
          ),
          expanded && hasDetails
            ? h('div', { className: 'dsh-agy-tool-detail' },
                locations.length > 0
                  ? h('div', { className: 'dsh-agy-perm-path', 'data-acp-tool-locations': locations.join(',') }, locations.join(' · '))
                  : null,
                tool.argsSummary
                  ? h('div', null,
                      h('div', { className: 'dsh-agy-usage-label' }, '参数摘要'),
                      h('pre', { className: 'dsh-agy-tool-pre' }, tool.argsSummary)
                    )
                  : null,
                tool.diff
                  ? h(DiffPreview, {
                      diff: tool.diff,
                      diffTruncated: tool.diffTruncated === true || tool.diff.truncated === true,
                      defaultMaxLines: 40,
                    })
                  : null,
                tool.outputSummary
                  ? h('div', null,
                      h('div', { className: 'dsh-agy-usage-label' }, '执行输出'),
                      h('pre', { className: 'dsh-agy-tool-pre' }, tool.outputSummary)
                    )
                  : null
              )
            : null
        );
      }

      function AccountQuotaStrip({ quotaOverride }) {
        const initialQuota = quotaOverride !== undefined ? normalizeAccountQuota(quotaOverride) : null;
        const [quota, setQuota] = useState(initialQuota);
        const [loading, setLoading] = useState(false);
        const [errorMsg, setErrorMsg] = useState('');
        const [available, setAvailable] = useState(quotaOverride !== undefined);
        const aliveRef = useRef(true);

        useEffect(() => {
          aliveRef.current = true;
          return () => { aliveRef.current = false; };
        }, []);

        useEffect(() => {
          if (quotaOverride !== undefined) {
            setQuota(normalizeAccountQuota(quotaOverride));
            setAvailable(true);
            setErrorMsg('');
            return;
          }
          let cancelled = false;
          setLoading(true);
          getAccountQuota({ force: false })
            .then((res) => {
              if (cancelled || !aliveRef.current) return;
              if (res && res.unavailable === true) {
                setAvailable(false);
                return;
              }
              setAvailable(true);
              if (res && res.quota) setQuota(res.quota);
              if (res && res.error) setErrorMsg(res.error);
            })
            .catch(() => {
              if (!cancelled && aliveRef.current) setAvailable(false);
            })
            .finally(() => {
              if (!cancelled && aliveRef.current) setLoading(false);
            });
          return () => { cancelled = true; };
        }, [quotaOverride]);

        if (!available && !quota && !errorMsg) return null;

        const handleRefresh = async () => {
          if (loading) return;
          setLoading(true);
          setErrorMsg('');
          try {
            const res = await getAccountQuota({ force: true });
            if (!aliveRef.current) return;
            if (res && res.unavailable === true) {
              setErrorMsg('Host 端额度查询服务暂不可用');
              return;
            }
            if (res && res.quota) setQuota(res.quota);
            if (res && res.error) setErrorMsg(res.error);
          } catch (err) {
            if (aliveRef.current) setErrorMsg(formatErrorMessage(err));
          } finally {
            if (aliveRef.current) setLoading(false);
          }
        };

        const ageText = quota && quota.fetchedAt ? formatQuotaAge(quota.fetchedAt) : '';

        return h('section', {
          className: 'dsh-agy-quota',
          'aria-label': '套餐剩余额度',
          'data-acp-quota-strip': 'true',
        },
          h('div', { className: 'dsh-agy-quota-head' },
            h('span', { className: 'dsh-agy-section-title' }, '套餐剩余额度'),
            h('div', { className: 'dsh-agy-quota-meta' },
              ageText ? h('span', null, ageText) : null,
              h('button', {
                type: 'button',
                className: 'dsh-agy-btn dsh-agy-btn-sm',
                'data-acp-refresh-quota': 'true',
                disabled: loading,
                onClick: handleRefresh,
              }, loading ? '刷新中…' : '刷新')
            )
          ),
          errorMsg
            ? h('p', { className: 'dsh-agy-perm-err', role: 'alert', 'data-acp-quota-error': 'true' }, errorMsg)
            : null,
          quota
            ? renderQuotaGroups(h, quota)
            : (loading
                ? h('span', { className: 'dsh-agy-usage-sub' }, '正在通过官方 agy -p /usage 查询额度…')
                : null)
        );
      }

      function AcpSidebarPaneContent({ sessionId, contentId, resourceState, quotaOverride }) {
        const [toolFilter, setToolFilter] = useState('all');
        const [cancelling, setCancelling] = useState(false);
        const [cancelErr, setCancelErr] = useState('');
        const aliveRef = useRef(true);
        useEffect(() => {
          aliveRef.current = true;
          return () => { aliveRef.current = false; };
        }, []);

        const snapshot = resourceState ? resourceState.snapshot : null;

        const filteredTools = useMemo(() => {
          const list = snapshot && Array.isArray(snapshot.tools) ? snapshot.tools : [];
          if (toolFilter === 'active') return list.filter((item) => item.status === 'in_progress' || item.status === 'pending');
          if (toolFilter === 'failed') return list.filter((item) => item.status === 'failed');
          if (toolFilter === 'edit') return list.filter((item) => item.kind === 'edit' || Boolean(item.diff));
          return list;
        }, [snapshot ? snapshot.tools : null, toolFilter]);

        if (!sessionId) {
          return h('div', { className: 'dsh-agy-empty' }, '无法解析 ACP 面板地址：' + String(contentId || ''));
        }
        if (resourceState && resourceState.status === 'failed' && !snapshot) {
          return h('div', { className: 'dsh-agy-empty', role: 'alert' },
            '读取 Antigravity ACP 状态失败：' + formatErrorMessage(resourceState.failure));
        }
        if (!snapshot) {
          return h('div', { className: 'dsh-agy-empty', role: 'status' }, '正在连接 Antigravity ACP 实时流…');
        }

        const phaseMeta = PHASE_META[snapshot.phase] || PHASE_META.idle;
        const matchedPermissions = Array.isArray(snapshot.pendingPermissions)
          ? snapshot.pendingPermissions.filter((perm) => !perm.sessionId || perm.sessionId === sessionId)
          : [];

        const handleCancel = async () => {
          if (cancelling || !snapshot.running) return;
          setCancelling(true);
          setCancelErr('');
          const res = await cancelTurn(sessionId);
          if (!aliveRef.current) return;
          setCancelling(false);
          if (!res || res.ok !== true) {
            setCancelErr((res && res.error) ? res.error : '中断失败');
          }
        };

        return h('div', {
          className: 'dsh-agy-pane',
          'data-dsh-agy-pane': 'true',
          'data-session-id': sessionId,
        },
          h('div', { className: 'dsh-agy-pane-top' },
            h('div', { className: 'dsh-agy-pane-row' },
              h(PhaseDot, { phase: snapshot.phase }),
              h('span', { className: 'dsh-agy-pane-title' }, 'Antigravity ACP'),
              h('span', { className: 'dsh-agy-badge dsh-agy-badge-' + (phaseMeta.tone === 'idle' || phaseMeta.tone === 'muted' ? 'working' : phaseMeta.tone) },
                phaseMeta.label),
              snapshot.running
                ? h('button', {
                    type: 'button',
                    className: 'dsh-agy-btn dsh-agy-btn-deny dsh-agy-btn-sm',
                    style: { marginLeft: 'auto' },
                    'data-acp-cancel-turn': 'true',
                    disabled: cancelling,
                    onClick: handleCancel,
                  }, cancelling ? '正在中断…' : '中断本轮')
                : null
            ),
            h('div', { className: 'dsh-agy-pane-row' },
              snapshot.modelId ? h('span', { className: 'dsh-agy-badge', title: snapshot.modelId }, snapshot.modelId) : null,
              snapshot.modeId ? h('span', { className: 'dsh-agy-badge' }, 'mode: ' + snapshot.modeId) : null,
              snapshot.acpSessionId
                ? h('span', { className: 'dsh-agy-badge', title: 'ACP Session: ' + snapshot.acpSessionId },
                    'acp:' + snapshot.acpSessionId.slice(0, 8))
                : null
            ),
            snapshot.contextReset === true
              ? h('p', {
                  className: 'dsh-agy-notice-warn',
                  role: 'status',
                  'data-acp-context-reset': 'true',
                }, 'ℹ 历史 ACP 会话未能恢复，已开启新会话')
              : null,
            cancelErr
              ? h('p', { className: 'dsh-agy-perm-err', role: 'alert' }, cancelErr)
              : null,
            snapshot.lastError
              ? h('p', { className: 'dsh-agy-perm-err', role: 'alert', 'data-acp-last-error': 'true' }, '⚠ ' + snapshot.lastError)
              : null
          ),
          h('div', { className: 'dsh-agy-pane-body' },
            // Official headless `agy -p /usage --output-format json` quota strip
            h(AccountQuotaStrip, { quotaOverride }),

            // Token & runtime usage summary (aligned with DSH bottom stats)
            (() => {
              const u = snapshot.usage || normalizeAggregateUsage(null);
              const promptBase = u.totalInput + u.cacheRead + u.cacheWrite;
              const cachePct = formatPercent(u.cacheRead, promptBase);
              const speedText = formatTokensPerSec(u.totalOutput, u.totalDurationMs);
              const hasContext = u.contextSize > 0;
              const contextPct = hasContext ? formatPercent(u.contextUsed, u.contextSize) : '—';
              const lastTurn = snapshot.lastTurn;
              const lastTurnDur = lastTurn && typeof lastTurn.durationMs === 'number'
                ? formatDurationMs(lastTurn.durationMs)
                : '—';
              const lastTurnSub = lastTurn
                ? (lastTurn.usage && lastTurn.usage.totalTokens > 0
                    ? formatTokenCount(lastTurn.usage.totalTokens) + ' tok'
                    : ('工具 ' + lastTurn.toolCount + ' 次'))
                : '暂无记录';

              return h('div', { className: 'dsh-agy-usage-grid', 'aria-label': 'Token 与运行统计' },
                h('div', { className: 'dsh-agy-usage-cell', 'data-acp-stat': 'turns' },
                  h('span', { className: 'dsh-agy-usage-label' }, '轮次 / 工具'),
                  h('span', { className: 'dsh-agy-usage-val' }, u.turns + ' 轮 · ' + snapshot.tools.length + ' 工具'),
                  u.totalDurationMs > 0
                    ? h('span', { className: 'dsh-agy-usage-sub' }, '累计耗时 ' + formatDurationMs(u.totalDurationMs))
                    : null
                ),
                h('div', { className: 'dsh-agy-usage-cell', 'data-acp-stat': 'total' },
                  h('span', { className: 'dsh-agy-usage-label' }, '总用量'),
                  h('span', { className: 'dsh-agy-usage-val' }, formatTokenCount(u.totalTokens) + ' tok'),
                  speedText
                    ? h('span', { className: 'dsh-agy-usage-sub' }, '均速 ' + speedText)
                    : null
                ),
                h('div', { className: 'dsh-agy-usage-cell', 'data-acp-stat': 'cache' },
                  h('span', { className: 'dsh-agy-usage-label' }, '缓存命中'),
                  h('span', { className: 'dsh-agy-usage-val' }, formatTokenCount(u.cacheRead) + ' · ' + cachePct),
                  h('span', { className: 'dsh-agy-usage-sub' }, '非缓存 ' + formatTokenCount(u.totalInput))
                ),
                h('div', { className: 'dsh-agy-usage-cell', 'data-acp-stat': 'context' },
                  h('span', { className: 'dsh-agy-usage-label' }, '上下文占用'),
                  h('span', { className: 'dsh-agy-usage-val' }, contextPct),
                  h('span', { className: 'dsh-agy-usage-sub' },
                    hasContext
                      ? (formatTokenCount(u.contextUsed) + ' / ' + formatTokenCount(u.contextSize))
                      : '等待回报')
                ),
                h('div', { className: 'dsh-agy-usage-cell', 'data-acp-stat': 'output' },
                  h('span', { className: 'dsh-agy-usage-label' }, '输出 / 思考'),
                  h('span', { className: 'dsh-agy-usage-val' },
                    formatTokenCount(u.totalOutput) + ' / ' + formatTokenCount(u.thinking)),
                  u.totalOutput > 0
                    ? h('span', { className: 'dsh-agy-usage-sub' }, '思考占比 ' + formatPercent(u.thinking, u.totalOutput))
                    : null
                ),
                h('div', { className: 'dsh-agy-usage-cell', 'data-acp-stat': 'last-turn' },
                  h('span', { className: 'dsh-agy-usage-label' }, '最近一轮'),
                  h('span', { className: 'dsh-agy-usage-val' }, lastTurnDur),
                  h('span', { className: 'dsh-agy-usage-sub' }, lastTurnSub)
                )
              );
            })(),

            // Mirrored pending permissions
            matchedPermissions.length > 0
              ? h('section', { 'aria-label': '待审批权限', 'data-acp-sidebar-permissions': 'true' },
                  h('div', { className: 'dsh-agy-section-head', style: { marginBottom: '6px' } },
                    h('span', { className: 'dsh-agy-section-title' }, '待审批请求 (' + matchedPermissions.length + ')')
                  ),
                  h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                    ...matchedPermissions.map((perm) => h(PermissionCard, {
                      key: perm.requestId,
                      perm,
                      compact: false,
                      expectedSessionId: sessionId,
                    }))
                  )
                )
              : null,

            // Tool timeline
            h('section', { 'aria-label': '工具调用时间线', 'data-acp-tool-timeline': 'true' },
              h('div', { className: 'dsh-agy-section-head', style: { marginBottom: '6px' } },
                h('span', { className: 'dsh-agy-section-title' }, '工具调用时间线 (' + snapshot.tools.length + ')'),
                h('div', { className: 'dsh-agy-filterbar', role: 'toolbar', 'aria-label': '工具筛选' },
                  ...[
                    ['all', '全部'],
                    ['active', '进行中'],
                    ['edit', '编辑'],
                    ['failed', '失败'],
                  ].map(([id, label]) => h('button', {
                    key: id,
                    type: 'button',
                    className: 'dsh-agy-chip',
                    'data-active': String(toolFilter === id),
                    onClick: () => setToolFilter(id),
                  }, label))
                )
              ),
              filteredTools.length === 0
                ? h('div', { className: 'dsh-agy-empty' },
                    snapshot.tools.length === 0 ? '本会话尚未产生 AGY 工具调用记录。' : '当前筛选条件下暂无工具调用。')
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                    ...filteredTools.map((tool) => h(ToolTimelineItem, { key: tool.toolCallId, tool }))
                  )
            )
          )
        );
      }

      function AcpSidebarPane(props) {
        const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : { tab: props.tab || {} };
        const tabRecord = (info && info.tab) || {};
        const parsed = parseAcpAddress(tabRecord.contentId || '');
        const fallbackSid = typeof props.sessionId === 'string' && isValidSessionId(props.sessionId)
          ? props.sessionId
          : '';
        const sessionId = (parsed && parsed.sessionId) || fallbackSid;

        return h(WithSessionSnapshot, {
          sourceProps: props,
          sessionId,
          render: (resourceState) => h(AcpSidebarPaneContent, {
            key: sessionId || 'invalid',
            sessionId,
            contentId: tabRecord.contentId || '',
            resourceState,
            quotaOverride: props.quotaOverride,
          }),
        });
      }

      // ── 3. Header Status Pill (conversation.session.header.actions) ─────

      function AcpHeaderActionContent({ sessionId, snapshot }) {
        if (!snapshot) return null;
        if (sessionId && snapshot.sessionId && snapshot.sessionId !== sessionId) return null;
        const pendingCount = Array.isArray(snapshot.pendingPermissions) ? snapshot.pendingPermissions.length : 0;
        const visible = snapshot.active === true || snapshot.running === true || pendingCount > 0;
        if (!visible) return null;

        const toolCount = Array.isArray(snapshot.tools) ? snapshot.tools.length : 0;
        const phaseMeta = PHASE_META[snapshot.phase] || PHASE_META.idle;
        const metaText = pendingCount > 0
          ? ''
          : (snapshot.running
              ? phaseMeta.label + (toolCount > 0 ? ' · ' + toolCount : '')
              : (toolCount > 0 ? '工具 ' + toolCount : '已就绪'));

        return h('button', {
          type: 'button',
          className: 'dsh-agy-hdr-btn',
          'data-dsh-agy-header-btn': 'true',
          'data-has-pending': String(pendingCount > 0),
          title: '点击打开 / 切换 Antigravity ACP 实时工具与审批面板',
          onClick: () => openAcpPane(snapshot.sessionId || sessionId),
        },
          h(PhaseDot, { phase: pendingCount > 0 ? 'awaiting_permission' : snapshot.phase }),
          h('span', null, 'AGY'),
          pendingCount > 0
            ? h('span', { className: 'dsh-agy-hdr-badge', 'data-acp-pending-count': String(pendingCount) }, '待审批 ' + pendingCount)
            : h('span', { className: 'dsh-agy-hdr-meta' }, '· ' + metaText)
        );
      }

      function AcpHeaderAction(props) {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
        return h(WithSessionSnapshot, {
          sourceProps: props,
          sessionId,
          render: ({ snapshot }) => h(AcpHeaderActionContent, { key: sessionId || 'none', sessionId, snapshot }),
        });
      }

      // ── 4. Per-Turn Tail Summary Card (conversation.chat.turnTail) ──────

      function AcpTurnTailCardContent({ sessionId, turn, snapshot }) {
        const [expanded, setExpanded] = useState(false);
        const sessionMismatch = Boolean(
          sessionId && snapshot && snapshot.sessionId && snapshot.sessionId !== sessionId
        );
        const summary = sessionMismatch ? null : summarizeTurnForTail(snapshot, turn);
        const summaryTurnIndex = summary ? summary.turnIndex : -1;

        useEffect(() => {
          setExpanded(false);
        }, [sessionId, summaryTurnIndex]);

        if (!summary) return null;

        const durText = summary.durationMs !== undefined ? formatDurationMs(summary.durationMs) : '';
        const targetSid = (snapshot && snapshot.sessionId) || sessionId;
        const turnPromptBase = summary.usage
          ? summary.usage.inputTokens + summary.usage.cacheReadTokens + (summary.usage.cacheWriteTokens || 0)
          : 0;
        const turnCachePct = summary.usage && summary.usage.cacheReadTokens > 0 && turnPromptBase > 0
          ? formatPercent(summary.usage.cacheReadTokens, turnPromptBase)
          : '';
        const turnSpeed = summary.usage && summary.durationMs > 0
          ? formatTokensPerSec(summary.usage.outputTokens, summary.durationMs)
          : '';
        const turnTools = Array.isArray(summary.tools) ? summary.tools : [];
        const hasTools = summary.toolCount > 0 && turnTools.length > 0;
        const isExpanded = hasTools && expanded;
        const hiddenToolCount = summary.toolCount > turnTools.length ? summary.toolCount - turnTools.length : 0;

        return h('div', {
          className: 'dsh-agy-tail',
          'data-dsh-agy-turn-tail': String(summary.turnIndex),
          'data-acp-turn-is-latest': String(summary.isLatest === true),
          'data-acp-tail-expanded': String(isExpanded),
        },
          h('div', { className: 'dsh-agy-tail-row' },
            h('span', { className: 'dsh-agy-tail-brand' }, 'AGY ACP'),
            !summary.isLatest && summary.turnIndex > 0
              ? h('span', { className: 'dsh-agy-badge', 'data-acp-turn-history-badge': 'true' }, 'T' + summary.turnIndex)
              : null,
            summary.modelId ? h('span', { className: 'dsh-agy-badge' }, summary.modelId) : null,
            h('span', null, '工具调用 ' + summary.toolCount + ' 次'),
            durText ? h('span', null, '· 耗时 ' + durText) : null,
            turnSpeed ? h('span', null, '· ' + turnSpeed) : null,
            summary.usage && summary.usage.totalTokens > 0
              ? h('span', null, '· ' + formatTokenCount(summary.usage.totalTokens) + ' tok')
              : null,
            turnCachePct ? h('span', null, '· 缓存 ' + turnCachePct) : null,
            summary.deniedCount > 0
              ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-warn', 'data-acp-denied-badge': 'true' },
                  '⚠ ' + summary.deniedCount + ' 项被拒绝')
              : null,
            summary.failedCount > 0
              ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-error', 'data-acp-failed-badge': 'true' },
                  '✕ ' + summary.failedCount + ' 项失败')
              : null,
            summary.status === 'cancelled'
              ? h('span', { className: 'dsh-agy-badge' }, '已中断')
              : null,
            summary.status === 'error'
              ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-error' }, '异常结束')
              : null,
            (hasTools || targetSid)
              ? h('div', { className: 'dsh-agy-tail-actions' },
                  hasTools
                    ? h('button', {
                        type: 'button',
                        className: 'dsh-agy-btn dsh-agy-btn-sm',
                        'data-acp-toggle-turn-tools': 'true',
                        'aria-expanded': isExpanded,
                        onClick: () => setExpanded((prev) => !prev),
                      }, isExpanded ? '收起工具明细 ▴' : '展开工具明细 (' + turnTools.length + ') ▾')
                    : null,
                  targetSid
                    ? h('button', {
                        type: 'button',
                        className: 'dsh-agy-btn dsh-agy-btn-sm',
                        'data-acp-open-sidebar': 'true',
                        onClick: () => openAcpPane(targetSid),
                      }, '查看工具轨迹 →')
                    : null
                )
              : null
          ),
          isExpanded
            ? h('div', {
                className: 'dsh-agy-tail-tools',
                role: 'list',
                'aria-label': '本轮工具调用明细',
                'data-acp-turn-tools-list': String(summary.turnIndex),
              },
                ...turnTools.map((tool, idx) => {
                  const statusMeta = TOOL_STATUS_META[tool.status] || TOOL_STATUS_META.in_progress;
                  const kindLabel = TOOL_KIND_LABELS[tool.kind] || tool.kind || '工具';
                  const toolDurMs = tool.startedAt > 0 && tool.updatedAt >= tool.startedAt
                    ? tool.updatedAt - tool.startedAt
                    : undefined;
                  const fallbackLoc = Array.isArray(tool.locations) && tool.locations.length > 0
                    ? normalizeWindowsPath(tool.locations[0])
                    : '';
                  const displayTitle = tool.title || fallbackLoc || '';
                  const errSummary = tool.status === 'failed' && tool.outputSummary
                    ? redactDisplayText(tool.outputSummary, 160)
                    : '';
                  return h('div', {
                    key: tool.toolCallId || ('tail-tool-' + idx),
                    className: 'dsh-agy-tail-tool-row',
                    role: 'listitem',
                    'data-acp-tail-tool-id': tool.toolCallId,
                    'data-acp-tail-tool-status': tool.status,
                  },
                    h('button', {
                      type: 'button',
                      className: 'dsh-agy-tail-tool-btn',
                      'data-acp-tail-tool-open': tool.toolCallId,
                      disabled: !targetSid,
                      title: '点击打开右侧栏查看完整参数与 Diff',
                      onClick: () => { if (targetSid) openAcpPane(targetSid); },
                    },
                      h('div', { className: 'dsh-agy-tail-tool-main' },
                        h('span', { className: 'dsh-agy-badge dsh-agy-badge-' + statusMeta.tone }, statusMeta.label),
                        h('span', { className: 'dsh-agy-badge' }, kindLabel),
                        h('span', { className: 'dsh-agy-tail-tool-name' }, tool.name),
                        displayTitle
                          ? h('span', { className: 'dsh-agy-tail-tool-title', title: displayTitle }, displayTitle)
                          : null,
                        h('span', { className: 'dsh-agy-tail-tool-dur' }, toolDurMs !== undefined ? formatDurationMs(toolDurMs) : '—')
                      ),
                      errSummary
                        ? h('div', {
                            className: 'dsh-agy-tail-tool-err',
                            'data-acp-tail-tool-error': tool.toolCallId,
                          }, errSummary)
                        : null
                    )
                  );
                }),
                hiddenToolCount > 0
                  ? h('div', {
                      className: 'dsh-agy-tail-tools-note',
                      'data-acp-tail-tools-note': 'true',
                    }, 'ℹ 另有 ' + hiddenToolCount + ' 条较早工具记录未展示，完整参数与 Diff 请点击右侧栏查看。')
                  : null
              )
            : null
        );
      }

      function AcpTurnTailCard(props) {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
        return h(WithSessionSnapshot, {
          sourceProps: props,
          sessionId,
          render: ({ snapshot }) => h(AcpTurnTailCardContent, {
            key: (sessionId || 'none') + ':' + String(props.turn ?? 'latest'),
            sessionId,
            turn: props.turn,
            snapshot,
          }),
        });
      }

      const AcpSettingsSection = createAcpSettingsSection(React, h);

      this.components = {
        AcpPermissionDock,
        AcpSidebarPane,
        AcpHeaderAction,
        AcpTurnTailCard,
        AcpSettingsSection,
        PermissionCard,
        DiffPreview,
      };

      // ── Lifecycle Effects & Slot Registration ───────────────────────────

      const ownEffect = (label, setup) => {
        if (typeof ctx.effect === 'function') {
          const off = ctx.effect(() => {
            const cleanup = setup();
            return typeof cleanup === 'function' ? cleanup : () => {};
          }, label);
          if (typeof off === 'function') this._cleanups.push(off);
        } else {
          const cleanup = setup();
          if (typeof cleanup === 'function') this._cleanups.push(cleanup);
        }
      };

      ownEffect('dsh-agy-acp: styles', () => {
        if (typeof document !== 'undefined' && document.head && typeof document.createElement === 'function') {
          const styleEl = document.createElement('style');
          styleEl.setAttribute('data-dsh-agy-acp-styles', 'true');
          styleEl.textContent = ACP_CSS;
          document.head.appendChild(styleEl);
          return () => styleEl.remove();
        }
        return () => {};
      });

      ownEffect('dsh-agy-acp: remote lifetime', () => {
        void ensureRemoteMounted().catch(() => {});
        const offReset = typeof ctx.on === 'function'
          ? ctx.on('connection/reset', () => {
              mountEpoch += 1;
              const nextEpoch = mountEpoch;
              const prevDispose = disposeMount;
              disposeMount = null;
              mountedRemoteIdentity = null;
              if (typeof prevDispose === 'function') {
                void Promise.resolve().then(() => prevDispose()).catch(() => {});
              }
              // Immediately abort in-flight streams from the old epoch before remounting.
              for (const listener of [...this._resetListeners]) {
                try { listener(); } catch {}
              }
              void ensureRemoteMounted(nextEpoch).catch(() => {});
            })
          : null;
        return async () => {
          active = false;
          mountEpoch += 1;
          if (typeof offReset === 'function') offReset();
          for (const entry of this._sessionEntries.values()) {
            try { entry.controller.abort(); } catch {}
          }
          this._sessionEntries.clear();
          this._resetListeners.clear();
          if (pendingMount) {
            try { await pendingMount; } catch {}
          }
          const unmount = disposeMount;
          disposeMount = null;
          mountedRemoteIdentity = null;
          if (typeof unmount === 'function') {
            try { await unmount(); } catch {}
          }
        };
      });

      const slots = resolveService(ctx, 'slots');
      if (slots && typeof slots.register === 'function') {
        const registerSlot = (slotName, spec, component) => {
          if (typeof slots.inject === 'function') {
            return slots.inject(slotName, () => slots.register(spec, component));
          }
          return slots.register(spec, component);
        };

        ownEffect('dsh-agy-acp: conversation & sidebar slots', () => {
          const offs = [];
          offs.push(registerSlot(COMPOSER_DOCK_SLOT, {
            name: COMPOSER_DOCK_SLOT,
            id: 'dsh-agy-acp-permission-dock',
            order: -50,
            inject: (sessionId) => ({ sessionId }),
          }, AcpPermissionDock));
          offs.push(registerSlot(HEADER_ACTION_SLOT, {
            name: HEADER_ACTION_SLOT,
            id: 'dsh-agy-acp-header',
            order: -16,
            inject: (sessionId) => ({ sessionId }),
          }, AcpHeaderAction));
          offs.push(registerSlot(TURN_TAIL_SLOT, {
            name: TURN_TAIL_SLOT,
            id: 'dsh-agy-acp-turn-tail',
            order: 15,
            inject: (sessionId) => ({ sessionId }),
          }, AcpTurnTailCard));
          offs.push(registerSlot(SIDEBAR_TAB_SLOT, {
            name: SIDEBAR_TAB_SLOT,
            key: ACP_TAB_ID,
          }, AcpSidebarPane));
          return () => {
            for (const off of offs.reverse()) {
              if (typeof off === 'function') {
                try { off(); } catch {}
              }
            }
          };
        });
      }

      // Sidebar resource provider + tab registration
      const mountSidebarServices = (sctx) => {
        const resources = resolveService(sctx, 'resources');
        const tabRegistry = resolveService(sctx, 'sidebarRightTabs');
        const offs = [];
        if (resources && typeof resources.register === 'function') {
          offs.push(resources.register(createAcpResourceProvider()));
        }
        if (tabRegistry && typeof tabRegistry.register === 'function') {
          offs.push(tabRegistry.register({
            id: ACP_TAB_ID,
            kind: ACP_RESOURCE_PROTOCOL,
            patterns: ['dsh-resource://agy-acp/**'],
            priority: 'extension',
            keepMounted: true,
            canOpen: (address) => parseAcpAddress(address) !== null,
            title: () => 'Antigravity ACP',
          }));
        }
        return () => {
          for (const off of offs.reverse()) {
            if (typeof off === 'function') {
              try { off(); } catch {}
            }
          }
        };
      };

      if (resolveService(ctx, 'resources') && resolveService(ctx, 'sidebarRightTabs')) {
        ownEffect('dsh-agy-acp: direct sidebar services', () => mountSidebarServices(ctx));
      } else if (typeof ctx.inject === 'function') {
        ctx.inject(['resources', 'sidebarRightTabs'], (sctx) => {
          ownEffect('dsh-agy-acp: sidebar resources & tabs', () => mountSidebarServices(sctx));
        });
      }

      // Inline config panel on the plugin detail page (plugins.bundle.config, key: 'dsh-agy-acp')
      const mountSettingsSection = (sctx) => {
        const configForms = resolveService(sctx, 'configForms');
        const localeSvc = resolveService(sctx, 'locale');
        const slotSvc = resolveService(sctx, 'slots');
        if (!configForms || typeof configForms.get !== 'function') return () => {};
        if (!localeSvc || typeof localeSvc.register !== 'function' || typeof localeSvc.bind !== 'function') return () => {};
        if (!slotSvc || typeof slotSvc.register !== 'function') return () => {};

        const offs = [];
        offs.push(localeSvc.register(ACP_SETTINGS_NS, SETTINGS_DICTS));
        const bindLocale = () => localeSvc.bind(ACP_SETTINGS_NS);
        const register = () => {
          const form = configForms.get(ACP_SETTINGS_ID);
          // 宿主渲染 keyed slot 时只传 { view: 'page' }；闭包兜底保证 form/t/listModels/fetchQuota 一定可用，
          // 同时保留 props 覆盖入口以兼容单测与未来宿主显式注入。
          const InlineBundleConfig = (props) => h(AcpSettingsSection, {
            form,
            t: bindLocale(),
            listModels: listAcpModels,
            fetchQuota: getAccountQuota,
            ...(props || {}),
          });
          return slotSvc.register({
            name: BUNDLE_CONFIG_SLOT,
            key: ACP_BUNDLE_KEY,
            locale: ACP_SETTINGS_NS,
            inject: () => ({ form, t: bindLocale(), listModels: listAcpModels, fetchQuota: getAccountQuota }),
          }, InlineBundleConfig);
        };

        if (typeof configForms.whileServed === 'function') {
          offs.push(configForms.whileServed([ACP_SETTINGS_ID], () => {
            const inner = typeof slotSvc.inject === 'function'
              ? slotSvc.inject(BUNDLE_CONFIG_SLOT, register)
              : register();
            return typeof inner === 'function' ? inner : () => {};
          }));
        } else if (typeof slotSvc.inject === 'function') {
          offs.push(slotSvc.inject(BUNDLE_CONFIG_SLOT, register));
        } else {
          offs.push(register());
        }

        return () => {
          for (const off of offs.reverse()) {
            if (typeof off === 'function') {
              try { off(); } catch {}
            }
          }
        };
      };

      if (resolveService(ctx, 'configForms') && resolveService(ctx, 'locale')) {
        ownEffect('dsh-agy-acp: settings section', () => mountSettingsSection(ctx));
      } else if (typeof ctx.inject === 'function') {
        ctx.inject(['configForms', 'locale'], (sctx) => {
          ownEffect('dsh-agy-acp: settings section', () => mountSettingsSection(sctx));
        });
      }
    }

    dispose() {
      if (this.disposed) return undefined;
      this.disposed = true;
      const pending = this._cleanups.splice(0).reverse();
      const asyncResults = [];
      for (const off of pending) {
        try {
          const result = off();
          if (result && typeof result.then === 'function') asyncResults.push(result);
        } catch {}
      }
      for (const entry of this._sessionEntries.values()) {
        try { entry.controller.abort(); } catch {}
      }
      this._sessionEntries.clear();
      this._resetListeners.clear();
      return asyncResults.length > 0 ? Promise.allSettled(asyncResults) : undefined;
    }
  }

  // ── Exports & Browser ModuleLoader Registration ─────────────────────────

  const exportedApi = {
    PLUGIN_ID,
    ACP_SERVICE,
    ACP_TYPERT_PACKAGE,
    ACP_RESOURCE_PROTOCOL,
    ACP_RESOURCE_PREFIX,
    ACP_TAB_ID,
    ACP_SETTINGS_ID,
    ACP_SETTINGS_NS,
    ACP_SETTINGS_ORDER,
    ACP_BUNDLE_KEY,
    BUNDLE_CONFIG_SLOT,
    ACP_METHODS,
    ACP_MODES,
    ACP_PHASES,
    SETTINGS_DEFAULTS,
    SETTINGS_DICTS,
    ACP_REMOTE,
    ACP_CSS,
    unwrapRemoteResult,
    isRemoteFailureEnvelope,
    formatErrorMessage,
    isValidSessionId,
    normalizeWindowsPath,
    redactDisplayText,
    acpAddress,
    parseAcpAddress,
    normalizeAcpSnapshot,
    normalizeAcpModelEntry,
    normalizeAccountQuota,
    formatQuotaResetCountdown,
    buildDiffLines,
    formatDurationMs,
    formatTokenCount,
    summarizeTurnForTail,
    parseSessionRequest,
    parseRespondPermissionRequest,
    parseListModelsRequest,
    parseGetQuotaRequest,
    parseSnapshotResult,
    parseActionResult,
    parseListModelsResult,
    parseGetQuotaResult,
    createAcpSettingsSection,
    AcpClientPlugin,
  };

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({
      id: PLUGIN_ID,
      factory: (require) => {
        const module = { exports: {} };
        const exports = module.exports;
        Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
        const React = require('react');
        Object.assign(exports, exportedApi);
        exports.inject = ['slots', 'resources', 'sidebarRightTabs', 'sidebarRight', 'configForms', 'locale'];
        exports.apply = (ctx) => {
          const instance = new AcpClientPlugin(ctx, { React });
          return () => instance.dispose();
        };
        return module.exports;
      },
    });
  }

  if (typeof exports !== 'undefined') {
    Object.assign(exports, exportedApi);
  }
})();
