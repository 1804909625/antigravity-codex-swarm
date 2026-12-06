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

const app = new App({ name: 'Codex Swarm', version: '1.4.0' }, {});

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
  busy: false,
  pollTimer: null,
  toastTimer: null,
  mounted: false,
};

const dom = {};

function getLocale() {
  return normalizeLocale(state.dashboard?.settings?.locale);
}

function showToast(msg, isError = false) {
  if (!dom.toast) return;
  if (state.toastTimer) {
    clearTimeout(state.toastTimer);
    state.toastTimer = null;
  }
  if (!msg) {
    dom.toast.hidden = true;
    dom.toast.textContent = '';
    return;
  }
  dom.toast.textContent = msg;
  dom.toast.className = `toast${isError ? ' error' : ''}`;
  dom.toast.hidden = false;
  state.toastTimer = setTimeout(() => {
    if (dom.toast) dom.toast.hidden = true;
  }, 3200);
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
          <div class="seg" role="group">
            <button type="button" class="seg-btn active" data-approval="confirm" data-busy-lock="1" id="btn-approval-confirm"></button>
            <button type="button" class="seg-btn" data-approval="auto" data-busy-lock="1" id="btn-approval-auto"></button>
          </div>
        </div>
        <div class="policy-row">
          <span class="policy-label" id="lbl-selection-mode"></span>
          <div class="seg" role="group">
            <button type="button" class="seg-btn active" data-selection="global_fixed" data-busy-lock="1" id="btn-selection-global"></button>
            <button type="button" class="seg-btn" data-selection="agent_auto" data-busy-lock="1" id="btn-selection-agent"></button>
          </div>
        </div>
      </div>

      <div class="toast" id="toast-slot" hidden></div>

      <div class="tabs-row">
        <div class="subtabs">
          <button type="button" class="subtab-btn active" data-tab="models" id="tab-models-btn"></button>
          <button type="button" class="subtab-btn" data-tab="swarm" id="tab-workers-btn"></button>
        </div>
        <span class="tiny mono" id="active-default-readout"></span>
      </div>

      <div id="view-models">
        <div class="surface empty-box" id="models-empty"></div>
        <div class="surface" id="models-surface" hidden>
          <div id="models-groups-list"></div>
        </div>

        <details class="shell-card" id="shell-card">
          <summary class="shell-card-head">
            <span class="shell-card-left truncate">
              <span class="shell-caret" aria-hidden="true">▸</span>
              <span class="shell-card-title truncate" id="shell-card-title"></span>
            </span>
            <span class="shell-card-right">
              <span class="tiny mono shell-summary truncate" id="shell-summary"></span>
              <span class="help-wrap" id="shell-help-wrap">
                <button type="button" class="help-trigger" id="shell-help-btn">?</button>
                <div class="help-popover" role="tooltip">
                  <div class="help-popover-title" id="shell-help-title"></div>
                  <div id="shell-help-body"></div>
                </div>
              </span>
            </span>
          </summary>
          <div class="shell-card-body">
            <div class="shell-card-controls">
              <div class="shell-field">
                <label class="shell-field-label" for="set-shell-model" id="lbl-shell-model"></label>
                <select id="set-shell-model" data-busy-lock="1"></select>
              </div>
              <div class="shell-field">
                <label class="shell-field-label" for="set-shell-effort" id="lbl-shell-effort"></label>
                <select id="set-shell-effort" data-busy-lock="1"></select>
              </div>
            </div>
          </div>
        </details>
      </div>

      <div id="view-swarm" hidden>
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
  dom.toast = document.getElementById('toast-slot');
  dom.tabModelsBtn = document.getElementById('tab-models-btn');
  dom.tabWorkersBtn = document.getElementById('tab-workers-btn');
  dom.activeDefaultReadout = document.getElementById('active-default-readout');
  dom.viewModels = document.getElementById('view-models');
  dom.viewSwarm = document.getElementById('view-swarm');
  dom.modelsEmpty = document.getElementById('models-empty');
  dom.modelsSurface = document.getElementById('models-surface');
  dom.modelsGroupsList = document.getElementById('models-groups-list');
  dom.shellCard = document.getElementById('shell-card');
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

  // Prevent clicking/activating '?' tooltip inside <summary> from toggling <details>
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

  // Event delegation on single-group models list
  dom.modelsGroupsList.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || state.busy) return;
    const action = btn.dataset.action;
    const slug = btn.dataset.slug;
    const effort = btn.dataset.effort;
    if (action === 'pick-effort' || action === 'use-default') {
      saveSettingsPatch(
        { defaultCodexModel: slug, defaultCodexEffort: effort },
        (loc) =>
          t(loc, 'toastDefaultSaved', {
            model: slug,
            effort: formatEffortLabel(loc, effort),
          }),
      );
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

function patchTabVisibility() {
  if (!state.mounted) return;
  dom.shell.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === state.tab);
  });
  dom.viewModels.hidden = state.tab !== 'models';
  dom.viewSwarm.hidden = state.tab !== 'swarm';
}

function patchPolicyAndShell() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const s = state.dashboard.settings || {};
  const approval = s.defaultApprovalMode || 'confirm';
  const selection = s.modelSelectionMode || 'global_fixed';

  dom.shell.querySelectorAll('[data-approval]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.approval === approval);
  });
  dom.shell.querySelectorAll('[data-selection]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.selection === selection);
  });

  const effLabel = formatEffortLabel(loc, s.defaultCodexEffort || 'high');
  dom.activeDefaultReadout.textContent = `${s.defaultCodexModel || 'gpt-6.2-sol'} · ${effLabel}`;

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
  if (dom.shellSummary.textContent !== shellSummaryText) {
    dom.shellSummary.textContent = shellSummaryText;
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

  const visibleGroup = allGroups.find((g) => !g.hidden);
  const hiddenGroup = allGroups.find((g) => g.hidden);
  const orderedGroups = [visibleGroup, hiddenGroup].filter(Boolean);

  const existingGroups = new Map();
  for (const el of dom.modelsGroupsList.children) {
    if (el.dataset?.groupKey) existingGroups.set(el.dataset.groupKey, el);
  }
  const keepGroupKeys = new Set();

  for (const g of orderedGroups) {
    const gKey = g.hidden ? '__hidden__' : '__visible__';
    keepGroupKeys.add(gKey);

    let details = existingGroups.get(gKey);
    if (!details) {
      details = document.createElement('details');
      details.className = 'group-acc';
      details.dataset.groupKey = gKey;
      if (!g.hidden) details.open = true;
      details.innerHTML = `
        <summary>
          <span class="group-title-text"></span>
          <span class="chip group-count-chip"></span>
        </summary>
        <div class="group-rows"></div>
      `;
      dom.modelsGroupsList.appendChild(details);
    }

    const titleText = g.hidden ? t(loc, 'groupHidden') : t(loc, 'groupVisible');
    const titleEl = details.querySelector('.group-title-text');
    if (titleEl.textContent !== titleText) titleEl.textContent = titleText;

    const countEl = details.querySelector('.group-count-chip');
    const countText = String(g.models.length);
    if (countEl.textContent !== countText) countEl.textContent = countText;

    const rowsHost = details.querySelector('.group-rows');
    const existingRows = new Map();
    for (const row of rowsHost.children) {
      if (row.dataset?.modelSlug) existingRows.set(row.dataset.modelSlug, row);
    }
    const keepSlugs = new Set();

    // Maintain exact newest-to-oldest order
    for (const m of g.models) {
      keepSlugs.add(m.slug);
      const isDef = m.slug === s.defaultCodexModel;
      const currentEff = s.defaultCodexEffort || 'high';
      const pickEff =
        currentEff === 'auto'
          ? 'auto'
          : m.supportedEfforts.includes(currentEff)
            ? currentEff
            : m.supportedEfforts.includes('high')
              ? 'high'
              : m.defaultReasoningLevel;

      let row = existingRows.get(m.slug);
      if (!row) {
        row = document.createElement('div');
        row.className = 'model-row';
        row.dataset.modelSlug = m.slug;
        row.innerHTML = `
          <div class="model-row-info">
            <div class="row-left">
              <button type="button" class="model-name-btn" data-action="use-default"></button>
              <span class="tiny mono model-slug-text"></span>
              <span class="chip accent default-chip" hidden></span>
            </div>
            <div class="effort-strip"></div>
          </div>
          <div class="topbar-right row-actions">
            <button type="button" class="btn btn-xs btn-set-def" data-action="use-default"></button>
          </div>
        `;
        rowsHost.appendChild(row);
      }

      row.classList.toggle('is-default', isDef);

      const nameBtn = row.querySelector('.model-name-btn');
      if (nameBtn.textContent !== m.displayName) nameBtn.textContent = m.displayName;
      nameBtn.title = t(loc, 'setDefaultModelTitle');
      nameBtn.dataset.slug = m.slug;
      nameBtn.dataset.effort = pickEff;

      const slugSpan = row.querySelector('.model-slug-text');
      if (slugSpan.textContent !== m.slug) slugSpan.textContent = m.slug;

      const defChip = row.querySelector('.default-chip');
      defChip.hidden = !isDef;
      const defChipText = t(loc, 'currentDefault');
      if (defChip.textContent !== defChipText) defChip.textContent = defChipText;

      const defBtn = row.querySelector('.btn-set-def');
      defBtn.hidden = isDef;
      const defBtnText = t(loc, 'setDefaultBtn');
      if (defBtn.textContent !== defBtnText) defBtn.textContent = defBtnText;
      defBtn.dataset.slug = m.slug;
      defBtn.dataset.effort = pickEff;

      // Effort buttons: [auto] + model's concrete supported efforts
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
          eb.className = eff === 'auto' ? 'effort-tag auto-pill' : 'effort-tag';
          eb.dataset.action = 'pick-effort';
          eb.dataset.slug = m.slug;
          eb.dataset.effort = eff;
          strip.appendChild(eb);
        }
        const label = formatEffortLabel(loc, eff);
        if (eb.textContent !== label) eb.textContent = label;
        eb.title = t(loc, 'pickEffortTitle', { model: m.displayName, effort: label });
        eb.classList.toggle('active', isDef && eff === currentEff);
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
        <div class="toast error w-err" hidden></div>
        <pre class="log-pre w-log-pre" hidden></pre>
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

    const preEl = row.querySelector('.w-log-pre');
    preEl.hidden = !(logOpen && eventsText);
    if (logOpen && eventsText && preEl.textContent !== eventsText) {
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
