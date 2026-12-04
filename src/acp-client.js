'use strict';

/**
 * JSON-RPC 2.0 over stdio (NDJSON) client for unmodified official `agy acp`.
 *
 * Hardening invariants:
 * - `windowsHide: true`, `stdio: ['pipe', 'pipe', 'pipe']`, `shell: false`
 * - Registers `child.stdin.on('error', ...)` BEFORE first write and routes all
 *   write/process/close errors through an idempotent per-(child, epoch) handler
 *   so an unhandled stream error can NEVER crash the DSH host process
 * - Caps unterminated stdout line buffer at 16 MiB and redacts stderr by full line
 * - Preserves exact wire type of server-originated JSON-RPC request `id`
 *   (string `"1"`, `"2"` on `session/request_permission`) and validates `procEpoch`
 * - Activity-based idle timeout on `session/prompt` (resets on `session/update`,
 *   pauses while awaiting interactive permission approval), marking locally
 *   aborted/timed-out prompts as `tainted: true` so callers quarantine the session
 * - Graceful `stdin.end()` shutdown (up to 1500ms) before tree kill (`taskkill /T /F`)
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { redactSensitiveText } = require('./protocol.js');

const DEFAULT_INIT_TIMEOUT_MS = 30000;
const DEFAULT_REQUEST_TIMEOUT_MS = 600000;
const CANCEL_GRACE_MS = 6000;
const DISPOSE_GRACE_MS = 1500;
const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_LINE_BUF_CHARS = 8192;
const MAX_STDERR_TAIL_LINES = 16;
const MAX_STDERR_TAIL_CHARS = 1500;

class AcpRpcError extends Error {
  constructor(message, code = -32000, data = undefined) {
    super(message || 'ACP JSON-RPC error');
    this.name = 'AcpRpcError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

function resolveAgyExecutable(configuredPath = '') {
  const configured = typeof configuredPath === 'string' ? configuredPath.trim() : '';
  if (configured) return configured;

  const envOverride = (process.env.AGY_EXECUTABLE || process.env.AGY_BIN || '').trim();
  if (envOverride) return envOverride;

  if (process.platform === 'win32') {
    const localAppData = (process.env.LOCALAPPDATA || '').trim();
    if (localAppData) {
      for (const name of ['agy.EXE', 'agy.exe']) {
        const candidate = path.join(localAppData, 'agy', 'bin', name);
        try {
          if (fs.existsSync(candidate)) return candidate;
        } catch {
          // ignore fs errors and fall through to PATH
        }
      }
    }
  }
  return 'agy';
}

function buildAgySpawnArgs(options = {}) {
  if (Array.isArray(options.spawnArgs)) {
    return options.spawnArgs.map(String);
  }
  const args = ['acp'];
  if (options.processPerSession === true) {
    args.push('--process-per-session');
  }
  const customAgent = typeof options.customAgent === 'string' ? options.customAgent.trim() : '';
  if (customAgent) {
    args.push('--agent', customAgent);
  }
  if (Array.isArray(options.extraArgs)) {
    for (const arg of options.extraArgs) {
      if (typeof arg === 'string' && arg.length > 0) args.push(arg);
    }
  }
  return args;
}

function forceKillProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  const pid = child.pid;
  if (process.platform === 'win32' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      });
      return;
    } catch {
      // fall through to child.kill()
    }
  }
  try {
    child.kill();
  } catch {
    // ignore
  }
}

class AcpClient {
  constructor(options = {}) {
    this.options = options;
    this.child = null;
    this.initialized = false;
    this.initResult = null;
    this.startingPromise = null;
    this.disposed = false;
    this.nextId = 1;
    this.stdoutBuffer = '';
    this.stderrLineBuffer = '';
    this.droppingLongStderrLine = false;
    this.stderrRedactedLines = [];
    this.closedChildren = new WeakSet();
    this.pendingRequests = new Map();
    this.updateListeners = new Set();
    this.sessionUpdateListeners = new Map();
    this.exitListeners = new Set();
    this.sessionIdleControllers = new Map();
    this.sessionPermissionDepth = new Map();
    this.permissionHandler =
      typeof options.onPermissionRequest === 'function' ? options.onPermissionRequest : null;
    this.requestTimeoutMs =
      Number.isFinite(options.requestTimeoutMs) && options.requestTimeoutMs > 0
        ? Math.round(options.requestTimeoutMs)
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this.initTimeoutMs =
      Number.isFinite(options.initTimeoutMs) && options.initTimeoutMs > 0
        ? Math.round(options.initTimeoutMs)
        : DEFAULT_INIT_TIMEOUT_MS;
    this.maxStdoutLineBytes =
      Number.isSafeInteger(options.maxStdoutLineBytes) && options.maxStdoutLineBytes > 0
        ? options.maxStdoutLineBytes
        : MAX_STDOUT_LINE_BYTES;
    this.clientInfo = {
      name: options.clientName || 'dsh-agy-acp',
      version: options.clientVersion || '0.2.1',
    };
    this.procEpoch = 0;
  }

  get generation() {
    return this.procEpoch;
  }

  get isAlive() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed && this.initialized);
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  setPermissionHandler(handler) {
    this.permissionHandler = typeof handler === 'function' ? handler : null;
  }

  onUpdate(listener) {
    if (typeof listener !== 'function') return () => {};
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  onSessionUpdate(acpSessionId, listener) {
    if (!acpSessionId || typeof listener !== 'function') return () => {};
    let set = this.sessionUpdateListeners.get(acpSessionId);
    if (!set) {
      set = new Set();
      this.sessionUpdateListeners.set(acpSessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.sessionUpdateListeners.get(acpSessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.sessionUpdateListeners.delete(acpSessionId);
    };
  }

  onExit(listener) {
    if (typeof listener !== 'function') return () => {};
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  async ensureReady() {
    if (this.disposed) {
      throw new Error('ACP client has been disposed');
    }
    if (this.isAlive) return this.initResult;
    if (this.startingPromise) return this.startingPromise;

    this.startingPromise = this._startAndInitialize().finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  _appendRedactedStderrLine(rawLine) {
    const clean = redactSensitiveText(rawLine, { maxChars: 360 }).trim();
    if (!clean) return;
    this.stderrRedactedLines.push(clean);
    if (this.stderrRedactedLines.length > MAX_STDERR_TAIL_LINES) {
      this.stderrRedactedLines.splice(0, this.stderrRedactedLines.length - MAX_STDERR_TAIL_LINES);
    }
    if (typeof this.options.onStderr === 'function') {
      try {
        this.options.onStderr(clean + '\n');
      } catch {
        // ignore logger failures
      }
    }
  }

  _handleStderrChunk(chunk) {
    let data = chunk;
    if (this.droppingLongStderrLine) {
      const nl = data.indexOf('\n');
      if (nl === -1) return;
      this.droppingLongStderrLine = false;
      data = data.slice(nl + 1);
      if (!data) return;
    }
    this.stderrLineBuffer += data;
    let idx = this.stderrLineBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = this.stderrLineBuffer.slice(0, idx).replace(/\r$/, '');
      this.stderrLineBuffer = this.stderrLineBuffer.slice(idx + 1);
      this._appendRedactedStderrLine(line);
      idx = this.stderrLineBuffer.indexOf('\n');
    }
    if (this.stderrLineBuffer.length > MAX_STDERR_LINE_BUF_CHARS) {
      this._appendRedactedStderrLine('[stderr line truncated]');
      this.stderrLineBuffer = '';
      this.droppingLongStderrLine = true;
    }
  }

  _getRedactedStderrTail() {
    if (this.stderrLineBuffer.trim()) {
      this._appendRedactedStderrLine(this.stderrLineBuffer);
      this.stderrLineBuffer = '';
    }
    const joined = this.stderrRedactedLines.join(' | ');
    return joined.length > MAX_STDERR_TAIL_CHARS
      ? joined.slice(-MAX_STDERR_TAIL_CHARS)
      : joined;
  }

  async _startAndInitialize() {
    const executable = resolveAgyExecutable(this.options.agyExecutable || this.options.executable);
    const args = buildAgySpawnArgs(this.options);
    const spawnEnv = this.options.env ? { ...process.env, ...this.options.env } : process.env;
    const spawnCwd = typeof this.options.cwd === 'string' && this.options.cwd ? this.options.cwd : undefined;

    this.stdoutBuffer = '';
    this.stderrLineBuffer = '';
    this.droppingLongStderrLine = false;
    this.stderrRedactedLines = [];
    this.procEpoch += 1;
    const myEpoch = this.procEpoch;

    const child = spawn(executable, args, {
      cwd: spawnCwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    this.child = child;
    this.initialized = false;
    this.initResult = null;

    // Register stdin error handler BEFORE any write can occur to prevent unhandled stream crash
    if (child.stdin) {
      child.stdin.on('error', (err) => {
        this._handleProcessClosed(null, null, err, child, myEpoch);
      });
    }

    let spawnError = null;
    const spawnPromise = new Promise((resolve, reject) => {
      const onSpawn = () => {
        child.off('error', onErr);
        resolve();
      };
      const onErr = (err) => {
        spawnError = err;
        child.off('spawn', onSpawn);
        reject(err);
      };
      child.once('spawn', onSpawn);
      child.once('error', onErr);
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (this.procEpoch !== myEpoch || this.child !== child) return;
      this._handleStdoutChunk(chunk, child, myEpoch);
    });
    child.stdout.on('error', (err) => {
      this._handleProcessClosed(null, null, err, child, myEpoch);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (this.procEpoch !== myEpoch || this.child !== child) return;
      this._handleStderrChunk(chunk);
    });
    child.stderr.on('error', () => {
      // non-fatal stderr read error
    });

    child.on('error', (err) => {
      spawnError = err;
      this._handleProcessClosed(null, null, err, child, myEpoch);
    });

    child.on('close', (code, signal) => {
      this._handleProcessClosed(code, signal, spawnError, child, myEpoch);
    });

    try {
      await spawnPromise;
    } catch (err) {
      this._handleProcessClosed(null, null, err, child, myEpoch);
      const hint =
        err && err.code === 'ENOENT'
          ? `未找到官方 agy 可执行文件 (${redactSensitiveText(executable, { maxChars: 160 })})，请在设置中配置 agyExecutable 或确认 agy 已加入 PATH。`
          : `启动 agy acp 失败: ${redactSensitiveText(err?.message || String(err), { maxChars: 240 })}`;
      const wrapped = new Error(hint, { cause: err });
      wrapped.code = err?.code || 'ACP_SPAWN_FAILED';
      throw wrapped;
    }

    try {
      const initResult = await this._sendRequest(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: this.clientInfo,
        },
        { timeoutMs: this.initTimeoutMs, allowUninitialized: true }
      );
      this.initialized = true;
      this.initResult = initResult || {};
      return this.initResult;
    } catch (err) {
      this._terminateChildGracefully(child);
      this._handleProcessClosed(child.exitCode, null, err, child, myEpoch);
      throw err;
    }
  }

  _handleStdoutChunk(chunk, child, epoch) {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (Buffer.byteLength(line, 'utf8') > this.maxStdoutLineBytes) {
        this._failOnStdoutOverflow(child, epoch);
        return;
      }
      const trimmed = line.trim();
      if (trimmed) {
        this._handleIncomingLine(trimmed);
      }
      if (this.procEpoch !== epoch || this.child !== child) return;
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
    if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > this.maxStdoutLineBytes) {
      this._failOnStdoutOverflow(child, epoch);
    }
  }

  _failOnStdoutOverflow(child, epoch) {
    const err = new Error(
      `ACP stdout frame exceeded maximum buffer size (${this.maxStdoutLineBytes} bytes)`
    );
    err.code = 'ACP_FRAME_TOO_LARGE';
    this.stdoutBuffer = '';
    this._terminateChildGracefully(child);
    this._handleProcessClosed(null, null, err, child, epoch);
  }

  _handleIncomingLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;
    const hasId = msg.id !== undefined && msg.id !== null;

    if (hasMethod && hasId) {
      this._handleServerRequest(msg);
      return;
    }
    if (hasMethod && !hasId) {
      this._handleServerNotification(msg);
      return;
    }
    if (!hasMethod && hasId) {
      this._handleServerResponse(msg);
    }
  }

  _handleServerResponse(msg) {
    const entry = this.pendingRequests.get(msg.id);
    if (!entry) return;
    this.pendingRequests.delete(msg.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.abortCleanup) entry.abortCleanup();

    if (msg.error) {
      const errMsg =
        typeof msg.error.message === 'string' && msg.error.message
          ? msg.error.message
          : 'ACP request failed';
      entry.reject(new AcpRpcError(errMsg, msg.error.code ?? -32000, msg.error.data));
      return;
    }
    entry.resolve(msg.result);
  }

  _touchSessionIdle(sessionId) {
    if (!sessionId) return;
    const controllers = this.sessionIdleControllers.get(sessionId);
    if (!controllers) return;
    for (const ctrl of controllers) {
      ctrl.touch();
    }
  }

  _pauseSessionIdle(sessionId) {
    if (!sessionId) return;
    const depth = (this.sessionPermissionDepth.get(sessionId) || 0) + 1;
    this.sessionPermissionDepth.set(sessionId, depth);
    const controllers = this.sessionIdleControllers.get(sessionId);
    if (!controllers) return;
    for (const ctrl of controllers) {
      ctrl.pause();
    }
  }

  _resumeSessionIdle(sessionId) {
    if (!sessionId) return;
    const depth = Math.max(0, (this.sessionPermissionDepth.get(sessionId) || 0) - 1);
    if (depth === 0) {
      this.sessionPermissionDepth.delete(sessionId);
      const controllers = this.sessionIdleControllers.get(sessionId);
      if (controllers) {
        for (const ctrl of controllers) {
          ctrl.resume();
        }
      }
    } else {
      this.sessionPermissionDepth.set(sessionId, depth);
    }
  }

  _handleServerNotification(msg) {
    if (msg.method !== 'session/update') return;
    const params = msg.params;
    if (!params || typeof params !== 'object') return;
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const update = params.update;
    if (!update || typeof update !== 'object') return;

    if (sessionId) {
      this._touchSessionIdle(sessionId);
      const listeners = this.sessionUpdateListeners.get(sessionId);
      if (listeners) {
        for (const listener of [...listeners]) {
          try {
            listener(update, params);
          } catch {
            // listener failures must not break protocol dispatch
          }
        }
      }
    }
    for (const listener of [...this.updateListeners]) {
      try {
        listener(params);
      } catch {
        // ignore
      }
    }
  }

  _handleServerRequest(msg) {
    const requestId = msg.id;
    const reqEpoch = this.procEpoch;
    if (msg.method === 'session/request_permission') {
      this._handlePermissionRequest(requestId, msg.params || {}, reqEpoch);
      return;
    }
    this._writeMessage(
      {
        jsonrpc: '2.0',
        id: requestId,
        error: {
          code: -32601,
          message: `Unsupported client RPC method: ${msg.method}`,
        },
      },
      reqEpoch
    );
  }

  async _handlePermissionRequest(requestId, params, reqEpoch) {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (!this.permissionHandler) {
      this._writeMessage(
        {
          jsonrpc: '2.0',
          id: requestId,
          result: { outcome: { outcome: 'cancelled' } },
        },
        reqEpoch
      );
      return;
    }
    this._pauseSessionIdle(sessionId);
    try {
      const decision = await this.permissionHandler(params, requestId, reqEpoch, this);
      const outcome = this._normalizePermissionOutcome(decision);
      this._writeMessage(
        {
          jsonrpc: '2.0',
          id: requestId,
          result: { outcome },
        },
        reqEpoch
      );
    } catch {
      this._writeMessage(
        {
          jsonrpc: '2.0',
          id: requestId,
          result: { outcome: { outcome: 'cancelled' } },
        },
        reqEpoch
      );
    } finally {
      this._resumeSessionIdle(sessionId);
    }
  }

  _normalizePermissionOutcome(decision) {
    if (decision && typeof decision === 'object') {
      if (decision.outcome === 'selected' && typeof decision.optionId === 'string' && decision.optionId) {
        return { outcome: 'selected', optionId: decision.optionId };
      }
      if (decision.outcome === 'cancelled' || decision.cancelled === true) {
        return { outcome: 'cancelled' };
      }
      if (typeof decision.optionId === 'string' && decision.optionId) {
        return { outcome: 'selected', optionId: decision.optionId };
      }
    }
    return { outcome: 'cancelled' };
  }

  _writeMessage(payload, expectedEpoch = undefined) {
    if (expectedEpoch !== undefined && expectedEpoch !== this.procEpoch) {
      return false;
    }
    const child = this.child;
    const epoch = this.procEpoch;
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(JSON.stringify(payload) + '\n', 'utf8');
      return true;
    } catch (err) {
      this._handleProcessClosed(null, null, err, child, epoch);
      return false;
    }
  }

  /**
   * Idempotent teardown scoped to `(expectedChild, expectedEpoch)`.
   * Safely collapses stdin error + process error + close without double-firing
   * or corrupting a freshly spawned next-generation child.
   */
  _handleProcessClosed(code, signal, spawnErr, expectedChild = this.child, expectedEpoch = this.procEpoch) {
    if (expectedChild) {
      if (this.closedChildren.has(expectedChild)) return;
      this.closedChildren.add(expectedChild);
    }
    if (expectedEpoch !== undefined && expectedEpoch !== this.procEpoch) return;
    if (expectedChild && this.child && this.child !== expectedChild) return;

    const hadChild = Boolean(this.child || expectedChild);
    this.child = null;
    this.initialized = false;
    this.initResult = null;
    this.stdoutBuffer = '';
    this.sessionIdleControllers.clear();
    this.sessionPermissionDepth.clear();

    const tail = this._getRedactedStderrTail();
    const detail = spawnErr?.message
      ? redactSensitiveText(spawnErr.message, { maxChars: 240 })
      : `agy acp process exited (code=${String(code)}, signal=${String(signal)})${tail ? `: ${tail}` : ''}`;

    const pending = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    for (const entry of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.abortCleanup) entry.abortCleanup();
      const err = new Error(detail);
      err.code = spawnErr?.code === 'ACP_FRAME_TOO_LARGE' ? 'ACP_FRAME_TOO_LARGE' : 'ACP_PROCESS_EXITED';
      entry.reject(err);
    }

    if (hadChild) {
      for (const listener of [...this.exitListeners]) {
        try {
          listener({ code, signal, message: detail, procEpoch: this.procEpoch });
        } catch {
          // ignore
        }
      }
    }
  }

  async _sendRequest(method, params, options = {}) {
    if (!options.allowUninitialized) {
      await this.ensureReady();
    }
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      const err = new Error(`ACP process is not running (cannot call ${method})`);
      err.code = 'ACP_NOT_RUNNING';
      throw err;
    }

    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs =
      Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.round(options.timeoutMs)
        : this.requestTimeoutMs;

    return new Promise((resolve, reject) => {
      const entry = {
        method,
        resolve,
        reject,
        timer: null,
        abortCleanup: null,
      };

      entry.timer = setTimeout(() => {
        if (!this.pendingRequests.has(id)) return;
        this.pendingRequests.delete(id);
        if (entry.abortCleanup) entry.abortCleanup();
        const err = new Error(`ACP request ${method} timed out after ${timeoutMs}ms`);
        err.code = 'ACP_TIMEOUT';
        reject(err);
      }, timeoutMs);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();

      this.pendingRequests.set(id, entry);
      const written = this._writeMessage({
        jsonrpc: '2.0',
        id,
        method,
        params: params === undefined ? {} : params,
      });
      if (!written) {
        this.pendingRequests.delete(id);
        clearTimeout(entry.timer);
        const err = new Error(`Failed to write ACP request ${method} to stdin`);
        err.code = 'ACP_WRITE_FAILED';
        reject(err);
      }
    });
  }

  sendNotification(method, params = {}) {
    return this._writeMessage({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  async newSession({ cwd, mcpServers = [] } = {}) {
    return this._sendRequest('session/new', {
      cwd: cwd || process.cwd(),
      mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
    });
  }

  async resumeSession({ sessionId, cwd, mcpServers = [] }) {
    return this._sendRequest('session/resume', {
      sessionId,
      cwd: cwd || process.cwd(),
      mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
    });
  }

  async loadSession({ sessionId, cwd, mcpServers = [] }) {
    return this._sendRequest('session/load', {
      sessionId,
      cwd: cwd || process.cwd(),
      mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
    });
  }

  async listSessions({ cwd } = {}) {
    return this._sendRequest('session/list', cwd ? { cwd } : {});
  }

  async setModel({ sessionId, modelId }) {
    return this._sendRequest('session/set_model', { sessionId, modelId });
  }

  async setMode({ sessionId, modeId }) {
    return this._sendRequest('session/set_mode', { sessionId, modeId });
  }

  async setConfigOption({ sessionId, configId, value }) {
    return this._sendRequest('session/set_config_option', { sessionId, configId, value });
  }

  cancelSession(sessionId) {
    if (!sessionId || !this.isAlive) return false;
    return this.sendNotification('session/cancel', { sessionId });
  }

  async closeSession(sessionId) {
    if (!sessionId || !this.isAlive) return {};
    return this._sendRequest('session/close', { sessionId }, { timeoutMs: 15000 });
  }

  async prompt({ sessionId, prompt, signal, timeoutMs, cancelGraceMs } = {}) {
    if (signal?.aborted) {
      const err = new Error('ACP prompt aborted before dispatch');
      err.name = 'AbortError';
      err.code = 'ABORTED';
      throw err;
    }
    await this.ensureReady();
    if (signal?.aborted) {
      const err = new Error('ACP prompt aborted before dispatch');
      err.name = 'AbortError';
      err.code = 'ABORTED';
      throw err;
    }

    const id = this.nextId;
    this.nextId += 1;
    const idleTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : this.requestTimeoutMs;
    const effectiveCancelGrace =
      Number.isFinite(cancelGraceMs) && cancelGraceMs > 0 ? Math.round(cancelGraceMs) : CANCEL_GRACE_MS;

    return new Promise((resolve, reject) => {
      let graceTimer = null;
      let idlePaused = (this.sessionPermissionDepth.get(sessionId) || 0) > 0;

      const clearIdleTimer = () => {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
      };

      const armIdleTimer = () => {
        clearIdleTimer();
        if (idlePaused || !this.pendingRequests.has(id)) return;
        entry.timer = setTimeout(() => {
          if (!this.pendingRequests.has(id)) return;
          this.pendingRequests.delete(id);
          this.cancelSession(sessionId);
          if (entry.abortCleanup) entry.abortCleanup();
          const err = new Error(`ACP session/prompt idle timed out after ${idleTimeoutMs}ms`);
          err.code = 'ACP_TIMEOUT';
          err.tainted = true;
          reject(err);
        }, idleTimeoutMs);
        if (typeof entry.timer.unref === 'function') entry.timer.unref();
      };

      const idleCtrl = {
        touch: () => {
          if (!idlePaused) armIdleTimer();
        },
        pause: () => {
          idlePaused = true;
          clearIdleTimer();
        },
        resume: () => {
          idlePaused = false;
          armIdleTimer();
        },
      };

      let ctrlSet = this.sessionIdleControllers.get(sessionId);
      if (!ctrlSet) {
        ctrlSet = new Set();
        this.sessionIdleControllers.set(sessionId, ctrlSet);
      }
      ctrlSet.add(idleCtrl);

      const cleanupAll = () => {
        clearIdleTimer();
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        const currentSet = this.sessionIdleControllers.get(sessionId);
        if (currentSet) {
          currentSet.delete(idleCtrl);
          if (currentSet.size === 0) this.sessionIdleControllers.delete(sessionId);
        }
      };

      const onAbort = () => {
        this.cancelSession(sessionId);
        if (!graceTimer && this.pendingRequests.has(id)) {
          graceTimer = setTimeout(() => {
            if (!this.pendingRequests.has(id)) return;
            this.pendingRequests.delete(id);
            cleanupAll();
            if (entry.abortCleanup) entry.abortCleanup();
            // Server did not confirm cancellation within grace window -> session is tainted
            resolve({ stopReason: 'cancelled', usage: null, tainted: true });
          }, effectiveCancelGrace);
          if (typeof graceTimer.unref === 'function') graceTimer.unref();
        }
      };

      const entry = {
        method: 'session/prompt',
        resolve: (value) => {
          cleanupAll();
          resolve(value);
        },
        reject: (err) => {
          cleanupAll();
          reject(err);
        },
        timer: null,
        abortCleanup: () => {
          if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onAbort);
          }
          cleanupAll();
        },
      };

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pendingRequests.set(id, entry);
      armIdleTimer();

      const written = this._writeMessage({
        jsonrpc: '2.0',
        id,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: Array.isArray(prompt) ? prompt : [],
        },
      });
      if (!written) {
        this.pendingRequests.delete(id);
        if (entry.abortCleanup) entry.abortCleanup();
        const err = new Error('Failed to write session/prompt to ACP process');
        err.code = 'ACP_WRITE_FAILED';
        reject(err);
      }
    });
  }

  _terminateChildGracefully(child) {
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore
    }
    if (child.exitCode !== null || child.killed) return;
    const killTimer = setTimeout(() => {
      forceKillProcessTree(child);
    }, DISPOSE_GRACE_MS);
    if (typeof killTimer.unref === 'function') killTimer.unref();
    child.once('exit', () => clearTimeout(killTimer));
    child.once('close', () => clearTimeout(killTimer));
  }

  dispose() {
    this.disposed = true;
    const child = this.child;
    const epoch = this.procEpoch;
    this._terminateChildGracefully(child);
    if (child) {
      this._handleProcessClosed(child.exitCode, null, new Error('ACP client disposed'), child, epoch);
    }
    this.updateListeners.clear();
    this.sessionUpdateListeners.clear();
    this.exitListeners.clear();
  }
}

module.exports = {
  AcpClient,
  AcpRpcError,
  resolveAgyExecutable,
  buildAgySpawnArgs,
  DEFAULT_INIT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DISPOSE_GRACE_MS,
  MAX_STDOUT_LINE_BYTES,
};
