---
name: handoff
description: >-
  Transfer a session's owned resources, context, artifacts, Personal Hub agent
  registration, persistent schedules, and reporting chain cleanly to a new
  standalone session via a 3-phase confirmed takeover protocol, atomic
  hub_handoff_agent cutover, linked handoffHistory chain, and zero dangling
  resource cleanup.
---

# Session Handoff (`/handoff`)

Use this runbook to transfer ownership from the current session (`oldConversationId`)
to a **new standalone session** (`newConversationId`) with **zero lost state**,
**zero dangling processes/locks**, and **confirmed readiness before cutover**.

---

## Phase 1 — Full Resource Audit & Prepare (Old Session)

Before cutting over, audit **every owned resource** so nothing is left dangling:

1. **Identity, Reporting Chain & `homeDir`**:
   - Capture current `conversationId` (from `<user_information>` or `$ANTIGRAVITY_CONVERSATION_ID`).
   - Check registered Hub entry (`hub_discover_agents`), including `name`, `agentType`, `reportsTo`, `homeDir`, `generation`, and `previousConversationId`.
   - If this session has a `homeDir`, follow **`agent-home`** (`~/.gemini/config/plugins/personal-hub/skills/agent-home/SKILL.md`) to flush `mandate.md`, `rules.md`, `state.json`, `notes.md` (or `docs/`), optional `scripts/`, and `handoff.md` (keeping all data/outputs in workspace project directories).
2. **Running Processes, Servers, Watchers, Ports & Locks**:
   - Inventory every background process, daemon, dev server, file watcher, listening port, and temp lock/file owned by this session.
   - Record PIDs, ports, commands, and cleanup commands in `handoff.md`, and decide per item:
     - **Stop cleanly before cutover** (default for ephemeral watchers, dev servers, and background workers so the new session starts fresh with no port/lock conflicts), **or**
     - **Explicitly transfer ownership** (for persistent host-managed services).
3. **Personal Hub Schedules**:
   - Call `hub_schedule_list` and list all schedules matching `conversationId` or `targetAgent` (note: `hub_handoff_agent` migrates these atomically in Phase 3).
4. **Active Workers / Open Delegations**:
   - Note any in-flight worker tasks in `handoff.md`; once the slug rebinds in Phase 3, future `hub_send_to_agent` reports to `<agent-name>` route automatically to `newConversationId`.
5. **Spawn Replacement Standalone Session**:
   - Launch via `agentapi new-conversation` (never `invoke_subagent`) and capture the returned `newConversationId`:

```bash
agentapi new-conversation \
  --model=flash \
  --title="<Clear Session Title>" \
  "<Structured Handoff Brief — see template below>"
```

### Handoff Brief Template

```markdown
[Session Handoff from <agent-name-or-id> (<old-conversation-id>)]

You are taking over as the standalone session for: **<Role / Domain Name>**.
Read `~/.gemini/config/plugins/personal-hub/skills/agent-home/SKILL.md` (and `long-running-agent/SKILL.md` or `chief-of-staff/SKILL.md` if applicable).

## 1. Identity & Chain of Command
- Retiring session ID (`oldConversationId`): `<old-conversation-id>`
- Registered Hub name: `<agent-name>` (type: `<chief-of-staff | long-running | worker>`)
- Durable Home Folder (`homeDir`): `<homeDir path>` (or `"None"` for stateless workers)
- Reports to: `<manager-name>` (`<manager-conversation-id>`)
- Workspace: `<workspace-path>`

## 2. Owned Resources & Processes
- Primary continuity source (`homeDir`): see `agent-home` (`<homeDir>/` files including `handoff.md`)
- Workspace files/dirs: <exact paths>
- Background processes / servers / ports / locks: <PIDs, ports, and stop-or-transfer disposition>
- Active Personal Hub schedules (auto-migrated on Phase 3 cutover): <schedule names/IDs or "None">
- Open worker delegations / pending items: <list or "None">

## 3. Readiness Verification & ACK (Do Immediately — Phase 2)
1. Read your `homeDir` files per `agent-home` (`mandate.md`, `rules.md`, `state.json`, `notes.md`/`docs/`, `handoff.md`, if `homeDir` is set).
2. Verify access to workspace paths, required CLI tools/scripts, and any port/process assumptions.
3. **Do NOT call `hub_register_agent` or start conflicting servers yet** — wait for `[handoff-complete]` from the old session.
4. Reply directly to the retiring session via `hub_send_to_agent`:
   - `target`: `"<old-conversation-id>"`
   - `from`: `"<agent-name>-incoming"`
   - `kind`: `"handoff"`
   - `title`: `"[handoff-ack] READY"` (or `"[handoff-ack] BLOCKED"` with exact blockers)
   - `message`: confirm files read, checks passed, and readiness to take over.
```

---

## Phase 2 — Readiness Verification & Takeover ACK (New → Old)

- Wait for the new session (`newConversationId`) to reply via `hub_send_to_agent` (`kind: "handoff"`, `title: "[handoff-ack] READY"`).
- **Abort rule**: If the new session reports `[handoff-ack] BLOCKED` or fails to confirm readiness:
  - The old session **retains ownership**.
  - Do **NOT** call `hub_handoff_agent`.
  - Do **NOT** stop or orphan active services.
  - Escalate to your `reportsTo` manager (`chief-of-staff`) or the user with the blocker details.

---

## Phase 3 — Atomic Cutover, Resource Cleanup & Archival Standby (Old Session)

Once `[handoff-ack] READY` is received from `newConversationId`:

1. **Zero-Dangling-Resource Cleanup**:
   - Stop every ephemeral background process, dev server, file watcher, and temp lock owned by the old session, and verify no dangling processes or bound ports remain.
2. **Atomic Hub Cutover (`hub_handoff_agent`)**:
   - Call `hub_handoff_agent` to atomically rebind the slug, append this stretch to the `handoffHistory` linked list, and migrate all matching schedules:

```json
{
  "name": "<agent-name>",
  "oldConversationId": "<old-conversation-id>",
  "newConversationId": "<new-conversation-id>",
  "reason": "context-rotation",
  "summary": "<1-2 sentence summary of work completed in this stretch>",
  "migrateSchedules": true
}
```

3. **Notify New Session & Report Upward**:
   - Send `[handoff-complete]` (`kind: "handoff"`) to `newConversationId` via `hub_send_to_agent` confirming cutover is live, schedules migrated, and ephemeral ports/processes cleared so it may call `hub_register_agent` (`status: "online"`) and resume work/services.
   - Report the completed handoff upward to your manager (`reportsTo`, e.g. `chief-of-staff`) via `hub_send_to_agent` (`kind: "report"`), including `oldConversationId → newConversationId`, new `generation`, migrated schedules, and cleanup confirmation.
   - Include `[Personal Hub](sidecar://personal-hub/hub/)` when reporting to the user.
4. **Enter Read-Only Archival Standby**:
   - Take **no new tasks** in the old session.
   - Remain available on standby to answer read-only historical `kind: "query"` messages from successor sessions.

---

## Querying a Previous Stretch (`kind: "query"`)

Every handoff is recorded in Personal Hub as an ordered linked list (`previousConversationId` + `handoffHistory` array of `{ generation, conversationId, startedAt, handedOffAt, handedOffTo, reason, summary }`):

1. Inspect your agent's history via `hub_discover_agents({ query: "<your-agent-name>" })` (or check `previousConversationId` / `handoffHistory` in the Personal Hub UI).
2. To ask an earlier stretch for nuance, rationale, or debugging context not captured in `notes.md`:
   - Call `hub_send_to_agent` with:
     - `target`: `"<historical-conversation-id>"`
     - `from`: `"<your-agent-name>"`
     - `kind`: `"query"`
     - `title`: `"Query Gen <N>: <short topic>"`
     - `message`: clear, specific question about what happened in that stretch.
