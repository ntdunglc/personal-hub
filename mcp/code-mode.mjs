// Hybrid Code Mode sandbox for Personal Hub MCP (`hub_exec`).
// Runs an async JS body inside an isolated Node vm context (codeGeneration disabled,
// no process/require/fs/fetch/host-prototype escapes) with a typed `hub.*` client
// mapped 100% to existing Personal Hub IPC operations.

import vm from 'node:vm';

export const DEFAULT_HUB_EXEC_TIMEOUT_MS = 30000;
export const MIN_HUB_EXEC_TIMEOUT_MS = 1000;
export const MAX_HUB_EXEC_TIMEOUT_MS = 120000;
export const DEFAULT_HUB_EXEC_MAX_RESULT_BYTES = 24 * 1024;

export const HUB_EXEC_SDK_SIGNATURE = [
  'Run async JS (`async (hub, env) => { <code> }`) against local Personal Hub IPC in one turn. Methods return `{ ok: false, error }` instead of throwing; wrap calls with `hub.assert(res, label?)` to fail fast. 24 KB result cap. Call `hub.help(topic?)` for inline item shapes & examples.',
  '',
  '```ts',
  'env: Readonly<{ conversationId: string; projectId: string; dataDir: string }>',
  'hub.assert<T extends { ok: boolean; error?: string }>(res: T, label?: string): T // throws Error if !res?.ok',
  'hub.help(topic?: "agents"|"sessions"|"schedules"|"inbox"|"memory"|"peers"|"quota"|"events"|"notifyUser"|"env"): HelpDoc',
  'hub.status(opts?: { fresh?: boolean }): Promise<{ ok, running, adapter, availableRuntimes, counts: { agents, onlineAgents, schedules, activeSchedules, watchers, runningWatchers, peers, outboxQueued, notifications, unreadNotifications, inboxMessages, unreadInbox, needsReply }, federation, quota: QuotaStatus, peers: Peer[] }>',
  'hub.quota(opts?: { includePeers?: boolean, fresh?: boolean }): Promise<{ ok, nodeName, supported, source, updatedAt, stale, canRefresh, planTier, accountHint, buckets: QuotaBucket[], peers?: PeerQuota[] }>',
  'hub.agents.discover(filter?: { agentType?, reportsTo?, capability?, workspace?, projectId?, tag?, status?, subscription?, query?, includeHidden?, includePeers?, peer?, fresh?, compact?, limit?, offset? }): Promise<{ ok, count, total, agents: Agent[], peerErrors? }>',
  'hub.agents.register(opts: { name, conversationId?, sessionId?, agentType?, reportsTo?, role?, description?, capabilities?, tags?, subscriptions?, workspace?, projectId?, homeDir?, discoverable?, runtime?, status?, ttlMinutes?, metadata? }): Promise<{ ok, agent }>',
  'hub.agents.unregister(name: string, opts?: { archive?, cleanupSchedules? }): Promise<{ ok, removed, removedSchedules, sessionId?, archived?, archiveResult?, archiveError? }>',
  'hub.agents.handoff(opts: { name, newConversationId|newSessionId, oldConversationId?, reason?, summary?, migrateSchedules? }): Promise<{ ok, agent }>',
  'hub.agents.send(opts: { target?|targets?, message, from?, title?, kind?: "direct"|"report"|"delegation"|"request"|"onboarding"|"handoff"|"query", threadId?, inReplyTo? }): Promise<{ ok, target?, threadId?, queued?, delivered?, deliveryId?, results? }>',
  'hub.sessions.spawn(opts: { prompt, title?, model?, profile?, projectId?, runtime?, from?, registerAs? }): Promise<{ ok, sessionId, conversationId, projectId?, registeredAgent? }>',
  'hub.sessions.archive(targetOrOpts: string | { target?|sessionId?|conversationId?, archived?, unregister?, cleanupSchedules? }, opts?): Promise<{ ok, sessionId, archived }>',
  'hub.sessions.rename(targetOrOpts: string | { target?|sessionId?|conversationId?, title }, title?: string): Promise<{ ok, sessionId, title }>',
  'hub.schedules.list(filter?: { enabled?, triggerType?, action?, targetAgent?, query? }): Promise<{ ok, count, schedules: Schedule[] }>',
  'hub.schedules.create(opts: { name, triggerType: "cron"|"once"|"event"|"watcher", enabled?, cron?, timezone?, runAt?, eventTopic?, emitTopic?, command?, args?, cwd?, env?, cooldownSeconds?, action?: "wake_agent"|"new_conversation"|"notify_user"|"emit_event", targetAgent?, conversationId?, runtime?, fallbackNewConversation?, model?, title?, prompt?, message?, sound?, maxRuns?, deleteOnComplete?, expiresAt?, catchUp? }): Promise<{ ok, schedule }>',
  '  // Required by triggerType: cron->cron; once->runAt; event->eventTopic; watcher->command. Required by action: wake_agent->targetAgent (local slug or "<peer>:<agent>")|conversationId + prompt; notify_user/new_conversation->prompt; emit_event->eventTopic (or emitTopic/topic; persisted as schedule.eventTopic; prompt optional).',
  'hub.schedules.update(idOrName: string, patch: { newName?, name?, title?, cron?, timezone?, runAt?, eventTopic?, emitTopic?, prompt?, message?, enabled?, cooldownSeconds?, minIntervalSeconds?, expiresAt?, targetAgent? }): Promise<{ ok, updated: string[], schedule }>',
  'hub.schedules.manage(idOrName: string, op: "enable"|"disable"|"pause"|"resume"|"update"|"run_now"|"restart"|"delete", opts?): Promise<{ ok, schedule?, deleted?, execution? }>',
  'hub.inbox.list(filter?: { id?, unreadOnly?, kind?, threadId?, participant?, query?, limit?, compact? }): Promise<{ ok, compact?: true, unreadCount, total, items: InboxItem[] | CompactInboxItem[] }> // returns full InboxItem[] in-VM by default; pass compact:true for CompactInboxItem[] (<=240-char preview, omits message/payload)',
  'hub.inbox.get(id: string): Promise<{ ok, item: InboxItem|null }>',
  'hub.inbox.markRead(idOrOpts: string | { id?, ids?, from?, threadId?, all? }): Promise<{ ok, markedCount, ids: string[], unreadCount, unreadInbox }>',
  'hub.memory.search(query: string | { query, agent?, dirs?, limit?, full? }, opts?: { agent?, dirs?, limit?, full? }): Promise<{ ok, mode, query, ftsQuery, fallbackOr, count, total, results: MemoryHit[], sync }>',
  'hub.memory.outline(opts?: { agent?, path?, dirs? }): Promise<{ ok, mode, fileCount, sectionCount, files: OutlineFile[], sync }> // path matches relPath, absPath, or basename',
  'hub.memory.stats(opts?: { agent?, dirs?, oversizedLines? }): Promise<{ ok, mode, dbPath, totalFiles, totalSections, totalLines, totalBytes, byAgent, files: StatsFile[], advisories, sync }>',
  'hub.peers.list(opts?: { fresh?: boolean }): Promise<{ ok, count, federation, peers: Peer[] }>',
  'hub.peers.status(opts?: { fresh?: boolean }): Promise<{ ok, federation, peers: Peer[] }>',
  'hub.peers.ping(name?: string): Promise<{ ok, count, results: PingResult[] }>',
  'hub.peers.outbox(filter?: { peer?, status?, limit? }): Promise<{ ok, queuedCount, queuedByPeer, count, items: OutboxItem[] }>',
  'hub.peers.flush(peer?: string): Promise<{ ok, attempted, delivered, expired, failed, remaining, peers }>',
  'hub.peers.sendFile(opts: { peer, sourcePath, filename?, targetAgent?, threadId?, title?, message?, from? }): Promise<{ ok, transferId, bytes, sha256, remotePath }>',
  'hub.events.emit(topicOrOpts: string | { topic, title?, message?, from?, payload?, notifyUser?, sound? }, opts?: { title?, message?, from?, payload?, notifyUser?, sound? }): Promise<{ ok, topic, matchedAgents: string[], matchedSchedules: string[], deliveries, notification }>',
  'hub.notifyUser(opts: { title?, subtitle?, message?, from?, replyTo?, items?, sound?, macos?, threadId? }): Promise<{ ok, notification, macos? }>',
  '```',
].join('\n');

export const HUB_HELP_TOPICS = {
  overview: {
    summary: 'Personal Hub Code Mode (`hub_exec`) runs async JS in an isolated VM against local Personal Hub IPC. Always unwrap response keys (e.g. `(await hub.agents.discover()).agents`).',
    errorContract: 'SDK methods return `{ ok: false, error }` instead of throwing. Use `hub.assert(res, label?)` to throw on failure and return `res` on success.',
    namespaces: ['status', 'quota', 'agents', 'sessions', 'schedules', 'inbox', 'memory', 'peers', 'events', 'notifyUser', 'env'],
    tip: 'Call hub.help("<namespace>") for exact method signatures, inner item shapes, and copy-pasteable recipes.',
    helpers: {
      'hub.assert(res, label?)': 'Throws Error(label ? `${label}: ${res.error}` : res.error) if !res || res.ok === false; otherwise returns res.',
      'hub.help(topic?)': 'Returns SDK docs and item shapes for all namespaces or a specific topic.',
    },
    returnShapes: {
      'hub.status()': '{ ok, running, adapter, availableRuntimes, counts: StatusCounts, federation, quota: QuotaStatus, peers: Peer[] }',
      'hub.quota()': '{ ok, nodeName, supported, source, updatedAt, stale, canRefresh, planTier, accountHint, buckets: QuotaBucket[], peers?: PeerQuota[] }',
      'hub.agents.discover()': '{ ok, count, total, agents: Agent[], peerErrors? }',
      'hub.schedules.list()': '{ ok, count, schedules: Schedule[] }',
      'hub.inbox.list()': '{ ok, unreadCount, total, items: InboxItem[] }',
      'hub.inbox.markRead()': '{ ok, markedCount, ids, unreadCount, unreadInbox }',
      'hub.memory.search()': '{ ok, mode, query, ftsQuery, fallbackOr, count, total, results: MemoryHit[], sync }',
      'hub.memory.outline()': '{ ok, mode, fileCount, sectionCount, files: OutlineFile[], sync }',
      'hub.memory.stats()': '{ ok, mode, dbPath, totalFiles, totalSections, totalLines, totalBytes, byAgent, files: StatsFile[], advisories, sync }',
      'hub.peers.list()': '{ ok, count, federation, peers: Peer[] }',
      'hub.peers.status()': '{ ok, federation, peers: Peer[] }',
      'hub.peers.ping()': '{ ok, count, results: PingResult[] }',
      'hub.peers.outbox()': '{ ok, queuedCount, queuedByPeer, count, items: OutboxItem[] }',
      'hub.events.emit()': '{ ok, topic, matchedAgents, matchedSchedules, deliveries, notification }',
    },
    itemShapes: {
      StatusCounts: '{ agents, onlineAgents, schedules, activeSchedules, watchers, runningWatchers, peers, outboxQueued, notifications, unreadNotifications, inboxMessages, unreadInbox, needsReply }',
      QuotaStatus: '{ ok, supported, source, updatedAt, stale, canRefresh, planTier, accountHint, buckets: QuotaBucket[] }',
      QuotaBucket: '{ id, label, remainingFraction, remainingPercent, remainingAmount, resetAt, resetInSeconds, disabled, window?, group? }',
    },
  },
  agents: {
    methods: {
      'hub.agents.discover(filter?)': 'Filter: { agentType?, reportsTo?, capability?, workspace?, projectId?, tag?, status?, subscription?, query?, includeHidden?, includePeers?, peer?, fresh?, compact?, limit?, offset? }. Returns { ok, count, total, agents: Agent[], peerErrors? }.',
      'hub.agents.register(opts)': 'Opts: { name, conversationId?, sessionId?, agentType?, reportsTo?, role?, description?, capabilities?, tags?, subscriptions?, workspace?, projectId?, homeDir?, discoverable?, runtime?, status?, ttlMinutes?, metadata? }. Auto-fills conversationId & projectId from env when omitted. Returns { ok, agent: Agent }.',
      'hub.agents.unregister(name, opts?)': 'Opts: { archive?: boolean, cleanupSchedules?: boolean }. Returns { ok, removed, removedSchedules, sessionId?, archived?, archiveResult?, archiveError? }.',
      'hub.agents.handoff(opts)': 'Opts: { name, newConversationId|newSessionId, oldConversationId?, reason?, summary?, migrateSchedules? }. Returns { ok, agent: Agent }.',
      'hub.agents.send(opts)': 'Opts: { target?|targets?, message, from?, title?, kind?: "direct"|"report"|"delegation"|"request"|"onboarding"|"handoff"|"query", threadId?, inReplyTo? }. Supports "<peer>:<agent>". Auto-resolves caller agent slug for `from` via env.conversationId when omitted. Returns { ok, target?, threadId?, queued?, delivered?, deliveryId?, results? }.',
    },
    itemShapes: {
      Agent: '{ name, agentType, role, status, effectiveStatus, reportsTo, directReports, conversationId, homeDir, description, capabilities, tags, workspace, projectId, generation, remote?, peer? }',
    },
    example: 'const { agents } = hub.assert(await hub.agents.discover({ includePeers: true })); return agents.map(a => ({ name: a.name, role: a.role, status: a.effectiveStatus }));',
  },
  sessions: {
    methods: {
      'hub.sessions.spawn(opts)': 'Opts: { prompt, title?, model?, profile?, projectId?, runtime?, from?, registerAs? }. Auto-fills projectId from env when omitted. Returns { ok, sessionId, conversationId, projectId?, registeredAgent? }.',
      'hub.sessions.archive(targetOrOpts, opts?)': 'Accepts (targetString, { archived?, unregister?, cleanupSchedules? }) or ({ target|sessionId|conversationId, archived?, unregister?, cleanupSchedules? }). Returns { ok, sessionId, archived }.',
      'hub.sessions.rename(targetOrOpts, title?)': 'Accepts (targetString, title) or ({ target|sessionId|conversationId, title }). Returns { ok, sessionId, title }.',
    },
    example: 'return hub.assert(await hub.sessions.rename("my-worker", "Clean Sidebar Title"));',
  },
  schedules: {
    methods: {
      'hub.schedules.list(filter?)': 'Optional filter: { enabled?, triggerType?, action?, targetAgent?, query? }. Returns { ok, count, schedules: Schedule[] }.',
      'hub.schedules.create(opts)': 'Opts: { name, triggerType: "cron"|"once"|"event"|"watcher", enabled?, cron?, timezone?, runAt?, eventTopic?, emitTopic?, command?, args?, cwd?, env?, cooldownSeconds?, action?: "wake_agent"|"new_conversation"|"notify_user"|"emit_event", targetAgent?, conversationId?, runtime?, fallbackNewConversation?, model?, title?, prompt?, message?, sound?, maxRuns?, deleteOnComplete?, expiresAt?, catchUp? }. Required by triggerType: cron->cron; once->runAt; event->eventTopic; watcher->command. Required by action: wake_agent->(targetAgent local slug or "<peer>:<agent>" | conversationId)+prompt; notify_user/new_conversation->prompt; emit_event->eventTopic (or emitTopic/topic, persisted as schedule.eventTopic; prompt optional). Returns { ok, schedule: Schedule }.',
      'hub.schedules.update(idOrName, patch)': 'Update mutable fields in-place ({ newName?, name?, title?, cron?, timezone?, runAt?, eventTopic?, emitTopic?, prompt?, message?, enabled?, cooldownSeconds?, minIntervalSeconds?, expiresAt?, targetAgent? }). Pass newName to rename (name also renames when idOrName is an id); title updates the message/notification subject separately. Returns { ok, updated: string[], schedule: Schedule }.',
      'hub.schedules.manage(idOrName, op, opts?)': 'op: "enable"|"disable"|"pause"|"resume"|"update"|"run_now"|"restart"|"delete". Returns { ok, schedule?, deleted?, execution? }.',
    },
    itemShapes: {
      Schedule: '{ id, name, enabled, triggerType, cron?, timezone?, runAt?, eventTopic?, action, targetAgent?, conversationId?, title, prompt, nextRunAt, runCount, lastRunAt, lastStatus, lastError, retryCount, nextRetryAt, expiresAt?, watcherState? }',
    },
    example: 'const cr = hub.assert(await hub.schedules.create({ name: "Hourly Heartbeat", triggerType: "cron", cron: "0 * * * *", enabled: false, action: "emit_event", eventTopic: "ops.heartbeat" }), "create"); return cr.schedule;',
  },
  inbox: {
    methods: {
      'hub.inbox.list(filter?)': 'Filter: { id?, unreadOnly?, kind?, threadId?, participant?, query?, limit?, compact? }. Returns full InboxItem[] (with full message + payload + optional replyTo/userResponse) in-VM by default so JS code can filter/regex directly before projecting (unlike standalone hub_inbox which defaults to compact previews). Pass compact: true to return { ok, compact: true, unreadCount, total, items: CompactInboxItem[] } (<=240-char preview instead of full message, omitting payload and empty inReplyTo/subtitle/threadId).',
      'hub.inbox.get(id)': 'Lookup a single full notification by exact ID. Returns { ok, item: InboxItem|null }.',
      'hub.inbox.markRead(idOrOpts)': 'Mark unread notifications read. Accepts a notification id string or { id?, ids?, from?, threadId?, all? } (requires at least one filter or all: true). Returns { ok, markedCount, ids: string[], unreadCount, unreadInbox }.',
    },
    itemShapes: {
      InboxItem: '{ id, kind, messageKind?, topic?, from, to, threadId, inReplyTo?, title, subtitle?, message, read, createdAt, replyTo?, userResponse?, delivery?, items?, payload? }',
      CompactInboxItem: '{ id, kind, messageKind?, topic?, from, to, threadId?, inReplyTo?, title, subtitle?, preview, read, createdAt, itemCount?, delivery? }',
    },
    example: 'const { items } = hub.assert(await hub.inbox.list({ threadId: "my-thread", limit: 20 })); return items.map(i => ({ id: i.id, from: i.from, title: i.title, text: i.message.slice(0, 200) }));',
  },
  memory: {
    methods: {
      'hub.memory.search(queryOrOpts, opts?)': 'Accepts (queryString, { agent?, dirs?, limit?, full? }) or ({ query, ... }). Supports uppercase OR / AND / NOT operators. Returns { ok, mode, query, ftsQuery, fallbackOr, count, total, results: MemoryHit[], sync }.',
      'hub.memory.outline(opts?)': 'Opts: { agent?, path?, dirs? } (path matches relPath, absPath, or basename). Returns { ok, mode, fileCount, sectionCount, files: OutlineFile[], sync }.',
      'hub.memory.stats(opts?)': 'Opts: { agent?, dirs?, oversizedLines? }. Returns { ok, mode, dbPath, totalFiles, totalSections, totalLines, totalBytes, byAgent, files: StatsFile[], advisories, sync }.',
    },
    itemShapes: {
      MemoryHit: '{ agent, relPath, absPath, heading, headingPath, level, tags, startLine, endLine, bytes, score, snippet, body? }',
      OutlineFile: '{ agent, relPath, absPath, lineCount, size, sections: OutlineSection[] }',
      OutlineSection: '{ heading, headingPath, level, tags, startLine, endLine, bytes }',
      StatsFile: '{ agent, relPath, absPath, lineCount, sectionCount, size }',
    },
    example: 'const { results } = hub.assert(await hub.memory.search("archive.ph OR archive_today", { limit: 5 })); return results.map(r => ({ agent: r.agent, file: r.relPath, heading: r.headingPath, score: r.score, snippet: r.snippet }));',
  },
  peers: {
    methods: {
      'hub.peers.list(opts?)': 'Optional { fresh?: boolean } to live-ping enabled peers before listing. Returns { ok, count, federation, peers: Peer[] } (each Peer includes cached `quota`).',
      'hub.peers.status(opts?)': 'Optional { fresh?: boolean }. Returns { ok, federation, peers: Peer[] }.',
      'hub.peers.ping(name?)': 'Ping one or all enabled peers and refresh cached `peer.quota`. Returns { ok, count, results: PingResult[] }.',
      'hub.peers.outbox(filter?)': 'Filter: { peer?, status?, limit? }. Returns { ok, queuedCount, queuedByPeer, count, items: OutboxItem[] }.',
      'hub.peers.flush(peer?)': 'Force immediate FIFO retry for one or all peers. Returns { ok, attempted, delivered, expired, failed, remaining, peers }.',
      'hub.peers.sendFile(opts)': 'Stream local file to peer. Opts: { peer, sourcePath, filename?, targetAgent?, threadId?, title?, message?, from? }. Returns { ok, transferId, bytes, sha256, remotePath }.',
    },
    itemShapes: {
      Peer: '{ name, url, tokenMasked, enabled, remoteNodeName, lastSeenAt, lastError, queuedCount, quota }',
      PingResult: '{ name, url, ok, latencyMs, remoteNodeName?, version?, agentCount?, queuedCount?, quota?, error? }',
      OutboxItem: '{ deliveryId, peerName, targetAgent, fromAgent, kind, title, threadId, status, attempts, lastError, createdAt, nextRetryAt, expiresAt, deliveredAt }',
    },
    example: 'const [p, ping] = await Promise.all([hub.peers.list(), hub.peers.ping()]); return { peers: p.peers.map(x => ({ name: x.name, queued: x.queuedCount, quota: x.quota?.buckets })), ping: ping.results };',
  },
  quota: {
    methods: {
      'hub.quota(opts?)': 'Fetch local 60s-cached live quota, optionally including all paired peers. Opts: { includePeers?: boolean, fresh?: boolean }. Returns { ok, nodeName, supported, source, updatedAt, stale, canRefresh, planTier, accountHint, buckets: QuotaBucket[], peers?: PeerQuota[] }.',
    },
    itemShapes: {
      PeerQuota: '{ name, remoteNodeName, enabled, lastSeenAt, lastError, quota }',
    },
    example: 'return hub.assert(await hub.quota({ includePeers: true }));',
  },
  events: {
    methods: {
      'hub.events.emit(topicOrOpts, opts?)': 'Accepts (topic, { title?, message?, from?, payload?, notifyUser? }) or ({ topic, ... }). Returns { ok, topic, matchedAgents: string[], matchedSchedules: string[], deliveries, notification }.',
    },
    example: 'return hub.assert(await hub.events.emit("build.done", { title: "Build green", message: "All tests passed", from: "ci-worker" }));',
  },
  notifyUser: {
    methods: {
      'hub.notifyUser(opts)': 'Opts: { title?, subtitle?, message?, from?, replyTo?, items?, sound?, macos?, threadId? }. Returns { ok, notification, macos? }.',
    },
    example: 'return hub.assert(await hub.notifyUser({ title: "Ready for review", message: "PR #42 passed checks.", from: "ci-worker" }));',
  },
  env: {
    fields: {
      'env.conversationId': 'Current session/conversation ID from host environment (auto-filled on hub.agents.register when omitted).',
      'env.projectId': 'Current project ID from host environment (auto-filled on hub.agents.register and hub.sessions.spawn when omitted).',
      'env.dataDir': 'Resolved Personal Hub DATA_DIR path.',
    },
  },
};

export function getHubHelp(topic) {
  const raw = String(topic || '').trim();
  if (!raw) return HUB_HELP_TOPICS.overview;
  const low = raw.toLowerCase();
  const aliasMap = {
    status: 'overview',
    agent: 'agents',
    agents: 'agents',
    session: 'sessions',
    sessions: 'sessions',
    schedule: 'schedules',
    schedules: 'schedules',
    inbox: 'inbox',
    notifications: 'inbox',
    memory: 'memory',
    peer: 'peers',
    peers: 'peers',
    outbox: 'peers',
    quota: 'quota',
    event: 'events',
    events: 'events',
    notify: 'notifyUser',
    notifyuser: 'notifyUser',
    env: 'env',
  };
  const key = aliasMap[low] || raw;
  if (Object.prototype.hasOwnProperty.call(HUB_HELP_TOPICS, key)) {
    return { topic: key, ...HUB_HELP_TOPICS[key] };
  }
  return {
    error: `Unknown help topic "${raw}"`,
    availableTopics: Object.keys(HUB_HELP_TOPICS),
  };
}

const CALLER_ATTRIBUTED_OPS = new Set([
  'sendToAgent',
  'emitEvent',
  'notifyUser',
  'spawnSession',
  'sendFile',
  'archiveSession',
  'unregisterAgent',
]);

const ALLOWED_BRIDGE_OPS = new Set([
  'status',
  'getQuota',
  'discoverAgents',
  'registerAgent',
  'unregisterAgent',
  'handoffAgent',
  'sendToAgent',
  'spawnSession',
  'archiveSession',
  'renameSession',
  'listSchedules',
  'createSchedule',
  'manageSchedule',
  'inbox',
  'markNotificationsRead',
  'memorySearch',
  'peers',
  'listOutbox',
  'flushOutbox',
  'sendFile',
  'emitEvent',
  'notifyUser',
]);

// Bootstrap runs strictly inside the guest VM realm so every `hub.*` method and returned Promise
// belongs to the guest realm (no host-function or host-object prototypes ever reach user code).
const VM_BOOTSTRAP_SRC = `(function(__bridge, __envJson, __helpJson) {
  'use strict';
  const env = Object.freeze(JSON.parse(__envJson));
  const helpTopics = JSON.parse(__helpJson);
  const logs = [];
  let logBytes = 0;
  const MAX_LOG_LINES = 50;
  const MAX_LOG_BYTES = 8192;

  function formatLogArg(v) {
    if (typeof v === 'string') return v;
    if (v === undefined) return 'undefined';
    if (v === null) return 'null';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    try { return JSON.stringify(v); } catch { return String(v); }
  }

  function pushLog(prefix, args) {
    if (logs.length >= MAX_LOG_LINES || logBytes >= MAX_LOG_BYTES) return;
    const line = (prefix ? prefix + ' ' : '') + Array.from(args).map(formatLogArg).join(' ');
    const clipped = line.length > 500 ? line.slice(0, 499) + '…' : line;
    logs.push(clipped);
    logBytes += clipped.length;
  }

  const sandboxConsole = Object.freeze({
    log: function() { pushLog('', arguments); },
    info: function() { pushLog('', arguments); },
    warn: function() { pushLog('[warn]', arguments); },
    error: function() { pushLog('[error]', arguments); },
  });

  async function rpc(op, params) {
    const raw = await __bridge(op, JSON.stringify(params === undefined ? {} : params));
    const envelope = JSON.parse(raw);
    if (!envelope.ok) {
      throw new Error(envelope.error || ('Hub op "' + op + '" failed'));
    }
    return envelope.value;
  }

  function help(topic) {
    const raw = String(topic || '').trim();
    if (!raw) return helpTopics.overview;
    const low = raw.toLowerCase();
    const aliasMap = {
      status: 'overview',
      agent: 'agents',
      agents: 'agents',
      session: 'sessions',
      sessions: 'sessions',
      schedule: 'schedules',
      schedules: 'schedules',
      inbox: 'inbox',
      notifications: 'inbox',
      memory: 'memory',
      peer: 'peers',
      peers: 'peers',
      outbox: 'peers',
      event: 'events',
      events: 'events',
      notify: 'notifyUser',
      notifyuser: 'notifyUser',
      env: 'env',
    };
    const key = aliasMap[low] || raw;
    if (Object.prototype.hasOwnProperty.call(helpTopics, key)) {
      return Object.assign({ topic: key }, helpTopics[key]);
    }
    return { error: 'Unknown help topic "' + raw + '"', availableTopics: Object.keys(helpTopics) };
  }

  function assertOk(res, label) {
    if (!res || res.ok === false) {
      const detail = res && res.error ? String(res.error) : 'operation failed';
      throw new Error(label ? (String(label) + ': ' + detail) : detail);
    }
    return res;
  }

  const hub = Object.freeze({
    assert: assertOk,
    help,
    status: async (opts) => rpc('status', opts || {}),
    quota: async (opts) => rpc('getQuota', opts || {}),
    agents: Object.freeze({
      discover: async (filter) => rpc('discoverAgents', filter || {}),
      register: async (opts) => rpc('registerAgent', opts || {}),
      unregister: async (nameOrOpts, opts) => {
        if (typeof nameOrOpts === 'string') return rpc('unregisterAgent', Object.assign({}, opts || {}, { name: nameOrOpts }));
        return rpc('unregisterAgent', nameOrOpts || {});
      },
      handoff: async (opts) => rpc('handoffAgent', opts || {}),
      send: async (opts) => rpc('sendToAgent', opts || {}),
    }),
    sessions: Object.freeze({
      spawn: async (opts) => rpc('spawnSession', opts || {}),
      archive: async (targetOrOpts, opts) => {
        if (typeof targetOrOpts === 'string') return rpc('archiveSession', Object.assign({}, opts || {}, { target: targetOrOpts }));
        return rpc('archiveSession', targetOrOpts || {});
      },
      rename: async (targetOrOpts, title) => {
        if (typeof targetOrOpts === 'string') return rpc('renameSession', { target: targetOrOpts, title });
        return rpc('renameSession', targetOrOpts || {});
      },
    }),
    schedules: Object.freeze({
      list: async (filter) => {
        const res = await rpc('listSchedules', {});
        if (!filter || typeof filter !== 'object' || !Array.isArray(res && res.schedules)) return res;
        let list = res.schedules;
        if (filter.enabled !== undefined) list = list.filter((s) => Boolean(s.enabled) === Boolean(filter.enabled));
        if (filter.triggerType) {
          const tt = String(filter.triggerType).trim().toLowerCase();
          list = list.filter((s) => String(s.triggerType || '').toLowerCase() === tt);
        }
        if (filter.action) {
          const act = String(filter.action).trim().toLowerCase();
          list = list.filter((s) => String(s.action || '').toLowerCase() === act);
        }
        if (filter.targetAgent) {
          const ta = String(filter.targetAgent).trim().replace(/^@+/, '').toLowerCase();
          list = list.filter((s) => String(s.targetAgent || '').trim().replace(/^@+/, '').toLowerCase() === ta);
        }
        if (filter.query) {
          const q = String(filter.query).trim().toLowerCase();
          list = list.filter((s) => [s.id, s.name, s.cron, s.eventTopic, s.targetAgent, s.prompt].join(' ').toLowerCase().includes(q));
        }
        return Object.assign({}, res, { count: list.length, schedules: list });
      },
      create: async (opts) => rpc('createSchedule', opts || {}),
      update: async (idOrObj, patch) => {
        if (typeof idOrObj === 'string') {
          return rpc('manageSchedule', Object.assign({}, patch || {}, { id: idOrObj, op: 'update' }));
        }
        return rpc('manageSchedule', Object.assign({}, idOrObj || {}, { op: 'update' }));
      },
      manage: async (idOrObj, op, opts) => {
        if (typeof idOrObj === 'string') {
          return rpc('manageSchedule', Object.assign({}, opts || {}, { id: idOrObj, op }));
        }
        return rpc('manageSchedule', idOrObj || {});
      },
    }),
    inbox: Object.freeze({
      list: async (filter) => {
        const opts = filter && typeof filter === 'object' ? filter : {};
        const res = await rpc('inbox', opts);
        if (!opts.compact || !Array.isArray(res && res.items)) return res;
        const clip = (v, n) => {
          const s = String(v === undefined || v === null ? '' : v).trim();
          return s.length > n ? (s.slice(0, Math.max(1, n - 1)).trimEnd() + '…') : s;
        };
        const compactItems = res.items.map((item) => {
          const d = item && item.delivery && typeof item.delivery === 'object' ? item.delivery : null;
          return Object.assign(
            {
              id: item.id,
              kind: item.kind,
              from: item.from,
              to: item.to,
              title: item.title,
              preview: clip(item.message, 240),
              read: Boolean(item.read),
              createdAt: item.createdAt,
            },
            item.messageKind ? { messageKind: item.messageKind } : {},
            item.topic ? { topic: item.topic } : {},
            item.threadId ? { threadId: item.threadId } : {},
            item.inReplyTo ? { inReplyTo: item.inReplyTo } : {},
            item.subtitle ? { subtitle: item.subtitle } : {},
            Array.isArray(item.items) && item.items.length ? { itemCount: item.items.length } : {},
            d ? { delivery: Object.assign({ ok: Boolean(d.ok) }, d.queued !== undefined ? { queued: Boolean(d.queued) } : {}, d.status ? { status: d.status } : {}, d.deliveryId ? { deliveryId: d.deliveryId } : {}, d.error ? { error: clip(d.error, 160) } : {}) } : {}
          );
        });
        return Object.assign({}, res, { compact: true, items: compactItems });
      },
      get: async (id) => {
        const res = await rpc('inbox', { id: String(id || '').trim(), limit: 1 });
        const item = Array.isArray(res && res.items) && res.items.length ? res.items[0] : null;
        return { ok: Boolean(res && res.ok), item };
      },
      markRead: async (idOrOpts) => {
        if (typeof idOrOpts === 'string') {
          const id = idOrOpts.trim();
          if (!id) return { ok: false, error: 'hub.inbox.markRead requires a non-empty id, { ids }, { from }, { threadId }, or { all: true }' };
          return rpc('markNotificationsRead', { id, requireExplicitFilter: true });
        }
        if (!idOrOpts || typeof idOrOpts !== 'object' || Array.isArray(idOrOpts)) {
          return { ok: false, error: 'hub.inbox.markRead requires an id string or options object ({ id?, ids?, from?, threadId?, all? })' };
        }
        return rpc('markNotificationsRead', Object.assign({}, idOrOpts, { requireExplicitFilter: true }));
      },
    }),
    memory: Object.freeze({
      search: async (queryOrOpts, opts) => {
        if (typeof queryOrOpts === 'string') {
          return rpc('memorySearch', Object.assign({}, opts || {}, { mode: 'search', query: queryOrOpts }));
        }
        return rpc('memorySearch', Object.assign({ mode: 'search' }, queryOrOpts || {}));
      },
      outline: async (opts) => rpc('memorySearch', Object.assign({}, opts || {}, { mode: 'outline' })),
      stats: async (opts) => rpc('memorySearch', Object.assign({}, opts || {}, { mode: 'stats' })),
    }),
    peers: Object.freeze({
      list: async (opts) => rpc('peers', Object.assign({}, opts || {}, { op: 'list' })),
      status: async (opts) => rpc('peers', Object.assign({}, opts || {}, { op: 'status' })),
      ping: async (name) => rpc('peers', name ? { op: 'ping', name } : { op: 'ping' }),
      outbox: async (filter) => rpc('listOutbox', filter || {}),
      flush: async (peerOrOpts) => {
        if (typeof peerOrOpts === 'string') return rpc('flushOutbox', { peer: peerOrOpts, force: true });
        return rpc('flushOutbox', Object.assign({ force: true }, peerOrOpts || {}));
      },
      sendFile: async (opts) => rpc('sendFile', opts || {}),
    }),
    events: Object.freeze({
      emit: async (topicOrOpts, opts) => {
        if (typeof topicOrOpts === 'string') {
          return rpc('emitEvent', Object.assign({}, opts || {}, { topic: topicOrOpts }));
        }
        return rpc('emitEvent', topicOrOpts || {});
      },
    }),
    notifyUser: async (opts) => rpc('notifyUser', opts || {}),
  });

  return async function runUser(userFn) {
    try {
      const result = await userFn(hub, env, sandboxConsole);
      if (typeof result === 'function' || typeof result === 'symbol') {
        return JSON.stringify({
          ok: false,
          error: 'Return value is not JSON-serializable (' + typeof result + ')',
          logs,
        });
      }
      let resultJson;
      try {
        resultJson = JSON.stringify(result === undefined ? null : result);
      } catch (serErr) {
        return JSON.stringify({
          ok: false,
          error: 'Return value is not JSON-serializable: ' + String(serErr && serErr.message ? serErr.message : serErr),
          logs,
        });
      }
      if (resultJson === undefined) resultJson = 'null';
      return JSON.stringify({ ok: true, resultJson, logs });
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err);
      const name = err && err.name ? String(err.name) : 'Error';
      const stack = err && err.stack ? String(err.stack).split('\\n').slice(0, 6).join('\\n') : '';
      return JSON.stringify({
        ok: false,
        error: name === 'Error' ? msg : (name + ': ' + msg),
        stack,
        logs,
      });
    }
  };
})`;

const compiledBootstrap = new vm.Script(VM_BOOTSTRAP_SRC, { filename: 'hub_exec_bootstrap.js' });
const compiledInvoke = new vm.Script(
  '(() => { const r = __hubExecRun; const f = __hubExecFn; delete globalThis.__hubExecRun; delete globalThis.__hubExecFn; return r(f); })()',
  { filename: 'hub_exec_invoke.js' }
);

/**
 * Execute an async JavaScript body in an isolated VM context against Personal Hub ops.
 */
export async function executeHubCode({
  code,
  timeoutMs = DEFAULT_HUB_EXEC_TIMEOUT_MS,
  callOp,
  env = {},
  maxResultBytes = DEFAULT_HUB_EXEC_MAX_RESULT_BYTES,
} = {}) {
  const src = String(code ?? '').trim();
  if (!src) return { ok: false, error: 'code is required' };
  if (typeof callOp !== 'function') return { ok: false, error: 'callOp callback is required' };

  const rawTimeout = Number(timeoutMs);
  const effectiveTimeout = Number.isFinite(rawTimeout)
    ? Math.max(MIN_HUB_EXEC_TIMEOUT_MS, Math.min(MAX_HUB_EXEC_TIMEOUT_MS, Math.floor(rawTimeout)))
    : DEFAULT_HUB_EXEC_TIMEOUT_MS;
  const effectiveMaxBytes = Number.isFinite(Number(maxResultBytes)) && Number(maxResultBytes) > 0
    ? Math.floor(Number(maxResultBytes))
    : DEFAULT_HUB_EXEC_MAX_RESULT_BYTES;

  const envObj = {
    conversationId: String(env.conversationId || ''),
    projectId: String(env.projectId || ''),
    dataDir: String(env.dataDir || ''),
  };

  let timedOut = false;

  const bridgeCall = async (opName, argsJson) => {
    if (timedOut) {
      return JSON.stringify({ ok: false, error: `hub_exec timed out after ${effectiveTimeout}ms` });
    }
    const op = String(opName || '').trim();
    if (!ALLOWED_BRIDGE_OPS.has(op)) {
      return JSON.stringify({ ok: false, error: `Operation "${op}" is not allowed inside hub_exec` });
    }
    let parsedArgs = {};
    try {
      const p = argsJson ? JSON.parse(String(argsJson)) : {};
      parsedArgs = p && typeof p === 'object' && !Array.isArray(p) ? { ...p } : {};
    } catch {
      return JSON.stringify({ ok: false, error: `Invalid arguments for "${op}"` });
    }

    if (op === 'registerAgent') {
      if (!String(parsedArgs.conversationId || parsedArgs.sessionId || '').trim() && envObj.conversationId) {
        parsedArgs.conversationId = envObj.conversationId;
      }
      if (!String(parsedArgs.projectId || '').trim() && envObj.projectId) {
        parsedArgs.projectId = envObj.projectId;
      }
    } else if (op === 'spawnSession') {
      const regProjectId = typeof parsedArgs.registerAs === 'object' && parsedArgs.registerAs && !Array.isArray(parsedArgs.registerAs)
        ? String(parsedArgs.registerAs.projectId || '').trim()
        : '';
      if (parsedArgs.projectId === undefined && !regProjectId && envObj.projectId) {
        parsedArgs.projectId = envObj.projectId;
      }
    }
    if (CALLER_ATTRIBUTED_OPS.has(op)) {
      if (!String(parsedArgs.callerConversationId || parsedArgs.callerSessionId || '').trim() && envObj.conversationId) {
        parsedArgs.callerConversationId = envObj.conversationId;
      }
    }

    try {
      const value = await callOp(op, parsedArgs);
      return JSON.stringify({ ok: true, value });
    } catch (err) {
      return JSON.stringify({ ok: false, error: String(err?.message || err) });
    }
  };

  // Fresh isolated VM context with string/wasm code generation disabled
  const ctx = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });

  // Compile user function inside the isolated realm (catches syntax errors cleanly with line info)
  let userScript;
  try {
    userScript = new vm.Script(`(async function(hub, env, console) {\n${src}\n})`, {
      filename: 'hub_exec.js',
      lineOffset: -1,
    });
  } catch (err) {
    return {
      ok: false,
      error: `SyntaxError: ${err?.message || err}`,
    };
  }

  let execPromise;
  try {
    const bootstrapFactory = compiledBootstrap.runInContext(ctx, { timeout: effectiveTimeout });
    const runUser = bootstrapFactory(bridgeCall, JSON.stringify(envObj), JSON.stringify(HUB_HELP_TOPICS));
    const userFn = userScript.runInContext(ctx, { timeout: effectiveTimeout });
    ctx.__hubExecRun = runUser;
    ctx.__hubExecFn = userFn;
    execPromise = compiledInvoke.runInContext(ctx, { timeout: effectiveTimeout });
  } catch (err) {
    return {
      ok: false,
      error: `${err?.name || 'Error'}: ${err?.message || err}`,
    };
  }

  let timer = null;
  try {
    const rawOutcome = await Promise.race([
      Promise.resolve(execPromise),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`hub_exec timed out after ${effectiveTimeout}ms`));
        }, effectiveTimeout);
        timer.unref?.();
      }),
    ]);

    const outcome = JSON.parse(String(rawOutcome || '{}'));
    const logs = Array.isArray(outcome.logs) ? outcome.logs : [];
    if (!outcome.ok) {
      return {
        ok: false,
        error: outcome.error || 'hub_exec runtime error',
        ...(outcome.stack ? { stack: outcome.stack } : {}),
        ...(logs.length ? { logs } : {}),
      };
    }

    const resultJson = String(outcome.resultJson ?? 'null');
    const resultBytes = Buffer.byteLength(resultJson, 'utf8');
    if (resultBytes > effectiveMaxBytes) {
      return {
        ok: true,
        truncated: true,
        resultBytes,
        maxBytes: effectiveMaxBytes,
        preview: `${resultJson.slice(0, 4000)}…`,
        hint: `Result exceeded ${Math.round(effectiveMaxBytes / 1024)} KB limit; filter, slice, or map only the needed fields inside your hub_exec code.`,
        ...(logs.length ? { logs } : {}),
      };
    }

    const parsedResult = JSON.parse(resultJson);
    return {
      ok: true,
      result: parsedResult,
      ...(logs.length ? { logs } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: String(err?.message || err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
