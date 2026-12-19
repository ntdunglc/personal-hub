# Personal Hub — Antigravity Runtime Bindings

Follow these Antigravity-specific rules alongside the portable `personal-hub`, `chief-of-staff`, `team-lead`, `agent-home`, and `handoff` skills:

## 1. UI Panel & Sidebar Access
- Personal Hub is accessible directly from Antigravity's **left sidebar** (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`) as well as the Aux Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`).
- **Do NOT emit `[Personal Hub](sidecar://personal-hub/hub/)` on routine replies** (creating/updating schedules, registrations, spawns, handoffs, or status reports), because Antigravity automatically opens the Aux Pane whenever a `sidecar://` link appears in chat.
- Only include `[Personal Hub](sidecar://personal-hub/hub/)` when the user explicitly asks to open Personal Hub in the side panel.

## 2. Same-Session Scheduling
- When asked to schedule a recurring, delayed, or event-driven task for the current session, **use Personal Hub via `hub_exec` (`hub.schedules.create(...)`)** with:
  - `action: "wake_agent"`
  - `conversationId` from `<user_information>` (or registered `targetAgent`)
  - `fallbackNewConversation: false` (unless the user explicitly asks to spawn a new conversation)
- **Do NOT create standalone Antigravity new-session schedule sidecars** unless the user explicitly asks for an independent new-conversation automation.

## 3. Standalone Session Spawning & Stack vs. Heap Allocation (`hub.sessions.spawn` vs. `invoke_subagent`)
- **Heap (`hub.sessions.spawn` via `hub_exec` — standalone sessions)**: Required for all domain `lead` sessions, standalone `worker` agents, and any persistent agent that may `/handoff` or needs delegated work to outlive the caller (subagents die with their parent and cannot survive `/handoff`). Launches sessions via Antigravity's `antigravity` runtime adapter (`ConversationService/CreateConversation` so spawned sessions appear in the default Conversations sidebar, with `agentapi` CLI fallback when `profile` is specified or `ConversationService` is unavailable, or a named `runtime` adapter when specified) so every standalone session has a real conversation UUID and is auditable in Personal Hub.
  - **Registry Principle**: Personal Hub's registry is for **durable agent communication** (discoverability, Inbox threads, persistent schedules, `/handoff`). Isolated ephemeral standalone child sessions spawned by a `lead` or focused `worker` via `hub.sessions.spawn` do **not** need to be registered (omit `registerAs`), **but MUST be reported upward** (spawned `sessionId` + purpose via `hub.agents.send`) whenever created, and archived via `hub.sessions.archive({ sessionId })` when done. (`hub.agents.send` always wakes the target; skip unnecessary "ack" replies to avoid noise.)
  - If a longer-lived helper is registered (`worker -> worker`, allowed up to max depth `4`), auto-archive it via `hub.agents.unregister(name, { archive: true })` when retired.
- **Stack (`invoke_subagent`)**: Permitted inside dedicated/focused `worker` tasks when short-lived, turn- or task-scoped help (e.g. `browser`, `image-generator`, quick `research`, or scoped helpers) helps the worker move faster and does not need to outlive the worker or `/handoff`. Persistent agents that may `/handoff` (`chief-of-staff`, domain `lead`s) MUST NOT use `invoke_subagent` for delegated work — always spawn standalone sessions via `hub.sessions.spawn` instead.
- Focused `worker` sessions may also act as a `/swarm` coordinator when the user explicitly requests parallel multi-slice swarm execution.

## 4. Antigravity Environment & Data Directory
- `PERSONAL_HUB_DATA_DIR` defaults to `~/.gemini/antigravity/personal-hub`, so durable `homeDir` folders default to `~/.gemini/antigravity/personal-hub/agents/<name>/`.
- `personal-hub_personal_hub_mcp` (`personal_hub_mcp`) runs in **Code Mode** by default (exposing the single `hub_exec` MCP tool; set `PERSONAL_HUB_MCP_MODE=hybrid` only if legacy individual `hub_*` tools are explicitly needed). It automatically reads `ANTIGRAVITY_CONVERSATION_ID` (mapped to `env.conversationId` and auto-filled on `hub.agents.register`) and `ANTIGRAVITY_PROJECT_ID` (mapped to `env.projectId` and auto-filled on `hub.agents.register` and `hub.sessions.spawn`).
