// Shared HTTP route table and Web UI asset loader used by both the standalone daemon and host wrappers.

import { readFileSync } from 'node:fs';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_UI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOCALHOST_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

function isLoopbackBindHost(bindHost) {
  const h = String(bindHost || '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !h || h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isLoopbackRemoteAddress(remoteAddress) {
  const raw = String(remoteAddress || '').trim().toLowerCase().split('%')[0];
  if (!raw) return false;
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
}

function parseHostHeader(hostHeader, defaultPort = '80') {
  const raw = String(hostHeader || '').trim();
  if (!raw || /[\s/@\\]/.test(raw)) return null;
  try {
    const parsed = new URL(`http://${raw}`);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!hostname) return null;
    const port = parsed.port || defaultPort;
    return { hostname, port };
  } catch {
    return null;
  }
}

function parseAllowedHostList(raw) {
  const out = new Set();
  const items = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,]+/);
  for (const item of items) {
    const clean = String(item || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (clean) out.add(clean);
  }
  return out;
}

function collectLocalAllowedHostnames() {
  const set = new Set(['127.0.0.1', 'localhost', '::1']);
  const host = String(osHostname() || '').trim().toLowerCase().replace(/\.+$/, '');
  if (host) {
    set.add(host);
    const first = host.split('.')[0];
    if (first) {
      set.add(first);
      set.add(`${first}.local`);
      set.add(`${first}.lan`);
    }
  }
  try {
    const ifaces = networkInterfaces();
    for (const list of Object.values(ifaces || {})) {
      for (const addr of list || []) {
        if (!addr?.address) continue;
        const clean = String(addr.address).toLowerCase().split('%')[0];
        if (clean) set.add(clean);
      }
    }
  } catch {}
  return set;
}

function isAllowedHostHeader(hostHeader, allowedHostSet = null) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return false;
  if (LOCALHOST_HOST_RE.test(raw)) return true;
  if (!allowedHostSet || !allowedHostSet.size) return false;
  const parsed = parseHostHeader(raw);
  if (!parsed) return false;
  return allowedHostSet.has(parsed.hostname);
}

function isAllowedOriginForHost(
  originOrReferer,
  hostHeader,
  allowedHostSet = null,
  { explicitAllowedSet = null, isLoopbackPeer = false, forwardedHost = '', forwardedProto = '' } = {}
) {
  const raw = String(originOrReferer ?? '').trim();
  if (!raw || raw.toLowerCase() === 'null') return false;
  if (/^sidecar:\/\//i.test(raw)) return true;

  const firstHeaderVal = (v) => String(v || '').split(',')[0].trim();
  const fwdHostRaw = isLoopbackPeer ? firstHeaderVal(forwardedHost) : '';
  const fwdProtoRaw = isLoopbackPeer ? firstHeaderVal(forwardedProto).toLowerCase() : '';
  const hasExplicit = Boolean(explicitAllowedSet && explicitAllowedSet.size > 0);

  let effectiveProto = 'http:';
  let effectiveHostRaw = hostHeader;

  if (isLoopbackPeer && hasExplicit) {
    const candidateHostRaw = fwdHostRaw || hostHeader;
    const candidateParsed = parseHostHeader(candidateHostRaw);
    if (candidateParsed && explicitAllowedSet.has(candidateParsed.hostname)) {
      effectiveHostRaw = candidateHostRaw;
      if (fwdProtoRaw === 'https') {
        effectiveProto = 'https:';
      }
    }
  }

  const defaultPort = effectiveProto === 'https:' ? '443' : '80';
  const target = parseHostHeader(effectiveHostRaw, defaultPort);
  if (!target || !isAllowedHostHeader(effectiveHostRaw, allowedHostSet)) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'sidecar:') return true;
    if (parsed.protocol !== effectiveProto) return false;
    const originHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const originPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (allowedHostSet && allowedHostSet.size) {
      return originHost === target.hostname && originPort === target.port;
    }
    const isLoopbackOrigin = originHost === '127.0.0.1' || originHost === 'localhost' || originHost === '::1';
    return isLoopbackOrigin && originPort === target.port;
  } catch {
    return false;
  }
}

function isJsonContentType(contentType) {
  const mediaType = String(contentType || '').split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

/** Return the canonical list of Personal Hub REST API routes bound to hub.ops. */
export function getApiRouteTable(ops) {
  return [
    { method: 'GET', path: '/api/state', handler: () => ops.getState() },
    { method: 'GET', path: '/api/status', handler: (d) => ops.getStatusLive(d) },
    { method: 'GET', path: '/api/quota', handler: (d) => ops.getQuotaLive(d) },
    { method: 'POST', path: '/api/quota/refresh', handler: () => ops.refreshQuota() },
    { method: 'POST', path: '/api/agents/register', handler: (d) => ops.registerAgent(d) },
    { method: 'POST', path: '/api/agents/spawn', handler: (d) => ops.spawnSession(d) },
    { method: 'POST', path: '/api/sessions/archive', handler: (d) => ops.archiveSession(d) },
    { method: 'POST', path: '/api/sessions/rename', handler: (d) => ops.renameSession(d) },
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
    { method: 'POST', path: '/api/memory/search', handler: (d) => ops.memorySearch(d) },
    { method: 'POST', path: '/api/peers/manage', handler: (d) => ops.peers(d) },
    { method: 'POST', path: '/api/peers/pair-info', handler: () => ops.getPairInfo() },
    { method: 'POST', path: '/api/peers/pair-open', handler: (d) => ops.openPairing(d) },
    { method: 'POST', path: '/api/peers/pair-close', handler: () => ops.closePairing() },
    { method: 'POST', path: '/api/peers/join', handler: (d) => ops.joinPeer(d) },
    { method: 'POST', path: '/api/peers/scan', handler: (d) => ops.scanPeers(d) },
    { method: 'POST', path: '/api/federation/files/send', handler: (d) => ops.sendFile(d) },
    { method: 'GET', path: '/api/federation/files', handler: () => ops.listTransfers({}) },
    { method: 'GET', path: '/api/federation/outbox', handler: () => ops.listOutbox({}) },
    { method: 'POST', path: '/api/federation/outbox/flush', handler: (d) => ops.flushOutbox(d) },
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

const MAX_DRAIN_BYTES = 16 * 1024 * 1024;

function readJsonBody(req, { requireJsonContentType = false } = {}) {
  return new Promise((resolvePromise, reject) => {
    const contentLen = Number(req.headers?.['content-length'] || 0);
    let bytes = 0;
    let tooLarge = Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        if (bytes > MAX_DRAIN_BYTES) {
          req.destroy();
          const err = new Error('Payload Too Large (max 2 MiB)');
          err.statusCode = 413;
          reject(err);
        }
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error('Payload Too Large (max 2 MiB)');
        err.statusCode = 413;
        reject(err);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      if (requireJsonContentType && !isJsonContentType(req.headers?.['content-type'])) {
        const err = new Error('Unsupported Media Type: expected Content-Type application/json');
        err.statusCode = 415;
        reject(err);
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        const err = new Error('Invalid JSON request body');
        err.statusCode = 400;
        reject(err);
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const err = new Error('Request body must be a JSON object');
        err.statusCode = 400;
        reject(err);
        return;
      }
      resolvePromise(parsed);
    });
    req.on('error', reject);
  });
}

/** Create an HTTP handler serving the shared Web UI, REST API, and /health endpoints. */
export function createHttpHandler(
  hub,
  {
    uiDir = DEFAULT_UI_DIR,
    headInject = '',
    bindHost = '127.0.0.1',
    allowedHosts,
    allowNonLoopback = !isLoopbackBindHost(bindHost),
  } = {}
) {
  const routes = getApiRouteTable(hub.ops);
  const routeMap = new Map(routes.map((r) => [`${r.method} ${r.path}`, r.handler]));
  const explicitAllowed = parseAllowedHostList(allowedHosts ?? process.env.PERSONAL_HUB_HTTP_ALLOWED_HOSTS);
  let allowedHostSet = null;
  if (allowNonLoopback || explicitAllowed.size > 0) {
    allowedHostSet = allowNonLoopback ? collectLocalAllowedHostnames() : new Set(['127.0.0.1', 'localhost', '::1']);
    const cleanBind = String(bindHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (cleanBind && cleanBind !== '0.0.0.0' && cleanBind !== '::' && cleanBind !== '::0') {
      allowedHostSet.add(cleanBind);
    }
    for (const h of explicitAllowed) allowedHostSet.add(h);
  }
  const hostRejectMsg = allowedHostSet
    ? 'Forbidden Host header'
    : 'Forbidden Host header (localhost only)';

  return async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let pathname = '/';
    let queryParams = {};
    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = parsedUrl.pathname;
      queryParams = Object.fromEntries(parsedUrl.searchParams.entries());
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Malformed URL' }));
      return;
    }

    if (req.headers?.host !== undefined && !isAllowedHostHeader(req.headers.host, allowedHostSet)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: hostRejectMsg }));
      return;
    }

    if (MUTATING_METHODS.has(method)) {
      if (!isAllowedHostHeader(req.headers?.host, allowedHostSet)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: hostRejectMsg }));
        return;
      }
      const originCheckOpts = {
        explicitAllowedSet: explicitAllowed,
        isLoopbackPeer: isLoopbackRemoteAddress(req.socket?.remoteAddress),
        forwardedHost: req.headers?.['x-forwarded-host'],
        forwardedProto: req.headers?.['x-forwarded-proto'],
      };
      if (Object.prototype.hasOwnProperty.call(req.headers || {}, 'origin')) {
        if (!isAllowedOriginForHost(req.headers.origin, req.headers.host, allowedHostSet, originCheckOpts)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin request' }));
          return;
        }
      } else if (Object.prototype.hasOwnProperty.call(req.headers || {}, 'referer')) {
        if (!isAllowedOriginForHost(req.headers.referer, req.headers.host, allowedHostSet, originCheckOpts)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin referer' }));
          return;
        }
      }

      if (!isJsonContentType(req.headers?.['content-type'])) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unsupported Media Type: expected Content-Type application/json' }));
        return;
      }
    }

    if (method === 'GET' && pathname === '/health') {
      hub.handleRpcRequest(req, res);
      return;
    }

    if (method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
      res.end();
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
        const body = method === 'POST' ? await readJsonBody(req, { requireJsonContentType: true }) : queryParams;
        const result = await handler(body);
        const status =
          result && result.ok === false && Number.isInteger(result.statusCode)
            ? result.statusCode
            : 200;
        if (result && Object.prototype.hasOwnProperty.call(result, 'statusCode')) {
          const { statusCode: _omit, ...cleanResult } = result;
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(cleanResult));
        } else {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(result));
        }
      } catch (err) {
        const status = err?.statusCode || (/too large|Invalid JSON/i.test(String(err?.message)) ? 400 : 500);
        const headers = { 'Content-Type': 'application/json' };
        if (status === 413) headers.Connection = 'close';
        res.writeHead(status, headers);
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  };
}
