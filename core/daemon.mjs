#!/usr/bin/env node
// Standalone runtime-agnostic Personal Hub daemon (zero sidecar_sdk dependency).
// Suitable for Claude Code, Codex, Gemini CLI, OpenCode, or headless/localhost dashboard hosts.

import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { homedir, hostname as osHostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapter } from '../adapters/index.mjs';
import { isValidTimeZone } from './cron.mjs';
import {
  DEFAULT_FEDERATION_HOST,
  DEFAULT_FEDERATION_PORT,
  defaultAdvertisedUrl,
  defaultNodeName,
  fetchPeerInfo,
  formatPairingPin,
  generateFederationToken,
  maskToken,
  normalizeHostOrUrl,
  normalizePeerUrl,
  pairWithPeerPin,
  sanitizeNodeName,
  sanitizePeerSlug,
  scanNearbyHubs,
} from './federation.mjs';
import { createHttpHandler } from './http.mjs';
import { createHub, probeLiveDaemon } from './hub.mjs';
import { createMemoryIndex } from './memory.mjs';
import { createStore, readStoreSnapshot } from './store.mjs';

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
  personal-hub memory <search|outline|stats> [options]
  personal-hub peer <init|show-pair|pair|join|scan|add|list|ping|remove|send-file|transfers> [options]
  node core/daemon.mjs [options]

Memory CLI Subcommands:
  personal-hub memory search "<query>" [--agent <name>] [--dir <path>] [--limit N] [--full] [--json]
  personal-hub memory outline [--agent <name>] [--path <file>] [--dir <path>] [--json]
  personal-hub memory stats [--agent <name>] [--dir <path>] [--json]

Peer Federation CLI Subcommands:
  personal-hub peer init [--name <slug>] [--port <N>] [--host <addr>] [--disable] [--rotate-token]
  personal-hub peer show-pair [--json]
  personal-hub peer pair [--ttl <sec>] [--json]
  personal-hub peer join <host-or-url> <6-digit-pin> [--name <alias>] [--json]
  personal-hub peer scan [--timeout <ms>] [--json]
  personal-hub peer add <name> --url <http(s)://host:port> --token <token> [--no-ping]
  personal-hub peer list [--json]
  personal-hub peer ping [name] [--json]
  personal-hub peer remove <name>
  personal-hub peer send-file <peer> <path> [--to <agent>] [--thread <id>] [--title <text>] [--name <filename>] [--json]
  personal-hub peer transfers [--limit <N>] [--json]

Options:
  --data-dir <path>      Data directory for state.db (SQLite WAL) & hub.sock (default: ~/.personal-hub)
  --adapter <name>       Runtime adapter: noop | command | antigravity | auto (auto-detected if omitted)
  --http-port <port>     Enable localhost Web UI & REST API on port (0 for ephemeral)
  --http-host <host>     Bind host for HTTP dashboard (default: 127.0.0.1)
  --timezone <iana>      Default IANA timezone for cron schedules (default: host timezone)
  -v, --version          Print version and exit
  -h, --help             Show this help message and exit

Environment variables:
  PERSONAL_HUB_DATA_DIR             Override default data directory (supports leading ~/)
  PERSONAL_HUB_MEMORY_DIRS          Colon-separated extra Markdown directories for memory search
  PERSONAL_HUB_FEDERATION_ENABLED   Enable/disable federation listener (default: true; set 0 to disable)
  PERSONAL_HUB_FEDERATION_PORT      Federation listener port (default: 4189; 0 for ephemeral)
  PERSONAL_HUB_FEDERATION_HOST      Federation bind host (default: :: dual-stack)
  PERSONAL_HUB_FEDERATION_NAME      Override local federation node name
  PERSONAL_HUB_FEDERATION_TOKEN     Override local federation Bearer token
  PERSONAL_HUB_FEDERATION_DISCOVERY Enable/disable UDP LAN discovery (default: true; set 0 to disable)
  PERSONAL_HUB_ADAPTER              Default adapter (noop | command | antigravity | auto)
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

function expandHome(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function resolveMemoryDataDir(explicitDir) {
  if (explicitDir) return expandHome(explicitDir);
  if (process.env.PERSONAL_HUB_DATA_DIR) return expandHome(process.env.PERSONAL_HUB_DATA_DIR);
  const standaloneDir = join(homedir(), '.personal-hub');
  const agyDir = join(homedir(), '.gemini', 'antigravity', 'personal-hub');
  if (
    existsSync(join(standaloneDir, 'hub.sock')) ||
    existsSync(join(standaloneDir, 'state.db')) ||
    existsSync(join(standaloneDir, 'state.json'))
  ) {
    return standaloneDir;
  }
  if (
    existsSync(join(agyDir, 'hub.sock')) ||
    existsSync(join(agyDir, 'state.db')) ||
    existsSync(join(agyDir, 'state.json'))
  ) {
    return agyDir;
  }
  return standaloneDir;
}

function printMemoryHelp() {
  process.stdout.write(
    `personal-hub memory — Incremental SQLite FTS5 Markdown memory query tool

Usage:
  personal-hub memory search "<query>" [--agent <name>] [--dir <path>] [--data-dir <path>] [--limit N] [--full] [--json]
  personal-hub memory outline [--agent <name>] [--path <file>] [--dir <path>] [--data-dir <path>] [--json]
  personal-hub memory stats [--agent <name>] [--dir <path>] [--data-dir <path>] [--json]

Options:
  --agent <name>         Filter to a specific registered agent's homeDir
  --dir <path>           Include an extra Markdown directory (repeatable; expands ~/)
  --path <file>          Filter outline to a matching relative or absolute path
  --limit <N>            Max search results (default: 10, max: 50)
  --full                 Include full section body text in search results
  --data-dir <path>      Personal Hub data directory (default: auto-detected)
  --json                 Output structured JSON
  -h, --help             Show this help message and exit
`
  );
}

function runMemoryCli(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    printMemoryHelp();
    process.exit(0);
  }
  const sub = String(argv[0] || '').trim().toLowerCase();
  if (!['search', 'outline', 'stats'].includes(sub)) {
    process.stderr.write(`Error: Unknown memory subcommand "${argv[0]}". Expected search, outline, or stats.\n`);
    process.exit(2);
  }

  const opts = { dirs: [], full: false, json: false, positionals: [] };
  const requireVal = (val, flag) => {
    if (!String(val ?? '').trim()) throw new Error(`${flag} requires a non-empty value`);
    return val;
  };
  const takeVal = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return requireVal(argv[i + 1], flag);
  };

  try {
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === '-h' || a === '--help') {
        printMemoryHelp();
        process.exit(0);
      } else if (a === '--json') {
        opts.json = true;
      } else if (a === '--full') {
        opts.full = true;
      } else if (a.startsWith('--agent=')) {
        opts.agent = requireVal(a.slice('--agent='.length), '--agent');
      } else if (a === '--agent') {
        opts.agent = takeVal(i++, '--agent');
      } else if (a.startsWith('--dir=')) {
        opts.dirs.push(requireVal(a.slice('--dir='.length), '--dir'));
      } else if (a === '--dir') {
        opts.dirs.push(takeVal(i++, '--dir'));
      } else if (a.startsWith('--path=')) {
        opts.path = requireVal(a.slice('--path='.length), '--path');
      } else if (a === '--path') {
        opts.path = takeVal(i++, '--path');
      } else if (a.startsWith('--data-dir=')) {
        opts.dataDir = requireVal(a.slice('--data-dir='.length), '--data-dir');
      } else if (a === '--data-dir') {
        opts.dataDir = takeVal(i++, '--data-dir');
      } else if (a.startsWith('--to=')) {
        opts.to = requireVal(a.slice('--to='.length), '--to');
      } else if (a === '--to') {
        opts.to = takeVal(i++, '--to');
      } else if (a.startsWith('--thread=')) {
        opts.thread = requireVal(a.slice('--thread='.length), '--thread');
      } else if (a === '--thread') {
        opts.thread = takeVal(i++, '--thread');
      } else if (a.startsWith('--title=')) {
        opts.title = requireVal(a.slice('--title='.length), '--title');
      } else if (a === '--title') {
        opts.title = takeVal(i++, '--title');
      } else if (a.startsWith('--message=')) {
        opts.message = requireVal(a.slice('--message='.length), '--message');
      } else if (a === '--message') {
        opts.message = takeVal(i++, '--message');
      } else if (a.startsWith('--from=')) {
        opts.from = requireVal(a.slice('--from='.length), '--from');
      } else if (a === '--from') {
        opts.from = takeVal(i++, '--from');
      } else if (a.startsWith('--limit=')) {
        opts.limit = Number(requireVal(a.slice('--limit='.length), '--limit'));
      } else if (a === '--limit') {
        opts.limit = Number(takeVal(i++, '--limit'));
      } else if (a.startsWith('--limit=')) {
        opts.limit = Number(requireVal(a.slice('--limit='.length), '--limit'));
      } else if (a === '--limit') {
        opts.limit = Number(takeVal(i++, '--limit'));
      } else if (a.startsWith('-')) {
        throw new Error(`Unknown option "${a}". Run "personal-hub memory --help" for usage.`);
      } else {
        opts.positionals.push(a);
      }
    }
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }

  const memDataDir = resolveMemoryDataDir(opts.dataDir);
  let snapshot = null;
  try {
    snapshot = readStoreSnapshot(memDataDir);
  } catch {}
  const agents = Object.values(snapshot?.agents || {});
  const mem = createMemoryIndex({ dataDir: memDataDir, getAgents: () => agents });

  let result;
  try {
    if (sub === 'search') {
      const query = opts.positionals.join(' ').trim();
      if (!query) {
        process.stderr.write('Error: search requires a non-empty <query>. Run "personal-hub memory --help".\n');
        process.exit(2);
      }
      result = mem.search(query, {
        agent: opts.agent || '',
        dirs: opts.dirs,
        limit: opts.limit,
        full: opts.full,
      });
    } else if (sub === 'outline') {
      result = mem.outline({
        agent: opts.agent || '',
        path: opts.path || opts.positionals[0] || '',
        dirs: opts.dirs,
      });
    } else {
      result = mem.stats({
        agent: opts.agent || '',
        dirs: opts.dirs,
      });
    }
  } finally {
    mem.close();
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exit(result.ok === false ? 1 : 0);
  }

  if (result.ok === false) {
    process.stderr.write(`Error: ${result.error}\n`);
    process.exit(1);
  }

  if (sub === 'search') {
    if (!result.results.length) {
      process.stdout.write(`No matches for "${result.query}" (${result.sync.scopedFiles} file(s) checked).\n`);
      process.exit(0);
    }
    process.stdout.write(
      `Found ${result.total} match(es) for "${result.query}" (showing ${result.count}${result.fallbackOr ? ', OR fallback' : ''}):\n\n`
    );
    for (const r of result.results) {
      const owner = r.agent ? `@${r.agent}:` : '';
      process.stdout.write(`- ${owner}${r.relPath}:${r.startLine}-${r.endLine}  [${r.headingPath}] (score ${r.score})\n`);
      if (r.tags.length) process.stdout.write(`  tags: ${r.tags.join(', ')}\n`);
      if (opts.full && r.body !== undefined) {
        process.stdout.write(`  ${r.body.replace(/\n/g, '\n  ')}\n`);
      } else if (r.snippet) {
        process.stdout.write(`  ${r.snippet}\n`);
      }
    }
    process.exit(0);
  }

  if (sub === 'outline') {
    if (!result.files.length) {
      process.stdout.write('No matching Markdown memory files found.\n');
      process.exit(0);
    }
    for (const f of result.files) {
      const owner = f.agent ? `@${f.agent}:` : '';
      process.stdout.write(`${owner}${f.relPath} (${f.lineCount} lines, ${f.size} B)\n`);
      for (const s of f.sections) {
        const indent = '  '.repeat(Math.max(1, s.level || 1));
        process.stdout.write(`${indent}${s.heading} (L${s.startLine}-${s.endLine}, ${s.bytes} B)\n`);
      }
    }
    process.exit(0);
  }

  process.stdout.write(
    `Memory stats: ${result.totalFiles} file(s), ${result.totalSections} section(s), ${result.totalLines} lines, ${result.totalBytes} B\n`
  );
  for (const a of result.byAgent) {
    process.stdout.write(`  - ${a.label}: ${a.files} file(s), ${a.sections} section(s), ${a.lines} lines\n`);
  }
  if (result.advisories.length) {
    process.stdout.write('\nAdvisories:\n');
    for (const adv of result.advisories) {
      const owner = adv.agent ? `@${adv.agent}:` : '';
      process.stdout.write(`  - ${owner}${adv.relPath}: ${adv.recommendation}\n`);
    }
  }
  process.exit(0);
}

if (process.argv[2] === 'memory') {
  runMemoryCli(process.argv.slice(3));
}

function callLiveDaemonRpc(sockPath, op, params = {}, timeoutMs = 15000) {
  return new Promise((resolvePromise, reject) => {
    const payload = JSON.stringify({ op, params });
    const req = httpRequest(
      {
        socketPath: sockPath,
        path: '/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try { resolvePromise(JSON.parse(data || '{}')); }
          catch { reject(new Error(`Invalid JSON from daemon: ${data.slice(0, 200)}`)); }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Daemon IPC timeout')));
    req.write(payload);
    req.end();
  });
}

function printPeerHelp() {
  process.stdout.write(
    `personal-hub peer — Hub-to-Hub federation & TV-style 6-digit PIN mutual pairing

Usage:
  personal-hub peer init [--name <slug>] [--port <N>] [--host <addr>] [--disable] [--rotate-token] [--data-dir <path>] [--json]
  personal-hub peer show-pair [--data-dir <path>] [--json]
  personal-hub peer pair [--ttl <sec>] [--data-dir <path>] [--json]
  personal-hub peer join <host-or-url> <6-digit-pin> [--name <alias>] [--data-dir <path>] [--json]
  personal-hub peer scan [--timeout <ms>] [--data-dir <path>] [--json]
  personal-hub peer add <name> --url <http(s)://host:port> --token <token> [--no-ping] [--data-dir <path>] [--json]
  personal-hub peer list [--data-dir <path>] [--json]
  personal-hub peer ping [name] [--data-dir <path>] [--json]
  personal-hub peer remove <name> [--data-dir <path>] [--json]
  personal-hub peer send-file <peer> <path> [--to <agent>] [--thread <id>] [--title <text>] [--message <text>] [--name <filename>] [--data-dir <path>] [--json]
  personal-hub peer transfers [--limit <N>] [--data-dir <path>] [--json]

Options:
  --data-dir <path>      Personal Hub data directory (default: auto-detected)
  --json                 Output structured JSON
  -h, --help             Show this help message and exit
`
  );
}

function advertisedPeerUrl(cfgHost, port) {
  return defaultAdvertisedUrl({ host: cfgHost, port });
}

async function runPeerCli(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    printPeerHelp();
    process.exit(0);
  }
  const sub = String(argv[0] || '').trim().toLowerCase();
  const validSubs = ['init', 'show-pair', 'pair', 'join', 'scan', 'add', 'list', 'ping', 'remove', 'delete', 'send-file', 'transfers'];
  if (!validSubs.includes(sub)) {
    process.stderr.write(`Error: Unknown peer subcommand "${argv[0]}". Run "personal-hub peer --help".\n`);
    process.exit(2);
  }

  const opts = { json: false, ping: true, disable: false, rotateToken: false, positionals: [] };
  const requireVal = (val, flag) => {
    if (!String(val ?? '').trim()) throw new Error(`${flag} requires a non-empty value`);
    return val;
  };
  const takeVal = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return requireVal(argv[i + 1], flag);
  };

  try {
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === '-h' || a === '--help') {
        printPeerHelp();
        process.exit(0);
      } else if (a === '--json') {
        opts.json = true;
      } else if (a === '--no-ping') {
        opts.ping = false;
      } else if (a === '--disable') {
        opts.disable = true;
      } else if (a === '--rotate-token') {
        opts.rotateToken = true;
      } else if (a.startsWith('--name=')) {
        opts.name = requireVal(a.slice('--name='.length), '--name');
      } else if (a === '--name') {
        opts.name = takeVal(i++, '--name');
      } else if (a.startsWith('--url=')) {
        opts.url = requireVal(a.slice('--url='.length), '--url');
      } else if (a === '--url') {
        opts.url = takeVal(i++, '--url');
      } else if (a.startsWith('--token=')) {
        opts.token = requireVal(a.slice('--token='.length), '--token');
      } else if (a === '--token') {
        opts.token = takeVal(i++, '--token');
      } else if (a.startsWith('--port=')) {
        opts.port = Number(requireVal(a.slice('--port='.length), '--port'));
      } else if (a === '--port') {
        opts.port = Number(takeVal(i++, '--port'));
      } else if (a.startsWith('--host=')) {
        opts.host = requireVal(a.slice('--host='.length), '--host');
      } else if (a === '--host') {
        opts.host = takeVal(i++, '--host');
      } else if (a.startsWith('--ttl=')) {
        opts.ttl = Number(requireVal(a.slice('--ttl='.length), '--ttl'));
      } else if (a === '--ttl') {
        opts.ttl = Number(takeVal(i++, '--ttl'));
      } else if (a.startsWith('--timeout=')) {
        opts.timeout = Number(requireVal(a.slice('--timeout='.length), '--timeout'));
      } else if (a === '--timeout') {
        opts.timeout = Number(takeVal(i++, '--timeout'));
      } else if (a.startsWith('--data-dir=')) {
        opts.dataDir = requireVal(a.slice('--data-dir='.length), '--data-dir');
      } else if (a === '--data-dir') {
        opts.dataDir = takeVal(i++, '--data-dir');
      } else if (a.startsWith('--to=')) {
        opts.to = requireVal(a.slice('--to='.length), '--to');
      } else if (a === '--to') {
        opts.to = takeVal(i++, '--to');
      } else if (a.startsWith('--thread=')) {
        opts.thread = requireVal(a.slice('--thread='.length), '--thread');
      } else if (a === '--thread') {
        opts.thread = takeVal(i++, '--thread');
      } else if (a.startsWith('--title=')) {
        opts.title = requireVal(a.slice('--title='.length), '--title');
      } else if (a === '--title') {
        opts.title = takeVal(i++, '--title');
      } else if (a.startsWith('--message=')) {
        opts.message = requireVal(a.slice('--message='.length), '--message');
      } else if (a === '--message') {
        opts.message = takeVal(i++, '--message');
      } else if (a.startsWith('--from=')) {
        opts.from = requireVal(a.slice('--from='.length), '--from');
      } else if (a === '--from') {
        opts.from = takeVal(i++, '--from');
      } else if (a.startsWith('--limit=')) {
        opts.limit = Number(requireVal(a.slice('--limit='.length), '--limit'));
      } else if (a === '--limit') {
        opts.limit = Number(takeVal(i++, '--limit'));
      } else if (a.startsWith('-')) {
        throw new Error(`Unknown option "${a}". Run "personal-hub peer --help".`);
      } else {
        opts.positionals.push(a);
      }
    }
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }

  const peerDataDir = resolveMemoryDataDir(opts.dataDir);
  const sockPath = join(peerDataDir, 'hub.sock');
  const liveProbe = await probeLiveDaemon(sockPath);

  if (sub === 'init' || sub === 'show-pair') {
    const store = createStore({ dataDir: peerDataDir });
    let cfg = {};
    try {
      const raw = store.getMeta('federation_config');
      if (raw) cfg = JSON.parse(raw) || {};
    } catch {}
    if (sub === 'init') {
      cfg.enabled = opts.disable ? false : true;
      cfg.nodeName = opts.name ? sanitizeNodeName(opts.name) : sanitizeNodeName(cfg.nodeName || defaultNodeName());
      cfg.host = opts.host ? String(opts.host).trim() : (cfg.host || DEFAULT_FEDERATION_HOST);
      if (opts.port !== undefined) {
        if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
          store.close({ checkpoint: false });
          process.stderr.write('Error: --port must be an integer between 0 and 65535\n');
          process.exit(2);
        }
        cfg.port = opts.port;
      } else if (!Number.isInteger(Number(cfg.port))) {
        cfg.port = DEFAULT_FEDERATION_PORT;
      }
      if (opts.rotateToken || !cfg.token || String(cfg.token).length < 16) {
        cfg.token = generateFederationToken();
      }
      cfg.updatedAt = Date.now();
      store.setMeta('federation_config', JSON.stringify(cfg));
    } else {
      let changed = false;
      if (typeof cfg.enabled !== 'boolean') { cfg.enabled = true; changed = true; }
      if (!cfg.nodeName) { cfg.nodeName = defaultNodeName(); changed = true; }
      if (!cfg.host) { cfg.host = DEFAULT_FEDERATION_HOST; changed = true; }
      if (!Number.isInteger(Number(cfg.port))) { cfg.port = DEFAULT_FEDERATION_PORT; changed = true; }
      if (!cfg.token || String(cfg.token).length < 16) { cfg.token = generateFederationToken(); changed = true; }
      if (changed) {
        cfg.updatedAt = Date.now();
        store.setMeta('federation_config', JSON.stringify(cfg));
      }
    }
    store.close({ checkpoint: true });

    let liveInfo = null;
    if (liveProbe.alive && sub === 'show-pair') {
      try { liveInfo = await callLiveDaemonRpc(sockPath, 'getPairInfo', {}); } catch {}
    }
    const activePort = liveInfo?.port ?? cfg.port;
    const url = liveInfo?.url || advertisedPeerUrl(cfg.host, activePort);
    const token = liveInfo?.token || cfg.token;
    const nodeName = liveInfo?.nodeName || cfg.nodeName;
    const pairCommand = `personal-hub peer add ${nodeName} --url ${url} --token ${token}`;
    const out = {
      ok: true,
      nodeName,
      enabled: cfg.enabled,
      host: cfg.host,
      port: activePort,
      url,
      token,
      pairCommand,
      daemonRunning: liveProbe.alive,
    };
    if (opts.json) {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      process.exit(0);
    }
    process.stdout.write(`Federation node: ${nodeName} (${cfg.enabled ? 'enabled' : 'disabled'})\n`);
    process.stdout.write(`Listener: ${cfg.host}:${activePort} (${url})\n`);
    if (cfg.enabled) {
      process.stdout.write(`\nRun on another machine to pair:\n  ${pairCommand}\n`);
    }
    if (sub === 'init' && liveProbe.alive) {
      process.stdout.write('\nNote: Reload the running Personal Hub daemon to apply listener/token changes.\n');
    }
    process.exit(0);
  }

  if (sub === 'pair') {
    if (!liveProbe.alive) {
      process.stderr.write('Error: Personal Hub daemon must be running to open a live 6-digit PIN pairing window.\n');
      process.exit(1);
    }
    const res = await callLiveDaemonRpc(sockPath, 'openPairing', {
      ttlMs: opts.ttl ? opts.ttl * 1000 : undefined,
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error || 'Failed to open pairing window'}\n`);
      process.exit(1);
    }
    process.stdout.write(`Pairing open for ${res.ttlSeconds}s (single-use, max ${res.attemptsRemaining} attempts)\n\n`);
    process.stdout.write(`  PIN:   ${res.pinFormatted}\n`);
    process.stdout.write(`  Host:  ${res.host}:${res.port} (${res.url})\n`);
    process.stdout.write(`  Node:  ${res.nodeName}\n\n`);
    process.stdout.write(`On the other machine, run:\n  personal-hub peer join ${res.host}:${res.port} ${res.pin}\n`);
    process.exit(0);
  }

  if (sub === 'scan') {
    let res;
    if (liveProbe.alive) {
      res = await callLiveDaemonRpc(sockPath, 'scanPeers', { timeoutMs: opts.timeout || 1500 });
    } else {
      const hubs = await scanNearbyHubs({ timeoutMs: opts.timeout || 1500 });
      res = { ok: true, count: hubs.length, hubs };
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.hubs?.length) {
      process.stdout.write('No nearby Personal Hub nodes discovered on the local LAN.\n');
      process.exit(0);
    }
    process.stdout.write(`Discovered ${res.hubs.length} nearby Personal Hub(s):\n`);
    for (const h of res.hubs) {
      const tag = h.pairingOpen ? ' [PAIRING OPEN]' : '';
      const paired = h.alreadyPaired ? ' (paired)' : '';
      process.stdout.write(`  - ${h.nodeName}  ${h.url} (ip ${h.ip})${tag}${paired}\n`);
    }
    process.exit(0);
  }

  if (sub === 'join') {
    const targetHost = opts.url || opts.host || opts.positionals[0] || '';
    const pin = opts.positionals[opts.url || opts.host ? 0 : 1] || '';
    if (!targetHost || !pin) {
      process.stderr.write('Error: Usage: personal-hub peer join <host-or-url> <6-digit-pin>\n');
      process.exit(2);
    }
    let res;
    if (liveProbe.alive) {
      res = await callLiveDaemonRpc(sockPath, 'joinPeer', {
        url: targetHost,
        pin,
        name: opts.name,
      });
    } else {
      const norm = normalizeHostOrUrl(targetHost);
      if (!norm.ok) {
        process.stderr.write(`Error: ${norm.error}\n`);
        process.exit(2);
      }
      const cleanPin = String(pin).replace(/[\s-]+/g, '').trim();
      const store = createStore({ dataDir: peerDataDir });
      let cfg = {};
      try { const raw = store.getMeta('federation_config'); if (raw) cfg = JSON.parse(raw) || {}; } catch {}
      const nodeName = sanitizeNodeName(cfg.nodeName || defaultNodeName());
      const token = cfg.token && cfg.token.length >= 16 ? cfg.token : generateFederationToken();
      const port = Number.isInteger(Number(cfg.port)) ? Number(cfg.port) : DEFAULT_FEDERATION_PORT;
      const host = cfg.host || DEFAULT_FEDERATION_HOST;
      if (!cfg.token) {
        store.setMeta('federation_config', JSON.stringify({ enabled: true, nodeName, host, port, token, updatedAt: Date.now() }));
      }
      const selfUrl = advertisedPeerUrl(host, port);
      const remote = await pairWithPeerPin(norm.url, { pin: cleanPin, name: nodeName, url: selfUrl, token });
      if (!remote.ok || !remote.data?.ok) {
        store.close({ checkpoint: false });
        res = { ok: false, error: remote.error || remote.data?.error || 'PIN pairing failed' };
      } else {
        const peerName = sanitizePeerSlug(opts.name || remote.data.name || '');
        const peer = {
          name: peerName,
          url: norm.url,
          token: String(remote.data.token || ''),
          enabled: true,
          remoteNodeName: sanitizeNodeName(remote.data.name || peerName),
          lastSeenAt: Date.now(),
          lastError: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        store.upsertPeer(peer);
        store.close({ checkpoint: true });
        res = {
          ok: true,
          paired: true,
          peer: { name: peer.name, url: peer.url, tokenMasked: maskToken(peer.token), remoteNodeName: peer.remoteNodeName },
        };
      }
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`);
      process.exit(1);
    }
    process.stdout.write(`Mutually paired with peer "${res.peer.name}" (${res.peer.url}).\n`);
    process.exit(0);
  }

  if (sub === 'add') {
    const peerName = opts.name || opts.positionals[0] || '';
    if (!peerName || !opts.url || !opts.token) {
      process.stderr.write('Error: Usage: personal-hub peer add <name> --url <http(s)://host:port> --token <token>\n');
      process.exit(2);
    }
    let res;
    if (liveProbe.alive) {
      res = await callLiveDaemonRpc(sockPath, 'peers', {
        op: 'add',
        name: peerName,
        url: opts.url,
        token: opts.token,
        ping: opts.ping,
      });
    } else {
      const slug = sanitizePeerSlug(peerName);
      const urlRes = normalizePeerUrl(opts.url);
      if (!slug || !urlRes.ok) {
        process.stderr.write(`Error: ${!slug ? 'Valid peer name is required' : urlRes.error}\n`);
        process.exit(2);
      }
      const peer = {
        name: slug,
        url: urlRes.url,
        token: String(opts.token).trim(),
        enabled: true,
        remoteNodeName: '',
        lastSeenAt: null,
        lastError: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      let ping = null;
      if (opts.ping) {
        const info = await fetchPeerInfo(peer, { timeoutMs: 3000 });
        if (info.ok && info.data?.ok !== false) {
          peer.lastSeenAt = Date.now();
          if (info.data?.nodeName) peer.remoteNodeName = sanitizeNodeName(info.data.nodeName);
          ping = { ok: true, latencyMs: info.latencyMs, remoteNodeName: peer.remoteNodeName };
        } else {
          peer.lastError = info.error || 'Unreachable';
          ping = { ok: false, latencyMs: info.latencyMs, error: peer.lastError };
        }
      }
      const store = createStore({ dataDir: peerDataDir });
      store.upsertPeer(peer);
      store.close({ checkpoint: true });
      res = {
        ok: true,
        peer: { name: peer.name, url: peer.url, tokenMasked: maskToken(peer.token), remoteNodeName: peer.remoteNodeName, lastError: peer.lastError },
        ...(ping ? { ping } : {}),
      };
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`);
      process.exit(1);
    }
    process.stdout.write(`Peer "${res.peer.name}" saved (${res.peer.url}, token ${res.peer.tokenMasked}).\n`);
    if (res.ping) {
      process.stdout.write(
        res.ping.ok
          ? `Ping ok (${res.ping.latencyMs}ms, node "${res.ping.remoteNodeName || res.peer.name}").\n`
          : `Ping warning: ${res.ping.error}\n`
      );
    }
    process.exit(0);
  }

  if (sub === 'remove' || sub === 'delete') {
    const peerName = opts.name || opts.positionals[0] || '';
    if (!peerName) {
      process.stderr.write('Error: Usage: personal-hub peer remove <name>\n');
      process.exit(2);
    }
    let res;
    if (liveProbe.alive) {
      res = await callLiveDaemonRpc(sockPath, 'peers', { op: 'remove', name: peerName });
    } else {
      const slug = sanitizePeerSlug(peerName);
      const store = createStore({ dataDir: peerDataDir });
      const existing = store.getPeer(slug);
      if (!existing) {
        store.close({ checkpoint: false });
        res = { ok: false, error: `Peer "${slug}" not found` };
      } else {
        store.deletePeer(existing.name);
        store.close({ checkpoint: true });
        res = { ok: true, removed: existing.name };
      }
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error}\n`);
      process.exit(1);
    }
    process.stdout.write(`Removed peer "${res.removed}".\n`);
    process.exit(0);
  }

  if (sub === 'list') {
    let res;
    if (liveProbe.alive) {
      res = await callLiveDaemonRpc(sockPath, 'peers', { op: 'list' });
    } else {
      const snap = readStoreSnapshot(peerDataDir);
      const peers = (snap?.peers || []).map((p) => ({
        name: p.name,
        url: p.url,
        tokenMasked: maskToken(p.token),
        enabled: p.enabled !== false,
        remoteNodeName: p.remoteNodeName || '',
        lastSeenAt: p.lastSeenAt ?? null,
        lastError: p.lastError || null,
      }));
      res = { ok: true, count: peers.length, peers };
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.peers?.length) {
      process.stdout.write('No peer hubs configured.\n');
      process.exit(0);
    }
    for (const p of res.peers) {
      const st = p.lastError ? `error: ${p.lastError}` : (p.lastSeenAt ? 'online' : 'unverified');
      process.stdout.write(`- ${p.name}  ${p.url}  (${st}, token ${p.tokenMasked})\n`);
    }
    process.exit(0);
  }

  if (sub === 'send-file') {
    const peerArg = opts.positionals[0] || '';
    const fileArg = opts.positionals[1] || '';
    if (!peerArg || !fileArg) {
      process.stderr.write('Error: Usage: personal-hub peer send-file <peer> <path> [--to <agent>] [--thread <id>] [--title <text>] [--name <filename>]\n');
      process.exit(2);
    }
    if (!liveProbe.alive) {
      process.stderr.write('Error: Personal Hub daemon must be running to stream files via "personal-hub peer send-file".\n');
      process.exit(1);
    }
    const res = await callLiveDaemonRpc(
      sockPath,
      'sendFile',
      {
        peer: peerArg,
        sourcePath: fileArg,
        ...(opts.name ? { filename: opts.name } : {}),
        ...(opts.to ? { targetAgent: opts.to } : {}),
        ...(opts.thread ? { threadId: opts.thread } : {}),
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.message ? { message: opts.message } : {}),
        ...(opts.from ? { from: opts.from } : {}),
      },
      10 * 60 * 1000
    );
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.ok) {
      process.stderr.write(`Error: ${res.error || 'File transfer failed'}\n`);
      process.exit(1);
    }
    process.stdout.write(`Sent "${res.filename}" (${res.bytes} B, sha256 ${res.sha256.slice(0, 12)}…) to ${res.peer} in ${res.latencyMs}ms.\n`);
    if (res.remotePath) process.stdout.write(`Remote path: ${res.remotePath}\n`);
    if (res.targetAgent) process.stdout.write(`Target agent @${res.targetAgent}: ${res.delivered ? 'notified' : 'not delivered'}\n`);
    process.exit(0);
  }

  if (sub === 'transfers') {
    let res;
    if (liveProbe.alive) {
      res = await callLiveDaemonRpc(sockPath, 'listTransfers', { limit: opts.limit || 50 });
    } else {
      const snap = readStoreSnapshot(peerDataDir);
      const list = (snap?.transfers || []).slice(0, Math.min(200, Math.max(1, Number(opts.limit || 50))));
      res = { ok: true, count: list.length, transfers: list };
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.transfers?.length) {
      process.stdout.write('No federation file transfers recorded.\n');
      process.exit(0);
    }
    for (const t of res.transfers) {
      const dirArrow = t.direction === 'outgoing' ? '→' : '←';
      process.stdout.write(
        `- [${t.status}] ${t.direction} ${dirArrow} ${t.peer}: ${t.filename} (${t.bytes} B, sha256 ${String(t.sha256 || '').slice(0, 12)}…)  ${t.remotePath || t.localPath}\n`
      );
    }
    process.exit(0);
  }

  // ping
  const targetPeer = opts.name || opts.positionals[0] || '';
  let res;
  if (liveProbe.alive) {
    res = await callLiveDaemonRpc(sockPath, 'peers', { op: 'ping', ...(targetPeer ? { name: targetPeer } : {}) });
  } else {
    const store = createStore({ dataDir: peerDataDir });
    const all = store.listPeers();
    const list = targetPeer ? all.filter((p) => p.name === sanitizePeerSlug(targetPeer)) : all.filter((p) => p.enabled !== false);
    const results = [];
    for (const p of list) {
      const info = await fetchPeerInfo(p, { timeoutMs: 3000 });
      if (info.ok && info.data?.ok !== false) {
        p.lastSeenAt = Date.now();
        p.lastError = null;
        if (info.data?.nodeName) p.remoteNodeName = sanitizeNodeName(info.data.nodeName);
        store.upsertPeer(p);
        results.push({ name: p.name, url: p.url, ok: true, latencyMs: info.latencyMs, remoteNodeName: p.remoteNodeName, agentCount: info.data?.agentCount ?? null });
      } else {
        p.lastError = info.error || 'Unreachable';
        store.upsertPeer(p);
        results.push({ name: p.name, url: p.url, ok: false, latencyMs: info.latencyMs, error: p.lastError });
      }
    }
    store.close({ checkpoint: true });
    res = { ok: results.every((r) => r.ok), count: results.length, results };
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  }
  if (!res.results?.length) {
    process.stdout.write('No peer hubs to ping.\n');
    process.exit(0);
  }
  for (const r of res.results) {
    process.stdout.write(
      r.ok
        ? `- ${r.name}: ok (${r.latencyMs}ms, node="${r.remoteNodeName || r.name}", agents=${r.agentCount ?? '?'})\n`
        : `- ${r.name}: failed (${r.error})\n`
    );
  }
  process.exit(res.ok ? 0 : 1);
}

if (process.argv[2] === 'peer') {
  await runPeerCli(process.argv.slice(3));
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
  const handler = createHttpHandler(hub, { bindHost: httpHost });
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
