import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openApp, openSidecarApp } from './helpers/browser-host.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(process.env.SWARM_E2E_UI_DIR || 'ui');
const appHtmlPath = path.join(uiDir, 'app.html');
const cardHtmlPath = path.join(uiDir, 'approval-card.html');
const root = path.resolve(process.env.SWARM_E2E_ROOT || path.join(here, '..'));

const snapshot = structuredContent => ({ structuredContent });

const modelsCatalog = {
  allModels: [
    { slug: 'gpt-a', displayName: 'GPT A', supportedEfforts: ['low', 'medium', 'high'] },
    { slug: 'gpt-b', displayName: 'GPT B', supportedEfforts: ['low', 'medium', 'high'] },
  ],
  groups: [{
    title: 'Primary',
    hidden: false,
    models: [
      { slug: 'gpt-a', displayName: 'GPT A', supportedEfforts: ['low', 'medium', 'high'] },
      { slug: 'gpt-b', displayName: 'GPT B', supportedEfforts: ['low', 'medium', 'high'] },
    ],
  }],
};

const realisticQuotaStatus = {
  source: 'live',
  refreshing: false,
  liveError: null,
  account: { loggedIn: true, email: 'ops@codex.local', planType: 'pro' },
  quota: {
    windows: [
      { kind: '5h', windowMinutes: 300, usedPercent: 25, remainingPercent: 75, resetsAt: '2026-12-07T09:00:00.000Z' },
      { kind: '7d', windowMinutes: 10080, usedPercent: 40, remainingPercent: 60, resetsAt: '2026-12-12T04:00:00.000Z' },
    ],
    extraLimits: [],
  },
  device: { modelsCacheExists: true, diskFreeBytes: 64 * 1024 ** 3 },
  alerts: [],
};

test('v2.6.1 A1 Sidecar Chrome: 0-click auto-bind via window.sidecar, theme-change sync & MCP cold-open lastActive highlight', async t => {
  const plan = {
    id: 'plan-sidecar-1',
    conversationId: 'conv-sidecar-zero',
    swarmTitle: 'Zero Click Workbench',
    goal: 'Automatically bind sidecar conversation',
    cwd: 'C:\\repo\\sidecar',
    status: 'launched',
    workers: [{ name: 'builder', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'branch', task: 'Build sidecar' }],
  };
  const workerStates = [{
    workerName: 'builder',
    status: 'completed',
    threadId: 'thr-sc-1',
    lastMessage: 'Sidecar ready',
    turns: [{ turnIndex: 1, response: 'Sidecar ready' }],
    recentEvents: [{ type: 'turn.completed', text: 'Turn completed' }],
  }];

  const sidecarHost = await openSidecarApp({
    htmlPath: appHtmlPath,
    conversationId: 'conv-sidecar-zero',
    theme: 'dark',
    onTool: async (name, args) => {
      assert.equal(name, 'app_get_dashboard_state');
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: args.conversationId || 'conv-sidecar-zero',
        unboundSession: false,
        settings: { locale: 'zh-CN' },
        effectiveSettings: { locale: 'zh-CN' },
        globalSettings: { locale: 'zh-CN' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        codexStatus: realisticQuotaStatus,
        conversationPlans: [{
          id: plan.id, conversationId: plan.conversationId, swarmTitle: plan.swarmTitle,
          status: 'launched', executed: true, resumableCount: 1, hasResumableThread: true, memoryState: 'resumable',
          workerCount: 1, completedCount: 1, runningCount: 0,
        }],
        recentPlans: [{
          id: plan.id, conversationId: plan.conversationId, swarmTitle: plan.swarmTitle,
          status: 'launched', executed: true, resumableCount: 1, hasResumableThread: true, memoryState: 'resumable',
          workerCount: 1, completedCount: 1, runningCount: 0,
        }],
        activePlan: plan,
        workerStates,
      });
    },
  });
  t.after(async () => {
    await sidecarHost.close();
    assert.deepEqual(sidecarHost.errors, [], 'zero pageerrors in Sidecar mode');
  });

  // Zero-click auto-bind: immediately renders workbench without showing #aux-unbound-card!
  await sidecarHost.page.getByText('Automatically bind sidecar conversation', { exact: true }).waitFor();
  assert.equal(await sidecarHost.page.locator('#aux-unbound-card').isVisible(), false);
  assert.equal(await sidecarHost.page.locator('#home-board').isVisible(), true);
  assert.equal(await sidecarHost.page.locator('#global-console').count(), 0);
  const firstCall = sidecarHost.calls.find(c => c.name === 'app_get_dashboard_state');
  assert.equal(firstCall?.arguments?.surface, 'aux_pane');
  assert.equal(firstCall?.arguments?.conversationId, 'conv-sidecar-zero');

  // Sidecar theme-change switches dark -> light cleanly
  await sidecarHost.emitThemeChange('light');
  await sidecarHost.page.waitForFunction(() => document.body.dataset.theme === 'light');
  await sidecarHost.emitThemeChange('dark');
  await sidecarHost.page.waitForFunction(() => document.body.dataset.theme === 'dark');

  // MCP cold-open unbound mode highlights lastActiveConversationId first without auto-binding
  const coldHost = await openApp({
    htmlPath: appHtmlPath,
    locale: 'zh-CN',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    onTool: async name => {
      assert.equal(name, 'app_get_dashboard_state');
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: null,
        unboundSession: true,
        lastActiveConversationId: 'conv-recent-top',
        settings: { locale: 'zh-CN' },
        effectiveSettings: { locale: 'zh-CN' },
        globalSettings: { locale: 'zh-CN' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        activePlan: null,
        workerStates: [],
        recentPlans: [],
        conversationPlans: [],
        availableSessions: [
          { conversationId: 'conv-older', planCount: 1, latestTitle: 'Older Session', updatedAt: '2026-12-07T01:00:00.000Z' },
          { conversationId: 'conv-recent-top', planCount: 2, latestTitle: 'Active Session', updatedAt: '2026-12-07T02:00:00.000Z' },
        ],
      });
    },
  });
  t.after(async () => {
    await coldHost.close();
    assert.deepEqual(coldHost.errors, []);
  });

  await coldHost.frame.locator('#aux-unbound-card').waitFor({ state: 'visible' });
  const firstSessionBtn = coldHost.frame.locator('button[data-bind-session]').first();
  assert.equal(await firstSessionBtn.getAttribute('data-bind-session'), 'conv-recent-top',
    'lastActiveConversationId must be highlighted first in MCP cold-open session picker');
  const cardText = await coldHost.frame.locator('#aux-unbound-card').textContent();
  assert.match(cardText, /最近活跃|Most recent/i);
});

test('v2.6.1 A2 UI: #conv-plan-select excludes unlaunched 0/N drafts, trims noisy 可续聊 clutter & shows quiet 已归档 badge', async t => {
  const convPlans = [
    {
      id: 'draft-dead', conversationId: 'conv-a2', swarmTitle: 'Cancelled Draft',
      status: 'cancelled', executed: false, resumableCount: 0, hasResumableThread: false, memoryState: 'draft',
      workerCount: 2, completedCount: 0, runningCount: 0, createdAt: '2026-12-07T03:00:00.000Z',
    },
    {
      id: 'turn-2-resumable', conversationId: 'conv-a2', swarmTitle: 'Resumable Turn',
      status: 'launched', executed: true, resumableCount: 1, hasResumableThread: true, memoryState: 'resumable',
      workerCount: 1, completedCount: 1, runningCount: 0, createdAt: '2026-12-07T02:00:00.000Z',
    },
    {
      id: 'turn-1-archived', conversationId: 'conv-a2', swarmTitle: 'Archived Turn',
      status: 'launched', executed: true, resumableCount: 0, hasResumableThread: false, memoryState: 'archived',
      workerCount: 1, completedCount: 1, runningCount: 0, createdAt: '2026-12-07T01:00:00.000Z',
    },
  ];
  let selectedPlanId = 'turn-2-resumable';
  const host = await openApp({
    htmlPath: appHtmlPath,
    locale: 'zh-CN',
    toolResult: { structuredContent: { conversationId: 'conv-a2', planId: 'turn-2-resumable' } },
    onTool: async (_name, args) => {
      if (args?.planId) selectedPlanId = args.planId;
      const isArchived = selectedPlanId === 'turn-1-archived';
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-a2',
        unboundSession: false,
        settings: { locale: 'zh-CN' },
        effectiveSettings: { locale: 'zh-CN' },
        globalSettings: { locale: 'zh-CN' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        conversationPlans: convPlans,
        recentPlans: convPlans,
        activePlan: {
          id: selectedPlanId,
          conversationId: 'conv-a2',
          swarmTitle: isArchived ? 'Archived Turn' : 'Resumable Turn',
          goal: isArchived ? 'Archived turn' : 'Active turn',
          status: 'launched',
          workers: [{ name: 'dev', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }],
        },
        workerStates: [
          isArchived
            ? { workerName: 'dev', status: 'completed', threadId: 't1', sessionReclaimedAt: '2026-12-07T02:30:00.000Z', turns: [{ turnIndex: 1, response: 'old' }], recentEvents: [] }
            : { workerName: 'dev', status: 'completed', threadId: 't2', turns: [{ turnIndex: 1, response: 'ok' }], recentEvents: [] },
        ],
      });
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, []);
  });

  const { frame } = host;
  await frame.locator('#conv-plan-bar').waitFor({ state: 'visible' });
  const optionValues = await frame.locator('#conv-plan-select option').evaluateAll(opts => opts.map(o => o.value));
  assert.deepEqual(optionValues, ['turn-2-resumable', 'turn-1-archived'],
    'unlaunched 0/N draft must be excluded from #conv-plan-select');
  assert.match(await frame.locator('#lbl-conv-plan-picker').textContent(), /历史 · 共 2 轮/);

  const optResumable = await frame.locator('#conv-plan-select option[value="turn-2-resumable"]').textContent();
  const optArchived = await frame.locator('#conv-plan-select option[value="turn-1-archived"]').textContent();
  assert.doesNotMatch(optResumable, /可续聊/, 'fully resumable completed option must stay concise without redundant suffix');
  assert.match(optArchived, /已归档/);
  // Latest fully-resumable turn hides the badge instead of flashing a bright green pill
  assert.equal(await frame.locator('#conv-turn-badge').isVisible(), false);

  // Switching to the archived older turn surfaces the quiet neutral 已归档 badge + historical cue
  await frame.locator('#conv-plan-select').selectOption('turn-1-archived');
  await frame.locator('#conv-turn-badge.is-archived').waitFor({ state: 'visible' });
  assert.equal((await frame.locator('#conv-turn-badge').textContent()).trim(), '已归档');
  assert.equal(await frame.locator('#conv-plan-bar').getAttribute('data-historical'), '1');
});

test('v2.6.1 UI P1-1 & P1-2 (approval-card): late autosave after Reject stays locked; failed revision sendMessage shows Retry Notify', async t => {
  const model = { slug: 'model-test', displayName: 'Test', supportedEfforts: ['low', 'high'] };

  // P1-1: Late autosave after Reject must NOT reopen awaiting_approval
  const updateEntered = Promise.withResolvers();
  const updateRelease = Promise.withResolvers();
  const plan1 = {
    id: 'p-p1-1', status: 'awaiting_approval', approvalMode: 'confirm', swarmTitle: 'Late Save Guard',
    updatedAt: '2026-12-07T05:00:00.000Z',
    workers: [{ name: 'tester', model: model.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run tests' }],
  };
  const card1 = await openApp({
    htmlPath: cardHtmlPath,
    locale: 'en',
    toolResult: { structuredContent: { plan: plan1 } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        return snapshot({ activePlan: plan1, settings: { locale: 'en' }, catalog: { allModels: [model], groups: [{ models: [model] }] } });
      }
      if (name === 'app_get_plan_status') {
        return snapshot({ status: plan1.status, updatedAt: plan1.updatedAt, locale: 'en' });
      }
      if (name === 'codex_plan_update') {
        const stalePlanCopy = structuredClone({ ...plan1, status: 'awaiting_approval', workers: args.workers });
        updateEntered.resolve();
        await updateRelease.promise;
        return snapshot({ plan: stalePlanCopy });
      }
      if (name === 'codex_plan_approve') {
        plan1.status = 'cancelled';
        plan1.approvalNote = args.note || '';
        return snapshot({ plan: structuredClone(plan1) });
      }
      throw new Error('Unexpected tool: ' + name);
    },
  });
  t.after(async () => {
    updateRelease.resolve();
    await card1.close();
    assert.deepEqual(card1.errors, []);
  });

  await card1.frame.locator('#btn-approve-launch').waitFor();
  await card1.frame.locator('[data-field=name]').fill('edited-before-reject');
  await updateEntered.promise;

  // Reject while codex_plan_update is still in-flight
  await card1.frame.locator('#btn-reject-toggle').click();
  await card1.frame.locator('#btn-reject-submit').click();
  await card1.frame.locator('.inline-dialog.readonly').waitFor();

  // Now release the late autosave carrying stale status: 'awaiting_approval'
  updateRelease.resolve();
  await new Promise(r => setTimeout(r, 200));

  assert.equal(await card1.frame.locator('.inline-dialog.readonly').count(), 1,
    'late autosave must NEVER reopen a cancelled approval card');
  assert.equal(await card1.frame.locator('#btn-approve-launch').count(), 0);

  // P1-2: Failed revision sendMessage shows Retry Notify without claiming sent, and retries ONLY notifyHost
  let failMessageOnce = true;
  let messageAttempts = 0;
  const plan2 = {
    id: 'p-p1-2', status: 'awaiting_approval', approvalMode: 'confirm', swarmTitle: 'Retry Notify',
    updatedAt: '2026-12-07T05:00:00.000Z',
    workers: [{ name: 'tester', model: model.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run tests' }],
  };
  const card2 = await openApp({
    htmlPath: cardHtmlPath,
    locale: 'en',
    toolResult: { structuredContent: { plan: plan2 } },
    onRequest: async (method) => {
      if (method === 'ui/message') {
        messageAttempts += 1;
        if (failMessageOnce) {
          failMessageOnce = false;
          throw new Error('host message channel busy');
        }
        return undefined; // let default handler record message & succeed
      }
      return undefined;
    },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        return snapshot({ activePlan: plan2, settings: { locale: 'en' }, catalog: { allModels: [model], groups: [{ models: [model] }] } });
      }
      if (name === 'app_get_plan_status') {
        return snapshot({ status: plan2.status, updatedAt: plan2.updatedAt, locale: 'en' });
      }
      if (name === 'codex_plan_approve') {
        plan2.status = 'revision_requested';
        plan2.approvalNote = args.note || '';
        plan2.revisionNote = args.note || '';
        return snapshot({ plan: structuredClone(plan2) });
      }
      return snapshot({ plan: plan2 });
    },
  });
  t.after(async () => {
    await card2.close();
    assert.deepEqual(card2.errors, []);
  });

  await card2.frame.locator('#btn-reject-toggle').click();
  await card2.frame.locator('#reject-feedback-input').fill('Use read-only sandbox');
  await card2.frame.locator('#btn-reject-submit').click();
  await card2.frame.locator('.inline-dialog.readonly').waitFor();

  const retryBtn = card2.frame.locator('#btn-retry-notify, .btn-retry-notify').first();
  await retryBtn.waitFor({ state: 'visible' });
  const footerBefore = await card2.frame.locator('.card-footer').innerText();
  assert.doesNotMatch(footerBefore, /Sent to coordinator|已送达主对话/i,
    'failed sendMessage must NOT falsely claim sent to coordinator');
  assert.equal(card2.calls.filter(c => c.name === 'codex_plan_approve').length, 1);

  await retryBtn.click();
  await card2.frame.locator('.card-footer').filter({ hasText: /Sent to coordinator|已送达主对话/i }).waitFor({ state: 'visible' });
  assert.equal(await retryBtn.isVisible(), false, 'Retry Notify button must disappear after successful resend');
  assert.equal(card2.calls.filter(c => c.name === 'codex_plan_approve').length, 1,
    'Retry Notify must NOT re-call codex_plan_approve');
  assert.equal(messageAttempts, 2, 'Retry Notify must retry ui/message');
  assert.equal(card2.messages.length, 1);
  assert.match(card2.messages[0].content[0].text, /Use read-only sandbox/);
});

test('v2.7 UI: aux_pane Stop All requires two-step inline confirmation before calling codex_worker_stop', async t => {
  let running = true;
  const host = await openSidecarApp({
    htmlPath: appHtmlPath,
    conversationId: 'conv-stop-all',
    onTool: async name => {
      if (name === 'codex_worker_stop') {
        running = false;
        return snapshot({ stopped: [{ workerName: 'w1', wasRunning: true }, { workerName: 'w2', wasRunning: true }] });
      }
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-stop-all',
        unboundSession: false,
        settings: { locale: 'zh-CN' },
        effectiveSettings: { locale: 'zh-CN' },
        globalSettings: { locale: 'zh-CN' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        codexStatus: realisticQuotaStatus,
        conversationPlans: [],
        recentPlans: [],
        activePlan: {
          id: 'plan-aux-stop',
          conversationId: 'conv-stop-all',
          swarmTitle: 'Long Running Build',
          goal: 'Build all packages',
          status: 'launched',
          workers: [
            { name: 'w1', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Compile' },
            { name: 'w2', role: 'verifier', model: 'gpt-b', reasoningEffort: 'high', workspace: 'inherit', task: 'Test' },
          ],
        },
        workerStates: [
          { workerName: 'w1', status: running ? 'running' : 'cancelled', currentActivity: 'Compiling' },
          { workerName: 'w2', status: running ? 'running' : 'cancelled', currentActivity: 'Testing' },
        ],
      });
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, []);
  });

  const { page, calls } = host;
  const stopAllArm = page.locator('#btn-stop-all-arm');
  assert.equal(await stopAllArm.count(), 1, '#btn-stop-all-arm must exist in Detail Header');
  await stopAllArm.waitFor({ state: 'visible' });

  // First click arms inline confirmation, NEVER calls codex_worker_stop!
  await stopAllArm.click();
  await page.locator('#btn-stop-all-yes').waitFor({ state: 'visible' });
  assert.equal(calls.filter(c => c.name === 'codex_worker_stop').length, 0,
    'single click on Stop All must NOT immediately call codex_worker_stop');

  // Cancel disarms without calling stop
  await page.locator('#btn-stop-all-no').click();
  await stopAllArm.waitFor({ state: 'visible' });
  assert.equal(calls.filter(c => c.name === 'codex_worker_stop').length, 0);

  // Re-arm and confirm -> calls codex_worker_stop once
  await stopAllArm.click();
  await page.locator('#btn-stop-all-yes').click();
  await page.locator('#btn-stop-all-yes').waitFor({ state: 'detached' });
  assert.equal(calls.filter(c => c.name === 'codex_worker_stop').length, 1,
    'confirming Stop All must send exactly 1 codex_worker_stop call');
  assert.deepEqual(
    calls.filter(c => c.name === 'codex_worker_stop').map(c => c.arguments),
    [{ planId: 'plan-aux-stop' }],
  );
});

test('v2.6.1 UI P2/P3: unified status badges, multi-turn Turn 1 green / Turn 2 failed, stopping avatar & disabled buttons, missing plan empty state, Settings reset confirm', async t => {
  // 1. Unit check bee-avatars normalizeAvatarStatus('stopping') === 'stopping'
  const avatarsMod = await import(pathToFileURL(path.join(root, 'ui-src', 'bee-avatars.js')).href);
  assert.equal(avatarsMod.normalizeAvatarStatus('stopping'), 'stopping',
    "normalizeAvatarStatus('stopping') must stay 'stopping' (distinct from 'pending' and 'running')");

  // 2. All-pending, all-interrupted, and failed plans must NEVER show green Ready or green ✓
  for (const [label, status, extraCounts] of [
    ['all-pending', 'pending', { completedCount: 0, runningCount: 0, failedCount: 0 }],
    ['all-interrupted', 'cancelled', { completedCount: 0, runningCount: 0, failedCount: 0 }],
    ['failed', 'failed', { completedCount: 0, runningCount: 0, failedCount: 1 }],
  ]) {
    await t.test(`plan badge consistency: ${label}`, async st => {
      const host = await openApp({
        htmlPath: appHtmlPath,
        locale: 'en',
        toolResult: { structuredContent: { conversationId: 'conv-state', planId: 'p-' + label } },
        onTool: async () => snapshot({
          surface: 'aux_pane',
          boundConversationId: 'conv-state',
          unboundSession: false,
          settings: { locale: 'en' },
          effectiveSettings: { locale: 'en' },
          globalSettings: { locale: 'en' },
          overrideActive: false,
          overriddenKeys: [],
          catalog: modelsCatalog,
          conversationPlans: [
            {
              id: 'p-' + label, conversationId: 'conv-state', swarmTitle: 'State ' + label,
              status: 'launched', executed: true, workerCount: 1, ...extraCounts,
            },
            {
              id: 'p-older-sibling', conversationId: 'conv-state', swarmTitle: 'Older Done',
              status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0, failedCount: 0,
            },
          ],
          recentPlans: [
            {
              id: 'p-' + label, conversationId: 'conv-state', swarmTitle: 'State ' + label,
              status: 'launched', executed: true, workerCount: 1, ...extraCounts,
            },
            {
              id: 'p-older-sibling', conversationId: 'conv-state', swarmTitle: 'Older Done',
              status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0, failedCount: 0,
            },
          ],
          activePlan: {
            id: 'p-' + label, conversationId: 'conv-state', swarmTitle: 'State ' + label, goal: 'Goal ' + label,
            status: 'launched', workers: [{ name: 'w', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }],
          },
          workerStates: [{
            workerName: 'w', status, error: status === 'failed' ? 'Boom' : '',
            turns: [], recentEvents: [],
          }],
        }),
      });
      st.after(async () => { await host.close(); assert.deepEqual(host.errors, []); });
      await host.frame.getByText('Goal ' + label, { exact: true }).waitFor();
      const badgeText = (await host.frame.locator('#home-run-badge-text').textContent()).trim();
      const badgeClass = (await host.frame.locator('#home-run-badge').getAttribute('class')) || '';
      assert.notEqual(badgeText, 'Ready', `${label} plan must NEVER show green Ready`);
      assert.notEqual(badgeText, 'Done', `${label} plan must NEVER show Done`);
      assert.equal(/\bis-done\b/.test(badgeClass), false, `${label} plan must NEVER carry green is-done class`);
      const optText = await host.frame.locator(`#conv-plan-select option[value="p-${label}"]`).textContent();
      assert.equal(optText.includes('✓'), false, `${label} picker option must NEVER show green ✓: ${optText}`);
    });
  }

  // 3. Multi-turn worker: Turn 1 completed stays green/completed when Turn 2 failed
  const multiHost = await openApp({
    htmlPath: appHtmlPath,
    locale: 'en',
    toolResult: { structuredContent: { conversationId: 'conv-mt', planId: 'p-mt' } },
    onTool: async () => snapshot({
      surface: 'aux_pane',
      boundConversationId: 'conv-mt',
      unboundSession: false,
      settings: { locale: 'en' },
      effectiveSettings: { locale: 'en' },
      globalSettings: { locale: 'en' },
      overrideActive: false,
      overriddenKeys: [],
      catalog: modelsCatalog,
      codexStatus: realisticQuotaStatus,
      conversationPlans: [{
        id: 'p-mt', conversationId: 'conv-mt', swarmTitle: 'Multi Turn', goal: 'Multi turn test',
        status: 'launched', executed: true, workerCount: 1, completedCount: 0, runningCount: 0, failedCount: 1,
      }],
      recentPlans: [{
        id: 'p-mt', conversationId: 'conv-mt', swarmTitle: 'Multi Turn', goal: 'Multi turn test',
        status: 'launched', executed: true, workerCount: 1, completedCount: 0, runningCount: 0, failedCount: 1,
      }],
      activePlan: {
        id: 'p-mt', conversationId: 'conv-mt', swarmTitle: 'Multi Turn', goal: 'Multi turn test',
        status: 'launched', workers: [{ name: 'dev', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Initial task' }],
      },
      workerStates: [{
        workerName: 'dev',
        status: 'failed',
        threadId: 'thr-mt',
        error: 'Turn 2 exploded',
        turns: [
          { turnIndex: 1, ts: '2026-12-07T01:00:00.000Z', completedAt: '2026-12-07T01:00:05.000Z', durationMs: 5000, status: 'completed', response: 'Turn 1 succeeded cleanly' },
          { turnIndex: 2, ts: '2026-12-07T01:01:00.000Z', completedAt: '2026-12-07T01:01:02.000Z', durationMs: 2000, status: 'failed', resumed: true, prompt: 'Follow up', error: 'Turn 2 exploded' },
        ],
        recentEvents: [
          { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T01:00:00.000Z' },
          { type: 'turn.completed', text: 'Turn completed', ts: '2026-12-07T01:00:05.000Z' },
          { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T01:01:00.000Z' },
          { type: 'turn.failed', text: 'Turn failed: Turn 2 exploded', ts: '2026-12-07T01:01:02.000Z' },
        ],
      }],
    }),
  });
  t.after(async () => { await multiHost.close(); assert.deepEqual(multiHost.errors, []); });

  await multiHost.frame.getByText('Multi turn test', { exact: true }).waitFor();
  await multiHost.frame.locator('[data-subview="feed"]').click();
  await multiHost.frame.locator('#board-stream .md-body', { hasText: 'Turn 1 succeeded cleanly' }).waitFor();

  const turns = multiHost.frame.locator('#board-stream .native-turn');
  assert.equal(await turns.count(), 2, 'aggregate feed must render both Turn 1 and Turn 2');
  assert.equal(await turns.nth(0).getAttribute('data-turn-status'), 'completed',
    'Turn 1 completed must stay green/completed when Turn 2 fails');
  assert.equal(await turns.nth(1).getAttribute('data-turn-status'), 'failed',
    'Turn 2 must show failed status');
  const jumpBtn = multiHost.frame.locator('#btn-all-jump-worker');
  await jumpBtn.waitFor({ state: 'visible' });
  assert.match(await jumpBtn.textContent(), /Inspect failed @dev|查看异常子代理 @dev/i);

  // 4. Pinned missing plan with 0 alternates shows reclaimed message (NOT first-time guide)
  const missingHost = await openApp({
    htmlPath: appHtmlPath,
    locale: 'zh-CN',
    toolResult: { structuredContent: { conversationId: 'conv-gone', planId: 'plan-reclaimed-99' } },
    onTool: async () => snapshot({
      surface: 'aux_pane',
      boundConversationId: 'conv-gone',
      unboundSession: false,
      requestedPlanMissing: true,
      settings: { locale: 'zh-CN' },
      effectiveSettings: { locale: 'zh-CN' },
      globalSettings: { locale: 'zh-CN' },
      overrideActive: false,
      overriddenKeys: [],
      catalog: modelsCatalog,
      activePlan: null,
      workerStates: [],
      conversationPlans: [],
      recentPlans: [],
    }),
  });
  t.after(async () => { await missingHost.close(); assert.deepEqual(missingHost.errors, []); });

  await missingHost.frame.locator('#home-empty').waitFor({ state: 'visible' });
  const emptyText = await missingHost.frame.locator('#home-empty').innerText();
  assert.match(emptyText, /回收|不存在|removed|reclaimed/i,
    `requestedPlanMissing with 0 alternates must show reclaimed message, got: ${emptyText}`);
  assert.equal(await missingHost.frame.locator('#btn-empty-switch-latest').isVisible().catch(() => false), false);

  // 5. Stopping worker disables Stop buttons across Detail Header, Worker Cards, and Feed
  const stopHost = await openApp({
    htmlPath: appHtmlPath,
    locale: 'en',
    toolResult: { structuredContent: { conversationId: 'conv-stopping', planId: 'p-stopping' } },
    onTool: async () => snapshot({
      surface: 'aux_pane',
      boundConversationId: 'conv-stopping',
      unboundSession: false,
      settings: { locale: 'en' },
      effectiveSettings: { locale: 'en' },
      globalSettings: { locale: 'en' },
      overrideActive: false,
      overriddenKeys: [],
      catalog: modelsCatalog,
      conversationPlans: [{ id: 'p-stopping', conversationId: 'conv-stopping', swarmTitle: 'Stopping', status: 'launched', executed: true, workerCount: 1, completedCount: 0, runningCount: 1, stoppingCount: 1 }],
      recentPlans: [{ id: 'p-stopping', conversationId: 'conv-stopping', swarmTitle: 'Stopping', status: 'launched', executed: true, workerCount: 1, completedCount: 0, runningCount: 1, stoppingCount: 1 }],
      activePlan: {
        id: 'p-stopping', conversationId: 'conv-stopping', swarmTitle: 'Stopping', goal: 'Stopping buttons check',
        status: 'launched', workers: [{ name: 'w', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }],
      },
      workerStates: [{ workerName: 'w', status: 'stopping', turns: [], recentEvents: [{ type: 'turn.started', text: 'Turn started', ts: '2026-12-07T01:00:00.000Z' }] }],
    }),
  });
  t.after(async () => { await stopHost.close(); assert.deepEqual(stopHost.errors, []); });

  await stopHost.frame.getByText('Stopping buttons check', { exact: true }).waitFor();
  const headerStop = stopHost.frame.locator('#btn-stop-all-arm');
  assert.equal(await headerStop.count(), 1, 'Detail Header #btn-stop-all-arm must exist while stopping');
  await headerStop.waitFor({ state: 'visible' });
  assert.equal(await headerStop.isDisabled(), true, 'Detail Header #btn-stop-all-arm must be disabled while stopping');

  await stopHost.frame.locator('[data-subview="workers"]').click();
  const workerStopBtns = stopHost.frame.locator('#pane-members button[data-stop-worker]');
  const workerStopCount = await workerStopBtns.count();
  assert.ok(workerStopCount > 0, 'Worker card stop button must exist while stopping');
  for (let i = 0; i < workerStopCount; i++) {
    await workerStopBtns.nth(i).waitFor({ state: 'visible' });
    assert.equal(await workerStopBtns.nth(i).isDisabled(), true, 'Worker card stop button must be disabled while stopping');
  }

  await stopHost.frame.locator('[data-subview="feed"]').click();
  await stopHost.frame.locator('[data-bf="w"]').click();
  const feedStopBtn = stopHost.frame.locator('#btn-single-stop-arm');
  assert.equal(await feedStopBtn.count(), 1, 'Feed #btn-single-stop-arm must exist while stopping');
  await feedStopBtn.waitFor({ state: 'visible' });
  assert.equal(await feedStopBtn.isDisabled(), true, 'Feed #btn-single-stop-arm must be disabled while stopping');

  // 6. Settings Reset Overrides ONLY inside Session Overrides tab with two-step confirmation showing exact count
  let resetCalls = 0;
  let overrideActive = true;
  const settingsHost = await openApp({
    htmlPath: appHtmlPath,
    locale: 'en',
    toolResult: { structuredContent: { conversationId: 'conv-reset-guard', planId: 'p-rg', explicitTab: 'models' } },
    onTool: async (name, args) => {
      if (name === 'codex_set_settings') {
        if (args.resetConversationOverrides) {
          resetCalls += 1;
          overrideActive = false;
        }
        return snapshot({
          scope: 'conversation',
          conversationId: 'conv-reset-guard',
          settings: { locale: 'en', defaultApprovalMode: 'confirm' },
          effectiveSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
          globalSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
          settingsOverride: overrideActive ? { defaultApprovalMode: 'auto', defaultCodexModel: 'gpt-b' } : {},
          overrideActive,
          overriddenKeys: overrideActive ? ['defaultApprovalMode', 'defaultCodexModel'] : [],
        });
      }
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-reset-guard',
        unboundSession: false,
        settings: { locale: 'en', defaultApprovalMode: overrideActive ? 'auto' : 'confirm' },
        effectiveSettings: { locale: 'en', defaultApprovalMode: overrideActive ? 'auto' : 'confirm' },
        globalSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
        settingsOverride: overrideActive ? { defaultApprovalMode: 'auto', defaultCodexModel: 'gpt-b' } : {},
        overrideActive,
        overriddenKeys: overrideActive ? ['defaultApprovalMode', 'defaultCodexModel'] : [],
        catalog: modelsCatalog,
        conversationPlans: [{ id: 'p-rg', conversationId: 'conv-reset-guard', swarmTitle: 'RG', status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0 }],
        recentPlans: [{ id: 'p-rg', conversationId: 'conv-reset-guard', swarmTitle: 'RG', status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0 }],
        activePlan: { id: 'p-rg', conversationId: 'conv-reset-guard', swarmTitle: 'RG', goal: 'Reset guard', status: 'launched', workers: [{ name: 'w', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }] },
        workerStates: [{ workerName: 'w', status: 'completed', turns: [{ turnIndex: 1, response: 'ok' }], recentEvents: [] }],
      });
    },
  });
  t.after(async () => { await settingsHost.close(); assert.deepEqual(settingsHost.errors, []); });

  const sf = settingsHost.frame;
  await sf.locator('#settings-scope-bar').waitFor({ state: 'visible' });
  // In Global Defaults tab, Reset Overrides must be hidden
  await sf.locator('#btn-scope-global').click();
  assert.equal(await sf.locator('#btn-reset-conv-overrides').isVisible(), false,
    'Reset Overrides must be hidden in Global Defaults tab');
  // In Session Overrides tab, Reset Overrides appears and requires two-step confirmation showing override count (2)
  await sf.locator('#btn-scope-conversation').click();
  await sf.locator('#btn-reset-conv-overrides').waitFor({ state: 'visible' });
  await sf.locator('#btn-reset-conv-overrides').click();
  await sf.locator('#scope-reset-confirm').waitFor({ state: 'visible' });
  assert.ok((await sf.locator('#scope-reset-confirm').textContent()).includes('2'),
    'reset confirmation must display exact override count (2)');
  assert.equal(resetCalls, 0, 'single click on Reset Overrides must NOT immediately reset');
  await sf.locator('#btn-reset-conv-cancel').click();
  await sf.locator('#scope-reset-confirm').waitFor({ state: 'hidden' });
  assert.equal(resetCalls, 0);
  await sf.locator('#btn-reset-conv-overrides').click();
  await sf.locator('#btn-reset-conv-confirm').click();
  await sf.locator('#btn-reset-conv-overrides').waitFor({ state: 'hidden' });
  assert.equal(resetCalls, 1);
});
