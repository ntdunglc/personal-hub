// Personal Hub Aux-Pane UI controller — exposes every stored field across Agents, Schedules, Inbox, Logs & Raw Store.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const api = (url, opts = {}) => (window.sidecar?.fetch ? window.sidecar.fetch(url, opts) : fetch(url, opts));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let hubState = { agents: [], schedules: [], notifications: [], logs: [], counts: {} };
let lastRenderedSig = '';
const openDetailsKeys = new Set();
let agentQuery = '';
let agentFilter = 'all';
let scheduleQuery = '';
let scheduleFilter = 'all';
let inboxQuery = '';
let inboxFilter = 'all';
let selectedThreadKey = null;
let logQuery = '';
let activityFilter = 'all';
const inboxDrafts = new Map();

function getInboxDraft(id) {
  if (!inboxDrafts.has(id)) {
    inboxDrafts.set(id, { items: {}, note: '', quickReply: '' });
  }
  return inboxDrafts.get(id);
}

const isHumanActor = (v) => v === 'user' || v === 'user-ui';
const isInboxMessage = (n) => Boolean(n && (n.kind === 'user_notification' || n.kind === 'agent_message'));
const hasPendingDecision = (n) => Boolean(n && Array.isArray(n.items) && n.items.length > 0 && !n.userResponse);
const isNeedsReply = (n) => {
  if (!n || n.kind !== 'user_notification') return false;
  if (n.userResponse) return false;
  if (Array.isArray(n.items) && n.items.length > 0) return true;
  return !n.read && Boolean(n.replyTo);
};

// Remember which <details> sections the user expanded across background polls
document.addEventListener('toggle', (e) => {
  const el = e.target;
  if (el instanceof HTMLDetailsElement && el.dataset.detailsKey) {
    if (el.open) openDetailsKeys.add(el.dataset.detailsKey);
    else openDetailsKeys.delete(el.dataset.detailsKey);
  }
}, true);

function postJson(url, body) {
  return api(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  }).then((r) => r.json());
}

let toastTimer = null;
function getTopModalDialog() {
  try {
    const modals = $$('dialog[open]:modal');
    if (modals.length) return modals[modals.length - 1];
  } catch {}
  const open = $$('dialog[open]');
  return open.length ? open[open.length - 1] : null;
}

$$('dialog').forEach((dlg) => {
  dlg.addEventListener('close', () => {
    const el = $('#toast');
    if (!el || el.parentElement !== dlg) return;
    const wasOpen = el.classList.contains('show');
    document.body.appendChild(el);
    if (wasOpen && typeof el.showPopover === 'function') {
      try { el.showPopover(); } catch {}
    }
  });
});

function showToast(msg) {
  const el = $('#toast');
  if (!el) return;
  const targetHost = getTopModalDialog() || document.body;
  if (el.parentElement !== targetHost) {
    if (typeof el.hidePopover === 'function') {
      try { if (el.matches(':popover-open')) el.hidePopover(); } catch {}
    }
    targetHost.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  if (typeof el.showPopover === 'function') {
    try {
      if (el.matches(':popover-open')) el.hidePopover();
      el.showPopover();
    } catch {}
  } else {
    el.hidden = false;
  }
  if (typeof el.ariaNotify === 'function') {
    try { el.ariaNotify(String(msg)); } catch {}
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
    if (typeof el.hidePopover === 'function') {
      try {
        if (el.matches(':popover-open')) el.hidePopover();
      } catch {}
    } else {
      el.hidden = true;
    }
    if (el.parentElement !== document.body) {
      document.body.appendChild(el);
    }
  }, 3200);
}

function ago(ms) {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

function fmtTime(msOrIso) {
  if (!msOrIso) return '—';
  const d = new Date(msOrIso);
  if (Number.isNaN(d.getTime())) return String(msOrIso);
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function openConversation(conversationId) {
  if (!conversationId) return;
  if (window.sidecar?.ui?.toggleConversation) {
    window.sidecar.ui.toggleConversation(conversationId, { openSidePanel: false });
  } else if (window.parent && window.parent !== window) {
    window.parent.postMessage({
      type: 'toggle-conversation',
      payload: { conversationId, openSidePanel: false },
    }, '*');
  } else {
    navigator.clipboard?.writeText(conversationId);
    showToast(`Copied ID ${conversationId.slice(0, 8)}…`);
  }
}

// ---------------------------------------------------------------------------
// Tabs (focusgroup + keyboard fallback + beforematch)
// ---------------------------------------------------------------------------
const tabs = $$('.tablist [role="tab"]');
const panels = $$('.panels > [role="tabpanel"]');

let storeJsonDirty = true;

function isStoreTabActive() {
  return $('#tab-store')?.ariaSelected === 'true';
}

function flushRawStoreJson() {
  const el = $('#raw-store-json');
  if (!el) return;
  el.textContent = JSON.stringify(hubState, null, 2);
  storeJsonDirty = false;
}

function selectTab(targetTab) {
  tabs.forEach((tab, idx) => {
    const active = tab === targetTab;
    tab.ariaSelected = String(active);
    tab.toggleAttribute('focusgroupstart', active);
    tab.tabIndex = active ? 0 : -1;
    const panel = panels[idx];
    if (panel) panel.hidden = active ? false : 'until-found';
  });
  if (targetTab?.id === 'tab-store' && storeJsonDirty) {
    flushRawStoreJson();
  }
  targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
}

tabs.forEach((tab, idx) => {
  tab.tabIndex = idx === 0 ? 0 : -1;
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (e) => {
    if (['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      let next = idx;
      if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      if (e.key === 'Home') next = 0;
      if (e.key === 'End') next = tabs.length - 1;
      tabs[next].focus();
      selectTab(tabs[next]);
    }
  });
});

panels.forEach((panel, idx) => {
  panel.addEventListener('beforematch', () => selectTab(tabs[idx]));
});

// ---------------------------------------------------------------------------
// Dialog helpers (returnValue reset + Safari closedby="any" fallback)
// ---------------------------------------------------------------------------
for (const dlg of $$('dialog')) {
  dlg.addEventListener('close', () => { dlg.returnValue = ''; });
}
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dlg) => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dlg of $$('dialog[closedby="any"]')) {
    let downOutside = false;
    dlg.addEventListener('pointerdown', (e) => { downOutside = outside(e, dlg); });
    dlg.addEventListener('pointerup', (e) => { if (downOutside && outside(e, dlg)) dlg.close(); });
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function render() {
  const c = hubState.counts || {};
  $('#hub-dot').className = `status-dot ${hubState.running ? 'online' : 'offline'}`;
  $('#hub-subtitle').textContent = hubState.running
    ? `Always-on · ${hubState.timezone || 'local'} · uptime ${Math.floor((hubState.uptimeSec || 0) / 60)}m`
    : 'Hub offline';
  const inboxItems = (hubState.notifications || []).filter(isInboxMessage);
  const unreadInbox = c.unreadInbox ?? inboxItems.filter((n) => n.kind === 'user_notification' && !n.read).length;
  const needsReply = c.needsReply ?? inboxItems.filter(isNeedsReply).length;
  $('#stat-agents').textContent = `${c.onlineAgents ?? 0}/${c.agents ?? hubState.agents.length}`;
  $('#stat-agents-sub').textContent = 'Agents Online';
  $('#stat-schedules').textContent = `${c.activeSchedules ?? 0}/${c.schedules ?? hubState.schedules.length}`;
  $('#stat-schedules-sub').textContent = 'Active Jobs';
  $('#stat-unread').textContent = `${unreadInbox}/${inboxItems.length}`;
  $('#stat-unread-sub').textContent = needsReply ? `${needsReply} Needs Reply` : 'Inbox Unread';

  $('#agent-names-datalist').innerHTML = (hubState.agents || [])
    .map((a) => `<option value="${esc(a.name)}">${esc(a.role || a.displayName || a.name)}</option>`)
    .join('');

  const rtDatalist = $('#runtime-names-datalist');
  if (rtDatalist) {
    rtDatalist.innerHTML = (hubState.availableRuntimes || [hubState.adapter].filter(Boolean))
      .map((rt) => `<option value="${esc(rt)}">${esc(rt)}</option>`)
      .join('');
  }

  renderQuota();
  renderInbox();
  renderPeers();
  renderAgents();
  renderSchedules();
  renderLogs();
  renderStore();
}

let pairCountdownTimer = null;

function stopPairCountdown() {
  if (pairCountdownTimer) {
    clearInterval(pairCountdownTimer);
    pairCountdownTimer = null;
  }
}

function compactQuotaBucketLabel(b) {
  const id = String(b?.id || '').toLowerCase();
  if (id === 'gemini-5h') return 'G 5h';
  if (id === 'gemini-weekly') return 'G wk';
  if (id === '3p-5h') return '3P 5h';
  if (id === '3p-weekly') return '3P wk';
  return String(b?.label || b?.id || 'Quota').slice(0, 12);
}

function renderPeerQuotaBadges(q, maxCount = 2) {
  const buckets = Array.isArray(q?.buckets) ? q.buckets : [];
  if (!q?.supported || !buckets.length) return '';
  const shown = buckets.slice(0, maxCount);
  const fullSummary = buckets.map((b) => {
    const pct = typeof b.remainingPercent === 'number' ? `${Math.round(b.remainingPercent)}%` : '—';
    const reset = b.resetInSeconds !== null && b.resetInSeconds !== undefined
      ? ` (resets in ${fmtDurationSec(b.resetInSeconds)})`
      : (b.resetAt ? ` (resets ${fmtTime(b.resetAt)})` : '');
    return `${b.label || b.id}: ${pct}${reset}`;
  }).join('\n');
  return shown.map((b) => {
    const hasPct = typeof b.remainingPercent === 'number';
    const pct = hasPct ? `${Math.round(b.remainingPercent)}%` : '—';
    const tone = quotaTone(b.remainingPercent, Boolean(q.stale));
    return `<span class="badge badge-xs mono ${tone}" title="${esc(fullSummary)}">${esc(compactQuotaBucketLabel(b))} ${esc(pct)}</span>`;
  }).join('');
}

function renderPeers() {
  const wrap = $('#peers-section');
  if (!wrap) return;
  const fed = hubState.federation;
  const peers = Array.isArray(hubState.peers) ? hubState.peers : [];
  if (!fed && !peers.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const nodeLabel = fed?.nodeName || 'local';
  const listenBadge = fed?.listening
    ? `<span class="badge ok">listening :${esc(String(fed.port))}</span>`
    : fed?.enabled
      ? `<span class="badge warn">${esc(fed.lastError ? 'bind error' : 'starting')}</span>`
      : `<span class="badge">disabled</span>`;
  const rowsHtml = peers.length
    ? `<div class="peers-list">${peers.map((p) => {
        const dotClass = p.lastError ? 'err' : (p.lastSeenAt ? 'ok' : 'warn');
        const stText = p.lastError
          ? `err: ${p.lastError}`
          : (p.lastSeenAt ? `seen ${ago(p.lastSeenAt)}` : 'unverified');
        const queuedCount = Number(p.queuedCount) || 0;
        const quotaBadges = renderPeerQuotaBadges(p.quota, 2);
        return `
          <div class="peer-row">
            <div class="peer-info">
              <span class="dot-sm ${dotClass}" aria-hidden="true"></span>
              <strong>${esc(p.name)}</strong>
              <span class="muted mono">${esc(p.url)}</span>
              ${p.remoteNodeName && p.remoteNodeName !== p.name ? `<span class="badge badge-xs">node:${esc(p.remoteNodeName)}</span>` : ''}
              ${quotaBadges}
              ${queuedCount > 0 ? `<span class="badge warn badge-xs">${esc(String(queuedCount))} queued</span>` : ''}
              <span class="muted">${esc(stText)}</span>
            </div>
            <div class="qs-actions">
              ${queuedCount > 0 ? `<button type="button" class="btn btn-xs" data-peer-action="flush-outbox" data-peer-name="${esc(p.name)}">Retry</button>` : ''}
              <button type="button" class="btn btn-xs" data-peer-op="ping" data-peer-name="${esc(p.name)}">Ping</button>
              <button type="button" class="btn btn-xs btn-danger" data-peer-op="remove" data-peer-name="${esc(p.name)}">Remove</button>
            </div>
          </div>`;
      }).join('')}</div>`
    : `<p class="muted">No peer hubs paired yet. Click <strong>Pair New Machine</strong> on one machine and <strong>Join Nearby Hub</strong> on the other.</p>`;

  wrap.innerHTML = `
    <div class="peers-head">
      <div class="peers-title-wrap">
        <strong class="section-label">Peer Hubs</strong>
        <span class="badge mono">${esc(nodeLabel)}</span>
        ${listenBadge}
        ${fed?.tokenMasked ? `<span class="badge mono" title="Masked local federation token">${esc(fed.tokenMasked)}</span>` : ''}
      </div>
      <div class="btn-group">
        <button type="button" class="btn btn-xs btn-primary" data-peer-action="open-pin">Pair New Machine</button>
        <button type="button" class="btn btn-xs" data-peer-action="open-join">Join Nearby Hub</button>
        <button type="button" class="btn btn-xs" data-peer-action="open-add">+ Add Peer</button>
        <button type="button" class="btn btn-xs" data-peer-action="copy-pair">Copy Pairing Cmd</button>
      </div>
    </div>
    ${rowsHtml}`;
}

function fmtDurationSec(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  if (sec < 60) return '<1m';
  const totalMin = Math.round(sec / 60);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function quotaTone(pct, stale = false) {
  if (stale) return 'warn';
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '';
  if (pct <= 20) return 'err';
  if (pct <= 40) return 'warn';
  return 'ok';
}

function renderQuota() {
  const wrap = $('#quota-wrap');
  if (!wrap) return;
  const q = hubState.quota;
  const buckets = Array.isArray(q?.buckets) ? q.buckets : [];
  const hasBuckets = Boolean(q?.supported && buckets.length);
  const canBootstrap = Boolean(q?.canRefresh);
  if (!hasBuckets && !canBootstrap) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;

  const dotEl = $('#quota-dot');
  const pillTextEl = $('#quota-pill-text');
  const tierEl = $('#quota-plan-tier');
  const updEl = $('#quota-updated');
  const refreshBtn = $('#btn-quota-refresh');
  const bucketsEl = $('#quota-buckets');

  if (refreshBtn) refreshBtn.hidden = !q.canRefresh;

  if (!hasBuckets) {
    if (dotEl) dotEl.className = 'dot-sm';
    if (pillTextEl) pillTextEl.textContent = 'Quota —';
    if (tierEl) tierEl.textContent = q.planTier || 'Usage Quota';
    if (updEl) updEl.textContent = 'No snapshot yet';
    if (bucketsEl) {
      bucketsEl.innerHTML = '<div class="muted">Click ↻ to fetch current quota.</div>';
    }
    return;
  }

  const pctBuckets = buckets.filter((b) => typeof b.remainingPercent === 'number');
  const lowestPct = pctBuckets.length
    ? Math.min(...pctBuckets.map((b) => b.remainingPercent))
    : null;
  const primary = buckets[0];
  const primaryPct = typeof primary.remainingPercent === 'number'
    ? `${Math.round(primary.remainingPercent)}%`
    : (typeof primary.remainingAmount === 'number' ? String(primary.remainingAmount) : 'Active');

  const tone = quotaTone(lowestPct ?? primary.remainingPercent, Boolean(q.stale));
  if (dotEl) dotEl.className = `dot-sm ${tone}`;

  if (pillTextEl) {
    pillTextEl.textContent = `Quota ${primaryPct}${q.stale ? ' · stale' : ''}`;
  }

  if (tierEl) tierEl.textContent = q.planTier || 'Usage Quota';

  if (updEl) {
    const parts = [`Updated ${ago(q.updatedAt)}`];
    if (q.stale) parts.push('stale');
    if (q.accountHint) parts.push(q.accountHint);
    updEl.textContent = parts.join(' · ');
  }

  if (bucketsEl) {
    const localHtml = buckets.map((b) => {
      const hasPct = typeof b.remainingPercent === 'number';
      const pct = hasPct ? Math.max(0, Math.min(100, b.remainingPercent)) : null;
      const valText = hasPct
        ? `${Math.round(pct)}%`
        : (typeof b.remainingAmount === 'number' ? String(b.remainingAmount) : '—');
      const barTone = quotaTone(pct, false);
      const resetLabel = b.resetInSeconds !== null && b.resetInSeconds !== undefined
        ? `Resets in ${fmtDurationSec(b.resetInSeconds)}`
        : (b.resetAt ? `Resets ${fmtTime(b.resetAt)}` : '');
      return `
        <div class="quota-bucket">
          <div class="quota-bucket-top">
            <span class="quota-bucket-label">${esc(b.label || b.id)}</span>
            <span class="mono quota-bucket-val ${barTone}">${esc(valText)}</span>
          </div>
          ${hasPct ? `
            <div class="quota-bar" role="progressbar" aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(b.label || b.id)} remaining">
              <div class="quota-bar-fill ${barTone}" style="inline-size:${pct}%"></div>
            </div>` : ''}
          ${resetLabel ? `<div class="quota-bucket-sub muted" title="${esc(fmtTime(b.resetAt))}">${esc(resetLabel)}</div>` : ''}
        </div>`;
    }).join('');
    const peerQuotaList = (Array.isArray(hubState.peers) ? hubState.peers : [])
      .filter((p) => p?.quota?.supported && Array.isArray(p.quota.buckets) && p.quota.buckets.length > 0);
    const peersHtml = peerQuotaList.length
      ? `<div class="quota-peers-sep">
          <div class="quota-peers-head muted">Peer Hosts</div>
          ${peerQuotaList.map((p) => `
            <div class="quota-peer-row">
              <span class="quota-peer-name mono">${esc(p.name)}</span>
              <span class="quota-peer-badges">${renderPeerQuotaBadges(p.quota, 2)}</span>
            </div>`).join('')}
        </div>`
      : '';
    bucketsEl.innerHTML = localHtml + peersHtml;
  }
}

function formatAgentType(t) {
  if (t === 'chief-of-staff') return { label: '★ Chief of Staff', shortLabel: 'chief', cls: 'type-cos', rank: 0 };
  if (t === 'worker') return { label: '⚙ Worker', shortLabel: 'worker', cls: '', rank: 2 };
  return { label: '● Lead', shortLabel: 'lead', cls: 'accent', rank: 1 };
}

function agentStatusClass(effectiveStatus) {
  if (['online', 'idle', 'busy'].includes(effectiveStatus)) return 'ok';
  return effectiveStatus === 'stale' ? 'warn' : 'err';
}

function sortAgentsByHierarchy(list) {
  return [...list].sort((a, b) => {
    const rankDiff = formatAgentType(a.agentType).rank - formatAgentType(b.agentType).rank;
    if (rankDiff !== 0) return rankDiff;
    return (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0);
  });
}

function renderQuickSwitchTable(list) {
  const wrap = $('#agents-quick-switch');
  if (!list.length) {
    wrap.hidden = true;
    wrap.innerHTML = '';
    return;
  }
  const sorted = sortAgentsByHierarchy(list);
  const rows = sorted.map((a) => {
    const aType = a.agentType || 'lead';
    const typeMeta = formatAgentType(aType);
    const stClass = agentStatusClass(a.effectiveStatus);
    const gen = Number(a.generation) || 1;
    return `
      <tr>
        <td>
          <div class="qs-agent-cell">
            <button type="button" class="agent-link-btn mono" data-open-conv="${esc(a.conversationId)}" title="Switch to @${esc(a.name)} (${esc(a.effectiveStatus)})">
              <span class="dot-sm ${stClass}" aria-hidden="true"></span>
              <span>@${esc(a.name)}</span>
            </button>
            ${a.reportsTo ? `<span class="qs-sub-mgr mono">↑ @${esc(a.reportsTo)}</span>` : ''}
          </div>
        </td>
        <td>
          <span class="badge badge-xs ${typeMeta.cls}">${typeMeta.shortLabel}</span>
          ${gen > 1 ? `<span class="badge badge-xs">Gen ${gen}</span>` : ''}
        </td>
        <td class="mono muted col-reports-to">${a.reportsTo ? '@' + esc(a.reportsTo) : '—'}</td>
        <td>
          <span class="qs-actions">
            <button type="button" class="btn btn-xs" data-open-conv="${esc(a.conversationId)}" title="Open @${esc(a.name)} chat">↗ Open</button>
            <button type="button" class="btn btn-xs btn-primary" data-wake="${esc(a.name)}" aria-label="Message @${esc(a.name)}" title="Wake / Message @${esc(a.name)}">✉</button>
          </span>
        </td>
      </tr>`;
  }).join('');

  wrap.hidden = false;
  wrap.innerHTML = `
    <div class="quick-switch-head">
      <span>Quick Switch</span>
      <span>${sorted.length} ${sorted.length === 1 ? 'agent' : 'agents'}</span>
    </div>
    <div class="table-scroll" tabindex="0" role="region" aria-label="Quick switch agents">
      <table class="quick-table" aria-label="Quick switch agents">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Role</th>
            <th class="col-reports-to">Reports To</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function renderAgents() {
  const q = agentQuery.trim().toLowerCase();
  const list = (hubState.agents || []).filter((a) => {
    const aType = a.agentType || 'lead';
    if (agentFilter === 'online' && !['online', 'idle', 'busy'].includes(a.effectiveStatus)) return false;
    if (['chief-of-staff', 'lead', 'worker'].includes(agentFilter) && aType !== agentFilter) return false;
    if (q) {
      const hay = [
        a.name, a.displayName, aType, a.reportsTo, a.runtime, a.role, a.description,
        a.workspace, a.homeDir, a.projectId, a.conversationId, a.previousConversationId, a.status, a.effectiveStatus,
        ...(a.capabilities || []), ...(a.directReports || []),
        ...(a.tags || []), ...(a.subscriptions || []),
        JSON.stringify(a.metadata || {}),
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  renderQuickSwitchTable(list);
  if (!list.length) {
    $('#agents-list').innerHTML = `<div class="empty">No matching agents.<br>Click <strong>+ Register</strong> or ask any agent to call <code>hub_register_agent</code>.</div>`;
    return;
  }
  $('#agents-list').innerHTML = list.map((a) => {
    const aType = a.agentType || 'lead';
    const typeMeta = formatAgentType(aType);
    const stClass = agentStatusClass(a.effectiveStatus);
    const directReports = Array.isArray(a.directReports) ? a.directReports : [];
    const caps = (a.capabilities || []).map((c) => `<span class="badge cap">◆ ${esc(c)}</span>`).join('');
    const tags = (a.tags || []).map((t) => `<span class="badge accent">#${esc(t)}</span>`).join('');
    const subs = (a.subscriptions || []).map((s) => `<span class="badge">⚡ ${esc(s)}</span>`).join('');
    const linkedSchedules = (hubState.schedules || []).filter(
      (s) => s.targetAgent === a.name || s.conversationId === a.conversationId
    );
    const hasMeta = a.metadata && Object.keys(a.metadata).length > 0;
    const gen = Number(a.generation) || 1;
    const canArchive = Boolean(hubState.capabilities?.archiveSession);
    const history = Array.isArray(a.handoffHistory) ? [...a.handoffHistory].reverse() : [];
    const chainHtml = history.length ? `
      <div class="handoff-chain">
        <div class="handoff-chain-title">Handoff Chain (${history.length})</div>
        ${history.map((h) => {
          const shortId = String(h.conversationId || '').slice(0, 8);
          const note = [h.reason, h.summary].filter(Boolean).join(' — ');
          return `
            <div class="handoff-item">
              <div class="handoff-meta">
                <span class="mono"><strong>Gen ${esc(h.generation)}</strong> · ${esc(shortId)}… · ${esc(fmtTime(h.handedOffAt))}</span>
                ${note ? `<span class="handoff-summary">${esc(note)}</span>` : ''}
              </div>
              <span class="handoff-actions">
                <button type="button" class="btn btn-xs" data-open-conv="${esc(h.conversationId)}" title="Open Gen ${esc(h.generation)} conversation">↗ Open</button>
                <button type="button" class="btn btn-xs btn-primary" data-wake="${esc(h.conversationId)}" data-wake-title="Query Gen ${esc(h.generation)} (@${esc(a.name)})" data-wake-kind="query" title="Query Gen ${esc(h.generation)} stretch">✉ Query</button>
                ${canArchive ? `<button type="button" class="btn btn-xs" data-archive-session="${esc(h.conversationId)}" title="Archive Gen ${esc(h.generation)} session">📦</button>` : ''}
              </span>
            </div>`;
        }).join('')}
      </div>` : '';
    return `
      <article class="card">
        <div class="card-row">
          <div>
            <h3 class="card-title">${esc(a.displayName || a.name)} <span class="muted mono">@${esc(a.name)}</span></h3>
            <p class="muted">${esc(a.role || 'Agent')} · heartbeat ${ago(a.lastHeartbeatAt)} (TTL ${a.ttlMinutes || 43200}m)</p>
          </div>
          <span class="badge ${stClass}">${esc(a.effectiveStatus)}</span>
        </div>
        ${a.description ? `<p style="margin:0;">${esc(a.description)}</p>` : ''}
        <div class="badge-row">
          <span class="badge ${typeMeta.cls}">${typeMeta.label}</span>
          ${a.runtime ? `<span class="badge mono">rt:${esc(a.runtime)}</span>` : ''}
          ${gen > 1 ? `<span class="badge">Gen ${gen}</span>` : ''}
          ${a.reportsTo ? `<span class="badge">↑ @${esc(a.reportsTo)}</span>` : ''}
          ${directReports.length ? `<span class="badge ok">↓ ${directReports.length} report${directReports.length === 1 ? '' : 's'}</span>` : ''}
          ${a.discoverable === false ? `<span class="badge hidden-flag">hidden</span>` : ''}
          ${caps}${tags}${subs}
          ${linkedSchedules.length ? `<span class="badge ok">⏰ ${linkedSchedules.length} schedule(s)</span>` : ''}
        </div>
        <details class="details-inline" data-details-key="agent:${esc(a.name)}" ${openDetailsKeys.has(`agent:${a.name}`) ? 'open' : ''}>
          <summary>Stored Details (${a.workspace ? 'workspace, ' : ''}hierarchy, ID, timestamps${history.length ? ', handoffs' : ''}${hasMeta ? ', metadata' : ''})</summary>
          <div class="details-body">
            <dl class="kv-grid">
              <dt>Agent Type</dt><dd class="mono">${esc(aType)}</dd>
              <dt>Runtime</dt><dd class="mono">${esc(a.runtime || `default (${hubState.adapter || 'auto'})`)}</dd>
              <dt>Generation</dt><dd class="mono">Gen ${gen}</dd>
              ${a.previousConversationId ? `<dt>Previous Session</dt><dd class="mono">${esc(a.previousConversationId)}</dd>` : ''}
              <dt>Reports To</dt><dd class="mono">${a.reportsTo ? '@' + esc(a.reportsTo) : '—'}</dd>
              <dt>Direct Reports</dt><dd class="mono">${directReports.length ? directReports.map((n) => '@' + esc(n)).join(', ') + ` (${directReports.length})` : 'None'}</dd>
              <dt>Capabilities</dt><dd>${(a.capabilities || []).length ? a.capabilities.map(esc).join(', ') : 'None'}</dd>
              <dt>Discoverable</dt><dd class="mono">${a.discoverable === false ? 'false (hidden)' : 'true'}</dd>
              <dt>Conversation ID</dt><dd class="mono">${esc(a.conversationId)}</dd>
              <dt>Project ID</dt><dd class="mono">${esc(a.projectId || '—')}</dd>
              <dt>Raw / Effective Status</dt><dd class="mono">${esc(a.status)} / ${esc(a.effectiveStatus)}</dd>
              <dt>Workspace</dt><dd class="mono">${esc(a.workspace || '—')}</dd>
              <dt>Home Dir</dt><dd class="mono">${esc(a.homeDir || '—')}</dd>
              <dt>Registered At</dt><dd>${esc(fmtTime(a.registeredAt))}</dd>
              <dt>Last Heartbeat</dt><dd>${esc(fmtTime(a.lastHeartbeatAt))}</dd>
              <dt>TTL Minutes</dt><dd>${esc(a.ttlMinutes ?? 43200)}</dd>
              <dt>Linked Schedules</dt><dd>${linkedSchedules.length ? linkedSchedules.map((s) => esc(s.name)).join(', ') : 'None'}</dd>
            </dl>
            ${chainHtml}
            ${hasMeta ? `<pre class="prompt-pre">${esc(JSON.stringify(a.metadata, null, 2))}</pre>` : ''}
          </div>
        </details>
        <div class="card-actions">
          <button type="button" class="btn btn-sm btn-primary" data-wake="${esc(a.name)}">✉ Wake / Msg</button>
          <button type="button" class="btn btn-sm" data-open-conv="${esc(a.conversationId)}">↗ Open Chat</button>
          <button type="button" class="btn btn-sm" data-heartbeat="${esc(a.name)}">♥ Heartbeat</button>
          <button type="button" class="btn btn-sm" data-edit-agent="${esc(a.name)}">✎ Edit</button>
          <button type="button" class="btn btn-sm" data-meta-agent="${esc(a.name)}">ℹ Live Meta</button>
          ${canArchive ? `<button type="button" class="btn btn-sm" data-archive-agent="${esc(a.name)}" title="Archive this session">📦 Archive</button>` : ''}
          <button type="button" class="btn btn-sm btn-danger" data-unreg="${esc(a.name)}">Remove</button>
        </div>
      </article>`;
  }).join('');
}

function getScheduleBadgeState(s) {
  const isWatcher = s.triggerType === 'watcher';
  const w = s.watcher || null;
  const wState = isWatcher ? (w?.watcherState || s.watcherState || (s.enabled ? 'stopped' : 'disabled')) : null;
  const isCompleted = !s.enabled && Boolean(s.maxRuns) && (Number(s.runCount) || 0) >= Number(s.maxRuns);
  if (isCompleted) {
    if (s.lastStatus === 'error') return { label: 'error', cls: 'err', isCompleted: true, wState };
    return { label: 'completed', cls: 'ok', isCompleted: true, wState };
  }
  if (isWatcher) {
    const cls = !s.enabled ? '' : (wState === 'running' ? 'ok' : wState === 'backoff' ? 'warn' : 'err');
    return { label: wState, cls, isCompleted: false, wState };
  }
  if (!s.enabled) return { label: 'paused', cls: '', isCompleted: false, wState };
  return { label: s.lastStatus || 'active', cls: s.lastStatus === 'error' ? 'err' : 'ok', isCompleted: false, wState };
}

function renderSchedules() {
  const q = scheduleQuery.trim().toLowerCase();
  const list = (hubState.schedules || []).filter((s) => {
    const isCompleted = !s.enabled && Boolean(s.maxRuns) && (Number(s.runCount) || 0) >= Number(s.maxRuns);
    if (scheduleFilter === 'active' && !s.enabled) return false;
    if (scheduleFilter === 'paused' && (s.enabled || isCompleted)) return false;
    if (['cron', 'once', 'event', 'watcher'].includes(scheduleFilter) && s.triggerType !== scheduleFilter) return false;
    if (q) {
      const hay = [
        s.id,
        s.name,
        s.title,
        s.cron,
        s.runAt,
        s.eventTopic,
        s.command,
        Array.isArray(s.args) ? s.args.join(' ') : '',
        s.cwd,
        s.action,
        s.targetAgent,
        s.conversationId,
        s.prompt,
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!list.length) {
    $('#schedules-list').innerHTML = `<div class="empty">No matching schedules.<br>Create persistent cron jobs, one-shot timers, event-triggered wakes, or managed watcher subprocesses.</div>`;
    return;
  }
  $('#schedules-list').innerHTML = list.map((s) => {
    const isWatcher = s.triggerType === 'watcher';
    const w = s.watcher || null;
    const cmdLine = isWatcher ? [s.command, ...(Array.isArray(s.args) ? s.args : [])].filter(Boolean).join(' ') : '';
    const trig = s.triggerType === 'cron'
      ? `cron: ${s.cron} (${s.timezone || 'local'})`
      : s.triggerType === 'once'
        ? `once: ${fmtTime(s.runAt)} (${s.timezone || 'local'})`
        : isWatcher
          ? `watcher: ${cmdLine}`
          : `event: ${s.eventTopic}`;
    const badgeState = getScheduleBadgeState(s);
    const wState = badgeState.wState;
    const statusLabel = badgeState.label;
    const stClass = badgeState.cls;
    const errLine = (isWatcher && w?.lastError) || s.lastError || '';
    const stderrLines = isWatcher && Array.isArray(w?.stderrTail) ? w.stderrTail : [];
    return `
      <article class="card">
        <div class="card-row">
          <div>
            <h3 class="card-title">${esc(s.name)}</h3>
            <p class="muted mono">${esc(trig)} → ${esc(s.action)}</p>
          </div>
          <span class="badge ${stClass}">${esc(statusLabel)}</span>
        </div>
        <div class="badge-row">
          ${isWatcher ? `<span class="badge accent">watcher</span>` : ''}
          ${isWatcher && w?.pid ? `<span class="badge mono">pid:${esc(String(w.pid))}</span>` : ''}
          ${isWatcher && w?.restartCount ? `<span class="badge warn">restarts:${esc(String(w.restartCount))}</span>` : ''}
          ${isWatcher && s.eventTopic ? `<span class="badge mono">topic:${esc(s.eventTopic)}</span>` : ''}
          ${isWatcher && s.minIntervalSeconds ? `<span class="badge">cooldown:${esc(String(s.minIntervalSeconds))}s</span>` : ''}
          ${isWatcher && w?.suppressedCount ? `<span class="badge">suppressed:${esc(String(w.suppressedCount))}</span>` : ''}
          ${s.nextRunAt ? `<span class="badge accent">Next: ${esc(fmtTime(s.nextRunAt))}</span>` : ''}
          ${s.expiresAt ? `<span class="badge warn">Expires: ${esc(fmtTime(s.expiresAt))}</span>` : ''}
          <span class="badge">${isWatcher ? 'Events' : 'Runs'}: ${s.runCount || 0}${s.maxRuns ? '/' + s.maxRuns : ''}</span>
          ${s.targetAgent ? `<span class="badge ok">→ @${esc(s.targetAgent)}</span>` : ''}
          ${s.conversationId ? `<span class="badge mono">conv: ${esc(s.conversationId.slice(0, 8))}…</span>` : ''}
          ${s.catchUp && !isWatcher ? `<span class="badge">catchUp</span>` : ''}
          ${s.fallbackNewConversation && s.action === 'wake_agent' ? `<span class="badge">fallback:new</span>` : ''}
        </div>
        ${errLine ? `<p class="muted" style="color:var(--hub-err);">Last error: ${esc(errLine)}</p>` : ''}
        <details class="details-inline" data-details-key="sched:${esc(s.id)}" ${openDetailsKeys.has(`sched:${s.id}`) ? 'open' : ''}>
          <summary>${isWatcher ? 'Command, Stderr Tail &amp; Stored Fields' : 'Full Prompt &amp; Stored Fields'} (${esc(s.id)})</summary>
          <div class="details-body">
            ${s.prompt ? `<pre class="prompt-pre">${esc(s.prompt)}</pre>` : ''}
            ${isWatcher && stderrLines.length ? `<strong class="muted">Recent stderr (${stderrLines.length} line(s)):</strong><pre class="prompt-pre">${esc(stderrLines.join('\n'))}</pre>` : ''}
            <dl class="kv-grid">
              <dt>ID</dt><dd class="mono">${esc(s.id)}</dd>
              <dt>Title</dt><dd>${esc(s.title || '—')}</dd>
              <dt>Trigger</dt><dd class="mono">${esc(s.triggerType)} · ${esc(isWatcher ? cmdLine : (s.cron || s.runAt || s.eventTopic || '—'))}</dd>
              ${isWatcher ? `<dt>CWD</dt><dd class="mono">${esc(s.cwd || '(default)')}</dd>` : `<dt>Timezone</dt><dd class="mono">${esc(s.timezone || '—')}</dd>`}
              ${isWatcher ? `<dt>Default Topic</dt><dd class="mono">${esc(s.eventTopic || 'watcher.event')}</dd>` : ''}
              ${isWatcher ? `<dt>Throttle</dt><dd class="mono">cooldown=${esc(String(s.minIntervalSeconds || 0))}s · debounce=${esc(String(s.debounceMs || 0))}ms · cap=${esc(String(s.maxEventsPerMinute ?? 30))}/m</dd>` : ''}
              ${isWatcher ? `<dt>Runtime</dt><dd class="mono">${esc(wState)} · pid=${esc(String(w?.pid ?? '—'))} · exit=${esc(String(w?.lastExitCode ?? '—'))} · lastEvent=${esc(fmtTime(w?.lastEventAt))}</dd>` : ''}
              <dt>Action</dt><dd class="mono">${esc(s.action)}</dd>
              <dt>Target Agent</dt><dd class="mono">${esc(s.targetAgent || '—')}</dd>
              <dt>Conversation ID</dt><dd class="mono">${esc(s.conversationId || '—')}</dd>
              <dt>Model / Sound</dt><dd class="mono">${esc(s.model || '—')} / ${esc(s.sound || 'silent')}</dd>
              ${isWatcher ? '' : `<dt>CatchUp / Fallback</dt><dd class="mono">${String(!!s.catchUp)} / ${String(!!s.fallbackNewConversation)}</dd>`}
              <dt>Created / Last Run</dt><dd>${esc(fmtTime(s.createdAt))} · ${esc(fmtTime(s.lastRunAt))}</dd>
              ${isWatcher ? '' : `<dt>Last Bucket</dt><dd class="mono">${esc(s.lastBucket || '—')}</dd>`}
            </dl>
          </div>
        </details>
        <div class="card-actions">
          <button type="button" class="btn btn-sm btn-primary" data-sched-op="${isWatcher ? 'restart' : 'run_now'}" data-sched-id="${esc(s.id)}">${isWatcher ? '↻ Restart' : '▶ Run Now'}</button>
          <button type="button" class="btn btn-sm" data-sched-op="${s.enabled ? 'disable' : 'enable'}" data-sched-id="${esc(s.id)}">${s.enabled ? 'Pause' : 'Enable'}</button>
          ${s.conversationId ? `<button type="button" class="btn btn-sm" data-open-conv="${esc(s.conversationId)}">↗ Open Chat</button>` : ''}
          <button type="button" class="btn btn-sm btn-danger" data-sched-op="delete" data-sched-id="${esc(s.id)}">Delete</button>
        </div>
      </article>`;
  }).join('');
}

function formatInboxShortTime(ms) {
  if (!ms) return '—';
  const diff = Date.now() - ms;
  if (diff >= 0 && diff < 60 * 60 * 1000) return ago(ms);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(ms);
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// ---------------------------------------------------------------------------
// XSS-safe zero-dependency Markdown renderer (escape first, parse safely)
// ---------------------------------------------------------------------------
function renderInlineMarkdown(text) {
  const codeSpans = [];
  const tokenized = String(text ?? '').replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code class="md-code-inline">${esc(code)}</code>`);
    return `@@CODESPAN_${idx}@@`;
  });

  const links = [];
  let safe = esc(tokenized).replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, labelHtml, urlRaw) => {
    const cleanUrl = urlRaw.replace(/&amp;/g, '&');
    if (!/^(https?:\/\/|mailto:)/i.test(cleanUrl)) return labelHtml;
    const idx = links.length;
    links.push(`<a class="md-link" href="${esc(cleanUrl)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`);
    return `@@MDLINK_${idx}@@`;
  });

  safe = safe
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__(.+?)__/g, '<strong>$1</strong>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1<em>$2</em>');

  safe = safe
    .replace(/@@MDLINK_(\d+)@@/g, (_, idx) => links[Number(idx)] || '')
    .replace(/@@CODESPAN_(\d+)@@/g, (_, idx) => codeSpans[Number(idx)] || '');
  return safe;
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

function renderMarkdown(md) {
  const blocks = [];
  const normalized = String(md ?? '').replace(/\r\n?/g, '\n');
  const fenced = normalized.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => {
    const idx = blocks.length;
    blocks.push(`<pre class="md-pre"><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
    return `\n@@CODEBLOCK_${idx}@@\n`;
  });

  const lines = fenced.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    const codeMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
    if (codeMatch) {
      out.push(blocks[Number(codeMatch[1])] || '');
      i++;
      continue;
    }

    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      out.push('<hr class="md-hr">');
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      out.push(`<h${level + 3} class="md-h${level}">${renderInlineMarkdown(headingMatch[2])}</h${level + 3}>`);
      i++;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(renderInlineMarkdown(lines[i].trim().replace(/^>\s?/, '')));
        i++;
      }
      out.push(`<blockquote class="md-quote">${quoteLines.join('<br>')}</blockquote>`);
      continue;
    }

    // Markdown table: header | sep | body
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }
      const thHtml = headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join('');
      const trHtml = bodyRows
        .map((cols) => `<tr>${headers.map((_, ci) => `<td>${renderInlineMarkdown(cols[ci] || '')}</td>`).join('')}</tr>`)
        .join('');
      out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${thHtml}</tr></thead><tbody>${trHtml}</tbody></table></div>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^@@CODEBLOCK_(\d+)@@$/.test(lines[i].trim()) &&
      !/^(#{1,3})\s+/.test(lines[i].trim()) &&
      !/^>\s?/.test(lines[i].trim()) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^([-*_])\1{2,}$/.test(lines[i].trim())
    ) {
      paraLines.push(renderInlineMarkdown(lines[i]));
      i++;
    }
    out.push(`<p>${paraLines.join('<br>')}</p>`);
  }

  return `<div class="md-body">${out.join('')}</div>`;
}

function normParticipant(v) {
  const s = String(v || '').trim().replace(/^@+/, '').toLowerCase();
  if (!s) return 'system';
  if (s === 'user' || s === 'user-ui') return 'user';
  return s;
}

function cleanDisplaySubject(raw) {
  let s = String(raw || '').trim();
  const prefixRe = /^(?:(?:re|fwd?)\s*:\s*|\[(?:briefing|policy|role-update|naming-update|delegation|onboarding|done|partial|blocked|report)\]\s*)/i;
  while (prefixRe.test(s)) {
    s = s.replace(prefixRe, '').trim();
  }
  return s;
}

function stripSubjectPrefixes(raw) {
  return cleanDisplaySubject(raw).toLowerCase();
}

function getThreadGroupingKey(m, referencedThreadIds) {
  if (m.threadId) return `id:${String(m.threadId).trim()}`;
  if (m.id && referencedThreadIds.has(m.id)) return `id:${m.id}`;
  const pair = [normParticipant(m.from), normParticipant(m.to)].sort().join('|');
  const normSubj = stripSubjectPrefixes(m.title) || '__untitled__';
  return `subj:${pair}::${normSubj}`;
}

function formatParticipantsLabel(list) {
  const allParticipants = [];
  const seen = new Set();
  const senders = new Set();
  for (const m of list) {
    const nf = normParticipant(m.from);
    if (nf && !seen.has(nf)) {
      seen.add(nf);
      allParticipants.push(nf);
    }
    if (nf) senders.add(nf);
    const nt = normParticipant(m.to);
    if (nt && !seen.has(nt)) {
      seen.add(nt);
      allParticipants.push(nt);
    }
  }
  const primary = normParticipant(list[0]?.from);
  const others = allParticipants.filter((p) => p !== primary);
  let label;
  if (others.length > 1) {
    label = `${primary} ${senders.size > 1 ? '↔' : '→'} ${others.length} agents`;
  } else if (others.length === 1) {
    label = `${primary} ↔ ${others[0]}`;
  } else {
    label = primary;
  }
  return { label, title: allParticipants.join(', ') };
}

function collectThreadReplyTargets(list) {
  const senderTargets = [];
  const seenSenders = new Set();
  const allTargets = [];
  const seenAll = new Set();

  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    for (const cand of [m?.replyTo, m?.from]) {
      const resolved = resolveAgentRef(cand);
      if (resolved) {
        const key = resolved.toLowerCase();
        if (!seenSenders.has(key)) {
          seenSenders.add(key);
          senderTargets.push(resolved);
        }
        if (!seenAll.has(key)) {
          seenAll.add(key);
          allTargets.push(resolved);
        }
      }
    }
  }

  for (const m of list) {
    const resolved = resolveAgentRef(m?.to);
    if (resolved) {
      const key = resolved.toLowerCase();
      if (!seenAll.has(key)) {
        seenAll.add(key);
        allTargets.push(resolved);
      }
    }
  }

  const defaultTarget = senderTargets[0] ||
    allTargets.find((t) => t.toLowerCase() === 'chief-of-staff') ||
    allTargets[0] ||
    null;

  return { defaultTarget, allTargets };
}

function findParentMessageIdForTarget(list, targetName) {
  const low = String(targetName || '').trim().toLowerCase();
  if (low) {
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (
        resolveAgentRef(m.replyTo)?.toLowerCase() === low ||
        resolveAgentRef(m.from)?.toLowerCase() === low ||
        resolveAgentRef(m.to)?.toLowerCase() === low
      ) {
        return m.id;
      }
    }
  }
  return list[list.length - 1]?.id || '';
}

function groupInboxThreads(messages) {
  const referencedThreadIds = new Set();
  for (const m of messages) {
    if (m.threadId) referencedThreadIds.add(String(m.threadId).trim());
  }

  const buckets = new Map();
  for (const m of messages) {
    const key = getThreadGroupingKey(m, referencedThreadIds);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(m);
  }

  const threads = [];
  for (const [key, list] of buckets.entries()) {
    list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const first = list[0];
    const latest = list[list.length - 1];
    const { label: participantsLabel, title: participantsTitle } = formatParticipantsLabel(list);
    const explicitThreadId = list.find((m) => m.threadId)?.threadId || '';
    const threadId = explicitThreadId || first.id;

    const { defaultTarget: replyTarget, allTargets: replyTargets } = collectThreadReplyTargets(list);

    const pendingItemCount = list.reduce(
      (sum, m) => sum + (hasPendingDecision(m) ? m.items.length : 0),
      0
    );
    const hasAnyItems = list.some((m) => Array.isArray(m.items) && m.items.length > 0);
    const hasPendingItems = list.some(hasPendingDecision);

    const rawTitle = first.title || latest.title || '(No subject)';
    const canonicalTitle = cleanDisplaySubject(rawTitle) || rawTitle;

    threads.push({
      key,
      threadId,
      messages: list,
      first,
      latest,
      title: canonicalTitle,
      participantsLabel,
      participantsTitle,
      hasUnread: list.some((m) => !m.read),
      unreadCount: list.filter((m) => !m.read).length,
      needsReply: list.some(isNeedsReply),
      hasDirectMe: list.some((m) => isHumanActor(m.from) || isHumanActor(m.to)),
      hasAgentMessage: list.some((m) => m.kind === 'agent_message'),
      pendingItemCount,
      allAnswered: hasAnyItems && !hasPendingItems,
      replyTarget,
      replyTargets,
      updatedAt: latest.createdAt || first.createdAt || 0,
    });
  }

  threads.sort((a, b) => b.updatedAt - a.updatedAt);
  return threads;
}

function getFilteredThreads() {
  const q = inboxQuery.trim().toLowerCase();
  const inboxMsgs = (hubState.notifications || []).filter(isInboxMessage);
  const allThreads = groupInboxThreads(inboxMsgs);

  return allThreads.filter((t) => {
    if (inboxFilter === 'needs_reply' && !t.needsReply) return false;
    if (inboxFilter === 'unread' && !t.hasUnread) return false;
    if (inboxFilter === 'direct_me' && !t.hasDirectMe) return false;
    if (inboxFilter === 'agent_message' && !t.hasAgentMessage) return false;
    if (q) {
      const hay = t.messages.map((n) => {
        const itemHay = Array.isArray(n.items)
          ? n.items.map((it) => `${it.title || ''} ${it.body || ''} ${(it.suggestions || []).join(' ')}`).join(' ')
          : '';
        return [
          n.from, n.to, n.replyTo, n.threadId, n.title, n.subtitle,
          n.topic, n.kind, n.messageKind, n.message, itemHay,
        ].join(' ');
      }).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function resolveAgentRef(cand) {
  const raw = String(cand || '').trim().replace(/^@+/, '');
  if (!raw || isHumanActor(raw)) return null;
  const low = raw.toLowerCase();
  const match = (hubState.agents || []).find(
    (a) =>
      a.name?.toLowerCase() === low ||
      a.displayName?.toLowerCase() === low ||
      a.conversationId?.toLowerCase() === low
  );
  if (match) return match.name;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return raw;
  }
  return null;
}

function resolveReplyTarget(n) {
  for (const cand of [n?.replyTo, isHumanActor(n?.from) ? n?.to : n?.from]) {
    const resolved = resolveAgentRef(cand);
    if (resolved) return resolved;
  }
  return null;
}

function updateWakeMessageLabel(target, kind = 'direct') {
  const clean = String(target || '').trim();
  if (clean) {
    const labelTarget = /^[0-9a-f]{8}-/i.test(clean) ? `${clean.slice(0, 8)}…` : `@${clean}`;
    $('#msg-target-label').textContent = `Delivering (${kind || 'direct'}) via Personal Hub (${hubState.adapter || 'adapter'}) to ${labelTarget}`;
  } else {
    $('#msg-target-label').textContent = `Choose any registered agent (or session ID) to message via Personal Hub (${hubState.adapter || 'adapter'})`;
  }
}

function openWakeMessageModal(target = '', title = '', kind = 'direct') {
  const form = $('#form-message');
  form.reset();
  form.elements.target.value = target;
  if (form.elements.kind) form.elements.kind.value = kind || 'direct';
  if (title) form.elements.title.value = title;
  updateWakeMessageLabel(target, kind);
  $('#dlg-message').showModal();
  if (!target) form.elements.target.focus();
  else form.elements.message.focus();
}

function getBatchProgress(msg) {
  const items = Array.isArray(msg?.items) ? msg.items : [];
  const draft = getInboxDraft(msg.id);
  let answeredCount = 0;
  for (const item of items) {
    const d = draft.items[item.id] || {};
    if (String(d.suggestion || '').trim() || String(d.custom || '').trim()) {
      answeredCount++;
    }
  }
  const hasNote = Boolean(String(draft.note || '').trim());
  return { answeredCount, total: items.length, canSend: answeredCount > 0 || hasNote };
}

function syncDecisionFooterDom(notifId) {
  const msg = (hubState.notifications || []).find((n) => n.id === notifId);
  if (!msg) return;
  const { answeredCount, total, canSend } = getBatchProgress(msg);
  const countEl = document.querySelector(`[data-batch-count="${CSS.escape(notifId)}"]`);
  if (countEl) countEl.textContent = `${answeredCount} / ${total} answered`;
  const btnEl = document.querySelector(`[data-send-batch="${CSS.escape(notifId)}"]`);
  if (btnEl) btnEl.disabled = !canSend || !resolveReplyTarget(msg);
}

function renderDecisionSection(msg, replyTarget) {
  const items = Array.isArray(msg.items) ? msg.items : [];
  if (!items.length) return '';

  const draft = getInboxDraft(msg.id);
  const replyLabel = replyTarget
    ? (/^[0-9a-f]{8}-/i.test(replyTarget) ? `${replyTarget.slice(0, 8)}…` : `@${replyTarget}`)
    : 'agent';

  const submittedHtml = msg.userResponse
    ? `
      <div class="user-response-banner">
        <strong>✓ Sent to ${esc(/^[0-9a-f]{8}-/i.test(msg.userResponse.target || '') ? msg.userResponse.target.slice(0, 8) + '…' : '@' + (msg.userResponse.target || replyTarget || 'agent'))} · ${esc(fmtTime(msg.userResponse.repliedAt))}</strong>
        ${Array.isArray(msg.userResponse.answers) && msg.userResponse.answers.length
          ? `<ul class="user-response-list">${msg.userResponse.answers.map((a) => `<li><strong>${esc(a.title)}</strong> → ${esc(a.selectedSuggestion && a.customText ? `${a.selectedSuggestion} — ${a.customText}` : (a.selectedSuggestion || a.customText))}</li>`).join('')}</ul>`
          : ''}
        ${msg.userResponse.note ? `<div><strong>Note:</strong> ${esc(msg.userResponse.note)}</div>` : ''}
      </div>`
    : '';

  const cardsHtml = items.map((item, idx) => {
    const d = draft.items[item.id] || {};
    const selected = String(d.suggestion || '');
    const custom = String(d.custom || '');
    const answered = Boolean(selected.trim() || custom.trim());
    const suggestions = Array.isArray(item.suggestions) ? item.suggestions.slice(0, 3) : [];
    return `
      <div class="decision-card ${answered ? 'answered' : ''}" data-decision-card="${esc(msg.id)}:${esc(item.id)}">
        <div class="decision-card-top">
          <span class="decision-num">${idx + 1}</span>
          <span class="decision-title">${esc(item.title || `Item ${idx + 1}`)}</span>
        </div>
        ${item.body ? `<div class="decision-body">${renderMarkdown(item.body)}</div>` : ''}
        ${suggestions.length ? `
          <div class="suggestion-row" role="group" aria-label="Suggestions for ${esc(item.title || `Item ${idx + 1}`)}">
            ${suggestions.map((s) => `
              <button type="button" class="suggestion-pill" data-suggest-notif="${esc(msg.id)}" data-suggest-item="${esc(item.id)}" data-suggest-val="${esc(s)}" aria-pressed="${selected === s ? 'true' : 'false'}">${esc(s)}</button>
            `).join('')}
          </div>` : ''}
        <input type="text" class="decision-custom-input" data-custom-notif="${esc(msg.id)}" data-custom-item="${esc(item.id)}" value="${esc(custom)}" placeholder="Or type your own reply…" aria-label="Custom reply for ${esc(item.title || `Item ${idx + 1}`)}">
      </div>`;
  }).join('');

  const { answeredCount, total, canSend } = getBatchProgress(msg);
  return `
    ${submittedHtml}
    <div class="decision-section">
      <div class="decision-head">
        <span>${msg.userResponse ? 'Send Follow-Up Decisions' : `Action Items (${items.length})`}</span>
        <span class="mono" data-batch-count="${esc(msg.id)}">${answeredCount} / ${total} answered</span>
      </div>
      ${cardsHtml}
      <div class="batch-reply-footer">
        <input type="text" class="batch-note-input" data-note-notif="${esc(msg.id)}" value="${esc(draft.note || '')}" placeholder="Optional overall note…" aria-label="Optional overall note">
        <div class="batch-reply-actions">
          <span class="muted">${replyTarget ? `Batch Markdown reply will wake ${esc(replyLabel)}` : 'No reply target agent registered'}</span>
          <button type="button" class="btn btn-primary btn-sm" data-send-batch="${esc(msg.id)}" ${canSend && replyTarget ? '' : 'disabled'}>Send All Replies → ${esc(replyLabel)}</button>
        </div>
      </div>
    </div>`;
}

function formatAgentRef(idOrName) {
  if (!idOrName) return 'agent';
  return /^[0-9a-f]{8}-/i.test(idOrName) ? `${idOrName.slice(0, 8)}…` : `@${idOrName}`;
}

function formatSnippet(raw) {
  return String(raw || '')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/[#*`_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderThreadMessageCard(msg, fallbackReplyTarget, isCollapsibleMiddle = false) {
  const msgReplyTarget = resolveReplyTarget(msg) || fallbackReplyTarget;
  const badgeText = msg.messageKind ? `${msg.kind}:${msg.messageKind}` : (msg.topic || msg.kind);
  const hasExtra = Boolean(msg.payload || msg.delivery);
  const snippet = formatSnippet(msg.message || msg.subtitle);

  const cardInner = `
    <article class="thread-entry ${msg.read ? '' : 'thread-entry-unread'}">
      <div class="thread-entry-head">
        <span class="thread-entry-route mono">
          ${msg.read ? '' : '<span class="mail-unread-dot" aria-label="Unread"></span>'}
          <span>${esc(msg.from || '—')} → ${esc(msg.to || '—')}</span>
          ${msg.replyTo ? `<span class="muted">(reply: @${esc(msg.replyTo)})</span>` : ''}
        </span>
        <span class="thread-entry-meta">
          <span class="badge accent badge-xs">${esc(badgeText)}</span>
          <span title="${esc(fmtTime(msg.createdAt))}">${esc(ago(msg.createdAt))} · ${esc(fmtTime(msg.createdAt))}</span>
        </span>
      </div>
      <div class="reader-body">${renderMarkdown(msg.message || msg.subtitle || '(Empty message)')}</div>
      ${renderDecisionSection(msg, msgReplyTarget)}
      ${hasExtra ? `
        <div class="reader-footer">
          <details class="details-inline" data-details-key="notif:${esc(msg.id)}" ${openDetailsKeys.has(`notif:${msg.id}`) ? 'open' : ''}>
            <summary>Delivery Receipt &amp; Raw Payload</summary>
            <div class="details-body">
              <dl class="kv-grid">
                <dt>ID</dt><dd class="mono">${esc(msg.id)}</dd>
                ${msg.threadId ? `<dt>Thread ID</dt><dd class="mono">${esc(msg.threadId)}</dd>` : ''}
                ${msg.inReplyTo ? `<dt>In Reply To</dt><dd class="mono">${esc(msg.inReplyTo)}</dd>` : ''}
                <dt>Kind / Read</dt><dd class="mono">${esc(msg.kind)} / ${String(!!msg.read)}</dd>
              </dl>
              ${msg.payload ? `<pre class="prompt-pre">${esc(JSON.stringify(msg.payload, null, 2))}</pre>` : ''}
              ${msg.delivery ? `<pre class="prompt-pre">${esc(JSON.stringify(msg.delivery, null, 2))}</pre>` : ''}
            </div>
          </details>
        </div>` : ''}
    </article>`;

  if (!isCollapsibleMiddle) return cardInner;

  const dKey = `tmsg:${msg.id}`;
  return `
    <details class="thread-collapsed" data-details-key="${esc(dKey)}" ${openDetailsKeys.has(dKey) ? 'open' : ''}>
      <summary>
        <span class="thread-collapsed-summary">
          <strong class="mono">${esc(msg.from || '—')}</strong>
          <span class="thread-collapsed-snippet">${esc(snippet || '(Empty message)')}</span>
        </span>
        <span class="mono">${esc(formatInboxShortTime(msg.createdAt))}</span>
      </summary>
      ${cardInner}
    </details>`;
}

function coalesceThreadMessages(messages) {
  const broadcastSignature = (m) => {
    const itemsSig = Array.isArray(m.items) && m.items.length ? JSON.stringify(m.items) : '';
    return [
      normParticipant(m.from),
      String(m.title || '').trim(),
      String(m.message || m.subtitle || '').trim(),
      itemsSig,
    ].join('\0');
  };

  const buckets = new Map();
  for (const m of messages) {
    const key = broadcastSignature(m);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(m);
  }

  const emitted = new Set();
  const visualEntries = [];
  for (const m of messages) {
    const key = broadcastSignature(m);
    const group = buckets.get(key);
    const distinctRecipients = new Set(group.map((x) => normParticipant(x.to)));
    if (group.length > 1 && distinctRecipients.size > 1) {
      if (!emitted.has(key)) {
        emitted.add(key);
        visualEntries.push({ type: 'broadcast', messages: group });
      }
    } else {
      visualEntries.push({ type: 'single', msg: m });
    }
  }
  return visualEntries;
}

function renderBroadcastCard(msgs, fallbackReplyTarget, isCollapsibleMiddle = false) {
  const first = msgs[0];
  const hasUnread = msgs.some((m) => !m.read);
  const badgeText = first.messageKind ? `${first.kind}:${first.messageKind}` : (first.topic || first.kind);
  const msgReplyTarget = resolveReplyTarget(first) || fallbackReplyTarget;
  const snippet = formatSnippet(first.message || first.subtitle);

  const recipients = [];
  const seenRecipients = new Set();
  for (const m of msgs) {
    const raw = String(m.to || '—').trim();
    const low = raw.toLowerCase();
    if (raw && !seenRecipients.has(low)) {
      seenRecipients.add(low);
      recipients.push(raw);
    }
  }

  const hasExtra = msgs.some((m) => Boolean(m.payload || m.delivery || m.threadId || m.id));
  const dKey = `broadcast:${first.id}`;

  const cardInner = `
    <article class="thread-entry ${hasUnread ? 'thread-entry-unread' : ''}">
      <div class="thread-entry-head broadcast-head">
        <div class="broadcast-route-col">
          <span class="thread-entry-route mono">
            ${hasUnread ? '<span class="mail-unread-dot" aria-label="Unread"></span>' : ''}
            <span>From: ${esc(first.from || '—')} · To: ${recipients.length} agents</span>
          </span>
          <div class="broadcast-recipients" aria-label="Broadcast recipients">
            ${recipients.map((r) => `<span class="recipient-pill mono">${esc(formatAgentRef(r))}</span>`).join('')}
          </div>
        </div>
        <span class="thread-entry-meta">
          <span class="badge accent badge-xs">${esc(badgeText)} · ×${msgs.length}</span>
          <span title="${esc(fmtTime(first.createdAt))}">${esc(ago(first.createdAt))} · ${esc(fmtTime(first.createdAt))}</span>
        </span>
      </div>
      <div class="reader-body">${renderMarkdown(first.message || first.subtitle || '(Empty message)')}</div>
      ${renderDecisionSection(first, msgReplyTarget)}
      ${hasExtra ? `
        <div class="reader-footer">
          <details class="details-inline" data-details-key="${esc(dKey)}" ${openDetailsKeys.has(dKey) ? 'open' : ''}>
            <summary>Delivery Receipts (${msgs.length})</summary>
            <div class="details-body">
              ${msgs.map((m) => `
                <div class="receipt-item">
                  <div class="receipt-head mono">
                    <strong>→ ${esc(formatAgentRef(m.to))}</strong>
                    <span>ID: ${esc(m.id)}${m.threadId ? ` · thread:${esc(m.threadId)}` : ''} · ${m.read ? 'read' : 'unread'}</span>
                  </div>
                  ${m.payload ? `<pre class="prompt-pre">${esc(JSON.stringify(m.payload, null, 2))}</pre>` : ''}
                  ${m.delivery ? `<pre class="prompt-pre">${esc(JSON.stringify(m.delivery, null, 2))}</pre>` : ''}
                </div>`).join('')}
            </div>
          </details>
        </div>` : ''}
    </article>`;

  if (!isCollapsibleMiddle) return cardInner;

  const cKey = `tbcast:${first.id}`;
  return `
    <details class="thread-collapsed" data-details-key="${esc(cKey)}" ${openDetailsKeys.has(cKey) ? 'open' : ''}>
      <summary>
        <span class="thread-collapsed-summary">
          <strong class="mono">${esc(first.from || '—')} → ${recipients.length} agents</strong>
          <span class="thread-collapsed-snippet">${esc(snippet || '(Empty message)')}</span>
        </span>
        <span class="mono">${esc(formatInboxShortTime(first.createdAt))}</span>
      </summary>
      ${cardInner}
    </details>`;
}

function renderInboxReader(thread, filteredThreads) {
  const readerEl = $('#inbox-reader');
  const navList = filteredThreads.some((t) => t.key === thread.key)
    ? filteredThreads
    : groupInboxThreads((hubState.notifications || []).filter(isInboxMessage));
  const idx = navList.findIndex((t) => t.key === thread.key);
  const prevThread = idx > 0 ? navList[idx - 1] : null;
  const nextThread = idx >= 0 && idx < navList.length - 1 ? navList[idx + 1] : null;

  const replyTargets = Array.isArray(thread.replyTargets)
    ? thread.replyTargets
    : (thread.replyTarget ? [thread.replyTarget] : []);
  const draftKey = `thread:${thread.key}`;
  const draft = getInboxDraft(draftKey);
  const replyTarget = (draft.replyTarget && replyTargets.includes(draft.replyTarget))
    ? draft.replyTarget
    : thread.replyTarget;
  const replyLabel = formatAgentRef(replyTarget);
  const replyParentId = findParentMessageIdForTarget(thread.messages, replyTarget);
  const cleanSubj = thread.title ? thread.title.replace(/^re:\s*/i, '').trim() : 'Thread';
  const replyTitle = `Re: ${cleanSubj}`;
  const unreadIds = thread.messages.filter((m) => !m.read).map((m) => m.id);

  const visualEntries = coalesceThreadMessages(thread.messages);
  const vLen = visualEntries.length;
  const messagesHtml = visualEntries.map((entry, i) => {
    const entryMsgs = entry.type === 'broadcast' ? entry.messages : [entry.msg];
    const keepExpanded = i === 0 || i >= vLen - 2 || entryMsgs.some((m) => hasPendingDecision(m) || !m.read);
    const isCollapsibleMiddle = vLen > 3 && !keepExpanded;
    return entry.type === 'broadcast'
      ? renderBroadcastCard(entry.messages, replyTarget, isCollapsibleMiddle)
      : renderThreadMessageCard(entry.msg, replyTarget, isCollapsibleMiddle);
  }).join('');

  const msgCount = thread.messages.length;
  readerEl.innerHTML = `
    <div class="reader-toolbar">
      <div class="reader-nav">
        <button type="button" class="btn btn-sm" data-reader-back>← Back to Inbox</button>
        <button type="button" class="btn btn-sm" data-reader-nav="${esc(prevThread?.key || '')}" ${prevThread ? '' : 'disabled'} title="Previous thread">↑</button>
        <button type="button" class="btn btn-sm" data-reader-nav="${esc(nextThread?.key || '')}" ${nextThread ? '' : 'disabled'} title="Next thread">↓</button>
      </div>
      <div class="btn-group">
        ${replyTarget ? `<button type="button" class="btn btn-sm" data-reader-reply="${esc(replyTarget)}" data-reply-title="${esc(replyTitle)}">↗ Pop-Out Reply</button>` : ''}
        ${unreadIds.length ? `<button type="button" class="btn btn-sm" data-read-thread="${esc(unreadIds.join(','))}">✓ Mark Read</button>` : ''}
      </div>
    </div>
    <div class="thread-head-card">
      <div class="reader-subject-row">
        <h3 class="reader-subject">${esc(thread.title)}</h3>
        <span class="badge accent badge-xs">${msgCount} ${msgCount === 1 ? 'message' : 'messages'}</span>
      </div>
      <div class="thread-head-meta">
        <span class="mono" title="${esc(thread.participantsTitle || thread.participantsLabel)}">${esc(thread.participantsLabel)}</span>
        <span>·</span>
        <span>Updated ${esc(fmtTime(thread.updatedAt))} (${ago(thread.updatedAt)})</span>
        <span>·</span>
        <span class="mono">thread:${esc(String(thread.threadId || '').slice(0, 8))}…</span>
      </div>
    </div>
    <div class="thread-stack">
      ${messagesHtml}
    </div>
    ${replyTarget ? `
      <div class="quick-reply-box reader-card">
        <textarea rows="2" class="quick-reply-input" data-quick-reply-input="${esc(draftKey)}" placeholder="Reply to ${esc(replyLabel)} in this thread…" aria-label="Reply to ${esc(replyLabel)}">${esc(draft.quickReply || '')}</textarea>
        <div class="quick-reply-actions">
          <div class="quick-reply-meta-controls">
            ${replyTargets.length > 1 ? `
              <label class="quick-reply-target-label">
                <span>To</span>
                <select class="quick-reply-select" data-quick-reply-target="${esc(draftKey)}" data-thread-key="${esc(thread.key)}" aria-label="Reply recipient">
                  ${replyTargets.map((t) => `<option value="${esc(t)}" ${t === replyTarget ? 'selected' : ''}>${esc(formatAgentRef(t))}</option>`).join('')}
                </select>
              </label>` : ''}
            <span class="muted" data-quick-reply-hint>Direct thread reply (wakes ${esc(replyLabel)})</span>
          </div>
          <button type="button" class="btn btn-primary btn-sm" data-send-quick-reply="${esc(draftKey)}" data-reply-target="${esc(replyTarget)}" data-reply-title="${esc(replyTitle)}" data-reply-thread="${esc(thread.threadId || '')}" data-reply-parent="${esc(replyParentId)}">Send Reply → ${esc(replyLabel)}</button>
        </div>
      </div>` : ''}`;
}

const isEditingReader = () => Boolean(
  document.activeElement &&
  $('#inbox-reader')?.contains(document.activeElement) &&
  /^(INPUT|TEXTAREA|SELECT)$/i.test(document.activeElement.tagName)
);

let lastThreadKeyRendered = null;
function renderInbox() {
  const listEl = $('#inbox-list');
  const readerEl = $('#inbox-reader');
  const shellEl = $('#inbox-shell');
  const listScroll = listEl.scrollTop;
  const readerScroll = readerEl.scrollTop;

  const threads = getFilteredThreads();
  const unreadThreads = threads.filter((t) => t.hasUnread).length;
  const needsThreads = threads.filter((t) => t.needsReply).length;
  $('#inbox-count').textContent = needsThreads
    ? `${threads.length} thread${threads.length === 1 ? '' : 's'} (${unreadThreads} unread · ${needsThreads} need reply)`
    : `${threads.length} ${threads.length === 1 ? 'thread' : 'threads'}`;

  const allThreads = groupInboxThreads((hubState.notifications || []).filter(isInboxMessage));
  const activeThread = selectedThreadKey
    ? allThreads.find((t) => t.key === selectedThreadKey) || null
    : null;
  if (!activeThread) selectedThreadKey = null;

  shellEl.dataset.reading = activeThread ? 'true' : 'false';

  if (!threads.length) {
    listEl.innerHTML = `<div class="empty">No conversations match this filter.<br>Click <strong>✉ New Message</strong> to message an agent directly.</div>`;
  } else {
    listEl.innerHTML = threads.map((t) => {
      const latest = t.latest;
      const snippet = formatSnippet(latest.message || latest.subtitle);
      const isSelected = Boolean(activeThread && t.key === activeThread.key);
      const countBadge = t.messages.length > 1
        ? `<span class="thread-count-pill">${t.messages.length}</span>`
        : '';
      const statusBadge = t.allAnswered
        ? '<span class="badge ok badge-xs">✓ Replied</span>'
        : (t.pendingItemCount > 0
            ? `<span class="badge accent badge-xs">${t.pendingItemCount} item${t.pendingItemCount === 1 ? '' : 's'}</span>`
            : `<span class="badge badge-xs">${esc(latest.messageKind || (latest.kind === 'user_notification' ? 'notify' : latest.kind))}</span>`);
      return `
        <button type="button" class="mail-row ${t.hasUnread ? 'unread' : ''} ${isSelected ? 'selected' : ''}" data-open-thread="${esc(t.key)}" ${isSelected ? 'aria-current="true"' : ''}>
          <div class="mail-row-top">
            <span class="mail-route mono">
              ${t.hasUnread ? '<span class="mail-unread-dot" aria-label="Unread"></span>' : ''}
              <span>${esc(t.participantsLabel)}</span>
              ${countBadge}
            </span>
            <span class="mail-time">${esc(formatInboxShortTime(t.updatedAt))}</span>
          </div>
          <div class="mail-row-bottom">
            <span class="mail-subject-line">
              <span class="mail-subject">${esc(t.title)}</span>
              ${snippet ? `<span class="mail-snippet">— ${esc(snippet)}</span>` : ''}
            </span>
            <span class="mail-badges">
              ${statusBadge}
            </span>
          </div>
        </button>`;
    }).join('');
  }
  listEl.scrollTop = listScroll;

  if (activeThread) {
    if (!isEditingReader() || lastThreadKeyRendered !== activeThread.key) {
      renderInboxReader(activeThread, threads);
      readerEl.scrollTop = lastThreadKeyRendered === activeThread.key ? readerScroll : 0;
      lastThreadKeyRendered = activeThread.key;
    }
  } else {
    lastThreadKeyRendered = null;
    readerEl.innerHTML = `
      <div class="reader-empty">
        <strong>Select a conversation thread</strong>
        <span class="muted">Grouped threads, Markdown messages, multi-item decision cards, and inline replies live here.</span>
      </div>`;
  }
}

async function openInboxThread(threadKey) {
  if (!threadKey) return;
  selectedThreadKey = threadKey;
  const allThreads = groupInboxThreads((hubState.notifications || []).filter(isInboxMessage));
  const thread = allThreads.find((t) => t.key === threadKey);
  const unreadIds = thread ? thread.messages.filter((m) => !m.read).map((m) => m.id) : [];
  if (unreadIds.length) {
    for (const m of thread.messages) m.read = true;
    const inboxItems = (hubState.notifications || []).filter(isInboxMessage);
    const unreadInbox = inboxItems.filter((n) => !n.read).length;
    $('#stat-unread').textContent = `${unreadInbox}/${inboxItems.length}`;
  }
  renderInbox();
  if (unreadIds.length) {
    try {
      await postJson('/api/notifications/read', { ids: unreadIds });
      loadState();
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`);
    }
  }
}

function renderLogs() {
  const q = logQuery.trim().toLowerCase();
  const isSpawnOrHandoff = (n) =>
    n.kind === 'agent_spawn' ||
    n.kind === 'handoff' ||
    n.kind === 'agent_archive' ||
    n.kind === 'agent_rename' ||
    n.topic === 'agent.handoff' ||
    n.topic === 'agent.spawn' ||
    n.topic === 'agent.archived' ||
    n.topic === 'agent.unarchived' ||
    n.topic === 'agent.renamed';

  const activities = activityFilter === 'daemon_log'
    ? []
    : (hubState.notifications || []).filter((n) => {
        if (isInboxMessage(n)) return false;
        if (activityFilter === 'event' && (n.kind !== 'event' || isSpawnOrHandoff(n))) return false;
        if (activityFilter === 'schedule_run' && n.kind !== 'schedule_run') return false;
        if (activityFilter === 'spawns_handoffs' && !isSpawnOrHandoff(n)) return false;
        if (q) {
          const hay = [n.kind, n.topic, n.from, n.to, n.title, n.subtitle, n.message].join(' ').toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

  const showDaemonLog = activityFilter === 'all' || activityFilter === 'daemon_log';
  const lines = showDaemonLog
    ? (hubState.logs || []).filter((l) => !q || l.toLowerCase().includes(q))
    : [];

  const actEl = $('#activity-list');
  actEl.hidden = activityFilter === 'daemon_log';
  $('#daemon-log-wrap').hidden = !showDaemonLog;

  $('#log-count').textContent = activityFilter === 'daemon_log'
    ? `${lines.length} line(s)`
    : (activityFilter === 'all'
        ? `${activities.length} event(s) · ${lines.length} log line(s)`
        : `${activities.length} activity item(s)`);

  if (activityFilter !== 'daemon_log') {
    actEl.innerHTML = activities.length
      ? activities.map((n) => `
        <article class="card activity-card">
          <div class="card-row">
            <div>
              <strong>${esc(n.title || n.topic || n.kind)}</strong>
              <p class="muted mono">${esc(n.from || 'hub')} → ${esc(n.to || 'all')} · ${ago(n.createdAt)} (${esc(fmtTime(n.createdAt))})</p>
            </div>
            <span class="badge badge-xs">${esc(n.topic || n.kind)}</span>
          </div>
          ${n.message ? `<p class="muted">${esc(n.message)}</p>` : ''}
          ${(n.payload || n.delivery) ? `
            <details class="details-inline" data-details-key="act:${esc(n.id)}" ${openDetailsKeys.has(`act:${n.id}`) ? 'open' : ''}>
              <summary>Payload &amp; Delivery</summary>
              <div class="details-body">
                ${n.payload ? `<pre class="prompt-pre">${esc(JSON.stringify(n.payload, null, 2))}</pre>` : ''}
                ${n.delivery ? `<pre class="prompt-pre">${esc(JSON.stringify(n.delivery, null, 2))}</pre>` : ''}
              </div>
            </details>` : ''}
        </article>`).join('')
      : `<div class="empty">No matching operational events or schedule runs.</div>`;
  }

  $('#log-box').textContent = lines.join('\n') || 'No matching log entries.';
}

function renderStore() {
  $('#runtime-kv').innerHTML = `
    <dt>Status</dt><dd class="mono">${hubState.running ? 'running' : 'offline'}</dd>
    <dt>Storage</dt><dd class="mono">${esc(hubState.storage || 'sqlite')} (${esc(hubState.storagePath || '—')})</dd>
    <dt>Adapter</dt><dd class="mono">${esc(hubState.adapter || '—')}</dd>
    <dt>Available Runtimes</dt><dd class="mono">${esc((hubState.availableRuntimes || [hubState.adapter].filter(Boolean)).join(', ') || '—')}</dd>
    <dt>Boot ID</dt><dd class="mono">${esc(hubState.bootId || '—')}</dd>
    <dt>Started At</dt><dd>${esc(fmtTime(hubState.startedAt))} (uptime ${hubState.uptimeSec ?? 0}s)</dd>
    <dt>Timezone</dt><dd class="mono">${esc(hubState.timezone || '—')}</dd>
    <dt>Data Dir</dt><dd class="mono">${esc(hubState.dataDir || '—')}</dd>
    <dt>IPC Socket</dt><dd class="mono">${esc(hubState.socketPath || '—')}</dd>
  `;
  storeJsonDirty = true;
  if (isStoreTabActive()) {
    flushRawStoreJson();
  }
}

async function loadState(force = false) {
  try {
    const r = await api('/api/state');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const next = await r.json();
    const sig = JSON.stringify({
      running: next.running,
      storage: next.storage,
      storagePath: next.storagePath,
      adapter: next.adapter,
      availableRuntimes: next.availableRuntimes,
      counts: next.counts,
      quota: next.quota
        ? {
            ...next.quota,
            buckets: (next.quota.buckets || []).map(({ resetInSeconds, ...b }) => b),
          }
        : null,
      peers: (next.peers || []).map((p) => ({
        ...p,
        quota: p.quota
          ? {
              ...p.quota,
              buckets: (p.quota.buckets || []).map(({ resetInSeconds, ...b }) => b),
            }
          : null,
      })),
      agents: (next.agents || []).map(({ lastSeenAgoMs, ...rest }) => rest),
      schedules: next.schedules,
      notifications: next.notifications,
      logs: next.logs,
    });
    hubState = next;
    // Always update uptime text and quota countdowns without tearing down open cards/details
    $('#hub-dot').className = `status-dot ${hubState.running ? 'online' : 'offline'}`;
    $('#hub-subtitle').textContent = hubState.running
      ? `Always-on · ${hubState.timezone || 'local'} · uptime ${Math.floor((hubState.uptimeSec || 0) / 60)}m`
      : 'Hub offline';
    renderQuota();
    if (force || sig !== lastRenderedSig) {
      lastRenderedSig = sig;
      render();
    }
  } catch (e) {
    $('#hub-dot').className = 'status-dot offline';
    $('#hub-subtitle').textContent = `Disconnected (${e.message})`;
  }
}

// ---------------------------------------------------------------------------
// Interactive actions
// ---------------------------------------------------------------------------
$('#btn-refresh').addEventListener('click', () => loadState(true));
$('#btn-quota-refresh')?.addEventListener('click', async () => {
  const btn = $('#btn-quota-refresh');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const res = await postJson('/api/quota/refresh', {});
    if (!res.ok) {
      showToast(`Quota refresh failed: ${res.error || res.reason || 'unknown error'}`);
    } else {
      hubState.quota = res;
      renderQuota();
      if (res.supported && Array.isArray(res.buckets) && res.buckets.length > 0) {
        showToast('Quota refreshed');
      } else {
        showToast(res.reason || 'No quota data returned');
      }
    }
  } catch (err) {
    showToast(`Quota refresh failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '↻';
  }
});
$('#agent-search').addEventListener('input', (e) => { agentQuery = e.target.value; renderAgents(); });
$('#schedule-search').addEventListener('input', (e) => { scheduleQuery = e.target.value; renderSchedules(); });
$('#inbox-search').addEventListener('input', (e) => { inboxQuery = e.target.value; renderInbox(); });
$('#log-search').addEventListener('input', (e) => { logQuery = e.target.value; renderLogs(); });

$('#agent-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-afilter]');
  if (!btn) return;
  agentFilter = btn.dataset.afilter;
  $$('#agent-filters [data-afilter]').forEach((b) => { b.ariaPressed = String(b === btn); });
  renderAgents();
});

$('#schedule-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-sfilter]');
  if (!btn) return;
  scheduleFilter = btn.dataset.sfilter;
  $$('#schedule-filters [data-sfilter]').forEach((b) => { b.ariaPressed = String(b === btn); });
  renderSchedules();
});

$('#inbox-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-ifilter]');
  if (!btn) return;
  inboxFilter = btn.dataset.ifilter;
  $$('#inbox-filters [data-ifilter]').forEach((b) => { b.ariaPressed = String(b === btn); });
  renderInbox();
});

$('#activity-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-lfilter]');
  if (!btn) return;
  activityFilter = btn.dataset.lfilter;
  $$('#activity-filters [data-lfilter]').forEach((b) => { b.ariaPressed = String(b === btn); });
  renderLogs();
});

$('#btn-open-new-msg').addEventListener('click', () => {
  const agents = hubState.agents || [];
  const chief = agents.find((a) => a.name === 'chief-of-staff');
  const defaultTarget = chief ? chief.name : (agents[0]?.name || '');
  openWakeMessageModal(defaultTarget, '', 'direct');
});
$('#msg-target-input')?.addEventListener('input', (e) => {
  const kind = $('#form-message')?.elements?.kind?.value || 'direct';
  updateWakeMessageLabel(e.target.value, kind);
});

$('#btn-copy-store').addEventListener('click', () => {
  navigator.clipboard?.writeText(JSON.stringify(hubState, null, 2));
  showToast('Copied store JSON');
});

function openRegisterModal(agent = null) {
  const form = $('#form-register');
  form.reset();
  form.elements.agentType.value = 'lead';
  form.elements.discoverable.checked = true;
  $('#dlg-register-title').textContent = agent ? `Edit Agent @${agent.name}` : 'Register Agent';
  if (agent) {
    form.elements.name.value = agent.name || '';
    form.elements.status.value = agent.status || 'online';
    form.elements.conversationId.value = agent.conversationId || '';
    form.elements.agentType.value = agent.agentType || 'lead';
    form.elements.reportsTo.value = agent.reportsTo || '';
    form.elements.role.value = agent.role || '';
    form.elements.ttlMinutes.value = agent.ttlMinutes ?? 43200;
    form.elements.workspace.value = agent.workspace || '';
    form.elements.homeDir.value = agent.homeDir || '';
    if (form.elements.runtime) form.elements.runtime.value = agent.runtime || '';
    form.elements.projectId.value = agent.projectId || '';
    form.elements.description.value = agent.description || '';
    form.elements.capabilities.value = (agent.capabilities || []).join(', ');
    form.elements.tags.value = (agent.tags || []).join(', ');
    form.elements.subscriptions.value = (agent.subscriptions || []).join(', ');
    form.elements.discoverable.checked = agent.discoverable !== false;
    form.elements.metadata.value = agent.metadata && Object.keys(agent.metadata).length
      ? JSON.stringify(agent.metadata, null, 2)
      : '';
  }
  $('#dlg-register').showModal();
}

document.addEventListener('click', (e) => {
  const closeBtn = e.target.closest('[data-close-dialog]');
  if (closeBtn) closeBtn.closest('dialog')?.close('cancel');
});

$('#btn-open-register').addEventListener('click', () => openRegisterModal(null));
$('#form-register').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = $('#form-register');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  const body = Object.fromEntries(fd.entries());
  body.ttlMinutes = Number(body.ttlMinutes || 43200);
  body.discoverable = form.elements.discoverable.checked;
  if (!String(body.homeDir || '').trim()) delete body.homeDir;
  if (body.metadata && body.metadata.trim()) {
    try {
      body.metadata = JSON.parse(body.metadata);
    } catch (e) {
      return showToast(`Invalid metadata JSON: ${e.message}`);
    }
  } else {
    body.metadata = {};
  }
  try {
    const res = await postJson('/api/agents/register', body);
    if (!res.ok) return showToast(`Error: ${res.error}`);
    $('#dlg-register').close();
    showToast(`Saved @${res.agent.name}`);
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

$('#panel-agents').addEventListener('click', async (e) => {
  const wake = e.target.closest('[data-wake]');
  if (wake) {
    openWakeMessageModal(
      wake.dataset.wake,
      wake.dataset.wakeTitle || '',
      wake.dataset.wakeKind || 'direct'
    );
    return;
  }
  const open = e.target.closest('[data-open-conv]');
  if (open) return openConversation(open.dataset.openConv);

  const hb = e.target.closest('[data-heartbeat]');
  if (hb) {
    const a = (hubState.agents || []).find((x) => x.name === hb.dataset.heartbeat);
    if (!a) return;
    try {
      const res = await postJson('/api/agents/register', { name: a.name, conversationId: a.conversationId, status: 'online' });
      showToast(res.ok ? `Heartbeat refreshed for @${a.name}` : `Error: ${res.error}`);
      loadState();
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`);
    }
    return;
  }
  const edit = e.target.closest('[data-edit-agent]');
  if (edit) {
    const a = (hubState.agents || []).find((x) => x.name === edit.dataset.editAgent);
    if (a) openRegisterModal(a);
    return;
  }
  const meta = e.target.closest('[data-meta-agent]');
  if (meta) {
    $('#metadata-json').textContent = `Fetching via Personal Hub (${hubState.adapter || 'adapter'})…`;
    $('#dlg-metadata').showModal();
    try {
      const res = await postJson('/api/agents/metadata', { target: meta.dataset.metaAgent });
      $('#metadata-json').textContent = JSON.stringify(res, null, 2);
    } catch (err) {
      $('#metadata-json').textContent = `Error: ${err?.message || err}`;
      showToast(`Failed: ${err?.message || err}`);
    }
    return;
  }
  const archAgent = e.target.closest('[data-archive-agent]');
  if (archAgent) {
    const name = archAgent.dataset.archiveAgent;
    archAgent.disabled = true;
    try {
      const res = await postJson('/api/sessions/archive', { target: name, archived: true, from: 'user-ui' });
      showToast(res.ok ? `Archived @${name} session` : `Failed: ${res.error || 'archive error'}`);
      loadState();
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`);
    } finally {
      archAgent.disabled = false;
    }
    return;
  }
  const archSess = e.target.closest('[data-archive-session]');
  if (archSess) {
    const sid = archSess.dataset.archiveSession;
    archSess.disabled = true;
    try {
      const res = await postJson('/api/sessions/archive', { sessionId: sid, archived: true, from: 'user-ui' });
      showToast(res.ok ? `Archived session ${sid.slice(0, 8)}…` : `Failed: ${res.error || 'archive error'}`);
      loadState();
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`);
    } finally {
      archSess.disabled = false;
    }
    return;
  }
  const unreg = e.target.closest('[data-unreg]');
  if (unreg) {
    try {
      const res = await postJson('/api/agents/unregister', { name: unreg.dataset.unreg });
      showToast(res.ok ? `Removed @${unreg.dataset.unreg}` : `Error: ${res.error}`);
      loadState();
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`);
    }
  }
});

$('#form-message').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = $('#form-message');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  const payload = Object.fromEntries(fd.entries());
  payload.target = String(payload.target || '').trim();
  if (!payload.target) {
    form.elements.target?.focus();
    return showToast('Please choose a recipient agent');
  }
  payload.from = 'user-ui';
  try {
    const res = await postJson('/api/agents/send', payload);
    if (!res.ok) return showToast(`Failed: ${res.delivery?.error || res.error}`);
    $('#dlg-message').close();
    showToast(`Message sent to @${res.target}`);
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

// Schedule modal dynamic fields
function syncScheduleFields() {
  const trig = $('#sched-trigger-type').value;
  const act = $('#sched-action').value;
  const isWatcher = trig === 'watcher';
  $('#row-cron').hidden = trig !== 'cron';
  $('#row-once').hidden = trig !== 'once';
  $('#row-event').hidden = trig !== 'event' && !isWatcher;
  $('#row-watcher').hidden = !isWatcher;
  $('#row-catchup').hidden = isWatcher || trig === 'event';
  $('#row-target-agent').hidden = act !== 'wake_agent';
  $('#row-fallback').hidden = act !== 'wake_agent';
  $('#row-model').hidden = act === 'notify_user' || act === 'emit_event';
  $('#row-sound').hidden = act !== 'notify_user';
  const topicLabel = $('#label-event-topic');
  if (topicLabel) {
    topicLabel.textContent = isWatcher ? 'Default Event Topic (optional)' : 'Event Topic Pattern *';
  }
  const promptInput = $('#sched-prompt');
  const promptLabel = $('#label-sched-prompt');
  if (promptInput) promptInput.required = !isWatcher;
  if (promptLabel) {
    promptLabel.textContent = isWatcher ? 'Prompt Prefix (optional for watcher)' : 'Prompt / Notification Message *';
  }
}
$('#sched-trigger-type').addEventListener('change', () => {
  if ($('#sched-trigger-type').value === 'watcher') {
    $('#sched-action').value = 'emit_event';
  }
  syncScheduleFields();
});
$('#sched-action').addEventListener('change', syncScheduleFields);

$('#btn-open-schedule').addEventListener('click', () => {
  const form = $('#form-schedule');
  form.reset();
  if (form.elements.timezone) {
    form.elements.timezone.value = hubState.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }
  syncScheduleFields();
  $('#dlg-schedule').showModal();
});
$('#form-schedule').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = $('#form-schedule');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  const body = Object.fromEntries(fd.entries());
  body.catchUp = form.elements.catchUp.checked;
  body.fallbackNewConversation = form.elements.fallbackNewConversation.checked;
  body.maxRuns = body.maxRuns ? Number(body.maxRuns) : null;
  if (body.triggerType === 'watcher') {
    body.minIntervalSeconds = body.minIntervalSeconds !== '' ? Number(body.minIntervalSeconds) : 0;
    body.debounceMs = body.debounceMs !== '' ? Number(body.debounceMs) : 0;
    body.maxEventsPerMinute = body.maxEventsPerMinute !== '' ? Number(body.maxEventsPerMinute) : 30;
    if (body.env && String(body.env).trim()) {
      try {
        body.env = JSON.parse(String(body.env).trim());
      } catch {
        return showToast('Env vars must be a valid JSON object');
      }
    } else {
      delete body.env;
    }
  } else {
    delete body.command;
    delete body.args;
    delete body.cwd;
    delete body.env;
    delete body.minIntervalSeconds;
    delete body.debounceMs;
    delete body.maxEventsPerMinute;
  }
  try {
    const res = await postJson('/api/schedules/create', body);
    if (!res.ok) return showToast(`Error: ${res.error}`);
    $('#dlg-schedule').close();
    showToast(`Created schedule "${res.schedule.name}"`);
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

$('#schedules-list').addEventListener('click', async (e) => {
  const open = e.target.closest('[data-open-conv]');
  if (open) return openConversation(open.dataset.openConv);
  const btn = e.target.closest('[data-sched-op]');
  if (!btn) return;
  try {
    const res = await postJson('/api/schedules/manage', { id: btn.dataset.schedId, op: btn.dataset.schedOp });
    showToast(res.ok ? `Schedule ${btn.dataset.schedOp} done` : `Error: ${res.error}`);
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

$('#btn-open-notify').addEventListener('click', () => {
  $('#form-notify').reset();
  $('#dlg-notify').showModal();
});
$('#form-notify').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = $('#form-notify');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  try {
    const res = await postJson('/api/notifications/send', Object.fromEntries(fd.entries()));
    if (!res.ok) return showToast(`Failed: ${res.error || 'notification error'}`);
    $('#dlg-notify').close();
    showToast(res.macos?.ok ? 'OS notification sent' : `Logged (${res.macos?.error || 'ok'})`);
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

$('#btn-open-event').addEventListener('click', () => {
  $('#form-event').reset();
  $('#dlg-event').showModal();
});
$('#form-event').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = $('#form-event');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  const body = Object.fromEntries(fd.entries());
  body.notifyUser = form.elements.notifyUser.checked;
  if (body.payload && body.payload.trim()) {
    try {
      body.payload = JSON.parse(body.payload);
    } catch (e) {
      return showToast(`Invalid payload JSON: ${e.message}`);
    }
  } else {
    delete body.payload;
  }
  try {
    const res = await postJson('/api/events/emit', body);
    if (!res.ok) return showToast(`Error: ${res.error}`);
    $('#dlg-event').close();
    showToast(`Event "${res.topic}" → ${res.deliveries.length} delivery(ies)`);
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

// Peer Hubs & TV-style 6-digit PIN pairing UI handlers
async function openPairPinModal() {
  stopPairCountdown();
  const dlg = $('#dlg-pair-pin');
  $('#pair-pin-code').textContent = '--- ---';
  $('#pair-pin-meta').textContent = 'Opening pairing window…';
  $('#pair-pin-cli').textContent = '';
  if (!dlg.open) dlg.showModal();
  try {
    const res = await postJson('/api/peers/pair-open', {});
    if (!res.ok) {
      $('#pair-pin-meta').textContent = `Error: ${res.error || 'Failed to open pairing window'}`;
      return;
    }
    $('#pair-pin-code').textContent = res.pinFormatted || res.pin;
    $('#pair-pin-cli').textContent = `personal-hub peer join ${res.host}:${res.port} ${res.pin}`;
    const updateTimer = () => {
      const rem = Math.max(0, Math.ceil((res.expiresAt - Date.now()) / 1000));
      if (rem <= 0) {
        stopPairCountdown();
        $('#pair-pin-meta').textContent = 'Pairing window expired. Click New PIN to reopen.';
        return;
      }
      const m = Math.floor(rem / 60);
      const s = String(rem % 60).padStart(2, '0');
      $('#pair-pin-meta').textContent = `${res.host}:${res.port} · expires in ${m}:${s} (single-use, max ${res.attemptsRemaining} attempts)`;
    };
    updateTimer();
    pairCountdownTimer = setInterval(updateTimer, 1000);
  } catch (err) {
    $('#pair-pin-meta').textContent = `Failed: ${err?.message || err}`;
  }
}

async function scanNearbyForJoinModal() {
  const box = $('#nearby-hubs-list');
  if (!box) return;
  box.innerHTML = `<p class="muted">Scanning local LAN…</p>`;
  try {
    const res = await postJson('/api/peers/scan', { timeoutMs: 1500 });
    const hubs = Array.isArray(res.hubs) ? res.hubs : [];
    if (!hubs.length) {
      box.innerHTML = `<p class="muted">No nearby hubs discovered on LAN. Enter a hostname or Tailscale IP below.</p>`;
      return;
    }
    box.innerHTML = hubs.map((h) => `
      <button type="button" class="nearby-row" data-pick-hub-url="${esc(h.url)}" data-pick-hub-ip-url="${esc(h.ipUrl || '')}" data-pick-hub-name="${esc(h.nodeName)}">
        <span><strong>${esc(h.nodeName)}</strong> <span class="muted mono">${esc(h.url)}</span></span>
        <span>${h.pairingOpen ? '<span class="badge ok">Pairing Open</span>' : '<span class="badge">LAN</span>'}</span>
      </button>`).join('');
  } catch (err) {
    box.innerHTML = `<p class="muted">Scan failed: ${esc(err?.message || err)}</p>`;
  }
}

$('#peers-section')?.addEventListener('click', async (e) => {
  const actBtn = e.target.closest('[data-peer-action]');
  if (actBtn) {
    const action = actBtn.dataset.peerAction;
    if (action === 'open-pin') return openPairPinModal();
    if (action === 'open-join') {
      $('#form-join-peer').reset();
      $('#dlg-join-peer').showModal();
      scanNearbyForJoinModal();
      return;
    }
    if (action === 'open-add') {
      $('#form-add-peer').reset();
      $('#dlg-add-peer').showModal();
      return;
    }
    if (action === 'flush-outbox') {
      const peerName = actionBtn.dataset.peerName || '';
      try {
        const res = await postJson('/api/federation/outbox/flush', { peer: peerName, force: true });
        if (!res.ok) {
          showToast(`Retry failed: ${res.error || 'Error'}`);
        } else if (res.delivered > 0) {
          showToast(`Delivered ${res.delivered} queued message(s) to "${peerName}"`);
        } else if (res.remaining > 0) {
          showToast(`Peer "${peerName}" still unreachable (${res.remaining} queued)`);
        } else {
          showToast(`Outbox for "${peerName}" cleared`);
        }
        loadState();
      } catch (err) {
        showToast(`Failed: ${err?.message || err}`);
      }
      return;
    }
    if (action === 'copy-pair') {
      try {
        const res = await postJson('/api/peers/pair-info', {});
        if (!res.ok || !res.pairCommand) return showToast(`Error: ${res.error || 'Unavailable'}`);
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(res.pairCommand);
          showToast('Copied pairing command');
        } else {
          showToast(res.pairCommand);
        }
      } catch (err) {
        showToast(`Failed: ${err?.message || err}`);
      }
      return;
    }
  }
  const opBtn = e.target.closest('[data-peer-op]');
  if (!opBtn) return;
  const op = opBtn.dataset.peerOp;
  const name = opBtn.dataset.peerName;
  try {
    const res = await postJson('/api/peers/manage', { op, name });
    if (op === 'ping') {
      const r = res.results?.[0];
      showToast(r?.ok ? `Peer "${name}" ok (${r.latencyMs}ms)` : `Ping "${name}" failed: ${r?.error || res.error}`);
    } else {
      showToast(res.ok ? `Peer "${name}" ${op} done` : `Error: ${res.error}`);
    }
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

$('#btn-pair-refresh')?.addEventListener('click', () => openPairPinModal());
$('#btn-pair-cancel')?.addEventListener('click', async () => {
  stopPairCountdown();
  try { await postJson('/api/peers/pair-close', {}); } catch {}
  $('#dlg-pair-pin').close();
  loadState();
});
$('#dlg-pair-pin')?.addEventListener('close', () => stopPairCountdown());

$('#btn-rescan-hubs')?.addEventListener('click', () => scanNearbyForJoinModal());
$('#nearby-hubs-list')?.addEventListener('click', (e) => {
  const row = e.target.closest('[data-pick-hub-url]');
  if (!row) return;
  const urlInput = $('#join-peer-url');
  urlInput.value = row.dataset.pickHubUrl;
  urlInput.dataset.fallbackUrl = row.dataset.pickHubIpUrl || '';
  $('#join-peer-pin').focus();
});

$('#join-peer-url')?.addEventListener('input', (e) => {
  e.target.dataset.fallbackUrl = '';
});

$('#form-join-peer')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = $('#form-join-peer');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  const body = Object.fromEntries(fd.entries());
  const fb = $('#join-peer-url')?.dataset?.fallbackUrl || '';
  if (fb) body.fallbackUrl = fb;
  try {
    const res = await postJson('/api/peers/join', body);
    if (!res.ok) return showToast(`Pairing failed: ${res.error}`);
    $('#dlg-join-peer').close();
    showToast(`Paired with "${res.peer.name}"`);
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

$('#form-add-peer')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = $('#form-add-peer');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  const body = { op: 'add', ...Object.fromEntries(fd.entries()) };
  try {
    const res = await postJson('/api/peers/manage', body);
    if (!res.ok) return showToast(`Error: ${res.error}`);
    $('#dlg-add-peer').close();
    showToast(res.ping?.ok ? `Added peer "${res.peer.name}" (${res.ping.latencyMs}ms)` : `Added peer "${res.peer.name}" (ping: ${res.ping?.error || 'pending'})`);
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

$('#inbox-list').addEventListener('click', (e) => {
  const row = e.target.closest('[data-open-thread]');
  if (row) openInboxThread(row.dataset.openThread);
});

$('#inbox-reader').addEventListener('input', (e) => {
  const customEl = e.target.closest('[data-custom-notif]');
  if (customEl) {
    const notifId = customEl.dataset.customNotif;
    const itemId = customEl.dataset.customItem;
    const draft = getInboxDraft(notifId);
    draft.items[itemId] = draft.items[itemId] || { suggestion: '', custom: '' };
    draft.items[itemId].custom = customEl.value;
    const card = customEl.closest('.decision-card');
    if (card) {
      card.classList.toggle('answered', Boolean(draft.items[itemId].suggestion || draft.items[itemId].custom.trim()));
    }
    syncDecisionFooterDom(notifId);
    return;
  }
  const noteEl = e.target.closest('[data-note-notif]');
  if (noteEl) {
    const notifId = noteEl.dataset.noteNotif;
    getInboxDraft(notifId).note = noteEl.value;
    syncDecisionFooterDom(notifId);
    return;
  }
  const qrEl = e.target.closest('[data-quick-reply-input]');
  if (qrEl) {
    getInboxDraft(qrEl.dataset.quickReplyInput).quickReply = qrEl.value;
  }
});

$('#inbox-reader').addEventListener('change', (e) => {
  const sel = e.target.closest('[data-quick-reply-target]');
  if (!sel) return;
  const draftKey = sel.dataset.quickReplyTarget;
  const target = sel.value;
  getInboxDraft(draftKey).replyTarget = target;
  const label = formatAgentRef(target);
  const box = sel.closest('.quick-reply-box');
  if (!box) return;
  const sendBtn = box.querySelector('[data-send-quick-reply]');
  if (sendBtn) {
    sendBtn.dataset.replyTarget = target;
    sendBtn.textContent = `Send Reply → ${label}`;
    const threads = groupInboxThreads((hubState.notifications || []).filter(isInboxMessage));
    const th = threads.find((t) => t.key === sel.dataset.threadKey);
    if (th) sendBtn.dataset.replyParent = findParentMessageIdForTarget(th.messages, target);
  }
  const hintEl = box.querySelector('[data-quick-reply-hint]');
  if (hintEl) hintEl.textContent = `Direct thread reply (wakes ${label})`;
  const ta = box.querySelector('[data-quick-reply-input]');
  if (ta) {
    ta.placeholder = `Reply to ${label} in this thread…`;
    ta.setAttribute('aria-label', `Reply to ${label}`);
  }
  const popBtn = $('#inbox-reader').querySelector('[data-reader-reply]');
  if (popBtn) popBtn.dataset.readerReply = target;
});

$('#inbox-reader').addEventListener('click', async (e) => {
  if (e.target.closest('[data-reader-back]')) {
    selectedThreadKey = null;
    renderInbox();
    return;
  }
  const nav = e.target.closest('[data-reader-nav]');
  if (nav && nav.dataset.readerNav) {
    await openInboxThread(nav.dataset.readerNav);
    return;
  }
  const reply = e.target.closest('[data-reader-reply]');
  if (reply) {
    openWakeMessageModal(reply.dataset.readerReply, reply.dataset.replyTitle || '');
    return;
  }
  const readThreadBtn = e.target.closest('[data-read-thread]');
  if (readThreadBtn) {
    const ids = String(readThreadBtn.dataset.readThread || '').split(',').filter(Boolean);
    try {
      await postJson('/api/notifications/read', ids.length ? { ids } : {});
      loadState();
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`);
    }
    return;
  }
  const suggestBtn = e.target.closest('[data-suggest-notif]');
  if (suggestBtn) {
    const notifId = suggestBtn.dataset.suggestNotif;
    const itemId = suggestBtn.dataset.suggestItem;
    const val = suggestBtn.dataset.suggestVal;
    const draft = getInboxDraft(notifId);
    draft.items[itemId] = draft.items[itemId] || { suggestion: '', custom: '' };
    draft.items[itemId].suggestion = draft.items[itemId].suggestion === val ? '' : val;
    const nextSel = draft.items[itemId].suggestion;
    const card = suggestBtn.closest('.decision-card');
    if (card) {
      card.querySelectorAll('[data-suggest-item]').forEach((b) => {
        b.ariaPressed = String(b.dataset.suggestVal === nextSel);
      });
      card.classList.toggle('answered', Boolean(nextSel || draft.items[itemId].custom.trim()));
    }
    syncDecisionFooterDom(notifId);
    return;
  }
  const batchBtn = e.target.closest('[data-send-batch]');
  if (batchBtn) {
    const notifId = batchBtn.dataset.sendBatch;
    const msg = (hubState.notifications || []).find((n) => n.id === notifId);
    if (!msg) return;
    const draft = getInboxDraft(notifId);
    const answers = (msg.items || []).map((item) => {
      const d = draft.items[item.id] || {};
      return {
        itemId: item.id,
        title: item.title,
        selectedSuggestion: d.suggestion || '',
        customText: d.custom || '',
      };
    }).filter((a) => a.selectedSuggestion || a.customText);
    batchBtn.disabled = true;
    try {
      const res = await postJson('/api/notifications/reply', {
        id: notifId,
        answers,
        note: draft.note || '',
      });
      if (!res.ok) {
        syncDecisionFooterDom(notifId);
        return showToast(`Failed: ${res.error || 'reply error'}`);
      }
      inboxDrafts.delete(notifId);
      showToast(`Sent batch reply (${answers.length} item${answers.length === 1 ? '' : 's'})`);
      loadState(true);
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`);
      syncDecisionFooterDom(notifId);
    } finally {
      batchBtn.disabled = false;
    }
    return;
  }
  const qrBtn = e.target.closest('[data-send-quick-reply]');
  if (qrBtn) {
    const notifId = qrBtn.dataset.sendQuickReply;
    const draft = getInboxDraft(notifId);
    const text = String(draft.quickReply || '').trim();
    if (!text) return showToast('Enter a reply first');
    qrBtn.disabled = true;
    try {
      const res = await postJson('/api/agents/send', {
        target: qrBtn.dataset.replyTarget,
        from: 'user-ui',
        kind: 'direct',
        threadId: qrBtn.dataset.replyThread || '',
        inReplyTo: qrBtn.dataset.replyParent || '',
        title: qrBtn.dataset.replyTitle || 'Reply from user',
        message: text,
      });
      if (!res.ok) return showToast(`Failed: ${res.delivery?.error || res.error}`);
      draft.quickReply = '';
      showToast(`Reply sent to @${res.target}`);
      loadState(true);
    } catch (err) {
      showToast(`Failed: ${err?.message || err}`);
    } finally {
      qrBtn.disabled = false;
    }
  }
});

$('#btn-mark-read').addEventListener('click', async () => {
  try {
    await postJson('/api/notifications/read', {});
    loadState();
  } catch (err) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

const POLL_INTERVAL_MS = 8000;
let pollTimerId = null;

function stopPolling() {
  if (pollTimerId !== null) {
    clearInterval(pollTimerId);
    pollTimerId = null;
  }
}

function startPolling() {
  if (pollTimerId !== null || document.hidden) return;
  pollTimerId = setInterval(() => {
    if (!document.hidden) loadState();
  }, POLL_INTERVAL_MS);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopPolling();
  } else {
    loadState();
    startPolling();
  }
});

if (!document.hidden) {
  loadState();
  startPolling();
}
