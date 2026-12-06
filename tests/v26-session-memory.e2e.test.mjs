import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

const storeMod = await loadSrc('store');
const {
  CodexSwarmStore,
  CONVERSATION_OVERRIDABLE_KEYS,
  sanitizeConversationFileStem,
  writeJsonAtomic,
} = storeMod;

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

function initGitRepo(repoDir, tempDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '-q');
  git(repoDir, 'config', 'user.name', 'E2E');
  git(repoDir, 'config', 'user.email', 'e2e@example.invalid');
  git(repoDir, 'config', 'commit.gpgsign', 'false');
  git(repoDir, 'config', 'core.hooksPath', path.join(tempDir, 'no-hooks'));
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'seed\n');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'index.js'), 'export const seed = true;\n');
  git(repoDir, 'add', 'README.md', 'src/index.js');
  git(repoDir, 'commit', '-qm', 'seed');
  return repoDir;
}

const modelFixture = slug => ({
  slug,
  default_reasoning_level: 'medium',
  supported_reasoning_levels: ['low', 'medium', 'high'].map(effort => ({ effort })),
  service_tiers: [{ id: 'priority' }],
});

// Fake `codex exec` that emits distinct deterministic thread UUIDs per invocation
// and optionally touches a file specified via `TOUCH:<filename>` in the prompt so
// real git diff detection populates `changedFiles` end-to-end.
const fakeExec = `
const fs = require('node:fs');
const path = require('node:path');
const emit = obj => console.log(JSON.stringify(obj));
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const cdIdx = args.indexOf('--cd');
const workDir = cdIdx >= 0 ? args[cdIdx + 1] : process.cwd();
const resumeIdx = args.indexOf('resume');
const isResume = resumeIdx >= 0;
let seq = 1;
const seqFile = path.join(process.cwd(), 'exec-seq.txt');
if (fs.existsSync(seqFile)) seq = Number(fs.readFileSync(seqFile, 'utf8')) + 1;
fs.writeFileSync(seqFile, String(seq));
const threadId = isResume
  ? args[resumeIdx + 1]
  : '00000000-2600-4000-8000-' + String(seq).padStart(12, '0');
fs.appendFileSync('exec.jsonl', JSON.stringify({ args, prompt, threadId, workDir }) + '\\n');
const touchMatch = /TOUCH:([a-zA-Z0-9._\\/-]+)/.exec(prompt);
if (touchMatch) {
  const target = path.join(workDir, touchMatch[1]);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'updated by ' + threadId + '\\n');
}
const msgMatch = /REPLY:([^\\n]+)/.exec(prompt);
const replyText = isResume
  ? 'Resumed reply: ' + prompt.trim()
  : (msgMatch ? msgMatch[1].trim() : 'Completed turn ' + seq);
emit({ type: 'thread.started', thread_id: threadId });
emit({ type: 'turn.started' });
emit({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: replyText } });
emit({ type: 'turn.completed', usage: { input_tokens: 11, output_tokens: 5, cached_input_tokens: 0 } });
`;

async function stdioFixture(t) {
  const dir = fs.mkdtempSync(path.join(here, '.v26-stdio-'));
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
  const repoA = initGitRepo(path.join(dir, 'repo-a'), dir);
  const repoB = initGitRepo(path.join(dir, 'repo-b'), dir);
  fs.mkdirSync(codex, { recursive: true });
  fs.writeFileSync(path.join(codex, 'models_cache.json'), JSON.stringify({
    models: [modelFixture('fixture-a'), modelFixture('fixture-b'), modelFixture('fixture-c')],
  }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(dir, 'exec'), fakeExec);
  fs.writeFileSync(path.join(dir, 'app-server'), 'process.stdin.resume(); process.exit(0);');
  fs.writeFileSync(
    path.join(dir, 'delete'),
    "require('node:fs').appendFileSync('delete.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');",
  );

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
  client = new Client({ name: 'swarm-v26-test', version: '1' });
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
  const wait = async planId => {
    const res = await call('codex_swarm_wait', { planId, timeoutSec: 8 });
    assert.equal(res.settled, true, JSON.stringify(res));
    return res;
  };
  await call('codex_set_settings', {
    autoReclaimEnabled: false,
    defaultApprovalMode: 'confirm',
    modelSelectionMode: 'global_fixed',
    defaultCodexModel: 'fixture-a',
    defaultCodexEffort: 'high',
  });
  return { client, raw, call, wait, dir, data, repoA, repoB };
}

test('v2.6 store: safe conversation filenames, sparse Object.hasOwn overrides, corrupt JSON resilience & reclaim retention', t => {
  const temp = makeTempDir(t, '.v26-store-');
  const store = new CodexSwarmStore(path.join(temp, 'data'));

  // 1. Safe filename stems: readable alnum, disambiguated special chars, Windows reserved device names
  assert.equal(sanitizeConversationFileStem('conv-abc_123'), 'conv-abc_123');
  const conStem = sanitizeConversationFileStem('con');
  const nulStem = sanitizeConversationFileStem('NUL');
  const slashA = sanitizeConversationFileStem('room/a:1');
  const slashB = sanitizeConversationFileStem('room\\a:1');
  assert.notEqual(conStem.toLowerCase(), 'con', 'Windows reserved name "con" must be safely disambiguated');
  assert.notEqual(nulStem.toLowerCase(), 'nul', 'Windows reserved name "NUL" must be safely disambiguated');
  assert.notEqual(slashA, slashB, 'distinct special-character CIDs must not collide');

  // 2. Global settings & strict CONVERSATION_OVERRIDABLE_KEYS filtering
  store.updateSettings({
    locale: 'en',
    autoReclaimEnabled: true,
    defaultApprovalMode: 'confirm',
    modelSelectionMode: 'agent_auto',
    defaultCodexModel: 'fixture-a',
    defaultCodexEffort: 'high',
    agentAllowedModels: ['fixture-a', 'fixture-b'],
    agentModelEfforts: { 'fixture-a': 'high' },
  });

  assert.throws(
    () => store.setConversationSettingsOverride('', { defaultCodexModel: 'fixture-b' }),
    { code: 'CONVERSATION_ID_REQUIRED' },
  );

  // Explicit empty array/object override via Object.hasOwn must override non-empty globals,
  // while global-only keys (locale, autoReclaimEnabled) must be stripped from settingsOverride.
  const effA = store.setConversationSettingsOverride('conv-A', {
    agentAllowedModels: [],
    agentModelEfforts: {},
    defaultApprovalMode: 'auto',
    locale: 'zh-CN',
    autoReclaimEnabled: false,
  });
  assert.equal(effA.overrideActive, true);
  assert.deepEqual(effA.settings.agentAllowedModels, [], 'explicit empty agentAllowedModels must override non-empty global whitelist');
  assert.deepEqual(effA.settings.agentModelEfforts, {}, 'explicit empty agentModelEfforts must override non-empty global map');
  assert.equal(effA.settings.defaultApprovalMode, 'auto');
  assert.equal(effA.settings.locale, 'en', 'global-only locale must not leak into conversation override');
  assert.equal(effA.settings.autoReclaimEnabled, true, 'global-only autoReclaimEnabled must not leak into conversation override');
  for (const k of effA.overriddenKeys) {
    assert.ok(CONVERSATION_OVERRIDABLE_KEYS.includes(k), `unexpected overridden key: ${k}`);
  }

  // Session B remains completely isolated from Session A
  const effB = store.getEffectiveSettings('conv-B');
  assert.equal(effB.overrideActive, false);
  assert.deepEqual(effB.settings.agentAllowedModels, ['fixture-a', 'fixture-b']);
  assert.equal(effB.settings.defaultApprovalMode, 'confirm');

  // 3. Reclaiming/deleting a plan prunes planId but keeps conversation file + settingsOverride intact
  const planA = store.createPlan({
    conversationId: 'conv-A',
    swarmTitle: 'Plan A',
    goal: 'Goal A',
    cwd: temp,
    workers: [{ name: 'w1', role: 'author', model: 'fixture-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Do A' }],
  });
  store.upsertWorkerState(planA.id, 'w1', {
    status: 'completed',
    threadId: '00000000-2600-4000-8000-000000000099',
    lastMessage: 'Done A',
    changedFiles: ['a.js'],
  });
  assert.ok(store.getConversationRecord('conv-A').planIds.includes(planA.id));
  store.deletePlanAndWorkerFiles(planA.id);
  const afterDelete = store.getConversationRecord('conv-A');
  assert.equal(afterDelete.planIds.includes(planA.id), false, 'deleted planId should be pruned from conversation record');
  assert.equal(afterDelete.settingsOverride.defaultApprovalMode, 'auto', 'settingsOverride must survive plan reclaim deletion');
  assert.deepEqual(afterDelete.settingsOverride.agentAllowedModels, []);

  // 4. Resetting conversation override clears settingsOverride while keeping conversation record valid
  const afterReset = store.setConversationSettingsOverride('conv-A', null);
  assert.equal(afterReset.overrideActive, false);
  assert.deepEqual(afterReset.overriddenKeys, []);
  assert.deepEqual(afterReset.settings.agentAllowedModels, ['fixture-a', 'fixture-b']);

  // 5. Corrupt conversation JSON file must never crash getConversationRecord
  const corruptPath = path.join(store.conversationsDir, `${sanitizeConversationFileStem('conv-corrupt')}.json`);
  fs.mkdirSync(store.conversationsDir, { recursive: true });
  fs.writeFileSync(corruptPath, '{not valid json', 'utf8');
  const recovered = store.getConversationRecord('conv-corrupt');
  assert.equal(recovered.conversationId, 'conv-corrupt');
  assert.deepEqual(recovered.planIds, []);
  assert.deepEqual(recovered.settingsOverride, {});
});

test('v2.6 stdio: multi-session isolation, single-session multi-turn switching, global console vs cold-open unbound aux_pane', async t => {
  const { call, wait, repoA, repoB } = await stdioFixture(t);

  // Override Session A policy independently of Session B
  await call('codex_set_settings', {
    scope: 'conversation',
    conversationId: 'conv-alpha',
    defaultApprovalMode: 'auto',
    defaultCodexModel: 'fixture-b',
    defaultCodexEffort: 'low',
  });

  // Session A Turn 1 & Turn 2
  const { plan: planA1 } = await call('codex_plan_create', {
    conversationId: 'conv-alpha',
    swarmTitle: 'Alpha Turn 1',
    goal: 'Build parser v1',
    cwd: repoA,
    workers: [{
      name: 'builder', role: 'author', workspace: 'inherit', sandbox: 'workspace-write',
      task: 'TOUCH:alpha-t1.txt\nREPLY:Alpha turn 1 ready',
    }],
  });
  assert.equal(planA1.status, 'approved', 'Session A auto approval override must apply');
  assert.equal(planA1.workers[0].model, 'fixture-b');
  await call('codex_swarm_run', { planId: planA1.id });
  const resA1 = await wait(planA1.id);
  const threadA1 = resA1.workers[0].threadId;

  const { plan: planA2 } = await call('codex_plan_create', {
    conversationId: 'conv-alpha',
    swarmTitle: 'Alpha Turn 2',
    goal: 'Add tests v2',
    cwd: repoA,
    workers: [{
      name: 'tester', role: 'verifier', workspace: 'inherit', sandbox: 'workspace-write',
      task: 'TOUCH:alpha-t2.txt\nREPLY:Alpha turn 2 ready',
    }],
  });
  await call('codex_swarm_run', { planId: planA2.id });
  await wait(planA2.id);

  // Session B Turn 1 (uses global defaults: confirm + fixture-a)
  const { plan: planB1 } = await call('codex_plan_create', {
    conversationId: 'conv-beta',
    swarmTitle: 'Beta Secret Mission',
    goal: 'Beta isolated task',
    cwd: repoB,
    workers: [{
      name: 'beta-worker', role: 'author', workspace: 'inherit', sandbox: 'workspace-write',
      task: 'TOUCH:beta-secret.txt\nREPLY:Beta secret done',
    }],
  });
  assert.equal(planB1.status, 'awaiting_approval', 'Session B must inherit global confirm mode');
  assert.equal(planB1.workers[0].model, 'fixture-a', 'Session B must inherit global fixture-a model');
  await call('codex_plan_approve', { planId: planB1.id, decision: 'approve', launch: true });
  await wait(planB1.id);

  // 1. Multi-session isolation in aux_pane dashboard & codex_list_models
  const dashA = await call('app_get_dashboard_state', { surface: 'aux_pane', conversationId: 'conv-alpha' });
  assert.equal(dashA.surface, 'aux_pane');
  assert.equal(dashA.boundConversationId, 'conv-alpha');
  assert.equal(dashA.unboundSession, false);
  assert.equal(dashA.activePlan.id, planA2.id, 'latest plan in Session A should be active');
  assert.deepEqual(dashA.conversationPlans.map(p => p.id), [planA2.id, planA1.id], 'Session A must list its 2 turns newest-first');
  assert.deepEqual(dashA.recentPlans.map(p => p.id), [planA2.id, planA1.id], 'aux_pane recentPlans must equal conversationPlans with zero Session B leak');
  assert.equal(dashA.overrideActive, true);
  assert.equal(dashA.effectiveSettings.defaultCodexModel, 'fixture-b');
  assert.ok(dashA.conversationMemory.every(m => m.planId === planA1.id || m.planId === planA2.id),
    'Session A conversationMemory must never leak Session B');

  const dashB = await call('app_get_dashboard_state', { surface: 'aux_pane', conversationId: 'conv-beta' });
  assert.deepEqual(dashB.recentPlans.map(p => p.id), [planB1.id]);
  assert.equal(dashB.overrideActive, false);
  assert.equal(dashB.effectiveSettings.defaultCodexModel, 'fixture-a');

  // Cross-session pinned planId request must NEVER leak Session B into Session A
  const crossProbe = await call('app_get_dashboard_state', {
    surface: 'aux_pane', conversationId: 'conv-alpha', planId: planB1.id,
  });
  assert.equal(crossProbe.requestedPlanMissing, true);
  assert.equal(crossProbe.activePlan, null);
  assert.equal(crossProbe.recentPlans.some(p => p.id === planB1.id), false);

  // 2. Single-session multi-turn switch to Turn 1 & follow-up resume on Turn 1's worker
  const turn1State = await call('app_get_dashboard_state', {
    surface: 'aux_pane', conversationId: 'conv-alpha', planId: planA1.id,
  });
  assert.equal(turn1State.activePlan.id, planA1.id);
  assert.equal(turn1State.workerStates[0].lastMessage, 'Alpha turn 1 ready');
  await call('codex_worker_send', { planId: planA1.id, workerName: 'builder', message: 'Refine parser edge case' });
  const resumedA1 = await wait(planA1.id);
  assert.equal(resumedA1.workers[0].threadId, threadA1);
  assert.equal(resumedA1.workers[0].turnsCount, 2);
  assert.match(resumedA1.workers[0].lastMessage, /Refine parser edge case/);

  // 3. Cold-open unbound aux_pane returns unboundSession: true, empty recentPlans, and availableSessions
  const coldAux = await call('app_get_dashboard_state', { surface: 'aux_pane' });
  assert.equal(coldAux.surface, 'aux_pane');
  assert.equal(coldAux.boundConversationId, null);
  assert.equal(coldAux.unboundSession, true);
  assert.equal(coldAux.activePlan, null);
  assert.deepEqual(coldAux.workerStates, []);
  assert.deepEqual(coldAux.recentPlans, []);
  assert.deepEqual(coldAux.conversationPlans, []);
  assert.ok(Array.isArray(coldAux.availableSessions) && coldAux.availableSessions.length >= 2);
  const availAlpha = coldAux.availableSessions.find(s => s.conversationId === 'conv-alpha');
  const availBeta = coldAux.availableSessions.find(s => s.conversationId === 'conv-beta');
  assert.ok(availAlpha && availBeta, 'availableSessions must list both existing sessions');
  assert.equal(availAlpha.planCount, 2);
  assert.equal(availAlpha.overrideActive, true);
  assert.equal(availBeta.planCount, 1);
  assert.equal(availBeta.overrideActive, false);

  // 4. Global surface landing (no planId) returns Global Console (activePlan: null) + enriched workersSummary + globalSessions
  const globalConsole = await call('app_get_dashboard_state', { surface: 'global' });
  assert.equal(globalConsole.surface, 'global');
  assert.equal(globalConsole.boundConversationId, null);
  assert.equal(globalConsole.unboundSession, false);
  assert.equal(globalConsole.activePlan, null, 'Global Console landing must not auto-select a single plan');
  assert.deepEqual(globalConsole.workerStates, []);
  assert.equal(globalConsole.overrideActive, false);
  assert.equal(globalConsole.effectiveSettings.defaultCodexModel, 'fixture-a', 'Global Console must show global defaults');
  const gPlanA1 = globalConsole.recentPlans.find(p => p.id === planA1.id);
  assert.ok(gPlanA1, 'Global Console recentPlans must include cross-session plans');
  assert.equal(gPlanA1.conversationId, 'conv-alpha');
  assert.equal(gPlanA1.cwd, repoA);
  assert.ok(Array.isArray(gPlanA1.workersSummary) && gPlanA1.workersSummary.length === 1);
  assert.equal(gPlanA1.workersSummary[0].name, 'builder');
  assert.equal(gPlanA1.workersSummary[0].status, 'completed');
  assert.ok(Array.isArray(globalConsole.globalSessions) && globalConsole.globalSessions.length >= 2);

  // Global drill-down with explicit planId resolves strictly
  const globalDetail = await call('app_get_dashboard_state', { surface: 'global', planId: planB1.id });
  assert.equal(globalDetail.activePlan.id, planB1.id);
  assert.equal(globalDetail.workerStates.length, 1);
  const globalMissing = await call('app_get_dashboard_state', { surface: 'global', planId: 'plan-nonexistent' });
  assert.equal(globalMissing.requestedPlanMissing, true);
  assert.equal(globalMissing.activePlan, null);
});

test('v2.6 stdio: conversation-level settings override (including empty agentAllowedModels), global key routing & reset', async t => {
  const { raw, call, repoA } = await stdioFixture(t);
  const w = { name: 'author', role: 'author', workspace: 'inherit', sandbox: 'read-only', task: 'Check policy' };

  // Global baseline: agent_auto restricting allowed pool strictly to ['fixture-a']
  await call('codex_set_settings', {
    defaultApprovalMode: 'confirm',
    modelSelectionMode: 'agent_auto',
    agentAllowedModels: ['fixture-a'],
    agentModelEfforts: { 'fixture-a': 'high' },
    defaultCodexModel: 'fixture-a',
    defaultCodexEffort: 'high',
    locale: 'en',
  });

  // Missing conversationId in conversation scope must error
  assert.equal((await raw('codex_set_settings', { scope: 'conversation', defaultApprovalMode: 'auto' })).isError, true);
  // Global empty agentAllowedModels still errors (backward compatibility)
  assert.equal((await raw('codex_set_settings', { agentAllowedModels: [] })).isError, true);

  // Session A overrides policy AND also passes a global-only key (`locale: 'zh-CN'`)
  const setA = await call('codex_set_settings', {
    scope: 'conversation',
    conversationId: 'conv-policy-A',
    defaultApprovalMode: 'auto',
    modelSelectionMode: 'agent_auto',
    agentAllowedModels: [],
    agentModelEfforts: { 'fixture-b': 'low' },
    locale: 'zh-CN',
  });
  assert.equal(setA.scope, 'conversation');
  assert.equal(setA.conversationId, 'conv-policy-A');
  assert.equal(setA.overrideActive, true);
  assert.deepEqual(setA.settingsOverride.agentAllowedModels, [], 'explicit empty array override must persist in conversation scope');
  assert.equal(Object.hasOwn(setA.settingsOverride, 'locale'), false, 'global-only locale must not leak into settingsOverride');
  assert.equal(setA.globalSettings.locale, 'zh-CN', 'global-only locale must route safely to global settings');
  assert.deepEqual(setA.globalSettings.agentAllowedModels, ['fixture-a'], 'global whitelist must stay untouched');

  // codex_list_models for Session A sees unlocked pool (all 3 visible models); Session B still sees only ['fixture-a']
  const listA = await call('codex_list_models', { conversationId: 'conv-policy-A' });
  assert.equal(listA.overrideActive, true);
  assert.deepEqual(listA.effectiveSettings.agentAllowedModels, []);
  assert.deepEqual(listA.effectiveAgentAllowedModels, ['fixture-a', 'fixture-b', 'fixture-c']);

  const listB = await call('codex_list_models', { conversationId: 'conv-policy-B' });
  assert.equal(listB.overrideActive, false);
  assert.deepEqual(listB.effectiveAgentAllowedModels, ['fixture-a']);

  // Plan creation honors each session's effective policy
  const planA = (await call('codex_plan_create', {
    conversationId: 'conv-policy-A',
    swarmTitle: 'Policy A',
    goal: 'Use fixture-b via empty whitelist override',
    cwd: repoA,
    workers: [{ ...w, model: 'fixture-b', reasoningEffort: 'high' }],
  })).plan;
  assert.equal(planA.status, 'approved');
  assert.equal(planA.workers[0].model, 'fixture-b');
  assert.equal(planA.workers[0].reasoningEffort, 'low', 'per-model effort lock from Session A must apply');

  const planB = (await call('codex_plan_create', {
    conversationId: 'conv-policy-B',
    swarmTitle: 'Policy B',
    goal: 'Still restricted to fixture-a',
    cwd: repoA,
    workers: [{ ...w, model: 'fixture-b', reasoningEffort: 'low' }],
  })).plan;
  assert.equal(planB.status, 'awaiting_approval');
  assert.equal(planB.workers[0].model, 'fixture-a', 'Session B must still be constrained by global whitelist');

  // Reset conversation overrides restores global inheritance
  const resetA = await call('codex_set_settings', {
    scope: 'conversation',
    conversationId: 'conv-policy-A',
    resetConversationOverrides: true,
  });
  assert.equal(resetA.overrideActive, false);
  assert.deepEqual(resetA.overriddenKeys, []);
  assert.deepEqual(resetA.effectiveSettings.agentAllowedModels, ['fixture-a']);

  const listAAfterReset = await call('codex_list_models', { conversationId: 'conv-policy-A' });
  assert.equal(listAAfterReset.overrideActive, false);
  assert.deepEqual(listAAfterReset.effectiveAgentAllowedModels, ['fixture-a']);

  const planAAfterReset = (await call('codex_plan_create', {
    conversationId: 'conv-policy-A',
    swarmTitle: 'Policy A Reset',
    goal: 'Back to global policy',
    cwd: repoA,
    workers: [{ ...w, model: 'fixture-b', reasoningEffort: 'low' }],
  })).plan;
  assert.equal(planAAfterReset.status, 'awaiting_approval');
  assert.equal(planAAfterReset.workers[0].model, 'fixture-a');
});

test('v2.6 stdio: codex_list_models exposes cross-turn conversationMemory and flips resumable to false after reclaim', async t => {
  const { raw, call, wait, repoA } = await stdioFixture(t);

  const { plan } = await call('codex_plan_create', {
    conversationId: 'conv-memory-chain',
    swarmTitle: 'Auth Refactor',
    goal: 'Refactor token validator',
    cwd: repoA,
    approvalMode: 'auto',
    workers: [{
      name: 'refactorer',
      role: 'author',
      workspace: 'inherit',
      sandbox: 'workspace-write',
      task: 'TOUCH:src/token-validator.js\nREPLY:Implemented strict token validation with unit checks',
    }],
  });
  await call('codex_swarm_run', { planId: plan.id });
  const settled = await wait(plan.id);
  const threadId = settled.workers[0].threadId;
  assert.ok(threadId, 'worker must record threadId');

  // Before reclaim: codex_list_models exposes goal, changedFiles, resumable threadId, and summary text
  const beforeRaw = await raw('codex_list_models', { conversationId: 'conv-memory-chain' });
  assert.ok(!beforeRaw.isError);
  const before = beforeRaw.structuredContent;
  assert.equal(before.conversationId, 'conv-memory-chain');
  assert.equal(before.overrideActive, false);
  assert.ok(before.effectiveSettings && before.globalSettings);
  assert.ok(Array.isArray(before.conversationMemory) && before.conversationMemory.length === 1);

  const mem = before.conversationMemory[0];
  assert.equal(mem.planId, plan.id);
  assert.equal(mem.goal, 'Refactor token validator');
  assert.ok(mem.changedFiles.some(f => f.includes('token-validator.js')),
    `expected changedFiles to include token-validator.js, got: ${JSON.stringify(mem.changedFiles)}`);
  assert.equal(mem.workers.length, 1);
  assert.equal(mem.workers[0].name, 'refactorer');
  assert.equal(mem.workers[0].threadId, threadId);
  assert.equal(mem.workers[0].resumable, true);
  assert.match(mem.workers[0].lastSummary, /Implemented strict token validation/);

  const textOutput = beforeRaw.content.map(c => c.text || '').join('\n');
  assert.ok(textOutput.includes(threadId) || textOutput.includes('Refactor token validator'),
    'codex_list_models text output should surface conversation memory to coordinator');

  // Reclaim session (protecting plan so plan history stays, only session is reclaimed)
  const reclaimed = await call('codex_reclaim_resources', {
    planId: plan.id,
    protectPlanId: plan.id,
    forceAllFinished: true,
  });
  assert.equal(reclaimed.summary.reclaimedSessions, 1);

  // After reclaim: conversationMemory must mark the reclaimed worker resumable: false
  const after = await call('codex_list_models', { conversationId: 'conv-memory-chain' });
  assert.equal(after.conversationMemory.length, 1);
  assert.equal(after.conversationMemory[0].workers[0].threadId, threadId);
  assert.equal(after.conversationMemory[0].workers[0].resumable, false,
    'reclaimed session must be marked resumable: false in conversationMemory');
});

test('v2.6 P1-8/9/10/11 store hardening: lock timeout throws, EBUSY/corrupt read preserves overrides, no copyFileSync fallback, case-distinct NTFS stems', t => {
  const temp = makeTempDir(t, '.v26-hardening-');
  const store = new CodexSwarmStore(path.join(temp, 'data'));

  // P1-11: Case-distinct conversation stems on Windows case-insensitive NTFS
  const upperStem = sanitizeConversationFileStem('Chat-A');
  const lowerStem = sanitizeConversationFileStem('chat-a');
  assert.notEqual(
    upperStem.toLowerCase(),
    lowerStem.toLowerCase(),
    'Chat-A and chat-a must map to case-insensitively distinct stems on NTFS',
  );
  store.setConversationSettingsOverride('Chat-A', { defaultApprovalMode: 'auto', defaultCodexModel: 'fixture-b' });
  store.setConversationSettingsOverride('chat-a', { defaultApprovalMode: 'confirm', defaultCodexModel: 'fixture-c' });
  assert.equal(store.getEffectiveSettings('Chat-A').settings.defaultCodexModel, 'fixture-b');
  assert.equal(store.getEffectiveSettings('chat-a').settings.defaultCodexModel, 'fixture-c');
  assert.equal(store.getEffectiveSettings('Chat-A').settings.defaultApprovalMode, 'auto');
  assert.equal(store.getEffectiveSettings('chat-a').settings.defaultApprovalMode, 'confirm');

  // P1-8: withFileLock must throw on timeout (NEVER run fn unlocked) and never delete another owner's lock
  assert.equal(typeof storeMod.withFileLock, 'function', 'store.mjs must export withFileLock');
  const lockFile = path.join(temp, 'locked-resource.json.lock');
  const foreignLockBody = JSON.stringify({ token: 'foreign-owner-token', pid: process.pid, acquiredAt: Date.now() });
  fs.writeFileSync(lockFile, foreignLockBody, 'utf8');
  let ranUnlocked = false;
  assert.throws(
    () => storeMod.withFileLock(lockFile, () => { ranUnlocked = true; }, { timeoutMs: 120, staleMs: 60_000 }),
    /FILE_LOCK_TIMEOUT|lock/i,
    'withFileLock must throw when lock cannot be acquired before timeout',
  );
  assert.equal(ranUnlocked, false, 'callback must NEVER execute unlocked after lock timeout');
  assert.equal(fs.readFileSync(lockFile, 'utf8'), foreignLockBody, 'timed-out waiter must not delete foreign owner lock');
  fs.unlinkSync(lockFile);

  // P1-9: Corrupt JSON and transient EBUSY read failure must NEVER overwrite settingsOverride on disk
  const corruptCid = 'conv-corrupt-preserve';
  const corruptFile = path.join(store.conversationsDir, `${sanitizeConversationFileStem(corruptCid)}.json`);
  fs.mkdirSync(store.conversationsDir, { recursive: true });
  const rawCorrupt = '{"conversationId":"conv-corrupt-preserve","settingsOverride":{"defaultApprovalMode":"auto"';
  fs.writeFileSync(corruptFile, rawCorrupt, 'utf8');
  try {
    store.refreshConversationMemory(corruptCid);
  } catch {
    // Throwing or logging safely is allowed, overwriting the file is NOT
  }
  assert.equal(
    fs.readFileSync(corruptFile, 'utf8'),
    rawCorrupt,
    'refreshConversationMemory must NOT overwrite a corrupt conversation file with empty defaults',
  );

  const busyCid = 'conv-busy-preserve';
  store.setConversationSettingsOverride(busyCid, { defaultApprovalMode: 'auto', defaultCodexModel: 'fixture-b' });
  const busyFile = path.join(store.conversationsDir, `${sanitizeConversationFileStem(busyCid)}.json`);
  const beforeBusyRaw = fs.readFileSync(busyFile, 'utf8');
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function patchedRead(p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(busyFile)) {
      const err = new Error('EBUSY simulated');
      err.code = 'EBUSY';
      throw err;
    }
    return origReadFileSync.call(this, p, ...rest);
  };
  try {
    try {
      store.refreshConversationMemory(busyCid);
    } catch {
      // Expected safe propagation or abort without clobbering
    }
  } finally {
    fs.readFileSync = origReadFileSync;
  }
  assert.equal(fs.readFileSync(busyFile, 'utf8'), beforeBusyRaw, 'EBUSY read must never wipe settingsOverride on disk');
  assert.equal(store.getEffectiveSettings(busyCid).settings.defaultCodexModel, 'fixture-b');

  // P1-10: writeJsonAtomic must throw instead of falling back to non-atomic copyFileSync
  const atomicTarget = path.join(temp, 'atomic-target.json');
  const originalContent = JSON.stringify({ safe: true, rev: 1 }) + '\n';
  fs.writeFileSync(atomicTarget, originalContent, 'utf8');
  const origRenameSync = fs.renameSync;
  const origCopyFileSync = fs.copyFileSync;
  let copyFallbackCalled = false;
  fs.renameSync = function patchedRename(src, dst) {
    if (path.resolve(String(dst)) === path.resolve(atomicTarget)) {
      const err = new Error('EBUSY simulated rename');
      err.code = 'EBUSY';
      throw err;
    }
    return origRenameSync.call(this, src, dst);
  };
  fs.copyFileSync = function patchedCopy(src, dst, ...rest) {
    if (path.resolve(String(dst)) === path.resolve(atomicTarget)) {
      copyFallbackCalled = true;
    }
    return origCopyFileSync.call(this, src, dst, ...rest);
  };
  try {
    assert.throws(
      () => writeJsonAtomic(atomicTarget, { safe: false, rev: 2 }),
      /EBUSY/,
      'writeJsonAtomic must throw when rename retries are exhausted',
    );
  } finally {
    fs.renameSync = origRenameSync;
    fs.copyFileSync = origCopyFileSync;
  }
  assert.equal(copyFallbackCalled, false, 'writeJsonAtomic must NEVER fall back to copyFileSync');
  assert.equal(fs.readFileSync(atomicTarget, 'utf8'), originalContent, 'original target file must remain intact');
  const leftoverTmps = fs.readdirSync(temp).filter(f => f.startsWith('atomic-target.json.') && f.endsWith('.tmp'));
  assert.deepEqual(leftoverTmps, [], 'failed writeJsonAtomic must clean up its temp file');
});

test('v2.6 P1-14 stdio: explicit agentModelEfforts: {} clears inherited global effort lock & reset preserves global-only keys', async t => {
  const { call, repoA } = await stdioFixture(t);
  const w = { name: 'worker', role: 'tester', model: 'fixture-a', reasoningEffort: 'low', workspace: 'inherit', sandbox: 'read-only', task: 'Verify effort clear' };

  await call('codex_set_settings', {
    locale: 'en',
    modelSelectionMode: 'agent_auto',
    agentAllowedModels: ['fixture-a'],
    agentModelEfforts: { 'fixture-a': 'high' },
  });

  // Session A passes explicit empty agentModelEfforts: {} to unlock inherited global high lock
  const setRes = await call('codex_set_settings', {
    scope: 'conversation',
    conversationId: 'conv-eff-A',
    agentModelEfforts: {},
  });
  assert.deepEqual(setRes.settingsOverride.agentModelEfforts, {});
  assert.deepEqual(setRes.effectiveSettings.agentModelEfforts, {});

  const listA = await call('codex_list_models', { conversationId: 'conv-eff-A' });
  assert.deepEqual(listA.effectiveSettings.agentModelEfforts, {});
  assert.equal(listA.effectiveAgentModelEfforts['fixture-a'], 'auto',
    'effectiveAgentModelEfforts must report fixture-a as auto after clearing lock');

  const { plan: planA } = await call('codex_plan_create', {
    conversationId: 'conv-eff-A',
    swarmTitle: 'Unlocked Effort A',
    goal: 'Allow low reasoning effort',
    cwd: repoA,
    workers: [w],
  });
  assert.equal(planA.workers[0].reasoningEffort, 'low',
    'explicit agentModelEfforts: {} in conversation scope must clear inherited global high effort lock');

  // Session B remains unaffected and still inherits global fixture-a: high lock
  const listB = await call('codex_list_models', { conversationId: 'conv-eff-B' });
  assert.deepEqual(listB.effectiveSettings.agentModelEfforts, { 'fixture-a': 'high' });
  const { plan: planB } = await call('codex_plan_create', {
    conversationId: 'conv-eff-B',
    swarmTitle: 'Inherited Lock B',
    goal: 'Keep global high lock',
    cwd: repoA,
    workers: [w],
  });
  assert.equal(planB.workers[0].reasoningEffort, 'high');

  // Resetting conversation overrides WITH a global-only field (locale) must persist BOTH!
  const resetCombined = await call('codex_set_settings', {
    scope: 'conversation',
    conversationId: 'conv-eff-A',
    resetConversationOverrides: true,
    locale: 'zh-CN',
  });
  assert.equal(resetCombined.overrideActive, false);
  assert.equal(resetCombined.globalSettings.locale, 'zh-CN',
    'resetConversationOverrides combined with global-only locale must persist locale');
  assert.deepEqual(resetCombined.effectiveSettings.agentModelEfforts, { 'fixture-a': 'high' });
});
