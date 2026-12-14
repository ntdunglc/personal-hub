// Thin Antigravity (AGY) sidecar wrapper for Personal Hub.
// Delegates Hub engine work to core/hub.mjs with the Antigravity adapter, and serves
// the shared Web UI from ../../../../ui/ with preload.js injected for AGY's Aux-Pane.

import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAdapter } from '../../../../adapters/index.mjs';
import { createHttpHandler, getApiRouteTable, readUiAsset } from '../../../../core/http.mjs';
import { createHub } from '../../../../core/hub.mjs';

function loadHostEnvFile(dataDir) {
  const envPath = join(dataDir, 'sidecar.env');
  if (!existsSync(envPath)) return;
  try {
    const raw = readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (process.env[key] !== undefined && String(process.env[key]).trim() !== '') continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  } catch {}
}

function parseOptionalHttpPort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) return null;
  return n;
}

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

const DEFAULT_AGY_DATA_DIR = join(homedir(), '.gemini', 'antigravity', 'personal-hub');
const EFFECTIVE_DATA_DIR = process.env.PERSONAL_HUB_DATA_DIR || DEFAULT_AGY_DATA_DIR;
loadHostEnvFile(EFFECTIVE_DATA_DIR);

const sdkModule = await loadSidecarSdk();
const { Response, SidecarApp } = sdkModule;

const AGY_HEAD_INJECT = '  <script src="/preload.js"></script>';

let fixedHttpServer = null;
const adapter = createAdapter(process.env.PERSONAL_HUB_ADAPTER || 'antigravity');
const hub = createHub({
  dataDir: EFFECTIVE_DATA_DIR,
  defaultDataDir: DEFAULT_AGY_DATA_DIR,
  adapter,
  onExit: (code) => {
    try { fixedHttpServer?.close(); } catch {}
    process.exit(code);
  },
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

const fixedHttpPort = parseOptionalHttpPort(process.env.PERSONAL_HUB_HTTP_PORT);
if (fixedHttpPort !== null) {
  const fixedHttpHost = String(process.env.PERSONAL_HUB_HTTP_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const handler = createHttpHandler(hub, { bindHost: fixedHttpHost });
  fixedHttpServer = createHttpServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
    });
  });
  fixedHttpServer.on('error', (err) => {
    hub.addLog(`Optional HTTP Web UI failed to bind ${fixedHttpHost}:${fixedHttpPort} (${err?.message || err}) — continuing with sidecar UI only`);
  });
  fixedHttpServer.listen(fixedHttpPort, fixedHttpHost, () => {
    const addr = fixedHttpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : fixedHttpPort;
    hub.addLog(`Optional fixed Web UI & HTTP API listening at http://${fixedHttpHost}:${port}`);
  });
}

app.run().then(() => {
  hub.addLog(`Personal Hub AGY sidecar started (adapter: ${adapter.name}, data: ${hub.getDataDir()})`);
});
