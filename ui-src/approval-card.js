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

const app = new App({ name: 'Codex Swarm Approval', version: '2.5.0' }, {});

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
  savePromise: null,
  queuedSave: false,
  lastRenderedStatus: null,
  rejectOpen: false,
  rejectDraft: '',
  submitting: null, // null | 'approve' | 'reject'
  actionError: '',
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
  if (!plan || plan.status !== 'awaiting_approval') return true;
  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
  }
  if (state.saveInFlight) {
    state.queuedSave = true;
    if (state.savePromise) await state.savePromise;
    return state.syncStatus !== 'error';
  }

  state.saveInFlight = true;
  state.dirty = false;
  state.syncStatus = 'saving';
  updateSyncNoteDom();

  let ok = true;
  const run = (async () => {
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
      ok = false;
      state.syncStatus = 'error';
      state.syncError = err?.message || String(err);
    } finally {
      state.saveInFlight = false;
      state.savePromise = null;
      updateSyncNoteDom();
      if (state.queuedSave) {
        state.queuedSave = false;
        ok = await persistDraftNow();
      }
    }
    return ok;
  })();

  state.savePromise = run;
  return run;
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
  // Lightweight 600ms status check ONLY while awaiting_approval; stops immediately once settled
  if (plan && plan.status === 'awaiting_approval' && !state.submitting) {
    state.pollTimer = setTimeout(() => pollPlanStatus(), 600);
  }
}

async function pollPlanStatus() {
  state.pollTimer = null;
  const plan = state.dashboard?.activePlan;
  if (!state.planId || !plan || plan.status !== 'awaiting_approval' || state.submitting) {
    return;
  }

  try {
    const res = await app.callServerTool({
      name: 'app_get_plan_status',
      arguments: { planId: state.planId },
    });
    const nextStatus = res?.structuredContent?.status;
    if (nextStatus && nextStatus !== 'awaiting_approval') {
      await refresh(state.planId, false);
      return;
    }
  } catch {
    // Transient error: retry on next tick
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

    // Never disrupt active typing or open reject drawer during background poll unless status settled
    const activeEl = document.activeElement;
    const isEditing =
      isBackground &&
      (state.rejectOpen ||
        (activeEl && ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl.tagName)));

    if (isBackground && !statusChanged && !localeChanged) {
      scheduleStatusPoll();
      return;
    }

    state.dashboard = sc;
    if (!isBackground || statusChanged) {
      if (!state.dirty && !state.saveInFlight) {
        syncDraft(nextPlan);
      }
      if (statusChanged && nextPlan?.status !== 'awaiting_approval') {
        state.rejectOpen = false;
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

async function wakeConversation(text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  try {
    const caps = app.getHostCapabilities() || {};
    if (!caps.message) return false;
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: clean }],
    });
    return !res?.isError;
  } catch {
    return false;
  }
}

async function handleApproveAndLaunch() {
  const plan = state.dashboard?.activePlan;
  if (!plan || plan.status !== 'awaiting_approval' || state.submitting) return;
  const loc = getLocale();

  state.submitting = 'approve';
  state.actionError = '';
  render();

  try {
    // 1. Flush any pending inline edits before approving & launching
    if (state.dirty || state.debounceTimer || state.saveInFlight) {
      const savedOk = await persistDraftNow();
      if (!savedOk) {
        throw new Error(state.syncError || 'Failed to save roster edits');
      }
    }

    // 2. Approve and immediately launch all Codex workers (<1s non-blocking)
    const res = await app.callServerTool({
      name: 'codex_plan_approve',
      arguments: {
        planId: plan.id,
        decision: 'approve',
        actor: 'user',
        launch: true,
      },
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Approve & launch failed');
    }

    const updatedPlan = res?.structuredContent?.plan || { ...plan, status: 'launched' };
    if (state.dashboard) state.dashboard.activePlan = updatedPlan;
    state.rejectOpen = false;
    state.submitting = null;
    render();

    // 3. Wake up Coordinator in the owning conversation to open monitor & wait for workers
    await wakeConversation(t(loc, 'cardWakeMsgApproved', { planId: plan.id }));
  } catch (err) {
    state.submitting = null;
    state.actionError = t(loc, 'cardActionError', { error: err?.message || String(err) });
    render();
    scheduleStatusPoll();
  }
}

async function handleRejectOrRevise() {
  const plan = state.dashboard?.activePlan;
  if (!plan || plan.status !== 'awaiting_approval' || state.submitting) return;
  const loc = getLocale();
  const feedback = String(state.rejectDraft || '').trim();
  const hasFeedback = feedback.length > 0;

  state.submitting = 'reject';
  state.actionError = '';
  render();

  try {
    let res = await app.callServerTool({
      name: 'codex_plan_approve',
      arguments: {
        planId: plan.id,
        decision: hasFeedback ? 'revise' : 'cancel',
        actor: 'user',
        note: feedback,
      },
    });

    // Graceful fallback if an older pre-restart MCP server rejects decision="revise"
    if (res?.isError && hasFeedback) {
      const errTxt = String(res.content?.[0]?.text || '');
      if (/invalid|enum|decision|-32602/i.test(errTxt)) {
        res = await app.callServerTool({
          name: 'codex_plan_approve',
          arguments: {
            planId: plan.id,
            decision: 'cancel',
            actor: 'user',
            note: feedback,
          },
        });
      }
    }

    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Reject failed');
    }

    const updatedPlan =
      res?.structuredContent?.plan || {
        ...plan,
        status: hasFeedback ? 'revision_requested' : 'cancelled',
        revisionNote: hasFeedback ? feedback : undefined,
        approvalNote: feedback,
      };
    if (state.dashboard) state.dashboard.activePlan = updatedPlan;
    state.rejectOpen = false;
    state.submitting = null;
    render();

    // ONLY wake Coordinator when the user provided revision feedback!
    // Empty feedback = pure reject -> silently stop task (0 extra turns, 0 wasted tokens).
    if (hasFeedback) {
      await wakeConversation(t(loc, 'cardWakeMsgRevise', { planId: plan.id, feedback }));
    }
  } catch (err) {
    state.submitting = null;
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
  if (state.submitting === 'reject') {
    btn.disabled = true;
    btn.textContent = t(loc, 'cardRejectSubmitting');
    return;
  }
  btn.disabled = Boolean(state.submitting);
  if (hasFeedback) {
    btn.className = 'dala-pill-cta dala-trans';
    btn.style.padding = '6px 15px';
    btn.textContent = t(loc, 'cardRejectReviseBtn');
  } else {
    btn.className = 'dala-danger-pill is-solid dala-trans';
    btn.style.padding = '6px 14px';
    btn.textContent = t(loc, 'cardRejectStopBtn');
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
  const revisionNote = String(plan.revisionNote || plan.approvalNote || '').trim();
  const isRevision =
    plan.status === 'revision_requested' || (plan.status === 'cancelled' && Boolean(revisionNote));

  let tone = 'warn';
  let headerTitle = t(loc, 'cardHeaderAwaiting', { count });
  let headerSub = t(loc, 'cardSubAwaiting', { title: plan.swarmTitle });
  let badgeText = t(loc, 'badgeAwaiting');
  let footerHtml = '';

  if (isRevision) {
    tone = 'warn';
    headerTitle = t(loc, 'cardHeaderRevision', { count });
    headerSub = t(loc, 'cardSubRevision', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeRevision');
    footerHtml = `<div class="card-footer-bar"><span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterRevision'))}</span></div>`;
  } else if (plan.status === 'cancelled') {
    tone = 'danger';
    headerTitle = t(loc, 'cardHeaderCancelled', { count });
    headerSub = t(loc, 'cardSubCancelled', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeCancelled');
    footerHtml = `<div class="card-footer-bar"><span class="sync-note">${escapeHtml(t(loc, 'readonlyFooterCancelled'))}</span></div>`;
  } else if (!editable && plan.approvalMode === 'auto') {
    tone = 'ok';
    headerTitle = t(loc, 'cardHeaderAuto', { count });
    headerSub = t(loc, 'cardSubAuto', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeAutoApproved');
    footerHtml = `<div class="card-footer-bar"><span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterAuto'))}</span></div>`;
  } else if (!editable) {
    tone = 'ok';
    headerTitle = t(loc, 'cardHeaderApproved', { count });
    headerSub = t(loc, 'cardSubApproved', { title: plan.swarmTitle });
    badgeText = t(loc, 'badgeApprovedRunning');
    footerHtml = `<div class="card-footer-bar"><span class="sync-note ok">${escapeHtml(t(loc, 'readonlyFooterApproved'))}</span></div>`;
  } else {
    const busy = Boolean(state.submitting);
    footerHtml = `
      <div class="card-footer-bar">
        <div class="card-footer-left">
          <button type="button" class="dala-ghost-pill dala-trans" style="padding:5px 13px;color:var(--fg);" id="btn-add" ${busy ? 'disabled' : ''}>${escapeHtml(t(loc, 'addWorkerBtn'))}</button>
          <span class="sync-note" id="sync-note"></span>
        </div>
        <div class="card-footer-actions">
          <button type="button" class="dala-danger-pill dala-trans" style="padding:6px 14px;" id="btn-reject-toggle" ${busy ? 'disabled' : ''}>${escapeHtml(t(loc, 'cardRejectBtn'))}</button>
          <button type="button" class="dala-pill-cta dala-trans" style="padding:6px 16px;" id="btn-approve-launch" ${busy ? 'disabled' : ''}>
            ${escapeHtml(state.submitting === 'approve' ? t(loc, 'cardApprovingBtn') : t(loc, 'cardApproveBtn'))}
          </button>
        </div>
      </div>
      ${state.actionError ? `<div class="card-action-err">${escapeHtml(state.actionError)}</div>` : ''}
      <div id="reject-drawer-acc" class="acc-wrap${state.rejectOpen ? ' is-open' : ''}" aria-hidden="${state.rejectOpen ? 'false' : 'true'}">
        <div class="acc-inner">
          <div class="reject-drawer-box">
            <div class="reject-drawer-title">${escapeHtml(t(loc, 'cardRejectDrawerTitle'))}</div>
            <textarea id="reject-feedback-input" class="reject-drawer-textarea" rows="2" placeholder="${escapeHtml(t(loc, 'cardRejectPlaceholder'))}" ${busy ? 'disabled' : ''}>${escapeHtml(state.rejectDraft)}</textarea>
            <div class="reject-drawer-actions">
              <button type="button" id="btn-reject-cancel" class="dala-ghost-pill dala-trans" style="padding:5px 13px;" ${busy ? 'disabled' : ''}>${escapeHtml(t(loc, 'confirmCancel'))}</button>
              <button type="button" id="btn-reject-submit" ${busy ? 'disabled' : ''}></button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const statusPopped =
    state.lastRenderedStatus !== null && state.lastRenderedStatus !== plan.status;
  state.lastRenderedStatus = plan.status;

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
          ${renderRosterEditorRows(state.dashboard, workersToRender, state.expandedTasks, editable && !state.submitting, loc, plan.status)}
        </div>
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

    document.getElementById('btn-approve-launch')?.addEventListener('click', () => {
      handleApproveAndLaunch();
    });

    const toggleRejectDrawer = (nextOpen) => {
      state.rejectOpen = nextOpen;
      state.actionError = '';
      const acc = document.getElementById('reject-drawer-acc');
      if (acc) {
        acc.classList.toggle('is-open', nextOpen);
        acc.setAttribute('aria-hidden', nextOpen ? 'false' : 'true');
        if (nextOpen) {
          setTimeout(() => document.getElementById('reject-feedback-input')?.focus(), 120);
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
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        handleRejectOrRevise();
      }
    });

    document.getElementById('btn-reject-submit')?.addEventListener('click', () => {
      handleRejectOrRevise();
    });
  } else {
    const body = document.getElementById('inline-roster');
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
          const ta = wrap.querySelector('textarea');
          if (ta) ta.tabIndex = willOpen ? 0 : -1;
        }
      });
    });
  }
}

function expandedTasksHas(idx) {
  return state.expandedTasks.has(idx);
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
