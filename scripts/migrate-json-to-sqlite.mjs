#!/usr/bin/env node
// Standalone CLI tool to migrate legacy Personal Hub state.json -> WAL SQLite state.db.
// Reuses the shared migrateJsonToSqlite() helper in core/store.mjs and probes hub.sock
// to refuse modifying a data directory with a live Personal Hub daemon running.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { probeLiveDaemon } from '../core/hub.mjs';
import { migrateJsonToSqlite } from '../core/store.mjs';

const AGY_DEFAULT_DIR = join(homedir(), '.gemini', 'antigravity', 'personal-hub');
const STANDALONE_DEFAULT_DIR = join(homedir(), '.personal-hub');

function printHelp() {
  process.stdout.write(
    `migrate-json-to-sqlite — Migrate legacy Personal Hub state.json to WAL SQLite state.db

Usage:
  npm run migrate:sqlite -- [options]
  node scripts/migrate-json-to-sqlite.mjs [options]

Options:
  --data-dir <dir>     Personal Hub data directory (default: PERSONAL_HUB_DATA_DIR or ~/.personal-hub)
  --input <path>       Explicit input state.json path (default: <data-dir>/state.json)
  --output <path>      Explicit output state.db path (default: <data-dir>/state.db)
  --dry-run            Inspect counts (agents, schedules, notifications, events, logs) without modifying disk
  --force              Back up existing state.db and re-import from state.json
  --keep-json          Keep original state.json instead of renaming to state.json.pre-sqlite.bak
  -h, --help           Show this help message and exit
`
  );
}

function expandHome(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    force: false,
    keepJson: false,
    help: false,
  };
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
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--keep-json') {
      opts.keepJson = true;
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = requireNonEmpty(arg.slice('--data-dir='.length), '--data-dir');
    } else if (arg === '--data-dir') {
      opts.dataDir = takeValue(i++, '--data-dir');
    } else if (arg.startsWith('--input=')) {
      opts.input = requireNonEmpty(arg.slice('--input='.length), '--input');
    } else if (arg === '--input') {
      opts.input = takeValue(i++, '--input');
    } else if (arg.startsWith('--output=')) {
      opts.output = requireNonEmpty(arg.slice('--output='.length), '--output');
    } else if (arg === '--output') {
      opts.output = takeValue(i++, '--output');
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
    } else {
      throw new Error(`Unexpected argument "${arg}". Run with --help for usage.`);
    }
  }
  return opts;
}

function resolveDefaultDataDir(explicitDir) {
  if (explicitDir) return resolve(expandHome(explicitDir));
  if (process.env.PERSONAL_HUB_DATA_DIR) return resolve(expandHome(process.env.PERSONAL_HUB_DATA_DIR));
  const host = String(process.env.PERSONAL_HUB_HOST || '').trim().toLowerCase();
  if (host === 'antigravity') return AGY_DEFAULT_DIR;
  if (existsSync(join(STANDALONE_DEFAULT_DIR, 'state.json')) || existsSync(join(STANDALONE_DEFAULT_DIR, 'state.db'))) {
    return STANDALONE_DEFAULT_DIR;
  }
  if (existsSync(join(AGY_DEFAULT_DIR, 'state.json')) || existsSync(join(AGY_DEFAULT_DIR, 'state.db'))) {
    return AGY_DEFAULT_DIR;
  }
  return STANDALONE_DEFAULT_DIR;
}

let args;
try {
  args = parseCliArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(2);
}

if (args.help) {
  printHelp();
  process.exit(0);
}

const dataDir = resolveDefaultDataDir(args.dataDir);
const inputPath = args.input ? resolve(expandHome(args.input)) : join(dataDir, 'state.json');
const outputPath = args.output ? resolve(expandHome(args.output)) : join(dataDir, 'state.db');

// Refuse to mutate a data directory while a live Personal Hub daemon is listening on hub.sock
const sockCandidates = new Set([join(dataDir, 'hub.sock'), join(dirname(outputPath), 'hub.sock')]);
for (const sockPath of sockCandidates) {
  const probe = await probeLiveDaemon(sockPath);
  if (probe.alive && !args.dryRun) {
    const detail = [probe.pid ? `pid ${probe.pid}` : null, probe.bootId ? `bootId ${probe.bootId}` : null]
      .filter(Boolean)
      .join(', ');
    process.stderr.write(
      `Error: Refusing to migrate while a live Personal Hub daemon is running on ${sockPath}${detail ? ` (${detail})` : ''}. Stop the daemon first (or run with --dry-run).\n`
    );
    process.exit(1);
  }
}

let result;
try {
  result = migrateJsonToSqlite({
    inputPath,
    outputPath,
    dryRun: args.dryRun,
    force: args.force,
    keepJson: args.keepJson,
  });
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
}

if (!result.ok) {
  process.stderr.write(`Error: ${result.error}\n`);
  process.exit(1);
}

process.stdout.write(JSON.stringify(result, null, 2) + '\n');
