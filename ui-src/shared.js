import { AVATAR_PRESETS, renderAvatarBadge } from './bee-avatars.js';
import { stripMarkdownInline } from './feed-utils.js';
import { normalizeLocale, t } from './i18n.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatWorkspaceLabel(workspace, locale = 'zh-CN') {
  const loc = normalizeLocale(locale);
  const mode = String(workspace ?? 'share').trim().toLowerCase();
  if (mode === 'inherit') return t(loc, 'workspaceInheritLabel');
  if (mode === 'branch') return t(loc, 'workspaceBranchLabel');
  if (mode === 'share' || !mode) return t(loc, 'workspaceShareLabel');
  return String(workspace);
}

export function formatWorkspaceTooltip(workspace, locale = 'zh-CN') {
  const loc = normalizeLocale(locale);
  const mode = String(workspace ?? 'share').trim().toLowerCase();
  if (mode === 'inherit') return t(loc, 'workspaceInheritTip');
  if (mode === 'branch') return t(loc, 'workspaceBranchTip');
  if (mode === 'share' || !mode) return t(loc, 'workspaceShareTip');
  return t(loc, 'workspaceTitle');
}

export function formatSandboxLabel(sandbox, locale = 'zh-CN') {
  const loc = normalizeLocale(locale);
  const mode = String(sandbox ?? '').trim().toLowerCase();
  if (mode === 'read-only' || mode === 'readonly') return t(loc, 'sandboxReadOnly');
  if (mode === 'workspace-write' || mode === 'danger-full-access' || !mode) {
    return t(loc, 'sandboxWorkspaceWrite');
  }
  return String(sandbox);
}

function formatShortOwnedPath(rawPath) {
  const norm = String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (norm.length <= 28) return norm;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const tail = parts.slice(-2).join('/');
    return tail.length <= 28 ? `…/${tail}` : `…/${parts[parts.length - 1].slice(-24)}`;
  }
  return `…${norm.slice(-26)}`;
}

export function normalizePlanStatus(plan) {
  if (!plan) return 'pending';
  const raw = String(plan.status || '').trim();
  const note = String(plan.revisionNote || plan.approvalNote || '').trim();
  if (raw === 'cancelled' && note) return 'revision_requested';
  return raw || 'pending';
}

export function findModelEntry(dashboard, slug) {
  const all = dashboard?.catalog?.allModels || [];
  return all.find((m) => m.slug === slug) || null;
}

export function renderModelOptions(dashboard, worker, locale = 'zh-CN') {
  const loc = normalizeLocale(locale);
  const allGroups = dashboard?.catalog?.groups || [];
  const visibleGroup = allGroups.find((g) => !g.hidden);
  const hiddenGroup = allGroups.find((g) => g.hidden);

  let html = '';
  const visibleModels = visibleGroup?.models || [];
  const hiddenModels = hiddenGroup?.models || [];
  const workerModel = String(worker?.model || '').trim();
  const inVisible = visibleModels.some((m) => m.slug === workerModel);
  const inHidden = hiddenModels.some((m) => m.slug === workerModel);
  const showHidden =
    Boolean(dashboard?.settings?.showHiddenModels) || inHidden;

  // Preserve any plan-stored model missing from current catalog so dropdown never silently swaps models
  if (workerModel && !inVisible && !inHidden) {
    const fallbackLabel = worker?.modelDisplayName || workerModel;
    html += `<option value="${escapeHtml(workerModel)}" selected>${escapeHtml(fallbackLabel)}</option>`;
  }

  // Single unified optgroup sorted newest-to-oldest (matches right pane)
  if (visibleModels.length > 0) {
    html += `<optgroup label="${escapeHtml(t(loc, 'groupVisible'))}">`;
    for (const m of visibleModels) {
      html += `<option value="${escapeHtml(m.slug)}" ${m.slug === workerModel ? 'selected' : ''}>${escapeHtml(m.displayName)}</option>`;
    }
    html += '</optgroup>';
  }
  if (showHidden && hiddenModels.length > 0) {
    html += `<optgroup label="${escapeHtml(t(loc, 'groupHidden'))}">`;
    for (const m of hiddenModels) {
      html += `<option value="${escapeHtml(m.slug)}" ${m.slug === workerModel ? 'selected' : ''}>${escapeHtml(m.displayName)}</option>`;
    }
    html += '</optgroup>';
  }
  return html;
}

export function renderEffortOptions(dashboard, modelSlug, currentEffort) {
  const entry = findModelEntry(dashboard, modelSlug);
  const baseEfforts = entry?.supportedEfforts?.length
    ? entry.supportedEfforts
    : ['low', 'medium', 'high', 'xhigh'];
  const effortVal = String(currentEffort || '').trim();
  const efforts =
    effortVal && !baseEfforts.includes(effortVal)
      ? [effortVal, ...baseEfforts]
      : baseEfforts;
  return efforts
    .map(
      (e) =>
        `<option value="${escapeHtml(e)}" ${e === effortVal ? 'selected' : ''}>${escapeHtml(e)}</option>`,
    )
    .join('');
}

export function renderRosterEditorRows(
  dashboard,
  draftWorkers,
  expandedTasks,
  editable = true,
  locale = 'zh-CN',
  planStatus = 'awaiting_approval',
) {
  const loc = normalizeLocale(locale);
  const avStatus =
    planStatus === 'cancelled' || planStatus === 'revision_requested' || planStatus === 'unavailable'
      ? 'interrupted'
      : planStatus === 'approved' || planStatus === 'auto_approved' || planStatus === 'launched'
        ? 'running'
        : 'pending';

  return draftWorkers
    .map((w, idx) => {
      const isOpen = expandedTasks.has(idx);
      const taskPreview = stripMarkdownInline(w.task || '', 88);
      const preset = AVATAR_PRESETS[idx % AVATAR_PRESETS.length];
      const wsMode = String(w.workspace || 'share').trim().toLowerCase();
      const wsSelectTitle = `${t(loc, 'workspaceTitle')}: ${formatWorkspaceTooltip(wsMode, loc)}`;
      const wsOptionsHtml = [
        `<option value="share" title="${escapeHtml(formatWorkspaceTooltip('share', loc))}" ${wsMode === 'share' ? 'selected' : ''}>${escapeHtml(formatWorkspaceLabel('share', loc))}</option>`,
        `<option value="inherit" title="${escapeHtml(formatWorkspaceTooltip('inherit', loc))}" ${wsMode === 'inherit' ? 'selected' : ''}>${escapeHtml(formatWorkspaceLabel('inherit', loc))}</option>`,
        ...(wsMode === 'branch'
          ? [
              `<option value="branch" title="${escapeHtml(formatWorkspaceTooltip('branch', loc))}" selected>${escapeHtml(formatWorkspaceLabel('branch', loc))}</option>`,
            ]
          : []),
      ].join('');
      const sandboxMode = String(w.sandbox || 'workspace-write').trim().toLowerCase();
      const isReadOnly = sandboxMode === 'read-only' || sandboxMode === 'readonly';
      const sandboxCls = isReadOnly ? 'is-ro' : 'is-rw';
      const sandboxLabel = formatSandboxLabel(sandboxMode, loc);
      const ownedPaths = Array.isArray(w.ownedPaths)
        ? w.ownedPaths.map((p) => String(p || '').trim()).filter(Boolean)
        : [];
      const ownedPathsHtml =
        ownedPaths.length > 0
          ? (() => {
              const visiblePaths = ownedPaths.slice(0, 2).map(formatShortOwnedPath);
              const extraCount = ownedPaths.length - visiblePaths.length;
              const badgeText =
                extraCount > 0
                  ? `${visiblePaths.join(', ')} +${extraCount}`
                  : visiblePaths.join(', ');
              const fullTitle = `${t(loc, 'ownedPathsTitle')}: ${ownedPaths.join(', ')}`;
              return `<span class="roster-paths-badge mono" title="${escapeHtml(fullTitle)}">${escapeHtml(badgeText)}</span>`;
            })()
          : '';
      return `
        <div class="roster-item dala-trans" data-worker-idx="${idx}">
          <div class="roster-top ${editable ? '' : 'readonly'}">
            ${renderAvatarBadge(preset, 32, avStatus)}
            <div class="roster-name-wrap">
              <span class="roster-at" style="color:var(--iris-text);">@</span>
              <input type="text" class="mono roster-name-input" data-field="name" data-idx="${idx}" value="${escapeHtml(w.name)}" placeholder="${escapeHtml(t(loc, 'workerNamePlaceholder'))}" ${editable ? '' : 'disabled'} />
            </div>
            ${
              editable
                ? `<button type="button" class="icon-btn dala-trans roster-remove-btn" data-action="remove-worker" data-idx="${idx}" title="${escapeHtml(t(loc, 'removeWorkerTitle'))}" ${draftWorkers.length <= 1 ? 'disabled' : ''}>×</button>`
                : ''
            }
          </div>
          <div class="roster-controls">
            <select class="roster-select dala-trans" data-field="model" data-idx="${idx}" title="${escapeHtml(t(loc, 'modelTitle'))}" ${editable ? '' : 'disabled'}>
              ${renderModelOptions(dashboard, w, loc)}
            </select>
            <select class="roster-select dala-trans" data-field="reasoningEffort" data-idx="${idx}" title="${escapeHtml(t(loc, 'effortTitle'))}" ${editable ? '' : 'disabled'}>
              ${renderEffortOptions(dashboard, w.model, w.reasoningEffort)}
            </select>
            <select class="roster-select dala-trans" data-field="workspace" data-idx="${idx}" title="${escapeHtml(wsSelectTitle)}" ${editable ? '' : 'disabled'}>
              ${wsOptionsHtml}
            </select>
          </div>
          <div class="roster-perm-row">
            <span class="roster-perm-badge ${sandboxCls}">${escapeHtml(sandboxLabel)}</span>
            ${ownedPathsHtml}
          </div>
          <button type="button" class="roster-task-toggle dala-trans ${isOpen ? 'is-open' : ''}" data-action="toggle-task" data-idx="${idx}" aria-expanded="${isOpen ? 'true' : 'false'}">
            <span class="task-caret" aria-hidden="true">›</span>
            <span class="truncate">${escapeHtml(taskPreview || t(loc, 'taskToggleEmpty'))}</span>
          </button>
          <div class="collapse-wrap task-collapse-wrap ${isOpen ? 'is-open' : ''}" data-task-wrap="${idx}" aria-hidden="${isOpen ? 'false' : 'true'}"${isOpen ? '' : ' inert'}>
            <div class="collapse-inner">
              <textarea class="roster-textarea" data-field="task" data-idx="${idx}" ${editable ? '' : 'disabled'} tabindex="${isOpen ? '0' : '-1'}">${escapeHtml(w.task || '')}</textarea>
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

export function bindRosterInputs(
  container,
  dashboard,
  draftWorkers,
  expandedTasks,
  callbacks = {},
) {
  const {
    onRerender = () => {},
    onImmediateSave = () => {},
    onDebouncedSave = () => {},
    onBlurSave = () => {},
    getLocale = () => dashboard?.settings?.locale,
  } = typeof callbacks === 'function' ? { onRerender: callbacks } : callbacks;

  container.querySelectorAll('[data-field]').forEach((el) => {
    const isSelect = el.tagName === 'SELECT';
    const evType = isSelect ? 'change' : 'input';
    el.addEventListener(evType, (e) => {
      const idx = Number(el.dataset.idx);
      const field = el.dataset.field;
      const w = draftWorkers[idx];
      if (!w) return;
      w[field] = e.target.value;

      if (field === 'model') {
        const entry = findModelEntry(dashboard, w.model);
        if (entry && !entry.supportedEfforts.includes(w.reasoningEffort)) {
          w.reasoningEffort =
            entry.defaultReasoningLevel || entry.supportedEfforts[0] || 'high';
        }
        w.modelDisplayName = entry?.displayName || w.model;
        onRerender();
        onImmediateSave();
      } else if (isSelect) {
        if (field === 'workspace') {
          const curLoc = normalizeLocale(getLocale());
          el.title = `${t(curLoc, 'workspaceTitle')}: ${formatWorkspaceTooltip(w.workspace, curLoc)}`;
        }
        onImmediateSave();
      } else {
        onDebouncedSave();
      }
    });

    if (!isSelect) {
      el.addEventListener('blur', () => {
        onBlurSave();
      });
    }
  });

  container.querySelectorAll('[data-action="remove-worker"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      const w = draftWorkers[idx];
      const hasTask = Boolean(w && String(w.task || '').trim().length > 0);
      if (hasTask && btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.classList.add('is-armed');
        btn.textContent = '?';
        btn.title = t(getLocale(), 'removeWorkerConfirmTitle');
        setTimeout(() => {
          if (btn.isConnected && btn.dataset.armed === '1') {
            btn.dataset.armed = '0';
            btn.classList.remove('is-armed');
            btn.textContent = '×';
            btn.title = t(getLocale(), 'removeWorkerTitle');
          }
        }, 4000);
        return;
      }
      draftWorkers.splice(idx, 1);
      expandedTasks.clear();
      onRerender();
      onImmediateSave();
    });
  });

  container.querySelectorAll('[data-action="toggle-task"]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.idx);
      const willOpen = !expandedTasks.has(idx);
      if (willOpen) expandedTasks.add(idx);
      else expandedTasks.delete(idx);

      el.classList.toggle('is-open', willOpen);
      el.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      const wrap = container.querySelector(`[data-task-wrap="${idx}"]`);
      if (wrap) {
        wrap.classList.toggle('is-open', willOpen);
        wrap.setAttribute('aria-hidden', willOpen ? 'false' : 'true');
        wrap.inert = !willOpen;
        const ta = wrap.querySelector('textarea');
        if (ta) ta.tabIndex = willOpen ? 0 : -1;
      } else {
        onRerender();
      }
    });
  });
}

export function applyThemeToDocument(theme) {
  const mode = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = mode;
  document.body.dataset.theme = mode;
}
