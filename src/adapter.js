'use strict';

/**
 * Route A `dsh-llm` adapter (`AgyAcpAdapter`) for provider `'agy-acp'`.
 *
 * Antigravity ToS Section 6 & Security Guardrails:
 * 1. NEVER forwards DSH `options.system`, `options.tools`, `options.toolHistory`,
 *    or ANY non-user / harness-injected message.
 * 2. Strict current-turn boundary: stops backward scan immediately on `assistant`
 *    or `tool` role; when any message carries `source`, accepts ONLY explicit
 *    `source.kind === 'user'`; strips cross-block, nested, and unclosed
 *    `<system-reminder>` blocks and `Current runtime context...` sections.
 * 3. NEVER reads local disk directly for image attachments (`fs.readFileSync` is
 *    forbidden); uses ONLY DSH's authorized `attachments.readImageRequest(...)`
 *    (or validated inline base64 within 1 MiB) and degrades to text on failure.
 * 4. Strict 3-state fail-closed Plan mode detection aligned with `dsh-agy-swarm`.
 * 5. Auxiliary DSH calls (`options.purpose`): NEVER launch an AGY turn; only
 *    `/title/i` purposes return a cached `session_info_update.title`.
 */

const path = require('node:path');
const runtime = require('../runtime.js');
const {
  PROVIDER_ID,
  PROVIDER_NAME,
  redactSensitiveText,
} = require('./protocol.js');

const DEFAULT_CONTEXT_WINDOW = 1048576;
const DEFAULT_MAX_TOKENS = 65536;
const MAX_IMAGE_BYTES = 1024 * 1024;
const IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/i;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const CONTEXT_RESET_NOTICE =
  '[AGY] Previous ACP session could not be resumed; started a fresh session.';

const REMINDER_TAG_RE = /<\/?system-reminder\s*>/gi;
const RUNTIME_CONTEXT_RE =
  /Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\.[\s\S]*$/gi;

function createLlmError(message, code = 'PROVIDER_ERROR', cause = undefined) {
  const dshLlm = runtime.loadDshLlm();
  if (dshLlm && typeof dshLlm.LlmError === 'function') {
    try {
      return new dshLlm.LlmError(message, code, cause ? { cause } : undefined);
    } catch {
      // Fall through if host rejects non-builtin failure code
    }
  }
  const err = new Error(message, cause ? { cause } : undefined);
  err.name = 'LlmError';
  err.code = code;
  err.failure = Object.freeze({ message, code });
  return err;
}

function getBaseAdapterClass() {
  const dshLlm = runtime.loadDshLlm();
  if (dshLlm && typeof dshLlm.LlmAdapter === 'function') {
    return dshLlm.LlmAdapter;
  }
  return class LlmAdapterFallback {};
}

/**
 * Strict whitelist for genuine user messages.
 * When `requireExplicitSource` is true (real DSH host history where messages carry
 * `source` metadata), ONLY explicit `source.kind === 'user'` is accepted.
 */
function isGenuineUserMessage(msg, requireExplicitSource = false, acceptMessage = null) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role !== 'user') return false;
  if (msg.source && typeof msg.source === 'object') {
    if (msg.source.kind === 'user') return true;
    if (typeof acceptMessage === 'function') {
      try {
        return acceptMessage(msg) === true;
      } catch {
        return false;
      }
    }
    return false;
  }
  if (requireExplicitSource) return false;
  return msg.source === undefined || msg.source === null;
}

/**
 * Strip `<system-reminder>...</system-reminder>` across text blocks while
 * tracking nesting depth and unclosed tags (an unclosed tag discards all
 * subsequent text through the end of the message).
 */
function stripSystemRemindersStateful(raw, state = { depth: 0 }) {
  if (typeof raw !== 'string' || !raw) return '';
  let out = '';
  let lastIndex = 0;
  REMINDER_TAG_RE.lastIndex = 0;
  let match;
  while ((match = REMINDER_TAG_RE.exec(raw)) !== null) {
    if (state.depth === 0 && match.index > lastIndex) {
      out += raw.slice(lastIndex, match.index);
    }
    const isClosing = match[0].startsWith('</');
    if (isClosing) {
      if (state.depth > 0) state.depth -= 1;
    } else {
      state.depth += 1;
    }
    lastIndex = REMINDER_TAG_RE.lastIndex;
  }
  if (state.depth === 0 && lastIndex < raw.length) {
    out += raw.slice(lastIndex);
  }
  return out.replace(RUNTIME_CONTEXT_RE, '').trim();
}

function sanitizeUserText(raw) {
  return stripSystemRemindersStateful(raw, { depth: 0 });
}

function safeGetService(target, name) {
  if (!target || typeof target !== 'object') return undefined;
  if (typeof target.get === 'function') {
    return target.get(name);
  }
  return target[name];
}

/**
 * Strict 3-state fail-closed Plan mode detection aligned with `dsh-agy-swarm`.
 * - Reads `planMode` service first (`agent?.ctx`, then `ctx`).
 * - When `planMode` service is absent (`null` / `undefined`, e.g. DSH desktop
 *   where `@deepseek-ai/dsh-plan-mode` runs inside an isolated preset group),
 *   falls back to host-plane `sessionProjections.snapshot(agent.session, ['plan'])`
 *   (checking `agent?.ctx`, then `ctx`).
 * - Both `planMode` and `sessionProjections` absent (or `plan` key not registered
 *   in `snapshot.values`, e.g. minimal preset / unit test mocks): explicitly not
 *   in Plan (`false`).
 * - Service or projection returns explicit `true` / `{ active|pending|selected|enabled: true }` /
 *   `{ mode: 'plan' }`: `true`.
 * - Service or projection returns explicit `false` / object with recognized non-plan state
 *   (e.g. `{ active: false, pending: false }`): `false`.
 * - Service access throws, method/`snapshot` throws, or returns unrecognized / null /
 *   undefined / non-boolean dirty shape: **fail-closed `true`** (force `plan` mode).
 */
function readHostPlanMode(ctx, agent) {
  const KNOWN_NON_PLAN_MODES = new Set(['default', 'normal', 'off', 'inactive', 'auto', 'accept-edits']);

  const interpretState = (state) => {
    if (state === true) return true;
    if (state === false) return false;
    if (state && typeof state === 'object' && !Array.isArray(state)) {
      const boolKeys = ['active', 'pending', 'selected', 'enabled'];
      let sawRecognized = false;
      for (const k of boolKeys) {
        if (k in state) {
          sawRecognized = true;
          if (state[k] === true) return true;
          // Any non-false value (including `{ active: undefined }`) fails closed to plan
          if (state[k] !== false) return true;
        }
      }
      if ('mode' in state) {
        sawRecognized = true;
        if (typeof state.mode !== 'string') return true;
        const lower = state.mode.trim().toLowerCase();
        if (!KNOWN_NON_PLAN_MODES.has(lower)) return true;
      }
      return sawRecognized ? false : true;
    }
    // null / undefined / unknown primitive -> fail-closed
    return true;
  };

  let svc;
  try {
    svc = safeGetService(agent?.ctx, 'planMode');
    if (svc === undefined) {
      svc = safeGetService(ctx, 'planMode');
    }
  } catch {
    return true;
  }

  if (svc !== null && svc !== undefined) {
    if (typeof svc !== 'object') return true;
    try {
      if (typeof svc.get === 'function') {
        return interpretState(svc.get(agent));
      }
      if (typeof svc.selectedActive === 'function' && agent?.session) {
        return interpretState(svc.selectedActive(agent.session));
      }
      if (typeof svc.loggedActive === 'function' && agent?.session) {
        return interpretState(svc.loggedActive(agent.session));
      }
      if (typeof svc.isActive === 'function' && agent?.session) {
        return interpretState(svc.isActive(agent.session));
      }
      // Service exists but exposes no recognized API -> fail-closed
      return true;
    } catch {
      return true;
    }
  }

  // Fallback for DSH desktop where `planMode` is isolated inside an agent preset group
  // while `@deepseek-ai/dsh-plan-mode` registers the `'plan'` projection on host-plane
  // `sessionProjections`.
  let projSvc;
  try {
    projSvc = safeGetService(agent?.ctx, 'sessionProjections');
    if (projSvc === undefined) {
      projSvc = safeGetService(ctx, 'sessionProjections');
    }
  } catch {
    return true;
  }
  if (projSvc === null || projSvc === undefined) return false;
  if (typeof projSvc !== 'object') return true;
  if (!agent?.session) return false;
  if (typeof projSvc.snapshot !== 'function') return true;

  try {
    const snap = projSvc.snapshot(agent.session, ['plan']);
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return true;
    const values = snap.values;
    if (!values || typeof values !== 'object' || Array.isArray(values)) return true;
    if (!Object.hasOwn(values, 'plan')) return false;
    return interpretState(values.plan);
  } catch {
    return true;
  }
}

/**
 * Synchronously resolve `cwd` and `planMode` from DSH services for `sessionId`.
 */
function resolveSessionHostContext(ctx, sessionId) {
  let agentsSvc;
  try {
    agentsSvc = safeGetService(ctx, 'agents');
  } catch {
    agentsSvc = undefined;
  }
  let agent = null;
  if (sessionId && typeof agentsSvc?.get === 'function') {
    try {
      agent = agentsSvc.get(sessionId) || null;
    } catch {
      agent = null;
    }
  }
  if (!agent && typeof agentsSvc?.currentInitiator === 'function') {
    try {
      const initiator = agentsSvc.currentInitiator();
      if (initiator && (!sessionId || initiator.id === sessionId || initiator.session?.id === sessionId)) {
        agent = initiator;
      }
    } catch {
      // ignore
    }
  }

  let cwd = '';
  let wd;
  try {
    wd = safeGetService(agent?.ctx, 'workingDirectory');
    if (wd === undefined) wd = safeGetService(ctx, 'workingDirectory');
  } catch {
    wd = undefined;
  }
  if (agent?.session && typeof wd?.get === 'function') {
    try {
      const resolved = wd.get(agent.session);
      if (typeof resolved === 'string' && resolved.trim()) cwd = resolved.trim();
    } catch {
      // fall through
    }
  }
  if (!cwd && agent?.session?.header?.cwd && typeof agent.session.header.cwd === 'string') {
    cwd = agent.session.header.cwd.trim();
  }
  if (!cwd && typeof agent?.cwd === 'string' && agent.cwd.trim()) {
    cwd = agent.cwd.trim();
  }
  if (!cwd && typeof wd?.defaultDirectory === 'string' && wd.defaultDirectory.trim()) {
    cwd = wd.defaultDirectory.trim();
  }
  if (!cwd) {
    cwd = process.cwd();
  }

  const planMode = readHostPlanMode(ctx, agent);
  return { cwd, planMode, agent };
}

function buildImageRequestTarget(ref) {
  const w = ref?.width;
  const h = ref?.height;
  if (Number.isSafeInteger(w) && w > 0 && Number.isSafeInteger(h) && h > 0) {
    const scale = Math.min(1, 2048 / Math.max(w, h));
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
      maxBytes: MAX_IMAGE_BYTES,
    };
  }
  return { width: 2048, height: 2048, maxBytes: MAX_IMAGE_BYTES };
}

function isValidImageMime(mimeType) {
  return typeof mimeType === 'string' && IMAGE_MIME_RE.test(mimeType.trim());
}

/**
 * Authorized image resolution ONLY:
 * - Never reads local disk paths (`fs.readFileSync` is strictly forbidden).
 * - Uses DSH `attachments.readImageRequest(ref, target, signal)` and enforces
 *   image MIME + <= 1 MiB byte cap.
 * - Accepts validated inline base64 (`block.data` + `block.mimeType`) within 1 MiB.
 * - Degrades cleanly to placeholder text on rejection, missing service, or error.
 */
async function resolveImageBlockToAcp(block, ctx, signal) {
  if (!block || block.offloaded) {
    return { type: 'text', text: '[Image offloaded from this request by the host.]' };
  }

  const ref = block.attachment;
  const name = ref?.name || (ref?.path ? path.basename(ref.path) : block.name || 'image');

  // Inline base64 shape (validated strictly for MIME and <= 1 MiB)
  if (typeof block.data === 'string' && block.data.length > 0) {
    const cleanB64 = block.data.replace(/\s+/g, '');
    if (
      isValidImageMime(block.mimeType) &&
      cleanB64.length % 4 === 0 &&
      BASE64_RE.test(cleanB64)
    ) {
      const decoded = Buffer.from(cleanB64, 'base64');
      if (decoded.length > 0 && decoded.length <= MAX_IMAGE_BYTES) {
        return {
          type: 'image',
          data: cleanB64,
          mimeType: block.mimeType.trim(),
        };
      }
    }
    return { type: 'text', text: `[Attached image omitted (invalid or oversized): ${name}]` };
  }

  if (!ref || typeof ref !== 'object') {
    return { type: 'text', text: `[Attached image: ${name}]` };
  }

  let attachments;
  try {
    attachments = safeGetService(ctx, 'attachments');
  } catch {
    attachments = undefined;
  }
  if (attachments && typeof attachments.readImageRequest === 'function') {
    try {
      const target = buildImageRequestTarget(ref);
      const image = await attachments.readImageRequest(ref, target, signal);
      const mediaType = image?.mediaType || ref.mimeType || ref.mediaType || '';
      if (image && image.data && isValidImageMime(mediaType)) {
        const buf = Buffer.from(image.data);
        if (buf.length > 0 && buf.length <= MAX_IMAGE_BYTES) {
          return {
            type: 'image',
            data: buf.toString('base64'),
            mimeType: mediaType.trim(),
          };
        }
      }
    } catch {
      // Fall through to safe placeholder text (never read disk directly)
    }
  }

  return { type: 'text', text: `[Attached image: ${name}]` };
}

function resolveFileBlockToAcp(block, ctx) {
  const ref = block?.attachment;
  if (!ref) return null;
  let llm;
  try {
    llm = safeGetService(ctx, 'llm');
  } catch {
    llm = undefined;
  }
  if (typeof llm?.fileRequestText === 'function') {
    try {
      const formatted = llm.fileRequestText(ref);
      if (typeof formatted === 'string' && formatted.trim()) {
        return { type: 'text', text: formatted };
      }
    } catch {
      // fall through
    }
  }
  const label = ref.path || ref.name || 'file';
  return { type: 'text', text: `[Attached file: ${label}]` };
}

async function extractBlocksFromUserMessage(msg, ctx, signal) {
  const reminderState = { depth: 0 };
  const content = msg.content;
  if (typeof content === 'string') {
    const clean = stripSystemRemindersStateful(content, reminderState);
    return clean ? [{ type: 'text', text: clean }] : [];
  }
  if (!Array.isArray(content)) return [];

  const blocks = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      const clean = stripSystemRemindersStateful(part.text, reminderState);
      if (clean) blocks.push({ type: 'text', text: clean });
    } else if (reminderState.depth > 0) {
      // Never parse or forward image/file attachments located inside an open <system-reminder>
      continue;
    } else if (part.type === 'image') {
      const imgBlock = await resolveImageBlockToAcp(part, ctx, signal);
      if (imgBlock) blocks.push(imgBlock);
    } else if (part.type === 'file') {
      const fileBlock = resolveFileBlockToAcp(part, ctx);
      if (fileBlock) blocks.push(fileBlock);
    }
  }
  return blocks;
}

/**
 * Extract ONLY the latest genuine user turn from `options.messages`.
 * - Stops immediately upon hitting `role === 'assistant'` or `role === 'tool'`
 *   (NEVER crosses a turn boundary to replay a previous user instruction).
 * - If any message in `messages` has a `source` object, accepts ONLY explicit
 *   `source.kind === 'user'` (rejects untagged/harness messages).
 * - Stops immediately at the first matched genuine user message even if empty
 *   after `<system-reminder>` stripping.
 */
async function extractLatestUserPromptBlocks(messages, ctx, signal, { acceptMessage = null } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  const requireExplicitSource = messages.some(
    (m) => m && typeof m === 'object' && m.source && typeof m.source === 'object'
  );

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'assistant' || msg.role === 'tool') {
      return [];
    }
    if (!isGenuineUserMessage(msg, requireExplicitSource, acceptMessage)) continue;
    return extractBlocksFromUserMessage(msg, ctx, signal);
  }

  return [];
}

function mapStopReasonToFinishReason(stopReason, cancelled) {
  if (cancelled || stopReason === 'cancelled') {
    return {
      kind: 'aborted',
      failure: {
        message: 'Antigravity ACP turn cancelled',
        code: 'ABORTED',
      },
    };
  }
  if (stopReason === 'max_tokens') {
    return { kind: 'max-tokens' };
  }
  if (stopReason === 'refusal' || stopReason === 'max_turn_requests') {
    return {
      kind: 'error',
      failure: {
        message: `Antigravity ACP stopped: ${stopReason}`,
        code: stopReason === 'refusal' ? 'REFUSAL' : 'MAX_TURN_REQUESTS',
      },
    };
  }
  return { kind: 'stop' };
}

class AsyncEventQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }

  push(item) {
    if (this.closed) return;
    if (this.waiters.length > 0) {
      const resolve = this.waiters.shift();
      resolve({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const resolve = this.waiters.shift();
      resolve({ value: undefined, done: true });
    }
  }

  async next() {
    if (this.items.length > 0) {
      return { value: this.items.shift(), done: false };
    }
    if (this.closed) {
      return { value: undefined, done: true };
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

function toLlmModelInfo(entry) {
  return {
    provider: PROVIDER_ID,
    id: entry.id,
    name: entry.name || entry.id,
    description: 'Antigravity ACP (native AGY agent loop)',
    inputModalities: ['text', 'image'],
    badge: { text: 'ACP', tone: 'info' },
  };
}

function toLlmResolvedModelInfo(entry, requestedId) {
  return {
    provider: PROVIDER_ID,
    id: entry?.id || requestedId,
    name: entry?.name || requestedId,
    inputModalities: ['text', 'image'],
    context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
    defaultMaxTokens: DEFAULT_MAX_TOKENS,
  };
}

const BaseLlmAdapter = getBaseAdapterClass();

class AgyAcpAdapter extends BaseLlmAdapter {
  constructor(ctx, service) {
    super();
    this.ctx = ctx;
    this.service = service;
    this._preparingChatSessions = new Set();
  }

  _assertProvider(provider) {
    if (provider !== PROVIDER_ID) {
      throw createLlmError(`Unknown Antigravity ACP provider route: ${String(provider)}`, 'NO_ADAPTER');
    }
  }

  providerInfo(provider) {
    this._assertProvider(provider);
    return {
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
    };
  }

  providerRetryPolicy(provider) {
    this._assertProvider(provider);
    return undefined;
  }

  imageRequestPricing(provider, _model) {
    this._assertProvider(provider);
    return undefined;
  }

  imageRequestTarget(provider, _model, image) {
    this._assertProvider(provider);
    const width = Number.isFinite(image?.width) ? image.width : 2048;
    const height = Number.isFinite(image?.height) ? image.height : 2048;
    const rawBytes = Number.isFinite(image?.bytes) ? image.bytes : MAX_IMAGE_BYTES;
    return {
      width,
      height,
      maxBytes: Math.max(1, Math.min(rawBytes, MAX_IMAGE_BYTES)),
    };
  }

  async listModels(provider) {
    this._assertProvider(provider);
    return this.service.peekModels().map(toLlmModelInfo);
  }

  async resolveModel(provider, model, _signal) {
    this._assertProvider(provider);
    const normalized = this.service.normalizeModelSpec(model);
    if (!normalized.ok) {
      throw createLlmError(normalized.error || `Invalid model: ${String(model)}`, 'UNKNOWN_MODEL');
    }
    const found = this.service.peekModels().find((m) => m.id === normalized.modelId);
    return toLlmResolvedModelInfo(found, normalized.modelId);
  }

  async prepareCall(provider, model, signal) {
    this._assertProvider(provider);
    const resolved = await this.resolveModel(provider, model, signal);
    return {
      model: resolved,
      stream: (options) => this._streamPrepared(provider, resolved.id, options),
    };
  }

  async *stream(options) {
    if (!options || typeof options !== 'object') {
      throw createLlmError('AgyAcpAdapter.stream requires an options object.', 'INVALID_REQUEST');
    }
    const prepared = await this.prepareCall(options.provider, options.model, options.signal);
    yield* prepared.stream(options);
  }

  async *_streamPrepared(expectedProvider, resolvedModelId, options) {
    if (!options || typeof options !== 'object') {
      throw createLlmError('AgyAcpAdapter prepared stream requires an options object.', 'INVALID_REQUEST');
    }
    if (options.provider !== undefined && options.provider !== expectedProvider) {
      throw createLlmError(
        `Prepared call provider mismatch: expected ${expectedProvider}, got ${String(options.provider)}.`,
        'INVALID_PREPARED_CALL'
      );
    }
    if (options.model !== undefined) {
      const check = this.service.normalizeModelSpec(options.model);
      if (!check.ok || check.modelId !== resolvedModelId) {
        throw createLlmError(
          `Prepared call model mismatch: expected ${resolvedModelId}, got ${String(options.model)}.`,
          'INVALID_PREPARED_CALL'
        );
      }
    }

    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';

    // Auxiliary calls NEVER launch a full AGY turn.
    // Only `/title/i` purposes return the cached `session_info_update.title`; all other
    // auxiliary purposes return empty `stop`.
    if (options.purpose) {
      const isTitlePurpose = typeof options.purpose === 'string' && /title/i.test(options.purpose);
      const cachedTitle = isTitlePurpose && sessionId ? this.service.getSessionTitle(sessionId) : '';
      if (cachedTitle) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: cachedTitle };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: cachedTitle } };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    // Guard against same-session concurrent re-entry BEFORE resolving chat turn extensions
    // so a rejected duplicate turn can never revoke or delete an in-flight turn's grant/authFile.
    if (
      sessionId &&
      (this._preparingChatSessions.has(sessionId) ||
        (typeof this.service.hasActiveChatTurn === 'function' &&
          this.service.hasActiveChatTurn(sessionId)))
    ) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: `会话 "${sessionId}" 已有正在运行的 AGY ACP 轮次，请等待完成或先中断当前轮次。`,
            code: 'ACP_TURN_IN_PROGRESS',
          },
        },
      };
      return;
    }

    if (sessionId) this._preparingChatSessions.add(sessionId);
    let extensions = null;
    try {
      const { cwd, planMode, agent } = resolveSessionHostContext(this.ctx, sessionId);
      extensions =
        sessionId && typeof this.service.resolveChatTurnExtensions === 'function'
          ? await this.service.resolveChatTurnExtensions({
              sessionId,
              cwd,
              planMode,
              agent,
              modelId: resolvedModelId,
              messages: options.messages,
            })
          : null;

      let promptBlocks = [];
      promptBlocks = await extractLatestUserPromptBlocks(
        options.messages,
        this.ctx,
        options.signal,
        { acceptMessage: extensions?.acceptMessage || null }
      );
      if (promptBlocks.length === 0) {
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (Array.isArray(extensions?.promptPreambles) && extensions.promptPreambles.length > 0) {
        promptBlocks = [
          { type: 'text', text: extensions.promptPreambles.join('\n\n') },
          ...promptBlocks,
        ];
      }

      const queue = new AsyncEventQueue();
      const consumerAbort = new AbortController();
      const onExternalAbort = () => consumerAbort.abort(options.signal.reason);
      if (options.signal) {
        if (options.signal.aborted) {
          consumerAbort.abort(options.signal.reason);
        } else if (typeof options.signal.addEventListener === 'function') {
          options.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      let turnSettled = false;
      const turnPromise = this.service
        .runChatTurn({
          sessionId,
          cwd,
          modelId: resolvedModelId,
          planMode,
          prompt: promptBlocks,
          mcpServers: extensions?.mcpServers || [],
          autoApproveToolNames: extensions?.autoApproveToolNames || null,
          isolated: !sessionId,
          signal: consumerAbort.signal,
          onEvent: (ev) => queue.push(ev),
        })
        .then((result) => {
          turnSettled = true;
          queue.push({ type: '__done__', result });
          queue.close();
        })
        .catch((err) => {
          turnSettled = true;
          queue.push({ type: '__error__', error: err });
          queue.close();
        });

      let blockIndex = -1;
      let openBlockType = null;
      let openBlockBuffer = '';
      let emittedUsage = null;
      let finished = false;
      let sawVisibleText = false;

      const closeOpenBlock = () => {
        if (!openBlockType) return null;
        const chunk = {
          type: 'block-end',
          index: blockIndex,
          block: { type: openBlockType, text: openBlockBuffer },
        };
        openBlockType = null;
        openBlockBuffer = '';
        return chunk;
      };

      const appendReasoningLine = function* (line, { asListItem = false } = {}) {
        if (openBlockType !== 'reasoning') {
          const closing = closeOpenBlock();
          if (closing) yield closing;
          blockIndex += 1;
          openBlockType = 'reasoning';
          openBlockBuffer = '';
          yield { type: 'block-start', index: blockIndex, blockType: 'reasoning' };
        }
        const body = asListItem ? `- ${line}` : line;
        let prefix = '';
        if (openBlockBuffer.length > 0) {
          if (asListItem) {
            if (!openBlockBuffer.endsWith('\n')) {
              prefix = '\n\n';
            } else if (!/(?:^|\n)- [^\n]*\n$/.test(openBlockBuffer)) {
              prefix = '\n';
            }
          } else {
            prefix = openBlockBuffer.endsWith('\n') ? '' : '\n\n';
          }
        }
        const delta = `${prefix}${body}\n`;
        openBlockBuffer += delta;
        yield { type: 'reasoning-delta', index: blockIndex, text: delta };
      };

      try {
        while (true) {
          const { value: ev, done } = await queue.next();
          if (done) break;

          if (ev.type === 'context_reset') {
            yield* appendReasoningLine(CONTEXT_RESET_NOTICE);
            continue;
          }

          if (ev.type === 'thought') {
            if (openBlockType !== 'reasoning') {
              const closing = closeOpenBlock();
              if (closing) yield closing;
              blockIndex += 1;
              openBlockType = 'reasoning';
              openBlockBuffer = '';
              yield { type: 'block-start', index: blockIndex, blockType: 'reasoning' };
            }
            const sep =
              /(?:^|\n)- \[AGY Tool\][^\n]*\n$/.test(openBlockBuffer) && !ev.text.startsWith('\n')
                ? '\n'
                : '';
            const delta = `${sep}${ev.text}`;
            openBlockBuffer += delta;
            yield { type: 'reasoning-delta', index: blockIndex, text: delta };
            continue;
          }

          if (ev.type === 'tool_progress') {
            yield* appendReasoningLine(ev.line, { asListItem: true });
            continue;
          }

          if (ev.type === 'text') {
            if (openBlockType !== 'text') {
              const closing = closeOpenBlock();
              if (closing) yield closing;
              blockIndex += 1;
              openBlockType = 'text';
              openBlockBuffer = '';
              yield { type: 'block-start', index: blockIndex, blockType: 'text' };
            }
            if (ev.text && ev.text.trim()) sawVisibleText = true;
            openBlockBuffer += ev.text;
            yield { type: 'text-delta', index: blockIndex, text: ev.text };
            continue;
          }

          if (ev.type === 'usage' && ev.usage) {
            emittedUsage = ev.usage;
            continue;
          }

          if (ev.type === '__done__') {
            if (!sawVisibleText && !ev.result?.cancelled && ev.result?.deniedCount > 0) {
              const closing = closeOpenBlock();
              if (closing) yield closing;
              blockIndex += 1;
              openBlockType = 'text';
              const notice =
                ev.result?.mode === 'plan'
                  ? '本轮有工具调用因当前处于 Plan 模式被拦截，Antigravity 已中止后续回复。可在右侧栏查看工具详情，或关闭 Plan 模式后重试。'
                  : '本轮有工具调用因权限被拒绝或超时未执行，Antigravity 已中止后续回复。可在右侧栏查看工具详情后重试。';
              openBlockBuffer = notice;
              yield { type: 'block-start', index: blockIndex, blockType: 'text' };
              yield { type: 'text-delta', index: blockIndex, text: notice };
              sawVisibleText = true;
            }
            const closing = closeOpenBlock();
            if (closing) yield closing;
            if (emittedUsage) {
              yield {
                type: 'usage',
                usage: {
                  inputTokens: emittedUsage.inputTokens,
                  outputTokens: emittedUsage.outputTokens,
                  totalTokens: emittedUsage.totalTokens,
                  cacheReadTokens: emittedUsage.cacheReadTokens,
                  cacheWriteTokens: emittedUsage.cacheWriteTokens,
                  reasoningTokens: emittedUsage.reasoningTokens,
                },
              };
            }
            finished = true;
            yield {
              type: 'finish',
              reason: mapStopReasonToFinishReason(ev.result?.stopReason, ev.result?.cancelled),
            };
            break;
          }

          if (ev.type === '__error__') {
            const closing = closeOpenBlock();
            if (closing) yield closing;
            const err = ev.error;
            const isAbort =
              consumerAbort.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORTED';
            const cleanMsg = redactSensitiveText(err?.message || String(err), { maxChars: 400 });
            finished = true;
            if (isAbort) {
              yield {
                type: 'finish',
                reason: {
                  kind: 'aborted',
                  failure: {
                    message: cleanMsg || 'Antigravity ACP turn aborted',
                    code: 'ABORTED',
                  },
                },
              };
            } else {
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    message: cleanMsg || 'Antigravity ACP request failed',
                    code: typeof err?.code === 'string' && err.code ? err.code : 'TRANSPORT',
                  },
                },
              };
            }
            break;
          }
        }

        if (!finished) {
          const closing = closeOpenBlock();
          if (closing) yield closing;
          yield { type: 'finish', reason: { kind: 'stop' } };
        }
      } finally {
        if (!turnSettled) {
          consumerAbort.abort(new Error('Stream consumer closed'));
        }
        if (options.signal && typeof options.signal.removeEventListener === 'function') {
          options.signal.removeEventListener('abort', onExternalAbort);
        }
        await turnPromise.catch(() => {});
      }
    } finally {
      if (sessionId) this._preparingChatSessions.delete(sessionId);
      extensions?.dispose?.();
    }
  }
}

function createAgyAcpAdapter(ctx, service) {
  return new AgyAcpAdapter(ctx, service);
}

module.exports = {
  AgyAcpAdapter,
  createAgyAcpAdapter,
  extractLatestUserPromptBlocks,
  resolveSessionHostContext,
  readHostPlanMode,
  isGenuineUserMessage,
  sanitizeUserText,
  stripSystemRemindersStateful,
  mapStopReasonToFinishReason,
  CONTEXT_RESET_NOTICE,
  MAX_IMAGE_BYTES,
};
