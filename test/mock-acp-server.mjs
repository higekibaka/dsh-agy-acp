#!/usr/bin/env node
/**
 * Deterministic mock `agy acp` NDJSON JSON-RPC 2.0 server for offline tests.
 * Faithfully mirrors the wire protocol captured from real `agy 1.5.12` (#6).
 */

import readline from 'node:readline';
import crypto from 'node:crypto';

const AVAILABLE_MODELS = [
  { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
];

const AVAILABLE_MODES = [
  { id: 'default', name: 'Default' },
  { id: 'accept-edits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'plan', name: 'Plan' },
];

const sessions = new Map(); // sessionId -> { cwd, mcpServers, modelId, modeId, closed, history }
const activePrompts = new Map(); // sessionId -> { cancel: () => void }
const pendingPermissionWaits = new Map(); // stringId -> { resolve }
let nextServerReqNum = 1;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendUpdate(sessionId, update) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  });
}

function makeConfigOptions(session) {
  const match = /^(.*)-(low|medium|high|xhigh)$/.exec(session.modelId);
  const baseModel = match ? match[1] : session.modelId;
  const thoughtLevel = match ? match[2] : 'high';
  return [
    { id: 'model', category: 'model', type: 'select', currentValue: baseModel },
    { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: thoughtLevel },
    { id: 'mode', category: 'mode', type: 'select', currentValue: session.modeId },
  ];
}

function makeSessionResponse(sessionId, session) {
  return {
    sessionId,
    models: {
      currentModelId: session.modelId,
      availableModels: AVAILABLE_MODELS,
    },
    modes: {
      currentModeId: session.modeId,
      availableModes: AVAILABLE_MODES,
    },
    configOptions: makeConfigOptions(session),
    _meta: {
      antigravity: {
        tier: { name: 'Mock Tier', id: 'mock-tier', upgradeUri: '' },
      },
    },
  };
}

/**
 * Sends a server-to-client `session/request_permission` using a STRING `id`
 * (just like real `agy 1.5.12`) and strictly validates the response preserves
 * string type on `id`.
 */
function requestPermission(sessionId, toolCall, options) {
  const stringId = String(nextServerReqNum++);
  return new Promise((resolve, reject) => {
    pendingPermissionWaits.set(stringId, { resolve, reject });
    send({
      jsonrpc: '2.0',
      id: stringId,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall,
        options,
      },
    });
  });
}

function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) return '';
  return prompt
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

async function handlePrompt(id, params) {
  const sessionId = params?.sessionId;
  const session = sessions.get(sessionId);
  if (!session || session.closed) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32001, message: `Unknown or closed session: ${sessionId}` },
    });
    return;
  }

  const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
  const text = extractPromptText(promptBlocks);
  session.history.push(promptBlocks);

  if (text.includes('[crash-now]')) {
    process.stderr.write('Simulated agy crash Bearer secret_token_12345\n');
    process.exit(1);
    return;
  }

  let cancelled = false;
  let cancelWake = null;
  activePrompts.set(sessionId, {
    cancel() {
      cancelled = true;
      if (cancelWake) {
        const fn = cancelWake;
        cancelWake = null;
        fn();
      }
    },
  });

  try {
    if (text.includes('[slow-cancel]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Working slowly...' },
      });
      await new Promise((resolve) => {
        if (cancelled) return resolve();
        cancelWake = resolve;
        setTimeout(resolve, 10000).unref();
      });
      if (cancelled) {
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\n⚠ The stream was interrupted.' },
        });
        send({
          jsonrpc: '2.0',
          id,
          result: {
            stopReason: 'cancelled',
            usage: {
              inputTokens: 100,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              outputTokens: 12,
              thoughtTokens: 5,
              totalTokens: 112,
            },
          },
        });
        return;
      }
    }

    if (text.includes('[overflow-stdout]')) {
      process.stdout.write('X'.repeat(8192));
      return;
    }

    if (text.includes('[split-stderr-secret]')) {
      process.stderr.write('Auth Bearer ');
      await new Promise((r) => setTimeout(r, 15));
      process.stderr.write('sk-splitsecret999999\n');
      process.exit(1);
      return;
    }

    if (text.includes('[need-allow-always-only]')) {
      const callId = `call_always_${Date.now()}`;
      const toolCall = {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        name: 'read_file',
        args: { Path: 'O:\\AI\\a.txt' },
        status: 'pending',
        kind: 'read',
        title: 'File a.txt',
      };
      sendUpdate(sessionId, toolCall);
      const permRes = await requestPermission(sessionId, toolCall, [
        { optionId: 'always', name: 'Always Allow', kind: 'allow_always' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ]);
      sendUpdate(sessionId, {
        ...toolCall,
        sessionUpdate: 'tool_call_update',
        status: permRes?.outcome?.optionId === 'always' ? 'completed' : 'failed',
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `AlwaysOutcome=${permRes?.outcome?.outcome}:${permRes?.outcome?.optionId || ''}` },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 60 },
        },
      });
      return;
    }

    if (text.includes('[need-workspace-edits]')) {
      const insidePath = `${session.cwd}/safe.txt`;
      const outsidePath = 'C:\\Windows\\Temp\\outside-escape.txt';
      const results = [];
      for (const [label, targetPath, kind, name] of [
        ['inside', insidePath, 'edit', 'write_file'],
        ['outside', outsidePath, 'edit', 'write_file'],
        ['exec', insidePath, 'execute', 'run_command'],
      ]) {
        const callId = `call_ws_${label}_${Date.now()}`;
        const toolCall = {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          name,
          args: kind === 'execute' ? { CommandLine: 'echo hi' } : { Path: targetPath },
          status: 'pending',
          kind,
          title: label,
          locations: kind === 'edit' ? [{ path: targetPath }] : [],
        };
        sendUpdate(sessionId, toolCall);
        const permRes = await requestPermission(sessionId, toolCall, [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ]);
        const allowed = permRes?.outcome?.outcome === 'selected' && permRes?.outcome?.optionId === 'allow';
        results.push(`${label}=${allowed ? 'allow' : 'deny'}`);
        sendUpdate(sessionId, {
          ...toolCall,
          sessionUpdate: 'tool_call_update',
          status: allowed ? 'completed' : 'failed',
        });
      }
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: results.join(',') },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 80, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 15, thoughtTokens: 0, totalTokens: 95 },
        },
      });
      return;
    }

    if (text.includes('[stream-keepalive]')) {
      for (let i = 1; i <= 5; i += 1) {
        await new Promise((r) => setTimeout(r, 60));
        if (cancelled) break;
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: `tick-${i} ` },
        });
      }
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'keepalive-ok' },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: cancelled ? 'cancelled' : 'end_turn',
          usage: {
            inputTokens: 100,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            outputTokens: 20,
            thoughtTokens: 10,
            totalTokens: 120,
          },
        },
      });
      return;
    }

    if (text.includes('[slow-turn]')) {
      await new Promise((r) => setTimeout(r, 200));
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'slow-turn-done' },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: cancelled ? 'cancelled' : 'end_turn',
          usage: {
            inputTokens: 100,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            outputTokens: 10,
            thoughtTokens: 0,
            totalTokens: 110,
          },
        },
      });
      return;
    }

    if (text.includes('[emit-title]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'session_info_update',
        title: 'Cached ACP Title',
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Titled reply.' },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 50,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            outputTokens: 10,
            thoughtTokens: 0,
            totalTokens: 60,
          },
        },
      });
      return;
    }

    if (text.includes('[stop-max-tokens]') || text.includes('[stop-refusal]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'partial' },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: text.includes('[stop-max-tokens]') ? 'max_tokens' : 'refusal',
          usage: {
            inputTokens: 50,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            outputTokens: 5,
            thoughtTokens: 0,
            totalTokens: 55,
          },
        },
      });
      return;
    }

    if (text.includes('[need-exec-perm-long]')) {
      const longTail = 'echo ' + 'segment-'.repeat(45) + 'END_MARKER --token sk-secret1234567890';
      const callId = `call_exec_${Date.now()}`;
      const toolCall = {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        name: 'run_command',
        args: { CommandLine: longTail },
        status: 'pending',
        kind: 'execute',
        title: longTail,
        rawInput: { CommandLine: longTail },
      };
      sendUpdate(sessionId, toolCall);
      const permRes = await requestPermission(sessionId, toolCall, [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ]);
      const allowed =
        permRes?.outcome?.outcome === 'selected' && permRes?.outcome?.optionId === 'allow';
      sendUpdate(sessionId, {
        ...toolCall,
        sessionUpdate: 'tool_call_update',
        status: allowed ? 'completed' : 'failed',
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: allowed ? 'Exec ok.' : 'Exec denied.' },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 80, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 90 },
        },
      });
      return;
    }

    if (text.includes('[need-huge-diff-perm]')) {
      const hugeNew = 'X'.repeat(9500);
      const callId = `call_huge_${Date.now()}`;
      const toolCall = {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        name: 'write_file',
        args: { Path: 'O:\\AI\\huge.txt' },
        status: 'pending',
        kind: 'edit',
        title: 'File huge.txt',
        content: [
          {
            type: 'diff',
            path: 'O:\\AI\\huge.txt',
            oldText: 'small',
            newText: hugeNew,
          },
        ],
      };
      sendUpdate(sessionId, toolCall);
      await requestPermission(sessionId, toolCall, [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ]);
      sendUpdate(sessionId, {
        ...toolCall,
        sessionUpdate: 'tool_call_update',
        status: 'completed',
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Huge diff done.' },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 80, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 90 },
        },
      });
      return;
    }

    if (text.includes('[echo-prompt]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Inspecting prompt payload.' },
      });
      const payload = {
        sessionId,
        cwd: session.cwd,
        modelId: session.modelId,
        modeId: session.modeId,
        mcpServers: session.mcpServers,
        prompt: promptBlocks,
        turnCount: session.history.length,
      };
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(payload) },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 1200,
            cachedReadTokens: 800,
            cachedWriteTokens: 0,
            outputTokens: 150,
            thoughtTokens: 40,
            totalTokens: 2150,
          },
        },
      });
      return;
    }

    if (text.includes('[multi-hop-usage]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Inspecting multiple files across tool hops.' },
      });
      const call1 = {
        sessionUpdate: 'tool_call',
        toolCallId: `call_hop1_${Date.now()}`,
        name: 'read_file',
        args: { Path: 'O:\\AI\\a.js' },
        status: 'in_progress',
        kind: 'read',
        title: 'File /O:/AI/a.js',
        locations: [{ path: '/O:/AI/a.js' }],
      };
      sendUpdate(sessionId, call1);
      sendUpdate(sessionId, {
        ...call1,
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        rawOutput: { output: 'a.js ok' },
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'usage_update',
        used: 24000,
        size: 1048576,
      });

      const call2 = {
        sessionUpdate: 'tool_call',
        toolCallId: `call_hop2_${Date.now()}`,
        name: 'grep_search',
        args: { Query: 'contextUsed' },
        status: 'in_progress',
        kind: 'search',
        title: 'Search contextUsed',
      };
      sendUpdate(sessionId, call2);
      sendUpdate(sessionId, {
        ...call2,
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        rawOutput: { output: '3 matches' },
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'usage_update',
        used: 60000,
        size: 1048576,
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Multi-hop analysis done.' },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 220000,
            cachedReadTokens: 880000,
            cachedWriteTokens: 0,
            outputTokens: 5000,
            thoughtTokens: 1200,
            totalTokens: 1105000,
          },
        },
      });
      return;
    }

    // Emit thought chunk
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Planning next step. ' },
    });

    // Optional read tool call (with or without permission request)
    if (text.includes('[read-tool]') || text.includes('[need-read-perm]')) {
      const callId = `call_read_${Date.now()}`;
      const toolCall = {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        name: 'read_file',
        args: { Path: 'O:\\AI\\sample.txt' },
        status: text.includes('[need-read-perm]') ? 'pending' : 'in_progress',
        kind: 'read',
        title: 'File sample.txt',
        locations: [{ path: '/O:/AI/sample.txt' }],
        rawInput: { Path: 'O:\\AI\\sample.txt' },
      };
      sendUpdate(sessionId, toolCall);

      if (text.includes('[need-read-perm]')) {
        const permRes = await requestPermission(sessionId, toolCall, [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ]);
        const allowed =
          permRes?.outcome?.outcome === 'selected' && permRes?.outcome?.optionId === 'allow';
        sendUpdate(sessionId, {
          ...toolCall,
          sessionUpdate: 'tool_call_update',
          status: allowed ? 'completed' : 'failed',
        });
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: allowed ? 'Read allowed: 42' : 'Read denied' },
        });
      } else {
        sendUpdate(sessionId, {
          ...toolCall,
          sessionUpdate: 'tool_call_update',
          title: 'File /O:/AI/sample.txt',
          status: 'completed',
          rawOutput: { output: 'sample content' },
        });
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Done reading sample.txt' },
        });
      }
    }

    // Optional edit tool call requiring permission (with diff)
    if (text.includes('[need-edit-perm]')) {
      const callId = `call_edit_${Date.now()}`;
      const toolCall = {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        name: 'write_file',
        args: { Path: 'O:\\AI\\out.txt', Content: 'hello world' },
        status: 'pending',
        kind: 'edit',
        title: 'File out.txt',
        locations: [{ path: '/O:/AI/out.txt' }],
        rawInput: { Path: 'O:\\AI\\out.txt', Content: 'hello world' },
        content: [
          {
            type: 'diff',
            path: 'O:\\AI\\out.txt',
            oldText: 'old line',
            newText: 'hello world',
          },
        ],
      };
      sendUpdate(sessionId, toolCall);
      const permRes = await requestPermission(sessionId, toolCall, [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ]);
      const outcome = permRes?.outcome;
      const allowed = outcome?.outcome === 'selected' && outcome?.optionId === 'allow';
      sendUpdate(sessionId, {
        ...toolCall,
        sessionUpdate: 'tool_call_update',
        status: 'in_progress',
      });
      sendUpdate(sessionId, {
        ...toolCall,
        sessionUpdate: 'tool_call_update',
        status: allowed ? 'completed' : 'failed',
        rawOutput: allowed ? { output: 'written ok', exit_code: 0 } : { error: 'User denied' },
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: allowed
            ? 'Edit applied.'
            : `Edit blocked (${outcome?.outcome || 'unknown'}).`,
        },
      });
    }

    // Optional MCP bridge tool call requiring permission
    if (text.includes('[need-mcp-perm]')) {
      const callId = `call_mcp_${Date.now()}`;
      const toolCall = {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        name: 'mcp_dsh_swarm_bridge_post_message',
        args: { text: '@coordinator [done] checked' },
        status: 'pending',
        kind: 'other',
        title: 'post_message',
        rawInput: { text: '@coordinator [done] checked' },
      };
      sendUpdate(sessionId, toolCall);
      const permRes = await requestPermission(sessionId, toolCall, [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ]);
      const allowed =
        permRes?.outcome?.outcome === 'selected' && permRes?.outcome?.optionId === 'allow';
      sendUpdate(sessionId, {
        ...toolCall,
        sessionUpdate: 'tool_call_update',
        status: allowed ? 'completed' : 'failed',
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: allowed ? 'MCP posted.' : 'MCP denied.' },
      });
    }

    if (
      !text.includes('[read-tool]') &&
      !text.includes('[need-read-perm]') &&
      !text.includes('[need-edit-perm]') &&
      !text.includes('[need-mcp-perm]')
    ) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Reply(${session.modelId}|${session.modeId}): ${text}` },
      });
    }

    sendUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: 4000,
      size: 1048576,
    });

    send({
      jsonrpc: '2.0',
      id,
      result: {
        stopReason: cancelled ? 'cancelled' : 'end_turn',
        usage: {
          inputTokens: 2000,
          cachedReadTokens: 1500,
          cachedWriteTokens: 100,
          outputTokens: 400,
          thoughtTokens: 180,
          totalTokens: 4000,
        },
      },
    });
  } finally {
    activePrompts.delete(sessionId);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => {
  process.exit(0);
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to server-initiated request (e.g. session/request_permission)
  if (!msg.method && msg.id !== undefined && msg.id !== null) {
    if (typeof msg.id !== 'string') {
      process.stderr.write(`Protocol error: expected string id, got ${typeof msg.id}\n`);
      return;
    }
    const waiter = pendingPermissionWaits.get(msg.id);
    if (waiter) {
      pendingPermissionWaits.delete(msg.id);
      waiter.resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === 'session/cancel') {
    // Notification (must not have id)
    const active = activePrompts.get(params?.sessionId);
    if (active) active.cancel();
    return;
  }

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Mock Antigravity ACP Server', version: '1.5.12-mock' },
        agentCapabilities: {
          loadSession: true,
          load_session: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
        },
        authMethods: ['oauth-personal'],
      },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = `acp-${crypto.randomUUID()}`;
    const session = {
      cwd: params?.cwd || process.cwd(),
      mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
      modelId: 'gemini-4-neon-high',
      modeId: 'default',
      closed: false,
      history: [],
    };
    sessions.set(sessionId, session);
    send({ jsonrpc: '2.0', id, result: makeSessionResponse(sessionId, session) });
    return;
  }

  if (method === 'session/resume') {
    const sid = params?.sessionId;
    if (!sid || sid.startsWith('missing-')) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: `Session not found: ${sid}` },
      });
      return;
    }
    let session = sessions.get(sid);
    if (!session) {
      // Simulate resuming a persisted session across process restarts (zero replay!)
      session = {
        cwd: params?.cwd || process.cwd(),
        mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        modelId: 'gemini-4-neon-high',
        modeId: 'default',
        closed: false,
        history: [{ resumed: true }],
      };
      sessions.set(sid, session);
    } else {
      session.closed = false;
      if (params?.cwd) session.cwd = params.cwd;
      if (Array.isArray(params?.mcpServers) && params.mcpServers.length > 0) {
        session.mcpServers = params.mcpServers;
      }
    }
    send({ jsonrpc: '2.0', id, result: makeSessionResponse(sid, session) });
    return;
  }

  if (method === 'session/set_model') {
    const session = sessions.get(params?.sessionId);
    const known = AVAILABLE_MODELS.some((m) => m.modelId === params?.modelId);
    if (!session) {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Unknown session' } });
      return;
    }
    if (!known) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown model ID: ${params?.modelId}` },
      });
      return;
    }
    session.modelId = params.modelId;
    sendUpdate(params.sessionId, {
      sessionUpdate: 'config_option_update',
      configOptions: makeConfigOptions(session),
    });
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/set_mode') {
    const session = sessions.get(params?.sessionId);
    if (!session) {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Unknown session' } });
      return;
    }
    session.modeId = params.modeId;
    sendUpdate(params.sessionId, {
      sessionUpdate: 'current_mode_update',
      currentModeId: session.modeId,
    });
    sendUpdate(params.sessionId, {
      sessionUpdate: 'config_option_update',
      configOptions: makeConfigOptions(session),
    });
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/close') {
    const session = sessions.get(params?.sessionId);
    if (session) session.closed = true;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/list') {
    const list = [...sessions.entries()]
      .filter(([, s]) => !s.closed)
      .map(([sessionId, s]) => ({ sessionId, cwd: s.cwd, title: '' }));
    send({ jsonrpc: '2.0', id, result: { sessions: list } });
    return;
  }

  if (method === 'session/prompt') {
    handlePrompt(id, params);
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Unknown method: ${method}` },
  });
});
