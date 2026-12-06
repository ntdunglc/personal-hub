// Thin Antigravity (AGY) sidecar wrapper for Personal Hub.
// Delegates all engine, persistence, scheduler, registry, and IPC work to core/hub.mjs
// with the Antigravity runtime adapter, while mounting the Aux-Pane Web UI on SidecarApp.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { createAdapter } from '../../../../adapters/index.mjs';
import { createHub } from '../../../../core/hub.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_AGY_DATA_DIR = join(homedir(), '.gemini', 'antigravity', 'personal-hub');

const adapter = createAdapter(process.env.PERSONAL_HUB_ADAPTER || 'antigravity');
const hub = createHub({
  dataDir: process.env.PERSONAL_HUB_DATA_DIR || DEFAULT_AGY_DATA_DIR,
  defaultDataDir: DEFAULT_AGY_DATA_DIR,
  adapter,
});

const app = new SidecarApp();
const readLocal = (name) => readFileSync(join(HERE, name), 'utf8');

app.page('/', () => readLocal('index.html'));
app.page('/app.js', () => readLocal('app.js'));
app.api('/styles.css', () => new Response(readLocal('styles.css'), { contentType: 'text/css' }), 'GET');

app.api('/api/state', () => hub.ops.getState(), 'GET');
app.api('/api/agents/register', (d) => hub.ops.registerAgent(d), 'POST');
app.api('/api/agents/spawn', (d) => hub.ops.spawnSession(d), 'POST');
app.api('/api/agents/handoff', (d) => hub.ops.handoffAgent(d), 'POST');
app.api('/api/agents/unregister', (d) => hub.ops.unregisterAgent(d), 'POST');
app.api('/api/agents/send', (d) => hub.ops.sendToAgent(d), 'POST');
app.api('/api/agents/metadata', (d) => hub.ops.inspectAgentMetadata(d), 'POST');
app.api('/api/schedules/create', (d) => hub.ops.createSchedule(d), 'POST');
app.api('/api/schedules/manage', (d) => hub.ops.manageSchedule(d), 'POST');
app.api('/api/notifications/send', (d) => hub.ops.notifyUser(d), 'POST');
app.api('/api/notifications/read', (d) => hub.ops.markNotificationsRead(d), 'POST');
app.api('/api/events/emit', (d) => hub.ops.emitEvent(d), 'POST');

hub.startIpcServer();
hub.startScheduler({ initialDelayMs: 3000 });

app.run().then(() => {
  hub.addLog(`Personal Hub AGY sidecar started (adapter: ${adapter.name}, data: ${hub.getDataDir()})`);
});
