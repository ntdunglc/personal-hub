// Shared quota snapshot reader & normalizer for Personal Hub adapters.
// Reads a local JSON snapshot file written by a runtime status hook or command
// and normalizes it into a host-agnostic quota object for core/ and ui/.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_QUOTA_SNAPSHOT_NAME = 'quota-snapshot.json';
export const DEFAULT_QUOTA_STALE_MS = 30 * 60 * 1000;

const BUCKET_PRIORITY = ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'];

function formatBucketLabel(id) {
  const key = String(id || '').trim().toLowerCase();
  if (key === 'gemini-5h') return 'Gemini (5h)';
  if (key === 'gemini-weekly') return 'Gemini (Weekly)';
  if (key === '3p-5h') return '3P Models (5h)';
  if (key === '3p-weekly') return '3P Models (Weekly)';
  return String(id || 'Quota')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Normalize raw quota map or array into sorted host-agnostic bucket entries. */
export function normalizeQuotaBuckets(rawQuota, now = Date.now()) {
  if (!rawQuota || typeof rawQuota !== 'object') return [];

  const entries = Array.isArray(rawQuota)
    ? rawQuota
        .filter((b) => b && typeof b === 'object')
        .map((b, idx) => [String(b.id || `bucket-${idx}`), b])
    : Object.entries(rawQuota);

  const buckets = [];
  for (const [rawId, val] of entries) {
    if (!val || typeof val !== 'object') continue;
    const id = String(rawId || '').trim();
    if (!id) continue;

    const rawFrac = val.remainingFraction ?? val.remaining_fraction;
    const remainingFraction =
      typeof rawFrac === 'number' && Number.isFinite(rawFrac)
        ? Math.max(0, Math.min(1, rawFrac))
        : null;

    const remainingPercent =
      remainingFraction !== null
        ? Math.round(remainingFraction * 1000) / 10
        : (typeof val.remainingPercent === 'number' && Number.isFinite(val.remainingPercent)
            ? Math.max(0, Math.min(100, Math.round(val.remainingPercent * 10) / 10))
            : null);

    const rawAmt = val.remainingAmount ?? val.remaining_amount;
    const remainingAmount =
      typeof rawAmt === 'number' && Number.isFinite(rawAmt) ? rawAmt : null;

    const resetAtRaw = val.resetAt ?? val.reset_time ?? null;
    const resetAt = resetAtRaw ? String(resetAtRaw).trim() : null;
    const parsedResetMs = resetAt ? Date.parse(resetAt) : NaN;
    let resetInSeconds = null;
    if (Number.isFinite(parsedResetMs)) {
      resetInSeconds = Math.max(0, Math.round((parsedResetMs - now) / 1000));
    } else {
      const rawSec = val.resetInSeconds ?? val.reset_in_seconds;
      if (typeof rawSec === 'number' && Number.isFinite(rawSec)) {
        resetInSeconds = Math.max(0, Math.round(rawSec));
      }
    }

    const bucket = {
      id,
      label: String(val.label || '').trim() || formatBucketLabel(id),
      remainingFraction,
      remainingPercent,
      remainingAmount,
      resetAt,
      resetInSeconds,
      disabled: Boolean(val.disabled),
    };
    const windowVal = String(val.window || '').trim();
    if (windowVal) bucket.window = windowVal;
    const groupVal = String(val.group || '').trim();
    if (groupVal) bucket.group = groupVal;
    buckets.push(bucket);
  }

  buckets.sort((a, b) => {
    const ia = BUCKET_PRIORITY.indexOf(a.id.toLowerCase());
    const ib = BUCKET_PRIORITY.indexOf(b.id.toLowerCase());
    if (ia !== -1 || ib !== -1) {
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    }
    return a.id.localeCompare(b.id);
  });

  return buckets;
}

/** Build a normalized unsupported quota response. */
export function unsupportedQuota({ source = 'none', canRefresh = false, reason = '' } = {}) {
  return {
    ok: true,
    supported: false,
    source,
    updatedAt: null,
    stale: false,
    canRefresh: Boolean(canRefresh),
    planTier: null,
    accountHint: null,
    buckets: [],
    ...(reason ? { reason } : {}),
  };
}

/** Read and normalize a local quota snapshot JSON file from dataDir (or explicit path). */
export function readQuotaSnapshotFile(
  snapshotPath,
  {
    source = 'snapshot',
    canRefresh = false,
    staleAfterMs = Number(process.env.PERSONAL_HUB_QUOTA_STALE_MS) || DEFAULT_QUOTA_STALE_MS,
    now = Date.now(),
  } = {},
) {
  if (!snapshotPath || !existsSync(snapshotPath)) {
    return unsupportedQuota({ source, canRefresh, reason: 'No quota snapshot file found' });
  }
  try {
    const raw = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    if (!raw || typeof raw !== 'object') {
      return unsupportedQuota({ source, canRefresh, reason: 'Invalid quota snapshot format' });
    }
    const buckets = normalizeQuotaBuckets(raw.buckets || raw.quota, now);
    if (!buckets.length) {
      return unsupportedQuota({ source: raw.source || source, canRefresh, reason: 'Quota snapshot has no buckets' });
    }
    let updatedAt = Number(raw.quotaUpdatedAt || raw.updatedAt || 0);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
      try {
        updatedAt = Math.round(statSync(snapshotPath).mtimeMs);
      } catch {
        updatedAt = now;
      }
    }
    const stale = staleAfterMs > 0 && now - updatedAt > staleAfterMs;
    return {
      ok: true,
      supported: true,
      source: String(raw.source || source),
      updatedAt,
      stale,
      canRefresh: Boolean(canRefresh),
      planTier: raw.planTier || raw.plan_tier || null,
      accountHint: raw.accountHint || null,
      buckets,
    };
  } catch (err) {
    return unsupportedQuota({
      source,
      canRefresh,
      reason: `Failed to read quota snapshot: ${err.message}`,
    });
  }
}

/** Resolve the standard quota snapshot file path inside a hub dataDir. */
export function getQuotaSnapshotPath(dataDir, filename = DEFAULT_QUOTA_SNAPSHOT_NAME) {
  return dataDir ? join(dataDir, filename) : '';
}
