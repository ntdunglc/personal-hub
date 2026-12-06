// Personal Hub Sidecar — Always-on Antigravity sidecar providing:
//   1. Persistent cron, one-shot, and event-triggered wake-ups (survives restarts)
//   2. Notification router: macOS Notification Center banners + Hub inbox + agent-to-agent wakes
//   3. Long-running agent registry, heartbeats, peer discovery, and topic pub/sub
//   4. Aux-pane Web UI via SidecarApp + owner-only Unix domain socket IPC for personal_hub_mcp

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import {
  computeNextCronRun,
  getZonedParts,
  matchesCron,
  matchTopic,
  parseCron,
} from './cron.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_DIR =
  process.env.PERSONAL_HUB_DATA_DIR ||
  join(homedir(), '.gemini', 'antigravity', 'personal-hub');
const STATE_FILE = join(DATA_DIR, 'state.json');
const SOCK_PATH = join(DATA_DIR, 'hub.sock');
const DEFAULT_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York';
const STARTED_AT = Date.now();
const BOOT_ID = randomUUID();

mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// State persistence (atomic rename writes)
// ---------------------------------------------------------------------------
function defaultState() {
  const now = Date.now();
  return {
    version: 1,
    agents: {},
    schedules: [],
    notifications: [
      {
        id: randomUUID(),
        kind: 'event',
        topic: 'hub.boot',
        from: 'personal-hub',
        to: 'user',
        title: 'Personal Hub initialized',
        subtitle: 'Ready for agents, schedules & notifications',
        message: 'Personal Hub initialized.',
        read: false,
        createdAt: now,
      },
    ],
    logs: [],
  };
}

let state = loadState();
function loadState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return {
      version: 1,
      agents: parsed.agents || {},
      schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [],
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
    };
  } catch {
    const init = defaultState();
    writeStateNow(init);
    return init;
  }
}

let saveTimer = null;
function writeStateNow(s = state) {
  const tmp = STATE_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  renameSync(tmp, STATE_FILE);
}
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeStateNow(state);
    } catch (e) {
      console.error('[personal-hub] failed to save state:', e);
    }
  }, 120);
}
function flushStateNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    writeStateNow(state);
  } catch (e) {
    console.error('[personal-hub] failed to flush state:', e);
  }
}

function addLog(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(`[personal-hub] ${line}`);
  state.logs = [line, ...(state.logs || [])].slice(0, 250);
  saveState();
}

function pushNotification(entry) {
  const item = {
    id: randomUUID(),
    kind: entry.kind || 'user_notification',
    ...(entry.messageKind ? { messageKind: entry.messageKind } : {}),
    topic: entry.topic || '',
    from: entry.from || 'personal-hub',
    to: entry.to || 'user',
    title: String(entry.title || 'Personal Hub'),
    subtitle: String(entry.subtitle || ''),
    message: String(entry.message || ''),
    payload: entry.payload ?? null,
    delivery: entry.delivery ?? null,
    read: Boolean(entry.read),
    createdAt: Date.now(),
  };
  state.notifications = [item, ...(state.notifications || [])].slice(0, 200);
  saveState();
  return item;
}

// ---------------------------------------------------------------------------
// Documented external actions: agentapi CLI & native macOS osascript
// ---------------------------------------------------------------------------
function execFileAsync(file, args, { timeoutMs = 45000, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? err.message : null,
      });
    });
  });
}

function getAgentApiInvoker() {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe) return { file: exe, prefix: ['agentapi'] };
  const bin = join(homedir(), '.gemini', 'antigravity', 'bin', 'agentapi');
  if (existsSync(bin)) return { file: bin, prefix: [] };
  return { file: 'agentapi', prefix: [] };
}

async function agentApiSendMessage(conversationId, message, { title } = {}) {
  const { file, prefix } = getAgentApiInvoker();
  const args = [...prefix, 'send-message'];
  if (title) args.push('--title', String(title));
  args.push(String(conversationId), String(message));
  const res = await execFileAsync(file, args, { timeoutMs: 45000 });
  if (!res.ok) {
    return { ok: false, error: (res.stderr || res.stdout || res.error || 'agentapi send-message failed').trim() };
  }
  let parsed = {};
  try {
    if (res.stdout.trim()) parsed = JSON.parse(res.stdout.trim());
  } catch {
    parsed = { raw: res.stdout.trim() };
  }
  return { ok: true, result: parsed };
}

async function agentApiNewConversation(prompt, { model = 'flash', title, profile } = {}) {
  const { file, prefix } = getAgentApiInvoker();
  const args = [...prefix, 'new-conversation'];
  if (model) args.push(`--model=${model}`);
  if (title) args.push(`--title=${title}`);
  if (profile) args.push(`--profile=${profile}`);
  args.push(String(prompt));
  const res = await execFileAsync(file, args, { timeoutMs: 60000 });
  const combined = `${res.stdout}\n${res.stderr}`;
  const m = combined.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (!res.ok) {
    return { ok: false, conversationId: m ? m[0] : null, error: (res.stderr || res.stdout || res.error || 'agentapi new-conversation failed').trim() };
  }
  return { ok: true, conversationId: m ? m[0] : null, output: res.stdout.trim() };
}

async function agentApiGetMetadata(conversationId) {
  const { file, prefix } = getAgentApiInvoker();
  const res = await execFileAsync(file, [...prefix, 'get-conversation-metadata', String(conversationId)], { timeoutMs: 20000 });
  if (!res.ok) return { ok: false, error: (res.stderr || res.error || '').trim() };
  try {
    return { ok: true, metadata: res.stdout.trim() ? JSON.parse(res.stdout.trim()) : {} };
  } catch {
    return { ok: true, metadata: { raw: res.stdout.trim() } };
  }
}

// Native macOS notification via AppleScript `on run argv` (immune to quote/shell injection)
async function sendMacOsNotification({ title = 'Personal Hub', subtitle = '', message = '', sound = 'Glass' } = {}) {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'macOS notifications only supported on darwin' };
  }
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

  const res = await execFileAsync('osascript', [
    '-e', script,
    '--',
    String(message || title),
    String(title || 'Personal Hub'),
    String(subtitle || ''),
    String(sound || ''),
  ], { timeoutMs: 10000 });

  return res.ok ? { ok: true } : { ok: false, error: (res.stderr || res.error || 'osascript failed').trim() };
}

// ---------------------------------------------------------------------------
// Core Hub Operations (shared by Web UI, Unix socket IPC, and Scheduler)
// ---------------------------------------------------------------------------
const VALID_AGENT_TYPES = new Set(['chief-of-staff', 'long-running', 'worker']);
const VALID_MESSAGE_KINDS = new Set(['direct', 'report', 'delegation', 'onboarding', 'handoff', 'query']);
const MAX_HANDOFF_HISTORY = 50;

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

function computeDirectReports(agent, allAgents) {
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

function enrichAgent(a) {
  const allAgents = Object.values(state.agents);
  const now = Date.now();
  const ageMs = now - (a.lastHeartbeatAt || a.registeredAt || now);
  const ttlMs = (a.ttlMinutes || 120) * 60 * 1000;
  const effectiveStatus = a.status === 'offline' ? 'offline' : (ageMs > ttlMs ? 'stale' : (a.status || 'online'));
  return {
    ...a,
    agentType: a.agentType || 'long-running',
    reportsTo: a.reportsTo || '',
    homeDir: a.homeDir || '',
    capabilities: Array.isArray(a.capabilities) ? a.capabilities : [],
    projectId: a.projectId || '',
    discoverable: a.discoverable !== false,
    generation: Number(a.generation) || 1,
    previousConversationId: a.previousConversationId || '',
    handoffHistory: Array.isArray(a.handoffHistory) ? a.handoffHistory : [],
    stretchStartedAt: a.stretchStartedAt || a.registeredAt || now,
    directReports: computeDirectReports(a, allAgents),
    effectiveStatus,
    lastSeenAgoMs: ageMs,
  };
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
  // If raw looks like a UUID conversationId, allow direct delivery
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return { name: raw.slice(0, 8), conversationId: raw, unregistered: true };
  }
  return null;
}

const ops = {
  status() {
    const agents = Object.values(state.agents).map(enrichAgent);
    const activeSchedules = state.schedules.filter((s) => s.enabled).length;
    const unreadNotifications = state.notifications.filter((n) => !n.read).length;
    return {
      ok: true,
      running: true,
      bootId: BOOT_ID,
      startedAt: STARTED_AT,
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      dataDir: DATA_DIR,
      socketPath: SOCK_PATH,
      timezone: DEFAULT_TZ,
      counts: {
        agents: agents.length,
        onlineAgents: agents.filter((a) => a.effectiveStatus === 'online' || a.effectiveStatus === 'idle' || a.effectiveStatus === 'busy').length,
        schedules: state.schedules.length,
        activeSchedules,
        notifications: state.notifications.length,
        unreadNotifications,
      },
    };
  },

  getState() {
    return {
      ...ops.status(),
      agents: Object.values(state.agents)
        .map(enrichAgent)
        .sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0)),
      schedules: state.schedules.map((s) => ({
        ...s,
        nextRunAt: computeNextScheduleRun(s),
      })),
      notifications: state.notifications.slice(0, 100),
      logs: state.logs.slice(0, 60),
    };
  },

  registerAgent(params = {}) {
    const conversationId = String(params.conversationId || '').trim();
    const rawName = String(params.name || '').trim();
    if (!conversationId) {
      return { ok: false, error: 'conversationId is required (pass conversationId or set ANTIGRAVITY_CONVERSATION_ID)' };
    }
    const name = slugify(rawName || `agent-${conversationId.slice(0, 8)}`);
    if (!name) return { ok: false, error: 'Valid agent name is required' };

    const now = Date.now();
    const prev = state.agents[name] || {};

    let agentType = prev.agentType || 'long-running';
    if (params.agentType !== undefined && String(params.agentType).trim() !== '') {
      const candidate = String(params.agentType).trim().toLowerCase();
      if (!VALID_AGENT_TYPES.has(candidate)) {
        return { ok: false, error: 'agentType must be "chief-of-staff", "long-running", or "worker"' };
      }
      agentType = candidate;
    }

    const reportsTo = params.reportsTo !== undefined
      ? String(params.reportsTo).trim().replace(/^@+/, '')
      : (prev.reportsTo || '');

    // Enforce 3-tier maximum hierarchy: chief-of-staff -> long-running -> worker
    if (agentType === 'chief-of-staff' && reportsTo) {
      return {
        ok: false,
        error: 'chief-of-staff must be top-level and cannot set reportsTo (3-tier hierarchy limit: chief-of-staff -> long-running -> worker)',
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
        const managerType = manager.agentType || 'long-running';
        if (agentType === 'long-running' && managerType !== 'chief-of-staff') {
          return {
            ok: false,
            error: `long-running agent "${name}" may only report to a chief-of-staff (not ${managerType} "${manager.name}") — 3-tier hierarchy limit: chief-of-staff -> long-running -> worker`,
          };
        }
        if (agentType === 'worker' && managerType !== 'chief-of-staff' && managerType !== 'long-running') {
          return {
            ok: false,
            error: `worker agent "${name}" cannot report to another ${managerType} ("${manager.name}") — 3-tier hierarchy limit: chief-of-staff -> long-running -> worker`,
          };
        }
      }
    }

    const capabilities = params.capabilities !== undefined
      ? normalizeList(params.capabilities)
      : (prev.capabilities || []);
    const projectId = params.projectId !== undefined
      ? String(params.projectId).trim()
      : (prev.projectId || '');
    const discoverable = parseBool(
      params.discoverable,
      prev.discoverable !== undefined ? Boolean(prev.discoverable) : true
    );

    const requestedHomeDir = params.homeDir !== undefined ? normalizeWorkspacePath(params.homeDir) : '';
    let homeDir = requestedHomeDir || prev.homeDir || '';
    if (!homeDir && (agentType === 'chief-of-staff' || agentType === 'long-running')) {
      homeDir = join(DATA_DIR, 'agents', name);
    }
    if (homeDir) {
      const rel = relative(DATA_DIR, homeDir);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        try {
          mkdirSync(homeDir, { recursive: true });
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

    const agent = {
      name,
      displayName: rawName || prev.displayName || name,
      conversationId,
      agentType,
      reportsTo,
      homeDir,
      capabilities,
      projectId,
      discoverable,
      generation,
      previousConversationId,
      handoffHistory,
      stretchStartedAt,
      role: String(params.role ?? prev.role ?? 'Long-running Agent').trim(),
      description: String(params.description ?? prev.description ?? '').trim(),
      tags: params.tags !== undefined ? normalizeList(params.tags) : (prev.tags || []),
      subscriptions: params.subscriptions !== undefined ? normalizeList(params.subscriptions) : (prev.subscriptions || []),
      workspace: String(params.workspace ?? prev.workspace ?? '').trim(),
      status: String(params.status || prev.status || 'online').trim().toLowerCase(),
      ttlMinutes: Number(params.ttlMinutes || prev.ttlMinutes || 120),
      metadata: params.metadata !== undefined ? params.metadata : (prev.metadata || {}),
      registeredAt: prev.registeredAt || now,
      lastHeartbeatAt: now,
    };
    state.agents[name] = agent;
    saveState();
    addLog(`Agent registered/heartbeat: "${name}" (${conversationId.slice(0, 8)}…) [${agent.agentType}/${agent.status}]`);
    return { ok: true, agent: enrichAgent(agent) };
  },

  handoffAgent(params = {}) {
    const rawName = String(params.name || '').trim().replace(/^@+/, '');
    const slug = slugify(rawName);
    if (!slug) return { ok: false, error: 'name is required' };
    const prev = state.agents[slug];
    if (!prev) return { ok: false, error: `Agent "${rawName}" not found in registry` };

    const newConversationId = String(params.newConversationId || '').trim();
    if (!newConversationId) return { ok: false, error: 'newConversationId is required' };
    if (newConversationId.toLowerCase() === String(prev.conversationId || '').trim().toLowerCase()) {
      return { ok: false, error: 'newConversationId must differ from current conversationId' };
    }

    const oldConversationIdParam = String(params.oldConversationId || '').trim();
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

    const migratedSchedules = [];
    if (migrateSchedules) {
      for (const s of state.schedules) {
        const matchesConv = Boolean(oldId && s.conversationId === oldId);
        const matchesTarget = Boolean(s.targetAgent && slugify(s.targetAgent) === slug);
        if (!matchesConv && !matchesTarget) continue;
        s.conversationId = newConversationId;
        let promptUpdated = false;
        if (typeof s.prompt === 'string' && oldId && s.prompt.includes(oldId)) {
          s.prompt = s.prompt.split(oldId).join(newConversationId);
          promptUpdated = true;
        }
        migratedSchedules.push({ id: s.id, name: s.name, promptUpdated });
      }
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
    flushStateNow();
    return { ok: true, agent: enrichAgent(updated), handoff: chain.entry, migratedSchedules };
  },

  unregisterAgent(params = {}) {
    const target = String(params.name || params.conversationId || '').trim();
    if (!target) return { ok: false, error: 'name or conversationId is required' };
    const found = resolveAgentTarget(target);
    if (!found || found.unregistered) return { ok: false, error: `Agent "${target}" not found` };
    delete state.agents[found.name];
    saveState();
    addLog(`Agent unregistered: "${found.name}"`);
    return { ok: true, removed: found.name };
  },

  discoverAgents(params = {}) {
    let list = Object.values(state.agents).map(enrichAgent);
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

    if (!includeHidden) list = list.filter((a) => a.discoverable !== false);
    if (agentType) list = list.filter((a) => (a.agentType || 'long-running').toLowerCase() === agentType);
    if (reportsToFilter) {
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
      list = list.filter((a) => normalizeWorkspacePath(a.workspace) === workspaceFilter);
    }
    if (projectId) {
      list = list.filter((a) => String(a.projectId || '').trim() === projectId);
    }
    if (tag) list = list.filter((a) => (a.tags || []).some((t) => t.toLowerCase() === tag));
    if (status) list = list.filter((a) => a.effectiveStatus === status || a.status === status);
    if (sub) list = list.filter((a) => (a.subscriptions || []).some((pat) => matchTopic(pat, sub)));
    if (q) {
      list = list.filter((a) =>
        [
          a.name,
          a.displayName,
          a.agentType,
          a.reportsTo,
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
    list.sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0));
    return { ok: true, count: list.length, agents: list };
  },

  async inspectAgentMetadata(params = {}) {
    const target = resolveAgentTarget(params.target || params.name || params.conversationId);
    if (!target) return { ok: false, error: 'Target agent not found' };
    const meta = await agentApiGetMetadata(target.conversationId);
    return { ok: meta.ok, agent: target.unregistered ? null : enrichAgent(target), ...meta };
  },

  async sendToAgent(params = {}) {
    const target = resolveAgentTarget(params.target || params.name || params.conversationId);
    const message = String(params.message || '').trim();
    if (!target) return { ok: false, error: `Target agent "${params.target || ''}" not found in registry` };
    if (!message) return { ok: false, error: 'message is required' };

    const kind = String(params.kind || 'direct').trim().toLowerCase();
    if (!VALID_MESSAGE_KINDS.has(kind)) {
      return { ok: false, error: 'kind must be "direct", "report", "delegation", "onboarding", "handoff", or "query"' };
    }
    const topic = String(params.topic || `agent.${kind}`).trim();
    const from = String(params.from || 'personal-hub').trim();
    const title = String(params.title || `Message from ${from}`).trim();
    const envelope = `[Personal Hub Message]\nKind: ${kind}\nFrom: ${from}\nTo: ${target.name} (${target.conversationId})\nTitle: ${title}\n\n${message}`;

    const delivery = await agentApiSendMessage(target.conversationId, envelope, { title });
    const record = pushNotification({
      kind: 'agent_message',
      messageKind: kind,
      topic,
      from,
      to: target.name,
      title,
      subtitle: `[${kind}] → ${target.name} (${target.conversationId.slice(0, 8)}…)`,
      message,
      delivery,
      read: true,
    });
    addLog(`Message [${kind}] ${from} → ${target.name}: ${delivery.ok ? 'DELIVERED' : 'FAILED (' + delivery.error + ')'}`);
    return { ok: delivery.ok, target: target.name, conversationId: target.conversationId, kind, topic, delivery, notification: record };
  },

  async notifyUser(params = {}) {
    const title = String(params.title || 'Personal Hub').trim();
    const subtitle = String(params.subtitle || '').trim();
    const message = String(params.message || '').trim();
    const sound = params.sound === undefined ? 'Glass' : String(params.sound);
    const from = String(params.from || 'personal-hub').trim();
    if (!message) return { ok: false, error: 'message is required' };

    const mac = params.macos === false
      ? { ok: true, skipped: true }
      : await sendMacOsNotification({ title, subtitle, message, sound });

    const record = pushNotification({
      kind: 'user_notification',
      topic: params.topic || 'user.notify',
      from,
      to: 'user',
      title,
      subtitle,
      message,
      delivery: { macos: mac },
      read: false,
    });
    addLog(`User notification [${title}]: ${mac.ok ? 'sent' : 'failed (' + mac.error + ')'}`);
    return { ok: true, macos: mac, notification: record };
  },

  async emitEvent(params = {}) {
    const topic = String(params.topic || '').trim();
    if (!topic) return { ok: false, error: 'topic is required' };
    const from = String(params.from || 'personal-hub').trim();
    const title = String(params.title || `Event: ${topic}`).trim();
    const message = String(params.message || '').trim();
    const payload = params.payload ?? null;
    const notifyUserFlag = Boolean(params.notifyUser);

    const deliveries = [];

    // 1. Optional user macOS notification
    if (notifyUserFlag) {
      const mac = await sendMacOsNotification({
        title,
        subtitle: `Topic: ${topic}`,
        message: message || JSON.stringify(payload || {}),
        sound: params.sound ?? 'Ping',
      });
      deliveries.push({ target: 'user (macOS)', ...mac });
    }

    // 2. Wake all registered agents subscribed to matching topic patterns
    const subscribers = Object.values(state.agents).filter(
      (a) => a.status !== 'offline' && (a.subscriptions || []).some((pat) => matchTopic(pat, topic))
    );
    for (const agent of subscribers) {
      const body = [
        `[Personal Hub Event]`,
        `Topic: ${topic}`,
        `From: ${from}`,
        `Title: ${title}`,
        message ? `\n${message}` : '',
        payload ? `\nPayload:\n${JSON.stringify(payload, null, 2)}` : '',
      ].filter(Boolean).join('\n');
      const res = await agentApiSendMessage(agent.conversationId, body, { title: `[${topic}] ${title}` });
      deliveries.push({ target: `agent:${agent.name}`, conversationId: agent.conversationId, ...res });
    }

    // 3. Fire any enabled event-triggered schedules matching this topic
    const eventSchedules = state.schedules.filter(
      (s) => s.enabled && s.triggerType === 'event' && matchTopic(s.eventTopic, topic)
    );
    for (const sched of eventSchedules) {
      const res = await executeSchedule(sched, {
        reason: `event:${topic}`,
        eventContext: { topic, from, title, message, payload },
      });
      deliveries.push({ target: `schedule:${sched.name}`, ...res });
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
    const action = String(params.action || 'wake_agent').trim().toLowerCase();
    if (!name) return { ok: false, error: 'name is required' };
    if (!['cron', 'once', 'event'].includes(triggerType)) {
      return { ok: false, error: 'triggerType must be "cron", "once", or "event"' };
    }
    if (!['wake_agent', 'new_conversation', 'notify_user'].includes(action)) {
      return { ok: false, error: 'action must be "wake_agent", "new_conversation", or "notify_user"' };
    }

    const timezone = String(params.timezone || DEFAULT_TZ).trim();
    let cron = '';
    let runAt = '';
    let eventTopic = '';

    if (triggerType === 'cron') {
      cron = String(params.cron || '').trim();
      try {
        parseCron(cron);
      } catch (e) {
        return { ok: false, error: `Invalid cron expression: ${e.message}` };
      }
    } else if (triggerType === 'once') {
      runAt = String(params.runAt || '').trim();
      const ts = Date.parse(runAt);
      if (Number.isNaN(ts)) return { ok: false, error: `Invalid ISO timestamp for runAt: "${runAt}"` };
      runAt = new Date(ts).toISOString();
    } else if (triggerType === 'event') {
      eventTopic = String(params.eventTopic || '').trim();
      if (!eventTopic) return { ok: false, error: 'eventTopic is required for event-triggered schedules' };
    }

    const prompt = String(params.prompt || params.message || '').trim();
    if (!prompt) return { ok: false, error: 'prompt (or message) is required' };

    const targetAgent = String(params.targetAgent || '').trim();
    let conversationId = String(params.conversationId || '').trim();
    if (action === 'wake_agent' && !conversationId && targetAgent) {
      const resolved = resolveAgentTarget(targetAgent);
      if (resolved) conversationId = resolved.conversationId;
    }
    if (action === 'wake_agent' && !conversationId && !targetAgent) {
      return { ok: false, error: 'wake_agent requires targetAgent (registered agent name) or conversationId' };
    }

    const sched = {
      id: params.id ? slugify(params.id) : `${slugify(name)}-${randomUUID().slice(0, 6)}`,
      name,
      enabled: params.enabled !== false,
      triggerType,
      cron,
      timezone,
      runAt,
      eventTopic,
      action,
      targetAgent,
      conversationId,
      fallbackNewConversation: params.fallbackNewConversation !== false,
      model: String(params.model || 'flash').trim(),
      title: String(params.title || name).trim(),
      prompt,
      sound: String(params.sound ?? 'Glass'),
      maxRuns: params.maxRuns ? Number(params.maxRuns) : (triggerType === 'once' ? 1 : null),
      runCount: 0,
      catchUp: params.catchUp !== false,
      retryCount: 0,
      nextRetryAt: null,
      lastRunAt: null,
      lastBucket: null,
      lastStatus: 'pending',
      lastError: null,
      createdAt: Date.now(),
    };

    state.schedules.unshift(sched);
    saveState();
    addLog(`Schedule created: "${sched.name}" (${triggerType} → ${action})`);
    return { ok: true, schedule: { ...sched, nextRunAt: computeNextScheduleRun(sched) } };
  },

  listSchedules() {
    return {
      ok: true,
      count: state.schedules.length,
      schedules: state.schedules.map((s) => ({ ...s, nextRunAt: computeNextScheduleRun(s) })),
    };
  },

  async manageSchedule(params = {}) {
    const key = String(params.id || params.name || '').trim();
    const op = String(params.op || '').trim().toLowerCase();
    const idx = state.schedules.findIndex((s) => s.id === key || s.name.toLowerCase() === key.toLowerCase());
    if (idx === -1) return { ok: false, error: `Schedule "${key}" not found` };
    const sched = state.schedules[idx];

    if (op === 'enable') {
      sched.enabled = true;
      sched.enabledAt = Date.now();
      sched.retryCount = 0;
      sched.nextRetryAt = null;
      saveState();
      addLog(`Schedule enabled: "${sched.name}"`);
      return { ok: true, schedule: sched };
    }
    if (op === 'disable') {
      sched.enabled = false;
      saveState();
      addLog(`Schedule disabled: "${sched.name}"`);
      return { ok: true, schedule: sched };
    }
    if (op === 'delete') {
      state.schedules.splice(idx, 1);
      saveState();
      addLog(`Schedule deleted: "${sched.name}"`);
      return { ok: true, deleted: sched.id };
    }
    if (op === 'run_now') {
      sched.retryCount = 0;
      sched.nextRetryAt = null;
      const res = await executeSchedule(sched, { reason: 'manual' });
      return { ok: res.ok, schedule: sched, execution: res };
    }
    return { ok: false, error: `Unknown schedule op "${op}" (use enable, disable, run_now, or delete)` };
  },

  inbox(params = {}) {
    const limit = Math.min(200, Math.max(1, Number(params.limit || 40)));
    const unreadOnly = Boolean(params.unreadOnly);
    let items = state.notifications;
    if (unreadOnly) items = items.filter((n) => !n.read);
    return { ok: true, unreadCount: state.notifications.filter((n) => !n.read).length, items: items.slice(0, limit) };
  },

  markNotificationsRead(params = {}) {
    const id = params.id ? String(params.id) : null;
    for (const n of state.notifications) {
      if (!id || n.id === id) n.read = true;
    }
    saveState();
    return { ok: true };
  },

  reload() {
    addLog('Graceful reload requested; flushing state and exiting for supervisor restart');
    flushStateNow();
    setTimeout(() => {
      try { ipcServerRef?.close(); } catch {}
      try { if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH); } catch {}
      process.exit(0);
    }, 100);
    return { ok: true, reloading: true, bootId: BOOT_ID, pid: process.pid };
  },

  async tick() {
    await schedulerTick();
    return { ok: true, counts: ops.status().counts };
  },
};

// ---------------------------------------------------------------------------
// Scheduler engine (15-second tick loop, survives restarts via state.json)
// ---------------------------------------------------------------------------
function computeNextScheduleRun(s) {
  if (!s.enabled) return null;
  if (s.maxRuns && s.runCount >= s.maxRuns) return null;
  if (s.triggerType === 'once') {
    const ts = Date.parse(s.runAt);
    return Number.isNaN(ts) ? null : ts;
  }
  if (s.triggerType === 'cron') {
    return computeNextCronRun(s.cron, s.timezone || DEFAULT_TZ, Date.now());
  }
  return null;
}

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
  saveState();

  try {
    let promptText = sched.prompt;
    if (eventContext) {
      promptText += `\n\n[Triggered by Event "${eventContext.topic}" from ${eventContext.from}]\nTitle: ${eventContext.title}\nMessage: ${eventContext.message || ''}${eventContext.payload ? '\nPayload: ' + JSON.stringify(eventContext.payload) : ''}`;
    }

    let result;
    if (sched.action === 'notify_user') {
      result = await ops.notifyUser({
        from: `schedule:${sched.name}`,
        topic: `schedule.${sched.id}`,
        title: sched.title || sched.name,
        subtitle: `Scheduled (${reason})`,
        message: promptText,
        sound: sched.sound ?? 'Glass',
      });
    } else if (sched.action === 'wake_agent') {
      const target = resolveAgentTarget(sched.targetAgent || sched.conversationId);
      const cid = target?.conversationId || sched.conversationId;
      const body = `[Personal Hub Scheduled Wake-Up: ${sched.name}]\nTrigger: ${reason}\n\n${promptText}`;
      result = cid
        ? await agentApiSendMessage(cid, body, { title: sched.title || sched.name })
        : { ok: false, error: 'No conversationId found for target agent' };

      if (!result.ok && sched.fallbackNewConversation) {
        addLog(`Schedule "${sched.name}" wake failed (${result.error}); falling back to new conversation`);
        result = await agentApiNewConversation(body, { model: sched.model || 'flash', title: sched.title || sched.name });
        if (result.ok && result.conversationId) {
          sched.conversationId = result.conversationId;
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
    } else {
      const body = `[Personal Hub Scheduled Task: ${sched.name}]\nTrigger: ${reason}\n\n${promptText}`;
      result = await agentApiNewConversation(body, { model: sched.model || 'flash', title: sched.title || sched.name });
      pushNotification({
        kind: 'schedule_run',
        topic: `schedule.${sched.id}`,
        from: `schedule:${sched.name}`,
        to: result.conversationId || 'new-conversation',
        title: `Spawned agent: ${sched.name}`,
        subtitle: `new_conversation (${reason})`,
        message: result.ok ? `Conversation ${result.conversationId || 'started'}` : `Failed: ${result.error}`,
        delivery: result,
        read: result.ok,
      });
    }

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
        addLog(`Schedule "${sched.name}" reached maxRuns (${sched.maxRuns}) and auto-disabled.`);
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
    saveState();
    addLog(`Schedule "${sched.name}" executed (${reason}) → ${sched.lastStatus}`);
    return result;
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
    saveState();
    addLog(`Schedule "${sched.name}" error: ${errorMsg}`);
    return { ok: false, error: errorMsg };
  } finally {
    runningSchedules.delete(sched.id);
  }
}

let tickInFlight = null;
async function schedulerTick() {
  if (tickInFlight) return tickInFlight;
  tickInFlight = (async () => {
    const now = new Date();
    const nowMs = now.getTime();
    const launched = [];
    for (const s of state.schedules) {
      if (!s.enabled) continue;
      if (runningSchedules.has(s.id)) continue;
      if (s.maxRuns && s.runCount >= s.maxRuns) {
        s.enabled = false;
        continue;
      }
      const isRetrying = s.lastStatus === 'retrying' && s.nextRetryAt != null;
      if (isRetrying && nowMs < Number(s.nextRetryAt)) {
        continue;
      }

      if (s.triggerType === 'once') {
        const targetMs = Date.parse(s.runAt);
        if (Number.isNaN(targetMs)) continue;
        // Fire if now >= targetMs (and if catchUp is false, only within 2 minutes of target unless retrying)
        const due = nowMs >= targetMs && (isRetrying || s.catchUp !== false || (nowMs - targetMs) <= 120000);
        if (due && !s.lastRunAt) {
          launched.push(executeSchedule(s, { reason: isRetrying ? 'once-retry' : 'once' }).catch(() => {}));
        }
      } else if (s.triggerType === 'cron') {
        try {
          const tz = s.timezone || DEFAULT_TZ;
          const z = getZonedParts(now, tz);
          if (s.lastBucket === z.bucket) continue;
          const parsed = parseCron(s.cron);
          if (matchesCron(parsed, now, tz)) {
            launched.push(executeSchedule(s, { reason: `cron:${s.cron}`, scheduledBucket: z.bucket }).catch(() => {}));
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
                  launched.push(executeSchedule(s, { reason: `cron-catchup:${s.cron}`, scheduledBucket: z.bucket }).catch(() => {}));
                }
              }
            }
          }
        } catch (e) {
          s.lastStatus = 'error';
          s.lastError = e.message;
        }
      }
    }
    if (launched.length) await Promise.allSettled(launched);
  })().finally(() => {
    tickInFlight = null;
  });
  return tickInFlight;
}

setInterval(() => {
  schedulerTick().catch((e) => addLog(`Scheduler tick error: ${e.message}`));
}, 15000);

// ---------------------------------------------------------------------------
// Unix Domain Socket IPC Server (for personal_hub_mcp & local CLI tools)
// ---------------------------------------------------------------------------
let ipcServerRef = null;
function startIpcServer() {
  try {
    if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH);
  } catch {}

  const ipc = createHttpServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ops.status()));
      return;
    }
    if (req.method === 'POST' && req.url === '/rpc') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        try {
          const { op, params } = body ? JSON.parse(body) : {};
          if (!op || !Object.prototype.hasOwnProperty.call(ops, op)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: `Unknown op "${op}"` }));
            return;
          }
          const result = await ops[op](params || {});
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
  });

  ipc.listen(SOCK_PATH, () => {
    try { chmodSync(SOCK_PATH, 0o600); } catch {}
    addLog(`IPC Unix socket listening at ${SOCK_PATH}`);
  });

  ipcServerRef = ipc;
  const cleanup = () => {
    try { if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH); } catch {}
  };
  const shutdown = () => {
    flushStateNow();
    cleanup();
    process.exit(0);
  };
  process.on('exit', cleanup);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return ipc;
}

// ---------------------------------------------------------------------------
// SidecarApp Aux-Pane Web UI & Authenticated API
// ---------------------------------------------------------------------------
const app = new SidecarApp();
const readLocal = (name) => readFileSync(join(HERE, name), 'utf8');

app.page('/', () => readLocal('index.html'));
app.page('/app.js', () => readLocal('app.js'));
app.api('/styles.css', () => new Response(readLocal('styles.css'), { contentType: 'text/css' }), 'GET');

app.api('/api/state', () => ops.getState(), 'GET');
app.api('/api/agents/register', (d) => ops.registerAgent(d), 'POST');
app.api('/api/agents/handoff', (d) => ops.handoffAgent(d), 'POST');
app.api('/api/agents/unregister', (d) => ops.unregisterAgent(d), 'POST');
app.api('/api/agents/send', (d) => ops.sendToAgent(d), 'POST');
app.api('/api/agents/metadata', (d) => ops.inspectAgentMetadata(d), 'POST');
app.api('/api/schedules/create', (d) => ops.createSchedule(d), 'POST');
app.api('/api/schedules/manage', (d) => ops.manageSchedule(d), 'POST');
app.api('/api/notifications/send', (d) => ops.notifyUser(d), 'POST');
app.api('/api/notifications/read', (d) => ops.markNotificationsRead(d), 'POST');
app.api('/api/events/emit', (d) => ops.emitEvent(d), 'POST');

startIpcServer();
app.run().then(() => {
  addLog(`Personal Hub sidecar started (tz: ${DEFAULT_TZ}, data: ${DATA_DIR})`);
  // Run an initial check 3 seconds after boot to handle any due/catch-up one-shots
  setTimeout(() => schedulerTick().catch(() => {}), 3000);
});
