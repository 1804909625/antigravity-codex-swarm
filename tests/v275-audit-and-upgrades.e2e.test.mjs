import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
const { CodexSwarmStore } = await import(pathToFileURL(path.join(root, 'src/store.mjs')));
const { CodexSwarmRunner } = await import(pathToFileURL(path.join(root, 'src/codex-runner.mjs')));
const { resolveAgentAllowedPool, resolveWorkerDraft } = await import(
  pathToFileURL(path.join(root, 'src/router.mjs'))
);
const { PlanAutoWakeManager } = await import(
  pathToFileURL(path.join(root, 'sidecars/codex_swarm_board/main.mjs'))
);

const sampleModel = {
  slug: 'gpt-5.3-codex',
  displayName: 'GPT-5.3 Codex',
  visibility: 'list',
  defaultReasoningLevel: 'high',
  supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  serviceTiers: [
    { id: 'default', name: 'Default' },
    { id: 'priority', name: 'Priority' },
  ],
};

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeFakeModelsCache(dir) {
  const cachePath = path.join(dir, 'models_cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      client_version: '0.117.0-test',
      models: [
        {
          slug: 'gpt-5.3-codex',
          display_name: 'GPT-5.3 Codex',
          visibility: 'list',
          default_reasoning_level: 'high',
          supported_reasoning_levels: [
            { effort: 'low' },
            { effort: 'medium' },
            { effort: 'high' },
            { effort: 'xhigh' },
          ],
          service_tiers: [
            { id: 'default', label: 'Default' },
            { id: 'priority', label: 'Priority' },
          ],
        },
        {
          slug: 'gpt-5.4',
          display_name: 'GPT-5.4',
          visibility: 'list',
          default_reasoning_level: 'high',
          supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
          service_tiers: [
            { id: 'default', label: 'Default' },
            { id: 'priority', label: 'Priority' },
          ],
        },
      ],
    }),
  );
  return cachePath;
}

async function createMcpHarness(t, opts = {}) {
  const dir = opts.dir || makeTempDir(t, 'codex-swarm-v275-');
  const dataDir = opts.dataDir || path.join(dir, 'data');
  const cachePath = opts.modelsCachePath || makeFakeModelsCache(dir);
  const bundle = createCodexSwarmServer({
    dataDir,
    pluginRoot: root,
    modelsCachePath: cachePath,
    disableScheduler: true,
    deleteSessionFn: opts.deleteSessionFn || (() => ({ ok: true })),
    createCodexClient: opts.createCodexClient,
    nowFn: opts.nowFn,
    isSidecarBridge: Boolean(opts.isSidecarBridge),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await bundle.server.connect(serverTransport);
  const client = new Client({ name: 'v275-test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    try {
      await bundle.runner.shutdownAll();
    } catch {
      // ignore
    }
    try {
      await client.close();
    } catch {
      // ignore
    }
    try {
      await bundle.server.close();
    } catch {
      // ignore
    }
  });
  return {
    dir,
    dataDir,
    cachePath,
    bundle,
    client,
    call: (name, args = {}, options = undefined) =>
      client.callTool({ name, arguments: args }, undefined, options),
  };
}

let sharedBrowser = null;
async function getBrowser() {
  if (!sharedBrowser) sharedBrowser = await launchTestBrowser();
  return sharedBrowser;
}
test.after(async () => {
  if (sharedBrowser) {
    await sharedBrowser.close();
    sharedBrowser = null;
  }
});

// =========================================================================
// 1. V1 + V2 + V14: Conversation reclaim draft protection, blank planId fail-closed, preview parity
// =========================================================================
test('V1+V2+V14: conversation reclaim keeps fresh drafts, blank planId fails closed, preview matches abandoned zero-worker count', async (t) => {
  let fakeNow = Date.parse('2026-12-07T12:00:00.000Z');
  const { bundle, call, dir } = await createMcpHarness(t, { nowFn: () => fakeNow });
  const cid = 'conv-v1-v2-v14';
  const w = {
    name: 'worker-a',
    role: 'reviewer',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    workspace: 'inherit',
    sandbox: 'read-only',
    task: 'Check files',
  };

  // Fresh awaiting_approval & unlaunched approved drafts in the same conversation
  const freshAwaiting = bundle.store.createPlan({
    swarmTitle: 'Fresh Awaiting',
    goal: 'Keep me',
    approvalMode: 'confirm',
    workers: [w],
    cwd: dir,
    conversationId: cid,
  });
  const freshApproved = bundle.store.createPlan({
    swarmTitle: 'Fresh Approved',
    goal: 'Keep me too',
    approvalMode: 'auto',
    workers: [w],
    cwd: dir,
    conversationId: cid,
  });
  // Abandoned 0-worker launched plan older than 200h (past 168h default TTL)
  const abandonedOld = bundle.store.createPlan({
    swarmTitle: 'Abandoned Zero-Worker',
    goal: 'Reclaim me',
    approvalMode: 'auto',
    workers: [w],
    cwd: dir,
    conversationId: cid,
  });
  abandonedOld.status = 'launched';
  abandonedOld.launchedAt = '2026-11-20T00:00:00.000Z';
  abandonedOld.createdAt = '2026-11-20T00:00:00.000Z';
  abandonedOld.updatedAt = '2026-11-20T00:00:00.000Z';
  bundle.store.savePlan(abandonedOld);
  // Restore exact old timestamps after savePlan bumped updatedAt
  const oldPath = bundle.store.planPath(abandonedOld.id);
  const oldRaw = JSON.parse(fs.readFileSync(oldPath, 'utf8'));
  oldRaw.updatedAt = '2026-11-20T00:00:00.000Z';
  oldRaw.createdAt = '2026-11-20T00:00:00.000Z';
  oldRaw.launchedAt = '2026-11-20T00:00:00.000Z';
  fs.writeFileSync(oldPath, JSON.stringify(oldRaw, null, 2));

  // Also create a newer executed active plan in the same conversation so abandonedOld is NOT protected as activePlan
  const activeNew = bundle.store.createPlan({
    swarmTitle: 'Current Active Plan',
    goal: 'Currently viewed turn',
    approvalMode: 'auto',
    workers: [w],
    cwd: dir,
    conversationId: cid,
  });
  bundle.store.markPlanLaunched(activeNew.id);
  bundle.store.upsertWorkerState(activeNew.id, 'worker-a', {
    status: 'completed',
    finishedAt: '2026-12-07T11:55:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed', response: 'Current ok' }],
  });

  // V14: Dashboard preview MUST match actual reclaim count (reclaimablePlans === 1 for abandonedOld)
  const dash = await call('app_get_dashboard_state', {
    surface: 'aux_pane',
    conversationId: cid,
  });
  assert.equal(dash.structuredContent.activePlan?.id, activeNew.id);
  assert.equal(
    dash.structuredContent.reclaimStats.reclaimablePlans,
    1,
    'V14: dashboard preview must count abandoned 0-worker launched plan identically to reclaimer',
  );

  // V2: Whitespace-only planId MUST fail closed with INVALID_PLAN_ID (never sweep globally!)
  const blankRes = await call('codex_reclaim_resources', {
    scope: 'global',
    planId: '   ',
    forceAllFinished: true,
  });
  assert.equal(blankRes.isError, true, 'V2: blank planId must return isError');
  assert.equal(blankRes.structuredContent?.errorCode, 'INVALID_PLAN_ID');
  assert.ok(bundle.store.getPlan(abandonedOld.id), 'V2: blank planId must not delete any plan');

  // V1: Conversation-scoped forceAllFinished=true deletes abandonedOld while preserving fresh drafts & protected activeNew
  const convReclaim = await call('codex_reclaim_resources', {
    conversationId: cid,
    scope: 'conversation',
    forceAllFinished: true,
    protectPlanId: activeNew.id,
  });
  assert.equal(convReclaim.isError, undefined);
  assert.equal(convReclaim.structuredContent.summary.reclaimedPlans, 1);
  assert.equal(bundle.store.getPlan(abandonedOld.id), null, 'abandoned plan should be reclaimed');
  assert.ok(bundle.store.getPlan(freshAwaiting.id), 'V1: fresh awaiting_approval draft must survive conversation reclaim');
  assert.ok(bundle.store.getPlan(freshApproved.id), 'V1: fresh unlaunched approved draft must survive conversation reclaim');
});

// =========================================================================
// 2. V3 + V4: stopWorkers persists missing worker state & holds lock during worktree cleanup
// =========================================================================
test('V3+V4: stopWorkers persists cancelled for uncreated worker state and refuses to delete concurrently resumed worktree', async (t) => {
  const { plan, spaces, state, store } = setupWorktrees(t, [['builder', 'branch']]);
  // Plan 1 (V4): launched plan with NO worker state file yet
  const unstartedPlan = store.createPlan({
    swarmTitle: 'Unstarted Stop Test',
    goal: 'Stop before worker state created',
    approvalMode: 'auto',
    workers: [
      {
        name: 'ghost',
        role: 'reviewer',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'medium',
        workspace: 'inherit',
        sandbox: 'read-only',
        task: 'Do not resurrect',
      },
    ],
    cwd: plan.cwd,
    conversationId: 'conv-v4',
  });
  store.markPlanLaunched(unstartedPlan.id);
  assert.equal(store.getWorkerState(unstartedPlan.id, 'ghost'), null);

  let codexStarts = 0;
  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: () => ({
      startThread: () => {
        codexStarts++;
        return {
          runStreamed: async () => ({ events: (async function* () {})() }),
        };
      },
    }),
  });
  const stopRes = await runner.stopWorkers(unstartedPlan.id);
  assert.equal(stopRes.stopped[0].status, 'cancelled');
  const persisted = store.getWorkerState(unstartedPlan.id, 'ghost');
  assert.equal(persisted?.status, 'cancelled', 'V4: stopWorkers must persist cancelled state on disk');

  // Replay startPlan must NOT launch the stopped worker
  runner.startPlan(unstartedPlan.id);
  assert.equal(codexStarts, 0, 'V4: replaying startPlan must not resurrect stopped worker');

  // V3: Worktree cleanup in stopWorkers must re-check fresh state under worker lock
  state('builder', {
    status: 'completed',
    threadId: '00000000-2750-4000-8000-000000000003',
  });
  const wtDir = spaces.builder.worktreePath;
  assert.ok(fs.existsSync(wtDir));

  // Simulate another runner claiming a live resume lease right when stopWorkers acquires the lock
  const origWithLock = store.withWorkerLock.bind(store);
  let injectedResume = false;
  store.withWorkerLock = (pid, wName, fn, opts) => {
    if (!injectedResume && pid === plan.id && wName === 'builder') {
      injectedResume = true;
      store.upsertWorkerState(plan.id, 'builder', {
        status: 'running',
        ownerInstanceId: 'other-runner',
        ownerPid: process.pid,
        heartbeatAt: new Date().toISOString(),
        runId: 'run_resumed_concurrent',
      });
    }
    return origWithLock(pid, wName, fn, opts);
  };

  const stopCleanup = await runner.stopWorkers(plan.id, {
    workerName: 'builder',
    cleanupWorktree: true,
    forceDirtyWorktrees: true,
    waitMs: 50,
  });
  store.withWorkerLock = origWithLock;
  assert.ok(fs.existsSync(wtDir), 'V3: concurrently resumed worker worktree must NOT be deleted');
  assert.equal(
    stopCleanup.stopped[0].cleanup?.skippedRunning || stopCleanup.stopped[0].timedOut,
    true,
    'V3: stopWorkers must skip worktree deletion when worker is running under lock',
  );
});

// =========================================================================
// 3. V5 + V6 + V15: Terminal persist EIO recovery, wait abort / status snapshot race, 250ms rollover
// =========================================================================
test('V5+V6+V15: terminal persist EIO auto-flushes, aborted wait & status race keep autoWake armed, remote rollover detected', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-v5-v6-');
  const dataDir = path.join(dir, 'data');
  const cachePath = makeFakeModelsCache(dir);

  // --- V5: Transient terminal write EIO recovers before subsequent resume ---
  const store5 = new CodexSwarmStore(path.join(dir, 'data5'));
  const plan5 = store5.createPlan({
    swarmTitle: 'V5 Persist Recovery',
    goal: 'Recover from transient EIO',
    approvalMode: 'auto',
    workers: [
      {
        name: 'coder',
        role: 'coder',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'medium',
        workspace: 'inherit',
        sandbox: 'read-only',
        task: 'Write',
      },
    ],
    cwd: dir,
    conversationId: 'conv-v5',
  });
  let injectedFailures = 4;
  const origUpdate = store5.updateWorkerState.bind(store5);
  store5.updateWorkerState = (pid, wName, updaterFn, opts) => {
    // Inject EIO ONLY on terminal completed write (not initial claimWorkerLease running write!)
    const cur = store5.getWorkerState(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (preview?.status === 'completed' && injectedFailures > 0) {
      injectedFailures--;
      const err = new Error('Simulated transient EIO');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate(pid, wName, updaterFn, opts);
  };
  let turnNum = 0;
  const runner5 = new CodexSwarmRunner({
    store: store5,
    createCodexClient: () => ({
      startThread: () => ({
        runStreamed: async () => ({
          events: (async function* () {
            turnNum++;
            yield { type: 'thread.started', thread_id: '00000000-2750-4000-8000-000000000005' };
            yield {
              type: 'item.completed',
              item: { id: `m_${turnNum}`, type: 'agent_message', text: `Reply ${turnNum}` },
            };
            yield { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } };
          })(),
        }),
      }),
      resumeThread: () => ({
        runStreamed: async () => ({
          events: (async function* () {
            turnNum++;
            yield {
              type: 'item.completed',
              item: { id: `m_${turnNum}`, type: 'agent_message', text: `Resumed ${turnNum}` },
            };
            yield { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } };
          })(),
        }),
      }),
    }),
  });
  t.after(() => runner5.shutdownAll());

  runner5.startPlan(plan5.id);
  const w1 = await runner5.waitForPlan(plan5.id, { timeoutSec: 5 });
  assert.equal(w1.settled, true);
  assert.equal(store5.getWorkerState(plan5.id, 'coder').status, 'running', 'disk temporarily stuck running after EIO');
  // Clear fault and verify sendWorkerMessage flushes failedPersistStates instead of throwing WORKER_BUSY!
  injectedFailures = 0;
  const resumed = runner5.sendWorkerMessage(plan5.id, 'coder', 'Follow up');
  assert.equal(resumed.status, 'running');
  const w2 = await runner5.waitForPlan(plan5.id, { timeoutSec: 5 });
  assert.equal(w2.settled, true);
  assert.equal(store5.getWorkerState(plan5.id, 'coder').status, 'completed');

  // --- V6: Aborted waitForPlan MUST NOT disarm autoWake; stale status snapshot MUST NOT disarm newer terminal ---
  const { bundle, call } = await createMcpHarness(t, { dir, dataDir, modelsCachePath: cachePath });
  const plan6 = bundle.store.createPlan({
    swarmTitle: 'V6 AutoWake Guard',
    goal: 'Do not swallow unseen completions',
    approvalMode: 'auto',
    workers: [
      {
        name: 'w1',
        role: 'reviewer',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'medium',
        workspace: 'inherit',
        sandbox: 'read-only',
        task: 'Wait test',
      },
    ],
    cwd: dir,
    conversationId: 'conv-v6',
  });
  bundle.store.markPlanLaunched(plan6.id);
  bundle.store.upsertWorkerState(plan6.id, 'w1', {
    status: 'running',
    ownerInstanceId: 'remote-v6',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
    runId: 'run_v6_1',
    turns: [],
  });
  bundle.store.armPlanAutoWake(plan6.id, { reason: 'launch' });

  const abortCtrl = new AbortController();
  const waitP = bundle.runner.waitForPlan(plan6.id, { timeoutSec: 5, signal: abortCtrl.signal });
  abortCtrl.abort();
  const abortedRes = await waitP;
  assert.equal(abortedRes.aborted, true, 'V6: waitForPlan must resolve immediately with aborted=true');
  assert.equal(bundle.store.getPlan(plan6.id).autoWake.armed, true, 'V6: aborted wait must leave autoWake armed');

  // Status snapshot race: w1 finishes AFTER snapshot read, BEFORE markPlanAutoWakeWorkersNotified
  const staleSnapshot = bundle.store.listWorkerStates(plan6.id); // still 'running'
  bundle.store.upsertWorkerState(plan6.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:10:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed', response: 'Done' }],
  });
  bundle.store.markPlanAutoWakeWorkersNotified(plan6.id, null, {
    disarmIfSettled: true,
    disarmReason: 'collected_by_status',
    snapshotStates: staleSnapshot,
  });
  assert.equal(
    bundle.store.getPlan(plan6.id).autoWake.armed,
    true,
    'V6: status call returning running snapshot must NOT disarm autoWake for newer disk completion',
  );

  // --- V15: Remote worker settling & immediately resuming within 250ms poll is detected ---
  const plan15 = bundle.store.createPlan({
    swarmTitle: 'V15 Rollover',
    goal: 'Detect fast settle+resume',
    approvalMode: 'auto',
    workers: [
      {
        name: 'fast',
        role: 'reviewer',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'medium',
        workspace: 'inherit',
        sandbox: 'read-only',
        task: 'Rollover',
      },
    ],
    cwd: dir,
    conversationId: 'conv-v15',
  });
  bundle.store.markPlanLaunched(plan15.id);
  bundle.store.upsertWorkerState(plan15.id, 'fast', {
    status: 'running',
    ownerInstanceId: 'remote-v15',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
    runId: 'run_1',
    activeTurnId: 'run_1',
    turns: [],
  });
  const wait15 = bundle.runner.waitForPlan(plan15.id, { timeoutSec: 5 });
  setTimeout(() => {
    // Jump directly to run_2 with 1 completed turn inside the 250ms interval!
    bundle.store.upsertWorkerState(plan15.id, 'fast', {
      status: 'running',
      ownerInstanceId: 'remote-v15',
      ownerPid: process.pid,
      heartbeatAt: new Date().toISOString(),
      runId: 'run_2',
      activeTurnId: 'run_2',
      turns: [{ turnIndex: 1, status: 'completed', response: 'Turn 1 done' }],
    });
  }, 60);
  const res15 = await wait15;
  assert.equal(res15.timedOut, false, 'V15: fast settle+resume within 250ms must not time out');
  assert.equal(res15.triggeredBy, 'fast');
  assert.equal(res15.triggeredStatus, 'completed');
});

// =========================================================================
// 4. V7 + V13: Progress retry exhaustion keeps armed, late ack never re-arms, close() drains, dual Sidecar dedup
// =========================================================================
test('V7+V13: progress retry exhaustion preserves settlement wake, late progress ack never re-arms, close drains & dual sidecars dedup', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-v7-v13-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const plan = store.createPlan({
    swarmTitle: 'V7 AutoWake Resilience',
    goal: 'Deliver final wake after partial outage',
    approvalMode: 'auto',
    workers: [
      { name: 'w1', role: 'coder', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: '1' },
      { name: 'w2', role: 'coder', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: '2' },
    ],
    cwd: dir,
    conversationId: 'conv-v7',
  });
  store.markPlanLaunched(plan.id);
  store.upsertWorkerState(plan.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:01.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store.upsertWorkerState(plan.id, 'w2', {
    status: 'running',
    ownerInstanceId: 'r1',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
  });
  store.armPlanAutoWake(plan.id, { reason: 'launch' });

  let failSends = true;
  const sent = [];
  let now = Date.parse('2026-12-07T12:00:02.000Z');
  const mgr = new PlanAutoWakeManager({
    store,
    watcher: null,
    nowFn: () => now,
    retryDelaysMs: [10, 10, 10],
    maxAttempts: 3,
    sendMessageFn: async (cid, msg) => {
      if (failSends) throw new Error('Host temporarily unavailable');
      sent.push({ cid, msg });
    },
  });
  t.after(() => mgr.close());

  // Exhaust 3 retries on w1's partial progress delta
  for (let i = 0; i < 3; i++) {
    now += 100;
    await mgr.scanNow();
  }
  const afterExhaust = store.getPlan(plan.id);
  assert.equal(afterExhaust.autoWake.armed, true, 'V7: partial progress retry exhaustion must keep plan armed');
  assert.ok(afterExhaust.autoWake.suppressedDeltaKey, 'V7: stalled progress delta should be suppressed');

  // Now host recovers and w2 settles -> final settlement wake MUST deliver!
  failSends = false;
  store.upsertWorkerState(plan.id, 'w2', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:05.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  now += 100;
  await mgr.scanNow();
  assert.equal(sent.length, 1, 'V7: final settlement wake must deliver once w2 finishes');
  assert.equal(store.getPlan(plan.id).autoWake.armed, false);

  // V13(b): Late progress ack on an already disarmed plan MUST NOT write armed=true back
  const genBefore = store.getPlan(plan.id).autoWake.generation;
  store.recordPlanAutoWakeAttempt(plan.id, genBefore, {
    ok: true,
    allSettled: false,
    notifiedWorkersPatch: { w1: 'completed|2026-12-07T12:00:01.000Z|1' },
  });
  assert.equal(store.getPlan(plan.id).autoWake.armed, false, 'V13: late progress ack must never re-arm disarmed plan');

  // V13(c) + Dual Sidecar dedup: close() awaits in-flight sendMessageFn & persists ack; 2nd manager sees lease and skips
  const plan2 = store.createPlan({
    swarmTitle: 'V13 Drain & Dedup',
    goal: 'Single delivery across close & dual managers',
    approvalMode: 'auto',
    workers: [
      { name: 'only', role: 'coder', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: '1' },
    ],
    cwd: dir,
    conversationId: 'conv-v13',
  });
  store.markPlanLaunched(plan2.id);
  store.upsertWorkerState(plan2.id, 'only', {
    status: 'completed',
    finishedAt: '2026-12-07T12:01:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store.armPlanAutoWake(plan2.id, { reason: 'launch' });

  let releaseSend;
  const delivered2 = [];
  const mgrA = new PlanAutoWakeManager({
    store,
    watcher: null,
    scanIntervalMs: 60_000,
    sendMessageFn: async (cid, msg) => {
      await new Promise((r) => {
        releaseSend = r;
      });
      delivered2.push({ by: 'A', cid, msg });
    },
  });
  const mgrB = new PlanAutoWakeManager({
    store,
    watcher: null,
    scanIntervalMs: 60_000,
    sendMessageFn: async (cid, msg) => {
      delivered2.push({ by: 'B', cid, msg });
    },
  });
  t.after(async () => {
    await mgrA.close();
    await mgrB.close();
  });

  const scanA = mgrA.scanNow();
  // Wait until mgrA enters sendMessageFn (holds persisted claim lease)
  while (!releaseSend) await new Promise((r) => setTimeout(r, 10));
  // Concurrent mgrB scan MUST NOT double-send while mgrA holds delivery lease!
  await mgrB.scanNow();
  assert.equal(delivered2.length, 0, 'V13: second Sidecar must respect persisted in-flight lease');

  // Call close() while sendMessageFn is in flight, then release sendMessageFn
  const closeP = mgrA.close({ drainTimeoutMs: 2000 });
  releaseSend();
  await Promise.all([scanA, closeP]);
  assert.equal(delivered2.length, 1);
  assert.equal(store.getPlan(plan2.id).autoWake.armed, false, 'V13: close() must wait for ack persistence');
});

// =========================================================================
// 5. V8 + V9 + V16 + V17 + F3: Corrupt unrelated plan isolation, approve/revise state machine,
//    createPlan EIO rollback, roleOverride serviceTier parity & stale whitelist warning
// =========================================================================
test('V8+V9+V16+V17+F3: corrupt plan isolation, revise/cancel state machine, EIO rollback, serviceTier & whitelist fallback', async (t) => {
  const { bundle, call, dir } = await createMcpHarness(t);

  // V8: Corrupt plan file belonging to Session B must NOT break Session A
  const planA = bundle.store.createPlan({
    swarmTitle: 'Healthy Session A',
    goal: 'Stay healthy',
    approvalMode: 'confirm',
    workers: [{ name: 'w1', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Read' }],
    cwd: dir,
    conversationId: 'conv-healthy-A',
  });
  fs.writeFileSync(path.join(bundle.store.plansDir, 'plan_corrupt_session_b.json'), '{not-valid-json');

  const modelsRes = await call('codex_list_models', { conversationId: 'conv-healthy-A' });
  assert.equal(modelsRes.isError, undefined, 'V8: unrelated corrupt plan must not break codex_list_models');
  const dashA = await call('app_get_dashboard_state', {
    surface: 'aux_pane',
    conversationId: 'conv-healthy-A',
  });
  assert.equal(dashA.isError, undefined, 'V8: unrelated corrupt plan must not break dashboard');

  // V9: cancelled plan cannot be revived by late revise; expectedUpdatedAt enforced on revise & cancel
  const staleRev = await call('codex_plan_approve', {
    planId: planA.id,
    decision: 'revise',
    note: 'Stale revise',
    expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
  });
  assert.equal(staleRev.isError, true, 'V9: stale expectedUpdatedAt on revise must fail');
  assert.equal(staleRev.structuredContent?.errorCode, 'PLAN_REVISION_CONFLICT');

  const cancelRes = await call('codex_plan_approve', {
    planId: planA.id,
    decision: 'cancel',
    expectedUpdatedAt: planA.updatedAt,
  });
  assert.equal(cancelRes.isError, undefined);
  assert.equal(cancelRes.structuredContent.plan.status, 'cancelled');

  const lateRev = await call('codex_plan_approve', {
    planId: planA.id,
    decision: 'revise',
    note: 'Late override attempt',
  });
  assert.equal(lateRev.isError, true, 'V9: late revise must NOT revive cancelled plan');
  assert.equal(bundle.store.getPlan(planA.id).status, 'cancelled');

  // V16: createPlan rolls back orphan file if setConversationLatestPlan throws EIO
  const store16 = new CodexSwarmStore(path.join(dir, 'data16'));
  store16.setConversationLatestPlan = () => {
    const err = new Error('Index write EIO');
    err.code = 'EIO';
    throw err;
  };
  assert.throws(() => {
    store16.createPlan({
      swarmTitle: 'Rollback Draft',
      goal: 'Should not orphan',
      workers: [],
      conversationId: 'conv-v16',
    });
  }, /Index write EIO/);
  const planFiles16 = fs.existsSync(store16.plansDir)
    ? fs.readdirSync(store16.plansDir).filter((f) => f.endsWith('.json'))
    : [];
  assert.equal(planFiles16.length, 0, 'V16: orphan plan file must be rolled back on index EIO');

  // V17: Explicit model in agent_auto inherits matching roleOverride.serviceTier
  const catalog = {
    ok: true,
    models: [sampleModel],
    allModels: [sampleModel],
    groups: [{ name: 'Codex', models: [sampleModel] }],
  };
  const settings17 = {
    modelSelectionMode: 'agent_auto',
    defaultCodexModel: 'gpt-5.3-codex',
    defaultCodexEffort: 'high',
    defaultCodexServiceTier: 'default',
    agentAllowedModels: ['gpt-5.3-codex'],
    roleOverrides: {
      coder: { model: 'gpt-5.3-codex', reasoningEffort: 'xhigh', serviceTier: 'priority' },
    },
  };
  const resolvedExplicit = resolveWorkerDraft(
    catalog,
    { name: 'dev', role: 'coder', model: 'gpt-5.3-codex', task: 'Code' },
    0,
    settings17,
  );
  assert.equal(resolvedExplicit.ok, true);
  assert.equal(resolvedExplicit.worker.serviceTier, 'priority', 'V17: explicit model must inherit matching roleOverride.serviceTier');

  // F3: All-stale agentAllowedModels reports whitelistFallback=true + staleSlugs
  const poolStale = resolveAgentAllowedPool(catalog, {
    ...settings17,
    agentAllowedModels: ['removed-old-codex-model'],
  });
  assert.equal(poolStale.whitelistFallback, true, 'F3: stale whitelist must flag whitelistFallback=true');
  assert.deepEqual(poolStale.staleSlugs, ['removed-old-codex-model']);
});

// =========================================================================
// 6. F1 + F2: Startup-failed worker retry (no threadId) & app_retry_auto_wake
// =========================================================================
test('F1+F2: startup-failed worker without threadId can be retried via codex_swarm_run and autoWake can be re-armed via app_retry_auto_wake', async (t) => {
  let failAttempt = true;
  const { bundle, call, dir } = await createMcpHarness(t, {
    createCodexClient: () => ({
      startThread: () => ({
        runStreamed: async () => {
          if (failAttempt) {
            throw new Error('Transient startup auth timeout');
          }
          return {
            events: (async function* () {
              yield { type: 'thread.started', thread_id: '00000000-2750-4000-8000-0000000000f1' };
              yield { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Retry succeeded!' } };
              yield { type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 8 } };
            })(),
          };
        },
      }),
    }),
  });

  const plan = bundle.store.createPlan({
    swarmTitle: 'F1+F2 Recovery Plan',
    goal: 'Retry failed startup worker',
    approvalMode: 'auto',
    workers: [
      {
        name: 'starter',
        role: 'reviewer',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'medium',
        workspace: 'inherit',
        sandbox: 'read-only',
        task: 'Verify retry',
      },
    ],
    cwd: dir,
    conversationId: 'conv-f1-f2',
  });
  await call('codex_swarm_run', { conversationId: 'conv-f1-f2', planId: plan.id });
  await bundle.runner.waitForPlan(plan.id, { timeoutSec: 5 });
  const failedState = bundle.store.getWorkerState(plan.id, 'starter');
  assert.equal(failedState.status, 'failed');
  assert.equal(failedState.threadId, null);

  // Default idempotent replay must NOT retry failed worker
  await call('codex_swarm_run', { conversationId: 'conv-f1-f2', planId: plan.id });
  assert.equal(bundle.store.getWorkerState(plan.id, 'starter').status, 'failed');

  // F1: Explicit retryFailedWorkers relaunches the failed no-threadId worker and succeeds!
  failAttempt = false;
  const retryRes = await call('codex_swarm_run', {
    conversationId: 'conv-f1-f2',
    planId: plan.id,
    retryFailedWorkers: ['starter'],
  });
  assert.equal(retryRes.isError, undefined);
  assert.deepEqual(retryRes.structuredContent.retriedWorkers, ['starter']);
  await bundle.runner.waitForPlan(plan.id, { timeoutSec: 5 });
  const okState = bundle.store.getWorkerState(plan.id, 'starter');
  assert.equal(okState.status, 'completed');
  assert.equal(okState.lastMessage, 'Retry succeeded!');

  // F2: Simulate exhausted autoWake and verify app_retry_auto_wake re-arms it cleanly
  bundle.store.armPlanAutoWake(plan.id, { reason: 'launch', forceBump: true });
  const gen = bundle.store.getPlan(plan.id).autoWake.generation;
  for (let i = 0; i < 3; i++) {
    bundle.store.recordPlanAutoWakeAttempt(plan.id, gen, {
      ok: false,
      error: 'Host IPC down',
      maxAttempts: 3,
      allSettled: true,
    });
  }
  assert.equal(bundle.store.getPlan(plan.id).autoWake.disarmedReason, 'max_retries_exceeded');
  const dashEx = await call('app_get_dashboard_state', {
    surface: 'aux_pane',
    conversationId: 'conv-f1-f2',
    planId: plan.id,
  });
  assert.equal(dashEx.structuredContent.autoWakeStatus.disarmedReason, 'max_retries_exceeded');

  const rearmRes = await call('app_retry_auto_wake', {
    conversationId: 'conv-f1-f2',
    planId: plan.id,
  });
  assert.equal(rearmRes.isError, undefined);
  assert.equal(rearmRes.structuredContent.autoWakeStatus.armed, true);
  assert.equal(bundle.store.getPlan(plan.id).autoWake.armed, true);
});

// =========================================================================
// 7. V10 + V11 + V20 + V21 + V22 + F1-F5: Dashboard UI Playwright E2E
// =========================================================================
test('V10+V11+V20+V21+V22+F1-F5: Sidecar sync resilience, cross-session reclaim guard, empty follow-up, a11y & upgrades', { timeout: 35_000 }, async (t) => {
  const browser = await getBrowser();

  // --- Sub-test A: V11 cold-start 503 recovery, >1.2s slow load (no livelock), single 404 resilience ---
  let initLoadFails = true;
  let slowDelayMs = 0;
  let revValue = 1;
  let rev404Once = true;
  let dashCount = 0;
  const makeDash = (cid, goalText, extra = {}) => ({
    structuredContent: {
      surface: 'aux_pane',
      boundConversationId: cid,
      unboundSession: false,
      settings: {
        locale: 'en',
        defaultApprovalMode: 'confirm',
        modelSelectionMode: 'agent_auto',
        defaultCodexModel: 'gpt-5.3-codex',
        defaultCodexEffort: 'high',
        agentAllowedModels: ['removed-old-model'],
        autoReclaimEnabled: true,
        reclaimTtlHours: 168,
        reclaimSkipDirtyWorktrees: true,
      },
      effectiveSettings: {
        locale: 'en',
        defaultApprovalMode: 'confirm',
        modelSelectionMode: 'agent_auto',
        defaultCodexModel: 'gpt-5.3-codex',
        defaultCodexEffort: 'high',
        agentAllowedModels: ['removed-old-model'],
        autoReclaimEnabled: true,
        reclaimTtlHours: 168,
        reclaimSkipDirtyWorktrees: true,
      },
      globalSettings: {
        locale: 'en',
        defaultApprovalMode: 'confirm',
        modelSelectionMode: 'agent_auto',
        defaultCodexModel: 'gpt-5.3-codex',
        defaultCodexEffort: 'high',
        agentAllowedModels: ['removed-old-model'],
        autoReclaimEnabled: true,
        reclaimTtlHours: 168,
        reclaimSkipDirtyWorktrees: true,
      },
      settingsOverride: {},
      overrideActive: false,
      overriddenKeys: [],
      catalog: { allModels: [sampleModel], groups: [{ name: 'Codex', models: [sampleModel] }] },
      effectiveAgentAllowedModels: ['gpt-5.3-codex'],
      agentAllowedWhitelistFallback: true,
      agentAllowedStaleSlugs: ['removed-old-model'],
      activePlan: {
        id: extra.planId || `plan-${cid}`,
        conversationId: cid,
        swarmTitle: extra.title || `Swarm ${cid}`,
        goal: goalText,
        status: 'launched',
        workers: [
          { name: 'starter', role: 'coder', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'branch', sandbox: 'workspace-write', task: 'Start' },
          { name: 'helper', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'Review' },
        ],
        createdAt: '2026-12-07T10:00:00.000Z',
        updatedAt: '2026-12-07T10:01:00.000Z',
      },
      autoWakeStatus: extra.autoWakeStatus || {
        armed: false,
        attempts: 3,
        lastError: 'IPC timeout',
        disarmedReason: 'max_retries_exceeded',
        sidecarAlive: true,
      },
      workerStates: extra.workerStates || [
        {
          workerName: 'starter',
          status: 'failed',
          threadId: null,
          error: 'Auth timeout during startup',
          lastMessage: '',
          turns: [],
        },
        {
          workerName: 'helper',
          status: 'completed',
          threadId: '00000000-2750-4000-8000-0000000000aa',
          resumable: true,
          lastMessage: 'All checked',
          turns: [{ turnIndex: 1, status: 'completed', response: 'All checked' }],
        },
      ],
      conversationPlans: extra.conversationPlans || [
        {
          id: 'plan-old-1',
          swarmTitle: 'Older Turn 1',
          goal: 'Old goal',
          status: 'launched',
          executed: true,
          workerCount: 2,
          completedCount: 2,
          runningCount: 0,
          createdAt: '2026-12-07T09:00:00.000Z',
          updatedAt: '2026-12-07T09:05:00.000Z',
        },
        {
          id: extra.planId || `plan-${cid}`,
          swarmTitle: extra.title || `Swarm ${cid}`,
          goal: goalText,
          status: 'launched',
          executed: true,
          workerCount: 2,
          completedCount: 1,
          runningCount: 1,
          createdAt: '2026-12-07T10:00:00.000Z',
          updatedAt: '2026-12-07T10:01:00.000Z',
        },
      ],
      recentPlans: [],
      conversationMemory: [],
      reclaimStats: extra.reclaimStats || {
        reclaimableSessions: 2,
        reclaimableWorktrees: 1,
        dirtyWorktrees: 1,
        reclaimablePlans: 1,
        scope: 'conversation',
        dirtyWorktreeDetails: [
          {
            planId: 'plan-old-1',
            swarmTitle: 'Older Turn 1',
            workerName: 'starter',
            branch: 'codex-swarm/old-starter',
            worktreePath: 'C:/wt/old-starter',
            reason: 'uncommitted_changes',
          },
        ],
        isReclaiming: false,
      },
      codexStatus: { source: 'live', account: { loggedIn: true }, quota: { windows: [] } },
    },
  });

  const retryWorkerCalls = [];
  const retryWakeCalls = [];
  let reclaimMode = 'fail_item';
  let releaseDelayedReclaim = null;
  let failConvB = false;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-A',
    browser,
    onRev: async () => {
      if (rev404Once) {
        rev404Once = false;
        return { status: 404, body: { error: 'transient' } };
      }
      return { status: 200, body: { rev: revValue } };
    },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        dashCount++;
        if (initLoadFails) {
          initLoadFails = false;
          return { isError: true, content: [{ type: 'text', text: '503 cold start' }] };
        }
        if (slowDelayMs > 0) {
          await new Promise((r) => setTimeout(r, slowDelayMs));
        }
        const cid = args.conversationId || 'conv-A';
        if (cid === 'conv-B' && failConvB) {
          return { isError: true, content: [{ type: 'text', text: 'Conv B failed' }] };
        }
        if (args.planId === 'plan-old-1') {
          return makeDash(cid, 'Old Turn Goal', { planId: 'plan-old-1', title: 'Older Turn 1' });
        }
        return makeDash(cid, `Goal for ${cid} rev=${revValue}`);
      }
      if (name === 'codex_swarm_run') {
        retryWorkerCalls.push(args);
        return { structuredContent: { plan: { id: args.planId }, workers: [], retriedWorkers: args.retryFailedWorkers } };
      }
      if (name === 'app_retry_auto_wake') {
        retryWakeCalls.push(args);
        return { structuredContent: { planId: args.planId, autoWakeStatus: { armed: true, sidecarAlive: true } } };
      }
      if (name === 'codex_worker_send') {
        // V20: empty { content: [] } with no structuredContent
        return { content: [] };
      }
      if (name === 'codex_reclaim_resources') {
        if (reclaimMode === 'delayed_A') {
          await new Promise((r) => {
            releaseDelayedReclaim = r;
          });
          return {
            structuredContent: {
              summary: { reclaimedSessions: 9, reclaimedWorktrees: 0, reclaimedPlans: 0, skippedDirtyWorktrees: 0, failedSessions: 0, failedWorktrees: 0, errors: [] },
              reclaimStats: { reclaimableSessions: 99, reclaimableWorktrees: 0, dirtyWorktrees: 0, reclaimablePlans: 0, scope: 'conversation', dirtyWorktreeDetails: [] },
            },
          };
        }
        return {
          structuredContent: {
            summary: {
              reclaimedSessions: 0,
              reclaimedWorktrees: 0,
              reclaimedPlans: 0,
              skippedDirtyWorktrees: 0,
              failedSessions: 0,
              failedWorktrees: 1,
              errors: ['EPERM busy'],
            },
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  // V11: Cold-start 503 + single transient 404 on /api/rev -> next /api/rev (200) MUST auto-recover dashboard!
  await p.getByText('Goal for conv-A rev=1', { exact: true }).waitFor({ timeout: 6000 });

  // V11: >1.2s slow load under rev advance MUST NOT self-abort livelock!
  slowDelayMs = 1500;
  revValue = 2;
  await p.getByText('Goal for conv-A rev=2', { exact: true }).waitFor({ timeout: 6000 });
  slowDelayMs = 0;

  // F2: Auto-wake failure banner visible + Retry Wake button triggers app_retry_auto_wake
  await p.locator('#autowake-status-banner').waitFor({ state: 'visible' });
  await p.locator('#btn-autowake-retry').click();
  const wakeDeadline = Date.now() + 2000;
  while (retryWakeCalls.length < 1 && Date.now() < wakeDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(
    retryWakeCalls.length,
    1,
    `F2: Retry Wake CTA must invoke app_retry_auto_wake (calls=${JSON.stringify(sidecarApp.calls.map((c) => c.name))})`,
  );

  // F1: Startup-failed worker retry button in Overview triggers codex_swarm_run({ retryFailedWorkers: ['starter'] })
  await p.locator('button[data-retry-worker="starter"]').first().click();
  const retryDeadline = Date.now() + 2000;
  while (retryWorkerCalls.length < 1 && Date.now() < retryDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(retryWorkerCalls[0].retryFailedWorkers, ['starter']);

  // F5: Pin older turn via dropdown, click manual Refresh -> stays pinned on Old Turn Goal!
  await p.locator('#conv-plan-select').selectOption('plan-old-1');
  await p.getByText('Old Turn Goal', { exact: true }).waitFor();
  await p.locator('#btn-refresh').click();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await p.getByText('Old Turn Goal', { exact: true }).isVisible(), true, 'F5: manual refresh must keep pinned historical turn');

  // V22: ArrowRight on tablist switches Overview -> Feed
  const ovTab = p.locator('.home-tab[data-subview="overview"]');
  await ovTab.focus();
  await ovTab.press('ArrowRight');
  await p.locator('#pane-feed').waitFor({ state: 'visible' });

  // V20: Empty { content: [] } follow-up response MUST preserve draft & show error toast
  await p.locator('#board-filters button[data-filter="worker:helper"]').click();
  const composer = p.locator('#native-composer-input');
  await composer.fill('Keep my draft');
  await p.locator('#native-composer-send').click();
  await p.getByRole('alert').filter({ hasText: /Follow-up failed/i }).waitFor({ state: 'visible' });
  assert.equal(await composer.inputValue(), 'Keep my draft', 'V20: empty follow-up response must not wipe user draft');

  // V22: Graph node native click navigates to Feed
  await p.locator('.home-tab[data-subview="graph"]').click();
  await p.locator('#graph-stage [data-hive-node="helper"]').evaluate((el) => el.click());
  await p.locator('#pane-feed').waitFor({ state: 'visible' });

  // F3 + F4 + V21 + V22: Open Settings -> whitelist fallback warning, dirty worktree list & failed reclaim toast
  await p.locator('#btn-open-settings').click();
  await p.locator('#models-whitelist-warn').waitFor({ state: 'visible' });
  assert.ok((await p.locator('#models-whitelist-warn').innerText()).includes('removed-old-model'));

  await p.locator('#btn-toggle-reclaim').click();
  await p.locator('#rc-btn-dirty').click();
  await p.locator('#rc-confirm-box').waitFor({ state: 'visible' });
  const confirmTxt = await p.locator('#rc-confirm-box').innerText();
  assert.ok(confirmTxt.includes('Scope: current conversation only'), 'F4: reclaim confirm must show scope');
  assert.ok(confirmTxt.includes('codex-swarm/old-starter'), 'F4: dirty confirm must list dirty worktree branch');

  // V21: failedWorktrees=1 must show failure toast, NOT "No finished resources to clean"
  await p.locator('#rc-do-dirty').click();
  await p.getByRole('alert').filter({ hasText: /failure/i }).waitFor({ state: 'visible' });

  // V10: Switch conv-A -> conv-B when conv-B fails -> reclaim buttons must be disabled (no cross-session clean)
  failConvB = true;
  await sidecarApp.emitConversationChange('conv-B');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await p.locator('#rc-btn-safe').isDisabled(), true, 'V10: failed session switch must disable reclaim button');
});

// =========================================================================
// 8. V12 + V18 + V19: Approval card retry-launch, delayed autosave after failed reject & revision resend
// =========================================================================
test('V12+V18+V19: approval card offers Retry Launch on startPlan failure, keeps draft on failed reject race, and exposes revision resend', { timeout: 30_000 }, async (t) => {
  const browser = await getBrowser();

  // --- V12: approve persists approved, startPlan throws -> card shows #btn-retry-launch, no false wake ---
  let launchShouldFail = true;
  const plan12 = {
    id: 'p-v12',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'V12 Launch Retry',
    updatedAt: '2026-12-07T10:00:00.000Z',
    workers: [{ name: 'w1', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run' }],
  };
  const card12 = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: plan12 } },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: plan12,
            settings: { locale: 'en' },
            catalog: { allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        return { structuredContent: { status: plan12.status, updatedAt: plan12.updatedAt, locale: 'en' } };
      }
      if (name === 'codex_plan_approve') {
        if (launchShouldFail) {
          plan12.status = 'approved';
          plan12.updatedAt = '2026-12-07T10:00:05.000Z';
          return {
            isError: true,
            content: [{ type: 'text', text: 'Git worktree failed' }],
            structuredContent: { errorCode: 'LAUNCH_FAILED', plan: { ...plan12 }, approvedNotLaunched: true },
          };
        }
        plan12.status = 'launched';
        plan12.updatedAt = '2026-12-07T10:00:10.000Z';
        return { structuredContent: { plan: { ...plan12 } } };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await card12.close();
    assert.deepEqual(card12.errors, []);
  });

  await card12.frame.locator('#btn-approve-launch').click();
  await card12.frame.locator('#btn-retry-launch').waitFor({ state: 'visible' });
  assert.equal(card12.messages.length, 0, 'V12: approvedNotLaunched must NOT send false launched wake');

  launchShouldFail = false;
  await card12.frame.locator('#btn-retry-launch').click();
  await card12.frame.locator('#btn-retry-launch').waitFor({ state: 'detached' });
  const wakeDeadline = Date.now() + 2000;
  while (card12.messages.length < 1 && Date.now() < wakeDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(card12.messages.length, 1, 'V12: Retry Launch success must wake coordinator once');

  // --- V18: Delayed autosave succeeds while reject fails -> next edit + approve must NOT lose draft ---
  const plan18 = {
    id: 'p-v18',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'V18 Draft Safety',
    updatedAt: '2026-12-07T11:00:00.000Z',
    workers: [{ name: 'initial', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Init' }],
  };
  let releaseFirstSave = null;
  let updateCallNum = 0;
  let rejectShouldFail = true;
  const card18 = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: plan18 } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: { ...plan18 },
            settings: { locale: 'en' },
            catalog: { allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        return { structuredContent: { status: plan18.status, updatedAt: plan18.updatedAt, locale: 'en' } };
      }
      if (name === 'codex_plan_update') {
        updateCallNum++;
        if (args.expectedUpdatedAt && args.expectedUpdatedAt !== plan18.updatedAt) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'PLAN_REVISION_CONFLICT' }],
            structuredContent: { errorCode: 'PLAN_REVISION_CONFLICT', plan: { ...plan18 } },
          };
        }
        if (updateCallNum === 1) {
          await new Promise((r) => {
            releaseFirstSave = r;
          });
        }
        plan18.workers = args.workers;
        plan18.updatedAt = `2026-12-07T11:00:0${updateCallNum}.000Z`;
        return { structuredContent: { plan: { ...plan18 } } };
      }
      if (name === 'codex_plan_approve') {
        if (args.decision === 'cancel' && rejectShouldFail) {
          rejectShouldFail = false;
          return { isError: true, content: [{ type: 'text', text: 'Temporary network error' }] };
        }
        if (args.expectedUpdatedAt && args.expectedUpdatedAt !== plan18.updatedAt) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'PLAN_REVISION_CONFLICT' }],
            structuredContent: { errorCode: 'PLAN_REVISION_CONFLICT', plan: { ...plan18 } },
          };
        }
        plan18.status = 'launched';
        return { structuredContent: { plan: { ...plan18 } } };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await card18.close();
    assert.deepEqual(card18.errors, []);
  });

  const nameInput = card18.frame.locator('[data-field="name"]').first();
  await nameInput.fill('edit-one');
  while (!releaseFirstSave) await new Promise((r) => setTimeout(r, 15));
  await card18.frame.locator('#btn-reject-toggle').click();
  await card18.frame.locator('#btn-reject-submit').click();
  // Release first autosave AFTER reject started (so draftSaveGen bumped)
  releaseFirstSave();
  await card18.frame.locator('.card-action-err').waitFor({ state: 'visible' });

  // Now make Edit 2 and Approve -> renderedUpdatedAt advanced from first save, so Edit 2 saves & launches cleanly!
  await nameInput.fill('edit-two');
  await card18.frame.locator('#btn-approve-launch').click();
  await card18.frame.locator('.inline-dialog.readonly').waitFor({ state: 'visible' });
  assert.equal(plan18.workers[0].name, 'edit-two', 'V18: latest edit-two must NOT be overwritten by edit-one');

  // --- V19: Reopened revision_requested card exposes #btn-retry-notify ---
  const plan19 = {
    id: 'p-v19',
    status: 'revision_requested',
    approvalMode: 'confirm',
    swarmTitle: 'V19 Reopen Revision',
    revisionNote: 'Use smaller worker scope',
    approvalNote: 'Use smaller worker scope',
    workers: [{ name: 'w1', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run' }],
  };
  const card19 = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: plan19 } },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: plan19,
            settings: { locale: 'en' },
            catalog: { allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      return { structuredContent: { status: plan19.status, locale: 'en' } };
    },
  });
  t.after(async () => {
    await card19.close();
    assert.deepEqual(card19.errors, []);
  });
  await card19.frame.locator('#btn-retry-notify').waitFor({ state: 'visible' });
  await card19.frame.locator('#btn-retry-notify').click();
  const revDeadline = Date.now() + 2000;
  while (card19.messages.length < 1 && Date.now() < revDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(card19.messages.length, 1, 'V19: reopened revision card must allow notifying coordinator');
  assert.ok(card19.messages[0].content[0].text.includes('Use smaller worker scope'));
});
