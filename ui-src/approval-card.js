import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { renderQueenBeeLogo } from './bee-avatars.js';
import { normalizeLocale, t } from './i18n.js';
import {
  applyThemeToDocument,
  bindRosterInputs,
  escapeHtml,
  findModelEntry,
  renderRosterEditorRows,
} from './shared.js';

const app = new App({ name: 'Codex Swarm Approval', version: '2.3.0' }, {});

const state = {
  planId: null,
  dashboard: null,
  draftWorkers: [],
  expandedTasks: new Set(),
  syncStatus: 'ready', // 'ready' | 'saving' | 'saved' | 'error'
  syncError: '',
  dirty: false,
  debounceTimer: null,
  pollTimer: null,
  saveInFlight: false,
  queuedSave: false,
  lastRenderedStatus: null,
};

function getLocale() {
  return normalizeLocale(state.dashboard?.settings?.locale);
}

function syncDraft(plan) {
  state.draftWorkers = (plan?.workers || []).map((w) => ({
    ...w,
    ownedPaths: Array.isArray(w.ownedPaths) ? [...w.ownedPaths] : [],
  }));
}

function updateSyncNoteDom() {
  const el = document.getElementById('sync-note');
  if (!el) return;
  const loc = getLocale();
  if (state.syncStatus === 'saving') {
    el.className = 'sync-note';
    el.textContent = t(loc, 'syncSaving');
  } else if (state.syncStatus === 'saved') {
    el.className = 'sync-note ok';
    el.textContent = t(loc, 'syncSaved');
  } else if (state.syncStatus === 'error') {
    el.className = 'sync-note error';
    el.textContent = t(loc, 'syncError', { error: state.syncError });
  } else {
    el.className = 'sync-note';
    el.textContent = t(loc, 'syncReady');
  }
}

async function persistDraftNow() {
  const plan = state.dashboard?.activePlan;
  if (!plan || plan.status !== 'awaiting_approval') return;
  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
  }
  if (state.saveInFlight) {
    state.queuedSave = true;
    return;
  }

  state.saveInFlight = true;
  state.dirty = false;
  state.syncStatus = 'saving';
  updateSyncNoteDom();

  try {
    const res = await app.callServerTool({
      name: 'codex_plan_update',
      arguments: {
        planId: plan.id,
        workers: state.draftWorkers,
      },
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Update failed');
    }
    if (res?.structuredContent?.plan && state.dashboard) {
      state.dashboard.activePlan = res.structuredContent.plan;
    }
    state.syncStatus = 'saved';
    state.syncError = '';
  } catch (err) {
    state.syncStatus = 'error';
    state.syncError = err?.message || String(err);
  } finally {
    state.saveInFlight = false;
    updateSyncNoteDom();
    if (state.queuedSave) {
      state.queuedSave = false;
      persistDraftNow();
    }
  }
}

function scheduleDebouncedSave() {
  state.dirty = true;
  if (state.debounceTimer) clearTimeout(state.debounceTimer);
  state.debounceTimer = setTimeout(() => {
    state.debounceTimer = null;
    persistDraftNow();
  }, 200);
}

function scheduleStatusPoll() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  const plan = state.dashboard?.activePlan;
  // Lightweight 500ms status check ONLY while awaiting_approval; stops immediately once settled
  if (plan && plan.status === 'awaiting_approval') {
    state.pollTimer = setTimeout(() => pollPlanStatus(), 500);
  }
}

async function pollPlanStatus() {
  state.pollTimer = null;
  const plan = state.dashboard?.activePlan;
  if (!state.planId || !plan || plan.status !== 'awaiting_approval') return;

  try {
    const res = await app.callServerTool({
      name: 'app_get_plan_status',
      arguments: { planId: state.planId },
    });
    const nextStatus = res?.structuredContent?.status;
    if (nextStatus && nextStatus !== 'awaiting_approval') {
      // Status settled (e.g. approved/cancelled via ask_question hook): fetch full state once & lock read-only
      await refresh(state.planId, false);
      return;
    }
  } catch {
    // Transient error: retry on next lightweight tick
  }
  scheduleStatusPoll();
}

async function refresh(planId = state.planId, isBackground = false) {
  if (!planId) return;
  try {
    const res = await app.callServerTool({
      name: 'app_get_dashboard_state',
      arguments: { planId },
    });
    const sc = res?.structuredContent;
    if (!sc) return;

    const prevStatus = state.dashboard?.activePlan?.status;
    const prevLocale = state.dashboard?.settings?.locale;
    const nextPlan = sc.activePlan;
    const statusChanged = prevStatus !== nextPlan?.status;
    const localeChanged = prevLocale !== sc.settings?.locale;

    // Never disrupt user's active input focus during background status poll unless status settled
    const activeEl = document.activeElement;
    const isEditing =
      isBackground &&
      activeEl &&
      ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl.tagName);

    if (isBackground && !statusChanged && !localeChanged) {
      scheduleStatusPoll();
      return;
    }

    state.dashboard = sc;
    if (!isBackground || statusChanged) {
      if (!state.dirty && !state.saveInFlight) {
        syncDraft(nextPlan);
      }
    }

    if (!isEditing || statusChanged) {
      render();
    }
    scheduleStatusPoll();
  } catch {
    if (!isBackground) render();
    scheduleStatusPoll();
  }
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  const loc = getLocale();
  document.documentElement.lang = loc;

  const plan = state.dashboard?.activePlan;
  if (!plan) {
    root.innerHTML = `<div class="inline-shell"><div class="done-strip"><span class="tiny">${escapeHtml(t(loc, 'cardLoading'))}</span></div></div>`;
    return;
  }

  const editable = plan.status === 'awaiting_approval';
  const count = editable ? state.draftWorkers.length : (plan.workers || []).length;
  const workersToRender = editable ? state.draftWorkers : plan.workers || [];

  let tone = 'warn';
  let headerTitle = t(loc, 'cardHeaderAwaiting', { count });
  let headerSub = t(loc, 'cardSubAwaiting', { title: plan.swarmTitle });
  let badgeText = t(loc, 'badgeAwaiting');
  let footerHtml = '';

  if (plan.status === 'cancelled') {
    tone = 'danger';
    headerTitle = t(loc, 'cardHeaderCancelled', { count });
    headerSub = t(loc, 'cardSubCancelled', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeCancelled');
    footerHtml = `<span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterCancelled'))}</span>`;
  } else if (!editable && plan.approvalMode === 'auto') {
    tone = 'ok';
    headerTitle = t(loc, 'cardHeaderAuto', { count });
    headerSub = t(loc, 'cardSubAuto', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeAutoApproved');
    footerHtml = `<span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterAuto'))}</span>`;
  } else if (!editable) {
    tone = 'ok';
    headerTitle = t(loc, 'cardHeaderApproved', { count });
    headerSub = t(loc, 'cardSubApproved', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeApprovedRunning');
    footerHtml = `<span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterApproved'))}</span>`;
  } else {
    footerHtml = `
      <button type="button" class="dala-ghost-pill dala-trans" style="padding:5px 13px;color:var(--fg);" id="btn-add">${escapeHtml(t(loc, 'addWorkerBtn'))}</button>
      <span class="sync-note" id="sync-note"></span>
    `;
  }

  const statusPopped =
    state.lastRenderedStatus !== null && state.lastRenderedStatus !== plan.status;
  state.lastRenderedStatus = plan.status;

  // Always preserve the FULL roster card (editable while awaiting_approval, read-only once decided)
  root.innerHTML = `
    <div class="inline-shell">
      <div class="inline-dialog ${editable ? '' : 'readonly'}" role="region" aria-label="${escapeHtml(headerTitle)}">
        <div class="card-header">
          <div class="card-title-wrap truncate">
            ${renderQueenBeeLogo(26)}
            <div class="truncate">
              <div class="card-title truncate">${escapeHtml(headerTitle)}</div>
              <div class="tiny truncate">${escapeHtml(headerSub)}</div>
            </div>
          </div>
          <span class="chip ${tone}${statusPopped ? ' is-pop' : ''}">${escapeHtml(badgeText)}</span>
        </div>
        <div class="card-body" id="inline-roster">
          ${renderRosterEditorRows(state.dashboard, workersToRender, state.expandedTasks, editable, loc, plan.status)}
        </div>
        <div class="card-footer">
          ${footerHtml}
        </div>
      </div>
    </div>
  `;

  if (editable) {
    updateSyncNoteDom();
    const body = document.getElementById('inline-roster');
    if (body) {
      bindRosterInputs(body, state.dashboard, state.draftWorkers, state.expandedTasks, {
        onRerender: render,
        onImmediateSave: () => persistDraftNow(),
        onDebouncedSave: () => scheduleDebouncedSave(),
        onBlurSave: () => {
          if (state.dirty || state.debounceTimer) persistDraftNow();
        },
      });
    }
    document.getElementById('btn-add')?.addEventListener('click', () => {
      const s = state.dashboard?.settings || {};
      const defSlug = s.defaultCodexModel || 'gpt-6.2-sol';
      const entry = findModelEntry(state.dashboard, defSlug);
      const concreteEff =
        s.defaultCodexEffort &&
        s.defaultCodexEffort !== 'auto' &&
        entry?.supportedEfforts?.includes(s.defaultCodexEffort)
          ? s.defaultCodexEffort
          : entry?.supportedEfforts?.includes('high')
            ? 'high'
            : entry?.defaultReasoningLevel || 'high';
      state.draftWorkers.push({
        name: `worker-${state.draftWorkers.length + 1}`,
        role: 'coder',
        model: defSlug,
        modelDisplayName: entry?.displayName || defSlug,
        reasoningEffort: concreteEff,
        serviceTier: 'default',
        workspace: 'share',
        sandbox: 'workspace-write',
        task: '',
      });
      render();
      persistDraftNow();
    });
  } else {
    // Allow smoothly expanding/collapsing task previews in place even in read-only mode
    const body = document.getElementById('inline-roster');
    body?.querySelectorAll('[data-action="toggle-task"]').forEach((el) => {
      el.addEventListener('click', () => {
        const idx = Number(el.dataset.idx);
        const willOpen = !state.expandedTasks.has(idx);
        if (willOpen) state.expandedTasks.add(idx);
        else state.expandedTasks.delete(idx);

        el.classList.toggle('is-open', willOpen);
        el.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        const wrap = body.querySelector(`[data-task-wrap="${idx}"]`);
        if (wrap) {
          wrap.classList.toggle('is-open', willOpen);
          wrap.setAttribute('aria-hidden', willOpen ? 'false' : 'true');
          const ta = wrap.querySelector('textarea');
          if (ta) ta.tabIndex = willOpen ? 0 : -1;
        }
      });
    });
  }
}

app.ontoolresult = (result) => {
  const plan = result?.structuredContent?.plan;
  if (plan?.id) {
    state.planId = plan.id;
    syncDraft(plan);
    refresh(plan.id, false);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (state.planId) await refresh(state.planId, false);
}

init().catch(() => {});
