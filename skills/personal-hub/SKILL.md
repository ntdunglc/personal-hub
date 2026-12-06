---
name: personal-hub
description: Use the always-on Personal Hub daemon and MCP server (personal_hub_mcp) to schedule persistent cron/one-shot/event wake-ups that survive restarts, spawn standalone agent sessions, send OS or agent-to-agent notifications, and register/discover persistent agents.
---

# Personal Hub

Personal Hub is a runtime-agnostic always-on daemon + MCP server (`personal_hub_mcp`) that persists state across restarts in `<DATA_DIR>/state.json` (defaulting to `~/.personal-hub` or your host's configured `PERSONAL_HUB_DATA_DIR`).

## Core Workflows

### 1. Self-Register Agents, Team Hierarchy & Discover Peers
- Call `hub_register_agent` to register or heartbeat any agent (`chief-of-staff`, `long-running`, or `worker`):
  - `name` (required): short unique slug (e.g. `"chief-of-staff"`, `"personal-hub-maintainer"`).
  - `sessionId` / `conversationId`: your current session ID (auto-populated from host environment when omitted).
  - `agentType`: `"chief-of-staff"`, `"long-running"` (default), or `"worker"` (preserved on heartbeat updates).
  - `reportsTo`: registered name, `sessionId`, or `conversationId` of your manager (preserved on heartbeat updates). Enforces a **3-tier max hierarchy** (`chief-of-staff` → `long-running` → `worker`): `chief-of-staff` must be top-level (no `reportsTo`); `long-running` may only report to `chief-of-staff` (or be top-level); `worker` may report to `chief-of-staff` or `long-running` (never another `worker`).
  - `capabilities`: concrete tasks/skills peers can delegate to you (e.g. `["code-review", "deploy", "research"]`).
  - `projectId`: project identifier for project-scoped discovery (auto-populated from host environment if omitted).
  - `discoverable`: boolean (default `true`) to opt in/out of default peer discovery.
  - `homeDir`: durable per-agent home folder (see the **`agent-home`** skill at `../agent-home/SKILL.md`; auto-defaulted to `<DATA_DIR>/agents/<name>/` for `chief-of-staff` and `long-running` agents, opt-in for recurring `worker`s, empty for one-off `worker`s).
  - Also supports `role`, `description`, `tags`, `subscriptions` (event topic wildcards like `["build.failed", "deploy.*"]`), `workspace`, `status` (`online`, `idle`, `busy`, `offline`), `ttlMinutes`, and `metadata`.
- Call `hub_register_agent` periodically with `{ name, status }` to refresh your heartbeat without overwriting existing fields.
- Call `hub_discover_agents` to discover peers and team structure. Every returned agent is enriched with `effectiveStatus`, `sessionId`, and `directReports` (names of agents reporting to it). Supports filters:
  - `agentType` (`"chief-of-staff"`, `"long-running"`, `"worker"`)
  - `reportsTo` (matches manager's registered `name`, slug, or `sessionId`/`conversationId`)
  - `capability` (case-insensitive substring or exact match in `capabilities`)
  - `workspace` (exact or normalized path match)
  - `projectId` (exact project ID match)
  - `tag`, `status`, `subscription`, `query` (searches name, `agentType`, `reportsTo`, role, description, `capabilities`, tags, subscriptions, workspace, projectId, and `previousConversationId`)
  - `includeHidden` (default `false`; excludes agents with `discoverable: false` unless `true`)
- Call `hub_spawn_session` to launch a new standalone agent session via the active runtime adapter (optionally pre-registering it via `registerAs`).
- Call `hub_handoff_agent` during a `/handoff` cutover to atomically rebind a registered slug to `newSessionId` / `newConversationId`, append the retiring stretch to `previousConversationId` / `handoffHistory` (`generation` incremented), and migrate matching schedules.
- Call `hub_send_to_agent` with `target` (agent name, `sessionId`, or `conversationId`) and `message` to wake and message any peer, manager, or historical stretch directly:
  - Set `kind` to `"direct"` (default), `"report"` (upward status/results to your manager), `"delegation"` (task handoff), `"onboarding"`, `"handoff"` (takeover ACK/cutover), or `"query"` (ask a previous stretch in `handoffHistory` for historical context). The envelope and inbox record are labeled with `kind`, and `topic` defaults to `agent.<kind>` unless overridden.

### 2. Persistent Scheduling (Survives Restarts & Reboots)
- Use `hub_schedule_create` whenever a task needs a schedule that survives restarts or reboots (`catchUp: true` by default for both `cron` and `once`, coalescing missed cron windows into a single catch-up run on wake/boot; set `catchUp: false` to skip missed windows):
  - **Recurring cron:** `triggerType: "cron"`, `cron: "0 9 * * 1-5"`, `timezone: "America/New_York"`, `catchUp: true`
  - **One-shot date/time:** `triggerType: "once"`, `runAt: "2026-12-24T10:00:00-05:00"`, `catchUp: true`
  - **Event-triggered wake:** `triggerType: "event"`, `eventTopic: "deploy.*"`
- Choose `action`:
  - `"wake_agent"` — wakes an existing registered agent (`targetAgent`) or `sessionId` / `conversationId` via `hub_send_to_agent` / the runtime adapter (with optional `fallbackNewConversation: true`)
  - `"new_conversation"` — spawns a fresh standalone session via the active runtime adapter
  - `"notify_user"` — sends a native user notification (e.g. macOS Notification Center banner on macOS) + Hub Inbox entry

### 3. Notifications & Pub/Sub Events
- Call `hub_notify_user` to send a native user notification (`title`, `subtitle`, `message`, `sound`) and log it in the Hub Inbox.
- Call `hub_emit_event` with a dot-separated `topic` (e.g. `calendar.alert`, `ci.failed`) to broadcast to all subscribed agents, trigger matching event schedules, and optionally alert the user.
- Call `hub_inbox` to read recent notifications, events, spawns, and agent-to-agent messages.

## Bundled Skills

- `personal-hub`: Core workflows for registration, discovery, spawning, scheduling, and pub/sub events.
- `chief-of-staff`: Top-tier coordinator manual (`chief-of-staff` → `long-running` → `worker`).
- `long-running-agent`: Operating manual for long-running domain owners.
- `agent-home`: Canonical specification for durable per-agent `homeDir` folders.
- `handoff`: 3-phase confirmed session rotation, `hub_handoff_agent` linked history, and zero-dangling-resource cleanup.
