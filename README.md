# Personal Hub

An always-on, runtime-agnostic personal agent hub structured as a clean multi-host monorepo: persistent cron/one-shot/event scheduling, native user & agent-to-agent notifications, standalone session spawning (`hub_spawn_session`), linked session handoffs (`hub_handoff_agent`), collaborative team coordination (`chief-of-staff` · `lead` · `worker`), and pluggable runtime adapters — with **all Antigravity-specific files cleanly encapsulated under `plugins/antigravity/`** alongside room for future host plugins (`plugins/codex/`, `plugins/claude-code/`, etc.).

## Repository Layout

```text
personal-hub/
├── core/                      # 100% runtime-agnostic Hub engine, cron parser, HTTP UI/API, daemon
│   ├── hub.mjs                # createHub() engine, registry, scheduler, IPC, ops.spawnSession
│   ├── cron.mjs               # Zero-dependency 5-field cron & wildcard topic matcher
│   ├── http.mjs               # Shared REST API route table & UI loader (for daemon & host wrappers)
│   └── daemon.mjs             # Standalone Node.js daemon (optional --http-port localhost Web UI)
├── ui/                        # Shared host-agnostic Web UI (index.html, app.js, styles.css)
├── adapters/                  # Pluggable runtime adapters
│   ├── antigravity.mjs        # Antigravity CLI adapter (new-conversation, send-message, metadata)
│   ├── command.mjs            # Shell-free PERSONAL_HUB_CMD_* adapter (Claude Code, Codex, Gemini CLI, etc.)
│   ├── noop.mjs               # In-memory / no-op adapter for headless hosts
│   ├── exec.mjs               # Safe spawn helper (shell: false)
│   └── index.mjs              # createAdapter() resolver & auto-detection
├── mcp/
│   └── server.mjs             # Zero-dependency 13-tool stdio JSON-RPC 2.0 MCP server
├── skills/                    # Single source of truth: 5 runtime-agnostic portable skills
│   ├── personal-hub/SKILL.md
│   ├── chief-of-staff/SKILL.md
│   ├── team-lead/SKILL.md
│   ├── agent-home/SKILL.md
│   └── handoff/SKILL.md
├── plugins/
│   └── antigravity/           # Encapsulated Antigravity plugin (only AGY-specific files live here)
│       ├── plugin.json
│       ├── mcp_config.json
│       ├── mcp/server.mjs     # 1-line shim pointing to ../../../mcp/server.mjs
│       ├── rules/AGENTS.md    # Always-on Antigravity rules (plain markdown)
│       ├── assets/logo.svg
│       ├── skills -> ../../skills
│       └── sidecars/hub/      # Thin SidecarApp wrapper serving ../../../../ui/ + /preload.js
└── scripts/
    └── test-isolated.mjs      # Zero-dependency isolated E2E, symlink, & portability test harness
```

## Key Features

- **Persistent Scheduler**: Supports 5-field `cron` expressions (IANA timezones), one-shot ISO timestamps (`once`), and wildcard `event` triggers (`*`). Both `cron` and `once` default to `catchUp: true` (coalescing missed cron windows on wake/boot) with bounded wake-retry backoff.
- **Collaborative Team Registry (`chief-of-staff` · `lead` · `worker`) & Durable `homeDir`**:
  - Keeps delegation shallow (`chief-of-staff` → `lead` → `worker`, max 2 hops below `chief-of-staff` to avoid noisy relay chains): `chief-of-staff` works at top level (`reportsTo` empty); `lead` agents collaborate as peers and report to `chief-of-staff` (or work independently); `worker` agents report to `chief-of-staff` or a `lead`.
  - `chief-of-staff` and `lead` agents automatically receive a lean persistent directory at `<DATA_DIR>/agents/<name>/` (`mandate.md`, `rules.md`, `state.json`, `notes.md`/`docs/`, optional `scripts/`, `handoff.md`; strict No-Data Rule).
- **Linked Handoff Chain & Atomic Cutover (`hub_handoff_agent`)**: Tracks `generation`, `previousConversationId`, and `handoffHistory` across 3-phase confirmed session rotations (`kind: "handoff"`), atomically migrates schedules, and supports historical stretch queries (`kind: "query"`).
- **Peer Learning & External Communications Gate**: Peers in any role share discoveries directly via `hub_send_to_agent` or `learning.*` events, while task completions report cleanly upward and all outbound/external write actions route through `chief-of-staff` for approval.
- **Primary Threaded Inbox & Logs Split (`ui/`)**: Inbox is the default communication view grouping human↔agent and agent↔agent conversations into Gmail-style chronological threads (`threadId` / `inReplyTo` + fallback participant/subject grouping), with XSS-safe Markdown rendering, multi-item decision cards (up to 3 suggestions + custom typed reply per item + single-click batch reply via `POST /api/notifications/reply`), inline thread quick-reply, and a dedicated **Logs & Events** tab for operational events, schedule runs, spawns, and daemon logs.

## MCP Tools (`personal_hub_mcp`)

| Tool | Purpose |
| :--- | :--- |
| `hub_status` | Daemon health, active adapter, uptime, timezone, and entity counts |
| `hub_register_agent` | Register or refresh agent heartbeat, `homeDir`, capabilities, and reporting link |
| `hub_spawn_session` | Spawn a new standalone session via the active adapter (with optional `registerAs`) |
| `hub_handoff_agent` | Atomically cut over agent to a new session, update `handoffHistory`, and migrate schedules |
| `hub_unregister_agent` | Remove an agent by name, `sessionId`, or `conversationId` |
| `hub_discover_agents` | Search and filter registered agents with `directReports` & `effectiveStatus` |
| `hub_send_to_agent` | Wake and message an agent (`direct`, `report`, `delegation`, `onboarding`, `handoff`, `query`) |
| `hub_notify_user` | Send a native OS notification + rich Markdown / multi-item decision card (`items`, `replyTo`) to Inbox |
| `hub_emit_event` | Publish a topic to wake matching subscribers and event schedules |
| `hub_schedule_create` | Create a persistent `cron`, `once`, or `event` schedule |
| `hub_schedule_list` | List all schedules with next run time and status |
| `hub_schedule_manage` | `enable`, `disable`, `run_now`, or `delete` a schedule |
| `hub_inbox` | Read recent notifications, events, spawns, and agent messages |

## Usage

### 1. Standalone / Any MCP Host (Claude Code, Codex, Gemini CLI, OpenCode)

Start the runtime-agnostic daemon (defaults to `~/.personal-hub` and auto-detects `command` or `noop` adapter):

```bash
# Headless / notification & registry mode:
PERSONAL_HUB_ADAPTER=noop node core/daemon.mjs

# Or plug in any CLI runtime safely via shell-free command templates:
PERSONAL_HUB_ADAPTER=command \
PERSONAL_HUB_CMD_SPAWN='["/path/to/spawn-session.sh", "{{TITLE}}", "{{MODEL}}"]' \
PERSONAL_HUB_CMD_SEND='["/path/to/send-message.sh", "{{SESSION_ID}}"]' \
node core/daemon.mjs --data-dir="$HOME/.personal-hub"

# Enable the localhost Web UI & REST API dashboard (strictly bound to 127.0.0.1):
node core/daemon.mjs --adapter=noop --http-port=3777
# Open http://127.0.0.1:3777 (or set PERSONAL_HUB_HTTP_PORT=3777)
```

Then point your MCP host at `node /path/to/personal-hub/mcp/server.mjs` and copy or symlink `skills/*` into your agent's skills folder. Commands invoked by `adapters/command.mjs` receive context via `HUB_SESSION_ID`, `HUB_TITLE`, `HUB_MODEL`, `HUB_PROMPT`, and `HUB_MESSAGE` env vars and safe `execFile` argv placeholders (`{{SESSION_ID}}`, `{{PROMPT}}`, `{{MESSAGE}}`, `{{TITLE}}`, `{{MODEL}}`, `{{PROFILE}}`) — never passed through `/bin/sh`.

### 2. Antigravity Plugin Installation

Clone this repo into your workspace and symlink (or copy) `plugins/antigravity/` into Antigravity's plugins folder:

```bash
git clone <repo-url> ~/workspace/personal-hub
ln -s ~/workspace/personal-hub/plugins/antigravity ~/.gemini/config/plugins/personal-hub
```

When enabled in Antigravity (`customization://personal-hub`), the encapsulated plugin runs `plugins/antigravity/sidecars/hub/main.mjs` with `adapters/antigravity.mjs`, mounts the Aux-Pane Web UI at `sidecar://personal-hub/hub/`, exposes the 13 MCP tools via `plugins/antigravity/mcp/server.mjs`, resolves all 5 skills through `plugins/antigravity/skills`, and loads `plugins/antigravity/rules/AGENTS.md` automatically.

## Testing & Safe Reload

Run the zero-dependency isolated test suite (verifies all 15 JS/MJS files, `core/daemon.mjs` localhost HTTP dashboard & `noop`/`command` adapters, `plugins/antigravity/sidecars/hub/main.mjs` directly and via symlink with `/preload.js` injection, `hub_spawn_session`, `sessionId`/`conversationId` aliases, `hub_handoff_agent`, missed-once `catchUp` + wake-retry, `offlineFallback`, and host-agnostic portability across `skills/` and `ui/`):

```bash
npm test
# or:
node scripts/test-isolated.mjs
```

Always pass `npm test` and PII/portability checks before reloading the live Antigravity sidecar via `{ "op": "reload" }` over `~/.gemini/antigravity/personal-hub/hub.sock`.

See **[docs/testing.md](docs/testing.md)** for full step-by-step guides covering live standalone browser UI verification, the macOS 104-byte Unix socket limit, quality/behavioral checklists, isolated `language_server` testing, and pre-push verification.

## Requirements

- **Node.js** >= 18 (`node` / `agy-node`)
- **macOS** (optional, for native Notification Center banners via `osascript`; skipped gracefully elsewhere)
- **Runtime adapter** (`adapters/command.mjs`, `adapters/noop.mjs`, or Antigravity `agentapi`)
