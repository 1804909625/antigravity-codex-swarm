import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchTestBrowser, openApp, openSidecarApp } from './helpers/browser-host.mjs';
import { isolateGitEnvironment } from './helpers/git-environment.mjs';
import { git, setupWorktrees } from './helpers/worktree-fixture.mjs';

isolateGitEnvironment();

const testsDir = fileURLToPath(new URL('./', import.meta.url));
const repoRoot = path.resolve(testsDir, '..');
const root = path.resolve(process.env.SWARM_E2E_ROOT || repoRoot);
const uiDir = process.env.SWARM_E2E_UI_DIR
  ? path.resolve(process.env.SWARM_E2E_UI_DIR)
  : process.env.SWARM_TEST_USE_PREBUILT_UI === '1'
    ? path.join(repoRoot, 'ui')
    : path.join(root, 'ui');

const requireFromPlugin = createRequire(path.join(root, 'package.json'));
const { Client } = requireFromPlugin('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = requireFromPlugin('@modelcontextprotocol/sdk/inMemory.js');

const { createCodexSwarmServer } = await import(pathToFileURL(path.join(root, 'src/server.mjs')));
const { CodexSwarmStore } = await import(pathToFileURL(path.join(root, 'src/store.mjs')));
const { CodexSwarmRunner, prepareWorkerWorkspace } = await import(
  pathToFileURL(path.join(root, 'src/codex-runner.mjs'))
);
const { CodexResourceReclaimer } = await import(
  pathToFileURL(path.join(root, 'src/reclaimer.mjs'))
);
const { resolveWorkerDraft } = await import(pathToFileURL(path.join(root, 'src/router.mjs')));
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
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

function makeWorkerDef(name, overrides = {}) {
  return {
    name,
    role: 'coder',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'medium',
    workspace: 'inherit',
    sandbox: 'read-only',
    task: `Execute task for ${name}`,
    ...overrides,
  };
}

function makeSimpleCodexClient({
  threadId = '00000000-2760-4000-8000-000000000001',
  replyPrefix = 'Done',
} = {}) {
  let seq = 0;
  return () => ({
    startThread: () => ({
      runStreamed: async () => ({
        events: (async function* () {
          seq++;
          const tid = typeof threadId === 'function' ? threadId(seq) : threadId;
          yield { type: 'thread.started', thread_id: tid };
          yield {
            type: 'item.completed',
            item: { id: `m_${seq}`, type: 'agent_message', text: `${replyPrefix} ${seq}` },
          };
          yield { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } };
        })(),
      }),
    }),
    resumeThread: () => ({
      runStreamed: async () => ({
        events: (async function* () {
          seq++;
          yield {
            type: 'item.completed',
            item: { id: `m_${seq}`, type: 'agent_message', text: `${replyPrefix} resumed ${seq}` },
          };
          yield { type: 'turn.completed', usage: { input_tokens: 8, output_tokens: 4 } };
        })(),
      }),
    }),
  });
}

async function waitUntil(predicate, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(await predicate());
}

async function waitUntilSettled(runner, planId, timeoutSec = 5) {
  const deadline = Date.now() + timeoutSec * 1000;
  let res = null;
  while (Date.now() < deadline) {
    const remainingSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    res = await runner.waitForPlan(planId, { timeoutSec: remainingSec });
    if (res?.settled) return res;
  }
  return res;
}

async function createMcpHarness(t, opts = {}) {
  const dir = opts.dir || makeTempDir(t, 'codex-swarm-v276-');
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
  const client = new Client({ name: 'v276-test-client', version: '1.0.0' });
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

function makeDashboardPayload(cid, goalText, extra = {}) {
  const defaultGlobalSettings = {
    locale: 'en',
    defaultApprovalMode: 'confirm',
    modelSelectionMode: 'agent_auto',
    defaultCodexModel: 'gpt-5.3-codex',
    defaultCodexEffort: 'high',
    agentAllowedModels: ['gpt-5.3-codex'],
    autoReclaimEnabled: true,
    reclaimTtlHours: 168,
    reclaimSkipDirtyWorktrees: true,
  };
  const globalSettings = { ...defaultGlobalSettings, ...(extra.globalSettings || {}) };
  const effectiveSettings = { ...globalSettings, ...(extra.effectiveSettings || {}) };
  const settings = { ...effectiveSettings, ...(extra.settings || {}) };
  const catalogModels = extra.catalogModels || [sampleModel];
  return {
    structuredContent: {
      surface: 'aux_pane',
      boundConversationId: cid,
      unboundSession: extra.unboundSession ?? !cid,
      settings,
      effectiveSettings,
      globalSettings,
      settingsOverride: extra.settingsOverride || {},
      overrideActive: Boolean(extra.overrideActive),
      overriddenKeys: extra.overriddenKeys || [],
      catalog: extra.catalog || {
        models: catalogModels,
        allModels: catalogModels,
        groups: [{ name: 'Codex', models: catalogModels }],
      },
      effectiveAgentAllowedModels: extra.effectiveAgentAllowedModels || ['gpt-5.3-codex'],
      agentAllowedWhitelistFallback: Boolean(extra.agentAllowedWhitelistFallback),
      agentAllowedStaleSlugs: extra.agentAllowedStaleSlugs || [],
      activePlan:
        extra.activePlan !== undefined
          ? extra.activePlan
          : {
              id: extra.planId || `plan-${cid || 'global'}`,
              conversationId: cid || null,
              swarmTitle: extra.title || `Swarm ${cid || 'global'}`,
              goal: goalText,
              status: 'launched',
              workers: extra.workers || [
                {
                  name: 'starter',
                  role: 'coder',
                  model: 'gpt-5.3-codex',
                  reasoningEffort: 'high',
                  workspace: 'branch',
                  sandbox: 'workspace-write',
                  task: 'Start work',
                },
                {
                  name: 'helper',
                  role: 'reviewer',
                  model: 'gpt-5.3-codex',
                  reasoningEffort: 'medium',
                  workspace: 'inherit',
                  sandbox: 'read-only',
                  task: 'Review work',
                },
              ],
              createdAt: extra.createdAt || '2026-12-07T10:00:00.000Z',
              updatedAt: extra.updatedAt || '2026-12-07T10:01:00.000Z',
            },
      autoWakeStatus:
        extra.autoWakeStatus !== undefined
          ? extra.autoWakeStatus
          : {
              armed: false,
              attempts: 0,
              lastError: null,
              disarmedReason: 'sent',
              sidecarAlive: true,
            },
      workerStates: extra.workerStates || [
        {
          workerName: 'starter',
          status: 'completed',
          threadId: '00000000-2760-4000-8000-000000000101',
          resumable: true,
          lastMessage: 'Starter done',
          turns: [{ turnIndex: 1, status: 'completed', response: 'Starter done' }],
        },
        {
          workerName: 'helper',
          status: 'completed',
          threadId: '00000000-2760-4000-8000-000000000102',
          resumable: true,
          lastMessage: 'Helper done',
          turns: [{ turnIndex: 1, status: 'completed', response: 'Helper done' }],
        },
      ],
      conversationPlans: extra.conversationPlans || [
        {
          id: extra.planId || `plan-${cid || 'global'}`,
          swarmTitle: extra.title || `Swarm ${cid || 'global'}`,
          goal: goalText,
          status: 'launched',
          executed: true,
          workerCount: 2,
          completedCount: 2,
          runningCount: 0,
          createdAt: extra.createdAt || '2026-12-07T10:00:00.000Z',
          updatedAt: extra.updatedAt || '2026-12-07T10:01:00.000Z',
        },
      ],
      recentPlans: extra.recentPlans || [],
      conversationMemory: extra.conversationMemory || [],
      reclaimStats: extra.reclaimStats || {
        reclaimableSessions: 1,
        reclaimableWorktrees: 1,
        dirtyWorktrees: 0,
        dirtyWorktreeDetailsTruncated: 0,
        reclaimablePlans: 1,
        scope: cid ? 'conversation' : 'global',
        dirtyWorktreeDetails: [],
        isReclaiming: false,
      },
      codexStatus: { source: 'live', account: { loggedIn: true }, quota: { windows: [] } },
    },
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
// BACKEND / RUNNER / STORE / RECLAIMER / ROUTER / SERVER / SIDECAR (1 - 18)
// =========================================================================

// 1. D1: getEffectiveWorkerStates single-colon planId:workerName matching & safety guards
test('1. D1: getEffectiveWorkerStates matches single-colon planId:workerName during sustained EIO and respects deleted/newer-run guards', async (t) => {
  const { bundle, call, dir } = await createMcpHarness(t, {
    createCodexClient: makeSimpleCodexClient({
      threadId: '00000000-2760-4000-8000-0000000000d1',
      replyPrefix: 'D1 completed',
    }),
  });
  const cid = 'conv-d1';
  const plan = bundle.store.createPlan({
    swarmTitle: 'D1 Effective States',
    goal: 'Agree between waitForPlan and status under sustained EIO',
    approvalMode: 'auto',
    workers: [makeWorkerDef('coder')],
    cwd: dir,
    conversationId: cid,
  });

  let sustainEio = true;
  const origUpdate = bundle.store.updateWorkerState.bind(bundle.store);
  bundle.store.updateWorkerState = (pid, wName, updaterFn, opts) => {
    const cur = bundle.store.getWorkerState(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (sustainEio && preview?.status === 'completed') {
      const err = new Error('Sustained EIO on terminal write');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate(pid, wName, updaterFn, opts);
  };

  bundle.runner.startPlan(plan.id);
  const waitRes = await bundle.runner.waitForPlan(plan.id, { timeoutSec: 5 });
  assert.equal(waitRes.settled, true, 'D1: waitForPlan must see settled state');
  assert.equal(
    bundle.store.getWorkerState(plan.id, 'coder')?.status,
    'running',
    'disk stays running while sustained EIO blocks terminal persist',
  );

  // Under sustained EIO, getEffectiveWorkerStates AND codex_worker_status must agree with waitForPlan
  const effective = bundle.runner.getEffectiveWorkerStates(plan.id);
  assert.equal(effective.length, 1);
  assert.equal(
    effective[0].status,
    'completed',
    'D1: getEffectiveWorkerStates must match single-colon key planId:workerName',
  );
  const statusRes = await call('codex_worker_status', { conversationId: cid, planId: plan.id });
  assert.equal(statusRes.isError, undefined);
  assert.equal(
    statusRes.structuredContent.workers[0].status,
    'completed',
    'D1: codex_worker_status must agree with waitForPlan during sustained EIO',
  );

  // Guard A: Disk has a newer runId -> must NOT overlay stale fallback from older run
  bundle.store.upsertWorkerState(plan.id, 'coder', {
    status: 'running',
    runId: 'run_newer_other_instance',
    activeTurnId: 'run_newer_other_instance',
    ownerInstanceId: 'other-instance',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
  });
  const withNewerRun = bundle.runner.getEffectiveWorkerStates(plan.id);
  assert.equal(
    withNewerRun[0].status,
    'running',
    'D1: must NOT overlay stale failedPersistStates fallback onto a newer disk runId',
  );
  assert.equal(withNewerRun[0].runId, 'run_newer_other_instance');

  // Guard B: Re-seed fallback for current run and delete disk worker file -> must NOT resurrect deleted worker
  sustainEio = false;
  fs.rmSync(bundle.store.workerStatePath(plan.id, 'coder'), { force: true });
  const afterDelete = bundle.runner.getEffectiveWorkerStates(plan.id);
  assert.equal(
    afterDelete.length,
    0,
    'D1: must NOT resurrect deleted/reclaimed worker from failedPersistStates',
  );
});

// 2. D2a: Replaying startPlan during sustained EIO preserves failedPersistStates when claimWorkerLease fails/does not claim
test('2. D2a: replaying startPlan during sustained EIO preserves failedPersistStates when claimWorkerLease does not claim or throws', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d2a-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const plan = store.createPlan({
    swarmTitle: 'D2a StartPlan Replay',
    goal: 'Preserve failedPersistStates across startPlan replay under EIO',
    approvalMode: 'auto',
    workers: [makeWorkerDef('coder')],
    cwd: dir,
    conversationId: 'conv-d2a',
  });

  let sustainEio = true;
  const origUpdate = store.updateWorkerState.bind(store);
  store.updateWorkerState = (pid, wName, updaterFn, opts) => {
    const cur = store.getWorkerState(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (sustainEio && preview?.status === 'completed') {
      const err = new Error('Sustained EIO');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate(pid, wName, updaterFn, opts);
  };

  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: makeSimpleCodexClient({
      threadId: '00000000-2760-4000-8000-000000000d2a',
      replyPrefix: 'D2a finished',
    }),
  });
  t.after(() => runner.shutdownAll());

  runner.startPlan(plan.id);
  const w1 = await runner.waitForPlan(plan.id, { timeoutSec: 5 });
  assert.equal(w1.settled, true);
  const key = runner.runKey(plan.id, 'coder');
  assert.equal(runner.failedPersistStates.has(key), true);

  // Case 1: claimWorkerLease returns claimed=false (disk still running with live lease under sustained EIO)
  runner.startPlan(plan.id);
  assert.equal(
    runner.failedPersistStates.has(key),
    true,
    'D2a: startPlan replay returning claimed=false must preserve failedPersistStates',
  );
  assert.equal(runner.getEffectiveWorkerStates(plan.id)[0].status, 'completed');

  // Case 2: claimWorkerLease throws EIO
  const origClaim = store.claimWorkerLease.bind(store);
  store.claimWorkerLease = () => {
    const err = new Error('Lease write EIO');
    err.code = 'EIO';
    throw err;
  };
  assert.throws(() => runner.startPlan(plan.id), /Lease write EIO/);
  store.claimWorkerLease = origClaim;
  assert.equal(
    runner.failedPersistStates.has(key),
    true,
    'D2a: throwing claimWorkerLease must preserve failedPersistStates',
  );

  // Recovery once EIO clears
  sustainEio = false;
  assert.equal(runner.flushAllFailedPersistStates(), 1);
  assert.equal(store.getWorkerState(plan.id, 'coder')?.status, 'completed');
  assert.equal(runner.failedPersistStates.has(key), false);
});

// 3. D2b: Calling sendWorkerMessage during sustained EIO preserves failedPersistStates when claimWorkerLease fails
test('3. D2b: sendWorkerMessage during sustained EIO preserves failedPersistStates when claimWorkerLease fails or refuses', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d2b-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const plan = store.createPlan({
    swarmTitle: 'D2b SendWorkerMessage',
    goal: 'Preserve failedPersistStates across failed follow-up claim under EIO',
    approvalMode: 'auto',
    workers: [makeWorkerDef('coder')],
    cwd: dir,
    conversationId: 'conv-d2b',
  });

  let sustainEio = true;
  const origUpdate = store.updateWorkerState.bind(store);
  store.updateWorkerState = (pid, wName, updaterFn, opts) => {
    const cur = store.getWorkerState(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (sustainEio && preview?.status === 'completed') {
      const err = new Error('Sustained EIO');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate(pid, wName, updaterFn, opts);
  };

  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: makeSimpleCodexClient({
      threadId: '00000000-2760-4000-8000-000000000d2b',
      replyPrefix: 'D2b turn',
    }),
  });
  t.after(() => runner.shutdownAll());

  runner.startPlan(plan.id);
  const w1 = await runner.waitForPlan(plan.id, { timeoutSec: 5 });
  assert.equal(w1.settled, true);
  const key = runner.runKey(plan.id, 'coder');
  assert.equal(runner.failedPersistStates.has(key), true);

  // Case 1: claimWorkerLease refuses (disk still running with live lease) -> WORKER_BUSY
  assert.throws(
    () => runner.sendWorkerMessage(plan.id, 'coder', 'Follow up during EIO'),
    (err) => err.code === 'WORKER_BUSY',
  );
  assert.equal(
    runner.failedPersistStates.has(key),
    true,
    'D2b: WORKER_BUSY from claimWorkerLease must NOT delete failedPersistStates',
  );

  // Case 2: claimWorkerLease throws EIO
  const origClaim = store.claimWorkerLease.bind(store);
  store.claimWorkerLease = () => {
    const err = new Error('Resume claim EIO');
    err.code = 'EIO';
    throw err;
  };
  assert.throws(() => runner.sendWorkerMessage(plan.id, 'coder', 'Follow up EIO'), /Resume claim EIO/);
  store.claimWorkerLease = origClaim;
  assert.equal(
    runner.failedPersistStates.has(key),
    true,
    'D2b: throwing claimWorkerLease in sendWorkerMessage must preserve failedPersistStates',
  );

  // Clear EIO -> sendWorkerMessage flushes and resumes cleanly
  sustainEio = false;
  const resumed = runner.sendWorkerMessage(plan.id, 'coder', 'Follow up after recovery');
  assert.equal(resumed.status, 'running');
  const w2 = await runner.waitForPlan(plan.id, { timeoutSec: 5 });
  assert.equal(w2.settled, true);
  assert.equal(store.getWorkerState(plan.id, 'coder')?.status, 'completed');
});

// 4. D3a: flushFailedPersistState never resurrects a worker JSON after plan/worker deletion
test('4. D3a: flushFailedPersistState never resurrects worker JSON after worker or plan deletion', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d3a-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));

  let sustainEio = true;
  const origUpdate = store.updateWorkerState.bind(store);
  store.updateWorkerState = (pid, wName, updaterFn, opts) => {
    const cur = store.getWorkerState(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (sustainEio && preview?.status === 'completed') {
      const err = new Error('Sustained EIO');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate(pid, wName, updaterFn, opts);
  };

  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: makeSimpleCodexClient({
      threadId: '00000000-2760-4000-8000-000000000d3a',
      replyPrefix: 'D3a ok',
    }),
  });
  t.after(() => runner.shutdownAll());

  const planA = store.createPlan({
    swarmTitle: 'D3a Worker Deleted',
    goal: 'Delete worker file before flush',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-d3a',
  });
  const planB = store.createPlan({
    swarmTitle: 'D3a Plan Deleted',
    goal: 'Delete full plan before flush',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w2')],
    cwd: dir,
    conversationId: 'conv-d3a',
  });

  runner.startPlan(planA.id);
  runner.startPlan(planB.id);
  await runner.waitForPlan(planA.id, { timeoutSec: 5 });
  await runner.waitForPlan(planB.id, { timeoutSec: 5 });

  const keyA = runner.runKey(planA.id, 'w1');
  const keyB = runner.runKey(planB.id, 'w2');
  assert.equal(runner.failedPersistStates.has(keyA), true);
  assert.equal(runner.failedPersistStates.has(keyB), true);

  // Delete worker JSON for planA, and delete entire planB
  const workerPathA = store.workerStatePath(planA.id, 'w1');
  const workerPathB = store.workerStatePath(planB.id, 'w2');
  fs.rmSync(workerPathA, { force: true });
  store.deletePlanAndWorkerFiles(planB.id);

  // Clear EIO and attempt flush
  sustainEio = false;
  assert.equal(runner.flushFailedPersistState(planA.id, 'w1'), false);
  assert.equal(runner.flushFailedPersistState(planB.id, 'w2'), false);
  assert.equal(fs.existsSync(workerPathA), false, 'D3a: deleted worker JSON must not be resurrected');
  assert.equal(fs.existsSync(workerPathB), false, 'D3a: deleted plan worker JSON must not be resurrected');
  assert.equal(runner.failedPersistStates.has(keyA), false, 'D3a: stale entry for deleted worker must be dropped');
  assert.equal(runner.failedPersistStates.has(keyB), false, 'D3a: stale entry for deleted plan must be dropped');
});

// 5. D3b: flushFailedPersistState drops stale entry when disk has a newer runId (never overwrites newer run)
test('5. D3b: flushFailedPersistState drops stale entry when disk has newer runId and strips internal fields on valid flush', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d3b-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));

  let sustainEio = true;
  const origUpdate = store.updateWorkerState.bind(store);
  store.updateWorkerState = (pid, wName, updaterFn, opts) => {
    const cur = store.getWorkerState(pid, wName);
    const preview = typeof updaterFn === 'function' ? updaterFn(cur) : updaterFn;
    if (sustainEio && preview?.status === 'completed') {
      const err = new Error('Sustained EIO');
      err.code = 'EIO';
      throw err;
    }
    return origUpdate(pid, wName, updaterFn, opts);
  };

  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: makeSimpleCodexClient({
      threadId: '00000000-2760-4000-8000-000000000d3b',
      replyPrefix: 'Run A output',
    }),
  });
  t.after(() => runner.shutdownAll());

  const plan = store.createPlan({
    swarmTitle: 'D3b RunId Guard',
    goal: 'Do not clobber Instance B newer run',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w-stale'), makeWorkerDef('w-match')],
    cwd: dir,
    conversationId: 'conv-d3b',
  });

  runner.startPlan(plan.id);
  const settled5 = await waitUntilSettled(runner, plan.id, 5);
  assert.equal(settled5?.settled, true);

  const keyStale = runner.runKey(plan.id, 'w-stale');
  const keyMatch = runner.runKey(plan.id, 'w-match');
  assert.equal(runner.failedPersistStates.has(keyStale), true);
  assert.equal(runner.failedPersistStates.has(keyMatch), true);

  // Simulate Instance B starting a newer run on w-stale (even with expired lease so ONLY runId guard protects it!)
  store.upsertWorkerState(plan.id, 'w-stale', {
    status: 'running',
    ownerInstanceId: 'instance-b',
    ownerPid: 999999,
    heartbeatAt: '2020-01-01T00:00:00.000Z',
    runId: 'run_instance_b_newer',
    activeTurnId: 'run_instance_b_newer',
    lastMessage: 'From B',
  });

  sustainEio = false;
  // Stale entry must be dropped without overwriting Instance B
  assert.equal(runner.flushFailedPersistState(plan.id, 'w-stale'), false);
  const diskStale = store.getWorkerState(plan.id, 'w-stale');
  assert.equal(diskStale?.runId, 'run_instance_b_newer', 'D3b: newer runId on disk must survive');
  assert.equal(diskStale?.status, 'running', 'D3b: newer run must NOT be overwritten by stale Run A completion');
  assert.equal(runner.failedPersistStates.has(keyStale), false, 'D3b: stale failedPersistStates entry must be evicted');

  // Matching runId on w-match MUST flush cleanly and strip internal metadata fields
  assert.equal(runner.flushFailedPersistState(plan.id, 'w-match'), true);
  const diskMatch = store.getWorkerState(plan.id, 'w-match');
  assert.equal(diskMatch?.status, 'completed');
  assert.equal(Object.hasOwn(diskMatch, '_sourceRunId'), false, 'D3b: _sourceRunId must be stripped before persisting');
  assert.equal(Object.hasOwn(diskMatch, 'persistError'), false, 'D3b: persistError must be stripped');
  assert.equal(Object.hasOwn(diskMatch, 'persistErrorCode'), false, 'D3b: persistErrorCode must be stripped');
});

// 6. D4a: Instance A stopWorkers after local active exits never cancels Instance B's newer remote run or deletes B's live worktree
test('6. D4a: stopWorkers after local active exits never cancels Instance B newer remote run or deletes its live worktree', async (t) => {
  const { plan, spaces, store } = setupWorktrees(t, [['builder', 'branch']]);

  let releaseAbort;
  let streamEntered;
  const streamReady = new Promise((r) => {
    streamEntered = r;
  });

  const runnerA = new CodexSwarmRunner({
    store,
    ownerInstanceId: 'instance-a',
    createCodexClient: () => ({
      startThread: () => ({
        runStreamed: async (_prompt, { signal }) => ({
          events: (async function* () {
            yield { type: 'thread.started', thread_id: '00000000-2760-4000-8000-000000000d4a' };
            streamEntered();
            await new Promise((resolve) => {
              releaseAbort = resolve;
              if (signal?.aborted) resolve();
              signal?.addEventListener('abort', resolve, { once: true });
            });
          })(),
        }),
      }),
    }),
  });
  t.after(() => runnerA.shutdownAll());

  // Seed initial state so startPlan launches cleanly (setupWorktrees only prepared worktree dir)
  runnerA.startPlan(plan.id);
  await streamReady;

  const wtDir = store.getWorkerState(plan.id, 'builder')?.worktreePath || spaces.builder.worktreePath;
  assert.ok(fs.existsSync(wtDir), 'worktree must exist before stop');

  // Deterministically simulate Instance B claiming a newer live run the exact instant Instance A exits
  runnerA.events.once('worker:settled', () => {
    store.upsertWorkerState(plan.id, 'builder', {
      status: 'running',
      ownerInstanceId: 'instance-b',
      ownerPid: process.pid,
      heartbeatAt: new Date().toISOString(),
      runId: 'run_instance_b_live',
      activeTurnId: 'run_instance_b_live',
      worktreePath: wtDir,
      repoRoot: spaces.builder.repoRoot,
      branch: spaces.builder.branch,
    });
  });

  const stopRes = await runnerA.stopWorkers(plan.id, {
    workerName: 'builder',
    cleanupWorktree: true,
    forceDirtyWorktrees: true,
    stopTimeoutMs: 120,
  });
  if (releaseAbort) releaseAbort();

  const diskAfter = store.getWorkerState(plan.id, 'builder');
  assert.equal(
    diskAfter?.runId,
    'run_instance_b_live',
    'D4a: Instance B newer runId must remain intact on disk',
  );
  assert.equal(
    diskAfter?.ownerInstanceId,
    'instance-b',
    'D4a: Instance B lease owner must not be cleared',
  );
  assert.notEqual(
    diskAfter?.status,
    'cancelled',
    'D4a: Instance A must NEVER overwrite Instance B live run to cancelled',
  );
  assert.ok(
    fs.existsSync(wtDir),
    'D4a: Instance B live worktree must NOT be deleted by Instance A stopWorkers',
  );
  assert.equal(
    Boolean(stopRes.stopped[0]?.cleanup?.worktreeRemoved),
    false,
    'D4a: stopWorkers must not report removing Instance B live worktree',
  );
});

// 7. D4b: stopWorkers when initial state is null and Instance B claims before lock persists stopRequestedAt instead of dropping it
test('7. D4b: stopWorkers when initial state is null and Instance B claims before lock persists stopRequestedAt', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d4b-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const plan = store.createPlan({
    swarmTitle: 'D4b Null-to-Remote Stop',
    goal: 'Persist stopRequestedAt if remote claims before lock',
    approvalMode: 'auto',
    workers: [makeWorkerDef('ghost')],
    cwd: dir,
    conversationId: 'conv-d4b',
  });
  store.markPlanLaunched(plan.id);
  assert.equal(store.getWorkerState(plan.id, 'ghost'), null);

  const runnerA = new CodexSwarmRunner({
    store,
    ownerInstanceId: 'instance-a-stop',
  });
  t.after(() => runnerA.shutdownAll());

  // Inject Instance B live claim right as runnerA acquires the worker lock for the first time
  const origWithLock = store.withWorkerLock.bind(store);
  let injected = false;
  store.withWorkerLock = (pid, wName, fn, opts) => {
    if (!injected && pid === plan.id && wName === 'ghost') {
      injected = true;
      store.upsertWorkerState(plan.id, 'ghost', {
        status: 'running',
        ownerInstanceId: 'instance-b-live',
        ownerPid: process.pid,
        heartbeatAt: new Date().toISOString(),
        runId: 'run_ghost_b',
        activeTurnId: 'run_ghost_b',
      });
    }
    return origWithLock(pid, wName, fn, opts);
  };

  const stopRes = await runnerA.stopWorkers(plan.id, {
    workerName: 'ghost',
    stopTimeoutMs: 120,
  });
  store.withWorkerLock = origWithLock;

  const st = store.getWorkerState(plan.id, 'ghost');
  assert.equal(st?.status, 'stopping', 'D4b: remote worker must transition to stopping');
  assert.ok(st?.stopRequestedAt, 'D4b: stopRequestedAt MUST be persisted on disk');
  assert.equal(st?.stopRequestedBy, 'instance-a-stop');
  assert.equal(st?.stopRequestedRunId, 'run_ghost_b');
  assert.equal(st?.ownerInstanceId, 'instance-b-live');
  assert.equal(stopRes.stopped[0]?.timedOut, true);
});

// 8. D5a: computeStatsForPlans reports dirtyWorktreeDetailsTruncated when >20 dirty worktrees exist
test('8. D5a: computeStatsForPlans reports exact dirtyWorktreeDetailsTruncated when >20 dirty worktrees exist', async (t) => {
  const { temp, plan, spaces, state, store } = setupWorktrees(t, [
    ['real-a', 'branch'],
    ['real-b', 'branch'],
  ]);

  // Make the 2 real worktrees dirty
  fs.writeFileSync(path.join(spaces['real-a'].worktreePath, 'untracked-a.txt'), 'dirty a\n');
  fs.writeFileSync(path.join(spaces['real-b'].worktreePath, 'untracked-b.txt'), 'dirty b\n');
  state('real-a', { status: 'completed', finishedAt: '2026-12-07T09:00:00.000Z' });
  state('real-b', { status: 'completed', finishedAt: '2026-12-07T09:00:00.000Z' });

  const reclaimer = new CodexResourceReclaimer({ store });

  // <= 20 dirty worktrees -> truncated === 0
  const smallStats = reclaimer.computeStatsForPlans([plan], { scope: 'conversation' });
  assert.equal(smallStats.dirtyWorktrees, 2);
  assert.equal(smallStats.dirtyWorktreeDetails.length, 2);
  assert.equal(smallStats.dirtyWorktreeDetailsTruncated, 0);

  // Add 21 more finished workers pointing at existing paths (23 total dirty worktrees -> 3 truncated)
  const extraWorkers = [];
  for (let i = 1; i <= 21; i++) {
    extraWorkers.push(makeWorkerDef(`extra-${i}`, { workspace: 'branch' }));
  }
  const bigPlan = store.createPlan({
    swarmTitle: 'D5a Many Dirty Worktrees',
    goal: 'Verify truncation count above 20',
    approvalMode: 'auto',
    workers: extraWorkers,
    cwd: plan.cwd,
    conversationId: 'test',
  });
  store.markPlanLaunched(bigPlan.id);
  const stubsRoot = path.join(temp, 'outside-wt-stubs');
  fs.mkdirSync(stubsRoot, { recursive: true });
  for (let i = 1; i <= 21; i++) {
    const wtStub = path.join(stubsRoot, `stub-${i}`);
    fs.mkdirSync(wtStub, { recursive: true });
    store.upsertWorkerState(bigPlan.id, `extra-${i}`, {
      status: 'completed',
      finishedAt: '2026-12-07T09:00:00.000Z',
      workspace: 'branch',
      worktreePath: wtStub,
      branch: `codex-swarm/extra-${i}`,
      repoRoot: spaces['real-a'].repoRoot,
    });
  }

  const bigStats = reclaimer.computeStatsForPlans([plan, bigPlan], { scope: 'conversation' });
  assert.equal(bigStats.dirtyWorktrees, 23);
  assert.equal(bigStats.dirtyWorktreeDetails.length, 20);
  assert.equal(
    bigStats.dirtyWorktreeDetailsTruncated,
    3,
    'D5a: dirtyWorktreeDetailsTruncated must equal dirtyWorktrees - dirtyWorktreeDetails.length',
  );
});

// 9. D5b: codex_reclaim_resources with confirmedDirtyTargets deletes ONLY confirmed targets and aligns plan scope
test('9. D5b: codex_reclaim_resources with dirtyWorktreesOnly+confirmedDirtyTargets deletes only confirmed targets and skips unconfirmed dirty worktrees', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d5b-');
  const repo = path.join(dir, 'repo');
  const cwd = path.join(repo, 'app');
  fs.mkdirSync(cwd, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'E2E');
  git(repo, 'config', 'user.email', 'e2e@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', path.join(dir, 'no-hooks'));
  fs.writeFileSync(path.join(cwd, 'seed.txt'), 'seed\n');
  git(repo, 'add', 'app/seed.txt');
  git(repo, 'commit', '-qm', 'seed');

  const { bundle, call } = await createMcpHarness(t, { dir });
  const cid = 'conv-d5b';
  const plan = bundle.store.createPlan({
    swarmTitle: 'D5b Confirmed Dirty Targets',
    goal: 'Delete only confirmed dirty worktree',
    approvalMode: 'auto',
    workers: [
      makeWorkerDef('alpha', { workspace: 'branch' }),
      makeWorkerDef('beta', { workspace: 'branch' }),
    ],
    cwd,
    conversationId: cid,
  });
  bundle.store.markPlanLaunched(plan.id);

  const spaceAlpha = prepareWorkerWorkspace({
    plan,
    worker: plan.workers[0],
    worktreesDir: bundle.store.worktreesDir,
  });
  const spaceBeta = prepareWorkerWorkspace({
    plan,
    worker: plan.workers[1],
    worktreesDir: bundle.store.worktreesDir,
  });
  fs.writeFileSync(path.join(spaceAlpha.worktreePath, 'alpha-dirty.txt'), 'dirty alpha\n');
  fs.writeFileSync(path.join(spaceBeta.worktreePath, 'beta-dirty.txt'), 'dirty beta\n');

  bundle.store.upsertWorkerState(plan.id, 'alpha', {
    ...spaceAlpha,
    status: 'completed',
    finishedAt: '2026-12-07T09:00:00.000Z',
  });
  bundle.store.upsertWorkerState(plan.id, 'beta', {
    ...spaceBeta,
    status: 'completed',
    finishedAt: '2026-12-07T09:00:00.000Z',
  });

  // Confirm ONLY alpha; beta appeared after preview and is NOT in confirmedDirtyTargets
  const reclaimRes = await call('codex_reclaim_resources', {
    conversationId: cid,
    scope: 'conversation',
    dirtyWorktreesOnly: true,
    forceDirtyWorktrees: true,
    confirmedDirtyTargets: [
      { planId: plan.id, workerName: 'alpha', worktreePath: spaceAlpha.worktreePath },
    ],
  });
  assert.equal(reclaimRes.isError, undefined);
  assert.equal(reclaimRes.structuredContent.summary.reclaimedWorktrees, 1);
  assert.equal(reclaimRes.structuredContent.summary.skippedDirtyWorktrees, 1);
  assert.equal(
    fs.existsSync(spaceAlpha.worktreePath),
    false,
    'D5b: confirmed dirty target alpha must be deleted',
  );
  assert.equal(
    fs.existsSync(spaceBeta.worktreePath),
    true,
    'D5b: unconfirmed dirty worktree beta must NOT be deleted',
  );

  // D5 server scope check: cid-less pinned plan dashboard reports scope='plan' + scopedPlanId
  const cidlessPlan = bundle.store.createPlan({
    swarmTitle: 'Cidless Pinned Plan',
    goal: 'Check plan scope metadata',
    approvalMode: 'auto',
    workers: [makeWorkerDef('solo')],
    cwd,
  });
  bundle.store.markPlanLaunched(cidlessPlan.id);
  const dashPin = await call('app_get_dashboard_state', {
    surface: 'aux_pane',
    planId: cidlessPlan.id,
  });
  assert.equal(dashPin.structuredContent.reclaimStats.scope, 'plan');
  assert.equal(dashPin.structuredContent.reclaimStats.scopedPlanId, cidlessPlan.id);
});

// 10. D6a: codex_worker_stop returning stopping/timedOut does not mark a just-exited remote worker notified or disarm autoWake
test('10. D6a: codex_worker_stop returning stopping/timedOut does not mark just-exited remote worker notified or disarm autoWake', async (t) => {
  const { bundle, call, dir } = await createMcpHarness(t, { isSidecarBridge: false });
  const cid = 'conv-d6a';
  const plan = bundle.store.createPlan({
    swarmTitle: 'D6a Stop AutoWake Guard',
    goal: 'Do not swallow completion when stop timed out',
    approvalMode: 'auto',
    workers: [makeWorkerDef('remote-w')],
    cwd: dir,
    conversationId: cid,
  });
  bundle.store.markPlanLaunched(plan.id);
  bundle.store.upsertWorkerState(plan.id, 'remote-w', {
    status: 'running',
    ownerInstanceId: 'other-proc-d6a',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
    runId: 'run_d6a',
    turns: [],
  });
  bundle.store.armPlanAutoWake(plan.id, { reason: 'launch' });

  // Wrap stopWorkers so it returns quickly with timedOut=true/status='stopping', and right after
  // stopWorkers resolves (before server marks notified) the remote worker finishes on disk!
  const origStop = bundle.runner.stopWorkers.bind(bundle.runner);
  bundle.runner.stopWorkers = async (pid, opts = {}) => {
    const out = await origStop(pid, { ...opts, stopTimeoutMs: 100 });
    bundle.store.upsertWorkerState(plan.id, 'remote-w', {
      status: 'completed',
      ownerInstanceId: null,
      ownerPid: null,
      heartbeatAt: null,
      finishedAt: '2026-12-07T12:20:00.000Z',
      turns: [{ turnIndex: 1, status: 'completed', response: 'Finished just after stop timeout' }],
    });
    return out;
  };

  const stopRes = await call('codex_worker_stop', {
    conversationId: cid,
    planId: plan.id,
    workerName: 'remote-w',
  });
  bundle.runner.stopWorkers = origStop;
  assert.equal(stopRes.isError, undefined);
  assert.equal(stopRes.structuredContent.stopped[0].timedOut, true);

  const afterPlan = bundle.store.getPlan(plan.id);
  assert.equal(
    afterPlan.autoWake.armed,
    true,
    'D6a: timedOut/stopping stopWorkers result must NOT disarm autoWake when worker exited right after',
  );
  assert.equal(
    afterPlan.autoWake.notifiedWorkers?.['remote-w'],
    undefined,
    'D6a: timedOut/stopping worker must NOT be marked notified',
  );

  // Positive control: confirmed terminal cancel DOES mark notified and disarm settled plan
  const plan2 = bundle.store.createPlan({
    swarmTitle: 'D6a Confirmed Cancel',
    goal: 'Confirmed cancel disarms cleanly',
    approvalMode: 'auto',
    workers: [makeWorkerDef('local-w')],
    cwd: dir,
    conversationId: cid,
  });
  bundle.store.markPlanLaunched(plan2.id);
  bundle.store.armPlanAutoWake(plan2.id, { reason: 'launch' });
  const stop2 = await call('codex_worker_stop', {
    conversationId: cid,
    planId: plan2.id,
    workerName: 'local-w',
  });
  assert.equal(stop2.isError, undefined);
  assert.equal(stop2.structuredContent.stopped[0].status, 'cancelled');
  assert.equal(bundle.store.getPlan(plan2.id).autoWake.armed, false);
});

// 11. D6b: codex_worker_send on settled plan when target fails synchronously still wakes coordinator (excluded from sibling snapshot)
test('11. D6b: codex_worker_send on settled plan when target fails synchronously excludes target from sibling snapshot and wakes coordinator', async (t) => {
  const { bundle, call, dir } = await createMcpHarness(t, {
    isSidecarBridge: false,
    createCodexClient: () => ({
      resumeThread: () => {
        throw new Error('Synchronous resumeThread crash');
      },
    }),
  });
  const cid = 'conv-d6b';
  const plan = bundle.store.createPlan({
    swarmTitle: 'D6b Sync Failure Followup Wake',
    goal: 'Wake coordinator on synchronous follow-up failure',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1'), makeWorkerDef('w2')],
    cwd: dir,
    conversationId: cid,
  });
  bundle.store.markPlanLaunched(plan.id);
  bundle.store.upsertWorkerState(plan.id, 'w1', {
    status: 'completed',
    threadId: '00000000-2760-4000-8000-0000000006b1',
    workingDirectory: dir,
    finishedAt: '2026-12-07T11:00:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed', response: 'w1 done' }],
  });
  bundle.store.upsertWorkerState(plan.id, 'w2', {
    status: 'completed',
    threadId: '00000000-2760-4000-8000-0000000006b2',
    workingDirectory: dir,
    finishedAt: '2026-12-07T11:00:05.000Z',
    turns: [{ turnIndex: 1, status: 'completed', response: 'w2 done' }],
  });

  // Plan is previously settled & disarmed
  bundle.store.armPlanAutoWake(plan.id, { reason: 'launch' });
  const initGen = bundle.store.getPlan(plan.id).autoWake.generation;
  bundle.store.recordPlanAutoWakeAttempt(plan.id, initGen, { ok: true, allSettled: true });
  assert.equal(bundle.store.getPlan(plan.id).autoWake.armed, false);

  // Send follow-up to w1 -> resumeThread throws synchronously inside #launchTurn so w1 is already failed on disk!
  const sendRes = await call('codex_worker_send', {
    conversationId: cid,
    planId: plan.id,
    workerName: 'w1',
    message: 'Re-check edge case',
  });
  assert.equal(sendRes.isError, undefined);
  assert.equal(bundle.store.getWorkerState(plan.id, 'w1')?.status, 'failed');

  const armedPlan = bundle.store.getPlan(plan.id);
  assert.equal(armedPlan.autoWake.armed, true, 'D6b: plan must be re-armed for follow-up');
  assert.ok(
    armedPlan.autoWake.notifiedWorkers?.w2,
    'D6b: already-settled sibling w2 must stay snapshotted in notifiedWorkers',
  );
  assert.equal(
    armedPlan.autoWake.notifiedWorkers?.w1,
    undefined,
    'D6b: synchronously-failed target w1 must be excluded from notifiedWorkers snapshot',
  );

  // Sidecar PlanAutoWakeManager MUST wake coordinator reporting w1's failure!
  const sent = [];
  const mgr = new PlanAutoWakeManager({
    store: bundle.store,
    watcher: null,
    sendMessageFn: async (targetCid, msg) => {
      sent.push({ targetCid, msg });
    },
  });
  t.after(() => mgr.close());

  await mgr.scanNow();
  assert.equal(sent.length, 1, 'D6b: coordinator must be woken for synchronous follow-up failure');
  assert.equal(sent[0].targetCid, cid);
  assert.match(sent[0].msg, /w1/);

  // Also verify excludeWorkers when prev.armed === true deletes excluded worker from nextNotified
  bundle.store.armPlanAutoWake(plan.id, { reason: 'launch', forceBump: true });
  const gen2 = bundle.store.getPlan(plan.id).autoWake.generation;
  bundle.store.recordPlanAutoWakeAttempt(plan.id, gen2, {
    ok: true,
    allSettled: false,
    notifiedWorkersPatch: { w1: 'failed|old|1', w2: 'completed|2026-12-07T11:00:05.000Z|1' },
  });
  bundle.store.armPlanAutoWake(plan.id, {
    reason: 'followup',
    forceBump: true,
    excludeWorkers: ['w1'],
  });
  const midArmed = bundle.store.getPlan(plan.id);
  assert.equal(midArmed.autoWake.notifiedWorkers?.w1, undefined);
  assert.ok(midArmed.autoWake.notifiedWorkers?.w2);
});

// 12. D7a: claimPlanAutoWakeDelivery lock/error does not call recordPlanAutoWakeAttempt(ok:false) or clear another owner's inFlightOwner
test('12. D7a: claimPlanAutoWakeDelivery lock error skips recordPlanAutoWakeAttempt and wrong ownerId preserves active inFlightOwner', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d7a-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));
  const plan = store.createPlan({
    swarmTitle: 'D7a Claim Error Isolation',
    goal: 'Lock error must not consume attempts or clear foreign lease',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-d7a',
  });
  store.markPlanLaunched(plan.id);
  store.upsertWorkerState(plan.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store.armPlanAutoWake(plan.id, { reason: 'launch' });

  const now = Date.parse('2026-12-07T12:00:05.000Z');
  const gen = store.getPlan(plan.id).autoWake.generation;
  // Sidecar-B holds an active in-flight lease on disk
  const claimB = store.claimPlanAutoWakeDelivery(plan.id, gen, {
    ownerId: 'sidecar-B',
    deltaKey: 'settled:w1',
    allSettled: true,
    leaseMs: 15_000,
    nowMs: now,
  });
  assert.equal(claimB.claimed, true);

  // Sidecar-A hits a lock timeout while calling claimPlanAutoWakeDelivery
  const origClaim = store.claimPlanAutoWakeDelivery.bind(store);
  store.claimPlanAutoWakeDelivery = () => {
    const err = new Error('Simulated FILE_LOCK_TIMEOUT');
    err.code = 'FILE_LOCK_TIMEOUT';
    throw err;
  };
  const sent = [];
  const mgrA = new PlanAutoWakeManager({
    store,
    watcher: null,
    nowFn: () => now,
    sendMessageFn: async (cid, msg) => sent.push({ cid, msg }),
  });
  t.after(() => mgrA.close());

  await mgrA.scanNow();
  store.claimPlanAutoWakeDelivery = origClaim;

  assert.equal(sent.length, 0);
  const afterClaimErr = store.getPlan(plan.id);
  assert.equal(
    afterClaimErr.autoWake.attempts,
    0,
    'D7a: claim lock error must NOT increment attempts via recordPlanAutoWakeAttempt(ok:false)',
  );
  assert.equal(afterClaimErr.autoWake.lastError, null);
  assert.equal(
    afterClaimErr.autoWake.inFlightOwner,
    'sidecar-B',
    'D7a: claim error must NOT wipe sidecar-B inFlightOwner',
  );

  // Direct store check: recordPlanAutoWakeAttempt(ok:false) with non-matching ownerId preserves sidecar-B's lease
  store.recordPlanAutoWakeAttempt(plan.id, gen, {
    ok: false,
    error: 'Late failure from sidecar-A',
    ownerId: 'sidecar-A',
    nowMs: now + 100,
    allSettled: true,
  });
  const afterForeignFail = store.getPlan(plan.id);
  assert.equal(
    afterForeignFail.autoWake.inFlightOwner,
    'sidecar-B',
    'D7a: foreign ownerId failure must NOT clear sidecar-B inFlightOwner',
  );
  assert.ok(afterForeignFail.autoWake.inFlightUntil);

  // Matching ownerId DOES clear inFlightOwner
  store.recordPlanAutoWakeAttempt(plan.id, gen, {
    ok: false,
    error: 'Real failure from sidecar-B',
    ownerId: 'sidecar-B',
    nowMs: now + 200,
    allSettled: true,
  });
  assert.equal(store.getPlan(plan.id).autoWake.inFlightOwner, null);
});

// 13. D7b: claimPlanAutoWakeDelivery rejects stale duplicate notifiedWorkersPatch, and slow sendMessageFn renews lease so second Sidecar does not double-send
test('13. D7b: claimPlanAutoWakeDelivery rejects already-notified patch and slow sendMessageFn renews lease preventing dual-sidecar double-send', { timeout: 20_000 }, async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d7b-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));

  // Part 1: Stale duplicate notifiedWorkersPatch rejected inside claimPlanAutoWakeDelivery
  const plan1 = store.createPlan({
    swarmTitle: 'D7b Stale Patch Dedup',
    goal: 'Reject already recorded notifiedWorkersPatch',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1'), makeWorkerDef('w2')],
    cwd: dir,
    conversationId: 'conv-d7b-1',
  });
  store.markPlanLaunched(plan1.id);
  store.upsertWorkerState(plan1.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:01.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store.upsertWorkerState(plan1.id, 'w2', {
    status: 'running',
    ownerInstanceId: 'r1',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
  });
  store.armPlanAutoWake(plan1.id, { reason: 'launch' });
  const gen1 = store.getPlan(plan1.id).autoWake.generation;
  const sigW1 = 'completed|2026-12-07T12:00:01.000Z|1';
  store.recordPlanAutoWakeAttempt(plan1.id, gen1, {
    ok: true,
    allSettled: false,
    notifiedWorkersPatch: { w1: sigW1 },
  });

  const staleClaim = store.claimPlanAutoWakeDelivery(plan1.id, gen1, {
    ownerId: 'sidecar-stale',
    deltaKey: 'progress:w1',
    allSettled: false,
    notifiedWorkersPatch: { w1: sigW1 },
  });
  assert.equal(staleClaim.claimed, false);
  assert.equal(
    staleClaim.reason,
    'already_notified',
    'D7b: already-recorded notifiedWorkersPatch must be rejected as already_notified',
  );

  // Part 2: Slow sendMessageFn renews lease via interval so Sidecar B does not double-send past original 15s lease
  const plan2 = store.createPlan({
    swarmTitle: 'D7b Lease Renewal',
    goal: 'Slow sendMessageFn keeps lease alive against second Sidecar',
    approvalMode: 'auto',
    workers: [makeWorkerDef('only')],
    cwd: dir,
    conversationId: 'conv-d7b-2',
  });
  store.markPlanLaunched(plan2.id);
  store.upsertWorkerState(plan2.id, 'only', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:01.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store.armPlanAutoWake(plan2.id, { reason: 'launch' });

  let fakeNow = Date.parse('2026-12-07T12:00:00.000Z');
  const renewCalls = [];
  const origRenew = store.renewPlanAutoWakeDelivery.bind(store);
  store.renewPlanAutoWakeDelivery = (...args) => {
    renewCalls.push(args);
    return origRenew(...args);
  };

  let releaseSendA;
  let sendAEntered;
  const sendAReady = new Promise((r) => {
    sendAEntered = r;
  });
  const delivered = [];

  const mgrA = new PlanAutoWakeManager({
    store,
    watcher: null,
    scanIntervalMs: 60_000,
    nowFn: () => fakeNow,
    sendMessageFn: async (cid, msg) => {
      sendAEntered();
      await new Promise((r) => {
        releaseSendA = r;
      });
      delivered.push({ by: 'A', cid, msg });
    },
  });
  const mgrB = new PlanAutoWakeManager({
    store,
    watcher: null,
    scanIntervalMs: 60_000,
    nowFn: () => fakeNow,
    sendMessageFn: async (cid, msg) => {
      delivered.push({ by: 'B', cid, msg });
    },
  });
  t.after(async () => {
    if (releaseSendA) releaseSendA();
    await mgrA.close();
    await mgrB.close();
  });

  const scanA = mgrA.scanNow();
  await sendAReady;
  const initialUntil = Date.parse(store.getPlan(plan2.id).autoWake.inFlightUntil);
  assert.equal(initialUntil, fakeNow + 15_000);

  // Advance clock by 10s and wait for mgrA's 5s renewal interval to fire once (extending lease to +25s)
  fakeNow += 10_000;
  const renewed = await waitUntil(() => renewCalls.length >= 1, 7500, 50);
  assert.equal(renewed, true, 'D7b: slow sendMessageFn must trigger renewPlanAutoWakeDelivery');
  const renewedUntil = Date.parse(store.getPlan(plan2.id).autoWake.inFlightUntil);
  assert.ok(
    renewedUntil > initialUntil,
    `D7b: renewed inFlightUntil (${renewedUntil}) must exceed initial (${initialUntil})`,
  );

  // Jump clock past original 15s expiry (+20s total) while still inside renewed 25s lease -> mgrB MUST NOT send!
  fakeNow += 10_000;
  await mgrB.scanNow();
  assert.equal(delivered.length, 0, 'D7b: second Sidecar must respect renewed lease and NOT double-send');

  releaseSendA();
  await scanA;
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].by, 'A');
  assert.equal(store.getPlan(plan2.id).autoWake.armed, false);
});

// 14. D7c + D16: app_retry_auto_wake rejects blank planId, actively in-flight delivery (AUTO_WAKE_IN_FLIGHT), and non-retryable plans (AUTO_WAKE_NOT_RETRYABLE)
test('14. D7c+D16: app_retry_auto_wake rejects blank planId, active in-flight delivery, and already-delivered/healthy non-retryable plans', async (t) => {
  const fakeNow = Date.parse('2026-12-07T12:30:00.000Z');
  const { bundle, call, dir } = await createMcpHarness(t, { nowFn: () => fakeNow });
  const cid = 'conv-d16';
  const plan = bundle.store.createPlan({
    swarmTitle: 'D7c+D16 Retry Guard',
    goal: 'Validate app_retry_auto_wake strict preconditions',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: cid,
  });
  bundle.store.markPlanLaunched(plan.id);
  bundle.store.upsertWorkerState(plan.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:29:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  bundle.store.armPlanAutoWake(plan.id, { reason: 'launch', nowMs: fakeNow });

  // 1) Blank / whitespace planId must fail closed with PLAN_NOT_FOUND (never fall back to latest plan!)
  const blankRes = await call('app_retry_auto_wake', { conversationId: cid, planId: '   ' });
  assert.equal(blankRes.isError, true);
  assert.equal(blankRes.structuredContent?.errorCode, 'PLAN_NOT_FOUND');

  // 2) Healthy freshly armed plan (no error, attempts=0, not suppressed) -> AUTO_WAKE_NOT_RETRYABLE
  const healthyRes = await call('app_retry_auto_wake', { conversationId: cid, planId: plan.id });
  assert.equal(healthyRes.isError, true);
  assert.equal(healthyRes.structuredContent?.errorCode, 'AUTO_WAKE_NOT_RETRYABLE');

  // 3) Actively in-flight delivery -> AUTO_WAKE_IN_FLIGHT (both store.armPlanAutoWake and MCP tool!)
  const gen = bundle.store.getPlan(plan.id).autoWake.generation;
  bundle.store.claimPlanAutoWakeDelivery(plan.id, gen, {
    ownerId: 'sidecar-active',
    deltaKey: 'settled:w1',
    allSettled: true,
    leaseMs: 15_000,
    nowMs: fakeNow,
  });
  assert.throws(
    () =>
      bundle.store.armPlanAutoWake(plan.id, {
        reason: 'manual_retry',
        forceBump: true,
        nowMs: fakeNow,
      }),
    (err) => err.code === 'AUTO_WAKE_IN_FLIGHT',
    'D7c: store.armPlanAutoWake(manual_retry) must throw AUTO_WAKE_IN_FLIGHT while lease is live',
  );
  const inFlightRes = await call('app_retry_auto_wake', { conversationId: cid, planId: plan.id });
  assert.equal(inFlightRes.isError, true);
  assert.equal(inFlightRes.structuredContent?.errorCode, 'AUTO_WAKE_IN_FLIGHT');
  assert.equal(bundle.store.getPlan(plan.id).autoWake.inFlightOwner, 'sidecar-active');

  // 4) Already delivered (disarmedReason === 'sent') -> AUTO_WAKE_NOT_RETRYABLE
  bundle.store.recordPlanAutoWakeAttempt(plan.id, gen, {
    ok: true,
    allSettled: true,
    nowMs: fakeNow,
  });
  assert.equal(bundle.store.getPlan(plan.id).autoWake.disarmedReason, 'sent');
  const sentRes = await call('app_retry_auto_wake', { conversationId: cid, planId: plan.id });
  assert.equal(sentRes.isError, true);
  assert.equal(sentRes.structuredContent?.errorCode, 'AUTO_WAKE_NOT_RETRYABLE');

  // 5) Exhausted retries (max_retries_exceeded) IS retryable and re-arms cleanly
  bundle.store.armPlanAutoWake(plan.id, { reason: 'launch', forceBump: true, nowMs: fakeNow });
  const genEx = bundle.store.getPlan(plan.id).autoWake.generation;
  for (let i = 0; i < 3; i++) {
    bundle.store.recordPlanAutoWakeAttempt(plan.id, genEx, {
      ok: false,
      error: 'Host IPC unreachable',
      maxAttempts: 3,
      allSettled: true,
      nowMs: fakeNow,
    });
  }
  assert.equal(bundle.store.getPlan(plan.id).autoWake.disarmedReason, 'max_retries_exceeded');
  const okRetry = await call('app_retry_auto_wake', { conversationId: cid, planId: plan.id });
  assert.equal(okRetry.isError, undefined);
  assert.equal(okRetry.structuredContent.autoWakeStatus.armed, true);
});

// 15. D11 + D17: #deliverWake early synchronous return throws no TDZ ReferenceError / leaks no inFlightPromises; concurrent close() drains and retries transient ack EIO
test('15. D11+D17: #deliverWake early sync return has no TDZ ReferenceError or leak; concurrent close() calls drain and retry ack EIO', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d11-d17-');
  const store11 = new CodexSwarmStore(path.join(dir, 'data11'));

  // --- D11: Early synchronous return inside #deliverWake before first await ---
  const plan11 = store11.createPlan({
    swarmTitle: 'D11 Early Sync Return',
    goal: 'No TDZ ReferenceError on run in finally',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-d11',
  });
  store11.markPlanLaunched(plan11.id);
  store11.upsertWorkerState(plan11.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store11.armPlanAutoWake(plan11.id, { reason: 'launch' });

  const origGetPlan = store11.getPlan.bind(store11);
  let disarmOnFirstGet = true;
  store11.getPlan = (pid) => {
    const p = origGetPlan(pid);
    if (disarmOnFirstGet && pid === plan11.id && p?.autoWake) {
      disarmOnFirstGet = false;
      // Trigger early synchronous return BEFORE first await inside #deliverWake!
      return { ...p, autoWake: { ...p.autoWake, armed: false } };
    }
    return p;
  };

  const mgr11 = new PlanAutoWakeManager({
    store: store11,
    watcher: null,
    sendMessageFn: async () => {},
  });
  t.after(() => mgr11.close());

  const scanResults = await mgr11.scanNow();
  store11.getPlan = origGetPlan;
  const rejected = Array.isArray(scanResults)
    ? scanResults.filter((r) => r?.status === 'rejected')
    : [];
  assert.equal(
    rejected.length,
    0,
    `D11: early sync return must not reject with TDZ ReferenceError (got: ${rejected.map((r) => r.reason?.message).join(', ')})`,
  );
  assert.equal(mgr11.inFlightPlans.size, 0, 'D11: inFlightPlans must be empty');
  assert.equal(mgr11.inFlightPromises.size, 0, 'D11: inFlightPromises must NOT leak');

  // --- D17: Concurrent close() calls both wait for drain AND retry transient ack EIO ---
  const store17 = new CodexSwarmStore(path.join(dir, 'data17'));
  const plan17 = store17.createPlan({
    swarmTitle: 'D17 Concurrent Close & Ack Retry',
    goal: 'Both close() calls await drain and retry ack EIO',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-d17',
  });
  store17.markPlanLaunched(plan17.id);
  store17.upsertWorkerState(plan17.id, 'w1', {
    status: 'completed',
    finishedAt: '2026-12-07T12:05:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed' }],
  });
  store17.armPlanAutoWake(plan17.id, { reason: 'launch' });

  let releaseSend;
  let sendEntered;
  const sendReady = new Promise((r) => {
    sendEntered = r;
  });
  let ackFailuresLeft = 2; // fail post-send ack + 1st close retry; succeed on 2nd close retry
  const origRecord = store17.recordPlanAutoWakeAttempt.bind(store17);
  store17.recordPlanAutoWakeAttempt = (pid, gen, opts) => {
    if (pid === plan17.id && opts?.ok === true && ackFailuresLeft > 0) {
      ackFailuresLeft--;
      const err = new Error('Transient ack EIO');
      err.code = 'EIO';
      throw err;
    }
    return origRecord(pid, gen, opts);
  };

  const mgr17 = new PlanAutoWakeManager({
    store: store17,
    watcher: null,
    scanIntervalMs: 60_000,
    sendMessageFn: async () => {
      sendEntered();
      await new Promise((r) => {
        releaseSend = r;
      });
    },
  });
  t.after(async () => {
    if (releaseSend) releaseSend();
    store17.recordPlanAutoWakeAttempt = origRecord;
    await mgr17.close();
  });

  const scan17 = mgr17.scanNow();
  await sendReady;

  let close2Resolved = false;
  const close1 = mgr17.close({ drainTimeoutMs: 3000 });
  const close2 = mgr17.close({ drainTimeoutMs: 3000 }).then(() => {
    close2Resolved = true;
  });

  // Concurrent close2 MUST NOT return early while drain is still in flight
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(close2Resolved, false, 'D17: second concurrent close() must wait for drain completion');

  releaseSend();
  await Promise.all([scan17, close1, close2]);
  store17.recordPlanAutoWakeAttempt = origRecord;
  assert.equal(close2Resolved, true);
  assert.equal(mgr17.pendingAckByPlan.size, 0, 'D17: pendingAckByPlan must be flushed by close() retry');
  assert.equal(
    store17.getPlan(plan17.id).autoWake.armed,
    false,
    'D17: transient ack EIO must be retried during close() until persisted',
  );
});

// 16. D12 + D13: unknown retryFailedWorkers fails before approved->launched; retry clears reclaimed flags and archives old threadId in retiredThreadIds
test('16. D12+D13: unknown retryFailedWorkers fails before approved->launched; retry clears reclaimed flags & archives old threadId for reclaimer', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-d12-d13-');
  const store = new CodexSwarmStore(path.join(dir, 'data'));

  const newThreadIds = [
    '00000000-2760-4000-8000-000000001302',
    '00000000-2760-4000-8000-000000001312',
  ];
  let startIdx = 0;
  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: makeSimpleCodexClient({
      threadId: () => newThreadIds[startIdx++] || '00000000-2760-4000-8000-000000001399',
      replyPrefix: 'D13 ok',
    }),
  });
  t.after(() => runner.shutdownAll());

  // --- D12: unknown worker in retryFailedWorkers MUST throw WORKER_NOT_FOUND BEFORE transitioning approved -> launched ---
  const unlaunched = store.createPlan({
    swarmTitle: 'D12 Pre-Launch Validation',
    goal: 'Reject unknown retry worker without mutating approved status',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: 'conv-d12',
  });
  assert.equal(unlaunched.status, 'approved');
  assert.throws(
    () => runner.startPlan(unlaunched.id, { retryFailedWorkers: ['unknown'] }),
    (err) => err.code === 'WORKER_NOT_FOUND',
  );
  const afterBadRetry = store.getPlan(unlaunched.id);
  assert.equal(
    afterBadRetry.status,
    'approved',
    'D12: plan status must stay approved when retryFailedWorkers has unknown worker',
  );
  assert.equal(Boolean(afterBadRetry.launchedAt), false);

  // --- D12 Contract A + D13: Retry failed workers (reclaimed vs un-reclaimed old threadIds) ---
  const plan13 = store.createPlan({
    swarmTitle: 'D13 Retry Cleanup & Retired Threads',
    goal: 'Clear reclaimed flags and archive un-reclaimed old threadId',
    approvalMode: 'auto',
    workers: [makeWorkerDef('w-reclaimed'), makeWorkerDef('w-unreclaimed')],
    cwd: dir,
    conversationId: 'conv-d13',
  });
  store.markPlanLaunched(plan13.id);

  const oldReclaimedUuid = '00000000-2760-4000-8000-000000001301';
  const oldUnreclaimedUuid = '00000000-2760-4000-8000-000000001311';
  store.upsertWorkerState(plan13.id, 'w-reclaimed', {
    status: 'failed',
    threadId: oldReclaimedUuid,
    workingDirectory: dir,
    sessionReclaimedAt: '2026-12-07T10:00:00.000Z',
    reclaimedAt: '2026-12-07T10:00:00.000Z',
    finishedAt: '2026-12-07T09:50:00.000Z',
    error: 'Old failure after reclaim',
  });
  store.upsertWorkerState(plan13.id, 'w-unreclaimed', {
    status: 'failed',
    threadId: oldUnreclaimedUuid,
    workingDirectory: dir,
    sessionReclaimedAt: null,
    finishedAt: '2026-12-07T09:50:00.000Z',
    error: 'Old failure with live session',
  });

  // retryFailedWorkers: true ('no_thread' mode) must NOT retry workers that already have a threadId
  const noThreadRetry = runner.startPlan(plan13.id, { retryFailedWorkers: true });
  assert.equal(noThreadRetry.retriedWorkers, undefined);
  assert.equal(store.getWorkerState(plan13.id, 'w-reclaimed').status, 'failed');

  // Explicit retry of both failed workers
  const explicitRetry = runner.startPlan(plan13.id, {
    retryFailedWorkers: ['w-reclaimed', 'w-unreclaimed'],
  });
  assert.deepEqual(explicitRetry.retriedWorkers, ['w-reclaimed', 'w-unreclaimed']);
  const settled13 = await waitUntilSettled(runner, plan13.id, 5);
  assert.equal(settled13?.settled, true);

  // 1) w-reclaimed must have cleared sessionReclaimedAt/reclaimedAt so follow-up succeeds on new threadId!
  const stReclaimed = store.getWorkerState(plan13.id, 'w-reclaimed');
  assert.equal(stReclaimed.status, 'completed');
  assert.equal(stReclaimed.threadId, newThreadIds[0]);
  assert.equal(stReclaimed.sessionReclaimedAt, null, 'D13: retry must clear sessionReclaimedAt');
  assert.equal(stReclaimed.reclaimedAt, null, 'D13: retry must clear reclaimedAt');
  assert.equal(
    (stReclaimed.retiredThreadIds || []).includes(oldReclaimedUuid),
    false,
    'D13: already-reclaimed old threadId should not be archived as un-reclaimed',
  );
  const followup = runner.sendWorkerMessage(plan13.id, 'w-reclaimed', 'Follow-up on fresh thread');
  assert.equal(followup.status, 'running');
  await runner.waitForPlan(plan13.id, { timeoutSec: 5 });
  assert.equal(store.getWorkerState(plan13.id, 'w-reclaimed').status, 'completed');

  // 2) w-unreclaimed must archive oldUnreclaimedUuid in retiredThreadIds, and reclaimer deletes BOTH old + new!
  const stUnreclaimed = store.getWorkerState(plan13.id, 'w-unreclaimed');
  assert.equal(stUnreclaimed.status, 'completed');
  assert.equal(stUnreclaimed.threadId, newThreadIds[1]);
  assert.ok(
    Array.isArray(stUnreclaimed.retiredThreadIds) &&
      stUnreclaimed.retiredThreadIds.includes(oldUnreclaimedUuid),
    'D13: un-reclaimed old threadId must be archived in retiredThreadIds',
  );

  const deletedUuids = [];
  const reclaimer = new CodexResourceReclaimer({
    store,
    deleteSessionFn: (uuid) => {
      deletedUuids.push(uuid);
      return { ok: true };
    },
  });
  const statsBefore = reclaimer.computeStatsForPlans([store.getPlan(plan13.id)]);
  // 2 active threadIds + 1 retiredThreadId = 3 reclaimable sessions
  assert.equal(
    statsBefore.reclaimableSessions,
    3,
    'D13: reclaimer stats must include retiredThreadIds',
  );
  const recRes = await reclaimer.reclaim({
    planId: plan13.id,
    forceAllFinished: true,
    protectPlanId: plan13.id, // keep plan JSON so we can inspect retiredThreadIds cleared
  });
  assert.equal(recRes.summary.reclaimedSessions, 3);
  assert.ok(deletedUuids.includes(oldUnreclaimedUuid), 'D13: reclaimer must delete archived retiredThreadId');
  assert.ok(deletedUuids.includes(newThreadIds[0]));
  assert.ok(deletedUuids.includes(newThreadIds[1]));
  assert.deepEqual(store.getWorkerState(plan13.id, 'w-unreclaimed')?.retiredThreadIds || [], []);
});

// 17. D14 + D15: Partial startPlan failure returns fresh disk plan; expectedUpdatedAt rejects same-status note overwrite, allows cancel of approved plan, monotonic updatedAt
test('17. D14+D15: partial startPlan failure surfaces fresh disk plan; expectedUpdatedAt guards notes & approved cancel; savePlan updatedAt strictly monotonic', async (t) => {
  const { bundle, call, dir } = await createMcpHarness(t);
  const cid = 'conv-d14-d15';

  // --- D15a: savePlan produces strictly monotonic updatedAt even within the same millisecond ---
  const monoPlan = bundle.store.createPlan({
    swarmTitle: 'D15 Monotonic',
    goal: 'Monotonic updatedAt',
    approvalMode: 'confirm',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: cid,
  });
  let prevIso = monoPlan.updatedAt;
  for (let i = 0; i < 6; i++) {
    const saved = bundle.store.savePlan(monoPlan);
    assert.ok(
      Date.parse(saved.updatedAt) > Date.parse(prevIso),
      `D15: savePlan updatedAt must be strictly monotonic (${saved.updatedAt} > ${prevIso})`,
    );
    prevIso = saved.updatedAt;
  }

  // --- D15b: expectedUpdatedAt rejects same-status note overwrites while allowing identical-note idempotent calls ---
  const revPlan = bundle.store.createPlan({
    swarmTitle: 'D15 Note Guard',
    goal: 'Protect revision note against stale overwrite',
    approvalMode: 'confirm',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: cid,
  });
  const rev1 = await call('codex_plan_approve', {
    planId: revPlan.id,
    decision: 'revise',
    actor: 'user',
    note: 'First authoritative feedback',
    expectedUpdatedAt: revPlan.updatedAt,
  });
  assert.equal(rev1.isError, undefined);
  assert.equal(rev1.structuredContent.plan.status, 'revision_requested');

  const staleOverwrite = await call('codex_plan_approve', {
    planId: revPlan.id,
    decision: 'revise',
    actor: 'user',
    note: 'Stale conflicting feedback',
    expectedUpdatedAt: revPlan.updatedAt, // stale timestamp before rev1
  });
  assert.equal(staleOverwrite.isError, true, 'D15: stale expectedUpdatedAt must reject same-status note overwrite');
  assert.equal(staleOverwrite.structuredContent?.errorCode, 'PLAN_REVISION_CONFLICT');
  assert.equal(bundle.store.getPlan(revPlan.id).revisionNote, 'First authoritative feedback');

  // Identical note replay remains idempotent
  const sameNoteReplay = await call('codex_plan_approve', {
    planId: revPlan.id,
    decision: 'revise',
    actor: 'user',
    note: 'First authoritative feedback',
    expectedUpdatedAt: revPlan.updatedAt,
  });
  assert.equal(sameNoteReplay.isError, undefined);

  // --- D15c: Valid cancel of an unlaunched approved plan with matching expectedUpdatedAt succeeds ---
  const cancelPlan = bundle.store.createPlan({
    swarmTitle: 'D15 Cancel Approved',
    goal: 'Allow cancelling unlaunched approved plan',
    approvalMode: 'confirm',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: cid,
  });
  const appNoLaunch = await call('codex_plan_approve', {
    planId: cancelPlan.id,
    decision: 'approve',
    actor: 'user',
    launch: false,
    expectedUpdatedAt: cancelPlan.updatedAt,
  });
  assert.equal(appNoLaunch.isError, undefined);
  assert.equal(appNoLaunch.structuredContent.plan.status, 'approved');

  const cancelApproved = await call('codex_plan_approve', {
    planId: cancelPlan.id,
    decision: 'cancel',
    actor: 'user',
    expectedUpdatedAt: appNoLaunch.structuredContent.plan.updatedAt,
  });
  assert.equal(cancelApproved.isError, undefined, 'D15: cancelling unlaunched approved plan must succeed');
  assert.equal(cancelApproved.structuredContent.plan.status, 'cancelled');

  // --- D14: Partial startPlan failure after disk transitioned to launched returns fresh disk plan (approvedNotLaunched: false) ---
  const partialPlan = bundle.store.createPlan({
    swarmTitle: 'D14 Partial Launch Failure',
    goal: 'Return fresh disk plan after partial launch failure',
    approvalMode: 'confirm',
    workers: [makeWorkerDef('w1')],
    cwd: dir,
    conversationId: cid,
  });
  const origStartPlan = bundle.runner.startPlan.bind(bundle.runner);
  bundle.runner.startPlan = (pid) => {
    bundle.store.markPlanLaunched(pid);
    throw new Error('Second worker failed after plan transitioned to launched');
  };
  const partialRes = await call('codex_plan_approve', {
    planId: partialPlan.id,
    decision: 'approve',
    actor: 'user',
    launch: true,
    expectedUpdatedAt: partialPlan.updatedAt,
  });
  bundle.runner.startPlan = origStartPlan;

  assert.equal(partialRes.isError, true);
  assert.equal(
    partialRes.structuredContent.plan.status,
    'launched',
    'D14: catch block must re-read fresh disk plan showing launched status',
  );
  assert.equal(
    partialRes.structuredContent.approvedNotLaunched,
    false,
    'D14: approvedNotLaunched must be false when disk plan is already launched',
  );
});

// 18. D18 + D19 + D20 + D21: rollover without new turn -> interrupted; wait strips snapshotStates; createPlan rollback locks; explicit model stale serviceTier fallback
test('18. D18+D19+D20+D21: remote rollover without new turn reports interrupted, wait strips snapshotStates, createPlan rollback holds lock, explicit model safely falls back stale inherited serviceTier', async (t) => {
  const { bundle, call, dir } = await createMcpHarness(t);

  // --- D18: 250ms remote rollover via runId/activeTurnId WITHOUT new turn reports interrupted (not Turn 1 completed) ---
  const plan18 = bundle.store.createPlan({
    swarmTitle: 'D18 Rollover Without New Turn',
    goal: 'Report interrupted instead of older turn completed',
    approvalMode: 'auto',
    workers: [makeWorkerDef('fast')],
    cwd: dir,
    conversationId: 'conv-d18',
  });
  bundle.store.markPlanLaunched(plan18.id);
  bundle.store.upsertWorkerState(plan18.id, 'fast', {
    status: 'running',
    ownerInstanceId: 'remote-d18',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
    runId: 'run_old_1',
    activeTurnId: 'run_old_1',
    turns: [{ turnIndex: 1, status: 'completed', response: 'Prior turn 1' }],
  });
  const wait18P = bundle.runner.waitForPlan(plan18.id, { timeoutSec: 5 });
  setTimeout(() => {
    bundle.store.upsertWorkerState(plan18.id, 'fast', {
      status: 'running',
      ownerInstanceId: 'remote-d18',
      ownerPid: process.pid,
      heartbeatAt: new Date().toISOString(),
      runId: 'run_new_2',
      activeTurnId: 'run_new_2',
      // Same turnsCount=1 (no new turn recorded before rollover!)
      turns: [{ turnIndex: 1, status: 'completed', response: 'Prior turn 1' }],
    });
  }, 60);
  const res18 = await wait18P;
  assert.equal(res18.timedOut, false);
  assert.equal(res18.triggeredBy, 'fast');
  assert.equal(
    res18.triggeredStatus,
    'interrupted',
    'D18: rollover without new turn must report interrupted, not older turn completed',
  );

  // --- D19: codex_swarm_wait strips internal snapshotStates from structuredContent ---
  const plan19 = bundle.store.createPlan({
    swarmTitle: 'D19 Strip snapshotStates',
    goal: 'Public wait payload omits snapshotStates',
    approvalMode: 'auto',
    workers: [makeWorkerDef('done-w')],
    cwd: dir,
    conversationId: 'conv-d19',
  });
  bundle.store.markPlanLaunched(plan19.id);
  bundle.store.upsertWorkerState(plan19.id, 'done-w', {
    status: 'completed',
    finishedAt: '2026-12-07T12:00:00.000Z',
    turns: [{ turnIndex: 1, status: 'completed', response: 'ok' }],
  });
  const wait19 = await call('codex_swarm_wait', {
    conversationId: 'conv-d19',
    planId: plan19.id,
    timeoutSec: 2,
  });
  assert.equal(wait19.isError, undefined);
  assert.equal(wait19.structuredContent.settled, true);
  assert.equal(
    Object.hasOwn(wait19.structuredContent, 'snapshotStates'),
    false,
    'D19: codex_swarm_wait must strip internal snapshotStates from structuredContent',
  );

  // --- D20: createPlan rollback acquires plan lock & skips unlink if plan was concurrently modified ---
  const store20 = new CodexSwarmStore(path.join(dir, 'data20'));
  const lockedPlanIds = [];
  const origWithPlanLock = store20.withPlanLock.bind(store20);
  store20.withPlanLock = (pid, fn, opts) => {
    lockedPlanIds.push(pid);
    return origWithPlanLock(pid, fn, opts);
  };
  // Sub-case A: unmodified plan is rolled back under plan lock
  store20.setConversationLatestPlan = () => {
    const err = new Error('Index EIO A');
    err.code = 'EIO';
    throw err;
  };
  assert.throws(
    () =>
      store20.createPlan({
        swarmTitle: 'D20 Rollback A',
        goal: 'Should lock and unlink',
        workers: [],
        conversationId: 'conv-d20-a',
      }),
    /Index EIO A/,
  );
  assert.ok(lockedPlanIds.length >= 1, 'D20: rollback must acquire withPlanLock');
  const filesAfterA = fs.existsSync(store20.plansDir)
    ? fs.readdirSync(store20.plansDir).filter((f) => f.endsWith('.json'))
    : [];
  assert.equal(filesAfterA.length, 0);

  // Sub-case B: concurrent writer modifies plan before rollback -> rollback MUST NOT unlink it!
  let concurrentPlanId = null;
  store20.setConversationLatestPlan = (_cid, newPlanId) => {
    concurrentPlanId = newPlanId;
    const p = store20.getPlan(newPlanId);
    p.status = 'approved';
    store20.savePlan(p);
    const err = new Error('Index EIO B');
    err.code = 'EIO';
    throw err;
  };
  assert.throws(
    () =>
      store20.createPlan({
        swarmTitle: 'D20 Rollback B',
        goal: 'Concurrent modification must survive rollback',
        workers: [],
        conversationId: 'conv-d20-b',
      }),
    /Index EIO B/,
  );
  assert.ok(concurrentPlanId);
  assert.equal(
    store20.getPlan(concurrentPlanId)?.status,
    'approved',
    'D20: rollback must NOT unlink a plan that was concurrently modified on disk',
  );

  // --- D21: Explicit model selection safely falls back stale inherited roleOverride/default serviceTier, while strictly validating explicit draft.serviceTier ---
  const defaultOnlyModel = {
    ...sampleModel,
    serviceTiers: [{ id: 'default', name: 'Default' }],
  };
  const catalog21 = {
    ok: true,
    models: [defaultOnlyModel],
    allModels: [defaultOnlyModel],
    groups: [{ name: 'Codex', models: [defaultOnlyModel] }],
  };
  const settings21 = {
    modelSelectionMode: 'agent_auto',
    defaultCodexModel: 'gpt-5.3-codex',
    defaultCodexEffort: 'high',
    defaultCodexServiceTier: 'priority', // stale/unsupported on defaultOnlyModel
    agentAllowedModels: ['gpt-5.3-codex'],
    roleOverrides: {
      coder: { model: 'gpt-5.3-codex', reasoningEffort: 'high', serviceTier: 'priority' },
    },
  };
  const inheritedRes = resolveWorkerDraft(
    catalog21,
    { name: 'dev', role: 'coder', model: 'gpt-5.3-codex', task: 'Build' },
    0,
    settings21,
  );
  assert.equal(
    inheritedRes.ok,
    true,
    'D21: stale inherited roleOverride/default serviceTier must safely fall back',
  );
  assert.equal(inheritedRes.worker.serviceTier, 'default');

  const explicitBadTier = resolveWorkerDraft(
    catalog21,
    { name: 'dev', role: 'coder', model: 'gpt-5.3-codex', serviceTier: 'priority', task: 'Build' },
    0,
    settings21,
  );
  assert.equal(
    explicitBadTier.ok,
    false,
    'D21: explicit unsupported draft.serviceTier must remain strictly rejected',
  );
});

// =========================================================================
// UI / APPROVAL CARD / DASHBOARD / CSS / DOCS (19 - 36)
// =========================================================================

// 19. D8a: Approval card background refresh seeing r2 while local r1 draft is dirty does NOT advance renderedUpdatedAt to r2
test('19. D8a: approval card background refresh seeing r2 while local r1 draft is dirty does NOT advance renderedUpdatedAt to r2', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  const r1 = '2026-12-07T10:00:00.000Z';
  const r2 = '2026-12-07T10:05:00.000Z';
  const basePlan = {
    id: 'p-d8a',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'D8a Background Refresh Guard',
    updatedAt: r1,
    workers: [{ name: 'w1', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Initial' }],
  };

  let dashCalls = 0;
  let releaseBgRefresh = null;
  let bgRefreshStarted = false;
  const updateCalls = [];

  const card = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: { ...basePlan } } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        dashCalls++;
        if (dashCalls === 1) {
          return {
            structuredContent: {
              activePlan: { ...basePlan },
              settings: { locale: 'en' },
              catalog: { models: [sampleModel], allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
            },
          };
        }
        // Background refresh triggered by status poll seeing r2
        bgRefreshStarted = true;
        await new Promise((r) => {
          releaseBgRefresh = r;
        });
        return {
          structuredContent: {
            activePlan: {
              ...basePlan,
              updatedAt: r2,
              workers: [{ ...basePlan.workers[0], name: 'remote-r2' }],
            },
            settings: { locale: 'en' },
            catalog: { models: [sampleModel], allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        // Advertise remote r2 so poll triggers background refresh
        return { structuredContent: { status: 'awaiting_approval', updatedAt: r2, locale: 'en' } };
      }
      if (name === 'codex_plan_update') {
        updateCalls.push(args);
        return {
          isError: true,
          content: [{ type: 'text', text: 'PLAN_REVISION_CONFLICT' }],
          structuredContent: {
            errorCode: 'PLAN_REVISION_CONFLICT',
            plan: { ...basePlan, updatedAt: r2, workers: [{ ...basePlan.workers[0], name: 'remote-r2' }] },
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await card.close();
    assert.deepEqual(card.errors, []);
  });

  // Wait for 600ms status poll to trigger the background app_get_dashboard_state refresh
  assert.equal(await waitUntil(() => bgRefreshStarted && typeof releaseBgRefresh === 'function', 4000), true);

  // User starts editing local r1 draft while background refresh (r2) is still in flight
  const nameInput = card.frame.locator('[data-field="name"]').first();
  await nameInput.fill('local-r1-edit');

  // Release background refresh returning r2 -> must NOT advance renderedUpdatedAt to r2!
  releaseBgRefresh();

  assert.equal(await waitUntil(() => updateCalls.length >= 1, 4000), true);
  assert.equal(
    updateCalls[0].expectedUpdatedAt,
    r1,
    'D8a: dirty local r1 draft must send expectedUpdatedAt=r1 (never silently rebased to r2 by background refresh)',
  );
  assert.equal(updateCalls[0].workers[0].name, 'local-r1-edit');
});

// 20. D8b: Approval card conflict handler preserves edits typed while autosave was in flight (compares against myEditGen)
test('20. D8b: approval card conflict handler preserves newer edits typed while autosave was in flight', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  const r1 = '2026-12-07T10:10:00.000Z';
  const r2 = '2026-12-07T10:15:00.000Z';
  const plan = {
    id: 'p-d8b',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'D8b Conflict Edit Preservation',
    updatedAt: r1,
    workers: [{ name: 'initial', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run' }],
  };
  const serverR2Plan = {
    ...plan,
    updatedAt: r2,
    workers: [{ ...plan.workers[0], name: 'remote-r2' }],
  };

  let releaseFirstSave = null;
  const updateCalls = [];
  let conflictReturned = false;

  const card = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: { ...plan } } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: conflictReturned ? { ...serverR2Plan } : { ...plan },
            settings: { locale: 'en' },
            catalog: { models: [sampleModel], allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        return {
          structuredContent: {
            status: 'awaiting_approval',
            updatedAt: conflictReturned ? r2 : r1,
            locale: 'en',
          },
        };
      }
      if (name === 'codex_plan_update') {
        updateCalls.push(args);
        if (updateCalls.length === 1) {
          await new Promise((r) => {
            releaseFirstSave = r;
          });
          conflictReturned = true;
          return {
            isError: true,
            content: [{ type: 'text', text: 'PLAN_REVISION_CONFLICT' }],
            structuredContent: {
              errorCode: 'PLAN_REVISION_CONFLICT',
              plan: { ...serverR2Plan },
            },
          };
        }
        return {
          structuredContent: {
            plan: {
              ...serverR2Plan,
              updatedAt: '2026-12-07T10:16:00.000Z',
              workers: args.workers,
            },
          },
        };
      }
      if (name === 'codex_plan_approve') {
        return {
          structuredContent: {
            plan: { ...serverR2Plan, status: 'launched', updatedAt: '2026-12-07T10:16:01.000Z' },
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await card.close();
    assert.deepEqual(card.errors, []);
  });

  const nameInput = card.frame.locator('[data-field="name"]').first();
  await nameInput.fill('edit-one');
  assert.equal(await waitUntil(() => typeof releaseFirstSave === 'function', 3000), true);

  // User types a newer edit WHILE the first autosave is in flight (draftEditGen advances past myEditGen!)
  await nameInput.fill('edit-two-in-flight');

  // Release first autosave with PLAN_REVISION_CONFLICT
  releaseFirstSave();
  await card.frame.locator('.card-action-err').waitFor({ state: 'visible' });
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(
    await nameInput.inputValue(),
    'edit-two-in-flight',
    'D8b: conflict handler must preserve edits typed while autosave was in flight (never wipe to remote-r2)',
  );

  // Subsequent approve/save now carries edit-two-in-flight against rebased r2
  await card.frame.locator('#btn-approve-launch').click();
  assert.equal(await waitUntil(() => updateCalls.length >= 2, 3000), true);
  assert.equal(updateCalls[1].expectedUpdatedAt, r2);
  assert.equal(updateCalls[1].workers[0].name, 'edit-two-in-flight');
});

// 21. D8c: Stale r2 autosave response never reverts an already-refreshed r3 / revision_requested card back to awaiting_approval
test('21. D8c: stale r2 autosave response never reverts already-refreshed r3 revision_requested card back to awaiting_approval', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  const r1 = '2026-12-07T10:20:00.000Z';
  const r2 = '2026-12-07T10:20:05.000Z';
  const r3 = '2026-12-07T10:20:10.000Z';

  const planR1 = {
    id: 'p-d8c',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'D8c Stale Autosave Guard',
    updatedAt: r1,
    workers: [{ name: 'w1', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run' }],
  };
  const planR3Rev = {
    ...planR1,
    status: 'revision_requested',
    revisionNote: 'Remote revision note at r3',
    approvalNote: 'Remote revision note at r3',
    updatedAt: r3,
  };

  let remoteRevised = false;
  let releaseStaleSave = null;

  const card = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: { ...planR1 } } },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: remoteRevised ? { ...planR3Rev } : { ...planR1 },
            settings: { locale: 'en' },
            catalog: { models: [sampleModel], allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        return {
          structuredContent: remoteRevised
            ? { status: 'revision_requested', updatedAt: r3, locale: 'en' }
            : { status: 'awaiting_approval', updatedAt: r1, locale: 'en' },
        };
      }
      if (name === 'codex_plan_update') {
        await new Promise((r) => {
          releaseStaleSave = r;
        });
        return {
          structuredContent: {
            plan: { ...planR1, status: 'awaiting_approval', updatedAt: r2 },
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await card.close();
    assert.deepEqual(card.errors, []);
  });

  await card.frame.locator('[data-field="name"]').first().fill('stale-r2-edit');
  assert.equal(await waitUntil(() => typeof releaseStaleSave === 'function', 3000), true);

  // While r2 autosave is in flight, remote plan moves to r3 revision_requested; status poll refreshes card
  remoteRevised = true;
  await card.frame.locator('.inline-dialog.readonly').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await card.frame.locator('#btn-approve-launch').count(), 0);

  // Now release the obsolete r2 awaiting_approval autosave response
  releaseStaleSave();
  await new Promise((r) => setTimeout(r, 250));

  // Card MUST stay revision_requested (never reverted to awaiting_approval!)
  assert.equal(await card.frame.locator('.inline-dialog.readonly').isVisible(), true);
  assert.equal(await card.frame.locator('#btn-approve-launch').count(), 0);
  const bodyText = await card.frame.locator('body').innerText();
  assert.ok(bodyText.includes('Remote revision note at r3'));
});

// 22. D9: Approval card handleRetryLaunch after switching to Plan B never overwrites Plan B UI or calls notifyHost for Plan A
test('22. D9: approval card handleRetryLaunch after switching to Plan B never overwrites Plan B UI or calls notifyHost for Plan A', { timeout: 25_000 }, async (t) => {
  const browser = await getBrowser();
  const planA = {
    id: 'p-d9-a',
    status: 'approved',
    approvalMode: 'confirm',
    swarmTitle: 'Plan Alpha Approved',
    updatedAt: '2026-12-07T10:30:00.000Z',
    workers: [{ name: 'wa', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Alpha' }],
  };
  const planB = {
    id: 'p-d9-b',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'Plan Beta Active',
    updatedAt: '2026-12-07T10:31:00.000Z',
    workers: [{ name: 'wb', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Beta' }],
  };

  // --- Sub-test A: Retry Launch resolves successfully AFTER switching to Plan B ---
  let releaseRetryA = null;
  const cardOk = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: { ...planA } } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        const active = args.planId === planB.id ? planB : planA;
        return {
          structuredContent: {
            activePlan: { ...active },
            settings: { locale: 'en' },
            catalog: { models: [sampleModel], allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        const active = args.planId === planB.id ? planB : planA;
        return { structuredContent: { status: active.status, updatedAt: active.updatedAt, locale: 'en' } };
      }
      if (name === 'codex_plan_approve' && args.planId === planA.id) {
        await new Promise((r) => {
          releaseRetryA = r;
        });
        return {
          structuredContent: {
            plan: { ...planA, status: 'launched', updatedAt: '2026-12-07T10:30:10.000Z' },
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await cardOk.close();
    assert.deepEqual(cardOk.errors, []);
  });

  await cardOk.frame.locator('#btn-retry-launch').waitFor({ state: 'visible' });
  await cardOk.frame.locator('#btn-retry-launch').click();
  assert.equal(await waitUntil(() => typeof releaseRetryA === 'function', 3000), true);

  // Switch card to Plan B while Plan A's retry launch is still in flight
  await cardOk.notify('ui/notifications/tool-result', { structuredContent: { plan: { ...planB } } });
  await cardOk.frame.locator('#btn-approve-launch').waitFor({ state: 'visible' });

  // Resolve Plan A retry launch -> must NOT overwrite Plan B or send notifyHost for Plan A!
  releaseRetryA();
  await new Promise((r) => setTimeout(r, 250));

  assert.equal(cardOk.messages.length, 0, 'D9: stale Plan A Retry Launch must NOT call notifyHost');
  assert.equal(await cardOk.frame.locator('#btn-approve-launch').isVisible(), true);
  const txtOk = await cardOk.frame.locator('body').innerText();
  assert.ok(txtOk.includes('Plan Beta Active'), 'D9: Plan B UI must stay intact');
  assert.equal(txtOk.includes('Plan Alpha Approved'), false, 'D9: Plan A must not overwrite Plan B');

  // --- Sub-test B: Retry Launch fails (catch path) AFTER switching to Plan B ---
  let releaseRetryErr = null;
  const cardErr = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: { ...planA } } },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        const active = args.planId === planB.id ? planB : planA;
        return {
          structuredContent: {
            activePlan: { ...active },
            settings: { locale: 'en' },
            catalog: { models: [sampleModel], allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        const active = args.planId === planB.id ? planB : planA;
        return { structuredContent: { status: active.status, updatedAt: active.updatedAt, locale: 'en' } };
      }
      if (name === 'codex_plan_approve' && args.planId === planA.id) {
        await new Promise((r) => {
          releaseRetryErr = r;
        });
        return { isError: true, content: [{ type: 'text', text: 'Stale Plan A failure' }] };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await cardErr.close();
    assert.deepEqual(cardErr.errors, []);
  });

  await cardErr.frame.locator('#btn-retry-launch').waitFor({ state: 'visible' });
  await cardErr.frame.locator('#btn-retry-launch').click();
  assert.equal(await waitUntil(() => typeof releaseRetryErr === 'function', 3000), true);

  await cardErr.notify('ui/notifications/tool-result', { structuredContent: { plan: { ...planB } } });
  await cardErr.frame.locator('#btn-approve-launch').waitFor({ state: 'visible' });

  releaseRetryErr();
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(
    await cardErr.frame.locator('.card-action-err').count(),
    0,
    'D9: catch block of stale Plan A Retry Launch must NOT render error onto Plan B',
  );
  assert.ok((await cardErr.frame.locator('body').innerText()).includes('Plan Beta Active'));
});

// 23. D26a: Approval card approved footer renders state.actionError text on Retry Launch failure, and canHostMessage accepts { message: {} } & { message: true }
test('23. D26a: approval card approved footer renders actionError on Retry Launch failure and canHostMessage accepts { message: {} } & { message: true }', { timeout: 25_000 }, async (t) => {
  const browser = await getBrowser();

  // Part 1: approved footer displays exact state.actionError when Retry Launch fails
  const approvedPlan = {
    id: 'p-d26a-err',
    status: 'approved',
    approvalMode: 'confirm',
    swarmTitle: 'D26a Approved Error Display',
    updatedAt: '2026-12-07T10:40:00.000Z',
    workers: [{ name: 'w1', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run' }],
  };
  const cardErr = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    toolResult: { structuredContent: { plan: { ...approvedPlan } } },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: { ...approvedPlan },
            settings: { locale: 'en' },
            catalog: { models: [sampleModel], allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      if (name === 'codex_plan_approve') {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Worktree branch collision ERR_WT_42' }],
          structuredContent: {
            errorCode: 'LAUNCH_FAILED',
            plan: { ...approvedPlan },
            approvedNotLaunched: true,
          },
        };
      }
      return { structuredContent: { status: approvedPlan.status, locale: 'en' } };
    },
  });
  t.after(async () => {
    await cardErr.close();
    assert.deepEqual(cardErr.errors, []);
  });

  await cardErr.frame.locator('#btn-retry-launch').waitFor({ state: 'visible' });
  await cardErr.frame.locator('#btn-retry-launch').click();
  await cardErr.frame.locator('.card-action-err').waitFor({ state: 'visible' });
  assert.ok(
    (await cardErr.frame.locator('.card-action-err').innerText()).includes('Worktree branch collision ERR_WT_42'),
    'D26a: approved footer must render state.actionError text when Retry Launch fails',
  );

  // Part 2: canHostMessage & notifyHost accept { message: {} } (live MCP host) and { message: true } (non-strict legacy host)
  const revPlan = {
    id: 'p-d26a-caps',
    status: 'revision_requested',
    approvalMode: 'confirm',
    swarmTitle: 'D26a Host Capabilities',
    revisionNote: 'Please narrow scope',
    approvalNote: 'Please narrow scope',
    workers: [{ name: 'w1', model: sampleModel.slug, reasoningEffort: 'high', workspace: 'branch', task: 'Run' }],
  };
  const cardEmptyObj = await openApp({
    htmlPath: path.join(uiDir, 'approval-card.html'),
    browser,
    hostCapabilities: { serverTools: {}, message: {} },
    toolResult: { structuredContent: { plan: { ...revPlan } } },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: { ...revPlan },
            settings: { locale: 'en' },
            catalog: { models: [sampleModel], allModels: [sampleModel], groups: [{ models: [sampleModel] }] },
          },
        };
      }
      return { structuredContent: { status: revPlan.status, locale: 'en' } };
    },
  });
  try {
    await cardEmptyObj.frame.locator('#btn-retry-notify').waitFor({ state: 'visible' });
    await cardEmptyObj.frame.locator('#btn-retry-notify').click();
    assert.equal(
      await waitUntil(() => cardEmptyObj.messages.length >= 1, 2500),
      true,
      'D26a: hostCapabilities={ message: {} } must allow notifyHost',
    );
    assert.deepEqual(cardEmptyObj.errors, []);
  } finally {
    await cardEmptyObj.close();
  }

  // Verify approval-card.js canHostMessage() + notifyHost() also accept { message: true } and reject { message: { text: false } }
  const cardSource = fs.readFileSync(path.join(root, 'ui-src/approval-card.js'), 'utf8');
  const canHostMatch = cardSource.match(/function canHostMessage\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(canHostMatch, 'D26a: canHostMessage() must exist in ui-src/approval-card.js');
  const evalCanHost = (caps) =>
    new Function('app', `${canHostMatch[0]}; return canHostMessage();`)({
      getHostCapabilities: () => caps,
    });
  assert.equal(evalCanHost({ message: {} }), true, 'D26a: canHostMessage must accept { message: {} }');
  assert.equal(evalCanHost({ message: true }), true, 'D26a: canHostMessage must accept { message: true }');
  assert.equal(evalCanHost({ message: { text: {} } }), true, 'D26a: canHostMessage must accept { message: { text: {} } }');
  assert.equal(evalCanHost({ message: { text: false } }), false, 'D26a: canHostMessage must reject { message: { text: false } }');
  assert.equal(evalCanHost({}), false, 'D26a: canHostMessage must reject missing message capability');
});

// 24. D5c + D29: Dashboard reclaim modal aligns preview scope with execution args (confirmedDirtyTargets, +N truncation, reclaimablePlans, worktreePath in sig, skippedRunning toast)
test('24. D5c+D29: dashboard reclaim modal aligns scope & confirmedDirtyTargets, shows +N truncation & reclaimablePlans, refreshes on worktreePath change, and shows skippedRunning toast', { timeout: 25_000 }, async (t) => {
  const browser = await getBrowser();
  let wtPath = 'C:/wt/path-v1';
  let reclaimablePlansCount = 4;
  let reclaimScopeMode = 'conversation';
  let revValue = 1;
  const reclaimCalls = [];

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d5c',
    browser,
    onRev: async () => ({ status: 200, body: { rev: revValue } }),
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        const stats =
          reclaimScopeMode === 'global'
            ? {
                reclaimableSessions: 2,
                reclaimableWorktrees: 1,
                dirtyWorktrees: 0,
                dirtyWorktreeDetailsTruncated: 0,
                reclaimablePlans: 3,
                scope: 'global',
                dirtyWorktreeDetails: [],
                isReclaiming: false,
              }
            : reclaimScopeMode === 'plan'
              ? {
                  reclaimableSessions: 1,
                  reclaimableWorktrees: 1,
                  dirtyWorktrees: 0,
                  dirtyWorktreeDetailsTruncated: 0,
                  reclaimablePlans: 1,
                  scope: 'plan',
                  scopedPlanId: 'plan-pinned-only',
                  dirtyWorktreeDetails: [],
                  isReclaiming: false,
                }
              : {
                  reclaimableSessions: 2,
                  reclaimableWorktrees: 1,
                  dirtyWorktrees: 5,
                  dirtyWorktreeDetailsTruncated: 3,
                  reclaimablePlans: reclaimablePlansCount,
                  scope: 'conversation',
                  dirtyWorktreeDetails: [
                    {
                      planId: 'plan-d5c-1',
                      swarmTitle: 'Turn 1',
                      workerName: 'w1',
                      branch: 'codex-swarm/same-branch',
                      worktreePath: wtPath,
                      reason: 'uncommitted',
                    },
                    {
                      planId: 'plan-d5c-1',
                      swarmTitle: 'Turn 1',
                      workerName: 'w2',
                      branch: 'codex-swarm/b2',
                      worktreePath: 'C:/wt/b2',
                      reason: 'uncommitted',
                    },
                  ],
                  isReclaiming: false,
                };
        return makeDashboardPayload('conv-d5c', 'D5c Reclaim Modal', {
          planId: reclaimScopeMode === 'plan' ? 'plan-pinned-only' : 'plan-conv-d5c',
          reclaimStats: stats,
        });
      }
      if (name === 'codex_reclaim_resources') {
        reclaimCalls.push(args);
        if (args.forceAllFinished && !args.dirtyWorktreesOnly && reclaimScopeMode === 'conversation') {
          return {
            structuredContent: {
              summary: {
                reclaimedSessions: 0,
                reclaimedWorktrees: 0,
                reclaimedPlans: 0,
                skippedDirtyWorktrees: 0,
                skippedRunning: 2,
                failedSessions: 0,
                failedWorktrees: 0,
                errors: [],
              },
            },
          };
        }
        return {
          structuredContent: {
            summary: {
              reclaimedSessions: 1,
              reclaimedWorktrees: 1,
              reclaimedPlans: 0,
              skippedDirtyWorktrees: 0,
              skippedRunning: 0,
              failedSessions: 0,
              failedWorktrees: 0,
              errors: [],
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
  await p.getByText('D5c Reclaim Modal', { exact: true }).waitFor();
  await p.locator('#btn-open-settings').click();
  await p.locator('#btn-toggle-reclaim').click();

  // 1) Dirty confirm shows +3 truncation notice and worktreePath; updating worktreePath on SAME branch updates modal (confirmSig includes worktreePath!)
  await p.locator('#rc-btn-dirty').click();
  await p.locator('#rc-confirm-box').waitFor({ state: 'visible' });
  const dirtyTxt1 = await p.locator('#rc-confirm-box').innerText();
  assert.ok(dirtyTxt1.includes('C:/wt/path-v1'));
  assert.ok(dirtyTxt1.includes('+3'), `D5c: must show +3 truncation notice, got: ${dirtyTxt1}`);

  wtPath = 'C:/wt/path-v2';
  revValue = 2;
  await p.locator('#rc-confirm-box').filter({ hasText: 'C:/wt/path-v2' }).waitFor({ timeout: 5000 });

  // Executing dirty clean MUST pass confirmedDirtyTargets matching preview
  await p.locator('#rc-do-dirty').click();
  assert.equal(await waitUntil(() => reclaimCalls.length >= 1, 3000), true);
  assert.equal(reclaimCalls[0].dirtyWorktreesOnly, true);
  assert.equal(reclaimCalls[0].forceDirtyWorktrees, true);
  assert.deepEqual(reclaimCalls[0].confirmedDirtyTargets, [
    { planId: 'plan-d5c-1', workerName: 'w1', worktreePath: 'C:/wt/path-v2' },
    { planId: 'plan-d5c-1', workerName: 'w2', worktreePath: 'C:/wt/b2' },
  ]);

  // 2) Safe confirm includes reclaimablePlans in text & confirmSig, and skippedRunning>0 shows dedicated toast (NOT "nothing to clean")
  await p.locator('#rc-btn-safe').click();
  await p.locator('#rc-confirm-box').waitFor({ state: 'visible' });
  const safeTxt1 = await p.locator('#rc-confirm-box').innerText();
  assert.ok(safeTxt1.includes('4 reclaimable history plan'), `D29: safe confirm must mention reclaimablePlans, got: ${safeTxt1}`);

  reclaimablePlansCount = 7;
  revValue = 3;
  await p.locator('#rc-confirm-box').filter({ hasText: '7 reclaimable history plan' }).waitFor({ timeout: 5000 });

  await p.locator('#rc-do-safe').click();
  await p.locator('.toast-pill').filter({ hasText: /skipped 2 running/i }).waitFor({ state: 'visible', timeout: 4000 });

  // 3) Scope alignment: stats.scope === 'global' -> passes scope: 'global'; stats.scope === 'plan' -> passes planId: scopedPlanId
  reclaimScopeMode = 'global';
  revValue = 4;
  await waitUntil(async () => {
    await p.locator('#rc-btn-safe').click().catch(() => {});
    const txt = await p.locator('#rc-confirm-box').innerText().catch(() => '');
    return txt.includes('global');
  }, 5000, 200);
  await p.locator('#rc-do-safe').click();
  assert.equal(await waitUntil(() => reclaimCalls.length >= 3, 3000), true);
  assert.equal(reclaimCalls[2].scope, 'global', 'D5c: global preview scope must send scope="global"');

  reclaimScopeMode = 'plan';
  revValue = 5;
  await waitUntil(async () => {
    await p.locator('#rc-btn-safe').click().catch(() => {});
    const txt = await p.locator('#rc-confirm-box').innerText().catch(() => '');
    return txt.includes('current plan only');
  }, 5000, 200);
  await p.locator('#rc-do-safe').click();
  assert.equal(await waitUntil(() => reclaimCalls.length >= 4, 3000), true);
  assert.equal(reclaimCalls[3].planId, 'plan-pinned-only', 'D5c: plan preview scope must send scoped planId');
});

// 25. D10: Sidecar loadState failure schedules scheduleSidecarStateSync retry AFTER dashboardLoadInFlight clears in finally
test('25. D10: Sidecar loadState failure schedules scheduleSidecarStateSync retry after dashboardLoadInFlight clears in finally', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  let revCalls = 0;
  let dashCalls = 0;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d10',
    browser,
    onRev: async () => {
      revCalls++;
      if (revCalls === 1) return { status: 200, body: { rev: 1 } };
      if (revCalls === 2) return { status: 200, body: { rev: 2 } };
      // Return 503 after delivering rev=2 so ONLY loadState's catch->finally backoff retry can recover!
      return { status: 503, body: { error: 'rev temporarily paused' } };
    },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        dashCalls++;
        if (dashCalls === 1) {
          return makeDashboardPayload('conv-d10', 'D10 Goal rev=1');
        }
        if (dashCalls === 2) {
          // First rev=2 sync fails! Must schedule retry AFTER dashboardLoadInFlight clears in finally!
          return { isError: true, content: [{ type: 'text', text: '503 transient sync error' }] };
        }
        return makeDashboardPayload('conv-d10', 'D10 Goal rev=2 recovered');
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  await p.getByText('D10 Goal rev=1', { exact: true }).waitFor({ timeout: 5000 });
  // Even while /api/rev returns 503 after rev=2, loadState's deferred finally retry (~1000ms) MUST fire call #3 and render rev=2!
  await p.getByText('D10 Goal rev=2 recovered', { exact: true }).waitFor({ timeout: 8000 });
  assert.ok(dashCalls >= 3, `D10: loadState must actually retry after failure (dashCalls=${dashCalls})`);
});

// 26. D22a: /api/rev 404 -> 503 -> 404 -> 503 -> 404 resets consecutive 404 counter on 503 and keeps live polling alive
test('26. D22a: /api/rev 404->503->404->503->404 resets consecutive 404 counter on 503 and keeps live polling alive', { timeout: 25_000 }, async (t) => {
  const browser = await getBrowser();
  const revSeq = [
    { status: 200, body: { rev: 1 } },
    { status: 404, body: { error: '404 #1' } },
    { status: 503, body: { error: '503 resets streak' } },
    { status: 404, body: { error: '404 #2' } },
    { status: 503, body: { error: '503 resets streak' } },
    { status: 404, body: { error: '404 #3 (not consecutive!)' } },
    { status: 200, body: { rev: 2 } },
  ];
  let revIdx = 0;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d22a',
    browser,
    onRev: async () => {
      const resp = revSeq[Math.min(revIdx, revSeq.length - 1)];
      revIdx++;
      return resp;
    },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        const curRev = revIdx >= 7 ? 2 : 1;
        return makeDashboardPayload('conv-d22a', `D22a Goal rev=${curRev}`);
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  await p.getByText('D22a Goal rev=1', { exact: true }).waitFor({ timeout: 5000 });
  await p.getByText('D22a Goal rev=2', { exact: true }).waitFor({ timeout: 16_000 });
  assert.ok(revIdx >= 7, 'D22a: /api/rev polling must survive interleaved 404/503 responses');
});

// 27. D22b: onPaneBecameVisible recovers after cold-start loadState failure + 3x404, and switching conversations restarts rev polling
test('27. D22b: onPaneBecameVisible recovers after cold-start failure + 3x404 and conversation switch restarts rev polling', { timeout: 25_000 }, async (t) => {
  const browser = await getBrowser();
  let coldStartFail = true;
  let revPhase = 'cold_404'; // 'cold_404' -> 'ok_after_focus' -> 'kill_404' -> 'ok_after_switch'
  let revCallsInPhase = 0;
  let revCallsAfterSwitch = 0;
  let dashCalls = 0;
  let currentRev = 1;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-cold',
    browser,
    onRev: async () => {
      if (revPhase === 'cold_404' || revPhase === 'kill_404') {
        revCallsInPhase++;
        return { status: 404, body: { error: '404' } };
      }
      if (revPhase === 'ok_after_switch') {
        revCallsAfterSwitch++;
        return { status: 200, body: { rev: currentRev } };
      }
      return { status: 200, body: { rev: currentRev } };
    },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        dashCalls++;
        if (coldStartFail) {
          return { isError: true, content: [{ type: 'text', text: 'Cold start 503' }] };
        }
        const cid = args.conversationId || 'conv-cold';
        return makeDashboardPayload(cid, `D22b ${cid} rev=${currentRev}`);
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  // Wait for initial cold-start loadState to fail (hasLoadedOnce=false, loadingInitial=false) AND 3x404 to disable rev polling
  assert.equal(await waitUntil(() => dashCalls >= 1 && revCallsInPhase >= 3, 8000, 50), true);
  await new Promise((r) => setTimeout(r, 150));

  // Backend recovers; dispatching focus (onPaneBecameVisible) MUST recover even though hasLoadedOnce was false!
  coldStartFail = false;
  revPhase = 'ok_after_focus';
  await p.evaluate(() => window.dispatchEvent(new Event('focus')));
  await p.getByText('D22b conv-cold rev=1', { exact: true }).waitFor({ timeout: 5000 });

  // Part 2: Kill rev polling again with 3 consecutive 404s, then switch conversations -> rev polling MUST restart!
  revPhase = 'kill_404';
  revCallsInPhase = 0;
  assert.equal(await waitUntil(() => revCallsInPhase >= 3, 8000, 50), true);
  await new Promise((r) => setTimeout(r, 150));

  revPhase = 'ok_after_switch';
  currentRev = 9;
  await sidecarApp.emitConversationChange('conv-next');
  await p.getByText('D22b conv-next rev=9', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(
    await waitUntil(() => revCallsAfterSwitch >= 1, 4000, 50),
    true,
    'D22b: switching conversations must reset 404 state and restart /api/rev polling',
  );
  // Advance rev again on conv-next to prove live sync works continuously
  currentRev = 10;
  await p.getByText('D22b conv-next rev=10', { exact: true }).waitFor({ timeout: 5000 });
});

// 28. D23a: Empty structuredContent: {} does NOT clear follow-up composer draft
test('28. D23a: empty structuredContent: {} from codex_worker_send does NOT clear follow-up composer draft', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d23a',
    browser,
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return makeDashboardPayload('conv-d23a', 'D23a Empty StructuredContent');
      }
      if (name === 'codex_worker_send') {
        return { content: [], structuredContent: {} };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  await p.getByText('D23a Empty StructuredContent', { exact: true }).waitFor();
  await p.locator('.home-tab[data-subview="feed"]').click();
  await p.locator('#board-filters button[data-filter="worker:helper"]').click();
  const composer = p.locator('#native-composer-input');
  await composer.fill('Preserve my unsent draft on empty {}');
  await p.locator('#native-composer-send').click();

  await p.getByRole('alert').filter({ hasText: /Follow-up failed/i }).waitFor({ state: 'visible' });
  assert.equal(
    await composer.inputValue(),
    'Preserve my unsent draft on empty {}',
    'D23a: empty structuredContent: {} must NOT clear follow-up composer draft',
  );
});

// 29. D23b: Worker with policyBlocked AND session_reclaimed (or workdir_removed) keeps follow-up composer disabled
test('29. D23b: worker with policyBlocked AND session_reclaimed or workdir_removed keeps follow-up composer disabled', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d23b',
    browser,
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return makeDashboardPayload('conv-d23b', 'D23b PolicyBlocked Guards', {
          workers: [
            makeWorkerDef('w-reclaimed', { workspace: 'inherit' }),
            makeWorkerDef('w-workdir', { workspace: 'branch' }),
            makeWorkerDef('w-policy-only', { workspace: 'inherit' }),
          ],
          workerStates: [
            {
              workerName: 'w-reclaimed',
              status: 'failed',
              threadId: '00000000-2760-4000-8000-000000000231',
              policyBlocked: true,
              error: 'Content was flagged for possible cybersecurity risk',
              sessionReclaimedAt: '2026-12-07T11:00:00.000Z',
              turns: [],
            },
            {
              workerName: 'w-workdir',
              status: 'failed',
              threadId: '00000000-2760-4000-8000-000000000232',
              policyBlocked: true,
              error: 'Content was flagged for possible cybersecurity risk',
              workspace: 'branch',
              worktreeCleaned: true,
              worktreeReclaimedAt: '2026-12-07T11:00:00.000Z',
              turns: [],
            },
            {
              workerName: 'w-policy-only',
              status: 'failed',
              threadId: '00000000-2760-4000-8000-000000000233',
              policyBlocked: true,
              error: 'Content was flagged for possible cybersecurity risk',
              workspace: 'inherit',
              turns: [],
            },
          ],
        });
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  await p.getByText('D23b PolicyBlocked Guards', { exact: true }).waitFor();
  await p.locator('.home-tab[data-subview="feed"]').click();

  // 1) policyBlocked + session_reclaimed -> composer MUST stay disabled
  await p.locator('#board-filters button[data-filter="worker:w-reclaimed"]').click();
  assert.equal(await p.locator('#native-composer-input').isDisabled(), true);
  assert.equal(await p.locator('#native-composer-send').isDisabled(), true);

  // 2) policyBlocked + workdir_removed -> composer MUST stay disabled
  await p.locator('#board-filters button[data-filter="worker:w-workdir"]').click();
  assert.equal(await p.locator('#native-composer-input').isDisabled(), true);
  assert.equal(await p.locator('#native-composer-send').isDisabled(), true);

  // 3) Positive control: policyBlocked ONLY (live thread & intact workdir) -> composer remains enabled for rephrasing
  await p.locator('#board-filters button[data-filter="worker:w-policy-only"]').click();
  assert.equal(await p.locator('#native-composer-input').isDisabled(), false);
});

// 30. D23c: Switching conversations mid-follow-up suppresses stale toast & refresh (contextGen guard)
test('30. D23c: switching conversations mid-follow-up suppresses stale toast and stale refresh via contextGen guard', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  let releaseSend = null;
  let sendFailMode = false;
  let dashCallsForB = 0;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-A',
    browser,
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        const cid = args.conversationId || 'conv-A';
        if (cid === 'conv-B') dashCallsForB++;
        return makeDashboardPayload(cid, `D23c Goal ${cid}`);
      }
      if (name === 'codex_worker_send') {
        await new Promise((r) => {
          releaseSend = r;
        });
        if (sendFailMode) {
          return { isError: true, content: [{ type: 'text', text: 'Late send error from conv-A' }] };
        }
        return {
          structuredContent: {
            planId: args.planId,
            worker: { workerName: args.workerName, status: 'running' },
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
  await p.getByText('D23c Goal conv-A', { exact: true }).waitFor();
  await p.locator('.home-tab[data-subview="feed"]').click();
  await p.locator('#board-filters button[data-filter="worker:helper"]').click();
  await p.locator('#native-composer-input').fill('Follow-up on A');
  await p.locator('#native-composer-send').click();
  assert.equal(await waitUntil(() => typeof releaseSend === 'function', 3000), true);

  // Switch to conv-B while conv-A follow-up is in flight
  await sidecarApp.emitConversationChange('conv-B');
  assert.equal(
    await waitUntil(
      async () =>
        dashCallsForB >= 1 &&
        (await p.locator('#overview-goal-text').textContent()) === 'D23c Goal conv-B',
      4000,
    ),
    true,
  );
  const dashBCountBefore = dashCallsForB;

  // Release conv-A's follow-up response -> MUST NOT show toast or trigger extra loadState on conv-B!
  releaseSend();
  releaseSend = null;
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(await p.locator('.toast-pill').count(), 0, 'D23c: stale success toast must be suppressed on conv-B');
  assert.equal(dashCallsForB, dashBCountBefore, 'D23c: stale follow-up must NOT trigger extra loadState on conv-B');

  // Also test stale error suppression after switching conv-B -> conv-A
  sendFailMode = true;
  await p.locator('#board-filters button[data-filter="worker:helper"]').click();
  await p.locator('#native-composer-input').fill('Follow-up on B that fails');
  await p.locator('#native-composer-send').click();
  assert.equal(await waitUntil(() => typeof releaseSend === 'function', 3000), true);

  await sidecarApp.emitConversationChange('conv-A');
  assert.equal(
    await waitUntil(
      async () => (await p.locator('#overview-goal-text').textContent()) === 'D23c Goal conv-A',
      4000,
    ),
    true,
  );
  releaseSend();
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(await p.locator('.toast-pill').count(), 0, 'D23c: stale error toast must be suppressed after switch');
});

// 31. D24a: saveSettingsPatch rejects stale response after A -> B -> A switch (saveToken !== activeSaveToken)
test('31. D24a: saveSettingsPatch rejects stale response after A -> B -> A switch via saveToken guard', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  let releaseSaveA1 = null;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-A',
    browser,
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        const cid = args.conversationId || 'conv-A';
        return makeDashboardPayload(cid, `D24a Goal ${cid}`, {
          globalSettings: { defaultApprovalMode: 'confirm' },
          effectiveSettings: { defaultApprovalMode: 'confirm' },
        });
      }
      if (name === 'codex_set_settings') {
        await new Promise((r) => {
          releaseSaveA1 = r;
        });
        const staleAuto = {
          locale: 'en',
          defaultApprovalMode: 'auto',
          modelSelectionMode: 'agent_auto',
          defaultCodexModel: 'gpt-5.3-codex',
          defaultCodexEffort: 'high',
          agentAllowedModels: ['gpt-5.3-codex'],
          autoReclaimEnabled: true,
          reclaimTtlHours: 168,
          reclaimSkipDirtyWorktrees: true,
        };
        return {
          structuredContent: {
            settings: staleAuto,
            globalSettings: staleAuto,
            effectiveSettings: staleAuto,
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
  await p.getByText('D24a Goal conv-A', { exact: true }).waitFor();
  await p.locator('#btn-open-settings').click();
  await p.locator('#btn-approval-confirm.active-ok').waitFor({ state: 'visible' });

  // Initiate Save #1 on conv-A -> held in flight
  await p.locator('#btn-approval-auto').click();
  assert.equal(await waitUntil(() => typeof releaseSaveA1 === 'function', 3000), true);

  // Switch conv-A -> conv-B -> conv-A (bumps activeSaveToken while returning to same cid!)
  await sidecarApp.emitConversationChange('conv-B');
  await new Promise((r) => setTimeout(r, 120));
  await sidecarApp.emitConversationChange('conv-A');
  await p.locator('#btn-approval-confirm.active-ok').waitFor({ state: 'visible' });

  // Release stale Save #1 response -> MUST be discarded because saveToken !== activeSaveToken!
  releaseSaveA1();
  await new Promise((r) => setTimeout(r, 250));

  assert.equal(
    await p.locator('#btn-approval-confirm').evaluate((el) => el.classList.contains('active-ok')),
    true,
    'D24a: stale save response after A->B->A must NOT overwrite approval mode to auto',
  );
  assert.equal(
    await p.locator('#btn-approval-auto').evaluate((el) => el.classList.contains('active-ok')),
    false,
  );
  assert.equal(await p.locator('.toast-pill').count(), 0, 'D24a: stale save must NOT emit toast');
});

// 32. D24b: F3 whitelist fallback warning isolates Global vs Session tabs and clears immediately upon saving valid whitelist
test('32. D24b: F3 whitelist fallback warning isolates Global vs Session tabs and clears immediately upon saving valid whitelist', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  let globalAllowed = ['removed-global-slug'];
  let holdBackgroundLoad = false;
  let releaseBackgroundLoad = null;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d24b',
    browser,
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        if (holdBackgroundLoad) {
          await new Promise((r) => {
            releaseBackgroundLoad = r;
          });
        }
        return makeDashboardPayload('conv-d24b', 'D24b Whitelist Scope', {
          globalSettings: {
            modelSelectionMode: 'agent_auto',
            agentAllowedModels: [...globalAllowed],
          },
          effectiveSettings: {
            modelSelectionMode: 'agent_auto',
            agentAllowedModels: ['gpt-5.3-codex'],
          },
          settingsOverride: { agentAllowedModels: ['gpt-5.3-codex'] },
          overrideActive: true,
          overriddenKeys: ['agentAllowedModels'],
          // Server flags reflect effective/session (valid), NOT global!
          agentAllowedWhitelistFallback: false,
          agentAllowedStaleSlugs: [],
        });
      }
      if (name === 'codex_set_settings') {
        globalAllowed = Array.isArray(args.agentAllowedModels)
          ? [...args.agentAllowedModels]
          : ['gpt-5.3-codex'];
        holdBackgroundLoad = true;
        const nextGlobal = {
          locale: 'en',
          defaultApprovalMode: 'confirm',
          modelSelectionMode: 'agent_auto',
          defaultCodexModel: 'gpt-5.3-codex',
          defaultCodexEffort: 'high',
          agentAllowedModels: [...globalAllowed],
          autoReclaimEnabled: true,
          reclaimTtlHours: 168,
          reclaimSkipDirtyWorktrees: true,
        };
        return {
          structuredContent: {
            settings: nextGlobal,
            globalSettings: nextGlobal,
            effectiveAgentAllowedModels: ['gpt-5.3-codex'],
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    if (releaseBackgroundLoad) releaseBackgroundLoad();
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  await p.getByText('D24b Whitelist Scope', { exact: true }).waitFor();
  await p.locator('#btn-open-settings').click();

  // 1) Session Overrides tab has valid whitelist -> warning MUST be hidden
  await p.locator('#btn-scope-conversation').click();
  assert.equal(await p.locator('#models-whitelist-warn').isVisible(), false);

  // 2) Global Defaults tab has stale 'removed-global-slug' -> warning MUST appear with exact slug!
  await p.locator('#btn-scope-global').click();
  await p.locator('#models-whitelist-warn').waitFor({ state: 'visible' });
  assert.ok(
    (await p.locator('#models-whitelist-warn').innerText()).includes('removed-global-slug'),
    'D24b: Global tab must compute stale whitelist warning independently from Session tab',
  );

  // 3) Saving valid whitelist on Global tab clears warning IMMEDIATELY (even while follow-up loadState is still held!)
  await p.locator('#btn-select-all-visible').click();
  await p.locator('#models-whitelist-warn').waitFor({ state: 'hidden', timeout: 3000 });
  if (releaseBackgroundLoad) releaseBackgroundLoad();
});

// 33. D25a: F2 auto-wake banner distinguishes suppressedDeltaKey (paused progress retry) and immediately applies autoWakeStatus on manual retry
test('33. D25a: F2 auto-wake banner distinguishes suppressedDeltaKey and immediately applies autoWakeStatus on manual retry', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  let awPhase = 'retrying'; // 'retrying' -> 'suppressed'
  let revValue = 1;
  let holdPostRetryLoad = false;
  let releasePostRetryLoad = null;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d25a',
    browser,
    onRev: async () => ({ status: 200, body: { rev: revValue } }),
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        if (holdPostRetryLoad) {
          await new Promise((r) => {
            releasePostRetryLoad = r;
          });
        }
        const aw =
          awPhase === 'retrying'
            ? {
                armed: true,
                attempts: 1,
                lastError: 'Transient IPC timeout',
                suppressedDeltaKey: null,
                disarmedReason: null,
                sidecarAlive: true,
              }
            : {
                armed: true,
                attempts: 3,
                lastError: 'Transient IPC timeout',
                suppressedDeltaKey: 'progress:starter=completed',
                disarmedReason: null,
                sidecarAlive: true,
              };
        return makeDashboardPayload('conv-d25a', 'D25a AutoWake Banner', { autoWakeStatus: aw });
      }
      if (name === 'app_retry_auto_wake') {
        holdPostRetryLoad = true;
        return {
          structuredContent: {
            planId: 'plan-conv-d25a',
            autoWakeStatus: {
              armed: true,
              attempts: 0,
              lastError: null,
              suppressedDeltaKey: null,
              disarmedReason: null,
              sidecarAlive: true,
            },
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    if (releasePostRetryLoad) releasePostRetryLoad();
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  await p.locator('#autowake-status-banner').waitFor({ state: 'visible' });
  const retryingTitle = await p.locator('.autowake-banner-title').innerText();

  // Transition to suppressedDeltaKey (paused progress wake)
  awPhase = 'suppressed';
  revValue = 2;
  await waitUntil(async () => {
    const txt = await p.locator('.autowake-banner-title').innerText().catch(() => '');
    return txt && txt !== retryingTitle;
  }, 5000, 100);
  const suppressedTitle = await p.locator('.autowake-banner-title').innerText();
  assert.notEqual(
    suppressedTitle,
    retryingTitle,
    'D25a: suppressedDeltaKey must render distinct paused-progress banner title',
  );
  assert.match(suppressedTitle, /paused/i);
  await p.locator('#btn-autowake-retry').waitFor({ state: 'visible' });

  // Click Retry Wake -> banner MUST hide IMMEDIATELY from returned autoWakeStatus before held loadState finishes!
  await p.locator('#btn-autowake-retry').click();
  await p.locator('#autowake-status-banner').waitFor({ state: 'hidden', timeout: 3000 });
  assert.equal(
    typeof releasePostRetryLoad === 'function' || holdPostRetryLoad,
    true,
    'D25a: autoWakeStatus applied before background refresh settled',
  );
  if (releasePostRetryLoad) releasePostRetryLoad();
});

// 34. D25b: F5 #conv-plan-select pins recently-updated older turn using creation-order latestTurnId
test('34. D25b: F5 #conv-plan-select pins recently-updated older turn using creation-order latestTurnId', { timeout: 20_000 }, async (t) => {
  const browser = await getBrowser();
  let revValue = 1;
  const requestedPlanIds = [];

  // Turn 1 was created EARLIER (08:00) but UPDATED MORE RECENTLY (11:00 -> index 0 in conversationPlans!)
  // Turn 2 was created LATER (10:00) and is the true latest creation-order turn!
  const convPlans = [
    {
      id: 'plan-turn-1',
      swarmTitle: 'Older Turn 1 (Resumed)',
      goal: 'Turn 1 Goal',
      status: 'launched',
      executed: true,
      workerCount: 2,
      completedCount: 2,
      runningCount: 0,
      createdAt: '2026-12-07T08:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    },
    {
      id: 'plan-turn-2',
      swarmTitle: 'Newer Turn 2',
      goal: 'Turn 2 Goal',
      status: 'launched',
      executed: true,
      workerCount: 2,
      completedCount: 2,
      runningCount: 0,
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T10:05:00.000Z',
    },
  ];

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d25b',
    browser,
    onRev: async () => ({ status: 200, body: { rev: revValue } }),
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') {
        requestedPlanIds.push(args.planId || null);
        const target = args.planId === 'plan-turn-1' ? convPlans[0] : convPlans[1];
        return makeDashboardPayload('conv-d25b', `${target.goal} rev=${revValue}`, {
          planId: target.id,
          title: target.swarmTitle,
          createdAt: target.createdAt,
          updatedAt: target.updatedAt,
          conversationPlans: convPlans,
        });
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await sidecarApp.close();
    assert.deepEqual(sidecarApp.errors, []);
  });

  const p = sidecarApp.page;
  await p.getByText('Turn 2 Goal rev=1', { exact: true }).waitFor();

  // Select recently-updated older Turn 1 (index 0 in conversationPlans)
  await p.locator('#conv-plan-select').selectOption('plan-turn-1');
  await p.getByText('Turn 1 Goal rev=1', { exact: true }).waitFor();

  // Background rev advance MUST keep Turn 1 pinned (passing planId='plan-turn-1') instead of jumping back to Turn 2!
  revValue = 2;
  await p.getByText('Turn 1 Goal rev=2', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(requestedPlanIds[requestedPlanIds.length - 1], 'plan-turn-1');
});

// 35. D28 + D30: F1 retry button shows skipped toast when retriedWorkers is empty; Live Feed repaint preserves focus on data-copy-step-cmd / data-open-single / duplicate data-open-file
test('35. D28+D30: F1 retry button shows skipped toast on empty retriedWorkers and Live Feed repaint preserves focus on copy-cmd, open-single, and duplicate open-file', { timeout: 25_000 }, async (t) => {
  const browser = await getBrowser();
  let revValue = 1;

  const sidecarApp = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'),
    conversationId: 'conv-d28-d30',
    browser,
    onRev: async () => ({ status: 200, body: { rev: revValue } }),
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return makeDashboardPayload('conv-d28-d30', 'D28+D30 Feed Focus & Retry', {
          workerStates: [
            {
              workerName: 'starter',
              status: 'failed',
              threadId: null,
              error: 'Auth timeout during startup',
              currentActivity: `Activity rev ${revValue}`,
              timelineRev: revValue,
              lastMessage: 'Starter partial',
              turns: [
                {
                  turnIndex: 1,
                  status: 'failed',
                  prompt: 'Start task',
                  response: '',
                  error: 'Auth timeout during startup',
                  events: [
                    {
                      ts: '2026-12-07T10:00:01.000Z',
                      type: 'command_execution',
                      itemType: 'command_execution',
                      itemId: 'cmd_1',
                      command: 'echo hello',
                      output: 'hello\n',
                      exitCode: 0,
                      status: 'completed',
                    },
                    {
                      ts: '2026-12-07T10:00:02.000Z',
                      type: 'file_change',
                      itemType: 'file_change',
                      itemId: 'fc_1',
                      changes: [{ path: 'src/shared.mjs', kind: 'update' }],
                      status: 'completed',
                    },
                  ],
                },
              ],
            },
            {
              workerName: 'helper',
              status: 'completed',
              threadId: '00000000-2760-4000-8000-000000003002',
              resumable: true,
              currentActivity: `Helper rev ${revValue}`,
              timelineRev: revValue,
              lastMessage: 'Helper done',
              turns: [
                {
                  turnIndex: 1,
                  status: 'completed',
                  prompt: 'Review task',
                  response: 'Helper done',
                  events: [
                    {
                      ts: '2026-12-07T10:00:03.000Z',
                      type: 'file_change',
                      itemType: 'file_change',
                      itemId: 'fc_2',
                      changes: [{ path: 'src/shared.mjs', kind: 'update' }],
                      status: 'completed',
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (name === 'codex_swarm_run') {
        // D28: retriedWorkers is empty -> worker already running or settled!
        return {
          structuredContent: {
            plan: { id: 'plan-conv-d28-d30' },
            workers: [],
            retriedWorkers: [],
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
  await p.getByText('D28+D30 Feed Focus & Retry', { exact: true }).waitFor();

  // --- D28: Retry button with empty retriedWorkers shows skipped info toast (NOT Relaunched) ---
  await p.locator('button[data-retry-worker="starter"]').first().click();
  await p.locator('.toast-pill').filter({ hasText: /retry skipped|already running/i }).waitFor({ state: 'visible', timeout: 4000 });
  const toastTxt = await p.locator('.toast-pill').first().innerText();
  assert.equal(/Relaunched/i.test(toastTxt), false, 'D28: must not show Relaunched toast when retriedWorkers is empty');

  // --- D30: Live Feed repaint preserves keyboard focus across data-open-single, data-copy-step-cmd, and duplicate data-open-file ---
  await p.locator('.home-tab[data-subview="feed"]').click();
  await p.locator('#pane-feed').waitFor({ state: 'visible' });

  // Expand all collapsed worked timelines and step cards so command copy + duplicate open-file buttons are visible
  const workedToggles = p.locator('#board-stream button[data-toggle-worked]');
  const workedCount = await workedToggles.count();
  for (let i = 0; i < workedCount; i++) {
    const btn = workedToggles.nth(i);
    if ((await btn.getAttribute('aria-expanded')) !== 'true') {
      await btn.click();
    }
  }
  await new Promise((r) => setTimeout(r, 260));
  const stepToggles = p.locator('#board-stream button[data-toggle-step]');
  const stepCount = await stepToggles.count();
  for (let i = 0; i < stepCount; i++) {
    const btn = stepToggles.nth(i);
    if ((await btn.getAttribute('aria-expanded')) !== 'true') {
      await btn.click();
    }
  }
  await new Promise((r) => setTimeout(r, 260));

  // A) Focus data-open-single="helper", trigger Live Feed repaint via rev bump
  const openSingleBtn = p.locator('#board-stream button[data-open-single="helper"]').first();
  await openSingleBtn.focus();
  revValue = 2;
  await waitUntil(async () => (await p.locator('#board-stream').getAttribute('data-sig'))?.includes(':2:') ?? false, 4000, 50);
  const activeAfterOpenSingle = await p.evaluate(() => document.activeElement?.getAttribute('data-open-single'));
  assert.equal(activeAfterOpenSingle, 'helper', 'D30: repaint must preserve focus on data-open-single');

  // B) Focus data-copy-step-cmd, trigger Live Feed repaint via rev bump
  const copyCmdBtn = p.locator('#board-stream button[data-copy-step-cmd]').first();
  const expectedCmdKey = await copyCmdBtn.getAttribute('data-copy-step-cmd');
  await copyCmdBtn.focus();
  revValue = 3;
  await waitUntil(async () => (await p.locator('#board-stream').getAttribute('data-sig'))?.includes(':3:') ?? false, 4000, 50);
  const activeAfterCopyCmd = await p.evaluate(() => document.activeElement?.getAttribute('data-copy-step-cmd'));
  assert.equal(activeAfterCopyCmd, expectedCmdKey, 'D30: repaint must preserve focus on data-copy-step-cmd');

  // C) Focus the SECOND duplicate button[data-open-file="src/shared.mjs"] (index 1), trigger repaint -> must stay on index 1!
  const dupFileBtns = p.locator('#board-stream button[data-open-file="src/shared.mjs"]');
  assert.ok((await dupFileBtns.count()) >= 2, 'setup requires at least 2 duplicate data-open-file buttons');
  await dupFileBtns.nth(1).focus();
  revValue = 4;
  await waitUntil(async () => (await p.locator('#board-stream').getAttribute('data-sig'))?.includes(':4:') ?? false, 4000, 50);
  const activeDupIndex = await p.evaluate(() => {
    const all = [...document.querySelectorAll('#board-stream button[data-open-file="src/shared.mjs"]')];
    return all.indexOf(document.activeElement);
  });
  assert.equal(activeDupIndex, 1, 'D30: repaint must preserve exact nth index on duplicate data-open-file buttons');
});

// 36. D27 + D26b + D31: tokens.css zero undefined var(--border), i18n 100% zh-CN/en parity, SKILL.md retryFailedWorkers, accurate README wording
test('36. D27+D26b+D31: tokens.css has zero undefined var(--border), i18n has 100% key+placeholder parity, SKILL.md documents retryFailedWorkers, and READMEs have accurate wording', async () => {
  // 1) D27: zero undefined var(--border) in ui-src/tokens.css
  const tokensCss = fs.readFileSync(path.join(root, 'ui-src/tokens.css'), 'utf8');
  const undefinedBorderMatches = tokensCss.match(/var\(\s*--border\s*(?:,|\))/g) || [];
  assert.equal(
    undefinedBorderMatches.length,
    0,
    `D27: ui-src/tokens.css must contain zero undefined var(--border) references, found: ${undefinedBorderMatches.join(', ')}`,
  );

  // 2) 100% zh-CN / en key + {placeholder} parity in ui-src/i18n.js
  const { DICTIONARIES } = await import(pathToFileURL(path.join(root, 'ui-src/i18n.js')));
  const zhDict = DICTIONARIES['zh-CN'];
  const enDict = DICTIONARIES.en;
  assert.ok(zhDict && enDict, 'both zh-CN and en dictionaries must exist');
  const zhKeys = Object.keys(zhDict).sort();
  const enKeys = Object.keys(enDict).sort();
  const missingInEn = zhKeys.filter((k) => !Object.hasOwn(enDict, k));
  const missingInZh = enKeys.filter((k) => !Object.hasOwn(zhDict, k));
  assert.deepEqual(missingInEn, [], `Missing keys in en dictionary: ${missingInEn.join(', ')}`);
  assert.deepEqual(missingInZh, [], `Missing keys in zh-CN dictionary: ${missingInZh.join(', ')}`);

  const extractPlaceholders = (str) =>
    [...new Set((String(str).match(/\{[a-zA-Z0-9_]+\}/g) || []))].sort();
  for (const key of zhKeys) {
    assert.deepEqual(
      extractPlaceholders(zhDict[key]),
      extractPlaceholders(enDict[key]),
      `Placeholder mismatch for i18n key "${key}"`,
    );
  }

  // 3) D26b: skills/codex-swarm/SKILL.md documents both codex_worker_send and codex_swarm_run{retryFailedWorkers}
  const skillMd = fs.readFileSync(path.join(repoRoot, 'skills/codex-swarm/SKILL.md'), 'utf8');
  assert.match(skillMd, /codex_worker_send/, 'D26b: SKILL.md must document codex_worker_send');
  assert.match(
    skillMd,
    /codex_swarm_run[^`\n]*retryFailedWorkers/,
    'D26b: SKILL.md must document codex_swarm_run with retryFailedWorkers for startup failures',
  );

  // 4) D31: README.md and README.en.md accurately describe coordinator-side zero-polling (Sidecar conditional 2s scan) & Workers card interaction
  const readmeZh = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const readmeEn = fs.readFileSync(path.join(repoRoot, 'README.en.md'), 'utf8');

  assert.match(
    readmeZh,
    /协调器侧零轮询/,
    'D31: README.md must clarify coordinator-side zero-polling',
  );
  assert.match(
    readmeZh,
    /2s/,
    'D31: README.md must clarify Sidecar conditional 2s background scan',
  );
  assert.match(
    readmeZh,
    /标题栏展开多轮详情/,
    'D31: README.md Workers section must distinguish expanding card details vs opening Live Feed composer',
  );

  assert.match(
    readmeEn,
    /coordinator-side zero-polling/i,
    'D31: README.en.md must clarify coordinator-side zero-polling',
  );
  assert.match(
    readmeEn,
    /conditional 2s scan/i,
    'D31: README.en.md must clarify Sidecar conditional 2s scan',
  );
  assert.match(
    readmeEn,
    /card header to expand multi-turn details/i,
    'D31: README.en.md Workers section must distinguish expanding card details vs opening Live Feed composer',
  );
});
