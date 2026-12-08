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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const root = path.resolve(process.env.SWARM_E2E_ROOT || repoRoot);
const uiDir = process.env.SWARM_E2E_UI_DIR
  ? path.resolve(process.env.SWARM_E2E_UI_DIR)
  : process.env.SWARM_TEST_USE_PREBUILT_UI === '1'
    ? path.join(repoRoot, 'ui')
    : path.join(root, 'ui');

const requireFromPlugin = createRequire(path.join(root, 'package.json'));
const { Client } = requireFromPlugin('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = requireFromPlugin('@modelcontextprotocol/sdk/inMemory.js');

const { CodexSwarmStore } = await import(pathToFileURL(path.join(root, 'src/store.mjs')));
const { CodexSwarmRunner } = await import(pathToFileURL(path.join(root, 'src/codex-runner.mjs')));
const { CodexResourceReclaimer } = await import(pathToFileURL(path.join(root, 'src/reclaimer.mjs')));
const { resolveWorkerDraft } = await import(pathToFileURL(path.join(root, 'src/router.mjs')));
const { createCodexSwarmServer } = await import(pathToFileURL(path.join(root, 'src/server.mjs')));
const { PlanAutoWakeManager } = await import(
  pathToFileURL(path.join(root, 'sidecars/codex_swarm_board/main.mjs'))
);

let sharedBrowser = null;
async function getBrowser() {
  if (!sharedBrowser) {
    sharedBrowser = await launchTestBrowser();
  }
  return sharedBrowser;
}

test.after(async () => {
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
});

function makeTempDir(t, prefix = 'codex-swarm-v277-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows transient locks
    }
  });
  return dir;
}

function makeWorkerDef(name, overrides = {}) {
  return {
    name,
    role: 'coder',
    complexity: 'medium',
    model: 'gpt-6.2-sol',
    modelDisplayName: 'GPT-6.2-Sol',
    reasoningEffort: 'high',
    serviceTier: 'default',
    workspace: 'inherit',
    sandbox: 'read-only',
    task: `Execute ${name}`,
    ownedPaths: [],
    ...overrides,
  };
}

function writeSampleModelsCache(cachePath) {
  const payload = {
    client_version: '0.167.0',
    models: [
      {
        slug: 'gpt-6.2-sol',
        display_name: 'GPT-6.2-Sol',
        visibility: 'list',
        supported_in_api: true,
        priority: 1,
        default_reasoning_level: 'high',
        supported_reasoning_levels: [
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
          { effort: 'xhigh' },
        ],
        service_tiers: [
          { id: 'default', name: 'Default' },
          { id: 'priority', name: 'Priority' },
        ],
      },
      {
        slug: 'gpt-6.2-astra',
        display_name: 'GPT-6.2-Astra',
        visibility: 'list',
        supported_in_api: true,
        priority: 2,
        default_reasoning_level: 'high',
        supported_reasoning_levels: [
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
        ],
        service_tiers: [{ id: 'default', name: 'Default' }],
      },
    ],
  };
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2), 'utf8');
}

async function waitUntil(predicate, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(await predicate());
}

async function connectTestServer(t, dir, options = {}) {
  const dataDir = path.join(dir, 'data');
  const modelsCachePath = path.join(dir, 'models_cache.json');
  writeSampleModelsCache(modelsCachePath);
  const bundle = createCodexSwarmServer({
    dataDir,
    pluginRoot: repoRoot,
    modelsCachePath,
    startReclaimScheduler: false,
    ...options,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v277-test-client', version: '2.7.7' });
  await bundle.server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    try {
      await bundle.runner.shutdownAll();
    } catch {
      // ignore
    }
    try {
      await client.close();
      await bundle.server.close();
    } catch {
      // ignore
    }
  });
  return { ...bundle, client };
}

const sampleModel = {
  slug: 'gpt-6.2-sol',
  displayName: 'GPT-6.2-Sol',
  group: 'Codex',
  supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  serviceTiers: [{ id: 'default', name: 'Default' }],
};

// =========================================================================
// 1. R1: Dual real runners — stale stopWorkers from runnerA must NEVER cancel
//    runnerB's newly resumed runId or delete runnerB's clean Git worktree
// =========================================================================
test('1. R1: stale runnerA stopWorkers must not cancel runnerB resumed turn or delete its clean Git worktree', { timeout: 25_000 }, async (t) => {
  const { store, plan, spaces } = setupWorktrees(t, [['builder', 'share']]);
  const wtDir = spaces.builder.worktreePath;
  assert.ok(fs.existsSync(wtDir));

  let runACreated = false;
  let releaseTurnB = null;
  let turnBStarted = false;
  let turnBAborted = false;

  const runnerA = new CodexSwarmRunner({
    store,
    ownerInstanceId: 'inst-A',
    stopPollIntervalMs: 30,
    createCodexClient: () => ({
      startThread: () => ({
        id: 'thread-r1-shared',
        runStreamed: async (_prompt, { signal } = {}) => ({
          events: (async function* () {
            yield { type: 'thread.started', thread_id: 'thread-r1-shared' };
            runACreated = true;
            await new Promise((resolve) => {
              if (signal?.aborted) return resolve();
              signal?.addEventListener('abort', resolve, { once: true });
            });
          })(),
        }),
      }),
    }),
  });

  const runnerB = new CodexSwarmRunner({
    store,
    ownerInstanceId: 'inst-B',
    stopPollIntervalMs: 25,
    createCodexClient: () => ({
      resumeThread: () => ({
        id: 'thread-r1-shared',
        runStreamed: async (_prompt, { signal } = {}) => ({
          events: (async function* () {
            turnBStarted = true;
            await new Promise((resolve) => {
              releaseTurnB = resolve;
              signal?.addEventListener(
                'abort',
                () => {
                  turnBAborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            if (!signal?.aborted) {
              yield {
                type: 'item.completed',
                item: { id: 'item_b', type: 'agent_message', text: 'Turn B succeeded' },
              };
              yield { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } };
            }
          })(),
        }),
      }),
    }),
  });
  t.after(async () => {
    if (releaseTurnB) releaseTurnB();
    await runnerA.shutdownAll().catch(() => {});
    await runnerB.shutdownAll().catch(() => {});
  });

  // Seed worktree metadata so runnerA uses existing clean worktree
  store.upsertWorkerState(plan.id, 'builder', {
    status: 'pending',
    workspace: 'share',
    sandbox: 'workspace-write',
    workingDirectory: wtDir,
    worktreePath: wtDir,
    repoRoot: spaces.builder.repoRoot,
    branch: spaces.builder.branch,
  });

  runnerA.startPlan(plan.id);
  assert.equal(await waitUntil(() => runACreated, 4000), true, 'turn A should start');

  // The exact moment runnerA settles its aborted R1, runnerB immediately resumes R2!
  let resumedRunId = null;
  runnerA.events.once('worker:settled', () => {
    const resumed = runnerB.sendWorkerMessage(plan.id, 'builder', 'Continue on R2');
    resumedRunId = store.getWorkerState(plan.id, 'builder')?.runId || null;
    assert.ok(resumed.threadId);
  });

  const stopRes = await runnerA.stopWorkers(plan.id, {
    workerName: 'builder',
    cleanupWorktree: true,
    stopTimeoutMs: 400,
  });

  assert.equal(await waitUntil(() => turnBStarted, 3000), true, 'runnerB must start R2');
  await new Promise((r) => setTimeout(r, 120));

  const stateDuringB = store.getWorkerState(plan.id, 'builder');
  assert.equal(turnBAborted, false, 'R1: runnerA stale stop must NEVER abort runnerB R2');
  assert.equal(stateDuringB?.runId, resumedRunId, 'R1: runnerB runId must stay active');
  assert.equal(stateDuringB?.status, 'running', 'R1: runnerB must NOT be put into stopping/cancelled');
  assert.equal(stateDuringB?.stopRequestedRunId, null, 'R1: stopRequestedRunId must stay null for R2');
  assert.ok(fs.existsSync(wtDir), 'R1: runnerB clean Git worktree must NOT be deleted');
  assert.equal(Boolean(stopRes.stopped[0]?.cleanup?.worktreeRemoved), false);

  // Release runnerB and verify clean completion
  releaseTurnB();
  assert.equal(
    await waitUntil(() => store.getWorkerState(plan.id, 'builder')?.status === 'completed', 4000),
    true,
    'R1: runnerB must complete cleanly',
  );
  assert.ok(fs.existsSync(wtDir), 'R1: worktree must still exist after runnerB completes');
});

// =========================================================================
// 2. R2: stopWorkers must flush/preserve cached completed terminal state instead
//    of overwriting disk with cancelled and dropping the completed response
// =========================================================================
test('2. R2: stopWorkers preserves pending in-memory completed terminal state after transient EIO', { timeout: 15_000 }, async (t) => {
  const dir = makeTempDir(t, 'v277-r2-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const plan = store.createPlan({
    swarmTitle: 'R2 Stop vs EIO Completed',
    goal: 'Do not wipe completed response on stopWorkers',
    approvalMode: 'auto',
    workers: [makeWorkerDef('writer')],
    cwd: dir,
    conversationId: 'conv-r2',
  });
  store.markPlanLaunched(plan.id);

  let injectCompletedEio = true;
  const origUpdate = store.updateWorkerState.bind(store);
  store.updateWorkerState = (pid, wName, updaterFn, opts) => {
    const cur = store.getWorkerState(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (injectCompletedEio && preview?.status === 'completed') {
      const err = new Error('Simulated transient EIO on terminal completed write');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate(pid, wName, updaterFn, opts);
  };

  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: () => ({
      startThread: () => ({
        id: 'thread-r2',
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: 'thread.started', thread_id: 'thread-r2' };
            yield {
              type: 'item.completed',
              item: { id: 'm1', type: 'agent_message', text: 'Critical final answer R2' },
            };
            yield { type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 8 } };
          })(),
        }),
      }),
    }),
  });
  t.after(async () => {
    await runner.shutdownAll().catch(() => {});
  });

  runner.startPlan(plan.id);
  assert.equal(
    await waitUntil(() => runner.failedPersistStates.size === 1 && !runner.isWorkerActive(plan.id, 'writer'), 4000),
    true,
    'completed terminal state should sit in failedPersistStates after 3x EIO',
  );
  assert.equal(store.getWorkerState(plan.id, 'writer')?.status, 'running');

  // Storage recovers, and stopWorkers is immediately called
  injectCompletedEio = false;
  const stopRes = await runner.stopWorkers(plan.id, { workerName: 'writer' });

  const diskAfter = store.getWorkerState(plan.id, 'writer');
  assert.equal(diskAfter?.status, 'completed', 'R2: disk must receive flushed completed status, not cancelled');
  assert.equal(diskAfter?.lastMessage, 'Critical final answer R2', 'R2: completed response must be preserved');
  assert.equal(diskAfter?.turns?.length, 1, 'R2: archived turn must be preserved');
  assert.equal(stopRes.stopped[0]?.status, 'completed');
});

// =========================================================================
// 3. R3: Resumed turn hitting initial_read EIO + terminal EIO must NEVER wipe
//    prior turns, changedFiles, or cumulative token usage upon flush
// =========================================================================
test('3. R3: resumed turn initial_read EIO + terminal flush preserves prior turns, changedFiles, and totalUsage', { timeout: 15_000 }, async (t) => {
  const dir = makeTempDir(t, 'v277-r3-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const plan = store.createPlan({
    swarmTitle: 'R3 Resume EIO History Preservation',
    goal: 'Preserve prior turns and cumulative usage on initial_read + terminal EIO',
    approvalMode: 'auto',
    workers: [makeWorkerDef('editor')],
    cwd: dir,
    conversationId: 'conv-r3',
  });
  store.markPlanLaunched(plan.id);
  store.upsertWorkerState(plan.id, 'editor', {
    status: 'completed',
    threadId: 'thread-r3',
    workingDirectory: dir,
    lastMessage: 'Turn 1 answer',
    changedFiles: ['prior.txt'],
    totalUsage: { input_tokens: 90, cached_input_tokens: 0, output_tokens: 40 },
    turns: [
      {
        turnIndex: 1,
        status: 'completed',
        prompt: 'Turn 1',
        response: 'Turn 1 answer',
        usage: { input_tokens: 90, cached_input_tokens: 0, output_tokens: 40 },
      },
    ],
  });

  let failNextInitialRead = false;
  let failTerminalWrite = true;
  const origGet = store.getWorkerState.bind(store);
  const origUpdate = store.updateWorkerState.bind(store);
  store.getWorkerState = (pid, wName) => {
    if (failNextInitialRead) {
      failNextInitialRead = false;
      const err = new Error('Simulated initial_read EIO');
      err.code = 'EIO';
      throw err;
    }
    return origGet(pid, wName);
  };
  store.updateWorkerState = (pid, wName, updaterFn, opts) => {
    const cur = origGet(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (failTerminalWrite && preview?.status === 'completed') {
      const err = new Error('Simulated terminal EIO');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate(pid, wName, updaterFn, opts);
  };

  let onTurnRunStart = false;
  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: () => ({
      resumeThread: () => ({
        id: 'thread-r3',
        runStreamed: async () => ({
          events: (async function* () {
            onTurnRunStart = true;
            yield {
              type: 'item.completed',
              item: { id: 'm2', type: 'agent_message', text: 'Turn 2 answer' },
            };
            yield { type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } };
          })(),
        }),
      }),
    }),
  });
  t.after(async () => {
    await runner.shutdownAll().catch(() => {});
  });

  // Trigger initial_read EIO right after claimWorkerLease finishes
  const origClaim = store.claimWorkerLease.bind(store);
  store.claimWorkerLease = (...args) => {
    const res = origClaim(...args);
    if (res?.claimed) failNextInitialRead = true;
    return res;
  };

  runner.sendWorkerMessage(plan.id, 'editor', 'Turn 2 follow-up');
  assert.equal(
    await waitUntil(() => onTurnRunStart && runner.failedPersistStates.size === 1 && !runner.isWorkerActive(plan.id, 'editor'), 4000),
    true,
  );

  // Storage recovers -> flush cached terminal state
  failTerminalWrite = false;
  runner.flushAllFailedPersistStates();

  const diskAfter = origGet(plan.id, 'editor');
  assert.equal(diskAfter?.status, 'completed');
  assert.equal(diskAfter?.turns?.length, 2, 'R3: must keep Turn 1 AND Turn 2');
  assert.equal(diskAfter?.turns?.[0]?.response, 'Turn 1 answer', 'R3: Turn 1 response must survive');
  assert.equal(diskAfter?.turns?.[1]?.response, 'Turn 2 answer', 'R3: Turn 2 response must be appended');
  assert.ok(diskAfter?.changedFiles?.includes('prior.txt'), 'R3: prior.txt must remain in changedFiles');
  assert.equal(diskAfter?.totalUsage?.input_tokens, 93, 'R3: cumulative input tokens must be 90 + 3 = 93');
});

// =========================================================================
// 4. R4: scope:"plan" without planId & conflicting planId + planIds fail closed
// =========================================================================
test('4. R4: codex_reclaim_resources fails closed on scope="plan" missing planId and conflicting planId+planIds', async (t) => {
  const dir = makeTempDir(t, 'v277-r4-');
  const { store, client } = await connectTestServer(t, dir);

  const planA = store.createPlan({
    swarmTitle: 'Plan A',
    goal: 'A',
    approvalMode: 'auto',
    workers: [makeWorkerDef('wA')],
    cwd: dir,
    conversationId: 'conv-r4',
  });
  const planB = store.createPlan({
    swarmTitle: 'Plan B',
    goal: 'B',
    approvalMode: 'auto',
    workers: [makeWorkerDef('wB')],
    cwd: dir,
    conversationId: 'conv-r4',
  });
  for (const p of [planA, planB]) {
    store.markPlanLaunched(p.id);
    store.upsertWorkerState(p.id, p.workers[0].name, {
      status: 'completed',
      finishedAt: '2025-01-01T00:00:00.000Z',
    });
  }

  // Case 1: scope="plan" with NO planId must fail closed instead of deleting whole conversation
  const resNoId = await client.callTool({
    name: 'codex_reclaim_resources',
    arguments: {
      conversationId: 'conv-r4',
      scope: 'plan',
      forceAllFinished: true,
    },
  });
  assert.equal(resNoId.isError, true, 'R4: scope="plan" without planId must error');
  assert.equal(resNoId.structuredContent?.errorCode, 'INVALID_PLAN_ID');
  assert.ok(store.getPlan(planA.id) && store.getPlan(planB.id), 'R4: neither plan may be deleted');

  // Case 2: conflicting planId=A and planIds=[B] must fail closed instead of unioning
  const resConflict = await client.callTool({
    name: 'codex_reclaim_resources',
    arguments: {
      conversationId: 'conv-r4',
      scope: 'plan',
      planId: planA.id,
      planIds: [planB.id],
      forceAllFinished: true,
    },
  });
  assert.equal(resConflict.isError, true, 'R4: conflicting planId + planIds must error');
  assert.equal(resConflict.structuredContent?.errorCode, 'CONFLICTING_RECLAIM_SCOPE');
  assert.ok(store.getPlan(planA.id) && store.getPlan(planB.id), 'R4: conflicting call must not delete A or B');
});

// =========================================================================
// 5. R5 + R25: Blank selectors & whitespace inputs fail closed before mutating state
// =========================================================================
test('5. R5+R25: blank workerName in stop, whitespace message in send, and blank retryFailedWorkers fail closed', async (t) => {
  const dir = makeTempDir(t, 'v277-r5-');
  let sdkTurnCalls = 0;
  const { store, client } = await connectTestServer(t, dir, {
    createCodexClient: () => ({
      startThread: () => ({
        id: 't-start',
        runStreamed: async () => {
          sdkTurnCalls++;
          return { events: (async function* () {})() };
        },
      }),
      resumeThread: () => ({
        id: 't-resume',
        runStreamed: async () => {
          sdkTurnCalls++;
          return { events: (async function* () {})() };
        },
      }),
    }),
  });

  // Plan 1: approved (unlaunched) — test R5 (empty workerName) & R25 (blank retryFailedWorkers)
  const approvedPlan = store.createPlan({
    swarmTitle: 'Approved Plan',
    goal: 'Stay approved on invalid inputs',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1'), makeWorkerDef('w2')],
    cwd: dir,
    conversationId: 'conv-r5',
  });

  const stopBlank = await client.callTool({
    name: 'codex_worker_stop',
    arguments: { conversationId: 'conv-r5', planId: approvedPlan.id, workerName: '' },
  });
  assert.equal(stopBlank.isError, true, 'R5: empty workerName must be rejected');
  assert.equal(store.getWorkerState(approvedPlan.id, 'w1'), null, 'R5: w1 must not be cancelled');
  assert.equal(store.getWorkerState(approvedPlan.id, 'w2'), null, 'R5: w2 must not be cancelled');

  const retryBlank = await client.callTool({
    name: 'codex_swarm_run',
    arguments: { conversationId: 'conv-r5', planId: approvedPlan.id, retryFailedWorkers: ['  '] },
  });
  assert.equal(retryBlank.isError, true, 'R25: blank retryFailedWorkers item must fail closed');
  assert.equal(store.getPlan(approvedPlan.id)?.status, 'approved', 'R25: plan must remain approved, not launched');
  assert.equal(sdkTurnCalls, 0);

  // Plan 2: completed resumable worker — test R25 whitespace-only message in codex_worker_send
  const donePlan = store.createPlan({
    swarmTitle: 'Done Plan',
    goal: 'Reject whitespace follow-up',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-r5',
  });
  store.markPlanLaunched(donePlan.id);
  store.upsertWorkerState(donePlan.id, 'w1', {
    status: 'completed',
    threadId: 'thread-done-r25',
    workingDirectory: dir,
    turns: [{ turnIndex: 1, status: 'completed' }],
  });

  const wsSend = await client.callTool({
    name: 'codex_worker_send',
    arguments: {
      conversationId: 'conv-r5',
      planId: donePlan.id,
      workerName: 'w1',
      message: '   \t\n  ',
    },
  });
  assert.equal(wsSend.isError, true, 'R25: whitespace-only message must be rejected');
  assert.equal(sdkTurnCalls, 0, 'R25: whitespace-only message must not invoke SDK');
  assert.equal(store.getWorkerState(donePlan.id, 'w1')?.turns?.length, 1);
});

// =========================================================================
// 6. R6: codex_worker_status returns settled boolean & post-disarm autoWake state
// =========================================================================
test('6. R6: codex_worker_status returns refreshed disarmed autoWake and settled=true when all workers finished', async (t) => {
  const dir = makeTempDir(t, 'v277-r6-');
  const { store, client } = await connectTestServer(t, dir);

  const plan = store.createPlan({
    swarmTitle: 'R6 Settled Status',
    goal: 'Return settled=true and disarmed autoWake',
    approvalMode: 'auto',
    workers: [makeWorkerDef('wA'), makeWorkerDef('wB')],
    cwd: dir,
    conversationId: 'conv-r6',
  });
  store.markPlanLaunched(plan.id);
  store.armPlanAutoWake(plan.id, { reason: 'launch' });
  store.upsertWorkerState(plan.id, 'wA', { status: 'completed', finishedAt: '2026-12-07T10:00:00.000Z', turns: [{ turnIndex: 1, status: 'completed' }] });
  store.upsertWorkerState(plan.id, 'wB', { status: 'completed', finishedAt: '2026-12-07T10:00:01.000Z', turns: [{ turnIndex: 1, status: 'completed' }] });

  const statusRes = await client.callTool({
    name: 'codex_worker_status',
    arguments: { conversationId: 'conv-r6', planId: plan.id },
  });
  assert.equal(statusRes.isError, undefined);
  assert.equal(statusRes.structuredContent?.settled, true, 'R6: structuredContent.settled must be true');
  assert.equal(statusRes.structuredContent?.plan?.autoWake?.armed, false, 'R6: returned plan must reflect disarmed autoWake');
  assert.equal(statusRes.structuredContent?.autoWakeStatus?.armed, false, 'R6: autoWakeStatus.armed must be false');
});

// =========================================================================
// 7. R7: Sidecar keeps lease renewed during pendingAck EIO so second Sidecar
//    cannot steal lease and duplicate-send the same settlement wake
// =========================================================================
test('7. R7: Sidecar renews delivery lease across pendingAck EIO preventing duplicate wake from second Sidecar', { timeout: 15_000 }, async (t) => {
  const dir = makeTempDir(t, 'v277-r7-');
  const storeA = new CodexSwarmStore(path.join(dir, 'data'));
  const storeB = new CodexSwarmStore(path.join(dir, 'data'));

  let fakeNow = Date.parse('2026-12-07T12:00:00.000Z');
  const plan = storeA.createPlan({
    swarmTitle: 'R7 Pending Ack Lease Renewal',
    goal: 'No duplicate wake when ack save fails past initial lease',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-r7',
  });
  storeA.markPlanLaunched(plan.id);
  storeA.upsertWorkerState(plan.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  storeA.armPlanAutoWake(plan.id, { reason: 'launch', nowMs: fakeNow });

  // Inject EIO ONLY on recordPlanAutoWakeAttempt (while renewPlanAutoWakeDelivery still works)
  let failAckCount = 2;
  const origRecordA = storeA.recordPlanAutoWakeAttempt.bind(storeA);
  storeA.recordPlanAutoWakeAttempt = (pid, gen, opts) => {
    if (opts?.ok === true && failAckCount > 0) {
      failAckCount--;
      const err = new Error('Simulated ack save EIO');
      err.code = 'EIO';
      throw err;
    }
    return origRecordA(pid, gen, opts);
  };

  const sent = [];
  const sidecarA = new PlanAutoWakeManager({
    store: storeA,
    ownerId: 'sidecar-A',
    nowFn: () => fakeNow,
    deliveryLeaseMs: 4000,
    deliveryRenewIntervalMs: 40,
    scanIntervalMs: 60_000,
    sendMessageFn: async (cid, msg) => {
      sent.push({ from: 'A', cid, msg });
    },
  });
  const sidecarB = new PlanAutoWakeManager({
    store: storeB,
    ownerId: 'sidecar-B',
    nowFn: () => fakeNow,
    deliveryLeaseMs: 4000,
    deliveryRenewIntervalMs: 40,
    scanIntervalMs: 60_000,
    sendMessageFn: async (cid, msg) => {
      sent.push({ from: 'B', cid, msg });
    },
  });
  t.after(async () => {
    await sidecarA.close({ drainTimeoutMs: 500 });
    await sidecarB.close({ drainTimeoutMs: 500 });
  });

  await sidecarA.scanNow();
  assert.equal(sent.length, 1, 'sidecarA should send once');

  // Advance virtual clock in steps across the initial 4s lease window while ack EIO persists
  fakeNow += 2500;
  await new Promise((r) => setTimeout(r, 80));
  fakeNow += 2500; // now +5000ms > initial 4000ms lease!
  await new Promise((r) => setTimeout(r, 80));

  // Sidecar B scans after original lease expiry — must be blocked by A's active renewal!
  await sidecarB.scanNow();
  assert.equal(sent.length, 1, 'R7: sidecarB must NOT duplicate-send while sidecarA holds pendingAck renewal');

  // Allow ack to succeed on next flush
  failAckCount = 0;
  await sidecarA.scanNow();
  assert.equal(storeA.getPlan(plan.id)?.autoWake?.armed, false);
  assert.equal(sent.length, 1);
});

// =========================================================================
// 8. R8: Foreign ownerId late recordPlanAutoWakeAttempt must NOT exhaust retries,
//    disarm, or clear active ownerB's delivery lease
// =========================================================================
test('8. R8: foreign ownerId late failure or ACK cannot mutate attempts, armed, or active ownerB lease', async (t) => {
  const dir = makeTempDir(t, 'v277-r8-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const now = Date.parse('2026-12-07T12:00:00.000Z');
  const plan = store.createPlan({
    swarmTitle: 'R8 Owner Guard',
    goal: 'Guard recordPlanAutoWakeAttempt by ownerId',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-r8',
  });
  store.markPlanLaunched(plan.id);
  store.upsertWorkerState(plan.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store.armPlanAutoWake(plan.id, { reason: 'launch', nowMs: now });
  const gen = store.getPlan(plan.id).autoWake.generation;

  const claimB = store.claimPlanAutoWakeDelivery(plan.id, gen, {
    ownerId: 'sidecar-B',
    deltaKey: 'settled|w1=completed',
    allSettled: true,
    leaseMs: 15_000,
    nowMs: now,
  });
  assert.equal(claimB.claimed, true);

  // Foreign failure on maxAttempts=1 must NOT increment attempts or disarm!
  store.recordPlanAutoWakeAttempt(plan.id, gen, {
    ok: false,
    error: 'Stale error from A',
    ownerId: 'sidecar-A',
    maxAttempts: 1,
    allSettled: true,
    nowMs: now + 100,
  });
  const afterForeignFail = store.getPlan(plan.id).autoWake;
  assert.equal(afterForeignFail.armed, true, 'R8: foreign failure must NOT disarm');
  assert.equal(afterForeignFail.attempts, 0, 'R8: foreign failure must NOT increment attempts');
  assert.equal(afterForeignFail.inFlightOwner, 'sidecar-B');

  // Foreign partial success ACK must NOT clear B's lease!
  store.recordPlanAutoWakeAttempt(plan.id, gen, {
    ok: true,
    ownerId: 'sidecar-A',
    allSettled: false,
    notifiedWorkersPatch: { w1: 'completed|2026-12-07T12:00:00.000Z|1' },
    nowMs: now + 200,
  });
  const afterForeignAck = store.getPlan(plan.id).autoWake;
  assert.equal(afterForeignAck.inFlightOwner, 'sidecar-B', 'R8: foreign ACK must NOT clear B lease');
  const claimC = store.claimPlanAutoWakeDelivery(plan.id, gen, {
    ownerId: 'sidecar-C',
    deltaKey: 'settled|w1=completed',
    allSettled: true,
    leaseMs: 15_000,
    nowMs: now + 300,
  });
  assert.equal(claimC.claimed, false, 'R8: third client C must not steal B lease');
});

// =========================================================================
// 9. R15 + R16: manual_retry eligibility enforced atomically inside plan lock;
//    collected_by_status clears lastError and rejects manual retry
// =========================================================================
test('9. R15+R16: armPlanAutoWake(manual_retry) enforces eligibility inside lock and rejects sent/collected plans', async (t) => {
  const dir = makeTempDir(t, 'v277-r15-');
  const { store, client } = await connectTestServer(t, dir);

  const plan = store.createPlan({
    swarmTitle: 'R15/R16 Retry Lock',
    goal: 'Atomic retry eligibility',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-r15',
  });
  store.markPlanLaunched(plan.id);
  store.upsertWorkerState(plan.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store.armPlanAutoWake(plan.id, { reason: 'launch' });
  const gen1 = store.getPlan(plan.id).autoWake.generation;

  // Record a delivery error, then coordinator collects via codex_worker_status
  store.recordPlanAutoWakeAttempt(plan.id, gen1, {
    ok: false,
    error: 'Host busy once',
    allSettled: true,
    maxAttempts: 3,
  });
  await client.callTool({
    name: 'codex_worker_status',
    arguments: { conversationId: 'conv-r15', planId: plan.id },
  });
  const afterCollect = store.getPlan(plan.id).autoWake;
  assert.equal(afterCollect.disarmedReason, 'collected_by_status');
  assert.equal(afterCollect.lastError, null, 'R16: collected_by_status must clear stale lastError');

  const retryAfterCollect = await client.callTool({
    name: 'app_retry_auto_wake',
    arguments: { conversationId: 'conv-r15', planId: plan.id },
  });
  assert.equal(retryAfterCollect.isError, true, 'R16: must reject retry on already-collected plan');
  assert.equal(retryAfterCollect.structuredContent?.errorCode, 'AUTO_WAKE_NOT_RETRYABLE');
  assert.equal(store.getPlan(plan.id).autoWake.armed, false);

  // R15: Direct atomic store check — armPlanAutoWake(manual_retry) inside lock must reject already-sent plan!
  const sentPlan = store.createPlan({
    swarmTitle: 'R15 Sent Plan',
    goal: 'Reject concurrent manual_retry after sent',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-r15',
  });
  store.markPlanLaunched(sentPlan.id);
  store.armPlanAutoWake(sentPlan.id, { reason: 'launch' });
  store.recordPlanAutoWakeAttempt(sentPlan.id, store.getPlan(sentPlan.id).autoWake.generation, {
    ok: true,
    allSettled: true,
  });
  assert.throws(
    () => store.armPlanAutoWake(sentPlan.id, { reason: 'manual_retry', forceBump: true }),
    (err) => err?.code === 'AUTO_WAKE_NOT_RETRYABLE',
    'R15: store.armPlanAutoWake(manual_retry) must reject sent plan inside lock',
  );
});

// =========================================================================
// 10. R17 + R18 + R19: Partial launch metadata, uncapped flush retry, and
//     prelaunch cancel EIO preserving workspaceInfo
// =========================================================================
test('10. R17+R18+R19: partial launch reports unstartedWorkers, flush retries past 30 attempts, and prelaunch cancel EIO preserves workspaceInfo', async (t) => {
  const dir = makeTempDir(t, 'v277-r17-');
  const { store, runner, client } = await connectTestServer(t, dir, {
    createCodexClient: () => ({
      startThread: () => ({
        id: 'thread-r17',
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: 'thread.started', thread_id: 'thread-r17' };
            yield { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ok' } };
            yield { type: 'turn.completed' };
          })(),
        }),
      }),
    }),
  });

  // R17: 3 workers, 2nd claimWorkerLease throws FILE_LOCK_TIMEOUT
  const plan = store.createPlan({
    swarmTitle: 'R17 Partial Launch',
    goal: 'Report partial launch & arm auto-wake',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1'), makeWorkerDef('w2'), makeWorkerDef('w3')],
    cwd: dir,
    conversationId: 'conv-r17',
  });
  const origClaim = store.claimWorkerLease.bind(store);
  store.claimWorkerLease = (pid, wName, opts) => {
    if (pid === plan.id && wName === 'w2') {
      const err = new Error('Simulated lock timeout on w2');
      err.code = 'FILE_LOCK_TIMEOUT';
      throw err;
    }
    return origClaim(pid, wName, opts);
  };
  const runRes = await client.callTool({
    name: 'codex_swarm_run',
    arguments: { conversationId: 'conv-r17', planId: plan.id },
  });
  store.claimWorkerLease = origClaim;
  assert.equal(runRes.isError, true);
  assert.equal(runRes.structuredContent?.partialLaunch, true, 'R17: must flag partialLaunch');
  assert.deepEqual(runRes.structuredContent?.startedWorkers, ['w1']);
  assert.deepEqual(runRes.structuredContent?.unstartedWorkers, ['w2', 'w3']);
  assert.equal(runRes.structuredContent?.replayable, true);

  // R18: failedPersistFlushAttempts >= 30 must still schedule a timer while queue is non-empty
  runner.failedPersistStates.set('fake:w', { planId: 'fake', workerName: 'w', status: 'completed' });
  runner.failedPersistFlushAttempts = 35;
  if (runner.failedPersistFlushTimer) {
    clearTimeout(runner.failedPersistFlushTimer);
    runner.failedPersistFlushTimer = null;
  }
  // Trigger scheduling through public getEffectiveWorkerStates / private via remember
  // Verify by setting a real entry that fails flush and checking timer existence
  const plan18 = store.createPlan({
    swarmTitle: 'R18 Flush Retry Cap',
    goal: 'Never stop scheduling while queue non-empty',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w18')],
    cwd: dir,
    conversationId: 'conv-r18',
  });
  store.markPlanLaunched(plan18.id);
  store.upsertWorkerState(plan18.id, 'w18', { status: 'running', runId: 'run18' });
  const origUpdate18 = store.upsertWorkerState.bind(store);
  store.upsertWorkerState = (pid, wName, patch) => {
    if (pid === plan18.id && patch?.status === 'cancelled') {
      const err = new Error('EIO');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate18(pid, wName, patch);
  };
  // Use R19 scenario as well: prelaunch cancel with workspaceInfo + EIO
  const { repo: repo19 } = setupWorktrees(t, [['seed19', 'share']]);
  const plan19 = store.createPlan({
    swarmTitle: 'R19 Prelaunch Cancel WorkspaceInfo',
    goal: 'Keep worktreePath and branch on EIO cancel',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w19', { workspace: 'share', sandbox: 'workspace-write' })],
    cwd: repo19,
    conversationId: 'conv-r19',
  });
  store.markPlanLaunched(plan19.id);
  // Seed pre-existing running state with stopRequestedAt so startPlan hits prelaunch cancel after prepareWorkerWorkspace
  const origWithLock = store.withWorkerLeaseLock.bind(store);
  const origUpdate19 = store.updateWorkerState.bind(store);
  let injectR19Eio = false;
  store.updateWorkerState = (pid, wName, updaterFn, opts) => {
    const cur = store.getWorkerState(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (pid === plan19.id && preview?.status === 'cancelled' && injectR19Eio) {
      const err = new Error('Simulated prelaunch cancel EIO');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate19(pid, wName, updaterFn, opts);
  };
  const origClaim19 = store.claimWorkerLease.bind(store);
  let r19StopInjected = false;
  store.claimWorkerLease = (pid, wName, opts) => {
    const res = origClaim19(pid, wName, opts);
    if (pid === plan19.id && !r19StopInjected) {
      r19StopInjected = true;
      // Mark stopRequested right after claim so the post-prepareWorkerWorkspace lock sees it!
      origUpdate18(pid, wName, {
        stopRequestedAt: new Date().toISOString(),
        stopRequestedBy: 'remote-r19',
        stopRequestedRunId: res.runId,
      });
      injectR19Eio = true;
    }
    return res;
  };
  runner.failedPersistFlushAttempts = 35;
  if (runner.failedPersistFlushTimer) {
    clearTimeout(runner.failedPersistFlushTimer);
    runner.failedPersistFlushTimer = null;
  }

  runner.startPlan(plan19.id);
  assert.ok(
    runner.failedPersistFlushTimer,
    'R18: flush timer must still be scheduled even when failedPersistFlushAttempts >= 30',
  );

  // Now recover I/O and flush -> verify worktreePath & branch survived on disk!
  injectR19Eio = false;
  store.claimWorkerLease = origClaim19;
  store.updateWorkerState = origUpdate19;
  store.upsertWorkerState = origUpdate18;
  runner.flushFailedPersistState(plan19.id, 'w19');
  const st19After = store.getWorkerState(plan19.id, 'w19');
  assert.equal(st19After?.status, 'cancelled');
  assert.ok(st19After?.worktreePath, 'R19: worktreePath must be preserved after EIO cancel flush');
  assert.ok(st19After?.branch, 'R19: branch must be preserved after EIO cancel flush');
  assert.equal(typeof origWithLock, 'function');
  runner.failedPersistStates.delete('fake:w');
});

// =========================================================================
// 11. R20 + R21 + R22: waitForPlan rollover turn status, same-status note update
//     with matching expectedUpdatedAt, and clean codex_worker_stop response
// =========================================================================
test('11. R20+R21+R22: waitForPlan reports R1 archived status on rollover, revise note update honors matching expectedUpdatedAt, and stop strips internal state', { timeout: 15_000 }, async (t) => {
  const dir = makeTempDir(t, 'v277-r20-');
  const { store, runner, client } = await connectTestServer(t, dir);

  // R20: R1 finishes completed AND R2 starts+fails before next 250ms poll tick
  const plan20 = store.createPlan({
    swarmTitle: 'R20 Rollover Status',
    goal: 'Return R1 completed not R2 failed',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-r20',
  });
  store.markPlanLaunched(plan20.id);
  store.upsertWorkerState(plan20.id, 'w1', {
    status: 'running',
    ownerInstanceId: 'other-instance',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
    runId: 'run-r1',
    activeTurnId: 'run-r1',
    turns: [],
  });
  const waitPromise = runner.waitForPlan(plan20.id, { timeoutSec: 5 });
  setTimeout(() => {
    store.upsertWorkerState(plan20.id, 'w1', {
      status: 'failed',
      ownerInstanceId: null,
      ownerPid: null,
      heartbeatAt: null,
      runId: null,
      activeTurnId: null,
      turns: [
        { turnIndex: 1, status: 'completed', response: 'R1 ok' },
        { turnIndex: 2, status: 'failed', error: 'R2 boom' },
      ],
    });
  }, 60);
  const waitRes = await waitPromise;
  assert.equal(waitRes.triggeredBy, 'w1');
  assert.equal(waitRes.triggeredStatus, 'completed', 'R20: must report R1 archived status completed, not R2 failed');

  // R21: Updating revision note on already revision_requested plan with matching expectedUpdatedAt succeeds
  const plan21 = store.createPlan({
    swarmTitle: 'R21 Same-Status Revise Note',
    goal: 'Allow note update when expectedUpdatedAt matches',
    approvalMode: 'confirm',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-r21',
  });
  const rev1 = await client.callTool({
    name: 'codex_plan_approve',
    arguments: {
      conversationId: 'conv-r21',
      planId: plan21.id,
      decision: 'revise',
      note: 'Initial note',
      expectedUpdatedAt: plan21.updatedAt,
    },
  });
  assert.equal(rev1.isError, undefined);
  const rev1UpdatedAt = rev1.structuredContent.plan.updatedAt;
  const rev2 = await client.callTool({
    name: 'codex_plan_approve',
    arguments: {
      conversationId: 'conv-r21',
      planId: plan21.id,
      decision: 'revise',
      note: 'Refined note',
      expectedUpdatedAt: rev1UpdatedAt,
    },
  });
  assert.equal(rev2.isError, undefined, 'R21: matching expectedUpdatedAt must allow updating revisionNote');
  assert.equal(rev2.structuredContent?.plan?.revisionNote, 'Refined note');

  // R22: codex_worker_stop must NOT leak internal state object in structuredContent.stopped[]
  const plan22 = store.createPlan({
    swarmTitle: 'R22 Strip Stop State',
    goal: 'Do not leak internal turns blob',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-r22',
  });
  store.markPlanLaunched(plan22.id);
  store.upsertWorkerState(plan22.id, 'w1', {
    status: 'completed',
    lastMessage: 'x'.repeat(50_000),
    turns: [{ turnIndex: 1, prompt: 'p'.repeat(50_000), response: 'r'.repeat(50_000), status: 'completed' }],
  });
  const stopRes = await client.callTool({
    name: 'codex_worker_stop',
    arguments: { conversationId: 'conv-r22', planId: plan22.id, workerName: 'w1' },
  });
  assert.equal(stopRes.isError, undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(stopRes.structuredContent.stopped[0], 'state'),
    false,
    'R22: public stopped[] entry must NOT include internal state blob',
  );
});

// =========================================================================
// 12. R23 + R24 + L1: Role override tier normalization, corrupt worker isolation
//     in listAvailableSessions, and L1 dead branch removal
// =========================================================================
test('12. R23+R24+L1: role override normalizes inherited priority tier, corrupt worker does not break listAvailableSessions, and L1 dead code removed', async (t) => {
  const dir = makeTempDir(t, 'v277-r23-');

  // R23: Global default model A supports priority; role override model B supports ONLY default
  const modelA = {
    slug: 'model-a',
    displayName: 'Model A',
    group: 'Codex',
    supportedEfforts: ['low', 'medium', 'high'],
    defaultReasoningLevel: 'high',
    defaultEffort: 'high',
    serviceTiers: [
      { id: 'default', name: 'Default' },
      { id: 'priority', name: 'Priority' },
    ],
  };
  const modelB = {
    slug: 'model-b',
    displayName: 'Model B',
    group: 'Codex',
    supportedEfforts: ['low', 'medium', 'high'],
    defaultReasoningLevel: 'high',
    defaultEffort: 'high',
    serviceTiers: [],
  };
  const catalog = {
    ok: true,
    models: [modelA, modelB],
    allModels: [modelA, modelB],
    groups: [
      {
        name: 'Codex',
        hidden: false,
        models: [modelA, modelB],
      },
    ],
  };
  const settings = {
    modelSelectionMode: 'agent_auto',
    defaultCodexModel: 'model-a',
    defaultCodexEffort: 'high',
    defaultCodexServiceTier: 'priority',
    agentAllowedModels: ['model-a', 'model-b'],
    roleOverrides: {
      reviewer: { model: 'model-b' },
    },
  };
  const res23 = resolveWorkerDraft(catalog, { name: 'rev', role: 'reviewer', task: 'Review' }, 0, settings);
  assert.equal(res23.ok, true);
  assert.equal(res23.worker.model, 'model-b', 'R23: role override model-b must NOT be dropped due to global priority tier');
  assert.equal(res23.worker.serviceTier, 'default', 'R23: inherited priority tier must normalize to default for model-b');

  // R24: Corrupt worker JSON in conv-corrupt must NOT crash listAvailableSessions or unbound dashboard
  const { store, client } = await connectTestServer(t, dir);
  const badPlan = store.createPlan({
    swarmTitle: 'Corrupt Session Plan',
    goal: 'Has corrupt worker JSON',
    approvalMode: 'auto',
    workers: [makeWorkerDef('wBad')],
    cwd: dir,
    conversationId: 'conv-corrupt',
  });
  store.markPlanLaunched(badPlan.id);
  const badPath = store.workerStatePath(badPlan.id, 'wBad');
  fs.mkdirSync(path.dirname(badPath), { recursive: true });
  fs.writeFileSync(badPath, '{corrupt json', 'utf8');

  const goodPlan = store.createPlan({
    swarmTitle: 'Healthy Session Plan',
    goal: 'Must still appear in unbound sessions',
    approvalMode: 'auto',
    workers: [makeWorkerDef('wGood')],
    cwd: dir,
    conversationId: 'conv-healthy',
  });
  store.markPlanLaunched(goodPlan.id);
  store.upsertWorkerState(goodPlan.id, 'wGood', { status: 'completed', threadId: 'th-good', workingDirectory: dir });

  const sessions = store.listAvailableSessions(15);
  assert.ok(
    sessions.some((s) => s.conversationId === 'conv-healthy'),
    'R24: healthy session must remain selectable despite another session corrupt worker JSON',
  );
  const dashRes = await client.callTool({
    name: 'app_get_dashboard_state',
    arguments: { surface: 'aux_pane' },
  });
  assert.equal(dashRes.isError, undefined, 'R24: unbound dashboard must succeed');
  assert.ok(dashRes.structuredContent.availableSessions.some((s) => s.conversationId === 'conv-healthy'));

  // L1: Dead duplicate branch removed from src/store.mjs
  const storeSrc = fs.readFileSync(path.join(repoRoot, 'src', 'store.mjs'), 'utf8');
  assert.equal(
    storeSrc.includes('(!allSettled || triggeredGen >= expectedGen)'),
    false,
    'L1: unreachable duplicate triggeredGen >= expectedGen branch must be removed',
  );
});

// =========================================================================
// 13. R9 + L2: Reclaim dirty confirm blocks count-only previews, mixed-version
//     truncated previews without capability, and missing planId on plan scope
// =========================================================================
test('13. R9+L2: dirty reclaim confirm disables on count-only or legacy truncated preview and plan scope without ID', { timeout: 25_000 }, async (t) => {
  const browser = await getBrowser();
  const dir = makeTempDir(t, 'v277-r9-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const reclaimer = new CodexResourceReclaimer({ store });
  const realStats = reclaimer.computeStatsForPlans([], { scope: 'conversation' });
  assert.equal(realStats.supportsConfirmedDirtyTargets, true, 'R9: real computeStatsForPlans must advertise supportsConfirmedDirtyTargets=true');

  // Subcase A: count-only preview (dirtyWorktrees=1, no dirtyWorktreeDetails)
  let currentStats = {
    reclaimableSessions: 0,
    reclaimableWorktrees: 0,
    dirtyWorktrees: 1,
    reclaimablePlans: 0,
    scope: 'conversation',
    isReclaiming: false,
  };
  let rev9 = 1;
  const reclaimCalls = [];
  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-r9',
    browser,
    onRev: async () => ({ status: 200, body: { rev: rev9 } }),
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            surface: 'aux_pane',
            boundConversationId: 'conv-r9',
            settings: { locale: 'en' },
            effectiveSettings: { locale: 'en' },
            globalSettings: { locale: 'en' },
            catalog: { allModels: [sampleModel], groups: [{ name: 'Codex', models: [sampleModel] }] },
            activePlan: null,
            workerStates: [],
            conversationPlans: [],
            reclaimStats: currentStats,
          },
        };
      }
      if (name === 'codex_reclaim_resources') {
        reclaimCalls.push(args);
        return { structuredContent: { summary: { reclaimedWorktrees: 0 } } };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  await p.locator('#btn-open-settings').click();
  await p.locator('#btn-toggle-reclaim').click();
  await p.locator('#rc-btn-dirty').click();
  await p.locator('#rc-do-dirty').waitFor({ state: 'visible' });
  assert.equal(
    await p.locator('#rc-do-dirty').isDisabled(),
    true,
    'R9: count-only preview without dirtyWorktreeDetails must disable #rc-do-dirty',
  );

  // Subcase B: mixed-version old Sidecar (0b5e0fd): 21 dirty trees, 20 shown, NO supportsConfirmedDirtyTargets / dirtyWorktreeDetailsTruncated
  currentStats = {
    reclaimableSessions: 0,
    reclaimableWorktrees: 0,
    dirtyWorktrees: 21,
    reclaimablePlans: 0,
    scope: 'conversation',
    dirtyWorktreeDetails: Array.from({ length: 20 }, (_, i) => ({
      planId: `p-${i}`,
      workerName: `w-${i}`,
      branch: `codex-swarm/w-${i}`,
      worktreePath: `C:/wt/w-${i}`,
    })),
    isReclaiming: false,
  };
  rev9 = 2;
  assert.equal(
    await waitUntil(async () => (await p.locator('#rc-confirm-box').innerText()).includes('w-19'), 4000),
    true,
  );
  assert.equal(
    await p.locator('#rc-do-dirty').isDisabled(),
    true,
    'R9: truncated preview from legacy Sidecar lacking confirmedDirtyTargets support must disable #rc-do-dirty',
  );

  // Subcase C: L2 — scope="plan" with missing scopedPlanId must disable #rc-do-safe
  await p.locator('#rc-do-cancel').click();
  currentStats = {
    reclaimableSessions: 1,
    reclaimableWorktrees: 1,
    dirtyWorktrees: 0,
    reclaimablePlans: 1,
    scope: 'plan',
    scopedPlanId: null,
    dirtyWorktreeDetails: [],
    supportsConfirmedDirtyTargets: true,
    isReclaiming: false,
  };
  rev9 = 3;
  assert.equal(
    await waitUntil(async () => (await p.locator('#rc-btn-dirty').isHidden()), 4000),
    true,
  );
  await p.locator('#rc-btn-safe').click();
  await p.locator('#rc-do-safe').waitFor({ state: 'visible' });
  assert.equal(
    await p.locator('#rc-do-safe').isDisabled(),
    true,
    'L2: scope="plan" with missing scopedPlanId must disable #rc-do-safe',
  );
  assert.equal(reclaimCalls.length, 0);
});

// =========================================================================
// 14. R10 + R14 + R26 + R27 + R29: Sidecar App UI state isolation & precision
// =========================================================================
test('14. R10+R14+R26+R27+R29: Stop-All plan binding, 503 switch clear+retry, first /api/rev sync, reset saveToken, per-plan retryWake & Turn 21 label', { timeout: 35_000 }, async (t) => {
  const browser = await getBrowser();

  // --- Part A: R10 (Stop-All bound to planId), R14 (conv switch 503 clears old plans & retries), R26 (first rev=2 triggers catch-up), R27 (reset saveToken), R29a (per-plan retryAutoWake) ---
  let activeCid = 'conv-A';
  let activePlanId = 'plan-A';
  let revValue = 1;
  let dashCalls = 0;
  let convBFailRemaining = 0;
  let releaseResetA = null;
  let releaseWakeA = null;
  const stopCalls = [];
  const wakeCalls = [];

  const makePlanObj = (id, title, awStatus = null) => ({
    id,
    conversationId: activeCid,
    swarmTitle: title,
    goal: title,
    status: 'launched',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    createdAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:01:00.000Z',
    autoWake: awStatus,
  });

  let settingsOverrideA = { defaultApprovalMode: 'auto' };
  let overrideActiveA = true;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-A',
    browser,
    onRev: async () => ({ status: 200, body: { rev: revValue } }),
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        dashCalls++;
        const cid = args?.conversationId || activeCid;
        if (cid === 'conv-B' && convBFailRemaining > 0) {
          convBFailRemaining--;
          return { isError: true, content: [{ type: 'text', text: 'HTTP 503 temporary unavailable' }] };
        }
        if (cid === 'conv-B') {
          const pB = makePlanObj('plan-conv-B', 'Conv B Plan');
          return {
            structuredContent: {
              surface: 'aux_pane',
              boundConversationId: 'conv-B',
              settings: { locale: 'en', defaultApprovalMode: 'confirm' },
              effectiveSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
              globalSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
              settingsOverride: {},
              overrideActive: false,
              overriddenKeys: [],
              catalog: { allModels: [sampleModel], groups: [{ name: 'Codex', models: [sampleModel] }] },
              activePlan: pB,
              autoWakeStatus: { armed: false, disarmedReason: 'max_retries_exceeded', attempts: 3, lastError: 'Host offline' },
              workerStates: [{ workerName: 'w1', status: 'completed', lastMessage: 'Done B' }],
              conversationPlans: [{ id: pB.id, swarmTitle: 'Conv B Plan', status: 'launched', workerCount: 1, completedCount: 1, runningCount: 0, createdAt: '2026-12-07T11:00:00.000Z', updatedAt: '2026-12-07T11:01:00.000Z' }],
              reclaimStats: { dirtyWorktrees: 0, reclaimableSessions: 0, reclaimableWorktrees: 0, reclaimablePlans: 0, scope: 'conversation', dirtyWorktreeDetails: [], supportsConfirmedDirtyTargets: true },
            },
          };
        }
        const curPlan = makePlanObj(activePlanId, activePlanId === 'plan-A' ? 'Plan A Title' : 'Plan B Title');
        return {
          structuredContent: {
            surface: 'aux_pane',
            boundConversationId: 'conv-A',
            settings: { locale: 'en', defaultApprovalMode: overrideActiveA ? 'auto' : 'confirm' },
            effectiveSettings: { locale: 'en', defaultApprovalMode: overrideActiveA ? 'auto' : 'confirm' },
            globalSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
            settingsOverride: settingsOverrideA,
            overrideActive: overrideActiveA,
            overriddenKeys: overrideActiveA ? ['defaultApprovalMode'] : [],
            catalog: { allModels: [sampleModel], groups: [{ name: 'Codex', models: [sampleModel] }] },
            activePlan: curPlan,
            autoWakeStatus: { armed: false, disarmedReason: 'max_retries_exceeded', attempts: 3, lastError: 'Host offline' },
            workerStates: [{ workerName: 'w1', status: 'running', currentActivity: 'Working' }],
            conversationPlans: [
              { id: 'plan-A', swarmTitle: 'Conv A Turn 1', status: 'launched', workerCount: 1, completedCount: 0, runningCount: 1, createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:01:00.000Z' },
              { id: 'plan-B', swarmTitle: 'Conv A Turn 2', status: 'launched', workerCount: 1, completedCount: 0, runningCount: 1, createdAt: '2026-12-07T10:02:00.000Z', updatedAt: '2026-12-07T10:03:00.000Z' },
            ],
            reclaimStats: { dirtyWorktrees: 0, reclaimableSessions: 0, reclaimableWorktrees: 0, reclaimablePlans: 0, scope: 'conversation', dirtyWorktreeDetails: [], supportsConfirmedDirtyTargets: true },
          },
        };
      }
      if (name === 'codex_worker_stop') {
        stopCalls.push(args);
        return { structuredContent: { planId: args.planId, stopped: [] } };
      }
      if (name === 'app_retry_auto_wake') {
        wakeCalls.push(args);
        if (args.planId === 'plan-A') {
          await new Promise((r) => {
            releaseWakeA = r;
          });
        }
        return {
          structuredContent: {
            planId: args.planId,
            autoWakeStatus: { armed: true, generation: 2, attempts: 0, lastError: null },
          },
        };
      }
      if (name === 'codex_set_settings') {
        if (args.resetConversationOverrides) {
          await new Promise((r) => {
            releaseResetA = r;
          });
          return {
            structuredContent: {
              settings: { locale: 'en', defaultApprovalMode: 'confirm' },
              effectiveSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
              globalSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
              settingsOverride: {},
              overrideActive: false,
              overriddenKeys: [],
            },
          };
        }
        settingsOverrideA = { defaultApprovalMode: 'auto' };
        overrideActiveA = true;
        return {
          structuredContent: {
            settings: { locale: 'en', defaultApprovalMode: 'auto' },
            effectiveSettings: { locale: 'en', defaultApprovalMode: 'auto' },
            globalSettings: { locale: 'en', defaultApprovalMode: 'confirm' },
            settingsOverride: settingsOverrideA,
            overrideActive: true,
            overriddenKeys: ['defaultApprovalMode'],
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    if (releaseResetA) releaseResetA();
    if (releaseWakeA) releaseWakeA();
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  // R26: Server advances to rev=2 before first /api/rev poll — must trigger a catch-up loadState!
  const callsAfterInitial = dashCalls;
  revValue = 2;
  assert.equal(
    await waitUntil(() => dashCalls > callsAfterInitial, 4000),
    true,
    'R26: initial /api/rev read must trigger catch-up refresh when initial snapshot lacks sidecarRev',
  );

  // R10: Arm "Stop All" on Plan A, then backend updates active plan to Plan B -> arm must clear!
  await p.locator('#btn-stop-all-arm').waitFor({ state: 'visible' });
  await p.locator('#btn-stop-all-arm').click();
  await p.locator('#btn-stop-all-yes').waitFor({ state: 'visible' });
  activePlanId = 'plan-B';
  revValue = 3;
  assert.equal(
    await waitUntil(async () => (await p.locator('#home-title').innerText()).includes('Plan B Title'), 4000),
    true,
  );
  assert.equal(
    await p.locator('#btn-stop-all-yes').count(),
    0,
    'R10: switching active plan from A to B must disarm Plan A Stop-All confirmation',
  );
  assert.equal(stopCalls.length, 0);

  // R29a: Start in-flight auto-wake retry on Plan A, switch to conv-B -> Plan B's Retry button must NOT be disabled!
  activePlanId = 'plan-A';
  revValue = 4;
  assert.equal(
    await waitUntil(async () => (await p.locator('#home-title').innerText()).includes('Plan A Title'), 4000),
    true,
  );
  await p.locator('#btn-autowake-retry').click();
  assert.equal(await waitUntil(() => typeof releaseWakeA === 'function', 3000), true);

  // R14: Switch conv-A -> conv-B with 1x 503 failure (rev unchanged!) -> conv-A turns must clear & conv-B must auto-retry and recover!
  convBFailRemaining = 1;
  activeCid = 'conv-B';
  await sidecarApp.emitConversationChange('conv-B');
  // Immediately after 503, old conv-A turn options must NOT linger in picker
  await new Promise((r) => setTimeout(r, 120));
  const convPickerVisibleDuring503 = await p.locator('#conv-plan-bar').isVisible();
  if (convPickerVisibleDuring503) {
    const optsTxt = await p.locator('#conv-plan-select').innerText();
    assert.equal(optsTxt.includes('Conv A Turn 1'), false, 'R14: conv-A history must not remain visible after switching to conv-B');
  }
  // Auto backoff retry must recover conv-B even though revValue stayed 4!
  assert.equal(
    await waitUntil(async () => (await p.locator('#home-title').innerText()).includes('Conv B Plan'), 5000),
    true,
    'R14: conv-B must recover via automatic backoff retry even when /api/rev is unchanged',
  );
  assert.equal(
    await p.locator('#btn-autowake-retry').isDisabled(),
    false,
    'R29a: in-flight retry on Plan A must NOT disable Retry Wake button on Conv B Plan',
  );
  releaseWakeA();

  // R27: Reset overrides in conv-A (hangs), switch B -> back A, save new override, then release stale reset -> must NOT clobber newer override!
  activeCid = 'conv-A';
  await sidecarApp.emitConversationChange('conv-A');
  assert.equal(
    await waitUntil(async () => (await p.locator('#home-title').innerText()).includes('Plan A Title'), 4000),
    true,
  );
  await p.locator('#btn-open-settings').click();
  await p.locator('#btn-reset-conv-overrides').waitFor({ state: 'visible' });
  await p.locator('#btn-reset-conv-overrides').click();
  await p.locator('#btn-reset-conv-confirm').waitFor({ state: 'visible' });
  await p.locator('#btn-reset-conv-confirm').click();
  assert.equal(await waitUntil(() => typeof releaseResetA === 'function', 3000), true);

  // Switch A -> B -> A, then save a fresh session override
  activeCid = 'conv-B';
  await sidecarApp.emitConversationChange('conv-B');
  assert.equal(
    await waitUntil(async () => (await p.locator('#home-title').innerText()).includes('Conv B Plan') || (await p.locator('#btn-scope-global').isVisible()), 4000),
    true,
  );
  activeCid = 'conv-A';
  await sidecarApp.emitConversationChange('conv-A');
  await new Promise((r) => setTimeout(r, 150));
  await p.locator('#btn-scope-conversation').click();
  await p.locator('#btn-approval-auto').click();
  await new Promise((r) => setTimeout(r, 100));

  // Release stale reset response from earlier A session
  releaseResetA();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(
    await p.locator('#btn-scope-conversation').evaluate((el) => el.classList.contains('active-iris')),
    true,
    'R27: late reset response must NOT revert scope tab back to global',
  );

  // --- Part B: R29b — 21 executed plans via real store + real MCP server -> latest displays Turn 21 ---
  const dir21 = makeTempDir(t, 'v277-r29b-');
  const { store: store21, client: client21 } = await connectTestServer(t, dir21);
  for (let i = 1; i <= 21; i++) {
    const p21 = store21.createPlan({
      swarmTitle: `Executed Round ${i}`,
      goal: `Goal ${i}`,
      approvalMode: 'auto',
      workers: [makeWorkerDef('w1')],
      cwd: dir21,
      conversationId: 'conv-21',
    });
    const ts = new Date(Date.parse('2026-12-07T01:00:00.000Z') + i * 60_000).toISOString();
    p21.createdAt = ts;
    p21.updatedAt = ts;
    p21.status = 'launched';
    p21.launchedAt = ts;
    store21.savePlan(p21);
    store21.upsertWorkerState(p21.id, 'w1', {
      status: 'completed',
      finishedAt: ts,
      turns: [{ turnIndex: 1, status: 'completed' }],
    });
  }
  const dash21 = await client21.callTool({
    name: 'app_get_dashboard_state',
    arguments: { surface: 'aux_pane', conversationId: 'conv-21' },
  });
  assert.equal(dash21.structuredContent.conversationPlans.length, 20);
  assert.equal(
    dash21.structuredContent.conversationPlans[0].turnNumber,
    21,
    'R29b: server must compute true 1-based turnNumber=21 before slicing to 20',
  );
  const app21 = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-21',
    browser,
    onTool: async (name, args) => client21.callTool({ name, arguments: args }),
  });
  t.after(async () => {
    await app21.close();
    assert.deepEqual(app21.errors, []);
  });
  await app21.page.locator('#conv-plan-select').waitFor({ state: 'visible' });
  const firstOptionText = await app21.page.locator('#conv-plan-select option').first().innerText();
  assert.ok(
    firstOptionText.includes('21'),
    `R29b: latest option should display Turn 21, got: ${firstOptionText}`,
  );
});

// =========================================================================
// 15. R11 + R12 + R13 + R28: Approval card rebind isolation, 3-way conflict
//     merge preserving remote additions, same-plan ontoolresult edit safety,
//     and reject conflict recovery
// =========================================================================
test('15. R11+R12+R13+R28: approval card rebind isolation, conflict merge keeps remote Bob, same-plan re-result keeps edits, and reject conflict recovers', { timeout: 30_000 }, async (t) => {
  const browser = await getBrowser();

  // --- R11: Rebind A -> B while A's retry_launch is in-flight must NOT lock B ---
  const planA = {
    id: 'plan-r11-A',
    status: 'approved',
    approvalMode: 'confirm',
    swarmTitle: 'Plan A Approved',
    updatedAt: '2026-12-07T10:00:00.000Z',
    workers: [makeWorkerDef('wA')],
  };
  const planB = {
    id: 'plan-r11-B',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'Plan B Awaiting',
    updatedAt: '2026-12-07T10:05:00.000Z',
    workers: [makeWorkerDef('wB')],
  };
  let releaseRetryA = null;
  const approveCallsR11 = [];

  const card11 = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: { ...planA } } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        const target = args.planId === planB.id ? planB : planA;
        return {
          structuredContent: {
            activePlan: { ...target },
            settings: { locale: 'en' },
            catalog: { allModels: [sampleModel], groups: [{ name: 'Codex', models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        const target = args.planId === planB.id ? planB : planA;
        return { structuredContent: { status: target.status, updatedAt: target.updatedAt, locale: 'en' } };
      }
      if (name === 'codex_plan_approve') {
        approveCallsR11.push(args);
        if (args.planId === planA.id) {
          await new Promise((r) => {
            releaseRetryA = r;
          });
          return { structuredContent: { plan: { ...planA, status: 'launched' } } };
        }
        return { structuredContent: { plan: { ...planB, status: 'launched' } } };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    if (releaseRetryA) releaseRetryA();
    await card11.close();
    assert.deepEqual(card11.errors, []);
  });

  await card11.frame.locator('#btn-retry-launch').waitFor({ state: 'visible' });
  await card11.frame.locator('#btn-retry-launch').click();
  assert.equal(await waitUntil(() => typeof releaseRetryA === 'function', 3000), true);

  // Rebind card to Plan B while A's retry_launch is in-flight!
  await card11.notify('ui/notifications/tool-result', { content: [], structuredContent: { plan: { ...planB } } });
  await card11.frame.locator('#btn-approve-launch').waitFor({ state: 'visible' });

  // Release A's response
  releaseRetryA();
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(
    await card11.frame.locator('#btn-approve-launch').isDisabled(),
    false,
    'R11: Plan B Approve button must be enabled after Plan A late response',
  );
  await card11.frame.locator('#btn-approve-launch').click();
  assert.equal(
    await waitUntil(() => approveCallsR11.some((c) => c.planId === planB.id), 3000),
    true,
    'R11: clicking Approve on Plan B must send RPC for Plan B',
  );

  // --- R12 + R13 + R28: Conflict preserves remote Bob, same-plan re-result preserves unsaved edit, and reject conflict recovers ---
  const r1 = '2026-12-07T11:00:00.000Z';
  const r2 = '2026-12-07T11:05:00.000Z';
  const r3 = '2026-12-07T11:10:00.000Z';
  const basePlan = {
    id: 'plan-r12',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'R12 Merge Test',
    updatedAt: r1,
    workers: [makeWorkerDef('alice', { task: 'Original Alice task' })],
  };
  const serverR2 = {
    ...basePlan,
    updatedAt: r2,
    workers: [
      makeWorkerDef('alice', { task: 'Original Alice task' }),
      makeWorkerDef('bob', { task: 'Remote added Bob' }),
    ],
  };
  const serverR3 = {
    ...serverR2,
    updatedAt: r3,
  };

  let releaseSave1 = null;
  let serverRev = 1;
  const updateCalls12 = [];
  const rejectCalls28 = [];

  const card12 = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: { ...basePlan } } },
    onTool: async (name, args) => {
      const curServer = serverRev === 1 ? basePlan : serverRev === 2 ? serverR2 : serverR3;
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: { ...curServer },
            settings: { locale: 'en' },
            catalog: { allModels: [sampleModel], groups: [{ name: 'Codex', models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        return { structuredContent: { status: 'awaiting_approval', updatedAt: curServer.updatedAt, locale: 'en' } };
      }
      if (name === 'codex_plan_update') {
        updateCalls12.push(args);
        if (updateCalls12.length === 1) {
          await new Promise((r) => {
            releaseSave1 = r;
          });
          serverRev = 2;
          return {
            isError: true,
            content: [{ type: 'text', text: 'PLAN_REVISION_CONFLICT' }],
            structuredContent: { errorCode: 'PLAN_REVISION_CONFLICT', plan: { ...serverR2 } },
          };
        }
        return {
          structuredContent: {
            plan: { ...serverR2, updatedAt: r2, workers: args.workers },
          },
        };
      }
      if (name === 'codex_plan_approve') {
        rejectCalls28.push(args);
        if (args.expectedUpdatedAt !== serverR3.updatedAt) {
          serverRev = 3;
          return {
            isError: true,
            content: [{ type: 'text', text: 'PLAN_REVISION_CONFLICT' }],
            structuredContent: { errorCode: 'PLAN_REVISION_CONFLICT', plan: { ...serverR3 } },
          };
        }
        return {
          structuredContent: {
            plan: { ...serverR3, status: 'cancelled' },
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    if (releaseSave1) releaseSave1();
    await card12.close();
    assert.deepEqual(card12.errors, []);
  });

  // Expand task editor on Alice
  await card12.frame.locator('[data-action="toggle-task"]').first().click();
  const taskArea = card12.frame.locator('[data-field="task"]').first();

  // R13: Edit task, then IMMEDIATELY before debounce saves, host re-delivers original toolResult for same plan!
  await taskArea.fill('Unsaved edit R13');
  await card12.notify('ui/notifications/tool-result', { content: [], structuredContent: { plan: { ...basePlan } } });
  assert.equal(
    await taskArea.inputValue(),
    'Unsaved edit R13',
    'R13: same-plan ontoolresult must NOT clobber unsaved local task edit',
  );

  // Wait for autosave #1 to be in flight, then type another edit on Alice (R12)
  assert.equal(await waitUntil(() => typeof releaseSave1 === 'function', 3000), true);
  await taskArea.fill('Alice edited in-flight R12');
  releaseSave1();

  await card12.frame.locator('.card-action-err').waitFor({ state: 'visible' });
  await new Promise((r) => setTimeout(r, 150));

  // Verify BOTH Alice (with local edit) AND remote-added Bob are present in draft!
  const workerNamesAfterConflict = await card12.frame.locator('[data-field="name"]').evaluateAll((els) => els.map((e) => e.value));
  assert.deepEqual(
    workerNamesAfterConflict,
    ['alice', 'bob'],
    'R12: conflict recovery must preserve remote-added Bob alongside edited Alice',
  );
  assert.equal(await taskArea.inputValue(), 'Alice edited in-flight R12');

  // R28: With dirty draft still present, click Reject -> hits conflict against serverR3 -> click Reject again -> must send r3 and succeed!
  serverRev = 3;
  await card12.frame.locator('#btn-reject-toggle').click();
  await card12.frame.locator('#btn-reject-submit').click();
  assert.equal(await waitUntil(() => rejectCalls28.length >= 1, 3000), true);
  assert.equal(rejectCalls28[0].expectedUpdatedAt, r2);
  await new Promise((r) => setTimeout(r, 150));
  await card12.frame.locator('#btn-reject-submit').click();
  assert.equal(await waitUntil(() => rejectCalls28.length >= 2, 3000), true);
  assert.equal(
    rejectCalls28[1].expectedUpdatedAt,
    r3,
    'R28: second reject click after conflict refresh must advance to server r3 instead of looping r2',
  );
});

// =========================================================================
// 16. L3: README staging accuracy & uniform 2.7.7 manifest/runtime version
// =========================================================================
test('16. L3: README documents os.tmpdir() staging accurately and version 2.7.7 is uniform across manifests and runtime', async () => {
  const zhReadme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const enReadme = fs.readFileSync(path.join(repoRoot, 'README.en.md'), 'utf8');
  assert.equal(zhReadme.includes('同卷的临时暂存目录'), false, 'L3: README.md should not claim same-volume staging');
  assert.ok(zhReadme.includes('os.tmpdir()'), 'L3: README.md should document os.tmpdir() staging');
  assert.equal(enReadme.includes('sibling temporary directory on the same volume'), false, 'L3: README.en.md should not claim sibling same-volume staging');
  assert.ok(enReadme.includes('os.tmpdir()'), 'L3: README.en.md should document os.tmpdir() staging');

  const pluginJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  const mcpJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mcp_config.json'), 'utf8'));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const sidecarJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'sidecars/codex_swarm_board/sidecar.json'), 'utf8'));

  const expectedVer = pkgJson.version;
  assert.ok(/^\d+\.\d+\.\d+$/.test(expectedVer), `expected valid semver, got ${expectedVer}`);
  assert.equal(pluginJson.version, expectedVer);
  assert.equal(pkgJson.version, expectedVer);
  assert.ok(mcpJson.mcpServers.codex_swarm.args.includes(`--plugin-version=${expectedVer}`));
  assert.ok(sidecarJson.description.includes(`v${expectedVer}`));
});
