#!/usr/bin/env node
// Standalone runtime-agnostic Personal Hub daemon (zero sidecar_sdk dependency).
// Suitable for Claude Code, Codex, Gemini CLI, OpenCode, or headless/localhost dashboard hosts.

import { createServer as createHttpServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createAdapter } from '../adapters/index.mjs';
import { createHttpHandler } from './http.mjs';
import { createHub } from './hub.mjs';

function parseArgs(argv) {
  const opts = {};
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) opts.dataDir = arg.slice('--data-dir='.length);
    else if (arg.startsWith('--adapter=')) opts.adapter = arg.slice('--adapter='.length);
    else if (arg.startsWith('--timezone=')) opts.timezone = arg.slice('--timezone='.length);
    else if (arg.startsWith('--http-port=')) opts.httpPortRaw = arg.slice('--http-port='.length);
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

const args = parseArgs(process.argv.slice(2));
const dataDir = args.dataDir || process.env.PERSONAL_HUB_DATA_DIR || join(homedir(), '.personal-hub');
const httpPort = parseHttpPort(args.httpPortRaw ?? process.env.PERSONAL_HUB_HTTP_PORT);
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
  httpServer.listen(httpPort, '127.0.0.1', () => {
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : httpPort;
    hub.addLog(`Standalone Web UI & HTTP API listening at http://127.0.0.1:${port}`);
  });
}

hub.addLog(`Standalone Personal Hub daemon started (adapter: ${adapter.name}, data: ${hub.getDataDir()})`);
