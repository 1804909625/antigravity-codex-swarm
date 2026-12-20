import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openSidecarApp } from './helpers/browser-host.mjs';
import { isolateGitEnvironment } from './helpers/git-environment.mjs';
import { git } from './helpers/worktree-fixture.mjs';

isolateGitEnvironment();
const repo = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(process.env.SWARM_E2E_ROOT || repo);
const appHtml = path.join(process.env.SWARM_E2E_UI_DIR || path.join(repo, 'ui'), 'app.html');
const load = file => import(pathToFileURL(path.join(root, file)));
const status = await load('src/codex-status.mjs');
const { CodexDeviceStatusService } = status;
const { CodexSwarmStore } = await load('src/store.mjs');
const { prepareWorkerWorkspace } = await load('src/codex-runner.mjs');
const { CodexResourceReclaimer } = await load('src/reclaimer.mjs');

const mainA = 'conv-main-a';
const mainB = 'conv-main-b';
const KiB = 1024;
const MiB = 1024 * KiB;
const reset = '2026-12-20T18:00:00.000Z';

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cswarm-v283-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const codexHome = path.join(dir, 'codex');
  const dataDir = path.join(dir, 'data');
  const sessions = path.join(codexHome, 'sessions', '2026', '12', '20');
  fs.mkdirSync(sessions, { recursive: true });
  setEnv(t, 'CODEX_HOME', codexHome);
  setEnv(t, 'CODEX_SWARM_DATA_DIR', dataDir);
  setEnv(t, 'CODEX_PATH_OVERRIDE', process.execPath);
  const modelsCachePath = path.join(codexHome, 'models_cache.json');
  const writeModels = client_version => fs.writeFileSync(modelsCachePath, JSON.stringify({
    client_version, models: [{ slug: 'gpt-5.3-codex', visibility: 'list' }],
  }));
  writeModels('0.99.0');
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"auth_mode":"chatgpt","tokens":{}}');
  return { dir, codexHome, dataDir, sessions, modelsCachePath, writeModels };
}

function noise(bytes) {
  const row = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'working' } });
  // ASCII and trailing JSON whitespace keep the last line valid at an exact byte offset.
  return ((row + '\n').repeat(Math.floor(bytes / (row.length + 1)) - 1) + row).padEnd(bytes - 1) + '\n';
}

function quotaLine(used) {
  return JSON.stringify({
    timestamp: '2026-12-20T12:00:00.000Z', type: 'event_msg',
    payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: used, window_minutes: 300, resets_at: Date.parse(reset) / 1000 },
    } },
  }) + '\n';
}

function latestQuota(codexHome) {
  // The baseline exposes this lookup only through the public local snapshot.
  if (status.readLatestSessionRateLimits) return status.readLatestSessionRateLimits(codexHome)?.rateLimits;
  return status.readLocalCodexSnapshot({ codexHome }).quota;
}

function assertQuota(quota, used) {
  assert.equal(quota?.primary?.usedPercent, used);
  assert.equal(quota.primary.remainingPercent, 100 - used);
  assert.equal(quota.primary.resetsAt, reset);
}

// Observe real reads. A warm OS file cache can make even an unbounded read finish in <200 ms.
function observeTailReads(t, target) {
  const { openSync, readSync } = fs;
  const paths = new Map();
  const chunks = [];
  const whole = t.mock.method(fs, 'readFileSync');
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    paths.set(fd, file);
    return fd;
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const bytes = readSync(fd, ...args);
    if (paths.get(fd) === target) chunks.push(bytes);
    return bytes;
  });
  return () => {
    assert.ok(!whole.mock.calls.some(c => c.arguments[0] === target), 'read the entire session via readFileSync');
    const total = chunks.reduce((sum, bytes) => sum + bytes, 0);
    assert.ok(total > 0 && total <= MiB, `read ${total} bytes from the newest session`);
    assert.ok(chunks.every(bytes => bytes <= 256 * KiB), `oversized read in [${chunks}]`);
  };
}

test('readLatestSessionRateLimits finds a recent quota in a 16 MiB log in under 200 ms', t => {
  const { codexHome, sessions } = fixture(t);
  const file = path.join(sessions, 'latest.jsonl');
  fs.writeFileSync(file, noise(16 * MiB) + quotaLine(37) + noise(32 * KiB));
  const checkReads = observeTailReads(t, file);
  const start = performance.now();
  const quota = latestQuota(codexHome);
  const elapsed = performance.now() - start;
  t.diagnostic(`16 MiB quota lookup took ${elapsed.toFixed(2)} ms`);
  assertQuota(quota, 37);
  assert.ok(elapsed < 200, `quota lookup took ${elapsed.toFixed(1)} ms`);
  checkReads();
});

test('readLatestSessionRateLimits reassembles a JSONL record split across the last 256 KiB boundary', t => {
  const { codexHome, sessions } = fixture(t);
  const line = quotaLine(63);
  const suffix = noise(256 * KiB - Math.floor(Buffer.byteLength(line) / 2));
  fs.writeFileSync(path.join(sessions, 'split.jsonl'), noise(512 * KiB) + line + suffix);
  assertQuota(latestQuota(codexHome), 63);
});

test('readLatestSessionRateLimits stops at 1 MiB of noise and falls back to the next newest file', t => {
  const { codexHome, sessions } = fixture(t);
  const older = path.join(sessions, 'older.jsonl');
  const latest = path.join(sessions, 'latest.jsonl');
  fs.writeFileSync(older, quotaLine(22));
  fs.utimesSync(older, 1_700_000_000, 1_700_000_000);
  fs.writeFileSync(latest, noise(4 * MiB));
  const checkReads = observeTailReads(t, latest);
  assertQuota(latestQuota(codexHome), 22);
  checkReads();
});

test('local snapshot TTL avoids a second disk scan and notices a changed models cache immediately', t => {
  const { codexHome, sessions, modelsCachePath, writeModels } = fixture(t);
  fs.writeFileSync(path.join(sessions, 'events.jsonl'), quotaLine(47));
  fs.utimesSync(modelsCachePath, 1_700_000_000, 1_700_000_000);
  const service = new CodexDeviceStatusService({ codexHome, localSnapshotTtlMs: 10_000 });
  const snapshot = () => service.getCachedOrSnapshot({ triggerBackgroundRefresh: false });
  const scans = t.mock.method(fs, 'readdirSync');
  const reads = t.mock.method(fs, 'readFileSync');
  const first = snapshot();
  assertQuota(first.quota, 47);
  assert.equal(first.device.modelsCacheClientVersion, '0.99.0');
  scans.mock.resetCalls();
  reads.mock.resetCalls();
  const start = performance.now();
  const second = snapshot();
  t.diagnostic(`warm snapshot took ${(performance.now() - start).toFixed(2)} ms`);
  const repeated = [...scans.mock.calls, ...reads.mock.calls]
    .map(call => call.arguments[0]).filter(file => typeof file === 'string' && file.startsWith(codexHome));
  writeModels('0.177.1');
  assert.equal(snapshot().device.modelsCacheClientVersion, '0.177.1');
  assert.deepEqual(repeated, [], 'cache hit should not enumerate sessions or reread local files');
  assert.deepEqual(second, first);
});

for (const enabled of [true, false]) {
  test(`dashboard with scheduler disabled honors enableStatusBackgroundRefresh=${enabled}`, async t => {
    const { dataDir, modelsCachePath } = fixture(t);
    const requirePlugin = createRequire(path.join(root, 'package.json'));
    const { Client } = requirePlugin('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = requirePlugin('@modelcontextprotocol/sdk/inMemory.js');
    const { createCodexSwarmServer } = await load('src/server.mjs');
    const { server, runner, reclaimer, statusService } = createCodexSwarmServer({
      dataDir, modelsCachePath, disableScheduler: true, enableStatusBackgroundRefresh: enabled,
    });
    const refresh = t.mock.method(statusService, 'refreshNow', async () => ({}));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'v283-dashboard', version: '1' });
    try {
      await server.connect(b);
      await client.connect(a);
      const result = await client.callTool({
        name: 'app_get_dashboard_state', arguments: { surface: 'aux_pane', conversationId: mainA },
      });
      assert.ok(!result.isError, JSON.stringify(result.content));
      assert.equal(result.structuredContent.boundConversationId, mainA);
      assert.equal(refresh.mock.callCount() > 0, enabled, 'background quota refresh');
    } finally {
      reclaimer.stopScheduler();
      await runner.shutdownAll();
      await client.close();
      await server.close();
    }
  });
}

function launchPlan(store, conversationId, { parentConversationId, cwd = store.dataDir, workspace = 'inherit' } = {}) {
  const plan = store.createPlan({
    conversationId, parentConversationId, cwd, approvalMode: 'auto',
    swarmTitle: 'Release review', goal: `Verify ${conversationId}`,
    workers: [{ name: 'tester', role: 'tester', task: 'Verify release', workspace }],
  });
  return store.markPlanLaunched(plan.id);
}

test('reclaim previews reuse clean Git checks, detect new files and recheck tracked edits on reclaim', async t => {
  const { dir, dataDir } = fixture(t);
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd);
  git(cwd, 'init', '-q');
  fs.writeFileSync(path.join(cwd, 'seed.txt'), 'seed\n');
  git(cwd, 'add', 'seed.txt');
  git(cwd, '-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed');
  const store = new CodexSwarmStore(dataDir);
  const plan = launchPlan(store, mainA, { cwd, workspace: 'branch' });
  const worker = plan.workers[0];
  const space = prepareWorkerWorkspace({ plan, worker, worktreesDir: store.worktreesDir });
  store.upsertWorkerState(plan.id, worker.name, { ...space, status: 'completed' });
  const { worktreePath } = space;
  const reclaimer = new CodexResourceReclaimer({ store, worktreeStatsCacheTtlMs: 15_000 });
  const preview = () => {
    const stats = reclaimer.computeStatsForPlans([plan]);
    return [stats.reclaimableWorktrees, stats.dirtyWorktrees];
  };

  // Trace Git itself so two identical previews cannot masquerade as a cache hit.
  const trace = path.join(dir, 'git-events.jsonl');
  setEnv(t, 'GIT_TRACE2_EVENT', trace);
  const statusCount = () => fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/)
    .map(line => JSON.parse(line)).filter(e => e.event === 'cmd_name' && e.name === 'status').length;
  fs.utimesSync(worktreePath, 1_700_000_000, 1_700_000_000);
  assert.deepEqual(preview(), [1, 0]);
  const cold = statusCount();
  assert.ok(cold > 0);
  assert.deepEqual(preview(), [1, 0]);
  const warm = statusCount();

  const newFile = path.join(worktreePath, 'report.txt');
  fs.writeFileSync(newFile, 'pending review\n');
  assert.deepEqual(preview(), [0, 1]);
  fs.unlinkSync(newFile);
  fs.utimesSync(worktreePath, 1_700_000_010, 1_700_000_010);
  assert.deepEqual(preview(), [1, 0]);

  // An in-place edit leaves the directory entries unchanged. Reclaim must ignore
  // the warm clean result and the next preview must not reuse it either.
  const tracked = path.join(worktreePath, 'seed.txt');
  fs.appendFileSync(tracked, 'keep me\n');
  const result = await reclaimer.reclaim({ planId: plan.id, forceAllFinished: true });
  assert.equal(result.summary.skippedDirtyWorktrees, 1);
  assert.match(fs.readFileSync(tracked, 'utf8'), /keep me/);
  assert.deepEqual(preview(), [0, 1]);
  assert.equal(warm, cold, 'unchanged preview repeated git status');
});

async function waitUntil(predicate, message) {
  const deadline = performance.now() + 5000;
  while (!predicate()) {
    if (performance.now() >= deadline) assert.fail(message);
    await delay(20);
  }
}

test('Sidecar isolates main and /btw worker revisions, broadcasts settings and pins dashboard rev', async t => {
  const { dataDir, modelsCachePath } = fixture(t);
  const { createCodexSwarmSidecarBridge } = await load('sidecars/codex_swarm_board/main.mjs');
  t.mock.method(CodexDeviceStatusService.prototype, 'refreshNow', async () => ({}));
  const watchDebounceMs = 30;
  const bridge = await createCodexSwarmSidecarBridge({ dataDir, modelsCachePath, watchDebounceMs });
  const { store } = bridge;
  const revisions = () => ({
    a: bridge.getRev(mainA).rev, b: bridge.getRev(mainB).rev, global: bridge.getRev().rev,
  });
  async function afterChange(write) {
    const before = bridge.getRev().rev;
    write();
    await waitUntil(() => bridge.getRev().rev > before, 'watcher did not advance the global revision');
    await delay(3 * watchDebounceMs);
    return revisions();
  }
  try {
    let a, b, child;
    const initial = await afterChange(() => {
      a = launchPlan(store, mainA);
      b = launchPlan(store, mainB);
      child = launchPlan(store, 'conv-btw-a', { parentConversationId: mainA });
      for (const plan of [a, b, child]) store.upsertWorkerState(plan.id, 'tester', { status: 'pending' });
    });
    // Non-terminal updates write just the worker file, without updating conversation memory.
    const run = plan => afterChange(() => store.upsertWorkerState(plan.id, 'tester', { status: 'running' }));
    const fromA = await run(a);
    const fromChild = await run(child);
    const settings = await afterChange(() => store.updateSettings({ showHiddenModels: !store.getSettings().showHiddenModels }));
    // Leave the global revision ahead of A to catch a dashboard that pins the global value.
    const fromB = await run(b);
    const result = await bridge.handleToolCall({
      name: 'app_get_dashboard_state', arguments: { surface: 'aux_pane' }, conversationId: mainA,
    });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.ok(fromA.a > initial.a && fromA.global > initial.global);
    assert.equal(fromA.b, initial.b, 'Plan A woke the unrelated main session B');
    assert.ok(fromChild.a > fromA.a, '/btw worker did not notify its parent');
    assert.equal(fromChild.b, initial.b, '/btw worker woke main session B');
    assert.ok(settings.a > fromChild.a && settings.b > fromChild.b, 'settings must notify both sessions');
    assert.ok(fromB.b > settings.b);
    assert.equal(fromB.a, settings.a, 'Plan B woke main session A');
    assert.equal(result.structuredContent.sidecarRev, bridge.getRev(mainA).rev);
  } finally {
    await bridge.close();
  }
});

test('built Sidecar polls /api/rev for the current conversation before and after switching', async t => {
  const { dir } = fixture(t);
  const htmlPath = path.join(dir, 'app.html');
  fs.copyFileSync(appHtml, htmlPath);
  const urls = [];
  let conversationId = mainA;
  let missingUrl = false;
  function onRev(url) {
    if (url == null) missingUrl = true;
    else urls.push(url);
    return { rev: 1, bootId: 'v283' };
  }
  const host = await openSidecarApp({
    htmlPath, conversationId, onRev,
    onTool: async () => ({ structuredContent: {
      surface: 'aux_pane', boundConversationId: conversationId, unboundSession: false, sidecarRev: 1,
      settings: { locale: 'en' }, effectiveSettings: { locale: 'en' },
      activePlan: null, recentPlans: [], conversationPlans: [], workerStates: [],
    } }),
  });
  try {
    const consoleErrors = [];
    host.page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    await waitUntil(() => missingUrl || urls.length, 'no initial /api/rev request');
    if (missingUrl) {
      // Older preloads call onRev() without arguments. Observe the next real poll
      // before delegating to the unchanged transport, never synthesizing a query.
      await host.page.exposeFunction('observeRevUrl', onRev);
      await host.page.evaluate(() => {
        const fetch = window.sidecar.fetch.bind(window.sidecar);
        window.sidecar.fetch = (url, options) => {
          if (new URL(url, location.href).pathname === '/api/rev') window.observeRevUrl(String(url));
          return fetch(url, options);
        };
      });
      await waitUntil(() => urls.length, 'no observable /api/rev request');
    }
    const before = urls.splice(0);
    conversationId = mainB;
    await (host.emitConversation ?? host.emitConversationChange)(mainB);
    await waitUntil(() => urls.length >= 2, 'expected continuing /api/rev polling after the switch');
    assert.deepEqual(host.errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.ok(await host.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const [requests, expected] of [[before, mainA], [urls, mainB]]) {
      for (const raw of requests) {
        const url = new URL(raw, host.page.url());
        assert.equal(url.pathname, '/api/rev');
        assert.deepEqual(url.searchParams.getAll('conversationId'), [expected], String(raw));
      }
    }
  } finally {
    await host.close();
  }
});
