import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isolateGitEnvironment } from './helpers/git-environment.mjs';

isolateGitEnvironment();
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.SWARM_E2E_ROOT || path.join(here, '..'));
const loadSrc = name => import(pathToFileURL(path.join(root, 'src', name + '.mjs')).href);
const loadHook = name => import(pathToFileURL(path.join(root, 'hooks', name + '.mjs')).href);
const loadUiSrc = name => import(pathToFileURL(path.join(root, 'ui-src', name + '.js')).href);

const {
  CodexSwarmRunner,
  normalizeErrorText,
  prepareWorkerWorkspace,
  stripShellWrapper: stripBackendShellWrapper,
  summarizeSdkEvent,
} = await loadSrc('codex-runner');
const {
  buildCompactLogEntries,
  buildWorkerTurnsViewModel,
  errorBodiesMatch,
  normalizeErrorMessage,
  parseEventsToSteps,
  stripShellWrapper: stripUiShellWrapper,
} = await loadUiSrc('feed-utils');
const { normalizeAvatarStatus } = await loadUiSrc('bee-avatars');
const { formatDurationMs, t: translateUi } = await loadUiSrc('i18n');
const { CodexResourceReclaimer } = await loadSrc('reclaimer');
const { CodexSwarmStore } = await loadSrc('store');
const { resolveWorkerDraft, sanitizeWorkerName } = await loadSrc('router');
const { extractConversationId } = await loadSrc('server');
const { extractAnswerFromEntry, syncApprovalFromHookPayload } = await loadHook('sync-approval');

const requireFromPlugin = createRequire(path.join(root, 'package.json'));
const { Client } = requireFromPlugin('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = requireFromPlugin('@modelcontextprotocol/sdk/client/stdio.js');

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
  encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(here, prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  return dir;
}

function makeGitRepo(temp, name = 'repo') {
  const repo = path.join(temp, name);
  const cwd = path.join(repo, 'app');
  fs.mkdirSync(cwd, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'E2E');
  git(repo, 'config', 'user.email', 'e2e@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', path.join(temp, 'no-hooks'));
  fs.writeFileSync(path.join(cwd, 'seed.txt'), 'seed\n');
  git(repo, 'add', 'app/seed.txt');
  git(repo, 'commit', '-qm', 'seed');
  return { repo, cwd };
}

function getConfirmedDeadPid() {
  const res = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  assert.ok(res.pid, 'failed to obtain exited child pid');
  return res.pid;
}

async function stdioFixture(t) {
  const dir = fs.mkdtempSync(path.join(here, '.reg-stdio-'));
  let client, serverPid;
  t.after(async () => {
    try {
      await client?.close();
      if (serverPid) {
        assert.throws(() => process.kill(serverPid, 0), { code: 'ESRCH' }, 'stdio server did not exit');
      }
    } finally {
      if (serverPid) {
        try { process.kill(serverPid, 'SIGKILL'); } catch {}
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
  const home = path.join(dir, 'home');
  const codex = path.join(home, '.codex');
  const data = path.join(dir, 'data');
  fs.mkdirSync(codex, { recursive: true });
  const model = slug => ({
    slug,
    default_reasoning_level: 'medium',
    supported_reasoning_levels: ['low', 'medium', 'high'].map(effort => ({ effort })),
    service_tiers: [{ id: 'priority' }],
  });
  fs.writeFileSync(path.join(codex, 'models_cache.json'), JSON.stringify({
    models: [model('fixture-a'), model('fixture-b')],
  }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(dir, 'app-server'), 'process.stdin.resume(); process.exit(0);');
  fs.writeFileSync(path.join(dir, 'delete'), "require('node:fs').appendFileSync('delete.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');");

  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'mcp_config.json'), 'utf8')).mcpServers.codex_swarm;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: manifest.args.map(a => a.replaceAll('${PLUGIN_ROOT}', root).replaceAll('${PLUGIN_DATA}', data)),
    cwd: dir,
    stderr: 'pipe',
    env: {
      CODEX_PATH_OVERRIDE: process.execPath,
      CODEX_HOME: codex,
      HOME: home,
      USERPROFILE: home,
      GIT_CEILING_DIRECTORIES: path.dirname(dir),
    },
  });
  let stderr = '';
  transport.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  client = new Client({ name: 'swarm-reg-test', version: '1' });
  try {
    await client.connect(transport, { timeout: 10000 });
  } catch (error) {
    throw new Error('MCP connection failed: ' + stderr, { cause: error });
  }
  serverPid = transport.pid;

  const raw = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 12000 });
  const call = async (name, args = {}) => {
    const result = await raw(name, args);
    assert.ok(!result.isError, name + ': ' + result.content?.[0]?.text);
    return result.structuredContent;
  };
  await call('codex_set_settings', { autoReclaimEnabled: false, defaultCodexModel: 'fixture-a', defaultCodexEffort: 'high' });
  return { client, call, raw, dir, data };
}

test('P1-2: live heartbeat/PID lease protects running worker across MCP instances', async t => {
  const temp = makeTempDir(t, '.reg-p1-2-');
  const { cwd } = makeGitRepo(temp);
  const storeA = new CodexSwarmStore(path.join(temp, 'data'));
  const plan = storeA.createPlan({
    workers: [
      { name: 'live-worker', workspace: 'branch' },
      { name: 'dead-worker', workspace: 'branch' },
    ],
    cwd,
    conversationId: 'conv-lease',
    approvalMode: 'auto',
  });
  storeA.markPlanLaunched(plan.id);
  const wsLive = prepareWorkerWorkspace({ plan, worker: plan.workers[0], worktreesDir: storeA.worktreesDir });
  const wsDead = prepareWorkerWorkspace({ plan, worker: plan.workers[1], worktreesDir: storeA.worktreesDir });

  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 180_000).toISOString();
  const deadPid = getConfirmedDeadPid();
  const liveSession = '00000000-0000-4000-8000-000000000101';

  storeA.upsertWorkerState(plan.id, 'live-worker', {
    ...wsLive,
    status: 'running',
    threadId: liveSession,
    ownerInstanceId: 'mcp-instance-A',
    ownerPid: process.pid,
    heartbeatAt: nowIso,
  });
  storeA.upsertWorkerState(plan.id, 'dead-worker', {
    ...wsDead,
    status: 'running',
    ownerInstanceId: 'mcp-instance-crashed',
    ownerPid: deadPid,
    heartbeatAt: staleIso,
  });

  // Second MCP instance starts up against the same shared PLUGIN_DATA
  const storeB = new CodexSwarmStore(path.join(temp, 'data'));
  const recovered = storeB.recoverInterruptedWorkers({ ownerInstanceId: 'mcp-instance-B', leaseMs: 60_000 });
  assert.equal(recovered.length, 1, 'only the dead/stale worker should be recovered');
  assert.equal(recovered[0].workerName, 'dead-worker');
  assert.equal(storeB.getWorkerState(plan.id, 'live-worker').status, 'running',
    'live worker owned by another alive MCP instance must stay running');
  assert.equal(storeB.getWorkerState(plan.id, 'dead-worker').status, 'interrupted');

  // Reclaimer on second MCP instance (where activeRuns does NOT contain live-worker) must NOT kill/reclaim it
  const deletedSessions = [];
  const reclaimerB = new CodexResourceReclaimer({
    store: storeB,
    ownerInstanceId: 'mcp-instance-B',
    leaseMs: 60_000,
    deleteSessionFn: uuid => { deletedSessions.push(uuid); return { ok: true }; },
  });
  const { summary } = await reclaimerB.reclaim({
    mode: 'manual',
    planId: plan.id,
    forceAllFinished: true,
    forceDirtyWorktrees: true,
  });
  assert.equal(summary.skippedRunning, 1, 'live remote-instance worker must be counted as running');
  assert.equal(fs.existsSync(wsLive.worktreePath), true, 'live worker worktree must not be deleted');
  assert.deepEqual(deletedSessions, [], 'live worker session must not be deleted');
  assert.equal(fs.existsSync(wsDead.worktreePath), false, 'recovered interrupted worker worktree is reclaimable');

  // Same instance ID restarting DOES recover its own previously running worker
  const sameInstanceRecovered = storeA.recoverInterruptedWorkers({ ownerInstanceId: 'mcp-instance-A', leaseMs: 60_000 });
  assert.equal(sameInstanceRecovered.length, 1);
  assert.equal(sameInstanceRecovered[0].workerName, 'live-worker');
  assert.equal(storeA.getWorkerState(plan.id, 'live-worker').status, 'interrupted');
});

test('P1-4: explicit missing or wrong-conversation planId stays pinned and never falls back to Plan B', async t => {
  const { call, raw, dir } = await stdioFixture(t);
  const w = { name: 'aud', role: 'verifier', workspace: 'inherit', sandbox: 'read-only', task: 'Check' };
  const planB = (await call('codex_plan_create', {
    conversationId: 'room-pinned', swarmTitle: 'Plan B', goal: 'Stay untouched', cwd: dir, workers: [w],
  })).plan;
  const planOther = (await call('codex_plan_create', {
    conversationId: 'room-other', swarmTitle: 'Other Room Plan', goal: 'Isolated', cwd: dir, workers: [w],
  })).plan;

  // Missing explicit planId in room-pinned MUST NOT fall back to planB
  const missingDash = await call('app_get_dashboard_state', {
    conversationId: 'room-pinned', planId: 'plan_does_not_exist',
  });
  assert.equal(missingDash.activePlan, null);
  assert.equal(missingDash.requestedPlanMissing, true);

  const missingApprove = await raw('codex_plan_approve', {
    conversationId: 'room-pinned', planId: 'plan_does_not_exist', decision: 'approve',
  });
  assert.equal(missingApprove.isError, true);
  assert.equal((await call('app_get_plan_status', { planId: planB.id })).status, 'awaiting_approval',
    'Plan B must never be approved when approving a missing planId');

  // Wrong-conversation explicit planId MUST NOT leak or approve across conversations
  const wrongConvDash = await call('app_get_dashboard_state', {
    conversationId: 'room-pinned', planId: planOther.id,
  });
  assert.equal(wrongConvDash.activePlan, null);
  assert.equal(wrongConvDash.requestedPlanMissing, true);

  const wrongConvApprove = await raw('codex_plan_approve', {
    conversationId: 'room-pinned', planId: planOther.id, decision: 'approve',
  });
  assert.equal(wrongConvApprove.isError, true);
  assert.equal((await call('app_get_plan_status', { planId: planOther.id })).status, 'awaiting_approval',
    'wrong-conversation plan must remain awaiting_approval');
});

test('P1-5: dirtyWorktreesOnly removes dirty worktrees without wiping unrelated finished sessions or plan histories', async t => {
  const temp = makeTempDir(t, '.reg-p1-5-');
  const { cwd } = makeGitRepo(temp);
  const store = new CodexSwarmStore(path.join(temp, 'data'));

  const plan1 = store.createPlan({
    workers: [{ name: 'dirty-w', workspace: 'branch' }, { name: 'clean-w', workspace: 'branch' }],
    cwd,
    conversationId: 'conv-1',
    approvalMode: 'auto',
  });
  store.markPlanLaunched(plan1.id);
  const wsDirty = prepareWorkerWorkspace({ plan: plan1, worker: plan1.workers[0], worktreesDir: store.worktreesDir });
  const wsClean = prepareWorkerWorkspace({ plan: plan1, worker: plan1.workers[1], worktreesDir: store.worktreesDir });
  fs.writeFileSync(path.join(wsDirty.workingDirectory, 'uncommitted.txt'), 'dirty\n');

  const oldTs = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  store.upsertWorkerState(plan1.id, 'dirty-w', {
    ...wsDirty, status: 'completed', finishedAt: oldTs, threadId: '00000000-0000-4000-8000-000000000201',
  });
  store.upsertWorkerState(plan1.id, 'clean-w', {
    ...wsClean, status: 'completed', finishedAt: oldTs, threadId: '00000000-0000-4000-8000-000000000202',
  });

  const plan2 = store.createPlan({
    workers: [{ name: 'unrelated', workspace: 'branch' }],
    cwd,
    conversationId: 'conv-2',
    approvalMode: 'auto',
  });
  store.markPlanLaunched(plan2.id);
  const wsUnrelated = prepareWorkerWorkspace({ plan: plan2, worker: plan2.workers[0], worktreesDir: store.worktreesDir });
  store.upsertWorkerState(plan2.id, 'unrelated', {
    ...wsUnrelated, status: 'completed', finishedAt: oldTs, threadId: '00000000-0000-4000-8000-000000000203',
  });

  const deletedSessions = [];
  const reclaimer = new CodexResourceReclaimer({
    store,
    deleteSessionFn: uuid => { deletedSessions.push(uuid); return { ok: true }; },
  });

  const { summary } = await reclaimer.reclaim({
    mode: 'manual',
    dirtyWorktreesOnly: true,
    forceDirtyWorktrees: true,
  });

  assert.equal(summary.reclaimedWorktrees, 1, 'only the dirty worktree should be removed');
  assert.equal(summary.reclaimedSessions, 0, 'dirtyWorktreesOnly must not delete Codex sessions');
  assert.equal(summary.reclaimedPlans, 0, 'dirtyWorktreesOnly must not prune plan histories');
  assert.deepEqual(deletedSessions, []);
  assert.equal(fs.existsSync(wsDirty.worktreePath), false, 'dirty worktree must be removed');
  assert.equal(fs.existsSync(wsClean.worktreePath), true, 'clean worktree must remain untouched');
  assert.equal(fs.existsSync(wsUnrelated.worktreePath), true, 'unrelated plan worktree must remain untouched');
  assert.ok(store.getPlan(plan1.id), 'plan1 history must remain intact');
  assert.ok(store.getPlan(plan2.id), 'plan2 history must remain intact');
  assert.equal(store.getWorkerState(plan1.id, 'dirty-w').sessionReclaimedAt || null, null);
  assert.equal(store.getWorkerState(plan2.id, 'unrelated').sessionReclaimedAt || null, null);
});

test('P1-6: stopWorkers timeout keeps stopping status and refuses dirty worktree deletion unless forced after exit', { timeout: 20_000 }, async t => {
  const temp = fs.mkdtempSync(path.join(here, '.reg-p1-6-'));
  const { cwd } = makeGitRepo(temp);
  const store = new CodexSwarmStore(path.join(temp, 'data'));
  const plan = store.createPlan({
    workers: [
      { name: 'stubborn', workspace: 'branch', model: 'm', reasoningEffort: 'high', task: 'Hang on stop' },
      { name: 'cooperative', workspace: 'branch', model: 'm', reasoningEffort: 'high', task: 'Exit on stop' },
    ],
    cwd,
    conversationId: 'conv-stop',
    approvalMode: 'auto',
  });

  const stubbornStarted = Promise.withResolvers();
  const releaseStubborn = Promise.withResolvers();
  const coopStarted = Promise.withResolvers();

  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: () => ({
      startThread: () => ({
        runStreamed: async (prompt, { signal }) => {
          if (prompt.includes('Hang on stop')) {
            stubbornStarted.resolve();
            // Intentionally ignore abort signal so stopWorkers' 4s wait times out
            await releaseStubborn.promise;
            return { events: (async function* () {})() };
          }
          coopStarted.resolve();
          return {
            events: (async function* () {
              await new Promise((_, reject) => {
                if (signal?.aborted) return reject(signal.reason || new Error('Aborted'));
                signal?.addEventListener('abort', () => reject(signal.reason || new Error('Aborted')), { once: true });
              });
            })(),
          };
        },
      }),
    }),
  });

  t.after(async () => {
    try {
      releaseStubborn.resolve();
      await runner.shutdownAll();
    } finally {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  runner.startPlan(plan.id);
  await Promise.all([stubbornStarted.promise, coopStarted.promise]);

  const stStubborn = store.getWorkerState(plan.id, 'stubborn');
  const stCoop = store.getWorkerState(plan.id, 'cooperative');
  assert.ok(stStubborn.worktreePath && fs.existsSync(stStubborn.worktreePath));
  assert.ok(stCoop.worktreePath && fs.existsSync(stCoop.worktreePath));
  fs.writeFileSync(path.join(stStubborn.workingDirectory, 'wip.txt'), 'unsaved stubborn\n');
  fs.writeFileSync(path.join(stCoop.workingDirectory, 'wip.txt'), 'unsaved coop\n');

  // 1. Timeout on stubborn worker -> status must stay 'stopping', worktree MUST NOT be deleted even with force
  const stopStubborn = await runner.stopWorkers(plan.id, {
    workerName: 'stubborn',
    cleanupWorktree: true,
    forceDirtyWorktrees: true,
  });
  assert.equal(stopStubborn.stopped[0].status, 'stopping');
  assert.equal(store.getWorkerState(plan.id, 'stubborn').status, 'stopping',
    'timed-out stop must persist stopping, never cancelled');
  assert.equal(fs.existsSync(stStubborn.worktreePath), true,
    'worktree must never be deleted while child process is still alive');

  // 2. Cooperative exit + cleanupWorktree without forceDirtyWorktrees -> refuses dirty deletion
  const stopCoopSafe = await runner.stopWorkers(plan.id, {
    workerName: 'cooperative',
    cleanupWorktree: true,
    forceDirtyWorktrees: false,
  });
  assert.equal(stopCoopSafe.stopped[0].status, 'cancelled');
  assert.ok((stopCoopSafe.skippedDirtyWorktrees?.length || 0) >= 1 || stopCoopSafe.stopped[0].cleanup?.skippedDirty,
    'must report skipped dirty worktree');
  assert.equal(fs.existsSync(stCoop.worktreePath), true,
    'dirty worktree must be protected after stop unless forceDirtyWorktrees is true');

  // 3. Explicit forceDirtyWorktrees after confirmed exit -> removes the dirty worktree
  const stopCoopForced = await runner.stopWorkers(plan.id, {
    workerName: 'cooperative',
    cleanupWorktree: true,
    forceDirtyWorktrees: true,
  });
  assert.equal(stopCoopForced.stopped[0].cleanup?.worktreeRemoved, true);
  assert.equal(fs.existsSync(stCoop.worktreePath), false,
    'dirty worktree should be removed once exited and explicitly forced');
});

test('P1-7: explicit share worktree failure fails loudly; reserved names & consecutive hyphens never collide', t => {
  const temp = makeTempDir(t, '.reg-p1-7-');
  const { cwd } = makeGitRepo(temp);
  const store = new CodexSwarmStore(path.join(temp, 'data'));
  const plan = store.createPlan({
    workers: [{ name: 'author', workspace: 'share' }],
    cwd,
    conversationId: 'conv-wt-fail',
    approvalMode: 'auto',
  });

  // 1a. Non-git directory with explicit share isolation must fail loudly (never fall back to mutating cwd)
  const nonGitDir = path.join(temp, 'not-a-git-repo');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = temp;
  try {
    assert.throws(
      () => prepareWorkerWorkspace({
        plan: { ...plan, cwd: nonGitDir },
        worker: { name: 'author', workspace: 'share' },
        worktreesDir: store.worktreesDir,
      }),
      /WORKTREE_CREATION_FAILED|worktree|git|isolation/i,
      'explicit share isolation on non-git dir must fail loudly instead of mutating cwd',
    );
  } finally {
    if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
  }

  // 1b. Worktree creation failure inside a real git repo (blocked by a regular file at target parent)
  const blockedRoot = path.join(temp, 'blocked-worktrees');
  fs.writeFileSync(blockedRoot, 'not-a-directory');
  assert.throws(
    () => prepareWorkerWorkspace({
      plan,
      worker: { name: 'author', workspace: 'share' },
      worktreesDir: blockedRoot,
    }),
    'worktree creation failure must throw instead of silently falling back to main repo',
  );

  // 2. Consecutive-hyphen worker names must NOT collide in worktree paths or branches
  const wsA = prepareWorkerWorkspace({
    plan, worker: { name: 'foo-bar', workspace: 'share' }, worktreesDir: store.worktreesDir,
  });
  const wsB = prepareWorkerWorkspace({
    plan, worker: { name: 'foo--bar', workspace: 'share' }, worktreesDir: store.worktreesDir,
  });
  assert.notEqual(wsA.worktreePath, wsB.worktreePath, 'foo-bar and foo--bar must get distinct worktree paths');
  assert.notEqual(wsA.branch, wsB.branch, 'foo-bar and foo--bar must get distinct branches');

  // 3. Windows reserved device names must be safely avoided in both router and worktree paths
  const reserved = new Set([
    'con', 'prn', 'aux', 'nul',
    'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
    'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
  ]);
  for (const name of ['con', 'prn', 'aux', 'nul', 'com1', 'lpt1']) {
    const clean = sanitizeWorkerName(name, 1);
    assert.equal(reserved.has(clean.toLowerCase()), false, `router slug for "${name}" must not be a Windows reserved name`);
    const ws = prepareWorkerWorkspace({
      plan, worker: { name, workspace: 'branch' }, worktreesDir: store.worktreesDir,
    });
    const leaf = path.basename(ws.worktreePath).toLowerCase();
    assert.equal(reserved.has(leaf), false, `worktree dir "${leaf}" for "${name}" must not be a Windows reserved name`);
    assert.ok(fs.existsSync(ws.worktreePath));
  }
});

test('P1-8: sync-approval ignores unrelated ask_question Cancel and parses single-question Completed At cleanly', t => {
  const temp = makeTempDir(t, '.reg-p1-8-');
  const dataDir = path.join(temp, 'data');
  const store = new CodexSwarmStore(dataDir);
  const cid = 'conv-hook-test';
  const plan = store.createPlan({
    workers: [{ name: 'w1', workspace: 'inherit', task: 'Do work' }],
    cwd: temp,
    conversationId: cid,
    approvalMode: 'confirm',
  });
  const transcriptPath = path.join(temp, 'transcript.jsonl');

  // 1. Unrelated ask_question with "Cancel" (no planId reference) must NOT cancel the pending plan
  const nowIso = new Date().toISOString();
  const unrelatedEntry = {
    step_index: 10,
    created_at: nowIso,
    content: [
      'Q1: Should I remove temporary build logs?',
      'A1: Cancel',
      `Completed At: ${nowIso}`,
    ].join('\n'),
  };
  fs.writeFileSync(transcriptPath, JSON.stringify(unrelatedEntry) + '\n', 'utf8');
  const resUnrelated = syncApprovalFromHookPayload(
    { conversationId: cid, transcriptPath, stepIdx: 10 },
    { dataDir },
  );
  assert.equal(resUnrelated.changed, false, 'unrelated ask_question Cancel must be ignored');
  assert.equal(store.getPlan(plan.id).status, 'awaiting_approval');

  // 2. Single-question approval entry with trailing "Completed At:" metadata must parse cleanly and approve
  const approveEntry = {
    step_index: 11,
    created_at: nowIso,
    content: [
      `Q1: Confirm Codex Swarm plan ${plan.id}?`,
      'A1: 1. (Recommended) Approve and create subagents',
      `Completed At: ${nowIso}`,
    ].join('\n'),
  };
  const extracted = extractAnswerFromEntry(approveEntry);
  assert.ok(extracted, 'must extract single-question A1 entry');
  assert.equal(extracted.answer, '1. (Recommended) Approve and create subagents',
    'Completed At metadata must be stripped from A1 answer');

  fs.appendFileSync(transcriptPath, JSON.stringify(approveEntry) + '\n', 'utf8');
  const resApprove = syncApprovalFromHookPayload(
    { conversationId: cid, transcriptPath, stepIdx: 11 },
    { dataDir },
  );
  assert.equal(resApprove.changed, true);
  assert.equal(resApprove.decision, 'approve');
  assert.equal(store.getPlan(plan.id).status, 'approved');

  // 3. Matching planId with Cancel + Completed At cancels cleanly
  const plan2 = store.createPlan({
    workers: [{ name: 'w2', workspace: 'inherit', task: 'Do work 2' }],
    cwd: temp,
    conversationId: cid,
    approvalMode: 'confirm',
  });
  const cancelEntry = {
    step_index: 12,
    created_at: nowIso,
    content: [
      `Q1: Confirm Codex Swarm plan ${plan2.id}?`,
      'A1: 2. Cancel',
      `Completed At: ${nowIso}`,
    ].join('\n'),
  };
  fs.appendFileSync(transcriptPath, JSON.stringify(cancelEntry) + '\n', 'utf8');
  const resCancel = syncApprovalFromHookPayload(
    { conversationId: cid, transcriptPath, stepIdx: 12 },
    { dataDir },
  );
  assert.equal(resCancel.changed, true);
  assert.equal(resCancel.decision, 'cancel');
  assert.equal(store.getPlan(plan2.id).status, 'cancelled');
});

test('P1-9: conversation-scoped dashboard does not leak other conversations recentPlans and _meta overrides args', async t => {
  // 1. Host _meta conversationId precedence over caller-supplied args.conversationId
  assert.equal(
    extractConversationId(
      { conversationId: 'spoofed-room' },
      { _meta: { conversationId: 'trusted-host-room' } },
    ),
    'trusted-host-room',
  );
  assert.equal(
    extractConversationId(
      { conversationId: 'spoofed-room' },
      { _meta: { 'com.google.antigravity/conversationId': 'trusted-agy-room' } },
    ),
    'trusted-agy-room',
  );
  assert.equal(
    extractConversationId({ conversationId: 'arg-only-room' }, {}),
    'arg-only-room',
  );

  // 2. Scoped aux_pane app_get_dashboard_state isolates recentPlans strictly to the bound conversationId
  const { call, dir } = await stdioFixture(t);
  const w = { name: 'r', role: 'verifier', workspace: 'inherit', sandbox: 'read-only', task: 'Check' };
  const planA = (await call('codex_plan_create', {
    conversationId: 'conv-alpha', swarmTitle: 'Alpha Secret', goal: 'Alpha only', cwd: dir, workers: [w],
  })).plan;
  const planB = (await call('codex_plan_create', {
    conversationId: 'conv-beta', swarmTitle: 'Beta Secret', goal: 'Beta only', cwd: dir, workers: [w],
  })).plan;

  const scopedA = await call('app_get_dashboard_state', { conversationId: 'conv-alpha' });
  assert.equal(scopedA.activePlan?.id, planA.id);
  assert.deepEqual(scopedA.recentPlans.map(p => p.id), [planA.id],
    'conversation-scoped recentPlans must never leak other conversations');

  const globalState = await call('app_get_dashboard_state', {});
  const globalIds = new Set(globalState.recentPlans.map(p => p.id));
  assert.ok(globalIds.has(planA.id) && globalIds.has(planB.id),
    'global view without conversationId should include cross-conversation recentPlans');
});

test('P1-10: role "auditor" routes by default to inherit / read-only', async t => {
  // 1. Direct router check
  const catalog = {
    models: [{ slug: 'fixture-a', displayName: 'Fixture A', visibility: 'list', supportedEfforts: ['low', 'medium', 'high'], defaultReasoningLevel: 'medium', serviceTiers: [] }],
    allModels: [{ slug: 'fixture-a', displayName: 'Fixture A', visibility: 'list', supportedEfforts: ['low', 'medium', 'high'], defaultReasoningLevel: 'medium', serviceTiers: [] }],
  };
  const resolved = resolveWorkerDraft(
    catalog,
    { name: 'sec', role: 'auditor', task: 'Audit auth boundaries' },
    0,
    { defaultCodexModel: 'fixture-a', defaultCodexEffort: 'high', modelSelectionMode: 'global_fixed' },
  );
  assert.equal(resolved.ok, true);
  assert.equal(resolved.worker.workspace, 'inherit');
  assert.equal(resolved.worker.sandbox, 'read-only');

  // 2. End-to-end via stdio codex_plan_create (auditor routing + reserved/consecutive-hyphen dedupe)
  const { call, dir } = await stdioFixture(t);
  const { plan } = await call('codex_plan_create', {
    conversationId: 'conv-auditor',
    swarmTitle: 'Security Audit',
    goal: 'Check read-only routing and slug dedupe',
    cwd: dir,
    workers: [
      { name: 'sec-auditor', role: 'auditor', task: 'Inspect security posture' },
      { name: 'foo-bar', role: 'auditor', task: 'First slug' },
      { name: 'foo--bar', role: 'auditor', task: 'Consecutive hyphen slug' },
      { name: 'con', role: 'auditor', task: 'Windows reserved name' },
    ],
  });
  assert.equal(plan.workers[0].workspace, 'inherit');
  assert.equal(plan.workers[0].sandbox, 'read-only');
  const names = plan.workers.map(w => w.name);
  assert.equal(new Set(names).size, 4, 'all 4 worker names must be distinct without collision: ' + names.join(', '));
  assert.notEqual(names[3].toLowerCase(), 'con', 'Windows reserved device name must be safely renamed');
});

test('F1: backend dedups identical error + turn.failed events and view-model hides duplicate error cards while keeping raw log', async t => {
  const temp = makeTempDir(t, '.reg-f1-');
  const store = new CodexSwarmStore(path.join(temp, 'data'));
  const plan = store.createPlan({
    workers: [{ name: 'w-err', workspace: 'inherit', model: 'm', reasoningEffort: 'high', task: 'Run check' }],
    cwd: temp,
    conversationId: 'conv-f1',
    approvalMode: 'auto',
  });

  const fullErr =
    'Provider quota exhausted for project workspace-alpha while streaming completion (code 429; retry after 60s; detail-marker-F1-COMPLETE)';
  const distinctErr = 'Secondary downstream network reset after quota retry';
  const noticeMsg = 'Using fallback model tier due to upstream pressure.';

  let turnCall = 0;
  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: () => ({
      startThread: () => ({
        runStreamed: async () => {
          turnCall += 1;
          return {
            events: (async function* () {
              yield { type: 'thread.started', thread_id: 'thr-f1-001' };
              yield { type: 'turn.started' };
              yield { type: 'item.completed', item: { type: 'error', message: noticeMsg } };
              yield { type: 'error', message: fullErr };
              yield { type: 'turn.failed', error: { message: fullErr } };
              throw new Error(fullErr);
            })(),
          };
        },
      }),
      resumeThread: () => ({
        runStreamed: async () => {
          turnCall += 1;
          return {
            events: (async function* () {
              yield { type: 'turn.started' };
              yield { type: 'error', message: fullErr };
              yield { type: 'turn.failed', error: { message: distinctErr } };
            })(),
          };
        },
      }),
    }),
  });

  t.after(async () => {
    await runner.shutdownAll();
  });

  runner.startPlan(plan.id);
  const done1 = await runner.waitForPlan(plan.id, { timeoutSec: 10 });
  assert.equal(done1.settled, true);
  assert.equal(turnCall, 1);

  const st1 = store.getWorkerState(plan.id, 'w-err');
  assert.equal(st1.status, 'failed');
  assert.equal(st1.error, fullErr, 'workerState.error must preserve complete error text');
  assert.equal(st1.turns[0].error, fullErr, 'turns[0].error must preserve complete error text');

  const isErrEv = (e) =>
    e.type === 'error' ||
    e.type === 'turn.failed' ||
    /^(Error|Turn failed|Execution error):/i.test(String(e.text || ''));
  const errEvents1 = st1.recentEvents.filter(isErrEv);
  assert.equal(errEvents1.length, 1, 'identical error + turn.failed + thrown error must dedup to 1 recentEvent');
  assert.equal(normalizeErrorText(errEvents1[0].text), normalizeErrorText(fullErr));
  assert.equal(
    st1.recentEvents.filter((e) => String(e.text || '').startsWith('Notice:')).length,
    1,
    'Notice event must remain intact alongside error dedup',
  );

  // Follow-up turn (cross-turn) records its own error and preserves distinct errors within a turn
  runner.sendWorkerMessage(plan.id, 'w-err', 'Retry once more');
  const done2 = await runner.waitForPlan(plan.id, { timeoutSec: 10 });
  assert.equal(done2.settled, true);
  assert.equal(turnCall, 2);

  const st2 = store.getWorkerState(plan.id, 'w-err');
  const errEvents2 = st2.recentEvents.filter(isErrEv);
  assert.equal(errEvents2.length, 3, 'turn 1 (1 error) + turn 2 (2 distinct errors) = 3 total error events');

  // Frontend view-model dedup on legacy persisted state containing BOTH Error: and Turn failed: + lastError
  const ts1 = '2026-12-06T20:00:01.000Z';
  const ts2 = '2026-12-06T20:00:02.000Z';
  const ts3 = '2026-12-06T20:00:03.000Z';
  const legacyEvents = [
    { type: 'turn.started', text: 'Turn started', ts: ts1 },
    { type: 'item.started', text: 'Command started: npm test', ts: ts1 },
    { type: 'item.completed', text: 'Command done: npm test (exit 2)', ts: ts2 },
    { type: 'error', text: `Error: ${fullErr}`, ts: ts2 },
    { type: 'turn.failed', text: `Turn failed: ${fullErr}`, ts: ts3 },
  ];

  const parsed = parseEventsToSteps(legacyEvents, false);
  const parsedErrSteps = parsed.steps.filter((s) => s.kind === 'error');
  assert.equal(parsedErrSteps.length, 1, 'parseEventsToSteps must deduplicate matching Error + Turn failed events');
  assert.equal(
    parsed.steps.filter((s) => s.kind === 'cmd' && s.ok === false).length,
    1,
    'real failed command step must remain visible',
  );

  const workerDef = { name: 'w-err', task: 'Run check' };
  const legacyWorkerState = {
    workerName: 'w-err',
    status: 'failed',
    error: fullErr,
    lastError: fullErr,
    turns: [{ turnIndex: 1, ts: ts1, completedAt: ts3, status: 'failed', error: fullErr }],
    recentEvents: legacyEvents,
  };
  const vmTurns = buildWorkerTurnsViewModel({ id: 'p-f1', workers: [workerDef] }, workerDef, legacyWorkerState, 'en');
  assert.equal(vmTurns.length, 1);
  assert.equal(vmTurns[0].errorBanner, fullErr, 'turn must expose single complete errorBanner');
  assert.equal(
    vmTurns[0].steps.filter((s) => s.kind === 'error' || s.level === 'error').length,
    0,
    'duplicate error step cards matching errorBanner must be filtered from turn.steps',
  );
  assert.equal(
    vmTurns[0].steps.filter((s) => s.kind === 'cmd' && s.ok === false).length,
    1,
    'non-error failed command steps must not be filtered out',
  );
  assert.equal(normalizeErrorMessage(`Turn failed: Error: ${fullErr}`), fullErr);
  assert.equal(errorBodiesMatch(`Error: ${fullErr.slice(0, 80)}…`, fullErr), true);

  // Compact / Raw log mode retains the single error log entry
  const compactRows = buildCompactLogEntries([workerDef], [workerDef], [legacyWorkerState]);
  const failLogRows = compactRows.filter((r) => r.status === 'fail' && /Provider quota exhausted/.test(r.text));
  assert.equal(failLogRows.length, 1, 'Compact/Raw log view must keep exactly 1 error record');
  assert.equal(failLogRows[0].badge, '✕');
});

test('F2: long Notice event parses as non-error warn card with full untruncated text', () => {
  const longNoticeBody =
    'Automatic reasoning effort fallback engaged because provider capacity for xhigh tier is temporarily constrained across region us-east; continuing task execution seamlessly on high tier without discarding local edits [NOTICE-TAIL-F2-991].';
  assert.ok(longNoticeBody.length > 180, 'fixture notice must exceed old 160-char truncation cap');

  const sdkSummary = summarizeSdkEvent({
    type: 'item.completed',
    item: { type: 'error', message: longNoticeBody },
  });
  assert.equal(sdkSummary.text, `Notice: ${longNoticeBody}`);

  const ts = '2026-12-06T20:01:00.000Z';
  const parsed = parseEventsToSteps([{ type: sdkSummary.type, text: sdkSummary.text, ts }], false);
  assert.equal(parsed.steps.length, 1);
  const step = parsed.steps[0];
  assert.equal(step.kind, 'notice');
  assert.equal(step.level, 'warn');
  assert.equal(step.ok, true, 'Notice must NOT be flagged ok:false');
  assert.equal(step.label, `Notice: ${longNoticeBody}`, 'Notice label must retain full text without truncation');
  assert.equal(step.fullText, `Notice: ${longNoticeBody}`);
  assert.ok(step.fullText.includes('NOTICE-TAIL-F2-991'));

  const workerDef = { name: 'w-notice', task: 'Analyze' };
  const workerState = {
    workerName: 'w-notice',
    status: 'failed',
    error: 'Unrelated terminal failure',
    turns: [{ turnIndex: 1, ts, completedAt: ts, status: 'failed', error: 'Unrelated terminal failure' }],
    recentEvents: [{ type: sdkSummary.type, text: sdkSummary.text, ts }],
  };
  const vmTurns = buildWorkerTurnsViewModel({ id: 'p-f2', workers: [workerDef] }, workerDef, workerState, 'en');
  assert.equal(vmTurns[0].steps.length, 1, 'Notice card must not be stripped by errorBanner dedup');
  assert.equal(vmTurns[0].steps[0].kind, 'notice');
  assert.equal(vmTurns[0].steps[0].level, 'warn');

  const compactRows = buildCompactLogEntries([workerDef], [workerDef], [workerState]);
  assert.equal(compactRows.length, 1);
  assert.equal(compactRows[0].status, 'warn');
  assert.equal(compactRows[0].badge, '⚠');
  assert.equal(compactRows[0].text, `Notice: ${longNoticeBody}`);
});

test('F3: backend + frontend strip 76-char Windows PowerShell wrapper before truncation without dangling quotes or pendingCmds collisions', () => {
  const ps76Prefix =
    '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command ';
  assert.ok(ps76Prefix.length >= 76, `expected >=76-char prefix, got ${ps76Prefix.length}`);

  const psShortPrefix =
    '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command ';
  const coreA =
    'Get-ChildItem -Path src/workers/diagnostics -Recurse -File | Where-Object { $_.Length -gt 1024 } | Select-Object FullName, Length | Sort-Object Length -Descending';
  const coreB =
    'Get-ChildItem -Path src/workers/diagnostics -Recurse -File | Where-Object { $_.Length -gt 1024 } | Select-Object FullName, LastWriteTime | Sort-Object Name -Ascending';
  const wrappedA = `${psShortPrefix}"${coreA}"`;
  const wrappedB = `${ps76Prefix}"${coreB}"`;

  // Escaped inner quotes and other OS shell wrappers
  const quotedInner = `${ps76Prefix}"Select-String -Path \\"src/codex-runner.mjs\\" -Pattern \\"summarizeSdkEvent\\""`;
  assert.equal(
    stripBackendShellWrapper(quotedInner),
    'Select-String -Path "src/codex-runner.mjs" -Pattern "summarizeSdkEvent"',
  );
  assert.equal(
    stripUiShellWrapper(quotedInner),
    'Select-String -Path "src/codex-runner.mjs" -Pattern "summarizeSdkEvent"',
  );
  assert.equal(
    stripBackendShellWrapper('cmd.exe /d /s /c "git status --short"'),
    'git status --short',
  );
  assert.equal(
    stripBackendShellWrapper('/bin/bash -lc "ls -la src/ && pwd"'),
    'ls -la src/ && pwd',
  );

  // Backend summarizeSdkEvent strips wrapper BEFORE truncating
  const startA = summarizeSdkEvent({
    type: 'item.started',
    item: { type: 'command_execution', command: wrappedA },
  });
  const startB = summarizeSdkEvent({
    type: 'item.started',
    item: { type: 'command_execution', command: wrappedB },
  });
  const doneB = summarizeSdkEvent({
    type: 'item.completed',
    item: { type: 'command_execution', command: wrappedB, exit_code: 1 },
  });
  const doneA = summarizeSdkEvent({
    type: 'item.completed',
    item: { type: 'command_execution', command: wrappedA, exit_code: 0 },
  });

  for (const ev of [startA, startB, doneA, doneB]) {
    assert.ok(ev.activity.length <= 160, `activity must be <=160 chars, got ${ev.activity.length}`);
    assert.ok(ev.text.length <= 260, `event text must be <=260 chars, got ${ev.text.length}`);
    assert.ok(!/powershell\.exe/i.test(ev.text), `wrapper prefix must be stripped: ${ev.text}`);
    const body = ev.text.replace(/^Command (?:started|done):\s*/i, '').replace(/\s*\(exit -?\d+\)$/, '');
    assert.ok(body.length > 24, `must retain >24 chars of real command body: ${body}`);
    assert.equal(body.startsWith('"') || body.startsWith("'"), false, `must not have dangling leading quote: ${body}`);
    assert.equal(body.endsWith('"') || body.endsWith("'"), false, `must not have dangling trailing quote: ${body}`);
  }
  assert.notEqual(startA.text, startB.text, 'distinct long commands must not collide after truncation');
  assert.ok(startA.text.includes('Sort-Object Length -Descending'));
  assert.ok(startB.text.includes('Sort-Object Name -Ascending'));

  // Frontend parseEventsToSteps + buildCompactLogEntries on interleaved backend-summarized AND legacy raw-wrapped events
  const ts = '2026-12-06T20:02:00.000Z';
  for (const [modeName, events] of [
    [
      'backend-summarized',
      [
        { type: startA.type, text: startA.text, ts },
        { type: startB.type, text: startB.text, ts },
        { type: doneB.type, text: doneB.text, ts },
        { type: doneA.type, text: doneA.text, ts },
      ],
    ],
    [
      'legacy-raw-wrapped',
      [
        { type: 'item.started', text: `Command started: ${wrappedA}`, ts },
        { type: 'item.started', text: `Command started: ${wrappedB}`, ts },
        { type: 'item.completed', text: `Command done: ${wrappedB} (exit 1)`, ts },
        { type: 'item.completed', text: `Command done: ${wrappedA} (exit 0)`, ts },
      ],
    ],
  ]) {
    const parsed = parseEventsToSteps(events, false);
    assert.equal(parsed.steps.length, 2, `${modeName}: must produce 2 distinct cmd steps`);
    const [stepA, stepB] = parsed.steps;
    assert.ok(stepA.label.includes('Sort-Object Length -Descending'), `${modeName}: stepA lost its distinct tail`);
    assert.equal(stepA.ok, true, `${modeName}: stepA must match exit 0 without colliding with stepB`);
    assert.equal(stepA.detail, 'exit 0');
    assert.ok(stepB.label.includes('Sort-Object Name -Ascending'), `${modeName}: stepB lost its distinct tail`);
    assert.equal(stepB.ok, false, `${modeName}: stepB must match exit 1 without colliding with stepA`);
    assert.equal(stepB.detail, 'exit 1');
    for (const st of [stepA, stepB]) {
      const cmdPart = st.label.replace(/^Ran\s+/, '');
      assert.equal(cmdPart.startsWith('"') || cmdPart.endsWith('"'), false, `${modeName}: no dangling quotes`);
    }

    const workerDef = { name: 'w-cmd', task: 'Inspect' };
    const rows = buildCompactLogEntries([workerDef], [workerDef], [{ workerName: 'w-cmd', status: 'completed', recentEvents: events }]);
    assert.equal(rows.length, 2, `${modeName}: compact log must merge each command pair without collision`);
    assert.equal(rows[0].status, 'ok');
    assert.equal(rows[1].status, 'fail');
  }
});

test('stopping status maps as active avatar and yields statusStopping workedLabel', () => {
  const avatarStatus = normalizeAvatarStatus('stopping');
  assert.notEqual(avatarStatus, 'pending', "normalizeAvatarStatus('stopping') must not fall back to 'pending'");
  assert.ok(
    avatarStatus === 'running' || avatarStatus === 'stopping',
    `expected active avatar status for 'stopping', got '${avatarStatus}'`,
  );

  const ts = '2026-12-06T20:15:00.000Z';
  const workerDef = { name: 'w-stop', task: 'Run long verification' };
  const plan = { id: 'p-stop', status: 'launched', workers: [workerDef] };
  const stoppingState = {
    workerName: 'w-stop',
    status: 'stopping',
    threadId: 'local-thread-stop',
    recentEvents: [{ type: 'turn.started', text: 'Turn started', ts }],
  };

  for (const locale of ['en', 'zh-CN']) {
    const vmTurns = buildWorkerTurnsViewModel(plan, workerDef, stoppingState, locale);
    assert.equal(vmTurns.length, 1, `${locale}: stopping worker must render an active turn card`);
    assert.equal(
      vmTurns[0].workedLabel,
      translateUi(locale, 'statusStopping'),
      `${locale}: stopping worker workedLabel must equal statusStopping`,
    );
    assert.notEqual(
      vmTurns[0].workedLabel,
      translateUi(locale, 'statusPending'),
      `${locale}: stopping worker workedLabel must not fall back to statusPending`,
    );
  }
});

test('v2.6 P1-12: cross-instance concurrent startPlan & sendWorkerMessage claim lease atomically and invoke SDK once', { timeout: 20_000 }, async t => {
  const temp = makeTempDir(t, '.reg-p1-12-');
  const dataDir = path.join(temp, 'data');
  const storeA = new CodexSwarmStore(dataDir);
  const storeB = new CodexSwarmStore(dataDir);
  const plan = storeA.createPlan({
    workers: [{ name: 'solo', workspace: 'inherit', model: 'm', reasoningEffort: 'high', task: 'Run once' }],
    cwd: temp,
    conversationId: 'conv-p1-12',
    approvalMode: 'auto',
  });

  let startCalls = 0;
  let resumeCalls = 0;
  const gate1 = Promise.withResolvers();
  const gate2 = Promise.withResolvers();
  const makeClient = () => ({
    startThread: () => {
      startCalls += 1;
      return {
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: 'thread.started', thread_id: 'thr-p1-12-001' };
            yield { type: 'turn.started' };
            await gate1.promise;
            yield { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'First turn done' } };
            yield { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2, cached_input_tokens: 0 } };
          })(),
        }),
      };
    },
    resumeThread: () => {
      resumeCalls += 1;
      return {
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: 'turn.started' };
            await gate2.promise;
            yield { type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'Follow-up done' } };
            yield { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2, cached_input_tokens: 0 } };
          })(),
        }),
      };
    },
  });

  const runnerA = new CodexSwarmRunner({ store: storeA, ownerInstanceId: 'inst-A', createCodexClient: makeClient });
  const runnerB = new CodexSwarmRunner({ store: storeB, ownerInstanceId: 'inst-B', createCodexClient: makeClient });
  t.after(async () => {
    gate1.resolve();
    gate2.resolve();
    await Promise.allSettled([runnerA.shutdownAll(), runnerB.shutdownAll()]);
  });

  // Two distinct MCP runner instances call startPlan against the same shared dataDir
  runnerA.startPlan(plan.id);
  runnerB.startPlan(plan.id);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(startCalls, 1, 'concurrent cross-instance startPlan must invoke SDK startThread exactly once');

  gate1.resolve();
  const settled1 = await runnerA.waitForPlan(plan.id, { timeoutSec: 10 });
  assert.equal(settled1.settled, true);
  assert.equal(storeA.getWorkerState(plan.id, 'solo').status, 'completed');

  // Two distinct MCP runner instances race to send a follow-up to the same worker
  let secondErr = null;
  runnerA.sendWorkerMessage(plan.id, 'solo', 'Follow-up A');
  try {
    runnerB.sendWorkerMessage(plan.id, 'solo', 'Follow-up B');
  } catch (err) {
    secondErr = err;
  }
  await new Promise(r => setTimeout(r, 120));
  assert.equal(resumeCalls, 1, 'concurrent cross-instance sendWorkerMessage must invoke SDK resumeThread exactly once');
  assert.ok(secondErr, 'competing cross-instance sendWorkerMessage must reject with busy error');
  assert.match(String(secondErr.code || secondErr.message || ''), /WORKER_BUSY|already running|busy/i);

  gate2.resolve();
  const settled2 = await runnerA.waitForPlan(plan.id, { timeoutSec: 10 });
  assert.equal(settled2.settled, true);
});

test('v2.6 P1-13: launched plan with pending/missing worker is NOT reclaimed; failed plan unlink aborts partial delete; sibling launches survive single-worker init failure', { timeout: 20_000 }, async t => {
  const temp = makeTempDir(t, '.reg-p1-13-');
  const store = new CodexSwarmStore(path.join(temp, 'data'));

  // 1. Launched plan with a roster worker having NO state file (or status: 'pending') must NOT be reclaimed
  const planPending = store.createPlan({
    workers: [
      { name: 'w-done', workspace: 'inherit', task: 'Done' },
      { name: 'w-missing', workspace: 'inherit', task: 'Not initialized yet' },
    ],
    cwd: temp,
    conversationId: 'conv-p1-13',
    approvalMode: 'auto',
  });
  store.markPlanLaunched(planPending.id);
  const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  store.upsertWorkerState(planPending.id, 'w-done', { status: 'completed', finishedAt: oldIso });

  const reclaimer = new CodexResourceReclaimer({ store });
  const rMissing = await reclaimer.reclaim({ mode: 'manual', planId: planPending.id, forceAllFinished: true });
  assert.equal(rMissing.summary.reclaimedPlans, 0, 'plan with missing worker state file must NOT be reclaimed');
  assert.ok(store.getPlan(planPending.id), 'plan with missing worker state must stay intact');

  store.upsertWorkerState(planPending.id, 'w-missing', { status: 'pending' });
  const rPend = await reclaimer.reclaim({ mode: 'manual', planId: planPending.id, forceAllFinished: true });
  assert.equal(rPend.summary.reclaimedPlans, 0, 'plan with pending worker must NOT be reclaimed');
  assert.ok(store.getPlan(planPending.id), 'plan with pending worker must stay intact');

  // 2. Failed plan unlink must abort partial delete (leave worker states intact) and report reclaimedPlans: 0
  store.upsertWorkerState(planPending.id, 'w-missing', { status: 'completed', finishedAt: oldIso });
  const planFilePath = path.join(store.plansDir, `${planPending.id}.json`);
  const origUnlinkSync = fs.unlinkSync;
  fs.unlinkSync = function patchedUnlink(p) {
    if (path.resolve(String(p)) === path.resolve(planFilePath)) {
      const err = new Error('EPERM simulated plan unlink failure');
      err.code = 'EPERM';
      throw err;
    }
    return origUnlinkSync.call(this, p);
  };
  let rFail;
  try {
    rFail = await reclaimer.reclaim({ mode: 'manual', planId: planPending.id, forceAllFinished: true });
  } finally {
    fs.unlinkSync = origUnlinkSync;
  }
  assert.equal(rFail.summary.reclaimedPlans, 0, 'failed plan unlink must report reclaimedPlans: 0');
  assert.ok(rFail.summary.errors.length >= 1, 'failed plan unlink must record an error');
  assert.ok(store.getPlan(planPending.id), 'plan file still exists');
  assert.ok(store.getWorkerState(planPending.id, 'w-done'), 'worker state files must NOT be half-deleted when plan unlink fails');
  assert.ok(store.getWorkerState(planPending.id, 'w-missing'), 'second worker state file must remain intact');

  // 3. Runner: single-worker worktree failure persists failed state and still launches sibling worker
  const nonGitDir = path.join(temp, 'non-git-sibling');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const planSibling = store.createPlan({
    workers: [
      { name: 'bad-wt', workspace: 'share', model: 'm', reasoningEffort: 'high', task: 'Needs git' },
      { name: 'good-sibling', workspace: 'inherit', model: 'm', reasoningEffort: 'high', task: 'Runs cleanly' },
    ],
    cwd: nonGitDir,
    conversationId: 'conv-p1-13-sib',
    approvalMode: 'auto',
  });
  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: () => ({
      startThread: () => ({
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: 'thread.started', thread_id: 'thr-sibling-ok' };
            yield { type: 'turn.started' };
            yield { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Sibling succeeded' } };
            yield { type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2, cached_input_tokens: 0 } };
          })(),
        }),
      }),
    }),
  });
  const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = temp;
  try {
    runner.startPlan(planSibling.id);
    const settled = await runner.waitForPlan(planSibling.id, { timeoutSec: 10 });
    assert.equal(settled.settled, true);
  } finally {
    if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
    await runner.shutdownAll();
  }
  assert.equal(store.getWorkerState(planSibling.id, 'bad-wt')?.status, 'failed');
  assert.equal(store.getWorkerState(planSibling.id, 'good-sibling')?.status, 'completed');
  assert.equal(store.getWorkerState(planSibling.id, 'good-sibling')?.lastMessage, 'Sibling succeeded');
});

test('v2.6 P1-6 & stopping MCP: expectedUpdatedAt conflict guard, app_get_plan_status updatedAt/locale & pending stop headline', async t => {
  const { call, raw, dir, data } = await stdioFixture(t);
  const w1 = { name: 'alpha', role: 'verifier', workspace: 'inherit', sandbox: 'read-only', task: 'Check A' };
  const w2 = { name: 'beta', role: 'verifier', workspace: 'inherit', sandbox: 'read-only', task: 'Check B' };

  const created = await call('codex_plan_create', {
    conversationId: 'conv-rev-guard',
    swarmTitle: 'Rev Guard',
    goal: 'Guard stale approval',
    cwd: dir,
    approvalMode: 'confirm',
    workers: [w1, w2],
  });
  const planId = created.plan.id;
  const rev1 = created.plan.updatedAt;
  assert.ok(rev1, 'created plan must have updatedAt');

  const status1 = await call('app_get_plan_status', { planId });
  assert.equal(status1.status, 'awaiting_approval');
  assert.equal(status1.updatedAt, rev1, 'app_get_plan_status must expose updatedAt');
  assert.ok(status1.locale, 'app_get_plan_status must expose current locale');

  // Ensure distinct timestamp for remote edit
  await new Promise(r => setTimeout(r, 15));
  const updated = await call('codex_plan_update', {
    planId,
    workers: [{ ...w1, task: 'Changed remotely' }, w2],
  });
  const rev2 = updated.plan.updatedAt;
  assert.notEqual(rev2, rev1, 'codex_plan_update must advance updatedAt');

  // Approving with stale expectedUpdatedAt MUST fail with PLAN_REVISION_CONFLICT and zero mutation
  const staleApprove = await raw('codex_plan_approve', {
    planId,
    decision: 'approve',
    expectedUpdatedAt: rev1,
    launch: false,
  });
  assert.equal(staleApprove.isError, true, 'stale expectedUpdatedAt must fail');
  assert.match(staleApprove.content?.[0]?.text || '', /PLAN_REVISION_CONFLICT/);
  assert.equal((await call('app_get_plan_status', { planId })).status, 'awaiting_approval');

  // Approving with matching rev2 succeeds
  const freshApprove = await call('codex_plan_approve', {
    planId,
    decision: 'approve',
    expectedUpdatedAt: rev2,
    launch: false,
  });
  assert.equal(freshApprove.plan.status, 'approved');

  // Stopping MCP headline: partial remote-owned stopping reports "Stop still pending", all-cancelled reports "Stopped"
  const store = new CodexSwarmStore(data);
  store.upsertWorkerState(planId, 'alpha', { status: 'running', ownerInstanceId: null, ownerPid: null, heartbeatAt: null });
  store.upsertWorkerState(planId, 'beta', {
    status: 'running',
    ownerInstanceId: 'other-live-instance',
    ownerPid: process.pid,
    heartbeatAt: new Date().toISOString(),
  });
  const partialStop = await raw('codex_worker_stop', { planId, conversationId: 'conv-rev-guard' });
  assert.ok(!partialStop.isError);
  const partialHeadline = (partialStop.content?.[0]?.text || '').split('\n')[0];
  assert.match(partialHeadline, /Stop still pending for 1 of 2 worker\(s\)/i);
  assert.doesNotMatch(partialHeadline, /^Stopped 2 worker/i);

  store.upsertWorkerState(planId, 'alpha', { status: 'running', ownerInstanceId: null, ownerPid: null, heartbeatAt: null });
  store.upsertWorkerState(planId, 'beta', { status: 'running', ownerInstanceId: null, ownerPid: null, heartbeatAt: null });
  const fullStop = await raw('codex_worker_stop', { planId, conversationId: 'conv-rev-guard' });
  assert.ok(!fullStop.isError);
  const fullHeadline = (fullStop.content?.[0]?.text || '').split('\n')[0];
  assert.match(fullHeadline, /^Stopped 2 worker\(s\)/i);
});

test('v2.6 P2 feed-utils & i18n: F1 non-colliding errors, F2 fast followup boundary & newlines, F3 itemId parallel commands, formatDurationMs', () => {
  // F1: distinct errors where one contains the other must NOT collide
  const errA = 'Missing input';
  const errB = 'Audit write failed while recording Missing input';
  assert.equal(errorBodiesMatch(errA, errB), false, 'distinct errors with substring overlap must not collapse');
  assert.equal(errorBodiesMatch('Error: Missing input', 'Turn failed: Missing input'), true);
  assert.equal(errorBodiesMatch('Missing input…', 'Missing input from file'), true, 'explicit truncation marker still matches');

  const ts = ms => new Date(Date.UTC(2026, 11, 6, 12) + ms).toISOString();
  const f1Events = [
    { type: 'turn.started', text: 'Turn started', ts: ts(0) },
    { type: 'error', text: `Error: ${errA}`, ts: ts(20) },
    { type: 'turn.failed', text: `Turn failed: ${errB}`, ts: ts(40) },
  ];
  const wDef = { name: 'w1', task: 'Check' };
  const f1Vm = buildWorkerTurnsViewModel(
    { id: 'p-f1-p2', workers: [wDef] },
    wDef,
    {
      workerName: 'w1',
      status: 'failed',
      error: errB,
      turns: [{ turnIndex: 1, ts: ts(0), completedAt: ts(50), status: 'failed', error: errB }],
      recentEvents: f1Events,
    },
    'en',
  );
  assert.equal(f1Vm[0].errorBanner, errB);
  assert.equal(
    f1Vm[0].steps.some(s => s.kind === 'error' && s.label.includes(errA)),
    true,
    'distinct earlier error must remain visible alongside terminal errorBanner',
  );
  const f1Raw = buildCompactLogEntries([wDef], [wDef], [{ workerName: 'w1', status: 'failed', recentEvents: f1Events }])
    .filter(r => r.status === 'fail');
  assert.equal(f1Raw.length, 2, 'raw log must preserve both distinct errors');

  // F2: fast follow-up (100ms gap < old 500ms bleed) assigns Turn 2 Notice to Turn 2 and preserves newlines
  const multilineNotice = 'Notice: Header line\n  indented detail line\n  tail marker F2-KEEP';
  const f2Events = [
    { type: 'turn.started', text: 'Turn started', ts: ts(0) },
    { type: 'item.completed', text: 'Notice: First turn note', ts: ts(50) },
    { type: 'turn.completed', text: 'Turn completed', ts: ts(100) },
    { type: 'followup', text: 'Follow-up sent: Quick second turn', ts: ts(200) },
    { type: 'turn.started', text: 'Turn started', ts: ts(205) },
    { type: 'item.completed', text: multilineNotice, ts: ts(220) },
    { type: 'turn.completed', text: 'Turn completed', ts: ts(260) },
  ];
  const f2Vm = buildWorkerTurnsViewModel(
    { id: 'p-f2-p2', workers: [wDef] },
    wDef,
    {
      workerName: 'w1',
      status: 'completed',
      turns: [
        { turnIndex: 1, ts: ts(0), completedAt: ts(100), response: 'R1' },
        { turnIndex: 2, ts: ts(200), completedAt: ts(260), resumed: true, prompt: 'Quick second turn', response: 'R2' },
      ],
      recentEvents: f2Events,
    },
    'en',
  );
  assert.equal(f2Vm.length, 2);
  const t1Notices = f2Vm[0].steps.filter(s => s.kind === 'notice');
  const t2Notices = f2Vm[1].steps.filter(s => s.kind === 'notice');
  assert.equal(t1Notices.length, 1, 'Turn 1 must only get Turn 1 notice');
  assert.equal(t2Notices.length, 1, 'Turn 2 must get Turn 2 notice even with 100ms gap');
  assert.ok(t2Notices[0].label.includes('Header line\n  indented detail line\n  tail marker F2-KEEP'),
    'Notice text must preserve newlines and indentation');

  // F3: parallel long commands with identical head & tail pair exit codes accurately via itemId
  const prefix = '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command ';
  const head = 'Write-Output "START-SHARED-' + 'A'.repeat(180) + '" ; ';
  const tail = ' ; Write-Output "' + 'Z'.repeat(30) + '-END-SHARED"';
  const cmdA = `${prefix}"${head}echo MIDDLE-ONE${tail}"`;
  const cmdB = `${prefix}"${head}echo MIDDLE-TWO${tail}"`;
  const sA = summarizeSdkEvent({ type: 'item.started', item: { id: 'item-cmd-a', type: 'command_execution', command: cmdA } });
  const sB = summarizeSdkEvent({ type: 'item.started', item: { id: 'item-cmd-b', type: 'command_execution', command: cmdB } });
  const dA = summarizeSdkEvent({ type: 'item.completed', item: { id: 'item-cmd-a', type: 'command_execution', command: cmdA, exit_code: 0 } });
  const dB = summarizeSdkEvent({ type: 'item.completed', item: { id: 'item-cmd-b', type: 'command_execution', command: cmdB, exit_code: 1 } });
  assert.equal(sA.itemId, 'item-cmd-a');
  assert.equal(sB.itemId, 'item-cmd-b');
  assert.ok(sA.text.includes('-END-SHARED'), 'long command summary must preserve 60-char tail');

  const f3Events = [
    { type: sA.type, text: sA.text, itemId: sA.itemId, ts: ts(0) },
    { type: sB.type, text: sB.text, itemId: sB.itemId, ts: ts(10) },
    { type: dA.type, text: dA.text, itemId: dA.itemId, ts: ts(20) },
    { type: dB.type, text: dB.text, itemId: dB.itemId, ts: ts(30) },
  ];
  const f3Steps = parseEventsToSteps(f3Events, false).steps;
  assert.equal(f3Steps.length, 2);
  assert.equal(f3Steps[0].detail, 'exit 0', 'first started command (item-cmd-a) must get exit 0');
  assert.equal(f3Steps[0].ok, true);
  assert.equal(f3Steps[1].detail, 'exit 1', 'second started command (item-cmd-b) must get exit 1');
  assert.equal(f3Steps[1].ok, false);

  const f3Raw = buildCompactLogEntries([wDef], [wDef], [{ workerName: 'w1', status: 'completed', recentEvents: f3Events }]);
  assert.equal(f3Raw.length, 2);
  assert.equal(f3Raw[0].status, 'ok');
  assert.equal(f3Raw[1].status, 'fail');

  // i18n formatDurationMs boundary rounding
  assert.equal(formatDurationMs(119_900), '2m 0s', '119900ms must round to 2m 0s, never 1m 60s');
  assert.equal(formatDurationMs(60_000), '1m 0s');
  assert.equal(formatDurationMs(3_599_600), '1h 0m');
});
