import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isolateGitEnvironment } from './helpers/git-environment.mjs';
import { launchTestBrowser, openApp, openSidecarApp } from './helpers/browser-host.mjs';

isolateGitEnvironment();

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const root = path.resolve(process.env.SWARM_E2E_ROOT || repoRoot);
const uiDir = path.resolve(process.env.SWARM_E2E_UI_DIR || path.join(repoRoot, 'ui'));
const appHtmlPath = path.join(uiDir, 'app.html');
const cardHtmlPath = path.join(uiDir, 'approval-card.html');

const loadSrc = (name) => import(pathToFileURL(path.join(root, 'src', `${name}.mjs`)).href);
const loadUiSrc = (name) => import(pathToFileURL(path.join(root, 'ui-src', `${name}.js`)).href);
const loadHook = (name) => import(pathToFileURL(path.join(root, 'hooks', `${name}.mjs`)).href);
const loadSidecar = () =>
  import(pathToFileURL(path.join(root, 'sidecars', 'codex_swarm_board', 'main.mjs')).href);

const requireFromPlugin = createRequire(path.join(root, 'package.json'));
const { Client } = requireFromPlugin('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = requireFromPlugin('@modelcontextprotocol/sdk/inMemory.js');

const snapshot = (structuredContent) => ({ structuredContent });

let sharedBrowser = null;
async function getBrowser() {
  if (!sharedBrowser) {
    sharedBrowser = await launchTestBrowser();
  }
  return sharedBrowser;
}
after(async () => {
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
});

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  return dir;
}

const modelsCatalog = {
  allModels: [
    { slug: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { slug: 'gpt-5.3-codex-spark', displayName: 'GPT-5.3 Codex Spark', supportedEfforts: ['low', 'medium', 'high'] },
  ],
  groups: [
    {
      title: 'Codex',
      hidden: false,
      models: [
        { slug: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] },
        { slug: 'gpt-5.3-codex-spark', displayName: 'GPT-5.3 Codex Spark', supportedEfforts: ['low', 'medium', 'high'] },
      ],
    },
  ],
};

function makeFakeModelsCache(dir) {
  const cachePath = path.join(dir, 'models_cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      fetched_at: '2026-12-07T00:00:00.000Z',
      client_version: '0.42.0',
      models: [
        {
          slug: 'gpt-5.3-codex',
          display_name: 'GPT-5.3 Codex',
          default_reasoning_level: 'high',
          supported_reasoning_levels: [
            { effort: 'low' },
            { effort: 'medium' },
            { effort: 'high' },
          ],
          service_tiers: [{ id: 'priority', name: 'Priority' }],
        },
      ],
    }),
  );
  return cachePath;
}

function makeFakeCodexClient(eventsFactory) {
  return () => ({
    startThread() {
      return {
        async runStreamed(prompt, options = {}) {
          const events = eventsFactory(prompt, options);
          return {
            events: (async function* () {
              for await (const ev of events) {
                yield ev;
              }
            })(),
          };
        },
      };
    },
    resumeThread(threadId) {
      return {
        async runStreamed(prompt, options = {}) {
          const events = eventsFactory(prompt, { ...options, resumedThreadId: threadId });
          return {
            events: (async function* () {
              for await (const ev of events) {
                yield ev;
              }
            })(),
          };
        },
      };
    },
  });
}

async function createInMemoryMcp(t, opts = {}) {
  const dir = makeTempDir(t, 'codex-swarm-v271-mcp-');
  const dataDir = path.join(dir, 'data');
  const cachePath = makeFakeModelsCache(dir);
  const { createCodexSwarmServer } = await loadSrc('server');
  const bundle = createCodexSwarmServer({
    dataDir,
    pluginRoot: repoRoot,
    modelsCachePath: cachePath,
    disableScheduler: true,
    ...opts,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v271-test-client', version: '2.7.1' });
  await bundle.server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await bundle.runner.shutdownAll().catch(() => {});
    await client.close().catch(() => {});
    await bundle.server.close().catch(() => {});
    await clientTransport.close().catch(() => {});
    await serverTransport.close().catch(() => {});
  });
  return { dir, dataDir, bundle, client };
}

function parseColorRgba(str) {
  if (!str || str === 'transparent') return [0, 0, 0, 0];
  const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
  const hex = str.trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  return [0, 0, 0, 0];
}

function contrastRatioRgb(rgb1, rgb2) {
  const relLum = ([r, g, b]) => {
    const lin = (v) => {
      const s = Math.max(0, Math.min(255, v)) / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const l1 = relLum(rgb1);
  const l2 = relLum(rgb2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// ============================================================================
// 1. Backend B1: ENOSPC mid-turn & terminal write failure
// ============================================================================
test('v2.7.1 Backend B1: ENOSPC during mid-turn flush & terminal persist yields 0 uncaught/unhandled and settles waitForPlan', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-v271-b1-');
  const dataDir = path.join(dir, 'data');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const cachePath = makeFakeModelsCache(dir);

  const { CodexSwarmStore } = await loadSrc('store');
  const { CodexSwarmRunner } = await loadSrc('codex-runner');
  const store = new CodexSwarmStore(dataDir);

  let injectEnospc = false;
  const origWriteFileSync = fs.writeFileSync;
  const workerPrefix = path.normalize(path.join(dataDir, 'workers')).toLowerCase();

  const uncaught = [];
  const unhandled = [];
  const onUncaught = (err) => uncaught.push(err);
  const onUnhandled = (err) => unhandled.push(err);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);

  const runner = new CodexSwarmRunner({
    store,
    modelsCachePath: cachePath,
    createCodexClient: makeFakeCodexClient(async function* () {
      yield { type: 'thread.started', thread_id: '00000000-2710-4000-8000-0000000000b1' };
      yield { type: 'turn.started' };
      injectEnospc = true;
      yield {
        type: 'item.completed',
        item: { id: 'cmd-1', type: 'command_execution', command: 'echo hi', exit_code: 0, aggregated_output: 'hi\n' },
      };
      await new Promise((r) => setTimeout(r, 60));
      yield {
        type: 'item.completed',
        item: { id: 'msg-1', type: 'agent_message', text: 'Completed despite ENOSPC' },
      };
      yield { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 } };
    }),
  });

  t.after(async () => {
    fs.writeFileSync = origWriteFileSync;
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
    await runner.shutdownAll().catch(() => {});
  });

  const plan = store.createPlan({
    conversationId: 'conv-b1',
    swarmTitle: 'B1 ENOSPC Test',
    goal: 'Survive disk full',
    cwd: workDir,
    approvalMode: 'auto',
    workers: [
      {
        name: 'worker-b1',
        role: 'author',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'high',
        workspace: 'inherit',
        task: 'Do work',
      },
    ],
  });

  fs.writeFileSync = function patchedWrite(filePath, ...rest) {
    if (injectEnospc && typeof filePath === 'string') {
      const norm = path.normalize(filePath).toLowerCase();
      if (norm.startsWith(workerPrefix)) {
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
    }
    return origWriteFileSync.call(this, filePath, ...rest);
  };

  await runner.startPlan(plan.id);
  const waited = await runner.waitForPlan(plan.id, { timeoutSec: 5 });
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(waited.settled, true, 'waitForPlan must settle cleanly even when terminal persist throws ENOSPC');
  assert.equal(uncaught.length, 0, `expected 0 uncaughtException, got: ${uncaught.map((e) => e.message)}`);
  assert.equal(unhandled.length, 0, `expected 0 unhandledRejection, got: ${unhandled.map((e) => e.message)}`);
});

// ============================================================================
// 2. Backend B2 & B3: atomic cancel-vs-launch + remote stop preservation
// ============================================================================
test('v2.7.1 Backend B2 & B3: atomic cancel-vs-launch blocks launch & remote stop survives workspace prep and concurrent flush', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-v271-b2b3-');
  const dataDir = path.join(dir, 'data');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const cachePath = makeFakeModelsCache(dir);

  const { CodexSwarmStore } = await loadSrc('store');
  const { CodexSwarmRunner } = await loadSrc('codex-runner');
  const store = new CodexSwarmStore(dataDir);

  // --- B2: atomic cancel-vs-launch race ---
  let sdkStartsB2 = 0;
  const runnerB2 = new CodexSwarmRunner({
    store,
    modelsCachePath: cachePath,
    createCodexClient: makeFakeCodexClient(async function* () {
      sdkStartsB2 += 1;
      yield { type: 'turn.completed' };
    }),
  });
  t.after(async () => { await runnerB2.shutdownAll().catch(() => {}); });

  const planB2 = store.createPlan({
    conversationId: 'conv-b2',
    swarmTitle: 'B2 Race',
    goal: 'Cancel vs launch',
    cwd: workDir,
    approvalMode: 'auto',
    workers: [
      { name: 'w-b2', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' },
    ],
  });
  assert.equal(planB2.status, 'approved');

  // Cancel atomically via transitionPlanStatus before startPlan enters its plan lock
  store.transitionPlanStatus(planB2.id, ['awaiting_approval', 'approved'], (p) => ({
    ...p,
    status: 'cancelled',
    approvalNote: 'User cancelled right before launch',
  }));
  await assert.rejects(
    async () => await runnerB2.startPlan(planB2.id),
    /cancelled|cancel/i,
    'cancelled plan must NOT launch',
  );
  assert.equal(store.getPlan(planB2.id).status, 'cancelled');
  assert.equal(sdkStartsB2, 0, 'SDK must never be invoked for a cancelled plan');

  // --- B3a: remote stop recorded before launch/workspace ready ---
  let sdkStartsB3a = 0;
  const runnerB3a = new CodexSwarmRunner({
    store,
    modelsCachePath: cachePath,
    createCodexClient: makeFakeCodexClient(async function* () {
      sdkStartsB3a += 1;
      yield { type: 'turn.completed' };
    }),
  });
  t.after(async () => { await runnerB3a.shutdownAll().catch(() => {}); });

  const planB3a = store.createPlan({
    conversationId: 'conv-b3a',
    swarmTitle: 'B3 Pre-Stop',
    goal: 'Pre-stop preserved',
    cwd: workDir,
    approvalMode: 'auto',
    workers: [
      { name: 'w-pre', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' },
    ],
  });
  // Pre-record remote stop signal while pending (before startPlan claims lease / prepares workspace)
  store.upsertWorkerState(planB3a.id, 'w-pre', {
    status: 'pending',
    stopRequestedAt: new Date().toISOString(),
    stopRequestedBy: 'remote-ui',
  });
  await runnerB3a.startPlan(planB3a.id);
  const waitB3a = await runnerB3a.waitForPlan(planB3a.id, { timeoutSec: 5 });
  assert.equal(waitB3a.settled, true);
  assert.equal(sdkStartsB3a, 0, 'pre-stopped worker must abort before Codex SDK launch');
  const stB3a = store.getWorkerState(planB3a.id, 'w-pre');
  assert.equal(stB3a.status, 'cancelled', `expected cancelled after pre-stop, got ${stB3a.status}`);

  // --- B3b: remote stop preserved during concurrent progress flush ---
  let abortObserved = false;
  let releaseWorkerTurn;
  const workerStarted = new Promise((resolve) => {
    releaseWorkerTurn = resolve;
  });

  const runnerB3b = new CodexSwarmRunner({
    store,
    modelsCachePath: cachePath,
    createCodexClient: makeFakeCodexClient(async function* (_prompt, opts) {
      if (opts?.signal) {
        if (opts.signal.aborted) abortObserved = true;
        else opts.signal.addEventListener('abort', () => { abortObserved = true; }, { once: true });
      }
      yield { type: 'thread.started', thread_id: '00000000-2710-4000-8000-0000000000b3' };
      yield { type: 'turn.started' };
      releaseWorkerTurn();
      for (let i = 0; i < 40; i++) {
        if (opts?.signal?.aborted) {
          abortObserved = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        yield {
          type: 'item.updated',
          item: { id: 'todo-1', type: 'todo_list', items: [{ text: `Step ${i}`, completed: false }] },
        };
        await new Promise((r) => setTimeout(r, 40));
      }
      yield { type: 'turn.completed' };
    }),
  });
  t.after(async () => { await runnerB3b.shutdownAll().catch(() => {}); });

  const planB3b = store.createPlan({
    conversationId: 'conv-b3b',
    swarmTitle: 'B3 Concurrent Flush',
    goal: 'Preserve stop across flush',
    cwd: workDir,
    approvalMode: 'auto',
    workers: [
      { name: 'w-live', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'Long stream' },
    ],
  });

  await runnerB3b.startPlan(planB3b.id);
  await workerStarted;

  // Inject remote stop directly into store (simulating another process / Sidecar stop) while progress flushes run
  const currentSt = store.getWorkerState(planB3b.id, 'w-live');
  const stopTs = new Date().toISOString();
  store.updateWorkerState(planB3b.id, 'w-live', (prev) => ({
    ...(prev || {}),
    status: 'stopping',
    stopRequestedAt: stopTs,
    stopRequestedBy: 'sidecar-remote',
    stopRequestedRunId: prev?.runId || currentSt?.runId || null,
  }));

  // Concurrent progress flush write must preserve stopRequestedAt & stopping
  const afterConcurrentWrite = store.updateWorkerState(planB3b.id, 'w-live', (prev) => ({
    ...(prev || {}),
    status: 'running',
    currentActivity: 'Concurrent flush write',
  }));
  assert.equal(afterConcurrentWrite.status, 'stopping', 'concurrent progress flush must NOT overwrite stopping status');
  assert.equal(afterConcurrentWrite.stopRequestedAt, stopTs, 'concurrent progress flush must preserve stopRequestedAt');

  const waitB3b = await runnerB3b.waitForPlan(planB3b.id, { timeoutSec: 6 });
  assert.equal(waitB3b.settled, true);
  assert.equal(abortObserved, true, 'runner must observe remote stop signal and abort the active stream');
  const finalB3b = store.getWorkerState(planB3b.id, 'w-live');
  assert.equal(finalB3b.status, 'cancelled');
});

// ============================================================================
// 3. Backend B4, B5, B6, B7: Fail-closed, PID locks, PLAN_REVISION_CONFLICT, Shared DataDir
// ============================================================================
test('v2.7.1 Backend B4/B5/B6/B7: fail-closed JSON/EIO, pid-aware locks, expectedUpdatedAt conflict & shared dataDir identity', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-v271-b4567-');
  const dataDir = path.join(dir, 'data');

  const storeMod = await loadSrc('store');
  const { CodexSwarmStore, withFileLock } = storeMod;
  const { CodexResourceReclaimer } = await loadSrc('reclaimer');
  const store = new CodexSwarmStore(dataDir);

  // --- B7: Exact identity between src/store.mjs and sidecars/codex_swarm_board/main.mjs ---
  const sidecarMod = await loadSidecar();
  assert.equal(
    storeMod.resolveSharedPluginDataDir,
    sidecarMod.resolveSharedPluginDataDir,
    'src/store.mjs and sidecars/codex_swarm_board/main.mjs must re-export the exact same resolveSharedPluginDataDir function',
  );
  // Precedence + whitespace trimming + ANTIGRAVITY_EXECUTABLE_DATA_DIR mapping
  const execSidecarPath = path.join(dir, 'app', 'sidecar_data', 'codex-swarm', 'codex_swarm_board');
  assert.equal(
    path.normalize(storeMod.resolveSharedPluginDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: `  ${execSidecarPath}  ` })),
    path.normalize(path.join(dir, 'app', 'plugin_data', 'codex-swarm')),
  );
  const execPlainPath = path.join(dir, 'custom-root');
  assert.equal(
    path.normalize(storeMod.resolveSharedPluginDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: `  ${execPlainPath} ` })),
    path.normalize(path.join(execPlainPath, 'plugin_data', 'codex-swarm')),
  );
  assert.equal(
    path.normalize(storeMod.resolveSharedPluginDataDir({ CODEX_SWARM_DATA_DIR: '   ', PLUGIN_DATA: ` ${path.join(dir, 'pd')} ` })),
    path.normalize(path.join(dir, 'pd')),
  );
  assert.equal(
    path.normalize(storeMod.resolveSharedPluginDataDir({ CODEX_SWARM_DATA_DIR: path.join(dir, 'cs') }, ` ${path.join(dir, 'exp')} `)),
    path.normalize(path.join(dir, 'exp')),
  );

  // --- B5: PID-aware locks (live PID never stolen; dead PID promptly reclaimed) ---
  const liveLock = path.join(dir, 'locks', 'live.lock');
  fs.mkdirSync(path.dirname(liveLock), { recursive: true });
  fs.writeFileSync(
    liveLock,
    JSON.stringify({
      pid: process.pid,
      token: 'foreign-live-owner',
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
    }) + '\n',
  );
  assert.throws(
    () => withFileLock(liveLock, () => 'stolen', { timeoutMs: 120, staleMs: 50 }),
    /lock|timeout|timed out/i,
    'live PID lock must NEVER be stolen even when staleMs is small',
  );
  // Spawn & finish a real child process to obtain a guaranteed-dead PID
  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const deadPid = deadChild.pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 0);
  const deadLock = path.join(dir, 'locks', 'dead.lock');
  fs.writeFileSync(
    deadLock,
    JSON.stringify({
      pid: deadPid,
      token: 'dead-owner',
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
    }) + '\n',
  );
  const acquiredDead = withFileLock(deadLock, () => 'reclaimed-ok', { timeoutMs: 500, staleMs: 60_000 });
  assert.equal(acquiredDead, 'reclaimed-ok', 'dead PID lock must be reclaimed promptly without waiting for staleMs');

  // --- B4: Fail-closed on corrupt JSON & EIO (settings, plan, worker, index) ---
  const plan = store.createPlan({
    conversationId: 'conv-b4',
    swarmTitle: 'B4 Plan',
    goal: 'Keep threadId safe',
    cwd: dir,
    approvalMode: 'confirm',
    workers: [{ name: 'w1', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'T' }],
  });
  store.upsertWorkerState(plan.id, 'w1', {
    status: 'completed',
    threadId: '00000000-2710-4000-8000-0000000000b4',
  });

  // Corrupt settings.json -> getSettings throws AND reclaimer fails closed with 0 deletions
  fs.writeFileSync(store.settingsPath, '{corrupt json', 'utf8');
  assert.throws(() => store.getSettings(), /corrupt|json|settings/i);
  const reclaimer = new CodexResourceReclaimer({
    store,
    deleteSessionFn: () => ({ ok: true }),
    nowFn: () => Date.now() + 30 * 86400 * 1000,
  });
  const reclaimRes = await reclaimer.reclaim({ mode: 'periodic' });
  assert.equal(reclaimRes.reason, 'settings_read_failed');
  assert.equal(reclaimRes.summary.reclaimedPlans, 0);
  assert.equal(store.getWorkerState(plan.id, 'w1').threadId, '00000000-2710-4000-8000-0000000000b4', 'corrupt settings must NEVER wipe threadId');
  // Restore valid settings
  fs.rmSync(store.settingsPath, { force: true });

  // Corrupt plan JSON -> getPlan throws
  const planFile = store.planPath(plan.id);
  const validPlanRaw = fs.readFileSync(planFile, 'utf8');
  fs.writeFileSync(planFile, '{bad-plan', 'utf8');
  assert.throws(() => store.getPlan(plan.id), /corrupt|json|plan/i);
  fs.writeFileSync(planFile, validPlanRaw, 'utf8');

  // Corrupt worker JSON -> getWorkerState throws & updateWorkerState refuses to overwrite/wipe threadId
  const workerFile = store.workerStatePath(plan.id, 'w1');
  const validWorkerRaw = fs.readFileSync(workerFile, 'utf8');
  fs.writeFileSync(workerFile, '{bad-worker', 'utf8');
  assert.throws(() => store.getWorkerState(plan.id, 'w1'), /corrupt|json|worker/i);
  assert.throws(() => store.upsertWorkerState(plan.id, 'w1', { status: 'running' }), /corrupt|json|worker/i);
  fs.writeFileSync(workerFile, validWorkerRaw, 'utf8');
  assert.equal(store.getWorkerState(plan.id, 'w1').threadId, '00000000-2710-4000-8000-0000000000b4');

  // Corrupt conversation-index.json -> getConversationIndex throws
  fs.writeFileSync(store.conversationIndexPath, '{bad-index', 'utf8');
  assert.throws(() => store.getConversationIndex(), /corrupt|json|index/i);
  fs.rmSync(store.conversationIndexPath, { force: true });

  // Simulated EIO on settings read -> fails closed
  const origReadFileSync = fs.readFileSync;
  try {
    store.saveSettings({ autoReclaimEnabled: false });
    fs.readFileSync = function patchedRead(p, ...rest) {
      if (typeof p === 'string' && path.normalize(p) === path.normalize(store.settingsPath)) {
        const e = new Error('EIO: i/o error');
        e.code = 'EIO';
        throw e;
      }
      return origReadFileSync.call(this, p, ...rest);
    };
    assert.throws(() => store.getSettings(), /EIO|i\/o|settings/i);
  } finally {
    fs.readFileSync = origReadFileSync;
  }

  // --- B6: codex_plan_update expectedUpdatedAt mismatch -> PLAN_REVISION_CONFLICT ---
  const mcp = await createInMemoryMcp(t);
  const created = await mcp.client.callTool({
    name: 'codex_plan_create',
    arguments: {
      conversationId: 'conv-b6',
      swarmTitle: 'B6 Conflict',
      goal: 'Optimistic lock check',
      cwd: mcp.dir,
      workers: [{ name: 'dev', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'V1' }],
    },
  });
  assert.equal(created.isError, undefined);
  const p6 = created.structuredContent.plan;

  const conflictRes = await mcp.client.callTool({
    name: 'codex_plan_update',
    arguments: {
      planId: p6.id,
      expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      workers: [{ name: 'dev', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'Stale write' }],
    },
  });
  assert.equal(conflictRes.isError, true, 'mismatched expectedUpdatedAt must fail with isError: true');
  assert.equal(conflictRes.structuredContent?.errorCode, 'PLAN_REVISION_CONFLICT');
  assert.equal(conflictRes.structuredContent?.currentUpdatedAt, p6.updatedAt);

  const okUpdate = await mcp.client.callTool({
    name: 'codex_plan_update',
    arguments: {
      planId: p6.id,
      expectedUpdatedAt: p6.updatedAt,
      workers: [{ name: 'dev', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'V2' }],
    },
  });
  assert.ok(!okUpdate.isError, 'matching expectedUpdatedAt must succeed');
  assert.equal(okUpdate.structuredContent.plan.workers[0].task, 'V2');
});

// ============================================================================
// 4. Backend B8 + Reclaimer P2 + B9 sync-plugin + Models/Hooks/UTF-8/Surrogates P2
// ============================================================================
test('v2.7.1 Backend B8/Reclaimer P2/B9 sync-plugin/P2 models, hooks >100KB, 180KiB CJK & surrogate safety', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-v271-b89p2-');
  const dataDir = path.join(dir, 'data');

  const { CodexSwarmStore, isWorkerStateResumable } = await loadSrc('store');
  const { CodexResourceReclaimer, deleteCodexSessionByUuid } = await loadSrc('reclaimer');
  const { loadCodexCatalog } = await loadSrc('models');
  const { truncateMiddleOutput, trimEventsToByteBudget } = await loadSrc('codex-runner');
  const { syncApprovalFromHookPayload } = await loadHook('sync-approval');

  const store = new CodexSwarmStore(dataDir);
  store.saveSettings({ autoReclaimEnabled: true, reclaimTtlHours: 24 });

  // --- B8.1: In-lock TTL recompute spares freshly updated draft ---
  const baseNow = Date.parse('2026-12-01T00:00:00.000Z');
  let clockMs = baseNow;
  const freshDraft = store.createPlan({
    conversationId: 'conv-b8',
    swarmTitle: 'Freshly Saved Draft',
    goal: 'Should survive in-lock re-read',
    cwd: dir,
    approvalMode: 'confirm',
    workers: [{ name: 'w', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'T' }],
  });
  // Make the draft look stale initially (2 days old)
  const oldIso = new Date(baseNow).toISOString();
  const stalePlanJson = JSON.parse(fs.readFileSync(store.planPath(freshDraft.id), 'utf8'));
  stalePlanJson.createdAt = oldIso;
  stalePlanJson.updatedAt = oldIso;
  fs.writeFileSync(store.planPath(freshDraft.id), JSON.stringify(stalePlanJson, null, 2));

  // Advance clock +3 days, and intercept withPlanLock for this draft so right as the lock is entered,
  // a concurrent edit updates updatedAt to clockMs (simulating fresh save before lock)
  clockMs = baseNow + 3 * 86400 * 1000;
  const origWithPlanLock = store.withPlanLock.bind(store);
  let bumpedFreshDraft = false;
  store.withPlanLock = (planId, fn, opts) => {
    if (planId === freshDraft.id && !bumpedFreshDraft) {
      bumpedFreshDraft = true;
      const p = JSON.parse(fs.readFileSync(store.planPath(planId), 'utf8'));
      p.updatedAt = new Date(clockMs - 10_000).toISOString();
      fs.writeFileSync(store.planPath(planId), JSON.stringify(p, null, 2));
    }
    return origWithPlanLock(planId, fn, opts);
  };

  // --- B8.2: 0-worker abandoned launched plan converges ---
  const zeroWorkerPlan = store.createPlan({
    conversationId: 'conv-b8-zero',
    swarmTitle: 'Abandoned Zero Worker',
    goal: 'Zero worker convergence',
    cwd: dir,
    approvalMode: 'auto',
    workers: [{ name: 'ghost', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'Never wrote state' }],
  });
  const zwJson = JSON.parse(fs.readFileSync(store.planPath(zeroWorkerPlan.id), 'utf8'));
  zwJson.status = 'launched';
  zwJson.createdAt = oldIso;
  zwJson.updatedAt = oldIso;
  zwJson.approvedAt = oldIso;
  zwJson.launchedAt = oldIso;
  fs.writeFileSync(store.planPath(zeroWorkerPlan.id), JSON.stringify(zwJson, null, 2));

  const reclaimer = new CodexResourceReclaimer({
    store,
    deleteSessionFn: () => ({ ok: true }),
    nowFn: () => clockMs,
  });
  const recSummary = (await reclaimer.reclaim({ mode: 'periodic' })).summary;
  store.withPlanLock = origWithPlanLock;

  assert.ok(store.getPlan(freshDraft.id), 'in-lock TTL recompute must spare freshly updated draft');
  assert.equal(store.getPlan(zeroWorkerPlan.id), null, '0-worker abandoned launched plan past TTL must converge and be reclaimed');
  assert.equal(recSummary.reclaimedPlans, 1);

  // --- B8.3: Failed dir delete does NOT increment reclaimedPlans ---
  const failDelPlan = store.createPlan({
    conversationId: 'conv-b8-eio',
    swarmTitle: 'EIO Dir Delete',
    goal: 'Failed rmSync must not count as reclaimed',
    cwd: dir,
    approvalMode: 'auto',
    workers: [{ name: 'w-eio', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'T' }],
  });
  store.upsertWorkerState(failDelPlan.id, 'w-eio', { status: 'completed', updatedAt: oldIso });
  const fdJson = JSON.parse(fs.readFileSync(store.planPath(failDelPlan.id), 'utf8'));
  fdJson.status = 'launched';
  fdJson.createdAt = oldIso;
  fdJson.updatedAt = oldIso;
  fdJson.approvedAt = oldIso;
  fdJson.launchedAt = oldIso;
  fs.writeFileSync(store.planPath(failDelPlan.id), JSON.stringify(fdJson, null, 2));

  const targetWorkersDir = path.normalize(path.join(store.workersDir, failDelPlan.id)).toLowerCase();
  const origRmSync = fs.rmSync;
  let eioSummary;
  try {
    fs.rmSync = function patchedRm(p, ...rest) {
      if (typeof p === 'string' && path.normalize(p).toLowerCase() === targetWorkersDir) {
        const err = new Error('EIO: cannot delete worker dir');
        err.code = 'EIO';
        throw err;
      }
      return origRmSync.call(this, p, ...rest);
    };
    eioSummary = (await reclaimer.reclaim({ mode: 'manual', forceAllFinished: true })).summary;
  } finally {
    fs.rmSync = origRmSync;
  }
  assert.equal(eioSummary.reclaimedPlans, 0, 'failed worker dir delete must NOT increment reclaimedPlans');
  assert.ok(eioSummary.errors.length > 0, 'failed delete must record error in summary.errors');

  // --- Reclaimer P2: missing worktreePath sets resumable: false ---
  assert.equal(
    isWorkerStateResumable(
      { workspace: 'share' },
      { status: 'completed', threadId: '00000000-2710-4000-8000-000000000001', worktreePath: path.join(dir, 'nonexistent-wt') },
      dir,
    ),
    false,
    'share worker with missing worktreePath must report resumable: false',
  );

  // --- Reclaimer P2: deleteCodexSessionByUuid does NOT treat generic failure as deleted ---
  const fakeBadCodex = path.join(dir, process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(fakeBadCodex, '@echo off\r\necho Error: failed to delete session 1>&2\r\nexit /b 1\r\n');
  } else {
    fs.writeFileSync(fakeBadCodex, '#!/bin/sh\necho "Error: failed to delete session" >&2\nexit 1\n', { mode: 0o755 });
  }
  // Invoke node directly as codexBinary with a tiny script (portable, avoids .cmd shell quirk on Windows)
  const fakeScriptDir = path.join(dir, 'fake-del');
  fs.mkdirSync(fakeScriptDir, { recursive: true });
  fs.writeFileSync(
    path.join(fakeScriptDir, 'delete'),
    "console.error('Error: failed to delete session'); process.exit(1);",
  );
  const origCwd = process.cwd();
  let delCheck;
  try {
    process.chdir(fakeScriptDir);
    delCheck = deleteCodexSessionByUuid('00000000-2710-4000-8000-000000000099', { codexBinary: process.execPath });
  } finally {
    process.chdir(origCwd);
  }
  assert.equal(delCheck.ok, false, 'generic "Error: failed to delete session" must NOT be treated as deleted');
  assert.equal(delCheck.alreadyGone, false);

  // --- B9: scripts/sync-plugin.mjs hardening ---
  const syncScript = path.join(repoRoot, 'scripts', 'sync-plugin.mjs');
  const badArgRes = spawnSync(process.execPath, [syncScript, '--nonexistent-flag'], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(badArgRes.status, 0, 'unknown CLI arg must exit non-zero');
  assert.match(`${badArgRes.stdout}\n${badArgRes.stderr}`, /Usage:|Unknown/i);

  const srcFixture = path.join(dir, 'sync-src');
  const dstFixture = path.join(dir, 'sync-dst');
  const buildMinimalPluginSource = (base) => {
    for (const d of ['src', 'hooks', 'rules', 'skills', 'sidecars', 'ui-src', 'ui']) {
      fs.mkdirSync(path.join(base, d), { recursive: true });
    }
    fs.writeFileSync(path.join(base, 'package.json'), '{"name":"mini","version":"2.7.1"}\n');
    fs.writeFileSync(path.join(base, 'package-lock.json'), '{"name":"mini","lockfileVersion":3}\n');
    fs.writeFileSync(path.join(base, 'plugin.json'), '{"name":"mini","version":"2.7.1"}\n');
    fs.writeFileSync(path.join(base, 'hooks.json'), '{}\n');
    fs.writeFileSync(path.join(base, 'README.md'), '# mini\n');
    fs.writeFileSync(path.join(base, 'README.en.md'), '# mini\n');
    fs.writeFileSync(path.join(base, 'src', 'keep.mjs'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(base, 'src', 'obsolete.mjs'), 'export const old = 1;\n');
    fs.writeFileSync(path.join(base, 'hooks', 'h.mjs'), 'export const h = 1;\n');
    fs.writeFileSync(path.join(base, 'rules', 'r.md'), '# r\n');
    fs.writeFileSync(path.join(base, 'skills', 's.md'), '# s\n');
    fs.writeFileSync(path.join(base, 'sidecars', 'm.mjs'), 'export const m = 1;\n');
    fs.writeFileSync(path.join(base, 'ui-src', 'u.js'), 'export const u = 1;\n');
    fs.writeFileSync(path.join(base, 'ui', 'app.html'), '<html></html>\n');
  };
  buildMinimalPluginSource(srcFixture);

  // Reject nested target inside source
  const nestedRes = spawnSync(
    process.execPath,
    [syncScript, '--source', srcFixture, '--target', path.join(srcFixture, 'nested-target')],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(nestedRes.status, 0, 'nested target inside source must be rejected');

  // Clean sync #1 + preserve node_modules + NEVER create sibling staging dir inside target's parent (watched plugins/ dir)
  fs.mkdirSync(path.join(dstFixture, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dstFixture, 'node_modules', 'dep', 'sentinel.txt'), 'DO-NOT-TOUCH');
  const parentEntriesBefore = new Set(fs.readdirSync(path.dirname(dstFixture)));
  const sync1 = spawnSync(
    process.execPath,
    [syncScript, '--source', srcFixture, '--target', dstFixture, '--json'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(sync1.status, 0, `clean sync #1 failed: ${sync1.stderr}\n${sync1.stdout}`);
  const parentEntriesAfter = fs.readdirSync(path.dirname(dstFixture));
  const leakedStageDirs = parentEntriesAfter.filter(
    (name) => !parentEntriesBefore.has(name) && /sync-stage/i.test(name),
  );
  assert.deepEqual(leakedStageDirs, [], 'sync-plugin must never stage inside target parent directory');
  assert.ok(fs.existsSync(path.join(dstFixture, '.codex-swarm-manifest.json')));
  assert.ok(fs.existsSync(path.join(dstFixture, 'src', 'obsolete.mjs')));
  assert.equal(fs.readFileSync(path.join(dstFixture, 'node_modules', 'dep', 'sentinel.txt'), 'utf8'), 'DO-NOT-TOUCH');

  // Syntax error in source -> staging fails BEFORE touching targetDir
  fs.writeFileSync(path.join(srcFixture, 'src', 'keep.mjs'), 'export const broken = (((\n');
  const badSync = spawnSync(
    process.execPath,
    [syncScript, '--source', srcFixture, '--target', dstFixture],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(badSync.status, 0, 'syntax error in staged .mjs must fail sync');
  assert.equal(
    fs.readFileSync(path.join(dstFixture, 'src', 'keep.mjs'), 'utf8'),
    'export const ok = 1;\n',
    'targetDir must remain completely untouched when staging syntax check fails',
  );

  // Fix source + remove obsolete.mjs -> sync #2 cleans obsolete file & preserves node_modules
  fs.writeFileSync(path.join(srcFixture, 'src', 'keep.mjs'), 'export const ok = 2;\n');
  fs.rmSync(path.join(srcFixture, 'src', 'obsolete.mjs'));
  const sync2 = spawnSync(
    process.execPath,
    [syncScript, '--source', srcFixture, '--target', dstFixture, '--json'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(sync2.status, 0, `clean sync #2 failed: ${sync2.stderr}\n${sync2.stdout}`);
  assert.equal(fs.readFileSync(path.join(dstFixture, 'src', 'keep.mjs'), 'utf8'), 'export const ok = 2;\n');
  assert.equal(fs.existsSync(path.join(dstFixture, 'src', 'obsolete.mjs')), false, 'manifest must prune removed obsolete file');
  assert.equal(fs.readFileSync(path.join(dstFixture, 'node_modules', 'dep', 'sentinel.txt'), 'utf8'), 'DO-NOT-TOUCH');

  // --- P2: models.mjs ignores null / non-object entries ---
  const badModelsPath = path.join(dir, 'models_with_nulls.json');
  fs.writeFileSync(
    badModelsPath,
    JSON.stringify({
      models: [
        null,
        'garbage',
        { slug: '' },
        {
          slug: 'gpt-5.3-codex',
          display_name: 'GPT-5.3 Codex',
          default_reasoning_level: 'high',
          supported_reasoning_levels: [null, { effort: 'high' }, 123],
          service_tiers: [null, { id: 'priority', name: 'Priority' }],
        },
      ],
    }),
  );
  const catalog = loadCodexCatalog({ cachePath: badModelsPath });
  assert.equal(catalog.ok, true);
  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].slug, 'gpt-5.3-codex');
  assert.deepEqual(catalog.models[0].supportedEfforts, ['high']);

  // --- P2: hooks/sync-approval.mjs finds cancellation buried past >100KB transcript ---
  const hookDataDir = path.join(dir, 'hook-data');
  const hookStore = new CodexSwarmStore(hookDataDir);
  const hookPlan = hookStore.createPlan({
    conversationId: 'conv-hook-big',
    swarmTitle: 'Big Transcript Hook',
    goal: 'Find cancel >100KB back',
    cwd: dir,
    approvalMode: 'confirm',
    workers: [{ name: 'w', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'T' }],
  });
  const transcriptPath = path.join(dir, 'big-transcript.jsonl');
  const lines = [
    JSON.stringify({
      role: 'tool',
      tool_call_id: 'call-approval-1',
      step_index: 5,
      content: `Plan ${hookPlan.id}\nA1: 取消本次创建\nCompleted At: 2026-12-07T02:00:00.000Z`,
    }),
  ];
  // Append >140KB of unrelated noise entries after the cancellation
  const padChunk = 'X'.repeat(4000);
  for (let i = 0; i < 40; i++) {
    lines.push(JSON.stringify({ role: 'assistant', step_index: 10 + i, content: padChunk }));
  }
  fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');
  assert.ok(fs.statSync(transcriptPath).size > 140_000, 'transcript must exceed 100KB');
  const hookRes = syncApprovalFromHookPayload(
    {
      conversationId: 'conv-hook-big',
      transcriptPath,
      hookEventName: 'PostToolUse',
    },
    { dataDir: hookDataDir },
  );
  assert.equal(hookRes.changed, true);
  assert.equal(hookRes.decision, 'cancel');
  assert.equal(hookStore.getPlan(hookPlan.id).status, 'cancelled');

  // --- P2: 180 KiB UTF-8 CJK archive budget enforced ---
  const cjkBlock = '中文测试字符预算控制'.repeat(48); // 480 CJK chars = 1440 UTF-8 bytes each
  const manyCjkEvents = Array.from({ length: 160 }, (_, idx) => ({
    ts: '2026-12-07T01:00:00.000Z',
    type: 'item.completed',
    itemType: 'agent_message',
    itemId: `cjk-${idx}`,
    fullText: cjkBlock,
    output: cjkBlock,
  }));
  const trimmedEvents = trimEventsToByteBudget(manyCjkEvents);
  const payloadBytes = trimmedEvents.reduce(
    (sum, ev) => sum + Buffer.byteLength(ev.output || '', 'utf8') + Buffer.byteLength(ev.fullText || '', 'utf8'),
    0,
  );
  assert.ok(
    payloadBytes <= 180 * 1024,
    `UTF-8 payload bytes must stay <= 184320, got ${payloadBytes}`,
  );
  for (const ev of trimmedEvents) {
    if (ev.fullText) assert.equal(ev.fullText.isWellFormed(), true, 'trimmed CJK fullText must stay well-formed UTF-16');
    if (ev.output) assert.equal(ev.output.isWellFormed(), true, 'trimmed CJK output must stay well-formed UTF-16');
  }

  // --- P2: Emoji surrogate truncateMiddleOutput passes isWellFormed() ---
  for (const sample of [
    'HEAD-' + '🚀'.repeat(6000) + '-TAIL',
    'HEAD--' + '🚀'.repeat(6000) + '-TAIL',
  ]) {
    const res = truncateMiddleOutput(sample, 1024);
    assert.equal(res.outputTruncated, true);
    assert.equal(res.output.isWellFormed(), true, 'truncateMiddleOutput must never split surrogate pairs');
  }
});

// ============================================================================
// 5. UX A + UX C (Approval Card) + U3 (Real Chrome)
// ============================================================================
test('v2.7.1 UX A/C & U3: SKILL/plan link parity, ui/open-link capability gating, wake retry, workspace/perm badges & dirty/stale poll safety', async (t) => {
  // --- UX A: SKILL.md & codex_plan_create / codex_swarm_run link parity ---
  const skillMd = fs.readFileSync(path.join(repoRoot, 'skills', 'codex-swarm', 'SKILL.md'), 'utf8');
  assert.ok(skillMd.includes('[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)'));
  assert.equal(skillMd.includes('auto_open=false'), false, 'SKILL.md must have ZERO ?auto_open=false');

  const mcp = await createInMemoryMcp(t, {
    createCodexClient: makeFakeCodexClient(async function* () {
      yield { type: 'thread.started', thread_id: '00000000-2710-4000-8000-0000000000a1' };
      yield { type: 'turn.started' };
      yield { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done' } };
      yield { type: 'turn.completed' };
    }),
  });
  await mcp.client.callTool({ name: 'codex_set_settings', arguments: { defaultApprovalMode: 'auto' } });
  const autoCreate = await mcp.client.callTool({
    name: 'codex_plan_create',
    arguments: {
      conversationId: 'conv-uxa',
      swarmTitle: 'UX A Link',
      goal: 'Verify sidecar link',
      cwd: mcp.dir,
      workers: [{ name: 'w', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'Do' }],
    },
  });
  const createText = autoCreate.content?.[0]?.text || '';
  assert.ok(createText.includes('[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)'));
  assert.equal(createText.includes('auto_open=false'), false);

  const browser = await getBrowser();

  // --- UX A (with openLinks) + UX C (zh-CN labels, legacy branch, perm & ownedPaths badges) + U3 ---
  let planUpdatedAt = '2026-12-07T01:00:00.000Z';
  let failFirstUpdate = true;
  let planStatus = 'awaiting_approval';
  let stalePollInjected = false;
  let currentWorkers = [
    {
      name: 'reviewer',
      role: 'reviewer',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
      workspace: 'inherit',
      sandbox: 'read-only',
      ownedPaths: ['src/server.mjs', 'src/store.mjs', 'src/reclaimer.mjs'],
      task: 'Review backend code',
    },
    {
      name: 'builder',
      role: 'author',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
      workspace: 'share',
      sandbox: 'workspace-write',
      ownedPaths: ['ui-src/app.js'],
      task: 'Build UI changes',
    },
    {
      name: 'legacy-w',
      role: 'author',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'medium',
      workspace: 'branch',
      sandbox: 'workspace-write',
      ownedPaths: [],
      task: 'Legacy branch worker',
    },
  ];

  const makeCardDashboard = (overrideStatus = null) => ({
    surface: 'approval_card',
    boundConversationId: 'conv-card-1',
    settings: { locale: 'zh-CN' },
    effectiveSettings: { locale: 'zh-CN' },
    globalSettings: { locale: 'zh-CN' },
    catalog: modelsCatalog,
    activePlan: {
      id: 'plan-card-uxc',
      conversationId: 'conv-card-1',
      swarmTitle: 'v2.7.1 Approval Card',
      goal: 'Verify UX A/C & U3',
      status: overrideStatus || planStatus,
      updatedAt: planUpdatedAt,
      workers: currentWorkers,
    },
  });

  const hostWithOpenLinks = await openApp({
    htmlPath: cardHtmlPath,
    locale: 'zh-CN',
    browser,
    hostCapabilities: { serverTools: {}, message: { text: {} }, openLinks: {} },
    toolResult: { structuredContent: { plan: makeCardDashboard().activePlan, conversationId: 'conv-card-1' } },
    onTool: async (name, args) => {
      if (name === 'codex_plan_update') {
        if (failFirstUpdate) {
          failFirstUpdate = false;
          return { isError: true, content: [{ type: 'text', text: 'Temporary write failure' }] };
        }
        currentWorkers = args.workers;
        planUpdatedAt = '2026-12-07T01:00:05.000Z';
        return snapshot({ plan: makeCardDashboard().activePlan });
      }
      if (name === 'codex_plan_approve') {
        planStatus = 'launched';
        planUpdatedAt = '2026-12-07T01:00:10.000Z';
        return snapshot({ plan: makeCardDashboard('launched').activePlan });
      }
      if (name === 'app_get_dashboard_state' && planStatus === 'launched' && !stalePollInjected) {
        stalePollInjected = true;
        return snapshot(makeCardDashboard('awaiting_approval'));
      }
      return snapshot(makeCardDashboard());
    },
    onRequest: async (method) => {
      if (method === 'ui/open-link') return {};
      return undefined;
    },
  });
  t.after(async () => { await hostWithOpenLinks.close(); assert.deepEqual(hostWithOpenLinks.errors, []); });

  const cf = hostWithOpenLinks.frame;
  await cf.locator('#btn-approve-launch').waitFor({ state: 'visible' });

  // UX C zh-CN workspace labels + legacy branch preservation + permission/paths badges
  const ws0Opts = await cf.locator('select[data-field="workspace"][data-idx="0"] option').allTextContents();
  assert.deepEqual(ws0Opts, ['独立分支隔离', '直接当前目录'], 'non-branch worker must hide branch option by default');
  const ws2Opts = await cf.locator('select[data-field="workspace"][data-idx="2"] option').allTextContents();
  assert.equal(ws2Opts.length, 3, 'legacy branch worker must preserve branch option');
  assert.equal(await cf.locator('select[data-field="workspace"][data-idx="2"]').inputValue(), 'branch');

  assert.equal(await cf.locator('.roster-perm-badge.is-ro').count(), 1, 'read-only worker must render .is-ro badge');
  assert.equal(await cf.locator('.roster-perm-badge.is-rw').count(), 2, 'workspace-write workers must render .is-rw badge');
  const pathsText0 = await cf.locator('.roster-item[data-worker-idx="0"] .roster-paths-badge').textContent();
  assert.match(pathsText0, /\+1$/, '3+ ownedPaths must summarize first 2 paths + "+1"');

  // U3: Edit worker name -> fail save once -> dirty edit MUST stay preserved in DOM
  const nameInput0 = cf.locator('input[data-field="name"][data-idx="0"]');
  await nameInput0.fill('reviewer-edited');
  await nameInput0.blur();
  await cf.locator('#sync-note').waitFor({ state: 'visible' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await nameInput0.inputValue(), 'reviewer-edited', 'failed save must preserve dirty user edit');

  // Click Approve -> retries save, launches, invokes ui/open-link with sidecar URL, stays locked
  await cf.locator('#btn-approve-launch').click();
  await cf.locator('#btn-approve-launch').waitFor({ state: 'detached' });
  assert.equal(currentWorkers[0].name, 'reviewer-edited', 'approve must flush dirty edit before launch');
  const openLinkReq = hostWithOpenLinks.requests.find((r) => r.method === 'ui/open-link');
  assert.ok(openLinkReq, 'approval card must invoke ui/open-link when host declares openLinks capability');
  assert.equal(openLinkReq.params?.url, 'sidecar://codex-swarm/codex_swarm_board/');
  // Stale awaiting_approval poll must NOT reopen launched card
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await cf.locator('#btn-approve-launch').count(), 0, 'launched card must stay locked');

  // --- UX A (no openLinks capability + wake failure shows #btn-retry-notify) + UX C (en labels) ---
  let wakeAttempts = 0;
  let enStatus = 'awaiting_approval';
  const enPlan = () => ({
    id: 'plan-card-en',
    conversationId: 'conv-card-en',
    swarmTitle: 'EN Approval Card',
    goal: 'Check en labels and retry notify',
    status: enStatus,
    updatedAt: '2026-12-07T02:00:00.000Z',
    workers: [
      { name: 'dev', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'share', sandbox: 'workspace-write', task: 'Code' },
    ],
  });
  const hostNoOpenLinks = await openApp({
    htmlPath: cardHtmlPath,
    locale: 'en',
    browser,
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { plan: enPlan(), conversationId: 'conv-card-en' } },
    onTool: async (name) => {
      if (name === 'codex_plan_approve') {
        enStatus = 'launched';
        return snapshot({ plan: enPlan() });
      }
      return snapshot({
        surface: 'approval_card',
        boundConversationId: 'conv-card-en',
        settings: { locale: 'en' },
        effectiveSettings: { locale: 'en' },
        globalSettings: { locale: 'en' },
        catalog: modelsCatalog,
        activePlan: enPlan(),
      });
    },
    onRequest: async (method) => {
      if (method === 'ui/message') {
        wakeAttempts += 1;
        if (wakeAttempts === 1) throw new Error('Host message transport unavailable');
        return {};
      }
      return undefined;
    },
  });
  t.after(async () => { await hostNoOpenLinks.close(); assert.deepEqual(hostNoOpenLinks.errors, []); });

  const ef = hostNoOpenLinks.frame;
  await ef.locator('#btn-approve-launch').waitFor({ state: 'visible' });
  const enWsOpts = await ef.locator('select[data-field="workspace"][data-idx="0"] option').allTextContents();
  assert.deepEqual(enWsOpts, ['Isolated Worktree', 'Direct Workspace']);

  await ef.locator('#btn-approve-launch').click();
  await ef.locator('#btn-retry-notify').waitFor({ state: 'visible' });
  assert.equal(
    hostNoOpenLinks.requests.filter((r) => r.method === 'ui/open-link').length,
    0,
    'must NOT call ui/open-link when host omits openLinks capability',
  );
  await ef.locator('#btn-retry-notify').click();
  await ef.locator('#btn-retry-notify').waitFor({ state: 'detached' });
  const retryDeadline = Date.now() + 3000;
  while (wakeAttempts < 2 && Date.now() < retryDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(wakeAttempts, 2, 'clicking #btn-retry-notify must retry coordinator wake');
});

// ============================================================================
// 6. UX B: Real Sidecar HTTP + DataDirWatcher + SSE + Chrome Auto-Refresh + Wake + Stale Plan Unlock & Banner
// ============================================================================
test('v2.7.1 UX B: Real Sidecar HTTP/SSE (/api/rev, /api/events 401/200), Chrome auto-refresh, focus/resize wake & stale plan unlock/banner', async (t) => {
  const dir = makeTempDir(t, 'codex-swarm-v271-uxb-');
  const dataDir = path.join(dir, 'data');
  const cachePath = makeFakeModelsCache(dir);
  const { createCodexSwarmSidecarBridge, attachSseToServer } = await loadSidecar();

  const bridge = await createCodexSwarmSidecarBridge({
    dataDir,
    pluginRoot: repoRoot,
    appHtmlPath,
    modelsCachePath: cachePath,
    disableScheduler: true,
    watchDebounceMs: 40,
    watchStatIntervalMs: 250,
  });

  const cid = 'conv-sidecar-live';
  const plan1 = bridge.store.createPlan({
    conversationId: cid,
    swarmTitle: 'Turn 1 Completed',
    goal: 'Initial completed turn',
    cwd: dir,
    approvalMode: 'auto',
    workers: [{ name: 'alpha', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'share', task: 'Work 1' }],
  });
  bridge.store.markPlanLaunched(plan1.id);
  bridge.store.upsertWorkerState(plan1.id, 'alpha', {
    status: 'completed',
    threadId: '00000000-2710-4000-8000-000000000101',
    lastMessage: 'Turn 1 initial output',
    turns: [{ turnIndex: 1, status: 'completed', response: 'Turn 1 initial output' }],
    recentEvents: [{ type: 'turn.completed', text: 'Turn completed' }],
  });

  const TOKEN = 'v271-sse-secret';
  let toolFetchCount = 0;
  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(bridge.renderIndexHtml());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`
        (() => {
          const listeners = new Map();
          window.sidecar = {
            conversationId: ${JSON.stringify(cid)},
            theme: 'dark',
            async fetch(targetUrl, opts = {}) {
              const headers = new Headers(opts.headers || {});
              headers.set('X-Sidecar-Token', ${JSON.stringify(TOKEN)});
              return window.fetch(targetUrl, { ...opts, headers });
            },
            ui: { toggleConversation() {}, toggleAuxPane() {} },
            on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); },
            off(ev, fn) { listeners.get(ev)?.delete(fn); },
            addEventListener(ev, fn) { this.on(ev, fn); },
            removeEventListener(ev, fn) { this.off(ev, fn); },
          };
        })();
      `);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/rev') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(bridge.getRev()));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/tool') {
      toolFetchCount += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const result = await bridge.handleToolCall({
        name: body.name,
        arguments: body.arguments || {},
        conversationId: body.conversationId || cid,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  const sseHandle = attachSseToServer(httpServer, { bridge, token: TOKEN, heartbeatMs: 10_000 });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    sseHandle.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await bridge.close();
  });

  // 1. SSE auth guard: 401 on missing/wrong token
  const unauthResp = await fetch(`${baseUrl}/api/events`, { signal: AbortSignal.timeout(4000) });
  assert.equal(unauthResp.status, 401, 'GET /api/events without token must return 401');
  const badTokResp = await fetch(`${baseUrl}/api/events`, {
    headers: { 'X-Sidecar-Token': 'wrong-token' },
    signal: AbortSignal.timeout(4000),
  });
  assert.equal(badTokResp.status, 401, 'GET /api/events with wrong token must return 401');

  // 2. Real SSE stream receives ready -> disk write -> state-changed matching /api/rev
  const ac = new AbortController();
  const sseResp = await fetch(`${baseUrl}/api/events`, {
    headers: { 'X-Sidecar-Token': TOKEN },
    signal: ac.signal,
  });
  assert.equal(sseResp.status, 200);
  const reader = sseResp.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  const readUntil = async (needle, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!sseBuf.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE "${needle}", got: ${sseBuf}`);
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
    }
  };
  await readUntil('event: ready');
  const revBefore = await (await fetch(`${baseUrl}/api/rev`, { signal: AbortSignal.timeout(4000) })).json();

  // Trigger real filesystem update in dataDir
  bridge.store.upsertWorkerState(plan1.id, 'alpha', {
    lastMessage: 'Turn 1 updated via disk',
    turns: [{ turnIndex: 1, status: 'completed', response: 'Turn 1 updated via disk' }],
  });
  await readUntil('event: state-changed');
  const revAfter = await (await fetch(`${baseUrl}/api/rev`, { signal: AbortSignal.timeout(4000) })).json();
  assert.ok(revAfter.rev > revBefore.rev, 'DataDirWatcher rev must increment on disk mutation');
  ac.abort();

  // 3. Real Chrome Sidecar auto-refresh WITHOUT clicking Refresh + focus/resize wake + stale plan unlock & banner
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 420, height: 840 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(pageErrors, [], `Sidecar Chrome page errors: ${pageErrors}`);
  });

  await page.goto(`${baseUrl}/?conversationId=${encodeURIComponent(cid)}`);
  await page.getByText('Initial completed turn', { exact: true }).waitFor();
  await page.locator('[data-subview="feed"]').click();
  await page.locator('#board-stream .md-body', { hasText: 'Turn 1 updated via disk' }).waitFor();

  // Mutate worker file on disk -> Chrome MUST auto-refresh via SSE without clicking Refresh
  bridge.store.upsertWorkerState(plan1.id, 'alpha', {
    lastMessage: 'SSE auto-pushed reply v2',
    turns: [{ turnIndex: 1, status: 'completed', response: 'SSE auto-pushed reply v2' }],
  });
  await page.locator('#board-stream .md-body', { hasText: 'SSE auto-pushed reply v2' }).waitFor();

  // Multi-channel visibility wake: focus + #shell 0x0 -> 420x840 resize
  await new Promise((r) => setTimeout(r, 450));
  const fetchesBeforeFocus = toolFetchCount;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(toolFetchCount > fetchesBeforeFocus, 'window focus must wake and refresh dashboard');

  await new Promise((r) => setTimeout(r, 450));
  const fetchesBeforeResize = toolFetchCount;
  await page.evaluate(() => {
    const shell = document.getElementById('shell');
    shell.style.width = '0px';
    shell.style.height = '0px';
  });
  await new Promise((r) => setTimeout(r, 120));
  await page.evaluate(() => {
    const shell = document.getElementById('shell');
    shell.style.width = '420px';
    shell.style.height = '840px';
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(toolFetchCount > fetchesBeforeResize, '#shell resize 0x0 -> 420x840 must wake and refresh dashboard');

  // Stale selectedPlanId auto-switches to newer active Plan 2 when unpinned!
  const plan2 = bridge.store.createPlan({
    conversationId: cid,
    swarmTitle: 'Turn 2 Active Run',
    goal: 'Newer active plan goal',
    cwd: dir,
    approvalMode: 'auto',
    workers: [{ name: 'beta', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'Work 2' }],
  });
  bridge.store.markPlanLaunched(plan2.id);
  bridge.store.upsertWorkerState(plan2.id, 'beta', {
    status: 'running',
    ownerInstanceId: bridge.ownerInstanceId,
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
    currentActivity: 'Running Turn 2 task',
    recentEvents: [{ type: 'turn.started', text: 'Turn started', ts: new Date().toISOString() }],
  });
  // Unpinned -> automatically switches to Plan 2
  await page.locator('[data-subview="overview"]').click();
  await page.getByText('Newer active plan goal', { exact: true }).waitFor();

  // Manually pin older Plan 1 via #conv-plan-select -> shows #new-active-plan-banner + #btn-switch-latest-active!
  await page.locator('#conv-plan-select').selectOption(plan1.id);
  await page.getByText('Initial completed turn', { exact: true }).waitFor();
  await page.locator('#new-active-plan-banner').waitFor({ state: 'visible' });
  await page.locator('#btn-switch-latest-active').click();
  await page.getByText('Newer active plan goal', { exact: true }).waitFor();
  await page.locator('#new-active-plan-banner').waitFor({ state: 'hidden' });

  // 4. v2.7.2 Regression: 8 simultaneous Chrome tabs on the SAME HTTP/1.1 origin must NEVER exhaust Chromium's 6-socket pool
  assert.equal(sseHandle.getClientCount(), 0, 'Sidecar UI must hold 0 persistent SSE sockets');
  const extraPages = [];
  try {
    for (let i = 0; i < 7; i++) {
      const p = await context.newPage();
      p.setDefaultTimeout(6000);
      extraPages.push(p);
      await p.goto(`${baseUrl}/?conversationId=${encodeURIComponent(cid)}`);
      await p.getByText('Newer active plan goal', { exact: true }).waitFor();
    }
    assert.equal(sseHandle.getClientCount(), 0, '8 open Sidecar tabs must still hold 0 persistent SSE sockets');
  } finally {
    await Promise.all(extraPages.map((p) => p.close().catch(() => {})));
  }

  // 5. v2.7.2 Regression: attachSseToServer enforces maxClients cap (default 2) by evicting oldest stream
  const sseCtrls = [new AbortController(), new AbortController(), new AbortController()];
  try {
    const sseStreams = [];
    for (const ctrl of sseCtrls) {
      const r = await fetch(`${baseUrl}/api/events`, {
        headers: { 'X-Sidecar-Token': TOKEN },
        signal: ctrl.signal,
      });
      assert.equal(r.status, 200);
      sseStreams.push(r);
    }
    assert.ok(sseHandle.getClientCount() <= 2, `SSE client cap must stay <= 2, got ${sseHandle.getClientCount()}`);
    // Oldest stream must have been cleanly closed by server eviction
    const firstReader = sseStreams[0].body.getReader();
    let evictedClosed = false;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const { done } = await firstReader.read();
      if (done) {
        evictedClosed = true;
        break;
      }
    }
    firstReader.releaseLock();
    assert.equal(evictedClosed, true, 'Oldest SSE client must be cleanly evicted when exceeding maxClients');
  } finally {
    for (const ctrl of sseCtrls) ctrl.abort();
  }
});

// ============================================================================
// 7. UX C (Dashboard) + U2, U4, U5, U7, U8 + P2 UI (Real Chrome)
// ============================================================================
test('v2.7.1 UX C Dashboard + U2/U4/U5/U7/U8 & P2 UI (worker card stop, checklist/reply repaint, 503/HTML, race, scroll, draft-only, live->archived, outputTail, worker all, status error, Graph & HSL theme)', async (t) => {
  const browser = await getBrowser();

  // --- 7A: UX C labels & card stop + U2 repaint + live->archived expand + outputTail + literal worker "all" + Codex status error toast + Graph resize/rename + HSL dark theme ---
  let refreshPhase = 0;
  let stopCalls = [];
  const makeDash7A = () => {
    const isPhase2 = refreshPhase >= 1;
    const isPhase3 = refreshPhase >= 2;
    const workers = isPhase3
      ? [
          { name: 'renamed-dev', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'share', sandbox: 'workspace-write', task: 'Renamed task' },
          { name: 'all', role: 'reviewer', model: 'gpt-5.3-codex-spark', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'Audit task' },
        ]
      : [
          { name: 'dev', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'share', sandbox: 'workspace-write', task: 'Build task' },
          { name: 'all', role: 'reviewer', model: 'gpt-5.3-codex-spark', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'Audit task' },
        ];
    const devEvents = [
      { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T01:00:00.000Z', rev: 1 },
      {
        type: 'item.updated',
        itemId: 'todo-u2',
        itemType: 'todo_list',
        items: [{ text: isPhase2 ? 'Checklist Step B' : 'Checklist Step A', completed: false }],
        rev: isPhase2 ? 3 : 2,
        ts: '2026-12-07T01:00:01.000Z',
      },
      {
        type: 'item.completed',
        itemId: 'cmd-tail',
        itemType: 'command_execution',
        command: 'npm test',
        exitCode: 0,
        output: '',
        outputTail: 'ALL_TAIL_ONLY_TESTS_PASSED',
        rev: 4,
        ts: '2026-12-07T01:00:02.000Z',
      },
    ];
    const devState = isPhase2
      ? {
          workerName: isPhase3 ? 'renamed-dev' : 'dev',
          status: 'completed',
          threadId: 'thr-dev',
          timelineRev: 10,
          lastMessage: 'Answer Bravo', // exact same 12-char length as 'Answer Alpha'!
          turns: [
            {
              turnIndex: 1,
              status: 'completed',
              response: 'Answer Bravo',
              events: [...devEvents, { type: 'turn.completed', text: 'Turn completed', ts: '2026-12-07T01:00:05.000Z', rev: 5 }],
            },
          ],
          recentEvents: [...devEvents, { type: 'turn.completed', text: 'Turn completed', ts: '2026-12-07T01:00:05.000Z', rev: 5 }],
        }
      : {
          workerName: 'dev',
          status: 'running',
          threadId: 'thr-dev',
          timelineRev: 5,
          lastMessage: 'Answer Alpha',
          turns: [],
          recentEvents: devEvents,
        };
    const allWorkerState = {
      workerName: 'all',
      status: 'completed',
      threadId: 'thr-all',
      timelineRev: 2,
      lastMessage: 'Literal worker named all reply',
      turns: [{ turnIndex: 1, status: 'completed', response: 'Literal worker named all reply' }],
      recentEvents: [{ type: 'turn.completed', text: 'Turn completed', ts: '2026-12-07T01:00:02.000Z' }],
    };
    return snapshot({
      surface: 'aux_pane',
      boundConversationId: 'conv-7a',
      unboundSession: false,
      settings: { locale: 'en' },
      effectiveSettings: { locale: 'en' },
      globalSettings: { locale: 'en' },
      overrideActive: false,
      overriddenKeys: [],
      catalog: modelsCatalog,
      conversationPlans: [{ id: 'p-7a', conversationId: 'conv-7a', swarmTitle: 'Suite 7A', status: 'launched', executed: true, workerCount: 2, completedCount: isPhase2 ? 2 : 1, runningCount: isPhase2 ? 0 : 1 }],
      recentPlans: [{ id: 'p-7a', conversationId: 'conv-7a', swarmTitle: 'Suite 7A', status: 'launched', executed: true, workerCount: 2, completedCount: isPhase2 ? 2 : 1, runningCount: isPhase2 ? 0 : 1 }],
      activePlan: { id: 'p-7a', conversationId: 'conv-7a', swarmTitle: 'Suite 7A', goal: 'Test 7A dashboard', status: 'launched', workers },
      workerStates: [devState, allWorkerState],
    });
  };

  const host7A = await openApp({
    htmlPath: appHtmlPath,
    locale: 'en',
    theme: 'light',
    viewport: { width: 920, height: 840 },
    browser,
    toolResult: { structuredContent: { conversationId: 'conv-7a', planId: 'p-7a' } },
    onTool: async (name, args) => {
      if (name === 'codex_worker_stop') {
        stopCalls.push(args);
        return snapshot({ ok: true });
      }
      if (name === 'app_refresh_codex_status') {
        return { isError: true, content: [{ type: 'text', text: 'RPC_TIMEOUT_504' }] };
      }
      return makeDash7A();
    },
  });
  t.after(async () => { await host7A.close(); assert.deepEqual(host7A.errors, []); });

  const f7 = host7A.frame;
  await f7.getByText('Test 7A dashboard', { exact: true }).waitFor();

  // HSL host background resolves data-theme="dark" (even when started light!)
  assert.equal(await f7.evaluate(() => document.body.dataset.theme), 'light');
  await host7A.notify('ui/notifications/host-context-changed', {
    styles: { variables: { '--color-background-primary': 'hsl(0, 0%, 7%)' } },
  });
  await f7.waitForFunction(() => document.body.dataset.theme === 'dark');

  // UX C Workers card stop button two-step arm/confirm + readable workspace labels
  await f7.locator('[data-subview="workers"]').click();
  await f7.locator('.member-head[data-toggle-member="dev"]').click();
  const memberText = await f7.locator('#pane-members').innerText();
  assert.ok(memberText.includes('Isolated Worktree'), 'Workers card must show readable workspace label');
  assert.equal(/\bMode:\s*share\b/i.test(memberText), false, 'Workers card must NOT render raw "share"');

  const cardStop = f7.locator('.worker-card-stop-btn[data-stop-worker-card="dev"]');
  await cardStop.waitFor({ state: 'visible' });
  assert.equal(await cardStop.getAttribute('data-armed'), '0');
  await cardStop.click();
  assert.equal(stopCalls.length, 0, 'first click on worker card stop must only arm, not send stop');
  assert.equal(await cardStop.getAttribute('data-armed'), '1');
  // Click outside disarms with 0 calls
  await f7.locator('#home-title').click();
  assert.equal(await cardStop.getAttribute('data-armed'), '0');
  assert.equal(stopCalls.length, 0);
  // Arm + confirm sends 1 codex_worker_stop call for dev
  await cardStop.click();
  await cardStop.click();
  const stopDeadline = Date.now() + 3000;
  while (stopCalls.length < 1 && Date.now() < stopDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(stopCalls.length, 1);
  assert.deepEqual(stopCalls[0], { planId: 'p-7a', workerName: 'dev' });

  // UX C Feed header readable workspace label + literal worker named "all" + outputTail + U2 + live->archived expand
  await f7.locator('[data-subview="feed"]').click();
  const literalAllPill = f7.locator('#board-filters button[data-filter="worker:all"]');
  assert.equal(await literalAllPill.count(), 1, 'literal worker named "all" must have dedicated worker:all filter pill');
  await literalAllPill.click();
  await f7.locator('#board-stream .md-body', { hasText: 'Literal worker named all reply' }).waitFor();
  const feedHeadAllText = await f7.locator('#board-window-header').innerText();
  assert.ok(feedHeadAllText.includes('Direct Workspace'), 'Feed header must show readable workspace label');

  // Switch to dev: verify Checklist Step A + expand command step (outputTail) + keep expanded across live->archived & U2 repaint
  await f7.locator('#board-filters button[data-filter="worker:dev"]').click();
  await f7.locator('#board-stream', { hasText: 'Checklist Step A' }).waitFor();
  const cmdStepBtn = f7.locator('#board-stream button[data-toggle-step]', { hasText: 'npm test' }).first();
  await cmdStepBtn.click();
  await f7.locator('#board-stream', { hasText: 'ALL_TAIL_ONLY_TESTS_PASSED' }).waitFor();

  // Trigger refresh phase 2 (in-place checklist A -> B, equal-length Answer Alpha -> Answer Bravo, live -> archived)
  refreshPhase = 1;
  await f7.locator('#btn-refresh').click();
  await f7.locator('#board-stream', { hasText: 'Checklist Step B' }).waitFor();
  await f7.locator('#board-stream .md-body', { hasText: 'Answer Bravo' }).waitFor();
  // Step expanded while live must STAY expanded after transitioning to archived!
  await f7.locator('#board-stream', { hasText: 'ALL_TAIL_ONLY_TESTS_PASSED' }).waitFor();

  // Graph tooltips workspace label + narrow resize (920 -> 360) + worker rename relayout
  await f7.locator('[data-subview="graph"]').click();
  const graphTipHtml = await f7.locator('#graph-stage').innerHTML();
  assert.ok(graphTipHtml.includes('Isolated Worktree') && graphTipHtml.includes('Direct Workspace'));
  await host7A.page.setViewportSize({ width: 360, height: 840 });
  refreshPhase = 2;
  await f7.locator('#btn-refresh').click();
  await f7.locator('.hive-node[data-hive-node="renamed-dev"]').waitFor({ state: 'visible' });
  const stageBounds = await f7.evaluate(() => {
    const stage = document.getElementById('graph-stage');
    const nodes = [...stage.querySelectorAll('.hive-node[data-hive-node]')].map((n) => ({
      name: n.dataset.hiveNode,
      left: parseFloat(n.style.left),
      top: parseFloat(n.style.top),
    }));
    return { w: stage.clientWidth, h: stage.clientHeight, nodes };
  });
  assert.ok(stageBounds.nodes.length === 2);
  for (const n of stageBounds.nodes) {
    assert.ok(n.left >= 0 && n.left <= stageBounds.w, `Graph node ${n.name} x=${n.left} out of narrow stage width ${stageBounds.w}`);
  }

  // Codex status refresh error toast
  await f7.locator('#btn-open-settings').click();
  await f7.locator('#btn-refresh-codex').click();
  await f7.locator('#toast-layer', { hasText: 'RPC_TIMEOUT_504' }).waitFor({ state: 'visible' });

  // --- 7B: U4 (Sidecar 503 & 200 HTML keep draft + error) + U5 (race + conversation-change) + U7 (2500px upward scroll & step-expand rAF cancel) + U8 (draft-only empty state) ---
  const longLines = Array.from({ length: 140 }, (_, i) => `Line ${i + 1}: Detailed execution commentary paragraph to exceed 2500px scroll height.`).join('\n\n');
  let fetchErrorMode = null; // '503' | 'html200' | null
  let holdFollowupPromise = null;
  let releaseFollowup = null;
  let delayConvA = false;
  let releaseConvA;

  const sidecarContext = await browser.newContext({ viewport: { width: 420, height: 840 } });
  const sp = await sidecarContext.newPage();
  sp.setDefaultTimeout(6000);
  const spErrors = [];
  sp.on('pageerror', (e) => spErrors.push(e.message));
  t.after(async () => {
    await sidecarContext.close();
    assert.deepEqual(spErrors, []);
  });

  await sp.exposeFunction('__mockSidecarTool', async (name, args) => {
    if (name === 'codex_worker_send') {
      if (fetchErrorMode === '503') return { __rawStatus: 503, __rawBody: '' };
      if (fetchErrorMode === 'html200') return { __rawStatus: 200, __rawBody: '<html><body>Proxy Error</body></html>' };
      if (holdFollowupPromise) {
        await holdFollowupPromise;
      }
      return {
        __rawStatus: 200,
        __rawBody: JSON.stringify(snapshot({ ok: true, planId: args.planId, workerName: args.workerName })),
      };
    }
    if (args.conversationId === 'conv-u8-draft') {
      return {
        __rawStatus: 200,
        __rawBody: JSON.stringify(
          snapshot({
            surface: 'aux_pane',
            boundConversationId: 'conv-u8-draft',
            unboundSession: false,
            settings: { locale: 'en' },
            effectiveSettings: { locale: 'en' },
            globalSettings: { locale: 'en' },
            catalog: modelsCatalog,
            conversationPlans: [],
            recentPlans: [],
            activePlan: {
              id: 'p-draft-cancelled',
              conversationId: 'conv-u8-draft',
              swarmTitle: 'Draft Cancelled',
              goal: 'Never launched draft',
              status: 'cancelled',
              workers: [{ name: 'w', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'T' }],
            },
            workerStates: [],
          }),
        ),
      };
    }
    if (args.conversationId === 'conv-b') {
      return {
        __rawStatus: 200,
        __rawBody: JSON.stringify(
          snapshot({
            surface: 'aux_pane',
            boundConversationId: 'conv-b',
            unboundSession: false,
            settings: { locale: 'en' },
            effectiveSettings: { locale: 'en' },
            globalSettings: { locale: 'en' },
            catalog: modelsCatalog,
            conversationPlans: [{ id: 'p-b', conversationId: 'conv-b', swarmTitle: 'Conv B Plan', status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0 }],
            recentPlans: [{ id: 'p-b', conversationId: 'conv-b', swarmTitle: 'Conv B Plan', status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0 }],
            activePlan: {
              id: 'p-b',
              conversationId: 'conv-b',
              swarmTitle: 'Conv B Plan',
              goal: 'Conversation B Goal',
              status: 'launched',
              workers: [{ name: 'wb', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'B' }],
            },
            workerStates: [{ workerName: 'wb', status: 'completed', threadId: 'thr-b', lastMessage: 'Conv B output', turns: [{ turnIndex: 1, status: 'completed', response: 'Conv B output' }], recentEvents: [] }],
          }),
        ),
      };
    }
    if (delayConvA) {
      await new Promise((resolve) => { releaseConvA = resolve; });
    }
    return {
      __rawStatus: 200,
      __rawBody: JSON.stringify(
        snapshot({
          surface: 'aux_pane',
          boundConversationId: 'conv-a',
          unboundSession: false,
          settings: { locale: 'en' },
          effectiveSettings: { locale: 'en' },
          globalSettings: { locale: 'en' },
          catalog: modelsCatalog,
          conversationPlans: [{ id: 'p-a', conversationId: 'conv-a', swarmTitle: 'Conv A Plan', status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0 }],
          recentPlans: [{ id: 'p-a', conversationId: 'conv-a', swarmTitle: 'Conv A Plan', status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0 }],
          activePlan: {
            id: 'p-a',
            conversationId: 'conv-a',
            swarmTitle: 'Conv A Plan',
            goal: 'Conversation A Long Feed',
            status: 'launched',
            workers: [{ name: 'wa', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', task: 'A' }],
          },
          workerStates: [
            {
              workerName: 'wa',
              status: 'completed',
              threadId: 'thr-a',
              lastMessage: longLines,
              turns: [
                {
                  turnIndex: 1,
                  status: 'completed',
                  response: longLines,
                  events: [
                    { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T01:00:00.000Z' },
                    { type: 'item.completed', itemId: 'c1', itemType: 'command_execution', command: 'echo long', exitCode: 0, output: 'step output details', ts: '2026-12-07T01:00:01.000Z' },
                    { type: 'turn.completed', text: 'Turn completed', ts: '2026-12-07T01:00:02.000Z' },
                  ],
                },
              ],
              recentEvents: [
                { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T01:00:00.000Z' },
                { type: 'item.completed', itemId: 'c1', itemType: 'command_execution', command: 'echo long', exitCode: 0, output: 'step output details', ts: '2026-12-07T01:00:01.000Z' },
                { type: 'turn.completed', text: 'Turn completed', ts: '2026-12-07T01:00:02.000Z' },
              ],
            },
          ],
        }),
      ),
    };
  });

  const rawAppHtml = fs.readFileSync(appHtmlPath, 'utf8');
  const injectedAppHtml = rawAppHtml.replace(
    /<head>/i,
    '<head><script src="/preload.js"></script><meta name="codex-swarm-surface" content="sidecar-aux-pane">',
  );
  await sp.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('http://sidecar-u4578.test/preload.js')) {
      return route.fulfill({
        contentType: 'application/javascript; charset=utf-8',
        body: `
          (() => {
            const listeners = new Map();
            window.sidecar = {
              conversationId: 'conv-a',
              theme: 'dark',
              async fetch(u, opts = {}) {
                if (String(u).endsWith('/api/tool')) {
                  const body = JSON.parse(opts.body || '{}');
                  const raw = await window.__mockSidecarTool(body.name, body.arguments || {});
                  return {
                    ok: raw.__rawStatus >= 200 && raw.__rawStatus < 300,
                    status: raw.__rawStatus,
                    async text() { return raw.__rawBody; },
                    async json() { return JSON.parse(raw.__rawBody); },
                  };
                }
                return { ok: false, status: 404, async text() { return 'not found'; }, async json() { return {}; } };
              },
              ui: { toggleConversation() {}, toggleAuxPane() {} },
              on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); },
              off(ev, fn) { listeners.get(ev)?.delete(fn); },
              addEventListener(ev, fn) { this.on(ev, fn); },
              removeEventListener(ev, fn) { this.off(ev, fn); },
              __emitConversationChange(nextCid) {
                this.conversationId = nextCid;
                for (const fn of listeners.get('conversation-change') || []) fn({ conversationId: nextCid });
              },
            };
          })();
        `,
      });
    }
    if (url.startsWith('http://sidecar-u4578.test/')) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: injectedAppHtml });
    }
    return route.abort();
  });

  await sp.goto('http://sidecar-u4578.test/?conversationId=conv-a');
  await sp.getByText('Conversation A Long Feed', { exact: true }).waitFor();
  await sp.locator('[data-subview="feed"]').click();
  await sp.locator('#board-filters button[data-filter="worker:wa"]').click();
  await sp.locator('#native-composer-input').waitFor({ state: 'visible' });

  // U4: HTTP 503 empty body keeps draft & surfaces error
  fetchErrorMode = '503';
  await sp.locator('#native-composer-input').fill('Preserve my draft on 503');
  await sp.locator('#native-composer-send').click();
  await sp.locator('#toast-layer .toast-pill.tone-error').waitFor({ state: 'visible' });
  assert.equal(await sp.locator('#native-composer-input').inputValue(), 'Preserve my draft on 503');

  // U4: HTTP 200 HTML page keeps draft & surfaces error
  fetchErrorMode = 'html200';
  await sp.locator('#native-composer-send').click();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await sp.locator('#native-composer-input').inputValue(), 'Preserve my draft on 503');

  // U7: Click Send, then while codex_worker_send is in flight scroll up ~2500px -> response preserves upward scroll & #btn-feed-jump-latest stays visible; step expand cancels rAF scroll
  fetchErrorMode = null;
  holdFollowupPromise = new Promise((resolve) => { releaseFollowup = resolve; });
  await sp.locator('#native-composer-send').click();
  await new Promise((r) => setTimeout(r, 80));
  const scrolledUpTop = await sp.evaluate(() => {
    const el = document.getElementById('board-stream');
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 2500);
    el.dispatchEvent(new Event('scroll'));
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  });
  assert.ok(scrolledUpTop.scrollHeight - scrolledUpTop.clientHeight > 2000, 'feed stream must be tall enough to scroll 2500px up');
  await sp.locator('#btn-feed-jump-latest').waitFor({ state: 'visible' });
  releaseFollowup();
  holdFollowupPromise = null;
  await new Promise((r) => setTimeout(r, 250));
  const afterSendPos = await sp.evaluate(() => {
    const el = document.getElementById('board-stream');
    return { scrollTop: el.scrollTop, maxScroll: el.scrollHeight - el.clientHeight };
  });
  assert.ok(
    afterSendPos.maxScroll - afterSendPos.scrollTop > 1000,
    `U7: follow-up response must preserve 2500px upward scroll (got scrollTop=${afterSendPos.scrollTop} of max=${afterSendPos.maxScroll})`,
  );
  assert.equal(await sp.locator('#btn-feed-jump-latest').isVisible(), true);

  // Expanding a step card cancels any pending rAF scroll and does not yank to bottom
  await sp.evaluate(() => {
    const el = document.getElementById('board-stream');
    el.scrollTop = 10;
    el.dispatchEvent(new Event('scroll'));
  });
  const stepToggle = sp.locator('#board-stream button[data-toggle-step]').first();
  if (await stepToggle.count() > 0) {
    await stepToggle.click();
    await new Promise((r) => setTimeout(r, 100));
    const afterStepTop = await sp.evaluate(() => document.getElementById('board-stream').scrollTop);
    assert.ok(afterStepTop < 300, `expanding step card must not yank scrollTop to bottom (got ${afterStepTop})`);
  }

  // U5: Slow in-flight loadState for Conv A discarded after Sidecar conversation-change -> Conv B!
  delayConvA = true;
  await sp.locator('#btn-refresh').click();
  await new Promise((r) => setTimeout(r, 60));
  await sp.evaluate(() => window.sidecar.__emitConversationChange('conv-b'));
  await sp.locator('[data-subview="overview"]').click();
  await sp.getByText('Conversation B Goal', { exact: true }).waitFor();
  // Now resolve the stale Conv A response -> Conv B MUST remain displayed
  if (releaseConvA) releaseConvA();
  await new Promise((r) => setTimeout(r, 150));
  await sp.getByText('Conversation B Goal', { exact: true }).waitFor();

  // U8: Switch to draft-only cancelled conversation -> renders clean empty state (NOT 0/1 interrupted)
  delayConvA = false;
  await sp.evaluate(() => window.sidecar.__emitConversationChange('conv-u8-draft'));
  await sp.locator('#home-empty').waitFor({ state: 'visible' });
  assert.equal(await sp.locator('#home-board').isVisible(), false, 'U8 draft-only conversation must hide #home-board');
});

// ============================================================================
// 8. U1 + U6 + GFM G1/G2/G3 + Compact Log + Object Error + WCAG AA Contrast & 320/420/920 Matrix
// ============================================================================
test('v2.7.1 U1/U6/GFM/CompactLog/ObjectError unit checks + WCAG AA focus/chevron contrast & 320/420/920 dark/light overflow matrix', async (t) => {
  const fu = await loadUiSrc('feed-utils');

  // --- U1 commentary dedup ---
  const workerU1 = { name: 'w', task: 'Run U1 check' };
  const planU1 = { id: 'p-u1', status: 'launched', workers: [workerU1] };
  const makeTurnVm = (commentaryText, finalText, opts = {}) =>
    fu.buildWorkerTurnsViewModel(
      planU1,
      workerU1,
      {
        workerName: 'w',
        status: opts.failed ? 'failed' : 'completed',
        lastMessage: opts.failed ? '' : finalText,
        turns: [
          {
            turnIndex: 1,
            status: opts.failed ? 'failed' : 'completed',
            response: opts.failed ? '' : finalText,
            error: opts.failed ? 'Command failed' : '',
            finalItemId: opts.finalItemId || null,
            events: [
              { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T01:00:00.000Z' },
              {
                type: 'item.completed',
                itemType: 'agent_message',
                itemId: opts.commentaryItemId || 'msg-c1',
                fullText: commentaryText,
                textTruncated: Boolean(opts.textTruncated),
                ts: '2026-12-07T01:00:01.000Z',
              },
              { type: opts.failed ? 'turn.failed' : 'turn.completed', text: opts.failed ? 'Turn failed' : 'Turn completed', ts: '2026-12-07T01:00:02.000Z' },
            ],
          },
        ],
        recentEvents: [],
      },
      'en',
    );

  // Distinct URLs must NOT be deduped
  const vmUrl = makeTurnVm('See [docs](https://a.example/v1) for details', 'See [docs](https://b.example/v2) for details');
  assert.equal(vmUrl[0].steps.some((s) => s.kind === 'commentary'), true, 'distinct URLs must NOT be deduped');
  // Distinct code blocks must NOT be deduped
  const vmCode = makeTurnVm('```js\nconst a = 1;\n```', '```js\nconst a = 2;\n```');
  assert.equal(vmCode[0].steps.some((s) => s.kind === 'commentary'), true, 'distinct code blocks must NOT be deduped');
  // Author ellipsis "..." must NOT be deduped
  const vmEllipsis = makeTurnVm('Checking step 1...', 'Checking step 1... and finished step 2');
  assert.equal(vmEllipsis[0].steps.some((s) => s.kind === 'commentary'), true, 'author "..." must NOT be deduped');
  // Opposing tail conclusion must NOT be deduped
  const vmTail = makeTurnVm('Initial check looks safe; verify deploy', 'Initial check looks safe; DO NOT deploy');
  assert.equal(vmTail[0].steps.some((s) => s.kind === 'commentary'), true, 'opposing tail conclusion must NOT be deduped');
  // Exact itemId === finalItemId IS deduped
  const vmExactId = makeTurnVm('Exact final answer', 'Exact final answer', { commentaryItemId: 'final-99', finalItemId: 'final-99' });
  assert.equal(vmExactId[0].steps.some((s) => s.kind === 'commentary'), false, 'exact finalItemId match must be deduped');
  // Failed turn completed commentary MUST be preserved in archived AND live views
  const vmFailedArchived = makeTurnVm('Found root cause before crash', '', { failed: true });
  assert.equal(vmFailedArchived[0].steps.some((s) => s.kind === 'commentary' && s.fullText.includes('Found root cause')), true);
  const vmFailedLive = fu.buildWorkerTurnsViewModel(
    planU1,
    workerU1,
    {
      workerName: 'w',
      status: 'failed',
      error: 'Build crashed',
      lastMessage: 'Live failure diagnosis before exit',
      turns: [],
      recentEvents: [
        { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T01:00:00.000Z' },
        { type: 'item.completed', itemType: 'agent_message', itemId: 'live-fail-c1', fullText: 'Live failure diagnosis before exit', ts: '2026-12-07T01:00:01.000Z' },
        { type: 'turn.failed', text: 'Turn failed: Build crashed', ts: '2026-12-07T01:00:02.000Z' },
      ],
    },
    'en',
  );
  assert.equal(vmFailedLive[0].steps.some((s) => s.kind === 'commentary' && s.fullText.includes('Live failure diagnosis')), true);
  assert.equal(vmFailedLive[0].markdownHtml, '', 'failed turn preserved commentary must not double-render in markdownHtml');

  // --- U6: fresh follow-up turn does NOT show prior turn answer ---
  const vmU6 = fu.buildWorkerTurnsViewModel(
    planU1,
    workerU1,
    {
      workerName: 'w',
      status: 'running',
      lastMessage: 'Turn 1 final answer',
      turns: [{ turnIndex: 1, status: 'completed', response: 'Turn 1 final answer', events: [{ type: 'turn.started' }, { type: 'turn.completed' }] }],
      recentEvents: [{ type: 'turn.started', text: 'Turn 2 started', ts: '2026-12-07T01:05:00.000Z' }],
    },
    'en',
  );
  assert.equal(vmU6.length, 2);
  assert.equal(vmU6[1].markdownHtml || '', '', 'U6: active fresh follow-up turn must NOT render prior turn answer');

  // --- GFM G1/G2/G3 + titled HTTPS links + blockquote lists + 4-backtick nested fences ---
  const g1Html = fu.renderCleanMarkdown('| A | B | C |\n|---|---|---|\n| 1 |');
  assert.equal((g1Html.match(/<td>/g) || []).length, 3, 'G1: short table row must pad missing cells');
  const g2UnclosedHtml = fu.renderCleanMarkdown('| Col1 | Col2 |\n|---|---|\n| `unclosed | second |');
  assert.ok(g2UnclosedHtml.includes('<td>`unclosed</td><td>second</td>'), 'G2: unclosed backtick must NOT swallow pipe across cells');
  const g2EscapedHtml = fu.renderCleanMarkdown('| Col1 | Col2 |\n|---|---|\n| `a\\|b` and x\\|y | ok |');
  assert.ok(g2EscapedHtml.includes('<code>a|b</code>') && g2EscapedHtml.includes('x|y') && g2EscapedHtml.includes('<td>ok</td>'), 'G2: escaped pipe inside code & text must stay inside cell');
  const g3Html = fu.renderCleanMarkdown('| H1 | H2 |\n|---|---|\n| v1 | v2 |\n- list item after table');
  assert.ok(g3Html.includes('</table>') && g3Html.includes('<li>list item after table</li>'), 'G3: list must terminate table cleanly');
  const linkHtml = fu.renderCleanMarkdown(
    '[Safe](https://example.com/a "My Title") [S2](https://example.com/b \'Single\') [S3](https://example.com/c (Paren)) [Bad](javascript:alert(1))',
  );
  assert.ok(linkHtml.includes('href="https://example.com/a"') && linkHtml.includes('title="My Title"'));
  assert.ok(linkHtml.includes('href="https://example.com/b"') && linkHtml.includes('title="Single"'));
  assert.ok(linkHtml.includes('href="https://example.com/c"') && linkHtml.includes('title="Paren"'));
  assert.equal(/href\s*=\s*["']?\s*javascript:/i.test(linkHtml), false, 'XSS javascript: href must be neutralized');
  assert.equal((linkHtml.match(/<a\b/gi) || []).length, 3, 'only safe https links may render <a> tags');
  const quoteListHtml = fu.renderCleanMarkdown('> - item one\n> - item two');
  assert.ok(quoteListHtml.includes('<blockquote class="md-quote">') && quoteListHtml.includes('<li>item one</li>'));
  const nestedFenceHtml = fu.renderCleanMarkdown('````markdown\n```js\nconst x = 1;\n```\n````');
  assert.ok(nestedFenceHtml.includes('```js') && nestedFenceHtml.includes('const x = 1;'));

  // --- Compact log renders file_change / mcp / todo / web_search (single search card) + object error ---
  const compactEvents = [
    { type: 'item.completed', itemType: 'file_change', itemId: 'fc1', changes: [{ kind: 'update', path: 'src/a.mjs' }], ts: '2026-12-07T01:00:01.000Z' },
    { type: 'item.completed', itemType: 'mcp_tool_call', itemId: 'mcp1', server: 'docs', tool: 'search', ts: '2026-12-07T01:00:02.000Z' },
    { type: 'item.updated', itemType: 'todo_list', itemId: 'td1', items: [{ text: 'Fix bug', completed: true }], ts: '2026-12-07T01:00:03.000Z' },
    { type: 'item.started', itemType: 'web_search', itemId: 'ws1', query: 'codex swarm', ts: '2026-12-07T01:00:04.000Z' },
    { type: 'item.completed', itemType: 'web_search', itemId: 'ws1', query: 'codex swarm', ts: '2026-12-07T01:00:05.000Z' },
  ];
  const compactRows = fu.buildCompactLogEntries(
    [workerU1],
    fu.AGGREGATE_FEED_FILTER,
    [{ workerName: 'w', status: 'completed', recentEvents: compactEvents }],
  );
  assert.ok(compactRows.some((r) => `${r.text || ''} ${r.detail || ''}`.includes('src/a.mjs')));
  assert.ok(compactRows.some((r) => `${r.text || ''} ${r.detail || ''}`.includes('docs') || `${r.text || ''}`.includes('search')));
  assert.ok(compactRows.some((r) => `${r.text || ''} ${r.detail || ''}`.includes('Fix bug')));
  assert.equal(
    compactRows.filter((r) => `${r.text || ''} ${r.detail || ''}`.includes('codex swarm')).length,
    1,
    'paired web_search start/completed must dedup into 1 card',
  );

  // Object errors must NEVER render "[object Object]" in turns errorBanner or compact log
  const vmObjErr = fu.buildWorkerTurnsViewModel(
    planU1,
    workerU1,
    {
      workerName: 'w',
      status: 'failed',
      error: { message: 'Disk full', code: 'ENOSPC' },
      turns: [{ turnIndex: 1, status: 'failed', error: { message: 'Disk full', code: 'ENOSPC' }, events: [{ type: 'error', error: { detail: { nested: 42 } } }] }],
      recentEvents: [],
    },
    'en',
  );
  assert.equal(vmObjErr[0].errorBanner.includes('[object Object]'), false);
  assert.ok(vmObjErr[0].errorBanner.includes('Disk full'));
  const objErrRows = fu.buildCompactLogEntries(
    [workerU1],
    fu.AGGREGATE_FEED_FILTER,
    [{ workerName: 'w', status: 'failed', recentEvents: [{ type: 'error', error: { detail: { nested: 42 } }, ts: '2026-12-07T01:00:06.000Z' }] }],
  );
  assert.ok(objErrRows.length >= 1);
  assert.equal(objErrRows.some((r) => `${r.text || ''} ${r.detail || ''}`.includes('[object Object]')), false);

  // --- WCAG AA Focus Ring (>= 3:1), Light Select Chevron Contrast & 0 Overflow across 320/420/920 x dark/light ---
  const browser = await getBrowser();
  for (const theme of ['dark', 'light']) {
    for (const width of [320, 420, 920]) {
      // Check app.html
      const appHost = await openApp({
        htmlPath: appHtmlPath,
        locale: 'zh-CN',
        theme,
        viewport: { width, height: 840 },
        browser,
        toolResult: { structuredContent: { conversationId: 'conv-mat', planId: 'p-old' } },
        onTool: async () =>
          snapshot({
            surface: 'aux_pane',
            boundConversationId: 'conv-mat',
            unboundSession: false,
            settings: { locale: 'zh-CN' },
            effectiveSettings: { locale: 'zh-CN' },
            globalSettings: { locale: 'zh-CN' },
            catalog: modelsCatalog,
            conversationPlans: [
              { id: 'p-new', conversationId: 'conv-mat', swarmTitle: 'Active Run', status: 'launched', executed: true, workerCount: 1, completedCount: 0, runningCount: 1 },
              { id: 'p-old', conversationId: 'conv-mat', swarmTitle: 'Old Run', status: 'launched', executed: true, workerCount: 1, completedCount: 1, runningCount: 0 },
            ],
            recentPlans: [],
            activePlan: {
              id: 'p-old',
              conversationId: 'conv-mat',
              swarmTitle: 'Old Run',
              goal: 'Matrix goal',
              status: 'launched',
              workers: [{ name: 'w1', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'share', sandbox: 'workspace-write', task: 'Run' }],
            },
            workerStates: [{ workerName: 'w1', status: 'running', currentActivity: 'Working', recentEvents: [{ type: 'turn.started', text: 'Started' }] }],
          }),
      });
      try {
        const mf = appHost.frame;
        await mf.getByText('Matrix goal', { exact: true }).waitFor();
        const metrics = await mf.evaluate(() => {
          const csRoot = getComputedStyle(document.documentElement);
          const csBody = getComputedStyle(document.body);
          const focusRing = csBody.getPropertyValue('--focus-ring').trim() || csRoot.getPropertyValue('--focus-ring').trim();
          const bg = csBody.backgroundColor;
          const selectEl = document.querySelector('.conv-plan-select');
          const selectBgImg = selectEl ? getComputedStyle(selectEl).backgroundImage : '';
          return {
            focusRing,
            bg,
            selectBgImg,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        assert.ok(metrics.overflow <= 1, `app.html overflow=${metrics.overflow} at ${width}px ${theme}`);
        const ringRatio = contrastRatioRgb(parseColorRgba(metrics.focusRing), parseColorRgba(metrics.bg));
        assert.ok(ringRatio >= 3.0, `WCAG AA focus ring contrast must be >= 3:1 in ${theme}, got ${ringRatio.toFixed(2)} (${metrics.focusRing} on ${metrics.bg})`);
        if (theme === 'light' && metrics.selectBgImg) {
          const strokeMatch = metrics.selectBgImg.match(/stroke=['"]?(?:%23|#)([0-9a-f]{6})/i);
          assert.ok(strokeMatch, `light .conv-plan-select must use an explicit high-contrast chevron stroke, got: ${metrics.selectBgImg}`);
          const chevronRatio = contrastRatioRgb(parseColorRgba(`#${strokeMatch[1]}`), [255, 255, 255]);
          assert.ok(chevronRatio >= 3.0, `light select chevron contrast must be >= 3:1, got ${chevronRatio.toFixed(2)}`);
        }
      } finally {
        await appHost.close();
      }

      // Check approval-card.html overflow across 320/420/920 x dark/light
      const cardHost = await openApp({
        htmlPath: cardHtmlPath,
        locale: 'zh-CN',
        theme,
        viewport: { width, height: 760 },
        browser,
        toolResult: {
          structuredContent: {
            conversationId: 'conv-cm',
            plan: {
              id: 'p-cm',
              conversationId: 'conv-cm',
              swarmTitle: 'Matrix Card',
              goal: 'Overflow check',
              status: 'awaiting_approval',
              updatedAt: '2026-12-07T01:00:00.000Z',
              workers: [
                {
                  name: 'long-worker-name-alpha',
                  role: 'author',
                  model: 'gpt-5.3-codex',
                  reasoningEffort: 'high',
                  workspace: 'share',
                  sandbox: 'workspace-write',
                  ownedPaths: ['src/store.mjs', 'src/server.mjs', 'ui-src/app.js'],
                  task: 'Implement hardening fixes',
                },
              ],
            },
          },
        },
        onTool: async () =>
          snapshot({
            surface: 'approval_card',
            boundConversationId: 'conv-cm',
            settings: { locale: 'zh-CN' },
            effectiveSettings: { locale: 'zh-CN' },
            globalSettings: { locale: 'zh-CN' },
            catalog: modelsCatalog,
            activePlan: {
              id: 'p-cm',
              conversationId: 'conv-cm',
              swarmTitle: 'Matrix Card',
              goal: 'Overflow check',
              status: 'awaiting_approval',
              updatedAt: '2026-12-07T01:00:00.000Z',
              workers: [
                {
                  name: 'long-worker-name-alpha',
                  role: 'author',
                  model: 'gpt-5.3-codex',
                  reasoningEffort: 'high',
                  workspace: 'share',
                  sandbox: 'workspace-write',
                  ownedPaths: ['src/store.mjs', 'src/server.mjs', 'ui-src/app.js'],
                  task: 'Implement hardening fixes',
                },
              ],
            },
          }),
      });
      try {
        await cardHost.frame.locator('#btn-approve-launch').waitFor({ state: 'visible' });
        const cardOverflow = await cardHost.frame.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        assert.ok(cardOverflow <= 1, `approval-card.html overflow=${cardOverflow} at ${width}px ${theme}`);
      } finally {
        await cardHost.close();
      }
    }
  }
});

// ============================================================================
// 9. v2.7.3 -> v2.7.4: Sidecar Zero-Polling Per-Worker Auto-Wake (End-to-End)
// ============================================================================
test('v2.7.4: Sidecar heartbeat, per-worker partial + final auto-wake, dedup, follow-up wake, dead-PID recovery, retry backoff & offline fallback', async (t) => {
  const dir = makeTempDir(t, 'v273-autowake');
  const dataDir = path.join(dir, 'data');
  const cachePath = makeFakeModelsCache(dir);
  const { CodexSwarmStore } = await loadSrc('store');
  const { createCodexSwarmServer } = await loadSrc('server');
  const { createCodexSwarmSidecarBridge } = await loadSidecar();
  const cid = 'conv-v273-autowake';

  // Seed an old historical completed plan BEFORE Sidecar starts — must NEVER trigger spurious wake
  const preStore = new CodexSwarmStore(dataDir);
  const legacyPlan = preStore.createPlan({
    conversationId: cid,
    swarmTitle: 'Historical Completed Plan',
    goal: 'Old run without autoWake',
    cwd: dir,
    approvalMode: 'auto',
    workers: [{ name: 'old-w', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Old task' }],
  });
  preStore.markPlanLaunched(legacyPlan.id);
  preStore.upsertWorkerState(legacyPlan.id, 'old-w', { status: 'completed', lastMessage: 'Done long ago' });

  let failOnce = false;
  const sentWakes = [];
  const bridge = await createCodexSwarmSidecarBridge({
    dataDir,
    modelsCachePath: cachePath,
    enableAutoWake: true,
    watchDebounceMs: 40,
    watchStatIntervalMs: 120,
    heartbeatIntervalMs: 250,
    autoWakeScanMs: 120,
    autoWakeRetryDelaysMs: [80, 120],
    autoWakeMaxAttempts: 3,
    leaseMs: 100,
    getConversationMetadataFn: async (targetCid) => ({
      response: { conversationMetadata: { metadata: { projectId: `proj-${targetCid}` } } },
    }),
    sendMessageFn: async (targetCid, message, opts) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient language server busy');
      }
      sentWakes.push({ conversationId: targetCid, message, opts });
      return { ok: true };
    },
  });
  t.after(async () => {
    await bridge.close();
  });

  // 1. Heartbeat is live & never bumps DataDirWatcher rev
  const aliveCheck = bridge.store.isSidecarAutoWakeAlive();
  assert.equal(aliveCheck.alive, true, 'Sidecar auto-wake heartbeat must be alive');
  const revBeforeHb = bridge.getRev().rev;
  await new Promise((r) => setTimeout(r, 380));
  assert.equal(bridge.getRev().rev, revBeforeHb, 'sidecar-heartbeat.json refreshes must NOT bump DataDirWatcher rev');
  assert.equal(sentWakes.length, 0, 'Historical plan without autoWake must NEVER trigger spurious wake');

  // 2. Main MCP server sees autoWakeAvailable=true on codex_swarm_run & arms autoWake idempotently
  const mcpSrv = createCodexSwarmServer({
    dataDir,
    modelsCachePath: cachePath,
    disableScheduler: true,
    createCodexClient: () => ({
      startThread: () => ({
        id: '00000000-1111-4222-8333-000000000073',
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: 'thread.started', thread_id: '00000000-1111-4222-8333-000000000073' };
            await new Promise((r) => setTimeout(r, 1500));
            yield { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done' } };
            yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
          })(),
        }),
      }),
      resumeThread: () => ({
        id: '00000000-1111-4222-8333-000000000073',
        runStreamed: async () => ({
          events: (async function* () {
            await new Promise((r) => setTimeout(r, 1500));
            yield { type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'Resumed' } };
            yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
          })(),
        }),
      }),
    }),
  });
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'v274-test-client', version: '2.7.4' });
  await mcpSrv.server.connect(sT);
  await mcpClient.connect(cT);
  const mcp = {
    call: (name, args) => mcpClient.callTool({ name, arguments: args }),
  };
  t.after(async () => {
    await mcpSrv.runner.shutdownAll().catch(() => {});
    await mcpClient.close().catch(() => {});
    await mcpSrv.server.close().catch(() => {});
    await cT.close().catch(() => {});
    await sT.close().catch(() => {});
  });

  // Create a 2-worker plan manually in store to deterministically control worker completion order
  const plan = bridge.store.createPlan({
    conversationId: cid,
    swarmTitle: 'Two Worker Auto-Wake Test',
    goal: 'Verify auto-wake fires once when ALL workers finish',
    cwd: dir,
    approvalMode: 'auto',
    workers: [
      { name: 'w1', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Task 1' },
      { name: 'w2', role: 'verifier', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Task 2' },
    ],
  });
  bridge.store.markPlanLaunched(plan.id);
  bridge.store.upsertWorkerState(plan.id, 'w1', {
    status: 'running',
    ownerInstanceId: 'remote-owner',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
    threadId: '00000000-1111-4222-8333-000000000001',
  });
  bridge.store.upsertWorkerState(plan.id, 'w2', {
    status: 'running',
    ownerInstanceId: 'remote-owner',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
    threadId: '00000000-1111-4222-8333-000000000002',
  });

  // Calling codex_swarm_run while live remote workers exist arms generation=1 & reports autoWakeAvailable=true
  const runRes1 = await mcp.call('codex_swarm_run', { conversationId: cid, planId: plan.id });
  assert.equal(runRes1.structuredContent.autoWakeAvailable, true);
  assert.match(runRes1.content[0].text, /Sidecar auto-wake is ACTIVE/i);
  assert.equal(bridge.store.getPlan(plan.id).autoWake.generation, 1);

  // Idempotent replay keeps generation=1
  await mcp.call('codex_swarm_run', { conversationId: cid, planId: plan.id });
  assert.equal(bridge.store.getPlan(plan.id).autoWake.generation, 1);

  const waitForWakes = async (expectedCount, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (sentWakes.length < expectedCount && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
  };

  // Worker 1 finishes while Worker 2 is still running -> MUST wake ONCE with partial progress notice
  // and keep armed=true so Worker 2's later completion still wakes!
  bridge.store.upsertWorkerState(plan.id, 'w1', { status: 'completed', lastMessage: 'w1 done' });
  await bridge.autoWake.scanNow();
  await waitForWakes(1);
  assert.equal(sentWakes.length, 1, 'Must wake immediately when w1 completes while w2 is still running');
  assert.equal(sentWakes[0].conversationId, cid);
  assert.equal(sentWakes[0].opts.projectId, `proj-${cid}`);
  assert.match(sentWakes[0].message, new RegExp(plan.id));
  assert.match(sentWakes[0].message, /@w1/);
  assert.match(sentWakes[0].message, /codex_worker_status/);
  assert.match(sentWakes[0].message, /仍有 1 个运行中|1 still running/);
  const afterPartial = bridge.store.getPlan(plan.id).autoWake;
  assert.equal(afterPartial.armed, true, 'Plan must remain armed after partial progress wake');
  assert.equal(afterPartial.triggeredGeneration, 0, 'Partial wake must not mark generation fully settled');
  assert.ok(afterPartial.notifiedWorkers?.w1, 'w1 terminal signature must be recorded');

  // Re-scanning or writing unrelated metadata on w1 while w2 is still running MUST NOT duplicate-wake
  bridge.store.upsertWorkerState(plan.id, 'w1', { worktreeCleaned: true });
  await bridge.autoWake.scanNow();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sentWakes.length, 1, 'Metadata write & rescan while w2 runs must NOT trigger duplicate wake');

  // Worker 2 finishes (with transient failure on attempt 1 -> backoff retry succeeds on attempt 2!)
  failOnce = true;
  bridge.store.upsertWorkerState(plan.id, 'w2', { status: 'completed', lastMessage: 'w2 done' });
  await waitForWakes(2, 3500);
  assert.equal(sentWakes.length, 2, 'Sidecar must send final all-settled wake after transient retry succeeds');
  assert.equal(sentWakes[1].conversationId, cid);
  assert.equal(sentWakes[1].opts.projectId, `proj-${cid}`);
  assert.match(sentWakes[1].message, new RegExp(plan.id));
  assert.match(sentWakes[1].message, /@w2/);
  assert.match(sentWakes[1].message, /已全部结束|plan settled/);
  const afterWakeFinal = bridge.store.getPlan(plan.id).autoWake;
  assert.equal(afterWakeFinal.armed, false);
  assert.equal(afterWakeFinal.triggeredGeneration, 1);

  // Re-scanning or replaying codex_swarm_run after already settled+woken MUST NOT double-wake
  await mcp.call('codex_swarm_run', { conversationId: cid, planId: plan.id });
  await bridge.autoWake.scanNow();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sentWakes.length, 2, 'Settled plan replay must never double-wake');

  // 3. Follow-up turn (generation=2): w1 is already completed -> must NOT spuriously re-wake for w1;
  // dead-PID lease recovery on w2 must recover to interrupted and wake ONCE!
  bridge.store.upsertWorkerState(plan.id, 'w2', {
    status: 'running',
    ownerInstanceId: 'crashed-mcp',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
  });
  bridge.store.armPlanAutoWake(plan.id, { reason: 'followup', forceBump: true });
  const armedGen2 = bridge.store.getPlan(plan.id).autoWake;
  assert.equal(armedGen2.generation, 2);
  assert.ok(armedGen2.notifiedWorkers?.w1, 'Post-settlement follow-up must snapshot already-completed sibling w1');
  assert.equal(armedGen2.notifiedWorkers?.w2, undefined, 'Running follow-up worker w2 must not be pre-notified');
  await bridge.autoWake.scanNow();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sentWakes.length, 2, 'Already-completed sibling w1 must NOT trigger spurious wake during w2 follow-up');

  // Now simulate w2 owner process crash (dead PID + expired lease) -> recovers to interrupted & wakes!
  bridge.store.upsertWorkerState(plan.id, 'w2', {
    status: 'running',
    ownerInstanceId: 'crashed-mcp',
    ownerPid: 999999,
    heartbeatAt: new Date(Date.now() - 10_000).toISOString(),
  });
  await bridge.autoWake.scanNow();
  await waitForWakes(3);
  assert.equal(sentWakes.length, 3, 'Dead-PID expired follow-up must recover to interrupted and wake once');
  assert.equal(bridge.store.getWorkerState(plan.id, 'w2').status, 'interrupted');
  assert.equal(bridge.store.getPlan(plan.id).autoWake.triggeredGeneration, 2);
  assert.equal(bridge.store.getPlan(plan.id).autoWake.armed, false);

  // 4. Sidecar UI bridge codex_worker_send AFTER settled MUST NOT arm main-chat auto-wake
  bridge.store.upsertWorkerState(plan.id, 'w1', { status: 'completed', threadId: '00000000-1111-4222-8333-000000000001' });
  const sidecarSend = await bridge.handleToolCall({
    name: 'codex_worker_send',
    arguments: { planId: plan.id, workerName: 'w1', message: 'Sidecar manual followup' },
    conversationId: cid,
  });
  // Even if worker send ran or errored (no real codex binary), Sidecar bridge never arms autoWake
  assert.notEqual(sidecarSend.structuredContent?.autoWakeAvailable, true);
  assert.equal(bridge.store.getPlan(plan.id).autoWake.armed, false);

  // 5. Closing Sidecar marks heartbeat stopped -> offline fallback sets autoWakeAvailable=false
  await bridge.close();
  assert.equal(preStore.isSidecarAutoWakeAlive().alive, false, 'Stopped Sidecar heartbeat must report alive=false');
  const runOffline = await mcp.call('codex_swarm_run', { conversationId: cid, planId: plan.id });
  assert.equal(runOffline.structuredContent.autoWakeAvailable, false);
});

// ============================================================================
// 10. v2.7.4 Per-Worker State-Change Edge Cases (Failure/Retry, Coalescing,
//     Sidecar UI Stop vs Coordinator Stop, Mid-Run Follow-Up Preservation)
// ============================================================================
test('v2.7.4 edge cases: failure->retry re-wake, simultaneous coalescing, Sidecar UI stop wakes once, Coordinator stop avoids self-echo, mid-run follow-up preserves unnotified sibling', async (t) => {
  const dir = makeTempDir(t, 'v274-edge');
  const dataDir = path.join(dir, 'data');
  const cachePath = makeFakeModelsCache(dir);
  const { createCodexSwarmServer } = await loadSrc('server');
  const { PlanAutoWakeManager, createCodexSwarmSidecarBridge } = await loadSidecar();
  const cid = 'conv-v274-edge';

  const sentWakes = [];
  const bridge = await createCodexSwarmSidecarBridge({
    dataDir,
    modelsCachePath: cachePath,
    enableAutoWake: false,
    disableScheduler: true,
  });
  const manager = new PlanAutoWakeManager({
    store: bridge.store,
    watcher: null,
    scanIntervalMs: 60_000,
    sendMessageFn: async (conversationId, message, opts) => {
      sentWakes.push({ conversationId, message, opts });
    },
  });
  t.after(async () => {
    manager.close();
    await bridge.close();
  });

  const mcpSrv = createCodexSwarmServer({
    dataDir,
    modelsCachePath: cachePath,
    disableScheduler: true,
    createCodexClient: () => ({
      startThread: () => ({ id: 't-edge', runStreamed: async () => ({ events: (async function* () {})() }) }),
      resumeThread: () => ({ id: 't-edge', runStreamed: async () => ({ events: (async function* () {})() }) }),
    }),
  });
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'v274-edge-client', version: '2.7.4' });
  await mcpSrv.server.connect(sT);
  await mcpClient.connect(cT);
  t.after(async () => {
    await mcpSrv.runner.shutdownAll().catch(() => {});
    await mcpClient.close().catch(() => {});
    await mcpSrv.server.close().catch(() => {});
    await cT.close().catch(() => {});
    await sT.close().catch(() => {});
  });

  // Scenario A: 3 workers — failure wakes immediately, retry-and-fail-again re-wakes with new finishedAt,
  // then 2 workers finishing together coalesce into ONE single wake!
  const planA = bridge.store.createPlan({
    conversationId: cid,
    swarmTitle: 'Failure Retry & Coalesce Plan',
    goal: 'Test partial failure wake, retry re-wake, and coalescing',
    cwd: dir,
    approvalMode: 'auto',
    workers: [
      { name: 'auditor', role: 'auditor', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Audit' },
      { name: 'ui', role: 'verifier', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'UI' },
      { name: 'e2e', role: 'tester', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'E2E' },
    ],
  });
  bridge.store.markPlanLaunched(planA.id);
  for (const name of ['auditor', 'ui', 'e2e']) {
    bridge.store.upsertWorkerState(planA.id, name, {
      status: 'running',
      ownerInstanceId: 'live-owner',
      ownerPid: process.pid,
      heartbeatAt: new Date().toISOString(),
    });
  }
  bridge.store.armPlanAutoWake(planA.id, { reason: 'launch' });

  // 1) auditor fails -> immediate wake #1 (partial)
  bridge.store.upsertWorkerState(planA.id, 'auditor', {
    status: 'failed',
    error: 'flagged for possible cybersecurity risk',
    finishedAt: '2026-12-07T13:55:10.000Z',
  });
  await manager.scanNow();
  assert.equal(sentWakes.length, 1);
  assert.match(sentWakes[0].message, /@auditor/);
  assert.match(sentWakes[0].message, /失败|failed/);
  assert.match(sentWakes[0].message, /仍有 2 个运行中|2 still running/);
  assert.equal(bridge.store.getPlan(planA.id).autoWake.armed, true);

  // 2) auditor is retried (running -> clears finishedAt) and fails AGAIN with new finishedAt -> wake #2!
  bridge.store.upsertWorkerState(planA.id, 'auditor', {
    status: 'running',
    ownerInstanceId: 'live-owner',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
  });
  assert.equal(bridge.store.getWorkerState(planA.id, 'auditor').finishedAt, null);
  bridge.store.upsertWorkerState(planA.id, 'auditor', {
    status: 'failed',
    error: 'flagged again',
    finishedAt: '2026-12-07T13:56:08.000Z',
  });
  await manager.scanNow();
  assert.equal(sentWakes.length, 2, 'Retry failing again with new finishedAt must re-wake');
  assert.match(sentWakes[1].message, /@auditor/);

  // 3) Mid-run follow-up on auditor while `ui` ALSO just finished right before armPlanAutoWake:
  // `ui` (never notified yet) MUST be preserved as unnotified and still wake!
  bridge.store.upsertWorkerState(planA.id, 'auditor', {
    status: 'running',
    ownerInstanceId: 'live-owner',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
  });
  bridge.store.upsertWorkerState(planA.id, 'ui', {
    status: 'completed',
    finishedAt: '2026-12-07T13:57:00.000Z',
  });
  bridge.store.armPlanAutoWake(planA.id, { reason: 'followup', forceBump: true });
  await manager.scanNow();
  assert.equal(sentWakes.length, 3, 'Unnotified sibling ui must still wake after mid-run follow-up arm');
  assert.match(sentWakes[2].message, /@ui/);
  assert.equal(bridge.store.getPlan(planA.id).autoWake.armed, true);

  // 4) Remaining 2 workers (auditor + e2e) finish together before next scan -> coalesced into ONE final wake!
  bridge.store.upsertWorkerState(planA.id, 'auditor', {
    status: 'completed',
    finishedAt: '2026-12-07T13:58:00.000Z',
  });
  bridge.store.upsertWorkerState(planA.id, 'e2e', {
    status: 'completed',
    finishedAt: '2026-12-07T13:58:01.000Z',
  });
  await manager.scanNow();
  assert.equal(sentWakes.length, 4, 'Simultaneous completions must coalesce into one final wake');
  assert.match(sentWakes[3].message, /@auditor/);
  assert.match(sentWakes[3].message, /@e2e/);
  assert.match(sentWakes[3].message, /已全部结束|plan settled/);
  assert.equal(bridge.store.getPlan(planA.id).autoWake.armed, false);

  // Scenario B: User clicks Stop All in Sidecar UI (isSidecarBridge=true) -> wakes main agent ONCE and disarms!
  const planB = bridge.store.createPlan({
    conversationId: cid,
    swarmTitle: 'Sidecar UI Stop Wake Plan',
    goal: 'User stop in Sidecar wakes main agent once',
    cwd: dir,
    approvalMode: 'auto',
    workers: [
      { name: 'b1', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'B1' },
      { name: 'b2', role: 'verifier', model: 'gpt-5.3-codex', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'B2' },
    ],
  });
  bridge.store.markPlanLaunched(planB.id);
  bridge.store.upsertWorkerState(planB.id, 'b1', { status: 'running', ownerInstanceId: 'other', ownerPid: 999998 });
  bridge.store.upsertWorkerState(planB.id, 'b2', { status: 'running', ownerInstanceId: 'other', ownerPid: 999998 });
  bridge.store.armPlanAutoWake(planB.id, { reason: 'launch' });

  const uiStopRes = await bridge.handleToolCall({
    name: 'codex_worker_stop',
    arguments: { planId: planB.id },
    conversationId: cid,
  });
  assert.equal(uiStopRes.isError, false);
  assert.equal(bridge.store.getPlan(planB.id).autoWake.armed, true, 'Sidecar UI stop must keep armed so main agent gets woken once');
  await manager.scanNow();
  assert.equal(sentWakes.length, 5, 'Sidecar UI stop must wake main agent once with cancelled state');
  assert.match(sentWakes[4].message, /@b1/);
  assert.match(sentWakes[4].message, /@b2/);
  assert.equal(bridge.store.getPlan(planB.id).autoWake.armed, false);

  // Scenario C: Main Coordinator itself calls codex_worker_stop -> no redundant self-echo wake!
  const planC = bridge.store.createPlan({
    conversationId: cid,
    swarmTitle: 'Coordinator Self-Stop Plan',
    goal: 'Coordinator stop must not echo back to itself',
    cwd: dir,
    approvalMode: 'auto',
    workers: [
      { name: 'c1', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'C1' },
    ],
  });
  bridge.store.markPlanLaunched(planC.id);
  bridge.store.upsertWorkerState(planC.id, 'c1', { status: 'running', ownerInstanceId: 'other', ownerPid: 999997 });
  bridge.store.armPlanAutoWake(planC.id, { reason: 'launch' });

  const coordStopRes = await mcpClient.callTool({
    name: 'codex_worker_stop',
    arguments: { conversationId: cid, planId: planC.id },
  });
  assert.ok(!coordStopRes.isError);
  assert.equal(bridge.store.getPlan(planC.id).autoWake.armed, false, 'Coordinator stop of all workers must disarm cleanly');
  await manager.scanNow();
  assert.equal(sentWakes.length, 5, 'Coordinator self-stop must NOT trigger redundant self-echo wake');
});

// ============================================================================
// 11. v2.7.4 History Bar De-Noising, Per-Worker Resumability & Follow-Up UX
// ============================================================================
test('v2.7.4 UI/Backend: i18n parity, hardened resumability (policy block / offline UUID / workdir), de-noised history bar, per-worker follow-up focus & 320/420 dark/light AA', async (t) => {
  // 1. i18n 100% key and {var} placeholder parity between zh-CN and en
  const { DICTIONARIES } = await import(pathToFileURL(path.join(root, 'ui-src/i18n.js')).href);
  const zhKeys = Object.keys(DICTIONARIES['zh-CN']).sort();
  const enKeys = Object.keys(DICTIONARIES.en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh-CN and en i18n dictionaries must have identical key sets');
  const extractVars = (str) => [...String(str || '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of zhKeys) {
    assert.deepEqual(
      extractVars(DICTIONARIES['zh-CN'][key]),
      extractVars(DICTIONARIES.en[key]),
      `i18n placeholders mismatch for key "${key}"`,
    );
  }

  // 2. Backend resumability hardening (offline mock UUIDs, policy block, workdir removal, reclaimed)
  const dir = makeTempDir(t, 'v274-resumability');
  const dataDir = path.join(dir, 'data');
  const liveCwd = path.join(dir, 'live-repo');
  const goneCwd = path.join(dir, 'removed-repo');
  fs.mkdirSync(liveCwd, { recursive: true });
  const cachePath = makeFakeModelsCache(dir);
  const { inspectWorkerResumability, isWorkerStateResumable } = await loadSrc('store');
  const { createCodexSwarmSidecarBridge } = await loadSidecar();

  const bridge = await createCodexSwarmSidecarBridge({
    dataDir,
    modelsCachePath: cachePath,
    enableAutoWake: false,
    disableScheduler: true,
  });
  t.after(async () => {
    await bridge.close();
  });

  const cid = 'conv-v274-resumable';
  const plan = bridge.store.createPlan({
    conversationId: cid,
    swarmTitle: 'Mixed Outcome Audit',
    goal: 'Verify accurate per-worker resumability & policy block handling',
    cwd: liveCwd,
    approvalMode: 'auto',
    workers: [
      { name: 'w-ok', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Review' },
      { name: 'w-policy', role: 'auditor', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Audit' },
      { name: 'w-fail-retry', role: 'tester', model: 'gpt-5.3-codex', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'Test' },
      { name: 'w-reclaimed', role: 'verifier', model: 'gpt-5.3-codex', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'Verify' },
      { name: 'w-gone-dir', role: 'coder', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'workspace-write', task: 'Code' },
      { name: 'w-nothread', role: 'docs', model: 'gpt-5.3-codex', reasoningEffort: 'low', workspace: 'inherit', sandbox: 'read-only', task: 'Docs' },
    ],
  });
  bridge.store.markPlanLaunched(plan.id);
  bridge.store.upsertWorkerState(plan.id, 'w-ok', {
    status: 'completed',
    threadId: '00000000-1111-4222-8333-000000000101',
    workingDirectory: liveCwd,
    turns: [{ turnIndex: 1, response: 'All checks green' }],
  });
  bridge.store.upsertWorkerState(plan.id, 'w-policy', {
    status: 'failed',
    threadId: '00000000-1111-4222-8333-000000000102',
    workingDirectory: liveCwd,
    error: 'This content was flagged for possible cybersecurity risk. Apply for Daybreak access before retrying.',
    turns: [{ turnIndex: 1, status: 'failed', error: 'This content was flagged for possible cybersecurity risk.' }],
  });
  bridge.store.upsertWorkerState(plan.id, 'w-fail-retry', {
    status: 'failed',
    threadId: '00000000-1111-4222-8333-000000000103',
    workingDirectory: liveCwd,
    error: 'Unit test assertion failed',
    turns: [{ turnIndex: 1, status: 'failed', error: 'Unit test assertion failed' }],
  });
  bridge.store.upsertWorkerState(plan.id, 'w-reclaimed', {
    status: 'completed',
    threadId: '00000000-1111-4222-8333-000000000104',
    workingDirectory: liveCwd,
    sessionReclaimedAt: '2026-12-07T10:00:00.000Z',
    turns: [{ turnIndex: 1, response: 'Old result' }],
  });
  bridge.store.upsertWorkerState(plan.id, 'w-gone-dir', {
    status: 'completed',
    threadId: '00000000-1111-4222-8333-000000000105',
    workingDirectory: goneCwd,
    turns: [{ turnIndex: 1, response: 'Removed dir result' }],
  });
  bridge.store.upsertWorkerState(plan.id, 'w-nothread', {
    status: 'failed',
    workingDirectory: liveCwd,
    error: 'Spawn failed before thread started',
    turns: [],
  });

  // Direct store helper verification (offline mock UUIDs must remain resumable!)
  assert.equal(isWorkerStateResumable(bridge.store.getWorkerState(plan.id, 'w-ok')), true);
  assert.deepEqual(
    inspectWorkerResumability(bridge.store.getWorkerState(plan.id, 'w-policy')),
    { resumable: false, reason: 'policy_blocked', workingDirResumable: true, policyBlocked: true },
  );
  assert.equal(isWorkerStateResumable(bridge.store.getWorkerState(plan.id, 'w-fail-retry')), true);
  assert.equal(inspectWorkerResumability(bridge.store.getWorkerState(plan.id, 'w-reclaimed')).reason, 'session_reclaimed');
  assert.equal(inspectWorkerResumability(bridge.store.getWorkerState(plan.id, 'w-gone-dir')).reason, 'workdir_removed');
  assert.equal(inspectWorkerResumability(bridge.store.getWorkerState(plan.id, 'w-nothread')).reason, 'no_thread');

  // Server dashboard summary must accurately count ONLY genuinely resumable workers (w-ok + w-fail-retry = 2/6)
  const dashRes = await bridge.handleToolCall({
    name: 'app_get_dashboard_state',
    arguments: { surface: 'aux_pane', conversationId: cid, planId: plan.id },
    conversationId: cid,
  });
  assert.equal(dashRes.isError, false);
  const summary = dashRes.structuredContent.conversationPlans.find((p) => p.id === plan.id);
  assert.equal(summary.workerCount, 6);
  assert.equal(summary.resumableCount, 2, 'only genuinely resumable workers (w-ok & w-fail-retry) count');
  assert.equal(summary.policyBlockedCount, 1);
  assert.equal(summary.hasResumableThread, true);
  assert.equal(summary.memoryState, 'resumable');
  const enrichedGone = dashRes.structuredContent.workerStates.find((w) => w.workerName === 'w-gone-dir');
  assert.equal(enrichedGone.workingDirResumable, false);
  assert.equal(enrichedGone.resumableReason, 'workdir_removed');
  const enrichedPolicy = dashRes.structuredContent.workerStates.find((w) => w.workerName === 'w-policy');
  assert.equal(enrichedPolicy.policyBlocked, true);
  assert.equal(enrichedPolicy.resumable, false);

  // 3. Browser UI regression: failed/interrupted turns, neutral partial count, per-worker follow-up focus & 320/420 dark/light AA
  const browser = await getBrowser();
  const convPlans = [
    {
      id: 'turn-3-failed',
      conversationId: cid,
      swarmTitle: 'Failed Partial Turn',
      status: 'launched',
      executed: true,
      workerCount: 5,
      completedCount: 2,
      failedCount: 3,
      runningCount: 0,
      resumableCount: 1,
      policyBlockedCount: 1,
      hasResumableThread: true,
      memoryState: 'resumable',
      createdAt: '2026-12-07T03:00:00.000Z',
    },
    {
      id: 'turn-2-interrupted',
      conversationId: cid,
      swarmTitle: 'Interrupted Turn',
      status: 'launched',
      executed: true,
      workerCount: 2,
      completedCount: 1,
      failedCount: 1,
      runningCount: 0,
      resumableCount: 2,
      hasResumableThread: true,
      memoryState: 'resumable',
      createdAt: '2026-12-07T02:00:00.000Z',
    },
    {
      id: 'turn-1-archived',
      conversationId: cid,
      swarmTitle: 'Archived Turn',
      status: 'launched',
      executed: true,
      workerCount: 1,
      completedCount: 1,
      failedCount: 0,
      runningCount: 0,
      resumableCount: 0,
      hasResumableThread: false,
      memoryState: 'archived',
      createdAt: '2026-12-07T01:00:00.000Z',
    },
  ];
  const makeUiSnapshot = (planId, locale = 'zh-CN') => {
    if (planId === 'turn-1-archived') {
      return snapshot({
        surface: 'aux_pane',
        boundConversationId: cid,
        unboundSession: false,
        settings: { locale },
        effectiveSettings: { locale },
        globalSettings: { locale },
        catalog: modelsCatalog,
        conversationPlans: convPlans,
        recentPlans: convPlans,
        activePlan: {
          id: 'turn-1-archived',
          conversationId: cid,
          swarmTitle: 'Archived Turn',
          goal: 'Archived turn goal',
          status: 'launched',
          workers: [{ name: 'w-old', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'medium', workspace: 'inherit', task: 'Old' }],
        },
        workerStates: [
          { workerName: 'w-old', status: 'completed', threadId: 't-old', sessionReclaimedAt: '2026-12-07T01:30:00.000Z', turns: [{ turnIndex: 1, response: 'Done' }], recentEvents: [] },
        ],
      });
    }
    return snapshot({
      surface: 'aux_pane',
      boundConversationId: cid,
      unboundSession: false,
      settings: { locale },
      effectiveSettings: { locale },
      globalSettings: { locale },
      catalog: modelsCatalog,
      conversationPlans: convPlans,
      recentPlans: convPlans,
      activePlan: {
        id: 'turn-3-failed',
        conversationId: cid,
        swarmTitle: 'Failed Partial Turn',
        goal: 'Inspect failed turn UX',
        status: 'launched',
        workers: [
          { name: 'w-ok', role: 'reviewer', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Review' },
          { name: 'w-policy', role: 'auditor', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Audit' },
          { name: 'w-reclaimed', role: 'verifier', model: 'gpt-5.3-codex', reasoningEffort: 'medium', workspace: 'inherit', sandbox: 'read-only', task: 'Verify' },
          { name: 'w-gone-dir', role: 'coder', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'branch', sandbox: 'workspace-write', task: 'Code' },
          { name: 'w-nothread', role: 'docs', model: 'gpt-5.3-codex', reasoningEffort: 'low', workspace: 'inherit', sandbox: 'read-only', task: 'Docs' },
        ],
      },
      workerStates: [
        { workerName: 'w-ok', status: 'completed', threadId: '00000000-1111-4222-8333-000000000201', turns: [{ turnIndex: 1, response: 'OK output' }], recentEvents: [] },
        { workerName: 'w-policy', status: 'failed', threadId: '00000000-1111-4222-8333-000000000202', error: 'This content was flagged for possible cybersecurity risk.', turns: [{ turnIndex: 1, status: 'failed', error: 'This content was flagged for possible cybersecurity risk.' }], recentEvents: [] },
        { workerName: 'w-reclaimed', status: 'completed', threadId: '00000000-1111-4222-8333-000000000203', sessionReclaimedAt: '2026-12-07T03:05:00.000Z', turns: [{ turnIndex: 1, response: 'Reclaimed' }], recentEvents: [] },
        { workerName: 'w-gone-dir', status: 'failed', threadId: '00000000-1111-4222-8333-000000000204', workingDirResumable: false, resumable: false, resumableReason: 'workdir_removed', turns: [{ turnIndex: 1, status: 'failed', error: 'Dir removed' }], recentEvents: [] },
        { workerName: 'w-nothread', status: 'failed', error: 'No thread started', turns: [], recentEvents: [] },
      ],
    });
  };

  let curPlanId = 'turn-3-failed';
  const host = await openApp({
    htmlPath: appHtmlPath,
    locale: 'zh-CN',
    theme: 'dark',
    viewport: { width: 420, height: 860 },
    browser,
    toolResult: { structuredContent: { conversationId: cid, planId: 'turn-3-failed' } },
    onTool: async (_name, args) => {
      if (args?.planId) curPlanId = args.planId;
      return makeUiSnapshot(curPlanId, 'zh-CN');
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, []);
  });

  const { frame } = host;
  await frame.locator('#conv-plan-bar').waitFor({ state: 'visible' });
  assert.match(await frame.locator('#lbl-conv-plan-picker').textContent(), /历史 · 共 3 轮/);

  // Failed turn must NEVER get a bright green .is-resumable badge; must show neutral partial count "1/5 可续聊"
  const badgeCls = await frame.locator('#conv-turn-badge').getAttribute('class');
  assert.equal(badgeCls.includes('is-resumable'), false, `failed turn must NOT show bright green is-resumable badge: ${badgeCls}`);
  assert.equal(badgeCls.includes('is-partial'), true, `partial resumable turn must show neutral is-partial badge: ${badgeCls}`);
  assert.equal((await frame.locator('#conv-turn-badge').textContent()).trim(), '1/5 可续聊');

  // Dropdown options for failed/interrupted turns must NOT append "可续聊"
  const optFailed = await frame.locator('#conv-plan-select option[value="turn-3-failed"]').textContent();
  const optInterrupted = await frame.locator('#conv-plan-select option[value="turn-2-interrupted"]').textContent();
  const optArchived = await frame.locator('#conv-plan-select option[value="turn-1-archived"]').textContent();
  assert.doesNotMatch(optFailed, /可续聊/, `failed dropdown option must not append 可续聊: ${optFailed}`);
  assert.doesNotMatch(optInterrupted, /可续聊/, `interrupted dropdown option must not append 可续聊: ${optInterrupted}`);
  assert.match(optArchived, /已归档/);

  // Verify #conv-plan-bar is visually de-noised (no loud purple --iris-soft background)
  const barStyle = await frame.locator('#conv-plan-bar').evaluate((el) => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, border: cs.borderColor };
  });
  assert.equal(/128,\s*82,\s*255/.test(barStyle.bg), false, `conv-plan-bar must NOT use purple iris background, got: ${barStyle.bg}`);
  assert.equal(/128,\s*82,\s*255/.test(barStyle.border), false, `conv-plan-bar must NOT use purple iris border, got: ${barStyle.border}`);

  // Overview tab: follow-up shortcut on w-ok + restricted tag on w-policy
  const ovFollowupBtn = frame.locator('#pane-overview button[data-followup-worker="w-ok"]');
  await ovFollowupBtn.waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#pane-overview button[data-followup-worker="w-policy"]').count(), 0);
  assert.match(await frame.locator('#pane-overview .thread-resume-tag.is-restricted').first().textContent(), /策略受限/);

  // Members tab: per-worker follow-up shortcut vs non-resumable reason pills
  await frame.locator('[data-subview="workers"]').click();
  await frame.locator('#pane-members button[data-followup-worker="w-ok"]').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#pane-members button[data-followup-worker="w-policy"]').count(), 0);
  assert.equal(await frame.locator('#pane-members button[data-followup-worker="w-reclaimed"]').count(), 0);
  assert.equal(await frame.locator('#pane-members button[data-followup-worker="w-gone-dir"]').count(), 0);
  assert.equal(await frame.locator('#pane-members button[data-followup-worker="w-nothread"]').count(), 0);
  assert.match(await frame.locator('#pane-members .member-status-tag.is-restricted').first().textContent(), /策略受限/);

  // Expand each non-resumable member card to verify explicit reason pill
  for (const [name, reason, expectedText] of [
    ['w-policy', 'policy_blocked', /平台安全策略拦截/],
    ['w-reclaimed', 'session_reclaimed', /会话已回收/],
    ['w-gone-dir', 'workdir_removed', /工作树或目录已移除/],
    ['w-nothread', 'no_thread', /无线程记录/],
  ]) {
    await frame.locator(`#pane-members [data-toggle-member="${name}"]`).click();
    const pill = frame.locator(`#pane-members [data-non-resumable-reason="${reason}"]`);
    await pill.waitFor({ state: 'visible' });
    assert.match(await pill.textContent(), expectedText);
  }

  // Click Follow up on w-ok -> must NOT expand w-ok accordion, MUST jump to Feed @w-ok & focus #native-composer-input!
  assert.equal(await frame.locator('#pane-members [data-toggle-member="w-ok"]').getAttribute('aria-expanded'), 'false');
  await frame.locator('#pane-members button[data-followup-worker="w-ok"]').click();
  await frame.locator('#pane-feed').waitFor({ state: 'visible' });
  await frame.locator('#native-composer-input:focus').waitFor({ timeout: 3000 });
  const activeFilter = await frame.locator('.bf-pill.is-worker-active').getAttribute('data-bf');
  assert.equal(activeFilter, 'w-ok', 'clicking 追问 must switch feed filter directly to the clicked worker');
  // Switching back to Members verifies clicking 追问 did not bubble and toggle the card accordion
  await frame.locator('[data-subview="workers"]').click();
  assert.equal(await frame.locator('#pane-members [data-toggle-member="w-ok"]').getAttribute('aria-expanded'), 'false');

  // Verify policy-blocked worker shows safety policy hint in Feed composer
  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('[data-bf="w-policy"]').click();
  assert.match(await frame.locator('#composer-hint').textContent(), /平台安全策略拦截/);
  // Verify workdir-removed worker disables Feed composer with explicit reason
  await frame.locator('[data-bf="w-gone-dir"]').click();
  assert.equal(await frame.locator('#native-composer-input').isDisabled(), true);
  assert.match(await frame.locator('#composer-hint').textContent(), /工作树或目录已移除/);

  // 4. 320px & 420px x dark & light overflow + WCAG AA contrast matrix across Overview & Members
  const compositeOver = (rgba, bgRgb) => {
    const a = rgba[3] ?? 1;
    return [
      Math.round(rgba[0] * a + bgRgb[0] * (1 - a)),
      Math.round(rgba[1] * a + bgRgb[1] * (1 - a)),
      Math.round(rgba[2] * a + bgRgb[2] * (1 - a)),
    ];
  };
  for (const theme of ['dark', 'light']) {
    const baseRgb = theme === 'dark' ? [12, 12, 15] : [246, 247, 251];
    for (const width of [320, 420]) {
      const mHost = await openApp({
        htmlPath: appHtmlPath,
        locale: 'en',
        theme,
        viewport: { width, height: 840 },
        browser,
        toolResult: { structuredContent: { conversationId: cid, planId: 'turn-3-failed' } },
        onTool: async () => makeUiSnapshot('turn-3-failed', 'en'),
      });
      try {
        const mf = mHost.frame;
        await mf.locator('#conv-plan-bar').waitFor({ state: 'visible' });
        assert.match(await mf.locator('#lbl-conv-plan-picker').textContent(), /History · 3 turns/);
        assert.equal((await mf.locator('#conv-turn-badge').textContent()).trim(), '1/5 resumable');

        // Overview overflow & contrast
        const ovMetrics = await mf.evaluate(() => {
          const readColors = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const cs = getComputedStyle(el);
            return { fg: cs.color, bg: cs.backgroundColor };
          };
          return {
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            label: readColors('#lbl-conv-plan-picker'),
            badge: readColors('#conv-turn-badge'),
          };
        });
        assert.ok(ovMetrics.overflow <= 1, `Overview overflow=${ovMetrics.overflow} at ${width}px ${theme}`);
        const labelRatio = contrastRatioRgb(parseColorRgba(ovMetrics.label.fg), baseRgb);
        assert.ok(labelRatio >= 4.5, `history label AA contrast >= 4.5 in ${theme}, got ${labelRatio.toFixed(2)}`);
        const badgeBg = compositeOver(parseColorRgba(ovMetrics.badge.bg), baseRgb);
        const badgeRatio = contrastRatioRgb(parseColorRgba(ovMetrics.badge.fg), badgeBg);
        assert.ok(badgeRatio >= 4.5, `history badge AA contrast >= 4.5 in ${theme}, got ${badgeRatio.toFixed(2)}`);

        // Members overflow & follow-up button contrast
        await mf.locator('[data-subview="workers"]').click();
        await mf.locator('#pane-members button[data-followup-worker="w-ok"]').waitFor({ state: 'visible' });
        const memMetrics = await mf.evaluate(() => {
          const btn = document.querySelector('#pane-members button[data-followup-worker="w-ok"]');
          const cs = btn ? getComputedStyle(btn) : null;
          return {
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            btnFg: cs?.color || '',
            btnBg: cs?.backgroundColor || '',
          };
        });
        assert.ok(memMetrics.overflow <= 1, `Members overflow=${memMetrics.overflow} at ${width}px ${theme}`);
        const btnBg = compositeOver(parseColorRgba(memMetrics.btnBg), baseRgb);
        const btnRatio = contrastRatioRgb(parseColorRgba(memMetrics.btnFg), btnBg);
        assert.ok(btnRatio >= 4.5, `follow-up button AA contrast >= 4.5 in ${theme}, got ${btnRatio.toFixed(2)}`);
      } finally {
        await mHost.close();
      }
    }
  }
});
