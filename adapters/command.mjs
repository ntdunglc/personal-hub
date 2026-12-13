// Generic command runtime adapter for non-Antigravity hosts (Claude Code, Codex, Gemini CLI, custom scripts).
// Configured via PERSONAL_HUB_CMD_SPAWN, PERSONAL_HUB_CMD_SEND, and PERSONAL_HUB_CMD_META.
// Arguments are tokenized safely in JS and invoked with execCommand (no /bin/sh), passing context
// both in HUB_* environment variables and optional {{PLACEHOLDER}} argv tokens.

import { existsSync, statSync, writeFileSync } from 'node:fs';
import { execCommand } from './exec.mjs';
import { getQuotaSnapshotPath, normalizeQuotaBuckets, readQuotaSnapshotFile } from './quota.mjs';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Parse a command spec (JSON argv array or whitespace/quote-tokenized string) without shell expansion. */
function parseCommandTemplate(spec) {
  const raw = String(spec || '').trim();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length) return arr.map((x) => String(x));
    } catch {}
  }

  const tokens = [];
  let cur = '';
  let quote = null;
  let escapeNext = false;
  for (const ch of raw) {
    if (escapeNext) {
      cur += ch;
      escapeNext = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escapeNext = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens.length ? tokens : null;
}

function substituteTokens(tokens, vars) {
  return tokens.map((tok) =>
    tok.replace(/\{\{([A-Z0-9_]+)\}\}/g, (full, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? '') : full
    )
  );
}

function resolveTimeoutMs(specificEnvName, defaultMs, explicitMs) {
  const candidates = [
    explicitMs,
    specificEnvName ? process.env[specificEnvName] : undefined,
    process.env.PERSONAL_HUB_CMD_TIMEOUT_MS,
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 100) return Math.round(n);
  }
  return defaultMs;
}

function pickIdFromObject(obj, { allowGenericId = false } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const t = String(obj.type || '').trim();
  let candidate = null;
  if (t === 'thread.started') {
    candidate = obj.thread_id || obj.threadId;
  } else if (t === 'session') {
    candidate = obj.id || obj.session_id || obj.sessionId;
  } else if (t === 'result') {
    candidate = obj.session_id || obj.sessionId;
  }
  if (!candidate) {
    candidate =
      obj.sessionId ||
      obj.session_id ||
      obj.threadId ||
      obj.thread_id ||
      obj.conversationId ||
      obj.conversation_id ||
      (allowGenericId ? obj.id : null);
  }
  const cleaned = candidate !== undefined && candidate !== null ? String(candidate).trim() : '';
  return cleaned || null;
}

function extractSessionId(stdout, stderr) {
  const trimmed = String(stdout || '').trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      const id = pickIdFromObject(parsed, { allowGenericId: true });
      if (id) return id;
    } catch {}

    const lines = trimmed.split(/\r?\n/);
    let genericFallback = null;
    for (const line of lines) {
      const s = line.trim();
      if (!s || !s.startsWith('{')) continue;
      try {
        const obj = JSON.parse(s);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
        const t = String(obj.type || '').trim();
        if (t === 'thread.started') {
          const tid = String(obj.thread_id || obj.threadId || '').trim();
          if (tid) return tid;
        }
        if (t === 'session') {
          const sid = String(obj.id || obj.session_id || obj.sessionId || '').trim();
          if (sid) return sid;
        }
        if (t === 'result') {
          const rid = String(obj.session_id || obj.sessionId || '').trim();
          if (rid) return rid;
        }
        if (!genericFallback) {
          genericFallback = pickIdFromObject(obj, { allowGenericId: false });
        }
      } catch {}
    }
    if (genericFallback) return genericFallback;
  }

  const combined = `${stdout || ''}\n${stderr || ''}`;
  const uuidMatch = combined.match(UUID_RE);
  if (uuidMatch) return uuidMatch[0];
  if (trimmed && !/\s/.test(trimmed) && trimmed.length <= 128) return trimmed;
  return null;
}

function parseJsonOrRaw(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    const events = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || !s.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object') events.push(parsed);
      } catch {}
    }
    if (events.length > 0) {
      return { events, last: events[events.length - 1] };
    }
    return { raw: trimmed };
  }
}

/** Create a shell-free command adapter configured by PERSONAL_HUB_CMD_* or named PERSONAL_HUB_RUNTIME_<NAME>_* env vars. */
export function createCommandAdapter({
  name = 'command',
  spawnCmd,
  sendCmd,
  metaCmd,
  quotaCmd,
  archiveCmd,
  renameCmd,
  fallbackToEnv,
  execFn = execCommand,
} = {}) {
  const adapterName = String(name || 'command').trim().toLowerCase() || 'command';
  const useDefaultEnv = fallbackToEnv !== undefined ? Boolean(fallbackToEnv) : adapterName === 'command';
  const readCmd = (explicit, envKey) => (explicit !== undefined ? explicit : (useDefaultEnv ? process.env[envKey] : undefined));
  const missingHint = (opLabel, envKey) =>
    adapterName === 'command'
      ? `Command adapter ${opLabel} is not configured (set ${envKey})`
      : `Runtime "${adapterName}" ${opLabel} is not configured (set PERSONAL_HUB_RUNTIME_${adapterName.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${envKey.replace(/^PERSONAL_HUB_CMD_/, '')})`;

  const hasQuotaCmd = () => Boolean(parseCommandTemplate(readCmd(quotaCmd, 'PERSONAL_HUB_CMD_QUOTA')));
  const hasArchiveCmd = () => Boolean(parseCommandTemplate(readCmd(archiveCmd, 'PERSONAL_HUB_CMD_ARCHIVE')));
  const hasRenameCmd = () => Boolean(parseCommandTemplate(readCmd(renameCmd, 'PERSONAL_HUB_CMD_RENAME')));

  return {
    name: adapterName,

    canArchiveSession() {
      return hasArchiveCmd();
    },

    canRenameSession() {
      return hasRenameCmd();
    },

    async archiveSession(sessionId, { archived = true } = {}) {
      const sid = String(sessionId || '').trim();
      if (!sid) return { ok: false, error: 'sessionId is required' };
      const tpl = parseCommandTemplate(readCmd(archiveCmd, 'PERSONAL_HUB_CMD_ARCHIVE'));
      if (!tpl) {
        return {
          ok: false,
          unsupported: true,
          error: missingHint('archive', 'PERSONAL_HUB_CMD_ARCHIVE'),
        };
      }
      const archivedStr = Boolean(archived) ? 'true' : 'false';
      const vars = {
        SESSION_ID: sid,
        CONVERSATION_ID: sid,
        ARCHIVED: archivedStr,
      };
      const [file, ...rawArgs] = substituteTokens(tpl, vars);
      const env = {
        ...process.env,
        HUB_OP: 'archive',
        HUB_SESSION_ID: sid,
        HUB_CONVERSATION_ID: sid,
        HUB_ARCHIVED: archivedStr,
      };
      const res = await execFn(file, rawArgs, {
        timeoutMs: resolveTimeoutMs('PERSONAL_HUB_CMD_ARCHIVE_TIMEOUT_MS', 30000),
        env,
      });
      if (!res.ok) {
        return {
          ok: false,
          error: (res.stderr || res.stdout || res.error || 'Command archive failed').trim(),
        };
      }
      return {
        ok: true,
        sessionId: sid,
        conversationId: sid,
        archived: Boolean(archived),
        result: parseJsonOrRaw(res.stdout),
      };
    },

    async renameSession(sessionId, title) {
      const sid = String(sessionId || '').trim();
      const cleanTitle = String(title ?? '').trim();
      if (!sid) return { ok: false, error: 'sessionId is required' };
      if (!cleanTitle) return { ok: false, error: 'title is required' };
      const tpl = parseCommandTemplate(readCmd(renameCmd, 'PERSONAL_HUB_CMD_RENAME'));
      if (!tpl) {
        return {
          ok: false,
          unsupported: true,
          error: missingHint('rename', 'PERSONAL_HUB_CMD_RENAME'),
        };
      }
      const vars = {
        SESSION_ID: sid,
        CONVERSATION_ID: sid,
        TITLE: cleanTitle,
      };
      const [file, ...rawArgs] = substituteTokens(tpl, vars);
      const env = {
        ...process.env,
        HUB_OP: 'rename',
        HUB_SESSION_ID: sid,
        HUB_CONVERSATION_ID: sid,
        HUB_TITLE: cleanTitle,
      };
      const res = await execFn(file, rawArgs, {
        timeoutMs: resolveTimeoutMs('PERSONAL_HUB_CMD_RENAME_TIMEOUT_MS', 30000),
        env,
      });
      if (!res.ok) {
        return {
          ok: false,
          error: (res.stderr || res.stdout || res.error || 'Command rename failed').trim(),
        };
      }
      return {
        ok: true,
        sessionId: sid,
        conversationId: sid,
        title: cleanTitle,
        result: parseJsonOrRaw(res.stdout),
      };
    },

    async spawnSession(prompt, { model = '', title = '', profile = '' } = {}) {
      const tpl = parseCommandTemplate(readCmd(spawnCmd, 'PERSONAL_HUB_CMD_SPAWN'));
      if (!tpl) {
        return {
          ok: false,
          sessionId: null,
          conversationId: null,
          error: missingHint('spawn', 'PERSONAL_HUB_CMD_SPAWN'),
        };
      }
      const vars = {
        PROMPT: String(prompt ?? ''),
        MODEL: String(model ?? ''),
        TITLE: String(title ?? ''),
        PROFILE: String(profile ?? ''),
      };
      const [file, ...rawArgs] = substituteTokens(tpl, vars);
      const env = {
        ...process.env,
        HUB_OP: 'spawn',
        HUB_PROMPT: vars.PROMPT,
        HUB_MODEL: vars.MODEL,
        HUB_TITLE: vars.TITLE,
        HUB_PROFILE: vars.PROFILE,
      };
      const res = await execFn(file, rawArgs, {
        timeoutMs: resolveTimeoutMs('PERSONAL_HUB_CMD_SPAWN_TIMEOUT_MS', 120000),
        env,
      });
      const sessionId = extractSessionId(res.stdout, res.stderr);
      if (!res.ok) {
        return {
          ok: false,
          sessionId,
          conversationId: sessionId,
          error: (res.stderr || res.stdout || res.error || 'Command spawn failed').trim(),
        };
      }
      return {
        ok: true,
        sessionId,
        conversationId: sessionId,
        output: res.stdout.trim(),
      };
    },

    async sendMessage(sessionId, message, { title = '' } = {}) {
      const tpl = parseCommandTemplate(readCmd(sendCmd, 'PERSONAL_HUB_CMD_SEND'));
      if (!tpl) {
        return {
          ok: false,
          error: missingHint('send', 'PERSONAL_HUB_CMD_SEND'),
        };
      }
      const sid = String(sessionId ?? '');
      const vars = {
        SESSION_ID: sid,
        CONVERSATION_ID: sid,
        MESSAGE: String(message ?? ''),
        TITLE: String(title ?? ''),
      };
      const [file, ...rawArgs] = substituteTokens(tpl, vars);
      const env = {
        ...process.env,
        HUB_OP: 'send',
        HUB_SESSION_ID: sid,
        HUB_CONVERSATION_ID: sid,
        HUB_MESSAGE: vars.MESSAGE,
        HUB_TITLE: vars.TITLE,
      };
      const res = await execFn(file, rawArgs, {
        timeoutMs: resolveTimeoutMs('PERSONAL_HUB_CMD_SEND_TIMEOUT_MS', 120000),
        env,
      });
      if (!res.ok) {
        return {
          ok: false,
          error: (res.stderr || res.stdout || res.error || 'Command send failed').trim(),
        };
      }
      return { ok: true, result: parseJsonOrRaw(res.stdout) };
    },

    async getSessionMetadata(sessionId) {
      const tpl = parseCommandTemplate(readCmd(metaCmd, 'PERSONAL_HUB_CMD_META'));
      if (!tpl) {
        return {
          ok: false,
          error: missingHint('metadata lookup', 'PERSONAL_HUB_CMD_META'),
        };
      }
      const sid = String(sessionId ?? '');
      const vars = { SESSION_ID: sid, CONVERSATION_ID: sid };
      const [file, ...rawArgs] = substituteTokens(tpl, vars);
      const env = {
        ...process.env,
        HUB_OP: 'metadata',
        HUB_SESSION_ID: sid,
        HUB_CONVERSATION_ID: sid,
      };
      const res = await execFn(file, rawArgs, {
        timeoutMs: resolveTimeoutMs(null, 20000),
        env,
      });
      if (!res.ok) {
        return { ok: false, error: (res.stderr || res.stdout || res.error || 'Command metadata lookup failed').trim() };
      }
      return { ok: true, metadata: parseJsonOrRaw(res.stdout) };
    },

    getQuota({ dataDir } = {}) {
      const snapPath = getQuotaSnapshotPath(dataDir);
      return readQuotaSnapshotFile(snapPath, {
        source: adapterName,
        canRefresh: hasQuotaCmd(),
      });
    },

    async refreshQuota({ dataDir } = {}) {
      const tpl = parseCommandTemplate(readCmd(quotaCmd, 'PERSONAL_HUB_CMD_QUOTA'));
      if (!tpl) {
        return {
          ok: false,
          error: missingHint('quota refresh', 'PERSONAL_HUB_CMD_QUOTA'),
        };
      }
      const snapPath = getQuotaSnapshotPath(dataDir);
      let prevMtimeMs = null;
      if (snapPath && existsSync(snapPath)) {
        try { prevMtimeMs = statSync(snapPath).mtimeMs; } catch {}
      }

      const vars = { DATA_DIR: String(dataDir ?? '') };
      const [file, ...rawArgs] = substituteTokens(tpl, vars);
      const env = {
        ...process.env,
        HUB_OP: 'quota',
        HUB_DATA_DIR: vars.DATA_DIR,
      };
      const res = await execFn(file, rawArgs, {
        timeoutMs: resolveTimeoutMs(null, 20000),
        env,
      });
      if (!res.ok) {
        return { ok: false, error: (res.stderr || res.stdout || res.error || 'Command quota refresh failed').trim() };
      }

      const trimmed = String(res.stdout || '').trim();
      let afterMtimeMs = null;
      if (snapPath && existsSync(snapPath)) {
        try { afterMtimeMs = statSync(snapPath).mtimeMs; } catch {}
      }
      const snapUpdatedOnDisk = afterMtimeMs !== null && afterMtimeMs !== prevMtimeMs;

      if (trimmed) {
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          const cur = this.getQuota({ dataDir });
          return {
            ok: false,
            supported: Boolean(cur.supported),
            canRefresh: true,
            error: 'PERSONAL_HUB_CMD_QUOTA returned invalid JSON',
          };
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const cur = this.getQuota({ dataDir });
          return {
            ok: false,
            supported: Boolean(cur.supported),
            canRefresh: true,
            error: 'PERSONAL_HUB_CMD_QUOTA returned invalid JSON object',
          };
        }
        if (parsed.quota !== undefined || parsed.buckets !== undefined) {
          const buckets = normalizeQuotaBuckets(parsed.quota ?? parsed.buckets);
          if (buckets.length === 0) {
            const cur = this.getQuota({ dataDir });
            return {
              ok: false,
              supported: Boolean(cur.supported),
              canRefresh: true,
              error: 'PERSONAL_HUB_CMD_QUOTA returned no valid quota buckets',
            };
          }
          if (snapPath) {
            try {
              writeFileSync(snapPath, JSON.stringify({ updatedAt: Date.now(), ...parsed }, null, 2) + '\n', { mode: 0o600 });
            } catch {}
          }
          return this.getQuota({ dataDir });
        }
        if (!snapUpdatedOnDisk) {
          const cur = this.getQuota({ dataDir });
          return {
            ok: false,
            supported: Boolean(cur.supported),
            canRefresh: true,
            error: 'PERSONAL_HUB_CMD_QUOTA JSON output must include a "quota" or "buckets" field',
          };
        }
        return this.getQuota({ dataDir });
      }

      if (!snapUpdatedOnDisk) {
        const cur = this.getQuota({ dataDir });
        return {
          ok: false,
          supported: Boolean(cur.supported),
          canRefresh: true,
          error: 'PERSONAL_HUB_CMD_QUOTA produced no JSON output and did not update quota-snapshot.json',
        };
      }
      return this.getQuota({ dataDir });
    },
  };
}
