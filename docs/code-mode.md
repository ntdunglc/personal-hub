# Personal Hub Code Mode (`hub_exec`)

By default (`PERSONAL_HUB_MCP_MODE=code`, or `--mcp-mode=code`), `personal_hub_mcp` exposes a **single MCP tool**: `hub_exec`. This cuts MCP tool-schema overhead by ~95% while letting agents run single calls, parallel lookups (`Promise.all`), JavaScript filtering/joins, and compact projections in one tool turn.

To re-enable the 18 legacy individual `hub_*` tools alongside `hub_exec` for older MCP clients, set `PERSONAL_HUB_MCP_MODE=hybrid` (or pass `--mcp-mode=hybrid`). In default `code` mode, invoking a retired `hub_*` tool directly returns an actionable error showing the exact `hub_exec` replacement.

## Signature & Sandbox Guarantees

- **MCP input:** `{ code: string, timeoutMs?: number }` (`timeoutMs` defaults to `30000`, clamped `1000..120000`).
- **Execution wrapper:** Your `code` runs as `async (hub, env, console) => { <code> }`.
- **Isolation:** Executed in a fresh Node.js `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })` with **no** `process`, `require`, `fs`, `child_process`, `fetch`, `Buffer`, or host-realm prototype exposure. Every `hub.*` method and returned Promise belongs to the guest realm and communicates exclusively via JSON strings over local Personal Hub IPC (`hub.sock`, with automatic offline read fallback).
- **Output cap:** Return values must be JSON-serializable and are capped at **24 KB** (`24576` bytes). If exceeded, `hub_exec` returns `{ ok: true, truncated: true, resultBytes, maxBytes, preview, hint }`.
- **Logs:** `console.log` / `warn` / `error` output is captured (bounded to 50 lines / 8 KB) and included under `logs` only when non-empty.
- **Error contract (`hub.assert`):** Every `hub.*` call returns `{ ok: false, error }` instead of throwing on Hub-level errors (validation, not-found, etc.). Wrap chained calls with `hub.assert(res, label?)` to throw immediately when `!res?.ok` and return `res` when `ok: true`.
- **Built-in help:** Call `return hub.help()` (overview + return shapes) or `return hub.help("<namespace>")` (`"agents"`, `"sessions"`, `"schedules"`, `"inbox"`, `"memory"`, `"peers"`, `"events"`, `"notifyUser"`, `"env"`) anytime inside `hub_exec` for method signatures, inner item shapes, and examples.

## Typed `hub.*` SDK Reference & Return Shapes

Every method returns a response object — always unwrap the named collection key (`agents`, `schedules`, `items`, `results`, `peers`) rather than mapping the wrapper object directly.

### Environment (`env`)
```ts
env: Readonly<{
  conversationId: string; // auto-filled on hub.agents.register() when omitted
  projectId: string;      // auto-filled on hub.agents.register() & hub.sessions.spawn() when omitted
  dataDir: string;
}>
```

### Status, Assertions & Help
```ts
hub.assert<T extends { ok: boolean; error?: string }>(res: T, label?: string): T
hub.help(topic?: string): HelpDoc
hub.status(opts?: { fresh?: boolean }): Promise<{
  ok: boolean;
  running: boolean;
  adapter: string;
  availableRuntimes: string[];
  counts: { agents, onlineAgents, schedules, activeSchedules, watchers, runningWatchers, peers, outboxQueued, notifications, unreadNotifications, inboxMessages, unreadInbox, needsReply };
  federation: { enabled, listening, nodeName, port, url, peerCount, enabledPeerCount, queuedOutbox };
  quota: QuotaStatus;
  peers: Peer[];
}>

hub.quota(opts?: { includePeers?: boolean; fresh?: boolean }): Promise<{
  ok: boolean;
  nodeName: string;
  supported: boolean;
  source: string;
  updatedAt: number | null;
  stale: boolean;
  canRefresh: boolean;
  planTier: string | null;
  accountHint: string | null;
  buckets: QuotaBucket[];
  peers?: PeerQuota[];
}>
```

### Agents (`hub.agents`)
```ts
hub.agents.discover(filter?: {
  agentType?: "chief-of-staff" | "lead" | "worker";
  reportsTo?: string;
  capability?: string;
  workspace?: string;
  projectId?: string;
  tag?: string;
  status?: string;
  subscription?: string;
  query?: string;
  includeHidden?: boolean;
  includePeers?: boolean;
  peer?: string;
  fresh?: boolean;
  compact?: boolean;
  limit?: number;
  offset?: number;
}): Promise<{ ok: boolean; count: number; total: number; agents: Agent[]; peerErrors?: PeerError[] }>

hub.agents.register(opts: {
  name: string;
  conversationId?: string;
  sessionId?: string;
  agentType?: "chief-of-staff" | "lead" | "worker";
  reportsTo?: string;
  role?: string;
  description?: string;
  capabilities?: string[];
  tags?: string[];
  subscriptions?: string[];
  workspace?: string;
  projectId?: string;
  homeDir?: string;
  discoverable?: boolean;
  runtime?: string;
  status?: "online" | "idle" | "busy" | "offline";
  ttlMinutes?: number;
  metadata?: Record<string, unknown>;
}): Promise<{ ok: boolean; agent: Agent }>

hub.agents.unregister(name: string, opts?: { archive?: boolean; cleanupSchedules?: boolean }): Promise<{ ok: boolean; removed: string; removedSchedules: string[]; sessionId?: string; archived?: boolean; archiveResult?: unknown; archiveError?: string }>

hub.agents.handoff(opts: {
  name: string;
  newConversationId?: string;
  newSessionId?: string;
  oldConversationId?: string;
  oldSessionId?: string;
  reason?: string;
  summary?: string;
  migrateSchedules?: boolean;
}): Promise<{ ok: boolean; agent: Agent }>

hub.agents.send(opts: {
  target?: string;      // local slug, "<peer>:<agent>", or sessionId
  targets?: string[];   // multicast sharing one threadId
  message: string;
  from?: string;        // auto-resolved from env.conversationId when omitted (or "personal-hub") if caller is registered
  title?: string;
  kind?: "direct" | "report" | "delegation" | "request" | "onboarding" | "handoff" | "query";
  topic?: string;
  threadId?: string;
  inReplyTo?: string;
  runtime?: string;
}): Promise<{ ok: boolean; target?: string; threadId?: string; queued?: boolean; delivered?: boolean; deliveryId?: string; results?: unknown[] }>
```

### Sessions (`hub.sessions`)
```ts
hub.sessions.spawn(opts: {
  prompt: string;
  title?: string;
  model?: string;
  profile?: string;
  projectId?: string;
  runtime?: string;
  from?: string;        // auto-resolved from env.conversationId when omitted (or "personal-hub") if caller is registered
  registerAs?: string | Record<string, unknown>;
}): Promise<{ ok: boolean; sessionId: string | null; conversationId: string | null; projectId?: string; registeredAgent?: Agent | null }>

hub.sessions.archive(targetOrOpts: string | { target?: string; sessionId?: string; conversationId?: string; archived?: boolean; unregister?: boolean; cleanupSchedules?: boolean }, opts?): Promise<{ ok: boolean; sessionId: string; archived: boolean }>

hub.sessions.rename(targetOrOpts: string | { target?: string; sessionId?: string; conversationId?: string; title: string }, title?: string): Promise<{ ok: boolean; sessionId: string; title: string }>
```

### Schedules (`hub.schedules`)
```ts
hub.schedules.list(filter?: {
  enabled?: boolean;
  triggerType?: "cron" | "once" | "event" | "watcher";
  action?: "wake_agent" | "new_conversation" | "notify_user" | "emit_event";
  targetAgent?: string;
  query?: string;
}): Promise<{ ok: boolean; count: number; schedules: Schedule[] }>

hub.schedules.create(opts: {
  name: string;
  triggerType: "cron" | "once" | "event" | "watcher";
  enabled?: boolean;           // default: true
  cron?: string;               // required when triggerType="cron"
  timezone?: string;
  runAt?: string;              // required ISO 8601 when triggerType="once"
  eventTopic?: string;         // required for triggerType="event" or action="emit_event" on cron/once; default "watcher.event" for watcher
  emitTopic?: string;          // alias for eventTopic on cron/once (persisted as schedule.eventTopic); distinct emitted topic on triggerType="event"
  command?: string;            // required when triggerType="watcher"
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  cooldownSeconds?: number;    // alias for minIntervalSeconds on watcher
  minIntervalSeconds?: number;
  debounceMs?: number;
  maxEventsPerMinute?: number;
  action?: "wake_agent" | "new_conversation" | "notify_user" | "emit_event"; // default: "emit_event" for watcher, "wake_agent" otherwise
  targetAgent?: string;        // required (or conversationId) for action="wake_agent"; accepts local slug or remote "<peer>:<agent>" (federated delivery + durable outbox when peer is offline)
  conversationId?: string;
  runtime?: string;
  fallbackNewConversation?: boolean;
  model?: string;
  title?: string;
  prompt?: string;             // required for wake_agent/notify_user/new_conversation on cron/once/event; optional for watcher or action="emit_event"
  message?: string;            // alias for prompt
  sound?: string;
  maxRuns?: number;
  deleteOnComplete?: boolean;
  expiresAt?: string;
  catchUp?: boolean;
}): Promise<{ ok: boolean; schedule: Schedule }>

// Pass newName to rename (name also renames when idOrName is an id); title updates the message/notification subject separately.
hub.schedules.update(idOrName: string, patch: {
  name?: string;
  newName?: string;
  title?: string;
  cron?: string;
  timezone?: string;
  runAt?: string;
  eventTopic?: string;
  emitTopic?: string;
  prompt?: string;
  message?: string;
  enabled?: boolean;
  cooldownSeconds?: number;
  minIntervalSeconds?: number;
  debounceMs?: number;
  maxEventsPerMinute?: number;
  expiresAt?: string;
  targetAgent?: string;
}): Promise<{ ok: boolean; updated: string[]; schedule: Schedule }>

hub.schedules.manage(idOrName: string, op: "enable" | "disable" | "pause" | "resume" | "update" | "run_now" | "restart" | "delete", opts?: Record<string, unknown>): Promise<{ ok: boolean; schedule?: Schedule; deleted?: string; execution?: unknown }>
```

### Inbox (`hub.inbox`)
```ts
// Inside hub_exec, hub.inbox.list() returns full InboxItem[] (full message, payload, optional replyTo/userResponse)
// by default so your JS can filter/regex on message before projecting.
// Pass compact: true to return CompactInboxItem[] (<=240-char preview instead of full message, omitting payload and empty inReplyTo/subtitle/threadId).
// (Standalone `hub_inbox` MCP tool defaults to compact: true.)
hub.inbox.list(filter?: {
  id?: string;
  unreadOnly?: boolean;
  kind?: string;
  threadId?: string;
  participant?: string;
  query?: string;
  limit?: number;
  compact?: boolean;
}): Promise<{ ok: boolean; compact?: true; unreadCount: number; total: number; items: InboxItem[] | CompactInboxItem[] }>

hub.inbox.get(id: string): Promise<{ ok: boolean; item: InboxItem | null }>

// Requires an id string or an options object with at least one filter (id, ids, from, threadId) or { all: true }.
hub.inbox.markRead(
  idOrOpts: string | { id?: string; ids?: string[]; from?: string; threadId?: string; all?: boolean }
): Promise<{ ok: boolean; markedCount: number; ids: string[]; unreadCount: number; unreadInbox: number }>
```

### Markdown Memory (`hub.memory`)
```ts
hub.memory.search(
  queryOrOpts: string | { query: string; agent?: string; dirs?: string | string[]; limit?: number; full?: boolean },
  opts?: { agent?: string; dirs?: string | string[]; limit?: number; full?: boolean }
): Promise<{ ok: boolean; mode: "search"; query: string; ftsQuery: string; fallbackOr: boolean; count: number; total: number; results: MemoryHit[]; sync: unknown }>

// `path` matches relPath, absPath, or basename.
hub.memory.outline(opts?: { agent?: string; path?: string; dirs?: string | string[] }): Promise<{ ok: boolean; mode: "outline"; fileCount: number; sectionCount: number; files: OutlineFile[]; sync: unknown }>
hub.memory.stats(opts?: { agent?: string; dirs?: string | string[]; oversizedLines?: number }): Promise<{ ok: boolean; mode: "stats"; dbPath: string; totalFiles: number; totalSections: number; totalLines: number; totalBytes: number; byAgent: unknown[]; files: StatsFile[]; advisories: unknown[]; sync: unknown }>
```
`hub.memory.search` preserves uppercase `OR`, `AND`, and `NOT` FTS5 boolean operators without quoting them as literal words.

### Peers & Federation Outbox (`hub.peers`)
```ts
hub.peers.list(opts?: { fresh?: boolean }): Promise<{ ok: boolean; count: number; federation: FederationStatus; peers: Peer[] }>
hub.peers.status(opts?: { fresh?: boolean }): Promise<{ ok: boolean; federation: FederationStatus; peers: Peer[] }>
hub.peers.ping(name?: string): Promise<{ ok: boolean; count: number; results: PingResult[] }>
hub.peers.outbox(filter?: { peer?: string; status?: "queued" | "delivered" | "expired" | "failed"; limit?: number }): Promise<{ ok: boolean; queuedCount: number; queuedByPeer: Record<string, number>; count: number; items: OutboxItem[] }>
hub.peers.flush(peer?: string): Promise<{ ok: boolean; attempted: number; delivered: number; expired: number; failed: number; remaining: number; peers: unknown[] }>
hub.peers.sendFile(opts: { peer: string; sourcePath: string; filename?: string; targetAgent?: string; threadId?: string; title?: string; message?: string; from?: string }): Promise<{ ok: boolean; transferId: string; bytes: number; sha256: string; remotePath: string }>
```

### Events & User Notifications
```ts
hub.events.emit(
  topicOrOpts: string | { topic: string; title?: string; message?: string; from?: string; payload?: Record<string, unknown>; notifyUser?: boolean; sound?: string },
  opts?: { title?: string; message?: string; from?: string; payload?: Record<string, unknown>; notifyUser?: boolean; sound?: string }
): Promise<{ ok: boolean; topic: string; matchedAgents: string[]; matchedSchedules: string[]; deliveries: unknown[]; notification: InboxItem }>
hub.notifyUser(opts: { title?: string; subtitle?: string; message?: string; from?: string; replyTo?: string; items?: unknown[]; sound?: string; macos?: boolean; threadId?: string }): Promise<{ ok: boolean; notification: InboxItem; macos?: unknown }>
```

### Inner Item Shapes
```ts
StatusCounts:     { agents, onlineAgents, schedules, activeSchedules, watchers, runningWatchers, peers, outboxQueued, notifications, unreadNotifications, inboxMessages, unreadInbox, needsReply }
QuotaStatus:      { ok, supported, source, updatedAt, stale, canRefresh, planTier, accountHint, buckets: QuotaBucket[] }
QuotaBucket:      { id, label, remainingFraction, remainingPercent, remainingAmount, resetAt, resetInSeconds, disabled, window?, group? }
Agent:            { name, agentType, role, status, effectiveStatus, reportsTo, directReports, conversationId, homeDir, description, capabilities, tags, workspace, projectId, generation, remote?, peer? }
Schedule:         { id, name, enabled, triggerType, cron?, timezone?, runAt?, eventTopic?, action, targetAgent?, conversationId?, title, prompt, nextRunAt, runCount, lastRunAt, lastStatus, lastError, retryCount, nextRetryAt, expiresAt?, watcherState? }
InboxItem:        { id, kind, messageKind?, topic?, from, to, threadId, inReplyTo?, title, subtitle?, message, read, createdAt, replyTo?, userResponse?, delivery?, items?, payload? }
CompactInboxItem: { id, kind, messageKind?, topic?, from, to, threadId?, inReplyTo?, title, subtitle?, preview, read, createdAt, itemCount?, delivery? }
MemoryHit:        { agent, relPath, absPath, heading, headingPath, level, tags, startLine, endLine, bytes, score, snippet, body? }
OutlineFile:      { agent, relPath, absPath, lineCount, size, sections: OutlineSection[] }
OutlineSection:   { heading, headingPath, level, tags, startLine, endLine, bytes }
StatsFile:        { agent, relPath, absPath, lineCount, sectionCount, size }
Peer:             { name, url, tokenMasked, enabled, remoteNodeName, lastSeenAt, lastError, queuedCount, quota }
PingResult:       { name, url, ok, latencyMs, remoteNodeName?, version?, agentCount?, queuedCount?, quota?, error? }
PeerQuota:        { name, remoteNodeName, enabled, lastSeenAt, lastError, quota }
OutboxItem:       { deliveryId, peerName, targetAgent, fromAgent, kind, title, threadId, status, attempts, lastError, createdAt, nextRetryAt, expiresAt, deliveredAt }
```

## Recipes

### 1. Compact Team Directory Across Local + Paired Peers
```js
const { agents, peerErrors } = await hub.agents.discover({ includePeers: true });
return {
  agents: agents.map(a => ({
    name: a.name,
    type: a.agentType,
    role: a.role,
    status: a.effectiveStatus,
    reportsTo: a.reportsTo || null,
  })),
  peerErrors: peerErrors || [],
};
```

### 2. Combined Memory Search + Thread Context in One Turn
```js
const [mem, inbox] = await Promise.all([
  hub.memory.search("archive.ph OR archive_today OR archive-redirect", { limit: 6 }),
  hub.inbox.list({ query: "archive", limit: 10 }),
]);
return {
  memoryHits: mem.results.map(r => ({ agent: r.agent, file: r.relPath, lines: `${r.startLine}-${r.endLine}`, heading: r.headingPath, snippet: r.snippet })),
  inboxHits: inbox.items.map(i => ({ id: i.id, from: i.from, to: i.to, title: i.title, preview: String(i.message || "").slice(0, 180) })),
};
```

### 3. Audit Stale Agents With Active Schedules
```js
const [{ agents }, { schedules }] = await Promise.all([
  hub.agents.discover({ includePeers: false }),
  hub.schedules.list({ enabled: true }),
]);
const stale = new Set(agents.filter(a => a.effectiveStatus !== "online").map(a => a.name));
return schedules
  .filter(s => stale.has(s.targetAgent))
  .map(s => ({ id: s.id, name: s.name, target: s.targetAgent, trigger: s.cron || s.runAt || s.eventTopic }));
```

### 4. Update a Cron Schedule Without Delete + Recreate
```js
const res = await hub.schedules.update("Daily Digest", {
  cron: "30 8 * * 1-5",
  prompt: "Run the weekday 8:30 AM digest.",
  enabled: true,
});
return { ok: res.ok, updated: res.updated, nextRunAt: res.schedule?.nextRunAt };
```

### 5. Check Peer Outbox & Flush Queued Messages
```js
const [peersRes, outboxRes] = await Promise.all([
  hub.peers.list(),
  hub.peers.outbox({ status: "queued" }),
]);
const flushRes = outboxRes.queuedCount > 0 ? await hub.peers.flush() : null;
return {
  peers: peersRes.peers.map(p => ({ name: p.name, queued: p.queuedCount, lastError: p.lastError })),
  queuedBefore: outboxRes.queuedCount,
  flushRes,
};
```
