import { normalizeLocale, t } from './i18n.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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
  const nativeModels =
    dashboard?.activePlan?.nativeModels ||
    dashboard?.settings?.nativeModelsSnapshot ||
    [];

  if (worker.provider === 'native') {
    const list = nativeModels.length
      ? nativeModels
      : [
          '(coordinator default)',
          'Gemini 4 Neon',
          'Gemini 4 Carbon',
          'Gemini 4 Hydrogen',
        ];
    const opts = list.includes(worker.model) ? list : [worker.model, ...list];
    return opts
      .filter(Boolean)
      .map(
        (m) =>
          `<option value="${escapeHtml(m)}" ${m === worker.model ? 'selected' : ''}>${escapeHtml(m)}</option>`,
      )
      .join('');
  }

  let html = '';
  const visibleModels = visibleGroup?.models || [];
  const hiddenModels = hiddenGroup?.models || [];
  const selectedIsHidden = hiddenModels.some((m) => m.slug === worker.model);
  const showHidden =
    Boolean(dashboard?.settings?.showHiddenModels) || selectedIsHidden;

  // Single unified optgroup sorted newest-to-oldest (matches right pane)
  if (visibleModels.length > 0) {
    html += `<optgroup label="${escapeHtml(t(loc, 'groupVisible'))}">`;
    for (const m of visibleModels) {
      html += `<option value="${escapeHtml(m.slug)}" ${m.slug === worker.model ? 'selected' : ''}>${escapeHtml(m.displayName)}</option>`;
    }
    html += '</optgroup>';
  }
  if (showHidden && hiddenModels.length > 0) {
    html += `<optgroup label="${escapeHtml(t(loc, 'groupHidden'))}">`;
    for (const m of hiddenModels) {
      html += `<option value="${escapeHtml(m.slug)}" ${m.slug === worker.model ? 'selected' : ''}>${escapeHtml(m.displayName)}</option>`;
    }
    html += '</optgroup>';
  }
  return html;
}

export function renderEffortOptions(dashboard, modelSlug, currentEffort) {
  const entry = findModelEntry(dashboard, modelSlug);
  const efforts = entry?.supportedEfforts?.length
    ? entry.supportedEfforts
    : ['low', 'medium', 'high', 'xhigh'];
  return efforts
    .map(
      (e) =>
        `<option value="${escapeHtml(e)}" ${e === currentEffort ? 'selected' : ''}>${escapeHtml(e)}</option>`,
    )
    .join('');
}

export function renderRosterEditorRows(
  dashboard,
  draftWorkers,
  expandedTasks,
  editable = true,
  locale = 'zh-CN',
) {
  const loc = normalizeLocale(locale);
  return draftWorkers
    .map((w, idx) => {
      const isCodex = w.provider !== 'native';
      const isOpen = expandedTasks.has(idx);
      const taskPreview = (w.task || '').replace(/\s+/g, ' ').slice(0, 64);
      return `
        <div class="roster-item" data-worker-idx="${idx}">
          <div class="roster-top ${editable ? '' : 'readonly'}">
            <input type="text" class="mono" data-field="name" data-idx="${idx}" value="${escapeHtml(w.name)}" placeholder="${escapeHtml(t(loc, 'workerNamePlaceholder'))}" ${editable ? '' : 'disabled'} />
            <select data-field="provider" data-idx="${idx}" title="${escapeHtml(t(loc, 'providerTitle'))}" ${editable ? '' : 'disabled'}>
              <option value="codex" ${isCodex ? 'selected' : ''}>${escapeHtml(t(loc, 'providerCodex'))}</option>
              <option value="native" ${!isCodex ? 'selected' : ''}>${escapeHtml(t(loc, 'providerNative'))}</option>
            </select>
            ${
              editable
                ? `<button type="button" class="icon-btn" style="width:24px;height:24px;font-size:12px;" data-action="remove-worker" data-idx="${idx}" title="${escapeHtml(t(loc, 'removeWorkerTitle'))}" ${draftWorkers.length <= 1 ? 'disabled' : ''}>×</button>`
                : ''
            }
          </div>
          <div class="roster-controls ${isCodex ? '' : 'native-mode'}">
            <select data-field="model" data-idx="${idx}" title="${escapeHtml(t(loc, 'modelTitle'))}" ${editable ? '' : 'disabled'}>
              ${renderModelOptions(dashboard, w, loc)}
            </select>
            ${
              isCodex
                ? `<select data-field="reasoningEffort" data-idx="${idx}" title="${escapeHtml(t(loc, 'effortTitle'))}" ${editable ? '' : 'disabled'}>
                    ${renderEffortOptions(dashboard, w.model, w.reasoningEffort)}
                  </select>`
                : ''
            }
            <select data-field="workspace" data-idx="${idx}" title="${escapeHtml(t(loc, 'workspaceTitle'))}" ${editable ? '' : 'disabled'}>
              <option value="share" ${w.workspace === 'share' ? 'selected' : ''}>share</option>
              <option value="inherit" ${w.workspace === 'inherit' ? 'selected' : ''}>inherit</option>
              <option value="branch" ${w.workspace === 'branch' ? 'selected' : ''}>branch</option>
            </select>
          </div>
          <div class="roster-task-toggle ${isOpen ? 'is-open' : ''}" data-action="toggle-task" data-idx="${idx}" aria-expanded="${isOpen ? 'true' : 'false'}">
            <span class="task-caret" aria-hidden="true">▸</span>
            <span class="truncate">${escapeHtml(taskPreview || t(loc, 'taskToggleEmpty'))}</span>
          </div>
          <div class="collapse-wrap task-collapse-wrap ${isOpen ? 'is-open' : ''}" data-task-wrap="${idx}" aria-hidden="${isOpen ? 'false' : 'true'}">
            <div class="collapse-inner">
              <textarea data-field="task" data-idx="${idx}" ${editable ? '' : 'disabled'} tabindex="${isOpen ? '0' : '-1'}">${escapeHtml(w.task || '')}</textarea>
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

      if (field === 'provider') {
        if (w.provider === 'codex') {
          const defSlug = dashboard?.settings?.defaultCodexModel || 'gpt-6.2-sol';
          const entry = findModelEntry(dashboard, defSlug);
          const defEff = dashboard?.settings?.defaultCodexEffort;
          w.model = defSlug;
          w.modelDisplayName = entry?.displayName || defSlug;
          w.reasoningEffort =
            defEff && defEff !== 'auto' && entry?.supportedEfforts?.includes(defEff)
              ? defEff
              : entry?.supportedEfforts?.includes('high')
                ? 'high'
                : entry?.defaultReasoningLevel || 'high';
          w.serviceTier = 'default';
        } else {
          w.model = '(coordinator default)';
          w.modelDisplayName = '(coordinator default)';
          w.reasoningEffort = '';
        }
        onRerender();
        onImmediateSave();
      } else if (field === 'model' && w.provider !== 'native') {
        const entry = findModelEntry(dashboard, w.model);
        if (entry && !entry.supportedEfforts.includes(w.reasoningEffort)) {
          w.reasoningEffort =
            entry.defaultReasoningLevel || entry.supportedEfforts[0] || 'high';
        }
        w.modelDisplayName = entry?.displayName || w.model;
        onRerender();
        onImmediateSave();
      } else if (isSelect) {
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
