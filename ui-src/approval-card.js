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

const app = new App({ name: 'Codex Swarm Approval', version: '1.1.0' }, {});

const state = {
  planId: null,
  dashboard: null,
  draftWorkers: [],
  expandedTasks: new Set(),
  busy: false,
  toast: null,
  toastError: false,
  capabilities: {},
};

function syncDraft(plan) {
  state.draftWorkers = (plan?.workers || []).map((w) => ({
    ...w,
    ownedPaths: Array.isArray(w.ownedPaths) ? [...w.ownedPaths] : [],
  }));
}

async function refresh(planId = state.planId, keepDraft = false) {
  if (!planId) return;
  try {
    const res = await app.callServerTool({
      name: 'app_get_dashboard_state',
      arguments: { planId },
    });
    const sc = res?.structuredContent;
    if (!sc) return;
    state.dashboard = sc;
    if (!keepDraft) syncDraft(sc.activePlan);
    render();
  } catch (err) {
    state.toast = `状态加载失败: ${err?.message || err}`;
    state.toastError = true;
    render();
  }
}

async function decide(decision) {
  const plan = state.dashboard?.activePlan;
  if (!plan) return;
  state.busy = true;
  render();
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
    if (res?.isError) throw new Error(res.content?.[0]?.text || '提交失败');
    await refresh(plan.id, false);
    if (decision === 'approve' && state.capabilities?.message) {
      try {
        await app.sendMessage({
          role: 'user',
          content: [
            {
              type: 'text',
              text: `我已在二次确认弹窗中同意计划 ${plan.id}（含最终模型与推理等级），请立即调用 codex_prepare_swarm_briefs 并通过原生 swarm 创建子代理。`,
            },
          ],
        });
      } catch {
        // ignore if host disallows sendMessage
      }
    }
  } catch (err) {
    state.toast = `提交失败: ${err?.message || err}`;
    state.toastError = true;
  } finally {
    state.busy = false;
    render();
  }
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  const plan = state.dashboard?.activePlan;

  if (!plan) {
    root.innerHTML = `<div class="inline-shell"><div class="done-strip"><span class="tiny">正在准备子代理审批清单...</span></div></div>`;
    return;
  }

  // Already approved, launched, or cancelled -> sleek 1-line compact receipt
  if (plan.status !== 'awaiting_approval') {
    const isCancel = plan.status === 'cancelled';
    const tone = isCancel ? 'danger' : 'ok';
    const label = isCancel
      ? '已取消子代理创建'
      : plan.approvalMode === 'auto'
        ? `自动模式已批准 (${plan.workers?.length || 0} 个子代理)`
        : `已同意创建 (${plan.workers?.length || 0} 个子代理)`;
    const chips = (plan.workers || [])
      .map(
        (w) =>
          `<span class="chip ${w.provider === 'codex' ? 'accent' : ''}">${escapeHtml(w.name)}·${escapeHtml(w.provider === 'codex' ? `${w.modelDisplayName || w.model}/${w.reasoningEffort}` : 'Native')}</span>`,
      )
      .join('');
    root.innerHTML = `
      <div class="inline-shell">
        <div class="done-strip">
          <div class="row-left truncate">
            <span class="status-dot ${tone}"></span>
            <strong style="font-size:12px;">${escapeHtml(label)}</strong>
            <span class="tiny truncate">${escapeHtml(plan.swarmTitle)}</span>
          </div>
          <span class="chip ${tone}">${isCancel ? '已取消' : '✓ 已放行'}</span>
        </div>
        ${chips ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:5px;">${chips}</div>` : ''}
      </div>
    `;
    return;
  }

  // Awaiting approval -> Inline Web-Style Modal Confirmation Dialog
  root.innerHTML = `
    <div class="inline-shell">
      <div class="inline-dialog" role="dialog" aria-label="子代理创建二次确认">
        <div class="modal-header">
          <div class="modal-title-wrap truncate">
            <span class="status-dot warn"></span>
            <div class="truncate">
              <div class="modal-title truncate">二次确认 · 即将创建 ${state.draftWorkers.length} 个子代理</div>
              <div class="tiny truncate">${escapeHtml(plan.swarmTitle)} · 可直接微调名称 / 模型 / 推理等级</div>
            </div>
          </div>
          <span class="chip warn">等待同意</span>
        </div>
        ${state.toast ? `<div style="padding:6px 10px 0;"><div class="toast ${state.toastError ? 'error' : ''}">${escapeHtml(state.toast)}</div></div>` : ''}
        <div class="modal-body" id="inline-roster">
          ${renderRosterEditorRows(state.dashboard, state.draftWorkers, state.expandedTasks, true)}
        </div>
        <div class="modal-footer">
          <button class="btn btn-xs" id="btn-add" ${state.busy ? 'disabled' : ''}>+ 添加</button>
          <div class="topbar-right">
            <button class="btn btn-xs btn-danger" id="btn-cancel" ${state.busy ? 'disabled' : ''}>取消</button>
            <button class="btn btn-xs btn-primary" id="btn-approve" ${state.busy ? 'disabled' : ''}>同意并创建</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const body = document.getElementById('inline-roster');
  if (body) {
    bindRosterInputs(body, state.dashboard, state.draftWorkers, state.expandedTasks, render);
  }
  document.getElementById('btn-add')?.addEventListener('click', () => {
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
    render();
  });
  document.getElementById('btn-approve')?.addEventListener('click', () => decide('approve'));
  document.getElementById('btn-cancel')?.addEventListener('click', () => decide('cancel'));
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
  state.capabilities = app.getHostCapabilities() || {};
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (state.planId) await refresh(state.planId, false);
}

init().catch(() => {});
