---
name: agent-home
description: >-
  Canonical specification and operating guide for Durable Agent Home Folders
  (homeDir) in Personal Hub. Use when initializing, reading, updating, auditing,
  or handing off persistent memory and operating files for chief-of-staff,
  domain leads, or recurring worker agents.
---

# Durable Agent Home Folder (`homeDir`)

A **Durable Agent Home Folder** (`homeDir`) gives persistent agents a single
canonical home across restarts, context compaction, and `/handoff` rotations.
Unlike per-conversation ephemeral scratch folders, `homeDir` persists
independently of any single session ID.

- **Canonical path**: `<DATA_DIR>/agents/<agent-name>/` — automatically populated
  and returned as `homeDir` by `hub.agents.register` and `hub.agents.discover`
  via `hub_exec` (for example `~/.personal-hub/agents/<agent-name>/`, or your
  host's configured `PERSONAL_HUB_DATA_DIR`).

---

## 1. Canonical Lean Layout & File Roles

Keep `homeDir` minimal and avoid unnecessary proliferation (do not add extra
meta-files like `runbook.md`, `backlog.md`, or `runs.jsonl` — `mandate.md` and
`notes.md` / `docs/` cover those cleanly):

- **`mandate.md`**: The agent's **job, mission, and purpose** — owned
  deliverables, success criteria, in-scope vs. out-of-scope boundaries, and
  reporting line (`chief-of-staff` and `lead`; added when a worker is promoted).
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

## 2. Layout by Team Role

| Team Role (`agentType`) | `homeDir` Behavior | Required / Recommended Files |
| :--- | :--- | :--- |
| **`chief-of-staff`** | Auto-defaulted to `<DATA_DIR>/agents/chief-of-staff/` | Full layout (`mandate.md`, `rules.md`, `state.json`, `notes.md` or `docs/`, optional `scripts/`, `handoff.md` on rotation) |
| **`lead`** | Auto-defaulted to `<DATA_DIR>/agents/<name>/` (unless custom `homeDir` passed) | Full layout (`mandate.md`, `rules.md`, `state.json`, `notes.md` or `docs/`, optional `scripts/`, `handoff.md` on rotation) |
| **Recurring / domain `worker`** | Optional opt-in (pass `homeDir` explicitly on `hub.agents.register`) | Lightweight layout: `rules.md`, `state.json`, `notes.md` (or `docs/`), optional `scripts/`. No `mandate.md` required until promoted to `lead` |
| **One-off `worker`** | Folderless (`homeDir: ""`) | None — self-contained in task brief |

---

## 3. Strict No-Data Rule

**Never store data inside `homeDir`.**
- Do **not** put datasets, downloaded media, generated HTML/PDF/image outputs,
  build caches, or bulky artifacts inside `<DATA_DIR>/agents/<name>/`.
- Store all actual data, repos, and deliverables in the workspace project
  directory, and keep only lightweight path pointers in `state.json`.

---

## 4. Scaling State, Notes & Domain Outputs

When `notes.md`, `state.json`, or workspace domain outputs grow beyond trivial
size, avoid loading or scanning large flat files—or scraping rendered HTML—on
every turn. Keep a clear separation between per-agent structured state and
shared Markdown memory:

- **`state.json` & workspace domain data (strictly per-agent)**: Do not force
  one shared schema. Each agent chooses the queryable format that fits its
  domain and growth stage:
  - **Lightweight structured companions**: split queryable data into small JSON
    files in the workspace (e.g., `schedule.json`, `catalog.json`, `index.json`)
    alongside rendered outputs so reads stay fast and deterministic.
  - **Embedded index or database**: for larger catalogs, logs, or search-heavy
    workspace state, use SQLite (with FTS when full-text search helps).
  - **Small query helpers**: place concise lookup or filtering helpers under
    `scripts/` so turns fetch only the exact slice needed.
- **`notes.md` / `docs/` Markdown memory (shared convention)**: Markdown memory
  is the layer where a common organization convention and a general-purpose
  memory search/query tool make sense across agents:
  - Structure `notes.md` with clear headings, dates, and consistent tags or
    sections (`tags:` frontmatter or `Tags:` / `#tag` markers) so entries stay
    scannable and searchable.
  - Graduate growing notes (for example, once `notes.md` exceeds ~300 lines)
    into focused topic files (`docs/<topic>.md`) using the same heading/tag
    structure so turns retrieve only the relevant topic instead of reading one
    monolithic file.
  - Query across your own memory, peers' `homeDir`s, or extra Markdown folders
    using **`hub_exec`** (`hub.memory.search`, `hub.memory.outline`,
    `hub.memory.stats` — incremental SQLite FTS5 across both headings and
    section content; never indexes `state.json`) or the CLI
    (`personal-hub memory search|outline|stats`).
- **Keep `homeDir` lean**: follow Section 3—bulky catalogs, databases, caches,
  and generated deliverables belong in the workspace project directory, with
  only lightweight pointers kept in `state.json`.

---

## 5. Operating Discipline

1. **Read on startup or wake**: Read `mandate.md` (if applicable), `rules.md`,
   `state.json`, and `handoff.md` (if present) before taking action.
2. **Initialize on onboarding**: Create `mandate.md` (for `chief-of-staff` /
   `lead`), `rules.md`, and `state.json` when onboarded or promoted.
3. **Update concisely after meaningful runs**: Persist user feedback and new
   guardrails into `rules.md`, updated cursors/IDs/paths into `state.json`, and
   key discoveries into `notes.md` (or `docs/`).
4. **Flush before `/handoff`**: Ensure `homeDir` holds the latest canonical
   state and `handoff.md` snapshot before spawning a replacement session, so no
   fragile ephemeral folder copying is needed.
