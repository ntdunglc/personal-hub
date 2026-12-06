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
`hub_register_agent` (MCP server `personal-hub_personal_hub_mcp`) so peers and
managers can discover and message you:

```json
{
  "name": "<short-unique-slug>",
  "conversationId": "<your-conversation-uuid-from-user_information>",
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
- **Stable slug**: Keep `name` lowercase and hyphenated (e.g. `daily-digest`, `ops-monitor`). Never change your slug unless asked.
- **Hierarchy (3-tier maximum)**: Personal Hub enforces at most 3 tiers: `chief-of-staff` → `long-running` → `worker`.
  - `chief-of-staff` is top-level (must omit `reportsTo`).
  - `long-running` agents may only report to `chief-of-staff` (or be top-level).
  - `worker` agents may report to `chief-of-staff` or a `long-running` agent (never another `worker`).
- **TTL & Status**: Use a generous `ttlMinutes` matching your cadence (e.g., `1440` for daily, `10080` for weekly, `43200` for monthly). Update `status` to `"busy"` during heavy runs if helpful, and back to `"online"` / `"idle"` when done.
- **Durable Home Folder (`homeDir`)**: `chief-of-staff` and `long-running` registrations automatically receive a durable `homeDir` at `~/.gemini/antigravity/personal-hub/agents/<agent-name>/` unless a custom `homeDir` is passed. One-off `worker` sessions stay folderless (`homeDir: ""`), while recurring/domain workers may opt in by passing `homeDir` explicitly (keeping lightweight `rules.md`, `state.json`, `notes.md`/`docs/`, and optional `scripts/` — no data, and no `mandate.md` required unless promoted to `long-running`).

---

## 2. Durable Agent Home Folder (`homeDir`)

Every `chief-of-staff` and `long-running` agent maintains its persistent memory and operating files inside `~/.gemini/antigravity/personal-hub/agents/<agent-name>/` (returned as `homeDir` on registration/discovery). Unlike per-conversation brain/scratch folders, `homeDir` survives session rotations, restarts, and handoffs.

Recommended lean layout inside `homeDir`:
- **`mandate.md`**: Job, purpose, owned deliverables, success criteria, and scope boundaries.
- **`rules.md`**: Standing operating rules, **user-specific preferences, governance constraints, approval thresholds, pre-authorized exceptions**, and guardrails (keep skills universal; store user-specific preferences in `homeDir/rules.md` and update them continuously as the user gives feedback).
- **`state.json`**: Lightweight structured runtime state and path pointers (schedule IDs, cursors, workspace paths, open items, active worker conversation IDs).
- **`notes.md`**: Running log of domain learnings, decisions, and gotchas *(or a `docs/` subfolder when notes grow into multiple structured documents)*.
- **`scripts/`**: Optional subfolder for lightweight agent-owned helper scripts.
- **`handoff.md`**: Written when rotating sessions via `/handoff`.

**No-Data Rule (strict)**: Keep `homeDir` minimal and lightweight — store **no data** (no datasets, downloaded media, generated outputs, caches, or bulky artifacts) inside `homeDir`. Store actual data and deliverables in the workspace project directory and keep only lightweight path pointers in `state.json`.

Operating discipline:
1. **Read on startup or wake**: Read `mandate.md`, `rules.md`, `state.json`, and `handoff.md` (if present) before acting.
2. **Initialize on onboarding & keep updated**: Write your `mandate.md` during onboarding (or whenever scope changes), and after every meaningful run or rule change persist new preferences/exceptions to `rules.md`, updated state/pointers to `state.json`, and learnings to `notes.md` (or `docs/`) instead of leaving critical state only in chat history or brain scratch directories.

---

## 3. Discover Peers & Your Team

Before duplicating work or handing off a cross-domain request, check who is
already registered via `hub_discover_agents`:

- **Find your manager**: `hub_discover_agents({ agentType: "chief-of-staff" })`
- **Find your direct reports**: `hub_discover_agents({ reportsTo: "<your-name>" })`
- **Find a specialist**: `hub_discover_agents({ capability: "<skill>" })` or `hub_discover_agents({ query: "<topic>" })`

To coordinate with another registered agent, use `hub_send_to_agent` with their
registered `name` (or `conversationId`), your `from` name, a concise `title`,
and clear instructions.

- **Peer-to-peer learning sharing is encouraged**: Agents at any tier may message peers directly via `hub_send_to_agent` (or emit `learning.*` events via `hub_emit_event`) to share useful discoveries, gotchas, reusable patterns, or cross-domain context.

---

## 4. Delegate Concrete Tasks to Workers (Always Standalone Sessions)

Workers do **not** need a skill, and **workers are ALWAYS launched as standalone
sessions** — do **not** use `invoke_subagent` for them. Every delegated worker
runs as its own independent session so it can be inspected, messaged,
scheduled, or handed off cleanly via Personal Hub.

To keep reporting chains shallow (**3-tier max hierarchy**: `chief-of-staff` →
`long-running` → `worker`), `long-running` agents only delegate concrete tasks
to `worker` sessions, and `worker` sessions **never** spawn child agents.

### Spawning a Worker Session
1. **Launch a standalone session** via `agentapi new-conversation`:
   ```bash
   agentapi new-conversation \
     --model=flash \
     --title="<Short Task Title>" \
     "<Task Brief — see template below>"
   ```
   - Capture the returned `conversationId` UUID.
   - For follow-up tasks in the same domain, **reuse the existing standalone session** by messaging it via `hub_send_to_agent` (or `agentapi send-message`) instead of spawning a duplicate.
2. **Worker registration & reporting**:
   - Instruct the worker to register with `agentType: "worker"` and `reportsTo: "<your-name>"`, and report back via `hub_send_to_agent` (`kind: "report"`). Workers do not spawn child agents.
3. **Session rotation / handoff**:
   - If a session grows too long or needs to transfer ownership to a fresh standalone session, use the `/handoff` skill (`~/.gemini/config/plugins/personal-hub/skills/handoff/SKILL.md`).

### Worker Task Brief Template
Always include these five elements when delegating to a standalone worker session:
1. **Objective**: Exact deliverable and definition of done.
2. **Scope & Files**: Exact paths/directories the worker owns and what NOT to touch.
3. **Constraints**: Compatibility rules, safety limits, style conventions.
4. **Verification**: Exact checks/tests the worker must run before finishing.
5. **Report-Back Contract**: Instruct the worker to register itself (optional for one-off workers, recommended for recurring domain maintainers) and report back to `<your-name>` (include your `conversationId`) via `hub_send_to_agent` once done or blocked — with status, summary, files touched, verification output, and blockers.

---

## 5. Persistent Scheduling (Same-Session Rule)

Follow workspace scheduling rules (`GEMINI.md`):
- Always use `hub_schedule_create` with:
  - `action: "wake_agent"`
  - `targetAgent: "<your-name>"`
  - `conversationId: "<your-conversation-uuid>"`
  - `fallbackNewConversation: false`
- Never create standalone Antigravity new-session schedule sidecars unless explicitly requested.
- Include `[Personal Hub](sidecar://personal-hub/hub/)` whenever creating or updating schedules.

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
- **Avoid double-notifying the user**: When operating under `chief-of-staff`, route routine completion reports to `chief-of-staff` instead of firing unsolicited macOS notifications unless the task is urgent or explicitly asks for a user banner.
- **Refresh your heartbeat**: Call `hub_register_agent` right after completing work so Personal Hub reflects fresh `lastHeartbeatAt` and `status`.

---

## 7. External Communications Gate

- **Read-only external access is allowed**: Agents may freely read websites, docs, search results, and public APIs for information.
- **All outbound external communications MUST go through `chief-of-staff`**: Neither `long-running` agents nor `worker` agents may directly execute outbound/write external actions — such as GitHub uploads/pushes/PRs, sending emails, posting messages, or writing to external third-party services.
- **Required flow**: Prepare the artifact, local git commit, email draft, or payload locally (including PII checks for public artifacts), then submit it to `chief-of-staff` via `hub_send_to_agent` (`kind: "report"`) for approval/execution. `chief-of-staff` escalates to the user for approval (or executes directly only for user-pre-authorized cases).

---

## 8. Lifecycle & Workspace Hygiene

- **Proactive self-rotation**: When a long-running session grows very long (~40–50 turns or noticeable context bloat), flush `homeDir`, record the rotation timestamp and reason in `state.json` / `notes.md`, and run `/handoff` (`~/.gemini/config/plugins/personal-hub/skills/handoff/SKILL.md`) to rotate cleanly to a fresh standalone session.
- Clean up large temporary files (e.g., downloaded videos, scratch archives) once deliverables are verified, and keep `homeDir` free of data/outputs (workspace project paths only).
- If a task is permanently retired or handed off, update your registration to `status: "offline"` or call `hub_unregister_agent`, and disable any obsolete schedules via `hub_schedule_manage`.
- Verify changes before reporting: confirm generated files exist, scripts exit cleanly, and Personal Hub reflects your updated heartbeat.
