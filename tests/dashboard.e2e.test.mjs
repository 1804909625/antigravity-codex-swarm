import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openApp } from './helpers/browser-host.mjs';

const htmlPath = path.resolve(process.env.SWARM_E2E_UI_DIR || 'ui', 'app.html');
const worker = { name: 'tester', role: 'tester', model: 'local', reasoningEffort: 'high', task: 'Verify UI', workspace: 'branch' };
function dashboard(id = 'A') {
  return {
    settings: { locale: 'en' }, catalog: { groups: [], allModels: [] },
    recentPlans: ['A', 'B'].map(id => ({ id, swarmTitle: id, workerCount: 1, completedCount: 1 })),
    activePlan: { id, swarmTitle: id, goal: 'Goal ' + id, status: 'launched', workers: [worker] },
    workerStates: [{ workerName: worker.name, status: 'completed', threadId: 'local-thread',
      lastMessage: 'Report ready', turns: [{ turnIndex: 1, response: 'Report ready' }],
      recentEvents: [{ type: 'turn.completed', text: 'Turn completed' }] }],
  };
}
async function mount(t, onTool, hostCapabilities, onRequest) {
  const host = await openApp({ htmlPath, onTool, hostCapabilities, onRequest });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, [], 'unhandled errors in browser');
  });
  await host.frame.getByText('Goal A', { exact: true }).waitFor();
  return host;
}
async function mountGlobalDetail(t, onTool, planId = 'A', onRequest) {
  const host = await openApp({ htmlPath, onTool, hostCapabilities: { serverTools: {} }, onRequest });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, [], 'unhandled errors in browser');
  });
  await host.frame.locator('#global-console').waitFor({ state: 'visible' });
  await host.frame.locator(`button[data-open-detail="${planId}"]`).click();
  await host.frame.getByText('Goal ' + planId, { exact: true }).waitFor();
  return host;
}
const snapshot = structuredContent => ({ structuredContent });

test('four tabs render the plan; All is read-only; follow-up retries the same worker and clears only on success', async t => {
  let attempts = 0;
  const sc = dashboard();
  const { frame, calls } = await mount(t, async name => {
    if (name === 'app_get_dashboard_state') return snapshot(sc);
    assert.equal(name, 'codex_worker_send');
    if (++attempts === 1) return { isError: true, content: [{ type: 'text', text: 'fixture busy' }] };
    sc.workerStates[0].turns.push({ turnIndex: 2, resumed: true, prompt: 'Try again', response: 'Second answer' });
    return {};
  });
  const panes = ['overview', 'feed', 'members', 'graph'];
  for (const [i, tab] of ['overview', 'feed', 'workers', 'graph'].entries()) {
    const button = frame.locator('[data-subview="' + tab + '"]');
    await button.click();
    assert.equal(await button.getAttribute('aria-selected'), 'true');
    for (const pane of panes) assert.equal(await frame.locator('#pane-' + pane).isVisible(), pane === panes[i]);
    if (tab === 'feed') {
      assert.equal(await frame.locator('#native-composer-input').count(), 0);
      await frame.locator('#board-stream .md-body', { hasText: 'Report ready' }).waitFor();
      await frame.locator('#btn-mode-raw').click();
      await frame.locator('.raw-log-text', { hasText: 'Turn completed' }).waitFor();
      await frame.locator('#btn-mode-chat').click();
    }
    if (tab === 'workers') {
      await frame.locator('[data-toggle-member="tester"]').click();
      await frame.locator('[data-open-win="tester"]').waitFor();
    }
    if (tab === 'graph') {
      assert.equal(await frame.locator('[data-hive-node="tester"]').count(), 1);
      assert.equal(await frame.locator('#hive-edge-group path').count(), 1);
    }
  }
  await frame.locator('[data-subview="workers"]').click();
  await frame.locator('[data-open-win="tester"]').click();
  const input = frame.locator('#native-composer-input');
  const send = frame.locator('#native-composer-send');
  assert.equal(await send.isDisabled(), true);
  await input.fill('Try again');
  await input.press('Control+Enter');
  await frame.getByRole('alert').filter({ hasText: 'fixture busy' }).waitFor();
  assert.equal(await input.inputValue(), 'Try again');
  await send.click();
  await frame.getByText('Second answer', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(calls.filter(c => c.name === 'codex_worker_send').map(c => c.arguments),
    Array(2).fill({ planId: 'A', workerName: 'tester', message: 'Try again' }));
});

test('confirming IME text with Enter does not submit a partial follow-up', async t => {
  const { frame, calls } = await mount(t, async () => snapshot(dashboard()));
  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="tester"]').click();
  const input = frame.locator('#native-composer-input');
  await input.fill('请检查');
  const allowed = await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', bubbles: true, cancelable: true, isComposing: true,
  })));
  assert.equal(allowed, true, 'IME confirmation must retain its default action');
  await input.press('Shift+Enter');
  assert.equal(await input.inputValue(), '请检查\n');
  assert.equal(calls.filter(c => c.name === 'codex_worker_send').length, 0);
});

test('late dashboard response cannot undo a more recent global plan selection', { timeout: 15000 }, async t => {
  const slow = Promise.withResolvers();
  const requested = Promise.withResolvers();
  let sawB = false;
  const { frame } = await mountGlobalDetail(t, async (name, args) => {
    assert.equal(name, 'app_get_dashboard_state');
    if (!args.planId) {
      return snapshot({ ...dashboard('A'), surface: 'global', activePlan: null, workerStates: [] });
    }
    if (args.planId === 'B') { sawB = true; requested.resolve(); await slow.promise; }
    const sc = { ...dashboard(args.planId), surface: 'global' };
    if (args.planId === 'A' && sawB) sc.activePlan.goal = 'New A';
    return snapshot(sc);
  });
  try {
    const picker = frame.locator('#global-plan-select');
    await picker.selectOption('B');
    await requested.promise;
    await picker.selectOption('A');
    await frame.getByText('New A', { exact: true }).waitFor();
    // Observe actual delivery of B; a passing assertion cannot just beat its reply.
    await frame.evaluate(() => {
      window.slowHandled = new Promise(resolve => {
        function receive(e) {
          if (e.data?.result?.structuredContent?.activePlan?.id !== 'B') return;
          window.removeEventListener('message', receive);
          requestAnimationFrame(() => resolve(true));
        }
        window.addEventListener('message', receive);
      });
    });
    slow.resolve();
    await frame.waitForFunction(() => window.slowHandled);
    assert.equal(await frame.locator('#overview-goal-text').textContent(), 'New A');
    assert.equal(await picker.inputValue(), 'A');
  } finally {
    slow.resolve();
  }
});

test('settings keep the global effort separate from the allowed pool and per-model locks', async t => {
  const sc = dashboard();
  const models = ['a', 'b'].map(slug => ({ slug, displayName: slug, supportedEfforts: ['low', 'high'] }));
  sc.catalog = { allModels: models, groups: [{ models, hidden: false }] };
  sc.settings = { locale: 'en', modelSelectionMode: 'global_fixed', defaultCodexModel: 'a', defaultCodexEffort: 'high' };
  const { frame, calls, notify } = await mount(t, async (name, args) => {
    if (name === 'app_get_dashboard_state') return snapshot(sc);
    assert.equal(name, 'codex_set_settings');
    Object.assign(sc.settings, args);
    return snapshot({ settings: sc.settings });
  });
  await frame.locator('#btn-open-settings').click();
  const row = slug => frame.locator('[data-model-slug="' + slug + '"]');
  await row('b').locator('[data-effort="low"]').click();
  await row('b').locator('[data-effort="low"].active').waitFor();
  await frame.locator('#btn-selection-agent').click();
  await frame.locator('[data-model-slug="a"][role="checkbox"]').waitFor();
  await row('a').press('Space');
  await frame.locator('[data-model-slug="a"][aria-checked="false"]').waitFor();
  assert.equal(await row('a').locator('[data-effort="low"]').isDisabled(), true);
  await row('b').press('Space');
  await frame.getByRole('alert').waitFor(); // cannot remove the last allowed model
  await row('b').locator('[data-effort="high"]').click();
  await row('b').locator('[data-effort="high"].active').waitFor();
  await frame.locator('#btn-selection-global').click();
  await row('b').locator('[data-effort="low"].active').waitFor();
  assert.deepEqual(calls.filter(c => c.name === 'codex_set_settings').map(c => c.arguments), [
    { defaultCodexModel: 'b', defaultCodexEffort: 'low' }, { modelSelectionMode: 'agent_auto' },
    { agentAllowedModels: ['b'] }, { agentModelEfforts: { b: 'high' } }, { modelSelectionMode: 'global_fixed' },
  ]);
  const token = () => getComputedStyle(document.documentElement).getPropertyValue('--fg').trim();
  const dark = await frame.evaluate(token);
  await notify('ui/notifications/host-context-changed', { theme: 'light' });
  await frame.waitForFunction(() => document.body.dataset.theme === 'light');
  assert.ok(dark);
  assert.notEqual(await frame.evaluate(token), dark, 'tokens.css must switch palettes on host theme changes');
});

test('P1-4: explicit plan selection remains pinned across dashboard refreshes', async t => {
  const { frame, calls } = await mountGlobalDetail(t, async (name, args) => {
    if (name === 'app_refresh_codex_status') {
      return snapshot({ codexStatus: { source: 'local_cache', account: { loggedIn: false } } });
    }
    assert.equal(name, 'app_get_dashboard_state');
    if (!args.planId) {
      return snapshot({ ...dashboard('A'), surface: 'global', activePlan: null, workerStates: [] });
    }
    return snapshot({ ...dashboard(args.planId), surface: 'global' });
  });
  const picker = frame.locator('#global-plan-select');
  await picker.selectOption('B');
  await frame.getByText('Goal B', { exact: true }).waitFor();
  const beforeCount = calls.filter(c => c.name === 'app_get_dashboard_state').length;
  await frame.locator('#btn-refresh').click();
  await frame.waitForFunction(
    () => document.getElementById('overview-goal-text')?.textContent?.trim() === 'Goal B',
  );
  // Wait for the refresh dashboard call to land
  for (let i = 0; i < 50 && calls.filter(c => c.name === 'app_get_dashboard_state').length <= beforeCount; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  const dashCalls = calls.filter(c => c.name === 'app_get_dashboard_state');
  assert.ok(dashCalls.length > beforeCount, 'refresh must trigger app_get_dashboard_state');
  assert.equal(dashCalls.at(-1).arguments.planId, 'B', 'refresh must keep selected planId pinned');
  assert.equal(await picker.inputValue(), 'B');
});

test('P2-2: dotfile changedFiles paths preserve leading dots instead of stripping to gitignore', async t => {
  const sc = dashboard('A');
  sc.workerStates[0].workingDirectory = 'C:\\repo\\app';
  sc.workerStates[0].changedFiles = ['.gitignore', './.env.local', '.github/workflows/ci.yml'];
  const { frame } = await mount(t, async name => {
    assert.equal(name, 'app_get_dashboard_state');
    return snapshot(sc);
  });
  await frame.locator('[data-subview="workers"]').click();
  await frame.locator('[data-toggle-member="tester"]').click();
  const pills = frame.locator('#pane-members .file-pill-btn[data-open-file]');
  assert.equal(await pills.count(), 3);

  const expected = [
    'C:\\repo\\app\\.gitignore',
    'C:\\repo\\app\\.env.local',
    'C:\\repo\\app\\.github/workflows/ci.yml',
  ];
  for (let i = 0; i < expected.length; i++) {
    await pills.nth(i).click();
    const toast = frame.getByRole('status').filter({ hasText: expected[i] }).last();
    await toast.waitFor();
    const text = await toast.textContent();
    assert.ok(!text.includes('C:\\repo\\app\\gitignore'), 'must never strip leading dot from .gitignore');
    assert.ok(!text.includes('C:\\repo\\app\\env.local'), 'must never strip leading dot from ./.env.local');
    assert.ok(!text.includes('C:\\repo\\app\\github/'), 'must never strip leading dot from .github');
  }
});

test('F1 UI: failed turn deduplicates Error + Turn failed into 1 complete banner-error, 0 is-fail cards, and keeps raw log record', async t => {
  const fullErr =
    'Upstream API quota limit reached for organization tier-pro while streaming turn output; please wait for window reset or switch model [COMPLETE-ERR-TAIL-F1-774]';
  const ts1 = '2026-12-06T20:10:01.000Z';
  const ts2 = '2026-12-06T20:10:02.000Z';
  const ts3 = '2026-12-06T20:10:03.000Z';

  const sc = dashboard('A');
  sc.workerStates = [{
    workerName: worker.name,
    status: 'failed',
    threadId: 'local-thread-f1',
    error: fullErr,
    lastError: fullErr,
    lastDurationMs: 2000,
    turns: [{ turnIndex: 1, ts: ts1, completedAt: ts3, durationMs: 2000, status: 'failed', error: fullErr }],
    recentEvents: [
      { type: 'turn.started', text: 'Turn started', ts: ts1 },
      { type: 'item.started', text: 'Command started: git status --short', ts: ts1 },
      { type: 'item.completed', text: 'Command done: git status --short (exit 0)', ts: ts2 },
      { type: 'error', text: `Error: ${fullErr}`, ts: ts2 },
      { type: 'turn.failed', text: `Turn failed: ${fullErr}`, ts: ts3 },
    ],
  }];

  const { frame } = await mount(t, async name => {
    assert.equal(name, 'app_get_dashboard_state');
    return snapshot(sc);
  });

  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="tester"]').click();
  await frame.locator('[data-toggle-worked]').click();

  const banners = frame.locator('#board-stream .banner-error');
  assert.equal(await banners.count(), 1, 'must render exactly 1 .banner-error in session view');
  const bannerText = await banners.first().textContent();
  assert.ok(bannerText.includes(fullErr), 'single .banner-error must show complete untruncated error message');
  assert.equal(await frame.locator('#board-stream .step-card.is-fail').count(), 0,
    'must render 0 duplicate .step-card.is-fail cards for the turn error');
  assert.equal(await frame.locator('#board-stream .step-card').count(), 1,
    'unrelated completed command step card should remain visible');

  // Switching to Compact/Raw log view must still show the error log record
  await frame.locator('#btn-mode-raw').click();
  const errRawRow = frame.locator('#board-stream .raw-log-row', { hasText: 'COMPLETE-ERR-TAIL-F1-774' });
  await errRawRow.waitFor();
  assert.equal(await errRawRow.count(), 1, 'Compact/Raw log view must show exactly 1 deduplicated error record');
  assert.ok((await errRawRow.textContent()).includes('✕'));
});

test('F2 UI: long Notice event renders as wrapping amber is-warn card without truncation or failure icon', async t => {
  const longNotice =
    'Notice: Model reasoning effort was automatically adjusted from xhigh to high because current provider slot capacity is saturated; execution continues uninterrupted with full repository context [FULL-NOTICE-TAIL-F2-882].';
  const ts = '2026-12-06T20:11:00.000Z';

  const sc = dashboard('A');
  sc.workerStates = [{
    workerName: worker.name,
    status: 'completed',
    threadId: 'local-thread-f2',
    lastMessage: 'Completed with notice',
    turns: [{ turnIndex: 1, ts, completedAt: ts, durationMs: 1200, response: 'Completed with notice' }],
    recentEvents: [
      { type: 'item.completed', text: longNotice, ts },
      { type: 'turn.completed', text: 'Turn completed', ts },
    ],
  }];

  const { frame, notify } = await mount(t, async name => {
    assert.equal(name, 'app_get_dashboard_state');
    return snapshot(sc);
  });

  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="tester"]').click();
  await frame.locator('[data-toggle-worked]').click();

  const warnCards = frame.locator('#board-stream .step-card.is-warn');
  assert.equal(await warnCards.count(), 1, 'Notice event must render as .step-card.is-warn');
  assert.equal(await frame.locator('#board-stream .step-card.is-fail').count(), 0,
    'Notice event must NOT render as .step-card.is-fail');

  const cardText = await warnCards.first().textContent();
  assert.ok(cardText.includes('FULL-NOTICE-TAIL-F2-882'), 'Notice card must display full notice text without truncation');
  assert.ok(!cardText.includes('✕'), 'Notice card must NOT display error icon ✕');
  assert.ok(cardText.includes('⚠'), 'Notice card should display warning icon ⚠');

  const stylesDark = await warnCards.first().locator('.step-label').evaluate(el => {
    const cs = getComputedStyle(el);
    return { whiteSpace: cs.whiteSpace, textOverflow: cs.textOverflow, overflow: cs.overflow, color: cs.color };
  });
  assert.equal(stylesDark.whiteSpace, 'pre-wrap', 'Notice label must wrap lines and preserve newlines (white-space: pre-wrap)');
  assert.notEqual(stylesDark.textOverflow, 'ellipsis', 'Notice label must not truncate with ellipsis');

  // Verify light theme also preserves wrapping and updates contrast color
  await notify('ui/notifications/host-context-changed', { theme: 'light' });
  await frame.waitForFunction(() => document.body.dataset.theme === 'light');
  const stylesLight = await warnCards.first().locator('.step-label').evaluate(el => {
    const cs = getComputedStyle(el);
    return { whiteSpace: cs.whiteSpace, textOverflow: cs.textOverflow, color: cs.color };
  });
  assert.equal(stylesLight.whiteSpace, 'pre-wrap');
  assert.notEqual(stylesLight.textOverflow, 'ellipsis');
  assert.notEqual(stylesLight.color, stylesDark.color, 'Notice text color should adapt between dark and light themes');
});

test('F3 UI: distinct Windows PowerShell wrapped long commands render as distinct step cards without wrapper or dangling quotes', async t => {
  const psPrefix = '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command ';
  const cmdA = `${psPrefix}"Get-ChildItem -Path src/workers/diagnostics -Recurse -File | Where-Object { $_.Length -gt 1024 } | Select-Object FullName, Length | Sort-Object Length -Descending"`;
  const cmdB = `${psPrefix}"Get-ChildItem -Path src/workers/diagnostics -Recurse -File | Where-Object { $_.Length -gt 1024 } | Select-Object FullName, LastWriteTime | Sort-Object Name -Ascending"`;
  const ts = '2026-12-06T20:12:00.000Z';

  const sc = dashboard('A');
  sc.workerStates = [{
    workerName: worker.name,
    status: 'completed',
    threadId: 'local-thread-f3',
    lastMessage: 'Inspected diagnostics',
    turns: [{ turnIndex: 1, ts, completedAt: ts, durationMs: 1500, response: 'Inspected diagnostics' }],
    recentEvents: [
      { type: 'item.started', text: `Command started: ${cmdA}`, ts },
      { type: 'item.started', text: `Command started: ${cmdB}`, ts },
      { type: 'item.completed', text: `Command done: ${cmdB} (exit 1)`, ts },
      { type: 'item.completed', text: `Command done: ${cmdA} (exit 0)`, ts },
      { type: 'turn.completed', text: 'Turn completed', ts },
    ],
  }];

  const { frame } = await mount(t, async name => {
    assert.equal(name, 'app_get_dashboard_state');
    return snapshot(sc);
  });

  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="tester"]').click();
  await frame.locator('[data-toggle-worked]').click();

  const cards = frame.locator('#board-stream .step-card');
  assert.equal(await cards.count(), 2, 'two distinct wrapped commands must produce 2 distinct step cards');
  assert.equal(await frame.locator('#board-stream .step-card.is-fail').count(), 1, 'only exit-1 command should be is-fail');

  const label0 = (await cards.nth(0).locator('.step-label').textContent()).trim();
  const detail0 = (await cards.nth(0).locator('.step-detail').textContent()).trim();
  const label1 = (await cards.nth(1).locator('.step-label').textContent()).trim();
  const detail1 = (await cards.nth(1).locator('.step-detail').textContent()).trim();

  assert.notEqual(label0, label1, 'distinct long commands must render distinct step labels');
  assert.ok(!/powershell\.exe/i.test(label0) && !/powershell\.exe/i.test(label1), 'PowerShell wrapper must be stripped');
  assert.ok(label0.includes('Sort-Object Length -Descending'), 'first step must preserve tail of command A');
  assert.equal(detail0, 'exit 0');
  assert.ok(label1.includes('Sort-Object Name -Ascending'), 'second step must preserve tail of command B');
  assert.equal(detail1, 'exit 1');
  for (const lbl of [label0, label1]) {
    const body = lbl.replace(/^Ran\s+/, '');
    assert.equal(body.startsWith('"') || body.endsWith('"'), false, `step label must not have dangling quotes: ${lbl}`);
  }
});

test('stopping UI: topbar renders active/stopping status (not Ready) and disables follow-up composer', async t => {
  const ts = '2026-12-06T20:15:00.000Z';
  const sc = dashboard('A');
  sc.workerStates = [{
    workerName: worker.name,
    status: 'stopping',
    threadId: 'local-thread-stopping',
    currentActivity: 'Running: npm test',
    turns: [],
    recentEvents: [
      { type: 'turn.started', text: 'Turn started', ts },
      { type: 'item.started', text: 'Command started: npm test', ts },
    ],
  }];

  const { frame, calls } = await mount(t, async name => {
    assert.equal(name, 'app_get_dashboard_state');
    return snapshot(sc);
  });

  const badgeText = (await frame.locator('#home-run-badge-text').textContent()).trim();
  assert.notEqual(badgeText, 'Ready', 'stopping worker must NOT drop topbar badge back to Ready');
  assert.notEqual(badgeText, 'Done', 'stopping worker must NOT drop topbar badge to Done');
  assert.ok(/stopping|running/i.test(badgeText), `expected active/stopping topbar badge, got: ${badgeText}`);
  const badgeClasses = (await frame.locator('#home-run-badge').getAttribute('class')) || '';
  assert.ok(/\bis-(?:running|stopping)\b/.test(badgeClasses), `expected active badge class, got: ${badgeClasses}`);

  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="tester"]').click();

  const workedText = (await frame.locator('#board-stream [data-toggle-worked]').first().textContent()).trim();
  assert.ok(workedText.includes('Stopping'), `expected Stopping workedLabel, got: ${workedText}`);
  assert.ok(!workedText.includes('Pending'), `must not render Pending workedLabel while stopping: ${workedText}`);

  const input = frame.locator('#native-composer-input');
  const send = frame.locator('#native-composer-send');
  assert.equal(await input.isDisabled(), true, 'follow-up textarea must be disabled while stopping');
  assert.equal(await send.isDisabled(), true, 'follow-up send button must be disabled while stopping');
  assert.equal(await send.getAttribute('data-can-send'), '0', 'send button data-can-send must be 0 while stopping');
  assert.equal(calls.filter(c => c.name === 'codex_worker_send').length, 0);
});

test('Global View falls back to recentPlans[0] when selected plan is reclaimed, while scoped aux_pane stays locked', async t => {
  // Part 1: Global View (isGlobalView = true) falls back to fallbackPlan when selected plan is missing
  let reclaimedB = false;
  let allMissing = false;
  const { frame, calls } = await mountGlobalDetail(t, async (name, args) => {
    if (name === 'app_refresh_codex_status') {
      return snapshot({ codexStatus: { source: 'local_cache', account: { loggedIn: false } } });
    }
    assert.equal(name, 'app_get_dashboard_state');
    if (!args.planId) {
      return snapshot({ ...dashboard('A'), surface: 'global', activePlan: null, workerStates: [] });
    }
    if (allMissing) {
      return snapshot({
        surface: 'global',
        settings: { locale: 'en' },
        catalog: { groups: [], allModels: [] },
        requestedPlanMissing: true,
        activePlan: null,
        workerStates: [],
        recentPlans: [{ id: 'GHOST', swarmTitle: 'GHOST', workerCount: 1, completedCount: 0 }],
      });
    }
    if (reclaimedB && args.planId === 'B') {
      return snapshot({
        surface: 'global',
        settings: { locale: 'en' },
        catalog: { groups: [], allModels: [] },
        requestedPlanMissing: true,
        activePlan: null,
        workerStates: [],
        recentPlans: [{ id: 'A', swarmTitle: 'A', workerCount: 1, completedCount: 1 }],
      });
    }
    return snapshot({ ...dashboard(args.planId), surface: 'global' });
  });

  const picker = frame.locator('#global-plan-select');
  await picker.selectOption('B');
  await frame.getByText('Goal B', { exact: true }).waitFor();

  reclaimedB = true;
  await frame.locator('#btn-refresh').click();
  await frame.getByText('Goal A', { exact: true }).waitFor();
  assert.equal(await picker.inputValue(), 'A', 'Global View must switch picker to fallback plan A');

  const dashPlanIds = calls.filter(c => c.name === 'app_get_dashboard_state').map(c => c.arguments.planId);
  assert.equal(dashPlanIds.at(-1), 'A', 'Global View must reload fallback plan A after B is missing');

  // Loop guard: if fallback plan also returns requestedPlanMissing, stop without infinite recursion
  const beforeLoopGuardCount = calls.filter(c => c.name === 'app_get_dashboard_state').length;
  allMissing = true;
  await frame.locator('#btn-refresh').click();
  await frame.locator('#home-empty').waitFor({ state: 'visible' });
  await new Promise(r => setTimeout(r, 250));
  const afterLoopGuardDelta = calls.filter(c => c.name === 'app_get_dashboard_state').length - beforeLoopGuardCount;
  assert.ok(afterLoopGuardDelta <= 3, `Global View fallback must stop on missing fallback (got ${afterLoopGuardDelta} calls)`);

  // Part 2: Scoped aux_pane view (!isGlobalView) stays locked when requestedPlanMissing is true
  const scopedHost = await openApp({
    htmlPath,
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { planId: 'B', conversationId: 'conv-scoped' } },
    onTool: async name => {
      assert.equal(name, 'app_get_dashboard_state');
      return snapshot({
        settings: { locale: 'en' },
        catalog: { groups: [], allModels: [] },
        boundConversationId: 'conv-scoped',
        requestedPlanMissing: true,
        activePlan: null,
        workerStates: [],
        recentPlans: [{ id: 'A', swarmTitle: 'A', workerCount: 1, completedCount: 1 }],
      });
    },
  });
  t.after(async () => {
    await scopedHost.close();
    assert.deepEqual(scopedHost.errors, [], 'unhandled errors in scoped aux_pane browser');
  });

  await scopedHost.frame.locator('#home-empty').waitFor({ state: 'visible' });
  for (let i = 0; i < 40 && !scopedHost.calls.some(c => c.name === 'app_get_dashboard_state' && c.arguments.planId === 'B'); i++) {
    await new Promise(r => setTimeout(r, 25));
  }
  await new Promise(r => setTimeout(r, 250));
  const scopedDashCalls = scopedHost.calls.filter(c => c.name === 'app_get_dashboard_state');
  assert.ok(scopedDashCalls.some(c => c.arguments.planId === 'B'), 'scoped aux_pane must query its bound planId B');
  assert.equal(
    scopedDashCalls.some(c => c.arguments.planId === 'A'),
    false,
    'scoped aux_pane must NOT switch to fallback plan A when requestedPlanMissing is true',
  );
  assert.equal(await scopedHost.frame.getByText('Goal A', { exact: true }).count(), 0);
  assert.equal(await scopedHost.frame.locator('#global-picker-bar').isVisible(), false);
});
