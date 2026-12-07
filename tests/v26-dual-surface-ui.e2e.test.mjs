import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { openApp } from './helpers/browser-host.mjs';

const htmlPath = path.resolve(process.env.SWARM_E2E_UI_DIR || 'ui', 'app.html');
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

const codexQuotaFixture = {
  source: 'live_rpc',
  refreshing: false,
  account: { loggedIn: true, email: 'ops@codex.local', planType: 'pro' },
  rateLimits: {
    primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
  },
};

test('v2.6 UI (global): lands on Global Console with quota/plans/policy, inline accordion, emergency stop, drill-down & back', async t => {
  const recentPlans = [
    {
      id: 'plan-running',
      conversationId: 'conv-ops-001',
      swarmTitle: 'Active Build',
      goal: 'Build release artifacts',
      cwd: 'C:\\repo\\release',
      status: 'launched',
      workerCount: 2,
      completedCount: 1,
      runningCount: 1,
      stoppingCount: 0,
      failedCount: 0,
      updatedAt: '2026-12-07T04:50:00.000Z',
      workersSummary: [
        {
          name: 'builder',
          role: 'author',
          model: 'gpt-a',
          modelDisplayName: 'GPT A',
          status: 'running',
          durationMs: 12000,
          currentActivity: 'Running: npm run build',
          error: '',
          changedFilesCount: 2,
        },
        {
          name: 'checker',
          role: 'verifier',
          model: 'gpt-b',
          modelDisplayName: 'GPT B',
          status: 'completed',
          durationMs: 4200,
          currentActivity: '',
          error: '',
          changedFilesCount: 0,
        },
      ],
    },
    {
      id: 'plan-alpha',
      conversationId: 'conv-alpha-9988',
      swarmTitle: 'Auth Audit',
      goal: 'Audit JWT middleware',
      cwd: 'C:\\repo\\auth-service',
      status: 'launched',
      workerCount: 2,
      completedCount: 1,
      runningCount: 0,
      stoppingCount: 0,
      failedCount: 1,
      updatedAt: '2026-12-07T04:40:00.000Z',
      workersSummary: [
        {
          name: 'auditor',
          role: 'auditor',
          model: 'gpt-a',
          modelDisplayName: 'GPT A',
          status: 'completed',
          durationMs: 5400,
          currentActivity: '',
          error: '',
          changedFilesCount: 1,
        },
        {
          name: 'scanner',
          role: 'verifier',
          model: 'gpt-b',
          modelDisplayName: 'GPT B',
          status: 'failed',
          durationMs: 2100,
          currentActivity: '',
          error: 'Signature mismatch on fixture token',
          changedFilesCount: 0,
        },
      ],
    },
  ];

  const alphaDetailPlan = {
    id: 'plan-alpha',
    conversationId: 'conv-alpha-9988',
    swarmTitle: 'Auth Audit',
    goal: 'Audit JWT middleware',
    cwd: 'C:\\repo\\auth-service',
    status: 'launched',
    workers: [
      { name: 'auditor', role: 'auditor', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Audit JWT' },
      { name: 'scanner', role: 'verifier', model: 'gpt-b', reasoningEffort: 'medium', workspace: 'inherit', task: 'Scan tokens' },
    ],
  };

  const alphaWorkerStates = [
    {
      workerName: 'auditor',
      status: 'completed',
      threadId: 'thr-auditor',
      lastMessage: 'JWT claims verified',
      turns: [{ turnIndex: 1, response: 'JWT claims verified' }],
      recentEvents: [{ type: 'turn.completed', text: 'Turn completed' }],
    },
    {
      workerName: 'scanner',
      status: 'failed',
      threadId: 'thr-scanner',
      error: 'Signature mismatch on fixture token',
      turns: [{ turnIndex: 1, status: 'failed', error: 'Signature mismatch on fixture token' }],
      recentEvents: [{ type: 'turn.failed', text: 'Turn failed: Signature mismatch on fixture token' }],
    },
  ];

  const host = await openApp({
    htmlPath,
    locale: 'zh-CN',
    hostCapabilities: { serverTools: {} },
    onTool: async (name, args) => {
      if (name === 'codex_worker_stop') {
        // Flip running plan to cancelled on next refresh so polling halts
        recentPlans[0].runningCount = 0;
        recentPlans[0].workersSummary[0].status = 'cancelled';
        return snapshot({ stopped: [{ workerName: 'builder', wasRunning: true }] });
      }
      assert.equal(name, 'app_get_dashboard_state');
      const base = {
        surface: 'global',
        boundConversationId: null,
        unboundSession: false,
        settings: { locale: 'zh-CN', defaultApprovalMode: 'confirm', modelSelectionMode: 'global_fixed', defaultCodexModel: 'gpt-a', defaultCodexEffort: 'high' },
        effectiveSettings: { locale: 'zh-CN', defaultApprovalMode: 'confirm', modelSelectionMode: 'global_fixed', defaultCodexModel: 'gpt-a', defaultCodexEffort: 'high' },
        globalSettings: { locale: 'zh-CN', defaultApprovalMode: 'confirm', modelSelectionMode: 'global_fixed', defaultCodexModel: 'gpt-a', defaultCodexEffort: 'high' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        codexStatus: codexQuotaFixture,
        reclaimStats: { dirtyWorktrees: 0, reclaimableWorktrees: 1 },
        recentPlans,
        conversationPlans: [],
      };
      if (args.planId === 'plan-alpha') {
        return snapshot({ ...base, activePlan: alphaDetailPlan, workerStates: alphaWorkerStates });
      }
      return snapshot({ ...base, activePlan: null, workerStates: [] });
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, [], 'unhandled errors in global console browser');
  });

  const { frame, calls } = host;

  // 1. Default landing is Global Console (NOT single-session detail view)
  await frame.locator('#global-console').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#home-board').isVisible(), false, 'Global landing must NOT open single-session detail');
  assert.equal(await frame.locator('#global-detail-bar').isVisible(), false);
  const firstDashCall = calls.find(c => c.name === 'app_get_dashboard_state');
  assert.deepEqual(firstDashCall.arguments, { surface: 'global' }, 'Console landing must pass surface: global without planId');

  // Verify all 3 console blocks are visible directly AND zero duplicate IDs exist in DOM
  assert.equal(await frame.locator('#card-codex-status').isVisible(), true, 'Codex quota card must be visible on Global Console');
  assert.equal(await frame.locator('#global-console-plans').isVisible(), true, 'Cross-session plans list must be visible');
  assert.equal(await frame.locator('#card-policy-approval').isVisible(), true, 'Global policy card must be visible on Console');
  assert.equal(await frame.locator('#card-reclaim').isVisible(), true, 'Global reclaim card must be visible on Console');
  const duplicateIds = await frame.evaluate(() => {
    const seen = new Set();
    const dupes = [];
    for (const el of document.querySelectorAll('[id]')) {
      if (seen.has(el.id)) dupes.push(el.id);
      seen.add(el.id);
    }
    return dupes;
  });
  assert.deepEqual(duplicateIds, [], 'DOM must never contain duplicate element IDs');

  // 2. Emergency stop button appears on running plan and requires two-step inline confirmation (v2.6.1 P1-3)
  const stopBtn = frame.locator('button[data-stop-plan="plan-running"]');
  assert.equal(await stopBtn.isVisible(), true);
  assert.equal(await frame.locator('button[data-stop-plan="plan-alpha"]').count(), 0);
  await stopBtn.click();
  await frame.locator('.gc-stop-confirm[data-stop-confirm-plan="plan-running"]').waitFor({ state: 'visible' });
  assert.deepEqual(
    calls.filter(c => c.name === 'codex_worker_stop'),
    [],
    'single click on Global Console Stop must arm confirmation without calling codex_worker_stop',
  );
  await frame.locator('button[data-stop-plan-confirm="plan-running"]').click();
  await frame.locator('button[data-stop-plan="plan-running"]').waitFor({ state: 'detached' });
  assert.deepEqual(
    calls.filter(c => c.name === 'codex_worker_stop').map(c => c.arguments),
    [{ planId: 'plan-running' }],
  );
  assert.equal(await frame.locator('#global-console').isVisible(), true, 'Emergency stop must keep user on Global Console');

  // 3. Clicking a plan row expands inline worker one-line accordion WITHOUT extra dashboard fetch
  const dashCountBeforeToggle = calls.filter(c => c.name === 'app_get_dashboard_state').length;
  const alphaRow = frame.locator('[data-toggle-global-plan="plan-alpha"]');
  await alphaRow.click();
  const openAcc = frame.locator('#global-console-plans .gc-workers-acc.is-open');
  await openAcc.waitFor({ state: 'visible' });
  const workerLines = openAcc.locator('.gc-worker-line');
  assert.equal(await workerLines.count(), 2, 'inline accordion must render one line per worker in workersSummary');
  const accText = await openAcc.textContent();
  assert.ok(accText.includes('auditor') && accText.includes('scanner'));
  assert.ok(accText.includes('Signature mismatch on fixture token'), 'inline accordion must surface worker error snippet');
  assert.equal(
    calls.filter(c => c.name === 'app_get_dashboard_state').length,
    dashCountBeforeToggle,
    'toggling inline accordion must NOT trigger extra full-log dashboard fetches',
  );

  // 4. Clicking "查看详情 ›" drills into detail view with "← 返回全局控制台", session badge & cwd
  const detailBtn = frame.locator('button[data-open-detail="plan-alpha"]');
  assert.ok((await detailBtn.textContent()).includes('查看详情'));
  await detailBtn.click();

  await frame.locator('#global-detail-bar').waitFor({ state: 'visible' });
  await frame.locator('#home-board').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#global-console').isVisible(), false);
  const backBtn = frame.locator('#btn-back-global-console');
  assert.ok((await backBtn.textContent()).includes('返回全局控制台'));
  assert.ok((await frame.locator('#global-detail-session-badge').getAttribute('title')).includes('conv-alpha-9988'));
  assert.equal((await frame.locator('#global-detail-cwd').textContent()).trim(), 'C:\\repo\\auth-service');
  await frame.getByText('Audit JWT middleware', { exact: true }).waitFor();

  const detailDashCall = calls.filter(c => c.name === 'app_get_dashboard_state').at(-1);
  assert.deepEqual(detailDashCall.arguments, { surface: 'global', planId: 'plan-alpha' });

  // 5. Clicking "← 返回全局控制台" returns cleanly to Global Console without planId
  const beforeBackCalls = calls.filter(c => c.name === 'app_get_dashboard_state').length;
  await backBtn.click();
  await frame.locator('#global-console').waitFor({ state: 'visible' });
  for (let i = 0; i < 50 && calls.filter(c => c.name === 'app_get_dashboard_state').length <= beforeBackCalls; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(await frame.locator('#home-board').isVisible(), false);
  assert.equal(await frame.locator('#global-detail-bar').isVisible(), false);
  assert.equal(await frame.locator('#card-codex-status').isVisible(), true);
  const backDashCall = calls.filter(c => c.name === 'app_get_dashboard_state').at(-1);
  assert.deepEqual(backDashCall.arguments, { surface: 'global' });
});

test('v2.6 UI (aux_pane): multi-turn history switcher (#conv-plan-bar) hides #global-picker-bar, switches to Turn 1 & sends follow-up', async t => {
  const plans = {
    'turn-2': {
      plan: {
        id: 'turn-2',
        conversationId: 'conv-multi',
        swarmTitle: 'Turn 2 Tests',
        goal: 'Add unit tests (Turn 2)',
        status: 'launched',
        workers: [{ name: 'tester', role: 'verifier', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Run tests' }],
      },
      workerStates: [{
        workerName: 'tester',
        status: 'completed',
        threadId: 'thr-t2',
        lastMessage: 'Turn 2 tests passed',
        turns: [{ turnIndex: 1, response: 'Turn 2 tests passed' }],
        recentEvents: [{ type: 'turn.completed', text: 'Turn completed' }],
      }],
    },
    'turn-1': {
      plan: {
        id: 'turn-1',
        conversationId: 'conv-multi',
        swarmTitle: 'Turn 1 Core',
        goal: 'Build core parser (Turn 1)',
        status: 'launched',
        workers: [{ name: 'builder', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'branch', task: 'Build parser' }],
      },
      workerStates: [{
        workerName: 'builder',
        status: 'completed',
        threadId: 'thr-t1',
        lastMessage: 'Turn 1 parser output ready',
        turns: [{ turnIndex: 1, response: 'Turn 1 parser output ready' }],
        recentEvents: [{ type: 'turn.completed', text: 'Turn completed' }],
      }],
    },
  };
  const convPlansSummary = [
    { id: 'turn-2', conversationId: 'conv-multi', swarmTitle: 'Turn 2 Tests', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 },
    { id: 'turn-1', conversationId: 'conv-multi', swarmTitle: 'Turn 1 Core', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 },
  ];

  const host = await openApp({
    htmlPath,
    locale: 'zh-CN',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { conversationId: 'conv-multi', planId: 'turn-2' } },
    onTool: async (name, args) => {
      if (name === 'codex_worker_send') {
        plans['turn-1'].workerStates[0].turns.push({
          turnIndex: 2,
          resumed: true,
          prompt: args.message,
          response: 'Turn 1 follow-up done',
        });
        plans['turn-1'].workerStates[0].lastMessage = 'Turn 1 follow-up done';
        return snapshot({ ok: true });
      }
      assert.equal(name, 'app_get_dashboard_state');
      const pid = args.planId && plans[args.planId] ? args.planId : 'turn-2';
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-multi',
        unboundSession: false,
        settings: { locale: 'zh-CN' },
        effectiveSettings: { locale: 'zh-CN' },
        globalSettings: { locale: 'zh-CN' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        conversationPlans: convPlansSummary,
        recentPlans: convPlansSummary,
        activePlan: plans[pid].plan,
        workerStates: plans[pid].workerStates,
      });
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, [], 'unhandled errors in aux_pane multi-turn browser');
  });

  const { frame, calls } = host;
  await frame.getByText('Add unit tests (Turn 2)', { exact: true }).waitFor();

  // #conv-plan-bar must be visible with "共 2 轮" while #global-picker-bar stays strictly hidden
  await frame.locator('#conv-plan-bar').waitFor({ state: 'visible' });
  const convLabel = await frame.locator('#lbl-conv-plan-picker').textContent();
  assert.ok(convLabel.includes('共 2 轮'), `expected Chinese multi-turn label "共 2 轮", got: ${convLabel}`);
  assert.equal(await frame.locator('#global-picker-bar').isVisible(), false, '#global-picker-bar must stay hidden in aux_pane');

  // Switch to Turn 1 via #conv-plan-select
  await frame.locator('#conv-plan-select').selectOption('turn-1');
  await frame.getByText('Build core parser (Turn 1)', { exact: true }).waitFor();
  const switchCall = calls.filter(c => c.name === 'app_get_dashboard_state').at(-1);
  assert.deepEqual(switchCall.arguments, { surface: 'aux_pane', conversationId: 'conv-multi', planId: 'turn-1' });

  // Inspect Turn 1's output in Feed & send a follow-up to Turn 1's worker
  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="builder"]').click();
  await frame.locator('#board-stream .md-body', { hasText: 'Turn 1 parser output ready' }).waitFor();

  const input = frame.locator('#native-composer-input');
  await input.fill('Handle empty AST node');
  await input.press('Control+Enter');
  await frame.locator('#board-stream .md-body', { hasText: 'Turn 1 follow-up done' }).waitFor();
  assert.deepEqual(
    calls.filter(c => c.name === 'codex_worker_send').map(c => c.arguments),
    [{ planId: 'turn-1', workerName: 'builder', message: 'Handle empty AST node' }],
  );
});

test('v2.6 UI (aux_pane): cold-open unbound state shows guidance card without auto-binding, and "关联此会话" binds cleanly', async t => {
  const existingPlan = {
    id: 'plan-linked-1',
    conversationId: 'conv-existing-1',
    swarmTitle: 'Existing Workspace Task',
    goal: 'Resume existing conversation workbench',
    status: 'launched',
    workers: [{ name: 'dev', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'branch', task: 'Fix bug' }],
  };
  const existingWorkerStates = [{
    workerName: 'dev',
    status: 'completed',
    threadId: 'thr-dev',
    lastMessage: 'Bug fixed',
    turns: [{ turnIndex: 1, response: 'Bug fixed' }],
    recentEvents: [{ type: 'turn.completed', text: 'Turn completed' }],
  }];

  const host = await openApp({
    htmlPath,
    locale: 'zh-CN',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    onTool: async (name, args) => {
      assert.equal(name, 'app_get_dashboard_state');
      if (args.conversationId === 'conv-existing-1') {
        return snapshot({
          surface: 'aux_pane',
          boundConversationId: 'conv-existing-1',
          unboundSession: false,
          settings: { locale: 'zh-CN' },
          effectiveSettings: { locale: 'zh-CN' },
          globalSettings: { locale: 'zh-CN' },
          overrideActive: false,
          overriddenKeys: [],
          catalog: modelsCatalog,
          conversationPlans: [{ id: 'plan-linked-1', conversationId: 'conv-existing-1', swarmTitle: 'Existing Workspace Task', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 }],
          recentPlans: [{ id: 'plan-linked-1', conversationId: 'conv-existing-1', swarmTitle: 'Existing Workspace Task', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 }],
          activePlan: existingPlan,
          workerStates: existingWorkerStates,
        });
      }
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: null,
        unboundSession: true,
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
          {
            conversationId: 'conv-existing-1',
            planCount: 2,
            latestPlanId: 'plan-linked-1',
            latestTitle: 'Existing Workspace Task',
            latestGoal: 'Resume existing conversation workbench',
            latestCwd: 'C:\\repo\\existing',
            latestStatus: 'launched',
            updatedAt: '2026-12-07T04:30:00.000Z',
            activeCount: 0,
            overrideActive: true,
          },
        ],
      });
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, [], 'unhandled errors in cold-open aux_pane browser');
  });

  const { frame, calls } = host;

  // Cold-open must show #aux-unbound-card and must NOT auto-select or auto-bind any session
  await frame.locator('#aux-unbound-card').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#home-board').isVisible(), false, 'unbound aux_pane must not show workbench');
  assert.equal(await frame.locator('#global-console').isVisible(), false, 'aux_pane must never render global console');
  await new Promise(r => setTimeout(r, 150));
  const initialCalls = calls.filter(c => c.name === 'app_get_dashboard_state');
  assert.equal(initialCalls.length, 1, 'cold-open must not loop or auto-bind a session');
  assert.deepEqual(initialCalls[0].arguments, { surface: 'aux_pane' });

  const bindBtn = frame.locator('button[data-bind-session="conv-existing-1"]');
  assert.equal(await bindBtn.isVisible(), true);
  assert.ok((await bindBtn.textContent()).includes('关联此会话'));

  // Clicking "关联此会话" explicitly binds the session and loads its workbench
  await bindBtn.click();
  await frame.getByText('Resume existing conversation workbench', { exact: true }).waitFor();
  assert.equal(await frame.locator('#aux-unbound-card').isVisible(), false);
  assert.equal(await frame.locator('#home-board').isVisible(), true);
  const bindCall = calls.filter(c => c.name === 'app_get_dashboard_state').at(-1);
  assert.deepEqual(bindCall.arguments, { surface: 'aux_pane', conversationId: 'conv-existing-1' });
});

test('v2.6 UI (aux_pane settings): scope toggle (跟随全局默认 / 仅本会话生效), scoped save, reset (恢复默认) & global backward compat', async t => {
  const globalSettings = {
    locale: 'zh-CN',
    defaultApprovalMode: 'confirm',
    modelSelectionMode: 'global_fixed',
    defaultCodexModel: 'gpt-a',
    defaultCodexEffort: 'high',
    agentAllowedModels: [],
    agentModelEfforts: {},
  };
  let settingsOverride = {};
  const computeEff = () => ({
    settings: { ...globalSettings, ...settingsOverride },
    effectiveSettings: { ...globalSettings, ...settingsOverride },
    globalSettings: { ...globalSettings },
    settingsOverride: { ...settingsOverride },
    overrideActive: Object.keys(settingsOverride).length > 0,
    overriddenKeys: Object.keys(settingsOverride),
  });

  const plan = {
    id: 'plan-prefs',
    conversationId: 'conv-prefs',
    swarmTitle: 'Prefs Session',
    goal: 'Verify settings scope toggle',
    status: 'launched',
    workers: [{ name: 'w', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }],
  };

  const host = await openApp({
    htmlPath,
    locale: 'zh-CN',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { conversationId: 'conv-prefs', planId: 'plan-prefs' } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        return snapshot({
          surface: 'aux_pane',
          boundConversationId: 'conv-prefs',
          unboundSession: false,
          ...computeEff(),
          catalog: modelsCatalog,
          conversationPlans: [{ id: 'plan-prefs', conversationId: 'conv-prefs', swarmTitle: 'Prefs Session', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 }],
          recentPlans: [{ id: 'plan-prefs', conversationId: 'conv-prefs', swarmTitle: 'Prefs Session', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 }],
          activePlan: plan,
          workerStates: [{ workerName: 'w', status: 'completed', turns: [{ turnIndex: 1, response: 'ok' }], recentEvents: [] }],
        });
      }
      assert.equal(name, 'codex_set_settings');
      if (args.scope === 'conversation') {
        assert.equal(args.conversationId, 'conv-prefs');
        if (args.resetConversationOverrides) {
          settingsOverride = {};
        } else {
          for (const k of ['defaultApprovalMode', 'modelSelectionMode', 'defaultCodexModel', 'defaultCodexEffort', 'agentAllowedModels', 'agentModelEfforts']) {
            if (Object.hasOwn(args, k)) settingsOverride[k] = args[k];
          }
        }
        return snapshot({ scope: 'conversation', conversationId: 'conv-prefs', ...computeEff() });
      }
      Object.assign(globalSettings, args);
      return snapshot({ ...computeEff() });
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, [], 'unhandled errors in settings scope browser');
  });

  const { frame, calls } = host;
  await frame.getByText('Verify settings scope toggle', { exact: true }).waitFor();
  await frame.locator('#btn-open-settings').click();
  await frame.locator('#settings-scope-bar').waitFor({ state: 'visible' });

  // Initially inheriting global: "编辑全局默认" / "编辑本会话覆盖", "恢复默认" hidden
  assert.ok((await frame.locator('#btn-scope-global').textContent()).includes('编辑全局默认'));
  assert.ok((await frame.locator('#btn-scope-conversation').textContent()).includes('编辑本会话覆盖'));
  assert.equal(await frame.locator('#btn-reset-conv-overrides').isVisible(), false);

  // Switch to conversation scope ("编辑本会话覆盖") and edit approval mode + model/effort
  await frame.locator('#btn-scope-conversation').click();
  await frame.locator('#btn-approval-auto').click();
  await frame.locator('#btn-reset-conv-overrides').waitFor({ state: 'visible' });
  assert.ok((await frame.locator('#btn-reset-conv-overrides').textContent()).includes('恢复默认'));

  await frame.locator('[data-model-slug="gpt-b"] [data-effort="low"]').click();
  await frame.locator('[data-model-slug="gpt-b"] [data-effort="low"].active').waitFor();

  // Click "恢复默认" -> opens two-step inline confirmation (#scope-reset-confirm), confirm via #btn-reset-conv-confirm
  await frame.locator('#btn-reset-conv-overrides').click();
  await frame.locator('#scope-reset-confirm').waitFor({ state: 'visible' });
  await frame.locator('#btn-reset-conv-confirm').click();
  await frame.locator('#btn-reset-conv-overrides').waitFor({ state: 'hidden' });
  await frame.locator('#btn-approval-confirm.active-ok').waitFor();

  // Switch back to Global scope ("编辑全局默认") and save -> must OMIT `scope` for backward compat
  await frame.locator('#btn-scope-global').click();
  await frame.locator('#btn-approval-auto').click();
  await frame.locator('#btn-approval-auto.active-ok').waitFor();

  assert.deepEqual(
    calls.filter(c => c.name === 'codex_set_settings').map(c => c.arguments),
    [
      { scope: 'conversation', conversationId: 'conv-prefs', defaultApprovalMode: 'auto' },
      { scope: 'conversation', conversationId: 'conv-prefs', defaultCodexModel: 'gpt-b', defaultCodexEffort: 'low' },
      { scope: 'conversation', conversationId: 'conv-prefs', resetConversationOverrides: true },
      { defaultApprovalMode: 'auto' },
    ],
  );
});

test('v2.6 P1-1 UI: turn switch clears stale composer & armed stop confirmation immediately during in-flight load', { timeout: 20_000 }, async t => {
  const plans = {
    'turn-2': {
      plan: {
        id: 'turn-2',
        conversationId: 'conv-p1-1',
        swarmTitle: 'Turn 2 Active',
        goal: 'Goal Turn 2',
        status: 'launched',
        workers: [{ name: 'builder', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Build v2' }],
      },
      workerStates: [{
        workerName: 'builder',
        status: 'running',
        threadId: 'thr-t2',
        currentActivity: 'Running tests',
        turns: [{ turnIndex: 1, prompt: 'Build v2' }],
        recentEvents: [{ type: 'turn.started', text: 'Turn started' }],
      }],
    },
    'turn-1': {
      plan: {
        id: 'turn-1',
        conversationId: 'conv-p1-1',
        swarmTitle: 'Turn 1 Done',
        goal: 'Goal Turn 1',
        status: 'launched',
        workers: [{ name: 'builder', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Build v1' }],
      },
      workerStates: [{
        workerName: 'builder',
        status: 'completed',
        threadId: 'thr-t1',
        lastMessage: 'Turn 1 output',
        turns: [{ turnIndex: 1, response: 'Turn 1 output' }],
        recentEvents: [{ type: 'turn.completed', text: 'Turn completed' }],
      }],
    },
  };
  const convPlans = [
    { id: 'turn-2', conversationId: 'conv-p1-1', swarmTitle: 'Turn 2 Active', status: 'launched', workerCount: 1, completedCount: 0, runningCount: 1, createdAt: '2026-12-07T04:10:00.000Z' },
    { id: 'turn-1', conversationId: 'conv-p1-1', swarmTitle: 'Turn 1 Done', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0, createdAt: '2026-12-07T04:00:00.000Z' },
  ];

  let holdTarget = null;
  let holdStarted = null;
  let holdRelease = null;
  const host = await openApp({
    htmlPath,
    locale: 'en',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { conversationId: 'conv-p1-1', planId: 'turn-2' } },
    onTool: async (name, args) => {
      if (name === 'codex_worker_send') {
        plans[args.planId].workerStates[0].turns.push({ turnIndex: 2, resumed: true, prompt: args.message, response: 'Ack ' + args.planId });
        return snapshot({ ok: true });
      }
      if (name === 'codex_worker_stop') {
        return snapshot({ stopped: [{ workerName: args.workerName || 'builder', status: 'cancelled' }] });
      }
      assert.equal(name, 'app_get_dashboard_state');
      const pid = args.planId && plans[args.planId] ? args.planId : 'turn-2';
      if (holdTarget === pid) {
        holdTarget = null;
        holdStarted?.resolve();
        await holdRelease?.promise;
      }
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-p1-1',
        unboundSession: false,
        settings: { locale: 'en' },
        effectiveSettings: { locale: 'en' },
        globalSettings: { locale: 'en' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        conversationPlans: convPlans,
        recentPlans: convPlans,
        activePlan: plans[pid].plan,
        workerStates: plans[pid].workerStates,
      });
    },
  });
  t.after(async () => {
    holdRelease?.resolve();
    await host.close();
    assert.deepEqual(host.errors, []);
  });

  const { frame, calls } = host;
  await frame.getByText('Goal Turn 2', { exact: true }).waitFor();
  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="builder"]').click();

  // 1. Arm single-worker stop on Turn 2, then switch to Turn 1 while holding Turn 1's response
  await frame.locator('#btn-single-stop-arm').click();
  await frame.locator('#btn-single-stop-yes').waitFor({ state: 'visible' });

  holdStarted = Promise.withResolvers();
  holdRelease = Promise.withResolvers();
  holdTarget = 'turn-1';
  await frame.locator('#conv-plan-select').selectOption('turn-1');
  await holdStarted.promise;

  // Stale stop confirmation MUST disappear immediately while Turn 1 is still loading
  assert.equal(await frame.locator('#btn-single-stop-yes').count(), 0,
    'switching turns must immediately disarm and clear stale stop confirmation');

  // Release Turn 1, select builder (completed), verify composer appears
  holdRelease.resolve();
  await frame.locator('#board-stream .md-body', { hasText: 'Turn 1 output' }).waitFor();
  await frame.locator('[data-bf="builder"]').click();
  await frame.locator('#native-composer-input').waitFor({ state: 'visible' });

  // 2. Switch back to Turn 2 while holding Turn 2's response -> stale composer MUST disappear immediately
  holdStarted = Promise.withResolvers();
  holdRelease = Promise.withResolvers();
  holdTarget = 'turn-2';
  await frame.locator('#conv-plan-select').selectOption('turn-2');
  await holdStarted.promise;

  assert.equal(await frame.locator('#native-composer-input').count(), 0,
    'switching turns must immediately clear stale composer so follow-ups cannot hit the previous plan');

  // Release Turn 2, then switch to Turn 1 cleanly and send follow-up -> must target turn-1
  holdRelease.resolve();
  await frame.getByText('Goal Turn 2', { exact: true }).waitFor({ state: 'attached' });
  await frame.locator('#conv-plan-select').selectOption('turn-1');
  await frame.locator('#board-stream .md-body', { hasText: 'Turn 1 output' }).waitFor();
  await frame.locator('[data-bf="builder"]').click();
  await frame.locator('#native-composer-input').fill('Safe follow-up');
  await frame.locator('#native-composer-input').press('Control+Enter');
  await frame.locator('#board-stream .md-body', { hasText: 'Ack turn-1' }).waitFor();

  assert.deepEqual(calls.filter(c => c.name === 'codex_worker_stop'), []);
  assert.deepEqual(
    calls.filter(c => c.name === 'codex_worker_send').map(c => c.arguments),
    [{ planId: 'turn-1', workerName: 'builder', message: 'Safe follow-up' }],
  );
});

test('v2.6 P1-2/3/4 UI: cross-session late save/reset discarded, stale loadState cannot revert fresh save, global save preserves bound override', { timeout: 25_000 }, async t => {
  const globalSettings = {
    locale: 'en',
    defaultApprovalMode: 'confirm',
    modelSelectionMode: 'global_fixed',
    defaultCodexModel: 'gpt-a',
    defaultCodexEffort: 'high',
    agentAllowedModels: [],
    agentModelEfforts: {},
  };
  const overrides = { 'conv-A': {}, 'conv-B': {} };
  const effFor = cid => {
    const ov = overrides[cid] || {};
    const eff = { ...globalSettings, ...ov };
    return {
      settings: eff,
      effectiveSettings: eff,
      globalSettings: { ...globalSettings },
      settingsOverride: { ...ov },
      overrideActive: Object.keys(ov).length > 0,
      overriddenKeys: Object.keys(ov),
    };
  };
  const makeDash = (cid, extra = {}) => ({
    surface: 'aux_pane',
    boundConversationId: cid,
    unboundSession: false,
    ...effFor(cid),
    catalog: modelsCatalog,
    conversationPlans: [{ id: 'p-' + cid, conversationId: cid, swarmTitle: 'Plan ' + cid, status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 }],
    recentPlans: [{ id: 'p-' + cid, conversationId: cid, swarmTitle: 'Plan ' + cid, status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 }],
    activePlan: { id: 'p-' + cid, conversationId: cid, swarmTitle: 'Plan ' + cid, goal: 'Goal ' + cid, status: 'launched', workers: [{ name: 'w', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }] },
    workerStates: [{ workerName: 'w', status: 'completed', turns: [{ turnIndex: 1, response: 'ok' }], recentEvents: [] }],
    ...extra,
  });

  let gate = null;
  const host = await openApp({
    htmlPath,
    locale: 'en',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { conversationId: 'conv-A', explicitTab: 'models' } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        const cid = args.conversationId || 'conv-A';
        // Capture snapshot BEFORE waiting so a delayed read returns stale state!
        const snap = makeDash(cid);
        if (gate && gate.name === name && gate.cid === cid && !gate.used) {
          const cur = gate;
          cur.used = true;
          cur.entered.resolve();
          await cur.release.promise;
          snap.auditToken = cur.token;
        }
        return snapshot(snap);
      }
      assert.equal(name, 'codex_set_settings');
      let resp;
      if (args.scope === 'conversation') {
        const cid = args.conversationId;
        if (args.resetConversationOverrides) overrides[cid] = {};
        else {
          for (const k of ['defaultApprovalMode', 'modelSelectionMode', 'defaultCodexModel', 'defaultCodexEffort']) {
            if (Object.hasOwn(args, k)) overrides[cid][k] = args[k];
          }
        }
        resp = { scope: 'conversation', conversationId: cid, ...effFor(cid) };
        if (gate && gate.name === name && gate.cid === cid && !gate.used) {
          const cur = gate;
          cur.used = true;
          cur.entered.resolve();
          await cur.release.promise;
          resp.auditToken = cur.token;
        }
        return snapshot(resp);
      }
      Object.assign(globalSettings, args);
      // Global save returns global settings with overrideActive: false
      return snapshot({
        settings: { ...globalSettings },
        effectiveSettings: { ...globalSettings },
        globalSettings: { ...globalSettings },
        overrideActive: false,
        overriddenKeys: [],
      });
    },
  });
  t.after(async () => {
    gate?.release.resolve();
    await host.close();
    assert.deepEqual(host.errors, []);
  });

  const { frame, notify } = host;
  await frame.locator('#settings-scope-bar').waitFor({ state: 'visible' });
  await frame.evaluate(() => {
    window.auditTokens = [];
    window.addEventListener('message', ({ data }) => {
      const tok = data?.result?.structuredContent?.auditToken;
      if (tok) requestAnimationFrame(() => requestAnimationFrame(() => window.auditTokens.push(tok)));
    });
  });
  const setGate = (name, cid, token) => {
    gate = { name, cid, token, used: false, entered: Promise.withResolvers(), release: Promise.withResolvers() };
    return {
      entered: gate.entered.promise,
      deliver: async () => {
        gate.release.resolve();
        await frame.waitForFunction(tok => window.auditTokens.includes(tok), token);
      },
    };
  };

  // P1-2a: Late save response from conv-A after switching to conv-B must NOT corrupt conv-B's badge
  await frame.locator('#btn-scope-conversation').click();
  const saveAGate = setGate('codex_set_settings', 'conv-A', 'save-A');
  await frame.locator('#btn-approval-auto').click();
  await saveAGate.entered;
  await notify('ui/notifications/tool-result', { structuredContent: { conversationId: 'conv-B', explicitTab: 'models' }, content: [] });
  await frame.locator('#home-title').filter({ hasText: 'Plan conv-B' }).waitFor({ state: 'attached' });
  assert.equal(await frame.locator('#btn-reset-conv-overrides').isVisible(), false);
  await saveAGate.deliver();
  assert.equal(await frame.locator('#btn-reset-conv-overrides').isVisible(), false,
    'delayed save response from conv-A must not mark conv-B as overridden');

  // P1-2b: Late reset response from conv-A after switching to overridden conv-B must NOT hide conv-B's override
  overrides['conv-B'] = { defaultCodexModel: 'gpt-b' };
  await notify('ui/notifications/tool-result', { structuredContent: { conversationId: 'conv-A', explicitTab: 'models' }, content: [] });
  await frame.locator('#home-title').filter({ hasText: 'Plan conv-A' }).waitFor({ state: 'attached' });
  await frame.locator('#btn-scope-conversation').click();
  await frame.locator('#btn-reset-conv-overrides').waitFor({ state: 'visible' });
  const resetAGate = setGate('codex_set_settings', 'conv-A', 'reset-A');
  await frame.locator('#btn-reset-conv-overrides').click();
  await frame.locator('#scope-reset-confirm').waitFor({ state: 'visible' });
  await frame.locator('#btn-reset-conv-confirm').click();
  await resetAGate.entered;
  await notify('ui/notifications/tool-result', { structuredContent: { conversationId: 'conv-B', explicitTab: 'models' }, content: [] });
  await frame.locator('#home-title').filter({ hasText: 'Plan conv-B' }).waitFor({ state: 'attached' });
  await frame.locator('#btn-scope-conversation').click();
  await frame.locator('#btn-reset-conv-overrides').waitFor({ state: 'visible' });
  await resetAGate.deliver();
  assert.equal(await frame.locator('#btn-reset-conv-overrides').isVisible(), true,
    'delayed reset response from conv-A must not clear conv-B override display');

  // P1-3: Older in-flight loadState for conv-A arriving AFTER a fresh save must NOT revert conv-A's UI
  overrides['conv-A'] = {};
  await notify('ui/notifications/tool-result', { structuredContent: { conversationId: 'conv-A', explicitTab: 'models' }, content: [] });
  await frame.locator('#home-title').filter({ hasText: 'Plan conv-A' }).waitFor({ state: 'attached' });
  const staleLoadGate = setGate('app_get_dashboard_state', 'conv-A', 'stale-load-A');
  await notify('ui/notifications/tool-result', { structuredContent: { conversationId: 'conv-A', explicitTab: 'models' }, content: [] });
  await staleLoadGate.entered;
  await frame.locator('#btn-scope-conversation').click();
  await frame.locator('#btn-approval-auto').click();
  await frame.locator('#btn-reset-conv-overrides').waitFor({ state: 'visible' });
  await staleLoadGate.deliver();
  assert.equal(await frame.locator('#btn-reset-conv-overrides').isVisible(), true,
    'older in-flight dashboard load must not revert a fresh conversation override save');

  // P1-4: Global setting save while bound to overridden conv-B preserves local override & re-fetches merged view
  await notify('ui/notifications/tool-result', { structuredContent: { conversationId: 'conv-B', explicitTab: 'models' }, content: [] });
  await frame.locator('#home-title').filter({ hasText: 'Plan conv-B' }).waitFor({ state: 'attached' });
  await frame.locator('#btn-scope-conversation').click();
  await frame.locator('#btn-reset-conv-overrides').waitFor({ state: 'visible' });
  await frame.locator('#btn-scope-global').click();
  await frame.locator('#btn-approval-auto').click();
  await frame.locator('#btn-approval-auto.active-ok').waitFor();
  await frame.waitForFunction(() => !document.getElementById('btn-scope-conversation').disabled);
  await frame.locator('#btn-scope-conversation').click();
  assert.equal(await frame.locator('#btn-reset-conv-overrides').isVisible(), true,
    'global save while bound must re-fetch merged conversation state and keep local override visible');
});

test('v2.6 P1-5 UI: explicit conversationId: null unbinds & clears planId; declared global surface stays global', async t => {
  // 1. Explicit conversationId: null in aux_pane unbinds and clears selected planId
  const auxHost = await openApp({
    htmlPath,
    locale: 'en',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { conversationId: 'conv-bound', planId: 'plan-bound' } },
    onTool: async (name, args) => {
      assert.equal(name, 'app_get_dashboard_state');
      if (!args.conversationId) {
        return snapshot({
          surface: 'aux_pane',
          boundConversationId: null,
          unboundSession: true,
          settings: { locale: 'en' },
          effectiveSettings: { locale: 'en' },
          globalSettings: { locale: 'en' },
          overrideActive: false,
          overriddenKeys: [],
          catalog: modelsCatalog,
          activePlan: null,
          workerStates: [],
          recentPlans: [],
          conversationPlans: [],
          availableSessions: [],
        });
      }
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-bound',
        unboundSession: false,
        settings: { locale: 'en' },
        effectiveSettings: { locale: 'en' },
        globalSettings: { locale: 'en' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        conversationPlans: [{ id: 'plan-bound', conversationId: 'conv-bound', swarmTitle: 'Bound', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 }],
        recentPlans: [{ id: 'plan-bound', conversationId: 'conv-bound', swarmTitle: 'Bound', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0 }],
        activePlan: { id: 'plan-bound', conversationId: 'conv-bound', swarmTitle: 'Bound', goal: 'Bound Goal', status: 'launched', workers: [{ name: 'w', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }] },
        workerStates: [{ workerName: 'w', status: 'completed', turns: [{ turnIndex: 1, response: 'done' }], recentEvents: [] }],
      });
    },
  });
  t.after(async () => {
    await auxHost.close();
    assert.deepEqual(auxHost.errors, []);
  });

  await auxHost.frame.getByText('Bound Goal', { exact: true }).waitFor();
  await auxHost.notify('ui/notifications/tool-result', { structuredContent: { conversationId: null }, content: [] });
  await auxHost.frame.locator('#aux-unbound-card').waitFor({ state: 'visible' });
  const lastAuxCall = auxHost.calls.filter(c => c.name === 'app_get_dashboard_state').at(-1);
  assert.deepEqual(lastAuxCall.arguments, { surface: 'aux_pane' },
    'explicit conversationId: null must unbind conversation and clear stale planId');

  // 2. Declared global surface must NEVER flip into aux_pane when an incremental notification carries a conversationId
  const globalHost = await openApp({
    htmlPath,
    locale: 'en',
    hostCapabilities: { serverTools: {} },
    onTool: async (name, args) => {
      assert.equal(name, 'app_get_dashboard_state');
      return snapshot({
        surface: 'global',
        boundConversationId: null,
        unboundSession: false,
        settings: { locale: 'en' },
        effectiveSettings: { locale: 'en' },
        globalSettings: { locale: 'en' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        activePlan: null,
        workerStates: [],
        recentPlans: [],
        conversationPlans: [],
      });
    },
  });
  t.after(async () => {
    await globalHost.close();
    assert.deepEqual(globalHost.errors, []);
  });

  await globalHost.frame.locator('#global-console').waitFor({ state: 'visible' });
  await globalHost.notify('ui/notifications/host-context-changed', { surface: 'global' });
  await globalHost.notify('ui/notifications/host-context-changed', { conversationId: 'conv-should-not-flip' });
  await globalHost.notify('ui/notifications/tool-result', {
    structuredContent: { conversationId: 'conv-should-not-flip' },
    content: [],
  });
  await new Promise(r => setTimeout(r, 150));
  assert.equal(await globalHost.frame.locator('#global-console').isVisible(), true);
  assert.equal(
    globalHost.calls.filter(c => c.name === 'app_get_dashboard_state').every(c => c.arguments.surface === 'global'),
    true,
    'declared global surface must remain global and never flip to aux_pane',
  );
});

test('v2.6 P1-7 UI: polling survives transient error while stopping and polls launched plans with pending workers', { timeout: 25_000 }, async t => {
  // 1. Transient error during stopping must NOT kill polling
  let stoppingPollCount = 0;
  let sawErrorPoll = false;
  const hostStopping = await openApp({
    htmlPath,
    locale: 'en',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { conversationId: 'conv-poll-stop', planId: 'p-stop' } },
    onTool: async (name, args) => {
      assert.equal(name, 'app_get_dashboard_state');
      if (!args.conversationId) {
        return snapshot({
          surface: 'aux_pane',
          boundConversationId: null,
          unboundSession: true,
          settings: { locale: 'en' },
          effectiveSettings: { locale: 'en' },
          globalSettings: { locale: 'en' },
          overrideActive: false,
          overriddenKeys: [],
          catalog: modelsCatalog,
          activePlan: null,
          workerStates: [],
          recentPlans: [],
          conversationPlans: [],
          availableSessions: [],
        });
      }
      stoppingPollCount += 1;
      if (stoppingPollCount === 2) {
        sawErrorPoll = true;
        return { isError: true, content: [{ type: 'text', text: 'transient RPC glitch' }] };
      }
      const settled = stoppingPollCount >= 3;
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-poll-stop',
        unboundSession: false,
        settings: { locale: 'en' },
        effectiveSettings: { locale: 'en' },
        globalSettings: { locale: 'en' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        conversationPlans: [{ id: 'p-stop', conversationId: 'conv-poll-stop', swarmTitle: 'Stopping Plan', status: 'launched', workerCount: 1, completedCount: 0, runningCount: settled ? 0 : 1, stoppingCount: settled ? 0 : 1 }],
        recentPlans: [{ id: 'p-stop', conversationId: 'conv-poll-stop', swarmTitle: 'Stopping Plan', status: 'launched', workerCount: 1, completedCount: 0, runningCount: settled ? 0 : 1, stoppingCount: settled ? 0 : 1 }],
        activePlan: { id: 'p-stop', conversationId: 'conv-poll-stop', swarmTitle: 'Stopping Plan', goal: 'Wait for stop', status: 'launched', workers: [{ name: 'w', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }] },
        workerStates: [{ workerName: 'w', status: settled ? 'cancelled' : 'stopping', turns: [], recentEvents: [] }],
      });
    },
  });
  t.after(async () => {
    await hostStopping.close();
    assert.deepEqual(hostStopping.errors, []);
  });
  await hostStopping.frame.getByText('Wait for stop', { exact: true }).waitFor();
  await hostStopping.frame.waitForFunction(
    () => (document.getElementById('home-run-badge-text')?.textContent || '').trim() === 'Stopping',
    undefined,
    { timeout: 5_000 },
  );
  await hostStopping.frame.waitForFunction(
    () => {
      const txt = (document.getElementById('home-run-badge-text')?.textContent || '').trim();
      return txt !== '' && txt !== 'Stopping' && txt !== 'Running' && txt !== 'Ready';
    },
    undefined,
    { timeout: 12_000 },
  );
  assert.equal(sawErrorPoll, true, 'must have injected transient RPC error on poll #2');
  assert.ok(stoppingPollCount >= 3, 'polling must retry after transient RPC error while stopping');

  // 2. Launched plan with pending worker (runningCount: 0) must still poll until completed
  let pendingPollCount = 0;
  const hostPending = await openApp({
    htmlPath,
    locale: 'en',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { conversationId: 'conv-poll-pend', planId: 'p-pend' } },
    onTool: async (name, args) => {
      assert.equal(name, 'app_get_dashboard_state');
      if (!args.conversationId) {
        return snapshot({
          surface: 'aux_pane',
          boundConversationId: null,
          unboundSession: true,
          settings: { locale: 'en' },
          effectiveSettings: { locale: 'en' },
          globalSettings: { locale: 'en' },
          overrideActive: false,
          overriddenKeys: [],
          catalog: modelsCatalog,
          activePlan: null,
          workerStates: [],
          recentPlans: [],
          conversationPlans: [],
          availableSessions: [],
        });
      }
      pendingPollCount += 1;
      const done = pendingPollCount >= 2;
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-poll-pend',
        unboundSession: false,
        settings: { locale: 'en' },
        effectiveSettings: { locale: 'en' },
        globalSettings: { locale: 'en' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        conversationPlans: [{ id: 'p-pend', conversationId: 'conv-poll-pend', swarmTitle: 'Pending Plan', status: 'launched', workerCount: 1, completedCount: done ? 1 : 0, runningCount: 0 }],
        recentPlans: [{ id: 'p-pend', conversationId: 'conv-poll-pend', swarmTitle: 'Pending Plan', status: 'launched', workerCount: 1, completedCount: done ? 1 : 0, runningCount: 0 }],
        activePlan: { id: 'p-pend', conversationId: 'conv-poll-pend', swarmTitle: 'Pending Plan', goal: 'Wait for pending', status: 'launched', workers: [{ name: 'w', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }] },
        workerStates: [{ workerName: 'w', status: done ? 'completed' : 'pending', lastMessage: done ? 'Finished' : '', turns: done ? [{ turnIndex: 1, response: 'Finished' }] : [], recentEvents: [] }],
      });
    },
  });
  t.after(async () => {
    await hostPending.close();
    assert.deepEqual(hostPending.errors, []);
  });
  await hostPending.frame.getByText('Wait for pending', { exact: true }).waitFor();
  await hostPending.frame.waitForFunction(
    () => (document.getElementById('home-run-badge-text')?.textContent || '').trim() === 'Done',
    undefined,
    { timeout: 10_000 },
  );
  assert.ok(pendingPollCount >= 2, 'launched plan with pending worker must poll automatically');
});

test('v2.6 P2 UI: completed picker badge, stable creation-order turns, updatedAt refresh, pre-wrap Notice, UNC file URI & stopping pending toast', { timeout: 20_000 }, async t => {
  const convPlans = [
    // plan-1 was created EARLIER, but edited LATER so it sorts first in activity order -> must stay Turn 1!
    {
      id: 'plan-1',
      conversationId: 'conv-p2-ui',
      swarmTitle: 'Older Plan Edited Recently',
      status: 'launched',
      workerCount: 1,
      completedCount: 1,
      runningCount: 0,
      createdAt: '2026-12-07T04:00:00.000Z',
      updatedAt: '2026-12-07T05:10:00.000Z',
    },
    {
      id: 'plan-2',
      conversationId: 'conv-p2-ui',
      swarmTitle: 'Newer Plan',
      status: 'launched',
      workerCount: 1,
      completedCount: 1,
      runningCount: 0,
      createdAt: '2026-12-07T04:30:00.000Z',
      updatedAt: '2026-12-07T04:30:00.000Z',
    },
  ];
  let workerStatus = 'completed';
  const openedUris = [];
  const host = await openApp({
    htmlPath,
    locale: 'en',
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { conversationId: 'conv-p2-ui', planId: 'plan-1' } },
    onRequest: async (method, params) => {
      if (method === 'com.google.antigravity/toggle-aux-pane') {
        openedUris.push(params.uri);
        return {};
      }
      return undefined;
    },
    onTool: async (name, args) => {
      if (name === 'app_refresh_codex_status') return snapshot({});
      if (name === 'codex_worker_stop') {
        workerStatus = 'stopping';
        return snapshot({
          planId: 'plan-1',
          stopped: [{ workerName: 'builder', status: 'stopping', timedOut: true, wasRunning: true }],
        });
      }
      assert.equal(name, 'app_get_dashboard_state');
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: 'conv-p2-ui',
        unboundSession: false,
        settings: { locale: 'en' },
        effectiveSettings: { locale: 'en' },
        globalSettings: { locale: 'en' },
        overrideActive: false,
        overriddenKeys: [],
        catalog: modelsCatalog,
        conversationPlans: convPlans,
        recentPlans: convPlans,
        activePlan: {
          id: 'plan-1',
          conversationId: 'conv-p2-ui',
          swarmTitle: 'Older Plan Edited Recently',
          goal: 'Verify P2 UI polish',
          cwd: 'C:\\repo',
          status: 'launched',
          workers: [{ name: 'builder', role: 'author', model: 'gpt-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Inspect' }],
        },
        workerStates: [{
          workerName: 'builder',
          status: workerStatus,
          threadId: 'thr-p2',
          lastMessage: 'Done',
          changedFiles: ['\\\\fileserver\\share\\repo\\src\\app.js'],
          turns: [{ turnIndex: 1, ts: '2026-12-07T05:00:00.000Z', completedAt: '2026-12-07T05:01:00.000Z', response: 'Done' }],
          recentEvents: [
            { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T05:00:00.000Z' },
            { type: 'item.completed', text: 'Notice: Line 1\n  indented line 2', ts: '2026-12-07T05:00:10.000Z' },
            { type: 'turn.completed', text: 'Turn completed', ts: '2026-12-07T05:01:00.000Z' },
          ],
        }],
      });
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, []);
  });

  const { frame } = host;
  await frame.getByText('Verify P2 UI polish', { exact: true }).waitFor();

  // 1. Completed badge (not [Running]) + stable creation-order turn numbering
  const opt1Before = await frame.locator('#conv-plan-select option[value="plan-1"]').textContent();
  const opt2Text = await frame.locator('#conv-plan-select option[value="plan-2"]').textContent();
  assert.match(opt1Before, /Turn 1/, `older plan edited recently must remain Turn 1, got: ${opt1Before}`);
  assert.match(opt2Text, /Turn 2/, `newer plan must remain Turn 2, got: ${opt2Text}`);
  assert.match(opt1Before, /Completed/, `completed launched plan must show Completed badge, got: ${opt1Before}`);
  assert.doesNotMatch(opt1Before, /Running/, `completed launched plan must NOT show Running, got: ${opt1Before}`);

  // 2. Picker updatedAt refresh updates displayed time even when order/counts stay unchanged
  convPlans[0].updatedAt = '2026-12-07T05:45:00.000Z';
  await frame.locator('#btn-refresh').click();
  await frame.waitForFunction(
    prev => document.querySelector('#conv-plan-select option[value="plan-1"]')?.textContent !== prev,
    opt1Before,
  );

  // 3. F2 Notice label has white-space: pre-wrap
  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="builder"]').click();
  const warnLabel = frame.locator('.step-card.is-warn .step-label').first();
  await warnLabel.waitFor({ state: 'visible' });
  const wsStyle = await warnLabel.evaluate(el => getComputedStyle(el).whiteSpace);
  assert.equal(wsStyle, 'pre-wrap', 'Notice step label must use white-space: pre-wrap');

  // 4. UNC path preservation when opening changed file pill (must NOT prepend cwd C:\repo)
  const fileBtn = frame.locator('button[data-open-file]').first();
  await fileBtn.waitFor({ state: 'visible' });
  await fileBtn.click();
  const uncToast = frame.getByRole('status').filter({ hasText: '\\\\fileserver\\share\\repo\\src\\app.js' }).last();
  await uncToast.waitFor({ state: 'visible' });
  const uncToastText = await uncToast.textContent();
  assert.ok(uncToastText.includes('\\\\fileserver\\share\\repo\\src\\app.js'),
    `UNC path must be preserved intact, got: ${uncToastText}`);
  assert.doesNotMatch(uncToastText, /C:\\repo/i,
    `UNC path must NOT be prefixed with cwd, got: ${uncToastText}`);

  // 5. Stopping timeout toast shows Stopping status (NOT "Stopped @builder")
  workerStatus = 'running';
  await frame.locator('#btn-refresh').click();
  await frame.locator('#btn-single-stop-arm').waitFor({ state: 'visible' });
  await frame.locator('#btn-single-stop-arm').click();
  await frame.locator('#btn-single-stop-yes').click();
  await frame.getByText('Stopping', { exact: true }).first().waitFor();
  const toasts = await frame.locator('[role="status"]').allTextContents();
  assert.equal(toasts.some(txt => txt.includes('Stopped @builder')), false,
    `timed-out stop must NOT show Stopped @builder toast, got: ${JSON.stringify(toasts)}`);
  assert.equal(toasts.some(txt => /Stopping/i.test(txt)), true,
    `timed-out stop must show Stopping toast, got: ${JSON.stringify(toasts)}`);
});
