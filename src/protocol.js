'use strict';

/**
 * Shared Host <-> Client protocol contracts, redaction, snapshot normalization,
 * config normalization, and Typert descriptors for `dsh-agy-acp`.
 *
 * Zero external runtime dependencies.
 */

const path = require('node:path');

const PLUGIN_ID = 'local-dsh-agy-acp';
const PACKAGE_NAME = 'dsh-agy-acp';
const PROVIDER_ID = 'agy-acp';
const PROVIDER_NAME = 'Antigravity ACP';
const SERVICE_NAME = 'agyAcp';
const TYPERT_SERVICE_NAME = 'dsh-agy-acp';
const TYPERT_PACKAGE = 'dsh-agy-acp';
const SETTINGS_ID = 'local-dsh-agy-acp';
const SETTINGS_NS = 'settings.dshAgyAcp';
const RESOURCE_PROTOCOL = 'agy-acp';
const RESOURCE_PREFIX = 'dsh-resource://agy-acp/';
const PANE_ID = 'dsh-agy-acp/pane';

const ACP_MODES = Object.freeze(['default', 'accept-edits', 'auto', 'plan']);
const READ_ONLY_TOOL_KINDS = Object.freeze(['read', 'search', 'fetch']);
const MAX_READ_ONLY_MCP_TOOLS = 100;
const READ_ONLY_MCP_ENTRY_RE = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const SWARM_BRIDGE_SERVER_PREFIX_RE = /^dsh_swarm_(?:bridge|coord)(?:_|$)/i;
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
const TOOL_STATUSES = Object.freeze(['pending', 'in_progress', 'completed', 'failed']);
const MAX_TOOLS_PER_SESSION = 100;
const MAX_DIFF_TEXT_CHARS = 8000;
const DEFAULT_REDACT_MAX_CHARS = 320;
const QUOTA_CACHE_TTL_MS = 5 * 60 * 1000;

const ACP_METHODS = Object.freeze([
  'getSessionSnapshot',
  'watchSession',
  'respondPermission',
  'cancelTurn',
  'listAcpModels',
  'getAccountQuota',
]);

const ACP_CONFIG_DEFAULTS = Object.freeze({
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

const MODEL_ALIASES = Object.freeze(
  Object.assign(Object.create(null), {
    neon: 'gemini-4-neon-high',
    opus: 'claude-opus-5-5-high',
    sonnet: 'claude-sonnet-5-5-high',
    hydrogen: 'gemini-4-hydrogen-high',
    carbon: 'gemini-4-carbon-high',
    helium: 'gemini-helium-high',
    orchestrator: 'gemini-pro-orchestrator',
  })
);

/**
 * Fallback model catalog used before a live `agy acp` probe populates the
 * dynamic list from `session/new` (`models.availableModels`).
 */
const DEFAULT_KNOWN_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', baseModel: 'gemini-4-neon', thoughtLevel: 'high' }),
  Object.freeze({ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', baseModel: 'gemini-4-neon', thoughtLevel: 'xhigh' }),
  Object.freeze({ id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', baseModel: 'gemini-4-neon', thoughtLevel: 'medium' }),
  Object.freeze({ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', baseModel: 'gemini-4-neon', thoughtLevel: 'low' }),
  Object.freeze({ id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', baseModel: 'gemini-4-carbon', thoughtLevel: 'high' }),
  Object.freeze({ id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', baseModel: 'gemini-4-carbon', thoughtLevel: 'medium' }),
  Object.freeze({ id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)', baseModel: 'gemini-4-carbon', thoughtLevel: 'low' }),
  Object.freeze({ id: 'gemini-helium-high', name: 'Gemini Helium (High)', baseModel: 'gemini-helium', thoughtLevel: 'high' }),
  Object.freeze({ id: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)', baseModel: 'gemini-helium', thoughtLevel: 'xhigh' }),
  Object.freeze({ id: 'gemini-helium-medium', name: 'Gemini Helium (Medium)', baseModel: 'gemini-helium', thoughtLevel: 'medium' }),
  Object.freeze({ id: 'gemini-helium-low', name: 'Gemini Helium (Low)', baseModel: 'gemini-helium', thoughtLevel: 'low' }),
  Object.freeze({ id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', baseModel: 'gemini-4-hydrogen', thoughtLevel: 'high' }),
  Object.freeze({ id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)', baseModel: 'gemini-4-hydrogen', thoughtLevel: 'xhigh' }),
  Object.freeze({ id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)', baseModel: 'gemini-4-hydrogen', thoughtLevel: 'medium' }),
  Object.freeze({ id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', baseModel: 'gemini-4-hydrogen', thoughtLevel: 'low' }),
  Object.freeze({ id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', baseModel: 'gemini-pro-orchestrator' }),
  Object.freeze({ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', baseModel: 'gemini-pro-orchestrator-neon' }),
  Object.freeze({ id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)', baseModel: 'gemini-pro-orchestrator-argon' }),
  Object.freeze({ id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)', baseModel: 'claude-opus-5-5', thoughtLevel: 'high' }),
  Object.freeze({ id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)', baseModel: 'claude-opus-5-5', thoughtLevel: 'medium' }),
  Object.freeze({ id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)', baseModel: 'claude-opus-5-5', thoughtLevel: 'low' }),
  Object.freeze({ id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)', baseModel: 'claude-sonnet-5-5', thoughtLevel: 'high' }),
  Object.freeze({ id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)', baseModel: 'claude-sonnet-5-5', thoughtLevel: 'medium' }),
  Object.freeze({ id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)', baseModel: 'claude-sonnet-5-5', thoughtLevel: 'low' }),
]);

/* ------------------------------------------------------------------ */
/* Redaction & Path Normalization                                     */
/* ------------------------------------------------------------------ */

const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi;
const PREFIX_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|ya29\.[A-Za-z0-9._-]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
const CLI_FLAG_RE =
  /(--(?:token|access-token|refresh-token|api-key|apikey|secret|password|auth-token|auth-file|cookie)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi;
const KV_SECRET_RE =
  /(["']?(?:token|access_token|refresh_token|api_key|apiKey|secret|client_secret|password|authorization|cookie|auth_token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;})\]]+)/gi;
const URL_AUTH_RE = /([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi;
const WIN_USER_RE = /[A-Za-z]:\\Users\\[^\\\s"']+/g;
const WIN_USER_SLASH_RE = /[A-Za-z]:\/Users\/[^/\s"']+/g;
const MAC_USER_RE = /\/Users\/[^/\s"']+/g;
const LINUX_USER_RE = /\/home\/[^/\s"']+/g;

/**
 * Redact credentials, tokens, auth flags, URL passwords, and home-directory
 * usernames from any text surfaced to snapshots, UI, or logs.
 */
function redactSensitiveText(input, options = {}) {
  if (input === null || input === undefined) return '';
  let text = typeof input === 'string' ? input : String(input);
  if (!text) return '';

  text = text
    .replace(URL_AUTH_RE, '$1<redacted>@')
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(PREFIX_TOKEN_RE, '[REDACTED]')
    .replace(CLI_FLAG_RE, '$1[REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]')
    .replace(WIN_USER_RE, '~')
    .replace(WIN_USER_SLASH_RE, '~')
    .replace(MAC_USER_RE, '~')
    .replace(LINUX_USER_RE, '~');

  if (options.maxChars === Infinity) return text;
  const maxChars =
    Number.isSafeInteger(options.maxChars) && options.maxChars > 0
      ? options.maxChars
      : DEFAULT_REDACT_MAX_CHARS;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars - 1) + '…';
  }
  return text;
}

/**
 * Normalize Windows paths returned by ACP `locations` (e.g. `/O:/AI/foo.js` -> `O:/AI/foo.js`)
 * and redact user home segments.
 */
function normalizeDisplayPath(rawPath, options = {}) {
  if (typeof rawPath !== 'string') return '';
  let clean = rawPath.trim();
  if (!clean) return '';
  if (/^file:\/\/\/[A-Za-z]:[\\/]/.test(clean)) {
    clean = clean.slice('file:///'.length);
  }
  if (/^\/+[A-Za-z]:[\\/]/.test(clean)) {
    clean = clean.replace(/^\/+/, '');
  }
  return redactSensitiveText(clean, { maxChars: options.maxChars ?? 260 });
}

/**
 * Strip stray leading slashes before Windows drive letters embedded in tool
 * titles such as `File /O:/AI/README.md` -> `File O:/AI/README.md`.
 */
function normalizeEmbeddedWindowsPaths(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/(^|[\s"'(\[])file:\/\/\/([A-Za-z]:[\\/])/g, '$1$2')
    .replace(/(^|[\s"'(\[])\/+([A-Za-z]:[\\/])/g, '$1$2');
}

/* ------------------------------------------------------------------ */
/* Helpers & Config Unwrapping                                        */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function coerceString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function coerceNullableString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function coerceNonNegInt(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function isValidSessionId(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 160 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}

function isValidRequestId(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 160 &&
    !/[\r\n\0]/.test(value)
  );
}

function readConfigValue(raw) {
  let current = raw;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!current || typeof current !== 'object') return current;
    if (typeof current.get === 'function') {
      try {
        current = current.get();
      } catch {
        return undefined;
      }
      continue;
    }
    if ('value' in current && Object.keys(current).length === 1) {
      current = current.value;
      continue;
    }
    return current;
  }
  return current;
}

function isReadOnlyToolKind(kind) {
  return typeof kind === 'string' && READ_ONLY_TOOL_KINDS.includes(kind.trim().toLowerCase());
}

/**
 * Normalize an explicit allowlist of read-only MCP tools (`serverName/toolName`).
 * Rejects wildcards, malformed entries, and any `dsh_swarm_bridge*` server prefix
 * to preserve strict cross-teammate isolation.
 */
function normalizeReadOnlyMcpTools(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || clean.length > 200) continue;
    const match = READ_ONLY_MCP_ENTRY_RE.exec(clean);
    if (!match) continue;
    const serverName = match[1];
    if (SWARM_BRIDGE_SERVER_PREFIX_RE.test(serverName)) continue;
    const dedupeKey = clean.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(clean);
    if (out.length >= MAX_READ_ONLY_MCP_TOOLS) break;
  }
  return out;
}

function normalizeAcpConfig(raw) {
  const input = typeof raw === 'function' ? raw() : raw;
  const src = input && typeof input === 'object' ? input : {};
  const agyExecutable = coerceString(readConfigValue(src.agyExecutable), ACP_CONFIG_DEFAULTS.agyExecutable).trim();
  const rawMode = coerceString(readConfigValue(src.defaultMode), ACP_CONFIG_DEFAULTS.defaultMode).trim().toLowerCase();
  const defaultMode = ACP_MODES.includes(rawMode) ? rawMode : ACP_CONFIG_DEFAULTS.defaultMode;
  const autoApproveReadOnlyRaw = readConfigValue(src.autoApproveReadOnly);
  const autoApproveReadOnly =
    typeof autoApproveReadOnlyRaw === 'boolean'
      ? autoApproveReadOnlyRaw
      : ACP_CONFIG_DEFAULTS.autoApproveReadOnly;
  const showToolRaw = readConfigValue(src.showToolProgressInReasoning);
  const showToolProgressInReasoning =
    typeof showToolRaw === 'boolean'
      ? showToolRaw
      : ACP_CONFIG_DEFAULTS.showToolProgressInReasoning;
  const processPerSessionRaw = readConfigValue(src.processPerSession);
  const processPerSession =
    typeof processPerSessionRaw === 'boolean'
      ? processPerSessionRaw
      : ACP_CONFIG_DEFAULTS.processPerSession;
  const customAgent = coerceString(readConfigValue(src.customAgent), ACP_CONFIG_DEFAULTS.customAgent).trim();
  const permMs = Number(readConfigValue(src.permissionTimeoutMs));
  const permissionTimeoutMs =
    Number.isFinite(permMs) && permMs >= 5000 && permMs <= 3600000
      ? Math.round(permMs)
      : ACP_CONFIG_DEFAULTS.permissionTimeoutMs;
  const reqMs = Number(readConfigValue(src.requestTimeoutMs));
  const requestTimeoutMs =
    Number.isFinite(reqMs) && reqMs >= 10000 && reqMs <= 3600000
      ? Math.round(reqMs)
      : ACP_CONFIG_DEFAULTS.requestTimeoutMs;
  const readOnlyMcpTools = normalizeReadOnlyMcpTools(readConfigValue(src.readOnlyMcpTools));

  return {
    agyExecutable,
    defaultMode,
    autoApproveReadOnly,
    showToolProgressInReasoning,
    processPerSession,
    customAgent,
    permissionTimeoutMs,
    requestTimeoutMs,
    readOnlyMcpTools,
  };
}

/* ------------------------------------------------------------------ */
/* Resource URIs                                                      */
/* ------------------------------------------------------------------ */

function buildAcpResourceUri(sessionId) {
  const clean = encodeURIComponent(String(sessionId || '').trim());
  return `${RESOURCE_PREFIX}${clean}`;
}

function parseAcpResourceUri(href) {
  if (typeof href !== 'string' || !href.startsWith(RESOURCE_PREFIX)) return null;
  const rest = href.slice(RESOURCE_PREFIX.length);
  const qIdx = rest.indexOf('?');
  const rawPath = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  let sessionId;
  try {
    sessionId = decodeURIComponent(rawPath.replace(/\/+$/, ''));
  } catch {
    return null;
  }
  if (!isValidSessionId(sessionId)) return null;
  return { sessionId };
}

/* ------------------------------------------------------------------ */
/* Model Metadata & Normalization                                     */
/* ------------------------------------------------------------------ */

const THOUGHT_LEVEL_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh)$/i;

function parseModelMetadata(modelId) {
  const id = coerceString(modelId, '').trim();
  if (!id) return { id: '', baseModel: undefined, thoughtLevel: undefined };
  const match = THOUGHT_LEVEL_SUFFIX_RE.exec(id);
  if (match && match[1]) {
    return {
      id,
      baseModel: match[1],
      thoughtLevel: match[2].toLowerCase(),
    };
  }
  return {
    id,
    baseModel: id,
    thoughtLevel: undefined,
  };
}

function normalizeModelEntry(raw) {
  const id = coerceString(raw?.id ?? raw?.modelId, '').trim();
  if (!id) return null;
  const meta = parseModelMetadata(id);
  const name = coerceString(raw?.name, id).trim() || id;
  const baseModel = coerceString(raw?.baseModel, meta.baseModel || '').trim();
  const thoughtLevel = coerceString(raw?.thoughtLevel, meta.thoughtLevel || '').trim();
  const out = { id, name };
  if (baseModel) out.baseModel = baseModel;
  if (thoughtLevel) out.thoughtLevel = thoughtLevel;
  return out;
}

/* ------------------------------------------------------------------ */
/* Account Quota Normalization (`agy -p /usage --output-format json`) */
/* ------------------------------------------------------------------ */

const QUOTA_WINDOW_ORDER = Object.freeze({ '5h': 0, weekly: 1 });

function normalizeResetTime(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  // Ignore epoch-zero sentinel values like 1970-01-01T00:00:00Z
  if (!Number.isFinite(ms) || ms <= 86400000) return null;
  return new Date(ms).toISOString();
}

function normalizeQuotaBucket(raw) {
  if (!isPlainObject(raw)) return null;
  const id = coerceString(raw.id, '').trim();
  const name = coerceString(raw.name, id).trim();
  if (!id && !name) return null;
  const rawFrac =
    typeof raw.remainingFraction === 'number'
      ? raw.remainingFraction
      : typeof raw.remaining_fraction === 'number'
        ? raw.remaining_fraction
        : NaN;
  const remainingFraction = Number.isFinite(rawFrac) ? Math.max(0, Math.min(1, rawFrac)) : 0;
  const remainingPercent = Number.isSafeInteger(raw.remainingPercent) && raw.remainingPercent >= 0 && raw.remainingPercent <= 100
    ? raw.remainingPercent
    : Math.round(remainingFraction * 100);
  const windowName = coerceString(raw.window, '').trim() || (id.includes('5h') ? '5h' : id.includes('weekly') ? 'weekly' : 'other');
  const resetTime = normalizeResetTime(raw.resetTime ?? raw.reset_time);
  const desc = coerceString(raw.description, '').trim();
  const out = {
    id: id || `${windowName}-${name}`,
    name: name || id,
    window: windowName,
    remainingFraction,
    remainingPercent,
    resetTime,
  };
  if (desc) {
    out.description = redactSensitiveText(desc, { maxChars: 240 });
  }
  return out;
}

function normalizeQuotaGroup(raw) {
  if (!isPlainObject(raw)) return null;
  const name = coerceString(raw.name, '').trim();
  if (!name) return null;
  const buckets = Array.isArray(raw.buckets)
    ? raw.buckets.map(normalizeQuotaBucket).filter(Boolean)
    : [];
  buckets.sort((a, b) => {
    const oa = Object.hasOwn(QUOTA_WINDOW_ORDER, a.window) ? QUOTA_WINDOW_ORDER[a.window] : 99;
    const ob = Object.hasOwn(QUOTA_WINDOW_ORDER, b.window) ? QUOTA_WINDOW_ORDER[b.window] : 99;
    return oa - ob;
  });
  const desc = coerceString(raw.description, '').trim();
  const out = {
    name: redactSensitiveText(name, { maxChars: 120 }),
    buckets,
  };
  if (desc) {
    out.description = redactSensitiveText(desc, { maxChars: 240 });
  }
  return out;
}

function normalizeAccountQuota(raw) {
  if (!isPlainObject(raw)) return null;
  const groups = Array.isArray(raw.groups)
    ? raw.groups.map(normalizeQuotaGroup).filter(Boolean)
    : [];
  const fetchedAt = coerceNonNegInt(raw.fetchedAt, Date.now());
  return {
    fetchedAt,
    groups,
  };
}

function parseAgyUsageCliJson(rawOutput, nowMs = Date.now()) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
    throw new Error('agy -p /usage returned empty output');
  }
  const trimmed = rawOutput.trim();
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = lines[i].trim();
      if (!candidate.startsWith('{')) continue;
      try {
        const obj = JSON.parse(candidate);
        if (isPlainObject(obj) && (obj.command || obj.status)) {
          parsed = obj;
          break;
        }
      } catch {
        // continue scanning lines
      }
    }
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Failed to parse JSON output from agy -p /usage');
  }
  if (typeof parsed.status === 'string' && parsed.status.toUpperCase() !== 'SUCCESS') {
    const detail = redactSensitiveText(coerceString(parsed.error || parsed.response, parsed.status), {
      maxChars: 240,
    });
    throw new Error(`agy -p /usage failed: ${detail}`);
  }
  const groups = parsed.command?.data?.groups;
  if (!Array.isArray(groups)) {
    throw new Error('agy -p /usage response missing command.data.groups');
  }
  return normalizeAccountQuota({
    fetchedAt: nowMs,
    groups,
  });
}

/* ------------------------------------------------------------------ */
/* Tool Summary, Full Command, Diff, and Locations Extraction         */
/* ------------------------------------------------------------------ */

function extractToolLocations(locations) {
  if (!Array.isArray(locations)) return [];
  const out = [];
  const seen = new Set();
  for (const item of locations) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    const normalized = normalizeDisplayPath(rawPath);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function normalizeDiffWithMeta(raw, explicitTruncated = false) {
  if (!isPlainObject(raw)) return { diff: undefined, truncated: false };
  const diffPath = normalizeDisplayPath(coerceString(raw.path, ''));
  const diff = { path: diffPath };
  let truncated = Boolean(explicitTruncated || raw.truncated === true);

  if (typeof raw.oldText === 'string') {
    const redactedFull = redactSensitiveText(raw.oldText, { maxChars: Infinity });
    if (redactedFull.length > MAX_DIFF_TEXT_CHARS) {
      truncated = true;
      diff.oldText = redactedFull.slice(0, MAX_DIFF_TEXT_CHARS - 1) + '…';
    } else {
      diff.oldText = redactedFull;
    }
  }
  if (typeof raw.newText === 'string') {
    const redactedFull = redactSensitiveText(raw.newText, { maxChars: Infinity });
    if (redactedFull.length > MAX_DIFF_TEXT_CHARS) {
      truncated = true;
      diff.newText = redactedFull.slice(0, MAX_DIFF_TEXT_CHARS - 1) + '…';
    } else {
      diff.newText = redactedFull;
    }
  }
  return { diff, truncated };
}

function extractToolDiff(content) {
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'diff') {
      return normalizeDiffWithMeta(item).diff;
    }
  }
  return undefined;
}

function extractToolDiffInfo(content) {
  if (!Array.isArray(content)) return { diff: undefined, diffTruncated: false };
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'diff') {
      const { diff, truncated } = normalizeDiffWithMeta(item);
      return { diff, diffTruncated: truncated };
    }
  }
  return { diff: undefined, diffTruncated: false };
}

/**
 * Extract the COMPLETE, untruncated (but redacted) command string for execute-class
 * tool approval cards so users can always inspect the full command before approving.
 * Falls back to `rawInput` when `args` is empty (`{}`), and supports string `rawInput`.
 */
function extractFullCommand(kind, args, rawInput) {
  const candidates = [args, rawInput].filter(isPlainObject);
  const cmdKeys = ['CommandLine', 'command', 'cmd', 'script'];
  for (const obj of candidates) {
    for (const key of cmdKeys) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        return redactSensitiveText(obj[key].trim(), { maxChars: Infinity });
      }
    }
  }
  if (kind === 'execute') {
    for (const raw of [args, rawInput]) {
      if (typeof raw === 'string' && raw.trim()) {
        return redactSensitiveText(raw.trim(), { maxChars: Infinity });
      }
    }
    for (const obj of candidates) {
      try {
        const json = JSON.stringify(obj);
        if (json && json !== '{}') {
          return redactSensitiveText(json, { maxChars: Infinity });
        }
      } catch {
        // ignore
      }
    }
  }
  return '';
}

function summarizeToolArgs(name, args, rawInput) {
  const obj = isPlainObject(args) ? args : isPlainObject(rawInput) ? rawInput : null;
  if (!obj) {
    if (typeof args === 'string' && args.trim()) {
      return redactSensitiveText(args.trim(), { maxChars: 240 });
    }
    return '';
  }
  const preferredKeys = [
    'CommandLine',
    'command',
    'Path',
    'path',
    'file_path',
    'TargetFile',
    'DirectoryPath',
    'Query',
    'query',
    'Url',
    'url',
    'toolSummary',
    'description',
  ];
  for (const key of preferredKeys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      const display =
        key.toLowerCase().includes('path') || key === 'TargetFile'
          ? normalizeDisplayPath(val.trim(), { maxChars: 220 })
          : redactSensitiveText(val.trim().replace(/\s+/g, ' '), { maxChars: 220 });
      return display;
    }
  }
  try {
    const json = JSON.stringify(obj);
    if (!json || json === '{}') return '';
    return redactSensitiveText(json, { maxChars: 240 });
  } catch {
    return '';
  }
}

function summarizeToolOutput(rawOutput, content) {
  if (typeof rawOutput === 'string' && rawOutput.trim()) {
    return redactSensitiveText(rawOutput.trim(), { maxChars: 360 });
  }
  if (isPlainObject(rawOutput)) {
    if (typeof rawOutput.output === 'string' && rawOutput.output.trim()) {
      const exitSuffix =
        typeof rawOutput.exit_code === 'number' ? ` (exit ${rawOutput.exit_code})` : '';
      return redactSensitiveText(rawOutput.output.trim() + exitSuffix, { maxChars: 360 });
    }
    if (typeof rawOutput.error === 'string' && rawOutput.error.trim()) {
      return redactSensitiveText(rawOutput.error.trim(), { maxChars: 360 });
    }
    try {
      const json = JSON.stringify(rawOutput);
      if (json && json !== '{}') {
        return redactSensitiveText(json, { maxChars: 360 });
      }
    } catch {
      // ignore
    }
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const entry of content) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.type === 'text' && typeof entry.text === 'string' && entry.text.trim()) {
        parts.push(entry.text.trim());
      } else if (
        entry.type === 'content' &&
        entry.content &&
        entry.content.type === 'text' &&
        typeof entry.content.text === 'string' &&
        entry.content.text.trim()
      ) {
        parts.push(entry.content.text.trim());
      }
    }
    if (parts.length > 0) {
      return redactSensitiveText(parts.join('\n'), { maxChars: 360 });
    }
  }
  return '';
}

function formatToolProgressLine(tool) {
  const name = coerceString(tool?.name, 'tool').trim() || 'tool';
  const status = coerceString(tool?.status, 'in_progress');
  const detail =
    coerceString(tool?.title, '').trim() ||
    coerceString(tool?.argsSummary, '').trim() ||
    (Array.isArray(tool?.locations) && tool.locations[0] ? path.basename(tool.locations[0]) : '');
  const cleanDetail = detail
    ? redactSensitiveText(normalizeEmbeddedWindowsPaths(detail.replace(/[\r\n]+/g, ' ')), { maxChars: 140 })
    : '';
  return cleanDetail ? `[AGY Tool] ${name}: ${cleanDetail} (${status})` : `[AGY Tool] ${name} (${status})`;
}

/* ------------------------------------------------------------------ */
/* Snapshot Normalization                                             */
/* ------------------------------------------------------------------ */

function normalizeUsageSummary(raw) {
  if (!isPlainObject(raw)) return undefined;
  const inputTokens = coerceNonNegInt(raw.inputTokens, 0);
  const cacheReadTokens = coerceNonNegInt(raw.cacheReadTokens ?? raw.cachedReadTokens, 0);
  const cacheWriteTokens = coerceNonNegInt(raw.cacheWriteTokens ?? raw.cachedWriteTokens, 0);
  const outputTokens = coerceNonNegInt(raw.outputTokens, 0);
  const reasoningTokens = coerceNonNegInt(raw.reasoningTokens ?? raw.thoughtTokens, 0);
  const fallbackTotal = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const totalTokens = coerceNonNegInt(raw.totalTokens, fallbackTotal);
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

/**
 * Normalize a turn's cumulative ACP usage before reporting `type: 'usage'` to the DSH host.
 *
 * Multi-hop AGY tool loops sum billing tokens across every internal model step (e.g. 1.1M
 * cumulative input across 11 tool calls), whereas `usage_update` reports the real final
 * context-window occupancy (`contextUsed`, e.g. 60k). DSH / `dsh-context` derives context
 * window usage from the emitted message usage's prompt tokens, so when `contextUsed > 0`
 * and `inputTokens + cacheReadTokens + cacheWriteTokens > contextUsed`, scale those three
 * fields proportionally (via Largest Remainder Method so their sum equals `contextUsed`
 * exactly) and recompute `totalTokens = contextUsed + outputTokens`.
 *
 * Single-hop turns (`promptSum <= contextUsed`) or turns without `contextUsed` are returned
 * unchanged. Callers must keep full unscaled billing totals in `rec.usage` / `lastTurn.usage`.
 */
function normalizeHostUsageForContext(usage, contextUsed) {
  if (!isPlainObject(usage)) return null;
  const inputTokens = coerceNonNegInt(usage.inputTokens, 0);
  const cacheReadTokens = coerceNonNegInt(usage.cacheReadTokens ?? usage.cachedReadTokens, 0);
  const cacheWriteTokens = coerceNonNegInt(usage.cacheWriteTokens ?? usage.cachedWriteTokens, 0);
  const outputTokens = coerceNonNegInt(usage.outputTokens, 0);
  const reasoningTokens = coerceNonNegInt(usage.reasoningTokens ?? usage.thoughtTokens, 0);
  const promptSum = inputTokens + cacheReadTokens + cacheWriteTokens;
  const fallbackTotal = promptSum + outputTokens;
  const totalTokens = coerceNonNegInt(usage.totalTokens, fallbackTotal);

  const safeContextUsed =
    typeof contextUsed === 'number' && Number.isFinite(contextUsed) && contextUsed > 0
      ? Math.round(contextUsed)
      : 0;

  if (safeContextUsed <= 0 || promptSum <= safeContextUsed) {
    return {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
    };
  }

  const parts = [inputTokens, cacheReadTokens, cacheWriteTokens].map((raw, idx) => {
    const product = raw * safeContextUsed;
    const exact =
      product <= Number.MAX_SAFE_INTEGER
        ? product / promptSum
        : (raw / promptSum) * safeContextUsed;
    const floored = Math.floor(exact);
    return {
      idx,
      raw,
      floored,
      remainder: exact - floored,
    };
  });

  let remaining = safeContextUsed - parts.reduce((acc, p) => acc + p.floored, 0);
  const order = [...parts].sort((a, b) => {
    if (b.remainder !== a.remainder) return b.remainder - a.remainder;
    if (b.raw !== a.raw) return b.raw - a.raw;
    return a.idx - b.idx;
  });
  for (let i = 0; i < order.length && remaining > 0; i += 1) {
    if (order[i].raw > 0) {
      order[i].floored += 1;
      remaining -= 1;
    }
  }

  const scaledInput = parts[0].floored;
  const scaledCacheRead = parts[1].floored;
  const scaledCacheWrite = parts[2].floored;

  return {
    inputTokens: scaledInput,
    cacheReadTokens: scaledCacheRead,
    cacheWriteTokens: scaledCacheWrite,
    outputTokens,
    reasoningTokens,
    totalTokens: scaledInput + scaledCacheRead + scaledCacheWrite + outputTokens,
  };
}

function normalizeToolEntry(raw) {
  const statusRaw = coerceString(raw?.status, 'in_progress');
  const status = TOOL_STATUSES.includes(statusRaw) ? statusRaw : 'in_progress';
  const now = Date.now();
  const entry = {
    toolCallId: coerceString(raw?.toolCallId, ''),
    name: coerceString(raw?.name, 'tool'),
    title: redactSensitiveText(normalizeEmbeddedWindowsPaths(coerceString(raw?.title, '')), { maxChars: 200 }),
    kind: coerceString(raw?.kind, 'other'),
    status,
    argsSummary: redactSensitiveText(coerceString(raw?.argsSummary, ''), { maxChars: 240 }),
    outputSummary: redactSensitiveText(coerceString(raw?.outputSummary, ''), { maxChars: 360 }),
    startedAt: coerceNonNegInt(raw?.startedAt, now),
    updatedAt: coerceNonNegInt(raw?.updatedAt, now),
    turnIndex: coerceNonNegInt(raw?.turnIndex, 0),
  };
  const { diff, truncated } = normalizeDiffWithMeta(raw?.diff, raw?.diffTruncated === true);
  if (diff) entry.diff = diff;
  if (truncated) entry.diffTruncated = true;
  const locations = Array.isArray(raw?.locations)
    ? raw.locations.map((p) => normalizeDisplayPath(p)).filter(Boolean)
    : [];
  if (locations.length > 0) entry.locations = locations;
  return entry;
}

function normalizePermissionOption(raw) {
  return {
    optionId: coerceString(raw?.optionId, ''),
    name: redactSensitiveText(coerceString(raw?.name, coerceString(raw?.optionId, '')), { maxChars: 80 }),
    kind: coerceString(raw?.kind, ''),
  };
}

function normalizePermissionEntry(raw) {
  const entry = {
    requestId: coerceString(raw?.requestId, ''),
    sessionId: coerceString(raw?.sessionId, ''),
    acpSessionId: coerceString(raw?.acpSessionId, ''),
    toolCallId: coerceString(raw?.toolCallId, ''),
    name: coerceString(raw?.name, 'tool'),
    title: redactSensitiveText(normalizeEmbeddedWindowsPaths(coerceString(raw?.title, '')), { maxChars: 200 }),
    kind: coerceString(raw?.kind, 'other'),
    argsSummary: redactSensitiveText(coerceString(raw?.argsSummary, ''), { maxChars: 240 }),
    options: Array.isArray(raw?.options)
      ? raw.options.map(normalizePermissionOption).filter((o) => o.optionId)
      : [],
    createdAt: coerceNonNegInt(raw?.createdAt, Date.now()),
  };
  if (typeof raw?.fullCommand === 'string' && raw.fullCommand.trim()) {
    entry.fullCommand = redactSensitiveText(raw.fullCommand.trim(), { maxChars: Infinity });
  }
  const { diff, truncated } = normalizeDiffWithMeta(raw?.diff, raw?.diffTruncated === true);
  if (diff) entry.diff = diff;
  if (truncated) entry.diffTruncated = true;
  const locations = Array.isArray(raw?.locations)
    ? raw.locations.map((p) => normalizeDisplayPath(p)).filter(Boolean)
    : [];
  if (locations.length > 0) entry.locations = locations;
  return entry;
}

function normalizeLastTurn(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {
    turnIndex: coerceNonNegInt(raw.turnIndex, 0),
    startedAt: coerceNonNegInt(raw.startedAt, 0),
    status: coerceString(raw.status, 'idle'),
    toolCount: coerceNonNegInt(raw.toolCount, 0),
    deniedCount: coerceNonNegInt(raw.deniedCount, 0),
  };
  if (Number.isSafeInteger(raw.completedAt) && raw.completedAt >= 0) {
    out.completedAt = raw.completedAt;
  }
  if (Number.isSafeInteger(raw.durationMs) && raw.durationMs >= 0) {
    out.durationMs = raw.durationMs;
  }
  if (typeof raw.modelId === 'string' && raw.modelId.trim()) {
    out.modelId = raw.modelId.trim();
  }
  const usage = normalizeUsageSummary(raw.usage);
  if (usage) {
    out.usage = usage;
  }
  return out;
}

function normalizeSessionSnapshot(raw) {
  const rawPhase = coerceString(raw?.phase, 'idle');
  const phase = ACP_PHASES.includes(rawPhase) ? rawPhase : 'idle';
  const rawTools = Array.isArray(raw?.tools) ? raw.tools : [];
  const boundedTools =
    rawTools.length > MAX_TOOLS_PER_SESSION
      ? rawTools.slice(rawTools.length - MAX_TOOLS_PER_SESSION)
      : rawTools;
  const rawPerms = Array.isArray(raw?.pendingPermissions) ? raw.pendingPermissions : [];
  const lastErrorRaw = coerceNullableString(raw?.lastError);
  const usageRaw = isPlainObject(raw?.usage) ? raw.usage : {};

  const totalInput = coerceNonNegInt(usageRaw.totalInput, 0);
  const cacheRead = coerceNonNegInt(usageRaw.cacheRead, 0);
  const cacheWrite = coerceNonNegInt(usageRaw.cacheWrite, 0);
  const totalOutput = coerceNonNegInt(usageRaw.totalOutput, 0);
  const thinking = coerceNonNegInt(usageRaw.thinking, 0);
  const fallbackTotal = totalInput + cacheRead + cacheWrite + totalOutput;
  const totalTokens = coerceNonNegInt(usageRaw.totalTokens, fallbackTotal);
  const totalDurationMs = coerceNonNegInt(usageRaw.totalDurationMs, 0);
  const contextUsed = coerceNonNegInt(usageRaw.contextUsed, 0);
  const contextSize = coerceNonNegInt(usageRaw.contextSize, 0);

  return {
    sessionId: coerceString(raw?.sessionId, ''),
    acpSessionId: coerceNullableString(raw?.acpSessionId),
    active: Boolean(raw?.active),
    running: Boolean(raw?.running),
    contextReset: Boolean(raw?.contextReset),
    phase,
    modelId: coerceNullableString(raw?.modelId),
    modeId: coerceNullableString(raw?.modeId),
    lastError: lastErrorRaw ? redactSensitiveText(lastErrorRaw, { maxChars: 400 }) : null,
    tools: boundedTools.map(normalizeToolEntry),
    pendingPermissions: rawPerms.map(normalizePermissionEntry),
    lastTurn: normalizeLastTurn(raw?.lastTurn),
    usage: {
      turns: coerceNonNegInt(usageRaw.turns, 0),
      totalInput,
      cacheRead,
      cacheWrite,
      totalOutput,
      thinking,
      totalTokens,
      totalDurationMs,
      contextUsed,
      contextSize,
    },
  };
}

function createEmptySessionSnapshot(sessionId, overrides = {}) {
  return normalizeSessionSnapshot({
    sessionId: coerceString(sessionId, ''),
    acpSessionId: null,
    active: false,
    running: false,
    contextReset: false,
    phase: 'idle',
    modelId: null,
    modeId: null,
    lastError: null,
    tools: [],
    pendingPermissions: [],
    lastTurn: null,
    usage: {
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
    },
    ...overrides,
  });
}

/* ------------------------------------------------------------------ */
/* Typert Codecs & Descriptors                                        */
/* ------------------------------------------------------------------ */

function invalidProtocol(method, direction, detail = '') {
  const suffix = detail ? `: ${detail}` : '';
  throw new TypeError(`${TYPERT_SERVICE_NAME}: invalid ${method} ${direction}${suffix}`);
}

function parseSessionIdRequest(method, value) {
  if (!isPlainObject(value) || !isValidSessionId(value.sessionId)) {
    invalidProtocol(method, 'request', 'expected { sessionId }');
  }
  return { sessionId: value.sessionId };
}

function parseRespondPermissionRequest(value) {
  if (!isPlainObject(value) || !isValidRequestId(value.requestId)) {
    invalidProtocol('respondPermission', 'request', 'expected { requestId }');
  }
  const out = { requestId: value.requestId };
  if (typeof value.optionId === 'string' && value.optionId.trim()) {
    out.optionId = value.optionId.trim();
  }
  if (typeof value.cancelled === 'boolean') {
    out.cancelled = value.cancelled;
  }
  return out;
}

function parseListAcpModelsRequest(value) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    invalidProtocol('listAcpModels', 'request', 'expected object');
  }
  return typeof value.probe === 'boolean' ? { probe: value.probe } : {};
}

function parseGetAccountQuotaRequest(value) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    invalidProtocol('getAccountQuota', 'request', 'expected object');
  }
  return typeof value.force === 'boolean' ? { force: value.force } : {};
}

function parseActionResult(method, value) {
  if (!isPlainObject(value) || typeof value.ok !== 'boolean') {
    invalidProtocol(method, 'result', 'expected { ok: boolean }');
  }
  const out = { ok: value.ok };
  if (typeof value.error === 'string' && value.error) {
    out.error = redactSensitiveText(value.error, { maxChars: 400 });
  }
  return out;
}

function parseListAcpModelsResult(value) {
  if (!isPlainObject(value) || !Array.isArray(value.models)) {
    invalidProtocol('listAcpModels', 'result', 'expected { models: [] }');
  }
  const out = {
    models: value.models.map(normalizeModelEntry).filter(Boolean),
  };
  if (typeof value.error === 'string' && value.error) {
    out.error = redactSensitiveText(value.error, { maxChars: 400 });
  }
  return out;
}

function parseGetAccountQuotaResult(value) {
  if (!isPlainObject(value)) {
    invalidProtocol('getAccountQuota', 'result', 'expected object');
  }
  const quota = value.quota === null || value.quota === undefined ? null : normalizeAccountQuota(value.quota);
  if (value.quota !== null && value.quota !== undefined && !quota) {
    invalidProtocol('getAccountQuota', 'result', 'invalid quota payload');
  }
  const out = { quota };
  if (typeof value.cached === 'boolean') out.cached = value.cached;
  if (typeof value.error === 'string' && value.error) {
    out.error = redactSensitiveText(value.error, { maxChars: 400 });
  }
  return out;
}

function parseSnapshotResult(method, value) {
  if (!isPlainObject(value) || typeof value.sessionId !== 'string') {
    invalidProtocol(method, 'result', 'invalid AcpSessionSnapshot');
  }
  return normalizeSessionSnapshot(value);
}

function parseAcpRequest(method, value) {
  switch (method) {
    case 'getSessionSnapshot':
    case 'watchSession':
    case 'cancelTurn':
      return parseSessionIdRequest(method, value);
    case 'respondPermission':
      return parseRespondPermissionRequest(value);
    case 'listAcpModels':
      return parseListAcpModelsRequest(value);
    case 'getAccountQuota':
      return parseGetAccountQuotaRequest(value);
    default:
      invalidProtocol(method, 'request', 'unknown method');
  }
}

function parseAcpResult(method, value) {
  switch (method) {
    case 'getSessionSnapshot':
    case 'watchSession':
      return parseSnapshotResult(method, value);
    case 'respondPermission':
    case 'cancelTurn':
      return parseActionResult(method, value);
    case 'listAcpModels':
      return parseListAcpModelsResult(value);
    case 'getAccountQuota':
      return parseGetAccountQuotaResult(value);
    default:
      invalidProtocol(method, 'result', 'unknown method');
  }
}

function acpCodec(method, direction) {
  const isReq = direction === 'request';
  const schema = {
    parse: (value) => (isReq ? parseAcpRequest(method, value) : parseAcpResult(method, value)),
  };
  return {
    mode: 'strict',
    typeSymbol: `${TYPERT_PACKAGE}/${method}${isReq ? 'Request' : 'Result'}`,
    schema,
    create: () => schema,
  };
}

function acpInvocation(method) {
  if (!ACP_METHODS.includes(method)) {
    invalidProtocol(method, 'descriptor', 'unknown method');
  }
  const isStream = method === 'watchSession';
  return {
    id: `${TYPERT_PACKAGE}#${TYPERT_SERVICE_NAME}/${method}`,
    service: TYPERT_SERVICE_NAME,
    namespace: TYPERT_SERVICE_NAME,
    method,
    ...(isStream
      ? {
          mode: 'stream',
          cancellation: { parameter: 'signal' },
        }
      : {}),
    invocation: { kind: 'direct' },
    parameters: [
      {
        name: 'request',
        wire: 'request',
        source: 'json',
        codec: acpCodec(method, 'request'),
      },
    ],
    result: acpCodec(method, 'result'),
  };
}

const ACP_REMOTE = Object.freeze({
  package: TYPERT_PACKAGE,
  descriptors: Object.freeze(ACP_METHODS.map(acpInvocation)),
});

module.exports = {
  PLUGIN_ID,
  PACKAGE_NAME,
  PROVIDER_ID,
  PROVIDER_NAME,
  SERVICE_NAME,
  TYPERT_SERVICE_NAME,
  TYPERT_PACKAGE,
  SETTINGS_ID,
  SETTINGS_NS,
  RESOURCE_PROTOCOL,
  RESOURCE_PREFIX,
  PANE_ID,
  ACP_MODES,
  READ_ONLY_TOOL_KINDS,
  MAX_READ_ONLY_MCP_TOOLS,
  ACP_PHASES,
  TOOL_STATUSES,
  MAX_TOOLS_PER_SESSION,
  MAX_DIFF_TEXT_CHARS,
  QUOTA_CACHE_TTL_MS,
  ACP_METHODS,
  ACP_CONFIG_DEFAULTS,
  MODEL_ALIASES,
  DEFAULT_KNOWN_MODELS,
  ACP_REMOTE,
  redactSensitiveText,
  normalizeDisplayPath,
  normalizeEmbeddedWindowsPaths,
  isPlainObject,
  isValidSessionId,
  isValidRequestId,
  readConfigValue,
  isReadOnlyToolKind,
  normalizeReadOnlyMcpTools,
  normalizeAcpConfig,
  buildAcpResourceUri,
  parseAcpResourceUri,
  parseModelMetadata,
  normalizeModelEntry,
  normalizeQuotaBucket,
  normalizeQuotaGroup,
  normalizeAccountQuota,
  parseAgyUsageCliJson,
  extractToolLocations,
  extractToolDiff,
  extractToolDiffInfo,
  extractFullCommand,
  summarizeToolArgs,
  summarizeToolOutput,
  formatToolProgressLine,
  normalizeUsageSummary,
  normalizeHostUsageForContext,
  normalizeToolEntry,
  normalizePermissionEntry,
  normalizeLastTurn,
  normalizeSessionSnapshot,
  createEmptySessionSnapshot,
  parseAcpRequest,
  parseAcpResult,
  acpCodec,
  acpInvocation,
};
