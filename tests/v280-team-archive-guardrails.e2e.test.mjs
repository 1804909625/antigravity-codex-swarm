import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { CodexSwarmStore } from '../src/store.mjs';
import { createCodexSwarmServer } from '../src/server.mjs';
import { buildInitialWorkerPrompt } from '../src/codex-runner.mjs';
import {
  CodexResourceReclaimer,
  buildArchivedWorkerStatePatch,
} from '../src/reclaimer.mjs';
import {
  evaluatePreToolUseGuard,
  buildPostCompactionReminder,
} from '../hooks/sync-approval.mjs';
import { openApp } from './helpers/browser-host.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const uiDir = process.env.SWARM_E2E_UI_DIR || path.join(repoRoot, 'ui');
const appHtmlPath = path.join(uiDir, 'app.html');
const cardHtmlPath = path.join(uiDir, 'approval-card.html');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

async function createTestMcpClient(t, { dataDir } = {}) {
  const cachePath = path.join(dataDir, 'models_cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      client_version: '0.118.0',
      fetched_at: new Date().toISOString(),
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2 Sol',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
          default_reasoning_level: 'high',
          visibility: 'list',
        },
        {
          slug: 'gpt-5.4',
          display_name: 'GPT-5.4',
          supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
          default_reasoning_level: 'high',
          visibility: 'list',
        },
      ],
    }),
    'utf8',
  );

  // Controllable fake Codex SDK client whose turns stay running until resolved
  const turnReleases = [];
  const createCodexClient = () => ({
    startThread() {
      const id = crypto.randomUUID();
      return {
        id,
        async runStreamed() {
          const releasePromise = new Promise((resolve) => turnReleases.push(resolve));
          return {
            events: (async function* () {
              yield { type: 'thread.started', thread_id: id };
              await releasePromise;
              yield { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } };
            })(),
          };
        },
      };
    },
    resumeThread(id) {
      return this.startThread(id);
    },
  });

  const { server, store, runner, reclaimer } = createCodexSwarmServer({
    dataDir,
    pluginRoot: repoRoot,
    modelsCachePath: cachePath,
    createCodexClient,
    deleteSessionFn: () => ({ ok: true, deleted: true }),
    disableScheduler: true,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v280-e2e-client', version: '2.8.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    for (const r of turnReleases) r();
    await runner.shutdownAll().catch(() => {});
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  });
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return res?.structuredContent ?? res;
  };
  const releaseAllTurns = () => {
    while (turnReleases.length > 0) turnReleases.shift()();
  };
  return { store, runner, reclaimer, client, call, releaseAllTurns };
}

// =========================================================================
// 1. Codex Quota Timeout Fix & Partial Salvage Check
// =========================================================================
test('1. v2.8.0 Codex quota RPC timeout is raised to >=15s with partial-result salvage', async () => {
  const statusSrc = fs.readFileSync(path.join(repoRoot, 'src/codex-status.mjs'), 'utf8');
  const match = statusSrc.match(/LIVE_RPC_TIMEOUT_MS\s*=\s*([0-9_]+)/);
  assert.ok(match, 'LIVE_RPC_TIMEOUT_MS constant must exist in src/codex-status.mjs');
  const timeoutMs = Number(match[1].replace(/_/g, ''));
  assert.ok(timeoutMs >= 15000, `LIVE_RPC_TIMEOUT_MS must be >= 15000ms (got ${timeoutMs})`);
  assert.ok(
    statusSrc.includes('if (rateLimitsRes || accountRes)'),
    'timeout handler must salvage partial rate-limit/account payload instead of discarding it',
  );
});

// =========================================================================
// 2. Anti-Escape PreToolUse Hook + Post-Compaction PreInvocation Hook
// =========================================================================
test('2. v2.8.0 PreToolUse hard-denies native subagents/swarm in Codex Swarm sessions, allows browser/image-generator & non-swarm sessions', async (t) => {
  const dataDir = makeTempDir('cswarm-v280-hook-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new CodexSwarmStore(dataDir);
  const swarmCid = 'conv-v280-active-swarm';
  const plainCid = 'conv-v280-normal-chat';

  const plan = store.createPlan({
    swarmTitle: 'V280 Guard Team',
    goal: 'Audit codebase',
    approvalMode: 'confirm',
    modelSelectionMode: 'global_fixed',
    conversationId: swarmCid,
    workers: [{ name: 'auditor', role: 'auditor', model: 'gpt-6.2-sol', reasoningEffort: 'high', task: 'Audit' }],
  });
  plan.status = 'launched';
  store.savePlan(plan);

  // Blocked tools inside active Codex Swarm session
  for (const [toolName, toolInput] of [
    ['invoke_subagent', { TypeName: 'investigator', Role: 'Code Explorer', Prompt: 'Explore' }],
    ['invoke_subagent', { TypeName: 'impact-auditor', Role: 'Auditor', Prompt: 'Audit' }],
    ['invoke_subagent', { TypeName: 'verifier', Role: 'Verifier', Prompt: 'Verify' }],
    ['invoke_subagent', { TypeName: 'research', Role: 'Researcher', Prompt: 'Research' }],
    ['invoke_subagent', { TypeName: 'self', Role: 'Helper', Prompt: 'Code' }],
    ['define_subagent', { Name: 'custom-coder' }],
    ['swarm', { action: 'add', name: 'helper' }],
    ['post_message', { text: 'hi' }],
    ['read_board', {}],
    ['swarm_wait', { since: 0 }],
  ]) {
    const decision = evaluatePreToolUseGuard(
      { conversation_id: swarmCid, tool_name: toolName, tool_input: toolInput },
      { dataDir },
    );
    assert.equal(decision.decision, 'deny', `Expected deny for snake_case ${toolName} (${toolInput?.TypeName || ''})`);
    assert.match(decision.reason || '', /Codex Swarm/i);

    const camelDecision = evaluatePreToolUseGuard(
      { conversationId: swarmCid, toolCall: { name: toolName, args: toolInput } },
      { dataDir },
    );
    assert.equal(camelDecision.decision, 'deny', `Expected deny for camelCase ${toolName} (${toolInput?.TypeName || ''})`);
  }

  // Host-exclusive subagents MUST remain allowed even inside a Codex Swarm session
  for (const allowedType of ['browser', 'image-generator']) {
    const decision = evaluatePreToolUseGuard(
      {
        conversation_id: swarmCid,
        tool_name: 'invoke_subagent',
        tool_input: { TypeName: allowedType, Role: 'Host UI', Prompt: 'Verify UI' },
      },
      { dataDir },
    );
    assert.equal(decision.decision, 'allow', `Host-exclusive ${allowedType} must remain allowed`);
  }

  // Non-swarm conversation MUST remain completely unaffected
  const plainDecision = evaluatePreToolUseGuard(
    {
      conversation_id: plainCid,
      tool_name: 'invoke_subagent',
      tool_input: { TypeName: 'investigator', Role: 'Explorer', Prompt: 'Inspect' },
    },
    { dataDir },
  );
  assert.equal(plainDecision.decision, 'allow', 'Non-swarm conversations must never be blocked');

  // Verify real CLI stdin/stdout JSON contract of hooks/sync-approval.mjs
  const cliOut = execFileSync(process.execPath, [path.join(repoRoot, 'hooks/sync-approval.mjs')], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      conversation_id: swarmCid,
      tool_name: 'invoke_subagent',
      tool_input: { TypeName: 'verifier', Role: 'Verifier', Prompt: 'Check' },
    }),
    env: { ...process.env, CODEX_SWARM_DATA_DIR: dataDir },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(cliOut.trim());
  assert.equal(parsed.decision, 'deny');

  // Verify hooks.json registers PreToolUse matcher and sync-plugin.mjs syncs rules/
  const hooksJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'hooks.json'), 'utf8'));
  const hookGroup = hooksJson['codex-swarm-approval-sync'];
  assert.ok(Array.isArray(hookGroup?.PreToolUse) && hookGroup.PreToolUse.length > 0);
  assert.ok(fs.existsSync(path.join(repoRoot, 'rules/codex-swarm.md')));
  const syncSrc = fs.readFileSync(path.join(repoRoot, 'scripts/sync-plugin.mjs'), 'utf8');
  assert.ok(syncSrc.includes("'rules'"), 'scripts/sync-plugin.mjs must sync rules/');
});

test('3. v2.8.0 PreInvocation injects 1-time post-compaction session guard after CHECKPOINT without repeating', async (t) => {
  const dataDir = makeTempDir('cswarm-v280-compact-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new CodexSwarmStore(dataDir);
  const cid = 'conv-v280-compacted';
  const plan = store.createPlan({
    swarmTitle: 'Persistent Audit Team',
    goal: 'Multi-stage work',
    approvalMode: 'auto',
    modelSelectionMode: 'global_fixed',
    conversationId: cid,
    workers: [{ name: 'coder', role: 'coder', model: 'gpt-6.2-sol', reasoningEffort: 'high', task: 'Fix bug' }],
  });
  plan.status = 'launched';
  store.savePlan(plan);

  const transcriptPath = path.join(dataDir, 'transcript.jsonl');
  // Before compaction: no injection
  fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'USER', text: 'hello' })}\n`, 'utf8');
  assert.equal(
    buildPostCompactionReminder({ conversation_id: cid, transcript_path: transcriptPath }, { dataDir }),
    null,
  );

  // Immediately after compaction CHECKPOINT: injects 1-time reminder with teamName
  fs.appendFileSync(
    transcriptPath,
    `${JSON.stringify({ type: 'CHECKPOINT', summary: 'Context compacted' })}\n`,
    'utf8',
  );
  const rem = buildPostCompactionReminder(
    { conversation_id: cid, transcript_path: transcriptPath },
    { dataDir },
  );
  assert.ok(rem?.injectSteps?.[0]?.systemMessage?.systemMessage);
  const msg = rem.injectSteps[0].systemMessage.systemMessage;
  assert.ok(msg.includes('[CODEX_SWARM_SESSION_GUARD]'));
  assert.ok(msg.includes('Persistent Audit Team'));

  // Subsequent turn after reminder already injected: zero duplicate injection
  fs.appendFileSync(
    transcriptPath,
    `${JSON.stringify({ type: 'SYSTEM', text: msg })}\n${JSON.stringify({ type: 'USER', text: 'next step' })}\n`,
    'utf8',
  );
  assert.equal(
    buildPostCompactionReminder({ conversation_id: cid, transcript_path: transcriptPath }, { dataDir }),
    null,
  );
});

// =========================================================================
// 4. Anti-Noise & Root-Cause Worker Prompt Guardrails
// =========================================================================
test('4. v2.8.0 buildInitialWorkerPrompt injects role-scoped anti-noise / root-cause guardrails', () => {
  const reviewPrompt = buildInitialWorkerPrompt(
    { swarmTitle: 'QA Audit', goal: 'Audit auth', cwd: '/repo' },
    { name: 'qa-auditor', role: 'auditor', sandbox: 'read-only', workspace: 'inherit', task: 'Review auth.mjs' },
  );
  assert.ok(reviewPrompt.includes('Quality & Signal Discipline'));
  assert.ok(reviewPrompt.includes('Zero-finding excellence'));
  assert.ok(reviewPrompt.includes('Real-path evidence gate'));

  const coderPrompt = buildInitialWorkerPrompt(
    { swarmTitle: 'Fix Bug', goal: 'Fix race', cwd: '/repo' },
    { name: 'auth-coder', role: 'coder', sandbox: 'workspace-write', workspace: 'share', task: 'Fix token refresh' },
  );
  assert.ok(coderPrompt.includes('Implementation & Verification Discipline'));
  assert.ok(coderPrompt.includes('Minimal root-cause scope'));
  assert.equal(coderPrompt.includes('Zero-finding excellence'), false);

  for (const role of ['researcher', 'explorer']) {
    const resPrompt = buildInitialWorkerPrompt(
      { swarmTitle: 'Code Survey', goal: 'Map module', cwd: '/repo' },
      { name: `${role}-1`, role, sandbox: 'read-only', workspace: 'inherit', task: 'Inspect store.mjs' },
    );
    assert.ok(resPrompt.includes('Research & Signal Discipline'), `${role} must receive research guardrails`);
    assert.ok(resPrompt.includes('Fact-based reporting'), `${role} must enforce file:line factual reporting`);
    assert.ok(resPrompt.includes('Avoid contrived noise'), `${role} must suppress contrived edge-case noise`);
  }
});

// =========================================================================
// 5. Persistent Session Team + Non-Destructive Auto-Archive
// =========================================================================
test('5. v2.8.0 Single persistent session team and non-destructive auto-archive', async (t) => {
  const dataDir = makeTempDir('cswarm-v280-team-');
  const repoDir = makeTempDir('cswarm-v280-repo-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });
  createFakeGitRepo(repoDir);

  const { store, reclaimer, call, releaseAllTurns } = await createTestMcpClient(t, { dataDir });
  const cid = 'conv-v280-session-team';

  // Cancelled draft must NOT establish a team
  const cancelledDraft = await call('codex_plan_create', {
    conversationId: cid,
    cwd: repoDir,
    swarmTitle: 'Aborted Draft',
    goal: 'Will be cancelled',
    approvalMode: 'confirm',
    workers: [{ name: 'draft-w', role: 'coder', model: 'gpt-6.2-sol', reasoningEffort: 'high', task: 'Cancel me' }],
  });
  assert.equal(cancelledDraft.plan.cardMode, 'create_team');
  await call('codex_plan_approve', {
    conversationId: cid,
    planId: cancelledDraft.plan.id,
    decision: 'cancel',
    actor: 'user',
  });

  // Task 1 creates the conversation's persistent team
  const t1 = await call('codex_plan_create', {
    conversationId: cid,
    cwd: repoDir,
    swarmTitle: 'Backend Auth Team',
    goal: 'Task 1: Audit auth',
    approvalMode: 'confirm',
    workers: [
      { name: 'auditor', role: 'auditor', model: 'gpt-6.2-sol', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Audit auth' },
      { name: 'coder', role: 'coder', model: 'gpt-6.2-sol', reasoningEffort: 'high', workspace: 'share', sandbox: 'workspace-write', task: 'Fix bug' },
    ],
  });
  assert.equal(t1.plan.cardMode, 'create_team');
  assert.equal(t1.plan.taskNumber, 1);
  assert.equal(t1.plan.teamName, 'Backend Auth Team');
  assert.equal(t1.plan.priorTeamWorkerCount, 0);

  // Approve & launch Task 1 -> status is launched and removed pluginEntryActive field is absent
  await call('codex_plan_approve', {
    conversationId: cid,
    planId: t1.plan.id,
    decision: 'approve',
    actor: 'user',
    launch: true,
  });
  const st1Running = await call('app_get_plan_status', { conversationId: cid, planId: t1.plan.id });
  assert.equal(st1Running.status, 'launched');
  assert.equal(st1Running.pluginEntryActive, undefined, 'removed pluginEntryActive field must not be emitted');

  // Release Task 1 mock turns so runner settles cleanly before testing worktree archive
  releaseAllTurns();
  await call('codex_swarm_wait', { conversationId: cid, planId: t1.plan.id, timeoutSec: 5 });

  // Create clean & dirty worktrees for Task 1 workers so we can test archive safety
  const cleanWt = path.join(dataDir, 'worktrees', 'wt-clean');
  const dirtyWt = path.join(dataDir, 'worktrees', 'wt-dirty');
  execFileSync('git', ['worktree', 'add', '-b', 'codex-swarm/clean-auditor', cleanWt, 'HEAD'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'codex-swarm/dirty-coder', dirtyWt, 'HEAD'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dirtyWt, 'uncommitted.txt'), 'do not delete me\n', 'utf8');

  const oldFinishedAt = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  store.updateWorkerState(t1.plan.id, 'auditor', {
    status: 'completed',
    finishedAt: oldFinishedAt,
    lastMessage: 'Verified auth.mjs — 0 real defects found.',
    repoRoot: repoDir,
    worktreePath: cleanWt,
    branch: 'codex-swarm/clean-auditor',
    workingDirectory: cleanWt,
    recentEvents: [
      { ts: oldFinishedAt, kind: 'cmd', label: 'npm test', output: 'X'.repeat(5000), aggregatedOutput: 'Y'.repeat(5000) },
    ],
    turns: [{ id: 'turn-1', events: Array.from({ length: 20 }, (_, i) => ({ kind: 'log', text: `line ${i}` })) }],
  });
  store.updateWorkerState(t1.plan.id, 'coder', {
    status: 'completed',
    finishedAt: oldFinishedAt,
    lastMessage: 'Implemented fix in dirty worktree.',
    repoRoot: repoDir,
    worktreePath: dirtyWt,
    branch: 'codex-swarm/dirty-coder',
    workingDirectory: dirtyWt,
    changedFiles: ['src/auth.mjs'],
  });

  // Once Task 1 finishes -> status remains launched with no removed pluginEntryActive field
  const st1Done = await call('app_get_plan_status', { conversationId: cid, planId: t1.plan.id });
  assert.equal(st1Done.status, 'launched');
  assert.equal(st1Done.pluginEntryActive, undefined, 'removed pluginEntryActive field must remain absent');

  // Task 2 in the SAME conversation auto-detects add_workers mode on the persistent team!
  const t2 = await call('codex_plan_create', {
    conversationId: cid,
    cwd: repoDir,
    swarmTitle: 'Task 2: Add Regression Tests',
    goal: 'Add tests',
    approvalMode: 'confirm',
    workers: [
      { name: 'tester', role: 'tester', model: 'gpt-5.4', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'workspace-write', task: 'Run tests' },
    ],
  });
  assert.equal(t2.plan.cardMode, 'add_workers');
  assert.equal(t2.plan.taskNumber, 2);
  assert.equal(t2.plan.teamId, t1.plan.teamId);
  assert.equal(t2.plan.teamName, 'Backend Auth Team', 'teamName must stay anchored to the conversation persistent team');
  assert.equal(t2.plan.priorTeamWorkerCount, 2);

  await call('codex_plan_approve', {
    conversationId: cid,
    planId: t2.plan.id,
    decision: 'approve',
    actor: 'user',
    launch: true,
  });

  // Dashboard on Task 2 exposes sessionTeam with Task 1 historicalWorkers
  const dash = await call('app_get_dashboard_state', { conversationId: cid, planId: t2.plan.id });
  assert.equal(dash.pluginEntryActive, undefined);
  assert.equal(dash.sessionTeam.teamName, 'Backend Auth Team');
  assert.equal(dash.sessionTeam.totalTasks, 2);
  assert.equal(dash.sessionTeam.historicalWorkers.length, 2);

  // Single-worker archive on clean worker -> freezes history, trims bulky outputs, cleans worktree, preserves files!
  const archClean = await call('app_archive_worker', { planId: t1.plan.id, workerName: 'auditor' });
  assert.equal(archClean.archived, true);
  assert.equal(archClean.releasedSession, true);
  assert.equal(archClean.removedWorktree, true);
  assert.equal(fs.existsSync(cleanWt), false, 'clean worktree must be removed on archive');
  const auditorAfter = store.getWorkerState(t1.plan.id, 'auditor');
  assert.ok(auditorAfter.archivedAt, 'archivedAt must be stamped');
  assert.equal(auditorAfter.memoryState, 'archived');
  assert.equal(auditorAfter.lastMessage, 'Verified auth.mjs — 0 real defects found.');
  assert.ok(
    auditorAfter.recentEvents[0].output.length < 300 &&
      auditorAfter.recentEvents[0].output.includes('[archived]'),
    'bulky command output must be compacted into a short [archived] preview',
  );
  assert.ok(
    !auditorAfter.turns[0].events || auditorAfter.turns[0].events.length <= 2,
    'bulky turn event logs must be compacted on archive',
  );
  assert.ok(store.getPlan(t1.plan.id), 'Task 1 plan JSON must NEVER be deleted by archive');

  // Single-worker archive on dirty worker -> protects unmerged worktree!
  const archDirty = await call('app_archive_worker', { planId: t1.plan.id, workerName: 'coder' });
  assert.equal(archDirty.archived, true);
  assert.equal(archDirty.skippedDirtyWorktree, true);
  assert.equal(fs.existsSync(dirtyWt), true, 'dirty worktree MUST remain protected on disk');

  // Scheduled periodic auto-archive must NEVER delete plans/workers (archiveOnly defaults to true)
  const periodicRes = await reclaimer.reclaim({
    mode: 'periodic',
    forceAllFinished: true,
    forceDirtyWorktrees: false,
  });
  assert.equal(periodicRes.summary.archiveOnly, true);
  assert.equal(periodicRes.summary.reclaimedPlans, 0, 'periodic auto-archive must never delete plan history');
  assert.ok(store.getPlan(t1.plan.id), 'Task 1 plan still exists after periodic auto-archive');
  assert.ok(store.getWorkerState(t1.plan.id, 'auditor'), 'Worker history still exists after periodic auto-archive');
});

// =========================================================================
// 6. Browser UI E2E: Dual-Mode Approval Card (Create-Team vs Add-Workers, No Dead Entry Button or Idle Poll)
// =========================================================================
test('6. v2.8.0 Approval Card renders Create-Team vs Add-Workers modes with no dead sidecar:// entry button or post-launch polling', async (t) => {
  const model = {
    slug: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    supportedReasoningLevels: [{ effort: 'high' }],
    defaultReasoningLevel: 'high',
  };
  const catalog = { allModels: [model], groups: [{ models: [model] }] };

  // Part A: Create-Team mode renders distinct CTA with no prior-team context strip
  const createPlan = {
    id: 'plan-v280-create',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    cardMode: 'create_team',
    teamId: 'team_new123',
    teamName: '支付链路审计团队',
    taskNumber: 1,
    priorTeamWorkerCount: 0,
    swarmTitle: '首次审计',
    workers: [
      { name: 'auditor', role: 'auditor', model: model.slug, modelDisplayName: model.displayName, reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Audit payment flow' },
    ],
  };
  const createCard = await openApp({
    htmlPath: cardHtmlPath,
    locale: 'zh-CN',
    viewport: { width: 320, height: 760 },
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { plan: createPlan } },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: structuredClone(createPlan),
            settings: { locale: 'zh-CN' },
            catalog,
          },
        };
      }
      if (name === 'app_get_plan_status') {
        return { structuredContent: { id: createPlan.id, status: createPlan.status, locale: 'zh-CN' } };
      }
      return { structuredContent: { plan: structuredClone(createPlan) } };
    },
  });
  await createCard.frame.locator('#btn-approve-launch').waitFor({ state: 'visible' });
  assert.equal(await createCard.frame.locator('#card-team-context').count(), 0);
  assert.match(await createCard.frame.locator('#btn-approve-launch').innerText(), /同意并创建团队/);
  await createCard.close();
  assert.deepEqual(createCard.errors, []);

  // Part B: Add-Workers mode approval card with team context strip + 0px overflow at 320px + zero post-launch polling
  let launched = false;
  let postLaunchStatusPolls = 0;
  const addPlan = {
    id: 'plan-v280-add',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    cardMode: 'add_workers',
    teamId: 'team_abc123',
    teamName: '支付链路审计团队',
    taskNumber: 2,
    priorTeamWorkerCount: 3,
    swarmTitle: '补写单测并复核',
    workers: [
      { name: 'qa-tester', role: 'tester', model: model.slug, modelDisplayName: model.displayName, reasoningEffort: 'high', workspace: 'inherit', sandbox: 'workspace-write', task: 'Run payment tests' },
    ],
  };

  const card = await openApp({
    htmlPath: cardHtmlPath,
    locale: 'zh-CN',
    viewport: { width: 320, height: 760 },
    hostCapabilities: { serverTools: {}, message: { text: {} } },
    toolResult: { structuredContent: { plan: addPlan } },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: structuredClone(addPlan),
            settings: { locale: 'zh-CN' },
            catalog,
          },
        };
      }
      if (name === 'app_get_plan_status') {
        if (launched) postLaunchStatusPolls++;
        return {
          structuredContent: {
            id: addPlan.id,
            status: addPlan.status,
            locale: 'zh-CN',
          },
        };
      }
      if (name === 'codex_plan_approve') {
        addPlan.status = 'launched';
        launched = true;
        return { structuredContent: { plan: structuredClone(addPlan) } };
      }
      return { structuredContent: { plan: structuredClone(addPlan) } };
    },
  });
  t.after(async () => {
    await card.close();
    assert.deepEqual(card.errors, []);
  });

  await card.frame.locator('#card-team-context').waitFor({ state: 'visible' });
  const ctxText = await card.frame.locator('#card-team-context').innerText();
  assert.ok(ctxText.includes('支付链路审计团队'));
  assert.ok(ctxText.includes('任务 #2'));
  assert.match(await card.frame.locator('#btn-approve-launch').innerText(), /同意并加入执行/);
  const overflow320 = await card.frame.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(overflow320 <= 1, `add_workers approval card overflow at 320px: ${overflow320}`);

  // Approve -> settles immediately with NO dead #btn-open-plugin-entry button and ZERO post-launch status polling!
  await card.frame.locator('#btn-approve-launch').click();
  await card.frame.locator('#btn-approve-launch').waitFor({ state: 'detached', timeout: 4000 });
  const settledHeader = await card.frame.locator('.card-header').innerText();
  assert.ok(settledHeader.includes('已加入团队'), `expected settled add_workers header, got: ${settledHeader}`);
  assert.equal(
    await card.frame.locator('#btn-open-plugin-entry').count(),
    0,
    'unsupported sidecar:// #btn-open-plugin-entry must not render in approval card',
  );
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(
    postLaunchStatusPolls,
    0,
    'settled approval card must not fire idle post-launch app_get_plan_status polls',
  );
});

// =========================================================================
// 7. Browser UI E2E: Persistent Team Panel, Collapsed Historical Workers, Graph Scoping & Auto-Archive Settings
// =========================================================================
test('7. v2.8.0 Panel renders persistent team, collapsed historical workers with manual archive, current-task-only graph, and Auto-Archive settings', async (t) => {
  const archiveCalls = [];
  let historicalArchived = false;
  const activePlan = {
    id: 'plan-task-2',
    teamId: 'team_demo',
    teamName: '核心研发常驻团队',
    taskNumber: 2,
    swarmTitle: '任务二：修复额度超时',
    goal: '修复额度查询超时并补充回归测试',
    status: 'launched',
    workers: [
      { name: 'quota-coder', role: 'coder', model: 'gpt-6.2-sol', modelDisplayName: 'GPT-6.2 Sol', reasoningEffort: 'high', workspace: 'share', sandbox: 'workspace-write', task: 'Fix timeout' },
    ],
  };

  const makeDash = () => ({
    settings: { locale: 'zh-CN', autoReclaimEnabled: true, reclaimTtlHours: 168 },
    catalog: { groups: [], allModels: [] },
    activePlan,
    workerStates: [
      { workerName: 'quota-coder', status: 'running', model: 'gpt-6.2-sol', reasoningEffort: 'high', currentActivity: 'Editing codex-status.mjs' },
    ],
    sessionTeam: {
      teamId: 'team_demo',
      teamName: '核心研发常驻团队',
      currentPlanId: activePlan.id,
      currentTaskNumber: 2,
      totalTasks: 2,
      historicalWorkers: [
        {
          planId: 'plan-task-1',
          taskNumber: 1,
          taskTitle: '任务一：代码审计',
          workerName: 'old-auditor',
          role: 'auditor',
          model: 'gpt-5.4',
          modelDisplayName: 'GPT-5.4',
          reasoningEffort: 'high',
          status: 'completed',
          archived: historicalArchived,
          summary: '完成首轮审计，无高危缺陷。',
          changedFiles: ['src/codex-status.mjs'],
        },
      ],
      archivedWorkersCount: historicalArchived ? 1 : 0,
      idleHistoricalWorkersCount: historicalArchived ? 0 : 1,
    },
    recentPlans: [activePlan],
    reclaimStats: {
      reclaimableSessions: 1,
      reclaimableWorktrees: 1,
      archivedWorkers: 3,
      idleArchivableWorkers: 1,
      dirtyWorktrees: 0,
      reclaimablePlans: 2,
    },
  });

  const host = await openApp({
    htmlPath: appHtmlPath,
    locale: 'zh-CN',
    viewport: { width: 420, height: 820 },
    onTool: async (name, args) => {
      if (name === 'app_get_dashboard_state') return { structuredContent: makeDash() };
      if (name === 'app_archive_worker') {
        archiveCalls.push(args);
        historicalArchived = true;
        return { structuredContent: { archived: true, worktreeCleaned: true, skippedDirtyWorktree: false } };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, []);
  });

  const { frame } = host;
  // Persistent team name shown in header
  await frame.locator('#home-title', { hasText: '核心研发常驻团队' }).waitFor({ state: 'visible' });

  // Historical workers disclosure in Overview MUST be collapsed by default and inert
  await frame.locator('#btn-toggle-overview-history').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#btn-toggle-overview-history').getAttribute('aria-expanded'), 'false');
  assert.equal(await frame.locator('#overview-history-acc').evaluate((el) => el.inert), true);

  // Expand -> shows @old-auditor and archive button -> click archive -> calls app_archive_worker & updates to frozen archived badge
  await frame.locator('#btn-toggle-overview-history').click();
  assert.equal(await frame.locator('#btn-toggle-overview-history').getAttribute('aria-expanded'), 'true');
  const archBtn = frame.locator('#overview-history-acc button[data-archive-worker="old-auditor"]');
  await archBtn.waitFor({ state: 'visible' });
  await archBtn.click();
  await frame.locator('#overview-history-acc .chip.is-archived', { hasText: '已归档' }).waitFor({ state: 'visible' });
  assert.deepEqual(archiveCalls, [{ planId: 'plan-task-1', workerName: 'old-auditor' }]);

  // Graph tab focuses ONLY on current task's workers (1 worker node + 1 hub = never renders old-auditor!)
  await frame.locator('button[data-subview="graph"]').click();
  await frame.locator('#lbl-graph-legend', { hasText: '仅展示当前任务' }).waitFor({ state: 'visible' });
  const graphText = await frame.locator('#graph-stage').innerText();
  assert.ok(graphText.includes('@quota-coder'));
  assert.equal(graphText.includes('@old-auditor'), false, 'Graph must exclude historical/archived workers');

  // Settings Card 4 shows global Scheduled Auto-Archive + archived pill, with ZERO extra policy guardrail card!
  await frame.locator('#btn-open-settings').click();
  await frame.locator('#lbl-reclaim-title', { hasText: '定时自动归档' }).waitFor({ state: 'visible' });
  await frame.locator('#btn-toggle-reclaim').click();
  await frame.locator('#rc-archived', { hasText: '已归档：3' }).waitFor({ state: 'visible' });
  const settingsText = await frame.locator('#screen-settings').innerText();
  assert.equal(settingsText.includes('防脱离'), false, 'Settings must NOT contain policy/anti-escape UI cards');
});

// =========================================================================
// 8. Uniform v2.8.0 Version Parity Across Manifests, Server, UI & Docs
// =========================================================================
test('8. v2.8.0 version string is uniform across all manifests, runtime, UI, and READMEs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  const mcp = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mcp_config.json'), 'utf8'));
  const sidecar = JSON.parse(fs.readFileSync(path.join(repoRoot, 'sidecars/codex_swarm_board/sidecar.json'), 'utf8'));
  assert.equal(pkg.version, '2.8.0');
  assert.equal(plugin.version, '2.8.0');
  assert.ok(mcp.mcpServers.codex_swarm.args.includes('--plugin-version=2.8.0'));
  assert.ok(sidecar.description.includes('v2.8.0'));
  for (const rel of [
    'src/server.mjs',
    'src/store.mjs',
    'src/codex-status.mjs',
    'sidecars/codex_swarm_board/main.mjs',
    'ui-src/app.js',
    'ui-src/approval-card.js',
    'ui-src/tokens.css',
    'README.md',
    'README.en.md',
  ]) {
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.ok(content.includes('2.8.0'), `${rel} must reference version 2.8.0`);
  }
});

// =========================================================================
// 9. B1 + B2 + B7: Failed-worker retry clears archive flags, failed session delete refuses freeze, claimWorkerLease blocks archived resume, corrupt worker tolerates getConversationTeamInfo
// =========================================================================
test('9. v2.8.0 B1+B2+B7: retry clears archivedAt/memoryState, failed session delete refuses freeze, resume blocks archived, corrupt worker tolerated', async (t) => {
  const dataDir = makeTempDir('cswarm-v280-b127-');
  const repoDir = makeTempDir('cswarm-v280-b127-repo-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });
  createFakeGitRepo(repoDir);

  let deleteSessionShouldFail = false;
  const cachePath = path.join(dataDir, 'models_cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      client_version: '0.118.0',
      fetched_at: new Date().toISOString(),
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2 Sol',
          supported_reasoning_levels: [{ effort: 'high' }],
          default_reasoning_level: 'high',
          visibility: 'list',
        },
      ],
    }),
    'utf8',
  );

  let failFirstStart = true;
  const createCodexClient = () => ({
    startThread() {
      const id = crypto.randomUUID();
      return {
        id,
        async runStreamed() {
          if (failFirstStart) {
            failFirstStart = false;
            throw new Error('Transient startup failure');
          }
          return {
            events: (async function* () {
              yield { type: 'thread.started', thread_id: id };
              yield { type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 20 } };
            })(),
          };
        },
      };
    },
    resumeThread(id) {
      return this.startThread(id);
    },
  });

  const { server, store, runner, reclaimer } = createCodexSwarmServer({
    dataDir,
    pluginRoot: repoRoot,
    modelsCachePath: cachePath,
    createCodexClient,
    deleteSessionFn: () =>
      deleteSessionShouldFail
        ? { ok: false, error: 'Simulated codex delete failure' }
        : { ok: true, deleted: true },
    disableScheduler: true,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v280-b127-client', version: '2.8.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await runner.shutdownAll().catch(() => {});
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  });
  const callRaw = (name, args = {}) => client.callTool({ name, arguments: args });
  const call = async (name, args = {}) => (await callRaw(name, args))?.structuredContent;

  const cid = 'conv-v280-b127';
  const created = await call('codex_plan_create', {
    conversationId: cid,
    cwd: repoDir,
    swarmTitle: 'B127 Team',
    goal: 'Test B1 B2 B7',
    approvalMode: 'confirm',
    workers: [
      { name: 'flaky', role: 'coder', model: 'gpt-6.2-sol', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'workspace-write', task: 'Start flaky' },
    ],
  });
  await call('codex_plan_approve', {
    conversationId: cid,
    planId: created.plan.id,
    decision: 'approve',
    actor: 'user',
    launch: true,
  });
  await call('codex_swarm_wait', { conversationId: cid, planId: created.plan.id, timeoutSec: 5 });

  // Simulate auto-archive freezing the startup-failed (no threadId) worker
  const failedBefore = store.getWorkerState(created.plan.id, 'flaky');
  assert.equal(failedBefore.status, 'failed');
  assert.equal(failedBefore.threadId, null);
  await reclaimer.reclaim({ mode: 'periodic', forceAllFinished: true, forceDirtyWorktrees: false });
  const frozenFailed = store.getWorkerState(created.plan.id, 'flaky');
  assert.ok(frozenFailed.archivedAt, 'failed worker was archived by periodic sweep');
  assert.equal(frozenFailed.memoryState, 'archived');

  // B1: Retry failed worker -> MUST clear archivedAt & memoryState so succeeded worker is resumable!
  await call('codex_swarm_run', {
    conversationId: cid,
    planId: created.plan.id,
    retryFailedWorkers: ['flaky'],
  });
  await call('codex_swarm_wait', { conversationId: cid, planId: created.plan.id, timeoutSec: 5 });
  const retried = store.getWorkerState(created.plan.id, 'flaky');
  assert.equal(retried.status, 'completed');
  assert.ok(retried.threadId, 'retried worker acquired real UUID threadId');
  assert.equal(retried.archivedAt, null, 'B1: retry must clear archivedAt');
  assert.equal(retried.memoryState, null, 'B1: retry must clear memoryState');

  // B2a: Failed deleteSessionFn MUST NOT freeze worker and MUST return isError from app_archive_worker
  deleteSessionShouldFail = true;
  const badArchiveRes = await callRaw('app_archive_worker', {
    planId: created.plan.id,
    workerName: 'flaky',
  });
  assert.equal(badArchiveRes.isError, true, 'B2: app_archive_worker must fail loudly when session release fails');
  assert.equal(badArchiveRes.structuredContent?.archived, false);
  const notFrozen = store.getWorkerState(created.plan.id, 'flaky');
  assert.equal(notFrozen.archivedAt, null, 'B2: failed session release must not stamp archivedAt');

  // B2b: Once frozen/archived (even if sessionReclaimedAt were absent), claimWorkerLease + resumeWorker MUST block!
  store.upsertWorkerState(created.plan.id, 'flaky', {
    archivedAt: new Date().toISOString(),
    memoryState: 'archived',
    sessionReclaimedAt: null,
  });
  const leaseAttempt = store.claimWorkerLease(created.plan.id, 'flaky', { mode: 'resume', ownerInstanceId: 'test' });
  assert.equal(leaseAttempt.claimed, false);
  assert.equal(leaseAttempt.reason, 'archived', 'B2: claimWorkerLease(resume) must block archived workers');
  const sendBlocked = await callRaw('codex_worker_send', {
    conversationId: cid,
    planId: created.plan.id,
    workerName: 'flaky',
    message: 'Try bypass',
  });
  assert.equal(sendBlocked.isError, true, 'B2: codex_worker_send must reject archived workers');
  assert.match(
    String(sendBlocked.content?.[0]?.text || ''),
    /WORKER_ARCHIVED/,
    'B2: codex_worker_send error must cite WORKER_ARCHIVED',
  );

  // B7: Corrupt worker JSON in prior plan MUST NOT crash getConversationTeamInfo or next codex_plan_create
  fs.writeFileSync(path.join(store.workersDir, created.plan.id, 'corrupt-worker.json'), '{broken json', 'utf8');
  const nextPlan = await call('codex_plan_create', {
    conversationId: cid,
    cwd: repoDir,
    swarmTitle: 'Task 2 Resilient',
    goal: 'Survive corrupt worker file',
    approvalMode: 'auto',
    workers: [
      { name: 'fresh', role: 'coder', model: 'gpt-6.2-sol', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'workspace-write', task: 'Work' },
    ],
  });
  assert.equal(nextPlan.plan.cardMode, 'add_workers');
  assert.equal(nextPlan.plan.teamName, 'B127 Team');
  assert.equal(nextPlan.pluginEntryActive, undefined, 'codex_plan_create must not emit removed pluginEntryActive field');
});

// =========================================================================
// 10. B6 + C3: Hook ignores unapproved awaiting_approval & orders by createdAt; settled add_workers card keeps team title with no dead entry button
// =========================================================================
test('10. v2.8.0 B6+C3: PreToolUse ignores unapproved drafts & sorts by createdAt; settled add_workers card keeps team title with no dead entry button or idle polling', async (t) => {
  const dataDir = makeTempDir('cswarm-v280-b68-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new CodexSwarmStore(dataDir);
  const cid = 'conv-v280-b6';

  // B6a: Pure awaiting_approval draft must NOT lock conversation yet
  const draft = store.createPlan({
    conversationId: cid,
    swarmTitle: 'Unapproved Draft',
    goal: 'Pending',
    approvalMode: 'confirm',
    modelSelectionMode: 'global_fixed',
    workers: [{ name: 'w0', role: 'coder', model: 'gpt-6.2-sol', reasoningEffort: 'high', task: 'Wait' }],
  });
  assert.equal(
    evaluatePreToolUseGuard(
      { conversation_id: cid, tool_name: 'invoke_subagent', tool_input: { TypeName: 'investigator' } },
      { dataDir },
    ).decision,
    'allow',
    'B6: unapproved awaiting_approval draft must not be treated as an active team',
  );

  // B6b: Launch Task 1 & Task 2, then bump Task 1 updatedAt newer than Task 2 -> teamName MUST stay Task 1 & latestPlanId MUST stay Task 2!
  draft.status = 'launched';
  draft.teamName = 'Original Team One';
  draft.createdAt = '2026-12-08T01:00:00.000Z';
  store.savePlan(draft);

  const p2 = store.createPlan({
    conversationId: cid,
    swarmTitle: 'Task Two',
    goal: 'Second task',
    approvalMode: 'auto',
    modelSelectionMode: 'global_fixed',
    workers: [{ name: 'w2', role: 'coder', model: 'gpt-6.2-sol', reasoningEffort: 'high', task: 'Do 2' }],
  });
  p2.status = 'launched';
  p2.createdAt = '2026-12-08T02:00:00.000Z';
  store.savePlan(p2);

  // Touch Task 1 updatedAt later than Task 2 (simulating Task 1 archival)
  draft.updatedAt = '2026-12-08T05:00:00.000Z';
  fs.writeFileSync(store.planPath(draft.id), JSON.stringify(draft, null, 2));

  const deny = evaluatePreToolUseGuard(
    { conversation_id: cid, tool_name: 'invoke_subagent', tool_input: { TypeName: 'verifier' } },
    { dataDir },
  );
  assert.equal(deny.decision, 'deny');
  assert.ok(deny.reason.includes('Original Team One'), `B6: teamName must stay Original Team One, got: ${deny.reason}`);
  assert.ok(deny.reason.includes(`latest planId=${p2.id}`), `B6: latestPlanId must stay Task 2 (${p2.id}), got: ${deny.reason}`);

  // C3 UI: settled add_workers approval-card retains team info, omits dead #btn-open-plugin-entry, and runs zero idle polls
  let statusPolls = 0;
  const model = {
    slug: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    supportedReasoningLevels: [{ effort: 'high' }],
    defaultReasoningLevel: 'high',
  };
  const addLaunchedPlan = {
    id: 'plan-v280-c3',
    status: 'launched',
    approvalMode: 'confirm',
    cardMode: 'add_workers',
    teamName: '核心常驻团',
    taskNumber: 2,
    priorTeamWorkerCount: 2,
    swarmTitle: '增量核验',
    updatedAt: '2026-12-08T04:00:00.000Z',
    workers: [
      { name: 'w-add', role: 'verifier', model: model.slug, modelDisplayName: model.displayName, reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Verify' },
    ],
  };
  const card = await openApp({
    htmlPath: cardHtmlPath,
    locale: 'zh-CN',
    toolResult: { structuredContent: { plan: addLaunchedPlan } },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            activePlan: structuredClone(addLaunchedPlan),
            settings: { locale: 'zh-CN' },
            catalog: { allModels: [model], groups: [{ models: [model] }] },
          },
        };
      }
      if (name === 'app_get_plan_status') {
        statusPolls++;
        return {
          structuredContent: {
            id: addLaunchedPlan.id,
            status: addLaunchedPlan.status,
            updatedAt: addLaunchedPlan.updatedAt,
            locale: 'zh-CN',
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
  await card.frame.locator('.card-header').waitFor({ state: 'visible' });
  const cardHeaderTxt = await card.frame.locator('.card-header').innerText();
  assert.ok(cardHeaderTxt.includes('已加入团队'), `C3: settled add_workers card should retain team header, got: ${cardHeaderTxt}`);
  assert.ok(cardHeaderTxt.includes('核心常驻团'), `C3: settled add_workers card should show teamName, got: ${cardHeaderTxt}`);
  assert.equal(await card.frame.locator('#btn-open-plugin-entry').count(), 0, 'settled card must not render #btn-open-plugin-entry');

  // Even after visibilitychange refresh on a settled card, no idle status poll fires and no dead button appears
  await card.frame.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(await card.frame.locator('#btn-open-plugin-entry').count(), 0);
  assert.equal(statusPolls, 0, 'settled approval card must never poll app_get_plan_status');
});

// =========================================================================
// 11. B3 + B4 + B5 + B9 + C1: Active other-task worker has no archive btn, archived feed composer shows archived hint, archive-only toast counts archivedWorkers, current archived worker gets st-archived
// =========================================================================
test('11. v2.8.0 B3+B4+B5+B9+C1: UI handles active other-task worker, archived composer hint, archive-only toast, frozen avatar & task switcher copy', async (t) => {
  const planOld = {
    id: 'plan-old-1',
    teamId: 'team_ui',
    teamName: '统一研发团队',
    taskNumber: 1,
    swarmTitle: '任务一',
    goal: '历史任务一',
    status: 'launched',
    createdAt: '2026-12-08T01:00:00.000Z',
    updatedAt: '2026-12-08T01:10:00.000Z',
    workers: [
      { name: 'arch-w', role: 'coder', model: 'gpt-6.2-sol', modelDisplayName: 'GPT-6.2 Sol', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'workspace-write', task: 'Old work' },
    ],
  };
  const planNew = {
    id: 'plan-new-2',
    teamId: 'team_ui',
    teamName: '统一研发团队',
    taskNumber: 2,
    swarmTitle: '任务二',
    goal: '运行中任务二',
    status: 'launched',
    createdAt: '2026-12-08T02:00:00.000Z',
    updatedAt: '2026-12-08T02:10:00.000Z',
    workerCount: 1,
    completedCount: 0,
    runningCount: 1,
    workers: [
      { name: 'live-w', role: 'tester', model: 'gpt-6.2-sol', modelDisplayName: 'GPT-6.2 Sol', reasoningEffort: 'high', workspace: 'inherit', sandbox: 'read-only', task: 'Running now' },
    ],
  };

  const host = await openApp({
    htmlPath: appHtmlPath,
    locale: 'zh-CN',
    viewport: { width: 460, height: 860 },
    onTool: async (name) => {
      if (name === 'app_get_dashboard_state') {
        return {
          structuredContent: {
            boundConversationId: 'conv-ui-b3459',
            settings: { locale: 'zh-CN', autoReclaimEnabled: true, reclaimTtlHours: 168 },
            catalog: { groups: [], allModels: [] },
            activePlan: planOld,
            conversationPlans: [
              { ...planOld, workerCount: 1, completedCount: 1, runningCount: 0, turnNumber: 1 },
              { ...planNew, turnNumber: 2 },
            ],
            workerStates: [
              {
                workerName: 'arch-w',
                status: 'completed',
                threadId: '00000000-2800-4000-8000-000000000001',
                archivedAt: '2026-12-08T01:30:00.000Z',
                memoryState: 'archived',
                model: 'gpt-6.2-sol',
                reasoningEffort: 'high',
                lastMessage: 'Done earlier',
                turns: [{ id: 't1', prompt: 'Old work', response: 'Done earlier', events: [] }],
              },
            ],
            sessionTeam: {
              teamId: 'team_ui',
              teamName: '统一研发团队',
              currentPlanId: planOld.id,
              currentTaskNumber: 1,
              totalTasks: 2,
              historicalWorkers: [
                {
                  planId: planNew.id,
                  taskNumber: 2,
                  taskTitle: '任务二',
                  workerName: 'live-w',
                  role: 'tester',
                  model: 'gpt-6.2-sol',
                  modelDisplayName: 'GPT-6.2 Sol',
                  reasoningEffort: 'high',
                  status: 'running',
                  active: true,
                  isNewerThanCurrent: true,
                  archived: false,
                  summary: 'Running tests…',
                  changedFiles: [],
                },
              ],
              archivedWorkersCount: 0,
              idleHistoricalWorkersCount: 0,
              activeOtherWorkersCount: 1,
            },
            reclaimStats: {
              reclaimableSessions: 0,
              reclaimableWorktrees: 0,
              archivedWorkers: 1,
              idleArchivableWorkers: 2,
              dirtyWorktrees: 0,
              reclaimablePlans: 0,
            },
          },
        };
      }
      if (name === 'codex_reclaim_resources') {
        return {
          structuredContent: {
            summary: {
              archiveOnly: true,
              archivedWorkers: 2,
              reclaimedSessions: 0,
              reclaimedWorktrees: 0,
              reclaimedPlans: 0,
              skippedDirtyWorktrees: 0,
              skippedRunning: 0,
            },
          },
        };
      }
      return { structuredContent: {} };
    },
  });
  t.after(async () => {
    await host.close();
    assert.deepEqual(host.errors, []);
  });

  const { frame } = host;
  // C1: task switcher uses 任务 · 共 2 轮
  await frame.locator('#lbl-conv-plan-picker', { hasText: '任务 · 共 2 轮' }).waitFor({ state: 'visible' });

  // B9: archived current-task worker gets st-archived avatar in Overview threads & team grid AND Members tab
  assert.ok((await frame.locator('#overview-threads .av-shell.st-archived').count()) >= 1, 'B9: Overview threads must apply st-archived');
  assert.ok((await frame.locator('#overview-team .av-shell.st-archived').count()) >= 1, 'B9: Overview team grid must apply st-archived');

  // B3: Other-task active worker shows 其他任务, 运行中 badge, and ZERO Archive button!
  await frame.locator('#btn-toggle-overview-history', { hasText: '其他任务与已归档子代理' }).waitFor({ state: 'visible' });
  await frame.locator('#btn-toggle-overview-history').click();
  await frame.locator('#overview-history-acc [data-active="true"]', { hasText: '正在运行' }).waitFor({ state: 'visible' });
  assert.equal(
    await frame.locator('#overview-history-acc button[data-archive-worker="live-w"]').count(),
    0,
    'B3: running worker in another task must NEVER display an Archive button',
  );

  // B9 in Members tab
  await frame.locator('button[data-subview="workers"]').click();
  assert.ok((await frame.locator('#pane-members .member-card .av-shell.st-archived').count()) >= 1, 'B9: Members card must apply st-archived');

  // B4: Archived worker in Live Feed composer is disabled AND shows archived hint (not "Enter 发送")
  await frame.locator('[data-toggle-member="arch-w"]').click();
  await frame.locator('button[data-open-win="arch-w"]').click();
  const textarea = frame.locator('#native-composer-input');
  await textarea.waitFor({ state: 'visible' });
  assert.equal(await textarea.isDisabled(), true);
  const ph = await textarea.getAttribute('placeholder');
  assert.ok(ph && ph.includes('已冻结归档'), `B4: archived composer placeholder must mention 已冻结归档, got: ${ph}`);
  const hint = await frame.locator('#composer-hint').innerText();
  assert.ok(hint.includes('已冻结归档'), `B4: archived composer hint must mention 已冻结归档, got: ${hint}`);

  // B5: Settings safe archive returning archivedWorkers: 2 (sessions=0, worktrees=0, plans=0) MUST show archive success toast (not "nothing to archive" or "未删 0 条")!
  await frame.locator('#btn-open-settings').click();
  await frame.locator('#btn-toggle-reclaim').click();
  await frame.locator('#rc-btn-safe').click();
  await frame.locator('#rc-do-safe').click();
  await frame.getByRole('status').filter({ hasText: '已冻结 2 个子代理' }).waitFor({ state: 'visible', timeout: 4000 });
});

// =========================================================================
// 12. P2 TTL-No-Extension on Step B2 Archive Write + fullText textTruncated Flag
// =========================================================================
test('12. v2.8.0 buildArchivedWorkerStatePatch sets textTruncated and Step B2 archive write never extends expired plan TTL', async (t) => {
  const dataDir = makeTempDir('cswarm-v280-ttl-trunc-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  // 1) buildArchivedWorkerStatePatch marks BOTH outputTruncated & textTruncated on >240 char compaction
  const nowIso = '2026-12-08T12:00:00.000Z';
  const legacyUpdatedIso = '2026-12-01T00:00:00.000Z';
  const patch = buildArchivedWorkerStatePatch(
    {
      status: 'completed',
      updatedAt: legacyUpdatedIso,
      recentEvents: [
        { kind: 'cmd', output: 'O'.repeat(400), fullText: 'F'.repeat(400) },
        { kind: 'msg', fullText: 'short text' },
      ],
    },
    nowIso,
  );
  assert.equal(patch.recentEvents[0].outputTruncated, true);
  assert.equal(patch.recentEvents[0].textTruncated, true, 'compacting fullText > 240 chars must set textTruncated: true');
  assert.equal(patch.recentEvents[1].textTruncated, undefined, 'short fullText must not set textTruncated');
  assert.equal(patch.finishedAt, legacyUpdatedIso, 'legacy worker missing finishedAt must preserve prior updatedAt');

  // 2) Manual prune (archiveOnly: false, forceAllFinished: false) on an expired unarchived plan
  //    MUST delete the plan in the SAME sweep (Step B2 updatedAt refresh must NOT extend TTL!)
  const store = new CodexSwarmStore(dataDir);
  store.updateSettings({ reclaimTtlHours: 24 });
  const clockMs = Date.parse('2026-12-08T12:00:00.000Z');
  const oldIso = '2026-12-01T00:00:00.000Z';

  const makeExpiredPlan = (cid, wName, withFinishedAt) => {
    const plan = store.createPlan({
      conversationId: cid,
      swarmTitle: `Expired ${wName}`,
      goal: 'Expired past TTL',
      cwd: dataDir,
      approvalMode: 'auto',
      modelSelectionMode: 'global_fixed',
      workers: [{ name: wName, role: 'auditor', model: 'gpt-6.2-sol', reasoningEffort: 'high', workspace: 'inherit', task: 'Audit' }],
    });
    const pJson = JSON.parse(fs.readFileSync(store.planPath(plan.id), 'utf8'));
    pJson.status = 'launched';
    pJson.createdAt = oldIso;
    pJson.updatedAt = oldIso;
    pJson.approvedAt = oldIso;
    pJson.launchedAt = oldIso;
    fs.writeFileSync(store.planPath(plan.id), JSON.stringify(pJson, null, 2));

    const ws = store.upsertWorkerState(plan.id, wName, {
      status: 'completed',
      threadId: crypto.randomUUID(),
      ...(withFinishedAt ? { finishedAt: oldIso } : {}),
    });
    const wsPath = store.workerStatePath(plan.id, wName);
    const wsJson = JSON.parse(fs.readFileSync(wsPath, 'utf8'));
    wsJson.createdAt = oldIso;
    wsJson.updatedAt = oldIso;
    wsJson.finishedAt = withFinishedAt ? oldIso : null;
    fs.writeFileSync(wsPath, JSON.stringify(wsJson, null, 2));
    return { plan, ws };
  };

  const { plan: planWithFinished } = makeExpiredPlan('conv-ttl-1', 'w-fin', true);
  const { plan: planLegacyNoFinished } = makeExpiredPlan('conv-ttl-2', 'w-legacy', false);

  const reclaimer = new CodexResourceReclaimer({
    store,
    deleteSessionFn: () => ({ ok: true, deleted: true }),
    nowFn: () => clockMs,
  });

  const res = await reclaimer.reclaim({
    mode: 'manual',
    forceAllFinished: false,
    archiveOnly: false,
  });
  assert.equal(res.summary.skippedNotExpired, 0, 'Step B2 archive write must not mark expired plans as not-expired');
  assert.equal(res.summary.reclaimedPlans, 2, 'Both expired unarchived plans must be deleted on the first sweep');
  assert.equal(store.getPlan(planWithFinished.id), null);
  assert.equal(store.getPlan(planLegacyNoFinished.id), null);
});
