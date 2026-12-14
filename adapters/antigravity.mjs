// Antigravity runtime adapter: uses ConversationService HTTP+JSON (CreateConversation, UpdateConversation, GetConversation) with agentapi CLI fallback.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execCommand } from './exec.mjs';
import { getQuotaSnapshotPath, readQuotaSnapshotFile } from './quota.mjs';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const CONVERSATION_ID_FIELD_RE = /(?:^|[^\\])"conversationId"\s*:\s*"([0-9a-f-]{36})"/i;

const PTY_REFRESH_PY = `
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

agy = os.environ["HUB_AGY_BIN"]
snap = os.environ["HUB_QUOTA_SNAPSHOT"]
timeout_s = float(os.environ.get("HUB_QUOTA_TIMEOUT_S", "10"))
prev_ts = 0
try:
    with open(snap, "r", encoding="utf-8") as f:
        d = json.load(f)
        prev_ts = int(d.get("quotaUpdatedAt") or d.get("updatedAt") or 0)
except Exception:
    pass

t0 = time.monotonic()
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 120, 0, 0))
env = os.environ.copy()
env["TERM"] = "xterm-256color"
proc = subprocess.Popen(
    [agy],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=os.path.expanduser("~"),
    env=env,
    close_fds=True,
    start_new_session=True,
)
os.close(slave)

refreshed = False
deadline = t0 + timeout_s
while time.monotonic() < deadline and proc.poll() is None:
    r, _, _ = select.select([master], [], [], 0.15)
    if r:
        try:
            if not os.read(master, 4096):
                break
        except OSError:
            break
    try:
        with open(snap, "r", encoding="utf-8") as f:
            d = json.load(f)
        ts = int(d.get("quotaUpdatedAt") or d.get("updatedAt") or 0)
        if ts > prev_ts and d.get("quota") and len(d["quota"]) > 0:
            refreshed = True
            break
    except Exception:
        pass

try:
    os.write(master, b"\\x04\\x04")
except OSError:
    pass
for _ in range(10):
    if proc.poll() is not None:
        break
    time.sleep(0.1)
if proc.poll() is None:
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
os.close(master)
sys.exit(0 if refreshed else 2)
`.trim();

/** Locate the installed Antigravity CLI binary if present on this machine. */
export function resolveAgyCliBinary() {
  const override = String(process.env.PERSONAL_HUB_AGY_BIN || '').trim();
  if (override) return existsSync(override) ? override : null;
  const candidates = [
    join(homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/** Check whether Antigravity CLI has a statusLine hook configured for quota capture. */
export function hasAgyQuotaHookConfigured() {
  try {
    const settingsPath = join(homedir(), '.gemini', 'antigravity-cli', 'settings.json');
    if (!existsSync(settingsPath)) return false;
    const cfg = JSON.parse(readFileSync(settingsPath, 'utf8'));
    return Boolean(cfg?.statusLine?.command && cfg?.statusLine?.enabled !== false);
  } catch {
    return false;
  }
}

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

const SAFE_CREATE_FALLBACK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'EPIPE',
]);

function isSafeCreateConversationFallbackError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return false;
  const code = String(err.code || err.cause?.code || '').trim().toUpperCase();
  return SAFE_CREATE_FALLBACK_ERROR_CODES.has(code);
}

/** Create the Antigravity runtime adapter. */
export function createAntigravityAdapter({
  execFn = execCommand,
  fetchFn = globalThis.fetch,
  lsAddress,
  csrfToken,
  projectId: defaultProjectId,
  quotaSnapshotPath,
  quotaStaleAfterMs,
  canRefreshQuota,
  refreshQuotaFn,
} = {}) {
  let inFlightRefresh = null;

  const resolveConversationServiceConfig = () => {
    const addr = String(lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
    const token = String(csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
    return { addr, token };
  };

  const isRefreshAvailable = () => {
    if (typeof canRefreshQuota === 'boolean') return canRefreshQuota;
    if (typeof refreshQuotaFn === 'function') return true;
    return process.platform !== 'win32' && Boolean(resolveAgyCliBinary()) && hasAgyQuotaHookConfigured();
  };

  const resolveSnapPath = (dataDir) => quotaSnapshotPath || getQuotaSnapshotPath(dataDir);

  const canUseConversationService = () => {
    const { addr, token } = resolveConversationServiceConfig();
    return Boolean(addr && token && typeof fetchFn === 'function');
  };

  async function updateConversationAnnotations(sessionId, annotations, { featureLabel = 'Conversation update' } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return { ok: false, error: 'sessionId is required' };
    const { addr, token } = resolveConversationServiceConfig();
    if (!addr || !token) {
      return {
        ok: false,
        unsupported: true,
        error: `${featureLabel} requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN in the sidecar environment`,
      };
    }
    if (typeof fetchFn !== 'function') {
      return { ok: false, unsupported: true, error: 'global fetch is unavailable in this Node runtime' };
    }
    const base = /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr.replace(/\/+$/, '')}`;
    const url = `${base}/product.v1.ConversationService/UpdateConversation`;
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': token,
        },
        body: JSON.stringify({
          conversationId: sid,
          annotations,
        }),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15000) : undefined,
      });
      const text = await res.text();
      let parsed = null;
      if (text.trim()) {
        try { parsed = JSON.parse(text); } catch {}
      }
      if (!res.ok) {
        return {
          ok: false,
          error: parsed?.message || parsed?.error || text.trim() || `ConversationService/UpdateConversation failed (HTTP ${res.status})`,
        };
      }
      return {
        ok: true,
        sessionId: sid,
        conversationId: sid,
        conversation: parsed?.conversation || parsed || null,
      };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  async function createConversationViaService(
    prompt,
    { model = 'flash', title, projectId, environmentId, tags } = {}
  ) {
    const { addr, token } = resolveConversationServiceConfig();
    if (!addr || !token || typeof fetchFn !== 'function') {
      return { ok: false, fallback: true, error: 'ConversationService is unavailable' };
    }
    const base = /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr.replace(/\/+$/, '')}`;
    const url = `${base}/product.v1.ConversationService/CreateConversation`;
    const effectiveModel = String(model || '').trim() || 'flash';
    const cleanTitle = String(title || '').trim();
    const cleanProjectId = String(projectId || '').trim();
    const cleanEnvironmentId = String(environmentId || '').trim();
    const cleanTags = Array.isArray(tags)
      ? tags.map((t) => String(t || '').trim()).filter(Boolean)
      : [];

    const payload = {
      model: effectiveModel,
      prompt: [{ text: String(prompt) }],
    };
    if (cleanTitle) payload.title = cleanTitle;
    if (cleanProjectId) payload.projectId = cleanProjectId;
    if (cleanEnvironmentId && cleanProjectId) payload.environmentId = cleanEnvironmentId;
    if (cleanTags.length) payload.tags = cleanTags;

    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': token,
        },
        body: JSON.stringify(payload),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(30000) : undefined,
      });
      const text = await res.text();
      let parsed = null;
      if (text.trim()) {
        try { parsed = JSON.parse(text); } catch {}
      }
      if (!res.ok) {
        const unimplemented =
          res.status === 404 ||
          res.status === 405 ||
          res.status === 501 ||
          String(parsed?.code || '').trim().toLowerCase() === 'unimplemented';
        return {
          ok: false,
          fallback: unimplemented,
          transport: 'conversation-service',
          error:
            parsed?.message ||
            parsed?.error ||
            text.trim() ||
            `ConversationService/CreateConversation failed (HTTP ${res.status})`,
        };
      }
      const sessionId =
        String(
          parsed?.conversation?.id ||
          parsed?.id ||
          parsed?.conversationId ||
          ''
        ).trim() || null;
      const returnedProjectId = String(
        parsed?.conversation?.metadata?.projectId ||
        parsed?.metadata?.projectId ||
        cleanProjectId ||
        ''
      ).trim();
      return {
        ok: true,
        sessionId,
        conversationId: sessionId,
        ...(returnedProjectId ? { projectId: returnedProjectId } : {}),
        transport: 'conversation-service',
        conversation: parsed?.conversation || parsed || null,
        output: text.trim(),
      };
    } catch (err) {
      return {
        ok: false,
        fallback: isSafeCreateConversationFallbackError(err),
        transport: 'conversation-service',
        error: String(err?.message || err),
      };
    }
  }

  return {
    name: 'antigravity',

    canArchiveSession() {
      return canUseConversationService();
    },

    canRenameSession() {
      return canUseConversationService();
    },

    async archiveSession(sessionId, { archived = true } = {}) {
      const res = await updateConversationAnnotations(
        sessionId,
        { archived: Boolean(archived) },
        { featureLabel: 'Session archiving' }
      );
      if (!res.ok) return res;
      return { ...res, archived: Boolean(archived) };
    },

    async renameSession(sessionId, title) {
      const cleanTitle = String(title ?? '').trim();
      if (!cleanTitle) return { ok: false, error: 'title is required' };
      const res = await updateConversationAnnotations(
        sessionId,
        { title: cleanTitle },
        { featureLabel: 'Session renaming' }
      );
      if (!res.ok) return res;
      return { ...res, title: cleanTitle };
    },

    async spawnSession(prompt, { model = 'flash', title, profile, projectId, environmentId, tags } = {}) {
      const cleanProfile = String(profile || '').trim();
      const effectiveModel = String(model || '').trim() || 'flash';
      const effectiveProjectId =
        projectId !== undefined
          ? String(projectId || '').trim()
          : String(defaultProjectId ?? process.env.ANTIGRAVITY_PROJECT_ID ?? '').trim();

      if (!cleanProfile && canUseConversationService()) {
        const csRes = await createConversationViaService(prompt, {
          model: effectiveModel,
          title,
          projectId: effectiveProjectId,
          environmentId,
          tags,
        });
        if (csRes.ok || !csRes.fallback) {
          const { fallback: _ignored, ...cleanRes } = csRes;
          return cleanRes;
        }
      }

      const { file, prefix } = getAgentApiInvoker();
      const args = [...prefix, 'new-conversation'];
      args.push(`--model=${effectiveModel}`);
      if (title) args.push(`--title=${title}`);
      if (cleanProfile) args.push(`--profile=${cleanProfile}`);
      args.push(String(prompt));

      const res = await execFn(file, args, { timeoutMs: 60000 });
      const sessionId = extractSpawnSessionId(res.stdout, res.stderr);
      if (!res.ok) {
        return {
          ok: false,
          sessionId,
          conversationId: sessionId,
          transport: 'agentapi',
          error: (res.stderr || res.stdout || res.error || 'agentapi new-conversation failed').trim(),
        };
      }
      return {
        ok: true,
        sessionId,
        conversationId: sessionId,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        transport: 'agentapi',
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

    async getConversationProjectId(sessionId) {
      const sid = String(sessionId || '').trim();
      if (!sid || !UUID_RE.test(sid)) return '';
      if (!canUseConversationService()) return '';
      const { addr, token } = resolveConversationServiceConfig();
      const base = /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr.replace(/\/+$/, '')}`;
      const url = `${base}/product.v1.ConversationService/GetConversation`;
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': token,
          },
          body: JSON.stringify({ conversationId: sid }),
          signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
        });
        if (!res.ok) return '';
        const text = await res.text();
        if (!text.trim()) return '';
        const parsed = JSON.parse(text);
        const proj = parsed?.metadata?.projectId || parsed?.conversation?.metadata?.projectId || '';
        return String(proj || '').trim();
      } catch {
        return '';
      }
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

    getQuota({ dataDir } = {}) {
      const snapPath = resolveSnapPath(dataDir);
      return readQuotaSnapshotFile(snapPath, {
        source: 'antigravity-cli-statusline',
        canRefresh: isRefreshAvailable(),
        staleAfterMs: quotaStaleAfterMs,
      });
    },

    async refreshQuota({ dataDir, timeoutMs = 10000 } = {}) {
      if (!isRefreshAvailable()) {
        return {
          ok: false,
          error: 'Zero-token quota refresh requires Antigravity CLI with an enabled statusLine hook',
        };
      }
      if (inFlightRefresh) return inFlightRefresh;

      const snapPath = resolveSnapPath(dataDir);
      const run = async () => {
        if (typeof refreshQuotaFn === 'function') {
          const custom = await refreshQuotaFn({ dataDir, snapshotPath: snapPath, timeoutMs });
          if (custom && custom.ok === false) return custom;
          return this.getQuota({ dataDir });
        }
        const agyBin = resolveAgyCliBinary();
        if (!agyBin) {
          return { ok: false, error: 'Antigravity CLI binary not found' };
        }
        const timeoutSec = Math.max(3, Math.min(30, Math.round(timeoutMs / 1000)));
        const env = {
          ...process.env,
          PERSONAL_HUB_DATA_DIR: dataDir || '',
          HUB_AGY_BIN: agyBin,
          HUB_QUOTA_SNAPSHOT: snapPath,
          HUB_QUOTA_TIMEOUT_S: String(timeoutSec),
        };
        const res = await execFn('python3', ['-c', PTY_REFRESH_PY], {
          timeoutMs: (timeoutSec + 6) * 1000,
          env,
        });
        if (!res.ok) {
          return {
            ok: false,
            error: (res.stderr || res.stdout || res.error || 'Quota refresh timed out before statusLine update').trim(),
          };
        }
        return this.getQuota({ dataDir });
      };

      inFlightRefresh = run().finally(() => {
        inFlightRefresh = null;
      });
      return inFlightRefresh;
    },
  };
}
