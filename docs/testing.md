# Personal Hub Testing & Verification Guide

This guide covers automated isolated verification, live standalone browser testing, UX and agent behavioral quality checks, isolated host sidecar testing, and safe live reload procedures.

---

## 1. Automated Isolated E2E Suite (`npm test`)

Run the zero-dependency harness against a temporary `PERSONAL_HUB_DATA_DIR` (leaves live Hub state untouched):

```bash
npm test
# or directly:
node scripts/test-isolated.mjs
```

What `scripts/test-isolated.mjs` verifies:
- **Syntax**: `node --check` across all 23 `.mjs` / `.js` files in `core/`, `adapters/`, `mcp/`, `ui/`, `plugins/antigravity/`, and `scripts/`.
- **All 18 MCP Tools & Schemas**: Verifies `hub_status`, `hub_register_agent`, `hub_spawn_session`, `hub_handoff_agent`, `hub_unregister_agent`, `hub_archive_session`, `hub_rename_session`, `hub_discover_agents`, `hub_send_to_agent`, `hub_notify_user`, `hub_emit_event`, `hub_schedule_create`, `hub_schedule_list`, `hub_schedule_manage`, `hub_inbox`, `hub_memory_search`, `hub_peers`, and `hub_send_file` (including `sessionId` / `conversationId` and `newSessionId` / `newConversationId` aliases).
- **Standalone Daemon (`core/daemon.mjs`)**: Zero-`sidecar_sdk` execution with both `noop` and `command` adapters (verifying shell-injection immunity, `registerAs`, missed-once `catchUp`, cron wake-retry backoff, and localhost `127.0.0.1` HTTP UI/API routes).
- **Encapsulated Plugin & Symlink Resolution (`plugins/antigravity/`)**: Invokes `plugins/antigravity/sidecars/hub/main.mjs` both directly and through a symlinked plugin directory, confirming `/preload.js` head injection, `/styles.css`, `/app.js`, `/api/*`, `mcp/server.mjs` shim resolution, and `skills/` symlink traversal.
- **Registry, Lineage, Lifecycle, Federation & Security**: Team depth validation (`chief-of-staff` → `lead` → `worker` → `helper-worker`, max depth `4` + cycle checks), fallback `projectId` inference + startup backfill, $O(N)$ `directReports` map across 200+ agents, always-waking `hub_send_to_agent` & multicast `targets`, multi-runtime adapter routing (`PERSONAL_HUB_RUNTIME_<NAME>_*` + `availableRuntimes`), auto-deleting completed `once` schedules (`deleteOnComplete`), cascade schedule cleanup on `unregisterAgent`/`archiveSession`, `expiresAt`/`endAt` finite-cron auto-expiry, two-hub federation (6-digit PIN mutual pairing, 15s peer discovery TTL cache + in-flight coalescing + `fresh`/`ping` invalidation, separated unauth vs. authenticated read/write rate-limit buckets, and 20 MB streaming SHA-256 file transfers), legacy `state.json` migration, `homeDir` containment & normalization, linked `handoffHistory` cutovers, offline state fallback, macOS 104-byte socket path guard, UI visibility-pause & status-pill CSS guards, and programmatic zero-host-string portability assertions across `skills/` and `ui/`.

---

## 2b. Zero-Quota Real-CLI Interop Testing (`@copilotkit/aimock`)

Personal Hub includes an opt-in zero-quota interop harness backed by **`@copilotkit/aimock`** (MIT, zero runtime dependencies, invoked via `npx -y @copilotkit/aimock` while keeping `npm test` 100% offline & zero-dependency on Node `>= 22.5`):

```bash
# Start a standalone local mock LLM server (prints copy-paste env/config for Claude Code, Codex, Pi & agy):
npm run mock-llm -- --port 4123

# Run automated real-CLI MCP + --adapter=command interop checks against installed CLIs:
npm run test:cli-interop
npm run test:cli-interop -- --only claude,codex,pi --tools-dir /path/to/cli-tools
```

Each detected CLI is tested in an isolated temp directory for:
- **Direction A (MCP & Schemas)**: Verifies all 18 MCP tools (including `anyOf`, `properties: {}`, and tool `annotations`) appear in `/__aimock/journal` and complete a real 2-turn `hub_status` + `hub_register_agent` roundtrip.
- **Direction B (`--adapter=command`)**: Spawns a real CLI session through `core/daemon.mjs --adapter=command`, extracts its native JSON/JSONL session/thread ID, and verifies wake/resume via `hub_send_to_agent`.

---

## 2. Live Standalone Browser UI Verification

Launch a throwaway standalone daemon with an HTTP dashboard strictly bound to `127.0.0.1`:

```bash
rm -rf /tmp/personal-hub-standalone
PERSONAL_HUB_DATA_DIR=/tmp/personal-hub-standalone PERSONAL_HUB_ADAPTER=noop node core/daemon.mjs --http-port=3777
```

Open `http://127.0.0.1:3777` in a browser.

> [!IMPORTANT]
> **macOS 104-Byte Unix Domain Socket Path Limit**: On macOS (`darwin`), `sockaddr_un.sun_path` is capped at **104 bytes** (103 usable characters for `hub.sock`). Always use a short path such as `/tmp/personal-hub-standalone` for `PERSONAL_HUB_DATA_DIR` during standalone test runs. `core/hub.mjs` fails fast with an actionable error if `hub.sock` reaches `>= 104` bytes on macOS.

### Interactive Browser Checklist
- **Console & network cleanliness**: Zero console errors and zero `404` requests (standalone mode must **not** request `/preload.js`).
- **Form cancellation & Enter submit**: Opening modals (`+ Register`, `+ New Schedule`, `✉ New Message`, `🔔 Notify Test`, `⚡ Emit Event`) and clicking `Cancel` or `✕` (or pressing `Esc`) closes cleanly even when required fields are empty, while pressing `Enter` inside a text input validates and submits the modal form.
- **Agent registration & Quick-Switch**: Registering an agent updates the Quick-Switch table and Agents card list immediately.
- **Email-style Threaded Inbox, Markdown & Decision Cards**: Inbox opens as the default primary tab (`?v=37`, bump `?v=N` on UI changes) grouping related messages into chronological threads (`threadId` / `inReplyTo`, collapsing middle read messages on >3-message threads); sending an agent message renders clean Markdown (headings, lists, tables, fenced code, safe links — never raw HTML), multi-item `hub_notify_user` prompts render up to 3 toggleable suggestions + custom input per item with single-click batch reply (`POST /api/notifications/reply`), inline quick-reply stays in-thread, background 8s polling pauses while `document.hidden` is true, and operational events/schedules/spawns appear under **Logs & Events**.
- **Store / Runtime Inspector**: Store tab displays `Storage: sqlite (.../state.db)` and `Adapter: noop` alongside your temporary `Data Dir` and `IPC Socket`.
- **Responsive layout**: Verify narrow sidebar/mobile layout (`~320px`) stacks cleanly without horizontal overflow, and desktop width (`>= 760px`) renders the side-by-side Inbox list + Reader split.

### Clean Shutdown
Stop the test daemon (`Ctrl+C`) and clean up the temporary state folder so zero processes or socket files remain:

```bash
rm -rf /tmp/personal-hub-standalone
```

---

## 3. Quality & Behavioral Verification

Beyond automated assertions, periodically audit real-world visual UX and multi-agent protocol quality:

### Visual & UX Quality
- **Scannability**: Agent status badges (`online`, `idle`, `busy`, `stale`, `offline`), `Gen N` handoff indicators, and schedule statuses are legible at a glance.
- **Role clarity**: Team roles (`chief-of-staff` · `lead` · `worker`), reporting links, and `directReports` counts stand out clearly in Quick-Switch and agent cards.
- **Inbox ergonomics**: Inbox groups conversations cleanly into threads without losing individual replies, keeps operational events separated into Logs & Events, renders Markdown crisply, preserves multi-item suggestion drafts across 8s background polls, and supports frictionless batch + inline thread replies.
- **Theme spacing & contrast**: Text contrast, borders, focus rings, and padding hold up comfortably in both **dark** and **light** color schemes across standalone browsers and host Aux-Pane views.
- **Responsive ergonomics & modal flow**: Clean transitions between `~320–390px` narrow panes and `1280px+` wide viewports; dialogs dismiss effortlessly with `Cancel`, `✕`, or `Esc`.

### Agent Behavior & Protocol Quality
- **Skill portability**: Skills in `skills/` read unambiguously to a fresh session on any MCP host (Claude Code, Codex, Gemini CLI, OpenCode, or Antigravity) with zero host-specific assumptions.
- **3-phase `/handoff` discipline**: Live rotations complete `[handoff-ack] READY` before cutover, preserve historical stretch queryability (`handoffHistory` + `kind: "query"`), migrate active schedules atomically, and leave **zero dangling processes, listening ports, temp locks, or orphaned schedules**.
- **Upward reporting discipline**: Completion and blocker reports sent to `chief-of-staff` stay concise, executive-ready, and low-noise (while peer-to-peer learning messages stay collaborative).
- **Lean `homeDir` hygiene**: Every persistent agent's `homeDir` adheres strictly to the canonical layout (`mandate.md`, `rules.md`, `state.json`, `notes.md`/`docs/`, optional `scripts/`, `handoff.md`) with zero datasets, media, caches, or bulky artifacts inside `homeDir`.
- **External Communications Gate**: Read-only web/API research remains unrestricted, while outbound writes (git pushes, PRs, emails, external posts, third-party API mutations) prepare locally and route through `chief-of-staff` for user approval.

---

## 4. Isolated Antigravity Instance / Sidecar Testing

- **Sidecar + MCP isolation**: Override `PERSONAL_HUB_DATA_DIR=/tmp/ph-agy-test` (keep it short!) when testing `plugins/antigravity/sidecars/hub/main.mjs` or `mcp/server.mjs` so live Hub state is untouched.
- **Dedicated `language_server` environment (macOS)**:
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
- **Profiles & plugin validation**: Use `agentapi new-conversation --profile=<profile>` for isolated sessions, and run `agy plugin validate --strict plugins/antigravity` when the CLI is available.

---

## 5. Test-Before-Reload & Pre-Push Checklist

Always complete this sequence **in order** before reloading a live daemon or proposing a push:

1. **Automated suite**: `npm test` prints `[test-isolated] ALL_ISOLATED_E2E_CHECKS_PASSED`.
2. **PII / secret / UUID hygiene**:
   ```bash
   grep -rnEi "(<local-username>|<home-prefix>|<personal-project-terms>|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})" . --exclude-dir=.git --exclude-dir=node_modules
   ```
   Confirm `ZERO_MATCHES` across code, docs, skills, UI, and tests (tests must generate IDs via `randomUUID()`).
3. **Graceful live reload** (after committing or finalizing tested edits): send `{ "op": "reload" }` to `/rpc` over your live `hub.sock` so state flushes atomically and exits `0` for supervisor restart.
4. **Post-boot verification**: Confirm `bootId` rotated on `/health` / `hub_status`, wait past the 3s initial scheduler tick, and verify `agents`, `activeSchedules`, and `unreadNotifications` show zero regressions.
