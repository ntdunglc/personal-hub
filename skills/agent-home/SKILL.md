---
name: agent-home
description: >-
  Canonical specification and operating guide for Durable Agent Home Folders
  (homeDir) in Personal Hub. Use when initializing, reading, updating, auditing,
  or handing off persistent memory and operating files for chief-of-staff,
  long-running agents, or recurring worker agents.
---

# Durable Agent Home Folder (`homeDir`)

A **Durable Agent Home Folder** (`homeDir`) gives persistent agents a single
canonical home across restarts, context compaction, and `/handoff` rotations.
Unlike per-conversation ephemeral scratch folders, `homeDir` persists
independently of any single session ID.

- **Canonical path**: `<DATA_DIR>/agents/<agent-name>/` — automatically populated
  and returned as `homeDir` by `hub_register_agent` and `hub_discover_agents`
  (for example `~/.personal-hub/agents/<agent-name>/`, or your host's configured
  `PERSONAL_HUB_DATA_DIR`).

---

## 1. Canonical Lean Layout & File Roles

Keep `homeDir` minimal and avoid unnecessary proliferation (do not add extra
meta-files like `runbook.md`, `backlog.md`, or `runs.jsonl` — `mandate.md` and
`notes.md` / `docs/` cover those cleanly):

- **`mandate.md`**: The agent's **job, mission, and purpose** — owned
  deliverables, success criteria, in-scope vs. out-of-scope boundaries, and
  reporting line (`chief-of-staff` and `long-running`; added when a worker is
  promoted).
- **`rules.md`**: Standing operating rules, **user-specific preferences**,
  guardrails, governance constraints, and pre-authorized actions (learned and
  evolved over time as the user gives feedback).
- **`state.json`**: Lightweight machine-readable runtime state and path
  pointers (schedule IDs, cursors, workspace project paths, open items, active
  worker session IDs).
- **`notes.md`** *(or a `docs/` subfolder when notes grow into multiple structured
  documents)*: Running log of domain learnings, decisions, architectural notes,
  and gotchas.
- **`scripts/`** *(optional subfolder)*: Lightweight agent-owned helper
  scripts.
- **`handoff.md`** *(written when rotating via `/handoff`)*: Latest continuity
  snapshot for the incoming standalone session.

---

## 2. Layout by Agent Tier

| Agent Tier (`agentType`) | `homeDir` Behavior | Required / Recommended Files |
| :--- | :--- | :--- |
| **`chief-of-staff`** | Auto-defaulted to `<DATA_DIR>/agents/chief-of-staff/` | Full layout (`mandate.md`, `rules.md`, `state.json`, `notes.md` or `docs/`, optional `scripts/`, `handoff.md` on rotation) |
| **`long-running`** | Auto-defaulted to `<DATA_DIR>/agents/<name>/` (unless custom `homeDir` passed) | Full layout (`mandate.md`, `rules.md`, `state.json`, `notes.md` or `docs/`, optional `scripts/`, `handoff.md` on rotation) |
| **Recurring / domain `worker`** | Optional opt-in (pass `homeDir` explicitly on `hub_register_agent`) | Lightweight layout: `rules.md`, `state.json`, `notes.md` (or `docs/`), optional `scripts/`. No `mandate.md` required until promoted to `long-running` |
| **One-off `worker`** | Folderless (`homeDir: ""`) | None — self-contained in task brief |

---

## 3. Strict No-Data Rule

**Never store data inside `homeDir`.**
- Do **not** put datasets, downloaded media, generated HTML/PDF/image outputs,
  build caches, or bulky artifacts inside `<DATA_DIR>/agents/<name>/`.
- Store all actual data, repos, and deliverables in the workspace project
  directory, and keep only lightweight path pointers in `state.json`.

---

## 4. Operating Discipline

1. **Read on startup or wake**: Read `mandate.md` (if applicable), `rules.md`,
   `state.json`, and `handoff.md` (if present) before taking action.
2. **Initialize on onboarding**: Create `mandate.md` (for `chief-of-staff` /
   `long-running`), `rules.md`, and `state.json` when onboarded or promoted.
3. **Update concisely after meaningful runs**: Persist user feedback and new
   guardrails into `rules.md`, updated cursors/IDs/paths into `state.json`, and
   key discoveries into `notes.md` (or `docs/`).
4. **Flush before `/handoff`**: Ensure `homeDir` holds the latest canonical
   state and `handoff.md` snapshot before spawning a replacement session, so no
   fragile ephemeral folder copying is needed.
