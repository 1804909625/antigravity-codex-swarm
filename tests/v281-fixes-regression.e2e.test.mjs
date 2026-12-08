import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openApp, openSidecarApp } from './helpers/browser-host.mjs';
import { isolateGitEnvironment } from './helpers/git-environment.mjs';

isolateGitEnvironment();
const repo = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(process.env.SWARM_E2E_ROOT || repo);
const appHtml = path.join(process.env.SWARM_E2E_UI_DIR || path.join(repo, 'ui'), 'app.html');
const load = file => import(pathToFileURL(path.join(root, file)));
const requirePlugin = createRequire(path.join(root, 'package.json'));
const { Client } = requirePlugin('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = requirePlugin('@modelcontextprotocol/sdk/inMemory.js');
const { createCodexSwarmServer } = await load('src/server.mjs');
const { CodexSwarmStore } = await load('src/store.mjs');
const { detectGitChangedFiles } = await load('src/codex-runner.mjs');
const { evaluatePreToolUseGuard } = await load('hooks/sync-approval.mjs');
const { createCodexSwarmSidecarBridge, formatPlanAutoWakeMessage } = await load('sidecars/codex_swarm_board/main.mjs');
const { renderCleanMarkdown } = await load('ui-src/feed-utils.js');

// Remove the fixtures after per-test clients, browsers and filesystem watchers have closed.
const tempDirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-swarm-v281-'));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const rootCid = 'v281-main';
const childCid = 'v281-side';
const model = 'gpt-5.3-codex';
const worker = { name: 'verifier', role: 'verifier', task: 'Verify the release', workspace: 'inherit' };
const latest = { defaultApprovalMode: 'auto', modelSelectionMode: 'agent_auto', defaultCodexModel: model, defaultCodexEffort: 'medium' };

function planInput(conversationId, cwd, extra = {}) {
  return { conversationId, cwd, swarmTitle: 'Release team', goal: 'Verify the release', workers: [worker], ...extra };
}

async function connect(t) {
  const dir = tempDir();
  const dataDir = path.join(dir, 'data');
  const modelsCachePath = path.join(dir, 'models_cache.json');
  fs.writeFileSync(modelsCachePath, JSON.stringify({
    fetched_at: new Date().toISOString(), client_version: '0.118.0',
    models: [{ slug: model, display_name: 'GPT-5.3 Codex', visibility: 'list',
      default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] }],
  }));
  const { server, store, runner } = createCodexSwarmServer({
    dataDir, modelsCachePath, pluginRoot: repo, disableScheduler: true,
    createCodexClient: () => { throw new Error('Unexpected Codex SDK invocation'); },
    deleteSessionFn: () => { throw new Error('Fixture has no external sessions'); },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v281-regression', version: '1' });
  t.after(async () => {
    await runner.shutdownAll();
    await client.close();
    await server.close();
  });
  await server.connect(b);
  await client.connect(a);
  const call = (name, args) => client.callTool({ name, arguments: args });
  return { dir, store, call, dataDir };
}

function message(result) {
  return result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
}

function payload(result) {
  assert.ok(!result.isError, message(result));
  assert.ok(result.structuredContent, 'expected a structured MCP result');
  return result.structuredContent;
}

function assertSettingsSummary(text) {
  assert.match(text, /approval(?:Mode)?\s*[:=]\s*auto\b/i);
  assert.match(text, /selection(?:Mode)?\s*[:=]\s*agent_auto\b/i);
  assert.match(text, /(?:model|codex)\s*[:=]\s*gpt-5\.3-codex\b/i);
  assert.match(text, /effort\s*[:=]\s*medium\b/i);
}

function finishPlan(store, conversationId, parentConversationId) {
  const plan = store.createPlan(planInput(conversationId, store.dataDir, { approvalMode: 'auto', parentConversationId }));
  store.markPlanLaunched(plan.id);
  store.upsertWorkerState(plan.id, worker.name, { status: 'completed', lastMessage: 'Verified.' });
  return store.getPlan(plan.id);
}

test('Panel settings changed after Task 1 override a stale confirm on Task 2', async t => {
  const { call, dir, store } = await connect(t);
  const args = planInput(rootCid, dir, { approvalMode: 'confirm' });
  const first = payload(await call('codex_plan_create', args)).plan;
  assert.equal(first.status, 'awaiting_approval');
  // Record a completed first task so the server recognizes a new phase of the same team.
  store.transitionPlanStatus(first.id, 'awaiting_approval', p => ({ ...p, status: 'approved' }));
  store.markPlanLaunched(first.id);
  store.upsertWorkerState(first.id, worker.name, { status: 'completed' });
  const previous = store.getPlan(first.id);
  while (Date.now() <= Date.parse(previous.updatedAt)) await delay(1);
  payload(await call('codex_set_settings', { scope: 'global', ...latest }));
  assert.ok(Date.parse(store.getSettings().updatedAt) > Date.parse(previous.updatedAt));

  const second = await call('codex_plan_create', { ...args, goal: 'Verify phase two', swarmTitle: 'Phase two' });
  assert.equal(payload(second).plan.approvalMode, 'auto');
  assert.equal(second.structuredContent.plan.status, 'approved');
  // An ordinary "Auto-approved" launch instruction alone does not explain the override.
  assert.match(message(second), /(?:ignor|overr[io]|stale|supersed|newer|inertial|忽略|覆盖|惯性|最新)/i);
});

test('An explicit confirm in a new conversation takes precedence over the global auto default', async t => {
  const { call, dir } = await connect(t);
  payload(await call('codex_set_settings', { scope: 'global', ...latest }));
  const plan = payload(await call('codex_plan_create', planInput('v281-fresh', dir, { approvalMode: 'confirm' }))).plan;
  assert.equal(plan.approvalMode, 'confirm');
  assert.equal(plan.status, 'awaiting_approval');
});

test('Worker status on the original plan reports current panel settings in both MCP representations', async t => {
  const { call, dir } = await connect(t);
  const plan = payload(await call('codex_plan_create', planInput(rootCid, dir, { approvalMode: 'confirm' }))).plan;
  payload(await call('codex_set_settings', { scope: 'global', ...latest }));
  const res = await call('codex_worker_status', { conversationId: rootCid, planId: plan.id });
  const settings = payload(res).effectiveSettings;
  assert.ok(settings, 'worker status must return effectiveSettings');
  assert.equal(settings.approval, latest.defaultApprovalMode);
  assert.equal(settings.selection, latest.modelSelectionMode);
  assert.equal(settings.model, latest.defaultCodexModel);
  assert.equal(settings.effort, latest.defaultCodexEffort);
  assertSettingsSummary(message(res));
});

test('/btw creation keeps child ownership and persists the parent through MCP', async t => {
  const { call, dir, store } = await connect(t);
  const res = await call('codex_plan_create', planInput(childCid, dir, { parentConversationId: rootCid }));
  const plan = payload(res).plan;
  for (const copy of [plan, store.getPlan(plan.id)]) {
    assert.equal(copy.conversationId, childCid);
    assert.equal(copy.parentConversationId, rootCid);
  }
});

test('/btw parent chains resolve to the root and do not accept cyclic links', () => {
  const store = new CodexSwarmStore(tempDir());
  finishPlan(store, childCid, rootCid);
  const nested = finishPlan(store, 'v281-grandchild', childCid);
  assert.equal(store.resolveRootConversationId(nested.conversationId), rootCid);
  assert.equal(nested.parentConversationId, rootCid);

  for (const [cid, parent] of [['v281-self', 'v281-self'], [rootCid, nested.conversationId]]) {
    assert.throws(() => store.setConversationParent(cid, parent), /cycl|self|loop|环/i);
    assert.equal(store.resolveRootConversationId(cid), cid);
  }
  assert.equal(store.resolveRootConversationId(childCid), rootCid);
});

test('/btw display is one-way and session discovery groups executed plans under the root', () => {
  const store = new CodexSwarmStore(tempDir());
  const main = finishPlan(store, rootCid);
  const side = finishPlan(store, childCid, rootCid);
  const sibling = finishPlan(store, 'v281-sibling', rootCid);
  const ids = cid => store.listPlansForDisplayConversation(cid, 0).map(p => p.id).sort();
  assert.deepEqual(ids(rootCid), [main.id, side.id, sibling.id].sort());
  assert.deepEqual(ids(childCid), [side.id]);
  const sessions = store.listAvailableSessions();
  assert.deepEqual(sessions.map(s => s.conversationId), [rootCid]);
  assert.equal(sessions[0].executedPlanCount, 3);
});

test('/btw querying a child plan from the root keeps the panel bound to the root', async t => {
  const { store, call } = await connect(t);
  const side = finishPlan(store, childCid, rootCid);
  const state = payload(await call('app_get_dashboard_state', { surface: 'aux_pane', conversationId: rootCid, planId: side.id }));
  assert.equal(state.activePlan?.id, side.id);
  assert.equal(state.boundConversationId, rootCid);
  assert.equal(state.activePlan.conversationId, childCid);
});

test('/btw strict settings overlay child on parent on global and fail closed for a corrupt parent', () => {
  const store = new CodexSwarmStore(tempDir());
  finishPlan(store, childCid, rootCid);
  store.updateSettings({ ...latest, defaultApprovalMode: 'confirm', defaultCodexEffort: 'high' });
  store.setConversationSettingsOverride(rootCid, { defaultApprovalMode: 'auto', defaultCodexEffort: 'medium' });
  store.setConversationSettingsOverride(childCid, { defaultCodexEffort: 'high' });
  const effective = store.getEffectiveSettings(childCid, { strict: true }).settings;
  assert.equal(effective.defaultApprovalMode, 'auto');
  assert.equal(effective.defaultCodexEffort, 'high');
  assert.equal(effective.defaultCodexModel, model);
  fs.writeFileSync(store.conversationPath(rootCid), '{', 'utf8');
  assert.throws(() => store.getEffectiveSettings(childCid, { strict: true }), /json|corrupt|parse/i);
});

test('/btw root reclaim preview and execution cover the same family of plans', async t => {
  const { store, call } = await connect(t);
  const main = finishPlan(store, rootCid);
  const side = finishPlan(store, childCid, rootCid);
  const unrelated = finishPlan(store, 'v281-unrelated');
  const dash = payload(await call('app_get_dashboard_state', { surface: 'aux_pane', conversationId: rootCid, planId: main.id }));
  assert.equal(dash.reclaimStats.reclaimablePlans, 1, 'only the child is reclaimable when the current plan is protected');
  const res = payload(await call('codex_reclaim_resources', {
    scope: 'conversation', conversationId: rootCid, protectPlanId: main.id, forceAllFinished: true,
  }));
  assert.equal(res.summary.reclaimedPlans, dash.reclaimStats.reclaimablePlans);
  assert.equal(res.reclaimStats.reclaimablePlans, 0);
  assert.equal(store.getPlan(side.id), null);
  assert.ok(store.getPlan(main.id));
  assert.ok(store.getPlan(unrelated.id));
});

test('/btw a side team alone cannot lock the main conversation', () => {
  const dataDir = tempDir();
  const store = new CodexSwarmStore(dataDir);
  finishPlan(store, childCid, rootCid);
  const decision = conversation_id => evaluatePreToolUseGuard({
    conversation_id, tool_name: 'invoke_subagent', tool_input: { TypeName: 'verifier' },
  }, { dataDir }).decision;
  assert.equal(decision(childCid), 'deny');
  assert.equal(decision(rootCid), 'allow');
});

test('Hook registration maps all four CLI events and routes run_workflow into PreToolUse', () => {
  // The source-build harness copies hooks/ but may leave its manifest in the checkout.
  const manifest = path.join(root, 'hooks.json');
  const group = JSON.parse(fs.readFileSync(fs.existsSync(manifest) ? manifest : path.join(repo, 'hooks.json'), 'utf8'))['codex-swarm-approval-sync'];
  for (const event of ['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation']) {
    const entries = group[event];
    const commands = entries.flatMap(entry => entry.hooks || [entry]).map(hook => hook.command);
    assert.ok(commands.some(cmd => cmd.split(/\s+/).includes('--event=' + event)), event + ': ' + commands);
  }
  assert.ok(group.PreToolUse.some(entry => new RegExp('^(?:' + entry.matcher + ')$').test('run_workflow')));
});

function runHook(dataDir, event, fields) {
  const json = execFileSync(process.execPath, [path.join(root, 'hooks/sync-approval.mjs'), '--event=' + event], {
    cwd: dataDir, env: { ...process.env, CODEX_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: dataDir },
    input: JSON.stringify({ conversation_id: rootCid, ...fields }), encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  return JSON.parse(json);
}

test('PreToolUse CLI routes run_workflow and parses a JSON-string browser tool_input', async t => {
  const dataDir = tempDir();
  finishPlan(new CodexSwarmStore(dataDir), rootCid);
  await t.test('run_workflow', () => {
    assert.equal(runHook(dataDir, 'PreToolUse', { tool_name: 'run_workflow', tool_input: {} }).decision, 'deny');
  });
  await t.test('browser', () => {
    const invoke = TypeName => runHook(dataDir, 'PreToolUse', {
      tool_name: 'invoke_subagent', tool_input: JSON.stringify({ TypeName, Prompt: 'Review the page' }),
    }).decision;
    assert.equal(invoke('browser'), 'allow');
    assert.equal(invoke('verifier'), 'deny');
  });
});

test('PreInvocation CLI finds the checkpoint transcript under artifactDirectoryPath', () => {
  const dataDir = tempDir();
  const plan = finishPlan(new CodexSwarmStore(dataDir), rootCid);
  const artifactDirectoryPath = path.join(dataDir, 'artifacts');
  const logsDir = path.join(artifactDirectoryPath, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({ type: 'CHECKPOINT', summary: 'Compacted' }) + '\n');
  const result = runHook(dataDir, 'PreInvocation', { artifactDirectoryPath });
  assert.ok(result.injectSteps?.some(step => step.systemMessage?.systemMessage?.includes(plan.id)), JSON.stringify(result));
});

function git(cwd, ...args) {
  execFileSync('git', args, { cwd, stdio: 'pipe', timeout: 10_000, windowsHide: true });
}

test('Git detects original UTF-8 paths for new files and the destination of a staged rename', () => {
  const dir = tempDir();
  git(dir, 'init', '-q');
  const old = '旧 文件.txt';
  const renamed = '中文目录/重命名 结果.txt';
  const added = '中文目录/带 空格 文件.txt';
  fs.writeFileSync(path.join(dir, old), 'tracked\n');
  git(dir, 'add', '--', old);
  git(dir, '-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', 'commit', '-qm', 'fixture');
  fs.mkdirSync(path.join(dir, '中文目录'));
  git(dir, 'mv', '--', old, renamed);
  fs.writeFileSync(path.join(dir, added), 'untracked\n');
  assert.deepEqual(detectGitChangedFiles(dir).sort(), [added, renamed].sort());
});

for (const init of [false, true]) {
  test((init ? 'Unborn Git repository' : 'Non-Git directory') + ' downgrades only implicit worktree isolation', async t => {
    const { call, dir } = await connect(t);
    const cwd = path.join(dir, 'workspace');
    fs.mkdirSync(cwd);
    if (init) git(cwd, 'init', '-q');
    const author = { name: 'builder', role: 'coder', task: 'Implement the change' };
    const args = planInput(rootCid, cwd, { workers: [author] });
    await t.test('implicit workspace', async () => {
      const result = await call('codex_plan_create', args);
      assert.equal(payload(result).plan.workers[0].workspace, 'inherit');
      assert.match(message(result), /git|commit|HEAD/i);
      assert.match(message(result), /inherit|direct workspace|当前目录/i);
    });
    await t.test('explicit share', async () => {
      const explicit = await call('codex_plan_create', {
        ...args, approvalMode: 'auto', workers: [{ ...author, workspace: 'share' }],
      });
      if (explicit.isError) {
        assert.match(message(explicit), /git|commit|HEAD/i);
        assert.ok(!explicit.structuredContent?.plan);
        return;
      }
      const plan = payload(explicit).plan;
      assert.equal(plan.workers[0].workspace, 'share');
      const launched = await call('codex_swarm_run', { conversationId: rootCid, planId: plan.id });
      if (launched.isError) {
        assert.match(message(launched), /WORKTREE_CREATION_FAILED|git worktree/i);
        return;
      }
      const [state] = payload(launched).workers;
      assert.equal(state.status, 'failed');
      assert.match(state.error, /WORKTREE_CREATION_FAILED|git worktree/i);
      assert.ok(!state.threadId);
    });
  });
}

test('Markdown double underscores preserve identifiers and emphasize prose', () => {
  for (const identifier of ['__init__', '__dirname', 'foo__bar__baz']) {
    const html = renderCleanMarkdown(identifier);
    assert.doesNotMatch(html, /<strong\b/i);
    assert.ok(html.includes(identifier), html);
  }
  assert.match(renderCleanMarkdown('See __bold text__ here.'), /See <strong>bold text<\/strong> here\./);
});

function dashboard(conversationId, goal, { response = '', planPatch = {}, revision } = {}) {
  const plan = { ...planInput(conversationId, '', { workers: [{ ...worker, model }] }), id: 'plan_v281_ui',
    status: 'launched', goal, ...planPatch };
  const summary = { ...plan, executed: true, workerCount: 1, completedCount: 1, turnNumber: 1 };
  return { structuredContent: {
    surface: 'aux_pane', boundConversationId: conversationId, unboundSession: false,
    settings: { locale: 'en' }, effectiveSettings: { locale: 'en' },
    activePlan: plan, recentPlans: [summary], conversationPlans: [summary],
    workerStates: [{ workerName: worker.name, status: 'completed', turns: [{ turnIndex: 1, status: 'completed', response }] }],
    ...(revision === undefined ? {} : { sidecarRev: revision }),
  } };
}

test('/btw panel marks a child plan in the root overview and plan picker', async t => {
  const { call, store } = await connect(t);
  const main = finishPlan(store, rootCid);
  const side = finishPlan(store, childCid, rootCid);
  const host = await openApp({ htmlPath: appHtml, toolResult: { structuredContent: { conversationId: rootCid, planId: side.id } },
    onTool: call,
  });
  t.after(() => host.close());
  const badge = host.frame.locator('#pane-overview .btw-side-badge');
  await badge.waitFor({ state: 'visible' });
  const label = /侧边会话|Side Q/i;
  assert.match(await badge.innerText(), label);
  const option = id => host.frame.locator('#conv-plan-select option[value="' + id + '"]');
  assert.match(await option(side.id).textContent(), label);
  assert.doesNotMatch(await option(main.id).textContent(), label);
  assert.deepEqual(host.errors, []);
});

test('Feed Markdown file links strip line fragments for the host file viewer and clipboard fallback', async t => {
  const file = 'file:///C:/Release%20Files/handler.mjs';
  const href = file + '#L10-L20';
  const host = await openSidecarApp({
    htmlPath: appHtml, conversationId: rootCid,
    onTool: async () => dashboard(rootCid, 'Review the handler', { response: '[Handler lines](' + href + ')' }),
  });
  t.after(() => host.close());
  const { frame } = host;
  await frame.locator('[data-subview="feed"]').click();
  const link = frame.locator('#board-stream a.md-link[href^="file:///"]');
  assert.equal(await link.getAttribute('href'), href);
  await frame.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async value => { window.copiedPath = value; },
    } });
    document.addEventListener('click', e => {
      if (e.target.closest('a.md-link')) window.fileClickHandled = e.defaultPrevented;
    });
  });
  await link.click();
  await frame.waitForFunction(() => window.fileClickHandled === true);
  await frame.getByText(/Opened in side pane.*handler\.mjs|已在侧栏打开.*handler\.mjs/i).waitFor();
  const request = host.uiCalls.find(r => r.action === 'toggleAuxPane');
  assert.deepEqual(request?.payload, { tabType: 'fileView', uri: file });
  assert.equal(await frame.evaluate(() => window.copiedPath), undefined);
  await frame.evaluate(() => { delete window.sidecar.ui.toggleAuxPane; });
  await link.click();
  await frame.waitForFunction(() => typeof window.copiedPath === 'string');
  const copied = await frame.evaluate(() => window.copiedPath);
  // Accept the normalized absolute path or a file URI. Both must identify the same file.
  const normalized = decodeURIComponent(copied).replace(/\\/g, '/').replace(/^file:\/\/\/|^\/(?=[A-Z]:\/)/i, '');
  assert.equal(normalized, 'C:/Release Files/handler.mjs');
  assert.deepEqual(host.errors, []);
});

test('Sidecar GET /api/rev returns a stable bootId that changes on a process restart', () => {
  const dataDir = tempDir();
  // The desktop-only SDK supplies the HTTP listener. Load the shipped Sidecar entrypoint,
  // register its actual page/API callbacks, and fetch the registered route over loopback.
  const sdkPath = path.join(dataDir, 'sidecar-sdk.mjs');
  fs.writeFileSync(sdkPath, [
    "import http from 'node:http';",
    'export class Response { constructor(body, options) { Object.assign(this, options, { body }); } }',
    'export class SidecarApp {',
    '  routes = new Map();',
    '  page() {}',
    "  api(path, handler, method) { this.routes.set(method + ' ' + path, handler); }",
    '  async run() {',
    '    this.server = http.createServer(async (req, res) => {',
    "      const handler = this.routes.get(req.method + ' ' + req.url);",
    '      if (!handler) { res.writeHead(404).end(); return; }',
    '      const reply = await handler();',
    "      res.writeHead(reply.status, { 'content-type': reply.contentType }).end(reply.body);",
    '    });',
    "    await new Promise(ok => this.server.listen(0, '127.0.0.1', ok));",
    '    setImmediate(async () => {',
    "      const url = 'http://127.0.0.1:' + this.server.address().port + '/api/rev';",
    '      const reads = [];',
    '      for (let i = 0; i < 2; i++) {',
    '        const res = await fetch(url);',
    '        reads.push({ status: res.status, body: await res.json() });',
    '      }',
    '      process.stdout.write(JSON.stringify(reads));',
    "      process.emit('SIGTERM');",
    '    });',
    '    return this.server;',
    '  }',
    '  close() { this.server.close(); }',
    '}',
  ].join('\n'));
  const loader = path.join(dataDir, 'load-sdk.mjs');
  fs.writeFileSync(loader, [
    'export function resolve(name, context, next) {',
    "  if (name === 'sidecar_sdk') return { url: new URL('./sidecar-sdk.mjs', import.meta.url).href, shortCircuit: true };",
    '  return next(name, context);',
    '}',
  ].join('\n'));
  const readBoot = () => {
    const stdout = execFileSync(process.execPath, ['--no-warnings', '--experimental-loader', pathToFileURL(loader).href,
      path.join(root, 'sidecars/codex_swarm_board/main.mjs')], {
      cwd: dataDir, env: { ...process.env, CODEX_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: dataDir },
      encoding: 'utf8', timeout: 10_000, windowsHide: true,
    });
    const [first, next] = JSON.parse(stdout);
    for (const read of [first, next]) {
      assert.equal(read.status, 200);
      assert.ok(Number.isFinite(read.body.rev));
      assert.equal(typeof read.body.bootId, 'string');
      assert.ok(read.body.bootId.trim().length > 0);
    }
    assert.equal(next.body.bootId, first.body.bootId);
    return first.body.bootId;
  };
  assert.notEqual(readBoot(), readBoot());
});

test('Sidecar backs off across consecutive 404s and resumes dashboard sync without user input', { timeout: 45_000 }, async t => {
  const polls = [];
  let servedRev = 1;
  const app = await openSidecarApp({ htmlPath: appHtml, conversationId: rootCid,
    onRev: () => {
      polls.push(performance.now());
      if (polls.length <= 3) return { status: 404 };
      servedRev = 2;
      return { rev: servedRev, bootId: 'current-boot' };
    },
    onTool: async () => dashboard(rootCid, 'Synced revision ' + servedRev, { revision: servedRev }),
  });
  t.after(() => app.close());
  await app.page.getByText('Synced revision 1', { exact: true }).waitFor();
  await app.page.getByText('Synced revision 2', { exact: true }).waitFor({ timeout: 39_000 });
  assert.ok(app.calls.filter(c => c.name === 'app_get_dashboard_state').length >= 2);
  const gaps = polls.slice(1, 4).map((time, i) => time - polls[i]);
  assert.ok(Math.max(...gaps.slice(1)) > 1.3 * gaps[0], 'expected slower retry after repeated 404s: ' + gaps);
  assert.deepEqual(app.errors, []);
});

test('Sidecar reloads the full dashboard after a new boot even when both revisions equal 1', async t => {
  let boot = 'first';
  const seen = new Set();
  const app = await openSidecarApp({ htmlPath: appHtml, conversationId: rootCid,
    onRev: () => { seen.add(boot); return { rev: 1, bootId: boot }; },
    onTool: async () => dashboard(rootCid, 'Snapshot from ' + boot, { revision: 1 }),
  });
  t.after(() => app.close());
  await app.page.getByText('Snapshot from first', { exact: true }).waitFor();
  const deadline = Date.now() + 5000;
  while (!seen.has('first') && Date.now() < deadline) await delay(25);
  assert.ok(seen.has('first'), 'expected an initial revision poll');
  const before = app.calls.filter(c => c.name === 'app_get_dashboard_state').length;
  boot = 'second';
  await app.page.getByText('Snapshot from second', { exact: true }).waitFor({ timeout: 8000 });
  assert.ok(seen.has('second'));
  assert.ok(app.calls.filter(c => c.name === 'app_get_dashboard_state').length > before);
  assert.deepEqual(app.errors, []);
});

test('Sidecar gives a friendly reconnect action on plugin unavailable and reloads when clicked', async t => {
  let online = false;
  const app = await openSidecarApp({ htmlPath: appHtml, conversationId: rootCid,
    onRev: () => ({ status: 404 }),
    onTool: async () => online ? dashboard(rootCid, 'Reconnected to the team') : {
      __httpStatus: 503, error: 'plugin unavailable', isError: true, content: [{ type: 'text', text: 'plugin unavailable' }],
    },
  });
  t.after(() => app.close());
  const button = app.page.getByRole('button', { name: /reconnect|重连/i });
  await button.waitFor({ state: 'visible' });
  const hint = await app.page.locator('#home-empty-hint').innerText();
  assert.match(hint, /reconnect|连接|重连/i);
  assert.doesNotMatch(hint, /__httpStatus|stack trace/i);
  online = true;
  await button.click();
  await app.page.getByText('Reconnected to the team', { exact: true }).waitFor();
  assert.deepEqual(app.errors, []);
});

function assertWakeInstructions(text) {
  assert.match(text, /codex_plan_create/);
  assert.match(text, /(?:never|do not|禁止|严禁)[^\n.]*invoke_subagent/i);
  assert.match(text, /run_workflow/);
  assertSettingsSummary(text);
}

test('Partial and final wake messages include the coordinator guard and effective settings', () => {
  const plan = { id: 'plan_v281_wake', workers: [worker] };
  for (const allSettled of [false, true]) {
    for (const locale of ['zh-CN', 'en']) {
      const states = [{ workerName: worker.name, status: allSettled ? 'completed' : 'running' }];
      assertWakeInstructions(formatPlanAutoWakeMessage(plan, states, locale, { allSettled, settings: latest }));
    }
  }
});

test('/btw auto-wake uses the parent projectId but sends current settings to the child conversation', async t => {
  const dataDir = tempDir();
  const lookedUp = [], wakes = [];
  const bridge = await createCodexSwarmSidecarBridge({
    dataDir, pluginRoot: repo, disableScheduler: true, enableAutoWake: true,
    getConversationMetadataFn: async cid => {
      lookedUp.push(cid);
      return { response: { conversationMetadata: { metadata: cid === rootCid ? { projectId: 'release-project' } : {} } } };
    },
    sendMessageFn: async (cid, text, options) => { wakes.push({ cid, text, options }); },
  });
  t.after(() => bridge.close());
  const { store } = bridge;
  const plan = store.createPlan(planInput(childCid, dataDir, { approvalMode: 'auto', parentConversationId: rootCid }));
  store.markPlanLaunched(plan.id);
  store.armPlanAutoWake(plan.id);
  store.updateSettings({ ...latest, defaultApprovalMode: 'confirm', locale: 'en' });
  store.setConversationSettingsOverride(childCid, { defaultApprovalMode: 'auto' });
  store.upsertWorkerState(plan.id, worker.name, { status: 'completed', lastMessage: 'Verified.' });
  await bridge.autoWake.scanNow();
  const deadline = Date.now() + 5000;
  while (wakes.length === 0 && Date.now() < deadline) await delay(25);
  assert.equal(wakes.length, 1);
  assert.ok(lookedUp.includes(childCid) && lookedUp.includes(rootCid), 'metadata lookups: ' + lookedUp);
  assert.equal(wakes[0].cid, childCid);
  assert.equal(wakes[0].options?.projectId, 'release-project');
  assertWakeInstructions(wakes[0].text);
});
