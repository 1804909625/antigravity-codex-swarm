// Test a disposable source build or the explicitly selected prebuilt UI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

import { isolateGitEnvironment } from '../tests/helpers/git-environment.mjs';

isolateGitEnvironment();
const root = fileURLToPath(new URL('../', import.meta.url));
const tests = path.join(root, 'tests');
const deps = path.resolve(process.env.SWARM_E2E_NODE_MODULES || path.join(root, 'node_modules'));
const prebuiltUi = process.env.SWARM_E2E_UI_DIR ? path.resolve(process.env.SWARM_E2E_UI_DIR) : null;
const lock = fs.readFileSync(path.join(root, 'package-lock.json'));
if (!fs.existsSync(deps) || !lock.equals(fs.readFileSync(path.resolve(deps, '../package-lock.json')))) {
  throw new Error('Run npm ci (including dev dependencies), or set SWARM_E2E_NODE_MODULES to an installation from the same lockfile.');
}
const selected = process.argv.slice(2);
const files = selected.length ? selected.map(p => path.resolve(p))
  : fs.readdirSync(tests).filter(n => n.endsWith('.test.mjs')).sort().map(n => path.join(tests, n));
if (!files.length) throw new Error('No test files found');

const scratch = fs.mkdtempSync(path.join(tests, '.build-'));
const linked = path.join(scratch, 'node_modules');
const scratchUi = path.join(scratch, 'ui');
const win = process.platform === 'win32';
const useShortBuildPath = win && !prebuiltUi && process.env.SWARM_E2E_SHORT_PATH === '1';
function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
let buildDrive;
try {
  for (const name of ['src', 'ui-src', 'hooks', 'sidecars', 'mcp_config.json', 'scripts/build-ui.mjs', 'package.json', 'package-lock.json']) {
    const dest = path.join(scratch, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(root, name), dest, { recursive: true });
  }
  if (useShortBuildPath) {
    // esbuild resolves junctions and then enumerates their real parent directories.
    fs.cpSync(deps, linked, { recursive: true });
  } else {
    fs.symlinkSync(deps, linked, win ? 'junction' : 'dir');
  }
  const env = {
    ...process.env,
    SWARM_E2E_ROOT: scratch,
    SWARM_E2E_UI_DIR: prebuiltUi || scratchUi,
    npm_config_cache: path.join(scratch, '.npm-cache'),
    npm_config_update_notifier: 'false',
  };
  let buildDir = scratch;
  if (useShortBuildPath) {
    // Expose only the disposable build directory to esbuild.
    for (const letter of 'ZYXWVUTSRQPONMLKJIH') {
      const drive = letter + ':';
      if (!fs.existsSync(drive + '/') &&
          spawnSync('subst.exe', [drive, scratch], { windowsHide: true }).status === 0) {
        buildDrive = drive;
        buildDir = drive + '/';
        break;
      }
    }
    if (!buildDrive) throw new Error('Could not assign a temporary drive to the build directory');
  }
  let buildExit = 0;
  if (prebuiltUi) {
    // The MCP resource and Sidecar bridge also read bundles from the scratch plugin root.
    fs.mkdirSync(scratchUi);
    for (const name of ['app.html', 'approval-card.html']) {
      fs.copyFileSync(path.join(prebuiltUi, name), path.join(scratchUi, name));
    }
  } else {
    buildExit = run(win ? 'cmd.exe' : 'npm', win ? ['/d', '/c', 'npm.cmd run build:ui'] : ['run', 'build:ui'], buildDir, env);
  }
  process.exitCode = buildExit || run(process.execPath, ['--test', ...files], root, env);
} finally {
  if (buildDrive) execFileSync('subst.exe', [buildDrive, '/d'], { windowsHide: true });
  // Unlink the dependency mount before removing *only* the mkdtemp directory.
  if (fs.lstatSync(linked, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(linked);
  if (path.dirname(scratch) !== tests) throw new Error('Unexpected scratch path');
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
