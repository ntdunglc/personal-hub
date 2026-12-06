// Adapter registry & auto-detection for Personal Hub runtime integrations.

import { createAntigravityAdapter, hasAgentApiAvailable } from './antigravity.mjs';
import { createCommandAdapter } from './command.mjs';
import { createNoopAdapter } from './noop.mjs';

/** Resolve the active adapter name from explicit arg, env override, or host environment. */
export function resolveAdapterName(explicitName) {
  const chosen = String(explicitName || process.env.PERSONAL_HUB_ADAPTER || '').trim().toLowerCase();
  if (chosen) return chosen;
  if (hasAgentApiAvailable()) return 'antigravity';
  if (process.env.PERSONAL_HUB_CMD_SPAWN || process.env.PERSONAL_HUB_CMD_SEND) return 'command';
  return 'noop';
}

/** Instantiate a Personal Hub runtime adapter by name or auto-detection. */
export function createAdapter(name, options = {}) {
  const selected = resolveAdapterName(name);
  if (selected === 'antigravity') return createAntigravityAdapter(options);
  if (selected === 'command') return createCommandAdapter(options);
  if (selected === 'noop') return createNoopAdapter(options);
  throw new Error(`Unknown Personal Hub adapter "${selected}" (expected "antigravity", "command", or "noop")`);
}

export { createAntigravityAdapter, createCommandAdapter, createNoopAdapter };
