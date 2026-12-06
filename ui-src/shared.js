export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function getVisibleGroups(dashboard) {
  const showHidden = Boolean(dashboard?.settings?.showHiddenModels);
  const groups = dashboard?.catalog?.groups || [];
  return showHidden ? groups : groups.filter((g) => !g.hidden);
}

export function findModelEntry(dashboard, slug) {
  const all = dashboard?.catalog?.allModels || [];
  return all.find((m) => m.slug === slug) || null;
}

export function renderModelOptions(dashboard, worker) {
  const groups = getVisibleGroups(dashboard);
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
  for (const g of groups) {
    html += `<optgroup label="${escapeHtml(g.name)}">`;
    for (const m of g.models) {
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
) {
  return draftWorkers
    .map((w, idx) => {
      const isCodex = w.provider !== 'native';
      const isOpen = expandedTasks.has(idx);
      const taskPreview = (w.task || '').replace(/\s+/g, ' ').slice(0, 56);
      return `
        <div class="roster-item" data-worker-idx="${idx}">
          <div class="roster-top">
            <input type="text" class="mono" data-field="name" data-idx="${idx}" value="${escapeHtml(w.name)}" placeholder="worker-name" ${editable ? '' : 'disabled'} />
            <select data-field="provider" data-idx="${idx}" title="模型来源" ${editable ? '' : 'disabled'}>
              <option value="codex" ${isCodex ? 'selected' : ''}>Codex</option>
              <option value="native" ${!isCodex ? 'selected' : ''}>Native</option>
            </select>
            ${
              editable
                ? `<button class="icon-btn" style="width:22px;height:22px;font-size:11px;" data-action="remove-worker" data-idx="${idx}" title="移除子代理" ${draftWorkers.length <= 1 ? 'disabled' : ''}>×</button>`
                : ''
            }
          </div>
          <div class="roster-controls ${isCodex ? '' : 'native-mode'}">
            <select data-field="model" data-idx="${idx}" title="模型" ${editable ? '' : 'disabled'}>
              ${renderModelOptions(dashboard, w)}
            </select>
            ${
              isCodex
                ? `<select data-field="reasoningEffort" data-idx="${idx}" title="推理等级" ${editable ? '' : 'disabled'}>
                    ${renderEffortOptions(dashboard, w.model, w.reasoningEffort)}
                  </select>`
                : ''
            }
            <select data-field="workspace" data-idx="${idx}" title="工作区模式" ${editable ? '' : 'disabled'}>
              <option value="share" ${w.workspace === 'share' ? 'selected' : ''}>share</option>
              <option value="inherit" ${w.workspace === 'inherit' ? 'selected' : ''}>inherit</option>
              <option value="branch" ${w.workspace === 'branch' ? 'selected' : ''}>branch</option>
            </select>
          </div>
          <div class="roster-task-toggle" data-action="toggle-task" data-idx="${idx}">
            <span>${isOpen ? '▾' : '▸'}</span>
            <span class="truncate">${escapeHtml(taskPreview || '点击展开编辑任务简述')}</span>
          </div>
          ${
            isOpen
              ? `<textarea data-field="task" data-idx="${idx}" ${editable ? '' : 'disabled'}>${escapeHtml(w.task || '')}</textarea>`
              : ''
          }
        </div>
      `;
    })
    .join('');
}

export function bindRosterInputs(container, dashboard, draftWorkers, expandedTasks, onRerender) {
  container.querySelectorAll('[data-field]').forEach((el) => {
    const evType = el.tagName === 'SELECT' ? 'change' : 'input';
    el.addEventListener(evType, (e) => {
      const idx = Number(el.dataset.idx);
      const field = el.dataset.field;
      const w = draftWorkers[idx];
      if (!w) return;
      w[field] = e.target.value;

      if (field === 'provider') {
        if (w.provider === 'codex') {
          w.model = dashboard?.settings?.defaultCodexModel || 'gpt-6.2-sol';
          w.reasoningEffort = dashboard?.settings?.defaultCodexEffort || 'high';
          w.serviceTier = 'default';
        } else {
          w.model = '(coordinator default)';
          w.reasoningEffort = '';
        }
        onRerender();
      } else if (field === 'model' && w.provider !== 'native') {
        const entry = findModelEntry(dashboard, w.model);
        if (entry && !entry.supportedEfforts.includes(w.reasoningEffort)) {
          w.reasoningEffort =
            entry.defaultReasoningLevel || entry.supportedEfforts[0] || 'high';
        }
        w.modelDisplayName = entry?.displayName || w.model;
        onRerender();
      }
    });
  });

  container.querySelectorAll('[data-action="remove-worker"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      draftWorkers.splice(idx, 1);
      expandedTasks.delete(idx);
      onRerender();
    });
  });

  container.querySelectorAll('[data-action="toggle-task"]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.idx);
      if (expandedTasks.has(idx)) expandedTasks.delete(idx);
      else expandedTasks.add(idx);
      onRerender();
    });
  });
}

export function applyThemeToDocument(theme) {
  const mode = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = mode;
  document.body.dataset.theme = mode;
}
