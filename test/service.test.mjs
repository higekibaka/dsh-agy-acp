import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const plugin = require('../index.js');
const {
  AgyAcpService,
  matchesReadOnlyMcpAllowlist,
  isKbInspectArgsReadOnly,
  isBlockedKbInspectWriteCall,
} = require('../src/service.js');
const {
  ACP_CONFIG_DEFAULTS,
  ACP_METHODS,
  PLUGIN_ID,
  PROVIDER_ID,
  SERVICE_NAME,
  TYPERT_SERVICE_NAME,
  extractFullCommand,
  isReadOnlyToolKind,
  normalizeHostUsageForContext,
  normalizeReadOnlyMcpTools,
  normalizeUsageSummary,
  parseAgyUsageCliJson,
  redactSensitiveText,
} = require('../src/protocol.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, 'mock-acp-server.mjs');

function createService(config = {}, extra = {}) {
  return new AgyAcpService({
    config: {
      agyExecutable: process.execPath,
      ...config,
    },
    spawnArgs: [MOCK_SERVER],
    ...extra,
  });
}

test('normalizeModelSpec supports agy-acp/*, agy/*, aliases, and rejects foreign providers', () => {
  const service = createService();
  try {
    assert.deepEqual(service.normalizeModelSpec('agy-acp/gemini-4-neon-high'), {
      ok: true,
      modelId: 'gemini-4-neon-high',
      canonicalKey: 'agy-acp/gemini-4-neon-high',
    });
    assert.deepEqual(service.normalizeModelSpec('agy/neon'), {
      ok: true,
      modelId: 'gemini-4-neon-high',
      canonicalKey: 'agy-acp/gemini-4-neon-high',
    });
    assert.deepEqual(service.normalizeModelSpec('agy/opus'), {
      ok: true,
      modelId: 'claude-opus-5-5-high',
      canonicalKey: 'agy-acp/claude-opus-5-5-high',
    });
    assert.deepEqual(service.normalizeModelSpec('agy/hydrogen'), {
      ok: true,
      modelId: 'gemini-4-hydrogen-high',
      canonicalKey: 'agy-acp/gemini-4-hydrogen-high',
    });
    assert.deepEqual(service.normalizeModelSpec('agy/carbon'), {
      ok: true,
      modelId: 'gemini-4-carbon-high',
      canonicalKey: 'agy-acp/gemini-4-carbon-high',
    });
    assert.deepEqual(service.normalizeModelSpec('agy/helium'), {
      ok: true,
      modelId: 'gemini-helium-high',
      canonicalKey: 'agy-acp/gemini-helium-high',
    });
    assert.deepEqual(service.normalizeModelSpec('agy-acp/gemini-helium-xhigh'), {
      ok: true,
      modelId: 'gemini-helium-xhigh',
      canonicalKey: 'agy-acp/gemini-helium-xhigh',
    });
    const knownModels = service.peekModels();
    for (const [id, thoughtLevel] of [
      ['gemini-helium-high', 'high'],
      ['gemini-helium-xhigh', 'xhigh'],
      ['gemini-helium-medium', 'medium'],
      ['gemini-helium-low', 'low'],
    ]) {
      assert.ok(
        knownModels.some((m) => m.id === id && m.baseModel === 'gemini-helium' && m.thoughtLevel === thoughtLevel),
        `missing expected static catalog entry: ${id}`
      );
    }
    assert.deepEqual(service.normalizeModelSpec('agy/orchestrator'), {
      ok: true,
      modelId: 'gemini-pro-orchestrator',
      canonicalKey: 'agy-acp/gemini-pro-orchestrator',
    });

    assert.equal(service.normalizeModelSpec('openai/gpt-5').ok, false);
    assert.equal(service.normalizeModelSpec('').ok, false);
    assert.equal(service.normalizeModelSpec('agy/bad model with space').ok, false);
    // Prototype keys must not collide with MODEL_ALIASES
    assert.equal(service.normalizeModelSpec('agy/toString').modelId, 'toString');
    assert.equal(service.normalizeModelSpec('agy/constructor').modelId, 'constructor');

    // extractFullCommand falls back to rawInput when args is {} and handles string rawInput
    assert.equal(extractFullCommand('execute', {}, { CommandLine: 'npm test' }), 'npm test');
    assert.equal(extractFullCommand('execute', {}, 'git status'), 'git status');

    // normalizeUsageSummary preserves cacheWriteTokens
    assert.deepEqual(
      normalizeUsageSummary({
        inputTokens: 100,
        cachedReadTokens: 200,
        cachedWriteTokens: 50,
        outputTokens: 30,
        thoughtTokens: 10,
      }),
      {
        inputTokens: 100,
        cacheReadTokens: 200,
        cacheWriteTokens: 50,
        outputTokens: 30,
        reasoningTokens: 10,
        totalTokens: 380,
      }
    );
  } finally {
    service.dispose();
  }
});

test('@spawn peekModels is sync zero-subprocess and listModels({ probe: true }) probes mock ACP catalog', async () => {
  const service = createService();
  try {
    const before = service.peekModels();
    assert.ok(before.length > 0);
    assert.equal(service.client, null);

    const probed = await service.listModels({ probe: true });
    assert.equal(probed.length, 5);
    assert.ok(probed.some((m) => m.id === 'gemini-4-hydrogen-low' && m.thoughtLevel === 'low'));
    assert.equal(service.isolatedAcpSessions.size, 0);
  } finally {
    service.dispose();
  }
});

test('@spawn Interactive permission flow: fullCommand untruncated+redacted, diffTruncated flagged, autoApproveReadOnly works', async () => {
  const service = createService({ autoApproveReadOnly: true });
  try {
    // 1. Read permission is auto-approved
    let readReply = '';
    await service.runChatTurn({
      sessionId: 'sess-perm-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: '[need-read-perm]' }],
      onEvent: (ev) => {
        if (ev.type === 'text') readReply += ev.text;
      },
    });
    assert.equal(readReply, 'Read allowed: 42');
    assert.equal(service.getSessionSnapshot('sess-perm-1').pendingPermissions.length, 0);

    // 2. Long execute command keeps FULL untruncated command (redacted) in fullCommand
    const watchExecAbort = new AbortController();
    let capturedExecPerm = null;
    const execWatch = (async () => {
      for await (const snap of service.watchSession('sess-perm-1', watchExecAbort.signal)) {
        if (!capturedExecPerm && snap.pendingPermissions.length > 0) {
          capturedExecPerm = snap.pendingPermissions[0];
          service.respondPermission({ requestId: capturedExecPerm.requestId, optionId: 'allow' });
          watchExecAbort.abort();
        }
      }
    })();
    await service.runChatTurn({
      sessionId: 'sess-perm-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: '[need-exec-perm-long]' }],
    });
    await execWatch;
    assert.ok(capturedExecPerm);
    assert.ok(capturedExecPerm.fullCommand.length > 350, 'fullCommand must NOT be truncated');
    assert.ok(capturedExecPerm.fullCommand.includes('END_MARKER'));
    assert.doesNotMatch(capturedExecPerm.fullCommand, /sk-secret1234567890/);
    assert.match(capturedExecPerm.fullCommand, /\[REDACTED\]/);

    // 3. Oversized diff marks diffTruncated: true
    const watchDiffAbort = new AbortController();
    let capturedDiffPerm = null;
    const diffWatch = (async () => {
      for await (const snap of service.watchSession('sess-perm-1', watchDiffAbort.signal)) {
        if (!capturedDiffPerm && snap.pendingPermissions.length > 0) {
          capturedDiffPerm = snap.pendingPermissions[0];
          service.respondPermission({ requestId: capturedDiffPerm.requestId, optionId: 'allow' });
          watchDiffAbort.abort();
        }
      }
    })();
    await service.runChatTurn({
      sessionId: 'sess-perm-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: '[need-huge-diff-perm]' }],
    });
    await diffWatch;
    assert.ok(capturedDiffPerm);
    assert.equal(capturedDiffPerm.diffTruncated, true);
    assert.equal(capturedDiffPerm.diff.newText.length, 8000);
  } finally {
    service.dispose();
  }
});

test('@spawn Interactive permission rejection, invalid optionId, timeout cleanup, and session/resume fallback', async () => {
  const service = createService({ autoApproveReadOnly: true });
  try {
    service.sessionMappings.set('sess-fallback', {
      acpSessionId: 'missing-stale-id',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      modeId: 'default',
      updatedAt: Date.now(),
    });
    const resFallback = await service.runChatTurn({
      sessionId: 'sess-fallback',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: 'hello fallback' }],
    });
    assert.ok(resFallback.acpSessionId);
    assert.notEqual(resFallback.acpSessionId, 'missing-stale-id');
    assert.equal(resFallback.contextReset, true);
    assert.equal(service.getSessionSnapshot('sess-fallback').contextReset, true);

    const watchAbort = new AbortController();
    let handled = false;
    const watchTask = (async () => {
      for await (const snap of service.watchSession('sess-fallback', watchAbort.signal)) {
        if (!handled && snap.pendingPermissions.length > 0) {
          handled = true;
          const perm = snap.pendingPermissions[0];
          const bad = service.respondPermission({ requestId: perm.requestId, optionId: 'bogus' });
          assert.equal(bad.ok, false);
          const deny = service.respondPermission({ requestId: perm.requestId, optionId: 'deny' });
          assert.equal(deny.ok, true);
          watchAbort.abort();
        }
      }
    })();

    let denyReply = '';
    await service.runChatTurn({
      sessionId: 'sess-fallback',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: '[need-edit-perm]' }],
      onEvent: (ev) => {
        if (ev.type === 'text') denyReply += ev.text;
      },
    });
    await watchTask;
    assert.match(denyReply, /Edit blocked/);
    assert.equal(service.getSessionSnapshot('sess-fallback').lastTurn?.deniedCount, 1);

    service.config.permissionTimeoutMs = 80;
    let timeoutReply = '';
    await service.runChatTurn({
      sessionId: 'sess-fallback',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: '[need-edit-perm]' }],
      onEvent: (ev) => {
        if (ev.type === 'text') timeoutReply += ev.text;
      },
    });
    assert.match(timeoutReply, /Edit blocked \(cancelled\)/);
    assert.equal(service.getSessionSnapshot('sess-fallback').pendingPermissions.length, 0);
    assert.equal(service.getSessionSnapshot('sess-fallback').lastTurn?.deniedCount, 1);
  } finally {
    service.dispose();
  }
});

test('@spawn Same-session and same-worker mutual exclusion rejects concurrent turns cleanly', async () => {
  const service = createService();
  try {
    const turn1 = service.runChatTurn({
      sessionId: 'mutex-sess',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: '[slow-turn]' }],
    });
    await assert.rejects(
      () =>
        service.runChatTurn({
          sessionId: 'mutex-sess',
          cwd: process.cwd(),
          modelId: 'gemini-4-neon-high',
          prompt: [{ type: 'text', text: 'concurrent' }],
        }),
      (err) => err.code === 'ACP_TURN_IN_PROGRESS'
    );
    // Original turn is still active & finishes cleanly
    assert.equal(service.activeChatTurns.has('mutex-sess'), true);
    const res1 = await turn1;
    assert.equal(res1.ok, true);
    assert.equal(service.activeChatTurns.has('mutex-sess'), false);

    // Same-worker mutual exclusion
    const w1 = service.runDirectTurn({
      workerKey: 'worker-mutex-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      prompt: '[slow-turn]',
    });
    const w2 = await service.runDirectTurn({
      workerKey: 'worker-mutex-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      prompt: 'concurrent worker',
    });
    assert.equal(w2.ok, false);
    assert.match(w2.error, /已有正在运行/);
    const w1Res = await w1;
    assert.equal(w1Res.ok, true);
  } finally {
    service.dispose();
  }
});

test('@spawn Swarm runDirectTurn writes workerKey snapshot, emits fixed thinking activity, returns resumed flag, and reuses live mcpServers session', async () => {
  const service = createService();
  try {
    const mcpServers = [
      {
        name: 'dsh_swarm_bridge',
        command: process.execPath,
        args: ['bridge.js'],
        env: [{ name: 'SWARM_TOKEN_FILE', value: 'token.txt' }],
      },
    ];
    const progressEvents = [];
    const res1 = await service.runDirectTurn({
      workerKey: 'reviewer-a1b2c3d4',
      cwd: process.cwd(),
      modelId: 'agy/opus',
      mode: 'plan',
      prompt: '[need-mcp-perm] [need-edit-perm]',
      mcpServers,
      autoApproveToolNames: (name) =>
        typeof name === 'string' && name.startsWith('mcp_dsh_swarm_bridge_'),
      onProgress: (p) => progressEvents.push(p),
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.status, 'completed');
    assert.equal(res1.resumed, false);
    assert.equal(res1.contextReset, false);
    assert.ok(res1.acpSessionId);
    assert.match(res1.text, /MCP posted\./);
    assert.match(res1.text, /Edit blocked/);
    assert.equal(res1.deniedActions.length, 1);
    assert.equal(res1.deniedActions[0].name, 'write_file');

    // Thinking progress MUST use fixed concise activity, never raw thinking text
    const thinkingEvents = progressEvents.filter((p) => p.type === 'thinking');
    assert.ok(thinkingEvents.length > 0);
    for (const ev of thinkingEvents) {
      assert.equal(ev.activity, 'Thinking...');
    }

    // Worker snapshot keyed by `workerKey` is populated for `dsh-resource://agy-acp/reviewer-a1b2c3d4`
    const workerSnap = service.getSessionSnapshot('reviewer-a1b2c3d4');
    assert.equal(workerSnap.active, true);
    assert.equal(workerSnap.phase, 'completed');
    assert.equal(workerSnap.acpSessionId, res1.acpSessionId);
    assert.ok(workerSnap.tools.length >= 2);
    assert.equal(workerSnap.usage.turns, 1);

    // Turn 2 with identical cwd + mcpServers reuses live session directly (resumed: true, zero redundant resume RPC)
    let resumeCalls = 0;
    const origResume = service.client.resumeSession.bind(service.client);
    service.client.resumeSession = async (args) => {
      resumeCalls += 1;
      return origResume(args);
    };
    const res2 = await service.runDirectTurn({
      workerKey: 'reviewer-a1b2c3d4',
      cwd: process.cwd(),
      modelId: 'agy/opus',
      mode: 'plan',
      acpSessionId: res1.acpSessionId,
      prompt: 'turn 2',
      mcpServers,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.resumed, true);
    assert.equal(res2.contextReset, false);
    assert.equal(resumeCalls, 0);

    // Turn 3 with missing sessionId falls back to new session with resumed: false & contextReset: true
    const res3 = await service.runDirectTurn({
      workerKey: 'reviewer-a1b2c3d4',
      cwd: process.cwd(),
      modelId: 'agy/opus',
      mode: 'plan',
      acpSessionId: 'missing-lost-session',
      prompt: 'turn 3',
      mcpServers,
    });
    assert.equal(res3.ok, true);
    assert.equal(res3.resumed, false);
    assert.equal(res3.contextReset, true);
    assert.equal(service.getSessionSnapshot('reviewer-a1b2c3d4').contextReset, true);

    // stopWorker cancels active turn & closes session
    const slowPromise = service.runDirectTurn({
      workerKey: 'reviewer-a1b2c3d4',
      cwd: process.cwd(),
      modelId: 'claude-opus-5-5-high',
      mode: 'plan',
      acpSessionId: res3.acpSessionId,
      prompt: '[slow-cancel]',
      mcpServers,
    });
    await new Promise((r) => setTimeout(r, 80));
    await service.stopWorker('reviewer-a1b2c3d4', res3.acpSessionId);
    const slowRes = await slowPromise;
    assert.equal(slowRes.ok, false);
    assert.equal(slowRes.status, 'cancelled');
  } finally {
    service.dispose();
  }
});

test('@spawn Persisted session mapping resumes across restart and LRU cap bounds inactive sessions', async () => {
  const store = new Map();
  const table = {
    entries: () => store.entries(),
    put: async (k, v) => {
      store.set(k, v);
    },
  };

  const service1 = createService({}, { maxCachedSessions: 3 });
  let acpId1;
  try {
    await service1.attachMappingTable(table);
    const res1 = await service1.runChatTurn({
      sessionId: 'persist-sess',
      cwd: 'O:\\AI\\repo',
      modelId: 'gemini-4-hydrogen-low',
      prompt: [{ type: 'text', text: 'first turn' }],
    });
    acpId1 = res1.acpSessionId;
    assert.ok(acpId1);
    assert.equal(store.get('persist-sess')?.acpSessionId, acpId1);

    // Trigger LRU eviction on inactive snapshot records
    for (let i = 0; i < 6; i += 1) {
      service1._ensureSessionRecord(`lru-sess-${i}`);
    }
    assert.ok(service1.sessions.size <= 3);
  } finally {
    service1.dispose();
  }

  const service2 = createService();
  try {
    await service2.attachMappingTable(table);
    let reply = '';
    const res2 = await service2.runChatTurn({
      sessionId: 'persist-sess',
      cwd: 'O:\\AI\\repo',
      modelId: 'gemini-4-hydrogen-low',
      prompt: [{ type: 'text', text: '[echo-prompt] second turn' }],
      onEvent: (ev) => {
        if (ev.type === 'text') reply += ev.text;
      },
    });
    assert.equal(res2.acpSessionId, acpId1);
    assert.equal(res2.contextReset, false);
    const echoed = JSON.parse(reply);
    assert.equal(echoed.sessionId, acpId1);
  } finally {
    service2.dispose();
  }
});

test('redactSensitiveText scrubs tokens, auth flags, URL passwords, and home paths', () => {
  const raw =
    'Authorization: Bearer ya29.secret_oauth_token_123456 --auth-file C:\\Users\\alice\\tok.json https://user:pass@example.com/a';
  const clean = redactSensitiveText(raw, { maxChars: 500 });
  assert.doesNotMatch(clean, /secret_oauth_token/);
  assert.doesNotMatch(clean, /alice/);
  assert.doesNotMatch(clean, /user:pass/);
  assert.match(clean, /\[REDACTED\]/);
});

test('index.js apply() wires ctx.agyAcp, llm adapter, typert remote service, settings auto:false, and volatile config', async () => {
  const provided = new Map();
  const registeredAdapters = new Map();
  const typertRegistrations = [];
  let settingsAuto = null;
  const listeners = new Map();
  const disposers = [];

  const volatileDefaultMode = {
    val: 'default',
    get() {
      return this.val;
    },
  };

  const fakeCtx = {
    fiber: { id: 'fiber-1' },
    llm: {
      registerAdapter(providers, adapter) {
        for (const p of providers) registeredAdapters.set(p, adapter);
        return () => {
          for (const p of providers) registeredAdapters.delete(p);
        };
      },
    },
    provide(key, value) {
      provided.set(key, value);
      return () => provided.delete(key);
    },
    get(key) {
      return provided.get(key);
    },
    inject(deps, cb) {
      if (deps.includes('settings')) {
        cb({
          settings: {
            configure(opts) {
              settingsAuto = opts.auto;
            },
          },
          effect: (fn) => fn(),
        });
      }
      if (deps.includes('typert')) {
        cb({
          typert: {
            register(def) {
              typertRegistrations.push(def);
              return () => {};
            },
          },
          effect: (fn) => fn(),
        });
      }
    },
    on(event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
  };

  assert.equal(plugin.name, PLUGIN_ID);
  assert.deepEqual(plugin.inject, ['llm']);

  const { service, remoteService } = plugin.apply(fakeCtx, {
    defaultMode: volatileDefaultMode,
  });

  try {
    assert.equal(provided.get(SERVICE_NAME), service);
    assert.ok(registeredAdapters.has(PROVIDER_ID));
    assert.equal(settingsAuto, false);
    assert.equal(typertRegistrations.length, 1);
    assert.equal(typertRegistrations[0].package, TYPERT_SERVICE_NAME);
    assert.deepEqual(
      typertRegistrations[0].invocations.map((d) => d.method),
      [...ACP_METHODS]
    );

    const snap = await remoteService.getSessionSnapshot({ sessionId: 'demo-1' });
    assert.equal(snap.sessionId, 'demo-1');
    assert.equal(snap.active, false);
    assert.equal(snap.contextReset, false);

    const modelsRes = await remoteService.listAcpModels({ probe: false });
    assert.ok(modelsRes.models.length > 0);

    volatileDefaultMode.val = 'plan';
    for (const fn of listeners.get('loader/volatile-update') || []) fn();
    assert.equal(service.config.defaultMode, 'plan');
  } finally {
    for (const cleanup of disposers) cleanup();
  }
});

test('@spawn Astra P0-4/P0-5/P0-6/P0-7/P1-10: sandbox enforcement, plan hard-deny, no allow_always, tainted session, and non-end_turn failure', async () => {
  const service = createService({ autoApproveReadOnly: true });
  try {
    // 1. Refuse mode='auto' under workspace-write or read-only
    const badAuto = await service.runDirectTurn({
      workerKey: 'sb-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'auto',
      accessMode: 'workspace-write',
      prompt: 'hi',
    });
    assert.equal(badAuto.ok, false);
    assert.equal(badAuto.status, 'failed');
    assert.match(badAuto.error, /workspace-write/);

    // 2. workspace-write + accept-edits: allow in-root edit, deny out-of-root edit, deny execute
    const wsRes = await service.runDirectTurn({
      workerKey: 'sb-2',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'accept-edits',
      accessMode: 'workspace-write',
      allowedWriteRoots: [process.cwd()],
      prompt: '[need-workspace-edits]',
    });
    assert.equal(wsRes.ok, true);
    assert.equal(wsRes.text, 'inside=allow,outside=deny,exec=deny');
    assert.equal(wsRes.deniedActions.length, 2);

    // 2b. Explicit empty allowedWriteRoots: [] denies ALL writes (never falls back to cwd)
    const emptyRootRes = await service.runDirectTurn({
      workerKey: 'sb-2b',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'accept-edits',
      accessMode: 'workspace-write',
      allowedWriteRoots: [],
      prompt: '[need-workspace-edits]',
    });
    assert.equal(emptyRootRes.ok, true);
    assert.equal(emptyRootRes.text, 'inside=deny,outside=deny,exec=deny');
    assert.equal(emptyRootRes.deniedActions.length, 3);

    // 3. Exact autoApproveToolNames array does NOT match wildcard prefix
    const wildRes = await service.runDirectTurn({
      workerKey: 'sb-3',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      accessMode: 'read-only',
      prompt: '[need-mcp-perm]',
      autoApproveToolNames: ['mcp_dsh_swarm_bridge_*'],
    });
    assert.equal(wildRes.text, 'MCP denied.');
    assert.equal(wildRes.deniedActions.length, 1);

    // 4. Never auto-select allow_always in direct turn & hard-deny returns { outcome: 'cancelled' }
    const alwaysRes = await service.runDirectTurn({
      workerKey: 'sb-4',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'auto',
      accessMode: 'full-access',
      prompt: '[need-allow-always-only]',
    });
    assert.equal(alwaysRes.text, 'AlwaysOutcome=cancelled:');
    assert.equal(alwaysRes.deniedActions.length, 1);

    // 5. Non-end_turn stopReason in runDirectTurn maps to ok:false, status:'failed'
    const truncRes = await service.runDirectTurn({
      workerKey: 'sb-5',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      prompt: '[stop-max-tokens]',
    });
    assert.equal(truncRes.ok, false);
    assert.equal(truncRes.status, 'failed');
    assert.equal(truncRes.stopReason, 'max_tokens');

    // 5b. Tainted direct turn returns tainted: true and acpSessionId: null
    service.config.requestTimeoutMs = 120;
    const taintedDirect = await service.runDirectTurn({
      workerKey: 'sb-taint',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      prompt: '[slow-cancel]',
    });
    assert.equal(taintedDirect.ok, false);
    assert.equal(taintedDirect.tainted, true);
    assert.equal(taintedDirect.acpSessionId, null);
    service.config.requestTimeoutMs = 10000;

    // 6. Main chat plan mode HARD-DENIES non-read tool with cancelled outcome (no pending Allow card)
    let planReply = '';
    await service.runChatTurn({
      sessionId: 'chat-plan-hard-deny',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      planMode: true,
      prompt: [{ type: 'text', text: '[need-edit-perm]' }],
      onEvent: (ev) => {
        if (ev.type === 'text') planReply += ev.text;
      },
    });
    assert.match(planReply, /Edit blocked \(cancelled\)/);
    assert.equal(service.getSessionSnapshot('chat-plan-hard-deny').pendingPermissions.length, 0);
    assert.equal(service.getSessionSnapshot('chat-plan-hard-deny').lastTurn?.deniedCount, 1);

    // 7. Idle timeout taints ACP session -> next turn starts fresh with contextReset: true
    const firstTurn = await service.runChatTurn({
      sessionId: 'chat-taint',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: 'turn 1' }],
    });
    const taintedId = firstTurn.acpSessionId;
    service.config.requestTimeoutMs = 120;
    await assert.rejects(
      () =>
        service.runChatTurn({
          sessionId: 'chat-taint',
          cwd: process.cwd(),
          modelId: 'gemini-4-neon-high',
          prompt: [{ type: 'text', text: '[slow-cancel]' }],
        }),
      (err) => err.code === 'ACP_TIMEOUT'
    );
    assert.equal(service.taintedAcpSessions.has(taintedId), true);
    service.config.requestTimeoutMs = 10000;
    const afterTaint = await service.runChatTurn({
      sessionId: 'chat-taint',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: 'fresh turn' }],
    });
    assert.notEqual(afterTaint.acpSessionId, taintedId);
    assert.equal(afterTaint.contextReset, true);
  } finally {
    service.dispose();
  }
});

test('@spawn usage_update populates contextUsed/contextSize, accumulates totalTokens/cacheWrite/totalDurationMs, and normalizes /O:/ tool titles', async () => {
  const service = createService();
  try {
    await service.runChatTurn({
      sessionId: 'sess-stats-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: '[read-tool]' }],
    });

    const snap = service.getSessionSnapshot('sess-stats-1');
    assert.equal(snap.usage.turns, 1);
    assert.equal(snap.usage.totalInput, 2000);
    assert.equal(snap.usage.cacheRead, 1500);
    assert.equal(snap.usage.cacheWrite, 100);
    assert.equal(snap.usage.totalOutput, 400);
    assert.equal(snap.usage.thinking, 180);
    assert.equal(snap.usage.totalTokens, 4000);
    assert.equal(snap.usage.contextUsed, 4000);
    assert.equal(snap.usage.contextSize, 1048576);
    assert.ok(snap.usage.totalDurationMs >= 0);
    assert.equal(snap.tools.length, 1);
    assert.equal(snap.tools[0].title, 'File O:/AI/sample.txt');

    // Direct worker turn also captures usage_update and extended usage fields
    const direct = await service.runDirectTurn({
      workerKey: 'worker-stats-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      prompt: '[read-tool]',
    });
    assert.equal(direct.ok, true);
    const workerSnap = service.getSessionSnapshot('worker-stats-1');
    assert.equal(workerSnap.usage.totalTokens, 4000);
    assert.equal(workerSnap.usage.cacheWrite, 100);
    assert.equal(workerSnap.usage.contextUsed, 4000);
    assert.equal(workerSnap.usage.contextSize, 1048576);
    assert.equal(workerSnap.tools[0].title, 'File O:/AI/sample.txt');
  } finally {
    service.dispose();
  }
});

test('getAccountQuota parses official agy -p /usage JSON, filters epoch-0 reset, caches 5m, deduplicates, and preserves stale cache on error', async () => {
  const realCliStdout =
    'Some benign startup line\n' +
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.9784,
                  reset_time: '2026-12-08T12:16:33Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.9899,
                  reset_time: '2026-12-01T22:16:33Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.1151,
                  reset_time: '2026-12-03T08:09:48Z',
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    });

  // 1. Direct parser verification
  const parsed = parseAgyUsageCliJson(realCliStdout, 1796140000000);
  assert.equal(parsed.groups.length, 2);
  // 5h sorted before weekly
  assert.equal(parsed.groups[0].buckets[0].window, '5h');
  assert.equal(parsed.groups[0].buckets[0].remainingPercent, 99);
  assert.equal(parsed.groups[0].buckets[1].window, 'weekly');
  assert.equal(parsed.groups[0].buckets[1].remainingPercent, 98);
  // 1970 epoch-zero reset_time normalized to null
  assert.equal(parsed.groups[1].buckets[0].window, '5h');
  assert.equal(parsed.groups[1].buckets[0].resetTime, null);
  assert.equal(parsed.groups[1].buckets[1].remainingPercent, 12);

  // 2. Service cache, single-flight dedupe, force refresh & error fallback
  let runnerCalls = 0;
  let shouldFail = false;
  const service = createService(
    {},
    {
      quotaCacheTtlMs: 300000,
      quotaRunner: async ({ args }) => {
        assert.deepEqual(args, ['-p', '/usage', '--output-format', 'json']);
        runnerCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        if (shouldFail) throw new Error('CLI transient failure Bearer sk-secret999999999');
        return realCliStdout;
      },
    }
  );

  try {
    // Concurrent calls share single subprocess
    const [r1, r2] = await Promise.all([service.getAccountQuota(), service.getAccountQuota()]);
    assert.equal(runnerCalls, 1);
    assert.equal(r1.quota.groups[1].buckets[1].remainingPercent, 12);
    assert.equal(r2.quota.groups[0].buckets[0].remainingPercent, 99);

    // Cached call does not spawn again
    const r3 = await service.getAccountQuota();
    assert.equal(runnerCalls, 1);
    assert.equal(r3.cached, true);

    // Forced refresh fails -> RPC preserves stale cached quota and redacts error
    shouldFail = true;
    const errRes = await service.getAccountQuotaRpc({ force: true });
    assert.equal(runnerCalls, 2);
    assert.ok(errRes.quota, 'stale quota must be preserved on refresh error');
    assert.equal(errRes.cached, true);
    assert.match(errRes.error, /\[REDACTED\]/);
    assert.doesNotMatch(errRes.error, /sk-secret/);

    // Changing agyExecutable invalidates cache
    shouldFail = false;
    service.applyConfig({ agyExecutable: process.execPath + '.alt' });
    const r4 = await service.getAccountQuota();
    assert.equal(runnerCalls, 3);
    assert.equal(r4.cached, false);
  } finally {
    service.dispose();
  }
});

/**
 * 任务 2 回归（第二层证据）：Swarm 匹配器命中后，ACP 的 directTurn 权限决策是否真的放行。
 *
 * 这里的 `isSwarmBridgeToolName` 与 `dsh-agy-swarm/index.js` 的窄授权实现逐条对齐
 * （精确服务名 `dsh_swarm_bridge` + 精确工具名 `read_board` / `post_message`），用于验证：
 * 1. 命中 + 存在 `allow_once` → 返回 `{ outcome: 'selected', optionId: 'allow' }`；
 * 2. 命中但只有 `allow_always` → 硬拒绝 `{ outcome: 'cancelled' }` 并记入 deniedActions；
 * 3. 非白名单服务 → 即使有 `allow_once` 也拒绝并记入 deniedActions；
 * 4. 带实例哈希后缀的服务名 → 同样拒绝（窄授权，禁止正则放宽）。
 */
test('任务 2：plan 模式下 call_mcp_tool(kind=execute) 的 predicate 放行与 fail-closed 拒绝', async () => {
  // 优先复用 `dsh-agy-swarm/index.js` 导出的真实匹配器，避免两处权限实现漂移。
  // 候选路径覆盖：隔离区平铺布局、回灌后 local-plugins/dsh-agy-acp → publish/dsh-agy-swarm、
  // 以及 dsh-agy-swarm 与 dsh-agy-acp 同在 local-plugins 的布局；都不可用时退回下面的等价实现。
  const SWARM_MATCHER_CANDIDATES = [
    '../../dsh-agy-swarm/index.js',
    '../../../publish/dsh-agy-swarm/index.js',
    '../../../local-plugins/dsh-agy-swarm/index.js',
  ];
  const loadSharedMatcher = () => {
    for (const relative of SWARM_MATCHER_CANDIDATES) {
      try {
        const shared = require(path.resolve(__dirname, relative));
        if (typeof shared?.isSwarmBridgeToolName === 'function') return shared.isSwarmBridgeToolName;
      } catch {
        // 该候选路径不存在或不可加载，继续尝试下一个
      }
    }
    return null;
  };
  const inlineMatcher = (name, toolCall) => {
    if (typeof name !== 'string' || name === '') return false;
    if (name === 'mcp_dsh_swarm_bridge_read_board' || name === 'mcp_dsh_swarm_bridge_post_message') return true;
    if (name !== 'call_mcp_tool') return false;
    if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return false;
    const parse = (raw) => {
      if (raw === undefined || raw === null) return null;
      if (typeof raw === 'string') {
        // 与 dsh-agy-swarm/index.js 保持一致：空串/纯空白是坏值，整次 fail-closed。
        if (raw.trim() === '') return false;
        try {
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : false;
        } catch {
          return false;
        }
      }
      if (typeof raw !== 'object' || Array.isArray(raw)) return false;
      return raw;
    };
    const pick = (payload, keys) => {
      const out = [];
      for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(payload, key)) continue;
        const value = payload[key];
        if (value === undefined) continue;
        if (typeof value !== 'string' || value === '') return null;
        out.push(value);
      }
      return out;
    };
    const servers = new Set();
    const tools = new Set();
    for (const raw of [toolCall.args, toolCall.rawInput]) {
      const payload = parse(raw);
      if (payload === false) return false;
      if (payload === null) continue;
      const serverValues = pick(payload, ['ServerName', 'serverName', 'server_name']);
      if (serverValues === null) return false;
      const toolValues = pick(payload, ['ToolName', 'toolName', 'tool_name']);
      if (toolValues === null) return false;
      for (const value of serverValues) servers.add(value);
      for (const value of toolValues) tools.add(value);
    }
    if (servers.size !== 1 || tools.size !== 1) return false;
    const [serverName] = servers;
    const [toolName] = tools;
    return serverName === 'dsh_swarm_bridge' && (toolName === 'read_board' || toolName === 'post_message');
  };
  const sharedMatcher = loadSharedMatcher();
  const isSwarmBridgeToolName = sharedMatcher || inlineMatcher;

  // 漂移哨兵：共享实现可用时，等价实现必须与它在关键样本上给出相同结论。
  if (sharedMatcher) {
    const samples = [
      ['mcp_dsh_swarm_bridge_read_board', undefined],
      ['mcp_dsh_swarm_bridge_2dcfb832_read_board', undefined],
      ['call_mcp_tool', { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' } }],
      ['call_mcp_tool', { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'workspace_kb', ToolName: 'kb_search' } }],
      ['call_mcp_tool', { name: 'call_mcp_tool', kind: 'execute', args: '   ' }],
      [
        'call_mcp_tool',
        {
          name: 'call_mcp_tool',
          kind: 'execute',
          args: '   ',
          rawInput: JSON.stringify({ ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' }),
        },
      ],
      [
        'call_mcp_tool',
        {
          name: 'call_mcp_tool',
          kind: 'execute',
          args: '',
          rawInput: '{"ServerName":"dsh_swarm_bridge","ToolName":"read_board"}',
        },
      ],
      ['call_mcp_tool', { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 42, ToolName: 'read_board' } }],
    ];
    for (const [sampleName, sampleCall] of samples) {
      assert.equal(
        inlineMatcher(sampleName, sampleCall),
        sharedMatcher(sampleName, sampleCall),
        '隔离区的等价实现与 dsh-agy-swarm 真实匹配器在样本上必须一致'
      );
    }
  }

  const service = createService();
  const makeTurn = () => ({
    workerKey: 'wrap-bridge-0',
    deniedActions: [],
    autoApproveToolNames: isSwarmBridgeToolName,
    mode: 'plan',
    accessMode: 'read-only',
    resolvedWriteRoots: [],
  });
  const wrapCall = (serverName, toolName) => ({
    name: 'call_mcp_tool',
    kind: 'execute',
    args: {
      Arguments: { since: 0 },
      ServerName: serverName,
      ToolName: toolName,
    },
    rawInput: JSON.stringify({ ServerName: serverName, ToolName: toolName }),
  });
  // 真实 AGY 对 MCP 工具给出的单次放行项；"always" 只存在于第二个夹具。
  const SINGLE_ALLOW_OPTIONS = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];
  const ALWAYS_ONLY_OPTIONS = [
    { optionId: 'always', name: 'Always Allow', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];

  try {
    // 1) 命中白名单 + 存在 allow_once：放行（绝不选 allow_always）
    const allowTurn = makeTurn();
    const allowed = service._decideDirectTurnPermission(
      allowTurn,
      'call_mcp_tool',
      'execute',
      wrapCall('dsh_swarm_bridge', 'read_board'),
      SINGLE_ALLOW_OPTIONS
    );
    assert.deepEqual(allowed, { outcome: 'selected', optionId: 'allow' });
    assert.equal(allowTurn.deniedActions.length, 0, '放行不得记入 deniedActions');

    // 2) 命中白名单但只给 allow_always：Fail-Closed 硬拒绝并记入 deniedActions
    const alwaysTurn = makeTurn();
    const alwaysOnly = service._decideDirectTurnPermission(
      alwaysTurn,
      'call_mcp_tool',
      'execute',
      wrapCall('dsh_swarm_bridge', 'post_message'),
      ALWAYS_ONLY_OPTIONS
    );
    assert.deepEqual(alwaysOnly, { outcome: 'cancelled' }, '缺失单次放行项时必须拒绝');
    assert.equal(alwaysTurn.deniedActions.length, 1);
    assert.equal(alwaysTurn.deniedActions[0].name, 'call_mcp_tool');

    // 3) 非白名单服务：即使提供 allow_once 也必须拒绝并记入 deniedActions
    const foreignTurn = makeTurn();
    const foreign = service._decideDirectTurnPermission(
      foreignTurn,
      'call_mcp_tool',
      'execute',
      wrapCall('workspace_kb', 'kb_search'),
      SINGLE_ALLOW_OPTIONS
    );
    assert.deepEqual(foreign, { outcome: 'cancelled' }, '非 dsh_swarm_bridge 的外部 MCP 一律拒绝');
    assert.equal(foreignTurn.deniedActions.length, 1);
    assert.equal(foreignTurn.deniedActions[0].name, 'call_mcp_tool');

    // 4) 带实例哈希后缀的服务名同样拒绝（窄授权，禁止正则放宽）
    const suffixTurn = makeTurn();
    const suffix = service._decideDirectTurnPermission(
      suffixTurn,
      'call_mcp_tool',
      'execute',
      wrapCall('dsh_swarm_bridge_2dcfb832', 'read_board'),
      SINGLE_ALLOW_OPTIONS
    );
    assert.deepEqual(suffix, { outcome: 'cancelled' }, '带后缀服务名不得被信任');
    assert.equal(suffixTurn.deniedActions.length, 1);

    // 5) 带实例哈希后缀的“直连名”同样不得放行
    const suffixDirectTurn = makeTurn();
    const suffixDirect = service._decideDirectTurnPermission(
      suffixDirectTurn,
      'mcp_dsh_swarm_bridge_2dcfb832_read_board',
      'execute',
      { name: 'mcp_dsh_swarm_bridge_2dcfb832_read_board', kind: 'execute' },
      SINGLE_ALLOW_OPTIONS
    );
    assert.deepEqual(suffixDirect, { outcome: 'cancelled' }, '带后缀的直连名不得被信任');
    assert.equal(suffixDirectTurn.deniedActions.length, 1);

    // 6) 双源参数冲突（args 与 rawInput 服务名不一致）同样拒绝
    const conflictTurn = makeTurn();
    const conflictCall = {
      name: 'call_mcp_tool',
      kind: 'execute',
      args: { ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' },
      rawInput: JSON.stringify({ ServerName: 'workspace_kb', ToolName: 'read_board' }),
    };
    const conflict = service._decideDirectTurnPermission(
      conflictTurn,
      'call_mcp_tool',
      'execute',
      conflictCall,
      SINGLE_ALLOW_OPTIONS
    );
    assert.deepEqual(conflict, { outcome: 'cancelled' }, '双源冲突必须 fail-closed');
    assert.equal(conflictTurn.deniedActions.length, 1);

    // 7) 直连名在 plan 下同样走 predicate 放行（对照夹具，证明确实走的是白名单通道）
    const directTurn = makeTurn();
    const directAllowed = service._decideDirectTurnPermission(
      directTurn,
      'mcp_dsh_swarm_bridge_post_message',
      'execute',
      { name: 'mcp_dsh_swarm_bridge_post_message', kind: 'execute' },
      SINGLE_ALLOW_OPTIONS
    );
    assert.deepEqual(directAllowed, { outcome: 'selected', optionId: 'allow' });
    assert.equal(directTurn.deniedActions.length, 0);
  } finally {
    service.dispose();
  }
});

test('@spawn Swarm per-turn unique mcpServers[0].name + closure autoApproveToolNames: resumeSession refresh, newSession fallback, and cross-turn isolation', async () => {
  const service = createService();
  const makeServer = (serverName, authFile) => [
    {
      name: serverName,
      command: process.execPath,
      args: ['bridge.js', '--auth-file', authFile],
      env: [{ name: 'DSH_SWARM_BRIDGE_AUTH_FILE', value: authFile }],
    },
  ];
  const makeClosureMatcher = (expectedServerName) => (name, toolCall) => {
    if (
      name === `mcp_${expectedServerName}_read_board` ||
      name === `mcp_${expectedServerName}_post_message`
    ) {
      return true;
    }
    if (name === 'call_mcp_tool' && toolCall && typeof toolCall === 'object') {
      const args = toolCall.args;
      if (
        args &&
        typeof args === 'object' &&
        args.ServerName === expectedServerName &&
        (args.ToolName === 'read_board' || args.ToolName === 'post_message')
      ) {
        return true;
      }
    }
    return false;
  };
  const SINGLE_ALLOW_OPTIONS = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];

  try {
    // Turn 1: initial unique server name via newSession
    const srv1 = 'dsh_swarm_bridge_1111aaaa';
    const res1 = await service.runDirectTurn({
      workerKey: 'worker-unique-bridge',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      accessMode: 'read-only',
      prompt: '[echo-prompt] turn-1',
      mcpServers: makeServer(srv1, 'auth-1.json'),
      autoApproveToolNames: makeClosureMatcher(srv1),
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.resumed, false);
    assert.equal(res1.contextReset, false);
    const echo1 = JSON.parse(res1.text);
    assert.equal(echo1.mcpServers[0].name, srv1);

    // Turn 2: same acpSessionId with a NEW per-turn mcpServers[0].name must bypass fast-path
    // and call resumeSession with the updated mcpServers list
    const srv2 = 'dsh_swarm_bridge_2222bbbb';
    const resumeInvocations = [];
    const origResume = service.client.resumeSession.bind(service.client);
    service.client.resumeSession = async (args) => {
      resumeInvocations.push(args);
      return origResume(args);
    };

    const res2 = await service.runDirectTurn({
      workerKey: 'worker-unique-bridge',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      accessMode: 'read-only',
      acpSessionId: res1.acpSessionId,
      prompt: '[echo-prompt] turn-2',
      mcpServers: makeServer(srv2, 'auth-2.json'),
      autoApproveToolNames: makeClosureMatcher(srv2),
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.resumed, true);
    assert.equal(res2.contextReset, false);
    assert.equal(res2.acpSessionId, res1.acpSessionId);
    assert.equal(resumeInvocations.length, 1);
    assert.equal(resumeInvocations[0].sessionId, res1.acpSessionId);
    assert.equal(resumeInvocations[0].mcpServers[0].name, srv2);
    const echo2 = JSON.parse(res2.text);
    assert.equal(echo2.mcpServers[0].name, srv2);

    // Closure matcher cross-turn isolation via _decideDirectTurnPermission:
    // allows current turn srv2 (direct & wrapped), denies previous turn srv1, denies forged suffix,
    // and fails closed when closure throws.
    const matcher2 = makeClosureMatcher(srv2);
    const mkTurn = (matcher) => ({
      workerKey: 'worker-unique-bridge',
      deniedActions: [],
      autoApproveToolNames: matcher,
      mode: 'plan',
      accessMode: 'read-only',
      resolvedWriteRoots: [],
    });

    const allowDirect = mkTurn(matcher2);
    assert.deepEqual(
      service._decideDirectTurnPermission(
        allowDirect,
        `mcp_${srv2}_post_message`,
        'other',
        { name: `mcp_${srv2}_post_message`, kind: 'other' },
        SINGLE_ALLOW_OPTIONS
      ),
      { outcome: 'selected', optionId: 'allow' }
    );
    assert.equal(allowDirect.deniedActions.length, 0);

    const allowWrapped = mkTurn(matcher2);
    assert.deepEqual(
      service._decideDirectTurnPermission(
        allowWrapped,
        'call_mcp_tool',
        'execute',
        { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: srv2, ToolName: 'read_board' } },
        SINGLE_ALLOW_OPTIONS
      ),
      { outcome: 'selected', optionId: 'allow' }
    );
    assert.equal(allowWrapped.deniedActions.length, 0);

    const denyStale = mkTurn(matcher2);
    assert.deepEqual(
      service._decideDirectTurnPermission(
        denyStale,
        `mcp_${srv1}_post_message`,
        'other',
        { name: `mcp_${srv1}_post_message`, kind: 'other' },
        SINGLE_ALLOW_OPTIONS
      ),
      { outcome: 'cancelled' }
    );
    assert.equal(denyStale.deniedActions.length, 1);

    const denyForged = mkTurn(matcher2);
    assert.deepEqual(
      service._decideDirectTurnPermission(
        denyForged,
        'call_mcp_tool',
        'execute',
        { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: `${srv2}_deadbeef`, ToolName: 'post_message' } },
        SINGLE_ALLOW_OPTIONS
      ),
      { outcome: 'cancelled' }
    );
    assert.equal(denyForged.deniedActions.length, 1);

    const denyThrowing = mkTurn(() => {
      throw new Error('matcher bug');
    });
    assert.deepEqual(
      service._decideDirectTurnPermission(
        denyThrowing,
        `mcp_${srv2}_post_message`,
        'other',
        { name: `mcp_${srv2}_post_message`, kind: 'other' },
        SINGLE_ALLOW_OPTIONS
      ),
      { outcome: 'cancelled' }
    );
    assert.equal(denyThrowing.deniedActions.length, 1);

    // Turn 3: if resumeSession fails when mcpServers[0].name changes, falls back cleanly
    // to newSession with the new mcpServers and signals resumed:false, contextReset:true
    const srv3 = 'dsh_swarm_bridge_3333cccc';
    service.client.resumeSession = async () => {
      throw new Error('simulated resume rejection');
    };
    const res3 = await service.runDirectTurn({
      workerKey: 'worker-unique-bridge',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      accessMode: 'read-only',
      acpSessionId: res2.acpSessionId,
      prompt: '[echo-prompt] turn-3',
      mcpServers: makeServer(srv3, 'auth-3.json'),
      autoApproveToolNames: makeClosureMatcher(srv3),
    });
    assert.equal(res3.ok, true);
    assert.equal(res3.resumed, false);
    assert.equal(res3.contextReset, true);
    assert.notEqual(res3.acpSessionId, res2.acpSessionId);
    const echo3 = JSON.parse(res3.text);
    assert.equal(echo3.mcpServers[0].name, srv3);
  } finally {
    service.dispose();
  }
});

test('Cross-teammate Swarm bridge isolation: hard-deny foreign dsh_swarm_bridge_* even under auto/full-access and main chat', async () => {
  const service = new AgyAcpService({ config: { defaultMode: 'auto' } });
  const SINGLE_ALLOW = [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }];
  try {
    const ownSrv = 'dsh_swarm_bridge_aaaa1111';
    const peerSrv = 'dsh_swarm_bridge_bbbb2222';
    const ownMatcher = (toolName, toolCall) => {
      if (toolName === `mcp_${ownSrv}_read_board` || toolName === `mcp_${ownSrv}_post_message`) return true;
      if (toolName === 'call_mcp_tool') {
        const s = toolCall?.args?.ServerName ?? toolCall?.args?.serverName;
        const t = toolCall?.args?.ToolName ?? toolCall?.args?.toolName;
        return s === ownSrv && (t === 'read_board' || t === 'post_message');
      }
      return false;
    };

    const mkAutoTurn = () => ({
      workerKey: 'auto-worker-1',
      mode: 'auto',
      accessMode: 'full-access',
      cwd: process.cwd(),
      resolvedWriteRoots: [process.cwd()],
      autoApproveToolNames: ownMatcher,
      deniedActions: [],
    });

    // 1. Own bridge (direct + wrapped) is allowed
    const tOwn = mkAutoTurn();
    assert.deepEqual(
      service._decideDirectTurnPermission(
        tOwn,
        `mcp_${ownSrv}_post_message`,
        'other',
        { name: `mcp_${ownSrv}_post_message`, kind: 'other' },
        SINGLE_ALLOW
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.deepEqual(
      service._decideDirectTurnPermission(
        tOwn,
        'call_mcp_tool',
        'other',
        { name: 'call_mcp_tool', kind: 'other', args: { ServerName: ownSrv, ToolName: 'read_board' } },
        SINGLE_ALLOW
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.equal(tOwn.deniedActions.length, 0);

    // 2. Peer/bare/case-variant Swarm bridge tools are hard-denied even under auto + full-access (and even with kind:'read')
    const foreignCases = [
      [`mcp_${peerSrv}_post_message`, 'other', { name: `mcp_${peerSrv}_post_message`, kind: 'other' }],
      [`mcp_${peerSrv}_read_board`, 'read', { name: `mcp_${peerSrv}_read_board`, kind: 'read' }],
      ['mcp_dsh_swarm_bridge_post_message', 'other', { name: 'mcp_dsh_swarm_bridge_post_message', kind: 'other' }],
      [`MCP_${peerSrv}_post_message`, 'other', { name: `MCP_${peerSrv}_post_message`, kind: 'other' }],
      ['call_mcp_tool', 'other', { name: 'call_mcp_tool', kind: 'other', args: { ServerName: peerSrv, ToolName: 'post_message' } }],
      ['call_mcp_tool', 'read', { name: 'call_mcp_tool', kind: 'read', args: { serverName: 'dsh_swarm_bridge', toolName: 'read_board' } }],
      [
        'call_mcp_tool',
        'other',
        {
          name: 'call_mcp_tool',
          kind: 'other',
          args: '{bad-json',
          rawInput: JSON.stringify({ server_name: peerSrv, tool_name: 'post_message' }),
        },
      ],
    ];
    for (const [name, kind, call] of foreignCases) {
      const turn = mkAutoTurn();
      assert.deepEqual(
        service._decideDirectTurnPermission(turn, name, kind, call, SINGLE_ALLOW),
        { outcome: 'cancelled' },
        `auto+full-access must hard-deny foreign bridge call: ${name}`
      );
      assert.equal(turn.deniedActions.length, 1);
      assert.match(turn.deniedActions[0].reason, /cross-teammate isolation/i);
    }

    // 3. Normal non-bridge tools under auto+full-access still succeed (no false positive on query text)
    const tNormal = mkAutoTurn();
    assert.deepEqual(
      service._decideDirectTurnPermission(
        tNormal,
        'run_command',
        'execute',
        { name: 'run_command', kind: 'execute' },
        SINGLE_ALLOW
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.deepEqual(
      service._decideDirectTurnPermission(
        tNormal,
        'call_mcp_tool',
        'other',
        {
          name: 'call_mcp_tool',
          kind: 'other',
          args: { ServerName: 'workspace-kb', ToolName: 'kb_search', Arguments: { query: 'dsh_swarm_bridge' } },
        },
        SINGLE_ALLOW
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.equal(tNormal.deniedActions.length, 0);

    // 4. Main chat turn under defaultMode:'auto' also hard-denies any dsh_swarm_bridge* tool
    const mockClient = { procEpoch: 1 };
    service.client = mockClient;
    const chatSessionId = 'main-chat-1';
    const acpId = 'acp-main-1';
    const chatToken = Symbol('chat');
    service.acpToDshSession.set(acpId, chatSessionId);
    service.activeAcpSessionLeases.set(acpId, chatToken);
    service.activeChatTurns.set(chatSessionId, {
      acpSessionId: acpId,
      turnToken: chatToken,
      mode: 'auto',
      abortController: new AbortController(),
    });
    const rec = service._ensureSessionRecord(chatSessionId);
    rec.lastTurn = { deniedCount: 0 };

    const mainDenyDirect = await service._handlePermissionRequest(
      {
        sessionId: acpId,
        toolCall: { name: `mcp_${peerSrv}_post_message`, kind: 'other' },
        options: SINGLE_ALLOW,
      },
      'req-1',
      1,
      mockClient
    );
    assert.deepEqual(mainDenyDirect, { outcome: 'cancelled' });

    const mainDenyWrapped = await service._handlePermissionRequest(
      {
        sessionId: acpId,
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'read',
          args: { ServerName: peerSrv, ToolName: 'read_board' },
        },
        options: SINGLE_ALLOW,
      },
      'req-2',
      1,
      mockClient
    );
    assert.deepEqual(mainDenyWrapped, { outcome: 'cancelled' });
    assert.equal(rec.lastTurn.deniedCount, 2);
  } finally {
    service.dispose();
  }
});

test('Read-only tool kinds (read/search/fetch) and exact readOnlyMcpTools allowlist (fail-closed by default)', async () => {
  assert.equal(isReadOnlyToolKind('read'), true);
  assert.equal(isReadOnlyToolKind('search'), true);
  assert.equal(isReadOnlyToolKind('fetch'), true);
  assert.equal(isReadOnlyToolKind('SEARCH'), true);
  assert.equal(isReadOnlyToolKind('edit'), false);
  assert.equal(isReadOnlyToolKind('delete'), false);
  assert.equal(isReadOnlyToolKind('move'), false);
  assert.equal(isReadOnlyToolKind('execute'), false);
  assert.equal(isReadOnlyToolKind('other'), false);

  // Normalization rejects wildcards, malformed strings, and dsh_swarm_bridge*
  assert.deepEqual(
    normalizeReadOnlyMcpTools([
      ' workspace-kb_workspace-kb/kb_search ',
      'workspace-kb_workspace-kb/kb_search',
      'WORKSPACE-KB_WORKSPACE-KB/KB_SEARCH',
      'workspace-kb_workspace-kb/*',
      '*/kb_search',
      'dsh_swarm_bridge/read_board',
      'dsh_swarm_bridge_abc123/post_message',
      'no-slash',
      'a/b/c',
      'bad server/tool',
      'context7/query-docs',
    ]),
    ['workspace-kb_workspace-kb/kb_search', 'context7/query-docs']
  );

  // Default empty allowlist is 100% fail-closed for MCP tools
  assert.equal(
    matchesReadOnlyMcpAllowlist([], 'call_mcp_tool', {
      args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_search' },
    }),
    false
  );

  const allowlist = ['workspace-kb_workspace-kb/kb_search', 'context7/query-docs'];
  // Exact match via call_mcp_tool args / rawInput / snake_case
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
      args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_search' },
    }),
    true
  );
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
      args: '  ',
      rawInput: JSON.stringify({ server_name: 'context7', tool_name: 'query-docs' }),
    }),
    true
  );
  // Direct flattened names
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'mcp_workspace-kb_workspace-kb_kb_search', {}),
    true
  );
  assert.equal(matchesReadOnlyMcpAllowlist(allowlist, 'context7/query-docs', {}), true);
  // Unlisted tool on same server rejected
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
      args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_inspect' },
    }),
    false
  );
  // Dual-source smuggling / conflicting alias fields rejected fail-closed
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
      args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_search' },
      rawInput: JSON.stringify({ ServerName: 'evil', ToolName: 'run_shell' }),
    }),
    false
  );
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
      args: {
        ServerName: 'workspace-kb_workspace-kb',
        serverName: 'evil',
        ToolName: 'kb_search',
      },
    }),
    false
  );

  const SINGLE_ALLOW = [
    { optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];
  const makeTurn = (overrides = {}) => ({
    workerKey: 'ro-worker',
    deniedActions: [],
    autoApproveToolNames: null,
    mode: 'plan',
    accessMode: 'read-only',
    resolvedWriteRoots: [],
    ...overrides,
  });

  // 1) Default config: read/search/fetch pass in plan mode, but call_mcp_tool(execute) is denied
  const defaultSvc = createService();
  try {
    const t = makeTurn();
    assert.deepEqual(
      defaultSvc._decideDirectTurnPermission(t, 'web_search', 'search', { name: 'web_search', kind: 'search' }, SINGLE_ALLOW),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.deepEqual(
      defaultSvc._decideDirectTurnPermission(t, 'web_fetch', 'fetch', { name: 'web_fetch', kind: 'fetch' }, SINGLE_ALLOW),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.deepEqual(
      defaultSvc._decideDirectTurnPermission(
        t,
        'call_mcp_tool',
        'execute',
        { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_search' } },
        SINGLE_ALLOW
      ),
      { outcome: 'cancelled' }
    );
    assert.equal(t.deniedActions.length, 1);
  } finally {
    defaultSvc.dispose();
  }

  // 2) Configured readOnlyMcpTools allows exact MCP in plan/read-only/workspace-write, blocks others & shell execute
  const svc = createService({
    autoApproveReadOnly: true,
    readOnlyMcpTools: ['workspace-kb_workspace-kb/kb_search', 'dsh_swarm_bridge/read_board'],
  });
  try {
    assert.deepEqual(svc.config.readOnlyMcpTools, ['workspace-kb_workspace-kb/kb_search']);

    const planTurn = makeTurn({ mode: 'plan', accessMode: 'read-only' });
    assert.deepEqual(
      svc._decideDirectTurnPermission(
        planTurn,
        'call_mcp_tool',
        'execute',
        { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_search' } },
        SINGLE_ALLOW
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    // Unlisted tool still denied in plan mode
    assert.deepEqual(
      svc._decideDirectTurnPermission(
        planTurn,
        'call_mcp_tool',
        'execute',
        { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_sync' } },
        SINGLE_ALLOW
      ),
      { outcome: 'cancelled' }
    );
    // Normal shell execute still denied in workspace-write while allowlisted read-only MCP passes
    const wsTurn = makeTurn({ mode: 'accept-edits', accessMode: 'workspace-write' });
    assert.deepEqual(
      svc._decideDirectTurnPermission(
        wsTurn,
        'call_mcp_tool',
        'execute',
        { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_search' } },
        SINGLE_ALLOW
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.deepEqual(
      svc._decideDirectTurnPermission(
        wsTurn,
        'run_command',
        'execute',
        { name: 'run_command', kind: 'execute', args: { command: 'rm -rf .' } },
        SINGLE_ALLOW
      ),
      { outcome: 'cancelled' }
    );

    // Main chat plan mode also allows search/fetch and allowlisted read-only MCP, still hard-denies shell execute & swarm bridge
    const mockClient = { procEpoch: 7 };
    svc.client = mockClient;
    const chatSessionId = 'plan-chat-1';
    const acpId = 'acp-plan-1';
    const token = Symbol('plan');
    svc.acpToDshSession.set(acpId, chatSessionId);
    svc.activeAcpSessionLeases.set(acpId, token);
    svc.activeChatTurns.set(chatSessionId, {
      acpSessionId: acpId,
      turnToken: token,
      mode: 'plan',
      abortController: new AbortController(),
    });
    const rec = svc._ensureSessionRecord(chatSessionId);
    rec.lastTurn = { deniedCount: 0 };

    assert.deepEqual(
      await svc._handlePermissionRequest(
        {
          sessionId: acpId,
          toolCall: {
            name: 'call_mcp_tool',
            kind: 'execute',
            args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_search' },
          },
          options: SINGLE_ALLOW,
        },
        'req-ro-1',
        7,
        mockClient
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.deepEqual(
      await svc._handlePermissionRequest(
        {
          sessionId: acpId,
          toolCall: { name: 'run_command', kind: 'execute', args: { command: 'echo hi' } },
          options: SINGLE_ALLOW,
        },
        'req-ro-2',
        7,
        mockClient
      ),
      { outcome: 'cancelled' }
    );
    assert.equal(rec.lastTurn.deniedCount, 1);
  } finally {
    svc.dispose();
  }

  // 3) When autoApproveReadOnly is false, readOnlyMcpTools does not auto-approve in non-interactive plan turns
  const strictSvc = createService({
    autoApproveReadOnly: false,
    readOnlyMcpTools: ['workspace-kb_workspace-kb/kb_search'],
  });
  try {
    const t = makeTurn();
    assert.deepEqual(
      strictSvc._decideDirectTurnPermission(
        t,
        'call_mcp_tool',
        'execute',
        { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_search' } },
        SINGLE_ALLOW
      ),
      { outcome: 'cancelled' }
    );
  } finally {
    strictSvc.dispose();
  }
});

test('Pure in-memory coordinator bridge isolation: allow_once for own dsh_swarm_coord_*, hard-deny foreign coord/worker bridges & worker->coord', async () => {
  const SINGLE_ALLOW = [
    { optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' },
    { optionId: 'allow_always', name: 'Allow Always', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];
  const ONLY_ALWAYS = [{ optionId: 'allow_always', name: 'Allow Always', kind: 'allow_always' }];

  const ownCoordSrv = 'dsh_swarm_coord_11aa22bb';
  const otherCoordSrv = 'dsh_swarm_coord_99cc88dd';
  const workerBridgeSrv = 'dsh_swarm_bridge_33ee44ff';

  const coordMatcher = (toolName, toolCall) => {
    const allowed = new Set(['swarm', 'read_board', 'post_message', 'swarm_wait']);
    for (const t of allowed) {
      if (toolName === `mcp_${ownCoordSrv}_${t}`) return true;
    }
    if (toolName === 'call_mcp_tool') {
      const s = toolCall?.args?.ServerName ?? toolCall?.args?.serverName;
      const t = toolCall?.args?.ToolName ?? toolCall?.args?.toolName;
      return s === ownCoordSrv && allowed.has(t);
    }
    return false;
  };

  let capturedPermCallback = null;
  let newSessionCount = 0;
  let resumeSessionCount = 0;
  let activePromptResolver = null;
  const mockClientFactory = (_cfg, callbacks) => {
    capturedPermCallback = callbacks.onPermissionRequest;
    const listeners = new Map();
    const client = {
      procEpoch: 11,
      isAlive: true,
      onExit() {},
      async ensureReady() {},
      async newSession(opts) {
        newSessionCount += 1;
        return {
          sessionId: `acp-coord-mem-${newSessionCount}`,
          models: { currentModelId: 'gemini-4-neon-high', availableModels: [] },
          modes: { currentModeId: 'default' },
          _mcpServers: opts.mcpServers,
        };
      },
      async resumeSession(opts) {
        resumeSessionCount += 1;
        return {
          sessionId: opts.sessionId,
          models: { currentModelId: 'gemini-4-neon-high' },
          modes: { currentModeId: 'default' },
        };
      },
      async setModel() {},
      async setMode() {},
      onSessionUpdate(sid, fn) {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      async prompt({ sessionId }) {
        return new Promise((resolve) => {
          activePromptResolver = () => {
            listeners.get(sessionId)?.({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'done' },
            });
            resolve({ stopReason: 'end_turn' });
          };
        });
      },
      cancelSession() {},
      async closeSession() {},
      dispose() {},
    };
    return client;
  };

  // normalizeReadOnlyMcpTools must also strip dsh_swarm_coord* entries
  assert.deepEqual(
    normalizeReadOnlyMcpTools([
      'dsh_swarm_coord/swarm',
      `dsh_swarm_coord_11aa22bb/read_board`,
      'dsh_swarm_bridge_33ee44ff/read_board',
      'context7/query-docs',
    ]),
    ['context7/query-docs']
  );

  const service = new AgyAcpService({
    config: { defaultMode: 'auto' },
    clientFactory: mockClientFactory,
  });

  try {
    assert.equal(service.hasMappedAcpSession('coord-main-1'), false);

    const mcpServers = [
      {
        name: ownCoordSrv,
        command: process.execPath,
        args: ['entry.js', '--role', 'coordinator', '--server-name', ownCoordSrv],
        env: [],
      },
    ];

    // Start live main chat turn in Plan mode with exact coordinator allowlist
    const turnPromise = service.runChatTurn({
      sessionId: 'coord-main-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      planMode: true,
      prompt: [{ type: 'text', text: 'orchestrate' }],
      mcpServers,
      autoApproveToolNames: coordMatcher,
    });

    // Wait until prompt is active and session leased
    for (let i = 0; i < 50 && !activePromptResolver; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(activePromptResolver, 'Mock ACP prompt should be active');
    assert.equal(service.hasMappedAcpSession('coord-main-1'), true);
    const acpId = service.sessionMappings.get('coord-main-1').acpSessionId;

    // 1. Own coordinator MCP tools (direct + wrapped) get single-use allow_once even in Plan mode
    assert.deepEqual(
      await capturedPermCallback(
        {
          sessionId: acpId,
          toolCall: { name: `mcp_${ownCoordSrv}_swarm`, kind: 'execute' },
          options: SINGLE_ALLOW,
        },
        'p-1',
        11,
        service.client
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.deepEqual(
      await capturedPermCallback(
        {
          sessionId: acpId,
          toolCall: {
            name: 'call_mcp_tool',
            kind: 'execute',
            args: { ServerName: ownCoordSrv, ToolName: 'swarm_wait' },
          },
          options: SINGLE_ALLOW,
        },
        'p-2',
        11,
        service.client
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );

    // 1b. Never selects allow_always even for allowlisted coordinator tool
    assert.deepEqual(
      await capturedPermCallback(
        {
          sessionId: acpId,
          toolCall: { name: `mcp_${ownCoordSrv}_swarm`, kind: 'execute' },
          options: ONLY_ALWAYS,
        },
        'p-2b',
        11,
        service.client
      ),
      { outcome: 'cancelled' }
    );

    // 2. Foreign coordinator coord_* / bare coord / worker bridge_* / slash-syntax all HARD-DENIED
    for (const [label, toolCall] of [
      ['foreign coord direct', { name: `mcp_${otherCoordSrv}_swarm`, kind: 'read' }],
      ['bare coord direct', { name: 'mcp_dsh_swarm_coord_swarm', kind: 'read' }],
      ['slash coord direct', { name: `${otherCoordSrv}/swarm`, kind: 'read' }],
      ['worker bridge direct', { name: `mcp_${workerBridgeSrv}_post_message`, kind: 'read' }],
      [
        'foreign coord wrapped',
        { name: 'call_mcp_tool', kind: 'read', args: { ServerName: otherCoordSrv, ToolName: 'read_board' } },
      ],
      [
        'worker bridge wrapped',
        { name: 'call_mcp_tool', kind: 'read', args: { ServerName: workerBridgeSrv, ToolName: 'post_message' } },
      ],
    ]) {
      const res = await capturedPermCallback(
        { sessionId: acpId, toolCall, options: SINGLE_ALLOW },
        `deny-${label}`,
        11,
        service.client
      );
      assert.deepEqual(res, { outcome: 'cancelled' }, `Main chat must hard-deny ${label}`);
    }

    // Finish turn 1
    activePromptResolver();
    activePromptResolver = null;
    await turnPromise;

    // Turn 2 with identical mcpServers reuses live session with ZERO resumeSession calls;
    // when autoApproveToolNames is NOT attached, even ownCoordSrv is hard-denied under defaultMode:'auto'.
    const turn2Promise = service.runChatTurn({
      sessionId: 'coord-main-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      planMode: false,
      prompt: [{ type: 'text', text: 'second turn' }],
      mcpServers,
      autoApproveToolNames: null,
    });
    for (let i = 0; i < 50 && !activePromptResolver; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(newSessionCount, 1, 'Stable mcpServers must reuse live ACP session without newSession');
    assert.equal(resumeSessionCount, 0, 'Stable mcpServers must reuse live ACP session without resumeSession');

    assert.deepEqual(
      await capturedPermCallback(
        {
          sessionId: acpId,
          toolCall: { name: `mcp_${ownCoordSrv}_swarm`, kind: 'execute' },
          options: SINGLE_ALLOW,
        },
        'p-unauth',
        11,
        service.client
      ),
      { outcome: 'cancelled' },
      'Without per-turn autoApproveToolNames, dsh_swarm_coord_* must be hard-denied even in auto mode'
    );
    activePromptResolver();
    activePromptResolver = null;
    await turn2Promise;

    // 3. Direct Worker turn MUST hard-deny any dsh_swarm_coord* call even under auto + full-access
    const workerTurn = {
      workerKey: 'worker-auto-1',
      mode: 'auto',
      accessMode: 'full-access',
      cwd: process.cwd(),
      resolvedWriteRoots: [process.cwd()],
      autoApproveToolNames: (n) => n === `mcp_${workerBridgeSrv}_read_board`,
      deniedActions: [],
    };
    for (const [name, toolCall] of [
      [`mcp_${ownCoordSrv}_swarm`, { name: `mcp_${ownCoordSrv}_swarm`, kind: 'execute' }],
      ['mcp_dsh_swarm_coord_swarm_wait', { name: 'mcp_dsh_swarm_coord_swarm_wait', kind: 'read' }],
      [`${ownCoordSrv}/swarm`, { name: `${ownCoordSrv}/swarm`, kind: 'read' }],
      [
        'call_mcp_tool',
        { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: ownCoordSrv, ToolName: 'swarm' } },
      ],
    ]) {
      const decision = service._decideDirectTurnPermission(workerTurn, name, 'read', toolCall, SINGLE_ALLOW);
      assert.deepEqual(decision, { outcome: 'cancelled' }, `Worker must never call coordinator bridge: ${name}`);
    }
    assert.equal(workerTurn.deniedActions.length, 4);

    // 4. Tainted session reports hasMappedAcpSession === false
    service._taintAcpSession(acpId, { dshSessionId: 'coord-main-1' });
    assert.equal(service.hasMappedAcpSession('coord-main-1'), false);
  } finally {
    service.dispose();
  }
});

test('@spawn showToolProgressInReasoning defaults to false & normalizeHostUsageForContext scales multi-hop usage without mutating billing snapshot', async () => {
  assert.equal(ACP_CONFIG_DEFAULTS.showToolProgressInReasoning, false);

  // 1. Pure unit tests for normalizeHostUsageForContext
  // 1a. Exact proportional scaling (1.1M cumulative prompt -> 60k contextUsed)
  assert.deepEqual(
    normalizeHostUsageForContext(
      {
        inputTokens: 220000,
        cacheReadTokens: 880000,
        cacheWriteTokens: 0,
        outputTokens: 5000,
        reasoningTokens: 1200,
        totalTokens: 1105000,
      },
      60000
    ),
    {
      inputTokens: 12000,
      cacheReadTokens: 48000,
      cacheWriteTokens: 0,
      outputTokens: 5000,
      reasoningTokens: 1200,
      totalTokens: 65000,
    }
  );

  // 1b. Non-divisible 3-way split uses Largest Remainder Method (exact sum === contextUsed, zero drift)
  const split3 = normalizeHostUsageForContext(
    {
      inputTokens: 100000,
      cacheReadTokens: 100000,
      cacheWriteTokens: 100000,
      outputTokens: 500,
      reasoningTokens: 100,
      totalTokens: 300500,
    },
    10000
  );
  assert.equal(split3.inputTokens + split3.cacheReadTokens + split3.cacheWriteTokens, 10000);
  assert.equal(split3.totalTokens, 10500);
  assert.deepEqual(split3, {
    inputTokens: 3334,
    cacheReadTokens: 3333,
    cacheWriteTokens: 3333,
    outputTokens: 500,
    reasoningTokens: 100,
    totalTokens: 10500,
  });

  // 1c. Single-hop (promptSum <= contextUsed) and absent/zero contextUsed remain untouched
  const singleHop = {
    inputTokens: 2000,
    cacheReadTokens: 1500,
    cacheWriteTokens: 100,
    outputTokens: 400,
    reasoningTokens: 180,
    totalTokens: 4000,
  };
  assert.deepEqual(normalizeHostUsageForContext(singleHop, 4000), singleHop);
  assert.deepEqual(normalizeHostUsageForContext(singleHop, 3600), singleHop);
  assert.deepEqual(normalizeHostUsageForContext(singleHop, 0), singleHop);
  assert.deepEqual(normalizeHostUsageForContext(singleHop, undefined), singleHop);

  // 2. End-to-end runChatTurn verification: default omits tool_progress, emits scaled host usage, keeps full snapshot billing
  const service = createService();
  try {
    assert.equal(service.config.showToolProgressInReasoning, false);
    const events = [];
    const result = await service.runChatTurn({
      sessionId: 'sess-multihop-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: '[multi-hop-usage]' }],
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(events.some((ev) => ev.type === 'tool_progress'), false);
    const usageEv = events.find((ev) => ev.type === 'usage');
    assert.ok(usageEv);
    assert.deepEqual(usageEv.usage, {
      inputTokens: 12000,
      cacheReadTokens: 48000,
      cacheWriteTokens: 0,
      outputTokens: 5000,
      reasoningTokens: 1200,
      totalTokens: 65000,
    });

    // Returned usage & snapshot retain exact real cumulative billing totals
    assert.equal(result.usage.totalTokens, 1105000);
    const snap = service.getSessionSnapshot('sess-multihop-1');
    assert.equal(snap.usage.totalInput, 220000);
    assert.equal(snap.usage.cacheRead, 880000);
    assert.equal(snap.usage.cacheWrite, 0);
    assert.equal(snap.usage.totalOutput, 5000);
    assert.equal(snap.usage.thinking, 1200);
    assert.equal(snap.usage.totalTokens, 1105000);
    assert.equal(snap.usage.contextUsed, 60000);
    assert.equal(snap.usage.contextSize, 1048576);
    assert.equal(snap.lastTurn.usage.totalTokens, 1105000);
    assert.equal(snap.lastTurn.toolCount, 2);
  } finally {
    service.dispose();
  }
});

test('ACP-P1-1: monotonic turnIndex across failed/errored turns prevents tool bleed & contextReset clears stale contextUsed (in-memory)', async () => {
  let sessionSeq = 0;
  let mode = 'fail-with-tool';
  let forceResumeFail = false;

  const mockClientFactory = () => {
    const listeners = new Map();
    return {
      procEpoch: 1,
      isAlive: true,
      onExit() {},
      async ensureReady() {},
      async newSession() {
        sessionSeq += 1;
        return {
          sessionId: `acp-mono-${sessionSeq}`,
          models: { currentModelId: 'gemini-4-neon-high', availableModels: [] },
          modes: { currentModeId: 'default' },
        };
      },
      async resumeSession(opts) {
        if (forceResumeFail) {
          throw new Error('simulated resume failure');
        }
        return {
          sessionId: opts.sessionId,
          models: { currentModelId: 'gemini-4-neon-high' },
          modes: { currentModeId: 'default' },
        };
      },
      async setModel() {},
      async setMode() {},
      onSessionUpdate(sid, fn) {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      async prompt({ sessionId }) {
        const emit = listeners.get(sessionId);
        if (mode === 'fail-with-tool') {
          emit?.({
            sessionUpdate: 'tool_call',
            toolCallId: `call_fail_${sessionId}`,
            name: 'run_command',
            kind: 'execute',
            title: 'Failing build',
            status: 'in_progress',
          });
          emit?.({
            sessionUpdate: 'tool_call_update',
            toolCallId: `call_fail_${sessionId}`,
            name: 'run_command',
            kind: 'execute',
            title: 'Failing build',
            status: 'failed',
            rawOutput: { error: 'boom (exit 1)' },
          });
          emit?.({
            sessionUpdate: 'usage_update',
            used: 42000,
            size: 1048576,
          });
          const err = new Error('Simulated turn timeout');
          err.code = 'ACP_TIMEOUT';
          err.tainted = true;
          throw err;
        }
        emit?.({
          sessionUpdate: 'tool_call',
          toolCallId: `call_ok_${sessionId}`,
          name: 'read_file',
          kind: 'read',
          title: 'Read ok',
          status: 'in_progress',
        });
        emit?.({
          sessionUpdate: 'tool_call_update',
          toolCallId: `call_ok_${sessionId}`,
          name: 'read_file',
          kind: 'read',
          title: 'Read ok',
          status: 'completed',
        });
        emit?.({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Retry succeeded.' },
        });
        return {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 500,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            outputTokens: 50,
            thoughtTokens: 0,
            totalTokens: 550,
          },
        };
      },
      cancelSession() {},
      async closeSession() {},
      dispose() {},
    };
  };

  const service = new AgyAcpService({
    config: { defaultMode: 'default' },
    clientFactory: mockClientFactory,
  });

  try {
    // 1. Main chat turn 1 fails after recording a failed tool and contextUsed=42000 (and taints ACP session)
    await assert.rejects(
      () =>
        service.runChatTurn({
          sessionId: 'chat-mono-1',
          cwd: process.cwd(),
          modelId: 'gemini-4-neon-high',
          prompt: [{ type: 'text', text: 'first attempt' }],
        }),
      (err) => err.code === 'ACP_TIMEOUT'
    );
    const snapAfterFail = service.getSessionSnapshot('chat-mono-1');
    assert.equal(snapAfterFail.lastTurn.turnIndex, 1);
    assert.equal(snapAfterFail.lastTurn.status, 'error');
    assert.equal(snapAfterFail.usage.turns, 0, 'failed turn must not increment completed turns');
    assert.equal(snapAfterFail.usage.contextUsed, 42000);
    assert.equal(snapAfterFail.tools.length, 1);
    assert.equal(snapAfterFail.tools[0].turnIndex, 1);
    assert.equal(snapAfterFail.tools[0].status, 'failed');

    // 2. Retry turn must allocate turnIndex=2 (never collide with turn 1), isolate tools, and clear stale contextUsed on contextReset
    mode = 'succeed-with-tool';
    const retryRes = await service.runChatTurn({
      sessionId: 'chat-mono-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      prompt: [{ type: 'text', text: 'second attempt' }],
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.contextReset, true);

    const snapAfterRetry = service.getSessionSnapshot('chat-mono-1');
    assert.equal(snapAfterRetry.lastTurn.turnIndex, 2, 'retry turn must advance turnIndex monotonically');
    assert.equal(snapAfterRetry.lastTurn.toolCount, 1);
    assert.equal(snapAfterRetry.usage.turns, 1);
    assert.equal(snapAfterRetry.usage.contextUsed, 0, 'contextReset must clear stale contextUsed before new usage_update');
    const turn2Tools = snapAfterRetry.tools.filter((t) => t.turnIndex === 2);
    assert.equal(turn2Tools.length, 1);
    assert.equal(turn2Tools[0].name, 'read_file');
    assert.equal(turn2Tools[0].status, 'completed');
    assert.equal(
      snapAfterRetry.tools.filter((t) => t.turnIndex === 1 && t.status === 'failed').length,
      1,
      'turn 1 failed tool remains isolated under turnIndex=1'
    );

    // 3. Direct worker turn also advances turnIndex monotonically across failure -> retry & clears contextUsed on contextReset
    mode = 'fail-with-tool';
    const w1 = await service.runDirectTurn({
      workerKey: 'worker-mono-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      prompt: 'worker fail attempt',
    });
    assert.equal(w1.ok, false);
    const wSnap1 = service.getSessionSnapshot('worker-mono-1');
    assert.equal(wSnap1.lastTurn.turnIndex, 1);
    assert.equal(wSnap1.usage.turns, 0);
    assert.equal(wSnap1.usage.contextUsed, 42000);

    mode = 'succeed-with-tool';
    forceResumeFail = true;
    const w2 = await service.runDirectTurn({
      workerKey: 'worker-mono-1',
      cwd: process.cwd(),
      modelId: 'gemini-4-neon-high',
      mode: 'plan',
      prompt: 'worker retry attempt',
    });
    assert.equal(w2.ok, true);
    assert.equal(w2.contextReset, true);
    const wSnap2 = service.getSessionSnapshot('worker-mono-1');
    assert.equal(wSnap2.lastTurn.turnIndex, 2);
    assert.equal(wSnap2.usage.turns, 1);
    assert.equal(wSnap2.usage.contextUsed, 0);
    assert.equal(wSnap2.tools.filter((t) => t.turnIndex === 2).length, 1);
  } finally {
    service.dispose();
  }
});

test('Argument-level guard for kb_inspect in readOnlyMcpTools blocks mutating sync in plan/read-only and allows read-only/dry_run modes (in-memory)', async () => {
  const allowlist = ['workspace-kb_workspace-kb/kb_inspect', 'workspace-kb/kb_inspect'];

  // 1. Allowed read-only modes via call_mcp_tool (Arguments object & JSON string) and direct names
  for (const mode of ['stats', 'STATS', 'context', 'relations', 'trace']) {
    assert.equal(
      matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
        args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_inspect', Arguments: { mode } },
      }),
      true,
      `call_mcp_tool kb_inspect mode=${mode} should pass`
    );
    assert.equal(
      matchesReadOnlyMcpAllowlist(allowlist, 'mcp_workspace-kb_workspace-kb_kb_inspect', {
        args: { mode },
      }),
      true,
      `direct mcp_*_kb_inspect mode=${mode} should pass`
    );
    assert.equal(
      matchesReadOnlyMcpAllowlist(allowlist, 'workspace-kb/kb_inspect', {
        rawInput: JSON.stringify({ mode }),
      }),
      true,
      `slash kb_inspect mode=${mode} should pass`
    );
  }

  // 2. mode="sync" WITH strict boolean dry_run: true is allowed (case-insensitive mode)
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
      args: {
        ServerName: 'workspace-kb_workspace-kb',
        ToolName: 'kb_inspect',
        Arguments: JSON.stringify({ mode: 'SYNC', dry_run: true }),
      },
    }),
    true
  );
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'mcp_workspace-kb_kb_inspect', {
      args: { mode: 'sync', dry_run: true },
    }),
    true
  );

  // 3. mode="sync" WITHOUT dry_run: true MUST be blocked (all variants)
  const blockedSyncCases = [
    { mode: 'sync' },
    { mode: 'SYNC' },
    { mode: '  Sync  ' },
    { mode: 'sync', dry_run: false },
    { mode: 'sync', dry_run: 'true' },
    { mode: 'sync', dry_run: 1 },
    { mode: 'sync', dryRun: true },
    { Mode: 'sync' },
  ];
  for (const argsObj of blockedSyncCases) {
    assert.equal(
      matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
        args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_inspect', Arguments: argsObj },
      }),
      false,
      `call_mcp_tool must block ${JSON.stringify(argsObj)}`
    );
    assert.equal(
      matchesReadOnlyMcpAllowlist(allowlist, 'mcp_workspace-kb_kb_inspect', { args: argsObj }),
      false,
      `direct mcp_*_kb_inspect must block ${JSON.stringify(argsObj)}`
    );
    assert.equal(
      isBlockedKbInspectWriteCall('kb_inspect', { args: argsObj }),
      true,
      `isBlockedKbInspectWriteCall must flag ${JSON.stringify(argsObj)}`
    );
  }

  // 4. Fail-closed on missing args, unknown mode, malformed JSON, and dual-source smuggling
  assert.equal(matchesReadOnlyMcpAllowlist(allowlist, 'mcp_workspace-kb_kb_inspect', {}), false);
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'call_mcp_tool', {
      args: { ServerName: 'workspace-kb', ToolName: 'kb_inspect' },
    }),
    false
  );
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'mcp_workspace-kb_kb_inspect', { rawInput: '{not-json' }),
    false
  );
  assert.equal(
    matchesReadOnlyMcpAllowlist(allowlist, 'mcp_workspace-kb_kb_inspect', {
      args: { mode: 'stats' },
      rawInput: JSON.stringify({ mode: 'sync' }),
    }),
    false,
    'dual-source args/rawInput mismatch must fail closed'
  );
  assert.equal(
    isKbInspectArgsReadOnly(
      {
        args: { ServerName: 'workspace-kb', ToolName: 'kb_inspect', Arguments: { mode: 'stats' } },
        rawInput: JSON.stringify({ ServerName: 'workspace-kb', ToolName: 'kb_inspect', Arguments: { mode: 'sync' } }),
      },
      { isWrapper: true }
    ),
    false
  );

  // 5. End-to-end permission decisions in _decideDirectTurnPermission & _handlePermissionRequest
  const SINGLE_ALLOW = [
    { optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];
  const svc = createService({
    autoApproveReadOnly: true,
    readOnlyMcpTools: ['workspace-kb_workspace-kb/kb_inspect'],
  });
  try {
    const planTurn = {
      workerKey: 'kb-plan-worker',
      deniedActions: [],
      autoApproveToolNames: null,
      mode: 'plan',
      accessMode: 'read-only',
      resolvedWriteRoots: [],
    };
    // Read-only stats allowed in plan/read-only
    assert.deepEqual(
      svc._decideDirectTurnPermission(
        planTurn,
        'call_mcp_tool',
        'execute',
        {
          name: 'call_mcp_tool',
          kind: 'execute',
          args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_inspect', Arguments: { mode: 'stats' } },
        },
        SINGLE_ALLOW
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    // Dry-run sync allowed in plan/read-only
    assert.deepEqual(
      svc._decideDirectTurnPermission(
        planTurn,
        'call_mcp_tool',
        'execute',
        {
          name: 'call_mcp_tool',
          kind: 'execute',
          args: {
            ServerName: 'workspace-kb_workspace-kb',
            ToolName: 'kb_inspect',
            Arguments: { mode: 'sync', dry_run: true },
          },
        },
        SINGLE_ALLOW
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    // A broken wrapper target must not fall through to a generic read approval.
    const write = { ServerName: 'workspace-kb', ToolName: 'kb_inspect', Arguments: { mode: 'sync' } };
    for (const rawInput of ['{invalid', { ...write, ToolName: 'kb_search' }]) {
      assert.deepEqual(
        svc._decideDirectTurnPermission(planTurn, 'call_mcp_tool', 'read',
          { name: 'call_mcp_tool', kind: 'read', args: write, rawInput }, SINGLE_ALLOW),
        { outcome: 'cancelled' }
      );
    }
    // Real sync DENIED in plan/read-only (even if ACP reports toolKind='read'!)
    assert.deepEqual(
      svc._decideDirectTurnPermission(
        planTurn,
        'call_mcp_tool',
        'execute',
        {
          name: 'call_mcp_tool',
          kind: 'execute',
          args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_inspect', Arguments: { mode: 'sync' } },
        },
        SINGLE_ALLOW
      ),
      { outcome: 'cancelled' }
    );
    assert.deepEqual(
      svc._decideDirectTurnPermission(
        planTurn,
        'mcp_workspace-kb_workspace-kb_kb_inspect',
        'read',
        { name: 'mcp_workspace-kb_workspace-kb_kb_inspect', kind: 'read', args: { mode: 'SYNC' } },
        SINGLE_ALLOW
      ),
      { outcome: 'cancelled' }
    );

    // Main chat plan mode: stats passes, real sync hard-denied (even with toolKind='read')
    const mockClient = { procEpoch: 9 };
    svc.client = mockClient;
    const chatSessionId = 'kb-chat-plan';
    const acpId = 'acp-kb-plan';
    const token = Symbol('kb-plan');
    svc.acpToDshSession.set(acpId, chatSessionId);
    svc.activeAcpSessionLeases.set(acpId, token);
    svc.activeChatTurns.set(chatSessionId, {
      acpSessionId: acpId,
      turnToken: token,
      mode: 'plan',
      abortController: new AbortController(),
    });
    const rec = svc._ensureSessionRecord(chatSessionId);
    rec.lastTurn = { deniedCount: 0 };

    assert.deepEqual(
      await svc._handlePermissionRequest(
        {
          sessionId: acpId,
          toolCall: {
            name: 'call_mcp_tool',
            kind: 'execute',
            args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_inspect', Arguments: { mode: 'relations' } },
          },
          options: SINGLE_ALLOW,
        },
        'req-kb-1',
        9,
        mockClient
      ),
      { outcome: 'selected', optionId: 'allow_once' }
    );
    assert.deepEqual(
      await svc._handlePermissionRequest(
        {
          sessionId: acpId,
          toolCall: {
            name: 'call_mcp_tool',
            kind: 'execute',
            args: { ServerName: 'workspace-kb_workspace-kb', ToolName: 'kb_inspect', Arguments: { mode: 'sync' } },
          },
          options: SINGLE_ALLOW,
        },
        'req-kb-2',
        9,
        mockClient
      ),
      { outcome: 'cancelled' }
    );
    assert.deepEqual(
      await svc._handlePermissionRequest(
        {
          sessionId: acpId,
          toolCall: {
            name: 'kb_inspect',
            kind: 'read',
            args: { mode: 'sync', dry_run: false },
          },
          options: SINGLE_ALLOW,
        },
        'req-kb-3',
        9,
        mockClient
      ),
      { outcome: 'cancelled' }
    );
    assert.equal(rec.lastTurn.deniedCount, 2);
  } finally {
    svc.dispose();
  }
});
