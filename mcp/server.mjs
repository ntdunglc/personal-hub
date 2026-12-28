#!/usr/bin/env node
// Zero-dependency MCP Server (stdio JSON-RPC 2.0) for Personal Hub.
// Connects to the always-on Personal Hub daemon over its owner-only Unix domain socket.

import { request as httpRequest } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchTopic } from '../core/cron.mjs';
import { maskToken } from '../core/federation.mjs';
import { createMemoryIndex } from '../core/memory.mjs';
import { readStoreSnapshot } from '../core/store.mjs';
import {
  DEFAULT_HUB_EXEC_TIMEOUT_MS,
  HUB_EXEC_SDK_SIGNATURE,
  executeHubCode,
} from './code-mode.mjs';

const PKG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
const AGY_DEFAULT_DIR = join(homedir(), '.gemini', 'antigravity', 'personal-hub');
const STANDALONE_DEFAULT_DIR = join(homedir(), '.personal-hub');

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(PKG_PATH, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parseCliArgs(argv) {
  const opts = {};
  const requireNonEmpty = (val, flag) => {
    if (!String(val ?? '').trim()) {
      throw new Error(`${flag} requires a non-empty value`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true;
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = requireNonEmpty(arg.slice('--data-dir='.length), '--data-dir');
    } else if (arg === '--data-dir') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error('Missing value for --data-dir');
      }
      opts.dataDir = requireNonEmpty(argv[++i], '--data-dir');
    } else if (arg.startsWith('--mcp-mode=')) {
      const mode = requireNonEmpty(arg.slice('--mcp-mode='.length), '--mcp-mode').trim().toLowerCase();
      if (mode !== 'code' && mode !== 'hybrid') {
        throw new Error(`Invalid --mcp-mode "${mode}" (expected "code" or "hybrid")`);
      }
      opts.mcpMode = mode;
    } else if (arg === '--mcp-mode') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error('Missing value for --mcp-mode');
      }
      const mode = requireNonEmpty(argv[++i], '--mcp-mode').trim().toLowerCase();
      if (mode !== 'code' && mode !== 'hybrid') {
        throw new Error(`Invalid --mcp-mode "${mode}" (expected "code" or "hybrid")`);
      }
      opts.mcpMode = mode;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
    } else {
      throw new Error(`Unexpected argument "${arg}". Run with --help for usage.`);
    }
  }
  return opts;
}

function printHelp() {
  const version = readPackageVersion();
  process.stdout.write(
    `personal-hub-mcp v${version} — Stdio JSON-RPC 2.0 MCP server for Personal Hub

Usage:
  personal-hub-mcp [options]
  node mcp/server.mjs [options]

Options:
  --data-dir <path>         Data directory containing hub.sock & state.db (SQLite WAL)
  --mcp-mode <code|hybrid>  Tool exposure mode: "code" (default, hub_exec only) or "hybrid" (hub_exec + 18 legacy hub_* tools)
  -v, --version             Print version and exit
  -h, --help                Show this help message and exit

Environment variables:
  PERSONAL_HUB_DATA_DIR     Explicit Personal Hub data directory
  PERSONAL_HUB_MCP_MODE     Tool exposure mode: "code" (default) or "hybrid"
  PERSONAL_HUB_SESSION_ID   Default sessionId for agent registration
  PERSONAL_HUB_PROJECT_ID   Default projectId for agent registration & session spawning
`
  );
}

let cliArgs;
try {
  cliArgs = parseCliArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(2);
}

if (cliArgs.help) {
  printHelp();
  process.exit(0);
}
if (cliArgs.version) {
  process.stdout.write(`personal-hub-mcp v${readPackageVersion()}\n`);
  process.exit(0);
}

function resolveMcpMode() {
  if (cliArgs.mcpMode) return cliArgs.mcpMode;
  const envRaw = String(process.env.PERSONAL_HUB_MCP_MODE || '').trim().toLowerCase();
  if (!envRaw) return 'code';
  if (envRaw === 'code' || envRaw === 'hybrid') return envRaw;
  process.stderr.write(`[personal-hub-mcp] Warning: ignoring unknown PERSONAL_HUB_MCP_MODE="${envRaw}"; defaulting to "code"\n`);
  return 'code';
}

const MCP_MODE = resolveMcpMode();

function expandHome(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function resolveDataDir() {
  if (cliArgs.dataDir) return expandHome(cliArgs.dataDir);
  if (process.env.PERSONAL_HUB_DATA_DIR) return expandHome(process.env.PERSONAL_HUB_DATA_DIR);
  const host = String(process.env.PERSONAL_HUB_HOST || '').trim().toLowerCase();
  if (host === 'antigravity') {
    return AGY_DEFAULT_DIR;
  }
  // Standalone default: keep using ~/.personal-hub if hub.sock, state.db, OR legacy state.json exists
  // so a stopped standalone daemon never silently falls back to the AGY directory.
  if (
    existsSync(join(STANDALONE_DEFAULT_DIR, 'hub.sock')) ||
    existsSync(join(STANDALONE_DEFAULT_DIR, 'state.db')) ||
    existsSync(join(STANDALONE_DEFAULT_DIR, 'state.json'))
  ) {
    return STANDALONE_DEFAULT_DIR;
  }
  if (
    existsSync(join(AGY_DEFAULT_DIR, 'hub.sock')) ||
    existsSync(join(AGY_DEFAULT_DIR, 'state.db')) ||
    existsSync(join(AGY_DEFAULT_DIR, 'state.json'))
  ) {
    return AGY_DEFAULT_DIR;
  }
  return STANDALONE_DEFAULT_DIR;
}

const DATA_DIR = resolveDataDir();
const IS_ISOLATED_NON_AGY_DIR = resolve(DATA_DIR) !== resolve(AGY_DEFAULT_DIR);
const SOCK_PATH = join(DATA_DIR, 'hub.sock');

const TOOLS = [
  {
    name: 'hub_status',
    description:
      'Check if the Personal Hub daemon is running, its active runtime adapter and availableRuntimes, plus counts of registered agents, persistent schedules, and unread notifications.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'hub_register_agent',
    description:
      'Register or heartbeat an agent session (chief-of-staff, lead, or worker) in Personal Hub so peers and the user can discover its capabilities, reporting line, and message it.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Short unique agent name (e.g. "chief-of-staff", "daily-digest", "ops-monitor").' },
        sessionId: { type: 'string', description: 'Agent session ID (alias for conversationId). Auto-populated from host environment or auto-generated for standalone hosts if omitted.' },
        conversationId: { type: 'string', description: 'Agent session/conversation ID so others and schedules can wake it. Reuses existing ID on updates or auto-generates a standalone ID if omitted.' },
        agentType: { type: 'string', enum: ['chief-of-staff', 'lead', 'worker'], description: 'Team role ("chief-of-staff", "lead", or "worker"; infers "chief-of-staff" when name/role is chief-of-staff, otherwise defaults to "lead"; preserved on heartbeat updates).' },
        reportsTo: { type: 'string', description: 'Registered agent name or sessionId/conversationId to report upward to (default: ""; preserved on heartbeat updates; worker -> worker allowed up to max depth 4).' },
        runtime: { type: 'string', description: 'Optional runtime adapter slug for this agent (e.g. "noop", "command", or a named PERSONAL_HUB_RUNTIME_<NAME>_* runtime; omit for daemon default adapter).' },
        capabilities: { type: 'array', items: { type: 'string' }, description: 'Concrete tasks/skills peers can delegate to this agent (e.g. ["code-review", "deploy", "research"]).' },
        projectId: { type: 'string', description: 'Project identifier for project-scoped discovery. Auto-populated from host environment if omitted.' },
        discoverable: { type: 'boolean', description: 'Whether this agent appears in default peer discovery queries (default: true).' },
        role: { type: 'string', description: 'Short role label (e.g. "Chief of Staff", "Domain Lead", "PR Reviewer").' },
        description: { type: 'string', description: 'What this agent owns or can help peers with.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Discovery tags (e.g. ["digest", "web", "monitor"]).' },
        subscriptions: { type: 'array', items: { type: 'string' }, description: 'Event topic patterns to wake up on (supports * wildcards, e.g. ["build.failed", "deploy.*"]).' },
        workspace: { type: 'string', description: 'Workspace directory path this agent operates in.' },
        homeDir: { type: 'string', description: 'Durable per-agent home directory for mandate.md, rules.md, state.json, notes.md (or docs/), optional scripts/, and handoff.md — no data/outputs inside homeDir (defaults to <DATA_DIR>/agents/<name> for chief-of-staff and lead agents; empty for workers unless provided).' },
        status: { type: 'string', enum: ['online', 'idle', 'busy', 'offline'], description: 'Current availability state (default: "online").' },
        ttlMinutes: { type: 'number', description: 'Minutes without heartbeat before marked stale (default: 43200 / 30 days).' },
        metadata: { type: 'object', properties: {}, description: 'Optional structured JSON metadata object stored alongside the agent record.' },
      },
    },
  },
  {
    name: 'hub_spawn_session',
    description:
      'Spawn a new standalone agent session via the active or requested Personal Hub runtime adapter, optionally pre-registering durable agents in the hub registry.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Initial task brief or prompt for the new standalone session.' },
        title: { type: 'string', description: 'Optional human-readable title for the spawned session.' },
        model: { type: 'string', description: 'Optional model identifier (defaults to active adapter default when omitted).' },
        profile: { type: 'string', description: 'Optional runtime profile name.' },
        projectId: { type: 'string', description: 'Optional host workspace/project ID (defaults to registerAs.projectId or ANTIGRAVITY_PROJECT_ID when omitted).' },
        runtime: { type: 'string', description: 'Optional runtime adapter slug override (defaults to daemon default adapter; see hub_status availableRuntimes).' },
        from: { type: 'string', description: 'Calling agent name for audit logs (default: "personal-hub").' },
        registerAs: {
          description: 'Optional registration object ({ name, agentType, reportsTo, runtime, role, description, tags, capabilities, workspace, homeDir, ttlMinutes, projectId, discoverable }) or agent name string shorthand to pre-register durable sessions immediately (omit for isolated ephemeral child sessions).',
          anyOf: [
            {
              type: 'object',
              properties: {},
              description: 'Full registration object ({ name, agentType, reportsTo, runtime, role, description, tags, capabilities, workspace, homeDir, ttlMinutes, projectId, discoverable }).',
            },
            {
              type: 'string',
              description: 'Shorthand non-empty agent name string.',
            },
          ],
        },
      },
    },
  },
  {
    name: 'hub_unregister_agent',
    description: 'Remove a registered agent from Personal Hub by name, sessionId, or conversationId (optionally archiving its session via the active runtime adapter).',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Registered agent name.' },
        sessionId: { type: 'string', description: 'Registered agent sessionId (alias for conversationId).' },
        conversationId: { type: 'string', description: 'Registered agent conversationId.' },
        archive: { type: 'boolean', description: 'Also archive the agent session via the active runtime adapter if supported (default: false).' },
        cleanupSchedules: { type: 'boolean', description: 'Automatically remove active or paused schedules targeting this agent (matching targetAgent or conversationId; default: true, pass false to keep them).' },
      },
    },
  },
  {
    name: 'hub_archive_session',
    description: 'Archive (or unarchive) an agent session via the active Personal Hub runtime adapter, optionally unregistering the agent from Hub in the same call.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Registered agent name, sessionId, or conversationId to archive.' },
        sessionId: { type: 'string', description: 'Explicit sessionId to archive (alias for conversationId).' },
        conversationId: { type: 'string', description: 'Explicit conversationId to archive.' },
        archived: { type: 'boolean', description: 'true to archive, false to unarchive (default: true).' },
        unregister: { type: 'boolean', description: 'Also unregister the matching agent from Personal Hub when archive succeeds (default: false).' },
        cleanupSchedules: { type: 'boolean', description: 'When unregister=true, also remove schedules targeting the agent (default: true; pass false to keep them).' },
        runtime: { type: 'string', description: 'Optional explicit runtime adapter slug override (auto-resolved from registered agent when omitted).' },
        from: { type: 'string', description: 'Calling agent name for audit logs (default: "personal-hub").' },
      },
    },
  },
  {
    name: 'hub_rename_session',
    description: 'Rename an agent session title via its Personal Hub runtime adapter (accepts a registered agent name, sessionId, or conversationId).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        target: { type: 'string', description: 'Registered agent name, sessionId, or conversationId to rename.' },
        sessionId: { type: 'string', description: 'Explicit sessionId to rename (alias for conversationId).' },
        conversationId: { type: 'string', description: 'Explicit conversationId to rename.' },
        title: { type: 'string', description: 'New human-friendly sidebar/session title (must be non-empty).' },
        runtime: { type: 'string', description: 'Optional explicit runtime adapter slug override (auto-resolved from registered agent when omitted).' },
        from: { type: 'string', description: 'Calling agent name for audit logs (default: "personal-hub").' },
      },
    },
  },
  {
    name: 'hub_discover_agents',
    description:
      'Discover registered agents in Personal Hub (enriched with directReports and effectiveStatus), filtering by agentType, reportsTo, capability, workspace, projectId, tag, status, subscription, visibility, or search query.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        agentType: { type: 'string', enum: ['chief-of-staff', 'lead', 'worker'], description: 'Filter by exact agentType ("chief-of-staff", "lead", or "worker").' },
        reportsTo: { type: 'string', description: 'Filter to agents reporting to this manager (matches manager name, slug, sessionId, or conversationId).' },
        capability: { type: 'string', description: 'Filter by capability (case-insensitive substring or exact match in capabilities).' },
        workspace: { type: 'string', description: 'Filter by workspace directory path (exact or normalized match).' },
        projectId: { type: 'string', description: 'Filter by exact project identifier.' },
        includeHidden: { type: 'boolean', description: 'Include agents where discoverable=false (default: false).' },
        tag: { type: 'string', description: 'Filter by exact tag.' },
        status: { type: 'string', description: 'Filter by effective status (online, idle, busy, stale, offline).' },
        subscription: { type: 'string', description: 'Filter to agents whose subscriptions match this topic.' },
        query: { type: 'string', description: 'Free-text search across name, agentType, reportsTo, role, description, capabilities, tags, subscriptions, workspace, projectId, and previousConversationId.' },
        includePeers: { type: 'boolean', description: 'Include discoverable agents from paired remote peer hubs (defaults to true when peers are configured; pass false for local-only discovery).' },
        peer: { type: 'string', description: 'Filter discovery strictly to a specific paired peer hub slug.' },
        fresh: { type: 'boolean', description: 'Bypass the short (15s) per-peer remote discovery cache and force a live fetch from paired peer hubs (default: false).' },
        compact: { type: 'boolean', description: 'Return concise agent records (default: true in MCP; pass false or verbose: true for full handoffHistory/metadata/timestamps).' },
        verbose: { type: 'boolean', description: 'Return full agent records including handoffHistory, metadata, subscriptions, workspace, and timestamps (default: false; alias for compact: false).' },
        limit: { type: 'number', description: 'Optional maximum number of agent records to return.' },
        offset: { type: 'number', description: 'Optional zero-based offset for pagination (default: 0).' },
      },
    },
  },
  {
    name: 'hub_handoff_agent',
    description:
      'Atomically cut over a registered agent to a new standalone session, append the retiring stretch to handoffHistory (linked list), and migrate matching schedules.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Registered agent slug being handed off.' },
        newSessionId: { type: 'string', description: 'Replacement standalone session ID (alias for newConversationId).' },
        newConversationId: { type: 'string', description: 'Replacement standalone session conversation/session ID.' },
        oldSessionId: { type: 'string', description: 'Optional expected current session ID (alias for oldConversationId).' },
        oldConversationId: { type: 'string', description: 'Optional expected current session/conversation ID to guard against stale/raced cutovers.' },
        reason: { type: 'string', description: 'Short handoff reason (e.g. "context-rotation", "migration", "manual").' },
        summary: { type: 'string', description: 'Concise summary of what happened during the retiring stretch.' },
        migrateSchedules: { type: 'boolean', description: 'Automatically update matching schedules to point to the new session ID (default: true).' },
      },
    },
  },
  {
    name: 'hub_send_to_agent',
    description: 'Send a message to wake one agent (`target`) or multicast to multiple agents (`targets`, sharing one threadId) via their runtime adapter — supports cross-hub `<peer>:<agent>` addressing for paired remote hubs — and log it in Hub Inbox.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        target: { type: 'string', description: 'Target local agent name, remote `<peer>:<agent>`, sessionId, or conversation UUID (required unless targets is provided).' },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of local agent names, remote `<peer>:<agent>` addresses, or session IDs for bounded-concurrency multicast sharing one threadId.',
        },
        message: { type: 'string', description: 'Message content / task handoff / report / notification.' },
        from: { type: 'string', description: 'Sender agent name.' },
        title: { type: 'string', description: 'Short message subject line.' },
        kind: { type: 'string', enum: ['direct', 'report', 'delegation', 'request', 'onboarding', 'handoff', 'query'], description: 'Message kind labeled in envelope and inbox record (default: "direct"). Topic defaults to "agent.<kind>".' },
        runtime: { type: 'string', description: 'Optional explicit runtime adapter slug override (defaults to target agent runtime or daemon default).' },
        topic: { type: 'string', description: 'Optional topic label (defaults to "agent.<kind>").' },
        threadId: { type: 'string', description: 'Optional thread identifier to group related messages into one Inbox conversation thread.' },
        inReplyTo: { type: 'string', description: 'Optional parent notification ID being replied to (auto-inherits threadId when threadId is omitted).' },
        verbose: { type: 'boolean', description: 'Return full delivery and notification payload objects instead of the compact delivery summary (default: false).' },
      },
    },
  },
  {
    name: 'hub_notify_user',
    description: 'Send a user notification (native macOS Notification Center banner on darwin) with optional Markdown body and structured multi-item decision cards (up to 3 suggestions per item) for one-click batch reply in Inbox.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Notification title (default: "Personal Hub").' },
        subtitle: { type: 'string', description: 'Optional subtitle.' },
        message: { type: 'string', description: 'Notification body text or Markdown (optional when items are provided).' },
        from: { type: 'string', description: 'Sender agent name.' },
        replyTo: { type: 'string', description: 'Target agent name or sessionId/conversationId to receive user batch replies (defaults to from when resolvable).' },
        items: {
          type: 'array',
          description: 'Optional list of structured decision/prompt items for batch reply in Inbox (each supports up to 3 suggestion choices plus custom user input).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional stable item slug (defaults to "item-1", etc.).' },
              title: { type: 'string', description: 'Short item title (label alias also accepted).' },
              body: { type: 'string', description: 'Optional Markdown details for this item (markdown, prompt, question, and description aliases also accepted).' },
              suggestions: {
                type: 'array',
                items: { type: 'string' },
                description: 'Up to 3 quick-select suggestion labels for the user (clamped to max 3).',
              },
            },
          },
        },
        sound: { type: 'string', description: 'System notification sound (Glass, Ping, Pop, Hero, Submarine, Tink, or "" for silent). Default: Glass.' },
        macos: { type: 'boolean', description: 'Whether to display a native OS banner on macOS (default: true).' },
        threadId: { type: 'string', description: 'Optional thread identifier to associate this notification with an existing conversation thread (defaults to this notification ID).' },
        inReplyTo: { type: 'string', description: 'Optional parent notification ID being replied to.' },
      },
    },
  },
  {
    name: 'hub_emit_event',
    description: 'Publish a named event/notification topic. Automatically wakes all registered agents subscribed to matching topic patterns, fires matching event-triggered schedules, and optionally notifies the user.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['topic'],
      properties: {
        topic: { type: 'string', description: 'Dot-separated event topic (e.g. "build.failed", "deploy.done", "daily-digest.ready").' },
        title: { type: 'string', description: 'Short event title.' },
        message: { type: 'string', description: 'Human-readable summary.' },
        from: { type: 'string', description: 'Publishing agent or source name.' },
        payload: { type: 'object', properties: {}, description: 'Optional structured JSON payload.' },
        notifyUser: { type: 'boolean', description: 'Also send a native user notification banner when supported (default: false).' },
        sound: { type: 'string', description: 'System sound when notifyUser is true.' },
      },
    },
  },
  {
    name: 'hub_schedule_create',
    description: 'Create a persistent schedule or managed output-gated watcher subprocess in Personal Hub that survives restarts & reboots. Supports cron expressions, one-shot ISO timestamps, event-topic triggers, or supervised watcher subprocesses (NDJSON/text stdout → emit_event, wake_agent, new_conversation, or notify_user).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['name', 'triggerType'],
      properties: {
        name: { type: 'string', description: 'Human-readable schedule or watcher name.' },
        triggerType: { type: 'string', enum: ['cron', 'once', 'event', 'watcher'], description: 'When to trigger ("watcher" supervises a persistent background subprocess and routes non-empty stdout lines).' },
        cron: { type: 'string', description: '5-field cron expression (required if triggerType="cron", e.g. "0 9 * * 1-5").' },
        timezone: { type: 'string', description: 'IANA timezone (default: host local timezone, e.g. "America/New_York").' },
        runAt: { type: 'string', description: 'ISO 8601 datetime (required if triggerType="once", e.g. "2026-12-24T10:00:00-05:00").' },
        eventTopic: { type: 'string', description: 'Event topic pattern (required for triggerType="event", supports * wildcards; required for action="emit_event" on cron/once schedules; default "watcher.event" for triggerType="watcher").' },
        emitTopic: { type: 'string', description: 'Optional outbound event topic when action="emit_event" (alias for eventTopic on cron/once, or distinct emitted topic on triggerType="event").' },
        command: { type: 'string', description: 'Executable path or binary name (required if triggerType="watcher"; spawned with shell: false).' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command-line arguments passed directly to the watcher executable (optional, for triggerType="watcher").',
        },
        cwd: { type: 'string', description: 'Optional working directory for triggerType="watcher" (expands leading ~/ ).' },
        env: { type: 'object', properties: {}, description: 'Optional extra string key-value environment variables for triggerType="watcher".' },
        minIntervalSeconds: { type: 'number', description: 'Optional cooldown in seconds between emitted watcher events to prevent wake storms (alias: cooldownSeconds; default: 0).' },
        cooldownSeconds: { type: 'number', description: 'Alias for minIntervalSeconds on watcher schedules.' },
        debounceMs: { type: 'number', description: 'Optional debounce window in milliseconds to coalesce rapid watcher stdout bursts (default: 0).' },
        maxEventsPerMinute: { type: 'number', description: 'Optional safety cap on watcher events per minute (default: 30; 0 disables).' },
        action: { type: 'string', enum: ['wake_agent', 'new_conversation', 'notify_user', 'emit_event'], description: 'Action to execute when triggered (defaults to "emit_event" for watcher, "wake_agent" otherwise).' },
        targetAgent: { type: 'string', description: 'Registered agent name to wake (for action="wake_agent").' },
        sessionId: { type: 'string', description: 'Direct session ID to wake (alias for conversationId).' },
        conversationId: { type: 'string', description: 'Direct session/conversation UUID to wake (for action="wake_agent").' },
        runtime: { type: 'string', description: 'Optional runtime adapter slug override for wake_agent or new_conversation schedules.' },
        fallbackNewConversation: { type: 'boolean', description: 'If wake_agent fails, spawn a fresh session instead (default: true).' },
        model: { type: 'string', description: 'Optional model ID when spawning a new session (defaults to active adapter default when omitted).' },
        title: { type: 'string', description: 'Title for the notification, message, or spawned session.' },
        prompt: { type: 'string', description: 'Prompt or notification body delivered when triggered (required for wake_agent/notify_user/new_conversation on cron/once/event; optional for watcher or action="emit_event").' },
        maxRuns: { type: 'number', description: 'Auto-disable (or auto-delete when deleteOnComplete=true) after N runs (defaults to 1 for triggerType="once").' },
        deleteOnComplete: { type: 'boolean', description: 'Automatically remove the schedule from active schedules after cleanly reaching maxRuns (history remains in Inbox; defaults to true for triggerType="once", false otherwise).' },
        expiresAt: { type: 'string', description: 'Optional ISO 8601 expiration timestamp for finite-event recurring schedules (alias: endAt). Once reached, the schedule is auto-deleted and a schedule.expired Inbox event is logged.' },
        catchUp: { type: 'boolean', description: 'For cron and one-shot schedules, fire once on next boot/wake if missed while asleep (coalesces multiple missed cron runs; default: true).' },
      },
    },
  },
  {
    name: 'hub_schedule_list',
    description: 'List all persistent schedules and managed watchers in Personal Hub with their next run time, run count, live watcher runtime status, and last status (compact by default; pass verbose: true for full prompts and watcher config).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        compact: { type: 'boolean', description: 'Return concise schedule summaries omitting full prompt and watcher env/args/stderrTail (default: true in MCP).' },
        verbose: { type: 'boolean', description: 'Return full schedule objects including prompt and watcher config/stderrTail (default: false; alias for compact: false).' },
      },
    },
  },
  {
    name: 'hub_schedule_manage',
    description: 'Enable/resume, disable/pause, update mutable fields ("update"), immediately run ("run_now") / restart a watcher ("restart"), or delete a persistent schedule or watcher by id or name.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        id: { type: 'string', description: 'Schedule ID.' },
        name: { type: 'string', description: 'Schedule name (alternative to id; when id is also set with op="update", updates the schedule name).' },
        newName: { type: 'string', description: 'New schedule name when op="update".' },
        op: { type: 'string', enum: ['enable', 'disable', 'pause', 'resume', 'update', 'run_now', 'restart', 'delete'], description: 'Operation to perform (pause/resume alias disable/enable; update modifies mutable fields in place; restart restarts a watcher subprocess).' },
        enabled: { type: 'boolean', description: 'For op="update": enable or disable the schedule.' },
        cron: { type: 'string', description: 'For op="update" on cron schedules: new 5-field cron expression.' },
        timezone: { type: 'string', description: 'For op="update": new IANA timezone.' },
        runAt: { type: 'string', description: 'For op="update" on one-shot schedules: new ISO 8601 timestamp.' },
        eventTopic: { type: 'string', description: 'For op="update": new event topic pattern or emitted topic.' },
        emitTopic: { type: 'string', description: 'For op="update": new outbound emitted topic for action="emit_event".' },
        title: { type: 'string', description: 'For op="update": new schedule title.' },
        prompt: { type: 'string', description: 'For op="update": new prompt text.' },
        message: { type: 'string', description: 'For op="update": alias for prompt.' },
        targetAgent: { type: 'string', description: 'For op="update": new targetAgent slug.' },
        conversationId: { type: 'string', description: 'For op="update": new conversationId/sessionId.' },
        cooldownSeconds: { type: 'number', description: 'For op="update" on watcher schedules: cooldown in seconds (alias for minIntervalSeconds).' },
        minIntervalSeconds: { type: 'number', description: 'For op="update" on watcher schedules: cooldown in seconds.' },
        debounceMs: { type: 'number', description: 'For op="update" on watcher schedules: debounce window in ms.' },
        maxEventsPerMinute: { type: 'number', description: 'For op="update" on watcher schedules: max events/min cap.' },
        expiresAt: { type: 'string', description: 'For op="update": ISO 8601 expiration timestamp (pass "" to clear).' },
      },
    },
  },
  {
    name: 'hub_inbox',
    description: 'Read recent notifications, emitted events, schedule executions, spawns, and agent-to-agent messages from the Personal Hub inbox (compact previews by default; pass verbose: true, compact: false, or id for full message/payload/delivery).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional exact notification ID lookup (returns the full record automatically).' },
        unreadOnly: { type: 'boolean', description: 'Only return unread items.' },
        kind: { type: 'string', description: 'Filter by item kind (e.g. "user_notification", "agent_message", "schedule_run", "event", "agent_spawn", "agent_archive", "agent_rename", "handoff").' },
        threadId: { type: 'string', description: 'Filter to items belonging to this conversation threadId.' },
        participant: { type: 'string', description: 'Filter to items where from, to, or replyTo matches this agent/user slug.' },
        query: { type: 'string', description: 'Case-insensitive substring search across title, subtitle, message, from, to, threadId, topic, and kind.' },
        limit: { type: 'number', description: 'Max items to return (default: 20 in MCP, max: 200).' },
        compact: { type: 'boolean', description: 'Return concise items with <=240 char preview (default: true in MCP unless id is set).' },
        verbose: { type: 'boolean', description: 'Return full message, payload, items, and delivery blobs (default: false; alias for compact: false).' },
      },
    },
  },
  {
    name: 'hub_memory_search',
    description:
      'Search, outline, or inspect Markdown memory across registered agents\' homeDirs (notes.md, docs/**/*.md, mandate.md, rules.md, handoff.md — never state.json) plus optional extra directories via incremental SQLite FTS5 full-text search across both headings and section content.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['search', 'outline', 'stats'],
          description: 'Operation mode: "search" (default, ranked FTS5 across headings + body), "outline" (compact heading tree with line ranges), or "stats" (file/section/line counts and oversized notes.md advisories).',
        },
        query: { type: 'string', description: 'Search query (required for mode="search"; punctuation-safe with Porter stemming).' },
        agent: { type: 'string', description: 'Optional registered agent slug to restrict search/outline/stats to that agent\'s homeDir.' },
        path: { type: 'string', description: 'Optional relative or absolute file path filter (for mode="outline").' },
        dirs: {
          description: 'Optional extra Markdown directories to include alongside agent homeDirs (array of paths or delimiter-separated string; expands leading ~/).',
          anyOf: [
            { type: 'array', items: { type: 'string' }, description: 'List of directory paths.' },
            { type: 'string', description: 'Single directory path or delimiter-separated list.' },
          ],
        },
        limit: { type: 'number', description: 'Maximum search results to return (default: 10, max: 50).' },
        full: { type: 'boolean', description: 'Include full section body text in search results instead of snippets only (default: false).' },
      },
    },
  },
  {
    name: 'hub_peers',
    description:
      'Inspect federation status, manage paired remote Personal Hub peers, or inspect/flush the durable federation outbox (status, list, add, remove, ping, outbox, flush). Never returns raw peer or local Bearer tokens.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['status', 'list', 'add', 'remove', 'ping', 'outbox', 'flush'],
          description: 'Operation: "status", "list" (default), "add", "remove", "ping", "outbox" (inspect queued/recent outbox items), or "flush" (immediately retry queued messages).',
        },
        name: { type: 'string', description: 'Peer hub slug (required for add/remove; optional filter for ping/outbox/flush).' },
        url: { type: 'string', description: 'Remote peer hub federation base URL (e.g. "http://host.local:4189", required for add).' },
        token: { type: 'string', description: 'Remote peer Bearer token (required for add; stored securely in SQLite, never echoed back).' },
        ping: { type: 'boolean', description: 'Test connectivity immediately on add (default: true).' },
        status: { type: 'string', description: 'Optional outbox status filter ("queued", "delivered", "expired", "failed") when op="outbox".' },
        limit: { type: 'number', description: 'Optional maximum outbox items to return when op="outbox".' },
      },
    },
  },
  {
    name: 'hub_send_file',
    description:
      'Stream a local file directly to a paired peer Personal Hub over its authenticated federation port (:4189) with incremental SHA-256 verification and atomic commit. Optionally wakes a target agent on the remote hub with the verified file path.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['peer', 'sourcePath'],
      properties: {
        peer: { type: 'string', description: 'Paired peer hub slug (or "<peer>:<targetAgent>" shorthand).' },
        sourcePath: { type: 'string', description: 'Local file path to stream (expands leading ~/).' },
        filename: { type: 'string', description: 'Optional destination filename override (defaults to source basename; sanitized on receiver).' },
        targetAgent: { type: 'string', description: 'Optional local agent name on the remote peer hub to wake with the verified file path.' },
        threadId: { type: 'string', description: 'Optional Inbox threadId to associate the transfer notification with.' },
        title: { type: 'string', description: 'Optional short title for the transfer notification.' },
        message: { type: 'string', description: 'Optional message/context delivered alongside the verified file path.' },
        from: { type: 'string', description: 'Sending agent name (default: "personal-hub").' },
      },
    },
  },
  {
    name: 'hub_exec',
    description: HUB_EXEC_SDK_SIGNATURE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['code'],
      properties: {
        code: {
          type: 'string',
          description: 'Async JavaScript body executed as `async (hub, env) => { <code> }` inside an isolated VM against local Personal Hub IPC. Return a JSON-serializable value (24 KB cap). Call `hub.help(topic?)` for inline SDK docs.',
        },
        timeoutMs: {
          type: 'number',
          description: `Optional execution timeout in milliseconds (default: ${DEFAULT_HUB_EXEC_TIMEOUT_MS}, clamped 1000..120000).`,
        },
      },
    },
  },
];

const TOOL_TO_OP = {
  hub_status: 'status',
  hub_register_agent: 'registerAgent',
  hub_spawn_session: 'spawnSession',
  hub_handoff_agent: 'handoffAgent',
  hub_unregister_agent: 'unregisterAgent',
  hub_archive_session: 'archiveSession',
  hub_rename_session: 'renameSession',
  hub_discover_agents: 'discoverAgents',
  hub_send_to_agent: 'sendToAgent',
  hub_notify_user: 'notifyUser',
  hub_emit_event: 'emitEvent',
  hub_schedule_create: 'createSchedule',
  hub_schedule_list: 'listSchedules',
  hub_schedule_manage: 'manageSchedule',
  hub_inbox: 'inbox',
  hub_memory_search: 'memorySearch',
  hub_peers: 'peers',
  hub_send_file: 'sendFile',
};

function resolveIpcTimeoutMs() {
  const explicit = Number(process.env.PERSONAL_HUB_IPC_TIMEOUT_MS);
  if (Number.isFinite(explicit) && explicit >= 1000) return Math.round(explicit);
  const cmdCandidates = [
    process.env.PERSONAL_HUB_CMD_SPAWN_TIMEOUT_MS,
    process.env.PERSONAL_HUB_CMD_SEND_TIMEOUT_MS,
    process.env.PERSONAL_HUB_CMD_TIMEOUT_MS,
  ]
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n >= 1000);
  const maxCmdMs = cmdCandidates.length ? Math.max(...cmdCandidates) : 120000;
  return Math.max(135000, maxCmdMs + 15000);
}

function callHubDaemon(op, params = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ op, params });
    const ipcTimeout = op === 'sendFile'
      ? Math.max(resolveIpcTimeoutMs(), 10 * 60 * 1000)
      : resolveIpcTimeoutMs();
    const req = httpRequest(
      {
        socketPath: SOCK_PATH,
        path: '/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: ipcTimeout,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data || '{}'));
          } catch {
            reject(new Error(`Invalid JSON from hub daemon: ${data.slice(0, 200)}`));
          }
        });
      }
    );
    req.on('error', (err) => reject(err));
    req.on('timeout', () => { req.destroy(new Error('Hub daemon IPC timeout')); });
    req.write(payload);
    req.end();
  });
}

const slugify = (s) =>
  String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

function normalizeWorkspacePath(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') s = homedir();
  else if (s.startsWith('~/')) s = join(homedir(), s.slice(2));
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function getAgentIdentifiers(a) {
  const ids = new Set();
  if (a?.name) {
    ids.add(String(a.name).trim().toLowerCase());
    const s = slugify(a.name);
    if (s) ids.add(s);
  }
  if (a?.displayName) {
    ids.add(String(a.displayName).trim().toLowerCase());
    const s = slugify(a.displayName);
    if (s) ids.add(s);
  }
  if (a?.conversationId) {
    ids.add(String(a.conversationId).trim().toLowerCase());
  }
  return ids;
}

function enrichOfflineAgents(agentsObj) {
  const all = Object.values(agentsObj || {});
  const now = Date.now();
  return all.map((a) => {
    const ageMs = now - (a.lastHeartbeatAt || a.registeredAt || now);
    const ttlMs = (a.ttlMinutes || 43200) * 60 * 1000;
    const effectiveStatus = a.status === 'offline' ? 'offline' : (ageMs > ttlMs ? 'stale' : (a.status || 'online'));
    const ids = getAgentIdentifiers(a);
    const directReports = [];
    for (const other of all) {
      if (!other || other.name === a.name) continue;
      const r = String(other.reportsTo || '').trim().replace(/^@+/, '');
      if (!r) continue;
      const rLow = r.toLowerCase();
      const rSlug = slugify(r);
      if (ids.has(rLow) || (rSlug && ids.has(rSlug))) {
        directReports.push(other.name);
      }
    }
    directReports.sort();
    return {
      ...a,
      sessionId: a.conversationId || '',
      agentType: a.agentType || 'lead',
      reportsTo: a.reportsTo || '',
      runtime: a.runtime || '',
      homeDir: a.homeDir || '',
      capabilities: Array.isArray(a.capabilities) ? a.capabilities : [],
      projectId: a.projectId || '',
      discoverable: a.discoverable !== false,
      generation: Number(a.generation) || 1,
      previousConversationId: a.previousConversationId || '',
      handoffHistory: Array.isArray(a.handoffHistory) ? a.handoffHistory : [],
      stretchStartedAt: a.stretchStartedAt || a.registeredAt || now,
      directReports,
      effectiveStatus,
      lastSeenAgoMs: ageMs,
    };
  });
}

function offlineFallback(toolName, args = {}) {
  let snapshot = null;
  try {
    snapshot = readStoreSnapshot(DATA_DIR);
  } catch {}
  const hint =
    'Personal Hub daemon is not currently running. Start the standalone daemon (e.g. "node core/daemon.mjs") or enable the Personal Hub plugin/sidecar in your host.';

  if (toolName === 'hub_status') {
    return {
      ok: true,
      running: false,
      storage: snapshot?.storage || 'sqlite',
      storagePath: snapshot?.storagePath || join(DATA_DIR, 'state.db'),
      dataDir: DATA_DIR,
      socketPath: SOCK_PATH,
      hint,
      counts: snapshot
        ? {
            agents: Object.keys(snapshot.agents || {}).length,
            schedules: (snapshot.schedules || []).length,
            notifications: (snapshot.notifications || []).length,
          }
        : null,
    };
  }
  if (toolName === 'hub_discover_agents' && snapshot) {
    const rawAgents = snapshot.agents || {};
    let list = enrichOfflineAgents(rawAgents);
    const includeHidden = Boolean(args.includeHidden);
    const agentType = String(args.agentType || '').trim().toLowerCase();
    const reportsToFilter = String(args.reportsTo || '').trim();
    const capability = String(args.capability || '').trim().toLowerCase();
    const workspaceFilter = normalizeWorkspacePath(args.workspace);
    const projectId = String(args.projectId || '').trim();
    const tag = String(args.tag || '').trim().toLowerCase();
    const status = String(args.status || '').trim().toLowerCase();
    const sub = String(args.subscription || '').trim().toLowerCase();
    const q = String(args.query || '').trim().toLowerCase();

    if (!includeHidden) list = list.filter((a) => a.discoverable !== false);
    if (agentType) list = list.filter((a) => a.agentType.toLowerCase() === agentType);
    if (reportsToFilter) {
      const cleaned = reportsToFilter.replace(/^@+/, '');
      const targetIds = new Set([cleaned.toLowerCase()]);
      const cleanedSlug = slugify(cleaned);
      if (cleanedSlug) targetIds.add(cleanedSlug);
      const mgr =
        rawAgents[cleanedSlug] ||
        Object.values(rawAgents).find(
          (a) =>
            a.conversationId === cleaned ||
            a.name?.toLowerCase() === cleaned.toLowerCase() ||
            a.displayName?.toLowerCase() === cleaned.toLowerCase()
        );
      if (mgr) {
        for (const id of getAgentIdentifiers(mgr)) targetIds.add(id);
      }
      list = list.filter((a) => {
        const r = String(a.reportsTo || '').trim().replace(/^@+/, '');
        if (!r) return false;
        const rLow = r.toLowerCase();
        const rSlug = slugify(r);
        return targetIds.has(rLow) || (rSlug && targetIds.has(rSlug));
      });
    }
    if (capability) list = list.filter((a) => (a.capabilities || []).some((c) => c.toLowerCase().includes(capability)));
    if (workspaceFilter) list = list.filter((a) => normalizeWorkspacePath(a.workspace) === workspaceFilter);
    if (projectId) list = list.filter((a) => String(a.projectId || '').trim() === projectId);
    if (tag) list = list.filter((a) => (a.tags || []).some((t) => t.toLowerCase() === tag));
    if (status) list = list.filter((a) => a.effectiveStatus === status || a.status === status);
    if (sub) list = list.filter((a) => (a.subscriptions || []).some((pat) => matchTopic(pat, sub)));
    if (q) {
      list = list.filter((a) =>
        [
          a.name,
          a.displayName,
          a.agentType,
          a.reportsTo,
          a.runtime,
          a.role,
          a.description,
          a.workspace,
          a.homeDir,
          a.projectId,
          a.previousConversationId,
          ...(a.capabilities || []),
          ...(a.tags || []),
          ...(a.subscriptions || []),
        ]
          .join(' ')
          .toLowerCase()
          .includes(q)
      );
    }
    list.sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0));
    const total = list.length;
    const offset = Math.max(0, Number.isFinite(Number(args.offset)) ? Math.floor(Number(args.offset)) : 0);
    const rawLimit = args.limit !== undefined && args.limit !== null && args.limit !== ''
      ? Math.floor(Number(args.limit))
      : null;
    let paged = offset > 0 ? list.slice(offset) : list;
    if (rawLimit !== null && Number.isFinite(rawLimit) && rawLimit >= 0) {
      paged = paged.slice(0, rawLimit);
    }
    if (Boolean(args.compact)) {
      paged = paged.map(({ handoffHistory: _hh, metadata: _md, ...rest }) => rest);
    }
    return { ok: true, running: false, hint, count: paged.length, total, ...(offset ? { offset } : {}), agents: paged };
  }
  if (toolName === 'hub_schedule_list' && snapshot) {
    const schedules = snapshot.schedules || [];
    return { ok: true, running: false, hint, count: schedules.length, schedules };
  }
  if (toolName === 'hub_inbox' && snapshot) {
    const limit = Math.min(200, Math.max(1, Number(args.limit || 20)));
    const idFilter = String(args.id || '').trim();
    const kindFilter = String(args.kind || '').trim().toLowerCase();
    const threadFilter = String(args.threadId || '').trim();
    const participantFilter = String(args.participant || '').trim().replace(/^@+/, '').toLowerCase();
    const queryFilter = String(args.query || '').trim().toLowerCase();
    let items = snapshot.notifications || [];
    if (idFilter) items = items.filter((n) => n.id === idFilter);
    if (args.unreadOnly) items = items.filter((n) => !n.read);
    if (kindFilter) items = items.filter((n) => String(n.kind || '').toLowerCase() === kindFilter);
    if (threadFilter) items = items.filter((n) => (n.threadId || n.id) === threadFilter);
    if (participantFilter) {
      items = items.filter((n) => {
        const fields = [n.from, n.to, n.replyTo]
          .map((v) => String(v || '').trim().replace(/^@+/, '').toLowerCase())
          .filter(Boolean);
        return fields.some((f) => f === participantFilter || f.split(/[\s,]+/).includes(participantFilter));
      });
    }
    if (queryFilter) {
      items = items.filter((n) =>
        [n.title, n.subtitle, n.message, n.from, n.to, n.replyTo, n.threadId, n.topic, n.kind, n.messageKind]
          .join(' ')
          .toLowerCase()
          .includes(queryFilter)
      );
    }
    return { ok: true, running: false, hint, total: items.length, items: items.slice(0, limit) };
  }
  if (toolName === 'hub_memory_search') {
    const mode = String(args.mode || 'search').trim().toLowerCase();
    const agents = Object.values(snapshot?.agents || {});
    const mem = createMemoryIndex({ dataDir: DATA_DIR, getAgents: () => agents });
    try {
      let res;
      if (mode === 'search') {
        res = mem.search(args.query, {
          agent: String(args.agent || '').trim(),
          dirs: args.dirs ?? args.dir ?? [],
          limit: args.limit,
          full: Boolean(args.full),
        });
      } else if (mode === 'outline') {
        res = mem.outline({
          agent: String(args.agent || '').trim(),
          path: args.path,
          dirs: args.dirs ?? args.dir ?? [],
        });
      } else if (mode === 'stats') {
        res = mem.stats({
          agent: String(args.agent || '').trim(),
          dirs: args.dirs ?? args.dir ?? [],
          oversizedLines: args.oversizedLines,
        });
      } else {
        res = { ok: false, error: `Unknown memory mode "${mode}" (use "search", "outline", or "stats")` };
      }
      return { ...res, running: false };
    } finally {
      mem.close();
    }
  }
  if (toolName === 'hub_peers' && snapshot) {
    const op = String(args.op || 'list').trim().toLowerCase();
    const queuedByPeer = snapshot.queuedOutboxByPeer || {};
    if (op === 'list' || op === 'status') {
      const peers = (snapshot.peers || []).map((p) => ({
        name: p.name,
        url: p.url,
        tokenMasked: maskToken(p.token),
        enabled: p.enabled !== false,
        remoteNodeName: p.remoteNodeName || '',
        lastSeenAt: p.lastSeenAt ?? null,
        lastError: p.lastError || null,
        queuedCount: Number(queuedByPeer[p.name]) || 0,
      }));
      const fed = snapshot.federation || {};
      const queuedOutbox = Object.values(queuedByPeer).reduce((sum, n) => sum + (Number(n) || 0), 0);
      return {
        ok: true,
        running: false,
        hint,
        count: peers.length,
        federation: {
          enabled: fed.enabled !== false,
          listening: false,
          nodeName: fed.nodeName || '',
          port: fed.port ?? 4189,
          tokenMasked: maskToken(fed.token),
          peerCount: peers.length,
          queuedOutbox,
        },
        peers,
      };
    }
    if (op === 'outbox') {
      const filterPeer = slugify(args.name || args.peer || '');
      const filterStatus = String(args.status || '').trim().toLowerCase();
      const limit = Math.min(500, Math.max(1, Number(args.limit) || 100));
      let items = Array.isArray(snapshot.outbox) ? snapshot.outbox : [];
      if (filterPeer) items = items.filter((i) => i.peerName === filterPeer);
      if (filterStatus) items = items.filter((i) => i.status === filterStatus);
      const sliced = items.slice(0, limit);
      const queuedCount = filterPeer
        ? Number(queuedByPeer[filterPeer]) || 0
        : Object.values(queuedByPeer).reduce((sum, n) => sum + (Number(n) || 0), 0);
      return {
        ok: true,
        running: false,
        hint,
        queuedCount,
        queuedByPeer,
        count: sliced.length,
        items: sliced,
      };
    }
  }
  return { ok: false, running: false, error: hint };
}

// ---------------------------------------------------------------------------
// Compact MCP Response Shapers (HTTP /api/* remains full for Hub Web UI)
// ---------------------------------------------------------------------------
const LEGACY_TOOL_MIGRATION = {
  hub_status: 'await hub.status()',
  hub_register_agent: 'await hub.agents.register({ name, ... })',
  hub_spawn_session: 'await hub.sessions.spawn({ prompt, ... })',
  hub_handoff_agent: 'await hub.agents.handoff({ name, newConversationId, ... })',
  hub_unregister_agent: 'await hub.agents.unregister(name, { archive?, cleanupSchedules? })',
  hub_archive_session: 'await hub.sessions.archive(targetOrOpts, opts?)',
  hub_rename_session: 'await hub.sessions.rename(targetOrOpts, title?)',
  hub_discover_agents: 'await hub.agents.discover({ ... })',
  hub_send_to_agent: 'await hub.agents.send({ target, message, ... })',
  hub_notify_user: 'await hub.notifyUser({ title, message, ... })',
  hub_emit_event: 'await hub.events.emit(topic, { title?, message?, payload? })',
  hub_schedule_create: 'await hub.schedules.create({ name, triggerType, ... })',
  hub_schedule_list: 'await hub.schedules.list({ ... })',
  hub_schedule_manage: 'await hub.schedules.manage(idOrName, op, opts?) (or await hub.schedules.update(idOrName, patch))',
  hub_inbox: 'await hub.inbox.list({ ... }) (or await hub.inbox.get(id))',
  hub_memory_search: 'await hub.memory.search(query, opts?) (or hub.memory.outline(opts?) / hub.memory.stats(opts?))',
  hub_peers: 'await hub.peers.list() (or status(), ping(name?), outbox(filter?), flush(peer?))',
  hub_send_file: 'await hub.peers.sendFile({ peer, sourcePath, ... })',
};

const CODE_MODE_TOOLS = TOOLS.filter((t) => t.name === 'hub_exec');
const EXPOSED_TOOLS = MCP_MODE === 'hybrid' ? TOOLS : CODE_MODE_TOOLS;

const MCP_CODE_MODE_INSTRUCTIONS = [
  'Personal Hub MCP (Code Mode) — use the single `hub_exec({ code, timeoutMs? })` tool to run async JS (`async (hub, env) => { <code> }`) in an isolated VM against local Personal Hub IPC.',
  '- Error contract: SDK methods return `{ ok: false, error }` instead of throwing; wrap calls with `hub.assert(res, label?)` to fail fast.',
  '- Inline docs: call `return hub.help()` or `return hub.help("<namespace>")` anytime for exact parameters, return shapes, and inner item shapes.',
  '- Namespaces: `hub.status()` (counts nested under `status.counts`: agents, onlineAgents, schedules, activeSchedules, watchers, runningWatchers, peers, outboxQueued, notifications, unreadNotifications, inboxMessages, unreadInbox, needsReply; includes local `quota` and cached `peers`), `hub.quota({ includePeers?, fresh? })`, `hub.agents.{discover,register,unregister,handoff,send}`, `hub.sessions.{spawn,archive,rename}`, `hub.schedules.{list,create,update,manage}`, `hub.inbox.{list,get,markRead}`, `hub.memory.{search,outline,stats}`, `hub.peers.{list,status,ping,outbox,flush,sendFile}`, `hub.events.emit`, `hub.notifyUser`, plus read-only `env.{conversationId,projectId,dataDir}`.',
  '- Unwrap response keys (`agents`, `schedules`, `items`, `results`, `files`, `peers`). `hub.inbox.list()` returns full `InboxItem[]` in-VM by default (pass `compact: true` for `CompactInboxItem[]` previews). 24 KB output cap — filter/project in JS before returning.',
].join('\n');

const MCP_INITIALIZE_INSTRUCTIONS = [
  'Personal Hub MCP — quick tool & parameter cheat sheet (compact outputs by default; pass verbose:true or compact:false for full blobs):',
  '- hub_status(): daemon health, counts, federation & outbox status.',
  '- hub_discover_agents({ agentType?, reportsTo?, capability?, workspace?, projectId?, tag?, status?, subscription?, query?, includeHidden?, includePeers?, peer?, fresh?, limit?, offset?, verbose? }): compact agent list by default.',
  '- hub_register_agent({ name, conversationId?, sessionId?, agentType?: "chief-of-staff"|"lead"|"worker", reportsTo?, role?, description?, capabilities?, tags?, subscriptions?, workspace?, projectId?, homeDir?, discoverable?, runtime?, status?, ttlMinutes?, metadata? }): auto-reads ANTIGRAVITY_CONVERSATION_ID/PROJECT_ID.',
  '- hub_spawn_session({ prompt, title?, model?, profile?, projectId?, runtime?, from?, registerAs? }): spawns standalone session.',
  '- hub_handoff_agent({ name, newConversationId|newSessionId, oldConversationId?, reason?, summary?, migrateSchedules? }).',
  '- hub_unregister_agent({ name|sessionId, archive?, cleanupSchedules? }): returns { ok, removed, removedSchedules, archived? }.',
  '- hub_archive_session({ target|sessionId, archived?, unregister?, cleanupSchedules? }).',
  '- hub_rename_session({ target|sessionId, title }).',
  '- hub_send_to_agent({ target|targets, message, from?, title?, kind?: "direct"|"report"|"delegation"|"request"|"onboarding"|"handoff"|"query", threadId?, inReplyTo?, verbose? }): supports "<peer>:<agent>"; returns lean delivery summary unless verbose:true.',
  '- hub_notify_user({ title?, subtitle?, message?, from?, replyTo?, items?, sound?, macos?, threadId? }).',
  '- hub_emit_event({ topic, title?, message?, from?, payload?, notifyUser? }).',
  '- hub_schedule_create({ name, triggerType: "cron"|"once"|"event"|"watcher", enabled?, cron?, timezone?, runAt?, eventTopic?, emitTopic?, command?, args?, cwd?, cooldownSeconds?, action?: "wake_agent"|"new_conversation"|"notify_user"|"emit_event", targetAgent?, runtime?, fallbackNewConversation?, model?, title?, prompt?, sound?, expiresAt? }): cron->cron, once->runAt, event->eventTopic, watcher->command; emit_event uses eventTopic/emitTopic (persisted as schedule.eventTopic; prompt optional).',
  '- hub_schedule_list({ verbose? }): omits full prompt & watcher config unless verbose:true.',
  '- hub_schedule_manage({ id|name, op: "enable"|"disable"|"pause"|"resume"|"update"|"run_now"|"restart"|"delete", ...mutableFieldsForUpdate }).',
  '- hub_inbox({ id?, unreadOnly?, kind?, threadId?, participant?, query?, limit?: 20, verbose? }): standalone tool returns <=240-char previews by default; pass id or verbose:true for full message/payload (inside hub_exec, hub.inbox.list() returns full items in-VM by default so JS can filter before projecting).',
  '- hub_memory_search({ mode?: "search"|"outline"|"stats", query?, agent?, path?, dirs?, limit?, full? }): supports uppercase OR / AND / NOT operators.',
  '- hub_peers({ op?: "status"|"list"|"add"|"remove"|"ping"|"outbox"|"flush", name?, url?, token?, status?, limit? }).',
  '- hub_send_file({ peer, sourcePath, filename?, targetAgent?, threadId?, title?, message?, from? }).',
  '- hub_exec({ code, timeoutMs? }): Hybrid Code Mode — run async JS (`async (hub, env) => { <code> }`) in an isolated VM to chain, filter, and project multiple Hub calls in one turn. Methods return `{ ok: false, error }` (use `hub.assert(res, label?)` to fail fast). SDK: hub.assert(res, label?), hub.help(topic?), hub.status(opts?), hub.quota(opts?), hub.agents.{discover,register,unregister,handoff,send}, hub.sessions.{spawn,archive,rename}, hub.schedules.{list,create,update,manage}, hub.inbox.{list,get,markRead}, hub.memory.{search,outline,stats}, hub.peers.{list,status,ping,outbox,flush,sendFile}, hub.events.emit, hub.notifyUser, plus read-only env.{conversationId,projectId,dataDir}. Inside hub_exec, hub.inbox.list() returns full InboxItem[] by default (pass compact:true for CompactInboxItem[] previews). Always unwrap response keys (`agents`, `schedules`, `items`, `results`, `files`, `peers`).',
].join('\n');

function isVerboseRequested(args = {}) {
  if (!args || typeof args !== 'object') return false;
  if (args.verbose === true || args.verbose === 'true') return true;
  if (args.compact === false || args.compact === 'false') return true;
  return false;
}

function truncateText(val, maxLen = 240) {
  const s = String(val ?? '').trim();
  if (!s || s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function compactAgentRecord(a) {
  if (!a || typeof a !== 'object') return a;
  const out = {
    name: a.name,
    ...(a.peer ? { peer: a.peer } : {}),
    ...(a.remote ? { remote: true } : {}),
    agentType: a.agentType || 'lead',
    ...(a.role ? { role: a.role } : {}),
    status: a.effectiveStatus || a.status || 'online',
    effectiveStatus: a.effectiveStatus || a.status || 'online',
    ...(a.reportsTo ? { reportsTo: a.reportsTo } : {}),
    ...(Array.isArray(a.directReports) ? { directReports: a.directReports } : {}),
    ...(a.conversationId ? { conversationId: a.conversationId } : {}),
    ...(a.homeDir ? { homeDir: a.homeDir } : {}),
    ...(a.description ? { description: truncateText(a.description, 180) } : {}),
    ...(Array.isArray(a.capabilities) && a.capabilities.length ? { capabilities: a.capabilities } : {}),
    ...(Number(a.generation) > 1 ? { generation: Number(a.generation) } : {}),
  };
  return out;
}

function compactInboxItem(item) {
  if (!item || typeof item !== 'object') return item;
  const d = item.delivery && typeof item.delivery === 'object' ? item.delivery : null;
  const compactDelivery = d
    ? {
        ok: Boolean(d.ok),
        ...(d.queued !== undefined ? { queued: Boolean(d.queued) } : {}),
        ...(d.status ? { status: d.status } : {}),
        ...(d.deliveryId ? { deliveryId: d.deliveryId } : {}),
        ...(d.error ? { error: truncateText(d.error, 160) } : {}),
      }
    : undefined;
  return {
    id: item.id,
    kind: item.kind,
    ...(item.messageKind ? { messageKind: item.messageKind } : {}),
    ...(item.topic ? { topic: item.topic } : {}),
    from: item.from,
    to: item.to,
    ...(item.threadId ? { threadId: item.threadId } : {}),
    ...(item.inReplyTo ? { inReplyTo: item.inReplyTo } : {}),
    title: item.title,
    ...(item.subtitle ? { subtitle: item.subtitle } : {}),
    preview: truncateText(item.message, 240),
    read: Boolean(item.read),
    createdAt: item.createdAt,
    ...(Array.isArray(item.items) && item.items.length ? { itemCount: item.items.length } : {}),
    ...(compactDelivery ? { delivery: compactDelivery } : {}),
  };
}

function compactScheduleRecord(s) {
  if (!s || typeof s !== 'object') return s;
  const out = {
    id: s.id,
    name: s.name,
    enabled: Boolean(s.enabled),
    triggerType: s.triggerType,
    ...(s.triggerType === 'cron' ? { cron: s.cron, timezone: s.timezone } : {}),
    ...(s.triggerType === 'once' ? { runAt: s.runAt } : {}),
    ...(s.eventTopic ? { eventTopic: s.eventTopic } : {}),
    action: s.action,
    ...(s.targetAgent ? { targetAgent: s.targetAgent } : {}),
    ...(s.conversationId ? { conversationId: s.conversationId } : {}),
    nextRunAt: s.nextRunAt ?? null,
    runCount: Number(s.runCount) || 0,
    lastRunAt: s.lastRunAt ?? null,
    ...(s.lastBucket ? { lastBucket: s.lastBucket } : {}),
    lastStatus: s.lastStatus ?? null,
    ...(s.lastError ? { lastError: truncateText(s.lastError, 160) } : {}),
    retryCount: Number(s.retryCount) || 0,
    nextRetryAt: s.nextRetryAt ?? null,
    ...(s.expiresAt ? { expiresAt: s.expiresAt } : {}),
    ...(s.watcherState ? { watcherState: s.watcherState } : {}),
    ...(s.watcher?.pid ? { watcherPid: s.watcher.pid } : {}),
  };
  return out;
}

function compactSendSingleResult(res) {
  if (!res || typeof res !== 'object') return res;
  const d = res.delivery && typeof res.delivery === 'object' ? res.delivery : null;
  const err = res.error || d?.error || null;
  const notificationId = res.notification?.id || res.notificationId || null;
  return {
    ok: Boolean(res.ok),
    target: res.target,
    ...(res.conversationId ? { conversationId: res.conversationId } : {}),
    ...(res.sessionId && res.sessionId !== res.conversationId ? { sessionId: res.sessionId } : {}),
    ...(res.runtime ? { runtime: res.runtime } : {}),
    ...(res.remote ? { remote: true, peer: res.peer, agentName: res.agentName } : {}),
    ...(res.kind ? { kind: res.kind } : {}),
    ...(res.topic ? { topic: res.topic } : {}),
    ...(res.threadId ? { threadId: res.threadId } : {}),
    ...(res.inReplyTo ? { inReplyTo: res.inReplyTo } : {}),
    ...(res.queued !== undefined ? { queued: Boolean(res.queued) } : {}),
    ...(res.delivered !== undefined ? { delivered: Boolean(res.delivered) } : {}),
    ...(res.deliveryId ? { deliveryId: res.deliveryId } : {}),
    ...(res.nextRetryAt ? { nextRetryAt: res.nextRetryAt } : {}),
    ...(notificationId ? { notificationId } : {}),
    ...(d?.latencyMs !== undefined ? { latencyMs: d.latencyMs } : {}),
    ...(err ? { error: String(err) } : {}),
  };
}

function formatMcpToolOutput(toolName, out, args = {}) {
  if (!out || typeof out !== 'object') return out;
  if (isVerboseRequested(args)) return out;

  if (toolName === 'hub_discover_agents' && Array.isArray(out.agents)) {
    return { ...out, compact: true, agents: out.agents.map(compactAgentRecord) };
  }
  if (toolName === 'hub_inbox' && Array.isArray(out.items)) {
    if (String(args.id || '').trim()) return out;
    return { ...out, compact: true, items: out.items.map(compactInboxItem) };
  }
  if (toolName === 'hub_schedule_list' && Array.isArray(out.schedules)) {
    return { ...out, compact: true, schedules: out.schedules.map(compactScheduleRecord) };
  }
  if (toolName === 'hub_send_to_agent') {
    if (out.multicast && Array.isArray(out.results)) {
      return {
        ok: Boolean(out.ok),
        multicast: true,
        threadId: out.threadId,
        ...(out.inReplyTo ? { inReplyTo: out.inReplyTo } : {}),
        kind: out.kind,
        topic: out.topic,
        total: out.total,
        sent: out.sent,
        failed: out.failed,
        results: out.results.map(compactSendSingleResult),
      };
    }
    return compactSendSingleResult(out);
  }
  return out;
}

function serializeMcpPayload(out) {
  const compact = JSON.stringify(out);
  if (compact.length <= 400) return JSON.stringify(out, null, 2);
  return compact;
}

// ---------------------------------------------------------------------------
// Minimal Stdio JSON-RPC 2.0 MCP Server (supports newline-delimited JSON)
// ---------------------------------------------------------------------------
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'personal_hub_mcp', version: '2.0.0' },
          instructions: MCP_MODE === 'hybrid' ? MCP_INITIALIZE_INSTRUCTIONS : MCP_CODE_MODE_INSTRUCTIONS,
        },
      });
      return;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: EXPOSED_TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments || {};

      if (toolName === 'hub_exec') {
        const allowAgyEnv = process.env.PERSONAL_HUB_HOST === 'antigravity' || !IS_ISOLATED_NON_AGY_DIR;
        const envSessionId = process.env.PERSONAL_HUB_SESSION_ID || (allowAgyEnv ? process.env.ANTIGRAVITY_CONVERSATION_ID : '');
        const envProjectId = process.env.PERSONAL_HUB_PROJECT_ID || (allowAgyEnv ? process.env.ANTIGRAVITY_PROJECT_ID : '');
        const opToTool = Object.fromEntries(Object.entries(TOOL_TO_OP).map(([t, o]) => [o, t]));
        const execOut = await executeHubCode({
          code: args.code,
          timeoutMs: args.timeoutMs,
          env: {
            conversationId: envSessionId || '',
            projectId: envProjectId || '',
            dataDir: DATA_DIR,
          },
          callOp: async (opName, opParams) => {
            try {
              return await callHubDaemon(opName, opParams);
            } catch {
              if (opName === 'listOutbox') {
                return offlineFallback('hub_peers', { ...opParams, op: 'outbox' });
              }
              const fallbackTool = opToTool[opName] || '';
              return offlineFallback(fallbackTool, opParams);
            }
          },
        });
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: execOut?.ok === false,
            content: [{ type: 'text', text: serializeMcpPayload(execOut) }],
          },
        });
        return;
      }

      if (MCP_MODE !== 'hybrid' && Object.prototype.hasOwnProperty.call(LEGACY_TOOL_MIGRATION, toolName)) {
        const replacement = LEGACY_TOOL_MIGRATION[toolName];
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: `Tool "${toolName}" is disabled in Code Mode. Use hub_exec with: ${replacement} (or set PERSONAL_HUB_MCP_MODE=hybrid to re-enable legacy tools).`,
                  replacement,
                  mode: MCP_MODE,
                }),
              },
            ],
          },
        });
        return;
      }

      const op = TOOL_TO_OP[toolName];
      if (!op) {
        send({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Unknown tool "${toolName}"` }) }] },
        });
        return;
      }
      const callArgs = { ...args };
      const allowAgyEnv = process.env.PERSONAL_HUB_HOST === 'antigravity' || !IS_ISOLATED_NON_AGY_DIR;
      const envSessionId = process.env.PERSONAL_HUB_SESSION_ID || (allowAgyEnv ? process.env.ANTIGRAVITY_CONVERSATION_ID : '');
      const envProjectId = process.env.PERSONAL_HUB_PROJECT_ID || (allowAgyEnv ? process.env.ANTIGRAVITY_PROJECT_ID : '');
      if (toolName === 'hub_register_agent') {
        if (!String(callArgs.conversationId || callArgs.sessionId || '').trim() && envSessionId) {
          callArgs.conversationId = envSessionId;
        }
        if (!String(callArgs.projectId || '').trim() && envProjectId) {
          callArgs.projectId = envProjectId;
        }
      } else if (toolName === 'hub_spawn_session') {
        const regProjectId = typeof callArgs.registerAs === 'object' && callArgs.registerAs && !Array.isArray(callArgs.registerAs)
          ? String(callArgs.registerAs.projectId || '').trim()
          : '';
        if (callArgs.projectId === undefined && !regProjectId && envProjectId) {
          callArgs.projectId = envProjectId;
        }
      } else if (toolName === 'hub_discover_agents') {
        callArgs.compact = !isVerboseRequested(args);
      } else if (toolName === 'hub_inbox') {
        if (callArgs.limit === undefined && !String(callArgs.id || '').trim()) {
          callArgs.limit = 20;
        }
      }
      if (
        envSessionId &&
        ['hub_send_to_agent', 'hub_emit_event', 'hub_notify_user', 'hub_spawn_session', 'hub_send_file', 'hub_archive_session', 'hub_unregister_agent'].includes(toolName) &&
        !String(callArgs.callerConversationId || callArgs.callerSessionId || '').trim()
      ) {
        callArgs.callerConversationId = envSessionId;
      }
      let out;
      try {
        out = await callHubDaemon(op, callArgs);
      } catch {
        out = offlineFallback(toolName, callArgs);
      }
      const formatted = formatMcpToolOutput(toolName, out, args);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: formatted?.ok === false,
          content: [{ type: 'text', text: serializeMcpPayload(formatted) }],
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (true) {
    const nl = buffer.indexOf('\n');
    if (nl === -1) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      handleRequest(msg);
    } catch {
      // Ignore malformed lines
    }
  }
});
process.stdin.resume();
