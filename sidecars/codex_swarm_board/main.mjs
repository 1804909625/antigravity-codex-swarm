import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { resolveSharedPluginDataDir } from '../../src/data-dir.mjs';
import { createCodexSwarmServer } from '../../src/server.mjs';
import { normalizeConversationId } from '../../src/store.mjs';

export { resolveSharedPluginDataDir };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

const SIDECAR_HEAD_INJECT =
  '<script src="/preload.js"></script><meta name="codex-swarm-surface" content="sidecar-aux-pane">';

const DEFAULT_WATCH_DEBOUNCE_MS = 100;
const DEFAULT_WATCH_STAT_INTERVAL_MS = 1000;
const DEFAULT_SSE_HEARTBEAT_MS = 25_000;
const DEFAULT_SSE_MAX_CLIENTS = 2;
const DEFAULT_SSE_MAX_CONNECTION_MS = 45_000;
const WATCHED_SUBDIRS = ['plans', 'workers', 'conversations'];

export const UI_ALLOWED_TOOLS = new Set([
  'app_get_dashboard_state',
  'app_refresh_codex_status',
  'app_get_plan_status',
  'codex_set_settings',
  'codex_reclaim_resources',
  'codex_worker_send',
  'codex_worker_stop',
  'codex_worker_status',
]);

function isIgnoredWatchFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  if (norm === 'locks' || norm.startsWith('locks/')) return true;
  if (norm === 'worktrees' || norm.startsWith('worktrees/')) return true;
  if (/\.lock$/i.test(norm)) return true;
  if (/\.tmp(?:\.[^/]+)?$/i.test(norm)) return true;
  return false;
}

function classifyWatchKind(relPath, fallbackKind = 'data') {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return fallbackKind;
  if (isIgnoredWatchFile(norm)) return null;
  if (norm === 'plans' || norm.startsWith('plans/')) return 'plans';
  if (norm === 'workers' || norm.startsWith('workers/')) return 'workers';
  if (norm === 'conversations' || norm.startsWith('conversations/')) {
    return 'conversations';
  }
  const lower = norm.toLowerCase();
  if (lower === 'settings.json') return 'settings';
  if (lower === 'reclaim-status.json') return 'reclaim';
  if (
    lower === 'last-active-conversation.json' ||
    lower === 'conversation-index.json'
  ) {
    return 'conversations';
  }
  return fallbackKind;
}

function mergePendingKind(existingKind, incomingKind) {
  if (!incomingKind) return existingKind;
  if (!existingKind || existingKind === 'data') return incomingKind;
  return existingKind;
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeStatSignature(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

/**
 * Watches the shared Codex Swarm data directory (root + plans/workers/conversations)
 * using recursive/lazy `fs.watch` + lightweight mtime/size stat fallback, debouncing
 * bursts (~100ms) into a monotonic `{ rev, changedAt, kind }` revision stream.
 */
export class DataDirWatcher {
  constructor(
    dataDir,
    {
      debounceMs = DEFAULT_WATCH_DEBOUNCE_MS,
      statPollIntervalMs = DEFAULT_WATCH_STAT_INTERVAL_MS,
      nowFn = null,
    } = {},
  ) {
    this.dataDir = path.resolve(dataDir);
    this.debounceMs =
      Number.isFinite(Number(debounceMs)) && Number(debounceMs) >= 0
        ? Number(debounceMs)
        : DEFAULT_WATCH_DEBOUNCE_MS;
    this.statPollIntervalMs =
      Number.isFinite(Number(statPollIntervalMs)) && Number(statPollIntervalMs) > 0
        ? Number(statPollIntervalMs)
        : DEFAULT_WATCH_STAT_INTERVAL_MS;
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();

    this.rev = 1;
    this.changedAt = new Date(this.nowFn()).toISOString();
    this.kind = 'init';
    this.closed = false;
    this.usingRecursive = false;
    this.watchers = new Map();
    this.listeners = new Set();
    this.debounceTimer = null;
    this.pendingKind = null;
    this.statPollTimer = null;
    this.lastFingerprints = this.#captureBucketFingerprints();

    this.#attachWatchers();
    this.#startStatFallback();
  }

  getState() {
    return {
      rev: this.rev,
      changedAt: this.changedAt,
      kind: this.kind,
    };
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    if (this.closed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  bump(kind = 'data', { immediate = false } = {}) {
    if (this.closed) return this.getState();
    if (immediate) {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
      this.pendingKind = mergePendingKind(this.pendingKind, kind || 'data');
      this.#flushPending();
      return this.getState();
    }
    this.#scheduleBump(kind || 'data');
    return this.getState();
  }

  #attachWatchers() {
    if (this.closed) return;
    if (!fs.existsSync(this.dataDir)) return;

    if (!this.watchers.has(this.dataDir)) {
      let attached = false;
      try {
        const recursiveWatcher = fs.watch(
          this.dataDir,
          { recursive: true, persistent: false },
          (_eventType, filename) => {
            if (this.closed) return;
            const kind = filename
              ? classifyWatchKind(String(filename), 'data')
              : 'data';
            if (kind) {
              this.#scheduleBump(kind);
            }
          },
        );
        recursiveWatcher.on('error', () => {
          this.#dropWatcher(this.dataDir);
          this.usingRecursive = false;
        });
        this.watchers.set(this.dataDir, recursiveWatcher);
        this.usingRecursive = true;
        attached = true;
      } catch {
        this.usingRecursive = false;
      }

      if (!attached) {
        try {
          const rootWatcher = fs.watch(
            this.dataDir,
            { persistent: false },
            (_eventType, filename) => {
              if (this.closed) return;
              this.#attachSubdirWatchers();
              const kind = filename
                ? classifyWatchKind(String(filename), 'data')
                : 'data';
              if (kind) {
                this.#scheduleBump(kind);
              }
            },
          );
          rootWatcher.on('error', () => {
            this.#dropWatcher(this.dataDir);
          });
          this.watchers.set(this.dataDir, rootWatcher);
        } catch {
          // rely on lightweight stat fallback
        }
      }
    }

    if (!this.usingRecursive) {
      this.#attachSubdirWatchers();
    }
  }

  #attachSubdirWatchers() {
    if (this.closed || this.usingRecursive) return;
    for (const sub of WATCHED_SUBDIRS) {
      const subPath = path.join(this.dataDir, sub);
      if (this.watchers.has(subPath)) {
        if (!fs.existsSync(subPath)) {
          this.#dropWatcher(subPath);
        }
        continue;
      }
      if (!fs.existsSync(subPath)) continue;
      try {
        const subWatcher = fs.watch(
          subPath,
          { persistent: false },
          (_eventType, filename) => {
            if (this.closed) return;
            const rel = filename ? `${sub}/${String(filename)}` : sub;
            const kind = classifyWatchKind(rel, sub);
            if (kind) {
              this.#scheduleBump(kind);
            }
          },
        );
        subWatcher.on('error', () => {
          this.#dropWatcher(subPath);
        });
        this.watchers.set(subPath, subWatcher);
      } catch {
        // ignore; stat fallback covers this subdir
      }
    }
  }

  #dropWatcher(dirPath) {
    const watcher = this.watchers.get(dirPath);
    if (!watcher) return;
    this.watchers.delete(dirPath);
    try {
      watcher.close();
    } catch {
      // ignore
    }
  }

  #captureBucketFingerprints() {
    const buckets = {
      plans: [],
      workers: [],
      conversations: [],
      settings: [],
      reclaim: [],
      data: [],
    };

    if (!fs.existsSync(this.dataDir)) {
      return Object.fromEntries(Object.keys(buckets).map((k) => [k, '']));
    }

    for (const entry of safeReaddir(this.dataDir)) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (isIgnoredWatchFile(name)) continue;
      const sig = safeStatSignature(path.join(this.dataDir, name));
      if (!sig) continue;
      const bucket = classifyWatchKind(name, 'data') || 'data';
      (buckets[bucket] || buckets.data).push(`${name}=${sig}`);
    }

    for (const sub of ['plans', 'conversations']) {
      const subDir = path.join(this.dataDir, sub);
      for (const entry of safeReaddir(subDir)) {
        if (!entry.isFile()) continue;
        if (isIgnoredWatchFile(`${sub}/${entry.name}`)) continue;
        const sig = safeStatSignature(path.join(subDir, entry.name));
        if (sig) buckets[sub].push(`${entry.name}=${sig}`);
      }
    }

    const workersRoot = path.join(this.dataDir, 'workers');
    for (const planDir of safeReaddir(workersRoot)) {
      const planDirPath = path.join(workersRoot, planDir.name);
      if (planDir.isDirectory()) {
        const dirEntries = safeReaddir(planDirPath);
        if (dirEntries.length === 0) {
          buckets.workers.push(`${planDir.name}/`);
          continue;
        }
        for (const wf of dirEntries) {
          if (!wf.isFile()) continue;
          if (isIgnoredWatchFile(`workers/${planDir.name}/${wf.name}`)) continue;
          const sig = safeStatSignature(path.join(planDirPath, wf.name));
          if (sig) buckets.workers.push(`${planDir.name}/${wf.name}=${sig}`);
        }
      } else if (planDir.isFile() && !isIgnoredWatchFile(`workers/${planDir.name}`)) {
        const sig = safeStatSignature(planDirPath);
        if (sig) buckets.workers.push(`${planDir.name}=${sig}`);
      }
    }

    const result = {};
    for (const [k, list] of Object.entries(buckets)) {
      list.sort();
      result[k] = list.join('|');
    }
    return result;
  }

  #startStatFallback() {
    if (this.closed || this.statPollTimer) return;
    this.statPollTimer = setInterval(() => {
      if (this.closed) return;
      try {
        this.#attachWatchers();
        const nextFp = this.#captureBucketFingerprints();
        let changedKind = null;
        for (const key of [
          'workers',
          'plans',
          'conversations',
          'settings',
          'reclaim',
          'data',
        ]) {
          if (nextFp[key] !== this.lastFingerprints[key]) {
            changedKind = key;
            break;
          }
        }
        if (changedKind) {
          this.lastFingerprints = nextFp;
          this.#scheduleBump(changedKind);
        }
      } catch {
        // never crash sidecar on transient stat error
      }
    }, this.statPollIntervalMs);
    if (typeof this.statPollTimer.unref === 'function') {
      this.statPollTimer.unref();
    }
  }

  #scheduleBump(kind) {
    if (this.closed) return;
    this.pendingKind = mergePendingKind(this.pendingKind, kind || 'data');
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.#flushPending();
    }, this.debounceMs);
    if (typeof this.debounceTimer.unref === 'function') {
      this.debounceTimer.unref();
    }
  }

  #flushPending() {
    if (this.closed) return;
    const nextKind = this.pendingKind || 'data';
    this.pendingKind = null;
    try {
      this.lastFingerprints = this.#captureBucketFingerprints();
    } catch {
      // ignore
    }
    this.rev += 1;
    this.changedAt = new Date(this.nowFn()).toISOString();
    this.kind = nextKind;
    const payload = this.getState();
    for (const listener of [...this.listeners]) {
      try {
        listener(payload);
      } catch {
        // isolate individual SSE listener errors
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.statPollTimer) {
      clearInterval(this.statPollTimer);
      this.statPollTimer = null;
    }
    for (const dirPath of [...this.watchers.keys()]) {
      this.#dropWatcher(dirPath);
    }
    this.listeners.clear();
  }
}

function injectSidecarHead(html) {
  if (html.includes('src="/preload.js"')) {
    return html;
  }
  if (/<head(\s[^>]*)?>/i.test(html)) {
    return html.replace(
      /<head(\s[^>]*)?>/i,
      (match) => `${match}${SIDECAR_HEAD_INJECT}`,
    );
  }
  return `${SIDECAR_HEAD_INJECT}${html}`;
}

export async function createCodexSwarmSidecarBridge({
  dataDir,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  appHtmlPath,
  modelsCachePath,
  createCodexClient,
  deleteSessionFn,
  disableScheduler = true,
  nowFn,
  ownerInstanceId,
  leaseMs,
  watchDebounceMs = DEFAULT_WATCH_DEBOUNCE_MS,
  watchStatIntervalMs = DEFAULT_WATCH_STAT_INTERVAL_MS,
} = {}) {
  const resolvedPluginRoot = path.resolve(pluginRoot || DEFAULT_PLUGIN_ROOT);
  const resolvedDataDir = resolveSharedPluginDataDir(
    process.env,
    dataDir || '',
  );
  const resolvedAppHtmlPath = appHtmlPath
    ? path.resolve(appHtmlPath)
    : path.join(resolvedPluginRoot, 'ui', 'app.html');
  const sidecarInstanceId =
    String(ownerInstanceId || '').trim() ||
    `sidecar_${process.pid}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

  const serverBundle = createCodexSwarmServer({
    dataDir: resolvedDataDir,
    pluginRoot: resolvedPluginRoot,
    modelsCachePath,
    createCodexClient,
    deleteSessionFn,
    disableScheduler,
    nowFn,
    ownerInstanceId: sidecarInstanceId,
    ...(leaseMs !== undefined ? { leaseMs } : {}),
  });

  const watcher = new DataDirWatcher(resolvedDataDir, {
    debounceMs: watchDebounceMs,
    statPollIntervalMs: watchStatIntervalMs,
    nowFn,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client(
    { name: 'codex-swarm-sidecar-bridge', version: '2.7.2' },
    { capabilities: {} },
  );

  await serverBundle.server.connect(serverTransport);
  await mcpClient.connect(clientTransport);

  let closed = false;
  const closeHooks = new Set();

  function onClose(hook) {
    if (typeof hook !== 'function') return () => {};
    if (closed) {
      try {
        hook();
      } catch {
        // ignore
      }
      return () => {};
    }
    closeHooks.add(hook);
    return () => {
      closeHooks.delete(hook);
    };
  }

  function renderIndexHtml() {
    if (!resolvedAppHtmlPath || !fs.existsSync(resolvedAppHtmlPath)) {
      const err = new Error(
        `Codex Swarm UI bundle is missing at "${resolvedAppHtmlPath}". Run "npm run build:ui" to build ui/app.html.`,
      );
      err.status = 500;
      err.code = 'UI_BUNDLE_MISSING';
      throw err;
    }
    let rawHtml;
    try {
      rawHtml = fs.readFileSync(resolvedAppHtmlPath, 'utf8');
    } catch (readErr) {
      const err = new Error(
        `Failed to read Codex Swarm UI bundle at "${resolvedAppHtmlPath}": ${readErr.message}`,
      );
      err.status = 500;
      err.code = 'UI_BUNDLE_READ_ERROR';
      throw err;
    }
    if (!rawHtml.trim()) {
      const err = new Error(
        `Codex Swarm UI bundle at "${resolvedAppHtmlPath}" is empty. Run "npm run build:ui" to rebuild ui/app.html.`,
      );
      err.status = 500;
      err.code = 'UI_BUNDLE_EMPTY';
      throw err;
    }
    return injectSidecarHead(rawHtml);
  }

  async function handleToolCall({
    name,
    arguments: rawArgs = {},
    conversationId = '',
  } = {}) {
    const toolName = typeof name === 'string' ? name.trim() : '';
    if (!toolName || !UI_ALLOWED_TOOLS.has(toolName)) {
      return {
        content: [
          {
            type: 'text',
            text: `TOOL_NOT_ALLOWED: Tool "${toolName || '(empty)'}" is not permitted through the Sidecar UI bridge.`,
          },
        ],
        structuredContent: {
          errorCode: 'TOOL_NOT_ALLOWED',
          tool: toolName || null,
        },
        isError: true,
      };
    }

    if (closed) {
      return {
        content: [
          {
            type: 'text',
            text: 'Sidecar bridge is closed.',
          },
        ],
        structuredContent: {
          errorCode: 'BRIDGE_CLOSED',
        },
        isError: true,
      };
    }

    const cleanArgs =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? { ...rawArgs }
        : {};
    const trustedCid = normalizeConversationId(conversationId);
    const callParams = {
      name: toolName,
      arguments: cleanArgs,
    };
    if (trustedCid) {
      callParams._meta = { conversationId: trustedCid };
    }

    try {
      const res = await mcpClient.callTool(callParams);
      return {
        content: Array.isArray(res?.content) ? res.content : [],
        structuredContent: res?.structuredContent,
        isError: Boolean(res?.isError),
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: err?.message || String(err),
          },
        ],
        structuredContent: {
          errorCode: err?.code || 'TOOL_CALL_FAILED',
          error: err?.message || String(err),
        },
        isError: true,
      };
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const hook of [...closeHooks]) {
      try {
        hook();
      } catch {
        // ignore
      }
    }
    closeHooks.clear();
    try {
      watcher.close();
    } catch {
      // ignore
    }
    try {
      serverBundle.reclaimer.stopScheduler();
    } catch {
      // ignore
    }
    try {
      await serverBundle.runner.shutdownAll();
    } catch {
      // ignore
    }
    try {
      await mcpClient.close();
    } catch {
      // ignore
    }
    try {
      await serverBundle.server.close();
    } catch {
      // ignore
    }
    try {
      await clientTransport.close();
    } catch {
      // ignore
    }
    try {
      await serverTransport.close();
    } catch {
      // ignore
    }
  }

  return {
    dataDir: resolvedDataDir,
    pluginRoot: resolvedPluginRoot,
    ownerInstanceId: serverBundle.ownerInstanceId,
    store: serverBundle.store,
    runner: serverBundle.runner,
    server: serverBundle.server,
    watcher,
    getRev: () => watcher.getState(),
    subscribeChanges: (listener) => watcher.subscribe(listener),
    onClose,
    renderIndexHtml,
    handleToolCall,
    close,
  };
}

/**
 * Wrap a running Node `http.Server` (such as the one returned by `SidecarApp.run()`)
 * so `GET /api/events` streams real Server-Sent Events (`event: ready`,
 * `event: state-changed`, and 25s `: ping` keepalives), while all other paths
 * pass untouched to the server's existing `'request'` listeners.
 */
export function attachSseToServer(
  httpServer,
  {
    bridge,
    token = '',
    heartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
    maxClients = DEFAULT_SSE_MAX_CLIENTS,
    maxConnectionMs = DEFAULT_SSE_MAX_CONNECTION_MS,
  } = {},
) {
  if (!httpServer || typeof httpServer.on !== 'function') {
    throw new Error('attachSseToServer requires a valid Node http.Server.');
  }
  if (!bridge || typeof bridge.getRev !== 'function') {
    throw new Error('attachSseToServer requires a bridge with getRev/subscribeChanges.');
  }

  const expectedToken = String(token || '').trim();
  const pingIntervalMs =
    Number.isFinite(Number(heartbeatMs)) && Number(heartbeatMs) > 0
      ? Number(heartbeatMs)
      : DEFAULT_SSE_HEARTBEAT_MS;
  const maxClientCap =
    Number.isFinite(Number(maxClients)) && Number(maxClients) >= 1
      ? Math.floor(Number(maxClients))
      : DEFAULT_SSE_MAX_CLIENTS;
  const maxLifetimeMs =
    Number.isFinite(Number(maxConnectionMs)) && Number(maxConnectionMs) > 0
      ? Number(maxConnectionMs)
      : DEFAULT_SSE_MAX_CONNECTION_MS;
  const existingListeners = httpServer.listeners('request').slice();
  httpServer.removeAllListeners('request');

  const clients = new Set();
  let closed = false;

  const closeAllClients = () => {
    if (closed) return;
    closed = true;
    for (const client of [...clients]) {
      client.close(true);
    }
    clients.clear();
  };

  const unsubscribeBridgeClose =
    typeof bridge.onClose === 'function'
      ? bridge.onClose(closeAllClients)
      : () => {};
  httpServer.once('close', closeAllClients);

  const requestWrapper = (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      for (const listener of existingListeners) {
        listener.call(httpServer, req, res);
      }
      return;
    }

    if (req.method !== 'GET' || url.pathname !== '/api/events') {
      for (const listener of existingListeners) {
        listener.call(httpServer, req, res);
      }
      return;
    }

    if (expectedToken) {
      const rawHeader = req.headers?.['x-sidecar-token'];
      const headerToken = Array.isArray(rawHeader)
        ? String(rawHeader[0] || '')
        : String(rawHeader || '');
      const queryToken = String(url.searchParams.get('token') || '');
      const provided = headerToken || queryToken;
      if (provided !== expectedToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
    }

    if (closed) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'closing' }));
      return;
    }

    // Cap concurrent SSE streams well below Chromium's 6-socket HTTP/1.1 per-origin limit
    // by evicting the oldest client(s) first so GET / and POST /api/tool never starve.
    while (clients.size >= maxClientCap) {
      const oldest = clients.values().next().value;
      if (!oldest) break;
      oldest.close(true);
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    let clientCleaned = false;
    let pingTimer = null;
    let maxLifetimeTimer = null;
    let unsubChanges = () => {};

    const clientEntry = {
      close(endResponse = false) {
        if (clientCleaned) return;
        clientCleaned = true;
        clients.delete(clientEntry);
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (maxLifetimeTimer) {
          clearTimeout(maxLifetimeTimer);
          maxLifetimeTimer = null;
        }
        try {
          unsubChanges();
        } catch {
          // ignore
        }
        if (endResponse && !res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      },
    };
    clients.add(clientEntry);

    const safeWrite = (chunk) => {
      if (clientCleaned || res.writableEnded || res.destroyed) {
        clientEntry.close(false);
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        clientEntry.close(false);
        return false;
      }
    };

    const initial = bridge.getRev();
    safeWrite(
      `event: ready\ndata: ${JSON.stringify({
        rev: initial.rev,
        changedAt: initial.changedAt,
        kind: initial.kind,
      })}\n\n`,
    );

    if (!clientCleaned && typeof bridge.subscribeChanges === 'function') {
      unsubChanges = bridge.subscribeChanges((change) => {
        safeWrite(
          `event: state-changed\ndata: ${JSON.stringify({
            rev: change.rev,
            changedAt: change.changedAt,
            kind: change.kind,
          })}\n\n`,
        );
      });
    }

    if (!clientCleaned) {
      pingTimer = setInterval(() => {
        safeWrite(': ping\n\n');
      }, pingIntervalMs);
      if (typeof pingTimer.unref === 'function') {
        pingTimer.unref();
      }
      maxLifetimeTimer = setTimeout(() => {
        clientEntry.close(true);
      }, maxLifetimeMs);
      if (typeof maxLifetimeTimer.unref === 'function') {
        maxLifetimeTimer.unref();
      }
    }

    req.on('close', () => clientEntry.close(false));
    res.on('close', () => clientEntry.close(false));
    res.on('error', () => clientEntry.close(false));
  };

  httpServer.on('request', requestWrapper);

  return {
    close() {
      unsubscribeBridgeClose();
      closeAllClients();
    },
    getClientCount() {
      return clients.size;
    },
  };
}

async function startSidecarServer() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const dataDir = resolveSharedPluginDataDir(process.env);
  const bridge = await createCodexSwarmSidecarBridge({
    dataDir,
    pluginRoot: DEFAULT_PLUGIN_ROOT,
  });

  app.page('/', () => {
    try {
      const html = bridge.renderIndexHtml();
      return new Response(html, {
        contentType: 'text/html; charset=utf-8',
        status: 200,
      });
    } catch (err) {
      return new Response(
        String(err?.message || 'Failed to render Codex Swarm UI.'),
        {
          contentType: 'text/plain; charset=utf-8',
          status: Number(err?.status) || 500,
        },
      );
    }
  });

  app.api(
    '/api/rev',
    async () =>
      new Response(JSON.stringify(bridge.getRev()), {
        contentType: 'application/json',
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
      }),
    'GET',
  );

  app.api(
    '/api/tool',
    async (data = {}) => {
      const name = typeof data?.name === 'string' ? data.name : '';
      const args =
        data?.arguments &&
        typeof data.arguments === 'object' &&
        !Array.isArray(data.arguments)
          ? data.arguments
          : {};
      const headerCid =
        data?.headers?.['x-conversation-id'] ||
        data?.headers?.['X-Conversation-Id'] ||
        '';
      const conversationId = normalizeConversationId(
        data?.conversationId || headerCid || app.config?.conversationId || '',
      );
      const result = await bridge.handleToolCall({
        name,
        arguments: args,
        conversationId,
      });
      if (
        result.isError &&
        result.structuredContent?.errorCode === 'TOOL_NOT_ALLOWED'
      ) {
        return new Response(JSON.stringify(result), {
          contentType: 'application/json',
          status: 403,
        });
      }
      return result;
    },
    'POST',
  );

  let sseHandle = null;
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      sseHandle?.close();
    } catch {
      // ignore
    }
    Promise.allSettled([app.close(), bridge.close()]).finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const httpServer = await app.run();
  sseHandle = attachSseToServer(httpServer, {
    bridge,
    token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  startSidecarServer().catch((err) => {
    console.error('[codex-swarm-sidecar] fatal:', err);
    process.exit(1);
  });
}
