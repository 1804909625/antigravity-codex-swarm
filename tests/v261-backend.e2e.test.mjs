import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isolateGitEnvironment } from './helpers/git-environment.mjs';

isolateGitEnvironment();
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const root = path.resolve(process.env.SWARM_E2E_ROOT || repoRoot);
const loadSrc = name => import(pathToFileURL(path.join(root, 'src', name + '.mjs')).href);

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
  fs.mkdirSync(path.join(repoDir, 'subapp'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'subapp', 'seed.txt'), 'seed\n');
  git(repoDir, 'add', 'subapp/seed.txt');
  git(repoDir, 'commit', '-qm', 'seed');
  return repoDir;
}

const modelFixture = slug => ({
  slug,
  default_reasoning_level: 'medium',
  supported_reasoning_levels: ['low', 'medium', 'high'].map(effort => ({ effort })),
  service_tiers: [{ id: 'priority' }],
});

const fastFakeExec = `
const fs = require('node:fs');
const path = require('node:path');
const emit = obj => console.log(JSON.stringify(obj));
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const resumeIdx = args.indexOf('resume');
let seq = 1;
const seqFile = path.join(process.cwd(), 'exec-seq.txt');
if (fs.existsSync(seqFile)) seq = Number(fs.readFileSync(seqFile, 'utf8')) + 1;
fs.writeFileSync(seqFile, String(seq));
const threadId = resumeIdx >= 0
  ? args[resumeIdx + 1]
  : '00000000-2610-4000-8000-' + String(seq).padStart(12, '0');
emit({ type: 'thread.started', thread_id: threadId });
emit({ type: 'turn.started' });
const finish = () => {
  emit({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done: ' + prompt.trim().slice(0, 60) } });
  emit({ type: 'turn.completed', usage: { input_tokens: 9, output_tokens: 4, cached_input_tokens: 0 } });
};
if (prompt.includes('HOLD_LONG')) {
  const timer = setTimeout(finish, 15000);
  process.on('SIGTERM', () => { clearTimeout(timer); process.exit(143); });
} else {
  finish();
}
`;

async function stdioFixture(t) {
  const dir = fs.mkdtempSync(path.join(here, '.v261-stdio-'));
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
  const repo = initGitRepo(path.join(dir, 'repo'), dir);
  fs.mkdirSync(codex, { recursive: true });
  fs.writeFileSync(path.join(codex, 'models_cache.json'), JSON.stringify({
    models: [modelFixture('fixture-a'), modelFixture('fixture-b')],
  }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(dir, 'exec'), fastFakeExec);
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
  client = new Client({ name: 'swarm-v261-test', version: '1' });
  try {
    await client.connect(transport, { timeout: 10_000 });
  } catch (error) {
    throw new Error('MCP connection failed: ' + stderr, { cause: error });
  }
  serverPid = transport.pid;

  const raw = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 12_000 });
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
  return { client, raw, call, wait, dir, data, repo, codex, home };
}

test('v2.6.1 A1: sidecar manifest, shared plugin dataDir, bridge HTML/whitelist, global-only MCP entrypoint & SessionStart hook', async t => {
  const temp = makeTempDir(t, '.v261-a1-');
  const sidecarDir = path.join(repoRoot, 'sidecars', 'codex_swarm_board');
  const sidecarJson = JSON.parse(fs.readFileSync(path.join(sidecarDir, 'sidecar.json'), 'utf8'));
  assert.equal(sidecarJson.command, 'node');
  assert.deepEqual(sidecarJson.args, ['main.mjs']);
  assert.equal(sidecarJson.has_web_ui, true);
  assert.ok(Array.isArray(sidecarJson.ui_config?.views) && sidecarJson.ui_config.views.length >= 1);
  assert.equal(sidecarJson.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');

  const sidecarMod = await import(pathToFileURL(path.join(sidecarDir, 'main.mjs')).href);
  assert.equal(typeof sidecarMod.resolveSharedPluginDataDir, 'function');
  assert.equal(typeof sidecarMod.createCodexSwarmSidecarBridge, 'function');
  assert.ok(sidecarMod.UI_ALLOWED_TOOLS instanceof Set);

  // resolveSharedPluginDataDir precedence
  assert.equal(
    sidecarMod.resolveSharedPluginDataDir({ CODEX_SWARM_DATA_DIR: '/custom/swarm', PLUGIN_DATA: '/plugin/data' }),
    path.resolve('/custom/swarm'),
  );
  assert.equal(
    sidecarMod.resolveSharedPluginDataDir({ PLUGIN_DATA: '/plugin/data' }),
    path.resolve('/plugin/data'),
  );
  const derivedFromSidecar = sidecarMod.resolveSharedPluginDataDir({
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(temp, 'agy', 'sidecar_data', 'codex-swarm', 'codex_swarm_board'),
  });
  assert.equal(
    path.normalize(derivedFromSidecar),
    path.normalize(path.join(temp, 'agy', 'plugin_data', 'codex-swarm')),
    'ANTIGRAVITY_EXECUTABLE_DATA_DIR under sidecar_data must map to sibling plugin_data/codex-swarm',
  );

  // Sidecar bridge: renderIndexHtml + handleToolCall whitelist & trusted conversationId
  const dataDir = path.join(temp, 'shared-data');
  const bridgePluginRoot = path.join(temp, 'plugin-root');
  fs.mkdirSync(path.join(bridgePluginRoot, 'ui'), { recursive: true });
  fs.writeFileSync(
    path.join(bridgePluginRoot, 'ui', 'app.html'),
    '<!doctype html><html><head><title>Test</title></head><body>ok</body></html>',
    'utf8',
  );

  const storeMod = await loadSrc('store');
  const store = new storeMod.CodexSwarmStore(dataDir);
  const seededPlan = store.createPlan({
    conversationId: 'conv-sidecar-bridge',
    swarmTitle: 'Sidecar Bridge Plan',
    goal: 'Verify sidecar bridge binding',
    cwd: temp,
    approvalMode: 'auto',
    workers: [{ name: 'w1', role: 'author', model: 'fixture-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Run' }],
  });
  store.markPlanLaunched(seededPlan.id);
  store.upsertWorkerState(seededPlan.id, 'w1', {
    status: 'completed',
    threadId: '00000000-2610-4000-8000-000000000101',
    workingDirectory: temp,
    turns: [{ turnIndex: 1, response: 'Bridge OK' }],
  });
  store.refreshConversationMemory('conv-sidecar-bridge');

  const bridge = await sidecarMod.createCodexSwarmSidecarBridge({
    dataDir,
    pluginRoot: bridgePluginRoot,
  });
  t.after(async () => {
    await bridge.close();
  });

  const renderedHtml = bridge.renderIndexHtml();
  assert.ok(renderedHtml.includes('<script src="/preload.js"></script>'), 'renderIndexHtml must inject /preload.js');
  assert.ok(renderedHtml.includes('sidecar-aux-pane'), 'renderIndexHtml must inject sidecar surface meta');

  const dashRes = await bridge.handleToolCall({
    name: 'app_get_dashboard_state',
    arguments: { surface: 'aux_pane' },
    conversationId: 'conv-sidecar-bridge',
  });
  assert.ok(!dashRes.isError, JSON.stringify(dashRes));
  assert.equal(dashRes.structuredContent.boundConversationId, 'conv-sidecar-bridge');
  assert.equal(dashRes.structuredContent.activePlan?.id, seededPlan.id);

  // Unauthorized tool must be rejected cleanly
  let rejected = false;
  try {
    const badRes = await bridge.handleToolCall({
      name: 'codex_plan_create',
      arguments: { conversationId: 'conv-sidecar-bridge', workers: [] },
      conversationId: 'conv-sidecar-bridge',
    });
    rejected = Boolean(badRes?.isError);
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, 'Sidecar bridge must reject non-whitelisted tools like codex_plan_create');

  // Left-sidebar open_codex_swarm_panel & global entrypoints must be completely removed
  const { client, call, raw, data: stdioData } = await stdioFixture(t);
  const { tools } = await client.listTools();
  assert.equal(
    tools.find(tool => tool.name === 'open_codex_swarm_panel'),
    undefined,
    'open_codex_swarm_panel must not be registered (right-side Sidecar aux_pane only)',
  );
  const toolsWithEntrypoints = tools.filter(
    tool => Array.isArray(tool._meta?.['com.google.antigravity/ui']?.entrypoints) && tool._meta['com.google.antigravity/ui'].entrypoints.length > 0,
  );
  assert.deepEqual(
    toolsWithEntrypoints.map(tool => tool.name),
    [],
    `No MCP tool may expose global/panel entrypoints, got: ${JSON.stringify(toolsWithEntrypoints.map(t => t.name))}`,
  );
  const rejectedGlobal = await raw('app_get_dashboard_state', { surface: 'global' });
  assert.equal(rejectedGlobal.isError, true, 'app_get_dashboard_state must reject removed surface="global"');

  // hooks.json includes SessionStart + hooks/sync-approval.mjs records last-active-conversation.json
  const hooksJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'hooks.json'), 'utf8'));
  const sessionStartHooks =
    hooksJson?.['codex-swarm-approval-sync']?.SessionStart ||
    hooksJson?.hooks?.SessionStart ||
    hooksJson?.SessionStart;
  assert.ok(
    JSON.stringify(sessionStartHooks || '').includes('sync-approval.mjs'),
    'hooks.json must register SessionStart running sync-approval.mjs',
  );

  const hookScript = path.join(root, 'hooks', 'sync-approval.mjs');
  const hookRun = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ conversationId: 'conv-hook-tracked', cwd: temp }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8_000,
    env: { ...process.env, CODEX_SWARM_DATA_DIR: stdioData, PLUGIN_DATA: stdioData },
  });
  assert.equal(hookRun.status, 0, 'sync-approval.mjs exited non-zero: ' + hookRun.stderr);

  const stdioStore = new storeMod.CodexSwarmStore(stdioData);
  const lastActive = stdioStore.getLastActiveConversation();
  assert.equal(lastActive?.conversationId, 'conv-hook-tracked', 'hook must record last-active-conversation.json');

  const coldAux = await call('app_get_dashboard_state', { surface: 'aux_pane' });
  assert.equal(coldAux.unboundSession, true);
  assert.equal(coldAux.lastActiveConversationId, 'conv-hook-tracked');
});

test('v2.6.1 A2: executed-turn filtering, resumable/archived metadata & stale unlaunched draft reclaim', async t => {
  const storeMod = await loadSrc('store');
  const { CodexSwarmStore, isExecutedMemoryPlan } = storeMod;
  const { CodexResourceReclaimer } = await loadSrc('reclaimer');

  // 1. Unit check for isExecutedMemoryPlan
  assert.equal(isExecutedMemoryPlan({ status: 'awaiting_approval' }, []), false);
  assert.equal(isExecutedMemoryPlan({ status: 'approved' }, []), false);
  assert.equal(isExecutedMemoryPlan({ status: 'cancelled' }, []), false);
  assert.equal(isExecutedMemoryPlan({ status: 'revision_requested' }, []), false);
  assert.equal(isExecutedMemoryPlan({ status: 'launched' }, []), true);
  assert.equal(isExecutedMemoryPlan({ status: 'cancelled' }, [{ status: 'completed', threadId: 't1' }]), true);

  // 2. End-to-end stdio filtering & memoryState badges
  const { call, wait, repo } = await stdioFixture(t);
  const cid = 'conv-a2-filter';
  const w = { name: 'dev', role: 'author', workspace: 'inherit', sandbox: 'read-only', task: 'Analyze' };

  // Create 2 unlaunched empty drafts (cancelled + revision_requested)
  const draftCancel = (await call('codex_plan_create', {
    conversationId: cid, swarmTitle: 'Dead Draft Cancel', goal: 'Cancelled draft', cwd: repo, workers: [w],
  })).plan;
  await call('codex_plan_approve', { planId: draftCancel.id, decision: 'cancel', note: '' });

  const draftRevise = (await call('codex_plan_create', {
    conversationId: cid, swarmTitle: 'Dead Draft Revise', goal: 'Revision draft', cwd: repo, workers: [w],
  })).plan;
  await call('codex_plan_approve', { planId: draftRevise.id, decision: 'revise', note: 'Change scope' });

  // Create & run 2 executed plans: Turn 1 (will be reclaimed -> archived) & Turn 2 (resumable)
  const exec1 = (await call('codex_plan_create', {
    conversationId: cid, swarmTitle: 'Executed Turn 1', goal: 'Run turn 1', cwd: repo, approvalMode: 'auto', workers: [w],
  })).plan;
  await call('codex_swarm_run', { planId: exec1.id });
  await wait(exec1.id);

  // Reclaim Turn 1's session while protecting its plan -> becomes archived!
  await call('codex_reclaim_resources', { planId: exec1.id, protectPlanId: exec1.id, forceAllFinished: true });

  const exec2 = (await call('codex_plan_create', {
    conversationId: cid, swarmTitle: 'Executed Turn 2', goal: 'Run turn 2', cwd: repo, approvalMode: 'auto', workers: [w],
  })).plan;
  await call('codex_swarm_run', { planId: exec2.id });
  await wait(exec2.id);

  // Check codex_list_models conversationMemory: ONLY executed plans (0 empty drafts)
  const listed = await call('codex_list_models', { conversationId: cid });
  assert.deepEqual(
    listed.conversationMemory.map(m => m.planId).sort(),
    [exec1.id, exec2.id].sort(),
    'conversationMemory must exclude unlaunched 0/N drafts',
  );

  // Check aux_pane dashboard conversationPlans: ONLY executed plans with memoryState resumable vs archived
  const aux = await call('app_get_dashboard_state', { surface: 'aux_pane', conversationId: cid });
  assert.deepEqual(
    aux.conversationPlans.map(p => p.id),
    [exec2.id, exec1.id],
    'aux_pane conversationPlans must exclude dead unlaunched drafts',
  );
  const sum2 = aux.conversationPlans.find(p => p.id === exec2.id);
  const sum1 = aux.conversationPlans.find(p => p.id === exec1.id);
  assert.equal(sum2.executed, true);
  assert.equal(sum2.hasResumableThread, true);
  assert.equal(sum2.memoryState, 'resumable');
  assert.equal(sum1.executed, true);
  assert.equal(sum1.hasResumableThread, false);
  assert.equal(sum1.memoryState, 'archived');

  // Check aux_pane recentPlans also excludes dead historical unlaunched drafts
  const auxIds = new Set(aux.recentPlans.map(p => p.id));
  assert.equal(auxIds.has(draftCancel.id), false, 'aux_pane must filter out dead cancelled 0/N draft');
  assert.equal(auxIds.has(draftRevise.id), false, 'aux_pane must filter out dead revision_requested 0/N draft');
  assert.equal(auxIds.has(exec2.id), true);

  // 3. Stale unlaunched draft reclaim TTL + fresh & protectPlanId guards
  const temp = makeTempDir(t, '.v261-draft-reclaim-');
  const store = new CodexSwarmStore(path.join(temp, 'data'));
  let now = Date.now();
  const baseWorker = { name: 'w', role: 'author', model: 'fixture-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Draft' };

  const staleDraft = store.createPlan({ conversationId: 'c1', swarmTitle: 'Stale Draft', goal: 'Old', cwd: temp, workers: [baseWorker] });
  const protectedDraft = store.createPlan({ conversationId: 'c1', swarmTitle: 'Protected Draft', goal: 'Keep', cwd: temp, workers: [baseWorker] });
  const staleTime = new Date(now - 30 * 3600_000).toISOString();
  store.savePlan({ ...staleDraft, status: 'cancelled', createdAt: staleTime, updatedAt: staleTime });
  store.savePlan({ ...protectedDraft, status: 'cancelled', createdAt: staleTime, updatedAt: staleTime });

  const freshAwaiting = store.createPlan({ conversationId: 'c1', swarmTitle: 'Fresh Awaiting', goal: 'Active review', cwd: temp, workers: [baseWorker] });
  const freshTime = new Date(now - 2 * 60_000).toISOString();
  store.savePlan({ ...freshAwaiting, status: 'awaiting_approval', createdAt: freshTime, updatedAt: freshTime });

  const reclaimer = new CodexResourceReclaimer({ store, nowFn: () => now });
  const stats = reclaimer.getReclaimStats();
  assert.ok(stats.reclaimablePlans >= 2, `expected stale unlaunched drafts counted in stats, got ${JSON.stringify(stats)}`);

  const { summary } = await reclaimer.reclaim({
    mode: 'manual',
    forceAllFinished: true,
    protectedPlanIds: [protectedDraft.id],
  });
  assert.equal(store.getPlan(staleDraft.id), null, 'stale unlaunched draft must be reclaimed');
  assert.ok(store.getPlan(protectedDraft.id), 'protectedPlanId draft must NOT be reclaimed');
  assert.ok(store.getPlan(freshAwaiting.id), 'fresh (<15m) awaiting_approval draft must NOT be reclaimed');
  assert.ok(summary.reclaimedPlans >= 1);
});

test('v2.6.1 Backend P1-1 & P1-4: corrupt conversation settings fail closed (never auto fallback) & conflicting reclaim flags rejected', async t => {
  const { sanitizeConversationFileStem, CodexSwarmStore } = await loadSrc('store');
  const { CodexResourceReclaimer } = await loadSrc('reclaimer');
  const { raw, call, data, repo } = await stdioFixture(t);

  // Set global defaultApprovalMode to 'auto' to prove corrupt record NEVER falls back to global 'auto'
  await call('codex_set_settings', { defaultApprovalMode: 'auto' });

  const cid = 'conv-p1-1-corrupt';
  const convDir = path.join(data, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const corruptPath = path.join(convDir, `${sanitizeConversationFileStem(cid)}.json`);
  fs.writeFileSync(corruptPath, '{"conversationId":"conv-p1-1-corrupt","settingsOverride":{"defaultApprovalMode":"confirm"', 'utf8');

  // Direct store strict vs non-strict
  const store = new CodexSwarmStore(data);
  assert.throws(
    () => store.getEffectiveSettings(cid, { strict: true }),
    /CONVERSATION_CORRUPT|CONVERSATION_READ_FAILED|corrupt|JSON/i,
    'getEffectiveSettings({ strict: true }) must throw on corrupt conversation file',
  );
  const nonStrict = store.getEffectiveSettings(cid, { strict: false });
  assert.ok(nonStrict.overrideReadError, 'non-strict getEffectiveSettings must surface overrideReadError');

  // MCP codex_plan_create MUST fail closed with isError: true
  const createRes = await raw('codex_plan_create', {
    conversationId: cid,
    swarmTitle: 'Must Fail Closed',
    goal: 'Never bypass confirm override',
    cwd: repo,
    workers: [{ name: 'w', role: 'author', workspace: 'inherit', sandbox: 'read-only', task: 'Check' }],
  });
  assert.equal(createRes.isError, true, 'corrupt conversation file must fail closed on codex_plan_create');

  // codex_list_models must warn & expose overrideReadError
  const listRes = await raw('codex_list_models', { conversationId: cid });
  assert.ok(!listRes.isError);
  assert.ok(listRes.structuredContent.overrideReadError, 'codex_list_models must expose overrideReadError');

  // P1-4: conflicting dirtyWorktreesOnly: true + forceAllFinished: true
  const reclaimer = new CodexResourceReclaimer({ store });
  await assert.rejects(
    () => reclaimer.reclaim({ dirtyWorktreesOnly: true, forceAllFinished: true }),
    err => err?.code === 'CONFLICTING_RECLAIM_FLAGS',
    'reclaimer must throw CONFLICTING_RECLAIM_FLAGS',
  );
  const mcpConflict = await raw('codex_reclaim_resources', {
    dirtyWorktreesOnly: true,
    forceAllFinished: true,
  });
  assert.equal(mcpConflict.isError, true, 'MCP codex_reclaim_resources must reject conflicting flags');
  assert.match(mcpConflict.content[0].text, /CONFLICTING_RECLAIM_FLAGS|dirtyWorktreesOnly/i);
});

test('v2.6.1 Backend P1-2 & P1-3: withPlanLock serialization & reclaim-vs-resume worker lease mutex', async t => {
  const { CodexSwarmStore } = await loadSrc('store');
  const { CodexResourceReclaimer } = await loadSrc('reclaimer');
  const { raw, call, repo } = await stdioFixture(t);

  // P1-2a: store.withPlanLock serializes/blocks concurrent plan mutations
  const temp = makeTempDir(t, '.v261-locks-');
  const store = new CodexSwarmStore(path.join(temp, 'data'));
  assert.equal(typeof store.withPlanLock, 'function', 'store must export withPlanLock');
  const pLock = store.createPlan({
    conversationId: 'conv-lock',
    swarmTitle: 'Lock Test',
    goal: 'Test withPlanLock',
    cwd: temp,
    workers: [{ name: 'w', role: 'author', model: 'fixture-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Work' }],
  });
  const lockPath = `${store.planPath(pLock.id)}.lock`;
  fs.writeFileSync(lockPath, JSON.stringify({ token: 'held-by-peer', pid: process.pid, acquiredAt: Date.now() }), 'utf8');
  assert.throws(
    () => store.withPlanLock(pLock.id, () => 'never', { timeoutMs: 120, staleMs: 60_000 }),
    /FILE_LOCK_TIMEOUT|lock/i,
    'withPlanLock must respect plan lock contention',
  );
  fs.unlinkSync(lockPath);

  // P1-2b: Concurrent codex_plan_update + codex_plan_approve serialized cleanly over stdio
  const created = (await call('codex_plan_create', {
    conversationId: 'conv-race',
    swarmTitle: 'Race Guard',
    goal: 'Serialize update and approve',
    cwd: repo,
    workers: [{ name: 'w', role: 'author', workspace: 'inherit', sandbox: 'read-only', task: 'Original' }],
  })).plan;
  const [updRes, appRes] = await Promise.all([
    raw('codex_plan_update', {
      planId: created.id,
      workers: [{ name: 'w', role: 'author', model: 'fixture-b', reasoningEffort: 'low', workspace: 'inherit', sandbox: 'read-only', task: 'Updated' }],
    }),
    raw('codex_plan_approve', {
      planId: created.id,
      decision: 'approve',
      actor: 'user',
      expectedUpdatedAt: created.updatedAt,
    }),
  ]);
  // Because serialized under withPlanLock:
  // Either update won first -> updatedAt changed -> approve sees PLAN_REVISION_CONFLICT (isError: true);
  // OR approve won first -> plan becomes approved -> update fails (isError: true) because plan is no longer awaiting_approval!
  // In NEITHER case may both silently overwrite each other!
  assert.notEqual(Boolean(updRes.isError), Boolean(appRes.isError),
    `Expected exactly one winner under serialized plan lock: update.isError=${updRes.isError}, approve.isError=${appRes.isError}`);

  // P1-3: Reclaim vs concurrent resume mutex (worker transitions to running right before/during lock)
  const pMutex = store.createPlan({
    conversationId: 'conv-mutex',
    swarmTitle: 'Resume Mutex',
    goal: 'Protect active resume from reclaim',
    cwd: temp,
    approvalMode: 'auto',
    workers: [{ name: 'w1', role: 'author', model: 'fixture-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Run' }],
  });
  store.markPlanLaunched(pMutex.id);
  store.upsertWorkerState(pMutex.id, 'w1', {
    status: 'completed',
    threadId: '00000000-2610-4000-8000-000000000303',
    workingDirectory: temp,
    finishedAt: new Date(Date.now() - 48 * 3600_000).toISOString(),
  });

  // Intercept withWorkerLeaseLock to simulate a concurrent resume claiming the worker right as reclaim acquires the lock
  const origWithLeaseLock = store.withWorkerLeaseLock.bind(store);
  let flippedOnce = false;
  store.withWorkerLeaseLock = (planId, workerName, fn, opts) => {
    return origWithLeaseLock(planId, workerName, () => {
      if (!flippedOnce && planId === pMutex.id && workerName === 'w1') {
        flippedOnce = true;
        store.upsertWorkerState(planId, workerName, {
          status: 'running',
          ownerPid: process.pid,
          ownerInstanceId: 'concurrent-resumer',
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      return fn();
    }, opts);
  };

  const deletedUuids = [];
  const reclaimer = new CodexResourceReclaimer({
    store,
    deleteSessionFn: uuid => { deletedUuids.push(uuid); return { ok: true }; },
  });
  const { summary } = await reclaimer.reclaim({ mode: 'manual', planId: pMutex.id, forceAllFinished: true });
  assert.ok(summary.skippedRunning >= 1, `expected skippedRunning >= 1, got ${JSON.stringify(summary)}`);
  assert.equal(summary.reclaimedSessions, 0, 'must NOT delete session of concurrently resumed worker');
  assert.equal(summary.reclaimedPlans, 0, 'must NOT delete plan when worker transitioned to running');
  assert.deepEqual(deletedUuids, []);
  assert.ok(store.getPlan(pMutex.id), 'plan must remain intact on disk');
  assert.equal(store.getWorkerState(pMutex.id, 'w1')?.status, 'running');
});

test('v2.6.1 Backend P1-5, P1-6, P2-8, P2-9: missing cwd, Git stderr, dead-PID waitForPlan recovery, subdir resumability & cross-instance stop', { timeout: 25_000 }, async t => {
  const { CodexSwarmStore, isWorkerWorkingDirResumable } = await loadSrc('store');
  const { CodexSwarmRunner, prepareWorkerWorkspace } = await loadSrc('codex-runner');
  const temp = makeTempDir(t, '.v261-runner-');
  const store = new CodexSwarmStore(path.join(temp, 'data'));

  // P1-5a: Explicit non-existent cwd throws WORKING_DIRECTORY_MISSING (never falls back to process.cwd())
  const missingCwd = path.join(temp, 'does-not-exist-dir');
  assert.throws(
    () => prepareWorkerWorkspace({
      plan: { id: 'p-missing', cwd: missingCwd },
      worker: { name: 'w', workspace: 'inherit' },
      worktreesDir: store.worktreesDir,
    }),
    err => err?.code === 'WORKING_DIRECTORY_MISSING' && String(err.message).includes('does-not-exist-dir'),
    'explicit missing cwd must throw WORKING_DIRECTORY_MISSING instead of falling back to process.cwd()',
  );

  // P1-5b: Git worktree creation failure surfaces real Git stderr reason (empty repo with no commits)
  const emptyRepo = path.join(temp, 'empty-repo');
  fs.mkdirSync(emptyRepo, { recursive: true });
  git(emptyRepo, 'init', '-q');
  assert.throws(
    () => prepareWorkerWorkspace({
      plan: { id: 'p-empty-git', cwd: emptyRepo },
      worker: { name: 'w', workspace: 'branch' },
      worktreesDir: store.worktreesDir,
    }),
    err => err?.code === 'WORKTREE_CREATION_FAILED' && /HEAD|invalid reference|unborn|commit|fatal/i.test(err.message),
    'WORKTREE_CREATION_FAILED must surface real Git stderr details',
  );

  // P2-8: Removed workingDirectory subdir inside existing worktree marks resumable: false
  const repo = initGitRepo(path.join(temp, 'repo'), temp);
  const nestedCwd = path.join(repo, 'subapp');
  const planSub = store.createPlan({
    conversationId: 'conv-subdir',
    swarmTitle: 'Subdir Test',
    goal: 'Check subdir resumability',
    cwd: nestedCwd,
    approvalMode: 'auto',
    workers: [{ name: 'wsub', role: 'author', model: 'fixture-a', reasoningEffort: 'high', workspace: 'branch', task: 'Work' }],
  });
  store.markPlanLaunched(planSub.id);
  const wsInfo = prepareWorkerWorkspace({ plan: planSub, worker: planSub.workers[0], worktreesDir: store.worktreesDir });
  const wsSaved = store.upsertWorkerState(planSub.id, 'wsub', {
    ...wsInfo,
    status: 'completed',
    threadId: '00000000-2610-4000-8000-000000000808',
    turns: [{ turnIndex: 1, response: 'OK' }],
  });
  assert.equal(isWorkerWorkingDirResumable(wsSaved), true);
  // Remove nested subdir inside worktree while leaving worktree root intact
  fs.rmSync(wsInfo.workingDirectory, { recursive: true, force: true });
  assert.equal(fs.existsSync(wsInfo.worktreePath), true);
  assert.equal(fs.existsSync(wsInfo.workingDirectory), false);
  assert.equal(isWorkerWorkingDirResumable(wsSaved), false, 'removed working subdir must mark worker non-resumable');
  const memAfterRemove = store.refreshConversationMemory('conv-subdir');
  assert.equal(memAfterRemove[0].workers[0].resumable, false);

  // P1-6: Expired dead-PID remote lease in waitForPlan transitions cleanly to 'interrupted'
  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const deadPid = deadChild.pid || 999_999_991;
  const planDead = store.createPlan({
    conversationId: 'conv-dead-lease',
    swarmTitle: 'Dead Lease',
    goal: 'Recover dead PID worker',
    cwd: repo,
    approvalMode: 'auto',
    workers: [{ name: 'orphan', role: 'author', model: 'fixture-a', reasoningEffort: 'high', workspace: 'inherit', task: 'Run' }],
  });
  store.markPlanLaunched(planDead.id);
  store.upsertWorkerState(planDead.id, 'orphan', {
    status: 'running',
    ownerPid: deadPid,
    ownerInstanceId: 'dead-instance-xyz',
    leaseExpiresAt: new Date(Date.now() - 120_000).toISOString(),
    heartbeatAt: new Date(Date.now() - 180_000).toISOString(),
  });
  const runnerDead = new CodexSwarmRunner({ store });
  const startedWait = Date.now();
  const waitRes = await runnerDead.waitForPlan(planDead.id, { timeoutSec: 4 });
  const elapsedMs = Date.now() - startedWait;
  assert.equal(waitRes.settled, true, 'dead-PID expired lease must settle immediately');
  assert.ok(elapsedMs < 3000, `waitForPlan should not spin until timeout (took ${elapsedMs}ms)`);
  const recoveredWs = store.getWorkerState(planDead.id, 'orphan');
  assert.equal(recoveredWs.status, 'interrupted', 'dead-PID expired lease must persist status=interrupted');

  // P2-9: Cross-instance persistent stopRequestedAt aborts owning runner's AbortController
  const execDir = path.join(temp, 'fake-codex-bin');
  fs.mkdirSync(execDir, { recursive: true });
  fs.writeFileSync(path.join(execDir, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(execDir, 'exec'), fastFakeExec);

  const origCwd = process.cwd();
  const origOverride = process.env.CODEX_PATH_OVERRIDE;
  process.chdir(execDir);
  process.env.CODEX_PATH_OVERRIDE = process.execPath;
  try {
    const storeA = new CodexSwarmStore(path.join(temp, 'xstop-data'));
    const storeB = new CodexSwarmStore(path.join(temp, 'xstop-data'));
    const runnerA = new CodexSwarmRunner({ store: storeA });
    const runnerB = new CodexSwarmRunner({ store: storeB });
    t.after(() => {
      runnerA.shutdownAll?.();
      runnerB.shutdownAll?.();
    });

    const pStop = storeA.createPlan({
      conversationId: 'conv-xstop',
      swarmTitle: 'Cross-Instance Stop',
      goal: 'HOLD_LONG',
      cwd: repo,
      approvalMode: 'auto',
      workers: [{ name: 'long-w', role: 'author', model: 'fixture-a', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'HOLD_LONG wait for remote stop' }],
    });
    await runnerA.startPlan(pStop.id);

    // Wait until runnerA claims active running lease on disk
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const ws = storeB.getWorkerState(pStop.id, 'long-w');
      if (ws?.status === 'running' && ws.ownerInstanceId === runnerA.ownerInstanceId) break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(storeB.getWorkerState(pStop.id, 'long-w')?.status, 'running');

    // Runner B (different ownerInstanceId!) requests stop -> persists stopRequestedAt -> Runner A aborts!
    const stopRes = await runnerB.stopWorkers(pStop.id, { workerName: 'long-w', stopTimeoutMs: 6000 });
    const stoppedList = Array.isArray(stopRes) ? stopRes : stopRes?.stopped;
    assert.ok(Array.isArray(stoppedList) && stoppedList.length === 1, `unexpected stopWorkers result: ${JSON.stringify(stopRes)}`);
    const settledAfterStop = await runnerA.waitForPlan(pStop.id, { timeoutSec: 6 });
    assert.equal(settledAfterStop.settled, true);
    const finalWs = storeA.getWorkerState(pStop.id, 'long-w');
    assert.equal(finalWs.status, 'cancelled', `expected remote stop to finalize as cancelled, got ${finalWs.status}`);
  } finally {
    process.chdir(origCwd);
    if (origOverride === undefined) delete process.env.CODEX_PATH_OVERRIDE;
    else process.env.CODEX_PATH_OVERRIDE = origOverride;
  }
});

test('v2.6.1 Backend P2-7 & P2-10: codex-status split freshness + extraLimits 0% alert & concurrent updateSettings merge', async t => {
  const { computeCodexAlerts, CodexDeviceStatusService } = await loadSrc('codex-status');
  const { CodexSwarmStore } = await loadSrc('store');
  const temp = makeTempDir(t, '.v261-p2-');

  // P2-7a: extraLimits 0% emits quota alert even when primary 5h/7d are 99% remaining
  const alerts = computeCodexAlerts({
    source: 'live',
    account: { loggedIn: true },
    device: { modelsCacheExists: true, diskFreeBytes: 50 * 1024 ** 3 },
    quota: {
      windows: [
        { kind: '5h', windowMinutes: 300, usedPercent: 1, remainingPercent: 99, resetsAt: null },
        { kind: '7d', windowMinutes: 10080, usedPercent: 1, remainingPercent: 99, resetsAt: null },
      ],
      extraLimits: [
        {
          limitId: 'codex-spark',
          limitName: 'GPT-5.3 Codex Spark',
          windows: [
            { kind: '5h', windowMinutes: 300, usedPercent: 100, remainingPercent: 0, resetsAt: null },
          ],
        },
      ],
    },
  });
  assert.ok(
    alerts.some(a => a.code === 'quota_critical' || a.code === 'quota_low' || a.severity === 'danger'),
    `expected quota alert for 0% extraLimits window, got: ${JSON.stringify(alerts)}`,
  );

  // P2-7b: Split account/quota freshness: account succeeds but rateLimits fails -> must NOT report live + liveError: null
  const codexHome = path.join(temp, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({ models: [modelFixture('fixture-a')] }));

  const svc = new CodexDeviceStatusService({
    codexHome,
    liveFetcher: async () => ({
      ok: true,
      account: { account: { type: 'chatgpt', email: 'dev@example.test', planType: 'pro' } },
      rateLimits: null,
      accountError: null,
      quotaError: 'rateLimits RPC timeout',
      error: 'rateLimits RPC timeout',
    }),
  });
  const snap = await svc.refreshNow();
  assert.ok(
    snap.liveError || snap.quotaError || snap.source !== 'live',
    `partial account-only live RPC must not report clean live with null error: ${JSON.stringify({ source: snap.source, liveError: snap.liveError, quotaError: snap.quotaError })}`,
  );
  assert.ok(snap.quotaError || snap.liveError, 'quotaError/liveError must be populated when rateLimits lookup fails');

  // P2-10: Concurrent cross-process global updateSettings preserves BOTH fields
  const dataDir = path.join(temp, 'settings-race');
  const store = new CodexSwarmStore(dataDir);
  store.updateSettings({ defaultApprovalMode: 'confirm', locale: 'zh-CN', reclaimTtlHours: 4 });

  const storeUrl = pathToFileURL(path.join(root, 'src', 'store.mjs')).href;
  const runWorker = (patchJson) => new Promise((resolve, reject) => {
    const script = `
      import { CodexSwarmStore } from ${JSON.stringify(storeUrl)};
      const store = new CodexSwarmStore(${JSON.stringify(dataDir)});
      for (let i = 0; i < 8; i++) {
        store.updateSettings(${patchJson});
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { windowsHide: true, stdio: 'pipe' });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`)));
  });

  await Promise.all([
    runWorker(JSON.stringify({ defaultApprovalMode: 'auto' })),
    runWorker(JSON.stringify({ locale: 'en' })),
    runWorker(JSON.stringify({ reclaimTtlHours: 24 })),
  ]);

  const finalSettings = new CodexSwarmStore(dataDir).getSettings();
  assert.equal(finalSettings.defaultApprovalMode, 'auto', 'concurrent updateSettings must preserve defaultApprovalMode');
  assert.equal(finalSettings.locale, 'en', 'concurrent updateSettings must preserve locale');
  assert.equal(finalSettings.reclaimTtlHours, 24, 'concurrent updateSettings must preserve reclaimTtlHours');
});
