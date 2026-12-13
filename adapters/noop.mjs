// In-memory / no-op runtime adapter for headless MCP hosts or registry/notification-only deployments.

import { randomUUID } from 'node:crypto';
import { unsupportedQuota } from './quota.mjs';

const MAX_RECORDED_CALLS = 500;

/** Create an in-memory no-op adapter recording all session calls safely. */
export function createNoopAdapter() {
  const calls = [];
  const pushCall = (entry) => {
    calls.push(entry);
    if (calls.length > MAX_RECORDED_CALLS) calls.shift();
  };

  return {
    name: 'noop',
    calls,

    async spawnSession(prompt, { model = '', title = '', profile = '' } = {}) {
      const sessionId = randomUUID();
      pushCall({ op: 'spawnSession', sessionId, prompt, model, title, profile, at: Date.now() });
      return {
        ok: true,
        noop: true,
        sessionId,
        conversationId: sessionId,
        output: `noop:${sessionId}`,
      };
    },

    async sendMessage(sessionId, message, { title = '' } = {}) {
      const sid = String(sessionId || '');
      pushCall({ op: 'sendMessage', sessionId: sid, message, title, at: Date.now() });
      return {
        ok: true,
        noop: true,
        result: { recorded: true, sessionId: sid, callsCount: calls.length },
      };
    },

    async getSessionMetadata(sessionId) {
      const sid = String(sessionId || '');
      pushCall({ op: 'getSessionMetadata', sessionId: sid, at: Date.now() });
      return {
        ok: true,
        noop: true,
        metadata: {
          sessionId: sid,
          recordedCalls: calls.filter((c) => c.sessionId === sid).length,
        },
      };
    },

    getQuota() {
      return unsupportedQuota({ source: 'noop', canRefresh: false });
    },

    canArchiveSession() {
      return true;
    },

    canRenameSession() {
      return true;
    },

    async archiveSession(sessionId, { archived = true } = {}) {
      const sid = String(sessionId || '').trim();
      if (!sid) return { ok: false, error: 'sessionId is required' };
      pushCall({ op: 'archiveSession', sessionId: sid, archived: Boolean(archived), at: Date.now() });
      return {
        ok: true,
        noop: true,
        sessionId: sid,
        conversationId: sid,
        archived: Boolean(archived),
      };
    },

    async renameSession(sessionId, title) {
      const sid = String(sessionId || '').trim();
      const cleanTitle = String(title ?? '').trim();
      if (!sid) return { ok: false, error: 'sessionId is required' };
      if (!cleanTitle) return { ok: false, error: 'title is required' };
      pushCall({ op: 'renameSession', sessionId: sid, title: cleanTitle, at: Date.now() });
      return {
        ok: true,
        noop: true,
        sessionId: sid,
        conversationId: sid,
        title: cleanTitle,
      };
    },
  };
}
