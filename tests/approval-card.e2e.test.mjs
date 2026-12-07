import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openApp } from './helpers/browser-host.mjs';

const htmlPath = path.join(process.env.SWARM_E2E_UI_DIR || 'ui', 'approval-card.html');
const model = { slug: 'model-test', displayName: 'Test', supportedEfforts: ['low', 'high'] };
async function setup(t, options = {}) {
  const plan = {
    id: 'p-test', status: 'awaiting_approval', approvalMode: 'confirm', swarmTitle: 'Audit',
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
    workers: [{ name: 'tester', model: model.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run tests' }],
  };
  const app = await openApp({
    htmlPath, toolResult: { structuredContent: { plan } },
    onTool: async (name, args) => {
      assert.equal(args.planId, plan.id);
      if (name === 'app_get_dashboard_state') {
        const custom = await options.onDashboardState?.(args, plan);
        if (custom) return custom;
        return { structuredContent: {
          activePlan: plan, settings: { locale: options.getLocale ? options.getLocale() : (options.locale || 'en') },
          catalog: { allModels: [model], groups: [{ models: [model] }] },
        } };
      }
      if (name === 'app_get_plan_status') {
        return {
          structuredContent: {
            status: plan.status,
            ...(plan.updatedAt ? { updatedAt: plan.updatedAt } : {}),
            locale: options.getLocale ? options.getLocale() : (options.locale || 'en'),
          },
        };
      }
      if (name === 'codex_plan_update') {
        const response = await options.beforeUpdate?.(args);
        if (response) return response;
        plan.workers = args.workers;
      } else if (name === 'codex_plan_approve') {
        const response = await options.beforeDecision?.(args);
        if (response) return response;
        plan.status = { approve: 'launched', cancel: 'cancelled', revise: 'revision_requested' }[args.decision];
        plan.approvalNote = args.note || '';
        if (args.decision === 'revise') plan.revisionNote = args.note;
      } else throw new Error('unexpected tool: ' + name);
      return { structuredContent: { plan } };
    },
  });
  t.after(async () => {
    await app.close();
    assert.deepEqual(app.errors, [], 'page errors');
  });
  if (!options.skipWaitApprove) {
    await app.frame.locator('#btn-approve-launch').waitFor();
  }
  return { ...app, plan };
}
async function locked(frame) {
  await frame.locator('.inline-dialog.readonly').waitFor();
  await frame.locator('.inline-dialog.readonly.is-collapsed[data-collapsed="true"]').waitFor();
  const toggleRoster = frame.locator('#btn-toggle-roster');
  await toggleRoster.waitFor({ state: 'visible' });
  assert.equal(await toggleRoster.getAttribute('aria-expanded'), 'false', 'settled card must auto-collapse');
  assert.equal(
    await frame.evaluate(() => Boolean(document.getElementById('inline-roster-acc')?.inert)),
    true,
    'collapsed settled roster must be inert',
  );
  assert.equal(await frame.locator('[data-field]').count(), 5);
  assert.equal(await frame.locator('[data-field]:enabled, #btn-add, #btn-approve-launch, #btn-reject-toggle').count(), 0);
  await toggleRoster.evaluate(el => el.click());
  assert.equal(await toggleRoster.getAttribute('aria-expanded'), 'true', 'toggle expands settled roster');
  assert.equal(await frame.locator('.inline-dialog.is-collapsed').count(), 0);
  const toggle = frame.locator('[data-action="toggle-task"]');
  // The pointer sequence during a notification rerender is covered by the audit repro.
  await toggle.evaluate(el => el.click());
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'locked briefs remain inspectable');
}
async function wake(messages) {
  for (let i = 0; !messages.length && i < 100; i++) await delay(20);
  assert.equal(messages.length, 1, 'one wake message');
  return messages[0].content[0].text;
}

test('approve flushes the displayed roster before launch, locks edits, wakes once', async t => {
  const { frame, calls, messages, plan } = await setup(t);
  // v2.5.1 contract: inline approval card omits "+ Add Worker" (#btn-add) even while editable.
  assert.equal(await frame.locator('#btn-add').count(), 0);
  await frame.locator('[data-field=name]').fill('edited-tester');
  await frame.locator('#btn-approve-launch').click();
  await locked(frame);
  const writes = calls.filter(c => c.name.startsWith('codex_plan_'));
  assert.equal(writes[0].name, 'codex_plan_update');
  assert.equal(writes[0].arguments.workers[0].name, 'edited-tester');
  assert.deepEqual(writes.at(-1), { name: 'codex_plan_approve', arguments: {
    planId: plan.id, decision: 'approve', actor: 'user', launch: true,
  } });
  assert.equal(await frame.locator('[data-field=name]').inputValue(), 'edited-tester');
  assert.match(await wake(messages), /p-test/);
});

test('approval waits for the latest draft when an older autosave is in flight', { timeout: 12_000 }, async t => {
  const saveStarted = Promise.withResolvers();
  const finishSave = Promise.withResolvers();
  const { frame, calls } = await setup(t, {
    beforeUpdate: async args => {
      if (args.workers[0].name !== 'first-draft') return;
      saveStarted.resolve();
      await finishSave.promise;
    },
  });
  const name = frame.locator('[data-field=name]');
  try {
    await name.fill('first-draft');
    await saveStarted.promise;
    await name.fill('final-draft');
    await frame.locator('#btn-approve-launch').click();
    assert.equal(calls.some(call => call.name === 'codex_plan_approve'), false);
  } finally {
    finishSave.resolve();
  }
  await frame.locator('.inline-dialog.readonly').waitFor();
  assert.deepEqual(calls.filter(call => call.name.startsWith('codex_plan_')).map(call => [
    call.name, call.arguments.workers?.[0]?.name || call.arguments.decision,
  ]), [
    ['codex_plan_update', 'first-draft'],
    ['codex_plan_update', 'final-draft'],
    ['codex_plan_approve', 'approve'],
  ]);
  assert.equal(await name.inputValue(), 'final-draft');
});

test('blank rejection closes the plan without waking the coordinator', async t => {
  const { frame, calls, messages, plan } = await setup(t);
  await frame.locator('#btn-reject-toggle').click();
  await frame.locator('#reject-feedback-input').fill('   ');
  await frame.locator('#btn-reject-submit').click();
  await locked(frame);
  assert.deepEqual(calls.filter(c => c.name === 'codex_plan_approve').map(c => c.arguments), [
    { planId: plan.id, decision: 'cancel', actor: 'user', note: '' },
  ]);
  assert.match(await frame.locator('.card-footer').innerText(), /Rejected/);
  assert.deepEqual(messages, []);
});

test('Ctrl+Enter submits literal revision feedback, preserving it in the quote and wake message', async t => {
  const { frame, calls, messages, plan } = await setup(t, { locale: 'zh-CN' });
  const feedback = '保留 $& 与 <示例> 的原文';
  await frame.locator('#btn-reject-toggle').click();
  const input = frame.locator('#reject-feedback-input');
  await input.fill('  ' + feedback + '  ');
  await input.press('Control+Enter');
  await locked(frame);
  assert.deepEqual(calls.filter(c => c.name === 'codex_plan_approve').map(c => c.arguments), [
    { planId: plan.id, decision: 'revise', actor: 'user', note: feedback },
  ]);
  assert.ok((await frame.locator('.revision-quote-box').textContent()).includes(feedback));
  assert.ok((await wake(messages)).includes(feedback), 'wake message must contain literal feedback');
});

test('a completed but failed autosave is retried, never launches with stale edits', async t => {
  let failing = true;
  const { frame, calls, messages } = await setup(t, {
    beforeUpdate: () => failing ? { isError: true, content: [{ type: 'text', text: 'update failed' }] } : null,
  });
  await frame.locator('[data-field=name]').fill('not-saved');
  await frame.locator('#sync-note.error').waitFor();
  await frame.locator('#btn-approve-launch').click();
  // Either the stale launch locked the card (regression), or saving correctly blocked it.
  await frame.locator('.card-action-err, .inline-dialog.readonly').waitFor();
  assert.equal(calls.filter(c => c.name === 'codex_plan_approve').length, 0, 'stale roster must not launch');
  assert.deepEqual(messages, []);
  failing = false;
  await frame.locator('#btn-approve-launch').click();
  await locked(frame);
  assert.equal(await frame.locator('[data-field=name]').inputValue(), 'not-saved');
});

test('external settlement locks the card during editing without a local decision', async t => {
  const { frame, calls, messages, plan } = await setup(t);
  await frame.locator('#btn-reject-toggle').click();
  await frame.locator('#reject-feedback-input').fill('in progress');
  plan.status = 'approved'; // e.g. a separate hook or coordinator accepted the same plan
  await locked(frame);
  assert.ok(calls.some(c => c.name === 'app_get_plan_status'));
  assert.ok(!calls.some(c => c.name.startsWith('codex_plan_')));
  assert.deepEqual(messages, []);
});

test('a closed reject drawer cannot receive keyboard focus or submit a hidden decision', async t => {
  const { frame, calls } = await setup(t);
  const approve = frame.locator('#btn-approve-launch');
  await approve.focus();
  await approve.press('Tab');
  assert.equal(await frame.evaluate(() => !!document.activeElement?.closest('#reject-drawer-acc')), false);
  assert.ok(!calls.some(c => c.name === 'codex_plan_approve'));
});

test('a rejected revision request does not silently become a cancellation', async t => {
  const { frame, calls, messages } = await setup(t, {
    beforeDecision: args => args.decision === 'revise'
      ? { isError: true, content: [{ type: 'text', text: 'Invalid note: feedback is too long' }] } : null,
  });
  await frame.locator('#btn-reject-toggle').click();
  await frame.locator('#reject-feedback-input').fill('Please adjust this');
  await frame.locator('#btn-reject-submit').click();
  await frame.locator('.card-action-err, .inline-dialog.readonly').waitFor();
  assert.deepEqual(calls.filter(c => c.name === 'codex_plan_approve').map(c => c.arguments.decision), ['revise']);
  assert.deepEqual(messages, []);
});

for (const [format, error] of Object.entries({
  json: JSON.stringify([{ code: 'invalid_value', values: ['approve', 'cancel'], path: ['decision'] }]),
  compact: 'Invalid option: expected one of "approve"|"cancel" at decision',
})) test('obsolete decision enum (' + format + ') permits cancel with the original note', async t => {
  const { frame, calls, messages } = await setup(t, {
    beforeDecision: args => args.decision === 'revise' ? {
      isError: true, content: [{ type: 'text', text: 'Input validation error: Invalid arguments for tool codex_plan_approve: ' + error }],
    } : null,
  });
  await frame.locator('#btn-reject-toggle').click();
  await frame.locator('#reject-feedback-input').fill('Keep my feedback');
  await frame.locator('#btn-reject-submit').click();
  await locked(frame);
  assert.deepEqual(calls.filter(c => c.name === 'codex_plan_approve').map(c => [c.arguments.decision, c.arguments.note]),
    [['revise', 'Keep my feedback'], ['cancel', 'Keep my feedback']]);
  assert.match(await frame.locator('.revision-quote-box').textContent(), /Keep my feedback/);
  assert.match(await wake(messages), /Keep my feedback/);
});

test('P1-4: missing or mismatched pinned plan locks approval card and never acts on another plan', async t => {
  for (const [label, response] of [
    ['missing plan', {
      activePlan: null, requestedPlanMissing: true,
      settings: { locale: 'en' }, catalog: { allModels: [model], groups: [{ models: [model] }] },
    }],
    ['mismatched plan', {
      activePlan: {
        id: 'p-other', status: 'awaiting_approval', approvalMode: 'confirm', swarmTitle: 'Plan B',
        workers: [{ name: 'other', model: model.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Do not approve' }],
      },
      settings: { locale: 'en' }, catalog: { allModels: [model], groups: [{ models: [model] }] },
    }],
  ]) {
    await t.test(label, async st => {
      const { frame, calls, messages } = await setup(st, {
        skipWaitApprove: true,
        onDashboardState: () => ({ structuredContent: response }),
      });
      await frame.waitForFunction(() => {
        const text = document.body.innerText.trim();
        return text.length > 0 && !/^Loading/i.test(text);
      });
      assert.equal(await frame.locator('#btn-approve-launch, #btn-reject-toggle, #btn-reject-submit').count(), 0,
        label + ' must lock all approval actions');
      assert.equal(await frame.locator('[data-field]:enabled').count(), 0,
        label + ' must not leave editable roster fields');
      assert.deepEqual(calls.filter(c => c.name === 'codex_plan_approve'), []);
      assert.deepEqual(messages, []);
    });
  }
});

test('P2-3: dynamic host locale switch updates card labels without discarding unsaved draft edits', async t => {
  const hold = Promise.withResolvers();
  const { frame, notify } = await setup(t, {
    locale: 'en',
    beforeUpdate: async () => {
      await hold.promise;
      return null;
    },
  });
  try {
    const nameInput = frame.locator('[data-field=name]');
    await nameInput.fill('draft-keep');
    await notify('ui/notifications/host-context-changed', { locale: 'zh-CN' });
    await frame.waitForFunction(() => document.documentElement.lang === 'zh-CN');
    assert.equal(await frame.locator('[data-field=name]').inputValue(), 'draft-keep',
      'unsaved user edits must survive locale switch');
    assert.match(await frame.locator('#btn-approve-launch').textContent(), /同意|批准|启动|执行/);
  } finally {
    hold.resolve();
  }
});

test('P1-6: approval card detects remote roster updatedAt change via polling and reloads latest roster', async t => {
  const { frame, calls, plan } = await setup(t, { updatedAt: '2026-12-07T05:00:00.000Z' });
  assert.equal(await frame.locator('[data-field=name]').inputValue(), 'tester');
  const dashCountBefore = calls.filter(c => c.name === 'app_get_dashboard_state').length;

  // Simulate remote roster update while card is open and clean
  plan.updatedAt = '2026-12-07T05:01:00.000Z';
  plan.workers = [{ ...plan.workers[0], name: 'remote-updated-worker', task: 'Updated remote task' }];

  await frame.waitForFunction(
    () => document.querySelector('[data-field=name]')?.value === 'remote-updated-worker',
    undefined,
    { timeout: 6000 },
  );
  assert.ok(
    calls.filter(c => c.name === 'app_get_dashboard_state').length > dashCountBefore,
    'updatedAt change in app_get_plan_status must trigger a full dashboard reload',
  );
  assert.equal(await frame.locator('[data-field=name]').inputValue(), 'remote-updated-worker');
});

test('P1-6: expectedUpdatedAt mismatch (PLAN_REVISION_CONFLICT) blocks stale approval and reloads latest roster', async t => {
  let conflictOnce = true;
  const approveArgs = [];
  const { frame, messages, plan } = await setup(t, {
    updatedAt: '2026-12-07T05:00:00.000Z',
    beforeDecision: args => {
      approveArgs.push({ ...args });
      if (args.decision === 'approve' && conflictOnce) {
        conflictOnce = false;
        plan.updatedAt = '2026-12-07T05:02:00.000Z';
        plan.workers = [{ ...plan.workers[0], name: 'roster-v2', task: 'Fresh v2 task' }];
        return {
          isError: true,
          content: [{ type: 'text', text: 'PLAN_REVISION_CONFLICT: plan roster changed remotely before approval' }],
        };
      }
      return null;
    },
  });

  await frame.locator('#btn-approve-launch').click();
  await frame.waitForFunction(
    () => document.querySelector('[data-field=name]')?.value === 'roster-v2',
    undefined,
    { timeout: 5000 },
  );
  assert.equal(approveArgs.length, 1);
  assert.equal(approveArgs[0].expectedUpdatedAt, '2026-12-07T05:00:00.000Z');
  assert.equal(await frame.locator('.inline-dialog.readonly').count(), 0,
    'PLAN_REVISION_CONFLICT must keep approval card unlocked for re-review');
  assert.deepEqual(messages, [], 'conflicted approval must not wake coordinator');

  // Approving the refreshed v2 roster sends the updated expectedUpdatedAt and succeeds
  await frame.locator('#btn-approve-launch').click();
  await locked(frame);
  assert.equal(approveArgs.length, 2);
  assert.equal(approveArgs[1].expectedUpdatedAt, '2026-12-07T05:02:00.000Z');
  assert.equal(await frame.locator('[data-field=name]').inputValue(), 'roster-v2');
  assert.match(await wake(messages), /p-test/);
});

test('P1-6: first-load MCP error shows error UI with retry button instead of stuck spinner', async t => {
  let failFirst = true;
  const { frame } = await setup(t, {
    skipWaitApprove: true,
    onDashboardState: () => {
      if (failFirst) {
        failFirst = false;
        return { isError: true, content: [{ type: 'text', text: 'transient first-load error' }] };
      }
      return null;
    },
  });
  const retryBtn = frame.locator('#btn-card-retry');
  await retryBtn.waitFor({ state: 'visible' });
  await retryBtn.click();
  await frame.locator('#btn-approve-launch').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('[data-field=name]').inputValue(), 'tester');
});

test('approval card stays fully expanded before approval, auto-collapses after approval, and toggles cleanly (including 320px)', async t => {
  const { frame } = await setup(t, { locale: 'zh-CN' });
  // Before approval: fully expanded, no collapse toggle
  assert.equal(await frame.locator('#btn-toggle-roster').count(), 0);
  assert.equal(await frame.locator('.inline-dialog.is-collapsed').count(), 0);
  const expandedBox = await frame.locator('.inline-dialog').boundingBox();
  assert.ok(expandedBox && expandedBox.height > 200, `expected expanded height > 200px, got ${expandedBox?.height}`);

  // Approve -> auto-collapses into compact summary card
  await frame.locator('#btn-approve-launch').click();
  await frame.locator('.inline-dialog.readonly.is-collapsed[data-collapsed="true"]').waitFor();
  await delay(300);
  const collapsedBox = await frame.locator('.inline-dialog').boundingBox();
  assert.ok(
    collapsedBox && collapsedBox.height < expandedBox.height - 80,
    `collapsed height (${collapsedBox?.height}) should shrink substantially vs expanded (${expandedBox.height})`,
  );

  // Toggle expand -> inspect -> toggle collapse back
  const toggleBtn = frame.locator('#btn-toggle-roster');
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
  await toggleBtn.click();
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(await frame.locator('.inline-dialog.is-collapsed').count(), 0);
  await delay(300);
  const reopenedBox = await frame.locator('.inline-dialog').boundingBox();
  assert.ok(reopenedBox && reopenedBox.height > collapsedBox.height + 80);

  await toggleBtn.click();
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
  await frame.locator('.inline-dialog.readonly.is-collapsed[data-collapsed="true"]').waitFor();

  // Auto-approved card also starts collapsed on load with zero overflow at 320px
  const autoPlan = {
    id: 'p-auto-collapse',
    status: 'approved',
    approvalMode: 'auto',
    swarmTitle: 'Auto Approved Compact Card',
    workers: [
      { name: 'alpha', model: model.slug, reasoningEffort: 'high', workspace: 'share', task: 'Do task A' },
      { name: 'beta', model: model.slug, reasoningEffort: 'high', workspace: 'inherit', task: 'Do task B' },
    ],
  };
  const narrow = await openApp({
    htmlPath,
    locale: 'zh-CN',
    viewport: { width: 320, height: 700 },
    toolResult: { structuredContent: { plan: autoPlan } },
    onTool: async (name) => {
      if (name === 'app_get_plan_status') return { structuredContent: { status: autoPlan.status, locale: 'zh-CN' } };
      return {
        structuredContent: {
          activePlan: autoPlan,
          settings: { locale: 'zh-CN' },
          catalog: { allModels: [model], groups: [{ models: [model] }] },
        },
      };
    },
  });
  t.after(async () => {
    await narrow.close();
    assert.deepEqual(narrow.errors, []);
  });
  await narrow.frame.locator('.inline-dialog.readonly.is-collapsed[data-collapsed="true"]').waitFor();
  const overflow = await narrow.frame.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(overflow <= 1, `narrow collapsed card overflow=${overflow}`);
});
