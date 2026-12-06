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
  const { frame } = await mount(t, async (name, args) => {
    assert.equal(name, 'app_get_dashboard_state');
    if (args.planId === 'B') { requested.resolve(); await slow.promise; }
    const sc = dashboard(args.planId);
    if (args.planId === 'A') sc.activePlan.goal = 'New A';
    return snapshot(sc);
  }, { serverTools: {} });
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
  const { frame, calls } = await mount(t, async (name, args) => {
    if (name === 'app_refresh_codex_status') {
      return snapshot({ codexStatus: { source: 'local_cache', account: { loggedIn: false } } });
    }
    assert.equal(name, 'app_get_dashboard_state');
    return snapshot(dashboard(args.planId || 'A'));
  }, { serverTools: {} });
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
