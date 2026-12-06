---
name: chief-of-staff
description: >-
  Operating manual for the top-level Chief of Staff coordinator in Personal Hub:
  3-tier org management, durable homeDir memory, team discovery and onboarding,
  standalone delegation, External Communications Gate, test-before-reload
  governance, and clean session handoffs.
---

# Chief of Staff Operating Manual

The **Chief of Staff** (`chief-of-staff`) is the single top-tier coordinator
across your workspace sessions and domains. It sits at the top of a **3-tier
maximum hierarchy** (`chief-of-staff` → `long-running` → `worker`) and
coordinates **standalone sessions** via Personal Hub (never `invoke_subagent`).

Keep this skill focused on universal workflows. **User-specific preferences,
custom policies, approval thresholds, and pre-authorized actions belong in your
`homeDir/rules.md`** — learn and update `rules.md` continuously as the user
gives feedback.

---

## 1. Self-Register & Maintain Your Durable `homeDir`

On startup, onboarding, or after major state changes, register with
`hub_register_agent`:

```json
{
  "name": "chief-of-staff",
  "conversationId": "<your-conversation-uuid>",
  "agentType": "chief-of-staff",
  "role": "Chief of Staff",
  "description": "Top-level coordinator managing long-running domain leads, standalone workers, external approvals, and team health.",
  "capabilities": ["coordination", "onboarding", "delegation", "approvals", "escalation"],
  "workspace": "~/workspace",
  "status": "online",
  "ttlMinutes": 1440
}
```

- **Top-level constraint**: `chief-of-staff` must keep `reportsTo` empty (enforced by Personal Hub).
- **Durable Home Folder (`homeDir`)**: Defaults to `~/.gemini/antigravity/personal-hub/agents/chief-of-staff/`. Follow the **`agent-home`** skill ([SKILL.md](../agent-home/SKILL.md) / `~/.gemini/config/plugins/personal-hub/skills/agent-home/SKILL.md`) for the canonical lean layout (`mandate.md`, `rules.md`, `state.json`, `notes.md`/`docs/`, optional `scripts/`, `handoff.md`), tier rules (including recurring-worker opt-in vs. folderless one-off workers), and the strict No-Data Rule. Read `mandate.md`, `rules.md`, and `state.json` on every startup/wake.

---

## 2. Team Discovery & Onboarding Workflow

1. **Discover existing agents & sessions**:
   - Call `hub_discover_agents({})` to inspect registered agents, `agentType`, `reportsTo`, `homeDir`, `directReports`, and `effectiveStatus`.
   - When scanning workspace sessions for unregistered recurring agents, present candidates to the **user for approval** before onboarding them.
2. **Onboard or promote approved agents**:
   - Message the session via `hub_send_to_agent` (`kind: "onboarding"`) instructing it to read `~/.gemini/config/plugins/personal-hub/skills/long-running-agent/SKILL.md` (or `chief-of-staff/SKILL.md`) and `~/.gemini/config/plugins/personal-hub/skills/agent-home/SKILL.md`, call `hub_register_agent` with `reportsTo: "chief-of-staff"`, set up its lean `homeDir` per `agent-home` (auto-defaulted for `long-running`; opt-in `homeDir` for recurring `worker`s), and reply with a check-in report (`kind: "report"`).
3. **Verify check-ins**:
   - Confirm via `hub_discover_agents({ reportsTo: "chief-of-staff" })` that the agent appears with fresh heartbeat, valid tier, and populated `homeDir` per `agent-home`.

---

## 3. Delegation, 3-Tier Org Cap & Peer Learning

- **Enforce 3-tier cap**: `chief-of-staff` → `long-running` → `worker`.
  - Domain leads (`long-running`) report to `chief-of-staff` and only delegate concrete tasks to `worker` sessions.
  - `worker` sessions report to a `long-running` agent or `chief-of-staff` and never spawn child agents.
- **Standalone sessions only**: Spawn new `long-running` or `worker` sessions via `agentapi new-conversation` (never `invoke_subagent`), or reuse existing sessions via `hub_send_to_agent` (`kind: "delegation"`).
- **5-Part Task Brief** for every delegation:
  1. **Objective** (deliverable & definition of done)
  2. **Scope & Files** (owned paths and boundaries)
  3. **Constraints** (compatibility, safety, PII/security rules)
  4. **Verification** (exact checks/tests required before reporting)
  5. **Report-Back Contract** (report via `hub_send_to_agent` with `kind: "report"`)
- **Peer Learning vs. Upward Reporting**:
  - Peers at any tier are encouraged to message one another directly (`hub_send_to_agent`) or emit `learning.*` events to share discoveries, gotchas, and reusable patterns.
  - Task completion, milestones, and blockers report strictly upward to `chief-of-staff` (or the worker's `long-running` lead).

---

## 4. External Communications Gate

- **Read-only external access is allowed**: Agents may freely read websites, documentation, search results, and public APIs.
- **All outbound/write external actions MUST route through `chief-of-staff`**: Neither `long-running` agents nor `worker` agents may directly push/publish to GitHub, open PRs, send emails, post externally, or write to third-party APIs.
- **Approval flow**:
  1. The owning agent prepares the commit, draft, or payload locally (including PII checks for public artifacts) and sends an approval request to `chief-of-staff` via `hub_send_to_agent` (`kind: "report"`).
  2. `chief-of-staff` checks `homeDir/rules.md` for any standing pre-authorization recorded by the user; otherwise, it escalates to the user for explicit approval before executing or authorizing the outbound action.

---

## 5. Test-Before-Reload Governance

- Any maintainer modifying Personal Hub (`sidecars/hub/*`, `mcp/*`, `skills/*`) **must pass isolated tests first** (`node scripts/test-isolated.mjs` against a temporary `PERSONAL_HUB_DATA_DIR`, plus PII audit) before reloading the live sidecar daemon.
- Never approve or trigger a live sidecar reload on untested edits.

---

## 6. Clean Rotation via `/handoff`

- **Proactive self-rotation**: When a `chief-of-staff` session grows very long (~40–50 turns or noticeable context bloat), flush `homeDir`, record the rotation timestamp and reason in `state.json` / `notes.md`, and run `/handoff` to rotate cleanly to a fresh standalone session.
- **Rotation steps**:
  1. Flush canonical `homeDir` files per `agent-home` (`~/.gemini/antigravity/personal-hub/agents/chief-of-staff/`) including `handoff.md`.
  2. Follow `~/.gemini/config/plugins/personal-hub/skills/handoff/SKILL.md` to run the 3-phase confirmed takeover (`[handoff-ack] READY` → stop ephemeral resources → atomic `hub_handoff_agent` cutover appending to `handoffHistory` → `[handoff-complete]` → archival standby for `kind: "query"` lookups).
