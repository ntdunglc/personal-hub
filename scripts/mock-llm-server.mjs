#!/usr/bin/env node
// Reusable zero-dependency launcher & programmatic wrapper around @copilotkit/aimock.
// Serves Anthropic /v1/messages (+ count_tokens), OpenAI /v1/responses (Codex extended tools),
// OpenAI /v1/chat/completions (Pi / generic), and Gemini :streamGenerateContent (Antigravity CLI)
// from a single local port with zero paid API quota.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = resolve(dirname(SCRIPT_PATH), '..');

/** Default multi-provider Personal Hub fixtures usable across Claude Code, Codex, Pi & agy. */
export function buildDefaultHubFixtures({
  statusToolName = 'mcp__personal-hub__hub_status',
  registerToolName = 'mcp__personal-hub__hub_register_agent',
  agentName = 'mock-cli-agent',
} = {}) {
  return [
    {
      match: { userMessage: 'INTEROP_STATUS_AND_REGISTER', hasToolResult: false },
      response: {
        toolCalls: [
          { name: statusToolName, arguments: '{}' },
          {
            name: registerToolName,
            arguments: JSON.stringify({
              name: agentName,
              agentType: 'worker',
              role: 'Mock Interop Tester',
              status: 'online',
            }),
          },
        ],
      },
    },
    {
      match: { userMessage: 'INTEROP_STATUS', hasToolResult: false },
      response: {
        toolCalls: [{ name: statusToolName, arguments: '{}' }],
      },
    },
    {
      match: { hasToolResult: true },
      response: {
        content: 'INTEROP_TOOL_ROUNDTRIP_OK',
      },
    },
    {
      match: { userMessage: 'INTEROP_WAKE_PING' },
      response: {
        content: 'INTEROP_WAKE_PONG',
      },
    },
    {
      match: { predicate: true },
      response: {
        content: 'PERSONAL_HUB_MOCK_LLM_OK',
      },
    },
  ];
}

function resolveAimockInvoker(explicitBin) {
  if (explicitBin) return { file: explicitBin, prefixArgs: [] };
  const localBin = join(ROOT_DIR, 'node_modules', '.bin', 'aimock');
  if (existsSync(localBin)) return { file: localBin, prefixArgs: [] };
  return { file: 'npx', prefixArgs: ['-y', '@copilotkit/aimock'] };
}

/**
 * Start an isolated @copilotkit/aimock HTTP server serving all 4 LLM wire protocols.
 * Returns { url, port, host, pid, getJournal, resetJournal, stop }.
 */
export async function startMockLlmServer({
  port = 0,
  host = '127.0.0.1',
  fixtures = null,
  fixturesDir = null,
  responsesTools = 'extended',
  aimockBin = process.env.PERSONAL_HUB_AIMOCK_BIN || '',
  startupTimeoutMs = 30000,
} = {}) {
  const ownedTmpDir = mkdtempSync(join(tmpdir(), 'ph-mock-llm-'));
  const resolvedFixturesDir = fixturesDir ? resolve(fixturesDir) : join(ownedTmpDir, 'fixtures');
  if (!fixturesDir) {
    mkdirSync(resolvedFixturesDir, { recursive: true });
    const fixtureList = Array.isArray(fixtures) && fixtures.length ? fixtures : buildDefaultHubFixtures();
    writeFileSync(
      join(resolvedFixturesDir, 'personal-hub.json'),
      JSON.stringify({ fixtures: fixtureList }, null, 2) + '\n',
    );
  }

  const configPath = join(ownedTmpDir, 'aimock.json');
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        llm: {
          port: Number(port) || 0,
          host,
          responsesTools,
          fixtures: resolvedFixturesDir,
        },
      },
      null,
      2,
    ) + '\n',
  );

  const { file, prefixArgs } = resolveAimockInvoker(aimockBin);
  const args = [...prefixArgs, '-c', configPath, '--host', host, '--port', String(Number(port) || 0)];
  if (responsesTools) args.push('--responses-tools', responsesTools);

  const child = spawn(file, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  let logs = '';
  let detectedUrl = '';
  const urlRe = /https?:\/\/[^\s/]+:\d+/;
  const onChunk = (chunk) => {
    const s = chunk.toString('utf8');
    logs += s;
    if (!detectedUrl) {
      const m = s.match(urlRe);
      if (m) detectedUrl = m[0];
    }
  };
  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);

  const cleanup = async () => {
    if (child.exitCode === null) {
      const exitWait = new Promise((res) => child.once('exit', res));
      child.kill('SIGTERM');
      await Promise.race([exitWait, new Promise((r) => setTimeout(r, 2000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    try { rmSync(ownedTmpDir, { recursive: true, force: true }); } catch {}
  };

  const deadline = Date.now() + startupTimeoutMs;
  while (!detectedUrl && child.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!detectedUrl) {
    await cleanup();
    throw new Error(
      `Mock LLM server (@copilotkit/aimock) failed to start within ${startupTimeoutMs}ms.\nOutput:\n${logs.trim() || '(no output)'}`,
    );
  }

  const parsed = new URL(detectedUrl);
  const actualPort = Number(parsed.port);
  const url = `http://${host}:${actualPort}`;

  return {
    url,
    host,
    port: actualPort,
    pid: child.pid,
    getLogs: () => logs,
    async getJournal() {
      const res = await fetch(`${url}/__aimock/journal`);
      if (!res.ok) throw new Error(`GET /__aimock/journal failed (HTTP ${res.status})`);
      const data = await res.json();
      return Array.isArray(data) ? data : (data.entries || data.requests || []);
    },
    async resetJournal() {
      try {
        await fetch(`${url}/__aimock/journal`, { method: 'DELETE' });
      } catch {}
    },
    stop: cleanup,
  };
}

function printHelp() {
  process.stdout.write(`mock-llm-server — Zero-quota local Mock Model API (wraps @copilotkit/aimock)

Usage:
  node scripts/mock-llm-server.mjs [options]
  npm run mock-llm -- [options]

Options:
  --port <port>          Port to listen on (default: 4123; 0 for ephemeral)
  --host <host>          Bind host (default: 127.0.0.1)
  --fixtures <dir>       Custom aimock fixtures directory (uses Personal Hub defaults if omitted)
  --aimock-bin <path>    Path to local aimock executable (defaults to npx -y @copilotkit/aimock)
  -h, --help             Show this help message and exit

Supported protocols on one port:
  Anthropic Messages:    POST /v1/messages (+ /v1/messages/count_tokens)  [Claude Code]
  OpenAI Responses:      POST /v1/responses (--responses-tools extended)  [Codex CLI]
  OpenAI Chat:           POST /v1/chat/completions                        [Pi / generic]
  Gemini REST:           POST /v1beta/models/...:streamGenerateContent    [Antigravity CLI]
  Request Journal:       GET  /__aimock/journal
`);
}

function parseCliArgs(argv) {
  const opts = { port: 4123, host: '127.0.0.1' };
  const requireVal = (val, flag) => {
    if (!String(val ?? '').trim()) throw new Error(`${flag} requires a non-empty value`);
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(requireVal(arg.slice('--port='.length), '--port'));
    } else if (arg === '--port') {
      opts.port = Number(requireVal(argv[++i], '--port'));
    } else if (arg.startsWith('--host=')) {
      opts.host = requireVal(arg.slice('--host='.length), '--host');
    } else if (arg === '--host') {
      opts.host = requireVal(argv[++i], '--host');
    } else if (arg.startsWith('--fixtures=')) {
      opts.fixturesDir = requireVal(arg.slice('--fixtures='.length), '--fixtures');
    } else if (arg === '--fixtures') {
      opts.fixturesDir = requireVal(argv[++i], '--fixtures');
    } else if (arg.startsWith('--aimock-bin=')) {
      opts.aimockBin = requireVal(arg.slice('--aimock-bin='.length), '--aimock-bin');
    } else if (arg === '--aimock-bin') {
      opts.aimockBin = requireVal(argv[++i], '--aimock-bin');
    } else {
      throw new Error(`Unexpected argument "${arg}". Run with --help for usage.`);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`Invalid port "${opts.port}" (expected integer 0..65535)`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SCRIPT_PATH)) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const server = await startMockLlmServer(opts);
  const { url } = server;
  process.stdout.write(`
Personal Hub Mock LLM Server listening at ${url}
Request Journal: ${url}/__aimock/journal

--- Claude Code (Anthropic /v1/messages) ---
export ANTHROPIC_BASE_URL="${url}"
export ANTHROPIC_API_KEY="sk-ant-mock-local"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1"
export ENABLE_TOOL_SEARCH="false"
claude --bare -p "INTEROP_STATUS" --strict-mcp-config --mcp-config ./mcp.json --permission-mode bypassPermissions

--- OpenAI Codex CLI (OpenAI /v1/responses) ---
export MOCK_OPENAI_API_KEY="sk-mock-local"
# In $CODEX_HOME/config.toml:
#   model = "gpt-5.4"
#   model_provider = "mock"
#   [model_providers.mock]
#   name = "Local Mock"
#   base_url = "${url}/v1"
#   env_key = "MOCK_OPENAI_API_KEY"
#   wire_api = "responses"
codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox "INTEROP_STATUS"

--- Pi (@earendil-works/pi-coding-agent) ---
# In $PI_CODING_AGENT_DIR/models.json:
#   providers.mock = { "baseUrl": "${url}/v1", "api": "openai-completions", "apiKey": "mock", "models": [{ "id": "mock-model", "contextWindow": 32768, "maxTokens": 4096 }] }
pi --provider mock --model mock-model --mode json --no-session -p "INTEROP_STATUS"

--- Antigravity CLI (Gemini :streamGenerateContent) ---
export GEMINI_API_KEY="mock-gemini-key"
export GOOGLE_GEMINI_BASE_URL="${url}"
agy -p "INTEROP_STATUS" --settings '{"modelProvider":"gemini"}' --output-format json

Press Ctrl+C to stop.
`);

  const onStop = async () => {
    await server.stop();
    process.exit(0);
  };
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);
}
