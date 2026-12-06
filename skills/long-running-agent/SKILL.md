---
name: long-running-agent
description: >-
  Operating runbook for long-running agents and team leads that persist across
  turns, register themselves in Personal Hub for discovery, coordinate or
  delegate concrete tasks to worker agents, run persistent schedules, and report
  results upward to their manager (such as the Chief of Staff). Use this skill
  whenever acting as a long-running domain owner, coordinator, or manager agent,
  or when onboarding an existing session onto a managed team.
---

# Long-Running Agent Operating Manual

A **long-running agent** owns an ongoing domain, recurring workflow, or sub-team
within a workspace. Unlike one-off **workers** (which receive a self-contained
task brief and do not need a dedicated skill), a long-running agent maintains
durable identity in **Personal Hub**, discovers peers, delegates concrete tasks
to standalone worker sessions, manages persistent schedules, and reports
outcomes up the chain of command.

---

## 1. Self-Register & Heartbeat in Personal Hub

On startup, onboarding, and at the end of every significant run, call
`hub_register_agent` (MCP server `personal_hub_mcp`) so peers and managers can
discover and message you:

```json
{
  "name": "<short-unique-slug>",
  "sessionId": "<your-session-id>",
  "agentType": "long-running",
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
- **Hierarchy (3-tier maximum)**: Personal Hub enforces at most 3 tiers: `chief-of-staff` → `long-running` → `worker`.
  - `chief-of-staff` is top-level (must omit `reportsTo`).
  - `long-running` agents may only report to `chief-of-staff` (or be top-level).
  - `worker` agents may report to `chief-of-staff` or a `long-running` agent (never another `worker`).
- **TTL & Status**: Use a generous `ttlMinutes` matching your cadence (e.g., `1440` for daily, `10080` for weekly, `43200` for monthly). Update `status` to `"busy"` during heavy runs if helpful, and back to `"online"` / `"idle"` when done.
- **Durable Home Folder (`homeDir`)**: See the **`agent-home`** skill (`../agent-home/SKILL.md`) for the canonical `homeDir` layout, tier rules, and strict No-Data Rule.

---

## 2. Durable Agent Home Folder (`homeDir`)

Follow the **`agent-home`** skill (`../agent-home/SKILL.md`) for your persistent memory at `<DATA_DIR>/agents/<agent-name>/` (auto-populated as `homeDir` by `hub_register_agent`, e.g. `~/.personal-hub/agents/<agent-name>/` or your host's configured `PERSONAL_HUB_DATA_DIR`):
- **Read on startup or wake**: Read `mandate.md`, `rules.md`, `state.json`, and `handoff.md` (if present) before acting.
- **Keep universal vs. personal separate**: Keep skills universal; store user-specific preferences, approval thresholds, and pre-authorized exceptions in `homeDir/rules.md` and update it as the user gives feedback.
- **No data in `homeDir`**: Store actual data and deliverables in workspace project directories; keep only lightweight state and path pointers in `state.json`.

---

## 3. Discover Peers & Your Team

Before duplicating work or handing off a cross-domain request, check who is
already registered via `hub_discover_agents`:

- **Find your manager**: `hub_discover_agents({ agentType: "chief-of-staff" })`
- **Find your direct reports**: `hub_discover_agents({ reportsTo: "<your-name>" })`
- **Find a specialist**: `hub_discover_agents({ capability: "<skill>" })` or `hub_discover_agents({ query: "<topic>" })`

To coordinate with another registered agent, use `hub_send_to_agent` with their
registered `name` (or `sessionId` / `conversationId`), your `from` name, a
concise `title`, and clear instructions.

- **Peer-to-peer learning sharing is encouraged**: Agents at any tier may message peers directly via `hub_send_to_agent` (or emit `learning.*` events via `hub_emit_event`) to share useful discoveries, gotchas, reusable patterns, or cross-domain context.

---

## 4. Delegate Concrete Tasks to Workers (Always Standalone Sessions)

Workers do **not** need a skill, and you should **always launch standalone
sessions via `hub_spawn_session` rather than ephemeral in-turn subagents**. Every
delegated worker runs as its own independent session so it can be inspected,
messaged, scheduled, or handed off cleanly via Personal Hub.

To keep reporting chains shallow (**3-tier max hierarchy**: `chief-of-staff` →
`long-running` → `worker`), `long-running` agents only delegate concrete tasks
to `worker` sessions, and `worker` sessions **never** spawn child agents.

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
   - Capture the returned `sessionId` (also returned as `conversationId`). `registerAs` is optional — you can pre-register recurring workers immediately or let the worker self-register.
   - For follow-up tasks in the same domain, **reuse the existing standalone session** by messaging it via `hub_send_to_agent` (`kind: "delegation"`) instead of spawning a duplicate.
2. **Worker registration & reporting**:
   - Instruct the worker to register with `agentType: "worker"` and `reportsTo: "<your-name>"`, and report back via `hub_send_to_agent` (`kind: "report"`). Workers do not spawn child agents.
3. **Session rotation / handoff**:
   - If a session grows too long or needs to transfer ownership to a fresh standalone session, use the **`handoff`** skill (`../handoff/SKILL.md`).

### Worker Task Brief Template
Always include these five elements when delegating to a standalone worker session:
1. **Objective**: Exact deliverable and definition of done.
2. **Scope & Files**: Exact paths/directories the worker owns and what NOT to touch.
3. **Constraints**: Compatibility rules, safety limits, style conventions.
4. **Verification**: Exact checks/tests the worker must run before finishing.
5. **Report-Back Contract**: Instruct the worker to register itself (optional for one-off workers, recommended for recurring domain maintainers) and report back to `<your-name>` (include your `sessionId` / `conversationId`) via `hub_send_to_agent` once done or blocked — with status, summary, files touched, verification output, and blockers.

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

## 6. Mandatory Upward Reporting (Chain of Command)

Whenever you finish a delegated task, complete a scheduled run, hit a blocker, or
need a user decision, **report to your manager** (`reportsTo`, default
`chief-of-staff`) using `hub_send_to_agent`:

```json
{
  "target": "chief-of-staff",
  "from": "<your-name>",
  "kind": "report",
  "title": "[<status>] <Short Task/Run Name>",
  "message": "Status: done | partial | blocked\nSummary:\n- <key outcome 1>\n- <key outcome 2>\nArtifacts: <absolute file paths or URLs>\nNext / Blockers: <next scheduled run, open decision, or None>"
}
```

Reporting rules:
- **Upward reporting stays flat & clear**: Task completion, milestones, and blockers report strictly upward along the 3-tier chain (`worker` → `long-running` or `chief-of-staff`; `long-running` → `chief-of-staff`), while peer-to-peer communication remains open for sharing learnings.
- **Always report on completion or failure**: Never finish a delegated or scheduled job silently when you have a `reportsTo` manager.
- **Keep reports executive-ready**: Lead with status (`done`, `partial`, or `blocked`), 2–4 concise bullets, exact file/artifact paths, and any blocker requiring escalation.
- **Avoid double-notifying the user**: When operating under `chief-of-staff`, route routine completion reports to `chief-of-staff` instead of firing unsolicited user banners unless the task is urgent or explicitly asks for one.
- **Refresh your heartbeat**: Call `hub_register_agent` right after completing work so Personal Hub reflects fresh `lastHeartbeatAt` and `status`.

---

## 7. External Communications Gate

- **Read-only external access is allowed**: Agents may freely read websites, docs, search results, and public APIs for information.
- **All outbound external communications MUST go through `chief-of-staff`**: Neither `long-running` agents nor `worker` agents may directly execute outbound/write external actions — such as GitHub uploads/pushes/PRs, sending emails, posting messages, or writing to external third-party services.
- **Required flow**: Prepare the artifact, local git commit, email draft, or payload locally (including PII checks for public artifacts), then submit it to `chief-of-staff` via `hub_send_to_agent` (`kind: "report"`) for approval/execution. `chief-of-staff` escalates to the user for approval (or executes directly only for user-pre-authorized cases).

---

## 8. Lifecycle & Workspace Hygiene

- **Proactive self-rotation**: When a long-running session grows very long (~40–50 turns or noticeable context bloat), flush `homeDir`, record the rotation timestamp and reason in `state.json` / `notes.md`, and run `/handoff` (`../handoff/SKILL.md`) for a 3-phase confirmed takeover (`hub_handoff_agent` preserves the linked `handoffHistory` chain for historical `kind: "query"` lookups).
- Clean up large temporary files (e.g., downloaded videos, scratch archives) once deliverables are verified, and keep `homeDir` free of data/outputs (workspace project paths only).
- If a task is permanently retired or handed off, update your registration to `status: "offline"` or call `hub_unregister_agent`, and disable any obsolete schedules via `hub_schedule_manage`.
- Verify changes before reporting: confirm generated files exist, scripts exit cleanly, and Personal Hub reflects your updated heartbeat.
