'use strict';

/**
 * `AgyAcpService` (`ctx.agyAcp`): manages the unmodified official `agy acp`
 * client lifecycle, DSH session <-> ACP session mapping, live `AcpSessionSnapshot`
 * state and watch streams (for both main chat sessions and Swarm worker keys),
 * interactive permission approvals with strict ownership/epoch/plan enforcement,
 * parent sandbox enforcement (`accessMode` + `allowedWriteRoots`), tainted
 * session quarantine, model catalog, and Swarm `runDirectTurn` / `stopWorker`.
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AcpClient, resolveAgyExecutable } = require('./acp-client.js');
const {
  ACP_MODES,
  DEFAULT_KNOWN_MODELS,
  MAX_TOOLS_PER_SESSION,
  MODEL_ALIASES,
  PROVIDER_ID,
  QUOTA_CACHE_TTL_MS,
  createEmptySessionSnapshot,
  extractFullCommand,
  extractToolDiffInfo,
  extractToolLocations,
  formatToolProgressLine,
  isPlainObject,
  isReadOnlyToolKind,
  normalizeAccountQuota,
  normalizeAcpConfig,
  normalizeEmbeddedWindowsPaths,
  normalizeModelEntry,
  normalizeReadOnlyMcpTools,
  normalizeSessionSnapshot,
  normalizeUsageSummary,
  normalizeHostUsageForContext,
  parseAgyUsageCliJson,
  redactSensitiveText,
  summarizeToolArgs,
  summarizeToolOutput,
} = require('./protocol.js');

const MAX_MODEL_ID_LEN = 128;
const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_CACHED_SESSIONS = 200;
const ACCESS_MODES = Object.freeze(['read-only', 'workspace-write', 'full-access']);

/**
 * Pick ONLY a single-use allow option (`kind === 'allow_once'`, or untyped `optionId === 'allow'`).
 * NEVER auto-select `allow_always` or any other multi-use/persistent kind.
 */
function pickSingleUseAllowOption(options) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const allowOnce = options.find(
    (o) => o?.kind === 'allow_once' && typeof o?.optionId === 'string' && o.optionId
  );
  if (allowOnce) return allowOnce.optionId;
  const untypedAllow = options.find(
    (o) =>
      o?.optionId === 'allow' &&
      (o?.kind === undefined || o?.kind === null || o?.kind === '')
  );
  return untypedAllow ? untypedAllow.optionId : null;
}

function pickDenyOption(options) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const rejectOnce = options.find((o) => o?.kind === 'reject_once');
  if (rejectOnce?.optionId) return rejectOnce.optionId;
  const anyReject = options.find(
    (o) =>
      (typeof o?.kind === 'string' && o.kind.startsWith('reject')) ||
      o?.optionId === 'deny'
  );
  return anyReject?.optionId || null;
}

function isRejectionOption(optionId, options) {
  if (!optionId) return true;
  if (optionId === 'deny' || optionId === 'reject') return true;
  const matched = Array.isArray(options)
    ? options.find((o) => o?.optionId === optionId)
    : null;
  if (matched && typeof matched.kind === 'string' && matched.kind.startsWith('reject')) {
    return true;
  }
  return false;
}

/**
 * Exact-only tool name matcher for `autoApproveToolNames` (Set, exact string array,
 * or predicate function). Wildcard prefixes are intentionally NOT supported.
 */
function matchesExactAutoApproveTool(matcher, toolName, toolCall) {
  if (!matcher || typeof toolName !== 'string' || !toolName) return false;
  if (typeof matcher === 'function') {
    try {
      return Boolean(matcher(toolName, toolCall));
    } catch {
      return false;
    }
  }
  if (matcher instanceof Set) {
    return matcher.has(toolName);
  }
  if (Array.isArray(matcher)) {
    return matcher.includes(toolName);
  }
  return false;
}

const SWARM_BRIDGE_DIRECT_TOOL_RE = /^mcp_dsh_swarm_(?:bridge|coord)(?:_|$)/i;
const SWARM_BRIDGE_SERVER_NAME_RE = /^dsh_swarm_(?:bridge|coord)(?:_|$)/i;
const MCP_WRAPPER_SERVER_FIELDS = Object.freeze(['ServerName', 'serverName', 'server_name']);
const MCP_WRAPPER_TOOL_FIELDS = Object.freeze(['ToolName', 'toolName', 'tool_name']);
const MCP_WRAPPER_ARG_FIELDS = Object.freeze(['Arguments', 'arguments', 'args', 'input', 'params']);
const KB_INSPECT_READ_ONLY_MODES = Object.freeze(new Set(['stats', 'context', 'relations', 'trace']));

function parsePlainObjectOrNull(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  let payload = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return { ok: false, value: null };
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, value: null };
  }
  return { ok: true, value: payload };
}

function extractKbInspectArgPayloads(toolCall, { isWrapper = false } = {}) {
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) {
    return { ok: false, payloads: [] };
  }
  const payloads = [];
  for (const raw of [toolCall.args, toolCall.rawInput]) {
    const parsed = parsePlainObjectOrNull(raw);
    if (!parsed.ok) return { ok: false, payloads: [] };
    if (!parsed.value) continue;
    if (!isWrapper) {
      payloads.push(parsed.value);
      continue;
    }
    let foundContainer = false;
    for (const field of MCP_WRAPPER_ARG_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(parsed.value, field)) continue;
      const inner = parsePlainObjectOrNull(parsed.value[field]);
      if (!inner.ok || !inner.value) return { ok: false, payloads: [] };
      payloads.push(inner.value);
      foundContainer = true;
    }
    const hasTopLevelKbKey = Object.keys(parsed.value).some((key) => {
      const lower = key.toLowerCase();
      return lower === 'mode' || lower === 'dry_run';
    });
    if (hasTopLevelKbKey) {
      payloads.push(parsed.value);
    } else if (!foundContainer) {
      return { ok: false, payloads: [] };
    }
  }
  return { ok: payloads.length > 0, payloads };
}

/**
 * Argument-level guard for `kb_inspect`: only pure read-only modes
 * (`stats`, `context`, `relations`, `trace`) or `mode: "sync"` with strict
 * boolean `dry_run: true` may pass read-only auto-approval.
 * Fail-closed on missing/malformed/conflicting arguments across `args` & `rawInput`.
 */
function isKbInspectArgsReadOnly(toolCall, { isWrapper = false } = {}) {
  const extracted = extractKbInspectArgPayloads(toolCall, { isWrapper });
  if (!extracted.ok || extracted.payloads.length === 0) return false;

  let agreedMode = null;
  let agreedDryRun = null;

  for (const payload of extracted.payloads) {
    let modeVal = null;
    for (const key of Object.keys(payload)) {
      if (key.toLowerCase() !== 'mode') continue;
      const val = payload[key];
      if (typeof val !== 'string') return false;
      const norm = val.trim().toLowerCase();
      if (!norm) return false;
      if (modeVal !== null && modeVal !== norm) return false;
      modeVal = norm;
    }
    if (!modeVal) return false;

    let dryRunSeen = false;
    let dryRunStrictTrue = false;
    for (const key of Object.keys(payload)) {
      if (key.toLowerCase() !== 'dry_run') continue;
      const val = payload[key];
      const isStrictTrue = key === 'dry_run' && val === true;
      if (dryRunSeen && dryRunStrictTrue !== isStrictTrue) return false;
      dryRunSeen = true;
      dryRunStrictTrue = isStrictTrue;
    }

    if (modeVal === 'sync') {
      if (!dryRunStrictTrue) return false;
    } else if (!KB_INSPECT_READ_ONLY_MODES.has(modeVal)) {
      return false;
    }

    if (agreedMode !== null && (agreedMode !== modeVal || agreedDryRun !== dryRunStrictTrue)) {
      return false;
    }
    agreedMode = modeVal;
    agreedDryRun = dryRunStrictTrue;
  }

  return agreedMode !== null;
}

/**
 * Detect whether a tool call targets `kb_inspect` with non-read-only arguments
 * (e.g. `mode: "sync"` without `dry_run: true`, or malformed/unverifiable args).
 * Blocks auto-approval even if ACP reports a read-only `toolKind`.
 */
function isBlockedKbInspectWriteCall(toolName, toolCall) {
  if (typeof toolName !== 'string' || !toolName) return false;
  const lowerName = toolName.trim().toLowerCase();
  if (!lowerName) return false;
  if (lowerName === 'call_mcp_tool') {
    const target = parseMcpWrapperTarget(toolCall);
    // An ambiguous wrapper cannot prove that the target is read-only. Do
    // not fall back to the reported tool kind when args/rawInput disagree.
    if (!target) return true;
    if (target.toolLower !== 'kb_inspect') return false;
    return !isKbInspectArgsReadOnly(toolCall, { isWrapper: true });
  }
  if (
    lowerName === 'kb_inspect' ||
    lowerName.endsWith('/kb_inspect') ||
    lowerName.endsWith('_kb_inspect')
  ) {
    return !isKbInspectArgsReadOnly(toolCall, { isWrapper: false });
  }
  return false;
}

function extractSingleStringFieldStrict(payload, fields) {
  let found = null;
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue;
    const val = payload[field];
    if (typeof val !== 'string') return { ok: false, value: null };
    const trimmed = val.trim();
    if (!trimmed) return { ok: false, value: null };
    if (found !== null && found.toLowerCase() !== trimmed.toLowerCase()) {
      return { ok: false, value: null };
    }
    found = trimmed;
  }
  return { ok: true, value: found };
}

function parseMcpWrapperTarget(toolCall) {
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return null;
  let resolved = null;
  for (const raw of [toolCall.args, toolCall.rawInput]) {
    if (raw === undefined || raw === null) continue;
    let payload = raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        payload = JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const serverRes = extractSingleStringFieldStrict(payload, MCP_WRAPPER_SERVER_FIELDS);
    const toolRes = extractSingleStringFieldStrict(payload, MCP_WRAPPER_TOOL_FIELDS);
    if (!serverRes.ok || !toolRes.ok) return null;
    if (serverRes.value && toolRes.value) {
      const pair = {
        serverLower: serverRes.value.toLowerCase(),
        toolLower: toolRes.value.toLowerCase(),
      };
      if (
        resolved &&
        (resolved.serverLower !== pair.serverLower || resolved.toolLower !== pair.toolLower)
      ) {
        return null;
      }
      resolved = pair;
    } else if (serverRes.value || toolRes.value) {
      return null;
    }
  }
  return resolved;
}

/**
 * Exact-match check for user-declared read-only MCP tools (`serverName/toolName`).
 * Supports both Antigravity's `call_mcp_tool` wrapper (which reports `kind: 'execute'`)
 * and direct flattened MCP tool names (`mcp_<server>_<tool>` / `<server>/<tool>`).
 * Fail-closed on malformed/conflicting payloads and always rejects `dsh_swarm_bridge*`.
 */
function matchesReadOnlyMcpAllowlist(allowlist, toolName, toolCall) {
  if (typeof toolName !== 'string' || !toolName) return false;
  const entries = normalizeReadOnlyMcpTools(allowlist);
  if (entries.length === 0) return false;
  if (isSwarmBridgeToolReference(toolName, toolCall)) return false;

  const lowerName = toolName.trim().toLowerCase();
  if (lowerName === 'call_mcp_tool') {
    const target = parseMcpWrapperTarget(toolCall);
    if (!target) return false;
    const canonical = `${target.serverLower}/${target.toolLower}`;
    if (!entries.some((entry) => entry.toLowerCase() === canonical)) return false;
    if (target.toolLower === 'kb_inspect') {
      return isKbInspectArgsReadOnly(toolCall, { isWrapper: true });
    }
    return true;
  }

  for (const entry of entries) {
    const slashIdx = entry.indexOf('/');
    if (slashIdx <= 0) continue;
    const serverLower = entry.slice(0, slashIdx).toLowerCase();
    const toolLower = entry.slice(slashIdx + 1).toLowerCase();
    if (lowerName === `${serverLower}/${toolLower}` || lowerName === `mcp_${serverLower}_${toolLower}`) {
      if (toolLower === 'kb_inspect') {
        return isKbInspectArgsReadOnly(toolCall, { isWrapper: false });
      }
      return true;
    }
  }
  return false;
}

/**
 * Detect whether a tool call targets any `dsh_swarm_bridge` / `dsh_swarm_bridge_*` MCP server
 * (direct `mcp_dsh_swarm_bridge...` name or `call_mcp_tool` wrapper args/rawInput).
 * Used to hard-deny cross-teammate / unallowlisted Swarm bridge calls even under `auto` / `full-access`.
 */
function isSwarmBridgeToolReference(toolName, toolCall) {
  if (typeof toolName !== 'string' || !toolName) return false;
  const clean = toolName.trim();
  if (!clean) return false;
  if (SWARM_BRIDGE_DIRECT_TOOL_RE.test(clean)) return true;
  if (SWARM_BRIDGE_SERVER_NAME_RE.test(clean.split('/')[0].trim())) return true;
  if (clean.toLowerCase() !== 'call_mcp_tool') return false;
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return false;

  for (const raw of [toolCall.args, toolCall.rawInput]) {
    if (raw === undefined || raw === null) continue;
    let payload = raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        payload = JSON.parse(trimmed);
      } catch {
        continue;
      }
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
    for (const field of MCP_WRAPPER_SERVER_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(payload, field)) continue;
      const val = payload[field];
      if (typeof val === 'string' && SWARM_BRIDGE_SERVER_NAME_RE.test(val.trim())) {
        return true;
      }
    }
  }
  return false;
}

function normalizeAccessMode(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return 'invalid';
  const clean = raw.trim().toLowerCase();
  if (clean === 'danger-full-access' || clean === 'full-access') return 'full-access';
  if (ACCESS_MODES.includes(clean)) return clean;
  return 'invalid';
}

function normalizeFsPathForComparison(rawPath, baseCwd, { requireResolvableParent = false } = {}) {
  if (typeof rawPath !== 'string') return '';
  let clean = rawPath.trim();
  if (!clean) return '';
  if (/^\/[A-Za-z]:[\\/]/.test(clean)) clean = clean.slice(1);
  // On POSIX, Windows drive-letter or UNC paths are never valid local paths under a POSIX workspace root.
  // Fail closed instead of letting path.resolve() splice them into baseCwd (which would read as in-root).
  if (process.platform !== 'win32' && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(clean)) {
    return requireResolvableParent ? null : '';
  }
  const resolved = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseCwd || process.cwd(), clean);
  // Resolve symlinks on the deepest existing ancestor to defeat symlink escapes
  let probe = resolved;
  const suffix = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      if (fs.existsSync(probe)) {
        const real = fs.realpathSync(probe);
        return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
      }
    } catch {
      return requireResolvableParent ? null : resolved;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    suffix.push(path.basename(probe));
    probe = parent;
  }
  return requireResolvableParent ? null : resolved;
}

function isPathInsideRoot(targetPath, rootPath) {
  // Fail closed on empty or non-absolute inputs: path.relative() would implicitly resolve
  // them against process.cwd(), which can make an out-of-root path read as in-root.
  if (!targetPath || !rootPath) return false;
  if (!path.isAbsolute(targetPath) || !path.isAbsolute(rootPath)) return false;
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normRoot = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath;
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function extractToolTargetPaths(toolCall) {
  const paths = [];
  const push = (val) => {
    if (typeof val === 'string' && val.trim()) paths.push(val.trim());
  };
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      push(typeof loc === 'string' ? loc : loc?.path);
    }
  }
  if (Array.isArray(toolCall?.content)) {
    for (const item of toolCall.content) {
      if (item && typeof item === 'object' && item.type === 'diff') {
        push(item.path);
      }
    }
  }
  const pathKeys = ['Path', 'path', 'file_path', 'TargetFile', 'DestinationPath', 'DirectoryPath', 'filename'];
  for (const obj of [toolCall?.args, toolCall?.rawInput]) {
    if (!isPlainObject(obj)) continue;
    for (const key of pathKeys) {
      push(obj[key]);
    }
  }
  return [...new Set(paths)];
}

function serializeMcpServers(mcpServers) {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return '[]';
  try {
    return JSON.stringify(mcpServers);
  } catch {
    return String(Date.now());
  }
}

function extractAcpUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const inputTokens = Number.isSafeInteger(rawUsage.inputTokens) && rawUsage.inputTokens >= 0 ? rawUsage.inputTokens : 0;
  const cacheReadTokens =
    Number.isSafeInteger(rawUsage.cachedReadTokens) && rawUsage.cachedReadTokens >= 0
      ? rawUsage.cachedReadTokens
      : Number.isSafeInteger(rawUsage.cacheReadTokens) && rawUsage.cacheReadTokens >= 0
        ? rawUsage.cacheReadTokens
        : 0;
  const cacheWriteTokens =
    Number.isSafeInteger(rawUsage.cachedWriteTokens) && rawUsage.cachedWriteTokens >= 0
      ? rawUsage.cachedWriteTokens
      : Number.isSafeInteger(rawUsage.cacheWriteTokens) && rawUsage.cacheWriteTokens >= 0
        ? rawUsage.cacheWriteTokens
        : 0;
  const outputTokens = Number.isSafeInteger(rawUsage.outputTokens) && rawUsage.outputTokens >= 0 ? rawUsage.outputTokens : 0;
  const reasoningTokens =
    Number.isSafeInteger(rawUsage.thoughtTokens) && rawUsage.thoughtTokens >= 0
      ? rawUsage.thoughtTokens
      : Number.isSafeInteger(rawUsage.reasoningTokens) && rawUsage.reasoningTokens >= 0
        ? rawUsage.reasoningTokens
        : 0;
  const computedTotal = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const totalTokens =
    Number.isSafeInteger(rawUsage.totalTokens) && rawUsage.totalTokens >= 0
      ? rawUsage.totalTokens
      : computedTotal;
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

class AgyAcpService {
  constructor(options = {}) {
    this.config = normalizeAcpConfig(options.config);
    this.logger = options.logger || null;
    this.maxCachedSessions =
      Number.isSafeInteger(options.maxCachedSessions) && options.maxCachedSessions > 0
        ? options.maxCachedSessions
        : MAX_CACHED_SESSIONS;
    this.onModelsUpdated =
      typeof options.onModelsUpdated === 'function' ? options.onModelsUpdated : null;
    this.clientFactory =
      typeof options.clientFactory === 'function'
        ? options.clientFactory
        : (cfg, callbacks) =>
            new AcpClient({
              agyExecutable: cfg.agyExecutable,
              processPerSession: cfg.processPerSession,
              customAgent: cfg.customAgent,
              requestTimeoutMs: cfg.requestTimeoutMs,
              cwd: cfg.cwd || options.cwd,
              spawnArgs: options.spawnArgs,
              env: options.env,
              ...callbacks,
            });

    this.client = null;
    this.clientProcessSignature = '';
    this.clientNeedsRotation = false;
    this.disposed = false;

    this.cachedModels = DEFAULT_KNOWN_MODELS.map((m) => ({ ...m }));
    this.modelsProbed = false;
    this.probePromise = null;

    // Official headless `agy -p /usage --output-format json` quota cache (5-min TTL)
    this.quotaRunner = typeof options.quotaRunner === 'function' ? options.quotaRunner : null;
    this.quotaCacheTtlMs =
      Number.isSafeInteger(options.quotaCacheTtlMs) && options.quotaCacheTtlMs >= 0
        ? options.quotaCacheTtlMs
        : QUOTA_CACHE_TTL_MS;
    this.cachedQuota = null;
    this.quotaPromise = null;
    this.activeQuotaChild = null;
    this.quotaEnv = options.env || undefined;

    // Persistent DSH sessionId <-> ACP sessionId paired maps
    this.sessionMappings = new Map();
    this.acpToDshSession = new Map();
    this.mappingTable = null;

    // Cached titles received via `session_info_update`
    this.sessionTitles = new Map();

    // ACP sessions currently loaded inside the active `agy acp` process
    this.liveAcpSessions = new Map(); // acpSessionId -> { modelId, modeId, cwd, mcpSignature }
    // Tainted ACP sessions (timed out or unconfirmed cancel -> must never be reused)
    this.taintedAcpSessions = new Set();
    // Keys whose next turn must signal contextReset due to prior taint
    this.pendingContextResetKeys = new Set();
    // Per-acpSessionId active lease mutex (acpSessionId -> turnToken)
    this.activeAcpSessionLeases = new Map();

    // Per-session (DSH sessionId or Swarm workerKey) live UI snapshots & watch subscribers
    this.sessions = new Map();
    this.watchers = new Map();

    // Active turns (mutually exclusive per sessionId / workerKey via turnToken)
    this.activeChatTurns = new Map(); // dshSessionId -> { turnToken, abortController, acpSessionId, mode, isolated }
    this.activeDirectTurns = new Map(); // workerKey -> { turnToken, abortController, acpSessionId }
    this.directTurnsByAcpId = new Map(); // acpSessionId -> direct turn context
    this.isolatedAcpSessions = new Set();
    this.workerSessions = new Map(); // workerKey -> acpSessionId

    // Interactive permission requests waiting for user click
    this.pendingPermissions = new Map();

    // Generic per-turn extension providers for main chat turns (id -> fn)
    this.chatTurnProviders = new Map();
  }

  _processSignature(cfg) {
    return JSON.stringify([cfg.agyExecutable, cfg.processPerSession, cfg.customAgent]);
  }

  _touchLru(map, key, value, isProtected, onEvict) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size <= this.maxCachedSessions) return;
    for (const [candidateKey, candidateVal] of [...map.entries()]) {
      if (map.size <= this.maxCachedSessions) break;
      if (candidateKey === key) continue;
      if (typeof isProtected === 'function' && isProtected(candidateKey)) continue;
      map.delete(candidateKey);
      if (typeof onEvict === 'function') onEvict(candidateKey, candidateVal);
    }
  }

  _isSessionKeyProtected(key) {
    return (
      this.activeChatTurns.has(key) ||
      this.activeDirectTurns.has(key) ||
      this.watchers.has(key)
    );
  }

  _isAcpSessionProtected(acpSessionId) {
    if (this.activeAcpSessionLeases.has(acpSessionId)) return true;
    if (this.directTurnsByAcpId.has(acpSessionId)) return true;
    for (const active of this.activeChatTurns.values()) {
      if (active.acpSessionId === acpSessionId) return true;
    }
    return false;
  }

  getSessionTitle(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return '';
    return this.sessionTitles.get(sessionId) || '';
  }

  /**
   * Register a generic per-turn extension provider for main DSH chat turns.
   * Keeps `dsh-agy-acp` decoupled from any higher-level orchestration plugin:
   * a provider may supply standard ACP `mcpServers`, a per-turn exact
   * `autoApproveToolNames` matcher, an optional `acceptMessage(msg)` predicate
   * for authorized event relays, an optional `promptPreamble`, and a `dispose()`
   * hook guaranteed to run when the turn finishes or aborts.
   */
  registerChatTurnProvider(id, provider) {
    if (typeof provider !== 'function') {
      throw new Error('registerChatTurnProvider requires a provider function');
    }
    const key =
      typeof id === 'string' && id.trim() ? id.trim() : `provider_${crypto.randomUUID()}`;
    this.chatTurnProviders.set(key, provider);
    return () => {
      if (this.chatTurnProviders.get(key) === provider) {
        this.chatTurnProviders.delete(key);
      }
    };
  }

  hasMappedAcpSession(dshSessionId) {
    if (typeof dshSessionId !== 'string' || !dshSessionId) return false;
    const mapped = this.sessionMappings.get(dshSessionId);
    return Boolean(mapped?.acpSessionId && !this.taintedAcpSessions.has(mapped.acpSessionId));
  }

  hasActiveChatTurn(dshSessionId) {
    if (typeof dshSessionId !== 'string' || !dshSessionId) return false;
    return this.activeChatTurns.has(dshSessionId);
  }

  async resolveChatTurnExtensions(turnContext = {}) {
    const mcpServers = [];
    const seenServerNames = new Set();
    const autoApproveMatchers = [];
    const acceptPredicates = [];
    const promptPreambles = [];
    const disposers = [];
    let disposed = false;

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      for (const fn of disposers) {
        try {
          fn();
        } catch {
          // ignore teardown errors
        }
      }
      disposers.length = 0;
    };

    if (this.chatTurnProviders.size === 0) {
      return {
        mcpServers,
        autoApproveToolNames: null,
        acceptMessage: null,
        promptPreambles,
        dispose,
      };
    }

    for (const [providerId, provider] of [...this.chatTurnProviders.entries()]) {
      let ext = null;
      try {
        ext = await provider(turnContext);
      } catch (err) {
        this.logger?.warn?.(
          `[dsh-agy-acp] chat turn provider "${providerId}" failed: ${redactSensitiveText(err?.message || String(err), { maxChars: 200 })}`
        );
        continue;
      }
      if (!ext || typeof ext !== 'object') continue;
      if (typeof ext.dispose === 'function') {
        disposers.push(ext.dispose);
      }
      if (Array.isArray(ext.mcpServers)) {
        for (const srv of ext.mcpServers) {
          if (!srv || typeof srv !== 'object' || typeof srv.name !== 'string' || !srv.name.trim()) {
            continue;
          }
          const nameKey = srv.name.trim().toLowerCase();
          if (seenServerNames.has(nameKey)) continue;
          seenServerNames.add(nameKey);
          mcpServers.push(srv);
        }
      }
      if (ext.autoApproveToolNames) {
        autoApproveMatchers.push(ext.autoApproveToolNames);
      }
      if (typeof ext.acceptMessage === 'function') {
        acceptPredicates.push(ext.acceptMessage);
      }
      if (typeof ext.promptPreamble === 'string' && ext.promptPreamble.trim()) {
        promptPreambles.push(ext.promptPreamble.trim());
      }
    }

    const autoApproveToolNames =
      autoApproveMatchers.length > 0
        ? (toolName, toolCall) =>
            autoApproveMatchers.some((m) => matchesExactAutoApproveTool(m, toolName, toolCall))
        : null;

    const acceptMessage =
      acceptPredicates.length > 0
        ? (msg) =>
            acceptPredicates.some((fn) => {
              try {
                return fn(msg) === true;
              } catch {
                return false;
              }
            })
        : null;

    return {
      mcpServers,
      autoApproveToolNames,
      acceptMessage,
      promptPreambles,
      dispose,
    };
  }

  applyConfig(nextRawConfig) {
    const next = normalizeAcpConfig(nextRawConfig);
    const prevSig = this._processSignature(this.config);
    const prevExecutable = this.config.agyExecutable;
    const nextSig = this._processSignature(next);
    this.config = next;
    if (prevExecutable !== next.agyExecutable) {
      this.cachedQuota = null;
    }
    if (this.client) {
      this.client.requestTimeoutMs = next.requestTimeoutMs;
      if (prevSig !== nextSig) {
        if (this.activeChatTurns.size === 0 && this.activeDirectTurns.size === 0) {
          this._disposeClient();
        } else {
          this.clientNeedsRotation = true;
        }
      }
    }
    return this.config;
  }

  async attachMappingTable(table) {
    this.mappingTable = table || null;
    if (!table || typeof table.entries !== 'function') return;
    try {
      for (const [dshSessionId, record] of table.entries()) {
        if (typeof dshSessionId !== 'string' || !dshSessionId) continue;
        const acpSessionId =
          typeof record?.acpSessionId === 'string' && record.acpSessionId
            ? record.acpSessionId
            : null;
        if (!acpSessionId) continue;
        this._setPairedMapping(dshSessionId, {
          acpSessionId,
          cwd: typeof record.cwd === 'string' ? record.cwd : '',
          modelId: typeof record.modelId === 'string' ? record.modelId : null,
          modeId: typeof record.modeId === 'string' ? record.modeId : null,
          updatedAt: Number.isSafeInteger(record.updatedAt) ? record.updatedAt : Date.now(),
        });
      }
    } catch {
      // Non-fatal: keep in-memory state usable.
    }
  }

  _setPairedMapping(dshSessionId, record) {
    const prev = this.sessionMappings.get(dshSessionId);
    if (prev?.acpSessionId && prev.acpSessionId !== record.acpSessionId) {
      if (this.acpToDshSession.get(prev.acpSessionId) === dshSessionId) {
        this.acpToDshSession.delete(prev.acpSessionId);
      }
    }
    this._touchLru(
      this.sessionMappings,
      dshSessionId,
      record,
      (k) => this._isSessionKeyProtected(k),
      (evictedDshId, evictedRec) => {
        if (
          evictedRec?.acpSessionId &&
          this.acpToDshSession.get(evictedRec.acpSessionId) === evictedDshId
        ) {
          this.acpToDshSession.delete(evictedRec.acpSessionId);
        }
      }
    );
    if (record.acpSessionId) {
      this.acpToDshSession.set(record.acpSessionId, dshSessionId);
    }
  }

  _deletePairedMapping(dshSessionId, expectedAcpId = null) {
    const existing = this.sessionMappings.get(dshSessionId);
    if (!existing) return;
    if (expectedAcpId && existing.acpSessionId !== expectedAcpId) return;
    this.sessionMappings.delete(dshSessionId);
    if (
      existing.acpSessionId &&
      this.acpToDshSession.get(existing.acpSessionId) === dshSessionId
    ) {
      this.acpToDshSession.delete(existing.acpSessionId);
    }
    if (this.mappingTable && typeof this.mappingTable.delete === 'function') {
      Promise.resolve(this.mappingTable.delete(dshSessionId)).catch(() => {});
    }
  }

  _persistMapping(dshSessionId, record) {
    this._setPairedMapping(dshSessionId, record);
    if (this.mappingTable && typeof this.mappingTable.put === 'function') {
      Promise.resolve(this.mappingTable.put(dshSessionId, record)).catch(() => {});
    }
  }

  _taintAcpSession(acpSessionId, { dshSessionId = '', workerKey = '' } = {}) {
    if (!acpSessionId) return;
    this.taintedAcpSessions.add(acpSessionId);
    this.liveAcpSessions.delete(acpSessionId);
    if (dshSessionId) {
      this._deletePairedMapping(dshSessionId, acpSessionId);
      this.pendingContextResetKeys.add(dshSessionId);
    }
    if (workerKey) {
      if (this.workerSessions.get(workerKey) === acpSessionId) {
        this.workerSessions.delete(workerKey);
      }
      this.pendingContextResetKeys.add(workerKey);
    }
    if (this.client?.isAlive) {
      this.client.closeSession(acpSessionId).catch(() => {});
    }
  }

  _getClient(initialCwd = '') {
    if (this.disposed) {
      throw new Error('AgyAcpService has been disposed');
    }
    if (
      this.clientNeedsRotation &&
      this.activeChatTurns.size === 0 &&
      this.activeDirectTurns.size === 0
    ) {
      this._disposeClient();
    }
    if (!this.client) {
      this.clientNeedsRotation = false;
      this.clientProcessSignature = this._processSignature(this.config);
      let safeInitialCwd = '';
      if (typeof initialCwd === 'string' && initialCwd.trim()) {
        try {
          if (fs.statSync(initialCwd.trim()).isDirectory()) {
            safeInitialCwd = initialCwd.trim();
          }
        } catch {
          safeInitialCwd = '';
        }
      }
      const clientConfig = safeInitialCwd
        ? { ...this.config, cwd: safeInitialCwd }
        : this.config;
      this.client = this.clientFactory(clientConfig, {
        onPermissionRequest: (params, wireRequestId, procEpoch, sourceClient) =>
          this._handlePermissionRequest(params, wireRequestId, procEpoch, sourceClient),
        onStderr: (chunk) => {
          if (this.logger?.debug) {
            this.logger.debug('[agy-acp stderr]', redactSensitiveText(chunk, { maxChars: 240 }));
          }
        },
      });
      this.client.onExit((info) => {
        this._handleClientExit(info);
      });
    }
    return this.client;
  }

  _disposeClient() {
    const old = this.client;
    this.client = null;
    this.clientNeedsRotation = false;
    this.liveAcpSessions.clear();
    if (old) {
      try {
        old.dispose();
      } catch {
        // ignore
      }
    }
  }

  _handleClientExit(info) {
    this.liveAcpSessions.clear();
    for (const [requestId, pending] of [...this.pendingPermissions.entries()]) {
      this._settlePendingPermission(requestId, { outcome: 'cancelled' }, { countDenied: false });
      const rec = this.sessions.get(pending.dshSessionId);
      if (rec && rec.running) {
        rec.lastError = redactSensitiveText(info?.message || 'agy acp exited unexpectedly', {
          maxChars: 400,
        });
        this._notifySession(pending.dshSessionId);
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Model Catalog & Spec Normalization                               */
  /* ---------------------------------------------------------------- */

  _ingestModelsFromSessionResponse(resp) {
    const available = resp?.models?.availableModels;
    if (!Array.isArray(available) || available.length === 0) return false;
    const normalized = [];
    const seen = new Set();
    for (const item of available) {
      const entry = normalizeModelEntry(item);
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      normalized.push(entry);
    }
    if (normalized.length === 0) return false;
    const prevKey = JSON.stringify(this.cachedModels);
    const nextKey = JSON.stringify(normalized);
    this.cachedModels = normalized;
    this.modelsProbed = true;
    if (prevKey !== nextKey && this.onModelsUpdated) {
      try {
        this.onModelsUpdated(this.peekModels());
      } catch {
        // ignore
      }
    }
    return true;
  }

  normalizeModelSpec(rawSpec) {
    if (typeof rawSpec !== 'string') {
      return { ok: false, error: '模型标识必须是非空字符串' };
    }
    const trimmed = rawSpec.trim();
    if (!trimmed) {
      return { ok: false, error: '模型标识不能为空' };
    }
    if (/[\s\r\n\0]/.test(trimmed)) {
      return { ok: false, error: `模型标识包含非法空白字符: "${redactSensitiveText(trimmed, { maxChars: 80 })}"` };
    }

    let rawModel = trimmed;
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx >= 0) {
      const prefix = trimmed.slice(0, slashIdx).toLowerCase();
      const rest = trimmed.slice(slashIdx + 1);
      if (prefix !== PROVIDER_ID && prefix !== 'agy') {
        return {
          ok: false,
          error: `不支持的 AGY ACP 模型前缀 "${prefix}"（仅支持 ${PROVIDER_ID}/<model> 或 agy/<model>）`,
        };
      }
      rawModel = rest;
    }

    if (!rawModel) {
      return { ok: false, error: '缺少具体的 AGY 模型 ID' };
    }

    const lower = rawModel.toLowerCase();
    const aliased = Object.hasOwn(MODEL_ALIASES, lower) ? MODEL_ALIASES[lower] : rawModel;

    const exactMatch = this.cachedModels.find((m) => m.id.toLowerCase() === aliased.toLowerCase());
    const modelId = exactMatch ? exactMatch.id : aliased;

    if (modelId.length > MAX_MODEL_ID_LEN || !MODEL_SLUG_RE.test(modelId)) {
      return {
        ok: false,
        error: `无效的 AGY 模型 ID: "${redactSensitiveText(modelId, { maxChars: 80 })}"`,
      };
    }

    return {
      ok: true,
      modelId,
      canonicalKey: `${PROVIDER_ID}/${modelId}`,
    };
  }

  peekModels() {
    return this.cachedModels.map((m) => ({ ...m }));
  }

  async listModels({ probe = false } = {}) {
    if (!probe) {
      return this.peekModels();
    }
    if (this.probePromise) return this.probePromise;

    this.probePromise = (async () => {
      const client = this._getClient();
      await client.ensureReady();
      const resp = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
      this._ingestModelsFromSessionResponse(resp);
      if (resp?.sessionId) {
        this.isolatedAcpSessions.add(resp.sessionId);
        try {
          await client.closeSession(resp.sessionId);
        } catch {
          // ignore close failure on probe session
        } finally {
          this.isolatedAcpSessions.delete(resp.sessionId);
        }
      }
      return this.peekModels();
    })().finally(() => {
      this.probePromise = null;
    });

    return this.probePromise;
  }

  async listAcpModelsRpc({ probe = false } = {}) {
    if (!probe) {
      return { models: this.peekModels() };
    }
    try {
      const models = await this.listModels({ probe: true });
      return { models };
    } catch (err) {
      return {
        models: this.peekModels(),
        error: redactSensitiveText(err?.message || String(err), { maxChars: 300 }),
      };
    }
  }

  /* ---------------------------------------------------------------- */
  /* Account Quota (`agy -p /usage --output-format json`, cached)     */
  /* ---------------------------------------------------------------- */

  _runAgyUsageCli() {
    const executable = resolveAgyExecutable(this.config.agyExecutable);
    const args = ['-p', '/usage', '--output-format', 'json'];

    if (this.quotaRunner) {
      return Promise.resolve(this.quotaRunner({ executable, args })).then((result) => {
        if (typeof result === 'string') return parseAgyUsageCliJson(result);
        const normalized = normalizeAccountQuota(result);
        if (!normalized) throw new Error('Invalid quotaRunner response');
        return normalized;
      });
    }

    const MAX_STDOUT_BYTES = 512 * 1024;
    const MAX_STDERR_BYTES = 16 * 1024;
    const TIMEOUT_MS = 25000;

    return new Promise((resolve, reject) => {
      if (this.disposed) {
        reject(new Error('Service disposed'));
        return;
      }
      let settled = false;
      let stdout = '';
      let stderr = '';
      let stdoutOverflow = false;

      let child;
      try {
        child = spawn(executable, args, {
          cwd: process.cwd(),
          env: this.quotaEnv ? { ...process.env, ...this.quotaEnv } : process.env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(err);
        return;
      }

      this.activeQuotaChild = child;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.activeQuotaChild === child) {
          this.activeQuotaChild = null;
        }
        if (err) reject(err);
        else resolve(value);
      };

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(new Error(`agy -p /usage timed out after ${TIMEOUT_MS}ms`));
      }, TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (stdoutOverflow) return;
        if (stdout.length + chunk.length > MAX_STDOUT_BYTES) {
          stdoutOverflow = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          finish(new Error('agy -p /usage output exceeded 512 KiB limit'));
          return;
        }
        stdout += chunk;
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_STDERR_BYTES) {
          stderr += chunk.slice(0, MAX_STDERR_BYTES - stderr.length);
        }
      });

      child.on('error', (err) => {
        finish(new Error(`Failed to spawn agy -p /usage: ${redactSensitiveText(err?.message || String(err), { maxChars: 240 })}`));
      });

      child.on('close', (code) => {
        if (settled) return;
        if (code !== 0) {
          const detail = redactSensitiveText((stderr || stdout || `exit ${code}`).trim(), { maxChars: 240 });
          finish(new Error(`agy -p /usage exited with code ${code}: ${detail}`));
          return;
        }
        try {
          finish(null, parseAgyUsageCliJson(stdout));
        } catch (parseErr) {
          finish(parseErr);
        }
      });
    });
  }

  async getAccountQuota({ force = false } = {}) {
    if (
      !force &&
      this.cachedQuota &&
      Date.now() - this.cachedQuota.fetchedAt < this.quotaCacheTtlMs
    ) {
      return {
        quota: normalizeAccountQuota(this.cachedQuota),
        cached: true,
      };
    }

    if (this.quotaPromise) {
      const quota = await this.quotaPromise;
      return { quota: normalizeAccountQuota(quota), cached: false };
    }

    this.quotaPromise = this._runAgyUsageCli()
      .then((quota) => {
        this.cachedQuota = quota;
        return quota;
      })
      .finally(() => {
        this.quotaPromise = null;
      });

    const quota = await this.quotaPromise;
    return {
      quota: normalizeAccountQuota(quota),
      cached: false,
    };
  }

  async getAccountQuotaRpc({ force = false } = {}) {
    try {
      return await this.getAccountQuota({ force: Boolean(force) });
    } catch (err) {
      return {
        quota: this.cachedQuota ? normalizeAccountQuota(this.cachedQuota) : null,
        cached: Boolean(this.cachedQuota),
        error: redactSensitiveText(err?.message || String(err), { maxChars: 300 }),
      };
    }
  }

  /* ---------------------------------------------------------------- */
  /* Session Snapshot State & Watch Stream                            */
  /* ---------------------------------------------------------------- */

  _ensureSessionRecord(sessionId) {
    let rec = this.sessions.get(sessionId);
    if (!rec) {
      const mapped = this.sessionMappings.get(sessionId);
      rec = createEmptySessionSnapshot(sessionId, {
        acpSessionId: mapped?.acpSessionId || null,
        active: Boolean(mapped?.acpSessionId),
        modelId: mapped?.modelId || null,
        modeId: mapped?.modeId || null,
      });
    }
    this._touchLru(this.sessions, sessionId, rec, (k) => this._isSessionKeyProtected(k));
    return rec;
  }

  _allocateTurnIndex(rec) {
    const maxToolTurn = Array.isArray(rec.tools)
      ? rec.tools.reduce(
          (max, item) =>
            Number.isSafeInteger(item?.turnIndex) && item.turnIndex > max ? item.turnIndex : max,
          0
        )
      : 0;
    const prevAllocated = Number.isSafeInteger(rec._lastAllocatedTurn) ? rec._lastAllocatedTurn : 0;
    const completedTurns = Number.isSafeInteger(rec.usage?.turns) ? rec.usage.turns : 0;
    const lastTurnIdx = Number.isSafeInteger(rec.lastTurn?.turnIndex) ? rec.lastTurn.turnIndex : 0;
    const nextTurn = Math.max(prevAllocated, completedTurns, lastTurnIdx, maxToolTurn) + 1;
    rec._lastAllocatedTurn = nextTurn;
    return nextTurn;
  }

  getSessionSnapshot(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) {
      return createEmptySessionSnapshot('');
    }
    const existing = this.sessions.get(sessionId);
    if (existing) return normalizeSessionSnapshot(existing);
    const mapped = this.sessionMappings.get(sessionId);
    if (mapped) {
      return createEmptySessionSnapshot(sessionId, {
        acpSessionId: mapped.acpSessionId,
        active: true,
        modelId: mapped.modelId,
        modeId: mapped.modeId,
      });
    }
    return createEmptySessionSnapshot(sessionId);
  }

  _notifySession(sessionId) {
    if (!sessionId) return;
    const set = this.watchers.get(sessionId);
    if (!set || set.size === 0) return;
    for (const wake of [...set]) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Register watcher BEFORE yielding the initial snapshot so any fast update
   * (e.g. permission request arriving during the first yield) sets `dirty = true`
   * and is never dropped.
   */
  async *watchSession(sessionId, signal) {
    if (signal?.aborted || this.disposed) return;

    let set = this.watchers.get(sessionId);
    if (!set) {
      set = new Set();
      this.watchers.set(sessionId, set);
    }

    let dirty = false;
    let resolver = null;
    const wake = () => {
      dirty = true;
      if (resolver) {
        const fn = resolver;
        resolver = null;
        fn();
      }
    };
    set.add(wake);

    const onAbort = () => {
      if (resolver) {
        const fn = resolver;
        resolver = null;
        fn();
      }
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      yield this.getSessionSnapshot(sessionId);
      while (!this.disposed && !signal?.aborted) {
        if (!dirty) {
          await new Promise((resolve) => {
            resolver = resolve;
          });
        }
        if (this.disposed || signal?.aborted) break;
        dirty = false;
        yield this.getSessionSnapshot(sessionId);
      }
    } finally {
      set.delete(wake);
      if (set.size === 0) this.watchers.delete(sessionId);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  _upsertSessionTool(rec, update, turnIndex) {
    const now = Date.now();
    const toolCallId =
      typeof update.toolCallId === 'string' && update.toolCallId
        ? update.toolCallId
        : `tool_${now}_${rec.tools.length}`;
    const name = typeof update.name === 'string' && update.name ? update.name : 'tool';
    const title = typeof update.title === 'string' ? normalizeEmbeddedWindowsPaths(update.title) : '';
    const kind = typeof update.kind === 'string' && update.kind ? update.kind : 'other';
    const status = typeof update.status === 'string' ? update.status : 'in_progress';
    const argsSummary = summarizeToolArgs(name, update.args, update.rawInput);
    const outputSummary = summarizeToolOutput(update.rawOutput, update.content);
    const { diff, diffTruncated } = extractToolDiffInfo(update.content);
    const locations = extractToolLocations(update.locations);

    let existing = rec.tools.find((t) => t.toolCallId === toolCallId);
    let isNew = false;
    if (!existing) {
      isNew = true;
      existing = {
        toolCallId,
        name,
        title: redactSensitiveText(title, { maxChars: 200 }),
        kind,
        status,
        argsSummary,
        outputSummary,
        ...(diff ? { diff } : {}),
        ...(diffTruncated ? { diffTruncated: true } : {}),
        ...(locations.length > 0 ? { locations } : {}),
        startedAt: now,
        updatedAt: now,
        turnIndex,
      };
      rec.tools.push(existing);
      if (rec.tools.length > MAX_TOOLS_PER_SESSION) {
        rec.tools.splice(0, rec.tools.length - MAX_TOOLS_PER_SESSION);
      }
    } else {
      if (name && name !== 'tool') existing.name = name;
      if (title) existing.title = redactSensitiveText(title, { maxChars: 200 });
      if (kind && kind !== 'other') existing.kind = kind;
      if (status) existing.status = status;
      if (argsSummary) existing.argsSummary = argsSummary;
      if (outputSummary) existing.outputSummary = outputSummary;
      if (diff) existing.diff = diff;
      if (diffTruncated) existing.diffTruncated = true;
      if (locations.length > 0) existing.locations = locations;
      existing.updatedAt = now;
    }
    return { tool: existing, isNew };
  }

  /* ---------------------------------------------------------------- */
  /* Permission Handling (`session/request_permission`)               */
  /* ---------------------------------------------------------------- */

  _retractPendingPermissionsForTurn(turnToken) {
    if (!turnToken) return;
    for (const [requestId, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.turnToken === turnToken) {
        this._settlePendingPermission(requestId, { outcome: 'cancelled' }, { countDenied: false });
      }
    }
  }

  async _handlePermissionRequest(params, wireRequestId, procEpoch, sourceClient) {
    // 1. Strict ownership & epoch gate BEFORE any allow/auto-approve decision
    if (!this.client || (sourceClient && sourceClient !== this.client)) {
      return { outcome: 'cancelled' };
    }
    if (procEpoch !== undefined && this.client.procEpoch !== procEpoch) {
      return { outcome: 'cancelled' };
    }

    const acpSessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (!acpSessionId || this.taintedAcpSessions.has(acpSessionId)) {
      return { outcome: 'cancelled' };
    }

    const toolCall = params?.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
    const options = Array.isArray(params?.options) ? params.options : [];
    const toolName = typeof toolCall.name === 'string' && toolCall.name ? toolCall.name : 'tool';
    const toolKind = typeof toolCall.kind === 'string' && toolCall.kind ? toolCall.kind : 'other';

    if (this.isolatedAcpSessions.has(acpSessionId)) {
      return { outcome: 'cancelled' };
    }

    // 2. Match active Swarm direct turn (must be live, leased, and not aborted)
    const directTurn = this.directTurnsByAcpId.get(acpSessionId);
    if (directTurn) {
      if (
        directTurn.abortController?.signal?.aborted ||
        this.activeAcpSessionLeases.get(acpSessionId) !== directTurn.turnToken
      ) {
        return { outcome: 'cancelled' };
      }
      return this._decideDirectTurnPermission(directTurn, toolName, toolKind, toolCall, options);
    }

    // 3. Match active main chat turn (must be live, leased, matching sessionId, and not aborted)
    const dshSessionId = this.acpToDshSession.get(acpSessionId) || '';
    const activeChat = dshSessionId ? this.activeChatTurns.get(dshSessionId) : null;
    if (
      !dshSessionId ||
      !activeChat ||
      activeChat.acpSessionId !== acpSessionId ||
      activeChat.abortController?.signal?.aborted ||
      this.activeAcpSessionLeases.get(acpSessionId) !== activeChat.turnToken
    ) {
      return { outcome: 'cancelled' };
    }

    const effectiveMode = activeChat.mode || this.config.defaultMode;
    const rec = this._ensureSessionRecord(dshSessionId);

    // 3b. Exact per-turn allowlisted bridge tools registered for THIS main chat turn
    // (e.g., an attached coordinator MCP server). Only single-use allow options are accepted.
    if (matchesExactAutoApproveTool(activeChat.autoApproveToolNames, toolName, toolCall)) {
      const singleAllow = pickSingleUseAllowOption(options);
      if (singleAllow) {
        return { outcome: 'selected', optionId: singleAllow };
      }
      if (rec.lastTurn) rec.lastTurn.deniedCount = (rec.lastTurn.deniedCount || 0) + 1;
      this._notifySession(dshSessionId);
      return { outcome: 'cancelled' };
    }

    // 4. Unallowlisted `dsh_swarm_bridge*` / `dsh_swarm_coord*` MCP tools are ALWAYS hard-denied
    // even under `defaultMode: 'auto'` or read-only rules so shared-process Swarm bridges stay isolated.
    if (isSwarmBridgeToolReference(toolName, toolCall)) {
      if (rec.lastTurn) rec.lastTurn.deniedCount = (rec.lastTurn.deniedCount || 0) + 1;
      this._notifySession(dshSessionId);
      return { outcome: 'cancelled' };
    }

    const isBlockedWriteInspect = isBlockedKbInspectWriteCall(toolName, toolCall);
    const isAllowedReadOnly =
      !isBlockedWriteInspect &&
      (isReadOnlyToolKind(toolKind) ||
        matchesReadOnlyMcpAllowlist(this.config.readOnlyMcpTools, toolName, toolCall));

    // 4b. Plan mode hard-denies all non-read requests with `{ outcome: 'cancelled' }` (never presents Allow card)
    if (effectiveMode === 'plan' && !isAllowedReadOnly) {
      if (rec.lastTurn) rec.lastTurn.deniedCount = (rec.lastTurn.deniedCount || 0) + 1;
      this._notifySession(dshSessionId);
      return { outcome: 'cancelled' };
    }

    // 5. Auto-approve ONLY with single-use option (`allow_once` / `allow`), NEVER `allow_always`
    const shouldAutoAllow =
      effectiveMode === 'auto' ||
      (effectiveMode === 'accept-edits' && (isAllowedReadOnly || toolKind === 'edit')) ||
      (this.config.autoApproveReadOnly && isAllowedReadOnly);
    if (shouldAutoAllow) {
      const singleAllow = pickSingleUseAllowOption(options);
      if (singleAllow) {
        return { outcome: 'selected', optionId: singleAllow };
      }
      // No single-use allow option available -> fall through to explicit user approval
    }

    const requestId = `perm_${crypto.randomUUID()}`;
    const { diff, diffTruncated } = extractToolDiffInfo(toolCall.content);
    const locations = extractToolLocations(toolCall.locations);
    const fullCommand = extractFullCommand(toolKind, toolCall.args, toolCall.rawInput);
    const normalizedOptions = options
      .map((o) => ({
        optionId: typeof o?.optionId === 'string' ? o.optionId : '',
        name: redactSensitiveText(typeof o?.name === 'string' ? o.name : String(o?.optionId || ''), { maxChars: 80 }),
        kind: typeof o?.kind === 'string' ? o.kind : '',
      }))
      .filter((o) => o.optionId);

    const entry = {
      requestId,
      sessionId: dshSessionId,
      acpSessionId,
      toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : String(wireRequestId || ''),
      name: toolName,
      title: redactSensitiveText(typeof toolCall.title === 'string' ? toolCall.title : toolName, { maxChars: 200 }),
      kind: toolKind,
      argsSummary: summarizeToolArgs(toolName, toolCall.args, toolCall.rawInput),
      ...(fullCommand ? { fullCommand } : {}),
      ...(diff ? { diff } : {}),
      ...(diffTruncated ? { diffTruncated: true } : {}),
      ...(locations.length > 0 ? { locations } : {}),
      options: normalizedOptions,
      createdAt: Date.now(),
    };

    rec.pendingPermissions.push(entry);
    rec.phase = 'awaiting_permission';
    this._notifySession(dshSessionId);

    return new Promise((resolve) => {
      const timeoutMs = this.config.permissionTimeoutMs;
      const timer = setTimeout(() => {
        this._settlePendingPermission(requestId, { outcome: 'cancelled' }, { countDenied: true });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const onAbort = () => {
        this._settlePendingPermission(requestId, { outcome: 'cancelled' }, { countDenied: false });
      };
      const turnSignal = activeChat.abortController.signal;
      if (turnSignal && typeof turnSignal.addEventListener === 'function') {
        if (turnSignal.aborted) {
          clearTimeout(timer);
          rec.pendingPermissions = rec.pendingPermissions.filter((p) => p.requestId !== requestId);
          this._notifySession(dshSessionId);
          resolve({ outcome: 'cancelled' });
          return;
        }
        turnSignal.addEventListener('abort', onAbort, { once: true });
      }

      this.pendingPermissions.set(requestId, {
        entry,
        dshSessionId,
        acpSessionId,
        turnToken: activeChat.turnToken,
        procEpoch: this.client.procEpoch,
        options: normalizedOptions,
        timer,
        cleanupAbort: () => {
          if (turnSignal && typeof turnSignal.removeEventListener === 'function') {
            turnSignal.removeEventListener('abort', onAbort);
          }
        },
        resolve,
      });
    });
  }

  _decideDirectTurnPermission(directTurn, toolName, toolKind, toolCall, options) {
    const denyWithReason = (reason) => {
      directTurn.deniedActions.push({
        name: redactSensitiveText(toolName, { maxChars: 120 }),
        reason: redactSensitiveText(reason, { maxChars: 200 }),
      });
      const rec = this.sessions.get(directTurn.workerKey);
      if (rec?.lastTurn) {
        rec.lastTurn.deniedCount = directTurn.deniedActions.length;
        this._notifySession(directTurn.workerKey);
      }
      // Hard-deny always returns `{ outcome: 'cancelled' }` (never guesses a literal optionId)
      return { outcome: 'cancelled' };
    };

    const allowSingleUseOrDeny = (fallbackReason) => {
      const optId = pickSingleUseAllowOption(options);
      if (optId) return { outcome: 'selected', optionId: optId };
      return denyWithReason(fallbackReason || `No single-use allow option available for ${toolName}`);
    };

    // 1. Exact allowlisted bridge tools (e.g. exact `mcp_dsh_swarm_bridge_read_board` / `post_message`)
    if (matchesExactAutoApproveTool(directTurn.autoApproveToolNames, toolName, toolCall)) {
      return allowSingleUseOrDeny(`Bridge tool ${toolName} lacks single-use allow option`);
    }

    // 1b. Hard-deny any other `dsh_swarm_bridge*` tool (e.g. another teammate's bridge in a shared
    // `agy acp` process) before falling through to `read` / `auto` / `full-access` rules.
    if (isSwarmBridgeToolReference(toolName, toolCall)) {
      return denyWithReason(
        `Denied non-allowlisted Swarm bridge tool "${toolName}" (cross-teammate isolation)`
      );
    }

    const mode = directTurn.mode || 'default';
    const accessMode = directTurn.accessMode; // 'read-only' | 'workspace-write' | 'full-access' | null
    const isBlockedWriteInspect = isBlockedKbInspectWriteCall(toolName, toolCall);
    const isAllowedReadOnly =
      !isBlockedWriteInspect &&
      (isReadOnlyToolKind(toolKind) ||
        matchesReadOnlyMcpAllowlist(this.config.readOnlyMcpTools, toolName, toolCall));

    // 2. Read-only parent sandbox or Plan mode: hard deny everything non-read
    if (accessMode === 'read-only' || mode === 'plan') {
      if (isAllowedReadOnly && this.config.autoApproveReadOnly !== false) {
        return allowSingleUseOrDeny();
      }
      return denyWithReason(
        accessMode === 'read-only'
          ? `Denied by read-only sandbox (${toolKind})`
          : `Denied in plan mode (${toolKind})`
      );
    }

    // 3. Workspace-write parent sandbox: allow read, deny execute, restrict edit strictly to allowedWriteRoots
    if (accessMode === 'workspace-write') {
      if (isAllowedReadOnly && this.config.autoApproveReadOnly !== false) {
        return allowSingleUseOrDeny();
      }
      if (toolKind === 'execute') {
        return denyWithReason(`Denied execute tool "${toolName}" under workspace-write sandbox`);
      }
      if (toolKind === 'edit' && mode === 'accept-edits') {
        const targets = extractToolTargetPaths(toolCall);
        const roots = directTurn.resolvedWriteRoots;
        if (targets.length === 0 || !Array.isArray(roots) || roots.length === 0) {
          return denyWithReason(
            `Denied edit "${toolName}" under workspace-write sandbox: target path or write roots cannot be verified`
          );
        }
        for (const rawTarget of targets) {
          const resolvedTarget = normalizeFsPathForComparison(rawTarget, directTurn.cwd, {
            requireResolvableParent: true,
          });
          if (!resolvedTarget) {
            return denyWithReason(
              `Denied edit "${toolName}" under workspace-write sandbox: target parent directory cannot be resolved`
            );
          }
          const insideAny = roots.some((root) => isPathInsideRoot(resolvedTarget, root));
          if (!insideAny) {
            return denyWithReason(
              `Denied edit "${toolName}" outside allowed workspace roots`
            );
          }
        }
        return allowSingleUseOrDeny();
      }
      return denyWithReason(
        `Denied "${toolName}" (${toolKind}) under workspace-write sandbox (mode=${mode})`
      );
    }

    // 4. Full access (or unrestricted mode)
    if (mode === 'auto') {
      return allowSingleUseOrDeny();
    }
    if (mode === 'accept-edits' && (isAllowedReadOnly || toolKind === 'edit')) {
      return allowSingleUseOrDeny();
    }
    if (isAllowedReadOnly && this.config.autoApproveReadOnly !== false) {
      return allowSingleUseOrDeny();
    }
    return denyWithReason(`Non-interactive worker turn denied approval for ${toolName} (${toolKind})`);
  }

  _settlePendingPermission(requestId, outcome, { countDenied = false } = {}) {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return false;
    this.pendingPermissions.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.cleanupAbort) pending.cleanupAbort();

    const rec = this.sessions.get(pending.dshSessionId);
    if (rec) {
      rec.pendingPermissions = rec.pendingPermissions.filter((p) => p.requestId !== requestId);
      if (countDenied && rec.lastTurn) {
        rec.lastTurn.deniedCount = (rec.lastTurn.deniedCount || 0) + 1;
      }
      if (rec.running && rec.phase === 'awaiting_permission' && rec.pendingPermissions.length === 0) {
        rec.phase = 'tool';
      }
      this._notifySession(pending.dshSessionId);
    }

    pending.resolve(outcome);
    return true;
  }

  respondPermission({ requestId, optionId, cancelled = false } = {}) {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      return { ok: false, error: '该权限审批请求已过期或已处理' };
    }
    const activeChat = this.activeChatTurns.get(pending.dshSessionId);
    if (
      !this.client ||
      this.client.procEpoch !== pending.procEpoch ||
      !activeChat ||
      activeChat.turnToken !== pending.turnToken ||
      activeChat.abortController?.signal?.aborted
    ) {
      this._settlePendingPermission(requestId, { outcome: 'cancelled' }, { countDenied: false });
      return { ok: false, error: '该权限审批所属的轮次或进程已失效，请求已自动取消' };
    }
    if (cancelled === true) {
      this._settlePendingPermission(requestId, { outcome: 'cancelled' }, { countDenied: true });
      return { ok: true };
    }
    if (
      typeof optionId !== 'string' ||
      !optionId.trim() ||
      !Array.isArray(pending.options) ||
      pending.options.length === 0 ||
      !pending.options.some((o) => o.optionId === optionId)
    ) {
      return { ok: false, error: `无效的审批选项 "${String(optionId || '')}"` };
    }
    const denied = isRejectionOption(optionId, pending.options);
    this._settlePendingPermission(
      requestId,
      { outcome: 'selected', optionId },
      { countDenied: denied }
    );
    return { ok: true };
  }

  cancelTurn(sessionId) {
    if (!sessionId) return { ok: false, error: 'Missing sessionId' };
    const activeChat = this.activeChatTurns.get(sessionId);
    if (activeChat) {
      activeChat.abortController.abort(new Error('Cancelled by user'));
      this._retractPendingPermissionsForTurn(activeChat.turnToken);
      if (activeChat.acpSessionId && this.client?.isAlive) {
        this.client.cancelSession(activeChat.acpSessionId);
      }
      return { ok: true };
    }
    const activeDirect = this.activeDirectTurns.get(sessionId);
    if (activeDirect) {
      activeDirect.abortController.abort(new Error('Cancelled by user'));
      if (activeDirect.acpSessionId && this.client?.isAlive) {
        this.client.cancelSession(activeDirect.acpSessionId);
      }
      return { ok: true };
    }
    return { ok: false, error: '当前会话没有正在运行的 AGY ACP 轮次' };
  }

  /* ---------------------------------------------------------------- */
  /* Session Acquisition & Model/Mode Synchronization                 */
  /* ---------------------------------------------------------------- */

  async _acquireSession(client, { existingAcpSessionId, cwd, mcpServers = [], priorTainted = false }) {
    const effectiveCwd = cwd || process.cwd();
    const servers = Array.isArray(mcpServers) ? mcpServers : [];
    const mcpSignature = serializeMcpServers(servers);
    const isTainted = Boolean(existingAcpSessionId && this.taintedAcpSessions.has(existingAcpSessionId));
    const hadExisting = Boolean(existingAcpSessionId) || Boolean(priorTainted);

    if (!isTainted && existingAcpSessionId && this.liveAcpSessions.has(existingAcpSessionId)) {
      const live = this.liveAcpSessions.get(existingAcpSessionId);
      if (live.cwd === effectiveCwd && live.mcpSignature === mcpSignature) {
        this._touchLru(this.liveAcpSessions, existingAcpSessionId, live, (id) =>
          this._isAcpSessionProtected(id)
        );
        return {
          sessionId: existingAcpSessionId,
          currentModelId: live.modelId,
          currentModeId: live.modeId,
          resumed: true,
          contextReset: false,
        };
      }
    }

    if (!isTainted && existingAcpSessionId) {
      try {
        const resp = await client.resumeSession({
          sessionId: existingAcpSessionId,
          cwd: effectiveCwd,
          mcpServers: servers,
        });
        this._ingestModelsFromSessionResponse(resp);
        const sid = resp?.sessionId || existingAcpSessionId;
        const modelId = resp?.models?.currentModelId || null;
        const modeId = resp?.modes?.currentModeId || null;
        this._touchLru(
          this.liveAcpSessions,
          sid,
          { modelId, modeId, cwd: effectiveCwd, mcpSignature },
          (id) => this._isAcpSessionProtected(id)
        );
        return {
          sessionId: sid,
          currentModelId: modelId,
          currentModeId: modeId,
          resumed: true,
          contextReset: false,
        };
      } catch {
        // Fall through to creating a fresh ACP session and signal `contextReset: true`
      }
    }

    const resp = await client.newSession({ cwd: effectiveCwd, mcpServers: servers });
    this._ingestModelsFromSessionResponse(resp);
    const sid = resp?.sessionId;
    if (!sid) {
      throw new Error('agy acp session/new did not return a sessionId');
    }
    const modelId = resp?.models?.currentModelId || null;
    const modeId = resp?.modes?.currentModeId || null;
    this._touchLru(
      this.liveAcpSessions,
      sid,
      { modelId, modeId, cwd: effectiveCwd, mcpSignature },
      (id) => this._isAcpSessionProtected(id)
    );
    return {
      sessionId: sid,
      currentModelId: modelId,
      currentModeId: modeId,
      resumed: false,
      contextReset: hadExisting,
    };
  }

  async _syncModelAndMode(client, acpSessionId, { modelId, modeId }) {
    const live = this.liveAcpSessions.get(acpSessionId) || {
      modelId: null,
      modeId: null,
      cwd: '',
      mcpSignature: '[]',
    };
    if (modelId && live.modelId !== modelId) {
      await client.setModel({ sessionId: acpSessionId, modelId });
      live.modelId = modelId;
    }
    const normalizedMode = ACP_MODES.includes(modeId) ? modeId : null;
    if (normalizedMode && live.modeId !== normalizedMode) {
      await client.setMode({ sessionId: acpSessionId, modeId: normalizedMode });
      live.modeId = normalizedMode;
    }
    this._touchLru(this.liveAcpSessions, acpSessionId, live, (id) =>
      this._isAcpSessionProtected(id)
    );
    return live;
  }

  /* ---------------------------------------------------------------- */
  /* Main DSH Chat Turn (`AgyAcpAdapter.stream`)                      */
  /* ---------------------------------------------------------------- */

  async runChatTurn({
    sessionId = '',
    cwd,
    modelId,
    planMode = false,
    prompt,
    mcpServers = [],
    autoApproveToolNames = null,
    isolated = false,
    signal,
    onEvent,
  }) {
    if (!isolated && sessionId && this.activeChatTurns.has(sessionId)) {
      const err = new Error(`会话 "${sessionId}" 已有正在运行的 AGY ACP 轮次，请等待完成或先中断当前轮次。`);
      err.code = 'ACP_TURN_IN_PROGRESS';
      throw err;
    }

    const emit = typeof onEvent === 'function' ? onEvent : () => {};
    const client = this._getClient(cwd);
    const effectiveMode = isolated ? 'plan' : planMode ? 'plan' : this.config.defaultMode;
    const abortController = new AbortController();
    const turnToken = Symbol('chat-turn');

    const onExternalAbort = () => abortController.abort(signal.reason);
    if (signal) {
      if (signal.aborted) {
        abortController.abort(signal.reason);
      } else if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let rec = null;
    let turnIndex = 0;
    const startedAt = Date.now();
    const turnToolIds = new Set();
    let turnContextUsed = 0;
    let acpSessionId = null;
    let leasedAcpId = null;
    let unsubscribe = null;
    let contextReset = false;

    if (!isolated && sessionId) {
      rec = this._ensureSessionRecord(sessionId);
      turnIndex = this._allocateTurnIndex(rec);
      rec.active = true;
      rec.running = true;
      rec.contextReset = false;
      rec.phase = 'starting';
      rec.modelId = modelId || rec.modelId;
      rec.modeId = effectiveMode;
      rec.lastError = null;
      rec.lastTurn = {
        turnIndex,
        startedAt,
        status: 'running',
        toolCount: 0,
        deniedCount: 0,
        ...(modelId ? { modelId } : {}),
      };
      this.activeChatTurns.set(sessionId, {
        turnToken,
        abortController,
        acpSessionId: null,
        mode: effectiveMode,
        isolated: false,
        autoApproveToolNames: autoApproveToolNames || null,
      });
      this._notifySession(sessionId);
    }

    try {
      await client.ensureReady();
      if (abortController.signal.aborted) {
        throw Object.assign(new Error('Turn cancelled'), { name: 'AbortError', code: 'ABORTED' });
      }

      if (isolated) {
        const resp = await client.newSession({ cwd: cwd || process.cwd(), mcpServers: [] });
        this._ingestModelsFromSessionResponse(resp);
        acpSessionId = resp?.sessionId;
        if (!acpSessionId) throw new Error('agy acp session/new failed for auxiliary turn');
        this.isolatedAcpSessions.add(acpSessionId);
        this.liveAcpSessions.set(acpSessionId, {
          modelId: resp?.models?.currentModelId || null,
          modeId: resp?.modes?.currentModeId || null,
          cwd: cwd || process.cwd(),
          mcpSignature: '[]',
        });
      } else {
        const mapped = sessionId ? this.sessionMappings.get(sessionId) : null;
        const priorTainted = Boolean(sessionId && this.pendingContextResetKeys.has(sessionId));
        if (priorTainted) this.pendingContextResetKeys.delete(sessionId);
        const acquired = await this._acquireSession(client, {
          existingAcpSessionId: mapped?.acpSessionId || null,
          cwd,
          mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
          priorTainted,
        });
        acpSessionId = acquired.sessionId;
        contextReset = Boolean(acquired.contextReset);

        if (abortController.signal.aborted) {
          throw Object.assign(new Error('Turn cancelled'), { name: 'AbortError', code: 'ABORTED' });
        }

        // Acquire per-acpSessionId exclusive lease
        if (this.activeAcpSessionLeases.has(acpSessionId)) {
          const err = new Error(`ACP 会话 "${acpSessionId}" 正在被其他轮次占用`);
          err.code = 'ACP_SESSION_BUSY';
          throw err;
        }
        this.activeAcpSessionLeases.set(acpSessionId, turnToken);
        leasedAcpId = acpSessionId;

        if (sessionId) {
          const active = this.activeChatTurns.get(sessionId);
          if (active && active.turnToken === turnToken) active.acpSessionId = acpSessionId;
          this._persistMapping(sessionId, {
            acpSessionId,
            cwd: cwd || process.cwd(),
            modelId: modelId || acquired.currentModelId,
            modeId: effectiveMode,
            updatedAt: Date.now(),
          });
          if (rec) {
            rec.acpSessionId = acpSessionId;
            rec.contextReset = contextReset;
            if (contextReset) rec.usage.contextUsed = 0;
            this._notifySession(sessionId);
          }
          if (contextReset) {
            emit({ type: 'context_reset' });
          }
        }
      }

      const synced = await this._syncModelAndMode(client, acpSessionId, {
        modelId,
        modeId: effectiveMode,
      });
      if (abortController.signal.aborted) {
        throw Object.assign(new Error('Turn cancelled'), { name: 'AbortError', code: 'ABORTED' });
      }
      if (rec) {
        rec.modelId = synced.modelId || modelId || rec.modelId;
        rec.modeId = synced.modeId || effectiveMode;
        this._notifySession(sessionId);
      }

      unsubscribe = client.onSessionUpdate(acpSessionId, (update) => {
        const kind = update.sessionUpdate;
        if (kind === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
          if (!isolated && sessionId) {
            this._touchLru(this.sessionTitles, sessionId, update.title.trim(), (k) =>
              this._isSessionKeyProtected(k)
            );
          }
          return;
        }
        if (kind === 'agent_thought_chunk') {
          const text = update.content?.type === 'text' ? update.content.text : '';
          if (text) {
            if (rec && rec.phase !== 'thinking') {
              rec.phase = 'thinking';
              this._notifySession(sessionId);
            }
            emit({ type: 'thought', text });
          }
          return;
        }
        if (kind === 'agent_message_chunk') {
          const text = update.content?.type === 'text' ? update.content.text : '';
          if (text) {
            if (rec && rec.phase !== 'responding') {
              rec.phase = 'responding';
              this._notifySession(sessionId);
            }
            emit({ type: 'text', text });
          }
          return;
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          if (rec) {
            const { tool } = this._upsertSessionTool(rec, update, turnIndex);
            turnToolIds.add(tool.toolCallId);
            if (rec.lastTurn) rec.lastTurn.toolCount = turnToolIds.size;
            if (rec.pendingPermissions.length === 0) {
              rec.phase = tool.status === 'pending' ? 'awaiting_permission' : 'tool';
            }
            this._notifySession(sessionId);
            if (this.config.showToolProgressInReasoning && !isolated) {
              if (
                kind === 'tool_call' ||
                tool.status === 'completed' ||
                tool.status === 'failed'
              ) {
                emit({ type: 'tool_progress', line: formatToolProgressLine(tool), tool });
              }
            }
          }
          return;
        }
        if (kind === 'usage_update') {
          const used = Number.isFinite(update.used) && update.used >= 0 ? Math.round(update.used) : 0;
          const size = Number.isFinite(update.size) && update.size >= 0 ? Math.round(update.size) : 0;
          if (used > 0) turnContextUsed = used;
          if (rec) {
            const changed =
              (used > 0 && rec.usage.contextUsed !== used) ||
              (size > 0 && rec.usage.contextSize !== size);
            if (used > 0) rec.usage.contextUsed = used;
            if (size > 0) rec.usage.contextSize = size;
            if (changed) this._notifySession(sessionId);
          }
          return;
        }
        if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
          const live = this.liveAcpSessions.get(acpSessionId);
          if (live) live.modeId = update.currentModeId;
          if (rec) {
            rec.modeId = update.currentModeId;
            this._notifySession(sessionId);
          }
        }
      });

      const promptResult = await client.prompt({
        sessionId: acpSessionId,
        prompt,
        signal: abortController.signal,
        timeoutMs: this.config.requestTimeoutMs,
      });

      if (promptResult?.tainted) {
        this._taintAcpSession(acpSessionId, { dshSessionId: isolated ? '' : sessionId });
      }

      const usage = extractAcpUsage(promptResult?.usage);
      const stopReason = promptResult?.stopReason || 'end_turn';
      const cancelled = stopReason === 'cancelled' || abortController.signal.aborted;

      if (usage) {
        const hostUsage = normalizeHostUsageForContext(usage, turnContextUsed);
        emit({ type: 'usage', usage: hostUsage });
      }

      if (rec) {
        const completedAt = Date.now();
        const turnDurationMs = Math.max(0, completedAt - startedAt);
        rec.running = false;
        rec.phase = cancelled ? 'cancelled' : 'completed';
        if (rec.lastTurn) {
          rec.lastTurn.completedAt = completedAt;
          rec.lastTurn.durationMs = turnDurationMs;
          rec.lastTurn.status = cancelled ? 'cancelled' : 'completed';
          rec.lastTurn.toolCount = turnToolIds.size;
          if (usage) {
            rec.lastTurn.usage = normalizeUsageSummary(usage);
          }
        }
        rec.usage.turns = (rec.usage.turns || 0) + 1;
        rec.usage.totalDurationMs = (rec.usage.totalDurationMs || 0) + turnDurationMs;
        if (usage) {
          rec.usage.totalInput += usage.inputTokens;
          rec.usage.cacheRead += usage.cacheReadTokens;
          rec.usage.cacheWrite = (rec.usage.cacheWrite || 0) + usage.cacheWriteTokens;
          rec.usage.totalOutput += usage.outputTokens;
          rec.usage.thinking += usage.reasoningTokens;
          rec.usage.totalTokens = (rec.usage.totalTokens || 0) + usage.totalTokens;
        }
        this._notifySession(sessionId);
      }

      return {
        ok: !cancelled,
        cancelled,
        stopReason,
        acpSessionId,
        contextReset,
        deniedCount: rec?.lastTurn?.deniedCount || 0,
        mode: effectiveMode,
        usage,
      };
    } catch (err) {
      if (err?.tainted && acpSessionId) {
        this._taintAcpSession(acpSessionId, { dshSessionId: isolated ? '' : sessionId });
      }
      const isAbort =
        abortController.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORTED';
      const cleanMessage = redactSensitiveText(err?.message || String(err), { maxChars: 400 });
      if (rec) {
        const completedAt = Date.now();
        rec.running = false;
        rec.phase = isAbort ? 'cancelled' : 'error';
        rec.lastError = isAbort ? null : cleanMessage;
        if (rec.lastTurn) {
          rec.lastTurn.completedAt = completedAt;
          rec.lastTurn.durationMs = Math.max(0, completedAt - startedAt);
          rec.lastTurn.status = isAbort ? 'cancelled' : 'error';
          rec.lastTurn.toolCount = turnToolIds.size;
        }
        this._notifySession(sessionId);
      }
      throw err;
    } finally {
      if (unsubscribe) unsubscribe();
      this._retractPendingPermissionsForTurn(turnToken);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onExternalAbort);
      }
      if (leasedAcpId && this.activeAcpSessionLeases.get(leasedAcpId) === turnToken) {
        this.activeAcpSessionLeases.delete(leasedAcpId);
      }
      if (!isolated && sessionId) {
        const current = this.activeChatTurns.get(sessionId);
        if (current && current.turnToken === turnToken) {
          this.activeChatTurns.delete(sessionId);
        }
      }
      if (isolated && acpSessionId) {
        try {
          await client.closeSession(acpSessionId);
        } catch {
          // ignore
        } finally {
          this.isolatedAcpSessions.delete(acpSessionId);
          this.liveAcpSessions.delete(acpSessionId);
        }
      }
      if (
        this.clientNeedsRotation &&
        this.activeChatTurns.size === 0 &&
        this.activeDirectTurns.size === 0
      ) {
        this._disposeClient();
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Swarm Direct Worker Turn (`ctx.agyAcp.runDirectTurn/stopWorker`) */
  /* ---------------------------------------------------------------- */

  async runDirectTurn({
    workerKey,
    cwd,
    modelId,
    mode = 'default',
    accessMode: rawAccessMode,
    allowedWriteRoots,
    prompt,
    acpSessionId: inputAcpSessionId,
    mcpServers = [],
    autoApproveToolNames,
    signal,
    onProgress,
  } = {}) {
    const progress = typeof onProgress === 'function' ? onProgress : () => {};
    const effectiveWorkerKey = workerKey || `worker_${crypto.randomUUID()}`;
    const effectiveCwd = cwd || process.cwd();

    if (this.activeDirectTurns.has(effectiveWorkerKey)) {
      return {
        ok: false,
        status: 'failed',
        acpSessionId: inputAcpSessionId || this.workerSessions.get(effectiveWorkerKey) || null,
        resumed: false,
        contextReset: false,
        text: '',
        thinking: '',
        stopReason: 'error',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
        error: `Worker "${effectiveWorkerKey}" 已有正在运行的 AGY ACP 轮次`,
      };
    }

    const accessMode = normalizeAccessMode(rawAccessMode);
    if (accessMode === 'invalid') {
      return {
        ok: false,
        status: 'failed',
        acpSessionId: inputAcpSessionId || null,
        resumed: false,
        contextReset: false,
        text: '',
        thinking: '',
        stopReason: 'error',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
        error: `无效的 accessMode: "${String(rawAccessMode)}"`,
      };
    }

    const effectiveMode = ACP_MODES.includes(mode) ? mode : 'default';

    // Hard sandbox pre-flight enforcement (never allow privilege escalation)
    if ((accessMode === 'workspace-write' || accessMode === 'read-only') && effectiveMode === 'auto') {
      return {
        ok: false,
        status: 'failed',
        acpSessionId: inputAcpSessionId || null,
        resumed: false,
        contextReset: false,
        text: '',
        thinking: '',
        stopReason: 'error',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
        error: `沙盒策略 (${accessMode}) 禁止以 mode="auto" 启动 ACP 轮次`,
      };
    }
    if (accessMode === 'read-only' && effectiveMode === 'accept-edits') {
      return {
        ok: false,
        status: 'failed',
        acpSessionId: inputAcpSessionId || null,
        resumed: false,
        contextReset: false,
        text: '',
        thinking: '',
        stopReason: 'error',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
        error: '只读沙盒 (read-only) 禁止以 mode="accept-edits" 启动 ACP 轮次',
      };
    }

    const normalizedModel = modelId ? this.normalizeModelSpec(modelId) : { ok: true, modelId: null };
    if (!normalizedModel.ok) {
      return {
        ok: false,
        status: 'failed',
        acpSessionId: inputAcpSessionId || null,
        resumed: false,
        contextReset: false,
        text: '',
        thinking: '',
        stopReason: 'error',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
        error: normalizedModel.error,
      };
    }

    // Explicit `allowedWriteRoots: []` denies all writes (never falls back to cwd)
    const rawRoots = Array.isArray(allowedWriteRoots)
      ? allowedWriteRoots
      : allowedWriteRoots === undefined || allowedWriteRoots === null
        ? [effectiveCwd]
        : [];
    const resolvedWriteRoots = rawRoots
      .filter((r) => typeof r === 'string' && r.trim())
      .map((r) => normalizeFsPathForComparison(r, effectiveCwd, { requireResolvableParent: true }))
      .filter(Boolean);

    const abortController = new AbortController();
    const turnToken = Symbol('direct-turn');
    const onExternalAbort = () => abortController.abort(signal.reason);
    if (signal) {
      if (signal.aborted) {
        abortController.abort(signal.reason);
      } else if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const deniedActions = [];
    const seenToolIds = new Set();
    let text = '';
    let thinking = '';
    let acpSessionId = inputAcpSessionId || this.workerSessions.get(effectiveWorkerKey) || null;
    let leasedAcpId = null;
    let resumed = false;
    let contextReset = false;
    let unsubscribe = null;
    const startedAt = Date.now();

    const rec = this._ensureSessionRecord(effectiveWorkerKey);
    const turnIndex = this._allocateTurnIndex(rec);
    rec.active = true;
    rec.running = true;
    rec.contextReset = false;
    rec.phase = 'starting';
    rec.modelId = normalizedModel.modelId || rec.modelId;
    rec.modeId = effectiveMode;
    rec.lastError = null;
    rec.lastTurn = {
      turnIndex,
      startedAt,
      status: 'running',
      toolCount: 0,
      deniedCount: 0,
      ...(normalizedModel.modelId ? { modelId: normalizedModel.modelId } : {}),
    };

    const directTurnCtx = {
      workerKey: effectiveWorkerKey,
      turnToken,
      cwd: effectiveCwd,
      mode: effectiveMode,
      accessMode,
      resolvedWriteRoots,
      autoApproveToolNames,
      deniedActions,
      abortController,
    };

    this.activeDirectTurns.set(effectiveWorkerKey, {
      turnToken,
      abortController,
      acpSessionId,
    });
    this._notifySession(effectiveWorkerKey);

    try {
      const client = this._getClient(effectiveCwd);
      await client.ensureReady();
      if (abortController.signal.aborted) {
        rec.running = false;
        rec.phase = 'cancelled';
        if (rec.lastTurn) {
          rec.lastTurn.completedAt = Date.now();
          rec.lastTurn.durationMs = Math.max(0, rec.lastTurn.completedAt - startedAt);
          rec.lastTurn.status = 'cancelled';
        }
        this._notifySession(effectiveWorkerKey);
        return {
          ok: false,
          status: 'cancelled',
          acpSessionId,
          resumed: false,
          contextReset: false,
          text: '',
          thinking: '',
          stopReason: 'cancelled',
          deniedActions,
          toolCount: 0,
          turnUsageSummary: null,
        };
      }

      const priorTainted = this.pendingContextResetKeys.has(effectiveWorkerKey);
      if (priorTainted) this.pendingContextResetKeys.delete(effectiveWorkerKey);

      const acquired = await this._acquireSession(client, {
        existingAcpSessionId: acpSessionId,
        cwd: effectiveCwd,
        mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
        priorTainted,
      });
      acpSessionId = acquired.sessionId;
      resumed = Boolean(acquired.resumed);
      contextReset = Boolean(acquired.contextReset);

      // Re-check abort immediately after acquire before leasing/dispatching
      if (abortController.signal.aborted) {
        rec.running = false;
        rec.phase = 'cancelled';
        if (rec.lastTurn) {
          rec.lastTurn.completedAt = Date.now();
          rec.lastTurn.durationMs = Math.max(0, rec.lastTurn.completedAt - startedAt);
          rec.lastTurn.status = 'cancelled';
        }
        this._notifySession(effectiveWorkerKey);
        return {
          ok: false,
          status: 'cancelled',
          acpSessionId,
          resumed,
          contextReset,
          text: '',
          thinking: '',
          stopReason: 'cancelled',
          deniedActions,
          toolCount: 0,
          turnUsageSummary: null,
        };
      }

      // Per-acpSessionId exclusive lease
      if (this.activeAcpSessionLeases.has(acpSessionId)) {
        throw Object.assign(new Error(`ACP 会话 "${acpSessionId}" 正在被其他轮次占用`), {
          code: 'ACP_SESSION_BUSY',
        });
      }
      this.activeAcpSessionLeases.set(acpSessionId, turnToken);
      leasedAcpId = acpSessionId;

      this.workerSessions.set(effectiveWorkerKey, acpSessionId);
      const activeEntry = this.activeDirectTurns.get(effectiveWorkerKey);
      if (activeEntry && activeEntry.turnToken === turnToken) {
        activeEntry.acpSessionId = acpSessionId;
      }
      this.directTurnsByAcpId.set(acpSessionId, directTurnCtx);

      rec.acpSessionId = acpSessionId;
      rec.contextReset = contextReset;
      if (contextReset) rec.usage.contextUsed = 0;
      this._notifySession(effectiveWorkerKey);

      const synced = await this._syncModelAndMode(client, acpSessionId, {
        modelId: normalizedModel.modelId,
        modeId: effectiveMode,
      });
      if (abortController.signal.aborted) {
        throw Object.assign(new Error('Worker turn cancelled'), { name: 'AbortError', code: 'ABORTED' });
      }
      rec.modelId = synced.modelId || normalizedModel.modelId || rec.modelId;
      rec.modeId = synced.modeId || effectiveMode;
      this._notifySession(effectiveWorkerKey);

      progress({
        type: 'started',
        phase: 'starting',
        acpSessionId,
        resumed,
        contextReset,
        toolCount: 0,
      });

      unsubscribe = client.onSessionUpdate(acpSessionId, (update) => {
        const kind = update.sessionUpdate;
        if (kind === 'agent_thought_chunk') {
          const chunk = update.content?.type === 'text' ? update.content.text : '';
          if (chunk) {
            thinking += chunk;
            if (rec.phase !== 'thinking') {
              rec.phase = 'thinking';
              this._notifySession(effectiveWorkerKey);
            }
            progress({
              type: 'thinking',
              phase: 'thinking',
              thinkingDelta: chunk,
              activity: 'Thinking...',
              toolCount: seenToolIds.size,
            });
          }
          return;
        }
        if (kind === 'agent_message_chunk') {
          const chunk = update.content?.type === 'text' ? update.content.text : '';
          if (chunk) {
            text += chunk;
            if (rec.phase !== 'responding') {
              rec.phase = 'responding';
              this._notifySession(effectiveWorkerKey);
            }
            progress({
              type: 'text',
              phase: 'responding',
              textDelta: chunk,
              toolCount: seenToolIds.size,
            });
          }
          return;
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const { tool } = this._upsertSessionTool(rec, update, turnIndex);
          seenToolIds.add(tool.toolCallId);
          if (rec.lastTurn) rec.lastTurn.toolCount = seenToolIds.size;
          rec.phase = tool.status === 'pending' ? 'awaiting_permission' : 'tool';
          this._notifySession(effectiveWorkerKey);

          const summary = formatToolProgressLine(tool);
          progress({
            type: 'tool',
            phase: 'tool',
            toolCallId: tool.toolCallId,
            toolName: tool.name,
            toolStatus: tool.status,
            activity: summary,
            toolCount: seenToolIds.size,
          });
          return;
        }
        if (kind === 'usage_update') {
          const used = Number.isFinite(update.used) && update.used >= 0 ? Math.round(update.used) : 0;
          const size = Number.isFinite(update.size) && update.size >= 0 ? Math.round(update.size) : 0;
          const changed =
            (used > 0 && rec.usage.contextUsed !== used) ||
            (size > 0 && rec.usage.contextSize !== size);
          if (used > 0) rec.usage.contextUsed = used;
          if (size > 0) rec.usage.contextSize = size;
          if (changed) this._notifySession(effectiveWorkerKey);
        }
      });

      const promptBlocks = Array.isArray(prompt)
        ? prompt
        : [{ type: 'text', text: String(prompt ?? '') }];

      const result = await client.prompt({
        sessionId: acpSessionId,
        prompt: promptBlocks,
        signal: abortController.signal,
        timeoutMs: this.config.requestTimeoutMs,
      });

      const isTainted = Boolean(result?.tainted);
      if (isTainted) {
        this._taintAcpSession(acpSessionId, { workerKey: effectiveWorkerKey });
      }

      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : '';
      const cancelled = stopReason === 'cancelled' || abortController.signal.aborted;
      const normalEnd = !cancelled && !isTainted && stopReason === 'end_turn';
      const status = cancelled ? 'cancelled' : normalEnd ? 'completed' : 'failed';
      const terminalError =
        !cancelled && !normalEnd
          ? `Antigravity ACP stopped abnormally: ${stopReason || 'unknown'}`
          : undefined;

      const usage = extractAcpUsage(result?.usage);
      const turnUsageSummary = usage ? normalizeUsageSummary(usage) : null;

      const completedAt = Date.now();
      const turnDurationMs = Math.max(0, completedAt - startedAt);
      rec.running = false;
      rec.phase = status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'error';
      if (isTainted) rec.acpSessionId = null;
      if (terminalError) rec.lastError = redactSensitiveText(terminalError, { maxChars: 400 });
      if (rec.lastTurn) {
        rec.lastTurn.completedAt = completedAt;
        rec.lastTurn.durationMs = turnDurationMs;
        rec.lastTurn.status = rec.phase;
        rec.lastTurn.toolCount = seenToolIds.size;
        rec.lastTurn.deniedCount = deniedActions.length;
        if (turnUsageSummary) rec.lastTurn.usage = turnUsageSummary;
      }
      rec.usage.turns = (rec.usage.turns || 0) + 1;
      rec.usage.totalDurationMs = (rec.usage.totalDurationMs || 0) + turnDurationMs;
      if (usage) {
        rec.usage.totalInput += usage.inputTokens;
        rec.usage.cacheRead += usage.cacheReadTokens;
        rec.usage.cacheWrite = (rec.usage.cacheWrite || 0) + usage.cacheWriteTokens;
        rec.usage.totalOutput += usage.outputTokens;
        rec.usage.thinking += usage.reasoningTokens;
        rec.usage.totalTokens = (rec.usage.totalTokens || 0) + usage.totalTokens;
      }
      this._notifySession(effectiveWorkerKey);

      progress({
        type: status === 'failed' ? 'error' : 'done',
        phase: rec.phase,
        stopReason: stopReason || 'unknown',
        resumed,
        contextReset,
        tainted: isTainted,
        toolCount: seenToolIds.size,
        usage: turnUsageSummary,
        ...(terminalError ? { error: terminalError } : {}),
      });

      return {
        ok: normalEnd,
        status,
        acpSessionId: isTainted ? null : acpSessionId,
        tainted: isTainted,
        resumed,
        contextReset,
        text,
        thinking,
        stopReason: stopReason || 'unknown',
        deniedActions,
        toolCount: seenToolIds.size,
        turnUsageSummary,
        ...(terminalError ? { error: terminalError } : {}),
      };
    } catch (err) {
      const isTainted = Boolean(err?.tainted);
      if (isTainted && acpSessionId) {
        this._taintAcpSession(acpSessionId, { workerKey: effectiveWorkerKey });
      }
      const isAbort =
        abortController.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORTED';
      const cleanErr = redactSensitiveText(err?.message || String(err), { maxChars: 400 });
      const completedAt = Date.now();
      rec.running = false;
      rec.phase = isAbort ? 'cancelled' : 'error';
      if (isTainted) rec.acpSessionId = null;
      rec.lastError = isAbort ? null : cleanErr;
      if (rec.lastTurn) {
        rec.lastTurn.completedAt = completedAt;
        rec.lastTurn.durationMs = Math.max(0, completedAt - startedAt);
        rec.lastTurn.status = isAbort ? 'cancelled' : 'error';
        rec.lastTurn.toolCount = seenToolIds.size;
        rec.lastTurn.deniedCount = deniedActions.length;
      }
      this._notifySession(effectiveWorkerKey);

      progress({
        type: 'error',
        phase: isAbort ? 'cancelled' : 'error',
        tainted: isTainted,
        error: isAbort ? undefined : cleanErr,
        toolCount: seenToolIds.size,
      });
      return {
        ok: false,
        status: isAbort ? 'cancelled' : 'failed',
        acpSessionId: isTainted ? null : acpSessionId,
        tainted: isTainted,
        resumed,
        contextReset,
        text,
        thinking,
        stopReason: isAbort ? 'cancelled' : 'error',
        deniedActions,
        toolCount: seenToolIds.size,
        turnUsageSummary: null,
        ...(isAbort ? {} : { error: cleanErr }),
      };
    } finally {
      if (unsubscribe) unsubscribe();
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onExternalAbort);
      }
      if (leasedAcpId && this.activeAcpSessionLeases.get(leasedAcpId) === turnToken) {
        this.activeAcpSessionLeases.delete(leasedAcpId);
      }
      if (acpSessionId && this.directTurnsByAcpId.get(acpSessionId) === directTurnCtx) {
        this.directTurnsByAcpId.delete(acpSessionId);
      }
      const currentDirect = this.activeDirectTurns.get(effectiveWorkerKey);
      if (currentDirect && currentDirect.turnToken === turnToken) {
        this.activeDirectTurns.delete(effectiveWorkerKey);
      }
      if (
        this.clientNeedsRotation &&
        this.activeChatTurns.size === 0 &&
        this.activeDirectTurns.size === 0
      ) {
        this._disposeClient();
      }
    }
  }

  async stopWorker(workerKey, explicitAcpSessionId) {
    const active = workerKey ? this.activeDirectTurns.get(workerKey) : null;
    if (active) {
      active.abortController.abort(new Error('Worker stopped'));
    }
    // Prefer the worker's own true leased/tracked session over an arbitrary caller-passed ID
    const targetAcpId =
      active?.acpSessionId ||
      (workerKey ? this.workerSessions.get(workerKey) : null) ||
      explicitAcpSessionId ||
      null;

    if (workerKey) {
      this.workerSessions.delete(workerKey);
    }

    if (targetAcpId && this.client?.isAlive) {
      try {
        this.client.cancelSession(targetAcpId);
      } catch {
        // ignore
      }
      try {
        await this.client.closeSession(targetAcpId);
      } catch {
        // ignore
      }
      this.liveAcpSessions.delete(targetAcpId);
      this.directTurnsByAcpId.delete(targetAcpId);
    }
    return { ok: true };
  }

  dispose() {
    this.disposed = true;
    for (const active of this.activeChatTurns.values()) {
      try {
        active.abortController.abort(new Error('Service disposed'));
      } catch {
        // ignore
      }
    }
    this.activeChatTurns.clear();
    for (const active of this.activeDirectTurns.values()) {
      try {
        active.abortController.abort(new Error('Service disposed'));
      } catch {
        // ignore
      }
    }
    this.activeDirectTurns.clear();
    this.directTurnsByAcpId.clear();
    this.activeAcpSessionLeases.clear();

    for (const requestId of [...this.pendingPermissions.keys()]) {
      this._settlePendingPermission(requestId, { outcome: 'cancelled' }, { countDenied: false });
    }
    for (const set of this.watchers.values()) {
      for (const wake of set) {
        try {
          wake();
        } catch {
          // ignore
        }
      }
    }
    this.watchers.clear();
    this.chatTurnProviders.clear();
    if (this.activeQuotaChild) {
      try {
        this.activeQuotaChild.kill();
      } catch {
        // ignore
      }
      this.activeQuotaChild = null;
    }
    this._disposeClient();
  }
}

module.exports = {
  AgyAcpService,
  extractAcpUsage,
  normalizeHostUsageForContext,
  matchesExactAutoApproveTool,
  matchesReadOnlyMcpAllowlist,
  isKbInspectArgsReadOnly,
  isBlockedKbInspectWriteCall,
  pickSingleUseAllowOption,
  pickDenyOption,
  MAX_CACHED_SESSIONS,
};
