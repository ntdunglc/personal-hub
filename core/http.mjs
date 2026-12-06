// Shared HTTP route table and Web UI asset loader used by both the standalone daemon and host wrappers.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_UI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** Return the canonical list of Personal Hub REST API routes bound to hub.ops. */
export function getApiRouteTable(ops) {
  return [
    { method: 'GET', path: '/api/state', handler: () => ops.getState() },
    { method: 'GET', path: '/api/quota', handler: () => ops.getQuota() },
    { method: 'POST', path: '/api/quota/refresh', handler: () => ops.refreshQuota() },
    { method: 'POST', path: '/api/agents/register', handler: (d) => ops.registerAgent(d) },
    { method: 'POST', path: '/api/agents/spawn', handler: (d) => ops.spawnSession(d) },
    { method: 'POST', path: '/api/agents/handoff', handler: (d) => ops.handoffAgent(d) },
    { method: 'POST', path: '/api/agents/unregister', handler: (d) => ops.unregisterAgent(d) },
    { method: 'POST', path: '/api/agents/send', handler: (d) => ops.sendToAgent(d) },
    { method: 'POST', path: '/api/agents/metadata', handler: (d) => ops.inspectAgentMetadata(d) },
    { method: 'POST', path: '/api/schedules/create', handler: (d) => ops.createSchedule(d) },
    { method: 'POST', path: '/api/schedules/manage', handler: (d) => ops.manageSchedule(d) },
    { method: 'POST', path: '/api/notifications/send', handler: (d) => ops.notifyUser(d) },
    { method: 'POST', path: '/api/notifications/read', handler: (d) => ops.markNotificationsRead(d) },
    { method: 'POST', path: '/api/notifications/reply', handler: (d) => ops.replyToNotification(d) },
    { method: 'POST', path: '/api/notifications/rethread', handler: (d) => ops.rethreadNotifications(d) },
    { method: 'POST', path: '/api/events/emit', handler: (d) => ops.emitEvent(d) },
  ];
}

/** Read a shared UI asset, optionally injecting head tags into index.html for host wrappers. */
export function readUiAsset(name, { uiDir = DEFAULT_UI_DIR, headInject = '' } = {}) {
  const content = readFileSync(join(uiDir, name), 'utf8');
  if (name === 'index.html' && headInject) {
    return content.replace('</head>', `${headInject}\n</head>`);
  }
  return content;
}

function readJsonBody(req) {
  return new Promise((resolvePromise, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

/** Create a localhost HTTP handler serving the shared Web UI, REST API, and /health / /rpc endpoints. */
export function createHttpHandler(hub, { uiDir = DEFAULT_UI_DIR, headInject = '' } = {}) {
  const routes = getApiRouteTable(hub.ops);
  const routeMap = new Map(routes.map((r) => [`${r.method} ${r.path}`, r.handler]));

  return async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Malformed URL' }));
      return;
    }

    if ((method === 'GET' && pathname === '/health') || (method === 'POST' && pathname === '/rpc')) {
      hub.handleRpcRequest(req, res);
      return;
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(readUiAsset('index.html', { uiDir, headInject }));
      return;
    }
    if (method === 'GET' && pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(readUiAsset('app.js', { uiDir }));
      return;
    }
    if (method === 'GET' && pathname === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(readUiAsset('styles.css', { uiDir }));
      return;
    }

    const handler = routeMap.get(`${method} ${pathname}`);
    if (handler) {
      try {
        const body = method === 'POST' ? await readJsonBody(req) : {};
        const result = await handler(body);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status = /too large|Invalid JSON/i.test(String(err?.message)) ? 400 : 500;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  };
}
