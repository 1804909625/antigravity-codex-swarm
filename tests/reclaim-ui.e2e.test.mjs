import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { openApp } from './helpers/browser-host.mjs';

async function mount(t) {
  const sc = {
    settings: { locale: 'en' }, catalog: { groups: [], allModels: [] },
    activePlan: { id: 'protected', swarmTitle: 'Protected plan', status: 'launched', workers: [] },
    workerStates: [], recentPlans: [], reclaimStats: { dirtyWorktrees: 1, reclaimableWorktrees: 2 },
  };
  const host = await openApp({
    htmlPath: path.join(process.env.SWARM_E2E_UI_DIR || 'ui', 'app.html'),
    onTool: async name => {
      if (name === 'app_get_dashboard_state') return { structuredContent: sc };
      assert.equal(name, 'codex_reclaim_resources');
      return { structuredContent: { summary: { reclaimedWorktrees: 1 } } };
    },
  });
  t.after(async () => { await host.close(); assert.deepEqual(host.errors, []); });
  const { frame } = host;
  await frame.locator('#btn-open-settings').click();
  await frame.locator('#rc-btn-dirty', { hasText: 'Force Clean Unmerged (1)' }).waitFor();
  return { frame, reclaims: () => host.calls.filter(c => c.name === 'codex_reclaim_resources') };
}

test('cancelling force-clean revokes the hidden confirmation, including keyboard activation', async t => {
  const { frame, reclaims } = await mount(t);
  const first = frame.locator('#rc-btn-dirty');
  await first.click();
  await frame.locator('#rc-do-cancel').click();
  // Start at the last *visible* action; Tab used to enter its folded accordion.
  await first.focus();
  await first.press('Tab');
  const hiddenConfirm = await frame.evaluate(() => document.activeElement?.id === 'rc-do-dirty');
  if (hiddenConfirm) {
    await frame.locator(':focus').press('Enter');
    await frame.getByRole('status').filter({ hasText: 'Reclaimed:' }).waitFor(); // receipt of host response
  }
  assert.deepEqual(reclaims(), [], 'keyboard input after cancellation must never force-delete worktrees');
  assert.equal(hiddenConfirm, false);
});

for (const [kind, expectedArgs] of [
  ['safe', { forceAllFinished: true, forceDirtyWorktrees: false, protectPlanId: 'protected' }],
  ['dirty', { dirtyWorktreesOnly: true, forceDirtyWorktrees: true, protectPlanId: 'protected' }],
]) {
  test('reclaim ' + kind + ' requires a second action and sends its explicit dirty policy', async t => {
    const { frame, reclaims } = await mount(t);
    await frame.locator('#rc-btn-' + kind).click();
    await frame.locator('#rc-do-' + kind).waitFor();
    assert.deepEqual(reclaims(), []);
    await frame.locator('#rc-do-' + kind).click();
    await frame.getByRole('status').filter({ hasText: 'Reclaimed:' }).waitFor();
    assert.deepEqual(reclaims().map(c => c.arguments), [expectedArgs]);
    if (kind === 'dirty') {
      assert.notEqual(reclaims()[0].arguments.forceAllFinished, true,
        'dirty-worktree-only force clean must not set forceAllFinished: true');
    }
  });
}
