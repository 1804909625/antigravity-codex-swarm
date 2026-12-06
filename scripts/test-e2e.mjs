// Build and test the current sources without modifying the checked-in UI bundles.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

import { isolateGitEnvironment } from '../tests/helpers/git-environment.mjs';

isolateGitEnvironment();
const root = fileURLToPath(new URL('../', import.meta.url));
const tests = path.join(root, 'tests');
const deps = path.resolve(process.env.SWARM_E2E_NODE_MODULES || path.join(root, 'node_modules'));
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
function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
let buildDrive;
try {
  for (const name of ['src', 'ui-src', 'hooks', 'mcp_config.json', 'scripts/build-ui.mjs', 'package.json', 'package-lock.json']) {
    const dest = path.join(scratch, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(root, name), dest, { recursive: true });
  }
  fs.symlinkSync(deps, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const env = {
    ...process.env,
    SWARM_E2E_ROOT: scratch,
    SWARM_E2E_UI_DIR: process.env.SWARM_E2E_UI_DIR || path.join(scratch, 'ui'),
    npm_config_cache: path.join(scratch, '.npm-cache'),
    npm_config_update_notifier: 'false',
  };
  const win = process.platform === 'win32';
  // Optional on restricted Windows profiles: esbuild needs an enumerable root.
  // Expose just the disposable build directory; don't change how Git sees test paths.
  let buildDir = scratch;
  if (win && process.env.SWARM_E2E_SHORT_PATH === '1') {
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
  process.exitCode = run(win ? 'cmd.exe' : 'npm', win ? ['/d', '/c', 'npm.cmd run build:ui'] : ['run', 'build:ui'], buildDir, env)
    || run(process.execPath, ['--test', ...files], root, env);
} finally {
  if (buildDrive) execFileSync('subst.exe', [buildDrive, '/d'], { windowsHide: true });
  // Unlink the dependency mount before removing *only* the mkdtemp directory.
  if (fs.lstatSync(linked, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(linked);
  if (path.dirname(scratch) !== tests) throw new Error('Unexpected scratch path');
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
