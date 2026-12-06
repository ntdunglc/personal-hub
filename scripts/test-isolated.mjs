#!/usr/bin/env node
// Isolated end-to-end verification harness for Personal Hub sidecar + MCP server.
// Uses a temporary PERSONAL_HUB_DATA_DIR and mock sidecar_sdk / agentapi invoker so it
// never touches live ~/.gemini/antigravity/personal-hub or live hub.sock.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS = join(ROOT, 'sidecars', 'hub', 'main.mjs');
const APP_JS = join(ROOT, 'sidecars', 'hub', 'app.js');
const CRON_MJS = join(ROOT, 'sidecars', 'hub', 'cron.mjs');
const MCP_MJS = join(ROOT, 'mcp', 'server.mjs');

// 1. Syntax verification
for (const file of [MAIN_MJS, APP_JS, CRON_MJS, MCP_MJS]) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}
console.log('[test-isolated] Syntax check passed for all 4 JS/MJS files.');

const tmpDir = mkdtempSync(join(tmpdir(), 'personal-hub-isolated-'));
const sockPath = join(tmpDir, 'hub.sock');
const stateFile = join(tmpDir, 'state.json');
const agentApiLog = join(tmpDir, 'agentapi-calls.jsonl');
const failFlagPath = join(tmpDir, 'fail-agentapi.flag');

// Mock sidecar_sdk via Node --import loader hook
const mockSdkLoader = join(tmpDir, 'mock-sdk-loader.mjs');
writeFileSync(
  mockSdkLoader,
  `import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'sidecar_sdk') return { shortCircuit: true, url: 'virtual:sidecar_sdk' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'virtual:sidecar_sdk') {
      return {
        shortCircuit: true,
        format: 'module',
        source: \`
          export class Response { constructor(body, opts = {}) { this.body = body; this.opts = opts; } }
          export class SidecarApp { page() {} api() {} async run() {} }
        \`,
      };
    }
    return nextLoad(url, context);
  },
});
`
);

// Mock ANTIGRAVITY_AGENTAPI_EXE script (records send-message calls without touching live sessions)
const mockAgentApi = join(tmpDir, 'mock-agentapi.mjs');
writeFileSync(
  mockAgentApi,
  `#!${process.execPath}
import { appendFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(agentApiLog)}, JSON.stringify(args) + '\\n');
if (existsSync(${JSON.stringify(failFlagPath)})) {
  process.stderr.write('Simulated transient agentapi failure\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ sendMessage: { ok: true, args } }));
`
);
chmodSync(mockAgentApi, 0o755);

function rpc(op, params = {}) {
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
        res.on('end', () => resolvePromise(JSON.parse(data || '{}')));
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function createMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [MCP_MJS], {
    env: {
      ...process.env,
      PERSONAL_HUB_DATA_DIR: tmpDir,
      ...envOverrides,
    },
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
    ['--import', pathToFileURL(mockSdkLoader).href, MAIN_MJS],
    {
      env: {
        ...process.env,
        PERSONAL_HUB_DATA_DIR: tmpDir,
        ANTIGRAVITY_AGENTAPI_EXE: mockAgentApi,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  for (let i = 0; i < 60 && !existsSync(sockPath); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(sockPath), 'Isolated hub.sock did not appear');

  // 3. Connect MCP client and verify initialization & tool schemas
  const envConvId = randomUUID();
  const envProjId = randomUUID();
  mcp = createMcpClient({
    ANTIGRAVITY_CONVERSATION_ID: envConvId,
    ANTIGRAVITY_PROJECT_ID: envProjId,
  });
  const initRes = await mcp.request('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(initRes.result?.serverInfo?.name, 'personal_hub_mcp');

  const toolsRes = await mcp.request('tools/list');
  const tools = toolsRes.result?.tools || [];
  assert.equal(tools.length, 12, 'Expected 12 MCP tools');
  const regSchema = tools.find((t) => t.name === 'hub_register_agent')?.inputSchema;
  assert.ok(regSchema?.properties?.homeDir, 'hub_register_agent schema must expose homeDir');
  assert.ok(regSchema?.properties?.agentType, 'hub_register_agent schema must expose agentType');
  const handoffSchema = tools.find((t) => t.name === 'hub_handoff_agent')?.inputSchema;
  assert.ok(handoffSchema?.properties?.newConversationId, 'hub_handoff_agent schema must exist');

  // 4. Verify clean defaultState via hub_status
  const st = await mcp.callTool('hub_status');
  assert.equal(st.data.ok, true);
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

  // 7. Register long-running reporting to chief-of-staff + custom homeDir preservation on heartbeat
  const lrConvId = randomUUID();
  const customHome = join(tmpDir, 'agents', 'ops-custom');
  const regLr = await mcp.callTool('hub_register_agent', {
    name: 'ops-lead',
    conversationId: lrConvId,
    agentType: 'long-running',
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
  assert.equal(hbLr.data.agent.agentType, 'long-running');
  assert.equal(hbLr.data.agent.reportsTo, 'chief-of-staff');
  assert.equal(hbLr.data.agent.homeDir, customHome);

  // 8. Reject long-running -> long-running & self-reporting
  const nestedLr = await mcp.callTool('hub_register_agent', {
    name: 'nested-lr',
    conversationId: randomUUID(),
    agentType: 'long-running',
    reportsTo: 'ops-lead',
  });
  assert.equal(nestedLr.data.ok, false);

  const selfRep = await mcp.callTool('hub_register_agent', {
    name: 'self-rep',
    conversationId: randomUUID(),
    agentType: 'worker',
    reportsTo: 'self-rep',
  });
  assert.equal(selfRep.data.ok, false);

  // 9. Register worker -> ops-lead (empty homeDir) and reject worker -> worker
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
  assert.equal(subWorker.data.ok, false);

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

  const seededState = JSON.parse(readFileSync(stateFile, 'utf8'));
  seededState.schedules = [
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
  writeFileSync(stateFile, JSON.stringify(seededState, null, 2));

  // Boot sidecar2 against seeded state and trigger deterministic tick
  sidecar = spawn(
    process.execPath,
    ['--import', pathToFileURL(mockSdkLoader).href, MAIN_MJS],
    {
      env: {
        ...process.env,
        PERSONAL_HUB_DATA_DIR: tmpDir,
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
  assert.equal(schedMap['legacy-once-undefined'].runCount, 1, 'legacy once without catchUp field must default to catchUp=true');
  assert.equal(schedMap['legacy-once-undefined'].lastStatus, 'ok');
  assert.equal(schedMap['legacy-once-undefined'].enabled, false);

  const inboxRes = await mcp.callTool('hub_inbox', { limit: 20 });
  const catchupNotif = inboxRes.data.items.find((n) => n.topic === 'schedule.catchup-missed');
  const ontimeNotif = inboxRes.data.items.find((n) => n.topic === 'schedule.ontime-every-min');
  assert.ok(catchupNotif?.subtitle.includes(`cron-catchup:${missedCron}`), 'catch-up reason must be cron-catchup:<expr>');
  assert.ok(ontimeNotif?.subtitle.includes('cron:* * * * *'), 'on-time reason must remain cron:<expr>');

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

  // Clear failure sentinel, wait past 120ms backoff, and retry succeeds
  rmSync(failFlagPath, { force: true });
  await new Promise((r) => setTimeout(r, 150));
  await rpc('tick');
  rOnce = (await mcp.callTool('hub_schedule_list')).data.schedules.find((s) => s.id === retryOnceId);
  assert.equal(rOnce.lastStatus, 'ok');
  assert.equal(rOnce.runCount, 1);
  assert.equal(rOnce.retryCount, 0);
  assert.equal(rOnce.nextRetryAt, null);
  assert.equal(rOnce.enabled, false, 'maxRuns: 1 must auto-disable after retry succeeds');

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

  const schedAfterH1 = await mcp.callTool('hub_schedule_list', {});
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
  const flushedState = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.ok(flushedState.logs[0].includes('Graceful reload requested'));

  // 14. Verify MCP offlineFallback while sidecar is stopped
  const offStatus = await mcp.callTool('hub_status');
  assert.equal(offStatus.data.ok, true);
  assert.equal(offStatus.data.running, false);

  const offDiscover = await mcp.callTool('hub_discover_agents', { reportsTo: 'chief-of-staff' });
  assert.equal(offDiscover.data.ok, true);
  assert.equal(offDiscover.data.running, false);
  assert.equal(offDiscover.data.count, 1);
  assert.equal(offDiscover.data.agents[0].homeDir, customHome);
  assert.equal(offDiscover.data.agents[0].generation, 3);
  assert.equal(offDiscover.data.agents[0].handoffHistory.length, 2);
  assert.ok(offDiscover.data.agents[0].previousConversationId);

  await mcp.close();
  console.log('[test-isolated] ALL_ISOLATED_E2E_CHECKS_PASSED');
} finally {
  if (mcp) await mcp.close().catch(() => {});
  if (sidecar && sidecar.exitCode === null) {
    sidecar.kill('SIGKILL');
  }
  rmSync(tmpDir, { recursive: true, force: true });
}
