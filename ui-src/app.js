import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  formatEffortLabel,
  formatShellEffortLabel,
  normalizeLocale,
  t,
} from './i18n.js';
import { applyThemeToDocument } from './shared.js';

const app = new App({ name: 'Codex Swarm', version: '1.6.0' }, {});

const FALLBACK_NATIVE_MODELS = [
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'extra'], hasEfforts: true },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'extra'], hasEfforts: true },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'], hasEfforts: true },
  { id: 'claude-sonnet-5-5-thinking', name: 'Claude Sonnet 5.5 (thinking)', efforts: [], hasEfforts: false },
  { id: 'claude-opus-5-5-thinking', name: 'Claude Opus 5.5 (thinking)', efforts: [], hasEfforts: false },
];

const state = {
  tab: 'models', // 'models' | 'swarm'
  boundConversationId: null,
  boundPlanId: null,
  dashboard: null,
  expandedLogs: new Set(),
  openGroups: new Set(['__visible__']),
  shellOpen: false,
  busy: false,
  pollTimer: null,
  toasts: [],
  lastSelectionMode: null,
  lastTab: null,
  lastShellSummary: null,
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
  const durationMs = tone === 'error' ? 3800 : 2200;

  // Coalesce identical active toast by resetting its timer & countdown hairline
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

  // Enforce max 2 active toasts so rapid clicks smoothly evict the oldest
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

function normalizeNativeKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function getNativeCatalogModels() {
  const models = state.dashboard?.nativeCatalog?.models;
  return Array.isArray(models) && models.length > 0
    ? models
    : FALLBACK_NATIVE_MODELS;
}

function statusMeta(status, locale) {
  const map = {
    awaiting_approval: ['statusAwaiting', 'warn'],
    approved: ['statusApproved', 'ok'],
    launched: ['statusLaunched', 'accent'],
    cancelled: ['statusCancelled', 'danger'],
    pending: ['statusPending', 'muted'],
    running: ['statusRunning', 'accent'],
    waiting: ['statusWaiting', 'ok'],
    failed: ['statusFailed', 'danger'],
  };
  const [key, tone] = map[status] || ['statusReady', 'muted'];
  return [t(locale, key), tone];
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

        <div class="shell-card" id="shell-card">
          <div class="shell-card-head" id="shell-card-head" role="button" tabindex="0" aria-expanded="false">
            <span class="shell-card-left truncate">
              <span class="shell-caret" aria-hidden="true">▸</span>
              <span class="shell-card-title truncate" id="shell-card-title"></span>
            </span>
            <span class="shell-card-right">
              <span class="tiny mono shell-summary readout-text truncate" id="shell-summary"></span>
              <span class="help-wrap" id="shell-help-wrap">
                <button type="button" class="help-trigger" id="shell-help-btn">?</button>
                <div class="help-popover" role="tooltip">
                  <div class="help-popover-title" id="shell-help-title"></div>
                  <div id="shell-help-body"></div>
                </div>
              </span>
            </span>
          </div>
          <div class="collapse-wrap" id="shell-collapse-wrap" aria-hidden="true">
            <div class="collapse-inner">
              <div class="shell-card-body">
                <div class="shell-card-controls">
                  <div class="shell-field">
                    <label class="shell-field-label" for="set-shell-model" id="lbl-shell-model"></label>
                    <select id="set-shell-model" data-busy-lock="1" tabindex="-1"></select>
                  </div>
                  <div class="shell-field">
                    <label class="shell-field-label" for="set-shell-effort" id="lbl-shell-effort"></label>
                    <select id="set-shell-effort" data-busy-lock="1" tabindex="-1"></select>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div id="view-swarm" class="tab-panel" hidden>
        <div class="surface empty-box" id="swarm-empty">
          <div id="swarm-empty-title"></div>
          <div class="tiny" id="swarm-empty-hint" style="margin-top:4px;"></div>
        </div>
        <div class="surface" id="swarm-plan-card" hidden>
          <div class="kv-row">
            <div class="row-left truncate">
              <span class="status-dot muted" id="plan-status-dot"></span>
              <strong class="truncate" id="plan-title" style="font-size:13px;"></strong>
            </div>
            <div class="kv-control" style="flex:0 0 auto;">
              <span class="chip" id="plan-status-chip"></span>
            </div>
          </div>
          <div id="swarm-workers-list"></div>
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
  dom.shellCard = document.getElementById('shell-card');
  dom.shellCardHead = document.getElementById('shell-card-head');
  dom.shellCollapseWrap = document.getElementById('shell-collapse-wrap');
  dom.shellCardTitle = document.getElementById('shell-card-title');
  dom.shellSummary = document.getElementById('shell-summary');
  dom.shellHelpWrap = document.getElementById('shell-help-wrap');
  dom.shellHelpBtn = document.getElementById('shell-help-btn');
  dom.shellHelpTitle = document.getElementById('shell-help-title');
  dom.shellHelpBody = document.getElementById('shell-help-body');
  dom.lblShellModel = document.getElementById('lbl-shell-model');
  dom.lblShellEffort = document.getElementById('lbl-shell-effort');
  dom.shellModelSelect = document.getElementById('set-shell-model');
  dom.shellEffortSelect = document.getElementById('set-shell-effort');
  dom.swarmEmpty = document.getElementById('swarm-empty');
  dom.swarmEmptyTitle = document.getElementById('swarm-empty-title');
  dom.swarmEmptyHint = document.getElementById('swarm-empty-hint');
  dom.swarmPlanCard = document.getElementById('swarm-plan-card');
  dom.planStatusDot = document.getElementById('plan-status-dot');
  dom.planTitle = document.getElementById('plan-title');
  dom.planStatusChip = document.getElementById('plan-status-chip');
  dom.swarmWorkersList = document.getElementById('swarm-workers-list');

  // Bind delegated & static events ONCE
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

  dom.shell.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      patchTabVisibility();
    });
  });

  const toggleShellCard = () => {
    state.shellOpen = !state.shellOpen;
    dom.shellCard.classList.toggle('is-open', state.shellOpen);
    dom.shellCardHead.setAttribute('aria-expanded', state.shellOpen ? 'true' : 'false');
    dom.shellCollapseWrap.classList.toggle('is-open', state.shellOpen);
    dom.shellCollapseWrap.setAttribute('aria-hidden', state.shellOpen ? 'false' : 'true');
    dom.shellModelSelect.tabIndex = state.shellOpen ? 0 : -1;
    dom.shellEffortSelect.tabIndex = state.shellOpen ? 0 : -1;
  };

  dom.shellCardHead.addEventListener('click', () => {
    toggleShellCard();
  });

  dom.shellCardHead.addEventListener('keydown', (e) => {
    if (e.target !== dom.shellCardHead) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleShellCard();
    }
  });

  // Prevent clicking/activating '?' tooltip inside header from toggling shell card
  dom.shellHelpWrap.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  dom.shellHelpBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dom.shellHelpBtn.focus();
  });

  dom.shellHelpBtn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
    }
  });

  dom.shellModelSelect.addEventListener('change', () => {
    if (state.busy) return;
    const selectedName = dom.shellModelSelect.value;
    if (!selectedName) return;
    const models = getNativeCatalogModels();
    const entry =
      models.find((m) => m.name === selectedName) ||
      models.find((m) => m.id === normalizeNativeKey(selectedName));
    const curEff = state.dashboard?.settings?.defaultShellEffort || 'low';
    const efforts = Array.isArray(entry?.efforts) ? entry.efforts : [];
    const nextEffort =
      efforts.length === 0
        ? 'default'
        : efforts.includes(curEff)
          ? curEff
          : efforts.includes('low')
            ? 'low'
            : efforts[0];
    saveSettingsPatch(
      { defaultShellModel: selectedName, defaultShellEffort: nextEffort },
      (loc) =>
        t(loc, 'toastShellSaved', {
          model: selectedName,
          effort: formatShellEffortLabel(loc, nextEffort),
        }),
    );
  });

  dom.shellEffortSelect.addEventListener('change', () => {
    if (state.busy || dom.shellEffortSelect.disabled) return;
    const selectedName =
      dom.shellModelSelect.value ||
      state.dashboard?.settings?.defaultShellModel ||
      'Gemini 4 Hydrogen';
    const nextEffort = dom.shellEffortSelect.value || 'low';
    saveSettingsPatch(
      { defaultShellModel: selectedName, defaultShellEffort: nextEffort },
      (loc) =>
        t(loc, 'toastShellSaved', {
          model: selectedName,
          effort: formatShellEffortLabel(loc, nextEffort),
        }),
    );
  });

  // Select all visible Codex models into agentAllowedModels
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

  // Event delegation on single-group & hidden-group models list (full-row click + effort pills)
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

    // agent_auto multi-select toggle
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

  // Event delegation on conversation-scoped workers list
  dom.swarmWorkersList.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="toggle-log"]');
    if (!btn) return;
    const name = btn.dataset.name;
    if (state.expandedLogs.has(name)) state.expandedLogs.delete(name);
    else state.expandedLogs.add(name);
    patchSwarmWorkersIncremental();
  });

  state.mounted = true;
  patchStaticI18n();
  patchTabVisibility();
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

  dom.shellCardTitle.textContent = t(loc, 'shellCardTitle');
  dom.shellHelpBtn.setAttribute('aria-label', t(loc, 'shellHelpAria'));
  dom.shellHelpTitle.textContent = t(loc, 'shellHelpTitle');
  dom.shellHelpBody.textContent = t(loc, 'shellHelpBody');
  dom.lblShellModel.textContent = t(loc, 'shellModelLabel');
  dom.lblShellEffort.textContent = t(loc, 'shellEffortLabel');

  dom.swarmEmptyTitle.textContent = t(loc, 'workersEmptyTitle');
  dom.swarmEmptyHint.textContent = t(loc, 'workersEmptyHint');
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

function patchPolicyAndShell() {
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

  // Incrementally patch linked Native Relay Shell Model + Effort dropdowns
  const curModelName = s.defaultShellModel || 'Gemini 4 Hydrogen';
  const curEffort = s.defaultShellEffort || 'low';
  const catalogModels = getNativeCatalogModels();
  const curKey = normalizeNativeKey(curModelName);

  let activeEntry =
    catalogModels.find((m) => m.name === curModelName) ||
    catalogModels.find((m) => m.name.toLowerCase() === curModelName.toLowerCase()) ||
    catalogModels.find((m) => m.id === curKey) ||
    null;

  const optionModels = activeEntry
    ? catalogModels
    : [
        ...catalogModels,
        { id: curKey || '__custom__', name: curModelName, efforts: [], hasEfforts: false },
      ];
  if (!activeEntry) {
    activeEntry = optionModels[optionModels.length - 1];
  }

  const modelSig = optionModels.map((m) => m.name).join('|');
  if (dom.shellModelSelect.dataset.sig !== modelSig) {
    dom.shellModelSelect.dataset.sig = modelSig;
    const frag = document.createDocumentFragment();
    for (const m of optionModels) {
      const opt = document.createElement('option');
      opt.value = m.name;
      opt.textContent = m.name;
      frag.appendChild(opt);
    }
    dom.shellModelSelect.replaceChildren(frag);
  }
  if (dom.shellModelSelect.value !== activeEntry.name) {
    dom.shellModelSelect.value = activeEntry.name;
  }

  const efforts = Array.isArray(activeEntry.efforts) ? activeEntry.efforts : [];
  const isSingleTier = efforts.length === 0;
  const effOptions = isSingleTier ? ['default'] : efforts;
  const activeEffort = isSingleTier
    ? 'default'
    : efforts.includes(curEffort)
      ? curEffort
      : efforts.includes('low')
        ? 'low'
        : efforts[0];

  const effSig = `${loc}|${effOptions.join(',')}`;
  if (dom.shellEffortSelect.dataset.sig !== effSig) {
    dom.shellEffortSelect.dataset.sig = effSig;
    const frag = document.createDocumentFragment();
    for (const eff of effOptions) {
      const opt = document.createElement('option');
      opt.value = eff;
      opt.textContent = formatShellEffortLabel(loc, eff);
      frag.appendChild(opt);
    }
    dom.shellEffortSelect.replaceChildren(frag);
  }
  if (dom.shellEffortSelect.value !== activeEffort) {
    dom.shellEffortSelect.value = activeEffort;
  }
  dom.shellEffortSelect.dataset.lockedDisabled = isSingleTier ? '1' : '0';
  dom.shellEffortSelect.disabled = isSingleTier || state.busy;

  const shellEffLabel = formatShellEffortLabel(loc, activeEffort);
  const shellSummaryText = isSingleTier
    ? activeEntry.name
    : `${activeEntry.name} · ${shellEffLabel}`;
  const shellSummaryChanged =
    state.lastShellSummary !== null && state.lastShellSummary !== shellSummaryText;
  state.lastShellSummary = shellSummaryText;
  if (dom.shellSummary.textContent !== shellSummaryText) {
    dom.shellSummary.textContent = shellSummaryText;
  }
  if (shellSummaryChanged) {
    dom.shellSummary.classList.remove('is-switching');
    void dom.shellSummary.offsetWidth;
    dom.shellSummary.classList.add('is-switching');
  }
  dom.shellSummary.title = `${activeEntry.name} · ${shellEffLabel}`;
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

  // Agent Auto mode pool bar (smooth CSS grid-template-rows expand/collapse, always populated)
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

    // Maintain exact newest-to-oldest order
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

      // Effort strip: ALWAYS retain ['auto', ...m.supportedEfforts] in DOM so
      // auto-pill smoothly shrinks/expands via CSS transition without layout jumps.
      // - global_fixed: all rows interactive, active green check on defaultCodexModel + defaultCodexEffort
      // - agent_auto: ONLY checked rows interactive (with 'auto' pill + concrete levels backed by agentModelEfforts[slug]);
      //   unchecked rows smoothly collapse 'auto' pill and show muted readonly capability tags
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

// Strict conversation-isolated worker monitor (shows ONLY activePlan for current conversation)
function patchSwarmWorkersIncremental() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];

  if (!plan) {
    dom.swarmEmpty.hidden = false;
    dom.swarmPlanCard.hidden = true;
    dom.swarmWorkersList.replaceChildren();
    return;
  }

  dom.swarmEmpty.hidden = true;
  dom.swarmPlanCard.hidden = false;

  const [stLabel, stTone] = statusMeta(plan.status, loc);
  dom.planStatusDot.className = `status-dot ${stTone}`;
  if (dom.planTitle.textContent !== plan.swarmTitle) {
    dom.planTitle.textContent = plan.swarmTitle;
  }
  dom.planStatusChip.className = `chip ${stTone}`;
  if (dom.planStatusChip.textContent !== stLabel) {
    dom.planStatusChip.textContent = stLabel;
  }

  const existingRows = new Map();
  for (const el of dom.swarmWorkersList.children) {
    if (el.dataset?.workerKey) existingRows.set(el.dataset.workerKey, el);
  }
  const keepKeys = new Set();

  for (const w of plan.workers || []) {
    const key = `${plan.id}:${w.name}`;
    keepKeys.add(key);

    const st = workerStates.find((x) => x.workerName === w.name);
    const effectiveStatus =
      w.provider === 'native'
        ? plan.status === 'launched'
          ? 'waiting'
          : plan.status
        : st?.status || (plan.status === 'launched' ? 'pending' : plan.status);
    const [wLabel, wTone] = statusMeta(effectiveStatus, loc);
    const logOpen = state.expandedLogs.has(w.name);
    const eventsText = (st?.recentEvents || [])
      .slice(-8)
      .map((e) => `[${(e.ts || '').slice(11, 19)}] ${e.text}`)
      .join('\n');

    let row = existingRows.get(key);
    if (!row) {
      row = document.createElement('div');
      row.className = 'worker-row';
      row.dataset.workerKey = key;
      row.innerHTML = `
        <div class="row-head">
          <div class="row-left truncate">
            <span class="status-dot w-dot"></span>
            <span class="mono w-name" style="color:var(--fg);font-weight:600;"></span>
            <span class="chip w-model"></span>
          </div>
          <span class="chip w-status"></span>
        </div>
        <div class="row-head">
          <span class="tiny truncate w-meta"></span>
          <button type="button" class="btn btn-xs btn-ghost w-log-btn" data-action="toggle-log" hidden></button>
        </div>
        <div class="inline-err w-err" hidden></div>
        <div class="collapse-wrap w-log-wrap" aria-hidden="true">
          <div class="collapse-inner">
            <pre class="log-pre w-log-pre"></pre>
          </div>
        </div>
      `;
      dom.swarmWorkersList.appendChild(row);
    }

    row.querySelector('.w-dot').className = `status-dot ${wTone} w-dot`;
    const nameEl = row.querySelector('.w-name');
    const nameTxt = `@${w.name}`;
    if (nameEl.textContent !== nameTxt) nameEl.textContent = nameTxt;

    const modelEl = row.querySelector('.w-model');
    modelEl.className = `chip ${w.provider === 'codex' ? 'accent' : ''} w-model`;
    const modelTxt =
      w.provider === 'codex'
        ? `${w.modelDisplayName || w.model} · ${w.reasoningEffort}`
        : `${t(loc, 'providerNative')} · ${w.model}`;
    if (modelEl.textContent !== modelTxt) modelEl.textContent = modelTxt;

    const statusEl = row.querySelector('.w-status');
    statusEl.className = `chip ${wTone} w-status`;
    if (statusEl.textContent !== wLabel) statusEl.textContent = wLabel;

    const metaParts = [w.workspace];
    if (st?.turns?.length) {
      metaParts.push(t(loc, 'workerTurns', { count: st.turns.length }));
    }
    if (st?.lastDurationMs) {
      metaParts.push(`${(st.lastDurationMs / 1000).toFixed(1)}s`);
    }
    if (st?.changedFiles?.length) {
      metaParts.push(t(loc, 'workerFiles', { count: st.changedFiles.length }));
    }
    const metaTxt = metaParts.join(' · ');
    const metaEl = row.querySelector('.w-meta');
    if (metaEl.textContent !== metaTxt) metaEl.textContent = metaTxt;

    const logBtn = row.querySelector('.w-log-btn');
    logBtn.dataset.name = w.name;
    logBtn.hidden = !(eventsText || st?.error);
    logBtn.textContent = logOpen ? t(loc, 'logCollapse') : t(loc, 'logExpand');

    const errEl = row.querySelector('.w-err');
    errEl.hidden = !st?.error;
    if (st?.error && errEl.textContent !== st.error) errEl.textContent = st.error;

    const logWrap = row.querySelector('.w-log-wrap');
    const preEl = row.querySelector('.w-log-pre');
    const showLog = Boolean(logOpen && eventsText);
    logWrap.classList.toggle('is-open', showLog);
    logWrap.setAttribute('aria-hidden', showLog ? 'false' : 'true');
    if (eventsText && preEl.textContent !== eventsText) {
      const wasAtBottom =
        preEl.scrollTop + preEl.clientHeight >= preEl.scrollHeight - 8;
      preEl.textContent = eventsText;
      if (wasAtBottom) preEl.scrollTop = preEl.scrollHeight;
    }
  }

  for (const [key, row] of existingRows) {
    if (!keepKeys.has(key)) row.remove();
  }
}

function patchAll() {
  mountShellOnce();
  patchStaticI18n();
  patchPolicyAndShell();
  patchTabVisibility();
  patchModelsIncremental();
  patchSwarmWorkersIncremental();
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
  // ZERO polling when idle! Only poll while workers in THIS conversation are running.
  if (hasActiveRunningWork(state.dashboard)) {
    state.pollTimer = setTimeout(() => loadState(true), 2500);
  }
}

function buildScopedArgs() {
  if (state.boundConversationId) {
    // Always fetch the latest plan for THIS bound conversation (auto-replaces when conversation creates a new swarm)
    return { conversationId: state.boundConversationId };
  }
  if (state.boundPlanId) {
    return { planId: state.boundPlanId };
  }
  // Never ask for another conversation's plan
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
    if (sc.boundConversationId && !state.boundConversationId) {
      state.boundConversationId = sc.boundConversationId;
    }
    if (sc.activePlan?.id) {
      state.boundPlanId = sc.activePlan.id;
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
      if (res.structuredContent.nativeCatalog) {
        state.dashboard.nativeCatalog = res.structuredContent.nativeCatalog;
      }
      if (res.structuredContent.effectiveAgentAllowedModels) {
        state.dashboard.effectiveAgentAllowedModels =
          res.structuredContent.effectiveAgentAllowedModels;
      }
      // Incremental in-place update — ZERO full redraw!
      patchStaticI18n();
      patchPolicyAndShell();
      patchModelsIncremental();
      patchSwarmWorkersIncremental();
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

// Refresh silently once on tab focus (strictly using bound conversation scope)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.mounted) {
    loadState(true);
  }
});

// Register handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args?.conversationId) state.boundConversationId = args.conversationId;
  if (args?.planId) state.boundPlanId = args.planId;
  if (args?.tab === 'models') state.tab = 'models';
  else if (args?.tab === 'swarm' || args?.tab === 'workers' || args?.tab === 'plan') {
    state.tab = 'swarm';
  }
  patchTabVisibility();
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc?.conversationId) state.boundConversationId = sc.conversationId;
  if (sc?.planId) state.boundPlanId = sc.planId;
  if (sc?.tab === 'models') state.tab = 'models';
  else if (sc?.tab === 'swarm' || sc?.tab === 'workers' || sc?.tab === 'plan') {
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
  await loadState(false);
}

init().catch((err) => {
  showToast(
    t(getLocale(), 'toastConnectFailed', { error: err?.message || err }),
    true,
  );
});
