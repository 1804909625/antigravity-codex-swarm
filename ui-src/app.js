import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  applyThemeToDocument,
  bindRosterInputs,
  escapeHtml,
  renderRosterEditorRows,
} from './shared.js';

const app = new App({ name: 'Codex Swarm', version: '1.2.0' }, {});

const state = {
  tab: 'models', // 'swarm' | 'models'
  selectedPlanId: null,
  dashboard: null,
  draftWorkers: [],
  expandedTasks: new Set(),
  expandedLogs: new Set(),
  modalOpen: false,
  dismissedPlanIds: new Set(),
  busy: false,
  capabilities: {},
  pollTimer: null,
  toastTimer: null,
  shellModelDraft: null,
  mounted: false,
  renderedModalPlanId: null,
};

// Persistent DOM refs (mounted once, patched incrementally forever)
const dom = {};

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
    if (dom.toast) {
      dom.toast.hidden = true;
    }
  }, 3500);
}

function setBusy(flag) {
  state.busy = flag;
  if (!state.mounted) return;
  dom.shell
    .querySelectorAll('[data-busy-lock="1"]')
    .forEach((el) => {
      el.disabled = flag;
    });
}

function statusMeta(status) {
  const map = {
    awaiting_approval: ['待审批', 'warn'],
    approved: ['已同意', 'ok'],
    launched: ['运行中', 'accent'],
    cancelled: ['已取消', 'danger'],
    pending: ['待启动', 'muted'],
    running: ['执行中', 'accent'],
    waiting: ['待命', 'ok'],
    failed: ['失败', 'danger'],
  };
  return map[status] || [status || '就绪', 'muted'];
}

function syncDraftFromPlan(plan) {
  if (!plan) {
    state.draftWorkers = [];
    return;
  }
  state.draftWorkers = (plan.workers || []).map((w) => ({
    ...w,
    ownedPaths: Array.isArray(w.ownedPaths) ? [...w.ownedPaths] : [],
  }));
}

// Mount static shell skeleton ONCE — never wipes root.innerHTML afterwards
function mountShellOnce() {
  if (state.mounted) return;
  const root = document.getElementById('app');
  if (!root) return;

  root.innerHTML = `
    <div class="shell" id="cs-shell">
      <div class="topbar">
        <div class="brand">
          <span class="prism-dot"></span>
          <span>Codex Swarm</span>
          <span class="chip warn" id="topbar-pending" hidden>待审</span>
        </div>
        <div class="topbar-right">
          <div class="seg" role="group" aria-label="创建模式">
            <button class="seg-btn active" data-mode="confirm" data-busy-lock="1">审核</button>
            <button class="seg-btn" data-mode="auto" data-busy-lock="1">自动</button>
          </div>
          <button class="icon-btn" id="btn-refresh" title="刷新状态">↻</button>
        </div>
      </div>

      <div class="toast" id="toast-slot" hidden></div>

      <div class="tabs-row">
        <div class="subtabs">
          <button class="subtab-btn" data-tab="swarm">
            <span>子代理</span>
            <span class="status-dot warn" id="tab-swarm-dot" hidden></span>
          </button>
          <button class="subtab-btn active" data-tab="models">
            <span id="tab-models-label">Codex 分组</span>
          </button>
        </div>
        <span class="tiny mono" id="active-default-readout">gpt-6.2-sol · high</span>
      </div>

      <div id="view-swarm" hidden>
        <div class="pending-banner" id="pending-banner" hidden>
          <div class="row-left">
            <span class="status-dot warn"></span>
            <span id="pending-banner-text" style="font-size:12px;font-weight:600;"></span>
          </div>
          <span class="btn btn-xs btn-primary">弹出审批</span>
        </div>
        <div class="surface empty-box" id="swarm-empty">
          <div>当前暂无 <span class="mono">/codex-swarm</span> 任务</div>
          <div class="tiny" style="margin-top:4px;">在左侧对话输入 <span class="mono">/codex-swarm 任务描述</span>，新审批会自动弹出二次确认框。</div>
        </div>
        <div class="surface" id="swarm-plan-card" hidden>
          <div class="kv-row">
            <div class="row-left truncate">
              <span class="status-dot muted" id="plan-status-dot"></span>
              <strong class="truncate" id="plan-title" style="font-size:13px;"></strong>
            </div>
            <div class="kv-control" style="flex:0 0 auto;">
              <span class="chip" id="plan-status-chip"></span>
              <select id="plan-picker" style="width:104px;height:24px;font-size:11px;" hidden></select>
            </div>
          </div>
          <div id="swarm-workers-list"></div>
        </div>
      </div>

      <div id="view-models">
        <div class="surface empty-box" id="models-empty">正在读取本机 Codex 模型分组...</div>
        <div class="surface" id="models-surface" hidden>
          <div id="models-groups-list"></div>
          <details class="group-acc" id="advanced-shell-group">
            <summary>
              <span class="muted">高级：Swarm 通信壳模型（原生）</span>
              <span class="tiny mono" id="shell-model-summary">Gemini 4 Hydrogen</span>
            </summary>
            <div class="kv-row" style="background:var(--well);">
              <input type="text" id="set-shell-model" style="flex:1;" value="Gemini 4 Hydrogen" placeholder="Gemini 4 Hydrogen" />
              <button class="btn btn-xs btn-primary" id="btn-save-shell" data-busy-lock="1">保存</button>
            </div>
          </details>
        </div>
      </div>
    </div>
    <div id="modal-root"></div>
  `;

  dom.shell = document.getElementById('cs-shell');
  dom.topbarPending = document.getElementById('topbar-pending');
  dom.toast = document.getElementById('toast-slot');
  dom.tabSwarmDot = document.getElementById('tab-swarm-dot');
  dom.tabModelsLabel = document.getElementById('tab-models-label');
  dom.activeDefaultReadout = document.getElementById('active-default-readout');
  dom.viewSwarm = document.getElementById('view-swarm');
  dom.viewModels = document.getElementById('view-models');
  dom.pendingBanner = document.getElementById('pending-banner');
  dom.pendingBannerText = document.getElementById('pending-banner-text');
  dom.swarmEmpty = document.getElementById('swarm-empty');
  dom.swarmPlanCard = document.getElementById('swarm-plan-card');
  dom.planStatusDot = document.getElementById('plan-status-dot');
  dom.planTitle = document.getElementById('plan-title');
  dom.planStatusChip = document.getElementById('plan-status-chip');
  dom.planPicker = document.getElementById('plan-picker');
  dom.swarmWorkersList = document.getElementById('swarm-workers-list');
  dom.modelsEmpty = document.getElementById('models-empty');
  dom.modelsSurface = document.getElementById('models-surface');
  dom.modelsGroupsList = document.getElementById('models-groups-list');
  dom.shellModelSummary = document.getElementById('shell-model-summary');
  dom.shellModelInput = document.getElementById('set-shell-model');
  dom.modalRoot = document.getElementById('modal-root');

  // Bind static delegated events ONCE
  dom.shell.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setApprovalMode(btn.dataset.mode));
  });

  dom.shell.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      patchTabVisibility();
    });
  });

  document.getElementById('btn-refresh').addEventListener('click', () => {
    loadState(state.selectedPlanId, state.modalOpen, false);
  });

  dom.planPicker.addEventListener('change', (e) => {
    loadState(e.target.value, false, false);
  });

  dom.pendingBanner.addEventListener('click', () => {
    state.modalOpen = true;
    patchPendingBanner();
    renderModalIfNeeded(true);
  });

  dom.shellModelInput.addEventListener('input', (e) => {
    state.shellModelDraft = e.target.value;
  });

  document.getElementById('btn-save-shell').addEventListener('click', () => {
    const val = dom.shellModelInput.value.trim();
    if (!val) return;
    saveSettingsPatch({ defaultShellModel: val }, `Swarm 通信壳模型已更新: ${val}`);
  });

  // Event delegation on models list (survives incremental add/remove with zero rebinding)
  dom.modelsGroupsList.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || state.busy) return;
    const action = btn.dataset.action;
    const slug = btn.dataset.slug;
    const effort = btn.dataset.effort;
    if (action === 'pick-effort' || action === 'use-default') {
      saveSettingsPatch(
        { defaultCodexModel: slug, defaultCodexEffort: effort },
        `已设默认: ${slug} (${effort})`,
      );
    } else if (action === 'attach-model') {
      attachModelContext(slug, effort);
    }
  });

  // Event delegation on workers list
  dom.swarmWorkersList.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="toggle-log"]');
    if (!btn) return;
    const name = btn.dataset.name;
    if (state.expandedLogs.has(name)) state.expandedLogs.delete(name);
    else state.expandedLogs.add(name);
    patchSwarmWorkersIncremental();
  });

  state.mounted = true;
  patchTabVisibility();
}

function patchTabVisibility() {
  if (!state.mounted) return;
  dom.shell.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === state.tab);
  });
  dom.viewSwarm.hidden = state.tab !== 'swarm';
  dom.viewModels.hidden = state.tab !== 'models';
}

function patchTopbar() {
  if (!state.mounted || !state.dashboard) return;
  const s = state.dashboard.settings || {};
  const mode = s.defaultApprovalMode || 'confirm';
  const hasPending = state.dashboard.activePlan?.status === 'awaiting_approval';

  dom.shell.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
  dom.topbarPending.hidden = !hasPending;
  dom.tabSwarmDot.hidden = !hasPending;
  dom.tabModelsLabel.textContent = `Codex 分组 (${state.dashboard.catalog?.counts?.visible ?? 0})`;
  dom.activeDefaultReadout.textContent = `${s.defaultCodexModel || 'gpt-6.2-sol'} · ${s.defaultCodexEffort || 'high'}`;

  const shellVal = s.defaultShellModel || 'Gemini 4 Hydrogen';
  dom.shellModelSummary.textContent = shellVal;
  if (document.activeElement !== dom.shellModelInput) {
    dom.shellModelInput.value = shellVal;
    state.shellModelDraft = shellVal;
  }
}

function patchPendingBanner() {
  const plan = state.dashboard?.activePlan;
  const show = Boolean(plan && plan.status === 'awaiting_approval' && !state.modalOpen);
  dom.pendingBanner.hidden = !show;
  if (show) {
    dom.pendingBannerText.textContent = `待审批：${plan.swarmTitle} (${plan.workers?.length || 0} 个子代理)`;
  }
}

// Keyed incremental reconciliation for Codex model groups & model rows
function patchModelsIncremental() {
  if (!state.mounted || !state.dashboard) return;
  const allGroups = state.dashboard.catalog?.groups || [];
  const s = state.dashboard.settings || {};
  const canAttach = Boolean(state.capabilities?.updateModelContext);

  if (!allGroups.length) {
    dom.modelsEmpty.textContent = '未检测到 ~/.codex/models_cache.json 模型缓存。';
    dom.modelsEmpty.hidden = false;
    dom.modelsSurface.hidden = true;
    return;
  }
  dom.modelsEmpty.hidden = true;
  dom.modelsSurface.hidden = false;

  const orderedGroups = [
    ...allGroups.filter((g) => !g.hidden),
    ...allGroups.filter((g) => g.hidden),
  ];

  // Index existing <details> by data-group-key
  const existingGroups = new Map();
  for (const el of dom.modelsGroupsList.children) {
    if (el.dataset?.groupKey) existingGroups.set(el.dataset.groupKey, el);
  }
  const keepGroupKeys = new Set();

  orderedGroups.forEach((g, idx) => {
    const gKey = g.hidden ? '__hidden__' : g.name;
    keepGroupKeys.add(gKey);

    let details = existingGroups.get(gKey);
    if (!details) {
      details = document.createElement('details');
      details.className = 'group-acc';
      details.dataset.groupKey = gKey;
      if (!g.hidden && idx < 2) details.open = true;
      details.innerHTML = `
        <summary>
          <span class="group-title-text"></span>
          <span class="chip group-count-chip"></span>
        </summary>
        <div class="group-rows"></div>
      `;
      dom.modelsGroupsList.appendChild(details);
    }

    const titleEl = details.querySelector('.group-title-text');
    const titleText = g.hidden ? '隐藏 / 专用模型' : `Codex / ${g.name}`;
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

    for (const m of g.models) {
      keepSlugs.add(m.slug);
      const isDef = m.slug === s.defaultCodexModel;
      const currentEff = s.defaultCodexEffort || 'high';
      const pickEff = m.supportedEfforts.includes(currentEff)
        ? currentEff
        : m.supportedEfforts.includes('high')
          ? 'high'
          : m.defaultReasoningLevel;
      const activeEffort = isDef ? currentEff : pickEff;

      let row = existingRows.get(m.slug);
      if (!row) {
        row = document.createElement('div');
        row.className = 'model-row';
        row.dataset.modelSlug = m.slug;
        row.innerHTML = `
          <div class="model-row-info">
            <div class="row-left">
              <button type="button" class="model-name-btn" data-action="use-default" title="设为默认模型"></button>
              <span class="tiny mono model-slug-text"></span>
              <span class="chip accent default-chip" hidden>当前默认</span>
            </div>
            <div class="effort-strip"></div>
          </div>
          <div class="topbar-right row-actions">
            <button class="btn btn-xs btn-set-def" data-action="use-default">默认</button>
            <button class="btn btn-xs btn-primary btn-attach" data-action="attach-model" hidden>本次使用</button>
          </div>
        `;
        rowsHost.appendChild(row);
      }

      // Incremental in-place updates (no innerHTML wipe!)
      row.classList.toggle('is-default', isDef);

      const nameBtn = row.querySelector('.model-name-btn');
      if (nameBtn.textContent !== m.displayName) nameBtn.textContent = m.displayName;
      nameBtn.dataset.slug = m.slug;
      nameBtn.dataset.effort = pickEff;

      const slugSpan = row.querySelector('.model-slug-text');
      if (slugSpan.textContent !== m.slug) slugSpan.textContent = m.slug;

      const defChip = row.querySelector('.default-chip');
      defChip.hidden = !isDef;

      const defBtn = row.querySelector('.btn-set-def');
      defBtn.hidden = isDef;
      defBtn.dataset.slug = m.slug;
      defBtn.dataset.effort = pickEff;

      const attachBtn = row.querySelector('.btn-attach');
      attachBtn.hidden = !canAttach;
      attachBtn.dataset.slug = m.slug;
      attachBtn.dataset.effort = activeEffort;

      // Keyed incremental update for effort buttons
      const strip = row.querySelector('.effort-strip');
      const existingEffBtns = new Map();
      for (const eb of strip.children) {
        if (eb.dataset?.effort) existingEffBtns.set(eb.dataset.effort, eb);
      }
      const keepEffs = new Set();
      for (const eff of m.supportedEfforts) {
        keepEffs.add(eff);
        let eb = existingEffBtns.get(eff);
        if (!eb) {
          eb = document.createElement('button');
          eb.type = 'button';
          eb.className = 'effort-tag';
          eb.dataset.action = 'pick-effort';
          eb.dataset.slug = m.slug;
          eb.dataset.effort = eff;
          eb.textContent = eff;
          eb.title = `点击设为默认：${m.displayName} (${eff})`;
          strip.appendChild(eb);
        }
        eb.classList.toggle('active', isDef && eff === currentEff);
      }
      for (const [eff, eb] of existingEffBtns) {
        if (!keepEffs.has(eff)) eb.remove();
      }
    }

    // Remove models that disappeared from cache
    for (const [slug, row] of existingRows) {
      if (!keepSlugs.has(slug)) row.remove();
    }
  });

  // Remove groups that disappeared
  for (const [gKey, el] of existingGroups) {
    if (!keepGroupKeys.has(gKey)) el.remove();
  }
}

// Keyed incremental reconciliation for Swarm plan & worker rows
function patchSwarmWorkersIncremental() {
  if (!state.mounted || !state.dashboard) return;
  const plan = state.dashboard.activePlan;
  const plans = state.dashboard.plans || [];
  const workerStates = state.dashboard.workerStates || [];

  patchPendingBanner();

  if (!plan) {
    dom.swarmEmpty.hidden = false;
    dom.swarmPlanCard.hidden = true;
    dom.swarmWorkersList.replaceChildren();
    return;
  }

  dom.swarmEmpty.hidden = true;
  dom.swarmPlanCard.hidden = false;

  const [stLabel, stTone] = statusMeta(plan.status);
  dom.planStatusDot.className = `status-dot ${stTone}`;
  if (dom.planTitle.textContent !== plan.swarmTitle) {
    dom.planTitle.textContent = plan.swarmTitle;
  }
  dom.planStatusChip.className = `chip ${stTone}`;
  if (dom.planStatusChip.textContent !== stLabel) {
    dom.planStatusChip.textContent = stLabel;
  }

  // Incremental plan picker options
  if (plans.length > 1) {
    dom.planPicker.hidden = false;
    const desiredSig = plans.map((p) => `${p.id}:${p.swarmTitle}`).join('|');
    if (dom.planPicker.dataset.sig !== desiredSig) {
      dom.planPicker.dataset.sig = desiredSig;
      dom.planPicker.innerHTML = plans
        .map(
          (p) =>
            `<option value="${escapeHtml(p.id)}">${escapeHtml(p.swarmTitle.slice(0, 14))}</option>`,
        )
        .join('');
    }
    if (dom.planPicker.value !== plan.id) {
      dom.planPicker.value = plan.id;
    }
  } else {
    dom.planPicker.hidden = true;
  }

  // Keyed reconciliation for worker rows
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
    const [wLabel, wTone] = statusMeta(effectiveStatus);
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
          <button class="btn btn-xs btn-ghost w-log-btn" data-action="toggle-log" hidden></button>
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
        : `Native · ${w.model}`;
    if (modelEl.textContent !== modelTxt) modelEl.textContent = modelTxt;

    const statusEl = row.querySelector('.w-status');
    statusEl.className = `chip ${wTone} w-status`;
    if (statusEl.textContent !== wLabel) statusEl.textContent = wLabel;

    const metaParts = [w.workspace];
    if (st?.turns?.length) metaParts.push(`${st.turns.length}轮`);
    if (st?.lastDurationMs) metaParts.push(`${(st.lastDurationMs / 1000).toFixed(1)}s`);
    if (st?.changedFiles?.length) metaParts.push(`${st.changedFiles.length}文件`);
    const metaTxt = metaParts.join(' · ');
    const metaEl = row.querySelector('.w-meta');
    if (metaEl.textContent !== metaTxt) metaEl.textContent = metaTxt;

    const logBtn = row.querySelector('.w-log-btn');
    logBtn.dataset.name = w.name;
    logBtn.hidden = !(eventsText || st?.error);
    logBtn.textContent = logOpen ? '收起日志' : '日志';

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

// Isolated modal rendering — never disturbs the background page DOM
function renderModalIfNeeded(force = false) {
  if (!state.mounted) return;
  const plan = state.dashboard?.activePlan;
  const shouldShow = Boolean(
    state.modalOpen && plan && plan.status === 'awaiting_approval',
  );

  if (!shouldShow) {
    if (dom.modalRoot.childElementCount > 0) {
      dom.modalRoot.replaceChildren();
      state.renderedModalPlanId = null;
    }
    return;
  }

  if (!force && state.renderedModalPlanId === plan.id && dom.modalRoot.childElementCount > 0) {
    return;
  }

  state.renderedModalPlanId = plan.id;
  dom.modalRoot.innerHTML = `
    <div class="modal-backdrop" id="approval-backdrop">
      <div class="modal-dialog" role="dialog" aria-modal="true" aria-label="子代理创建二次确认">
        <div class="modal-header">
          <div class="modal-title-wrap">
            <span class="status-dot warn"></span>
            <div class="truncate">
              <div class="modal-title truncate">确认创建 ${state.draftWorkers.length} 个子代理</div>
              <div class="tiny truncate">${escapeHtml(plan.swarmTitle)}</div>
            </div>
          </div>
          <button class="icon-btn" id="btn-close-modal" title="暂时收起">×</button>
        </div>
        <div class="modal-body" id="modal-roster-body">
          ${renderRosterEditorRows(state.dashboard, state.draftWorkers, state.expandedTasks, true)}
        </div>
        <div class="modal-footer">
          <button class="btn btn-xs" id="btn-add-worker" data-busy-lock="1">+ 添加</button>
          <div class="topbar-right">
            <button class="btn btn-xs btn-danger" id="btn-cancel-plan" data-busy-lock="1">取消</button>
            <button class="btn btn-xs btn-primary" id="btn-approve-plan" data-busy-lock="1">同意并创建</button>
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById('btn-close-modal')?.addEventListener('click', () => {
    state.dismissedPlanIds.add(plan.id);
    state.modalOpen = false;
    patchPendingBanner();
    renderModalIfNeeded(true);
  });

  const modalBody = document.getElementById('modal-roster-body');
  if (modalBody) {
    bindRosterInputs(
      modalBody,
      state.dashboard,
      state.draftWorkers,
      state.expandedTasks,
      () => renderModalIfNeeded(true),
    );
  }

  document.getElementById('btn-add-worker')?.addEventListener('click', () => {
    const s = state.dashboard?.settings || {};
    state.draftWorkers.push({
      name: `worker-${state.draftWorkers.length + 1}`,
      role: 'coder',
      provider: 'codex',
      model: s.defaultCodexModel || 'gpt-6.2-sol',
      reasoningEffort: s.defaultCodexEffort || 'high',
      serviceTier: 'default',
      workspace: 'share',
      sandbox: 'workspace-write',
      task: '',
    });
    renderModalIfNeeded(true);
  });

  document
    .getElementById('btn-approve-plan')
    ?.addEventListener('click', () => submitApprovalDecision('approve'));
  document
    .getElementById('btn-cancel-plan')
    ?.addEventListener('click', () => submitApprovalDecision('cancel'));
}

function patchAll() {
  mountShellOnce();
  patchTopbar();
  patchTabVisibility();
  patchModelsIncremental();
  patchSwarmWorkersIncremental();
  renderModalIfNeeded(false);
}

function hasActiveRunningWork(sc) {
  if (!sc) return false;
  return (sc.workerStates || []).some(
    (w) => w.status === 'running' || w.status === 'pending',
  );
}

function scheduleSmartPoll() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  // ZERO background polling when idle! Only poll while workers are actively executing.
  if (hasActiveRunningWork(state.dashboard)) {
    state.pollTimer = setTimeout(() => loadState(state.selectedPlanId, true, true), 2500);
  }
}

async function loadState(planId = state.selectedPlanId, keepDraft = false, isSilent = false) {
  try {
    const res = await app.callServerTool({
      name: 'app_get_dashboard_state',
      arguments: planId ? { planId } : {},
    });
    const sc = res?.structuredContent;
    if (!sc) return;

    const prevPlanId = state.dashboard?.activePlan?.id;
    const prevStatus = state.dashboard?.activePlan?.status;
    state.dashboard = sc;
    state.selectedPlanId = sc.activePlan?.id || null;

    const active = sc.activePlan;
    const planChanged = prevPlanId !== active?.id;
    const becameAwaiting =
      active?.status === 'awaiting_approval' &&
      (planChanged || prevStatus !== 'awaiting_approval');

    if (!keepDraft || planChanged) {
      syncDraftFromPlan(active);
      state.expandedTasks.clear();
    }

    if (
      active?.status === 'awaiting_approval' &&
      (!state.dismissedPlanIds.has(active.id) || becameAwaiting)
    ) {
      state.modalOpen = true;
    } else if (active?.status !== 'awaiting_approval') {
      state.modalOpen = false;
    }

    patchAll();
    if (becameAwaiting) {
      renderModalIfNeeded(true);
    }
    scheduleSmartPoll();
  } catch (err) {
    if (!isSilent) {
      showToast(`同步失败: ${err?.message || err}`, true);
    }
  }
}

async function setApprovalMode(mode) {
  setBusy(true);
  try {
    const res = await app.callServerTool({
      name: 'codex_set_settings',
      arguments: { defaultApprovalMode: mode },
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || '切换失败');
    if (state.dashboard?.settings) {
      state.dashboard.settings.defaultApprovalMode = mode;
      patchTopbar();
    }
    showToast(mode === 'confirm' ? '已切换：默认弹窗审批' : '已切换：自动选型创建');
  } catch (err) {
    showToast(`切换失败: ${err?.message || err}`, true);
  } finally {
    setBusy(false);
  }
}

async function saveSettingsPatch(patch, okMsg) {
  setBusy(true);
  try {
    const res = await app.callServerTool({
      name: 'codex_set_settings',
      arguments: patch,
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || '保存失败');
    if (res?.structuredContent?.settings && state.dashboard) {
      state.dashboard.settings = res.structuredContent.settings;
      // Only patch the changed attributes in place — ZERO full redraw!
      patchTopbar();
      patchModelsIncremental();
    }
    showToast(okMsg || '设置已保存');
  } catch (err) {
    showToast(`保存失败: ${err?.message || err}`, true);
  } finally {
    setBusy(false);
  }
}

async function submitApprovalDecision(decision) {
  const plan = state.dashboard?.activePlan;
  if (!plan) return;
  setBusy(true);
  try {
    const res = await app.callServerTool({
      name: 'codex_plan_approve',
      arguments: {
        planId: plan.id,
        decision,
        actor: 'panel',
        workers: decision === 'approve' ? state.draftWorkers : undefined,
      },
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || '操作失败');
    state.modalOpen = false;
    await loadState(plan.id, false, false);
    if (decision === 'approve') {
      showToast('已确认创建，正在通知主代理拉起子代理...');
      if (state.capabilities?.message) {
        try {
          await app.sendMessage({
            role: 'user',
            content: [
              {
                type: 'text',
                text: `我已在 Codex Swarm 弹窗中同意计划 ${plan.id}（含最终确认的模型与推理等级），请立即调用 codex_prepare_swarm_briefs 并通过原生 swarm 创建子代理。`,
              },
            ],
          });
        } catch {
          // ignore if host disallows sendMessage
        }
      }
    } else {
      showToast('已取消该待审批计划');
    }
  } catch (err) {
    showToast(`提交失败: ${err?.message || err}`, true);
  } finally {
    setBusy(false);
  }
}

async function attachModelContext(slug, effort) {
  if (!state.capabilities?.updateModelContext) {
    showToast('请从对话右侧辅助栏打开以带入上下文', true);
    return;
  }
  const s = state.dashboard?.settings || {};
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: `[Codex Swarm Preference] Preferred Codex model: ${slug} (effort=${effort}), approvalMode=${s.defaultApprovalMode || 'confirm'}.`,
        },
      ],
    });
    showToast(`已将 ${slug} (${effort}) 带入下一条提问`);
  } catch (err) {
    showToast(`操作失败: ${err?.message || err}`, true);
  }
}

// Refresh silently once when user switches focus back to the panel (no idle timer!)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.mounted && !state.modalOpen) {
    loadState(null, true, true);
  }
});

// Register handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args?.tab === 'models') state.tab = 'models';
  else if (args?.tab) state.tab = 'swarm';
  if (args?.planId) {
    state.selectedPlanId = args.planId;
    state.dismissedPlanIds.delete(args.planId);
  }
  patchTabVisibility();
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc?.tab === 'models') state.tab = 'models';
  else if (sc?.tab) state.tab = 'swarm';
  if (sc?.planId) {
    state.selectedPlanId = sc.planId;
    state.dismissedPlanIds.delete(sc.planId);
  }
  loadState(state.selectedPlanId, false, true);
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
  state.capabilities = app.getHostCapabilities() || {};
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await loadState(state.selectedPlanId, false, false);
}

init().catch((err) => {
  showToast(`面板连接失败: ${err?.message || err}`, true);
});
