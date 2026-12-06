// Antigravity runtime adapter: delegates session spawn, message delivery, and metadata lookup to agentapi CLI.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execCommand } from './exec.mjs';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const CONVERSATION_ID_FIELD_RE = /(?:^|[^\\])"conversationId"\s*:\s*"([0-9a-f-]{36})"/i;

/** Extract the created conversation/session UUID from agentapi new-conversation output. */
function extractSpawnSessionId(stdout, stderr) {
  const trimmed = String(stdout || '').trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      const fromJson =
        parsed?.response?.newConversation?.conversationId ||
        parsed?.newConversation?.conversationId ||
        parsed?.conversationId ||
        parsed?.sessionId;
      if (fromJson && String(fromJson).trim()) {
        return String(fromJson).trim();
      }
    } catch {
      // Non-JSON stdout; fall through to targeted field regex then bare UUID regex.
    }
  }

  const combined = `${stdout || ''}\n${stderr || ''}`;
  const targetedMatch = combined.match(CONVERSATION_ID_FIELD_RE);
  if (targetedMatch) return targetedMatch[1];

  const match = combined.match(UUID_RE);
  return match ? match[0] : null;
}

/** Resolve the agentapi executable and fixed subcommand prefix for the current host. */
export function getAgentApiInvoker() {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe) return { file: exe, prefix: ['agentapi'] };
  const bin = join(homedir(), '.gemini', 'antigravity', 'bin', 'agentapi');
  if (existsSync(bin)) return { file: bin, prefix: [] };
  return { file: 'agentapi', prefix: [] };
}

/** Check whether Antigravity's agentapi binary/hook is available on this machine. */
export function hasAgentApiAvailable() {
  if (process.env.ANTIGRAVITY_AGENTAPI_EXE) return true;
  return existsSync(join(homedir(), '.gemini', 'antigravity', 'bin', 'agentapi'));
}

/** Create the Antigravity runtime adapter. */
export function createAntigravityAdapter({ execFn = execCommand } = {}) {
  return {
    name: 'antigravity',

    async spawnSession(prompt, { model = 'flash', title, profile } = {}) {
      const { file, prefix } = getAgentApiInvoker();
      const args = [...prefix, 'new-conversation'];
      if (model) args.push(`--model=${model}`);
      if (title) args.push(`--title=${title}`);
      if (profile) args.push(`--profile=${profile}`);
      args.push(String(prompt));

      const res = await execFn(file, args, { timeoutMs: 60000 });
      const sessionId = extractSpawnSessionId(res.stdout, res.stderr);
      if (!res.ok) {
        return {
          ok: false,
          sessionId,
          conversationId: sessionId,
          error: (res.stderr || res.stdout || res.error || 'agentapi new-conversation failed').trim(),
        };
      }
      return {
        ok: true,
        sessionId,
        conversationId: sessionId,
        output: res.stdout.trim(),
      };
    },

    async sendMessage(sessionId, message, { title } = {}) {
      const { file, prefix } = getAgentApiInvoker();
      const args = [...prefix, 'send-message'];
      if (title) args.push('--title', String(title));
      args.push(String(sessionId), String(message));

      const res = await execFn(file, args, { timeoutMs: 45000 });
      if (!res.ok) {
        return {
          ok: false,
          error: (res.stderr || res.stdout || res.error || 'agentapi send-message failed').trim(),
        };
      }
      let parsed = {};
      try {
        if (res.stdout.trim()) parsed = JSON.parse(res.stdout.trim());
      } catch {
        parsed = { raw: res.stdout.trim() };
      }
      return { ok: true, result: parsed };
    },

    async getSessionMetadata(sessionId) {
      const { file, prefix } = getAgentApiInvoker();
      const res = await execFn(
        file,
        [...prefix, 'get-conversation-metadata', String(sessionId)],
        { timeoutMs: 20000 },
      );
      if (!res.ok) {
        return { ok: false, error: (res.stderr || res.stdout || res.error || '').trim() };
      }
      try {
        return { ok: true, metadata: res.stdout.trim() ? JSON.parse(res.stdout.trim()) : {} };
      } catch {
        return { ok: true, metadata: { raw: res.stdout.trim() } };
      }
    },
  };
}
