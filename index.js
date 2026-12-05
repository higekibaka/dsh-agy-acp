'use strict';

/**
 * `dsh-agy-acp` — Host Cordis Plugin for DeepSeek Harness
 *
 * Route A compliant Antigravity ACP integration:
 * - Exposes `ctx.agyAcp` (`AgyAcpService`) for both the main chat provider and
 *   optional `dsh-agy-swarm` ACP subagents.
 * - Registers the `'agy-acp'` LLM adapter (`AgyAcpAdapter`) on `ctx.llm`.
 * - Registers the `'dsh-agy-acp'` Typert remote service (snapshot, watch stream,
 *   interactive permission responses, turn cancellation, model listing).
 * - Uses `.volatile()` Config + `loader/volatile-update` + dedicated settings page.
 */

const runtime = require('./runtime.js');
const {
  ACP_CONFIG_DEFAULTS,
  ACP_METHODS,
  ACP_MODES,
  ACP_REMOTE,
  PLUGIN_ID,
  PROVIDER_ID,
  SERVICE_NAME,
  TYPERT_PACKAGE,
  TYPERT_SERVICE_NAME,
  normalizeAcpConfig,
  parseAcpRequest,
  parseAcpResult,
} = require('./src/protocol.js');
const { AgyAcpService } = require('./src/service.js');
const { createAgyAcpAdapter } = require('./src/adapter.js');

const REMOTE_METHOD_DESCRIPTOR_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/* ------------------------------------------------------------------ */
/* Config (Schemastery .volatile() with offline Standard Schema)      */
/* ------------------------------------------------------------------ */

function makeFallbackConfigSchema() {
  return {
    '~standard': {
      version: 1,
      vendor: PLUGIN_ID,
      validate(value) {
        const input = value && typeof value === 'object' ? value : {};
        const issues = [];
        if (input.agyExecutable !== undefined && typeof input.agyExecutable !== 'string') {
          issues.push({ message: 'agyExecutable must be a string', path: ['agyExecutable'] });
        }
        if (input.defaultMode !== undefined && !ACP_MODES.includes(input.defaultMode)) {
          issues.push({
            message: `defaultMode must be one of ${ACP_MODES.join(', ')}`,
            path: ['defaultMode'],
          });
        }
        if (input.autoApproveReadOnly !== undefined && typeof input.autoApproveReadOnly !== 'boolean') {
          issues.push({ message: 'autoApproveReadOnly must be a boolean', path: ['autoApproveReadOnly'] });
        }
        if (
          input.showToolProgressInReasoning !== undefined &&
          typeof input.showToolProgressInReasoning !== 'boolean'
        ) {
          issues.push({
            message: 'showToolProgressInReasoning must be a boolean',
            path: ['showToolProgressInReasoning'],
          });
        }
        if (input.processPerSession !== undefined && typeof input.processPerSession !== 'boolean') {
          issues.push({ message: 'processPerSession must be a boolean', path: ['processPerSession'] });
        }
        if (input.customAgent !== undefined && typeof input.customAgent !== 'string') {
          issues.push({ message: 'customAgent must be a string', path: ['customAgent'] });
        }
        if (
          input.permissionTimeoutMs !== undefined &&
          (!Number.isFinite(input.permissionTimeoutMs) ||
            input.permissionTimeoutMs < 5000 ||
            input.permissionTimeoutMs > 3600000)
        ) {
          issues.push({
            message: 'permissionTimeoutMs must be between 5000 and 3600000',
            path: ['permissionTimeoutMs'],
          });
        }
        if (
          input.requestTimeoutMs !== undefined &&
          (!Number.isFinite(input.requestTimeoutMs) ||
            input.requestTimeoutMs < 10000 ||
            input.requestTimeoutMs > 3600000)
        ) {
          issues.push({
            message: 'requestTimeoutMs must be between 10000 and 3600000',
            path: ['requestTimeoutMs'],
          });
        }
        if (
          input.readOnlyMcpTools !== undefined &&
          (!Array.isArray(input.readOnlyMcpTools) ||
            input.readOnlyMcpTools.some((item) => typeof item !== 'string'))
        ) {
          issues.push({
            message: 'readOnlyMcpTools must be an array of strings',
            path: ['readOnlyMcpTools'],
          });
        }
        if (issues.length > 0) return { issues };
        return { value: normalizeAcpConfig(input) };
      },
    },
  };
}

function buildConfigSchema() {
  const z = runtime.loadSchemastery();
  if (
    z &&
    typeof z.object === 'function' &&
    typeof z.string === 'function' &&
    typeof z.boolean === 'function' &&
    typeof z.number === 'function' &&
    typeof z.union === 'function' &&
    typeof z.array === 'function'
  ) {
    try {
      const modeUnion =
        typeof z.const === 'function'
          ? z.union(ACP_MODES.map((m) => z.const(m)))
          : z.union([...ACP_MODES]);
      return z.object({
        agyExecutable: z.string().default(ACP_CONFIG_DEFAULTS.agyExecutable).volatile(),
        defaultMode: modeUnion.default(ACP_CONFIG_DEFAULTS.defaultMode).volatile(),
        autoApproveReadOnly: z.boolean().default(ACP_CONFIG_DEFAULTS.autoApproveReadOnly).volatile(),
        showToolProgressInReasoning: z
          .boolean()
          .default(ACP_CONFIG_DEFAULTS.showToolProgressInReasoning)
          .volatile(),
        processPerSession: z.boolean().default(ACP_CONFIG_DEFAULTS.processPerSession).volatile(),
        customAgent: z.string().default(ACP_CONFIG_DEFAULTS.customAgent).volatile(),
        permissionTimeoutMs: z
          .number()
          .step(1)
          .min(5000)
          .max(3600000)
          .default(ACP_CONFIG_DEFAULTS.permissionTimeoutMs)
          .volatile(),
        requestTimeoutMs: z
          .number()
          .step(1)
          .min(10000)
          .max(3600000)
          .default(ACP_CONFIG_DEFAULTS.requestTimeoutMs)
          .volatile(),
        readOnlyMcpTools: z.array(z.string()).default([]).volatile(),
      });
    } catch {
      // Fall back to zero-dependency Standard Schema on version mismatch
    }
  }
  return makeFallbackConfigSchema();
}

const Config = buildConfigSchema();

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

function injectService(ctx, serviceName, callback) {
  if (typeof ctx?.inject === 'function') {
    ctx.inject([serviceName], (subCtx) => callback(subCtx));
  } else if (ctx && (ctx[serviceName] || ctx.get?.(serviceName))) {
    callback(ctx);
  }
}

function provideHostService(ctx, name, value) {
  if (typeof ctx?.provide === 'function') {
    return ctx.provide(name, value);
  }
  if (typeof ctx?.reflect?.provide === 'function') {
    return ctx.reflect.provide(name, value);
  }
  if (ctx && typeof ctx === 'object') {
    ctx[name] = value;
  }
  return () => {
    if (ctx && ctx[name] === value) {
      delete ctx[name];
    }
  };
}

function mountDedicatedSettings(ctx) {
  if (typeof ctx?.inject !== 'function') return;
  try {
    ctx.inject(['settings'], (settingsCtx) => {
      const settings = settingsCtx && settingsCtx.settings;
      if (!settings || typeof settings.configure !== 'function') return;
      const configure = () => settings.configure({ auto: false }, ctx.fiber);
      if (typeof settingsCtx.effect === 'function') {
        settingsCtx.effect(configure, 'dsh-agy-acp: dedicated settings page');
      } else {
        configure();
      }
    });
  } catch {
    // Non-fatal if host does not expose settings service
  }
}

function mountSessionMappingStorage(ctx, service) {
  injectService(ctx, 'storageDomain', async (storageCtx) => {
    const zodMod = runtime.requireHostModule('zod');
    const z = zodMod?.z || zodMod?.default || zodMod;
    if (!z || typeof z.object !== 'function') return;

    let disposed = false;
    let domain = null;
    if (typeof storageCtx.effect === 'function') {
      storageCtx.effect(
        () => async () => {
          disposed = true;
          await service.attachMappingTable(null);
          if (domain && typeof domain.close === 'function') {
            try {
              await domain.close();
            } catch {
              // ignore
            }
          }
        },
        'dsh-agy-acp: session mapping storage'
      );
    }

    try {
      const mappingSchema = z.object({
        acpSessionId: z.string().min(1),
        cwd: z.string(),
        modelId: z.string().nullable(),
        modeId: z.string().nullable(),
        updatedAt: z.number().int().nonnegative(),
      });
      domain = await storageCtx.storageDomain.open({
        name: 'local_dsh_agy_acp_sessions',
        version: 1,
        layout: 'per-record',
        tables: {
          mappings: { valueSchema: mappingSchema },
        },
      });
      if (disposed) {
        await domain.close();
        return;
      }
      const table = domain.table('mappings');
      await service.attachMappingTable(table);
    } catch {
      try {
        await domain?.close?.();
      } catch {
        // ignore
      }
      storageCtx.logger?.warn?.(
        'Antigravity ACP session mapping storage unavailable; falling back to in-memory session mapping.'
      );
    }
  });
}

/* ------------------------------------------------------------------ */
/* Typert Remote Service (`dsh-agy-acp`)                              */
/* ------------------------------------------------------------------ */

function mountAcpRemoteService(ctx, service) {
  const typertProto = runtime.loadTypertProtocol();

  const attachRemotePrototypeMarkers = (Proto) => {
    if (typertProto && typeof typertProto.Remote === 'function') {
      try {
        const initializers = [];
        const addDec = (methodName, isStream = false) => {
          const decorator = isStream ? typertProto.Remote({ mode: 'stream' }) : typertProto.Remote;
          decorator(Proto[methodName], {
            name: methodName,
            private: false,
            static: false,
            addInitializer(fn) {
              initializers.push(fn);
            },
          });
        };
        addDec('getSessionSnapshot', false);
        addDec('watchSession', true);
        addDec('respondPermission', false);
        addDec('cancelTurn', false);
        addDec('listAcpModels', false);
        addDec('getAccountQuota', false);
        return initializers;
      } catch {
        // fall through to manual descriptor metadata
      }
    }

    try {
      Object.defineProperty(Proto, REMOTE_METHOD_DESCRIPTOR_KEY, {
        configurable: true,
        value: Object.freeze({
          version: 1,
          methods: Object.freeze([
            Object.freeze({ method: 'getSessionSnapshot', invocation: Object.freeze({ kind: 'direct' }) }),
            Object.freeze({
              method: 'watchSession',
              mode: 'stream',
              invocation: Object.freeze({ kind: 'direct' }),
            }),
            Object.freeze({ method: 'respondPermission', invocation: Object.freeze({ kind: 'direct' }) }),
            Object.freeze({ method: 'cancelTurn', invocation: Object.freeze({ kind: 'direct' }) }),
            Object.freeze({ method: 'listAcpModels', invocation: Object.freeze({ kind: 'direct' }) }),
            Object.freeze({ method: 'getAccountQuota', invocation: Object.freeze({ kind: 'direct' }) }),
          ]),
        }),
      });
    } catch {
      // ignore if prototype is sealed
    }
    return null;
  };

  const defineMethods = (BaseClass) =>
    class AgyAcpRemoteService extends BaseClass {
      constructor(hostCtx) {
        if (BaseClass === Object) {
          super();
          this.ctx = hostCtx;
          this.name = TYPERT_SERVICE_NAME;
          this.typertRemote = Object.freeze({
            service: this,
            serviceKey: TYPERT_SERVICE_NAME,
            namespace: TYPERT_SERVICE_NAME,
          });
          if (
            hostCtx?.root?.reflect?.props &&
            !Object.hasOwn(hostCtx.root.reflect.props, 'invocation') &&
            typeof hostCtx.root.accessor === 'function'
          ) {
            hostCtx.root.accessor('invocation', { get: () => undefined });
          }
          provideHostService(hostCtx, TYPERT_SERVICE_NAME, this);
        } else {
          super(hostCtx, TYPERT_SERVICE_NAME);
        }
      }

      async getSessionSnapshot(request) {
        const parsed = parseAcpRequest('getSessionSnapshot', request);
        return parseAcpResult('getSessionSnapshot', service.getSessionSnapshot(parsed.sessionId));
      }

      async *watchSession(request, signal) {
        const parsed = parseAcpRequest('watchSession', request);
        for await (const snap of service.watchSession(parsed.sessionId, signal)) {
          yield parseAcpResult('watchSession', snap);
        }
      }

      async respondPermission(request) {
        const parsed = parseAcpRequest('respondPermission', request);
        return parseAcpResult('respondPermission', service.respondPermission(parsed));
      }

      async cancelTurn(request) {
        const parsed = parseAcpRequest('cancelTurn', request);
        return parseAcpResult('cancelTurn', service.cancelTurn(parsed.sessionId));
      }

      async listAcpModels(request) {
        const parsed = parseAcpRequest('listAcpModels', request);
        return parseAcpResult('listAcpModels', await service.listAcpModelsRpc(parsed));
      }

      async getAccountQuota(request) {
        const parsed = parseAcpRequest('getAccountQuota', request);
        return parseAcpResult('getAccountQuota', await service.getAccountQuotaRpc(parsed));
      }
    };

  if (typertProto && typeof typertProto.TypertRemoteService === 'function') {
    const ServiceClass = defineMethods(typertProto.TypertRemoteService);
    const initializers = attachRemotePrototypeMarkers(ServiceClass.prototype);
    if (Array.isArray(initializers)) {
      const protoProxy = Object.create(ServiceClass.prototype);
      for (const init of initializers) init?.call(protoProxy);
    }
    try {
      return new ServiceClass(ctx);
    } catch {
      // degrade gracefully to fallback implementation
    }
  }

  const FallbackClass = defineMethods(Object);
  attachRemotePrototypeMarkers(FallbackClass.prototype);
  return new FallbackClass(ctx);
}

/* ------------------------------------------------------------------ */
/* Plugin Entry                                                       */
/* ------------------------------------------------------------------ */

const name = PLUGIN_ID;
const inject = ['llm'];

function apply(ctx, config = {}) {
  let adapterRegistration = null;

  const service = new AgyAcpService({
    config,
    logger: ctx?.logger,
    onModelsUpdated: () => {
      if (typeof ctx?.emit === 'function') {
        ctx.emit('llm/models-updated', PROVIDER_ID);
      } else if (typeof adapterRegistration?.replace === 'function') {
        adapterRegistration.replace([PROVIDER_ID]);
      }
    },
  });

  // Expose `ctx.agyAcp` for `dsh-agy-swarm` soft detection and other consumers
  provideHostService(ctx, SERVICE_NAME, service);

  // Register Route A `'agy-acp'` LLM adapter
  const adapter = createAgyAcpAdapter(ctx, service);
  try {
    adapterRegistration = ctx.llm.registerAdapter([PROVIDER_ID], adapter);
  } catch (err) {
    service.dispose();
    throw err;
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      try {
        adapterRegistration?.();
      } finally {
        service.dispose();
      }
    }, 'dsh-agy-acp: dispose adapter & service');
  }

  // Dedicated web settings page
  mountDedicatedSettings(ctx);

  // Persistent DSH sessionId <-> ACP sessionId mapping
  mountSessionMappingStorage(ctx, service);

  // Typert host descriptors & remote service
  injectService(ctx, 'typert', (tctx) => {
    const register = () =>
      tctx.typert.register({
        package: TYPERT_PACKAGE,
        face: 'host',
        schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: ACP_METHODS.map((m) =>
          ACP_REMOTE.descriptors.find((d) => d.method === m)
        ),
      });
    if (typeof tctx.effect === 'function') {
      tctx.effect(register, 'dsh-agy-acp: typert host descriptors');
    } else {
      register();
    }
  });
  const remoteService = mountAcpRemoteService(ctx, service);

  // Volatile config hot reload & session stop cleanup
  if (typeof ctx?.on === 'function') {
    let lastSnap = '';
    try {
      lastSnap = JSON.stringify(normalizeAcpConfig(config));
    } catch {
      lastSnap = '';
    }
    ctx.on('loader/volatile-update', () => {
      let nextSnap;
      try {
        nextSnap = JSON.stringify(normalizeAcpConfig(config));
      } catch {
        return;
      }
      if (nextSnap === lastSnap) return;
      lastSnap = nextSnap;
      service.applyConfig(config);
    });

    ctx.on('workspace/session-stop', ({ sessionId } = {}) => {
      if (sessionId) {
        service.cancelTurn(sessionId);
      }
    });
  }

  return { service, adapter, remoteService };
}

module.exports = {
  name,
  inject,
  Config,
  apply,
  ACP_CONFIG_DEFAULTS,
  normalizeAcpConfig,
  AgyAcpService,
  mountAcpRemoteService,
};
