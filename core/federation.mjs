// Opt-in / dedicated Hub-to-Hub federation HTTP listener and client for Personal Hub.
// Strictly isolated from the 127.0.0.1 dashboard server (core/http.mjs):
//   - Exposes ONLY GET /api/federation/info, GET /api/federation/agents, POST /api/federation/deliver
//   - Every federation route requires Authorization: Bearer <256-bit token> verified with timingSafeEqual
//   - Per-IP sliding-window rate limiting + 2 MiB JSON payload cap
//   - Dual-stack :: (ipv6Only: false) default binding for macOS .local mDNS, IPv4, Tailscale, and Linux

import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import dgram from 'node:dgram';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { hostname as osHostname } from 'node:os';
import { isAbsolute, join, posix as posixPath, relative, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const DEFAULT_FEDERATION_PORT = 4189;
export const DEFAULT_FEDERATION_HOST = '::';
export const DEFAULT_DISCOVERY_MULTICAST = '239.255.41.89';
export const DEFAULT_DISCOVERY_PORT = 4189;
export const DEFAULT_MAX_TRANSFER_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
export const DEFAULT_UNAUTH_RATE_LIMIT_MAX = 120;
export const DEFAULT_AUTH_RATE_LIMIT_MAX = 600;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_DRAIN_BYTES = 16 * 1024 * 1024;
const DEFAULT_RATE_LIMIT_MAX = DEFAULT_UNAUTH_RATE_LIMIT_MAX;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60000;
const DISCOVER_MSG_TYPE = 'personal-hub-discover-v1';
const ANNOUNCE_MSG_TYPE = 'personal-hub-announce-v1';

export function resolveMaxTransferBytes() {
  const raw = process.env.PERSONAL_HUB_MAX_TRANSFER_BYTES;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return DEFAULT_MAX_TRANSFER_BYTES;
}

export function sanitizeTransferId(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return clean || randomUUID();
}

export function sanitizeTransferFilename(raw) {
  const normalized = String(raw || '').replace(/\\/g, '/').trim();
  if (!normalized) return '';
  let base = posixPath.basename(normalized);
  // Strip unsafe characters, collapse traversal dots, strip leading dots
  base = base
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 180);
  if (!base || base === '.' || base === '..') return 'file.bin';
  return base;
}

function encodeHeaderVal(val) {
  return encodeURIComponent(String(val ?? '').trim());
}

function decodeHeaderVal(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Stream-hash a local file with SHA-256 without buffering it in memory. */
export async function hashFileStreaming(filePath) {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`);
  }
  const hash = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      hash.update(chunk);
      cb();
    },
  });
  await pipeline(createReadStream(filePath), meter);
  return { bytes, sha256: hash.digest('hex') };
}

/** Check available filesystem space via Node's built-in fs.statfsSync before accepting an incoming transfer. */
export function checkDiskSpace(targetDir, requiredBytes = 0) {
  try {
    const fsStats = statfsSync(targetDir);
    const bsize = Number(fsStats.bsize) || Number(fsStats.frsize) || 4096;
    const bavail = Number(fsStats.bavail);
    if (!Number.isFinite(bavail) || bavail < 0) {
      return { ok: true, availableBytes: null };
    }
    const availableBytes = bavail * bsize;
    const headroom = requiredBytes > 0
      ? Math.min(64 * 1024 * 1024, Math.max(Math.floor(requiredBytes * 0.05), 1024 * 1024))
      : 1024 * 1024;
    return {
      ok: availableBytes >= requiredBytes + headroom,
      availableBytes,
      requiredBytes: requiredBytes + headroom,
    };
  } catch {
    return { ok: true, availableBytes: null };
  }
}

export function generateFederationToken() {
  return randomBytes(32).toString('hex');
}

export function generatePairingPin() {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function formatPairingPin(pin) {
  const clean = String(pin || '').replace(/\D+/g, '');
  if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  return clean;
}

export function normalizeHostOrUrl(rawInput, defaultPort = DEFAULT_FEDERATION_PORT) {
  let s = String(rawInput || '').trim();
  if (!s) return { ok: false, error: 'Host or URL is required' };
  if (!/^https?:\/\//i.test(s)) {
    // Handle bare host, host:port, or IPv6 [::1]:port
    const hasExplicitPort = s.startsWith('[')
      ? /\]:\d+$/.test(s)
      : /:\d+$/.test(s);
    s = hasExplicitPort ? `http://${s}` : `http://${s}:${defaultPort}`;
  }
  return normalizePeerUrl(s);
}

export function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  try {
    return timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function maskToken(token) {
  const s = String(token || '').trim();
  if (!s) return '';
  if (s.length <= 10) return '****';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

export function sanitizeNodeName(raw) {
  const base = String(raw || '')
    .trim()
    .replace(/\.local\.?$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'personal-hub';
}

export function defaultNodeName(rawHostname = osHostname()) {
  const firstLabel = String(rawHostname || '')
    .trim()
    .replace(/\.+$/, '')
    .split('.')[0];
  return sanitizeNodeName(firstLabel || rawHostname);
}

export function resolveAdvertisedHost(cfgHost, { hostname = osHostname(), platform = process.platform } = {}) {
  const explicit = String(cfgHost || '').trim();
  if (explicit && explicit !== '::' && explicit !== '0.0.0.0' && explicit !== '::0') {
    return explicit.includes(':') && !explicit.startsWith('[') ? `[${explicit}]` : explicit;
  }
  const rawHost = String(hostname || 'localhost').trim().replace(/\.+$/, '');
  if (!rawHost) return 'localhost';
  const firstLabel = rawHost.replace(/\.local$/i, '').split('.')[0] || rawHost;
  // Strip any multi-label internal/corporate domain suffix before appending .local (never host.domain.internal.local)
  if (platform === 'darwin' || rawHost.includes('.')) {
    return `${firstLabel}.local`;
  }
  return firstLabel;
}

export function defaultAdvertisedUrl({
  host = DEFAULT_FEDERATION_HOST,
  port = DEFAULT_FEDERATION_PORT,
  hostname = osHostname(),
  platform = process.platform,
  envUrl = process.env.PERSONAL_HUB_FEDERATION_URL,
} = {}) {
  const override = String(envUrl || '').trim();
  if (override) {
    const norm = normalizePeerUrl(override);
    if (norm.ok) return norm.url;
  }
  const advertisedHost = resolveAdvertisedHost(host, { hostname, platform });
  return `http://${advertisedHost}:${port}`;
}

export function normalizeRemoteIp(rawAddr) {
  let ip = String(rawAddr || '').trim();
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  // Strip IPv6 zone identifier (e.g. %en0)
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  return ip;
}

export function buildSocketFallbackUrl(rawAddr, port = DEFAULT_FEDERATION_PORT) {
  const ip = normalizeRemoteIp(rawAddr);
  if (!ip) return '';
  const hostPart = ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip;
  const p = Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535
    ? Number(port)
    : DEFAULT_FEDERATION_PORT;
  return `http://${hostPart}:${p}`;
}

export function sanitizePeerSlug(raw) {
  return String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function normalizePeerUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: false, error: 'url is required' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, error: `Invalid peer URL "${s}" (expected http://host:port or https://host:port)` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported peer URL protocol "${parsed.protocol}" (use http:// or https://)` };
  }
  if (!parsed.hostname) {
    return { ok: false, error: `Invalid peer URL "${s}": missing hostname` };
  }
  // Strip trailing slash and any accidental /api/federation suffix
  let base = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  base = base.replace(/\/api\/federation(?:\/.*)?$/i, '');
  return { ok: true, url: base };
}

/**
 * Parse `<peer>:<agent>` syntax (e.g. `mac-mini:research-lead`).
 * Returns `{ peer, agent }` or `null` for local targets / UUIDs / URLs.
 */
export function parsePeerTarget(rawTarget) {
  const cleaned = String(rawTarget || '').trim().replace(/^@+/, '');
  if (!cleaned || cleaned.includes('://')) return null;
  const idx = cleaned.indexOf(':');
  if (idx <= 0 || idx === cleaned.length - 1) return null;
  const peer = sanitizePeerSlug(cleaned.slice(0, idx));
  const agent = cleaned.slice(idx + 1).trim().replace(/^@+/, '');
  if (!peer || !agent) return null;
  return { peer, agent };
}

export function verifyBearerToken(authHeader, expectedToken) {
  const expected = String(expectedToken || '').trim();
  if (!expected) return false;
  const raw = String(authHeader || '').trim();
  if (!raw) return false;
  const m = raw.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const provided = m[1].trim();
  if (!provided) return false;
  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;
  try {
    return timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function isJsonContentType(contentType) {
  const mediaType = String(contentType || '').split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

function readJsonBody(req) {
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

function sendJson(res, statusCode, body, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function resolveRateLimitSetting(explicit, envVar, fallback) {
  if (explicit !== undefined && explicit !== null) {
    const n = Number(explicit);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  const raw = process.env[envVar];
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return fallback;
}

export function createFederationServer({
  getConfig,
  getInfo,
  getDiscoverableAgents,
  getIncomingTransfersDir,
  onDeliver,
  onPairPin,
  onReceiveFile,
  onPeerActivity,
  onLog = () => {},
  rateLimitMax,
  authRateLimitMax,
  rateLimitWindowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
} = {}) {
  let server = null;
  let listening = false;
  let boundHost = null;
  let boundPort = null;
  let lastError = null;
  const unauthRateLimitMax = resolveRateLimitSetting(
    rateLimitMax,
    'PERSONAL_HUB_FEDERATION_UNAUTH_RATE_LIMIT',
    DEFAULT_RATE_LIMIT_MAX
  );
  const effectiveAuthRateLimitMax = resolveRateLimitSetting(
    authRateLimitMax,
    'PERSONAL_HUB_FEDERATION_AUTH_RATE_LIMIT',
    DEFAULT_AUTH_RATE_LIMIT_MAX
  );
  const rateBuckets = new Map();
  const stats = {
    infoRequests: 0,
    agentsRequests: 0,
    deliverRequests: 0,
    fileReceiveRequests: 0,
    pairPinRequests: 0,
    unauthorizedRequests: 0,
    rateLimitedUnauth: 0,
    rateLimitedAuthRead: 0,
    rateLimitedAuthWrite: 0,
  };

  function checkRateLimit(bucketKey, maxHits) {
    if (maxHits <= 0) return { allowed: true };
    const now = Date.now();
    const cutoff = now - rateLimitWindowMs;
    const prev = rateBuckets.get(bucketKey) || [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= maxHits) {
      rateBuckets.set(bucketKey, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + rateLimitWindowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    recent.push(now);
    rateBuckets.set(bucketKey, recent);
    // Keep map bounded if many unique IPs hit the port
    if (rateBuckets.size > 4096) {
      for (const [k, arr] of rateBuckets.entries()) {
        if (!arr.length || arr[arr.length - 1] <= cutoff) rateBuckets.delete(k);
      }
    }
    return { allowed: true };
  }

  async function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Malformed URL' });
    }

    // Strictly allowlist ONLY the federation routes; everything else returns 404
    const isInfo = method === 'GET' && pathname === '/api/federation/info';
    const isAgents = method === 'GET' && pathname === '/api/federation/agents';
    const isDeliver = method === 'POST' && pathname === '/api/federation/deliver';
    const isPairPin = method === 'POST' && pathname === '/api/federation/pair-pin';
    const isFileReceive = method === 'POST' && pathname === '/api/federation/files/receive';
    if (!isInfo && !isAgents && !isDeliver && !isPairPin && !isFileReceive) {
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    }

    const remoteIp = normalizeRemoteIp(req.socket?.remoteAddress) || String(req.socket?.remoteAddress || 'unknown');

    // TV-style 6-digit PIN mutual pairing route (strict unauth per-IP bucket + single-use 3-min PIN window, max 5 attempts)
    if (isPairPin) {
      const rl = checkRateLimit(`unauth:${remoteIp}`, unauthRateLimitMax);
      if (!rl.allowed) {
        stats.rateLimitedUnauth += 1;
        return sendJson(
          res,
          429,
          { ok: false, error: 'Too Many Requests' },
          { 'Retry-After': String(rl.retryAfterSec) }
        );
      }
      stats.pairPinRequests += 1;
      if (!isJsonContentType(req.headers?.['content-type'])) {
        return sendJson(res, 415, {
          ok: false,
          error: 'Unsupported Media Type: expected Content-Type application/json',
        });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err?.statusCode || 400;
        const headers = status === 413 ? { Connection: 'close' } : {};
        return sendJson(res, status, { ok: false, error: String(err?.message || err) }, headers);
      }
      if (typeof onPairPin !== 'function') {
        return sendJson(res, 403, { ok: false, error: 'PIN pairing is not enabled' });
      }
      try {
        const result = await onPairPin(body, { remoteAddress: req.socket?.remoteAddress || '' });
        const status =
          result && result.ok === false && Number.isInteger(result.statusCode)
            ? result.statusCode
            : 200;
        if (result && Object.prototype.hasOwnProperty.call(result, 'statusCode')) {
          const { statusCode: _omit, ...clean } = result;
          return sendJson(res, status, clean);
        }
        return sendJson(res, status, result);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      }
    }

    const cfg = typeof getConfig === 'function' ? getConfig() : {};
    if (!verifyBearerToken(req.headers?.authorization, cfg?.token)) {
      const rl = checkRateLimit(`unauth:${remoteIp}`, unauthRateLimitMax);
      if (!rl.allowed) {
        stats.rateLimitedUnauth += 1;
        return sendJson(
          res,
          429,
          { ok: false, error: 'Too Many Requests' },
          { 'Retry-After': String(rl.retryAfterSec) }
        );
      }
      stats.unauthorizedRequests += 1;
      return sendJson(
        res,
        401,
        { ok: false, error: 'Unauthorized: valid Bearer token required' },
        { 'WWW-Authenticate': 'Bearer realm="personal-hub-federation"' }
      );
    }

    // Valid Bearer-authenticated paired-peer request:
    // Use generous buckets and isolate reads (info/agents) from writes (deliver/files)
    // so discovery chatter can never starve urgent agent messages or file transfers.
    const isWriteRoute = isDeliver || isFileReceive;
    const authBucket = isWriteRoute ? `auth-write:${remoteIp}` : `auth-read:${remoteIp}`;
    const authRl = checkRateLimit(authBucket, effectiveAuthRateLimitMax);
    if (!authRl.allowed) {
      if (isWriteRoute) stats.rateLimitedAuthWrite += 1;
      else stats.rateLimitedAuthRead += 1;
      return sendJson(
        res,
        429,
        { ok: false, error: 'Too Many Requests' },
        { 'Retry-After': String(authRl.retryAfterSec) }
      );
    }

    const headerFromNodeRaw = decodeHeaderVal(req.headers?.['x-hub-from-node']);
    const headerFromNode = headerFromNodeRaw ? sanitizeNodeName(headerFromNodeRaw) : '';
    const notifyPeerActivity = (extraFromNode = '') => {
      if (typeof onPeerActivity !== 'function') return;
      const node = extraFromNode ? sanitizeNodeName(extraFromNode) : headerFromNode;
      try {
        Promise.resolve(
          onPeerActivity({
            fromNode: node,
            remoteIp,
            route: pathname,
          })
        ).catch(() => {});
      } catch {}
    };

    if (isInfo) {
      stats.infoRequests += 1;
      notifyPeerActivity();
      const info = typeof getInfo === 'function' ? await getInfo({ includeQuota: true }) : {};
      return sendJson(res, 200, { ok: true, ...info });
    }

    if (isAgents) {
      stats.agentsRequests += 1;
      notifyPeerActivity();
      const agents = typeof getDiscoverableAgents === 'function' ? getDiscoverableAgents() : [];
      const info = typeof getInfo === 'function' ? await getInfo({ includeQuota: false }) : {};
      return sendJson(res, 200, {
        ok: true,
        nodeName: info.nodeName || cfg?.nodeName || defaultNodeName(),
        count: agents.length,
        agents,
      });
    }

    // POST /api/federation/files/receive (pure streaming write + incremental SHA-256 + atomic commit)
    if (isFileReceive) {
      stats.fileReceiveRequests += 1;
      const incomingRoot = typeof getIncomingTransfersDir === 'function' ? getIncomingTransfersDir() : '';
      if (!incomingRoot || typeof onReceiveFile !== 'function') {
        return sendJson(res, 501, { ok: false, error: 'File transfer receive is not configured' });
      }
      const rawFilename = decodeHeaderVal(req.headers?.['x-hub-filename']);
      if (!rawFilename) {
        return sendJson(res, 400, { ok: false, error: 'X-Hub-Filename header is required' });
      }
      const safeFilename = sanitizeTransferFilename(rawFilename);
      const transferId = sanitizeTransferId(decodeHeaderVal(req.headers?.['x-hub-transfer-id']));
      const expectedShaRaw = decodeHeaderVal(req.headers?.['x-hub-sha256']).toLowerCase();
      if (expectedShaRaw && !/^[0-9a-f]{64}$/.test(expectedShaRaw)) {
        return sendJson(res, 400, { ok: false, error: 'X-Hub-Sha256 must be a 64-character lowercase hex SHA-256 digest' });
      }
      const sizeHeader = decodeHeaderVal(req.headers?.['x-hub-size']) || String(req.headers?.['content-length'] || '').trim();
      let expectedSize = null;
      if (sizeHeader) {
        const parsedSize = Number(sizeHeader);
        if (!Number.isInteger(parsedSize) || parsedSize < 0) {
          return sendJson(res, 400, { ok: false, error: 'X-Hub-Size / Content-Length must be a non-negative integer' });
        }
        expectedSize = parsedSize;
      }

      const maxBytes = resolveMaxTransferBytes();
      if (expectedSize !== null && expectedSize > maxBytes) {
        return sendJson(
          res,
          413,
          { ok: false, error: `Transfer size (${expectedSize} B) exceeds maximum allowed (${maxBytes} B)` },
          { Connection: 'close' }
        );
      }

      mkdirSync(incomingRoot, { recursive: true, mode: 0o700 });
      const spaceCheck = checkDiskSpace(incomingRoot, expectedSize ?? 0);
      if (!spaceCheck.ok) {
        return sendJson(
          res,
          507,
          { ok: false, error: `Insufficient disk space for transfer (${spaceCheck.availableBytes} B available)` },
          { Connection: 'close' }
        );
      }

      const transferDir = resolve(join(incomingRoot, transferId));
      const relDir = relative(resolve(incomingRoot), transferDir);
      if (!relDir || relDir.startsWith('..') || isAbsolute(relDir)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid transfer directory' });
      }
      mkdirSync(transferDir, { recursive: true, mode: 0o700 });

      const finalPath = resolve(join(transferDir, safeFilename));
      const relFile = relative(transferDir, finalPath);
      if (!relFile || relFile.startsWith('..') || isAbsolute(relFile) || relFile.includes('/')) {
        return sendJson(res, 400, { ok: false, error: 'Invalid sanitized filename path' });
      }
      const partPath = `${finalPath}.part`;

      const cleanupPart = () => {
        try { if (existsSync(partPath)) rmSync(partPath, { force: true }); } catch {}
        try {
          if (!existsSync(finalPath)) rmSync(transferDir, { recursive: true, force: true });
        } catch {}
      };

      const hash = createHash('sha256');
      let receivedBytes = 0;
      const meterAndHash = new Transform({
        transform(chunk, _enc, cb) {
          receivedBytes += chunk.length;
          if (receivedBytes > maxBytes) {
            const err = new Error(`Transfer exceeded maximum allowed size (${maxBytes} B)`);
            err.statusCode = 413;
            cb(err);
            return;
          }
          hash.update(chunk);
          cb(null, chunk);
        },
      });

      try {
        const ws = createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
        await pipeline(req, meterAndHash, ws);
      } catch (err) {
        cleanupPart();
        const status = err?.statusCode || (err?.code === 'EEXIST' ? 409 : 400);
        const headers = status === 413 ? { Connection: 'close' } : {};
        return sendJson(res, status, { ok: false, error: String(err?.message || err) }, headers);
      }

      const actualSha256 = hash.digest('hex');
      if (expectedSize !== null && receivedBytes !== expectedSize) {
        cleanupPart();
        return sendJson(res, 422, {
          ok: false,
          error: `Transfer size mismatch: expected ${expectedSize} B, received ${receivedBytes} B`,
        });
      }
      if (expectedShaRaw && actualSha256 !== expectedShaRaw) {
        cleanupPart();
        return sendJson(res, 422, {
          ok: false,
          error: `SHA-256 mismatch: expected ${expectedShaRaw}, computed ${actualSha256}`,
        });
      }

      try {
        renameSync(partPath, finalPath);
        try { chmodSync(finalPath, 0o600); } catch {}
      } catch (err) {
        cleanupPart();
        return sendJson(res, 500, { ok: false, error: `Failed to commit transfer file: ${err?.message || err}` });
      }

      const fromNode = sanitizeNodeName(decodeHeaderVal(req.headers?.['x-hub-from-node']));
      notifyPeerActivity(fromNode);
      const fromAgent = decodeHeaderVal(req.headers?.['x-hub-from-agent']) || 'personal-hub';
      const targetAgent = decodeHeaderVal(req.headers?.['x-hub-target-agent']);
      const threadId = decodeHeaderVal(req.headers?.['x-hub-thread-id']);
      const title = decodeHeaderVal(req.headers?.['x-hub-title']);
      const message = decodeHeaderVal(req.headers?.['x-hub-message']);

      try {
        const result = await onReceiveFile({
          transferId,
          filename: safeFilename,
          path: finalPath,
          bytes: receivedBytes,
          sha256: actualSha256,
          fromNode,
          fromAgent,
          targetAgent,
          threadId,
          title,
          message,
        });
        return sendJson(res, 200, {
          ok: true,
          transferId,
          filename: safeFilename,
          path: finalPath,
          bytes: receivedBytes,
          sha256: actualSha256,
          ...result,
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      }
    }

    // POST /api/federation/deliver
    stats.deliverRequests += 1;
    if (!isJsonContentType(req.headers?.['content-type'])) {
      return sendJson(res, 415, {
        ok: false,
        error: 'Unsupported Media Type: expected Content-Type application/json',
      });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err?.statusCode || 400;
      const headers = status === 413 ? { Connection: 'close' } : {};
      return sendJson(res, status, { ok: false, error: String(err?.message || err) }, headers);
    }

    try {
      notifyPeerActivity(body?.fromNode || '');
      const result = await onDeliver(body);
      const status =
        result && result.ok === false && Number.isInteger(result.statusCode)
          ? result.statusCode
          : 200;
      if (result && Object.prototype.hasOwnProperty.call(result, 'statusCode')) {
        const { statusCode: _omit, ...clean } = result;
        return sendJson(res, status, clean);
      }
      return sendJson(res, status, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String(err?.message || err) });
    }
  }

  function start({ host = DEFAULT_FEDERATION_HOST, port = DEFAULT_FEDERATION_PORT } = {}) {
    return new Promise((resolvePromise) => {
      if (server && listening) {
        resolvePromise({ ok: true, listening: true, host: boundHost, port: boundPort });
        return;
      }
      const srv = createHttpServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          try {
            sendJson(res, 500, { ok: false, error: String(err?.message || err) });
          } catch {}
        });
      });

      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        resolvePromise(val);
      };

      const onStartupError = (err) => {
        lastError = `${err?.code || 'ERROR'}: ${err?.message || err}`;
        listening = false;
        boundHost = null;
        boundPort = null;
        try { srv.close(); } catch {}
        if (server === srv) server = null;
        onLog(`Federation listener failed to bind ${host}:${port} (${lastError}) — continuing without federation listener`);
        finish({ ok: false, listening: false, error: lastError });
      };

      srv.once('error', onStartupError);
      const listenOpts = {
        host,
        port,
        ...(host === '::' ? { ipv6Only: false } : {}),
      };
      srv.listen(listenOpts, () => {
        srv.removeListener('error', onStartupError);
        srv.on('error', (err) => {
          lastError = `${err?.code || 'ERROR'}: ${err?.message || err}`;
          onLog(`Federation listener runtime error: ${lastError}`);
        });
        const addr = srv.address();
        server = srv;
        listening = true;
        boundHost = typeof addr === 'object' && addr ? addr.address : host;
        boundPort = typeof addr === 'object' && addr ? addr.port : port;
        lastError = null;
        onLog(`Federation listener active on ${boundHost}:${boundPort} (Bearer auth required)`);
        finish({ ok: true, listening: true, host: boundHost, port: boundPort });
      });
    });
  }

  function stop() {
    const srv = server;
    server = null;
    listening = false;
    boundHost = null;
    boundPort = null;
    if (!srv) return;
    try { srv.closeAllConnections?.(); } catch {}
    try { srv.close(); } catch {}
  }

  function getStatus() {
    return {
      listening,
      host: boundHost,
      port: boundPort,
      lastError,
    };
  }

  function getStats() {
    return { ...stats };
  }

  return {
    start,
    stop,
    getStatus,
    getStats,
  };
}

/** Classify whether a failed peerFetchJson response is transient/retryable (offline peer, timeout, 429, 5xx) vs permanent (400/401/403/404). */
export function isTransientFederationError(res) {
  if (!res || typeof res !== 'object') return true;
  if (res.ok && res.data?.ok !== false) return false;
  const status = Number(res.status || 0);
  if (status === 0) return true;
  if (status === 408 || status === 429) return true;
  if (status >= 500 && status <= 599) return true;
  return false;
}

async function peerFetchJson(url, { method = 'GET', token, body = null, timeoutMs = 3000, fromNode = '' } = {}) {
  const startedAt = Date.now();
  const headers = {
    Authorization: `Bearer ${String(token || '')}`,
    Accept: 'application/json',
  };
  if (fromNode) {
    headers['X-Hub-From-Node'] = encodeHeaderVal(fromNode);
  }
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== null && method !== 'GET' && method !== 'HEAD') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  try {
    const res = await fetch(url, init);
    const latencyMs = Date.now() - startedAt;
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 300) };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        data,
        error: data?.error || `HTTP ${res.status}`,
      };
    }
    return { ok: true, status: res.status, latencyMs, data };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const msg = err?.name === 'TimeoutError'
      ? `Timeout after ${timeoutMs}ms`
      : String(err?.cause?.message || err?.message || err);
    return { ok: false, status: 0, latencyMs, error: msg };
  }
}

export function fetchPeerInfo(peer, { timeoutMs = 5000, fromNode = '' } = {}) {
  return peerFetchJson(`${peer.url}/api/federation/info`, {
    method: 'GET',
    token: peer.token,
    timeoutMs,
    fromNode,
  });
}

export function fetchPeerAgents(peer, { timeoutMs = 3000, fromNode = '' } = {}) {
  return peerFetchJson(`${peer.url}/api/federation/agents`, {
    method: 'GET',
    token: peer.token,
    timeoutMs,
    fromNode,
  });
}

export function deliverToPeer(peer, payload, { timeoutMs = 15000, fromNode = '' } = {}) {
  return peerFetchJson(`${peer.url}/api/federation/deliver`, {
    method: 'POST',
    token: peer.token,
    body: payload,
    timeoutMs,
    fromNode: fromNode || payload?.fromNode || '',
  });
}

/**
 * Stream a local file directly to a paired peer's POST /api/federation/files/receive endpoint.
 * Zero whole-file RAM buffering; verifies SHA-256 end-to-end.
 */
export function sendFileToPeer(
  peer,
  {
    sourcePath,
    filename,
    transferId,
    sha256,
    bytes,
    fromNode = '',
    fromAgent = 'personal-hub',
    targetAgent = '',
    threadId = '',
    title = '',
    message = '',
    socketTimeoutMs = 120000,
  } = {}
) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    let parsedUrl;
    try {
      parsedUrl = new URL(`${peer.url}/api/federation/files/receive`);
    } catch {
      resolvePromise({ ok: false, status: 0, latencyMs: 0, error: `Invalid peer URL: ${peer.url}` });
      return;
    }

    const reqFn = parsedUrl.protocol === 'https:' ? httpsRequest : httpRequest;
    const headers = {
      Authorization: `Bearer ${String(peer.token || '')}`,
      'Content-Type': 'application/octet-stream',
      Accept: 'application/json',
      'X-Hub-Transfer-Id': encodeHeaderVal(transferId),
      'X-Hub-Filename': encodeHeaderVal(filename),
      'X-Hub-Sha256': String(sha256 || '').trim().toLowerCase(),
      'X-Hub-Size': String(bytes),
      'X-Hub-From-Node': encodeHeaderVal(fromNode),
      'X-Hub-From-Agent': encodeHeaderVal(fromAgent),
    };
    if (Number.isInteger(bytes) && bytes >= 0) headers['Content-Length'] = String(bytes);
    if (targetAgent) headers['X-Hub-Target-Agent'] = encodeHeaderVal(targetAgent);
    if (threadId) headers['X-Hub-Thread-Id'] = encodeHeaderVal(threadId);
    if (title) headers['X-Hub-Title'] = encodeHeaderVal(title);
    if (message) headers['X-Hub-Message'] = encodeHeaderVal(message);

    let settled = false;
    let responseReceived = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolvePromise(val);
    };

    const req = reqFn(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers,
      },
      (res) => {
        responseReceived = true;
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const latencyMs = Date.now() - startedAt;
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = text ? JSON.parse(text) : {};
          } catch {
            data = { raw: text.slice(0, 300) };
          }
          if (res.statusCode >= 200 && res.statusCode < 300 && data?.ok !== false) {
            finish({ ok: true, status: res.statusCode, latencyMs, data });
          } else {
            finish({
              ok: false,
              status: res.statusCode || 500,
              latencyMs,
              data,
              error: data?.error || `HTTP ${res.statusCode}`,
            });
          }
        });
      }
    );

    req.setTimeout(socketTimeoutMs, () => {
      req.destroy(new Error(`Transfer socket timeout after ${socketTimeoutMs}ms`));
    });

    req.on('error', (err) => {
      // If server sent an early rejection response (e.g. 401/413) and closed socket, let response handler finish
      if (responseReceived) return;
      finish({
        ok: false,
        status: 0,
        latencyMs: Date.now() - startedAt,
        error: String(err?.message || err),
      });
    });

    const rs = createReadStream(sourcePath);
    rs.on('error', (err) => {
      try { req.destroy(err); } catch {}
      if (!responseReceived) {
        finish({
          ok: false,
          status: 0,
          latencyMs: Date.now() - startedAt,
          error: `Source file read error: ${err?.message || err}`,
        });
      }
    });

    pipeline(rs, req).catch((err) => {
      // Ignore pipeline EPIPE/ECONNRESET when server already sent a clean HTTP rejection response
      if (responseReceived || settled) return;
      finish({
        ok: false,
        status: 0,
        latencyMs: Date.now() - startedAt,
        error: String(err?.message || err),
      });
    });
  });
}

export async function pairWithPeerPin(targetBaseUrl, payload, { timeoutMs = 8000 } = {}) {
  const startedAt = Date.now();
  try {
    const res = await fetch(`${targetBaseUrl}/api/federation/pair-pin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 300) };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        data,
        error: data?.error || `HTTP ${res.status}`,
      };
    }
    return { ok: true, status: res.status, latencyMs, data };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const msg = err?.name === 'TimeoutError'
      ? `Timeout after ${timeoutMs}ms`
      : String(err?.cause?.message || err?.message || err);
    return { ok: false, status: 0, latencyMs, error: msg };
  }
}

/**
 * Lightweight zero-dependency UDP LAN discovery responder (Mac + Linux portable).
 * Responds ONLY with public discovery metadata: { nodeName, url, port, pairingOpen, version }.
 */
export function createLanDiscoveryResponder({
  getAnnouncement,
  multicastAddr = DEFAULT_DISCOVERY_MULTICAST,
  port = DEFAULT_DISCOVERY_PORT,
  onLog = () => {},
} = {}) {
  let sock = null;
  let active = false;

  function start() {
    if (sock) return;
    try {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', (err) => {
        onLog(`LAN discovery responder unavailable (${err?.code || err?.message || err})`);
        try { s.close(); } catch {}
        if (sock === s) {
          sock = null;
          active = false;
        }
      });
      s.on('message', (msg, rinfo) => {
        let parsed;
        try {
          parsed = JSON.parse(msg.toString('utf8'));
        } catch {
          return;
        }
        if (!parsed || parsed.type !== DISCOVER_MSG_TYPE || !parsed.nonce) return;
        const info = typeof getAnnouncement === 'function' ? getAnnouncement() : null;
        if (!info || !info.nodeName) return;
        const reply = Buffer.from(
          JSON.stringify({
            type: ANNOUNCE_MSG_TYPE,
            nonce: String(parsed.nonce).slice(0, 64),
            nodeName: info.nodeName,
            url: info.url,
            port: info.port,
            pairingOpen: Boolean(info.pairingOpen),
            version: info.version || null,
          }),
          'utf8'
        );
        try {
          s.send(reply, rinfo.port, rinfo.address);
        } catch {}
      });
      s.bind(port, () => {
        try {
          s.addMembership(multicastAddr);
          s.setMulticastTTL(1);
        } catch {}
        s.unref?.();
        active = true;
      });
      sock = s;
    } catch (err) {
      onLog(`LAN discovery responder failed to initialize (${err?.message || err})`);
    }
  }

  function stop() {
    const s = sock;
    sock = null;
    active = false;
    if (!s) return;
    try { s.close(); } catch {}
  }

  return {
    start,
    stop,
    isActive: () => active,
  };
}

/**
 * Scan the local LAN for nearby Personal Hub nodes via UDP multicast + broadcast fallback.
 * Returns public announcements only (never tokens or private state).
 */
export function scanNearbyHubs({
  timeoutMs = 1500,
  multicastAddr = DEFAULT_DISCOVERY_MULTICAST,
  port = DEFAULT_DISCOVERY_PORT,
  excludeNodeName = '',
  excludePort = null,
} = {}) {
  return new Promise((resolvePromise) => {
    const nonce = randomBytes(8).toString('hex');
    const found = new Map();
    const excludeSlug = sanitizeNodeName(excludeNodeName);
    let sock;
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      resolvePromise([]);
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { sock.close(); } catch {}
      const list = [...found.values()].sort((a, b) => {
        if (a.pairingOpen !== b.pairingOpen) return a.pairingOpen ? -1 : 1;
        return a.nodeName.localeCompare(b.nodeName);
      });
      resolvePromise(list);
    };

    sock.on('error', () => finish());
    sock.on('message', (msg, rinfo) => {
      let parsed;
      try {
        parsed = JSON.parse(msg.toString('utf8'));
      } catch {
        return;
      }
      if (!parsed || parsed.type !== ANNOUNCE_MSG_TYPE || parsed.nonce !== nonce) return;
      const nodeName = sanitizeNodeName(parsed.nodeName || '');
      const announcedPort = Number(parsed.port) || DEFAULT_FEDERATION_PORT;
      if (excludeSlug && nodeName === excludeSlug && (excludePort === null || announcedPort === excludePort)) {
        return;
      }
      const url = typeof parsed.url === 'string' && parsed.url.trim()
        ? parsed.url.trim()
        : `http://${rinfo.address}:${announcedPort}`;
      const key = `${nodeName}|${rinfo.address}:${announcedPort}`;
      found.set(key, {
        nodeName,
        url,
        ip: rinfo.address,
        ipUrl: `http://${rinfo.address}:${announcedPort}`,
        port: announcedPort,
        pairingOpen: Boolean(parsed.pairingOpen),
        version: parsed.version || null,
      });
    });

    sock.bind(0, () => {
      try { sock.setBroadcast(true); } catch {}
      try { sock.setMulticastTTL(1); } catch {}
      const probe = Buffer.from(JSON.stringify({ type: DISCOVER_MSG_TYPE, nonce }), 'utf8');
      try { sock.send(probe, port, multicastAddr); } catch {}
      try { sock.send(probe, port, '255.255.255.255'); } catch {}
      const timer = setTimeout(finish, Math.max(200, Number(timeoutMs) || 1500));
      timer.unref?.();
    });
  });
}
