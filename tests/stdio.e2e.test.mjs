import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { pickEffortForRole, resolveWorkerDraft } from '../src/router.mjs';
import { openApp, openSidecarApp } from './helpers/browser-host.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.SWARM_E2E_ROOT || path.join(here, '..'));
const requireFromPlugin = createRequire(path.join(root, 'package.json'));
const { Client } = requireFromPlugin('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = requireFromPlugin('@modelcontextprotocol/sdk/client/stdio.js');
const thread = '00000000-1111-4222-8333-000000000009';
const worker = { name: 'reviewer', role: 'verifier', sandbox: 'read-only', workspace: 'inherit', task: 'Check the fixture' };
const model = (slug) => ({
  slug, default_reasoning_level: 'medium',
  supported_reasoning_levels: ['low', 'medium', 'high'].map(effort => ({ effort })),
  service_tiers: [{ id: 'priority' }],
});

// Only the native Codex program is replaced. The manifest entry point, MCP
// serialization, worker runner, official Codex SDK and its OS pipes are real.
// CODEX_PATH_OVERRIDE=node makes "codex exec ..." run this extensionless JS
// script in the temporary server cwd (portable to Windows without a shell).
const fakeExec = `
const fs = require('node:fs');
const emit = obj => console.log(JSON.stringify(obj));
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync('exec.jsonl', JSON.stringify({args, prompt, pid: process.pid}) + '\\n');
emit({type:'thread.started', thread_id:'${thread}'});
emit({type:'turn.started'});
const finish = () => {
  emit({type:'item.completed', item:{id:'m1',type:'agent_message',text: args.includes('resume') ? 'Follow-up complete' : 'Review complete'}});
  emit({type:'turn.completed', usage:{input_tokens:7,output_tokens:3,cached_input_tokens:0}});
};
if (prompt === 'Hold for stop test') setTimeout(finish, 6000); else finish();
`;

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(here, '.stdio-'));
  let client, serverPid;
  t.after(async () => {
    try {
      await client?.close();
      if (serverPid) assert.throws(() => process.kill(serverPid, 0), { code: 'ESRCH' }, 'stdio server did not exit');
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); }
  });
  const home = path.join(dir, 'home');
  const codex = path.join(home, '.codex');
  const data = path.join(dir, 'data');
  fs.mkdirSync(codex, { recursive: true });
  fs.writeFileSync(path.join(codex, 'models_cache.json'), JSON.stringify({
    models: [model('fixture-a'), model('fixture-b'), { ...model('fixture-hidden'), visibility: 'hide' }],
  }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(dir, 'exec'), fakeExec);
  // An offline status probe cannot contact a real account, including after a worker settles.
  fs.writeFileSync(path.join(dir, 'app-server'), 'process.stdin.resume(); process.exit(0);');
  // Capture native delete arguments only; this script never touches session files.
  fs.writeFileSync(path.join(dir, 'delete'), "require('node:fs').appendFileSync('delete.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'mcp_config.json'), 'utf8')).mcpServers.codex_swarm;
  assert.equal(manifest.command, 'node');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: manifest.args.map(a => a.replaceAll('${PLUGIN_ROOT}', root).replaceAll('${PLUGIN_DATA}', data)),
    cwd: dir, stderr: 'pipe',
    env: {
      CODEX_PATH_OVERRIDE: process.execPath, CODEX_HOME: codex, HOME: home, USERPROFILE: home,
      GIT_CEILING_DIRECTORIES: path.dirname(dir),
    },
  });
  let stderr = '';
  transport.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  client = new Client({ name: 'swarm-test', version: '1' });
  try { await client.connect(transport, { timeout: 10000 }); }
  catch (error) { throw new Error('MCP connection failed: ' + stderr, { cause: error }); }
  serverPid = transport.pid;
  const raw = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 12000 });
  const call = async (name, args = {}) => {
    const result = await raw(name, args);
    assert.ok(!result.isError, name + ': ' + result.content?.[0]?.text);
    return result.structuredContent;
  };
  await call('codex_set_settings', { autoReclaimEnabled: false, defaultCodexModel: 'fixture-a', defaultCodexEffort: 'high' });
  const plan = async (args = {}) => (await call('codex_plan_create', {
    conversationId: 'room-A', swarmTitle: 'Fixture', goal: 'Verify behavior', cwd: dir, workers: [worker], ...args,
  })).plan;
  const wait = async id => {
    const result = await call('codex_swarm_wait', { planId: id, timeoutSec: 8 });
    assert.equal(result.settled, true, JSON.stringify(result));
    return result.workers[0];
  };
  const calls = () => fs.readFileSync(path.join(dir, 'exec.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { client, manifest, call, raw, plan, wait, calls, dir, data };
}

test('stdio: discovery, inline/panel resources, settings and both routing policies', async t => {
  const { client, manifest, call, raw, plan } = await fixture(t);
  assert.equal(client.getServerVersion().name, 'codex-swarm');
  const { tools } = await client.listTools();
  for (const name of Object.keys(manifest.tools)) assert.ok(tools.some(tool => tool.name === name), name);
  const { resources } = await client.listResources();
  assert.equal(tools.some(tool => tool.name === 'open_codex_swarm_panel'), false, 'open_codex_swarm_panel must be removed');
  assert.equal(
    tools.some(tool => Array.isArray(tool._meta?.['com.google.antigravity/ui']?.entrypoints)),
    false,
    'no MCP tool may expose a left-sidebar global entrypoint',
  );
  assert.equal(resources.some(resource => resource.uri === 'ui://codex-swarm/app.html'), false, 'app.html is served by Sidecar, not MCP resource');
  {
    const uri = 'ui://codex-swarm/approval-card.html';
    assert.equal(tools.find(tool => tool.name === 'codex_plan_create')._meta.ui.resourceUri, uri);
    assert.ok(resources.some(resource => resource.uri === uri));
    const { contents } = await client.readResource({ uri });
    assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(contents[0].text, fs.readFileSync(path.join(root, 'ui', 'approval-card.html'), 'utf8'));
  }
  assert.equal((await call('codex_get_settings')).settings.defaultApprovalMode, 'confirm');
  const { codexStatus } = await call('app_refresh_codex_status');
  assert.equal(codexStatus.source, 'local_cache');
  assert.equal(codexStatus.account.loggedIn, false);
  const visible = (await call('codex_list_models')).catalog.models;
  assert.deepEqual(visible.map(m => m.slug), ['fixture-a', 'fixture-b']);
  const fixed = await plan({ workers: [{ ...worker, model: 'fixture-b', reasoningEffort: 'low' }] });
  assert.deepEqual([fixed.workers[0].model, fixed.workers[0].reasoningEffort], ['fixture-a', 'high']);
  await call('codex_set_settings', { defaultCodexEffort: 'auto' });
  const dynamic = await plan({ workers: [{ ...worker, model: 'fixture-b', reasoningEffort: 'low' }] });
  assert.deepEqual([dynamic.workers[0].model, dynamic.workers[0].reasoningEffort], ['fixture-a', 'low']);
  await call('codex_set_settings', {
    modelSelectionMode: 'agent_auto', agentAllowedModels: ['fixture-b'], agentModelEfforts: { 'fixture-b': 'medium' },
  });
  assert.equal((await raw('codex_set_settings', { agentAllowedModels: [] })).isError, true);
  const snapshot = await call('codex_list_models');
  assert.deepEqual(snapshot.effectiveAgentAllowedModels, ['fixture-b']);
  assert.deepEqual(snapshot.effectiveAgentModelEfforts, { 'fixture-b': 'medium' });
  for (const requested of ['fixture-b', 'fixture-hidden', undefined]) {
    const p = await plan({ workers: [{ ...worker, model: requested, reasoningEffort: 'high' }] });
    assert.deepEqual([p.workers[0].model, p.workers[0].reasoningEffort], ['fixture-b', 'medium']);
  }
  await call('codex_set_settings', { agentModelEfforts: { 'fixture-b': 'auto' } });
  const auto = await plan({ approvalMode: 'auto', workers: [{ ...worker, reasoningEffort: 'low' }] });
  assert.equal(auto.status, 'approved');
  assert.deepEqual([auto.workers[0].model, auto.workers[0].reasoningEffort], ['fixture-b', 'low']);
});

test('legacy MCP configuration initializes and exits cleanly on stdin EOF', { timeout: 12_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(here, '.stdio-legacy-'));
  const child = spawn(process.execPath, [
    path.join(root, 'src', 'server.mjs'), `--data-dir=${path.join(dir, 'data')}`, `--plugin-root=${root}`,
  ], { cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: {
    ...process.env, CODEX_HOME: path.join(dir, 'codex'), CODEX_PATH_OVERRIDE: process.execPath,
  } });
  const closed = once(child, 'close');
  const stdout = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  t.after(async () => {
    stdout.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    try { await closed; }
    finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });

  const firstLine = once(stdout, 'line');
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy-e2e', version: '1' } },
  }) + '\n');
  const [line] = await Promise.race([firstLine, closed.then(([code]) => {
    throw new Error(`Legacy MCP exited (${code}) before initialize: ${stderr}`);
  })]);
  const response = JSON.parse(line);
  assert.equal(response.id, 1);
  assert.equal(response.result?.serverInfo?.name, 'codex-swarm', line);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null], stderr);
});

test('coordinator-created turns survive a Sidecar reopen and a follow-up to the older turn', { timeout: 25_000 }, async t => {
  const { raw, call, plan, wait, data, dir } = await fixture(t);
  const first = await plan({ swarmTitle: 'First turn', approvalMode: 'auto' });
  await call('codex_swarm_run', { planId: first.id });
  const initialWorker = await wait(first.id);
  const second = await plan({ swarmTitle: 'Second turn', approvalMode: 'auto' });
  await call('codex_swarm_run', { planId: second.id });
  await wait(second.id);
  await plan({ swarmTitle: 'Unexecuted draft' });
  await plan({ conversationId: 'room-B', swarmTitle: 'Other conversation' });
  const global = await raw('app_get_dashboard_state', { surface: 'global', conversationId: 'room-A' });
  assert.equal(global.isError, true);

  const { createCodexSwarmSidecarBridge } = await import(pathToFileURL(path.join(root, 'sidecars/codex_swarm_board/main.mjs')));
  const openBridge = () => createCodexSwarmSidecarBridge({
    pluginRoot: root, dataDir: data, disableScheduler: true,
    modelsCachePath: path.join(dir, 'home', '.codex', 'models_cache.json'),
    createCodexClient: () => ({ resumeThread: threadId => ({
      id: threadId,
      runStreamed: async () => ({ events: (async function* () {
        yield { type: 'item.completed', item: { id: 'reply', type: 'agent_message', text: 'Sidecar follow-up complete' } };
        yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
      })() }),
    }) }),
  });
  let bridge = await openBridge();
  const panelCall = async (name, args) => {
    const reply = await bridge.handleToolCall({ name, arguments: args, conversationId: 'room-A' });
    assert.ok(!reply.isError, JSON.stringify(reply.content));
    return reply.structuredContent;
  };
  try {
    const dashboard = await panelCall('app_get_dashboard_state', { surface: 'aux_pane' });
    assert.equal(dashboard.activePlan.id, second.id);
    assert.deepEqual(dashboard.conversationPlans.map(item => item.id), [second.id, first.id]);
    await panelCall('codex_worker_send', { planId: first.id, workerName: worker.name, message: 'Review the first turn again' });
    const resumed = await wait(first.id);
    assert.equal(resumed.threadId, initialWorker.threadId);
    assert.equal(resumed.turnsCount, 2);

    await bridge.close();
    bridge = await openBridge();
    const reopened = await panelCall('app_get_dashboard_state', { surface: 'aux_pane', planId: first.id });
    assert.equal(reopened.boundConversationId, 'room-A');
    assert.equal(reopened.activePlan.id, first.id);
    assert.deepEqual(new Set(reopened.conversationMemory.map(item => item.planId)), new Set([first.id, second.id]));
    assert.equal(reopened.workerStates[0].turns.at(-1).response, 'Sidecar follow-up complete');
  } finally {
    await bridge.close();
  }
});

test('stdio: confirm, manual override, locked roster, real SDK start/resume/stop, usage & dashboard', async t => {
  const { call, raw, plan, wait, calls, dir } = await fixture(t);
  const { id } = await plan();
  const ref = { planId: id };
  assert.equal((await raw('codex_swarm_run', ref)).isError, true);
  const edit = { ...worker, model: 'fixture-b', reasoningEffort: 'low', serviceTier: 'priority' };
  await call('codex_plan_update', { ...ref, workers: [edit] });
  const approval = await call('codex_plan_approve', { ...ref, decision: 'approve', actor: 'panel' });
  assert.equal(approval.plan.workers[0].model, edit.model);
  assert.equal((await raw('codex_plan_update', { ...ref, workers: [worker] })).isError, true);
  await call('codex_swarm_run', ref);
  const initial = await wait(id);
  assert.equal(initial.status, 'completed', initial.error);
  assert.equal(initial.threadId, thread);
  assert.equal(initial.lastMessage, 'Review complete');
  assert.equal(initial.usage.input_tokens, 7);
  const [launch] = calls();
  assert.ok(launch.prompt.includes(worker.task));
  for (const [flag, value] of [['--model', edit.model], ['--sandbox', 'read-only'], ['--cd', dir]]) {
    assert.equal(launch.args[launch.args.indexOf(flag) + 1], value);
  }
  for (const option of ['model_reasoning_effort="low"', 'service_tier="priority"', 'approval_policy="never"']) {
    assert.ok(launch.args.includes(option), option);
  }
  const target = { ...ref, workerName: worker.name };
  await call('codex_worker_send', { ...target, message: 'Explain result' });
  const followUp = await wait(id);
  assert.equal(followUp.threadId, thread);
  assert.equal(followUp.lastMessage, 'Follow-up complete');
  assert.equal(followUp.turnsCount, 2);
  assert.equal(followUp.totalUsage.output_tokens, 6);
  const resume = calls()[1];
  assert.equal(resume.prompt, 'Explain result');
  assert.equal(resume.args[resume.args.indexOf('resume') + 1], thread);
  assert.equal((await call('codex_worker_status', { conversationId: 'room-A' })).plan.id, id);
  assert.equal((await call('codex_worker_status', { conversationId: 'room-B' })).plan, null);
  const state = await call('app_get_dashboard_state', { conversationId: 'room-A' });
  assert.equal(state.workerStates[0].turns[1].resumed, true);
  assert.equal(state.workerStates[0].turns[1].response, followUp.lastMessage);
  await call('codex_worker_send', { ...target, message: 'Hold for stop test' });
  assert.equal((await raw('codex_worker_send', { ...target, message: 'Duplicate' })).isError, true);
  // Wait until the spawned process has consumed the follow-up, instead of
  // testing cancellation only in the short window before the SDK child starts.
  const waiting = await call('codex_swarm_wait', { ...ref, timeoutSec: 1 });
  assert.equal(waiting.timedOut, true);
  const held = calls().find(entry => entry.prompt === 'Hold for stop test');
  assert.ok(held?.pid, 'native fixture never started the held turn');
  const stopped = await call('codex_worker_stop', target);
  assert.equal(stopped.stopped[0].wasRunning, true);
  assert.equal((await wait(id)).status, 'cancelled');
  assert.throws(() => process.kill(held.pid, 0), { code: 'ESRCH' }, 'native child is still alive after stop');
  const reclaimArgs = { ...ref, protectPlanId: id, forceAllFinished: true };
  assert.equal((await call('codex_reclaim_resources', reclaimArgs)).summary.reclaimedSessions, 1);
  assert.equal((await call('codex_reclaim_resources', reclaimArgs)).summary.reclaimedSessions, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'delete.jsonl'), 'utf8')), ['--force', thread]);
  const expired = await raw('codex_worker_send', { ...target, message: 'Cannot resume a reclaimed session' });
  assert.equal(expired.isError, true);
  assert.match(expired.content[0].text, /SESSION_RECLAIMED/);
});

test('stdio: cancel/revise persist decisions, survive polling and prevent launch', async t => {
  const { call, raw, plan } = await fixture(t);
  for (const [decision, expected] of [['cancel', 'cancelled'], ['revise', 'revision_requested']]) {
    const { id: planId } = await plan();
    const note = 'Only inspect the selected files';
    const { plan: closed } = await call('codex_plan_approve', { planId, decision, note });
    assert.equal(closed.status, expected);
    assert.equal(closed.approvalNote, note);
    if (decision === 'revise') assert.equal(closed.revisionNote, note);
    assert.equal((await call('app_get_plan_status', { planId })).status, expected);
    assert.equal((await raw('codex_swarm_run', { planId })).isError, true);
  }
});

test('browser + stdio: card approval starts the real SDK, then panel Ctrl+Enter resumes the same worker', async t => {
  const { client, raw, call, wait, calls, dir } = await fixture(t);
  await call('codex_set_settings', { locale: 'en' });
  const apps = [];
  try {
    const mountResult = async (tool, args) => {
      const descriptor = (await client.listTools()).tools.find(d => d.name === tool);
      const uri = descriptor._meta.ui.resourceUri;
      const result = await raw(tool, args);
      assert.ok(!result.isError, result.content[0]?.text);
      const resource = (await client.readResource({ uri })).contents[0];
      assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
      const htmlPath = path.join(dir, tool + '.html');
      fs.writeFileSync(htmlPath, resource.text);
      const app = await openApp({ htmlPath, toolResult: result, onTool: raw });
      apps.push(app);
      return { app, result: result.structuredContent };
    };
    const cid = 'browser-turn';
    const { app: card, result: { plan: roster } } = await mountResult('codex_plan_create', {
      conversationId: cid, swarmTitle: 'Browser mission', goal: 'Validate UI to worker', cwd: dir, workers: [worker],
    });
    assert.equal(roster.status, 'awaiting_approval');
    await card.frame.locator('#btn-approve-launch').click();
    await card.frame.locator('.inline-dialog.readonly').waitFor();
    assert.deepEqual(card.calls.filter(c => c.name === 'codex_plan_approve').map(c => c.arguments),
      [{ planId: roster.id, decision: 'approve', actor: 'user', launch: true, expectedUpdatedAt: roster.updatedAt }]);
    assert.equal((await wait(roster.id)).status, 'completed');
    const panel = await openSidecarApp({
      htmlPath: path.resolve(process.env.SWARM_E2E_UI_DIR || path.join(root, 'ui'), 'app.html'),
      conversationId: cid,
      onTool: raw,
    });
    apps.push(panel);
    await panel.frame.getByText('Validate UI to worker', { exact: true }).waitFor();
    await panel.frame.locator('[data-subview="feed"]').click();
    await panel.frame.locator('[data-bf="reviewer"]').click();
    await panel.frame.locator('#board-stream .md-body', { hasText: 'Review complete' }).first().waitFor();
    const message = 'Explain this review from the browser';
    const input = panel.frame.locator('#native-composer-input');
    await input.fill(message);
    await input.press('Control+Enter');
    await panel.frame.locator('#board-stream .md-body', { hasText: 'Follow-up complete' }).first().waitFor({ timeout: 10000 });
    assert.equal(await input.inputValue(), '');
    assert.deepEqual(panel.calls.filter(c => c.name === 'codex_worker_send').map(c => c.arguments),
      [{ planId: roster.id, workerName: worker.name, message }]);
    const [initial, followUp] = calls();
    assert.ok(initial.prompt.includes(worker.task));
    assert.equal(followUp.prompt, message);
    assert.equal(followUp.args[followUp.args.indexOf('resume') + 1], thread);
    assert.equal((await wait(roster.id)).turnsCount, 2);
    for (const app of apps) assert.deepEqual(app.errors, [], 'unhandled page errors');
  } finally {
    await Promise.all(apps.map(app => app.close()));
  }
});

test('stdio regression: rejected stale approval does not rewrite a closed roster', async t => {
  const { call, raw, plan } = await fixture(t);
  const { id: planId, workers } = await plan();
  await call('codex_plan_approve', { planId, decision: 'cancel' });
  assert.equal((await raw('codex_plan_approve', {
    planId, decision: 'approve', workers: [{ ...worker, task: 'Stale form submission' }],
  })).isError, true);
  const { plan: closed } = await call('codex_worker_status', { planId });
  assert.deepEqual(closed.workers.map(w => w.task), workers.map(w => w.task));
});

test('stdio regression: replay of one-step approval does not rerun a finished worker', async t => {
  const { call, plan, wait, calls } = await fixture(t);
  const { id: planId } = await plan();
  const click = { planId, decision: 'approve', launch: true };
  await call('codex_plan_approve', click);
  assert.equal((await wait(planId)).status, 'completed');
  await call('codex_plan_approve', click);
  await wait(planId);
  assert.equal(calls().length, 1, 'number of native SDK exec invocations for one approval');
});

test('effort routing unlocks max for critical multi-worker and ultra for critical single-worker with graceful fallback', async t => {
  const fullModel = {
    slug: 'gpt-6.2-sol',
    displayName: 'GPT-6.2-Sol',
    visibility: 'list',
    defaultReasoningLevel: 'low',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    serviceTiers: [],
  };
  const fourTierModel = {
    slug: 'gpt-5.3-codex',
    displayName: 'GPT-5.3 Codex',
    visibility: 'list',
    defaultReasoningLevel: 'medium',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    serviceTiers: [],
  };
  const catalog = { ok: true, models: [fullModel, fourTierModel], allModels: [fullModel, fourTierModel] };

  // Full 6-tier model: single-worker critical -> ultra; multi-worker critical -> max; high -> xhigh
  assert.equal(pickEffortForRole(fullModel, { role: 'architect', complexity: 'critical', workerCount: 1 }), 'ultra');
  assert.equal(pickEffortForRole(fullModel, { role: 'coder', complexity: 'critical', workerCount: 1 }), 'ultra');
  assert.equal(pickEffortForRole(fullModel, { role: 'architect', complexity: 'critical', workerCount: 3 }), 'max');
  assert.equal(pickEffortForRole(fullModel, { role: 'coder', complexity: 'critical', workerCount: 2 }), 'max');
  assert.equal(pickEffortForRole(fullModel, { role: 'verifier', complexity: 'critical', workerCount: 1 }), 'max');
  assert.equal(pickEffortForRole(fullModel, { role: 'debugger', complexity: 'high', workerCount: 2 }), 'xhigh');
  assert.equal(pickEffortForRole(fullModel, { role: 'researcher', complexity: 'low', workerCount: 1 }), 'low');

  // 4-tier model gracefully degrades ultra/max -> xhigh
  assert.equal(pickEffortForRole(fourTierModel, { role: 'architect', complexity: 'critical', workerCount: 1 }), 'xhigh');
  assert.equal(pickEffortForRole(fourTierModel, { role: 'architect', complexity: 'critical', workerCount: 2 }), 'xhigh');

  // resolveWorkerDraft under global_fixed + auto effort respects workerCount
  const autoSettings = {
    modelSelectionMode: 'global_fixed',
    defaultCodexModel: 'gpt-6.2-sol',
    defaultCodexEffort: 'auto',
  };
  const singleRes = resolveWorkerDraft(
    catalog,
    { name: 'solo', role: 'architect', complexity: 'critical', task: 'Hard solo task' },
    0,
    autoSettings,
    { workerCount: 1 },
  );
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.worker.reasoningEffort, 'ultra');

  const multiRes = resolveWorkerDraft(
    catalog,
    { name: 'lead', role: 'architect', complexity: 'critical', task: 'Hard multi task' },
    0,
    autoSettings,
    { workerCount: 3 },
  );
  assert.equal(multiRes.ok, true);
  assert.equal(multiRes.worker.reasoningEffort, 'max');

  // codex_list_models includes Reasoning Effort Guide for coordinator
  const { raw } = await fixture(t);
  const listed = await raw('codex_list_models');
  const text = listed.content?.[0]?.text || '';
  assert.match(text, /Reasoning Effort Guide/);
  assert.match(text, /ultra/);
  assert.match(text, /max/);
});
