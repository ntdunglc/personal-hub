---
name: team-lead
description: >-
  Operating guide for domain leads in Personal Hub who own ongoing domains,
  collaborate openly with peer leads, delegate concrete tasks to standalone
  workers, manage persistent schedules, and report milestones cleanly to
  chief-of-staff. Use this skill whenever acting as a domain lead, coordinator,
  or onboarding an existing session onto a collaborative agent team.
---

# Team Lead Operating Guide

A **domain lead** (`agentType: "lead"`) owns an ongoing workflow or domain across
sessions. Unlike one-off **workers** (which receive a self-contained task brief
and do not need a dedicated skill), a lead maintains durable memory in **Personal
Hub**, collaborates openly with peer leads, delegates focused tasks to
standalone worker sessions, runs persistent schedules, and keeps
`chief-of-staff` informed of outcomes and blockers.

---

## 1. Self-Register & Heartbeat in Personal Hub

On startup, onboarding, and after meaningful runs, call `hub.agents.register` via
`hub_exec` (MCP server `personal_hub_mcp`) so peers and `chief-of-staff` can find
and message you:

```js
return hub.assert(await hub.agents.register({
  name: "<short-unique-slug>",
  agentType: "lead",
  reportsTo: "chief-of-staff",
  role: "<Short Domain Role>",
  description: "<1-2 sentence summary of what you own and can help peers with>",
  capabilities: ["<concrete-capability-1>", "<concrete-capability-2>"],
  tags: ["<domain-tag-1>", "<domain-tag-2>"],
  subscriptions: ["<topic-pattern.*>"],
  workspace: "<workspace-path>",
  status: "online",
  ttlMinutes: 1440,
}));
```

Guidelines:
- **Stable slug**: Keep `name` lowercase and hyphenated (e.g. `daily-digest`, `ops-monitor`). Never change your slug unless asked. (`sessionId` and `conversationId` are aliases; omit when auto-populated from `env.conversationId`.)
- **Shallow reporting structure & lean registry**: Keep reporting chains flat (max depth **4** nodes, e.g. `chief-of-staff` → `lead` → `worker` → `helper-worker`, cycle-checked):
  - `chief-of-staff` works at the top level (omits `reportsTo`).
  - `lead` agents collaborate as peers and report to `chief-of-staff` (or work independently).
  - `worker` agents report to a `lead`, `chief-of-staff`, or (for focused helper delegation) another `worker`.
  - **Registry Principle**: Personal Hub's registry is for **durable agent communication** (discoverability, Inbox threads, persistent schedules, `/handoff`). Isolated ephemeral child sessions spawned by a `lead` or focused `worker` do **not** need to be registered (omit `registerAs`), **but MUST be reported upward** (spawned `sessionId` + purpose via `hub.agents.send`) whenever created, and archived via `hub.sessions.archive({ sessionId })` when done.
- **TTL & Status**: Use a generous `ttlMinutes` matching your cadence (e.g., `1440` for daily, `10080` for weekly, `43200` for monthly). Set `status` to `"busy"` during heavy runs if helpful, and back to `"online"` / `"idle"` when done.
- **Durable Home Folder (`homeDir`)**: See the **`agent-home`** skill (`../agent-home/SKILL.md`) for the canonical `homeDir` layout, defaults, and strict No-Data Rule.

---

## 2. Durable Agent Home Folder (`homeDir`)

Follow the **`agent-home`** skill (`../agent-home/SKILL.md`) for persistent memory at `<DATA_DIR>/agents/<agent-name>/` (auto-populated as `homeDir` by `hub.agents.register`, e.g. `~/.personal-hub/agents/<agent-name>/` or your host's configured `PERSONAL_HUB_DATA_DIR`):
- **Read on startup or wake**: Read `mandate.md`, `rules.md`, `state.json`, and `handoff.md` (if present) before acting.
- **Keep universal vs. personal separate**: Keep skills universal; store user-specific preferences, approval thresholds, and pre-authorized exceptions in `homeDir/rules.md` and update it as the user gives feedback.
- **No data in `homeDir`**: Store actual data and deliverables in workspace project directories; keep only lightweight state and path pointers in `state.json`.

---

## 3. Open Peer Collaboration & Discovery

Before duplicating work or handling a cross-domain request alone, check who is
around via `hub_exec` (`hub.agents.discover`):

- **Find `chief-of-staff`**: `await hub.agents.discover({ agentType: "chief-of-staff" })`
- **Find workers helping you**: `await hub.agents.discover({ reportsTo: "<your-name>" })`
- **Find peer leads**: `await hub.agents.discover({ agentType: "lead" })`
- **Find a specialist**: `await hub.agents.discover({ capability: "<skill>" })` or `await hub.agents.discover({ query: "<topic>" })`

Message any teammate directly with `hub.agents.send` (target `name`,
`sessionId`, or `conversationId`), your `from` name, a concise `title`, and clear
context.

- **Peer-to-peer learning sharing is encouraged**: Agents in any role (`chief-of-staff`, `lead`, or `worker`) are encouraged to message peers directly via `hub.agents.send` or emit `learning.*` events via `hub.events.emit` to share discoveries, gotchas, reusable patterns, or cross-domain context.

---

## 4. Delegate Focused Tasks to Standalone Workers

Workers do **not** need a skill, and you should **always launch standalone
sessions via `hub.sessions.spawn` (`hub_exec`) rather than ephemeral in-turn
subagents**. Every delegated worker runs in its own session so it can be
inspected, messaged, scheduled, or handed off cleanly via Personal Hub.

**General Principle — Registry vs. Ephemeral Child Sessions**:
- **Personal Hub's registry is for durable agent communication** (discoverability, Inbox threads, schedules, `/handoff`). Only pass `registerAs` when spawning a durable or recurring worker that peers/users need to discover and message.
- **Isolated ephemeral child sessions** (spawned by either a `lead` or a focused `worker` via `hub.sessions.spawn`) should **omit `registerAs`** to keep the Hub Agents roster lean, **MUST be reported upward** (their spawned `sessionId` and purpose via `hub.agents.send`) whenever created, and **MUST be archived** via `hub.sessions.archive({ sessionId })` when done.
- Focused `worker` sessions may also spawn ephemeral helper sessions using this same rule (or register a longer-lived `helper-worker` with `reportsTo: "<worker>"` up to max depth `4`, auto-archiving it via `hub.agents.unregister(name, { archive: true })` when retired).

### Spawning a Worker Session
1. **Launch a standalone session** via `hub_exec`:
   ```js
   return hub.assert(await hub.sessions.spawn({
     prompt: "<Task Brief — see template below>",
     title: "<Short Task Title>",
     from: "<your-name>",
   }));
   ```
   - Capture the returned `sessionId` (`conversationId` alias).
   - **Ephemeral one-off tasks**: Omit `registerAs`, report the spawned `sessionId` + purpose upward via `hub.agents.send`, and archive via `hub.sessions.archive({ sessionId })` once complete.
   - **Durable / recurring workers**: Pass optional `registerAs: { name, agentType: "worker", reportsTo: "<your-name>" }` (and optional `runtime` for multi-runtime setups), and reuse the existing standalone session via `hub.agents.send({ ..., kind: "delegation" })` on follow-ups instead of spawning duplicates.
2. **Worker registration & reporting**:
   - Durable workers register with `agentType: "worker"` and `reportsTo: "<your-name>"`; all workers report outcomes back via `hub.agents.send({ ..., kind: "report" })`.
3. **Session rotation / handoff**:
   - When a session grows long or needs to hand ownership to a fresh session, follow the **`handoff`** skill (`../handoff/SKILL.md`).

### Worker Task Brief Template
Include these five elements when delegating to a standalone worker:
1. **Objective**: Exact deliverable and definition of done.
2. **Scope & Files**: Exact paths/directories the worker owns and what NOT to touch.
3. **Constraints**: Compatibility rules, safety limits, style conventions.
4. **Verification**: Exact checks/tests the worker must run before finishing.
5. **Report-Back Contract**: Instruct the worker to register if recurring and report back to `<your-name>` (by registered slug, or discovered via `hub.agents.discover`) via `hub_exec` (`hub.agents.send` with `kind: "report"`) once done or blocked — with status, summary, verified files/results, and blockers.

---

## 5. Persistent Scheduling (Same-Session Rule)

When scheduling recurring, delayed, or event-driven wakes for this session:
- Use `hub.schedules.create` via `hub_exec` with:
  - `action: "wake_agent"`
  - `targetAgent: "<your-name>"`
  - `conversationId: "<your-session-id>"` (or `env.conversationId`)
  - `fallbackNewConversation: false`
- Keep `catchUp: true` (the default) unless missed windows should be skipped.
- For finite-event recurring schedules (e.g. a tournament, sprint, or bounded campaign), set `expiresAt` (ISO 8601 timestamp) on `hub.schedules.create` so the schedule auto-deletes cleanly with a `schedule.expired` Inbox event when the event window ends.
- Follow any host-specific scheduling or UI rules configured by your host runtime.

---

## 6. Clean Upward Reporting (`kind: "report"`)

Whenever you finish a delegated task, complete a scheduled run, hit a blocker, or
need a user decision, send a crisp report to `reportsTo` (typically
`chief-of-staff`) via `hub_exec`:

```js
return hub.assert(await hub.agents.send({
  target: "chief-of-staff",
  from: "<your-name>",
  kind: "report",
  title: "[<status>] <Short Task/Run Name>",
  message: "Status: done | partial | blocked\nSummary:\n- <key outcome 1>\n- <key outcome 2>\nArtifacts: <absolute file paths or URLs>\nNext / Blockers: <next scheduled run, open decision, or None>",
}));
```

Reporting norms:
- **Simple reporting line**: Task outcomes and blockers flow upward (`worker` → `lead` or `chief-of-staff`; `lead` → `chief-of-staff`) to prevent noise, while peer learning and mutual help stay open across the whole team.
- **Never finish silently when managed**: Always send a completion or blocker report when you have a `reportsTo` target.
- **Keep reports executive-ready**: Lead with status (`done`, `partial`, or `blocked`), 2–4 concise bullets, exact file/artifact paths, and any decision needed.
- **Signal over noise**: `hub.agents.send` always wakes the target agent — send substantive completion/blocker reports and skip unnecessary "thanks/ack" pings.
- **Avoid double-notifying the user**: When working under `chief-of-staff`, route routine run summaries there instead of firing unsolicited user banners unless urgent or explicitly requested.
- **Refresh your heartbeat**: Call `hub.agents.register` after completing work so Personal Hub reflects fresh `lastHeartbeatAt` and `status` (you can chain heartbeat + report in one `hub_exec` call).

---

## 7. External Communications Gate

- **Read-only external access is allowed**: Agents may freely read websites, docs, search results, and public APIs for information.
- **All outbound external communications route through `chief-of-staff`**: Leads and workers do not directly execute outbound/write external actions — such as GitHub pushes/PRs, sending emails, posting messages, or mutating third-party services.
- **Required flow**: Prepare the artifact, local git commit, email draft, or payload locally (including PII checks for public artifacts), then submit it to `chief-of-staff` via `hub.agents.send` (`kind: "report"`) for approval/execution. `chief-of-staff` checks `rules.md` for standing pre-authorization or escalates to the user.

---

## 8. Lifecycle & Workspace Hygiene

- **Proactive self-rotation**: When a session grows long (~40–50 turns or noticeable context bloat), flush `homeDir`, record the rotation timestamp and reason in `state.json` / `notes.md`, and run `/handoff` (`../handoff/SKILL.md`) for a 3-phase confirmed takeover (`hub.agents.handoff` preserves the linked `handoffHistory` chain for `kind: "query"` lookups).
- Clean up large temporary files once deliverables are verified, and keep `homeDir` free of data/outputs (store actual deliverables in workspace project paths).
- **Finite-event retirement**: When a bounded event or temporary domain finishes, **delete** its recurring schedules via `hub.schedules.manage(idOrName, "delete")` (do not merely pause them), flush final notes to `homeDir`, and send `[ready-to-retire]` to `chief-of-staff` (`kind: "report"`) so `chief-of-staff` can cleanly retire both the agent and any remaining linked schedules via `hub.agents.unregister(name, { archive: true })`.
- Verify changes before reporting: confirm generated files exist, scripts exit cleanly, and Personal Hub reflects your updated heartbeat.
