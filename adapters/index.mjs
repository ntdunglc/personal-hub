// Adapter registry & auto-detection for Personal Hub runtime integrations.

import { createAntigravityAdapter, hasAgentApiAvailable } from './antigravity.mjs';
import { createCommandAdapter } from './command.mjs';
import { createNoopAdapter } from './noop.mjs';

const CUSTOM_RUNTIME_ENV_RE = /^PERSONAL_HUB_RUNTIME_([A-Z0-9_]+)_(SPAWN|SEND|META|ARCHIVE|RENAME|QUOTA)$/;

export function normalizeRuntimeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Discover named custom command runtimes configured via PERSONAL_HUB_RUNTIME_<NAME>_{SPAWN,SEND,META,ARCHIVE,QUOTA}. */
export function discoverCustomRuntimeConfigs(env = process.env) {
  const configs = new Map();
  if (!env || typeof env !== 'object') return configs;
  for (const [key, rawVal] of Object.entries(env)) {
    const m = key.match(CUSTOM_RUNTIME_ENV_RE);
    if (!m) continue;
    const val = String(rawVal ?? '').trim();
    if (!val) continue;
    const slug = normalizeRuntimeName(m[1]);
    if (!slug || slug === 'auto' || slug === 'default') continue;
    const field = m[2];
    if (!configs.has(slug)) {
      configs.set(slug, { name: slug });
    }
    const cfg = configs.get(slug);
    if (field === 'SPAWN') cfg.spawnCmd = val;
    else if (field === 'SEND') cfg.sendCmd = val;
    else if (field === 'META') cfg.metaCmd = val;
    else if (field === 'ARCHIVE') cfg.archiveCmd = val;
    else if (field === 'RENAME') cfg.renameCmd = val;
    else if (field === 'QUOTA') cfg.quotaCmd = val;
  }
  return configs;
}

/** Resolve the active adapter name from explicit arg, env override, or host environment. */
export function resolveAdapterName(explicitName, env = process.env) {
  const chosen = normalizeRuntimeName(explicitName || env?.PERSONAL_HUB_ADAPTER || '');
  if (chosen && chosen !== 'auto') return chosen;
  if (env?.PERSONAL_HUB_CMD_SPAWN || env?.PERSONAL_HUB_CMD_SEND) return 'command';
  if (hasAgentApiAvailable()) return 'antigravity';
  return 'noop';
}

/** Instantiate a Personal Hub runtime adapter by name or auto-detection. */
export function createAdapter(name, options = {}) {
  const selected = resolveAdapterName(name);
  if (selected === 'antigravity') return createAntigravityAdapter(options);
  if (selected === 'command') return createCommandAdapter(options);
  if (selected === 'noop') return createNoopAdapter(options);
  const customConfigs = discoverCustomRuntimeConfigs(process.env);
  if (customConfigs.has(selected)) {
    return createCommandAdapter({ ...customConfigs.get(selected), ...options, name: selected, fallbackToEnv: false });
  }
  throw new Error(`Unknown Personal Hub adapter "${selected}" (expected "noop", "command", "antigravity", or "auto")`);
}

/** Create a multi-runtime adapter registry keyed by runtime slug, preserving defaultAdapter as fallback. */
export function createAdapterRegistry({ defaultAdapter, env = process.env } = {}) {
  const fallbackAdapter = defaultAdapter || createAdapter();
  const defaultName = normalizeRuntimeName(fallbackAdapter?.name || 'default') || 'default';
  const adapters = new Map();

  // Built-in runtimes
  adapters.set('noop', createNoopAdapter());
  if (hasAgentApiAvailable()) {
    adapters.set('antigravity', createAntigravityAdapter());
  }
  if (env?.PERSONAL_HUB_CMD_SPAWN || env?.PERSONAL_HUB_CMD_SEND || env?.PERSONAL_HUB_CMD_META || env?.PERSONAL_HUB_CMD_ARCHIVE || env?.PERSONAL_HUB_CMD_RENAME || env?.PERSONAL_HUB_CMD_QUOTA) {
    adapters.set('command', createCommandAdapter());
  }

  // Named custom runtimes from PERSONAL_HUB_RUNTIME_<NAME>_*
  const customConfigs = discoverCustomRuntimeConfigs(env);
  for (const [slug, cfg] of customConfigs.entries()) {
    adapters.set(slug, createCommandAdapter({ ...cfg, name: slug, fallbackToEnv: false }));
  }

  // Always preserve caller-provided default adapter under its own name
  adapters.set(defaultName, fallbackAdapter);

  function listRuntimes() {
    const others = [...adapters.keys()].filter((k) => k !== defaultName).sort();
    return [defaultName, ...others];
  }

  function get(runtimeName) {
    const norm = normalizeRuntimeName(runtimeName);
    if (!norm || norm === 'default' || norm === 'auto') return fallbackAdapter;
    return adapters.get(norm) || null;
  }

  function has(runtimeName) {
    const norm = normalizeRuntimeName(runtimeName);
    if (!norm || norm === 'default' || norm === 'auto') return true;
    return adapters.has(norm);
  }

  return {
    defaultAdapter: fallbackAdapter,
    defaultName,
    listRuntimes,
    get,
    has,
  };
}

export { createAntigravityAdapter, createCommandAdapter, createNoopAdapter };
