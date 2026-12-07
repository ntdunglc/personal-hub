# Personal Hub — Antigravity Runtime Bindings

Follow these Antigravity-specific rules alongside the portable `personal-hub`, `chief-of-staff`, `team-lead`, `agent-home`, and `handoff` skills:

## 1. UI Panel Shortcut
- Always include `[Personal Hub](sidecar://personal-hub/hub/)` in your reply whenever creating, updating, or auditing Personal Hub schedules, agent registrations, spawns, or handoffs so the user can open the Aux-Pane dashboard in one click.

## 2. Same-Session Scheduling
- When asked to schedule a recurring, delayed, or event-driven task for the current session, **use Personal Hub (`hub_schedule_create`)** with:
  - `action: "wake_agent"`
  - `conversationId` from `<user_information>` (or registered `targetAgent`)
  - `fallbackNewConversation: false` (unless the user explicitly asks to spawn a new conversation)
- **Do NOT create standalone Antigravity new-session schedule sidecars** unless the user explicitly asks for an independent new-conversation automation.

## 3. Standalone Session Spawning & Ephemeral Child Sessions (No `invoke_subagent`)
- Never use `invoke_subagent` for domain `lead` sessions or standalone `worker` agents.
- Always launch standalone sessions via **`hub_spawn_session`** (which invokes Antigravity's `antigravity` runtime adapter / `agentapi` under the hood, or a named `runtime` adapter when specified) instead of `invoke_subagent`, so every spawned session has a real conversation UUID and is auditable in Personal Hub.
- **Registry Principle**: Personal Hub's registry is for **durable agent communication** (discoverability, Inbox threads, persistent schedules, `/handoff`). Isolated ephemeral child sessions spawned by a `lead` or focused `worker` via `hub_spawn_session` do **not** need to be registered (omit `registerAs`), **but MUST be reported upward** (spawned `sessionId` + purpose via `hub_send_to_agent`) whenever created, and archived via `hub_archive_session({ sessionId })` when done. (`hub_send_to_agent` always wakes the target; skip unnecessary "ack" replies to avoid noise.)
- Focused `worker` sessions may spawn ephemeral helper sessions via `hub_spawn_session` (or act as a `/swarm` coordinator when the user explicitly requests parallel multi-slice swarm execution). If a longer-lived helper is registered (`worker -> worker`, allowed up to max depth `4`), auto-archive it via `hub_unregister_agent({ name, archive: true })` when retired.

## 4. Antigravity Environment & Data Directory
- `PERSONAL_HUB_DATA_DIR` defaults to `~/.gemini/antigravity/personal-hub`, so durable `homeDir` folders default to `~/.gemini/antigravity/personal-hub/agents/<name>/`.
- `personal-hub_personal_hub_mcp` (`personal_hub_mcp`) automatically reads `ANTIGRAVITY_CONVERSATION_ID` (mapped to `conversationId` / `sessionId`) and `ANTIGRAVITY_PROJECT_ID` (mapped to `projectId`) when omitted on `hub_register_agent`.
