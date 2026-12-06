# Personal Hub

An always-on, runtime-agnostic personal agent hub: persistent cron/one-shot/event scheduling, native user & agent-to-agent notifications, standalone session spawning (`hub_spawn_session`), linked session handoffs (`hub_handoff_agent`), 3-tier org hierarchy, and pluggable runtime adapters — packaged with both a standalone Node.js daemon (`core/daemon.mjs`) and a thin Antigravity plugin + Aux-Pane Web UI wrapper.

## Architecture

- **`core/` (100% Runtime-Agnostic, Zero Host Dependencies)**:
  - `core/hub.mjs`: Shared Personal Hub engine (`createHub`) managing atomic `state.json` persistence, 15s scheduler loop (missed-cron `catchUp` + bounded wake-retry), 3-tier agent registry (`chief-of-staff` → `long-running` → `worker`), linked `handoffHistory`, `hub_spawn_session`, pub/sub events, and owner-only Unix domain socket IPC (`hub.sock`).
  - `core/cron.mjs`: Zero-dependency 5-field cron parser (with IANA timezones) and wildcard topic matcher.
  - `core/daemon.mjs`: Standalone daemon (`node core/daemon.mjs`, optional `--data-dir=...`, `--adapter=...`, `--http-port=...`) requiring zero `sidecar_sdk`.
- **`adapters/` (Pluggable Session Runtimes)**:
  - `adapters/antigravity.mjs`: Invokes Antigravity's `agentapi` CLI (`new-conversation`, `send-message`, `get-conversation-metadata`).
  - `adapters/command.mjs`: Shell-free command template adapter driven by `PERSONAL_HUB_CMD_SPAWN`, `PERSONAL_HUB_CMD_SEND`, and `PERSONAL_HUB_CMD_META` (using safe `execCommand` tokenization + `HUB_*` env vars and `{{PLACEHOLDER}}` argv tokens, ideal for Claude Code, Codex, Gemini CLI, OpenCode, or custom scripts).
  - `adapters/noop.mjs`: In-memory/no-op adapter for headless MCP hosts or notification/registry-only usage.
  - `adapters/index.mjs`: `createAdapter(name)` supporting `PERSONAL_HUB_ADAPTER` or auto-detection (`antigravity` → `command` → `noop`).
- **`mcp/server.mjs` (13-Tool Zero-Dependency Stdio MCP Server)**:
  - Works with any MCP host; supports both `sessionId` and `conversationId` aliases, `PERSONAL_HUB_SESSION_ID` / `PERSONAL_HUB_PROJECT_ID` (and Antigravity env vars), automatic `PERSONAL_HUB_DATA_DIR` detection, and offline read fallback.
- **`skills/` (5 Portable Runtime-Agnostic Skills)**:
  - `personal-hub`, `chief-of-staff`, `long-running-agent`, `agent-home`, `handoff`.
- **Thin Antigravity Plugin Wrapper (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `sidecars/hub/`)**:
  - `sidecars/hub/main.mjs`: Mounts the Aux-Pane Web UI (`sidecar://personal-hub/hub/`) on `SidecarApp` and delegates all Hub engine work to `core/hub.mjs` + `adapters/antigravity.mjs`.
  - `rules/AGENTS.md`: Antigravity-specific rules (Aux-Pane pill link, same-session scheduling preference, `hub_spawn_session` over `invoke_subagent`, AGY default paths/env mapping).

## Key Features

- **Persistent Scheduler**: Supports 5-field `cron` expressions (IANA timezones), one-shot ISO timestamps (`once`), and wildcard `event` triggers (`*`). Both `cron` and `once` default to `catchUp: true` (coalescing missed cron windows on wake/boot) with bounded wake-retry backoff.
- **3-Tier Org Hierarchy & Durable `homeDir`**:
  - Enforces `chief-of-staff` → `long-running` → `worker`: `chief-of-staff` keeps `reportsTo` empty; `long-running` reports only to `chief-of-staff` (or top-level); `worker` reports to `chief-of-staff` or `long-running`.
  - `chief-of-staff` and `long-running` agents automatically receive a lean persistent directory at `<DATA_DIR>/agents/<name>/` (`mandate.md`, `rules.md`, `state.json`, `notes.md`/`docs/`, optional `scripts/`, `handoff.md`; strict No-Data Rule).
- **Linked Handoff Chain & Atomic Cutover (`hub_handoff_agent`)**: Tracks `generation`, `previousConversationId`, and `handoffHistory` across 3-phase confirmed session rotations (`kind: "handoff"`), atomically migrates schedules, and supports historical stretch queries (`kind: "query"`).
- **Peer Learning & External Communications Gate**: Peers at any tier share discoveries directly via `hub_send_to_agent` or `learning.*` events, while task completions report strictly upward and all outbound/external write actions route through `chief-of-staff` for approval.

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
| `hub_notify_user` | Send a native OS notification (macOS banner) and log to inbox |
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
```

Then register `mcp/server.mjs` in your MCP client config (pointing `PERSONAL_HUB_DATA_DIR` if customized, and optionally copying `skills/*` into your agent's skills directory). Commands invoked by `adapters/command.mjs` receive context both via `HUB_SESSION_ID`, `HUB_TITLE`, `HUB_MODEL`, `HUB_PROMPT`, and `HUB_MESSAGE` env vars and safe `execFile` argv placeholders (`{{SESSION_ID}}`, `{{PROMPT}}`, `{{MESSAGE}}`, `{{TITLE}}`, `{{MODEL}}`, `{{PROFILE}}`) — never passed through `/bin/sh`.

### 2. Antigravity Plugin Installation

Install via the Antigravity CLI or clone into `~/.gemini/config/plugins/personal-hub`:

```bash
agy plugin install <repo-url>
# or manually:
git clone <repo-url> ~/.gemini/config/plugins/personal-hub
```

When enabled in Antigravity (`customization://personal-hub`), the sidecar wrapper (`sidecars/hub/main.mjs`) runs with `adapters/antigravity.mjs`, mounts the Aux-Pane Web UI at `sidecar://personal-hub/hub/`, and loads `rules/AGENTS.md` automatically.

## Testing & Safe Reload

Run the zero-dependency isolated test suite (tests `core/daemon.mjs` with `noop` & `command` adapters, the thin AGY `sidecars/hub/main.mjs` wrapper, all 13 MCP tools, `hub_spawn_session`, `sessionId`/`conversationId` aliases, `hub_handoff_agent`, missed-cron `catchUp` + retry backoff, `offlineFallback`, and skill portability):

```bash
npm test
# or:
node scripts/test-isolated.mjs
```

Always pass `npm test` and PII/portability checks before reloading the live sidecar via `{ "op": "reload" }` over `~/.gemini/antigravity/personal-hub/hub.sock`.

## Requirements

- **Node.js** >= 18 (`node` / `agy-node`)
- **macOS** (optional, for native Notification Center banners via `osascript`; skipped gracefully elsewhere)
- **Runtime adapter** (`adapters/command.mjs`, `adapters/noop.mjs`, or Antigravity `agentapi`)
