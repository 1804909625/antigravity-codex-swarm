import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SETTINGS,
  normalizeAgentModelEfforts,
  normalizeReclaimTtlHours,
  normalizeSlugList,
} from './router.mjs';

export function resolveDataDir(explicitDir) {
  if (explicitDir && String(explicitDir).trim()) {
    return path.resolve(explicitDir);
  }
  if (process.env.CODEX_SWARM_DATA_DIR) {
    return path.resolve(process.env.CODEX_SWARM_DATA_DIR);
  }
  if (process.env.PLUGIN_DATA) {
    return path.resolve(process.env.PLUGIN_DATA);
  }
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'codex-swarm',
  );
}

export function normalizeConversationId(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw).trim();
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const TERMINAL_WORKER_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
const EXECUTED_WORKER_STATUSES = new Set([
  'running',
  'stopping',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
const MAX_MEMORY_CHANGED_FILES = 30;
const MAX_MEMORY_SUMMARY_CHARS = 280;
const MAX_RECORDED_PLAN_IDS = 200;

export function isExecutedMemoryPlan(plan, workerStates = []) {
  if (!plan || typeof plan !== 'object') return false;
  if (plan.status === 'launched') return true;
  const states = Array.isArray(workerStates) ? workerStates : [];
  for (const ws of states) {
    if (!ws || typeof ws !== 'object') continue;
    if (ws.threadId && String(ws.threadId).trim()) return true;
    if (Array.isArray(ws.turns) && ws.turns.length > 0) return true;
    if (EXECUTED_WORKER_STATUSES.has(String(ws.status || '').trim())) return true;
  }
  return false;
}

export function isWorkerWorkingDirResumable(ws, planWorker = null) {
  if (!ws || typeof ws !== 'object') return false;
  if (ws.worktreeReclaimedAt) return false;
  const effectiveWorkspace = String(
    ws.workspace || planWorker?.workspace || '',
  ).trim();
  const isIsolatedWorktree = Boolean(
    ws.worktreePath ||
      ws.worktreeReclaimedAt ||
      effectiveWorkspace === 'share' ||
      effectiveWorkspace === 'branch',
  );
  if (ws.worktreePath) {
    try {
      if (!fs.existsSync(ws.worktreePath)) return false;
    } catch {
      return false;
    }
  } else if (isIsolatedWorktree && ws.worktreeCleaned) {
    return false;
  }
  if (ws.workingDirectory) {
    try {
      if (!fs.existsSync(ws.workingDirectory)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function isWorkerStateResumable(ws, planWorker = null) {
  if (!ws || typeof ws !== 'object') return false;
  const threadId = ws.threadId ? String(ws.threadId).trim() : '';
  if (!threadId) return false;
  if (ws.sessionReclaimedAt || ws.reclaimedAt) return false;
  const status = String(ws.status || '').trim();
  if (status === 'running' || status === 'stopping') return false;
  return isWorkerWorkingDirResumable(ws, planWorker);
}

export const CONVERSATION_OVERRIDABLE_KEYS = Object.freeze([
  'defaultApprovalMode',
  'modelSelectionMode',
  'defaultCodexModel',
  'defaultCodexEffort',
  'agentAllowedModels',
  'agentModelEfforts',
]);

export const DEFAULT_LEASE_MS = 60_000;

function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, Math.round(ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait only if Atomics.wait unavailable
    }
  }
}

export function generateInstanceId() {
  return `mcp_${process.pid}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

export function hasWorkerLeaseMetadata(st) {
  if (!st || typeof st !== 'object') return false;
  return Boolean(st.ownerInstanceId || st.ownerPid || st.heartbeatAt);
}

export function isWorkerLeaseAlive(
  st,
  { leaseMs = DEFAULT_LEASE_MS, nowMs = Date.now() } = {},
) {
  if (!st || typeof st !== 'object') return false;
  if (!hasWorkerLeaseMetadata(st)) return false;
  const effectiveLeaseMs =
    Number.isFinite(Number(leaseMs)) && Number(leaseMs) > 0
      ? Number(leaseMs)
      : DEFAULT_LEASE_MS;
  const hbMs = Date.parse(st.heartbeatAt || '');
  const heartbeatFresh = Number.isFinite(hbMs) && nowMs - hbMs < effectiveLeaseMs;
  if (heartbeatFresh) return true;
  if (st.ownerPid && isProcessAlive(st.ownerPid)) return true;
  return false;
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const uniqueSuffix = `${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = `${filePath}.${uniqueSuffix}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');

  const maxRenameAttempts = 12;
  let lastErr = null;
  try {
    for (let attempt = 0; attempt < maxRenameAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!err || !TRANSIENT_FS_CODES.has(err.code)) {
          break;
        }
        sleepSyncMs(Math.min(100, 10 * (attempt + 1)));
      }
    }
    throw lastErr || new Error(`Failed to atomically write "${filePath}"`);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
  }
}

function readJsonStrict(filePath, { maxAttempts = 6 } = {}) {
  const attempts = Math.max(1, Number(maxAttempts) || 6);
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let rawText;
    try {
      rawText = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { status: 'missing', data: null, error: null };
      }
      lastErr = err;
      if (err && TRANSIENT_FS_CODES.has(err.code) && attempt < attempts - 1) {
        sleepSyncMs(Math.min(100, 15 * (attempt + 1)));
        continue;
      }
      return { status: 'io_error', data: null, error: err };
    }
    try {
      return { status: 'ok', data: JSON.parse(rawText), error: null };
    } catch (parseErr) {
      lastErr = parseErr;
      if (parseErr instanceof SyntaxError && attempt < Math.min(2, attempts - 1)) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      return { status: 'corrupt', data: null, error: parseErr };
    }
  }
  return { status: 'io_error', data: null, error: lastErr };
}

function readJsonSafe(filePath, fallback = null) {
  const res = readJsonStrict(filePath, { maxAttempts: 4 });
  return res.status === 'ok' ? res.data : fallback;
}

function parseLockToken(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object' && typeof parsed.token === 'string' && parsed.token) {
      return parsed.token;
    }
  } catch {
    // legacy plain-text lock format
  }
  return null;
}

export function withFileLock(lockPath, fn, { timeoutMs = 2000, staleMs = 10_000 } = {}) {
  ensureDir(path.dirname(lockPath));
  const effectiveTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0
      ? Number(timeoutMs)
      : 2000;
  const effectiveStaleMs =
    Number.isFinite(Number(staleMs)) && Number(staleMs) > 0
      ? Number(staleMs)
      : 10_000;
  const token = crypto.randomBytes(12).toString('hex');
  const lockPayload =
    JSON.stringify({
      token,
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    }) + '\n';

  const deadline = Date.now() + effectiveTimeoutMs;
  let acquired = false;

  const tryReapStaleLock = () => {
    let stat1;
    let raw1;
    try {
      stat1 = fs.statSync(lockPath);
      if (Date.now() - stat1.mtimeMs <= effectiveStaleMs) {
        return false;
      }
      raw1 = fs.readFileSync(lockPath, 'utf8');
    } catch (err) {
      return Boolean(err && err.code === 'ENOENT');
    }

    const token1 = parseLockToken(raw1);

    // Re-verify lock content/token/mtime right before claiming the stale lock
    let stat2;
    let raw2;
    try {
      stat2 = fs.statSync(lockPath);
      raw2 = fs.readFileSync(lockPath, 'utf8');
    } catch (err) {
      return Boolean(err && err.code === 'ENOENT');
    }
    const token2 = parseLockToken(raw2);
    if (
      Date.now() - stat2.mtimeMs <= effectiveStaleMs ||
      raw2 !== raw1 ||
      token2 !== token1 ||
      stat2.mtimeMs !== stat1.mtimeMs
    ) {
      return false;
    }

    // Move stale lock to a unique tombstone so at most one reaper deletes it
    const tombstonePath = `${lockPath}.reap.${token}.${Date.now().toString(36)}`;
    try {
      fs.renameSync(lockPath, tombstonePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
      return false;
    }

    try {
      const tombRaw = fs.readFileSync(tombstonePath, 'utf8');
      const tombToken = parseLockToken(tombRaw);
      if (tombRaw === raw1 && tombToken === token1) {
        try {
          fs.unlinkSync(tombstonePath);
        } catch {
          // ignore tombstone cleanup error
        }
        return true;
      }
      // Lock content changed right before rename; restore non-destructively via 'wx'
      try {
        const restoreFd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeSync(restoreFd, tombRaw);
        } finally {
          fs.closeSync(restoreFd);
        }
      } catch {
        // another owner already holds lockPath
      }
      try {
        fs.unlinkSync(tombstonePath);
      } catch {
        // ignore
      }
      return false;
    } catch {
      try {
        if (fs.existsSync(tombstonePath)) fs.unlinkSync(tombstonePath);
      } catch {
        // ignore
      }
      return false;
    }
  };

  do {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, lockPayload);
      } catch (writeErr) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
        throw writeErr;
      }
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        if (tryReapStaleLock()) {
          continue;
        }
        if (Date.now() < deadline) {
          sleepSyncMs(12);
        }
        continue;
      }
      if (err && TRANSIENT_FS_CODES.has(err.code)) {
        if (Date.now() < deadline) {
          sleepSyncMs(12);
        }
        continue;
      }
      throw err;
    }
  } while (Date.now() < deadline);

  if (!acquired) {
    const timeoutErr = new Error(
      `FILE_LOCK_TIMEOUT: Timed out acquiring file lock "${lockPath}" after ${effectiveTimeoutMs}ms`,
    );
    timeoutErr.code = 'FILE_LOCK_TIMEOUT';
    timeoutErr.lockPath = lockPath;
    timeoutErr.timeoutMs = effectiveTimeoutMs;
    throw timeoutErr;
  }

  let released = false;
  const releaseLock = () => {
    if (released) return;
    released = true;
    for (let attempt = 0; attempt < 4; attempt++) {
      let currentRaw;
      try {
        currentRaw = fs.readFileSync(lockPath, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') return;
        if (err && TRANSIENT_FS_CODES.has(err.code) && attempt < 3) {
          sleepSyncMs(8 * (attempt + 1));
          continue;
        }
        return;
      }
      const currentToken = parseLockToken(currentRaw);
      if (currentToken !== token && currentRaw !== lockPayload) {
        // Lock is now owned by another caller; NEVER unlink their lock
        return;
      }
      try {
        fs.unlinkSync(lockPath);
        return;
      } catch (err) {
        if (err && err.code === 'ENOENT') return;
        if (err && TRANSIENT_FS_CODES.has(err.code) && attempt < 3) {
          sleepSyncMs(8 * (attempt + 1));
          continue;
        }
        return;
      }
    }
  };

  let isAsyncResult = false;
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      isAsyncResult = true;
      return result.finally(() => {
        releaseLock();
      });
    }
    return result;
  } finally {
    if (!isAsyncResult) {
      releaseLock();
    }
  }
}

function sanitizeSafeFileStem(raw, fallback = 'item') {
  const input = String(raw || '').trim();
  let clean = input.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) return fallback;
  if (WINDOWS_RESERVED_NAME_RE.test(clean)) {
    const hash = crypto
      .createHash('sha256')
      .update(input)
      .digest('hex')
      .slice(0, 8);
    clean = `w_${clean.toLowerCase()}_${hash}`;
  }
  return clean;
}

export function sanitizeConversationFileStem(raw) {
  const input = normalizeConversationId(raw);
  if (!input) return '';
  // Require lowercase-only ASCII alnum/_/- so case-insensitive filesystems (NTFS/APFS)
  // never collide between e.g. "Chat-A" and "chat-a".
  const isSimpleClean =
    /^[a-z0-9_-]+$/.test(input) &&
    input.length <= 100 &&
    !WINDOWS_RESERVED_NAME_RE.test(input);
  if (isSimpleClean) {
    return input;
  }
  const hash = crypto
    .createHash('sha256')
    .update(input)
    .digest('hex')
    .slice(0, 10);
  let readable = input
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  if (!readable) {
    readable = 'conv';
  }
  if (WINDOWS_RESERVED_NAME_RE.test(readable)) {
    readable = `c_${readable.toLowerCase()}`;
  }
  return `${readable}_${hash}`;
}

function legacySanitizeConversationFileStem(raw) {
  const input = normalizeConversationId(raw);
  if (!input) return '';
  const wasLegacySimpleClean =
    /^[a-zA-Z0-9_-]+$/.test(input) &&
    /[A-Z]/.test(input) &&
    input.length <= 100 &&
    !WINDOWS_RESERVED_NAME_RE.test(input);
  return wasLegacySimpleClean ? input : sanitizeConversationFileStem(input);
}

function compareIsoDesc(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa === sb) return 0;
  if (!sa) return 1;
  if (!sb) return -1;
  const ta = Date.parse(sa);
  const tb = Date.parse(sb);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return tb - ta;
  }
  return sb > sa ? 1 : -1;
}

function maxIso(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  return compareIsoDesc(a, b) <= 0 ? a : b;
}

function compactSummaryText(raw, maxLen = MAX_MEMORY_SUMMARY_CHARS) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function sanitizeOverridableField(key, value) {
  switch (key) {
    case 'defaultApprovalMode':
      return value === 'auto' ? 'auto' : 'confirm';
    case 'modelSelectionMode':
      return value === 'agent_auto' ? 'agent_auto' : 'global_fixed';
    case 'defaultCodexModel':
      return String(value || '').trim() || DEFAULT_SETTINGS.defaultCodexModel;
    case 'defaultCodexEffort':
      return (
        String(value || '').trim().toLowerCase() ||
        DEFAULT_SETTINGS.defaultCodexEffort
      );
    case 'agentAllowedModels':
      return normalizeSlugList(value);
    case 'agentModelEfforts':
      return normalizeAgentModelEfforts(value);
    default:
      return undefined;
  }
}

function sanitizeConversationSettingsOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const key of CONVERSATION_OVERRIDABLE_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    if (raw[key] === undefined) continue;
    out[key] = sanitizeOverridableField(key, raw[key]);
  }
  return out;
}

function normalizeMemoryWorkerEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim();
  if (!name) return null;
  return {
    name,
    role: String(raw.role || 'coder').trim(),
    model: String(raw.model || '').trim(),
    status: String(raw.status || 'pending').trim(),
    threadId: raw.threadId ? String(raw.threadId).trim() : null,
    resumable: Boolean(raw.resumable),
    lastSummary: compactSummaryText(raw.lastSummary, MAX_MEMORY_SUMMARY_CHARS),
  };
}

function normalizeMemorySummaryEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const planId = String(raw.planId || '').trim();
  if (!planId) return null;
  const seenFiles = new Set();
  const changedFiles = [];
  if (Array.isArray(raw.changedFiles)) {
    for (const f of raw.changedFiles) {
      if (changedFiles.length >= MAX_MEMORY_CHANGED_FILES) break;
      const clean = String(f || '').trim();
      if (clean && !seenFiles.has(clean)) {
        seenFiles.add(clean);
        changedFiles.push(clean);
      }
    }
  }
  return {
    planId,
    swarmTitle: String(raw.swarmTitle || '').trim(),
    goal: String(raw.goal || '').trim(),
    status: String(raw.status || '').trim(),
    cwd: String(raw.cwd || '').trim(),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null,
    changedFiles,
    workers: Array.isArray(raw.workers)
      ? raw.workers.map(normalizeMemoryWorkerEntry).filter(Boolean)
      : [],
  };
}

function normalizeConversationRecord(raw, fallbackCid = '') {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const cid = normalizeConversationId(src.conversationId || fallbackCid);
  const rawPlanIds = Array.isArray(src.planIds) ? src.planIds : [];
  const seenPlans = new Set();
  const planIds = [];
  for (const id of rawPlanIds) {
    const clean = String(id || '').trim();
    if (clean && !seenPlans.has(clean)) {
      seenPlans.add(clean);
      planIds.push(clean);
      if (planIds.length >= MAX_RECORDED_PLAN_IDS) break;
    }
  }
  const memorySummary = Array.isArray(src.memorySummary)
    ? src.memorySummary.map(normalizeMemorySummaryEntry).filter(Boolean)
    : [];
  return {
    conversationId: cid,
    updatedAt:
      typeof src.updatedAt === 'string' && src.updatedAt ? src.updatedAt : null,
    planIds,
    settingsOverride: sanitizeConversationSettingsOverride(src.settingsOverride),
    memorySummary,
  };
}

/**
 * Sanitize persisted settings while silently ignoring legacy v1.x fields
 * (defaultShellModel, defaultShellEffort, nativeModelsSnapshot, etc.).
 */
function sanitizeSettingsObject(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const result = {
    defaultApprovalMode: src.defaultApprovalMode === 'auto' ? 'auto' : 'confirm',
    modelSelectionMode:
      src.modelSelectionMode === 'agent_auto' ? 'agent_auto' : 'global_fixed',
    defaultCodexModel:
      String(src.defaultCodexModel || '').trim() ||
      DEFAULT_SETTINGS.defaultCodexModel,
    defaultCodexEffort:
      String(src.defaultCodexEffort || '').trim().toLowerCase() ||
      DEFAULT_SETTINGS.defaultCodexEffort,
    defaultCodexServiceTier:
      String(src.defaultCodexServiceTier || '').trim().toLowerCase() ||
      DEFAULT_SETTINGS.defaultCodexServiceTier,
    agentAllowedModels: normalizeSlugList(src.agentAllowedModels),
    agentModelEfforts: normalizeAgentModelEfforts(src.agentModelEfforts),
    autoReclaimEnabled:
      src.autoReclaimEnabled === undefined
        ? DEFAULT_SETTINGS.autoReclaimEnabled
        : Boolean(src.autoReclaimEnabled),
    reclaimTtlHours: normalizeReclaimTtlHours(
      src.reclaimTtlHours,
      DEFAULT_SETTINGS.reclaimTtlHours,
    ),
    reclaimSkipDirtyWorktrees:
      src.reclaimSkipDirtyWorktrees === undefined
        ? DEFAULT_SETTINGS.reclaimSkipDirtyWorktrees
        : Boolean(src.reclaimSkipDirtyWorktrees),
    locale: src.locale === 'en' ? 'en' : 'zh-CN',
    permissionProfile:
      String(src.permissionProfile || '').trim() ||
      DEFAULT_SETTINGS.permissionProfile,
    showHiddenModels: Boolean(src.showHiddenModels),
    roleOverrides:
      src.roleOverrides && typeof src.roleOverrides === 'object' && !Array.isArray(src.roleOverrides)
        ? { ...src.roleOverrides }
        : {},
  };
  if (src.updatedAt) {
    result.updatedAt = src.updatedAt;
  }
  return result;
}

/**
 * Normalize a loaded plan while silently tolerating legacy v1.x fields
 * (nativeModels, worker.provider, worker.shellModel, worker.shellEffort).
 */
function normalizeLoadedPlan(rawPlan) {
  if (!rawPlan || typeof rawPlan !== 'object') return null;
  return rawPlan;
}

export class CodexSwarmStore {
  constructor(dataDir) {
    this.dataDir = resolveDataDir(dataDir);
    this.plansDir = path.join(this.dataDir, 'plans');
    this.workersDir = path.join(this.dataDir, 'workers');
    this.worktreesDir = path.join(this.dataDir, 'worktrees');
    this.conversationsDir = path.join(this.dataDir, 'conversations');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.reclaimStatusPath = path.join(this.dataDir, 'reclaim-status.json');
    this.conversationIndexPath = path.join(
      this.dataDir,
      'conversation-index.json',
    );
    this.lastActiveConversationPath = path.join(
      this.dataDir,
      'last-active-conversation.json',
    );
    ensureDir(this.dataDir);
    ensureDir(this.plansDir);
    ensureDir(this.workersDir);
    ensureDir(this.worktreesDir);
    ensureDir(this.conversationsDir);
  }

  getSettings() {
    const saved = readJsonSafe(this.settingsPath, {});
    return sanitizeSettingsObject({
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === 'object' ? saved : {}),
      roleOverrides: {
        ...(DEFAULT_SETTINGS.roleOverrides || {}),
        ...(saved?.roleOverrides && typeof saved.roleOverrides === 'object'
          ? saved.roleOverrides
          : {}),
      },
    });
  }

  updateSettings(patch = {}) {
    const lockPath = path.join(this.dataDir, 'settings.json.lock');
    return withFileLock(lockPath, () => {
      const current = this.getSettings();
      const safePatch = patch && typeof patch === 'object' ? patch : {};
      const next = sanitizeSettingsObject({
        ...current,
        ...safePatch,
        roleOverrides:
          safePatch.roleOverrides !== undefined
            ? safePatch.roleOverrides
            : current.roleOverrides,
        agentAllowedModels:
          safePatch.agentAllowedModels !== undefined
            ? normalizeSlugList(safePatch.agentAllowedModels)
            : current.agentAllowedModels,
        agentModelEfforts:
          safePatch.agentModelEfforts !== undefined
            ? normalizeAgentModelEfforts(safePatch.agentModelEfforts)
            : current.agentModelEfforts,
        updatedAt: new Date().toISOString(),
      });
      writeJsonAtomic(this.settingsPath, next);
      return next;
    });
  }

  saveSettings(patch = {}) {
    return this.updateSettings(patch);
  }

  recordLastActiveConversation({
    conversationId,
    cwd = '',
    workspacePaths = [],
  } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return null;
    const cleanCwd = String(cwd || '').trim();
    const cleanWorkspacePaths = Array.isArray(workspacePaths)
      ? [
          ...new Set(
            workspacePaths.map((p) => String(p || '').trim()).filter(Boolean),
          ),
        ]
      : [];
    const lockPath = `${this.lastActiveConversationPath}.lock`;
    return withFileLock(lockPath, () => {
      const existing = readJsonSafe(this.lastActiveConversationPath, null);
      const sameCid =
        existing &&
        typeof existing === 'object' &&
        normalizeConversationId(existing.conversationId) === cid;
      const next = {
        conversationId: cid,
        cwd: cleanCwd || (sameCid ? String(existing.cwd || '').trim() : ''),
        workspacePaths:
          cleanWorkspacePaths.length > 0
            ? cleanWorkspacePaths
            : sameCid && Array.isArray(existing.workspacePaths)
              ? existing.workspacePaths
                  .map((p) => String(p || '').trim())
                  .filter(Boolean)
              : [],
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(this.lastActiveConversationPath, next);
      return next;
    });
  }

  getLastActiveConversation() {
    const saved = readJsonSafe(this.lastActiveConversationPath, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      return null;
    }
    const cid = normalizeConversationId(saved.conversationId);
    if (!cid) return null;
    return {
      conversationId: cid,
      cwd: String(saved.cwd || '').trim(),
      workspacePaths: Array.isArray(saved.workspacePaths)
        ? saved.workspacePaths.map((p) => String(p || '').trim()).filter(Boolean)
        : [],
      updatedAt:
        typeof saved.updatedAt === 'string' && saved.updatedAt
          ? saved.updatedAt
          : null,
    };
  }

  conversationPath(conversationId) {
    const safeCid = sanitizeConversationFileStem(conversationId);
    if (!safeCid) throw new Error('Invalid conversationId');
    return path.join(this.conversationsDir, `${safeCid}.json`);
  }

  legacyConversationPath(conversationId) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return null;
    const newStem = sanitizeConversationFileStem(cid);
    const legacyStem = legacySanitizeConversationFileStem(cid);
    if (!legacyStem || legacyStem === newStem) return null;
    return path.join(this.conversationsDir, `${legacyStem}.json`);
  }

  #cleanupMigratedLegacyFile(migratedFrom, cid) {
    if (!migratedFrom || !cid) return;
    try {
      const raw = readJsonSafe(migratedFrom, null);
      if (raw && typeof raw === 'object' && normalizeConversationId(raw.conversationId) === cid) {
        fs.unlinkSync(migratedFrom);
      }
    } catch {
      // never fail a completed canonical write if legacy cleanup cannot unlink
    }
  }

  /**
   * Strict conversation record reader that distinguishes:
   * - ENOENT (absent -> empty default record with exists: false)
   * - Transient I/O failures (EBUSY/EPERM/EACCES -> retried, then throws CONVERSATION_READ_FAILED)
   * - Corrupt JSON (throws CONVERSATION_CORRUPT; never silently returns an empty record to writers)
   * Also supports backward-compatible reads from legacy unhashed mixed-case stems ONLY when
   * parsed `conversationId === raw`.
   */
  readConversationRecordStrict(conversationId) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) {
      return {
        record: normalizeConversationRecord(null, ''),
        exists: false,
        filePath: null,
        migratedFrom: null,
      };
    }
    const filePath = this.conversationPath(cid);
    const res = readJsonStrict(filePath, { maxAttempts: 6 });

    if (res.status === 'ok') {
      if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
        const err = new Error(`Conversation file "${filePath}" does not contain a JSON object.`);
        err.code = 'CONVERSATION_CORRUPT';
        err.filePath = filePath;
        throw err;
      }
      const storedCid = normalizeConversationId(res.data.conversationId);
      if (storedCid && storedCid !== cid) {
        // Case-insensitive filesystem collision (e.g. legacy unhashed "LegacyRoom.json" opened as "legacyroom.json"):
        // Never adopt or silently overwrite another conversationId's record.
        return {
          record: normalizeConversationRecord(null, cid),
          exists: false,
          filePath,
          migratedFrom: null,
          conflictingLegacyRecord: res.data,
          conflictingLegacyCid: storedCid,
        };
      }
      return {
        record: normalizeConversationRecord(res.data, cid),
        exists: true,
        filePath,
        migratedFrom: null,
        conflictingLegacyRecord: null,
        conflictingLegacyCid: null,
      };
    }

    if (res.status === 'io_error') {
      const err = new Error(
        `Failed to read conversation file "${filePath}": ${res.error?.message || res.error}`,
      );
      err.code = 'CONVERSATION_READ_FAILED';
      err.originalCode = res.error?.code || null;
      err.filePath = filePath;
      err.cause = res.error;
      throw err;
    }

    if (res.status === 'corrupt') {
      const err = new Error(
        `Conversation file "${filePath}" contains corrupt JSON: ${res.error?.message || res.error}`,
      );
      err.code = 'CONVERSATION_CORRUPT';
      err.filePath = filePath;
      err.cause = res.error;
      throw err;
    }

    // status === 'missing' -> check legacy unhashed stem (e.g. mixed-case IDs on Windows)
    const legacyPath = this.legacyConversationPath(cid);
    if (legacyPath) {
      const legacyRes = readJsonStrict(legacyPath, { maxAttempts: 4 });
      if (
        legacyRes.status === 'ok' &&
        legacyRes.data &&
        typeof legacyRes.data === 'object' &&
        !Array.isArray(legacyRes.data)
      ) {
        if (normalizeConversationId(legacyRes.data.conversationId) === cid) {
          return {
            record: normalizeConversationRecord(legacyRes.data, cid),
            exists: true,
            filePath: legacyPath,
            migratedFrom: legacyPath,
          };
        }
      } else if (legacyRes.status === 'io_error') {
        const err = new Error(
          `Failed to read legacy conversation file "${legacyPath}": ${legacyRes.error?.message || legacyRes.error}`,
        );
        err.code = 'CONVERSATION_READ_FAILED';
        err.originalCode = legacyRes.error?.code || null;
        err.filePath = legacyPath;
        err.cause = legacyRes.error;
        throw err;
      }
    }

    return {
      record: normalizeConversationRecord(null, cid),
      exists: false,
      filePath,
      migratedFrom: null,
    };
  }

  getConversationRecord(conversationId, { strict = false } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) {
      return normalizeConversationRecord(null, '');
    }
    try {
      return this.readConversationRecordStrict(cid).record;
    } catch (err) {
      if (strict) throw err;
      const fallback = normalizeConversationRecord(null, cid);
      Object.defineProperties(fallback, {
        _unreadable: { value: true, enumerable: false },
        _readErrorCode: { value: err?.code || 'CONVERSATION_READ_FAILED', enumerable: false },
        _readError: { value: err, enumerable: false },
      });
      return fallback;
    }
  }

  #evictConflictingLegacyFile(filePath, conflictingLegacyRecord, conflictingLegacyCid, targetCid) {
    if (!conflictingLegacyRecord || !conflictingLegacyCid || conflictingLegacyCid === targetCid) {
      return;
    }
    const otherPath = this.conversationPath(conflictingLegacyCid);
    if (path.resolve(otherPath).toLowerCase() === path.resolve(filePath).toLowerCase()) {
      return;
    }
    if (!fs.existsSync(otherPath)) {
      writeJsonAtomic(
        otherPath,
        normalizeConversationRecord(conflictingLegacyRecord, conflictingLegacyCid),
      );
    }
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore if already removed
    }
  }

  updateConversationRecord(conversationId, mutator) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return null;
    ensureDir(this.conversationsDir);
    const filePath = this.conversationPath(cid);
    const lockPath = `${filePath}.lock`;
    return withFileLock(lockPath, () => {
      const {
        record,
        exists,
        migratedFrom,
        conflictingLegacyRecord,
        conflictingLegacyCid,
      } = this.readConversationRecordStrict(cid);
      const changed = mutator(record, { exists, migratedFrom });
      if (changed !== false) {
        this.#evictConflictingLegacyFile(
          filePath,
          conflictingLegacyRecord,
          conflictingLegacyCid,
          cid,
        );
        record.conversationId = cid;
        record.updatedAt = new Date().toISOString();
        record.settingsOverride = sanitizeConversationSettingsOverride(
          record.settingsOverride,
        );
        if (Array.isArray(record.planIds) && record.planIds.length > MAX_RECORDED_PLAN_IDS) {
          record.planIds = record.planIds.slice(0, MAX_RECORDED_PLAN_IDS);
        }
        writeJsonAtomic(filePath, record);
        this.#cleanupMigratedLegacyFile(migratedFrom, cid);
      }
      return record;
    });
  }

  recordConversationPlan(conversationId, planId) {
    return this.#recordPlanInConversation(conversationId, planId);
  }

  #recordPlanInConversation(conversationId, planId) {
    const cid = normalizeConversationId(conversationId);
    const pid = String(planId || '').trim();
    if (!cid || !pid) return;
    this.updateConversationRecord(cid, (rec, meta) => {
      const rest = rec.planIds.filter((id) => id !== pid);
      const next = [pid, ...rest].slice(0, MAX_RECORDED_PLAN_IDS);
      if (
        next.length === rec.planIds.length &&
        next[0] === rec.planIds[0] &&
        meta.exists &&
        !meta.migratedFrom
      ) {
        return false;
      }
      rec.planIds = next;
      return true;
    });
  }

  getEffectiveSettings(conversationId, { strict = false } = {}) {
    const globalSettings = this.getSettings();
    const cid = normalizeConversationId(conversationId);
    if (!cid) {
      return {
        settings: sanitizeSettingsObject(globalSettings),
        globalSettings,
        settingsOverride: {},
        overrideActive: false,
        overriddenKeys: [],
        overrideReadError: null,
      };
    }

    let record;
    let overrideReadError = null;
    try {
      record = this.readConversationRecordStrict(cid).record;
    } catch (err) {
      if (strict) throw err;
      record = normalizeConversationRecord(null, cid);
      overrideReadError =
        err?.message || String(err || 'Failed to read conversation settings');
    }

    const settingsOverride = sanitizeConversationSettingsOverride(
      record.settingsOverride,
    );
    const overriddenKeys = CONVERSATION_OVERRIDABLE_KEYS.filter((key) =>
      Object.hasOwn(settingsOverride, key),
    );
    if (overriddenKeys.length === 0) {
      return {
        settings: sanitizeSettingsObject(globalSettings),
        globalSettings,
        settingsOverride: {},
        overrideActive: false,
        overriddenKeys: [],
        overrideReadError,
      };
    }
    const mergedRaw = { ...globalSettings };
    for (const key of overriddenKeys) {
      mergedRaw[key] = settingsOverride[key];
    }
    const settings = sanitizeSettingsObject(mergedRaw);
    return {
      settings,
      globalSettings,
      settingsOverride,
      overrideActive: true,
      overriddenKeys,
      overrideReadError: null,
    };
  }

  setConversationSettingsOverride(conversationId, patchOrNull) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) {
      const err = new Error('conversationId is required for conversation settings override.');
      err.code = 'CONVERSATION_ID_REQUIRED';
      throw err;
    }

    if (patchOrNull === null) {
      this.updateConversationRecord(cid, (rec, meta) => {
        if (!meta.exists) return false;
        rec.settingsOverride = {};
        return true;
      });
      return this.getEffectiveSettings(cid);
    }

    if (!patchOrNull || typeof patchOrNull !== 'object' || Array.isArray(patchOrNull)) {
      return this.getEffectiveSettings(cid);
    }

    const incoming = {};
    let hasValidKey = false;
    for (const key of CONVERSATION_OVERRIDABLE_KEYS) {
      if (!Object.hasOwn(patchOrNull, key)) continue;
      if (patchOrNull[key] === undefined) continue;
      incoming[key] = sanitizeOverridableField(key, patchOrNull[key]);
      hasValidKey = true;
    }

    if (hasValidKey) {
      this.updateConversationRecord(cid, (rec) => {
        rec.settingsOverride = {
          ...sanitizeConversationSettingsOverride(rec.settingsOverride),
          ...incoming,
        };
        return true;
      });
    }

    return this.getEffectiveSettings(cid);
  }

  #listPlansForConversationInternal(
    conversationId,
    { strict = false, orderPlanIds = null } = {},
  ) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return [];
    let files = [];
    try {
      files = fs.readdirSync(this.plansDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      if (strict) {
        const readErr = new Error(
          `Failed to read plans directory "${this.plansDir}": ${err?.message || err}`,
        );
        readErr.code = 'PLANS_READ_FAILED';
        readErr.cause = err;
        throw readErr;
      }
      return [];
    }
    const plans = [];
    for (const f of files) {
      const p = normalizeLoadedPlan(readJsonSafe(path.join(this.plansDir, f), null));
      if (p && normalizeConversationId(p.conversationId) === cid) {
        plans.push(p);
      }
    }
    const planIdsOrder = Array.isArray(orderPlanIds)
      ? orderPlanIds
      : this.getConversationRecord(cid).planIds;
    const orderMap = new Map(planIdsOrder.map((id, idx) => [id, idx]));
    plans.sort((a, b) => {
      const timeCmp = compareIsoDesc(
        a.updatedAt || a.createdAt,
        b.updatedAt || b.createdAt,
      );
      if (timeCmp !== 0) return timeCmp;
      const idxA = orderMap.has(a.id) ? orderMap.get(a.id) : Number.MAX_SAFE_INTEGER;
      const idxB = orderMap.has(b.id) ? orderMap.get(b.id) : Number.MAX_SAFE_INTEGER;
      if (idxA !== idxB) return idxA - idxB;
      return compareIsoDesc(a.createdAt, b.createdAt);
    });
    return plans;
  }

  listPlansForConversation(
    conversationId,
    limit = 20,
    { executedOnly = false } = {},
  ) {
    let plans = this.#listPlansForConversationInternal(conversationId, {
      strict: false,
    });
    if (executedOnly) {
      plans = plans.filter((plan) =>
        isExecutedMemoryPlan(plan, this.listWorkerStates(plan.id)),
      );
    }
    return limit > 0 ? plans.slice(0, limit) : plans;
  }

  listAvailableSessions(limit = 20) {
    const byCid = new Map();
    const ensureBucket = (cid) => {
      if (!byCid.has(cid)) {
        byCid.set(cid, {
          conversationId: cid,
          plans: [],
          record: null,
        });
      }
      return byCid.get(cid);
    };

    if (fs.existsSync(this.plansDir)) {
      let files = [];
      try {
        files = fs.readdirSync(this.plansDir).filter((f) => f.endsWith('.json'));
      } catch {
        files = [];
      }
      for (const f of files) {
        const p = normalizeLoadedPlan(readJsonSafe(path.join(this.plansDir, f), null));
        if (!p) continue;
        const cid = normalizeConversationId(p.conversationId);
        if (!cid) continue;
        ensureBucket(cid).plans.push(p);
      }
    }

    if (fs.existsSync(this.conversationsDir)) {
      let files = [];
      try {
        files = fs
          .readdirSync(this.conversationsDir)
          .filter((f) => f.endsWith('.json'));
      } catch {
        files = [];
      }
      for (const f of files) {
        const raw = readJsonSafe(path.join(this.conversationsDir, f), null);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const cid = normalizeConversationId(raw.conversationId);
        if (!cid) continue;
        const canonicalFile = `${sanitizeConversationFileStem(cid)}.json`;
        const bucket = ensureBucket(cid);
        if (!bucket.record || f === canonicalFile) {
          bucket.record = normalizeConversationRecord(raw, cid);
        }
      }
    }

    const sessions = [];
    for (const [cid, bucket] of byCid.entries()) {
      const record = bucket.record || this.getConversationRecord(cid);
      const orderMap = new Map(record.planIds.map((id, idx) => [id, idx]));
      const plans = bucket.plans;
      plans.sort((a, b) => {
        const timeCmp = compareIsoDesc(
          a.updatedAt || a.createdAt,
          b.updatedAt || b.createdAt,
        );
        if (timeCmp !== 0) return timeCmp;
        const idxA = orderMap.has(a.id) ? orderMap.get(a.id) : Number.MAX_SAFE_INTEGER;
        const idxB = orderMap.has(b.id) ? orderMap.get(b.id) : Number.MAX_SAFE_INTEGER;
        if (idxA !== idxB) return idxA - idxB;
        return compareIsoDesc(a.createdAt, b.createdAt);
      });

      const override = sanitizeConversationSettingsOverride(record.settingsOverride);
      const overrideActive = CONVERSATION_OVERRIDABLE_KEYS.some((key) =>
        Object.hasOwn(override, key),
      );

      let activeCount = 0;
      let resumableCount = 0;
      let latestUpdatedAt = record.updatedAt || null;
      const executedPlans = [];
      const activeAwaitingPlans = [];

      for (const p of plans) {
        const states = this.listWorkerStates(p.id);
        const executed = isExecutedMemoryPlan(p, states);
        const isActiveAwaiting =
          !executed &&
          (p.status === 'awaiting_approval' || p.status === 'approved');
        if (executed) {
          executedPlans.push(p);
        } else if (isActiveAwaiting) {
          activeAwaitingPlans.push(p);
        }
        if (executed || isActiveAwaiting) {
          latestUpdatedAt = maxIso(latestUpdatedAt, p.updatedAt || p.createdAt);
        }

        const planWorkerByName = new Map();
        for (const pw of Array.isArray(p.workers) ? p.workers : []) {
          const wName = String(pw?.name || '').trim();
          if (wName && !planWorkerByName.has(wName)) {
            planWorkerByName.set(wName, pw);
          }
        }

        for (const ws of states) {
          if (ws?.status === 'running' || ws?.status === 'stopping') {
            activeCount++;
          }
          if (
            isWorkerStateResumable(
              ws,
              planWorkerByName.get(ws?.workerName) || null,
            )
          ) {
            resumableCount++;
          }
          latestUpdatedAt = maxIso(
            latestUpdatedAt,
            ws?.updatedAt || ws?.finishedAt,
          );
        }
      }

      const displayPlans =
        executedPlans.length > 0
          ? executedPlans
          : activeAwaitingPlans.length > 0
            ? activeAwaitingPlans
            : [];

      // Filter out empty or dead-draft-only conversation records BEFORE sorting/slicing to limit
      if (displayPlans.length === 0 && !overrideActive) {
        continue;
      }

      const latestPlan = displayPlans[0] || null;
      sessions.push({
        conversationId: cid,
        planCount: displayPlans.length,
        executedPlanCount: executedPlans.length,
        resumableCount,
        hasResumableThread: resumableCount > 0,
        latestPlanId: latestPlan ? latestPlan.id : null,
        latestTitle: latestPlan
          ? String(latestPlan.swarmTitle || 'Codex Swarm Task')
          : '',
        latestGoal: latestPlan ? String(latestPlan.goal || '') : '',
        latestCwd: latestPlan ? String(latestPlan.cwd || '') : '',
        latestStatus: latestPlan
          ? String(latestPlan.status || 'awaiting_approval')
          : null,
        updatedAt: latestUpdatedAt,
        activeCount,
        overrideActive,
      });
    }

    sessions.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt));
    return limit > 0 ? sessions.slice(0, limit) : sessions;
  }

  #buildMemoryEntryForPlan(plan, workerStates) {
    const states = Array.isArray(workerStates)
      ? workerStates
      : this.listWorkerStates(plan.id);
    const stateByName = new Map();
    for (const ws of states) {
      if (ws?.workerName) {
        stateByName.set(ws.workerName, ws);
      }
    }

    const seenFiles = new Set();
    const changedFiles = [];
    const addChangedFiles = (list) => {
      if (!Array.isArray(list) || changedFiles.length >= MAX_MEMORY_CHANGED_FILES) return;
      for (const f of list) {
        if (changedFiles.length >= MAX_MEMORY_CHANGED_FILES) return;
        const clean = String(f || '').trim();
        if (clean && !seenFiles.has(clean)) {
          seenFiles.add(clean);
          changedFiles.push(clean);
        }
      }
    };

    let latestWorkerActivity = null;
    for (const ws of states) {
      addChangedFiles(ws?.changedFiles);
      latestWorkerActivity = maxIso(
        latestWorkerActivity,
        ws?.updatedAt || ws?.finishedAt,
      );
    }
    const entryUpdatedAt = maxIso(
      latestWorkerActivity,
      plan.updatedAt || plan.createdAt || null,
    );

    const workers = [];
    const handledNames = new Set();
    const buildWorkerSummary = (name, planWorker, ws) => {
      const status = String(
        ws?.status ||
          (plan.status === 'launched' ? 'pending' : plan.status || 'pending'),
      ).trim();
      const threadId = ws?.threadId ? String(ws.threadId).trim() : null;
      const resumable = Boolean(
        ws &&
          status !== 'running' &&
          status !== 'stopping' &&
          isWorkerStateResumable(ws, planWorker),
      );
      const lastTurn =
        Array.isArray(ws?.turns) && ws.turns.length > 0
          ? ws.turns[ws.turns.length - 1]
          : null;
      const isFailedTurn =
        status === 'failed' ||
        lastTurn?.status === 'failed' ||
        lastTurn?.ok === false;
      const rawSummary = isFailedTurn
        ? lastTurn?.error ||
          ws?.error ||
          lastTurn?.lastMessagePreview ||
          lastTurn?.response ||
          ws?.lastMessage ||
          ws?.currentActivity ||
          ''
        : ws?.lastMessage ||
          lastTurn?.lastMessagePreview ||
          lastTurn?.response ||
          ws?.error ||
          ws?.currentActivity ||
          '';
      return {
        name,
        role: String(planWorker?.role || ws?.role || 'coder').trim(),
        model: String(ws?.model || planWorker?.model || '').trim(),
        status,
        threadId,
        resumable,
        lastSummary: compactSummaryText(rawSummary, MAX_MEMORY_SUMMARY_CHARS),
      };
    };

    for (const pw of Array.isArray(plan.workers) ? plan.workers : []) {
      const name = String(pw?.name || '').trim();
      if (!name || handledNames.has(name)) continue;
      handledNames.add(name);
      workers.push(buildWorkerSummary(name, pw, stateByName.get(name) || null));
    }
    for (const ws of states) {
      const name = String(ws?.workerName || '').trim();
      if (!name || handledNames.has(name)) continue;
      handledNames.add(name);
      workers.push(buildWorkerSummary(name, null, ws));
    }

    return {
      planId: plan.id,
      swarmTitle: String(plan.swarmTitle || 'Codex Swarm Task').trim(),
      goal: String(plan.goal || '').trim(),
      status: String(plan.status || 'awaiting_approval').trim(),
      cwd: String(plan.cwd || '').trim(),
      updatedAt: entryUpdatedAt,
      changedFiles,
      workers,
    };
  }

  #buildConversationMemoryEntries(
    conversationId,
    { limit = 10, strictPlans = false, orderPlanIds = null } = {},
  ) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return { planIds: [], memorySummary: [] };
    const plans = this.#listPlansForConversationInternal(cid, {
      strict: strictPlans,
      orderPlanIds,
    });
    const planIds = plans.map((p) => p.id).slice(0, MAX_RECORDED_PLAN_IDS);

    const executedEntries = [];

    for (const plan of plans) {
      const states = this.listWorkerStates(plan.id);
      if (!isExecutedMemoryPlan(plan, states)) {
        continue;
      }
      executedEntries.push(this.#buildMemoryEntryForPlan(plan, states));
    }

    // Sort executed entries by actual activity timestamp before slicing to limit
    executedEntries.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt));

    const maxEntries =
      Number.isFinite(Number(limit)) && Number(limit) > 0
        ? Math.floor(Number(limit))
        : 10;
    const memorySummary = executedEntries.slice(0, maxEntries);
    return { planIds, memorySummary };
  }

  refreshConversationMemory(conversationId, { limit = 10 } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return [];
    ensureDir(this.conversationsDir);
    const filePath = this.conversationPath(cid);
    const lockPath = `${filePath}.lock`;
    return withFileLock(lockPath, () => {
      const {
        record,
        exists,
        migratedFrom,
        conflictingLegacyRecord,
        conflictingLegacyCid,
      } = this.readConversationRecordStrict(cid);
      const { planIds, memorySummary } = this.#buildConversationMemoryEntries(cid, {
        limit,
        strictPlans: true,
        orderPlanIds: record.planIds,
      });
      if (planIds.length > 0 || exists) {
        this.#evictConflictingLegacyFile(
          filePath,
          conflictingLegacyRecord,
          conflictingLegacyCid,
          cid,
        );
        record.conversationId = cid;
        record.planIds = planIds.slice(0, MAX_RECORDED_PLAN_IDS);
        record.memorySummary = memorySummary;
        record.updatedAt = new Date().toISOString();
        record.settingsOverride = sanitizeConversationSettingsOverride(
          record.settingsOverride,
        );
        writeJsonAtomic(filePath, record);
        this.#cleanupMigratedLegacyFile(migratedFrom, cid);
      }
      return memorySummary;
    });
  }

  getConversationMemory(conversationId, { limit = 5 } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return [];
    const { memorySummary } = this.#buildConversationMemoryEntries(cid, { limit });
    return memorySummary;
  }

  #rebuildConversationIndexFromPlans() {
    const latestByCid = new Map();
    if (!fs.existsSync(this.plansDir)) return {};
    let files = [];
    try {
      files = fs.readdirSync(this.plansDir).filter((f) => f.endsWith('.json'));
    } catch {
      return {};
    }
    for (const f of files) {
      const p = normalizeLoadedPlan(readJsonSafe(path.join(this.plansDir, f), null));
      if (!p || !p.id) continue;
      const cid = normalizeConversationId(p.conversationId);
      if (!cid) continue;
      const prev = latestByCid.get(cid);
      if (
        !prev ||
        compareIsoDesc(
          p.createdAt || p.updatedAt,
          prev.createdAt || prev.updatedAt,
        ) < 0
      ) {
        latestByCid.set(cid, p);
      }
    }
    const rebuilt = {};
    for (const [cid, plan] of latestByCid.entries()) {
      rebuilt[cid] = plan.id;
    }
    return rebuilt;
  }

  #readConversationIndexRaw() {
    const res = readJsonStrict(this.conversationIndexPath, { maxAttempts: 4 });
    if (res.status === 'missing') {
      return { status: 'missing', data: {} };
    }
    if (
      res.status === 'ok' &&
      res.data &&
      typeof res.data === 'object' &&
      !Array.isArray(res.data)
    ) {
      return { status: 'ok', data: res.data };
    }
    if (res.status === 'io_error') {
      return { status: 'io_error', data: {}, error: res.error };
    }
    return { status: 'corrupt', data: null };
  }

  getConversationIndex() {
    const raw = this.#readConversationIndexRaw();
    if (raw.status === 'ok' || raw.status === 'missing') {
      return raw.data;
    }
    if (raw.status === 'corrupt') {
      const rebuilt = this.#rebuildConversationIndexFromPlans();
      try {
        const lockPath = `${this.conversationIndexPath}.lock`;
        withFileLock(lockPath, () => {
          const check = this.#readConversationIndexRaw();
          if (check.status === 'corrupt') {
            writeJsonAtomic(this.conversationIndexPath, rebuilt);
          }
        });
      } catch {
        // return rebuilt index even if lock is contended on read path
      }
      return rebuilt;
    }
    return {};
  }

  updateConversationIndex(mutator) {
    const lockPath = `${this.conversationIndexPath}.lock`;
    return withFileLock(lockPath, () => {
      const raw = this.#readConversationIndexRaw();
      let idx;
      let rebuilt = false;
      if (raw.status === 'corrupt') {
        idx = this.#rebuildConversationIndexFromPlans();
        rebuilt = true;
      } else {
        idx = raw.data || {};
      }
      const changed = mutator(idx);
      if (changed !== false || rebuilt) {
        writeJsonAtomic(this.conversationIndexPath, idx);
      }
      return idx;
    });
  }

  setConversationLatestPlan(conversationId, planId) {
    const cid = normalizeConversationId(conversationId);
    if (!cid || !planId) return;
    this.updateConversationIndex((idx) => {
      if (idx[cid] === planId) return false;
      idx[cid] = planId;
      return true;
    });
  }

  getConversationLatestPlan(conversationId) {
    return this.getLatestPlanForConversation(conversationId);
  }

  getLatestPlanForConversation(conversationId) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return null;

    if (fs.existsSync(this.conversationIndexPath)) {
      const idx = this.getConversationIndex();
      const mappedId = idx[cid];
      if (!mappedId) {
        return null;
      }
      const plan = this.getPlan(mappedId);
      if (plan && normalizeConversationId(plan.conversationId) === cid) {
        return plan;
      }
    }

    if (!fs.existsSync(this.plansDir)) return null;
    const matches = [];
    for (const f of fs.readdirSync(this.plansDir)) {
      if (!f.endsWith('.json')) continue;
      const p = normalizeLoadedPlan(readJsonSafe(path.join(this.plansDir, f), null));
      if (p && normalizeConversationId(p.conversationId) === cid) {
        matches.push(p);
      }
    }
    if (!matches.length) return null;
    matches.sort((a, b) =>
      compareIsoDesc(a.createdAt || a.updatedAt, b.createdAt || b.updatedAt),
    );
    const latest = matches[0];
    this.setConversationLatestPlan(cid, latest.id);
    return latest;
  }

  planPath(planId) {
    const safeId = String(planId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('Invalid planId');
    return path.join(this.plansDir, `${safeId}.json`);
  }

  withPlanLock(planId, fn, lockOptions = {}) {
    const filePath = this.planPath(planId);
    return withFileLock(`${filePath}.lock`, fn, lockOptions);
  }

  createPlan({
    swarmTitle,
    goal,
    approvalMode,
    modelSelectionMode,
    workers,
    cwd = '',
    conversationId = '',
  }) {
    const id = `plan_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const mode = approvalMode === 'auto' ? 'auto' : 'confirm';
    const selMode =
      modelSelectionMode === 'agent_auto' ? 'agent_auto' : 'global_fixed';
    const cid = normalizeConversationId(conversationId);
    const plan = {
      id,
      conversationId: cid,
      swarmTitle: String(swarmTitle || 'Codex Swarm Task').trim(),
      goal: String(goal || '').trim(),
      cwd: String(cwd || '').trim(),
      approvalMode: mode,
      modelSelectionMode: selMode,
      status: mode === 'auto' ? 'approved' : 'awaiting_approval',
      approvedBy: mode === 'auto' ? 'auto' : null,
      approvedAt: mode === 'auto' ? now : null,
      workers: Array.isArray(workers) ? workers : [],
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(this.planPath(id), plan);
    if (cid) {
      this.setConversationLatestPlan(cid, id);
      try {
        this.#recordPlanInConversation(cid, id);
      } catch {
        // never fail createPlan on conversation metadata write
      }
    }
    return plan;
  }

  getPlan(planId) {
    if (!planId) return null;
    try {
      return normalizeLoadedPlan(readJsonSafe(this.planPath(planId), null));
    } catch {
      return null;
    }
  }

  savePlan(plan) {
    plan.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.planPath(plan.id), plan);
    const cid = normalizeConversationId(plan?.conversationId);
    if (cid && plan?.id) {
      try {
        this.#recordPlanInConversation(cid, plan.id);
        // Atomically check & update latest plan inside index lock; on equal timestamp keep current latest
        this.updateConversationIndex((idx) => {
          const currentId = idx[cid];
          if (currentId === plan.id) return false;
          const curMapped = currentId ? this.getPlan(currentId) : null;
          if (
            !curMapped ||
            normalizeConversationId(curMapped.conversationId) !== cid ||
            compareIsoDesc(
              plan.createdAt || plan.updatedAt,
              curMapped.createdAt || curMapped.updatedAt,
            ) < 0
          ) {
            idx[cid] = plan.id;
            return true;
          }
          return false;
        });
      } catch {
        // never fail savePlan on conversation metadata sync
      }
    }
    return plan;
  }

  listPlans(limit = 20) {
    if (!fs.existsSync(this.plansDir)) return [];
    const files = fs
      .readdirSync(this.plansDir)
      .filter((f) => f.endsWith('.json'));
    const plans = [];
    for (const f of files) {
      const p = normalizeLoadedPlan(readJsonSafe(path.join(this.plansDir, f), null));
      if (p) plans.push(p);
    }
    plans.sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(
        String(a.updatedAt || a.createdAt || ''),
      ),
    );
    return limit > 0 ? plans.slice(0, limit) : plans;
  }

  listAllPlans() {
    return this.listPlans(0);
  }

  getReclaimStatus() {
    const saved = readJsonSafe(this.reclaimStatusPath, null);
    if (!saved || typeof saved !== 'object') {
      return {
        lastReclaimAt: null,
        lastReclaimMode: null,
        lastSummary: null,
      };
    }
    return {
      lastReclaimAt: saved.lastReclaimAt || null,
      lastReclaimMode: saved.lastReclaimMode || null,
      lastSummary: saved.lastSummary || null,
    };
  }

  saveReclaimStatus(status) {
    const next = {
      lastReclaimAt: status?.lastReclaimAt || new Date().toISOString(),
      lastReclaimMode: status?.lastReclaimMode || 'manual',
      lastSummary: status?.lastSummary || null,
    };
    writeJsonAtomic(this.reclaimStatusPath, next);
    return next;
  }

  deletePlanAndWorkerFiles(planId) {
    const safeId = String(planId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return { removed: false, error: 'Invalid planId' };
    const planFile = path.join(this.plansDir, `${safeId}.json`);
    const planObj = readJsonSafe(planFile, null);
    const affectedCids = new Set();
    const planCid = normalizeConversationId(planObj?.conversationId);
    if (planCid) affectedCids.add(planCid);

    // Resolve conversationId from conversation-index.json beforehand in case plan JSON is unreadable/missing cid
    try {
      const idx = this.getConversationIndex();
      for (const [convKey, mappedPlanId] of Object.entries(idx)) {
        if (mappedPlanId === safeId) {
          const normKey = normalizeConversationId(convKey);
          if (normKey) affectedCids.add(normKey);
        }
      }
    } catch {
      // ignore index lookup failure before unlink
    }

    // Unlink plan file FIRST; if it fails with anything other than ENOENT, stop immediately
    // without touching worker state files, conversation-index.json, or conversation records.
    let planUnlinked = false;
    try {
      fs.unlinkSync(planFile);
      planUnlinked = true;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        return {
          removed: false,
          error: err?.message || String(err || 'Failed to unlink plan file'),
        };
      }
    }

    let workerDirRemoved = false;
    const workerDir = path.join(this.workersDir, safeId);
    if (fs.existsSync(workerDir)) {
      try {
        fs.rmSync(workerDir, { recursive: true, force: true });
        workerDirRemoved = true;
      } catch {
        // ignore worker dir cleanup error after plan unlink
      }
    }

    // Keep conversation-index.json clean of dangling pointers (under lock)
    if (fs.existsSync(this.conversationIndexPath) || affectedCids.size > 0) {
      try {
        this.updateConversationIndex((idx) => {
          let changed = false;
          for (const [convKey, mappedPlanId] of Object.entries(idx)) {
            if (mappedPlanId === safeId) {
              delete idx[convKey];
              const normKey = normalizeConversationId(convKey);
              if (normKey) affectedCids.add(normKey);
              changed = true;
            }
          }
          if (affectedCids.size > 0) {
            const remainingPlans = this.listAllPlans();
            for (const cid of affectedCids) {
              if (!idx[cid]) {
                let best = null;
                for (const p of remainingPlans) {
                  if (normalizeConversationId(p.conversationId) !== cid) continue;
                  if (
                    !best ||
                    compareIsoDesc(
                      p.createdAt || p.updatedAt,
                      best.createdAt || best.updatedAt,
                    ) < 0
                  ) {
                    best = p;
                  }
                }
                if (best) {
                  idx[cid] = best.id;
                  changed = true;
                }
              }
            }
          }
          return changed;
        });
      } catch {
        // never fail cleanup if conversation index update fails
      }
    }

    // Never delete conversations/<safeCid>.json (preserves settingsOverride); only prune deleted planId
    for (const cid of affectedCids) {
      try {
        this.updateConversationRecord(cid, (rec, meta) => {
          if (!meta.exists) return false;
          const nextPlanIds = rec.planIds.filter((id) => id !== safeId);
          const nextMemory = rec.memorySummary.filter((m) => m.planId !== safeId);
          if (
            nextPlanIds.length === rec.planIds.length &&
            nextMemory.length === rec.memorySummary.length
          ) {
            return false;
          }
          rec.planIds = nextPlanIds;
          rec.memorySummary = nextMemory;
          return true;
        });
      } catch {
        // never fail plan cleanup if conversation metadata update fails or file is unreadable
      }
    }

    return { removed: planUnlinked || workerDirRemoved };
  }

  approvePlan(planId, { decision = 'approve', actor = 'user', note = '' } = {}) {
    const plan = this.getPlan(planId);
    if (!plan) {
      const err = new Error(`Plan "${planId}" not found.`);
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }
    const now = new Date().toISOString();
    const cleanNote = String(note || '').trim();

    if (decision === 'revise') {
      if (plan.status === 'launched') {
        const err = new Error(`Plan "${planId}" is already launched and cannot be returned for revision.`);
        err.code = 'PLAN_ALREADY_LAUNCHED';
        throw err;
      }
      plan.status = 'revision_requested';
      plan.revisedAt = plan.revisedAt || now;
      if (cleanNote) {
        plan.revisionNote = cleanNote;
        plan.approvalNote = cleanNote;
      }
      return this.savePlan(plan);
    }

    if (decision === 'cancel' || decision === 'reject') {
      if (plan.status === 'launched') {
        const err = new Error(`Plan "${planId}" is already launched; use codex_worker_stop instead.`);
        err.code = 'PLAN_ALREADY_LAUNCHED';
        throw err;
      }
      if (plan.status === 'cancelled') {
        if (cleanNote && cleanNote !== plan.approvalNote) {
          plan.approvalNote = cleanNote;
          return this.savePlan(plan);
        }
        return plan;
      }
      plan.status = 'cancelled';
      plan.cancelledAt = plan.cancelledAt || now;
      if (cleanNote) plan.approvalNote = cleanNote;
      return this.savePlan(plan);
    }

    // Idempotent approve: never downgrade already-launched plan back to approved
    if (plan.status === 'launched') {
      return plan;
    }
    if (plan.status === 'cancelled' || plan.status === 'revision_requested') {
      const err = new Error(`Plan "${planId}" is already ${plan.status} and cannot be approved.`);
      err.code = 'PLAN_ALREADY_CLOSED';
      throw err;
    }
    if (plan.status === 'approved') {
      if (cleanNote && cleanNote !== plan.approvalNote) {
        plan.approvalNote = cleanNote;
        return this.savePlan(plan);
      }
      return plan;
    }
    plan.status = 'approved';
    plan.approvedBy = actor;
    plan.approvedAt = plan.approvedAt || now;
    plan.approvalNote = cleanNote;
    return this.savePlan(plan);
  }

  assertPlanApproved(planId) {
    const plan = this.getPlan(planId);
    if (!plan) {
      const err = new Error(`Plan "${planId}" not found.`);
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }
    if (plan.status === 'cancelled') {
      const err = new Error(`Plan "${planId}" was rejected/cancelled by the user.`);
      err.code = 'PLAN_CANCELLED';
      throw err;
    }
    if (plan.status === 'revision_requested') {
      const err = new Error(
        `Plan "${planId}" was returned for revision by the user. Create a revised plan matching the user's feedback.`,
      );
      err.code = 'PLAN_REVISION_REQUESTED';
      throw err;
    }
    if (plan.status !== 'approved' && plan.status !== 'launched') {
      const err = new Error(
        `APPROVAL_REQUIRED: Plan "${planId}" is currently "${plan.status}". Wait for the user to click Approve on the inline roster card before launching Codex workers.`,
      );
      err.code = 'APPROVAL_REQUIRED';
      throw err;
    }
    return plan;
  }

  markPlanLaunched(planId) {
    const plan = this.assertPlanApproved(planId);
    plan.status = 'launched';
    plan.launchedAt = plan.launchedAt || new Date().toISOString();
    return this.savePlan(plan);
  }

  workerStatePath(planId, workerName) {
    const safePlan = sanitizeSafeFileStem(planId, 'plan');
    const safeWorker = sanitizeSafeFileStem(workerName, 'worker');
    return path.join(this.workersDir, safePlan, `${safeWorker}.json`);
  }

  withWorkerLeaseLock(planId, workerName, fn, lockOptions = {}) {
    const statePath = this.workerStatePath(planId, workerName);
    return withFileLock(`${statePath}.lock`, fn, lockOptions);
  }

  withWorkerLock(planId, workerName, fn, lockOptions = {}) {
    return this.withWorkerLeaseLock(planId, workerName, fn, lockOptions);
  }

  /**
   * Atomically inspect worker state and claim a running lease across concurrent MCP instances.
   * Returns:
   * - `{ claimed: true, reason: 'claimed', state, previousState }`
   * - `{ claimed: false, reason: 'busy' | 'already_started' | 'no_thread_id' | 'session_reclaimed', state }`
   */
  claimWorkerLease(
    planId,
    workerName,
    {
      ownerInstanceId = null,
      ownerPid = process.pid,
      leaseMs = DEFAULT_LEASE_MS,
      mode = 'start',
      allowRetryFailed = false,
      buildInitialState = null,
      lockOptions = {},
      nowMs = Date.now(),
    } = {},
  ) {
    return this.withWorkerLeaseLock(
      planId,
      workerName,
      () => {
        const existing = this.getWorkerState(planId, workerName);
        const nowIso = new Date(nowMs).toISOString();
        const isLiveActive = Boolean(
          existing &&
            (existing.status === 'running' || existing.status === 'stopping') &&
            (!hasWorkerLeaseMetadata(existing) ||
              isWorkerLeaseAlive(existing, { leaseMs, nowMs })),
        );

        if (mode === 'resume') {
          if (!existing || !existing.threadId) {
            return {
              claimed: false,
              reason: 'no_thread_id',
              state: existing || null,
            };
          }
          if (existing.sessionReclaimedAt || existing.reclaimedAt) {
            return {
              claimed: false,
              reason: 'session_reclaimed',
              state: existing,
            };
          }
          if (isLiveActive) {
            return {
              claimed: false,
              reason: 'busy',
              state: existing,
            };
          }
        } else {
          // mode === 'start'
          if (isLiveActive) {
            return {
              claimed: false,
              reason: 'busy',
              state: existing,
            };
          }
          if (existing) {
            const canRetryThisFailed =
              allowRetryFailed && existing.status === 'failed';
            const alreadyRan =
              existing.status === 'running' ||
              existing.status === 'stopping' ||
              existing.status === 'completed' ||
              existing.status === 'cancelled' ||
              existing.status === 'interrupted' ||
              (existing.status === 'failed' && !canRetryThisFailed) ||
              (!canRetryThisFailed &&
                ((Array.isArray(existing.turns) && existing.turns.length > 0) ||
                  Boolean(existing.threadId)));
            if (alreadyRan) {
              return {
                claimed: false,
                reason: 'already_started',
                state: existing,
              };
            }
          }
        }

        const leasePatch = {
          status: 'running',
          ownerInstanceId: ownerInstanceId || null,
          ownerPid: ownerPid ?? process.pid,
          heartbeatAt: nowIso,
          finishedAt: null,
          error: null,
        };
        const extra =
          typeof buildInitialState === 'function'
            ? buildInitialState(existing, leasePatch) || {}
            : buildInitialState && typeof buildInitialState === 'object'
              ? buildInitialState
              : {};
        const nextPatch = {
          ...leasePatch,
          ...extra,
          status: 'running',
          ownerInstanceId: leasePatch.ownerInstanceId,
          ownerPid: leasePatch.ownerPid,
          heartbeatAt: extra.heartbeatAt || leasePatch.heartbeatAt,
          finishedAt: null,
          error: null,
        };
        const nextState = this.upsertWorkerState(planId, workerName, nextPatch);
        return {
          claimed: true,
          reason: 'claimed',
          state: nextState,
          previousState: existing,
        };
      },
      lockOptions,
    );
  }

  getWorkerState(planId, workerName) {
    return readJsonSafe(this.workerStatePath(planId, workerName), null);
  }

  upsertWorkerState(planId, workerName, patch) {
    const prev = this.getWorkerState(planId, workerName);
    const existing = prev || {
      planId,
      workerName,
      status: 'pending',
      threadId: null,
      workingDirectory: '',
      worktreePath: null,
      branch: null,
      repoRoot: null,
      ownerInstanceId: null,
      ownerPid: null,
      heartbeatAt: null,
      currentActivity: '',
      lastMessage: '',
      turns: [],
      usage: null,
      totalUsage: {
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
      },
      changedFiles: [],
      recentEvents: [],
      error: null,
      finishedAt: null,
      sessionReclaimedAt: null,
      worktreeReclaimedAt: null,
      reclaimError: null,
      reclaimAttempts: 0,
      createdAt: new Date().toISOString(),
    };
    const next = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.workerStatePath(planId, workerName), next);

    const isTerminal = TERMINAL_WORKER_STATUSES.has(next.status);
    const statusChanged = prev?.status !== next.status;
    const reclaimChanged =
      (prev?.sessionReclaimedAt || null) !== (next.sessionReclaimedAt || null) ||
      (prev?.reclaimedAt || null) !== (next.reclaimedAt || null) ||
      (prev?.worktreeReclaimedAt || null) !== (next.worktreeReclaimedAt || null);
    const prevFiles = Array.isArray(prev?.changedFiles) ? prev.changedFiles : [];
    const nextFiles = Array.isArray(next.changedFiles) ? next.changedFiles : [];
    const changedFilesChanged =
      prevFiles.length !== nextFiles.length ||
      prevFiles.some((f, idx) => f !== nextFiles[idx]);
    const summaryChanged =
      isTerminal &&
      ((prev?.lastMessage || '') !== (next.lastMessage || '') ||
        (prev?.error || null) !== (next.error || null) ||
        (prev?.threadId || null) !== (next.threadId || null) ||
        (prev?.finishedAt || null) !== (next.finishedAt || null) ||
        changedFilesChanged);

    if ((isTerminal && (statusChanged || summaryChanged || !prev)) || reclaimChanged) {
      try {
        const plan = this.getPlan(planId);
        const cid = normalizeConversationId(plan?.conversationId);
        if (cid) {
          this.refreshConversationMemory(cid);
        }
      } catch {
        // never fail upsertWorkerState if conversation metadata update fails
      }
    }

    return next;
  }

  saveWorkerState(state) {
    if (!state || typeof state !== 'object' || !state.planId || !state.workerName) {
      throw new Error('saveWorkerState requires state with planId and workerName.');
    }
    return this.upsertWorkerState(state.planId, state.workerName, state);
  }

  listWorkerStates(planId) {
    const safePlan = sanitizeSafeFileStem(planId, '');
    const dir = path.join(this.workersDir, safePlan);
    if (!safePlan || !fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJsonSafe(path.join(dir, f), null))
      .filter(Boolean);
  }

  /**
   * Called on MCP server startup: transitions stale "running" worker state to
   * "interrupted" ONLY when safe across multiple concurrent MCP instances:
   * - belongs to this `ownerInstanceId`, OR
   * - has no lease metadata (legacy v2.5.0 state), OR
   * - `heartbeatAt` is older than `leaseMs` AND `ownerPid` is confirmed not alive.
   */
  recoverInterruptedWorkers({
    ownerInstanceId = null,
    leaseMs = DEFAULT_LEASE_MS,
    nowMs = Date.now(),
  } = {}) {
    if (!fs.existsSync(this.workersDir)) return [];
    const recovered = [];
    const effectiveLeaseMs =
      Number.isFinite(Number(leaseMs)) && Number(leaseMs) > 0
        ? Number(leaseMs)
        : DEFAULT_LEASE_MS;
    const now = new Date(nowMs).toISOString();
    let planDirs = [];
    try {
      planDirs = fs.readdirSync(this.workersDir, { withFileTypes: true });
    } catch {
      return [];
    }

    for (const dirent of planDirs) {
      if (!dirent.isDirectory()) continue;
      const planDir = path.join(this.workersDir, dirent.name);
      let files = [];
      try {
        files = fs.readdirSync(planDir).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const file of files) {
        const filePath = path.join(planDir, file);
        const quickSt = readJsonSafe(filePath, null);
        if (
          !quickSt ||
          (quickSt.status !== 'running' && quickSt.status !== 'stopping')
        ) {
          continue;
        }

        const evalShouldRecover = (st) => {
          if (!st || (st.status !== 'running' && st.status !== 'stopping')) {
            return false;
          }
          const hasLease = hasWorkerLeaseMetadata(st);
          const ownedBySelf = Boolean(
            ownerInstanceId &&
              st.ownerInstanceId &&
              st.ownerInstanceId === ownerInstanceId,
          );
          if (ownedBySelf || !hasLease) {
            return true;
          }
          const hbMs = Date.parse(st.heartbeatAt || '');
          const heartbeatStale =
            !Number.isFinite(hbMs) || nowMs - hbMs >= effectiveLeaseMs;
          const pidAlive = isProcessAlive(st.ownerPid);
          return heartbeatStale && !pidAlive;
        };

        if (!evalShouldRecover(quickSt)) continue;

        let recoveredItem = null;
        try {
          withFileLock(
            `${filePath}.lock`,
            () => {
              const st = readJsonSafe(filePath, null);
              if (!evalShouldRecover(st)) return;

              const recentEvents = Array.isArray(st.recentEvents)
                ? st.recentEvents.slice(-39)
                : [];
              recentEvents.push({
                ts: now,
                type: 'interrupted',
                text: 'Worker interrupted by server restart',
              });
              const updated = {
                ...st,
                status: 'interrupted',
                ownerInstanceId: null,
                ownerPid: null,
                heartbeatAt: null,
                currentActivity: 'Interrupted by server restart',
                error:
                  st.error ||
                  'Worker interrupted by server restart (resume via codex_worker_send if threadId exists).',
                recentEvents,
                finishedAt: st.finishedAt || now,
                interruptedAt: now,
                updatedAt: now,
              };
              writeJsonAtomic(filePath, updated);
              recoveredItem = {
                planId: updated.planId || dirent.name,
                workerName: updated.workerName || file.replace(/\.json$/, ''),
              };
            },
            { timeoutMs: 500 },
          );
        } catch (err) {
          if (err && err.code === 'FILE_LOCK_TIMEOUT') {
            continue;
          }
          throw err;
        }
        if (recoveredItem) {
          recovered.push(recoveredItem);
        }
      }
    }

    if (recovered.length > 0) {
      try {
        const refreshedCids = new Set();
        for (const item of recovered) {
          const plan = this.getPlan(item.planId);
          const cid = normalizeConversationId(plan?.conversationId);
          if (cid && !refreshedCids.has(cid)) {
            refreshedCids.add(cid);
            this.refreshConversationMemory(cid);
          }
        }
      } catch {
        // never fail startup recovery if conversation memory refresh fails
      }
    }

    return recovered;
  }
}
