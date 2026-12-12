import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AcpClient, AcpRpcError } = require('../src/acp-client.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, 'mock-acp-server.mjs');

function createMockClient(overrides = {}) {
  return new AcpClient({
    agyExecutable: process.execPath,
    spawnArgs: [MOCK_SERVER],
    requestTimeoutMs: 10000,
    ...overrides,
  });
}

test('@spawn AcpClient initializes, creates session, switches model/mode, streams updates and usage', async () => {
  const client = createMockClient();
  try {
    const init = await client.ensureReady();
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentCapabilities.promptCapabilities.image, true);

    const created = await client.newSession({
      cwd: process.cwd(),
      mcpServers: [
        {
          name: 'dsh_swarm_bridge',
          command: process.execPath,
          args: ['bridge.js'],
          env: [{ name: 'BRIDGE_TAG', value: 'ok' }],
        },
      ],
    });
    assert.ok(created.sessionId.startsWith('acp-'));
    assert.ok(created.models.availableModels.length >= 4);

    await client.setModel({ sessionId: created.sessionId, modelId: 'gemini-4-hydrogen-low' });
    await client.setMode({ sessionId: created.sessionId, modeId: 'plan' });

    await assert.rejects(
      () => client.setModel({ sessionId: created.sessionId, modelId: 'non-existent-model' }),
      (err) => err instanceof AcpRpcError && err.code === -32602
    );

    const updates = [];
    const off = client.onSessionUpdate(created.sessionId, (u) => updates.push(u));
    const res = await client.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '[echo-prompt] hello' }],
    });
    off();

    assert.equal(res.stopReason, 'end_turn');
    assert.equal(
      res.usage.inputTokens +
        res.usage.cachedReadTokens +
        res.usage.cachedWriteTokens +
        res.usage.outputTokens,
      res.usage.totalTokens
    );

    const msgChunk = updates.find((u) => u.sessionUpdate === 'agent_message_chunk');
    assert.ok(msgChunk);
    const echoed = JSON.parse(msgChunk.content.text);
    assert.equal(echoed.modelId, 'gemini-4-hydrogen-low');
    assert.equal(echoed.modeId, 'plan');
    assert.equal(echoed.mcpServers.length, 1);
    assert.deepEqual(echoed.mcpServers[0].env, [{ name: 'BRIDGE_TAG', value: 'ok' }]);

    await client.closeSession(created.sessionId);
  } finally {
    client.dispose();
  }
});

test('@spawn AcpClient preserves string id on session/request_permission for both selected and cancelled outcomes', async () => {
  const seenIds = [];
  let nextDecision = { outcome: 'selected', optionId: 'allow' };
  const client = createMockClient({
    onPermissionRequest: async (params, wireId) => {
      seenIds.push({ wireId, type: typeof wireId, tool: params.toolCall?.name });
      return nextDecision;
    },
  });

  try {
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });

    const texts1 = [];
    const off1 = client.onSessionUpdate(sessionId, (u) => {
      if (u.sessionUpdate === 'agent_message_chunk') texts1.push(u.content.text);
    });
    await client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: '[need-edit-perm]' }],
    });
    off1();
    assert.equal(texts1.join(''), 'Edit applied.');
    assert.equal(seenIds[0].type, 'string');
    assert.equal(seenIds[0].wireId, '1');

    nextDecision = { outcome: 'cancelled' };
    const texts2 = [];
    const off2 = client.onSessionUpdate(sessionId, (u) => {
      if (u.sessionUpdate === 'agent_message_chunk') texts2.push(u.content.text);
    });
    await client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: '[need-edit-perm]' }],
    });
    off2();
    assert.match(texts2.join(''), /Edit blocked \(cancelled\)/);
    assert.equal(seenIds[1].type, 'string');
    assert.equal(seenIds[1].wireId, '2');
  } finally {
    client.dispose();
  }
});

test('@spawn AcpClient sends session/cancel notification on AbortSignal and resolves cancelled', async () => {
  const client = createMockClient();
  try {
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);

    const res = await client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: '[slow-cancel]' }],
      signal: ac.signal,
    });
    assert.equal(res.stopReason, 'cancelled');
  } finally {
    client.dispose();
  }
});

test('@spawn AcpClient recovers from unexpected child crash and resumes session cleanly', async () => {
  const exits = [];
  const client = createMockClient();
  client.onExit((info) => exits.push(info));

  try {
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    const firstPid = client.pid;
    assert.ok(firstPid);

    await assert.rejects(
      () =>
        client.prompt({
          sessionId,
          prompt: [{ type: 'text', text: '[crash-now]' }],
        }),
      (err) => {
        assert.equal(err.code, 'ACP_PROCESS_EXITED');
        assert.doesNotMatch(err.message, /secret_token_12345/);
        return true;
      }
    );
    assert.equal(exits.length, 1);
    assert.equal(client.isAlive, false);

    // Subsequent call automatically respawns & resumes without replay
    const resumed = await client.resumeSession({ sessionId, cwd: process.cwd(), mcpServers: [] });
    assert.equal(resumed.sessionId, sessionId);
    assert.notEqual(client.pid, firstPid);

    const texts = [];
    const off = client.onSessionUpdate(sessionId, (u) => {
      if (u.sessionUpdate === 'agent_message_chunk') texts.push(u.content.text);
    });
    const res = await client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'after crash' }],
    });
    off();
    assert.equal(res.stopReason, 'end_turn');
    assert.match(texts.join(''), /after crash/);
  } finally {
    client.dispose();
  }
});

test('@spawn AcpClient uses activity-based idle timeout (resets on session/update, times out when truly idle)', async () => {
  const client = createMockClient();
  try {
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    // Total duration ~300ms with 60ms ticks, but idle timeout is 160ms -> must SUCCEED
    const okRes = await client.prompt({
      sessionId,
      prompt: [{ type: 'text', text: '[stream-keepalive]' }],
      timeoutMs: 160,
    });
    assert.equal(okRes.stopReason, 'end_turn');

    // Truly silent stream with 120ms idle timeout -> must reject with ACP_TIMEOUT + tainted: true
    await assert.rejects(
      () =>
        client.prompt({
          sessionId,
          prompt: [{ type: 'text', text: '[slow-cancel]' }],
          timeoutMs: 120,
        }),
      (err) => err.code === 'ACP_TIMEOUT' && err.tainted === true
    );
  } finally {
    client.dispose();
  }
});

test('@spawn AcpClient enforces stdout line buffer cap, redacts chunk-split stderr secrets, and guards stdin errors', async () => {
  const client1 = createMockClient({ maxStdoutLineBytes: 4096 });
  try {
    const { sessionId } = await client1.newSession({ cwd: process.cwd(), mcpServers: [] });
    assert.ok(client1.child.stdin.listenerCount('error') >= 1, 'stdin error listener must be registered');
    await assert.rejects(
      () =>
        client1.prompt({
          sessionId,
          prompt: [{ type: 'text', text: '[overflow-stdout]' }],
        }),
      (err) => err.code === 'ACP_FRAME_TOO_LARGE'
    );
  } finally {
    client1.dispose();
  }

  const client2 = createMockClient();
  try {
    const { sessionId } = await client2.newSession({ cwd: process.cwd(), mcpServers: [] });
    await assert.rejects(
      () =>
        client2.prompt({
          sessionId,
          prompt: [{ type: 'text', text: '[split-stderr-secret]' }],
        }),
      (err) => {
        assert.equal(err.code, 'ACP_PROCESS_EXITED');
        assert.doesNotMatch(err.message, /sk-splitsecret999999/);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      }
    );
  } finally {
    client2.dispose();
  }

  // Oversized stderr line (>8192 chars without \n) emits [stderr line truncated] and drops remainder until \n
  const client3 = createMockClient();
  client3._handleStderrChunk('A'.repeat(9000) + 'TAIL_SHOULD_BE_DROPPED_SECRET_XYZ');
  client3._handleStderrChunk('STILL_SAME_LONG_LINE\nnormal next line\n');
  const tail = client3._getRedactedStderrTail();
  assert.match(tail, /\[stderr line truncated\]/);
  assert.doesNotMatch(tail, /TAIL_SHOULD_BE_DROPPED/);
  assert.doesNotMatch(tail, /STILL_SAME_LONG_LINE/);
  assert.match(tail, /normal next line/);
  client3.dispose();
});
