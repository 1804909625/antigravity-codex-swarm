import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  COORDINATOR_BEE_CFG,
  getWorkerAvatar,
  normalizeAvatarStatus,
  renderAvatarBadge,
  renderQueenBeeLogo,
} from './bee-avatars.js';
import {
  buildCompactLogEntries,
  buildWorkerTurnsViewModel,
  cleanActivityLine,
  stripMarkdownInline,
} from './feed-utils.js';
import {
  formatCompactTokens,
  formatDurationMs,
  formatEffortLabel,
  normalizeLocale,
  t,
} from './i18n.js';
import { applyThemeToDocument, escapeHtml } from './shared.js';

const app = new App({ name: 'Codex Swarm', version: '2.5.1' }, {});

const TOGGLE_AUX_PANE_RESULT_SCHEMA = {
  safeParse: (data) => ({
    success: true,
    data: data && typeof data === 'object' ? data : {},
  }),
};

const state = {
  screen: 'home', // 'home' | 'settings'
  userPickedScreen: false,
  requestedTab: null,
  swarmSubView: 'overview', // 'overview' | 'feed' | 'workers' | 'graph'
  lastSwarmSubView: null,
  tasksOpen: false,
  boardFilter: 'all', // 'all' | workerName
  boardMode: 'chat', // 'chat' | 'raw'
  expandedWorked: new Set(),
  expandedThoughts: new Set(),
  expandedRawRows: new Set(),
  expandedMembers: new Set(),
  openGroups: new Set(['__visible__']),
  stopAllArmed: false,
  stopSingleArmed: null,
  reclaimPending: null, // null | 'safe' | 'dirty'
  isGlobalView: false,
  selectedPlanId: null,
  selectedGlobalPlanId: null,
  boundConversationId: null,
  boundPlanId: null,
  sawToolInput: false,
  toolInputHadPlanId: false,
  dashboard: null,
  followupDrafts: new Map(),
  sendingFollowups: new Set(),
  busy: false,
  reclaiming: false,
  codexRefreshing: false,
  autoSyncedLiveStatus: false,
  stoppingKeys: new Set(),
  pollTimer: null,
  toasts: [],
  mounted: false,
  lastPlanIdForAutoExpand: null,
};

const graphPhysics = {
  planId: null,
  seedOffset: 0.38,
  nodes: new Map(), // workerName -> { x, y, dragged }
  stageW: 680,
  stageH: 460,
  hoveredName: null,
};

const MAX_ACTIVE_TOASTS = 2;
const TOAST_ICONS = { success: '✓', info: '●', warn: '!', error: '✕' };
const dom = {};

function getLocale() {
  return normalizeLocale(state.dashboard?.settings?.locale);
}

function resolveFileFullPath(rawPath, baseDir = '') {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed);
  const isPosixAbs = trimmed.startsWith('/');
  if (isWinAbs || isPosixAbs || !baseDir) return trimmed;
  const cleanBase = String(baseDir).replace(/[\\/]+$/, '');
  const sep = cleanBase.includes('\\') ? '\\' : '/';
  const rel = trimmed.replace(/^(?:\.[\\/])+/, '').replace(/^[\\/]+/, '');
  return rel ? `${cleanBase}${sep}${rel}` : cleanBase;
}

function toFileUri(fullPath) {
  const trimmed = String(fullPath || '').trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  const posix = trimmed.replace(/\\/g, '/');
  const encoded = posix
    .split('/')
    .map((seg, i) => (i === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

function basenameOf(filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

async function copyTextToClipboard(text) {
  const str = String(text || '');
  if (!str) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

async function openFileInAuxPaneOrCopy(rawPath, baseDir = '') {
  const loc = getLocale();
  const fullPath = resolveFileFullPath(rawPath, baseDir);
  if (!fullPath) return;

  const isAbs =
    /^[a-zA-Z]:[\\/]/.test(fullPath) ||
    fullPath.startsWith('/') ||
    /^file:\/\//i.test(fullPath);

  if (isAbs) {
    try {
      const uri = toFileUri(fullPath);
      const res = await app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri },
        },
        TOGGLE_AUX_PANE_RESULT_SCHEMA,
      );
      if (res && !res.isError) {
        showToast(t(loc, 'toastFileOpened', { name: basenameOf(fullPath) }), 'success');
        return;
      }
    } catch {
      // Unsupported host -> fallback to clipboard copy
    }
  }

  const copied = await copyTextToClipboard(fullPath);
  if (copied) {
    showToast(t(loc, 'toastPathCopied', { path: fullPath }), 'info');
  } else {
    showToast(t(loc, 'toastCopyFailed'), 'warn');
  }
}

function dismissToast(entry) {
  if (!entry || entry.leaving) return;
  entry.leaving = true;
  if (entry.timer) clearTimeout(entry.timer);
  const idx = state.toasts.indexOf(entry);
  if (idx !== -1) state.toasts.splice(idx, 1);
  if (!entry.el || !entry.el.isConnected) return;
  entry.el.classList.add('is-leaving');
  setTimeout(() => entry.el.remove(), 200);
}

function showToast(msg, toneOrIsError = 'success') {
  if (!dom.toastLayer) return;
  const text = String(msg || '').trim();
  if (!text) return;
  const tone =
    toneOrIsError === true
      ? 'error'
      : toneOrIsError === false || !toneOrIsError
        ? 'success'
        : ['success', 'info', 'warn', 'error'].includes(toneOrIsError)
          ? toneOrIsError
          : 'success';
  const durationMs = tone === 'error' ? 3600 : 2500;

  while (state.toasts.length >= MAX_ACTIVE_TOASTS) {
    dismissToast(state.toasts[0]);
  }

  const el = document.createElement('div');
  el.className = `toast-pill tone-${tone}`;
  el.setAttribute('role', tone === 'error' || tone === 'warn' ? 'alert' : 'status');
  el.innerHTML = `<span aria-hidden="true">${TOAST_ICONS[tone] || '✓'}</span><span>${escapeHtml(text)}</span>`;

  const entry = { el, tone, text, timer: null, leaving: false };
  el.addEventListener('click', () => dismissToast(entry));
  entry.timer = setTimeout(() => dismissToast(entry), durationMs);
  state.toasts.push(entry);
  dom.toastLayer.appendChild(el);
}

function playEnter(el) {
  if (!el) return;
  el.classList.remove('motion-enter');
  void el.offsetWidth;
  el.classList.add('motion-enter');
}

function setBusy(flag) {
  state.busy = flag;
  if (!state.mounted) return;
  dom.shell.querySelectorAll('[data-busy-lock="1"]').forEach((el) => {
    el.disabled = flag || el.dataset.lockedDisabled === '1';
  });
}

function statusPalette(status) {
  if (status === 'stopping') {
    return {
      main: '#ffb829',
      text: 'var(--saffron)',
      bg: 'var(--saffron-soft)',
      border: '#ffb829',
      icon: '●',
    };
  }
  const norm = normalizeAvatarStatus(status);
  if (norm === 'running') {
    return {
      main: '#8052ff',
      text: 'var(--iris-text)',
      bg: 'var(--iris-soft)',
      border: 'transparent',
      icon: '●',
    };
  }
  if (norm === 'completed') {
    return {
      main: '#22b89a',
      text: 'var(--ok)',
      bg: 'var(--ok-soft)',
      border: '#22b89a',
      icon: '✓',
    };
  }
  if (norm === 'failed') {
    return {
      main: '#ff5c6c',
      text: 'var(--danger)',
      bg: 'var(--danger-soft)',
      border: '#ff5c6c',
      icon: '✕',
    };
  }
  if (norm === 'interrupted') {
    return {
      main: '#ffb829',
      text: 'var(--saffron)',
      bg: 'var(--saffron-soft)',
      border: '#ffb829',
      icon: '■',
    };
  }
  return {
    main: '#9a9a9a',
    text: 'var(--fg-3)',
    bg: 'var(--surface-2)',
    border: 'var(--border-2)',
    icon: '○',
  };
}

function statusLabel(status, locale) {
  const map = {
    awaiting_approval: 'statusAwaiting',
    approved: 'statusApproved',
    auto_approved: 'statusAutoApproved',
    launched: 'statusLaunched',
    cancelled: 'statusCancelled',
    revision_requested: 'statusRevisionRequested',
    pending: 'statusPending',
    running: 'statusRunning',
    stopping: 'statusStopping',
    completed: 'statusCompleted',
    waiting: 'statusWaiting',
    failed: 'statusFailed',
    interrupted: 'statusInterrupted',
  };
  return t(locale, map[status] || 'statusReady');
}

function formatShortTime(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(11, 19);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatPlanTimeShort(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function getEffectiveUsage(st) {
  if (!st) return null;
  if (st.totalUsage && (st.totalUsage.input_tokens || st.totalUsage.output_tokens)) {
    return st.totalUsage;
  }
  if (st.usage && (st.usage.input_tokens || st.usage.output_tokens)) {
    return st.usage;
  }
  return null;
}

function formatWorkerTokens(st, loc) {
  const u = getEffectiveUsage(st);
  if (!u) return '';
  return t(loc, 'workerTokens', {
    input: formatCompactTokens(u.input_tokens),
    output: formatCompactTokens(u.output_tokens),
  });
}

function getWorkerEffectiveStatus(plan, st) {
  return st?.status || (plan?.status === 'launched' ? 'pending' : plan?.status || 'pending');
}

function getWorkerOneLine(plan, w, st, loc) {
  const effStatus = getWorkerEffectiveStatus(plan, st);
  if (effStatus === 'running' || effStatus === 'stopping') {
    return cleanActivityLine(
      st?.currentActivity ||
        (effStatus === 'stopping' ? t(loc, 'statusStopping') : t(loc, 'overviewNoActivity')),
      130,
    );
  }
  const errText = st?.error || st?.lastError;
  if (effStatus === 'failed' && errText) {
    return cleanActivityLine(errText, 130);
  }
  if (st?.lastMessage) {
    return stripMarkdownInline(st.lastMessage, 130);
  }
  if (st?.currentActivity) {
    return cleanActivityLine(st.currentActivity, 130);
  }
  return stripMarkdownInline(w.task || t(loc, 'overviewNoActivity'), 130);
}

function getWorkerProgress(plan, st, loc) {
  const effStatus = getWorkerEffectiveStatus(plan, st);
  const filesCount = st?.changedFiles?.length || 0;
  const turnsCount = st?.turns?.length || 0;
  const eventsCount = st?.recentEvents?.length || 0;
  if (effStatus === 'completed' || effStatus === 'waiting') {
    return {
      pct: 100,
      label:
        filesCount > 0
          ? t(loc, 'workerFiles', { count: filesCount })
          : turnsCount > 0
            ? `${turnsCount}/${turnsCount}`
            : '100%',
    };
  }
  if (effStatus === 'running') {
    const pct = Math.min(88, Math.max(22, 18 + eventsCount * 5));
    return {
      pct,
      label: filesCount > 0 ? t(loc, 'workerFiles', { count: filesCount }) : `${pct}%`,
    };
  }
  if (effStatus === 'stopping') {
    const pct = Math.min(88, Math.max(22, 18 + eventsCount * 5));
    return {
      pct,
      label: t(loc, 'statusStopping'),
    };
  }
  if (effStatus === 'failed') return { pct: 45, label: '✕' };
  if (effStatus === 'cancelled' || effStatus === 'interrupted') return { pct: 35, label: '■' };
  return { pct: 8, label: '0%' };
}

function collectPlanMetrics(plan, workerStates) {
  const workers = Array.isArray(plan?.workers) ? plan.workers : [];
  let completed = 0;
  let running = 0;
  let stopping = 0;
  let failed = 0;
  let interrupted = 0;
  let totalIn = 0;
  let totalOut = 0;
  let maxDuration = 0;
  let maxUpdatedMs = 0;

  for (const w of workers) {
    const st = workerStates.find((x) => x.workerName === w.name);
    const effStatus = getWorkerEffectiveStatus(plan, st);
    const norm = normalizeAvatarStatus(effStatus);
    if (norm === 'completed') completed++;
    else if (effStatus === 'stopping') {
      running++;
      stopping++;
    } else if (norm === 'running') running++;
    else if (norm === 'failed') failed++;
    else if (norm === 'interrupted') interrupted++;

    const u = getEffectiveUsage(st);
    if (u) {
      totalIn += Number(u.input_tokens || 0);
      totalOut += Number(u.output_tokens || 0);
    }
    if (st?.lastDurationMs && st.lastDurationMs > maxDuration) {
      maxDuration = st.lastDurationMs;
    }
    const updMs = Date.parse(st?.updatedAt || '');
    if (Number.isFinite(updMs) && updMs > maxUpdatedMs) {
      maxUpdatedMs = updMs;
    }
  }

  const startMs = Date.parse(plan?.launchedAt || plan?.createdAt || '');
  let elapsedMs = maxDuration;
  if (running > 0 && Number.isFinite(startMs)) {
    elapsedMs = Math.max(maxDuration, Date.now() - startMs);
  } else if (Number.isFinite(startMs) && maxUpdatedMs > startMs) {
    elapsedMs = maxUpdatedMs - startMs;
  }

  return {
    total: workers.length,
    completed,
    running,
    stopping,
    failed,
    interrupted,
    totalIn,
    totalOut,
    elapsedMs,
  };
}

function findCatalogModelBySlug(slug) {
  const all = state.dashboard?.catalog?.allModels || [];
  return all.find((m) => m.slug === slug) || null;
}

function getEffectiveAgentAllowedSet() {
  const allModels = state.dashboard?.catalog?.allModels || [];
  const allGroups = state.dashboard?.catalog?.groups || [];
  const visibleModels = allGroups.find((g) => !g.hidden)?.models || [];
  const allSlugSet = new Set(allModels.map((m) => m.slug));
  const saved = Array.isArray(state.dashboard?.settings?.agentAllowedModels)
    ? state.dashboard.settings.agentAllowedModels.filter((x) => allSlugSet.has(x))
    : [];

  let slugs;
  if (saved.length > 0) {
    const savedSet = new Set(saved);
    slugs = allModels.map((m) => m.slug).filter((x) => savedSet.has(x));
  } else {
    slugs = (visibleModels.length ? visibleModels : allModels).map((m) => m.slug);
  }
  return { slugs, set: new Set(slugs), visibleCount: visibleModels.length };
}

function syncTabIndicator() {
  if (!state.mounted || state.screen !== 'home') return;
  const rail = dom.homeTabRail;
  const ind = dom.homeTabIndicator;
  const activeBtn = rail?.querySelector(`.home-tab[data-subview="${state.swarmSubView}"]`);
  if (!rail || !ind || !activeBtn) return;
  ind.style.width = `${activeBtn.offsetWidth}px`;
  ind.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
}

function setScreen(nextScreen) {
  if (!state.mounted) {
    state.screen = nextScreen;
    return;
  }
  const changed = state.screen !== nextScreen;
  state.screen = nextScreen;
  dom.screenHome.hidden = nextScreen !== 'home';
  dom.screenSettings.hidden = nextScreen !== 'settings';
  if (changed) {
    playEnter(nextScreen === 'home' ? dom.screenHome : dom.screenSettings);
  }
  if (nextScreen === 'home') {
    requestAnimationFrame(() => {
      syncTabIndicator();
      if (state.swarmSubView === 'graph') patchGraphSubView(false);
    });
  } else {
    patchSettingsView(false);
  }
}

function setSubView(nextView) {
  const changed = state.swarmSubView !== nextView;
  state.swarmSubView = nextView;
  state.lastSwarmSubView = nextView;

  dom.homeTabRail.querySelectorAll('.home-tab').forEach((btn) => {
    const active = btn.dataset.subview === nextView;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  dom.paneOverview.hidden = nextView !== 'overview';
  dom.paneFeed.hidden = nextView !== 'feed';
  dom.paneMembers.hidden = nextView !== 'workers';
  dom.paneGraph.hidden = nextView !== 'graph';

  if (changed) {
    const activePane =
      nextView === 'overview'
        ? dom.paneOverview
        : nextView === 'feed'
          ? dom.paneFeed
          : nextView === 'workers'
            ? dom.paneMembers
            : dom.paneGraph;
    playEnter(activePane);
  }

  if (nextView === 'graph') {
    requestAnimationFrame(() => patchGraphSubView(false));
  }
  requestAnimationFrame(syncTabIndicator);
}

function jumpToWorkerChat(workerName) {
  if (!workerName) return;
  state.boardFilter = workerName;
  state.stopSingleArmed = null;
  if (state.screen !== 'home') setScreen('home');
  setSubView('feed');
  patchFeedSubView(true);
}

// =========================================================================
// MOUNT SHELL ONCE
// =========================================================================
function mountShellOnce() {
  if (state.mounted) return;
  const root = document.getElementById('app');
  if (!root) return;

  root.innerHTML = `
    <div id="toast-layer" class="toast-layer" aria-live="polite" aria-atomic="true"></div>
    <div class="shell" id="shell">

      <!-- =============================================================
           SCREEN A: HOME = 100% SUBAGENT MONITOR
           ============================================================= -->
      <div id="screen-home" class="screen-stack">
        <header class="home-header">
          <div class="home-header-row">
            <div class="home-brand-area">
              ${renderQueenBeeLogo(26)}
              <h1 class="home-title" id="home-title">Codex Swarm</h1>
            </div>
            <div class="home-actions">
              <div id="stop-all-area"></div>
              <span id="home-run-badge" class="run-status-badge">
                <span class="run-status-dot"></span>
                <span id="home-run-badge-text"></span>
              </span>
              <span class="v-divider"></span>
              <button id="btn-refresh" type="button" class="dala-ghost-pill dala-trans refresh-pill-btn" aria-label="Refresh">↻</button>
              <button id="home-quota-pill" type="button" class="home-quota-pill dala-trans" hidden>
                <span class="quota-pill-dot"></span>
                <span id="home-quota-text"></span>
              </button>
              <button id="btn-open-settings" type="button" class="dala-ghost-pill dala-trans settings-entry-btn">
                <span aria-hidden="true">⚙</span>
                <span id="lbl-settings-btn"></span>
                <span id="settings-dirty-dot" class="settings-dirty-dot" hidden></span>
              </button>
            </div>
          </div>

          <div id="global-picker-bar" class="global-picker-bar" hidden>
            <span class="tiny" id="lbl-global-picker" style="white-space:nowrap;"></span>
            <select id="global-plan-select" class="global-picker-select"></select>
            <span class="tiny mono" id="global-picker-count" style="white-space:nowrap;"></span>
          </div>

          <div id="home-tab-bar" class="tab-rail-bar">
            <nav id="home-tab-rail" class="tab-rail" role="tablist">
              <button type="button" class="home-tab dala-trans active" data-subview="overview" role="tab" aria-selected="true">
                <span id="lbl-tab-overview"></span>
              </button>
              <button type="button" class="home-tab dala-trans" data-subview="feed" role="tab" aria-selected="false">
                <span id="lbl-tab-feed"></span>
                <span class="home-tab-count" id="cnt-tab-feed">0</span>
              </button>
              <button type="button" class="home-tab dala-trans" data-subview="workers" role="tab" aria-selected="false">
                <span id="lbl-tab-workers"></span>
                <span class="home-tab-count" id="cnt-tab-workers">0</span>
              </button>
              <button type="button" class="home-tab dala-trans" data-subview="graph" role="tab" aria-selected="false">
                <span id="lbl-tab-graph"></span>
              </button>
              <span id="home-tab-indicator" class="tab-indicator"></span>
            </nav>
            <span id="home-policy-hint" class="home-policy-hint"></span>
          </div>
        </header>

        <!-- Home Empty State -->
        <section id="home-empty" class="dala-surface monitor-empty-card" hidden>
          ${renderAvatarBadge(COORDINATOR_BEE_CFG, 54, 'coordinator')}
          <div class="monitor-empty-title" id="home-empty-title"></div>
          <div class="monitor-empty-hint" id="home-empty-hint"></div>
          <button type="button" id="btn-empty-settings" class="dala-pill-cta dala-trans" style="padding:7px 16px;margin-top:4px;"></button>
        </section>

        <!-- Active Plan Content -->
        <div id="home-board" hidden>
          <!-- TAB 1: OVERVIEW -->
          <section id="pane-overview" class="pane-stack">
            <div class="dala-surface goal-card">
              <div class="eyebrow" id="lbl-goal-eyebrow"></div>
              <div class="goal-title" id="overview-goal-text"></div>
              <div class="goal-meta" id="overview-goal-meta"></div>
            </div>

            <div class="dala-surface progress-card">
              <button type="button" id="btn-toggle-tasks" class="progress-summary-btn dala-trans">
                <div class="progress-left">
                  <span class="progress-check-badge" id="overview-check-badge">✓</span>
                  <span class="truncate" id="overview-summary-line" style="font-size:12.5px;"></span>
                </div>
                <div class="progress-right">
                  <span class="mono" id="overview-summary-stats"></span>
                  <span id="tasks-caret" class="caret-rot">›</span>
                </div>
              </button>
              <div id="tasks-acc" class="acc-wrap">
                <div class="acc-inner">
                  <div id="tasks-checklist" class="tasks-checklist"></div>
                </div>
              </div>
            </div>

            <div class="section-block">
              <div class="section-eyebrow" id="lbl-overview-threads"></div>
              <div id="overview-threads" class="threads-list"></div>
            </div>

            <div class="section-block">
              <div class="section-eyebrow" id="lbl-overview-team"></div>
              <div id="overview-team" class="team-grid"></div>
            </div>
          </section>

          <!-- TAB 2: LIVE FEED / NATIVE CONVERSATION WINDOW -->
          <section id="pane-feed" class="pane-stack" hidden>
            <div class="board-toolbar">
              <div id="board-filters" class="board-filters"></div>
              <div class="mode-switch">
                <button type="button" id="btn-mode-chat" class="mode-switch-btn dala-trans active"></button>
                <button type="button" id="btn-mode-raw" class="mode-switch-btn dala-trans"></button>
              </div>
            </div>

            <div class="dala-surface board-window">
              <div id="board-window-header" class="board-window-header"></div>
              <div id="board-stream" class="board-stream"></div>
              <div id="board-footer" class="board-footer"></div>
            </div>
          </section>

          <!-- TAB 3: MEMBERS -->
          <section id="pane-members" class="members-list" hidden></section>

          <!-- TAB 4: ORGANIC BEE-AVATAR CONSTELLATION GRAPH -->
          <section id="pane-graph" class="dala-surface graph-panel" hidden>
            <div class="graph-header">
              <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                <span style="color:var(--fg);font-weight:500;" id="lbl-graph-title"></span>
                <span id="lbl-graph-legend"></span>
              </div>
              <div style="display:flex;align-items:center;gap:10px;">
                <button type="button" id="btn-graph-relayout" class="dala-ghost-pill dala-trans" style="padding:3px 10px;font-size:11.5px;"></button>
                <span style="color:var(--saffron);" id="lbl-graph-hover-hint"></span>
              </div>
            </div>
            <div id="graph-stage" class="hive-stage graph-bg"></div>
          </section>
        </div>
      </div>

      <!-- =============================================================
           SCREEN B: DEDICATED SETTINGS VIEW (3 Clean Cards, Zero Avatar Clutter)
           ============================================================= -->
      <div id="screen-settings" class="screen-stack" hidden>
        <header class="settings-header">
          <div class="settings-header-left">
            <button type="button" id="btn-back-home" class="dala-ghost-pill dala-trans settings-back-btn">
              <span>←</span>
              <span id="lbl-back-home"></span>
            </button>
            <div>
              <h2 class="settings-title" id="lbl-settings-title"></h2>
              <div class="settings-sub" id="lbl-settings-sub"></div>
            </div>
          </div>
          <button type="button" id="btn-locale" class="dala-ghost-pill dala-trans" style="padding:5px 12px;" data-busy-lock="1"></button>
        </header>

        <!-- Card 1 (Top): Codex Device & Quota Status -->
        <section id="card-codex-status" class="dala-surface settings-card codex-status-card">
          <div class="codex-card-head">
            <div class="codex-head-left">
              <div class="eyebrow" id="lbl-codex-card-title"></div>
              <span class="codex-source-badge" id="codex-source-badge"></span>
            </div>
            <button type="button" id="btn-refresh-codex" class="dala-ghost-pill dala-trans" style="padding:4px 12px;font-size:11.5px;"></button>
          </div>
          <div id="codex-account-bar" class="codex-account-bar"></div>
          <div id="codex-quota-grid" class="quota-windows-grid"></div>
          <div id="codex-alerts-stack" class="codex-alerts-stack" hidden></div>
          <div id="codex-device-pills" class="codex-device-pills"></div>
        </section>

        <!-- Card 2: Launch Approval -->
        <section class="dala-surface settings-card">
          <div class="settings-card-row">
            <div>
              <div class="eyebrow" id="lbl-approval-mode"></div>
              <div class="settings-card-desc" id="lbl-approval-desc"></div>
            </div>
            <div class="pill-seg" role="radiogroup">
              <button type="button" class="pill-seg-btn dala-trans" data-approval="confirm" data-busy-lock="1" id="btn-approval-confirm"></button>
              <button type="button" class="pill-seg-btn dala-trans" data-approval="auto" data-busy-lock="1" id="btn-approval-auto"></button>
            </div>
          </div>
        </section>

        <!-- Card 2: Coupled Model Strategy & Model List -->
        <section class="dala-surface models-card">
          <div class="models-card-head">
            <div>
              <div class="eyebrow" id="lbl-strategy-models"></div>
              <div class="settings-card-desc" id="lbl-strategy-models-desc"></div>
            </div>
            <div class="pill-seg" role="radiogroup">
              <button type="button" class="pill-seg-btn dala-trans" data-selection="global_fixed" data-busy-lock="1" id="btn-selection-global"></button>
              <button type="button" class="pill-seg-btn dala-trans" data-selection="agent_auto" data-busy-lock="1" id="btn-selection-agent"></button>
            </div>
          </div>

          <div id="models-body-wrap" class="models-card-body">
            <div id="models-empty" class="tiny" style="text-align:center;padding:18px;" hidden></div>
            <div id="models-surface" hidden style="display:flex;flex-direction:column;gap:12px;">
              <div class="models-toolbar">
                <div>
                  <div class="models-section-title" id="models-section-title"></div>
                  <div class="models-section-hint" id="models-section-hint"></div>
                </div>
                <button type="button" id="btn-select-all-visible" class="dala-ghost-pill dala-trans" style="padding:4px 12px;" data-busy-lock="1"></button>
              </div>
              <div id="models-groups-list" class="models-scroll-list"></div>
            </div>
          </div>
        </section>

        <!-- Card 3: History & Reclaim -->
        <section class="dala-surface settings-card reclaim-stack">
          <div class="settings-card-row">
            <div>
              <div class="eyebrow" id="lbl-reclaim-title"></div>
              <div class="settings-card-desc" id="lbl-reclaim-desc"></div>
            </div>
            <span class="tiny mono" id="rc-last"></span>
          </div>

          <div class="reclaim-stats-row">
            <span class="reclaim-stat-pill" id="rc-sess"></span>
            <span class="reclaim-stat-pill" id="rc-wt"></span>
            <span class="reclaim-stat-pill is-dirty" id="rc-dirty" hidden></span>
          </div>

          <div class="reclaim-grid">
            <div class="reclaim-control-row">
              <span id="lbl-rc-auto"></span>
              <div class="pill-seg" role="radiogroup">
                <button type="button" class="pill-seg-btn dala-trans" data-reclaim-auto="on" data-busy-lock="1" id="btn-rc-auto-on"></button>
                <button type="button" class="pill-seg-btn dala-trans" data-reclaim-auto="off" data-busy-lock="1" id="btn-rc-auto-off"></button>
              </div>
            </div>
            <div class="reclaim-control-row">
              <span id="lbl-rc-ttl"></span>
              <div class="pill-seg" role="radiogroup">
                <button type="button" class="pill-seg-btn dala-trans" data-reclaim-ttl="1" data-busy-lock="1" id="btn-rc-ttl-1"></button>
                <button type="button" class="pill-seg-btn dala-trans" data-reclaim-ttl="4" data-busy-lock="1" id="btn-rc-ttl-4"></button>
                <button type="button" class="pill-seg-btn dala-trans" data-reclaim-ttl="24" data-busy-lock="1" id="btn-rc-ttl-24"></button>
                <button type="button" class="pill-seg-btn dala-trans" data-reclaim-ttl="168" data-busy-lock="1" id="btn-rc-ttl-168"></button>
              </div>
            </div>
          </div>

          <div class="reclaim-check-row dala-trans" id="row-rc-skip-dirty" role="checkbox" tabindex="0" aria-checked="true">
            <div>
              <div style="font-size:12px;color:var(--fg);" id="lbl-rc-skip-dirty"></div>
              <div class="tiny" id="hint-rc-skip-dirty"></div>
            </div>
            <span class="check-badge checked" id="badge-rc-skip-dirty" aria-hidden="true">✓</span>
          </div>

          <div class="reclaim-actions-section">
            <div class="reclaim-btn-row">
              <button type="button" id="rc-btn-safe" class="dala-pill-cta dala-trans" style="padding:7px 16px;"></button>
              <button type="button" id="rc-btn-dirty" class="dala-warn-pill dala-trans" hidden></button>
            </div>
            <div id="rc-confirm-acc" class="acc-wrap">
              <div class="acc-inner">
                <div id="rc-confirm-box" class="reclaim-confirm-box"></div>
              </div>
            </div>
          </div>
        </section>
      </div>

    </div>
  `;

  // Cache DOM refs
  dom.shell = document.getElementById('shell');
  dom.toastLayer = document.getElementById('toast-layer');
  dom.screenHome = document.getElementById('screen-home');
  dom.screenSettings = document.getElementById('screen-settings');

  dom.homeTitle = document.getElementById('home-title');
  dom.stopAllArea = document.getElementById('stop-all-area');
  dom.homeRunBadge = document.getElementById('home-run-badge');
  dom.homeRunBadgeText = document.getElementById('home-run-badge-text');
  dom.btnRefresh = document.getElementById('btn-refresh');
  dom.homeQuotaPill = document.getElementById('home-quota-pill');
  dom.homeQuotaText = document.getElementById('home-quota-text');
  dom.btnOpenSettings = document.getElementById('btn-open-settings');
  dom.lblSettingsBtn = document.getElementById('lbl-settings-btn');
  dom.settingsDirtyDot = document.getElementById('settings-dirty-dot');

  dom.globalPickerBar = document.getElementById('global-picker-bar');
  dom.lblGlobalPicker = document.getElementById('lbl-global-picker');
  dom.globalPlanSelect = document.getElementById('global-plan-select');
  dom.globalPickerCount = document.getElementById('global-picker-count');

  dom.homeTabBar = document.getElementById('home-tab-bar');
  dom.homeTabRail = document.getElementById('home-tab-rail');
  dom.homeTabIndicator = document.getElementById('home-tab-indicator');
  dom.homePolicyHint = document.getElementById('home-policy-hint');
  dom.lblTabOverview = document.getElementById('lbl-tab-overview');
  dom.lblTabFeed = document.getElementById('lbl-tab-feed');
  dom.cntTabFeed = document.getElementById('cnt-tab-feed');
  dom.lblTabWorkers = document.getElementById('lbl-tab-workers');
  dom.cntTabWorkers = document.getElementById('cnt-tab-workers');
  dom.lblTabGraph = document.getElementById('lbl-tab-graph');

  dom.homeEmpty = document.getElementById('home-empty');
  dom.homeEmptyTitle = document.getElementById('home-empty-title');
  dom.homeEmptyHint = document.getElementById('home-empty-hint');
  dom.btnEmptySettings = document.getElementById('btn-empty-settings');
  dom.homeBoard = document.getElementById('home-board');

  dom.paneOverview = document.getElementById('pane-overview');
  dom.lblGoalEyebrow = document.getElementById('lbl-goal-eyebrow');
  dom.overviewGoalText = document.getElementById('overview-goal-text');
  dom.overviewGoalMeta = document.getElementById('overview-goal-meta');
  dom.btnToggleTasks = document.getElementById('btn-toggle-tasks');
  dom.overviewCheckBadge = document.getElementById('overview-check-badge');
  dom.overviewSummaryLine = document.getElementById('overview-summary-line');
  dom.overviewSummaryStats = document.getElementById('overview-summary-stats');
  dom.tasksCaret = document.getElementById('tasks-caret');
  dom.tasksAcc = document.getElementById('tasks-acc');
  dom.tasksChecklist = document.getElementById('tasks-checklist');
  dom.lblOverviewThreads = document.getElementById('lbl-overview-threads');
  dom.overviewThreads = document.getElementById('overview-threads');
  dom.lblOverviewTeam = document.getElementById('lbl-overview-team');
  dom.overviewTeam = document.getElementById('overview-team');

  dom.paneFeed = document.getElementById('pane-feed');
  dom.boardFilters = document.getElementById('board-filters');
  dom.btnModeChat = document.getElementById('btn-mode-chat');
  dom.btnModeRaw = document.getElementById('btn-mode-raw');
  dom.boardWindowHeader = document.getElementById('board-window-header');
  dom.boardStream = document.getElementById('board-stream');
  dom.boardFooter = document.getElementById('board-footer');

  dom.paneMembers = document.getElementById('pane-members');

  dom.paneGraph = document.getElementById('pane-graph');
  dom.lblGraphTitle = document.getElementById('lbl-graph-title');
  dom.lblGraphLegend = document.getElementById('lbl-graph-legend');
  dom.btnGraphRelayout = document.getElementById('btn-graph-relayout');
  dom.lblGraphHoverHint = document.getElementById('lbl-graph-hover-hint');
  dom.graphStage = document.getElementById('graph-stage');

  // Settings refs
  dom.btnBackHome = document.getElementById('btn-back-home');
  dom.lblBackHome = document.getElementById('lbl-back-home');
  dom.lblSettingsTitle = document.getElementById('lbl-settings-title');
  dom.lblSettingsSub = document.getElementById('lbl-settings-sub');
  dom.btnLocale = document.getElementById('btn-locale');
  dom.cardCodexStatus = document.getElementById('card-codex-status');
  dom.lblCodexCardTitle = document.getElementById('lbl-codex-card-title');
  dom.codexSourceBadge = document.getElementById('codex-source-badge');
  dom.btnRefreshCodex = document.getElementById('btn-refresh-codex');
  dom.codexAccountBar = document.getElementById('codex-account-bar');
  dom.codexQuotaGrid = document.getElementById('codex-quota-grid');
  dom.codexAlertsStack = document.getElementById('codex-alerts-stack');
  dom.codexDevicePills = document.getElementById('codex-device-pills');
  dom.lblApprovalMode = document.getElementById('lbl-approval-mode');
  dom.lblApprovalDesc = document.getElementById('lbl-approval-desc');
  dom.btnApprovalConfirm = document.getElementById('btn-approval-confirm');
  dom.btnApprovalAuto = document.getElementById('btn-approval-auto');
  dom.lblStrategyModels = document.getElementById('lbl-strategy-models');
  dom.lblStrategyModelsDesc = document.getElementById('lbl-strategy-models-desc');
  dom.btnSelectionGlobal = document.getElementById('btn-selection-global');
  dom.btnSelectionAgent = document.getElementById('btn-selection-agent');
  dom.modelsBodyWrap = document.getElementById('models-body-wrap');
  dom.modelsEmpty = document.getElementById('models-empty');
  dom.modelsSurface = document.getElementById('models-surface');
  dom.modelsSectionTitle = document.getElementById('models-section-title');
  dom.modelsSectionHint = document.getElementById('models-section-hint');
  dom.btnSelectAllVisible = document.getElementById('btn-select-all-visible');
  dom.modelsGroupsList = document.getElementById('models-groups-list');

  dom.lblReclaimTitle = document.getElementById('lbl-reclaim-title');
  dom.lblReclaimDesc = document.getElementById('lbl-reclaim-desc');
  dom.rcLast = document.getElementById('rc-last');
  dom.rcSess = document.getElementById('rc-sess');
  dom.rcWt = document.getElementById('rc-wt');
  dom.rcDirty = document.getElementById('rc-dirty');
  dom.lblRcAuto = document.getElementById('lbl-rc-auto');
  dom.btnRcAutoOn = document.getElementById('btn-rc-auto-on');
  dom.btnRcAutoOff = document.getElementById('btn-rc-auto-off');
  dom.lblRcTtl = document.getElementById('lbl-rc-ttl');
  dom.btnRcTtl1 = document.getElementById('btn-rc-ttl-1');
  dom.btnRcTtl4 = document.getElementById('btn-rc-ttl-4');
  dom.btnRcTtl24 = document.getElementById('btn-rc-ttl-24');
  dom.btnRcTtl168 = document.getElementById('btn-rc-ttl-168');
  dom.rowRcSkipDirty = document.getElementById('row-rc-skip-dirty');
  dom.lblRcSkipDirty = document.getElementById('lbl-rc-skip-dirty');
  dom.hintRcSkipDirty = document.getElementById('hint-rc-skip-dirty');
  dom.badgeRcSkipDirty = document.getElementById('badge-rc-skip-dirty');
  dom.rcBtnSafe = document.getElementById('rc-btn-safe');
  dom.rcBtnDirty = document.getElementById('rc-btn-dirty');
  dom.rcConfirmAcc = document.getElementById('rc-confirm-acc');
  dom.rcConfirmBox = document.getElementById('rc-confirm-box');

  bindEventsOnce();
  state.mounted = true;
  patchStaticI18n();
  setSubView('overview');
  setScreen(state.screen);
}

function bindEventsOnce() {
  dom.btnOpenSettings.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('settings');
  });
  dom.homeQuotaPill.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('settings');
    if (dom.cardCodexStatus) {
      dom.cardCodexStatus.classList.add('is-highlighted');
      dom.cardCodexStatus.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      setTimeout(() => dom.cardCodexStatus?.classList.remove('is-highlighted'), 1200);
    }
  });
  dom.btnRefreshCodex.addEventListener('click', () => {
    refreshCodexStatusAction(true);
  });
  dom.btnEmptySettings.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('settings');
  });
  dom.btnBackHome.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('home');
  });

  dom.btnRefresh.addEventListener('click', () => {
    dom.btnRefresh.classList.remove('is-spinning');
    void dom.btnRefresh.offsetWidth;
    dom.btnRefresh.classList.add('is-spinning');
    loadState(false);
    refreshCodexStatusAction(false);
  });

  dom.btnLocale.addEventListener('click', () => {
    const nextLocale = getLocale() === 'en' ? 'zh-CN' : 'en';
    saveSettingsPatch({ locale: nextLocale }, () => t(nextLocale, 'toastLocaleSaved'));
  });

  // Tab rail clicks
  dom.homeTabRail.querySelectorAll('.home-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      setSubView(btn.dataset.subview);
      patchMonitorViews();
    });
  });

  // Global plan selector
  dom.globalPlanSelect.addEventListener('change', () => {
    const picked = dom.globalPlanSelect.value;
    if (!picked || picked === (state.selectedPlanId || state.selectedGlobalPlanId)) return;
    state.selectedPlanId = picked;
    state.selectedGlobalPlanId = picked;
    state.boardFilter = 'all';
    state.stopAllArmed = false;
    state.stopSingleArmed = null;
    state.expandedMembers.clear();
    loadState(false);
  });

  // Overview progress summary accordion toggle
  dom.btnToggleTasks.addEventListener('click', () => {
    state.tasksOpen = !state.tasksOpen;
    dom.tasksAcc.classList.toggle('is-open', state.tasksOpen);
    dom.tasksCaret.classList.toggle('is-open', state.tasksOpen);
  });

  // Delegated jump-to-chat clicks in Overview
  dom.paneOverview.addEventListener('click', (e) => {
    const target = e.target.closest('[data-jump-worker]');
    if (target?.dataset?.jumpWorker) {
      jumpToWorkerChat(target.dataset.jumpWorker);
    }
  });

  // Feed mode toggle
  dom.btnModeChat.addEventListener('click', () => {
    if (state.boardMode === 'chat') return;
    state.boardMode = 'chat';
    patchFeedSubView(true);
  });
  dom.btnModeRaw.addEventListener('click', () => {
    if (state.boardMode === 'raw') return;
    state.boardMode = 'raw';
    patchFeedSubView(true);
  });

  // Feed filter pills
  dom.boardFilters.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-bf]');
    if (!btn) return;
    const next = btn.dataset.bf || 'all';
    if (next === state.boardFilter) return;
    state.boardFilter = next;
    state.stopSingleArmed = null;
    patchFeedSubView(true);
  });

  // Feed stream delegated clicks (accordions, open single, open file, expand raw row)
  dom.boardStream.addEventListener('click', (e) => {
    const workedBtn = e.target.closest('button[data-toggle-worked]');
    if (workedBtn) {
      const id = workedBtn.dataset.toggleWorked;
      if (state.expandedWorked.has(id)) state.expandedWorked.delete(id);
      else state.expandedWorked.add(id);
      patchFeedStreamOnly(false);
      return;
    }
    const thoughtBtn = e.target.closest('button[data-toggle-thought]');
    if (thoughtBtn) {
      const id = thoughtBtn.dataset.toggleThought;
      if (state.expandedThoughts.has(id)) state.expandedThoughts.delete(id);
      else state.expandedThoughts.add(id);
      patchFeedStreamOnly(false);
      return;
    }
    const openSingleBtn = e.target.closest('button[data-open-single]');
    if (openSingleBtn) {
      jumpToWorkerChat(openSingleBtn.dataset.openSingle);
      return;
    }
    const fileBtn = e.target.closest('button[data-open-file]');
    if (fileBtn) {
      openFileInAuxPaneOrCopy(fileBtn.dataset.openFile, fileBtn.dataset.baseDir);
      return;
    }
    const rawRow = e.target.closest('.raw-log-row[data-raw-key]');
    if (rawRow) {
      const k = rawRow.dataset.rawKey;
      if (state.expandedRawRows.has(k)) state.expandedRawRows.delete(k);
      else state.expandedRawRows.add(k);
      rawRow.classList.toggle('is-expanded', state.expandedRawRows.has(k));
    }
  });

  // Members delegated clicks
  dom.paneMembers.addEventListener('click', (e) => {
    const winBtn = e.target.closest('button[data-open-win]');
    if (winBtn) {
      e.stopPropagation();
      jumpToWorkerChat(winBtn.dataset.openWin);
      return;
    }
    const fileBtn = e.target.closest('button[data-open-file]');
    if (fileBtn) {
      e.stopPropagation();
      openFileInAuxPaneOrCopy(fileBtn.dataset.openFile, fileBtn.dataset.baseDir);
      return;
    }
    const head = e.target.closest('[data-toggle-member]');
    if (head) {
      const name = head.dataset.toggleMember;
      if (state.expandedMembers.has(name)) state.expandedMembers.delete(name);
      else state.expandedMembers.add(name);
      patchMembersSubView();
    }
  });

  // Graph relayout button
  dom.btnGraphRelayout.addEventListener('click', () => {
    patchGraphSubView(true);
    showToast(t(getLocale(), 'graphRelayoutToast'), 'info');
  });

  // Settings: Approval mode
  dom.screenSettings.querySelectorAll('[data-approval]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.approval;
      saveSettingsPatch({ defaultApprovalMode: mode }, (loc) =>
        t(loc, mode === 'confirm' ? 'toastApprovalConfirm' : 'toastApprovalAuto'),
      );
    });
  });

  // Settings: Selection strategy (coupled to models list)
  dom.screenSettings.querySelectorAll('[data-selection]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.selection;
      saveSettingsPatch(
        { modelSelectionMode: mode },
        (loc) => t(loc, mode === 'global_fixed' ? 'toastSelectionGlobal' : 'toastSelectionAgent'),
        true,
      );
    });
  });

  // Settings: Select all standard models
  dom.btnSelectAllVisible.addEventListener('click', () => {
    if (state.busy || !state.dashboard) return;
    const allGroups = state.dashboard.catalog?.groups || [];
    const visibleGroup = allGroups.find((g) => !g.hidden);
    const visibleSlugs = (visibleGroup?.models || []).map((m) => m.slug);
    if (!visibleSlugs.length) return;
    saveSettingsPatch({ agentAllowedModels: visibleSlugs }, (loc) =>
      t(loc, 'toastAgentAllVisible', { count: visibleSlugs.length }),
    );
  });

  // Settings: Models list interactions
  const activateModelRow = (row) => {
    if (!row || state.busy || !state.dashboard) return;
    const slug = row.dataset.modelSlug;
    if (!slug) return;
    const s = state.dashboard.settings || {};
    const selectionMode = s.modelSelectionMode === 'agent_auto' ? 'agent_auto' : 'global_fixed';

    if (selectionMode === 'global_fixed') {
      const m = findCatalogModelBySlug(slug);
      if (!m) return;
      const currentEff = s.defaultCodexEffort || 'high';
      const pickEff =
        currentEff === 'auto'
          ? 'auto'
          : m.supportedEfforts.includes(currentEff)
            ? currentEff
            : m.supportedEfforts.includes('high')
              ? 'high'
              : m.defaultReasoningLevel || m.supportedEfforts[0] || 'high';
      saveSettingsPatch({ defaultCodexModel: slug, defaultCodexEffort: pickEff }, (loc) =>
        t(loc, 'toastDefaultSaved', { model: slug, effort: formatEffortLabel(loc, pickEff) }),
      );
      return;
    }

    const { slugs: currentSlugs } = getEffectiveAgentAllowedSet();
    const currentSet = new Set(currentSlugs);
    if (currentSet.has(slug)) {
      if (currentSlugs.length <= 1) {
        showToast(t(getLocale(), 'toastAgentMinOne'), 'warn');
        return;
      }
      const nextSlugs = currentSlugs.filter((x) => x !== slug);
      saveSettingsPatch({ agentAllowedModels: nextSlugs }, (loc) =>
        t(loc, 'toastAgentPoolSaved', { count: nextSlugs.length }),
      );
    } else {
      const allModels = state.dashboard.catalog?.allModels || [];
      const nextSet = new Set([...currentSlugs, slug]);
      const orderedNext = allModels.map((m) => m.slug).filter((x) => nextSet.has(x));
      if (!orderedNext.includes(slug)) orderedNext.push(slug);
      saveSettingsPatch({ agentAllowedModels: orderedNext }, (loc) =>
        t(loc, 'toastAgentPoolSaved', { count: orderedNext.length }),
      );
    }
  };

  dom.modelsGroupsList.addEventListener('click', (e) => {
    const groupHead = e.target.closest('button.group-acc-head');
    if (groupHead) {
      const groupEl = groupHead.closest('.group-acc');
      const gKey = groupEl?.dataset?.groupKey;
      if (gKey) {
        if (state.openGroups.has(gKey)) state.openGroups.delete(gKey);
        else state.openGroups.add(gKey);
        const isOpen = state.openGroups.has(gKey);
        groupEl.classList.toggle('is-open', isOpen);
        groupHead.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        const wrap = groupEl.querySelector('.collapse-wrap');
        if (wrap) {
          wrap.classList.toggle('is-open', isOpen);
          wrap.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
        }
      }
      return;
    }
    if (state.busy) return;
    const effBtn = e.target.closest('button[data-action="pick-effort"]');
    if (effBtn && !effBtn.disabled && !effBtn.classList.contains('is-readonly')) {
      e.stopPropagation();
      const slug = effBtn.dataset.slug;
      const effort = effBtn.dataset.effort;
      const s = state.dashboard?.settings || {};
      const isAgent = s.modelSelectionMode === 'agent_auto';
      if (isAgent) {
        const entry = findCatalogModelBySlug(slug);
        saveSettingsPatch({ agentModelEfforts: { [slug]: effort } }, (loc) =>
          t(loc, 'toastAgentEffortSaved', {
            model: entry?.displayName || slug,
            effort: formatEffortLabel(loc, effort),
          }),
        );
      } else {
        saveSettingsPatch({ defaultCodexModel: slug, defaultCodexEffort: effort }, (loc) =>
          t(loc, 'toastDefaultSaved', { model: slug, effort: formatEffortLabel(loc, effort) }),
        );
      }
      return;
    }
    const row = e.target.closest('.model-row');
    if (row) activateModelRow(row);
  });

  dom.modelsGroupsList.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button[data-action="pick-effort"]')) return;
    const row = e.target.closest('.model-row');
    if (row && e.target === row) {
      e.preventDefault();
      activateModelRow(row);
    }
  });

  // Settings: Reclaim controls
  dom.screenSettings.querySelectorAll('[data-reclaim-auto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const enabled = btn.dataset.reclaimAuto === 'on';
      saveSettingsPatch({ autoReclaimEnabled: enabled }, (loc) =>
        t(loc, enabled ? 'toastReclaimAutoOn' : 'toastReclaimAutoOff'),
      );
    });
  });

  dom.screenSettings.querySelectorAll('[data-reclaim-ttl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ttl = Number(btn.dataset.reclaimTtl);
      const ttlKey =
        ttl === 1
          ? 'reclaimTtl1h'
          : ttl === 4
            ? 'reclaimTtl4h'
            : ttl === 168
              ? 'reclaimTtl7d'
              : 'reclaimTtl24h';
      saveSettingsPatch({ reclaimTtlHours: ttl }, (loc) =>
        t(loc, 'toastReclaimTtlSaved', { ttl: t(loc, ttlKey) }),
      );
    });
  });

  const toggleSkipDirty = () => {
    if (state.busy || !state.dashboard) return;
    const cur = state.dashboard.settings?.reclaimSkipDirtyWorktrees !== false;
    const next = !cur;
    saveSettingsPatch({ reclaimSkipDirtyWorktrees: next }, (loc) =>
      t(loc, next ? 'toastReclaimSkipDirtyOn' : 'toastReclaimSkipDirtyOff'),
    );
  };
  dom.rowRcSkipDirty.addEventListener('click', toggleSkipDirty);
  dom.rowRcSkipDirty.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleSkipDirty();
    }
  });

  dom.rcBtnSafe.addEventListener('click', () => {
    if (state.reclaiming) return;
    state.reclaimPending = state.reclaimPending === 'safe' ? null : 'safe';
    patchReclaimSettings();
  });
  dom.rcBtnDirty.addEventListener('click', () => {
    if (state.reclaiming) return;
    state.reclaimPending = state.reclaimPending === 'dirty' ? null : 'dirty';
    patchReclaimSettings();
  });

  window.addEventListener('resize', () => {
    syncTabIndicator();
    if (state.screen === 'home' && state.swarmSubView === 'graph') {
      patchGraphSubView(false);
    }
  });
}

// =========================================================================
// STATIC I18N PATCH
// =========================================================================
function patchStaticI18n() {
  if (!state.mounted) return;
  const loc = getLocale();
  document.documentElement.lang = loc;

  dom.btnRefresh.title = t(loc, 'refreshTitle');
  dom.lblSettingsBtn.textContent = t(loc, 'settingsBtn');
  dom.btnOpenSettings.title = t(loc, 'settingsBtnTitle');
  dom.lblGlobalPicker.textContent = t(loc, 'globalPlanPickerLabel');

  dom.lblTabOverview.textContent = t(loc, 'subviewOverview');
  dom.lblTabFeed.textContent = t(loc, 'subviewFeed');
  dom.lblTabWorkers.textContent = t(loc, 'subviewWorkers');
  dom.lblTabGraph.textContent = t(loc, 'subviewGraph');

  dom.homeEmptyTitle.textContent = t(
    loc,
    state.isGlobalView ? 'globalEmptyTitle' : 'workersEmptyTitle',
  );
  dom.homeEmptyHint.textContent = t(
    loc,
    state.isGlobalView ? 'globalEmptyHint' : 'workersEmptyHint',
  );
  dom.btnEmptySettings.textContent = t(loc, 'openSettingsCta');

  dom.lblGoalEyebrow.textContent = t(loc, 'goalCardLabel');
  dom.lblOverviewTeam.textContent = t(loc, 'overviewTeamTitle');

  dom.btnModeChat.textContent = t(loc, 'feedModeChat');
  dom.btnModeRaw.textContent = t(loc, 'feedModeRaw');

  dom.lblGraphTitle.textContent = t(loc, 'graphTitle');
  dom.lblGraphLegend.textContent = t(loc, 'graphLegend');
  dom.btnGraphRelayout.textContent = t(loc, 'graphRelayoutBtn');
  dom.lblGraphHoverHint.textContent = t(loc, 'graphHoverHint');

  // Settings
  dom.lblBackHome.textContent = t(loc, 'settingsBackBtn');
  dom.lblSettingsTitle.textContent = t(loc, 'settingsTitle');
  dom.lblSettingsSub.textContent = t(loc, 'settingsSub');
  dom.btnLocale.textContent = t(loc, 'langSwitchText');
  dom.btnLocale.title = t(loc, 'langSwitchTitle');
  dom.lblCodexCardTitle.textContent = t(loc, 'codexCardTitle');

  dom.lblApprovalMode.textContent = t(loc, 'approvalModeLabel');
  dom.lblApprovalDesc.textContent = t(loc, 'settingsApprovalDesc');
  dom.lblStrategyModels.textContent = t(loc, 'settingsStrategyModelsTitle');
  dom.lblStrategyModelsDesc.textContent = t(loc, 'settingsStrategyModelsDesc');

  dom.lblReclaimTitle.textContent = t(loc, 'reclaimCardTitle');
  dom.lblReclaimDesc.textContent = t(loc, 'reclaimDesc');
  dom.lblRcAuto.textContent = t(loc, 'reclaimAutoLabel');
  dom.btnRcAutoOn.textContent = t(loc, 'reclaimOn');
  dom.btnRcAutoOff.textContent = t(loc, 'reclaimOff');
  dom.lblRcTtl.textContent = t(loc, 'reclaimTtlLabel');
  dom.btnRcTtl1.textContent = t(loc, 'reclaimTtl1h');
  dom.btnRcTtl4.textContent = t(loc, 'reclaimTtl4h');
  dom.btnRcTtl24.textContent = t(loc, 'reclaimTtl24h');
  dom.btnRcTtl168.textContent = t(loc, 'reclaimTtl7d');
  dom.lblRcSkipDirty.textContent = t(loc, 'reclaimSkipDirtyLabel');
  dom.hintRcSkipDirty.textContent = t(loc, 'reclaimSkipDirtyHint');
  dom.btnSelectAllVisible.textContent = t(loc, 'agentSelectAllVisible');
  dom.btnSelectAllVisible.title = t(loc, 'agentSelectAllTitle');
}

// =========================================================================
// HOME HEADER, GLOBAL PICKER & MONITOR VIEWS
// =========================================================================
function patchGlobalPlanPicker() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const recentPlans = Array.isArray(state.dashboard.recentPlans)
    ? state.dashboard.recentPlans
    : [];
  const showPicker = state.isGlobalView && recentPlans.length > 0;
  dom.globalPickerBar.hidden = !showPicker;
  if (!showPicker) return;

  dom.globalPickerCount.textContent = t(loc, 'globalPlanPickerCount', {
    count: recentPlans.length,
  });

  const activePlan = state.dashboard.activePlan;
  const activeMetrics = activePlan
    ? collectPlanMetrics(activePlan, state.dashboard.workerStates || [])
    : null;
  const resolvePickerStatus = (p) => {
    if (activePlan && p.id === activePlan.id && activeMetrics && activeMetrics.running > 0) {
      return activeMetrics.stopping === activeMetrics.running ? 'stopping' : 'running';
    }
    return p.runningCount > 0 ? 'running' : p.status;
  };

  const sig = recentPlans
    .map(
      (p) =>
        `${p.id}|${resolvePickerStatus(p)}|${p.completedCount}/${p.workerCount}|${p.runningCount}|${p.swarmTitle}|${loc}`,
    )
    .join(';;');

  if (dom.globalPlanSelect.dataset.sig !== sig) {
    dom.globalPlanSelect.dataset.sig = sig;
    const frag = document.createDocumentFragment();
    for (const p of recentPlans) {
      const opt = document.createElement('option');
      opt.value = p.id;
      const stTxt = statusLabel(resolvePickerStatus(p), loc);
      const timeStr = formatPlanTimeShort(p.updatedAt || p.createdAt);
      opt.textContent = `[${stTxt}] ${p.swarmTitle} (${p.completedCount}/${p.workerCount})${timeStr ? ` · ${timeStr}` : ''}`;
      frag.appendChild(opt);
    }
    dom.globalPlanSelect.replaceChildren(frag);
  }

  const activeId =
    state.dashboard.activePlan?.id ||
    state.selectedPlanId ||
    state.selectedGlobalPlanId ||
    recentPlans[0]?.id;
  if (activeId && dom.globalPlanSelect.value !== activeId) {
    dom.globalPlanSelect.value = activeId;
  }
}

function patchHomeHeader() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const s = state.dashboard.settings || {};
  const stats = state.dashboard.reclaimStats || {};
  const codexStatus = state.dashboard.codexStatus || null;
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];

  const alerts = Array.isArray(codexStatus?.alerts) ? codexStatus.alerts : [];
  const hasDangerAlert = alerts.some((a) => a.severity === 'danger');
  const hasWarnAlert = alerts.some((a) => a.severity === 'warn');
  dom.settingsDirtyDot.hidden = !(stats.dirtyWorktrees > 0 || hasDangerAlert || hasWarnAlert);
  dom.settingsDirtyDot.classList.toggle('is-danger', hasDangerAlert);

  patchHomeQuotaPill();

  // Policy summary hint in tab rail
  if (s.modelSelectionMode === 'agent_auto') {
    const { slugs } = getEffectiveAgentAllowedSet();
    dom.homePolicyHint.textContent = t(loc, 'readoutAgentAuto', { count: slugs.length });
  } else {
    const mEntry = findCatalogModelBySlug(s.defaultCodexModel);
    dom.homePolicyHint.textContent = t(loc, 'readoutGlobalFixed', {
      model: mEntry?.displayName || s.defaultCodexModel || 'gpt-6.2-sol',
    });
  }

  if (!plan) {
    dom.homeTitle.textContent = t(loc, 'brandTitle');
    dom.homeTitle.title = t(loc, 'brandTitle');
    dom.stopAllArea.innerHTML = '';
    dom.stopAllArea.dataset.sig = '';
    dom.homeRunBadge.classList.remove('is-running');
    dom.homeRunBadgeText.textContent = t(loc, 'liveBadgeIdle');
    return;
  }

  dom.homeTitle.textContent = plan.swarmTitle || t(loc, 'brandTitle');
  dom.homeTitle.title = plan.swarmTitle || '';

  const metrics = collectPlanMetrics(plan, workerStates);
  const hasActive = metrics.running > 0;
  const allActiveStopping = hasActive && metrics.stopping === metrics.running;
  const allDone = metrics.total > 0 && metrics.completed === metrics.total && !hasActive;
  dom.homeRunBadge.classList.toggle('is-running', hasActive);
  dom.homeRunBadgeText.textContent =
    allActiveStopping
      ? t(loc, 'statusStopping')
      : hasActive
        ? t(loc, 'liveBadgeRunning')
        : allDone
          ? t(loc, 'liveBadgeDone')
          : t(loc, 'liveBadgeIdle');

  // Stop All with inline two-step confirmation
  if (!hasActive) {
    state.stopAllArmed = false;
    dom.stopAllArea.innerHTML = '';
    dom.stopAllArea.dataset.sig = '';
    return;
  }

  const stoppingAll = state.stoppingKeys.has(`${plan.id}:__all__`);
  const stopSig = `${plan.id}|${metrics.running}|${metrics.stopping}|${state.stopAllArmed}|${stoppingAll}|${loc}`;
  if (dom.stopAllArea.dataset.sig === stopSig) return;
  dom.stopAllArea.dataset.sig = stopSig;

  if (!state.stopAllArmed) {
    dom.stopAllArea.innerHTML = `<button type="button" id="btn-stop-all-arm" class="dala-danger-pill dala-trans" ${stoppingAll ? 'disabled' : ''} title="${escapeHtml(t(loc, 'workerStopAllTitle'))}">${escapeHtml(t(loc, 'workerStopAllBtn'))}</button>`;
    document.getElementById('btn-stop-all-arm')?.addEventListener('click', () => {
      state.stopAllArmed = true;
      patchHomeHeader();
    });
  } else {
    dom.stopAllArea.innerHTML = `
      <span class="stop-confirm-inline motion-enter">
        <span class="stop-confirm-label">${escapeHtml(t(loc, 'stopAllPrompt', { count: metrics.running }))}</span>
        <button type="button" id="btn-stop-all-yes" class="dala-danger-pill is-solid dala-trans" style="padding:3px 10px;" ${stoppingAll ? 'disabled' : ''}>${escapeHtml(t(loc, 'confirmYes'))}</button>
        <button type="button" id="btn-stop-all-no" class="dala-ghost-pill dala-trans" style="padding:3px 10px;">${escapeHtml(t(loc, 'confirmCancel'))}</button>
      </span>
    `;
    document.getElementById('btn-stop-all-yes')?.addEventListener('click', () => {
      state.stopAllArmed = false;
      stopWorkerAction(plan.id, null);
    });
    document.getElementById('btn-stop-all-no')?.addEventListener('click', () => {
      state.stopAllArmed = false;
      patchHomeHeader();
    });
  }
}

function patchMonitorViews() {
  if (!state.mounted || !state.dashboard) return;
  patchGlobalPlanPicker();
  patchHomeHeader();

  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];

  if (!plan) {
    dom.homeEmpty.hidden = false;
    dom.homeBoard.hidden = true;
    dom.homeTabBar.hidden = true;
    return;
  }

  dom.homeEmpty.hidden = true;
  dom.homeBoard.hidden = false;
  dom.homeTabBar.hidden = false;

  const workers = plan.workers || [];
  dom.cntTabFeed.textContent = String(workers.length);
  dom.cntTabWorkers.textContent = String(workers.length);

  // Auto-expand latest running or first worker turn once per new plan
  if (state.lastPlanIdForAutoExpand !== plan.id) {
    state.lastPlanIdForAutoExpand = plan.id;
    state.expandedWorked.clear();
    for (const w of workers) {
      const st = workerStates.find((x) => x.workerName === w.name);
      const turns = Array.isArray(st?.turns) ? st.turns : [];
      if (turns.length > 0) {
        state.expandedWorked.add(`${plan.id}:${w.name}:t${turns[turns.length - 1].turnIndex || turns.length}`);
      }
      state.expandedWorked.add(`${plan.id}:${w.name}:live${turns.length + 1}`);
    }
  }

  patchOverviewSubView(plan, workerStates);
  patchFeedSubView(false);
  patchMembersSubView();
  if (state.screen === 'home' && state.swarmSubView === 'graph') {
    patchGraphSubView(false);
  }
  requestAnimationFrame(syncTabIndicator);
}

// =========================================================================
// TAB 1: OVERVIEW
// =========================================================================
function patchOverviewSubView(plan, workerStates) {
  const loc = getLocale();
  const workers = plan.workers || [];
  const m = collectPlanMetrics(plan, workerStates);

  dom.overviewGoalText.textContent = plan.goal || plan.swarmTitle || t(loc, 'goalCardEmpty');

  const activeRunning = Math.max(0, m.running - m.stopping);
  const metaParts = [];
  if (m.completed) metaParts.push(`${m.completed} ${t(loc, 'statusCompleted')}`);
  if (activeRunning) metaParts.push(`${activeRunning} ${t(loc, 'statusRunning')}`);
  if (m.stopping) metaParts.push(`${m.stopping} ${t(loc, 'statusStopping')}`);
  if (m.failed) metaParts.push(`${m.failed} ${t(loc, 'statusFailed')}`);
  if (m.interrupted) metaParts.push(`${m.interrupted} ${t(loc, 'statusInterrupted')}`);
  const summaryHtml = escapeHtml(metaParts.join(' · '));
  const cwdHtml = plan.cwd ? ` · <span class="goal-cwd">${escapeHtml(plan.cwd)}</span>` : '';
  const metaHtml = `${summaryHtml}${cwdHtml}`;
  if (dom.overviewGoalMeta.dataset.sig !== metaHtml) {
    dom.overviewGoalMeta.dataset.sig = metaHtml;
    dom.overviewGoalMeta.innerHTML = metaHtml;
  }

  // Progress summary bar badge state
  if (m.running > 0) {
    const onlyStopping = m.stopping === m.running;
    dom.overviewCheckBadge.style.background = onlyStopping
      ? 'var(--saffron-soft)'
      : 'var(--iris-soft)';
    dom.overviewCheckBadge.style.color = onlyStopping ? 'var(--saffron)' : 'var(--iris-text)';
    dom.overviewCheckBadge.innerHTML = '<span class="spin-ring"></span>';
  } else if (m.failed > 0) {
    dom.overviewCheckBadge.style.background = 'var(--danger-soft)';
    dom.overviewCheckBadge.style.color = 'var(--danger)';
    dom.overviewCheckBadge.textContent = '✕';
  } else {
    dom.overviewCheckBadge.style.background = 'var(--ok-soft)';
    dom.overviewCheckBadge.style.color = 'var(--ok)';
    dom.overviewCheckBadge.textContent = '✓';
  }

  // Progress summary bar
  let sumHtml = escapeHtml(
    t(loc, 'overviewProgressDone', { completed: m.completed, total: m.total }),
  );
  if (activeRunning) {
    sumHtml += `<span style="color:var(--iris-text);">${escapeHtml(t(loc, 'progressRunningSuffix', { running: activeRunning }))}</span>`;
  }
  if (m.stopping) {
    sumHtml += `<span style="color:var(--saffron);">${escapeHtml(t(loc, 'progressStoppingSuffix', { stopping: m.stopping }))}</span>`;
  }
  if (m.failed) {
    sumHtml += `<span style="color:var(--danger);">${escapeHtml(t(loc, 'progressFailedSuffix', { failed: m.failed }))}</span>`;
  }
  if (m.interrupted) {
    sumHtml += `<span style="color:var(--saffron);">${escapeHtml(t(loc, 'progressInterruptedSuffix', { interrupted: m.interrupted }))}</span>`;
  }
  if (dom.overviewSummaryLine.dataset.sig !== sumHtml) {
    dom.overviewSummaryLine.dataset.sig = sumHtml;
    dom.overviewSummaryLine.innerHTML = sumHtml;
  }

  const statTxt = `${formatDurationMs(m.elapsedMs)} · ${t(loc, 'workerTokens', {
    input: formatCompactTokens(m.totalIn),
    output: formatCompactTokens(m.totalOut),
  })}`;
  if (dom.overviewSummaryStats.textContent !== statTxt) {
    dom.overviewSummaryStats.textContent = statTxt;
  }

  dom.tasksAcc.classList.toggle('is-open', state.tasksOpen);
  dom.tasksCaret.classList.toggle('is-open', state.tasksOpen);

  const ovSig = `${loc}|${plan.id}|${workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      return `${w.name}:${eff}:${st?.lastDurationMs || 0}:${st?.changedFiles?.length || 0}:${(st?.currentActivity || '').slice(0, 40)}:${(st?.lastMessage || '').length}`;
    })
    .join('|')}`;

  if (dom.paneOverview.dataset.sig === ovSig) return;
  dom.paneOverview.dataset.sig = ovSig;

  dom.lblOverviewThreads.textContent = t(loc, 'overviewThreadsTitle', { count: workers.length });

  // Checklist rows
  dom.tasksChecklist.innerHTML = workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const sc = statusPalette(eff);
      const av = getWorkerAvatar(w.name, workers);
      const dur = st?.lastDurationMs ? ` · ${formatDurationMs(st.lastDurationMs)}` : '';
      return `
        <div class="task-check-row dala-trans" data-jump-worker="${escapeHtml(w.name)}">
          <div class="task-check-left">
            ${renderAvatarBadge(av, 22, eff)}
            <span class="mono" style="color:var(--fg);">@${escapeHtml(w.name)}</span>
            <span class="tiny truncate">${escapeHtml(stripMarkdownInline(w.task || w.role || '', 60))}</span>
          </div>
          <span class="mono tiny" style="color:${sc.text};flex-shrink:0;">${escapeHtml(statusLabel(eff, loc))}${escapeHtml(dur)}</span>
        </div>
      `;
    })
    .join('');

  // Threads list
  dom.overviewThreads.innerHTML = workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const sc = statusPalette(eff);
      const av = getWorkerAvatar(w.name, workers);
      const oneLine = getWorkerOneLine(plan, w, st, loc);
      const prog = getWorkerProgress(plan, st, loc);
      return `
        <div class="dala-row-card dala-trans thread-row" data-jump-worker="${escapeHtml(w.name)}">
          <div class="thread-left">
            ${renderAvatarBadge(av, 34, eff)}
            <div class="thread-text">
              <div class="thread-head">
                <span class="thread-name mono">@${escapeHtml(w.name)}</span>
                <span class="thread-status" style="color:${sc.text};">${escapeHtml(statusLabel(eff, loc))}</span>
              </div>
              <div class="thread-oneline">${escapeHtml(oneLine)}</div>
            </div>
          </div>
          <div class="thread-right">
            <div class="mini-bar-track">
              <div class="mini-bar-fill" style="width:${prog.pct}%;background:${sc.main};"></div>
            </div>
            <span class="thread-meta-val">${escapeHtml(prog.label)}</span>
            <span class="tiny">›</span>
          </div>
        </div>
      `;
    })
    .join('');

  // Team grid (Queen Bee Coordinator + worker bees)
  const coordTile = `
    <div class="dala-row-card team-tile">
      ${renderAvatarBadge(COORDINATOR_BEE_CFG, 42, m.running > 0 ? 'running' : 'coordinator', m.running > 0 ? 'st-running' : 'st-coordinator')}
      <div class="team-tile-info">
        <div class="team-tile-name">${escapeHtml(t(loc, 'overviewCoordinatorName'))}</div>
        <div class="team-tile-sub">${escapeHtml(t(loc, 'overviewCoordinatorSub', { count: workers.length }))}</div>
      </div>
    </div>
  `;

  const memberTiles = workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const sc = statusPalette(eff);
      const av = getWorkerAvatar(w.name, workers);
      return `
        <div class="dala-row-card dala-trans team-tile is-clickable" data-jump-worker="${escapeHtml(w.name)}">
          ${renderAvatarBadge(av, 42, eff)}
          <div class="team-tile-info">
            <div class="team-tile-top">
              <span class="team-tile-name mono">@${escapeHtml(w.name)}</span>
              <span class="tiny" style="color:${sc.text};flex-shrink:0;">· ${escapeHtml(statusLabel(eff, loc))}</span>
            </div>
            <div class="team-tile-sub">${escapeHtml(w.modelDisplayName || w.model)} · ${escapeHtml(w.reasoningEffort || 'high')}</div>
          </div>
        </div>
      `;
    })
    .join('');

  dom.overviewTeam.innerHTML = coordTile + memberTiles;
}

// =========================================================================
// TAB 2: LIVE FEED / AUTHENTIC NATIVE CONVERSATION WINDOW
// =========================================================================
function renderStepIcon(kind, ok, level) {
  if (ok === null) return '<span class="spin-ring"></span>';
  if (kind === 'notice' || level === 'warn') {
    return '<span class="step-icon-warn" style="color:var(--saffron);flex-shrink:0;">⚠</span>';
  }
  if (ok === false) return '<span style="color:var(--danger);flex-shrink:0;">✕</span>';
  if (kind === 'read') return '<span style="color:var(--fg-3);flex-shrink:0;">⌕</span>';
  if (kind === 'edit') return '<span style="color:var(--ok);flex-shrink:0;">✎</span>';
  return '<span style="color:var(--ok);flex-shrink:0;">✓</span>';
}

function renderNativeTurnHtml(plan, w, st, turn, showAgentBadge, loc) {
  const workedOpen = state.expandedWorked.has(turn.id);
  const thoughtOpen = state.expandedThoughts.has(turn.id);
  const eff = getWorkerEffectiveStatus(plan, st);
  const sc = statusPalette(eff);
  const workers = plan.workers || [];
  const baseDir = st?.workingDirectory || st?.worktreePath || plan.cwd || '';
  const hasTrace =
    turn.thoughts.length > 0 || turn.steps.length > 0 || Boolean(turn.liveCommand);

  return `
    <div class="native-turn">
      ${
        turn.prompt
          ? `
        <div class="prompt-bubble-row">
          <div class="prompt-bubble">
            <div class="prompt-bubble-meta">
              <span>${escapeHtml(turn.senderLabel)}</span>
              <span class="mono">${escapeHtml(formatShortTime(turn.ts))}</span>
            </div>
            <div class="prompt-bubble-text">${escapeHtml(turn.prompt)}</div>
          </div>
        </div>
      `
          : ''
      }

      <div style="display:flex;flex-direction:column;gap:8px;">
        ${
          showAgentBadge
            ? `
          <div class="agent-turn-head">
            <button type="button" class="agent-jump-btn dala-trans" data-open-single="${escapeHtml(w.name)}">
              ${renderAvatarBadge(getWorkerAvatar(w.name, workers), 28, eff)}
              <span class="mono" style="font-size:12px;font-weight:500;">@${escapeHtml(w.name)}</span>
              <span class="status-pill" style="background:${sc.bg};color:${sc.text};">${escapeHtml(statusLabel(eff, loc))}</span>
              <span class="tiny" style="color:var(--saffron);">${escapeHtml(t(loc, 'feedOpenWindow'))}</span>
            </button>
            <span class="tiny mono">${escapeHtml(formatShortTime(turn.ts))}</span>
          </div>
        `
            : ''
        }

        <div class="agent-turn-body${showAgentBadge ? ' is-indented' : ''}">
          ${
            hasTrace || turn.isRunning || turn.isStopping
              ? `
            <div>
              <button type="button" class="acc-toggle-btn dala-trans" data-toggle-worked="${escapeHtml(turn.id)}">
                ${turn.isRunning || turn.isStopping ? '<span class="spin-ring"></span>' : ''}
                <span>${escapeHtml(turn.workedLabel)}</span>
                <span class="caret-rot${workedOpen ? ' is-open' : ''}">›</span>
              </button>
              <div class="acc-wrap${workedOpen ? ' is-open' : ''}">
                <div class="acc-inner">
                  <div class="worked-timeline">
                    ${
                      turn.thoughts.length
                        ? `
                      <div>
                        <button type="button" class="acc-toggle-btn dala-trans" data-toggle-thought="${escapeHtml(turn.id)}">
                          <span style="color:var(--saffron);">✦</span>
                          <span>${escapeHtml(t(loc, 'feedThoughtLabel', { count: turn.thoughts.length }))}</span>
                          <span class="caret-rot${thoughtOpen ? ' is-open' : ''}">›</span>
                        </button>
                        <div class="acc-wrap${thoughtOpen ? ' is-open' : ''}">
                          <div class="acc-inner">
                            <div class="thought-box">${escapeHtml(turn.thoughts.join('\n'))}</div>
                          </div>
                        </div>
                      </div>
                    `
                        : ''
                    }

                    ${
                      turn.steps.length
                        ? turn.steps
                            .map((s) => {
                              const isWarn = s.kind === 'notice' || s.level === 'warn';
                              const isFail = !isWarn && s.ok === false;
                              const cardCls = isWarn ? ' is-warn' : isFail ? ' is-fail' : '';
                              const tsColor = isFail
                                ? 'var(--danger)'
                                : isWarn
                                  ? 'var(--saffron)'
                                  : 'var(--fg-3)';
                              const displayText = isWarn ? s.fullText || s.label : s.label;
                              return `
                          <div class="step-card${cardCls}">
                            <div class="step-card-top">
                              <div class="step-card-left">
                                ${renderStepIcon(s.kind, s.ok, s.level)}
                                <span class="step-label" title="${escapeHtml(displayText)}">${escapeHtml(displayText)}</span>
                              </div>
                              <span class="tiny mono" style="flex-shrink:0;color:${tsColor};">${escapeHtml(formatShortTime(s.ts))}</span>
                            </div>
                            ${s.detail ? `<div class="step-detail">${escapeHtml(s.detail)}</div>` : ''}
                          </div>
                        `;
                            })
                            .join('')
                        : ''
                    }

                    ${
                      turn.liveCommand
                        ? `
                      <div class="live-cmd-card">
                        <div class="live-cmd-head">
                          <div style="display:flex;align-items:center;gap:7px;min-width:0;">
                            <span class="spin-ring"></span>
                            <span style="color:var(--iris-text);font-weight:500;flex-shrink:0;">${escapeHtml(t(loc, 'feedLiveCmdLabel'))}</span>
                          </div>
                          <span class="tiny mono" style="color:var(--saffron);">${escapeHtml(formatShortTime(turn.liveCommand.ts))}</span>
                        </div>
                        <div class="live-cmd-body">$ ${escapeHtml(turn.liveCommand.cmd)}<span class="blink-caret" style="color:var(--iris);margin-left:3px;">▍</span></div>
                      </div>
                    `
                        : ''
                    }
                  </div>
                </div>
              </div>
            </div>
          `
              : ''
          }

          ${turn.errorBanner ? `<div class="banner-error">✕ ${escapeHtml(turn.errorBanner)}</div>` : ''}
          ${turn.interruptedBanner ? `<div class="banner-interrupted">■ ${escapeHtml(turn.interruptedBanner)}</div>` : ''}

          ${
            turn.files.length
              ? `
            <div class="file-pills-wrap">
              ${turn.files
                .map(
                  (fPath) => `
                <button type="button" class="file-pill-btn dala-trans" data-open-file="${escapeHtml(fPath)}" data-base-dir="${escapeHtml(baseDir)}" title="${escapeHtml(t(loc, 'detailFileOpenHint'))}">
                  <span style="color:var(--ok);">✎</span>
                  <span>${escapeHtml(fPath)}</span>
                </button>
              `,
                )
                .join('')}
            </div>
          `
              : ''
          }

          ${turn.markdownHtml ? `<div class="md-body">${turn.markdownHtml}</div>` : ''}

          ${
            turn.isRunning
              ? `
            <div class="running-shimmer-row working-shimmer">
              <span class="run-status-dot dot-live" style="background:var(--iris);"></span>
              <span>${escapeHtml(t(loc, turn.liveCommand ? 'feedRunningHintCmd' : 'feedRunningHintThink'))}</span>
            </div>
          `
              : turn.isStopping
                ? `
            <div class="running-shimmer-row working-shimmer">
              <span class="run-status-dot dot-live" style="background:var(--saffron);"></span>
              <span>${escapeHtml(cleanActivityLine(st?.currentActivity || t(loc, 'statusStopping'), 160))}</span>
            </div>
          `
                : ''
          }
        </div>
      </div>
    </div>
  `;
}

function patchFeedSubView(animateBody = false) {
  if (!state.mounted || !state.dashboard?.activePlan) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];
  const workers = plan.workers || [];

  if (state.boardFilter !== 'all' && !workers.some((w) => w.name === state.boardFilter)) {
    state.boardFilter = 'all';
  }
  const isAll = state.boardFilter === 'all';
  const activeWorker = isAll ? null : workers.find((w) => w.name === state.boardFilter);
  const activeSt = activeWorker
    ? workerStates.find((x) => x.workerName === activeWorker.name)
    : null;

  // Mode toggle buttons
  dom.btnModeChat.classList.toggle('active', state.boardMode === 'chat');
  dom.btnModeRaw.classList.toggle('active', state.boardMode === 'raw');

  // Filter pills bar
  const filterSig = `${loc}|${plan.id}|${state.boardFilter}|${workers
    .map((w) => `${w.name}:${getWorkerEffectiveStatus(plan, workerStates.find((x) => x.workerName === w.name))}`)
    .join(',')}`;

  if (dom.boardFilters.dataset.sig !== filterSig) {
    dom.boardFilters.dataset.sig = filterSig;
    const allPill = `
      <button type="button" data-bf="all" class="bf-pill dala-trans${isAll ? ' is-all-active' : ''}">
        ${escapeHtml(t(loc, 'feedFilterAllReadonly', { count: workers.length }))}
      </button>
    `;
    const workerPills = workers
      .map((w) => {
        const st = workerStates.find((x) => x.workerName === w.name);
        const eff = getWorkerEffectiveStatus(plan, st);
        const av = getWorkerAvatar(w.name, workers);
        const sc = statusPalette(eff);
        const active = state.boardFilter === w.name;
        const activeStyle = active
          ? `background:color-mix(in srgb, ${av.color} 22%, transparent);color:var(--fg);border-color:${av.color};`
          : '';
        return `
          <button type="button" data-bf="${escapeHtml(w.name)}" class="bf-pill has-av dala-trans" style="${activeStyle}">
            ${renderAvatarBadge(av, 24, eff)}
            <span>@${escapeHtml(w.name)}</span>
            <span style="color:${sc.text};">${sc.icon}</span>
          </button>
        `;
      })
      .join('');
    dom.boardFilters.innerHTML = allPill + workerPills;
  }

  // Window Header
  if (isAll) {
    const m = collectPlanMetrics(plan, workerStates);
    const activeRunning = Math.max(0, m.running - m.stopping);
    const parts = [];
    if (activeRunning) parts.push(`${activeRunning} ${t(loc, 'statusRunning')}`);
    if (m.stopping) parts.push(`${m.stopping} ${t(loc, 'statusStopping')}`);
    if (m.completed) parts.push(`${m.completed} ${t(loc, 'statusCompleted')}`);
    if (m.failed) parts.push(`${m.failed} ${t(loc, 'statusFailed')}`);
    if (m.interrupted) parts.push(`${m.interrupted} ${t(loc, 'statusInterrupted')}`);
    const headSig = `all|${loc}|${plan.id}|${parts.join(',')}`;
    if (dom.boardWindowHeader.dataset.sig !== headSig) {
      dom.boardWindowHeader.dataset.sig = headSig;
      dom.boardWindowHeader.innerHTML = `
        <div class="board-all-head">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span style="font-weight:500;color:var(--fg);">${escapeHtml(t(loc, 'feedAllHeaderTitle', { count: workers.length }))}</span>
            <span class="tiny">${escapeHtml(parts.join(' · '))}</span>
          </div>
          <span class="tiny" style="color:var(--saffron);">${escapeHtml(t(loc, 'feedAllHeaderHint'))}</span>
        </div>
      `;
    }
  } else if (activeWorker) {
    const eff = getWorkerEffectiveStatus(plan, activeSt);
    const isRun = normalizeAvatarStatus(eff) === 'running';
    const sc = statusPalette(eff);
    const armed = state.stopSingleArmed === activeWorker.name;
    const stopping =
      state.stoppingKeys.has(`${plan.id}:${activeWorker.name}`) ||
      state.stoppingKeys.has(`${plan.id}:__all__`);
    const durTxt = activeSt?.lastDurationMs ? formatDurationMs(activeSt.lastDurationMs) : '';
    const tokTxt = formatWorkerTokens(activeSt, loc);
    const shortBranch = activeSt?.branch ? activeSt.branch.split('/').pop() : '';
    const headSig = `single|${loc}|${plan.id}|${activeWorker.name}|${eff}|${armed}|${stopping}|${durTxt}|${tokTxt}|${Boolean(activeSt?.lastMessage)}`;

    if (dom.boardWindowHeader.dataset.sig !== headSig) {
      dom.boardWindowHeader.dataset.sig = headSig;
      dom.boardWindowHeader.innerHTML = `
        <div class="board-single-head">
          <div class="board-single-left">
            ${renderAvatarBadge(getWorkerAvatar(activeWorker.name, workers), 42, eff)}
            <div style="min-width:0;flex:1;">
              <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                <span class="mono" style="font-size:12.5px;font-weight:500;color:var(--fg);">@${escapeHtml(activeWorker.name)}</span>
                <span class="status-pill" style="background:${sc.bg};color:${sc.text};">${sc.icon} ${escapeHtml(statusLabel(eff, loc))}</span>
              </div>
              <div class="board-single-meta">
                <span>${escapeHtml(activeWorker.modelDisplayName || activeWorker.model)} · ${escapeHtml(activeWorker.reasoningEffort || 'high')}</span>
                <span>${escapeHtml(activeWorker.workspace || 'share')}${shortBranch ? ` · ${escapeHtml(shortBranch)}` : ''}</span>
                ${durTxt || tokTxt ? `<span>${escapeHtml([durTxt, tokTxt].filter(Boolean).join(' · '))}</span>` : ''}
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
            ${
              activeSt?.lastMessage
                ? `<button type="button" id="btn-single-copy" class="dala-ghost-pill dala-trans" style="padding:4px 10px;font-size:11.5px;">${escapeHtml(t(loc, 'detailCopyBtn'))}</button>`
                : ''
            }
            ${
              isRun
                ? armed
                  ? `
                <span class="stop-confirm-inline motion-enter">
                  <span class="stop-confirm-label">${escapeHtml(t(loc, 'stopSinglePrompt'))}</span>
                  <button type="button" id="btn-single-stop-yes" class="dala-danger-pill is-solid dala-trans" style="padding:3px 10px;" ${stopping ? 'disabled' : ''}>${escapeHtml(t(loc, 'confirmYes'))}</button>
                  <button type="button" id="btn-single-stop-no" class="dala-ghost-pill dala-trans" style="padding:3px 10px;">${escapeHtml(t(loc, 'confirmCancel'))}</button>
                </span>
              `
                  : `<button type="button" id="btn-single-stop-arm" class="dala-danger-pill dala-trans" ${stopping ? 'disabled' : ''} title="${escapeHtml(t(loc, 'workerStopTitle', { name: activeWorker.name }))}">${escapeHtml(t(loc, 'stopSingleBtn'))}</button>`
                : ''
            }
          </div>
        </div>
      `;

      document.getElementById('btn-single-copy')?.addEventListener('click', () => {
        if (!activeSt?.lastMessage) return;
        copyTextToClipboard(activeSt.lastMessage).then((ok) => {
          showToast(t(loc, ok ? 'toastOutputCopied' : 'toastCopyFailed'), ok ? 'info' : 'warn');
        });
      });
      document.getElementById('btn-single-stop-arm')?.addEventListener('click', () => {
        state.stopSingleArmed = activeWorker.name;
        patchFeedSubView(false);
      });
      document.getElementById('btn-single-stop-no')?.addEventListener('click', () => {
        state.stopSingleArmed = null;
        patchFeedSubView(false);
      });
      document.getElementById('btn-single-stop-yes')?.addEventListener('click', () => {
        state.stopSingleArmed = null;
        stopWorkerAction(plan.id, activeWorker.name);
      });
    }
  }

  patchFeedStreamOnly(animateBody);
  patchFeedFooter(plan, workers, workerStates, isAll, activeWorker, activeSt, loc);
}

function patchFeedStreamOnly(animateBody = false) {
  const plan = state.dashboard?.activePlan;
  if (!plan) return;
  const loc = getLocale();
  const workerStates = state.dashboard.workerStates || [];
  const workers = plan.workers || [];
  const isAll = state.boardFilter === 'all';
  const targetWorkers = isAll ? workers : workers.filter((w) => w.name === state.boardFilter);

  const streamSig = `${loc}|${plan.id}|${state.boardFilter}|${state.boardMode}|${[...state.expandedWorked].join(',')}|${[...state.expandedThoughts].join(',')}|${targetWorkers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      return `${w.name}:${st?.status || ''}:${st?.recentEvents?.length || 0}:${st?.turns?.length || 0}:${(st?.lastMessage || '').length}:${st?.currentActivity || ''}:${st?.error || st?.lastError || ''}`;
    })
    .join('|')}`;

  if (!animateBody && dom.boardStream.dataset.sig === streamSig) return;
  dom.boardStream.dataset.sig = streamSig;

  const wasAtBottom =
    dom.boardStream.scrollTop + dom.boardStream.clientHeight >= dom.boardStream.scrollHeight - 24;

  if (state.boardMode === 'chat') {
    const blocks = [];
    for (const w of targetWorkers) {
      const st = workerStates.find((x) => x.workerName === w.name);
      const turns = buildWorkerTurnsViewModel(plan, w, st, loc);
      for (const tr of turns) {
        blocks.push(renderNativeTurnHtml(plan, w, st, tr, isAll, loc));
      }
    }
    dom.boardStream.innerHTML = blocks.length
      ? blocks.join('<hr class="board-divider" />')
      : `<div class="tiny" style="text-align:center;padding:24px;">${escapeHtml(t(loc, 'feedEmpty'))}</div>`;
  } else {
    const rows = buildCompactLogEntries(workers, targetWorkers, workerStates);
    if (rows.length === 0) {
      dom.boardStream.innerHTML = `<div class="tiny" style="text-align:center;padding:24px;">${escapeHtml(t(loc, 'feedEmpty'))}</div>`;
    } else {
      dom.boardStream.innerHTML = `
        <div class="raw-log-list">
          ${rows
            .map((r) => {
              const av = getWorkerAvatar(r.workerName, workers);
              const exp = state.expandedRawRows.has(r.key);
              const badgeColor =
                r.status === 'fail'
                  ? 'var(--danger)'
                  : r.status === 'warn' || r.status === 'running'
                    ? 'var(--saffron)'
                    : r.status === 'ok'
                      ? 'var(--ok)'
                      : 'var(--fg-3)';
              return `
                <div class="raw-log-row dala-trans${exp ? ' is-expanded' : ''}" data-raw-key="${escapeHtml(r.key)}">
                  <span class="tiny" style="flex-shrink:0;">${escapeHtml(formatShortTime(r.ts))}</span>
                  ${isAll ? `<span style="color:${av.color};flex-shrink:0;">@${escapeHtml(r.workerName)}</span>` : ''}
                  <span class="raw-log-text">${escapeHtml(r.text)}</span>
                  <span style="color:${badgeColor};flex-shrink:0;">${escapeHtml(r.badge)}</span>
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    }
  }

  if (animateBody) playEnter(dom.boardStream);
  if (wasAtBottom) dom.boardStream.scrollTop = dom.boardStream.scrollHeight;
}

function patchFeedFooter(plan, workers, workerStates, isAll, activeWorker, activeSt, loc) {
  if (isAll) {
    // STRICT READ-ONLY in "All" mode: NEVER render composer!
    const failedW = workers.find(
      (w) => getWorkerEffectiveStatus(plan, workerStates.find((x) => x.workerName === w.name)) === 'failed',
    );
    const runW = workers.find((w) => {
      const effW = getWorkerEffectiveStatus(plan, workerStates.find((x) => x.workerName === w.name));
      return effW === 'running' || effW === 'stopping';
    });
    const jumpW = failedW || runW || workers[0];
    const footSig = `all|${loc}|${plan.id}|${jumpW?.name || ''}|${failedW ? 'f' : 'r'}`;
    if (dom.boardFooter.dataset.sig === footSig) return;
    dom.boardFooter.dataset.sig = footSig;
    dom.boardFooter.dataset.composerKey = '';
    dom.boardFooter.innerHTML = `
      <div class="board-all-footer">
        <span>${escapeHtml(t(loc, 'feedAllFooterHint'))}</span>
        ${
          jumpW
            ? `<button type="button" id="btn-all-jump-worker" class="board-all-jump">${escapeHtml(
                t(loc, failedW ? 'feedJumpFailed' : 'feedJumpRunning', { name: jumpW.name }),
              )}</button>`
            : ''
        }
      </div>
    `;
    document.getElementById('btn-all-jump-worker')?.addEventListener('click', () => {
      if (jumpW) jumpToWorkerChat(jumpW.name);
    });
    return;
  }

  if (!activeWorker) return;

  const key = `${plan.id}:${activeWorker.name}`;
  const eff = getWorkerEffectiveStatus(plan, activeSt);
  const norm = normalizeAvatarStatus(eff);
  const isStopping = eff === 'stopping';
  const isRun = norm === 'running';
  const isReclaimed = Boolean(activeSt?.sessionReclaimedAt);
  const isSending = state.sendingFollowups.has(key);
  const hasThread = Boolean(activeSt?.threadId);
  const canSend = hasThread && !isRun && !isStopping && !isReclaimed && !isSending;

  const placeholder = isReclaimed
    ? t(loc, 'followupDisabledReclaimed')
    : isStopping
      ? t(loc, 'composerPlaceholderStopping', { name: activeWorker.name })
      : isRun
        ? t(loc, 'composerPlaceholderRunning', { name: activeWorker.name })
        : !hasThread
          ? t(loc, 'followupDisabledNoThread')
          : t(loc, 'composerPlaceholder', { name: activeWorker.name });

  const hintText = isReclaimed
    ? t(loc, 'followupDisabledReclaimed')
    : isStopping
      ? t(loc, 'composerHintStopping')
      : !hasThread
        ? t(loc, 'followupDisabledNoThread')
        : norm === 'failed'
          ? t(loc, 'composerHintFailed')
          : norm === 'interrupted'
            ? t(loc, 'composerHintInterrupted')
            : isRun
              ? t(loc, 'composerHintRunning')
              : t(loc, 'composerHintReady');

  const tokTxt = formatWorkerTokens(activeSt, loc);
  const sendLabel = isSending
    ? t(loc, 'followupSendingBtn')
    : isStopping
      ? t(loc, 'composerStoppingBtn')
      : isRun
        ? t(loc, 'composerRunningBtn')
        : t(loc, 'composerSendBtn');

  // Preserve mounted textarea in-place for the same worker so typing NEVER loses focus on 1.5s polls!
  if (dom.boardFooter.dataset.composerKey !== key) {
    dom.boardFooter.dataset.composerKey = key;
    dom.boardFooter.dataset.sig = '';
    dom.boardFooter.innerHTML = `
      <div class="composer-wrap">
        <div class="composer-box dala-trans">
          <textarea id="native-composer-input" class="composer-textarea" rows="2"></textarea>
          <div class="composer-bar">
            <div class="composer-meta">
              <span class="composer-model-pill" id="composer-model-pill"></span>
              <span class="mono" id="composer-tok"></span>
              <span id="composer-hint"></span>
            </div>
            <button type="button" id="native-composer-send" class="dala-pill-cta dala-trans composer-send-btn"></button>
          </div>
        </div>
      </div>
    `;
    const ta = document.getElementById('native-composer-input');
    const sendBtn = document.getElementById('native-composer-send');
    ta.value = state.followupDrafts.get(key) || '';
    ta.addEventListener('input', () => {
      state.followupDrafts.set(key, ta.value);
      if (sendBtn.dataset.canSend === '1') {
        sendBtn.disabled = !ta.value.trim();
      }
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (sendBtn.dataset.canSend === '1' && ta.value.trim()) {
          sendFollowupAction(plan.id, activeWorker.name);
        }
      }
    });
    sendBtn.addEventListener('click', () => {
      if (sendBtn.dataset.canSend === '1' && ta.value.trim()) {
        sendFollowupAction(plan.id, activeWorker.name);
      }
    });
  }

  const ta = document.getElementById('native-composer-input');
  const modelPill = document.getElementById('composer-model-pill');
  const tokEl = document.getElementById('composer-tok');
  const hintEl = document.getElementById('composer-hint');
  const sendBtn = document.getElementById('native-composer-send');
  if (!ta || !sendBtn) return;

  ta.disabled = !canSend;
  ta.placeholder = placeholder;
  const savedDraft = state.followupDrafts.get(key) ?? '';
  if (document.activeElement !== ta && ta.value !== savedDraft) {
    ta.value = savedDraft;
  }

  modelPill.innerHTML = `<span style="color:var(--iris);">✦</span> ${escapeHtml(activeWorker.modelDisplayName || activeWorker.model)} · ${escapeHtml(activeWorker.reasoningEffort || 'high')}`;
  tokEl.textContent = tokTxt;
  tokEl.hidden = !tokTxt;
  hintEl.textContent = hintText;
  sendBtn.dataset.canSend = canSend ? '1' : '0';
  sendBtn.textContent = sendLabel;
  sendBtn.disabled = !canSend || !ta.value.trim();
}

// =========================================================================
// TAB 3: MEMBERS
// =========================================================================
function patchMembersSubView() {
  if (!state.mounted || !state.dashboard?.activePlan) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];
  const workers = plan.workers || [];

  const sig = `${loc}|${plan.id}|${[...state.expandedMembers].join(',')}|${workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      return `${w.name}:${eff}:${st?.lastDurationMs || 0}:${st?.changedFiles?.length || 0}:${(st?.lastMessage || '').length}:${(st?.currentActivity || '').slice(0, 32)}:${Boolean(st?.sessionReclaimedAt)}`;
    })
    .join('|')}`;

  if (dom.paneMembers.dataset.sig === sig) return;
  dom.paneMembers.dataset.sig = sig;

  dom.paneMembers.innerHTML = workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const av = getWorkerAvatar(w.name, workers);
      const sc = statusPalette(eff);
      const open = state.expandedMembers.has(w.name);
      const durTxt = st?.lastDurationMs ? formatDurationMs(st.lastDurationMs) : '';
      const tokTxt = formatWorkerTokens(st, loc);
      const oneLine = getWorkerOneLine(plan, w, st, loc);
      const files = Array.isArray(st?.changedFiles) ? st.changedFiles : [];
      const baseDir = st?.workingDirectory || st?.worktreePath || plan.cwd || '';

      return `
        <div class="dala-surface member-card">
          <div class="member-head dala-trans" data-toggle-member="${escapeHtml(w.name)}">
            <div class="member-head-top">
              <div class="member-head-left">
                <span class="caret-rot${open ? ' is-open' : ''}">›</span>
                ${renderAvatarBadge(av, 32, eff)}
                <span class="mono" style="font-size:12.5px;font-weight:500;color:var(--fg);">@${escapeHtml(w.name)}</span>
                <span class="tiny">${escapeHtml(w.modelDisplayName || w.model)} · ${escapeHtml(w.reasoningEffort || 'high')}</span>
              </div>
              <div class="member-head-right">
                ${durTxt || tokTxt ? `<span class="tiny mono">${escapeHtml([durTxt, tokTxt].filter(Boolean).join(' · '))}</span>` : ''}
                <span style="color:${sc.text};font-weight:500;">${sc.icon} ${escapeHtml(statusLabel(eff, loc))}</span>
              </div>
            </div>
            <div class="member-oneline">${escapeHtml(oneLine)}</div>
          </div>

          <div class="acc-wrap${open ? ' is-open' : ''}">
            <div class="acc-inner">
              <div class="member-body">
                <div class="member-body-top">
                  <div class="meta-pills">
                    <span class="meta-pill">${escapeHtml(t(loc, 'memberModeLabel'))}: ${escapeHtml(w.workspace || 'share')}</span>
                    ${
                      st?.threadId
                        ? `<span class="meta-pill" title="${escapeHtml(st.threadId)}">${escapeHtml(t(loc, 'workerThreadLabel'))}: ${escapeHtml(st.threadId.slice(0, 14))}…</span>`
                        : ''
                    }
                    ${
                      st?.branch
                        ? `<span class="meta-pill" title="${escapeHtml(st.worktreePath || st.branch)}">${escapeHtml(t(loc, 'workerBranchLabel'))}: ${escapeHtml(st.branch)}</span>`
                        : ''
                    }
                    ${
                      st?.sessionReclaimedAt
                        ? `<span class="meta-pill" style="color:var(--saffron);border-color:var(--saffron-border);">${escapeHtml(t(loc, 'workerReclaimedTag'))}</span>`
                        : ''
                    }
                  </div>
                  <button type="button" class="dala-pill-cta dala-trans" style="padding:6px 14px;" data-open-win="${escapeHtml(w.name)}">
                    ${escapeHtml(t(loc, 'memberOpenWindowBtn'))}
                  </button>
                </div>
                ${
                  files.length
                    ? `
                  <div class="file-pills-wrap">
                    ${files
                      .map(
                        (fPath) => `
                      <button type="button" class="file-pill-btn dala-trans" data-open-file="${escapeHtml(fPath)}" data-base-dir="${escapeHtml(baseDir)}" title="${escapeHtml(t(loc, 'detailFileOpenHint'))}">
                        <span style="color:var(--ok);">✎</span>
                        <span>${escapeHtml(fPath)}</span>
                      </button>
                    `,
                      )
                      .join('')}
                  </div>
                `
                    : ''
                }
              </div>
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

// =========================================================================
// TAB 4: ORGANIC BEE-AVATAR CONSTELLATION GRAPH (100% Steady Nodes!)
// =========================================================================
function computeOrganicPositions(plan, workerStates, W, H, reseed = false) {
  if (reseed) graphPhysics.seedOffset += 0.92;
  const workers = plan.workers || [];
  const cx = W / 2;
  const cy = H / 2;

  const running = workers.filter(
    (w) => normalizeAvatarStatus(getWorkerEffectiveStatus(plan, workerStates.find((x) => x.workerName === w.name))) === 'running',
  );
  const others = workers.filter(
    (w) => normalizeAvatarStatus(getWorkerEffectiveStatus(plan, workerStates.find((x) => x.workerName === w.name))) !== 'running',
  );

  const raw = new Map();
  const innerRx = Math.min(W * 0.25, 195);
  const innerRy = Math.min(H * 0.27, 130);
  running.forEach((w, idx) => {
    const a = graphPhysics.seedOffset + idx * ((Math.PI * 2) / Math.max(running.length, 1)) + 0.35;
    const jitterR = 0.92 + ((idx * 37) % 17) / 100;
    raw.set(w.name, {
      x: cx + Math.cos(a) * innerRx * jitterR,
      y: cy + Math.sin(a) * innerRy * jitterR,
    });
  });

  const outerRx = Math.min(W * 0.40, 325);
  const outerRy = Math.min(H * 0.39, 185);
  others.forEach((w, idx) => {
    const a = graphPhysics.seedOffset + 0.85 + idx * ((Math.PI * 2) / Math.max(others.length, 1));
    const jitterR = 0.88 + ((idx * 53) % 21) / 100;
    raw.set(w.name, {
      x: cx + Math.cos(a) * outerRx * jitterR,
      y: cy + Math.sin(a) * outerRy * jitterR,
    });
  });

  // 42-step spring-repulsion so NO two nodes or pills collide
  const names = workers.map((w) => w.name);
  const minGap = W < 520 ? 84 : 112;
  const padX = W < 520 ? 58 : 84;
  const padY = 56;
  const centerMinDist = W < 520 ? 90 : 116;

  for (let iter = 0; iter < 42; iter++) {
    for (let i = 0; i < names.length; i++) {
      const a = raw.get(names[i]);
      const dcx = a.x - cx;
      const dcy = a.y - cy;
      const dc = Math.hypot(dcx, dcy) || 1;
      if (dc < centerMinDist) {
        const push = (centerMinDist - dc) * 0.28;
        a.x += (dcx / dc) * push;
        a.y += (dcy / dc) * push;
      }
      for (let j = i + 1; j < names.length; j++) {
        const b = raw.get(names[j]);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy) || 1;
        if (d < minGap) {
          const push = (minGap - d) * 0.26;
          const ux = dx / d;
          const uy = dy / d;
          a.x -= ux * push;
          a.y -= uy * push;
          b.x += ux * push;
          b.y += uy * push;
        }
      }
      a.x = Math.max(padX, Math.min(W - padX, a.x));
      a.y = Math.max(padY, Math.min(H - padY, a.y));
    }
  }

  graphPhysics.nodes.clear();
  for (const w of workers) {
    const p = raw.get(w.name) || { x: cx, y: cy };
    graphPhysics.nodes.set(w.name, { x: p.x, y: p.y, dragged: false });
  }
}

function patchGraphSubView(forceRelayout = false) {
  if (!state.mounted || !state.dashboard?.activePlan || !dom.graphStage) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];
  const workers = plan.workers || [];

  const rect = dom.graphStage.getBoundingClientRect();
  const W = Math.max(340, Math.round(rect.width || graphPhysics.stageW || 640));
  const H = Math.max(400, Math.round(rect.height || 460));
  const planChanged = graphPhysics.planId !== plan.id;
  const widthChanged = Math.abs(W - graphPhysics.stageW) > 28;
  const countChanged = graphPhysics.nodes.size !== workers.length;

  const sig = `${loc}|${plan.id}|${W}x${H}|${forceRelayout ? Math.random() : 'steady'}|${workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const u = getEffectiveUsage(st);
      return `${w.name}:${eff}:${st?.lastDurationMs || 0}:${u?.input_tokens || 0}:${u?.output_tokens || 0}`;
    })
    .join('|')}`;

  if (!forceRelayout && !planChanged && !widthChanged && !countChanged && dom.graphStage.dataset.sig === sig) {
    return;
  }
  dom.graphStage.dataset.sig = sig;
  graphPhysics.planId = plan.id;
  graphPhysics.stageW = W;
  graphPhysics.stageH = H;

  if (forceRelayout || planChanged || widthChanged || countChanged) {
    computeOrganicPositions(plan, workerStates, W, H, forceRelayout);
  }

  const cx = W / 2;
  const cy = H / 2;
  const m = collectPlanMetrics(plan, workerStates);

  const ambientTris = [
    { x: 0.10, y: 0.16, c: '#8052ff', s: 7, r: 12 },
    { x: 0.88, y: 0.14, c: '#ffb829', s: 6, r: 44 },
    { x: 0.14, y: 0.84, c: '#22b89a', s: 7, r: -18 },
    { x: 0.90, y: 0.82, c: '#8052ff', s: 6, r: 28 },
    { x: 0.62, y: 0.10, c: '#5cc8ff', s: 5, r: 70 },
    { x: 0.34, y: 0.90, c: '#ffb829', s: 5, r: -35 },
  ]
    .map((tr) => {
      const px = (tr.x * W).toFixed(1);
      const py = (tr.y * H).toFixed(1);
      return `<polygon points="0,-${tr.s} ${tr.s},${tr.s} -${tr.s},${tr.s}" transform="translate(${px},${py}) rotate(${tr.r})" fill="none" stroke="${tr.c}" stroke-width="1" opacity="0.30" />`;
    })
    .join('');

  dom.graphStage.innerHTML = `
    <svg id="hive-edges-svg" class="hive-edges-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <ellipse cx="${cx}" cy="${cy}" rx="${Math.min(W * 0.25, 195)}" ry="${Math.min(H * 0.27, 130)}" fill="none" stroke="rgba(128,82,255,0.14)" stroke-width="1" stroke-dasharray="4 6" />
      <ellipse cx="${cx}" cy="${cy}" rx="${Math.min(W * 0.40, 325)}" ry="${Math.min(H * 0.39, 185)}" fill="none" stroke="rgba(255,255,255,0.06)" stroke-width="1" stroke-dasharray="3 8" />
      ${ambientTris}
      <g id="hive-edge-group"></g>
    </svg>

    <div class="hive-node is-hub" style="left:${cx}px;top:${cy}px;">
      <div class="hive-halo">
        ${renderAvatarBadge(COORDINATOR_BEE_CFG, 60, m.running > 0 ? 'running' : 'coordinator', m.running > 0 ? 'st-running' : 'st-coordinator')}
      </div>
      <div class="hive-node-pill" style="border-color:rgba(255,184,41,0.42);">
        <span style="font-weight:500;">${escapeHtml(t(loc, 'graphCoordinatorTitle'))}</span>
        <span style="color:var(--saffron);">${m.completed}/${m.total}</span>
      </div>
    </div>

    ${workers
      .map((w) => {
        const st = workerStates.find((x) => x.workerName === w.name);
        const eff = getWorkerEffectiveStatus(plan, st);
        const norm = normalizeAvatarStatus(eff);
        const pos = graphPhysics.nodes.get(w.name) || { x: cx, y: cy };
        const av = getWorkerAvatar(w.name, workers);
        const sc = statusPalette(eff);
        const tipBelow = pos.y < 140;
        const pillBorder =
          eff === 'stopping'
            ? 'border:1px dashed var(--saffron);'
            : norm === 'running'
              ? 'border-color:transparent;'
              : norm === 'interrupted'
                ? 'border:1px dashed var(--saffron);'
                : `border-color:${sc.border};`;
        const durTxt = st?.lastDurationMs ? formatDurationMs(st.lastDurationMs) : '';
        const tokTxt = formatWorkerTokens(st, loc);
        const shortName = w.name.length > 14 ? `${w.name.slice(0, 13)}…` : w.name;

        return `
          <div class="hive-node${tipBelow ? ' tip-below' : ''}" data-hive-node="${escapeHtml(w.name)}" style="left:${pos.x.toFixed(1)}px;top:${pos.y.toFixed(1)}px;">
            <div class="hive-tooltip">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                <span class="mono" style="font-weight:500;color:var(--fg);">@${escapeHtml(w.name)}</span>
                <span style="color:${sc.text};">${sc.icon} ${escapeHtml(statusLabel(eff, loc))}</span>
              </div>
              <div class="tiny" style="color:var(--fg-2);">${escapeHtml(stripMarkdownInline(w.task || w.role || '', 72))}</div>
              <div class="tiny mono">${escapeHtml(w.modelDisplayName || w.model)} · ${escapeHtml(w.reasoningEffort || 'high')}${durTxt ? ` · ${escapeHtml(durTxt)}` : ''}</div>
              <div class="tiny mono">${escapeHtml([tokTxt, w.workspace || 'share'].filter(Boolean).join(' · '))}</div>
            </div>
            <div class="hive-halo">
              ${renderAvatarBadge(av, 48, eff)}
            </div>
            <div class="hive-node-pill" style="${pillBorder}">
              <span class="hive-pill-dot" style="background:${sc.main};"></span>
              <span class="mono">${escapeHtml(shortName)}</span>
            </div>
          </div>
        `;
      })
      .join('')}
  `;

  const edgeGroup = document.getElementById('hive-edge-group');
  const drawSteadyEdges = () => {
    if (!edgeGroup) return;
    const html = [];
    workers.forEach((w, idx) => {
      const phys = graphPhysics.nodes.get(w.name);
      if (!phys) return;
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const norm = normalizeAvatarStatus(eff);
      const sc = statusPalette(eff);
      const isRun = norm === 'running';
      const isHov = graphPhysics.hoveredName === w.name;
      const dx = phys.x - cx;
      const dy = phys.y - cy;
      const bend = (idx % 2 === 0 ? 1 : -1) * 0.14;
      const qx = (cx + phys.x) / 2 - dy * bend;
      const qy = (cy + phys.y) / 2 + dx * bend;
      const dashAttr =
        eff === 'stopping'
          ? 'stroke-dasharray="4 4"'
          : norm === 'failed'
            ? 'stroke-dasharray="5 5"'
            : norm === 'interrupted'
              ? 'stroke-dasharray="3 5"'
              : '';
      html.push(
        `<path d="M ${cx} ${cy} Q ${qx.toFixed(1)} ${qy.toFixed(1)}, ${phys.x.toFixed(1)} ${phys.y.toFixed(1)}" fill="none" stroke="${sc.main}" stroke-width="${isHov ? '2.2' : isRun ? '1.6' : '1.25'}" opacity="${isHov ? '1' : isRun ? '0.78' : '0.46'}" ${dashAttr} />`,
      );
    });
    edgeGroup.innerHTML = html.join('');
  };
  drawSteadyEdges();

  // Steady hover + smooth pointer drag + click to open worker chat window
  dom.graphStage.querySelectorAll('[data-hive-node]').forEach((el) => {
    const name = el.dataset.hiveNode;
    el.addEventListener('pointerenter', () => {
      graphPhysics.hoveredName = name;
      drawSteadyEdges();
    });
    el.addEventListener('pointerleave', () => {
      graphPhysics.hoveredName = null;
      drawSteadyEdges();
    });
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const phys = graphPhysics.nodes.get(name);
      if (!phys) return;
      const startClientX = e.clientX;
      const startClientY = e.clientY;
      const startX = phys.x;
      const startY = phys.y;
      let moved = false;

      const onMove = (ev) => {
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (Math.hypot(dx, dy) > 5) moved = true;
        phys.x = Math.max(52, Math.min(W - 52, startX + dx));
        phys.y = Math.max(46, Math.min(H - 46, startY + dy));
        phys.dragged = true;
        el.style.left = `${phys.x.toFixed(1)}px`;
        el.style.top = `${phys.y.toFixed(1)}px`;
        el.classList.toggle('tip-below', phys.y < 140);
        drawSteadyEdges();
      };
      const onUp = () => {
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
        if (!moved) jumpToWorkerChat(name);
      };
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });
  });
}

// =========================================================================
// CODEX DEVICE & QUOTA STATUS (Topbar Pill + Settings Card #1)
// =========================================================================
function formatDateShortYmd(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatResetRelative(isoStr, loc) {
  if (!isoStr) return '';
  const targetMs = Date.parse(isoStr);
  if (!Number.isFinite(targetMs)) return '';
  const diffMin = Math.round((targetMs - Date.now()) / 60000);
  if (diffMin <= 1) return t(loc, 'codexResetSoon');
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  const mins = diffMin % 60;
  if (loc === 'en') {
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
  }
  if (days > 0) return `${days}天${hours > 0 ? ` ${hours}小时` : ''}后`;
  if (hours > 0) return `${hours}小时${mins > 0 ? ` ${mins}分` : ''}后`;
  return `${mins}分钟后`;
}

function formatQuotaWindowName(win, loc) {
  if (!win) return '';
  if (win.kind === '5h') return t(loc, 'codexWin5h');
  if (win.kind === '7d') return t(loc, 'codexWin7d');
  const hrs = Math.max(1, Math.round((win.windowMinutes || 60) / 60));
  return t(loc, 'codexWinCustom', { hours: hrs });
}

function quotaToneClass(win, quotaObj) {
  const limitReached =
    Boolean(quotaObj?.rateLimitReachedType) ||
    Boolean(quotaObj?.spendControlReached) ||
    quotaObj?.ordinaryUsageAllowed === false;
  if (limitReached || (win && win.remainingPercent <= 5)) return 'is-danger';
  if (win && win.remainingPercent <= 20) return 'is-warn';
  return '';
}

function patchHomeQuotaPill() {
  if (!state.mounted || !dom.homeQuotaPill) return;
  const cs = state.dashboard?.codexStatus;
  if (!cs) {
    dom.homeQuotaPill.hidden = true;
    return;
  }
  const loc = getLocale();
  const acc = cs.account || {};
  const quota = cs.quota || {};
  const windows = Array.isArray(quota.windows) ? quota.windows : [];
  const win5h = windows.find((w) => w.kind === '5h') || null;
  const win7d = windows.find((w) => w.kind === '7d') || null;

  let text = '';
  let tone = '';
  const tipLines = [];

  if (!acc.loggedIn) {
    text = t(loc, 'codexTopbarNoAuth');
    tone = 'is-danger';
    tipLines.push(t(loc, 'codexAlertAuthMissing'));
  } else if (win5h && win7d) {
    text = t(loc, 'codexTopbarBoth', { p5: win5h.remainingPercent, p7: win7d.remainingPercent });
    const worst = win5h.remainingPercent <= win7d.remainingPercent ? win5h : win7d;
    tone = quotaToneClass(worst, quota);
  } else if (win7d) {
    text = t(loc, 'codexTopbar7d', { pct: win7d.remainingPercent });
    tone = quotaToneClass(win7d, quota);
  } else if (win5h) {
    text = t(loc, 'codexTopbar5h', { pct: win5h.remainingPercent });
    tone = quotaToneClass(win5h, quota);
  } else if (windows.length > 0) {
    text = t(loc, 'codexTopbarCustom', { pct: windows[0].remainingPercent });
    tone = quotaToneClass(windows[0], quota);
  } else if (acc.planType) {
    text = String(acc.planType).toUpperCase();
  } else {
    dom.homeQuotaPill.hidden = true;
    return;
  }

  for (const w of windows) {
    const name = formatQuotaWindowName(w, loc);
    const resetRel = formatResetRelative(w.resetsAt, loc);
    const resetAt = formatPlanTimeShort(w.resetsAt);
    const resetPart = resetRel
      ? ` · ${t(loc, 'codexResetIn', { rel: resetRel, at: resetAt })}`
      : '';
    tipLines.push(
      `${name}: ${t(loc, 'codexRemainingLabel', { pct: w.remainingPercent })} (${t(loc, 'codexUsedLabel', { pct: w.usedPercent })})${resetPart}`,
    );
  }
  if (acc.email) tipLines.push(`${acc.planType ? `[${String(acc.planType).toUpperCase()}] ` : ''}${acc.email}`);
  tipLines.push(t(loc, 'codexTopbarTitleHint'));

  dom.homeQuotaPill.hidden = false;
  dom.homeQuotaPill.className = `home-quota-pill dala-trans${tone ? ` ${tone}` : ''}`;
  dom.homeQuotaText.textContent = text;
  dom.homeQuotaPill.title = tipLines.join('\n');
}

function patchCodexStatusCard() {
  if (!state.mounted || !dom.cardCodexStatus) return;
  const loc = getLocale();
  const cs = state.dashboard?.codexStatus;

  const isBusy = state.codexRefreshing || Boolean(cs?.refreshing);
  dom.btnRefreshCodex.disabled = isBusy;
  dom.btnRefreshCodex.textContent = isBusy
    ? t(loc, 'codexRefreshingBtn')
    : `↻ ${t(loc, 'codexRefreshBtn')}`;

  if (!cs) {
    dom.codexSourceBadge.className = 'codex-source-badge';
    dom.codexSourceBadge.textContent = t(loc, 'codexSourceSyncing');
    dom.codexAccountBar.innerHTML = `<span class="tiny">${escapeHtml(t(loc, 'codexSourceSyncing'))}</span>`;
    dom.codexQuotaGrid.innerHTML = '';
    dom.codexAlertsStack.hidden = true;
    dom.codexDevicePills.innerHTML = '';
    return;
  }

  const acc = cs.account || {};
  const quota = cs.quota || {};
  const dev = cs.device || {};
  const alerts = Array.isArray(cs.alerts) ? cs.alerts : [];

  // Source badge
  if (isBusy) {
    dom.codexSourceBadge.className = 'codex-source-badge';
    dom.codexSourceBadge.innerHTML = `<span class="spin-ring" style="width:10px;height:10px;"></span><span>${escapeHtml(t(loc, 'codexSourceSyncing'))}</span>`;
  } else if (cs.source === 'live') {
    const tStr = formatShortTime(cs.fetchedAt);
    dom.codexSourceBadge.className = 'codex-source-badge is-live';
    dom.codexSourceBadge.textContent = `● ${t(loc, 'codexSourceLive')}${tStr ? ` · ${tStr}` : ''}`;
  } else {
    const tStr = formatPlanTimeShort(cs.fetchedAt);
    dom.codexSourceBadge.className = 'codex-source-badge';
    dom.codexSourceBadge.textContent = `◌ ${t(loc, 'codexSourceCache')}${tStr ? ` · ${tStr}` : ''}`;
  }

  // Account & Plan bar (full unmasked email per user preference)
  const planLabel = acc.planType
    ? String(acc.planType).toUpperCase()
    : acc.authMode === 'api_key'
      ? 'API KEY'
      : acc.loggedIn
        ? 'CODEX'
        : t(loc, 'codexAuthNone');
  const authText =
    acc.authMode === 'chatgpt'
      ? t(loc, 'codexAuthChatgpt')
      : acc.authMode === 'api_key'
        ? t(loc, 'codexAuthApiKey')
        : t(loc, 'codexAuthNone');
  const subDate = formatDateShortYmd(acc.subscriptionActiveUntil);

  dom.codexAccountBar.innerHTML = `
    <div class="codex-account-left">
      <span class="codex-plan-pill">${escapeHtml(planLabel)}</span>
      ${acc.email ? `<span class="codex-email-text">${escapeHtml(acc.email)}</span>` : ''}
      ${acc.workspaceName ? `<span class="meta-pill">${escapeHtml(acc.workspaceName)}</span>` : ''}
      <span class="tiny">${escapeHtml(authText)}</span>
    </div>
    ${subDate ? `<span class="tiny mono">${escapeHtml(t(loc, 'codexSubUntil', { date: subDate }))}</span>` : ''}
  `;

  // Quota windows + any extra model-specific limit buckets
  const windows = Array.isArray(quota.windows) ? quota.windows : [];
  const extraLimits = Array.isArray(quota.extraLimits) ? quota.extraLimits : [];
  const allTiles = [];

  const renderTileHtml = (title, win) => {
    const tone = quotaToneClass(win, quota);
    const resetRel = formatResetRelative(win.resetsAt, loc);
    const resetAt = formatPlanTimeShort(win.resetsAt);
    const resetText = resetRel
      ? t(loc, 'codexResetIn', { rel: resetRel, at: resetAt })
      : resetAt
        ? t(loc, 'codexResetAt', { at: resetAt })
        : '';
    return `
      <div class="quota-tile ${tone}">
        <div class="quota-tile-top">
          <span class="quota-tile-name">${escapeHtml(title)}</span>
          <span class="quota-tile-pct">${escapeHtml(t(loc, 'codexRemainingLabel', { pct: win.remainingPercent }))}</span>
        </div>
        <div class="quota-bar-track">
          <div class="quota-bar-fill" style="width:${win.remainingPercent}%;"></div>
        </div>
        <div class="quota-tile-foot">
          <span>${escapeHtml(t(loc, 'codexUsedLabel', { pct: win.usedPercent }))}</span>
          <span>${escapeHtml(resetText)}</span>
        </div>
      </div>
    `;
  };

  for (const w of windows) {
    allTiles.push(renderTileHtml(formatQuotaWindowName(w, loc), w));
  }
  for (const ex of extraLimits) {
    for (const w of ex.windows || []) {
      allTiles.push(renderTileHtml(`${ex.limitName} · ${formatQuotaWindowName(w, loc)}`, w));
    }
  }

  dom.codexQuotaGrid.innerHTML = allTiles.length
    ? allTiles.join('')
    : `<div class="tiny" style="padding:4px 2px;">${escapeHtml(t(loc, 'codexNoQuotaData'))}</div>`;

  // Tiered reminder alerts (shown ONLY when an anomaly or threshold alert exists)
  if (alerts.length === 0) {
    dom.codexAlertsStack.hidden = true;
    dom.codexAlertsStack.innerHTML = '';
  } else {
    dom.codexAlertsStack.hidden = false;
    dom.codexAlertsStack.innerHTML = alerts
      .map((a) => {
        const cls =
          a.severity === 'danger' ? 'is-danger' : a.severity === 'warn' ? 'is-warn' : '';
        const icon = a.severity === 'danger' ? '✕' : a.severity === 'warn' ? '!' : 'ℹ';
        let msg = '';
        if (a.code === 'auth_missing') {
          msg = t(loc, 'codexAlertAuthMissing');
        } else if (a.code === 'quota_critical') {
          const winName = formatQuotaWindowName({ kind: a.windowKind }, loc);
          const resetStr = formatResetRelative(a.resetsAt, loc) || formatPlanTimeShort(a.resetsAt) || '—';
          msg = t(loc, 'codexAlertQuotaCritical', {
            win: winName,
            pct: a.remainingPercent ?? 0,
            reset: resetStr,
          });
        } else if (a.code === 'quota_low') {
          const winName = formatQuotaWindowName({ kind: a.windowKind }, loc);
          const resetStr = formatResetRelative(a.resetsAt, loc) || formatPlanTimeShort(a.resetsAt) || '—';
          msg = t(loc, 'codexAlertQuotaLow', {
            win: winName,
            pct: a.remainingPercent ?? 0,
            reset: resetStr,
          });
        } else if (a.code === 'models_cache_missing') {
          msg = t(loc, 'codexAlertCacheMissing');
        } else if (a.code === 'disk_low') {
          msg = t(loc, 'codexAlertDiskLow', { gb: a.freeGb ?? 0 });
        } else if (a.code === 'offline_fallback') {
          msg = t(loc, 'codexAlertOffline', { err: a.detail || 'offline' });
        }
        return `<div class="codex-alert-banner ${cls}"><span>${icon}</span><span>${escapeHtml(msg)}</span></div>`;
      })
      .join('');
  }

  // Compact Device & Runtime Pills
  const pills = [];
  if (dev.cliVersion) pills.push(t(loc, 'codexCliLabel', { ver: dev.cliVersion }));
  if (dev.modelsCacheExists) {
    const mcTime = formatPlanTimeShort(dev.modelsCacheFetchedAt);
    pills.push(
      `${t(loc, 'codexCacheLabel', { count: dev.modelsCount || 0 })}${mcTime ? ` · ${mcTime}` : ''}`,
    );
  }
  if (typeof dev.diskFreeBytes === 'number' && dev.diskFreeBytes > 0) {
    const gb = (dev.diskFreeBytes / (1024 * 1024 * 1024)).toFixed(1);
    pills.push(t(loc, 'codexDiskLabel', { gb }));
  }
  if (quota.credits?.unlimited) {
    pills.push(t(loc, 'codexCreditsUnlimited'));
  } else if (quota.credits?.hasCredits || Number(quota.credits?.balance || 0) > 0) {
    pills.push(t(loc, 'codexCreditsBalance', { val: quota.credits.balance }));
  }
  if (quota.resetCreditsCount > 0) {
    pills.push(t(loc, 'codexResetCredits', { count: quota.resetCreditsCount }));
  }
  if (dev.localModel) {
    pills.push(
      t(loc, 'codexLocalDefaultLabel', {
        val: dev.localEffort ? `${dev.localModel} · ${dev.localEffort}` : dev.localModel,
      }),
    );
  }
  if (dev.localSandbox) {
    pills.push(t(loc, 'codexSandboxLabel', { val: dev.localSandbox }));
  }
  if (dev.modelProvider) {
    pills.push(t(loc, 'codexProviderLabel', { val: dev.modelProvider }));
  } else if (acc.backendOrigin) {
    pills.push(
      t(loc, 'codexOriginLabel', {
        val: String(acc.backendOrigin).replace(/^https?:\/\//i, ''),
      }),
    );
  }
  if (dev.proxyConfigured) {
    pills.push(t(loc, 'codexProxyLabel'));
  }

  dom.codexDevicePills.innerHTML = pills
    .map((p) => `<span class="meta-pill">${escapeHtml(p)}</span>`)
    .join('');
}

async function refreshCodexStatusAction(isManual = true) {
  if (state.codexRefreshing) return;
  state.codexRefreshing = true;
  patchCodexStatusCard();
  try {
    const res = await app.callServerTool({
      name: 'app_refresh_codex_status',
      arguments: {},
    });
    const cs = res?.structuredContent?.codexStatus;
    if (cs && state.dashboard) {
      state.dashboard.codexStatus = cs;
      patchHomeHeader();
      patchCodexStatusCard();
      if (isManual) {
        const loc = getLocale();
        showToast(
          t(loc, cs.source === 'live' ? 'toastCodexRefreshed' : 'toastCodexRefreshFallback'),
          cs.source === 'live' ? 'success' : 'warn',
        );
      }
    }
  } catch {
    if (isManual) {
      showToast(t(getLocale(), 'toastCodexRefreshFallback'), 'warn');
    }
  } finally {
    state.codexRefreshing = false;
    patchCodexStatusCard();
  }
}

// =========================================================================
// SCREEN B: SETTINGS VIEW (Codex Status + Policy + Coupled Models + Reclaim)
// =========================================================================
function patchSettingsView(animateModels = false) {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const s = state.dashboard.settings || {};
  const approval = s.defaultApprovalMode || 'confirm';
  const selection = s.modelSelectionMode || 'global_fixed';

  patchCodexStatusCard();

  dom.btnApprovalConfirm.className = `pill-seg-btn dala-trans${approval === 'confirm' ? ' active-ok' : ''}`;
  dom.btnApprovalConfirm.textContent = `${approval === 'confirm' ? '✓ ' : ''}${t(loc, 'approvalConfirm')}`;
  dom.btnApprovalAuto.className = `pill-seg-btn dala-trans${approval === 'auto' ? ' active-ok' : ''}`;
  dom.btnApprovalAuto.textContent = `${approval === 'auto' ? '✓ ' : ''}${t(loc, 'approvalAuto')}`;

  dom.btnSelectionGlobal.className = `pill-seg-btn dala-trans${selection === 'global_fixed' ? ' active-iris' : ''}`;
  dom.btnSelectionGlobal.textContent = `${selection === 'global_fixed' ? '✓ ' : ''}${t(loc, 'selectionGlobal')}`;
  dom.btnSelectionAgent.className = `pill-seg-btn dala-trans${selection === 'agent_auto' ? ' active-iris' : ''}`;
  dom.btnSelectionAgent.textContent = `${selection === 'agent_auto' ? '✓ ' : ''}${t(loc, 'selectionAgent')}`;

  patchModelsIncremental(animateModels);
  patchReclaimSettings();
}

function patchModelsIncremental(animate = false) {
  if (!state.mounted) return;
  const loc = getLocale();
  if (!state.dashboard) {
    dom.modelsEmpty.textContent = t(loc, 'modelsLoading');
    dom.modelsEmpty.hidden = false;
    dom.modelsSurface.hidden = true;
    return;
  }

  const allGroups = state.dashboard.catalog?.groups || [];
  const s = state.dashboard.settings || {};
  if (!allGroups.length) {
    dom.modelsEmpty.textContent = t(loc, 'modelsEmpty');
    dom.modelsEmpty.hidden = false;
    dom.modelsSurface.hidden = true;
    return;
  }

  dom.modelsEmpty.hidden = true;
  dom.modelsSurface.hidden = false;

  const isAgentMode = s.modelSelectionMode === 'agent_auto';
  const visibleGroup = allGroups.find((g) => !g.hidden);
  const hiddenGroup = allGroups.find((g) => g.hidden);
  const orderedGroups = [visibleGroup, hiddenGroup].filter(Boolean);
  const { set: allowedSet, slugs: allowedSlugs, visibleCount } = getEffectiveAgentAllowedSet();

  const visibleModels = visibleGroup?.models || [];
  const hiddenModels = hiddenGroup?.models || [];
  const visSelected = visibleModels.filter((m) => allowedSet.has(m.slug)).length;
  const hidSelected = hiddenModels.filter((m) => allowedSet.has(m.slug)).length;

  if (isAgentMode) {
    dom.modelsSectionTitle.textContent =
      hidSelected > 0
        ? t(loc, 'agentPoolCountWithHidden', {
            selected: allowedSlugs.length,
            visibleSelected: visSelected,
            total: visibleCount,
            hidden: hidSelected,
          })
        : t(loc, 'agentPoolCount', { selected: visSelected, total: visibleCount });
    dom.modelsSectionHint.textContent = t(loc, 'agentPoolHint');
    dom.btnSelectAllVisible.hidden = false;
  } else {
    const defEntry = findCatalogModelBySlug(s.defaultCodexModel);
    dom.modelsSectionTitle.textContent = t(loc, 'globalDefaultTitle', {
      model: defEntry?.displayName || s.defaultCodexModel || 'gpt-6.2-sol',
    });
    dom.modelsSectionHint.textContent = t(loc, 'globalDefaultHint');
    dom.btnSelectAllVisible.hidden = true;
  }

  const existingGroups = new Map();
  for (const el of dom.modelsGroupsList.children) {
    if (el.dataset?.groupKey) existingGroups.set(el.dataset.groupKey, el);
  }
  const keepGroupKeys = new Set();

  for (const g of orderedGroups) {
    const gKey = g.hidden ? '__hidden__' : '__visible__';
    keepGroupKeys.add(gKey);

    let groupEl = existingGroups.get(gKey);
    if (!groupEl) {
      const isOpen = state.openGroups.has(gKey);
      groupEl = document.createElement('div');
      groupEl.className = `group-acc${isOpen ? ' is-open' : ''}`;
      groupEl.dataset.groupKey = gKey;
      groupEl.innerHTML = `
        <button type="button" class="group-acc-head dala-trans" aria-expanded="${isOpen ? 'true' : 'false'}">
          <span class="group-head-left">
            <span class="group-caret" aria-hidden="true">▸</span>
            <span class="group-title-text"></span>
          </span>
          <span class="chip group-count-chip"></span>
        </button>
        <div class="collapse-wrap${isOpen ? ' is-open' : ''}" aria-hidden="${isOpen ? 'false' : 'true'}">
          <div class="collapse-inner">
            <div class="group-rows"></div>
          </div>
        </div>
      `;
      dom.modelsGroupsList.appendChild(groupEl);
    }

    groupEl.querySelector('.group-title-text').textContent = g.hidden
      ? t(loc, 'groupHidden')
      : t(loc, 'groupVisible');
    const selectedInGroup = isAgentMode
      ? g.models.filter((m) => allowedSet.has(m.slug)).length
      : 0;
    const countChip = groupEl.querySelector('.group-count-chip');
    countChip.textContent =
      isAgentMode && (!g.hidden || selectedInGroup > 0)
        ? `${selectedInGroup}/${g.models.length}`
        : String(g.models.length);
    countChip.classList.toggle('ok', isAgentMode && selectedInGroup > 0);

    const rowsHost = groupEl.querySelector('.group-rows');
    const existingRows = new Map();
    for (const row of rowsHost.children) {
      if (row.dataset?.modelSlug) existingRows.set(row.dataset.modelSlug, row);
    }
    const keepSlugs = new Set();

    for (const m of g.models) {
      keepSlugs.add(m.slug);
      const isDef = m.slug === s.defaultCodexModel;
      const isAllowed = allowedSet.has(m.slug);
      const isChecked = isAgentMode ? isAllowed : isDef;
      const currentEff = s.defaultCodexEffort || 'high';

      let row = existingRows.get(m.slug);
      if (!row) {
        row = document.createElement('div');
        row.className = 'model-row dala-trans';
        row.dataset.modelSlug = m.slug;
        row.tabIndex = 0;
        row.innerHTML = `
          <div class="model-row-top">
            <div class="model-row-names">
              <span class="model-name-text"></span>
              <span class="model-slug-text"></span>
            </div>
            <span class="check-badge dala-trans" aria-hidden="true">✓</span>
          </div>
          <div class="effort-strip"></div>
        `;
        rowsHost.appendChild(row);
      }

      row.classList.toggle('is-selected', isChecked);
      row.setAttribute('role', isAgentMode ? 'checkbox' : 'radio');
      row.setAttribute('aria-checked', isChecked ? 'true' : 'false');
      row.title = isAgentMode
        ? t(loc, 'rowToggleAgentTitle', { model: m.displayName })
        : t(loc, 'rowSelectGlobalTitle', { model: m.displayName });

      row.querySelector('.model-name-text').textContent = m.displayName;
      row.querySelector('.model-slug-text').textContent = m.slug;
      row.querySelector('.check-badge').classList.toggle('checked', isChecked);

      const effortsInteractive = !isAgentMode || isChecked;
      const rowAgentEffort = s.agentModelEfforts?.[m.slug] || 'auto';
      const allEffortKeys = ['auto', ...m.supportedEfforts];
      const strip = row.querySelector('.effort-strip');
      const existingEffBtns = new Map();
      for (const eb of strip.children) {
        if (eb.dataset?.effort) existingEffBtns.set(eb.dataset.effort, eb);
      }
      const keepEffs = new Set();
      for (const eff of allEffortKeys) {
        keepEffs.add(eff);
        let eb = existingEffBtns.get(eff);
        if (!eb) {
          eb = document.createElement('button');
          eb.type = 'button';
          eb.dataset.action = 'pick-effort';
          eb.dataset.busyLock = '1';
          eb.dataset.slug = m.slug;
          eb.dataset.effort = eff;
          strip.appendChild(eb);
        }
        const label = formatEffortLabel(loc, eff);
        eb.textContent = label;
        const isActiveEff = isAgentMode
          ? isChecked && eff === rowAgentEffort
          : isDef && eff === currentEff;
        const classes = ['effort-tag', 'dala-trans'];
        if (!effortsInteractive) classes.push('is-readonly');
        else if (isActiveEff) classes.push('active');
        eb.className = classes.join(' ');
        eb.dataset.lockedDisabled = effortsInteractive ? '0' : '1';
        eb.disabled = !effortsInteractive || state.busy;
        eb.title = effortsInteractive
          ? t(loc, isAgentMode ? 'pickAgentEffortTitle' : 'pickEffortTitle', {
              model: m.displayName,
              effort: label,
            })
          : '';
      }
      for (const [eff, eb] of existingEffBtns) {
        if (!keepEffs.has(eff)) eb.remove();
      }
    }
    for (const [slug, row] of existingRows) {
      if (!keepSlugs.has(slug)) row.remove();
    }
  }
  for (const [gKey, el] of existingGroups) {
    if (!keepGroupKeys.has(gKey)) el.remove();
  }

  if (animate) playEnter(dom.modelsBodyWrap);
}

function patchReclaimSettings() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const s = state.dashboard.settings || {};
  const stats = state.dashboard.reclaimStats || {
    reclaimableSessions: 0,
    reclaimableWorktrees: 0,
    dirtyWorktrees: 0,
    reclaimablePlans: 0,
    isReclaiming: false,
    lastReclaimAt: null,
  };

  dom.rcLast.textContent = stats.lastReclaimAt
    ? t(loc, 'reclaimLastRun', { time: formatPlanTimeShort(stats.lastReclaimAt) })
    : t(loc, 'reclaimLastNever');

  dom.rcSess.textContent = t(loc, 'reclaimStatSessions', {
    count: stats.reclaimableSessions || 0,
  });
  dom.rcWt.textContent = t(loc, 'reclaimStatWorktrees', {
    count: stats.reclaimableWorktrees || 0,
  });

  const dirtyCount = stats.dirtyWorktrees || 0;
  dom.rcDirty.hidden = dirtyCount === 0;
  if (dirtyCount > 0) {
    dom.rcDirty.textContent = t(loc, 'reclaimStatDirty', { count: dirtyCount });
  } else if (state.reclaimPending === 'dirty') {
    state.reclaimPending = null;
  }

  const autoOn = s.autoReclaimEnabled !== false;
  dom.btnRcAutoOn.className = `pill-seg-btn dala-trans${autoOn ? ' active-iris' : ''}`;
  dom.btnRcAutoOff.className = `pill-seg-btn dala-trans${!autoOn ? ' active-iris' : ''}`;

  const ttlHours = Number(s.reclaimTtlHours) || 4;
  dom.screenSettings.querySelectorAll('[data-reclaim-ttl]').forEach((btn) => {
    const active = Number(btn.dataset.reclaimTtl) === ttlHours;
    btn.className = `pill-seg-btn dala-trans${active ? ' active-iris' : ''}`;
  });

  const skipDirty = s.reclaimSkipDirtyWorktrees !== false;
  dom.rowRcSkipDirty.setAttribute('aria-checked', skipDirty ? 'true' : 'false');
  dom.badgeRcSkipDirty.classList.toggle('checked', skipDirty);

  const isWorking = state.reclaiming || Boolean(stats.isReclaiming);
  dom.rcBtnSafe.disabled = isWorking;
  dom.rcBtnSafe.textContent = isWorking ? t(loc, 'reclaimRunningBtn') : t(loc, 'reclaimNowBtn');

  dom.rcBtnDirty.hidden = dirtyCount === 0;
  dom.rcBtnDirty.disabled = isWorking;
  dom.rcBtnDirty.textContent = t(loc, 'reclaimForceDirtyBtn', { count: dirtyCount });

  // Safe inline two-step confirmation accordion
  if (!state.reclaimPending || isWorking) {
    dom.rcConfirmAcc.classList.remove('is-open');
    dom.rcConfirmBox.replaceChildren(); // revoke the previous confirmation and its keyboard action
    return;
  }

  if (state.reclaimPending === 'safe') {
    dom.rcConfirmBox.className = 'reclaim-confirm-box';
    dom.rcConfirmBox.innerHTML = `
      <div style="font-weight:500;color:var(--fg);">${escapeHtml(t(loc, 'reclaimConfirmSafeTitle'))}</div>
      <div style="color:var(--fg-2);line-height:1.55;">${escapeHtml(
        t(loc, 'reclaimConfirmSafeDesc', {
          sessions: stats.reclaimableSessions || 0,
          worktrees: stats.reclaimableWorktrees || 0,
          dirty: dirtyCount,
        }),
      )}</div>
      <div style="display:flex;align-items:center;gap:8px;">
        <button type="button" id="rc-do-safe" class="dala-pill-cta dala-trans" style="padding:6px 14px;">${escapeHtml(t(loc, 'reclaimConfirmSafeBtn'))}</button>
        <button type="button" id="rc-do-cancel" class="dala-ghost-pill dala-trans" style="padding:6px 14px;">${escapeHtml(t(loc, 'confirmCancel'))}</button>
      </div>
    `;
    document.getElementById('rc-do-safe')?.addEventListener('click', () => {
      state.reclaimPending = null;
      runProactiveReclaim('safe');
    });
  } else {
    dom.rcConfirmBox.className = 'reclaim-confirm-box is-danger';
    dom.rcConfirmBox.innerHTML = `
      <div style="font-weight:500;color:var(--danger);">${escapeHtml(t(loc, 'reclaimConfirmDirtyTitle'))}</div>
      <div style="color:var(--fg);line-height:1.55;">${escapeHtml(
        t(loc, 'reclaimConfirmDirtyDesc', { count: dirtyCount }),
      )}</div>
      <div style="display:flex;align-items:center;gap:8px;">
        <button type="button" id="rc-do-dirty" class="dala-danger-pill is-solid dala-trans" style="padding:6px 14px;">${escapeHtml(t(loc, 'reclaimConfirmDirtyBtn'))}</button>
        <button type="button" id="rc-do-cancel" class="dala-ghost-pill dala-trans" style="padding:6px 14px;">${escapeHtml(t(loc, 'confirmCancel'))}</button>
      </div>
    `;
    document.getElementById('rc-do-dirty')?.addEventListener('click', () => {
      state.reclaimPending = null;
      runProactiveReclaim('dirty');
    });
  }
  document.getElementById('rc-do-cancel')?.addEventListener('click', () => {
    state.reclaimPending = null;
    patchReclaimSettings();
  });
  dom.rcConfirmAcc.classList.add('is-open');
}

// =========================================================================
// SERVER ACTIONS & SMART POLLING
// =========================================================================
async function runProactiveReclaim(mode = 'safe') {
  if (state.reclaiming) return;
  state.reclaiming = true;
  patchReclaimSettings();

  const dirtyOnly = mode === 'dirty' || mode === true;
  try {
    const args = dirtyOnly
      ? {
          forceDirtyWorktrees: true,
          dirtyWorktreesOnly: true,
        }
      : {
          forceAllFinished: true,
          forceDirtyWorktrees: false,
        };
    if (state.dashboard?.activePlan?.id) {
      args.protectPlanId = state.dashboard.activePlan.id;
    }
    const res = await app.callServerTool({
      name: 'codex_reclaim_resources',
      arguments: args,
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || 'Reclaim failed');

    const sc = res?.structuredContent;
    const loc = getLocale();
    if (sc?.reclaimStats && state.dashboard) {
      state.dashboard.reclaimStats = sc.reclaimStats;
    }
    const s = sc?.summary;
    if (s) {
      const totalCleaned =
        (s.reclaimedSessions || 0) + (s.reclaimedWorktrees || 0) + (s.reclaimedPlans || 0);
      if (totalCleaned === 0 && (s.skippedDirtyWorktrees || 0) === 0) {
        showToast(t(loc, 'toastReclaimNothing'), 'info');
      } else if ((s.skippedDirtyWorktrees || 0) > 0) {
        showToast(
          t(loc, 'toastReclaimDoneDirtySkipped', {
            sessions: s.reclaimedSessions || 0,
            worktrees: s.reclaimedWorktrees || 0,
            dirty: s.skippedDirtyWorktrees || 0,
          }),
          'warn',
        );
      } else {
        showToast(
          t(loc, 'toastReclaimDone', {
            sessions: s.reclaimedSessions || 0,
            worktrees: s.reclaimedWorktrees || 0,
            plans: s.reclaimedPlans || 0,
          }),
          'success',
        );
      }
    }
    await loadState(true);
  } catch (err) {
    showToast(t(getLocale(), 'toastReclaimFailed', { error: err?.message || err }), 'error');
  } finally {
    state.reclaiming = false;
    patchReclaimSettings();
  }
}

async function sendFollowupAction(planId, workerName) {
  const key = `${planId}:${workerName}`;
  if (state.sendingFollowups.has(key)) return;
  const activePlan = state.dashboard?.activePlan;
  if (activePlan?.id === planId) {
    const curSt = (state.dashboard?.workerStates || []).find((x) => x.workerName === workerName);
    const curEff = getWorkerEffectiveStatus(activePlan, curSt);
    if (curEff === 'running' || curEff === 'stopping') return;
  }
  const draft = String(state.followupDrafts.get(key) || '').trim();
  if (!draft) return;

  state.sendingFollowups.add(key);
  patchFeedSubView(false);

  try {
    const res = await app.callServerTool({
      name: 'codex_worker_send',
      arguments: { planId, workerName, message: draft },
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || 'Follow-up failed');
    state.followupDrafts.set(key, '');
    const ta = document.getElementById('native-composer-input');
    if (ta && dom.boardFooter.dataset.composerKey === key) ta.value = '';
    showToast(t(getLocale(), 'toastFollowupSent', { name: workerName }), 'success');
    await loadState(true);
  } catch (err) {
    showToast(t(getLocale(), 'toastFollowupFailed', { error: err?.message || err }), 'error');
  } finally {
    state.sendingFollowups.delete(key);
    patchFeedSubView(false);
  }
}

async function stopWorkerAction(planId, workerName) {
  const stopKey = `${planId}:${workerName || '__all__'}`;
  if (state.stoppingKeys.has(stopKey)) return;
  state.stoppingKeys.add(stopKey);
  patchMonitorViews();

  try {
    const args = { planId };
    if (workerName) args.workerName = workerName;
    const res = await app.callServerTool({
      name: 'codex_worker_stop',
      arguments: args,
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || 'Stop failed');
    const loc = getLocale();
    showToast(
      workerName ? t(loc, 'toastWorkerStopped', { name: workerName }) : t(loc, 'toastAllStopped'),
      'info',
    );
    await loadState(true);
  } catch (err) {
    showToast(t(getLocale(), 'toastStopFailed', { error: err?.message || err }), 'error');
  } finally {
    state.stoppingKeys.delete(stopKey);
    patchMonitorViews();
  }
}

async function saveSettingsPatch(patch, okMsgBuilder, animateModels = false) {
  setBusy(true);
  try {
    const res = await app.callServerTool({
      name: 'codex_set_settings',
      arguments: patch,
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || 'Save failed');
    if (res?.structuredContent?.settings && state.dashboard) {
      state.dashboard.settings = res.structuredContent.settings;
      if (res.structuredContent.effectiveAgentAllowedModels) {
        state.dashboard.effectiveAgentAllowedModels =
          res.structuredContent.effectiveAgentAllowedModels;
      }
      patchStaticI18n();
      patchSettingsView(animateModels);
      patchMonitorViews();
    }
    const loc = getLocale();
    const msg = typeof okMsgBuilder === 'function' ? okMsgBuilder(loc) : okMsgBuilder;
    if (msg) showToast(msg, 'success');
  } catch (err) {
    showToast(t(getLocale(), 'toastSaveFailed', { error: err?.message || err }), 'error');
  } finally {
    setBusy(false);
  }
}

function patchAll() {
  mountShellOnce();
  patchStaticI18n();
  patchSettingsView(false);
  patchMonitorViews();
}

function hasActiveRunningWork(sc) {
  if (!sc?.activePlan) return false;
  const workerStates = sc.workerStates || [];
  if (
    workerStates.some(
      (w) => w.status === 'running' || w.status === 'pending' || w.status === 'stopping',
    )
  ) {
    return true;
  }
  const workers = Array.isArray(sc.activePlan.workers) ? sc.activePlan.workers : [];
  return workers.some((w) => {
    const st = workerStates.find((x) => x.workerName === w.name);
    const eff = getWorkerEffectiveStatus(sc.activePlan, st);
    return eff === 'running' || eff === 'pending' || eff === 'stopping';
  });
}

function scheduleSmartPoll() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  // ZERO polling when idle! Only poll while workers in the displayed plan are actively running.
  if (hasActiveRunningWork(state.dashboard)) {
    state.pollTimer = setTimeout(() => loadState(true), 1500);
  }
}

function buildScopedArgs() {
  const selectedPlanId =
    state.selectedPlanId || (state.isGlobalView ? state.selectedGlobalPlanId : null);
  if (state.boundConversationId) {
    return selectedPlanId
      ? { conversationId: state.boundConversationId, planId: selectedPlanId }
      : { conversationId: state.boundConversationId };
  }
  if (selectedPlanId) {
    return { planId: selectedPlanId };
  }
  if (state.boundPlanId) return { planId: state.boundPlanId };
  return {};
}

let dashboardRequestId = 0;
async function loadState(isSilent = false, isMissingFallback = false) {
  const requestId = ++dashboardRequestId;
  try {
    const res = await app.callServerTool({
      name: 'app_get_dashboard_state',
      arguments: buildScopedArgs(),
    });
    const sc = res?.structuredContent;
    if (requestId !== dashboardRequestId || !sc) return;

    state.dashboard = sc;
    if (!state.isGlobalView && sc.boundConversationId && !state.boundConversationId) {
      state.boundConversationId = sc.boundConversationId;
    }
    if (sc.activePlan?.id) {
      state.boundPlanId = sc.activePlan.id;
      if (state.isGlobalView) {
        state.selectedGlobalPlanId = sc.activePlan.id;
        state.selectedPlanId = sc.activePlan.id;
      }
    }

    // In left-sidebar Global View ONLY (strictly never aux_pane), recover cleanly when the
    // selected plan was reclaimed by switching to the most recent remaining plan (with loop guard).
    if (state.isGlobalView && sc.requestedPlanMissing && !sc.activePlan) {
      const stalePlanId =
        state.selectedPlanId || state.selectedGlobalPlanId || state.boundPlanId || null;
      state.selectedPlanId = null;
      state.selectedGlobalPlanId = null;
      state.boundPlanId = null;
      state.boardFilter = 'all';
      state.stopAllArmed = false;
      state.stopSingleArmed = null;
      state.expandedMembers.clear();
      if (
        !isMissingFallback &&
        Array.isArray(sc.recentPlans) &&
        sc.recentPlans.length > 0
      ) {
        const fallbackPlan =
          sc.recentPlans.find((p) => p?.id && p.id !== stalePlanId) || null;
        if (fallbackPlan?.id) {
          state.selectedGlobalPlanId = fallbackPlan.id;
          state.selectedPlanId = fallbackPlan.id;
          await loadState(true, true);
          return;
        }
      }
    }

    // In left-sidebar global view, auto-select the most recent mission (unless an explicit plan was missing)
    if (
      state.isGlobalView &&
      !sc.activePlan &&
      !sc.requestedPlanMissing &&
      Array.isArray(sc.recentPlans) &&
      sc.recentPlans.length > 0 &&
      sc.recentPlans[0].id !== state.selectedPlanId
    ) {
      state.selectedGlobalPlanId = sc.recentPlans[0].id;
      state.selectedPlanId = sc.recentPlans[0].id;
      await loadState(true, isMissingFallback);
      return;
    }

    patchAll();
    scheduleSmartPoll();

    // Instant open with local snapshot -> seamlessly upgrade to live RPC once background check finishes
    if (
      sc.codexStatus?.source === 'local_cache' &&
      sc.codexStatus?.refreshing &&
      !state.autoSyncedLiveStatus &&
      !state.codexRefreshing
    ) {
      state.autoSyncedLiveStatus = true;
      refreshCodexStatusAction(false);
    }
  } catch (err) {
    if (requestId === dashboardRequestId && !isSilent) {
      showToast(t(getLocale(), 'toastSyncFailed', { error: err?.message || err }), 'error');
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.mounted) {
    loadState(true);
  }
});

app.ontoolinput = ({ arguments: args }) => {
  state.sawToolInput = true;
  state.toolInputHadPlanId = Boolean(args?.planId);
  if (args?.conversationId) {
    if (state.boundConversationId && state.boundConversationId !== args.conversationId) {
      state.selectedPlanId = null;
      state.boundPlanId = null;
    }
    state.boundConversationId = args.conversationId;
    state.isGlobalView = false;
    document.body.classList.remove('is-global-view');
  }
  if (args?.planId) {
    state.selectedPlanId = args.planId;
    state.boundPlanId = args.planId;
  } else if (args?.conversationId) {
    state.selectedPlanId = null;
  }
  state.requestedTab = args?.tab || null;
  if (args?.tab === 'models') {
    state.userPickedScreen = true;
    setScreen('settings');
  } else if (args?.tab === 'swarm' || args?.tab === 'workers' || args?.tab === 'plan') {
    state.userPickedScreen = true;
    setScreen('home');
  }
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc?.conversationId) {
    if (state.boundConversationId && state.boundConversationId !== sc.conversationId) {
      if (!state.toolInputHadPlanId) state.selectedPlanId = null;
      state.boundPlanId = null;
    }
    state.boundConversationId = sc.conversationId;
    state.isGlobalView = false;
    document.body.classList.remove('is-global-view');
  }
  if (sc?.planId) {
    state.boundPlanId = sc.planId;
    if (!state.sawToolInput || state.toolInputHadPlanId) {
      state.selectedPlanId = sc.planId;
    }
  }
  state.sawToolInput = false;
  state.toolInputHadPlanId = false;
  // Only jump to Settings when the caller EXPLICITLY requested tab="models"
  // (prevents legacy/default server responses from hijacking Home -> Settings)
  const explicit = sc?.explicitTab || state.requestedTab;
  if (explicit === 'models') {
    state.userPickedScreen = true;
    setScreen('settings');
  } else if (explicit === 'swarm' || explicit === 'workers' || explicit === 'plan') {
    state.userPickedScreen = true;
    setScreen('home');
  }
  loadState(true);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  mountShellOnce();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() || {};
  state.isGlobalView =
    !state.boundConversationId && !caps.message && !caps.updateModelContext;
  document.body.classList.toggle('is-global-view', state.isGlobalView);

  await loadState(false);
}

init().catch((err) => {
  showToast(t(getLocale(), 'toastConnectFailed', { error: err?.message || err }), 'error');
});
