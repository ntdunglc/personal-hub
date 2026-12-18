---
name: personal-hub
description: Use the always-on Personal Hub daemon and MCP server (personal_hub_mcp) to schedule persistent cron/one-shot/event wake-ups that survive restarts, spawn standalone agent sessions, send OS or agent-to-agent notifications, and register/discover persistent agents.
---

# Personal Hub

Personal Hub is a runtime-agnostic always-on daemon + MCP server (`personal_hub_mcp`) that persists state across restarts in `<DATA_DIR>/state.db` (zero-dependency SQLite WAL, defaulting to `~/.personal-hub` or your host's configured `PERSONAL_HUB_DATA_DIR`).

## Core Workflows

### 1. Self-Register Agents, Team Collaboration & Discover Peers
- Call `hub_register_agent` to register or heartbeat any agent (`chief-of-staff`, `lead`, or `worker`):
  - `name` (required): short unique slug (e.g. `"chief-of-staff"`, `"personal-hub-maintainer"`).
  - `sessionId` / `conversationId`: your current session ID (auto-populated from host environment when omitted).
  - `agentType`: `"chief-of-staff"`, `"lead"` (default), or `"worker"` (preserved on heartbeat updates).
  - `reportsTo`: registered name, `sessionId`, or `conversationId` to report upward to (preserved on heartbeat updates). Keeps reporting shallow (max depth **4** nodes, e.g. `chief-of-staff` → `lead` → `worker` → `helper-worker`, cycle-checked): `chief-of-staff` works at top level (no `reportsTo`); `lead` may report to `chief-of-staff` (or work independently); `worker` may report to `chief-of-staff`, `lead`, or another `worker`.
  - `runtime`: optional runtime adapter slug for multi-runtime routing (see `hub_status` `availableRuntimes`; omit to use the daemon default adapter).
  - **Registry Principle**: Personal Hub's registry is for **durable agent communication** (discoverability, Inbox threads, persistent schedules, `/handoff`). Isolated ephemeral child sessions spawned by a `lead` or focused `worker` do **not** need to be registered (omit `registerAs` on `hub_spawn_session`), **but MUST be reported upward** (spawned `sessionId` + purpose via `hub_send_to_agent`) when created and archived via `hub_archive_session({ sessionId })` when done.
  - `capabilities`: concrete tasks/skills peers can collaborate on or delegate (e.g. `["code-review", "deploy", "research"]`).
  - `projectId`: project identifier for project-scoped discovery (auto-populated from host environment if omitted).
  - `discoverable`: boolean (default `true`) to opt in/out of default peer discovery.
  - `homeDir`: durable per-agent home folder (see the **`agent-home`** skill at `../agent-home/SKILL.md`; auto-defaulted to `<DATA_DIR>/agents/<name>/` for `chief-of-staff` and `lead` agents, opt-in for recurring `worker`s, empty for one-off `worker`s).
  - Also supports `role`, `description`, `tags`, `subscriptions` (event topic wildcards like `["build.failed", "deploy.*"]`), `workspace`, `status` (`online`, `idle`, `busy`, `offline`), `ttlMinutes`, and `metadata`.
- Call `hub_register_agent` periodically with `{ name, status }` to refresh your heartbeat without overwriting existing fields.
- Call `hub_discover_agents` to discover peers and team structure (automatically includes discoverable agents from paired remote peer hubs when peers are configured, backed by a 15-second per-peer cache with in-flight coalescing; pass `fresh: true` or run `hub_peers({ op: "ping" })` to force a live refresh, `includePeers: false` for local-only discovery, or `peer: "<peer>"` to query one remote hub). Every returned local agent is enriched with `effectiveStatus`, `sessionId`, and `directReports`, and remote agents are returned as `<peer>:<agent>` with `remote: true`. Supports filters:
  - `agentType` (`"chief-of-staff"`, `"lead"`, `"worker"`)
  - `reportsTo` (matches registered `name`, slug, or `sessionId`/`conversationId`)
  - `capability` (case-insensitive substring or exact match in `capabilities`)
  - `workspace` (exact or normalized path match)
  - `projectId` (exact project ID match)
  - `tag`, `status`, `subscription`, `query` (searches name, `agentType`, `reportsTo`, role, description, `capabilities`, tags, subscriptions, workspace, projectId, and `previousConversationId`)
  - `includeHidden` (default `false`; excludes agents with `discoverable: false` unless `true`)
- Call `hub_spawn_session` to launch a new standalone agent session via the active or specified `runtime` adapter (pass `registerAs` for durable teammates, or omit `registerAs` for isolated ephemeral child sessions — always reporting spawned child `sessionId`s upward and archiving them via `hub_archive_session` when done).
- Call `hub_archive_session` to archive (or unarchive with `archived: false`) a finished worker or retired session by registered agent `target` or `sessionId` (with optional `unregister: true` and `runtime`), or pass `archive: true` to `hub_unregister_agent` to unregister and archive in one step when supported by the session's runtime adapter.
- Call `hub_rename_session` to update a session's sidebar/conversation `title` cleanly by registered agent `target` or `sessionId` when supported by the session's runtime adapter.
- Call `hub_handoff_agent` during a `/handoff` cutover to atomically rebind a registered slug to `newSessionId` / `newConversationId`, append the retiring stretch to `previousConversationId` / `handoffHistory` (`generation` incremented), and migrate matching schedules.
- Call `hub_send_to_agent` with `target` (local agent name, remote `<peer>:<agent>`, `sessionId`, or `conversationId`) — or `targets` (array of local and/or `<peer>:<agent>` targets for bounded-concurrency multicast sharing one `threadId`) — and `message` to wake and message any peer, `chief-of-staff`, remote hub agent, or historical stretch directly (`hub_send_to_agent` always wakes the target via its configured runtime adapter or peer federation; skip unnecessary "ack" replies to avoid noise):
  - Set `kind` to `"direct"` (default), `"report"` (upward status/results), `"delegation"` (task handoff), `"request"` (peer/approval request), `"onboarding"`, `"handoff"` (takeover ACK/cutover), or `"query"` (ask a previous stretch in `handoffHistory` for historical context). Pass optional `threadId` or `inReplyTo` to keep related replies grouped inside the same Inbox conversation thread (if `inReplyTo` is passed, `threadId` is inherited automatically). For multi-agent briefings, policy memos, or coordinated rollouts, pass `targets: [...]` (or reuse one shared `threadId`) so identical broadcasts and all replies collapse cleanly into a single group thread. The envelope and inbox record are labeled with `kind`, and `topic` defaults to `agent.<kind>` unless overridden.

### 2. Persistent Scheduling & Managed Watchers (Survives Restarts & Reboots)
- Use `hub_schedule_create` whenever a task needs a schedule or supervised local watcher that survives restarts or reboots (`catchUp: true` by default for both `cron` and `once`, coalescing missed cron windows into a single catch-up run on wake/boot; set `catchUp: false` to skip missed windows):
  - **Recurring cron:** `triggerType: "cron"`, `cron: "0 9 * * 1-5"`, `timezone: "America/New_York"`, `catchUp: true`
  - **One-shot date/time:** `triggerType: "once"`, `runAt: "2026-12-24T10:00:00-05:00"`, `catchUp: true`
  - **Event-triggered wake:** `triggerType: "event"`, `eventTopic: "deploy.*"`
  - **Managed output-gated watcher subprocess:** `triggerType: "watcher"`, `command` (spawned with `shell: false`), `args` (`string[]`), optional `cwd` (`~` expanded), `env`, `eventTopic` (default `"watcher.event"`), `minIntervalSeconds`, `debounceMs`, `maxEventsPerMinute` (default `30`). Spends zero LLM tokens while idle; each non-empty UTF-8 line flushed to `stdout` (NDJSON `{ topic?, title?, message?, payload?, notifyUser?, sound?, dedupeKey? }` or plain text) triggers the configured `action`, while `stderr` is captured in an in-memory log tail without triggering events. Auto-restarts on crash with exponential backoff (`2s`–`60s`) and cleanly terminates its process group on `pause`/`disable`/`delete`/reload.
- Choose `action`:
  - `"emit_event"` (default for `watcher`) — publishes to Personal Hub's event bus (`hub_emit_event`) to wake subscribed agents and matching `event` schedules
  - `"wake_agent"` — wakes an existing registered agent (`targetAgent`) or `sessionId` / `conversationId` via `hub_send_to_agent` / the runtime adapter (with optional `fallbackNewConversation: true`)
  - `"new_conversation"` — spawns a fresh standalone session via the active runtime adapter
  - `"notify_user"` — sends a native user notification (e.g. macOS Notification Center banner on macOS) + Hub Inbox entry

### 3. Rich User Notifications, Decision Cards & Pub/Sub Events
- Call `hub_notify_user` to send a native user notification (`title`, `subtitle`, `message` with Markdown support, `sound`) and log it in the primary **Inbox** (human↔agent and agent↔agent messages; operational events & schedules appear in **Logs & Events**):
  - For structured multi-item approvals or questions, pass `replyTo` (agent name or `sessionId` to wake when replied to; defaults to `from` when resolvable) and `items` (`[{ id, title, body, suggestions }]`, up to **3 suggestions per item**). The user can toggle suggestions, enter custom replies per item, add an optional note, and send a **single-click batch Markdown reply** back to your session.
- Call `hub_emit_event` with a dot-separated `topic` (e.g. `calendar.alert`, `ci.failed`) to broadcast to all subscribed agents, trigger matching event schedules, and optionally alert the user.
- Call `hub_inbox` to read recent notifications, messages, and activity records.
- Call `hub_memory_search` (or run `personal-hub memory search|outline|stats`) to run incremental SQLite FTS5 full-text search across headings and section content in registered agents' Markdown memory (`notes.md`, `docs/**/*.md`, `mandate.md`, `rules.md`, `handoff.md` — never `state.json`) plus optional extra `dirs` (`PERSONAL_HUB_MEMORY_DIRS`). Supports `mode: "search"` (ranked snippets or `full: true`), `mode: "outline"` (heading tree with line ranges), and `mode: "stats"` (file/section/line counts and oversized `notes.md` advisories).
- Call `hub_peers` (`op: "status" | "list" | "add" | "remove" | "ping"`) to inspect federation status or manage paired remote Personal Hubs across machines (never echoes raw Bearer tokens). For TV-style 6-digit PIN mutual pairing between two machines, open **Pair New Machine** in the UI (or run `personal-hub peer pair`) on one machine and **Join Nearby Hub** (or `personal-hub peer join <host> <6-digit-pin>`) on the other.
- Call `hub_send_file` (`peer`, `sourcePath`, optional `filename`, `targetAgent`, `threadId`, `title`, `message`) — or run `personal-hub peer send-file <peer> <path> [--to <agent>]` / `personal-hub peer transfers` — to stream large files directly to a paired peer hub over `:4189` with incremental SHA-256 verification, atomic `.part` commit into `<DATA_DIR>/transfers/incoming/<transferId>/`, and optional target-agent wake-up.

### 4. Hybrid Code Mode (`hub_exec`) — Multi-Step Queries, Filtering & Orchestration
Use `hub_exec({ code, timeoutMs? })` whenever you need to chain 2+ Personal Hub calls, filter/aggregate large lists, or project only the exact fields you need in **one tool turn** instead of multiple round-trips. Your `code` runs as `async (hub, env) => { <code> }` inside an isolated VM (no `process`, `require`, `fs`, or `fetch`; 24 KB result cap; call `hub.help(topic?)` anytime for inline item shapes & docs).

**Error contract & return shapes:** SDK methods return `{ ok: false, error }` instead of throwing — wrap chained calls with `hub.assert(res, label?)` to fail fast. Always unwrap response object keys (`agents`, `schedules`, `items`, `results`, `peers`).

```ts
env: Readonly<{ conversationId: string; projectId: string; dataDir: string }>
hub.assert(res, label?)                     // throws Error if !res?.ok, else returns res
hub.help(topic?: "agents"|"sessions"|"schedules"|"inbox"|"memory"|"peers"|"events"|"notifyUser"|"env")
hub.status()                                // -> { ok, running, adapter, counts, federation }
hub.agents.discover(filter?)                // -> { ok, count, total, agents, peerErrors? } (supports includeHidden, subscription, includePeers, fresh, etc.)
hub.agents.register(opts)                   // -> { ok, agent } (supports discoverable, runtime, metadata, etc.; auto-fills conversationId/projectId from env)
hub.agents.unregister(name, opts?)          // -> { ok, removed, removedSchedules, archived? }
hub.agents.handoff(opts)                    // -> { ok, agent }
hub.agents.send(opts)                       // kind: "direct"|"report"|"delegation"|"request"|"onboarding"|"handoff"|"query"
hub.sessions.spawn(opts)                    // -> { ok, sessionId, conversationId, projectId?, registeredAgent? }
hub.sessions.archive(targetOrOpts, opts?)   // -> { ok, sessionId, archived }
hub.sessions.rename(targetOrOpts, title?)   // -> { ok, sessionId, title }
hub.schedules.list(filter?)                 // -> { ok, count, schedules } (filter: enabled, triggerType, action, targetAgent, query)
hub.schedules.create(opts)                  // required: name + triggerType (cron->cron, once->runAt, event->eventTopic, watcher->command); optional: enabled, timezone, runtime, fallbackNewConversation, model, sound, expiresAt; action: wake_agent->targetAgent|conversationId+prompt, notify_user/new_conversation->prompt, emit_event->eventTopic|emitTopic (persisted as schedule.eventTopic; prompt optional)
hub.schedules.update(idOrName, patch)       // -> { ok, updated, schedule } (use newName to rename; title updates subject separately)
hub.schedules.manage(idOrName, op, opts?)   // -> { ok, schedule?, deleted?, execution? }
hub.inbox.list(filter?)                     // -> { ok, compact?: true, unreadCount, total, items } (full InboxItem[] in-VM by default with message/payload/replyTo?/userResponse?; pass compact:true for CompactInboxItem[] with <=240-char preview omitting message/payload; standalone hub_inbox defaults to compact)
hub.inbox.get(id)                           // -> { ok, item }
hub.memory.search(queryOrOpts, opts?)       // -> { ok, mode, query, ftsQuery, fallbackOr, count, total, results, sync } (MemoryHit uses score; supports OR / AND / NOT)
hub.memory.outline(opts?)                   // -> { ok, mode, fileCount, sectionCount, files, sync } (path matches relPath/absPath/basename; OutlineFile.sections)
hub.memory.stats(opts?)                     // -> { ok, mode, dbPath, totalFiles, totalSections, totalLines, totalBytes, byAgent, files, advisories, sync }
hub.peers.list()                            // -> { ok, count, federation, peers }
hub.peers.status()                          // -> { ok, federation, peers }
hub.peers.ping(name?)                       // -> { ok, count, results } (PingResult: { name, url, ok, latencyMs, version, agentCount, queuedCount })
hub.peers.outbox(filter?)                   // -> { ok, queuedCount, queuedByPeer, count, items }
hub.peers.flush(peer?)                      // -> { ok, attempted, delivered, expired, failed, remaining, peers }
hub.peers.sendFile(opts)                    // -> { ok, transferId, bytes, sha256, remotePath }
hub.events.emit(topicOrOpts, opts?)         // -> { ok, topic, matchedAgents, matchedSchedules, deliveries, notification }
hub.notifyUser(opts)                        // -> { ok, notification, macos? }
```

**Copy-Pasteable 1-Call Recipes:**
1. **Compact team roster (local + remote):**
   ```js
   const { agents } = await hub.agents.discover({ includePeers: true });
   return agents.map(a => ({ name: a.name, type: a.agentType, role: a.role, status: a.effectiveStatus }));
   ```
2. **Cross-check memory + recent inbox thread in parallel:**
   ```js
   const [mem, box] = await Promise.all([
     hub.memory.search("deploy OR rollback", { limit: 5 }),
     hub.inbox.list({ threadId: "release-prep", limit: 10 }),
   ]);
   return {
     hits: mem.results.map(r => ({ agent: r.agent, file: r.relPath, heading: r.headingPath, snippet: r.snippet })),
     messages: box.items.map(i => ({ from: i.from, title: i.title, text: i.message.slice(0, 200) })),
   };
   ```
3. **Update a schedule in place and confirm next run:**
   ```js
   const res = await hub.schedules.update("Daily Digest", { cron: "30 8 * * 1-5", enabled: true });
   return { ok: res.ok, updated: res.updated, nextRunAt: res.schedule?.nextRunAt };
   ```
4. **Inspect peer health and flush queued outbox messages:**
   ```js
   const { peers } = await hub.peers.list();
   const queuedPeers = peers.filter(p => p.queuedCount > 0);
   const flushed = queuedPeers.length ? await hub.peers.flush() : null;
   return { peers: peers.map(p => ({ name: p.name, queued: p.queuedCount, err: p.lastError })), flushed };
   ```
5. **Find offline/stale agents and active schedules targeting them:**
   ```js
   const [{ agents }, { schedules }] = await Promise.all([
     hub.agents.discover({ includePeers: false }),
     hub.schedules.list({ enabled: true }),
   ]);
   const stale = new Set(agents.filter(a => a.effectiveStatus !== "online").map(a => a.name));
   return schedules.filter(s => stale.has(s.targetAgent)).map(s => ({ id: s.id, name: s.name, target: s.targetAgent }));
   ```

## Bundled Skills

- `personal-hub`: Core workflows for registration, discovery, spawning, scheduling, and pub/sub events.
- `chief-of-staff`: Top-level coordinator manual (`chief-of-staff` · `lead` · `worker`).
- `team-lead`: Operating guide for domain leads and peer collaboration.
- `agent-home`: Canonical specification for durable per-agent `homeDir` folders.
- `handoff`: 3-phase confirmed session rotation, `hub_handoff_agent` linked history, and zero-dangling-resource cleanup.
