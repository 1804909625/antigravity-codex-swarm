import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { buildEnvWithPathDirs, resolveCodexBinaryInfo } from './codex-binary.mjs';
import { terminateChildProcess } from './codex-exec-client.mjs';
import { getDefaultCodexHome } from './models.mjs';

const usageCache = new Map();
const MAX_CACHED_THREADS = 256;
const COMPACTION_TYPES = new Set(['context_compacted', 'contextCompaction', 'compacted']);

export function clearContextUsageCache() {
  usageCache.clear();
}

function findSession(dir, threadId, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  // Rollout paths use YYYY/MM/DD and timestamped filenames.
  entries.sort((a, b) => b.name.localeCompare(a.name));
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) {
      return path.join(dir, entry.name);
    }
    if (depth < 3 && entry.isDirectory() && /^\d+$/.test(entry.name)) {
      const found = findSession(path.join(dir, entry.name), threadId, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function parseSessionTail(text) {
  let info = null;
  let compactedCount = 0;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/token_count|context_compacted|contextCompaction|compacted/.test(lines[i])) continue;
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue; // The first or last line may be partial.
    }
    const payload = obj?.payload;
    if (!info && payload?.type === 'token_count' && payload.info) info = payload.info;
    if (COMPACTION_TYPES.has(obj?.type) || COMPACTION_TYPES.has(payload?.type) ||
        COMPACTION_TYPES.has(payload?.item?.type)) {
      compactedCount++;
    }
  }
  const usage = info?.last_token_usage;
  const total = usage?.total_tokens ?? ((usage?.input_tokens || 0) + (usage?.output_tokens || 0));
  return {
    usedTokens: Number.isFinite(total) && total > 0 ? total : null,
    contextWindow: info?.model_context_window || null,
    compactedCount,
  };
}

function readSession(threadId, root, maxBytes) {
  if (!threadId) return null;
  const cached = usageCache.get(threadId);
  let filePath;
  if (cached?.root === root) {
    try {
      const stat = fs.statSync(cached.filePath);
      if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size && cached.maxBytes === maxBytes) {
        return cached;
      }
      filePath = cached.filePath;
    } catch {
      usageCache.delete(threadId);
    }
  }
  filePath ??= findSession(root, threadId);
  if (!filePath) return null;
  const fd = fs.openSync(filePath, 'r');
  try {
    const { size, mtimeMs } = fs.fstatSync(fd);
    const length = Math.min(size, maxBytes);
    const tail = Buffer.allocUnsafe(length);
    const bytes = fs.readSync(fd, tail, 0, length, size - length);
    const parsed = parseSessionTail(tail.toString('utf8', 0, bytes));
    const entry = { filePath, root, maxBytes, mtimeMs, size, parsed };
    usageCache.set(threadId, entry);
    if (usageCache.size > MAX_CACHED_THREADS) usageCache.delete(usageCache.keys().next().value);
    return entry;
  } finally {
    fs.closeSync(fd);
  }
}

function catalogWindow(modelSlug, catalog, cachePath) {
  if (!modelSlug) return null;
  const getWindow = (models) => {
    const model = models?.find((m) => m?.slug === modelSlug);
    const window = Math.round(model?.context_window * (model?.effective_context_window_percent || 100) / 100);
    return Number.isFinite(window) && window > 0 ? window : null;
  };
  const fromCatalog = getWindow(Array.isArray(catalog) ? catalog : catalog?.allModels ?? catalog?.models);
  if (fromCatalog) return fromCatalog;
  try {
    // The normalized model catalog can omit the raw window fields.
    return getWindow(JSON.parse(fs.readFileSync(cachePath, 'utf8')).models);
  } catch {
    return null;
  }
}

export function inspectThreadContextUsage(threadId, {
  codexHome, modelSlug, modelsCachePath, catalog, existingCompactionCount = 0,
  autoCompactPct = 60, blockPct = 80, maxBytes = 512 * 1024,
} = {}) {
  const home = codexHome || getDefaultCodexHome();
  let session;
  try {
    session = readSession(threadId, path.join(home, 'sessions'), maxBytes);
  } catch {
    // Sessions can disappear during reclamation.
  }
  const parsed = session?.parsed;
  const usedTokens = parsed?.usedTokens ?? null;
  const contextWindow = parsed?.contextWindow || catalogWindow(
    modelSlug, catalog, modelsCachePath || catalog?.cachePath || path.join(home, 'models_cache.json'),
  );
  const compactedCount = Math.max(existingCompactionCount, parsed?.compactedCount ?? 0);
  const available = usedTokens != null && contextWindow > 0;
  const usedPercent = available ? Math.round((usedTokens / contextWindow) * 1000) / 10 : null;
  const shouldCompact = available && autoCompactPct > 0 && usedPercent >= autoCompactPct;
  const isOverloaded = (available && blockPct > 0 && usedPercent >= blockPct) ||
    (shouldCompact && compactedCount >= 2);
  const health = isOverloaded ? 'critical' : shouldCompact ? 'warn' : available ? 'healthy' : 'unknown';
  const recommendedAction = isOverloaded ? 'new_worker' : shouldCompact ? 'compact_then_reuse' :
    available ? 'reuse' : 'unknown';
  return {
    available, threadId, usedTokens, contextWindow, usedPercent, compactedCount, health,
    recommendedAction, sessionFile: session?.filePath ?? null, measuredAt: new Date().toISOString(),
  };
}

export async function compactCodexThread(threadId, {
  codexBinary, pathDirs, codexHome, timeoutMs = 45_000, spawnFn = spawn, env = process.env,
} = {}) {
  const startedAt = Date.now();
  const method = 'thread/compact/start';
  let child, rl, timer;
  try {
    const bin = codexBinary ? { executablePath: codexBinary } : resolveCodexBinaryInfo(env);
    const spawnEnv = buildEnvWithPathDirs(env, pathDirs ?? bin.pathDirs);
    if (codexHome) spawnEnv.CODEX_HOME = codexHome;
    child = spawnFn(bin.executablePath, ['app-server', '--stdio'], {
      env: spawnEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let tokenUsage = null;
    await new Promise((resolve, reject) => {
      let stderr = '';
      let phase = 1;
      const send = (request) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
      const onExit = (code) => reject(new Error(stderr.trim() || `codex app-server exited with code ${code}`));
      child.once('error', reject);
      child.once('exit', onExit);
      child.once('close', onExit);
      child.stdin.on('error', reject);
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 1024) stderr += chunk.toString().slice(0, 1024 - stderr.length);
      });
      timer = setTimeout(() => reject(new Error(`${method} timed out after ${timeoutMs}ms`)), timeoutMs);
      rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('error', reject);
      rl.on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (!msg || (msg.params?.threadId && msg.params.threadId !== threadId)) return;
        const { id, params, method: notification } = msg;
        const error = msg.error || params?.error || params?.turn?.error;
        if (([1, 2, 3].includes(id) && msg.error) || notification === 'turn/failed' ||
            notification === 'error' || (notification === 'turn/completed' &&
              (error || ['failed', 'interrupted'].includes(params?.turn?.status)))) {
          reject(new Error(error?.message || error || params?.message || 'Codex compaction failed'));
          return;
        }
        try {
          if (id === 1 && phase === 1) {
            phase = 2;
            send({ method: 'initialized', params: {} });
            send({ id: 2, method: 'thread/resume', params: { threadId } });
          } else if (id === 2 && phase === 2) {
            phase = 3;
            send({ id: 3, method, params: { threadId } });
          } else if (notification === 'thread/tokenUsage/updated') {
            tokenUsage = params?.tokenUsage ?? tokenUsage;
          } else if (phase === 3 && (notification === 'thread/compacted' ||
              notification === 'turn/completed' || (notification === 'item/completed' &&
                params?.item?.type === 'contextCompaction'))) {
            resolve();
          }
        } catch (err) {
          reject(err);
        }
      });
      send({
        id: 1, method: 'initialize',
        params: {
          clientInfo: { name: 'codex-swarm', version: '2.8.0' },
          capabilities: { experimentalApi: true },
        },
      });
    });
    return { ok: true, threadId, method, tokenUsage, durationMs: Date.now() - startedAt };
  } catch (err) {
    const error = err?.message || String(err);
    return {
      ok: false, threadId, error, unsupported: /method not found|unknown method|unsupported/i.test(error),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
    rl?.close();
    terminateChildProcess(child);
  }
}
