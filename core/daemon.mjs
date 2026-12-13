#!/usr/bin/env node
// Standalone runtime-agnostic Personal Hub daemon (zero sidecar_sdk dependency).
// Suitable for Claude Code, Codex, Gemini CLI, OpenCode, or headless/localhost dashboard hosts.

import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapter } from '../adapters/index.mjs';
import { isValidTimeZone } from './cron.mjs';
import { createHttpHandler } from './http.mjs';
import { createHub } from './hub.mjs';

const PKG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(PKG_PATH, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function printHelp() {
  const version = readPackageVersion();
  process.stdout.write(
    `personal-hub v${version} — Standalone runtime-agnostic Personal Hub daemon

Usage:
  personal-hub [options]
  node core/daemon.mjs [options]

Options:
  --data-dir <path>      Data directory for state.db (SQLite WAL) & hub.sock (default: ~/.personal-hub)
  --adapter <name>       Runtime adapter: noop | command | antigravity | auto (auto-detected if omitted)
  --http-port <port>     Enable localhost Web UI & REST API on port (0 for ephemeral)
  --http-host <host>     Bind host for HTTP dashboard (default: 127.0.0.1)
  --timezone <iana>      Default IANA timezone for cron schedules (default: host timezone)
  -v, --version          Print version and exit
  -h, --help             Show this help message and exit

Environment variables:
  PERSONAL_HUB_DATA_DIR    Override default data directory (supports leading ~/)
  PERSONAL_HUB_ADAPTER     Default adapter (noop | command | antigravity | auto)
  PERSONAL_HUB_TIMEZONE    Default IANA timezone for cron schedules
  PERSONAL_HUB_HTTP_PORT   Default HTTP dashboard port
  PERSONAL_HUB_HTTP_HOST   Default HTTP dashboard bind host (default: 127.0.0.1)
  PERSONAL_HUB_CMD_SPAWN   Command template for command adapter spawnSession
  PERSONAL_HUB_CMD_SEND    Command template for command adapter sendMessage
  PERSONAL_HUB_CMD_META    Command template for command adapter getSessionMetadata
  PERSONAL_HUB_CMD_QUOTA   Command template for command adapter refreshQuota
  PERSONAL_HUB_CMD_ARCHIVE Command template for command adapter archiveSession
  PERSONAL_HUB_CMD_RENAME  Command template for command adapter renameSession
`
  );
}

function parseArgs(argv) {
  const opts = {};
  const requireNonEmpty = (val, flag) => {
    if (!String(val ?? '').trim()) {
      throw new Error(`${flag} requires a non-empty value`);
    }
    return val;
  };
  const takeValue = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return requireNonEmpty(argv[i + 1], flag);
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
      opts.dataDir = takeValue(i++, '--data-dir');
    } else if (arg.startsWith('--adapter=')) {
      opts.adapter = requireNonEmpty(arg.slice('--adapter='.length), '--adapter');
    } else if (arg === '--adapter') {
      opts.adapter = takeValue(i++, '--adapter');
    } else if (arg.startsWith('--timezone=')) {
      opts.timezone = requireNonEmpty(arg.slice('--timezone='.length), '--timezone');
    } else if (arg === '--timezone') {
      opts.timezone = takeValue(i++, '--timezone');
    } else if (arg.startsWith('--http-port=')) {
      opts.httpPortRaw = requireNonEmpty(arg.slice('--http-port='.length), '--http-port');
    } else if (arg === '--http-port') {
      opts.httpPortRaw = takeValue(i++, '--http-port');
    } else if (arg.startsWith('--http-host=')) {
      opts.httpHost = requireNonEmpty(arg.slice('--http-host='.length), '--http-host');
    } else if (arg === '--http-host') {
      opts.httpHost = takeValue(i++, '--http-host');
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
    } else {
      throw new Error(`Unexpected argument "${arg}". Run with --help for usage.`);
    }
  }
  return opts;
}

function parseHttpPort(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`Invalid HTTP port "${s}" (expected integer 0..65535)`);
  }
  return n;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(2);
}

if (args.help) {
  printHelp();
  process.exit(0);
}
if (args.version) {
  process.stdout.write(`personal-hub v${readPackageVersion()}\n`);
  process.exit(0);
}

function expandHome(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

const dataDir = expandHome(args.dataDir || process.env.PERSONAL_HUB_DATA_DIR || join(homedir(), '.personal-hub'));
let httpPort;
try {
  httpPort = parseHttpPort(args.httpPortRaw ?? process.env.PERSONAL_HUB_HTTP_PORT);
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(2);
}
const timezoneOverride = args.timezone ?? process.env.PERSONAL_HUB_TIMEZONE;
if (timezoneOverride !== undefined && String(timezoneOverride).trim() !== '' && !isValidTimeZone(timezoneOverride)) {
  process.stderr.write(`Error: Invalid timeZone "${timezoneOverride}" (use an IANA timezone like "America/New_York" or "UTC")\n`);
  process.exit(2);
}
const httpHost = String(args.httpHost || process.env.PERSONAL_HUB_HTTP_HOST || '127.0.0.1').trim() || '127.0.0.1';
let adapter;
try {
  adapter = createAdapter(args.adapter);
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(2);
}

let httpServer = null;
const hub = createHub({
  dataDir,
  defaultDataDir: join(homedir(), '.personal-hub'),
  adapter,
  timezone: timezoneOverride ? String(timezoneOverride).trim() : undefined,
  onExit: (code) => {
    try { httpServer?.close(); } catch {}
    process.exit(code);
  },
});

try {
  await hub.startIpcServer();
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
}

hub.startScheduler({ initialDelayMs: 3000 });

if (httpPort !== null) {
  const handler = createHttpHandler(hub);
  httpServer = createHttpServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
    });
  });
  httpServer.on('error', (err) => {
    process.stderr.write(`Error: Failed to bind HTTP dashboard on ${httpHost}:${httpPort}: ${err.message}\n`);
    hub.stop({ flush: false });
    process.exit(1);
  });
  httpServer.listen(httpPort, httpHost, () => {
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : httpPort;
    hub.addLog(`Standalone Web UI & HTTP API listening at http://${httpHost}:${port}`);
  });
}

hub.addLog(`Standalone Personal Hub daemon started (adapter: ${adapter.name}, data: ${hub.getDataDir()})`);
