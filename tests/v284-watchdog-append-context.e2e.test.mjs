import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openApp } from './helpers/browser-host.mjs';

const root = path.resolve(process.env.SWARM_E2E_ROOT || fileURLToPath(new URL('../', import.meta.url)));
const uiDir = process.env.SWARM_E2E_UI_DIR || path.join(root, 'ui');
const requirePlugin = createRequire(path.join(root, 'package.json'));
const { Client } = requirePlugin('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = requirePlugin('@modelcontextprotocol/sdk/inMemory.js');
const load = file => import(pathToFileURL(path.join(root, file)));
const { CodexSwarmStore } = await load('src/store.mjs');
const { CodexSwarmRunner } = await load('src/codex-runner.mjs');
const { createCodexSwarmServer } = await load('src/server.mjs');
const { PlanAutoWakeManager } = await load('sidecars/codex_swarm_board/main.mjs');
const conversationId = 'v284-regression';
const model = 'gpt-6.2-sol';
const worker = name => ({
  name, role: 'tester', model, reasoningEffort: 'high',
  workspace: 'inherit', sandbox: 'read-only', task: 'Verify the Holo fix',
});
const task = cwd => ({
  conversationId, cwd, swarmTitle: 'Holo 修复', goal: 'Verify Holo', workers: [worker('worker-a')],
});

// The status service and binary discovery can consult the environment even with an injected client.
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cswarm-v284-e2e-'));
  const ctx = { cwd, codexHome: path.join(cwd, 'codex'), dataDir: path.join(cwd, 'data') };
  const env = {
    CODEX_HOME: ctx.codexHome, CODEX_SWARM_DATA_DIR: ctx.dataDir, CODEX_PATH_OVERRIDE: process.execPath,
  };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(async () => {
    try {
      await ctx.close?.();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
  fs.mkdirSync(ctx.codexHome);
  Object.assign(process.env, env);
  return ctx;
}

async function until(read, message, timeoutMs = 3000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = read();
    if (result) return result;
    await delay(15);
  } while (performance.now() < deadline);
  assert.fail(message);
}

// Each real runner turn owns a distinct stream. The abort listener lets iterator.return()
// drain a deliberately silent stream even when a test fails before releasing the turn.
function controlledCodex({ command = false, onResume } = {}) {
  const turns = [];
  function thread(id, resumed) {
    return {
      id,
      async runStreamed(prompt, { signal }) {
        const turn = { id, resumed, signal, prompt };
        const pending = new Promise(resolve => { turn.release = resolve; });
        signal.addEventListener('abort', turn.release, { once: true });
        turns.push(turn);
        if (resumed) onResume?.(id);
        async function* events() {
          turn.startedAt = performance.now();
          yield { type: 'thread.started', thread_id: id };
          if (command) {
            const item = { id: 'cmd-1', type: 'command_execution', command: 'npm test' };
            yield { type: 'item.started', item: { ...item, status: 'in_progress' } };
            await delay(400, undefined, { signal });
            yield { type: 'item.completed', item: { ...item, status: 'completed', exit_code: 0 } };
          } else {
            await pending;
            signal.throwIfAborted();
          }
          yield { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } };
        }
        return { events: events() };
      },
    };
  }
  const createCodexClient = () => ({
    startThread: () => thread(randomUUID(), false),
    resumeThread: id => thread(id, true),
  });
  return { createCodexClient, turns };
}

async function startWorker(t, apiIdleTimeoutMs, options) {
  const ctx = fixture(t);
  const store = new CodexSwarmStore(ctx.dataDir);
  const plan = store.createPlan({ ...task(ctx.cwd), approvalMode: 'auto' });
  const { turns, createCodexClient } = controlledCodex(options);
  const runner = new CodexSwarmRunner({ store, createCodexClient, apiIdleTimeoutMs, heartbeatIntervalMs: 60 });
  ctx.close = () => runner.shutdownAll();
  runner.startPlan(plan.id);
  const state = () => store.getWorkerState(plan.id, 'worker-a');
  await until(() => state()?.threadId, 'thread.started was not persisted');
  return { state, turn: turns[0] };
}

test('v2.8.4 1A silent API aborts promptly as a resumable failure despite live heartbeats', async t => {
  const { state, turn } = await startWorker(t, 250);
  await until(() => ['failed', 'cancelled', 'completed'].includes(state().status),
    'silent stream still running after 1 s', 1000);
  const elapsed = performance.now() - turn.startedAt;
  const final = state();
  assert.equal(final.status, 'failed');
  assert.equal(final.errorCode, 'WORKER_API_IDLE_TIMEOUT');
  assert.equal(final.threadId, turn.id);
  assert.equal(turn.signal.aborted, true);
  assert.ok(elapsed >= 230 && elapsed <= 1000, `timeout after ${elapsed} ms`);
});

test('v2.8.4 1B a 400 ms local command survives a 200 ms API timeout', async t => {
  const { state, turn } = await startWorker(t, 200, { command: true });
  await until(() => state().inCommand === true, 'command start was not recorded', 1000);
  await until(() => state().status !== 'running', 'turn did not finish after item.completed');
  assert.equal(state().status, 'completed');
  assert.equal(state().inCommand, false);
  assert.equal(turn.signal.aborted, false);
});

test('v2.8.4 1C lease heartbeats never refresh the stream event timestamp', async t => {
  const { state, turn } = await startWorker(t, 3000);
  const first = state();
  assert.ok(Number.isFinite(Date.parse(first.lastEventAt)));
  assert.ok(Number.isFinite(Date.parse(first.heartbeatAt)));
  await until(() => Date.parse(state().heartbeatAt) >= Date.parse(first.heartbeatAt) + 100,
    '60 ms heartbeats did not progress', 1000);
  assert.equal(state().status, 'running');
  assert.equal(state().lastEventAt, first.lastEventAt);
  turn.release();
  await until(() => state().status === 'completed', 'worker did not complete after release');
});

test('v2.8.4 2 Sidecar warns once without stopping the worker or consuming its terminal wake', async t => {
  const ctx = fixture(t);
  const store = new CodexSwarmStore(ctx.dataDir);
  const { id } = store.createPlan({ ...task(ctx.cwd), approvalMode: 'auto' });
  store.markPlanLaunched(id);
  const now = Date.now();
  const ago = ms => new Date(now - ms).toISOString();
  store.upsertWorkerState(id, 'worker-a', {
    status: 'running', ownerPid: process.pid, heartbeatAt: ago(0), runId: randomUUID(),
    inCommand: true, lastEventAt: ago(500), turnStartedAt: ago(600), startedAt: ago(600),
  });
  store.armPlanAutoWake(id, { nowMs: now });
  const sent = [];
  const manager = new PlanAutoWakeManager({
    store, nowFn: () => now, cmdIdleWarnMs: 200, longRunWarnMs: 250,
    sendMessageFn: async (cid, text) => { sent.push({ cid, text }); },
  });
  ctx.close = () => manager.close();
  const armed = () => store.getPlan(id).autoWake.armed;
  await manager.scanNow();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cid, conversationId);
  assert.match(sent[0].text, /巡检|预警/);
  assert.match(sent[0].text, /未.{0,6}(中止|终止|停止|取消)/);
  assert.match(sent[0].text, /worker-a/);
  assert.match(sent[0].text, /命令.*静默/);
  assert.match(sent[0].text, /超长运行|长时运行/);
  assert.equal(armed(), true);
  await manager.scanNow();
  assert.equal(sent.length, 1);
  assert.equal(armed(), true);
  assert.equal(store.getWorkerState(id, 'worker-a').status, 'running');
  assert.ok(!store.getWorkerState(id, 'worker-a').stopRequestedAt);

  store.updateWorkerState(id, 'worker-a', { status: 'completed', inCommand: false, finishedAt: ago(0) });
  await manager.scanNow();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].cid, conversationId);
  assert.match(sent[1].text, /全部结束|全部完成|settled/i);
  assert.equal(armed(), false);
});

async function livePlan(t, { onResume, ...injections } = {}) {
  const ctx = fixture(t);
  const modelsCachePath = path.join(ctx.codexHome, 'models_cache.json');
  fs.writeFileSync(modelsCachePath, JSON.stringify({ models: [{
    slug: model, display_name: 'GPT-6.2 Sol', visibility: 'list',
    supported_reasoning_levels: [{ effort: 'high' }], default_reasoning_level: 'high',
  }] }));
  const { createCodexClient, turns } = controlledCodex({ onResume });
  const { server, store, runner } = createCodexSwarmServer({
    dataDir: ctx.dataDir, pluginRoot: root, modelsCachePath, createCodexClient,
    disableScheduler: true, enableStatusBackgroundRefresh: false, ...injections,
  });
  const client = new Client({ name: 'v284-e2e', version: '2.8.4' });
  ctx.close = async () => {
    await runner.shutdownAll();
    await Promise.all([client.close(), server.close()]);
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const request = (name, args) => client.callTool({ name, arguments: { conversationId, ...args } });
  async function call(name, args) {
    const result = await request(name, args);
    assert.ok(!result.isError, `${name}: ${result.content?.[0]?.text}`);
    return result.structuredContent;
  }
  const mode = defaultApprovalMode => call('codex_set_settings', { scope: 'conversation', defaultApprovalMode });
  await mode('auto');
  const { plan } = await call('codex_plan_create', task(ctx.cwd));
  assert.equal(plan.taskNumber, 1);
  await call('codex_swarm_run', { planId: plan.id });
  const state = (name = 'worker-a') => store.getWorkerState(plan.id, name);
  await until(() => state()?.threadId, 'worker-a never started');
  const original = state();
  assert.equal(original.status, 'running');
  assert.ok(original.runId);
  assert.equal(original.threadId, turns[0].id);

  async function assertRoster(names) {
    const current = store.getPlan(plan.id);
    assert.equal(current.status, 'launched');
    assert.equal(current.taskNumber, plan.taskNumber);
    assert.deepEqual(current.workers.map(w => w.name), names);
    for (const name of names) {
      await until(() => state(name)?.threadId, `${name} did not start in ${plan.id}`);
      assert.equal(state(name).status, 'running');
    }
    assert.equal(state().runId, original.runId);
    assert.equal(state().threadId, original.threadId);
    assert.equal(turns[0].signal.aborted, false);
    assert.equal(turns.length, names.length);
    assert.deepEqual(names.map(name => state(name).threadId).sort(), turns.map(turn => turn.id).sort());
  }
  async function complete() {
    for (const turn of turns) turn.release();
    const names = store.getPlan(plan.id).workers.map(w => w.name);
    await until(() => names.every(name => state(name)?.status === 'completed'), 'workers did not settle');
  }
  return { call, request, mode, store, planId: plan.id, turns, assertRoster, complete, ctx };
}

function assertToolError(result, code) {
  assert.equal(result.isError, true, result.content?.[0]?.text);
  assert.equal(result.structuredContent?.errorCode, code, result.content?.[0]?.text);
}

test('v2.8.4 3A auto appends to task #1, preserves the live turn and refuses a settled plan', async t => {
  const { call, request, store, planId, assertRoster, complete } = await livePlan(t);
  const append = name => call('codex_plan_add_workers', { planId, workers: [worker(name)] });
  const ids = () => store.listPlansForConversation(conversationId, 0).map(p => p.id);
  const added = await append('worker-b');
  assert.equal(added.plan.id, planId);
  assert.deepEqual(ids(), [planId]);
  await assertRoster(['worker-a', 'worker-b']);

  await append('worker-a');
  assert.deepEqual(ids(), [planId]);
  await assertRoster(['worker-a', 'worker-b', 'worker-a-2']);
  await complete();
  const rejected = await request('codex_plan_add_workers', { planId, workers: [worker('worker-c')] });
  assertToolError(rejected, 'PLAN_ALREADY_SETTLED');
  assert.deepEqual(ids(), [planId]);
  assert.equal(store.getPlan(planId).workers.length, 3);
});

test('v2.8.4 3B confirm merges only after approval and leaves one task in the switcher', async t => {
  const { mode, call, planId, store, assertRoster, complete } = await livePlan(t);
  await mode('confirm');
  const { plan: draft } = await call('codex_plan_add_workers', { planId, workers: [worker('worker-b')] });
  assert.notEqual(draft.id, planId);
  assert.equal(draft.status, 'awaiting_approval');
  assert.equal(draft.cardMode, 'append_active_plan');
  assert.equal(draft.targetPlanId, planId);
  await assertRoster(['worker-a']);

  await call('codex_plan_approve', { planId: draft.id, decision: 'approve', actor: 'user', launch: true });
  await assertRoster(['worker-a', 'worker-b']);
  assert.equal(store.getPlan(draft.id).status, 'merged');
  const dashboard = await call('app_get_dashboard_state', { surface: 'aux_pane' });
  assert.equal(dashboard.activePlan.id, planId);
  assert.deepEqual(dashboard.conversationPlans.map(p => p.id), [planId]);
  await complete();
});

test('v2.8.4 3A codex_plan_create with appendToPlanId joins the same running task', async t => {
  const { call, planId, ctx, assertRoster, complete, store } = await livePlan(t);
  await call('codex_plan_create', {
    ...task(ctx.cwd), appendToPlanId: planId, workers: [worker('worker-b')],
  });
  await assertRoster(['worker-a', 'worker-b']);
  assert.deepEqual(store.listPlansForConversation(conversationId, 0).map(p => p.id), [planId]);
  await complete();
});

test('v2.8.4 4A large rollout uses the latest per-turn tokens, not the cumulative count', async t => {
  const { codexHome } = fixture(t);
  const { inspectThreadContextUsage } = await load('src/codex-context.mjs');
  const threadId = randomUUID();
  const sessions = path.join(codexHome, 'sessions', '2026', '12', '26');
  fs.mkdirSync(sessions, { recursive: true });
  const file = path.join(sessions, 'rollout-2026-12-26T12-00-00-' + threadId + '.jsonl');
  const event = payload => JSON.stringify({ type: 'event_msg', payload }) + '\n';
  const tokens = total_tokens => event({ type: 'token_count', info: {
    model_context_window: 258400, last_token_usage: { total_tokens },
    total_token_usage: { total_tokens: 980000 },
  } });
  const message = event({ type: 'agent_message', message: 'x'.repeat(4096) });
  fs.writeFileSync(file, tokens(30000) + message.repeat(512) + tokens(180000) + event({ type: 'task_complete' }));
  const usage = await inspectThreadContextUsage(threadId, { codexHome });
  assert.equal(usage.available, true);
  assert.equal(usage.usedTokens, 180000);
  assert.equal(usage.contextWindow, 258400);
  assert.equal(usage.usedPercent, 69.7);
  assert.equal(usage.health, 'warn');
  assert.equal(usage.recommendedAction, 'compact_then_reuse');
});

// Node runs the extensionless "app-server" script in the child's private cwd.
// The ack alone must not release the caller before the completion notification.
const appServer = `
const fs = require('node:fs');
const lines = require('node:readline').createInterface({ input: process.stdin });
const send = packet => console.log(JSON.stringify({ jsonrpc: '2.0', ...packet }));
lines.on('line', line => {
  fs.appendFileSync('requests.jsonl', line + '\\n');
  const { method, id, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { userAgent: 'mock/1' } });
  if (method === 'thread/resume') send({ id, result: { thread: { id: params.threadId, turns: [] } } });
  if (method !== 'thread/compact/start') return;
  if (process.env.UNSUPPORTED === 'yes') {
    send({ id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  send({ id, result: {} });
  setTimeout(() => {
    fs.writeFileSync('completed', 'yes');
    send({ method: 'item/completed', params: {
      threadId: params.threadId, turnId: 't1', item: { type: 'contextCompaction', id: 'c1' },
    } });
  }, 100);
});
`;

for (const unsupported of [false, true]) {
  const scenario = unsupported ? 'reports Method not found' : 'waits for contextCompaction';
  test('v2.8.4 4B native app-server ' + scenario, async t => {
    const ctx = fixture(t);
    const { compactCodexThread } = await load('src/codex-context.mjs');
    const threadId = randomUUID();
    fs.writeFileSync(path.join(ctx.cwd, 'package.json'), '{"type":"commonjs"}');
    fs.writeFileSync(path.join(ctx.cwd, 'app-server'), appServer);
    const result = await compactCodexThread(threadId, {
      codexHome: ctx.codexHome, codexBinary: process.execPath, timeoutMs: 4000,
      spawnFn(file, args, options) {
        const child = spawn(file, args, {
          ...options, cwd: ctx.cwd, env: { ...options.env, UNSUPPORTED: unsupported ? 'yes' : 'no' },
        });
        const closed = new Promise(resolve => child.once('close', resolve));
        ctx.close = async () => {
          if (child.exitCode === null && !child.killed) child.kill();
          await closed;
        };
        return child;
      },
    });
    const log = fs.readFileSync(path.join(ctx.cwd, 'requests.jsonl'), 'utf8');
    const requests = log.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(requests.map(r => r.method), [
      'initialize', 'initialized', 'thread/resume', 'thread/compact/start',
    ]);
    assert.ok(requests.every(r => r.jsonrpc === '2.0'));
    assert.equal(requests[1].id, undefined);
    assert.equal(requests[2].params.threadId, threadId);
    assert.equal(requests[3].params.threadId, threadId);
    if (unsupported) {
      assert.equal(result.ok, false);
      assert.equal(result.unsupported, true);
    } else {
      assert.equal(result.ok, true, result.error);
      assert.ok(fs.existsSync(path.join(ctx.cwd, 'completed')), 'returned on RPC ack before item/completed');
    }
  });
}

for (const [usedPercent, flags, scenario] of [
  [30, {}, 'healthy resumes directly'],
  [68, {}, 'warning compacts once before resume'],
  [85, {}, 'overload blocks a normal follow-up'],
  [85, { force: true }, 'force allows an overloaded follow-up'],
  [85, { compactFirst: true }, 'compactFirst compacts an overloaded thread before resume'],
]) {
  test('v2.8.4 4C codex_worker_send ' + scenario, async t => {
    const actions = [];
    const inspected = [];
    let compacted = false;
    const { request, planId, complete, turns } = await livePlan(t, {
      inspectThreadContextFn(threadId) {
        inspected.push(threadId);
        const pct = compacted ? 20 : usedPercent;
        return {
          threadId, available: true, contextWindow: 258400, usedTokens: 2584 * pct,
          usedPercent: pct, compactedCount: Number(compacted),
          health: pct >= 80 ? 'critical' : pct >= 60 ? 'warn' : 'healthy',
          recommendedAction: pct >= 80 ? 'new_worker' : pct >= 60 ? 'compact_then_reuse' : 'reuse',
        };
      },
      async compactThreadFn(threadId) {
        actions.push(['compact', threadId]);
        compacted = true;
        return { ok: true, threadId, method: 'thread/compact/start' };
      },
      onResume: id => actions.push(['resume', id]),
    });
    await complete();
    const threadId = turns[0].id;
    inspected.length = 0;
    const message = 'Verify the latest Holo changes';
    const result = await request('codex_worker_send', { planId, workerName: 'worker-a', message, ...flags });
    assert.ok(inspected.includes(threadId), 'original thread was never inspected');
    if (usedPercent === 85 && !flags.force && !flags.compactFirst) {
      assertToolError(result, 'CONTEXT_OVERLOADED');
      assert.deepEqual(actions, []);
      assert.equal(turns.length, 1);
      return;
    }

    assert.ok(!result.isError, result.content?.[0]?.text);
    await until(() => turns.length === 2, 'no follow-up turn started');
    assert.equal(turns[1].resumed, true);
    assert.equal(turns[1].id, threadId);
    assert.equal(turns[1].prompt, message);
    if (usedPercent === 30) {
      assert.deepEqual(actions, [['resume', threadId]]);
    } else if (usedPercent === 68 || flags.compactFirst) {
      assert.deepEqual(actions, [['compact', threadId], ['resume', threadId]]);
      assert.match(result.content[0].text, /已压缩|compacted/i);
    }
    await complete();
  });
}

const uiModel = {
  slug: model, displayName: 'GPT-6.2 Sol',
  supportedEfforts: ['high'], supportedReasoningLevels: [{ effort: 'high' }], defaultReasoningLevel: 'high',
};
const catalog = { allModels: [uiModel], groups: [{ models: [uiModel] }] };

async function openBuilt(ctx, file, options) {
  const htmlPath = path.join(ctx.cwd, file);
  fs.copyFileSync(path.join(uiDir, file), htmlPath);
  const host = await openApp({
    htmlPath, locale: 'zh-CN', viewport: { width: 420, height: 860 }, ...options,
  });
  const closeServer = ctx.close;
  ctx.close = async () => {
    try {
      await host.close();
      assert.deepEqual(host.errors, []);
    } finally {
      await closeServer?.();
    }
  };
  host.page.on('console', message => {
    if (message.type() === 'error') host.errors.push(message.text());
  });
  return host;
}

async function checkWidth(frame) {
  const overflow = await frame.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'horizontal overflow: ' + overflow + ' px');
}

test('v2.8.4 5A a critical worker shows 83% and the API idle control saves a new timeout', async t => {
  const ctx = fixture(t);
  const activePlan = { ...task(ctx.cwd), id: 'plan-live', taskNumber: 33, status: 'launched' };
  const contextUsage = {
    available: true, usedTokens: 215000, contextWindow: 258400,
    usedPercent: 83.2, compactedCount: 1, health: 'critical',
  };
  const settings = { locale: 'zh-CN', workerApiIdleTimeoutMin: 10 };
  const { frame, calls } = await openBuilt(ctx, 'app.html', {
    onTool: async (name, args) => {
      if (name === 'codex_set_settings') settings.workerApiIdleTimeoutMin = args.workerApiIdleTimeoutMin;
      return { structuredContent: {
        surface: 'aux_pane', boundConversationId: conversationId, unboundSession: false,
        settings, effectiveSettings: settings, globalSettings: settings, catalog,
        activePlan, recentPlans: [activePlan], conversationPlans: [activePlan],
        workerStates: [{ workerName: 'worker-a', status: 'running', model, contextUsage }],
      } };
    },
  });
  await frame.locator('button[data-subview="workers"]').click();
  const pill = frame.locator('[data-toggle-member="worker-a"] .ctx-usage-pill.is-critical');
  await pill.waitFor({ state: 'visible' });
  assert.match(await pill.innerText(), /\b83(?:\.2)?%/);
  await checkWidth(frame);

  await frame.locator('#btn-open-settings').click();
  const group = frame.locator('#screen-settings').getByRole('group', { name: 'API 静默超时' });
  await group.locator('[data-guard-value="10"][aria-pressed="true"]').waitFor();
  await group.locator('button[data-guard-value="5"]').click();
  await group.locator('[data-guard-value="5"][aria-pressed="true"]').waitFor();
  const saves = calls.filter(c => c.name === 'codex_set_settings');
  assert.deepEqual(saves.map(c => c.arguments.workerApiIdleTimeoutMin), [5]);
  await checkWidth(frame);
});

test('v2.8.4 5B the inline card names the active task and freezes once merged', async t => {
  const ctx = fixture(t);
  const draft = {
    id: 'plan-draft', status: 'awaiting_approval', approvalMode: 'confirm',
    cardMode: 'append_active_plan', targetPlanId: 'plan-live', targetTaskNumber: 33,
    targetSwarmTitle: 'Holo 修复', targetActiveWorkerCount: 1,
    swarmTitle: '增派验证', workers: [worker('worker-b')],
  };
  const { frame, calls } = await openBuilt(ctx, 'approval-card.html', {
    viewport: { width: 320, height: 760 },
    toolResult: { structuredContent: { plan: draft } },
    onTool: async name => {
      if (name === 'app_get_dashboard_state') {
        return { structuredContent: { activePlan: draft, settings: { locale: 'zh-CN' }, catalog } };
      }
      if (name === 'app_get_plan_status') {
        return { structuredContent: { id: draft.id, status: draft.status, locale: 'zh-CN' } };
      }
      if (name === 'codex_plan_approve') {
        draft.status = 'merged';
        draft.mergedIntoPlanId = draft.targetPlanId;
      }
      return { structuredContent: { plan: draft } };
    },
  });
  const context = frame.locator('#card-team-context');
  await context.waitFor({ state: 'visible' });
  const text = await context.innerText();
  assert.match(text, /原地加入/);
  assert.match(text, /#33/);
  assert.match(text, /Holo 修复/);
  assert.match(text, /1\s*名子代理/);
  const approve = frame.locator('#btn-approve-launch');
  assert.match(await approve.innerText(), /同意并原地加入/);
  await checkWidth(frame);
  await approve.click();
  await frame.locator('.inline-dialog.readonly .card-footer', { hasText: '已原地加入' }).waitFor();
  assert.equal(await frame.locator('#btn-approve-launch, #btn-reject-toggle').count(), 0);
  const approval = calls.find(c => c.name === 'codex_plan_approve').arguments;
  assert.equal(approval.planId, draft.id);
  assert.equal(approval.decision, 'approve');
  assert.equal(approval.launch, true);
  await checkWidth(frame);
});

// A real approval has two identities: the card stays pinned to the draft while the
// host must be notified about the live plan. Exercise the actual MCP response shape.
test('v2.8.4 5C inline approval through MCP keeps the merged card and wakes the live plan', async t => {
  const { ctx, planId, mode, request, store, assertRoster, complete } = await livePlan(t);
  await mode('confirm');
  const toolResult = await request('codex_plan_add_workers', { planId, workers: [worker('worker-b')] });
  assert.ok(!toolResult.isError, toolResult.content[0].text);
  const draftId = toolResult.structuredContent.plan.id;
  const { frame, messages } = await openBuilt(ctx, 'approval-card.html', { toolResult, onTool: request });
  await frame.locator('#btn-approve-launch').click();
  await until(() => store.getPlan(draftId).status === 'merged', 'approval did not merge the draft');
  await assertRoster(['worker-a', 'worker-b']);
  await frame.locator('#btn-approve-launch').waitFor({ state: 'detached' });
  assert.match(await frame.locator('body').innerText(), /已原地加入/);
  await until(() => messages.length, 'approval did not notify the coordinator');
  assert.ok(JSON.stringify(messages[0]).includes(planId), 'wake did not identify the live plan');
  await complete();
});

test('v2.8.4 6A CLI tiers distinguish inheriting config.toml from explicitly disabling speed', async t => {
  const ctx = fixture(t);
  const { buildExecArgs } = await load('src/codex-exec-client.mjs');
  const runner = new CodexSwarmRunner({
    store: new CodexSwarmStore(ctx.dataDir), createCodexClient: options => options,
  });
  ctx.close = () => runner.shutdownAll();
  const follow = runner.buildCodexClient('default');
  assert.ok(!Object.hasOwn(follow.config || {}, 'service_tier'));
  assert.ok(!buildExecArgs(follow).some(arg => arg.startsWith('service_tier=')));
  for (const [tier, value] of [['priority', 'priority'], ['off', '']]) {
    const options = runner.buildCodexClient(tier);
    assert.deepEqual(options.config, { service_tier: value });
    const args = buildExecArgs(options);
    const index = args.indexOf(`service_tier="${value}"`);
    assert.equal(args[index - 1], '--config', args.join(' '));
  }
});

test('v2.8.4 6B codex_set_settings isolates an off override and resets it to the global tier', async t => {
  const { call, store, complete } = await livePlan(t);
  await complete();
  const { CONVERSATION_OVERRIDABLE_KEYS } = await load('src/store.mjs');
  const scope = 'conversation';
  const saved = await call('codex_set_settings', { scope, defaultCodexServiceTier: 'off' });
  assert.ok(CONVERSATION_OVERRIDABLE_KEYS.includes('defaultCodexServiceTier'));
  assert.equal(saved.settingsOverride.defaultCodexServiceTier, 'off');
  const tier = cid => store.getEffectiveSettings(cid).settings.defaultCodexServiceTier;
  assert.equal(tier(conversationId), 'off');
  assert.equal(tier('other-conversation'), 'default');
  assert.equal(store.getSettings().defaultCodexServiceTier, 'default');
  await call('codex_set_settings', { scope, resetConversationOverrides: true });
  assert.equal(tier(conversationId), 'default');
});

for (const [scenario, terminal, expected] of [
  ['turn.completed', { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }, 'completed'],
  ['turn.failed', { type: 'turn.failed', error: { message: 'Retries exhausted' } }, 'failed'],
  ['end of stream', null, 'failed'],
]) {
  test('v2.8.4 6C Reconnecting followed by ' + scenario, async t => {
    const ctx = fixture(t);
    const store = new CodexSwarmStore(ctx.dataDir);
    const plan = store.createPlan({ ...task(ctx.cwd), approvalMode: 'auto' });
    const message = 'Reconnecting... 1/5 (stream disconnected before completion)';
    async function* events() {
      yield { type: 'thread.started', thread_id: randomUUID() };
      yield { type: 'error', message };
      if (terminal) yield terminal;
    }
    const runner = new CodexSwarmRunner({
      store, createCodexClient: () => ({ startThread: () => ({ runStreamed: () => ({ events: events() }) }) }),
    });
    ctx.close = () => runner.shutdownAll();
    runner.startPlan(plan.id);
    const state = () => store.getWorkerState(plan.id, 'worker-a');
    await until(() => state()?.finishedAt, 'worker did not settle');
    const final = state();
    assert.equal(final.status, expected);
    assert.equal(final.error, terminal ? terminal.error?.message ?? null : message);
  });
}

test('v2.8.4 6D Sidecar saves speed by scope and restores the selection after reload and reset', async t => {
  const ctx = fixture(t);
  const { openSidecarApp } = await import('./helpers/browser-host.mjs');
  const globalSettings = { locale: 'zh-CN', defaultCodexServiceTier: 'default' };
  let settingsOverride = {};
  const host = await openSidecarApp({
    htmlPath: path.join(uiDir, 'app.html'), conversationId,
    onTool: async (name, args) => {
      if (name === 'codex_set_settings') {
        if (args.resetConversationOverrides) settingsOverride = {};
        else if (args.scope === 'conversation') settingsOverride.defaultCodexServiceTier = args.defaultCodexServiceTier;
        else globalSettings.defaultCodexServiceTier = args.defaultCodexServiceTier;
      }
      const settings = { ...globalSettings, ...settingsOverride };
      return { structuredContent: {
        surface: 'aux_pane', boundConversationId: conversationId, unboundSession: false,
        settings, effectiveSettings: settings, globalSettings, settingsOverride, catalog,
        overrideActive: Boolean(settingsOverride.defaultCodexServiceTier),
      } };
    },
  });
  const { page, calls, errors } = host;
  ctx.close = async () => { await host.close(); assert.deepEqual(errors, []); };
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const button = tier => page.locator(`button[data-service-tier="${tier}"]`);
  async function selected(tier) {
    await page.locator(`[data-service-tier="${tier}"].active-iris[aria-pressed="true"]`).waitFor();
    assert.equal(await page.locator('[data-service-tier].active-iris').count(), 1);
    await checkWidth(page);
  }
  await page.locator('#btn-open-settings').click();
  await selected('default');
  assert.equal(await button('ultrafast').isVisible(), false);
  await button('off').click();
  await selected('off');
  await page.locator('#btn-scope-conversation').click();
  await button('priority').click();
  await selected('priority');
  const saves = calls.filter(c => c.name === 'codex_set_settings').map(c => c.arguments);
  assert.deepEqual(saves.map(s => s.defaultCodexServiceTier), ['off', 'priority']);
  assert.equal(saves[0].scope, undefined);
  assert.equal(saves[1].scope, 'conversation');
  assert.equal(saves[1].conversationId, conversationId);
  await page.reload();
  await page.locator('#btn-open-settings').click();
  await selected('priority');
  await page.locator('#btn-scope-global').click();
  await selected('off');
  await page.locator('#btn-scope-conversation').click();
  await selected('priority');
  await page.locator('#btn-reset-conv-overrides').click();
  await page.locator('#btn-reset-conv-confirm').click();
  await selected('off');
});
