import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { buildEnvWithPathDirs, resolveCodexBinaryInfo } from './codex-binary.mjs';

export function terminateChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try { child.kill(); } catch { /* Still try the full process tree. */ }
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore',
      });
      killer.on('error', () => {});
      killer.unref?.();
    } catch { /* Best effort when taskkill is unavailable. */ }
  } else {
    try { child.kill('SIGTERM'); } catch { /* Already gone. */ }
  }
}

function isTable(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function tomlKey(key) {
  if (!key) throw new Error('Codex config override keys must be non-empty strings');
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

export function serializeTomlValue(value, key = 'config') {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Codex config override at ${key} must be a finite number`);
    return String(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item, i) => serializeTomlValue(item, `${key}[${i}]`));
    return `[${items.join(', ')}]`;
  }
  if (isTable(value)) {
    const parts = [];
    for (const [name, child] of Object.entries(value)) {
      if (child === undefined) continue;
      parts.push(`${tomlKey(name)} = ${serializeTomlValue(child, `${key}.${name}`)}`);
    }
    return `{${parts.join(', ')}}`;
  }
  if (value === null) throw new Error(`Codex config override at ${key} cannot be null`);
  throw new Error(`Unsupported Codex config override value at ${key}: ${typeof value}`);
}

export function flattenConfigOverrides(value, prefix = '', overrides = []) {
  if (!isTable(value)) {
    if (!prefix) throw new Error('Codex config overrides must be a plain object');
    overrides.push(`${prefix}=${serializeTomlValue(value, prefix)}`);
    return overrides;
  }
  const entries = Object.entries(value);
  if (prefix && !entries.length) overrides.push(`${prefix}={}`);
  for (const [key, child] of entries) {
    if (!key) throw new Error('Codex config override keys must be non-empty strings');
    if (child === undefined) continue;
    flattenConfigOverrides(child, prefix ? `${prefix}.${key}` : key, overrides);
  }
  return overrides;
}

export function buildExecArgs(options = {}) {
  const {
    config, configOverrides, baseUrl, threadOptions = options, threadId,
    outputSchemaFile, cyberAccessProgram, images = [],
  } = options;
  const args = ['exec', '--experimental-json'];
  const set = (key, value) => args.push('--config', `${key}=${serializeTomlValue(value, key)}`);
  if (config) {
    for (const entry of flattenConfigOverrides(config)) args.push('--config', entry);
  }
  if (configOverrides) {
    const raw = Array.isArray(configOverrides) ? configOverrides : flattenConfigOverrides(configOverrides);
    for (const entry of raw) args.push('--config', entry);
  }
  if (baseUrl) set('openai_base_url', baseUrl);
  const {
    model, threadSource, sandboxMode, workingDirectory, additionalDirectories,
    skipGitRepoCheck, modelReasoningEffort, networkAccessEnabled, webSearchMode,
    webSearchEnabled, approvalPolicy,
  } = threadOptions;
  if (model) args.push('--model', model);
  if (threadSource !== undefined && !threadId) args.push('--thread-source', threadSource);
  if (sandboxMode) args.push('--sandbox', sandboxMode);
  if (workingDirectory) args.push('--cd', workingDirectory);
  for (const dir of additionalDirectories || []) args.push('--add-dir', dir);
  if (skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (outputSchemaFile) args.push('--output-schema', outputSchemaFile);
  if (cyberAccessProgram !== undefined) args.push('--cyber-access-program', cyberAccessProgram);
  if (modelReasoningEffort) set('model_reasoning_effort', modelReasoningEffort);
  if (networkAccessEnabled !== undefined) set('sandbox_workspace_write.network_access', networkAccessEnabled);
  if (webSearchMode) set('web_search', webSearchMode);
  else if (webSearchEnabled !== undefined) set('features.web_search_request', webSearchEnabled);
  if (approvalPolicy) set('approval_policy', approvalPolicy);
  // resume starts a subcommand. Images belong after its positional thread ID.
  if (threadId) args.push('resume', threadId);
  for (const image of images) args.push('--image', image);
  return args;
}

function normalizeInput(input) {
  if (typeof input === 'string') return { prompt: input, images: [] };
  const text = [];
  const images = [];
  for (const item of input) {
    if (item.type === 'text') text.push(item.text);
    else if (item.type === 'local_image') images.push(item.path);
  }
  return { prompt: text.join('\n\n'), images };
}

export class NativeCodexThread {
  constructor(options, threadOptions, id = null) {
    this.options = options;
    this.threadOptions = threadOptions;
    this._id = id;
  }

  get id() {
    return this._id;
  }

  async runStreamed(input, turnOptions = {}) {
    return { events: this.#events(input, turnOptions) };
  }

  async *#events(input, { outputSchema, signal, cyberAccessProgram }) {
    signal?.throwIfAborted();
    const { prompt, images } = normalizeInput(input);
    const { codexPathOverride, pathDirs, env, apiKey, baseUrl } = this.options;
    const spawnEnv = buildEnvWithPathDirs(env ?? process.env, pathDirs);
    spawnEnv.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ??= 'codex_sdk_ts';
    if (baseUrl) spawnEnv.OPENAI_BASE_URL = baseUrl;
    if (apiKey) spawnEnv.CODEX_API_KEY = apiKey;

    let schemaDir, outputSchemaFile, child, rl;
    const onAbort = () => terminateChildProcess(child);
    try {
      if (outputSchema !== undefined) {
        if (!isTable(outputSchema)) throw new Error('outputSchema must be a plain JSON object');
        schemaDir = await mkdtemp(path.join(os.tmpdir(), 'codex-output-schema-'));
        outputSchemaFile = path.join(schemaDir, 'schema.json');
        await writeFile(outputSchemaFile, JSON.stringify(outputSchema), 'utf8');
      }
      const commandArgs = buildExecArgs({
        ...this.options, threadOptions: this.threadOptions, threadId: this._id,
        outputSchemaFile, cyberAccessProgram, images,
      });
      signal?.throwIfAborted();
      child = spawn(codexPathOverride, commandArgs, {
        env: spawnEnv, windowsHide: true, shell: false,
      });
      // Abort while the PID is still live, even if a descendant holds stdout open.
      signal?.addEventListener('abort', onAbort, { once: true });
      let spawnError;
      let stderrText = '';
      child.once('error', err => { spawnError = err; });
      // close follows both exit and pipe EOF, including failed spawns.
      const closed = new Promise(resolve => child.once('close', resolve));
      child.stderr.setEncoding('utf8').on('data', chunk => { stderrText += chunk; });
      // A CLI that rejects its flags can exit before it consumes the prompt (EPIPE).
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
      rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch (cause) {
          throw new Error(`Failed to parse item: ${line}`, { cause });
        }
        if (event.type === 'thread.started' && event.thread_id) {
          this._id = event.thread_id;
        } else if (event.type === 'turn.completed' && event.usage) {
          event.usage.cache_write_input_tokens ??= 0;
        }
        yield event;
      }
      const code = await closed;
      signal?.throwIfAborted();
      if (spawnError) throw spawnError;
      if (code !== 0) throw new Error(`Codex Exec exited with code ${code ?? 1}: ${stderrText}`);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      rl?.close();
      terminateChildProcess(child);
      if (schemaDir) await rm(schemaDir, { recursive: true, force: true });
    }
  }
}

export class NativeCodexClient {
  constructor(options = {}) {
    const { codexPathOverride, pathDirs, env } = options;
    const bin = codexPathOverride
      ? { executablePath: codexPathOverride, pathDirs: [path.dirname(codexPathOverride)] }
      : resolveCodexBinaryInfo(env ?? process.env);
    this.options = {
      ...options, codexPathOverride: bin.executablePath, pathDirs: pathDirs ?? bin.pathDirs,
    };
  }

  startThread(threadOptions = {}) {
    return new NativeCodexThread(this.options, threadOptions);
  }

  resumeThread(id, threadOptions = {}) {
    return new NativeCodexThread(this.options, threadOptions, id);
  }
}

export { NativeCodexClient as Codex };
