// Adapter registry & auto-detection for Personal Hub runtime integrations.

import { createAntigravityAdapter, hasAgentApiAvailable } from './antigravity.mjs';
import { createCommandAdapter } from './command.mjs';
import { createNoopAdapter } from './noop.mjs';

/** Resolve the active adapter name from explicit arg, env override, or host environment. */
export function resolveAdapterName(explicitName) {
  const chosen = String(explicitName || process.env.PERSONAL_HUB_ADAPTER || '').trim().toLowerCase();
  if (chosen && chosen !== 'auto') return chosen;
  if (process.env.PERSONAL_HUB_CMD_SPAWN || process.env.PERSONAL_HUB_CMD_SEND) return 'command';
  if (hasAgentApiAvailable()) return 'antigravity';
  return 'noop';
}

/** Instantiate a Personal Hub runtime adapter by name or auto-detection. */
export function createAdapter(name, options = {}) {
  const selected = resolveAdapterName(name);
  if (selected === 'antigravity') return createAntigravityAdapter(options);
  if (selected === 'command') return createCommandAdapter(options);
  if (selected === 'noop') return createNoopAdapter(options);
  throw new Error(`Unknown Personal Hub adapter "${selected}" (expected "noop", "command", "antigravity", or "auto")`);
}

export { createAntigravityAdapter, createCommandAdapter, createNoopAdapter };
