// Zero-dependency SQLite persistence layer (node:sqlite, WAL mode) for Personal Hub.
// Requires Node.js >= 22.5.0 with built-in node:sqlite and provides one-time atomic
// migration from legacy state.json -> state.db (preserving state.json.pre-sqlite.bak).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

export const DEFAULT_RETENTION = {
  maxInbox: 2000,
  maxOps: 1000,
  maxEvents: 1000,
  maxLogs: 1000,
};

let cachedDatabaseSync = null;

/** Load built-in node:sqlite DatabaseSync synchronously, failing fast on Node < 22.5.0. */
export function loadDatabaseSync() {
  if (cachedDatabaseSync) return cachedDatabaseSync;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedDatabaseSync = mod.DatabaseSync;
      return cachedDatabaseSync;
    }
  } catch {}
  throw new Error(
    `Personal Hub requires Node.js >= 22.5.0 with built-in node:sqlite (current runtime: ${process.version}).`
  );
}

function enforceFileMode(filePath, mode = 0o600) {
  if (!filePath || !existsSync(filePath)) return;
  try {
    chmodSync(filePath, mode);
  } catch {}
}

function enforceDbPermissions(dbPath) {
  enforceFileMode(dbPath, 0o600);
  enforceFileMode(`${dbPath}-wal`, 0o600);
  enforceFileMode(`${dbPath}-shm`, 0o600);
}

function safeJsonParse(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function defaultNeedsUserReply(n) {
  if (!n || n.kind !== 'user_notification') return false;
  if (n.userResponse) return false;
  if (Array.isArray(n.items) && n.items.length > 0) return true;
  return !n.read && Boolean(n.replyTo);
}

function defaultIsProtectedInbox(n) {
  if (!n || n.kind !== 'user_notification') return false;
  return !n.read || (Array.isArray(n.items) && n.items.length > 0 && !n.userResponse);
}

function resolveRetentionLimits(retention = {}) {
  return {
    maxInbox: Number(retention.maxInbox) > 0 ? Math.floor(Number(retention.maxInbox)) : DEFAULT_RETENTION.maxInbox,
    maxOps: Number(retention.maxOps) > 0 ? Math.floor(Number(retention.maxOps)) : DEFAULT_RETENTION.maxOps,
    maxEvents: Number(retention.maxEvents) > 0 ? Math.floor(Number(retention.maxEvents)) : DEFAULT_RETENTION.maxEvents,
    maxLogs: Number(retention.maxLogs) > 0 ? Math.floor(Number(retention.maxLogs)) : DEFAULT_RETENTION.maxLogs,
  };
}

function normalizeLegacyStateDefault(parsed, limits) {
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
  const notifications = (Array.isArray(parsed?.notifications) ? parsed.notifications : [])
    .filter((n) => n && typeof n === 'object')
    .map((n) => {
      const next = { ...n };
      if (next.kind === 'agent_message' && next.read !== true) {
        next.read = true;
      }
      return next;
    });
  return {
    version: 1,
    agents,
    schedules: Array.isArray(parsed?.schedules) ? parsed.schedules : [],
    notifications,
    logs: Array.isArray(parsed?.logs) ? parsed.logs.slice(0, limits.maxLogs) : [],
  };
}

function prepareLegacyImportData(parsed, limits, normalizeLegacyState) {
  const normalized =
    typeof normalizeLegacyState === 'function'
      ? normalizeLegacyState(parsed, limits)
      : normalizeLegacyStateDefault(parsed, limits);

  const agentsList = Object.values(normalized.agents || {}).filter((a) => a && a.name);
  const schedulesList = (normalized.schedules || []).filter((s) => s && s.id);
  const notifsList = (normalized.notifications || []).filter((n) => n && typeof n === 'object');
  const seenNotifIds = new Set();
  const dedupedNotifs = [];
  let nonEventCount = 0;
  let eventCount = 0;
  for (const n of notifsList) {
    const id = String(n.id || randomUUID()).trim();
    if (seenNotifIds.has(id)) continue;
    seenNotifIds.add(id);
    const entry = { ...n, id };
    dedupedNotifs.push(entry);
    if (entry.kind === 'event') eventCount++;
    else nonEventCount++;
  }
  const logsList = (normalized.logs || []).slice(0, limits.maxLogs);
  return {
    agentsList,
    schedulesList,
    dedupedNotifs,
    logsList,
    counts: {
      agents: agentsList.length,
      schedules: schedulesList.length,
      notifications: nonEventCount,
      events: eventCount,
      totalNotifications: dedupedNotifs.length,
      logs: logsList.length,
    },
  };
}

function importPreparedDataIntoDb(db, prepared, { computeNextRun, isNeedsUserReply = defaultNeedsUserReply, isProtectedInboxItem = defaultIsProtectedInbox } = {}) {
  const stmtSetMeta = db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const stmtUpsertAgent = db.prepare(`
    INSERT INTO agents (name, conversation_id, agent_type, reports_to, runtime, status, last_heartbeat_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      conversation_id = excluded.conversation_id,
      agent_type = excluded.agent_type,
      reports_to = excluded.reports_to,
      runtime = excluded.runtime,
      status = excluded.status,
      last_heartbeat_at = excluded.last_heartbeat_at,
      data_json = excluded.data_json
  `);
  const stmtUpsertSchedule = db.prepare(`
    INSERT INTO schedules (id, enabled, trigger_type, target_agent, next_run_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      enabled = excluded.enabled,
      trigger_type = excluded.trigger_type,
      target_agent = excluded.target_agent,
      next_run_at = excluded.next_run_at,
      data_json = excluded.data_json
  `);
  const stmtUpsertNotification = db.prepare(`
    INSERT INTO notifications (id, kind, message_kind, thread_id, from_agent, to_agent, read, needs_reply, created_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      message_kind = excluded.message_kind,
      thread_id = excluded.thread_id,
      from_agent = excluded.from_agent,
      to_agent = excluded.to_agent,
      read = excluded.read,
      needs_reply = excluded.needs_reply,
      created_at = excluded.created_at,
      data_json = excluded.data_json
  `);
  const stmtUpsertEvent = db.prepare(`
    INSERT INTO events (id, topic, from_agent, created_at, data_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      topic = excluded.topic,
      from_agent = excluded.from_agent,
      created_at = excluded.created_at,
      data_json = excluded.data_json
  `);
  const stmtInsertLog = db.prepare('INSERT INTO logs (created_at, line) VALUES (?, ?)');
  const stmtCountAgents = db.prepare('SELECT COUNT(*) AS n FROM agents');
  const stmtCountSchedules = db.prepare('SELECT COUNT(*) AS n FROM schedules');
  const stmtCountNotifications = db.prepare('SELECT COUNT(*) AS n FROM notifications');
  const stmtCountEvents = db.prepare('SELECT COUNT(*) AS n FROM events');
  const stmtCountLogs = db.prepare('SELECT COUNT(*) AS n FROM logs');

  db.exec('BEGIN IMMEDIATE');
  try {
    stmtSetMeta.run('version', '1');
    stmtSetMeta.run('schema_version', '1');
    stmtSetMeta.run('migrated_from_json_at', String(Date.now()));
    stmtSetMeta.run('initialized', '1');

    for (const agent of prepared.agentsList) {
      stmtUpsertAgent.run(
        String(agent.name),
        String(agent.conversationId || ''),
        String(agent.agentType || 'lead'),
        String(agent.reportsTo || ''),
        String(agent.runtime || ''),
        String(agent.status || 'online'),
        Number(agent.lastHeartbeatAt || agent.registeredAt || 0),
        JSON.stringify(agent),
      );
    }

    for (const sched of prepared.schedulesList) {
      const nextRun = typeof computeNextRun === 'function' ? computeNextRun(sched) : null;
      stmtUpsertSchedule.run(
        String(sched.id),
        sched.enabled ? 1 : 0,
        String(sched.triggerType || 'cron'),
        String(sched.targetAgent || ''),
        Number.isFinite(Number(nextRun)) ? Number(nextRun) : null,
        JSON.stringify(sched),
      );
    }

    for (const item of prepared.dedupedNotifs) {
      const createdAt = Number(item.createdAt) || Date.now();
      if (item.kind === 'event') {
        stmtUpsertEvent.run(
          String(item.id),
          String(item.topic || 'event'),
          String(item.from || 'personal-hub'),
          createdAt,
          JSON.stringify(item),
        );
      } else {
        const needsReply =
          isNeedsUserReply(item) ||
          (item.kind === 'user_notification' &&
            isProtectedInboxItem(item) &&
            Array.isArray(item.items) &&
            item.items.length > 0 &&
            !item.userResponse);
        stmtUpsertNotification.run(
          String(item.id),
          String(item.kind || 'user_notification'),
          item.messageKind ? String(item.messageKind) : null,
          item.threadId ? String(item.threadId) : '',
          String(item.from || 'personal-hub'),
          String(item.to || 'user'),
          item.read ? 1 : 0,
          needsReply ? 1 : 0,
          createdAt,
          JSON.stringify(item),
        );
      }
    }

    const baseTs = Date.now();
    for (let i = prepared.logsList.length - 1; i >= 0; i--) {
      stmtInsertLog.run(baseTs - i, String(prepared.logsList[i]));
    }

    const insertedAgents = Number(stmtCountAgents.get()?.n || 0);
    const insertedSchedules = Number(stmtCountSchedules.get()?.n || 0);
    const insertedNotifications = Number(stmtCountNotifications.get()?.n || 0);
    const insertedEvents = Number(stmtCountEvents.get()?.n || 0);
    const insertedLogs = Number(stmtCountLogs.get()?.n || 0);

    if (
      insertedAgents !== prepared.counts.agents ||
      insertedSchedules !== prepared.counts.schedules ||
      insertedNotifications !== prepared.counts.notifications ||
      insertedEvents !== prepared.counts.events ||
      insertedLogs !== prepared.counts.logs
    ) {
      throw new Error(
        `Legacy state.json migration count mismatch (agents ${insertedAgents}/${prepared.counts.agents}, schedules ${insertedSchedules}/${prepared.counts.schedules}, notifications ${insertedNotifications}/${prepared.counts.notifications}, events ${insertedEvents}/${prepared.counts.events}, logs ${insertedLogs}/${prepared.counts.logs})`
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function backupLegacyJsonFile(legacyJsonPath) {
  const dir = dirname(legacyJsonPath);
  const defaultBak = join(dir, 'state.json.pre-sqlite.bak');
  const targetBak = existsSync(defaultBak)
    ? join(dir, `state.json.pre-sqlite.${Date.now()}.bak`)
    : defaultBak;
  renameSync(legacyJsonPath, targetBak);
  enforceFileMode(targetBak, 0o600);
  return targetBak;
}

/** Standalone shared helper to migrate a legacy state.json file into a WAL SQLite state.db file. */
export function migrateJsonToSqlite({
  inputPath,
  outputPath,
  dryRun = false,
  force = false,
  keepJson = false,
  retention = {},
  normalizeLegacyState,
  computeNextRun,
  isNeedsUserReply = defaultNeedsUserReply,
  isProtectedInboxItem = defaultIsProtectedInbox,
} = {}) {
  if (!inputPath) return { ok: false, error: 'inputPath is required' };
  if (!outputPath) return { ok: false, error: 'outputPath is required' };
  if (!existsSync(inputPath)) {
    return { ok: false, error: `Input JSON file not found: ${inputPath}` };
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(inputPath, 'utf8'));
  } catch (err) {
    return { ok: false, error: `Failed to parse JSON at ${inputPath}: ${err.message}` };
  }

  const limits = resolveRetentionLimits(retention);
  const prepared = prepareLegacyImportData(parsed, limits, normalizeLegacyState);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      inputPath,
      outputPath,
      targetExists: existsSync(outputPath),
      counts: prepared.counts,
    };
  }

  const DatabaseSync = loadDatabaseSync();
  const outDir = dirname(outputPath);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  try { chmodSync(outDir, 0o700); } catch {}

  let priorDbBackupPath = null;
  if (existsSync(outputPath)) {
    if (!force) {
      return {
        ok: false,
        error: `Target SQLite database already exists: ${outputPath} (pass --force to back up and re-import)`,
      };
    }
    priorDbBackupPath = `${outputPath}.pre-migrate.${Date.now()}.bak`;
    renameSync(outputPath, priorDbBackupPath);
    enforceFileMode(priorDbBackupPath, 0o600);
    rmSync(`${outputPath}-wal`, { force: true });
    rmSync(`${outputPath}-shm`, { force: true });
  }

  const db = new DatabaseSync(outputPath);
  try {
    db.exec(SCHEMA_SQL);
    importPreparedDataIntoDb(db, prepared, { computeNextRun, isNeedsUserReply, isProtectedInboxItem });
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
  } finally {
    try { db.close(); } catch {}
  }
  enforceDbPermissions(outputPath);

  let backupPath = null;
  if (!keepJson) {
    backupPath = backupLegacyJsonFile(inputPath);
  }

  return {
    ok: true,
    dryRun: false,
    inputPath,
    outputPath,
    backupPath,
    priorDbBackupPath,
    keepJson: Boolean(keepJson),
    counts: prepared.counts,
  };
}

const SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS agents (
    name TEXT PRIMARY KEY,
    conversation_id TEXT,
    agent_type TEXT,
    reports_to TEXT,
    runtime TEXT,
    status TEXT,
    last_heartbeat_at INTEGER,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agents_conv ON agents(conversation_id);
  CREATE INDEX IF NOT EXISTS idx_agents_reports_to ON agents(reports_to);
  CREATE INDEX IF NOT EXISTS idx_agents_type ON agents(agent_type);

  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    enabled INTEGER,
    trigger_type TEXT,
    target_agent TEXT,
    next_run_at INTEGER,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON schedules(enabled);
  CREATE INDEX IF NOT EXISTS idx_schedules_target ON schedules(target_agent);
  CREATE INDEX IF NOT EXISTS idx_schedules_trigger ON schedules(trigger_type);

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    message_kind TEXT,
    thread_id TEXT,
    from_agent TEXT,
    to_agent TEXT,
    read INTEGER NOT NULL,
    needs_reply INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_kind_created ON notifications(kind, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_notifications_thread_created ON notifications(thread_id, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_notifications_read_needs ON notifications(read, needs_reply);

  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    from_agent TEXT,
    created_at INTEGER NOT NULL,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_events_topic ON events(topic);

  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    line TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS peers (
    name TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    token TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    remote_node_name TEXT,
    last_seen_at INTEGER,
    last_error TEXT,
    quota_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS federation_transfers (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL,
    peer_name TEXT NOT NULL,
    filename TEXT NOT NULL,
    local_path TEXT NOT NULL,
    remote_path TEXT,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    from_node TEXT,
    from_agent TEXT,
    target_agent TEXT,
    thread_id TEXT,
    title TEXT,
    status TEXT NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_fed_transfers_created ON federation_transfers(created_at DESC);

  CREATE TABLE IF NOT EXISTS federation_outbox (
    delivery_id TEXT PRIMARY KEY,
    peer_name TEXT NOT NULL,
    target_agent TEXT NOT NULL,
    from_agent TEXT NOT NULL,
    from_node TEXT,
    kind TEXT NOT NULL,
    topic TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    in_reply_to TEXT,
    payload_json TEXT,
    notification_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 1,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    next_retry_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_fed_outbox_status_retry ON federation_outbox(status, next_retry_at);
  CREATE INDEX IF NOT EXISTS idx_fed_outbox_peer_status_created ON federation_outbox(peer_name, status, created_at ASC);

  CREATE TABLE IF NOT EXISTS federation_dedupe (
    delivery_id TEXT PRIMARY KEY,
    from_node TEXT,
    target_agent TEXT,
    notification_id TEXT,
    thread_id TEXT,
    received_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_fed_dedupe_received ON federation_dedupe(received_at DESC);
`;

/** Create a WAL-mode SQLite store for Personal Hub with targeted row-level persistence and legacy state.json migration. */
export function createStore({
  dataDir,
  retention = {},
  normalizeLegacyState,
  computeNextRun,
  isNeedsUserReply = defaultNeedsUserReply,
  isProtectedInboxItem = defaultIsProtectedInbox,
} = {}) {
  if (!dataDir) throw new Error('createStore requires dataDir');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { chmodSync(dataDir, 0o700); } catch {}

  const DatabaseSync = loadDatabaseSync();
  const dbPath = join(dataDir, 'state.db');
  const legacyJsonPath = join(dataDir, 'state.json');
  const limits = resolveRetentionLimits(retention);

  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  try {
    db.exec('ALTER TABLE peers ADD COLUMN quota_json TEXT');
  } catch {
    // Column already exists on fresh or already-migrated databases
  }
  enforceDbPermissions(dbPath);

  let closed = false;
  let migratedFromJson = false;
  let backupPath = null;
  let logInsertCount = 0;

  // Prepared statements
  const stmtGetMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const stmtSetMeta = db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);

  const stmtAllAgents = db.prepare('SELECT name, data_json FROM agents');
  const stmtUpsertAgent = db.prepare(`
    INSERT INTO agents (name, conversation_id, agent_type, reports_to, runtime, status, last_heartbeat_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      conversation_id = excluded.conversation_id,
      agent_type = excluded.agent_type,
      reports_to = excluded.reports_to,
      runtime = excluded.runtime,
      status = excluded.status,
      last_heartbeat_at = excluded.last_heartbeat_at,
      data_json = excluded.data_json
  `);
  const stmtDeleteAgent = db.prepare('DELETE FROM agents WHERE name = ?');

  const stmtAllSchedules = db.prepare('SELECT id, data_json FROM schedules');
  const stmtUpsertSchedule = db.prepare(`
    INSERT INTO schedules (id, enabled, trigger_type, target_agent, next_run_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      enabled = excluded.enabled,
      trigger_type = excluded.trigger_type,
      target_agent = excluded.target_agent,
      next_run_at = excluded.next_run_at,
      data_json = excluded.data_json
  `);
  const stmtDeleteSchedule = db.prepare('DELETE FROM schedules WHERE id = ?');

  const stmtAllPeers = db.prepare(`
    SELECT name, url, token, enabled, remote_node_name, last_seen_at, last_error, quota_json, created_at, updated_at
    FROM peers
    ORDER BY name ASC
  `);
  const stmtGetPeer = db.prepare(`
    SELECT name, url, token, enabled, remote_node_name, last_seen_at, last_error, quota_json, created_at, updated_at
    FROM peers
    WHERE name = ?
  `);
  const stmtUpsertPeer = db.prepare(`
    INSERT INTO peers (name, url, token, enabled, remote_node_name, last_seen_at, last_error, quota_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      url = excluded.url,
      token = excluded.token,
      enabled = excluded.enabled,
      remote_node_name = excluded.remote_node_name,
      last_seen_at = excluded.last_seen_at,
      last_error = excluded.last_error,
      quota_json = excluded.quota_json,
      updated_at = excluded.updated_at
  `);
  const stmtDeletePeer = db.prepare('DELETE FROM peers WHERE name = ?');

  const stmtUpsertTransfer = db.prepare(`
    INSERT INTO federation_transfers (
      id, direction, peer_name, filename, local_path, remote_path, bytes, sha256,
      from_node, from_agent, target_agent, thread_id, title, status, error, created_at, completed_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      direction = excluded.direction,
      peer_name = excluded.peer_name,
      filename = excluded.filename,
      local_path = excluded.local_path,
      remote_path = excluded.remote_path,
      bytes = excluded.bytes,
      sha256 = excluded.sha256,
      from_node = excluded.from_node,
      from_agent = excluded.from_agent,
      target_agent = excluded.target_agent,
      thread_id = excluded.thread_id,
      title = excluded.title,
      status = excluded.status,
      error = excluded.error,
      completed_at = excluded.completed_at
  `);
  const stmtListTransfers = db.prepare(`
    SELECT id, direction, peer_name, filename, local_path, remote_path, bytes, sha256,
           from_node, from_agent, target_agent, thread_id, title, status, error, created_at, completed_at
    FROM federation_transfers
    ORDER BY created_at DESC
    LIMIT ?
  `);
  const stmtPruneTransfers = db.prepare(`
    DELETE FROM federation_transfers
    WHERE id NOT IN (
      SELECT id FROM federation_transfers ORDER BY created_at DESC LIMIT ?
    )
  `);

  const stmtUpsertOutbox = db.prepare(`
    INSERT INTO federation_outbox (
      delivery_id, peer_name, target_agent, from_agent, from_node,
      kind, topic, title, message, thread_id, in_reply_to, payload_json,
      notification_id, status, attempts, last_error,
      created_at, next_retry_at, expires_at, updated_at, delivered_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(delivery_id) DO UPDATE SET
      status = excluded.status,
      attempts = excluded.attempts,
      last_error = excluded.last_error,
      next_retry_at = excluded.next_retry_at,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at,
      delivered_at = excluded.delivered_at
  `);
  const stmtGetOutbox = db.prepare(`
    SELECT delivery_id, peer_name, target_agent, from_agent, from_node,
           kind, topic, title, message, thread_id, in_reply_to, payload_json,
           notification_id, status, attempts, last_error,
           created_at, next_retry_at, expires_at, updated_at, delivered_at
    FROM federation_outbox
    WHERE delivery_id = ?
  `);
  const stmtListQueuedOutboxForPeer = db.prepare(`
    SELECT delivery_id, peer_name, target_agent, from_agent, from_node,
           kind, topic, title, message, thread_id, in_reply_to, payload_json,
           notification_id, status, attempts, last_error,
           created_at, next_retry_at, expires_at, updated_at, delivered_at
    FROM federation_outbox
    WHERE peer_name = ? AND status = 'queued'
    ORDER BY created_at ASC, rowid ASC
    LIMIT ?
  `);
  const stmtListQueuedPeers = db.prepare(`
    SELECT DISTINCT peer_name
    FROM federation_outbox
    WHERE status = 'queued'
    ORDER BY peer_name ASC
  `);
  const stmtCountQueuedOutbox = db.prepare(`
    SELECT COUNT(*) AS n FROM federation_outbox WHERE status = 'queued'
  `);
  const stmtCountQueuedOutboxForPeer = db.prepare(`
    SELECT COUNT(*) AS n FROM federation_outbox WHERE peer_name = ? AND status = 'queued'
  `);
  const stmtCountQueuedOutboxByPeer = db.prepare(`
    SELECT peer_name, COUNT(*) AS n
    FROM federation_outbox
    WHERE status = 'queued'
    GROUP BY peer_name
  `);
  const stmtListOutboxAll = db.prepare(`
    SELECT delivery_id, peer_name, target_agent, from_agent, from_node,
           kind, topic, title, message, thread_id, in_reply_to, payload_json,
           notification_id, status, attempts, last_error,
           created_at, next_retry_at, expires_at, updated_at, delivered_at
    FROM federation_outbox
    ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END ASC, created_at DESC
    LIMIT ?
  `);
  const stmtListOutboxByPeer = db.prepare(`
    SELECT delivery_id, peer_name, target_agent, from_agent, from_node,
           kind, topic, title, message, thread_id, in_reply_to, payload_json,
           notification_id, status, attempts, last_error,
           created_at, next_retry_at, expires_at, updated_at, delivered_at
    FROM federation_outbox
    WHERE peer_name = ?
    ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END ASC, created_at DESC
    LIMIT ?
  `);
  const stmtListOutboxByStatus = db.prepare(`
    SELECT delivery_id, peer_name, target_agent, from_agent, from_node,
           kind, topic, title, message, thread_id, in_reply_to, payload_json,
           notification_id, status, attempts, last_error,
           created_at, next_retry_at, expires_at, updated_at, delivered_at
    FROM federation_outbox
    WHERE status = ?
    ORDER BY created_at ASC, rowid ASC
    LIMIT ?
  `);
  const stmtListOutboxByPeerStatus = db.prepare(`
    SELECT delivery_id, peer_name, target_agent, from_agent, from_node,
           kind, topic, title, message, thread_id, in_reply_to, payload_json,
           notification_id, status, attempts, last_error,
           created_at, next_retry_at, expires_at, updated_at, delivered_at
    FROM federation_outbox
    WHERE peer_name = ? AND status = ?
    ORDER BY created_at ASC, rowid ASC
    LIMIT ?
  `);
  const stmtPruneTerminalOutbox = db.prepare(`
    DELETE FROM federation_outbox
    WHERE status != 'queued'
      AND delivery_id NOT IN (
        SELECT delivery_id FROM federation_outbox
        WHERE status != 'queued'
        ORDER BY updated_at DESC
        LIMIT ?
      )
  `);

  const stmtGetDedupe = db.prepare(`
    SELECT delivery_id, from_node, target_agent, notification_id, thread_id, received_at
    FROM federation_dedupe
    WHERE delivery_id = ?
  `);
  const stmtUpsertDedupe = db.prepare(`
    INSERT INTO federation_dedupe (delivery_id, from_node, target_agent, notification_id, thread_id, received_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(delivery_id) DO NOTHING
  `);
  const stmtPruneDedupeOlderThan = db.prepare(`
    DELETE FROM federation_dedupe WHERE received_at < ?
  `);
  const stmtPruneDedupeCap = db.prepare(`
    DELETE FROM federation_dedupe
    WHERE delivery_id NOT IN (
      SELECT delivery_id FROM federation_dedupe ORDER BY received_at DESC LIMIT ?
    )
  `);

  function rowToOutboxItem(row) {
    if (!row) return null;
    return {
      deliveryId: String(row.delivery_id),
      peerName: String(row.peer_name),
      peer: String(row.peer_name),
      targetAgent: String(row.target_agent),
      fromAgent: String(row.from_agent),
      fromNode: row.from_node ? String(row.from_node) : '',
      kind: String(row.kind || 'direct'),
      topic: String(row.topic || 'agent.direct'),
      title: String(row.title || ''),
      message: String(row.message || ''),
      threadId: String(row.thread_id || ''),
      inReplyTo: row.in_reply_to ? String(row.in_reply_to) : '',
      payload: row.payload_json ? safeJsonParse(row.payload_json, null) : null,
      notificationId: String(row.notification_id || ''),
      status: String(row.status || 'queued'),
      attempts: Number(row.attempts) || 1,
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: Number(row.created_at) || 0,
      nextRetryAt: Number(row.next_retry_at) || 0,
      expiresAt: Number(row.expires_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      deliveredAt: row.delivered_at !== null && row.delivered_at !== undefined ? Number(row.delivered_at) : null,
    };
  }

  function rowToDedupe(row) {
    if (!row) return null;
    return {
      deliveryId: String(row.delivery_id),
      fromNode: row.from_node ? String(row.from_node) : '',
      targetAgent: row.target_agent ? String(row.target_agent) : '',
      notificationId: row.notification_id ? String(row.notification_id) : '',
      threadId: row.thread_id ? String(row.thread_id) : '',
      receivedAt: Number(row.received_at) || 0,
    };
  }

  function rowToTransfer(row) {
    if (!row) return null;
    return {
      id: String(row.id),
      transferId: String(row.id),
      direction: String(row.direction),
      peer: String(row.peer_name),
      filename: String(row.filename),
      localPath: String(row.local_path),
      remotePath: row.remote_path ? String(row.remote_path) : null,
      bytes: Number(row.bytes) || 0,
      sha256: String(row.sha256 || ''),
      fromNode: row.from_node ? String(row.from_node) : '',
      fromAgent: row.from_agent ? String(row.from_agent) : '',
      targetAgent: row.target_agent ? String(row.target_agent) : '',
      threadId: row.thread_id ? String(row.thread_id) : '',
      title: row.title ? String(row.title) : '',
      status: String(row.status || 'ok'),
      error: row.error ? String(row.error) : null,
      createdAt: Number(row.created_at) || 0,
      completedAt: row.completed_at !== null && row.completed_at !== undefined ? Number(row.completed_at) : null,
    };
  }

  function rowToPeer(row) {
    if (!row) return null;
    return {
      name: String(row.name),
      url: String(row.url),
      token: String(row.token || ''),
      enabled: Boolean(row.enabled),
      remoteNodeName: row.remote_node_name ? String(row.remote_node_name) : '',
      lastSeenAt: row.last_seen_at !== null && row.last_seen_at !== undefined ? Number(row.last_seen_at) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      quota: row.quota_json ? safeJsonParse(row.quota_json, null) : null,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  const stmtAllNotifications = db.prepare('SELECT data_json FROM notifications ORDER BY created_at DESC');
  const stmtUpsertNotification = db.prepare(`
    INSERT INTO notifications (id, kind, message_kind, thread_id, from_agent, to_agent, read, needs_reply, created_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      message_kind = excluded.message_kind,
      thread_id = excluded.thread_id,
      from_agent = excluded.from_agent,
      to_agent = excluded.to_agent,
      read = excluded.read,
      needs_reply = excluded.needs_reply,
      created_at = excluded.created_at,
      data_json = excluded.data_json
  `);
  const stmtDeleteNotifById = db.prepare('DELETE FROM notifications WHERE id = ?');

  const stmtAllEvents = db.prepare('SELECT data_json FROM events ORDER BY created_at DESC');
  const stmtUpsertEvent = db.prepare(`
    INSERT INTO events (id, topic, from_agent, created_at, data_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      topic = excluded.topic,
      from_agent = excluded.from_agent,
      created_at = excluded.created_at,
      data_json = excluded.data_json
  `);

  const stmtAllLogs = db.prepare('SELECT line FROM logs ORDER BY id DESC LIMIT ?');
  const stmtInsertLog = db.prepare('INSERT INTO logs (created_at, line) VALUES (?, ?)');
  const stmtCountLogs = db.prepare('SELECT COUNT(*) AS n FROM logs');
  const stmtPruneLogs = db.prepare(`
    DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT ?)
  `);

  const stmtCountAgents = db.prepare('SELECT COUNT(*) AS n FROM agents');
  const stmtCountSchedules = db.prepare('SELECT COUNT(*) AS n FROM schedules');
  const stmtCountNotifications = db.prepare('SELECT COUNT(*) AS n FROM notifications');
  const stmtCountEvents = db.prepare('SELECT COUNT(*) AS n FROM events');
  const stmtPruneEvents = db.prepare(`
    DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY created_at DESC LIMIT ?)
  `);
  const stmtCountInboxProtected = db.prepare(`
    SELECT COUNT(*) AS n FROM notifications
    WHERE kind = 'user_notification' AND (read = 0 OR needs_reply = 1)
  `);
  const stmtCountInboxUnprotected = db.prepare(`
    SELECT COUNT(*) AS n FROM notifications
    WHERE kind IN ('user_notification', 'agent_message')
      AND NOT (kind = 'user_notification' AND (read = 0 OR needs_reply = 1))
  `);
  const stmtPruneInboxUnprotected = db.prepare(`
    DELETE FROM notifications
    WHERE kind IN ('user_notification', 'agent_message')
      AND NOT (kind = 'user_notification' AND (read = 0 OR needs_reply = 1))
      AND id NOT IN (
        SELECT id FROM notifications
        WHERE kind IN ('user_notification', 'agent_message')
          AND NOT (kind = 'user_notification' AND (read = 0 OR needs_reply = 1))
        ORDER BY created_at DESC
        LIMIT ?
      )
  `);
  const stmtCountOpsNotifs = db.prepare(`
    SELECT COUNT(*) AS n FROM notifications
    WHERE kind NOT IN ('user_notification', 'agent_message')
  `);
  const stmtPruneOpsNotifs = db.prepare(`
    DELETE FROM notifications
    WHERE kind NOT IN ('user_notification', 'agent_message')
      AND id NOT IN (
        SELECT id FROM notifications
        WHERE kind NOT IN ('user_notification', 'agent_message')
        ORDER BY created_at DESC
        LIMIT ?
      )
  `);

  function runInTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function writeAgentRow(agent) {
    if (!agent || !agent.name) return;
    stmtUpsertAgent.run(
      String(agent.name),
      String(agent.conversationId || ''),
      String(agent.agentType || 'lead'),
      String(agent.reportsTo || ''),
      String(agent.runtime || ''),
      String(agent.status || 'online'),
      Number(agent.lastHeartbeatAt || agent.registeredAt || 0),
      JSON.stringify(agent),
    );
  }

  function writeScheduleRow(sched, nextRunAtOverride) {
    if (!sched || !sched.id) return;
    const nextRun =
      nextRunAtOverride !== undefined
        ? nextRunAtOverride
        : (typeof computeNextRun === 'function' ? computeNextRun(sched) : null);
    stmtUpsertSchedule.run(
      String(sched.id),
      sched.enabled ? 1 : 0,
      String(sched.triggerType || 'cron'),
      String(sched.targetAgent || ''),
      Number.isFinite(Number(nextRun)) ? Number(nextRun) : null,
      JSON.stringify(sched),
    );
  }

  function writeNotificationOrEventRow(item) {
    if (!item || !item.id) return;
    const createdAt = Number(item.createdAt) || Date.now();
    if (item.kind === 'event') {
      stmtUpsertEvent.run(
        String(item.id),
        String(item.topic || 'event'),
        String(item.from || 'personal-hub'),
        createdAt,
        JSON.stringify(item),
      );
    } else {
      const needsReply = isNeedsUserReply(item) || (item.kind === 'user_notification' && isProtectedInboxItem(item) && Array.isArray(item.items) && item.items.length > 0 && !item.userResponse);
      stmtUpsertNotification.run(
        String(item.id),
        String(item.kind || 'user_notification'),
        item.messageKind ? String(item.messageKind) : null,
        item.threadId ? String(item.threadId) : '',
        String(item.from || 'personal-hub'),
        String(item.to || 'user'),
        item.read ? 1 : 0,
        needsReply ? 1 : 0,
        createdAt,
        JSON.stringify(item),
      );
    }
  }

  function pruneTables() {
    const evCount = Number(stmtCountEvents.get()?.n || 0);
    if (evCount > limits.maxEvents) {
      stmtPruneEvents.run(limits.maxEvents);
    }
    const protectedCount = Number(stmtCountInboxProtected.get()?.n || 0);
    const unprotectedCount = Number(stmtCountInboxUnprotected.get()?.n || 0);
    const budget = Math.max(0, limits.maxInbox - protectedCount);
    if (unprotectedCount > budget) {
      stmtPruneInboxUnprotected.run(budget);
    }
    const opsCount = Number(stmtCountOpsNotifs.get()?.n || 0);
    if (opsCount > limits.maxOps) {
      stmtPruneOpsNotifs.run(limits.maxOps);
    }
  }

  // Bootstrap or perform one-time atomic migration from legacy state.json
  function initializeIfNeeded() {
    const initRow = stmtGetMeta.get('initialized');
    if (initRow?.value === '1') return;

    const existingRows =
      Number(stmtCountAgents.get()?.n || 0) +
      Number(stmtCountSchedules.get()?.n || 0) +
      Number(stmtCountNotifications.get()?.n || 0) +
      Number(stmtCountEvents.get()?.n || 0);

    if (existingRows > 0) {
      stmtSetMeta.run('initialized', '1');
      return;
    }

    if (existsSync(legacyJsonPath)) {
      let parsed = null;
      try {
        parsed = JSON.parse(readFileSync(legacyJsonPath, 'utf8'));
      } catch (err) {
        throw new Error(`Failed to parse legacy state.json at ${legacyJsonPath}: ${err.message}`);
      }
      const prepared = prepareLegacyImportData(parsed, limits, normalizeLegacyState);
      importPreparedDataIntoDb(db, prepared, { computeNextRun, isNeedsUserReply, isProtectedInboxItem });

      backupPath = backupLegacyJsonFile(legacyJsonPath);
      migratedFromJson = true;

      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      enforceDbPermissions(dbPath);
      return;
    }

    // Fresh database boot
    const now = Date.now();
    const bootEvent = {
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
    };
    runInTransaction(() => {
      stmtSetMeta.run('version', '1');
      stmtSetMeta.run('schema_version', '1');
      stmtSetMeta.run('initialized', '1');
      writeNotificationOrEventRow(bootEvent);
    });
    enforceDbPermissions(dbPath);
  }

  initializeIfNeeded();

  return {
    storage: 'sqlite',
    dbPath,
    legacyJsonPath,
    retention: limits,
    get migratedFromJson() {
      return migratedFromJson;
    },
    get backupPath() {
      return backupPath;
    },

    loadAll() {
      const agents = {};
      for (const row of stmtAllAgents.all()) {
        const parsed = safeJsonParse(row.data_json);
        if (parsed && parsed.name) agents[parsed.name] = parsed;
      }

      const schedules = [];
      for (const row of stmtAllSchedules.all()) {
        const parsed = safeJsonParse(row.data_json);
        if (parsed && parsed.id) schedules.push(parsed);
      }
      schedules.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      const notifications = [];
      for (const row of stmtAllNotifications.all()) {
        const parsed = safeJsonParse(row.data_json);
        if (parsed) notifications.push(parsed);
      }
      for (const row of stmtAllEvents.all()) {
        const parsed = safeJsonParse(row.data_json);
        if (parsed) notifications.push(parsed);
      }
      notifications.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      const logs = stmtAllLogs.all(limits.maxLogs).map((r) => String(r.line));
      const peers = stmtAllPeers.all().map(rowToPeer).filter(Boolean);
      return { version: 1, agents, schedules, notifications, logs, peers };
    },

    listPeers() {
      if (closed) return [];
      return stmtAllPeers.all().map(rowToPeer).filter(Boolean);
    },

    getPeer(name) {
      if (closed || !name) return null;
      return rowToPeer(stmtGetPeer.get(String(name)));
    },

    upsertPeer(peer) {
      if (closed || !peer || !peer.name) return;
      const now = Date.now();
      stmtUpsertPeer.run(
        String(peer.name),
        String(peer.url || ''),
        String(peer.token || ''),
        peer.enabled === false ? 0 : 1,
        peer.remoteNodeName ? String(peer.remoteNodeName) : null,
        peer.lastSeenAt !== null && peer.lastSeenAt !== undefined ? Number(peer.lastSeenAt) : null,
        peer.lastError ? String(peer.lastError) : null,
        peer.quota && typeof peer.quota === 'object' ? JSON.stringify(peer.quota) : null,
        Number(peer.createdAt) || now,
        Number(peer.updatedAt) || now
      );
      enforceDbPermissions(dbPath);
    },

    deletePeer(name) {
      if (closed || !name) return;
      stmtDeletePeer.run(String(name));
    },

    upsertTransfer(t) {
      if (closed || !t || !t.id) return;
      const now = Date.now();
      runInTransaction(() => {
        stmtUpsertTransfer.run(
          String(t.id),
          String(t.direction || 'incoming'),
          String(t.peer || t.peerName || ''),
          String(t.filename || ''),
          String(t.localPath || ''),
          t.remotePath ? String(t.remotePath) : null,
          Number(t.bytes) || 0,
          String(t.sha256 || ''),
          t.fromNode ? String(t.fromNode) : null,
          t.fromAgent ? String(t.fromAgent) : null,
          t.targetAgent ? String(t.targetAgent) : null,
          t.threadId ? String(t.threadId) : null,
          t.title ? String(t.title) : null,
          String(t.status || 'ok'),
          t.error ? String(t.error) : null,
          Number(t.createdAt) || now,
          t.completedAt !== undefined && t.completedAt !== null ? Number(t.completedAt) : now
        );
        stmtPruneTransfers.run(500);
      });
      enforceDbPermissions(dbPath);
    },

    listTransfers(limit = 50) {
      if (closed) return [];
      const n = Math.min(500, Math.max(1, Number(limit) || 50));
      return stmtListTransfers.all(n).map(rowToTransfer).filter(Boolean);
    },

    upsertOutboxItem(item) {
      if (closed || !item || !item.deliveryId) return;
      const now = Date.now();
      runInTransaction(() => {
        stmtUpsertOutbox.run(
          String(item.deliveryId),
          String(item.peerName || item.peer || ''),
          String(item.targetAgent || ''),
          String(item.fromAgent || 'personal-hub'),
          item.fromNode ? String(item.fromNode) : null,
          String(item.kind || 'direct'),
          String(item.topic || 'agent.direct'),
          String(item.title || ''),
          String(item.message || ''),
          String(item.threadId || ''),
          item.inReplyTo ? String(item.inReplyTo) : null,
          item.payload !== undefined && item.payload !== null ? JSON.stringify(item.payload) : null,
          String(item.notificationId || ''),
          String(item.status || 'queued'),
          Number(item.attempts) || 1,
          item.lastError ? String(item.lastError) : null,
          Number(item.createdAt) || now,
          Number(item.nextRetryAt) || now,
          Number(item.expiresAt) || now,
          Number(item.updatedAt) || now,
          item.deliveredAt !== undefined && item.deliveredAt !== null ? Number(item.deliveredAt) : null
        );
        if (item.status && item.status !== 'queued') {
          stmtPruneTerminalOutbox.run(500);
        }
      });
      enforceDbPermissions(dbPath);
    },

    getOutboxItem(deliveryId) {
      if (closed || !deliveryId) return null;
      return rowToOutboxItem(stmtGetOutbox.get(String(deliveryId)));
    },

    listQueuedOutboxForPeer(peerName, limit = 250) {
      if (closed || !peerName) return [];
      const n = Math.min(1000, Math.max(1, Number(limit) || 250));
      return stmtListQueuedOutboxForPeer.all(String(peerName), n).map(rowToOutboxItem).filter(Boolean);
    },

    listQueuedOutboxPeers() {
      if (closed) return [];
      return stmtListQueuedPeers.all().map((r) => String(r.peer_name)).filter(Boolean);
    },

    countQueuedOutbox() {
      if (closed) return 0;
      return Number(stmtCountQueuedOutbox.get()?.n || 0);
    },

    countQueuedOutboxForPeer(peerName) {
      if (closed || !peerName) return 0;
      return Number(stmtCountQueuedOutboxForPeer.get(String(peerName))?.n || 0);
    },

    countQueuedOutboxByPeer() {
      if (closed) return {};
      const out = {};
      for (const r of stmtCountQueuedOutboxByPeer.all()) {
        if (r?.peer_name) out[String(r.peer_name)] = Number(r.n) || 0;
      }
      return out;
    },

    listOutbox({ peer = '', status = '', limit = 100 } = {}) {
      if (closed) return [];
      const n = Math.min(500, Math.max(1, Number(limit) || 100));
      const cleanPeer = String(peer || '').trim();
      const cleanStatus = String(status || '').trim().toLowerCase();
      let rows;
      if (cleanPeer && cleanStatus) {
        rows = stmtListOutboxByPeerStatus.all(cleanPeer, cleanStatus, n);
      } else if (cleanPeer) {
        rows = stmtListOutboxByPeer.all(cleanPeer, n);
      } else if (cleanStatus) {
        rows = stmtListOutboxByStatus.all(cleanStatus, n);
      } else {
        rows = stmtListOutboxAll.all(n);
      }
      return rows.map(rowToOutboxItem).filter(Boolean);
    },

    getInboundDedupe(deliveryId) {
      if (closed || !deliveryId) return null;
      return rowToDedupe(stmtGetDedupe.get(String(deliveryId)));
    },

    recordInboundDedupe({ deliveryId, fromNode = '', targetAgent = '', notificationId = '', threadId = '', receivedAt = Date.now() } = {}) {
      if (closed || !deliveryId) return;
      stmtUpsertDedupe.run(
        String(deliveryId),
        fromNode ? String(fromNode) : null,
        targetAgent ? String(targetAgent) : null,
        notificationId ? String(notificationId) : null,
        threadId ? String(threadId) : null,
        Number(receivedAt) || Date.now()
      );
      enforceDbPermissions(dbPath);
    },

    pruneInboundDedupe({ maxAgeMs = 14 * 24 * 60 * 60 * 1000, maxRows = 10000, nowMs = Date.now() } = {}) {
      if (closed) return;
      const cutoff = Math.max(0, Number(nowMs) - Math.max(0, Number(maxAgeMs) || 0));
      runInTransaction(() => {
        stmtPruneDedupeOlderThan.run(cutoff);
        if (maxRows > 0) stmtPruneDedupeCap.run(maxRows);
      });
    },

    getMeta(key) {
      if (closed) return null;
      return stmtGetMeta.get(String(key))?.value ?? null;
    },

    setMeta(key, value) {
      if (closed) return;
      stmtSetMeta.run(String(key), String(value ?? ''));
    },

    upsertAgent(agent) {
      if (closed) return;
      writeAgentRow(agent);
    },

    deleteAgent(name) {
      if (closed || !name) return;
      stmtDeleteAgent.run(String(name));
    },

    upsertSchedule(sched, nextRunAt) {
      if (closed) return;
      writeScheduleRow(sched, nextRunAt);
    },

    deleteSchedule(id) {
      if (closed || !id) return;
      stmtDeleteSchedule.run(String(id));
    },

    upsertNotification(item) {
      if (closed) return;
      runInTransaction(() => {
        writeNotificationOrEventRow(item);
        pruneTables();
      });
    },

    updateNotification(item) {
      if (closed || !item || !item.id) return;
      writeNotificationOrEventRow(item);
    },

    updateNotificationsBatch(items) {
      if (closed || !Array.isArray(items) || !items.length) return;
      runInTransaction(() => {
        for (const item of items) {
          if (item && item.id) writeNotificationOrEventRow(item);
        }
      });
    },

    deleteNotification(id) {
      if (closed || !id) return;
      stmtDeleteNotifById.run(String(id));
    },

    syncSchedulesBatch(schedules) {
      if (closed || !Array.isArray(schedules) || !schedules.length) return;
      runInTransaction(() => {
        for (const s of schedules) {
          if (s && s.id) writeScheduleRow(s);
        }
      });
    },

    appendLog(line, createdAt = Date.now()) {
      if (closed) return;
      stmtInsertLog.run(Number(createdAt) || Date.now(), String(line));
      logInsertCount++;
      if (logInsertCount % 50 === 0) {
        const count = Number(stmtCountLogs.get()?.n || 0);
        if (count > limits.maxLogs) {
          stmtPruneLogs.run(limits.maxLogs);
        }
      }
    },

    checkpoint() {
      if (closed) return;
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      enforceDbPermissions(dbPath);
    },

    close({ checkpoint = true } = {}) {
      if (closed) return;
      closed = true;
      if (checkpoint) {
        try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      }
      try { db.close(); } catch {}
      enforceDbPermissions(dbPath);
    },
  };
}

/** Read a point-in-time snapshot from state.db (or legacy state.json if not yet migrated) for offline MCP fallback. */
export function readStoreSnapshot(dataDir) {
  if (!dataDir) return null;
  const dbPath = join(dataDir, 'state.db');
  const legacyJsonPath = join(dataDir, 'state.json');

  if (existsSync(dbPath)) {
    const DatabaseSync = loadDatabaseSync();
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new DatabaseSync(dbPath);
    }
    try {
      try { db.exec('PRAGMA busy_timeout = 5000'); } catch {}
      const agents = {};
      try {
        for (const row of db.prepare('SELECT data_json FROM agents').all()) {
          const parsed = safeJsonParse(row.data_json);
          if (parsed && parsed.name) agents[parsed.name] = parsed;
        }
      } catch {}

      const schedules = [];
      try {
        for (const row of db.prepare('SELECT data_json FROM schedules').all()) {
          const parsed = safeJsonParse(row.data_json);
          if (parsed && parsed.id) schedules.push(parsed);
        }
        schedules.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      } catch {}

      const notifications = [];
      try {
        for (const row of db.prepare('SELECT data_json FROM notifications ORDER BY created_at DESC').all()) {
          const parsed = safeJsonParse(row.data_json);
          if (parsed) notifications.push(parsed);
        }
      } catch {}
      try {
        for (const row of db.prepare('SELECT data_json FROM events ORDER BY created_at DESC').all()) {
          const parsed = safeJsonParse(row.data_json);
          if (parsed) notifications.push(parsed);
        }
      } catch {}
      notifications.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      const logs = [];
      try {
        for (const row of db.prepare('SELECT line FROM logs ORDER BY id DESC LIMIT 1000').all()) {
          logs.push(String(row.line));
        }
      } catch {}

      const peers = [];
      try {
        for (const row of db.prepare('SELECT * FROM peers ORDER BY name ASC').all()) {
          peers.push({
            name: String(row.name),
            url: String(row.url),
            token: String(row.token || ''),
            enabled: Boolean(row.enabled),
            remoteNodeName: row.remote_node_name ? String(row.remote_node_name) : '',
            lastSeenAt: row.last_seen_at !== null && row.last_seen_at !== undefined ? Number(row.last_seen_at) : null,
            lastError: row.last_error ? String(row.last_error) : null,
            quota: row.quota_json ? safeJsonParse(row.quota_json, null) : null,
            createdAt: Number(row.created_at) || 0,
            updatedAt: Number(row.updated_at) || 0,
          });
        }
      } catch {}

      let federation = null;
      try {
        const fedRow = db.prepare('SELECT value FROM meta WHERE key = ?').get('federation_config');
        if (fedRow?.value) federation = safeJsonParse(fedRow.value);
      } catch {}

      const transfers = [];
      try {
        for (const row of db.prepare(`
          SELECT id, direction, peer_name, filename, local_path, remote_path, bytes, sha256,
                 from_node, from_agent, target_agent, thread_id, title, status, error, created_at, completed_at
          FROM federation_transfers
          ORDER BY created_at DESC
          LIMIT 200
        `).all()) {
          transfers.push({
            id: String(row.id),
            transferId: String(row.id),
            direction: String(row.direction),
            peer: String(row.peer_name),
            filename: String(row.filename),
            localPath: String(row.local_path),
            remotePath: row.remote_path ? String(row.remote_path) : null,
            bytes: Number(row.bytes) || 0,
            sha256: String(row.sha256 || ''),
            fromNode: row.from_node ? String(row.from_node) : '',
            fromAgent: row.from_agent ? String(row.from_agent) : '',
            targetAgent: row.target_agent ? String(row.target_agent) : '',
            threadId: row.thread_id ? String(row.thread_id) : '',
            title: row.title ? String(row.title) : '',
            status: String(row.status || 'ok'),
            error: row.error ? String(row.error) : null,
            createdAt: Number(row.created_at) || 0,
            completedAt: row.completed_at !== null && row.completed_at !== undefined ? Number(row.completed_at) : null,
          });
        }
      } catch {}

      const outbox = [];
      const queuedOutboxByPeer = {};
      try {
        for (const row of db.prepare(`
          SELECT delivery_id, peer_name, target_agent, from_agent, from_node,
                 kind, topic, title, message, thread_id, in_reply_to, payload_json,
                 notification_id, status, attempts, last_error,
                 created_at, next_retry_at, expires_at, updated_at, delivered_at
          FROM federation_outbox
          ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END ASC, created_at DESC
          LIMIT 200
        `).all()) {
          const item = {
            deliveryId: String(row.delivery_id),
            peerName: String(row.peer_name),
            peer: String(row.peer_name),
            targetAgent: String(row.target_agent),
            fromAgent: String(row.from_agent),
            fromNode: row.from_node ? String(row.from_node) : '',
            kind: String(row.kind || 'direct'),
            topic: String(row.topic || 'agent.direct'),
            title: String(row.title || ''),
            message: String(row.message || ''),
            threadId: String(row.thread_id || ''),
            inReplyTo: row.in_reply_to ? String(row.in_reply_to) : '',
            payload: row.payload_json ? safeJsonParse(row.payload_json, null) : null,
            notificationId: String(row.notification_id || ''),
            status: String(row.status || 'queued'),
            attempts: Number(row.attempts) || 1,
            lastError: row.last_error ? String(row.last_error) : null,
            createdAt: Number(row.created_at) || 0,
            nextRetryAt: Number(row.next_retry_at) || 0,
            expiresAt: Number(row.expires_at) || 0,
            updatedAt: Number(row.updated_at) || 0,
            deliveredAt: row.delivered_at !== null && row.delivered_at !== undefined ? Number(row.delivered_at) : null,
          };
          outbox.push(item);
          if (item.status === 'queued') {
            queuedOutboxByPeer[item.peerName] = (queuedOutboxByPeer[item.peerName] || 0) + 1;
          }
        }
      } catch {}

      return {
        storage: 'sqlite',
        storagePath: dbPath,
        version: 1,
        agents,
        schedules,
        notifications,
        logs,
        peers,
        federation,
        transfers,
        outbox,
        queuedOutboxByPeer,
      };
    } finally {
      try { db.close(); } catch {}
    }
  }

  if (existsSync(legacyJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(legacyJsonPath, 'utf8'));
      return {
        storage: 'legacy-json',
        storagePath: legacyJsonPath,
        version: 1,
        agents: parsed?.agents || {},
        schedules: Array.isArray(parsed?.schedules) ? parsed.schedules : [],
        notifications: Array.isArray(parsed?.notifications) ? parsed.notifications : [],
        logs: Array.isArray(parsed?.logs) ? parsed.logs : [],
      };
    } catch {
      return null;
    }
  }

  return null;
}
