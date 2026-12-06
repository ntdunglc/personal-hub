# Personal Hub for Antigravity

An always-on Antigravity plugin providing persistent cron/one-shot/event scheduling, native macOS & agent-to-agent notifications, and an agent registry with capability discovery and a 3-tier reporting hierarchy.

## Features

- **Always-On Sidecar Daemon (`sidecars/hub/main.mjs`)**: Persists agents, schedules, notifications, and logs atomically to `~/.gemini/antigravity/personal-hub/state.json` and communicates with the MCP server over an owner-only Unix domain socket (`hub.sock`).
- **Persistent Scheduler (`sidecars/hub/cron.mjs`)**: Supports 5-field `cron` expressions (with IANA timezones), one-shot ISO timestamps (`once`), and wildcard `event` triggers (`*`). Both `cron` and `once` default to `catchUp: true` (coalescing missed cron windows into a single catch-up run on wake/boot; `catchUp: false` opts out), with bounded wake-retry backoff on transient delivery failures. Actions can wake an existing conversation (`wake_agent`), spawn a new session (`new_conversation`), or send a macOS notification (`notify_user`).
- **Agent Registry & 3-Tier Org Hierarchy**:
  - Agents self-register and heartbeat with `agentType`, `reportsTo`, `homeDir`, `capabilities`, `tags`, `subscriptions`, `workspace`, `projectId`, and `discoverable`.
  - **Durable Agent Home Folders (`homeDir`)**: `chief-of-staff` and `long-running` agents automatically receive a lean persistent directory at `~/.gemini/antigravity/personal-hub/agents/<name>/` (recurring workers may opt in; one-off workers stay folderless). See `skills/agent-home/SKILL.md` for the canonical layout (`mandate.md`, `rules.md`, `state.json`, `notes.md`/`docs/`, optional `scripts/`, `handoff.md`) and strict No-Data Rule.
  - Enforces a **3-tier maximum hierarchy**: `chief-of-staff` → `long-running` → `worker`:
    - `chief-of-staff` must be top-level (`reportsTo` empty).
    - `long-running` agents may only report to `chief-of-staff` (or be top-level).
    - `worker` agents may report to `chief-of-staff` or a `long-running` agent (never another `worker`).
  - **Peer Learning & Upward Reporting**: Agents at any tier are encouraged to message peers (`hub_send_to_agent`) or emit `learning.*` events to share discoveries and reusable patterns, while task completions and blockers report strictly upward along the 3-tier chain.
  - **External Communications Gate**: Read-only external access is allowed, while all outbound/write external actions (GitHub pushes/PRs, emails, external posts, third-party writes) must be prepared locally and routed through `chief-of-staff` for user approval or execution.
  - **Linked Handoff Chain & Atomic Cutover (`hub_handoff_agent`)**: Tracks `generation`, `previousConversationId`, and `handoffHistory` across session rotations, migrating matching schedules atomically after a confirmed takeover ACK (`kind: "handoff"`) and supporting read-only historical queries (`kind: "query"`).
  - Discovery (`hub_discover_agents`) enriches every agent with `effectiveStatus` and `directReports`, and supports filtering by `agentType`, `reportsTo`, `capability`, `workspace`, `projectId`, `tag`, `status`, `subscription`, `includeHidden`, and free-text `query`.
- **Notifications, Pub/Sub & Agent Messaging**:
  - `hub_send_to_agent`: Wakes and messages agents by name or `conversationId` with structured `kind` labels (`direct`, `report`, `delegation`, `onboarding`, `handoff`, `query`).
  - `hub_emit_event`: Publishes dot-separated topics to wake subscribed agents and fire matching event schedules.
  - `hub_notify_user` & `hub_inbox`: Sends macOS Notification Center banners and tracks inbox history.
- **Aux-Pane Web UI**: Dashboard for managing registered agents (with hierarchy badges and quick-filter pills), schedules, notifications, and event emission (`sidecar://personal-hub/hub/`).
- **Zero-Dependency MCP Server (`mcp/server.mjs`)**: Exposes `personal_hub_mcp` tools with automatic `ANTIGRAVITY_CONVERSATION_ID` / `ANTIGRAVITY_PROJECT_ID` detection and offline state fallback for read queries.

## MCP Tools (`personal_hub_mcp`)

| Tool | Purpose |
| :--- | :--- |
| `hub_status` | Sidecar health, uptime, timezone, and entity counts |
| `hub_register_agent` | Register or refresh agent heartbeat, capabilities, and reporting link |
| `hub_handoff_agent` | Atomically cut over agent to a new session, update `handoffHistory`, and migrate schedules |
| `hub_unregister_agent` | Remove an agent by name or `conversationId` |
| `hub_discover_agents` | Search and filter registered agents with `directReports` enrichment |
| `hub_send_to_agent` | Wake and message an agent (`direct`, `report`, `delegation`, `onboarding`, `handoff`, `query`) |
| `hub_notify_user` | Send a macOS Notification Center banner and log to inbox |
| `hub_emit_event` | Publish a topic to wake matching subscribers and event schedules |
| `hub_schedule_create` | Create a persistent `cron`, `once`, or `event` schedule |
| `hub_schedule_list` | List all schedules with next run time and status |
| `hub_schedule_manage` | `enable`, `disable`, `run_now`, or `delete` a schedule |
| `hub_inbox` | Read recent notifications, events, and agent messages |

## Bundled Skills

- **`personal-hub`** (`skills/personal-hub/SKILL.md`): Core workflows for agent registration, peer discovery, persistent scheduling, and pub/sub events.
- **`chief-of-staff`** (`skills/chief-of-staff/SKILL.md`): Top-tier coordinator manual — 3-tier org management, durable `homeDir`, team onboarding, External Communications Gate, and test-before-reload governance.
- **`long-running-agent`** (`skills/long-running-agent/SKILL.md`): Operating manual for long-running domain owners — self-registration, worker delegation, same-session scheduling, mandatory upward reporting, and proactive self-rotation.
- **`agent-home`** (`skills/agent-home/SKILL.md`): Canonical specification and operating guide for durable per-agent `homeDir` folders (layout, tier rules, and strict No-Data Rule).
- **`handoff`** (`skills/handoff/SKILL.md`): 3-phase confirmed takeover protocol, `hub_handoff_agent` linked history, zero-dangling-resource cleanup, and previous-stretch queries.

## Testing & Safe Reload

**Always pass isolated tests before reloading the live sidecar daemon.**

### 1. Zero-Dependency Isolated Test Suite

Run the built-in test harness (uses a temporary `PERSONAL_HUB_DATA_DIR`, mocked `sidecar_sdk`, and mocked `ANTIGRAVITY_AGENTAPI_EXE`, leaving `~/.gemini/antigravity/personal-hub/` untouched):

```bash
npm test
# or directly:
node scripts/test-isolated.mjs
```

This verifies syntax across all JS/MJS files, MCP `tools/list` schemas, `ANTIGRAVITY_CONVERSATION_ID` / `ANTIGRAVITY_PROJECT_ID` auto-population, `homeDir` defaults and containment, 3-tier hierarchy validation, discovery filters, `sendToAgent` kinds, schedule CRUD, graceful `reload`, and MCP `offlineFallback`.

### 2. Isolated Antigravity Instance / Sidecar Testing

- **Sidecar + MCP isolation**: Set `PERSONAL_HUB_DATA_DIR=/tmp/personal-hub-dev` when launching `sidecars/hub/main.mjs` or `mcp/server.mjs` so `state.json`, `hub.sock`, and `agents/` never collide with your live hub.
- **Dedicated `language_server` environment (macOS)**: Antigravity's `language_server` binary supports isolated root directories and random ports so plugins/sidecars can be tested without touching `~/.gemini`:
  ```bash
  /Applications/Antigravity.app/Contents/Resources/bin/language_server \
    -gemini_dir=/tmp/agy-test-gemini \
    -app_data_dir=antigravity \
    -config_dir=config \
    -standalone=true \
    -http_server_port=0 \
    -https_server_port=0 \
    -lsp_port=0
  ```
- **Session profiles & plugin validation**: `agentapi new-conversation --profile=<profile>` isolates conversation profiles, and `agy plugin validate --strict .` validates `plugin.json` and component discovery when the `agy` CLI is installed.
- **Reloading the live sidecar**: Only after isolated tests pass, send `{ "op": "reload" }` over `~/.gemini/antigravity/personal-hub/hub.sock` (`/rpc`) so the sidecar flushes `state.json` and exits `0` for Antigravity's supervisor (`"restart_policy": "always"`) to restart cleanly.

## Installation

1. Clone this repository into your Antigravity plugins directory:

   ```bash
   git clone <repo-url> ~/.gemini/config/plugins/personal-hub
   ```

2. Ensure the `personal-hub` plugin is enabled in Antigravity Customizations (`customization://personal-hub`).

## Requirements

- macOS (for native Notification Center banners via `osascript`)
- Node.js (provided by Antigravity `agy-node` / `node` runtime)
- Antigravity `agentapi` CLI (for waking or spawning agent conversations)
