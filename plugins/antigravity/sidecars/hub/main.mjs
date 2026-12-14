// Thin Antigravity (AGY) sidecar wrapper for Personal Hub.
// Delegates Hub engine work to core/hub.mjs with the Antigravity adapter, and serves
// the shared Web UI from ../../../../ui/ with preload.js injected for AGY's Aux-Pane.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAdapter } from '../../../../adapters/index.mjs';
import { getApiRouteTable, readUiAsset } from '../../../../core/http.mjs';
import { createHub } from '../../../../core/hub.mjs';

async function loadSidecarSdk() {
  if (process.env.PERSONAL_HUB_SIDECAR_SDK) {
    return import(pathToFileURL(process.env.PERSONAL_HUB_SIDECAR_SDK).href);
  }
  try {
    return await import('sidecar_sdk');
  } catch (err) {
    const searchRoots = [
      ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(delimiter).filter(Boolean) : []),
      join(homedir(), '.gemini', 'config', 'node_modules'),
      join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules'),
    ];
    for (const root of searchRoots) {
      const entry = join(root, 'sidecar_sdk', 'index.mjs');
      if (existsSync(entry)) {
        return import(pathToFileURL(entry).href);
      }
    }
    throw err;
  }
}

const sdkModule = await loadSidecarSdk();
const { Response, SidecarApp } = sdkModule;

const DEFAULT_AGY_DATA_DIR = join(homedir(), '.gemini', 'antigravity', 'personal-hub');
const AGY_HEAD_INJECT = '  <script src="/preload.js"></script>';

const adapter = createAdapter(process.env.PERSONAL_HUB_ADAPTER || 'antigravity');
const hub = createHub({
  dataDir: process.env.PERSONAL_HUB_DATA_DIR || DEFAULT_AGY_DATA_DIR,
  defaultDataDir: DEFAULT_AGY_DATA_DIR,
  adapter,
});

const app = new SidecarApp();

app.page('/', () => readUiAsset('index.html', { headInject: AGY_HEAD_INJECT }));
app.page('/app.js', () => readUiAsset('app.js'));
app.api('/styles.css', () => new Response(readUiAsset('styles.css'), { contentType: 'text/css' }), 'GET');

for (const route of getApiRouteTable(hub.ops)) {
  app.api(route.path, route.handler, route.method);
}

await hub.startIpcServer();
hub.startScheduler({ initialDelayMs: 3000 });

app.run().then(() => {
  hub.addLog(`Personal Hub AGY sidecar started (adapter: ${adapter.name}, data: ${hub.getDataDir()})`);
});
