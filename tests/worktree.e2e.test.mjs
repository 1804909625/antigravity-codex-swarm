import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isolateGitEnvironment } from './helpers/git-environment.mjs';

isolateGitEnvironment();
const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.SWARM_E2E_ROOT || path.dirname(testDir);
const load = name => import(pathToFileURL(path.join(root, 'src', name + '.mjs')).href);
const { prepareWorkerWorkspace } = await load('codex-runner');
const { CodexResourceReclaimer, inspectWorktreeState } = await load('reclaimer');
const { CodexSwarmStore } = await load('store');
const sessionId = '00000000-0000-4000-8000-000000000001';
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
  encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

// Real commits and worktrees, but never touch a user's repo, session or global Git config.
function setup(t, names) {
  const temp = fs.mkdtempSync(path.join(testDir, '.wt-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(testDir));
    assert.match(path.basename(temp), /^\.wt-[a-zA-Z0-9]+$/);
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });
  const repo = path.join(temp, 'repo');
  const cwd = path.join(repo, 'app');
  fs.mkdirSync(cwd, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'E2E');
  git(repo, 'config', 'user.email', 'e2e@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', path.join(temp, 'no-hooks'));
  fs.writeFileSync(path.join(cwd, 'seed'), 'seed\n');
  git(repo, 'add', 'app/seed');
  git(repo, 'commit', '-qm', 'seed');

  const store = new CodexSwarmStore(path.join(temp, 'data'));
  const workers = names.map(([name, workspace]) => ({ name, workspace }));
  const plan = store.createPlan({ workers, cwd, conversationId: 'test', approvalMode: 'auto' });
  store.markPlanLaunched(plan.id);
  const prepare = worker => prepareWorkerWorkspace({ plan, worker, worktreesDir: store.worktreesDir });
  const spaces = Object.fromEntries(workers.map(worker => [worker.name, prepare(worker)]));
  const state = (name, patch) => store.upsertWorkerState(plan.id, name, {
    ...spaces[name], status: 'completed', ...patch,
  });
  return { temp, repo, cwd, store, workers, plan, prepare, spaces, state };
}

test('Git isolation ignores inherited repo, index, system and global config overrides', t => {
  const { repo, temp } = setup(t, []);
  const decoy = path.join(temp, 'decoy');
  fs.mkdirSync(decoy);
  git(decoy, 'init', '-q');
  const fakeIndex = path.join(decoy, 'fake-index');
  const fakeConfig = path.join(decoy, 'fake-config');
  fs.writeFileSync(fakeIndex, 'untouched index');
  fs.writeFileSync(fakeConfig, '[fixture]\n  marker = ambient\n');
  const helper = new URL('./helpers/git-environment.mjs', import.meta.url).href;
  const code = [
    'import { execFileSync } from "node:child_process";',
    'import { isolateGitEnvironment } from ' + JSON.stringify(helper) + ';',
    'isolateGitEnvironment();',
    "const git = args => execFileSync('git', args, {encoding:'utf8', windowsHide:true}).trim();",
    "console.log(JSON.stringify([git(['rev-parse','--absolute-git-dir']),git(['rev-parse','--git-path','index']),git(['config','--list'])]));",
  ].join('\n');
  const env = { ...process.env, GIT_DIR: path.join(decoy, '.git'), GIT_WORK_TREE: decoy,
    GIT_INDEX_FILE: fakeIndex, GIT_CONFIG_SYSTEM: fakeConfig, GIT_CONFIG_GLOBAL: fakeConfig,
    GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'fixture.marker', GIT_CONFIG_VALUE_0: 'ambient' };
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: repo, env, encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  const [gitDir, index, config] = JSON.parse(result);
  assert.equal(fs.realpathSync.native(gitDir), fs.realpathSync.native(path.join(repo, '.git')));
  assert.equal(path.resolve(repo, index), path.join(repo, '.git', 'index'));
  assert.doesNotMatch(config, /fixture\.marker=/);
  assert.equal(fs.readFileSync(fakeIndex, 'utf8'), 'untouched index');
});

test('share and branch isolate worker edits; inherit uses the nested plan cwd', t => {
  const { spaces, cwd, workers, prepare } = setup(t, [
    ['alice', 'share'], ['bob', 'branch'], ['reader', 'inherit'],
  ]);
  assert.notEqual(spaces.alice.branch, spaces.bob.branch);
  assert.notEqual(spaces.alice.worktreePath, spaces.bob.worktreePath);
  for (const ws of [spaces.alice, spaces.bob]) {
    assert.match(ws.branch, /^codex-swarm\//);
    assert.equal(git(ws.workingDirectory, 'branch', '--show-current'), ws.branch);
    assert.equal(ws.workingDirectory, path.join(ws.worktreePath, 'app'));
  }
  assert.equal(spaces.reader.worktreePath, null);
  assert.equal(spaces.reader.workingDirectory, cwd);
  fs.writeFileSync(path.join(spaces.alice.workingDirectory, 'seed'), 'alice only\n');
  for (const dir of [cwd, spaces.bob.workingDirectory]) {
    assert.equal(fs.readFileSync(path.join(dir, 'seed'), 'utf8').trim(), 'seed');
  }
  const reused = prepare(workers[0]);
  assert.equal(reused.worktreePath, spaces.alice.worktreePath);
  assert.equal(fs.readFileSync(path.join(reused.workingDirectory, 'seed'), 'utf8').trim(), 'alice only');
});

test('nested plan cwd through a directory alias remains nested inside the worker worktree', t => {
  const { temp, repo, store, plan } = setup(t, []);
  const alias = path.join(temp, 'repo-alias');
  fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const ws = prepareWorkerWorkspace({
      plan: { ...plan, cwd: path.join(alias, 'app') },
      worker: { name: 'alias-author', workspace: 'branch' },
      worktreesDir: store.worktreesDir,
    });
    assert.ok(ws.worktreePath, 'must create a worktree, not fall back to cwd');
    const expected = path.join(ws.worktreePath, 'app');
    assert.equal(fs.realpathSync(ws.workingDirectory), fs.realpathSync(expected),
      'the real nested project must be preserved, regardless of the plan directory spelling');
  } finally {
    // Only unlink this test's alias; never recurse through it.
    fs.unlinkSync(alias);
  }
});

test('reclaim protects dirty, unmerged and active work; replay after restart deletes nothing twice', async t => {
  const { spaces, state, repo, temp, store, plan } = setup(t, [
    ['clean', 'branch'], ['dirty', 'branch'], ['ahead', 'branch'], ['live', 'branch'],
  ]);
  state('clean', {});
  state('dirty', { threadId: sessionId });
  state('ahead', {});
  state('live', { status: 'running' });
  fs.writeFileSync(path.join(spaces.dirty.workingDirectory, 'notes'), 'keep this\n');
  git(spaces.ahead.worktreePath, 'commit', '--allow-empty', '-qm', 'unmerged');
  const deleted = [];
  const createReclaimer = ledger => new CodexResourceReclaimer({
    store: ledger,
    deleteSessionFn: uuid => { deleted.push(uuid); return { ok: true }; },
  });
  const opts = { mode: 'manual', planId: plan.id, forceAllFinished: true };
  const reclaimer = createReclaimer(store);
  const stats = reclaimer.getReclaimStats();
  assert.equal(stats.dirtyWorktrees, 2);
  assert.equal(stats.reclaimableWorktrees, 1);
  const { summary: first } = await reclaimer.reclaim(opts);
  assert.equal(first.reclaimedWorktrees, 1);
  assert.equal(first.skippedDirtyWorktrees, 2);
  assert.equal(first.skippedRunning, 1);
  assert.equal(first.reclaimedSessions, 1);
  assert.deepEqual(first.errors, []);
  assert.equal(fs.existsSync(spaces.clean.worktreePath), false);
  assert.equal(git(repo, 'branch', '--list', spaces.clean.branch), '');
  assert.equal(fs.readFileSync(path.join(spaces.dirty.workingDirectory, 'notes'), 'utf8'), 'keep this\n');
  assert.equal(git(spaces.ahead.worktreePath, 'log', '-1', '--format=%s'), 'unmerged');
  assert.ok(fs.existsSync(spaces.live.worktreePath));
  const reopened = new CodexSwarmStore(path.join(temp, 'data'));
  const second = await createReclaimer(reopened).reclaim(opts);
  assert.equal(second.summary.reclaimedSessions, 0);
  assert.equal(second.summary.reclaimedWorktrees, 0);
  assert.deepEqual(deleted, [sessionId]);
  assert.ok(reopened.getWorkerState(plan.id, 'dirty').sessionReclaimedAt);

  const forced = await reclaimer.reclaim({ ...opts, forceDirtyWorktrees: true });
  assert.equal(forced.summary.reclaimedWorktrees, 2);
  assert.equal(forced.summary.skippedRunning, 1);
  assert.ok(fs.existsSync(spaces.live.worktreePath));
  state('live', { status: 'completed' });
  const pinned = await reclaimer.reclaim({ ...opts, protectedPlanIds: [plan.id] });
  assert.equal(pinned.summary.reclaimedWorktrees, 1);
  assert.equal(pinned.summary.reclaimedPlans, 0);
  assert.ok(store.getPlan(plan.id));
  assert.equal((await reclaimer.reclaim(opts)).summary.reclaimedPlans, 1);
  assert.equal((await reclaimer.reclaim(opts)).summary.reclaimedPlans, 0);
  assert.deepEqual(store.getConversationIndex(), {});
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
});

test('periodic reclaim respects disabled setting, TTL and dirty protection', async t => {
  const { spaces, state, store, plan } = setup(t, [['author', 'branch']]);
  let now = Date.now();
  state('author', { finishedAt: new Date(now).toISOString() });
  store.updateSettings({ autoReclaimEnabled: false, reclaimTtlHours: 1, reclaimSkipDirtyWorktrees: true });
  const reclaimer = new CodexResourceReclaimer({ store, nowFn: () => now });
  const pass = () => reclaimer.reclaim({ mode: 'periodic', planId: plan.id });
  assert.equal((await pass()).reason, 'auto_reclaim_disabled');
  store.updateSettings({ autoReclaimEnabled: true });
  assert.equal((await pass()).summary.skippedNotExpired, 1);
  now += 3_600_001;
  fs.writeFileSync(path.join(spaces.author.workingDirectory, 'seed'), 'not committed\n');
  assert.equal((await pass()).summary.skippedDirtyWorktrees, 1);
  git(spaces.author.worktreePath, 'restore', 'app/seed');
  assert.equal((await pass()).summary.reclaimedWorktrees, 1);
  assert.ok(store.getPlan(plan.id), 'history has a separate minimum 24h retention');
});

test('unmerged commit at the actual worker HEAD is protected even on a detached checkout', t => {
  const { spaces } = setup(t, [['author', 'branch']]);
  const ws = spaces.author;
  git(ws.worktreePath, 'switch', '--detach', '--quiet', 'HEAD');
  git(ws.worktreePath, 'commit', '--allow-empty', '-qm', 'detached worker change');
  assert.equal(git(ws.worktreePath, 'status', '--porcelain'), '');
  assert.equal(git(ws.worktreePath, 'rev-list', '--count', ws.branch + '..HEAD'), '1');
  assert.equal(inspectWorktreeState(ws.worktreePath, ws).dirty, true,
    'a clean index is not enough: deleting this worktree abandons its detached HEAD');
});
