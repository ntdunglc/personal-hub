// Zero-dependency SQLite persistence layer (node:sqlite, WAL mode) for Personal Hub.
// Requires Node.js >= 22.5.0 with built-in node:sqlite and provides one-time atomic
// migration from legacy state.json -> state.db (preserving state.json.pre-sqlite.bak).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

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
  const limits = {
    maxInbox: Number(retention.maxInbox) > 0 ? Math.floor(Number(retention.maxInbox)) : DEFAULT_RETENTION.maxInbox,
    maxOps: Number(retention.maxOps) > 0 ? Math.floor(Number(retention.maxOps)) : DEFAULT_RETENTION.maxOps,
    maxEvents: Number(retention.maxEvents) > 0 ? Math.floor(Number(retention.maxEvents)) : DEFAULT_RETENTION.maxEvents,
    maxLogs: Number(retention.maxLogs) > 0 ? Math.floor(Number(retention.maxLogs)) : DEFAULT_RETENTION.maxLogs,
  };

  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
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
      const normalized =
        typeof normalizeLegacyState === 'function'
          ? normalizeLegacyState(parsed, limits)
          : {
              version: 1,
              agents: parsed?.agents || {},
              schedules: Array.isArray(parsed?.schedules) ? parsed.schedules : [],
              notifications: Array.isArray(parsed?.notifications) ? parsed.notifications : [],
              logs: Array.isArray(parsed?.logs) ? parsed.logs : [],
            };

      const agentsList = Object.values(normalized.agents || {}).filter((a) => a && a.name);
      const schedulesList = (normalized.schedules || []).filter((s) => s && s.id);
      const notifsList = (normalized.notifications || []).filter((n) => n && typeof n === 'object');
      const seenNotifIds = new Set();
      const dedupedNotifs = [];
      for (const n of notifsList) {
        const id = String(n.id || randomUUID()).trim();
        if (seenNotifIds.has(id)) continue;
        seenNotifIds.add(id);
        dedupedNotifs.push({ ...n, id });
      }
      const logsList = (normalized.logs || []).slice(0, limits.maxLogs);

      runInTransaction(() => {
        stmtSetMeta.run('version', '1');
        stmtSetMeta.run('schema_version', '1');
        stmtSetMeta.run('migrated_from_json_at', String(Date.now()));
        stmtSetMeta.run('initialized', '1');

        for (const a of agentsList) writeAgentRow(a);
        for (const s of schedulesList) writeScheduleRow(s);
        for (const n of dedupedNotifs) writeNotificationOrEventRow(n);

        const baseTs = Date.now();
        // Insert oldest first so ORDER BY id DESC returns newest first
        for (let i = logsList.length - 1; i >= 0; i--) {
          stmtInsertLog.run(baseTs - i, String(logsList[i]));
        }

        const insertedAgents = Number(stmtCountAgents.get()?.n || 0);
        const insertedSchedules = Number(stmtCountSchedules.get()?.n || 0);
        const insertedNotifs = Number(stmtCountNotifications.get()?.n || 0) + Number(stmtCountEvents.get()?.n || 0);
        const insertedLogs = Number(stmtCountLogs.get()?.n || 0);

        if (
          insertedAgents !== agentsList.length ||
          insertedSchedules !== schedulesList.length ||
          insertedNotifs !== dedupedNotifs.length ||
          insertedLogs !== logsList.length
        ) {
          throw new Error(
            `Legacy state.json migration count mismatch (agents ${insertedAgents}/${agentsList.length}, schedules ${insertedSchedules}/${schedulesList.length}, notifications ${insertedNotifs}/${dedupedNotifs.length}, logs ${insertedLogs}/${logsList.length})`
          );
        }
      });

      const defaultBak = join(dataDir, 'state.json.pre-sqlite.bak');
      const targetBak = existsSync(defaultBak)
        ? join(dataDir, `state.json.pre-sqlite.${Date.now()}.bak`)
        : defaultBak;
      renameSync(legacyJsonPath, targetBak);
      enforceFileMode(targetBak, 0o600);
      migratedFromJson = true;
      backupPath = targetBak;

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
      return { version: 1, agents, schedules, notifications, logs };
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

      return {
        storage: 'sqlite',
        storagePath: dbPath,
        version: 1,
        agents,
        schedules,
        notifications,
        logs,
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
