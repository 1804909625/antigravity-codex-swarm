import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isolateGitEnvironment } from './helpers/git-environment.mjs';
import { git, setupWorktrees as setup } from './helpers/worktree-fixture.mjs';

isolateGitEnvironment();
const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.SWARM_E2E_ROOT || path.dirname(testDir);
const load = name => import(pathToFileURL(path.join(root, 'src', name + '.mjs')).href);
const { buildInitialWorkerPrompt, cleanupWorkerWorktree, prepareWorkerWorkspace } = await load('codex-runner');
const { CodexResourceReclaimer, inspectWorktreeState } = await load('reclaimer');
const { CodexSwarmStore } = await load('store');
const sessionId = '00000000-0000-4000-8000-000000000001';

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
  const { spaces, cwd, workers, prepare, plan } = setup(t, [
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
  assert.match(buildInitialWorkerPrompt(plan, workers[0], spaces.alice),
    /Isolated Git Worktree Branch:.*\n- Worktree Safety: .*NTFS junctions or symlinks/);
  assert.doesNotMatch(buildInitialWorkerPrompt(plan, workers[2], spaces.reader), /Worktree Safety:/);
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

function setupJunctionFixture(t, { addWorktree = true } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-junction-'));
  const links = [];
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(temp), /^swarm-junction-[a-zA-Z0-9]+$/);
    // A refused cleanup can leave live or dangling links. Remove only their shells first.
    for (const link of links) {
      if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
    }
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });
  const repoRoot = path.join(temp, 'repo');
  const worktreesRoot = path.join(temp, 'worktrees');
  const worktreePath = path.join(worktreesRoot, 'worker');
  const branch = 'codex-swarm/junction-test';
  const target = path.join(temp, 'external_target');
  fs.mkdirSync(repoRoot);
  fs.mkdirSync(target);
  git(repoRoot, 'init', '-q');
  fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'node_modules\n');
  git(repoRoot, 'add', '.gitignore');
  git(repoRoot, '-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', 'commit', '-qm', 'seed');
  git(repoRoot, 'branch', branch);
  if (addWorktree) git(repoRoot, 'worktree', 'add', '-q', worktreePath, branch);
  const linkDir = (link, dest = target) => {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(dest, link, process.platform === 'win32' ? 'junction' : 'dir');
    links.push(link);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  };
  return { options: { repoRoot, worktreesRoot, worktreePath, branch }, target, linkDir };
}

test('cleanup preserves external files behind root and nested node_modules junctions', async t => {
  for (const force of [true, false]) {
    await t.test(`force=${force}`, t => {
      const { options, target, linkDir } = setupJunctionFixture(t);
      const sentinel = path.join(target, 'sentinel.txt');
      const subpkg = path.join(target, 'subpkg');
      const deep = path.join(subpkg, 'deep.txt');
      fs.mkdirSync(subpkg);
      fs.writeFileSync(sentinel, 'keep root\n');
      fs.writeFileSync(deep, 'keep package\n');
      linkDir(path.join(options.worktreePath, 'node_modules'));
      linkDir(path.join(options.worktreePath, 'sub', 'node_modules', 'pkg'), subpkg);
      assert.equal(git(options.worktreePath, 'status', '--porcelain'), '');

      const result = cleanupWorkerWorktree({ ...options, force });
      assert.deepEqual(
        [sentinel, deep].map(file => fs.existsSync(file) && fs.readFileSync(file, 'utf8')),
        ['keep root\n', 'keep package\n'],
      );
      assert.deepEqual(result.errors, []);
      assert.equal(result.worktreeRemoved, true);
      assert.equal(result.branchDeleted, true);
      assert.equal(fs.lstatSync(options.worktreePath, { throwIfNoEntry: false }), undefined);
    });
  }
});

test('cleanup removes dangling junction shells inside a worktree and at its root', async t => {
  for (const atRoot of [false, true]) {
    await t.test(atRoot ? 'worktree root' : 'internal junction', t => {
      const { options, target, linkDir } = setupJunctionFixture(t, { addWorktree: !atRoot });
      const link = atRoot ? options.worktreePath : path.join(options.worktreePath, 'node_modules');
      linkDir(link);
      fs.rmdirSync(target);
      assert.equal(fs.existsSync(link), false);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);

      const calls = [];
      const result = cleanupWorkerWorktree({
        ...options,
        _runGit(args, cwd) {
          calls.push(args);
          assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
          return { status: 0, stdout: git(cwd, ...args) };
        },
      });
      assert.deepEqual(result.errors, []);
      assert.equal(result.worktreeRemoved, true);
      assert.equal(result.branchDeleted, true);
      assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
      assert.equal(fs.lstatSync(options.worktreePath, { throwIfNoEntry: false }), undefined);
      if (atRoot) assert.deepEqual(calls, [['worktree', 'prune'], ['branch', '-d', options.branch]]);
    });
  }
});

test('cleanup fails closed before Git on link, scan or realpath safety failures', async t => {
  const detach = process.platform === 'win32' ? 'rmdirSync' : 'unlinkSync';
  for (const [operation, code] of [
    [detach, 'EBUSY'], [detach, 'EPERM'],
    ['readdirSync', 'EACCES'], ['lstatSync', 'EACCES'], ['realpathSync', 'EACCES'],
    ['lstatSync', 'escape'],
  ]) {
    await t.test(`${operation} ${code}`, t => {
      const { options, target, linkDir } = setupJunctionFixture(t);
      const sentinel = path.join(target, 'sentinel.txt');
      fs.writeFileSync(sentinel, 'untouched\n');
      const sub = path.join(options.worktreePath, 'sub');
      const link = path.join(sub, 'node_modules');
      linkDir(link);
      const faultPath = operation === detach || code === 'escape' ? link : sub;
      const calls = [];
      const result = cleanupWorkerWorktree({
        ...options, force: true,
        _fsOps: {
          ...fs,
          [operation](file, ...args) {
            if (file !== faultPath) return fs[operation](file, ...args);
            // Emulate an unrecognized directory reparse point, keeping its real external path.
            if (code === 'escape') return fs.statSync(file);
            throw Object.assign(new Error(`${code}: ${file}`), { code });
          },
        },
        _runGit(args) { calls.push(args); return { status: 0 }; },
      });
      assert.equal(result.worktreeRemoved, false);
      assert.equal(result.branchDeleted, false);
      assert.ok(result.errors.length > 0);
      assert.match(result.errors[0], code === 'escape' ? /directory escapes worktree root/ : new RegExp(code));
      assert.deepEqual(calls, [], 'must not remove, prune or delete the branch after a failed check');
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched\n');
    });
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
  const afterSafe = reclaimer.getReclaimStats();
  assert.equal(afterSafe.dirtyWorktrees, 2);
  assert.equal(afterSafe.reclaimableWorktrees, 0);
  const reopened = new CodexSwarmStore(path.join(temp, 'data'));
  const second = await createReclaimer(reopened).reclaim(opts);
  assert.equal(second.summary.reclaimedSessions, 0);
  assert.equal(second.summary.reclaimedWorktrees, 0);
  assert.deepEqual(deleted, [sessionId]);
  assert.ok(reopened.getWorkerState(plan.id, 'dirty').sessionReclaimedAt);

  const forced = await reclaimer.reclaim({ ...opts, forceDirtyWorktrees: true });
  assert.equal(forced.summary.reclaimedWorktrees, 2);
  assert.equal(forced.summary.skippedRunning, 1);
  assert.equal(reclaimer.getReclaimStats().dirtyWorktrees, 0);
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
