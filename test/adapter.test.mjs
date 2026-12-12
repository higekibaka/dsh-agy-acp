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
  const imageTargets = [];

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
          readImageRequest: async (ref, target) => {
            imageTargets.push({ ref, target });
            return {
              mediaType: ref.mimeType || 'image/jpeg',
              data: Buffer.from(`req-img:${ref.id}:${target.width}x${target.height}`),
            };
          },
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
  return { service, adapter, ctx, imageTargets };
}

async function collectChunks(iterable) {
  const chunks = [];
  for await (const chunk of iterable) {
    chunks.push(chunk);
  }
  return chunks;
}

// Reject malformed requests before returning any bytes, just like the RC1 store.
function assertRc1ImageTarget(target, label = 'image target') {
  for (const key of ['width', 'height', 'maxImageBytes', 'imageTargetBytes']) {
    assert.ok(Number.isSafeInteger(target[key]) && target[key] > 0, `${label}.${key} must be a positive safe integer`);
  }
  assert.ok(target.imageTargetBytes <= target.maxImageBytes);
  assert.ok(target.maxImageBytes <= 1024 * 1024);
}

function createStrictRc1Attachments(seen) {
  return {
    get(name) {
      if (name !== 'attachments') return undefined;
      return {
        readImageRequest: async (ref, target) => {
          seen.push(target);
          assertRc1ImageTarget(target);
          return { mediaType: ref.mimeType || 'image/png', data: Buffer.from(`strict:${ref.id}`) };
        },
      };
    },
  };
}

test('@spawn Route A ToS 6(b) strict whitelist: rejects all 6 harness source.kind injections after real user turn & strips system-reminder', async () => {
  const { service, adapter, imageTargets } = createTestHarness({ cwd: 'O:\\AI\\proj-a', planActive: false });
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
    // The streaming path hands the same RC1 caps to attachments.readImageRequest.
    assert.equal(imageTargets.length, 1);
    assertRc1ImageTarget(imageTargets[0].target, 'stream image target');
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
test('RC1 attachment reads retain images across geometry edge cases', async () => {
  const seen = [];
  const ctx = createStrictRc1Attachments(seen);

  const cases = [
    { ref: { id: 'landscape', mimeType: 'image/png', width: 4096, height: 2048 }, width: 2048, height: 1024 },
    { ref: { id: 'portrait', mimeType: 'image/webp', width: 1000, height: 4000 }, width: 512, height: 2048 },
    { ref: { id: 'extreme', mimeType: 'image/jpeg', width: 10000, height: 400 }, width: 2048, height: 82 },
    { ref: { id: 'tiny', mimeType: 'image/png', width: 1, height: 1 }, width: 1, height: 1 },
    { ref: { id: 'exact', mimeType: 'image/png', width: 2048, height: 2048 }, width: 2048, height: 2048 },
    { ref: { id: 'no-geometry', mimeType: 'image/png' }, width: 2048, height: 2048 },
    { ref: { id: 'nan-geometry', mimeType: 'image/png', width: Number.NaN, height: Number.NaN }, width: 2048, height: 2048 },
    { ref: { id: 'zero-geometry', mimeType: 'image/png', width: 0, height: -8 }, width: 2048, height: 2048 },
    { ref: { id: 'float-geometry', mimeType: 'image/png', width: 10.5, height: 4.5 }, width: 2048, height: 2048 },
  ];

  for (const item of cases) {
    const blocks = await extractLatestUserPromptBlocks(
      [{ role: 'user', content: [{ type: 'image', attachment: item.ref }] }],
      ctx
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'image', item.ref.id + ': the image must reach AGY, never the placeholder text');
    assert.equal(Buffer.from(blocks[0].data, 'base64').toString('utf8'), 'strict:' + item.ref.id);
  }

  assert.equal(seen.length, cases.length);
  cases.forEach((item, index) => {
    const target = seen[index];
    assertRc1ImageTarget(target, item.ref.id);
    assert.equal(target.width, item.width, item.ref.id + ': width');
    assert.equal(target.height, item.height, item.ref.id + ': height');
    assert.equal(target.maxImageBytes, 1024 * 1024, item.ref.id + ': hard cap keeps the plugin 1 MiB limit');
    assert.equal(target.imageTargetBytes, target.maxImageBytes);
    assert.equal(target.maxBytes, target.maxImageBytes, item.ref.id + ': legacy alias mirrors the hard cap');
  });
});

test('image projection matches the exact target used to read an ACP attachment', async () => {
  const { service, adapter } = createTestHarness();
  try {
    const seen = [];
    const ctx = createStrictRc1Attachments(seen);
    for (const bytes of [1, 300000, 5 * 1024 * 1024, NaN, undefined]) {
      const ref = { id: 'portrait', width: 1600, height: 3200, bytes };
      const target = adapter.imageRequestTarget(PROVIDER_ID, 'gemini-4-neon-high', ref);
      const blocks = await extractLatestUserPromptBlocks([{ role: 'user', content: [{ type: 'image', attachment: ref }] }], ctx);
      assert.equal(blocks[0].type, 'image');
      assert.deepEqual(target, seen.pop());
      assert.deepEqual([target.width, target.height], [1024, 2048]);
    }
    assert.throws(() => adapter.imageRequestTarget('other-provider', 'gemini-4-neon-high', {}), /Unknown Antigravity ACP provider/);
  } finally {
    service.dispose();
  }
});

test('@spawn AgyAcpAdapter never emits tool-call chunks, defaults showToolProgressInReasoning to false, and allows opt-in toggle', async () => {
  const { service, adapter } = createTestHarness();
  try {
    // Default config keeps reasoning stream clean (showToolProgressInReasoning === false)
    assert.equal(service.config.showToolProgressInReasoning, false);
    const chunksDefault = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[read-tool]' }] }],
      })
    );
    assert.equal(
      chunksDefault.some(
        (c) =>
          c.type === 'tool-call-delta' ||
          (c.type === 'block-start' && c.blockType === 'tool-call') ||
          (c.type === 'block-end' && c.block?.type === 'tool-call')
      ),
      false
    );
    const defaultReasoningText = chunksDefault
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('');
    assert.doesNotMatch(defaultReasoningText, /\[AGY Tool\]/);
    assert.equal(service.getSessionSnapshot('dsh-sess-1').tools.length, 1);

    // Manually enabling showToolProgressInReasoning appends compact lines while still emitting zero tool-call chunks
    service.applyConfig({
      agyExecutable: process.execPath,
      showToolProgressInReasoning: true,
    });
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

test('@spawn Multi-hop tool loop scales host usage prompt tokens to contextUsed while preserving true billing totals in sidebar snapshot', async () => {
  const { service, adapter } = createTestHarness();
  try {
    const chunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[multi-hop-usage]' }] }],
      })
    );

    // Zero tool-call chunks and zero [AGY Tool] lines in reasoning by default
    assert.equal(
      chunks.some(
        (c) =>
          c.type === 'tool-call-delta' ||
          (c.type === 'block-start' && c.blockType === 'tool-call')
      ),
      false
    );
    const reasoning = chunks
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('');
    assert.doesNotMatch(reasoning, /\[AGY Tool\]/);

    // Emitted host usage is normalized proportionally to contextUsed = 60,000
    const usageChunk = chunks.find((c) => c.type === 'usage');
    assert.ok(usageChunk);
    assert.deepEqual(usageChunk.usage, {
      inputTokens: 12000,
      cacheReadTokens: 48000,
      cacheWriteTokens: 0,
      outputTokens: 5000,
      reasoningTokens: 1200,
      totalTokens: 65000,
    });
    assert.equal(
      usageChunk.usage.inputTokens +
        usageChunk.usage.cacheReadTokens +
        usageChunk.usage.cacheWriteTokens,
      60000
    );

    // Sidebar snapshot (`rec.usage` and `lastTurn.usage`) preserves full unscaled billing totals
    const snap = service.getSessionSnapshot('dsh-sess-1');
    assert.equal(snap.usage.contextUsed, 60000);
    assert.equal(snap.usage.contextSize, 1048576);
    assert.equal(snap.usage.totalInput, 220000);
    assert.equal(snap.usage.cacheRead, 880000);
    assert.equal(snap.usage.cacheWrite, 0);
    assert.equal(snap.usage.totalOutput, 5000);
    assert.equal(snap.usage.thinking, 1200);
    assert.equal(snap.usage.totalTokens, 1105000);
    assert.deepEqual(snap.lastTurn.usage, {
      inputTokens: 220000,
      cacheReadTokens: 880000,
      cacheWriteTokens: 0,
      outputTokens: 5000,
      reasoningTokens: 1200,
      totalTokens: 1105000,
    });

    // Subsequent turn WITHOUT usage_update must NOT reuse stale contextUsed from turn 1
    const turn2Chunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'dsh-sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[echo-prompt] turn-2' }] }],
      })
    );
    const turn2Usage = turn2Chunks.find((c) => c.type === 'usage');
    assert.ok(turn2Usage);
    assert.deepEqual(turn2Usage.usage, {
      inputTokens: 1200,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      outputTokens: 150,
      reasoningTokens: 40,
      totalTokens: 2150,
    });
  } finally {
    service.dispose();
  }
});

test('@spawn Auxiliary options.purpose never launches AGY: returns cached session_info_update title or empty stop', async () => {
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

test('@spawn planMode strict 3-state fails CLOSED on unknown/null/empty/undefined/unknown-mode shapes', async () => {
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

test('@spawn planMode reads pm.get(agent) (.pending/.selected/.active) and fails CLOSED to plan on error', async () => {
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

test('@spawn Resume failure emits contextReset notice in reasoning-delta; stopReason maps max_tokens, refusal, and abort', async () => {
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
      {
        width: 1920,
        height: 1080,
        maxImageBytes: 1024 * 1024,
        imageTargetBytes: 1024 * 1024,
        maxBytes: 1024 * 1024,
      }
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

test('@spawn readHostPlanMode falls back to sessionProjections when planMode is isolated (DSH desktop matrix)', async () => {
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

test('Pure in-memory chatTurnProvider extensions: acceptMessage relay gate, mcpServers/autoApprove/preamble forwarding, and guaranteed dispose()', async () => {
  const createMockAcpClient = () => {
    const updateListeners = new Map();
    const calls = { newSession: [], prompt: [], setModel: [], setMode: [] };
    return {
      calls,
      procEpoch: 1,
      isAlive: true,
      onExit() {},
      async ensureReady() {},
      async newSession(opts) {
        calls.newSession.push(opts);
        return {
          sessionId: `acp-mem-${calls.newSession.length}`,
          models: { currentModelId: 'gemini-4-neon-high', availableModels: [] },
          modes: { currentModeId: 'default' },
        };
      },
      async resumeSession(opts) {
        return {
          sessionId: opts.sessionId,
          models: { currentModelId: 'gemini-4-neon-high' },
          modes: { currentModeId: 'default' },
        };
      },
      async setModel(opts) {
        calls.setModel.push(opts);
      },
      async setMode(opts) {
        calls.setMode.push(opts);
      },
      onSessionUpdate(acpSessionId, fn) {
        updateListeners.set(acpSessionId, fn);
        return () => updateListeners.delete(acpSessionId);
      },
      async prompt({ sessionId, prompt, signal }) {
        calls.prompt.push({ sessionId, prompt });
        const emit = updateListeners.get(sessionId);
        if (prompt.some((b) => typeof b.text === 'string' && b.text.includes('[throw-turn]'))) {
          throw new Error('simulated turn failure');
        }
        if (prompt.some((b) => typeof b.text === 'string' && b.text.includes('[slow-abort]'))) {
          await new Promise((resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' }));
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        if (prompt.some((b) => typeof b.text === 'string' && b.text.includes('[hold-turn]'))) {
          await new Promise((resolve) => {
            calls.releaseHeldTurn = resolve;
          });
        }
        emit?.({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(prompt) },
        });
        return { stopReason: 'end_turn' };
      },
      cancelSession() {},
      async closeSession() {},
      dispose() {},
    };
  };

  const mockClient = createMockAcpClient();
  const service = new AgyAcpService({
    config: { defaultMode: 'default' },
    clientFactory: () => mockClient,
  });

  const baseCtx = {
    get(name) {
      if (name === 'agents') {
        return { get: (id) => (id === 'coord-mem-1' ? { id, session: { id } } : undefined) };
      }
      if (name === 'workingDirectory') {
        return { get: () => 'O:\\AI\\mem-demo' };
      }
      if (name === 'planMode') {
        return { get: () => ({ active: false }) };
      }
      return undefined;
    },
  };
  const adapter = createAgyAcpAdapter(baseCtx, service);

  try {
    // 1. Throwing provider does not break other providers; duplicate server names deduplicated; unregister works
    const badUnreg = service.registerChatTurnProvider('broken-provider', () => {
      throw new Error('provider exploded');
    });
    let disposeCount = 0;
    let providerCallCount = 0;
    const coordSrv = {
      name: 'dsh_swarm_coord_11223344',
      command: process.execPath,
      args: ['entry.js', '--role', 'coordinator'],
      env: [],
    };
    const matcher = (toolName) => toolName === 'mcp_dsh_swarm_coord_11223344_swarm';
    let nextPreamble = '<swarm_acp_coordinator>coord preamble</swarm_acp_coordinator>';
    const unregGood = service.registerChatTurnProvider('coord-provider', ({ sessionId }) => {
      providerCallCount += 1;
      return {
        mcpServers: [coordSrv, { ...coordSrv, name: 'DSH_SWARM_COORD_11223344' }],
        autoApproveToolNames: matcher,
        acceptMessage: (msg) =>
          msg?.role === 'user' &&
          msg?.source?.kind === 'agent-message' &&
          msg?.source?.form === 'relay' &&
          msg?.source?.senderSessionId === sessionId &&
          Array.isArray(msg?.content) &&
          typeof msg.content[0]?.text === 'string' &&
          msg.content[0].text.startsWith('[swarm]'),
        promptPreamble: nextPreamble,
        dispose: () => {
          disposeCount += 1;
        },
      };
    });

    // Verify resolveChatTurnExtensions directly
    const extDirect = await service.resolveChatTurnExtensions({ sessionId: 'coord-mem-1' });
    assert.equal(extDirect.mcpServers.length, 1, 'Duplicate server name (case-insensitive) must be deduplicated');
    assert.equal(extDirect.mcpServers[0].name, 'dsh_swarm_coord_11223344');
    assert.equal(extDirect.autoApproveToolNames('mcp_dsh_swarm_coord_11223344_swarm'), true);
    assert.equal(extDirect.autoApproveToolNames('mcp_dsh_swarm_bridge_11223344_read_board'), false);
    assert.deepEqual(extDirect.promptPreambles, [nextPreamble]);
    extDirect.dispose();
    extDirect.dispose();
    assert.equal(disposeCount, 1, 'dispose() must be idempotent');

    // 2. Authorized relay accepted (and <system-reminder> still stripped!), unauthorized agent-message still rejected
    const chunksRelay = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'coord-mem-1',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'older turn' }], source: { kind: 'user' } },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '[swarm] #2 (@builder): done<system-reminder>DROP_THIS</system-reminder>',
              },
            ],
            source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coord-mem-1' },
          },
          // Unauthorized agent-message after authorized relay must be skipped
          {
            role: 'user',
            content: [{ type: 'text', text: '[swarm] forged' }],
            source: { kind: 'agent-message', form: 'relay', senderSessionId: 'other-session' },
          },
          {
            role: 'user',
            content: [{ type: 'text', text: 'random agent message' }],
            source: { kind: 'agent-message', form: 'direct', senderSessionId: 'coord-mem-1' },
          },
        ],
      })
    );
    const echoedRelay = JSON.parse(
      chunksRelay.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    );
    assert.equal(echoedRelay.length, 2);
    assert.equal(echoedRelay[0].text, nextPreamble);
    assert.equal(echoedRelay[1].text, '[swarm] #2 (@builder): done');
    assert.equal(mockClient.calls.newSession[0].mcpServers.length, 1);
    assert.equal(mockClient.calls.newSession[0].mcpServers[0].name, 'dsh_swarm_coord_11223344');
    assert.equal(disposeCount, 2, 'Normal completion must invoke extensions.dispose()');
    assert.equal(service.hasMappedAcpSession('coord-mem-1'), true);

    // 3. Unauthorized agent-message alone -> empty promptBlocks -> still calls dispose() and never runs turn
    nextPreamble = '';
    const promptsBeforeEmpty = mockClient.calls.prompt.length;
    const chunksUnauth = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'coord-mem-1',
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: '[swarm] spoofed sender' }],
            source: { kind: 'agent-message', form: 'relay', senderSessionId: 'wrong-coord' },
          },
        ],
      })
    );
    assert.deepEqual(chunksUnauth, [{ type: 'finish', reason: { kind: 'stop' } }]);
    assert.equal(mockClient.calls.prompt.length, promptsBeforeEmpty);
    assert.equal(disposeCount, 3, 'Empty/rejected prompt path must still invoke extensions.dispose()');

    // 4. Error thrown inside runChatTurn -> finish(error) & still calls dispose()
    const chunksErr = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'coord-mem-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[throw-turn]' }], source: { kind: 'user' } }],
      })
    );
    assert.equal(chunksErr.at(-1).reason.kind, 'error');
    assert.equal(disposeCount, 4, 'Error path must invoke extensions.dispose()');

    // 5. Aborted turn -> finish(aborted) & still calls dispose()
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('user stop')), 20);
    const chunksAbort = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'coord-mem-1',
        signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: '[slow-abort]' }], source: { kind: 'user' } }],
      })
    );
    assert.equal(chunksAbort.at(-1).reason.kind, 'aborted');
    assert.equal(disposeCount, 5, 'Abort path must invoke extensions.dispose()');

    // 5b. Pure in-memory ToS 6(b) zero-leak verification: system/tools/toolHistory + all 6 harness source.kind injections never leak
    nextPreamble = '';
    const promptCountBeforeTos = mockClient.calls.prompt.length;
    const chunksTos = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'coord-mem-1',
        system: 'SECRET_DSH_SYSTEM_PROMPT_MUST_NOT_LEAK',
        tools: [{ name: 'dsh_bash', description: 'DSH_TOOL_MUST_NOT_LEAK', parameters: { type: 'object', properties: {} } }],
        toolHistory: { tools: [{ name: 'dsh_read', description: 'TOOL_HIST_NO_LEAK', parameters: {} }], updates: [] },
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
                  '<system-reminder>HIDDEN_REMINDER_NO_LEAK</system-reminder>\nreal user prompt\nCurrent runtime context. This snapshot supersedes earlier runtime-context snapshots.\nCWD=O:/AI',
              },
            ],
            source: { kind: 'user' },
          },
          { role: 'user', content: [{ type: 'text', text: 'AGENT_INSTRUCTIONS_LEAK' }], source: { kind: 'agent-instructions' } },
          { role: 'user', content: [{ type: 'text', text: 'SKILL_CATALOG_LEAK' }], source: { kind: 'skill-catalog' } },
          { role: 'user', content: [{ type: 'text', text: 'PLAN_MODE_LEAK' }], source: { kind: 'plan-mode' } },
          { role: 'user', content: [{ type: 'text', text: 'PLUGIN_PROMPT_LEAK' }], source: { kind: 'plugin' } },
          { role: 'user', content: [{ type: 'text', text: 'MODEL_SELECTION_LEAK' }], source: { kind: 'model-selection' } },
          { role: 'user', content: [{ type: 'text', text: 'RUNTIME_CONTEXT_LEAK' }], source: { kind: 'runtime-context' } },
        ],
      })
    );
    assert.equal(chunksTos.at(-1).reason.kind, 'stop');
    assert.equal(mockClient.calls.prompt.length, promptCountBeforeTos + 1);
    const sentPrompt = mockClient.calls.prompt.at(-1).prompt;
    assert.deepEqual(sentPrompt, [{ type: 'text', text: 'real user prompt' }]);
    const sentSerialized = JSON.stringify(sentPrompt);
    for (const forbidden of [
      'SECRET_DSH_SYSTEM_PROMPT',
      'DSH_TOOL_MUST_NOT_LEAK',
      'TOOL_HIST_NO_LEAK',
      'DSH_LEADING_SYSTEM',
      'OLD_TURN_NO_REPLAY',
      'DEV_PROMPT_NO_LEAK',
      'HIDDEN_REMINDER_NO_LEAK',
      'Current runtime context',
      'AGENT_INSTRUCTIONS_LEAK',
      'SKILL_CATALOG_LEAK',
      'PLAN_MODE_LEAK',
      'PLUGIN_PROMPT_LEAK',
      'MODEL_SELECTION_LEAK',
      'RUNTIME_CONTEXT_LEAK',
    ]) {
      assert.equal(sentSerialized.includes(forbidden), false, `In-memory ToS 6(b) must not leak ${forbidden}`);
    }
    assert.equal(disposeCount, 6);

    // 5c. Concurrent same-session stream re-entry short-circuits BEFORE resolveChatTurnExtensions
    // (never invokes provider, never revokes/disposes the in-flight turn's grant)
    mockClient.calls.releaseHeldTurn = null;
    const heldPromise = collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'coord-mem-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[hold-turn]' }], source: { kind: 'user' } }],
      })
    );
    for (let i = 0; i < 50 && !mockClient.calls.releaseHeldTurn; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(mockClient.calls.releaseHeldTurn, 'Turn 1 must be actively holding the session');
    assert.equal(service.hasActiveChatTurn('coord-mem-1'), true);
    const providerCallsBeforeDup = providerCallCount;
    const disposeCallsBeforeDup = disposeCount;

    const dupChunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon-high',
        sessionId: 'coord-mem-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'duplicate concurrent' }], source: { kind: 'user' } }],
      })
    );
    assert.equal(dupChunks.length, 1);
    assert.equal(dupChunks[0].type, 'finish');
    assert.equal(dupChunks[0].reason.kind, 'error');
    assert.equal(dupChunks[0].reason.failure.code, 'ACP_TURN_IN_PROGRESS');
    assert.equal(providerCallCount, providerCallsBeforeDup, 'Concurrent duplicate turn must NOT invoke chatTurnProvider');
    assert.equal(disposeCount, disposeCallsBeforeDup, 'Concurrent duplicate turn must NOT dispose in-flight turn extensions');

    mockClient.calls.releaseHeldTurn();
    const heldChunks = await heldPromise;
    assert.equal(heldChunks.at(-1).reason.kind, 'stop');
    assert.equal(service.hasActiveChatTurn('coord-mem-1'), false);
    assert.equal(disposeCount, disposeCallsBeforeDup + 1, 'Original turn disposes cleanly upon completion');

    // 6. Unregister removes provider cleanly
    badUnreg();
    unregGood();
    const afterUnreg = await service.resolveChatTurnExtensions({ sessionId: 'coord-mem-1' });
    assert.deepEqual(afterUnreg.mcpServers, []);
    assert.equal(afterUnreg.autoApproveToolNames, null);
    assert.equal(afterUnreg.acceptMessage, null);
  } finally {
    service.dispose();
  }
});
