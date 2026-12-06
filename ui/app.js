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
let selectedInboxId = null;
let logQuery = '';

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
function showToast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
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

function selectTab(targetTab) {
  tabs.forEach((tab, idx) => {
    const active = tab === targetTab;
    tab.ariaSelected = String(active);
    tab.toggleAttribute('focusgroupstart', active);
    tab.tabIndex = active ? 0 : -1;
    const panel = panels[idx];
    if (panel) panel.hidden = active ? false : 'until-found';
  });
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
  $('#stat-agents').textContent = `${c.onlineAgents ?? 0}/${c.agents ?? hubState.agents.length}`;
  $('#stat-agents-sub').textContent = 'Agents Online';
  $('#stat-schedules').textContent = `${c.activeSchedules ?? 0}/${c.schedules ?? hubState.schedules.length}`;
  $('#stat-schedules-sub').textContent = 'Active Jobs';
  $('#stat-unread').textContent = `${c.unreadNotifications ?? 0}/${c.notifications ?? hubState.notifications.length}`;
  $('#stat-unread-sub').textContent = 'Unread / Total';

  $('#agent-names-datalist').innerHTML = (hubState.agents || [])
    .map((a) => `<option value="${esc(a.name)}">${esc(a.role || a.displayName || a.name)}</option>`)
    .join('');

  renderAgents();
  renderSchedules();
  renderInbox();
  renderLogs();
  renderStore();
}

function formatAgentType(t) {
  if (t === 'chief-of-staff') return { label: '★ Chief of Staff', shortLabel: 'chief', cls: 'type-cos', rank: 0 };
  if (t === 'worker') return { label: '⚙ Worker', shortLabel: 'worker', cls: '', rank: 2 };
  return { label: '● Long-Running', shortLabel: 'long-running', cls: 'accent', rank: 1 };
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
    const aType = a.agentType || 'long-running';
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
            <th>Tier</th>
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
    const aType = a.agentType || 'long-running';
    if (agentFilter === 'online' && !['online', 'idle', 'busy'].includes(a.effectiveStatus)) return false;
    if (['chief-of-staff', 'long-running', 'worker'].includes(agentFilter) && aType !== agentFilter) return false;
    if (q) {
      const hay = [
        a.name, a.displayName, aType, a.reportsTo, a.role, a.description,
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
    const aType = a.agentType || 'long-running';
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
              </span>
            </div>`;
        }).join('')}
      </div>` : '';
    return `
      <article class="card">
        <div class="card-row">
          <div>
            <h3 class="card-title">${esc(a.displayName || a.name)} <span class="muted mono">@${esc(a.name)}</span></h3>
            <p class="muted">${esc(a.role || 'Agent')} · heartbeat ${ago(a.lastHeartbeatAt)} (TTL ${a.ttlMinutes || 120}m)</p>
          </div>
          <span class="badge ${stClass}">${esc(a.effectiveStatus)}</span>
        </div>
        ${a.description ? `<p style="margin:0;">${esc(a.description)}</p>` : ''}
        <div class="badge-row">
          <span class="badge ${typeMeta.cls}">${typeMeta.label}</span>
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
              <dt>TTL Minutes</dt><dd>${esc(a.ttlMinutes ?? 120)}</dd>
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
          <button type="button" class="btn btn-sm btn-danger" data-unreg="${esc(a.name)}">Remove</button>
        </div>
      </article>`;
  }).join('');
}

function renderSchedules() {
  const q = scheduleQuery.trim().toLowerCase();
  const list = (hubState.schedules || []).filter((s) => {
    if (scheduleFilter === 'active' && !s.enabled) return false;
    if (scheduleFilter === 'paused' && s.enabled) return false;
    if (['cron', 'once', 'event'].includes(scheduleFilter) && s.triggerType !== scheduleFilter) return false;
    if (q) {
      const hay = [s.id, s.name, s.title, s.cron, s.runAt, s.eventTopic, s.action, s.targetAgent, s.conversationId, s.prompt].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!list.length) {
    $('#schedules-list').innerHTML = `<div class="empty">No matching schedules.<br>Create persistent cron jobs, one-shot timers, or event-triggered wakes.</div>`;
    return;
  }
  $('#schedules-list').innerHTML = list.map((s) => {
    const trig = s.triggerType === 'cron'
      ? `cron: ${s.cron} (${s.timezone || 'local'})`
      : s.triggerType === 'once'
        ? `once: ${fmtTime(s.runAt)} (${s.timezone || 'local'})`
        : `event: ${s.eventTopic}`;
    const stClass = !s.enabled ? '' : (s.lastStatus === 'error' ? 'err' : 'ok');
    return `
      <article class="card">
        <div class="card-row">
          <div>
            <h3 class="card-title">${esc(s.name)}</h3>
            <p class="muted mono">${esc(trig)} → ${esc(s.action)}</p>
          </div>
          <span class="badge ${stClass}">${s.enabled ? (s.lastStatus || 'active') : 'paused'}</span>
        </div>
        <div class="badge-row">
          ${s.nextRunAt ? `<span class="badge accent">Next: ${esc(fmtTime(s.nextRunAt))}</span>` : ''}
          <span class="badge">Runs: ${s.runCount || 0}${s.maxRuns ? '/' + s.maxRuns : ''}</span>
          ${s.targetAgent ? `<span class="badge ok">→ @${esc(s.targetAgent)}</span>` : ''}
          ${s.conversationId ? `<span class="badge mono">conv: ${esc(s.conversationId.slice(0, 8))}…</span>` : ''}
          ${s.catchUp ? `<span class="badge">catchUp</span>` : ''}
          ${s.fallbackNewConversation && s.action === 'wake_agent' ? `<span class="badge">fallback:new</span>` : ''}
        </div>
        ${s.lastError ? `<p class="muted" style="color:var(--hub-err);">Last error: ${esc(s.lastError)}</p>` : ''}
        <details class="details-inline" data-details-key="sched:${esc(s.id)}" ${openDetailsKeys.has(`sched:${s.id}`) ? 'open' : ''}>
          <summary>Full Prompt &amp; Stored Fields (${esc(s.id)})</summary>
          <div class="details-body">
            <pre class="prompt-pre">${esc(s.prompt)}</pre>
            <dl class="kv-grid">
              <dt>ID</dt><dd class="mono">${esc(s.id)}</dd>
              <dt>Title</dt><dd>${esc(s.title || '—')}</dd>
              <dt>Trigger</dt><dd class="mono">${esc(s.triggerType)} · ${esc(s.cron || s.runAt || s.eventTopic || '—')}</dd>
              <dt>Timezone</dt><dd class="mono">${esc(s.timezone || '—')}</dd>
              <dt>Action</dt><dd class="mono">${esc(s.action)}</dd>
              <dt>Target Agent</dt><dd class="mono">${esc(s.targetAgent || '—')}</dd>
              <dt>Conversation ID</dt><dd class="mono">${esc(s.conversationId || '—')}</dd>
              <dt>Model / Sound</dt><dd class="mono">${esc(s.model || '—')} / ${esc(s.sound || 'silent')}</dd>
              <dt>CatchUp / Fallback</dt><dd class="mono">${String(!!s.catchUp)} / ${String(!!s.fallbackNewConversation)}</dd>
              <dt>Created / Last Run</dt><dd>${esc(fmtTime(s.createdAt))} · ${esc(fmtTime(s.lastRunAt))}</dd>
              <dt>Last Bucket</dt><dd class="mono">${esc(s.lastBucket || '—')}</dd>
            </dl>
          </div>
        </details>
        <div class="card-actions">
          <button type="button" class="btn btn-sm btn-primary" data-sched-op="run_now" data-sched-id="${esc(s.id)}">▶ Run Now</button>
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

function getFilteredInbox() {
  const q = inboxQuery.trim().toLowerCase();
  return (hubState.notifications || []).filter((n) => {
    if (inboxFilter === 'unread' && n.read) return false;
    if (inboxFilter !== 'all' && inboxFilter !== 'unread' && n.kind !== inboxFilter) return false;
    if (q) {
      const hay = [
        n.from,
        n.to,
        n.title,
        n.subtitle,
        n.topic,
        n.kind,
        n.messageKind,
        n.message,
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function resolveReplyTarget(n) {
  const raw = String(n?.from || '').trim().replace(/^@+/, '');
  if (!raw) return null;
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

function openWakeMessageModal(target, title = '', kind = 'direct') {
  const form = $('#form-message');
  form.reset();
  form.elements.target.value = target;
  if (form.elements.kind) form.elements.kind.value = kind || 'direct';
  if (title) form.elements.title.value = title;
  const labelTarget = /^[0-9a-f]{8}-/i.test(target) ? `${target.slice(0, 8)}…` : `@${target}`;
  $('#msg-target-label').textContent = `Delivering (${kind || 'direct'}) via Personal Hub (${hubState.adapter || 'adapter'}) to ${labelTarget}`;
  $('#dlg-message').showModal();
  if (title) form.elements.message.focus();
}

function renderInboxReader(msg, filteredList) {
  const readerEl = $('#inbox-reader');
  const navList = filteredList.some((x) => x.id === msg.id)
    ? filteredList
    : (hubState.notifications || []);
  const idx = navList.findIndex((x) => x.id === msg.id);
  const prevMsg = idx > 0 ? navList[idx - 1] : null;
  const nextMsg = idx >= 0 && idx < navList.length - 1 ? navList[idx + 1] : null;

  const replyTarget = resolveReplyTarget(msg);
  const replyTitle = msg.title
    ? (/^re:\s/i.test(msg.title) ? msg.title : `Re: ${msg.title}`)
    : '';
  const hasExtra = Boolean(msg.payload || msg.delivery);
  const badgeText = msg.messageKind ? `${msg.kind}:${msg.messageKind}` : (msg.topic || msg.kind);

  readerEl.innerHTML = `
    <div class="reader-toolbar">
      <div class="reader-nav">
        <button type="button" class="btn btn-sm" data-reader-back>← Back to Inbox</button>
        <button type="button" class="btn btn-sm" data-reader-nav="${esc(prevMsg?.id || '')}" ${prevMsg ? '' : 'disabled'} title="Previous message">↑</button>
        <button type="button" class="btn btn-sm" data-reader-nav="${esc(nextMsg?.id || '')}" ${nextMsg ? '' : 'disabled'} title="Next message">↓</button>
      </div>
      <div class="btn-group">
        ${replyTarget ? `<button type="button" class="btn btn-sm btn-primary" data-reader-reply="${esc(replyTarget)}" data-reply-title="${esc(replyTitle)}">↩ Reply</button>` : ''}
        ${!msg.read ? `<button type="button" class="btn btn-sm" data-read-id="${esc(msg.id)}">✓ Mark Read</button>` : ''}
      </div>
    </div>
    <article class="reader-card">
      <div class="reader-header">
        <div class="reader-subject-row">
          <h3 class="reader-subject">${esc(msg.title || '(No subject)')}</h3>
          <span class="badge accent badge-xs">${esc(badgeText)}</span>
        </div>
        <dl class="reader-meta">
          <dt>From</dt><dd class="mono">${esc(msg.from || '—')}</dd>
          <dt>To</dt><dd class="mono">${esc(msg.to || '—')}</dd>
          <dt>Date</dt><dd>${esc(fmtTime(msg.createdAt))} <span class="muted">(${ago(msg.createdAt)})</span></dd>
          ${msg.topic ? `<dt>Topic</dt><dd class="mono">${esc(msg.topic)}</dd>` : ''}
        </dl>
      </div>
      <div class="reader-body">${esc(msg.message || msg.subtitle || '(Empty message)')}</div>
      ${hasExtra ? `
        <div class="reader-footer">
          <details class="details-inline" data-details-key="notif:${esc(msg.id)}" ${openDetailsKeys.has(`notif:${msg.id}`) ? 'open' : ''}>
            <summary>Delivery Receipt &amp; Raw Payload</summary>
            <div class="details-body">
              <dl class="kv-grid">
                <dt>ID</dt><dd class="mono">${esc(msg.id)}</dd>
                <dt>Kind / Read</dt><dd class="mono">${esc(msg.kind)} / ${String(!!msg.read)}</dd>
              </dl>
              ${msg.payload ? `<pre class="prompt-pre">${esc(JSON.stringify(msg.payload, null, 2))}</pre>` : ''}
              ${msg.delivery ? `<pre class="prompt-pre">${esc(JSON.stringify(msg.delivery, null, 2))}</pre>` : ''}
            </div>
          </details>
        </div>` : ''}
    </article>`;
}

let lastReaderIdRendered = null;
function renderInbox() {
  const listEl = $('#inbox-list');
  const readerEl = $('#inbox-reader');
  const shellEl = $('#inbox-shell');
  const listScroll = listEl.scrollTop;
  const readerScroll = readerEl.scrollTop;

  const list = getFilteredInbox();
  const unreadInView = list.filter((n) => !n.read).length;
  $('#inbox-count').textContent = unreadInView
    ? `${list.length} (${unreadInView} unread)`
    : `${list.length} ${list.length === 1 ? 'message' : 'messages'}`;

  const activeMsg = selectedInboxId
    ? (hubState.notifications || []).find((n) => n.id === selectedInboxId) || null
    : null;
  if (!activeMsg) selectedInboxId = null;

  shellEl.dataset.reading = activeMsg ? 'true' : 'false';

  if (!list.length) {
    listEl.innerHTML = `<div class="empty">No notifications or events match this filter.</div>`;
  } else {
    listEl.innerHTML = list.map((n) => {
      const snippet = String(n.message || n.subtitle || '').replace(/\s+/g, ' ').trim();
      const badgeLabel = n.messageKind || n.topic || n.kind;
      const isSelected = Boolean(activeMsg && n.id === activeMsg.id);
      return `
        <button type="button" class="mail-row ${n.read ? '' : 'unread'} ${isSelected ? 'selected' : ''}" data-open-mail="${esc(n.id)}" ${isSelected ? 'aria-current="true"' : ''}>
          <div class="mail-row-top">
            <span class="mail-route mono">
              ${n.read ? '' : '<span class="mail-unread-dot" aria-label="Unread"></span>'}
              <span>${esc(n.from || 'system')} → ${esc(n.to || 'user')}</span>
            </span>
            <span class="mail-time">${esc(formatInboxShortTime(n.createdAt))}</span>
          </div>
          <div class="mail-row-bottom">
            <span class="mail-subject-line">
              <span class="mail-subject">${esc(n.title || '(No subject)')}</span>
              ${snippet ? `<span class="mail-snippet">— ${esc(snippet)}</span>` : ''}
            </span>
            <span class="badge badge-xs">${esc(badgeLabel)}</span>
          </div>
        </button>`;
    }).join('');
  }
  listEl.scrollTop = listScroll;

  if (activeMsg) {
    renderInboxReader(activeMsg, list);
    readerEl.scrollTop = lastReaderIdRendered === activeMsg.id ? readerScroll : 0;
    lastReaderIdRendered = activeMsg.id;
  } else {
    lastReaderIdRendered = null;
    readerEl.innerHTML = `
      <div class="reader-empty">
        <strong>Select a message to read</strong>
        <span class="muted">Click any item in the inbox to inspect its full message, metadata, or reply.</span>
      </div>`;
  }
}

async function openInboxMessage(id) {
  if (!id) return;
  selectedInboxId = id;
  const msg = (hubState.notifications || []).find((n) => n.id === id);
  const wasUnread = Boolean(msg && !msg.read);
  if (wasUnread) {
    msg.read = true;
    if (hubState.counts && typeof hubState.counts.unreadNotifications === 'number') {
      hubState.counts.unreadNotifications = Math.max(0, hubState.counts.unreadNotifications - 1);
      $('#stat-unread').textContent = `${hubState.counts.unreadNotifications}/${hubState.counts.notifications ?? hubState.notifications.length}`;
    }
  }
  renderInbox();
  if (wasUnread) {
    await postJson('/api/notifications/read', { id });
    loadState();
  }
}

function renderLogs() {
  const q = logQuery.trim().toLowerCase();
  const lines = (hubState.logs || []).filter((l) => !q || l.toLowerCase().includes(q));
  $('#log-count').textContent = `${lines.length} line(s)`;
  $('#log-box').textContent = lines.join('\n') || 'No matching log entries.';
}

function renderStore() {
  $('#runtime-kv').innerHTML = `
    <dt>Status</dt><dd class="mono">${hubState.running ? 'running' : 'offline'}</dd>
    <dt>Adapter</dt><dd class="mono">${esc(hubState.adapter || '—')}</dd>
    <dt>Boot ID</dt><dd class="mono">${esc(hubState.bootId || '—')}</dd>
    <dt>Started At</dt><dd>${esc(fmtTime(hubState.startedAt))} (uptime ${hubState.uptimeSec ?? 0}s)</dd>
    <dt>Timezone</dt><dd class="mono">${esc(hubState.timezone || '—')}</dd>
    <dt>Data Dir</dt><dd class="mono">${esc(hubState.dataDir || '—')}</dd>
    <dt>IPC Socket</dt><dd class="mono">${esc(hubState.socketPath || '—')}</dd>
  `;
  $('#raw-store-json').textContent = JSON.stringify(hubState, null, 2);
}

async function loadState(force = false) {
  try {
    const r = await api('/api/state');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const next = await r.json();
    const sig = JSON.stringify({
      running: next.running,
      counts: next.counts,
      agents: (next.agents || []).map(({ lastSeenAgoMs, ...rest }) => rest),
      schedules: next.schedules,
      notifications: next.notifications,
      logs: next.logs,
    });
    hubState = next;
    // Always update uptime text without tearing down open cards/details
    $('#hub-dot').className = `status-dot ${hubState.running ? 'online' : 'offline'}`;
    $('#hub-subtitle').textContent = hubState.running
      ? `Always-on · ${hubState.timezone || 'local'} · uptime ${Math.floor((hubState.uptimeSec || 0) / 60)}m`
      : 'Hub offline';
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

$('#btn-copy-store').addEventListener('click', () => {
  navigator.clipboard?.writeText(JSON.stringify(hubState, null, 2));
  showToast('Copied store JSON');
});

function openRegisterModal(agent = null) {
  const form = $('#form-register');
  form.reset();
  form.elements.agentType.value = 'long-running';
  form.elements.discoverable.checked = true;
  $('#dlg-register-title').textContent = agent ? `Edit Agent @${agent.name}` : 'Register Long-Running Agent';
  if (agent) {
    form.elements.name.value = agent.name || '';
    form.elements.status.value = agent.status || 'online';
    form.elements.conversationId.value = agent.conversationId || '';
    form.elements.agentType.value = agent.agentType || 'long-running';
    form.elements.reportsTo.value = agent.reportsTo || '';
    form.elements.role.value = agent.role || '';
    form.elements.ttlMinutes.value = agent.ttlMinutes ?? 120;
    form.elements.workspace.value = agent.workspace || '';
    form.elements.homeDir.value = agent.homeDir || '';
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

$('#btn-open-register').addEventListener('click', () => openRegisterModal(null));
$('#submit-register').addEventListener('click', async () => {
  const form = $('#form-register');
  const fd = new FormData(form);
  const body = Object.fromEntries(fd.entries());
  body.ttlMinutes = Number(body.ttlMinutes || 120);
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
  const res = await postJson('/api/agents/register', body);
  if (!res.ok) return showToast(`Error: ${res.error}`);
  $('#dlg-register').close();
  showToast(`Saved @${res.agent.name}`);
  loadState();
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
    const res = await postJson('/api/agents/register', { name: a.name, conversationId: a.conversationId, status: 'online' });
    showToast(res.ok ? `Heartbeat refreshed for @${a.name}` : `Error: ${res.error}`);
    loadState();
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
    const res = await postJson('/api/agents/metadata', { target: meta.dataset.metaAgent });
    $('#metadata-json').textContent = JSON.stringify(res, null, 2);
    return;
  }
  const unreg = e.target.closest('[data-unreg]');
  if (unreg) {
    const res = await postJson('/api/agents/unregister', { name: unreg.dataset.unreg });
    showToast(res.ok ? `Removed @${unreg.dataset.unreg}` : `Error: ${res.error}`);
    loadState();
  }
});

$('#submit-message').addEventListener('click', async () => {
  const fd = new FormData($('#form-message'));
  const payload = Object.fromEntries(fd.entries());
  payload.from = 'user-ui';
  const res = await postJson('/api/agents/send', payload);
  if (!res.ok) return showToast(`Failed: ${res.delivery?.error || res.error}`);
  $('#dlg-message').close();
  showToast(`Message sent to @${res.target}`);
  loadState();
});

// Schedule modal dynamic fields
function syncScheduleFields() {
  const trig = $('#sched-trigger-type').value;
  const act = $('#sched-action').value;
  $('#row-cron').hidden = trig !== 'cron';
  $('#row-once').hidden = trig !== 'once';
  $('#row-event').hidden = trig !== 'event';
  $('#row-target-agent').hidden = act !== 'wake_agent';
  $('#row-fallback').hidden = act !== 'wake_agent';
  $('#row-model').hidden = act === 'notify_user';
  $('#row-sound').hidden = act !== 'notify_user';
}
$('#sched-trigger-type').addEventListener('change', syncScheduleFields);
$('#sched-action').addEventListener('change', syncScheduleFields);

$('#btn-open-schedule').addEventListener('click', () => {
  $('#form-schedule').reset();
  syncScheduleFields();
  $('#dlg-schedule').showModal();
});
$('#submit-schedule').addEventListener('click', async () => {
  const form = $('#form-schedule');
  const fd = new FormData(form);
  const body = Object.fromEntries(fd.entries());
  body.catchUp = form.elements.catchUp.checked;
  body.fallbackNewConversation = form.elements.fallbackNewConversation.checked;
  body.maxRuns = body.maxRuns ? Number(body.maxRuns) : null;
  const res = await postJson('/api/schedules/create', body);
  if (!res.ok) return showToast(`Error: ${res.error}`);
  $('#dlg-schedule').close();
  showToast(`Created schedule "${res.schedule.name}"`);
  loadState();
});

$('#schedules-list').addEventListener('click', async (e) => {
  const open = e.target.closest('[data-open-conv]');
  if (open) return openConversation(open.dataset.openConv);
  const btn = e.target.closest('[data-sched-op]');
  if (!btn) return;
  const res = await postJson('/api/schedules/manage', { id: btn.dataset.schedId, op: btn.dataset.schedOp });
  showToast(res.ok ? `Schedule ${btn.dataset.schedOp} done` : `Error: ${res.error}`);
  loadState();
});

$('#btn-open-notify').addEventListener('click', () => {
  $('#form-notify').reset();
  $('#dlg-notify').showModal();
});
$('#submit-notify').addEventListener('click', async () => {
  const fd = new FormData($('#form-notify'));
  const res = await postJson('/api/notifications/send', Object.fromEntries(fd.entries()));
  $('#dlg-notify').close();
  showToast(res.macos?.ok ? 'macOS notification sent' : `Logged (${res.macos?.error || 'ok'})`);
  loadState();
});

$('#btn-open-event').addEventListener('click', () => {
  $('#form-event').reset();
  $('#dlg-event').showModal();
});
$('#submit-event').addEventListener('click', async () => {
  const form = $('#form-event');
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
  const res = await postJson('/api/events/emit', body);
  if (!res.ok) return showToast(`Error: ${res.error}`);
  $('#dlg-event').close();
  showToast(`Event "${res.topic}" → ${res.deliveries.length} delivery(ies)`);
  loadState();
});

$('#inbox-list').addEventListener('click', (e) => {
  const row = e.target.closest('[data-open-mail]');
  if (row) openInboxMessage(row.dataset.openMail);
});

$('#inbox-reader').addEventListener('click', async (e) => {
  if (e.target.closest('[data-reader-back]')) {
    selectedInboxId = null;
    renderInbox();
    return;
  }
  const nav = e.target.closest('[data-reader-nav]');
  if (nav && nav.dataset.readerNav) {
    await openInboxMessage(nav.dataset.readerNav);
    return;
  }
  const reply = e.target.closest('[data-reader-reply]');
  if (reply) {
    openWakeMessageModal(reply.dataset.readerReply, reply.dataset.replyTitle || '');
    return;
  }
  const readBtn = e.target.closest('[data-read-id]');
  if (readBtn) {
    await postJson('/api/notifications/read', { id: readBtn.dataset.readId });
    loadState();
  }
});

$('#btn-mark-read').addEventListener('click', async () => {
  await postJson('/api/notifications/read', {});
  loadState();
});

loadState();
setInterval(loadState, 8000);
