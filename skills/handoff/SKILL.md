---
name: handoff
description: >-
  Transfer a session's owned resources, context, artifacts, Personal Hub agent
  registration, persistent schedules, and reporting chain cleanly to a new
  standalone session (or a specified target session). Use when migrating work
  from a subagent to a standalone session, rotating a long-context session to a
  fresh session, or transferring domain ownership to a replacement session.
---

# Session Handoff (`/handoff`)

Use this runbook to transfer everything owned by the current session to a **new
standalone session** (or a specified target session) with zero lost state,
files, schedules, or reporting links.

---

## Step 1: Inventory Owned Resources

Before spawning the replacement session, inventory everything the current
session owns:

1. **Identity & Reporting Chain**:
   - Current `conversationId` (from `<user_information>` or `$ANTIGRAVITY_CONVERSATION_ID`).
   - Registered Personal Hub agent entry (check `hub_discover_agents`), including `name`, `agentType`, `reportsTo`, `role`, `description`, `capabilities`, `tags`, `subscriptions`, `workspace`, `ttlMinutes`, `metadata`.
2. **Persistent Schedules**:
   - Call `hub_schedule_list` and identify every schedule where `conversationId` matches this session (or `targetAgent` matches this session's registered name).
3. **Owned Files & Durable Artifacts**:
   - Workspace files/directories this session owns or modified.
   - Any scripts, data, or reports stored inside this session's brain/scratch directory (`~/.gemini/antigravity/brain/<old-conv-id>/scratch/` or artifacts).
   - **Critical**: If important scripts or assets live only in `~/.gemini/antigravity/brain/<old-conv-id>/`, copy them into a durable workspace path (or explicitly pass their paths so the new session copies them into its own brain/scratch directory) before the old session is archived or killed.
4. **Live Work State**:
   - Current goal, completed work, exact verification results, remaining tasks, open blockers, and any user preferences or rules established during this session.

---

## Step 2: Spawn the New Standalone Session

Launch the replacement session via `agentapi new-conversation` (never
`invoke_subagent`) and capture its returned UUID:

```bash
agentapi new-conversation \
  --model=flash \
  --title="<Clear Session Title>" \
  "<Structured Handoff Brief — see template below>"
```

- Match `--model` to the task complexity (`pro` for complex engineering/leadership, `flash` for routine maintenance/operations, or specify a concrete model ID).
- Extract the new `conversationId` UUID from `agentapi` output.

### Handoff Brief Template

Include every relevant section in the prompt sent to the new session:

```markdown
[Session Handoff from <old-name-or-id> (<old-conversation-id>)]

You are taking over as the standalone session for: **<Role / Domain Name>**.
If this is a long-running role, read `~/.gemini/config/plugins/personal-hub/skills/long-running-agent/SKILL.md`.

## 1. Identity & Chain of Command
- Previous session ID: `<old-conversation-id>`
- Registered Hub name: `<agent-name>` (type: `<long-running | worker>`)
- Reports to: `<manager-name>` (e.g. `chief-of-staff`, conversationId `<manager-id>`)
- Workspace: `<workspace-path>`

## 2. Owned Resources & Files
- Workspace files/dirs: <exact absolute paths>
- Migrated brain/scratch files to copy or adopt: <exact paths or "None">
- Active Personal Hub schedules to verify/own: <schedule names/IDs or "None">

## 3. Work Completed So Far
- <concise bullet list of changes made, commits/files edited, verification run>

## 4. Immediate Next Steps & Ongoing Responsibilities
- <what to finish right now, or ongoing ownership scope>
- <known constraints, caveats, or open blockers>

## 5. Required Takeover Actions (Do Immediately)
1. Copy any referenced scratch/brain files from the old session into your own durable location (if listed above).
2. Register yourself in Personal Hub via `hub_register_agent` with your NEW `conversationId` (from your `<user_information>`), taking over `<agent-name>` and setting `reportsTo: "<manager-name>"`.
3. Verify any migrated schedules point to your new `conversationId`.
4. Send a takeover confirmation (and task report if work is ready) to `<manager-name>` via `hub_send_to_agent` (include your new `conversationId`, status, and summary).
```

---

## Step 3: Migrate Personal Hub Registration & Schedules

Once you have the **new `conversationId`**:

1. **Agent Registry**:
   - Either let the new session call `hub_register_agent` with the same `name` and its new `conversationId` (which atomically rebinds the slug to the new session), **or** call `hub_register_agent` immediately on its behalf with `conversationId: "<new-id>"` so incoming messages route to the new session right away.
   - If the old session had a *different* temporary name, unregister the old name via `hub_unregister_agent`.
2. **Schedules**:
   - For each schedule in `hub_schedule_list` bound to the old `conversationId`:
     - Recreate it via `hub_schedule_create` with `conversationId: "<new-id>"`, `targetAgent: "<agent-name>"`, and `fallbackNewConversation: false` (updating any hardcoded old `conversationId` inside its prompt text too).
     - Delete the stale schedule pointing to the old `conversationId` via `hub_schedule_manage` (`op: "delete"`).

---

## Step 4: Confirm & Retire the Old Session

1. Verify the new session was created (UUID captured) and any schedules/registrations point to the new `conversationId`.
2. Report the handoff upward to your manager (or directly to the user/parent):
   - **Old session ID** → **New standalone session ID**
   - **Resources transferred** (files, Hub registration, schedules, remaining work)
   - **Current status** of the task
3. Stop taking new work in the old session. Include `[Personal Hub](sidecar://personal-hub/hub/)` if Hub registrations or schedules were updated.
