import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchTestBrowser, openApp, openSidecarApp } from './helpers/browser-host.mjs';
import { isolateGitEnvironment } from './helpers/git-environment.mjs';
import { setupWorktrees } from './helpers/worktree-fixture.mjs';

isolateGitEnvironment();

const testsDir = fileURLToPath(new URL('./', import.meta.url));
const repoRoot = path.resolve(testsDir, '..');
const root = path.resolve(process.env.SWARM_E2E_ROOT || repoRoot);
const uiDir = process.env.SWARM_E2E_UI_DIR || path.join(root, 'ui');
const requireFromPlugin = createRequire(path.join(root, 'package.json'));
const { Client } = requireFromPlugin('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = requireFromPlugin('@modelcontextprotocol/sdk/inMemory.js');

const { createCodexSwarmServer } = await import(pathToFileURL(path.join(root, 'src/server.mjs')));
const { createCodexSwarmSidecarBridge, PlanAutoWakeManager } = await import(
  pathToFileURL(path.join(root, 'sidecars/codex_swarm_board/main.mjs'))
);

const threadId = '00000000-1111-4222-8333-000000000273';
const sampleWorker = {
  name: 'reviewer',
  role: 'reviewer',
  model: 'gpt-5.3-codex',
  reasoningEffort: 'medium',
  workspace: 'inherit',
  sandbox: 'read-only',
  task: 'Read the fixture',
};

let sharedBrowser = null;
async function getBrowser() {
  if (!sharedBrowser) {
    sharedBrowser = await launchTestBrowser();
  }
  return sharedBrowser;
}
test.after(async () => {
  if (sharedBrowser) {
    await sharedBrowser.close();
    sharedBrowser = null;
  }
});

// =========================================================================
// B1: Conversation-scoped reclaim (both dirty force-clean & safe reclaim)
// =========================================================================
test('B1: Sidecar force-clean & safe reclaim strictly match bound conversation scope and stats', { timeout: 25_000 }, async (t) => {
  const { plan, cwd, spaces, prepare, state, store } = setupWorktrees(t, [
    ['current-dirty', 'branch'],
    ['current-clean', 'branch'],
  ]);
  const otherDirtyWorker = { name: 'unrelated-dirty', workspace: 'branch' };
  const otherCleanWorker = { name: 'unrelated-clean', workspace: 'branch' };
  const otherPlan = store.createPlan({
    workers: [otherDirtyWorker, otherCleanWorker],
    cwd,
    conversationId: 'other-conversation',
    approvalMode: 'auto',
  });
  store.markPlanLaunched(otherPlan.id);
  const otherDirtySpace = prepare(otherDirtyWorker, otherPlan);
  const otherCleanSpace = prepare(otherCleanWorker, otherPlan);

  const currentDirtyFile = path.join(spaces['current-dirty'].workingDirectory, 'uncommitted.txt');
  const otherDirtyFile = path.join(otherDirtySpace.workingDirectory, 'uncommitted.txt');
  fs.writeFileSync(currentDirtyFile, 'current conversation work');
  fs.writeFileSync(otherDirtyFile, 'unrelated conversation work');
  state('current-dirty', {});
  state('current-clean', {});
  store.upsertWorkerState(otherPlan.id, otherDirtyWorker.name, { ...otherDirtySpace, status: 'completed' });
  store.upsertWorkerState(otherPlan.id, otherCleanWorker.name, { ...otherCleanSpace, status: 'completed' });
  store.updateSettings({ locale: 'en' });

  const bridge = await createCodexSwarmSidecarBridge({
    pluginRoot: root,
    dataDir: store.dataDir,
    disableScheduler: true,
    deleteSessionFn: () => ({ ok: true }),
  });

  let app;
  try {
    const conversationId = plan.conversationId;
    app = await openSidecarApp({
      htmlPath: path.join(uiDir, 'app.html'),
      conversationId,
      browser: await getBrowser(),
      onTool: (name, args) => bridge.handleToolCall({ name, arguments: args, conversationId }),
    });
    const { frame } = app;
    await frame.locator('#btn-open-settings').click();
    await frame.locator('#btn-toggle-reclaim').click();
    await frame.locator('#rc-btn-dirty').click();
    const confirmation = await frame.locator('#rc-confirm-box').innerText();
    const count = Number(confirmation.match(/(\d+) worktree\(s\) have/)?.[1]);
    assert.equal(count, 1, `Expected confirmation count 1 for current conversation, got: ${confirmation}`);
    assert.equal(fs.existsSync(currentDirtyFile) && fs.existsSync(otherDirtyFile), true);

    // 1. Dirty-only force clean must delete ONLY current conversation's dirty worktree
    await frame.locator('#rc-do-dirty').click();
    await frame.getByRole('status').filter({ hasText: 'Reclaimed:' }).waitFor();
    assert.equal(fs.existsSync(currentDirtyFile), false, 'current conversation dirty worktree should be removed');
    assert.equal(fs.existsSync(otherDirtyFile), true, 'other conversation dirty worktree must stay untouched');
    assert.equal(fs.readFileSync(otherDirtyFile, 'utf8'), 'unrelated conversation work');
    assert.ok(store.getPlan(plan.id) && store.getPlan(otherPlan.id), 'dirty-only cleanup preserves plan histories');

    // 2. Safe reclaim from current conversation must NOT delete other conversation's clean worktree or plan
    await frame.locator('#rc-btn-safe').click();
    await frame.locator('#rc-do-safe').click();
    await frame.getByRole('status').filter({ hasText: 'Reclaimed:' }).last().waitFor();
    assert.equal(fs.existsSync(spaces['current-clean'].worktreePath), false, 'current conversation clean worktree should be removed');
    assert.equal(fs.existsSync(otherCleanSpace.worktreePath), true, 'other conversation clean worktree must stay untouched');
    assert.ok(store.getPlan(otherPlan.id), 'other conversation plan must stay intact');

    // Post-reclaim stats returned by codex_reclaim_resources must also remain conversation-scoped (0 dirty, not other conv's 1)
    const reclaimRes = await bridge.handleToolCall({
      name: 'codex_reclaim_resources',
      arguments: { forceAllFinished: true, forceDirtyWorktrees: false },
      conversationId,
    });
    assert.equal(reclaimRes.isError, false);
    assert.equal(reclaimRes.structuredContent.reclaimStats.dirtyWorktrees, 0);
  } finally {
    try {
      await app?.close();
      if (app) assert.deepEqual(app.errors, []);
    } finally {
      await bridge.close();
    }
  }
});

// =========================================================================
// B2, B3, B4, B7, B8: Sidecar auto-wake registration, scan, replay & race
// =========================================================================
async function createWakeFixture(t) {
  const dataDir = fs.mkdtempSync(path.join(testsDir, '.wake-v273-'));
  const finish = Promise.withResolvers();
  const createThread = () => ({
    id: threadId,
    runStreamed: async () => ({
      events: (async function* () {
        yield { type: 'thread.started', thread_id: threadId };
        await finish.promise;
        yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
      })(),
    }),
  });
  const { store, server, runner } = createCodexSwarmServer({
    dataDir,
    pluginRoot: root,
    disableScheduler: true,
    modelsCachePath: path.join(dataDir, 'fixture-models.json'),
    createCodexClient: () => ({ startThread: createThread, resumeThread: createThread }),
  });
  store.writeSidecarHeartbeat({ instanceId: 'wake-v273' });
  assert.equal(store.isSidecarAutoWakeAlive().alive, true);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'wake-v273', version: '1' });
  const managers = [];
  t.after(async () => {
    for (const manager of managers) manager.close();
    finish.resolve();
    try {
      if (runner.activeRuns.size > 0) await runner.shutdownAll();
      await client.close();
      await server.close();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const createPlan = (conversationId = 'conv-wake', approvalMode = 'auto') =>
    store.createPlan({ conversationId, approvalMode, cwd: dataDir, workers: [sampleWorker] });
  const settle = (plan) => {
    store.markPlanLaunched(plan.id);
    store.upsertWorkerState(plan.id, sampleWorker.name, {
      status: 'completed',
      workingDirectory: dataDir,
      threadId,
      turns: [{ turnIndex: 1, response: 'Fixture complete' }],
    });
  };
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, `${name}: ${JSON.stringify(response.content)}`);
    return response;
  };
  const createManager = (options = {}) => {
    const messages = [];
    const manager = new PlanAutoWakeManager({
      store,
      scanIntervalMs: 60_000,
      sendMessageFn: async (conversationId) => {
        messages.push(conversationId);
      },
      ...options,
    });
    managers.push(manager);
    return { manager, messages };
  };
  return { store, createPlan, settle, call, createManager };
}

function assertManualWait(response) {
  const note = response.content[0].text;
  assert.deepEqual(
    {
      available: response.structuredContent.autoWakeAvailable,
      offersWait: /codex_swarm_wait/.test(note) && !/do NOT loop/.test(note),
      endsTurn: /END YOUR TURN IMMEDIATELY/.test(note),
    },
    { available: false, offersWait: true, endsTurn: false },
    note,
  );
}

test('B4: older armed plan wakes beyond 50-plan draft window and survives a corrupt sibling plan JSON', async (t) => {
  const { store, createPlan, settle, createManager } = await createWakeFixture(t);
  const old = createPlan('conv-old');
  settle(old);
  const earlier = Date.now() - 60 * 60 * 1000;
  const armed = store.armPlanAutoWake(old.id, { nowMs: earlier });
  fs.writeFileSync(
    store.planPath(old.id),
    JSON.stringify({ ...armed, updatedAt: new Date(earlier).toISOString() }),
  );
  for (let i = 0; i < 49; i++) createPlan('', 'confirm');
  const recent = createPlan('conv-recent');
  settle(recent);
  store.armPlanAutoWake(recent.id);
  // Inject a corrupt sibling plan JSON to verify resilient scanning does not stall healthy wakes
  fs.writeFileSync(path.join(store.plansDir, 'plan_corrupt_sibling.json'), '{broken-json');

  const { manager, messages } = createManager();
  await manager.scanNow();
  assert.deepEqual(messages.sort(), ['conv-old', 'conv-recent']);
});

test('B7: replaying codex_swarm_run after wait collects every result does not rearm or wake', async (t) => {
  const { store, createPlan, settle, call, createManager } = await createWakeFixture(t);
  const plan = createPlan();
  settle(plan);
  store.armPlanAutoWake(plan.id);
  const waited = await call('codex_swarm_wait', { planId: plan.id, timeoutSec: 1 });
  assert.equal(waited.structuredContent.settled, true);
  assert.equal(store.getPlan(plan.id).autoWake.armed, false);

  const { manager, messages } = createManager();
  const replay = await call('codex_swarm_run', { planId: plan.id });
  assert.equal(replay.structuredContent.settled, true);
  assert.equal(replay.structuredContent.autoWakeAvailable, false);
  await manager.scanNow();
  assert.deepEqual(messages, [], 'collected result must not re-arm or generate a duplicate wake');
});

test('B8: collecting a settled plan during async project lookup cancels its pending wake', { timeout: 10_000 }, async (t) => {
  const { store, createPlan, settle, call, createManager } = await createWakeFixture(t);
  const plan = createPlan();
  settle(plan);
  store.armPlanAutoWake(plan.id);
  const lookupStarted = Promise.withResolvers();
  const metadata = Promise.withResolvers();
  const { manager, messages } = createManager({
    getConversationMetadataFn: () => {
      lookupStarted.resolve();
      return metadata.promise;
    },
  });
  const scan = manager.scanNow();
  try {
    await lookupStarted.promise;
    const waited = await call('codex_swarm_wait', { planId: plan.id, timeoutSec: 1 });
    assert.equal(waited.structuredContent.settled, true);
    assert.equal(store.getPlan(plan.id).autoWake.armed, false);
  } finally {
    metadata.resolve({ projectId: 'audit-project' });
    await scan;
  }
  assert.deepEqual(messages, []);
});

test('B2: healthy Sidecar does not advertise auto-wake for a plan without a conversationId', async (t) => {
  const { store, createPlan, call } = await createWakeFixture(t);
  const plan = createPlan('');
  const response = await call('codex_swarm_run', { planId: plan.id });
  assert.equal(response.structuredContent.settled, false);
  assert.equal(store.getPlan(plan.id).autoWake?.armed === true, false);
  assertManualWait(response);
});

for (const [tool, args] of [
  ['codex_swarm_run', {}],
  ['codex_plan_approve', { decision: 'approve', actor: 'user', launch: true }],
  ['codex_worker_send', { workerName: sampleWorker.name, message: 'Review the next fixture' }],
]) {
  test(`B3: ${tool} reports manual wait when auto-wake registration fails`, async (t) => {
    const { store, createPlan, settle, call } = await createWakeFixture(t);
    const plan = createPlan('conv-wake', tool === 'codex_plan_approve' ? 'confirm' : 'auto');
    if (tool === 'codex_worker_send') settle(plan);
    const arm = t.mock.method(store, 'armPlanAutoWake', () => {
      throw Object.assign(new Error('fixture could not persist auto-wake'), { code: 'EIO' });
    });
    const response = await call(tool, { planId: plan.id, ...args });
    assert.equal(arm.mock.callCount(), 1);
    assert.equal(store.getPlan(plan.id).autoWake?.armed === true, false);
    assert.match(String(response.structuredContent.autoWakeError || ''), /could not persist auto-wake/);
    assertManualWait(response);
  });
}

// =========================================================================
// B5, B9, B12 (approval card): reject-fail dirty retention, empty approve
// guard, drawer focus return, non-interrupting notify, model focus retention
// =========================================================================
async function mountApprovalCard(t, { onRequest, onTool } = {}) {
  const models = [
    { slug: 'model-a', displayName: 'Model A', supportedEfforts: ['medium', 'high'] },
    { slug: 'model-b', displayName: 'Model B', supportedEfforts: ['medium', 'xhigh'] },
  ];
  const plan = {
    id: 'approval-v273',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'Audit V273',
    updatedAt: '2026-12-07T00:00:00.000Z',
    workers: [
      {
        name: 'reviewer',
        model: 'model-a',
        reasoningEffort: 'medium',
        workspace: 'inherit',
        task: 'Original task',
      },
    ],
  };
  const app = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser: await getBrowser(),
    toolResult: { structuredContent: { plan } },
    onRequest,
    onTool: async (name, args) => {
      if (onTool) {
        const custom = await onTool(name, args, plan, models);
        if (custom !== undefined) return custom;
      }
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: plan,
            settings: { locale: 'en', modelSelectionMode: 'agent_auto' },
            catalog: { allModels: models, groups: [{ models }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        return { structuredContent: { status: plan.status, updatedAt: plan.updatedAt, locale: 'en' } };
      }
      if (name === 'codex_plan_update') {
        plan.workers = args.workers;
        plan.updatedAt = '2026-12-07T00:01:00.000Z';
        return { structuredContent: { plan } };
      }
      if (name === 'codex_plan_approve' && args.decision === 'approve') {
        plan.status = 'launched';
        return { structuredContent: { plan } };
      }
      return { isError: true, content: [{ type: 'text', text: `Unexpected ${name}` }] };
    },
  });
  t.after(async () => {
    await app.close();
    assert.deepEqual(app.errors, []);
  });
  await app.frame.locator('#btn-approve-launch').waitFor();
  return { ...app, plan };
}

test('B5: failed reject keeps dirty draft so subsequent approve flushes edits before launch', async (t) => {
  let rejectFailedOnce = false;
  let savedTask = null;
  let launchedTask = null;
  const { frame, calls } = await mountApprovalCard(t, {
    onTool: async (name, args, plan) => {
      if (name === 'codex_plan_update') {
        savedTask = args.workers[0].task;
        plan.workers = args.workers;
        plan.updatedAt = '2026-12-07T00:01:00.000Z';
        return { structuredContent: { plan } };
      }
      if (name === 'codex_plan_approve' && args.decision === 'cancel') {
        rejectFailedOnce = true;
        return { isError: true, content: [{ type: 'text', text: 'Transient reject failure' }] };
      }
      if (name === 'codex_plan_approve' && args.decision === 'approve') {
        launchedTask = plan.workers[0].task;
        plan.status = 'launched';
        return { structuredContent: { plan } };
      }
      return undefined;
    },
  });

  await frame.locator('[data-action="toggle-task"]').click();
  await frame.locator('[data-field="task"]').fill('Edited task that must not be lost');
  // Immediately click Reject & Confirm before debounced autosave fires
  await frame.locator('#btn-reject-toggle').click();
  await frame.locator('#btn-reject-submit').click();
  await frame.locator('.card-action-err').waitFor();
  assert.equal(rejectFailedOnce, true);

  // Now click Approve & Launch -> MUST save edited task before approving!
  await frame.locator('#btn-approve-launch').click();
  await frame.locator('.inline-dialog.readonly').waitFor();
  assert.equal(savedTask, 'Edited task that must not be lost');
  assert.equal(launchedTask, 'Edited task that must not be lost');
  assert.ok(calls.some((c) => c.name === 'codex_plan_update'));
});

test('B9: empty approve response without authoritative confirmation does not lock or wake coordinator', async (t) => {
  const { frame, messages } = await mountApprovalCard(t, {
    onTool: async (name, args) => {
      if (name === 'codex_plan_approve' && args.decision === 'approve') {
        return { content: [] }; // empty response, plan.status on server is still awaiting_approval
      }
      return undefined;
    },
  });
  await frame.locator('#btn-approve-launch').click();
  await frame.locator('.card-action-err').waitFor();
  assert.equal(await frame.locator('#btn-approve-launch').isVisible(), true, 'card must remain unlocked');
  assert.deepEqual(messages, [], 'must not wake coordinator without confirmed launch');
});

test('B12 approval-card: drawer focus return, non-interrupting late notify & model-select focus retention', async (t) => {
  // Part 1: Model change retains keyboard focus + Cancel drawer returns focus to Reject button
  const card1 = await mountApprovalCard(t);
  const modelSel = card1.frame.locator('[data-field="model"][data-idx="0"]');
  await modelSel.focus();
  await modelSel.selectOption('model-b');
  const activeField = await card1.frame.evaluate(
    () => `${document.activeElement?.dataset?.field || ''}:${document.activeElement?.dataset?.idx || ''}`,
  );
  assert.equal(activeField, 'model:0', 'changing model must preserve keyboard focus on the select');

  await card1.frame.locator('#btn-reject-toggle').press('Enter');
  await card1.frame.locator('#reject-feedback-input:focus').waitFor();
  await card1.frame.locator('#btn-reject-cancel').press('Enter');
  assert.equal(await card1.frame.locator('#reject-drawer-acc').evaluate((el) => el.inert), true);
  assert.equal(
    await card1.frame.evaluate(() => document.activeElement?.id || document.activeElement?.tagName),
    'btn-reject-toggle',
  );

  // Part 2: Late approval notification response does not interrupt a pointer press on a brief
  const notify = Promise.withResolvers();
  const card2 = await mountApprovalCard(t, {
    onRequest: (method) => (method === 'ui/message' ? notify.promise : undefined),
  });
  try {
    await card2.frame.locator('#btn-approve-launch').click();
    await card2.frame.locator('#btn-toggle-roster').click();
    await card2.frame.waitForFunction(() => {
      const acc = document.getElementById('inline-roster-acc');
      const briefEl = document.querySelector('[data-action="toggle-task"]');
      if (!acc || !briefEl) return false;
      const a = acc.getBoundingClientRect();
      const b = briefEl.getBoundingClientRect();
      return a.height > 0 && b.bottom <= a.bottom + 1;
    });
    const brief = card2.frame.locator('[data-action="toggle-task"]');
    await brief.hover();
    await card2.page.mouse.down();
    try {
      notify.resolve({ isError: true });
      await card2.frame.locator('#btn-retry-notify').waitFor();
    } finally {
      await card2.page.mouse.up();
    }
    assert.equal(await brief.getAttribute('aria-expanded'), 'true');
  } finally {
    notify.resolve({ isError: true });
  }
});

// =========================================================================
// B6, B10, B11, B12 (app.js): context-switch confirm revocation, Sidecar
// rev rollback/503 retry, chronological aggregate Feed, Graph pointercancel
// & focus preservation
// =========================================================================
test('B6: switching conversation revokes open reclaim confirmation immediately', async (t) => {
  const convBDashboard = Promise.withResolvers();
  const app = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-A',
    browser: await getBrowser(),
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        if (args.conversationId === 'conv-B') {
          return convBDashboard.promise;
        }
        return {
          structuredContent: {
            surface: 'aux_pane',
            boundConversationId: 'conv-A',
            settings: { locale: 'en' },
            catalog: { groups: [], allModels: [] },
            activePlan: { id: 'plan-A', swarmTitle: 'Plan A', status: 'launched', workers: [] },
            workerStates: [],
            recentPlans: [],
            reclaimStats: { dirtyWorktrees: 1, reclaimableWorktrees: 1, reclaimableSessions: 1 },
          },
        };
      }
      assert.fail(`Reclaim must not be invoked during/after conversation switch: ${name}`);
    },
  });
  t.after(async () => {
    convBDashboard.resolve({
      structuredContent: {
        surface: 'aux_pane',
        boundConversationId: 'conv-B',
        settings: { locale: 'en' },
        catalog: { groups: [], allModels: [] },
        activePlan: null,
        workerStates: [],
        recentPlans: [],
        reclaimStats: { dirtyWorktrees: 0, reclaimableWorktrees: 0, reclaimableSessions: 0 },
      },
    });
    await app.close();
    assert.deepEqual(app.errors, []);
  });

  await app.frame.locator('#btn-open-settings').click();
  await app.frame.locator('#btn-toggle-reclaim').click();
  await app.frame.locator('#rc-btn-safe').click();
  await app.frame.locator('#rc-do-safe').waitFor({ state: 'visible' });

  // Switch conversation while Conv B dashboard is still delayed in-flight
  await app.emitConversationChange('conv-B');
  assert.equal(await app.frame.locator('#rc-do-safe').count(), 0, 'stale confirm button must be removed immediately');
  assert.equal(await app.frame.locator('#rc-confirm-acc').evaluate((el) => el.inert), true);
  assert.equal(app.calls.filter((c) => c.name === 'codex_reclaim_resources').length, 0);
});

test('B10: Sidecar idle board resyncs on rev rollback (100 -> 1) and retries after 503 failure', { timeout: 15_000 }, async (t) => {
  let currentRev = 100;
  let title = 'Initial V100';
  let failNextDashboard = false;
  let dashboardCalls = 0;

  const app = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-rev',
    browser: await getBrowser(),
    onRev: () => ({ status: 200, body: { rev: currentRev, kind: 'plans' } }),
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        dashboardCalls++;
        if (failNextDashboard) {
          failNextDashboard = false;
          return { __httpStatus: 503, isError: true, content: [{ type: 'text', text: '503 temporary' }] };
        }
        return {
          structuredContent: {
            surface: 'aux_pane',
            boundConversationId: 'conv-rev',
            settings: { locale: 'en' },
            catalog: { groups: [], allModels: [] },
            activePlan: {
              id: 'plan-rev',
              swarmTitle: title,
              goal: title,
              status: 'launched',
              workers: [{ name: 'w1', model: 'm1', reasoningEffort: 'high', task: 't' }],
            },
            workerStates: [{ workerName: 'w1', status: 'completed', turns: [{ turnIndex: 1, response: title }] }],
            recentPlans: [],
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await app.close();
    assert.deepEqual(app.errors, []);
  });

  await app.frame.getByText('Initial V100').first().waitFor();
  // Wait for baseline rev=100 to be observed
  await app.page.waitForTimeout(1400);

  // 1. Simulate Sidecar restart rev rollback: 100 -> 1
  title = 'After Restart V1';
  currentRev = 1;
  await app.frame.getByText('After Restart V1').first().waitFor({ timeout: 5000 });

  // 2. Simulate rev advance 1 -> 2 where first dashboard fetch returns 503 on an idle board -> must retry & converge
  title = 'Recovered After 503 V2';
  failNextDashboard = true;
  currentRev = 2;
  await app.frame.getByText('Recovered After 503 V2').first().waitFor({ timeout: 6000 });
  assert.ok(dashboardCalls >= 4);
});

test('B11 & B12 (app.js): aggregate Feed sorts chronologically, Graph keeps focus on token ticks & ignores pointercancel', async (t) => {
  let tokenCount = 100;
  let currentRev = 1;
  const makeState = () => ({
    surface: 'aux_pane',
    boundConversationId: 'conv-ui',
    settings: { locale: 'en' },
    catalog: { groups: [], allModels: [] },
    activePlan: {
      id: 'plan-ui',
      swarmTitle: 'UI Polish',
      goal: 'Verify Feed & Graph',
      status: 'launched',
      workers: [
        { name: 'later-worker', model: 'm1', reasoningEffort: 'high', task: 'Runs later' },
        { name: 'earlier-worker', model: 'm1', reasoningEffort: 'high', task: 'Runs earlier' },
      ],
    },
    workerStates: [
      {
        workerName: 'later-worker',
        status: 'running',
        usage: { input_tokens: tokenCount, output_tokens: 50 },
        turns: [{ turnIndex: 1, ts: '2026-12-07T10:00:00.000Z', response: 'LATER_1000_MSG' }],
      },
      {
        workerName: 'earlier-worker',
        status: 'completed',
        usage: { input_tokens: 80, output_tokens: 20 },
        turns: [{ turnIndex: 1, ts: '2026-12-07T09:00:00.000Z', response: 'EARLIER_0900_MSG' }],
      },
    ],
    recentPlans: [],
  });

  const app = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-ui',
    viewport: { width: 720, height: 840 },
    browser: await getBrowser(),
    onRev: () => ({ status: 200, body: { rev: currentRev, kind: 'workers' } }),
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return { structuredContent: makeState() };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await app.close();
    assert.deepEqual(app.errors, []);
  });

  // 1. B11: Aggregate Feed must place 09:00 turn ABOVE 10:00 turn
  await app.frame.locator('[data-subview="feed"]').click();
  await app.frame.getByText('EARLIER_0900_MSG').waitFor();
  const feedText = await app.frame.locator('#board-stream').innerText();
  assert.ok(
    feedText.indexOf('EARLIER_0900_MSG') < feedText.indexOf('LATER_1000_MSG'),
    `Expected chronological order (09:00 before 10:00), got:\n${feedText}`,
  );

  // 2. B12 Graph: pointercancel must NOT navigate away from Graph, and token tick must preserve focused node
  await app.frame.locator('[data-subview="graph"]').click();
  const node = app.frame.locator('[data-hive-node="later-worker"]');
  await node.waitFor({ state: 'visible' });
  await node.focus();
  assert.equal(
    await app.frame.evaluate(() => document.activeElement?.dataset?.hiveNode),
    'later-worker',
  );

  // Dispatch pointerdown + pointercancel -> must remain on Graph tab (not jump to Feed)
  await node.evaluate((el) => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, clientX: 100, clientY: 100 }));
    el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, cancelable: true, pointerId: 1 }));
  });
  assert.equal(await app.frame.locator('#pane-graph').isVisible(), true, 'pointercancel must not trigger worker navigation');

  // Advance token count via poll refresh -> node DOM element & focus must be preserved in-place
  await node.evaluate((el) => { el.__identityMarker = 'kept-alive'; });
  tokenCount = 9999;
  currentRev = 2;
  await app.page.waitForFunction(
    () => document.querySelector('[data-hive-node="later-worker"] .hive-tooltip')?.textContent?.includes('10.0k'),
    null,
    { timeout: 5000 },
  );
  const kept = await app.frame.evaluate(() => ({
    focused: document.activeElement?.dataset?.hiveNode || null,
    sameElement: document.querySelector('[data-hive-node="later-worker"]')?.__identityMarker || null,
  }));
  assert.deepEqual(kept, { focused: 'later-worker', sameElement: 'kept-alive' });
});

// =========================================================================
// B13: Cross-file version consistency check
// =========================================================================
test('B13: package.json, plugin.json, mcp_config.json, sources, CSS and READMEs share one version', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mcp_config.json'), 'utf8'));
  const ver = pkg.version;
  assert.match(ver, /^\d+\.\d+\.\d+$/);
  assert.equal(plugin.version, ver, 'plugin.json version mismatch');

  const mcpArgs = mcpCfg.mcpServers?.codex_swarm?.args || [];
  assert.ok(mcpArgs.includes(`--plugin-version=${ver}`), `mcp_config.json missing --plugin-version=${ver}`);

  for (const [relPath, re] of [
    ['src/server.mjs', new RegExp(`version:\\s*'${ver.replaceAll('.', '\\.')}'`)],
    ['src/codex-status.mjs', new RegExp(`version:\\s*'${ver.replaceAll('.', '\\.')}'`)],
    ['ui-src/app.js', new RegExp(`version:\\s*'${ver.replaceAll('.', '\\.')}'`)],
    ['ui-src/approval-card.js', new RegExp(`version:\\s*'${ver.replaceAll('.', '\\.')}'`)],
    ['ui-src/tokens.css', new RegExp(`Codex Swarm v${ver.replaceAll('.', '\\.')}`)],
    ['README.md', new RegExp(`v${ver.replaceAll('.', '\\.')}`)],
    ['README.en.md', new RegExp(`v${ver.replaceAll('.', '\\.')}`)],
  ]) {
    const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
    assert.match(content, re, `${relPath} does not match version ${ver}`);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8'), /2\.7\.1/);
  assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, 'README.en.md'), 'utf8'), /2\.7\.1/);
});
