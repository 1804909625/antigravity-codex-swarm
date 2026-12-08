import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { renderQueenBeeLogo } from './bee-avatars.js';
import { normalizeLocale, t, tPlural } from './i18n.js';
import {
  applyThemeToDocument,
  bindRosterInputs,
  escapeHtml,
  normalizePlanStatus,
  renderRosterEditorRows,
} from './shared.js';

const app = new App({ name: 'Codex Swarm Approval', version: '2.8.0' }, {});

const state = {
  planId: null,
  planBindGen: 0,
  planUnavailable: false,
  dashboard: null,
  hostLocale: null,
  localeOverride: null,
  lastDashboardLocale: null,
  draftWorkers: [],
  draftBaseWorkers: [],
  expandedTasks: new Set(),
  syncStatus: 'ready', // 'ready' | 'saving' | 'saved' | 'error'
  syncError: '',
  dirty: false,
  draftEditGen: 0,
  lastSaveConflict: false,
  debounceTimer: null,
  pollTimer: null,
  saveInFlight: false,
  savePromise: null,
  queuedSave: false,
  draftSaveGen: 0,
  lastRenderedStatus: null,
  renderedUpdatedAt: null,
  settledExpanded: false,
  rejectOpen: false,
  rejectDraft: '',
  submitting: null, // null | 'approve' | 'reject'
  notifyState: 'idle', // 'idle' | 'sending' | 'sent' | 'failed'
  pendingNotifyMessage: '',
  actionError: '',
  loadError: '',
};

function getLocale() {
  if (state.localeOverride) return normalizeLocale(state.localeOverride);
  if (state.dashboard?.settings?.locale) {
    return normalizeLocale(state.dashboard.settings.locale);
  }
  if (state.hostLocale) return normalizeLocale(state.hostLocale);
  return normalizeLocale(null);
}

function getMatchedPlan() {
  const plan = state.dashboard?.activePlan || null;
  if (!plan) return null;
  if (state.planUnavailable || state.dashboard?.requestedPlanMissing) return null;
  if (state.planId && plan.id && plan.id !== state.planId) return null;
  return plan;
}

function isPinnedPlanUnavailable() {
  if (!state.planId) return false;
  if (state.planUnavailable) return true;
  if (!state.dashboard) return false;
  if (state.dashboard.requestedPlanMissing) return true;
  const plan = state.dashboard.activePlan;
  if (!plan) return true;
  if (plan.id && plan.id !== state.planId) return true;
  return false;
}

function captureFocusState() {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  return {
    id: el.id || null,
    field: el.dataset?.field || null,
    action: el.dataset?.action || null,
    idx: el.dataset?.idx ?? null,
    selectionStart: typeof el.selectionStart === 'number' ? el.selectionStart : null,
    selectionEnd: typeof el.selectionEnd === 'number' ? el.selectionEnd : null,
  };
}

function restoreFocusState(info) {
  if (!info) return;
  let target = null;
  const esc = (val) =>
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(String(val))
      : String(val);
  if (info.id) {
    target = document.getElementById(info.id);
  } else if (info.field && info.idx !== null) {
    target = document.querySelector(`[data-field="${esc(info.field)}"][data-idx="${esc(info.idx)}"]`);
  } else if (info.action && info.idx !== null) {
    target = document.querySelector(`[data-action="${esc(info.action)}"][data-idx="${esc(info.idx)}"]`);
  } else if (info.action) {
    target = document.querySelector(`[data-action="${esc(info.action)}"]`);
  }
  if (!target || target.disabled || target.closest('[inert]')) return;
  try {
    target.focus({ preventScroll: true });
    if (
      info.selectionStart !== null &&
      info.selectionEnd !== null &&
      typeof target.setSelectionRange === 'function'
    ) {
      target.setSelectionRange(info.selectionStart, info.selectionEnd);
    }
  } catch {
    // Non-text inputs/selects do not support setSelectionRange
  }
}

function rerenderPreservingFocus() {
  const focusInfo = captureFocusState();
  render();
  restoreFocusState(focusInfo);
}

function cloneWorkersList(workers) {
  return (Array.isArray(workers) ? workers : []).map((w) => ({
    ...w,
    ownedPaths: Array.isArray(w?.ownedPaths) ? [...w.ownedPaths] : [],
  }));
}

// R12 + R28: 3-way merge in-flight local edits onto the latest server worker list (r2)
// so remotely added workers (e.g. Bob) and untouched remote field changes are preserved!
function mergeDraftWorkersOntoServer(serverWorkers, baseWorkers, localWorkers) {
  const srv = cloneWorkersList(serverWorkers);
  const base = cloneWorkersList(baseWorkers);
  const loc = cloneWorkersList(localWorkers);
  const editableFields = [
    'name',
    'role',
    'complexity',
    'model',
    'modelDisplayName',
    'reasoningEffort',
    'serviceTier',
    'workspace',
    'sandbox',
    'task',
    'ownedPaths',
  ];
  const fieldEqual = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

  const matchedServerIdx = new Set();
  const extraLocal = [];

  for (let i = 0; i < loc.length; i++) {
    const localW = loc[i];
    const baseW = i < base.length ? base[i] : null;
    if (!baseW) {
      extraLocal.push(localW);
      continue;
    }
    let srvIdx = srv.findIndex(
      (sw, idx) => !matchedServerIdx.has(idx) && sw.name === baseW.name,
    );
    if (srvIdx < 0 && i < srv.length && !matchedServerIdx.has(i)) {
      srvIdx = i;
    }
    if (srvIdx < 0) {
      extraLocal.push(localW);
      continue;
    }
    matchedServerIdx.add(srvIdx);
    const merged = { ...srv[srvIdx] };
    for (const f of editableFields) {
      if (!fieldEqual(localW[f], baseW[f])) {
        merged[f] = Array.isArray(localW[f]) ? [...localW[f]] : localW[f];
      }
    }
    srv[srvIdx] = merged;
  }

  return [...srv, ...extraLocal];
}

function syncDraft(plan) {
  const cloned = cloneWorkersList(plan?.workers);
  state.draftWorkers = cloned;
  state.draftBaseWorkers = cloneWorkersList(plan?.workers);
  state.renderedUpdatedAt = plan?.updatedAt || null;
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

function isPlanRevisionConflictResponse(res) {
  const errText = String(res?.content?.[0]?.text || '');
  return (
    res?.structuredContent?.errorCode === 'PLAN_REVISION_CONFLICT' ||
    res?.structuredContent?.code === 'PLAN_REVISION_CONFLICT' ||
    errText.includes('PLAN_REVISION_CONFLICT')
  );
}

async function persistDraftNow() {
  if (isPinnedPlanUnavailable() || state.submitting === 'reject') return false;
  const plan = getMatchedPlan();
  if (!plan || plan.status !== 'awaiting_approval') return true;
  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
  }
  if (state.saveInFlight) {
    if (state.submitting === 'reject') return false;
    state.queuedSave = true;
    if (state.savePromise) await state.savePromise;
    return !state.dirty && state.syncStatus !== 'error' && !state.lastSaveConflict;
  }

  const myGen = state.draftSaveGen;
  const myEditGen = state.draftEditGen;
  state.saveInFlight = true;
  state.lastSaveConflict = false;
  state.syncStatus = 'saving';
  updateSyncNoteDom();

  const isStaleDraftSave = () =>
    myGen !== state.draftSaveGen ||
    state.submitting === 'reject' ||
    isPinnedPlanUnavailable() ||
    state.dashboard?.activePlan?.status !== 'awaiting_approval';

  let ok = true;
  let conflictOccurred = false;
  let conflictServerPlan = null;
  const run = (async () => {
    try {
      const updateArgs = {
        planId: plan.id,
        workers: state.draftWorkers,
      };
      if (state.renderedUpdatedAt) {
        updateArgs.expectedUpdatedAt = state.renderedUpdatedAt;
      }
      const res = await app.callServerTool({
        name: 'codex_plan_update',
        arguments: updateArgs,
      });
      // V18 (E2E-3): Even if this autosave was marked stale by a cancelled/failed reject,
      // advance renderedUpdatedAt from a successful server write on the same awaiting_approval plan
      // so the next save/approve does not collide with an obsolete expectedUpdatedAt!
      if (isStaleDraftSave()) {
        const savedPlan = res?.structuredContent?.plan;
        if (
          !res?.isError &&
          savedPlan &&
          (!state.planId || savedPlan.id === state.planId) &&
          state.dashboard?.activePlan?.status === 'awaiting_approval' &&
          savedPlan.status === 'awaiting_approval' &&
          savedPlan.updatedAt &&
          (!state.renderedUpdatedAt || savedPlan.updatedAt >= state.renderedUpdatedAt)
        ) {
          state.renderedUpdatedAt = savedPlan.updatedAt;
          if (state.dashboard.activePlan.id === savedPlan.id) {
            state.dashboard.activePlan = savedPlan;
          }
        }
        ok = false;
        return false;
      }
      if (isPlanRevisionConflictResponse(res)) {
        ok = false;
        conflictOccurred = true;
        state.lastSaveConflict = true;
        state.queuedSave = false;
        if (state.debounceTimer) {
          clearTimeout(state.debounceTimer);
          state.debounceTimer = null;
        }
        const conflictMsg = t(getLocale(), 'cardRevisionConflict');
        state.dirty = true;
        state.syncStatus = 'error';
        state.syncError = conflictMsg;
        state.actionError = conflictMsg;
        const serverPlan = res?.structuredContent?.plan || null;
        if (serverPlan && (!state.planId || serverPlan.id === state.planId)) {
          conflictServerPlan = serverPlan;
        }
        return false;
      }
      if (res?.isError) {
        throw new Error(res.content?.[0]?.text || 'Update failed');
      }
      if (res?.structuredContent?.plan && state.dashboard) {
        if (!state.planId || res.structuredContent.plan.id === state.planId) {
          state.dashboard.activePlan = res.structuredContent.plan;
          state.draftBaseWorkers = cloneWorkersList(res.structuredContent.plan.workers);
          state.renderedUpdatedAt =
            res.structuredContent.plan.updatedAt || state.renderedUpdatedAt;
        }
      }
      if (state.draftEditGen === myEditGen) {
        state.dirty = false;
      }
      state.syncStatus = 'saved';
      state.syncError = '';
      state.lastSaveConflict = false;
    } catch (err) {
      ok = false;
      if (!isStaleDraftSave()) {
        // U3: Failed save MUST keep state.dirty = true and state.syncError set so approval never launches stale edits.
        state.dirty = true;
        state.syncStatus = 'error';
        state.syncError = err?.message || String(err);
        state.lastSaveConflict = false;
      }
    } finally {
      state.saveInFlight = false;
      state.savePromise = null;
      if (isStaleDraftSave()) {
        state.queuedSave = false;
      } else if (conflictOccurred) {
        state.queuedSave = false;
        const conflictMsg = t(getLocale(), 'cardRevisionConflict');
        let syncedLatest = false;
        if (conflictServerPlan && state.dashboard) {
          state.dashboard.activePlan = conflictServerPlan;
          if (state.draftEditGen === myEditGen) {
            syncDraft(conflictServerPlan);
            syncedLatest = true;
          } else {
            // R12: Merge in-flight local edits onto conflictServerPlan (preserving remote additions like Bob)
            state.draftWorkers = mergeDraftWorkersOntoServer(
              conflictServerPlan.workers,
              state.draftBaseWorkers,
              state.draftWorkers,
            );
            state.draftBaseWorkers = cloneWorkersList(conflictServerPlan.workers);
            state.dirty = true;
            state.renderedUpdatedAt =
              conflictServerPlan.updatedAt || state.renderedUpdatedAt;
          }
        } else if (state.draftEditGen !== myEditGen) {
          state.dirty = true;
        }
        const refreshed = await refresh(state.planId, false, {
          forceSyncDraft: state.draftEditGen === myEditGen,
          forceSyncDraftEditGen: myEditGen,
          advanceRenderedUpdatedAt: true,
        });
        if (refreshed && state.draftEditGen === myEditGen) {
          syncedLatest = true;
        }
        if (!isStaleDraftSave() && getMatchedPlan()?.status === 'awaiting_approval') {
          if (syncedLatest && state.draftEditGen === myEditGen) {
            state.dirty = false;
          } else if (state.draftEditGen !== myEditGen) {
            state.dirty = true;
          }
          state.syncStatus = 'error';
          state.syncError = conflictMsg;
          state.actionError = conflictMsg;
          rerenderPreservingFocus();
        }
      } else {
        updateSyncNoteDom();
        if (state.queuedSave) {
          state.queuedSave = false;
          ok = await persistDraftNow();
        }
      }
    }
    return ok;
  })();

  state.savePromise = run;
  return run;
}

function scheduleDebouncedSave() {
  if (state.submitting || getMatchedPlan()?.status !== 'awaiting_approval') return;
  state.dirty = true;
  state.draftEditGen++;
  state.lastSaveConflict = false;
  if (state.debounceTimer) clearTimeout(state.debounceTimer);
  state.debounceTimer = setTimeout(() => {
    state.debounceTimer = null;
    persistDraftNow();
  }, 200);
}

let refreshRequestId = 0;
let pollRequestId = 0;

function cancelPendingPollsAndRefreshes() {
  refreshRequestId++;
  pollRequestId++;
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function isPluginEntryActive(plan) {
  if (!plan || isPinnedPlanUnavailable()) return false;
  const runnable =
    plan.status === 'launched' ||
    plan.status === 'auto_approved' ||
    (plan.status === 'approved' && plan.approvalMode === 'auto');
  return Boolean(runnable && state.dashboard?.pluginEntryActive === true);
}

function openPluginSidecarPanel() {
  try {
    if (typeof app.openLink === 'function') {
      Promise.resolve(
        app.openLink({ url: 'sidecar://codex-swarm/codex_swarm_board/' }),
      ).catch(() => {});
    }
  } catch {
    // Host does not support ui/open-link; degrade silently
  }
}

function renderPluginEntryButtonHtml(plan, loc) {
  if (!isPluginEntryActive(plan)) return '';
  return `<button type="button" id="btn-open-plugin-entry" class="dala-ghost-pill dala-trans btn-open-plugin-entry" title="${escapeHtml(t(loc, 'cardOpenPluginPanelTitle'))}">${escapeHtml(t(loc, 'cardOpenPluginPanelBtn'))}</button>`;
}

function scheduleStatusPoll() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (isPinnedPlanUnavailable()) return;
  const plan = getMatchedPlan();
  if (!plan || state.submitting) return;
  // Lightweight 600ms status check while awaiting_approval; 2500ms while active task keeps plugin entry visible.
  if (plan.status === 'awaiting_approval') {
    state.pollTimer = setTimeout(() => pollPlanStatus(), 600);
  } else if (isPluginEntryActive(plan)) {
    state.pollTimer = setTimeout(() => pollPlanStatus(), 2500);
  }
}

async function pollPlanStatus() {
  state.pollTimer = null;
  const plan = getMatchedPlan();
  const isAwaiting = Boolean(plan && plan.status === 'awaiting_approval');
  const isTrackingActiveEntry = Boolean(plan && !isAwaiting && isPluginEntryActive(plan));
  if (
    !state.planId ||
    isPinnedPlanUnavailable() ||
    (!isAwaiting && !isTrackingActiveEntry) ||
    state.submitting
  ) {
    return;
  }

  const myPollId = ++pollRequestId;
  try {
    const res = await app.callServerTool({
      name: 'app_get_plan_status',
      arguments: { planId: state.planId },
    });
    const latestPlan = getMatchedPlan();
    if (
      myPollId !== pollRequestId ||
      state.submitting ||
      isPinnedPlanUnavailable() ||
      !latestPlan
    ) {
      return;
    }
    const sc = res?.structuredContent;
    if (isTrackingActiveEntry) {
      if (
        sc &&
        (sc.pluginEntryActive === false ||
          sc.status === null ||
          sc.missing === true ||
          sc.requestedPlanMissing === true)
      ) {
        if (state.dashboard) state.dashboard.pluginEntryActive = false;
        updateCardFooterNotifyDom();
        return;
      }
      if (myPollId === pollRequestId) {
        scheduleStatusPoll();
      }
      return;
    }
    if (latestPlan.status !== 'awaiting_approval') {
      return;
    }
    if (
      sc &&
      (sc.status === null ||
        sc.missing === true ||
        sc.requestedPlanMissing === true ||
        (sc.status && sc.status !== 'awaiting_approval'))
    ) {
      await refresh(state.planId, false);
      return;
    }
    const remoteUpdatedAt = sc?.updatedAt || null;
    const revisionChanged = Boolean(
      remoteUpdatedAt &&
        state.renderedUpdatedAt &&
        remoteUpdatedAt !== state.renderedUpdatedAt,
    );
    const remoteLocale = sc?.locale ? normalizeLocale(sc.locale) : null;
    const curDashLocale = state.dashboard?.settings?.locale
      ? normalizeLocale(state.dashboard.settings.locale)
      : null;
    const localeChanged = Boolean(remoteLocale && remoteLocale !== curDashLocale);

    if (revisionChanged && !state.dirty && !state.saveInFlight && !state.debounceTimer) {
      await refresh(state.planId, true);
      return;
    }
    if (localeChanged) {
      if (state.dashboard) {
        state.dashboard = {
          ...state.dashboard,
          settings: { ...(state.dashboard.settings || {}), locale: remoteLocale },
        };
      }
      state.lastDashboardLocale = remoteLocale;
      state.localeOverride = null;
      rerenderPreservingFocus();
    }
  } catch {
    // Transient error: retry on next tick
  }
  if (myPollId === pollRequestId) {
    scheduleStatusPoll();
  }
}

async function refresh(planId = state.planId, isBackground = false, opts = {}) {
  if (!planId) return false;
  const requestId = ++refreshRequestId;
  try {
    const res = await app.callServerTool({
      name: 'app_get_dashboard_state',
      arguments: { planId },
    });
    if (requestId !== refreshRequestId) return false;
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Failed to load plan');
    }
    const sc = res?.structuredContent;
    if (!sc) {
      throw new Error('Empty dashboard response');
    }
    if (state.planId && planId !== state.planId) return false;

    const rawNextPlan = sc.activePlan || null;
    const planMismatch = Boolean(
      state.planId && rawNextPlan?.id && rawNextPlan.id !== state.planId,
    );
    const unavailable = Boolean(sc.requestedPlanMissing || !rawNextPlan || planMismatch);
    const nextPlan = unavailable ? null : rawNextPlan;

    // U3: Never allow a slow background poll to regress a settled card back to awaiting_approval.
    const prevStatus = state.dashboard?.activePlan?.status;
    const prevSettled = Boolean(prevStatus && prevStatus !== 'awaiting_approval');
    if (
      isBackground &&
      (state.submitting || (prevSettled && nextPlan?.status === 'awaiting_approval'))
    ) {
      return false;
    }

    state.loadError = '';
    const prevEffectiveLocale = getLocale();
    const prevUnavailable = state.planUnavailable;
    const prevUpdatedAt = state.renderedUpdatedAt;
    const prevPluginEntryActive = Boolean(state.dashboard?.pluginEntryActive);

    const nextDashLocale = sc.settings?.locale ? normalizeLocale(sc.settings.locale) : null;
    if (nextDashLocale && state.lastDashboardLocale && nextDashLocale !== state.lastDashboardLocale) {
      state.localeOverride = null;
    }
    if (nextDashLocale) {
      state.lastDashboardLocale = nextDashLocale;
    }

    const nextUpdatedAt = nextPlan?.updatedAt || null;

    const statusChanged = prevStatus !== nextPlan?.status || prevUnavailable !== unavailable;
    const revisionChanged = Boolean(
      !unavailable && nextUpdatedAt && prevUpdatedAt && nextUpdatedAt !== prevUpdatedAt,
    );
    const pluginEntryChanged =
      prevPluginEntryActive !== Boolean(sc.pluginEntryActive);
    const nextEffectiveLocale = state.localeOverride
      ? normalizeLocale(state.localeOverride)
      : nextDashLocale || state.hostLocale || normalizeLocale(null);
    const localeChanged = prevEffectiveLocale !== nextEffectiveLocale;

    // Never disrupt active typing or open reject drawer during background poll unless status settled, roster revised (when clean), or locale changed
    const activeEl = document.activeElement;
    const isEditing =
      isBackground &&
      (state.rejectOpen ||
        (activeEl && ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl.tagName)));

    if (
      isBackground &&
      !statusChanged &&
      !localeChanged &&
      !revisionChanged &&
      !pluginEntryChanged
    ) {
      scheduleStatusPoll();
      return true;
    }

    state.planUnavailable = unavailable;
    state.dashboard = unavailable
      ? { ...sc, activePlan: null, requestedPlanMissing: true }
      : sc;

    if (unavailable) {
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.draftSaveGen++;
      state.queuedSave = false;
      state.dirty = false;
      state.renderedUpdatedAt = null;
      state.rejectOpen = false;
      state.submitting = null;
      render();
      return true;
    }

    if (nextPlan?.status !== 'awaiting_approval') {
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.draftSaveGen++;
      state.queuedSave = false;
      state.dirty = false;
    }

    if (!isBackground || statusChanged || revisionChanged || opts.forceSyncDraft) {
      const canForceSyncDraft =
        Boolean(opts.forceSyncDraft) &&
        (opts.forceSyncDraftEditGen === undefined ||
          state.draftEditGen === opts.forceSyncDraftEditGen);
      if (canForceSyncDraft || (!state.dirty && !state.saveInFlight && !state.debounceTimer)) {
        syncDraft(nextPlan);
      } else if (opts.advanceRenderedUpdatedAt === true && nextPlan?.updatedAt) {
        // R12 + R28: Merge local edits onto latest server workers BEFORE advancing renderedUpdatedAt
        // so remotely added workers are never silently deleted on the next save!
        state.draftWorkers = mergeDraftWorkersOntoServer(
          nextPlan.workers,
          state.draftBaseWorkers,
          state.draftWorkers,
        );
        state.draftBaseWorkers = cloneWorkersList(nextPlan.workers);
        state.renderedUpdatedAt = nextPlan.updatedAt;
      }
      if (statusChanged && nextPlan?.status !== 'awaiting_approval') {
        state.rejectOpen = false;
      }
    }

    if (statusChanged) {
      render();
    } else if (
      revisionChanged ||
      localeChanged ||
      opts.forceSyncDraft ||
      opts.advanceRenderedUpdatedAt
    ) {
      rerenderPreservingFocus();
    } else if (!isEditing) {
      render();
    }
    scheduleStatusPoll();
    return true;
  } catch (err) {
    if (requestId === refreshRequestId) {
      if (!isBackground) {
        if (!getMatchedPlan() && !isPinnedPlanUnavailable()) {
          state.loadError = err?.message || String(err);
        }
        render();
      }
      if (!state.submitting) {
        scheduleStatusPoll();
      }
    }
    return false;
  }
}

async function notifyHost(text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  try {
    const m = app.getHostCapabilities?.()?.message;
    if (!m || m?.text === false) return false;
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: clean }],
    });
    return Boolean(res !== null && !res?.isError);
  } catch {
    return false;
  }
}

function canHostMessage() {
  try {
    const m = app.getHostCapabilities?.()?.message;
    return Boolean(m) && m?.text !== false;
  } catch {
    return false;
  }
}

function buildSettledFooterAndSub(plan, loc) {
  const normStatus = normalizePlanStatus(plan);
  const isRevision = normStatus === 'revision_requested';
  const revisionNote = String(plan.revisionNote || plan.approvalNote || '').trim();
  const isAutoApproved =
    plan.status === 'auto_approved' ||
    (plan.approvalMode === 'auto' &&
      (plan.status === 'approved' || plan.status === 'launched'));
  if (isRevision) {
    if (state.notifyState === 'sent') {
      return {
        headerSub: t(loc, 'cardSubRevisionSent', { title: plan.swarmTitle }),
        footerHtml: `<div class="card-footer-bar"><span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterRevisionSent'))}</span></div>`,
      };
    }
    if (state.notifyState === 'sending') {
      return {
        headerSub: t(loc, 'cardSubRevisionSending', { title: plan.swarmTitle }),
        footerHtml: `<div class="card-footer-bar"><span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterRevisionSending'))}</span></div>`,
      };
    }
    if (state.notifyState === 'failed') {
      return {
        headerSub: t(loc, 'cardSubRevisionFailed', { title: plan.swarmTitle }),
        footerHtml: `
          <div class="card-footer-bar">
            <span class="sync-note error">${escapeHtml(t(loc, 'readonlyFooterRevisionNotifyFailed'))}</span>
            <button type="button" id="btn-retry-notify" class="dala-warn-pill dala-trans btn-retry-notify">${escapeHtml(t(loc, 'cardRetryNotifyBtn'))}</button>
          </div>
        `,
      };
    }
    // V19 (UI-4): After card reload or lost-response recovery, still offer Notify Coordinator
    // when revision feedback exists and the host supports sending messages.
    const resendBtnHtml =
      revisionNote && canHostMessage()
        ? `<button type="button" id="btn-retry-notify" class="dala-warn-pill dala-trans btn-retry-notify">${escapeHtml(t(loc, 'cardResendRevisionNotifyBtn'))}</button>`
        : '';
    return {
      headerSub: t(loc, 'cardSubRevision', { title: plan.swarmTitle }),
      footerHtml: `<div class="card-footer-bar"><span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterRevision'))}</span>${resendBtnHtml}</div>`,
    };
  }
  if (plan.status === 'launched' || isAutoApproved) {
    const entryBtnHtml = renderPluginEntryButtonHtml(plan, loc);
    const labelKey = isAutoApproved ? 'readonlyFooterAuto' : 'readonlyFooterLaunched';
    const actionsHtml =
      state.pendingNotifyMessage && state.notifyState === 'failed'
        ? `${entryBtnHtml}<button type="button" id="btn-retry-notify" class="dala-warn-pill dala-trans btn-retry-notify">${escapeHtml(t(loc, 'cardRetryNotifyBtn'))}</button>`
        : entryBtnHtml;
    const footerHtml =
      state.pendingNotifyMessage && state.notifyState === 'failed'
        ? `
          <div class="card-footer-bar">
            <span class="sync-note error">${escapeHtml(t(loc, labelKey))}</span>
            <div class="card-footer-actions">${actionsHtml}</div>
          </div>
        `
        : `<div class="card-footer-bar"><span class="sync-note ok">${escapeHtml(t(loc, labelKey))}</span>${actionsHtml ? `<div class="card-footer-actions">${actionsHtml}</div>` : ''}</div>`;
    return { headerSub: null, footerHtml };
  }
  if (plan.status === 'approved' && !isAutoApproved) {
    // V12 (UI-3): Plan is approved on disk but not launched yet — expose explicit Retry Launch action!
    const retryBusy = state.submitting === 'retry_launch';
    const footerHtml = `
      <div class="card-footer-bar">
        <span class="sync-note ${state.actionError ? 'error' : ''}">${escapeHtml(t(loc, 'readonlyFooterApprovedPendingLaunch'))}</span>
        <button type="button" id="btn-retry-launch" class="dala-pill-cta dala-trans" style="padding:5px 14px;" ${retryBusy ? 'disabled' : ''}>${escapeHtml(retryBusy ? t(loc, 'cardRetryingLaunchBtn') : t(loc, 'cardRetryLaunchBtn'))}</button>
      </div>
      ${state.actionError ? `<div class="card-action-err">${escapeHtml(state.actionError)}</div>` : ''}
    `;
    return { headerSub: null, footerHtml };
  }
  if (plan.status === 'approved') {
    const footerHtml =
      state.pendingNotifyMessage && state.notifyState === 'failed'
        ? `
          <div class="card-footer-bar">
            <span class="sync-note error">${escapeHtml(t(loc, 'readonlyFooterApproved'))}</span>
            <button type="button" id="btn-retry-notify" class="dala-warn-pill dala-trans btn-retry-notify">${escapeHtml(t(loc, 'cardRetryNotifyBtn'))}</button>
          </div>
        `
        : `<div class="card-footer-bar"><span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterApproved'))}</span></div>`;
    return { headerSub: null, footerHtml };
  }
  return null;
}

function updateCardFooterNotifyDom() {
  const plan = getMatchedPlan();
  const footerEl = document.querySelector('.card-footer');
  if (!plan || !footerEl) {
    render();
    return;
  }
  const loc = getLocale();
  const patch = buildSettledFooterAndSub(plan, loc);
  if (!patch) {
    render();
    return;
  }
  if (patch.headerSub !== null) {
    const subEl = document.querySelector('.inline-dialog-sub');
    if (subEl) subEl.textContent = patch.headerSub;
  }
  footerEl.innerHTML = patch.footerHtml;
  document.getElementById('btn-retry-notify')?.addEventListener('click', () => {
    handleRetryNotify();
  });
  document.getElementById('btn-retry-launch')?.addEventListener('click', () => {
    handleRetryLaunch();
  });
  document.getElementById('btn-open-plugin-entry')?.addEventListener('click', () => {
    openPluginSidecarPanel();
  });
}

async function confirmAuthoritativePlanStatus(planId, allowedStatuses) {
  try {
    const statusRes = await app.callServerTool({
      name: 'app_get_plan_status',
      arguments: { planId },
    });
    const sc = statusRes?.structuredContent;
    if (sc?.status && allowedStatuses.includes(sc.status)) {
      return {
        confirmed: true,
        status: sc.status,
        updatedAt: sc.updatedAt || null,
      };
    }
    return { confirmed: false, status: sc?.status || null, updatedAt: sc?.updatedAt || null };
  } catch {
    return { confirmed: false, status: null, updatedAt: null };
  }
}

async function handleRetryNotify() {
  if (state.notifyState === 'sending') return;
  const plan = getMatchedPlan();
  const planId = plan?.id || state.planId;
  let msg = state.pendingNotifyMessage;
  if (!msg && plan && normalizePlanStatus(plan) === 'revision_requested') {
    const note = String(plan.revisionNote || plan.approvalNote || '').trim();
    if (note) {
      msg = t(getLocale(), 'cardWakeMsgRevise', { planId: plan.id, feedback: note });
      state.pendingNotifyMessage = msg;
    }
  }
  if (!msg) return;
  state.notifyState = 'sending';
  updateCardFooterNotifyDom();
  const delivered = await notifyHost(msg);
  if (state.planId && planId && state.planId !== planId) return;
  state.notifyState = delivered ? 'sent' : 'failed';
  updateCardFooterNotifyDom();
}

async function handleRetryLaunch() {
  const plan = getMatchedPlan();
  if (!plan || isPinnedPlanUnavailable() || plan.status !== 'approved' || state.submitting) {
    return;
  }
  const myBindGen = state.planBindGen;
  const isStaleBind = () => myBindGen !== state.planBindGen || (state.planId && state.planId !== plan.id);
  const loc = getLocale();
  state.submitting = 'retry_launch';
  state.actionError = '';
  render();
  try {
    const res = await app.callServerTool({
      name: 'codex_plan_approve',
      arguments: {
        planId: plan.id,
        decision: 'approve',
        actor: 'user',
        launch: true,
      },
    });
    if (isStaleBind()) return;
    if (res?.isError) {
      if (res?.structuredContent?.plan?.id === plan.id && state.dashboard) {
        state.dashboard.activePlan = res.structuredContent.plan;
        state.renderedUpdatedAt =
          res.structuredContent.plan.updatedAt || state.renderedUpdatedAt;
      }
      throw new Error(res.content?.[0]?.text || 'Launch failed');
    }
    let updatedPlan = res?.structuredContent?.plan || null;
    if (!updatedPlan || updatedPlan.status !== 'launched') {
      const auth = await confirmAuthoritativePlanStatus(plan.id, ['launched']);
      if (isStaleBind()) return;
      if (!auth.confirmed) {
        throw new Error('Launch status was not confirmed by server');
      }
      updatedPlan = {
        ...plan,
        status: auth.status,
        updatedAt: auth.updatedAt || plan.updatedAt,
      };
    }
    if (isStaleBind()) return;
    cancelPendingPollsAndRefreshes();
    if (state.dashboard) {
      state.dashboard.activePlan = updatedPlan;
      state.dashboard.pluginEntryActive =
        res?.structuredContent?.pluginEntryActive ?? true;
    }
    state.renderedUpdatedAt = updatedPlan.updatedAt || state.renderedUpdatedAt;
    state.submitting = null;
    state.actionError = '';
    const wakeMsg = t(getLocale(), 'cardWakeMsgApproved', { planId: plan.id });
    state.pendingNotifyMessage = wakeMsg;
    state.notifyState = 'sending';
    render();
    try {
      const caps = typeof app.getHostCapabilities === 'function' ? app.getHostCapabilities() : null;
      if (caps?.openLinks && typeof app.openLink === 'function') {
        Promise.resolve(
          app.openLink({ url: 'sidecar://codex-swarm/codex_swarm_board/' }),
        ).catch(() => {});
      }
    } catch {
      // ignore
    }
    const delivered = await notifyHost(wakeMsg);
    if (isStaleBind()) return;
    state.notifyState = delivered ? 'sent' : 'failed';
    updateCardFooterNotifyDom();
    scheduleStatusPoll();
  } catch (err) {
    if (isStaleBind()) return;
    state.submitting = null;
    state.actionError = t(loc, 'cardActionError', { error: err?.message || String(err) });
    render();
    scheduleStatusPoll();
  }
}

async function handleApproveAndLaunch() {
  const plan = getMatchedPlan();
  if (!plan || isPinnedPlanUnavailable() || plan.status !== 'awaiting_approval' || state.submitting) {
    return;
  }
  const myBindGen = state.planBindGen;
  const isStaleBind = () => myBindGen !== state.planBindGen || (state.planId && state.planId !== plan.id);
  const loc = getLocale();

  // U3: Immediately invalidate any in-flight poll/refresh so stale awaiting_approval cannot override settled status.
  cancelPendingPollsAndRefreshes();
  state.submitting = 'approve';
  state.actionError = '';
  render();

  try {
    // 1. Flush any pending or previously failed inline edits before approving & launching
    if (state.dirty || state.debounceTimer || state.saveInFlight || state.syncStatus === 'error') {
      const savedOk = await persistDraftNow();
      if (isStaleBind()) return;
      if (!savedOk) {
        if (state.lastSaveConflict) {
          state.lastSaveConflict = false;
          state.submitting = null;
          if (getMatchedPlan()?.status === 'awaiting_approval') {
            state.actionError = t(getLocale(), 'cardRevisionConflict');
          }
          render();
          scheduleStatusPoll();
          return;
        }
        throw new Error(state.syncError || 'Failed to save roster edits');
      }
    }

    // Invalidate any stale autosave or background poll race once we commit to approval
    cancelPendingPollsAndRefreshes();
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
    state.draftSaveGen++;
    state.queuedSave = false;

    // 2. Approve and immediately launch all Codex workers (<1s non-blocking)
    const approveArgs = {
      planId: plan.id,
      decision: 'approve',
      actor: 'user',
      launch: true,
    };
    if (state.renderedUpdatedAt) {
      approveArgs.expectedUpdatedAt = state.renderedUpdatedAt;
    }
    const res = await app.callServerTool({
      name: 'codex_plan_approve',
      arguments: approveArgs,
    });
    if (isStaleBind()) return;
    if (res?.structuredContent?.requestedPlanMissing) {
      state.submitting = null;
      await refresh(state.planId, false);
      return;
    }
    const errText = String(res?.content?.[0]?.text || '');
    if (isPlanRevisionConflictResponse(res)) {
      state.submitting = null;
      state.dirty = false;
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      await refresh(state.planId, false, { forceSyncDraft: true });
      if (isStaleBind()) return;
      if (getMatchedPlan()?.status === 'awaiting_approval') {
        state.actionError = t(getLocale(), 'cardRevisionConflict');
        render();
      }
      return;
    }
    if (res?.isError) {
      // V12 (UI-3): If approval persisted "approved" before startPlan threw, update local state
      // to "approved" so the card surfaces the explicit Retry Launch recovery button immediately!
      if (
        res?.structuredContent?.approvedNotLaunched &&
        res?.structuredContent?.plan &&
        (!state.planId || res.structuredContent.plan.id === state.planId) &&
        state.dashboard
      ) {
        state.dashboard.activePlan = res.structuredContent.plan;
        state.renderedUpdatedAt =
          res.structuredContent.plan.updatedAt || state.renderedUpdatedAt;
        state.dirty = false;
      }
      throw new Error(errText || 'Approve & launch failed');
    }

    const returnedPlan = res?.structuredContent?.plan;
    if (returnedPlan?.id && state.planId && returnedPlan.id !== state.planId) {
      cancelPendingPollsAndRefreshes();
      state.planUnavailable = true;
      if (state.dashboard) {
        state.dashboard.activePlan = null;
        state.dashboard.requestedPlanMissing = true;
      }
      state.rejectOpen = false;
      state.submitting = null;
      render();
      return;
    }

    let updatedPlan = returnedPlan && returnedPlan.status ? returnedPlan : null;
    if (!updatedPlan) {
      // B9 + V12: Never fabricate "launched" from an empty response, and NEVER treat
      // unlaunched "approved" as "launched" when waking the coordinator!
      const auth = await confirmAuthoritativePlanStatus(plan.id, ['launched', 'auto_approved']);
      if (isStaleBind()) return;
      if (!auth.confirmed) {
        state.submitting = null;
        if (auth.status === 'approved' && state.dashboard) {
          state.dashboard.activePlan = {
            ...plan,
            status: 'approved',
            updatedAt: auth.updatedAt || plan.updatedAt,
          };
          state.renderedUpdatedAt = auth.updatedAt || state.renderedUpdatedAt;
          state.dirty = false;
        } else {
          await refresh(state.planId, false);
        }
        throw new Error('Launch status was not confirmed by server');
      }
      updatedPlan = {
        ...plan,
        status: auth.status,
        updatedAt: auth.updatedAt || plan.updatedAt,
      };
    }
    if (updatedPlan.status === 'approved' && updatedPlan.approvalMode !== 'auto') {
      // Server persisted approved without launching — render Retry Launch without false wake!
      if (state.dashboard) state.dashboard.activePlan = updatedPlan;
      state.renderedUpdatedAt = updatedPlan.updatedAt || state.renderedUpdatedAt;
      state.dirty = false;
      throw new Error('Plan approved but worker launch did not complete');
    }

    cancelPendingPollsAndRefreshes();
    if (state.dashboard) {
      state.dashboard.activePlan = updatedPlan;
      state.dashboard.pluginEntryActive =
        res?.structuredContent?.pluginEntryActive ?? true;
    }
    state.renderedUpdatedAt = updatedPlan.updatedAt || state.renderedUpdatedAt;
    state.dirty = false;
    state.rejectOpen = false;
    state.submitting = null;

    const wakeMsg = t(getLocale(), 'cardWakeMsgApproved', { planId: plan.id });
    state.pendingNotifyMessage = wakeMsg;
    state.notifyState = 'sending';
    render();

    // Best-effort Sidecar open on approve (体验项 A — fire-and-forget, zero delay, zero error)
    try {
      const caps = typeof app.getHostCapabilities === 'function' ? app.getHostCapabilities() : null;
      if (caps?.openLinks && typeof app.openLink === 'function') {
        Promise.resolve(
          app.openLink({ url: 'sidecar://codex-swarm/codex_swarm_board/' }),
        ).catch(() => {});
      }
    } catch {
      // Host does not support ui/open-link; degrade silently
    }

    // 3. Wake up Coordinator in the owning conversation and support Retry Notify on delivery failure
    const delivered = await notifyHost(wakeMsg);
    if (isStaleBind()) return;
    state.notifyState = delivered ? 'sent' : 'failed';
    updateCardFooterNotifyDom();
    scheduleStatusPoll();
  } catch (err) {
    if (isStaleBind()) return;
    state.submitting = null;
    state.actionError = t(loc, 'cardActionError', { error: err?.message || String(err) });
    render();
    scheduleStatusPoll();
  }
}

// Older MCP servers may have a two-value decision enum. Do not convert
// unrelated validation or workflow errors into a destructive cancel request.
function isLegacyDecisionEnumError(message) {
  const text = String(message || '').trim();
  // Current SDK flattens a single Zod issue into "message at path".
  if (
    /(?:^|Invalid arguments for tool codex_plan_approve: )Invalid option: expected one of (?:"approve"\|"cancel"|"cancel"\|"approve") at decision$/.test(
      text,
    )
  ) {
    return true;
  }
  const idx = text.indexOf('[');
  if (idx < 0) return false;
  try {
    const issues = JSON.parse(text.slice(idx));
    if (!Array.isArray(issues) || issues.length !== 1) return false;
    const [issue] = issues;
    const allowed = issue?.options ?? issue?.values;
    return (
      ['invalid_enum_value', 'invalid_value'].includes(issue?.code) &&
      Array.isArray(issue?.path) &&
      issue.path.length === 1 &&
      issue.path[0] === 'decision' &&
      Array.isArray(allowed) &&
      allowed.includes('approve') &&
      allowed.includes('cancel') &&
      !allowed.includes('revise')
    );
  } catch {
    return false;
  }
}

async function handleRejectOrRevise() {
  const plan = getMatchedPlan();
  if (!plan || isPinnedPlanUnavailable() || plan.status !== 'awaiting_approval' || state.submitting) {
    return;
  }
  const myBindGen = state.planBindGen;
  const isStaleBind = () => myBindGen !== state.planBindGen || (state.planId && state.planId !== plan.id);
  const loc = getLocale();
  const feedback = String(state.rejectDraft || '').trim();
  const hasFeedback = feedback.length > 0;

  // B5 + U3: Remember whether edits were unsaved before cancelling pending autosaves.
  // Keep `state.dirty = hadUnsavedDraft` until reject succeeds so a failed reject never
  // allows a subsequent approve to skip saving and launch stale server tasks.
  const hadUnsavedDraft = Boolean(
    state.dirty || state.debounceTimer || state.saveInFlight || state.syncStatus === 'error',
  );
  cancelPendingPollsAndRefreshes();
  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
  }
  state.draftSaveGen++;
  state.queuedSave = false;
  state.dirty = hadUnsavedDraft;

  state.submitting = 'reject';
  state.actionError = '';
  render();

  try {
    const rejectArgs = {
      planId: plan.id,
      decision: hasFeedback ? 'revise' : 'cancel',
      actor: 'user',
      note: feedback,
    };
    if (state.renderedUpdatedAt) {
      rejectArgs.expectedUpdatedAt = state.renderedUpdatedAt;
    }
    let res = await app.callServerTool({
      name: 'codex_plan_approve',
      arguments: rejectArgs,
    });
    if (isStaleBind()) return;

    // Graceful fallback if an older pre-restart MCP server rejects decision="revise"
    if (res?.isError && hasFeedback) {
      const errTxt = String(res.content?.[0]?.text || '');
      if (isLegacyDecisionEnumError(errTxt)) {
        const legacyArgs = {
          planId: plan.id,
          decision: 'cancel',
          actor: 'user',
          note: feedback,
        };
        if (state.renderedUpdatedAt) {
          legacyArgs.expectedUpdatedAt = state.renderedUpdatedAt;
        }
        res = await app.callServerTool({
          name: 'codex_plan_approve',
          arguments: legacyArgs,
        });
        if (isStaleBind()) return;
      }
    }

    if (res?.structuredContent?.requestedPlanMissing) {
      state.submitting = null;
      await refresh(state.planId, false);
      return;
    }

    if (isPlanRevisionConflictResponse(res)) {
      state.submitting = null;
      // R28: Advance renderedUpdatedAt after safely merging any unsaved local draft onto the
      // latest server revision so a second Reject/Revise click targets the refreshed revision.
      await refresh(state.planId, false, {
        forceSyncDraft: !hadUnsavedDraft,
        advanceRenderedUpdatedAt: hadUnsavedDraft,
      });
      if (isStaleBind()) return;
      if (getMatchedPlan()?.status === 'awaiting_approval') {
        state.actionError = t(getLocale(), 'cardRevisionConflict');
        render();
      }
      return;
    }

    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Reject failed');
    }

    const returnedPlan = res?.structuredContent?.plan;
    if (returnedPlan?.id && state.planId && returnedPlan.id !== state.planId) {
      cancelPendingPollsAndRefreshes();
      state.planUnavailable = true;
      if (state.dashboard) {
        state.dashboard.activePlan = null;
        state.dashboard.requestedPlanMissing = true;
      }
      state.rejectOpen = false;
      state.submitting = null;
      render();
      return;
    }

    let updatedPlan = returnedPlan && returnedPlan.status ? returnedPlan : null;
    if (!updatedPlan) {
      const expectedStatuses = hasFeedback ? ['revision_requested', 'cancelled'] : ['cancelled'];
      const auth = await confirmAuthoritativePlanStatus(plan.id, expectedStatuses);
      if (isStaleBind()) return;
      if (!auth.confirmed) {
        state.submitting = null;
        if (hadUnsavedDraft) state.dirty = true;
        await refresh(state.planId, false);
        throw new Error('Rejection status was not confirmed by server');
      }
      updatedPlan = {
        ...plan,
        status: auth.status,
        updatedAt: auth.updatedAt || plan.updatedAt,
        revisionNote: hasFeedback ? feedback : undefined,
        approvalNote: feedback,
      };
    }

    cancelPendingPollsAndRefreshes();
    if (state.dashboard) state.dashboard.activePlan = updatedPlan;
    state.renderedUpdatedAt = updatedPlan.updatedAt || state.renderedUpdatedAt;
    state.dirty = false;
    state.rejectOpen = false;
    state.submitting = null;

    // ONLY notify Coordinator when the user provided revision feedback!
    // Empty feedback = pure reject -> silently stop task (0 extra turns, 0 wasted tokens).
    if (hasFeedback) {
      const wakeMsg = t(getLocale(), 'cardWakeMsgRevise', { planId: plan.id, feedback });
      state.pendingNotifyMessage = wakeMsg;
      state.notifyState = 'sending';
      render();

      const delivered = await notifyHost(wakeMsg);
      if (isStaleBind()) return;
      state.notifyState = delivered ? 'sent' : 'failed';
      updateCardFooterNotifyDom();
    } else {
      state.pendingNotifyMessage = '';
      state.notifyState = 'idle';
      render();
    }
  } catch (err) {
    if (isStaleBind()) return;
    state.submitting = null;
    if (hadUnsavedDraft) {
      state.dirty = true;
    }
    state.actionError = t(loc, 'cardActionError', { error: err?.message || String(err) });
    render();
    scheduleStatusPoll();
  }
}

function syncRejectSubmitButton() {
  const btn = document.getElementById('btn-reject-submit');
  if (!btn) return;
  const loc = getLocale();
  const hasFeedback = Boolean(String(state.rejectDraft || '').trim());
  // Set semantic button styling BEFORE toggling busy/disabled state so styling is never skipped.
  if (hasFeedback) {
    btn.className = 'dala-pill-cta dala-trans';
    btn.style.padding = '6px 15px';
  } else {
    btn.className = 'dala-danger-pill is-solid dala-trans';
    btn.style.padding = '6px 14px';
  }
  if (state.submitting === 'reject') {
    btn.disabled = true;
    btn.textContent = t(loc, 'cardRejectSubmitting');
    return;
  }
  btn.disabled = Boolean(state.submitting);
  btn.textContent = hasFeedback ? t(loc, 'cardRejectReviseBtn') : t(loc, 'cardRejectStopBtn');
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  const loc = getLocale();
  document.documentElement.lang = loc;

  if (isPinnedPlanUnavailable()) {
    const headerTitle = t(loc, 'cardHeaderUnavailable');
    const headerSub = t(loc, 'cardSubUnavailable', { planId: state.planId || '' });
    const badgeText = t(loc, 'badgeUnavailable');
    const statusPopped =
      state.lastRenderedStatus !== null && state.lastRenderedStatus !== 'unavailable';
    state.lastRenderedStatus = 'unavailable';

    const hasPreviewWorkers = state.draftWorkers.length > 0;
    const rosterOpen = Boolean(state.settledExpanded);
    const isCollapsed = hasPreviewWorkers && !rosterOpen;
    const bodyHtml = hasPreviewWorkers
      ? renderRosterEditorRows(
          state.dashboard,
          state.draftWorkers,
          state.expandedTasks,
          false,
          loc,
          'unavailable',
        )
      : '';
    const toggleBtnHtml = hasPreviewWorkers
      ? renderSettledRosterToggleButton(loc, rosterOpen)
      : '';

    root.innerHTML = `
      <div class="inline-shell">
        <div class="inline-dialog readonly${isCollapsed ? ' is-collapsed' : ''}" data-card-state="unavailable" data-collapsed="${isCollapsed ? 'true' : 'false'}" role="region" aria-label="${escapeHtml(headerTitle)}">
          <div class="card-header">
            <div class="card-title-wrap">
              ${renderQueenBeeLogo(26)}
              <div class="card-title-text">
                <div class="card-title">${escapeHtml(headerTitle)}</div>
                <div class="tiny card-sub inline-dialog-sub">${escapeHtml(headerSub)}</div>
              </div>
            </div>
            <div class="card-header-right">
              <span class="chip danger${statusPopped ? ' is-pop' : ''}">${escapeHtml(badgeText)}</span>
              ${toggleBtnHtml}
            </div>
          </div>
          ${
            bodyHtml
              ? `<div id="inline-roster-acc" class="acc-wrap card-roster-acc${rosterOpen ? ' is-open' : ''}" aria-hidden="${rosterOpen ? 'false' : 'true'}"${rosterOpen ? '' : ' inert'}><div class="acc-inner"><div class="card-body" id="inline-roster">${bodyHtml}</div></div></div>`
              : ''
          }
          <div class="revision-quote-box">${escapeHtml(t(loc, 'cardUnavailableNotice'))}</div>
          <div class="card-footer">
            <div class="card-footer-bar"><span class="sync-note error">${escapeHtml(t(loc, 'readonlyFooterUnavailable'))}</span></div>
          </div>
        </div>
      </div>
    `;

    if (hasPreviewWorkers) {
      bindSettledRosterToggle();
      bindReadonlyTaskToggles(document.getElementById('inline-roster'));
    }
    return;
  }

  const plan = getMatchedPlan();
  if (!plan) {
    if (state.loadError) {
      root.innerHTML = `
        <div class="inline-shell">
          <div class="done-strip" role="alert">
            <span class="sync-note error">${escapeHtml(t(loc, 'cardLoadError', { error: state.loadError }))}</span>
            <button type="button" id="btn-card-retry" class="dala-ghost-pill dala-trans" style="padding:4px 12px;">${escapeHtml(t(loc, 'cardRetryBtn'))}</button>
          </div>
        </div>
      `;
      document.getElementById('btn-card-retry')?.addEventListener('click', () => {
        state.loadError = '';
        render();
        if (state.planId) {
          refresh(state.planId, false);
        } else {
          init().catch((err) => {
            state.loadError = err?.message || String(err);
            render();
          });
        }
      });
      return;
    }
    root.innerHTML = `<div class="inline-shell"><div class="done-strip"><span class="tiny">${escapeHtml(t(loc, 'cardLoading'))}</span></div></div>`;
    return;
  }

  const editable = plan.status === 'awaiting_approval';
  const count = editable ? state.draftWorkers.length : (plan.workers || []).length;
  const workersToRender = editable ? state.draftWorkers : plan.workers || [];
  const revisionNote = String(plan.revisionNote || plan.approvalNote || '').trim();
  const normStatus = normalizePlanStatus(plan);
  const isRevision = normStatus === 'revision_requested';
  const isAutoApproved =
    plan.status === 'auto_approved' ||
    (!editable &&
      plan.approvalMode === 'auto' &&
      (plan.status === 'approved' || plan.status === 'launched'));

  const isAddWorkers = plan.cardMode === 'add_workers';
  const isCreateTeam = plan.cardMode === 'create_team';
  const teamContextHtml =
    editable && isAddWorkers && plan.teamName
      ? `
        <div class="team-context-strip" id="card-team-context">
          <span class="team-context-pill">${escapeHtml(t(loc, 'cardTeamContextPill', { taskNumber: plan.taskNumber || 2 }))}</span>
          <span class="team-context-text">${escapeHtml(
            t(loc, 'cardTeamContextDesc', {
              teamName: plan.teamName,
              priorCount: Number(plan.priorTeamWorkerCount) || 0,
            }),
          )}</span>
        </div>
      `
      : '';

  let tone = isAddWorkers ? 'accent' : 'warn';
  let headerTitle = isAddWorkers
    ? tPlural(loc, 'cardHeaderAddWorkers', count)
    : isCreateTeam
      ? tPlural(loc, 'cardHeaderCreateTeam', count)
      : tPlural(loc, 'cardHeaderAwaiting', count);
  let headerSub = isAddWorkers
    ? t(loc, 'cardSubAddWorkers', { title: plan.swarmTitle })
    : isCreateTeam
      ? t(loc, 'cardSubCreateTeam', { title: plan.swarmTitle })
      : t(loc, 'cardSubAwaiting', { title: plan.swarmTitle });
  let badgeText = isAddWorkers
    ? t(loc, 'badgeAddWorkers')
    : isCreateTeam
      ? t(loc, 'badgeCreateTeam')
      : t(loc, 'badgeAwaiting');
  let footerHtml = '';

  if (isRevision) {
    tone = 'warn';
    headerTitle = tPlural(loc, 'cardHeaderRevision', count);
    badgeText = t(loc, 'badgeRevision');
    if (state.notifyState === 'sent') {
      headerSub = t(loc, 'cardSubRevisionSent', { title: plan.swarmTitle });
      footerHtml = `<div class="card-footer-bar"><span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterRevisionSent'))}</span></div>`;
    } else if (state.notifyState === 'sending') {
      headerSub = t(loc, 'cardSubRevisionSending', { title: plan.swarmTitle });
      footerHtml = `<div class="card-footer-bar"><span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterRevisionSending'))}</span></div>`;
    } else if (state.notifyState === 'failed') {
      headerSub = t(loc, 'cardSubRevisionFailed', { title: plan.swarmTitle });
      footerHtml = `
        <div class="card-footer-bar">
          <span class="sync-note error">${escapeHtml(t(loc, 'readonlyFooterRevisionNotifyFailed'))}</span>
          <button type="button" id="btn-retry-notify" class="dala-warn-pill dala-trans btn-retry-notify">${escapeHtml(t(loc, 'cardRetryNotifyBtn'))}</button>
        </div>
      `;
    } else {
      headerSub = t(loc, 'cardSubRevision', { title: plan.swarmTitle });
      const resendBtnHtml =
        revisionNote && canHostMessage()
          ? `<button type="button" id="btn-retry-notify" class="dala-warn-pill dala-trans btn-retry-notify">${escapeHtml(t(loc, 'cardResendRevisionNotifyBtn'))}</button>`
          : '';
      footerHtml = `<div class="card-footer-bar"><span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterRevision'))}</span>${resendBtnHtml}</div>`;
    }
  } else if (normStatus === 'cancelled') {
    tone = 'danger';
    headerTitle = tPlural(loc, 'cardHeaderCancelled', count);
    headerSub = t(loc, 'cardSubCancelled', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeCancelled');
    footerHtml = `<div class="card-footer-bar"><span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterCancelled'))}</span></div>`;
  } else if (isAutoApproved) {
    tone = 'ok';
    headerTitle = isAddWorkers
      ? tPlural(loc, 'cardHeaderAddAuto', count)
      : tPlural(loc, 'cardHeaderAuto', count);
    const teamSuffix =
      isAddWorkers && plan.teamName
        ? t(loc, 'cardTeamSuffix', { teamName: plan.teamName })
        : '';
    headerSub = `${t(loc, 'cardSubAuto', { title: plan.swarmTitle })}${teamSuffix}`;
    badgeText = t(loc, 'badgeAutoApproved');
    const entryBtnHtml = renderPluginEntryButtonHtml(plan, loc);
    footerHtml = `<div class="card-footer-bar"><span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterAuto'))}</span>${entryBtnHtml ? `<div class="card-footer-actions">${entryBtnHtml}</div>` : ''}</div>`;
  } else if (plan.status === 'launched') {
    tone = 'ok';
    headerTitle = isAddWorkers
      ? tPlural(loc, 'cardHeaderAddLaunched', count)
      : tPlural(loc, 'cardHeaderLaunched', count);
    const teamSuffix =
      isAddWorkers && plan.teamName
        ? t(loc, 'cardTeamSuffix', { teamName: plan.teamName })
        : '';
    headerSub = `${t(loc, 'cardSubLaunched', { title: plan.swarmTitle })}${teamSuffix}`;
    badgeText = t(loc, 'badgeLaunched');
    const entryBtnHtml = renderPluginEntryButtonHtml(plan, loc);
    if (state.pendingNotifyMessage && state.notifyState === 'failed') {
      footerHtml = `
        <div class="card-footer-bar">
          <span class="sync-note error">${escapeHtml(t(loc, 'readonlyFooterLaunched'))}</span>
          <div class="card-footer-actions">
            ${entryBtnHtml}
            <button type="button" id="btn-retry-notify" class="dala-warn-pill dala-trans btn-retry-notify">${escapeHtml(t(loc, 'cardRetryNotifyBtn'))}</button>
          </div>
        </div>
      `;
    } else {
      footerHtml = `<div class="card-footer-bar"><span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterLaunched'))}</span>${entryBtnHtml ? `<div class="card-footer-actions">${entryBtnHtml}</div>` : ''}</div>`;
    }
  } else if (plan.status === 'approved') {
    tone = 'ok';
    headerTitle = tPlural(loc, 'cardHeaderApproved', count);
    headerSub = t(loc, 'cardSubApproved', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeApproved');
    const retryBusy = state.submitting === 'retry_launch';
    footerHtml = `
      <div class="card-footer-bar">
        <span class="sync-note ${state.actionError ? 'error' : ''}">${escapeHtml(t(loc, 'readonlyFooterApprovedPendingLaunch'))}</span>
        <button type="button" id="btn-retry-launch" class="dala-pill-cta dala-trans" style="padding:5px 14px;" ${retryBusy ? 'disabled' : ''}>${escapeHtml(retryBusy ? t(loc, 'cardRetryingLaunchBtn') : t(loc, 'cardRetryLaunchBtn'))}</button>
      </div>
      ${state.actionError ? `<div class="card-action-err">${escapeHtml(state.actionError)}</div>` : ''}
    `;
  } else if (!editable) {
    tone = 'warn';
    headerTitle = tPlural(loc, 'cardHeaderLocked', count);
    headerSub = t(loc, 'cardSubLocked', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeLocked');
    footerHtml = `<div class="card-footer-bar"><span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterLocked'))}</span></div>`;
  } else {
    const busy = Boolean(state.submitting);
    const hasRejectFeedback = Boolean(String(state.rejectDraft || '').trim());
    const rejectSubmitClass = hasRejectFeedback
      ? 'dala-pill-cta dala-trans'
      : 'dala-danger-pill is-solid dala-trans';
    footerHtml = `
      <div class="card-footer-bar">
        <div class="card-footer-left">
          <span class="sync-note" id="sync-note"></span>
        </div>
        <div class="card-footer-actions">
          <button type="button" class="dala-danger-pill dala-trans" style="padding:6px 14px;" id="btn-reject-toggle" ${busy ? 'disabled' : ''}>${escapeHtml(t(loc, 'cardRejectBtn'))}</button>
          <button type="button" class="dala-pill-cta dala-trans" style="padding:6px 16px;" id="btn-approve-launch" ${busy ? 'disabled' : ''}>
            ${escapeHtml(
              state.submitting === 'approve'
                ? t(loc, 'cardApprovingBtn')
                : isAddWorkers
                  ? t(loc, 'cardApproveAddBtn')
                  : isCreateTeam
                    ? t(loc, 'cardApproveCreateBtn')
                    : t(loc, 'cardApproveBtn'),
            )}
          </button>
        </div>
      </div>
      ${state.actionError ? `<div class="card-action-err">${escapeHtml(state.actionError)}</div>` : ''}
      <div id="reject-drawer-acc" ${state.rejectOpen ? '' : 'inert'} class="acc-wrap${state.rejectOpen ? ' is-open' : ''}" aria-hidden="${state.rejectOpen ? 'false' : 'true'}">
        <div class="acc-inner">
          <div class="reject-drawer-box">
            <div class="reject-drawer-title">${escapeHtml(t(loc, 'cardRejectDrawerTitle'))}</div>
            <textarea id="reject-feedback-input" class="reject-drawer-textarea" rows="2" placeholder="${escapeHtml(t(loc, 'cardRejectPlaceholder'))}" ${busy ? 'disabled' : ''}>${escapeHtml(state.rejectDraft)}</textarea>
            <div class="reject-drawer-actions">
              <button type="button" id="btn-reject-cancel" class="dala-ghost-pill dala-trans" style="padding:5px 13px;" ${busy ? 'disabled' : ''}>${escapeHtml(t(loc, 'confirmCancel'))}</button>
              <button type="button" id="btn-reject-submit" class="${rejectSubmitClass}" style="padding:6px 14px;" ${busy ? 'disabled' : ''}></button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const statusPopped =
    state.lastRenderedStatus !== null && state.lastRenderedStatus !== normStatus;
  state.lastRenderedStatus = normStatus;

  if (editable) {
    state.settledExpanded = false;
  }
  const hasWorkers = workersToRender.length > 0;
  const rosterOpen = editable || Boolean(state.settledExpanded);
  const isCollapsed = !editable && hasWorkers && !rosterOpen;
  const rosterHtml = renderRosterEditorRows(
    state.dashboard,
    workersToRender,
    state.expandedTasks,
    editable && !state.submitting,
    loc,
    normStatus,
  );
  const bodySectionHtml = editable
    ? `<div class="card-body" id="inline-roster">${rosterHtml}</div>`
    : `<div id="inline-roster-acc" class="acc-wrap card-roster-acc${rosterOpen ? ' is-open' : ''}" aria-hidden="${rosterOpen ? 'false' : 'true'}"${rosterOpen ? '' : ' inert'}><div class="acc-inner"><div class="card-body" id="inline-roster">${rosterHtml}</div></div></div>`;
  const toggleBtnHtml =
    !editable && hasWorkers ? renderSettledRosterToggleButton(loc, rosterOpen) : '';

  root.innerHTML = `
    <div class="inline-shell">
      <div class="inline-dialog ${editable ? '' : 'readonly'}${isCollapsed ? ' is-collapsed' : ''}" data-card-mode="${escapeHtml(plan.cardMode || 'create_team')}" data-collapsed="${isCollapsed ? 'true' : 'false'}" role="region" aria-label="${escapeHtml(headerTitle)}">
        <div class="card-header">
          <div class="card-title-wrap">
            ${renderQueenBeeLogo(26)}
            <div class="card-title-text">
              <div class="card-title">${escapeHtml(headerTitle)}</div>
              <div class="tiny card-sub inline-dialog-sub">${escapeHtml(headerSub)}</div>
            </div>
          </div>
          <div class="card-header-right">
            <span class="chip ${tone}${statusPopped ? ' is-pop' : ''}">${escapeHtml(badgeText)}</span>
            ${toggleBtnHtml}
          </div>
        </div>
        ${teamContextHtml}
        ${bodySectionHtml}
        ${
          isRevision && revisionNote
            ? `<div class="revision-quote-box"><span class="revision-quote-label">${escapeHtml(t(loc, 'cardRevisionNoteLabel'))}</span>${escapeHtml(revisionNote)}</div>`
            : ''
        }
        <div class="card-footer">
          ${footerHtml}
        </div>
      </div>
    </div>
  `;

  if (editable) {
    updateSyncNoteDom();
    syncRejectSubmitButton();

    const body = document.getElementById('inline-roster');
    if (body && !state.submitting) {
      bindRosterInputs(body, state.dashboard, state.draftWorkers, state.expandedTasks, {
        onRerender: rerenderPreservingFocus,
        onImmediateSave: () => {
          state.dirty = true;
          state.draftEditGen++;
          state.lastSaveConflict = false;
          persistDraftNow();
        },
        onDebouncedSave: () => scheduleDebouncedSave(),
        onBlurSave: () => {
          if (state.dirty || state.debounceTimer) persistDraftNow();
        },
        getLocale,
      });
    }

    document.getElementById('btn-approve-launch')?.addEventListener('click', () => {
      handleApproveAndLaunch();
    });

    const toggleRejectDrawer = (nextOpen) => {
      state.rejectOpen = nextOpen;
      state.actionError = '';
      const acc = document.getElementById('reject-drawer-acc');
      if (acc) {
        acc.classList.toggle('is-open', nextOpen);
        acc.inert = !nextOpen;
        acc.setAttribute('aria-hidden', nextOpen ? 'false' : 'true');
        if (nextOpen) {
          requestAnimationFrame(() => {
            if (typeof acc.scrollIntoView === 'function') {
              acc.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
          });
          setTimeout(() => {
            document.getElementById('reject-feedback-input')?.focus();
            if (typeof acc.scrollIntoView === 'function') {
              acc.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
          }, 120);
        } else {
          document.getElementById('btn-reject-toggle')?.focus?.({ preventScroll: true });
        }
      } else {
        render();
      }
    };

    document.getElementById('btn-reject-toggle')?.addEventListener('click', () => {
      toggleRejectDrawer(!state.rejectOpen);
    });

    document.getElementById('btn-reject-cancel')?.addEventListener('click', () => {
      toggleRejectDrawer(false);
    });

    const rejectInput = document.getElementById('reject-feedback-input');
    rejectInput?.addEventListener('input', () => {
      state.rejectDraft = rejectInput.value;
      syncRejectSubmitButton();
    });
    rejectInput?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        handleRejectOrRevise();
      }
    });

    document.getElementById('btn-reject-submit')?.addEventListener('click', () => {
      handleRejectOrRevise();
    });
  } else {
    bindSettledRosterToggle();
    bindReadonlyTaskToggles(document.getElementById('inline-roster'));
    document.getElementById('btn-retry-notify')?.addEventListener('click', () => {
      handleRetryNotify();
    });
    document.getElementById('btn-retry-launch')?.addEventListener('click', () => {
      handleRetryLaunch();
    });
    document.getElementById('btn-open-plugin-entry')?.addEventListener('click', () => {
      openPluginSidecarPanel();
    });
  }
}

function renderSettledRosterToggleButton(loc, isOpen) {
  const labelKey = isOpen ? 'cardCollapseRosterBtn' : 'cardExpandRosterBtn';
  const titleKey = isOpen ? 'cardCollapseRosterTitle' : 'cardExpandRosterTitle';
  return `
    <button
      type="button"
      id="btn-toggle-roster"
      class="dala-ghost-pill dala-trans card-collapse-btn${isOpen ? ' is-open' : ''}"
      aria-expanded="${isOpen ? 'true' : 'false'}"
      aria-controls="inline-roster-acc"
      title="${escapeHtml(t(loc, titleKey))}"
    >
      <span data-role="toggle-label">${escapeHtml(t(loc, labelKey))}</span>
      <span class="caret-rot${isOpen ? ' is-open' : ''}" aria-hidden="true">›</span>
    </button>
  `;
}

function bindSettledRosterToggle() {
  const btn = document.getElementById('btn-toggle-roster');
  const acc = document.getElementById('inline-roster-acc');
  const dialog = document.querySelector('.inline-dialog');
  if (!btn || !acc) return;
  btn.addEventListener('click', () => {
    const nextOpen = !state.settledExpanded;
    state.settledExpanded = nextOpen;
    const loc = getLocale();
    btn.classList.toggle('is-open', nextOpen);
    btn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    btn.title = t(loc, nextOpen ? 'cardCollapseRosterTitle' : 'cardExpandRosterTitle');
    const labelEl = btn.querySelector('[data-role="toggle-label"]');
    if (labelEl) {
      labelEl.textContent = t(
        loc,
        nextOpen ? 'cardCollapseRosterBtn' : 'cardExpandRosterBtn',
      );
    }
    btn.querySelector('.caret-rot')?.classList.toggle('is-open', nextOpen);
    acc.classList.toggle('is-open', nextOpen);
    acc.setAttribute('aria-hidden', nextOpen ? 'false' : 'true');
    acc.inert = !nextOpen;
    if (dialog) {
      dialog.classList.toggle('is-collapsed', !nextOpen);
      dialog.dataset.collapsed = nextOpen ? 'false' : 'true';
    }
  });
}

function bindReadonlyTaskToggles(body) {
  body?.querySelectorAll('[data-action="toggle-task"]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.idx);
      const willOpen = !expandedTasksHas(idx);
      if (willOpen) state.expandedTasks.add(idx);
      else state.expandedTasks.delete(idx);

      el.classList.toggle('is-open', willOpen);
      el.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      const wrap = body.querySelector(`[data-task-wrap="${idx}"]`);
      if (wrap) {
        wrap.classList.toggle('is-open', willOpen);
        wrap.setAttribute('aria-hidden', willOpen ? 'false' : 'true');
        wrap.inert = !willOpen;
        const ta = wrap.querySelector('textarea');
        if (ta) ta.tabIndex = willOpen ? 0 : -1;
      }
    });
  });
}

function expandedTasksHas(idx) {
  return state.expandedTasks.has(idx);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.planId && !state.submitting) {
    refresh(state.planId, true);
  }
});

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  const plan = sc?.plan;
  const incomingPlanId = plan?.id || sc?.planId || null;
  if (incomingPlanId) {
    const isDifferentPlan = incomingPlanId !== state.planId;
    cancelPendingPollsAndRefreshes();
    if (isDifferentPlan) {
      // R11: Reset all per-plan transient state and bump planBindGen so late RPC responses
      // from a previous plan can never lock or mark the newly bound plan unavailable!
      state.planBindGen++;
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.draftSaveGen++;
      state.saveInFlight = false;
      state.savePromise = null;
      state.queuedSave = false;
      state.submitting = null;
      state.rejectOpen = false;
      state.rejectDraft = '';
      state.actionError = '';
      state.syncStatus = 'ready';
      state.syncError = '';
      state.settledExpanded = false;
      state.notifyState = 'idle';
      state.pendingNotifyMessage = '';
      state.dirty = false;
      state.lastSaveConflict = false;
    }
    state.planId = incomingPlanId;
    state.planUnavailable = false;
    state.loadError = '';
    // R13: When host re-delivers tool-result for the SAME plan while local edits or a save
    // are in flight, never overwrite the user's draft with the original snapshot!
    const preserveSamePlanDraft =
      !isDifferentPlan && Boolean(state.dirty || state.debounceTimer || state.saveInFlight);
    if (plan) {
      if (!preserveSamePlanDraft) {
        syncDraft(plan);
      }
    } else if (isDifferentPlan) {
      state.draftWorkers = [];
      state.draftBaseWorkers = [];
      state.renderedUpdatedAt = null;
    }
    refresh(incomingPlanId, preserveSamePlanDraft);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.locale) {
    const nextLoc = normalizeLocale(ctx.locale);
    const prevHostLoc = state.hostLocale;
    const prevEffLoc = getLocale();
    state.hostLocale = nextLoc;
    if (prevHostLoc && nextLoc !== prevHostLoc) {
      state.localeOverride = nextLoc;
      rerenderPreservingFocus();
    } else if (!state.dashboard?.settings?.locale && nextLoc !== prevEffLoc) {
      rerenderPreservingFocus();
    }
  }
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
  if (ctx?.locale) {
    const prevEffLoc = getLocale();
    state.hostLocale = normalizeLocale(ctx.locale);
    if (getLocale() !== prevEffLoc && !state.dashboard) {
      render();
    }
  }
  if (state.planId) await refresh(state.planId, false);
}

init().catch((err) => {
  state.loadError = err?.message || String(err);
  render();
});
