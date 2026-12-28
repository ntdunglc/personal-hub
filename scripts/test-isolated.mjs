#!/usr/bin/env node
// Isolated end-to-end verification harness for Personal Hub sidecar + MCP server.
// Uses a temporary PERSONAL_HUB_DATA_DIR and mock sidecar_sdk / agentapi invoker so it
// never touches live ~/.gemini/antigravity/personal-hub or live hub.sock.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_CRON_MJS = join(ROOT, 'core', 'cron.mjs');
const CORE_STORE_MJS = join(ROOT, 'core', 'store.mjs');
const CORE_MEMORY_MJS = join(ROOT, 'core', 'memory.mjs');
const CORE_FEDERATION_MJS = join(ROOT, 'core', 'federation.mjs');
const CORE_WATCHER_MJS = join(ROOT, 'core', 'watcher.mjs');
const CORE_HUB_MJS = join(ROOT, 'core', 'hub.mjs');
const CORE_HTTP_MJS = join(ROOT, 'core', 'http.mjs');
const DAEMON_MJS = join(ROOT, 'core', 'daemon.mjs');
const ADAPTER_EXEC_MJS = join(ROOT, 'adapters', 'exec.mjs');
const ADAPTER_AGY_MJS = join(ROOT, 'adapters', 'antigravity.mjs');
const ADAPTER_CMD_MJS = join(ROOT, 'adapters', 'command.mjs');
const ADAPTER_NOOP_MJS = join(ROOT, 'adapters', 'noop.mjs');
const ADAPTER_QUOTA_MJS = join(ROOT, 'adapters', 'quota.mjs');
const ADAPTER_INDEX_MJS = join(ROOT, 'adapters', 'index.mjs');
const MAIN_MJS = join(ROOT, 'plugins', 'antigravity', 'sidecars', 'hub', 'main.mjs');
const APP_JS = join(ROOT, 'ui', 'app.js');
const CRON_MJS = join(ROOT, 'plugins', 'antigravity', 'sidecars', 'hub', 'cron.mjs');
const AGY_MCP_MJS = join(ROOT, 'plugins', 'antigravity', 'mcp', 'server.mjs');
const MCP_MJS = join(ROOT, 'mcp', 'server.mjs');
const MCP_CODE_MODE_MJS = join(ROOT, 'mcp', 'code-mode.mjs');
const SELF_TEST_MJS = join(ROOT, 'scripts', 'test-isolated.mjs');
const MIGRATE_SCRIPT_MJS = join(ROOT, 'scripts', 'migrate-json-to-sqlite.mjs');
const MOCK_LLM_MJS = join(ROOT, 'scripts', 'mock-llm-server.mjs');
const CLI_INTEROP_MJS = join(ROOT, 'scripts', 'test-cli-interop.mjs');

const ALL_JS_FILES = [
  CORE_CRON_MJS,
  CORE_STORE_MJS,
  CORE_MEMORY_MJS,
  CORE_FEDERATION_MJS,
  CORE_WATCHER_MJS,
  CORE_HUB_MJS,
  CORE_HTTP_MJS,
  DAEMON_MJS,
  ADAPTER_EXEC_MJS,
  ADAPTER_AGY_MJS,
  ADAPTER_CMD_MJS,
  ADAPTER_NOOP_MJS,
  ADAPTER_QUOTA_MJS,
  ADAPTER_INDEX_MJS,
  MAIN_MJS,
  APP_JS,
  CRON_MJS,
  AGY_MCP_MJS,
  MCP_MJS,
  MCP_CODE_MODE_MJS,
  SELF_TEST_MJS,
  MIGRATE_SCRIPT_MJS,
  MOCK_LLM_MJS,
  CLI_INTEROP_MJS,
];

// Disable default port-4189 federation & LAN UDP multicast for unrelated isolated tests
// (the dedicated Two-Hub Federation E2E section below enables federation explicitly on port 0).
process.env.PERSONAL_HUB_FEDERATION_ENABLED = '0';
process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = '0';

// 1. Syntax verification across core/, adapters/, mcp/, sidecars/hub/, scripts/
for (const file of ALL_JS_FILES) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}
console.log(`[test-isolated] Syntax check passed for all ${ALL_JS_FILES.length} JS/MJS files.`);

const { computeNextCronRun, isValidTimeZone, parseCron } = await import(pathToFileURL(CORE_CRON_MJS).href);
const { createStore, loadDatabaseSync, readStoreSnapshot } = await import(pathToFileURL(CORE_STORE_MJS).href);
const { createHub } = await import(pathToFileURL(CORE_HUB_MJS).href);
const { createNoopAdapter } = await import(pathToFileURL(ADAPTER_NOOP_MJS).href);
const { createAntigravityAdapter } = await import(pathToFileURL(ADAPTER_AGY_MJS).href);
const { createCommandAdapter } = await import(pathToFileURL(ADAPTER_CMD_MJS).href);
const { resolveAdapterName } = await import(pathToFileURL(ADAPTER_INDEX_MJS).href);

const tmpDir = mkdtempSync(join(tmpdir(), 'personal-hub-isolated-'));
const sockPath = join(tmpDir, 'hub.sock');
const dbFile = join(tmpDir, 'state.db');
const agentApiLog = join(tmpDir, 'agentapi-calls.jsonl');
const failFlagPath = join(tmpDir, 'fail-agentapi.flag');

// Node >= 18 compatible mock sidecar_sdk module injected via PERSONAL_HUB_SIDECAR_SDK
const mockSidecarSdk = join(tmpDir, 'mock-sidecar-sdk.mjs');
writeFileSync(
  mockSidecarSdk,
  `import { writeFileSync } from 'node:fs';
export class Response { constructor(body, opts = {}) { this.body = body; this.opts = opts; } }
export class SidecarApp {
  constructor() { this.pages = {}; this.apis = []; }
  page(path, fn) { this.pages[path] = fn; }
  api(path, fn, method = 'GET') { this.apis.push({ path, fn, method }); }
  async run() {
    const out = process.env.MOCK_UI_SNAPSHOT_FILE;
    if (out) {
      const cssEntry = this.apis.find((a) => a.path === '/styles.css');
      const cssRes = cssEntry ? await cssEntry.fn() : null;
      writeFileSync(out, JSON.stringify({
        indexHtml: this.pages['/'] ? await this.pages['/']() : '',
        appJs: this.pages['/app.js'] ? await this.pages['/app.js']() : '',
        stylesCss: cssRes?.body || '',
        apiRoutes: this.apis.map((a) => a.method + ' ' + a.path),
      }));
    }
  }
}
`
);

// Mock ANTIGRAVITY_AGENTAPI_EXE script (records send-message calls without touching live sessions)
const mockAgentApi = join(tmpDir, 'mock-agentapi.mjs');
writeFileSync(
  mockAgentApi,
  `#!${process.execPath}
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(agentApiLog)}, JSON.stringify(args) + '\\n');
if (existsSync(${JSON.stringify(failFlagPath)})) {
  process.stderr.write('Simulated transient agentapi failure\\n');
  process.exit(1);
}
if (args.includes('new-conversation')) {
  const realId = randomUUID();
  const promptArg = args[args.length - 1] || '';
  process.stdout.write(JSON.stringify({
    response: {
      newConversation: {
        prompt: promptArg,
        conversationId: realId,
      },
    },
  }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ sendMessage: { ok: true, args } }));
}
`
);
chmodSync(mockAgentApi, 0o755);

function rpcOnSocket(targetSock, op, params = {}) {
  return new Promise((resolvePromise, reject) => {
    const payload = JSON.stringify({ op, params });
    const req = httpRequest(
      {
        socketPath: targetSock,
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
        res.on('end', () => resolvePromise(JSON.parse(data || '{}')));
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function rpc(op, params = {}) {
  return rpcOnSocket(sockPath, op, params);
}

function createMcpClient(envOverrides = {}, dataDirOverride = tmpDir, serverScript = MCP_MJS, extraArgs = []) {
  const env = { ...process.env, PERSONAL_HUB_MCP_MODE: 'hybrid', ...envOverrides };
  if (env.PERSONAL_HUB_MCP_MODE === undefined) {
    delete env.PERSONAL_HUB_MCP_MODE;
  }
  if (dataDirOverride !== null && dataDirOverride !== undefined) {
    env.PERSONAL_HUB_DATA_DIR = dataDirOverride;
  } else {
    delete env.PERSONAL_HUB_DATA_DIR;
  }
  const child = spawn(process.execPath, [serverScript, ...extraArgs], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  let buf = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const request = (method, params = {}) =>
    new Promise((resolvePromise, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout for ${method}`));
      }, 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolvePromise(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const callTool = async (name, args = {}) => {
    const res = await request('tools/call', { name, arguments: args });
    const text = res.result?.content?.[0]?.text || '{}';
    return { isError: Boolean(res.result?.isError), data: JSON.parse(text) };
  };

  const close = () =>
    new Promise((resolvePromise) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolvePromise();
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolvePromise();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolvePromise();
      });
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    });

  return { request, callTool, close };
}

let sidecar = null;
let mcp = null;

try {
  // 2. Boot isolated sidecar daemon
  sidecar = spawn(
    process.execPath,
    [MAIN_MJS],
    {
      env: {
        ...process.env,
        PERSONAL_HUB_DATA_DIR: tmpDir,
        PERSONAL_HUB_SIDECAR_SDK: mockSidecarSdk,
        ANTIGRAVITY_AGENTAPI_EXE: mockAgentApi,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  for (let i = 0; i < 60 && !existsSync(sockPath); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(sockPath), 'Isolated hub.sock did not appear');

  // 3. Connect AGY plugin MCP client and verify initialization & tool schemas
  const envConvId = randomUUID();
  const envProjId = randomUUID();
  mcp = createMcpClient(
    {
      ANTIGRAVITY_CONVERSATION_ID: envConvId,
      ANTIGRAVITY_PROJECT_ID: envProjId,
    },
    tmpDir,
    AGY_MCP_MJS
  );
  const initRes = await mcp.request('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(initRes.result?.serverInfo?.name, 'personal_hub_mcp');

  const toolsRes = await mcp.request('tools/list');
  const tools = toolsRes.result?.tools || [];
  assert.equal(tools.length, 19, 'Expected 19 MCP tools');
  const regSchema = tools.find((t) => t.name === 'hub_register_agent')?.inputSchema;
  assert.ok(regSchema?.properties?.homeDir, 'hub_register_agent schema must expose homeDir');
  assert.ok(regSchema?.properties?.agentType, 'hub_register_agent schema must expose agentType');
  assert.ok(regSchema?.properties?.sessionId, 'hub_register_agent schema must expose sessionId alias');
  const spawnSchema = tools.find((t) => t.name === 'hub_spawn_session')?.inputSchema;
  assert.ok(spawnSchema?.properties?.prompt, 'hub_spawn_session schema must exist');
  assert.ok(spawnSchema?.properties?.registerAs, 'hub_spawn_session schema must expose registerAs');
  const handoffSchema = tools.find((t) => t.name === 'hub_handoff_agent')?.inputSchema;
  assert.ok(handoffSchema?.properties?.newConversationId, 'hub_handoff_agent schema must exist');
  assert.ok(handoffSchema?.properties?.newSessionId, 'hub_handoff_agent schema must expose newSessionId alias');
  const unregSchema = tools.find((t) => t.name === 'hub_unregister_agent')?.inputSchema;
  assert.ok(unregSchema?.properties?.archive, 'hub_unregister_agent schema must expose optional archive boolean');
  assert.ok(unregSchema?.properties?.cleanupSchedules, 'hub_unregister_agent schema must expose optional cleanupSchedules boolean');
  const schedCreateSchema = tools.find((t) => t.name === 'hub_schedule_create')?.inputSchema;
  assert.ok(schedCreateSchema?.properties?.deleteOnComplete, 'hub_schedule_create schema must expose deleteOnComplete');
  assert.ok(schedCreateSchema?.properties?.expiresAt, 'hub_schedule_create schema must expose expiresAt');
  const archiveSchema = tools.find((t) => t.name === 'hub_archive_session')?.inputSchema;
  assert.ok(archiveSchema?.properties?.target && archiveSchema?.properties?.archived && archiveSchema?.properties?.unregister, 'hub_archive_session schema must exist');
  const renameSchema = tools.find((t) => t.name === 'hub_rename_session')?.inputSchema;
  assert.ok(renameSchema?.properties?.target && renameSchema?.properties?.title && renameSchema?.properties?.sessionId, 'hub_rename_session schema must exist');
  const emitSchema = tools.find((t) => t.name === 'hub_emit_event')?.inputSchema;
  const memSchema = tools.find((t) => t.name === 'hub_memory_search')?.inputSchema;
  assert.ok(memSchema?.properties?.mode && memSchema?.properties?.query && memSchema?.properties?.dirs, 'hub_memory_search schema must exist');
  const peersSchema = tools.find((t) => t.name === 'hub_peers')?.inputSchema;
  assert.ok(peersSchema?.properties?.op && peersSchema?.properties?.name && peersSchema?.properties?.url && peersSchema?.properties?.token, 'hub_peers schema must exist');
  const sendFileSchema = tools.find((t) => t.name === 'hub_send_file')?.inputSchema;
  assert.ok(sendFileSchema?.properties?.peer && sendFileSchema?.properties?.sourcePath && sendFileSchema?.properties?.targetAgent, 'hub_send_file schema must exist');
  const discSchema = tools.find((t) => t.name === 'hub_discover_agents')?.inputSchema;
  assert.ok(discSchema?.properties?.includePeers && discSchema?.properties?.peer, 'hub_discover_agents must expose includePeers and peer');

  // Strict JSON Schema checks (properties: {} on object schemas) & standard MCP tool annotations on all 18 tools
  assert.deepEqual(regSchema?.properties?.metadata?.properties, {}, 'hub_register_agent.metadata must declare properties: {}');
  assert.deepEqual(spawnSchema?.properties?.registerAs?.anyOf?.[0]?.properties, {}, 'hub_spawn_session.registerAs.anyOf[0] must declare properties: {}');
  assert.deepEqual(emitSchema?.properties?.payload?.properties, {}, 'hub_emit_event.payload must declare properties: {}');
  for (const t of tools) {
    assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', `${t.name} must define annotations.readOnlyHint`);
    assert.equal(typeof t.annotations?.destructiveHint, 'boolean', `${t.name} must define annotations.destructiveHint`);
    assert.equal(typeof t.annotations?.idempotentHint, 'boolean', `${t.name} must define annotations.idempotentHint`);
    assert.equal(t.annotations?.openWorldHint, false, `${t.name} must define annotations.openWorldHint=false`);
  }
  for (const roName of ['hub_status', 'hub_discover_agents', 'hub_schedule_list', 'hub_inbox', 'hub_memory_search']) {
    assert.equal(tools.find((t) => t.name === roName)?.annotations?.readOnlyHint, true, `${roName} must be readOnlyHint=true`);
  }
  assert.equal(tools.find((t) => t.name === 'hub_unregister_agent')?.annotations?.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === 'hub_archive_session')?.annotations?.destructiveHint, false);
  assert.equal(tools.find((t) => t.name === 'hub_rename_session')?.annotations?.destructiveHint, false);
  assert.equal(tools.find((t) => t.name === 'hub_rename_session')?.annotations?.idempotentHint, true);

  // 4. Verify clean defaultState via hub_status
  const st = await mcp.callTool('hub_status');
  assert.equal(st.data.ok, true);
  assert.equal(st.data.adapter, 'antigravity');
  assert.equal(st.data.counts.schedules, 0, 'defaultState schedules must be empty');
  assert.equal(st.data.counts.agents, 0);

  // 5. Register chief-of-staff using env auto-population + default homeDir creation
  const regChief = await mcp.callTool('hub_register_agent', {
    name: 'chief-of-staff',
    agentType: 'chief-of-staff',
    role: 'Chief of Staff',
    capabilities: ['coordination', 'approvals'],
  });
  assert.equal(regChief.data.ok, true);
  assert.equal(regChief.data.agent.conversationId, envConvId);
  assert.equal(regChief.data.agent.projectId, envProjId);
  const chiefHome = join(tmpDir, 'agents', 'chief-of-staff');
  assert.equal(regChief.data.agent.homeDir, chiefHome);
  assert.ok(existsSync(chiefHome) && statSync(chiefHome).isDirectory());

  // 6. Reject chief-of-staff with non-empty reportsTo
  const badChief = await mcp.callTool('hub_register_agent', {
    name: 'bad-chief',
    conversationId: randomUUID(),
    agentType: 'chief-of-staff',
    reportsTo: 'chief-of-staff',
  });
  assert.equal(badChief.data.ok, false);

  // 7. Register lead reporting to chief-of-staff + custom homeDir preservation on heartbeat
  const lrConvId = randomUUID();
  const customHome = join(tmpDir, 'agents', 'ops-custom');
  const regLr = await mcp.callTool('hub_register_agent', {
    name: 'ops-lead',
    conversationId: lrConvId,
    agentType: 'lead',
    reportsTo: 'chief-of-staff',
    homeDir: customHome,
    capabilities: ['ops-triage'],
  });
  assert.equal(regLr.data.ok, true);
  assert.equal(regLr.data.agent.homeDir, customHome);
  assert.ok(existsSync(customHome));

  const hbLr = await mcp.callTool('hub_register_agent', {
    name: 'ops-lead',
    status: 'busy',
    conversationId: lrConvId,
  });
  assert.equal(hbLr.data.agent.agentType, 'lead');
  assert.equal(hbLr.data.agent.reportsTo, 'chief-of-staff');
  assert.equal(hbLr.data.agent.homeDir, customHome);

  // 8. Reject lead -> lead, retired legacy agentType strings on new registration, & self-reporting
  const nestedLr = await mcp.callTool('hub_register_agent', {
    name: 'nested-lead',
    conversationId: randomUUID(),
    agentType: 'lead',
    reportsTo: 'ops-lead',
  });
  assert.equal(nestedLr.data.ok, false);

  const retiredType = await mcp.callTool('hub_register_agent', {
    name: 'retired-type',
    conversationId: randomUUID(),
    agentType: 'long' + '-running',
    reportsTo: 'chief-of-staff',
  });
  assert.equal(retiredType.data.ok, false);

  const selfRep = await mcp.callTool('hub_register_agent', {
    name: 'self-rep',
    conversationId: randomUUID(),
    agentType: 'worker',
    reportsTo: 'self-rep',
  });
  assert.equal(selfRep.data.ok, false);

  // 9. Register worker -> ops-lead (empty homeDir), allow worker -> worker up to max depth 4, reject depth 5, lead -> worker, and cycles
  const regWorker = await mcp.callTool('hub_register_agent', {
    name: 'build-worker',
    conversationId: randomUUID(),
    agentType: 'worker',
    reportsTo: 'ops-lead',
    capabilities: ['build-verify'],
  });
  assert.equal(regWorker.data.ok, true);
  assert.equal(regWorker.data.agent.homeDir, '');
  assert.ok(!existsSync(join(tmpDir, 'agents', 'build-worker')));

  const subWorker = await mcp.callTool('hub_register_agent', {
    name: 'sub-worker',
    conversationId: randomUUID(),
    agentType: 'worker',
    reportsTo: 'build-worker',
  });
  assert.equal(subWorker.data.ok, true, 'worker -> worker at depth 4 (chief -> lead -> worker -> helper) must succeed');
  assert.equal(subWorker.data.agent.reportsTo, 'build-worker');

  // Depth 5 (chief -> ops-lead -> build-worker -> sub-worker -> too-deep-worker) must be rejected
  const tooDeepWorker = await mcp.callTool('hub_register_agent', {
    name: 'too-deep-worker',
    conversationId: randomUUID(),
    agentType: 'worker',
    reportsTo: 'sub-worker',
  });
  assert.equal(tooDeepWorker.data.ok, false, 'Reporting chain exceeding depth 4 must be rejected');
  assert.match(String(tooDeepWorker.data.error || ''), /maximum depth/i);

  // lead -> worker must remain rejected
  const leadUnderWorker = await mcp.callTool('hub_register_agent', {
    name: 'bad-lead-under-worker',
    conversationId: randomUUID(),
    agentType: 'lead',
    reportsTo: 'build-worker',
  });
  assert.equal(leadUnderWorker.data.ok, false, 'lead -> worker must be rejected');

  // Cycle detection: re-parenting build-worker to report to its own child sub-worker must fail
  const cyclicWorker = await mcp.callTool('hub_register_agent', {
    name: 'build-worker',
    reportsTo: 'sub-worker',
  });
  assert.equal(cyclicWorker.data.ok, false, 'Reporting cycle must be rejected');
  assert.match(String(cyclicWorker.data.error || ''), /cycle/i);

  // Clean up ephemeral helper sub-worker so downstream agent-count assertions remain unchanged
  const unregSub = await mcp.callTool('hub_unregister_agent', { name: 'sub-worker' });
  assert.equal(unregSub.data.ok, true);

  // 10. Discovery enrichment & filters
  const discChief = await mcp.callTool('hub_discover_agents', { agentType: 'chief-of-staff' });
  assert.equal(discChief.data.count, 1);
  assert.deepEqual(discChief.data.agents[0].directReports, ['ops-lead']);

  const discByHome = await mcp.callTool('hub_discover_agents', { query: 'ops-custom' });
  assert.equal(discByHome.data.count, 1);
  assert.equal(discByHome.data.agents[0].name, 'ops-lead');

  // 11. hub_send_to_agent kinds + mock agentapi verification
  const msgReport = await mcp.callTool('hub_send_to_agent', {
    target: 'chief-of-staff',
    from: 'ops-lead',
    kind: 'report',
    title: '[done] Test report',
    message: 'All checks green.',
  });
  assert.equal(msgReport.data.ok, true);
  assert.equal(msgReport.data.kind, 'report');
  assert.equal(msgReport.data.topic, 'agent.report');
  assert.ok(existsSync(agentApiLog), 'Mock agentapi should have been invoked');
  assert.ok(readFileSync(agentApiLog, 'utf8').includes('Kind: report'));

  const badKind = await mcp.callTool('hub_send_to_agent', {
    target: 'chief-of-staff',
    message: 'hi',
    kind: 'invalid-kind',
  });
  assert.equal(badKind.data.ok, false);

  // 12. Schedules CRUD
  const createdSched = await mcp.callTool('hub_schedule_create', {
    name: 'Daily Digest',
    triggerType: 'cron',
    cron: '0 9 * * 1-5',
    action: 'wake_agent',
    targetAgent: 'ops-lead',
    prompt: 'Run daily digest.',
  });
  assert.equal(createdSched.data.ok, true);
  const schedId = createdSched.data.schedule.id;

  const listSched = await mcp.callTool('hub_schedule_list');
  assert.equal(listSched.data.count, 1);

  const disSched = await mcp.callTool('hub_schedule_manage', { id: schedId, op: 'disable' });
  assert.equal(disSched.data.ok, true);
  assert.equal(disSched.data.schedule.enabled, false);

  const delSched = await mcp.callTool('hub_schedule_manage', { id: schedId, op: 'delete' });
  assert.equal(delSched.data.ok, true);

  // 13. Missed-cron catchUp (coalescing, opt-out, pause/re-enable hygiene, and on-time matching)
  const baseNowMs = Date.now();
  const minAgo = (mins) => new Date(baseNowMs - mins * 60000).getUTCMinutes();
  const missedCron = `${minAgo(4)},${minAgo(3)},${minAgo(2)} * * * *`;

  // Reload sidecar1 cleanly first so we can seed backdated cron schedules on disk
  const exit1 = new Promise((resolvePromise) => {
    sidecar.once('exit', (code) => resolvePromise(code));
  });
  const rel1 = await rpc('reload');
  assert.equal(rel1.ok, true);
  assert.equal(await exit1, 0);

  const seedStore = createStore({ dataDir: tmpDir });
  for (const existing of seedStore.loadAll().schedules) {
    seedStore.deleteSchedule(existing.id);
  }
  const seededSchedules = [
    {
      id: 'catchup-missed',
      name: 'Missed Cron CatchUp',
      enabled: true,
      triggerType: 'cron',
      cron: missedCron,
      timezone: 'UTC',
      runAt: '',
      eventTopic: '',
      action: 'wake_agent',
      targetAgent: 'chief-of-staff',
      conversationId: envConvId,
      fallbackNewConversation: false,
      model: 'flash',
      title: 'Missed Cron CatchUp',
      prompt: 'Catch up missed windows.',
      sound: 'Glass',
      maxRuns: null,
      runCount: 0,
      catchUp: true,
      lastRunAt: null,
      lastBucket: null,
      lastStatus: 'pending',
      lastError: null,
      createdAt: baseNowMs - 10 * 60000,
    },
    {
      id: 'optout-missed',
      name: 'Missed Cron OptOut',
      enabled: true,
      triggerType: 'cron',
      cron: missedCron,
      timezone: 'UTC',
      runAt: '',
      eventTopic: '',
      action: 'wake_agent',
      targetAgent: 'chief-of-staff',
      conversationId: envConvId,
      fallbackNewConversation: false,
      model: 'flash',
      title: 'Missed Cron OptOut',
      prompt: 'Should skip missed windows.',
      sound: 'Glass',
      maxRuns: null,
      runCount: 0,
      catchUp: false,
      lastRunAt: null,
      lastBucket: null,
      lastStatus: 'pending',
      lastError: null,
      createdAt: baseNowMs - 10 * 60000,
    },
    {
      id: 'paused-old',
      name: 'Paused Old Cron',
      enabled: false,
      triggerType: 'cron',
      cron: missedCron,
      timezone: 'UTC',
      runAt: '',
      eventTopic: '',
      action: 'wake_agent',
      targetAgent: 'chief-of-staff',
      conversationId: envConvId,
      fallbackNewConversation: false,
      model: 'flash',
      title: 'Paused Old Cron',
      prompt: 'Should reset baseline on enable.',
      sound: 'Glass',
      maxRuns: null,
      runCount: 0,
      catchUp: true,
      lastRunAt: baseNowMs - 15 * 60000,
      lastBucket: null,
      lastStatus: 'ok',
      lastError: null,
      createdAt: baseNowMs - 20 * 60000,
    },
    {
      id: 'ontime-every-min',
      name: 'OnTime Every Min',
      enabled: true,
      triggerType: 'cron',
      cron: '* * * * *',
      timezone: 'UTC',
      runAt: '',
      eventTopic: '',
      action: 'wake_agent',
      targetAgent: 'chief-of-staff',
      conversationId: envConvId,
      fallbackNewConversation: false,
      model: 'flash',
      title: 'OnTime Every Min',
      prompt: 'Normal on-time match.',
      sound: 'Glass',
      maxRuns: null,
      runCount: 0,
      catchUp: true,
      lastRunAt: null,
      lastBucket: null,
      lastStatus: 'pending',
      lastError: null,
      createdAt: baseNowMs - 1000,
    },
    {
      id: 'legacy-once-undefined',
      name: 'Legacy Once Undefined CatchUp',
      enabled: true,
      triggerType: 'once',
      cron: '',
      timezone: 'UTC',
      runAt: new Date(baseNowMs - 10 * 60000).toISOString(),
      eventTopic: '',
      action: 'wake_agent',
      targetAgent: 'chief-of-staff',
      conversationId: envConvId,
      fallbackNewConversation: false,
      model: 'flash',
      title: 'Legacy Once',
      prompt: 'Legacy once without catchUp field.',
      sound: 'Glass',
      maxRuns: 1,
      runCount: 0,
      lastRunAt: null,
      lastBucket: null,
      lastStatus: 'pending',
      lastError: null,
      createdAt: baseNowMs - 12 * 60000,
    },
  ];
  seedStore.syncSchedulesBatch(seededSchedules);
  seedStore.close({ checkpoint: true });

  // Boot sidecar2 against seeded state and trigger deterministic tick
  sidecar = spawn(
    process.execPath,
    [MAIN_MJS],
    {
      env: {
        ...process.env,
        PERSONAL_HUB_DATA_DIR: tmpDir,
        PERSONAL_HUB_SIDECAR_SDK: mockSidecarSdk,
        ANTIGRAVITY_AGENTAPI_EXE: mockAgentApi,
        PERSONAL_HUB_RETRY_DELAYS_MS: '120,120,120',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  for (let i = 0; i < 60 && !existsSync(sockPath); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(sockPath), 'Sidecar2 hub.sock did not appear');

  await rpc('tick');
  // Second tick in same minute must NOT double-fire either catchup or on-time
  await rpc('tick');
  const ls2 = await mcp.callTool('hub_schedule_list');
  const schedMap = Object.fromEntries(ls2.data.schedules.map((s) => [s.id, s]));

  assert.equal(schedMap['catchup-missed'].runCount, 1, '3 missed cron occurrences must coalesce into 1 catch-up run');
  assert.equal(schedMap['catchup-missed'].lastStatus, 'ok');
  assert.ok(schedMap['catchup-missed'].lastBucket, 'lastBucket must be set after catch-up');
  assert.equal(schedMap['optout-missed'].runCount, 0, 'catchUp: false must skip missed cron windows');
  assert.equal(schedMap['ontime-every-min'].runCount, 1, 'on-time cron must run once without double-firing');
  assert.equal(schedMap['legacy-once-undefined'], undefined, 'legacy once without deleteOnComplete=false must auto-delete after clean 1/1 completion');

  const inboxRes = await mcp.callTool('hub_inbox', { limit: 20 });
  const catchupNotif = inboxRes.data.items.find((n) => n.topic === 'schedule.catchup-missed');
  const ontimeNotif = inboxRes.data.items.find((n) => n.topic === 'schedule.ontime-every-min');
  const legacyOnceNotif = inboxRes.data.items.find((n) => n.topic === 'schedule.legacy-once-undefined');
  assert.ok(catchupNotif?.subtitle.includes(`cron-catchup:${missedCron}`), 'catch-up reason must be cron-catchup:<expr>');
  assert.ok(ontimeNotif?.subtitle.includes('cron:* * * * *'), 'on-time reason must remain cron:<expr>');
  assert.ok(legacyOnceNotif && legacyOnceNotif.kind === 'schedule_run' && legacyOnceNotif.delivery?.ok === true, 'legacy once without catchUp must fire and preserve schedule_run Inbox history after auto-delete');

  // Re-enabling a paused schedule resets baseline and must NOT fire historical catch-up
  const enPaused = await mcp.callTool('hub_schedule_manage', { id: 'paused-old', op: 'enable' });
  assert.equal(enPaused.data.ok, true);
  assert.ok(enPaused.data.schedule.enabledAt >= baseNowMs, 'enable must record enabledAt');
  await rpc('tick');
  const ls3 = await mcp.callTool('hub_schedule_list');
  const pausedAfter = ls3.data.schedules.find((s) => s.id === 'paused-old');
  assert.equal(pausedAfter.runCount, 0, 're-enabled paused schedule must not fire stale catch-up');

  // 14. Bounded wake-retry on transient failure + recovery on missed once (maxRuns: 1)
  writeFileSync(failFlagPath, '1');
  const retryOnce = await mcp.callTool('hub_schedule_create', {
    name: 'Retry Recovery Once',
    triggerType: 'once',
    runAt: new Date(baseNowMs - 5 * 60000).toISOString(),
    action: 'wake_agent',
    targetAgent: 'chief-of-staff',
    fallbackNewConversation: false,
    prompt: 'Should retry and recover.',
  });
  assert.equal(retryOnce.data.ok, true);
  const retryOnceId = retryOnce.data.schedule.id;

  await rpc('tick');
  let rOnce = (await mcp.callTool('hub_schedule_list')).data.schedules.find((s) => s.id === retryOnceId);
  assert.equal(rOnce.lastStatus, 'retrying');
  assert.equal(rOnce.retryCount, 1);
  assert.equal(rOnce.enabled, true, 'must stay enabled while retrying');
  assert.equal(rOnce.runCount, 0, 'must not consume runCount on transient failure');
  assert.equal(rOnce.lastRunAt, null, 'must preserve prevLastRunAt on transient failure');
  assert.ok(rOnce.nextRetryAt > Date.now() - 20);

  // Immediate tick before nextRetryAt must be skipped
  await rpc('tick');
  rOnce = (await mcp.callTool('hub_schedule_list')).data.schedules.find((s) => s.id === retryOnceId);
  assert.equal(rOnce.retryCount, 1, 'must respect nextRetryAt backoff');
  assert.equal(rOnce.runCount, 0);

  // Clear failure sentinel, wait past 120ms backoff, and retry succeeds -> auto-deletes while preserving Inbox history
  rmSync(failFlagPath, { force: true });
  await new Promise((r) => setTimeout(r, 150));
  await rpc('tick');
  rOnce = (await mcp.callTool('hub_schedule_list')).data.schedules.find((s) => s.id === retryOnceId);
  assert.equal(rOnce, undefined, 'default once schedule must auto-delete after retry recovers and completes 1/1');
  const retryInbox = await mcp.callTool('hub_inbox', { limit: 20 });
  const retryRunRec = retryInbox.data.items.find((n) => n.topic === `schedule.${retryOnceId}` && n.kind === 'schedule_run');
  assert.ok(retryRunRec && retryRunRec.delivery?.ok === true, 'recovered auto-deleted once schedule must preserve ok schedule_run in Inbox');

  // 15. Exhausting all 3 retries transitions cleanly to error without infinite loop (cron)
  writeFileSync(failFlagPath, '1');
  const exhaustCron = await mcp.callTool('hub_schedule_create', {
    name: 'Exhaust Retry Cron',
    triggerType: 'cron',
    cron: '* * * * *',
    timezone: 'UTC',
    action: 'wake_agent',
    targetAgent: 'chief-of-staff',
    fallbackNewConversation: false,
    prompt: 'Should exhaust 3 retries cleanly.',
  });
  assert.equal(exhaustCron.data.ok, true);
  const exhaustId = exhaustCron.data.schedule.id;

  await rpc('tick');
  let ex = (await mcp.callTool('hub_schedule_list')).data.schedules.find((s) => s.id === exhaustId);
  assert.equal(ex.lastStatus, 'retrying');
  assert.equal(ex.retryCount, 1);

  await new Promise((r) => setTimeout(r, 150));
  await rpc('tick');
  ex = (await mcp.callTool('hub_schedule_list')).data.schedules.find((s) => s.id === exhaustId);
  assert.equal(ex.lastStatus, 'retrying');
  assert.equal(ex.retryCount, 2);

  await new Promise((r) => setTimeout(r, 150));
  await rpc('tick');
  ex = (await mcp.callTool('hub_schedule_list')).data.schedules.find((s) => s.id === exhaustId);
  assert.equal(ex.lastStatus, 'error');
  assert.equal(ex.retryCount, 3);
  assert.equal(ex.nextRetryAt, null);
  assert.ok(ex.lastBucket, 'must record lastBucket after retry exhaustion');
  assert.equal(ex.runCount, 1);

  // Subsequent ticks must NOT infinite-loop
  await new Promise((r) => setTimeout(r, 150));
  await rpc('tick');
  ex = (await mcp.callTool('hub_schedule_list')).data.schedules.find((s) => s.id === exhaustId);
  assert.equal(ex.retryCount, 3);
  assert.equal(ex.runCount, 1);

  const exhaustInbox = await mcp.callTool('hub_inbox', { unreadOnly: true, limit: 20 });
  const exhaustNotif = exhaustInbox.data.items.find((n) => n.topic === `schedule.${exhaustId}.failed`);
  assert.ok(exhaustNotif, 'retry exhaustion must leave an unread inbox notification');
  rmSync(failFlagPath, { force: true });

  // 16. Two-phase handoff history, schedule prompt/convId migration, register-rebind fallback, and handoff/query kinds
  const badHandoff = await mcp.callTool('hub_handoff_agent', {
    name: 'ops-lead',
    oldConversationId: randomUUID(),
    newConversationId: randomUUID(),
    reason: 'rotation',
  });
  assert.equal(badHandoff.data.ok, false);
  assert.match(badHandoff.data.error, /mismatch/i);

  const schedForHandoff = await mcp.callTool('hub_schedule_create', {
    name: 'Handoff Target Schedule',
    triggerType: 'cron',
    cron: '15 10 * * *',
    action: 'wake_agent',
    conversationId: lrConvId,
    prompt: `Check session ${lrConvId} backlog`,
    enabled: false,
  });
  assert.equal(schedForHandoff.data.ok, true);
  const handoffSchedId = schedForHandoff.data.schedule.id;

  const gen2Id = randomUUID();
  const handoff1 = await mcp.callTool('hub_handoff_agent', {
    name: 'ops-lead',
    oldConversationId: lrConvId,
    newConversationId: gen2Id,
    reason: 'context-rotation',
    summary: 'Gen 1 completed initial setup.',
    migrateSchedules: true,
  });
  assert.equal(handoff1.data.ok, true);
  assert.equal(handoff1.data.agent.generation, 2);
  assert.equal(handoff1.data.agent.previousConversationId, lrConvId);
  assert.equal(handoff1.data.agent.conversationId, gen2Id);
  assert.equal(handoff1.data.agent.handoffHistory.length, 1);
  assert.equal(handoff1.data.agent.handoffHistory[0].generation, 1);
  assert.equal(handoff1.data.agent.handoffHistory[0].conversationId, lrConvId);
  assert.equal(handoff1.data.agent.handoffHistory[0].reason, 'context-rotation');

  const schedAfterH1Compact = await mcp.callTool('hub_schedule_list', {});
  const migratedSchedCompact = schedAfterH1Compact.data.schedules.find((s) => s.id === handoffSchedId);
  assert.equal(migratedSchedCompact.conversationId, gen2Id);
  assert.equal(migratedSchedCompact.prompt, undefined, 'Default compact hub_schedule_list must omit prompt');

  const schedAfterH1 = await mcp.callTool('hub_schedule_list', { verbose: true });
  const migratedSched1 = schedAfterH1.data.schedules.find((s) => s.id === handoffSchedId);
  assert.equal(migratedSched1.conversationId, gen2Id);
  assert.ok(migratedSched1.prompt.includes(gen2Id));
  assert.ok(!migratedSched1.prompt.includes(lrConvId));

  const gen3Id = randomUUID();
  const handoff2 = await mcp.callTool('hub_handoff_agent', {
    name: 'ops-lead',
    oldConversationId: gen2Id,
    newConversationId: gen3Id,
    reason: 'planned-rotation',
    summary: 'Gen 2 handed over runtime ownership.',
  });
  assert.equal(handoff2.data.ok, true);
  assert.equal(handoff2.data.agent.generation, 3);
  assert.equal(handoff2.data.agent.previousConversationId, gen2Id);
  assert.equal(handoff2.data.agent.handoffHistory.length, 2);
  assert.deepEqual(
    handoff2.data.agent.handoffHistory.map((h) => [h.generation, h.conversationId]),
    [
      [1, lrConvId],
      [2, gen2Id],
    ],
  );

  const discByPrev = await mcp.callTool('hub_discover_agents', { query: gen2Id });
  assert.equal(discByPrev.data.count, 1);
  assert.equal(discByPrev.data.agents[0].name, 'ops-lead');

  const workerPrevId = regWorker.data.agent.conversationId;
  const workerRebindId = randomUUID();
  const workerRebind = await mcp.callTool('hub_register_agent', {
    name: 'build-worker',
    conversationId: workerRebindId,
    status: 'online',
  });
  assert.equal(workerRebind.data.ok, true);
  assert.equal(workerRebind.data.agent.generation, 2);
  assert.equal(workerRebind.data.agent.previousConversationId, workerPrevId);
  assert.equal(workerRebind.data.agent.handoffHistory.length, 1);
  assert.equal(workerRebind.data.agent.handoffHistory[0].reason, 'register-rebind');

  const msgHandoff = await mcp.callTool('hub_send_to_agent', {
    target: 'ops-lead',
    from: 'ops-lead',
    kind: 'handoff',
    title: '[handoff-ack] READY',
    message: 'Takeover confirmed.',
  });
  assert.equal(msgHandoff.data.ok, true);
  assert.equal(msgHandoff.data.kind, 'handoff');
  assert.equal(msgHandoff.data.topic, 'agent.handoff');

  const msgQueryPrev = await mcp.callTool('hub_send_to_agent', {
    target: lrConvId,
    from: 'ops-lead',
    kind: 'query',
    title: 'Prior stretch question',
    message: 'Why was this config chosen?',
  });
  assert.equal(msgQueryPrev.data.ok, true);
  assert.equal(msgQueryPrev.data.kind, 'query');
  assert.equal(msgQueryPrev.data.topic, 'agent.query');

  const decoyPromptUuid = randomUUID();
  const spawnedAgy = await mcp.callTool('hub_spawn_session', {
    prompt: `Verify AGY adapter spawnSession via hub_spawn_session (reporting to ${decoyPromptUuid})`,
    title: 'AGY Spawned Worker',
    model: 'flash',
    from: 'chief-of-staff',
    registerAs: {
      name: 'agy-spawned-worker',
      agentType: 'worker',
      reportsTo: 'ops-lead',
      role: 'Spawned Worker',
    },
  });
  assert.equal(spawnedAgy.data.ok, true);
  assert.equal(spawnedAgy.data.adapter, 'antigravity');
  assert.ok(spawnedAgy.data.sessionId);
  assert.notEqual(
    spawnedAgy.data.sessionId,
    decoyPromptUuid,
    'spawnSession must return response.newConversation.conversationId rather than first UUID echoed in prompt'
  );
  assert.equal(spawnedAgy.data.registeredAgent?.name, 'agy-spawned-worker');

  // Direct unit regression tests for extractSpawnSessionId precedence in adapters/antigravity.mjs
  {
    const decoyId = randomUUID();
    const realNewId = randomUUID();
    const agyJsonAdapter = createAntigravityAdapter({
      lsAddress: '',
      csrfToken: '',
      execFn: async () => ({
        ok: true,
        stdout: JSON.stringify({
          response: {
            newConversation: {
              prompt: `Team worker reporting to chief-of-staff (${decoyId})`,
              conversationId: realNewId,
            },
          },
        }),
        stderr: '',
      }),
    });
    const resJson = await agyJsonAdapter.spawnSession(`Team worker reporting to chief-of-staff (${decoyId})`);
    assert.equal(resJson.ok, true);
    assert.equal(resJson.sessionId, realNewId);
    assert.equal(resJson.conversationId, realNewId);

    const realFallbackId = randomUUID();
    const agyRegexFallbackAdapter = createAntigravityAdapter({
      lsAddress: '',
      csrfToken: '',
      execFn: async () => ({
        ok: true,
        stdout: `INFO spawned\n"prompt": "reporting to (${decoyId})"\n"conversationId": "${realFallbackId}"\n[truncated`,
        stderr: '',
      }),
    });
    const resTargeted = await agyRegexFallbackAdapter.spawnSession(`reporting to (${decoyId})`);
    assert.equal(resTargeted.sessionId, realFallbackId);

    const bareUuidId = randomUUID();
    const agyBareAdapter = createAntigravityAdapter({
      lsAddress: '',
      csrfToken: '',
      execFn: async () => ({ ok: true, stdout: `${bareUuidId}\n`, stderr: '' }),
    });
    const resBare = await agyBareAdapter.spawnSession('bare');
    assert.equal(resBare.sessionId, bareUuidId);

    // Direct unit regression tests for archiveSession & renameSession in adapters/antigravity.mjs (unsupported without env + mock ConversationService)
    const agyNoEnvAdapter = createAntigravityAdapter({ lsAddress: '', csrfToken: '' });
    assert.equal(agyNoEnvAdapter.canArchiveSession(), false);
    assert.equal(agyNoEnvAdapter.canRenameSession(), false);
    const noEnvArch = await agyNoEnvAdapter.archiveSession(realNewId);
    assert.equal(noEnvArch.ok, false);
    assert.equal(noEnvArch.unsupported, true);
    const noEnvRename = await agyNoEnvAdapter.renameSession(realNewId, 'Clean Title');
    assert.equal(noEnvRename.ok, false);
    assert.equal(noEnvRename.unsupported, true);

    const receivedCalls = [];
    const mockCsServer = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        receivedCalls.push({
          method: req.method,
          url: req.url,
          contentType: req.headers['content-type'],
          connectProtocol: req.headers['connect-protocol-version'],
          csrfToken: req.headers['x-antigravity-csrf-token'],
          body: JSON.parse(body || '{}'),
        });
        const parsed = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            id: parsed.conversationId,
            annotations: parsed.annotations,
          },
        }));
      });
    });
    await new Promise((r) => mockCsServer.listen(0, '127.0.0.1', r));
    try {
      const { port } = mockCsServer.address();
      const testToken = `csrf-${randomUUID()}`;
      const agyArchiveAdapter = createAntigravityAdapter({
        lsAddress: `127.0.0.1:${port}`,
        csrfToken: testToken,
      });
      assert.equal(agyArchiveAdapter.canArchiveSession(), true);
      assert.equal(agyArchiveAdapter.canRenameSession(), true);
      const archOk = await agyArchiveAdapter.archiveSession(realNewId, { archived: true });
      assert.equal(archOk.ok, true);
      assert.equal(archOk.sessionId, realNewId);
      assert.equal(archOk.archived, true);
      assert.equal(receivedCalls.length, 1);
      assert.equal(receivedCalls[0].method, 'POST');
      assert.equal(receivedCalls[0].url, '/product.v1.ConversationService/UpdateConversation');
      assert.equal(receivedCalls[0].connectProtocol, '1');
      assert.equal(receivedCalls[0].csrfToken, testToken);
      assert.deepEqual(receivedCalls[0].body, {
        conversationId: realNewId,
        annotations: { archived: true },
      });

      const unarchOk = await agyArchiveAdapter.archiveSession(realNewId, { archived: false });
      assert.equal(unarchOk.ok, true);
      assert.equal(unarchOk.archived, false);
      assert.deepEqual(receivedCalls[1].body, {
        conversationId: realNewId,
        annotations: { archived: false },
      });

      const renameOk = await agyArchiveAdapter.renameSession(realNewId, 'Daily Digest & Research');
      assert.equal(renameOk.ok, true);
      assert.equal(renameOk.sessionId, realNewId);
      assert.equal(renameOk.title, 'Daily Digest & Research');
      assert.deepEqual(receivedCalls[2].body, {
        conversationId: realNewId,
        annotations: { title: 'Daily Digest & Research' },
      });

      const emptyRename = await agyArchiveAdapter.renameSession(realNewId, '   ');
      assert.equal(emptyRename.ok, false);
      assert.match(String(emptyRename.error || ''), /title is required/i);
    } finally {
      await new Promise((r) => mockCsServer.close(r));
    }
  }

  // 17. Graceful reload op: flushes state, unlinks hub.sock, and exits cleanly (code 0)
  const exitPromise = new Promise((resolvePromise) => {
    sidecar.once('exit', (code) => resolvePromise(code));
  });
  const rel = await rpc('reload');
  assert.equal(rel.ok, true);
  assert.equal(rel.reloading, true);
  const exitCode = await exitPromise;
  assert.equal(exitCode, 0, 'Sidecar should exit 0 after graceful reload');
  assert.ok(!existsSync(sockPath), 'hub.sock should be unlinked on clean exit');
  assert.ok(existsSync(dbFile), 'state.db should exist after reload');
  const flushedState = readStoreSnapshot(tmpDir);
  assert.equal(flushedState.storage, 'sqlite');
  assert.ok(flushedState.logs[0].includes('Graceful reload requested'));

  // 14. Verify MCP offlineFallback while sidecar is stopped (reading state.db)
  const offStatus = await mcp.callTool('hub_status');
  assert.equal(offStatus.data.ok, true);
  assert.equal(offStatus.data.running, false);
  assert.equal(offStatus.data.storage, 'sqlite');

  const offDiscoverCompact = await mcp.callTool('hub_discover_agents', { reportsTo: 'chief-of-staff' });
  assert.equal(offDiscoverCompact.data.ok, true);
  assert.equal(offDiscoverCompact.data.running, false);
  assert.equal(offDiscoverCompact.data.compact, true);
  assert.equal(offDiscoverCompact.data.count, 1);
  assert.equal(offDiscoverCompact.data.agents[0].homeDir, customHome);
  assert.equal(offDiscoverCompact.data.agents[0].generation, 3);
  assert.equal(offDiscoverCompact.data.agents[0].handoffHistory, undefined, 'Compact offline hub_discover_agents must omit handoffHistory');

  const offDiscover = await mcp.callTool('hub_discover_agents', { reportsTo: 'chief-of-staff', verbose: true });
  assert.equal(offDiscover.data.ok, true);
  assert.equal(offDiscover.data.running, false);
  assert.equal(offDiscover.data.count, 1);
  assert.equal(offDiscover.data.agents[0].homeDir, customHome);
  assert.equal(offDiscover.data.agents[0].generation, 3);
  assert.equal(offDiscover.data.agents[0].handoffHistory.length, 2);
  assert.ok(offDiscover.data.agents[0].previousConversationId);

  await mcp.close();
  mcp = null;

  // 18. Standalone core/daemon.mjs E2E (zero sidecar_sdk) with NOOP adapter, localhost HTTP UI & sessionId aliases
  const noopDir = join(tmpDir, 'standalone-noop');
  const noopSock = join(noopDir, 'hub.sock');
  const noopDaemon = spawn(process.execPath, [DAEMON_MJS, `--data-dir=${noopDir}`, '--adapter=noop', '--http-port=0'], {
    env: {
      ...process.env,
      PERSONAL_HUB_DATA_DIR: noopDir,
      PERSONAL_HUB_ADAPTER: 'noop',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let noopHttpUrl = null;
  noopDaemon.stdout.setEncoding('utf8');
  noopDaemon.stdout.on('data', (chunk) => {
    const m = chunk.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (m) noopHttpUrl = m[0];
  });
  try {
    for (let i = 0; i < 60 && !existsSync(noopSock); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(existsSync(noopSock), 'Standalone noop daemon hub.sock did not appear');

    const genericSessId = randomUUID();
    const genericProjId = randomUUID();
    const noopMcp = createMcpClient(
      { PERSONAL_HUB_SESSION_ID: genericSessId, PERSONAL_HUB_PROJECT_ID: genericProjId },
      noopDir,
    );
    try {
      const noopStatus = await noopMcp.callTool('hub_status');
      assert.equal(noopStatus.data.ok, true);
      assert.equal(noopStatus.data.adapter, 'noop');

      const regGeneric = await noopMcp.callTool('hub_register_agent', {
        name: 'claude-lead',
        agentType: 'lead',
        role: 'Generic Domain Lead',
      });
      assert.equal(regGeneric.data.ok, true);
      assert.equal(regGeneric.data.agent.sessionId, genericSessId);
      assert.equal(regGeneric.data.agent.conversationId, genericSessId);
      assert.equal(regGeneric.data.agent.projectId, genericProjId);

      const spawnedNoop = await noopMcp.callTool('hub_spawn_session', {
        prompt: 'Verify noop session spawning and pre-registration',
        title: 'Noop Worker',
        from: 'claude-lead',
        registerAs: {
          name: 'noop-worker',
          agentType: 'worker',
          reportsTo: 'claude-lead',
          role: 'Noop Worker',
        },
      });
      assert.equal(spawnedNoop.data.ok, true);
      assert.equal(spawnedNoop.data.adapter, 'noop');
      assert.ok(spawnedNoop.data.sessionId);
      assert.equal(spawnedNoop.data.registeredAgent?.name, 'noop-worker');
      assert.equal(spawnedNoop.data.registeredAgent?.reportsTo, 'claude-lead');

      const noopInbox = await noopMcp.callTool('hub_inbox', { limit: 10 });
      assert.ok(noopInbox.data.items.some((n) => n.kind === 'agent_spawn' && n.topic === 'agent.spawn'));

      const rotatedNoopId = randomUUID();
      const handoffAlias = await noopMcp.callTool('hub_handoff_agent', {
        name: 'claude-lead',
        oldSessionId: genericSessId,
        newSessionId: rotatedNoopId,
        reason: 'sessionId-alias-check',
        summary: 'Validated sessionId aliases end-to-end.',
      });
      assert.equal(handoffAlias.data.ok, true);
      assert.equal(handoffAlias.data.sessionId, rotatedNoopId);
      assert.equal(handoffAlias.data.agent.generation, 2);

      // Verify standalone HTTP Web UI & REST API (bound strictly to 127.0.0.1, zero preload.js)
      for (let i = 0; i < 40 && !noopHttpUrl; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(noopHttpUrl, 'Standalone daemon did not advertise 127.0.0.1 HTTP URL');
      const uiHtmlRes = await fetch(`${noopHttpUrl}/`);
      assert.equal(uiHtmlRes.status, 200);
      const uiHtml = await uiHtmlRes.text();
      assert.ok(uiHtml.includes('<title>Personal Hub</title>'));
      assert.ok(uiHtml.includes('id="tab-inbox" aria-selected="true"'), 'Inbox must be the default primary tab');
      assert.ok(uiHtml.includes('/styles.css?v=40') && uiHtml.includes('/app.js?v=40'));
      assert.ok(uiHtml.includes('data-sfilter="watcher"'), 'Schedules filter bar must expose Watcher pill');
      assert.ok(uiHtml.includes('id="row-watcher"'), 'New Schedule modal must expose watcher inputs');
      assert.ok(uiHtml.includes('id="peers-section"'), 'Agents tab must include Peer Hubs section');
      assert.ok(uiHtml.includes('id="dlg-pair-pin"') && uiHtml.includes('id="dlg-join-peer"') && uiHtml.includes('id="dlg-add-peer"'), 'Federation pairing modals must exist');
      assert.ok(uiHtml.includes('id="runtime-names-datalist"'), 'Register modal must expose runtime-names-datalist');
      assert.ok(uiHtml.includes('<code>hub_archive_session</code>'), 'Store card must list hub_archive_session');
      assert.ok(uiHtml.includes('<code>hub_rename_session</code>'), 'Store card must list hub_rename_session');
      assert.ok(uiHtml.includes('<code>hub_memory_search</code>'), 'Store card must list hub_memory_search');
      assert.ok(uiHtml.includes('<code>hub_peers</code>'), 'Store card must list hub_peers');
      assert.ok(uiHtml.includes('<code>hub_send_file</code>'), 'Store card must list hub_send_file');
      assert.ok(uiHtml.includes('<code>hub_exec</code>'), 'Store card must list hub_exec');
      assert.ok(!uiHtml.includes('type="submit" value="cancel"'), 'Modals must not use type="submit" value="cancel" (breaks Enter key submission)');
      for (const submitId of ['submit-register', 'submit-message', 'submit-schedule', 'submit-notify', 'submit-event', 'submit-join-peer', 'submit-add-peer']) {
        assert.ok(
          uiHtml.includes(`type="submit" class="btn btn-primary" id="${submitId}"`),
          `Primary modal button #${submitId} must be type="submit"`
        );
      }
      assert.ok(uiHtml.includes('data-close-dialog'), 'Modal close/cancel buttons must use data-close-dialog');
      if (process.platform !== 'win32') {
        assert.equal(statSync(noopDir).mode & 0o777, 0o700, 'DATA_DIR must be created with 0700 permissions');
      }
      assert.ok(uiHtml.includes('id="toast" class="toast" popover="manual"'), '#toast must use popover="manual" for top-layer display');
      assert.ok(!uiHtml.includes('id="toast" class="toast" role="status" aria-live="polite" hidden'), '#toast must not carry static hidden attribute alongside popover="manual"');
      assert.ok(uiHtml.includes('id="quota-popover"'), 'Topbar quota popover should be present in index.html');
      assert.ok(uiHtml.includes('<link rel="icon"'), 'Inline SVG favicon should be present in index.html');
      assert.ok(uiHtml.includes('id="model-presets"'), 'Schedule modal should use model-presets datalist');
      assert.ok(!uiHtml.includes('name="conversationId" required'), 'Register modal conversationId input should be optional');
      assert.ok(uiHtml.includes('id="msg-target-input"'), 'New Message modal must have a visible recipient input');
      assert.ok(!uiHtml.includes('<input type="hidden" name="target">'), 'New Message modal must not use a hidden target input');
      assert.ok(uiHtml.includes('<code>personal_hub_mcp</code>') && !uiHtml.includes('`personal_hub_mcp`'), 'Store card must use <code> instead of literal backticks');
      assert.ok(!uiHtml.includes('/preload.js'), 'Standalone HTML must not include AGY /preload.js');

      const faviconRes = await fetch(`${noopHttpUrl}/favicon.ico`);
      assert.ok(faviconRes.status === 204 || faviconRes.status === 200, 'GET /favicon.ico must not return 404');

      const uiJsRes = await fetch(`${noopHttpUrl}/app.js?v=33`);
      assert.equal(uiJsRes.status, 200);
      const uiJsText = await uiJsRes.text();
      assert.ok(
        uiJsText.includes('renderAgents') &&
          uiJsText.includes('renderMarkdown') &&
          uiJsText.includes('renderQuota') &&
          uiJsText.includes('formatSnippet') &&
          uiJsText.includes('groupInboxThreads') &&
          uiJsText.includes('coalesceThreadMessages') &&
          uiJsText.includes('formatParticipantsLabel') &&
          uiJsText.includes('data-quick-reply-target') &&
          uiJsText.includes('data-archive-agent') &&
          uiJsText.includes('flushRawStoreJson') &&
          uiJsText.includes('isStoreTabActive') &&
          uiJsText.includes('availableRuntimes') &&
          uiJsText.includes('storagePath') &&
          uiJsText.includes('showPopover()') &&
          uiJsText.includes('hidePopover()')
      );
      const reportValidityCount = (uiJsText.match(/form\.reportValidity\(\)/g) || []).length;
      assert.ok(reportValidityCount >= 5, `Expected reportValidity() on all 5 modal submit handlers, found ${reportValidityCount}`);

      const uiCssRes = await fetch(`${noopHttpUrl}/styles.css?v=33`);
      assert.equal(uiCssRes.status, 200);
      const uiCssText = await uiCssRes.text();
      assert.ok(
        uiCssText.includes('--hub-bg') &&
          uiCssText.includes('.broadcast-recipients') &&
          uiCssText.includes('.quick-reply-select') &&
          uiCssText.includes('.quota-bar') &&
          uiCssText.includes('#toast.toast') &&
          uiCssText.includes('inset: auto 16px 16px auto')
      );

      // Localhost HTTP CSRF / Cross-Origin / Host-rebinding hardening checks
      {
        const textPlainRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ name: 'csrf-probe' }),
        });
        assert.equal(textPlainRes.status, 415, 'Non-JSON Content-Type on POST must return 415');

        const formEncRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'name=csrf-probe',
        });
        assert.equal(formEncRes.status, 415, 'Form-encoded POST must return 415');

        const spoofedCtRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json-evil' },
          body: JSON.stringify({ name: 'csrf-probe' }),
        });
        assert.equal(spoofedCtRes.status, 415, 'Spoofed Content-Type application/json-evil must return 415');

        // Non-object JSON bodies (null, array, primitive) must return HTTP 400 (never 500)
        for (const badBody of ['null', '[]', '"hello"', '123']) {
          const nonObjRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: badBody,
          });
          assert.equal(nonObjRes.status, 400, `JSON body ${badBody} must return HTTP 400`);
          const nonObjJson = await nonObjRes.json();
          assert.equal(nonObjJson.ok, false);
          assert.match(String(nonObjJson.error || ''), /JSON object/i);
        }

        // GET /health?foo=1 must match pathname and return 200
        const healthQueryRes = await fetch(`${noopHttpUrl}/health?foo=1`);
        assert.equal(healthQueryRes.status, 200, 'GET /health?foo=1 must return 200');
        const healthQueryJson = await healthQueryRes.json();
        assert.equal(healthQueryJson.ok, true);

        const evilOriginRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://evil.example',
          },
          body: JSON.stringify({ name: 'csrf-probe' }),
        });
        assert.equal(evilOriginRes.status, 403, 'Cross-origin Origin header must return 403');

        const nullOriginRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'null',
          },
          body: JSON.stringify({ name: 'csrf-probe' }),
        });
        assert.equal(nullOriginRes.status, 403, 'Origin: null must return 403');

        const parsedNoopUrl = new URL(noopHttpUrl);
        const badHostStatus = await new Promise((resolvePromise, reject) => {
          const req = httpRequest(
            {
              host: parsedNoopUrl.hostname,
              port: Number(parsedNoopUrl.port),
              path: '/api/agents/register',
              method: 'POST',
              headers: {
                Host: 'evil.example:3777',
                'Content-Type': 'application/json',
                'Content-Length': 2,
              },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolvePromise(res.statusCode));
            }
          );
          req.on('error', reject);
          req.end('{}');
        });
        assert.equal(badHostStatus, 403, 'Non-localhost Host header must return 403 (DNS rebinding guard)');

        // Cross-port localhost Origin must return 403
        const crossPortOriginRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'http://localhost:9999',
          },
          body: JSON.stringify({ name: 'csrf-cross-port' }),
        });
        assert.equal(crossPortOriginRes.status, 403, 'Cross-port localhost Origin must return 403');

        // HTTPS localhost Origin on plain HTTP server must return 403
        const httpsLocalOriginRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: `https://127.0.0.1:${parsedNoopUrl.port}`,
          },
          body: JSON.stringify({ name: 'csrf-https-scheme' }),
        });
        assert.equal(httpsLocalOriginRes.status, 403, 'HTTPS localhost Origin on plain HTTP server must return 403');

        // Explicit empty Origin: "" header must return 403
        const emptyOriginStatus = await new Promise((resolvePromise, reject) => {
          const req = httpRequest(
            {
              host: parsedNoopUrl.hostname,
              port: Number(parsedNoopUrl.port),
              path: '/api/agents/register',
              method: 'POST',
              headers: {
                Origin: '',
                'Content-Type': 'application/json',
                'Content-Length': 2,
              },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolvePromise(res.statusCode));
            }
          );
          req.on('error', reject);
          req.end('{}');
        });
        assert.equal(emptyOriginStatus, 403, 'Explicit empty Origin header must return 403');

        // TCP HTTP POST /rpc must be disabled (404); /rpc is strictly Unix-socket only
        const tcpRpcRes = await fetch(`${noopHttpUrl}/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'status', params: {} }),
        });
        assert.equal(tcpRpcRes.status, 404, 'TCP HTTP POST /rpc must return 404');

        // Unix socket /rpc must still work (including renameSession + HTTP POST /api/sessions/rename + MCP hub_rename_session)
        const unixRpcRes = await rpcOnSocket(noopSock, 'status');
        assert.equal(unixRpcRes.ok, true);
        assert.equal(unixRpcRes.capabilities?.renameSession, true);

        const rpcRename = await rpcOnSocket(noopSock, 'renameSession', {
          target: 'claude-lead',
          title: 'Clean Research Lead',
          from: 'tester',
        });
        assert.equal(rpcRename.ok, true);
        assert.equal(rpcRename.agent, 'claude-lead');
        assert.equal(rpcRename.title, 'Clean Research Lead');
        assert.equal(rpcRename.adapter, 'noop');

        const httpRenameRes = await fetch(`${noopHttpUrl}/api/sessions/rename`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: noopHttpUrl },
          body: JSON.stringify({ target: 'claude-lead', title: 'HTTP Renamed Lead' }),
        });
        assert.equal(httpRenameRes.status, 200);
        const httpRenameJson = await httpRenameRes.json();
        assert.equal(httpRenameJson.ok, true);
        assert.equal(httpRenameJson.title, 'HTTP Renamed Lead');

        const httpRenameBad = await fetch(`${noopHttpUrl}/api/sessions/rename`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: noopHttpUrl },
          body: JSON.stringify({ target: 'claude-lead', title: '   ' }),
        });
        assert.equal(httpRenameBad.status, 400, 'POST /api/sessions/rename with blank title must return HTTP 400');

        const mcpRename = await noopMcp.callTool('hub_rename_session', {
          target: 'claude-lead',
          title: 'MCP Renamed Lead',
          from: 'tester',
        });
        assert.equal(mcpRename.data.ok, true);
        assert.equal(mcpRename.data.title, 'MCP Renamed Lead');
        assert.equal(mcpRename.data.agent, 'claude-lead');

        const legitPostRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: noopHttpUrl,
          },
          body: JSON.stringify({ name: 'csrf-legit-agent' }),
        });
        assert.equal(legitPostRes.status, 200, 'Same-origin localhost JSON POST must succeed');
        const legitPostJson = await legitPostRes.json();
        assert.equal(legitPostJson.ok, true);
        assert.equal(legitPostJson.generatedSessionId, true);
        assert.equal(legitPostJson.agent.sessionId, 'standalone-csrf-legit-agent');
        assert.equal(legitPostJson.agent.role, 'Domain Lead');

        // Default role inference per agentType (worker -> Worker, chief-of-staff -> Chief of Staff)
        const workerRoleRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'role-default-worker', agentType: 'worker' }),
        });
        assert.equal((await workerRoleRes.json()).agent.role, 'Worker');
        const cosRoleRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'chief-of-staff' }),
        });
        const cosRoleJson = await cosRoleRes.json();
        assert.equal(cosRoleJson.agent.agentType, 'chief-of-staff');
        assert.equal(cosRoleJson.agent.role, 'Chief of Staff');

        // registerAgent rejects non-positive / invalid ttlMinutes with HTTP 400
        for (const badTtl of [0, -5, 'not-a-number']) {
          const badTtlRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'bad-ttl-agent', ttlMinutes: badTtl }),
          });
          assert.equal(badTtlRes.status, 400, `ttlMinutes=${JSON.stringify(badTtl)} must return HTTP 400`);
          const badTtlJson = await badTtlRes.json();
          assert.equal(badTtlJson.ok, false);
          assert.match(String(badTtlJson.error || ''), /ttlMinutes must be a positive number/i);
        }

        // Adapter auto-detect prioritizes PERSONAL_HUB_CMD_SPAWN/SEND over ANTIGRAVITY_AGENTAPI_EXE
        const savedAdapterEnv = process.env.PERSONAL_HUB_ADAPTER;
        const savedCmdSpawn = process.env.PERSONAL_HUB_CMD_SPAWN;
        const savedAgyExe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
        try {
          delete process.env.PERSONAL_HUB_ADAPTER;
          process.env.PERSONAL_HUB_CMD_SPAWN = '["echo","ok"]';
          process.env.ANTIGRAVITY_AGENTAPI_EXE = mockAgentApi;
          assert.equal(resolveAdapterName(), 'command', 'PERSONAL_HUB_CMD_* must take priority over AGY auto-detect');
        } finally {
          if (savedAdapterEnv === undefined) delete process.env.PERSONAL_HUB_ADAPTER;
          else process.env.PERSONAL_HUB_ADAPTER = savedAdapterEnv;
          if (savedCmdSpawn === undefined) delete process.env.PERSONAL_HUB_CMD_SPAWN;
          else process.env.PERSONAL_HUB_CMD_SPAWN = savedCmdSpawn;
          if (savedAgyExe === undefined) delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
          else process.env.ANTIGRAVITY_AGENTAPI_EXE = savedAgyExe;
        }
      }

      // --help exits 0 without touching disk; mcp/server.mjs --data-dir=... connects cleanly; standalone register ergonomics
      {
        const untouchedDir = join(tmpDir, 'never-created-by-help');
        const daemonHelpOut = execFileSync(process.execPath, [DAEMON_MJS, '--help', '--data-dir', untouchedDir], {
          encoding: 'utf8',
        });
        assert.match(daemonHelpOut, /--data-dir/);
        assert.match(daemonHelpOut, /PERSONAL_HUB_TIMEZONE/);
        assert.ok(!existsSync(untouchedDir), 'daemon --help must not create data dir on disk');

        // Unknown --adapter must exit 2 cleanly without a stack trace
        const badAdapterProc = spawn(process.execPath, [DAEMON_MJS, '--adapter', 'bogus'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let badAdapterErr = '';
        badAdapterProc.stderr.on('data', (c) => { badAdapterErr += c.toString(); });
        const badAdapterCode = await new Promise((resolvePromise) => {
          badAdapterProc.once('exit', (code) => resolvePromise(code));
        });
        assert.equal(badAdapterCode, 2, 'Unknown --adapter must exit with code 2');
        assert.match(badAdapterErr, /^Error: Unknown Personal Hub adapter "bogus"/m);
        assert.ok(!badAdapterErr.includes('    at '), 'Unknown --adapter must not print a stack trace');

        // Unexpected positional arguments & explicit empty flag values must exit 2 cleanly (no stack trace)
        const cliRejectionCases = [
          [DAEMON_MJS, ['status'], /Unexpected argument "status"/],
          [DAEMON_MJS, ['--adapter='], /--adapter requires a non-empty value/],
          [DAEMON_MJS, ['--adapter', ''], /--adapter requires a non-empty value/],
          [DAEMON_MJS, ['--data-dir='], /--data-dir requires a non-empty value/],
          [DAEMON_MJS, ['--data-dir', '   '], /--data-dir requires a non-empty value/],
          [DAEMON_MJS, ['--timezone='], /--timezone requires a non-empty value/],
          [DAEMON_MJS, ['--http-port='], /--http-port requires a non-empty value/],
          [DAEMON_MJS, ['--http-host='], /--http-host requires a non-empty value/],
          [MCP_MJS, ['bogus'], /Unexpected argument "bogus"/],
          [MCP_MJS, ['--data-dir='], /--data-dir requires a non-empty value/],
          [MCP_MJS, ['--data-dir', ''], /--data-dir requires a non-empty value/],
        ];
        for (const [scriptPath, cliArgsCase, expectedRe] of cliRejectionCases) {
          const p = spawn(process.execPath, [scriptPath, ...cliArgsCase], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let errOut = '';
          p.stderr.on('data', (c) => { errOut += c.toString(); });
          const exitCode = await new Promise((resolvePromise) => {
            p.once('exit', (code) => resolvePromise(code));
          });
          assert.equal(exitCode, 2, `${scriptPath} ${cliArgsCase.join(' ')} must exit 2`);
          assert.match(errOut, /^Error:/m);
          assert.match(errOut, expectedRe);
          assert.ok(!errOut.includes('    at '), `Must not print a stack trace for ${cliArgsCase.join(' ')}`);
        }

        const mcpHelpOut = execFileSync(process.execPath, [MCP_MJS, '--help', '--data-dir', untouchedDir], {
          encoding: 'utf8',
        });
        assert.match(mcpHelpOut, /--data-dir/);
        assert.ok(!existsSync(untouchedDir), 'mcp --help must not create data dir on disk');

        // Standalone MCP connected via --data-dir CLI arg (not env) with leaked AGY env vars must stay isolated
        const leakedConvId = randomUUID();
        const leakedProjId = randomUUID();
        const cliFlagMcp = createMcpClient(
          {
            ANTIGRAVITY_CONVERSATION_ID: leakedConvId,
            ANTIGRAVITY_PROJECT_ID: leakedProjId,
          },
          null,
          MCP_MJS,
          ['--data-dir', noopDir]
        );
        try {
          const stCli = await cliFlagMcp.callTool('hub_status');
          assert.equal(stCli.data.ok, true);
          assert.equal(stCli.data.adapter, 'noop');

          const soloReg = await cliFlagMcp.callTool('hub_register_agent', {
            name: 'solo-standalone-agent',
            role: 'Helper',
          });
          assert.equal(soloReg.data.ok, true);
          assert.equal(soloReg.data.generatedSessionId, true);
          assert.equal(soloReg.data.agent.sessionId, 'standalone-solo-standalone-agent');
          assert.notEqual(soloReg.data.agent.sessionId, leakedConvId, 'Isolated --data-dir must not leak ANTIGRAVITY_CONVERSATION_ID');
          assert.equal(soloReg.data.agent.projectId, '', 'Isolated --data-dir must not leak ANTIGRAVITY_PROJECT_ID');

          // Heartbeat update by name reuses existing generated sessionId cleanly
          const soloHb = await cliFlagMcp.callTool('hub_register_agent', {
            name: 'solo-standalone-agent',
            status: 'idle',
          });
          assert.equal(soloHb.data.ok, true);
          assert.equal(soloHb.data.agent.sessionId, 'standalone-solo-standalone-agent');
          assert.equal(soloHb.data.agent.status, 'idle');

          // role: "Chief of Staff" without agentType infers agentType: "chief-of-staff"
          const inferredCos = await cliFlagMcp.callTool('hub_register_agent', {
            name: 'workspace-coord',
            role: 'Chief of Staff',
          });
          assert.equal(inferredCos.data.ok, true);
          assert.equal(inferredCos.data.agent.agentType, 'chief-of-staff');
        } finally {
          await cliFlagMcp.close();
        }

        // Dual-host resolveDataDir() precedence regression tests (isolated fake HOME)
        const { mkdirSync: mkDualDir } = await import('node:fs');
        const dualHome = join(tmpDir, 'dual-host-home');
        const fakeStandaloneDir = join(dualHome, '.personal-hub');
        const fakeAgyDir = join(dualHome, '.gemini', 'antigravity', 'personal-hub');
        mkDualDir(fakeStandaloneDir, { recursive: true });
        mkDualDir(fakeAgyDir, { recursive: true });
        writeFileSync(join(fakeStandaloneDir, 'hub.sock'), '');
        writeFileSync(join(fakeStandaloneDir, 'state.json'), JSON.stringify({ version: 1, agents: {}, schedules: [], notifications: [], logs: [] }));
        writeFileSync(join(fakeAgyDir, 'state.json'), JSON.stringify({ version: 1, agents: {}, schedules: [], notifications: [], logs: [] }));

        // 1) PERSONAL_HUB_HOST=antigravity MUST pick AGY dir even when ~/.personal-hub/hub.sock exists
        const agyHostMcp = createMcpClient(
          {
            HOME: dualHome,
            PERSONAL_HUB_HOST: 'antigravity',
            PERSONAL_HUB_DATA_DIR: '',
          },
          null,
          MCP_MJS
        );
        try {
          const agyHostSt = await agyHostMcp.callTool('hub_status');
          assert.equal(agyHostSt.data.ok, true);
          assert.equal(agyHostSt.data.dataDir, fakeAgyDir, 'PERSONAL_HUB_HOST=antigravity must resolve to AGY dir even when ~/.personal-hub/hub.sock exists');
        } finally {
          await agyHostMcp.close();
        }

        // 2) Standalone MCP without PERSONAL_HUB_HOST MUST stay on ~/.personal-hub when state.json exists (stopped daemon)
        rmSync(join(fakeStandaloneDir, 'hub.sock'), { force: true });
        const stoppedStandaloneMcp = createMcpClient(
          {
            HOME: dualHome,
            PERSONAL_HUB_HOST: '',
            PERSONAL_HUB_DATA_DIR: '',
          },
          null,
          MCP_MJS
        );
        try {
          const stoppedSt = await stoppedStandaloneMcp.callTool('hub_status');
          assert.equal(stoppedSt.data.ok, true);
          assert.equal(stoppedSt.data.running, false);
          assert.equal(stoppedSt.data.dataDir, fakeStandaloneDir, 'Stopped standalone daemon with ~/.personal-hub/state.json must NOT fall back to AGY dir');
        } finally {
          await stoppedStandaloneMcp.close();
        }

        // 3) Standalone MCP falls back to AGY dir only when ~/.personal-hub has neither hub.sock nor state.json
        rmSync(join(fakeStandaloneDir, 'state.json'), { force: true });
        const fallbackAgyMcp = createMcpClient(
          {
            HOME: dualHome,
            PERSONAL_HUB_HOST: '',
            PERSONAL_HUB_DATA_DIR: '',
          },
          null,
          MCP_MJS
        );
        try {
          const fallbackSt = await fallbackAgyMcp.callTool('hub_status');
          assert.equal(fallbackSt.data.ok, true);
          assert.equal(fallbackSt.data.dataDir, fakeAgyDir, 'When ~/.personal-hub is empty, fallback to existing AGY dir should work');
        } finally {
          await fallbackAgyMcp.close();
        }
      }

      // Duplicate daemon launch must detect live /health and exit non-zero without unlinking hub.sock
      {
        const dupDaemon = spawn(process.execPath, [DAEMON_MJS, '--data-dir', noopDir, '--adapter', 'noop'], {
          env: { ...process.env, PERSONAL_HUB_DATA_DIR: noopDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let dupStderr = '';
        dupDaemon.stderr.on('data', (c) => { dupStderr += c.toString(); });
        const dupCode = await new Promise((resolvePromise) => {
          dupDaemon.once('exit', (code) => resolvePromise(code));
        });
        assert.notEqual(dupCode, 0, 'Duplicate daemon on live socket must exit non-zero');
        assert.match(dupStderr, /already running/i, 'Duplicate daemon stderr must report already running');
        assert.ok(existsSync(noopSock), 'Live hub.sock must NOT be unlinked by rejected duplicate daemon');
        const stillAlive = await rpcOnSocket(noopSock, 'status');
        assert.equal(stillAlive.ok, true);
        assert.equal(stillAlive.running, true);
      }

      // Structured multi-item hub_notify_user (items-only fallback, <=3 suggestions clamp, replyTo & threadId default)
      const notifyItemsRes = await noopMcp.callTool('hub_notify_user', {
        title: 'Release Sign-Off',
        from: 'claude-lead',
        macos: false,
        items: [
          {
            title: 'Deploy Target',
            body: 'Choose environment for **v2.0**',
            suggestions: ['Staging', 'Canary', 'Production', 'ShouldBeClamped'],
          },
          {
            id: 'custom_check',
            title: 'Smoke Suite',
            markdown: 'Confirm `- npm test` status',
            suggestions: ['Pass', 'Skip'],
          },
        ],
      });
      assert.equal(notifyItemsRes.data.ok, true);
      const decisionNotif = notifyItemsRes.data.notification;
      assert.equal(decisionNotif.replyTo, 'claude-lead');
      assert.equal(decisionNotif.threadId, decisionNotif.id);
      assert.equal(decisionNotif.message, '2 items awaiting your reply');
      assert.equal(decisionNotif.items.length, 2);
      assert.equal(decisionNotif.items[0].id, 'item-1');
      assert.deepEqual(decisionNotif.items[0].suggestions, ['Staging', 'Canary', 'Production']);
      assert.equal(decisionNotif.items[1].id, 'custom_check');
      assert.equal(decisionNotif.items[1].body, 'Confirm `- npm test` status');
      assert.equal(decisionNotif.userResponse, null);

      // Single-click batch reply via POST /api/notifications/reply inherits threadId + sets inReplyTo
      const batchReplyRes = await fetch(`${noopHttpUrl}/api/notifications/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: decisionNotif.id,
          answers: [
            { itemId: 'item-1', title: 'Deploy Target', selectedSuggestion: 'Staging' },
            { itemId: 'custom_check', title: 'Smoke Suite', customText: 'Verified locally' },
          ],
          note: 'Ship to staging first.',
        }),
      });
      assert.equal(batchReplyRes.status, 200);
      const batchReply = await batchReplyRes.json();
      assert.equal(batchReply.ok, true);
      assert.equal(batchReply.notification.read, true);
      assert.equal(batchReply.notification.threadId, decisionNotif.id);
      assert.equal(batchReply.notification.userResponse.target, 'claude-lead');
      assert.equal(batchReply.notification.userResponse.answers.length, 2);
      assert.equal(batchReply.delivery.target, 'claude-lead');
      assert.equal(batchReply.delivery.threadId, decisionNotif.id);
      assert.equal(batchReply.delivery.inReplyTo, decisionNotif.id);
      assert.equal(batchReply.delivery.notification.threadId, decisionNotif.id);
      assert.equal(batchReply.delivery.notification.inReplyTo, decisionNotif.id);
      assert.ok(batchReply.delivery.notification.message.includes('1. **Deploy Target** → Staging'));
      assert.ok(batchReply.delivery.notification.message.includes('2. **Smoke Suite** → Verified locally'));
      assert.ok(batchReply.delivery.notification.message.includes('**Note:** Ship to staging first.'));

      // hub_send_to_agent with inReplyTo (without threadId) auto-inherits parent threadId
      const threadedFollowup = await noopMcp.callTool('hub_send_to_agent', {
        target: 'claude-lead',
        from: 'noop-worker',
        kind: 'direct',
        inReplyTo: decisionNotif.id,
        title: 'Re: Release Sign-Off',
        message: 'Staging verification underway.',
      });
      assert.equal(threadedFollowup.data.ok, true);
      assert.equal(threadedFollowup.data.threadId, decisionNotif.id);
      assert.equal(threadedFollowup.data.inReplyTo, decisionNotif.id);

      // Unresolvable reply target returns crisp error; test batch markNotificationsRead({ ids })
      const unresNotif = await noopMcp.callTool('hub_notify_user', {
        title: 'System Alert',
        from: 'unregistered-source',
        message: 'Read-only alert',
        macos: false,
      });
      const unreadKeep = await noopMcp.callTool('hub_notify_user', {
        title: 'Keep Unread Alert',
        from: 'unregistered-source',
        message: 'Should stay unread',
        macos: false,
      });
      const badReplyRes = await fetch(`${noopHttpUrl}/api/notifications/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: unresNotif.data.notification.id, note: 'Reply attempt' }),
      });
      const badReply = await badReplyRes.json();
      assert.equal(badReply.ok, false);
      assert.match(badReply.error, /Cannot resolve/i);

      const batchReadRes = await fetch(`${noopHttpUrl}/api/notifications/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [unresNotif.data.notification.id] }),
      });
      assert.equal((await batchReadRes.json()).ok, true);

      const missingId = randomUUID();
      const rethreadRes = await fetch(`${noopHttpUrl}/api/notifications/rethread`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignments: [
            {
              id: unreadKeep.data.notification.id,
              threadId: unresNotif.data.notification.id,
              inReplyTo: unresNotif.data.notification.id,
            },
            { id: missingId, threadId: unresNotif.data.notification.id },
          ],
        }),
      });
      assert.equal(rethreadRes.status, 200);
      const rethreadData = await rethreadRes.json();
      assert.equal(rethreadData.ok, true);
      assert.equal(rethreadData.updated, 1);
      assert.deepEqual(rethreadData.missing, [missingId]);

      const noopQuotaRes = await fetch(`${noopHttpUrl}/api/quota`);
      assert.equal(noopQuotaRes.status, 200);
      const noopQuota = await noopQuotaRes.json();
      assert.equal(noopQuota.ok, true);
      assert.equal(noopQuota.supported, false);
      assert.equal(noopQuota.canRefresh, false);
      assert.deepEqual(noopQuota.buckets, []);

      // Empty-body POST without Content-Type: application/json must return 415
      const noopRefreshNoCtRes = await fetch(`${noopHttpUrl}/api/quota/refresh`, { method: 'POST' });
      assert.equal(noopRefreshNoCtRes.status, 415, 'Empty-body POST without Content-Type: application/json must return 415');

      const noopRefreshRes = await fetch(`${noopHttpUrl}/api/quota/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      assert.equal(noopRefreshRes.status, 200);
      const noopRefresh = await noopRefreshRes.json();
      assert.equal(noopRefresh.ok, false);

      // String registerAs shorthand & invalid registerAs type check via /api/agents/spawn
      const shorthandSpawnRes = await fetch(`${noopHttpUrl}/api/agents/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Shorthand registerAs test', registerAs: 'shorthand-worker' }),
      });
      assert.equal(shorthandSpawnRes.status, 200);
      const shorthandSpawn = await shorthandSpawnRes.json();
      assert.equal(shorthandSpawn.ok, true);
      assert.equal(shorthandSpawn.registeredAgent?.name, 'shorthand-worker');

      const invalidRegAsRes = await fetch(`${noopHttpUrl}/api/agents/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Invalid registerAs test', registerAs: 42 }),
      });
      assert.equal(invalidRegAsRes.status, 200);
      const invalidRegAs = await invalidRegAsRes.json();
      assert.equal(invalidRegAs.ok, true);
      assert.match(String(invalidRegAs.registrationError || ''), /registerAs must be an object/i);

      const whitespaceRegAsRes = await fetch(`${noopHttpUrl}/api/agents/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Whitespace registerAs test', registerAs: '   ' }),
      });
      assert.equal(whitespaceRegAsRes.status, 200);
      const whitespaceRegAs = await whitespaceRegAsRes.json();
      assert.equal(whitespaceRegAs.ok, true);
      assert.equal(whitespaceRegAs.registeredAgent, null);
      assert.match(String(whitespaceRegAs.registrationError || ''), /registerAs must be an object/i);

      // Verify MCP hub_spawn_session schema supports both object and string registerAs via anyOf
      const noopToolsList = await noopMcp.request('tools/list', {});
      const spawnToolSchema = (noopToolsList.result?.tools || []).find((t) => t.name === 'hub_spawn_session');
      assert.ok(
        Array.isArray(spawnToolSchema?.inputSchema?.properties?.registerAs?.anyOf) &&
          spawnToolSchema.inputSchema.properties.registerAs.anyOf.some((s) => s.type === 'object') &&
          spawnToolSchema.inputSchema.properties.registerAs.anyOf.some((s) => s.type === 'string'),
        'hub_spawn_session registerAs schema must allow both object and string via anyOf'
      );

      // Invalid timezone in createSchedule must return HTTP 400 and leave /api/state & hub_schedule_list healthy
      {
        const badTzRes = await fetch(`${noopHttpUrl}/api/schedules/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Bad Timezone Job',
            triggerType: 'cron',
            cron: '0 9 * * *',
            timezone: 'Mars/Olympus_Mons',
            action: 'notify_user',
            prompt: 'Should be rejected cleanly',
          }),
        });
        assert.equal(badTzRes.status, 400, 'Invalid timezone must return HTTP 400');
        const badTzJson = await badTzRes.json();
        assert.equal(badTzJson.ok, false);
        assert.match(String(badTzJson.error || ''), /Invalid timeZone/i);

        const stateAfterBadTz = await fetch(`${noopHttpUrl}/api/state`);
        assert.equal(stateAfterBadTz.status, 200, '/api/state must remain 200 after rejected timezone');
        const listAfterBadTz = await noopMcp.callTool('hub_schedule_list');
        assert.equal(listAfterBadTz.data.ok, true);
        assert.ok(!listAfterBadTz.data.schedules.some((s) => s.name === 'Bad Timezone Job'));
      }

      // Cron month fast-forward, DST spring-forward / fall-back, and strict syntax validation regression tests
      {
        assert.equal(isValidTimeZone('America/New_York'), true);
        assert.equal(isValidTimeZone('Mars/Olympus_Mons'), false);
        const feb1Next = computeNextCronRun(
          '0 9 1 2 *',
          'America/New_York',
          Date.parse('2026-01-31T15:00:00-05:00')
        );
        assert.equal(
          new Date(feb1Next).toISOString(),
          '2026-02-01T14:00:00.000Z',
          'computeNextCronRun must reset to 00:00 when advancing across non-matching months'
        );
        // DST spring-forward (2026-03-08 is a 23-hour day in America/New_York):
        const dstMondayMidnight = computeNextCronRun(
          '0 0 * * 1',
          'America/New_York',
          Date.parse('2026-03-08T05:00:00Z')
        );
        assert.equal(
          new Date(dstMondayMidnight).toISOString(),
          '2026-03-09T04:00:00.000Z',
          'DST spring-forward must not skip Monday 00:00 EDT'
        );
        const dstMar9HalfPast = computeNextCronRun(
          '30 0 9 3 *',
          'America/New_York',
          Date.parse('2026-03-08T05:00:00Z')
        );
        assert.equal(
          new Date(dstMar9HalfPast).toISOString(),
          '2026-03-09T04:30:00.000Z',
          'DST spring-forward must not skip 00:30 EDT on day after spring-forward'
        );
        // DST fall-back (2026-11-01 is a 25-hour day in America/New_York):
        const dstFallbackRun = computeNextCronRun(
          '30 1 1 11 *',
          'America/New_York',
          Date.parse('2026-11-01T04:00:00Z')
        );
        assert.equal(
          new Date(dstFallbackRun).toISOString(),
          '2026-11-01T05:30:00.000Z',
          'DST fall-back must fire at the first 01:30 EDT'
        );
        assert.equal(computeNextCronRun('0 9 * * *', 'Mars/Olympus_Mons'), null);

        // Strict parseCron rejection of malformed syntax
        for (const badCron of [
          '1,,2 * * * *',
          '-5 * * * *',
          '1, * * * *',
          ',1 * * * *',
          '1/2/3 * * * *',
          '1-3-5 * * * *',
          '1e1 * * * *',
          '0x10 * * * *',
        ]) {
          assert.throws(() => parseCron(badCron), `Malformed cron "${badCron}" must be rejected`);
        }
      }

      // >2MB POST body must return clean HTTP 413 without ECONNRESET and keep daemon healthy
      {
        const oversizedBody = JSON.stringify({ name: 'big', description: 'x'.repeat(2 * 1024 * 1024 + 1024) });
        const bigRes = await fetch(`${noopHttpUrl}/api/agents/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: oversizedBody,
        });
        assert.equal(bigRes.status, 413, 'Oversized POST (>2MiB) must return clean HTTP 413');
        const bigJson = await bigRes.json();
        assert.equal(bigJson.ok, false);
        const healthAfterBig = await fetch(`${noopHttpUrl}/health`);
        assert.equal(healthAfterBig.status, 200, 'Daemon must stay healthy after 413');
      }

      const apiStateRes = await fetch(`${noopHttpUrl}/api/state`);
      assert.equal(apiStateRes.status, 200);
      const apiState = await apiStateRes.json();
      assert.equal(apiState.ok, true);
      assert.equal(apiState.adapter, 'noop');
      assert.equal(apiState.capabilities?.archiveSession, true, 'noop adapter must report capabilities.archiveSession=true');
      assert.equal(apiState.quota.supported, false);

      // POST /api/sessions/archive (archive + unregister) and hub_unregister_agent({ archive: true }) on noop adapter
      {
        const archHttpRes = await fetch(`${noopHttpUrl}/api/sessions/archive`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: 'shorthand-worker', archived: true, unregister: true }),
        });
        assert.equal(archHttpRes.status, 200);
        const archHttpJson = await archHttpRes.json();
        assert.equal(archHttpJson.ok, true);
        assert.equal(archHttpJson.noop, true);
        assert.equal(archHttpJson.archived, true);
        assert.equal(archHttpJson.unregistered, 'shorthand-worker');

        const rawArchId = randomUUID();
        const unarchHttpRes = await fetch(`${noopHttpUrl}/api/sessions/archive`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: rawArchId, archived: false }),
        });
        assert.equal(unarchHttpRes.status, 200);
        const unarchHttpJson = await unarchHttpRes.json();
        assert.equal(unarchHttpJson.ok, true);
        assert.equal(unarchHttpJson.sessionId, rawArchId);
        assert.equal(unarchHttpJson.archived, false);

        const unregWithArchive = await noopMcp.callTool('hub_unregister_agent', {
          name: 'noop-worker',
          archive: true,
        });
        assert.equal(unregWithArchive.data.ok, true);
        assert.equal(unregWithArchive.data.removed, 'noop-worker');
        assert.equal(unregWithArchive.data.archived, true);
        assert.equal(unregWithArchive.data.archiveResult?.ok, true);
      }
      assert.ok(apiState.agents.some((a) => a.name === 'claude-lead'));
      const savedDecision = apiState.notifications.find((n) => n.id === decisionNotif.id);
      assert.equal(savedDecision.userResponse.note, 'Ship to staging first.');
      assert.equal(apiState.notifications.find((n) => n.id === unresNotif.data.notification.id).read, true);
      const rethreadedItem = apiState.notifications.find((n) => n.id === unreadKeep.data.notification.id);
      assert.equal(rethreadedItem.read, false);
      assert.equal(rethreadedItem.threadId, unresNotif.data.notification.id);
      assert.equal(rethreadedItem.inReplyTo, unresNotif.data.notification.id);

      // Quota snapshot unit tests: fresh read, bucket ordering, stale detection & refresh concurrency guard
      {
        const quotaSnapPath = join(tmpDir, 'unit-quota-snapshot.json');
        const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
        writeFileSync(
          quotaSnapPath,
          JSON.stringify({
            source: 'antigravity-cli-statusline',
            updatedAt: Date.now(),
            quotaUpdatedAt: Date.now(),
            planTier: 'Sample Plan',
            quota: {
              '3p-weekly': { remaining_fraction: 1, reset_time: futureIso },
              'gemini-5h': { remaining_fraction: 0.876, reset_time: futureIso },
            },
          })
        );
        let refreshCalls = 0;
        const freshAdapter = createAntigravityAdapter({
          quotaSnapshotPath: quotaSnapPath,
          quotaStaleAfterMs: 60_000,
          canRefreshQuota: true,
          refreshQuotaFn: async () => {
            refreshCalls++;
            await new Promise((r) => setTimeout(r, 40));
            return { ok: true };
          },
        });
        const qFresh = freshAdapter.getQuota({ dataDir: tmpDir });
        assert.equal(qFresh.supported, true);
        assert.equal(qFresh.stale, false);
        assert.equal(qFresh.canRefresh, true);
        assert.equal(qFresh.planTier, 'Sample Plan');
        assert.equal(qFresh.buckets.length, 2);
        assert.equal(qFresh.buckets[0].id, 'gemini-5h');
        assert.equal(qFresh.buckets[0].remainingPercent, 87.6);
        assert.ok(qFresh.buckets[0].resetInSeconds > 3500);

        const [r1, r2] = await Promise.all([
          freshAdapter.refreshQuota({ dataDir: tmpDir }),
          freshAdapter.refreshQuota({ dataDir: tmpDir }),
        ]);
        assert.equal(refreshCalls, 1, 'Concurrent refreshQuota calls must coalesce');
        assert.equal(r1.supported, true);
        assert.equal(r2.supported, true);

        writeFileSync(
          quotaSnapPath,
          JSON.stringify({
            updatedAt: Date.now() - 120_000,
            quotaUpdatedAt: Date.now() - 120_000,
            planTier: 'Sample Plan',
            quota: { 'gemini-5h': { remaining_fraction: 0.5 } },
          })
        );
        const qStale = freshAdapter.getQuota({ dataDir: tmpDir });
        assert.equal(qStale.supported, true);
        assert.equal(qStale.stale, true);

        const missingAdapter = createAntigravityAdapter({
          quotaSnapshotPath: join(tmpDir, 'does-not-exist-quota.json'),
          canRefreshQuota: false,
        });
        const qMissing = missingAdapter.getQuota({ dataDir: tmpDir });
        assert.equal(qMissing.supported, false);
        assert.deepEqual(qMissing.buckets, []);

        // Command adapter refreshQuota must fail cleanly on invalid non-JSON or empty stdout even when a prior snapshot exists
        const cmdQuotaDir = join(tmpDir, 'cmd-quota-unit');
        const { mkdirSync: mkd } = await import('node:fs');
        mkd(cmdQuotaDir, { recursive: true });
        writeFileSync(
          join(cmdQuotaDir, 'quota-snapshot.json'),
          JSON.stringify({
            updatedAt: Date.now() - 10_000,
            planTier: 'Old Plan',
            quota: { 'gemini-5h': { remaining_fraction: 0.7 } },
          })
        );
        const badJsonQuotaAdapter = createCommandAdapter({
          quotaCmd: '["mock-quota"]',
          execFn: async () => ({ ok: true, stdout: 'NOT VALID JSON\n', stderr: '' }),
        });
        const badJsonRes = await badJsonQuotaAdapter.refreshQuota({ dataDir: cmdQuotaDir });
        assert.equal(badJsonRes.ok, false, 'Invalid JSON stdout from PERSONAL_HUB_CMD_QUOTA must return ok: false');
        assert.match(String(badJsonRes.error || ''), /invalid JSON/i);

        const emptyStdoutQuotaAdapter = createCommandAdapter({
          quotaCmd: '["mock-quota"]',
          execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
        });
        const emptyStdoutRes = await emptyStdoutQuotaAdapter.refreshQuota({ dataDir: cmdQuotaDir });
        assert.equal(emptyStdoutRes.ok, false, 'Empty stdout without snapshot update must return ok: false');
        assert.match(String(emptyStdoutRes.error || ''), /no JSON output/i);

        // Empty quota map or empty buckets array must fail cleanly WITHOUT overwriting existing valid snapshot
        for (const emptyPayload of [
          JSON.stringify({ planTier: 'Pro', quota: {} }),
          JSON.stringify({ planTier: 'Pro', buckets: [] }),
        ]) {
          const emptyBucketsAdapter = createCommandAdapter({
            quotaCmd: '["mock-quota"]',
            execFn: async () => ({ ok: true, stdout: emptyPayload, stderr: '' }),
          });
          const emptyBucketsRes = await emptyBucketsAdapter.refreshQuota({ dataDir: cmdQuotaDir });
          assert.equal(emptyBucketsRes.ok, false, `Empty quota buckets (${emptyPayload}) must return ok: false`);
          assert.match(String(emptyBucketsRes.error || ''), /no valid quota buckets/i);
          const preserved = emptyBucketsAdapter.getQuota({ dataDir: cmdQuotaDir });
          assert.equal(preserved.supported, true, 'Prior valid quota snapshot must remain intact');
          assert.equal(preserved.planTier, 'Old Plan', 'Prior valid planTier must not be overwritten');
          assert.equal(preserved.buckets[0].remainingPercent, 70, 'Prior valid bucket must not be overwritten');
        }
      }
    } finally {
      await noopMcp.close();
    }
  } finally {
    if (noopDaemon.exitCode === null) noopDaemon.kill('SIGTERM');
  }

  // 19. Standalone core/daemon.mjs E2E with COMMAND adapter: shell-injection safety, spawnSession, catchUp & retry
  const cmdDir = join(tmpDir, 'standalone-cmd');
  const cmdSock = join(cmdDir, 'hub.sock');
  const cmdLog = join(tmpDir, 'cmd-calls.jsonl');
  const cmdFailFlag = join(tmpDir, 'cmd-fail.flag');
  const pwnedProbe = join(tmpDir, 'should-not-exist-pwned');
  const cmdScript = join(tmpDir, 'mock-cmd-runner.mjs');
  writeFileSync(
    cmdScript,
    `#!${process.execPath}
import { appendFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const op = process.env.HUB_OP;
appendFileSync(${JSON.stringify(cmdLog)}, JSON.stringify({
  op,
  argv: process.argv.slice(2),
  sessionId: process.env.HUB_SESSION_ID || '',
  archived: process.env.HUB_ARCHIVED || '',
  title: process.env.HUB_TITLE || '',
  model: process.env.HUB_MODEL || '',
  prompt: process.env.HUB_PROMPT || '',
  message: process.env.HUB_MESSAGE || '',
}) + '\\n');
if (existsSync(${JSON.stringify(cmdFailFlag)})) {
  process.stderr.write('Simulated transient command adapter failure\\n');
  process.exit(1);
}
if (op === 'spawn') {
  if (process.env.HUB_TITLE === 'EMPTY_STDOUT_TEST') {
    process.stdout.write('');
  } else {
    const sid = randomUUID();
    process.stdout.write(JSON.stringify({ sessionId: sid }));
  }
} else if (op === 'quota') {
  process.stdout.write(JSON.stringify({
    planTier: 'Command Test Plan',
    quota: { 'gemini-5h': { remaining_fraction: 0.85 } },
  }));
} else if (op === 'archive') {
  process.stdout.write(JSON.stringify({ archived: process.env.HUB_ARCHIVED === 'true', sessionId: process.env.HUB_SESSION_ID }));
} else if (op === 'metadata') {
  process.stdout.write(JSON.stringify({ ok: true, adapter: 'command', sessionId: process.env.HUB_SESSION_ID }));
} else {
  process.stdout.write(JSON.stringify({ delivered: true, sessionId: process.env.HUB_SESSION_ID }));
}
`,
  );
  chmodSync(cmdScript, 0o755);

  const cmdDaemon = spawn(process.execPath, [DAEMON_MJS, '--data-dir', cmdDir, '--adapter', 'command', '--http-port', '0'], {
    env: {
      ...process.env,
      PERSONAL_HUB_DATA_DIR: cmdDir,
      PERSONAL_HUB_ADAPTER: 'command',
      PERSONAL_HUB_CMD_SPAWN: JSON.stringify([cmdScript, 'spawn', '{{TITLE}}', '{{MODEL}}']),
      PERSONAL_HUB_CMD_SEND: JSON.stringify([cmdScript, 'send', '{{SESSION_ID}}']),
      PERSONAL_HUB_CMD_META: JSON.stringify([cmdScript, 'meta', '{{SESSION_ID}}']),
      PERSONAL_HUB_CMD_QUOTA: JSON.stringify([cmdScript, 'quota', '{{DATA_DIR}}']),
      PERSONAL_HUB_CMD_ARCHIVE: JSON.stringify([cmdScript, 'archive', '{{SESSION_ID}}', '{{ARCHIVED}}']),
      PERSONAL_HUB_RETRY_DELAYS_MS: '0,0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cmdHttpUrl = '';
  cmdDaemon.stderr.on('data', (chunk) => {
    const m = chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/);
    if (m) cmdHttpUrl = m[0];
  });
  cmdDaemon.stdout.on('data', (chunk) => {
    const m = chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/);
    if (m) cmdHttpUrl = m[0];
  });
  try {
    for (let i = 0; i < 60 && !existsSync(cmdSock); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(existsSync(cmdSock), 'Standalone command daemon hub.sock did not appear');
    for (let i = 0; i < 40 && !cmdHttpUrl; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(cmdHttpUrl, 'Command daemon did not advertise HTTP URL');

    // GET /api/quota with PERSONAL_HUB_CMD_QUOTA configured and no snapshot yet must report canRefresh: true
    const cmdQuotaBeforeRes = await fetch(`${cmdHttpUrl}/api/quota`);
    assert.equal(cmdQuotaBeforeRes.status, 200);
    const cmdQuotaBefore = await cmdQuotaBeforeRes.json();
    assert.equal(cmdQuotaBefore.ok, true);
    assert.equal(cmdQuotaBefore.supported, false);
    assert.equal(cmdQuotaBefore.canRefresh, true);

    const cmdQuotaRefreshRes = await fetch(`${cmdHttpUrl}/api/quota/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(cmdQuotaRefreshRes.status, 200);
    const cmdQuotaRefresh = await cmdQuotaRefreshRes.json();
    assert.equal(cmdQuotaRefresh.ok, true);
    assert.equal(cmdQuotaRefresh.supported, true);
    assert.equal(cmdQuotaRefresh.planTier, 'Command Test Plan');
    assert.equal(cmdQuotaRefresh.buckets[0].remainingPercent, 85);

    const cmdMcp = createMcpClient({}, cmdDir);
    try {
      const cmdStatus = await cmdMcp.callTool('hub_status');
      assert.equal(cmdStatus.data.ok, true);
      assert.equal(cmdStatus.data.adapter, 'command');

      // spawnSession with registerAs when adapter stdout is empty must populate registrationError
      const emptySpawn = await cmdMcp.callTool('hub_spawn_session', {
        prompt: 'Test empty stdout registration feedback',
        title: 'EMPTY_STDOUT_TEST',
        registerAs: { name: 'unparseable-worker', agentType: 'worker' },
      });
      assert.equal(emptySpawn.data.ok, true);
      assert.equal(emptySpawn.data.sessionId, null);
      assert.match(String(emptySpawn.data.registrationError || ''), /no parseable sessionId/i);

      // Shell metacharacters inside prompt must NOT be interpreted by /bin/sh
      const trickyPrompt = `$(touch ${pwnedProbe}) && \`echo pwned\`; echo 'safe'`;
      const cmdSpawn = await cmdMcp.callTool('hub_spawn_session', {
        prompt: trickyPrompt,
        title: 'Cmd Worker $(uname)',
        model: 'sonnet',
        from: 'test-runner',
        registerAs: {
          name: 'cmd-worker',
          agentType: 'worker',
          role: 'Command Adapter Worker',
        },
      });
      assert.equal(cmdSpawn.data.ok, true);
      assert.equal(cmdSpawn.data.adapter, 'command');
      assert.ok(cmdSpawn.data.sessionId);
      assert.ok(!existsSync(pwnedProbe), 'Shell injection must never occur in command adapter');

      const cmdMeta = await rpcOnSocket(cmdSock, 'inspectAgentMetadata', { sessionId: cmdSpawn.data.sessionId });
      assert.equal(cmdMeta.ok, true);
      assert.equal(cmdMeta.metadata.adapter, 'command');

      // Create due one-shot catchUp schedule + cron schedule and exercise wake-retry on command adapter
      const cmdOnce = await cmdMcp.callTool('hub_schedule_create', {
        name: 'Command Adapter CatchUp Once',
        triggerType: 'once',
        runAt: new Date(Date.now() - 60000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'cmd-worker',
        prompt: 'Verify standalone catch-up and retry.',
        fallbackNewConversation: false,
        deleteOnComplete: false,
      });
      assert.equal(cmdOnce.data.ok, true);

      const cmdCron = await cmdMcp.callTool('hub_schedule_create', {
        name: 'Command Adapter Cron',
        triggerType: 'cron',
        cron: '* * * * *',
        action: 'wake_agent',
        targetAgent: 'cmd-worker',
        prompt: 'Verify standalone cron trigger.',
        fallbackNewConversation: false,
      });
      assert.equal(cmdCron.data.ok, true);

      writeFileSync(cmdFailFlag, 'fail-once');
      await rpcOnSocket(cmdSock, 'tick');
      let cmdList = await cmdMcp.callTool('hub_schedule_list');
      let cmdSched = cmdList.data.schedules.find((s) => s.id === cmdOnce.data.schedule.id);
      let cmdCronSched = cmdList.data.schedules.find((s) => s.id === cmdCron.data.schedule.id);
      assert.equal(cmdSched.lastStatus, 'retrying');
      assert.equal(cmdSched.retryCount, 1);
      assert.equal(cmdCronSched.lastStatus, 'retrying');
      assert.equal(cmdCronSched.retryCount, 1);

      rmSync(cmdFailFlag, { force: true });
      await new Promise((r) => setTimeout(r, 20));
      await rpcOnSocket(cmdSock, 'tick');
      cmdList = await cmdMcp.callTool('hub_schedule_list');
      cmdSched = cmdList.data.schedules.find((s) => s.id === cmdOnce.data.schedule.id);
      cmdCronSched = cmdList.data.schedules.find((s) => s.id === cmdCron.data.schedule.id);
      assert.equal(cmdSched.lastStatus, 'ok');
      assert.equal(cmdSched.runCount, 1);
      assert.equal(cmdCronSched.lastStatus, 'ok');
      assert.equal(cmdCronSched.runCount, 1);

      // Thread envelope verification on command adapter (Thread: <id> header passed in HUB_MESSAGE)
      const cmdNotif = await cmdMcp.callTool('hub_notify_user', {
        title: 'Command Thread Root',
        from: 'cmd-worker',
        message: 'Need thread check',
        macos: false,
      });
      const cmdThreadId = cmdNotif.data.notification.threadId;
      assert.equal(cmdThreadId, cmdNotif.data.notification.id);
      const cmdThreadSend = await cmdMcp.callTool('hub_send_to_agent', {
        target: 'cmd-worker',
        from: 'user',
        inReplyTo: cmdNotif.data.notification.id,
        title: 'Re: Command Thread Root',
        message: 'Threaded command reply',
      });
      assert.equal(cmdThreadSend.data.ok, true);
      assert.equal(cmdThreadSend.data.threadId, cmdThreadId);

      // Command adapter archiveSession via hub_archive_session + unconfigured command adapter unit check
      assert.equal(cmdStatus.data.capabilities?.archiveSession, true, 'command adapter with PERSONAL_HUB_CMD_ARCHIVE must report capabilities.archiveSession=true');
      const cmdArchiveRes = await cmdMcp.callTool('hub_archive_session', {
        target: 'cmd-worker',
        archived: true,
        from: 'test-runner',
      });
      assert.equal(cmdArchiveRes.data.ok, true);
      assert.equal(cmdArchiveRes.data.sessionId, cmdSpawn.data.sessionId);
      assert.equal(cmdArchiveRes.data.archived, true);

      const uncfgCmdAdapter = createCommandAdapter({ archiveCmd: '' });
      assert.equal(uncfgCmdAdapter.canArchiveSession(), false);
      const uncfgArchRes = await uncfgCmdAdapter.archiveSession(cmdSpawn.data.sessionId);
      assert.equal(uncfgArchRes.ok, false);
      assert.equal(uncfgArchRes.unsupported, true);

      // Real-CLI JSON/JSONL session ID extraction, configurable timeouts, and zero "flash" model leak on command adapter
      {
        const decoyUuid = randomUUID();
        const claudeSid = randomUUID();
        const codexTid = randomUUID();
        const piSid = randomUUID();
        const seenTimeouts = [];
        const seenModels = [];

        const savedGlobalTimeout = process.env.PERSONAL_HUB_CMD_TIMEOUT_MS;
        const savedSpawnTimeout = process.env.PERSONAL_HUB_CMD_SPAWN_TIMEOUT_MS;
        const savedSendTimeout = process.env.PERSONAL_HUB_CMD_SEND_TIMEOUT_MS;
        try {
          process.env.PERSONAL_HUB_CMD_TIMEOUT_MS = '77000';
          process.env.PERSONAL_HUB_CMD_SPAWN_TIMEOUT_MS = '91000';
          delete process.env.PERSONAL_HUB_CMD_SEND_TIMEOUT_MS;

          // 1) Claude Code JSON output: must extract session_id rather than earlier decoy UUID in result text
          const claudeAdapter = createCommandAdapter({
            spawnCmd: '["claude","-p","{{PROMPT}}","--output-format","json"]',
            sendCmd: '["claude","--resume","{{SESSION_ID}}","-p","{{MESSAGE}}"]',
            execFn: async (_f, _a, opts) => {
              seenTimeouts.push(opts.timeoutMs);
              seenModels.push(opts.env.HUB_MODEL);
              return {
                ok: true,
                stdout: JSON.stringify({ type: 'result', result: `Ref UUID ${decoyUuid}`, session_id: claudeSid }),
                stderr: '',
              };
            },
          });
          const claudeSp = await claudeAdapter.spawnSession('hi');
          assert.equal(claudeSp.ok, true);
          assert.equal(claudeSp.sessionId, claudeSid, 'Must extract Claude JSON session_id over earlier UUID in result');
          assert.equal(seenTimeouts[0], 91000, 'PERSONAL_HUB_CMD_SPAWN_TIMEOUT_MS must override spawn timeout');
          assert.equal(seenModels[0], '', 'command adapter must not leak "flash" when model is omitted');

          // 2) Codex CLI JSONL output: thread.started -> thread_id + parseJsonOrRaw JSONL support on sendMessage
          const codexAdapter = createCommandAdapter({
            spawnCmd: '["codex","exec","--json","{{PROMPT}}"]',
            sendCmd: '["codex","exec","resume","--json","{{SESSION_ID}}","{{MESSAGE}}"]',
            execFn: async (_f, _a, opts) => {
              seenTimeouts.push(opts.timeoutMs);
              return {
                ok: true,
                stdout: [
                  JSON.stringify({ type: 'thread.started', thread_id: codexTid }),
                  JSON.stringify({ type: 'turn.completed', text: `Saw ${decoyUuid}` }),
                ].join('\n'),
                stderr: '',
              };
            },
          });
          const codexSp = await codexAdapter.spawnSession('hi');
          assert.equal(codexSp.sessionId, codexTid, 'Must extract Codex JSONL thread.started thread_id');
          const codexSend = await codexAdapter.sendMessage(codexTid, 'wake');
          assert.equal(codexSend.ok, true);
          assert.equal(codexSend.result?.events?.length, 2, 'parseJsonOrRaw must parse JSONL into events array');
          assert.equal(codexSend.result?.last?.type, 'turn.completed');
          assert.equal(seenTimeouts[seenTimeouts.length - 1], 77000, 'PERSONAL_HUB_CMD_TIMEOUT_MS must apply to sendMessage');

          // 3) Pi JSONL output: session -> id
          const piAdapter = createCommandAdapter({
            spawnCmd: '["pi","--mode","json","-p","{{PROMPT}}"]',
            execFn: async () => ({
              ok: true,
              stdout: [
                JSON.stringify({ type: 'session', id: piSid, version: 3 }),
                JSON.stringify({ type: 'message', text: `Decoy ${decoyUuid}` }),
              ].join('\n'),
              stderr: '',
            }),
          });
          const piSp = await piAdapter.spawnSession('hi');
          assert.equal(piSp.sessionId, piSid, 'Must extract Pi JSONL session.id');

          // 4) Antigravity adapter retains internal "flash" default when model is omitted
          let agySpawnArgs = null;
          const agyModelAdapter = createAntigravityAdapter({
            lsAddress: '',
            csrfToken: '',
            execFn: async (_f, a) => {
              agySpawnArgs = a;
              return { ok: true, stdout: JSON.stringify({ conversationId: randomUUID() }), stderr: '' };
            },
          });
          await agyModelAdapter.spawnSession('hi', { model: '' });
          assert.ok(agySpawnArgs.includes('--model=flash'), 'Antigravity adapter must keep internal --model=flash default');
        } finally {
          if (savedGlobalTimeout === undefined) delete process.env.PERSONAL_HUB_CMD_TIMEOUT_MS;
          else process.env.PERSONAL_HUB_CMD_TIMEOUT_MS = savedGlobalTimeout;
          if (savedSpawnTimeout === undefined) delete process.env.PERSONAL_HUB_CMD_SPAWN_TIMEOUT_MS;
          else process.env.PERSONAL_HUB_CMD_SPAWN_TIMEOUT_MS = savedSpawnTimeout;
          if (savedSendTimeout === undefined) delete process.env.PERSONAL_HUB_CMD_SEND_TIMEOUT_MS;
          else process.env.PERSONAL_HUB_CMD_SEND_TIMEOUT_MS = savedSendTimeout;
        }

        // Verify mock-llm-server.mjs --help and test-cli-interop.mjs --help exit 0 cleanly
        const mockHelpOut = execFileSync(process.execPath, [MOCK_LLM_MJS, '--help'], { encoding: 'utf8' });
        assert.match(mockHelpOut, /@copilotkit\/aimock/);
        const interopHelpOut = execFileSync(process.execPath, [CLI_INTEROP_MJS, '--help'], { encoding: 'utf8' });
        assert.match(interopHelpOut, /--only/);
      }

      const recordedLines = readFileSync(cmdLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const spawnRec = recordedLines.find((r) => r.op === 'spawn' && r.title === 'Cmd Worker $(uname)');
      assert.equal(spawnRec.prompt, trickyPrompt);
      assert.deepEqual(spawnRec.argv, ['spawn', 'Cmd Worker $(uname)', 'sonnet']);
      const threadSendRec = recordedLines.find((r) => r.op === 'send' && r.message.includes('Threaded command reply'));
      assert.ok(threadSendRec?.message.includes(`Thread: ${cmdThreadId}`), 'Delivered envelope must include Thread: header');
      const archiveRec = recordedLines.find((r) => r.op === 'archive' && r.sessionId === cmdSpawn.data.sessionId);
      assert.ok(archiveRec, 'Command archive call must be recorded');
      assert.equal(archiveRec.archived, 'true');
      assert.deepEqual(archiveRec.argv, ['archive', cmdSpawn.data.sessionId, 'true']);
    } finally {
      await cmdMcp.close();
    }
  } finally {
    if (cmdDaemon.exitCode === null) cmdDaemon.kill('SIGTERM');
  }

  // 20. Portability checks: zero host-specific strings across skills/ and ui/
  const forbiddenSkillRe = /(antigravity|AGY|agentapi|sidecar:\/\/|invoke_subagent|GEMINI\.md|ANTIGRAVITY_|personal-hub_personal_hub_mcp|user_information|brain\/)/i;
  for (const skillName of ['personal-hub', 'chief-of-staff', 'team-lead', 'agent-home', 'handoff']) {
    const skillPath = join(ROOT, 'skills', skillName, 'SKILL.md');
    const content = readFileSync(skillPath, 'utf8');
    const match = content.match(forbiddenSkillRe);
    assert.equal(match, null, `Skill ${skillName}/SKILL.md contains host-specific string: ${match?.[0]}`);
  }
  const forbiddenUiRe = /(antigravity|agentapi|preload\.js|\.gemini)/i;
  for (const uiFile of ['index.html', 'app.js', 'styles.css']) {
    const uiPath = join(ROOT, 'ui', uiFile);
    const content = readFileSync(uiPath, 'utf8');
    const match = content.match(forbiddenUiRe);
    assert.equal(match, null, `UI file ui/${uiFile} contains host-specific string: ${match?.[0]}`);
  }
  console.log('[test-isolated] Portability verified for all 5 skills and 3 shared UI files.');

  // 21. Symlinked plugins/antigravity invocation test (sidecar main.mjs with /preload.js injection, MCP shim, skills symlink)
  const linkedPluginDir = join(tmpDir, 'linked-agy-plugin');
  symlinkSync(join(ROOT, 'plugins', 'antigravity'), linkedPluginDir, 'dir');
  for (const skillName of ['personal-hub', 'chief-of-staff', 'team-lead', 'agent-home', 'handoff']) {
    const linkedSkillPath = join(linkedPluginDir, 'skills', skillName, 'SKILL.md');
    assert.ok(existsSync(linkedSkillPath), `Linked skill missing: ${skillName}`);
  }

  const symDataDir = join(tmpDir, 'sym-agy-data');
  const symSock = join(symDataDir, 'hub.sock');
  const agyUiSnapshot = join(tmpDir, 'agy-ui-snapshot.json');
  const symSidecar = spawn(
    process.execPath,
    [join(linkedPluginDir, 'sidecars', 'hub', 'main.mjs')],
    {
      env: {
        ...process.env,
        PERSONAL_HUB_DATA_DIR: symDataDir,
        PERSONAL_HUB_SIDECAR_SDK: mockSidecarSdk,
        ANTIGRAVITY_AGENTAPI_EXE: mockAgentApi,
        MOCK_UI_SNAPSHOT_FILE: agyUiSnapshot,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  try {
    for (let i = 0; i < 60 && (!existsSync(symSock) || !existsSync(agyUiSnapshot)); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(existsSync(symSock), 'Symlinked AGY sidecar hub.sock did not appear');
    assert.ok(existsSync(agyUiSnapshot), 'AGY sidecar UI snapshot did not appear');

    const uiSnap = JSON.parse(readFileSync(agyUiSnapshot, 'utf8'));
    assert.ok(uiSnap.indexHtml.includes('<script src="/preload.js"></script>\n</head>'), 'AGY wrapper must inject /preload.js before </head>');
    assert.ok(uiSnap.appJs.includes('renderAgents'), 'AGY wrapper must serve shared app.js');
    assert.ok(uiSnap.stylesCss.includes('--hub-bg'), 'AGY wrapper must serve shared styles.css');
    assert.ok(uiSnap.apiRoutes.includes('GET /api/state'));
    assert.ok(uiSnap.apiRoutes.includes('POST /api/agents/spawn'));

    const symMcp = createMcpClient({}, symDataDir, join(linkedPluginDir, 'mcp', 'server.mjs'));
    try {
      const symStatus = await symMcp.callTool('hub_status');
      assert.equal(symStatus.data.ok, true);
      assert.equal(symStatus.data.adapter, 'antigravity');
      assert.equal(symStatus.data.dataDir, symDataDir);
    } finally {
      await symMcp.close();
    }
  } finally {
    if (symSidecar.exitCode === null) symSidecar.kill('SIGTERM');
  }

  // 22. macOS 104-byte Unix domain socket path limit guard in core/hub.mjs
  const longDir = join(tmpDir, 'nested-' + 'x'.repeat(100));
  const longHub = createHub({ dataDir: longDir, adapter: createNoopAdapter() });
  const sockBytes = Buffer.byteLength(longHub.getSocketPath());
  assert.ok(sockBytes >= 104, `Expected test socket path >= 104 bytes, got ${sockBytes}`);
  if (process.platform === 'darwin') {
    assert.throws(
      () => longHub.startIpcServer(),
      /104-byte.*sockaddr_un|PERSONAL_HUB_DATA_DIR/i,
      'startIpcServer must reject >= 104-byte socket paths on macOS with an actionable error',
    );
  }
  longHub.stop({ flush: false });

  // 23. Legacy state.json migration ("long-running" -> "lead") + zero lingering legacy term check
  const legacyDir = join(tmpDir, 'legacy-state-migration');
  const legacyType = 'long' + '-running';
  const legacyStatePath = join(legacyDir, 'state.json');
  const legacyId = randomUUID();
  const { mkdirSync } = await import('node:fs');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(legacyStatePath, JSON.stringify({
    version: 1,
    agents: {
      'domain-lead': {
        name: 'domain-lead',
        conversationId: legacyId,
        agentType: legacyType,
        reportsTo: 'chief-of-staff',
        status: 'online',
      },
    },
    schedules: [],
    notifications: [],
    logs: [],
  }));
  const migratedHub = createHub({ dataDir: legacyDir, adapter: createNoopAdapter() });
  const migratedState = migratedHub.ops.getState();
  assert.equal(migratedState.storage, 'sqlite');
  assert.equal(migratedState.agents[0].agentType, 'lead', 'Legacy state.json must auto-migrate to lead on load');
  migratedHub.stop({ flush: true });
  assert.ok(!existsSync(legacyStatePath), 'Legacy state.json must be moved to backup after atomic SQLite migration');
  assert.ok(existsSync(join(legacyDir, 'state.json.pre-sqlite.bak')), 'Pre-SQLite backup must be preserved');
  assert.ok(existsSync(join(legacyDir, 'state.db')), 'Migrated state.db must exist');
  const persistedLegacy = readStoreSnapshot(legacyDir);
  assert.equal(persistedLegacy.agents['domain-lead'].agentType, 'lead');

  const legacyRe = new RegExp('long[-_]running', 'i');
  const cleanCheckDirs = [
    join(ROOT, 'mcp'),
    join(ROOT, 'ui'),
    join(ROOT, 'skills'),
    join(ROOT, 'plugins'),
    join(ROOT, 'adapters'),
    join(ROOT, 'docs'),
    join(ROOT, 'README.md'),
  ];
  const { readdirSync, lstatSync } = await import('node:fs');
  function collectFiles(target) {
    const stCheck = lstatSync(target);
    if (stCheck.isSymbolicLink()) return [];
    if (stCheck.isFile()) return [target];
    if (!stCheck.isDirectory()) return [];
    let out = [];
    for (const ent of readdirSync(target)) {
      out = out.concat(collectFiles(join(target, ent)));
    }
    return out;
  }
  for (const rootEntry of cleanCheckDirs) {
    for (const file of collectFiles(rootEntry)) {
      const text = readFileSync(file, 'utf8');
      const m = text.match(legacyRe);
      assert.equal(m, null, `Unexpected legacy term "${m?.[0]}" found in ${file}`);
    }
  }

  // 24. Phase A scaling & hygiene regression tests: separate retention, delivery compaction, pagination/filters, stale subscriber guard, fallback identity sync, and README 14-tool parity
  {
    const scaleDir = join(tmpDir, 'scale-hygiene-test');
    mkdirSync(scaleDir, { recursive: true });
    const bloatedStatePath = join(scaleDir, 'state.json');
    const hugeBlob = 'A'.repeat(30000);
    const staleSid = randomUUID();
    const freshSid = randomUUID();
    const fallbackOldSid = randomUUID();
    const fallbackNewSid = randomUUID();
    writeFileSync(
      bloatedStatePath,
      JSON.stringify({
        version: 1,
        agents: {
          'stale-sub': {
            name: 'stale-sub',
            conversationId: staleSid,
            agentType: 'worker',
            subscriptions: ['scale.*'],
            status: 'online',
            ttlMinutes: 1,
            registeredAt: Date.now() - 3600_000,
            lastHeartbeatAt: Date.now() - 3600_000,
          },
        },
        schedules: [],
        notifications: [
          {
            id: randomUUID(),
            kind: 'agent_message',
            topic: 'agent.report',
            from: 'worker-a',
            to: 'lead-a',
            title: 'Bloated legacy delivery',
            message: 'Report body',
            delivery: { ok: true, output: hugeBlob, result: { sendMessage: { ok: true, args: [hugeBlob] } } },
            read: true,
            createdAt: Date.now() - 5000,
          },
        ],
        logs: [],
      }),
    );
    const bloatedSizeBefore = statSync(bloatedStatePath).size;
    assert.ok(bloatedSizeBefore > 50000, 'Seeded bloated state.json should exceed 50 KB before load compaction');

    let wakeCalls = 0;
    const scaleAdapter = {
      name: 'scale-mock',
      async spawnSession() {
        return { ok: true, sessionId: fallbackNewSid, conversationId: fallbackNewSid, output: 'B'.repeat(25000) };
      },
      async sendMessage(sid) {
        wakeCalls++;
        if (sid === fallbackOldSid) return { ok: false, error: 'Session retired' };
        return { ok: true, result: { sendMessage: { ok: true, args: ['C'.repeat(25000)] } } };
      },
    };
    const scaleHub = createHub({ dataDir: scaleDir, adapter: scaleAdapter, retention: { maxEvents: 200 } });
    try {
      assert.ok(!existsSync(bloatedStatePath), 'Legacy bloated state.json must be moved to backup after SQLite migration');
      assert.ok(existsSync(join(scaleDir, 'state.json.pre-sqlite.bak')), 'Pre-SQLite backup must exist');
      const migratedBloatedMsg = scaleHub.ops.inbox({ kind: 'agent_message' }).items[0];
      assert.ok(migratedBloatedMsg, 'Migrated agent_message must exist in SQLite');
      assert.ok(
        JSON.stringify(migratedBloatedMsg.delivery || {}).length < 1600,
        `Expected legacy bloated delivery compacted < 1600 chars in SQLite, got ${JSON.stringify(migratedBloatedMsg.delivery || {}).length}`
      );

      // Register fresh subscriber + fallback target + 2 extra agents for pagination/compact testing
      scaleHub.ops.registerAgent({
        name: 'fresh-sub',
        conversationId: freshSid,
        agentType: 'lead',
        subscriptions: ['scale.*'],
        metadata: { bigNote: 'keep-out-of-compact' },
      });
      scaleHub.ops.registerAgent({
        name: 'fallback-agent',
        conversationId: fallbackOldSid,
        agentType: 'lead',
      });
      scaleHub.ops.registerAgent({ name: 'extra-worker', agentType: 'worker', reportsTo: 'fresh-sub' });

      // Create an unread user decision card, then flood 220 operational events — unread decision card must NEVER be evicted!
      const decisionRes = await scaleHub.ops.notifyUser({
        title: 'Critical Approval',
        from: 'fresh-sub',
        message: 'Approve deploy?',
        threadId: 'thread-approval-1',
        macos: false,
        items: [{ title: 'Ship', suggestions: ['Yes', 'No'] }],
      });
      const decisionId = decisionRes.notification.id;

      // Also test stale subscriber guard: emitEvent('scale.ping') wakes fresh-sub ONLY, NOT stale-sub
      const evFirst = await scaleHub.ops.emitEvent({
        topic: 'scale.ping',
        from: 'tester',
        title: 'Scale ping',
        message: 'Ping subscribers',
      });
      assert.deepEqual(evFirst.matchedAgents, ['fresh-sub'], 'emitEvent must skip stale subscribers');

      // Flood 220 operational events to prove ops logs cap at 200 and never evict Inbox decision cards
      for (let i = 0; i < 220; i++) {
        await scaleHub.ops.emitEvent({ topic: `noise.${i}`, from: 'cron-noise', title: `Noise ${i}` });
      }
      const inboxAll = scaleHub.ops.inbox({ kind: 'user_notification', threadId: 'thread-approval-1', participant: 'fresh-sub' });
      assert.equal(inboxAll.items.length, 1, 'Unread decision card must survive 220+ operational events');
      assert.equal(inboxAll.items[0].id, decisionId);
      const opsItems = scaleHub.ops.inbox({ kind: 'event', limit: 200 });
      assert.ok(opsItems.total <= 200, `Operational event retention must stay capped at <= 200, got ${opsItems.total}`);

      // Verify delivery payload bounding on new writes (no 25 KB blobs saved)
      const sentLarge = await scaleHub.ops.sendToAgent({
        target: 'fresh-sub',
        from: 'extra-worker',
        title: 'Large delivery check',
        message: 'Checking delivery truncation',
      });
      assert.equal(sentLarge.ok, true);
      const savedDeliveryJson = JSON.stringify(sentLarge.notification.delivery || {});
      assert.ok(savedDeliveryJson.length < 1600, `Saved delivery blob must be bounded, got ${savedDeliveryJson.length} chars`);

      // hub_discover_agents compact + limit + offset
      const compactDisc = scaleHub.ops.discoverAgents({ compact: true, limit: 2, offset: 1 });
      assert.equal(compactDisc.count, 2);
      assert.equal(compactDisc.total, 4);
      assert.equal(compactDisc.offset, 1);
      for (const a of compactDisc.agents) {
        assert.equal(a.handoffHistory, undefined, 'compact=true must omit handoffHistory');
        assert.equal(a.metadata, undefined, 'compact=true must omit metadata');
        assert.ok(Array.isArray(a.directReports), 'compact=true must preserve directReports');
        assert.ok(a.effectiveStatus, 'compact=true must preserve effectiveStatus');
      }

      // wake_agent fallbackNewConversation updates registered agent sessionId + appends handoffHistory
      const fbSched = scaleHub.ops.createSchedule({
        name: 'Fallback Identity Sync',
        triggerType: 'once',
        runAt: new Date(Date.now() + 60000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'fallback-agent',
        fallbackNewConversation: true,
        prompt: 'Run fallback check',
      });
      assert.equal(fbSched.ok, true);
      const fbRun = await scaleHub.ops.manageSchedule({ id: fbSched.schedule.id, op: 'run_now' });
      assert.equal(fbRun.ok, true);
      const synced = scaleHub.ops.discoverAgents({ query: 'fallback-agent' }).agents[0];
      assert.equal(synced.conversationId, fallbackNewSid, 'wake_agent fallback must sync agent conversationId');
      assert.equal(synced.previousConversationId, fallbackOldSid);
      assert.equal(synced.generation, 2);
      assert.equal(synced.handoffHistory[0].reason, 'wake-fallback');
    } finally {
      scaleHub.stop({ flush: false });
    }

    // README.md MCP tools table must document all 16 MCP tools
    const readmeText = readFileSync(join(ROOT, 'README.md'), 'utf8');
    for (const toolName of [
      'hub_status',
      'hub_register_agent',
      'hub_spawn_session',
      'hub_handoff_agent',
      'hub_unregister_agent',
      'hub_archive_session',
      'hub_rename_session',
      'hub_discover_agents',
      'hub_send_to_agent',
      'hub_notify_user',
      'hub_emit_event',
      'hub_schedule_create',
      'hub_schedule_list',
      'hub_schedule_manage',
      'hub_inbox',
      'hub_memory_search',
      'hub_peers',
      'hub_send_file',
      'hub_exec',
    ]) {
      assert.ok(readmeText.includes(`\`${toolName}\``), `README.md must list MCP tool ${toolName}`);
    }
  }

  // 25. Phase B scaling architecture regression tests:
  //     worker->worker (depth <= 4 + cycle guard), always-waking sendToAgent, multicast targets (shared threadId),
  //     multi-runtime adapter registry (PERSONAL_HUB_RUNTIME_MOCKCLI_*), and notifyUser items field fallbacks
  {
    const phaseBDir = join(tmpDir, 'phase-b-test');
    mkdirSync(phaseBDir, { recursive: true });
    const mockCliLog = join(phaseBDir, 'mockcli-log.jsonl');
    const mockCliScript = join(phaseBDir, 'mockcli.mjs');
    writeFileSync(
      mockCliScript,
      `import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const op = process.env.HUB_OP || process.argv[2] || 'unknown';
appendFileSync(${JSON.stringify(mockCliLog)}, JSON.stringify({
  op,
  sessionId: process.env.HUB_SESSION_ID || '',
  prompt: process.env.HUB_PROMPT || '',
  message: process.env.HUB_MESSAGE || '',
  title: process.env.HUB_TITLE || '',
}) + '\\n');
if (op === 'spawn') {
  process.stdout.write(JSON.stringify({ sessionId: 'mockcli-' + randomUUID().slice(0, 8) }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ ok: true, op, runtime: 'mockcli' }) + '\\n');
}
`,
    );

    const savedMockSpawn = process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_SPAWN;
    const savedMockSend = process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_SEND;
    const savedMockArchive = process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_ARCHIVE;
    const savedMockRename = process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_RENAME;
    process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_SPAWN = JSON.stringify([process.execPath, mockCliScript, 'spawn']);
    process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_SEND = JSON.stringify([process.execPath, mockCliScript, 'send']);
    process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_ARCHIVE = JSON.stringify([process.execPath, mockCliScript, 'archive']);
    process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_RENAME = JSON.stringify([process.execPath, mockCliScript, 'rename']);

    let defaultSendCalls = 0;
    const countingNoop = {
      name: 'noop',
      async spawnSession() {
        const sid = randomUUID();
        return { ok: true, noop: true, sessionId: sid, conversationId: sid };
      },
      async sendMessage(sid, message) {
        defaultSendCalls++;
        return { ok: true, noop: true, sessionId: sid, summary: message.slice(0, 80) };
      },
      async getSessionMetadata(sid) {
        return { ok: true, noop: true, metadata: { sessionId: sid } };
      },
    };

    const pbHub = createHub({ dataDir: phaseBDir, adapter: countingNoop });
    try {
      // 25a. status() exposes availableRuntimes including default noop + custom mockcli
      const pbStatus = pbHub.ops.status();
      assert.equal(pbStatus.ok, true);
      assert.equal(pbStatus.adapter, 'noop');
      assert.ok(Array.isArray(pbStatus.availableRuntimes), 'status() must expose availableRuntimes array');
      assert.ok(pbStatus.availableRuntimes.includes('noop'), 'availableRuntimes must include default noop');
      assert.ok(pbStatus.availableRuntimes.includes('mockcli'), 'availableRuntimes must include PERSONAL_HUB_RUNTIME_MOCKCLI_*');

      // 25b. worker -> worker hierarchy (chief -> worker -> helper succeeds; depth 5 fails; cycle fails)
      assert.equal(pbHub.ops.registerAgent({ name: 'chief-of-staff', agentType: 'chief-of-staff' }).ok, true);
      assert.equal(pbHub.ops.registerAgent({ name: 'alpha-worker', agentType: 'worker', reportsTo: 'chief-of-staff' }).ok, true);
      assert.equal(pbHub.ops.registerAgent({ name: 'beta-helper', agentType: 'worker', reportsTo: 'alpha-worker' }).ok, true);
      assert.equal(pbHub.ops.registerAgent({ name: 'gamma-helper', agentType: 'worker', reportsTo: 'beta-helper' }).ok, true);
      const deltaDepth5 = pbHub.ops.registerAgent({ name: 'delta-too-deep', agentType: 'worker', reportsTo: 'gamma-helper' });
      assert.equal(deltaDepth5.ok, false, 'Depth 5 worker chain must be rejected');
      const cycRes = pbHub.ops.registerAgent({ name: 'alpha-worker', reportsTo: 'gamma-helper' });
      assert.equal(cycRes.ok, false, '3-node reporting cycle must be rejected');
      assert.match(String(cycRes.error || ''), /cycle/i);

      // 25c. sendToAgent always invokes adapter delivery (never silently skips waking) while keeping human needsReply/unreadInbox user-only
      const beforeSendCalls = defaultSendCalls;
      const alwaysWakeRes = await pbHub.ops.sendToAgent({
        target: 'chief-of-staff',
        from: 'alpha-worker',
        kind: 'report',
        title: '[spawn] Ephemeral helper created',
        message: 'Spawned ephemeral helper session for log indexing.',
      });
      assert.equal(alwaysWakeRes.ok, true);
      assert.equal(defaultSendCalls, beforeSendCalls + 1, 'sendToAgent must always wake the target via its adapter');
      assert.equal(alwaysWakeRes.notification?.read, true, 'agent_message must keep read: true so human unread/needsReply stay signal-only');
      assert.equal(pbHub.ops.status().counts.needsReply, 0, 'agent_message must NOT inflate human needsReply');
      assert.equal(pbHub.ops.status().counts.unreadInbox, 0, 'agent_message must NOT inflate human unreadInbox');

      // 25d. Multicast targets shares ONE threadId across all recipients and wakes every target
      const beforeMultiCalls = defaultSendCalls;
      const multiRes = await pbHub.ops.sendToAgent({
        targets: ['alpha-worker', 'beta-helper', 'gamma-helper'],
        from: 'chief-of-staff',
        kind: 'direct',
        title: 'Phase B Rollout Memo',
        message: 'All workers acknowledge the updated scaling policy.',
      });
      assert.equal(multiRes.ok, true);
      assert.equal(multiRes.multicast, true);
      assert.equal(multiRes.sent, 3);
      assert.equal(multiRes.failed, 0);
      assert.equal(defaultSendCalls, beforeMultiCalls + 3, 'Multicast must wake all 3 targets');
      assert.ok(multiRes.threadId, 'Multicast must generate a shared threadId');
      assert.equal(multiRes.results.length, 3);
      for (const r of multiRes.results) {
        assert.equal(r.ok, true);
        assert.equal(r.threadId, multiRes.threadId, 'Every multicast recipient must share the exact same threadId');
      }

      // 25e. Multi-runtime routing in one daemon: spawn & wake mockcli agent via custom scripts while noop stays on noop
      const mockSpawn = await pbHub.ops.spawnSession({
        prompt: 'Run mockcli verification task',
        title: 'MockCLI Worker',
        runtime: 'mockcli',
        from: 'chief-of-staff',
        registerAs: {
          name: 'mockcli-worker',
          agentType: 'worker',
          reportsTo: 'chief-of-staff',
        },
      });
      assert.equal(mockSpawn.ok, true);
      assert.equal(mockSpawn.adapter, 'mockcli');
      assert.equal(mockSpawn.runtime, 'mockcli');
      assert.match(String(mockSpawn.sessionId || ''), /^mockcli-/);
      assert.equal(mockSpawn.registeredAgent?.runtime, 'mockcli', 'spawnSession must propagate runtime to registerAs');

      const beforeMockSendNoopCount = defaultSendCalls;
      const mockWake = await pbHub.ops.sendToAgent({
        target: 'mockcli-worker',
        from: 'chief-of-staff',
        title: 'Follow-up on mockcli',
        message: 'Verify routing to mockcli adapter.',
      });
      assert.equal(mockWake.ok, true);
      assert.equal(mockWake.runtime, 'mockcli');
      assert.equal(defaultSendCalls, beforeMockSendNoopCount, 'mockcli agent wake must route to mockcli, NOT default noop');

      // Rename & archive via mockcli runtime
      const mockRename = await pbHub.ops.renameSession({ target: 'mockcli-worker', title: 'MockCLI Clean Title' });
      assert.equal(mockRename.ok, true);
      assert.equal(mockRename.adapter, 'mockcli');
      assert.equal(mockRename.title, 'MockCLI Clean Title');

      const mockArch = await pbHub.ops.archiveSession({ target: 'mockcli-worker', archived: true });
      assert.equal(mockArch.ok, true);
      assert.equal(mockArch.adapter, 'mockcli');

      const mockCliEntries = readFileSync(mockCliLog, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        mockCliEntries.map((e) => e.op),
        ['spawn', 'send', 'rename', 'archive'],
        'mockcli script must have received spawn, send, rename, and archive operations in order',
      );
      assert.equal(mockCliEntries[2].title, 'MockCLI Clean Title');

      // Unknown explicit runtime returns clean error
      const badRtSpawn = await pbHub.ops.spawnSession({ prompt: 'Should fail', runtime: 'does-not-exist' });
      assert.equal(badRtSpawn.ok, false);
      assert.match(String(badRtSpawn.error || ''), /Unknown runtime "does-not-exist"/i);

      // 25f. notifyUser items accepts prompt / question / description / label aliases without blank bodies
      const fallbackNotif = await pbHub.ops.notifyUser({
        title: 'Decision Alias Check',
        from: 'chief-of-staff',
        macos: false,
        items: [
          { label: 'Rollout Mode', prompt: 'Pick the rollout strategy.', suggestions: ['Canary', 'Full'] },
          { title: 'Retention Window', question: 'Keep 30d or 90d?', suggestions: ['30d', '90d'] },
          { label: 'Cleanup', description: 'Archive stale helpers weekly.', suggestions: ['Yes', 'No'] },
        ],
      });
      assert.equal(fallbackNotif.ok, true);
      assert.equal(fallbackNotif.notification.items.length, 3);
      assert.equal(fallbackNotif.notification.items[0].title, 'Rollout Mode');
      assert.equal(fallbackNotif.notification.items[0].body, 'Pick the rollout strategy.');
      assert.equal(fallbackNotif.notification.items[1].body, 'Keep 30d or 90d?');
      assert.equal(fallbackNotif.notification.items[2].title, 'Cleanup');
      assert.equal(fallbackNotif.notification.items[2].body, 'Archive stale helpers weekly.');

      // 25g. Inbox retention cap & user-only needsReply regression:
      //      450 agent_messages cap at configured maxInbox (400), never evict an unread user_notification decision card,
      //      and keep needsReply === 1 & unreadInbox === 1
      const h1Dir = join(tmpDir, 'phase-b-h1-cap');
      mkdirSync(h1Dir, { recursive: true });
      const legacyUnreadAgentMsgId = randomUUID();
      writeFileSync(
        join(h1Dir, 'state.json'),
        JSON.stringify({
          version: 1,
          agents: {
            'chief-of-staff': { name: 'chief-of-staff', conversationId: 'standalone-chief', agentType: 'chief-of-staff', status: 'online' },
            'noisy-worker': { name: 'noisy-worker', conversationId: 'standalone-noisy', agentType: 'worker', reportsTo: 'chief-of-staff', status: 'online' },
          },
          schedules: [],
          notifications: [
            {
              id: legacyUnreadAgentMsgId,
              kind: 'agent_message',
              messageKind: 'report',
              topic: 'agent.report',
              from: 'noisy-worker',
              to: 'chief-of-staff',
              title: 'Legacy unread agent_message',
              message: 'Should auto-migrate to read: true on load',
              read: false,
              createdAt: Date.now() - 10_000,
            },
          ],
          logs: [],
        }),
      );
      const h1Hub = createHub({ dataDir: h1Dir, adapter: createNoopAdapter(), retention: { maxInbox: 400 } });
      try {
        // Legacy read:false agent_message auto-migrated on load
        const afterLoadStatus = h1Hub.ops.status();
        assert.equal(afterLoadStatus.counts.needsReply, 0, 'Migrated agent_message must NOT count as needsReply');
        assert.equal(afterLoadStatus.counts.unreadInbox, 0, 'Migrated agent_message must NOT count as unreadInbox');
        const migratedMsg = h1Hub.ops.inbox({ kind: 'agent_message' }).items.find((n) => n.id === legacyUnreadAgentMsgId);
        assert.ok(migratedMsg && migratedMsg.read === true);

        // Create 1 real unread user_notification decision card
        const userCard = await h1Hub.ops.notifyUser({
          title: 'Release Gate Approval',
          from: 'chief-of-staff',
          message: 'Approve shipping v28?',
          macos: false,
          items: [{ title: 'Ship v28', suggestions: ['Approve', 'Hold'] }],
        });
        assert.equal(userCard.ok, true);
        const userCardId = userCard.notification.id;

        // Flood 450 agent_messages
        for (let i = 0; i < 450; i++) {
          const r = await h1Hub.ops.sendToAgent({
            target: 'chief-of-staff',
            from: 'noisy-worker',
            kind: 'report',
            title: `Worker report #${i}`,
            message: `Routine milestone ${i}`,
          });
          assert.equal(r.ok, true);
        }

        const capStatus = h1Hub.ops.status();
        assert.equal(capStatus.counts.inboxMessages, 400, `Inbox must cap at maxInbox=400, got ${capStatus.counts.inboxMessages}`);
        assert.equal(capStatus.counts.needsReply, 1, `needsReply must stay 1 (user decision card only), got ${capStatus.counts.needsReply}`);
        assert.equal(capStatus.counts.unreadInbox, 1, `unreadInbox must stay 1 (user decision card only), got ${capStatus.counts.unreadInbox}`);
        const survivingCard = h1Hub.ops.inbox({ kind: 'user_notification' }).items.find((n) => n.id === userCardId);
        assert.ok(survivingCard, 'Unread user_notification decision card must survive 450 agent_messages');
      } finally {
        h1Hub.stop({ flush: false });
      }
    } finally {
      pbHub.stop({ flush: false });
      if (savedMockSpawn === undefined) delete process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_SPAWN;
      else process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_SPAWN = savedMockSpawn;
      if (savedMockSend === undefined) delete process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_SEND;
      else process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_SEND = savedMockSend;
      if (savedMockArchive === undefined) delete process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_ARCHIVE;
      else process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_ARCHIVE = savedMockArchive;
      if (savedMockRename === undefined) delete process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_RENAME;
      else process.env.PERSONAL_HUB_RUNTIME_MOCKCLI_RENAME = savedMockRename;
    }
    console.log('[test-isolated] Phase B scaling architecture verified (worker->worker, always-waking send, multicast, multi-runtime, notifyUser aliases).');
  }

  // 26. SQLite (node:sqlite, WAL) persistence, 0600 perms, restart durability, atomic legacy migration, and offline state.db reads
  {
    const sqlDir = join(tmpDir, 'sqlite-fresh-test');
    mkdirSync(sqlDir, { recursive: true });
    const sqlHub1 = createHub({ dataDir: sqlDir, adapter: createNoopAdapter() });
    try {
      const st1 = sqlHub1.ops.status();
      assert.equal(st1.storage, 'sqlite');
      assert.equal(st1.storagePath, join(sqlDir, 'state.db'));
      if (process.platform !== 'win32') {
        assert.equal(statSync(join(sqlDir, 'state.db')).mode & 0o777, 0o600, 'state.db must have 0600 permissions');
      }

      // Verify WAL mode and required indexed tables
      const DatabaseSync = loadDatabaseSync();
      const inspectDb = new DatabaseSync(join(sqlDir, 'state.db'), { readOnly: true });
      try {
        const jm = inspectDb.prepare('PRAGMA journal_mode').get();
        assert.equal(String(jm?.journal_mode || '').toLowerCase(), 'wal', 'state.db must run in WAL mode');
        const tables = inspectDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((r) => r.name);
        for (const t of ['meta', 'agents', 'schedules', 'notifications', 'events', 'logs']) {
          assert.ok(tables.includes(t), `Expected SQLite table "${t}" in state.db`);
        }
      } finally {
        inspectDb.close();
      }

      // Perform CRUD across agents, schedules, notifications, events, and rethread
      assert.equal(
        sqlHub1.ops.registerAgent({ name: 'chief-of-staff', agentType: 'chief-of-staff', role: 'Chief of Staff' }).ok,
        true
      );
      assert.equal(
        sqlHub1.ops.registerAgent({ name: 'sql-lead', agentType: 'lead', reportsTo: 'chief-of-staff', runtime: 'noop' }).ok,
        true
      );
      const schedRes = sqlHub1.ops.createSchedule({
        name: 'SQLite Durable Job',
        triggerType: 'cron',
        cron: '0 9 * * *',
        timezone: 'UTC',
        action: 'wake_agent',
        targetAgent: 'sql-lead',
        prompt: 'Verify restart persistence',
      });
      assert.equal(schedRes.ok, true);
      const notifRes = await sqlHub1.ops.notifyUser({
        title: 'SQLite Decision Card',
        from: 'sql-lead',
        macos: false,
        items: [{ title: 'Keep WAL', suggestions: ['Yes', 'No'] }],
      });
      assert.equal(notifRes.ok, true);
      await sqlHub1.ops.emitEvent({ topic: 'sqlite.verified', from: 'sql-lead', title: 'SQLite Event' });
    } finally {
      sqlHub1.stop({ flush: true });
    }

    // Reopen against state.db and verify full restart durability
    const sqlHub2 = createHub({ dataDir: sqlDir, adapter: createNoopAdapter() });
    try {
      const st2 = sqlHub2.ops.status();
      assert.equal(st2.storage, 'sqlite');
      assert.equal(st2.counts.agents, 2);
      assert.equal(st2.counts.schedules, 1);
      assert.equal(st2.counts.needsReply, 1);
      const lead = sqlHub2.ops.discoverAgents({ query: 'sql-lead' }).agents[0];
      assert.equal(lead?.runtime, 'noop');
      assert.equal(lead?.reportsTo, 'chief-of-staff');
      const evs = sqlHub2.ops.inbox({ kind: 'event' }).items;
      assert.ok(evs.some((e) => e.topic === 'sqlite.verified'), 'Event row must survive SQLite restart');
    } finally {
      sqlHub2.stop({ flush: true });
    }

    // Verify MCP server resolves state.db (without state.json) and serves offlineFallback cleanly
    const sqlHome = join(tmpDir, 'sql-only-home');
    const sqlStandaloneDir = join(sqlHome, '.personal-hub');
    mkdirSync(sqlStandaloneDir, { recursive: true });
    const seedOnlyDbHub = createHub({ dataDir: sqlStandaloneDir, adapter: createNoopAdapter() });
    seedOnlyDbHub.ops.registerAgent({ name: 'offline-sql-agent', agentType: 'lead' });
    seedOnlyDbHub.stop({ flush: true });
    assert.ok(existsSync(join(sqlStandaloneDir, 'state.db')));
    assert.ok(!existsSync(join(sqlStandaloneDir, 'state.json')));

    const sqlOfflineMcp = createMcpClient(
      { HOME: sqlHome, PERSONAL_HUB_HOST: '', PERSONAL_HUB_DATA_DIR: '' },
      null,
      MCP_MJS
    );
    try {
      const offSt = await sqlOfflineMcp.callTool('hub_status');
      assert.equal(offSt.data.ok, true);
      assert.equal(offSt.data.running, false);
      assert.equal(offSt.data.storage, 'sqlite');
      assert.equal(offSt.data.dataDir, sqlStandaloneDir);
      assert.equal(offSt.data.counts.agents, 1);

      const offDisc = await sqlOfflineMcp.callTool('hub_discover_agents', { query: 'offline-sql-agent' });
      assert.equal(offDisc.data.ok, true);
      assert.equal(offDisc.data.count, 1);
      assert.equal(offDisc.data.agents[0].name, 'offline-sql-agent');
    } finally {
      await sqlOfflineMcp.close();
    }

    // Verify one-time atomic legacy state.json -> state.db migration preserves exact counts & 0600 backup
    const migDir = join(tmpDir, 'sqlite-atomic-mig');
    mkdirSync(migDir, { recursive: true });
    const migJson = join(migDir, 'state.json');
    const migBak = join(migDir, 'state.json.pre-sqlite.bak');
    writeFileSync(
      migJson,
      JSON.stringify({
        version: 1,
        agents: {
          'chief-of-staff': { name: 'chief-of-staff', conversationId: randomUUID(), agentType: 'chief-of-staff', status: 'online' },
          'mig-lead': { name: 'mig-lead', conversationId: randomUUID(), agentType: 'lead', reportsTo: 'chief-of-staff', status: 'online' },
        },
        schedules: [
          {
            id: 'mig-sched-1',
            name: 'Migrated Cron',
            enabled: true,
            triggerType: 'cron',
            cron: '0 8 * * *',
            timezone: 'UTC',
            action: 'wake_agent',
            targetAgent: 'mig-lead',
            prompt: 'Hello migrated',
            createdAt: Date.now() - 1000,
          },
        ],
        notifications: [
          {
            id: randomUUID(),
            kind: 'user_notification',
            from: 'chief-of-staff',
            to: 'user',
            title: 'Migrated User Prompt',
            message: 'Please review',
            items: [{ id: 'i1', title: 'Approve', body: 'Ship?', suggestions: ['Yes'] }],
            userResponse: null,
            read: false,
            createdAt: Date.now() - 500,
          },
          {
            id: randomUUID(),
            kind: 'event',
            topic: 'mig.event',
            from: 'mig-lead',
            to: 'all',
            title: 'Migrated Event',
            message: 'Event payload',
            read: true,
            createdAt: Date.now() - 400,
          },
        ],
        logs: ['2026-01-01T00:00:02.000Z newest log', '2026-01-01T00:00:01.000Z older log'],
      })
    );
    const migHub = createHub({ dataDir: migDir, adapter: createNoopAdapter() });
    try {
      const stMig = migHub.ops.status();
      assert.equal(stMig.storage, 'sqlite');
      assert.equal(stMig.counts.agents, 2);
      assert.equal(stMig.counts.schedules, 1);
      assert.equal(stMig.counts.notifications, 2);
      assert.equal(stMig.counts.needsReply, 1);
      assert.ok(!existsSync(migJson), 'Legacy state.json must be renamed after successful migration');
      assert.ok(existsSync(migBak), 'state.json.pre-sqlite.bak must be created');
      if (process.platform !== 'win32') {
        assert.equal(statSync(migBak).mode & 0o777, 0o600, 'state.json.pre-sqlite.bak must have 0600 permissions');
        assert.equal(statSync(join(migDir, 'state.db')).mode & 0o777, 0o600, 'Migrated state.db must have 0600 permissions');
      }
      const migState = migHub.ops.getState();
      assert.ok(migState.logs.some((l) => l.includes('newest log')));
      assert.ok(migState.logs.some((l) => l.includes('older log')));
    } finally {
      migHub.stop({ flush: true });
    }
    console.log('[test-isolated] SQLite WAL store, 0600 perms, restart durability, atomic legacy migration, and offline state.db reads verified.');

    // 26b. Standalone scripts/migrate-json-to-sqlite.mjs CLI tests (--help, --dry-run, live-daemon refusal, migration, --keep-json, --force)
    const migHelpOut = execFileSync(process.execPath, [MIGRATE_SCRIPT_MJS, '--help'], { encoding: 'utf8' });
    assert.match(migHelpOut, /--dry-run/);
    assert.match(migHelpOut, /--force/);
    assert.match(migHelpOut, /--keep-json/);

    const cliMigDir = join(tmpDir, 'cli-mig-test');
    mkdirSync(cliMigDir, { recursive: true });
    const cliMigJson = join(cliMigDir, 'state.json');
    const cliMigDb = join(cliMigDir, 'state.db');
    const cliMigPayload = {
      version: 1,
      agents: {
        'chief-of-staff': { name: 'chief-of-staff', conversationId: randomUUID(), agentType: 'chief-of-staff', status: 'online' },
        'cli-worker': { name: 'cli-worker', conversationId: randomUUID(), agentType: 'worker', reportsTo: 'chief-of-staff', status: 'online' },
      },
      schedules: [
        {
          id: 'cli-sched-1',
          name: 'CLI Migrated Job',
          enabled: true,
          triggerType: 'cron',
          cron: '0 7 * * *',
          timezone: 'UTC',
          action: 'wake_agent',
          targetAgent: 'cli-worker',
          prompt: 'Run CLI check',
          createdAt: Date.now() - 2000,
        },
      ],
      notifications: [
        {
          id: randomUUID(),
          kind: 'agent_message',
          messageKind: 'report',
          from: 'cli-worker',
          to: 'chief-of-staff',
          title: 'CLI Migrated Msg',
          message: 'All good',
          read: true,
          createdAt: Date.now() - 1000,
        },
        {
          id: randomUUID(),
          kind: 'event',
          topic: 'cli.test',
          from: 'cli-worker',
          to: 'all',
          title: 'CLI Event',
          message: 'Event ok',
          read: true,
          createdAt: Date.now() - 900,
        },
      ],
      logs: ['2026-01-01T00:00:00.000Z cli log line'],
    };
    writeFileSync(cliMigJson, JSON.stringify(cliMigPayload, null, 2));

    // --dry-run must report exact counts without touching disk
    const dryOut = JSON.parse(
      execFileSync(process.execPath, [MIGRATE_SCRIPT_MJS, '--data-dir', cliMigDir, '--dry-run'], { encoding: 'utf8' })
    );
    assert.equal(dryOut.ok, true);
    assert.equal(dryOut.dryRun, true);
    assert.deepEqual(dryOut.counts, { agents: 2, schedules: 1, notifications: 1, events: 1, totalNotifications: 2, logs: 1 });
    assert.ok(!existsSync(cliMigDb), '--dry-run must not create state.db');
    assert.ok(existsSync(cliMigJson), '--dry-run must not touch state.json');

    // --keep-json migration preserves state.json and creates state.db with exact counts
    const keepOut = JSON.parse(
      execFileSync(process.execPath, [MIGRATE_SCRIPT_MJS, '--data-dir', cliMigDir, '--keep-json'], { encoding: 'utf8' })
    );
    assert.equal(keepOut.ok, true);
    assert.equal(keepOut.keepJson, true);
    assert.equal(keepOut.backupPath, null);
    assert.ok(existsSync(cliMigDb), 'state.db must be created');
    assert.ok(existsSync(cliMigJson), '--keep-json must preserve state.json');
    const cliSnap = readStoreSnapshot(cliMigDir);
    assert.equal(Object.keys(cliSnap.agents).length, 2);
    assert.equal(cliSnap.schedules.length, 1);
    assert.equal(cliSnap.notifications.length, 2);

    // Without --force, re-running against existing state.db must fail cleanly (exit 1)
    const noForceProc = spawn(process.execPath, [MIGRATE_SCRIPT_MJS, '--data-dir', cliMigDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let noForceErr = '';
    noForceProc.stderr.on('data', (c) => { noForceErr += c.toString(); });
    const noForceCode = await new Promise((r) => noForceProc.once('exit', r));
    assert.equal(noForceCode, 1, 'Migration without --force when state.db exists must exit 1');
    assert.match(noForceErr, /already exists/i);

    // With --force, backs up prior state.db, re-imports, and renames state.json -> state.json.pre-sqlite.bak
    const forceOut = JSON.parse(
      execFileSync(process.execPath, [MIGRATE_SCRIPT_MJS, '--data-dir', cliMigDir, '--force'], { encoding: 'utf8' })
    );
    assert.equal(forceOut.ok, true);
    assert.ok(forceOut.priorDbBackupPath && existsSync(forceOut.priorDbBackupPath), '--force must back up prior state.db');
    assert.ok(forceOut.backupPath && existsSync(forceOut.backupPath), 'Default migration must back up state.json');
    assert.ok(!existsSync(cliMigJson), 'Default migration must rename state.json');

    // Live daemon guard: must refuse cleanly while a live Personal Hub daemon listens on hub.sock
    const liveGuardDir = join(tmpDir, 'cli-live-guard');
    mkdirSync(liveGuardDir, { recursive: true });
    const liveGuardHub = createHub({ dataDir: liveGuardDir, adapter: createNoopAdapter() });
    await liveGuardHub.startIpcServer();
    try {
      const altInput = join(liveGuardDir, 'incoming.json');
      writeFileSync(altInput, JSON.stringify(cliMigPayload));
      const liveRefuseProc = spawn(
        process.execPath,
        [MIGRATE_SCRIPT_MJS, '--data-dir', liveGuardDir, '--input', altInput, '--force'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let liveRefuseErr = '';
      liveRefuseProc.stderr.on('data', (c) => { liveRefuseErr += c.toString(); });
      const liveRefuseCode = await new Promise((r) => liveRefuseProc.once('exit', r));
      assert.equal(liveRefuseCode, 1, 'Migration CLI must refuse with exit 1 while live daemon is running');
      assert.match(liveRefuseErr, /live Personal Hub daemon is running/i);
    } finally {
      liveGuardHub.stop({ flush: true });
    }
    console.log('[test-isolated] Standalone scripts/migrate-json-to-sqlite.mjs CLI verified (--help, --dry-run, --keep-json, --force, live-daemon guard).');
  }

  // Verify Antigravity sidecar manifest & AGENTS.md sidebar / non-auto-pop policy
  {
    const agySidecarManifest = JSON.parse(
      readFileSync(join(ROOT, 'plugins/antigravity/sidecars/hub/sidecar.json'), 'utf8')
    );
    const entrypoints = (agySidecarManifest.ui_config?.views || []).map((v) => v.entrypoint);
    assert.ok(entrypoints.includes('SIDECAR_UI_ENTRYPOINT_AUX_PANE'), 'sidecar.json must include SIDECAR_UI_ENTRYPOINT_AUX_PANE');
    assert.ok(entrypoints.includes('SIDECAR_UI_ENTRYPOINT_SIDEBAR'), 'sidecar.json must include SIDECAR_UI_ENTRYPOINT_SIDEBAR');
    const agyRules = readFileSync(join(ROOT, 'plugins/antigravity/rules/AGENTS.md'), 'utf8');
    assert.match(agyRules, /Do NOT emit.*sidecar:\/\/personal-hub\/hub\//i, 'AGENTS.md must instruct agents not to emit sidecar:// pills on routine replies');
    console.log('[test-isolated] Antigravity sidecar.json (AUX_PANE + SIDEBAR) & AGENTS.md verified.');
  }

  // Managed output-gated watcher subprocesses (core/watcher.mjs + core/hub.mjs)
  {
    const { parseWatcherLine, parseWatcherArgs, parseWatcherEnv } = await import(pathToFileURL(CORE_WATCHER_MJS).href);
    assert.equal(parseWatcherLine('   \r\n', { name: 'w' }), null, 'Blank lines must be ignored');
    const parsedJson = parseWatcherLine(
      JSON.stringify({ topic: 'sensor.online', title: 'Online', message: 'Ready', payload: { temp: 72 }, dedupeKey: 'k1', notifyUser: true }),
      { name: 'Sensor', eventTopic: 'sensor.default' }
    );
    assert.equal(parsedJson.format, 'json');
    assert.equal(parsedJson.topic, 'sensor.online');
    assert.equal(parsedJson.dedupeKey, 'k1');
    assert.equal(parsedJson.notifyUser, true);
    assert.deepEqual(parsedJson.payload, { temp: 72 });
    const parsedText = parseWatcherLine('plain alert line', { name: 'Plain', eventTopic: 'alerts.raw' });
    assert.equal(parsedText.format, 'text');
    assert.equal(parsedText.topic, 'alerts.raw');
    assert.equal(parsedText.message, 'plain alert line');
    assert.deepEqual(parseWatcherArgs('--flag "hello world" \'single quoted\''), ['--flag', 'hello world', 'single quoted']);
    assert.deepEqual(parseWatcherEnv('{"A":"1","B":2}'), { A: '1', B: '2' });

    const prevInit = process.env.PERSONAL_HUB_WATCHER_BACKOFF_INITIAL_MS;
    const prevMax = process.env.PERSONAL_HUB_WATCHER_BACKOFF_MAX_MS;
    const prevGrace = process.env.PERSONAL_HUB_WATCHER_KILL_GRACE_MS;
    process.env.PERSONAL_HUB_WATCHER_BACKOFF_INITIAL_MS = '120';
    process.env.PERSONAL_HUB_WATCHER_BACKOFF_MAX_MS = '300';
    process.env.PERSONAL_HUB_WATCHER_KILL_GRACE_MS = '400';

    const watcherDir = join(tmpDir, 'watcher-e2e');
    mkdirSync(watcherDir, { recursive: true });
    const sentMessages = [];
    const recordingAdapter = {
      name: 'recording',
      async sendMessage(conversationId, body, opts = {}) {
        sentMessages.push({ conversationId, body, opts, at: Date.now() });
        return { ok: true, adapter: 'recording', conversationId };
      },
      async spawnSession(prompt, opts = {}) {
        const sid = randomUUID();
        sentMessages.push({ spawned: true, conversationId: sid, body: prompt, opts, at: Date.now() });
        return { ok: true, adapter: 'recording', sessionId: sid, conversationId: sid };
      },
      async getSessionMetadata() {
        return { ok: true, adapter: 'recording', metadata: {} };
      },
    };

    const waitFor = async (predicate, timeoutMs = 4000, stepMs = 40) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return true;
        await new Promise((r) => setTimeout(r, stepMs));
      }
      return false;
    };
    const isPidAlive = (pid) => {
      if (!pid) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code === 'EPERM';
      }
    };

    const wHub = createHub({ dataDir: watcherDir, adapter: recordingAdapter });
    try {
      // A. NDJSON emit_event + blank-line ignore + dedupeKey + stderr capture
      const subConvId = randomUUID();
      wHub.ops.registerAgent({
        name: 'sensor-subscriber',
        conversationId: subConvId,
        agentType: 'lead',
        subscriptions: ['sensor.*'],
        status: 'online',
      });

      const ndjsonScript = join(watcherDir, 'ndjson-watcher.mjs');
      writeFileSync(
        ndjsonScript,
        [
          'console.error("watcher-boot-stderr-line");',
          'console.log("   ");',
          'console.log("");',
          'console.log(JSON.stringify({ topic: "sensor.ready", title: "Ready", message: "Online", payload: { seq: 1 }, dedupeKey: "dup-1" }));',
          'console.log(JSON.stringify({ topic: "sensor.ready", title: "Ready", message: "Dup", payload: { seq: 2 }, dedupeKey: "dup-1" }));',
          'console.log(JSON.stringify({ topic: "sensor.update", title: "Update", message: "Changed", payload: { seq: 3 }, dedupeKey: "dup-2" }));',
          'setInterval(() => {}, 10000);',
        ].join('\n')
      );

      const createdNdjson = wHub.ops.createSchedule({
        name: 'NDJSON Sensor Watcher',
        triggerType: 'watcher',
        action: 'emit_event',
        eventTopic: 'sensor.fallback',
        command: process.execPath,
        args: [ndjsonScript],
      });
      assert.equal(createdNdjson.ok, true, `Watcher create failed: ${createdNdjson.error}`);
      assert.equal(createdNdjson.schedule.triggerType, 'watcher');
      assert.equal(createdNdjson.schedule.action, 'emit_event');

      const gotNdjson = await waitFor(
        () => sentMessages.filter((m) => m.conversationId === subConvId).length >= 2
      );
      assert.ok(gotNdjson, 'Subscribed agent should receive both distinct NDJSON watcher events');
      await new Promise((r) => setTimeout(r, 120));
      const subMsgs = sentMessages.filter((m) => m.conversationId === subConvId);
      assert.equal(subMsgs.length, 2, `Expected exactly 2 deliveries (blank lines ignored, duplicate dedupeKey suppressed), got ${subMsgs.length}`);
      assert.match(subMsgs[0].body, /Topic: sensor\.ready/);
      assert.match(subMsgs[1].body, /Topic: sensor\.update/);

      const listedA = wHub.ops.listSchedules().schedules.find((s) => s.id === createdNdjson.schedule.id);
      assert.equal(listedA.watcherState, 'running');
      assert.ok(listedA.watcher.pid && isPidAlive(listedA.watcher.pid), 'NDJSON watcher PID must be alive');
      assert.ok(listedA.watcher.suppressedCount >= 1, 'Duplicate dedupeKey must increment suppressedCount');
      assert.ok(
        listedA.watcher.stderrTail.some((l) => l.includes('watcher-boot-stderr-line')),
        'stderr output must be captured in stderrTail'
      );

      // B. Plain-text stdout -> wake_agent + minIntervalSeconds rate-limit + /handoff migration
      const oldLeadConv = randomUUID();
      const newLeadConv = randomUUID();
      wHub.ops.registerAgent({
        name: 'watcher-lead',
        conversationId: oldLeadConv,
        agentType: 'lead',
        status: 'online',
      });

      const gateFile = join(watcherDir, 'emit-second.flag');
      const plainScript = join(watcherDir, 'plain-watcher.mjs');
      writeFileSync(
        plainScript,
        [
          'import { existsSync } from "node:fs";',
          'console.log("burst-line-1");',
          'console.log("burst-line-2");',
          'console.log("burst-line-3");',
          'let sentSecond = false;',
          'setInterval(() => {',
          `  if (!sentSecond && existsSync(${JSON.stringify(gateFile)})) {`,
          '    sentSecond = true;',
          '    console.log("post-handoff-line");',
          '  }',
          '}, 40);',
        ].join('\n')
      );

      const createdPlain = wHub.ops.createSchedule({
        name: 'Plain Text Watcher',
        triggerType: 'watcher',
        action: 'wake_agent',
        targetAgent: 'watcher-lead',
        fallbackNewConversation: false,
        eventTopic: 'device.change',
        command: process.execPath,
        args: [plainScript],
        minIntervalSeconds: 0.4,
        prompt: 'Inspect device state transition.',
      });
      assert.equal(createdPlain.ok, true, `Plain watcher create failed: ${createdPlain.error}`);

      const gotBurst1 = await waitFor(
        () => sentMessages.filter((m) => m.conversationId === oldLeadConv).length >= 1
      );
      assert.ok(gotBurst1, 'Initial plain-text line must wake oldLeadConv');
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(
        sentMessages.filter((m) => m.conversationId === oldLeadConv).length,
        1,
        'Rapid burst lines within minIntervalSeconds must be rate-limited'
      );
      const listedPlainBefore = wHub.ops.listSchedules().schedules.find((s) => s.id === createdPlain.schedule.id);
      assert.ok(listedPlainBefore.watcher.suppressedCount >= 2, 'Rate-limited burst lines must increment suppressedCount');

      // Handoff watcher-lead while watcher is still running
      const hoRes = wHub.ops.handoffAgent({
        name: 'watcher-lead',
        newConversationId: newLeadConv,
        reason: 'context-rotation',
      });
      assert.equal(hoRes.ok, true);
      assert.ok(
        hoRes.migratedSchedules.some((m) => m.id === createdPlain.schedule.id),
        'handoffAgent must migrate watcher schedule to newConversationId'
      );

      // Wait past 0.4s cooldown, then trigger second emission -> must wake newLeadConv
      await new Promise((r) => setTimeout(r, 450));
      writeFileSync(gateFile, 'go');
      const gotPostHandoff = await waitFor(
        () => sentMessages.filter((m) => m.conversationId === newLeadConv).length >= 1
      );
      assert.ok(gotPostHandoff, 'Post-handoff watcher event must wake migrated newLeadConv');
      assert.match(
        sentMessages.find((m) => m.conversationId === newLeadConv).body,
        /post-handoff-line/
      );

      // C. Crash auto-restart with backoff + clean process-group cleanup on pause, restart, delete, and stop()
      const crashMarker = join(watcherDir, 'crash-runs.txt');
      const grandchildPidFile = join(watcherDir, 'grandchild.pid');
      const crashScript = join(watcherDir, 'crash-watcher.mjs');
      writeFileSync(
        crashScript,
        [
          'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
          'import { spawn } from "node:child_process";',
          `const marker = ${JSON.stringify(crashMarker)};`,
          `const gcFile = ${JSON.stringify(grandchildPidFile)};`,
          'appendFileSync(marker, `${process.pid}\\n`);',
          'const lines = readFileSync(marker, "utf8").trim().split("\\n").filter(Boolean);',
          'if (lines.length === 1) {',
          '  console.error("simulated-first-crash");',
          '  process.exit(2);',
          '}',
          'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });',
          'writeFileSync(gcFile, String(gc.pid));',
          'console.log(JSON.stringify({ topic: "watcher.recovered", message: "recovered-ok" }));',
          'setInterval(() => {}, 10000);',
        ].join('\n')
      );

      const createdCrash = wHub.ops.createSchedule({
        name: 'Crash Recovery Watcher',
        triggerType: 'watcher',
        action: 'emit_event',
        command: process.execPath,
        args: [crashScript],
      });
      assert.equal(createdCrash.ok, true);

      const recovered = await waitFor(() => {
        const s = wHub.ops.listSchedules().schedules.find((x) => x.id === createdCrash.schedule.id);
        return s && s.watcher.restartCount >= 1 && s.watcherState === 'running' && existsSync(grandchildPidFile);
      }, 4000);
      assert.ok(recovered, 'Crashing watcher must auto-restart with backoff and recover to running');

      const crashSched = wHub.ops.listSchedules().schedules.find((x) => x.id === createdCrash.schedule.id);
      assert.equal(crashSched.watcher.lastExitCode, 2);
      const recoveredPid = crashSched.watcher.pid;
      const grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim());
      assert.ok(isPidAlive(recoveredPid), 'Recovered watcher PID must be alive');
      assert.ok(isPidAlive(grandchildPid), 'Grandchild subprocess should be alive before pause');

      // Pause -> entire process group (parent + grandchild) must die
      const paused = await wHub.ops.manageSchedule({ id: createdCrash.schedule.id, op: 'pause' });
      assert.equal(paused.ok, true);
      assert.equal(paused.schedule.enabled, false);
      assert.equal(paused.schedule.watcherState, 'disabled');
      assert.equal(paused.schedule.watcher.pid, null);
      const pgDeadOnPause = await waitFor(() => !isPidAlive(recoveredPid) && !isPidAlive(grandchildPid), 2000);
      assert.ok(pgDeadOnPause, 'Pausing watcher must cleanly terminate entire process group (zero orphans)');

      // Resume + Restart -> rotates PID and kills previous PID
      const resumed = await wHub.ops.manageSchedule({ id: createdCrash.schedule.id, op: 'resume' });
      assert.equal(resumed.ok, true);
      const resumedPid = resumed.schedule.watcher.pid;
      assert.ok(resumedPid && isPidAlive(resumedPid), 'Resumed watcher must have a live PID');

      const restarted = await wHub.ops.manageSchedule({ id: createdCrash.schedule.id, op: 'restart' });
      assert.equal(restarted.ok, true);
      const restartedPid = restarted.schedule.watcher.pid;
      assert.ok(restartedPid && restartedPid !== resumedPid && isPidAlive(restartedPid), 'Restart must spawn a new PID');
      const oldDeadOnRestart = await waitFor(() => !isPidAlive(resumedPid), 2000);
      assert.ok(oldDeadOnRestart, 'Restart must kill previous watcher PID');

      // Delete -> kills restarted PID
      const deleted = await wHub.ops.manageSchedule({ id: createdCrash.schedule.id, op: 'delete' });
      assert.equal(deleted.ok, true);
      const deadOnDelete = await waitFor(() => !isPidAlive(restartedPid), 2000);
      assert.ok(deadOnDelete, 'Deleting watcher must kill subprocess cleanly');

      // Stop daemon -> remaining running watchers (NDJSON + Plain) must die cleanly
      const livePidsBeforeStop = wHub.ops
        .listSchedules()
        .schedules.filter((s) => s.triggerType === 'watcher' && s.watcher?.pid)
        .map((s) => s.watcher.pid);
      assert.equal(livePidsBeforeStop.length, 2);
      wHub.stop({ flush: true });
      const allDeadOnStop = await waitFor(() => livePidsBeforeStop.every((p) => !isPidAlive(p)), 2500);
      assert.ok(allDeadOnStop, 'Daemon stop() must kill all running watcher process groups');

      // D. Persistence across daemon restart: startScheduler() auto-starts persisted enabled watchers
      const wHub2 = createHub({ dataDir: watcherDir, adapter: recordingAdapter });
      try {
        wHub2.startScheduler({ initialDelayMs: null });
        const bootPids = await waitFor(() => {
          const ws = wHub2.ops.listSchedules().schedules.filter((s) => s.triggerType === 'watcher' && s.enabled);
          return ws.length === 2 && ws.every((s) => s.watcherState === 'running' && isPidAlive(s.watcher.pid));
        }, 3000);
        assert.ok(bootPids, 'startScheduler() must auto-start persisted enabled watchers from SQLite');
        const restartedBootPids = wHub2.ops
          .listSchedules()
          .schedules.filter((s) => s.triggerType === 'watcher')
          .map((s) => s.watcher.pid);
        wHub2.stop({ flush: true });
        const bootDead = await waitFor(() => restartedBootPids.every((p) => !isPidAlive(p)), 2500);
        assert.ok(bootDead, 'Second hub stop() must kill auto-started watchers cleanly');
      } finally {
        try { wHub2.stop({ flush: false }); } catch {}
      }
      console.log('[test-isolated] Managed watcher subprocesses verified (NDJSON emit_event, dedupeKey, stderrTail, plain-text wake_agent, cooldown, handoff migration, crash backoff, process-group teardown, boot auto-start).');
    } finally {
      try { wHub.stop({ flush: false }); } catch {}
      if (prevInit === undefined) delete process.env.PERSONAL_HUB_WATCHER_BACKOFF_INITIAL_MS;
      else process.env.PERSONAL_HUB_WATCHER_BACKOFF_INITIAL_MS = prevInit;
      if (prevMax === undefined) delete process.env.PERSONAL_HUB_WATCHER_BACKOFF_MAX_MS;
      else process.env.PERSONAL_HUB_WATCHER_BACKOFF_MAX_MS = prevMax;
      if (prevGrace === undefined) delete process.env.PERSONAL_HUB_WATCHER_KILL_GRACE_MS;
      else process.env.PERSONAL_HUB_WATCHER_KILL_GRACE_MS = prevGrace;
    }
  }

  // Markdown memory FTS5 indexer, CLI (`personal-hub memory`), and MCP (`hub_memory_search`)
  {
    const { parseMarkdownSections, buildSafeFtsQuery } = await import(pathToFileURL(CORE_MEMORY_MJS).href);
    const parsedSample = parseMarkdownSections([
      '---',
      'title: Sample Guide',
      'tags: [ops, networking]',
      '---',
      'Introductory overview before first heading.',
      '',
      '# Setup',
      'Run the service.',
      '```bash',
      '# Not a heading inside fenced code',
      'echo ok',
      '```',
      '## Networking',
      'Connect via hub.sock on path a/b-c with C++ client.',
    ].join('\n'));
    assert.equal(parsedSample.sections.length, 3, 'Must capture intro + 2 headings while ignoring fenced code # comments');
    assert.equal(parsedSample.sections[0].level, 0);
    assert.equal(parsedSample.sections[0].heading, 'Sample Guide');
    assert.equal(parsedSample.sections[1].headingPath, 'Setup');
    assert.equal(parsedSample.sections[2].headingPath, 'Setup > Networking');
    assert.ok(parsedSample.sections[2].tags.includes('ops') && parsedSample.sections[2].tags.includes('networking'));
    assert.ok(buildSafeFtsQuery('C++ hub.sock a/b-c http://localhost:3777')?.andQuery);
    assert.equal(buildSafeFtsQuery('--- ??? !!!'), null);

    const memDataDir = join(tmpDir, 'memory-fts-e2e');
    const alphaHome = join(memDataDir, 'agents', 'alpha-lead');
    const betaHome = join(memDataDir, 'agents', 'beta-lead');
    const extraWiki = join(tmpDir, 'extra-wiki');
    mkdirSync(join(alphaHome, 'docs'), { recursive: true });
    mkdirSync(betaHome, { recursive: true });
    mkdirSync(join(extraWiki, 'guides'), { recursive: true });

    writeFileSync(
      join(alphaHome, 'notes.md'),
      [
        '---',
        'tags: [architecture, ipc]',
        '---',
        'Alpha lead running notes.',
        '',
        '# Transport',
        'Uses Unix domain sockets at hub.sock for local IPC.',
        '',
        '## C++ Interop',
        'Bridge path a/b-c connects C++ clients to http://localhost:3777 cleanly.',
      ].join('\n')
    );
    writeFileSync(
      join(alphaHome, 'docs', 'deploy.md'),
      [
        '# Deployment Checklist',
        '## Zero-Downtime Reload',
        'Checkpoint WAL before restarting supervised workers. #release',
      ].join('\n')
    );
    // state.json must NEVER be indexed by memory search
    writeFileSync(
      join(alphaHome, 'state.json'),
      JSON.stringify({ secretTokenMarker: 'NEVER_INDEX_STATE_JSON_TOKEN_991' })
    );
    // Oversized notes.md (> 300 lines) for beta-lead to verify stats advisory
    const bigLines = ['# Beta Notes', '## Telemetry', 'Configured metric collectors for cluster latency.'];
    for (let i = 0; i < 310; i++) bigLines.push(`Log entry ${i}: routine verification note.`);
    writeFileSync(join(betaHome, 'notes.md'), bigLines.join('\n') + '\n');
    writeFileSync(
      join(extraWiki, 'guides', 'handbook.md'),
      '# Shared Handbook\n## Escalation Policy\nRoute outbound publications through the coordinator.\n'
    );

    const memHub = createHub({ dataDir: memDataDir, adapter: createNoopAdapter() });
    let memMcp = null;
    try {
      memHub.ops.registerAgent({
        name: 'alpha-lead',
        conversationId: randomUUID(),
        agentType: 'lead',
        homeDir: alphaHome,
        status: 'online',
      });
      memHub.ops.registerAgent({
        name: 'beta-lead',
        conversationId: randomUUID(),
        agentType: 'lead',
        homeDir: betaHome,
        status: 'online',
      });

      // 1. Search across headings + body content + Porter stemming
      const sHeadingBody = memHub.ops.memorySearch({ query: 'checkpointing restart' });
      assert.equal(sHeadingBody.ok, true);
      assert.ok(sHeadingBody.count >= 1, 'Porter stemming ("checkpointing" -> "Checkpoint", "restart" -> "restarting") must match');
      assert.equal(sHeadingBody.results[0].agent, 'alpha-lead');
      assert.equal(sHeadingBody.results[0].relPath, 'docs/deploy.md');
      assert.equal(sHeadingBody.results[0].headingPath, 'Deployment Checklist > Zero-Downtime Reload');

      // 2. Punctuation-safe queries must never throw FTS syntax errors
      for (const tricky of ['hub.sock', 'C++', 'a/b-c', 'http://localhost:3777', '"unclosed quote', 'NOT OR AND']) {
        const res = memHub.ops.memorySearch({ query: tricky });
        assert.equal(res.ok, true, `Tricky FTS query "${tricky}" must succeed without syntax error`);
      }
      assert.ok(memHub.ops.memorySearch({ query: 'hub.sock' }).count >= 1, 'hub.sock must match');
      assert.ok(memHub.ops.memorySearch({ query: 'a/b-c' }).count >= 1, 'a/b-c must match');

      // 3. state.json must never be indexed
      const stateHit = memHub.ops.memorySearch({ query: 'NEVER_INDEX_STATE_JSON_TOKEN_991' });
      assert.equal(stateHit.ok, true);
      assert.equal(stateHit.count, 0, 'state.json must never be indexed by memory search');

      // 4. Agent filter isolates results
      const betaOnly = memHub.ops.memorySearch({ query: 'collector', agent: 'beta-lead' });
      assert.equal(betaOnly.ok, true);
      assert.equal(betaOnly.count, 1);
      assert.equal(betaOnly.results[0].agent, 'beta-lead');
      const alphaMiss = memHub.ops.memorySearch({ query: 'collector', agent: 'alpha-lead' });
      assert.equal(alphaMiss.count, 0, 'agent filter must exclude other agents');

      // 5. Extra directory search
      const extraHit = memHub.ops.memorySearch({ query: 'escalation coordinator', dirs: [extraWiki], full: true });
      assert.equal(extraHit.ok, true);
      assert.equal(extraHit.count, 1);
      assert.equal(extraHit.results[0].relPath, 'guides/handbook.md');
      assert.ok(extraHit.results[0].body.includes('Route outbound publications'), 'full: true must include section body');

      // 6. Incremental mtime re-index: unchanged -> edit -> delete
      const unchangedRun = memHub.ops.memorySearch({ query: 'hub.sock' });
      assert.equal(unchangedRun.sync.added, 0);
      assert.equal(unchangedRun.sync.updated, 0);
      assert.ok(unchangedRun.sync.unchanged >= 3, 'Unchanged files must not be re-indexed');

      const dynDoc = join(alphaHome, 'docs', 'dynamic.md');
      writeFileSync(dynDoc, '# Dynamic Topic\nInitial phrase alpha_marker_one.\n');
      const dynHit1 = memHub.ops.memorySearch({ query: 'alpha_marker_one' });
      assert.equal(dynHit1.count, 1);
      assert.equal(dynHit1.sync.added, 1);

      // Edit file (change size & mtime)
      await new Promise((r) => setTimeout(r, 25));
      writeFileSync(dynDoc, '# Dynamic Topic\nUpdated phrase alpha_marker_two with extra details.\n');
      assert.equal(memHub.ops.memorySearch({ query: 'alpha_marker_one' }).count, 0, 'Old content must be removed on update');
      const dynHit2 = memHub.ops.memorySearch({ query: 'alpha_marker_two' });
      assert.equal(dynHit2.count, 1);

      // Delete file -> removed from index immediately
      rmSync(dynDoc);
      assert.equal(memHub.ops.memorySearch({ query: 'alpha_marker_two' }).count, 0, 'Deleted file must be pruned from FTS index');

      // 7. Outline & stats (including oversized notes.md advisory)
      const outlineRes = memHub.ops.memorySearch({ mode: 'outline', agent: 'alpha-lead', path: 'docs/deploy.md' });
      assert.equal(outlineRes.ok, true);
      assert.equal(outlineRes.fileCount, 1);
      assert.equal(outlineRes.files[0].sections.length, 2);

      const statsRes = memHub.ops.memorySearch({ mode: 'stats' });
      assert.equal(statsRes.ok, true);
      assert.ok(statsRes.totalFiles >= 3);
      assert.ok(
        statsRes.advisories.some((a) => a.agent === 'beta-lead' && a.relPath === 'notes.md' && a.lineCount > 300),
        'stats must flag notes.md > 300 lines with an advisory'
      );
      if (process.platform !== 'win32') {
        assert.equal(statSync(join(memDataDir, 'memory-index.db')).mode & 0o777, 0o600, 'memory-index.db must be 0600');
      }

      // 8. CLI (`node core/daemon.mjs memory search|outline|stats --json`)
      const cliSearch = JSON.parse(
        execFileSync(
          process.execPath,
          [DAEMON_MJS, 'memory', 'search', 'escalation', '--data-dir', memDataDir, '--dir', extraWiki, '--json'],
          { encoding: 'utf8' }
        )
      );
      assert.equal(cliSearch.ok, true);
      assert.equal(cliSearch.count, 1);

      const cliOutline = JSON.parse(
        execFileSync(
          process.execPath,
          [DAEMON_MJS, 'memory', 'outline', '--data-dir', memDataDir, '--agent', 'alpha-lead', '--json'],
          { encoding: 'utf8' }
        )
      );
      assert.equal(cliOutline.ok, true);
      assert.equal(cliOutline.fileCount, 2);

      const cliStats = JSON.parse(
        execFileSync(
          process.execPath,
          [DAEMON_MJS, 'memory', 'stats', '--data-dir', memDataDir, '--json'],
          { encoding: 'utf8' }
        )
      );
      assert.equal(cliStats.ok, true);
      assert.ok(cliStats.advisories.length >= 1);

      // 9. Live MCP tool (`hub_memory_search`) online over hub.sock AND offline fallback
      await memHub.startIpcServer();
      memMcp = createMcpClient({}, memDataDir, MCP_MJS);
      await memMcp.request('initialize', { protocolVersion: '2024-11-05' });
      const mcpOnlineRes = await memMcp.callTool('hub_memory_search', {
        query: 'Zero-Downtime Reload',
        agent: 'alpha-lead',
      });
      assert.equal(mcpOnlineRes.data.ok, true);
      assert.equal(mcpOnlineRes.data.count, 1);
      assert.equal(mcpOnlineRes.data.results[0].relPath, 'docs/deploy.md');

      // Stop daemon -> offlineFallback must still serve hub_memory_search cleanly
      memHub.stop({ flush: true });
      const mcpOfflineRes = await memMcp.callTool('hub_memory_search', {
        mode: 'stats',
      });
      assert.equal(mcpOfflineRes.data.ok, true);
      assert.equal(mcpOfflineRes.data.running, false);
      assert.ok(mcpOfflineRes.data.advisories.length >= 1);

      console.log('[test-isolated] Markdown memory FTS5 indexer, CLI (search/outline/stats), and hub_memory_search MCP (online + offline) verified.');
    } finally {
      if (memMcp) await memMcp.close().catch(() => {});
      try { memHub.stop({ flush: false }); } catch {}
    }
  }

  // Two-Hub Isolated E2E Federation (Bearer auth, 404 isolation, TV-style 6-digit PIN mutual pairing,
  // cross-hub discoverAgents, bidirectional sendToAgent, mixed multicast, peer CLI, hub_peers MCP)
  {
    // Pure FQDN hostname & socket-IP fallback unit assertions (no .internal.local bugs)
    const {
      defaultNodeName: fedDefaultNodeName,
      defaultAdvertisedUrl: fedDefaultAdvertisedUrl,
      normalizeRemoteIp: fedNormalizeRemoteIp,
      buildSocketFallbackUrl: fedBuildSocketFallbackUrl,
    } = await import(pathToFileURL(CORE_FEDERATION_MJS).href);
    assert.equal(fedDefaultNodeName('host.corp.internal'), 'host', 'defaultNodeName must take first DNS label');
    assert.equal(fedDefaultNodeName('workstation.local'), 'workstation');
    assert.equal(
      fedDefaultAdvertisedUrl({ hostname: 'host.corp.internal', port: 4189, platform: 'darwin', envUrl: '' }),
      'http://host.local:4189',
      'FQDN host.corp.internal must normalize to http://host.local:4189 (never .internal.local)'
    );
    assert.equal(
      fedDefaultAdvertisedUrl({ hostname: 'host.corp.internal', port: 4189, platform: 'linux', envUrl: '' }),
      'http://host.local:4189'
    );
    assert.equal(
      fedDefaultAdvertisedUrl({ hostname: 'host.corp.internal', port: 4189, envUrl: 'http://100.64.0.10:4189/' }),
      'http://100.64.0.10:4189',
      'Explicit PERSONAL_HUB_FEDERATION_URL must override default advertised URL'
    );
    assert.equal(fedNormalizeRemoteIp('::ffff:10.0.0.5'), '10.0.0.5');
    assert.equal(fedBuildSocketFallbackUrl('::ffff:10.0.0.5', 4189), 'http://10.0.0.5:4189');
    assert.equal(fedBuildSocketFallbackUrl('fe80::1%en0', 4189), 'http://[fe80::1]:4189');

    const prevFedEnabled = process.env.PERSONAL_HUB_FEDERATION_ENABLED;
    const prevFedPort = process.env.PERSONAL_HUB_FEDERATION_PORT;
    const prevFedHost = process.env.PERSONAL_HUB_FEDERATION_HOST;
    const prevFedName = process.env.PERSONAL_HUB_FEDERATION_NAME;
    const prevFedDisc = process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
    process.env.PERSONAL_HUB_FEDERATION_ENABLED = '1';
    process.env.PERSONAL_HUB_FEDERATION_PORT = '0';
    process.env.PERSONAL_HUB_FEDERATION_HOST = '127.0.0.1';
    process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = '0';

    const dirA = join(tmpDir, 'fed-hub-a');
    const dirB = join(tmpDir, 'fed-hub-b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const msgsA = [];
    const msgsB = [];
    const makeRecAdapter = (bucket) => ({
      name: 'recording',
      async sendMessage(conversationId, body, opts = {}) {
        bucket.push({ conversationId, body, opts, at: Date.now() });
        return { ok: true, adapter: 'recording', conversationId };
      },
      async spawnSession(prompt, opts = {}) {
        const sid = randomUUID();
        bucket.push({ spawned: true, conversationId: sid, body: prompt, opts, at: Date.now() });
        return { ok: true, adapter: 'recording', sessionId: sid, conversationId: sid };
      },
      async getSessionMetadata() {
        return { ok: true, adapter: 'recording', metadata: {} };
      },
    });

    // Pre-initialize distinct nodeNames via `peer init` CLI before booting hub-a and hub-b
    execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'hub-a', '--port', '0', '--host', '127.0.0.1', '--data-dir', dirA, '--json']);
    execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'hub-b', '--port', '0', '--host', '127.0.0.1', '--data-dir', dirB, '--json']);
    delete process.env.PERSONAL_HUB_FEDERATION_NAME;

    const hubA = createHub({ dataDir: dirA, adapter: makeRecAdapter(msgsA) });
    const startA = await hubA.startFederation();
    assert.equal(startA.ok, true, `hub-a federation failed to bind: ${startA.error}`);
    const urlA = `http://127.0.0.1:${startA.port}`;

    const hubB = createHub({ dataDir: dirB, adapter: makeRecAdapter(msgsB) });
    const startB = await hubB.startFederation();
    assert.equal(startB.ok, true, `hub-b federation failed to bind: ${startB.error}`);
    const urlB = `http://127.0.0.1:${startB.port}`;

    let fedMcpA = null;
    try {
      const pairInfoA = hubA.ops.getPairInfo();
      const pairInfoB = hubB.ops.getPairInfo();
      assert.ok(pairInfoA.token && pairInfoA.token.length === 64, 'Auto-generated 256-bit hex token expected on hub-a');
      assert.ok(pairInfoB.token && pairInfoB.token.length === 64, 'Auto-generated 256-bit hex token expected on hub-b');
      assert.notEqual(pairInfoA.token, pairInfoB.token, 'Each hub must generate a distinct 256-bit token');

      // 1. Strict Auth (401) & Route Isolation (404 on non-federation routes)
      const unauthInfo = await fetch(`${urlA}/api/federation/info`);
      assert.equal(unauthInfo.status, 401, 'Missing Bearer token must return 401');
      const wrongAuthAgents = await fetch(`${urlA}/api/federation/agents`, {
        headers: { Authorization: 'Bearer wrong-token-0000' },
      });
      assert.equal(wrongAuthAgents.status, 401, 'Invalid Bearer token must return 401');
      const rpcOnFed = await fetch(`${urlA}/rpc`, { method: 'POST', headers: { Authorization: `Bearer ${pairInfoA.token}`, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(rpcOnFed.status, 404, '/rpc must return 404 on federation listener');
      const schedOnFed = await fetch(`${urlA}/api/schedules`, { headers: { Authorization: `Bearer ${pairInfoA.token}` } });
      assert.equal(schedOnFed.status, 404, '/api/schedules must return 404 on federation listener');

      // 2. Token Masking: raw token must NEVER appear in getState(), status(), peers(list/status), or logs
      const stateStrA = JSON.stringify(hubA.ops.getState());
      assert.ok(!stateStrA.includes(pairInfoA.token), 'Raw federation token must never appear in getState()');
      const peerStatusA = await hubA.ops.peers({ op: 'status' });
      assert.ok(!JSON.stringify(peerStatusA).includes(pairInfoA.token), 'Raw federation token must never appear in peers(status)');

      // 3. TV-Style 6-Digit PIN Mutual Pairing (closed -> 403, wrong PIN + 5-attempt lockout -> 401 then 403, valid PIN -> mutual exchange + replay 403)
      const closedPair = await fetch(`${urlA}/api/federation/pair-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '000000', name: 'hub-b', url: urlB, token: pairInfoB.token }),
      });
      assert.equal(closedPair.status, 403, 'PIN pairing must return 403 when pairing window is closed');

      const opened1 = hubA.ops.openPairing({ ttlMs: 60000 });
      assert.equal(opened1.ok, true);
      assert.match(opened1.pin, /^\d{6}$/);
      assert.ok(!JSON.stringify(hubA.ops.getState()).includes(opened1.pin), 'Active pairing PIN must never appear in getState()');

      const badPin = opened1.pin === '000000' ? '999999' : '000000';
      for (let attempt = 1; attempt <= 5; attempt++) {
        const wrongRes = await fetch(`${urlA}/api/federation/pair-pin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: badPin, name: 'hub-b', url: urlB, token: pairInfoB.token }),
        });
        assert.equal(wrongRes.status, 401, `Wrong PIN attempt ${attempt} must return 401`);
      }
      // 6th attempt even with real PIN must fail with 403 because window burned after 5 wrong guesses
      const lockedRes = await fetch(`${urlA}/api/federation/pair-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: opened1.pin, name: 'hub-b', url: urlB, token: pairInfoB.token }),
      });
      assert.equal(lockedRes.status, 403, 'Pairing window must lock & burn after 5 failed PIN attempts');

      // Register hub.* subscribers on BOTH hubs before PIN pairing so we verify hub.peer.paired wakes both sides
      const subHubAConv = randomUUID();
      const subHubBConv = randomUUID();
      hubA.ops.registerAgent({ name: 'cos-a', conversationId: subHubAConv, agentType: 'chief-of-staff', subscriptions: ['hub.*'], status: 'online' });
      hubB.ops.registerAgent({ name: 'cos-b', conversationId: subHubBConv, agentType: 'chief-of-staff', subscriptions: ['hub.*'], status: 'online' });

      // Re-open pairing window on hub-a -> hub-b joins with the 6-digit PIN (mutual exchange in 1 request!)
      // Deliberately pass unresolvable advertised hostnames + fallbackUrl to verify BOTH join fallback
      // AND hub-a's inbound TCP socket-IP fallback on /api/federation/pair-pin!
      const opened2 = hubA.ops.openPairing({ ttlMs: 60000 });
      const joinRes = await hubB.ops.joinPeer({
        url: `http://unresolvable-target.invalid:${startA.port}`,
        fallbackUrl: urlA,
        pin: opened2.pinFormatted,
        selfUrl: `http://unresolvable-joiner.corp.internal:${startB.port}`,
      });
      assert.equal(joinRes.ok, true, `joinPeer with fallback failed: ${joinRes.error}`);
      assert.equal(joinRes.paired, true);
      assert.equal(joinRes.peer.url, urlA, 'joinPeer must fall back to reachable fallbackUrl when advertised URL is unresolvable');
      assert.ok(!JSON.stringify(joinRes).includes(pairInfoA.token), 'joinPeer response must mask peer token');
      const hubAPeerAfterFallback = (await hubA.ops.peers({ op: 'list' })).peers[0];
      assert.equal(
        hubAPeerAfterFallback.url,
        urlB,
        'pair-pin host must automatically fall back from unresolvable advertised URL to live TCP socket IP'
      );

      // Wait briefly for non-blocking hub.peer.paired events to wake cos-a (pin-host) and cos-b (pin-join)
      for (let i = 0; i < 40 && !(msgsA.some((m) => m.conversationId === subHubAConv) && msgsB.some((m) => m.conversationId === subHubBConv)); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const pairedEventA = msgsA.find((m) => m.conversationId === subHubAConv && m.body.includes('Topic: hub.peer.paired'));
      const pairedEventB = msgsB.find((m) => m.conversationId === subHubBConv && m.body.includes('Topic: hub.peer.paired'));
      assert.ok(pairedEventA && pairedEventA.body.includes('"method": "pin-host"'), 'hub.peer.paired (pin-host) must wake hub.* subscriber on hub-a');
      assert.ok(pairedEventB && pairedEventB.body.includes('"method": "pin-join"'), 'hub.peer.paired (pin-join) must wake hub.* subscriber on hub-b');
      assert.ok(!pairedEventA.body.includes(pairInfoA.token) && !pairedEventA.body.includes(pairInfoB.token) && !pairedEventA.body.includes(opened2.pin), 'hub.peer.paired on hub-a must never leak tokens or PIN');
      assert.ok(!pairedEventB.body.includes(pairInfoA.token) && !pairedEventB.body.includes(pairInfoB.token) && !pairedEventB.body.includes(opened2.pin), 'hub.peer.paired on hub-b must never leak tokens or PIN');
      msgsA.length = 0;
      msgsB.length = 0;

      // Replay with same PIN must immediately return 403 (single-use burned!)
      const replayRes = await fetch(`${urlA}/api/federation/pair-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: opened2.pin, name: 'hub-b', url: urlB, token: pairInfoB.token }),
      });
      assert.equal(replayRes.status, 403, 'Used PIN must be burned immediately (replay returns 403)');

      // Both hubs now have each other saved in peers!
      const listA = await hubA.ops.peers({ op: 'list' });
      const listB = await hubB.ops.peers({ op: 'list' });
      assert.equal(listA.peers.length, 1);
      assert.equal(listB.peers.length, 1);
      const peerNameOnA = listA.peers[0].name;
      const peerNameOnB = listB.peers[0].name;
      assert.ok(!JSON.stringify(listA).includes(pairInfoB.token), 'hub-a peer list must mask hub-b token');
      assert.ok(!JSON.stringify(listB).includes(pairInfoA.token), 'hub-b peer list must mask hub-a token');

      // 4. Register agents on hub-a and hub-b
      const chiefAConv = randomUUID();
      const localPeerAConv = randomUUID();
      const workerBConv = randomUUID();
      hubA.ops.registerAgent({ name: 'chief', conversationId: chiefAConv, agentType: 'chief-of-staff', role: 'Coordinator A', status: 'online' });
      hubA.ops.registerAgent({ name: 'local-peer', conversationId: localPeerAConv, agentType: 'worker', role: 'Local Peer A', status: 'online' });
      hubB.ops.registerAgent({ name: 'worker', conversationId: workerBConv, agentType: 'worker', role: 'Remote Worker B', capabilities: ['gpu-render'], status: 'online' });

      // 5. Cross-hub discoverAgents (default includes peers when paired, includePeers: false skips peers, offline peer yields peerErrors without failing)
      await hubA.ops.peers({ op: 'add', name: 'hub-offline', url: 'http://127.0.0.1:1', token: 'deadbeef0000111122223333', ping: false });
      const discWithPeers = await hubA.ops.discoverAgents({ includePeers: true });
      assert.equal(discWithPeers.ok, true);
      const remoteWorker = discWithPeers.agents.find((a) => a.name === `${peerNameOnA}:worker`);
      assert.ok(remoteWorker && remoteWorker.remote === true && remoteWorker.agentName === 'worker', 'Remote agent must appear as <peer>:<agent> with remote: true');
      assert.ok(discWithPeers.peerErrors?.some((e) => e.peer === 'hub-offline'), 'Offline peer must be reported gracefully in peerErrors');

      const discLocalOnly = hubA.ops.discoverAgents({ includePeers: false });
      assert.ok(!discLocalOnly.agents.some((a) => a.remote), 'includePeers: false must return local agents only');
      await hubA.ops.peers({ op: 'remove', name: 'hub-offline' });

      // 6. Full bidirectional sendToAgent round-trip preserving threadId & Inbox records on both hubs
      const sharedThread = `fed-thread-${randomUUID().slice(0, 8)}`;
      const sendAtoB = await hubA.ops.sendToAgent({
        target: `${peerNameOnA}:worker`,
        from: 'chief',
        title: 'Cross-hub task',
        message: 'Run remote job 42.',
        kind: 'delegation',
        threadId: sharedThread,
      });
      assert.equal(sendAtoB.ok, true, `hub-a -> hub-b send failed: ${sendAtoB.error}`);
      assert.equal(sendAtoB.remote, true);
      assert.equal(sendAtoB.threadId, sharedThread);
      const workerBMsg = msgsB.filter((m) => m.conversationId === workerBConv);
      assert.equal(workerBMsg.length, 1);
      assert.match(workerBMsg[0].body, /Run remote job 42\./);
      assert.match(workerBMsg[0].body, new RegExp(`Thread: ${sharedThread}`));

      // Reply straight back from hub-b:worker -> hub-a:chief preserving threadId
      const sendBtoA = await hubB.ops.sendToAgent({
        target: `${peerNameOnB}:chief`,
        from: 'worker',
        title: 'Re: Cross-hub task',
        message: 'Job 42 completed.',
        kind: 'report',
        threadId: sharedThread,
      });
      assert.equal(sendBtoA.ok, true, `hub-b -> hub-a reply failed: ${sendBtoA.error}`);
      const chiefAMsg = msgsA.filter((m) => m.conversationId === chiefAConv);
      assert.equal(chiefAMsg.length, 1);
      assert.match(chiefAMsg[0].body, /Job 42 completed\./);

      // Verify Inbox logs on both hubs carry the shared threadId
      assert.ok(hubA.ops.inbox({ threadId: sharedThread }).items.length >= 2, 'hub-a inbox must log both outbound and inbound federated messages');
      assert.ok(hubB.ops.inbox({ threadId: sharedThread }).items.length >= 2, 'hub-b inbox must log both inbound and outbound federated messages');

      // 7. Mixed local + remote multicast in one call
      const multiFed = await hubA.ops.sendToAgent({
        targets: ['local-peer', `${peerNameOnA}:worker`],
        from: 'chief',
        title: 'Fleet broadcast',
        message: 'Sync check across local and remote nodes.',
      });
      assert.equal(multiFed.ok, true);
      assert.equal(multiFed.sent, 2);
      assert.equal(multiFed.failed, 0);
      assert.ok(msgsA.some((m) => m.conversationId === localPeerAConv && m.body.includes('Sync check')));
      assert.ok(msgsB.some((m) => m.conversationId === workerBConv && m.body.includes('Sync check')));

      // 8. CLI (`personal-hub peer list|ping|add|remove|show-pair`) & MCP (`hub_peers`) against live hub-a
      await hubA.startIpcServer();
      fedMcpA = createMcpClient({}, dirA, MCP_MJS);
      await fedMcpA.request('initialize', { protocolVersion: '2024-11-05' });
      const mcpPeersStatus = await fedMcpA.callTool('hub_peers', { op: 'status' });
      assert.equal(mcpPeersStatus.data.ok, true);
      assert.equal(mcpPeersStatus.data.federation.listening, true);
      assert.ok(!JSON.stringify(mcpPeersStatus.data).includes(pairInfoA.token), 'hub_peers MCP must never expose raw local token');
      assert.ok(!JSON.stringify(mcpPeersStatus.data).includes(pairInfoB.token), 'hub_peers MCP must never expose raw peer token');
      const mcpPeersPing = await fedMcpA.callTool('hub_peers', { op: 'ping' });
      assert.equal(mcpPeersPing.data.ok, true);
      assert.equal(mcpPeersPing.data.results[0].ok, true);

      const runCliAsync = (cliArgs) =>
        new Promise((resolvePromise, rejectPromise) => {
          const child = spawn(process.execPath, cliArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (c) => { stdout += c.toString(); });
          child.stderr.on('data', (c) => { stderr += c.toString(); });
          child.on('error', rejectPromise);
          child.on('exit', (code) => {
            if (code !== 0) rejectPromise(new Error(`CLI exited ${code}: ${stderr || stdout}`));
            else resolvePromise(stdout);
          });
        });

      const cliPeerList = JSON.parse(
        await runCliAsync([DAEMON_MJS, 'peer', 'list', '--data-dir', dirA, '--json'])
      );
      assert.equal(cliPeerList.ok, true);
      assert.equal(cliPeerList.peers.length, 1);

      const cliPeerPing = JSON.parse(
        await runCliAsync([DAEMON_MJS, 'peer', 'ping', '--data-dir', dirA, '--json'])
      );
      assert.equal(cliPeerPing.ok, true);
      assert.equal(cliPeerPing.results[0].ok, true);

      const cliPeerAdd = JSON.parse(
        await runCliAsync([DAEMON_MJS, 'peer', 'add', 'manual-peer', '--url', urlB, '--token', pairInfoB.token, '--data-dir', dirA, '--json'])
      );
      assert.equal(cliPeerAdd.ok, true);
      assert.equal(cliPeerAdd.ping.ok, true);

      const cliPeerRemove = JSON.parse(
        await runCliAsync([DAEMON_MJS, 'peer', 'remove', 'manual-peer', '--data-dir', dirA, '--json'])
      );
      assert.equal(cliPeerRemove.ok, true);
      assert.equal(cliPeerRemove.removed, 'manual-peer');

      // Verify manual hub.peer.paired + hub.peer.removed woke hub.* subscriber on hub-a
      for (let i = 0; i < 40 && !msgsA.some((m) => m.conversationId === subHubAConv && m.body.includes('Topic: hub.peer.removed') && m.body.includes('manual-peer')); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const manualPairedEv = msgsA.find((m) => m.conversationId === subHubAConv && m.body.includes('Topic: hub.peer.paired') && m.body.includes('manual-peer'));
      const removedEv = msgsA.find((m) => m.conversationId === subHubAConv && m.body.includes('Topic: hub.peer.removed') && m.body.includes('manual-peer'));
      assert.ok(manualPairedEv && manualPairedEv.body.includes('"method": "manual"'), 'Manual peer add must emit hub.peer.paired (method: manual)');
      assert.ok(!manualPairedEv.body.includes(pairInfoB.token), 'Manual hub.peer.paired event must never leak peer token');
      assert.ok(removedEv && removedEv.body.includes('"peerName": "manual-peer"'), 'Peer remove must emit hub.peer.removed');

      // 9. Streaming Federation File Transfer (20 MB binary stream + SHA-256 + agent wake + rejection checks + CLI)
      const bigFilePath = join(tmpDir, 'payload-20mb.bin');
      const expectedBigBytes = 20 * 1024 * 1024;
      const bigHash = createHash('sha256');
      await new Promise((resolvePromise, rejectPromise) => {
        const ws = createWriteStream(bigFilePath);
        ws.on('error', rejectPromise);
        ws.on('finish', resolvePromise);
        const chunk1Mb = randomBytes(1024 * 1024);
        for (let i = 0; i < 20; i++) {
          // Vary first byte slightly per chunk so chunks aren't identical
          const copy = Buffer.from(chunk1Mb);
          copy[0] = (copy[0] + i) & 0xff;
          bigHash.update(copy);
          ws.write(copy);
        }
        ws.end();
      });
      const expectedBigSha = bigHash.digest('hex');

      // 9a. 20 MB streaming transfer via hub_send_file MCP tool -> wakes hub-b:worker
      const msgsBBeforeFile = msgsB.length;
      const fileThread = `file-thread-${randomUUID().slice(0, 8)}`;
      const mcpSendFileRes = await fedMcpA.callTool('hub_send_file', {
        peer: peerNameOnA,
        sourcePath: bigFilePath,
        filename: 'weights-20mb.bin',
        targetAgent: 'worker',
        threadId: fileThread,
        title: 'Model artifact transfer',
        message: 'Verify checksum and load weights.',
        from: 'chief',
      });
      assert.equal(mcpSendFileRes.data.ok, true, `20 MB hub_send_file failed: ${mcpSendFileRes.data.error}`);
      assert.equal(mcpSendFileRes.data.bytes, expectedBigBytes);
      assert.equal(mcpSendFileRes.data.sha256, expectedBigSha);
      assert.equal(mcpSendFileRes.data.delivered, true);
      assert.ok(mcpSendFileRes.data.remotePath && existsSync(mcpSendFileRes.data.remotePath), 'Received 20 MB file must exist on remote hub');
      assert.ok(!existsSync(`${mcpSendFileRes.data.remotePath}.part`), 'Atomic rename must leave no .part file behind');
      assert.equal(statSync(mcpSendFileRes.data.remotePath).size, expectedBigBytes, 'Received file byte size must match 20 MB exactly');
      const actualRecvSha = createHash('sha256').update(readFileSync(mcpSendFileRes.data.remotePath)).digest('hex');
      assert.equal(actualRecvSha, expectedBigSha, 'Received 20 MB file SHA-256 must match source exactly');
      if (process.platform !== 'win32') {
        assert.equal(statSync(mcpSendFileRes.data.remotePath).mode & 0o777, 0o600, 'Received file must be 0600');
      }

      // Verify receiving agent wake notification contains verified path & SHA-256
      const workerFileWake = msgsB.slice(msgsBBeforeFile).find((m) => m.conversationId === workerBConv && m.body.includes('[Personal Hub File Transfer]'));
      assert.ok(workerFileWake, 'Receiving agent must be woken on file arrival');
      assert.ok(workerFileWake.body.includes(mcpSendFileRes.data.remotePath), 'Wake message must include verified local path');
      assert.ok(workerFileWake.body.includes(expectedBigSha), 'Wake message must include verified SHA-256');
      assert.ok(workerFileWake.body.includes(mcpSendFileRes.data.transferId), 'Wake message must include transferId');

      // Verify SQLite transfer audit records on both hubs
      const transfersA = hubA.ops.listTransfers({ limit: 10 });
      const transfersB = hubB.ops.listTransfers({ limit: 10 });
      assert.ok(transfersA.transfers.some((t) => t.id === mcpSendFileRes.data.transferId && t.direction === 'outgoing' && t.bytes === expectedBigBytes));
      assert.ok(transfersB.transfers.some((t) => t.id === mcpSendFileRes.data.transferId && t.direction === 'incoming' && t.bytes === expectedBigBytes));

      // 9b. Rejection tests: 401 bad Bearer token
      const unauthFileRes = await fetch(`${urlB}/api/federation/files/receive`, {
        method: 'POST',
        headers: { Authorization: 'Bearer invalid-token', 'X-Hub-Filename': 'test.bin' },
        body: Buffer.from('hello'),
      });
      assert.equal(unauthFileRes.status, 401, 'File receive with bad Bearer token must return 401');

      // 9c. Rejection test: corrupted/mismatched SHA-256 -> 422 + .part cleaned up
      const badShaId = `bad-sha-${randomUUID().slice(0, 8)}`;
      const badShaRes = await fetch(`${urlB}/api/federation/files/receive`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${pairInfoB.token}`,
          'X-Hub-Transfer-Id': badShaId,
          'X-Hub-Filename': 'corrupt.bin',
          'X-Hub-Sha256': '0'.repeat(64),
          'X-Hub-Size': '5',
        },
        body: Buffer.from('hello'),
      });
      assert.equal(badShaRes.status, 422, 'Mismatched SHA-256 must return 422');
      assert.ok(!existsSync(join(dirB, 'transfers', 'incoming', badShaId)), 'Corrupted transfer .part and folder must be cleaned up');

      // 9d. Safety test: path-traversal filename (../../etc/passwd) sanitized safely inside transfers/incoming/<id>/
      const travId = `trav-${randomUUID().slice(0, 8)}`;
      const travBody = Buffer.from('safe-payload');
      const travSha = createHash('sha256').update(travBody).digest('hex');
      const travRes = await fetch(`${urlB}/api/federation/files/receive`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${pairInfoB.token}`,
          'X-Hub-Transfer-Id': travId,
          'X-Hub-Filename': encodeURIComponent('../../etc/passwd'),
          'X-Hub-Sha256': travSha,
          'X-Hub-Size': String(travBody.length),
        },
        body: travBody,
      });
      assert.equal(travRes.status, 200);
      const travJson = await travRes.json();
      assert.equal(travJson.filename, 'passwd', 'Traversal filename must be sanitized to basename');
      assert.equal(travJson.path, join(dirB, 'transfers', 'incoming', travId, 'passwd'), 'Sanitized file must stay strictly inside transfers/incoming/<id>/');
      assert.ok(existsSync(travJson.path));

      // 9e. Rejection test: oversized file (> PERSONAL_HUB_MAX_TRANSFER_BYTES) -> 413
      const prevMaxTransfer = process.env.PERSONAL_HUB_MAX_TRANSFER_BYTES;
      process.env.PERSONAL_HUB_MAX_TRANSFER_BYTES = '1024';
      try {
        const oversizeRes = await fetch(`${urlB}/api/federation/files/receive`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${pairInfoB.token}`,
            'X-Hub-Filename': 'too-big.bin',
            'X-Hub-Size': '4096',
          },
          body: randomBytes(4096),
        });
        assert.equal(oversizeRes.status, 413, 'Oversized transfer must return 413');
      } finally {
        if (prevMaxTransfer === undefined) delete process.env.PERSONAL_HUB_MAX_TRANSFER_BYTES;
        else process.env.PERSONAL_HUB_MAX_TRANSFER_BYTES = prevMaxTransfer;
      }

      // 9f. CLI test: personal-hub peer send-file + personal-hub peer transfers
      const smallCliFile = join(tmpDir, 'cli-sample.txt');
      writeFileSync(smallCliFile, 'streamed-via-cli-peer-send-file\n');
      const cliSendFile = JSON.parse(
        await runCliAsync([
          DAEMON_MJS, 'peer', 'send-file', peerNameOnA, smallCliFile,
          '--to', 'worker', '--title', 'CLI Transfer', '--data-dir', dirA, '--json',
        ])
      );
      assert.equal(cliSendFile.ok, true, `CLI peer send-file failed: ${cliSendFile.error}`);
      assert.equal(cliSendFile.delivered, true);
      const cliTransfers = JSON.parse(
        await runCliAsync([DAEMON_MJS, 'peer', 'transfers', '--data-dir', dirA, '--json'])
      );
      assert.equal(cliTransfers.ok, true);
      assert.ok(cliTransfers.transfers.length >= 2, 'peer transfers CLI must list recent recorded transfers');

      // 10. Federation storm hardening: 15s peer discovery TTL cache + in-flight coalescing + fresh/ping bypass + separated rate-limit buckets
      // 10a. Cache + coalescing + fresh:true + peer ping invalidation
      await hubA.ops.peers({ op: 'ping', name: peerNameOnA });
      const hitsBeforeBurst = hubB.getFederationStats().agentsRequests;

      // 10 concurrent local discoverAgents calls must coalesce into 1 HTTP request to hub-b
      const concurrentBurst = await Promise.all(
        Array.from({ length: 10 }, () => hubA.ops.discoverAgents({ compact: true }))
      );
      for (const r of concurrentBurst) {
        assert.equal(r.ok, true);
        assert.ok(r.agents.some((a) => a.name === `${peerNameOnA}:worker`), 'Concurrent burst must include remote worker');
      }
      assert.equal(
        hubB.getFederationStats().agentsRequests,
        hitsBeforeBurst + 1,
        '10 concurrent discoverAgents calls must coalesce into 1 remote /api/federation/agents request'
      );

      // 10 subsequent sequential calls within TTL must hit the cache (0 additional remote requests)
      for (let i = 0; i < 10; i++) {
        const cachedDisc = await hubA.ops.discoverAgents({ compact: true });
        assert.equal(cachedDisc.ok, true);
        assert.ok(cachedDisc.agents.some((a) => a.name === `${peerNameOnA}:worker`));
      }
      assert.equal(
        hubB.getFederationStats().agentsRequests,
        hitsBeforeBurst + 1,
        'Repeated discoverAgents calls within TTL must be served from per-peer cache'
      );

      // Register a new agent on hub-b: cached call stays cached, fresh: true bypasses cache immediately
      hubB.ops.registerAgent({
        name: 'fresh-worker',
        conversationId: randomUUID(),
        agentType: 'worker',
        role: 'Fresh Worker',
        status: 'online',
      });
      const stillCached = await hubA.ops.discoverAgents({ compact: true });
      assert.ok(!stillCached.agents.some((a) => a.name === `${peerNameOnA}:fresh-worker`), 'Cached discovery should not refetch before TTL expires');
      assert.equal(hubB.getFederationStats().agentsRequests, hitsBeforeBurst + 1);

      const freshDisc = await hubA.ops.discoverAgents({ compact: true, fresh: true });
      assert.ok(freshDisc.agents.some((a) => a.name === `${peerNameOnA}:fresh-worker`), 'fresh: true must bypass peer discovery cache');
      assert.equal(hubB.getFederationStats().agentsRequests, hitsBeforeBurst + 2);

      // peer ping must invalidate the peer discovery cache so subsequent discoverAgents fetches fresh data
      hubB.ops.registerAgent({
        name: 'ping-worker',
        conversationId: randomUUID(),
        agentType: 'worker',
        role: 'Ping Worker',
        status: 'online',
      });
      const pingReset = await hubA.ops.peers({ op: 'ping', name: peerNameOnA });
      assert.equal(pingReset.ok, true);
      const afterPingDisc = await hubA.ops.discoverAgents({ compact: true });
      assert.ok(afterPingDisc.agents.some((a) => a.name === `${peerNameOnA}:ping-worker`), 'peer ping must invalidate peer discovery cache');
      assert.equal(hubB.getFederationStats().agentsRequests, hitsBeforeBurst + 3);

      // 10b. Separated rate-limit buckets: strict unauth/failed-auth/PIN bucket vs generous isolated auth-read & auth-write buckets
      const dirRL = join(tmpDir, 'fed-hub-rl');
      mkdirSync(dirRL, { recursive: true });
      const rlMsgs = [];
      const hubRL = createHub({
        dataDir: dirRL,
        adapter: makeRecAdapter(rlMsgs),
        federationRateLimitMax: 4,
        federationAuthRateLimitMax: 10,
        federationRateLimitWindowMs: 60000,
      });
      try {
        process.env.PERSONAL_HUB_FEDERATION_NAME = 'hub-rl';
        const startRL = await hubRL.startFederation();
        assert.equal(startRL.ok, true);
        const portRL = startRL.port;
        const urlRL = `http://127.0.0.1:${portRL}`;
        const tokenRL = hubRL.ops.getPairInfo().token;
        const rlWorkerConv = randomUUID();
        hubRL.ops.registerAgent({
          name: 'urgent-worker',
          conversationId: rlWorkerConv,
          agentType: 'worker',
          role: 'Urgent Worker',
          status: 'online',
        });

        // Exhaust strict unauth bucket (4 failed auth -> 401, 5th -> 429, pair-pin -> 429)
        for (let i = 0; i < 4; i++) {
          const badRes = await fetch(`${urlRL}/api/federation/agents`, {
            headers: { Authorization: 'Bearer wrong-token' },
          });
          assert.equal(badRes.status, 401, `Bad auth attempt ${i + 1} should return 401`);
        }
        const fifthBad = await fetch(`${urlRL}/api/federation/agents`, {
          headers: { Authorization: 'Bearer wrong-token' },
        });
        assert.equal(fifthBad.status, 429, 'Unauthenticated/failed-auth bucket must enforce strict 429 cap');
        assert.ok(fifthBad.headers.get('retry-after'), '429 response must include Retry-After header');

        const rlPairPin = await fetch(`${urlRL}/api/federation/pair-pin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: '000000', name: 'x', url: 'http://127.0.0.1:4189', token: 'a'.repeat(32) }),
        });
        assert.equal(rlPairPin.status, 429, 'PIN pairing route must share strict unauth bucket');

        // Valid Bearer-authenticated reads from the SAME IP must still succeed up to generous auth bucket (10)
        for (let i = 0; i < 10; i++) {
          const okRead = await fetch(`${urlRL}/api/federation/agents`, {
            headers: { Authorization: `Bearer ${tokenRL}` },
          });
          assert.equal(okRead.status, 200, `Authenticated read ${i + 1}/10 must not be blocked by exhausted unauth bucket`);
        }
        const eleventhRead = await fetch(`${urlRL}/api/federation/agents`, {
          headers: { Authorization: `Bearer ${tokenRL}` },
        });
        assert.equal(eleventhRead.status, 429, 'Authenticated read bucket must enforce its own cap after limit');

        // Urgent Bearer-authenticated deliver (auth-write) must STILL succeed even after auth-read AND unauth buckets are exhausted
        const urgentDeliver = await fetch(`${urlRL}/api/federation/deliver`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenRL}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            targetAgent: 'urgent-worker',
            from: 'hub-a:chief',
            fromNode: 'hub-a',
            kind: 'delegation',
            title: 'Urgent delivery during discovery storm',
            message: 'Must never be starved by discovery traffic.',
          }),
        });
        assert.equal(urgentDeliver.status, 200, 'Authenticated message delivery must never be starved by discovery rate limit');
        const urgentDeliverJson = await urgentDeliver.json();
        assert.equal(urgentDeliverJson.ok, true);
        assert.equal(urgentDeliverJson.delivered, true);
        assert.ok(rlMsgs.some((m) => m.conversationId === rlWorkerConv && m.body.includes('Urgent delivery during discovery storm')));

        const rlStats = hubRL.getFederationStats();
        assert.ok(rlStats.rateLimitedUnauth >= 2);
        assert.ok(rlStats.rateLimitedAuthRead >= 1);
        assert.equal(rlStats.deliverRequests, 1);
      } finally {
        try { hubRL.stop({ flush: false }); } catch {}
      }

      console.log('[test-isolated] Two-hub federation, storm hardening & streaming file transfer verified (401 auth, 404 isolation, token masking, 6-digit PIN mutual pairing + lockout + replay, hub.peer.paired/removed, cross-hub discovery + 15s TTL cache + in-flight coalescing + fresh/ping bypass, separated unauth vs auth-read/auth-write rate buckets, bidirectional round-trip, mixed multicast, 20 MB streaming SHA-256 transfer + 422/413/traversal rejections, peer CLI & hub_peers/hub_send_file MCP).');
    } finally {
      if (fedMcpA) await fedMcpA.close().catch(() => {});
      try { hubA.stop({ flush: false }); } catch {}
      try { hubB.stop({ flush: false }); } catch {}
      if (prevFedEnabled === undefined) delete process.env.PERSONAL_HUB_FEDERATION_ENABLED;
      else process.env.PERSONAL_HUB_FEDERATION_ENABLED = prevFedEnabled;
      if (prevFedPort === undefined) delete process.env.PERSONAL_HUB_FEDERATION_PORT;
      else process.env.PERSONAL_HUB_FEDERATION_PORT = prevFedPort;
      if (prevFedHost === undefined) delete process.env.PERSONAL_HUB_FEDERATION_HOST;
      else process.env.PERSONAL_HUB_FEDERATION_HOST = prevFedHost;
      if (prevFedName === undefined) delete process.env.PERSONAL_HUB_FEDERATION_NAME;
      else process.env.PERSONAL_HUB_FEDERATION_NAME = prevFedName;
      if (prevFedDisc === undefined) delete process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
      else process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = prevFedDisc;
    }
  }

  // 22. Weekly audit hardening: projectId fallback inference + startup backfill, O(N) directReports, and UI visibility pause
  {
    const dirProj = join(tmpDir, 'audit-project-infer');
    mkdirSync(dirProj, { recursive: true });

    // Seed SQLite directly with legacy pre-fix state (one agent has projectId, sibling in same workspace has empty projectId)
    const seedStore = createStore({ dataDir: dirProj });
    const seedNow = Date.now();
    seedStore.upsertAgent({
      name: 'ws-startup-seed',
      displayName: 'ws-startup-seed',
      conversationId: randomUUID(),
      agentType: 'lead',
      reportsTo: '',
      runtime: '',
      homeDir: '',
      capabilities: [],
      projectId: 'proj-startup-1',
      discoverable: true,
      generation: 1,
      previousConversationId: '',
      handoffHistory: [],
      stretchStartedAt: seedNow,
      role: 'Lead',
      description: '',
      tags: [],
      subscriptions: [],
      workspace: '/tmp/ws-startup/',
      status: 'online',
      ttlMinutes: 120,
      metadata: {},
      registeredAt: seedNow,
      lastHeartbeatAt: seedNow,
    });
    seedStore.upsertAgent({
      name: 'ws-startup-missing',
      displayName: 'ws-startup-missing',
      conversationId: randomUUID(),
      agentType: 'worker',
      reportsTo: 'ws-startup-seed',
      runtime: '',
      homeDir: '',
      capabilities: [],
      projectId: '',
      discoverable: true,
      generation: 1,
      previousConversationId: '',
      handoffHistory: [],
      stretchStartedAt: seedNow,
      role: 'Worker',
      description: '',
      tags: [],
      subscriptions: [],
      workspace: '/tmp/ws-startup',
      status: 'online',
      ttlMinutes: 120,
      metadata: {},
      registeredAt: seedNow,
      lastHeartbeatAt: seedNow,
    });
    seedStore.upsertAgent({
      name: 'ws-unrelated-missing',
      displayName: 'ws-unrelated-missing',
      conversationId: randomUUID(),
      agentType: 'worker',
      reportsTo: '',
      runtime: '',
      homeDir: '',
      capabilities: [],
      projectId: '',
      discoverable: true,
      generation: 1,
      previousConversationId: '',
      handoffHistory: [],
      stretchStartedAt: seedNow,
      role: 'Worker',
      description: '',
      tags: [],
      subscriptions: [],
      workspace: '/tmp/ws-other',
      status: 'online',
      ttlMinutes: 120,
      metadata: {},
      registeredAt: seedNow,
      lastHeartbeatAt: seedNow,
    });
    seedStore.close({ checkpoint: true });

    let getConvCalls = 0;
    const mockAgyAdapter = createAntigravityAdapter({
      lsAddress: '127.0.0.1:49999',
      csrfToken: 'test-csrf-token',
      fetchFn: async (url, init) => {
        getConvCalls += 1;
        assert.ok(String(url).endsWith('/product.v1.ConversationService/GetConversation'));
        assert.equal(init.headers['x-antigravity-csrf-token'], 'test-csrf-token');
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ metadata: { projectId: 'proj-from-ls-api' } });
          },
        };
      },
    });

    const hubAudit = createHub({ dataDir: dirProj, adapter: mockAgyAdapter });
    try {
      // 22a. Startup backfill populated ws-startup-missing from ws-startup-seed, left unrelated workspace empty
      const startupDisc = hubAudit.ops.discoverAgents({ projectId: 'proj-startup-1', includePeers: false });
      const startupNames = startupDisc.agents.map((a) => a.name).sort();
      assert.deepEqual(startupNames, ['ws-startup-missing', 'ws-startup-seed'], 'Startup backfill must populate missing projectId for matching normalized workspace');
      const unrelatedAgent = hubAudit.ops.discoverAgents({ query: 'ws-unrelated-missing', includePeers: false }).agents[0];
      assert.equal(unrelatedAgent.projectId, '', 'Startup backfill must not cross-contaminate unrelated workspaces');

      // 22b. registerAgent infers projectId synchronously from matching workspace peers
      const regInferred = hubAudit.ops.registerAgent({
        name: 'ws-new-worker',
        conversationId: randomUUID(),
        agentType: 'worker',
        workspace: '/tmp/ws-startup',
        status: 'online',
      });
      assert.equal(regInferred.ok, true);
      assert.equal(regInferred.agent.projectId, 'proj-startup-1', 'registerAgent must infer projectId from matching workspace');

      // 22c. Late registration with projectId backfills earlier workspace peer with empty projectId
      const regEarly = hubAudit.ops.registerAgent({
        name: 'ws-beta-early',
        agentType: 'worker',
        workspace: '/tmp/ws-beta',
        status: 'online',
      });
      assert.equal(regEarly.agent.projectId, '');
      const regLate = hubAudit.ops.registerAgent({
        name: 'ws-beta-late',
        agentType: 'lead',
        workspace: '/tmp/ws-beta/',
        projectId: 'proj-beta-2',
        status: 'online',
      });
      assert.equal(regLate.agent.projectId, 'proj-beta-2');
      const betaDisc = hubAudit.ops.discoverAgents({ projectId: 'proj-beta-2', includePeers: false });
      assert.deepEqual(betaDisc.agents.map((a) => a.name).sort(), ['ws-beta-early', 'ws-beta-late'], 'Registering with projectId must backfill earlier peers in same workspace');

      // 22d. Adapter getConversationProjectId non-blocking fallback populates projectId when workspace has no seed yet
      const lsConvId = randomUUID();
      hubAudit.ops.registerAgent({
        name: 'ws-gamma-peer',
        agentType: 'worker',
        workspace: '/tmp/ws-gamma',
        status: 'online',
      });
      hubAudit.ops.registerAgent({
        name: 'ws-gamma-ls',
        conversationId: lsConvId,
        agentType: 'lead',
        workspace: '/tmp/ws-gamma',
        status: 'online',
      });
      for (let i = 0; i < 40; i++) {
        const g = hubAudit.ops.discoverAgents({ projectId: 'proj-from-ls-api', includePeers: false });
        if (g.agents.length === 2) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(getConvCalls >= 1, 'Adapter getConversationProjectId must be called when workspace has no projectId yet');
      const gammaDisc = hubAudit.ops.discoverAgents({ projectId: 'proj-from-ls-api', includePeers: false });
      assert.deepEqual(gammaDisc.agents.map((a) => a.name).sort(), ['ws-gamma-ls', 'ws-gamma-peer'], 'Async adapter projectId resolution must update agent and backfill workspace peers');

      // 22e. O(N) directReports accuracy & speed on 200-agent hierarchy
      const chiefConv = randomUUID();
      hubAudit.ops.registerAgent({ name: 'scale-chief', conversationId: chiefConv, agentType: 'chief-of-staff', status: 'online' });
      const leadConvs = [];
      for (let i = 0; i < 10; i++) {
        const lc = randomUUID();
        leadConvs.push(lc);
        hubAudit.ops.registerAgent({
          name: `scale-lead-${i}`,
          conversationId: lc,
          agentType: 'lead',
          reportsTo: i % 2 === 0 ? '@scale-chief' : chiefConv,
          status: 'online',
        });
      }
      for (let i = 0; i < 189; i++) {
        const leadIdx = i % 10;
        hubAudit.ops.registerAgent({
          name: `scale-worker-${String(i).padStart(3, '0')}`,
          agentType: 'worker',
          reportsTo: i % 3 === 0 ? leadConvs[leadIdx] : `scale-lead-${leadIdx}`,
          status: 'online',
        });
      }
      const tScale0 = performance.now();
      const scaleDisc = hubAudit.ops.discoverAgents({ includePeers: false });
      const scaleMs = performance.now() - tScale0;
      const chiefRec = scaleDisc.agents.find((a) => a.name === 'scale-chief');
      assert.equal(chiefRec.directReports.length, 10, 'Chief must list all 10 direct-report leads');
      const lead0Rec = scaleDisc.agents.find((a) => a.name === 'scale-lead-0');
      assert.equal(lead0Rec.directReports.length, 19, 'Lead 0 must list 19 direct-report workers');
      assert.ok(scaleMs < 500, `O(N) discoverAgents across 200+ agents should stay fast (took ${scaleMs.toFixed(1)}ms)`);

      // 22f. UI visibility pause + cache-bust check
      const appJsSrc = readFileSync(join(ROOT, 'ui', 'app.js'), 'utf8');
      const indexHtmlSrc = readFileSync(join(ROOT, 'ui', 'index.html'), 'utf8');
      assert.match(appJsSrc, /addEventListener\(['"]visibilitychange['"]/, 'ui/app.js must pause/resume polling on visibilitychange');
      assert.match(appJsSrc, /document\.hidden/, 'ui/app.js must check document.hidden to pause polling');
      assert.match(appJsSrc, /clearInterval\(/, 'ui/app.js must clear poll interval when hidden');
      assert.match(indexHtmlSrc, /\/app\.js\?v=40/, 'ui/index.html must bump app.js cache-bust version');
      const stylesCssSrc = readFileSync(join(ROOT, 'ui', 'styles.css'), 'utf8');
      assert.match(stylesCssSrc, /\.card-row > :first-child\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-inline-size:\s*0;[\s\S]*?overflow-wrap:\s*anywhere;/, 'card-row left column must shrink and wrap long paths');
      assert.match(stylesCssSrc, /\.card-row > \.badge\s*\{[\s\S]*?flex:\s*0 0 auto;[\s\S]*?white-space:\s*nowrap;[\s\S]*?width:\s*max-content;/, 'card-row status pill must never shrink or overflow its border');

      console.log(`[test-isolated] Weekly audit fixes verified (projectId workspace inference + startup/peer/LS backfill, O(N) directReports across 200+ agents in ${scaleMs.toFixed(1)}ms, UI visibilitychange poll pause).`);
    } finally {
      try { hubAudit.stop({ flush: false }); } catch {}
    }
  }

  // 23. Auto-delete completed one-time schedules (default + deleteOnComplete:false + failure preservation + startup prune + UI completed badge)
  {
    const dirOnce = join(tmpDir, 'audit-once-autodelete');
    mkdirSync(dirOnce, { recursive: true });
    const prevRetryEnv = process.env.PERSONAL_HUB_RETRY_DELAYS_MS;
    process.env.PERSONAL_HUB_RETRY_DELAYS_MS = '10,10,10';

    // Seed SQLite directly to verify startup auto-prune behavior
    const onceSeedStore = createStore({ dataDir: dirOnce });
    const nowMs = Date.now();
    onceSeedStore.syncSchedulesBatch([
      {
        id: 'startup-prune-completed',
        name: 'Startup Prune Completed Once',
        enabled: false,
        triggerType: 'once',
        cron: '',
        timezone: 'UTC',
        runAt: new Date(nowMs - 60000).toISOString(),
        eventTopic: '',
        action: 'wake_agent',
        targetAgent: 'once-worker',
        conversationId: randomUUID(),
        fallbackNewConversation: false,
        model: '',
        title: 'Startup Prune',
        prompt: 'Already done',
        sound: 'Glass',
        maxRuns: 1,
        runCount: 1,
        catchUp: true,
        retryCount: 0,
        nextRetryAt: null,
        lastRunAt: nowMs - 30000,
        lastBucket: null,
        lastStatus: 'ok',
        lastError: null,
        createdAt: nowMs - 120000,
      },
      {
        id: 'startup-keep-optout',
        name: 'Startup Keep Opt-Out Once',
        enabled: false,
        triggerType: 'once',
        cron: '',
        timezone: 'UTC',
        runAt: new Date(nowMs - 60000).toISOString(),
        eventTopic: '',
        action: 'wake_agent',
        targetAgent: 'once-worker',
        conversationId: randomUUID(),
        fallbackNewConversation: false,
        model: '',
        title: 'Keep Opt-Out',
        prompt: 'Keep me',
        sound: 'Glass',
        maxRuns: 1,
        deleteOnComplete: false,
        runCount: 1,
        catchUp: true,
        retryCount: 0,
        nextRetryAt: null,
        lastRunAt: nowMs - 30000,
        lastBucket: null,
        lastStatus: 'ok',
        lastError: null,
        createdAt: nowMs - 120000,
      },
      {
        id: 'startup-keep-failed',
        name: 'Startup Keep Failed Once',
        enabled: false,
        triggerType: 'once',
        cron: '',
        timezone: 'UTC',
        runAt: new Date(nowMs - 60000).toISOString(),
        eventTopic: '',
        action: 'wake_agent',
        targetAgent: 'once-worker',
        conversationId: randomUUID(),
        fallbackNewConversation: false,
        model: '',
        title: 'Keep Failed',
        prompt: 'Failed run',
        sound: 'Glass',
        maxRuns: 1,
        runCount: 1,
        catchUp: true,
        retryCount: 3,
        nextRetryAt: null,
        lastRunAt: nowMs - 30000,
        lastBucket: null,
        lastStatus: 'error',
        lastError: 'Simulated error',
        createdAt: nowMs - 120000,
      },
      {
        id: 'startup-keep-paused',
        name: 'Startup Keep Paused Once',
        enabled: false,
        triggerType: 'once',
        cron: '',
        timezone: 'UTC',
        runAt: new Date(nowMs + 3600000).toISOString(),
        eventTopic: '',
        action: 'wake_agent',
        targetAgent: 'once-worker',
        conversationId: randomUUID(),
        fallbackNewConversation: false,
        model: '',
        title: 'Keep Paused',
        prompt: 'Paused future run',
        sound: 'Glass',
        maxRuns: 1,
        runCount: 0,
        catchUp: true,
        retryCount: 0,
        nextRetryAt: null,
        lastRunAt: null,
        lastBucket: null,
        lastStatus: 'pending',
        lastError: null,
        createdAt: nowMs - 120000,
      },
    ]);
    onceSeedStore.close({ checkpoint: true });

    let shouldFailSend = false;
    const onceAdapter = {
      name: 'mock-once',
      async sendMessage() {
        if (shouldFailSend) return { ok: false, error: 'Simulated transient delivery error' };
        return { ok: true, adapter: 'mock-once' };
      },
      async spawnSession() {
        return { ok: true, sessionId: randomUUID(), conversationId: randomUUID() };
      },
      async getSessionMetadata() {
        return { ok: true, metadata: {} };
      },
    };

    const hubOnce = createHub({ dataDir: dirOnce, adapter: onceAdapter });
    try {
      hubOnce.ops.registerAgent({ name: 'once-worker', conversationId: randomUUID(), agentType: 'worker', status: 'online' });

      // 23a. Startup auto-prune removed completed legacy once, preserved opt-out, failed, and paused
      const startupIds = hubOnce.ops.listSchedules().schedules.map((s) => s.id);
      assert.ok(!startupIds.includes('startup-prune-completed'), 'Startup must auto-prune completed once schedule without deleteOnComplete=false');
      assert.ok(startupIds.includes('startup-keep-optout'), 'Startup must keep completed once schedule with deleteOnComplete=false');
      assert.ok(startupIds.includes('startup-keep-failed'), 'Startup must keep failed once schedule (lastStatus=error)');
      assert.ok(startupIds.includes('startup-keep-paused'), 'Startup must keep intentionally paused once schedule (runCount=0)');

      // 23b. Default once auto-deletes on clean completion while preserving Inbox schedule_run record
      const autoOnce = hubOnce.ops.createSchedule({
        name: 'Auto-Delete Default Once',
        triggerType: 'once',
        runAt: new Date(Date.now() - 5000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'once-worker',
        fallbackNewConversation: false,
        prompt: 'Fire once and clean up.',
      });
      assert.equal(autoOnce.ok, true);
      assert.equal(autoOnce.schedule.deleteOnComplete, true, 'once schedules must default deleteOnComplete=true');
      await hubOnce.schedulerTick();
      assert.ok(
        !hubOnce.ops.listSchedules().schedules.some((s) => s.id === autoOnce.schedule.id),
        'Completed once schedule must auto-delete from active schedules'
      );
      const autoInbox = hubOnce.ops.inbox({ kind: 'schedule_run', limit: 20 });
      assert.ok(
        autoInbox.items.some((n) => n.topic === `schedule.${autoOnce.schedule.id}` && n.delivery?.ok === true),
        'schedule_run Inbox history must remain intact after auto-delete'
      );

      // 23c. Opt-out deleteOnComplete: false preserves completed once schedule
      const keepOnce = hubOnce.ops.createSchedule({
        name: 'Keep Opt-Out Once',
        triggerType: 'once',
        runAt: new Date(Date.now() - 5000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'once-worker',
        fallbackNewConversation: false,
        deleteOnComplete: false,
        prompt: 'Fire once and stay in list.',
      });
      assert.equal(keepOnce.ok, true);
      assert.equal(keepOnce.schedule.deleteOnComplete, false);
      await hubOnce.schedulerTick();
      const keptSched = hubOnce.ops.listSchedules().schedules.find((s) => s.id === keepOnce.schedule.id);
      assert.ok(keptSched, 'once schedule with deleteOnComplete=false must remain after completion');
      assert.equal(keptSched.enabled, false);
      assert.equal(keptSched.runCount, 1);
      assert.equal(keptSched.maxRuns, 1);
      assert.equal(keptSched.lastStatus, 'ok');

      // 23d. Failed once schedule must NOT auto-delete on retries or retry exhaustion
      shouldFailSend = true;
      const failOnce = hubOnce.ops.createSchedule({
        name: 'Fail No-Autodelete Once',
        triggerType: 'once',
        runAt: new Date(Date.now() - 5000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'once-worker',
        fallbackNewConversation: false,
        prompt: 'Will fail all retries.',
      });
      assert.equal(failOnce.ok, true);
      for (let i = 0; i < 3; i++) {
        await hubOnce.schedulerTick();
        await new Promise((r) => setTimeout(r, 20));
      }
      const failedSched = hubOnce.ops.listSchedules().schedules.find((s) => s.id === failOnce.schedule.id);
      assert.ok(failedSched, 'Failed once schedule must NOT be auto-deleted after retry exhaustion');
      assert.equal(failedSched.enabled, false);
      assert.equal(failedSched.lastStatus, 'error');
      assert.equal(failedSched.runCount, 1);

      // 23e. UI completed vs paused badge helper logic
      const uiAppSrc = readFileSync(join(ROOT, 'ui', 'app.js'), 'utf8');
      const badgeFnMatch = uiAppSrc.match(/function getScheduleBadgeState\(s\) \{[\s\S]*?\n\}/);
      assert.ok(badgeFnMatch, 'ui/app.js must define getScheduleBadgeState(s)');
      const getScheduleBadgeState = new Function(`${badgeFnMatch[0]}; return getScheduleBadgeState;`)();
      assert.deepEqual(
        getScheduleBadgeState({ triggerType: 'once', enabled: false, maxRuns: 1, runCount: 1, lastStatus: 'ok' }),
        { label: 'completed', cls: 'ok', isCompleted: true, wState: null },
        'Completed once schedule must display completed badge instead of paused'
      );
      assert.deepEqual(
        getScheduleBadgeState({ triggerType: 'once', enabled: false, maxRuns: 1, runCount: 1, lastStatus: 'error' }),
        { label: 'error', cls: 'err', isCompleted: true, wState: null },
        'Failed exhausted schedule must display error badge'
      );
      assert.deepEqual(
        getScheduleBadgeState({ triggerType: 'cron', enabled: false, maxRuns: null, runCount: 3, lastStatus: 'ok' }),
        { label: 'paused', cls: '', isCompleted: false, wState: null },
        'Intentionally disabled schedule must display paused badge'
      );
      assert.deepEqual(
        getScheduleBadgeState({ triggerType: 'once', enabled: false, maxRuns: 1, runCount: 0, lastStatus: 'pending' }),
        { label: 'paused', cls: '', isCompleted: false, wState: null },
        'Disabled unrun once schedule must display paused badge'
      );
      assert.match(uiAppSrc, /scheduleFilter === 'paused' && \(s\.enabled \|\| isCompleted\)/, 'Paused filter must exclude completed schedules');

      console.log('[test-isolated] One-time schedule auto-delete (default, opt-out, failure preservation, startup prune) & UI completed badge verified.');
    } finally {
      try { hubOnce.stop({ flush: false }); } catch {}
      if (prevRetryEnv === undefined) delete process.env.PERSONAL_HUB_RETRY_DELAYS_MS;
      else process.env.PERSONAL_HUB_RETRY_DELAYS_MS = prevRetryEnv;
    }
  }

  // 24. Cascade schedule cleanup on unregisterAgent & optional expiresAt/endAt for finite-event recurring schedules
  {
    const dirHygiene = join(tmpDir, 'audit-lifecycle-hygiene');
    mkdirSync(dirHygiene, { recursive: true });

    // Seed an already-expired cron in SQLite to verify startup expiry auto-deletion
    const hygieneSeedStore = createStore({ dataDir: dirHygiene });
    const nowMs = Date.now();
    hygieneSeedStore.syncSchedulesBatch([
      {
        id: 'startup-expired-cron',
        name: 'Startup Expired Tournament Cron',
        enabled: true,
        triggerType: 'cron',
        cron: '* * * * *',
        timezone: 'UTC',
        runAt: '',
        expiresAt: new Date(nowMs - 60000).toISOString(),
        eventTopic: '',
        action: 'wake_agent',
        targetAgent: 'staying-lead',
        conversationId: randomUUID(),
        fallbackNewConversation: false,
        model: '',
        title: 'Expired Tournament',
        prompt: 'Should expire on boot.',
        sound: 'Glass',
        maxRuns: null,
        deleteOnComplete: false,
        runCount: 4,
        catchUp: true,
        retryCount: 0,
        nextRetryAt: null,
        lastRunAt: nowMs - 120000,
        lastBucket: null,
        lastStatus: 'ok',
        lastError: null,
        createdAt: nowMs - 3600000,
      },
    ]);
    hygieneSeedStore.close({ checkpoint: true });

    const sentHygiene = [];
    const hygieneAdapter = {
      name: 'mock-hygiene',
      async sendMessage(cid, body) {
        sentHygiene.push({ cid, body });
        return { ok: true, adapter: 'mock-hygiene' };
      },
      async spawnSession() {
        return { ok: true, sessionId: randomUUID(), conversationId: randomUUID() };
      },
      async archiveSession(sid, { archived = true } = {}) {
        return { ok: true, adapter: 'mock-hygiene', sessionId: sid, archived };
      },
      async getSessionMetadata() {
        return { ok: true, metadata: {} };
      },
    };

    const hubHygiene = createHub({ dataDir: dirHygiene, adapter: hygieneAdapter });
    try {
      // 24a. Startup expiry pruned startup-expired-cron and emitted schedule.expired Inbox event
      assert.ok(
        !hubHygiene.ops.listSchedules().schedules.some((s) => s.id === 'startup-expired-cron'),
        'Startup must auto-delete recurring schedule past expiresAt'
      );
      assert.ok(
        hubHygiene.ops.inbox({ kind: 'event', limit: 20 }).items.some(
          (n) => n.topic === 'schedule.expired' && n.payload?.scheduleId === 'startup-expired-cron'
        ),
        'Startup schedule expiry must emit schedule.expired Inbox event'
      );

      // 24b. Cascade cleanup on unregisterAgent (active cron, paused cron, conversationId-matched once; unrelated preserved)
      const retiringConv = randomUUID();
      const stayingConv = randomUUID();
      hubHygiene.ops.registerAgent({ name: 'retiring-lead', conversationId: retiringConv, agentType: 'lead', status: 'online' });
      hubHygiene.ops.registerAgent({ name: 'staying-lead', conversationId: stayingConv, agentType: 'lead', status: 'online' });

      const sActiveCron = hubHygiene.ops.createSchedule({
        name: 'Retiring Active Cron',
        triggerType: 'cron',
        cron: '0 9 * * *',
        action: 'wake_agent',
        targetAgent: 'retiring-lead',
        fallbackNewConversation: false,
        prompt: 'Active daily check.',
      });
      const sPausedCron = hubHygiene.ops.createSchedule({
        name: 'Retiring Paused Cron',
        triggerType: 'cron',
        cron: '0 10 * * *',
        enabled: false,
        action: 'wake_agent',
        targetAgent: 'retiring-lead',
        fallbackNewConversation: false,
        prompt: 'Paused daily check.',
      });
      const sByConv = hubHygiene.ops.createSchedule({
        name: 'Retiring Conv Once',
        triggerType: 'once',
        runAt: new Date(Date.now() + 3600000).toISOString(),
        action: 'wake_agent',
        conversationId: retiringConv,
        fallbackNewConversation: false,
        prompt: 'Matched by conversationId only.',
      });
      const sStaying = hubHygiene.ops.createSchedule({
        name: 'Staying Lead Cron',
        triggerType: 'cron',
        cron: '0 11 * * *',
        action: 'wake_agent',
        targetAgent: 'staying-lead',
        fallbackNewConversation: false,
        prompt: 'Must remain untouched.',
      });

      const unregRes = await hubHygiene.ops.unregisterAgent({ name: 'retiring-lead', archive: true });
      assert.equal(unregRes.ok, true);
      assert.equal(unregRes.archived, true);
      assert.equal(unregRes.removedSchedules.length, 3, 'unregisterAgent must cascade-delete all 3 linked schedules (active, paused, convId-matched)');
      const removedIds = unregRes.removedSchedules.map((r) => r.id).sort();
      assert.deepEqual(
        removedIds,
        [sActiveCron.schedule.id, sPausedCron.schedule.id, sByConv.schedule.id].sort()
      );
      const remainingIds = hubHygiene.ops.listSchedules().schedules.map((s) => s.id);
      assert.ok(remainingIds.includes(sStaying.schedule.id), 'Unrelated agent schedule must remain intact');
      assert.ok(!remainingIds.includes(sActiveCron.schedule.id));
      assert.ok(!remainingIds.includes(sPausedCron.schedule.id));
      assert.ok(!remainingIds.includes(sByConv.schedule.id));
      assert.ok(
        hubHygiene.ops.inbox({ kind: 'event', limit: 20 }).items.some(
          (n) => n.topic === 'agent.unregistered' && n.payload?.agent === 'retiring-lead' && n.payload?.removedSchedules?.length === 3
        ),
        'Cascade cleanup must log agent.unregistered Inbox audit event'
      );

      // 24c. Opt-out cleanupSchedules: false preserves linked schedules
      const keepConv = randomUUID();
      hubHygiene.ops.registerAgent({ name: 'keep-sched-agent', conversationId: keepConv, agentType: 'worker', status: 'online' });
      const sOptOut = hubHygiene.ops.createSchedule({
        name: 'Preserved Cron On Unregister',
        triggerType: 'cron',
        cron: '0 12 * * *',
        action: 'wake_agent',
        targetAgent: 'keep-sched-agent',
        fallbackNewConversation: false,
        prompt: 'Keep me.',
      });
      const unregOptOut = await hubHygiene.ops.unregisterAgent({ name: 'keep-sched-agent', cleanupSchedules: false });
      assert.equal(unregOptOut.ok, true);
      assert.deepEqual(unregOptOut.removedSchedules, []);
      assert.ok(
        hubHygiene.ops.listSchedules().schedules.some((s) => s.id === sOptOut.schedule.id),
        'cleanupSchedules: false must keep linked schedules'
      );

      // 24d. archiveSession({ unregister: true }) also cascade-cleans linked schedules
      const archConv = randomUUID();
      hubHygiene.ops.registerAgent({ name: 'arch-cascade-agent', conversationId: archConv, agentType: 'worker', status: 'online' });
      const sArchCron = hubHygiene.ops.createSchedule({
        name: 'Archive Cascade Cron',
        triggerType: 'cron',
        cron: '0 13 * * *',
        action: 'wake_agent',
        targetAgent: 'arch-cascade-agent',
        fallbackNewConversation: false,
        prompt: 'Delete on archive+unregister.',
      });
      const archCascadeRes = await hubHygiene.ops.archiveSession({ target: 'arch-cascade-agent', archived: true, unregister: true });
      assert.equal(archCascadeRes.ok, true);
      assert.equal(archCascadeRes.unregistered, 'arch-cascade-agent');
      assert.equal(archCascadeRes.removedSchedules.length, 1);
      assert.equal(archCascadeRes.removedSchedules[0].id, sArchCron.schedule.id);
      assert.ok(!hubHygiene.ops.listSchedules().schedules.some((s) => s.id === sArchCron.schedule.id));

      // 24e. expiresAt validation + tick auto-expiry without firing (including endAt alias & paused expired cron)
      const badExp = hubHygiene.ops.createSchedule({
        name: 'Bad ExpiresAt',
        triggerType: 'cron',
        cron: '* * * * *',
        expiresAt: 'not-a-date',
        action: 'wake_agent',
        targetAgent: 'staying-lead',
        prompt: 'Should fail validation.',
      });
      assert.equal(badExp.ok, false);
      assert.equal(badExp.statusCode, 400);

      const futureExp = hubHygiene.ops.createSchedule({
        name: 'Future Finite Cron',
        triggerType: 'cron',
        cron: '* * * * *',
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'staying-lead',
        fallbackNewConversation: false,
        prompt: 'Still active before expiry.',
      });
      assert.equal(futureExp.ok, true);
      assert.ok(futureExp.schedule.expiresAt && futureExp.schedule.nextRunAt, 'Future expiresAt cron must expose expiresAt and nextRunAt');

      const sentBeforeTick = sentHygiene.length;
      const pastExp = hubHygiene.ops.createSchedule({
        name: 'Past Finite Cron',
        triggerType: 'cron',
        cron: '* * * * *',
        endAt: new Date(Date.now() - 1000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'staying-lead',
        fallbackNewConversation: false,
        prompt: 'EXPIRED_MUST_NOT_FIRE',
      });
      assert.equal(pastExp.ok, true);
      assert.equal(pastExp.schedule.nextRunAt, null, 'Expired schedule must report nextRunAt=null');

      const pausedPastExp = hubHygiene.ops.createSchedule({
        name: 'Paused Expired Cron',
        triggerType: 'cron',
        cron: '0 9 * * *',
        enabled: false,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'staying-lead',
        fallbackNewConversation: false,
        prompt: 'Paused expired cron must still auto-delete.',
      });
      assert.equal(pausedPastExp.ok, true);

      await hubHygiene.schedulerTick();
      const postTickIds = hubHygiene.ops.listSchedules().schedules.map((s) => s.id);
      assert.ok(!postTickIds.includes(pastExp.schedule.id), 'Expired cron must auto-delete on schedulerTick');
      assert.ok(!postTickIds.includes(pausedPastExp.schedule.id), 'Paused expired cron must auto-delete on schedulerTick');
      assert.ok(postTickIds.includes(futureExp.schedule.id), 'Unexpired cron must remain active');
      assert.ok(
        !sentHygiene.slice(sentBeforeTick).some((m) => m.body.includes('EXPIRED_MUST_NOT_FIRE')),
        'Expired cron must NOT execute after expiresAt'
      );
      const expiredEvents = hubHygiene.ops.inbox({ kind: 'event', limit: 20 }).items.filter((n) => n.topic === 'schedule.expired');
      assert.ok(expiredEvents.some((n) => n.payload?.scheduleId === pastExp.schedule.id), 'Tick expiry must emit schedule.expired Inbox event');
      assert.ok(expiredEvents.some((n) => n.payload?.scheduleId === pausedPastExp.schedule.id), 'Paused tick expiry must emit schedule.expired Inbox event');

      console.log('[test-isolated] Cascade schedule cleanup on unregisterAgent/archiveSession & expiresAt/endAt auto-expiry verified.');
    } finally {
      try { hubHygiene.stop({ flush: false }); } catch {}
    }
  }

  // 25. Optional fixed HTTP Web UI listener on Antigravity sidecar (via sidecar.env + LAN-safe Host/Origin enforcement)
  {
    const dirSidecarHttp = join(tmpDir, 'agy-fixed-http');
    mkdirSync(dirSidecarHttp, { recursive: true });
    writeFileSync(
      join(dirSidecarHttp, 'sidecar.env'),
      [
        '# Host-local sidecar override test',
        'PERSONAL_HUB_HTTP_PORT=0',
        'PERSONAL_HUB_HTTP_HOST=0.0.0.0',
        'PERSONAL_HUB_HTTP_ALLOWED_HOSTS=lan-box.lan',
      ].join('\n') + '\n',
      { mode: 0o600 }
    );
    const fixedSidecarSock = join(dirSidecarHttp, 'hub.sock');
    let fixedSidecarLogs = '';
    const fixedSidecar = spawn(
      process.execPath,
      [MAIN_MJS],
      {
        env: {
          ...process.env,
          PERSONAL_HUB_DATA_DIR: dirSidecarHttp,
          PERSONAL_HUB_SIDECAR_SDK: mockSidecarSdk,
          ANTIGRAVITY_AGENTAPI_EXE: mockAgentApi,
          PERSONAL_HUB_FEDERATION_ENABLED: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    fixedSidecar.stdout.on('data', (c) => { fixedSidecarLogs += c.toString('utf8'); });
    fixedSidecar.stderr.on('data', (c) => { fixedSidecarLogs += c.toString('utf8'); });
    try {
      let boundPort = null;
      for (let i = 0; i < 60; i++) {
        const m = fixedSidecarLogs.match(/Optional fixed Web UI & HTTP API listening at http:\/\/[^:]+:(\d+)/);
        if (m && existsSync(fixedSidecarSock)) {
          boundPort = Number(m[1]);
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(boundPort && boundPort > 0, `Sidecar optional fixed HTTP listener did not start; logs=${fixedSidecarLogs.slice(0, 400)}`);

      // Helper to send raw HTTP with custom Host/Origin headers
      const rawHttp = (method, path, headers = {}, bodyStr = '') =>
        new Promise((resolvePromise, rejectPromise) => {
          const req = httpRequest(
            { host: '127.0.0.1', port: boundPort, path, method, headers },
            (res) => {
              let data = '';
              res.on('data', (c) => { data += c; });
              res.on('end', () => resolvePromise({ status: res.statusCode, body: data }));
            }
          );
          req.on('error', rejectPromise);
          if (bodyStr) req.write(bodyStr);
          req.end();
        });

      const uiLocal = await rawHttp('GET', '/', { Host: `127.0.0.1:${boundPort}` });
      assert.equal(uiLocal.status, 200);
      assert.ok(uiLocal.body.includes('<title>Personal Hub</title>'));
      assert.ok(!uiLocal.body.includes('/preload.js'), 'Fixed browser HTTP UI must not inject sidecar /preload.js');

      const uiLan = await rawHttp('GET', '/', { Host: `lan-box.lan:${boundPort}` });
      assert.equal(uiLan.status, 200, 'Allowlisted LAN Host must return 200 OK');

      const stateLan = await rawHttp('GET', '/api/state', { Host: `lan-box.lan:${boundPort}` });
      assert.equal(stateLan.status, 200);
      assert.equal(JSON.parse(stateLan.body).ok, true);

      // DNS-rebinding rejection on non-allowlisted Host
      const evilHost = await rawHttp('GET', '/api/state', { Host: `evil.example:${boundPort}` });
      assert.equal(evilHost.status, 403, 'Non-allowlisted Host header must return 403 even on 0.0.0.0 bind');

      // Cross-origin CSRF rejection on LAN host
      const regBody = JSON.stringify({ name: 'lan-ui-agent', status: 'online' });
      const evilOrigin = await rawHttp(
        'POST',
        '/api/agents/register',
        {
          Host: `lan-box.lan:${boundPort}`,
          Origin: 'http://evil.example',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(regBody)),
        },
        regBody
      );
      assert.equal(evilOrigin.status, 403, 'Cross-origin POST to LAN Host must return 403');

      // Same-origin POST to allowlisted LAN Host must succeed
      const okOrigin = await rawHttp(
        'POST',
        '/api/agents/register',
        {
          Host: `lan-box.lan:${boundPort}`,
          Origin: `http://lan-box.lan:${boundPort}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(regBody)),
        },
        regBody
      );
      assert.equal(okOrigin.status, 200, 'Same-origin POST to allowlisted LAN Host must return 200');
      assert.equal(JSON.parse(okOrigin.body).ok, true);

      // Local TLS reverse proxy (loopback peer + X-Forwarded-Proto: https + explicit allowlisted host)
      const okProxyRewrittenHost = await rawHttp(
        'POST',
        '/api/agents/register',
        {
          Host: `localhost:${boundPort}`,
          'X-Forwarded-Host': 'lan-box.lan',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://lan-box.lan',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(regBody)),
        },
        regBody
      );
      assert.equal(okProxyRewrittenHost.status, 200, 'Loopback TLS reverse-proxy POST with allowlisted X-Forwarded-Host must return 200');

      const okProxyPreservedHost = await rawHttp(
        'POST',
        '/api/agents/register',
        {
          Host: 'lan-box.lan',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://lan-box.lan',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(regBody)),
        },
        regBody
      );
      assert.equal(okProxyPreservedHost.status, 200, 'Loopback TLS reverse-proxy POST with preserved allowlisted Host must return 200');

      // Cross-origin POST via TLS reverse proxy must still return 403
      const evilProxyOrigin = await rawHttp(
        'POST',
        '/api/agents/register',
        {
          Host: `localhost:${boundPort}`,
          'X-Forwarded-Host': 'lan-box.lan',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(regBody)),
        },
        regBody
      );
      assert.equal(evilProxyOrigin.status, 403, 'Cross-origin HTTPS POST through reverse proxy must return 403');

      // Non-allowlisted X-Forwarded-Host must return 403
      const evilProxyFwdHost = await rawHttp(
        'POST',
        '/api/agents/register',
        {
          Host: `localhost:${boundPort}`,
          'X-Forwarded-Host': 'evil.example',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(regBody)),
        },
        regBody
      );
      assert.equal(evilProxyFwdHost.status, 403, 'Non-allowlisted X-Forwarded-Host must return 403');

      // HTTPS Origin without X-Forwarded-Proto: https must still return 403
      const plainHttpHttpsOrigin = await rawHttp(
        'POST',
        '/api/agents/register',
        {
          Host: 'lan-box.lan',
          Origin: 'https://lan-box.lan',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(regBody)),
        },
        regBody
      );
      assert.equal(plainHttpHttpsOrigin.status, 403, 'HTTPS Origin without X-Forwarded-Proto: https must return 403');

      // HTTPS localhost Origin with X-Forwarded-Proto: https must still return 403 when localhost is not explicitly allowlisted
      const httpsLocalhostFwd = await rawHttp(
        'POST',
        '/api/agents/register',
        {
          Host: `localhost:${boundPort}`,
          'X-Forwarded-Proto': 'https',
          Origin: `https://localhost:${boundPort}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(regBody)),
        },
        regBody
      );
      assert.equal(httpsLocalhostFwd.status, 403, 'HTTPS localhost Origin must return 403 when not in explicit allowlist');

      console.log('[test-isolated] Optional fixed HTTP Web UI listener on Antigravity sidecar (sidecar.env + LAN-safe Host/Origin + TLS reverse-proxy checks) verified.');
    } finally {
      if (fixedSidecar.exitCode === null) fixedSidecar.kill('SIGTERM');
    }
  }

  // 26. Antigravity ConversationService/CreateConversation spawn + safe fallback + projectId propagation
  {
    const csCalls = [];
    const execCalls = [];
    let nextCsMode = 'ok';
    const createdId = randomUUID();
    const explicitProjId = randomUUID();
    const regProjId = randomUUID();
    const envProjId = randomUUID();
    const callerProjId = randomUUID();
    const fallbackExecId = randomUUID();
    const testToken = `csrf-${randomUUID()}`;

    const mockCreateServer = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        csCalls.push({
          method: req.method,
          url: req.url,
          contentType: req.headers['content-type'],
          connectProtocol: req.headers['connect-protocol-version'],
          csrfToken: req.headers['x-antigravity-csrf-token'],
          body: parsed,
        });
        if (nextCsMode === 'unimplemented') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'unimplemented', message: 'CreateConversation not supported' }));
          return;
        }
        if (nextCsMode === 'server_error') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'internal', message: 'Simulated internal error' }));
          return;
        }
        const idToReturn = createdId;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            id: idToReturn,
            metadata: {
              ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
            },
          },
        }));
      });
    });
    await new Promise((r) => mockCreateServer.listen(0, '127.0.0.1', r));
    try {
      const { port } = mockCreateServer.address();
      const csAdapter = createAntigravityAdapter({
        lsAddress: `127.0.0.1:${port}`,
        csrfToken: testToken,
        projectId: '',
        execFn: async (file, args) => {
          execCalls.push({ file, args });
          return {
            ok: true,
            stdout: JSON.stringify({ conversationId: fallbackExecId }),
            stderr: '',
          };
        },
      });

      // 26a. Happy path: uses ConversationService/CreateConversation and does NOT call agentapi
      const spOk = await csAdapter.spawnSession('Inspect host metrics', {
        title: 'Host Monitor',
        model: 'pro',
        projectId: explicitProjId,
      });
      assert.equal(spOk.ok, true);
      assert.equal(spOk.sessionId, createdId);
      assert.equal(spOk.conversationId, createdId);
      assert.equal(spOk.projectId, explicitProjId);
      assert.equal(spOk.transport, 'conversation-service');
      assert.equal(execCalls.length, 0, 'CreateConversation happy path must not invoke agentapi');
      assert.equal(csCalls.length, 1);
      assert.equal(csCalls[0].method, 'POST');
      assert.equal(csCalls[0].url, '/product.v1.ConversationService/CreateConversation');
      assert.equal(csCalls[0].connectProtocol, '1');
      assert.equal(csCalls[0].csrfToken, testToken);
      assert.deepEqual(csCalls[0].body, {
        model: 'pro',
        title: 'Host Monitor',
        projectId: explicitProjId,
        prompt: [{ text: 'Inspect host metrics' }],
      });

      // 26b. Omitted model defaults to "flash"; omitted projectId omits projectId field when defaultProjectId is empty
      const spDefault = await csAdapter.spawnSession('Quick check');
      assert.equal(spDefault.ok, true);
      assert.equal(csCalls.length, 2);
      assert.deepEqual(csCalls[1].body, {
        model: 'flash',
        prompt: [{ text: 'Quick check' }],
      });

      // 26c. Explicit profile bypasses CreateConversation and uses agentapi new-conversation
      const spProfile = await csAdapter.spawnSession('Profiled task', {
        title: 'Profile Worker',
        model: 'flash',
        profile: 'custom-profile',
        projectId: explicitProjId,
      });
      assert.equal(spProfile.ok, true);
      assert.equal(spProfile.sessionId, fallbackExecId);
      assert.equal(spProfile.transport, 'agentapi');
      assert.equal(csCalls.length, 2, 'profile override must bypass ConversationService/CreateConversation');
      assert.equal(execCalls.length, 1);
      assert.ok(execCalls[0].args.includes('--profile=custom-profile'));

      // 26d. HTTP 404/unimplemented safely falls back to agentapi
      nextCsMode = 'unimplemented';
      const spUnimpl = await csAdapter.spawnSession('Fallback on unimplemented');
      assert.equal(spUnimpl.ok, true);
      assert.equal(spUnimpl.sessionId, fallbackExecId);
      assert.equal(spUnimpl.transport, 'agentapi');
      assert.equal(csCalls.length, 3);
      assert.equal(execCalls.length, 2);

      // 26e. HTTP 500 must NOT double-spawn via agentapi
      nextCsMode = 'server_error';
      const spErr = await csAdapter.spawnSession('No double spawn on 500');
      assert.equal(spErr.ok, false);
      assert.equal(spErr.transport, 'conversation-service');
      assert.match(String(spErr.error || ''), /Simulated internal error/);
      assert.equal(execCalls.length, 2, 'HTTP 500 from CreateConversation must not double-spawn via agentapi');

      // 26f. TimeoutError/AbortError must NOT double-spawn via agentapi; ECONNREFUSED safely falls back
      let timeoutExecCount = 0;
      const timeoutAdapter = createAntigravityAdapter({
        lsAddress: `127.0.0.1:${port}`,
        csrfToken: testToken,
        projectId: '',
        fetchFn: async () => {
          const e = new Error('The operation was aborted due to timeout');
          e.name = 'TimeoutError';
          throw e;
        },
        execFn: async () => {
          timeoutExecCount += 1;
          return { ok: true, stdout: JSON.stringify({ conversationId: fallbackExecId }), stderr: '' };
        },
      });
      const spTimeout = await timeoutAdapter.spawnSession('Timeout check');
      assert.equal(spTimeout.ok, false);
      assert.equal(spTimeout.transport, 'conversation-service');
      assert.equal(timeoutExecCount, 0, 'TimeoutError must not double-spawn via agentapi');

      let refusedExecCount = 0;
      const refusedAdapter = createAntigravityAdapter({
        lsAddress: `127.0.0.1:${port}`,
        csrfToken: testToken,
        projectId: '',
        fetchFn: async () => {
          const e = new TypeError('fetch failed');
          e.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
          throw e;
        },
        execFn: async () => {
          refusedExecCount += 1;
          return { ok: true, stdout: JSON.stringify({ conversationId: fallbackExecId }), stderr: '' };
        },
      });
      const spRefused = await refusedAdapter.spawnSession('Conn refused fallback');
      assert.equal(spRefused.ok, true);
      assert.equal(spRefused.sessionId, fallbackExecId);
      assert.equal(spRefused.transport, 'agentapi');
      assert.equal(refusedExecCount, 1, 'ECONNREFUSED must safely fall back to agentapi');

      // 26g. End-to-end projectId threading in core/hub.mjs + mcp/server.mjs
      nextCsMode = 'ok';
      const csDir = join(tmpDir, 'cs-spawn-hub');
      const csHub = createHub({
        dataDir: csDir,
        adapter: csAdapter,
      });
      csHub.startIpcServer();
      let csMcp = null;
      try {
        // Explicit projectId via ops.spawnSession propagates to CreateConversation and registerAs
        const hubSp1 = await csHub.ops.spawnSession({
          prompt: 'Spawn with explicit projectId',
          title: 'Project Worker 1',
          projectId: explicitProjId,
          registerAs: { name: 'proj-worker-1', agentType: 'worker' },
        });
        assert.equal(hubSp1.ok, true);
        assert.equal(hubSp1.projectId, explicitProjId);
        assert.equal(hubSp1.transport, 'conversation-service');
        assert.equal(hubSp1.registeredAgent?.projectId, explicitProjId);
        assert.equal(csCalls[csCalls.length - 1].body.projectId, explicitProjId);

        // registerAs.projectId propagates when top-level projectId is omitted
        const hubSp2 = await csHub.ops.spawnSession({
          prompt: 'Spawn with registerAs.projectId',
          registerAs: { name: 'proj-worker-2', agentType: 'worker', projectId: regProjId },
        });
        assert.equal(hubSp2.ok, true);
        assert.equal(hubSp2.projectId, regProjId);
        assert.equal(csCalls[csCalls.length - 1].body.projectId, regProjId);

        // Calling agent's registered projectId propagates when from matches a registered agent
        csHub.ops.registerAgent({
          name: 'proj-lead',
          conversationId: randomUUID(),
          agentType: 'lead',
          projectId: callerProjId,
        });
        const hubSp3 = await csHub.ops.spawnSession({
          prompt: 'Spawn inheriting caller projectId',
          from: 'proj-lead',
        });
        assert.equal(hubSp3.ok, true);
        assert.equal(hubSp3.projectId, callerProjId);
        assert.equal(csCalls[csCalls.length - 1].body.projectId, callerProjId);

        // MCP hub_spawn_session exposes projectId in schema and auto-populates ANTIGRAVITY_PROJECT_ID when PERSONAL_HUB_HOST=antigravity
        csMcp = createMcpClient(
          {
            PERSONAL_HUB_HOST: 'antigravity',
            ANTIGRAVITY_PROJECT_ID: envProjId,
          },
          csDir
        );
        const csTools = await csMcp.request('tools/list');
        const spawnTool = (csTools.result?.tools || []).find((t) => t.name === 'hub_spawn_session');
        assert.ok(spawnTool?.inputSchema?.properties?.projectId, 'hub_spawn_session schema must include projectId');

        const mcpSpEnv = await csMcp.callTool('hub_spawn_session', {
          prompt: 'MCP spawn auto projectId',
          title: 'MCP Auto Project',
        });
        assert.equal(mcpSpEnv.data.ok, true);
        assert.equal(mcpSpEnv.data.projectId, envProjId);
        assert.equal(csCalls[csCalls.length - 1].body.projectId, envProjId);

        const mcpSpExplicit = await csMcp.callTool('hub_spawn_session', {
          prompt: 'MCP spawn explicit projectId override',
          projectId: explicitProjId,
        });
        assert.equal(mcpSpExplicit.data.ok, true);
        assert.equal(mcpSpExplicit.data.projectId, explicitProjId);
        assert.equal(csCalls[csCalls.length - 1].body.projectId, explicitProjId);
      } finally {
        if (csMcp) await csMcp.close().catch(() => {});
        csHub.stop();
      }

      console.log('[test-isolated] Antigravity ConversationService/CreateConversation spawn, fallback safety, and projectId propagation verified.');
    } finally {
      await new Promise((r) => mockCreateServer.close(r));
    }
  }

  // 27. Durable Federation Outbox Queue, FIFO Backoff, Instant Wake-Flush, Sleep-Jump Hello & Receiver Deduplication
  {
    const savedFedEnabled = process.env.PERSONAL_HUB_FEDERATION_ENABLED;
    const savedFedDiscovery = process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
    const savedFedHost = process.env.PERSONAL_HUB_FEDERATION_HOST;
    const savedFedPort = process.env.PERSONAL_HUB_FEDERATION_PORT;
    process.env.PERSONAL_HUB_FEDERATION_ENABLED = '1';
    process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = '0';
    process.env.PERSONAL_HUB_FEDERATION_HOST = '127.0.0.1';
    delete process.env.PERSONAL_HUB_FEDERATION_PORT;

    const obDirA = join(tmpDir, 'outbox-hub-a');
    const obDirB = join(tmpDir, 'outbox-hub-b');
    const deliveredToB = [];
    const makeRecAdapter = (arr) => ({
      name: 'recording',
      async sendMessage(conversationId, body, opts = {}) {
        arr.push({ conversationId, body, title: opts.title || '', at: Date.now() });
        return { ok: true, adapter: 'recording' };
      },
      async spawnSession() {
        const sid = randomUUID();
        return { ok: true, adapter: 'recording', sessionId: sid, conversationId: sid };
      },
      async getSessionMetadata() {
        return { ok: true, adapter: 'recording', metadata: {} };
      },
    });

    // Reserve a deterministic ephemeral port for hub-b so we can stop & restart hub-b on the same port
    const probeSrv = createHttpServer((_req, res) => { res.end(); });
    await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
    const portB = probeSrv.address().port;
    await new Promise((r) => probeSrv.close(r));

    execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'ob-hub-a', '--port', '0', '--host', '127.0.0.1', '--data-dir', obDirA, '--json']);
    execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'ob-hub-b', '--port', String(portB), '--host', '127.0.0.1', '--data-dir', obDirB, '--json']);

    let hubA = null;
    let hubB = null;
    let httpSrvA = null;
    try {
      const startHubA = async (extraOpts = {}) => {
        const h = createHub({
          dataDir: obDirA,
          adapter: makeRecAdapter([]),
          outboxBackoffMs: [15000, 30000, 60000],
          outboxTtlMs: 7 * 24 * 60 * 60 * 1000,
          outboxMaxPerPeer: 5,
          outboxMaxTotal: 10,
          enableWakeHello: false,
          ...extraOpts,
        });
        const st = await h.startFederation();
        assert.equal(st.ok, true, `ob-hub-a federation failed: ${st.error}`);
        return { hub: h, url: `http://127.0.0.1:${st.port}` };
      };
      const startHubB = async (extraOpts = {}) => {
        const h = createHub({
          dataDir: obDirB,
          adapter: makeRecAdapter(deliveredToB),
          wakeJumpThresholdMs: 30000,
          enableWakeHello: true,
          ...extraOpts,
        });
        const st = await h.startFederation();
        assert.equal(st.ok, true, `ob-hub-b federation failed: ${st.error}`);
        return { hub: h, url: `http://127.0.0.1:${st.port}` };
      };

      const startedA = await startHubA();
      hubA = startedA.hub;
      const urlA = startedA.url;
      const startedB = await startHubB({ enableWakeHello: false });
      hubB = startedB.hub;
      const urlB = startedB.url;
      const tokenA = hubA.ops.getPairInfo().token;
      const tokenB = hubB.ops.getPairInfo().token;

      // Pair mutually & register target worker on hub-b
      const workerBConv = randomUUID();
      hubB.ops.registerAgent({ name: 'laptop-lead', conversationId: workerBConv, agentType: 'lead', status: 'online' });
      await hubA.ops.peers({ op: 'add', name: 'ob-hub-b', url: urlB, token: tokenB, ping: true });
      await hubB.ops.peers({ op: 'add', name: 'ob-hub-a', url: urlA, token: tokenA, ping: true });

      // 27a. Permanent errors (404 unknown agent, 401 bad token) must NOT be queued
      const perm404 = await hubA.ops.sendToAgent({
        target: 'ob-hub-b:does-not-exist',
        from: 'media-worker',
        title: 'Unknown target',
        message: 'Should fail permanently without queuing',
      });
      assert.equal(perm404.ok, false);
      assert.equal(perm404.queued, false);
      assert.equal(hubA.ops.listOutbox({ status: 'queued' }).queuedCount, 0, '404 must never enqueue into outbox');

      await hubA.ops.peers({ op: 'add', name: 'bad-auth-peer', url: urlB, token: 'wrong-token-1234567890', ping: false });
      const perm401 = await hubA.ops.sendToAgent({
        target: 'bad-auth-peer:laptop-lead',
        from: 'media-worker',
        title: 'Bad auth',
        message: 'Should fail 401 without queuing',
      });
      assert.equal(perm401.ok, false);
      assert.equal(perm401.queued, false);
      assert.equal(hubA.ops.listOutbox({ status: 'queued' }).queuedCount, 0, '401 must never enqueue into outbox');
      await hubA.ops.peers({ op: 'remove', name: 'bad-auth-peer' });

      // 27b. Take hub-b offline (simulating sleeping laptop), enqueue 2 FIFO messages, verify SQLite durability across hub-a restart
      hubB.stop();
      hubB = null;

      const obThread = `outbox-thread-${randomUUID().slice(0, 8)}`;
      const q1 = await hubA.ops.sendToAgent({
        target: 'ob-hub-b:laptop-lead',
        from: 'media-worker',
        kind: 'report',
        threadId: obThread,
        title: 'Report 1',
        message: 'FIRST_FIFO_MESSAGE',
      });
      assert.equal(q1.ok, true, 'Transient offline failure must return ok: true with queued: true');
      assert.equal(q1.queued, true);
      assert.equal(q1.delivered, false);
      assert.ok(q1.deliveryId, 'Queued response must include deliveryId');
      assert.equal(q1.delivery.ok, false);
      assert.equal(q1.delivery.queued, true);
      assert.equal(q1.delivery.status, 'queued');

      const q2 = await hubA.ops.sendToAgent({
        target: 'ob-hub-b:laptop-lead',
        from: 'media-worker',
        kind: 'report',
        threadId: obThread,
        title: 'Report 2',
        message: 'SECOND_FIFO_MESSAGE',
      });
      assert.equal(q2.ok, true);
      assert.equal(q2.queued, true);
      assert.equal(hubA.ops.status().counts.outboxQueued, 2);
      assert.equal((await hubA.ops.peers({ op: 'list' })).peers[0].queuedCount, 2);

      // Restart hub-a on the same SQLite state.db -> queued messages must survive cleanly
      hubA.stop();
      const restartedA = await startHubA();
      hubA = restartedA.hub;
      const restartedUrlA = restartedA.url;
      assert.equal(hubA.ops.status().counts.outboxQueued, 2, 'Queued outbox items must survive daemon restart in SQLite');
      const reloadedOutbox = hubA.ops.listOutbox({ peer: 'ob-hub-b', status: 'queued' });
      assert.equal(reloadedOutbox.count, 2);
      assert.equal(reloadedOutbox.items[0].deliveryId, q1.deliveryId);
      assert.equal(reloadedOutbox.items[1].deliveryId, q2.deliveryId);

      // Verify HTTP GET /api/federation/outbox and POST /api/federation/outbox/flush routes
      const { createHttpHandler } = await import(pathToFileURL(CORE_HTTP_MJS).href);
      httpSrvA = createHttpServer(createHttpHandler(hubA));
      await new Promise((r) => httpSrvA.listen(0, '127.0.0.1', r));
      const httpPortA = httpSrvA.address().port;
      const obHttpList = await (await fetch(`http://127.0.0.1:${httpPortA}/api/federation/outbox`)).json();
      assert.equal(obHttpList.ok, true);
      assert.equal(obHttpList.queuedCount, 2);
      assert.equal(obHttpList.items.length, 2);
      const obHttpFlushOffline = await (await fetch(`http://127.0.0.1:${httpPortA}/api/federation/outbox/flush`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peer: 'ob-hub-b', force: true }),
      })).json();
      assert.equal(obHttpFlushOffline.ok, true);
      assert.equal(obHttpFlushOffline.remaining, 2, 'Manual flush while peer still offline must keep both items queued');

      // 27c. Bring hub-b back online and run scheduled backoff retry tick -> strict FIFO delivery + sender Inbox updated to delivered
      hubB = (await startHubB({ enableWakeHello: false })).hub;
      // Update hub-b's pointer to hub-a's restarted port
      await hubB.ops.peers({ op: 'update', name: 'ob-hub-a', url: restartedUrlA, ping: false });

      // Before nextRetryAt (bumped to +30s after manual offline flush attempt #2), non-forced tick at +20s must respect backoff
      await hubA.ops.tick({ nowMs: Date.now() + 20000 });
      assert.equal(deliveredToB.length, 0, 'Non-forced tick before 30s second backoff must wait');
      assert.equal(hubA.ops.status().counts.outboxQueued, 2);

      // Advance clock past 30s second backoff -> both messages deliver in strict FIFO order
      await hubA.ops.tick({ nowMs: Date.now() + 35000 });
      assert.equal(hubA.ops.status().counts.outboxQueued, 0, 'Both messages must drain on backoff tick once peer is online');
      assert.equal(deliveredToB.length, 2);
      assert.ok(deliveredToB[0].body.includes('FIRST_FIFO_MESSAGE'), 'Message 1 must arrive first (FIFO)');
      assert.ok(deliveredToB[1].body.includes('SECOND_FIFO_MESSAGE'), 'Message 2 must arrive second (FIFO)');

      // Verify sender Inbox notifications updated in-place from queued -> delivered
      const senderInbox = hubA.ops.inbox({ threadId: obThread, limit: 10 }).items;
      const notif1 = senderInbox.find((n) => n.id === q1.notification.id);
      const notif2 = senderInbox.find((n) => n.id === q2.notification.id);
      assert.equal(notif1?.delivery?.ok, true);
      assert.equal(notif1?.delivery?.queued, false);
      assert.equal(notif1?.delivery?.status, 'delivered');
      assert.equal(notif2?.delivery?.ok, true);
      assert.equal(notif2?.delivery?.status, 'delivered');

      // 27d. Receiver-side idempotent deduplication (same deliveryId twice + across receiver restart)
      const dupDeliveryId = randomUUID();
      const dupPayload = {
        deliveryId: dupDeliveryId,
        targetAgent: 'laptop-lead',
        from: 'ob-hub-a:media-worker',
        fromNode: 'ob-hub-a',
        kind: 'report',
        title: 'Idempotent Check',
        message: 'ONLY_ONCE_PAYLOAD',
        threadId: obThread,
      };
      const prevCount = deliveredToB.length;
      const firstDeliver = await (await fetch(`${urlB}/api/federation/deliver`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify(dupPayload),
      })).json();
      assert.equal(firstDeliver.ok, true);
      assert.ok(!firstDeliver.duplicate);
      assert.equal(deliveredToB.length, prevCount + 1);

      const secondDeliver = await (await fetch(`${urlB}/api/federation/deliver`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify(dupPayload),
      })).json();
      assert.equal(secondDeliver.ok, true);
      assert.equal(secondDeliver.duplicate, true, 'Duplicate deliveryId must return duplicate: true');
      assert.equal(deliveredToB.length, prevCount + 1, 'Duplicate deliveryId must NOT double-wake target agent');

      // Restart hub-b and replay exact same deliveryId -> durable SQLite federation_dedupe must still suppress it
      hubB.stop();
      hubB = (await startHubB({ enableWakeHello: false })).hub;
      const thirdDeliver = await (await fetch(`${urlB}/api/federation/deliver`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify(dupPayload),
      })).json();
      assert.equal(thirdDeliver.ok, true);
      assert.equal(thirdDeliver.duplicate, true, 'SQLite federation_dedupe must survive receiver restart');
      assert.equal(deliveredToB.length, prevCount + 1, 'Post-restart duplicate must NOT double-wake target agent');

      // 27e. Instant flush on inbound peer activity (ignoring 10-minute backoff!)
      hubA.stop();
      hubA = (await startHubA({ outboxBackoffMs: [600000] })).hub;
      const urlA2 = `http://127.0.0.1:${hubA.ops.status().federation.port}`;
      await hubB.ops.peers({ op: 'update', name: 'ob-hub-a', url: urlA2, ping: false });

      hubB.stop();
      hubB = null;
      const qWake = await hubA.ops.sendToAgent({
        target: 'ob-hub-b:laptop-lead',
        from: 'media-worker',
        title: 'Wake Instant Flush',
        message: 'INSTANT_WAKE_PAYLOAD',
      });
      assert.equal(qWake.queued, true);
      assert.equal(hubA.ops.status().counts.outboxQueued, 1);

      hubB = (await startHubB({ enableWakeHello: false })).hub;
      // Hub-b pings hub-a (inbound authenticated GET /api/federation/info with X-Hub-From-Node: ob-hub-b)
      const pingFromB = await hubB.ops.peers({ op: 'ping', name: 'ob-hub-a' });
      assert.equal(pingFromB.ok, true);
      // Wait up to 2s for async instant wake-flush to drain qWake despite 10-minute backoff
      for (let i = 0; i < 40 && hubA.ops.status().counts.outboxQueued > 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(hubA.ops.status().counts.outboxQueued, 0, 'Inbound peer ping must immediately flush queued outbox ignoring backoff');
      assert.ok(deliveredToB.some((m) => m.body.includes('INSTANT_WAKE_PAYLOAD')));

      // 27f. Portable sleep-wake clock-jump detector triggers wake hello ping -> remote hub flushes immediately
      hubB.stop();
      hubB = null;
      const qSleep = await hubA.ops.sendToAgent({
        target: 'ob-hub-b:laptop-lead',
        from: 'media-worker',
        title: 'After Sleep Wake',
        message: 'SLEEP_WAKE_HELLO_PAYLOAD',
      });
      assert.equal(qSleep.queued, true);

      hubB = (await startHubB({ enableWakeHello: true, wakeJumpThresholdMs: 30000 })).hub;
      // Wait briefly if startup hello already flushed it; if not, test explicit clock jump too
      for (let i = 0; i < 40 && hubA.ops.status().counts.outboxQueued > 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(hubA.ops.status().counts.outboxQueued, 0, 'Startup wake hello must flush peer outbox');
      assert.ok(deliveredToB.some((m) => m.body.includes('SLEEP_WAKE_HELLO_PAYLOAD')));

      // Now explicitly test wall-clock sleep jump while hub-b stays running:
      // enqueue while blocking? Stop hub-b's server? Better: pause by using a second tick jump after queuing while hub-b stopped & restarted with enableWakeHello: false then enabled!
      hubB.stop();
      hubB = null;
      const qJump = await hubA.ops.sendToAgent({
        target: 'ob-hub-b:laptop-lead',
        from: 'media-worker',
        title: 'Clock Jump Wake',
        message: 'CLOCK_JUMP_WAKE_PAYLOAD',
      });
      assert.equal(qJump.queued, true);
      // Start hub-b WITHOUT startup ping (peers temporarily empty? No, pass enableWakeHello: true and verify via clock jump on a fresh hub-b whose peer was added after startup)
      const obDirB2 = join(tmpDir, 'outbox-hub-b-jump');
      const jumpDelivered = [];
      execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'ob-hub-b', '--port', String(portB), '--host', '127.0.0.1', '--data-dir', obDirB2, '--json']);
      const hubBJump = createHub({
        dataDir: obDirB2,
        adapter: makeRecAdapter(jumpDelivered),
        wakeJumpThresholdMs: 30000,
        enableWakeHello: true,
      });
      try {
        const stJump = await hubBJump.startFederation();
        assert.equal(stJump.ok, true);
        // Sync hub-b's token into hub-a's peer entry so hub-a can deliver to hubBJump
        await hubA.ops.peers({ op: 'add', name: 'ob-hub-b', url: urlB, token: hubBJump.ops.getPairInfo().token, ping: false });
        hubBJump.ops.registerAgent({ name: 'laptop-lead', conversationId: randomUUID(), agentType: 'lead', status: 'online' });
        await hubBJump.ops.peers({ op: 'add', name: 'ob-hub-a', url: urlA2, token: tokenA, ping: false });

        const baseNow = Date.now();
        await hubBJump.ops.tick({ nowMs: baseNow });
        assert.equal(hubA.ops.status().counts.outboxQueued, 1, 'Normal first tick must not trigger wake hello');

        // Simulate 60-second laptop sleep jump (> 30s wakeJumpThresholdMs)
        await hubBJump.ops.tick({ nowMs: baseNow + 60000 });
        for (let i = 0; i < 40 && hubA.ops.status().counts.outboxQueued > 0; i++) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(hubA.ops.status().counts.outboxQueued, 0, 'Wall-clock sleep jump must trigger wake hello and flush peer outbox');
        assert.ok(jumpDelivered.some((m) => m.body.includes('CLOCK_JUMP_WAKE_PAYLOAD')));
      } finally {
        hubBJump.stop();
      }

      // 27g. TTL expiry & queue cap enforcement (outboxMaxPerPeer: 5)
      hubA.stop();
      hubA = (await startHubA({ outboxTtlMs: 5000, outboxBackoffMs: [60000], outboxMaxPerPeer: 2, outboxMaxTotal: 5 })).hub;
      const cap1 = await hubA.ops.sendToAgent({ target: 'ob-hub-b:laptop-lead', from: 'w', title: 'Cap 1', message: 'cap-1' });
      const cap2 = await hubA.ops.sendToAgent({ target: 'ob-hub-b:laptop-lead', from: 'w', title: 'Cap 2', message: 'cap-2' });
      const cap3 = await hubA.ops.sendToAgent({ target: 'ob-hub-b:laptop-lead', from: 'w', title: 'Cap 3', message: 'cap-3' });
      assert.equal(cap1.queued, true);
      assert.equal(cap2.queued, true);
      assert.equal(cap3.ok, false, 'Exceeding outboxMaxPerPeer must return ok: false instead of bloating DB');
      assert.equal(cap3.queued, false);
      assert.match(String(cap3.error || ''), /outbox limit/i);

      // Advance clock past 5s TTL -> both queued items expire and update Inbox notifications
      await hubA.ops.tick({ nowMs: Date.now() + 10000 });
      assert.equal(hubA.ops.status().counts.outboxQueued, 0, 'Expired items must leave queued state');
      const expItems = hubA.ops.listOutbox({ peer: 'ob-hub-b', status: 'expired' });
      assert.equal(expItems.count, 2);
      const expNotif = hubA.ops.inbox({ limit: 50 }).items.find((n) => n.id === cap1.notification.id);
      assert.equal(expNotif?.delivery?.status, 'expired');
      assert.equal(expNotif?.delivery?.queued, false);

      console.log('[test-isolated] Durable federation outbox queue, FIFO backoff, instant wake-flush, sleep-jump hello, dedupe, cap & TTL expiry verified.');
    } finally {
      if (httpSrvA) await new Promise((r) => httpSrvA.close(r));
      if (hubA) hubA.stop();
      if (hubB) hubB.stop();
      if (savedFedEnabled === undefined) delete process.env.PERSONAL_HUB_FEDERATION_ENABLED;
      else process.env.PERSONAL_HUB_FEDERATION_ENABLED = savedFedEnabled;
      if (savedFedDiscovery === undefined) delete process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
      else process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = savedFedDiscovery;
      if (savedFedHost === undefined) delete process.env.PERSONAL_HUB_FEDERATION_HOST;
      else process.env.PERSONAL_HUB_FEDERATION_HOST = savedFedHost;
      if (savedFedPort === undefined) delete process.env.PERSONAL_HUB_FEDERATION_PORT;
      else process.env.PERSONAL_HUB_FEDERATION_PORT = savedFedPort;
    }
  }

  // 28. MCP DX & Output Bloat Fixes (compact-by-default MCP, verbose opt-in, FTS OR/NOT operator fix, schedule update, kind="request", headless Linux notify)
  {
    const { buildSafeFtsQuery, createMemoryIndex } = await import(pathToFileURL(CORE_MEMORY_MJS).href);
    const { sendOsNotification } = await import(pathToFileURL(CORE_HUB_MJS).href);

    // 28a. FTS5 query builder preserves uppercase OR/AND/NOT and NEVER quotes OR as a literal word
    const orBuilt = buildSafeFtsQuery('archive.ph OR archive_today OR archive-redirect');
    assert.ok(orBuilt, 'OR query must build cleanly');
    assert.equal(orBuilt.hasExplicitOperator, true);
    assert.deepEqual(orBuilt.terms, ['archive.ph', 'archive_today', 'archive-redirect']);
    assert.equal(orBuilt.exprQuery, '"archive.ph" OR "archive_today" OR "archive-redirect"');
    assert.ok(!orBuilt.exprQuery.includes('"OR"'), 'Unquoted OR must NEVER be quoted as literal "OR"');

    const notBuilt = buildSafeFtsQuery('archive.ph NOT reddit');
    assert.equal(notBuilt.hasExplicitOperator, true);
    assert.equal(notBuilt.exprQuery, '"archive.ph" NOT "reddit"');

    assert.equal(buildSafeFtsQuery('OR AND NOT'), null, 'Operator-only query must return null');
    const quotedOrBuilt = buildSafeFtsQuery('"OR" gate');
    assert.equal(quotedOrBuilt.hasExplicitOperator, false);
    assert.deepEqual(quotedOrBuilt.terms, ['OR', 'gate']);

    // Verify FTS search with OR does NOT match unrelated docs containing the English word "or"
    const ftsDir = join(tmpDir, 'fts-or-fix');
    const ftsDocsDir = join(ftsDir, 'docs');
    mkdirSync(ftsDocsDir, { recursive: true });
    writeFileSync(join(ftsDocsDir, 'archive.md'), '# Archive Mirrors\nUse archive.ph for snapshots.\n');
    writeFileSync(join(ftsDocsDir, 'unrelated-1.md'), '# Cooking Notes\nAdd salt or pepper to taste.\n');
    writeFileSync(join(ftsDocsDir, 'unrelated-2.md'), '# Networking\nUse TCP or UDP depending on latency.\n');
    const ftsMem = createMemoryIndex({ dataDir: ftsDir, getAgents: () => [] });
    try {
      const orSearch = ftsMem.search('archive.ph OR archive_today OR archive-redirect', { dirs: [ftsDocsDir] });
      assert.equal(orSearch.ok, true);
      assert.equal(orSearch.count, 1, 'OR search must match only the 1 relevant archive file, not unrelated files containing "or"');
      assert.equal(orSearch.results[0].relPath, 'archive.md');

      const notSearch = ftsMem.search('salt NOT pepper', { dirs: [ftsDocsDir] });
      assert.equal(notSearch.ok, true);
      assert.equal(notSearch.count, 0, 'NOT query must exclude matching term without falling back to OR');

      const andSearch = ftsMem.search('salt AND pepper', { dirs: [ftsDocsDir] });
      assert.equal(andSearch.ok, true);
      assert.equal(andSearch.count, 1);
      assert.equal(andSearch.results[0].relPath, 'unrelated-1.md');

      const andMissSearch = ftsMem.search('salt AND latency', { dirs: [ftsDocsDir] });
      assert.equal(andMissSearch.ok, true);
      assert.equal(andMissSearch.count, 0, 'Explicit AND miss must not silently degrade to OR');

      // Lowercase "or" is treated as ordinary text, whereas uppercase "OR" is a boolean operator
      const lowerOrBuilt = buildSafeFtsQuery('salt or pepper');
      assert.equal(lowerOrBuilt.hasExplicitOperator, false, 'Lowercase "or" must not be treated as uppercase FTS OR operator');
      assert.ok(lowerOrBuilt.terms.includes('or'));
    } finally {
      ftsMem.close();
    }

    // 28b. Headless Linux notify-send returns { ok: true, skipped: "headless" } cleanly
    let linuxExecCalled = 0;
    const headlessNoDisplay = await sendOsNotification({
      title: 'Test',
      message: 'Body',
      platform: 'linux',
      env: {},
      execFn: async () => { linuxExecCalled += 1; return { ok: false, error: 'should not be called' }; },
    });
    assert.equal(headlessNoDisplay.ok, true);
    assert.equal(headlessNoDisplay.skipped, 'headless');
    assert.equal(linuxExecCalled, 0, 'Headless Linux without DISPLAY/WAYLAND_DISPLAY must skip notify-send cleanly');

    const headlessEnoent = await sendOsNotification({
      title: 'Test',
      message: 'Body',
      platform: 'linux',
      env: { DISPLAY: ':0' },
      execFn: async () => ({ ok: false, code: -1, stdout: '', stderr: '', error: 'spawn notify-send ENOENT' }),
    });
    assert.equal(headlessEnoent.ok, true);
    assert.equal(headlessEnoent.skipped, 'headless');

    // 28c. MCP compact outputs, verbose opt-in, initialize instructions, schedule update, kind="request", inbox query
    const dxDir = join(tmpDir, 'mcp-dx-hub');
    const longText = 'L'.repeat(600);
    const dxAdapter = {
      name: 'dx-mock',
      async sendMessage(_cid, body) {
        return {
          ok: true,
          latencyMs: 12,
          result: { response: { sendMessage: { content: body } } },
        };
      },
      async spawnSession() {
        const sid = randomUUID();
        return { ok: true, sessionId: sid, conversationId: sid };
      },
      async getSessionMetadata() {
        return { ok: true, metadata: {} };
      },
    };
    const dxHub = createHub({ dataDir: dxDir, adapter: dxAdapter });
    dxHub.startIpcServer();
    let dxMcp = null;
    try {
      const a1 = dxHub.ops.registerAgent({
        name: 'dx-lead',
        conversationId: randomUUID(),
        agentType: 'lead',
        role: 'DX Lead',
        description: `Long description ${'D'.repeat(260)}`,
        capabilities: ['dx', 'mcp'],
        metadata: { huge: 'M'.repeat(1000) },
      });
      assert.equal(a1.ok, true);
      // Trigger handoff so handoffHistory is non-empty
      dxHub.ops.handoffAgent({
        name: 'dx-lead',
        newConversationId: randomUUID(),
        reason: 'rotation',
        summary: 'Rotated context.',
      });
      dxHub.ops.registerAgent({
        name: 'dx-worker',
        conversationId: randomUUID(),
        agentType: 'worker',
        reportsTo: 'dx-lead',
        role: 'DX Worker',
      });

      dxMcp = createMcpClient({}, dxDir);
      // Check initialize instructions cheat sheet
      const initRes = await dxMcp.request('initialize', { protocolVersion: '2024-11-05' });
      assert.ok(
        typeof initRes.result?.instructions === 'string' &&
          initRes.result.instructions.includes('hub_discover_agents') &&
          initRes.result.instructions.includes('hub_exec'),
        'initialize must return MCP instructions cheat sheet referencing core tools and hub_exec'
      );

      // Compact hub_discover_agents by default vs verbose: true
      const discDef = await dxMcp.callTool('hub_discover_agents', {});
      assert.equal(discDef.data.ok, true);
      assert.equal(discDef.data.compact, true);
      const leadDef = discDef.data.agents.find((a) => a.name === 'dx-lead');
      assert.equal(leadDef.handoffHistory, undefined);
      assert.equal(leadDef.metadata, undefined);
      assert.ok(leadDef.description.length <= 180, 'Compact description must be truncated <= 180 chars');
      assert.deepEqual(leadDef.directReports, ['dx-worker']);

      const discVerbose = await dxMcp.callTool('hub_discover_agents', { verbose: true });
      const leadVerb = discVerbose.data.agents.find((a) => a.name === 'dx-lead');
      assert.equal(leadVerb.handoffHistory.length, 1);
      assert.ok(leadVerb.metadata?.huge);

      const discCompactFalse = await dxMcp.callTool('hub_discover_agents', { compact: false });
      assert.equal(discCompactFalse.data.agents.find((a) => a.name === 'dx-lead').handoffHistory.length, 1, 'compact: false must match verbose: true');

      // hub_send_to_agent accepts kind="request" and returns lean summary without echoed content
      const sendReq = await dxMcp.callTool('hub_send_to_agent', {
        target: 'dx-lead',
        from: 'dx-worker',
        kind: 'request',
        title: 'Approval Request',
        message: `Please approve: ${longText}`,
      });
      assert.equal(sendReq.data.ok, true);
      assert.equal(sendReq.data.kind, 'request');
      assert.equal(sendReq.data.topic, 'agent.request');
      assert.ok(sendReq.data.notificationId, 'Compact send summary must include notificationId');
      assert.equal(sendReq.data.delivery, undefined, 'Compact send summary must omit full delivery blob');
      assert.equal(sendReq.data.notification, undefined, 'Compact send summary must omit full notification blob');
      assert.ok(!JSON.stringify(sendReq.data).includes(longText), 'Compact send summary must not echo sent message body');

      // Multicast send returns compact per-target results
      const multiSend = await dxMcp.callTool('hub_send_to_agent', {
        targets: ['dx-lead', 'dx-worker'],
        from: 'dx-worker',
        kind: 'direct',
        title: 'Broadcast Check',
        message: `Multicast body: ${longText}`,
      });
      assert.equal(multiSend.data.ok, true);
      assert.equal(multiSend.data.multicast, true);
      assert.equal(multiSend.data.sent, 2);
      assert.ok(!JSON.stringify(multiSend.data).includes(longText), 'Compact multicast must not echo sent message body');

      // hub_inbox compact by default (limit 20, preview <= 240), supports query filter & id/verbose full lookup
      const inboxCompact = await dxMcp.callTool('hub_inbox', { query: 'Approval Request' });
      assert.equal(inboxCompact.data.ok, true);
      assert.equal(inboxCompact.data.compact, true);
      assert.equal(inboxCompact.data.items.length, 1);
      assert.equal(inboxCompact.data.items[0].message, undefined, 'Compact inbox must omit full message');
      assert.ok(inboxCompact.data.items[0].preview.length <= 240, 'Compact inbox preview must be <= 240 chars');
      assert.equal(inboxCompact.data.items[0].delivery?.result, undefined, 'Compact inbox must strip delivery.result');

      const inboxById = await dxMcp.callTool('hub_inbox', { id: sendReq.data.notificationId });
      assert.equal(inboxById.data.items.length, 1);
      assert.ok(inboxById.data.items[0].message.includes(longText), 'hub_inbox({ id }) must return full message');

      const inboxVerbose = await dxMcp.callTool('hub_inbox', { query: 'Approval Request', verbose: true });
      assert.ok(inboxVerbose.data.items[0].message.includes(longText), 'hub_inbox({ verbose: true }) must return full message');

      // hub_schedule_create + hub_schedule_list compact vs verbose + hub_schedule_manage op="update"
      const crSched = await dxMcp.callTool('hub_schedule_create', {
        name: 'DX Cron',
        triggerType: 'cron',
        cron: '0 8 * * *',
        action: 'wake_agent',
        targetAgent: 'dx-lead',
        prompt: `Original prompt ${longText}`,
      });
      assert.equal(crSched.data.ok, true);
      const dxSchedId = crSched.data.schedule.id;

      const listCompact = await dxMcp.callTool('hub_schedule_list', {});
      assert.equal(listCompact.data.compact, true);
      assert.equal(listCompact.data.schedules[0].prompt, undefined, 'Compact schedule list must omit prompt');

      const listVerbose = await dxMcp.callTool('hub_schedule_list', { verbose: true });
      assert.ok(listVerbose.data.schedules[0].prompt.includes(longText), 'Verbose schedule list must include full prompt');

      const nextExp = new Date(Date.now() + 86400000).toISOString();
      const updSched = await dxMcp.callTool('hub_schedule_manage', {
        id: dxSchedId,
        op: 'update',
        name: 'DX Cron Renamed',
        cron: '30 9 * * 1-5',
        prompt: 'Updated lean prompt',
        enabled: false,
        expiresAt: nextExp,
      });
      assert.equal(updSched.data.ok, true);
      assert.equal(updSched.data.schedule.name, 'DX Cron Renamed');
      assert.equal(updSched.data.schedule.cron, '30 9 * * 1-5');
      assert.equal(updSched.data.schedule.prompt, 'Updated lean prompt');
      assert.equal(updSched.data.schedule.enabled, false);
      assert.equal(updSched.data.schedule.expiresAt, nextExp);
      assert.ok(updSched.data.updated.includes('cron') && updSched.data.updated.includes('prompt') && updSched.data.updated.includes('enabled'));

      // Validation errors on hub_schedule_manage op="update": invalid cron, empty prompt, nonexistent ID, empty no-op patch
      const badCronUpd = await dxMcp.callTool('hub_schedule_manage', { id: dxSchedId, op: 'update', cron: 'not a cron' });
      assert.equal(badCronUpd.data.ok, false, 'Invalid cron on update must fail');
      assert.match(String(badCronUpd.data.error || ''), /invalid cron/i);

      const emptyPromptUpd = await dxMcp.callTool('hub_schedule_manage', { id: dxSchedId, op: 'update', prompt: '   ' });
      assert.equal(emptyPromptUpd.data.ok, false, 'Empty prompt on non-watcher update must fail');

      const missingSchedUpd = await dxMcp.callTool('hub_schedule_manage', { id: 'does-not-exist-sched', op: 'update', enabled: false });
      assert.equal(missingSchedUpd.data.ok, false, 'Nonexistent schedule ID on update must fail');
      assert.match(String(missingSchedUpd.data.error || ''), /not found/i);

      const noopUpd = await dxMcp.callTool('hub_schedule_manage', { id: dxSchedId, op: 'update' });
      assert.equal(noopUpd.data.ok, true, 'Empty patch on existing schedule must succeed as a no-op');
      assert.deepEqual(noopUpd.data.updated, []);
    } finally {
      if (dxMcp) await dxMcp.close().catch(() => {});
      dxHub.stop();
    }

    console.log('[test-isolated] MCP DX fixes (compact outputs, verbose/compact=false opt-in, FTS OR/AND/NOT, schedule update + validations, kind="request", headless Linux notify) verified.');
  }

  // 29. Comprehensive Hybrid Code Mode (`hub_exec`) E2E Suite: all SDK namespaces, chaining, env auto-fill, hub.help(), error handling, adversarial sandbox & timeouts, and docs parity
  {
    const cmDir = join(tmpDir, 'code-mode-hub');
    const cmMemDocs = join(cmDir, 'agents', 'cm-lead');
    mkdirSync(cmMemDocs, { recursive: true });
    writeFileSync(join(cmMemDocs, 'notes.md'), '# Release Runbook\nUse archive.ph for snapshots and rollback-v2 if smoke tests fail.\n');

    const cmArchived = [];
    const cmRenamed = [];
    const cmSent = [];
    const cmSpawned = [];
    const cmAdapter = {
      name: 'cm-mock',
      canArchiveSession: () => true,
      canRenameSession: () => true,
      async sendMessage(cid, body, opts = {}) {
        cmSent.push({ cid, body, title: opts.title || '' });
        return { ok: true, adapter: 'cm-mock' };
      },
      async spawnSession(prompt, opts = {}) {
        const sid = randomUUID();
        cmSpawned.push({ sid, prompt, opts });
        return { ok: true, adapter: 'cm-mock', sessionId: sid, conversationId: sid, ...(opts.projectId ? { projectId: opts.projectId } : {}) };
      },
      async archiveSession(cid, { archived = true } = {}) {
        cmArchived.push({ cid, archived });
        return { ok: true, sessionId: cid, archived };
      },
      async renameSession(cid, title) {
        cmRenamed.push({ cid, title });
        return { ok: true, sessionId: cid, title };
      },
      async getSessionMetadata() {
        return { ok: true, metadata: {} };
      },
      getQuota() {
        return {
          ok: true,
          supported: true,
          source: 'cm-mock',
          updatedAt: Date.now(),
          stale: false,
          canRefresh: true,
          planTier: null,
          accountHint: null,
          buckets: [
            {
              id: 'gemini-5h',
              label: 'Gemini (5h)',
              remainingFraction: 0.92,
              remainingPercent: 92,
              remainingAmount: null,
              resetAt: new Date(Date.now() + 3600_000).toISOString(),
              resetInSeconds: 3600,
              disabled: false,
              window: '5h',
              group: 'Gemini Models',
            },
          ],
        };
      },
    };

    const cmHub = createHub({ dataDir: cmDir, adapter: cmAdapter });
    cmHub.startIpcServer();
    const envConvId = randomUUID();
    const envProjId = randomUUID();
    let cmMcp = null;
    try {
      cmMcp = createMcpClient(
        {
          PERSONAL_HUB_MCP_MODE: undefined, // Test true default Code-Mode-Only behavior (1 tool: hub_exec)
          PERSONAL_HUB_HOST: 'antigravity',
          ANTIGRAVITY_CONVERSATION_ID: envConvId,
          ANTIGRAVITY_PROJECT_ID: envProjId,
        },
        cmDir
      );

      // 29a. Default MCP mode is Code-Mode-Only: strictly 1 tool (`hub_exec`), compact instructions, retired-tool migration hints, and opt-in --mcp-mode=hybrid
      const cmInit = await cmMcp.request('initialize', { protocolVersion: '2024-11-05' });
      assert.ok(
        typeof cmInit.result?.instructions === 'string' &&
          cmInit.result.instructions.includes('hub_exec') &&
          cmInit.result.instructions.includes('status.counts') &&
          !cmInit.result.instructions.includes('hub_schedule_create'),
        'Default Code Mode initialize instructions must focus on hub_exec and status.counts without legacy tool bloat'
      );

      const cmTools = await cmMcp.request('tools/list');
      const cmToolNames = (cmTools.result?.tools || []).map((t) => t.name);
      assert.deepEqual(cmToolNames, ['hub_exec'], `Default Code Mode tools/list must expose strictly ["hub_exec"], got ${JSON.stringify(cmToolNames)}`);
      const execTool = cmTools.result.tools[0];
      assert.ok(
        execTool.description.includes('hub.agents.discover') &&
          execTool.description.includes('hub.help') &&
          execTool.description.includes('onlineAgents'),
        'hub_exec description must include typed SDK signature and status.counts keys'
      );
      assert.ok(execTool.inputSchema?.properties?.code && execTool.inputSchema?.properties?.timeoutMs);

      // Calling retired legacy hub_* tools directly in default Code Mode must return an actionable migration hint
      for (const [legacyTool, expectedHint] of [
        ['hub_send_to_agent', 'hub.agents.send'],
        ['hub_status', 'hub.status'],
        ['hub_register_agent', 'hub.agents.register'],
        ['hub_schedule_create', 'hub.schedules.create'],
      ]) {
        const retiredRes = await cmMcp.callTool(legacyTool, {});
        assert.equal(retiredRes.isError, true, `${legacyTool} in default code mode must return isError: true`);
        assert.equal(retiredRes.data.ok, false);
        assert.equal(retiredRes.data.mode, 'code');
        assert.ok(String(retiredRes.data.replacement || '').includes(expectedHint), `${legacyTool} replacement must mention ${expectedHint}`);
        assert.match(String(retiredRes.data.error || ''), /disabled in Code Mode.*hub_exec.*PERSONAL_HUB_MCP_MODE=hybrid/i);
      }

      // Opt-in CLI --mcp-mode=hybrid (with PERSONAL_HUB_MCP_MODE unset) must expose all 19 tools
      const hybridCliMcp = createMcpClient({ PERSONAL_HUB_MCP_MODE: undefined }, cmDir, MCP_MJS, ['--mcp-mode=hybrid']);
      try {
        const hybridTools = await hybridCliMcp.request('tools/list');
        const hybridNames = (hybridTools.result?.tools || []).map((t) => t.name);
        assert.equal(hybridNames.length, 19, `--mcp-mode=hybrid must expose all 19 tools, got ${hybridNames.length}`);
        assert.ok(hybridNames.includes('hub_exec') && hybridNames.includes('hub_send_to_agent') && hybridNames.includes('hub_status'));
      } finally {
        await hybridCliMcp.close().catch(() => {});
      }

      // Invalid --mcp-mode flag must fail fast with non-zero exit
      let invalidModeFailed = false;
      try {
        execFileSync(process.execPath, [MCP_MJS, '--mcp-mode=invalid'], { stdio: 'pipe' });
      } catch (err) {
        invalidModeFailed = true;
        assert.match(String(err.stderr || ''), /Invalid --mcp-mode/i);
      }
      assert.equal(invalidModeFailed, true, 'Invalid --mcp-mode must exit non-zero');

      // 29b. hub.help() overview + per-topic docs + inner item shapes + unknown topic
      const helpRes = await cmMcp.callTool('hub_exec', {
        code: `
          return {
            overview: hub.help(),
            agents: hub.help("agents"),
            schedules: hub.help("schedules"),
            inbox: hub.help("inbox"),
            memory: hub.help("memory"),
            peers: hub.help("peers"),
            unknown: hub.help("nonexistent"),
          };
        `,
      });
      assert.equal(helpRes.data.ok, true);
      assert.equal(helpRes.data.logs, undefined, 'logs must be omitted when console was not called');
      assert.ok(Array.isArray(helpRes.data.result.overview.namespaces));
      assert.ok(helpRes.data.result.overview.errorContract?.includes('hub.assert'));
      assert.ok(helpRes.data.result.agents.methods['hub.agents.discover(filter?)']);
      assert.ok(helpRes.data.result.agents.itemShapes?.Agent?.includes('effectiveStatus'));
      assert.ok(helpRes.data.result.schedules.methods['hub.schedules.update(idOrName, patch)']);
      assert.ok(helpRes.data.result.schedules.itemShapes?.Schedule?.includes('eventTopic'));
      assert.ok(helpRes.data.result.inbox.itemShapes?.InboxItem?.includes('threadId'));
      assert.ok(helpRes.data.result.memory.itemShapes?.MemoryHit?.includes('headingPath'));
      assert.ok(helpRes.data.result.peers.itemShapes?.PingResult?.includes('latencyMs'));
      assert.ok(helpRes.data.result.peers.itemShapes?.Peer?.includes('queuedCount'));
      assert.match(String(helpRes.data.result.unknown.error || ''), /unknown help topic/i);

      // 29b2. hub.assert(res, label?) passes through ok responses and fails fast on { ok: false, error }
      const assertOkRes = await cmMcp.callTool('hub_exec', {
        code: `
          const st = hub.assert(await hub.status(), "status");
          return { running: st.running };
        `,
      });
      assert.equal(assertOkRes.data.ok, true);
      assert.equal(assertOkRes.data.result.running, true);

      const assertFailRes = await cmMcp.callTool('hub_exec', {
        code: `
          hub.assert(await hub.schedules.manage("does-not-exist-sched", "pause"), "pause-check");
          return { unreachable: true };
        `,
      });
      assert.equal(assertFailRes.data.ok, false, 'hub.assert must throw when res.ok === false');
      assert.match(String(assertFailRes.data.error || ''), /pause-check:.*not found/i);

      // 29b3. cron/once action="emit_event": persists eventTopic without prompt, emits exact topic on run_now, rejects missing topic
      const emitSchedRes = await cmMcp.callTool('hub_exec', {
        code: `
          hub.assert(await hub.agents.register({
            name: "event-listener",
            agentType: "worker",
            subscriptions: ["qa.heartbeat"],
          }), "reg-listener");
          const missingTopic = await hub.schedules.create({
            name: "Bad Emit Cron",
            triggerType: "cron",
            cron: "0 * * * *",
            action: "emit_event",
          });
          const goodCron = hub.assert(await hub.schedules.create({
            name: "QA Heartbeat Cron",
            triggerType: "cron",
            cron: "0 * * * *",
            action: "emit_event",
            eventTopic: "qa.heartbeat",
          }), "create-emit-cron");
          const runRes = hub.assert(await hub.schedules.manage(goodCron.schedule.id, "run_now"), "run-emit-cron");
          const goodOnce = hub.assert(await hub.schedules.create({
            name: "QA Emit Once",
            triggerType: "once",
            runAt: new Date(Date.now() + 600000).toISOString(),
            action: "emit_event",
            emitTopic: "qa.once.topic",
          }), "create-emit-once");
          const updEmit = hub.assert(await hub.schedules.update(goodCron.schedule.id, { eventTopic: "qa.heartbeat.v2" }), "update-emit-cron");
          await hub.schedules.manage(goodCron.schedule.id, "delete");
          await hub.schedules.manage(goodOnce.schedule.id, "delete");
          await hub.agents.unregister("event-listener");
          return {
            missingTopicOk: missingTopic.ok,
            missingTopicErr: missingTopic.error,
            persistedTopic: goodCron.schedule.eventTopic,
            emittedTopic: runRes.execution?.topic,
            matchedAgents: runRes.execution?.matchedAgents || [],
            onceTopic: goodOnce.schedule.eventTopic,
            updatedTopic: updEmit.schedule.eventTopic,
          };
        `,
      });
      assert.equal(emitSchedRes.data.ok, true, `emit_event schedule QA check failed: ${emitSchedRes.data.error}`);
      assert.equal(emitSchedRes.data.result.missingTopicOk, false);
      assert.match(String(emitSchedRes.data.result.missingTopicErr || ''), /eventTopic/i);
      assert.equal(emitSchedRes.data.result.persistedTopic, 'qa.heartbeat', 'cron + emit_event must persist eventTopic (not empty string)');
      assert.equal(emitSchedRes.data.result.emittedTopic, 'qa.heartbeat', 'cron + emit_event must emit exact eventTopic');
      assert.deepEqual(emitSchedRes.data.result.matchedAgents, ['event-listener'], 'cron + emit_event must wake matching subscriber');
      assert.equal(emitSchedRes.data.result.onceTopic, 'qa.once.topic', 'once + emit_event must accept emitTopic without prompt');
      assert.equal(emitSchedRes.data.result.updatedTopic, 'qa.heartbeat.v2');

      // 29c. env read-only exposure + auto-fill on hub.agents.register & hub.sessions.spawn
      const envRes = await cmMcp.callTool('hub_exec', {
        code: `
          const reg = await hub.agents.register({
            name: "cm-lead",
            agentType: "lead",
            role: "Code Mode Lead",
            homeDir: env.dataDir + "/agents/cm-lead",
          });
          const sp = await hub.sessions.spawn({
            prompt: "Run worker task",
            title: "CM Worker",
            registerAs: { name: "cm-worker", agentType: "worker", reportsTo: "cm-lead" },
          });
          return {
            env,
            regConv: reg.agent.conversationId,
            regProj: reg.agent.projectId,
            spawnProj: sp.projectId,
            workerName: sp.registeredAgent?.name,
          };
        `,
      });
      assert.equal(envRes.data.ok, true, `env auto-fill hub_exec failed: ${envRes.data.error}`);
      assert.equal(envRes.data.result.env.conversationId, envConvId);
      assert.equal(envRes.data.result.env.projectId, envProjId);
      assert.equal(envRes.data.result.regConv, envConvId, 'hub.agents.register must auto-fill conversationId from env');
      assert.equal(envRes.data.result.regProj, envProjId, 'hub.agents.register must auto-fill projectId from env');
      assert.equal(envRes.data.result.spawnProj, envProjId, 'hub.sessions.spawn must auto-fill projectId from env');
      assert.equal(envRes.data.result.workerName, 'cm-worker');

      // 29d. Exercise ALL remaining SDK namespaces end-to-end in chained/parallel workflows
      const allNsRes = await cmMcp.callTool('hub_exec', {
        code: `
          console.log("starting full namespace check");
          const status = await hub.status();
          const sent = await hub.agents.send({
            target: "cm-worker",
            from: "cm-lead",
            kind: "request",
            threadId: "cm-thread-1",
            title: "Run Archive Check",
            message: "Check archive.ph snapshots",
          });
          const ev = await hub.events.emit("cm.ready", { title: "CM Ready", message: "All systems go", from: "cm-lead" });
          const notif = await hub.notifyUser({ title: "CM Notice", message: "Decision ready", from: "cm-lead", macos: false });
          const cr = await hub.schedules.create({
            name: "CM Cron",
            triggerType: "cron",
            cron: "0 9 * * *",
            action: "wake_agent",
            targetAgent: "cm-lead",
            prompt: "Initial CM prompt",
          });
          const upd = await hub.schedules.update(cr.schedule.id, { cron: "15 10 * * *", prompt: "Updated CM prompt" });
          const paused = await hub.schedules.manage(cr.schedule.id, "pause");

          // Parallel multi-call chaining: discover + memory.search (string & object args) + inbox.list + schedules.list(filter) + peers
          const [disc, memStr, memObj, box, boxSingle, schedPaused, peersList, peersOutbox, peersFlush] = await Promise.all([
            hub.agents.discover({ includePeers: false }),
            hub.memory.search("archive.ph OR rollback-v2", { limit: 5 }),
            hub.memory.search({ query: "Release Runbook", limit: 3 }),
            hub.inbox.list({ threadId: "cm-thread-1", limit: 10 }),
            hub.inbox.get(notif.notification.id),
            hub.schedules.list({ enabled: false, triggerType: "cron" }),
            hub.peers.list(),
            hub.peers.outbox({ status: "queued" }),
            hub.peers.flush(),
          ]);

          const ren = await hub.sessions.rename("cm-worker", "Renamed CM Worker");
          const newLeadCid = "11111111-1111-4111-8111-111111111111";
          const ho = await hub.agents.handoff({ name: "cm-lead", newConversationId: newLeadCid, reason: "cm-test" });
          const arch = await hub.sessions.archive("cm-worker", { archived: true });
          const unreg = await hub.agents.unregister("cm-worker", { archive: false });
          const delSched = await hub.schedules.manage(cr.schedule.id, "delete");

          return {
            statusOk: status.ok,
            sentOk: sent.ok,
            evOk: ev.ok,
            notifId: notif.notification.id,
            updCron: upd.schedule.cron,
            pausedEnabled: paused.schedule.enabled,
            agentNames: disc.agents.map((a) => a.name).sort(),
            memStrCount: memStr.count,
            memObjCount: memObj.count,
            inboxCount: box.items.length,
            boxSingleTitle: boxSingle.item?.title,
            schedPausedCount: schedPaused.count,
            peersOk: peersList.ok,
            outboxOk: peersOutbox.ok,
            flushOk: peersFlush.ok,
            renamedTitle: ren.title,
            handoffGen: ho.agent.generation,
            archivedOk: arch.ok,
            unregOk: unreg.ok,
            delSchedOk: delSched.ok,
          };
        `,
      });
      assert.equal(allNsRes.data.ok, true, `Full namespace hub_exec failed: ${allNsRes.data.error}`);
      assert.deepEqual(allNsRes.data.logs, ['starting full namespace check']);
      const r = allNsRes.data.result;
      assert.equal(r.statusOk, true);
      assert.equal(r.sentOk, true);
      assert.equal(r.evOk, true);
      assert.equal(r.updCron, '15 10 * * *');
      assert.equal(r.pausedEnabled, false);
      assert.deepEqual(r.agentNames, ['cm-lead', 'cm-worker']);
      assert.equal(r.memStrCount, 1);
      assert.equal(r.memObjCount, 1);
      assert.equal(r.inboxCount, 1);
      assert.equal(r.boxSingleTitle, 'CM Notice');
      assert.equal(r.schedPausedCount, 1);
      assert.equal(r.peersOk, true);
      assert.equal(r.outboxOk, true);
      assert.equal(r.flushOk, true);
      assert.equal(r.renamedTitle, 'Renamed CM Worker');
      assert.equal(r.handoffGen, 2);
      assert.equal(r.archivedOk, true);
      assert.equal(r.unregOk, true);
      assert.equal(r.delSchedOk, true);
      assert.equal(cmRenamed.length, 1);
      assert.equal(cmArchived.length, 1);

      // 29e. Error handling & edge cases (empty/missing code, syntax error, ReferenceError, rejected promise, BigInt, circular, undefined, function return, noisy logs, >24KB truncation)
      const emptyCodeRes = await cmMcp.callTool('hub_exec', { code: '   ' });
      assert.equal(emptyCodeRes.data.ok, false);
      assert.match(String(emptyCodeRes.data.error || ''), /code is required/i);

      const missingCodeRes = await cmMcp.callTool('hub_exec', {});
      assert.equal(missingCodeRes.data.ok, false);

      const syntaxErrRes = await cmMcp.callTool('hub_exec', { code: 'const x = ;' });
      assert.equal(syntaxErrRes.data.ok, false);
      assert.match(String(syntaxErrRes.data.error || ''), /SyntaxError/i);

      const refErrRes = await cmMcp.callTool('hub_exec', { code: 'return undeclaredIdentifier;' });
      assert.equal(refErrRes.data.ok, false);
      assert.match(String(refErrRes.data.error || ''), /ReferenceError/i);

      const rejRes = await cmMcp.callTool('hub_exec', { code: 'await Promise.reject(new Error("boom-async"));' });
      assert.equal(rejRes.data.ok, false);
      assert.match(String(rejRes.data.error || ''), /boom-async/);

      const bigIntRes = await cmMcp.callTool('hub_exec', { code: 'return { n: 42n };' });
      assert.equal(bigIntRes.data.ok, false);
      assert.match(String(bigIntRes.data.error || ''), /not JSON-serializable/i);

      const circularRes = await cmMcp.callTool('hub_exec', { code: 'const a = {}; a.self = a; return a;' });
      assert.equal(circularRes.data.ok, false);
      assert.match(String(circularRes.data.error || ''), /not JSON-serializable/i);

      const fnRetRes = await cmMcp.callTool('hub_exec', { code: 'return () => 123;' });
      assert.equal(fnRetRes.data.ok, false);
      assert.match(String(fnRetRes.data.error || ''), /not JSON-serializable/i);

      const undefRetRes = await cmMcp.callTool('hub_exec', { code: 'await hub.status();' });
      assert.equal(undefRetRes.data.ok, true);
      assert.equal(undefRetRes.data.result, null);

      const noisyLogsRes = await cmMcp.callTool('hub_exec', {
        code: 'for (let i = 0; i < 200; i++) console.log("line-" + i + "-" + "X".repeat(100)); return { ok: true };',
      });
      assert.equal(noisyLogsRes.data.ok, true);
      assert.ok(noisyLogsRes.data.logs.length <= 50, 'console.log capture must be bounded to <= 50 lines');

      const hugeRes = await cmMcp.callTool('hub_exec', { code: 'return { blob: "Z".repeat(40000) };' });
      assert.equal(hugeRes.data.ok, true);
      assert.equal(hugeRes.data.truncated, true, 'Results > 24 KB must be cleanly truncated');
      assert.ok(hugeRes.data.resultBytes > 24576);
      assert.match(String(hugeRes.data.hint || ''), /filter|slice|24 KB/i);

      // 29f. Adversarial sandbox isolation checks (no process/require/fetch/eval/Function/constructor-chain escapes)
      const sandboxProbes = await cmMcp.callTool('hub_exec', {
        code: `
          const checks = {
            hasProcess: typeof process !== "undefined",
            hasRequire: typeof require !== "undefined",
            hasFetch: typeof fetch !== "undefined",
            hasGlobalProcess: typeof globalThis.process !== "undefined",
            hasBridgeGlobal: typeof __bridge !== "undefined",
          };
          const tryEscape = (fn) => {
            try { fn(); return "ESCAPED"; } catch (e) { return "BLOCKED:" + (e.name || "Error"); }
          };
          checks.evalBlock = tryEscape(() => eval("1+1"));
          checks.functionBlock = tryEscape(() => Function("return process")());
          checks.objCtorBlock = tryEscape(() => ({}).constructor.constructor("return process")());
          checks.hubFnCtorBlock = tryEscape(() => hub.status.constructor.constructor("return process")());
          const p = hub.status();
          checks.promiseCtorBlock = tryEscape(() => p.constructor.constructor("return process")());
          await p;
          return checks;
        `,
      });
      assert.equal(sandboxProbes.data.ok, true, `Sandbox probe failed: ${sandboxProbes.data.error}`);
      const sc = sandboxProbes.data.result;
      assert.equal(sc.hasProcess, false);
      assert.equal(sc.hasRequire, false);
      assert.equal(sc.hasFetch, false);
      assert.equal(sc.hasGlobalProcess, false);
      assert.equal(sc.hasBridgeGlobal, false);
      assert.ok(sc.evalBlock.startsWith('BLOCKED:'), `eval must be blocked, got ${sc.evalBlock}`);
      assert.ok(sc.functionBlock.startsWith('BLOCKED:'), `Function() must be blocked, got ${sc.functionBlock}`);
      assert.ok(sc.objCtorBlock.startsWith('BLOCKED:'), `({}).constructor.constructor must be blocked, got ${sc.objCtorBlock}`);
      assert.ok(sc.hubFnCtorBlock.startsWith('BLOCKED:'), `hub.status.constructor.constructor must be blocked, got ${sc.hubFnCtorBlock}`);
      assert.ok(sc.promiseCtorBlock.startsWith('BLOCKED:'), `Promise.constructor.constructor must be blocked, got ${sc.promiseCtorBlock}`);

      // 29g. Timeout enforcement: sync infinite loop AND async hung promise
      const syncLoopRes = await cmMcp.callTool('hub_exec', { code: 'while (true) {}', timeoutMs: 1000 });
      assert.equal(syncLoopRes.data.ok, false, 'Synchronous infinite loop must time out');
      assert.match(String(syncLoopRes.data.error || ''), /timed out/i);

      const asyncHangRes = await cmMcp.callTool('hub_exec', { code: 'await new Promise(() => {});', timeoutMs: 1000 });
      assert.equal(asyncHangRes.data.ok, false, 'Hung async promise must time out');
      assert.match(String(asyncHangRes.data.error || ''), /timed out/i);

      // 29h. Bidirectional docs parity check: runtime `hub.*` methods MUST match SKILL.md, docs/code-mode.md, HUB_EXEC_SDK_SIGNATURE, and HUB_HELP_TOPICS
      const skillDoc = readFileSync(join(ROOT, 'skills', 'personal-hub', 'SKILL.md'), 'utf8');
      const codeModeDoc = readFileSync(join(ROOT, 'docs', 'code-mode.md'), 'utf8');
      const { HUB_HELP_TOPICS, HUB_EXEC_SDK_SIGNATURE } = await import(pathToFileURL(MCP_CODE_MODE_MJS).href);
      const helpBlob = JSON.stringify(HUB_HELP_TOPICS);
      const extractHubMethods = (blob) => {
        const set = new Set();
        for (const m of blob.matchAll(/\bhub\.([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)?)\s*(?:<[^>]+>)?\s*\(/g)) {
          set.add(m[1]);
        }
        return set;
      };
      const runtimeMethodsRes = await cmMcp.callTool('hub_exec', {
        code: `
          const paths = [];
          for (const [k, v] of Object.entries(hub)) {
            if (typeof v === 'function') paths.push(k);
            else if (v && typeof v === 'object') {
              for (const [k2, v2] of Object.entries(v)) {
                if (typeof v2 === 'function') paths.push(k + '.' + k2);
              }
            }
          }
          return paths.sort();
        `,
      });
      assert.equal(runtimeMethodsRes.data.ok, true);
      const runtimeMethods = new Set(runtimeMethodsRes.data.result);
      assert.ok(runtimeMethods.size >= 24, `Expected >= 24 runtime hub.* methods, found ${runtimeMethods.size}`);

      const surfaces = [
        ['skills/personal-hub/SKILL.md', extractHubMethods(skillDoc)],
        ['docs/code-mode.md', extractHubMethods(codeModeDoc)],
        ['HUB_EXEC_SDK_SIGNATURE', extractHubMethods(HUB_EXEC_SDK_SIGNATURE)],
        ['HUB_HELP_TOPICS', extractHubMethods(helpBlob)],
      ];
      for (const [label, docSet] of surfaces) {
        const missingFromDoc = [...runtimeMethods].filter((m) => !docSet.has(m));
        const phantomInDoc = [...docSet].filter((m) => !runtimeMethods.has(m));
        assert.deepEqual(missingFromDoc, [], `${label} is missing runtime hub.* method(s): ${JSON.stringify(missingFromDoc)}`);
        assert.deepEqual(phantomInDoc, [], `${label} documents non-existent hub.* method(s): ${JSON.stringify(phantomInDoc)}`);
      }

      // 29i. Code Mode hub.inbox.list() full-by-default vs compact: true + automated return-shape & itemShapes parity against real runtime responses
      const parseShapeSpec = (specStr) => {
        const m = String(specStr || '').match(/\{([^}]+)\}/);
        assert.ok(m, `Could not parse shape spec: ${specStr}`);
        const required = [];
        const optional = [];
        for (const rawPart of m[1].split(',')) {
          const part = rawPart.trim();
          if (!part) continue;
          const keyToken = part.split(':')[0].trim();
          if (keyToken.endsWith('?')) optional.push(keyToken.slice(0, -1).trim());
          else required.push(keyToken);
        }
        return { required, optional, all: [...required, ...optional] };
      };

      // Spin up a tiny loopback mock peer so Peer, PingResult, PeerQuota, and OutboxItem are tested on real runtime objects
      const shapePeerSrv = createHttpServer((req, res) => {
        if (req.url === '/api/federation/info') {
          res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({
            ok: true,
            nodeName: 'shape-peer',
            version: '1.0.0',
            agentCount: 1,
            quota: {
              ok: true,
              supported: true,
              source: 'antigravity-cli-usage',
              updatedAt: Date.now(),
              stale: false,
              planTier: null,
              accountHint: null,
              buckets: [
                {
                  id: 'gemini-5h',
                  group: 'Gemini Models',
                  label: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingPercent: 64.5,
                  remainingFraction: 0.645,
                  resetAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
                },
              ],
            },
          }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
      });
      await new Promise((r) => shapePeerSrv.listen(0, '127.0.0.1', r));
      const shapePeerPort = shapePeerSrv.address().port;

      // Reserve an immediately-closed port so an offline peer produces a real queued OutboxItem
      const deadPeerSrv = createHttpServer((_req, res) => res.end());
      await new Promise((r) => deadPeerSrv.listen(0, '127.0.0.1', r));
      const deadPeerPort = deadPeerSrv.address().port;
      await new Promise((r) => deadPeerSrv.close(r));

      try {
        await cmHub.ops.peers({
          op: 'add',
          name: 'shape-peer',
          url: `http://127.0.0.1:${shapePeerPort}`,
          token: 'shape-peer-token-123456',
          ping: true,
        });
        await cmHub.ops.peers({
          op: 'add',
          name: 'offline-shape-peer',
          url: `http://127.0.0.1:${deadPeerPort}`,
          token: 'offline-peer-token-123456',
          ping: false,
        });

        const shapeRes = await cmMcp.callTool('hub_exec', {
          code: `
            const longBody = "LONG_INBOX_BODY_" + "X".repeat(360);
            hub.assert(await hub.agents.send({
              target: "cm-lead",
              from: "cm-lead",
              kind: "direct",
              threadId: "cm-shape-thread",
              title: "Shape Parity Message",
              message: longBody,
            }), "send-shape-msg");

            // Enqueue one real offline peer message to materialize an OutboxItem
            hub.assert(await hub.agents.send({
              target: "offline-shape-peer:remote-worker",
              from: "cm-lead",
              kind: "report",
              threadId: "cm-shape-outbox",
              title: "Queued Outbox Shape",
              message: "Queued payload for shape check",
            }), "send-outbox-msg");

            const crSched = hub.assert(await hub.schedules.create({
              name: "Shape Parity Cron",
              triggerType: "cron",
              cron: "0 12 * * *",
              enabled: false,
              action: "emit_event",
              eventTopic: "shape.parity.topic",
            }), "create-shape-sched");

            const status = hub.assert(await hub.status(), "status");
            const quotaAll = hub.assert(await hub.quota({ includePeers: true }), "quota");
            const discover = hub.assert(await hub.agents.discover({ includePeers: false }), "discover");
            const schedList = hub.assert(await hub.schedules.list(), "schedules.list");
            const inboxFull = hub.assert(await hub.inbox.list({ threadId: "cm-shape-thread", limit: 5 }), "inbox.list.full");
            const inboxCompact = hub.assert(await hub.inbox.list({ threadId: "cm-shape-thread", limit: 5, compact: true }), "inbox.list.compact");
            const inboxOne = hub.assert(await hub.inbox.get(inboxFull.items[0].id), "inbox.get");
            const unreadSample = hub.assert(await hub.notifyUser({
              title: "Shape MarkRead Sample",
              message: "Unread sample for markRead shape check",
              from: "cm-lead",
              macos: false,
            }), "notify-markread-sample");
            const inboxMarkRead = hub.assert(await hub.inbox.markRead(unreadSample.notification.id), "inbox.markRead");
            const memSearch = hub.assert(await hub.memory.search("Release Runbook", { limit: 5 }), "memory.search");
            const memOutline = hub.assert(await hub.memory.outline({ path: "notes.md" }), "memory.outline");
            const memStats = hub.assert(await hub.memory.stats(), "memory.stats");
            const peersList = hub.assert(await hub.peers.list(), "peers.list");
            const peersStatus = hub.assert(await hub.peers.status(), "peers.status");
            const peersPing = hub.assert(await hub.peers.ping("shape-peer"), "peers.ping");
            const peersOutbox = hub.assert(await hub.peers.outbox({ peer: "offline-shape-peer", status: "queued" }), "peers.outbox");
            const evEmit = hub.assert(await hub.events.emit("shape.parity.topic", {
              title: "Shape Event",
              message: "Emit shape test",
              from: "cm-lead",
            }), "events.emit");

            await hub.schedules.manage(crSched.schedule.id, "delete");

            // Hidden ephemeral agent lifecycle: discoverable:false -> omitted by default -> visible with includeHidden -> unregister returns removedSchedules
            hub.assert(await hub.agents.register({
              name: "cm-hidden-ephemeral",
              agentType: "worker",
              discoverable: false,
            }), "reg-hidden");
            const discWithoutHidden = hub.assert(await hub.agents.discover({ includePeers: false }), "disc-no-hidden");
            const discWithHidden = hub.assert(await hub.agents.discover({ includePeers: false, includeHidden: true }), "disc-with-hidden");
            const unregHidden = hub.assert(await hub.agents.unregister("cm-hidden-ephemeral", { archive: false }), "unreg-hidden");

            return {
              returns: {
                'hub.status()': status,
                'hub.quota()': quotaAll,
                'hub.agents.discover()': discover,
                'hub.schedules.list()': schedList,
                'hub.inbox.list()': inboxFull,
                'hub.inbox.markRead()': inboxMarkRead,
                'hub.memory.search()': memSearch,
                'hub.memory.outline()': memOutline,
                'hub.memory.stats()': memStats,
                'hub.peers.list()': peersList,
                'hub.peers.status()': peersStatus,
                'hub.peers.ping()': peersPing,
                'hub.peers.outbox()': peersOutbox,
                'hub.events.emit()': evEmit,
              },
              inboxCompact,
              inboxOne,
              hiddenCheck: {
                presentByDefault: discWithoutHidden.agents.some((a) => a.name === "cm-hidden-ephemeral"),
                presentWithIncludeHidden: discWithHidden.agents.some((a) => a.name === "cm-hidden-ephemeral"),
                removed: unregHidden.removed,
                removedSchedules: unregHidden.removedSchedules,
              },
              items: {
                StatusCounts: status.counts,
                QuotaStatus: status.quota,
                QuotaBucket: status.quota.buckets[0],
                PeerQuota: quotaAll.peers.find((p) => p.name === "shape-peer"),
                Agent: discover.agents.find((a) => a.name === "cm-lead"),
                Schedule: schedList.schedules.find((s) => s.id === crSched.schedule.id),
                InboxItem: inboxFull.items[0],
                CompactInboxItem: inboxCompact.items[0],
                MemoryHit: memSearch.results[0],
                OutlineFile: memOutline.files[0],
                OutlineSection: memOutline.files[0]?.sections?.[0],
                StatsFile: memStats.files[0],
                Peer: peersList.peers.find((p) => p.name === "shape-peer"),
                PingResult: peersPing.results[0],
                OutboxItem: peersOutbox.items[0],
              },
            };
          `,
        });
        assert.equal(shapeRes.data.ok, true, `Shape parity hub_exec failed: ${shapeRes.data.error}`);

        const { returns: actualReturns, inboxCompact, inboxOne, hiddenCheck, items: actualItems } = shapeRes.data.result;
        assert.ok(Array.isArray(actualReturns['hub.status()'].peers), 'hub.status() must expose peers array');
        assert.equal(actualReturns['hub.status()'].peers.find((p) => p.name === 'shape-peer')?.quota?.buckets?.[0]?.remainingPercent, 64.5);
        assert.equal(actualItems.PeerQuota?.quota?.buckets?.[0]?.remainingPercent, 64.5);

        // Verify hidden ephemeral agent lifecycle & unregister removedSchedules shape
        assert.equal(hiddenCheck.presentByDefault, false, 'discoverable:false agent must be omitted from default discover()');
        assert.equal(hiddenCheck.presentWithIncludeHidden, true, 'discoverable:false agent must appear with includeHidden:true');
        assert.equal(hiddenCheck.removed, 'cm-hidden-ephemeral');
        assert.ok(Array.isArray(hiddenCheck.removedSchedules), 'hub.agents.unregister must return removedSchedules array');

        // Verify Code Mode hub.inbox.list() returns full message by default and compact preview when compact: true
        assert.ok(actualItems.InboxItem?.message?.includes('LONG_INBOX_BODY_'), 'hub.inbox.list() inside hub_exec must include full message by default');
        assert.equal(actualItems.InboxItem?.preview, undefined, 'Default full hub.inbox.list() must not replace message with preview');
        assert.equal(inboxCompact.compact, true, 'hub.inbox.list({ compact: true }) must mark compact: true');
        assert.equal(inboxCompact.items[0]?.message, undefined, 'hub.inbox.list({ compact: true }) must omit full message');
        assert.equal(inboxCompact.items[0]?.payload, undefined, 'hub.inbox.list({ compact: true }) must omit payload');
        assert.ok(typeof inboxCompact.items[0]?.preview === 'string' && inboxCompact.items[0].preview.length <= 240, 'hub.inbox.list({ compact: true }) must return <=240-char preview');
        assert.ok(inboxOne.item?.message?.includes('LONG_INBOX_BODY_'), 'hub.inbox.get(id) must return full message');

        // Verify every documented overview.returnShapes entry against real runtime keys
        const documentedReturnShapes = HUB_HELP_TOPICS.overview.returnShapes || {};
        assert.deepEqual(
          Object.keys(actualReturns).sort(),
          Object.keys(documentedReturnShapes).sort(),
          'Section 29i must test every documented entry in HUB_HELP_TOPICS.overview.returnShapes'
        );
        for (const [fnLabel, specStr] of Object.entries(documentedReturnShapes)) {
          const actual = actualReturns[fnLabel];
          assert.ok(actual && typeof actual === 'object', `Missing runtime response for ${fnLabel}`);
          const { required } = parseShapeSpec(specStr);
          const missing = required.filter((k) => !Object.prototype.hasOwnProperty.call(actual, k));
          assert.deepEqual(missing, [], `Runtime ${fnLabel} is missing required documented key(s): ${JSON.stringify(missing)} (actual keys: ${JSON.stringify(Object.keys(actual))})`);
        }

        // Verify every documented itemShapes entry across all HUB_HELP_TOPICS against real runtime objects
        const documentedItemShapes = {};
        for (const topicObj of Object.values(HUB_HELP_TOPICS)) {
          if (topicObj && typeof topicObj === 'object' && topicObj.itemShapes) {
            Object.assign(documentedItemShapes, topicObj.itemShapes);
          }
        }
        assert.deepEqual(
          Object.keys(actualItems).sort(),
          Object.keys(documentedItemShapes).sort(),
          'Section 29i must test every documented itemShape in HUB_HELP_TOPICS'
        );
        for (const [shapeName, specStr] of Object.entries(documentedItemShapes)) {
          const actual = actualItems[shapeName];
          assert.ok(actual && typeof actual === 'object', `Missing runtime sample item for ${shapeName}`);
          const { required, all } = parseShapeSpec(specStr);
          const missing = required.filter((k) => !Object.prototype.hasOwnProperty.call(actual, k));
          assert.deepEqual(missing, [], `Runtime ${shapeName} is missing required documented key(s): ${JSON.stringify(missing)} (actual keys: ${JSON.stringify(Object.keys(actual))})`);
          // Guard against known previously-drifted phantom field names sneaking back into docs
          if (shapeName === 'MemoryHit') {
            assert.ok(!all.includes('rank'), 'MemoryHit docs must use score (not phantom rank)');
            assert.ok(Object.prototype.hasOwnProperty.call(actual, 'score'), 'Runtime MemoryHit must expose score');
          }
          if (shapeName === 'Schedule') {
            assert.ok(!all.includes('emitTopic'), 'Schedule itemShape must use eventTopic (not phantom emitTopic)');
          }
          // Ensure docs/code-mode.md Inner Item Shapes block stays strictly in sync with HUB_HELP_TOPICS itemShapes
          const escapedSpec = specStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          assert.ok(
            new RegExp(`^${shapeName}:\\s+${escapedSpec}$`, 'm').test(codeModeDoc),
            `docs/code-mode.md Inner Item Shapes must stay in sync with HUB_HELP_TOPICS itemShape for ${shapeName}`
          );
        }
        assert.ok(!codeModeDoc.includes('hub.memory.stats()` | `{ ok, summary'), 'docs/code-mode.md must not contain phantom memory.stats summary shape');
        assert.ok(!skillDoc.includes('rank') || !skillDoc.match(/MemoryHit[^\n]*\brank\b/), 'SKILL.md must not document phantom MemoryHit.rank');
      } finally {
        await cmHub.ops.peers({ op: 'remove', name: 'shape-peer' }).catch(() => {});
        await cmHub.ops.peers({ op: 'remove', name: 'offline-shape-peer' }).catch(() => {});
        await new Promise((r) => shapePeerSrv.close(r));
      }

      // 29j. hub.inbox.markRead(...) filters, safety guardrails, and counts
      {
        const mrRes = await cmMcp.callTool('hub_exec', {
          code: `
            const missingFilter1 = await hub.inbox.markRead();
            const missingFilter2 = await hub.inbox.markRead({});
            const nA = hub.assert(await hub.notifyUser({ title: "Retired Alert 1", message: "a", from: "retired-agent", threadId: "mr-thread-1", macos: false }), "nA");
            const nB = hub.assert(await hub.notifyUser({ title: "Retired Alert 2", message: "b", from: "retired-agent", threadId: "mr-thread-2", macos: false }), "nB");
            const nC = hub.assert(await hub.notifyUser({ title: "Active Alert 1", message: "c", from: "active-agent", threadId: "mr-thread-3", macos: false }), "nC");
            const nD = hub.assert(await hub.notifyUser({ title: "Active Alert 2", message: "d", from: "active-agent", threadId: "mr-thread-3", macos: false }), "nD");
            const nE = hub.assert(await hub.notifyUser({ title: "Other Alert", message: "e", from: "other-agent", threadId: "mr-thread-4", macos: false }), "nE");

            // Empty ids array must mark 0 items (never mark all read!)
            const emptyIds = hub.assert(await hub.inbox.markRead({ ids: [] }), "emptyIds");
            // Single string ID
            const byId = hub.assert(await hub.inbox.markRead(nA.notification.id), "byId");
            // By sender (from) - marks remaining unread from retired-agent (nB only)
            const byFrom = hub.assert(await hub.inbox.markRead({ from: "@retired-agent" }), "byFrom");
            // By batch ids
            const byIds = hub.assert(await hub.inbox.markRead({ ids: [nC.notification.id] }), "byIds");
            // By threadId - marks remaining unread in mr-thread-3 (nD only)
            const byThread = hub.assert(await hub.inbox.markRead({ threadId: "mr-thread-3" }), "byThread");
            // Remaining unread before all: true should include nE
            const beforeAll = hub.assert(await hub.inbox.list({ unreadOnly: true, limit: 20 }), "beforeAll");
            const byAll = hub.assert(await hub.inbox.markRead({ all: true }), "byAll");
            const afterAll = hub.assert(await hub.inbox.list({ unreadOnly: true, limit: 20 }), "afterAll");

            return {
              missingFilter1Ok: missingFilter1.ok,
              missingFilter2Ok: missingFilter2.ok,
              emptyIdsCount: emptyIds.markedCount,
              byIdCount: byId.markedCount,
              byFromCount: byFrom.markedCount,
              byFromIds: byFrom.ids,
              byIdsCount: byIds.markedCount,
              byThreadCount: byThread.markedCount,
              byThreadIds: byThread.ids,
              hadNEBeforeAll: beforeAll.items.some((i) => i.id === nE.notification.id),
              byAllCount: byAll.markedCount,
              afterAllUnread: afterAll.items.length,
              finalUnreadCount: byAll.unreadCount,
              finalUnreadInbox: byAll.unreadInbox,
              nBId: nB.notification.id,
              nDId: nD.notification.id,
            };
          `,
        });
        assert.equal(mrRes.data.ok, true, `hub.inbox.markRead E2E failed: ${mrRes.data.error}`);
        const mr = mrRes.data.result;
        assert.equal(mr.missingFilter1Ok, false, 'hub.inbox.markRead() with no args must fail safely');
        assert.equal(mr.missingFilter2Ok, false, 'hub.inbox.markRead({}) with empty object must fail safely');
        assert.equal(mr.emptyIdsCount, 0, 'hub.inbox.markRead({ ids: [] }) must mark 0 items');
        assert.equal(mr.byIdCount, 1);
        assert.equal(mr.byFromCount, 1);
        assert.deepEqual(mr.byFromIds, [mr.nBId]);
        assert.equal(mr.byIdsCount, 1);
        assert.equal(mr.byThreadCount, 1);
        assert.deepEqual(mr.byThreadIds, [mr.nDId]);
        assert.equal(mr.hadNEBeforeAll, true);
        assert.ok(mr.byAllCount >= 1);
        assert.equal(mr.afterAllUnread, 0);
        assert.equal(mr.finalUnreadCount, 0);
        assert.equal(mr.finalUnreadInbox, 0);
      }
    } finally {
      if (cmMcp) await cmMcp.close().catch(() => {});
      cmHub.stop();
    }

    console.log('[test-isolated] Hybrid Code Mode (hub_exec: all SDK namespaces, chaining, env auto-fill, hub.help(), errors, adversarial sandbox, sync/async timeouts, docs & return-shape parity, hub.inbox.markRead) verified.');
  }

  // 30. Activity-driven heartbeat refresh, stale recovery on send/wake, offline preservation, and 30-day default ttlMinutes
  {
    const hbDir = join(tmpDir, 'activity-heartbeat-hub');
    mkdirSync(hbDir, { recursive: true });
    let failWakeTarget = null;
    const hbAdapter = {
      name: 'hb-mock',
      async sendMessage(cid) {
        if (failWakeTarget && cid === failWakeTarget) {
          return { ok: false, error: 'simulated wake failure' };
        }
        return { ok: true, adapter: 'hb-mock' };
      },
      async spawnSession() {
        const sid = randomUUID();
        return { ok: true, adapter: 'hb-mock', sessionId: sid, conversationId: sid };
      },
      async getSessionMetadata() {
        return { ok: true, metadata: {} };
      },
    };

    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    const senderSid = randomUUID();
    const wokenSid = randomUUID();
    const emitterSid = randomUUID();
    const failSid = randomUUID();
    const offlineSid = randomUUID();
    const storedStaleSid = randomUUID();
    writeFileSync(
      join(hbDir, 'state.json'),
      JSON.stringify({
        version: 1,
        agents: {
          'stale-sender': {
            name: 'stale-sender',
            conversationId: senderSid,
            agentType: 'worker',
            subscriptions: ['audit.ping'],
            status: 'online',
            ttlMinutes: 1,
            registeredAt: twoHoursAgo,
            lastHeartbeatAt: twoHoursAgo,
          },
          'stale-woken': {
            name: 'stale-woken',
            conversationId: wokenSid,
            agentType: 'worker',
            subscriptions: ['audit.ping'],
            status: 'online',
            ttlMinutes: 1,
            registeredAt: twoHoursAgo,
            lastHeartbeatAt: twoHoursAgo,
          },
          'stale-emitter': {
            name: 'stale-emitter',
            conversationId: emitterSid,
            agentType: 'worker',
            subscriptions: ['audit.ping'],
            status: 'online',
            ttlMinutes: 1,
            registeredAt: twoHoursAgo,
            lastHeartbeatAt: twoHoursAgo,
          },
          'stale-fail-wake': {
            name: 'stale-fail-wake',
            conversationId: failSid,
            agentType: 'worker',
            subscriptions: ['audit.ping'],
            status: 'online',
            ttlMinutes: 1,
            registeredAt: twoHoursAgo,
            lastHeartbeatAt: twoHoursAgo,
          },
          'explicit-offline': {
            name: 'explicit-offline',
            conversationId: offlineSid,
            agentType: 'worker',
            subscriptions: ['audit.ping'],
            status: 'offline',
            ttlMinutes: 1,
            registeredAt: twoHoursAgo,
            lastHeartbeatAt: twoHoursAgo,
          },
          'stored-stale-status': {
            name: 'stored-stale-status',
            conversationId: storedStaleSid,
            agentType: 'worker',
            subscriptions: ['audit.ping'],
            status: 'stale',
            ttlMinutes: 1,
            registeredAt: twoHoursAgo,
            lastHeartbeatAt: twoHoursAgo,
          },
        },
        schedules: [],
        notifications: [],
        logs: [],
      })
    );

    const hbHub = createHub({ dataDir: hbDir, adapter: hbAdapter });
    try {
      // 30a. Default ttlMinutes is 43200 (30 days); explicit ttlMinutes is honored
      const defReg = hbHub.ops.registerAgent({ name: 'default-ttl-agent', agentType: 'worker' });
      assert.equal(defReg.ok, true);
      assert.equal(defReg.agent.ttlMinutes, 43200, 'Default ttlMinutes must be 43200 (30 days)');

      const expReg = hbHub.ops.registerAgent({ name: 'explicit-ttl-agent', agentType: 'worker', ttlMinutes: 30 });
      assert.equal(expReg.ok, true);
      assert.equal(expReg.agent.ttlMinutes, 30, 'Explicit caller-supplied ttlMinutes must be honored');

      // 30b. Initially all aged agents are stale (or offline) and skipped by emitEvent
      const evBefore = await hbHub.ops.emitEvent({ topic: 'audit.ping', from: 'personal-hub', title: 'Before' });
      assert.deepEqual(evBefore.matchedAgents, [], 'Aged stale & offline agents must initially be skipped by emitEvent');

      // 30c. Sending a Hub message refreshes sender heartbeat AND successful wake delivery refreshes target heartbeat
      const sendRes = await hbHub.ops.sendToAgent({
        target: 'stale-woken',
        from: 'stale-sender',
        title: 'Activity Ping',
        message: 'Checking in',
      });
      assert.equal(sendRes.ok, true);

      // 30d. Emitting an event refreshes emitter heartbeat
      const evByStale = await hbHub.ops.emitEvent({ topic: 'other.topic', from: 'stale-emitter', title: 'Emitter active' });
      assert.equal(evByStale.ok, true);

      // 30e. Stored status === 'stale' restores to 'online' on activity
      const storedStaleSend = await hbHub.ops.sendToAgent({
        target: 'default-ttl-agent',
        from: 'stored-stale-status',
        title: 'Back online',
        message: 'Restoring from stored stale status',
      });
      assert.equal(storedStaleSend.ok, true);

      // 30f. Failed wake delivery must NOT refresh target heartbeat
      failWakeTarget = failSid;
      const failSend = await hbHub.ops.sendToAgent({
        target: 'stale-fail-wake',
        from: 'default-ttl-agent',
        title: 'Will fail',
        message: 'Simulated failure',
      });
      assert.equal(failSend.ok, false);
      failWakeTarget = null;

      // 30g. Explicit 'offline' agent must NOT be flipped to 'online' by activity
      const offSend = await hbHub.ops.sendToAgent({
        target: 'explicit-offline',
        from: 'explicit-offline',
        title: 'Offline probe',
        message: 'Must keep explicit offline status',
      });
      assert.equal(offSend.ok, true);

      const discAfter = hbHub.ops.discoverAgents({ includePeers: false });
      const byName = Object.fromEntries(discAfter.agents.map((a) => [a.name, a]));
      assert.equal(byName['stale-sender'].effectiveStatus, 'online');
      assert.ok(byName['stale-sender'].lastHeartbeatAt > twoHoursAgo);
      assert.equal(byName['stale-woken'].effectiveStatus, 'online');
      assert.ok(byName['stale-woken'].lastHeartbeatAt > twoHoursAgo);
      assert.equal(byName['stale-emitter'].effectiveStatus, 'online');
      assert.ok(byName['stale-emitter'].lastHeartbeatAt > twoHoursAgo);
      assert.equal(byName['stored-stale-status'].status, 'online');
      assert.equal(byName['stored-stale-status'].effectiveStatus, 'online');
      assert.equal(byName['stale-fail-wake'].effectiveStatus, 'stale', 'Failed wake delivery must leave target stale');
      assert.equal(byName['stale-fail-wake'].lastHeartbeatAt, twoHoursAgo);
      assert.equal(byName['explicit-offline'].status, 'offline', 'Activity must NEVER override explicit offline status');
      assert.equal(byName['explicit-offline'].effectiveStatus, 'offline');
      assert.ok(byName['explicit-offline'].lastHeartbeatAt > twoHoursAgo);

      // 30h. Subsequent emitEvent now wakes all 4 refreshed agents, while still skipping stale-fail-wake and explicit-offline
      const evAfter = await hbHub.ops.emitEvent({ topic: 'audit.ping', from: 'personal-hub', title: 'After' });
      assert.deepEqual(
        evAfter.matchedAgents.sort(),
        ['stale-emitter', 'stale-sender', 'stale-woken', 'stored-stale-status'],
        'Refreshed active agents must receive emitEvent wakes while failed/offline agents stay excluded'
      );
    } finally {
      hbHub.stop({ flush: false });
    }

    console.log('[test-isolated] Activity-driven heartbeat refresh, stale recovery on send/wake, offline preservation, and 30-day default ttlMinutes verified.');
  }

  // 31. Topology Upgrades: Auto-resolve caller slug for `from` (Fix A) + Native Remote `<peer>:<agent>` `wake_agent` Schedules (Fix B)
  {
    // 31a. Fix A: Auto-resolve caller slug from env.conversationId / callerConversationId across sendToAgent, emitEvent, notifyUser
    const attrDir = join(tmpDir, 'caller-attr-hub');
    const attrSentEnvelopes = [];
    const attrAdapter = {
      name: 'attr-mock',
      async sendMessage(cid, body, opts = {}) {
        attrSentEnvelopes.push({ cid, body, title: opts.title || '' });
        return { ok: true, adapter: 'attr-mock' };
      },
      async spawnSession() {
        const sid = randomUUID();
        return { ok: true, adapter: 'attr-mock', sessionId: sid, conversationId: sid };
      },
      async getSessionMetadata() {
        return { ok: true, metadata: {} };
      },
    };
    const attrHub = createHub({ dataDir: attrDir, adapter: attrAdapter });
    attrHub.startIpcServer();
    const callerConvId = randomUUID();
    const peerConvId = randomUUID();
    const unregConvId = randomUUID();
    let regMcp = null;
    let unregMcp = null;
    try {
      attrHub.ops.registerAgent({ name: 'caller-lead', conversationId: callerConvId, agentType: 'lead', status: 'online' });
      attrHub.ops.registerAgent({ name: 'peer-target', conversationId: peerConvId, agentType: 'lead', status: 'online' });

      regMcp = createMcpClient(
        {
          PERSONAL_HUB_MCP_MODE: undefined,
          PERSONAL_HUB_HOST: 'antigravity',
          ANTIGRAVITY_CONVERSATION_ID: callerConvId,
        },
        attrDir
      );

      const regExec = await regMcp.callTool('hub_exec', {
        code: `
          const omitted = hub.assert(await hub.agents.send({
            target: "peer-target",
            title: "No From Passed",
            message: "Should attribute to caller-lead",
          }), "omitted");
          const defaultPlaceholder = hub.assert(await hub.agents.send({
            target: "peer-target",
            from: "personal-hub",
            title: "Placeholder From Passed",
            message: "Should also attribute to caller-lead",
          }), "placeholder");
          const explicitCustom = hub.assert(await hub.agents.send({
            target: "peer-target",
            from: "custom-alias",
            title: "Explicit Custom From",
            message: "Should preserve custom-alias",
          }), "explicit");
          const ev = hub.assert(await hub.events.emit("attr.test", {
            title: "Event Without From",
            message: "Emitted without explicit from",
          }), "event");
          const notif = hub.assert(await hub.notifyUser({
            title: "Notify Without From",
            message: "Needs user attention",
            macos: false,
          }), "notify");
          return {
            omittedFrom: omitted.notification.from,
            placeholderFrom: defaultPlaceholder.notification.from,
            explicitFrom: explicitCustom.notification.from,
            eventFrom: ev.notification.from,
            notifyFrom: notif.notification.from,
            notifyReplyTo: notif.notification.replyTo,
          };
        `,
      });
      assert.equal(regExec.data.ok, true, `Caller attribution hub_exec failed: ${regExec.data.error}`);
      const ar = regExec.data.result;
      assert.equal(ar.omittedFrom, 'caller-lead', 'Omitting `from` must auto-resolve to registered caller slug');
      assert.equal(ar.placeholderFrom, 'caller-lead', 'Passing `from: "personal-hub"` from a registered caller must resolve to caller slug');
      assert.equal(ar.explicitFrom, 'custom-alias', 'Explicit non-default `from` must be preserved');
      assert.equal(ar.eventFrom, 'caller-lead', 'emitEvent without `from` must resolve to caller slug');
      assert.equal(ar.notifyFrom, 'caller-lead', 'notifyUser without `from` must resolve to caller slug');
      assert.equal(ar.notifyReplyTo, 'caller-lead', 'notifyUser auto-resolved `from` must also populate replyTo');
      assert.ok(attrSentEnvelopes[0].body.includes('From: caller-lead'), 'Delivered envelope must show resolved `From: caller-lead`');
      assert.ok(attrSentEnvelopes[1].body.includes('From: caller-lead'), 'Placeholder `personal-hub` envelope must show resolved `From: caller-lead`');
      assert.ok(attrSentEnvelopes[2].body.includes('From: custom-alias'), 'Explicit custom `from` envelope must show `From: custom-alias`');

      // Unregistered caller conversationId must fall back cleanly to "personal-hub"
      unregMcp = createMcpClient(
        {
          PERSONAL_HUB_MCP_MODE: undefined,
          PERSONAL_HUB_HOST: 'antigravity',
          ANTIGRAVITY_CONVERSATION_ID: unregConvId,
        },
        attrDir
      );
      const unregExec = await unregMcp.callTool('hub_exec', {
        code: `
          const res = hub.assert(await hub.agents.send({
            target: "peer-target",
            title: "Unregistered Caller",
            message: "Falls back to personal-hub",
          }), "unreg-send");
          const notifWithReplyTo = hub.assert(await hub.notifyUser({
            title: "Shared MCP Notify With ReplyTo",
            message: "Should fall back from -> replyTo when callerConversationId does not match",
            replyTo: "@peer-target",
            macos: false,
          }), "notif-replyto");
          const notifExplicitFrom = hub.assert(await hub.notifyUser({
            title: "Shared MCP Notify With Explicit From",
            message: "Explicit from must beat replyTo",
            from: "explicit-sender",
            replyTo: "peer-target",
            macos: false,
          }), "notif-explicit-from");
          const notifBare = hub.assert(await hub.notifyUser({
            title: "Bare Notify",
            message: "No from, no replyTo, unregistered caller",
            macos: false,
          }), "notif-bare");
          return {
            from: res.notification.from,
            replyToFrom: notifWithReplyTo.notification.from,
            replyToField: notifWithReplyTo.notification.replyTo,
            explicitFrom: notifExplicitFrom.notification.from,
            explicitReplyTo: notifExplicitFrom.notification.replyTo,
            bareFrom: notifBare.notification.from,
          };
        `,
      });
      assert.equal(unregExec.data.ok, true);
      assert.equal(unregExec.data.result.from, 'personal-hub', 'Unregistered caller must fall back to "personal-hub"');
      assert.equal(unregExec.data.result.replyToFrom, 'peer-target', 'notifyUser omitting from without matching caller must fall back to replyTo');
      assert.equal(unregExec.data.result.replyToField, 'peer-target');
      assert.equal(unregExec.data.result.explicitFrom, 'explicit-sender', 'notifyUser explicit from must be preserved over replyTo');
      assert.equal(unregExec.data.result.explicitReplyTo, 'peer-target');
      assert.equal(unregExec.data.result.bareFrom, 'personal-hub', 'notifyUser without from, replyTo, or registered caller must fall back to personal-hub');
    } finally {
      if (regMcp) await regMcp.close().catch(() => {});
      if (unregMcp) await unregMcp.close().catch(() => {});
      attrHub.stop({ flush: false });
    }

    // 31b. Fix B: Native remote `<peer>:<agent>` `wake_agent` schedules (event, cron, once + offline outbox queuing + local cleanup isolation)
    const savedFedEnabled = process.env.PERSONAL_HUB_FEDERATION_ENABLED;
    const savedFedDiscovery = process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
    const savedFedHost = process.env.PERSONAL_HUB_FEDERATION_HOST;
    const savedFedPort = process.env.PERSONAL_HUB_FEDERATION_PORT;
    process.env.PERSONAL_HUB_FEDERATION_ENABLED = '1';
    process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = '0';
    process.env.PERSONAL_HUB_FEDERATION_HOST = '127.0.0.1';
    delete process.env.PERSONAL_HUB_FEDERATION_PORT;

    const rSchedDirA = join(tmpDir, 'remote-sched-hub-a');
    const rSchedDirB = join(tmpDir, 'remote-sched-hub-b');
    const deliveredRemoteB = [];
    let localSpawnsOnA = 0;
    const makeSchedAdapter = (arr, trackSpawns = false) => ({
      name: 'remote-sched-mock',
      async sendMessage(conversationId, body, opts = {}) {
        arr.push({ conversationId, body, title: opts.title || '' });
        return { ok: true, adapter: 'remote-sched-mock' };
      },
      async spawnSession() {
        if (trackSpawns) localSpawnsOnA += 1;
        const sid = randomUUID();
        return { ok: true, adapter: 'remote-sched-mock', sessionId: sid, conversationId: sid };
      },
      async getSessionMetadata() {
        return { ok: true, metadata: {} };
      },
    });

    const probePortSrv = createHttpServer((_req, res) => res.end());
    await new Promise((r) => probePortSrv.listen(0, '127.0.0.1', r));
    const portRemoteB = probePortSrv.address().port;
    await new Promise((r) => probePortSrv.close(r));

    execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'sched-hub-a', '--port', '0', '--host', '127.0.0.1', '--data-dir', rSchedDirA, '--json']);
    execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'sched-hub-b', '--port', String(portRemoteB), '--host', '127.0.0.1', '--data-dir', rSchedDirB, '--json']);

    let rHubA = null;
    let rHubB = null;
    try {
      rHubA = createHub({
        dataDir: rSchedDirA,
        adapter: makeSchedAdapter([], true),
        outboxBackoffMs: [15000, 30000],
        enableWakeHello: false,
      });
      const stA = await rHubA.startFederation();
      assert.equal(stA.ok, true);

      const startRHubB = async () => {
        const h = createHub({
          dataDir: rSchedDirB,
          adapter: makeSchedAdapter(deliveredRemoteB, false),
          enableWakeHello: false,
        });
        const st = await h.startFederation();
        assert.equal(st.ok, true);
        return { hub: h, url: `http://127.0.0.1:${st.port}` };
      };

      const startedB = await startRHubB();
      rHubB = startedB.hub;
      const urlRemoteB = startedB.url;
      const tokenRemoteB = rHubB.ops.getPairInfo().token;

      rHubB.ops.registerAgent({
        name: 'remote-house-lead',
        conversationId: randomUUID(),
        agentType: 'lead',
        status: 'online',
      });
      await rHubA.ops.peers({ op: 'add', name: 'sched-hub-b', url: urlRemoteB, token: tokenRemoteB, ping: true });

      // Malformed remote targetAgent syntax must fail fast with 400
      const badRemote1 = rHubA.ops.createSchedule({
        name: 'Bad Remote Target 1',
        triggerType: 'cron',
        cron: '0 * * * *',
        action: 'wake_agent',
        targetAgent: 'sched-hub-b:',
        prompt: 'Should fail',
      });
      assert.equal(badRemote1.ok, false);
      assert.match(String(badRemote1.error || ''), /Invalid remote targetAgent/i);

      // 1) Event-triggered remote wake_agent schedule
      const evSched = rHubA.ops.createSchedule({
        name: 'Forward House Event',
        triggerType: 'event',
        eventTopic: 'house.door.*',
        action: 'wake_agent',
        targetAgent: 'sched-hub-b:remote-house-lead',
        prompt: 'Inspect front door event',
      });
      assert.equal(evSched.ok, true, `Remote event wake schedule creation failed: ${evSched.error}`);
      assert.equal(evSched.schedule.targetAgent, 'sched-hub-b:remote-house-lead');
      assert.equal(evSched.schedule.conversationId, '');

      const evFired = await rHubA.ops.emitEvent({
        topic: 'house.door.open',
        from: 'ha-watcher',
        title: 'Front Door Opened',
        message: 'Garage entry opened',
        payload: { sensor: 'front_door', state: 'open' },
      });
      assert.equal(evFired.ok, true);
      assert.deepEqual(evFired.matchedSchedules, ['Forward House Event']);
      assert.equal(deliveredRemoteB.length, 1, 'Event wake_agent schedule must deliver directly to remote peer:agent');
      assert.ok(deliveredRemoteB[0].body.includes('Inspect front door event'));
      assert.ok(deliveredRemoteB[0].body.includes('house.door.open'));
      assert.ok(deliveredRemoteB[0].body.includes('front_door'));

      // 2) Cron remote wake_agent schedule (run_now)
      const cronSched = rHubA.ops.createSchedule({
        name: 'Remote Daily Check',
        triggerType: 'cron',
        cron: '0 8 * * *',
        enabled: false,
        action: 'wake_agent',
        targetAgent: 'sched-hub-b:remote-house-lead',
        prompt: 'CRON_REMOTE_WAKE_PAYLOAD',
      });
      assert.equal(cronSched.ok, true);
      const cronRun = await rHubA.ops.manageSchedule({ id: cronSched.schedule.id, op: 'run_now' });
      assert.equal(cronRun.ok, true);
      assert.equal(cronRun.execution?.ok, true);
      assert.equal(cronRun.execution?.federated, true);
      assert.equal(cronRun.execution?.delivered, true);
      assert.equal(deliveredRemoteB.length, 2);
      assert.ok(deliveredRemoteB[1].body.includes('CRON_REMOTE_WAKE_PAYLOAD'));

      // 3) Local unregister/handoff for same slug on hub-a must NOT delete or alter remote `sched-hub-b:remote-house-lead` schedules
      rHubA.ops.registerAgent({ name: 'remote-house-lead', conversationId: randomUUID(), agentType: 'lead', status: 'online' });
      const unregLocalSameSlug = await rHubA.ops.unregisterAgent({ name: 'remote-house-lead', cleanupSchedules: true });
      assert.equal(unregLocalSameSlug.ok, true);
      assert.equal(unregLocalSameSlug.removedSchedules.length, 0, 'Unregistering local agent must NOT delete remote peer:agent schedules');
      assert.ok(rHubA.ops.listSchedules().schedules.some((s) => s.id === evSched.schedule.id));

      // 4) Once remote wake_agent schedule while peer is OFFLINE -> queues cleanly in durable federation_outbox, no local fallback spawn, delivers on peer recovery
      rHubB.stop();
      rHubB = null;

      const onceSched = rHubA.ops.createSchedule({
        name: 'Remote Once Offline',
        triggerType: 'once',
        runAt: new Date(Date.now() + 600_000).toISOString(),
        action: 'wake_agent',
        targetAgent: 'sched-hub-b:remote-house-lead',
        fallbackNewConversation: true,
        prompt: 'ONCE_OFFLINE_OUTBOX_WAKE',
      });
      assert.equal(onceSched.ok, true);
      const onceRun = await rHubA.ops.manageSchedule({ id: onceSched.schedule.id, op: 'run_now' });
      assert.equal(onceRun.ok, true);
      assert.equal(onceRun.execution?.ok, true, 'Offline remote wake schedule must succeed by queuing in federation outbox');
      assert.equal(onceRun.execution?.queued, true);
      assert.equal(localSpawnsOnA, 0, 'Remote wake schedule must NEVER spawn a local fallback session when peer is offline');
      assert.equal(rHubA.ops.status().counts.outboxQueued, 1, 'Offline remote wake must be durably queued in federation_outbox');

      // Bring hub-b back online and flush outbox -> remote agent receives the scheduled wake!
      rHubB = (await startRHubB()).hub;
      const flushRes = await rHubA.ops.flushOutbox({ peer: 'sched-hub-b', force: true });
      assert.equal(flushRes.ok, true);
      assert.equal(flushRes.delivered, 1);
      assert.equal(rHubA.ops.status().counts.outboxQueued, 0);
      assert.equal(deliveredRemoteB.length, 3);
      assert.ok(deliveredRemoteB[2].body.includes('ONCE_OFFLINE_OUTBOX_WAKE'));
    } finally {
      if (rHubA) rHubA.stop();
      if (rHubB) rHubB.stop();
      if (savedFedEnabled === undefined) delete process.env.PERSONAL_HUB_FEDERATION_ENABLED;
      else process.env.PERSONAL_HUB_FEDERATION_ENABLED = savedFedEnabled;
      if (savedFedDiscovery === undefined) delete process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
      else process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = savedFedDiscovery;
      if (savedFedHost === undefined) delete process.env.PERSONAL_HUB_FEDERATION_HOST;
      else process.env.PERSONAL_HUB_FEDERATION_HOST = savedFedHost;
      if (savedFedPort === undefined) delete process.env.PERSONAL_HUB_FEDERATION_PORT;
      else process.env.PERSONAL_HUB_FEDERATION_PORT = savedFedPort;
    }

    console.log('[test-isolated] Topology upgrades (auto-resolved caller slug for `from` + native remote `<peer>:<agent>` wake_agent schedules with outbox queuing) verified.');
  }

  // 32. Live Antigravity Quota (`agy usage --json`), 60s caching, force-refresh, snapshot fallback, `hub.status().quota` & `GET /api/status`
  {
    const { parseAgyUsageJson } = await import(pathToFileURL(join(ROOT, 'adapters', 'antigravity.mjs')).href);
    const { createHttpHandler } = await import(pathToFileURL(CORE_HTTP_MJS).href);

    const reset5hIso = new Date(Date.now() + 4 * 3600_000).toISOString();
    const resetWeeklyIso = new Date(Date.now() + 36 * 3600_000).toISOString();
    const makeMockUsagePayload = (g5h = 0.94238, gWk = 0.35069) =>
      JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        email: 'should-never-leak@example.com',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: gWk, reset_time: resetWeeklyIso },
                  { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: g5h, reset_time: reset5hIso },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: resetWeeklyIso },
                  { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: reset5hIso },
                ],
              },
            ],
          },
        },
      });

    // 32a. Direct parser check: priority ordering, rounding, exact resetAt, zero email leakage
    const parsed = parseAgyUsageJson(makeMockUsagePayload());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.supported, true);
    assert.equal(parsed.source, 'antigravity-cli-usage');
    assert.equal(parsed.accountHint, null, 'Parser must never expose raw user email');
    assert.ok(!JSON.stringify(parsed).includes('should-never-leak@example.com'), 'Raw email must never leak into normalized quota');
    assert.deepEqual(parsed.buckets.map((b) => b.id), ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly']);
    assert.equal(parsed.buckets[0].remainingPercent, 94.2);
    assert.equal(parsed.buckets[0].resetAt, reset5hIso);
    assert.equal(parsed.buckets[0].window, '5h');
    assert.equal(parsed.buckets[0].group, 'Gemini Models');
    assert.ok(parsed.buckets[0].resetInSeconds > 14000);
    assert.equal(parsed.buckets[1].remainingPercent, 35.1);
    assert.equal(parsed.buckets[1].resetAt, resetWeeklyIso);

    // 32b. Adapter 60s caching, concurrent coalescing, force-refresh, atomic snapshot persistence, and hub.status() / GET /api/status wiring
    const liveQuotaDir = join(tmpDir, 'live-quota-hub');
    mkdirSync(liveQuotaDir, { recursive: true });
    let usageExecCount = 0;
    let currentG5h = 0.885;
    const liveQuotaAdapter = createAntigravityAdapter({
      agyBin: '/mock/bin/agy',
      quotaCacheTtlMs: 60_000,
      execFn: async (cmd, args) => {
        assert.equal(cmd, '/mock/bin/agy');
        assert.deepEqual(args, ['usage', '--json']);
        usageExecCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { ok: true, stdout: makeMockUsagePayload(currentG5h, 0.42), stderr: '' };
      },
    });

    const qHub = createHub({ dataDir: liveQuotaDir, adapter: liveQuotaAdapter });
    qHub.startIpcServer();
    const qHttpSrv = createHttpServer(createHttpHandler(qHub));
    await new Promise((r) => qHttpSrv.listen(0, '127.0.0.1', r));
    const qHttpPort = qHttpSrv.address().port;
    let qMcp = null;
    try {
      qMcp = createMcpClient({ PERSONAL_HUB_MCP_MODE: undefined }, liveQuotaDir);

      // First hub.status() warms live quota via agy usage --json
      const st1Res = await qMcp.callTool('hub_exec', { code: 'return hub.assert(await hub.status(), "st1");' });
      assert.equal(st1Res.data.ok, true);
      assert.equal(usageExecCount, 1);
      assert.equal(st1Res.data.result.quota.supported, true);
      assert.equal(st1Res.data.result.quota.buckets[0].id, 'gemini-5h');
      assert.equal(st1Res.data.result.quota.buckets[0].remainingPercent, 88.5);
      assert.equal(st1Res.data.result.quota.buckets[0].resetAt, reset5hIso);

      // Atomic snapshot written without PII
      const persistedSnap = join(liveQuotaDir, 'quota-snapshot.json');
      assert.ok(existsSync(persistedSnap), 'Live quota fetch must persist clean atomic quota-snapshot.json');
      const snapRaw = readFileSync(persistedSnap, 'utf8');
      assert.ok(!snapRaw.includes('should-never-leak@example.com'));

      // Second call within 60s TTL (via GET /api/status) hits cache with zero extra subprocess invocations
      currentG5h = 0.771;
      const httpCached = await (await fetch(`http://127.0.0.1:${qHttpPort}/api/status`)).json();
      assert.equal(httpCached.ok, true);
      assert.equal(usageExecCount, 1, 'GET /api/status within 60s TTL must hit cache');
      assert.equal(httpCached.quota.buckets[0].remainingPercent, 88.5);

      // Force-refresh via hub.status({ fresh: true }) + GET /api/quota?fresh=1 coalesces and updates
      const [forcedMcp, forcedHttp] = await Promise.all([
        qMcp.callTool('hub_exec', { code: 'return hub.assert(await hub.status({ fresh: true }), "stFresh");' }),
        fetch(`http://127.0.0.1:${qHttpPort}/api/quota?fresh=1`).then((r) => r.json()),
      ]);
      assert.equal(forcedMcp.data.ok, true);
      assert.equal(forcedHttp.supported, true);
      assert.equal(usageExecCount, 2, 'Concurrent force-refresh calls must coalesce into one agy usage invocation');
      assert.equal(forcedMcp.data.result.quota.buckets[0].remainingPercent, 77.1);
      assert.equal(forcedHttp.buckets[0].remainingPercent, 77.1);

      // Fallback when agy binary is unavailable (`agyBin: null`): cleanly reads persisted quota-snapshot.json
      const fallbackAdapter = createAntigravityAdapter({ agyBin: null });
      const fallbackQ = await fallbackAdapter.fetchLiveQuota({ dataDir: liveQuotaDir });
      assert.equal(fallbackQ.supported, true, 'Missing agy binary must fall back to persisted quota-snapshot.json');
      assert.equal(fallbackQ.buckets[0].remainingPercent, 77.1);
      assert.equal(fallbackQ.buckets[0].resetAt, reset5hIso);
    } finally {
      if (qMcp) await qMcp.close().catch(() => {});
      await new Promise((r) => qHttpSrv.close(r));
      qHub.stop({ flush: false });
    }

    console.log('[test-isolated] Live Antigravity quota (`agy usage --json`, 60s cache, coalesced force-refresh, snapshot fallback, hub.status().quota & GET /api/status) verified.');
  }

  // 33. Federated Per-Peer Live Quota (GET /api/federation/info, hub.quota({ includePeers: true }), SQLite persistence, zero PII leakage, HTTP GET /api/quota?includePeers=1)
  {
    const { createHttpHandler } = await import(pathToFileURL(CORE_HTTP_MJS).href);
    const savedFedEnabled = process.env.PERSONAL_HUB_FEDERATION_ENABLED;
    const savedFedDiscovery = process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
    const savedFedHost = process.env.PERSONAL_HUB_FEDERATION_HOST;
    const savedFedPort = process.env.PERSONAL_HUB_FEDERATION_PORT;
    process.env.PERSONAL_HUB_FEDERATION_ENABLED = '1';
    process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = '0';
    process.env.PERSONAL_HUB_FEDERATION_HOST = '127.0.0.1';
    delete process.env.PERSONAL_HUB_FEDERATION_PORT;

    const fqDirA = join(tmpDir, 'fed-quota-hub-a');
    const fqDirB = join(tmpDir, 'fed-quota-hub-b');
    mkdirSync(fqDirA, { recursive: true });
    mkdirSync(fqDirB, { recursive: true });

    const resetA5h = new Date(Date.now() + 3 * 3600_000).toISOString();
    const resetAWk = new Date(Date.now() + 48 * 3600_000).toISOString();
    const resetB5h = new Date(Date.now() + 1.5 * 3600_000).toISOString();
    const resetBWk = new Date(Date.now() + 72 * 3600_000).toISOString();

    const makePeerUsageJson = (email, g5h, gWk, r5h, rWk) =>
      JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        email,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: g5h, reset_time: r5h },
                  { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: gWk, reset_time: rWk },
                ],
              },
            ],
          },
        },
      });

    let bG5h = 0.15;
    let bGWk = 0.91;
    const fqAdapterA = createAntigravityAdapter({
      agyBin: '/mock/bin/agy-a',
      quotaCacheTtlMs: 60_000,
      execFn: async () => ({ ok: true, stdout: makePeerUsageJson('secret-a@example.com', 0.82, 0.4, resetA5h, resetAWk), stderr: '' }),
    });
    const fqAdapterB = createAntigravityAdapter({
      agyBin: '/mock/bin/agy-b',
      quotaCacheTtlMs: 0, // always fresh on B so updates reflect immediately on peer ping/refresh
      execFn: async () => ({ ok: true, stdout: makePeerUsageJson('secret-b@example.com', bG5h, bGWk, resetB5h, resetBWk), stderr: '' }),
    });

    execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'fq-hub-a', '--port', '0', '--host', '127.0.0.1', '--data-dir', fqDirA, '--json']);
    execFileSync(process.execPath, [DAEMON_MJS, 'peer', 'init', '--name', 'fq-hub-b', '--port', '0', '--host', '127.0.0.1', '--data-dir', fqDirB, '--json']);

    let fqHubA = null;
    let fqHubB = null;
    let fqMcpA = null;
    let fqHttpSrvA = null;
    try {
      fqHubA = createHub({ dataDir: fqDirA, adapter: fqAdapterA, enableWakeHello: false });
      fqHubB = createHub({ dataDir: fqDirB, adapter: fqAdapterB, enableWakeHello: false });
      const stA = await fqHubA.startFederation();
      const stB = await fqHubB.startFederation();
      assert.equal(stA.ok, true);
      assert.equal(stB.ok, true);
      fqHubA.startIpcServer();
      fqHttpSrvA = createHttpServer(createHttpHandler(fqHubA));
      await new Promise((r) => fqHttpSrvA.listen(0, '127.0.0.1', r));
      const fqHttpPortA = fqHttpSrvA.address().port;

      const urlB = `http://127.0.0.1:${stB.port}`;
      const tokenB = fqHubB.ops.getPairInfo().token;

      // Direct federation /info endpoint must include sanitized PII-free quota
      const rawInfoRes = await fetch(`${urlB}/api/federation/info`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(rawInfoRes.status, 200);
      const rawInfoText = await rawInfoRes.text();
      assert.ok(!rawInfoText.includes('secret-b@example.com'), 'Federation /info must never leak raw email');
      const rawInfo = JSON.parse(rawInfoText);
      assert.equal(rawInfo.quota?.supported, true);
      assert.equal(rawInfo.quota?.accountHint, null);
      assert.equal(rawInfo.quota?.buckets?.[0]?.remainingPercent, 15);
      assert.equal(rawInfo.quota?.buckets?.[1]?.remainingPercent, 91);

      // Pair A -> B with ping: false first -> cached peer.quota starts null
      await fqHubA.ops.peers({ op: 'add', name: 'fq-hub-b', url: urlB, token: tokenB, ping: false });
      const coldList = await fqHubA.ops.peers({ op: 'list' });
      assert.equal(coldList.peers[0].quota, null, 'Unpinged peer should start with null cached quota');

      // Code Mode hub.quota({ includePeers: true }) auto-warms cold peer and returns both hosts' distinct quotas cleanly
      fqMcpA = createMcpClient({ PERSONAL_HUB_MCP_MODE: undefined }, fqDirA);
      const qExec1 = await fqMcpA.callTool('hub_exec', {
        code: `
          const q = hub.assert(await hub.quota({ includePeers: true }), "quota-all");
          const st = hub.assert(await hub.status(), "status");
          return { q, st };
        `,
      });
      assert.equal(qExec1.data.ok, true, `Federated hub.quota failed: ${qExec1.data.error}`);
      const serializedQ1 = JSON.stringify(qExec1.data.result);
      assert.ok(!serializedQ1.includes('secret-a@example.com') && !serializedQ1.includes('secret-b@example.com'), 'Zero PII leakage across federated quota');
      assert.equal(qExec1.data.result.q.nodeName, 'fq-hub-a');
      assert.equal(qExec1.data.result.q.buckets[0].remainingPercent, 82);
      assert.equal(qExec1.data.result.q.buckets[1].remainingPercent, 40);
      assert.equal(qExec1.data.result.q.buckets[0].resetAt, resetA5h);
      assert.equal(qExec1.data.result.q.peers.length, 1);
      assert.equal(qExec1.data.result.q.peers[0].name, 'fq-hub-b');
      assert.equal(qExec1.data.result.q.peers[0].remoteNodeName, 'fq-hub-b');
      assert.equal(qExec1.data.result.q.peers[0].quota.accountHint, null);
      assert.equal(qExec1.data.result.q.peers[0].quota.buckets[0].remainingPercent, 15);
      assert.equal(qExec1.data.result.q.peers[0].quota.buckets[0].resetAt, resetB5h);
      assert.equal(qExec1.data.result.q.peers[0].quota.buckets[1].remainingPercent, 91);
      assert.equal(qExec1.data.result.q.peers[0].quota.buckets[1].resetAt, resetBWk);
      assert.equal(qExec1.data.result.st.peers[0].quota.buckets[0].remainingPercent, 15);

      // Update B's quota -> hub.peers.ping refreshes PingResult.quota, Peer.quota, and hub.status().peers
      bG5h = 0.55;
      const qExec2 = await fqMcpA.callTool('hub_exec', {
        code: `
          const pinged = hub.assert(await hub.peers.ping("fq-hub-b"), "ping-b");
          const listed = hub.assert(await hub.peers.list(), "list-b");
          const st = hub.assert(await hub.status(), "status-2");
          return { pinged, listed, st };
        `,
      });
      assert.equal(qExec2.data.ok, true);
      assert.equal(qExec2.data.result.pinged.results[0].quota.buckets[0].remainingPercent, 55);
      assert.equal(qExec2.data.result.listed.peers[0].quota.buckets[0].remainingPercent, 55);
      assert.equal(qExec2.data.result.st.peers[0].quota.buckets[0].remainingPercent, 55);

      // HTTP GET /api/quota?includePeers=1 returns local + peers quota cleanly
      const httpQuotaAll = await (await fetch(`http://127.0.0.1:${fqHttpPortA}/api/quota?includePeers=1`)).json();
      assert.equal(httpQuotaAll.ok, true);
      assert.equal(httpQuotaAll.nodeName, 'fq-hub-a');
      assert.equal(httpQuotaAll.buckets[0].remainingPercent, 82);
      assert.equal(httpQuotaAll.peers[0].name, 'fq-hub-b');
      assert.equal(httpQuotaAll.peers[0].quota.buckets[0].remainingPercent, 55);

      // Restart hub A while hub B is offline -> cached peer.quota survives SQLite restart!
      await fqMcpA.close().catch(() => {});
      fqMcpA = null;
      await new Promise((r) => fqHttpSrvA.close(r));
      fqHttpSrvA = null;
      fqHubA.stop();
      fqHubA = null;
      fqHubB.stop();
      fqHubB = null;

      fqHubA = createHub({ dataDir: fqDirA, adapter: fqAdapterA, enableWakeHello: false });
      const persistedPeers = await fqHubA.ops.peers({ op: 'list' });
      assert.equal(persistedPeers.peers.length, 1);
      assert.equal(persistedPeers.peers[0].quota?.supported, true, 'Cached peer.quota must survive SQLite restart');
      assert.equal(persistedPeers.peers[0].quota?.buckets?.[0]?.remainingPercent, 55);
      assert.equal(persistedPeers.peers[0].quota?.buckets?.[1]?.remainingPercent, 91);
      assert.equal(persistedPeers.peers[0].quota?.accountHint, null);
    } finally {
      if (fqMcpA) await fqMcpA.close().catch(() => {});
      if (fqHttpSrvA) await new Promise((r) => fqHttpSrvA.close(r));
      if (fqHubA) fqHubA.stop();
      if (fqHubB) fqHubB.stop();
      if (savedFedEnabled === undefined) delete process.env.PERSONAL_HUB_FEDERATION_ENABLED;
      else process.env.PERSONAL_HUB_FEDERATION_ENABLED = savedFedEnabled;
      if (savedFedDiscovery === undefined) delete process.env.PERSONAL_HUB_FEDERATION_DISCOVERY;
      else process.env.PERSONAL_HUB_FEDERATION_DISCOVERY = savedFedDiscovery;
      if (savedFedHost === undefined) delete process.env.PERSONAL_HUB_FEDERATION_HOST;
      else process.env.PERSONAL_HUB_FEDERATION_HOST = savedFedHost;
      if (savedFedPort === undefined) delete process.env.PERSONAL_HUB_FEDERATION_PORT;
      else process.env.PERSONAL_HUB_FEDERATION_PORT = savedFedPort;
    }

    console.log('[test-isolated] Federated per-peer live quota (GET /api/federation/info, hub.quota({ includePeers: true }), SQLite persistence, zero PII leakage, GET /api/quota?includePeers=1) verified.');
  }

  console.log('[test-isolated] ALL_ISOLATED_E2E_CHECKS_PASSED');
} finally {
  if (mcp) await mcp.close().catch(() => {});
  if (sidecar && sidecar.exitCode === null) {
    sidecar.kill('SIGKILL');
  }
  rmSync(tmpDir, { recursive: true, force: true });
}
