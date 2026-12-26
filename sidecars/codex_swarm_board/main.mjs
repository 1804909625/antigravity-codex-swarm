import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { resolveSharedPluginDataDir } from '../../src/data-dir.mjs';
import { createCodexSwarmServer } from '../../src/server.mjs';
import {
  getWorkerWakeSignature,
  isProcessAlive,
  isWorkerLeaseAlive,
  normalizeConversationId,
  TERMINAL_WORKER_STATUSES,
} from '../../src/store.mjs';

export { resolveSharedPluginDataDir };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const bootId = crypto.randomUUID();

const SIDECAR_HEAD_INJECT =
  '<script src="/preload.js"></script><meta name="codex-swarm-surface" content="sidecar-aux-pane">';

const DEFAULT_WATCH_DEBOUNCE_MS = 100;
const DEFAULT_WATCH_STAT_INTERVAL_MS = 1000;
const DEFAULT_SSE_HEARTBEAT_MS = 25_000;
const DEFAULT_SSE_MAX_CLIENTS = 2;
const DEFAULT_SSE_MAX_CONNECTION_MS = 45_000;
const DEFAULT_SIDECAR_HEARTBEAT_MS = 10_000;
const DEFAULT_AUTOWAKE_SCAN_MS = 2_000;
const DEFAULT_AUTOWAKE_MAX_ATTEMPTS = 3;
const DEFAULT_AUTOWAKE_RETRY_DELAYS_MS = [2_000, 5_000, 15_000];
const DEFAULT_AUTOWAKE_MAX_ARMED_AGE_MS = 24 * 60 * 60 * 1000;
const WATCHED_SUBDIRS = ['plans', 'workers', 'conversations'];

export const UI_ALLOWED_TOOLS = new Set([
  'app_get_dashboard_state',
  'app_refresh_codex_status',
  'app_get_plan_status',
  'app_retry_auto_wake',
  'app_archive_worker',
  'codex_plan_add_workers',
  'codex_swarm_run',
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
  if (norm.toLowerCase() === 'sidecar-heartbeat.json') return true;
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
    if (st.isDirectory()) return 'dir';
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

/**
 * Watches the shared Codex Swarm data directory (root + plans/workers/conversations)
 * using recursive/lazy `fs.watch` + lightweight mtime/size stat fallback, debouncing
 * bursts (~100ms) into a revision stream that is monotonic within each boot.
 */
export class DataDirWatcher {
  constructor(
    dataDir,
    {
      debounceMs = DEFAULT_WATCH_DEBOUNCE_MS,
      statPollIntervalMs,
      recursiveStatPollIntervalMs = 5000,
      resolvePlanConversations = null,
      resolveConversationScope = null,
      nowFn = null,
    } = {},
  ) {
    this.dataDir = path.resolve(dataDir);
    this.debounceMs =
      Number.isFinite(Number(debounceMs)) && Number(debounceMs) >= 0
        ? Number(debounceMs)
        : DEFAULT_WATCH_DEBOUNCE_MS;
    this.resolvePlanConversations = resolvePlanConversations;
    this.resolveConversationScope = resolveConversationScope;
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();

    this.rev = 1;
    this.globalBroadcastRev = 1;
    this.conversationRevs = new Map();
    this.pendingScopeGlobal = false;
    this.pendingConversationIds = new Set();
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
    const pollMs = Number(
      statPollIntervalMs === undefined && this.usingRecursive
        ? recursiveStatPollIntervalMs
        : statPollIntervalMs,
    );
    this.statPollIntervalMs =
      Number.isFinite(pollMs) && pollMs > 0 ? pollMs : DEFAULT_WATCH_STAT_INTERVAL_MS;
    this.#startStatFallback();
  }

  getState() {
    return {
      rev: this.rev,
      bootId,
      changedAt: this.changedAt,
      kind: this.kind,
    };
  }

  getStateForConversation(conversationId = '') {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return this.getState();
    return {
      ...this.getState(),
      rev: this.globalBroadcastRev + (this.conversationRevs.get(cid) || 0),
      globalRev: this.rev,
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

  bump(kind = 'data', { immediate = false, conversationIds } = {}) {
    if (this.closed) return this.getState();
    const ids = conversationIds?.map(normalizeConversationId).filter(Boolean);
    if (ids?.length) {
      for (const cid of ids) this.pendingConversationIds.add(cid);
    } else {
      this.pendingScopeGlobal = true;
    }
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

  #resolveFileScope(rel) {
    try {
      const plan = /^plans\/([^/]+)\.json$/.exec(rel) || /^workers\/([^/]+)(?:\/|$)/.exec(rel);
      if (plan) return this.resolvePlanConversations?.(plan[1]);
      const conversation = /^conversations\/([^/]+)\.json$/.exec(rel);
      if (conversation) {
        const cid = conversation[1];
        return this.resolveConversationScope ? this.resolveConversationScope(cid) : [cid];
      }
    } catch {
      // A deleted or unreadable record without a known owner must reach everyone.
    }
    return null;
  }

  #onWatchEvent(eventType, filename, fallbackKind = 'data') {
    if (this.closed) return;
    const rel = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
    // Windows also reports parent directory mtime changes for atomic file writes.
    if (eventType === 'change' && WATCHED_SUBDIRS.includes(rel)) return;
    const kind = classifyWatchKind(rel, fallbackKind);
    if (!kind) return;
    if (!rel) {
      // A native event overflow loses filenames. Don't replay this broadcast at the next poll.
      this.lastFingerprints = this.#captureBucketFingerprints();
    } else if (!WATCHED_SUBDIRS.includes(rel)) {
      const sig = safeStatSignature(path.join(this.dataDir, rel));
      if (sig) this.lastFingerprints[kind].set(rel, sig);
      else this.lastFingerprints[kind].delete(rel);
    }
    this.bump(kind, { conversationIds: this.#resolveFileScope(rel) });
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
          (eventType, filename) => this.#onWatchEvent(eventType, filename),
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
            (eventType, filename) => {
              if (this.closed) return;
              this.#attachSubdirWatchers();
              this.#onWatchEvent(eventType, filename);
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
          (eventType, filename) =>
            this.#onWatchEvent(eventType, filename ? `${sub}/${filename}` : '', sub),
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
      workers: new Map(),
      plans: new Map(),
      conversations: new Map(),
      settings: new Map(),
      reclaim: new Map(),
      data: new Map(),
    };

    if (!fs.existsSync(this.dataDir)) return buckets;

    for (const entry of safeReaddir(this.dataDir)) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (isIgnoredWatchFile(name)) continue;
      const sig = safeStatSignature(path.join(this.dataDir, name));
      if (!sig) continue;
      const bucket = classifyWatchKind(name, 'data') || 'data';
      buckets[bucket].set(name, sig);
    }

    for (const sub of ['plans', 'conversations']) {
      const subDir = path.join(this.dataDir, sub);
      for (const entry of safeReaddir(subDir)) {
        if (!entry.isFile()) continue;
        if (isIgnoredWatchFile(`${sub}/${entry.name}`)) continue;
        const sig = safeStatSignature(path.join(subDir, entry.name));
        if (sig) buckets[sub].set(`${sub}/${entry.name}`, sig);
      }
    }

    const workersRoot = path.join(this.dataDir, 'workers');
    for (const planDir of safeReaddir(workersRoot)) {
      const planDirPath = path.join(workersRoot, planDir.name);
      const rel = `workers/${planDir.name}`;
      if (planDir.isDirectory()) {
        buckets.workers.set(rel, 'dir');
        for (const wf of safeReaddir(planDirPath)) {
          if (!wf.isFile()) continue;
          if (isIgnoredWatchFile(`${rel}/${wf.name}`)) continue;
          const sig = safeStatSignature(path.join(planDirPath, wf.name));
          if (sig) buckets.workers.set(`${rel}/${wf.name}`, sig);
        }
      } else if (planDir.isFile() && !isIgnoredWatchFile(rel)) {
        const sig = safeStatSignature(planDirPath);
        if (sig) buckets.workers.set(rel, sig);
      }
    }

    return buckets;
  }

  #startStatFallback() {
    if (this.closed || this.statPollTimer) return;
    this.statPollTimer = setInterval(() => {
      if (this.closed) return;
      try {
        this.#attachWatchers();
        const nextFp = this.#captureBucketFingerprints();
        for (const [kind, files] of Object.entries(nextFp)) {
          const prev = this.lastFingerprints[kind];
          for (const [rel, sig] of files) {
            if (prev.get(rel) !== sig) {
              this.bump(kind, { conversationIds: this.#resolveFileScope(rel) });
            }
          }
          for (const rel of prev.keys()) {
            if (!files.has(rel)) {
              this.bump(kind, { conversationIds: this.#resolveFileScope(rel) });
            }
          }
        }
        this.lastFingerprints = nextFp;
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
    this.rev += 1;
    if (this.pendingScopeGlobal || !this.pendingConversationIds.size) {
      this.globalBroadcastRev += 1;
    } else {
      for (const cid of this.pendingConversationIds) {
        this.conversationRevs.set(cid, (this.conversationRevs.get(cid) || 0) + 1);
      }
    }
    this.pendingScopeGlobal = false;
    this.pendingConversationIds.clear();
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

function extractProjectIdFromMetadata(raw) {
  if (!raw || typeof raw !== 'object') return '';
  const metaEvent =
    raw?.response?.conversationMetadata ||
    raw?.response?.conversation_metadata ||
    raw?.payload?.conversationMetadata ||
    raw?.payload?.conversation_metadata ||
    raw?.conversationMetadata ||
    raw?.conversation_metadata ||
    null;
  const meta = metaEvent?.metadata || raw?.metadata || null;
  const pid = meta?.projectId || meta?.project_id || '';
  return typeof pid === 'string' ? pid.trim() : '';
}

function formatWorkerStatusLabel(status, isEn) {
  const s = String(status || '').trim();
  if (isEn) {
    if (s === 'completed') return 'completed';
    if (s === 'failed') return 'failed';
    if (s === 'cancelled') return 'stopped';
    if (s === 'interrupted') return 'interrupted';
    return s || 'updated';
  }
  if (s === 'completed') return '已完成';
  if (s === 'failed') return '失败';
  if (s === 'cancelled') return '已停止';
  if (s === 'interrupted') return '已中断';
  return s || '已更新';
}

export function formatPlanAutoWakeMessage(
  plan,
  workerStates = [],
  locale = 'zh-CN',
  { changedWorkers = [], newlyWarned = [], allSettled = true, settings } = {},
) {
  const isEn = String(locale || '').toLowerCase().startsWith('en');
  const workers = Array.isArray(plan?.workers) ? plan.workers : [];
  const byName = new Map(
    (Array.isArray(workerStates) ? workerStates : []).map((s) => [s.workerName, s]),
  );
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let interrupted = 0;
  let active = 0;
  for (const w of workers) {
    const st = byName.get(w.name);
    const status = String(st?.status || '').trim();
    if (status === 'completed') completed++;
    else if (status === 'failed') failed++;
    else if (status === 'cancelled') cancelled++;
    else if (status === 'interrupted') interrupted++;
    else active++;
  }
  const total = workers.length || workerStates.length;
  const title = String(plan?.swarmTitle || plan?.id || 'Codex Swarm').trim();
  const changedList = (Array.isArray(changedWorkers) ? changedWorkers : [])
    .filter((c) => c && c.workerName)
    .map((c) => `@${c.workerName} ${formatWorkerStatusLabel(c.status, isEn)}`);
  const nextStage = isEn
    ? 'Use codex_plan_add_workers for extra workers during a run. Use codex_plan_create for a new stage after all workers settle. Never use native invoke_subagent, swarm, or run_workflow for this work or write production code as coordinator.'
    : '运行中增派请用 codex_plan_add_workers，全部结束后再用 codex_plan_create 开启下一阶段。严禁改用原生 invoke_subagent、swarm 或 run_workflow，也严禁主控直接编写生产代码。';
  const settingsLine = settings
    ? `${isEn ? 'Current conversation settings' : '当前会话生效设置'} · approval=${settings.defaultApprovalMode}, selection=${settings.modelSelectionMode}, model=${settings.defaultCodexModel}, effort=${settings.defaultCodexEffort}`
    : (isEn ? 'Current conversation settings are unavailable.' : '当前会话设置暂不可用。');
  let footer = `\n${nextStage}\n${settingsLine}`;

  if (newlyWarned.length) {
    const lines = [isEn
      ? '⚠️ Run warning (process still running, not stopped)'
      : '⚠️ 运行巡检预警（进程仍在运行，未中止）'];
    for (const { kind, workerName, runMin, idleMin, activity } of newlyWarned) {
      const commandIdle = kind === 'cmd_idle';
      lines.push(isEn
        ? `@${workerName} · ${commandIdle ? 'Silent command' : 'Long-running turn'} · running ${runMin} min · idle ${idleMin} min · ${activity}`
        : `@${workerName} · ${commandIdle ? '本地命令长静默' : '单轮超长运行'} · 已运行 ${runMin} 分钟 · 静默 ${idleMin} 分钟 · ${activity}`);
    }
    lines.push(isEn
      ? `Call codex_worker_status{planId: "${plan.id}"} now to check progress and decide whether to keep waiting or stop the worker via codex_worker_stop.`
      : `请立即调用 codex_worker_status{planId: "${plan.id}"} 核查进展，决定继续等待或用 codex_worker_stop 停止该子代理。`);
    footer = `\n${lines.join('\n')}${footer}`;
    if (!changedList.length) return `Codex Swarm · ${title}${footer}`;
  }

  if (!allSettled) {
    if (isEn) {
      const parts = [`${completed}/${total} completed`];
      if (failed > 0) parts.push(`${failed} failed`);
      if (cancelled > 0) parts.push(`${cancelled} stopped`);
      if (interrupted > 0) parts.push(`${interrupted} interrupted`);
      parts.push(`${active} still running`);
      const changedText = changedList.length > 0 ? ` | changed: ${changedList.join(', ')}` : '';
      return `Codex Swarm worker state changed (planId: ${plan.id} | ${title}${changedText} | ${parts.join(', ')}). Call codex_worker_status{planId: "${plan.id}"} now to inspect the update, handle any failure (or retry via codex_worker_send if appropriate), report brief progress to the user, and END YOUR TURN IMMEDIATELY (do NOT loop codex_swarm_wait) — Sidecar will automatically wake you on the next worker state change.${footer}`;
    }
    const parts = [`完成 ${completed}/${total}`];
    if (failed > 0) parts.push(`失败 ${failed}`);
    if (cancelled > 0) parts.push(`已停止 ${cancelled}`);
    if (interrupted > 0) parts.push(`已中断 ${interrupted}`);
    parts.push(`仍有 ${active} 个运行中`);
    const changedText = changedList.length > 0 ? `｜本次变更：${changedList.join('、')}` : '';
    return `Codex Swarm 子代理状态变更（planId: ${plan.id}｜${title}${changedText}｜进度：${parts.join('，')}）。请调用 codex_worker_status{planId: "${plan.id}"} 检查最新结果，处理异常（如需要可用 codex_worker_send 追问/重试）并向用户简短汇报进度，然后立即结束本轮（禁止循环调用 codex_swarm_wait），等待其余子代理状态变更自动唤醒。${footer}`;
  }

  if (isEn) {
    const parts = [`${completed}/${total} completed`];
    if (failed > 0) parts.push(`${failed} failed`);
    if (cancelled > 0) parts.push(`${cancelled} stopped`);
    if (interrupted > 0) parts.push(`${interrupted} interrupted`);
    const changedText = changedList.length > 0 ? ` | latest: ${changedList.join(', ')}` : '';
    return `Codex Swarm plan settled (planId: ${plan.id} | ${title}${changedText} | ${parts.join(', ')}). Call codex_worker_status{planId: "${plan.id}"} now to read all worker outputs, verify/integrate any worktrees, and deliver the final summary.${footer}`;
  }
  const parts = [`完成 ${completed}/${total}`];
  if (failed > 0) parts.push(`失败 ${failed}`);
  if (cancelled > 0) parts.push(`已停止 ${cancelled}`);
  if (interrupted > 0) parts.push(`已中断 ${interrupted}`);
  const changedText = changedList.length > 0 ? `｜本次变更：${changedList.join('、')}` : '';
  return `Codex Swarm 子代理已全部结束（planId: ${plan.id}｜${title}${changedText}｜汇总：${parts.join('，')}）。请立即调用 codex_worker_status{planId: "${plan.id}"} 读取全部子代理结果，完成验证与 worktree 合并（如有）并向用户汇总交付。${footer}`;
}

/**
 * Watches armed plans via DataDirWatcher + lightweight periodic fallback and
 * automatically wakes the owning Antigravity conversation via `SidecarApp.sendMessage()`
 * whenever any worker transitions to a terminal state (completed/failed/cancelled/interrupted)
 * and disarms once every worker in the plan has settled (zero main-agent polling turns).
 */
export class PlanAutoWakeManager {
  constructor({
    store,
    watcher,
    sendMessageFn,
    getConversationMetadataFn = null,
    nowFn = null,
    scanIntervalMs = DEFAULT_AUTOWAKE_SCAN_MS,
    retryDelaysMs = DEFAULT_AUTOWAKE_RETRY_DELAYS_MS,
    maxAttempts = DEFAULT_AUTOWAKE_MAX_ATTEMPTS,
    maxArmedAgeMs = DEFAULT_AUTOWAKE_MAX_ARMED_AGE_MS,
    cmdIdleWarnMs,
    longRunWarnMs,
    leaseMs,
    deliveryLeaseMs = 15_000,
    deliveryRenewIntervalMs = 5_000,
  } = {}) {
    this.store = store;
    this.watcher = watcher;
    this.sendMessageFn = sendMessageFn;
    this.getConversationMetadataFn = getConversationMetadataFn;
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
    this.scanIntervalMs =
      Number.isFinite(Number(scanIntervalMs)) && Number(scanIntervalMs) > 0
        ? Number(scanIntervalMs)
        : DEFAULT_AUTOWAKE_SCAN_MS;
    this.retryDelaysMs =
      Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
        ? retryDelaysMs
        : DEFAULT_AUTOWAKE_RETRY_DELAYS_MS;
    this.maxAttempts =
      Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) >= 1
        ? Math.floor(Number(maxAttempts))
        : DEFAULT_AUTOWAKE_MAX_ATTEMPTS;
    this.maxArmedAgeMs =
      Number.isFinite(Number(maxArmedAgeMs)) && Number(maxArmedAgeMs) > 0
        ? Number(maxArmedAgeMs)
        : DEFAULT_AUTOWAKE_MAX_ARMED_AGE_MS;
    this.leaseMs = leaseMs;
    this.cmdIdleWarnMs = cmdIdleWarnMs;
    this.longRunWarnMs = longRunWarnMs;
    this.localWarnings = new Map();
    this.deliveryLeaseMs =
      Number.isFinite(Number(deliveryLeaseMs)) && Number(deliveryLeaseMs) >= 1000
        ? Number(deliveryLeaseMs)
        : 15_000;
    this.deliveryRenewIntervalMs =
      Number.isFinite(Number(deliveryRenewIntervalMs)) &&
      Number(deliveryRenewIntervalMs) >= 50
        ? Number(deliveryRenewIntervalMs)
        : 5_000;

    this.ownerId = `sidecar_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
    this.closed = false;
    this.closePromise = null;
    this.hasPotentialArmedPlan = true;
    this.inFlightPlans = new Set();
    this.inFlightPromises = new Map();
    this.pendingAckByPlan = new Map();
    this.rescanAfterFlight = new Set();
    this.retryNotBefore = new Map();
    this.projectIdCache = new Map();
    this.scanDebounceTimer = null;
    this.scanIntervalTimer = null;
    this.retryTimers = new Map();
    this.unsubWatcher =
      watcher && typeof watcher.subscribe === 'function'
        ? watcher.subscribe(() => {
            this.hasPotentialArmedPlan = true;
            this.scheduleScan(120);
          })
        : () => {};

    this.scanIntervalTimer = setInterval(() => {
      if (
        !this.closed &&
        (this.hasPotentialArmedPlan ||
          this.retryNotBefore.size > 0 ||
          this.pendingAckByPlan.size > 0)
      ) {
        this.scanNow().catch(() => {});
      }
    }, this.scanIntervalMs);
    if (typeof this.scanIntervalTimer.unref === 'function') {
      this.scanIntervalTimer.unref();
    }
    this.scheduleScan(150);
  }

  scheduleScan(delayMs = 120) {
    if (this.closed || this.scanDebounceTimer) return;
    this.scanDebounceTimer = setTimeout(() => {
      this.scanDebounceTimer = null;
      if (!this.closed) {
        this.scanNow().catch(() => {});
      }
    }, Math.max(0, Number(delayMs) || 0));
    if (typeof this.scanDebounceTimer.unref === 'function') {
      this.scanDebounceTimer.unref();
    }
  }

  #recoverDeadWorkerIfNeeded(planId, st, nowMs) {
    if (!st || (st.status !== 'running' && st.status !== 'stopping')) {
      return st;
    }
    if (
      isWorkerLeaseAlive(st, {
        ...(this.leaseMs !== undefined ? { leaseMs: this.leaseMs } : {}),
        nowMs,
      })
    ) {
      return st;
    }
    if (!st.ownerPid || isProcessAlive(st.ownerPid)) {
      return st;
    }
    try {
      let recovered = st;
      this.store.withWorkerLock(
        planId,
        st.workerName,
        () => {
          const fresh = this.store.getWorkerState(planId, st.workerName);
          if (!fresh || (fresh.status !== 'running' && fresh.status !== 'stopping')) {
            recovered = fresh || st;
            return;
          }
          if (
            isWorkerLeaseAlive(fresh, {
              ...(this.leaseMs !== undefined ? { leaseMs: this.leaseMs } : {}),
              nowMs: this.nowFn(),
            }) ||
            !fresh.ownerPid ||
            isProcessAlive(fresh.ownerPid)
          ) {
            recovered = fresh;
            return;
          }
          const nowIso = new Date(this.nowFn()).toISOString();
          const nextRev =
            (Number.isInteger(fresh.timelineRev) ? fresh.timelineRev : 0) + 1;
          const recentEvents = Array.isArray(fresh.recentEvents)
            ? fresh.recentEvents.slice(-39)
            : [];
          recentEvents.push({
            ts: nowIso,
            updatedAt: nowIso,
            rev: nextRev,
            type: 'interrupted',
            text: `Worker lease expired and owner process (pid ${fresh.ownerPid}) is no longer running`,
          });
          recovered = this.store.upsertWorkerState(planId, st.workerName, {
            status: 'interrupted',
            ownerInstanceId: null,
            ownerPid: null,
            heartbeatAt: null,
            runId: null,
            activeTurnId: null,
            stopRequestedAt: null,
            stopRequestedBy: null,
            stopRequestedRunId: null,
            currentActivity: 'Interrupted (owner process exited)',
            error:
              fresh.error ||
              `Worker interrupted after owner process (pid ${fresh.ownerPid}) exited unexpectedly.`,
            recentEvents,
            timelineRev: nextRev,
            finishedAt: fresh.finishedAt || nowIso,
            interruptedAt: nowIso,
          });
        },
        { timeoutMs: 400 },
      );
      return recovered;
    } catch {
      return st;
    }
  }

  async #resolveProjectId(plan) {
    if (typeof this.getConversationMetadataFn !== 'function') return '';
    const ids = [plan.conversationId, plan.parentConversationId].map(normalizeConversationId);
    for (const cid of new Set(ids)) {
      if (!cid) continue;
      if (this.projectIdCache.has(cid)) return this.projectIdCache.get(cid);
      try {
        const pid = extractProjectIdFromMetadata(await this.getConversationMetadataFn(cid));
        if (!pid) continue;
        this.projectIdCache.set(cid, pid);
        if (this.projectIdCache.size > 64) {
          const oldest = this.projectIdCache.keys().next().value;
          if (oldest) this.projectIdCache.delete(oldest);
        }
        return pid;
      } catch {
        // A /btw conversation can have metadata only on its parent.
      }
    }
    return '';
  }

  #isPlanStillArmedForGeneration(plan, expectedGen) {
    const aw = plan?.autoWake;
    return Boolean(
      plan &&
        plan.status === 'launched' &&
        aw &&
        aw.armed === true &&
        aw.generation === expectedGen &&
        (Number.isInteger(aw.triggeredGeneration) ? aw.triggeredGeneration : 0) <
          expectedGen,
    );
  }

  #collectPlanWakeDelta(plan, nowMs) {
    const workers = Array.isArray(plan?.workers) ? plan.workers : [];
    if (workers.length === 0) return null;

    let rawStates = [];
    try {
      rawStates = this.store.listWorkerStates(plan.id);
    } catch {
      return null;
    }
    const stateMap = new Map(rawStates.map((s) => [s.workerName, s]));
    let settings;
    try {
      settings = this.store.getEffectiveSettings(plan.conversationId, { strict: true }).settings;
    } catch {
      // Keep inspecting the run with default thresholds if settings are unavailable.
    }
    const cmdIdleWarnMs = this.cmdIdleWarnMs ?? (settings?.workerCmdIdleWarnMin ?? 15) * 60_000;
    const longRunWarnMs = this.longRunWarnMs ?? (settings?.workerLongRunWarnMin ?? 25) * 60_000;
    const notifiedWarnings = plan.autoWake?.notifiedWarnings || {};
    const localWarnings = this.localWarnings.get(plan.id);
    const notifiedWorkers =
      plan.autoWake?.notifiedWorkers && typeof plan.autoWake.notifiedWorkers === 'object'
        ? plan.autoWake.notifiedWorkers
        : {};
    let allSettled = true;
    const allStates = [];
    const newlyChanged = [];
    const newlyWarned = [];
    const notifiedWorkersPatch = {};

    for (const w of workers) {
      let st = stateMap.get(w.name) || null;
      if (st && (st.status === 'running' || st.status === 'stopping')) {
        st = this.#recoverDeadWorkerIfNeeded(plan.id, st, nowMs);
      }
      if (st) {
        allStates.push(st);
      }
      if (st?.status === 'running') {
        const lastEventMs = Date.parse(st.lastEventAt || st.turnStartedAt || st.startedAt || '');
        const turnStartedMs = Date.parse(st.turnStartedAt || st.startedAt || '');
        const turnKey = st.activeTurnId || st.runId || st.turnStartedAt || '1';
        const minutesSince = (ms) => Number.isFinite(ms) ? Math.max(0, Math.floor((nowMs - ms) / 60_000)) : '—';
        const warn = (kind) => {
          const key = `${kind}:${w.name}:${turnKey}`;
          if (Object.hasOwn(notifiedWarnings, key) || localWarnings?.has(key)) return;
          newlyWarned.push({
            key, kind, workerName: w.name,
            runMin: minutesSince(turnStartedMs),
            idleMin: minutesSince(lastEventMs),
            activity: String(st.currentActivity || st.currentCommand || '—').replace(/\s+/g, ' ').slice(0, 200),
          });
        };
        if (st.inCommand === true && cmdIdleWarnMs > 0 && Number.isFinite(lastEventMs) && nowMs - lastEventMs >= cmdIdleWarnMs) {
          warn('cmd_idle');
        }
        if (longRunWarnMs > 0 && Number.isFinite(turnStartedMs) && nowMs - turnStartedMs >= longRunWarnMs) {
          warn('long_run');
        }
      }
      const sig = getWorkerWakeSignature(st);
      if (!sig) {
        allSettled = false;
        continue;
      }
      if (notifiedWorkers[w.name] !== sig) {
        newlyChanged.push({
          workerName: w.name,
          status: st.status,
          signature: sig,
          state: st,
        });
        notifiedWorkersPatch[w.name] = sig;
      }
    }

    const warningKeys = newlyWarned.map((warning) => warning.key);
    const deltaKey = `${allSettled ? 'settled' : 'progress'}|${newlyChanged
      .map((c) => `${c.workerName}=${c.signature}`).concat(warningKeys)
      .sort()
      .join(';')}`;
    const hasUpdates = newlyChanged.length > 0 || newlyWarned.length > 0;
    return { allStates, newlyChanged, newlyWarned, warningKeys, hasUpdates, notifiedWorkersPatch, allSettled, deltaKey, settings };
  }

  #clearPendingAckEntry(planId) {
    const pending = this.pendingAckByPlan.get(planId);
    if (pending?.renewTimer) {
      clearInterval(pending.renewTimer);
      pending.renewTimer = null;
    }
    this.pendingAckByPlan.delete(planId);
  }

  #ackWake(planId, gen, { warningKeys, notifiedWorkersPatch, allSettled, deltaKey }, nowMs) {
    const ownerId = this.ownerId;
    if (warningKeys.length && typeof this.store.recordPlanAutoWakeWarning !== 'function') {
      // Older stores have no warning ledger. Deduplicate locally for this run.
      const seen = this.localWarnings.get(planId) || new Set();
      for (const key of warningKeys) seen.add(key);
      this.localWarnings.set(planId, seen);
    } else if (warningKeys.length && !Object.keys(notifiedWorkersPatch).length) {
      return this.store.recordPlanAutoWakeWarning(planId, gen, warningKeys, { nowMs, ownerId });
    }
    // Record mixed state changes and warnings atomically under the same lease.
    this.store.recordPlanAutoWakeAttempt(planId, gen, {
      ok: true, maxAttempts: this.maxAttempts, nowMs,
      notifiedWorkersPatch, warningKeys, allSettled, deltaKey, ownerId,
    });
    if (allSettled) this.localWarnings.delete(planId);
  }

  #flushPendingAcks(nowMs) {
    for (const [planId, pending] of [...this.pendingAckByPlan.entries()]) {
      try {
        this.#ackWake(planId, pending.gen, pending, nowMs);
        this.#clearPendingAckEntry(planId);
      } catch {
        // R7: Keep lease renewed while ack write is pending so another Sidecar cannot
        // claim an expired lease and duplicate-send the already-delivered wake!
        try {
          const curPlan = this.store.getPlan(planId);
          if (
            !curPlan ||
            curPlan.autoWake?.armed !== true ||
            curPlan.autoWake?.generation !== pending.gen
          ) {
            this.#clearPendingAckEntry(planId);
            continue;
          }
        } catch {
          // ignore read error while retrying ack
        }
        try {
          this.store.renewPlanAutoWakeDelivery?.(
            planId,
            pending.gen,
            this.ownerId,
            {
              leaseMs: this.deliveryLeaseMs,
              nowMs,
            },
          );
        } catch {
          // ignore transient lease renewal error
        }
        if (!this.closed) {
          this.scheduleScan(Math.min(500, this.deliveryRenewIntervalMs));
        }
      }
    }
  }

  async scanNow() {
    if (this.closed || typeof this.sendMessageFn !== 'function') return [];
    const nowMs = this.nowFn();
    if (this.pendingAckByPlan.size > 0) {
      this.#flushPendingAcks(nowMs);
    }
    let plans = [];
    try {
      plans =
        typeof this.store.listArmedAutoWakePlans === 'function'
          ? this.store.listArmedAutoWakePlans()
          : this.store.listAllPlans();
    } catch {
      return [];
    }
    const tasks = [];
    let sawArmedPlan = false;

    for (const plan of plans) {
      if (!plan || plan.status !== 'launched') continue;
      const aw = plan.autoWake;
      if (!aw || aw.armed !== true) continue;
      const gen = Number.isInteger(aw.generation) ? aw.generation : 1;
      const triggeredGen = Number.isInteger(aw.triggeredGeneration)
        ? aw.triggeredGeneration
        : 0;
      if (triggeredGen >= gen) continue;
      sawArmedPlan = true;

      if (this.pendingAckByPlan.has(plan.id)) {
        // Already delivered to host; wait for ledger ack retry to succeed without duplicate send!
        continue;
      }

      const cid = normalizeConversationId(plan.conversationId);
      if (!cid) {
        try {
          this.store.disarmPlanAutoWake(plan.id, 'missing_conversation_id', { nowMs });
        } catch {
          // ignore
        }
        continue;
      }

      const armedAtMs = Date.parse(aw.armedAt || plan.launchedAt || '');
      if (Number.isFinite(armedAtMs) && nowMs - armedAtMs > this.maxArmedAgeMs) {
        try {
          this.store.disarmPlanAutoWake(plan.id, 'expired', { nowMs });
        } catch {
          // ignore
        }
        continue;
      }

      if (this.inFlightPlans.has(plan.id)) {
        this.rescanAfterFlight.add(plan.id);
        continue;
      }
      const retryAt = this.retryNotBefore.get(plan.id) || 0;
      if (retryAt > nowMs) continue;

      const delta = this.#collectPlanWakeDelta(plan, nowMs);
      if (!delta) continue;
      if (!delta.hasUpdates) {
        if (delta.allSettled) {
          // Every worker's exact current terminal signature was already notified;
          // cleanly disarm without sending a duplicate wake.
          try {
            this.store.recordPlanAutoWakeAttempt(plan.id, gen, {
              ok: true,
              allSettled: true,
              nowMs,
            });
          } catch {
            // ignore
          }
        }
        continue;
      }
      // V7: Skip retrying an exhausted intermediate progress delta while staying armed
      // for any new worker state change or final settlement!
      if (!delta.allSettled && aw.suppressedDeltaKey && aw.suppressedDeltaKey === delta.deltaKey) {
        continue;
      }

      tasks.push(this.#deliverWake(plan.id, gen, cid));
    }

    if (
      !sawArmedPlan &&
      this.inFlightPlans.size === 0 &&
      this.retryNotBefore.size === 0 &&
      this.pendingAckByPlan.size === 0
    ) {
      this.hasPotentialArmedPlan = false;
    }

    if (tasks.length === 0) return [];
    return Promise.allSettled(tasks);
  }

  #deliverWake(planId, expectedGen, cid) {
    if (this.closed || this.inFlightPlans.has(planId)) return Promise.resolve();
    this.inFlightPlans.add(planId);
    let run = null;
    run = (async () => {
      let claimedLease = false;
      let activeDelta = null;
      let renewTimer = null;
      let handedOffRenewTimer = false;
      try {
        // Re-read fresh plan before async projectId lookup
        const freshPlan = this.store.getPlan(planId);
        if (!this.#isPlanStillArmedForGeneration(freshPlan, expectedGen)) {
          return;
        }
        const initialDelta = this.#collectPlanWakeDelta(freshPlan, this.nowFn());
        if (!initialDelta?.hasUpdates) {
          return;
        }

        const projectId = await this.#resolveProjectId(freshPlan);
        if (this.closed) return;

        // Re-verify persisted armed/generation state and recompute live worker delta
        // AFTER async metadata lookup right before sendMessageFn (prevents B8 races
        // and coalesces any sibling worker that finished during the lookup).
        const preSendPlan = this.store.getPlan(planId);
        if (!this.#isPlanStillArmedForGeneration(preSendPlan, expectedGen)) {
          return;
        }
        const delta = this.#collectPlanWakeDelta(preSendPlan, this.nowFn());
        if (!delta?.hasUpdates) {
          if (delta?.allSettled) {
            try {
              this.store.recordPlanAutoWakeAttempt(planId, expectedGen, {
                ok: true,
                allSettled: true,
                nowMs: this.nowFn(),
                ownerId: this.ownerId,
              });
            } catch {
              // ignore transient lock error during no-op settlement disarm
            }
          }
          return;
        }
        if (
          !delta.allSettled &&
          preSendPlan.autoWake?.suppressedDeltaKey &&
          preSendPlan.autoWake.suppressedDeltaKey === delta.deltaKey
        ) {
          return;
        }
        activeDelta = delta;

        // V13 + D7: Acquire persisted cross-process delivery lease in its own try/catch
        // right before sendMessageFn so lock/claim errors NEVER enter send-failure handling
        // and NEVER clear another Sidecar's active lease!
        if (typeof this.store.claimPlanAutoWakeDelivery === 'function') {
          let claim;
          try {
            claim = this.store.claimPlanAutoWakeDelivery(planId, expectedGen, {
              ownerId: this.ownerId,
              deltaKey: delta.deltaKey,
              allSettled: delta.allSettled,
              notifiedWorkersPatch: delta.notifiedWorkersPatch,
              warningKeys: delta.warningKeys,
              leaseMs: this.deliveryLeaseMs,
              nowMs: this.nowFn(),
            });
          } catch (claimErr) {
            console.error(
              `[codex-swarm-sidecar] auto-wake claim failed for ${planId} (will rescan): ${claimErr?.message || claimErr}`,
            );
            if (!this.closed) {
              this.scheduleScan(500);
            }
            return;
          }
          if (!claim?.claimed) {
            return;
          }
          claimedLease = true;
        }

        const { settings } = delta;
        const message = formatPlanAutoWakeMessage(
          preSendPlan,
          delta.allStates,
          settings?.locale,
          {
            changedWorkers: delta.newlyChanged,
            newlyWarned: delta.newlyWarned,
            allSettled: delta.allSettled,
            settings,
          },
        );

        if (
          claimedLease &&
          typeof this.store.renewPlanAutoWakeDelivery === 'function'
        ) {
          renewTimer = setInterval(() => {
            try {
              this.store.renewPlanAutoWakeDelivery?.(
                planId,
                expectedGen,
                this.ownerId,
                {
                  leaseMs: this.deliveryLeaseMs,
                  nowMs: this.nowFn(),
                },
              );
            } catch {
              // swallow transient lease renewal errors
            }
          }, this.deliveryRenewIntervalMs);
          if (typeof renewTimer.unref === 'function') {
            renewTimer.unref();
          }
        }
        await this.sendMessageFn(
          cid,
          message,
          projectId ? { projectId } : {},
        );
        this.retryNotBefore.delete(planId);
        const prevTimer = this.retryTimers.get(planId);
        if (prevTimer) {
          clearTimeout(prevTimer);
          this.retryTimers.delete(planId);
        }

        // V13 + R7: Separate send success from post-send ledger persistence and keep
        // renewTimer alive across pendingAckByPlan so another Sidecar cannot duplicate-send!
        try {
          this.#ackWake(planId, expectedGen, delta, this.nowFn());
          this.#clearPendingAckEntry(planId);
          claimedLease = false;
        } catch (ackErr) {
          console.error(
            `[codex-swarm-sidecar] auto-wake sent for ${planId} but ack persistence failed (will retry ack only): ${ackErr?.message || ackErr}`,
          );
          this.#clearPendingAckEntry(planId);
          handedOffRenewTimer = Boolean(renewTimer);
          this.pendingAckByPlan.set(planId, {
            gen: expectedGen,
            deltaKey: delta.deltaKey,
            warningKeys: delta.warningKeys,
            notifiedWorkersPatch: delta.notifiedWorkersPatch,
            allSettled: delta.allSettled,
            renewTimer,
          });
          if (!this.closed) {
            this.scheduleScan(Math.min(500, this.deliveryRenewIntervalMs));
          }
          return;
        }
        const changedDesc = delta.newlyChanged
          .map((c) => `${c.workerName}=${c.status}`)
          .concat(delta.warningKeys)
          .join(', ');
        console.log(
          `[codex-swarm-sidecar] auto-wake sent (${delta.allSettled ? 'settled' : 'progress'}) for ${planId}: ${changedDesc}`,
        );
      } catch (err) {
        const errMsg = err?.message || String(err);
        console.error(
          `[codex-swarm-sidecar] auto-wake failed for ${planId}: ${errMsg}`,
        );
        try {
          const updated = this.store.recordPlanAutoWakeAttempt(planId, expectedGen, {
            ok: false,
            error: errMsg,
            maxAttempts: this.maxAttempts,
            nowMs: this.nowFn(),
            allSettled: Boolean(activeDelta?.allSettled),
            deltaKey: activeDelta?.deltaKey || null,
            ownerId: this.ownerId,
          });
          claimedLease = false;
          const attempts = updated?.autoWake?.attempts || 1;
          const suppressed =
            Boolean(activeDelta && !activeDelta.allSettled) &&
            Boolean(updated?.autoWake?.suppressedDeltaKey) &&
            updated.autoWake.suppressedDeltaKey === activeDelta.deltaKey;
          if (updated?.autoWake?.armed === true && !suppressed && !this.closed) {
            const delayMs =
              this.retryDelaysMs[
                Math.min(attempts - 1, this.retryDelaysMs.length - 1)
              ] || 5_000;
            this.retryNotBefore.set(planId, this.nowFn() + delayMs);
            const oldTimer = this.retryTimers.get(planId);
            if (oldTimer) clearTimeout(oldTimer);
            const timer = setTimeout(() => {
              this.retryTimers.delete(planId);
              if (!this.closed) this.scanNow().catch(() => {});
            }, delayMs);
            if (typeof timer.unref === 'function') timer.unref();
            this.retryTimers.set(planId, timer);
          } else {
            this.retryNotBefore.delete(planId);
          }
        } catch {
          if (claimedLease && typeof this.store.releasePlanAutoWakeDelivery === 'function') {
            try {
              this.store.releasePlanAutoWakeDelivery(planId, expectedGen, this.ownerId);
            } catch {
              // ignore
            }
          }
        }
      } finally {
        if (renewTimer && !handedOffRenewTimer) {
          clearInterval(renewTimer);
          renewTimer = null;
        }
        this.inFlightPlans.delete(planId);
        if (run && this.inFlightPromises.get(planId) === run) {
          this.inFlightPromises.delete(planId);
        }
        if (this.rescanAfterFlight.delete(planId) && !this.closed) {
          this.scheduleScan(120);
        }
      }
    })();
    if (this.inFlightPlans.has(planId)) {
      this.inFlightPromises.set(planId, run);
    }
    return run;
  }

  close({ drainTimeoutMs = 2500 } = {}) {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      const budgetMs = Math.max(100, Number(drainTimeoutMs) || 2500);
      const deadlineMs = Date.now() + budgetMs;
      try {
        this.unsubWatcher();
      } catch {
        // ignore
      }
      if (this.scanDebounceTimer) {
        clearTimeout(this.scanDebounceTimer);
        this.scanDebounceTimer = null;
      }
      if (this.scanIntervalTimer) {
        clearInterval(this.scanIntervalTimer);
        this.scanIntervalTimer = null;
      }
      for (const timer of this.retryTimers.values()) {
        clearTimeout(timer);
      }
      this.retryTimers.clear();
      this.retryNotBefore.clear();
      this.rescanAfterFlight.clear();

      // V13 (E2E-6) + D17: Drain in-flight sendMessageFn + ledger persistence before Sidecar
      // shutdown so clean close/restart never loses the ack and never duplicates a wake!
      const inflight = [...this.inFlightPromises.values()];
      if (inflight.length > 0) {
        const remainingMs = Math.max(1, deadlineMs - Date.now());
        let drainTimer = null;
        await Promise.race([
          Promise.allSettled(inflight),
          new Promise((resolve) => {
            drainTimer = setTimeout(resolve, remainingMs);
          }),
        ]);
        if (drainTimer) clearTimeout(drainTimer);
      }
      if (this.pendingAckByPlan.size > 0) {
        const maxFlushAttempts = 3;
        for (
          let attempt = 0;
          attempt < maxFlushAttempts && this.pendingAckByPlan.size > 0;
          attempt++
        ) {
          this.#flushPendingAcks(this.nowFn());
          if (this.pendingAckByPlan.size === 0 || attempt + 1 >= maxFlushAttempts) {
            break;
          }
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) break;
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(60, remainingMs)),
          );
        }
        for (const planId of [...this.pendingAckByPlan.keys()]) {
          this.#clearPendingAckEntry(planId);
        }
      }
      this.inFlightPlans.clear();
      this.inFlightPromises.clear();
    })();
    return this.closePromise;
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
  enableStatusBackgroundRefresh = false,
  nowFn,
  ownerInstanceId,
  leaseMs,
  watchDebounceMs = DEFAULT_WATCH_DEBOUNCE_MS,
  watchStatIntervalMs,
  enableAutoWake = false,
  sendMessageFn = null,
  getConversationMetadataFn = null,
  heartbeatIntervalMs = DEFAULT_SIDECAR_HEARTBEAT_MS,
  autoWakeScanMs = DEFAULT_AUTOWAKE_SCAN_MS,
  autoWakeRetryDelaysMs = DEFAULT_AUTOWAKE_RETRY_DELAYS_MS,
  autoWakeMaxAttempts = DEFAULT_AUTOWAKE_MAX_ATTEMPTS,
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
    enableStatusBackgroundRefresh,
    nowFn,
    ownerInstanceId: sidecarInstanceId,
    isSidecarBridge: true,
    ...(leaseMs !== undefined ? { leaseMs } : {}),
  });

  const planConvCache = new Map();
  const watcher = new DataDirWatcher(resolvedDataDir, {
    debounceMs: watchDebounceMs,
    statPollIntervalMs: watchStatIntervalMs,
    nowFn,
    resolvePlanConversations(planId) {
      const cached = planConvCache.get(planId);
      if (cached) return cached;
      const plan = serverBundle.store.getPlan(planId);
      const ids = [plan?.conversationId, plan?.parentConversationId].filter(Boolean);
      if (ids.length) {
        if (planConvCache.size >= 512) planConvCache.delete(planConvCache.keys().next().value);
        planConvCache.set(planId, ids);
      }
      return ids;
    },
    resolveConversationScope(cid) {
      // Mixed-case and non-ASCII IDs are stored under hashed filenames.
      const file = path.join(serverBundle.store.conversationsDir, `${cid}.json`);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ids = [record.conversationId || cid, record.parentConversationId].filter(Boolean);
      // /btw can link an existing plan after worker events have cached its owner.
      if (record.parentConversationId) {
        for (const [planId, cached] of planConvCache) {
          if (cached[0] === ids[0] && cached[1] !== ids[1]) planConvCache.set(planId, ids);
        }
      }
      return ids;
    },
  });

  const autoWakeActive = Boolean(
    enableAutoWake && typeof sendMessageFn === 'function',
  );
  let closed = false;
  const closeHooks = new Set();
  let heartbeatTimer = null;
  let autoWake = null;
  const writeHeartbeat = (stopped = false) => {
    serverBundle.store.writeSidecarHeartbeat({
      instanceId: sidecarInstanceId,
      pid: process.pid,
      autoWakeEnabled: autoWakeActive,
      stopped,
      version: '2.8.0',
      nowMs: typeof nowFn === 'function' ? nowFn() : Date.now(),
    });
  };
  if (autoWakeActive) {
    writeHeartbeat(false);
    const hbMs =
      Number.isFinite(Number(heartbeatIntervalMs)) && Number(heartbeatIntervalMs) > 0
        ? Number(heartbeatIntervalMs)
        : DEFAULT_SIDECAR_HEARTBEAT_MS;
    heartbeatTimer = setInterval(() => {
      if (!closed) writeHeartbeat(false);
    }, hbMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }
    autoWake = new PlanAutoWakeManager({
      store: serverBundle.store,
      watcher,
      sendMessageFn,
      getConversationMetadataFn,
      nowFn,
      scanIntervalMs: autoWakeScanMs,
      retryDelaysMs: autoWakeRetryDelaysMs,
      maxAttempts: autoWakeMaxAttempts,
      leaseMs,
    });
  }

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client(
    { name: 'codex-swarm-sidecar-bridge', version: '2.8.0' },
    { capabilities: {} },
  );

  await serverBundle.server.connect(serverTransport);
  await mcpClient.connect(clientTransport);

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
      const revBeforeCall =
        toolName === 'app_get_dashboard_state'
          ? watcher.getStateForConversation(trustedCid)?.rev
          : null;
      const res = await mcpClient.callTool(callParams);
      const sc =
        toolName === 'app_get_dashboard_state' &&
        !res?.isError &&
        res?.structuredContent &&
        typeof res.structuredContent === 'object' &&
        typeof revBeforeCall === 'number'
          ? { ...res.structuredContent, sidecarRev: revBeforeCall }
          : res?.structuredContent;
      return {
        content: Array.isArray(res?.content) ? res.content : [],
        structuredContent: sc,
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
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (autoWakeActive) {
      writeHeartbeat(true);
    }
    try {
      await autoWake?.close();
    } catch {
      // ignore
    }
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
    autoWake,
    getRev: (conversationId = '') => watcher.getStateForConversation(conversationId),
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
    enableAutoWake: true,
    enableStatusBackgroundRefresh: true,
    sendMessageFn: (conversationId, message, opts) =>
      app.sendMessage(conversationId, message, opts),
    getConversationMetadataFn: (conversationId) =>
      app.getConversationMetadata(conversationId),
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
    async (data = {}) => {
      const cid = normalizeConversationId(data?.conversationId || '');
      return new Response(JSON.stringify(bridge.getRev(cid)), {
        contentType: 'application/json',
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
      });
    },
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
