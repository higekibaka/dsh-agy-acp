'use strict';

/**
 * Lazy host dependency loader with zero-dependency offline fallbacks.
 *
 * DSH desktop bundles `@deepseek-ai/*` inside `app.asar/dsh/node_modules`,
 * which is outside a linked local plugin's own directory. This loader resolves
 * host packages against runtime entry anchors without hardcoding machine paths
 * and returns `null` when unavailable so pure-Node offline unit tests run
 * without external dependencies.
 */

const path = require('node:path');
const { createRequire } = require('node:module');

const HOST_MODULES_ENV = 'DSH_AGY_ACP_HOST_MODULES';

function ancestorAnchors(entry, depth = 6) {
  const anchors = [];
  if (typeof entry !== 'string' || !entry) return anchors;
  let dir;
  try {
    dir = path.dirname(path.resolve(entry));
  } catch {
    return anchors;
  }
  for (let i = 0; i < depth && dir; i += 1) {
    anchors.push(path.join(dir, 'package.json'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return anchors;
}

function electronAnchors() {
  const anchors = [];
  const resources = process.resourcesPath;
  if (typeof resources !== 'string' || !resources) return anchors;
  let root;
  try {
    root = path.resolve(resources);
  } catch {
    return anchors;
  }
  anchors.push(path.join(root, 'app.asar', 'dsh', 'package.json'));
  anchors.push(path.join(root, 'app.asar', 'package.json'));
  anchors.push(path.join(root, 'app.asar', 'lib', 'main.js'));
  anchors.push(path.join(root, 'app', 'package.json'));
  anchors.push(path.join(root, 'package.json'));
  return anchors;
}

function hostAnchors() {
  const anchors = [];
  const envRoot = process.env[HOST_MODULES_ENV];
  if (typeof envRoot === 'string' && envRoot.trim()) {
    anchors.push(path.join(envRoot.trim(), 'anchor.cjs'));
  }
  const mainModule = (() => {
    try {
      return require.main && require.main.filename;
    } catch {
      return null;
    }
  })();
  const main =
    typeof mainModule === 'string' && mainModule
      ? mainModule
      : process.mainModule && process.mainModule.filename;
  if (typeof main === 'string' && main) {
    anchors.push(...ancestorAnchors(main), main);
  }
  if (typeof process.argv[1] === 'string' && process.argv[1]) {
    anchors.push(...ancestorAnchors(process.argv[1]), process.argv[1]);
  }
  anchors.push(...electronAnchors());
  anchors.push(path.join(__dirname, 'index.js'));
  return [...new Set(anchors)];
}

function resolveHostModule(specifier) {
  if (typeof specifier !== 'string' || !specifier) return null;
  for (const anchor of hostAnchors()) {
    try {
      return createRequire(anchor).resolve(specifier);
    } catch {
      // try next anchor
    }
  }
  try {
    return require.resolve(specifier);
  } catch {
    return null;
  }
}

const hostModuleCache = new Map();

function loadHostModule(specifier) {
  try {
    return require(specifier);
  } catch {
    // fall through to host entry anchors
  }
  const entry = resolveHostModule(specifier);
  if (!entry) return null;
  try {
    return require(entry);
  } catch {
    return null;
  }
}

function requireHostModule(specifier) {
  if (typeof specifier !== 'string' || !specifier) return null;
  if (hostModuleCache.has(specifier)) return hostModuleCache.get(specifier);
  const loaded = loadHostModule(specifier);
  hostModuleCache.set(specifier, loaded);
  return loaded;
}

let schemasteryResolved = false;
let schemasteryModule = null;

function loadSchemastery() {
  if (schemasteryResolved) return schemasteryModule;
  const loaded = requireHostModule('@deepseek-ai/schemastery');
  const z = loaded && typeof loaded.object === 'function' ? loaded : loaded?.default;
  schemasteryModule = z && typeof z.object === 'function' ? z : null;
  schemasteryResolved = true;
  return schemasteryModule;
}

function loadTypertProtocol() {
  return requireHostModule('@deepseek-ai/dsh-typert-protocol');
}

function loadDshLlm() {
  return requireHostModule('@deepseek-ai/dsh-llm');
}

function resetHostModuleCache() {
  schemasteryResolved = false;
  schemasteryModule = null;
  hostModuleCache.clear();
}

module.exports = {
  HOST_MODULES_ENV,
  ancestorAnchors,
  electronAnchors,
  hostAnchors,
  resolveHostModule,
  requireHostModule,
  loadSchemastery,
  loadTypertProtocol,
  loadDshLlm,
  resetHostModuleCache,
};
