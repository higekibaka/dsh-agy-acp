import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AgyAcpService } = require('../src/service.js');
const {
  createAgyAcpAdapter,
  extractLatestUserPromptBlocks,
  resolveSessionHostContext,
  readHostPlanMode,
  CONTEXT_RESET_NOTICE,
} = require('../src/adapter.js');
const { PROVIDER_ID } = require('../src/protocol.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, 'mock-acp-server.mjs');

function createTestHarness({
  config = {},
  cwd = 'O:\\AI\\workspace-demo',
  planModeService = null,
  planActive = false,
} = {}) {
  const service = new AgyAcpService({
    config: {
      agyExecutable: process.execPath,
      ...config,
    },
    spawnArgs: [MOCK_SERVER],
  });

  const sessionsById = new Map([
    ['dsh-sess-1', { id: 'dsh-sess-1', session: { id: 'dsh-sess-1' } }],
  ]);

  const ctx = {
    get(name) {
      if (name === 'agents') {
        return { get: (id) => sessionsById.get(id) };
      }
      if (name === 'workingDirectory') {
        return {
          defaultDirectory: 'O:\\AI\\default-dir',
          get: (session) => (session?.id === 'dsh-sess-1' ? cwd : 'O:\\AI\\fallback'),
        };
      }
      if (name === 'planMode') {
        if (planModeService) return planModeService;
        return {
          get: (agent) => ({ active: Boolean(planActive && agent?.id === 'dsh-sess-1') }),
        };
      }
      if (name === 'attachments') {
        return {
          readImageRequest: async (ref, target) => ({
            mediaType: ref.mimeType || 'image/jpeg',
            data: Buffer.from(`req-img:${ref.id}:${target.width}x${target.height}`),
          }),
        };
      }
      if (name === 'llm') {
        return {
          fileRequestText: (ref) => `[DSH File Handle: ${ref.name} (${ref.size}B)]`,
        };
      }
      return undefined;
    },
  };

  const adapter = createAgyAcpAdapter(ctx, service);
  return { service, adapter, ctx };
}

async function collectChunks(iterable) {
  const chunks = [];
  for await (const chunk of iterable) {
    chunks.push(chunk);
  }
  return chunks;
}

test('Route A ToS 6(b) strict whitelist: rejects all 6 harness source.kind injections after real user turn & strips system-reminder', async () => {
  const { service, adapter } = createTestHarness({ cwd: 'O:\\AI\\proj-a', planActive: false });
  try {
    const prepared = await adapter.prepareCall(PROVIDER_ID, 'gemini-4-hydrogen-low');
    assert.equal(prepared.model.provider, PROVIDER_ID);
    assert.equal(prepared.model.id, 'gemini-4-hydrogen-low');

    const chunks = await collectChunks(
      prepared.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-hydrogen-low',
        sessionId: 'dsh-sess-1',
        system: 'SECRET_DSH_SYSTEM_PROMPT_MUST_NOT_LEAK',
        tools: [
          {
            name: 'dsh_bash',
            description: 'DSH host bash tool MUST NOT LEAK',
            parameters: { type: 'object', properties: {} },
          },
        ],
        toolHistory: { tools: [{ name: 'dsh_read', description: 'NO_LEAK', parameters: {} }], updates: [] },
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'DSH_LEADING_SYSTEM_NO_LEAK' }] },
          { role: 'user', content: [{ type: 'text', text: 'OLD_TURN_NO_REPLAY' }], source: { kind: 'user' } },
          { role: 'assistant', content: [{ type: 'text', text: 'OLD_REPLY' }] },
          { role: 'developer', content: [{ type: 'text', text: 'DEV_PROMPT_NO_LEAK' }] },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text:
                  '<system-reminder>HIDDEN_REMINDER_NO_LEAK</system-reminder>\n[echo-prompt] real user question\nCurrent runtime context. This snapshot supersedes earlier runtime-context snapshots.\nCWD=O:/AI',
              },
              { type: 'image', attachment: { id: 'img-1', mimeType: 'image/png', width: 4096, height: 2048 } },
              { type: 'file', attachment: { name: 'notes.md', size: 128 } },
            ],
            source: { kind: 'user' },
          },
          // All 6 DSH harness-injected user-role messages placed AFTER the genuine user turn:
          { role: 'user', content: [{ type: 'text', text: 'AGENT_INSTRUCTIONS_LEAK' }], source: { kind: 'agent-instructions' } },
          { role: 'user', content: [{ type: 'text', text: 'SKILL_CATALOG_LEAK' }], source: { kind: 'skill-catalog' } },
          { role: 'user', content: [{ type: 'text', text: 'PLAN_MODE_LEAK' }], source: { kind: 'plan-mode' } },
          { role: 'user', content: [{ type: 'text', text: 'PLUGIN_PROMPT_LEAK' }], source: { kind: 'plugin' } },
          { role: 'user', content: [{ type: 'text', text: 'MODEL_SELECTION_LEAK' }], source: { kind: 'model-selection' } },
          { role: 'user', content: [{ type: 'text', text: 'RUNTIME_CONTEXT_LEAK' }], source: { kind: 'runtime-context' } },
        ],
      })
    );

    const textDeltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
    const echoed = JSON.parse(textDeltas);

    assert.equal(echoed.cwd, 'O:\\AI\\proj-a');
    assert.equal(echoed.modelId, 'gemini-4-hydrogen-low');
    assert.equal(echoed.modeId, 'default');
    assert.equal(echoed.prompt.length, 3);
    assert.deepEqual(echoed.prompt[0], { type: 'text', text: '[echo-prompt] real user question' });
    // Real DSH readImageRequest API with 2048px long-edge scaling
    assert.equal(echoed.prompt[1].type, 'image');
    assert.equal(echoed.prompt[1].mimeType, 'image/png');
    assert.equal(
      Buffer.from(echoed.prompt[1].data, 'base64').toString('utf8'),
      'req-img:img-1:2048x1024'
    );
    // Real DSH ctx.llm.fileRequestText API
    assert.deepEqual(echoed.prompt[2], { type: 'text', text: '[DSH File Handle: notes.md (128B)]' });

    const serialized = JSON.stringify(echoed);
    for (const forbidden of [
      'SECRET_DSH_SYSTEM_PROMPT',
      'DSH_LEADING_SYSTEM',
      'dsh_bash',
      'HIDDEN_REMINDER_NO_LEAK',
      'Current runtime context',
      'AGENT_INSTRUCTIONS_LEAK',
      'SKILL_CATALOG_LEAK',
      'PLAN_MODE_LEAK',
      'PLUGIN_PROMPT_LEAK',
      'MODEL_SELECTION_LEAK',
      'RUNTIME_CONTEXT_LEAK',
      'OLD_TURN_NO_REPLAY',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Must not leak ${forbidden}`);
    }

    const usageChunk = chunks.find((c) => c.type === 'usage');
    assert.ok(usageChunk);
    assert.deepEqual(usageChunk.usage, {
      inputTokens: 1200,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      outputTokens: 150,
      reasoningTokens: 40,
      totalTokens: 2150,
    });
    assert.deepEqual(chunks[chunks.length - 1], { type: 'finish', reason: { kind: 'stop' } });
  } finally {
    service.dispose();
  }
});

test('extractLatestUserPromptBlocks stops at latest genuine user message and NEVER replays an earlier turn when sanitized empty', async () => {
  const { service, adapter, ctx } = createTestHarness();
  try {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'OLD_PROMPT_DELETE_X' }], source: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: 'Deleted X.' }] },
      {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>ONLY_REMINDER</system-reminder>' }],
        source: { kind: 'user' },
      },
    ];
    const blocks = await extractLatestUserPromptBlocks(messages, ctx);
    assert.deepEqual(blocks, []);

    // Trailing assistant boundary stops scan immediately (no historical replay)
    const afterAssistant = [
      { role: 'user', content: [{ type: 'text', text: 'OLD_PROMPT_DELETE_X' }], source: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      { role: 'user', content: [{ type: 'text', text: 'ONLY_PLUGIN_INJECT' }], source: { kind: 'plugin' } },
    ];
    assert.deepEqual(await extractLatestUserPromptBlocks(afterAssistant, ctx), []);

    // When any message has `source`, untagged user message without `source` is rejected
    const mixedSource = [
      { role: 'user', content: [{ type: 'text', text: 'PREV' }], source: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
      { role: 'user', content: [{ type: 'text', text: 'UNTAGGED_INJECTION' }] },
    ];
    assert.deepEqual(await extractLatestUserPromptBlocks(mixedSource, ctx), []);

    // Cross-block, nested, unclosed <system-reminder> stripping + skips image/file inside reminder
    let imageReadCalledInsideReminder = false;
    const ctxSpy = {
      get(name) {
        if (name === 'attachments') {
          return {
            readImageRequest: async () => {
              imageReadCalledInsideReminder = true;
              return { mediaType: 'image/png', data: Buffer.from('x') };
            },
          };
        }
        return ctx.get(name);
      },
    };
    const crossBlock = [
      {
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'Keep A <system-reminder>drop1 <system-reminder>nested' },
          { type: 'image', attachment: { id: 'hidden-img', mimeType: 'image/png' } },
          { type: 'file', attachment: { name: 'hidden.txt', size: 10 } },
          { type: 'text', text: ' still-dropped </system-reminder> still-outer </system-reminder> Keep B' },
          { type: 'text', text: ' Keep C <system-reminder>unclosed tail' },
          { type: 'text', text: ' must also be dropped' },
        ],
      },
    ];
    const cleaned = await extractLatestUserPromptBlocks(crossBlock, ctxSpy);
    assert.equal(imageReadCalledInsideReminder, false, 'Must skip image attachment inside open <system-reminder>');
    assert.deepEqual(cleaned, [
      { type: 'text', text: 'Keep A' },
      { type: 'text', text: 'Keep B' },
      { type: 'text', text: 'Keep C' },
    ]);

    const chunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages,
      })
    );
    assert.equal(service.client, null, 'Must not dispatch empty sanitized turn to AGY');
    assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }]);
  } finally {
    service.dispose();
  }
});

test('resolveImageBlockToAcp NEVER reads local disk directly and enforces MIME + 1 MiB cap', async () => {
  const realFileOnDisk = path.join(__dirname, 'mock-acp-server.mjs');
  const ctxNoAttachments = { get: () => undefined };
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'image', attachment: { path: realFileOnDisk, name: 'secret.png', mimeType: 'image/png' } },
        { type: 'image', data: Buffer.from('not-image').toString('base64'), mimeType: 'text/html', name: 'bad-mime' },
        { type: 'image', data: Buffer.alloc(1024 * 1024 + 8).toString('base64'), mimeType: 'image/png', name: 'huge.png' },
        { type: 'image', data: Buffer.from('ok-img').toString('base64'), mimeType: 'image/webp', name: 'ok.webp' },
      ],
    },
  ];
  const blocks = await extractLatestUserPromptBlocks(messages, ctxNoAttachments);
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text, /secret\.png/);
  assert.equal(blocks[1].type, 'text');
  assert.match(blocks[1].text, /omitted/);
  assert.equal(blocks[2].type, 'text');
  assert.match(blocks[2].text, /omitted/);
  assert.equal(blocks[3].type, 'image');
  assert.equal(blocks[3].mimeType, 'image/webp');
});

test('AgyAcpAdapter never emits tool-call chunks and toggles tool progress inside reasoning-delta', async () => {
  const { service, adapter } = createTestHarness({
    config: { showToolProgressInReasoning: true },
  });
  try {
    const chunksWithProgress = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[read-tool]' }] }],
      })
    );

    assert.equal(
      chunksWithProgress.some(
        (c) =>
          c.type === 'tool-call-delta' ||
          (c.type === 'block-start' && c.blockType === 'tool-call') ||
          (c.type === 'block-end' && c.block?.type === 'tool-call')
      ),
      false
    );

    const reasoningText = chunksWithProgress
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('');
    assert.match(reasoningText, /(?:^|\n)- \[AGY Tool\] read_file: File sample\.txt \(in_progress\)\n/);
    assert.match(reasoningText, /\n- \[AGY Tool\] read_file: File O:\/AI\/sample\.txt \(completed\)\n/);
    assert.doesNotMatch(reasoningText, /File \/O:\/AI\/sample\.txt/);

    service.applyConfig({
      agyExecutable: process.execPath,
      showToolProgressInReasoning: false,
    });

    const chunksNoProgress = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[read-tool]' }] }],
      })
    );
    const reasoningText2 = chunksNoProgress
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('');
    assert.doesNotMatch(reasoningText2, /\[AGY Tool\]/);
  } finally {
    service.dispose();
  }
});

test('Auxiliary options.purpose never launches AGY: returns cached session_info_update title or empty stop', async () => {
  const { service, adapter } = createTestHarness();
  try {
    // 1. Before any title update, auxiliary call returns empty stop without spawning AGY
    const emptyAux = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-hydrogen-low',
        sessionId: 'dsh-sess-1',
        purpose: 'session-title',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize title' }] }],
      })
    );
    assert.equal(service.client, null, 'Must not spawn agy acp for auxiliary call');
    assert.deepEqual(emptyAux, [{ type: 'finish', reason: { kind: 'stop' } }]);

    // 2. Main turn receives `session_info_update.title`
    await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[emit-title]' }] }],
      })
    );
    assert.equal(service.getSessionTitle('dsh-sess-1'), 'Cached ACP Title');
    const turnsBefore = service.getSessionSnapshot('dsh-sess-1').usage.turns;

    // 3. Subsequent `/title/i` auxiliary call instantaneously returns cached title without touching ACP
    const titledAux = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-hydrogen-low',
        sessionId: 'dsh-sess-1',
        purpose: 'session-title',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Generate title' }] }],
      })
    );
    const titleText = titledAux.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
    assert.equal(titleText, 'Cached ACP Title');
    assert.equal(service.getSessionSnapshot('dsh-sess-1').usage.turns, turnsBefore);

    // 4. Non-title auxiliary purpose (e.g. compaction) returns empty stop (NEVER returns cached title)
    const nonTitleAux = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-hydrogen-low',
        sessionId: 'dsh-sess-1',
        purpose: 'compaction-summary',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Compact history' }] }],
      })
    );
    assert.deepEqual(nonTitleAux, [{ type: 'finish', reason: { kind: 'stop' } }]);
  } finally {
    service.dispose();
  }
});

test('planMode strict 3-state fails CLOSED on unknown/null/empty/undefined/unknown-mode shapes', async () => {
  for (const badState of [null, undefined, {}, { active: undefined }, { mode: 'mystery' }, { unknownKey: 123 }, 'plan']) {
    const h = createTestHarness({
      config: { defaultMode: 'auto' },
      planModeService: { get: () => badState },
    });
    try {
      const chunks = await collectChunks(
        h.adapter.stream({
          provider: PROVIDER_ID,
          model: 'gemini-4-neon-high',
          sessionId: 'dsh-sess-1',
          messages: [{ role: 'user', content: [{ type: 'text', text: '[echo-prompt] check 3-state' }] }],
        })
      );
      const echoed = JSON.parse(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''));
      assert.equal(echoed.modeId, 'plan', `Expected fail-closed plan for ${JSON.stringify(badState)}`);
    } finally {
      h.service.dispose();
    }
  }
});

test('planMode reads pm.get(agent) (.pending/.selected/.active) and fails CLOSED to plan on error', async () => {
  // Pending state -> forces plan
  const h1 = createTestHarness({
    config: { defaultMode: 'auto' },
    planModeService: {
      get: (agent) => {
        assert.equal(agent?.id, 'dsh-sess-1');
        return { pending: true };
      },
    },
  });
  try {
    const chunks = await collectChunks(
      h1.adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[echo-prompt] check pending plan' }] }],
      })
    );
    const echoed = JSON.parse(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''));
    assert.equal(echoed.modeId, 'plan');
  } finally {
    h1.service.dispose();
  }

  // Throwing planMode service -> fail-closed to plan (never falls open to defaultMode:'auto')
  const h2 = createTestHarness({
    config: { defaultMode: 'auto' },
    planModeService: {
      get: () => {
        throw new Error('planMode internal failure');
      },
    },
  });
  try {
    const chunks = await collectChunks(
      h2.adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[echo-prompt] check fail-closed' }] }],
      })
    );
    const echoed = JSON.parse(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''));
    assert.equal(echoed.modeId, 'plan');
  } finally {
    h2.service.dispose();
  }
});

test('Resume failure emits contextReset notice in reasoning-delta; stopReason maps max_tokens, refusal, and abort', async () => {
  const { service, adapter } = createTestHarness();
  try {
    // Seed unresumable session mapping
    service.sessionMappings.set('dsh-sess-1', {
      acpSessionId: 'missing-old-session',
      cwd: 'O:\\AI\\workspace-demo',
      modelId: 'gemini-4-neon-high',
      modeId: 'default',
      updatedAt: Date.now(),
    });

    const resetChunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[stop-max-tokens]' }] }],
      })
    );
    const reasoning = resetChunks
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('');
    assert.ok(reasoning.includes(CONTEXT_RESET_NOTICE));
    assert.equal(service.getSessionSnapshot('dsh-sess-1').contextReset, true);
    assert.deepEqual(resetChunks[resetChunks.length - 1], {
      type: 'finish',
      reason: { kind: 'max-tokens' },
    });

    // Refusal maps to error finish
    const refusalChunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[stop-refusal]' }] }],
      })
    );
    const refusalFinish = refusalChunks[refusalChunks.length - 1];
    assert.equal(refusalFinish.type, 'finish');
    assert.equal(refusalFinish.reason.kind, 'error');
    assert.equal(refusalFinish.reason.failure.code, 'REFUSAL');

    // AbortSignal maps to aborted finish
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const cancelledChunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: '[slow-cancel]' }] }],
      })
    );
    assert.equal(cancelledChunks[cancelledChunks.length - 1].reason.kind, 'aborted');
  } finally {
    service.dispose();
  }
});

test('AgyAcpAdapter explicitly implements all 7 host LlmAdapter methods even without base class', async () => {
  const { service, adapter } = createTestHarness();
  try {
    for (const method of [
      'providerInfo',
      'providerRetryPolicy',
      'imageRequestPricing',
      'imageRequestTarget',
      'listModels',
      'resolveModel',
      'prepareCall',
    ]) {
      assert.equal(typeof adapter[method], 'function', `missing LlmAdapter method: ${method}`);
    }
    assert.equal(adapter.providerRetryPolicy(PROVIDER_ID), undefined);
    assert.equal(adapter.imageRequestPricing(PROVIDER_ID, 'gemini-4-neon-high'), undefined);
    assert.deepEqual(
      adapter.imageRequestTarget(PROVIDER_ID, 'gemini-4-neon-high', {
        width: 1920,
        height: 1080,
        bytes: 5 * 1024 * 1024,
      }),
      { width: 1920, height: 1080, maxBytes: 1024 * 1024 }
    );
    assert.throws(() => adapter.providerRetryPolicy('other-provider'), /Unknown Antigravity ACP provider/);
  } finally {
    service.dispose();
  }
});

test('Cordis 4 non-injected property guard: ctx.get() returning undefined never falls through to throwing ctx.planMode', () => {
  const cordisLikeCtx = {
    get(name) {
      if (name === 'agents') {
        return {
          get: () => undefined,
          currentInitiator: () => ({
            id: 'sess-real',
            session: { id: 'sess-real', header: { cwd: 'O:\\AI' } },
          }),
        };
      }
      if (name === 'workingDirectory') {
        return {
          defaultDirectory: 'C:\\Users\\demo\\.dsh\\profiles\\desktop',
          get: (session) => session?.header?.cwd || 'C:\\Users\\demo\\.dsh\\profiles\\desktop',
        };
      }
      return undefined;
    },
    get planMode() {
      throw new Error('cannot get property "planMode" without inject');
    },
    get sessionProjections() {
      throw new Error('cannot get property "sessionProjections" without inject');
    },
    get agents() {
      throw new Error('cannot get property "agents" without inject');
    },
    get workingDirectory() {
      throw new Error('cannot get property "workingDirectory" without inject');
    },
  };

  const resolved = resolveSessionHostContext(cordisLikeCtx, 'sess-real');
  assert.equal(resolved.cwd, 'O:\\AI');
  assert.equal(resolved.planMode, false);
});

test('readHostPlanMode falls back to sessionProjections when planMode is isolated (DSH desktop matrix)', async () => {
  const sessionObj = { id: 'desktop-sess-1' };
  const agentBase = { id: 'desktop-sess-1', session: sessionObj };

  // 1. Direct planMode service still takes priority over sessionProjections
  let projCalled = false;
  const ctxBoth = {
    get(name) {
      if (name === 'planMode') return { get: () => ({ active: false, pending: false }) };
      if (name === 'sessionProjections') {
        return {
          snapshot() {
            projCalled = true;
            return { asOfSeq: 1, values: { plan: { active: true, pending: false } } };
          },
        };
      }
      return undefined;
    },
  };
  assert.equal(readHostPlanMode(ctxBoth, agentBase), false);
  assert.equal(projCalled, false, 'Must not query sessionProjections when planMode service is present');

  // 2. agent.ctx.sessionProjections takes priority over host ctx.sessionProjections
  const seenCalls = [];
  const agentWithProj = {
    ...agentBase,
    ctx: {
      get(name) {
        if (name === 'sessionProjections') {
          return {
            snapshot(sess, keys) {
              seenCalls.push({ src: 'agent.ctx', sess, keys });
              return { asOfSeq: 10, values: { plan: { active: true, pending: false } } };
            },
          };
        }
        return undefined;
      },
    },
  };
  const hostCtxFallback = {
    get(name) {
      if (name === 'sessionProjections') {
        return {
          snapshot(sess, keys) {
            seenCalls.push({ src: 'ctx', sess, keys });
            return { asOfSeq: 10, values: { plan: { active: false, pending: false } } };
          },
        };
      }
      return undefined;
    },
  };
  assert.equal(readHostPlanMode(hostCtxFallback, agentWithProj), true);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].src, 'agent.ctx');
  assert.equal(seenCalls[0].sess, sessionObj);
  assert.deepEqual(seenCalls[0].keys, ['plan']);

  // 3. Full projection state matrix on host ctx (planMode isolated -> undefined)
  const makeProjCtx = (snapshotFn) => ({
    get(name) {
      if (name === 'planMode') return undefined;
      if (name === 'sessionProjections') return { snapshot: snapshotFn };
      return undefined;
    },
  });

  // Explicit non-plan
  assert.equal(
    readHostPlanMode(
      makeProjCtx((sess, keys) => {
        assert.equal(sess, sessionObj);
        assert.deepEqual(keys, ['plan']);
        return { asOfSeq: 1, values: { plan: { active: false, pending: false } } };
      }),
      agentBase
    ),
    false
  );
  // active: true
  assert.equal(
    readHostPlanMode(
      makeProjCtx(() => ({ asOfSeq: 2, values: { plan: { active: true, pending: false } } })),
      agentBase
    ),
    true
  );
  // pending: true
  assert.equal(
    readHostPlanMode(
      makeProjCtx(() => ({ asOfSeq: 3, values: { plan: { active: false, pending: true } } })),
      agentBase
    ),
    true
  );
  // active: true && pending: true
  assert.equal(
    readHostPlanMode(
      makeProjCtx(() => ({ asOfSeq: 4, values: { plan: { active: true, pending: true } } })),
      agentBase
    ),
    true
  );

  // 4. Absent planMode + absent sessionProjections / unregistered 'plan' key / missing agent.session -> false
  assert.equal(readHostPlanMode({ get: () => undefined }, agentBase), false);
  assert.equal(
    readHostPlanMode(
      makeProjCtx(() => ({ asOfSeq: 5, values: {} })),
      agentBase
    ),
    false,
    'Unregistered plan projection key (minimal preset) must return false'
  );
  assert.equal(
    readHostPlanMode(
      makeProjCtx(() => ({ asOfSeq: 5, values: { plan: { active: true, pending: false } } })),
      { id: 'no-session-agent' }
    ),
    false,
    'Missing agent.session cannot invoke snapshot and stays compatible (false)'
  );
  assert.equal(
    readHostPlanMode(
      makeProjCtx(() => ({ asOfSeq: 5, values: { plan: { active: true, pending: false } } })),
      null
    ),
    false
  );

  // 5. Fail-closed on errors, corrupted snapshot shape, corrupted service, or dirty non-boolean values
  assert.equal(
    readHostPlanMode(
      makeProjCtx(() => {
        throw new Error('projection store failure');
      }),
      agentBase
    ),
    true
  );
  assert.equal(
    readHostPlanMode(
      {
        get(name) {
          if (name === 'sessionProjections') throw new Error('getter explosion');
          return undefined;
        },
      },
      agentBase
    ),
    true
  );
  assert.equal(
    readHostPlanMode({ get: (n) => (n === 'sessionProjections' ? 'corrupted' : undefined) }, agentBase),
    true
  );
  assert.equal(
    readHostPlanMode({ get: (n) => (n === 'sessionProjections' ? {} : undefined) }, agentBase),
    true
  );

  for (const badSnap of [
    null,
    undefined,
    [],
    {},
    { asOfSeq: 6, values: null },
    { asOfSeq: 6, values: [] },
    { asOfSeq: 6, values: { plan: null } },
    { asOfSeq: 6, values: { plan: undefined } },
    { asOfSeq: 6, values: { plan: {} } },
    { asOfSeq: 6, values: { plan: { active: undefined, pending: false } } },
    { asOfSeq: 6, values: { plan: { active: 'false', pending: false } } },
    { asOfSeq: 6, values: { plan: { active: 0, pending: false } } },
    { asOfSeq: 6, values: { plan: { active: false, pending: 'no' } } },
  ]) {
    assert.equal(
      readHostPlanMode(makeProjCtx(() => badSnap), agentBase),
      true,
      `Expected fail-closed true for bad snapshot: ${JSON.stringify(badSnap)}`
    );
  }

  // 6. End-to-end AgyAcpAdapter.stream() verification with isolated planMode & host sessionProjections
  const runDesktopStream = async (snapshotFn) => {
    const service = new AgyAcpService({
      config: { agyExecutable: process.execPath, defaultMode: 'auto' },
      spawnArgs: [MOCK_SERVER],
    });
    const ctx = {
      get(name) {
        if (name === 'agents') return { get: (id) => (id === 'dsh-desktop-1' ? { id, session: { id } } : undefined) };
        if (name === 'workingDirectory') return { get: () => 'O:\\AI\\desktop-demo' };
        if (name === 'planMode') return undefined; // isolated in preset group
        if (name === 'sessionProjections') return { snapshot: snapshotFn };
        return undefined;
      },
    };
    const adapter = createAgyAcpAdapter(ctx, service);
    try {
      const chunks = await collectChunks(
        adapter.stream({
          provider: PROVIDER_ID,
          model: 'gemini-4-neon-high',
          sessionId: 'dsh-desktop-1',
          messages: [{ role: 'user', content: [{ type: 'text', text: '[echo-prompt] desktop plan check' }] }],
        })
      );
      return JSON.parse(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''));
    } finally {
      service.dispose();
    }
  };

  const activeEcho = await runDesktopStream(() => ({
    asOfSeq: 11,
    values: { plan: { active: true, pending: false } },
  }));
  assert.equal(activeEcho.modeId, 'plan');

  const pendingEcho = await runDesktopStream(() => ({
    asOfSeq: 12,
    values: { plan: { active: false, pending: true } },
  }));
  assert.equal(pendingEcho.modeId, 'plan');

  const inactiveEcho = await runDesktopStream(() => ({
    asOfSeq: 13,
    values: { plan: { active: false, pending: false } },
  }));
  assert.equal(inactiveEcho.modeId, 'auto');

  const errorEcho = await runDesktopStream(() => {
    throw new Error('snapshot crash');
  });
  assert.equal(errorEcho.modeId, 'plan');

  const unregisteredEcho = await runDesktopStream(() => ({
    asOfSeq: 14,
    values: {},
  }));
  assert.equal(unregisteredEcho.modeId, 'auto');
});
