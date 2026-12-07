import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const tests = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(process.env.SWARM_E2E_ROOT || path.join(tests, '..'));
const { prepareWorkerWorkspace } = await import(pathToFileURL(path.join(root, 'src/codex-runner.mjs')));
const { CodexSwarmStore } = await import(pathToFileURL(path.join(root, 'src/store.mjs')));

export const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
  encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

export function setupWorktrees(t, names) {
  const temp = fs.mkdtempSync(path.join(tests, '.wt-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(tests));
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
  const prepare = (worker, targetPlan = plan) => prepareWorkerWorkspace({
    plan: targetPlan, worker, worktreesDir: store.worktreesDir,
  });
  const spaces = Object.fromEntries(workers.map(worker => [worker.name, prepare(worker)]));
  const state = (name, patch) => store.upsertWorkerState(plan.id, name, {
    ...spaces[name], status: 'completed', ...patch,
  });
  return { temp, repo, cwd, store, workers, plan, prepare, spaces, state };
}
