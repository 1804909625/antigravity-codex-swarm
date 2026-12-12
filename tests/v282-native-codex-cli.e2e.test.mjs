import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openApp } from './helpers/browser-host.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(process.env.SWARM_E2E_ROOT || repo);
const appHtml = path.join(process.env.SWARM_E2E_UI_DIR || path.join(repo, 'ui'), 'app.html');
const load = name => import(pathToFileURL(path.join(root, 'src', name + '.mjs')));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cswarm-v282-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  return dir;
}

const v1 = 'OpenAI.Codex_26.1201.0.0_x64__abc';
const v2 = 'OpenAI.Codex_26.1209.2770.0_x64__abc';
const runtime = 'OpenAI.CodexPrimaryRuntime.26.x_26.1210.0.0_x64__abc';
const apps = 'C:\\Program Files\\WindowsApps';
const desktop = pkg => path.win32.join(apps, pkg, 'app', 'resources', 'codex.exe');
const systemExe = 'C:\\npm\\codex.exe';
const winPath = p => path.win32.normalize(p).toLowerCase();

function registryOutput(packages, query = []) {
  const key = String.raw`HKEY_CURRENT_USER\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`;
  if (query.includes('/v')) {
    const pkg = packages.find(name => query.includes(key + '\\' + name));
    return pkg ? '    PackageRootFolder    REG_SZ    ' + path.win32.join(apps, pkg) + '\r\n' : '';
  }
  return packages.map(pkg => key + '\\' + pkg).join('\r\n');
}

// Only the injected OS boundary knows which Store packages and PATH entries exist.
function windowsHost(packages = [], system = null) {
  const versions = new Map([
    [winPath(desktop(runtime)), '0.999.0'],
    [winPath(desktop(v1)), '0.174.0'],
    [winPath(desktop(v2)), '0.177.1'],
    [winPath(systemExe), '0.200.0'],
  ]);
  const host = {
    packages, system, registryReads: 0, powershellCalls: [], probes: [], now: Date.now(),
    env: { PATH: system ? path.win32.dirname(system) : '', ProgramFiles: 'C:\\Program Files' },
  };
  const run = (file, args, options) => {
    const command = path.win32.basename(file).toLowerCase();
    if (/^reg(?:\.exe)?$/.test(command)) {
      host.registryReads++;
      return registryOutput(host.packages, args);
    }
    if (command === 'powershell.exe') {
      host.powershellCalls.push({ args, options });
      return host.installLocations || '';
    }
    if (/^where(?:\.exe)?$/.test(command)) return host.system ? host.system + '\r\n' : '';
    if (args.includes('--version')) {
      host.probes.push(winPath(file));
      const version = versions.get(winPath(file));
      if (version) return `codex-cli ${version}\r\n`;
    }
    return '';
  };
  host.opts = {
    platform: 'win32',
    now: () => host.now,
    homedir: () => 'C:\\Users\\fixture',
    existsSync: file => host.packages.some(pkg => winPath(desktop(pkg)) === winPath(file)) ||
      (host.system !== null && winPath(host.system) === winPath(file)),
    readFileSync: () => '',
    execFileSync: run,
    spawnSync(file, args) {
      const stdout = run(file, args);
      return { status: stdout ? 0 : 1, stdout, stderr: '' };
    },
  };
  return host;
}

test('v2.8.2 native Codex discovery', async t => {
  const {
    resolveCodexBinaryInfo, resolveNativeCodexBinary, clearCodexBinaryCache, compareSemver,
    parseWindowsAppModelPackagesOutput, parseCodexVersionOutput, buildEnvWithPathDirs,
  } = await load('codex-binary');
  t.beforeEach(() => clearCodexBinaryCache());
  t.after(() => clearCodexBinaryCache());

  await t.test('parses CLI output, compares numeric components and prepends PATH directories', () => {
    assert.equal(parseCodexVersionOutput('codex-cli 0.177.1\r\n'), '0.177.1');
    assert.ok(compareSemver('0.99.1', '0.174.0') < 0);
    assert.ok(compareSemver('0.177.10', '0.177.2') > 0);
    assert.equal(compareSemver('0.177.1', '0.177.1'), 0);
    const env = buildEnvWithPathDirs({ PATH: 'original' }, ['resources', 'path']);
    assert.deepEqual((env.PATH ?? env.Path).split(path.delimiter), ['resources', 'path', 'original']);
  });

  await t.test('explicit native override wins, but existing JS launchers fall through to Desktop', () => {
    const { env, opts } = windowsHost([v2], systemExe);
    const exists = opts.existsSync;
    opts.existsSync = file => file === env.CODEX_PATH_OVERRIDE || exists(file);
    env.CODEX_PATH_OVERRIDE = 'C:\\custom\\codex.exe';
    const info = resolveCodexBinaryInfo(env, opts);
    assert.equal(info.source, 'env_override');
    assert.equal(info.executablePath, env.CODEX_PATH_OVERRIDE);
    assert.equal(resolveNativeCodexBinary(env, opts), env.CODEX_PATH_OVERRIDE);
    for (const ext of ['js', 'mjs', 'cjs']) {
      env.CODEX_PATH_OVERRIDE = 'C:\\custom\\codex.' + ext;
      const fallback = resolveCodexBinaryInfo(env, { ...opts, bypassCache: true });
      assert.equal(fallback.source, 'codex_desktop', ext);
      assert.equal(winPath(fallback.executablePath), winPath(desktop(v2)));
    }
  });

  await t.test('Store beats a newer PATH CLI, filters PrimaryRuntime and selects the new Desktop', () => {
    const host = windowsHost([runtime, v1, v2], systemExe);
    const parsed = parseWindowsAppModelPackagesOutput(registryOutput(host.packages));
    assert.deepEqual(parsed.map(key => path.win32.basename(key)).sort(), [v1, v2]);
    const info = resolveCodexBinaryInfo(host.env, host.opts);
    assert.equal(info.source, 'codex_desktop');
    assert.equal(winPath(info.executablePath), winPath(desktop(v2)));
    assert.equal(info.version, '0.177.1');
    assert.ok(info.pathDirs.map(winPath).includes(winPath(path.win32.dirname(info.executablePath))));
    assert.ok(!host.probes.includes(winPath(desktop(runtime))));
    assert.equal(winPath(resolveNativeCodexBinary(host.env, host.opts)), winPath(desktop(v2)));
    assert.equal(host.powershellCalls.length, 0);
  });

  await t.test('an inaccessible newer Store package does not hide a runnable older one', () => {
    const host = windowsHost([v2, v1], systemExe);
    const spawn = host.opts.spawnSync;
    host.opts.spawnSync = (file, args) => file === desktop(v2)
      ? { error: Object.assign(new Error('access denied'), { code: 'EACCES' }) }
      : spawn(file, args);
    const info = resolveCodexBinaryInfo(host.env, host.opts);
    assert.deepEqual(info, {
      executablePath: desktop(v1), pathDirs: [path.win32.dirname(desktop(v1))],
      source: 'codex_desktop', version: '0.174.0',
    });
    assert.deepEqual(resolveCodexBinaryInfo(host.env, host.opts), info);
    assert.equal(host.powershellCalls.length, 0);
  });

  await t.test('a sole Store package with a nonzero exit falls back to PATH', () => {
    const host = windowsHost([v2], systemExe);
    const spawn = host.opts.spawnSync;
    host.opts.spawnSync = (file, args) => file === desktop(v2) ? { status: 1 } : spawn(file, args);
    const info = resolveCodexBinaryInfo(host.env, host.opts);
    assert.equal(info.source, 'system_path');
    assert.equal(info.executablePath, systemExe);
    assert.equal(host.powershellCalls.length, 1);
  });

  await t.test('a valid CLI semver beats an unknown version in either Store package order', () => {
    for (const packages of [[v1, v2], [v2, v1]]) {
      const { env, opts } = windowsHost(packages, systemExe);
      opts.spawnSync = file => ({ status: 0, stdout: file === desktop(v1) ? 'codex-cli 0.177.1' : 'codex-cli' });
      const info = resolveCodexBinaryInfo(env, { ...opts, bypassCache: true });
      assert.equal(info.executablePath, desktop(v1));
      assert.equal(info.version, '0.177.1');
    }
  });

  await t.test('failed or empty registry lookup uses one UTF-8 Appx query for a non-default drive', () => {
    const root = path.win32.join('D:\\应用商店\\WindowsApps', v2);
    const exe = path.win32.join(root, 'app', 'resources', 'codex.exe');
    for (const denied of [true, false]) {
      const host = windowsHost([], systemExe);
      host.installLocations = '\r\n  ' + root + '  \r\n';
      const { existsSync, execFileSync, spawnSync } = host.opts;
      host.opts.existsSync = file => file === exe || existsSync(file);
      host.opts.spawnSync = (file, args) => file === exe ? { status: 0, stdout: 'codex-cli 0.177.1' } : spawnSync(file, args);
      host.opts.execFileSync = (file, ...args) => {
        if (denied && file === 'reg.exe') throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        return execFileSync(file, ...args);
      };
      const info = resolveCodexBinaryInfo(host.env, { ...host.opts, bypassCache: true });
      assert.equal(info.source, 'codex_desktop');
      assert.equal(info.executablePath, exe);
      assert.equal(info.version, '0.177.1');
      assert.equal(host.powershellCalls.length, 1);
      const [{ args, options }] = host.powershellCalls;
      assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
      assert.match(args[3], /OutputEncoding=.*UTF8Encoding.*Get-AppxPackage -Name 'OpenAI\.Codex'.*InstallLocation/);
      assert.deepEqual(options, { timeout: 5000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    }
  });

  await t.test('a vanished Store binary invalidates a warm 60s cache immediately', () => {
    const host = windowsHost([v1]);
    const resolve = () => winPath(resolveCodexBinaryInfo(host.env, host.opts).executablePath);
    assert.equal(resolve(), winPath(desktop(v1)));
    const reads = host.registryReads;
    assert.ok(reads > 0);
    host.now += 5_000;
    assert.equal(resolve(), winPath(desktop(v1)));
    assert.equal(host.registryReads, reads);
    host.now += 5_000;
    host.packages = [v2];
    assert.equal(resolve(), winPath(desktop(v2)));
    assert.ok(host.registryReads > reads);
  });

  await t.test('a still-present Store binary is rechecked after the TTL', () => {
    const host = windowsHost([v1]);
    const resolve = () => winPath(resolveCodexBinaryInfo(host.env, host.opts).executablePath);
    assert.equal(resolve(), winPath(desktop(v1)));
    host.packages.push(v2);
    host.now += 59_000;
    assert.equal(resolve(), winPath(desktop(v1)));
    host.now += 2_000;
    assert.equal(resolve(), winPath(desktop(v2)));
  });

  await t.test('macOS discovers the native executable inside Codex.app', () => {
    const bin = '/Applications/Codex.app/Contents/Resources/codex';
    const info = resolveCodexBinaryInfo({ PATH: '' }, {
      platform: 'darwin', homedir: () => '/Users/fixture',
      existsSync: file => file.replaceAll('\\', '/') === bin,
      readFileSync: () => '', execFileSync: () => 'codex-cli 0.177.1\n',
      spawnSync: () => ({ status: 0, stdout: 'codex-cli 0.177.1\n', stderr: '' }),
    });
    assert.equal(info.source, 'codex_desktop');
    assert.equal(info.executablePath.replaceAll('\\', '/'), bin);
  });

  await t.test('macOS searches Homebrew and /usr/local/bin after the user PATH without duplicates', () => {
    const brew = '/opt/homebrew/bin/codex';
    const local = '/usr/local/bin/codex';
    const custom = '/custom/bin/codex';
    for (const [PATH, available, expected] of [
      ['/usr/bin:/bin', [brew, local], brew],
      ['/usr/bin:/bin:/opt/homebrew/bin', [local], local],
      ['/usr/bin:/custom/bin:/bin', [custom, brew, local], custom],
    ]) {
      const checked = [];
      const info = resolveCodexBinaryInfo({ PATH }, {
        platform: 'darwin', homedir: '/Users/fixture',
        existsSync(file) { checked.push(file); return available.includes(file); },
        spawnSync: () => ({ status: 0, stdout: 'codex-cli 0.177.1' }),
      });
      assert.equal(info.source, 'system_path');
      assert.equal(info.executablePath, expected);
      assert.equal(checked.filter(file => file === brew).length, expected === custom ? 0 : 1);
    }
  });

  await t.test('without Desktop a global npm codex.cmd expands to the native exe and companion path', t => {
    const dir = tempDir(t);
    const shim = path.join(dir, 'codex.cmd');
    const vendor = path.join(dir, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc');
    const bin = path.join(vendor, 'codex', 'codex.exe');
    const companion = path.join(vendor, 'path');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.mkdirSync(companion);
    fs.writeFileSync(bin, '');
    fs.writeFileSync(shim, '@node "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    const { opts } = windowsHost([], shim);
    // Map the simulated win32 paths back to the temporary tree on POSIX hosts.
    const local = file => file.replaceAll('\\', path.sep);
    const info = resolveCodexBinaryInfo({ PATH: dir }, {
      ...opts,
      existsSync: file => local(file).startsWith(dir + path.sep) && fs.existsSync(local(file)),
      readFileSync: (file, encoding) => local(file) === shim ? fs.readFileSync(shim, encoding) : '',
    });
    assert.equal(info.source, 'system_path');
    assert.equal(local(info.executablePath), bin);
    assert.ok(info.pathDirs.map(local).includes(companion));
  });

  await t.test('missing CLI reports installation or override instructions', () => {
    const { env, opts } = windowsHost();
    assert.throws(() => resolveCodexBinaryInfo(env, opts), {
      name: 'Error', message: /install|安装|CODEX_PATH_OVERRIDE/i,
    });
  });
});

const threadId = '00000000-2820-4000-8000-000000000001';

// Node treats the first argument ("exec") as a script relative to cwd.
// The mock sees the real child environment, argv and stdin on both Windows and POSIX.
const fakeExec = `
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.writeFileSync('call.json', JSON.stringify({
  prompt, pid: process.pid, args: process.argv.slice(2),
  path: process.env.PATH, originator: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE,
}));
const emit = event => console.log(JSON.stringify(event));
if (prompt === 'fail') {
  console.error('fixture model unavailable');
  process.exitCode = 17;
} else {
  emit({ type: 'thread.started', thread_id: '${threadId}' });
  emit({ type: 'turn.started' });
  const finish = () => emit({
    type: 'turn.completed', usage: { input_tokens: 7, cached_input_tokens: 2, output_tokens: 3 },
  });
  if (prompt === 'hold') setTimeout(finish, 12000);
  else finish();
}
`;

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

async function withExec(t, NativeCodexClient, exercise) {
  const dir = tempDir(t);
  const pathDirs = [path.join(dir, 'bin'), path.join(dir, 'tools')];
  const originalPath = path.join(dir, 'original');
  for (const entry of [...pathDirs, originalPath]) fs.mkdirSync(entry);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(dir, 'exec'), fakeExec);
  const readCall = () => JSON.parse(fs.readFileSync(path.join(dir, 'call.json'), 'utf8'));
  const env = {
    CODEX_PATH_OVERRIDE: process.execPath, HOME: dir, USERPROFILE: dir, CODEX_HOME: dir,
    PATH: originalPath,
  };
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const client = new NativeCodexClient({ env, pathDirs });
    await exercise({ client, readCall, pathDirs, originalPath });
  } finally {
    process.chdir(cwd);
  }
}

async function drain(events) {
  // The CLI exit status is checked only after stdout reaches EOF.
  for await (const _ of events) {}
}

test('v2.8.2 NativeCodexClient', async t => {
  const { NativeCodexClient, buildExecArgs, serializeTomlValue, flattenConfigOverrides } =
    await load('codex-exec-client');

  await t.test('exec flags, resume, images and TOML config survive spaces and escapes', t => {
    const dir = tempDir(t);
    const extra = [path.join(dir, 'shared files'), path.join(dir, 'docs')];
    const image = path.join(dir, 'screen shot.png');
    const roots = ['C:\\work files', 'a"b\nc'];
    const toml = String.raw`["C:\\work files", "a\"b\nc"]`;
    const config = { service_tier: 'priority', sandbox_workspace_write: { writable_roots: roots } };
    assert.equal(serializeTomlValue(roots), toml);
    const expected = ['service_tier="priority"', 'sandbox_workspace_write.writable_roots=' + toml];
    assert.deepEqual(flattenConfigOverrides(config).sort(), [...expected].sort());
    const args = buildExecArgs({
      config, threadId, images: [image],
      threadOptions: {
        model: 'gpt-5.3-codex', sandboxMode: 'workspace-write', workingDirectory: dir,
        additionalDirectories: extra, skipGitRepoCheck: true, modelReasoningEffort: 'high',
        approvalPolicy: 'never', networkAccessEnabled: false,
      },
    });
    const values = flag => args.flatMap((arg, i) => arg === flag ? [args[i + 1]] : []);
    assert.deepEqual(args.slice(0, 2), ['exec', '--experimental-json']);
    assert.deepEqual(values('--model'), ['gpt-5.3-codex']);
    assert.deepEqual(values('--sandbox'), ['workspace-write']);
    assert.deepEqual(values('--cd'), [dir]);
    assert.deepEqual(values('--add-dir'), extra);
    assert.ok(args.includes('--skip-git-repo-check'));
    assert.deepEqual(args.slice(-4), ['resume', threadId, '--image', image]);
    assert.deepEqual(values('--config').sort(), [
      ...expected, 'model_reasoning_effort="high"', 'approval_policy="never"',
      'sandbox_workspace_write.network_access=false',
    ].sort());
  });

  await t.test('streams stdin and NDJSON, updates thread.id before yielding and fills cache usage', t =>
    withExec(t, NativeCodexClient, async ({ client, readCall, pathDirs, originalPath }) => {
      const prompt = '  检查 "Codex" 🚀\r\nsecond line\\end\n';
      const thread = client.startThread();
      const { events } = await thread.runStreamed(prompt);
      const types = [];
      for await (const event of events) {
        types.push(event.type);
        if (event.type === 'thread.started') assert.equal(thread.id, threadId);
        if (event.type === 'turn.completed') {
          assert.equal(event.usage.cache_write_input_tokens, 0);
          assert.equal(event.usage.cached_input_tokens, 2);
        }
      }
      assert.deepEqual(types, ['thread.started', 'turn.started', 'turn.completed']);
      const call = readCall();
      assert.equal(call.prompt, prompt);
      assert.deepEqual(call.args, ['--experimental-json']);
      assert.deepEqual(call.path.split(path.delimiter), [...pathDirs, originalPath]);
      assert.equal(call.originator, 'codex_sdk_ts');

      const followUp = await client.resumeThread(thread.id).runStreamed('continue');
      await drain(followUp.events);
      assert.deepEqual(readCall().args.slice(-2), ['resume', threadId]);
    }));

  await t.test('abort stops a running stream and reaps its child', t =>
    withExec(t, NativeCodexClient, async ({ client, readCall }) => {
      const controller = new AbortController();
      const { events } = await client.startThread().runStreamed('hold', { signal: controller.signal });
      let pid;
      try {
        for await (const event of events) {
          assert.notEqual(event.type, 'turn.completed', 'cancelled turn ran to completion');
          if (event.type === 'thread.started') {
            pid = readCall().pid;
            assert.ok(isRunning(pid));
            controller.abort();
          }
        }
      } catch (err) {
        if (!controller.signal.aborted || err.name !== 'AbortError') throw err;
      } finally {
        if (pid) {
          for (let i = 0; i < 40 && isRunning(pid); i++) await delay(50);
          if (isRunning(pid)) {
            process.kill(pid);
            assert.fail(`CLI child ${pid} survived cancellation`);
          }
        }
      }
      assert.ok(controller.signal.aborted, 'stream ended before thread.started');
    }));

  await t.test('nonzero exit includes both the exit code and CLI stderr', t =>
    withExec(t, NativeCodexClient, async ({ client }) => {
      await assert.rejects(async () => {
        const { events } = await client.startThread().runStreamed('fail');
        await drain(events);
      }, /Codex Exec exited with code 17[\s\S]*fixture model unavailable/);
    }));
});

const device = {
  cliVersion: '0.177.1',
  cliSource: 'codex_desktop',
  cliPath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209\\app\\resources\\codex.exe',
  modelsCacheClientVersion: '0.177.1',
  modelsCacheExists: true,
};

test('v2.8.2 local status compares the active CLI against models_cache.json', async t => {
  const statusModule = await load('codex-status');
  // The status service currently calls the public readLocalCodexSnapshot export.
  const { buildCodexAlerts, readLocalCodexStatus = statusModule.readLocalCodexSnapshot } = statusModule;
  const codexHome = tempDir(t);
  const modelsCachePath = path.join(codexHome, 'models_cache.json');
  fs.writeFileSync(modelsCachePath, JSON.stringify({ client_version: '0.177.1', models: [] }));
  const behind = alerts => alerts.some(alert => alert.code === 'cli_version_behind');
  for (const [cliVersion, expected] of [['0.174.0', true], ['0.177.1', false]]) {
    const alerts = buildCodexAlerts({ account: { loggedIn: true }, device: { ...device, cliVersion } });
    assert.equal(behind(alerts), expected, `buildCodexAlerts for CLI ${cliVersion}`);
    const status = readLocalCodexStatus({
      codexHome, modelsCachePath, cliVersion, cliSource: device.cliSource, cliPath: device.cliPath,
    });
    assert.equal(status.device.cliVersion, cliVersion);
    assert.equal(status.device.cliSource, device.cliSource);
    assert.equal(status.device.cliPath, device.cliPath);
    assert.equal(status.device.modelsCacheClientVersion, '0.177.1');
    assert.equal(behind(status.alerts), expected, `local status for CLI ${cliVersion}`);
  }
});

for (const [locale, label, warning] of [
  ['zh-CN', 'CLI 0.177.1 · Codex 桌面端', /落后|滞后|低于/],
  ['en', 'CLI 0.177.1 · Codex Desktop', /behind|older|outdated/i],
]) {
  test(`v2.8.2 settings (${locale}) show the CLI source and a localized warning after refresh`, async t => {
    let codexStatus = {
      source: 'live', account: { loggedIn: true, authMode: 'chatgpt' },
      quota: { windows: [] }, device, alerts: [],
    };
    const host = await openApp({
      htmlPath: appHtml, locale, viewport: { width: 420, height: 860 },
      onTool: async name => {
        if (name === 'app_refresh_codex_status') {
          codexStatus = {
            ...codexStatus,
            device: { ...device, cliVersion: '0.174.0' },
            alerts: [{
              code: 'cli_version_behind', severity: 'warn',
              cliVersion: '0.174.0', cacheClientVersion: device.modelsCacheClientVersion,
            }],
          };
          return { structuredContent: { codexStatus } };
        }
        if (name === 'app_get_dashboard_state') return { structuredContent: {
          surface: 'aux_pane', boundConversationId: 'v282-panel', unboundSession: false,
          settings: { locale }, effectiveSettings: { locale }, globalSettings: { locale },
          catalog: { allModels: [], groups: [] }, recentPlans: [], workerStates: [], codexStatus,
        } };
        return { structuredContent: {} };
      },
    });
    t.after(() => host.close());
    const { frame, page, errors } = host;
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await frame.locator('#btn-open-settings').click();
    const settings = frame.locator('#screen-settings');
    const pill = settings.locator('#codex-device-pills').getByText(/^CLI 0\.177\.1/);
    await pill.waitFor({ state: 'visible' });
    const initialLabel = await pill.innerText();
    const stack = settings.locator('#codex-alerts-stack');
    assert.equal(await stack.isVisible(), false);
    await settings.locator('#btn-refresh-codex').click();
    await stack.waitFor({ state: 'visible' });
    const text = await stack.innerText();
    assert.equal(initialLabel, label);
    assert.match(text, warning);
    assert.match(text, /0\.174\.0/);
    assert.match(text, /0\.177\.1/);
    assert.ok(await stack.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'warning overflows the panel');
    assert.deepEqual(errors, []);
  });
}

test('v2.8.2 package declares no Codex SDK dependency', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const section of ['dependencies', 'devDependencies']) {
    assert.equal(Object.hasOwn(pkg[section] || {}, '@openai/codex-sdk'), false, section);
  }
});

test('v2.8.2 runner no longer imports the Codex SDK', () => {
  const runner = fs.readFileSync(path.join(root, 'src', 'codex-runner.mjs'), 'utf8');
  const sdkImport = /\bimport\s*(?:[^;'"]*\bfrom\s*)?['"]@openai\/codex-sdk['"]/;
  assert.equal(sdkImport.test(runner), false, 'codex-runner.mjs still imports @openai/codex-sdk');
});
