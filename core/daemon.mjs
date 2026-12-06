#!/usr/bin/env node
// Standalone runtime-agnostic Personal Hub daemon (zero sidecar_sdk dependency).
// Suitable for Claude Code, Codex, Gemini CLI, OpenCode, or headless hosts.

import { createServer as createHttpServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createAdapter } from '../adapters/index.mjs';
import { createHub } from './hub.mjs';

function parseArgs(argv) {
  const opts = {};
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) opts.dataDir = arg.slice('--data-dir='.length);
    else if (arg.startsWith('--adapter=')) opts.adapter = arg.slice('--adapter='.length);
    else if (arg.startsWith('--timezone=')) opts.timezone = arg.slice('--timezone='.length);
    else if (arg.startsWith('--http-port=')) {
      const n = Number(arg.slice('--http-port='.length));
      if (Number.isInteger(n) && n >= 0 && n <= 65535) opts.httpPort = n;
    }
  }
  return opts;
}

const args = parseArgs(process.argv.slice(2));
const dataDir = args.dataDir || process.env.PERSONAL_HUB_DATA_DIR || join(homedir(), '.personal-hub');
const adapter = createAdapter(args.adapter);

let httpServer = null;
const hub = createHub({
  dataDir,
  defaultDataDir: join(homedir(), '.personal-hub'),
  adapter,
  timezone: args.timezone,
  onExit: (code) => {
    try { httpServer?.close(); } catch {}
    process.exit(code);
  },
});

hub.startIpcServer();
hub.startScheduler({ initialDelayMs: 3000 });

if (args.httpPort !== undefined) {
  httpServer = createHttpServer((req, res) => hub.handleRpcRequest(req, res));
  httpServer.listen(args.httpPort, '127.0.0.1', () => {
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : args.httpPort;
    hub.addLog(`Standalone HTTP RPC listening at http://127.0.0.1:${port}`);
  });
}

hub.addLog(`Standalone Personal Hub daemon started (adapter: ${adapter.name}, data: ${hub.getDataDir()})`);
