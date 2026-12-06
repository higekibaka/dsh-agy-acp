import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const CLIENT_SOURCE = fs.readFileSync(path.join(PLUGIN_ROOT, 'client.js'), 'utf8');

/**
 * Stateful nested-component mini React harness for pure offline Node tests.
 * Each component instance (keyed by tree path + key) maintains its own hooks.
 */
function createMiniReact() {
  const instanceMap = new Map();
  let currentRender = null;
  let committedTree = null;
  let inFlush = false;
  let dirty = false;
  let activeInstance = null;
  let pendingEffects = [];
  let mountedPaths = new Set();

  function sameDeps(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }

  function getSlot(inst, index) {
    while (inst.slots.length <= index) inst.slots.push({});
    return inst.slots[index];
  }

  const React = {
    Fragment: Symbol.for('mini.react.fragment'),
    createElement(type, props, ...children) {
      return {
        __el: true,
        type,
        props: props || {},
        children: children.flat(Infinity),
      };
    },
    useState(init) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const slot = getSlot(inst, idx);
      if (slot.kind !== 'state') {
        slot.kind = 'state';
        slot.value = typeof init === 'function' ? init() : init;
      }
      const setState = (next) => {
        const resolved = typeof next === 'function' ? next(slot.value) : next;
        if (Object.is(resolved, slot.value)) return;
        slot.value = resolved;
        dirty = true;
        if (!inFlush) flush();
      };
      return [slot.value, setState];
    },
    useRef(init) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const slot = getSlot(inst, idx);
      if (slot.kind !== 'ref') {
        slot.kind = 'ref';
        slot.value = { current: init === undefined ? null : init };
      }
      return slot.value;
    },
    useMemo(fn, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const slot = getSlot(inst, idx);
      if (slot.kind === 'memo' && sameDeps(slot.deps, deps)) return slot.value;
      slot.kind = 'memo';
      slot.deps = deps;
      slot.value = fn();
      return slot.value;
    },
    useCallback(fn, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const slot = getSlot(inst, idx);
      if (slot.kind === 'callback' && sameDeps(slot.deps, deps)) return slot.value;
      slot.kind = 'callback';
      slot.deps = deps;
      slot.value = fn;
      return slot.value;
    },
    useEffect(fn, deps) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const slot = getSlot(inst, idx);
      if (slot.kind === 'effect' && sameDeps(slot.deps, deps)) return;
      slot.kind = 'effect';
      slot.deps = deps;
      slot.next = fn;
      pendingEffects.push(slot);
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const slot = getSlot(inst, idx);
      if (slot.kind !== 'syncStore') {
        slot.kind = 'syncStore';
        slot.sub = null;
        slot.unsub = null;
      }
      if (slot.sub !== subscribe) {
        if (typeof slot.unsub === 'function') {
          try { slot.unsub(); } catch {}
        }
        slot.sub = subscribe;
        slot.unsub = typeof subscribe === 'function'
          ? subscribe(() => {
              dirty = true;
              if (!inFlush) flush();
            })
          : null;
      }
      return getSnapshot();
    },
  };

  function commitNode(node, pathPrefix) {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (typeof node === 'string' || typeof node === 'number') return { kind: 'text', text: String(node) };
    if (Array.isArray(node)) {
      return {
        kind: 'frag',
        children: node.map((c, i) => commitNode(c, pathPrefix + '[' + i + ']')).filter(Boolean),
      };
    }
    if (!node.__el) return null;
    if (node.type === React.Fragment) {
      return {
        kind: 'frag',
        children: node.children.map((c, i) => commitNode(c, pathPrefix + '.f' + i)).filter(Boolean),
      };
    }
    if (typeof node.type === 'function') {
      const keyPart = node.props && node.props.key !== undefined ? ':' + String(node.props.key) : '';
      const instPath = pathPrefix + '/' + (node.type.name || 'Comp') + keyPart;
      mountedPaths.add(instPath);
      let inst = instanceMap.get(instPath);
      if (!inst || inst.type !== node.type) {
        if (inst) cleanupInstance(inst);
        inst = { type: node.type, slots: [], cursor: 0 };
        instanceMap.set(instPath, inst);
      }
      const prevActive = activeInstance;
      activeInstance = inst;
      inst.cursor = 0;
      let rendered;
      try {
        rendered = node.type(node.props);
      } finally {
        activeInstance = prevActive;
      }
      return commitNode(rendered, instPath);
    }
    return {
      kind: 'host',
      type: node.type,
      props: node.props,
      children: node.children.map((c, i) => commitNode(c, pathPrefix + '.' + node.type + i)).filter(Boolean),
    };
  }

  function cleanupInstance(inst) {
    for (const slot of inst.slots) {
      if (slot.kind === 'effect' && typeof slot.cleanup === 'function') {
        try { slot.cleanup(); } catch {}
      }
      if (slot.kind === 'syncStore' && typeof slot.unsub === 'function') {
        try { slot.unsub(); } catch {}
      }
    }
  }

  function flush() {
    if (!currentRender) return;
    inFlush = true;
    let guard = 0;
    do {
      dirty = false;
      pendingEffects = [];
      mountedPaths = new Set();
      committedTree = commitNode(currentRender(), 'root');
      for (const [instPath, inst] of [...instanceMap.entries()]) {
        if (!mountedPaths.has(instPath)) {
          cleanupInstance(inst);
          instanceMap.delete(instPath);
        }
      }
      const effects = pendingEffects.splice(0);
      for (const slot of effects) {
        if (typeof slot.cleanup === 'function') {
          try { slot.cleanup(); } catch {}
        }
        slot.cleanup = null;
        const cleanup = slot.next();
        if (typeof cleanup === 'function') slot.cleanup = cleanup;
      }
      guard += 1;
      if (guard > 60) throw new Error('mini React render loop exceeded 60 flushes');
    } while (dirty);
    inFlush = false;
  }

  function textOf(node) {
    if (!node) return '';
    if (node.kind === 'text') return node.text;
    if (node.kind === 'frag' || node.kind === 'host') {
      return node.children.map(textOf).join('');
    }
    return '';
  }

  function walk(node, out) {
    if (!node || node.kind === 'text') return;
    if (node.kind === 'frag') {
      for (const c of node.children) walk(c, out);
      return;
    }
    out.push(node);
    for (const c of node.children) walk(c, out);
  }

  return {
    React,
    render(Component, props) {
      currentRender = () => React.createElement(Component, props);
      flush();
      return committedTree;
    },
    redraw() {
      flush();
      return committedTree;
    },
    unmount() {
      currentRender = null;
      committedTree = null;
      for (const inst of instanceMap.values()) cleanupInstance(inst);
      instanceMap.clear();
    },
    findAll(pred) {
      const all = [];
      walk(committedTree, all);
      return all.filter(pred);
    },
    find(pred) {
      const all = [];
      walk(committedTree, all);
      return all.find(pred);
    },
    textOf,
    get tree() {
      return committedTree;
    },
  };
}

function loadClientModule(React) {
  let declaration = null;
  const cjsExports = {};
  const fakeWindow = {
    __ModuleLoader__: {
      load(entry) {
        declaration = entry;
      },
    },
  };
  new Function('window', 'exports', CLIENT_SOURCE)(fakeWindow, cjsExports);
  assert.ok(declaration, 'client.js must call window.__ModuleLoader__.load');
  const factoryExports = declaration.factory((spec) => {
    assert.equal(spec, 'react');
    return React;
  });
  return { declaration, factoryExports, cjsExports };
}

function createMockClientCtx(options = {}) {
  const slotsRegistered = [];
  const resourcesRegistered = [];
  const tabsRegistered = [];
  const sidebarOpens = [];
  const mountCalls = [];
  const unmountCalls = [];
  const eventListeners = new Map();
  const locales = new Map();
  const disposers = [];

  let currentFormState = {
    status: options.formStatus ?? 'ready',
    writable: options.formWritable ?? true,
    value: { ...(options.formValue || {}) },
  };
  const formListeners = new Set();
  const formWrites = [];

  const form = options.form || {
    subscribe(fn) {
      formListeners.add(fn);
      return () => formListeners.delete(fn);
    },
    getSnapshot() {
      return currentFormState;
    },
    async set(key, next) {
      formWrites.push([key, next]);
      if (typeof options.onFormSet === 'function') {
        const res = await options.onFormSet(key, next, currentFormState);
        if (res === false) return false;
      }
      currentFormState = {
        ...currentFormState,
        value: { ...currentFormState.value, [key]: next },
      };
      for (const fn of [...formListeners]) fn();
      return true;
    },
  };

  let remoteApi = options.api || null;
  const remote = {
    async $mount(desc) {
      mountCalls.push(desc);
      if (typeof options.onMount === 'function') {
        remoteApi = await options.onMount(desc);
      }
      return async () => {
        unmountCalls.push(desc);
      };
    },
  };

  const ctx = {
    get(key) {
      if (key === 'remote') return remote;
      if (key === 'remote.dsh-agy-acp') return remoteApi;
      if (key === 'slots') return ctx.slots;
      if (key === 'resources') return ctx.resources;
      if (key === 'sidebarRightTabs') return ctx.sidebarRightTabs;
      if (key === 'sidebarRight') return ctx.sidebarRight;
      if (key === 'configForms') return ctx.configForms;
      if (key === 'locale') return ctx.locale;
      return undefined;
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return cleanup;
    },
    inject(_deps, cb) {
      cb(ctx);
    },
    on(event, handler) {
      const list = eventListeners.get(event) || [];
      list.push(handler);
      eventListeners.set(event, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emitSync(event, ...args) {
      for (const fn of [...(eventListeners.get(event) || [])]) fn(...args);
    },
    slots: {
      inject(_name, fn) {
        return fn();
      },
      register(spec, component) {
        const entry = { spec, component };
        slotsRegistered.push(entry);
        return () => {
          const idx = slotsRegistered.indexOf(entry);
          if (idx >= 0) slotsRegistered.splice(idx, 1);
        };
      },
    },
    resources: {
      register(provider) {
        resourcesRegistered.push(provider);
        return () => {
          const idx = resourcesRegistered.indexOf(provider);
          if (idx >= 0) resourcesRegistered.splice(idx, 1);
        };
      },
    },
    sidebarRightTabs: {
      register(tab) {
        tabsRegistered.push(tab);
        return () => {
          const idx = tabsRegistered.indexOf(tab);
          if (idx >= 0) tabsRegistered.splice(idx, 1);
        };
      },
    },
    sidebarRight: {
      openResource(address, opts) {
        sidebarOpens.push({ method: 'openResource', address, opts });
      },
    },
    configForms: {
      get(id) {
        assert.equal(id, 'local-dsh-agy-acp');
        return form;
      },
      whileServed(ids, cb) {
        assert.deepEqual(ids, ['local-dsh-agy-acp']);
        return cb(new Set(ids));
      },
    },
    locale: {
      register(ns, dicts) {
        locales.set(ns, dicts);
        return () => locales.delete(ns);
      },
      bind(ns) {
        const lang = options.lang || 'zh';
        const dict = (locales.get(ns) && locales.get(ns)[lang]) || {};
        return (key) => dict[key] ?? key;
      },
    },
  };

  return {
    ctx,
    slotsRegistered,
    resourcesRegistered,
    tabsRegistered,
    sidebarOpens,
    mountCalls,
    unmountCalls,
    formWrites,
    setFormState(patch) {
      currentFormState = { ...currentFormState, ...patch };
      for (const fn of [...formListeners]) fn();
    },
    setApi(nextApi) {
      remoteApi = nextApi;
    },
    async disposeAll() {
      for (const off of disposers.reverse()) {
        await off();
      }
    },
  };
}

function makeSampleSnapshot(overrides = {}) {
  return {
    sessionId: 'sess-acp-01',
    acpSessionId: '79c018a0-1111-4222-8333-abcdef123456',
    active: true,
    running: true,
    phase: 'awaiting_permission',
    modelId: 'gemini-4-neon-high',
    modeId: 'default',
    lastError: null,
    tools: [
      {
        toolCallId: 'call_read_1',
        name: 'read_file',
        title: 'File demo.js',
        kind: 'read',
        status: 'completed',
        argsSummary: '{"Path":"O:\\\\AI\\\\demo.js"}',
        outputSummary: 'console.log(1)',
        locations: ['/O:/AI/demo.js'],
        startedAt: 1000,
        updatedAt: 1250,
        turnIndex: 1,
      },
      {
        toolCallId: 'call_edit_2',
        name: 'write_file',
        title: 'File demo.js',
        kind: 'edit',
        status: 'pending',
        argsSummary: '{"Path":"O:\\\\AI\\\\demo.js"}',
        outputSummary: '',
        diff: {
          path: '/O:/AI/demo.js',
          oldText: 'const x = 1;\nconsole.log(x);',
          newText: 'const x = 2;\nconsole.log(x);',
        },
        locations: ['/O:/AI/demo.js'],
        startedAt: 2000,
        updatedAt: 2400,
        turnIndex: 2,
      },
    ],
    pendingPermissions: [
      {
        requestId: 'perm-req-1',
        sessionId: 'sess-acp-01',
        acpSessionId: '79c018a0-1111-4222-8333-abcdef123456',
        toolCallId: 'call_edit_2',
        name: 'write_file',
        title: 'File demo.js',
        kind: 'edit',
        argsSummary: 'Path: O:/AI/demo.js',
        diff: {
          path: '/O:/AI/demo.js',
          oldText: 'const x = 1;\nconsole.log(x);',
          newText: 'const x = 2;\nconsole.log(x);',
        },
        locations: ['/O:/AI/demo.js'],
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Always Allow', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
        createdAt: 2100,
      },
    ],
    lastTurn: {
      turnIndex: 2,
      startedAt: 1900,
      completedAt: 4100,
      durationMs: 2200,
      status: 'completed',
      toolCount: 2,
      deniedCount: 1,
      modelId: 'gemini-4-neon-high',
      usage: {
        inputTokens: 1200,
        cacheReadTokens: 8000,
        outputTokens: 320,
        reasoningTokens: 180,
        totalTokens: 9520,
      },
    },
    usage: {
      turns: 2,
      totalInput: 3400,
      cacheRead: 16200,
      totalOutput: 850,
      thinking: 410,
    },
    ...overrides,
  };
}

test('1. Classic <script> module registration, locale files & CSS token hygiene', async () => {
  // Also verify strict isolated browser classic-script VM evaluation succeeds with no ESM syntax.
  let vmDecl = null;
  vm.runInNewContext(CLIENT_SOURCE, {
    window: { __ModuleLoader__: { load: (x) => { vmDecl = x; } } },
    console, URL, AbortController, setTimeout, clearTimeout,
  });
  assert.equal(vmDecl && vmDecl.id, 'dsh-agy-acp');

  const mini = createMiniReact();
  const { declaration, factoryExports } = loadClientModule(mini.React);

  assert.equal(declaration.id, 'dsh-agy-acp');
  assert.deepEqual(factoryExports.ACP_METHODS, [
    'getSessionSnapshot',
    'watchSession',
    'respondPermission',
    'cancelTurn',
    'listAcpModels',
    'getAccountQuota',
  ]);
  assert.equal(factoryExports.ACP_REMOTE.package, 'dsh-agy-acp');
  assert.equal(factoryExports.ACP_REMOTE.descriptors.length, 6);
  assert.equal(
    factoryExports.ACP_REMOTE.descriptors.find((d) => d.method === 'watchSession').mode,
    'stream'
  );

  // Locale JSON files exist and are valid
  const zh = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'locale/zh-CN.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'locale/en-US.json'), 'utf8'));
  assert.equal(zh.meta.title, 'Antigravity ACP');
  assert.equal(en.meta.title, 'Antigravity ACP');
  assert.ok(zh.meta.description.length > 10 && en.meta.description.length > 10);

  // CSS relies on DSH host tokens
  assert.match(factoryExports.ACP_CSS, /--dsw-alias-label-primary/);
  assert.match(factoryExports.ACP_CSS, /--dsw-alias-bg-layer-2/);
  assert.match(factoryExports.ACP_CSS, /--dsw-alias-border-l2/);
  assert.match(factoryExports.ACP_CSS, /--dsw-alias-state-warn-primary/);

  // apply(ctx) registers all 5 slots + resource provider + sidebar tab
  const env = createMockClientCtx();
  const dispose = factoryExports.apply(env.ctx);
  assert.equal(typeof dispose, 'function');

  const slotNames = env.slotsRegistered.map((s) => s.spec.name);
  assert.ok(slotNames.includes('conversation.composer.dock'));
  assert.ok(slotNames.includes('conversation.session.header.actions'));
  assert.ok(slotNames.includes('conversation.chat.turnTail'));
  assert.ok(slotNames.includes('sidebar.right.pane.tab'));
  // 设置面板已迁入插件详情页内联槽位，不再占用左侧全局设置栏
  assert.ok(!slotNames.includes('settings.section'), 'must not register into the global settings sidebar');
  assert.ok(slotNames.includes('plugins.bundle.config'));
  const bundleSlot = env.slotsRegistered.find((s) => s.spec.name === 'plugins.bundle.config');
  assert.equal(bundleSlot.spec.key, 'dsh-agy-acp', 'keyed slot key must equal package.json name');
  assert.equal(env.resourcesRegistered.length, 1);
  assert.equal(env.resourcesRegistered[0].protocol, 'agy-acp');
  assert.equal(env.tabsRegistered.length, 1);
  assert.deepEqual(env.tabsRegistered[0].patterns, ['dsh-resource://agy-acp/**']);

  await dispose();
  assert.equal(env.slotsRegistered.length, 0);
  assert.equal(env.resourcesRegistered.length, 0);
  assert.equal(env.tabsRegistered.length, 0);
});

test('2. Windows path normalization, address parsing & diff line generation', () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  assert.equal(factoryExports.normalizeWindowsPath('/O:/AI/src/app.js'), 'O:/AI/src/app.js');
  assert.equal(factoryExports.normalizeWindowsPath('file:///C:/Users/test/a.txt'), 'C:/Users/test/a.txt');
  assert.equal(factoryExports.normalizeWindowsPath('///d:/work/x.ts'), 'd:/work/x.ts');
  assert.equal(factoryExports.normalizeWindowsPath('/usr/local/bin/node'), '/usr/local/bin/node');

  assert.equal(factoryExports.acpAddress('sess-01'), 'dsh-resource://agy-acp/sess-01');
  const parsed = factoryExports.parseAcpAddress('dsh-resource://agy-acp/sess-01');
  assert.deepEqual(parsed, {
    protocol: 'agy-acp',
    sessionId: 'sess-01',
    address: 'dsh-resource://agy-acp/sess-01',
  });
  assert.equal(factoryExports.parseAcpAddress('dsh-resource://swarm/sess-01'), null);
  assert.equal(factoryExports.parseAcpAddress('https://example.com'), null);

  const built = factoryExports.buildDiffLines({
    path: '/O:/AI/demo.js',
    oldText: 'a\nb\nc',
    newText: 'a\nb2\nc',
  });
  assert.ok(built.lines.some((l) => l.kind === 'del' && l.text === '-b'));
  assert.ok(built.lines.some((l) => l.kind === 'add' && l.text === '+b2'));
  assert.equal(built.truncated, false);
});

test('3. Typert { ok: true, value } unwrapping & connection/reset stream reconnect', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  let streamCount = 0;
  let snapshotFetchCount = 0;
  let releaseStream1 = null;

  const api = {
    async getSessionSnapshot(req) {
      snapshotFetchCount += 1;
      return {
        ok: true,
        value: makeSampleSnapshot({
          sessionId: req.sessionId,
          phase: snapshotFetchCount === 1 ? 'thinking' : 'completed',
          running: snapshotFetchCount === 1,
          pendingPermissions: [],
        }),
      };
    },
    watchSession(req, signal) {
      streamCount += 1;
      const myIdx = streamCount;
      return (async function* () {
        if (myIdx === 1) {
          yield {
            ok: true,
            value: makeSampleSnapshot({
              sessionId: req.sessionId,
              phase: 'tool',
              pendingPermissions: [],
            }),
          };
          // Stay open until connection/reset aborts signal
          await new Promise((resolve) => {
            releaseStream1 = resolve;
            if (signal) signal.addEventListener('abort', resolve, { once: true });
          });
        } else {
          yield {
            ok: true,
            value: makeSampleSnapshot({
              sessionId: req.sessionId,
              phase: 'completed',
              running: false,
              pendingPermissions: [],
            }),
          };
        }
      })();
    },
    async respondPermission(req) {
      return { ok: true, value: { ok: true } };
    },
    async cancelTurn(req) {
      return { ok: true, value: { ok: true } };
    },
    async listAcpModels(req) {
      return {
        ok: true,
        value: {
          models: [
            { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', baseModel: 'gemini-4-neon', thoughtLevel: 'high' },
          ],
        },
      };
    },
  };

  const env = createMockClientCtx({ api });
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });

  // Unary envelope unwrapping
  const snap = await plugin.fetchSnapshotOnce('sess-acp-01');
  assert.equal(snap.sessionId, 'sess-acp-01');
  assert.equal(snap.phase, 'thinking');
  assert.equal(snap.tools[0].locations[0], 'O:/AI/demo.js');

  const modelsRes = await plugin.listAcpModels({ probe: true });
  assert.equal(modelsRes.models.length, 1);
  assert.equal(modelsRes.models[0].id, 'gemini-4-neon-high');

  // Stream + connection/reset reconnect
  const provider = plugin.createAcpResourceProvider();
  const ac = new AbortController();
  const frames = [];
  const iter = provider.open('dsh-resource://agy-acp/sess-acp-01', { signal: ac.signal });

  // Pull initial snapshot + first watchSession frame
  const f1 = await iter.next();
  const f2 = await iter.next();
  frames.push(f1.value, f2.value);
  assert.equal(f1.value.ok, true);
  assert.equal(f2.value.value.phase, 'tool');
  assert.equal(streamCount, 1);

  const mountsBefore = env.mountCalls.length;
  // Trigger connection/reset -> should remount & immediately reconnect stream 2
  env.ctx.emitSync('connection/reset');
  const f3 = await iter.next(); // re-fetched initial snapshot after reset
  const f4 = await iter.next(); // stream 2 frame
  frames.push(f3.value, f4.value);

  assert.ok(env.mountCalls.length > mountsBefore, 'connection/reset must remount remote descriptors');
  assert.equal(streamCount, 2, 'connection/reset must reconnect watchSession stream');
  assert.equal(f4.value.value.phase, 'completed');

  ac.abort();
  if (releaseStream1) releaseStream1();
  await plugin.dispose();
});

test('4. Composer Permission Dock: diff preview, double-click lock, error recovery & cancel fallback', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  const permCalls = [];
  let resolveFirstCall = null;
  let mode = 'hang-then-fail';

  const api = {
    async respondPermission(req) {
      permCalls.push(req);
      if (mode === 'hang-then-fail') {
        await new Promise((resolve) => { resolveFirstCall = resolve; });
        return { ok: true, value: { ok: false, error: '审批请求已超时' } };
      }
      return { ok: true, value: { ok: true } };
    },
  };

  const env = createMockClientCtx({ api });
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Dock = plugin.components.AcpPermissionDock;

  // Empty pendingPermissions -> renders null
  mini.render(Dock, {
    sessionId: 'sess-acp-01',
    snapshotOverride: makeSampleSnapshot({ pendingPermissions: [] }),
  });
  assert.equal(mini.tree, null, 'dock must hide when no pending permissions');

  // Pending permission with edit diff & leading-slash Windows path
  const snap = makeSampleSnapshot();
  mini.render(Dock, { sessionId: 'sess-acp-01', snapshotOverride: snap });
  const fullText = mini.textOf(mini.tree);
  assert.ok(fullText.includes('write_file'));
  assert.ok(fullText.includes('O:/AI/demo.js'), 'Windows leading slash must be normalized in display');
  assert.ok(fullText.includes('-const x = 1;'), 'diff oldText must render');
  assert.ok(fullText.includes('+const x = 2;'), 'diff newText must render');

  const allowBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-option-id'] === 'allow');
  const alwaysBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-option-id'] === 'allow_always');
  const denyBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-option-id'] === 'deny');
  const cancelBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-cancel-permission'] === 'true');
  assert.ok(allowBtn && alwaysBtn && denyBtn && cancelBtn, 'all ACP options + cancel fallback must render');

  // Click Allow -> triggers RPC and disables all buttons to prevent double click
  const p1 = allowBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  const allowBtnWhileBusy = mini.find((el) => el.type === 'button' && el.props['data-acp-option-id'] === 'allow');
  assert.equal(allowBtnWhileBusy.props.disabled, true, 'buttons must disable while submitting');
  // Attempt duplicate click while in flight
  await allowBtnWhileBusy.props.onClick();
  assert.equal(permCalls.length, 1, 'duplicate click during submission must be ignored');

  // Finish first call with backend failure -> re-enables buttons and renders alert error
  resolveFirstCall();
  await p1;
  const errEl = mini.find((el) => el.props['data-acp-perm-error'] === 'true');
  assert.ok(errEl, 'error message must render on failure');
  assert.ok(mini.textOf(errEl).includes('审批请求已超时'));
  const cancelAfterFail = mini.find((el) => el.type === 'button' && el.props['data-acp-cancel-permission'] === 'true');
  assert.equal(cancelAfterFail.props.disabled, false, 'buttons must re-enable after failure for retry');

  // Click cancel fallback -> sends { requestId, cancelled: true }
  mode = 'ok';
  await cancelAfterFail.props.onClick();
  assert.equal(permCalls.length, 2);
  assert.deepEqual(permCalls[1], { requestId: 'perm-req-1', cancelled: true });

  // Click sidebar shortcut button -> opens dsh-resource://agy-acp/sess-acp-01
  const openBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-open-sidebar'] === 'true');
  openBtn.props.onClick();
  assert.equal(env.sidebarOpens.length, 1);
  assert.equal(env.sidebarOpens[0].address, 'dsh-resource://agy-acp/sess-acp-01');

  mini.unmount();
  await plugin.dispose();
});

test('5. Right Sidebar Pane: model/mode/usage, cancelTurn, mirrored permissions & tool timeline', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  const cancelCalls = [];
  const api = {
    async cancelTurn(req) {
      cancelCalls.push(req);
      return { ok: true, value: { ok: true } };
    },
  };

  const env = createMockClientCtx({ api });
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Pane = plugin.components.AcpSidebarPane;

  const snap = makeSampleSnapshot();
  mini.render(Pane, {
    useTabInfo: () => ({ tab: { contentId: 'dsh-resource://agy-acp/sess-acp-01' } }),
    useResource: () => ({ status: 'live', value: snap, failure: null }),
  });

  const text = mini.textOf(mini.tree);
  assert.ok(text.includes('gemini-4-neon-high'));
  assert.ok(text.includes('mode: default'));
  assert.ok(text.includes('等待审批'));
  assert.ok(text.includes('16.2k'), 'cacheRead token count must format cleanly');
  assert.ok(mini.find((el) => el.props['data-acp-sidebar-permissions'] === 'true'), 'sidebar mirrors pending permissions');

  // Tool timeline contains both tools with durations & normalized paths
  const readToolEl = mini.find((el) => el.props['data-acp-tool-id'] === 'call_read_1');
  const editToolEl = mini.find((el) => el.props['data-acp-tool-id'] === 'call_edit_2');
  assert.ok(readToolEl && editToolEl);
  assert.ok(mini.textOf(readToolEl).includes('250ms'));
  // Completed read tool starts collapsed; click summary to expand
  const readToggle = mini.find((el) => el.type === 'button' && mini.textOf(el).includes('read_file'));
  assert.equal(readToggle.props['aria-expanded'], false);
  readToggle.props.onClick();
  const readAfter = mini.find((el) => el.props['data-acp-tool-id'] === 'call_read_1');
  assert.ok(mini.textOf(readAfter).includes('O:/AI/demo.js'));
  assert.ok(mini.textOf(readAfter).includes('console.log(1)'));

  // Filter to edit-only tools
  const editFilterBtn = mini.find((el) => el.type === 'button' && mini.textOf(el) === '编辑');
  editFilterBtn.props.onClick();
  assert.equal(mini.find((el) => el.props['data-acp-tool-id'] === 'call_read_1'), undefined);
  assert.ok(mini.find((el) => el.props['data-acp-tool-id'] === 'call_edit_2'));

  // Cancel running turn button calls cancelTurn
  const cancelTurnBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-cancel-turn'] === 'true');
  assert.ok(cancelTurnBtn);
  await cancelTurnBtn.props.onClick();
  assert.deepEqual(cancelCalls, [{ sessionId: 'sess-acp-01' }]);

  mini.unmount();
  await plugin.dispose();
});

test('6. Header Action pill visibility & TurnTail summary card behavior', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  const env = createMockClientCtx();
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Header = plugin.components.AcpHeaderAction;
  const Tail = plugin.components.AcpTurnTailCard;

  // Inactive native session -> header pill hidden
  mini.render(Header, {
    sessionId: 'sess-native',
    snapshotOverride: makeSampleSnapshot({
      sessionId: 'sess-native',
      active: false,
      running: false,
      pendingPermissions: [],
    }),
  });
  assert.equal(mini.tree, null);

  // Active session with pending permission -> shows pending badge & opens sidebar on click
  mini.render(Header, {
    sessionId: 'sess-acp-01',
    snapshotOverride: makeSampleSnapshot(),
  });
  const hdrBtn = mini.find((el) => el.props['data-dsh-agy-header-btn'] === 'true');
  assert.ok(hdrBtn);
  assert.equal(hdrBtn.props['data-has-pending'], 'true');
  assert.ok(mini.textOf(hdrBtn).includes('待审批 1'));
  hdrBtn.props.onClick();
  assert.equal(env.sidebarOpens.at(-1).address, 'dsh-resource://agy-acp/sess-acp-01');

  // TurnTail: matching lastTurn (turn 2) renders count, duration, denied badge & sidebar button
  mini.render(Tail, {
    sessionId: 'sess-acp-01',
    turn: 2,
    snapshotOverride: makeSampleSnapshot(),
  });
  const tailEl = mini.find((el) => el.props['data-dsh-agy-turn-tail'] === '2');
  assert.ok(tailEl);
  const tailText = mini.textOf(tailEl);
  assert.ok(tailText.includes('工具调用 2 次'));
  assert.ok(tailText.includes('2.2s'));
  assert.ok(tailText.includes('1 项被拒绝'));
  const tailBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-open-sidebar'] === 'true');
  tailBtn.props.onClick();
  assert.equal(env.sidebarOpens.length, 2);

  // TurnTail: unrelated turn without tools returns null
  mini.render(Tail, {
    sessionId: 'sess-acp-01',
    turn: 99,
    snapshotOverride: makeSampleSnapshot(),
  });
  assert.equal(mini.tree, null);

  mini.unmount();
  await plugin.dispose();
});

test('7. Settings section: all 9 fields, readonly lock, invalid timeout/MCP allowlist, save failure & reset rollback', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  let failKey = null;
  const env = createMockClientCtx({
    formValue: {
      agyExecutable: 'C:\\tools\\agy.exe',
      defaultMode: 'accept-edits',
      autoApproveReadOnly: false,
      showToolProgressInReasoning: true,
      processPerSession: true,
      customAgent: 'coder',
      permissionTimeoutMs: 120000,
      requestTimeoutMs: 900000,
      readOnlyMcpTools: ['context7/query-docs'],
    },
    onFormSet(key) {
      if (failKey && key === failKey) return false;
      return true;
    },
    api: {
      async listAcpModels() {
        return {
          ok: true,
          value: {
            models: [
              { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
              { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
            ],
          },
        };
      },
    },
  });

  const dispose = factoryExports.apply(env.ctx);
  const settingsSlot = env.slotsRegistered.find((s) => s.spec.name === 'plugins.bundle.config');
  assert.ok(settingsSlot);
  assert.equal(settingsSlot.spec.key, 'dsh-agy-acp');
  const Settings = settingsSlot.component;
  const injected = settingsSlot.spec.inject();

  mini.render(Settings, injected);

  // Switch defaultMode to plan
  const planBtn = mini.find((el) => el.type === 'button' && el.props['data-mode'] === 'plan');
  assert.ok(planBtn);
  await planBtn.props.onClick();
  assert.deepEqual(env.formWrites.at(-1), ['defaultMode', 'plan']);

  // Toggle autoApproveReadOnly
  const readOnlySwitch = mini.find((el) => el.type === 'button' && el.props['data-field'] === 'autoApproveReadOnly');
  await readOnlySwitch.props.onClick();
  assert.deepEqual(env.formWrites.at(-1), ['autoApproveReadOnly', true]);

  // Invalid timeout value rejected without writing
  const beforeWrites = env.formWrites.length;
  const permInput = mini.find((el) => el.type === 'input' && el.props['data-field'] === 'permissionTimeoutMs');
  permInput.props.onChange({ target: { value: '500' } });
  const permSaveBtn = mini.find((el) => el.type === 'button' && el.props['data-save-field'] === 'permissionTimeoutMs');
  await permSaveBtn.props.onClick();
  assert.equal(env.formWrites.length, beforeWrites, 'out-of-range timeout must not write');
  assert.equal(mini.find((el) => el.props['data-role'] === 'notice').props.role, 'alert');

  // Single-field save failure restores draft & alerts error
  failKey = 'customAgent';
  const agentInput = mini.find((el) => el.type === 'input' && el.props['data-field'] === 'customAgent');
  agentInput.props.onChange({ target: { value: 'broken-agent' } });
  const agentSaveBtn = mini.find((el) => el.type === 'button' && el.props['data-save-field'] === 'customAgent');
  await agentSaveBtn.props.onClick();
  assert.equal(mini.find((el) => el.props['data-role'] === 'notice').props.role, 'alert');
  assert.equal(
    mini.find((el) => el.type === 'input' && el.props['data-field'] === 'customAgent').props.value,
    'coder',
    'failed text save must revert draft to snapshot value'
  );

  // Reset defaults mid-way failure rolls back previously written keys
  failKey = 'showToolProgressInReasoning';
  const beforeResetLen = env.formWrites.length;
  const resetBtn = mini.find((el) => el.type === 'button' && el.props['data-action'] === 'reset-defaults');
  await resetBtn.props.onClick();
  const resetWrites = env.formWrites.slice(beforeResetLen);
  // First 3 defaults written, 4th fails, then 3 rollbacks in reverse order
  assert.deepEqual(resetWrites.slice(0, 4), [
    ['agyExecutable', ''],
    ['defaultMode', 'default'],
    ['autoApproveReadOnly', true],
    ['showToolProgressInReasoning', false],
  ]);
  assert.deepEqual(resetWrites.slice(4), [
    ['autoApproveReadOnly', true],
    ['defaultMode', 'plan'],
    ['agyExecutable', 'C:\\tools\\agy.exe'],
  ]);
  assert.equal(mini.find((el) => el.props['data-role'] === 'notice').props.role, 'alert');

  // Invalid readOnlyMcpTools (wildcard / dsh_swarm_bridge / dsh_swarm_coord) rejected without writing
  const beforeMcpWrites = env.formWrites.length;
  const mcpArea = mini.find((el) => el.type === 'textarea' && el.props['data-field'] === 'readOnlyMcpTools');
  assert.ok(mcpArea);
  assert.equal(mcpArea.props.value, 'context7/query-docs');
  mcpArea.props.onChange({ target: { value: 'context7/*' } });
  const mcpSaveBtn = mini.find((el) => el.type === 'button' && el.props['data-save-field'] === 'readOnlyMcpTools');
  await mcpSaveBtn.props.onClick();
  assert.equal(env.formWrites.length, beforeMcpWrites, 'wildcard MCP allowlist must not write');
  assert.equal(mini.find((el) => el.props['data-role'] === 'notice').props.role, 'alert');

  mini.find((el) => el.type === 'textarea' && el.props['data-field'] === 'readOnlyMcpTools').props.onChange({
    target: { value: 'dsh_swarm_coord_11aa22bb/swarm' },
  });
  await mini.find((el) => el.type === 'button' && el.props['data-save-field'] === 'readOnlyMcpTools').props.onClick();
  assert.equal(env.formWrites.length, beforeMcpWrites, 'dsh_swarm_coord* MCP allowlist must not write');
  assert.equal(mini.find((el) => el.props['data-role'] === 'notice').props.role, 'alert');

  // Valid readOnlyMcpTools saves normalized array
  mini.find((el) => el.type === 'textarea' && el.props['data-field'] === 'readOnlyMcpTools').props.onChange({
    target: { value: 'workspace-kb_workspace-kb/kb_search\ncontext7/query-docs' },
  });
  await mini.find((el) => el.type === 'button' && el.props['data-save-field'] === 'readOnlyMcpTools').props.onClick();
  assert.deepEqual(env.formWrites.at(-1), [
    'readOnlyMcpTools',
    ['workspace-kb_workspace-kb/kb_search', 'context7/query-docs'],
  ]);

  // Successful reset writes all 9 defaults
  failKey = null;
  const beforeOkReset = env.formWrites.length;
  await mini.find((el) => el.type === 'button' && el.props['data-action'] === 'reset-defaults').props.onClick();
  const okResetWrites = env.formWrites.slice(beforeOkReset);
  assert.equal(okResetWrites.length, 9);
  assert.deepEqual(Object.fromEntries(okResetWrites), factoryExports.SETTINGS_DEFAULTS);

  // Probe ACP models button unwraps { ok: true, value } and renders model badges
  const probeBtn = mini.find((el) => el.type === 'button' && el.props['data-action'] === 'probe-models');
  await probeBtn.props.onClick();
  assert.ok(mini.textOf(mini.tree).includes('Claude Opus 5.5 (High)'));

  // Readonly form disables all mutation controls & ignores retained click callbacks
  env.setFormState({ writable: false });
  assert.ok(mini.find((el) => el.props['data-role'] === 'readonly-banner'));
  const writesBeforeReadonly = env.formWrites.length;
  const modeBtnReadonly = mini.find((el) => el.type === 'button' && el.props['data-mode'] === 'auto');
  assert.equal(modeBtnReadonly.props.disabled, true);
  await modeBtnReadonly.props.onClick();
  assert.equal(env.formWrites.length, writesBeforeReadonly, 'readonly mode must block writes');

  // 宿主渲染 plugins.bundle.config 时只传 { view: 'page' }：闭包兜底必须仍能拿到 form/t 并完整渲染
  mini.render(Settings, { view: 'page' });
  assert.ok(mini.find((el) => el.props['data-settings-id'] === 'local-dsh-agy-acp'));
  assert.ok(mini.find((el) => el.type === 'button' && el.props['data-mode'] === 'accept-edits'));
  assert.ok(mini.find((el) => el.props['data-role'] === 'readonly-banner'));
  assert.ok(!mini.find((el) => el.type === 'h2'), '插件详情页已提供标题，面板内不再重复大标题');

  mini.unmount();
  await dispose();
});

test('8. Host <-> Client protocol parity with src/protocol.js', async () => {
  const protocolPath = path.join(PLUGIN_ROOT, 'src', 'protocol.js');
  if (!fs.existsSync(protocolPath)) return;
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const hostProtocol = require(protocolPath);

  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  assert.equal(factoryExports.PLUGIN_ID, hostProtocol.PACKAGE_NAME);
  assert.equal(factoryExports.ACP_SERVICE, hostProtocol.TYPERT_SERVICE_NAME);
  assert.equal(factoryExports.ACP_TYPERT_PACKAGE, hostProtocol.TYPERT_PACKAGE);
  assert.equal(factoryExports.ACP_SETTINGS_ID, hostProtocol.SETTINGS_ID);
  assert.equal(factoryExports.ACP_SETTINGS_NS, hostProtocol.SETTINGS_NS);
  assert.equal(factoryExports.ACP_RESOURCE_PROTOCOL, hostProtocol.RESOURCE_PROTOCOL);
  assert.equal(factoryExports.ACP_TAB_ID, hostProtocol.PANE_ID);
  assert.deepEqual(factoryExports.ACP_METHODS, hostProtocol.ACP_METHODS);
  assert.deepEqual(factoryExports.ACP_MODES, hostProtocol.ACP_MODES);
  assert.deepEqual(factoryExports.ACP_PHASES, hostProtocol.ACP_PHASES);
  assert.deepEqual(factoryExports.SETTINGS_DEFAULTS, hostProtocol.ACP_CONFIG_DEFAULTS);

  assert.equal(factoryExports.ACP_REMOTE.package, hostProtocol.ACP_REMOTE.package);
  assert.deepEqual(
    factoryExports.ACP_REMOTE.descriptors.map((d) => ({
      id: d.id,
      service: d.service,
      method: d.method,
      mode: d.mode ?? 'unary',
      reqSym: d.parameters[0].codec.typeSymbol,
      resSym: d.result.typeSymbol,
    })),
    hostProtocol.ACP_REMOTE.descriptors.map((d) => ({
      id: d.id,
      service: d.service,
      method: d.method,
      mode: d.mode ?? 'unary',
      reqSym: d.parameters[0].codec.typeSymbol,
      resSym: d.result.typeSymbol,
    }))
  );
});

test('9. P1-8: execute permission fullCommand expand/collapse & diffTruncated notice', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  const env = createMockClientCtx();
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Dock = plugin.components.AcpPermissionDock;
  const Pane = plugin.components.AcpSidebarPane;

  const tailMarker = '&& echo TAIL_SECRET_GUARD_VERIFY_999';
  const longCmd = 'node -e "' + 'x'.repeat(240) + '" ' + tailMarker;
  const shortCmd = 'git status --short';

  const snap = makeSampleSnapshot({
    tools: [
      {
        toolCallId: 'call_trunc_edit',
        name: 'write_file',
        title: 'Large file edit',
        kind: 'edit',
        status: 'pending',
        argsSummary: 'Path: O:/AI/big.js',
        outputSummary: '',
        diff: { path: '/O:/AI/big.js', oldText: 'old-1', newText: 'new-1', truncated: true },
        startedAt: 1000,
        updatedAt: 1200,
        turnIndex: 1,
      },
    ],
    pendingPermissions: [
      {
        requestId: 'perm-exec-long',
        sessionId: 'sess-acp-01',
        acpSessionId: 'acp-1',
        toolCallId: 'call_exec_long',
        name: 'run_command',
        title: 'Run long shell command',
        kind: 'execute',
        argsSummary: longCmd.slice(0, 120) + '…',
        fullCommand: longCmd,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
        createdAt: 3000,
      },
      {
        requestId: 'perm-exec-short',
        sessionId: 'sess-acp-01',
        acpSessionId: 'acp-1',
        toolCallId: 'call_exec_short',
        name: 'run_command',
        title: 'Run short command',
        kind: 'execute',
        argsSummary: shortCmd,
        fullCommand: shortCmd,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        createdAt: 3001,
      },
      {
        requestId: 'perm-diff-trunc',
        sessionId: 'sess-acp-01',
        acpSessionId: 'acp-1',
        toolCallId: 'call_trunc_edit',
        name: 'write_file',
        title: 'Edit big.js',
        kind: 'edit',
        argsSummary: 'Path: O:/AI/big.js',
        diff: { path: '/O:/AI/big.js', oldText: 'old-1', newText: 'new-1' },
        diffTruncated: true,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        createdAt: 3002,
      },
    ],
  });

  try {
    mini.render(Dock, { sessionId: 'sess-acp-01', snapshotOverride: snap });

    // Long execute command card: shows command box + toggle button, no duplicate argsSummary
    const longCard = mini.find((el) => el.props['data-acp-permission-id'] === 'perm-exec-long');
    assert.ok(longCard);
    const toggleBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-toggle-command'] === 'true');
    assert.ok(toggleBtn, 'long command must render expand button');
    assert.equal(toggleBtn.props['aria-expanded'], false);
    assert.ok(!mini.textOf(longCard).includes(tailMarker), 'collapsed preview hides tail until expanded');

    // Expand full command -> full tail marker becomes visible without truncation
    toggleBtn.props.onClick();
    const expandedCard = mini.find((el) => el.props['data-acp-permission-id'] === 'perm-exec-long');
    assert.ok(mini.textOf(expandedCard).includes(tailMarker), 'expanded command must show full tail');
    const collapseBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-toggle-command'] === 'true');
    assert.equal(collapseBtn.props['aria-expanded'], true);
    assert.equal(mini.textOf(collapseBtn), '收起命令');

    // Collapse back
    collapseBtn.props.onClick();
    assert.ok(!mini.textOf(mini.find((el) => el.props['data-acp-permission-id'] === 'perm-exec-long')).includes(tailMarker));

    // Short execute command card: renders complete command directly without toggle button
    const shortCard = mini.find((el) => el.props['data-acp-permission-id'] === 'perm-exec-short');
    assert.ok(mini.textOf(shortCard).includes(shortCmd));
    assert.equal(
      mini.findAll((el) => el.type === 'button' && el.props['data-acp-toggle-command'] === 'true').length,
      1,
      'only the long command card should have an expand/collapse toggle'
    );

    // Diff truncated notice on permission card
    const truncNotice = mini.find((el) => el.props['data-acp-diff-truncated'] === 'true');
    assert.ok(truncNotice, 'diffTruncated: true must render explicit truncation warning');
    assert.ok(mini.textOf(truncNotice).includes('Diff 已截断，仅展示部分内容'));

    // Also verify tool timeline renders diffTruncated notice when diff.truncated is true
    mini.render(Pane, {
      useTabInfo: () => ({ tab: { contentId: 'dsh-resource://agy-acp/sess-acp-01' } }),
      useResource: () => ({ status: 'live', value: snap, failure: null }),
    });
    const timelineTool = mini.find((el) => el.props['data-acp-tool-id'] === 'call_trunc_edit');
    assert.ok(timelineTool);
    assert.ok(mini.textOf(timelineTool).includes('Diff 已截断，仅展示部分内容'));
  } finally {
    mini.unmount();
    await plugin.dispose();
  }
});

test('10. P1-7: Sidebar displays gentle contextReset banner only when snapshot.contextReset is true', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  const env = createMockClientCtx();
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Pane = plugin.components.AcpSidebarPane;

  try {
    // contextReset false -> no banner
    mini.render(Pane, {
      useTabInfo: () => ({ tab: { contentId: 'dsh-resource://agy-acp/sess-acp-01' } }),
      useResource: () => ({ status: 'live', value: makeSampleSnapshot({ contextReset: false }), failure: null }),
    });
    assert.equal(mini.find((el) => el.props['data-acp-context-reset'] === 'true'), undefined);

    // contextReset true -> gentle notice banner visible in sidebar top
    mini.render(Pane, {
      useTabInfo: () => ({ tab: { contentId: 'dsh-resource://agy-acp/sess-acp-01' } }),
      useResource: () => ({ status: 'live', value: makeSampleSnapshot({ contextReset: true }), failure: null }),
    });
    const banner = mini.find((el) => el.props['data-acp-context-reset'] === 'true');
    assert.ok(banner, 'contextReset: true must display context reset notice banner');
    assert.ok(mini.textOf(banner).includes('历史 ACP 会话未能恢复，已开启新会话'));
  } finally {
    mini.unmount();
    await plugin.dispose();
  }
});

test('11. Astra P1-2: cross-session approval isolation & hook-order safety across modes', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  let resolveSessionB = null;
  const api = {
    async getSessionSnapshot(req) {
      if (req.sessionId === 'sess-A') {
        return {
          ok: true,
          value: makeSampleSnapshot({
            sessionId: 'sess-A',
            pendingPermissions: [
              {
                requestId: 'perm-A',
                sessionId: 'sess-A',
                acpSessionId: 'acp-A',
                toolCallId: 'call-A',
                name: 'write_file',
                title: 'Edit A.js',
                kind: 'edit',
                argsSummary: 'Path: O:/AI/A.js',
                options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
                createdAt: 1000,
              },
            ],
          }),
        };
      }
      return new Promise((resolve) => {
        resolveSessionB = () => resolve({
          ok: true,
          value: makeSampleSnapshot({
            sessionId: 'sess-B',
            pendingPermissions: [],
          }),
        });
      });
    },
    watchSession(_req, signal) {
      return (async function* () {
        await new Promise((resolve) => {
          if (signal) signal.addEventListener('abort', resolve, { once: true });
        });
      })();
    },
  };

  const env = createMockClientCtx({ api });
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Dock = plugin.components.AcpPermissionDock;

  try {
    // 1. Mount sess-A on fallback hub -> perm-A becomes visible
    mini.render(Dock, { sessionId: 'sess-A' });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(mini.find((el) => el.props['data-acp-permission-id'] === 'perm-A'), 'sess-A permission should render');

    // 2. Switch to sess-B while sess-B snapshot is still pending -> MUST immediately hide perm-A
    mini.render(Dock, { sessionId: 'sess-B' });
    assert.equal(
      mini.find((el) => el.props['data-acp-permission-id'] === 'perm-A'),
      undefined,
      'switching session must never display previous session approval card'
    );
    assert.equal(mini.tree, null, 'pending new session with no snapshot must render null dock');

    // Resolve sess-B cleanly
    if (resolveSessionB) resolveSessionB();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(mini.tree, null);

    // 3. Even if a malformed snapshot mixes foreign permission sessionId, PermissionCard refuses to render it
    mini.render(Dock, {
      sessionId: 'sess-B',
      snapshotOverride: makeSampleSnapshot({
        sessionId: 'sess-B',
        pendingPermissions: [
          {
            requestId: 'perm-foreign',
            sessionId: 'sess-A',
            acpSessionId: 'acp-A',
            toolCallId: 'call-A',
            name: 'write_file',
            title: 'Foreign Edit',
            kind: 'edit',
            argsSummary: 'Path: O:/AI/A.js',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
            createdAt: 1000,
          },
        ],
      }),
    });
    assert.equal(mini.find((el) => el.props['data-acp-permission-id'] === 'perm-foreign'), undefined);

    // 4. Hook-order safety: transitioning empty -> useResource -> fallback hub -> snapshotOverride must never throw
    let useResourceCalls = 0;
    const fakeUseResource = (addr) => {
      useResourceCalls += 1;
      assert.equal(addr, 'dsh-resource://agy-acp/sess-C');
      return { status: 'live', value: makeSampleSnapshot({ sessionId: 'sess-C', pendingPermissions: [] }), failure: null };
    };
    mini.render(Dock, { sessionId: '' });
    mini.render(Dock, { sessionId: 'sess-C', useResource: fakeUseResource });
    assert.equal(useResourceCalls, 1);
    mini.render(Dock, { sessionId: 'sess-A' });
    mini.render(Dock, { sessionId: 'sess-C', snapshotOverride: makeSampleSnapshot({ sessionId: 'sess-C', pendingPermissions: [] }) });
  } finally {
    mini.unmount();
    await plugin.dispose();
  }
});

test('12. Astra P1-3: mountEpoch isolates stale connection/reset promises & never fakes idle on failure frames', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  let staleFetchResolve = null;
  let fetchCalls = 0;
  let staleMountUnmounted = false;
  let staleMountResolve = null;
  let mountIdx = 0;

  const env = createMockClientCtx({
    onMount() {
      mountIdx += 1;
      if (mountIdx === 1) {
        return new Promise((resolve) => {
          staleMountResolve = () => resolve(api);
        });
      }
      return api;
    },
  });

  // Override remote.$mount to inspect stale unmount disposal directly
  const rawRemote = env.ctx.get('remote');
  let customMountCount = 0;
  rawRemote.$mount = async () => {
    customMountCount += 1;
    const idx = customMountCount;
    if (idx === 1) {
      await new Promise((resolve) => { staleMountResolve = resolve; });
      return async () => { staleMountUnmounted = true; };
    }
    return async () => {};
  };

  const api = {
    async getSessionSnapshot(req) {
      fetchCalls += 1;
      const callNum = fetchCalls;
      if (callNum === 1) {
        return new Promise((resolve) => {
          staleFetchResolve = () => resolve({
            ok: true,
            value: makeSampleSnapshot({ sessionId: req.sessionId, phase: 'thinking', pendingPermissions: [] }),
          });
        });
      }
      if (callNum === 2) {
        return { ok: false, error: { message: 'backend temporary error' } };
      }
      return {
        ok: true,
        value: makeSampleSnapshot({ sessionId: req.sessionId, phase: 'completed', running: false, pendingPermissions: [] }),
      };
    },
    watchSession(req, signal) {
      return (async function* () {
        yield { ok: false, error: 'stream dropped' };
        yield { bogus: 'not-a-snapshot' };
        yield {
          ok: true,
          value: makeSampleSnapshot({ sessionId: req.sessionId, phase: 'completed', running: false, pendingPermissions: [] }),
        };
        await new Promise((resolve) => {
          if (signal) signal.addEventListener('abort', resolve, { once: true });
        });
      })();
    },
  };
  env.setApi(api);

  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  try {
    // Trigger connection/reset while initial mount #1 is still in flight
    env.ctx.emitSync('connection/reset');
    // Resolve stale mount #1 -> must immediately dispose its own unmount handle without corrupting epoch 2
    if (staleMountResolve) staleMountResolve();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(staleMountUnmounted, true, 'stale mount from prior epoch must self-dispose');

    // Start stale fetch #1, then trigger connection/reset before it resolves
    const staleFetchPromise = plugin.fetchSnapshotOnce('sess-epoch');
    await new Promise((r) => setTimeout(r, 5));
    env.ctx.emitSync('connection/reset');
    if (staleFetchResolve) staleFetchResolve();
    await assert.rejects(
      () => staleFetchPromise,
      (err) => err && err.code === 'DSH_AGY_ACP_STALE_EPOCH',
      'fetch resolved after connection/reset must reject with stale epoch error'
    );

    // Provider must yield explicit failure frames for error envelope & malformed stream frame (never fake idle)
    const provider = plugin.createAcpResourceProvider();
    const ac = new AbortController();
    const iter = provider.open('dsh-resource://agy-acp/sess-epoch', { signal: ac.signal });

    const f1 = await iter.next(); // callNum 2 -> { ok: false, error }
    assert.equal(f1.value.ok, false);
    assert.match(f1.value.failure.message, /backend temporary error/);

    const f2 = await iter.next(); // watchSession frame 1 -> { ok: false, error: 'stream dropped' }
    assert.equal(f2.value.ok, false);
    assert.equal(f2.value.failure.code, 'dsh-agy-acp/stream-error');

    const f3 = await iter.next(); // watchSession frame 2 -> malformed { bogus }
    assert.equal(f3.value.ok, false);
    assert.equal(f3.value.failure.code, 'dsh-agy-acp/invalid-frame');

    const f4 = await iter.next(); // watchSession frame 3 -> valid snapshot
    assert.equal(f4.value.ok, true);
    assert.equal(f4.value.value.phase, 'completed');

    ac.abort();
  } finally {
    await plugin.dispose();
  }
});

test('13. Astra P1-4 & P2: frontend 400-line diff cap notice, idle timeout copy & failedCount vs deniedCount separation', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  // 1. Verify idle timeout copy in SETTINGS_DICTS & locale JSON files
  assert.match(factoryExports.SETTINGS_DICTS.zh.requestTimeoutHint, /空闲超时/);
  assert.match(factoryExports.SETTINGS_DICTS.zh.requestTimeoutHint, /等待审批期间暂停/);
  assert.match(factoryExports.SETTINGS_DICTS.en.requestTimeoutHint, /Inactivity idle timeout/i);
  assert.match(factoryExports.SETTINGS_DICTS.en.requestTimeoutHint, /pauses while awaiting permission/i);

  const zhLocale = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'locale/zh-CN.json'), 'utf8'));
  const enLocale = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'locale/en-US.json'), 'utf8'));
  assert.match(zhLocale.settings.requestTimeoutMs, /空闲超时/);
  assert.match(enLocale.settings.requestTimeoutMs, /Inactivity idle timeout/i);

  const env = createMockClientCtx();
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const DiffPreview = plugin.components.DiffPreview;
  const Tail = plugin.components.AcpTurnTailCard;

  try {
    // 2. Frontend 400-line cap notice on DiffPreview (distinct from backend diffTruncated)
    const bigNewText = Array.from({ length: 450 }, (_, i) => 'line ' + (i + 1)).join('\n');
    mini.render(DiffPreview, {
      diff: { path: '/O:/AI/huge.txt', newText: bigNewText },
      diffTruncated: false,
      defaultMaxLines: 20,
    });
    const toggleBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-toggle-diff'] === 'true');
    assert.ok(toggleBtn);
    assert.ok(mini.textOf(toggleBtn).includes('400'));
    assert.equal(mini.find((el) => el.props['data-acp-diff-frontend-capped'] === 'true'), undefined);
    assert.equal(mini.find((el) => el.props['data-acp-diff-truncated'] === 'true'), undefined);

    toggleBtn.props.onClick();
    const cappedNotice = mini.find((el) => el.props['data-acp-diff-frontend-capped'] === 'true');
    assert.ok(cappedNotice, 'expanding >400-line diff must show frontend cap notice');
    assert.ok(mini.textOf(cappedNotice).includes('前端仅展示前 400 行（共 450 行）'));
    assert.equal(mini.find((el) => el.props['data-acp-diff-truncated'] === 'true'), undefined);

    // 3. summarizeTurnForTail & AcpTurnTailCard separate failedCount from deniedCount
    const snapWithFailedEarlierTurn = makeSampleSnapshot({
      tools: [
        {
          toolCallId: 'call_fail_t1',
          name: 'run_command',
          title: 'failing command',
          kind: 'execute',
          status: 'failed',
          argsSummary: 'npm test',
          outputSummary: 'exit 1',
          startedAt: 1000,
          updatedAt: 1800,
          turnIndex: 1,
        },
      ],
      lastTurn: {
        turnIndex: 2,
        startedAt: 2000,
        completedAt: 3000,
        durationMs: 1000,
        status: 'completed',
        toolCount: 1,
        deniedCount: 0,
      },
    });
    const t1Summary = factoryExports.summarizeTurnForTail(snapWithFailedEarlierTurn, 1);
    assert.equal(t1Summary.failedCount, 1);
    assert.equal(t1Summary.deniedCount, 0, 'ordinary tool failure must NOT be counted as permission denial');

    mini.render(Tail, {
      sessionId: 'sess-acp-01',
      turn: 1,
      snapshotOverride: snapWithFailedEarlierTurn,
    });
    const failedBadge = mini.find((el) => el.props['data-acp-failed-badge'] === 'true');
    assert.ok(failedBadge);
    assert.ok(mini.textOf(failedBadge).includes('1 项失败'));
    assert.equal(
      mini.find((el) => el.props['data-acp-denied-badge'] === 'true'),
      undefined,
      'turn with failed tool and 0 denials must not show permission denied badge'
    );
  } finally {
    mini.unmount();
    await plugin.dispose();
  }
});

test('14. Upgraded sidebar stats (total/speed/cache%/context%) & embedded /O:/ title normalization', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  const env = createMockClientCtx();
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Pane = plugin.components.AcpSidebarPane;
  const Tail = plugin.components.AcpTurnTailCard;

  try {
    const snap = makeSampleSnapshot({
      running: false,
      phase: 'completed',
      pendingPermissions: [],
      tools: [
        {
          toolCallId: 'call_slash_title',
          name: 'read_file',
          title: 'File /O:/AI/README.md',
          kind: 'read',
          status: 'completed',
          argsSummary: 'O:/AI/README.md',
          outputSummary: 'ok',
          locations: ['/O:/AI/README.md'],
          startedAt: 1000,
          updatedAt: 1080,
          turnIndex: 2,
        },
      ],
      usage: {
        turns: 2,
        totalInput: 58900,
        cacheRead: 27900,
        cacheWrite: 0,
        totalOutput: 2785,
        thinking: 1417,
        totalTokens: 89585,
        totalDurationMs: 28000,
        contextUsed: 62915,
        contextSize: 1048576,
      },
      lastTurn: {
        turnIndex: 2,
        startedAt: 1000,
        completedAt: 11000,
        durationMs: 10000,
        status: 'completed',
        toolCount: 1,
        deniedCount: 0,
        modelId: 'gemini-4-neon-high',
        usage: {
          inputTokens: 32000,
          cacheReadTokens: 27900,
          cacheWriteTokens: 0,
          outputTokens: 900,
          reasoningTokens: 400,
          totalTokens: 60800,
        },
      },
    });

    mini.render(Pane, {
      sessionId: 'sess-acp-01',
      tab: { contentId: 'dsh-resource://agy-acp/sess-acp-01' },
      snapshotOverride: snap,
    });

    const paneText = mini.textOf(mini.tree);
    assert.ok(paneText.includes('2 轮 · 1 工具'), 'must show turns and tool count');
    assert.ok(paneText.includes('89.6k tok'), 'must show total tokens');
    assert.ok(paneText.includes('99 tok/s'), 'must show tokens/sec');
    assert.ok(paneText.includes('27.9k · 32%'), 'must show cache hit tokens and hit percentage');
    assert.ok(paneText.includes('6%'), 'must show context occupancy percentage');
    assert.ok(paneText.includes('62.9k / 1.05M'), 'must show context used / size');
    assert.ok(paneText.includes('File O:/AI/README.md'), 'must strip stray leading slash in tool title');
    assert.equal(paneText.includes('File /O:/AI/README.md'), false);

    mini.render(Tail, {
      sessionId: 'sess-acp-01',
      turn: 2,
      snapshotOverride: snap,
    });
    const tailText = mini.textOf(mini.tree);
    assert.ok(tailText.includes('90 tok/s'), 'turn tail must show per-turn output speed');
    assert.ok(tailText.includes('缓存 47%'), 'turn tail must show per-turn cache hit rate');
  } finally {
    mini.unmount();
    await plugin.dispose();
  }
});

test('15. Account quota strip in Sidebar & Settings (agy -p /usage) renders groups, bars, countdown & refresh', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  const future5h = new Date(Date.now() + 4 * 3600 * 1000 + 25 * 60 * 1000).toISOString();
  const futureWeekly = new Date(Date.now() + 36 * 3600 * 1000).toISOString();
  const sampleQuota = {
    fetchedAt: Date.now(),
    groups: [
      {
        name: 'Gemini Models',
        buckets: [
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 0.99,
            remainingPercent: 99,
            resetTime: future5h,
          },
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: 0.98,
            remainingPercent: 98,
            resetTime: futureWeekly,
          },
        ],
      },
      {
        name: 'Claude and GPT models',
        buckets: [
          {
            id: '3p-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 1,
            remainingPercent: 100,
            resetTime: null,
          },
          {
            id: '3p-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: 0.12,
            remainingPercent: 12,
            resetTime: futureWeekly,
          },
        ],
      },
    ],
  };

  const quotaCalls = [];
  const env = createMockClientCtx({
    api: {
      async getAccountQuota(req) {
        quotaCalls.push(req);
        return { ok: true, value: { quota: sampleQuota, cached: !req?.force } };
      },
    },
  });
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Pane = plugin.components.AcpSidebarPane;

  try {
    // 1. Sidebar renders quotaOverride directly with groups, percentages, bars, and countdown
    mini.render(Pane, {
      sessionId: 'sess-acp-01',
      tab: { contentId: 'dsh-resource://agy-acp/sess-acp-01' },
      snapshotOverride: makeSampleSnapshot({ pendingPermissions: [] }),
      quotaOverride: sampleQuota,
    });
    const strip = mini.find((el) => el.props['data-acp-quota-strip'] === 'true');
    assert.ok(strip, 'sidebar must render quota strip');
    const stripText = mini.textOf(strip);
    assert.ok(stripText.includes('Gemini'));
    assert.ok(stripText.includes('Claude / GPT'));
    assert.ok(stripText.includes('99%'));
    assert.ok(stripText.includes('12%'));
    assert.ok(stripText.includes('满额'));
    assert.ok(stripText.includes('后刷新'));

    // Low quota (12%) uses error tone class
    const lowFill = mini.find((el) => typeof el.props.className === 'string' && el.props.className.includes('dsh-agy-quota-fill-error'));
    assert.ok(lowFill, '12% remaining bucket must render error tone bar');

    // Clicking Refresh sends { force: true }
    const refreshBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-refresh-quota'] === 'true');
    assert.ok(refreshBtn);
    await refreshBtn.props.onClick();
    assert.deepEqual(quotaCalls.at(-1), { force: true });

    // 2. Inline bundle config panel queries quota on button click
    const settingsSlot = env.slotsRegistered.find((s) => s.spec.name === 'plugins.bundle.config');
    assert.ok(settingsSlot);
    mini.render(settingsSlot.component, settingsSlot.spec.inject());
    const fetchBtn = mini.find((el) => el.type === 'button' && el.props['data-action'] === 'fetch-quota');
    assert.ok(fetchBtn, 'settings must include fetch-quota button');
    await fetchBtn.props.onClick();
    assert.ok(mini.textOf(mini.tree).includes('Claude / GPT'));
    assert.ok(mini.textOf(mini.tree).includes('12%'));
  } finally {
    mini.unmount();
    await plugin.dispose();
  }
});

test('16. AcpTurnTailCard expandable read-only tool details, historical vs latest isolation, redaction & zero-tool guard', async () => {
  const mini = createMiniReact();
  const { factoryExports } = loadClientModule(mini.React);

  assert.equal(factoryExports.SETTINGS_DEFAULTS.showToolProgressInReasoning, false);

  const env = createMockClientCtx();
  const plugin = new factoryExports.AcpClientPlugin(env.ctx, { React: mini.React });
  const Tail = plugin.components.AcpTurnTailCard;

  const multiTurnSnap = makeSampleSnapshot({
    running: false,
    phase: 'completed',
    pendingPermissions: [],
    tools: [
      {
        toolCallId: 't1_read',
        name: 'read_file',
        title: 'File /O:/AI/README.md',
        kind: 'read',
        status: 'completed',
        argsSummary: 'O:/AI/README.md',
        outputSummary: 'ok',
        locations: ['/O:/AI/README.md'],
        startedAt: 1000,
        updatedAt: 1120,
        turnIndex: 1,
      },
      {
        toolCallId: 't1_search',
        name: 'grep_search',
        title: 'Search turnTail',
        kind: 'search',
        status: 'completed',
        argsSummary: 'turnTail',
        outputSummary: '2 matches',
        startedAt: 1150,
        updatedAt: 1350,
        turnIndex: 1,
      },
      {
        toolCallId: 't2_edit',
        name: 'write_file',
        title: 'File /O:/AI/app.js',
        kind: 'edit',
        status: 'completed',
        argsSummary: 'O:/AI/app.js',
        outputSummary: 'written',
        locations: ['/O:/AI/app.js'],
        startedAt: 2000,
        updatedAt: 2450,
        turnIndex: 2,
      },
      {
        toolCallId: 't2_exec_fail',
        name: 'run_command',
        title: 'Run npm test',
        kind: 'execute',
        status: 'failed',
        argsSummary: 'npm test',
        outputSummary: 'Command failed Bearer ya29.secret_token_999999 at C:\\Users\\alice\\repo (exit 1)',
        startedAt: 2500,
        updatedAt: 3700,
        turnIndex: 2,
      },
    ],
    lastTurn: {
      turnIndex: 2,
      startedAt: 1950,
      completedAt: 4150,
      durationMs: 2200,
      status: 'completed',
      toolCount: 2,
      deniedCount: 1,
      modelId: 'gemini-4-neon-high',
      usage: {
        inputTokens: 12000,
        cacheReadTokens: 48000,
        cacheWriteTokens: 0,
        outputTokens: 660,
        reasoningTokens: 200,
        totalTokens: 60660,
      },
    },
  });

  try {
    // 1. Latest turn (turn 2) starts collapsed as a compact capsule with toggle button
    mini.render(Tail, {
      sessionId: 'sess-acp-01',
      turn: 2,
      snapshotOverride: multiTurnSnap,
    });
    const tailEl = mini.find((el) => el.props['data-dsh-agy-turn-tail'] === '2');
    assert.ok(tailEl);
    assert.equal(tailEl.props['data-acp-turn-is-latest'], 'true');
    assert.equal(tailEl.props['data-acp-tail-expanded'], 'false');
    assert.equal(mini.find((el) => el.props['data-acp-turn-tools-list'] !== undefined), undefined);
    const collapsedText = mini.textOf(tailEl);
    assert.ok(collapsedText.includes('gemini-4-neon-high'));
    assert.ok(collapsedText.includes('工具调用 2 次'));
    assert.ok(collapsedText.includes('2.2s'));
    assert.ok(collapsedText.includes('300 tok/s'));
    assert.ok(collapsedText.includes('60.7k tok'));
    assert.ok(collapsedText.includes('缓存 80%'));
    assert.ok(collapsedText.includes('1 项被拒绝'));
    assert.ok(collapsedText.includes('1 项失败'));

    const toggleBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-toggle-turn-tools'] === 'true');
    assert.ok(toggleBtn);
    assert.equal(toggleBtn.props['aria-expanded'], false);

    // 2. Expand turn 2 -> renders ONLY turn 2 tools in order, with redacted error summary
    toggleBtn.props.onClick();
    const listEl = mini.find((el) => el.props['data-acp-turn-tools-list'] === '2');
    assert.ok(listEl, 'expanded latest turn must render read-only tool details list');
    const items = mini.findAll((el) => el.props['data-acp-tail-tool-id'] !== undefined);
    assert.deepEqual(
      items.map((el) => el.props['data-acp-tail-tool-id']),
      ['t2_edit', 't2_exec_fail'],
      'latest turn must list only turn 2 tools in exact order'
    );
    const editText = mini.textOf(items[0]);
    assert.ok(editText.includes('已完成'));
    assert.ok(editText.includes('编辑'));
    assert.ok(editText.includes('write_file'));
    assert.ok(editText.includes('File O:/AI/app.js'));
    assert.ok(editText.includes('450ms'));

    const failText = mini.textOf(items[1]);
    assert.ok(failText.includes('失败'));
    assert.ok(failText.includes('执行'));
    assert.ok(failText.includes('run_command'));
    assert.ok(failText.includes('1.2s'));
    const errEl = mini.find((el) => el.props['data-acp-tail-tool-error'] === 't2_exec_fail');
    assert.ok(errEl, 'failed tool must display redacted error summary');
    const errText = mini.textOf(errEl);
    assert.match(errText, /\[REDACTED\]/);
    assert.doesNotMatch(errText, /secret_token_999999/);
    assert.doesNotMatch(errText, /alice/);

    // Clicking a tool item opens the right sidebar for full args & diff
    const openItemBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-tail-tool-open'] === 't2_edit');
    assert.ok(openItemBtn);
    openItemBtn.props.onClick();
    assert.equal(env.sidebarOpens.length, 1);
    assert.equal(env.sidebarOpens[0].address, 'dsh-resource://agy-acp/sess-acp-01');

    // Collapse back hides the tool list
    const collapseBtn = mini.find((el) => el.type === 'button' && el.props['data-acp-toggle-turn-tools'] === 'true');
    assert.equal(collapseBtn.props['aria-expanded'], true);
    collapseBtn.props.onClick();
    assert.equal(mini.find((el) => el.props['data-acp-turn-tools-list'] !== undefined), undefined);

    // 3. Historical turn (turn 1) starts independently collapsed, shows T1 badge, and expands ONLY turn 1 tools
    mini.render(Tail, {
      sessionId: 'sess-acp-01',
      turn: 1,
      snapshotOverride: multiTurnSnap,
    });
    const histTail = mini.find((el) => el.props['data-dsh-agy-turn-tail'] === '1');
    assert.ok(histTail);
    assert.equal(histTail.props['data-acp-turn-is-latest'], 'false');
    assert.ok(mini.find((el) => el.props['data-acp-turn-history-badge'] === 'true'));
    const histToggle = mini.find((el) => el.type === 'button' && el.props['data-acp-toggle-turn-tools'] === 'true');
    assert.ok(histToggle);
    histToggle.props.onClick();
    const histItems = mini.findAll((el) => el.props['data-acp-tail-tool-id'] !== undefined);
    assert.deepEqual(
      histItems.map((el) => el.props['data-acp-tail-tool-id']),
      ['t1_read', 't1_search'],
      'historical turn must list only turn 1 tools in exact order'
    );
    assert.ok(mini.textOf(histItems[1]).includes('检索'));

    // 4. Zero-tool latest turn renders compact capsule with NO expand toggle and NO tool list
    const zeroToolSnap = makeSampleSnapshot({
      running: false,
      phase: 'completed',
      pendingPermissions: [],
      tools: [
        {
          toolCallId: 't1_old',
          name: 'read_file',
          title: 'Old turn tool',
          kind: 'read',
          status: 'completed',
          startedAt: 1000,
          updatedAt: 1100,
          turnIndex: 1,
        },
      ],
      lastTurn: {
        turnIndex: 2,
        startedAt: 3000,
        completedAt: 3500,
        durationMs: 500,
        status: 'completed',
        toolCount: 0,
        deniedCount: 0,
        modelId: 'gemini-4-neon-high',
        usage: {
          inputTokens: 500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 100,
          reasoningTokens: 0,
          totalTokens: 600,
        },
      },
    });
    mini.render(Tail, {
      sessionId: 'sess-acp-01',
      turn: 2,
      snapshotOverride: zeroToolSnap,
    });
    const zeroTail = mini.find((el) => el.props['data-dsh-agy-turn-tail'] === '2');
    assert.ok(zeroTail);
    assert.ok(mini.textOf(zeroTail).includes('工具调用 0 次'));
    assert.equal(
      mini.find((el) => el.type === 'button' && el.props['data-acp-toggle-turn-tools'] === 'true'),
      undefined,
      '0-tool turn must NOT render an expand button'
    );
    assert.equal(
      mini.find((el) => el.props['data-acp-turn-tools-list'] !== undefined),
      undefined,
      '0-tool turn must NOT render an expanded tool list'
    );
  } finally {
    mini.unmount();
    await plugin.dispose();
  }
});



