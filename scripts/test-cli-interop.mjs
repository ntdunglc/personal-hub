#!/usr/bin/env node
// Opt-in real-CLI interoperability test suite for Personal Hub using @copilotkit/aimock.
// Exercises real installed CLIs (claude, codex, pi, agy) with zero paid API quota:
//   Direction A: Real CLI -> Personal Hub MCP server (all 14 tool schemas + 2-turn tool roundtrip)
//   Direction B: Personal Hub --adapter=command -> Real CLI spawn + session-ID extraction + wake/resume

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDefaultHubFixtures, startMockLlmServer } from './mock-llm-server.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = resolve(dirname(SCRIPT_PATH), '..');
const DAEMON_MJS = join(ROOT_DIR, 'core', 'daemon.mjs');
const MCP_MJS = join(ROOT_DIR, 'mcp', 'server.mjs');
const ALL_CLIS = ['claude', 'codex', 'pi', 'agy'];

function printHelp() {
  process.stdout.write(`test-cli-interop — Real-CLI zero-quota interoperability harness for Personal Hub

Usage:
  node scripts/test-cli-interop.mjs [options]
  npm run test:cli-interop -- [options]

Options:
  --only <list>          Comma-separated CLIs to test: claude,codex,pi,agy (default: all)
  --tools-dir <dir>      Extra directory containing CLI binaries or node_modules/.bin
  --aimock-bin <path>    Explicit path to @copilotkit/aimock binary
  --skip-command-adapter Skip Direction B (--adapter=command spawn/wake) checks
  -h, --help             Show this help message and exit
`);
}

function parseArgs(argv) {
  const opts = { only: [...ALL_CLIS], toolsDir: '', aimockBin: '', skipCommandAdapter: false };
  const requireVal = (val, flag) => {
    if (!String(val ?? '').trim()) throw new Error(`${flag} requires a non-empty value`);
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--skip-command-adapter') {
      opts.skipCommandAdapter = true;
    } else if (arg.startsWith('--only=')) {
      opts.only = requireVal(arg.slice('--only='.length), '--only')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg === '--only') {
      opts.only = requireVal(argv[++i], '--only')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg.startsWith('--tools-dir=')) {
      opts.toolsDir = requireVal(arg.slice('--tools-dir='.length), '--tools-dir');
    } else if (arg === '--tools-dir') {
      opts.toolsDir = requireVal(argv[++i], '--tools-dir');
    } else if (arg.startsWith('--aimock-bin=')) {
      opts.aimockBin = requireVal(arg.slice('--aimock-bin='.length), '--aimock-bin');
    } else if (arg === '--aimock-bin') {
      opts.aimockBin = requireVal(argv[++i], '--aimock-bin');
    } else {
      throw new Error(`Unexpected argument "${arg}". Run with --help for usage.`);
    }
  }
  for (const name of opts.only) {
    if (!ALL_CLIS.includes(name)) {
      throw new Error(`Unknown CLI "${name}" in --only (expected subset of ${ALL_CLIS.join(', ')})`);
    }
  }
  return opts;
}

function findBinary(name, toolsDir) {
  if (toolsDir) {
    const candidates = [
      join(resolve(toolsDir), 'node_modules', '.bin', name),
      join(resolve(toolsDir), name),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
  }
  const probe = spawnSync('which', [name], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim()) {
    return probe.stdout.trim().split('\n')[0];
  }
  return null;
}

function rpcOnSocket(sockPath, op, params = {}) {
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
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            resolvePromise(JSON.parse(data || '{}'));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function runProcess(file, args, { env, cwd, timeoutMs = 45000 } = {}) {
  return new Promise((resolvePromise) => {
    const p = spawn(file, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    p.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    p.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill('SIGTERM');
      setTimeout(() => { if (p.exitCode === null) p.kill('SIGKILL'); }, 1500);
    }, timeoutMs);
    p.on('exit', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, timedOut, stdout, stderr });
    });
    p.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ code: -1, timedOut, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });
  });
}

async function startHubDaemon(dataDir, adapter, extraEnv = {}) {
  const sockPath = join(dataDir, 'hub.sock');
  const child = spawn(process.execPath, [DAEMON_MJS, '--data-dir', dataDir, '--adapter', adapter], {
    env: { ...process.env, PERSONAL_HUB_DATA_DIR: dataDir, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c.toString('utf8'); });
  child.stderr.on('data', (c) => { logs += c.toString('utf8'); });
  for (let i = 0; i < 80 && !existsSync(sockPath) && child.exitCode === null; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!existsSync(sockPath)) {
    if (child.exitCode === null) child.kill('SIGKILL');
    throw new Error(`Hub daemon (${adapter}) failed to bind ${sockPath}: ${logs}`);
  }
  return {
    sockPath,
    stop: async () => {
      if (child.exitCode === null) {
        const wait = new Promise((r) => child.once('exit', r));
        child.kill('SIGTERM');
        await Promise.race([wait, new Promise((r) => setTimeout(r, 2000))]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    },
  };
}

function isSandboxProxyBlock(out) {
  const combined = `${out.stdout || ''}\n${out.stderr || ''}`;
  return /Direct IP access is not allowed|not allowed for HTTP|ECONNREFUSED.*proxy|403 Forbidden/i.test(combined);
}

function extractHubToolsFromJournal(entries) {
  const seen = new Set();
  for (const entry of entries) {
    const body = entry.request?.body || entry.body || {};
    const toolList = Array.isArray(body.tools) ? body.tools : [];
    for (const t of toolList) {
      const name = t?.name || t?.function?.name || '';
      if (name && /hub_/.test(name)) seen.add(name);
      const decls = Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : [];
      for (const d of decls) {
        if (d?.name && /hub_/.test(d.name)) seen.add(d.name);
      }
    }
  }
  return [...seen].sort();
}

async function testClaude({ bin, tmpDir, mockUrl, aimockBin, skipCommandAdapter }) {
  const cliDir = join(tmpDir, 'claude');
  const hubDir = join(cliDir, 'hub');
  mkdirSync(hubDir, { recursive: true });
  const mcpCfgPath = join(cliDir, 'mcp.json');
  writeFileSync(
    mcpCfgPath,
    JSON.stringify({
      mcpServers: {
        'personal-hub': {
          command: process.execPath,
          args: [MCP_MJS, '--data-dir', hubDir, '--mcp-mode=hybrid'],
        },
      },
    }),
  );

  const mock = await startMockLlmServer({
    port: 0,
    aimockBin,
    fixtures: buildDefaultHubFixtures({
      statusToolName: 'mcp__personal-hub__hub_status',
      registerToolName: 'mcp__personal-hub__hub_register_agent',
      agentName: 'claude-interop-agent',
    }),
  });
  const hub = await startHubDaemon(hubDir, 'noop');
  try {
    const claudeEnv = {
      ...process.env,
      ANTHROPIC_BASE_URL: mock.url,
      ANTHROPIC_API_KEY: 'sk-ant-mock-interop',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ENABLE_TOOL_SEARCH: 'false',
    };
    const res = await runProcess(
      bin,
      [
        '--bare',
        '-p',
        'INTEROP_STATUS_AND_REGISTER',
        '--mcp-config',
        mcpCfgPath,
        '--strict-mcp-config',
        '--permission-mode',
        'bypassPermissions',
        '--allowedTools',
        'mcp__personal-hub__*',
        '--no-session-persistence',
        '--output-format',
        'json',
      ],
      { env: claudeEnv, cwd: cliDir },
    );

    if (res.code !== 0 && isSandboxProxyBlock(res)) {
      return {
        cli: 'claude',
        status: 'BLOCKED_SANDBOX',
        detail: 'Terminal sandbox HTTP_PROXY blocked loopback 127.0.0.1 request from claude CLI; run outside sandbox or in CI.',
      };
    }

    const journal = await mock.getJournal();
    const hubTools = extractHubToolsFromJournal(journal);
    const disc = await rpcOnSocket(hub.sockPath, 'discoverAgents', {});
    const registered = (disc.agents || []).some((a) => a.name === 'claude-interop-agent');

    let cmdDetail = 'skipped';
    if (!skipCommandAdapter && res.code === 0) {
      const cmdHubDir = join(cliDir, 'cmd-hub');
      mkdirSync(cmdHubDir, { recursive: true });
      const cmdHub = await startHubDaemon(cmdHubDir, 'command', {
        ...claudeEnv,
        PERSONAL_HUB_CMD_SPAWN: JSON.stringify([
          bin,
          '--bare',
          '-p',
          '{{PROMPT}}',
          '--output-format',
          'json',
          '--permission-mode',
          'bypassPermissions',
        ]),
        PERSONAL_HUB_CMD_SEND: JSON.stringify([
          bin,
          '--bare',
          '--resume',
          '{{SESSION_ID}}',
          '-p',
          '{{MESSAGE}}',
          '--output-format',
          'json',
          '--permission-mode',
          'bypassPermissions',
        ]),
      });
      try {
        const spawned = await rpcOnSocket(cmdHub.sockPath, 'spawnSession', {
          prompt: 'INTEROP_WAKE_PING',
          registerAs: { name: 'claude-cmd-worker', agentType: 'worker' },
        });
        if (!spawned.ok || !spawned.sessionId) {
          throw new Error(`command spawn failed: ${JSON.stringify(spawned)}`);
        }
        const sent = await rpcOnSocket(cmdHub.sockPath, 'sendToAgent', {
          target: 'claude-cmd-worker',
          message: 'INTEROP_WAKE_PING',
        });
        if (!sent.ok) throw new Error(`command send/resume failed: ${JSON.stringify(sent)}`);
        cmdDetail = `spawn+resume OK (${spawned.sessionId.slice(0, 8)}…)`;
      } finally {
        await cmdHub.stop();
      }
    }

    const ok = res.code === 0 && hubTools.length >= 14 && registered;
    return {
      cli: 'claude',
      status: ok ? 'PASS' : 'FAIL',
      detail: `exit=${res.code}, mcpTools=${hubTools.length}/14, registered=${registered}, cmdAdapter=${cmdDetail}`,
    };
  } finally {
    await hub.stop();
    await mock.stop();
  }
}

async function testCodex({ bin, tmpDir, aimockBin, skipCommandAdapter }) {
  const cliDir = join(tmpDir, 'codex');
  const hubDir = join(cliDir, 'hub');
  const codexHome = join(cliDir, 'codex-home');
  mkdirSync(hubDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const mock = await startMockLlmServer({
    port: 0,
    aimockBin,
    responsesTools: 'extended',
    fixtures: buildDefaultHubFixtures({
      statusToolName: 'mcp__personal-hub__hub_status',
      registerToolName: 'mcp__personal-hub__hub_register_agent',
      agentName: 'codex-interop-agent',
    }),
  });
  const hub = await startHubDaemon(hubDir, 'noop');
  try {
    writeFileSync(
      join(codexHome, 'config.toml'),
      [
        'model = "gpt-5.4"',
        'model_provider = "mock"',
        '',
        '[model_providers.mock]',
        'name = "Local Mock"',
        `base_url = "${mock.url}/v1"`,
        'env_key = "MOCK_OPENAI_API_KEY"',
        'wire_api = "responses"',
        '',
        '[mcp_servers.personal-hub]',
        `command = ${JSON.stringify(process.execPath)}`,
        `args = [${JSON.stringify(MCP_MJS)}, "--data-dir", ${JSON.stringify(hubDir)}, "--mcp-mode=hybrid"]`,
        '',
      ].join('\n'),
    );

    const codexEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      MOCK_OPENAI_API_KEY: 'sk-mock-codex',
    };
    const res = await runProcess(
      bin,
      ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', 'INTEROP_STATUS_AND_REGISTER'],
      { env: codexEnv, cwd: cliDir },
    );
    if (res.code !== 0 && isSandboxProxyBlock(res)) {
      return {
        cli: 'codex',
        status: 'BLOCKED_SANDBOX',
        detail: 'Terminal sandbox HTTP_PROXY blocked loopback 127.0.0.1 request from codex CLI.',
      };
    }

    const journal = await mock.getJournal();
    const hubTools = extractHubToolsFromJournal(journal);
    const disc = await rpcOnSocket(hub.sockPath, 'discoverAgents', {});
    const registered = (disc.agents || []).some((a) => a.name === 'codex-interop-agent');

    let cmdDetail = 'skipped';
    if (!skipCommandAdapter && res.code === 0) {
      const cmdHubDir = join(cliDir, 'cmd-hub');
      mkdirSync(cmdHubDir, { recursive: true });
      const cmdHub = await startHubDaemon(cmdHubDir, 'command', {
        ...codexEnv,
        PERSONAL_HUB_CMD_SPAWN: JSON.stringify([
          bin,
          'exec',
          '--json',
          '--skip-git-repo-check',
          '--dangerously-bypass-approvals-and-sandbox',
          '{{PROMPT}}',
        ]),
        PERSONAL_HUB_CMD_SEND: JSON.stringify([
          bin,
          'exec',
          'resume',
          '--json',
          '--skip-git-repo-check',
          '--all',
          '--dangerously-bypass-approvals-and-sandbox',
          '{{SESSION_ID}}',
          '{{MESSAGE}}',
        ]),
      });
      try {
        const spawned = await rpcOnSocket(cmdHub.sockPath, 'spawnSession', {
          prompt: 'INTEROP_WAKE_PING',
          registerAs: { name: 'codex-cmd-worker', agentType: 'worker' },
        });
        if (!spawned.ok || !spawned.sessionId) {
          throw new Error(`command spawn failed: ${JSON.stringify(spawned)}`);
        }
        const sent = await rpcOnSocket(cmdHub.sockPath, 'sendToAgent', {
          target: 'codex-cmd-worker',
          message: 'INTEROP_WAKE_PING',
        });
        if (!sent.ok) throw new Error(`command resume failed: ${JSON.stringify(sent)}`);
        cmdDetail = `spawn+resume OK (${spawned.sessionId.slice(0, 8)}…)`;
      } finally {
        await cmdHub.stop();
      }
    }

    const ok = res.code === 0 && hubTools.length >= 14 && registered;
    return {
      cli: 'codex',
      status: ok ? 'PASS' : 'FAIL',
      detail: `exit=${res.code}, mcpTools=${hubTools.length}/14, registered=${registered}, cmdAdapter=${cmdDetail}`,
    };
  } finally {
    await hub.stop();
    await mock.stop();
  }
}

async function testPi({ bin, tmpDir, aimockBin, skipCommandAdapter }) {
  const cliDir = join(tmpDir, 'pi');
  const hubDir = join(cliDir, 'hub');
  const piDir = join(cliDir, 'pi-agent');
  mkdirSync(hubDir, { recursive: true });
  mkdirSync(piDir, { recursive: true });

  const mock = await startMockLlmServer({
    port: 0,
    aimockBin,
    fixtures: buildDefaultHubFixtures({
      statusToolName: 'personal-hub__hub_status',
      registerToolName: 'personal-hub__hub_register_agent',
      agentName: 'pi-interop-agent',
    }),
  });
  const hub = await startHubDaemon(hubDir, 'noop');
  try {
    writeFileSync(
      join(piDir, 'models.json'),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: `${mock.url}/v1`,
            api: 'openai-completions',
            apiKey: 'mock-pi-key',
            models: [{ id: 'mock-model', name: 'Mock Model', contextWindow: 32768, maxTokens: 4096 }],
          },
        },
      }),
    );
    writeFileSync(
      join(piDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'personal-hub': {
            command: process.execPath,
            args: [MCP_MJS, '--data-dir', hubDir, '--mcp-mode=hybrid'],
            exposure: 'direct',
          },
        },
      }),
    );

    const piEnv = { ...process.env, PI_CODING_AGENT_DIR: piDir };
    const res = await runProcess(
      bin,
      ['--provider', 'mock', '--model', 'mock-model', '--mode', 'json', '--no-session', '-p', 'INTEROP_STATUS_AND_REGISTER'],
      { env: piEnv, cwd: cliDir },
    );
    if (res.code !== 0 && isSandboxProxyBlock(res)) {
      return {
        cli: 'pi',
        status: 'BLOCKED_SANDBOX',
        detail: 'Terminal sandbox HTTP_PROXY blocked loopback 127.0.0.1 request from pi CLI.',
      };
    }

    const journal = await mock.getJournal();
    const hubTools = extractHubToolsFromJournal(journal);
    const disc = await rpcOnSocket(hub.sockPath, 'discoverAgents', {});
    const registered = (disc.agents || []).some((a) => a.name === 'pi-interop-agent');

    let cmdDetail = 'skipped';
    if (!skipCommandAdapter && res.code === 0) {
      const cmdHubDir = join(cliDir, 'cmd-hub');
      mkdirSync(cmdHubDir, { recursive: true });
      const cmdHub = await startHubDaemon(cmdHubDir, 'command', {
        ...piEnv,
        PERSONAL_HUB_CMD_SPAWN: JSON.stringify([
          bin,
          '--provider',
          'mock',
          '--model',
          'mock-model',
          '--mode',
          'json',
          '-p',
          '{{PROMPT}}',
        ]),
        PERSONAL_HUB_CMD_SEND: JSON.stringify([
          bin,
          '--provider',
          'mock',
          '--model',
          'mock-model',
          '--mode',
          'json',
          '--session',
          '{{SESSION_ID}}',
          '-p',
          '{{MESSAGE}}',
        ]),
      });
      try {
        const spawned = await rpcOnSocket(cmdHub.sockPath, 'spawnSession', {
          prompt: 'INTEROP_WAKE_PING',
          registerAs: { name: 'pi-cmd-worker', agentType: 'worker' },
        });
        if (!spawned.ok || !spawned.sessionId) {
          throw new Error(`command spawn failed: ${JSON.stringify(spawned)}`);
        }
        const sent = await rpcOnSocket(cmdHub.sockPath, 'sendToAgent', {
          target: 'pi-cmd-worker',
          message: 'INTEROP_WAKE_PING',
        });
        if (!sent.ok) throw new Error(`command resume failed: ${JSON.stringify(sent)}`);
        cmdDetail = `spawn+resume OK (${spawned.sessionId.slice(0, 8)}…)`;
      } finally {
        await cmdHub.stop();
      }
    }

    const ok = res.code === 0 && hubTools.length >= 14 && registered;
    return {
      cli: 'pi',
      status: ok ? 'PASS' : 'FAIL',
      detail: `exit=${res.code}, mcpTools=${hubTools.length}/14, registered=${registered}, cmdAdapter=${cmdDetail}`,
    };
  } finally {
    await hub.stop();
    await mock.stop();
  }
}

async function testAgy({ bin, tmpDir, aimockBin }) {
  const cliDir = join(tmpDir, 'agy');
  mkdirSync(cliDir, { recursive: true });
  const mock = await startMockLlmServer({
    port: 0,
    aimockBin,
    fixtures: buildDefaultHubFixtures({
      statusToolName: 'hub_status',
      registerToolName: 'hub_register_agent',
      agentName: 'agy-interop-agent',
    }),
  });
  try {
    const res = await runProcess(
      bin,
      ['-p', 'INTEROP_WAKE_PING', '--settings', JSON.stringify({ modelProvider: 'gemini' }), '--output-format', 'json', '--dangerously-skip-permissions'],
      {
        env: {
          ...process.env,
          GEMINI_API_KEY: 'mock-gemini-interop-key',
          GOOGLE_GEMINI_BASE_URL: mock.url,
        },
        cwd: cliDir,
        timeoutMs: 30000,
      },
    );
    if (res.code !== 0 && isSandboxProxyBlock(res)) {
      return {
        cli: 'agy',
        status: 'BLOCKED_SANDBOX',
        detail: 'Terminal sandbox HTTP_PROXY blocked loopback 127.0.0.1 request from agy CLI.',
      };
    }
    const journal = await mock.getJournal();
    const ok = res.code === 0 && journal.length > 0;
    return {
      cli: 'agy',
      status: ok ? 'PASS' : 'FAIL',
      detail: `exit=${res.code}, mockRequests=${journal.length}${res.stderr ? `, stderr=${res.stderr.trim().slice(0, 120)}` : ''}`,
    };
  } finally {
    await mock.stop();
  }
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(2);
}
if (opts.help) {
  printHelp();
  process.exit(0);
}

const tmpDir = mkdtempSync(join(tmpdir(), 'ph-cli-interop-'));
const runners = { claude: testClaude, codex: testCodex, pi: testPi, agy: testAgy };
const results = [];

try {
  for (const name of opts.only) {
    const bin = findBinary(name, opts.toolsDir);
    if (!bin) {
      results.push({ cli: name, status: 'SKIP', detail: 'binary not found on PATH (or --tools-dir)' });
      continue;
    }
    try {
      const r = await runners[name]({
        bin,
        tmpDir,
        aimockBin: opts.aimockBin,
        skipCommandAdapter: opts.skipCommandAdapter,
      });
      results.push(r);
    } catch (err) {
      results.push({ cli: name, status: 'FAIL', detail: String(err?.message || err) });
    }
  }
} finally {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log('\n[test-cli-interop] Summary:');
for (const r of results) {
  console.log(`  - ${r.cli.padEnd(7)} ${r.status.padEnd(16)} ${r.detail}`);
}

const failed = results.filter((r) => r.status === 'FAIL');
const passed = results.filter((r) => r.status === 'PASS');
const blocked = results.filter((r) => r.status === 'BLOCKED_SANDBOX');

if (failed.length > 0) {
  console.error(`[test-cli-interop] FAILED (${failed.length} failed, ${passed.length} passed, ${blocked.length} sandbox-blocked)`);
  process.exit(1);
}
if (passed.length === 0 && blocked.length === 0) {
  console.log('[test-cli-interop] ALL_SKIPPED (no requested CLIs installed)');
  process.exit(0);
}
console.log(`[test-cli-interop] DONE (${passed.length} passed, ${blocked.length} sandbox-blocked, 0 failed)`);
