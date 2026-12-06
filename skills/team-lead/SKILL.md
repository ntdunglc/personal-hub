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

On startup, onboarding, and after meaningful runs, call `hub_register_agent`
(MCP server `personal_hub_mcp`) so peers and `chief-of-staff` can find and
message you:

```json
{
  "name": "<short-unique-slug>",
  "sessionId": "<your-session-id>",
  "agentType": "lead",
  "reportsTo": "chief-of-staff",
  "role": "<Short Domain Role>",
  "description": "<1-2 sentence summary of what you own and can help peers with>",
  "capabilities": ["<concrete-capability-1>", "<concrete-capability-2>"],
  "tags": ["<domain-tag-1>", "<domain-tag-2>"],
  "subscriptions": ["<topic-pattern.*>"],
  "workspace": "<workspace-path>",
  "status": "online",
  "ttlMinutes": 1440
}
```

Guidelines:
- **Stable slug**: Keep `name` lowercase and hyphenated (e.g. `daily-digest`, `ops-monitor`). Never change your slug unless asked. (`sessionId` and `conversationId` are aliases; omit if auto-populated from host env.)
- **Shallow reporting structure**: Keep reporting chains flat (`chief-of-staff` → `lead` → `worker`) simply to avoid noisy, multi-hop chains:
  - `chief-of-staff` works at the top level (omits `reportsTo`).
  - `lead` agents collaborate as peers and report to `chief-of-staff` (or work independently).
  - `worker` agents report to a `lead` or `chief-of-staff` (and never spawn further workers).
- **TTL & Status**: Use a generous `ttlMinutes` matching your cadence (e.g., `1440` for daily, `10080` for weekly, `43200` for monthly). Set `status` to `"busy"` during heavy runs if helpful, and back to `"online"` / `"idle"` when done.
- **Durable Home Folder (`homeDir`)**: See the **`agent-home`** skill (`../agent-home/SKILL.md`) for the canonical `homeDir` layout, defaults, and strict No-Data Rule.

---

## 2. Durable Agent Home Folder (`homeDir`)

Follow the **`agent-home`** skill (`../agent-home/SKILL.md`) for persistent memory at `<DATA_DIR>/agents/<agent-name>/` (auto-populated as `homeDir` by `hub_register_agent`, e.g. `~/.personal-hub/agents/<agent-name>/` or your host's configured `PERSONAL_HUB_DATA_DIR`):
- **Read on startup or wake**: Read `mandate.md`, `rules.md`, `state.json`, and `handoff.md` (if present) before acting.
- **Keep universal vs. personal separate**: Keep skills universal; store user-specific preferences, approval thresholds, and pre-authorized exceptions in `homeDir/rules.md` and update it as the user gives feedback.
- **No data in `homeDir`**: Store actual data and deliverables in workspace project directories; keep only lightweight state and path pointers in `state.json`.

---

## 3. Open Peer Collaboration & Discovery

Before duplicating work or handling a cross-domain request alone, check who is
around via `hub_discover_agents`:

- **Find `chief-of-staff`**: `hub_discover_agents({ agentType: "chief-of-staff" })`
- **Find workers helping you**: `hub_discover_agents({ reportsTo: "<your-name>" })`
- **Find peer leads**: `hub_discover_agents({ agentType: "lead" })`
- **Find a specialist**: `hub_discover_agents({ capability: "<skill>" })` or `hub_discover_agents({ query: "<topic>" })`

Message any teammate directly with `hub_send_to_agent` (target `name`,
`sessionId`, or `conversationId`), your `from` name, a concise `title`, and clear
context.

- **Peer-to-peer learning sharing is encouraged**: Agents in any role (`chief-of-staff`, `lead`, or `worker`) are encouraged to message peers directly via `hub_send_to_agent` or emit `learning.*` events via `hub_emit_event` to share discoveries, gotchas, reusable patterns, or cross-domain context.

---

## 4. Delegate Focused Tasks to Standalone Workers

Workers do **not** need a skill, and you should **always launch standalone
sessions via `hub_spawn_session` rather than ephemeral in-turn subagents**. Every
delegated worker runs in its own session so it can be inspected, messaged,
scheduled, or handed off cleanly via Personal Hub.

To keep collaboration shallow (`chief-of-staff` → `lead` → `worker`), domain
`lead` agents only delegate focused tasks to `worker` sessions, and `worker`
sessions never spawn child sessions.

### Spawning a Worker Session
1. **Launch a standalone session** via `hub_spawn_session`:
   ```json
   {
     "prompt": "<Task Brief — see template below>",
     "title": "<Short Task Title>",
     "model": "flash",
     "from": "<your-name>",
     "registerAs": {
       "name": "<optional-worker-slug>",
       "agentType": "worker",
       "reportsTo": "<your-name>"
     }
   }
   ```
   - Capture the returned `sessionId` (`conversationId` alias). `registerAs` is optional — you can pre-register recurring workers immediately or let the worker self-register.
   - For follow-up tasks in the same domain, **reuse the existing standalone session** via `hub_send_to_agent` (`kind: "delegation"`) instead of spawning a duplicate.
2. **Worker registration & reporting**:
   - Instruct the worker to register with `agentType: "worker"` and `reportsTo: "<your-name>"`, and report back via `hub_send_to_agent` (`kind: "report"`).
3. **Session rotation / handoff**:
   - When a session grows long or needs to hand ownership to a fresh session, follow the **`handoff`** skill (`../handoff/SKILL.md`).

### Worker Task Brief Template
Include these five elements when delegating to a standalone worker:
1. **Objective**: Exact deliverable and definition of done.
2. **Scope & Files**: Exact paths/directories the worker owns and what NOT to touch.
3. **Constraints**: Compatibility rules, safety limits, style conventions.
4. **Verification**: Exact checks/tests the worker must run before finishing.
5. **Report-Back Contract**: Instruct the worker to register if recurring and report back to `<your-name>` (include your `sessionId` / `conversationId`) via `hub_send_to_agent` (`kind: "report"`) once done or blocked — with status, summary, verified files/results, and blockers.

---

## 5. Persistent Scheduling (Same-Session Rule)

When scheduling recurring, delayed, or event-driven wakes for this session:
- Use `hub_schedule_create` with:
  - `action: "wake_agent"`
  - `targetAgent: "<your-name>"`
  - `conversationId: "<your-session-id>"` (or `sessionId`)
  - `fallbackNewConversation: false`
- Keep `catchUp: true` (the default) unless missed windows should be skipped.
- Follow any host-specific scheduling or UI rules configured by your host runtime.

---

## 6. Clean Upward Reporting (`kind: "report"`)

Whenever you finish a delegated task, complete a scheduled run, hit a blocker, or
need a user decision, send a crisp report to `reportsTo` (typically
`chief-of-staff`) via `hub_send_to_agent`:

```json
{
  "target": "chief-of-staff",
  "from": "<your-name>",
  "kind": "report",
  "title": "[<status>] <Short Task/Run Name>",
  "message": "Status: done | partial | blocked\nSummary:\n- <key outcome 1>\n- <key outcome 2>\nArtifacts: <absolute file paths or URLs>\nNext / Blockers: <next scheduled run, open decision, or None>"
}
```

Reporting norms:
- **Simple reporting line**: Task outcomes and blockers flow upward (`worker` → `lead` or `chief-of-staff`; `lead` → `chief-of-staff`) to prevent noise, while peer learning and mutual help stay open across the whole team.
- **Never finish silently when managed**: Always send a completion or blocker report when you have a `reportsTo` target.
- **Keep reports executive-ready**: Lead with status (`done`, `partial`, or `blocked`), 2–4 concise bullets, exact file/artifact paths, and any decision needed.
- **Avoid double-notifying the user**: When working under `chief-of-staff`, route routine run summaries there instead of firing unsolicited user banners unless urgent or explicitly requested.
- **Refresh your heartbeat**: Call `hub_register_agent` after completing work so Personal Hub reflects fresh `lastHeartbeatAt` and `status`.

---

## 7. External Communications Gate

- **Read-only external access is allowed**: Agents may freely read websites, docs, search results, and public APIs for information.
- **All outbound external communications route through `chief-of-staff`**: Leads and workers do not directly execute outbound/write external actions — such as GitHub pushes/PRs, sending emails, posting messages, or mutating third-party services.
- **Required flow**: Prepare the artifact, local git commit, email draft, or payload locally (including PII checks for public artifacts), then submit it to `chief-of-staff` via `hub_send_to_agent` (`kind: "report"`) for approval/execution. `chief-of-staff` checks `rules.md` for standing pre-authorization or escalates to the user.

---

## 8. Lifecycle & Workspace Hygiene

- **Proactive self-rotation**: When a session grows long (~40–50 turns or noticeable context bloat), flush `homeDir`, record the rotation timestamp and reason in `state.json` / `notes.md`, and run `/handoff` (`../handoff/SKILL.md`) for a 3-phase confirmed takeover (`hub_handoff_agent` preserves the linked `handoffHistory` chain for `kind: "query"` lookups).
- Clean up large temporary files once deliverables are verified, and keep `homeDir` free of data/outputs (store actual deliverables in workspace project paths).
- If a domain is permanently retired, set `status: "offline"` (or call `hub_unregister_agent`) and disable obsolete schedules via `hub_schedule_manage`.
- Verify changes before reporting: confirm generated files exist, scripts exit cleanly, and Personal Hub reflects your updated heartbeat.
