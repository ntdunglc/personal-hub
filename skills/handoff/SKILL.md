---
name: handoff
description: >-
  Transfer a session's owned resources, context, artifacts, Personal Hub agent
  registration, persistent schedules, and reporting chain cleanly to a new
  standalone session via a 3-phase confirmed takeover protocol, atomic
  hub.agents.handoff cutover (via hub_exec), linked handoffHistory chain, and
  zero dangling resource cleanup.
---

# Session Handoff (`/handoff`)

Use this runbook to transfer ownership from the current session (`oldSessionId`
/ `oldConversationId`) to a **new standalone session** (`newSessionId` /
`newConversationId`) with **zero lost state**, **zero dangling
processes/locks**, and **confirmed readiness before cutover**. Run all Personal
Hub operations below via `hub_exec`.

---

## Phase 1 — Full Resource Audit & Prepare (Old Session)

Before cutting over, audit **every owned resource** so nothing is left dangling:

1. **Identity, Reporting Chain & `homeDir`**:
   - Capture your current session ID (`sessionId` / `conversationId` from your host context, `env.conversationId`, or `$PERSONAL_HUB_SESSION_ID`).
   - Check your registered Hub entry (`await hub.agents.discover({ query: "<agent-name>" })`), including `name`, `agentType`, `reportsTo`, `homeDir`, `generation`, and `previousConversationId`.
   - If this session has a `homeDir`, follow **`agent-home`** (`../agent-home/SKILL.md`) to flush `mandate.md`, `rules.md`, `state.json`, `notes.md` (or `docs/`), optional `scripts/`, and `handoff.md` (keeping all data/outputs in workspace project directories).
2. **Running Processes, Servers, Watchers, Ports & Locks**:
   - Inventory every background process, daemon, dev server, file watcher, listening port, and temp lock/file owned by this session.
   - Record PIDs, ports, commands, and cleanup commands in `handoff.md`, and decide per item:
     - **Stop cleanly before cutover** (default for ephemeral watchers, dev servers, and background workers so the new session starts fresh with no port/lock conflicts), **or**
     - **Explicitly transfer ownership** (for persistent host-managed services).
3. **Personal Hub Schedules**:
   - Call `await hub.schedules.list()` and list all schedules matching `sessionId` / `conversationId` or `targetAgent` (note: `hub.agents.handoff` migrates these atomically in Phase 3).
4. **Active Workers / Open Delegations**:
   - Note any in-flight worker tasks in `handoff.md`; once the slug rebinds in Phase 3, future `hub.agents.send` reports to `<agent-name>` route automatically to the new session.
5. **Spawn Replacement Standalone Session**:
   - Always launch a standalone session via **`hub.sessions.spawn`** (via `hub_exec`) rather than ephemeral in-turn subagents, and capture the returned `sessionId` (`newSessionId` / `newConversationId`):
   - **Clean sidebar `title` guideline**: Always pass a concise, human-friendly sidebar `title` (for example, `"Daily Digest & Research"` or `"Mobile App Builder"`). Do **not** put `@slug`, `(Gen 2)`, or `— workspace` in the conversation title (if a title needs cleanup later, use `hub.sessions.rename`).

```js
return hub.assert(await hub.sessions.spawn({
  prompt: "<Structured Handoff Brief — see template below>",
  title: "<Clean Human-Friendly Sidebar Title>",
  from: "<agent-name>",
}));
```

### Handoff Brief Template

```markdown
[Session Handoff from <agent-name-or-id> (<old-session-id>)]

You are taking over as the standalone session for: **<Role / Domain Name>**.
Read the `agent-home` skill (and `team-lead` or `chief-of-staff` if applicable).

## 1. Identity & Reporting Line
- Retiring session ID (`oldSessionId`): `<old-session-id>`
- Registered Hub name: `<agent-name>` (type: `<chief-of-staff | lead | worker>`)
- Durable Home Folder (`homeDir`): `<homeDir path>` (or `"None"` for stateless workers)
- Reports to: `<manager-name>` (route by registered slug or discover via `hub.agents.discover`)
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
3. **Do NOT call `hub.agents.register` or start conflicting servers yet** — wait for `[handoff-complete]` from the old session.
4. Reply directly to the retiring session via `hub_exec` (`hub.agents.send`):
   - `target`: `"<old-session-id>"`
   - `from`: `"<agent-name>-incoming"`
   - `kind`: `"handoff"`
   - `title`: `"[handoff-ack] READY"` (or `"[handoff-ack] BLOCKED"` with exact blockers)
   - `message`: confirm files read, checks passed, and readiness to take over.
```

---

## Phase 2 — Readiness Verification & Takeover ACK (New → Old)

- Wait for the new session (`newSessionId`) to reply via `hub.agents.send` (`kind: "handoff"`, `title: "[handoff-ack] READY"`).
- **Abort rule**: If the new session reports `[handoff-ack] BLOCKED` or fails to confirm readiness:
  - The old session **retains ownership**.
  - Do **NOT** call `hub.agents.handoff`.
  - Do **NOT** stop or orphan active services.
  - Escalate to your `reportsTo` manager (`chief-of-staff`) or the user with the blocker details.

---

## Phase 3 — Atomic Cutover, Resource Cleanup & Archival Standby (Old Session)

Once `[handoff-ack] READY` is received from the incoming session:

1. **Zero-Dangling-Resource Cleanup**:
   - Stop every ephemeral background process, dev server, file watcher, and temp lock owned by the old session, and verify no dangling processes or bound ports remain.
2. **Atomic Hub Cutover (`hub.agents.handoff`)**:
   - Call `hub.agents.handoff` via `hub_exec` to atomically rebind the slug, append this stretch to the `handoffHistory` linked list, and migrate all matching schedules:

```js
return hub.assert(await hub.agents.handoff({
  name: "<agent-name>",
  oldSessionId: "<old-session-id>",
  newSessionId: "<new-session-id>",
  reason: "context-rotation",
  summary: "<1-2 sentence summary of work completed in this stretch>",
  migrateSchedules: true,
}));
```

3. **Notify New Session & Report Upward**:
   - Send `[handoff-complete]` (`kind: "handoff"`) to `newSessionId` via `hub.agents.send` confirming cutover is live, schedules migrated, and ephemeral ports/processes cleared so it may call `hub.agents.register({ name, status: "online" })` and resume work/services.
   - Report the completed handoff upward to your manager (`reportsTo`, e.g. `chief-of-staff`) via `hub.agents.send` (`kind: "report"`), including `oldSessionId → newSessionId`, new `generation`, migrated schedules, and cleanup confirmation.
4. **Archive Retired Session & Enter Read-Only Archival Standby**:
   - Take **no new tasks** in the old session.
   - If the active runtime supports session archiving (`capabilities.archiveSession === true`), archive the retired session by explicit `oldSessionId` via `hub.sessions.archive({ sessionId: "<old-session-id>", archived: true })` (never call `hub.agents.unregister` by slug after handoff, as that would remove the active successor!).
   - Remain available in transcript history to answer read-only historical `kind: "query"` messages from successor sessions.

---

## Querying a Previous Stretch (`kind: "query"`)

Every handoff is recorded in Personal Hub as an ordered linked list (`previousConversationId` + `handoffHistory` array of `{ generation, conversationId, startedAt, handedOffAt, handedOffTo, reason, summary }`):

1. Inspect your agent's history via `hub.agents.discover({ query: "<your-agent-name>" })` (or check `previousConversationId` / `handoffHistory` in your Hub UI).
2. To ask an earlier stretch for nuance, rationale, or debugging context not captured in `notes.md`:
   - Call `hub.agents.send` via `hub_exec` with:
     - `target`: `"<historical-session-id>"`
     - `from`: `"<your-agent-name>"`
     - `kind`: `"query"`
     - `title`: `"Query Gen <N>: <short topic>"`
     - `message`: clear, specific question about what happened in that stretch.
