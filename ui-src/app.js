import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  formatCompactTokens,
  formatDurationMs,
  formatEffortLabel,
  normalizeLocale,
  t,
} from './i18n.js';
import { applyThemeToDocument } from './shared.js';

const app = new App({ name: 'Codex Swarm', version: '2.2.0' }, {});

const SVG_NS = 'http://www.w3.org/2000/svg';

// Minimal Zod-v3-compatible passthrough schema for Antigravity host extension RPCs
const TOGGLE_AUX_PANE_RESULT_SCHEMA = {
  safeParse: (data) => ({ success: true, data: data && typeof data === 'object' ? data : {} }),
};

const state = {
  tab: 'models', // 'models' | 'swarm'
  userPickedTab: false,
  swarmSubView: 'overview', // 'overview' | 'feed' | 'workers' | 'graph'
  lastSwarmSubView: null,
  feedSort: 'desc', // 'desc' (newest first) | 'asc' (oldest first)
  feedWorkerFilter: 'all',
  isGlobalView: false,
  selectedGlobalPlanId: null,
  boundConversationId: null,
  boundPlanId: null,
  dashboard: null,
  expandedWorkers: new Set(),
  openGroups: new Set(['__visible__']),
  followupDrafts: new Map(),
  sendingFollowups: new Set(),
  busy: false,
  reclaiming: false,
  dirtyForceArmed: false,
  dirtyForceTimer: null,
  stoppingKeys: new Set(),
  pollTimer: null,
  toasts: [],
  lastSelectionMode: null,
  lastTab: null,
  mounted: false,
};

const MAX_ACTIVE_TOASTS = 2;
const TOAST_ICONS = {
  success: '✓',
  info: '●',
  warn: '!',
  error: '×',
};

const dom = {};

function getLocale() {
  return normalizeLocale(state.dashboard?.settings?.locale);
}

function workerHueClass(workerName, planWorkers = []) {
  const idx = planWorkers.findIndex((w) => w.name === workerName);
  if (idx >= 0) return `hue-${idx % 6}`;
  let hash = 0;
  for (let i = 0; i < String(workerName || '').length; i++) {
    hash = (hash * 31 + String(workerName).charCodeAt(i)) >>> 0;
  }
  return `hue-${hash % 6}`;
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
  return `${cleanBase}${sep}${trimmed.replace(/^[.\\/]+/, '')}`;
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
    // Fall back to execCommand inside sandboxed iframe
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
      // Unsupported host (-32601) or surface without aux pane -> fall back to clipboard copy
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
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  const idx = state.toasts.indexOf(entry);
  if (idx !== -1) state.toasts.splice(idx, 1);

  const el = entry.el;
  if (!el || !el.isConnected) return;

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (entry.cleanupTimer) {
      clearTimeout(entry.cleanupTimer);
      entry.cleanupTimer = null;
    }
    el.remove();
  };

  el.addEventListener('animationend', cleanup, { once: true });
  entry.cleanupTimer = setTimeout(cleanup, 240);
  el.classList.add('is-leaving');
}

function scheduleToastDismiss(entry, ms) {
  if (entry.leaving) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.remainingMs = Math.max(150, ms);
  entry.startedAt = Date.now();
  entry.timer = setTimeout(() => dismissToast(entry), entry.remainingMs);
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
  const durationMs = tone === 'error' ? 3800 : 2400;

  const existing = state.toasts.find(
    (item) => !item.leaving && item.tone === tone && item.text === text,
  );
  if (existing) {
    existing.el.classList.remove('is-paused');
    existing.el.style.setProperty('--toast-duration', `${durationMs}ms`);
    const bar = existing.el.querySelector('.toast-progress');
    if (bar) {
      bar.style.animation = 'none';
      void bar.offsetWidth;
      bar.style.animation = '';
    }
    scheduleToastDismiss(existing, durationMs);
    return;
  }

  while (state.toasts.length >= MAX_ACTIVE_TOASTS) {
    dismissToast(state.toasts[0]);
  }

  const el = document.createElement('div');
  el.className = `toast-pill tone-${tone}`;
  el.setAttribute('role', tone === 'error' || tone === 'warn' ? 'alert' : 'status');
  el.style.setProperty('--toast-duration', `${durationMs}ms`);

  const iconEl = document.createElement('span');
  iconEl.className = 'toast-icon';
  iconEl.setAttribute('aria-hidden', 'true');
  iconEl.textContent = TOAST_ICONS[tone] || '✓';

  const msgEl = document.createElement('span');
  msgEl.className = 'toast-msg';
  msgEl.textContent = text;

  const barEl = document.createElement('span');
  barEl.className = 'toast-progress';
  barEl.setAttribute('aria-hidden', 'true');

  el.append(iconEl, msgEl, barEl);

  const entry = {
    el,
    tone,
    text,
    timer: null,
    cleanupTimer: null,
    startedAt: Date.now(),
    remainingMs: durationMs,
    paused: false,
    leaving: false,
  };

  el.addEventListener('click', () => {
    dismissToast(entry);
  });

  el.addEventListener('mouseenter', () => {
    if (entry.leaving || entry.paused) return;
    entry.paused = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.remainingMs = Math.max(
      200,
      entry.remainingMs - (Date.now() - entry.startedAt),
    );
    el.classList.add('is-paused');
  });

  el.addEventListener('mouseleave', () => {
    if (entry.leaving || !entry.paused) return;
    entry.paused = false;
    el.classList.remove('is-paused');
    scheduleToastDismiss(entry, entry.remainingMs);
  });

  state.toasts.push(entry);
  dom.toastLayer.appendChild(el);
  scheduleToastDismiss(entry, durationMs);
}

function setBusy(flag) {
  state.busy = flag;
  if (!state.mounted) return;
  dom.shell
    .querySelectorAll('[data-busy-lock="1"]')
    .forEach((el) => {
      el.disabled = flag || el.dataset.lockedDisabled === '1';
    });
}

function statusMeta(status, locale) {
  const map = {
    awaiting_approval: ['statusAwaiting', 'warn'],
    approved: ['statusApproved', 'ok'],
    launched: ['statusLaunched', 'accent'],
    cancelled: ['statusCancelled', 'warn'],
    pending: ['statusPending', 'muted'],
    running: ['statusRunning', 'accent'],
    completed: ['statusCompleted', 'ok'],
    waiting: ['statusWaiting', 'ok'],
    failed: ['statusFailed', 'danger'],
    interrupted: ['statusInterrupted', 'warn'],
  };
  const [key, tone] = map[status] || ['statusReady', 'muted'];
  return [t(locale, key), tone];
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

function jumpToWorkerDetail(workerName) {
  if (!workerName) return;
  state.expandedWorkers.add(workerName);
  state.swarmSubView = 'workers';
  patchSwarmSubViewVisibility();
  patchSwarmDashboardIncremental();
  const target = dom.workersDetailList.querySelector(
    `[data-worker-name="${CSS.escape(workerName)}"]`,
  );
  if (target) target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Mount static page skeleton ONCE — never wipes root.innerHTML afterwards
function mountShellOnce() {
  if (state.mounted) return;
  const root = document.getElementById('app');
  if (!root) return;

  root.innerHTML = `
    <div class="shell" id="cs-shell">
      <div class="topbar">
        <div class="brand">
          <span class="prism-dot"></span>
          <span id="brand-title">Codex Swarm</span>
        </div>
        <div class="topbar-right">
          <button type="button" class="lang-btn" id="btn-lang" data-busy-lock="1">EN</button>
          <button type="button" class="icon-btn" id="btn-refresh">↻</button>
        </div>
      </div>

      <div class="policy-card">
        <div class="policy-row">
          <span class="policy-label" id="lbl-approval-mode"></span>
          <div class="seg" role="radiogroup" aria-labelledby="lbl-approval-mode">
            <button type="button" class="seg-btn active" role="radio" aria-checked="true" data-approval="confirm" data-busy-lock="1" id="btn-approval-confirm"></button>
            <button type="button" class="seg-btn" role="radio" aria-checked="false" data-approval="auto" data-busy-lock="1" id="btn-approval-auto"></button>
          </div>
        </div>
        <div class="policy-row">
          <span class="policy-label" id="lbl-selection-mode"></span>
          <div class="seg" role="radiogroup" aria-labelledby="lbl-selection-mode">
            <button type="button" class="seg-btn active" role="radio" aria-checked="true" data-selection="global_fixed" data-busy-lock="1" id="btn-selection-global"></button>
            <button type="button" class="seg-btn" role="radio" aria-checked="false" data-selection="agent_auto" data-busy-lock="1" id="btn-selection-agent"></button>
          </div>
        </div>
      </div>

      <div class="tabs-row">
        <div class="subtabs" role="tablist">
          <button type="button" class="subtab-btn active" role="tab" aria-selected="true" data-tab="models" id="tab-models-btn"></button>
          <button type="button" class="subtab-btn" role="tab" aria-selected="false" data-tab="swarm" id="tab-workers-btn"></button>
        </div>
        <span class="tiny mono readout-text" id="active-default-readout"></span>
      </div>

      <div id="view-models" class="tab-panel">
        <div class="surface empty-box" id="models-empty"></div>
        <div class="surface" id="models-surface" hidden>
          <div class="pool-bar-wrap" id="agent-pool-wrap" aria-hidden="true">
            <div class="pool-bar-inner">
              <div class="agent-pool-bar" id="agent-pool-bar">
                <div class="agent-pool-top">
                  <span class="agent-pool-count" id="agent-pool-count"></span>
                  <button type="button" class="btn btn-xs" id="btn-select-all-visible" data-busy-lock="1" tabindex="-1"></button>
                </div>
                <div class="tiny agent-pool-hint" id="agent-pool-hint"></div>
              </div>
            </div>
          </div>
          <div id="models-groups-list" data-selection-mode="global_fixed"></div>
        </div>

        <div class="reclaim-card" id="reclaim-card">
          <div class="reclaim-head">
            <span class="reclaim-title" id="reclaim-card-title"></span>
            <span class="tiny mono" id="reclaim-last-run"></span>
          </div>
          <div class="reclaim-summary-bar">
            <span class="chip" id="reclaim-stat-sessions"></span>
            <span class="chip" id="reclaim-stat-worktrees"></span>
            <span class="chip warn" id="reclaim-stat-dirty" hidden></span>
          </div>
          <div class="policy-row">
            <span class="policy-label" id="lbl-reclaim-auto"></span>
            <div class="seg" role="radiogroup" aria-labelledby="lbl-reclaim-auto">
              <button type="button" class="seg-btn active" role="radio" aria-checked="true" data-reclaim-auto="on" data-busy-lock="1" id="btn-reclaim-auto-on"></button>
              <button type="button" class="seg-btn" role="radio" aria-checked="false" data-reclaim-auto="off" data-busy-lock="1" id="btn-reclaim-auto-off"></button>
            </div>
          </div>
          <div class="policy-row">
            <span class="policy-label" id="lbl-reclaim-ttl"></span>
            <div class="seg" role="radiogroup" aria-labelledby="lbl-reclaim-ttl">
              <button type="button" class="seg-btn" role="radio" aria-checked="false" data-reclaim-ttl="1" data-busy-lock="1" id="btn-reclaim-ttl-1"></button>
              <button type="button" class="seg-btn active" role="radio" aria-checked="true" data-reclaim-ttl="24" data-busy-lock="1" id="btn-reclaim-ttl-24"></button>
              <button type="button" class="seg-btn" role="radio" aria-checked="false" data-reclaim-ttl="168" data-busy-lock="1" id="btn-reclaim-ttl-168"></button>
            </div>
          </div>
          <div class="reclaim-check-row" id="row-reclaim-skip-dirty" role="checkbox" aria-checked="true" tabindex="0">
            <div class="reclaim-check-text">
              <span class="policy-label" id="lbl-reclaim-skip-dirty" style="color:var(--fg);"></span>
              <span class="tiny" id="hint-reclaim-skip-dirty"></span>
            </div>
            <span class="check-badge is-checkbox checked" id="badge-reclaim-skip-dirty" aria-hidden="true"><span class="check-mark">✓</span></span>
          </div>
          <div class="reclaim-actions">
            <button type="button" class="btn btn-primary btn-xs" id="btn-reclaim-now"></button>
            <button type="button" class="btn btn-warn-xs" id="btn-reclaim-force-dirty" hidden></button>
          </div>
        </div>
      </div>

      <div id="view-swarm" class="tab-panel" hidden>
        <div class="global-picker-bar" id="global-picker-bar" hidden>
          <span class="global-picker-label" id="global-picker-label"></span>
          <select class="global-picker-select" id="global-plan-select"></select>
          <span class="chip" id="global-picker-count"></span>
        </div>

        <div class="surface empty-box" id="swarm-empty">
          <div id="swarm-empty-title"></div>
          <div class="tiny" id="swarm-empty-hint" style="margin-top:4px;"></div>
        </div>

        <div class="swarm-board" id="swarm-board" hidden>
          <div class="board-header-card">
            <div class="board-title-row">
              <div class="board-title-left">
                <strong class="board-title-text truncate" id="plan-title"></strong>
              </div>
              <div class="board-title-right">
                <button type="button" class="btn btn-xs btn-danger-xs" id="btn-stop-all" hidden></button>
                <span class="live-pill" id="board-live-pill">
                  <span class="live-dot" aria-hidden="true"></span>
                  <span id="board-live-text"></span>
                </span>
              </div>
            </div>

            <div class="board-progress-wrap">
              <div class="progress-track">
                <div class="progress-fill" id="board-progress-fill"></div>
              </div>
              <div class="board-telemetry">
                <span id="board-progress-text"></span>
                <div class="telemetry-stats">
                  <span class="telemetry-stat">
                    <span id="lbl-stat-elapsed"></span>
                    <strong class="mono" id="val-stat-elapsed">0.0s</strong>
                  </span>
                  <span class="telemetry-stat" id="wrap-stat-tokens">
                    <span id="lbl-stat-tokens"></span>
                    <strong class="mono" id="val-stat-tokens">in 0 / out 0</strong>
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div class="board-subnav">
            <div class="board-subtabs" role="tablist">
              <button type="button" class="board-subtab active" role="tab" aria-selected="true" data-subview="overview" id="subtab-overview">
                <span id="lbl-subview-overview"></span>
              </button>
              <button type="button" class="board-subtab" role="tab" aria-selected="false" data-subview="feed" id="subtab-feed">
                <span id="lbl-subview-feed"></span>
                <span class="subtab-badge" id="badge-subview-feed">0</span>
              </button>
              <button type="button" class="board-subtab" role="tab" aria-selected="false" data-subview="workers" id="subtab-workers">
                <span id="lbl-subview-workers"></span>
                <span class="subtab-badge" id="badge-subview-workers">0</span>
              </button>
              <button type="button" class="board-subtab" role="tab" aria-selected="false" data-subview="graph" id="subtab-graph">
                <span id="lbl-subview-graph"></span>
              </button>
            </div>
          </div>

          <div id="subpanel-overview" class="board-subpanel">
            <div class="goal-card">
              <span class="goal-label" id="goal-card-label"></span>
              <div class="goal-text" id="goal-card-text"></div>
              <div class="goal-cwd mono truncate" id="goal-card-cwd" hidden></div>
            </div>
            <div class="overview-grid" id="overview-workers-grid"></div>
          </div>

          <div id="subpanel-feed" class="board-subpanel" hidden>
            <div class="surface">
              <div class="feed-toolbar">
                <div class="feed-filters" id="feed-filters"></div>
                <button type="button" class="btn btn-xs" id="btn-feed-sort"></button>
              </div>
              <div class="empty-box" id="feed-empty" hidden></div>
              <div class="feed-list" id="feed-list"></div>
            </div>
          </div>

          <div id="subpanel-workers" class="board-subpanel" hidden>
            <div class="surface" id="workers-detail-list"></div>
          </div>

          <div id="subpanel-graph" class="board-subpanel" hidden>
            <div class="graph-surface">
              <div class="graph-stage" id="graph-stage"></div>
              <div class="graph-footer" id="graph-footer"></div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div id="toast-layer" class="toast-layer" aria-live="polite" aria-atomic="false"></div>
  `;

  dom.shell = document.getElementById('cs-shell');
  dom.brandTitle = document.getElementById('brand-title');
  dom.btnLang = document.getElementById('btn-lang');
  dom.btnRefresh = document.getElementById('btn-refresh');
  dom.lblApprovalMode = document.getElementById('lbl-approval-mode');
  dom.btnApprovalConfirm = document.getElementById('btn-approval-confirm');
  dom.btnApprovalAuto = document.getElementById('btn-approval-auto');
  dom.lblSelectionMode = document.getElementById('lbl-selection-mode');
  dom.btnSelectionGlobal = document.getElementById('btn-selection-global');
  dom.btnSelectionAgent = document.getElementById('btn-selection-agent');
  dom.toastLayer = document.getElementById('toast-layer');
  dom.tabModelsBtn = document.getElementById('tab-models-btn');
  dom.tabWorkersBtn = document.getElementById('tab-workers-btn');
  dom.activeDefaultReadout = document.getElementById('active-default-readout');
  dom.viewModels = document.getElementById('view-models');
  dom.viewSwarm = document.getElementById('view-swarm');
  dom.modelsEmpty = document.getElementById('models-empty');
  dom.modelsSurface = document.getElementById('models-surface');
  dom.agentPoolWrap = document.getElementById('agent-pool-wrap');
  dom.agentPoolBar = document.getElementById('agent-pool-bar');
  dom.agentPoolCount = document.getElementById('agent-pool-count');
  dom.btnSelectAllVisible = document.getElementById('btn-select-all-visible');
  dom.agentPoolHint = document.getElementById('agent-pool-hint');
  dom.modelsGroupsList = document.getElementById('models-groups-list');

  // Home page History & Reclaim DOM refs
  dom.reclaimCard = document.getElementById('reclaim-card');
  dom.reclaimCardTitle = document.getElementById('reclaim-card-title');
  dom.reclaimLastRun = document.getElementById('reclaim-last-run');
  dom.reclaimStatSessions = document.getElementById('reclaim-stat-sessions');
  dom.reclaimStatWorktrees = document.getElementById('reclaim-stat-worktrees');
  dom.reclaimStatDirty = document.getElementById('reclaim-stat-dirty');
  dom.lblReclaimAuto = document.getElementById('lbl-reclaim-auto');
  dom.btnReclaimAutoOn = document.getElementById('btn-reclaim-auto-on');
  dom.btnReclaimAutoOff = document.getElementById('btn-reclaim-auto-off');
  dom.lblReclaimTtl = document.getElementById('lbl-reclaim-ttl');
  dom.btnReclaimTtl1 = document.getElementById('btn-reclaim-ttl-1');
  dom.btnReclaimTtl24 = document.getElementById('btn-reclaim-ttl-24');
  dom.btnReclaimTtl168 = document.getElementById('btn-reclaim-ttl-168');
  dom.rowReclaimSkipDirty = document.getElementById('row-reclaim-skip-dirty');
  dom.lblReclaimSkipDirty = document.getElementById('lbl-reclaim-skip-dirty');
  dom.hintReclaimSkipDirty = document.getElementById('hint-reclaim-skip-dirty');
  dom.badgeReclaimSkipDirty = document.getElementById('badge-reclaim-skip-dirty');
  dom.btnReclaimNow = document.getElementById('btn-reclaim-now');
  dom.btnReclaimForceDirty = document.getElementById('btn-reclaim-force-dirty');

  // Swarm Kanban Dashboard DOM refs
  dom.globalPickerBar = document.getElementById('global-picker-bar');
  dom.globalPickerLabel = document.getElementById('global-picker-label');
  dom.globalPlanSelect = document.getElementById('global-plan-select');
  dom.globalPickerCount = document.getElementById('global-picker-count');
  dom.swarmEmpty = document.getElementById('swarm-empty');
  dom.swarmEmptyTitle = document.getElementById('swarm-empty-title');
  dom.swarmEmptyHint = document.getElementById('swarm-empty-hint');
  dom.swarmBoard = document.getElementById('swarm-board');
  dom.planTitle = document.getElementById('plan-title');
  dom.btnStopAll = document.getElementById('btn-stop-all');
  dom.boardLivePill = document.getElementById('board-live-pill');
  dom.boardLiveText = document.getElementById('board-live-text');
  dom.boardProgressFill = document.getElementById('board-progress-fill');
  dom.boardProgressText = document.getElementById('board-progress-text');
  dom.lblStatElapsed = document.getElementById('lbl-stat-elapsed');
  dom.valStatElapsed = document.getElementById('val-stat-elapsed');
  dom.wrapStatTokens = document.getElementById('wrap-stat-tokens');
  dom.lblStatTokens = document.getElementById('lbl-stat-tokens');
  dom.valStatTokens = document.getElementById('val-stat-tokens');
  dom.lblSubviewOverview = document.getElementById('lbl-subview-overview');
  dom.lblSubviewFeed = document.getElementById('lbl-subview-feed');
  dom.badgeSubviewFeed = document.getElementById('badge-subview-feed');
  dom.lblSubviewWorkers = document.getElementById('lbl-subview-workers');
  dom.badgeSubviewWorkers = document.getElementById('badge-subview-workers');
  dom.lblSubviewGraph = document.getElementById('lbl-subview-graph');
  dom.subpanelOverview = document.getElementById('subpanel-overview');
  dom.subpanelFeed = document.getElementById('subpanel-feed');
  dom.subpanelWorkers = document.getElementById('subpanel-workers');
  dom.subpanelGraph = document.getElementById('subpanel-graph');
  dom.goalCardLabel = document.getElementById('goal-card-label');
  dom.goalCardText = document.getElementById('goal-card-text');
  dom.goalCardCwd = document.getElementById('goal-card-cwd');
  dom.overviewWorkersGrid = document.getElementById('overview-workers-grid');
  dom.feedFilters = document.getElementById('feed-filters');
  dom.btnFeedSort = document.getElementById('btn-feed-sort');
  dom.feedEmpty = document.getElementById('feed-empty');
  dom.feedList = document.getElementById('feed-list');
  dom.workersDetailList = document.getElementById('workers-detail-list');
  dom.graphStage = document.getElementById('graph-stage');
  dom.graphFooter = document.getElementById('graph-footer');

  // Bind static & delegated events ONCE
  dom.btnLang.addEventListener('click', () => {
    const nextLocale = getLocale() === 'en' ? 'zh-CN' : 'en';
    saveSettingsPatch(
      { locale: nextLocale },
      () => t(nextLocale, 'toastLocaleSaved'),
    );
  });

  dom.btnRefresh.addEventListener('click', () => {
    dom.btnRefresh.classList.remove('is-spinning');
    void dom.btnRefresh.offsetWidth;
    dom.btnRefresh.classList.add('is-spinning');
    loadState(false);
  });

  dom.shell.querySelectorAll('[data-approval]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.approval;
      saveSettingsPatch(
        { defaultApprovalMode: mode },
        (loc) =>
          t(
            loc,
            mode === 'confirm' ? 'toastApprovalConfirm' : 'toastApprovalAuto',
          ),
      );
    });
  });

  dom.shell.querySelectorAll('[data-selection]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.selection;
      saveSettingsPatch(
        { modelSelectionMode: mode },
        (loc) =>
          t(
            loc,
            mode === 'global_fixed'
              ? 'toastSelectionGlobal'
              : 'toastSelectionAgent',
          ),
      );
    });
  });

  // Home Page Reclaim policy bindings
  dom.shell.querySelectorAll('[data-reclaim-auto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const enabled = btn.dataset.reclaimAuto === 'on';
      saveSettingsPatch({ autoReclaimEnabled: enabled }, (loc) =>
        t(loc, enabled ? 'toastReclaimAutoOn' : 'toastReclaimAutoOff'),
      );
    });
  });

  dom.shell.querySelectorAll('[data-reclaim-ttl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ttl = Number(btn.dataset.reclaimTtl);
      const ttlKey =
        ttl === 1 ? 'reclaimTtl1h' : ttl === 168 ? 'reclaimTtl7d' : 'reclaimTtl24h';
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
  dom.rowReclaimSkipDirty.addEventListener('click', toggleSkipDirty);
  dom.rowReclaimSkipDirty.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleSkipDirty();
    }
  });

  dom.btnReclaimNow.addEventListener('click', () => {
    runProactiveReclaim(false);
  });

  dom.btnReclaimForceDirty.addEventListener('click', () => {
    if (state.reclaiming) return;
    if (!state.dirtyForceArmed) {
      state.dirtyForceArmed = true;
      if (state.dirtyForceTimer) clearTimeout(state.dirtyForceTimer);
      state.dirtyForceTimer = setTimeout(() => {
        state.dirtyForceArmed = false;
        state.dirtyForceTimer = null;
        patchReclaimCard();
      }, 5000);
      patchReclaimCard();
      return;
    }
    state.dirtyForceArmed = false;
    if (state.dirtyForceTimer) {
      clearTimeout(state.dirtyForceTimer);
      state.dirtyForceTimer = null;
    }
    runProactiveReclaim(true);
  });

  dom.shell.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.userPickedTab = true;
      state.tab = btn.dataset.tab;
      patchTabVisibility();
    });
  });

  dom.shell.querySelectorAll('[data-subview]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.swarmSubView = btn.dataset.subview;
      patchSwarmSubViewVisibility();
      patchSwarmDashboardIncremental();
    });
  });

  dom.globalPlanSelect.addEventListener('change', () => {
    const picked = dom.globalPlanSelect.value;
    if (!picked || picked === state.selectedGlobalPlanId) return;
    state.selectedGlobalPlanId = picked;
    state.expandedWorkers.clear();
    state.feedWorkerFilter = 'all';
    loadState(false);
  });

  dom.btnFeedSort.addEventListener('click', () => {
    state.feedSort = state.feedSort === 'desc' ? 'asc' : 'desc';
    patchFeedSubView();
  });

  dom.feedFilters.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-feed-filter]');
    if (!btn) return;
    state.feedWorkerFilter = btn.dataset.feedFilter || 'all';
    patchFeedSubView();
  });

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

  dom.btnStopAll.addEventListener('click', () => {
    const planId = state.dashboard?.activePlan?.id;
    if (!planId) return;
    stopWorkerAction(planId, null);
  });

  // Overview worker cards: Stop button OR click card to inspect in Workers sub-view
  dom.overviewWorkersGrid.addEventListener('click', (e) => {
    const stopBtn = e.target.closest('button[data-action="stop-worker"]');
    if (stopBtn && !stopBtn.disabled) {
      e.stopPropagation();
      const planId = state.dashboard?.activePlan?.id;
      const name = stopBtn.dataset.name;
      if (planId && name) stopWorkerAction(planId, name);
      return;
    }
    const card = e.target.closest('.ov-card');
    if (card?.dataset?.workerName) {
      jumpToWorkerDetail(card.dataset.workerName);
    }
  });

  // Graph SVG: click any worker node to jump & expand in Workers sub-view
  dom.graphStage.addEventListener('click', (e) => {
    const node = e.target.closest('.graph-node');
    if (node?.dataset?.workerName) {
      jumpToWorkerDetail(node.dataset.workerName);
    }
  });

  // Workers detail view: Stop, toggle expand, copy output, open/copy changed file, send follow-up
  dom.workersDetailList.addEventListener('click', (e) => {
    const stopBtn = e.target.closest('button[data-action="stop-worker"]');
    if (stopBtn && !stopBtn.disabled) {
      e.stopPropagation();
      const planId = state.dashboard?.activePlan?.id;
      const name = stopBtn.dataset.name;
      if (planId && name) stopWorkerAction(planId, name);
      return;
    }
    const sendBtn = e.target.closest('button[data-action="send-followup"]');
    if (sendBtn && !sendBtn.disabled) {
      e.stopPropagation();
      const planId = state.dashboard?.activePlan?.id;
      const name = sendBtn.dataset.name;
      if (planId && name) sendFollowupAction(planId, name);
      return;
    }
    const copyBtn = e.target.closest('button[data-action="copy-output"]');
    if (copyBtn) {
      e.stopPropagation();
      const name = copyBtn.dataset.name;
      const st = (state.dashboard?.workerStates || []).find((x) => x.workerName === name);
      if (st?.lastMessage) {
        copyTextToClipboard(st.lastMessage).then((ok) => {
          showToast(t(getLocale(), ok ? 'toastOutputCopied' : 'toastCopyFailed'), ok ? 'info' : 'warn');
        });
      }
      return;
    }
    const fileBtn = e.target.closest('button[data-action="open-file"]');
    if (fileBtn) {
      e.stopPropagation();
      openFileInAuxPaneOrCopy(fileBtn.dataset.filePath, fileBtn.dataset.baseDir);
      return;
    }
    const head = e.target.closest('.worker-detail-head');
    if (head) {
      const card = head.closest('.worker-detail-card');
      const name = card?.dataset?.workerName;
      if (!name) return;
      if (state.expandedWorkers.has(name)) state.expandedWorkers.delete(name);
      else state.expandedWorkers.add(name);
      patchWorkersDetailSubView();
    }
  });

  dom.workersDetailList.addEventListener('input', (e) => {
    const ta = e.target.closest('textarea[data-followup-key]');
    if (!ta) return;
    state.followupDrafts.set(ta.dataset.followupKey, ta.value);
    const card = ta.closest('.worker-detail-card');
    const sendBtn = card?.querySelector('button[data-action="send-followup"]');
    if (sendBtn && sendBtn.dataset.canSend === '1') {
      sendBtn.disabled = !ta.value.trim();
    }
  });

  dom.workersDetailList.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      const ta = e.target.closest('textarea[data-followup-key]');
      if (!ta || ta.disabled) return;
      e.preventDefault();
      const planId = state.dashboard?.activePlan?.id;
      const name = ta.dataset.workerName;
      if (planId && name && ta.value.trim()) {
        sendFollowupAction(planId, name);
      }
    }
  });

  const handleModelRowActivation = (row) => {
    if (!row || state.busy || !state.dashboard) return;
    const slug = row.dataset.modelSlug;
    if (!slug) return;
    const s = state.dashboard.settings || {};
    const selectionMode =
      s.modelSelectionMode === 'agent_auto' ? 'agent_auto' : 'global_fixed';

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
      saveSettingsPatch(
        { defaultCodexModel: slug, defaultCodexEffort: pickEff },
        (loc) =>
          t(loc, 'toastDefaultSaved', {
            model: slug,
            effort: formatEffortLabel(loc, pickEff),
          }),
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
      const orderedNext = allModels
        .map((m) => m.slug)
        .filter((x) => nextSet.has(x));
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
      const selectionMode =
        s.modelSelectionMode === 'agent_auto' ? 'agent_auto' : 'global_fixed';

      if (selectionMode === 'agent_auto') {
        const modelEntry = findCatalogModelBySlug(slug);
        const modelLabel = modelEntry?.displayName || slug;
        saveSettingsPatch(
          { agentModelEfforts: { [slug]: effort } },
          (loc) =>
            t(loc, 'toastAgentEffortSaved', {
              model: modelLabel,
              effort: formatEffortLabel(loc, effort),
            }),
        );
      } else {
        saveSettingsPatch(
          { defaultCodexModel: slug, defaultCodexEffort: effort },
          (loc) =>
            t(loc, 'toastDefaultSaved', {
              model: slug,
              effort: formatEffortLabel(loc, effort),
            }),
        );
      }
      return;
    }
    const row = e.target.closest('.model-row');
    if (row) {
      handleModelRowActivation(row);
    }
  });

  dom.modelsGroupsList.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button[data-action="pick-effort"]')) return;
    const row = e.target.closest('.model-row');
    if (row && e.target === row) {
      e.preventDefault();
      handleModelRowActivation(row);
    }
  });

  state.mounted = true;
  patchStaticI18n();
  patchTabVisibility();
  patchSwarmSubViewVisibility();
}

function patchStaticI18n() {
  if (!state.mounted) return;
  const loc = getLocale();
  document.documentElement.lang = loc;

  dom.brandTitle.textContent = t(loc, 'brandTitle');
  dom.btnLang.textContent = t(loc, 'langSwitchText');
  dom.btnLang.title = t(loc, 'langSwitchTitle');
  dom.btnRefresh.title = t(loc, 'refreshTitle');

  dom.lblApprovalMode.textContent = t(loc, 'approvalModeLabel');
  dom.btnApprovalConfirm.textContent = t(loc, 'approvalConfirm');
  dom.btnApprovalAuto.textContent = t(loc, 'approvalAuto');

  dom.lblSelectionMode.textContent = t(loc, 'selectionModeLabel');
  dom.btnSelectionGlobal.textContent = t(loc, 'selectionGlobal');
  dom.btnSelectionAgent.textContent = t(loc, 'selectionAgent');

  const visibleCount = state.dashboard?.catalog?.counts?.visible;
  dom.tabModelsBtn.textContent =
    visibleCount !== undefined
      ? t(loc, 'tabModels', { count: visibleCount })
      : t(loc, 'tabModelsPlain');
  dom.tabWorkersBtn.textContent = t(loc, 'tabWorkers');

  // Reclaim card labels
  dom.reclaimCardTitle.textContent = t(loc, 'reclaimCardTitle');
  dom.lblReclaimAuto.textContent = t(loc, 'reclaimAutoLabel');
  dom.btnReclaimAutoOn.textContent = t(loc, 'reclaimOn');
  dom.btnReclaimAutoOff.textContent = t(loc, 'reclaimOff');
  dom.lblReclaimTtl.textContent = t(loc, 'reclaimTtlLabel');
  dom.btnReclaimTtl1.textContent = t(loc, 'reclaimTtl1h');
  dom.btnReclaimTtl24.textContent = t(loc, 'reclaimTtl24h');
  dom.btnReclaimTtl168.textContent = t(loc, 'reclaimTtl7d');
  dom.lblReclaimSkipDirty.textContent = t(loc, 'reclaimSkipDirtyLabel');
  dom.hintReclaimSkipDirty.textContent = t(loc, 'reclaimSkipDirtyHint');

  // Swarm monitoring labels
  dom.globalPickerLabel.textContent = t(loc, 'globalPlanPickerLabel');
  dom.swarmEmptyTitle.textContent = t(
    loc,
    state.isGlobalView ? 'globalEmptyTitle' : 'workersEmptyTitle',
  );
  dom.swarmEmptyHint.textContent = t(
    loc,
    state.isGlobalView ? 'globalEmptyHint' : 'workersEmptyHint',
  );
  dom.btnStopAll.textContent = t(loc, 'workerStopAllBtn');
  dom.btnStopAll.title = t(loc, 'workerStopAllTitle');
  dom.lblStatElapsed.textContent = t(loc, 'statElapsedLabel');
  dom.lblStatTokens.textContent = t(loc, 'statTokensLabel');
  dom.lblSubviewOverview.textContent = t(loc, 'subviewOverview');
  dom.lblSubviewFeed.textContent = t(loc, 'subviewFeed');
  dom.lblSubviewWorkers.textContent = t(loc, 'subviewWorkers');
  dom.lblSubviewGraph.textContent = t(loc, 'subviewGraph');
  dom.goalCardLabel.textContent = t(loc, 'goalCardLabel');
  dom.graphFooter.textContent = t(loc, 'graphHint');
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

function patchTabVisibility() {
  if (!state.mounted) return;
  const tabChanged = state.lastTab !== null && state.lastTab !== state.tab;
  state.lastTab = state.tab;

  dom.shell.querySelectorAll('[data-tab]').forEach((btn) => {
    const active = btn.dataset.tab === state.tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  dom.viewModels.hidden = state.tab !== 'models';
  dom.viewSwarm.hidden = state.tab !== 'swarm';

  if (tabChanged) {
    const activePanel = state.tab === 'models' ? dom.viewModels : dom.viewSwarm;
    activePanel.classList.remove('is-entering');
    void activePanel.offsetWidth;
    activePanel.classList.add('is-entering');
  }
}

function patchSwarmSubViewVisibility() {
  if (!state.mounted) return;
  const changed =
    state.lastSwarmSubView !== null && state.lastSwarmSubView !== state.swarmSubView;
  state.lastSwarmSubView = state.swarmSubView;

  dom.shell.querySelectorAll('[data-subview]').forEach((btn) => {
    const active = btn.dataset.subview === state.swarmSubView;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  dom.subpanelOverview.hidden = state.swarmSubView !== 'overview';
  dom.subpanelFeed.hidden = state.swarmSubView !== 'feed';
  dom.subpanelWorkers.hidden = state.swarmSubView !== 'workers';
  dom.subpanelGraph.hidden = state.swarmSubView !== 'graph';

  if (changed) {
    const activeSub =
      state.swarmSubView === 'overview'
        ? dom.subpanelOverview
        : state.swarmSubView === 'feed'
          ? dom.subpanelFeed
          : state.swarmSubView === 'workers'
            ? dom.subpanelWorkers
            : dom.subpanelGraph;
    activeSub.classList.remove('is-entering');
    void activeSub.offsetWidth;
    activeSub.classList.add('is-entering');
  }
}

function patchPolicyBar() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const s = state.dashboard.settings || {};
  const approval = s.defaultApprovalMode || 'confirm';
  const selection = s.modelSelectionMode || 'global_fixed';

  dom.shell.querySelectorAll('[data-approval]').forEach((btn) => {
    const active = btn.dataset.approval === approval;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  dom.shell.querySelectorAll('[data-selection]').forEach((btn) => {
    const active = btn.dataset.selection === selection;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });

  const modeChanged =
    state.lastSelectionMode !== null && state.lastSelectionMode !== selection;
  state.lastSelectionMode = selection;

  let nextReadout;
  if (selection === 'agent_auto') {
    const { slugs } = getEffectiveAgentAllowedSet();
    nextReadout = t(loc, 'readoutAgentAuto', {
      count: slugs.length,
    });
  } else {
    const effLabel = formatEffortLabel(loc, s.defaultCodexEffort || 'high');
    nextReadout = `${s.defaultCodexModel || 'gpt-6.2-sol'} · ${effLabel}`;
  }
  if (dom.activeDefaultReadout.textContent !== nextReadout) {
    dom.activeDefaultReadout.textContent = nextReadout;
  }
  if (modeChanged) {
    dom.activeDefaultReadout.classList.remove('is-switching');
    void dom.activeDefaultReadout.offsetWidth;
    dom.activeDefaultReadout.classList.add('is-switching');
  }
}

// Home Page: History & Reclaim section (incremental DOM patch)
function patchReclaimCard() {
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

  const sessTxt = t(loc, 'reclaimStatSessions', { count: stats.reclaimableSessions || 0 });
  if (dom.reclaimStatSessions.textContent !== sessTxt) {
    dom.reclaimStatSessions.textContent = sessTxt;
  }
  dom.reclaimStatSessions.classList.toggle('accent', (stats.reclaimableSessions || 0) > 0);

  const wtTxt = t(loc, 'reclaimStatWorktrees', { count: stats.reclaimableWorktrees || 0 });
  if (dom.reclaimStatWorktrees.textContent !== wtTxt) {
    dom.reclaimStatWorktrees.textContent = wtTxt;
  }
  dom.reclaimStatWorktrees.classList.toggle('accent', (stats.reclaimableWorktrees || 0) > 0);

  const dirtyCount = stats.dirtyWorktrees || 0;
  dom.reclaimStatDirty.hidden = dirtyCount === 0;
  if (dirtyCount > 0) {
    const dirtyTxt = t(loc, 'reclaimStatDirty', { count: dirtyCount });
    if (dom.reclaimStatDirty.textContent !== dirtyTxt) {
      dom.reclaimStatDirty.textContent = dirtyTxt;
    }
  } else {
    state.dirtyForceArmed = false;
  }

  const lastTxt = stats.lastReclaimAt
    ? t(loc, 'reclaimLastRun', { time: formatPlanTimeShort(stats.lastReclaimAt) })
    : t(loc, 'reclaimLastNever');
  if (dom.reclaimLastRun.textContent !== lastTxt) {
    dom.reclaimLastRun.textContent = lastTxt;
  }

  const autoOn = s.autoReclaimEnabled !== false;
  dom.shell.querySelectorAll('[data-reclaim-auto]').forEach((btn) => {
    const active = (btn.dataset.reclaimAuto === 'on') === autoOn;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });

  const ttlHours = Number(s.reclaimTtlHours) || 24;
  dom.shell.querySelectorAll('[data-reclaim-ttl]').forEach((btn) => {
    const active = Number(btn.dataset.reclaimTtl) === ttlHours;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });

  const skipDirty = s.reclaimSkipDirtyWorktrees !== false;
  dom.rowReclaimSkipDirty.setAttribute('aria-checked', skipDirty ? 'true' : 'false');
  dom.badgeReclaimSkipDirty.classList.toggle('checked', skipDirty);

  const isWorking = state.reclaiming || Boolean(stats.isReclaiming);
  dom.btnReclaimNow.disabled = isWorking;
  dom.btnReclaimNow.textContent = isWorking
    ? t(loc, 'reclaimRunningBtn')
    : t(loc, 'reclaimNowBtn');

  dom.btnReclaimForceDirty.hidden = dirtyCount === 0;
  dom.btnReclaimForceDirty.disabled = isWorking;
  dom.btnReclaimForceDirty.classList.toggle('is-armed', state.dirtyForceArmed);
  dom.btnReclaimForceDirty.textContent = state.dirtyForceArmed
    ? t(loc, 'reclaimForceDirtyConfirm', { count: dirtyCount })
    : t(loc, 'reclaimForceDirtyBtn', { count: dirtyCount });
}

// Single unified visible group + single collapsed hidden group (keyed incremental DOM diff)
function patchModelsIncremental() {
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
  const selectionModeValue = isAgentMode ? 'agent_auto' : 'global_fixed';
  dom.modelsGroupsList.dataset.selectionMode = selectionModeValue;

  const visibleGroup = allGroups.find((g) => !g.hidden);
  const hiddenGroup = allGroups.find((g) => g.hidden);
  const orderedGroups = [visibleGroup, hiddenGroup].filter(Boolean);
  const { set: allowedSet, slugs: allowedSlugs, visibleCount } =
    getEffectiveAgentAllowedSet();

  const visibleModels = visibleGroup?.models || [];
  const hiddenModels = hiddenGroup?.models || [];
  const visSelected = visibleModels.filter((m) => allowedSet.has(m.slug)).length;
  const hidSelected = hiddenModels.filter((m) => allowedSet.has(m.slug)).length;
  const countLabel =
    hidSelected > 0
      ? t(loc, 'agentPoolCountWithHidden', {
          selected: allowedSlugs.length,
          visibleSelected: visSelected,
          total: visibleCount,
          hidden: hidSelected,
        })
      : t(loc, 'agentPoolCount', {
          selected: visSelected,
          total: visibleCount,
        });
  if (dom.agentPoolCount.textContent !== countLabel) {
    dom.agentPoolCount.textContent = countLabel;
  }
  const selectAllText = t(loc, 'agentSelectAllVisible');
  if (dom.btnSelectAllVisible.textContent !== selectAllText) {
    dom.btnSelectAllVisible.textContent = selectAllText;
  }
  dom.btnSelectAllVisible.title = t(loc, 'agentSelectAllTitle');
  const hintText = t(loc, 'agentPoolHint');
  if (dom.agentPoolHint.textContent !== hintText) {
    dom.agentPoolHint.textContent = hintText;
  }
  dom.agentPoolWrap.classList.toggle('is-open', isAgentMode);
  dom.agentPoolWrap.setAttribute('aria-hidden', isAgentMode ? 'false' : 'true');
  dom.btnSelectAllVisible.tabIndex = isAgentMode ? 0 : -1;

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
        <button type="button" class="group-acc-head" aria-expanded="${isOpen ? 'true' : 'false'}">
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

    const titleText = g.hidden ? t(loc, 'groupHidden') : t(loc, 'groupVisible');
    const titleEl = groupEl.querySelector('.group-title-text');
    if (titleEl.textContent !== titleText) titleEl.textContent = titleText;

    const countEl = groupEl.querySelector('.group-count-chip');
    const selectedInGroup = isAgentMode
      ? g.models.filter((m) => allowedSet.has(m.slug)).length
      : 0;
    const countText =
      isAgentMode && (!g.hidden || selectedInGroup > 0)
        ? `${selectedInGroup}/${g.models.length}`
        : String(g.models.length);
    if (countEl.textContent !== countText) countEl.textContent = countText;
    countEl.classList.toggle('ok', isAgentMode && selectedInGroup > 0);

    const rowsHost = groupEl.querySelector('.group-rows');
    rowsHost.setAttribute('role', isAgentMode ? 'group' : 'radiogroup');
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
        row.className = 'model-row';
        row.dataset.modelSlug = m.slug;
        row.tabIndex = 0;
        row.innerHTML = `
          <div class="model-row-info">
            <div class="row-left">
              <span class="model-name-text"></span>
              <span class="tiny mono model-slug-text"></span>
            </div>
            <div class="effort-strip"></div>
          </div>
          <span class="check-badge" aria-hidden="true"><span class="check-mark">✓</span></span>
        `;
        rowsHost.appendChild(row);
      }

      row.classList.toggle('is-selected', isChecked);
      row.setAttribute('role', isAgentMode ? 'checkbox' : 'radio');
      row.setAttribute('aria-checked', isChecked ? 'true' : 'false');
      row.title = isAgentMode
        ? t(loc, 'rowToggleAgentTitle', { model: m.displayName })
        : t(loc, 'rowSelectGlobalTitle', { model: m.displayName });

      const nameSpan = row.querySelector('.model-name-text');
      if (nameSpan.textContent !== m.displayName) nameSpan.textContent = m.displayName;

      const slugSpan = row.querySelector('.model-slug-text');
      if (slugSpan.textContent !== m.slug) slugSpan.textContent = m.slug;

      const checkBadge = row.querySelector('.check-badge');
      checkBadge.classList.toggle('is-radio', !isAgentMode);
      checkBadge.classList.toggle('is-checkbox', isAgentMode);
      checkBadge.classList.toggle('checked', isChecked);

      const effortsInteractive = !isAgentMode || isChecked;
      const rowAgentEffort = s.agentModelEfforts?.[m.slug] || 'auto';
      const allEffortKeys = ['auto', ...m.supportedEfforts];
      const strip = row.querySelector('.effort-strip');
      strip.setAttribute('role', effortsInteractive ? 'radiogroup' : 'presentation');
      const existingEffBtns = new Map();
      for (const eb of strip.children) {
        if (eb.dataset?.effort) existingEffBtns.set(eb.dataset.effort, eb);
      }
      const keepEffs = new Set();
      let prevNode = null;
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
          if (prevNode && prevNode.nextSibling) {
            strip.insertBefore(eb, prevNode.nextSibling);
          } else if (!prevNode && strip.firstChild) {
            strip.insertBefore(eb, strip.firstChild);
          } else {
            strip.appendChild(eb);
          }
        }
        prevNode = eb;

        const label = formatEffortLabel(loc, eff);
        if (eb.textContent !== label) eb.textContent = label;
        const isActiveEff = isAgentMode
          ? isChecked && eff === rowAgentEffort
          : isDef && eff === currentEff;
        const classes = ['effort-tag'];
        if (eff === 'auto') classes.push('auto-pill');
        if (!effortsInteractive) {
          classes.push('is-readonly');
        } else if (isActiveEff) {
          classes.push('active');
        }
        eb.className = classes.join(' ');
        eb.dataset.lockedDisabled = effortsInteractive ? '0' : '1';
        eb.disabled = !effortsInteractive || state.busy;
        eb.tabIndex = effortsInteractive ? 0 : -1;
        if (!effortsInteractive) {
          eb.removeAttribute('role');
          eb.removeAttribute('aria-checked');
          eb.removeAttribute('title');
          if (eff === 'auto') eb.setAttribute('aria-hidden', 'true');
          else eb.removeAttribute('aria-hidden');
        } else {
          eb.removeAttribute('aria-hidden');
          eb.setAttribute('role', 'radio');
          eb.setAttribute('aria-checked', isActiveEff ? 'true' : 'false');
          eb.title = t(loc, isAgentMode ? 'pickAgentEffortTitle' : 'pickEffortTitle', {
            model: m.displayName,
            effort: label,
          });
        }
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
}

// Global History Plan Dropdown (strictly hidden in conversation aux_pane)
function patchGlobalPlanPicker() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const recentPlans = Array.isArray(state.dashboard.recentPlans)
    ? state.dashboard.recentPlans
    : [];
  const showPicker = state.isGlobalView && recentPlans.length > 0;
  dom.globalPickerBar.hidden = !showPicker;
  if (!showPicker) return;

  const countText = t(loc, 'globalPlanPickerCount', { count: recentPlans.length });
  if (dom.globalPickerCount.textContent !== countText) {
    dom.globalPickerCount.textContent = countText;
  }

  const sig = recentPlans
    .map((p) => `${p.id}|${p.status}|${p.completedCount}/${p.workerCount}|${p.runningCount}|${p.swarmTitle}|${loc}`)
    .join(';;');

  if (dom.globalPlanSelect.dataset.sig !== sig) {
    dom.globalPlanSelect.dataset.sig = sig;
    const frag = document.createDocumentFragment();
    for (const p of recentPlans) {
      const opt = document.createElement('option');
      opt.value = p.id;
      const [stLabel] = statusMeta(p.runningCount > 0 ? 'running' : p.status, loc);
      const timeStr = formatPlanTimeShort(p.updatedAt || p.createdAt);
      opt.textContent = `[${stLabel}] ${p.swarmTitle} (${p.completedCount}/${p.workerCount})${timeStr ? ` · ${timeStr}` : ''}`;
      frag.appendChild(opt);
    }
    dom.globalPlanSelect.replaceChildren(frag);
  }

  const activeId = state.dashboard.activePlan?.id || state.selectedGlobalPlanId || recentPlans[0]?.id;
  if (activeId && dom.globalPlanSelect.value !== activeId) {
    dom.globalPlanSelect.value = activeId;
  }
}

function collectPlanMetrics(plan, workerStates) {
  const workers = Array.isArray(plan?.workers) ? plan.workers : [];
  const total = workers.length;
  let completed = 0;
  let running = 0;
  let failed = 0;
  let totalIn = 0;
  let totalOut = 0;
  let totalCached = 0;
  let totalReasoning = 0;
  let maxDuration = 0;
  let maxUpdatedMs = 0;
  let totalEvents = 0;

  for (const w of workers) {
    const st = workerStates.find((x) => x.workerName === w.name);
    const effStatus = st?.status || (plan.status === 'launched' ? 'pending' : plan.status);
    if (effStatus === 'completed') completed++;
    else if (effStatus === 'running') running++;
    else if (effStatus === 'failed' || effStatus === 'interrupted') failed++;

    const u = st?.totalUsage?.input_tokens || st?.totalUsage?.output_tokens
      ? st.totalUsage
      : st?.usage;
    if (u) {
      totalIn += Number(u.input_tokens || 0);
      totalOut += Number(u.output_tokens || 0);
      totalCached += Number(u.cached_input_tokens || 0);
      totalReasoning += Number(u.reasoning_output_tokens || 0);
    }
    if (st?.lastDurationMs && st.lastDurationMs > maxDuration) {
      maxDuration = st.lastDurationMs;
    }
    const updMs = Date.parse(st?.updatedAt || '');
    if (Number.isFinite(updMs) && updMs > maxUpdatedMs) {
      maxUpdatedMs = updMs;
    }
    totalEvents += Array.isArray(st?.recentEvents) ? st.recentEvents.length : 0;
  }

  const startMs = Date.parse(plan?.launchedAt || plan?.createdAt || '');
  let elapsedMs = maxDuration;
  if (running > 0 && Number.isFinite(startMs)) {
    elapsedMs = Math.max(maxDuration, Date.now() - startMs);
  } else if (Number.isFinite(startMs) && maxUpdatedMs > startMs) {
    elapsedMs = maxUpdatedMs - startMs;
  }

  return {
    total,
    completed,
    running,
    failed,
    totalIn,
    totalOut,
    totalCached,
    totalReasoning,
    elapsedMs,
    totalEvents,
  };
}

// Complete Visual Kanban Monitoring Board (4 sub-views: Overview / Feed / Workers / Graph)
function patchSwarmDashboardIncremental() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  patchGlobalPlanPicker();

  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];

  if (!plan) {
    dom.swarmEmpty.hidden = false;
    dom.swarmBoard.hidden = true;
    return;
  }

  dom.swarmEmpty.hidden = true;
  dom.swarmBoard.hidden = false;

  const metrics = collectPlanMetrics(plan, workerStates);

  if (dom.planTitle.textContent !== plan.swarmTitle) {
    dom.planTitle.textContent = plan.swarmTitle;
    dom.planTitle.title = plan.swarmTitle;
  }
  dom.btnStopAll.hidden = metrics.running === 0;
  dom.btnStopAll.disabled = state.stoppingKeys.has(`${plan.id}:__all__`);

  const allDone = metrics.total > 0 && metrics.completed === metrics.total && metrics.running === 0;
  let livePillClass = 'live-pill';
  let liveLabel = statusMeta(plan.status, loc)[0];
  if (metrics.running > 0) {
    livePillClass = 'live-pill is-live';
    liveLabel = t(loc, 'liveBadgeRunning');
  } else if (allDone) {
    livePillClass = 'live-pill is-done';
    liveLabel = t(loc, 'liveBadgeDone');
  }
  if (dom.boardLivePill.className !== livePillClass) {
    dom.boardLivePill.className = livePillClass;
  }
  if (dom.boardLiveText.textContent !== liveLabel) {
    dom.boardLiveText.textContent = liveLabel;
  }

  const rawPct = metrics.total > 0 ? Math.round((metrics.completed / metrics.total) * 100) : 0;
  const displayPct = metrics.running > 0 && rawPct === 0 ? 8 : rawPct;
  dom.boardProgressFill.style.width = `${displayPct}%`;
  const fillClasses = ['progress-fill'];
  if (metrics.running > 0) fillClasses.push('is-active');
  if (metrics.failed > 0 && metrics.completed === 0 && metrics.running === 0) {
    fillClasses.push('all-failed');
  } else if (metrics.failed > 0) {
    fillClasses.push('has-failed');
  }
  dom.boardProgressFill.className = fillClasses.join(' ');

  let progressText = t(loc, 'progressSummary', {
    completed: metrics.completed,
    total: metrics.total,
  });
  if (metrics.running > 0) {
    progressText += t(loc, 'progressRunningSuffix', { running: metrics.running });
  }
  if (metrics.failed > 0) {
    progressText += t(loc, 'progressFailedSuffix', { failed: metrics.failed });
  }
  if (dom.boardProgressText.textContent !== progressText) {
    dom.boardProgressText.textContent = progressText;
  }

  const elapsedTxt = formatDurationMs(metrics.elapsedMs);
  if (dom.valStatElapsed.textContent !== elapsedTxt) {
    dom.valStatElapsed.textContent = elapsedTxt;
  }

  const tokensTxt = t(loc, 'workerTokens', {
    input: formatCompactTokens(metrics.totalIn),
    output: formatCompactTokens(metrics.totalOut),
  });
  if (dom.valStatTokens.textContent !== tokensTxt) {
    dom.valStatTokens.textContent = tokensTxt;
  }
  dom.wrapStatTokens.title = `input=${metrics.totalIn}, cached=${metrics.totalCached}, output=${metrics.totalOut}, reasoning=${metrics.totalReasoning}`;

  const feedBadgeTxt = String(metrics.totalEvents);
  if (dom.badgeSubviewFeed.textContent !== feedBadgeTxt) {
    dom.badgeSubviewFeed.textContent = feedBadgeTxt;
  }
  const workersBadgeTxt = String(metrics.total);
  if (dom.badgeSubviewWorkers.textContent !== workersBadgeTxt) {
    dom.badgeSubviewWorkers.textContent = workersBadgeTxt;
  }

  patchOverviewSubView(plan, workerStates);
  patchFeedSubView();
  patchWorkersDetailSubView();
  patchGraphSubView(plan, workerStates);
}

function patchOverviewSubView(plan, workerStates) {
  const loc = getLocale();
  const goalTxt = plan.goal ? plan.goal : t(loc, 'goalCardEmpty');
  if (dom.goalCardText.textContent !== goalTxt) {
    dom.goalCardText.textContent = goalTxt;
  }
  if (plan.cwd) {
    dom.goalCardCwd.hidden = false;
    if (dom.goalCardCwd.textContent !== plan.cwd) {
      dom.goalCardCwd.textContent = plan.cwd;
      dom.goalCardCwd.title = plan.cwd;
    }
  } else {
    dom.goalCardCwd.hidden = true;
  }

  const existingCards = new Map();
  for (const el of dom.overviewWorkersGrid.children) {
    if (el.dataset?.workerKey) existingCards.set(el.dataset.workerKey, el);
  }
  const keepKeys = new Set();
  const planWorkers = plan.workers || [];

  for (const w of planWorkers) {
    const key = `${plan.id}:${w.name}`;
    keepKeys.add(key);

    const st = workerStates.find((x) => x.workerName === w.name);
    const effStatus = st?.status || (plan.status === 'launched' ? 'pending' : plan.status);
    const [wLabel, wTone] = statusMeta(effStatus, loc);
    const isRunning = effStatus === 'running';
    const hueCls = workerHueClass(w.name, planWorkers);

    let card = existingCards.get(key);
    if (!card) {
      card = document.createElement('div');
      card.className = 'ov-card';
      card.dataset.workerKey = key;
      card.dataset.workerName = w.name;
      card.innerHTML = `
        <div class="row-head">
          <div class="row-left truncate">
            <span class="status-dot ov-dot"></span>
            <span class="worker-tag ov-name"></span>
            <span class="chip accent ov-model"></span>
          </div>
          <div class="w-actions">
            <button type="button" class="btn btn-xs btn-danger-xs ov-stop-btn" data-action="stop-worker" hidden></button>
            <span class="chip ov-status"></span>
          </div>
        </div>
        <div class="ov-activity"></div>
        <div class="ov-footer">
          <span class="tiny truncate ov-meta"></span>
          <span class="tiny" style="color:var(--accent);flex-shrink:0;" data-ov-inspect></span>
        </div>
      `;
      dom.overviewWorkersGrid.appendChild(card);
    }

    const cardTone =
      effStatus === 'running'
        ? 'tone-running'
        : effStatus === 'completed'
          ? 'tone-completed'
          : effStatus === 'failed'
            ? 'tone-failed'
            : effStatus === 'cancelled' || effStatus === 'interrupted'
              ? 'tone-warn'
              : '';
    card.className = `ov-card${cardTone ? ` ${cardTone}` : ''}`;

    card.querySelector('.ov-dot').className = `status-dot ${wTone}${isRunning ? ' is-pulsing' : ''} ov-dot`;
    const nameEl = card.querySelector('.ov-name');
    nameEl.className = `worker-tag ${hueCls} ov-name`;
    const nameTxt = `@${w.name}`;
    if (nameEl.textContent !== nameTxt) nameEl.textContent = nameTxt;

    const modelEl = card.querySelector('.ov-model');
    const modelTxt = `${w.modelDisplayName || w.model} · ${w.reasoningEffort}`;
    if (modelEl.textContent !== modelTxt) modelEl.textContent = modelTxt;

    const stopBtn = card.querySelector('.ov-stop-btn');
    stopBtn.dataset.name = w.name;
    stopBtn.hidden = !isRunning;
    stopBtn.disabled = state.stoppingKeys.has(key) || state.stoppingKeys.has(`${plan.id}:__all__`);
    stopBtn.textContent = t(loc, 'workerStopBtn');
    stopBtn.title = t(loc, 'workerStopTitle', { name: w.name });

    const statusEl = card.querySelector('.ov-status');
    statusEl.className = `chip ${wTone} ov-status`;
    if (statusEl.textContent !== wLabel) statusEl.textContent = wLabel;

    const actText = isRunning
      ? st?.currentActivity || t(loc, 'overviewNoActivity')
      : st?.error
        ? st.error
        : st?.lastMessage
          ? String(st.lastMessage).replace(/\s+/g, ' ').trim().slice(0, 150)
          : st?.currentActivity || t(loc, 'overviewNoActivity');
    const actEl = card.querySelector('.ov-activity');
    if (actEl.textContent !== actText) actEl.textContent = actText;

    const metaParts = [w.workspace || 'share'];
    if (st?.changedFiles?.length) {
      metaParts.push(t(loc, 'workerFiles', { count: st.changedFiles.length }));
    }
    if (st?.turns?.length) {
      metaParts.push(t(loc, 'workerTurns', { count: st.turns.length }));
    }
    if (st?.lastDurationMs) {
      metaParts.push(formatDurationMs(st.lastDurationMs));
    }
    const metaTxt = metaParts.join(' · ');
    const metaEl = card.querySelector('.ov-meta');
    if (metaEl.textContent !== metaTxt) metaEl.textContent = metaTxt;

    const inspectEl = card.querySelector('[data-ov-inspect]');
    const inspectTxt = `${t(loc, 'overviewCardInspect')} ›`;
    if (inspectEl.textContent !== inspectTxt) inspectEl.textContent = inspectTxt;
  }

  for (const [key, card] of existingCards) {
    if (!keepKeys.has(key)) card.remove();
  }
}

function patchFeedSubView() {
  if (!state.mounted || !state.dashboard?.activePlan) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];
  const planWorkers = plan.workers || [];

  const sortText =
    state.feedSort === 'desc' ? t(loc, 'feedSortNewest') : t(loc, 'feedSortOldest');
  if (dom.btnFeedSort.textContent !== sortText) {
    dom.btnFeedSort.textContent = sortText;
  }

  const filterItems = [
    { key: 'all', label: t(loc, 'feedFilterAll') },
    ...planWorkers.map((w) => ({ key: w.name, label: `@${w.name}` })),
  ];
  if (
    state.feedWorkerFilter !== 'all' &&
    !planWorkers.some((w) => w.name === state.feedWorkerFilter)
  ) {
    state.feedWorkerFilter = 'all';
  }
  const filterSig = `${loc}|${state.feedWorkerFilter}|${filterItems.map((x) => x.key).join(',')}`;
  if (dom.feedFilters.dataset.sig !== filterSig) {
    dom.feedFilters.dataset.sig = filterSig;
    const frag = document.createDocumentFragment();
    for (const f of filterItems) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `feed-filter-btn${state.feedWorkerFilter === f.key ? ' active' : ''}`;
      btn.dataset.feedFilter = f.key;
      btn.textContent = f.label;
      frag.appendChild(btn);
    }
    dom.feedFilters.replaceChildren(frag);
  }

  const merged = [];
  for (const w of planWorkers) {
    if (state.feedWorkerFilter !== 'all' && state.feedWorkerFilter !== w.name) continue;
    const st = workerStates.find((x) => x.workerName === w.name);
    const events = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
    const hueCls = workerHueClass(w.name, planWorkers);
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const tsMs = Date.parse(ev.ts || '') || 0;
      merged.push({
        key: `${plan.id}:${w.name}:${i}:${ev.ts || ''}`,
        workerName: w.name,
        hueCls,
        ts: ev.ts || '',
        tsMs,
        seq: i,
        type: String(ev.type || ''),
        text: String(ev.text || ''),
      });
    }
  }

  merged.sort((a, b) => {
    const diff = state.feedSort === 'desc' ? b.tsMs - a.tsMs : a.tsMs - b.tsMs;
    if (diff !== 0) return diff;
    return state.feedSort === 'desc' ? b.seq - a.seq : a.seq - b.seq;
  });

  if (merged.length === 0) {
    dom.feedEmpty.hidden = false;
    dom.feedEmpty.textContent = t(loc, 'feedEmpty');
    dom.feedList.replaceChildren();
    return;
  }

  dom.feedEmpty.hidden = true;

  const existingRows = new Map();
  for (const row of dom.feedList.children) {
    if (row.dataset?.feedKey) existingRows.set(row.dataset.feedKey, row);
  }
  const keepKeys = new Set();
  let prevNode = null;

  for (const item of merged) {
    keepKeys.add(item.key);
    let row = existingRows.get(item.key);
    if (!row) {
      row = document.createElement('div');
      row.dataset.feedKey = item.key;
      row.innerHTML = `
        <span class="feed-ts mono"></span>
        <span class="worker-tag"></span>
        <span class="feed-text"></span>
      `;
    }

    const toneCls =
      item.type === 'error' || item.type === 'turn.failed' || item.type === 'interrupted'
        ? ' is-error'
        : item.type === 'turn.completed'
          ? ' is-done'
          : '';
    const nextClass = `feed-row${toneCls}`;
    if (row.className !== nextClass) row.className = nextClass;

    const tsEl = row.querySelector('.feed-ts');
    const tsTxt = formatShortTime(item.ts);
    if (tsEl.textContent !== tsTxt) tsEl.textContent = tsTxt;
    tsEl.title = item.ts;

    const tagEl = row.querySelector('.worker-tag');
    const tagCls = `worker-tag ${item.hueCls}`;
    if (tagEl.className !== tagCls) tagEl.className = tagCls;
    const tagTxt = `@${item.workerName}`;
    if (tagEl.textContent !== tagTxt) tagEl.textContent = tagTxt;

    const txtEl = row.querySelector('.feed-text');
    if (txtEl.textContent !== item.text) txtEl.textContent = item.text;

    const expectedNext = prevNode ? prevNode.nextSibling : dom.feedList.firstChild;
    if (row !== expectedNext) {
      dom.feedList.insertBefore(row, expectedNext);
    }
    prevNode = row;
  }

  for (const [k, row] of existingRows) {
    if (!keepKeys.has(k)) row.remove();
  }
}

function patchWorkersDetailSubView() {
  if (!state.mounted || !state.dashboard?.activePlan) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];
  const planWorkers = plan.workers || [];

  const existingCards = new Map();
  for (const el of dom.workersDetailList.children) {
    if (el.dataset?.workerKey) existingCards.set(el.dataset.workerKey, el);
  }
  const keepKeys = new Set();

  for (const w of planWorkers) {
    const key = `${plan.id}:${w.name}`;
    keepKeys.add(key);

    const st = workerStates.find((x) => x.workerName === w.name);
    const effStatus = st?.status || (plan.status === 'launched' ? 'pending' : plan.status);
    const [wLabel, wTone] = statusMeta(effStatus, loc);
    const isRunning = effStatus === 'running';
    const isReclaimed = Boolean(st?.sessionReclaimedAt);
    const isSending = state.sendingFollowups.has(key);
    const isOpen = state.expandedWorkers.has(w.name);
    const hueCls = workerHueClass(w.name, planWorkers);
    const baseDir = st?.workingDirectory || st?.worktreePath || plan.cwd || '';

    let card = existingCards.get(key);
    if (!card) {
      card = document.createElement('div');
      card.className = 'worker-detail-card';
      card.dataset.workerKey = key;
      card.dataset.workerName = w.name;
      card.innerHTML = `
        <div class="worker-detail-head">
          <div class="row-head">
            <div class="row-left truncate">
              <span class="worker-caret" aria-hidden="true">▸</span>
              <span class="status-dot wd-dot"></span>
              <span class="worker-tag wd-name"></span>
              <span class="chip accent wd-model"></span>
            </div>
            <div class="w-actions">
              <button type="button" class="btn btn-xs btn-danger-xs wd-stop-btn" data-action="stop-worker" hidden></button>
              <span class="chip wd-status"></span>
            </div>
          </div>
          <div class="w-submeta wd-submeta" hidden></div>
        </div>
        <div class="collapse-wrap wd-body-wrap" aria-hidden="true">
          <div class="collapse-inner">
            <div class="worker-detail-body">
              <div class="inline-err wd-err" hidden></div>
              <div class="detail-section">
                <div class="detail-sec-head">
                  <span class="detail-sec-title wd-turns-label"></span>
                  <button type="button" class="btn btn-xs btn-ghost wd-copy-btn" data-action="copy-output" hidden></button>
                </div>
                <div class="turns-timeline wd-turns-list"></div>
              </div>
              <div class="detail-section">
                <div class="followup-box">
                  <textarea class="followup-input wd-followup-input" rows="2"></textarea>
                  <div class="followup-foot">
                    <span class="followup-note wd-followup-note"></span>
                    <button type="button" class="btn btn-primary btn-xs wd-followup-send" data-action="send-followup"></button>
                  </div>
                </div>
              </div>
              <div class="detail-section">
                <div class="detail-sec-head">
                  <span class="detail-sec-title wd-files-label"></span>
                </div>
                <div class="file-link-list wd-files-list"></div>
              </div>
              <div class="detail-section">
                <div class="detail-sec-head">
                  <span class="detail-sec-title wd-logs-label"></span>
                </div>
                <pre class="log-pre wd-log-pre"></pre>
              </div>
            </div>
          </div>
        </div>
      `;
      dom.workersDetailList.appendChild(card);
    }

    card.classList.toggle('is-open', isOpen);
    card.querySelector('.wd-dot').className = `status-dot ${wTone}${isRunning ? ' is-pulsing' : ''} wd-dot`;

    const nameEl = card.querySelector('.wd-name');
    nameEl.className = `worker-tag ${hueCls} wd-name`;
    const nameTxt = `@${w.name}`;
    if (nameEl.textContent !== nameTxt) nameEl.textContent = nameTxt;

    const modelEl = card.querySelector('.wd-model');
    const modelTxt = `${w.modelDisplayName || w.model} · ${w.reasoningEffort}`;
    if (modelEl.textContent !== modelTxt) modelEl.textContent = modelTxt;

    const stopBtn = card.querySelector('.wd-stop-btn');
    stopBtn.dataset.name = w.name;
    stopBtn.hidden = !isRunning;
    stopBtn.disabled = state.stoppingKeys.has(key) || state.stoppingKeys.has(`${plan.id}:__all__`);
    stopBtn.textContent = t(loc, 'workerStopBtn');
    stopBtn.title = t(loc, 'workerStopTitle', { name: w.name });

    const statusEl = card.querySelector('.wd-status');
    statusEl.className = `chip ${wTone} wd-status`;
    if (statusEl.textContent !== wLabel) statusEl.textContent = wLabel;

    // Submeta pills
    const submetaEl = card.querySelector('.wd-submeta');
    const pills = [{ text: w.workspace || 'share', title: baseDir || (w.workspace || 'share') }];
    if (st?.turns?.length) {
      pills.push({ text: t(loc, 'workerTurns', { count: st.turns.length }), title: '' });
    }
    if (st?.lastDurationMs) {
      pills.push({ text: formatDurationMs(st.lastDurationMs), title: '' });
    }
    if (st?.threadId) {
      const shortTid = st.threadId.length > 14 ? `${st.threadId.slice(0, 12)}…` : st.threadId;
      pills.push({
        text: `${t(loc, 'workerThreadLabel')}: ${shortTid}`,
        title: `threadId: ${st.threadId}`,
      });
    }
    if (isReclaimed) {
      pills.push({
        text: t(loc, 'workerReclaimedTag'),
        title: `sessionReclaimedAt: ${st.sessionReclaimedAt}`,
      });
    }
    if (st?.branch) {
      pills.push({
        text: `${t(loc, 'workerBranchLabel')}: ${st.branch}`,
        title: st.worktreePath ? `${st.branch}\n${st.worktreePath}` : st.branch,
      });
    }
    const usageObj = st?.totalUsage?.input_tokens || st?.totalUsage?.output_tokens
      ? st.totalUsage
      : st?.usage;
    if (usageObj && (usageObj.input_tokens || usageObj.output_tokens)) {
      pills.push({
        text: t(loc, 'workerTokens', {
          input: formatCompactTokens(usageObj.input_tokens),
          output: formatCompactTokens(usageObj.output_tokens),
        }),
        title: `input=${usageObj.input_tokens || 0}, cached=${usageObj.cached_input_tokens || 0}, output=${usageObj.output_tokens || 0}, reasoning=${usageObj.reasoning_output_tokens || 0}`,
      });
    }
    const pillSig = pills.map((p) => `${p.text}|${p.title}`).join(';;');
    submetaEl.hidden = pills.length === 0;
    if (submetaEl.dataset.sig !== pillSig) {
      submetaEl.dataset.sig = pillSig;
      const frag = document.createDocumentFragment();
      for (const p of pills) {
        const span = document.createElement('span');
        span.className = 'w-pill mono';
        span.textContent = p.text;
        if (p.title) span.title = p.title;
        frag.appendChild(span);
      }
      submetaEl.replaceChildren(frag);
    }

    const bodyWrap = card.querySelector('.wd-body-wrap');
    bodyWrap.classList.toggle('is-open', isOpen);
    bodyWrap.setAttribute('aria-hidden', isOpen ? 'false' : 'true');

    const errEl = card.querySelector('.wd-err');
    errEl.hidden = !st?.error;
    if (st?.error && errEl.textContent !== st.error) errEl.textContent = st.error;

    // 1. Multi-Turn Conversation Timeline (Instruction vs Response)
    const turns = Array.isArray(st?.turns) ? st.turns : [];
    card.querySelector('.wd-turns-label').textContent = t(loc, 'detailTurnsLabel', {
      count: turns.length,
    });
    const copyBtn = card.querySelector('.wd-copy-btn');
    copyBtn.dataset.name = w.name;
    copyBtn.textContent = t(loc, 'detailCopyBtn');
    copyBtn.hidden = !st?.lastMessage;

    const turnsHost = card.querySelector('.wd-turns-list');
    const turnsSig = `${loc}|${turns.length}|${w.task || ''}|${st?.lastMessage || ''}|${isRunning}|${turns.map((tr) => `${tr.turnIndex}:${tr.completedAt || tr.ts || ''}:${(tr.response || '').length}`).join(',')}`;
    if (turnsHost.dataset.sig !== turnsSig) {
      turnsHost.dataset.sig = turnsSig;
      const frag = document.createDocumentFragment();

      if (turns.length === 0) {
        // Initial pre-completion card showing assigned Task Brief (+ live activity/partial output)
        const tc = document.createElement('div');
        tc.className = 'turn-card';
        const head = document.createElement('div');
        head.className = 'turn-card-head';
        head.textContent = `${t(loc, 'detailTaskLabel')}`;

        const promptBubble = document.createElement('div');
        promptBubble.className = 'turn-bubble role-prompt';
        const pRole = document.createElement('span');
        pRole.className = 'turn-role-tag';
        pRole.textContent = t(loc, 'detailPromptRole');
        const pBody = document.createElement('div');
        pBody.className = 'turn-body-text';
        pBody.textContent = w.task || t(loc, 'taskToggleEmpty');
        promptBubble.append(pRole, pBody);

        tc.append(head, promptBubble);
        if (st?.lastMessage || isRunning) {
          const respBubble = document.createElement('div');
          respBubble.className = 'turn-bubble role-response';
          const rRole = document.createElement('span');
          rRole.className = 'turn-role-tag';
          rRole.textContent = t(loc, 'detailResponseRole');
          const rBody = document.createElement('div');
          rBody.className = 'turn-body-text';
          rBody.textContent = st?.lastMessage || st?.currentActivity || t(loc, 'overviewNoActivity');
          respBubble.append(rRole, rBody);
          tc.appendChild(respBubble);
        }
        frag.appendChild(tc);
      } else {
        for (const tr of turns) {
          const tc = document.createElement('div');
          tc.className = 'turn-card';

          const head = document.createElement('div');
          head.className = 'turn-card-head';
          const leftHead = document.createElement('span');
          const tsPart = formatShortTime(tr.ts || tr.completedAt);
          leftHead.textContent = `${t(loc, 'detailTurnIndex', { n: tr.turnIndex || 1 })}${tsPart ? ` · ${tsPart}` : ''}`;
          const rightHead = document.createElement('span');
          rightHead.className = 'mono';
          const headMeta = [];
          if (tr.durationMs) headMeta.push(formatDurationMs(tr.durationMs));
          if (tr.usage && (tr.usage.input_tokens || tr.usage.output_tokens)) {
            headMeta.push(
              t(loc, 'workerTokens', {
                input: formatCompactTokens(tr.usage.input_tokens),
                output: formatCompactTokens(tr.usage.output_tokens),
              }),
            );
          }
          rightHead.textContent = headMeta.join(' · ');
          head.append(leftHead, rightHead);

          const promptBubble = document.createElement('div');
          promptBubble.className = 'turn-bubble role-prompt';
          const pRole = document.createElement('span');
          pRole.className = 'turn-role-tag';
          pRole.textContent = t(loc, 'detailPromptRole');
          const pBody = document.createElement('div');
          pBody.className = 'turn-body-text';
          pBody.textContent = tr.prompt || tr.promptPreview || w.task || '';
          promptBubble.append(pRole, pBody);

          const respBubble = document.createElement('div');
          respBubble.className = 'turn-bubble role-response';
          const rRole = document.createElement('span');
          rRole.className = 'turn-role-tag';
          rRole.textContent = t(loc, 'detailResponseRole');
          const rBody = document.createElement('div');
          rBody.className = 'turn-body-text';
          rBody.textContent =
            tr.response || tr.lastMessagePreview || tr.error || t(loc, 'detailOutputEmpty');
          respBubble.append(rRole, rBody);

          tc.append(head, promptBubble, respBubble);
          frag.appendChild(tc);
        }
      }
      turnsHost.replaceChildren(frag);
    }

    // 2. Quick Follow-Up Composer (never clobber user's active typing during poll!)
    const canFollowUp = Boolean(st?.threadId) && !isRunning && !isReclaimed && !isSending;
    const ta = card.querySelector('.wd-followup-input');
    ta.dataset.followupKey = key;
    ta.dataset.workerName = w.name;
    ta.placeholder = isReclaimed
      ? t(loc, 'followupDisabledReclaimed')
      : isRunning
        ? t(loc, 'followupDisabledRunning')
        : !st?.threadId
          ? t(loc, 'followupDisabledNoThread')
          : t(loc, 'followupPlaceholder');
    ta.disabled = !canFollowUp;
    const savedDraft = state.followupDrafts.get(key) ?? '';
    if (document.activeElement !== ta && ta.value !== savedDraft) {
      ta.value = savedDraft;
    }

    const noteEl = card.querySelector('.wd-followup-note');
    let noteTxt = '';
    let noteWarn = false;
    if (isReclaimed) {
      noteTxt = t(loc, 'followupDisabledReclaimed');
      noteWarn = true;
    } else if (isRunning) {
      noteTxt = t(loc, 'followupDisabledRunning');
    } else if (!st?.threadId) {
      noteTxt = t(loc, 'followupDisabledNoThread');
    }
    if (noteEl.textContent !== noteTxt) noteEl.textContent = noteTxt;
    noteEl.classList.toggle('is-warn', noteWarn);

    const sendBtn = card.querySelector('.wd-followup-send');
    sendBtn.dataset.name = w.name;
    sendBtn.dataset.canSend = canFollowUp ? '1' : '0';
    sendBtn.textContent = isSending ? t(loc, 'followupSendingBtn') : t(loc, 'followupSendBtn');
    sendBtn.disabled = !canFollowUp || !ta.value.trim();

    // 3. Clickable Changed Files (toggle-aux-pane -> graceful clipboard copy fallback)
    const files = Array.isArray(st?.changedFiles) ? st.changedFiles : [];
    card.querySelector('.wd-files-label').textContent = t(loc, 'detailFilesLabel', {
      count: files.length,
    });
    const filesList = card.querySelector('.wd-files-list');
    const filesSig = `${loc}|${baseDir}|${files.join('\n')}`;
    if (filesList.dataset.sig !== filesSig) {
      filesList.dataset.sig = filesSig;
      if (files.length === 0) {
        const emptySpan = document.createElement('div');
        emptySpan.className = 'detail-box is-empty';
        emptySpan.textContent = t(loc, 'detailFilesEmpty');
        filesList.replaceChildren(emptySpan);
      } else {
        const frag = document.createDocumentFragment();
        for (const fPath of files) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'file-link-btn';
          btn.dataset.action = 'open-file';
          btn.dataset.filePath = fPath;
          btn.dataset.baseDir = baseDir;
          btn.title = `${resolveFileFullPath(fPath, baseDir)}\n${t(loc, 'detailFileOpenHint')}`;

          const pathSpan = document.createElement('span');
          pathSpan.className = 'file-link-path';
          pathSpan.textContent = fPath;

          const actionSpan = document.createElement('span');
          actionSpan.className = 'file-link-action';
          actionSpan.textContent = state.isGlobalView ? t(loc, 'detailCopyBtn') : '↗';

          btn.append(pathSpan, actionSpan);
          frag.appendChild(btn);
        }
        filesList.replaceChildren(frag);
      }
    }

    // 4. Full Event Log
    const events = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
    card.querySelector('.wd-logs-label').textContent = t(loc, 'detailLogsLabel', {
      count: events.length,
    });
    const preEl = card.querySelector('.wd-log-pre');
    const logText = events.length
      ? events.map((e) => `[${formatShortTime(e.ts)}] ${e.text}`).join('\n')
      : t(loc, 'detailLogsEmpty');
    if (preEl.textContent !== logText) {
      const wasAtBottom =
        preEl.scrollTop + preEl.clientHeight >= preEl.scrollHeight - 8;
      preEl.textContent = logText;
      if (wasAtBottom) preEl.scrollTop = preEl.scrollHeight;
    }
  }

  for (const [key, card] of existingCards) {
    if (!keepKeys.has(key)) card.remove();
  }
}

// 4th Sub-View: Pure Native SVG Star-Topology Graph (Coordinator -> @workers)
function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== null) el.textContent = String(text);
  return el;
}

function truncateSvgLabel(str, maxLen) {
  const s = String(str || '');
  return s.length <= maxLen ? s : `${s.slice(0, Math.max(0, maxLen - 1))}…`;
}

function patchGraphSubView(plan, workerStates) {
  if (!state.mounted || !plan) return;
  const loc = getLocale();
  const workers = Array.isArray(plan.workers) ? plan.workers : [];

  const sig = `${loc}|${plan.id}|${workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const effStatus = st?.status || (plan.status === 'launched' ? 'pending' : plan.status);
      const u = st?.totalUsage?.input_tokens || st?.totalUsage?.output_tokens ? st.totalUsage : st?.usage;
      return `${w.name}:${w.model}:${effStatus}:${st?.lastDurationMs || 0}:${u?.input_tokens || 0}:${u?.output_tokens || 0}`;
    })
    .join('|')}`;

  if (dom.graphStage.dataset.sig === sig) return;
  dom.graphStage.dataset.sig = sig;

  const W = 560;
  const count = workers.length;
  const H = count <= 2 ? 276 : count <= 4 ? 360 : 410;
  const hubW = 148;
  const hubH = 48;
  const nodeW = 160;
  const nodeH = 60;

  const cx = W / 2;
  const cy = count <= 2 ? 64 : H / 2;

  const positions = [];
  if (count === 1) {
    positions.push({ x: cx, y: 204 });
  } else if (count === 2) {
    positions.push({ x: 144, y: 204 });
    positions.push({ x: 416, y: 204 });
  } else {
    const rx = 186;
    const ry = count <= 4 ? 124 : 148;
    for (let i = 0; i < count; i++) {
      const angle = -Math.PI / 2 + (2 * Math.PI * i) / count;
      positions.push({
        x: Math.round(cx + rx * Math.cos(angle)),
        y: Math.round(cy + ry * Math.sin(angle)),
      });
    }
  }

  const svg = svgEl('svg', {
    class: 'graph-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': plan.swarmTitle || 'Codex Swarm Graph',
  });

  // Edges layer (drawn beneath nodes)
  const edgesLayer = svgEl('g');
  const nodesLayer = svgEl('g');

  workers.forEach((w, idx) => {
    const pos = positions[idx];
    const st = workerStates.find((x) => x.workerName === w.name);
    const effStatus = st?.status || (plan.status === 'launched' ? 'pending' : plan.status);
    const [statusLabel, statusTone] = statusMeta(effStatus, loc);

    const edgeClass =
      effStatus === 'running'
        ? 'graph-edge is-running'
        : effStatus === 'completed'
          ? 'graph-edge is-completed'
          : effStatus === 'failed'
            ? 'graph-edge is-failed'
            : effStatus === 'interrupted' || effStatus === 'cancelled'
              ? 'graph-edge is-warn'
              : 'graph-edge';

    const midX = (cx + pos.x) / 2;
    const midY = (cy + pos.y) / 2;
    const pathD = `M ${cx} ${cy} Q ${midX} ${count <= 2 ? midY : cy} ${pos.x} ${pos.y}`;
    edgesLayer.appendChild(svgEl('path', { class: edgeClass, d: pathD }));

    const toneClass =
      effStatus === 'running'
        ? 'tone-running'
        : effStatus === 'completed'
          ? 'tone-completed'
          : effStatus === 'failed'
            ? 'tone-failed'
            : effStatus === 'interrupted' || effStatus === 'cancelled'
              ? 'tone-warn'
              : '';

    const g = svgEl('g', {
      class: `graph-node${toneClass ? ` ${toneClass}` : ''}`,
      transform: `translate(${pos.x - nodeW / 2}, ${pos.y - nodeH / 2})`,
    });
    g.dataset.workerName = w.name;

    g.appendChild(
      svgEl('rect', {
        class: 'node-rect',
        x: 0,
        y: 0,
        width: nodeW,
        height: nodeH,
        rx: 9,
      }),
    );

    const dotFill =
      statusTone === 'ok'
        ? 'var(--ok)'
        : statusTone === 'accent'
          ? 'var(--accent)'
          : statusTone === 'danger'
            ? 'var(--danger)'
            : statusTone === 'warn'
              ? 'var(--warn)'
              : 'var(--fg-3)';

    g.appendChild(
      svgEl('circle', {
        cx: 13,
        cy: 17,
        r: 4,
        fill: dotFill,
      }),
    );

    g.appendChild(
      svgEl(
        'text',
        {
          x: 23,
          y: 21,
          fill: 'var(--fg)',
          'font-size': '11.5',
          'font-weight': '600',
          'font-family': 'var(--font-mono)',
        },
        truncateSvgLabel(`@${w.name}`, 16),
      ),
    );

    g.appendChild(
      svgEl(
        'text',
        {
          x: nodeW - 9,
          y: 20,
          'text-anchor': 'end',
          fill: dotFill,
          'font-size': '10',
          'font-weight': '600',
        },
        truncateSvgLabel(statusLabel, 10),
      ),
    );

    g.appendChild(
      svgEl(
        'text',
        {
          x: 11,
          y: 37,
          fill: 'var(--fg-2)',
          'font-size': '10.5',
          'font-family': 'var(--font-mono)',
        },
        truncateSvgLabel(`${w.model} · ${w.reasoningEffort}`, 22),
      ),
    );

    const u = st?.totalUsage?.input_tokens || st?.totalUsage?.output_tokens ? st.totalUsage : st?.usage;
    const statsParts = [];
    if (st?.lastDurationMs) statsParts.push(formatDurationMs(st.lastDurationMs));
    if (u && (u.input_tokens || u.output_tokens)) {
      statsParts.push(`${formatCompactTokens(u.input_tokens)}/${formatCompactTokens(u.output_tokens)} tok`);
    }
    if (statsParts.length === 0) statsParts.push(w.workspace || 'share');

    g.appendChild(
      svgEl(
        'text',
        {
          x: 11,
          y: 51,
          fill: 'var(--fg-3)',
          'font-size': '9.8',
          'font-family': 'var(--font-mono)',
        },
        truncateSvgLabel(statsParts.join(' · '), 24),
      ),
    );

    nodesLayer.appendChild(g);
  });

  // Center Coordinator Hub Node
  const hubG = svgEl('g', {
    transform: `translate(${cx - hubW / 2}, ${cy - hubH / 2})`,
  });
  hubG.appendChild(
    svgEl('rect', {
      class: 'graph-hub-rect',
      x: 0,
      y: 0,
      width: hubW,
      height: hubH,
      rx: 10,
    }),
  );
  hubG.appendChild(
    svgEl('circle', {
      cx: 16,
      cy: 19,
      r: 4.5,
      fill: 'var(--accent)',
    }),
  );
  hubG.appendChild(
    svgEl(
      'text',
      {
        x: 27,
        y: 23,
        fill: 'var(--fg)',
        'font-size': '12',
        'font-weight': '700',
      },
      t(loc, 'graphCoordinatorTitle'),
    ),
  );
  hubG.appendChild(
    svgEl(
      'text',
      {
        x: 16,
        y: 38,
        fill: 'var(--fg-3)',
        'font-size': '10',
      },
      truncateSvgLabel(t(loc, 'graphCoordinatorSub'), 20),
    ),
  );
  nodesLayer.appendChild(hubG);

  svg.append(edgesLayer, nodesLayer);
  dom.graphStage.replaceChildren(svg);
}

async function runProactiveReclaim(forceDirtyWorktrees = false) {
  if (state.reclaiming) return;
  state.reclaiming = true;
  patchReclaimCard();

  try {
    const args = {
      forceAllFinished: true,
      forceDirtyWorktrees: Boolean(forceDirtyWorktrees),
    };
    if (state.dashboard?.activePlan?.id) {
      args.protectPlanId = state.dashboard.activePlan.id;
    }
    const res = await app.callServerTool({
      name: 'codex_reclaim_resources',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Reclaim failed');
    }
    const sc = res?.structuredContent;
    const loc = getLocale();
    if (sc?.reclaimStats && state.dashboard) {
      state.dashboard.reclaimStats = sc.reclaimStats;
    }
    const s = sc?.summary;
    if (s) {
      const totalCleaned =
        (s.reclaimedSessions || 0) +
        (s.reclaimedWorktrees || 0) +
        (s.reclaimedPlans || 0);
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
    showToast(
      t(getLocale(), 'toastReclaimFailed', { error: err?.message || err }),
      'error',
    );
  } finally {
    state.reclaiming = false;
    patchReclaimCard();
  }
}

async function sendFollowupAction(planId, workerName) {
  const key = `${planId}:${workerName}`;
  if (state.sendingFollowups.has(key)) return;
  const draft = String(state.followupDrafts.get(key) || '').trim();
  if (!draft) return;

  state.sendingFollowups.add(key);
  patchWorkersDetailSubView();

  try {
    const res = await app.callServerTool({
      name: 'codex_worker_send',
      arguments: {
        planId,
        workerName,
        message: draft,
      },
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Follow-up failed');
    }
    state.followupDrafts.set(key, '');
    showToast(t(getLocale(), 'toastFollowupSent', { name: workerName }), 'success');
    await loadState(true);
  } catch (err) {
    showToast(
      t(getLocale(), 'toastFollowupFailed', { error: err?.message || err }),
      'error',
    );
  } finally {
    state.sendingFollowups.delete(key);
    patchWorkersDetailSubView();
  }
}

async function stopWorkerAction(planId, workerName) {
  const stopKey = `${planId}:${workerName || '__all__'}`;
  if (state.stoppingKeys.has(stopKey)) return;
  state.stoppingKeys.add(stopKey);
  patchSwarmDashboardIncremental();

  try {
    const args = { planId };
    if (workerName) args.workerName = workerName;
    const res = await app.callServerTool({
      name: 'codex_worker_stop',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Stop failed');
    }
    const loc = getLocale();
    showToast(
      workerName
        ? t(loc, 'toastWorkerStopped', { name: workerName })
        : t(loc, 'toastAllStopped'),
      'info',
    );
    await loadState(true);
  } catch (err) {
    showToast(
      t(getLocale(), 'toastStopFailed', { error: err?.message || err }),
      'error',
    );
  } finally {
    state.stoppingKeys.delete(stopKey);
    patchSwarmDashboardIncremental();
  }
}

function patchAll() {
  mountShellOnce();
  patchStaticI18n();
  patchPolicyBar();
  patchTabVisibility();
  patchSwarmSubViewVisibility();
  patchModelsIncremental();
  patchReclaimCard();
  patchSwarmDashboardIncremental();
}

function hasActiveRunningWork(sc) {
  if (!sc?.activePlan) return false;
  return (sc.workerStates || []).some(
    (w) => w.status === 'running' || w.status === 'pending',
  );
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
  if (state.boundConversationId) {
    return { conversationId: state.boundConversationId };
  }
  if (state.isGlobalView && state.selectedGlobalPlanId) {
    return { planId: state.selectedGlobalPlanId };
  }
  if (state.boundPlanId) {
    return { planId: state.boundPlanId };
  }
  return {};
}

async function loadState(isSilent = false) {
  try {
    const res = await app.callServerTool({
      name: 'app_get_dashboard_state',
      arguments: buildScopedArgs(),
    });
    const sc = res?.structuredContent;
    if (!sc) return;

    state.dashboard = sc;
    if (!state.isGlobalView && sc.boundConversationId && !state.boundConversationId) {
      state.boundConversationId = sc.boundConversationId;
    }
    if (sc.activePlan?.id) {
      state.boundPlanId = sc.activePlan.id;
      if (state.isGlobalView) {
        state.selectedGlobalPlanId = sc.activePlan.id;
      }
    }

    // In left-sidebar global view (no conversationId), auto-select the most recent plan
    if (
      state.isGlobalView &&
      !sc.activePlan &&
      Array.isArray(sc.recentPlans) &&
      sc.recentPlans.length > 0
    ) {
      state.selectedGlobalPlanId = sc.recentPlans[0].id;
      if (!state.userPickedTab && sc.recentPlans[0].runningCount > 0) {
        state.tab = 'swarm';
      }
      await loadState(true);
      return;
    }

    patchAll();
    scheduleSmartPoll();
  } catch (err) {
    if (!isSilent) {
      showToast(
        t(getLocale(), 'toastSyncFailed', { error: err?.message || err }),
        true,
      );
    }
  }
}

async function saveSettingsPatch(patch, okMsgBuilder) {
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
      patchPolicyBar();
      patchModelsIncremental();
      patchReclaimCard();
      patchSwarmDashboardIncremental();
    }
    const loc = getLocale();
    const msg =
      typeof okMsgBuilder === 'function' ? okMsgBuilder(loc) : okMsgBuilder;
    if (msg) showToast(msg);
  } catch (err) {
    showToast(
      t(getLocale(), 'toastSaveFailed', { error: err?.message || err }),
      true,
    );
  } finally {
    setBusy(false);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.mounted) {
    loadState(true);
  }
});

app.ontoolinput = ({ arguments: args }) => {
  if (args?.conversationId) {
    state.boundConversationId = args.conversationId;
    state.isGlobalView = false;
    document.body.classList.remove('is-global-view');
  }
  if (args?.planId) state.boundPlanId = args.planId;
  if (args?.tab === 'models') {
    state.userPickedTab = true;
    state.tab = 'models';
  } else if (args?.tab === 'swarm' || args?.tab === 'workers' || args?.tab === 'plan') {
    state.userPickedTab = true;
    state.tab = 'swarm';
  }
  patchTabVisibility();
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc?.conversationId) {
    state.boundConversationId = sc.conversationId;
    state.isGlobalView = false;
    document.body.classList.remove('is-global-view');
  }
  if (sc?.planId) state.boundPlanId = sc.planId;
  if (sc?.tab === 'models') {
    state.userPickedTab = true;
    state.tab = 'models';
  } else if (sc?.tab === 'swarm' || sc?.tab === 'workers' || sc?.tab === 'plan') {
    state.userPickedTab = true;
    state.tab = 'swarm';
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

  // Detect left-sidebar global surface (no conversation capabilities & no bound conversationId)
  const caps = app.getHostCapabilities() || {};
  state.isGlobalView =
    !state.boundConversationId && !caps.message && !caps.updateModelContext;
  document.body.classList.toggle('is-global-view', state.isGlobalView);

  await loadState(false);
}

init().catch((err) => {
  showToast(
    t(getLocale(), 'toastConnectFailed', { error: err?.message || err }),
    true,
  );
});
