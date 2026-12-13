// Managed output-gated watcher subprocess supervisor for Personal Hub.
// Zero external dependencies; spawns with shell: false and POSIX process-group isolation
// so disabling, deleting, reloading, or stopping Personal Hub leaves zero orphan processes.

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_MAX_LINE_BYTES = 64 * 1024;
const DEFAULT_MAX_STDERR_LINES = 20;
const DEFAULT_MAX_STDERR_LINE_CHARS = 512;
const DEFAULT_BACKOFF_INITIAL_MS = 2000;
const DEFAULT_BACKOFF_MAX_MS = 60000;
const DEFAULT_HEALTHY_RESET_MS = 60000;
const DEFAULT_KILL_GRACE_MS = 3000;
const DEFAULT_MAX_EVENTS_PER_MINUTE = 30;
const DEFAULT_DEDUPE_WINDOW_MS = 5000;

function readPositiveEnvMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function expandUserPath(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/')) return join(homedir(), s.slice(2));
  return s;
}

export function parseWatcherArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') return [];
  if (Array.isArray(rawArgs)) return rawArgs.map((a) => String(a));
  const str = String(rawArgs).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    const parsed = JSON.parse(str);
    if (!Array.isArray(parsed)) throw new Error('args JSON must be an array of strings');
    return parsed.map((a) => String(a));
  }
  // Minimal shell-like argv tokenizer (supports single/double quotes and backslash escapes)
  const out = [];
  let cur = '';
  let quote = null;
  let escaping = false;
  let tokenStarted = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escaping) {
      cur += ch;
      escaping = false;
      tokenStarted = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      tokenStarted = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        out.push(cur);
        cur = '';
        tokenStarted = false;
      }
      continue;
    }
    cur += ch;
    tokenStarted = true;
  }
  if (quote) throw new Error('Unclosed quote in args');
  if (tokenStarted) out.push(cur);
  return out;
}

export function parseWatcherEnv(rawEnv) {
  if (rawEnv === undefined || rawEnv === null || rawEnv === '') return {};
  let obj = rawEnv;
  if (typeof rawEnv === 'string') {
    const trimmed = rawEnv.trim();
    if (!trimmed) return {};
    obj = JSON.parse(trimmed);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('env must be a JSON object of string key-value pairs');
  }
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || '').trim();
    if (!key) continue;
    if (v === undefined || v === null) continue;
    clean[key] = String(v);
  }
  return clean;
}

function parseBoolFlag(v, fallback = false) {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no') return false;
    if (s === 'true' || s === '1' || s === 'yes') return true;
  }
  return Boolean(v);
}

/**
 * Parse a single stdout line from a watcher subprocess into a normalized event object.
 * Returns null for blank/whitespace-only lines.
 */
export function parseWatcherLine(rawLine, sched = {}) {
  const trimmed = String(rawLine ?? '').replace(/\r$/, '').trim();
  if (!trimmed) return null;

  const defaultTopic = String(sched.eventTopic || '').trim() || 'watcher.event';
  const defaultTitle = String(sched.title || sched.name || defaultTopic).trim();
  const defaultSound = sched.sound !== undefined ? String(sched.sound) : 'Glass';

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const topic = String(parsed.topic || '').trim() || defaultTopic;
        const title = String(parsed.title || '').trim() || defaultTitle;
        const payload = parsed.payload !== undefined ? parsed.payload : null;
        let message;
        if (parsed.message !== undefined && parsed.message !== null) {
          message = String(parsed.message);
        } else if (parsed.title) {
          message = String(parsed.title);
        } else if (payload !== null && payload !== undefined) {
          const preview = typeof payload === 'string' ? payload : JSON.stringify(payload);
          message = preview.length > 500 ? `${preview.slice(0, 500)}…` : preview;
        } else {
          message = trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
        }
        const dedupeKey =
          parsed.dedupeKey !== undefined && parsed.dedupeKey !== null
            ? String(parsed.dedupeKey).trim()
            : '';
        return {
          format: 'json',
          topic,
          title,
          message,
          payload,
          notifyUser: parseBoolFlag(parsed.notifyUser, false),
          sound: parsed.sound !== undefined ? String(parsed.sound) : defaultSound,
          dedupeKey,
          raw: trimmed,
        };
      }
    } catch {
      // Fall through to plain-text wrapper
    }
  }

  return {
    format: 'text',
    topic: defaultTopic,
    title: defaultTitle,
    message: trimmed,
    payload: { raw: trimmed, line: trimmed, watcher: sched.name || '' },
    notifyUser: false,
    sound: defaultSound,
    dedupeKey: '',
    raw: trimmed,
  };
}

function signalProcessTree(child, signal) {
  if (!child || !child.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      if (err && err.code === 'ESRCH') return;
      // Fall back to direct child signal
    }
  }
  try {
    child.kill(signal);
  } catch {}
}

export function createWatcherManager({
  onEvent,
  onLog = () => {},
  backoffInitialMs = readPositiveEnvMs('PERSONAL_HUB_WATCHER_BACKOFF_INITIAL_MS', DEFAULT_BACKOFF_INITIAL_MS),
  backoffMaxMs = readPositiveEnvMs('PERSONAL_HUB_WATCHER_BACKOFF_MAX_MS', DEFAULT_BACKOFF_MAX_MS),
  healthyResetMs = readPositiveEnvMs('PERSONAL_HUB_WATCHER_HEALTHY_RESET_MS', DEFAULT_HEALTHY_RESET_MS),
  killGraceMs = readPositiveEnvMs('PERSONAL_HUB_WATCHER_KILL_GRACE_MS', DEFAULT_KILL_GRACE_MS),
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  maxStderrLines = DEFAULT_MAX_STDERR_LINES,
  maxStderrLineChars = DEFAULT_MAX_STDERR_LINE_CHARS,
} = {}) {
  const entries = new Map();
  let stoppedGlobally = false;

  function getOrCreateEntry(id) {
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        id,
        schedule: null,
        child: null,
        watcherState: 'stopped',
        pid: null,
        startedAt: null,
        restartCount: 0,
        consecutiveFailures: 0,
        nextRestartAt: null,
        lastExitCode: null,
        lastSignal: null,
        lastEventAt: null,
        lastEmittedAt: 0,
        lastDedupeKey: '',
        lastDedupeAt: 0,
        recentEmitTimestamps: [],
        rateCapWarnedAt: 0,
        suppressedCount: 0,
        lastError: null,
        stderrTail: [],
        backoffTimer: null,
        healthyTimer: null,
        debounceTimer: null,
        pendingDebounceEvent: null,
        dispatchChain: Promise.resolve(),
        stopping: false,
      };
      entries.set(id, entry);
    }
    return entry;
  }

  function clearTimers(entry) {
    if (entry.backoffTimer) {
      clearTimeout(entry.backoffTimer);
      entry.backoffTimer = null;
    }
    if (entry.healthyTimer) {
      clearTimeout(entry.healthyTimer);
      entry.healthyTimer = null;
    }
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    entry.pendingDebounceEvent = null;
    entry.nextRestartAt = null;
  }

  function pushStderrLine(entry, line) {
    const clean = String(line ?? '').replace(/\r$/, '').trimEnd();
    if (!clean) return;
    const clipped = clean.length > maxStderrLineChars ? `${clean.slice(0, maxStderrLineChars)}…` : clean;
    entry.stderrTail.push(clipped);
    if (entry.stderrTail.length > maxStderrLines) {
      entry.stderrTail.splice(0, entry.stderrTail.length - maxStderrLines);
    }
  }

  function dispatchEventNow(entry, ev) {
    const sched = entry.schedule;
    if (!sched || !sched.enabled || entry.stopping || stoppedGlobally) return;

    const now = Date.now();
    const minIntervalMs = Math.max(0, Number(sched.minIntervalSeconds) || 0) * 1000;
    const debounceMs = Math.max(0, Number(sched.debounceMs) || 0);
    const maxPerMin =
      sched.maxEventsPerMinute !== undefined && sched.maxEventsPerMinute !== null
        ? Math.max(0, Number(sched.maxEventsPerMinute))
        : DEFAULT_MAX_EVENTS_PER_MINUTE;

    // 1. Consecutive dedupeKey suppression within dedupe window
    if (ev.dedupeKey) {
      const dedupeWindowMs = Math.max(minIntervalMs, debounceMs, DEFAULT_DEDUPE_WINDOW_MS);
      if (entry.lastDedupeKey === ev.dedupeKey && now - entry.lastDedupeAt < dedupeWindowMs) {
        entry.suppressedCount += 1;
        onLog(`Watcher "${sched.name}" suppressed duplicate event (dedupeKey="${ev.dedupeKey}")`);
        return;
      }
    }

    // 2. Per-watcher minIntervalSeconds cooldown
    if (minIntervalMs > 0 && entry.lastEmittedAt > 0 && now - entry.lastEmittedAt < minIntervalMs) {
      entry.suppressedCount += 1;
      onLog(`Watcher "${sched.name}" rate-limited event "${ev.topic}" (cooldown ${sched.minIntervalSeconds}s)`);
      return;
    }

    // 3. Sliding 60-second safety cap (maxEventsPerMinute)
    if (maxPerMin > 0) {
      const cutoff = now - 60000;
      entry.recentEmitTimestamps = entry.recentEmitTimestamps.filter((ts) => ts > cutoff);
      if (entry.recentEmitTimestamps.length >= maxPerMin) {
        entry.suppressedCount += 1;
        if (now - entry.rateCapWarnedAt >= 15000) {
          entry.rateCapWarnedAt = now;
          onLog(`Watcher "${sched.name}" hit maxEventsPerMinute (${maxPerMin}); suppressing burst`);
        }
        return;
      }
      entry.recentEmitTimestamps.push(now);
    }

    entry.lastEmittedAt = now;
    entry.lastEventAt = now;
    if (ev.dedupeKey) {
      entry.lastDedupeKey = ev.dedupeKey;
      entry.lastDedupeAt = now;
    } else {
      entry.lastDedupeKey = '';
      entry.lastDedupeAt = 0;
    }

    entry.dispatchChain = entry.dispatchChain
      .then(async () => {
        if (!entry.schedule || !entry.schedule.enabled || entry.stopping || stoppedGlobally) return;
        await onEvent?.(entry.schedule, ev);
      })
      .catch((err) => {
        entry.lastError = String(err?.message || err);
        onLog(`Watcher "${sched.name}" event dispatch error: ${entry.lastError}`);
      });
  }

  function handleParsedEvent(entry, ev) {
    const sched = entry.schedule;
    if (!sched || !sched.enabled || entry.stopping || stoppedGlobally) return;
    const debounceMs = Math.max(0, Number(sched.debounceMs) || 0);
    if (debounceMs > 0) {
      if (entry.debounceTimer) {
        clearTimeout(entry.debounceTimer);
        entry.suppressedCount += 1;
      }
      entry.pendingDebounceEvent = ev;
      entry.debounceTimer = setTimeout(() => {
        entry.debounceTimer = null;
        const latest = entry.pendingDebounceEvent;
        entry.pendingDebounceEvent = null;
        if (latest) dispatchEventNow(entry, latest);
      }, debounceMs);
      entry.debounceTimer.unref?.();
      return;
    }
    dispatchEventNow(entry, ev);
  }

  function attachLineReader(stream, { maxBytes, onLine, onOverflow }) {
    let chunks = [];
    let totalBytes = 0;
    let discarding = false;

    const flushLine = () => {
      if (!chunks.length) return;
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
      chunks = [];
      totalBytes = 0;
      onLine(buf.toString('utf8'));
    };

    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      let start = 0;
      while (start < buf.length) {
        const nlIdx = buf.indexOf(0x0a, start);
        if (nlIdx === -1) {
          if (!discarding) {
            const slice = buf.subarray(start);
            if (totalBytes + slice.length > maxBytes) {
              chunks = [];
              totalBytes = 0;
              discarding = true;
              onOverflow?.();
            } else {
              chunks.push(slice);
              totalBytes += slice.length;
            }
          }
          break;
        }
        if (discarding) {
          discarding = false;
        } else {
          const slice = buf.subarray(start, nlIdx);
          if (totalBytes + slice.length > maxBytes) {
            chunks = [];
            totalBytes = 0;
            onOverflow?.();
          } else {
            if (slice.length > 0) {
              chunks.push(slice);
              totalBytes += slice.length;
            }
            flushLine();
          }
        }
        start = nlIdx + 1;
      }
    });

    stream.on('end', () => {
      if (!discarding && totalBytes > 0) {
        flushLine();
      }
      chunks = [];
      totalBytes = 0;
      discarding = false;
    });
  }

  function scheduleBackoffRestart(entry, reasonMsg) {
    const sched = entry.schedule;
    if (!sched || !sched.enabled || entry.stopping || stoppedGlobally) {
      entry.watcherState = sched?.enabled ? 'stopped' : 'disabled';
      return;
    }
    entry.consecutiveFailures += 1;
    entry.restartCount += 1;
    const delayMs = Math.min(
      backoffMaxMs,
      Math.max(50, Math.round(backoffInitialMs * Math.pow(2, entry.consecutiveFailures - 1)))
    );
    entry.watcherState = 'backoff';
    entry.nextRestartAt = Date.now() + delayMs;
    if (reasonMsg) entry.lastError = reasonMsg;
    onLog(`Watcher "${sched.name}" restarting in ${Math.round(delayMs)}ms (${reasonMsg || 'unexpected exit'}, attempt #${entry.restartCount})`);

    entry.backoffTimer = setTimeout(() => {
      entry.backoffTimer = null;
      entry.nextRestartAt = null;
      if (!entry.schedule || !entry.schedule.enabled || entry.stopping || stoppedGlobally) return;
      spawnWatcher(entry);
    }, delayMs);
    entry.backoffTimer.unref?.();
  }

  function spawnWatcher(entry) {
    const sched = entry.schedule;
    if (!sched || !sched.enabled || entry.stopping || stoppedGlobally) return;
    if (entry.child) return;

    const command = String(sched.command || '').trim();
    if (!command) {
      entry.watcherState = 'stopped';
      entry.lastError = 'Watcher command is empty';
      return;
    }

    const args = Array.isArray(sched.args) ? sched.args.map(String) : [];
    const cwd = sched.cwd ? expandUserPath(sched.cwd) : undefined;
    const extraEnv = sched.env && typeof sched.env === 'object' ? sched.env : {};
    const env = {
      PYTHONUNBUFFERED: '1',
      ...process.env,
      ...extraEnv,
      PERSONAL_HUB_WATCHER_ID: sched.id,
      PERSONAL_HUB_WATCHER_NAME: sched.name,
    };

    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(cwd ? { cwd } : {}),
        env,
      });
    } catch (err) {
      const msg = `Failed to spawn "${command}": ${err?.message || err}`;
      pushStderrLine(entry, msg);
      scheduleBackoffRestart(entry, msg);
      return;
    }

    entry.child = child;
    entry.pid = child.pid ?? null;
    entry.startedAt = Date.now();
    entry.watcherState = 'running';
    entry.nextRestartAt = null;
    entry.lastError = null;
    onLog(`Watcher "${sched.name}" started (pid ${child.pid ?? '?'}): ${command}${args.length ? ' ' + args.join(' ') : ''}`);

    if (healthyResetMs > 0) {
      entry.healthyTimer = setTimeout(() => {
        entry.healthyTimer = null;
        if (entry.child === child && entry.watcherState === 'running') {
          entry.consecutiveFailures = 0;
        }
      }, healthyResetMs);
      entry.healthyTimer.unref?.();
    }

    if (child.stdout) {
      attachLineReader(child.stdout, {
        maxBytes: maxLineBytes,
        onLine: (line) => {
          if (entry.child !== child || entry.stopping || stoppedGlobally) return;
          const ev = parseWatcherLine(line, entry.schedule);
          if (ev) handleParsedEvent(entry, ev);
        },
        onOverflow: () => {
          if (entry.child !== child) return;
          const msg = `Dropped stdout line exceeding ${maxLineBytes} bytes`;
          pushStderrLine(entry, msg);
          onLog(`Watcher "${sched.name}": ${msg}`);
        },
      });
    }

    if (child.stderr) {
      attachLineReader(child.stderr, {
        maxBytes: maxLineBytes,
        onLine: (line) => {
          if (entry.child !== child) return;
          pushStderrLine(entry, line);
        },
        onOverflow: () => {
          if (entry.child !== child) return;
          pushStderrLine(entry, `[stderr line truncated > ${maxLineBytes} bytes]`);
        },
      });
    }

    let handledTermination = false;
    const handleExit = (code, signal, spawnErr = null) => {
      if (handledTermination) return;
      handledTermination = true;
      if (entry.healthyTimer) {
        clearTimeout(entry.healthyTimer);
        entry.healthyTimer = null;
      }
      if (entry.child !== child) return;
      entry.child = null;
      entry.pid = null;
      entry.lastExitCode = typeof code === 'number' ? code : null;
      entry.lastSignal = signal || null;

      if (entry.stopping || stoppedGlobally || !entry.schedule?.enabled) {
        entry.watcherState = entry.schedule?.enabled ? 'stopped' : 'disabled';
        return;
      }

      const reasonMsg = spawnErr
        ? `spawn error: ${spawnErr.message || spawnErr}`
        : `exited with ${code !== null && code !== undefined ? `code ${code}` : `signal ${signal || 'unknown'}`}`;
      if (spawnErr) pushStderrLine(entry, reasonMsg);
      scheduleBackoffRestart(entry, reasonMsg);
    };

    child.on('error', (err) => handleExit(null, null, err));
    child.on('exit', (code, signal) => handleExit(code, signal, null));
  }

  function start(sched) {
    if (!sched || sched.triggerType !== 'watcher') return;
    stoppedGlobally = false;
    const entry = getOrCreateEntry(sched.id);
    entry.schedule = sched;
    entry.stopping = false;
    if (!sched.enabled) {
      entry.watcherState = 'disabled';
      return;
    }
    if (entry.child || entry.backoffTimer) return;
    entry.consecutiveFailures = 0;
    spawnWatcher(entry);
  }

  function stop(id, { remove = false } = {}) {
    const entry = entries.get(id);
    if (!entry) return Promise.resolve({ ok: true, stopped: false });
    entry.stopping = true;
    clearTimers(entry);

    const child = entry.child;
    if (!child) {
      entry.pid = null;
      entry.watcherState = remove ? 'stopped' : (entry.schedule?.enabled ? 'stopped' : 'disabled');
      if (remove) entries.delete(id);
      return Promise.resolve({ ok: true, stopped: true });
    }

    return new Promise((resolvePromise) => {
      let settled = false;
      let killTimer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (entry.child === child) {
          entry.child = null;
          entry.pid = null;
        }
        entry.watcherState = remove ? 'stopped' : (entry.schedule?.enabled ? 'stopped' : 'disabled');
        if (remove) entries.delete(id);
        resolvePromise({ ok: true, stopped: true });
      };

      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }

      child.once('exit', finish);
      child.once('error', finish);
      signalProcessTree(child, 'SIGTERM');

      killTimer = setTimeout(() => {
        killTimer = null;
        if (!settled && child.exitCode === null && child.signalCode === null) {
          signalProcessTree(child, 'SIGKILL');
          const hardFinish = setTimeout(finish, 250);
          hardFinish.unref?.();
        }
      }, killGraceMs);
      killTimer.unref?.();
    });
  }

  async function restart(sched) {
    if (!sched || sched.triggerType !== 'watcher') return { ok: false, error: 'Not a watcher schedule' };
    await stop(sched.id, { remove: false });
    const entry = getOrCreateEntry(sched.id);
    entry.schedule = sched;
    entry.stopping = false;
    entry.consecutiveFailures = 0;
    entry.lastError = null;
    if (sched.enabled) {
      spawnWatcher(entry);
    }
    return { ok: true, runtime: getStatus(sched.id, sched.enabled) };
  }

  function syncSchedules(schedules = []) {
    const activeIds = new Set();
    for (const s of schedules) {
      if (s?.triggerType !== 'watcher') continue;
      activeIds.add(s.id);
      const entry = getOrCreateEntry(s.id);
      entry.schedule = s;
      if (s.enabled) {
        if (!entry.child && !entry.backoffTimer && !entry.stopping) {
          start(s);
        }
      } else {
        if (entry.child || entry.backoffTimer) {
          stop(s.id, { remove: false }).catch(() => {});
        } else {
          entry.watcherState = 'disabled';
        }
      }
    }
    for (const id of [...entries.keys()]) {
      if (!activeIds.has(id)) {
        stop(id, { remove: true }).catch(() => {});
      }
    }
  }

  function stopAll({ force = false } = {}) {
    stoppedGlobally = true;
    const promises = [];
    for (const [id, entry] of entries.entries()) {
      entry.stopping = true;
      clearTimers(entry);
      const child = entry.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        signalProcessTree(child, force ? 'SIGKILL' : 'SIGTERM');
        if (!force) {
          const t = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              signalProcessTree(child, 'SIGKILL');
            }
          }, Math.min(killGraceMs, 1500));
          t.unref?.();
        }
        promises.push(
          new Promise((res) => {
            child.once('exit', res);
            const fallback = setTimeout(res, Math.min(killGraceMs, 1800));
            fallback.unref?.();
          })
        );
      }
      entry.child = null;
      entry.pid = null;
      entry.watcherState = 'stopped';
    }
    return Promise.all(promises);
  }

  function getStatus(id, enabled = true) {
    const entry = entries.get(id);
    if (!entry) {
      return {
        watcherState: enabled ? 'stopped' : 'disabled',
        pid: null,
        startedAt: null,
        restartCount: 0,
        lastExitCode: null,
        lastSignal: null,
        lastEventAt: null,
        nextRestartAt: null,
        suppressedCount: 0,
        lastError: null,
        stderrTail: [],
      };
    }
    return {
      watcherState: enabled ? entry.watcherState : 'disabled',
      pid: entry.pid,
      startedAt: entry.startedAt,
      restartCount: entry.restartCount,
      lastExitCode: entry.lastExitCode,
      lastSignal: entry.lastSignal,
      lastEventAt: entry.lastEventAt,
      nextRestartAt: entry.nextRestartAt,
      suppressedCount: entry.suppressedCount,
      lastError: entry.lastError,
      stderrTail: entry.stderrTail.slice(),
    };
  }

  function getRunningCount() {
    let n = 0;
    for (const entry of entries.values()) {
      if (entry.watcherState === 'running' && entry.pid) n += 1;
    }
    return n;
  }

  return {
    start,
    stop,
    restart,
    syncSchedules,
    stopAll,
    getStatus,
    getRunningCount,
  };
}
