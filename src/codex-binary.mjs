import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CACHE_TTL_MS = 60_000;
const cache = new Map();
const PACKAGES_KEY = String.raw`HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`;
const JS_ENTRY = /\.[mc]?js$/i;
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9a-z-]+(?:\.[0-9a-z-]+)*))?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i;

export function clearCodexBinaryCache() {
  cache.clear();
}

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER.exec(value.trim());
  if (!match) return null;
  const prerelease = match[4]?.split('.') || [];
  if (prerelease.some(part => /^0\d+$/.test(part))) return null;
  return { core: match.slice(1, 4).map(BigInt), prerelease };
}

export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  const x = left.prerelease;
  const y = right.prerelease;
  if (!x.length || !y.length) return Number(!x.length) - Number(!y.length);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const nx = /^\d+$/.test(x[i]);
    const ny = /^\d+$/.test(y[i]);
    if (nx !== ny) return nx ? -1 : 1;
    if (nx) return BigInt(x[i]) < BigInt(y[i]) ? -1 : 1;
    return x[i] < y[i] ? -1 : 1;
  }
  return Math.sign(x.length - y.length);
}

export function parseCodexVersionOutput(stdout) {
  const version = String(stdout ?? '').split(/\s+/).find(token => parseSemver(token));
  return version?.replace(/^v/i, '') || null;
}

export function parseWindowsAppModelPackagesOutput(regOutput) {
  const keys = String(regOutput ?? '').split(/\r?\n/).map(line => line.trim());
  return [...new Set(keys.filter(key =>
    /^(?:HKEY_CURRENT_USER|HKCU)\\(?:.*\\)?OpenAI\.Codex_[^\\\s]+$/i.test(key)
  ))];
}

function pathKey(env, platform) {
  if (platform !== 'win32') return 'PATH';
  const keys = Object.keys(env).filter(key => key.toLowerCase() === 'path');
  return keys.includes('Path') ? 'Path' : keys.at(-1) || 'PATH';
}

export function buildEnvWithPathDirs(baseEnv, pathDirs = [], platform = process.platform) {
  const env = { ...baseEnv };
  const key = pathKey(env, platform);
  const windows = platform === 'win32';
  if (windows) {
    for (const name of Object.keys(env)) {
      if (name !== key && name.toLowerCase() === 'path') delete env[name];
    }
  }
  if (pathDirs.length) {
    const delimiter = windows ? ';' : ':';
    const dirs = new Map();
    for (const dir of [...pathDirs, ...(env[key] || '').split(delimiter)]) {
      const id = windows ? dir.toLowerCase() : dir;
      if (dir && !dirs.has(id)) dirs.set(id, dir);
    }
    env[key] = [...dirs.values()].join(delimiter);
  }
  return env;
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function resolveCodexPathOverride(env = process.env, exists = isFile) {
  const raw = String(env?.CODEX_PATH_OVERRIDE || '').trim();
  return raw && !JS_ENTRY.test(raw) && exists(raw) ? raw : undefined;
}

function windowsDesktop(exec, exists, inspect) {
  const query = (file, args) => {
    try {
      return String(exec(file, args, {
        encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      }));
    } catch {
      return '';
    }
  };
  let best = null;
  let bestPackage = '';
  const consider = (root, key = root) => {
    if (!root) return;
    const exe = path.win32.join(root, 'app', 'resources', 'codex.exe');
    if (!exists(exe)) return;
    const info = inspect(exe, 'codex_desktop');
    if (!info.runnable) return;
    // Prefer a known CLI version. Store package numbers only break ties.
    const packageVersion = path.win32.basename(key).split('_')[1] || '';
    if (best) {
      const order = info.version && best.version
        ? compareSemver(info.version, best.version)
        : Number(info.version !== null) - Number(best.version !== null);
      if (order < 0 || (!order && packageVersion.localeCompare(bestPackage, 'en', { numeric: true }) <= 0)) return;
    }
    best = info;
    bestPackage = packageVersion;
  };

  const keys = query('reg.exe', ['query', PACKAGES_KEY, '/f', 'OpenAI.Codex_', '/k']);
  for (const key of parseWindowsAppModelPackagesOutput(keys)) {
    const value = query('reg.exe', ['query', key, '/v', 'PackageRootFolder']);
    consider(value.match(/^\s*PackageRootFolder\s+REG_SZ\s+(.+?)\s*$/im)?.[1], key);
  }
  if (!best) {
    const roots = query('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Get-AppxPackage -Name 'OpenAI.Codex' | ForEach-Object { $_.InstallLocation }",
    ]);
    for (const root of roots.split(/\r?\n/)) consider(root.trim());
  }
  return best;
}

function npmBinary(scope, platform, exists, inspect) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const target = windows ? 'pc-windows-msvc' : platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl';
  const triple = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-${target}`;
  const pkg = `codex-${platform}-${arch}`;
  const name = windows ? 'codex.exe' : 'codex';
  for (const base of [
    paths.join(scope, 'codex', 'node_modules', '@openai', pkg),
    paths.join(scope, pkg),
    paths.join(scope, 'codex'),
  ]) {
    const vendor = paths.join(base, 'vendor', triple);
    for (const [bin, tools] of [['bin', 'codex-path'], ['codex', 'path']]) {
      const exe = paths.join(vendor, bin, name);
      if (!exists(exe)) continue;
      const toolsDir = paths.join(vendor, tools);
      return inspect(exe, 'system_path', exists(toolsDir) ? [toolsDir] : []);
    }
  }
  return null;
}

function systemBinary(searchPath, platform, exists, readFile, inspect) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  for (const entry of searchPath.split(paths.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const exe = paths.join(dir, windows ? 'codex.exe' : 'codex');
    if (exists(exe)) {
      if (windows) return inspect(exe, 'system_path');
      // Global npm installations on POSIX link the command to bin/codex.js.
      let real = exe;
      try { real = fs.realpathSync(exe); } catch { /* virtual filesystem */ }
      if (!JS_ENTRY.test(real)) return inspect(exe, 'system_path');
      const native = npmBinary(paths.resolve(real, '../../..'), platform, exists, inspect);
      if (native) return native;
    }
    if (!windows) continue;
    const shim = paths.join(dir, 'codex.cmd');
    if (!exists(shim)) continue;
    // npm uses %dp0% for both global shims and node_modules\.bin shims.
    let scope = paths.join(dir, 'node_modules', '@openai');
    try {
      const cmd = String(readFile(shim, 'utf8'));
      const relative = cmd.match(/(?:%dp0%|%~dp0)[\\/]?([^"\r\n]*?@openai)[\\/]codex[\\/]bin[\\/]codex\.js/i);
      if (relative) scope = paths.join(dir, relative[1]);
    } catch { /* use the standard npm prefix */ }
    const native = npmBinary(scope, platform, exists, inspect);
    if (native) return native;
  }
  return null;
}

export function resolveCodexBinaryInfo(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  let searchPath = env[pathKey(env, platform)] || env.Path || '';
  const key = JSON.stringify([platform, String(env.CODEX_PATH_OVERRIDE || '').trim(), searchPath]);
  const now = typeof opts.now === 'function' ? opts.now() : opts.now ?? Date.now();
  const exists = opts.existsSync ?? fs.existsSync;
  const cached = cache.get(key);
  if (!opts.bypassCache && cached && now - cached.at < CACHE_TTL_MS && exists(cached.info.executablePath)) {
    return cached.info;
  }
  if (!opts.bypassCache) cache.delete(key);

  function inspect(executablePath, source, extraDirs = []) {
    const pathDirs = [paths.dirname(executablePath), ...extraDirs];
    let version = null;
    let runnable;
    try {
      const result = (opts.spawnSync ?? spawnSync)(executablePath, ['--version'], {
        encoding: 'utf8', timeout: 4000, windowsHide: true, shell: false,
        env: buildEnvWithPathDirs(env, pathDirs, platform),
      });
      runnable = Boolean(result && !result.error && !result.signal && (result.status === 0 || result.status === undefined));
      if (runnable) version = parseCodexVersionOutput(result.stdout || result.stderr);
    } catch {
      runnable = false;
    }
    return { executablePath, pathDirs, source, version, runnable };
  }

  const override = resolveCodexPathOverride(env, opts.existsSync);
  let info = override ? inspect(override, 'env_override') : null;
  if (!info && platform === 'win32') {
    info = windowsDesktop(opts.execFileSync ?? execFileSync, exists, inspect);
  }
  if (!info && platform === 'darwin') {
    const home = typeof opts.homedir === 'function' ? opts.homedir() : opts.homedir ?? os.homedir();
    for (const prefix of ['/', home]) {
      const exe = paths.join(prefix, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex');
      if (exists(exe)) {
        info = inspect(exe, 'codex_desktop');
        break;
      }
    }
    if (!info) {
      searchPath = [...new Set([...searchPath.split(':'), '/opt/homebrew/bin', '/usr/local/bin'])].join(':');
    }
  }
  info ??= systemBinary(searchPath, platform, exists, opts.readFileSync ?? fs.readFileSync, inspect);
  if (!info) {
    throw new Error('未找到原生 Codex CLI。请安装 OpenAI Codex Desktop App，确保系统 PATH 中有 codex，或将 CODEX_PATH_OVERRIDE 设为有效的原生可执行文件（不支持 JS 入口）。');
  }
  delete info.runnable;
  if (!opts.bypassCache) cache.set(key, { at: now, info });
  return info;
}

export function resolveNativeCodexBinary(env = process.env, opts = {}) {
  return resolveCodexBinaryInfo(env, opts).executablePath;
}
