# Personal Hub

An always-on, runtime-agnostic personal agent hub structured as a clean multi-host monorepo: persistent cron/one-shot/event scheduling, native user & agent-to-agent notifications, standalone session spawning (`hub_spawn_session`), linked session handoffs (`hub_handoff_agent`), collaborative team coordination (`chief-of-staff` · `lead` · `worker`), and pluggable runtime adapters — with **all Antigravity-specific files cleanly encapsulated under `plugins/antigravity/`** alongside room for future host plugins (`plugins/codex/`, `plugins/claude-code/`, etc.).

## Quick Start (Prompt Your Agent)

Copy and paste one prompt into a fresh agent session to install Personal Hub and onboard your Chief of Staff:

**Antigravity:**
```text
Install Personal Hub from https://github.com/ntdunglc/personal-hub by cloning it and symlinking plugins/antigravity to ~/.gemini/config/plugins/personal-hub, tell me when to enable Personal Hub in Plugins Manager, and once enabled become my @chief-of-staff using the chief-of-staff and agent-home skills.
```

**Claude Code / Codex / Cursor / Standalone:**
```text
Install Personal Hub from https://github.com/ntdunglc/personal-hub, start the local daemon, connect the personal-hub MCP server and skills for this host, and register yourself as my @chief-of-staff using the chief-of-staff and agent-home skills.
```

## Repository Layout

```text
personal-hub/
├── core/                      # 100% runtime-agnostic Hub engine, SQLite store, cron parser, HTTP UI/API, daemon
│   ├── hub.mjs                # createHub() engine, registry, scheduler, IPC, ops.spawnSession
│   ├── store.mjs              # Zero-dependency node:sqlite (WAL) persistence & legacy state.json migration
│   ├── memory.mjs             # Incremental node:sqlite FTS5 Markdown memory indexer & search (headings + content)
│   ├── federation.mjs         # Dedicated Hub-to-Hub federation server/client, Bearer auth, 6-digit PIN pairing, LAN discovery
│   ├── cron.mjs               # Zero-dependency 5-field cron & wildcard topic matcher
│   ├── watcher.mjs            # Managed output-gated watcher subprocess supervisor (NDJSON stdout, backoff, pgid teardown)
│   ├── http.mjs               # Shared REST API route table & UI loader (for daemon & host wrappers)
│   └── daemon.mjs             # Standalone Node.js daemon (optional --http-port localhost Web UI)
├── ui/                        # Shared host-agnostic Web UI (index.html, app.js, styles.css)
├── adapters/                  # Pluggable runtime adapters
│   ├── antigravity.mjs        # Antigravity CLI adapter (new-conversation, send-message, metadata, quota)
│   ├── command.mjs            # Shell-free PERSONAL_HUB_CMD_* adapter (Claude Code, Codex, Gemini CLI, etc.)
│   ├── noop.mjs               # In-memory / no-op adapter for headless hosts
│   ├── quota.mjs              # Shared host-agnostic quota snapshot reader & normalizer
│   ├── exec.mjs               # Safe spawn helper (shell: false)
│   └── index.mjs              # createAdapter() resolver & auto-detection
├── mcp/
│   ├── server.mjs             # Zero-dependency stdio JSON-RPC 2.0 MCP server (Code Mode default: 1 tool hub_exec; opt-in hybrid: 19 tools)
│   └── code-mode.mjs          # Isolated Node vm sandbox & typed hub.* SDK for hub_exec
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
    ├── test-isolated.mjs          # Zero-dependency isolated E2E, symlink, & portability test harness
    └── migrate-json-to-sqlite.mjs # Standalone CLI tool for legacy state.json -> state.db migration
```

## Key Features

- **Zero-Dependency SQLite Persistence (`state.db`, WAL Mode)**: Uses Node's built-in `node:sqlite` (`DatabaseSync`) with indexed `agents`, `schedules`, `notifications`, `events`, `logs`, `peers`, `federation_transfers`, and `meta` tables, targeted row-level upserts/updates, `0600` file permissions, WAL checkpoint on clean shutdown/reload, deeper retention (`2,000` Inbox items + `1,000` ops + `1,000` events + `1,000` logs + `500` transfer audit rows), and automatic one-time atomic migration from legacy `state.json` (preserving `state.json.pre-sqlite.bak`).
- **Persistent Scheduler, Auto-Cleanup & Managed Watchers**: Supports 5-field `cron` expressions (IANA timezones), one-shot ISO timestamps (`once`), wildcard `event` triggers (`*`), and zero-token managed output-gated subprocess watchers (`watcher` — spawns with `shell: false` and POSIX process-group isolation, parses NDJSON/text `stdout` lines into `emit_event`/`wake_agent`/`notify_user`, captures bounded `stderr` tails, enforces cooldown/debounce/`dedupeKey`/per-minute caps, and auto-restarts with exponential backoff). Both `cron` and `once` default to `catchUp: true` with bounded wake-retry backoff. Completed `once` schedules auto-delete by default (`deleteOnComplete: true`, opt-out via `false`, startup auto-prune, while preserving `schedule_run` Inbox history and failed runs); finite-event recurring schedules accept an optional ISO `expiresAt` (`endAt`) timestamp that auto-deletes the schedule and emits `schedule.expired` when reached; and `hub_unregister_agent` cascade-removes linked active/paused schedules by default (`cleanupSchedules: true`).
- **Collaborative Team Registry (`chief-of-staff` · `lead` · `worker`) & Durable `homeDir`**:
  - Keeps delegation shallow (max depth **4** nodes, e.g. `chief-of-staff` → `lead` → `worker` → `helper-worker`, cycle-checked): `chief-of-staff` works at top level (`reportsTo` empty); `lead` agents collaborate as peers and report to `chief-of-staff` (or work independently); `worker` agents report to `chief-of-staff`, a `lead`, or another `worker`.
  - Computes `directReports` in $O(N)$ via a single-pass identifier map, automatically infers missing `projectId` on `hub_register_agent` from matching-workspace peers (plus startup backfill and optional adapter lookup), and cascade-cleans linked schedules when retiring agents.
  - **Lean Registry Principle**: Personal Hub's registry is for durable agent communication (discoverability, Inbox threads, schedules, `/handoff`). Isolated ephemeral child sessions omit `registerAs`, report their spawned `sessionId` upward via `hub_send_to_agent`, and archive via `hub_archive_session` when done.
  - `chief-of-staff` and `lead` agents automatically receive a lean persistent directory at `<DATA_DIR>/agents/<name>/` (`mandate.md`, `rules.md`, `state.json`, `notes.md`/`docs/`, optional `scripts/`, `handoff.md`; strict No-Data Rule).
- **Per-Agent Multi-Runtime Adapter Routing**: One Personal Hub daemon can host agents across multiple runtimes simultaneously (`noop`, `antigravity`, `command`, plus any named `PERSONAL_HUB_RUNTIME_<NAME>_*` CLI runtimes such as `claude`, `codex`, or `pi`), routing spawns, wakes, schedules, metadata lookups, and archiving automatically by `agent.runtime` (exposed via `hub_status` `availableRuntimes`).
- **Linked Handoff Chain & Atomic Cutover (`hub_handoff_agent`)**: Tracks `generation`, `previousConversationId`, and `handoffHistory` across 3-phase confirmed session rotations (`kind: "handoff"`), atomically migrates schedules, and supports historical stretch queries (`kind: "query"`).
- **Peer Learning & External Communications Gate**: Peers in any role share discoveries directly via `hub_send_to_agent` or `learning.*` events, while task completions report cleanly upward and all outbound/external write actions route through `chief-of-staff` for approval.
- **Native Hub-to-Hub Federation & Streaming File Transfer (`core/federation.mjs`)**: Always-on out of the box with zero manual setup—auto-generates a 256-bit Bearer token (`0600` in SQLite) and binds a dedicated dual-stack (`::`, `ipv6Only: false`) federation listener on port `4189` (strictly isolated from the `127.0.0.1` dashboard; exposes only `/api/federation/{info,agents,deliver,pair-pin,files/receive}` with `crypto.timingSafeEqual` Bearer auth, separated strict unauthenticated/PIN `120 req/min` vs. generous isolated authenticated read/write `600 req/min` rate-limit buckets, and 15-second per-peer discovery caching with in-flight request coalescing). Pair two Mac or Linux machines in seconds via TV-style **6-digit single-use PIN mutual handshake** + zero-dep UDP LAN discovery (`personal-hub peer pair` / `peer scan` / `peer join` or UI **Pair New Machine** / **Join Nearby Hub**, with automatic TCP socket-IP fallback and `hub.peer.paired`/`hub.peer.removed` lifecycle events), then discover, message (`<peer>:<agent>`, including mixed local+remote multicast), and stream large files (`hub_send_file` / `peer send-file`, zero-RAM-buffering `stream.pipeline` + incremental SHA-256 + atomic `0600` `.part` commit into `<DATA_DIR>/transfers/incoming/<transferId>/`, `10 GiB` default cap via `PERSONAL_HUB_MAX_TRANSFER_BYTES`, and optional remote agent wake-up).
- **Incremental Markdown Memory Search (`core/memory.mjs`, SQLite FTS5)**: Full-text search (`porter unicode61` + BM25 heading-boosted ranking + excerpts) across headings and section content in registered agents' Markdown memory (`notes.md`, `docs/**/*.md`, `mandate.md`, `rules.md`, `handoff.md` — keeping `state.json` strictly per-agent and excluded) plus optional extra directories (`--dir` / `dirs` / `PERSONAL_HUB_MEMORY_DIRS`). Exposed via `hub_memory_search` (`search` / `outline` / `stats`) and `personal-hub memory` CLI, backed by incremental `(absPath, mtimeMs, size)` syncing in `<DATA_DIR>/memory-index.db` (`0600`).
- **Primary Threaded Inbox, Schedules & Logs Split (`ui/`)**: Inbox is the default communication view grouping human↔agent and agent↔agent conversations into Gmail-style chronological threads (`threadId` / `inReplyTo` + fallback participant/subject grouping), with XSS-safe Markdown rendering, multi-item decision cards (up to 3 suggestions + custom typed reply per item + single-click batch reply via `POST /api/notifications/reply`), inline thread quick-reply, visibility-paused background polling (`visibilitychange`), accurate `completed` vs. `paused` schedule badges with non-shrinking status pills, and a dedicated **Logs & Events** tab for operational events, schedule runs, spawns, and daemon logs.

## MCP Tools (`personal_hub_mcp`)

By default, `personal_hub_mcp` runs in **Code Mode** (`PERSONAL_HUB_MCP_MODE=code`, or `--mcp-mode=code`), exposing a **single MCP tool** — **`hub_exec`** — to cut MCP tool-schema overhead by ~95% while supporting both single-step calls and chained multi-step workflows in one turn (see [docs/code-mode.md](docs/code-mode.md)).

To re-enable the 18 legacy individual `hub_*` tools alongside `hub_exec` for older MCP clients, set `PERSONAL_HUB_MCP_MODE=hybrid` (or pass `--mcp-mode=hybrid`). In default `code` mode, calling any retired `hub_*` tool directly returns an actionable migration hint pointing to the exact `hub_exec` equivalent.

### Default Tool (`PERSONAL_HUB_MCP_MODE=code`)

| Tool | Purpose |
| :--- | :--- |
| `hub_exec` | Code Mode: run async JS (`async (hub, env) => { ... }`) in an isolated VM against typed `hub.*` IPC methods (`hub.status`, `hub.agents.*`, `hub.sessions.*`, `hub.schedules.*`, `hub.inbox.*`, `hub.memory.*`, `hub.peers.*`, `hub.events.emit`, `hub.notifyUser`, `hub.assert`, `hub.help`) to run single or chained operations in one turn (see [docs/code-mode.md](docs/code-mode.md)) |

### Opt-In Legacy Tools (`PERSONAL_HUB_MCP_MODE=hybrid` / `--mcp-mode=hybrid`)

| Tool | Code Mode Equivalent (`hub_exec`) | Purpose |
| :--- | :--- | :--- |
| `hub_status` | `hub.status()` | Daemon health, active adapter, `availableRuntimes`, uptime, timezone, and entity counts (`status.counts`) |
| `hub_register_agent` | `hub.agents.register(opts)` | Register or refresh agent heartbeat, `homeDir`, `runtime`, capabilities, and reporting link |
| `hub_spawn_session` | `hub.sessions.spawn(opts)` | Spawn a new standalone session via the active or specified `runtime` adapter (with optional `registerAs`) |
| `hub_handoff_agent` | `hub.agents.handoff(opts)` | Atomically cut over agent to a new session, update `handoffHistory`, and migrate schedules |
| `hub_unregister_agent` | `hub.agents.unregister(name, opts?)` | Remove an agent by name, `sessionId`, or `conversationId` (cascade-removes linked schedules by default via `cleanupSchedules: true`; optional `archive: true`) |
| `hub_archive_session` | `hub.sessions.archive(targetOrOpts, opts?)` | Archive or unarchive a session via its runtime adapter (optional `unregister: true` with `cleanupSchedules: true`) |
| `hub_rename_session` | `hub.sessions.rename(targetOrOpts, title?)` | Rename a session's sidebar/conversation title via its runtime adapter |
| `hub_discover_agents` | `hub.agents.discover(filter?)` | Search, filter, and paginate local and paired remote agents (`includePeers`, `peer`, `fresh`, `compact`, `limit`, `offset`, `directReports`, `effectiveStatus`) |
| `hub_send_to_agent` | `hub.agents.send(opts)` | Wake and message one agent (`target`, local or `<peer>:<agent>`) or multicast (`targets`, shared `threadId`) |
| `hub_notify_user` | `hub.notifyUser(opts)` | Send a native OS notification + rich Markdown / multi-item decision card (`items`, `replyTo`) to Inbox |
| `hub_emit_event` | `hub.events.emit(topicOrOpts, opts?)` | Publish a topic to wake matching subscribers and event schedules |
| `hub_schedule_create` | `hub.schedules.create(opts)` | Create a persistent `cron`, `once` (`deleteOnComplete: true` default), `event`, or managed `watcher` schedule (optional `expiresAt` / `endAt`) |
| `hub_schedule_list` | `hub.schedules.list(filter?)` | List all schedules and watchers with next run time, live runtime status, and status |
| `hub_schedule_manage` | `hub.schedules.manage(idOrName, op, opts?)` / `hub.schedules.update(...)` | `enable`/`resume`, `disable`/`pause`, `update` (mutable fields in place), `run_now`/`restart`, or `delete` a schedule or watcher |
| `hub_inbox` | `hub.inbox.list(filter?)` / `hub.inbox.get(id)` | Read recent notifications, events, spawns, and agent messages (`hub.inbox.list` returns full items in-VM by default; pass `compact: true` for previews) |
| `hub_memory_search` | `hub.memory.{search,outline,stats}` | Search, outline, or inspect Markdown memory across agent `homeDir`s and extra folders (SQLite FTS5 with uppercase `OR`/`AND`/`NOT`) |
| `hub_peers` | `hub.peers.{status,list,ping,outbox,flush}` | Inspect federation status, manage paired peer hubs, or inspect/flush the durable federation outbox (tokens always masked) |
| `hub_send_file` | `hub.peers.sendFile(opts)` | Stream a local file directly to a paired peer hub over `:4189` with SHA-256 verification and optional remote agent wake-up |

## Usage

### 1. Standalone / Any MCP Host (Claude Desktop, Claude Code, Cursor, Codex, Gemini CLI)

Zero external dependencies — requires only Node.js >= 22.5 (with built-in `node:sqlite`). Start the daemon (defaults to `~/.personal-hub`; supports leading `~/` in `--data-dir` / `PERSONAL_HUB_DATA_DIR`, optional `--timezone` / `PERSONAL_HUB_TIMEZONE` for cron defaults, and auto-detects `command` if `PERSONAL_HUB_CMD_SPAWN`/`PERSONAL_HUB_CMD_SEND` is set, else `antigravity` if `agentapi` is installed on the host, else `noop` — override anytime with `--adapter=noop|command|antigravity|auto`):

```bash
# Quick start with localhost Web UI & REST API on http://127.0.0.1:3777:
npm start
# Or invoke directly (supports both --flag=value and --flag value):
node core/daemon.mjs --adapter noop --http-port 3777 --data-dir ~/.personal-hub
node core/daemon.mjs --help
node mcp/server.mjs --help

# Optional standalone migration CLI (legacy state.json -> state.db with --dry-run / --force / --keep-json):
npm run migrate:sqlite -- --data-dir ~/.personal-hub --dry-run
npm run migrate:sqlite -- --data-dir ~/.personal-hub

# Markdown memory query & outline CLI (incremental SQLite FTS5 across agent homeDirs & extra dirs):
node core/daemon.mjs memory search "socket configuration" --limit 5
node core/daemon.mjs memory outline --agent my-agent
node core/daemon.mjs memory stats --dir ~/notes --json

# Hub-to-Hub federation (Mac <-> Mac / Linux) — TV-style 6-digit PIN mutual pairing or manual token pairing:
node core/daemon.mjs peer pair                                  # Machine A: opens 3-min single-use 6-digit PIN window
node core/daemon.mjs peer scan                                  # Machine B: discovers nearby LAN hubs
node core/daemon.mjs peer join host.local:4189 482917           # Machine B: mutually exchanges 256-bit tokens
node core/daemon.mjs peer show-pair                             # Prints manual `peer add` command (Tailscale / SSH tunnels)
node core/daemon.mjs peer list
node core/daemon.mjs peer ping
node core/daemon.mjs peer send-file <peer> ./artifact.tar.gz --to <agent>
node core/daemon.mjs peer transfers
```

> **Cross-machine connectivity (Mac ↔ Mac / Linux)**: Federation binds dual-stack `::` `:4189` automatically on boot (override with `PERSONAL_HUB_FEDERATION_PORT`, or set `PERSONAL_HUB_FEDERATION_ENABLED=0` to disable). On the same LAN use `<hostname>.local:4189` (or `peer scan`); across networks use Tailscale (`http://<tailscale-ip-or-magicdns>:4189`) or an SSH tunnel (`ssh -L 4190:127.0.0.1:4189 user@remote-host`).

> **Security note**: The HTTP dashboard binds to `127.0.0.1` by default and enforces localhost-only `Host`, same-origin `Origin`/`Referer`, and `Content-Type: application/json` checks on mutating requests.

#### Connect Your MCP Host

Point your MCP client at `mcp/server.mjs` (both `core/daemon.mjs` and `mcp/server.mjs` support `--data-dir <path>` and `PERSONAL_HUB_DATA_DIR`, and `mcp/server.mjs` automatically connects to `~/.personal-hub/hub.sock` when present). Optional `PERSONAL_HUB_SESSION_ID` binds your agent's session ID automatically; if omitted in standalone hosts, `hub_register_agent` reuses the existing ID on updates or auto-generates a stable `standalone-<name>` ID.

- **Claude Desktop** (`claude_desktop_config.json`) / **Cursor** (`.cursor/mcp.json`) / **Generic stdio MCP**:

```json
{
  "mcpServers": {
    "personal-hub": {
      "command": "node",
      "args": ["/path/to/personal-hub/mcp/server.mjs", "--data-dir", "/path/to/.personal-hub"],
      "env": {
        "PERSONAL_HUB_SESSION_ID": "optional-session-id"
      }
    }
  }
}
```

- **Claude Code CLI**:

```bash
claude mcp add personal-hub -- node /path/to/personal-hub/mcp/server.mjs --data-dir "$HOME/.personal-hub"
# Optional: symlink portable skills into ~/.claude/skills/
ln -s /path/to/personal-hub/skills/* "$HOME/.claude/skills/"
```

- **OpenAI Codex CLI** (`~/.codex/config.toml`):

```toml
[mcp_servers.personal-hub]
command = "node"
args = ["/path/to/personal-hub/mcp/server.mjs", "--data-dir", "/path/to/.personal-hub"]
```

- **Pi Coding Agent (`@earendil-works/pi-coding-agent`)** *(note: `@mariozechner/pi-coding-agent` is deprecated in favor of `@earendil-works/pi-coding-agent`, which ships native `pi mcp`)*:

```bash
# In $PI_CODING_AGENT_DIR/mcp.json (default ~/.pi/agent/mcp.json), use exposure: "direct":
pi mcp add personal-hub --exposure direct -- node /path/to/personal-hub/mcp/server.mjs --data-dir "$HOME/.personal-hub"
```

Copy or symlink `skills/*` into your agent's skills directory if your host loads `SKILL.md` bundles.

#### `command` Adapter Contract (Plug In Any CLI Runtime)

Set `PERSONAL_HUB_ADAPTER=command` (or `--adapter command`) with shell-free command templates (JSON argv array or quoted string; **never** executed through `/bin/sh`):

| Environment Variable | Purpose | Context Env Vars (`HUB_*`) | `{{PLACEHOLDER}}` Tokens |
| :--- | :--- | :--- | :--- |
| `PERSONAL_HUB_CMD_SPAWN` | Spawn a new session | `HUB_OP=spawn`, `HUB_PROMPT`, `HUB_MODEL`, `HUB_TITLE`, `HUB_PROFILE` | `{{PROMPT}}`, `{{MODEL}}`, `{{TITLE}}`, `{{PROFILE}}` |
| `PERSONAL_HUB_CMD_SEND` | Send/wake an existing session | `HUB_OP=send`, `HUB_SESSION_ID`, `HUB_CONVERSATION_ID`, `HUB_MESSAGE`, `HUB_TITLE` | `{{SESSION_ID}}`, `{{CONVERSATION_ID}}`, `{{MESSAGE}}`, `{{TITLE}}` |
| `PERSONAL_HUB_CMD_META` | Optional session metadata lookup | `HUB_OP=metadata`, `HUB_SESSION_ID`, `HUB_CONVERSATION_ID` | `{{SESSION_ID}}`, `{{CONVERSATION_ID}}` |
| `PERSONAL_HUB_CMD_QUOTA` | Optional quota refresh hook | `HUB_OP=quota`, `HUB_DATA_DIR` | `{{DATA_DIR}}` |
| `PERSONAL_HUB_CMD_ARCHIVE` | Optional session archive/unarchive hook | `HUB_OP=archive`, `HUB_SESSION_ID`, `HUB_CONVERSATION_ID`, `HUB_ARCHIVED` | `{{SESSION_ID}}`, `{{CONVERSATION_ID}}`, `{{ARCHIVED}}` |
| `PERSONAL_HUB_CMD_RENAME` | Optional session rename hook | `HUB_OP=rename`, `HUB_SESSION_ID`, `HUB_CONVERSATION_ID`, `HUB_TITLE` | `{{SESSION_ID}}`, `{{CONVERSATION_ID}}`, `{{TITLE}}` |

- **Configurable timeouts**: Override default command timeouts via `PERSONAL_HUB_CMD_TIMEOUT_MS` (global fallback), `PERSONAL_HUB_CMD_SPAWN_TIMEOUT_MS` (default `120000` ms), or `PERSONAL_HUB_CMD_SEND_TIMEOUT_MS` (default `120000` ms).
- **`spawn` stdout contract**: To populate `sessionId` (and support `registerAs` + later wake/resume), print one of:
  1. Single JSON object containing `sessionId`, `session_id`, `threadId`, `thread_id`, `conversationId`, or `id` (e.g. Claude Code `--output-format json`)
  2. Multi-line JSONL stream containing `{"type":"thread.started","thread_id":"..."}` (Codex `exec --json`), `{"type":"session","id":"..."}` (Pi `--mode json`), `{"type":"result","session_id":"..."}`, or a structured session/thread ID field
  3. Output containing a UUID (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`)
  4. A single whitespace-free token of at most 128 characters
- **`standalone-<name>` wake/resume caveat**: If an agent registers without a real CLI session ID (e.g. omitting `sessionId` and `PERSONAL_HUB_SESSION_ID`), Hub assigns `standalone-<name>` for registry uniqueness. To wake/resume a real CLI session via `PERSONAL_HUB_CMD_SEND`, either spawn it through `hub_spawn_session` (`registerAs`) or pass the CLI's real session/thread ID in `hub_register_agent`.
- **`quota` stdout contract**: Print JSON with `{ "planTier": "...", "quota": { "<bucket>": { "remaining_fraction": 0.9, "reset_time": "..." } } }` (or write `<DATA_DIR>/quota-snapshot.json` directly).

**Verified CLI `--adapter=command` recipes:**

```bash
# Claude Code (use --bare in CI/headless, ENABLE_TOOL_SEARCH=false for full MCP schema visibility):
PERSONAL_HUB_ADAPTER=command \
PERSONAL_HUB_CMD_SPAWN='["claude","-p","{{PROMPT}}","--output-format","json","--permission-mode","bypassPermissions"]' \
PERSONAL_HUB_CMD_SEND='["claude","--resume","{{SESSION_ID}}","-p","{{MESSAGE}}","--output-format","json","--permission-mode","bypassPermissions"]' \
node core/daemon.mjs --data-dir "$HOME/.personal-hub" --http-port 3777

# OpenAI Codex CLI (JSONL thread.started thread_id extracted automatically):
PERSONAL_HUB_ADAPTER=command \
PERSONAL_HUB_CMD_SPAWN='["codex","exec","--json","--skip-git-repo-check","--dangerously-bypass-approvals-and-sandbox","{{PROMPT}}"]' \
PERSONAL_HUB_CMD_SEND='["codex","exec","resume","--json","--skip-git-repo-check","--all","--dangerously-bypass-approvals-and-sandbox","{{SESSION_ID}}","{{MESSAGE}}"]' \
node core/daemon.mjs --data-dir "$HOME/.personal-hub" --http-port 3777

# Pi (@earendil-works/pi-coding-agent; JSONL session.id extracted automatically):
PERSONAL_HUB_ADAPTER=command \
PERSONAL_HUB_CMD_SPAWN='["pi","--mode","json","-p","{{PROMPT}}"]' \
PERSONAL_HUB_CMD_SEND='["pi","--mode","json","--session","{{SESSION_ID}}","-p","{{MESSAGE}}"]' \
node core/daemon.mjs --data-dir "$HOME/.personal-hub" --http-port 3777
```

#### Named Multi-Runtime Routing (`PERSONAL_HUB_RUNTIME_<NAME>_*`)

Register multiple CLI runtimes side-by-side in a single Personal Hub daemon by defining `PERSONAL_HUB_RUNTIME_<NAME>_SPAWN`, `_SEND`, `_META`, `_ARCHIVE`, `_RENAME`, and/or `_QUOTA` (where `<NAME>` becomes the lowercase runtime slug, e.g. `CLAUDE` → `claude`, `CODEX` → `codex`, `PI` → `pi`). Each runtime uses the same shell-free template and `HUB_*` contract as `PERSONAL_HUB_CMD_*`, appears in `hub_status` (`availableRuntimes`), and can be selected per agent/spawn/schedule via `runtime`:

```bash
PERSONAL_HUB_RUNTIME_CLAUDE_SPAWN='["claude","-p","{{PROMPT}}","--output-format","json","--permission-mode","bypassPermissions"]' \
PERSONAL_HUB_RUNTIME_CLAUDE_SEND='["claude","--resume","{{SESSION_ID}}","-p","{{MESSAGE}}","--output-format","json","--permission-mode","bypassPermissions"]' \
PERSONAL_HUB_RUNTIME_CODEX_SPAWN='["codex","exec","--json","--skip-git-repo-check","--dangerously-bypass-approvals-and-sandbox","{{PROMPT}}"]' \
PERSONAL_HUB_RUNTIME_CODEX_SEND='["codex","exec","resume","--json","--skip-git-repo-check","--all","--dangerously-bypass-approvals-and-sandbox","{{SESSION_ID}}","{{MESSAGE}}"]' \
node core/daemon.mjs --adapter noop --data-dir "$HOME/.personal-hub" --http-port 3777
```

#### Always-On Auto-Start Examples

- **macOS (`launchd` — `~/Library/LaunchAgents/com.personal-hub.daemon.plist`)** (check `which node` — `/opt/homebrew/bin/node` on Apple Silicon, `/usr/local/bin/node` on Intel):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.personal-hub.daemon</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/personal-hub/core/daemon.mjs</string>
    <string>--http-port=3777</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PERSONAL_HUB_ADAPTER</key><string>command</string>
    <key>PERSONAL_HUB_CMD_SPAWN</key><string>["/path/to/spawn-session.sh","{{TITLE}}","{{MODEL}}"]</string>
    <key>PERSONAL_HUB_CMD_SEND</key><string>["/path/to/send-message.sh","{{SESSION_ID}}"]</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
```

- **Linux (`systemd --user` — `~/.config/systemd/user/personal-hub.service`)**:

```ini
[Unit]
Description=Personal Hub Daemon

[Service]
ExecStart=/usr/bin/node /path/to/personal-hub/core/daemon.mjs --http-port=3777
Restart=on-failure

[Install]
WantedBy=default.target
```

#### Troubleshooting

- **Unix socket path length limit**: macOS enforces a **104-byte** `sockaddr_un.sun_path` limit and Linux enforces **108 bytes**. If `hub.sock` exceeds that limit, Personal Hub fails fast with an explicit error — pass a shorter `--data-dir` / `PERSONAL_HUB_DATA_DIR` (for example `/tmp/personal-hub` or `~/.personal-hub`).
- **Duplicate daemon startup**: Launching a second daemon against the same `--data-dir` probes `hub.sock` (`/health`) and exits with a clear error instead of overwriting the live socket.

### 2. Antigravity Plugin Installation

Clone this repo into your workspace and symlink (or copy) `plugins/antigravity/` into Antigravity's plugins folder:

```bash
git clone https://github.com/ntdunglc/personal-hub.git ~/workspace/personal-hub
ln -s ~/workspace/personal-hub/plugins/antigravity ~/.gemini/config/plugins/personal-hub
```

When enabled in Antigravity (`customization://personal-hub`), the encapsulated plugin runs `plugins/antigravity/sidecars/hub/main.mjs` with `adapters/antigravity.mjs`, mounts the Web UI in Antigravity's left sidebar (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`) and Aux Pane (`sidecar://personal-hub/hub/`), exposes Code Mode (`hub_exec` by default; set `PERSONAL_HUB_MCP_MODE=hybrid` to opt into the 18 legacy `hub_*` tools) via `plugins/antigravity/mcp/server.mjs`, resolves all 5 skills through `plugins/antigravity/skills`, and loads `plugins/antigravity/rules/AGENTS.md` automatically.

## Testing & Safe Reload

Run the zero-dependency isolated test suite (verifies all 23 JS/MJS files, `core/store.mjs` SQLite WAL persistence & `scripts/migrate-json-to-sqlite.mjs` CLI migration, `core/memory.mjs` FTS5 Markdown memory search/outline/stats & CLI, `core/federation.mjs` two-hub federation, 6-digit PIN mutual pairing, Bearer auth & peer CLI/MCP, `core/watcher.mjs` managed output-gated watcher subprocesses, `core/daemon.mjs` localhost HTTP dashboard & CSRF hardening, `noop`/`command` adapters, JSON/JSONL session-ID extraction, `plugins/antigravity/sidecars/hub/main.mjs` directly and via symlink with `/preload.js` injection, `hub_spawn_session`, `hub_archive_session`, `hub_rename_session`, `sessionId`/`conversationId` aliases, `hub_handoff_agent`, missed-once `catchUp` + wake-retry, quota snapshot & refresh, duplicate daemon protection, `offlineFallback`, and host-agnostic portability across `skills/` and `ui/`):

```bash
npm test
# or:
node scripts/test-isolated.mjs

# Opt-in zero-quota real-CLI interop harness (Claude Code, Codex CLI, Pi, Antigravity CLI via @copilotkit/aimock):
npm run mock-llm -- --port 4123
npm run test:cli-interop -- --only claude,codex,pi,agy
```

Always pass `npm test` and PII/portability checks before reloading the live sidecar:

- **Graceful live reload**: Send `POST /rpc` with `{"op":"reload"}` over `<DATA_DIR>/hub.sock` (e.g. `~/.gemini/antigravity/personal-hub/hub.sock` or `~/.personal-hub/hub.sock`). The daemon stops managed watchers cleanly, runs `PRAGMA wal_checkpoint(TRUNCATE)`, closes `state.db`, unlinks `hub.sock`, and exits `0` so the host supervisor (`restart_policy: "always"`, `launchd`, or `systemd`) restarts it immediately. Poll `GET /health` on `hub.sock` until `bootId` rotates and verify `counts`, `federation.listening`, and `watchers` settle cleanly after the 3-second initial tick.
- **Recovery checklist**:
  1. **State & memory backups**: Back up `<DATA_DIR>/state.db` (plus `-wal`/`-shm` if live, or checkpoint via `reload` first) and `<DATA_DIR>/agents/*/`; `memory-index.db` is purely derived and rebuilds automatically on next query.
  2. **Stale socket after crash**: If a daemon dies uncleanly, `startIpcServer()` probes `/health` on `hub.sock`; if unreachable it removes the stale socket and rebinds automatically.
  3. **Plugin / sidecar re-link**: Re-create `ln -s ~/workspace/personal-hub/plugins/antigravity ~/.gemini/config/plugins/personal-hub` and re-enable `personal-hub` in host settings if the plugin symlink is ever lost.
  4. **Re-pairing peer hubs**: If a paired machine changes IP/hostname, run `personal-hub peer update <peer> --url http://<new-ip>:4189` (or re-pair in seconds via `peer pair` + `peer join`).

See **[docs/testing.md](docs/testing.md)** for full step-by-step guides covering live standalone browser UI verification, the macOS 104-byte Unix socket limit, quality/behavioral checklists, isolated `language_server` testing, and pre-push verification, and **[docs/linux-agy-setup.md](docs/linux-agy-setup.md)** for running Personal Hub with headless Antigravity CLI (`agy`) and Remote Control on Linux (`systemd`).

## Requirements

- **OS**: **macOS & Linux** (IPC uses `0600` Unix domain sockets; Windows named pipes are not yet supported)
- **Node.js**: >= 22.5 (`node` / `agy-node` with built-in `node:sqlite`)
- **Desktop notifications**: Optional — native macOS Notification Center via `osascript` on macOS, best-effort `notify-send` on Linux; skipped gracefully elsewhere
- **Runtime adapter**: `adapters/command.mjs`, `adapters/noop.mjs`, or Antigravity `agentapi`
