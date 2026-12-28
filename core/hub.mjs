// Runtime-agnostic Personal Hub core engine:
//   1. Zero-dependency SQLite persistence (state.db, WAL mode) and durable agent homeDir support
//   2. Persistent cron, one-shot, and event-triggered scheduler (catchUp + bounded retry)
//   3. Collaborative agent registry (chief-of-staff, lead, worker), linked handoffHistory, and peer discovery
//   4. Pluggable runtime adapter delegation (spawnSession, sendMessage, getSessionMetadata)
//   5. Owner-only Unix domain socket IPC server (hub.sock)

import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { homedir, hostname as osHostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapter, createAdapterRegistry, normalizeRuntimeName } from '../adapters/index.mjs';
import { execCommand } from '../adapters/exec.mjs';
import { DEFAULT_QUOTA_STALE_MS, normalizeQuotaBuckets } from '../adapters/quota.mjs';
import {
  computeNextCronRun,
  getZonedParts,
  isValidTimeZone,
  matchesCron,
  matchTopic,
  parseCron,
} from './cron.mjs';
import {
  buildSocketFallbackUrl,
  createFederationServer,
  createLanDiscoveryResponder,
  DEFAULT_DISCOVERY_PORT,
  DEFAULT_FEDERATION_HOST,
  DEFAULT_FEDERATION_PORT,
  defaultAdvertisedUrl,
  defaultNodeName,
  deliverToPeer,
  fetchPeerAgents,
  fetchPeerInfo,
  formatPairingPin,
  generateFederationToken,
  generatePairingPin,
  hashFileStreaming,
  isTransientFederationError,
  maskToken,
  normalizeHostOrUrl,
  normalizePeerUrl,
  pairWithPeerPin,
  parsePeerTarget,
  resolveAdvertisedHost,
  resolveMaxTransferBytes,
  sanitizeNodeName,
  sanitizePeerSlug,
  sanitizeTransferFilename,
  scanNearbyHubs,
  sendFileToPeer,
  timingSafeStringEqual,
} from './federation.mjs';
import { createStore } from './store.mjs';
import { createMemoryIndex } from './memory.mjs';
import { createWatcherManager, parseWatcherArgs, parseWatcherEnv } from './watcher.mjs';

const HUB_PKG_VERSION = (() => {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || '2.0.0';
  } catch {
    return '2.0.0';
  }
})();

const VALID_AGENT_TYPES = new Set(['chief-of-staff', 'lead', 'worker']);
const VALID_MESSAGE_KINDS = new Set(['direct', 'report', 'delegation', 'onboarding', 'handoff', 'query', 'request']);
const MAX_HANDOFF_HISTORY = 50;
const MAX_REPORTING_DEPTH = 4;
const DEFAULT_PEER_DISCOVERY_CACHE_TTL_MS = 15000;
const PEER_DISCOVERY_ERROR_CACHE_MAX_TTL_MS = 3000;
const DEFAULT_OUTBOX_BACKOFF_MS = [15000, 30000, 60000, 300000, 900000];
const DEFAULT_OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_OUTBOX_MAX_TOTAL = 500;
const DEFAULT_OUTBOX_MAX_PER_PEER = 200;
const DEFAULT_DEDUPE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const slugify = (s) =>
  String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

function normalizeList(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  return String(v).split(',').map((x) => x.trim()).filter(Boolean);
}

function normalizeWorkspacePath(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') s = homedir();
  else if (s.startsWith('~/')) s = join(homedir(), s.slice(2));
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function parseBool(v, fallback) {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no') return false;
    if (s === 'true' || s === '1' || s === 'yes') return true;
  }
  return Boolean(v);
}

function getAgentIdentifiers(a) {
  const ids = new Set();
  if (a?.name) {
    ids.add(String(a.name).trim().toLowerCase());
    const s = slugify(a.name);
    if (s) ids.add(s);
  }
  if (a?.displayName) {
    ids.add(String(a.displayName).trim().toLowerCase());
    const s = slugify(a.displayName);
    if (s) ids.add(s);
  }
  if (a?.conversationId) {
    ids.add(String(a.conversationId).trim().toLowerCase());
  }
  return ids;
}

function buildDirectReportsMap(allAgents) {
  const idToManagers = new Map();
  const reportsByName = new Map();

  for (const agent of allAgents) {
    if (!agent || !agent.name) continue;
    reportsByName.set(agent.name, []);
    for (const id of getAgentIdentifiers(agent)) {
      let set = idToManagers.get(id);
      if (!set) {
        set = new Set();
        idToManagers.set(id, set);
      }
      set.add(agent.name);
    }
  }

  for (const other of allAgents) {
    if (!other || !other.name) continue;
    const r = String(other.reportsTo || '').trim().replace(/^@+/, '');
    if (!r) continue;
    const rLow = r.toLowerCase();
    const rSlug = slugify(r);
    const matched = new Set();
    const byLow = idToManagers.get(rLow);
    if (byLow) {
      for (const m of byLow) matched.add(m);
    }
    if (rSlug && rSlug !== rLow) {
      const bySlug = idToManagers.get(rSlug);
      if (bySlug) {
        for (const m of bySlug) matched.add(m);
      }
    }
    for (const mgrName of matched) {
      if (mgrName !== other.name) {
        reportsByName.get(mgrName)?.push(other.name);
      }
    }
  }

  for (const list of reportsByName.values()) {
    if (list.length > 1) list.sort();
  }
  return reportsByName;
}

function computeDirectReports(agent, allAgents) {
  if (!agent || !agent.name) return [];
  const ids = getAgentIdentifiers(agent);
  const reports = [];
  for (const other of allAgents) {
    if (!other || other.name === agent.name) continue;
    const r = String(other.reportsTo || '').trim().replace(/^@+/, '');
    if (!r) continue;
    const rLow = r.toLowerCase();
    const rSlug = slugify(r);
    if (ids.has(rLow) || (rSlug && ids.has(rSlug))) {
      reports.push(other.name);
    }
  }
  reports.sort();
  return reports;
}

function appendHandoffStretch(prevAgent, newConversationId, { reason = 'manual', summary = '', now = Date.now() } = {}) {
  const prevGen = Number(prevAgent.generation) || 1;
  const prevHistory = Array.isArray(prevAgent.handoffHistory) ? prevAgent.handoffHistory : [];
  const entry = {
    generation: prevGen,
    conversationId: prevAgent.conversationId,
    startedAt: prevAgent.stretchStartedAt || prevAgent.registeredAt || now,
    handedOffAt: now,
    handedOffTo: newConversationId,
    reason: String(reason || 'manual').trim(),
    summary: String(summary || '').trim(),
  };
  return {
    generation: prevGen + 1,
    previousConversationId: prevAgent.conversationId,
    handoffHistory: [...prevHistory, entry].slice(-MAX_HANDOFF_HISTORY),
    stretchStartedAt: now,
    entry,
  };
}

/** Probe an existing Unix domain socket to check whether a live Personal Hub daemon is listening. */
export function probeLiveDaemon(sockPath, { timeoutMs = 500 } = {}) {
  return new Promise((resolvePromise) => {
    if (!sockPath || !existsSync(sockPath)) {
      resolvePromise({ alive: false });
      return;
    }
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolvePromise(val);
    };
    const req = httpRequest(
      { socketPath: sockPath, path: '/health', method: 'GET', timeout: timeoutMs },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data || '{}');
            if (res.statusCode === 200 && parsed?.ok && parsed?.running) {
              finish({
                alive: true,
                bootId: parsed.bootId || null,
                pid: parsed.pid || null,
                adapter: parsed.adapter || null,
              });
              return;
            }
          } catch {}
          finish({ alive: false });
        });
      }
    );
    req.on('error', () => finish({ alive: false }));
    req.on('timeout', () => {
      req.destroy();
      finish({ alive: false });
    });
    req.end();
  });
}

// Native OS desktop notification: macOS via AppleScript `on run argv`, Linux via best-effort `notify-send`
export async function sendOsNotification({
  title = 'Personal Hub',
  subtitle = '',
  message = '',
  sound = 'Glass',
  execFn = execCommand,
  platform = process.platform,
  env = process.env,
} = {}) {
  if (platform === 'darwin') {
    const script = [
      'on run argv',
      '  set msg to item 1 of argv',
      '  set ttl to item 2 of argv',
      '  set sub to item 3 of argv',
      '  set snd to item 4 of argv',
      '  if sub is not "" and snd is not "" then',
      '    display notification msg with title ttl subtitle sub sound name snd',
      '  else if sub is not "" then',
      '    display notification msg with title ttl subtitle sub',
      '  else if snd is not "" then',
      '    display notification msg with title ttl sound name snd',
      '  else',
      '    display notification msg with title ttl',
      '  end if',
      'end run',
    ].join('\n');

    const res = await execFn('osascript', [
      '-e', script,
      '--',
      String(message || title),
      String(title || 'Personal Hub'),
      String(subtitle || ''),
      String(sound || ''),
    ], { timeoutMs: 10000 });

    return res.ok ? { ok: true, platform: 'darwin' } : { ok: false, platform: 'darwin', error: (res.stderr || res.error || 'osascript failed').trim() };
  }

  if (platform === 'linux') {
    const hasDisplay = Boolean(String(env?.DISPLAY || '').trim() || String(env?.WAYLAND_DISPLAY || '').trim());
    if (!hasDisplay) {
      return { ok: true, platform: 'linux', skipped: 'headless' };
    }
    const heading = subtitle ? `${title} — ${subtitle}` : String(title || 'Personal Hub');
    const body = String(message || title || 'Personal Hub');
    const res = await execFn('notify-send', ['--', heading, body], { timeoutMs: 8000 });
    if (res.ok) return { ok: true, platform: 'linux' };
    const errText = String(res.stderr || res.error || '').trim();
    if (res.code === 'ENOENT' || /\bENOENT\b/i.test(errText) || /not found/i.test(errText)) {
      return { ok: true, platform: 'linux', skipped: 'headless' };
    }
    return { ok: false, platform: 'linux', error: errText || 'notify-send unavailable' };
  }

  return { ok: false, platform, error: `OS desktop notifications are not supported on ${platform}` };
}

const sendMacOsNotification = sendOsNotification;

/** Create a runtime-agnostic Personal Hub engine bound to a dataDir and runtime adapter. */
export function createHub({
  dataDir,
  defaultDataDir = join(homedir(), '.personal-hub'),
  adapter,
  timezone,
  retention,
  tickIntervalMs = 15000,
  peerDiscoveryCacheTtlMs,
  outboxBackoffMs,
  outboxTtlMs,
  outboxMaxTotal,
  outboxMaxPerPeer,
  outboxTimeoutMs = 15000,
  dedupeTtlMs,
  wakeJumpThresholdMs,
  enableWakeHello = true,
  federationRateLimitMax,
  federationAuthRateLimitMax,
  federationRateLimitWindowMs,
  onExit,
} = {}) {
  const DATA_DIR = dataDir || process.env.PERSONAL_HUB_DATA_DIR || defaultDataDir;
  const SOCK_PATH = join(DATA_DIR, 'hub.sock');
  const DEFAULT_TZ = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York';
  const STARTED_AT = Date.now();
  const BOOT_ID = randomUUID();
  const activeAdapter = adapter || createAdapter();
  const adapterRegistry = createAdapterRegistry({ defaultAdapter: activeAdapter });

  function resolveRuntimeAdapter(explicitRuntime, fallbackEntity = null) {
    const requested = normalizeRuntimeName(explicitRuntime || fallbackEntity?.runtime || '');
    if (!requested || requested === 'default' || requested === 'auto') {
      return { ok: true, adapter: activeAdapter, runtime: activeAdapter.name };
    }
    const found = adapterRegistry.get(requested);
    if (!found) {
      return {
        ok: false,
        statusCode: 400,
        error: `Unknown runtime "${requested}" (available: ${adapterRegistry.listRuntimes().join(', ')})`,
      };
    }
    return { ok: true, adapter: found, runtime: found.name };
  }

  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try { chmodSync(DATA_DIR, 0o700); } catch {}

  // -------------------------------------------------------------------------
  // State persistence (SQLite WAL via core/store.mjs)
  // -------------------------------------------------------------------------
  const MAX_DELIVERY_PREVIEW_CHARS = 1000;
  const BOUNDED_CONCURRENCY = 4;

  function isInboxKind(kind) {
    return kind === 'user_notification' || kind === 'agent_message';
  }

  function isNeedsUserReply(n) {
    if (!n || n.kind !== 'user_notification') return false;
    if (n.userResponse) return false;
    if (Array.isArray(n.items) && n.items.length > 0) return true;
    return !n.read && Boolean(n.replyTo);
  }

  function isProtectedInboxItem(n) {
    if (!n || n.kind !== 'user_notification') return false;
    return !n.read || (Array.isArray(n.items) && n.items.length > 0 && !n.userResponse);
  }

  function computeNextScheduleRun(s) {
    if (!s || !s.enabled) return null;
    if (s.maxRuns && s.runCount >= s.maxRuns) return null;
    const expiresMs = s.expiresAt ? Date.parse(s.expiresAt) : NaN;
    if (!Number.isNaN(expiresMs) && Date.now() >= expiresMs) return null;
    try {
      if (s.triggerType === 'once') {
        const ts = Date.parse(s.runAt);
        if (Number.isNaN(ts)) return null;
        if (!Number.isNaN(expiresMs) && ts >= expiresMs) return null;
        return ts;
      }
      if (s.triggerType === 'cron') {
        const nextTs = computeNextCronRun(s.cron, s.timezone || DEFAULT_TZ, Date.now());
        if (nextTs !== null && !Number.isNaN(expiresMs) && nextTs >= expiresMs) return null;
        return nextTs;
      }
    } catch {
      return null;
    }
    return null;
  }

  function truncateStr(val, maxLen = MAX_DELIVERY_PREVIEW_CHARS) {
    const s = String(val ?? '');
    if (s.length <= maxLen) return s;
    return `${s.slice(0, Math.max(0, maxLen - 13))}…[truncated]`;
  }

  function sanitizeDeliveryEntry(entry) {
    if (entry === null || entry === undefined) return null;
    if (typeof entry !== 'object') return truncateStr(entry);
    const out = {};
    for (const key of [
      'ok',
      'adapter',
      'target',
      'sessionId',
      'conversationId',
      'archived',
      'noop',
      'unsupported',
      'skipped',
      'retrying',
      'statusCode',
    ]) {
      if (entry[key] !== undefined) out[key] = entry[key];
    }
    if (entry.error !== undefined && entry.error !== null && entry.error !== '') {
      out.error = truncateStr(entry.error);
    }
    if (entry.reason !== undefined && entry.reason !== null && entry.reason !== '') {
      out.reason = truncateStr(entry.reason, 300);
    }
    if (entry.summary !== undefined && entry.summary !== null && entry.summary !== '') {
      const s = String(entry.summary);
      const isEchoJson = entry.ok === true && /^\s*\{\s*"(?:response|sendMessage)"/.test(s);
      if (!isEchoJson) {
        out.summary = truncateStr(s, entry.ok === true ? 240 : MAX_DELIVERY_PREVIEW_CHARS);
      }
    }
    if (entry.macos && typeof entry.macos === 'object') {
      out.macos = {
        ok: Boolean(entry.macos.ok),
        ...(entry.macos.skipped ? { skipped: true } : {}),
        ...(entry.macos.error ? { error: truncateStr(entry.macos.error, 300) } : {}),
      };
    }
    if (typeof entry.output === 'string' && entry.output.trim()) {
      const maxOut = entry.ok === true ? 240 : MAX_DELIVERY_PREVIEW_CHARS;
      out.output = truncateStr(entry.output.trim(), maxOut);
    }
    if (entry.result !== undefined && entry.result !== null) {
      if (typeof entry.result === 'string') {
        const maxRes = entry.ok === true ? 240 : MAX_DELIVERY_PREVIEW_CHARS;
        out.result = truncateStr(entry.result, maxRes);
      } else if (typeof entry.result === 'object') {
        const rawJson = JSON.stringify(entry.result);
        const maxObj = entry.ok === true ? 240 : MAX_DELIVERY_PREVIEW_CHARS;
        if (rawJson.length <= maxObj) {
          out.result = entry.result;
        } else if (entry.ok !== true) {
          out.summary = out.summary || truncateStr(rawJson);
        }
      }
    }
    return Object.keys(out).length ? out : null;
  }

  function sanitizeDelivery(delivery) {
    if (delivery === null || delivery === undefined) return null;
    if (Array.isArray(delivery)) {
      return delivery.slice(0, 50).map(sanitizeDeliveryEntry);
    }
    return sanitizeDeliveryEntry(delivery);
  }

  function pruneNotifications(list, limits = store.retention) {
    const all = Array.isArray(list) ? list : [];
    const inbox = [];
    const events = [];
    const opsLog = [];
    for (const n of all) {
      if (!n || typeof n !== 'object') continue;
      if (isInboxKind(n.kind)) inbox.push(n);
      else if (n.kind === 'event') events.push(n);
      else opsLog.push(n);
    }
    inbox.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    events.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    opsLog.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    const keptInbox = [];
    const unprotectedInbox = [];
    for (const n of inbox) {
      if (isProtectedInboxItem(n)) keptInbox.push(n);
      else unprotectedInbox.push(n);
    }
    const readBudget = Math.max(0, limits.maxInbox - keptInbox.length);
    const finalInbox = keptInbox.concat(unprotectedInbox.slice(0, readBudget));
    const finalEvents = events.slice(0, limits.maxEvents);
    const finalOps = opsLog.slice(0, limits.maxOps);

    const merged = finalInbox.concat(finalEvents, finalOps);
    merged.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return merged;
  }

  async function runWithConcurrency(items, concurrency, fn) {
    const arr = Array.isArray(items) ? items : [];
    if (!arr.length) return [];
    const results = new Array(arr.length);
    let nextIdx = 0;
    const workerCount = Math.min(Math.max(1, Number(concurrency) || BOUNDED_CONCURRENCY), arr.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIdx < arr.length) {
        const idx = nextIdx++;
        results[idx] = await fn(arr[idx], idx);
      }
    });
    await Promise.allSettled(workers);
    return results;
  }

  function normalizeLegacyJsonState(parsed, limits) {
    const agents = {};
    for (const [k, rawAgent] of Object.entries(parsed?.agents || {})) {
      if (!rawAgent || typeof rawAgent !== 'object') continue;
      const a = { ...rawAgent };
      if (!a.name) a.name = k;
      if (a.agentType === 'long-running' || a.agentType === 'long_running') {
        a.agentType = 'lead';
      }
      agents[a.name] = a;
    }
    const rawNotifs = Array.isArray(parsed?.notifications) ? parsed.notifications : [];
    const sanitizedNotifs = rawNotifs.map((n) => {
      if (!n || typeof n !== 'object') return n;
      const next = { ...n };
      if (next.kind === 'agent_message' && next.read !== true) {
        next.read = true;
      }
      if (next.delivery !== undefined && next.delivery !== null) {
        next.delivery = sanitizeDelivery(next.delivery);
      }
      if (next.userResponse && typeof next.userResponse === 'object' && next.userResponse.delivery) {
        next.userResponse = { ...next.userResponse, delivery: sanitizeDelivery(next.userResponse.delivery) };
      }
      return next;
    });
    const prunedNotifs = pruneNotifications(sanitizedNotifs, limits);
    return {
      version: 1,
      agents,
      schedules: Array.isArray(parsed?.schedules) ? parsed.schedules : [],
      notifications: prunedNotifs,
      logs: Array.isArray(parsed?.logs) ? parsed.logs.slice(0, limits.maxLogs) : [],
    };
  }

  const store = createStore({
    dataDir: DATA_DIR,
    retention,
    normalizeLegacyState: normalizeLegacyJsonState,
    computeNextRun: computeNextScheduleRun,
    isNeedsUserReply,
    isProtectedInboxItem,
  });

  const state = store.loadAll();

  function addLog(msg) {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(`[personal-hub] ${line}`);
    state.logs = [line, ...(state.logs || [])].slice(0, store.retention.maxLogs);
    store.appendLog(line);
  }

  if (store.migratedFromJson) {
    addLog(
      `Migrated legacy state.json -> state.db (${Object.keys(state.agents).length} agent(s), ${state.schedules.length} schedule(s), ${state.notifications.length} notification(s); backup: ${store.backupPath})`
    );
  }

  function inferProjectIdForWorkspace(workspace) {
    const targetWs = normalizeWorkspacePath(workspace);
    if (!targetWs) return '';
    const counts = new Map();
    for (const a of Object.values(state.agents)) {
      if (!a) continue;
      const pid = String(a.projectId || '').trim();
      if (!pid) continue;
      if (normalizeWorkspacePath(a.workspace) !== targetWs) continue;
      const rec = counts.get(pid) || { count: 0, latest: 0 };
      rec.count += 1;
      const hb = Number(a.lastHeartbeatAt || a.registeredAt || 0);
      if (hb > rec.latest) rec.latest = hb;
      counts.set(pid, rec);
    }
    if (!counts.size) return '';
    let bestPid = '';
    let bestCount = -1;
    let bestLatest = -1;
    for (const [pid, rec] of counts.entries()) {
      if (rec.count > bestCount || (rec.count === bestCount && rec.latest > bestLatest)) {
        bestPid = pid;
        bestCount = rec.count;
        bestLatest = rec.latest;
      }
    }
    return bestPid;
  }

  function backfillWorkspaceProjectIds(workspace, projectId, { excludeName = '' } = {}) {
    const targetWs = normalizeWorkspacePath(workspace);
    const pid = String(projectId || '').trim();
    if (!targetWs || !pid) return 0;
    let updated = 0;
    for (const a of Object.values(state.agents)) {
      if (!a || a.name === excludeName) continue;
      if (String(a.projectId || '').trim()) continue;
      if (normalizeWorkspacePath(a.workspace) !== targetWs) continue;
      a.projectId = pid;
      store.upsertAgent(a);
      updated += 1;
    }
    return updated;
  }

  function backfillAllMissingProjectIds() {
    const byWs = new Map();
    for (const a of Object.values(state.agents)) {
      if (!a) continue;
      const ws = normalizeWorkspacePath(a.workspace);
      if (!ws) continue;
      if (!String(a.projectId || '').trim() && !byWs.has(ws)) {
        byWs.set(ws, inferProjectIdForWorkspace(ws));
      }
    }
    let backfilled = 0;
    for (const [ws, pid] of byWs.entries()) {
      if (pid) backfilled += backfillWorkspaceProjectIds(ws, pid);
    }
    if (backfilled > 0) {
      addLog(`Backfilled missing projectId for ${backfilled} agent(s) from matching workspace peers`);
    }
    return backfilled;
  }

  backfillAllMissingProjectIds();

  function shouldAutoDeleteCompletedSchedule(s) {
    if (!s || !s.maxRuns) return false;
    if ((Number(s.runCount) || 0) < Number(s.maxRuns)) return false;
    if (s.deleteOnComplete === false) return false;
    return s.triggerType === 'once' || s.deleteOnComplete === true;
  }

  function removeScheduleFromState(schedId) {
    const idx = state.schedules.findIndex((s) => s.id === schedId);
    if (idx !== -1) state.schedules.splice(idx, 1);
    store.deleteSchedule(schedId);
  }

  function isScheduleExpired(s, nowMs = Date.now()) {
    if (!s || !s.expiresAt) return false;
    const expiresMs = Date.parse(s.expiresAt);
    return !Number.isNaN(expiresMs) && nowMs >= expiresMs;
  }

  function expireSchedule(s, { reason = 'tick' } = {}) {
    if (!s) return;
    if (s.triggerType === 'watcher') {
      watcherManager.stop(s.id, { remove: true }).catch(() => {});
    }
    removeScheduleFromState(s.id);
    pushNotification({
      kind: 'event',
      topic: 'schedule.expired',
      from: `schedule:${s.name}`,
      to: s.targetAgent || 'user',
      title: `Schedule expired: ${s.name}`,
      subtitle: `${s.triggerType} · expiresAt ${s.expiresAt} (${Number(s.runCount) || 0} run(s))`,
      message: `Schedule "${s.name}" (${s.id}) reached expiresAt (${s.expiresAt}) and was automatically deleted.`,
      payload: {
        scheduleId: s.id,
        name: s.name,
        triggerType: s.triggerType,
        targetAgent: s.targetAgent || '',
        expiresAt: s.expiresAt,
        runCount: Number(s.runCount) || 0,
      },
      read: true,
    });
    addLog(`Schedule "${s.name}" reached expiresAt (${s.expiresAt}) and auto-deleted (${reason}).`);
  }

  async function cleanupSchedulesForAgent(agent, { from = 'personal-hub' } = {}) {
    if (!agent) return [];
    const agentSlug = slugify(agent.name);
    const agentConvId = String(agent.conversationId || '').trim();
    const matched = state.schedules.filter((s) => {
      if (!s) return false;
      const matchesName = Boolean(agentSlug && s.targetAgent && !parsePeerTarget(s.targetAgent) && slugify(s.targetAgent) === agentSlug);
      const matchesConv = Boolean(agentConvId && s.conversationId && s.conversationId === agentConvId);
      return matchesName || matchesConv;
    });
    if (!matched.length) return [];
    const removedSchedules = [];
    for (const s of matched) {
      if (s.triggerType === 'watcher') {
        await watcherManager.stop(s.id, { remove: true }).catch(() => {});
      }
      removeScheduleFromState(s.id);
      removedSchedules.push({ id: s.id, name: s.name, triggerType: s.triggerType });
    }
    pushNotification({
      kind: 'event',
      topic: 'agent.unregistered',
      from,
      to: agent.name,
      title: `Unregistered @${agent.name} (${removedSchedules.length} schedule(s) removed)`,
      subtitle: `Cascade-cleaned: ${removedSchedules.map((r) => r.name).join(', ')}`,
      message: `Agent @${agent.name} was unregistered and ${removedSchedules.length} linked schedule(s) were automatically removed.`,
      payload: {
        agent: agent.name,
        conversationId: agentConvId,
        removedSchedules,
      },
      read: true,
    });
    addLog(
      `Cascade-removed ${removedSchedules.length} schedule(s) for unregistered agent "${agent.name}": ${removedSchedules.map((r) => r.id).join(', ')}`
    );
    return removedSchedules;
  }

  function pruneCompletedOnceSchedulesOnStartup() {
    const nowMs = Date.now();
    const expired = state.schedules.filter((s) => isScheduleExpired(s, nowMs));
    for (const s of expired) {
      expireSchedule(s, { reason: 'startup' });
    }
    const toRemove = state.schedules.filter(
      (s) =>
        s &&
        s.triggerType === 'once' &&
        s.enabled === false &&
        s.deleteOnComplete !== false &&
        s.lastStatus !== 'error' &&
        Boolean(s.maxRuns) &&
        (Number(s.runCount) || 0) >= Number(s.maxRuns)
    );
    for (const s of toRemove) {
      removeScheduleFromState(s.id);
    }
    if (toRemove.length > 0) {
      addLog(`Auto-pruned ${toRemove.length} completed one-time schedule(s) on startup`);
    }
    return toRemove.length + expired.length;
  }

  pruneCompletedOnceSchedulesOnStartup();

  function pushNotification(entry) {
    const id = String(entry.id || randomUUID()).trim();
    const item = {
      id,
      kind: entry.kind || 'user_notification',
      ...(entry.messageKind ? { messageKind: entry.messageKind } : {}),
      topic: entry.topic || '',
      from: entry.from || 'personal-hub',
      to: entry.to || 'user',
      ...(entry.replyTo ? { replyTo: String(entry.replyTo).trim() } : {}),
      threadId: String(entry.threadId || '').trim(),
      inReplyTo: String(entry.inReplyTo || '').trim(),
      title: String(entry.title || 'Personal Hub'),
      subtitle: String(entry.subtitle || ''),
      message: String(entry.message || ''),
      ...(Array.isArray(entry.items) && entry.items.length ? { items: entry.items } : {}),
      ...(entry.userResponse !== undefined ? { userResponse: entry.userResponse } : {}),
      payload: entry.payload ?? null,
      delivery: sanitizeDelivery(entry.delivery ?? null),
      read: Boolean(entry.read),
      createdAt: Date.now(),
    };
    state.notifications = pruneNotifications([item, ...(state.notifications || [])]);
    store.upsertNotification(item);
    return item;
  }

  const DEFAULT_AGENT_TTL_MINUTES = 43200; // 30 days

  function enrichAgent(a, { directReportsMap = null, now = Date.now() } = {}) {
    const ageMs = now - (a.lastHeartbeatAt || a.registeredAt || now);
    const ttlMs = (a.ttlMinutes || DEFAULT_AGENT_TTL_MINUTES) * 60 * 1000;
    const effectiveStatus = a.status === 'offline' ? 'offline' : (ageMs > ttlMs ? 'stale' : (a.status || 'online'));
    const directReports = directReportsMap
      ? [...(directReportsMap.get(a.name) || [])]
      : computeDirectReports(a, Object.values(state.agents));
    return {
      ...a,
      sessionId: a.conversationId || '',
      agentType: a.agentType || 'lead',
      reportsTo: a.reportsTo || '',
      runtime: a.runtime || '',
      homeDir: a.homeDir || '',
      capabilities: Array.isArray(a.capabilities) ? a.capabilities : [],
      projectId: a.projectId || '',
      discoverable: a.discoverable !== false,
      generation: Number(a.generation) || 1,
      previousConversationId: a.previousConversationId || '',
      handoffHistory: Array.isArray(a.handoffHistory) ? a.handoffHistory : [],
      stretchStartedAt: a.stretchStartedAt || a.registeredAt || now,
      directReports,
      effectiveStatus,
      lastSeenAgoMs: ageMs,
    };
  }

  function enrichAllAgents(list = Object.values(state.agents)) {
    const directReportsMap = buildDirectReportsMap(list);
    const now = Date.now();
    return list.map((a) => enrichAgent(a, { directReportsMap, now }));
  }

  function resolveAgentTarget(target) {
    const raw = String(target || '').trim().replace(/^@+/, '');
    if (!raw) return null;
    const slug = slugify(raw);
    if (state.agents[slug]) return state.agents[slug];
    for (const a of Object.values(state.agents)) {
      if (
        a.conversationId === raw ||
        a.name.toLowerCase() === raw.toLowerCase() ||
        (a.displayName && a.displayName.toLowerCase() === raw.toLowerCase())
      ) {
        return a;
      }
    }
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
      return { name: raw.slice(0, 8), conversationId: raw, unregistered: true };
    }
    return null;
  }

  function touchAgentActivity(agentOrIdentifier, { now = Date.now() } = {}) {
    let rec = null;
    if (agentOrIdentifier && typeof agentOrIdentifier === 'object') {
      if (!agentOrIdentifier.unregistered && agentOrIdentifier.name && state.agents[agentOrIdentifier.name]) {
        rec = state.agents[agentOrIdentifier.name];
      }
    } else {
      const raw = String(agentOrIdentifier || '').trim();
      if (raw && raw.toLowerCase() !== 'personal-hub' && !raw.includes(':')) {
        const found = resolveAgentTarget(raw);
        if (found && !found.unregistered && state.agents[found.name]) {
          rec = state.agents[found.name];
        }
      }
    }
    if (!rec) return null;
    rec.lastHeartbeatAt = now;
    if (rec.status === 'stale') {
      rec.status = 'online';
    }
    store.upsertAgent(rec);
    return rec;
  }

  function resolveCallerFrom(params = {}, fallback = 'personal-hub') {
    const rawFrom = String(params?.from || '').trim();
    if (rawFrom && rawFrom.toLowerCase() !== 'personal-hub') {
      return rawFrom;
    }
    const callerId = String(params?.callerConversationId || params?.callerSessionId || '').trim();
    if (callerId) {
      const matched = Object.values(state.agents).find(
        (a) => a && !a.unregistered && String(a.conversationId || '').trim() === callerId
      );
      if (matched?.name) return matched.name;
    }
    return rawFrom || fallback;
  }

  // -------------------------------------------------------------------------
  // Hub-to-Hub Federation (core/federation.mjs — always-on default, strict Bearer auth)
  // -------------------------------------------------------------------------
  function loadOrInitFederationConfig() {
    let parsed = null;
    try {
      const raw = store.getMeta('federation_config');
      if (raw) parsed = JSON.parse(raw);
    } catch {}
    let changed = false;
    if (!parsed || typeof parsed !== 'object') {
      parsed = {};
      changed = true;
    }
    if (typeof parsed.enabled !== 'boolean') {
      parsed.enabled = true;
      changed = true;
    }
    if (!parsed.nodeName || typeof parsed.nodeName !== 'string') {
      parsed.nodeName = defaultNodeName();
      changed = true;
    } else {
      const cleanName = sanitizeNodeName(parsed.nodeName);
      if (cleanName !== parsed.nodeName) {
        parsed.nodeName = cleanName;
        changed = true;
      }
    }
    if (!parsed.host || typeof parsed.host !== 'string') {
      parsed.host = DEFAULT_FEDERATION_HOST;
      changed = true;
    }
    if (!Number.isInteger(Number(parsed.port)) || Number(parsed.port) < 0 || Number(parsed.port) > 65535) {
      parsed.port = DEFAULT_FEDERATION_PORT;
      changed = true;
    } else {
      parsed.port = Number(parsed.port);
    }
    if (!parsed.token || typeof parsed.token !== 'string' || parsed.token.length < 16) {
      parsed.token = generateFederationToken();
      changed = true;
    }
    if (changed) {
      parsed.updatedAt = Date.now();
      store.setMeta('federation_config', JSON.stringify(parsed));
    }
    return parsed;
  }

  let persistedFederation = loadOrInitFederationConfig();
  if (!Array.isArray(state.peers)) state.peers = [];

  function getEffectiveFederationConfig() {
    const envEnabled = process.env.PERSONAL_HUB_FEDERATION_ENABLED;
    const enabled =
      envEnabled !== undefined && String(envEnabled).trim() !== ''
        ? parseBool(envEnabled, persistedFederation.enabled)
        : persistedFederation.enabled;
    const envPortRaw = process.env.PERSONAL_HUB_FEDERATION_PORT;
    let port = persistedFederation.port;
    if (envPortRaw !== undefined && String(envPortRaw).trim() !== '') {
      const n = Number(envPortRaw);
      if (Number.isInteger(n) && n >= 0 && n <= 65535) port = n;
    }
    const host = String(process.env.PERSONAL_HUB_FEDERATION_HOST || persistedFederation.host || DEFAULT_FEDERATION_HOST).trim() || DEFAULT_FEDERATION_HOST;
    const nodeName = sanitizeNodeName(process.env.PERSONAL_HUB_FEDERATION_NAME || persistedFederation.nodeName || defaultNodeName());
    const token = String(process.env.PERSONAL_HUB_FEDERATION_TOKEN || persistedFederation.token || '').trim();
    const envDisc = process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
    const discoveryEnabled =
      envDisc !== undefined && String(envDisc).trim() !== ''
        ? parseBool(envDisc, true)
        : true;
    const envDiscPort = Number(process.env.PERSONAL_HUB_FEDERATION_DISCOVERY_PORT);
    const discoveryPort = Number.isInteger(envDiscPort) && envDiscPort > 0 && envDiscPort <= 65535
      ? envDiscPort
      : DEFAULT_DISCOVERY_PORT;
    return { enabled, host, port, nodeName, token, discoveryEnabled, discoveryPort };
  }

  function sanitizeQuotaForFederation(q, now = Date.now()) {
    if (!q || typeof q !== 'object') return null;
    const rawBuckets = Array.isArray(q.buckets) ? q.buckets : (q.quota || []);
    const buckets = normalizeQuotaBuckets(rawBuckets, now);
    const supported = Boolean(q.supported && buckets.length > 0);
    const updatedAt = Number.isFinite(Number(q.updatedAt)) && Number(q.updatedAt) > 0
      ? Number(q.updatedAt)
      : null;
    const staleAfterMs = Number(process.env.PERSONAL_HUB_QUOTA_STALE_MS) || DEFAULT_QUOTA_STALE_MS;
    const stale = supported && updatedAt !== null && staleAfterMs > 0
      ? (now - updatedAt > staleAfterMs)
      : Boolean(q.stale);
    return {
      ok: true,
      supported,
      source: String(q.source || 'none'),
      updatedAt: supported ? updatedAt : null,
      stale,
      planTier: q.planTier ? String(q.planTier) : null,
      accountHint: null,
      buckets: supported ? buckets : [],
    };
  }

  function applyPeerInfoUpdate(peer, infoData, now = Date.now()) {
    peer.lastSeenAt = now;
    peer.lastError = null;
    if (infoData?.nodeName) peer.remoteNodeName = sanitizeNodeName(infoData.nodeName);
    if (infoData?.quota && typeof infoData.quota === 'object') {
      peer.quota = sanitizeQuotaForFederation(infoData.quota, now);
    }
    peer.updatedAt = now;
    store.upsertPeer(peer);
    return peer;
  }

  function sanitizePeerPublic(peer) {
    if (!peer) return null;
    return {
      name: peer.name,
      url: peer.url,
      tokenMasked: maskToken(peer.token),
      enabled: peer.enabled !== false,
      remoteNodeName: peer.remoteNodeName || '',
      lastSeenAt: peer.lastSeenAt ?? null,
      lastError: peer.lastError || null,
      queuedCount: store.countQueuedOutboxForPeer(peer.name),
      quota: peer.quota ? sanitizeQuotaForFederation(peer.quota) : null,
      createdAt: peer.createdAt || 0,
      updatedAt: peer.updatedAt || 0,
    };
  }

  function findConfiguredPeer(peerIdentifier) {
    const slug = sanitizePeerSlug(peerIdentifier);
    if (!slug) return null;
    const exact = state.peers.find((p) => sanitizePeerSlug(p.name) === slug);
    if (exact) return exact;
    const byRemote = state.peers.filter((p) => p.remoteNodeName && sanitizeNodeName(p.remoteNodeName) === slug);
    return byRemote.length === 1 ? byRemote[0] : null;
  }

  function findPeerByActivity({ fromNode = '', remoteIp = '' } = {}) {
    if (fromNode) {
      const byName = findConfiguredPeer(fromNode);
      if (byName) return byName;
    }
    const cleanIp = String(remoteIp || '').trim().toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, '');
    if (!cleanIp) return null;
    const matches = state.peers.filter((p) => {
      try {
        const host = new URL(p.url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
        return host === cleanIp;
      } catch {
        return false;
      }
    });
    return matches.length === 1 ? matches[0] : null;
  }

  const effectiveOutboxBackoffMs = Array.isArray(outboxBackoffMs) && outboxBackoffMs.length
    ? outboxBackoffMs.map((n) => Math.max(0, Math.floor(Number(n) || 0)))
    : DEFAULT_OUTBOX_BACKOFF_MS;
  const effectiveOutboxTtlMs = (() => {
    if (outboxTtlMs !== undefined && outboxTtlMs !== null) {
      const n = Number(outboxTtlMs);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    const envRaw = process.env.PERSONAL_HUB_OUTBOX_TTL_MS;
    if (envRaw !== undefined && String(envRaw).trim() !== '') {
      const n = Number(envRaw);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    return DEFAULT_OUTBOX_TTL_MS;
  })();
  const effectiveOutboxMaxTotal = Number(outboxMaxTotal) > 0 ? Math.floor(Number(outboxMaxTotal)) : DEFAULT_OUTBOX_MAX_TOTAL;
  const effectiveOutboxMaxPerPeer = Number(outboxMaxPerPeer) > 0 ? Math.floor(Number(outboxMaxPerPeer)) : DEFAULT_OUTBOX_MAX_PER_PEER;
  const effectiveOutboxTimeoutMs = Number(outboxTimeoutMs) > 0 ? Math.floor(Number(outboxTimeoutMs)) : 15000;
  const effectiveDedupeTtlMs = Number(dedupeTtlMs) > 0 ? Math.floor(Number(dedupeTtlMs)) : DEFAULT_DEDUPE_TTL_MS;
  const effectiveWakeJumpThresholdMs = Number(wakeJumpThresholdMs) > 0
    ? Math.floor(Number(wakeJumpThresholdMs))
    : Math.max(tickIntervalMs * 2, 30000);

  const inFlightOutboxPeers = new Map();
  const pendingForceFlushPeers = new Set();
  const inFlightInboundDeliveries = new Map();
  const wakeRetryTimers = new Set();
  let dedupeInsertCount = 0;
  let lastTickWallMs = null;
  let hubStopped = false;

  try {
    store.pruneInboundDedupe({ maxAgeMs: effectiveDedupeTtlMs });
  } catch {}

  function computeOutboxBackoffDelay(attempts) {
    const idx = Math.max(0, Math.min(effectiveOutboxBackoffMs.length - 1, (Number(attempts) || 1) - 1));
    return effectiveOutboxBackoffMs[idx];
  }

  function updateNotificationInPlace(notificationId, mutator) {
    if (!notificationId || typeof mutator !== 'function') return null;
    const notif = state.notifications.find((n) => n.id === notificationId);
    if (!notif) return null;
    mutator(notif);
    store.updateNotification(notif);
    return notif;
  }

  function failQueuedOutboxForPeer(peerName, reason = 'Peer removed') {
    const slug = sanitizePeerSlug(peerName);
    if (!slug) return 0;
    const queued = store.listQueuedOutboxForPeer(slug, 1000);
    const now = Date.now();
    for (const item of queued) {
      item.status = 'failed';
      item.lastError = reason;
      item.updatedAt = now;
      store.upsertOutboxItem(item);
      updateNotificationInPlace(item.notificationId, (n) => {
        n.subtitle = `[${item.kind}] → ${item.peerName}:${item.targetAgent} (remote, failed)`;
        n.delivery = {
          ...(n.delivery || {}),
          adapter: 'federation',
          ok: false,
          queued: false,
          status: 'failed',
          deliveryId: item.deliveryId,
          peer: item.peerName,
          attempts: item.attempts,
          error: reason,
        };
      });
    }
    if (queued.length) {
      addLog(`Failed ${queued.length} queued outbox message(s) for peer "${slug}" (${reason})`);
    }
    return queued.length;
  }

  async function flushPeerOutbox(peerName, { force = false, nowMs } = {}) {
    const slug = sanitizePeerSlug(peerName);
    if (!slug || hubStopped) {
      return { peer: slug, attempted: 0, delivered: 0, expired: 0, failed: 0, remaining: 0 };
    }
    if (inFlightOutboxPeers.has(slug)) {
      if (force) pendingForceFlushPeers.add(slug);
      return inFlightOutboxPeers.get(slug);
    }

    const runPass = async (passForce, passNowMs) => {
      const summary = { peer: slug, attempted: 0, delivered: 0, expired: 0, failed: 0, remaining: 0 };
      const peer = findConfiguredPeer(slug);
      const items = store.listQueuedOutboxForPeer(slug, effectiveOutboxMaxPerPeer + 50);
      if (!items.length) return summary;

      if (!peer) {
        summary.failed = failQueuedOutboxForPeer(slug, 'Peer removed');
        return summary;
      }

      const cfg = getEffectiveFederationConfig();
      for (const item of items) {
        if (hubStopped) break;
        const now = Number.isFinite(Number(passNowMs)) ? Number(passNowMs) : Date.now();
        if (now >= item.expiresAt) {
          item.status = 'expired';
          item.lastError = item.lastError || 'Expired after outbox TTL';
          item.updatedAt = now;
          store.upsertOutboxItem(item);
          updateNotificationInPlace(item.notificationId, (n) => {
            n.subtitle = `[${item.kind}] → ${peer.name}:${item.targetAgent} (remote, expired)`;
            n.delivery = {
              ...(n.delivery || {}),
              adapter: 'federation',
              ok: false,
              queued: false,
              status: 'expired',
              deliveryId: item.deliveryId,
              peer: peer.name,
              attempts: item.attempts,
              expiresAt: item.expiresAt,
              error: item.lastError,
            };
          });
          addLog(`Federated outbox [${item.kind}] ${item.fromAgent} → ${peer.name}:${item.targetAgent}: EXPIRED (${item.deliveryId.slice(0, 8)}…)`);
          summary.expired += 1;
          continue;
        }

        if (peer.enabled === false) {
          // Peer temporarily disabled; keep queued until re-enabled or TTL expiry
          break;
        }

        if (!passForce && now < item.nextRetryAt) {
          // Strict FIFO per peer: do not jump ahead of an older not-yet-due message
          break;
        }

        summary.attempted += 1;
        const outboundFrom = item.fromAgent.includes(':')
          ? item.fromAgent
          : `${item.fromNode || cfg.nodeName}:${item.fromAgent}`;
        const remoteRes = await deliverToPeer(
          peer,
          {
            deliveryId: item.deliveryId,
            targetAgent: item.targetAgent,
            from: outboundFrom,
            fromNode: item.fromNode || cfg.nodeName,
            kind: item.kind,
            topic: item.topic,
            title: item.title,
            message: item.message,
            threadId: item.threadId,
            inReplyTo: item.inReplyTo,
            payload: item.payload,
            originalCreatedAt: item.createdAt,
          },
          { timeoutMs: effectiveOutboxTimeoutMs, fromNode: cfg.nodeName }
        );
        const doneAt = Number.isFinite(Number(passNowMs)) ? Number(passNowMs) : Date.now();
        item.attempts = (Number(item.attempts) || 1) + 1;
        item.updatedAt = doneAt;

        const ok = Boolean(remoteRes.ok && remoteRes.data?.ok !== false);
        if (ok) {
          item.status = 'delivered';
          item.deliveredAt = doneAt;
          item.lastError = null;
          store.upsertOutboxItem(item);
          peer.lastSeenAt = doneAt;
          peer.lastError = null;
          if (remoteRes.data?.nodeName) peer.remoteNodeName = sanitizeNodeName(remoteRes.data.nodeName);
          peer.updatedAt = doneAt;
          store.upsertPeer(peer);
          const duplicate = Boolean(remoteRes.data?.duplicate);
          updateNotificationInPlace(item.notificationId, (n) => {
            n.subtitle = `[${item.kind}] → ${peer.name}:${item.targetAgent} (remote, delivered)`;
            n.delivery = {
              adapter: 'federation',
              ok: true,
              queued: false,
              status: 'delivered',
              deliveryId: item.deliveryId,
              peer: peer.name,
              remoteNode: remoteRes.data?.nodeName || peer.remoteNodeName || peer.name,
              latencyMs: remoteRes.latencyMs,
              attempts: item.attempts,
              deliveredAt: doneAt,
              ...(duplicate ? { duplicate: true } : {}),
            };
          });
          addLog(
            `Federated outbox [${item.kind}] ${item.fromAgent} → ${peer.name}:${item.targetAgent}: DELIVERED (attempt ${item.attempts}${duplicate ? ', deduplicated' : ''})`
          );
          summary.delivered += 1;
          continue;
        }

        const errMsg = remoteRes.error || remoteRes.data?.error || 'Remote delivery failed';
        item.lastError = errMsg;
        if (!isTransientFederationError(remoteRes)) {
          item.status = 'failed';
          store.upsertOutboxItem(item);
          updateNotificationInPlace(item.notificationId, (n) => {
            n.subtitle = `[${item.kind}] → ${peer.name}:${item.targetAgent} (remote, failed)`;
            n.delivery = {
              ...(n.delivery || {}),
              adapter: 'federation',
              ok: false,
              queued: false,
              status: 'failed',
              deliveryId: item.deliveryId,
              peer: peer.name,
              attempts: item.attempts,
              error: errMsg,
            };
          });
          addLog(
            `Federated outbox [${item.kind}] ${item.fromAgent} → ${peer.name}:${item.targetAgent}: FAILED permanently (${errMsg})`
          );
          summary.failed += 1;
          // Peer is reachable; continue to next FIFO message for this peer
          continue;
        }

        // Transient error: reschedule with bounded exponential backoff or expire
        peer.lastError = errMsg;
        peer.updatedAt = doneAt;
        store.upsertPeer(peer);
        if (doneAt >= item.expiresAt) {
          item.status = 'expired';
          store.upsertOutboxItem(item);
          updateNotificationInPlace(item.notificationId, (n) => {
            n.subtitle = `[${item.kind}] → ${peer.name}:${item.targetAgent} (remote, expired)`;
            n.delivery = {
              ...(n.delivery || {}),
              adapter: 'federation',
              ok: false,
              queued: false,
              status: 'expired',
              deliveryId: item.deliveryId,
              peer: peer.name,
              attempts: item.attempts,
              expiresAt: item.expiresAt,
              error: errMsg,
            };
          });
          summary.expired += 1;
        } else {
          const delayMs = computeOutboxBackoffDelay(item.attempts);
          item.nextRetryAt = doneAt + delayMs;
          store.upsertOutboxItem(item);
          updateNotificationInPlace(item.notificationId, (n) => {
            n.delivery = {
              ...(n.delivery || {}),
              adapter: 'federation',
              ok: false,
              queued: true,
              status: 'queued',
              deliveryId: item.deliveryId,
              peer: peer.name,
              attempts: item.attempts,
              nextRetryAt: item.nextRetryAt,
              expiresAt: item.expiresAt,
              error: errMsg,
            };
          });
        }
        // Peer is currently unreachable/overloaded — stop flushing this peer for now to preserve FIFO and avoid timeout pileups
        break;
      }

      summary.remaining = store.countQueuedOutboxForPeer(slug);
      return summary;
    };

    const runPromise = (async () => {
      let res = await runPass(force, nowMs);
      while (!hubStopped && pendingForceFlushPeers.has(slug)) {
        pendingForceFlushPeers.delete(slug);
        if (store.countQueuedOutboxForPeer(slug) <= 0) break;
        const nextRes = await runPass(true, undefined);
        res = {
          peer: slug,
          attempted: res.attempted + nextRes.attempted,
          delivered: res.delivered + nextRes.delivered,
          expired: res.expired + nextRes.expired,
          failed: res.failed + nextRes.failed,
          remaining: nextRes.remaining,
        };
      }
      return res;
    })().finally(() => {
      if (inFlightOutboxPeers.get(slug) === runPromise) {
        inFlightOutboxPeers.delete(slug);
      }
    });

    inFlightOutboxPeers.set(slug, runPromise);
    return runPromise;
  }

  async function flushOutbox({ peer = '', force = false, nowMs } = {}) {
    const cleanPeer = sanitizePeerSlug(peer);
    if (cleanPeer) {
      const one = await flushPeerOutbox(cleanPeer, { force, nowMs });
      return {
        ok: true,
        attempted: one.attempted,
        delivered: one.delivered,
        expired: one.expired,
        failed: one.failed,
        remaining: one.remaining,
        peers: [one],
      };
    }
    const peerNames = store.listQueuedOutboxPeers();
    if (!peerNames.length) {
      return { ok: true, attempted: 0, delivered: 0, expired: 0, failed: 0, remaining: 0, peers: [] };
    }
    const perPeer = await runWithConcurrency(peerNames, BOUNDED_CONCURRENCY, (pName) =>
      flushPeerOutbox(pName, { force, nowMs })
    );
    return {
      ok: true,
      attempted: perPeer.reduce((s, r) => s + (r?.attempted || 0), 0),
      delivered: perPeer.reduce((s, r) => s + (r?.delivered || 0), 0),
      expired: perPeer.reduce((s, r) => s + (r?.expired || 0), 0),
      failed: perPeer.reduce((s, r) => s + (r?.failed || 0), 0),
      remaining: store.countQueuedOutbox(),
      peers: perPeer,
    };
  }

  function triggerPeerOutboxFlushAsync(peerName) {
    const slug = sanitizePeerSlug(peerName);
    if (!slug || hubStopped) return;
    if (store.countQueuedOutboxForPeer(slug) <= 0) return;
    Promise.resolve()
      .then(() => flushPeerOutbox(slug, { force: true }))
      .catch((err) => addLog(`Outbox wake-flush error for peer "${slug}": ${err?.message || err}`));
  }

  function handleInboundPeerActivity({ fromNode = '', remoteIp = '' } = {}) {
    if (hubStopped) return;
    const peer = findPeerByActivity({ fromNode, remoteIp });
    if (!peer) return;
    const now = Date.now();
    peer.lastSeenAt = now;
    if (fromNode && !peer.remoteNodeName) {
      peer.remoteNodeName = sanitizeNodeName(fromNode);
    }
    peer.updatedAt = now;
    store.upsertPeer(peer);
    triggerPeerOutboxFlushAsync(peer.name);
  }

  async function announceWakeToPeers({ reason = 'wake', retryFailedMs = 5000 } = {}) {
    if (hubStopped || !enableWakeHello) return { ok: true, pinged: 0, results: [] };
    const cfg = getEffectiveFederationConfig();
    if (!cfg.enabled) return { ok: true, pinged: 0, results: [] };
    const enabledPeers = state.peers.filter((p) => p.enabled !== false);
    if (!enabledPeers.length) return { ok: true, pinged: 0, results: [] };

    const pingOne = async (peer) => {
      const info = await fetchPeerInfo(peer, { timeoutMs: 5000, fromNode: cfg.nodeName });
      const now = Date.now();
      if (info.ok && info.data?.ok !== false) {
        applyPeerInfoUpdate(peer, info.data, now);
        triggerPeerOutboxFlushAsync(peer.name);
        return { name: peer.name, ok: true, latencyMs: info.latencyMs };
      }
      return { name: peer.name, ok: false, transient: isTransientFederationError(info), error: info.error || 'Unreachable' };
    };

    const results = await runWithConcurrency(enabledPeers, BOUNDED_CONCURRENCY, pingOne);
    const failedTransient = results.filter((r) => r && !r.ok && r.transient);
    if (failedTransient.length && retryFailedMs > 0 && !hubStopped) {
      const timer = setTimeout(() => {
        wakeRetryTimers.delete(timer);
        if (hubStopped) return;
        const retryTargets = failedTransient
          .map((r) => findConfiguredPeer(r.name))
          .filter((p) => p && p.enabled !== false);
        if (!retryTargets.length) return;
        runWithConcurrency(retryTargets, BOUNDED_CONCURRENCY, pingOne).catch(() => {});
      }, retryFailedMs);
      timer.unref?.();
      wakeRetryTimers.add(timer);
    }
    if (reason === 'wake') {
      const okCount = results.filter((r) => r?.ok).length;
      addLog(`Wake hello ping sent to ${enabledPeers.length} peer(s) (${okCount} reachable)`);
    }
    return { ok: true, pinged: enabledPeers.length, results };
  }

  const effectivePeerDiscoveryCacheTtlMs = (() => {
    if (peerDiscoveryCacheTtlMs !== undefined && peerDiscoveryCacheTtlMs !== null) {
      const n = Number(peerDiscoveryCacheTtlMs);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    const envRaw = process.env.PERSONAL_HUB_PEER_DISCOVERY_CACHE_TTL_MS;
    if (envRaw !== undefined && String(envRaw).trim() !== '') {
      const n = Number(envRaw);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return DEFAULT_PEER_DISCOVERY_CACHE_TTL_MS;
  })();

  const peerDiscoveryCache = new Map();
  const inFlightPeerDiscovery = new Map();

  function invalidatePeerDiscoveryCache(peerName) {
    const slug = sanitizePeerSlug(peerName);
    if (!slug) {
      peerDiscoveryCache.clear();
      return;
    }
    peerDiscoveryCache.delete(slug);
  }

  function upsertPeerState({ name, url, token, enabled = true, remoteNodeName = '', lastSeenAt = null, lastError = null, quota = undefined }) {
    const slug = sanitizePeerSlug(name);
    const now = Date.now();
    const existingIdx = state.peers.findIndex((p) => sanitizePeerSlug(p.name) === slug);
    const prev = existingIdx >= 0 ? state.peers[existingIdx] : null;
    const peer = {
      name: slug,
      url,
      token,
      enabled: enabled !== false,
      remoteNodeName: remoteNodeName || prev?.remoteNodeName || '',
      lastSeenAt: lastSeenAt ?? prev?.lastSeenAt ?? null,
      lastError,
      quota: quota !== undefined ? (quota ? sanitizeQuotaForFederation(quota, now) : null) : (prev?.quota ?? null),
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };
    if (existingIdx >= 0) state.peers[existingIdx] = peer;
    else state.peers.push(peer);
    state.peers.sort((a, b) => a.name.localeCompare(b.name));
    store.upsertPeer(peer);
    invalidatePeerDiscoveryCache(slug);
    return peer;
  }

  async function fetchCachedPeerAgents(peer, { fresh = false } = {}) {
    if (peer.enabled === false) {
      return { peer, ok: false, error: `Peer "${peer.name}" is disabled` };
    }
    const slug = sanitizePeerSlug(peer.name);
    const now = Date.now();
    if (!fresh && effectivePeerDiscoveryCacheTtlMs > 0) {
      const cached = peerDiscoveryCache.get(slug);
      if (cached && cached.url === peer.url && now < cached.expiresAt) {
        return {
          peer,
          ok: cached.ok,
          ...(cached.ok ? { agents: cached.agents } : { error: cached.error }),
          cached: true,
        };
      }
    }
    if (!fresh) {
      const existing = inFlightPeerDiscovery.get(slug);
      if (existing && existing.url === peer.url) {
        return existing.promise;
      }
    }

    const targetUrl = peer.url;
    const runPromise = (async () => {
      const cfg = getEffectiveFederationConfig();
      const res = await fetchPeerAgents(peer, { timeoutMs: 3000, fromNode: cfg.nodeName });
      const doneAt = Date.now();
      const stillConfigured = findConfiguredPeer(slug)?.url === targetUrl;
      if (res.ok && res.data?.ok !== false) {
        peer.lastSeenAt = doneAt;
        peer.lastError = null;
        if (res.data?.nodeName) peer.remoteNodeName = sanitizeNodeName(res.data.nodeName);
        peer.updatedAt = doneAt;
        if (stillConfigured) {
          store.upsertPeer(peer);
          triggerPeerOutboxFlushAsync(peer.name);
        }
        const items = Array.isArray(res.data?.agents) ? res.data.agents : [];
        const mappedAgents = items.map((ra) => ({
          name: `${peer.name}:${ra.name}`,
          agentName: ra.name,
          peer: peer.name,
          remote: true,
          remoteNodeName: res.data?.nodeName || peer.remoteNodeName || peer.name,
          displayName: ra.displayName || ra.name,
          agentType: ra.agentType || 'lead',
          role: ra.role || '',
          description: ra.description || '',
          capabilities: Array.isArray(ra.capabilities) ? ra.capabilities : [],
          tags: Array.isArray(ra.tags) ? ra.tags : [],
          status: ra.status || ra.effectiveStatus || 'online',
          effectiveStatus: ra.effectiveStatus || ra.status || 'online',
          lastHeartbeatAt: Number(ra.lastHeartbeatAt) || 0,
        }));
        if (effectivePeerDiscoveryCacheTtlMs > 0 && stillConfigured) {
          peerDiscoveryCache.set(slug, {
            ok: true,
            url: targetUrl,
            agents: mappedAgents,
            error: null,
            fetchedAt: doneAt,
            expiresAt: doneAt + effectivePeerDiscoveryCacheTtlMs,
          });
        }
        return { peer, ok: true, agents: mappedAgents };
      }
      peer.lastError = res.error || 'Unreachable';
      peer.updatedAt = doneAt;
      if (stillConfigured) store.upsertPeer(peer);
      if (effectivePeerDiscoveryCacheTtlMs > 0 && stillConfigured) {
        const errTtl = Math.min(effectivePeerDiscoveryCacheTtlMs, PEER_DISCOVERY_ERROR_CACHE_MAX_TTL_MS);
        if (errTtl > 0) {
          peerDiscoveryCache.set(slug, {
            ok: false,
            url: targetUrl,
            agents: [],
            error: peer.lastError,
            fetchedAt: doneAt,
            expiresAt: doneAt + errTtl,
          });
        }
      }
      return { peer, ok: false, error: peer.lastError };
    })().finally(() => {
      const cur = inFlightPeerDiscovery.get(slug);
      if (cur && cur.promise === runPromise) {
        inFlightPeerDiscovery.delete(slug);
      }
    });

    inFlightPeerDiscovery.set(slug, { url: targetUrl, promise: runPromise });
    return runPromise;
  }

  // TV-style 6-digit single-use PIN pairing window (in-memory only, max 5 attempts, 3-min TTL)
  const PAIRING_TTL_MS = 3 * 60 * 1000;
  const PAIRING_MAX_ATTEMPTS = 5;
  let pairingWindow = null;

  function closePairingWindow() {
    if (pairingWindow?.timer) {
      clearTimeout(pairingWindow.timer);
    }
    pairingWindow = null;
  }

  function getActivePairingWindow() {
    if (!pairingWindow) return null;
    if (Date.now() >= pairingWindow.expiresAt || pairingWindow.attemptsRemaining <= 0) {
      closePairingWindow();
      return null;
    }
    return pairingWindow;
  }

  function getPairingWindowPublic() {
    const w = getActivePairingWindow();
    if (!w) return { open: false, expiresAt: null, attemptsRemaining: 0 };
    return {
      open: true,
      expiresAt: w.expiresAt,
      attemptsRemaining: w.attemptsRemaining,
    };
  }

  function getLocalAdvertisedUrl() {
    const cfg = getEffectiveFederationConfig();
    const srv = federationServer.getStatus();
    const activePort = srv.port ?? cfg.port;
    const advertisedHost = resolveAdvertisedHost(cfg.host);
    const url = defaultAdvertisedUrl({ host: cfg.host, port: activePort });
    return { url, port: activePort, advertisedHost };
  }

  function openPairingWindow({ ttlMs = PAIRING_TTL_MS } = {}) {
    closePairingWindow();
    const effectiveTtl = Math.min(10 * 60 * 1000, Math.max(5000, Number(ttlMs) || PAIRING_TTL_MS));
    const pin = generatePairingPin();
    const expiresAt = Date.now() + effectiveTtl;
    const timer = setTimeout(() => {
      if (pairingWindow && pairingWindow.pin === pin) {
        pairingWindow = null;
        addLog('Federation PIN pairing window expired');
      }
    }, effectiveTtl);
    timer.unref?.();
    pairingWindow = {
      pin,
      expiresAt,
      attemptsRemaining: PAIRING_MAX_ATTEMPTS,
      maxAttempts: PAIRING_MAX_ATTEMPTS,
      timer,
    };
    const cfg = getEffectiveFederationConfig();
    const { url, port, advertisedHost } = getLocalAdvertisedUrl();
    addLog(`Federation PIN pairing window opened (${Math.round(effectiveTtl / 1000)}s, max ${PAIRING_MAX_ATTEMPTS} attempts)`);
    return {
      ok: true,
      open: true,
      pin,
      pinFormatted: formatPairingPin(pin),
      expiresAt,
      ttlSeconds: Math.round(effectiveTtl / 1000),
      attemptsRemaining: PAIRING_MAX_ATTEMPTS,
      nodeName: cfg.nodeName,
      host: advertisedHost,
      port,
      url,
    };
  }

  function emitPeerPairedEvent(peer, method) {
    if (!peer || !peer.name) return;
    const peerName = peer.name;
    Promise.resolve()
      .then(() =>
        ops.emitEvent({
          topic: 'hub.peer.paired',
          from: 'personal-hub',
          title: `Peer Hub paired: ${peerName}`,
          message: `Peer Hub "${peerName}" (${peer.url}) is now paired (${method}). Discover remote agents with hub_discover_agents({ peer: "${peerName}" }) and message them via "${peerName}:<agent>".`,
          payload: {
            peerName,
            url: peer.url,
            remoteNodeName: peer.remoteNodeName || '',
            method,
          },
          notifyUser: false,
        })
      )
      .catch((err) => addLog(`Failed to emit hub.peer.paired for "${peerName}": ${err?.message || err}`));
  }

  function emitPeerRemovedEvent(peerName) {
    if (!peerName) return;
    Promise.resolve()
      .then(() =>
        ops.emitEvent({
          topic: 'hub.peer.removed',
          from: 'personal-hub',
          title: `Peer Hub removed: ${peerName}`,
          message: `Peer Hub "${peerName}" was removed from this Personal Hub.`,
          payload: { peerName },
          notifyUser: false,
        })
      )
      .catch((err) => addLog(`Failed to emit hub.peer.removed for "${peerName}": ${err?.message || err}`));
  }

  async function handleInboundPairPin(body = {}, { remoteAddress = '' } = {}) {
    const w = getActivePairingWindow();
    if (!w) {
      return { ok: false, statusCode: 403, error: 'Pairing window is closed' };
    }
    const submittedPin = String(body.pin || '').replace(/[\s-]+/g, '').trim();
    if (!submittedPin || !timingSafeStringEqual(submittedPin, w.pin)) {
      w.attemptsRemaining -= 1;
      const left = Math.max(0, w.attemptsRemaining);
      if (left <= 0) {
        closePairingWindow();
        addLog('Federation PIN pairing window locked out and closed after max failed attempts');
      }
      return {
        ok: false,
        statusCode: 401,
        error: left <= 0 ? 'Invalid pairing PIN; pairing window closed after max attempts' : 'Invalid pairing PIN',
        attemptsRemaining: left,
      };
    }

    // Valid PIN — burn immediately (single-use) before exchanging permanent 256-bit tokens
    closePairingWindow();

    const peerSlug = sanitizePeerSlug(body.name);
    if (!peerSlug) {
      return { ok: false, statusCode: 400, error: 'Valid joining node name is required' };
    }
    const urlRes = normalizePeerUrl(body.url);
    if (!urlRes.ok) {
      return { ok: false, statusCode: 400, error: urlRes.error };
    }
    const remoteToken = String(body.token || '').trim();
    if (!remoteToken || remoteToken.length < 16) {
      return { ok: false, statusCode: 400, error: 'Valid joining node Bearer token is required' };
    }

    // Fast reachability check on advertised URL; fall back to TCP socket IP if advertised hostname fails
    let resolvedPeerUrl = urlRes.url;
    let peerPort = DEFAULT_FEDERATION_PORT;
    try {
      const parsedUrl = new URL(urlRes.url);
      if (parsedUrl.port) peerPort = Number(parsedUrl.port);
      else if (parsedUrl.protocol === 'https:') peerPort = 443;
      else peerPort = 80;
    } catch {}
    const socketUrl = buildSocketFallbackUrl(remoteAddress, peerPort);
    if (socketUrl && socketUrl !== urlRes.url) {
      const probeAdv = await fetchPeerInfo({ url: urlRes.url, token: remoteToken }, { timeoutMs: 1500 });
      if (!probeAdv.ok || probeAdv.data?.ok === false) {
        const probeSock = await fetchPeerInfo({ url: socketUrl, token: remoteToken }, { timeoutMs: 1500 });
        if (probeSock.ok && probeSock.data?.ok !== false) {
          resolvedPeerUrl = socketUrl;
          addLog(`Peer "${peerSlug}" advertised URL (${urlRes.url}) unreachable; using reachable socket IP (${socketUrl})`);
        }
      }
    }

    const saved = upsertPeerState({
      name: peerSlug,
      url: resolvedPeerUrl,
      token: remoteToken,
      enabled: true,
      remoteNodeName: peerSlug,
      lastSeenAt: Date.now(),
      lastError: null,
    });
    const cfg = getEffectiveFederationConfig();
    const { url: localUrl } = getLocalAdvertisedUrl();
    addLog(`Federation PIN mutual pairing completed with "${saved.name}" (${saved.url})`);
    emitPeerPairedEvent(saved, 'pin-host');
    return {
      ok: true,
      paired: true,
      name: cfg.nodeName,
      url: localUrl,
      token: cfg.token,
      peer: sanitizePeerPublic(saved),
    };
  }

  function getDiscoverableAgentsSummary() {
    const cfg = getEffectiveFederationConfig();
    return enrichAllAgents()
      .filter((a) => a.discoverable !== false)
      .map((a) => ({
        name: a.name,
        displayName: a.displayName || a.name,
        agentType: a.agentType || 'lead',
        role: a.role || '',
        description: a.description || '',
        capabilities: Array.isArray(a.capabilities) ? a.capabilities : [],
        tags: Array.isArray(a.tags) ? a.tags : [],
        status: a.effectiveStatus || a.status || 'online',
        effectiveStatus: a.effectiveStatus || a.status || 'online',
        lastHeartbeatAt: a.lastHeartbeatAt || 0,
        nodeName: cfg.nodeName,
      }));
  }

  async function handleInboundFederationDeliver(body = {}) {
    const rawTarget = String(body.targetAgent || body.target || '').trim().replace(/^@+/, '');
    const message = String(body.message || '').trim();
    if (!rawTarget) return { ok: false, statusCode: 400, error: 'targetAgent is required' };
    if (!message) return { ok: false, statusCode: 400, error: 'message is required' };

    const cfg = getEffectiveFederationConfig();
    const deliveryId = String(body.deliveryId || '').trim();

    if (deliveryId) {
      const existing = store.getInboundDedupe(deliveryId);
      if (existing) {
        addLog(`Federated inbound deduplicated (${deliveryId.slice(0, 8)}…) → ${existing.targetAgent || rawTarget}`);
        return {
          ok: true,
          delivered: true,
          duplicate: true,
          deliveryId,
          nodeName: cfg.nodeName,
          target: existing.targetAgent || rawTarget,
          threadId: existing.threadId || String(body.threadId || '').trim(),
          notificationId: existing.notificationId || null,
        };
      }
      const inFlight = inFlightInboundDeliveries.get(deliveryId);
      if (inFlight) {
        const res = await inFlight;
        return res?.ok ? { ...res, duplicate: true } : res;
      }
    }

    const executeDeliver = async () => {
      if (deliveryId) {
        const existing = store.getInboundDedupe(deliveryId);
        if (existing) {
          return {
            ok: true,
            delivered: true,
            duplicate: true,
            deliveryId,
            nodeName: cfg.nodeName,
            target: existing.targetAgent || rawTarget,
            threadId: existing.threadId || String(body.threadId || '').trim(),
            notificationId: existing.notificationId || null,
          };
        }
      }

      const target = resolveAgentTarget(rawTarget);
      if (!target) {
        return {
          ok: false,
          statusCode: 404,
          error: `Target agent "${rawTarget}" not found on node "${cfg.nodeName}"`,
        };
      }

      const kindRaw = String(body.kind || 'direct').trim().toLowerCase();
      const kind = VALID_MESSAGE_KINDS.has(kindRaw) ? kindRaw : 'direct';
      const topic = String(body.topic || `agent.${kind}`).trim();
      const fromNode = sanitizeNodeName(body.fromNode || '');
      let remoteFrom = String(body.from || '').trim() || (fromNode ? `${fromNode}:personal-hub` : 'remote:personal-hub');
      if (fromNode && !remoteFrom.includes(':')) {
        remoteFrom = `${fromNode}:${remoteFrom}`;
      }
      const title = String(body.title || `Message from ${remoteFrom}`).trim();
      const inReplyTo = String(body.inReplyTo || '').trim();
      let threadId = String(body.threadId || '').trim();
      if (!threadId && inReplyTo) {
        const parent = state.notifications.find((n) => n.id === inReplyTo);
        if (parent) threadId = parent.threadId || parent.id;
      }
      if (!threadId) threadId = randomUUID();

      const rt = resolveRuntimeAdapter(undefined, target);
      if (!rt.ok) {
        return { ok: false, statusCode: rt.statusCode || 400, error: rt.error };
      }
      const envelope = [
        '[Personal Hub Message]',
        `Kind: ${kind}`,
        `From: ${remoteFrom}`,
        `To: ${target.name} (${target.conversationId})`,
        `Thread: ${threadId}`,
        `Title: ${title}`,
        '',
        message,
      ].join('\n');
      const rawDelivery = await rt.adapter.sendMessage(target.conversationId, envelope, { title });
      const delivery = {
        adapter: rt.adapter.name,
        federated: true,
        ...(deliveryId ? { deliveryId } : {}),
        ...(body.originalCreatedAt ? { originalCreatedAt: Number(body.originalCreatedAt) } : {}),
        ...rawDelivery,
      };
      if (delivery.ok) touchAgentActivity(target);

      const extraPayload =
        body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
          ? body.payload
          : null;

      const record = pushNotification({
        kind: 'agent_message',
        messageKind: kind,
        topic,
        from: remoteFrom,
        to: target.name,
        threadId,
        inReplyTo,
        title,
        subtitle: `[federated/${kind}] → ${target.name} (${target.conversationId.slice(0, 8)}…)`,
        message,
        payload: extraPayload,
        delivery,
        read: true,
      });

      if (delivery.ok && deliveryId) {
        store.recordInboundDedupe({
          deliveryId,
          fromNode,
          targetAgent: target.name,
          notificationId: record.id,
          threadId,
          receivedAt: Date.now(),
        });
        dedupeInsertCount += 1;
        if (dedupeInsertCount % 100 === 0) {
          try { store.pruneInboundDedupe({ maxAgeMs: effectiveDedupeTtlMs }); } catch {}
        }
      }

      addLog(
        `Federated inbound [${kind}] ${remoteFrom} → ${target.name}: ${
          delivery.ok ? 'DELIVERED' : 'FAILED (' + delivery.error + ')'
        }`
      );
      return {
        ok: Boolean(delivery.ok),
        delivered: Boolean(delivery.ok),
        ...(deliveryId ? { deliveryId } : {}),
        nodeName: cfg.nodeName,
        target: target.name,
        threadId,
        notificationId: record.id,
        ...(delivery.ok ? {} : { error: delivery.error || 'Delivery failed' }),
      };
    };

    if (!deliveryId) return executeDeliver();
    const p = executeDeliver().finally(() => {
      if (inFlightInboundDeliveries.get(deliveryId) === p) {
        inFlightInboundDeliveries.delete(deliveryId);
      }
    });
    inFlightInboundDeliveries.set(deliveryId, p);
    return p;
  }

  async function handleInboundFileReceive({
    transferId,
    filename,
    path: localPath,
    bytes,
    sha256,
    fromNode = '',
    fromAgent = 'personal-hub',
    targetAgent = '',
    threadId = '',
    title = '',
    message = '',
  }) {
    const cfg = getEffectiveFederationConfig();
    const effectiveThreadId = String(threadId || '').trim() || randomUUID();
    const remoteFrom = fromNode
      ? (fromAgent.includes(':') ? fromAgent : `${fromNode}:${fromAgent}`)
      : fromAgent;
    const effectiveTitle = title || `File received: ${filename}`;

    store.upsertTransfer({
      id: transferId,
      direction: 'incoming',
      peer: fromNode || 'remote',
      filename,
      localPath,
      bytes,
      sha256,
      fromNode,
      fromAgent,
      targetAgent,
      threadId: effectiveThreadId,
      title: effectiveTitle,
      status: 'ok',
      completedAt: Date.now(),
    });
    addLog(`Federated file received: "${filename}" (${bytes} B, sha256 ${sha256.slice(0, 12)}…) from ${remoteFrom}`);

    let delivered = false;
    let deliveryError = null;
    let resolvedTargetName = targetAgent || null;
    const payload = {
      transferId,
      path: localPath,
      filename,
      bytes,
      sha256,
      fromNode,
      fromAgent,
    };

    if (targetAgent) {
      const target = resolveAgentTarget(targetAgent);
      if (!target) {
        deliveryError = `Target agent "${targetAgent}" not found on node "${cfg.nodeName}"`;
      } else {
        resolvedTargetName = target.name;
        const rt = resolveRuntimeAdapter(undefined, target);
        if (!rt.ok) {
          deliveryError = rt.error;
        } else {
          const bodyLines = [
            '[Personal Hub File Transfer]',
            `From: ${remoteFrom}`,
            `To: ${target.name} (${target.conversationId})`,
            `Thread: ${effectiveThreadId}`,
            `Title: ${effectiveTitle}`,
            `File: ${filename} (${bytes} bytes)`,
            `Path: ${localPath}`,
            `SHA-256: ${sha256}`,
            `Transfer ID: ${transferId}`,
          ];
          if (message) bodyLines.push('', message);
          const envelope = bodyLines.join('\n');
          const rawDelivery = await rt.adapter.sendMessage(target.conversationId, envelope, { title: effectiveTitle });
          const delivery = { adapter: rt.adapter.name, federated: true, fileTransfer: true, ...rawDelivery };
          delivered = Boolean(delivery.ok);
          if (delivered) touchAgentActivity(target);
          if (!delivered) deliveryError = delivery.error || 'Delivery failed';
          pushNotification({
            kind: 'agent_message',
            messageKind: 'direct',
            topic: 'federation.file',
            from: remoteFrom,
            to: target.name,
            threadId: effectiveThreadId,
            title: effectiveTitle,
            subtitle: `[file] ${filename} (${bytes} B) → ${target.name}`,
            message: message ? `${message}\n\nVerified file saved at: ${localPath}\nSHA-256: ${sha256}` : `Verified file saved at: ${localPath}\nSHA-256: ${sha256}`,
            payload,
            delivery,
            read: true,
          });
        }
      }
    }

    return {
      nodeName: cfg.nodeName,
      delivered,
      targetAgent: resolvedTargetName,
      threadId: effectiveThreadId,
      ...(deliveryError ? { deliveryError } : {}),
    };
  }

  const federationServer = createFederationServer({
    getConfig: getEffectiveFederationConfig,
    getInfo: async ({ includeQuota = true } = {}) => {
      const cfg = getEffectiveFederationConfig();
      const discoverableCount = Object.values(state.agents).filter((a) => a.discoverable !== false).length;
      let quota;
      if (includeQuota) {
        const liveQ = await ops.getQuotaLive({ fresh: false, includePeers: false });
        quota = sanitizeQuotaForFederation(liveQ);
      }
      return {
        nodeName: cfg.nodeName,
        version: HUB_PKG_VERSION,
        agentCount: discoverableCount,
        totalAgents: Object.keys(state.agents).length,
        ...(includeQuota ? { quota } : {}),
      };
    },
    getDiscoverableAgents: getDiscoverableAgentsSummary,
    getIncomingTransfersDir: () => join(DATA_DIR, 'transfers', 'incoming'),
    onDeliver: handleInboundFederationDeliver,
    onPairPin: handleInboundPairPin,
    onReceiveFile: handleInboundFileReceive,
    onPeerActivity: handleInboundPeerActivity,
    onLog: addLog,
    ...(federationRateLimitMax !== undefined ? { rateLimitMax: federationRateLimitMax } : {}),
    ...(federationAuthRateLimitMax !== undefined ? { authRateLimitMax: federationAuthRateLimitMax } : {}),
    ...(federationRateLimitWindowMs !== undefined ? { rateLimitWindowMs: federationRateLimitWindowMs } : {}),
  });

  let lanDiscoveryResponder = null;

  function getPublicFederationStatus() {
    const cfg = getEffectiveFederationConfig();
    const srv = federationServer.getStatus();
    const { url: advertisedUrl } = getLocalAdvertisedUrl();
    return {
      enabled: cfg.enabled,
      nodeName: cfg.nodeName,
      host: cfg.host,
      configuredPort: cfg.port,
      listening: srv.listening,
      boundHost: srv.host,
      port: srv.port ?? cfg.port,
      url: advertisedUrl,
      tokenMasked: maskToken(cfg.token),
      lastError: srv.lastError,
      pairing: getPairingWindowPublic(),
      peerCount: state.peers.length,
      enabledPeerCount: state.peers.filter((p) => p.enabled !== false).length,
      queuedOutbox: store.countQueuedOutbox(),
    };
  }

  async function startFederation() {
    const cfg = getEffectiveFederationConfig();
    if (!cfg.enabled) {
      closePairingWindow();
      try { lanDiscoveryResponder?.stop(); } catch {}
      lanDiscoveryResponder = null;
      federationServer.stop();
      return { ok: true, enabled: false, listening: false };
    }
    const res = await federationServer.start({ host: cfg.host, port: cfg.port });
    if (res.ok && cfg.discoveryEnabled && !lanDiscoveryResponder) {
      lanDiscoveryResponder = createLanDiscoveryResponder({
        port: cfg.discoveryPort,
        getAnnouncement: () => {
          const cur = getEffectiveFederationConfig();
          const { url, port } = getLocalAdvertisedUrl();
          return {
            nodeName: cur.nodeName,
            url,
            port,
            pairingOpen: Boolean(getActivePairingWindow()),
            version: HUB_PKG_VERSION,
          };
        },
        onLog: addLog,
      });
      lanDiscoveryResponder.start();
    }
    if (res.ok && enableWakeHello && state.peers.some((p) => p.enabled !== false)) {
      Promise.resolve()
        .then(() => announceWakeToPeers({ reason: 'startup', retryFailedMs: 0 }))
        .catch(() => {});
    }
    return res;
  }

  // -------------------------------------------------------------------------
  // Markdown memory FTS5 index (core/memory.mjs — opens lazily on first query)
  // -------------------------------------------------------------------------
  const memoryIndex = createMemoryIndex({
    dataDir: DATA_DIR,
    getAgents: () => Object.values(state.agents),
  });

  // -------------------------------------------------------------------------
  // Managed output-gated watcher subprocesses (core/watcher.mjs)
  // -------------------------------------------------------------------------
  const watcherManager = createWatcherManager({
    onEvent: async (sched, ev) => {
      await handleWatcherEvent(sched, ev);
    },
    onLog: addLog,
  });

  function enrichSchedule(s) {
    const out = { ...s, nextRunAt: computeNextScheduleRun(s) };
    if (s.triggerType === 'watcher') {
      const rt = watcherManager.getStatus(s.id, s.enabled);
      out.watcherState = rt.watcherState;
      out.watcher = rt;
    }
    return out;
  }

  async function handleWatcherEvent(sched, ev) {
    if (!sched || !sched.enabled) return;
    const now = Date.now();
    if (sched.action === 'emit_event') {
      const res = await ops.emitEvent({
        topic: ev.topic,
        title: ev.title,
        message: ev.message,
        from: `watcher:${sched.name}`,
        payload: ev.payload,
        notifyUser: ev.notifyUser,
        sound: ev.sound,
      });
      sched.lastRunAt = now;
      sched.runCount = (Number(sched.runCount) || 0) + 1;
      sched.lastStatus = res?.ok ? 'ok' : 'error';
      sched.lastError = res?.ok ? null : (res?.error || 'emit_event failed');
      if (sched.maxRuns && sched.runCount >= sched.maxRuns) {
        sched.enabled = false;
        addLog(`Watcher "${sched.name}" reached maxRuns (${sched.maxRuns}) and auto-disabled.`);
        watcherManager.stop(sched.id, { remove: false }).catch(() => {});
      }
      store.upsertSchedule(sched, null);
      return;
    }

    await executeSchedule(sched, {
      reason: `watcher:${ev.topic}`,
      eventContext: {
        topic: ev.topic,
        from: `watcher:${sched.name}`,
        title: ev.title,
        message: ev.message,
        payload: ev.payload,
        sound: ev.sound,
      },
    });
    if (!sched.enabled) {
      watcherManager.stop(sched.id, { remove: false }).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  // Scheduler helpers
  // -------------------------------------------------------------------------
  const runningSchedules = new Set();
  const RETRY_DELAYS_MS = (() => {
    const raw = process.env.PERSONAL_HUB_RETRY_DELAYS_MS;
    if (raw) {
      const parsed = raw
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
      if (parsed.length) return parsed;
    }
    return [30000, 60000, 120000];
  })();

  function finalizeScheduleFailure(sched, {
    reason,
    errorMsg,
    result,
    prevLastRunAt,
    prevLastBucket,
    prevRunCount,
    scheduledBucket,
    now,
  }) {
    const isRetryable = reason !== 'manual' && (sched.triggerType === 'once' || sched.triggerType === 'cron');
    if (isRetryable) {
      const nextRetryCount = (Number(sched.retryCount) || 0) + 1;
      const maxAttempts = RETRY_DELAYS_MS.length;
      sched.retryCount = nextRetryCount;
      if (nextRetryCount < maxAttempts) {
        const delayMs = RETRY_DELAYS_MS[nextRetryCount - 1] ?? RETRY_DELAYS_MS[maxAttempts - 1];
        sched.lastRunAt = prevLastRunAt;
        sched.lastBucket = prevLastBucket;
        sched.runCount = prevRunCount;
        sched.lastStatus = 'retrying';
        sched.lastError = errorMsg;
        sched.nextRetryAt = Date.now() + delayMs;
        addLog(`Schedule "${sched.name}" failed (${errorMsg}); scheduling retry ${nextRetryCount}/${maxAttempts - 1} in ${delayMs}ms`);
        return;
      }
      sched.lastRunAt = now;
      if (scheduledBucket) sched.lastBucket = scheduledBucket;
      sched.runCount = prevRunCount + 1;
      sched.nextRetryAt = null;
      sched.lastStatus = 'error';
      sched.lastError = errorMsg;
      if (sched.maxRuns && sched.runCount >= sched.maxRuns) {
        sched.enabled = false;
        addLog(`Schedule "${sched.name}" reached maxRuns (${sched.maxRuns}) after retry exhaustion and auto-disabled.`);
      }
      pushNotification({
        kind: 'schedule_run',
        topic: `schedule.${sched.id}.failed`,
        from: `schedule:${sched.name}`,
        to: 'user',
        title: `Schedule failed after retries: ${sched.name}`,
        subtitle: `${sched.action} (${reason})`,
        message: `Failed after ${nextRetryCount} attempts: ${errorMsg}`,
        delivery: result ?? { ok: false, error: errorMsg },
        read: false,
      });
      return;
    }

    sched.lastRunAt = now;
    if (scheduledBucket) sched.lastBucket = scheduledBucket;
    sched.runCount = prevRunCount + 1;
    sched.nextRetryAt = null;
    sched.lastStatus = 'error';
    sched.lastError = errorMsg;
    if (sched.maxRuns && sched.runCount >= sched.maxRuns) {
      sched.enabled = false;
      addLog(`Schedule "${sched.name}" reached maxRuns (${sched.maxRuns}) and auto-disabled.`);
    }
  }

  async function executeSchedule(sched, { reason = 'timer', eventContext = null, scheduledBucket = null } = {}) {
    if (runningSchedules.has(sched.id)) {
      return { ok: false, error: 'Schedule is already executing' };
    }
    runningSchedules.add(sched.id);
    const now = Date.now();
    const prevLastRunAt = sched.lastRunAt ?? null;
    const prevLastBucket = sched.lastBucket ?? null;
    const prevRunCount = Number(sched.runCount) || 0;
    sched.lastStatus = 'running';
    sched.lastError = null;
    store.upsertSchedule(sched, computeNextScheduleRun(sched));

    try {
      let promptText = String(sched.prompt || '').trim();
      if (eventContext) {
        const ctxBlock = `[Triggered by Event "${eventContext.topic}" from ${eventContext.from}]\nTitle: ${eventContext.title}\nMessage: ${eventContext.message || ''}${eventContext.payload ? '\nPayload: ' + JSON.stringify(eventContext.payload) : ''}`;
        promptText = promptText ? `${promptText}\n\n${ctxBlock}` : ctxBlock;
      }

      let result;
      if (sched.action === 'emit_event') {
        const emitTopic =
          sched.triggerType === 'watcher'
            ? (eventContext?.topic || sched.emitTopic || sched.eventTopic || 'watcher.event')
            : (sched.emitTopic || sched.eventTopic || eventContext?.topic || `schedule.${sched.id}`);
        result = await ops.emitEvent({
          topic: emitTopic,
          title: eventContext?.title || sched.title || sched.name,
          message: eventContext?.message || promptText || sched.title || sched.name,
          from: `schedule:${sched.name}`,
          payload: eventContext?.payload ?? null,
          notifyUser: false,
          sound: eventContext?.sound ?? sched.sound ?? 'Glass',
        });
      } else if (sched.action === 'notify_user') {
        result = await ops.notifyUser({
          from: `schedule:${sched.name}`,
          topic: `schedule.${sched.id}`,
          title: (sched.triggerType === 'watcher' && eventContext?.title) || sched.title || sched.name,
          subtitle: sched.triggerType === 'watcher' ? `Watcher (${reason})` : `Scheduled (${reason})`,
          message: promptText,
          sound: eventContext?.sound ?? sched.sound ?? 'Glass',
        });
      } else if (sched.action === 'wake_agent') {
        const body = `[Personal Hub Scheduled Wake-Up: ${sched.name}]\nTrigger: ${reason}\n\n${promptText}`;
        const parsedPeer = parsePeerTarget(sched.targetAgent);
        if (parsedPeer) {
          const remoteTarget = `${parsedPeer.peer}:${parsedPeer.agent}`;
          const wakeTitle = (sched.triggerType === 'watcher' && eventContext?.title) || sched.title || sched.name;
          const sendRes = await ops.sendToAgent({
            target: remoteTarget,
            from: `schedule:${sched.name}`,
            kind: 'direct',
            topic: `schedule.${sched.id}`,
            title: wakeTitle,
            message: body,
            payload: eventContext?.payload ?? null,
          });
          result = {
            adapter: 'federation',
            federated: true,
            ok: Boolean(sendRes.ok),
            queued: Boolean(sendRes.queued),
            delivered: Boolean(sendRes.delivered),
            deliveryId: sendRes.deliveryId || null,
            peer: sendRes.peer || parsedPeer.peer,
            target: sendRes.target || remoteTarget,
            ...(sendRes.error ? { error: sendRes.error } : {}),
          };
          pushNotification({
            kind: 'schedule_run',
            topic: `schedule.${sched.id}`,
            from: `schedule:${sched.name}`,
            to: remoteTarget,
            title: `Schedule fired: ${sched.name}`,
            subtitle: `${sched.action} (${reason}, remote)`,
            message: result.ok
              ? (result.queued
                  ? `Queued in federation outbox for ${remoteTarget}.`
                  : `Remote agent woken successfully (${remoteTarget}).`)
              : `Failed: ${result.error}`,
            delivery: result,
            read: result.ok,
          });
        } else {
          const target = resolveAgentTarget(sched.targetAgent || sched.conversationId);
          const cid = target?.conversationId || sched.conversationId;
          const rt = resolveRuntimeAdapter(sched.runtime, target);
          if (!rt.ok) {
            result = { ok: false, error: rt.error };
          } else {
            result = cid
              ? await rt.adapter.sendMessage(cid, body, { title: sched.title || sched.name })
              : { ok: false, error: 'No session/conversationId found for target agent' };
            if (result && typeof result === 'object' && !result.adapter) {
              result = { adapter: rt.adapter.name, ...result };
            }
            if (result?.ok) touchAgentActivity(target);

            if (!result.ok && sched.fallbackNewConversation) {
              addLog(`Schedule "${sched.name}" wake failed (${result.error}); falling back to new session`);
              result = await rt.adapter.spawnSession(body, {
                model: sched.model || '',
                title: sched.title || sched.name,
                ...(target?.projectId ? { projectId: target.projectId } : {}),
              });
              if (result && typeof result === 'object' && !result.adapter) {
                result = { adapter: rt.adapter.name, ...result };
              }
              const spawnedId = result.sessionId || result.conversationId;
              if (result.ok && spawnedId) {
                sched.conversationId = spawnedId;
                if (target && !target.unregistered && state.agents[target.name]) {
                  const prevAgent = state.agents[target.name];
                  if (prevAgent.conversationId && prevAgent.conversationId !== spawnedId) {
                    const chain = appendHandoffStretch(prevAgent, spawnedId, {
                      reason: 'wake-fallback',
                      summary: `Schedule "${sched.name}" wake failed; spawned replacement session.`,
                      now,
                    });
                    state.agents[target.name] = {
                      ...prevAgent,
                      conversationId: spawnedId,
                      generation: chain.generation,
                      previousConversationId: chain.previousConversationId,
                      handoffHistory: chain.handoffHistory,
                      stretchStartedAt: chain.stretchStartedAt,
                      status: 'online',
                      lastHeartbeatAt: now,
                    };
                    store.upsertAgent(state.agents[target.name]);
                    addLog(`Synced @${target.name} to fallback session ${spawnedId.slice(0, 8)}… (Gen ${chain.generation})`);
                  }
                }
              }
            }
          }
          pushNotification({
            kind: 'schedule_run',
            topic: `schedule.${sched.id}`,
            from: `schedule:${sched.name}`,
            to: target?.name || cid || 'new-conversation',
            title: `Schedule fired: ${sched.name}`,
            subtitle: `${sched.action} (${reason})`,
            message: result.ok ? 'Agent woken successfully.' : `Failed: ${result.error}`,
            delivery: result,
            read: result.ok,
          });
        }
      } else {
        const body = `[Personal Hub Scheduled Task: ${sched.name}]\nTrigger: ${reason}\n\n${promptText}`;
        const rt = resolveRuntimeAdapter(sched.runtime);
        if (!rt.ok) {
          result = { ok: false, error: rt.error };
        } else {
          result = await rt.adapter.spawnSession(body, {
            model: sched.model || '',
            title: sched.title || sched.name,
          });
          if (result && typeof result === 'object' && !result.adapter) {
            result = { adapter: rt.adapter.name, ...result };
          }
          if (result?.ok) touchAgentActivity(target);
        }
        const spawnedId = result.sessionId || result.conversationId;
        pushNotification({
          kind: 'schedule_run',
          topic: `schedule.${sched.id}`,
          from: `schedule:${sched.name}`,
          to: spawnedId || 'new-conversation',
          title: `Spawned agent: ${sched.name}`,
          subtitle: `new_conversation (${reason})`,
          message: result.ok ? `Session ${spawnedId || 'started'}` : `Failed: ${result.error}`,
          delivery: result,
          read: result.ok,
        });
      }

      let autoDeleted = false;
      if (result.ok) {
        sched.lastRunAt = now;
        sched.runCount = prevRunCount + 1;
        if (scheduledBucket) sched.lastBucket = scheduledBucket;
        sched.retryCount = 0;
        sched.nextRetryAt = null;
        sched.lastStatus = 'ok';
        sched.lastError = null;
        if (sched.maxRuns && sched.runCount >= sched.maxRuns) {
          sched.enabled = false;
          if (shouldAutoDeleteCompletedSchedule(sched)) {
            removeScheduleFromState(sched.id);
            autoDeleted = true;
            addLog(`Schedule "${sched.name}" completed (${sched.runCount}/${sched.maxRuns}) and auto-deleted (history preserved in Inbox).`);
          } else {
            addLog(`Schedule "${sched.name}" reached maxRuns (${sched.maxRuns}) and auto-disabled.`);
          }
        }
      } else {
        finalizeScheduleFailure(sched, {
          reason,
          errorMsg: result.error || 'Execution failed',
          result,
          prevLastRunAt,
          prevLastBucket,
          prevRunCount,
          scheduledBucket,
          now,
        });
      }
      if (!autoDeleted) {
        store.upsertSchedule(sched, computeNextScheduleRun(sched));
      }
      addLog(`Schedule "${sched.name}" executed (${reason}) → ${sched.lastStatus}${autoDeleted ? ' (auto-deleted)' : ''}`);
      return autoDeleted ? { ...result, autoDeleted: true } : result;
    } catch (err) {
      const errorMsg = String(err?.message || err);
      finalizeScheduleFailure(sched, {
        reason,
        errorMsg,
        result: { ok: false, error: errorMsg },
        prevLastRunAt,
        prevLastBucket,
        prevRunCount,
        scheduledBucket,
        now,
      });
      store.upsertSchedule(sched, computeNextScheduleRun(sched));
      addLog(`Schedule "${sched.name}" error: ${errorMsg}`);
      return { ok: false, error: errorMsg };
    } finally {
      runningSchedules.delete(sched.id);
    }
  }

  let tickInFlight = null;
  async function schedulerTick({ nowMs: nowMsOverride } = {}) {
    if (tickInFlight) return tickInFlight;
    tickInFlight = (async () => {
      const nowMs = Number.isFinite(Number(nowMsOverride)) ? Number(nowMsOverride) : Date.now();
      const now = new Date(nowMs);
      if (lastTickWallMs !== null && (nowMs - lastTickWallMs) > effectiveWakeJumpThresholdMs) {
        const gapSec = Math.round((nowMs - lastTickWallMs) / 1000);
        addLog(`System wake detected (${gapSec}s clock jump); pinging paired peers for outbox flush`);
        Promise.resolve()
          .then(() => announceWakeToPeers({ reason: 'wake', retryFailedMs: 5000 }))
          .catch(() => {});
      }
      lastTickWallMs = nowMs;

      const dueTasks = [];
      for (const s of [...state.schedules]) {
        if (runningSchedules.has(s.id)) continue;
        if (isScheduleExpired(s, nowMs)) {
          expireSchedule(s, { reason: 'tick' });
          continue;
        }
        if (!s.enabled) continue;
        if (s.maxRuns && s.runCount >= s.maxRuns) {
          s.enabled = false;
          store.upsertSchedule(s, null);
          continue;
        }
        const isRetrying = s.lastStatus === 'retrying' && s.nextRetryAt != null;
        if (isRetrying && nowMs < Number(s.nextRetryAt)) {
          continue;
        }

        if (s.triggerType === 'once') {
          const targetMs = Date.parse(s.runAt);
          if (Number.isNaN(targetMs)) continue;
          const due = nowMs >= targetMs && (isRetrying || s.catchUp !== false || (nowMs - targetMs) <= 120000);
          if (due && !s.lastRunAt) {
            dueTasks.push(() => executeSchedule(s, { reason: isRetrying ? 'once-retry' : 'once' }).catch(() => {}));
          }
        } else if (s.triggerType === 'cron') {
          try {
            const tz = s.timezone || DEFAULT_TZ;
            const z = getZonedParts(now, tz);
            if (s.lastBucket === z.bucket) continue;
            const parsed = parseCron(s.cron);
            if (matchesCron(parsed, now, tz)) {
              dueTasks.push(() => executeSchedule(s, { reason: `cron:${s.cron}`, scheduledBucket: z.bucket }).catch(() => {}));
            } else if (s.catchUp !== false || isRetrying) {
              const baselineMs = Math.max(
                Number(s.lastRunAt) || 0,
                Number(s.enabledAt) || 0,
                Number(s.createdAt) || 0
              );
              if (baselineMs > 0 && baselineMs < nowMs) {
                const nextAfterBaseline = computeNextCronRun(s.cron, tz, baselineMs);
                if (nextAfterBaseline !== null && nextAfterBaseline <= nowMs) {
                  const missedBucket = getZonedParts(new Date(nextAfterBaseline), tz).bucket;
                  if (s.lastBucket !== missedBucket) {
                    dueTasks.push(() => executeSchedule(s, { reason: `cron-catchup:${s.cron}`, scheduledBucket: z.bucket }).catch(() => {}));
                  }
                }
              }
            }
          } catch (e) {
            s.lastStatus = 'error';
            s.lastError = e.message;
            store.upsertSchedule(s, null);
          }
        }
      }
      if (dueTasks.length) {
        await runWithConcurrency(dueTasks, BOUNDED_CONCURRENCY, (task) => task());
      }
      if (!hubStopped && store.countQueuedOutbox() > 0) {
        await flushOutbox({ force: false, nowMs }).catch((e) =>
          addLog(`Federation outbox retry tick error: ${e?.message || e}`)
        );
      }
    })().finally(() => {
      tickInFlight = null;
    });
    return tickInFlight;
  }

  // -------------------------------------------------------------------------
  // Core Hub Operations
  // -------------------------------------------------------------------------
  let ipcServerRef = null;
  let tickTimerRef = null;
  let initialTickTimerRef = null;
  let cleanupRegistered = false;

  function getCapabilities() {
    const archiveSession =
      typeof activeAdapter.canArchiveSession === 'function'
        ? Boolean(activeAdapter.canArchiveSession())
        : typeof activeAdapter.archiveSession === 'function';
    const renameSession =
      typeof activeAdapter.canRenameSession === 'function'
        ? Boolean(activeAdapter.canRenameSession())
        : typeof activeAdapter.renameSession === 'function';
    return { archiveSession, renameSession };
  }

  const ops = {
    status() {
      const agents = enrichAllAgents();
      const activeSchedules = state.schedules.filter((s) => s.enabled).length;
      const unreadNotifications = state.notifications.filter((n) => !n.read).length;
      const inboxItems = state.notifications.filter(
        (n) => n.kind === 'user_notification' || n.kind === 'agent_message'
      );
      const unreadInbox = inboxItems.filter((n) => n.kind === 'user_notification' && !n.read).length;
      const needsReply = inboxItems.filter(isNeedsUserReply).length;
      return {
        ok: true,
        running: true,
        storage: store.storage,
        storagePath: store.dbPath,
        adapter: activeAdapter.name,
        availableRuntimes: adapterRegistry.listRuntimes(),
        capabilities: getCapabilities(),
        bootId: BOOT_ID,
        pid: process.pid,
        startedAt: STARTED_AT,
        uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
        dataDir: DATA_DIR,
        socketPath: SOCK_PATH,
        timezone: DEFAULT_TZ,
        federation: getPublicFederationStatus(),
        quota: ops.getQuota(),
        peers: state.peers.map(sanitizePeerPublic),
        counts: {
          agents: agents.length,
          onlineAgents: agents.filter((a) => a.effectiveStatus === 'online' || a.effectiveStatus === 'idle' || a.effectiveStatus === 'busy').length,
          schedules: state.schedules.length,
          activeSchedules,
          watchers: state.schedules.filter((s) => s.triggerType === 'watcher').length,
          runningWatchers: watcherManager.getRunningCount(),
          peers: state.peers.length,
          outboxQueued: store.countQueuedOutbox(),
          notifications: state.notifications.length,
          unreadNotifications,
          inboxMessages: inboxItems.length,
          unreadInbox,
          needsReply,
        },
      };
    },

    getQuota() {
      if (typeof activeAdapter.getQuota === 'function') {
        try {
          return activeAdapter.getQuota({ dataDir: DATA_DIR });
        } catch (err) {
          return {
            ok: true,
            supported: false,
            source: activeAdapter.name,
            updatedAt: null,
            stale: false,
            canRefresh: false,
            planTier: null,
            accountHint: null,
            buckets: [],
            reason: String(err?.message || err),
          };
        }
      }
      return {
        ok: true,
        supported: false,
        source: activeAdapter.name,
        updatedAt: null,
        stale: false,
        canRefresh: false,
        planTier: null,
        accountHint: null,
        buckets: [],
      };
    },

    async getQuotaLive(params = {}) {
      const force = parseBool(params?.fresh ?? params?.refreshQuota ?? params?.force, false);
      const includePeers = parseBool(params?.includePeers, false);
      let localQuota;
      if (typeof activeAdapter.fetchLiveQuota === 'function') {
        try {
          localQuota = await activeAdapter.fetchLiveQuota({ dataDir: DATA_DIR, force });
        } catch {
          localQuota = ops.getQuota();
        }
      } else {
        localQuota = ops.getQuota();
      }
      const cfg = getEffectiveFederationConfig();
      if (!includePeers) {
        return { ...localQuota, nodeName: cfg.nodeName };
      }

      const enabledPeers = state.peers.filter((p) => p.enabled !== false);
      const peersToRefresh = force
        ? enabledPeers
        : enabledPeers.filter((p) => !p.quota);
      if (peersToRefresh.length > 0) {
        await runWithConcurrency(peersToRefresh, BOUNDED_CONCURRENCY, async (peer) => {
          const info = await fetchPeerInfo(peer, { timeoutMs: 5000, fromNode: cfg.nodeName });
          const now = Date.now();
          if (info.ok && info.data?.ok !== false) {
            applyPeerInfoUpdate(peer, info.data, now);
            triggerPeerOutboxFlushAsync(peer.name);
          } else {
            peer.lastError = info.error || 'Unreachable';
            peer.updatedAt = now;
            store.upsertPeer(peer);
          }
        });
      }

      const peerQuotas = state.peers.map((p) => {
        const pub = sanitizePeerPublic(p);
        return {
          name: pub.name,
          remoteNodeName: pub.remoteNodeName,
          enabled: pub.enabled,
          lastSeenAt: pub.lastSeenAt,
          lastError: pub.lastError,
          quota: pub.quota,
        };
      });
      return {
        ...localQuota,
        nodeName: cfg.nodeName,
        peers: peerQuotas,
      };
    },

    async getStatusLive(params = {}) {
      const quota = await ops.getQuotaLive({
        fresh: params?.fresh ?? params?.refreshQuota ?? params?.force,
        includePeers: false,
      });
      return {
        ...ops.status(),
        quota,
      };
    },

    async refreshQuota() {
      if (typeof activeAdapter.refreshQuota !== 'function') {
        return { ok: false, error: `Adapter "${activeAdapter.name}" does not support quota refresh` };
      }
      try {
        const res = await activeAdapter.refreshQuota({ dataDir: DATA_DIR });
        if (res?.ok && res?.supported) {
          addLog(`Quota refreshed (${res.planTier || activeAdapter.name}, ${res.buckets?.length || 0} bucket(s))`);
        }
        return res;
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    },

    getState() {
      if (typeof activeAdapter.fetchLiveQuota === 'function') {
        activeAdapter.fetchLiveQuota({ dataDir: DATA_DIR }).catch(() => {});
      }
      const inboxAll = state.notifications.filter((n) => isInboxKind(n.kind));
      const protectedInbox = inboxAll.filter(isProtectedInboxItem);
      const readInbox = inboxAll.filter((n) => !isProtectedInboxItem(n));
      const visibleInbox = protectedInbox.concat(readInbox.slice(0, Math.max(0, 200 - protectedInbox.length)));
      const visibleOps = state.notifications.filter((n) => !isInboxKind(n.kind)).slice(0, 100);
      const visibleNotifs = visibleInbox.concat(visibleOps).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return {
        ...ops.status(),
        quota: ops.getQuota(),
        agents: enrichAllAgents()
          .sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0)),
        schedules: state.schedules.map(enrichSchedule),
        peers: state.peers.map(sanitizePeerPublic),
        notifications: visibleNotifs,
        logs: state.logs.slice(0, 60),
      };
    },

    registerAgent(params = {}) {
      const explicitId = String(params.conversationId || params.sessionId || '').trim();
      const rawName = String(params.name || '').trim();
      if (!rawName && !explicitId) {
        return { ok: false, error: 'name or conversationId (or sessionId) is required' };
      }
      const name = slugify(rawName || `agent-${explicitId.slice(0, 8)}`);
      if (!name) return { ok: false, error: 'Valid agent name is required' };

      const now = Date.now();
      const prev = state.agents[name] || {};

      let conversationId = explicitId || prev.conversationId || '';
      let generatedSessionId = false;
      if (!conversationId) {
        conversationId = `standalone-${name}`;
        generatedSessionId = true;
      }

      const inferredChief = name === 'chief-of-staff' || slugify(params.role) === 'chief-of-staff';
      let agentType = prev.agentType || (inferredChief ? 'chief-of-staff' : 'lead');
      if (params.agentType !== undefined && String(params.agentType).trim() !== '') {
        const candidate = String(params.agentType).trim().toLowerCase();
        if (!VALID_AGENT_TYPES.has(candidate)) {
          return { ok: false, error: 'agentType must be "chief-of-staff", "lead", or "worker"' };
        }
        agentType = candidate;
      }

      const reportsTo = params.reportsTo !== undefined
        ? String(params.reportsTo).trim().replace(/^@+/, '')
        : (prev.reportsTo || '');

      if (agentType === 'chief-of-staff' && reportsTo) {
        return {
          ok: false,
          error: 'chief-of-staff operates at the top level and cannot set reportsTo (maximum depth: 4, e.g. chief-of-staff -> lead -> worker -> helper-worker)',
        };
      }
      if (reportsTo) {
        const rLow = reportsTo.toLowerCase();
        const rSlug = slugify(reportsTo);
        if (rSlug === name || rLow === name || rLow === conversationId.toLowerCase()) {
          return { ok: false, error: `Agent "${name}" cannot report to itself` };
        }
        const manager = resolveAgentTarget(reportsTo);
        if (manager && !manager.unregistered) {
          if (manager.name === name) {
            return { ok: false, error: `Agent "${name}" cannot report to itself` };
          }
          const managerType = manager.agentType || 'lead';
          if (agentType === 'lead' && managerType !== 'chief-of-staff') {
            return {
              ok: false,
              error: `lead agent "${name}" may only report to chief-of-staff (not ${managerType} "${manager.name}")`,
            };
          }
          if (agentType === 'worker' && managerType !== 'chief-of-staff' && managerType !== 'lead' && managerType !== 'worker') {
            return {
              ok: false,
              error: `worker agent "${name}" cannot report to ${managerType} ("${manager.name}")`,
            };
          }
        }

        // Cycle detection + maximum reporting depth check (max 4 nodes / 3 hops)
        const visited = new Set([name]);
        let ancestors = 0;
        let cursor = reportsTo;
        while (cursor) {
          const cSlug = slugify(cursor);
          if (cSlug === name || cursor.toLowerCase() === name) {
            return {
              ok: false,
              error: `Reporting cycle detected: "${name}" cannot report to "${reportsTo}"`,
            };
          }
          const anc = resolveAgentTarget(cursor);
          if (!anc || anc.unregistered) {
            ancestors += 1;
            break;
          }
          if (visited.has(anc.name)) {
            return {
              ok: false,
              error: `Reporting cycle detected: "${name}" cannot report to "${reportsTo}" (cycle through "@${anc.name}")`,
            };
          }
          visited.add(anc.name);
          ancestors += 1;
          cursor = String(anc.reportsTo || '').trim().replace(/^@+/, '');
        }

        const directReportsMap = buildDirectReportsMap(Object.values(state.agents));
        const computeSubtreeDepth = (nodeName, seen = new Set([nodeName])) => {
          if (!state.agents[nodeName]) return 0;
          const children = directReportsMap.get(nodeName) || [];
          let maxChild = 0;
          for (const child of children) {
            if (seen.has(child)) continue;
            const nextSeen = new Set(seen);
            nextSeen.add(child);
            const d = 1 + computeSubtreeDepth(child, nextSeen);
            if (d > maxChild) maxChild = d;
          }
          return maxChild;
        };
        const descendants = state.agents[name] ? computeSubtreeDepth(name) : 0;
        const totalDepth = ancestors + 1 + descendants;
        if (totalDepth > MAX_REPORTING_DEPTH) {
          return {
            ok: false,
            error: `Reporting chain for "${name}" exceeds maximum depth of ${MAX_REPORTING_DEPTH} (depth ${totalDepth}; max e.g. chief-of-staff -> lead -> worker -> helper-worker)`,
          };
        }
      }

      const rawRuntime = params.runtime !== undefined ? params.runtime : params.adapter;
      const runtime = rawRuntime !== undefined
        ? normalizeRuntimeName(rawRuntime)
        : (prev.runtime || '');

      const capabilities = params.capabilities !== undefined
        ? normalizeList(params.capabilities)
        : (prev.capabilities || []);
      const workspace = String(params.workspace ?? prev.workspace ?? '').trim();
      const explicitProjectId = params.projectId !== undefined ? String(params.projectId).trim() : undefined;
      const explicitlyClearedProjectId = Boolean(prev.projectId) && explicitProjectId === '';
      let projectId = explicitProjectId !== undefined ? explicitProjectId : (prev.projectId || '');
      if (!projectId && workspace && !explicitlyClearedProjectId) {
        projectId = inferProjectIdForWorkspace(workspace);
      }
      const discoverable = parseBool(
        params.discoverable,
        prev.discoverable !== undefined ? Boolean(prev.discoverable) : true
      );

      const requestedHomeDir = params.homeDir !== undefined ? normalizeWorkspacePath(params.homeDir) : '';
      let homeDir = requestedHomeDir || prev.homeDir || '';
      if (!homeDir && (agentType === 'chief-of-staff' || agentType === 'lead')) {
        homeDir = join(DATA_DIR, 'agents', name);
      }
      if (homeDir) {
        const rel = relative(DATA_DIR, homeDir);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
          try {
            mkdirSync(homeDir, { recursive: true, mode: 0o700 });
            chmodSync(homeDir, 0o700);
          } catch {}
        }
      }

      let generation = Number(prev.generation) || 1;
      let previousConversationId = prev.previousConversationId || '';
      let handoffHistory = Array.isArray(prev.handoffHistory) ? prev.handoffHistory : [];
      let stretchStartedAt = prev.stretchStartedAt || prev.registeredAt || now;
      if (prev.conversationId && prev.conversationId !== conversationId) {
        const chain = appendHandoffStretch(prev, conversationId, {
          reason: params.reason || 'register-rebind',
          summary: params.summary || '',
          now,
        });
        generation = chain.generation;
        previousConversationId = chain.previousConversationId;
        handoffHistory = chain.handoffHistory;
        stretchStartedAt = chain.stretchStartedAt;
      }

      const defaultRoleByType =
        agentType === 'chief-of-staff' ? 'Chief of Staff' : (agentType === 'worker' ? 'Worker' : 'Domain Lead');

      let ttlMinutes = Number(prev.ttlMinutes) > 0 ? Number(prev.ttlMinutes) : DEFAULT_AGENT_TTL_MINUTES;
      if (params.ttlMinutes !== undefined && params.ttlMinutes !== null && params.ttlMinutes !== '') {
        const parsedTtl = Number(params.ttlMinutes);
        if (!Number.isFinite(parsedTtl) || parsedTtl < 1) {
          return {
            ok: false,
            statusCode: 400,
            error: 'ttlMinutes must be a positive number (>= 1)',
          };
        }
        ttlMinutes = parsedTtl;
      }

      const agent = {
        name,
        displayName: rawName || prev.displayName || name,
        conversationId,
        agentType,
        reportsTo,
        runtime,
        homeDir,
        capabilities,
        projectId,
        discoverable,
        generation,
        previousConversationId,
        handoffHistory,
        stretchStartedAt,
        role: String(params.role ?? prev.role ?? defaultRoleByType).trim(),
        description: String(params.description ?? prev.description ?? '').trim(),
        tags: params.tags !== undefined ? normalizeList(params.tags) : (prev.tags || []),
        subscriptions: params.subscriptions !== undefined ? normalizeList(params.subscriptions) : (prev.subscriptions || []),
        workspace,
        status: String(params.status || prev.status || 'online').trim().toLowerCase(),
        ttlMinutes,
        metadata: params.metadata !== undefined ? params.metadata : (prev.metadata || {}),
        registeredAt: prev.registeredAt || now,
        lastHeartbeatAt: now,
      };
      state.agents[name] = agent;
      store.upsertAgent(agent);
      if (projectId && workspace) {
        backfillWorkspaceProjectIds(workspace, projectId, { excludeName: name });
      } else if (!projectId && !explicitlyClearedProjectId && !generatedSessionId && conversationId) {
        const rt = resolveRuntimeAdapter(runtime, agent);
        const targetAdapter = rt.ok ? rt.adapter : activeAdapter;
        if (typeof targetAdapter?.getConversationProjectId === 'function') {
          const expectedConvId = conversationId;
          Promise.resolve()
            .then(() => targetAdapter.getConversationProjectId(expectedConvId))
            .then((resolvedPid) => {
              const pid = String(resolvedPid || '').trim();
              const cur = state.agents[name];
              if (!pid || !cur || cur.conversationId !== expectedConvId || String(cur.projectId || '').trim()) return;
              cur.projectId = pid;
              store.upsertAgent(cur);
              if (cur.workspace) backfillWorkspaceProjectIds(cur.workspace, pid, { excludeName: name });
            })
            .catch(() => {});
        }
      }
      addLog(`Agent registered/heartbeat: "${name}" (${conversationId.slice(0, 8)}…) [${agent.agentType}/${agent.status}]`);
      return {
        ok: true,
        agent: enrichAgent(agent),
        ...(generatedSessionId ? { generatedSessionId: true } : {}),
      };
    },

    async spawnSession(params = {}) {
      const prompt = String(params.prompt || params.message || '').trim();
      if (!prompt) return { ok: false, error: 'prompt is required' };
      const title = String(params.title || '').trim();
      const model = String(params.model || '').trim();
      const profile = String(params.profile || '').trim();
      const from = resolveCallerFrom(params);
      const regObj = typeof params.registerAs === 'object' && params.registerAs && !Array.isArray(params.registerAs)
        ? params.registerAs
        : null;
      const regRuntime = regObj ? (regObj.runtime ?? regObj.adapter) : undefined;
      const explicitRuntime = params.runtime ?? params.adapter ?? regRuntime;
      const rt = resolveRuntimeAdapter(explicitRuntime);
      if (!rt.ok) return { ok: false, statusCode: rt.statusCode || 400, error: rt.error };
      const chosenAdapter = rt.adapter;

      const explicitProjectId = params.projectId !== undefined ? String(params.projectId).trim() : undefined;
      const regProjectId = regObj ? String(regObj.projectId || '').trim() : '';
      const regWorkspace = regObj ? String(regObj.workspace || '').trim() : '';
      let projectId = explicitProjectId !== undefined ? explicitProjectId : regProjectId;
      if (!projectId && explicitProjectId === undefined && regWorkspace) {
        projectId = inferProjectIdForWorkspace(regWorkspace);
      }
      if (!projectId && explicitProjectId === undefined && from && from !== 'personal-hub') {
        const caller = resolveAgentTarget(from);
        if (caller && !caller.unregistered && caller.projectId) {
          projectId = String(caller.projectId).trim();
        }
      }

      const spawnOpts = { model, title, profile };
      if (explicitProjectId !== undefined) {
        spawnOpts.projectId = explicitProjectId;
      } else if (projectId) {
        spawnOpts.projectId = projectId;
      }
      const res = await chosenAdapter.spawnSession(prompt, spawnOpts);
      const sessionId = res.sessionId || res.conversationId || null;
      const effectiveProjectId = projectId || String(res.projectId || '').trim();

      let registeredAgent = null;
      let registrationError = null;
      if (res.ok && params.registerAs !== undefined && params.registerAs !== null && params.registerAs !== '') {
        let regSpec = null;
        if (typeof params.registerAs === 'string') {
          const trimmedName = params.registerAs.trim();
          if (trimmedName) {
            regSpec = { name: trimmedName };
          } else {
            registrationError = 'registerAs must be an object (e.g. { name, agentType }) or non-empty agent name string';
          }
        } else if (typeof params.registerAs === 'object' && !Array.isArray(params.registerAs)) {
          regSpec = params.registerAs;
        } else {
          registrationError = 'registerAs must be an object (e.g. { name, agentType }) or non-empty agent name string';
        }

        if (regSpec) {
          if (!sessionId) {
            registrationError =
              'Adapter spawn succeeded but returned no parseable sessionId on stdout (expected JSON {"sessionId":"..."}, a UUID, or a single token <= 128 chars); skipped registerAs.';
          } else {
            const regRes = ops.registerAgent({
              ...regSpec,
              ...(effectiveProjectId && regSpec.projectId === undefined ? { projectId: effectiveProjectId } : {}),
              ...(explicitRuntime !== undefined && String(explicitRuntime).trim() !== '' && regSpec.runtime === undefined && regSpec.adapter === undefined
                ? { runtime: chosenAdapter.name }
                : {}),
              conversationId: sessionId,
              sessionId,
            });
            if (regRes.ok) {
              registeredAgent = regRes.agent;
            } else {
              registrationError = regRes.error || 'Pre-registration failed';
            }
          }
        }
      }

      pushNotification({
        kind: 'agent_spawn',
        topic: 'agent.spawn',
        from,
        to: registeredAgent?.name || sessionId || 'new-session',
        title: title || (registeredAgent ? `Spawned @${registeredAgent.name}` : 'Spawned standalone session'),
        subtitle: `${chosenAdapter.name}${sessionId ? ` → ${sessionId.slice(0, 8)}…` : ''}`,
        message: res.ok
          ? (prompt.length > 400 ? `${prompt.slice(0, 397)}…` : prompt)
          : `Failed: ${res.error || 'spawn failed'}`,
        payload: {
          adapter: chosenAdapter.name,
          runtime: chosenAdapter.name,
          sessionId,
          model,
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          ...(res.transport ? { transport: res.transport } : {}),
          ...(registeredAgent ? { registeredAgent: registeredAgent.name } : {}),
          ...(registrationError ? { registrationError } : {}),
        },
        delivery: { adapter: chosenAdapter.name, ...res },
        read: true,
      });

      addLog(
        `Session spawn [${chosenAdapter.name}] by ${from}: ${
          res.ok ? `OK (${sessionId ? sessionId.slice(0, 8) + '…' : 'no-id'})` : `FAILED (${res.error})`
        }${registeredAgent ? ` [registered:${registeredAgent.name}]` : ''}`
      );

      return {
        ok: Boolean(res.ok),
        sessionId,
        conversationId: sessionId,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(res.transport ? { transport: res.transport } : {}),
        adapter: chosenAdapter.name,
        runtime: chosenAdapter.name,
        registeredAgent,
        ...(registrationError ? { registrationError } : {}),
        output: res.output ?? null,
        ...(res.error ? { error: res.error } : {}),
      };
    },

    handoffAgent(params = {}) {
      const rawName = String(params.name || '').trim().replace(/^@+/, '');
      const slug = slugify(rawName);
      if (!slug) return { ok: false, error: 'name is required' };
      const prev = state.agents[slug];
      if (!prev) return { ok: false, error: `Agent "${rawName}" not found in registry` };

      const newConversationId = String(params.newConversationId || params.newSessionId || '').trim();
      if (!newConversationId) return { ok: false, error: 'newConversationId (or newSessionId) is required' };
      if (newConversationId.toLowerCase() === String(prev.conversationId || '').trim().toLowerCase()) {
        return { ok: false, error: 'newConversationId must differ from current conversationId' };
      }

      const oldConversationIdParam = String(params.oldConversationId || params.oldSessionId || '').trim();
      if (
        oldConversationIdParam &&
        oldConversationIdParam.toLowerCase() !== String(prev.conversationId || '').trim().toLowerCase()
      ) {
        return {
          ok: false,
          error: `oldConversationId mismatch: expected "${prev.conversationId}", got "${oldConversationIdParam}"`,
        };
      }

      const now = Date.now();
      const oldId = prev.conversationId;
      const reason = String(params.reason || 'handoff').trim();
      const summary = String(params.summary || '').trim();
      const migrateSchedules = parseBool(params.migrateSchedules, true);
      const chain = appendHandoffStretch(prev, newConversationId, { reason, summary, now });

      const updated = {
        ...prev,
        conversationId: newConversationId,
        generation: chain.generation,
        previousConversationId: chain.previousConversationId,
        handoffHistory: chain.handoffHistory,
        stretchStartedAt: chain.stretchStartedAt,
        lastHeartbeatAt: now,
        status: 'online',
      };
      state.agents[slug] = updated;
      store.upsertAgent(updated);

      const migratedSchedules = [];
      const migratedScheduleObjs = [];
      if (migrateSchedules) {
        for (const s of state.schedules) {
          const matchesConv = Boolean(oldId && s.conversationId === oldId);
          const matchesTarget = Boolean(s.targetAgent && !parsePeerTarget(s.targetAgent) && slugify(s.targetAgent) === slug);
          if (!matchesConv && !matchesTarget) continue;
          s.conversationId = newConversationId;
          let promptUpdated = false;
          if (typeof s.prompt === 'string' && oldId && s.prompt.includes(oldId)) {
            s.prompt = s.prompt.split(oldId).join(newConversationId);
            promptUpdated = true;
          }
          migratedSchedules.push({ id: s.id, name: s.name, promptUpdated });
          migratedScheduleObjs.push(s);
        }
      }
      if (migratedScheduleObjs.length) {
        store.syncSchedulesBatch(migratedScheduleObjs);
      }

      pushNotification({
        kind: 'event',
        topic: 'agent.handoff',
        from: slug,
        to: newConversationId,
        title: `Handoff: @${slug} (Gen ${chain.entry.generation} → ${chain.generation})`,
        subtitle: `${oldId.slice(0, 8)}… → ${newConversationId.slice(0, 8)}… (${reason})`,
        message: summary || `Atomic handoff completed for @${slug}. Migrated ${migratedSchedules.length} schedule(s).`,
        payload: {
          name: slug,
          generation: chain.generation,
          oldConversationId: oldId,
          newConversationId,
          reason,
          migratedSchedules: migratedSchedules.map((m) => m.id),
        },
        read: false,
      });
      addLog(`Agent handoff: "${slug}" Gen ${chain.entry.generation}→${chain.generation} (${oldId.slice(0, 8)}… → ${newConversationId.slice(0, 8)}…, ${migratedSchedules.length} schedule(s) migrated)`);
      store.checkpoint();
      return {
        ok: true,
        agent: enrichAgent(updated),
        handoff: chain.entry,
        migratedSchedules,
        sessionId: newConversationId,
        conversationId: newConversationId,
      };
    },

    async archiveSession(params = {}) {
      const rawTarget = String(params.target || params.name || params.sessionId || params.conversationId || '').trim();
      if (!rawTarget) {
        return { ok: false, statusCode: 400, error: 'target, sessionId, or conversationId is required' };
      }
      const resolved = resolveAgentTarget(rawTarget);
      const sessionId = String(resolved?.conversationId || rawTarget).trim();
      const agentName = resolved && !resolved.unregistered ? resolved.name : '';
      const archived = parseBool(params.archived, true);
      const unregister = parseBool(params.unregister, false);
      const from = resolveCallerFrom(params);

      const rt = resolveRuntimeAdapter(params.runtime ?? params.adapter, resolved);
      if (!rt.ok) return { ok: false, statusCode: rt.statusCode || 400, error: rt.error };
      const chosenAdapter = rt.adapter;

      if (typeof chosenAdapter.archiveSession !== 'function') {
        return {
          ok: false,
          unsupported: true,
          error: `Adapter "${chosenAdapter.name}" does not support session archiving`,
        };
      }

      const res = await chosenAdapter.archiveSession(sessionId, { archived });
      let unregistered = '';
      let removedSchedules = [];
      if (res?.ok && unregister && agentName && state.agents[agentName]) {
        const unregAgent = state.agents[agentName];
        delete state.agents[agentName];
        unregistered = agentName;
        if (parseBool(params.cleanupSchedules, true)) {
          removedSchedules = await cleanupSchedulesForAgent(unregAgent, { from });
        }
      }

      const verb = archived ? 'Archived' : 'Unarchived';
      pushNotification({
        kind: 'agent_archive',
        topic: archived ? 'agent.archived' : 'agent.unarchived',
        from,
        to: agentName || sessionId,
        title: `${verb} ${agentName ? `@${agentName}` : sessionId.slice(0, 8) + '…'}`,
        subtitle: `${chosenAdapter.name}${unregistered ? ' · unregistered' : ''}`,
        message: res?.ok
          ? `${verb} session ${sessionId}${unregistered ? ` and unregistered @${unregistered}` : ''}.`
          : `Failed: ${res?.error || 'archive failed'}`,
        payload: {
          adapter: chosenAdapter.name,
          runtime: chosenAdapter.name,
          sessionId,
          archived,
          ...(agentName ? { agent: agentName } : {}),
          ...(unregistered ? { unregistered } : {}),
        },
        delivery: { adapter: chosenAdapter.name, ...res },
        read: true,
      });

      addLog(
        `Session ${archived ? 'archive' : 'unarchive'} [${chosenAdapter.name}] ${agentName || sessionId.slice(0, 8) + '…'}: ${
          res?.ok ? 'OK' : `FAILED (${res?.error || 'error'})`
        }${unregistered ? ` [unregistered:${unregistered}]` : ''}`
      );
      if (unregistered) store.deleteAgent(unregistered);

      return {
        ok: Boolean(res?.ok),
        sessionId,
        conversationId: sessionId,
        archived,
        adapter: chosenAdapter.name,
        runtime: chosenAdapter.name,
        ...(agentName ? { agent: agentName } : {}),
        ...(unregistered ? { unregistered, removedSchedules } : {}),
        ...(res?.noop ? { noop: true } : {}),
        ...(res?.unsupported ? { unsupported: true } : {}),
        ...(res?.error ? { error: res.error } : {}),
      };
    },

    async renameSession(params = {}) {
      const rawTarget = String(params.target || params.name || params.sessionId || params.conversationId || '').trim();
      if (!rawTarget) {
        return { ok: false, statusCode: 400, error: 'target, sessionId, or conversationId is required' };
      }
      const title = String(params.title ?? '').trim();
      if (!title) {
        return { ok: false, statusCode: 400, error: 'title is required' };
      }
      const resolved = resolveAgentTarget(rawTarget);
      const sessionId = String(resolved?.conversationId || rawTarget).trim();
      const agentName = resolved && !resolved.unregistered ? resolved.name : '';
      const from = String(params.from || 'personal-hub').trim();

      const rt = resolveRuntimeAdapter(params.runtime ?? params.adapter, resolved);
      if (!rt.ok) return { ok: false, statusCode: rt.statusCode || 400, error: rt.error };
      const chosenAdapter = rt.adapter;

      if (typeof chosenAdapter.renameSession !== 'function') {
        return {
          ok: false,
          unsupported: true,
          error: `Adapter "${chosenAdapter.name}" does not support session renaming`,
        };
      }

      const res = await chosenAdapter.renameSession(sessionId, title);
      pushNotification({
        kind: 'agent_rename',
        topic: 'agent.renamed',
        from,
        to: agentName || sessionId,
        title: `Renamed ${agentName ? `@${agentName}` : sessionId.slice(0, 8) + '…'}`,
        subtitle: `${chosenAdapter.name} → ${title}`,
        message: res?.ok
          ? `Renamed session ${sessionId} to "${title}".`
          : `Failed: ${res?.error || 'rename failed'}`,
        payload: {
          adapter: chosenAdapter.name,
          runtime: chosenAdapter.name,
          sessionId,
          title,
          ...(agentName ? { agent: agentName } : {}),
        },
        delivery: { adapter: chosenAdapter.name, ...res },
        read: true,
      });

      addLog(
        `Session rename [${chosenAdapter.name}] ${agentName || sessionId.slice(0, 8) + '…'} → "${title}": ${
          res?.ok ? 'OK' : `FAILED (${res?.error || 'error'})`
        }`
      );

      return {
        ok: Boolean(res?.ok),
        sessionId,
        conversationId: sessionId,
        title,
        adapter: chosenAdapter.name,
        runtime: chosenAdapter.name,
        ...(agentName ? { agent: agentName } : {}),
        ...(res?.noop ? { noop: true } : {}),
        ...(res?.unsupported ? { unsupported: true } : {}),
        ...(res?.conversation ? { conversation: res.conversation } : {}),
        ...(res?.error ? { error: res.error } : {}),
      };
    },

    async unregisterAgent(params = {}) {
      const target = String(params.name || params.conversationId || params.sessionId || '').trim();
      if (!target) return { ok: false, error: 'name or conversationId/sessionId is required' };
      const found = resolveAgentTarget(target);
      if (!found || found.unregistered) return { ok: false, error: `Agent "${target}" not found` };
      const sessionId = String(found.conversationId || '').trim();
      const agentRuntime = found.runtime || '';
      const cleanupSchedules = parseBool(params.cleanupSchedules, true);
      delete state.agents[found.name];
      store.deleteAgent(found.name);
      addLog(`Agent unregistered: "${found.name}"`);
      const resolvedFrom = resolveCallerFrom(params);
      const removedSchedules = cleanupSchedules
        ? await cleanupSchedulesForAgent(found, { from: resolvedFrom })
        : [];

      if (parseBool(params.archive, false) && sessionId) {
        const archRes = await ops.archiveSession({
          sessionId,
          archived: true,
          unregister: false,
          runtime: params.runtime ?? params.adapter ?? agentRuntime,
          from: resolvedFrom,
        });
        return {
          ok: true,
          removed: found.name,
          sessionId,
          removedSchedules,
          archived: Boolean(archRes.ok),
          archiveResult: archRes,
          ...(archRes.ok ? {} : { archiveError: archRes.error }),
        };
      }
      return { ok: true, removed: found.name, removedSchedules };
    },

    discoverAgents(params = {}) {
      const peerFilter = sanitizePeerSlug(params.peer || '');
      const enabledPeers = state.peers.filter((p) => p.enabled !== false);
      const hasPeers = enabledPeers.length > 0;
      const includePeers =
        params.includePeers !== undefined && params.includePeers !== null
          ? parseBool(params.includePeers, false)
          : Boolean(peerFilter || hasPeers);

      const includeHidden = parseBool(params.includeHidden, false);
      const agentType = String(params.agentType || '').trim().toLowerCase();
      const reportsToFilter = String(params.reportsTo || '').trim();
      const capability = String(params.capability || '').trim().toLowerCase();
      const workspaceFilter = normalizeWorkspacePath(params.workspace);
      const projectId = String(params.projectId || '').trim();
      const tag = String(params.tag || '').trim().toLowerCase();
      const status = String(params.status || '').trim().toLowerCase();
      const sub = String(params.subscription || '').trim().toLowerCase();
      const q = String(params.query || '').trim().toLowerCase();

      const filterList = (items, isRemote = false) => {
        let list = items;
        if (!isRemote && !includeHidden) list = list.filter((a) => a.discoverable !== false);
        if (agentType) list = list.filter((a) => (a.agentType || 'lead').toLowerCase() === agentType);
        if (reportsToFilter) {
          if (isRemote) return [];
        const cleaned = reportsToFilter.replace(/^@+/, '');
        const targetIds = new Set([cleaned.toLowerCase()]);
        const cleanedSlug = slugify(cleaned);
        if (cleanedSlug) targetIds.add(cleanedSlug);
        const mgr = resolveAgentTarget(cleaned);
        if (mgr && !mgr.unregistered) {
          for (const id of getAgentIdentifiers(mgr)) targetIds.add(id);
        }
        list = list.filter((a) => {
          const r = String(a.reportsTo || '').trim().replace(/^@+/, '');
          if (!r) return false;
          const rLow = r.toLowerCase();
          const rSlug = slugify(r);
          return targetIds.has(rLow) || (rSlug && targetIds.has(rSlug));
        });
      }
      if (capability) {
        list = list.filter((a) => (a.capabilities || []).some((c) => c.toLowerCase().includes(capability)));
      }
      if (workspaceFilter) {
        if (isRemote) return [];
        list = list.filter((a) => normalizeWorkspacePath(a.workspace) === workspaceFilter);
      }
      if (projectId) {
        if (isRemote) return [];
        list = list.filter((a) => String(a.projectId || '').trim() === projectId);
      }
      if (tag) list = list.filter((a) => (a.tags || []).some((t) => t.toLowerCase() === tag));
      if (status) list = list.filter((a) => a.effectiveStatus === status || a.status === status);
      if (sub) {
        if (isRemote) return [];
        list = list.filter((a) => (a.subscriptions || []).some((pat) => matchTopic(pat, sub)));
      }
      if (q) {
        list = list.filter((a) =>
          [
            a.name,
            a.agentName,
            a.peer,
            a.displayName,
            a.agentType,
            a.reportsTo,
            a.runtime,
            a.role,
            a.description,
            a.workspace,
            a.homeDir,
            a.projectId,
            a.previousConversationId,
            ...(a.capabilities || []),
            ...(a.tags || []),
            ...(a.subscriptions || []),
          ]
            .join(' ')
            .toLowerCase()
            .includes(q)
        );
      }
        return list;
      };

      const finalize = (combined, peerErrors = []) => {
        combined.sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0));
        const total = combined.length;
        const offset = Math.max(0, Number.isFinite(Number(params.offset)) ? Math.floor(Number(params.offset)) : 0);
        const rawLimit = params.limit !== undefined && params.limit !== null && params.limit !== ''
          ? Math.floor(Number(params.limit))
          : null;
        let paged = offset > 0 ? combined.slice(offset) : combined;
        if (rawLimit !== null && Number.isFinite(rawLimit) && rawLimit >= 0) {
          paged = paged.slice(0, rawLimit);
        }
        if (parseBool(params.compact, false)) {
          paged = paged.map(({ handoffHistory: _hh, metadata: _md, ...rest }) => rest);
        }
        return {
          ok: true,
          count: paged.length,
          total,
          ...(offset ? { offset } : {}),
          agents: paged,
          ...(peerErrors.length ? { peerErrors } : {}),
        };
      };

      const localFiltered = peerFilter
        ? []
        : filterList(enrichAllAgents(), false);

      const peersToQuery = peerFilter
        ? (() => {
            const p = findConfiguredPeer(peerFilter);
            return p ? [p] : [];
          })()
        : (includePeers ? enabledPeers : []);

      // Stay synchronous when no remote peers need to be fetched
      if (!peersToQuery.length) {
        const peerErrors = peerFilter ? [{ peer: peerFilter, error: `Peer "${peerFilter}" not found` }] : [];
        return finalize(localFiltered, peerErrors);
      }

      return (async () => {
        const fresh = parseBool(params.fresh, false);
        const remoteAgents = [];
        const peerErrors = [];
        const peerResults = await runWithConcurrency(peersToQuery, BOUNDED_CONCURRENCY, (peer) =>
          fetchCachedPeerAgents(peer, { fresh })
        );

        for (const pr of peerResults) {
          if (!pr) continue;
          if (pr.ok) {
            remoteAgents.push(...filterList(pr.agents, true));
          } else {
            peerErrors.push({ peer: pr.peer.name, url: pr.peer.url, error: pr.error });
          }
        }
        return finalize(localFiltered.concat(remoteAgents), peerErrors);
      })();
    },

    async inspectAgentMetadata(params = {}) {
      const target = resolveAgentTarget(params.target || params.name || params.conversationId || params.sessionId);
      if (!target) return { ok: false, error: 'Target agent not found' };
      const rt = resolveRuntimeAdapter(params.runtime ?? params.adapter, target);
      if (!rt.ok) return { ok: false, statusCode: rt.statusCode || 400, error: rt.error };
      const meta = await rt.adapter.getSessionMetadata(target.conversationId);
      return {
        ok: meta.ok,
        runtime: rt.adapter.name,
        agent: target.unregistered ? null : enrichAgent(target),
        ...meta,
      };
    },

    async sendToAgent(params = {}) {
      const message = String(params.message || '').trim();
      if (!message) return { ok: false, error: 'message is required' };

      const kind = String(params.kind || 'direct').trim().toLowerCase();
      if (!VALID_MESSAGE_KINDS.has(kind)) {
        return { ok: false, error: 'kind must be "direct", "report", "delegation", "request", "onboarding", "handoff", or "query"' };
      }
      const topic = String(params.topic || `agent.${kind}`).trim();
      const from = resolveCallerFrom(params);
      touchAgentActivity(from);
      const title = String(params.title || `Message from ${from}`).trim();
      const inReplyTo = String(params.inReplyTo || '').trim();
      let threadId = String(params.threadId || '').trim();
      if (!threadId && inReplyTo) {
        const parent = state.notifications.find((n) => n.id === inReplyTo);
        if (parent) threadId = parent.threadId || parent.id;
      }

      const deliverSingle = async (rawTarget, resolvedThreadId) => {
        const extraPayload =
          params.payload && typeof params.payload === 'object' && !Array.isArray(params.payload)
            ? params.payload
            : null;

        const parsedPeer = parsePeerTarget(rawTarget);
        if (parsedPeer) {
          const peer = findConfiguredPeer(parsedPeer.peer);
          if (!peer) {
            return {
              ok: false,
              target: String(rawTarget || ''),
              error: `Peer "${parsedPeer.peer}" not found (configure via "personal-hub peer add" or hub_peers)`,
            };
          }
          if (peer.enabled === false) {
            return {
              ok: false,
              target: `${peer.name}:${parsedPeer.agent}`,
              error: `Peer "${peer.name}" is disabled`,
            };
          }
          const cfg = getEffectiveFederationConfig();
          const outboundFrom = from.includes(':') ? from : `${cfg.nodeName}:${from}`;
          const effectiveThreadId = resolvedThreadId || randomUUID();
          const deliveryId = randomUUID();
          const sentAt = Date.now();
          const remoteRes = await deliverToPeer(
            peer,
            {
              deliveryId,
              targetAgent: parsedPeer.agent,
              from: outboundFrom,
              fromNode: cfg.nodeName,
              kind,
              topic,
              title,
              message,
              threadId: effectiveThreadId,
              inReplyTo,
              payload: extraPayload,
              originalCreatedAt: sentAt,
            },
            { timeoutMs: effectiveOutboxTimeoutMs, fromNode: cfg.nodeName }
          );
          const now = Date.now();
          const ok = Boolean(remoteRes.ok && remoteRes.data?.ok !== false);
          const errMsg = remoteRes.error || remoteRes.data?.error || 'Remote delivery failed';
          if (ok) {
            peer.lastSeenAt = now;
            peer.lastError = null;
            if (remoteRes.data?.nodeName) peer.remoteNodeName = sanitizeNodeName(remoteRes.data.nodeName);
          } else {
            peer.lastError = errMsg;
          }
          peer.updatedAt = now;
          store.upsertPeer(peer);

          const targetLabel = `${peer.name}:${parsedPeer.agent}`;
          const transient = !ok && isTransientFederationError(remoteRes);

          if (transient) {
            const totalQueued = store.countQueuedOutbox();
            const peerQueued = store.countQueuedOutboxForPeer(peer.name);
            if (totalQueued >= effectiveOutboxMaxTotal || peerQueued >= effectiveOutboxMaxPerPeer) {
              const capErr = `Federation outbox limit reached (total ${totalQueued}/${effectiveOutboxMaxTotal}, peer ${peer.name} ${peerQueued}/${effectiveOutboxMaxPerPeer}); original error: ${errMsg}`;
              const delivery = {
                adapter: 'federation',
                ok: false,
                queued: false,
                status: 'failed',
                deliveryId,
                peer: peer.name,
                remoteNode: remoteRes.data?.nodeName || peer.remoteNodeName || peer.name,
                latencyMs: remoteRes.latencyMs,
                error: capErr,
              };
              const record = pushNotification({
                kind: 'agent_message',
                messageKind: kind,
                topic,
                from,
                to: targetLabel,
                threadId: effectiveThreadId,
                inReplyTo,
                title,
                subtitle: `[${kind}] → ${targetLabel} (remote, failed)`,
                message,
                payload: extraPayload,
                delivery,
                read: true,
              });
              addLog(`Federated outbound [${kind}] ${from} → ${targetLabel}: FAILED (${capErr})`);
              return {
                ok: false,
                queued: false,
                delivered: false,
                deliveryId,
                remote: true,
                peer: peer.name,
                agentName: parsedPeer.agent,
                target: targetLabel,
                runtime: 'federation',
                kind,
                topic,
                threadId: effectiveThreadId,
                inReplyTo,
                delivery,
                notification: record,
                error: capErr,
              };
            }

            const delayMs = computeOutboxBackoffDelay(1);
            const nextRetryAt = now + delayMs;
            const expiresAt = now + effectiveOutboxTtlMs;
            const delivery = {
              adapter: 'federation',
              ok: false,
              queued: true,
              status: 'queued',
              deliveryId,
              peer: peer.name,
              remoteNode: remoteRes.data?.nodeName || peer.remoteNodeName || peer.name,
              latencyMs: remoteRes.latencyMs,
              attempts: 1,
              nextRetryAt,
              expiresAt,
              error: errMsg,
            };
            const record = pushNotification({
              kind: 'agent_message',
              messageKind: kind,
              topic,
              from,
              to: targetLabel,
              threadId: effectiveThreadId,
              inReplyTo,
              title,
              subtitle: `[${kind}] → ${targetLabel} (remote, queued)`,
              message,
              payload: extraPayload,
              delivery,
              read: true,
            });
            store.upsertOutboxItem({
              deliveryId,
              peerName: peer.name,
              targetAgent: parsedPeer.agent,
              fromAgent: from,
              fromNode: cfg.nodeName,
              kind,
              topic,
              title,
              message,
              threadId: effectiveThreadId,
              inReplyTo,
              payload: extraPayload,
              notificationId: record.id,
              status: 'queued',
              attempts: 1,
              lastError: errMsg,
              createdAt: sentAt,
              nextRetryAt,
              expiresAt,
              updatedAt: now,
              deliveredAt: null,
            });
            addLog(
              `Federated outbound [${kind}] ${from} → ${targetLabel}: QUEUED (${deliveryId.slice(0, 8)}…, retry in ${Math.round(delayMs / 1000)}s; ${errMsg})`
            );
            return {
              ok: true,
              queued: true,
              delivered: false,
              deliveryId,
              remote: true,
              peer: peer.name,
              agentName: parsedPeer.agent,
              target: targetLabel,
              runtime: 'federation',
              kind,
              topic,
              threadId: effectiveThreadId,
              inReplyTo,
              nextRetryAt,
              expiresAt,
              delivery,
              notification: record,
              error: errMsg,
            };
          }

          const delivery = {
            adapter: 'federation',
            ok,
            queued: false,
            status: ok ? 'delivered' : 'failed',
            deliveryId,
            peer: peer.name,
            remoteNode: remoteRes.data?.nodeName || peer.remoteNodeName || peer.name,
            latencyMs: remoteRes.latencyMs,
            ...(ok ? { deliveredAt: now } : { error: errMsg }),
          };
          const record = pushNotification({
            kind: 'agent_message',
            messageKind: kind,
            topic,
            from,
            to: targetLabel,
            threadId: effectiveThreadId,
            inReplyTo,
            title,
            subtitle: `[${kind}] → ${targetLabel} (remote)`,
            message,
            payload: extraPayload,
            delivery,
            read: true,
          });
          addLog(
            `Federated outbound [${kind}] ${from} → ${targetLabel}: ${
              ok ? 'DELIVERED' : 'FAILED (' + delivery.error + ')'
            }`
          );
          if (ok) triggerPeerOutboxFlushAsync(peer.name);
          return {
            ok,
            queued: false,
            delivered: ok,
            deliveryId,
            remote: true,
            peer: peer.name,
            agentName: parsedPeer.agent,
            target: targetLabel,
            runtime: 'federation',
            kind,
            topic,
            threadId: effectiveThreadId,
            inReplyTo,
            delivery,
            notification: record,
            ...(ok ? {} : { error: delivery.error }),
          };
        }

        const target = resolveAgentTarget(rawTarget);
        if (!target) {
          return { ok: false, target: String(rawTarget || ''), error: `Target agent "${rawTarget || ''}" not found in registry` };
        }

        const rt = resolveRuntimeAdapter(params.runtime ?? params.adapter, target);
        if (!rt.ok) {
          return { ok: false, statusCode: rt.statusCode || 400, target: target.name, error: rt.error };
        }
        const runtimeUsed = rt.adapter.name;
        const envelope = [
          '[Personal Hub Message]',
          `Kind: ${kind}`,
          `From: ${from}`,
          `To: ${target.name} (${target.conversationId})`,
          ...(resolvedThreadId ? [`Thread: ${resolvedThreadId}`] : []),
          `Title: ${title}`,
          '',
          message,
        ].join('\n');
        const rawDelivery = await rt.adapter.sendMessage(target.conversationId, envelope, { title });
        const delivery = { adapter: rt.adapter.name, ...rawDelivery };
        if (delivery.ok) touchAgentActivity(target);

        const record = pushNotification({
          kind: 'agent_message',
          messageKind: kind,
          topic,
          from,
          to: target.name,
          threadId: resolvedThreadId,
          inReplyTo,
          title,
          subtitle: `[${kind}] → ${target.name} (${target.conversationId.slice(0, 8)}…)`,
          message,
          payload: extraPayload,
          delivery,
          read: true,
        });
        addLog(
          `Message [${kind}] ${from} → ${target.name}: ${
            delivery.ok ? 'DELIVERED' : 'FAILED (' + delivery.error + ')'
          }`
        );
        return {
          ok: Boolean(delivery.ok),
          target: target.name,
          conversationId: target.conversationId,
          sessionId: target.conversationId,
          runtime: runtimeUsed,
          kind,
          topic,
          threadId: resolvedThreadId,
          inReplyTo,
          delivery,
          notification: record,
        };
      };

      if (params.targets !== undefined) {
        if (!Array.isArray(params.targets)) {
          return { ok: false, statusCode: 400, error: 'targets must be an array of target agent names or session IDs' };
        }
        const seen = new Set();
        const cleanedTargets = [];
        for (const raw of params.targets) {
          const s = String(raw ?? '').trim();
          if (!s) continue;
          const k = s.toLowerCase();
          if (seen.has(k)) continue;
          seen.add(k);
          cleanedTargets.push(s);
        }
        if (!cleanedTargets.length) {
          return { ok: false, statusCode: 400, error: 'targets must be a non-empty array of target agent names or session IDs' };
        }
        const sharedThreadId = threadId || randomUUID();
        const results = await runWithConcurrency(cleanedTargets, BOUNDED_CONCURRENCY, (t) =>
          deliverSingle(t, sharedThreadId)
        );
        const sent = results.filter((r) => r?.ok).length;
        const failed = results.length - sent;
        return {
          ok: failed === 0,
          multicast: true,
          threadId: sharedThreadId,
          inReplyTo,
          kind,
          topic,
          total: results.length,
          sent,
          failed,
          results,
        };
      }

      const rawSingle = params.target || params.name || params.conversationId || params.sessionId;
      return deliverSingle(rawSingle, threadId);
    },

    async notifyUser(params = {}) {
      const title = String(params.title || 'Personal Hub').trim();
      const subtitle = String(params.subtitle || '').trim();
      const sound = params.sound === undefined ? 'Glass' : String(params.sound);
      let replyTo = String(params.replyTo || '').trim().replace(/^@+/, '');
      const resolvedReplyTarget = replyTo ? resolveAgentTarget(replyTo) : null;
      const replyFromFallback = resolvedReplyTarget && !resolvedReplyTarget.unregistered
        ? resolvedReplyTarget.name
        : replyTo;
      const from = resolveCallerFrom(params, replyFromFallback || 'personal-hub');
      const rawItems = Array.isArray(params.items) ? params.items : [];
      const items = rawItems
        .filter((item) => item && typeof item === 'object')
        .map((item, idx) => ({
          id: slugify(item.id) || `item-${idx + 1}`,
          title: String(item.title ?? item.label ?? `Item ${idx + 1}`).trim() || `Item ${idx + 1}`,
          body: String(item.body ?? item.markdown ?? item.prompt ?? item.question ?? item.description ?? '').trim(),
          suggestions: normalizeList(item.suggestions).slice(0, 3),
        }));

      let message = String(params.message || '').trim();
      if (!message && items.length > 0) {
        message = `${items.length} item${items.length === 1 ? '' : 's'} awaiting your reply`;
      }
      if (!message) return { ok: false, error: 'message (or non-empty items) is required' };

      if (!replyTo) {
        const resolvedFrom = resolveAgentTarget(from);
        if (resolvedFrom) {
          replyTo = resolvedFrom.unregistered ? resolvedFrom.conversationId : resolvedFrom.name;
        }
      }

      const notifId = randomUUID();
      const threadId = String(params.threadId || notifId).trim();
      const inReplyTo = String(params.inReplyTo || '').trim();
      touchAgentActivity(from);

      const mac = params.macos === false
        ? { ok: true, skipped: true }
        : await sendMacOsNotification({ title, subtitle, message, sound });

      const record = pushNotification({
        id: notifId,
        kind: 'user_notification',
        topic: params.topic || 'user.notify',
        from,
        to: 'user',
        replyTo,
        threadId,
        inReplyTo,
        title,
        subtitle,
        message,
        items,
        userResponse: null,
        delivery: { macos: mac },
        read: false,
      });
      addLog(`User notification [${title}]: ${mac.ok ? 'sent' : 'failed (' + mac.error + ')'}${items.length ? ` (${items.length} item(s))` : ''}`);
      return { ok: true, macos: mac, notification: record };
    },

    async replyToNotification(params = {}) {
      const id = String(params.id || '').trim();
      if (!id) return { ok: false, error: 'Notification id is required' };
      const notif = state.notifications.find((n) => n.id === id);
      if (!notif) return { ok: false, error: `Notification "${id}" not found` };

      const targetCandidate = String(params.target || notif.replyTo || notif.from || '').trim();
      const targetObj = resolveAgentTarget(targetCandidate);
      if (!targetObj) {
        return { ok: false, error: `Cannot resolve reply target agent "${targetCandidate}"` };
      }
      const resolvedTarget = targetObj.unregistered ? targetObj.conversationId : targetObj.name;

      const rawAnswers = Array.isArray(params.answers) ? params.answers : [];
      const answers = rawAnswers
        .filter((a) => a && typeof a === 'object')
        .map((a, idx) => ({
          itemId: String(a.itemId || `item-${idx + 1}`).trim(),
          title: String(a.title || a.itemId || `Item ${idx + 1}`).trim(),
          selectedSuggestion: String(a.selectedSuggestion || '').trim(),
          customText: String(a.customText || '').trim(),
        }))
        .filter((a) => a.selectedSuggestion || a.customText);
      const note = String(params.note || '').trim();

      if (!answers.length && !note) {
        return { ok: false, error: 'At least one answered item or note is required' };
      }

      const lines = [];
      answers.forEach((a, i) => {
        const replyValue = a.selectedSuggestion && a.customText
          ? `${a.selectedSuggestion} — ${a.customText}`
          : (a.selectedSuggestion || a.customText);
        lines.push(`${i + 1}. **${a.title}** → ${replyValue}`);
      });
      if (note) {
        if (lines.length) lines.push('');
        lines.push(`**Note:** ${note}`);
      }

      const threadId = notif.threadId || notif.id;
      notif.threadId = threadId;

      const replyTitle = notif.title
        ? (/^re:\s/i.test(notif.title) ? notif.title : `Re: ${notif.title}`)
        : 'Re: Notification';

      const sendRes = await ops.sendToAgent({
        target: resolvedTarget,
        from: 'user',
        kind: 'direct',
        threadId,
        inReplyTo: notif.id,
        title: replyTitle,
        message: lines.join('\n'),
      });

      if (!sendRes.ok) {
        return {
          ok: false,
          error: sendRes.delivery?.error || 'Failed to deliver reply to agent',
          notification: notif,
          delivery: sendRes,
        };
      }

      notif.read = true;
      notif.userResponse = {
        repliedAt: Date.now(),
        target: resolvedTarget,
        answers,
        note,
        delivery: sanitizeDelivery(sendRes.delivery),
      };
      store.updateNotification(notif);
      return { ok: true, notification: notif, delivery: sendRes };
    },

    async emitEvent(params = {}) {
      const topic = String(params.topic || '').trim();
      if (!topic) return { ok: false, error: 'topic is required' };
      const from = resolveCallerFrom(params);
      touchAgentActivity(from);
      const title = String(params.title || `Event: ${topic}`).trim();
      const message = String(params.message || '').trim();
      const payload = params.payload ?? null;
      const notifyUserFlag = Boolean(params.notifyUser);

      const deliveries = [];

      if (notifyUserFlag) {
        const mac = await sendMacOsNotification({
          title,
          subtitle: `Topic: ${topic}`,
          message: message || JSON.stringify(payload || {}),
          sound: params.sound ?? 'Ping',
        });
        deliveries.push({ target: process.platform === 'darwin' ? 'user (macOS)' : 'user (desktop)', ...mac });
      }

      const subscribers = enrichAllAgents()
        .filter(
          (a) =>
            a.effectiveStatus !== 'offline' &&
            a.effectiveStatus !== 'stale' &&
            (a.subscriptions || []).some((pat) => matchTopic(pat, topic))
        );
      const subDeliveries = await runWithConcurrency(subscribers, BOUNDED_CONCURRENCY, async (agent) => {
        const body = [
          `[Personal Hub Event]`,
          `Topic: ${topic}`,
          `From: ${from}`,
          `Title: ${title}`,
          message ? `\n${message}` : '',
          payload ? `\nPayload:\n${JSON.stringify(payload, null, 2)}` : '',
        ].filter(Boolean).join('\n');
        const rt = resolveRuntimeAdapter(undefined, agent);
        if (!rt.ok) {
          return { target: `agent:${agent.name}`, conversationId: agent.conversationId, sessionId: agent.conversationId, ok: false, error: rt.error };
        }
        const res = await rt.adapter.sendMessage(agent.conversationId, body, { title: `[${topic}] ${title}` });
        if (res?.ok) touchAgentActivity(agent);
        return { target: `agent:${agent.name}`, adapter: rt.adapter.name, conversationId: agent.conversationId, sessionId: agent.conversationId, ...res };
      });
      for (const d of subDeliveries) {
        if (d) deliveries.push(d);
      }

      const eventNowMs = Date.now();
      const eventSchedules = state.schedules.filter(
        (s) => s.enabled && s.triggerType === 'event' && !isScheduleExpired(s, eventNowMs) && matchTopic(s.eventTopic, topic)
      );
      const schedDeliveries = await runWithConcurrency(eventSchedules, BOUNDED_CONCURRENCY, async (sched) => {
        const res = await executeSchedule(sched, {
          reason: `event:${topic}`,
          eventContext: { topic, from, title, message, payload },
        });
        return { target: `schedule:${sched.name}`, ...res };
      });
      for (const d of schedDeliveries) {
        if (d) deliveries.push(d);
      }

      const record = pushNotification({
        kind: 'event',
        topic,
        from,
        to: subscribers.map((a) => a.name).join(', ') || (notifyUserFlag ? 'user' : 'subscribers (0)'),
        title,
        subtitle: `Topic: ${topic} · ${deliveries.length} delivery(ies)`,
        message,
        payload,
        delivery: deliveries,
        read: !notifyUserFlag,
      });
      addLog(`Event "${topic}" emitted by ${from} → ${subscribers.length} subscriber(s), ${eventSchedules.length} rule(s)`);
      return { ok: true, topic, matchedAgents: subscribers.map((a) => a.name), matchedSchedules: eventSchedules.map((s) => s.name), deliveries, notification: record };
    },

    createSchedule(params = {}) {
      const name = String(params.name || '').trim();
      const triggerType = String(params.triggerType || 'cron').trim().toLowerCase();
      const defaultAction = triggerType === 'watcher' ? 'emit_event' : 'wake_agent';
      const action = String(params.action || defaultAction).trim().toLowerCase();
      if (!name) return { ok: false, error: 'name is required' };
      if (!['cron', 'once', 'event', 'watcher'].includes(triggerType)) {
        return { ok: false, error: 'triggerType must be "cron", "once", "event", or "watcher"' };
      }
      if (!['wake_agent', 'new_conversation', 'notify_user', 'emit_event'].includes(action)) {
        return { ok: false, error: 'action must be "wake_agent", "new_conversation", "notify_user", or "emit_event"' };
      }

      const timezoneValue = String(params.timezone || DEFAULT_TZ).trim();
      if (!isValidTimeZone(timezoneValue)) {
        return {
          ok: false,
          statusCode: 400,
          error: `Invalid timeZone "${timezoneValue}" (use an IANA timezone like "America/New_York" or "UTC")`,
        };
      }
      let cron = '';
      let runAt = '';
      let eventTopic = '';
      let emitTopic = '';
      let command = '';
      let args = [];
      let cwd = '';
      let env = {};
      let minIntervalSeconds = 0;
      let debounceMs = 0;
      let maxEventsPerMinute = 30;

      if (triggerType === 'cron') {
        cron = String(params.cron || '').trim();
        try {
          parseCron(cron);
        } catch (e) {
          return { ok: false, error: `Invalid cron expression: ${e.message}` };
        }
        eventTopic = String(params.eventTopic || params.emitTopic || params.topic || '').trim();
      } else if (triggerType === 'once') {
        runAt = String(params.runAt || '').trim();
        const ts = Date.parse(runAt);
        if (Number.isNaN(ts)) return { ok: false, error: `Invalid ISO timestamp for runAt: "${runAt}"` };
        runAt = new Date(ts).toISOString();
        eventTopic = String(params.eventTopic || params.emitTopic || params.topic || '').trim();
      } else if (triggerType === 'event') {
        eventTopic = String(params.eventTopic || '').trim();
        if (!eventTopic) return { ok: false, error: 'eventTopic is required for event-triggered schedules' };
        emitTopic = String(params.emitTopic || '').trim();
      } else if (triggerType === 'watcher') {
        command = String(params.command || '').trim();
        if (!command) return { ok: false, error: 'command is required for watcher schedules' };
        try {
          args = parseWatcherArgs(params.args);
        } catch (e) {
          return { ok: false, statusCode: 400, error: `Invalid watcher args: ${e.message}` };
        }
        cwd = String(params.cwd || '').trim();
        try {
          env = parseWatcherEnv(params.env);
        } catch (e) {
          return { ok: false, statusCode: 400, error: `Invalid watcher env: ${e.message}` };
        }
        eventTopic = String(params.eventTopic || params.emitTopic || params.topic || '').trim() || 'watcher.event';
        const rawCooldown = params.minIntervalSeconds !== undefined ? params.minIntervalSeconds : params.cooldownSeconds;
        if (rawCooldown !== undefined && rawCooldown !== null && rawCooldown !== '') {
          const n = Number(rawCooldown);
          if (!Number.isFinite(n) || n < 0) {
            return { ok: false, statusCode: 400, error: 'minIntervalSeconds must be a non-negative number' };
          }
          minIntervalSeconds = n;
        }
        if (params.debounceMs !== undefined && params.debounceMs !== null && params.debounceMs !== '') {
          const n = Number(params.debounceMs);
          if (!Number.isFinite(n) || n < 0) {
            return { ok: false, statusCode: 400, error: 'debounceMs must be a non-negative number' };
          }
          debounceMs = Math.round(n);
        }
        if (params.maxEventsPerMinute !== undefined && params.maxEventsPerMinute !== null && params.maxEventsPerMinute !== '') {
          const n = Number(params.maxEventsPerMinute);
          if (!Number.isFinite(n) || n < 0) {
            return { ok: false, statusCode: 400, error: 'maxEventsPerMinute must be a non-negative number' };
          }
          maxEventsPerMinute = Math.round(n);
        }
      }

      if (action === 'emit_event' && (triggerType === 'cron' || triggerType === 'once') && !eventTopic) {
        return { ok: false, statusCode: 400, error: 'eventTopic (or emitTopic/topic) is required for action="emit_event" on cron/once schedules' };
      }

      const prompt = String(params.prompt || params.message || '').trim();
      if (!prompt && triggerType !== 'watcher' && action !== 'emit_event') {
        return { ok: false, error: 'prompt (or message) is required' };
      }

      let targetAgent = String(params.targetAgent || '').trim();
      const isRemoteTargetSyntax = targetAgent.includes(':') && !targetAgent.includes('://');
      const parsedPeerTarget = parsePeerTarget(targetAgent);
      if (isRemoteTargetSyntax && !parsedPeerTarget) {
        return { ok: false, statusCode: 400, error: `Invalid remote targetAgent "${targetAgent}" (expected "<peer>:<agent>")` };
      }
      if (parsedPeerTarget) {
        targetAgent = `${parsedPeerTarget.peer}:${parsedPeerTarget.agent}`;
      }
      let conversationId = String(params.conversationId || params.sessionId || '').trim();
      if (action === 'wake_agent' && !conversationId && targetAgent && !parsedPeerTarget) {
        const resolved = resolveAgentTarget(targetAgent);
        if (resolved) conversationId = resolved.conversationId;
      }
      if (action === 'wake_agent' && !conversationId && !targetAgent) {
        return { ok: false, error: 'wake_agent requires targetAgent (registered agent name or "<peer>:<agent>") or conversationId/sessionId' };
      }

      let expiresAt = '';
      const rawExpires = params.expiresAt !== undefined ? params.expiresAt : params.endAt;
      if (rawExpires !== undefined && rawExpires !== null && String(rawExpires).trim() !== '') {
        const expTs = Date.parse(String(rawExpires).trim());
        if (Number.isNaN(expTs)) {
          return { ok: false, statusCode: 400, error: `Invalid ISO timestamp for expiresAt: "${rawExpires}"` };
        }
        expiresAt = new Date(expTs).toISOString();
      }

      const sched = {
        id: params.id ? slugify(params.id) : `${slugify(name)}-${randomUUID().slice(0, 6)}`,
        name,
        enabled: params.enabled !== false,
        triggerType,
        cron,
        timezone: timezoneValue,
        runAt,
        ...(expiresAt ? { expiresAt } : {}),
        eventTopic,
        ...(emitTopic ? { emitTopic } : {}),
        ...(triggerType === 'watcher'
          ? {
              command,
              args,
              cwd,
              env,
              minIntervalSeconds,
              debounceMs,
              maxEventsPerMinute,
            }
          : {}),
        action,
        targetAgent,
        conversationId,
        runtime: normalizeRuntimeName(params.runtime ?? params.adapter ?? ''),
        fallbackNewConversation: params.fallbackNewConversation !== false,
        model: String(params.model || '').trim(),
        title: String(params.title || name).trim(),
        prompt,
        sound: String(params.sound ?? 'Glass'),
        maxRuns: params.maxRuns ? Number(params.maxRuns) : (triggerType === 'once' ? 1 : null),
        deleteOnComplete: params.deleteOnComplete !== undefined
          ? parseBool(params.deleteOnComplete, triggerType === 'once')
          : (triggerType === 'once'),
        runCount: 0,
        catchUp: triggerType === 'watcher' ? false : params.catchUp !== false,
        retryCount: 0,
        nextRetryAt: null,
        lastRunAt: null,
        lastBucket: null,
        lastStatus: triggerType === 'watcher' ? (params.enabled !== false ? 'running' : 'paused') : 'pending',
        lastError: null,
        createdAt: Date.now(),
      };

      state.schedules.unshift(sched);
      store.upsertSchedule(sched, computeNextScheduleRun(sched));
      if (triggerType === 'watcher' && sched.enabled) {
        watcherManager.start(sched);
      }
      addLog(`Schedule created: "${sched.name}" (${triggerType} → ${action})`);
      return { ok: true, schedule: enrichSchedule(sched) };
    },

    listSchedules() {
      return {
        ok: true,
        count: state.schedules.length,
        schedules: state.schedules.map(enrichSchedule),
      };
    },

    async manageSchedule(params = {}) {
      const key = String(params.id || params.name || '').trim();
      const rawOp = String(params.op || '').trim().toLowerCase();
      const op = rawOp === 'resume' ? 'enable' : rawOp === 'pause' ? 'disable' : rawOp;
      const idx = state.schedules.findIndex((s) => s.id === key || s.name.toLowerCase() === key.toLowerCase());
      if (idx === -1) return { ok: false, error: `Schedule "${key}" not found` };
      const sched = state.schedules[idx];

      if (op === 'enable') {
        sched.enabled = true;
        sched.enabledAt = Date.now();
        sched.retryCount = 0;
        sched.nextRetryAt = null;
        if (sched.triggerType === 'watcher') {
          sched.lastStatus = 'running';
          watcherManager.start(sched);
        }
        store.upsertSchedule(sched, computeNextScheduleRun(sched));
        addLog(`Schedule enabled: "${sched.name}"`);
        return { ok: true, schedule: enrichSchedule(sched) };
      }
      if (op === 'disable') {
        sched.enabled = false;
        if (sched.triggerType === 'watcher') {
          sched.lastStatus = 'paused';
          await watcherManager.stop(sched.id, { remove: false });
        }
        store.upsertSchedule(sched, null);
        addLog(`Schedule disabled: "${sched.name}"`);
        return { ok: true, schedule: enrichSchedule(sched) };
      }
      if (op === 'delete') {
        if (sched.triggerType === 'watcher') {
          await watcherManager.stop(sched.id, { remove: true });
        }
        state.schedules.splice(idx, 1);
        store.deleteSchedule(sched.id);
        addLog(`Schedule deleted: "${sched.name}"`);
        return { ok: true, deleted: sched.id };
      }
      if (op === 'run_now' || op === 'restart') {
        if (sched.triggerType === 'watcher') {
          sched.enabled = true;
          sched.enabledAt = Date.now();
          sched.retryCount = 0;
          sched.nextRetryAt = null;
          sched.lastStatus = 'running';
          sched.lastError = null;
          store.upsertSchedule(sched, null);
          const restartRes = await watcherManager.restart(sched);
          addLog(`Watcher restarted: "${sched.name}"`);
          return {
            ok: restartRes.ok,
            schedule: enrichSchedule(sched),
            execution: { ok: restartRes.ok, restarted: true, runtime: restartRes.runtime },
          };
        }
        if (op === 'restart') {
          return { ok: false, error: 'restart is only supported for triggerType="watcher" schedules (use run_now)' };
        }
        sched.retryCount = 0;
        sched.nextRetryAt = null;
        const res = await executeSchedule(sched, { reason: 'manual' });
        const autoDeleted = Boolean(res?.autoDeleted) || !state.schedules.some((s) => s.id === sched.id);
        return {
          ok: res.ok,
          schedule: enrichSchedule(sched),
          execution: res,
          ...(autoDeleted ? { autoDeleted: true } : {}),
        };
      }
      if (op === 'update') {
        const changed = [];
        let watcherConfigChanged = false;
        const wasEnabled = Boolean(sched.enabled);

        if (params.newName !== undefined || (params.id && params.name !== undefined)) {
          const nextName = String(params.newName !== undefined ? params.newName : params.name).trim();
          if (!nextName) return { ok: false, statusCode: 400, error: 'name cannot be empty' };
          if (nextName !== sched.name) {
            sched.name = nextName;
            changed.push('name');
          }
        }
        if (params.title !== undefined) {
          const nextTitle = String(params.title || '').trim();
          if (nextTitle !== sched.title) {
            sched.title = nextTitle || sched.name;
            changed.push('title');
          }
        }
        if (params.prompt !== undefined || params.message !== undefined) {
          const nextPrompt = String(params.prompt !== undefined ? params.prompt : params.message).trim();
          if (!nextPrompt && sched.triggerType !== 'watcher' && sched.action !== 'emit_event') {
            return { ok: false, statusCode: 400, error: 'prompt (or message) cannot be empty' };
          }
          if (nextPrompt !== sched.prompt) {
            sched.prompt = nextPrompt;
            changed.push('prompt');
          }
        }
        if (params.cron !== undefined) {
          if (sched.triggerType !== 'cron') {
            return { ok: false, statusCode: 400, error: `Cannot update cron on triggerType="${sched.triggerType}" schedule` };
          }
          const nextCron = String(params.cron || '').trim();
          try {
            parseCron(nextCron);
          } catch (e) {
            return { ok: false, statusCode: 400, error: `Invalid cron expression: ${e.message}` };
          }
          if (nextCron !== sched.cron) {
            sched.cron = nextCron;
            sched.lastBucket = null;
            changed.push('cron');
          }
        }
        if (params.timezone !== undefined) {
          const nextTz = String(params.timezone || '').trim() || DEFAULT_TZ;
          if (!isValidTimeZone(nextTz)) {
            return {
              ok: false,
              statusCode: 400,
              error: `Invalid timeZone "${nextTz}" (use an IANA timezone like "America/New_York" or "UTC")`,
            };
          }
          if (nextTz !== sched.timezone) {
            sched.timezone = nextTz;
            changed.push('timezone');
          }
        }
        if (params.runAt !== undefined) {
          if (sched.triggerType !== 'once') {
            return { ok: false, statusCode: 400, error: `Cannot update runAt on triggerType="${sched.triggerType}" schedule` };
          }
          const rawRunAt = String(params.runAt || '').trim();
          const ts = Date.parse(rawRunAt);
          if (Number.isNaN(ts)) {
            return { ok: false, statusCode: 400, error: `Invalid ISO timestamp for runAt: "${rawRunAt}"` };
          }
          const nextRunAt = new Date(ts).toISOString();
          if (nextRunAt !== sched.runAt) {
            sched.runAt = nextRunAt;
            sched.retryCount = 0;
            sched.nextRetryAt = null;
            changed.push('runAt');
          }
        }
        if (params.eventTopic !== undefined || params.topic !== undefined) {
          const nextTopic = String(params.eventTopic !== undefined ? params.eventTopic : params.topic).trim();
          if (!nextTopic) return { ok: false, statusCode: 400, error: 'eventTopic cannot be empty' };
          if (nextTopic !== sched.eventTopic) {
            sched.eventTopic = nextTopic;
            changed.push('eventTopic');
          }
        }
        if (params.emitTopic !== undefined) {
          const nextEmitTopic = String(params.emitTopic || '').trim();
          if (sched.triggerType === 'event') {
            if (nextEmitTopic !== (sched.emitTopic || '')) {
              if (nextEmitTopic) sched.emitTopic = nextEmitTopic;
              else delete sched.emitTopic;
              changed.push('emitTopic');
            }
          } else {
            if (!nextEmitTopic) return { ok: false, statusCode: 400, error: 'emitTopic cannot be empty' };
            if (nextEmitTopic !== sched.eventTopic) {
              sched.eventTopic = nextEmitTopic;
              changed.push('eventTopic');
            }
          }
        }
        if (params.expiresAt !== undefined || params.endAt !== undefined) {
          const rawExp = params.expiresAt !== undefined ? params.expiresAt : params.endAt;
          if (rawExp === null || String(rawExp).trim() === '') {
            if (sched.expiresAt) {
              delete sched.expiresAt;
              changed.push('expiresAt');
            }
          } else {
            const expTs = Date.parse(String(rawExp).trim());
            if (Number.isNaN(expTs)) {
              return { ok: false, statusCode: 400, error: `Invalid ISO timestamp for expiresAt: "${rawExp}"` };
            }
            const nextExp = new Date(expTs).toISOString();
            if (nextExp !== sched.expiresAt) {
              sched.expiresAt = nextExp;
              changed.push('expiresAt');
            }
          }
        }
        if (params.targetAgent !== undefined) {
          let nextTarget = String(params.targetAgent || '').trim();
          const isRemoteSyntax = nextTarget.includes(':') && !nextTarget.includes('://');
          const parsedRemote = parsePeerTarget(nextTarget);
          if (isRemoteSyntax && !parsedRemote) {
            return { ok: false, statusCode: 400, error: `Invalid remote targetAgent "${nextTarget}" (expected "<peer>:<agent>")` };
          }
          if (parsedRemote) {
            nextTarget = `${parsedRemote.peer}:${parsedRemote.agent}`;
          }
          if (nextTarget !== sched.targetAgent) {
            sched.targetAgent = nextTarget;
            if (sched.action === 'wake_agent' && params.conversationId === undefined && params.sessionId === undefined) {
              if (parsedRemote) {
                sched.conversationId = '';
              } else if (nextTarget) {
                const resolved = resolveAgentTarget(nextTarget);
                if (resolved) sched.conversationId = resolved.conversationId;
              }
            }
            changed.push('targetAgent');
          }
        }
        if (params.conversationId !== undefined || params.sessionId !== undefined) {
          const nextCid = String(params.conversationId ?? params.sessionId ?? '').trim();
          if (nextCid !== sched.conversationId) {
            sched.conversationId = nextCid;
            changed.push('conversationId');
          }
        }
        if (params.runtime !== undefined || params.adapter !== undefined) {
          const nextRt = normalizeRuntimeName(params.runtime ?? params.adapter ?? '');
          if (nextRt !== (sched.runtime || '')) {
            sched.runtime = nextRt;
            changed.push('runtime');
          }
        }
        if (params.model !== undefined) {
          const nextModel = String(params.model || '').trim();
          if (nextModel !== (sched.model || '')) {
            sched.model = nextModel;
            changed.push('model');
          }
        }
        if (params.fallbackNewConversation !== undefined) {
          const nextFb = parseBool(params.fallbackNewConversation, sched.fallbackNewConversation !== false);
          if (nextFb !== sched.fallbackNewConversation) {
            sched.fallbackNewConversation = nextFb;
            changed.push('fallbackNewConversation');
          }
        }
        if (params.catchUp !== undefined && sched.triggerType !== 'watcher') {
          const nextCu = parseBool(params.catchUp, sched.catchUp !== false);
          if (nextCu !== sched.catchUp) {
            sched.catchUp = nextCu;
            changed.push('catchUp');
          }
        }
        if (params.maxRuns !== undefined) {
          if (params.maxRuns === null || params.maxRuns === '') {
            if (sched.maxRuns !== null) {
              sched.maxRuns = null;
              changed.push('maxRuns');
            }
          } else {
            const n = Number(params.maxRuns);
            if (!Number.isFinite(n) || n < 1) {
              return { ok: false, statusCode: 400, error: 'maxRuns must be a positive integer' };
            }
            const nextMax = Math.floor(n);
            if (nextMax !== sched.maxRuns) {
              sched.maxRuns = nextMax;
              changed.push('maxRuns');
            }
          }
        }
        if (params.deleteOnComplete !== undefined) {
          const nextDel = parseBool(params.deleteOnComplete, Boolean(sched.deleteOnComplete));
          if (nextDel !== Boolean(sched.deleteOnComplete)) {
            sched.deleteOnComplete = nextDel;
            changed.push('deleteOnComplete');
          }
        }
        if (sched.triggerType === 'watcher') {
          if (params.command !== undefined) {
            const nextCmd = String(params.command || '').trim();
            if (!nextCmd) return { ok: false, statusCode: 400, error: 'command cannot be empty for watcher schedules' };
            if (nextCmd !== sched.command) {
              sched.command = nextCmd;
              watcherConfigChanged = true;
              changed.push('command');
            }
          }
          if (params.args !== undefined) {
            try {
              const nextArgs = parseWatcherArgs(params.args);
              if (JSON.stringify(nextArgs) !== JSON.stringify(sched.args || [])) {
                sched.args = nextArgs;
                watcherConfigChanged = true;
                changed.push('args');
              }
            } catch (e) {
              return { ok: false, statusCode: 400, error: `Invalid watcher args: ${e.message}` };
            }
          }
          if (params.cwd !== undefined) {
            const nextCwd = String(params.cwd || '').trim();
            if (nextCwd !== (sched.cwd || '')) {
              sched.cwd = nextCwd;
              watcherConfigChanged = true;
              changed.push('cwd');
            }
          }
          if (params.env !== undefined) {
            try {
              const nextEnv = parseWatcherEnv(params.env);
              if (JSON.stringify(nextEnv) !== JSON.stringify(sched.env || {})) {
                sched.env = nextEnv;
                watcherConfigChanged = true;
                changed.push('env');
              }
            } catch (e) {
              return { ok: false, statusCode: 400, error: `Invalid watcher env: ${e.message}` };
            }
          }
          const rawCooldown = params.minIntervalSeconds !== undefined ? params.minIntervalSeconds : params.cooldownSeconds;
          if (rawCooldown !== undefined && rawCooldown !== null && rawCooldown !== '') {
            const n = Number(rawCooldown);
            if (!Number.isFinite(n) || n < 0) {
              return { ok: false, statusCode: 400, error: 'minIntervalSeconds (cooldownSeconds) must be a non-negative number' };
            }
            if (n !== (Number(sched.minIntervalSeconds) || 0)) {
              sched.minIntervalSeconds = n;
              watcherConfigChanged = true;
              changed.push('minIntervalSeconds');
            }
          }
          if (params.debounceMs !== undefined && params.debounceMs !== null && params.debounceMs !== '') {
            const n = Number(params.debounceMs);
            if (!Number.isFinite(n) || n < 0) {
              return { ok: false, statusCode: 400, error: 'debounceMs must be a non-negative number' };
            }
            const nextDb = Math.round(n);
            if (nextDb !== (Number(sched.debounceMs) || 0)) {
              sched.debounceMs = nextDb;
              watcherConfigChanged = true;
              changed.push('debounceMs');
            }
          }
          if (params.maxEventsPerMinute !== undefined && params.maxEventsPerMinute !== null && params.maxEventsPerMinute !== '') {
            const n = Number(params.maxEventsPerMinute);
            if (!Number.isFinite(n) || n < 0) {
              return { ok: false, statusCode: 400, error: 'maxEventsPerMinute must be a non-negative number' };
            }
            const nextMaxEpm = Math.round(n);
            if (nextMaxEpm !== (Number(sched.maxEventsPerMinute) || 0)) {
              sched.maxEventsPerMinute = nextMaxEpm;
              watcherConfigChanged = true;
              changed.push('maxEventsPerMinute');
            }
          }
        }
        if (params.enabled !== undefined) {
          const nextEnabled = parseBool(params.enabled, Boolean(sched.enabled));
          if (nextEnabled !== wasEnabled) {
            sched.enabled = nextEnabled;
            changed.push('enabled');
            if (nextEnabled) {
              sched.enabledAt = Date.now();
              sched.retryCount = 0;
              sched.nextRetryAt = null;
              if (sched.triggerType === 'watcher') {
                sched.lastStatus = 'running';
                watcherManager.start(sched);
                watcherConfigChanged = false;
              }
            } else if (sched.triggerType === 'watcher') {
              sched.lastStatus = 'paused';
              await watcherManager.stop(sched.id, { remove: false });
              watcherConfigChanged = false;
            }
          }
        }

        if (sched.triggerType === 'watcher' && watcherConfigChanged && sched.enabled) {
          await watcherManager.restart(sched);
        }

        store.upsertSchedule(sched, sched.enabled ? computeNextScheduleRun(sched) : null);
        addLog(`Schedule updated: "${sched.name}" (${changed.length ? changed.join(', ') : 'no changes'})`);
        return { ok: true, updated: changed, schedule: enrichSchedule(sched) };
      }
      return { ok: false, error: `Unknown schedule op "${rawOp}" (use enable, disable, pause, resume, update, run_now, restart, or delete)` };
    },

    inbox(params = {}) {
      const limit = Math.min(200, Math.max(1, Number(params.limit || 40)));
      const idFilter = String(params.id || '').trim();
      const unreadOnly = Boolean(params.unreadOnly);
      const kindFilter = String(params.kind || '').trim().toLowerCase();
      const threadFilter = String(params.threadId || '').trim();
      const participantFilter = String(params.participant || '').trim().replace(/^@+/, '').toLowerCase();
      const queryFilter = String(params.query || '').trim().toLowerCase();
      let items = state.notifications;
      if (idFilter) items = items.filter((n) => n.id === idFilter);
      if (unreadOnly) items = items.filter((n) => !n.read);
      if (kindFilter) items = items.filter((n) => String(n.kind || '').toLowerCase() === kindFilter);
      if (threadFilter) items = items.filter((n) => (n.threadId || n.id) === threadFilter);
      if (participantFilter) {
        items = items.filter((n) => {
          const fields = [n.from, n.to, n.replyTo]
            .map((v) => String(v || '').trim().replace(/^@+/, '').toLowerCase())
            .filter(Boolean);
          return fields.some((f) => f === participantFilter || f.split(/[\s,]+/).includes(participantFilter));
        });
      }
      if (queryFilter) {
        items = items.filter((n) =>
          [n.title, n.subtitle, n.message, n.from, n.to, n.replyTo, n.threadId, n.topic, n.kind, n.messageKind]
            .join(' ')
            .toLowerCase()
            .includes(queryFilter)
        );
      }
      return {
        ok: true,
        unreadCount: state.notifications.filter((n) => !n.read).length,
        total: items.length,
        items: items.slice(0, limit),
      };
    },

    markNotificationsRead(params = {}) {
      const hasIds = Array.isArray(params.ids);
      const idsSet = hasIds
        ? new Set(params.ids.map((x) => String(x || '').trim()).filter(Boolean))
        : null;
      const id = params.id !== undefined && params.id !== null ? String(params.id).trim() : '';
      const fromFilter = params.from !== undefined && params.from !== null
        ? String(params.from).trim().replace(/^@+/, '').toLowerCase()
        : '';
      const threadId = params.threadId !== undefined && params.threadId !== null
        ? String(params.threadId).trim()
        : '';
      const all = parseBool(params.all, false);
      const requireExplicitFilter = parseBool(params.requireExplicitFilter, false);

      const hasAnyFilter = hasIds || Boolean(id) || Boolean(fromFilter) || Boolean(threadId);
      if (requireExplicitFilter && !hasAnyFilter && !all) {
        return {
          ok: false,
          statusCode: 400,
          error: 'markNotificationsRead requires at least one filter: id, ids, from, threadId, or all: true',
        };
      }

      const changedItems = [];
      for (const n of state.notifications) {
        if (n.read) continue;
        if (hasAnyFilter) {
          if (idsSet && !idsSet.has(n.id)) continue;
          if (id && n.id !== id) continue;
          if (fromFilter) {
            const notifFrom = String(n.from || '').trim().replace(/^@+/, '').toLowerCase();
            if (notifFrom !== fromFilter) continue;
          }
          if (threadId && n.threadId !== threadId && n.id !== threadId) continue;
        }
        n.read = true;
        changedItems.push(n);
      }
      if (changedItems.length) store.updateNotificationsBatch(changedItems);
      const unreadCount = state.notifications.filter((n) => !n.read).length;
      const unreadInbox = state.notifications.filter((n) => n.kind === 'user_notification' && !n.read).length;
      return {
        ok: true,
        markedCount: changedItems.length,
        ids: changedItems.map((n) => n.id),
        unreadCount,
        unreadInbox,
      };
    },

    rethreadNotifications(params = {}) {
      const assignments = Array.isArray(params.assignments) ? params.assignments : null;
      if (!assignments) {
        return { ok: false, error: 'assignments array is required' };
      }
      const byId = new Map(state.notifications.map((n) => [n.id, n]));
      let updated = 0;
      const changedItems = [];
      const missing = [];
      for (const entry of assignments) {
        if (!entry || typeof entry !== 'object') continue;
        const id = String(entry.id || '').trim();
        const threadId = String(entry.threadId || '').trim();
        if (!id || !threadId) continue;
        const notif = byId.get(id);
        if (!notif) {
          missing.push(id);
          continue;
        }
        notif.threadId = threadId;
        if (entry.inReplyTo !== undefined) {
          notif.inReplyTo = String(entry.inReplyTo || '').trim();
        }
        changedItems.push(notif);
        updated++;
      }
      if (updated > 0) {
        store.updateNotificationsBatch(changedItems);
        addLog(`Rethreaded ${updated} notification(s)${missing.length ? ` (${missing.length} missing)` : ''}`);
      }
      return { ok: true, updated, missing };
    },

    memorySearch(params = {}) {
      const mode = String(params.mode || 'search').trim().toLowerCase();
      const agent = String(params.agent || '').trim();
      const dirs = params.dirs ?? params.dir ?? [];
      if (mode === 'search') {
        return memoryIndex.search(params.query, {
          agent,
          dirs,
          limit: params.limit,
          full: Boolean(params.full),
        });
      }
      if (mode === 'outline') {
        return memoryIndex.outline({
          agent,
          path: params.path,
          dirs,
        });
      }
      if (mode === 'stats') {
        return memoryIndex.stats({
          agent,
          dirs,
          oversizedLines: params.oversizedLines,
        });
      }
      return { ok: false, statusCode: 400, error: `Unknown memory mode "${mode}" (use "search", "outline", or "stats")` };
    },

    memoryOutline(params = {}) {
      return memoryIndex.outline({
        agent: String(params.agent || '').trim(),
        path: params.path,
        dirs: params.dirs ?? params.dir ?? [],
      });
    },

    memoryStats(params = {}) {
      return memoryIndex.stats({
        agent: String(params.agent || '').trim(),
        dirs: params.dirs ?? params.dir ?? [],
        oversizedLines: params.oversizedLines,
      });
    },

    async peers(params = {}) {
      const op = String(params.op || 'list').trim().toLowerCase();
      if (op === 'status' || op === 'list') {
        if (parseBool(params.fresh, false)) {
          const cfg = getEffectiveFederationConfig();
          const enabledPeers = state.peers.filter((p) => p.enabled !== false);
          await runWithConcurrency(enabledPeers, BOUNDED_CONCURRENCY, async (peer) => {
            const info = await fetchPeerInfo(peer, { timeoutMs: 5000, fromNode: cfg.nodeName });
            const now = Date.now();
            if (info.ok && info.data?.ok !== false) {
              applyPeerInfoUpdate(peer, info.data, now);
              triggerPeerOutboxFlushAsync(peer.name);
            } else {
              peer.lastError = info.error || 'Unreachable';
              peer.updatedAt = now;
              store.upsertPeer(peer);
            }
          });
        }
        if (op === 'status') {
          return {
            ok: true,
            federation: getPublicFederationStatus(),
            peers: state.peers.map(sanitizePeerPublic),
          };
        }
        return {
          ok: true,
          count: state.peers.length,
          federation: getPublicFederationStatus(),
          peers: state.peers.map(sanitizePeerPublic),
        };
      }
      if (op === 'add') {
        const slug = sanitizePeerSlug(params.name);
        if (!slug) return { ok: false, statusCode: 400, error: 'Valid peer name slug is required' };
        const urlRes = normalizePeerUrl(params.url);
        if (!urlRes.ok) return { ok: false, statusCode: 400, error: urlRes.error };
        const token = String(params.token || '').trim();
        if (!token || token.length < 8) {
          return { ok: false, statusCode: 400, error: 'A valid peer Bearer token is required (min 8 chars)' };
        }
        const isNewPeer = !state.peers.some((p) => sanitizePeerSlug(p.name) === slug);
        const peer = upsertPeerState({
          name: slug,
          url: urlRes.url,
          token,
          enabled: params.enabled !== false,
        });

        let pingRes = null;
        if (params.ping !== false) {
          const cfg = getEffectiveFederationConfig();
          const info = await fetchPeerInfo(peer, { timeoutMs: 5000, fromNode: cfg.nodeName });
          const pingNow = Date.now();
          if (info.ok && info.data?.ok !== false) {
            applyPeerInfoUpdate(peer, info.data, pingNow);
            pingRes = {
              ok: true,
              latencyMs: info.latencyMs,
              remoteNodeName: peer.remoteNodeName,
              version: info.data?.version || null,
              agentCount: info.data?.agentCount ?? null,
              quota: peer.quota ? sanitizeQuotaForFederation(peer.quota, pingNow) : null,
            };
          } else {
            peer.lastError = info.error || 'Unreachable';
            peer.updatedAt = pingNow;
            store.upsertPeer(peer);
            pingRes = { ok: false, latencyMs: info.latencyMs, error: peer.lastError };
          }
          if (pingRes.ok) triggerPeerOutboxFlushAsync(peer.name);
        }
        addLog(`Peer "${slug}" saved (${peer.url}${pingRes ? (pingRes.ok ? ', ping ok' : ', ping failed: ' + pingRes.error) : ''})`);
        if (isNewPeer) emitPeerPairedEvent(peer, 'manual');
        return { ok: true, peer: sanitizePeerPublic(peer), ...(pingRes ? { ping: pingRes } : {}) };
      }
      if (op === 'remove' || op === 'delete') {
        const slug = sanitizePeerSlug(params.name);
        if (!slug) return { ok: false, statusCode: 400, error: 'Peer name is required' };
        const idx = state.peers.findIndex((p) => sanitizePeerSlug(p.name) === slug);
        if (idx === -1) return { ok: false, statusCode: 404, error: `Peer "${slug}" not found` };
        const [removed] = state.peers.splice(idx, 1);
        store.deletePeer(removed.name);
        invalidatePeerDiscoveryCache(removed.name);
        const failedOutbox = failQueuedOutboxForPeer(removed.name, 'Peer removed');
        addLog(`Peer "${removed.name}" removed`);
        emitPeerRemovedEvent(removed.name);
        return { ok: true, removed: removed.name, ...(failedOutbox ? { failedOutbox } : {}) };
      }
      if (op === 'update') {
        const slug = sanitizePeerSlug(params.name);
        if (!slug) return { ok: false, statusCode: 400, error: 'Peer name is required' };
        const peer = findConfiguredPeer(slug);
        if (!peer) return { ok: false, statusCode: 404, error: `Peer "${slug}" not found` };
        if (params.url !== undefined && String(params.url).trim()) {
          const urlRes = normalizePeerUrl(params.url);
          if (!urlRes.ok) return { ok: false, statusCode: 400, error: urlRes.error };
          peer.url = urlRes.url;
        }
        if (params.enabled !== undefined) {
          peer.enabled = parseBool(params.enabled, peer.enabled);
        }
        peer.updatedAt = Date.now();
        store.upsertPeer(peer);
        invalidatePeerDiscoveryCache(peer.name);
        let pingRes = null;
        if (params.ping !== false) {
          const cfg = getEffectiveFederationConfig();
          const info = await fetchPeerInfo(peer, { timeoutMs: 5000, fromNode: cfg.nodeName });
          const pingNow = Date.now();
          if (info.ok && info.data?.ok !== false) {
            applyPeerInfoUpdate(peer, info.data, pingNow);
            pingRes = {
              ok: true,
              latencyMs: info.latencyMs,
              remoteNodeName: peer.remoteNodeName,
              version: info.data?.version || null,
              agentCount: info.data?.agentCount ?? null,
              quota: peer.quota ? sanitizeQuotaForFederation(peer.quota, pingNow) : null,
            };
          } else {
            peer.lastError = info.error || 'Unreachable';
            peer.updatedAt = pingNow;
            store.upsertPeer(peer);
            pingRes = { ok: false, latencyMs: info.latencyMs, error: peer.lastError };
          }
          if (pingRes.ok) triggerPeerOutboxFlushAsync(peer.name);
        }
        addLog(`Peer "${peer.name}" updated (${peer.url}${pingRes ? (pingRes.ok ? ', ping ok' : ', ping failed: ' + pingRes.error) : ''})`);
        return { ok: true, peer: sanitizePeerPublic(peer), ...(pingRes ? { ping: pingRes } : {}) };
      }
      if (op === 'ping') {
        const filterName = sanitizePeerSlug(params.name || '');
        const list = filterName
          ? (() => {
              const p = findConfiguredPeer(filterName);
              return p ? [p] : [];
            })()
          : state.peers.filter((p) => p.enabled !== false);
        if (filterName && !list.length) {
          return { ok: false, statusCode: 404, error: `Peer "${filterName}" not found` };
        }
        const cfg = getEffectiveFederationConfig();
        const results = await runWithConcurrency(list, BOUNDED_CONCURRENCY, async (peer) => {
          invalidatePeerDiscoveryCache(peer.name);
          const info = await fetchPeerInfo(peer, { timeoutMs: 5000, fromNode: cfg.nodeName });
          const now = Date.now();
          if (info.ok && info.data?.ok !== false) {
            applyPeerInfoUpdate(peer, info.data, now);
            triggerPeerOutboxFlushAsync(peer.name);
            return {
              name: peer.name,
              url: peer.url,
              ok: true,
              latencyMs: info.latencyMs,
              remoteNodeName: peer.remoteNodeName,
              version: info.data?.version || null,
              agentCount: info.data?.agentCount ?? null,
              queuedCount: store.countQueuedOutboxForPeer(peer.name),
              quota: peer.quota ? sanitizeQuotaForFederation(peer.quota, now) : null,
            };
          }
          peer.lastError = info.error || 'Unreachable';
          peer.updatedAt = now;
          store.upsertPeer(peer);
          return {
            name: peer.name,
            url: peer.url,
            ok: false,
            latencyMs: info.latencyMs,
            error: peer.lastError,
            queuedCount: store.countQueuedOutboxForPeer(peer.name),
          };
        });
        const allOk = results.every((r) => r?.ok);
        return { ok: results.length === 0 ? true : allOk, count: results.length, results };
      }
      if (op === 'outbox') {
        return ops.listOutbox({
          peer: params.peer || params.name || '',
          status: params.status || '',
          limit: params.limit,
        });
      }
      if (op === 'flush') {
        return ops.flushOutbox({
          peer: params.peer || params.name || '',
          force: params.force !== false,
        });
      }
      return { ok: false, statusCode: 400, error: `Unknown peer op "${op}" (use status, list, add, remove, update, ping, outbox, or flush)` };
    },

    listOutbox(params = {}) {
      const peer = sanitizePeerSlug(params.peer || params.name || '');
      const status = String(params.status || '').trim().toLowerCase();
      const limit = Math.min(500, Math.max(1, Number(params.limit) || 100));
      const items = store.listOutbox({ peer, status, limit });
      return {
        ok: true,
        queuedCount: peer ? store.countQueuedOutboxForPeer(peer) : store.countQueuedOutbox(),
        queuedByPeer: store.countQueuedOutboxByPeer(),
        count: items.length,
        items,
      };
    },

    async flushOutbox(params = {}) {
      const peer = sanitizePeerSlug(params.peer || params.name || '');
      const force = params.force !== false;
      return flushOutbox({ peer, force });
    },

    getPairInfo() {
      const cfg = getEffectiveFederationConfig();
      const srv = federationServer.getStatus();
      const { url, port } = getLocalAdvertisedUrl();
      return {
        ok: true,
        enabled: cfg.enabled,
        listening: srv.listening,
        nodeName: cfg.nodeName,
        host: cfg.host,
        port,
        url,
        token: cfg.token,
        pairCommand: `personal-hub peer add ${cfg.nodeName} --url ${url} --token ${cfg.token}`,
      };
    },

    openPairing(params = {}) {
      return openPairingWindow({ ttlMs: params.ttlMs });
    },

    closePairing() {
      closePairingWindow();
      return { ok: true, open: false };
    },

    async joinPeer(params = {}) {
      const rawHost = String(params.url || params.host || '').trim();
      const rawPin = String(params.pin || '').replace(/[\s-]+/g, '').trim();
      if (!rawHost) return { ok: false, statusCode: 400, error: 'Target host or URL is required' };
      if (!/^\d{6}$/.test(rawPin)) {
        return { ok: false, statusCode: 400, error: 'A 6-digit pairing PIN is required' };
      }
      const norm = normalizeHostOrUrl(rawHost);
      if (!norm.ok) return { ok: false, statusCode: 400, error: norm.error };

      const cfg = getEffectiveFederationConfig();
      const { url: localUrl } = getLocalAdvertisedUrl();
      const localSelfUrl = params.selfUrl ? (normalizePeerUrl(params.selfUrl).url || localUrl) : localUrl;
      const fallbackRaw = String(params.fallbackUrl || params.ipUrl || '').trim();
      const fallbackNorm = fallbackRaw ? normalizeHostOrUrl(fallbackRaw) : { ok: false };

      let targetUrlUsed = norm.url;
      let res = await pairWithPeerPin(
        targetUrlUsed,
        {
          pin: rawPin,
          name: cfg.nodeName,
          url: localSelfUrl,
          token: cfg.token,
        },
        { timeoutMs: 8000 }
      );
      if (!res.ok && res.status === 0 && fallbackNorm.ok && fallbackNorm.url !== targetUrlUsed) {
        addLog(`Join target ${targetUrlUsed} unreachable (${res.error}); retrying via fallback ${fallbackNorm.url}`);
        targetUrlUsed = fallbackNorm.url;
        res = await pairWithPeerPin(
          targetUrlUsed,
          {
            pin: rawPin,
            name: cfg.nodeName,
            url: localSelfUrl,
            token: cfg.token,
          },
          { timeoutMs: 8000 }
        );
      }
      if (!res.ok || !res.data?.ok) {
        return {
          ok: false,
          statusCode: res.status || 502,
          error: res.error || res.data?.error || 'PIN pairing failed',
          ...(res.data?.attemptsRemaining !== undefined ? { attemptsRemaining: res.data.attemptsRemaining } : {}),
        };
      }
      const remoteName = sanitizePeerSlug(params.name || res.data.name || '');
      const remoteUrlNorm = normalizePeerUrl(res.data.url || targetUrlUsed);
      const remoteToken = String(res.data.token || '').trim();
      if (!remoteName || !remoteToken) {
        return { ok: false, statusCode: 502, error: 'Remote hub returned incomplete pairing response' };
      }
      const saveUrl = params.preferTargetUrl === false && remoteUrlNorm.ok ? remoteUrlNorm.url : targetUrlUsed;
      const saved = upsertPeerState({
        name: remoteName,
        url: saveUrl,
        token: remoteToken,
        enabled: true,
        remoteNodeName: sanitizeNodeName(res.data.name || remoteName),
        lastSeenAt: Date.now(),
        lastError: null,
      });
      addLog(`Federation PIN mutual pairing joined "${saved.name}" (${saved.url})`);
      emitPeerPairedEvent(saved, 'pin-join');
      return {
        ok: true,
        paired: true,
        peer: sanitizePeerPublic(saved),
        latencyMs: res.latencyMs,
      };
    },

    async scanPeers(params = {}) {
      const cfg = getEffectiveFederationConfig();
      const srv = federationServer.getStatus();
      const hubs = await scanNearbyHubs({
        timeoutMs: params.timeoutMs || 1500,
        port: cfg.discoveryPort,
        excludeNodeName: cfg.nodeName,
        excludePort: srv.port ?? cfg.port,
      });
      const existingByName = new Set(state.peers.map((p) => sanitizePeerSlug(p.name)));
      const existingByRemote = new Set(state.peers.map((p) => sanitizeNodeName(p.remoteNodeName)).filter(Boolean));
      const enriched = hubs.map((h) => ({
        ...h,
        alreadyPaired: existingByName.has(h.nodeName) || existingByRemote.has(h.nodeName),
      }));
      return { ok: true, count: enriched.length, hubs: enriched };
    },

    async sendFile(params = {}) {
      let peerRaw = String(params.peer || '').trim();
      let targetAgent = String(params.targetAgent || params.to || '').trim().replace(/^@+/, '');
      if (peerRaw.includes(':') && !peerRaw.includes('://')) {
        const parsed = parsePeerTarget(peerRaw);
        if (parsed) {
          peerRaw = parsed.peer;
          if (!targetAgent) targetAgent = parsed.agent;
        }
      }
      if (!peerRaw) return { ok: false, statusCode: 400, error: 'peer is required' };
      const peer = findConfiguredPeer(peerRaw);
      if (!peer) {
        return { ok: false, statusCode: 404, error: `Peer "${peerRaw}" not found` };
      }
      if (peer.enabled === false) {
        return { ok: false, statusCode: 400, error: `Peer "${peer.name}" is disabled` };
      }

      const rawSource = String(params.sourcePath || params.path || '').trim();
      if (!rawSource) return { ok: false, statusCode: 400, error: 'sourcePath is required' };
      const absSource = resolve(normalizeWorkspacePath(rawSource));
      if (!existsSync(absSource)) {
        return { ok: false, statusCode: 404, error: `Source file not found: ${absSource}` };
      }
      let st;
      try {
        st = statSync(absSource);
      } catch (err) {
        return { ok: false, statusCode: 400, error: `Cannot stat source file: ${err?.message || err}` };
      }
      if (!st.isFile()) {
        return { ok: false, statusCode: 400, error: `Source path is not a regular file: ${absSource}` };
      }

      const maxBytes = resolveMaxTransferBytes();
      if (st.size > maxBytes) {
        return {
          ok: false,
          statusCode: 413,
          error: `Source file (${st.size} B) exceeds maximum transfer size (${maxBytes} B)`,
        };
      }

      const filename = sanitizeTransferFilename(params.filename || params.name || basename(absSource));
      const transferId = randomUUID();
      const fromAgent = resolveCallerFrom(params);
      const threadId = String(params.threadId || '').trim() || randomUUID();
      const title = String(params.title || `File transfer: ${filename}`).trim();
      const message = String(params.message || '').trim();
      const cfg = getEffectiveFederationConfig();

      let hashInfo;
      try {
        hashInfo = await hashFileStreaming(absSource);
      } catch (err) {
        return { ok: false, statusCode: 500, error: `Failed to hash source file: ${err?.message || err}` };
      }

      const createdAt = Date.now();
      const remoteRes = await sendFileToPeer(peer, {
        sourcePath: absSource,
        filename,
        transferId,
        sha256: hashInfo.sha256,
        bytes: hashInfo.bytes,
        fromNode: cfg.nodeName,
        fromAgent,
        targetAgent,
        threadId,
        title,
        message,
      });

      const completedAt = Date.now();
      const ok = Boolean(remoteRes.ok && remoteRes.data?.ok !== false);
      if (ok) {
        peer.lastSeenAt = completedAt;
        peer.lastError = null;
        if (remoteRes.data?.nodeName) peer.remoteNodeName = sanitizeNodeName(remoteRes.data.nodeName);
      } else {
        peer.lastError = remoteRes.error || remoteRes.data?.error || 'File transfer failed';
      }
      peer.updatedAt = completedAt;
      store.upsertPeer(peer);

      store.upsertTransfer({
        id: transferId,
        direction: 'outgoing',
        peer: peer.name,
        filename,
        localPath: absSource,
        remotePath: remoteRes.data?.path || null,
        bytes: hashInfo.bytes,
        sha256: hashInfo.sha256,
        fromNode: cfg.nodeName,
        fromAgent,
        targetAgent,
        threadId,
        title,
        status: ok ? 'ok' : 'error',
        error: ok ? null : peer.lastError,
        createdAt,
        completedAt,
      });

      if (targetAgent) {
        const targetLabel = `${peer.name}:${targetAgent}`;
        pushNotification({
          kind: 'agent_message',
          messageKind: 'direct',
          topic: 'federation.file',
          from: fromAgent,
          to: targetLabel,
          threadId,
          title,
          subtitle: `[file] ${filename} (${hashInfo.bytes} B) → ${targetLabel}`,
          message: message || `Streamed ${filename} (${hashInfo.bytes} B, sha256 ${hashInfo.sha256.slice(0, 12)}…) to ${targetLabel}.`,
          payload: {
            transferId,
            filename,
            localPath: absSource,
            remotePath: remoteRes.data?.path || null,
            bytes: hashInfo.bytes,
            sha256: hashInfo.sha256,
          },
          delivery: {
            adapter: 'federation',
            fileTransfer: true,
            ok,
            peer: peer.name,
            latencyMs: remoteRes.latencyMs,
            ...(ok ? {} : { error: peer.lastError }),
          },
          read: true,
        });
      }

      addLog(
        `Federated file send "${filename}" (${hashInfo.bytes} B) → ${peer.name}${targetAgent ? ':' + targetAgent : ''}: ${
          ok ? `OK (${remoteRes.latencyMs}ms)` : `FAILED (${peer.lastError})`
        }`
      );
      return {
        ok,
        ...(ok ? {} : { statusCode: remoteRes.status || 502, error: peer.lastError }),
        transferId,
        peer: peer.name,
        filename,
        sourcePath: absSource,
        remotePath: remoteRes.data?.path || null,
        bytes: hashInfo.bytes,
        sha256: hashInfo.sha256,
        latencyMs: remoteRes.latencyMs,
        delivered: Boolean(remoteRes.data?.delivered),
        targetAgent: targetAgent || null,
        threadId,
        ...(remoteRes.data?.deliveryError ? { deliveryError: remoteRes.data.deliveryError } : {}),
      };
    },

    listTransfers(params = {}) {
      const limit = Math.min(200, Math.max(1, Number(params.limit || 50)));
      const transfers = store.listTransfers(limit);
      return { ok: true, count: transfers.length, transfers };
    },

    reload() {
      addLog('Graceful reload requested; stopping watchers, checkpointing SQLite WAL, and exiting for supervisor restart');
      store.checkpoint();
      setTimeout(async () => {
        try { await watcherManager.stopAll(); } catch {}
        stop({ flush: true });
        if (onExit) onExit(0);
        else process.exit(0);
      }, 100);
      return { ok: true, reloading: true, bootId: BOOT_ID, pid: process.pid };
    },

    async tick(params = {}) {
      await schedulerTick({ nowMs: params?.nowMs });
      return { ok: true, counts: ops.status().counts };
    },
  };

  function handleRpcRequest(req, res) {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Malformed URL' }));
      return;
    }
    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ops.status()));
      return;
    }
    if (req.method === 'POST' && pathname === '/rpc') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        try {
          const parsed = body ? JSON.parse(body) : {};
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'RPC body must be a JSON object' }));
            return;
          }
          const { op, params } = parsed;
          if (!op || !Object.prototype.hasOwnProperty.call(ops, op)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: `Unknown op "${op}"` }));
            return;
          }
          const result = op === 'status'
            ? await ops.getStatusLive(params || {})
            : (op === 'getQuota'
                ? await ops.getQuotaLive(params || {})
                : await ops[op](params || {}));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }

  function bindIpcSocket() {
    try {
      if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH);
    } catch {}

    const ipc = createHttpServer(handleRpcRequest);
    ipc.listen(SOCK_PATH, () => {
      try { chmodSync(SOCK_PATH, 0o600); } catch {}
      addLog(`IPC Unix socket listening at ${SOCK_PATH} (adapter: ${activeAdapter.name})`);
    });

    ipcServerRef = ipc;
    if (!cleanupRegistered) {
      cleanupRegistered = true;
      const cleanup = () => {
        try { watcherManager.stopAll({ force: true }); } catch {}
        try { if (ipcServerRef && existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH); } catch {}
      };
      const shutdown = () => {
        Promise.resolve(watcherManager.stopAll())
          .catch(() => {})
          .finally(() => {
            stop();
            if (onExit) onExit(0);
            else process.exit(0);
          });
      };
      process.on('exit', cleanup);
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    }
    return ipc;
  }

  function startIpcServer() {
    if (ipcServerRef) return ipcServerRef;
    const sockBytes = Buffer.byteLength(SOCK_PATH);
    const maxSockBytes = process.platform === 'darwin' ? 104 : (process.platform === 'linux' ? 108 : null);
    if (maxSockBytes && sockBytes >= maxSockBytes) {
      const osName = process.platform === 'darwin' ? 'macOS' : 'Linux';
      throw new Error(
        `IPC Unix socket path is ${sockBytes} bytes, exceeding ${osName}'s ${maxSockBytes}-byte sockaddr_un limit: "${SOCK_PATH}". Use a shorter PERSONAL_HUB_DATA_DIR or --data-dir (e.g. "/tmp/personal-hub-test").`
      );
    }
    if (existsSync(SOCK_PATH)) {
      return probeLiveDaemon(SOCK_PATH).then((probe) => {
        if (probe.alive) {
          const detail = [
            probe.pid ? `pid ${probe.pid}` : null,
            probe.bootId ? `bootId ${probe.bootId}` : null,
          ].filter(Boolean).join(', ');
          throw new Error(
            `Personal Hub daemon already running on ${SOCK_PATH}${detail ? ` (${detail})` : ''}. Refusing to overwrite live socket.`
          );
        }
        return bindIpcSocket();
      });
    }
    return bindIpcSocket();
  }

  function startScheduler({ initialDelayMs = 3000 } = {}) {
    watcherManager.syncSchedules(state.schedules);
    startFederation().catch(() => {});
    if (typeof activeAdapter.fetchLiveQuota === 'function') {
      activeAdapter.fetchLiveQuota({ dataDir: DATA_DIR }).catch(() => {});
    }
    if (!tickTimerRef) {
      tickTimerRef = setInterval(() => {
        schedulerTick().catch((e) => addLog(`Scheduler tick error: ${e.message}`));
      }, tickIntervalMs);
    }
    if (initialDelayMs !== null && initialDelayMs >= 0 && !initialTickTimerRef) {
      initialTickTimerRef = setTimeout(() => {
        initialTickTimerRef = null;
        schedulerTick().catch((e) => addLog(`Initial scheduler tick error: ${e.message}`));
      }, initialDelayMs);
    }
  }

  function stop({ flush = true } = {}) {
    hubStopped = true;
    for (const t of wakeRetryTimers) clearTimeout(t);
    wakeRetryTimers.clear();
    pendingForceFlushPeers.clear();
    inFlightInboundDeliveries.clear();
    closePairingWindow();
    peerDiscoveryCache.clear();
    inFlightPeerDiscovery.clear();
    try { lanDiscoveryResponder?.stop(); } catch {}
    lanDiscoveryResponder = null;
    try { federationServer.stop(); } catch {}
    try { watcherManager.stopAll(); } catch {}
    try { memoryIndex.close(); } catch {}
    if (tickTimerRef) {
      clearInterval(tickTimerRef);
      tickTimerRef = null;
    }
    if (initialTickTimerRef) {
      clearTimeout(initialTickTimerRef);
      initialTickTimerRef = null;
    }
    try { ipcServerRef?.close(); } catch {}
    ipcServerRef = null;
    try { if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH); } catch {}
    try { store.close({ checkpoint: flush }); } catch {}
  }

  return {
    ops,
    startIpcServer,
    startScheduler,
    startFederation,
    getFederationStatus: getPublicFederationStatus,
    getFederationStats: () => federationServer.getStats(),
    schedulerTick,
    handleRpcRequest,
    stop,
    addLog,
    getDataDir: () => DATA_DIR,
    getSocketPath: () => SOCK_PATH,
    getStorage: () => store.storage,
    getStoragePath: () => store.dbPath,
    getAdapter: () => activeAdapter,
    getAvailableRuntimes: () => adapterRegistry.listRuntimes(),
  };
}
