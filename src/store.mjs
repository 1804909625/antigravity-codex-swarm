import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSharedPluginDataDir } from './data-dir.mjs';
import {
  DEFAULT_SETTINGS,
  makeDedupedWorkerName,
  normalizeAgentModelEfforts,
  normalizeContextThresholdPct,
  normalizeReclaimTtlHours,
  normalizeSlugList,
  normalizeWorkerApiIdleTimeoutMin,
  normalizeWorkerCmdIdleWarnMin,
  normalizeWorkerLongRunWarnMin,
} from './router.mjs';

export { resolveSharedPluginDataDir };

export function resolveDataDir(explicitDir, env = process.env) {
  return resolveSharedPluginDataDir(env, explicitDir);
}

export function normalizeConversationId(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw).trim();
}

export function isPlanInDisplayConversation(plan, conversationId) {
  const cid = normalizeConversationId(conversationId);
  return Boolean(cid && plan && (
    normalizeConversationId(plan.conversationId) === cid ||
    normalizeConversationId(plan.parentConversationId) === cid
  ));
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
export const TERMINAL_WORKER_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

/**
 * Compute a stable deduplication signature for a worker's terminal state.
 * Returns null for non-terminal states (pending / running / stopping).
 * Because `finishedAt` is populated once on transition into a terminal status
 * and cleared on restart to `running`, later metadata/reclaim updates do not
 * churn the signature while retries/follow-ups always produce a new one.
 */
export function getWorkerWakeSignature(st) {
  if (!st || !TERMINAL_WORKER_STATUSES.has(st.status)) return null;
  const turnsLen = Array.isArray(st.turns) ? st.turns.length : 0;
  const stamp = st.finishedAt || st.interruptedAt || st.completedAt || '';
  return `${st.status}|${stamp}|${turnsLen}`;
}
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
  if (plan.status === 'merged') return false;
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
  if (isIsolatedWorktree) {
    if (ws.worktreeCleaned || !ws.worktreePath) {
      return false;
    }
    try {
      if (
        !fs.existsSync(ws.worktreePath) ||
        !fs.statSync(ws.worktreePath).isDirectory()
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (ws.workingDirectory) {
    try {
      if (
        !fs.existsSync(ws.workingDirectory) ||
        !fs.statSync(ws.workingDirectory).isDirectory()
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

const POLICY_BLOCKED_ERROR_RE =
  /flagged\s+for\s+possible\s+cybersecurity\s+risk|daybreak\s+access|content\s+was\s+flagged|safety\s+system\s+blocked|policy\s+violation/i;

export function isWorkerPolicyBlockedError(errorLike) {
  if (!errorLike) return false;
  const text =
    typeof errorLike === 'string'
      ? errorLike
      : typeof errorLike === 'object'
        ? String(errorLike.message || errorLike.error || '')
        : String(errorLike);
  return Boolean(text && POLICY_BLOCKED_ERROR_RE.test(text));
}

export function inspectWorkerResumability(ws, planWorker = null) {
  if (!ws || typeof ws !== 'object') {
    return {
      resumable: false,
      reason: 'no_state',
      workingDirResumable: false,
      policyBlocked: false,
    };
  }
  const status = String(ws.status || '').trim();
  const lastTurnErr =
    Array.isArray(ws.turns) && ws.turns.length > 0
      ? ws.turns[ws.turns.length - 1]?.error || ''
      : '';
  const policyBlocked =
    status === 'failed' &&
    (isWorkerPolicyBlockedError(ws.error) || isWorkerPolicyBlockedError(lastTurnErr));
  const workingDirResumable = isWorkerWorkingDirResumable(ws, planWorker);

  if (status === 'running' || status === 'stopping') {
    return {
      resumable: false,
      reason: 'active',
      workingDirResumable,
      policyBlocked: false,
    };
  }
  const threadId = ws.threadId ? String(ws.threadId).trim() : '';
  if (!threadId) {
    return {
      resumable: false,
      reason: 'no_thread',
      workingDirResumable,
      policyBlocked,
    };
  }
  if (ws.archivedAt || ws.memoryState === 'archived') {
    return {
      resumable: false,
      reason: 'archived',
      workingDirResumable,
      policyBlocked,
    };
  }
  if (ws.sessionReclaimedAt || ws.reclaimedAt) {
    return {
      resumable: false,
      reason: 'session_reclaimed',
      workingDirResumable,
      policyBlocked,
    };
  }
  if (!workingDirResumable) {
    return {
      resumable: false,
      reason: 'workdir_removed',
      workingDirResumable: false,
      policyBlocked,
    };
  }
  if (policyBlocked) {
    return {
      resumable: false,
      reason: 'policy_blocked',
      workingDirResumable: true,
      policyBlocked: true,
    };
  }
  return {
    resumable: true,
    reason: null,
    workingDirResumable: true,
    policyBlocked: false,
  };
}

export function isWorkerStateResumable(ws, planWorker = null) {
  return inspectWorkerResumability(ws, planWorker).resumable;
}

const WORKER_POLICY_NORMALIZERS = {
  workerApiIdleTimeoutMin: normalizeWorkerApiIdleTimeoutMin,
  workerCmdIdleWarnMin: normalizeWorkerCmdIdleWarnMin,
  workerLongRunWarnMin: normalizeWorkerLongRunWarnMin,
  workerContextAutoCompactPct: normalizeContextThresholdPct,
  workerContextBlockPct: normalizeContextThresholdPct,
};

export const CONVERSATION_OVERRIDABLE_KEYS = Object.freeze([
  'defaultApprovalMode',
  'modelSelectionMode',
  'defaultCodexModel',
  'defaultCodexEffort',
  'defaultCodexServiceTier',
  'agentAllowedModels',
  'agentModelEfforts',
  ...Object.keys(WORKER_POLICY_NORMALIZERS),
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

function readJsonFailClosed(
  filePath,
  {
    missingValue = null,
    entityName = 'JSON file',
    errorCodePrefix = 'STORE',
    expectObject = false,
    maxAttempts = 6,
  } = {},
) {
  const res = readJsonStrict(filePath, { maxAttempts });
  if (res.status === 'missing') {
    return missingValue;
  }
  if (res.status === 'ok') {
    if (
      expectObject &&
      (!res.data || typeof res.data !== 'object' || Array.isArray(res.data))
    ) {
      const err = new Error(
        `${entityName} "${filePath}" does not contain a JSON object.`,
      );
      err.code = `${errorCodePrefix}_CORRUPT`;
      err.filePath = filePath;
      throw err;
    }
    return res.data;
  }
  if (res.status === 'io_error') {
    const err = new Error(
      `Failed to read ${entityName} "${filePath}": ${res.error?.message || res.error}`,
    );
    err.code = `${errorCodePrefix}_READ_FAILED`;
    err.originalCode = res.error?.code || null;
    err.filePath = filePath;
    err.cause = res.error;
    throw err;
  }
  const err = new Error(
    `${entityName} "${filePath}" contains corrupt JSON: ${res.error?.message || res.error}`,
  );
  err.code = `${errorCodePrefix}_CORRUPT`;
  err.originalCode = 'CORRUPT_JSON';
  err.filePath = filePath;
  err.cause = res.error;
  throw err;
}

const LOCK_CONTEXT = new AsyncLocalStorage();
const LIVE_PID_HARD_STALE_MIN_MS = 5 * 60 * 1000;

function normalizeLockKey(lockPath) {
  const resolved = path.resolve(lockPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return val;
  }
  if (typeof val === 'string' && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return NaN;
}

function parseLockMetadata(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const token =
        typeof parsed.token === 'string' && parsed.token ? parsed.token : null;
      const pidNum = Number(parsed.pid);
      const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
      const acquiredAtMs = parseTimestampMs(parsed.acquiredAt);
      const heartbeatAtMs = parseTimestampMs(parsed.heartbeatAt);
      return {
        token,
        pid,
        acquiredAtMs,
        heartbeatAtMs,
        raw: parsed,
      };
    }
  } catch {
    // legacy / non-JSON lock format
  }
  return null;
}

function parseLockToken(rawText) {
  return parseLockMetadata(rawText)?.token || null;
}

function isLockReapable(meta, stat, nowMs, effectiveStaleMs) {
  if (meta && meta.pid) {
    if (!isProcessAlive(meta.pid)) {
      // Confirmed dead PID (ESRCH): reclaim promptly without waiting for staleMs.
      return true;
    }
    // Holder PID is alive (kill(pid, 0) succeeded or returned EPERM).
    // NEVER steal a lock with a recent heartbeat, nor steal prematurely during a long sync op.
    if (
      Number.isFinite(meta.heartbeatAtMs) &&
      nowMs - meta.heartbeatAtMs <= effectiveStaleMs
    ) {
      return false;
    }
    const lastSignalMs = Math.max(
      Number.isFinite(meta.heartbeatAtMs) ? meta.heartbeatAtMs : 0,
      Number.isFinite(meta.acquiredAtMs) ? meta.acquiredAtMs : 0,
      Number.isFinite(stat?.mtimeMs) ? stat.mtimeMs : 0,
    );
    const liveHardLimitMs = Math.max(
      effectiveStaleMs * 30,
      LIVE_PID_HARD_STALE_MIN_MS,
    );
    if (lastSignalMs > 0 && nowMs - lastSignalMs <= liveHardLimitMs) {
      return false;
    }
    return lastSignalMs > 0 && nowMs - lastSignalMs > liveHardLimitMs;
  }
  // Legacy or corrupt lock file without a valid PID: fall back to mtime age check.
  return Boolean(stat && nowMs - stat.mtimeMs > effectiveStaleMs);
}

export function withFileLock(
  lockPath,
  fn,
  { timeoutMs = 2000, staleMs = 10_000, renewIntervalMs = null } = {},
) {
  const lockKey = normalizeLockKey(lockPath);
  const heldLocks = LOCK_CONTEXT.getStore();
  const existingHandle = heldLocks?.get(lockKey);
  if (existingHandle && !existingHandle.released) {
    // Safe in-context re-entrancy for nested store operations on the same call chain.
    return fn();
  }

  ensureDir(path.dirname(lockPath));
  const effectiveTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0
      ? Number(timeoutMs)
      : 2000;
  const effectiveStaleMs =
    Number.isFinite(Number(staleMs)) && Number(staleMs) > 0
      ? Number(staleMs)
      : 10_000;
  const effectiveRenewMs =
    Number.isFinite(Number(renewIntervalMs)) && Number(renewIntervalMs) > 0
      ? Number(renewIntervalMs)
      : Math.max(50, Math.min(2000, Math.floor(effectiveStaleMs / 3)));

  const token = crypto.randomBytes(12).toString('hex');
  const acquiredAtIso = new Date().toISOString();
  const buildLockPayload = (heartbeatAtIso) =>
    JSON.stringify({
      pid: process.pid,
      token,
      acquiredAt: acquiredAtIso,
      heartbeatAt: heartbeatAtIso,
    }) + '\n';
  let latestPayload = buildLockPayload(acquiredAtIso);

  const deadline = Date.now() + effectiveTimeoutMs;
  let acquired = false;

  const tryReapStaleLock = () => {
    let stat1;
    let raw1;
    try {
      stat1 = fs.statSync(lockPath);
      raw1 = fs.readFileSync(lockPath, 'utf8');
    } catch (err) {
      return Boolean(err && err.code === 'ENOENT');
    }

    const meta1 = parseLockMetadata(raw1);
    const token1 = meta1?.token || null;
    if (!isLockReapable(meta1, stat1, Date.now(), effectiveStaleMs)) {
      return false;
    }

    // Re-verify lock content/token/mtime right before claiming the stale or dead-pid lock
    let stat2;
    let raw2;
    try {
      stat2 = fs.statSync(lockPath);
      raw2 = fs.readFileSync(lockPath, 'utf8');
    } catch (err) {
      return Boolean(err && err.code === 'ENOENT');
    }
    const meta2 = parseLockMetadata(raw2);
    const token2 = meta2?.token || null;
    if (
      raw2 !== raw1 ||
      token2 !== token1 ||
      stat2.mtimeMs !== stat1.mtimeMs ||
      !isLockReapable(meta2, stat2, Date.now(), effectiveStaleMs)
    ) {
      return false;
    }

    // Move stale/dead lock to a unique tombstone so at most one reaper deletes it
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
        fs.writeSync(fd, latestPayload);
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

  const lockHandle = { released: false };
  let renewTimer = null;

  const stopRenewTimer = () => {
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  };

  const renewHeartbeat = () => {
    if (lockHandle.released) {
      stopRenewTimer();
      return;
    }
    try {
      const currentRaw = fs.readFileSync(lockPath, 'utf8');
      const currentToken = parseLockToken(currentRaw);
      if (currentToken !== token && currentRaw !== latestPayload) {
        stopRenewTimer();
        return;
      }
      const nextPayload = buildLockPayload(new Date().toISOString());
      const tmpRenewPath = `${lockPath}.renew.${token}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmpRenewPath, nextPayload, 'utf8');
        fs.renameSync(tmpRenewPath, lockPath);
        latestPayload = nextPayload;
      } finally {
        try {
          if (fs.existsSync(tmpRenewPath)) fs.unlinkSync(tmpRenewPath);
        } catch {
          // ignore cleanup error
        }
      }
    } catch {
      // Transient renew failure must never crash the critical section
    }
  };

  const releaseLock = () => {
    if (lockHandle.released) return;
    lockHandle.released = true;
    stopRenewTimer();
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
      if (currentToken !== token && currentRaw !== latestPayload) {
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

  const nextHeldLocks = new Map(heldLocks || []);
  nextHeldLocks.set(lockKey, lockHandle);

  let isAsyncResult = false;
  try {
    const result = LOCK_CONTEXT.run(nextHeldLocks, fn);
    if (result && typeof result.then === 'function') {
      isAsyncResult = true;
      renewTimer = setInterval(renewHeartbeat, effectiveRenewMs);
      if (typeof renewTimer.unref === 'function') {
        renewTimer.unref();
      }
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

function findConversationRoot(cid, getParent, visited = new Set()) {
  while (cid && !visited.has(cid)) {
    visited.add(cid);
    const parent = getParent(cid);
    if (!parent) return cid;
    cid = parent;
  }
  return null;
}

function compactSummaryText(raw, maxLen = MAX_MEMORY_SUMMARY_CHARS) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function sanitizeOverridableField(key, value) {
  if (Object.hasOwn(WORKER_POLICY_NORMALIZERS, key)) {
    return WORKER_POLICY_NORMALIZERS[key](value, DEFAULT_SETTINGS[key]);
  }
  switch (key) {
    case 'defaultApprovalMode':
      return value === 'auto' ? 'auto' : 'confirm';
    case 'modelSelectionMode':
      return value === 'agent_auto' ? 'agent_auto' : 'global_fixed';
    case 'defaultCodexModel':
      return String(value || '').trim() || DEFAULT_SETTINGS.defaultCodexModel;
    case 'defaultCodexEffort':
    case 'defaultCodexServiceTier':
      return (
        String(value || '').trim().toLowerCase() ||
        DEFAULT_SETTINGS[key]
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
  const parentConversationId = normalizeConversationId(src.parentConversationId);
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
    ...(parentConversationId ? { parentConversationId } : {}),
    updatedAt:
      typeof src.updatedAt === 'string' && src.updatedAt ? src.updatedAt : null,
    ...(typeof src.settingsUpdatedAt === 'string' ? { settingsUpdatedAt: src.settingsUpdatedAt } : {}),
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
  for (const key of Object.keys(WORKER_POLICY_NORMALIZERS)) {
    result[key] = sanitizeOverridableField(key, src[key]);
  }
  // Compare only after resolving the full inheritance chain. Keep overrides sparse.
  if (result.workerContextBlockPct > 0 && result.workerContextBlockPct < result.workerContextAutoCompactPct) {
    result.workerContextBlockPct = result.workerContextAutoCompactPct;
  }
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
    this.locksDir = path.join(this.dataDir, 'locks');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.reclaimStatusPath = path.join(this.dataDir, 'reclaim-status.json');
    this.sidecarHeartbeatPath = path.join(this.dataDir, 'sidecar-heartbeat.json');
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
    ensureDir(this.locksDir);
  }

  getSettings() {
    const saved = readJsonFailClosed(this.settingsPath, {
      missingValue: {},
      entityName: 'settings file',
      errorCodePrefix: 'SETTINGS',
      expectObject: true,
    });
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
      const safePatch = patch && typeof patch === 'object' ? { ...patch } : {};
      for (const key of Object.keys(WORKER_POLICY_NORMALIZERS)) {
        if (safePatch[key] === undefined) delete safePatch[key];
      }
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
      const existing = readJsonFailClosed(this.lastActiveConversationPath, {
        missingValue: null,
        entityName: 'last active conversation file',
        errorCodePrefix: 'LAST_ACTIVE_CONVERSATION',
        expectObject: true,
      });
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
    const saved = readJsonFailClosed(this.lastActiveConversationPath, {
      missingValue: null,
      entityName: 'last active conversation file',
      errorCodePrefix: 'LAST_ACTIVE_CONVERSATION',
      expectObject: true,
    });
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
      const res = readJsonStrict(migratedFrom, { maxAttempts: 2 });
      if (
        res.status === 'ok' &&
        res.data &&
        typeof res.data === 'object' &&
        normalizeConversationId(res.data.conversationId) === cid
      ) {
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
      } else if (legacyRes.status === 'corrupt') {
        const err = new Error(
          `Legacy conversation file "${legacyPath}" contains corrupt JSON: ${legacyRes.error?.message || legacyRes.error}`,
        );
        err.code = 'CONVERSATION_CORRUPT';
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

  getConversationParent(conversationId, options) {
    return this.getConversationRecord(conversationId, options).parentConversationId || null;
  }

  resolveRootConversationId(conversationId, { strict = false, visited = new Set() } = {}) {
    return findConversationRoot(
      normalizeConversationId(conversationId),
      (cid) => this.getConversationParent(cid, { strict }),
      visited,
    );
  }

  setConversationParent(childCid, parentCid) {
    const child = normalizeConversationId(childCid);
    const parent = normalizeConversationId(parentCid);
    if (!child || !parent) {
      const err = new Error('Both conversationId and parentConversationId are required.');
      err.code = 'CONVERSATION_ID_REQUIRED';
      throw err;
    }
    // Serialize edge changes so simultaneous A -> B and B -> A cannot both pass validation.
    return withFileLock(path.join(this.locksDir, 'conversation-parents.lock'), () => {
      const root = this.resolveRootConversationId(parent, { strict: true, visited: new Set([child]) });
      if (!root) {
        const err = new Error(`Conversation parent cycle linking "${child}" to "${parent}".`);
        err.code = 'CONVERSATION_PARENT_CYCLE';
        throw err;
      }
      // A former root may already have /btw children, including sessions without a plan.
      const records = this.#listConversationRecords();
      const members = [child];
      for (const record of records.values()) {
        if (record.parentConversationId === child) members.push(record.conversationId);
      }
      for (const cid of members) {
        this.updateConversationRecord(cid, (record) => {
          if (record.parentConversationId === root) return false;
          record.parentConversationId = root;
        });
      }
      // Also repair plans created before the relationship was known. Preserve plan revisions,
      // activity ordering and reclaim TTL when only the display index changes.
      for (const plan of this.listPlansForDisplayConversation(child, 0)) {
        if (plan.parentConversationId === root) continue;
        this.withPlanLock(plan.id, () => {
          const current = this.getPlan(plan.id);
          if (!current) return;
          const ownerParent = this.getConversationParent(current.conversationId, { strict: true });
          if (ownerParent && current.parentConversationId !== ownerParent) {
            current.parentConversationId = ownerParent;
            writeJsonAtomic(this.planPath(current.id), current);
          }
        });
      }
      return root;
    });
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
    const records = [];
    let cid = normalizeConversationId(conversationId);
    let overrideReadError = null;
    try {
      const visited = new Set();
      while (cid) {
        if (visited.has(cid)) {
          const err = new Error(`Conversation settings contain a parent cycle at "${cid}".`);
          err.code = 'CONVERSATION_CORRUPT';
          throw err;
        }
        visited.add(cid);
        const { record } = this.readConversationRecordStrict(cid);
        records.push(record);
        cid = record.parentConversationId;
      }
    } catch (err) {
      if (strict) throw err;
      overrideReadError = err?.message || String(err);
    }

    const settingsOverride = records[0]?.settingsOverride || {};
    const overriddenKeys = CONVERSATION_OVERRIDABLE_KEYS.filter((key) =>
      Object.hasOwn(settingsOverride, key),
    );
    const mergedRaw = { ...globalSettings };
    let effectiveSettingsUpdatedAt = globalSettings.updatedAt || null;
    for (let i = records.length - 1; i >= 0; i--) {
      Object.assign(mergedRaw, records[i].settingsOverride);
      effectiveSettingsUpdatedAt = maxIso(effectiveSettingsUpdatedAt, records[i].settingsUpdatedAt);
    }
    return {
      settings: sanitizeSettingsObject({ ...mergedRaw, updatedAt: effectiveSettingsUpdatedAt }),
      globalSettings,
      settingsOverride,
      overrideActive: overriddenKeys.length > 0,
      overriddenKeys,
      overrideReadError,
      effectiveSettingsUpdatedAt,
      parentConversationId: records[0]?.parentConversationId || null,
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
        rec.settingsUpdatedAt = new Date().toISOString();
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
        rec.settingsUpdatedAt = new Date().toISOString();
        return true;
      });
    }

    return this.getEffectiveSettings(cid);
  }

  #listPlansForConversationInternal(
    conversationId,
    { strict = true, orderPlanIds = null, includeChildren = false } = {},
  ) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return [];
    let files = [];
    try {
      files = fs.readdirSync(this.plansDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      const readErr = new Error(
        `Failed to read plans directory "${this.plansDir}": ${err?.message || err}`,
      );
      readErr.code = 'PLANS_READ_FAILED';
      readErr.originalCode = err?.code || null;
      readErr.cause = err;
      throw readErr;
    }
    const planIdsOrder = Array.isArray(orderPlanIds)
      ? orderPlanIds
      : this.getConversationRecord(cid, { strict: Boolean(strict) }).planIds;
    const ownedPlanIdSet = new Set(planIdsOrder);
    const plans = [];
    for (const f of files) {
      const fullPath = path.join(this.plansDir, f);
      const stem = f.slice(0, -5);
      let raw;
      try {
        raw = readJsonFailClosed(fullPath, {
          missingValue: null,
          entityName: `plan file "${f}"`,
          errorCodePrefix: 'PLAN',
          expectObject: true,
        });
      } catch (err) {
        // V8: Never let a corrupt plan belonging to an unrelated conversation break a healthy session;
        // still fail closed if the corrupt file is known to belong to THIS conversation.
        if (ownedPlanIdSet.has(stem)) {
          throw err;
        }
        continue;
      }
      const p = normalizeLoadedPlan(raw);
      const matches = includeChildren
        ? isPlanInDisplayConversation(p, cid)
        : normalizeConversationId(p?.conversationId) === cid;
      if (matches) plans.push(p);
    }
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

  listPlansForDisplayConversation(conversationId, limit = 0) {
    const plans = this.#listPlansForConversationInternal(conversationId, {
      strict: false,
      includeChildren: true,
    }).filter((plan) => plan.status !== 'merged');
    return limit > 0 ? plans.slice(0, limit) : plans;
  }

  #listConversationRecords() {
    const records = new Map();
    let convFiles = [];
    try {
      convFiles = fs
        .readdirSync(this.conversationsDir)
        .filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        const readErr = new Error(
          `Failed to read conversations directory "${this.conversationsDir}": ${err?.message || err}`,
        );
        readErr.code = 'CONVERSATION_READ_FAILED';
        readErr.originalCode = err?.code || null;
        readErr.cause = err;
        throw readErr;
      }
    }
    for (const f of convFiles) {
      const res = readJsonStrict(path.join(this.conversationsDir, f), {
        maxAttempts: 4,
      });
      if (res.status === 'missing') continue;
      if (res.status !== 'ok') {
        // Skip corrupt/unreadable conversation record in session listing without modifying it
        continue;
      }
      const raw = res.data;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const cid = normalizeConversationId(raw.conversationId);
      if (!cid) continue;
      const canonicalFile = `${sanitizeConversationFileStem(cid)}.json`;
      if (!records.has(cid) || f === canonicalFile) {
        records.set(cid, normalizeConversationRecord(raw, cid));
      }
    }
    return records;
  }

  listAvailableSessions(limit = 20) {
    const records = this.#listConversationRecords();
    const getParent = (cid) => records.get(cid)?.parentConversationId;
    const byCid = new Map();
    const ensureBucket = (cid) => {
      if (!byCid.has(cid)) {
        byCid.set(cid, { plans: [], updatedAt: null, overrideActive: false });
      }
      return byCid.get(cid);
    };
    for (const [cid, record] of records) {
      const root = findConversationRoot(cid, getParent);
      if (!root) continue;
      const bucket = ensureBucket(root);
      bucket.updatedAt = maxIso(bucket.updatedAt, record.updatedAt);
      bucket.overrideActive ||= Object.keys(record.settingsOverride).length > 0;
    }

    let planFiles = [];
    try {
      planFiles = fs.readdirSync(this.plansDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        const readErr = new Error(
          `Failed to read plans directory "${this.plansDir}": ${err?.message || err}`,
        );
        readErr.code = 'PLANS_READ_FAILED';
        readErr.originalCode = err?.code || null;
        readErr.cause = err;
        throw readErr;
      }
    }
    for (const f of planFiles) {
      let raw;
      try {
        raw = readJsonFailClosed(path.join(this.plansDir, f), {
          missingValue: null,
          entityName: `plan file "${f}"`,
          errorCodePrefix: 'PLAN',
          expectObject: true,
        });
      } catch {
        // Skip unreadable/corrupt plan files in cross-conversation session discovery
        continue;
      }
      const p = normalizeLoadedPlan(raw);
      const cid = normalizeConversationId(p?.conversationId);
      if (!cid) continue;
      const root = findConversationRoot(getParent(cid) || p.parentConversationId || cid, getParent);
      if (root) ensureBucket(root).plans.push(p);
    }

    const sessions = [];
    for (const [cid, bucket] of byCid.entries()) {
      const orderMap = new Map((records.get(cid)?.planIds || []).map((id, idx) => [id, idx]));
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

      const { overrideActive } = bucket;
      let activeCount = 0;
      let resumableCount = 0;
      let latestUpdatedAt = bucket.updatedAt;
      const executedPlans = [];
      const activeAwaitingPlans = [];

      for (const p of plans) {
        let states;
        try {
          states = this.listWorkerStates(p.id);
        } catch {
          // R24: Isolate corrupt worker JSON in read-only session listing so healthy
          // sessions remain selectable on the unbound Sidecar home page.
          continue;
        }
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
      const resumeInfo = inspectWorkerResumability(ws, planWorker);
      const resumable = Boolean(
        ws &&
          status !== 'running' &&
          status !== 'stopping' &&
          resumeInfo.resumable,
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

  #readConversationIndexStrict() {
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
      const err = new Error(
        `Failed to read conversation index "${this.conversationIndexPath}": ${res.error?.message || res.error}`,
      );
      err.code = 'CONVERSATION_INDEX_READ_FAILED';
      err.originalCode = res.error?.code || null;
      err.filePath = this.conversationIndexPath;
      err.cause = res.error;
      throw err;
    }
    const err = new Error(
      `Conversation index "${this.conversationIndexPath}" contains corrupt JSON: ${res.error?.message || 'expected JSON object'}`,
    );
    err.code = 'CONVERSATION_INDEX_CORRUPT';
    err.originalCode = 'CORRUPT_JSON';
    err.filePath = this.conversationIndexPath;
    err.cause = res.error || null;
    throw err;
  }

  getConversationIndex() {
    return this.#readConversationIndexStrict().data;
  }

  updateConversationIndex(mutator) {
    const lockPath = `${this.conversationIndexPath}.lock`;
    return withFileLock(lockPath, () => {
      const raw = this.#readConversationIndexStrict();
      const idx = { ...(raw.data || {}) };
      const changed = mutator(idx);
      if (changed !== false) {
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

    const indexState = this.#readConversationIndexStrict();
    if (indexState.status === 'ok') {
      const mappedId = indexState.data[cid];
      if (!mappedId) {
        return null;
      }
      const plan = this.getPlan(mappedId);
      if (plan && plan.status !== 'merged' && normalizeConversationId(plan.conversationId) === cid) {
        return plan;
      }
    }

    let files = [];
    try {
      files = fs.readdirSync(this.plansDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      const readErr = new Error(
        `Failed to read plans directory "${this.plansDir}": ${err?.message || err}`,
      );
      readErr.code = 'PLANS_READ_FAILED';
      readErr.originalCode = err?.code || null;
      readErr.cause = err;
      throw readErr;
    }
    const ownedPlanIdSet = new Set(
      this.getConversationRecord(cid, { strict: false }).planIds || [],
    );
    const matches = [];
    for (const f of files) {
      const stem = f.slice(0, -5);
      let raw;
      try {
        raw = readJsonFailClosed(path.join(this.plansDir, f), {
          missingValue: null,
          entityName: `plan file "${f}"`,
          errorCodePrefix: 'PLAN',
          expectObject: true,
        });
      } catch (err) {
        if (ownedPlanIdSet.has(stem)) {
          throw err;
        }
        continue;
      }
      const p = normalizeLoadedPlan(raw);
      if (p && p.status !== 'merged' && normalizeConversationId(p.conversationId) === cid) {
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

  getConversationTeamInfo(conversationId) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) {
      return {
        hasTeam: false,
        teamId: null,
        teamName: null,
        taskCount: 0,
        priorTeamWorkerCount: 0,
      };
    }
    const allPlans = this.listPlansForDisplayConversation(cid, 0);
    const statesCache = new Map();
    const safeListStates = (pid) => {
      if (statesCache.has(pid)) return statesCache.get(pid);
      let states = [];
      try {
        states = this.listWorkerStates(pid);
      } catch {
        states = [];
      }
      statesCache.set(pid, states);
      return states;
    };
    const teamPlans = allPlans.filter((p) => {
      if (!p || !p.id) return false;
      if (p.status === 'approved') return true;
      return isExecutedMemoryPlan(p, safeListStates(p.id));
    });
    if (teamPlans.length === 0) {
      return {
        hasTeam: false,
        teamId: `team_${cid.slice(0, 10)}`,
        teamName: null,
        taskCount: 0,
        priorTeamWorkerCount: 0,
      };
    }
    const sortedAsc = [...teamPlans].sort((a, b) => {
      const ta = Date.parse(a.createdAt || a.updatedAt || '') || 0;
      const tb = Date.parse(b.createdAt || b.updatedAt || '') || 0;
      if (ta !== tb) return ta - tb;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    const firstPlan = sortedAsc[0];
    let priorTeamWorkerCount = 0;
    for (const p of sortedAsc) {
      const rosterCount = Array.isArray(p.workers) ? p.workers.length : 0;
      const stateCount = safeListStates(p.id).length;
      priorTeamWorkerCount += Math.max(rosterCount, stateCount);
    }
    return {
      hasTeam: true,
      teamId: firstPlan.teamId || `team_${cid.slice(0, 10)}`,
      teamName:
        String(firstPlan.teamName || firstPlan.swarmTitle || '').trim() ||
        'Codex Swarm Team',
      taskCount: sortedAsc.length,
      priorTeamWorkerCount,
    };
  }

  countActivePlanWorkers(plan, states = this.listWorkerStates(plan.id)) {
    const statuses = new Map(states.map((s) => [s.workerName, s.status]));
    // A launched roster member has no state file until the runner claims it.
    return (plan.workers || []).filter((w) =>
      ['pending', 'running', 'stopping'].includes(statuses.get(w.name) || 'pending'),
    ).length;
  }

  appendWorkersToPlan(targetPlanId, newWorkers) {
    let addedWorkers;
    // transitionPlanStatus reads, checks and saves under the target's plan lock.
    const plan = this.transitionPlanStatus(targetPlanId, 'launched', (target) => {
      const seen = new Set(target.workers.map((w) => w.name));
      const addedAt = new Date().toISOString();
      addedWorkers = newWorkers.map((worker) => {
        const name = makeDedupedWorkerName(worker.name, seen);
        seen.add(name);
        return { ...worker, name, addedAt };
      });
      target.workers.push(...addedWorkers);
    });
    return { plan, addedWorkers };
  }

  createPlan({
    swarmTitle,
    goal,
    approvalMode,
    modelSelectionMode,
    workers,
    cwd = '',
    conversationId = '',
    parentConversationId,
    targetPlanId = null,
  }) {
    const id = `plan_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const target = targetPlanId ? this.getPlan(targetPlanId) : null;
    const cid = normalizeConversationId(conversationId || target?.conversationId);
    if (targetPlanId && (target?.status !== 'launched' || normalizeConversationId(target.conversationId) !== cid)) {
      throw new Error(`Active plan "${targetPlanId}" not found in this conversation.`);
    }
    const mode = !target && approvalMode === 'auto' ? 'auto' : 'confirm';
    const selMode =
      modelSelectionMode === 'agent_auto' ? 'agent_auto' : 'global_fixed';
    if (parentConversationId != null) this.setConversationParent(cid, parentConversationId);
    const titleStr = String(swarmTitle || target?.swarmTitle || 'Codex Swarm Task').trim();
    const teamInfo = cid
      ? this.getConversationTeamInfo(cid)
      : {
          hasTeam: false,
          teamId: `team_${id.slice(-8)}`,
          teamName: null,
          taskCount: 0,
          priorTeamWorkerCount: 0,
        };
    const teamId = teamInfo.teamId || `team_${(cid || id).slice(0, 10)}`;
    const teamName = teamInfo.hasTeam ? teamInfo.teamName : titleStr;
    const cardMode = teamInfo.hasTeam ? 'add_workers' : 'create_team';
    const taskNumber = teamInfo.hasTeam ? teamInfo.taskCount + 1 : 1;
    const plan = {
      id,
      conversationId: cid,
      teamId: target?.teamId || teamId,
      teamName: target?.teamName || teamName,
      cardMode: target ? 'append_active_plan' : cardMode,
      taskNumber: target?.taskNumber || taskNumber,
      ...(target ? {
        targetPlanId: target.id,
        targetTaskNumber: target.taskNumber || teamInfo.taskCount || 1,
        targetSwarmTitle: target.swarmTitle,
        targetActiveWorkerCount: this.countActivePlanWorkers(target),
      } : {}),
      priorTeamWorkerCount: teamInfo.priorTeamWorkerCount || 0,
      swarmTitle: titleStr,
      goal: String(goal || target?.goal || '').trim(),
      cwd: String(target?.cwd ?? cwd).trim(),
      approvalMode: mode,
      modelSelectionMode: selMode,
      status: mode === 'auto' ? 'approved' : 'awaiting_approval',
      approvedBy: mode === 'auto' ? 'auto' : null,
      approvedAt: mode === 'auto' ? now : null,
      workers: Array.isArray(workers) ? workers : [],
      createdAt: now,
      updatedAt: now,
    };
    const planFilePath = this.planPath(id);
    // Pair the parent lookup and the first write with setConversationParent's record lock.
    // A concurrently linked conversation will either include this plan in backfill or create it linked.
    if (cid) {
      withFileLock(`${this.conversationPath(cid)}.lock`, () => this.#writePlanWithParent(plan));
    } else {
      writeJsonAtomic(planFilePath, plan);
    }
    if (cid) {
      try {
        this.setConversationLatestPlan(cid, id);
      } catch (err) {
        // V16 + D20: Roll back the newly written draft file under plan lock if index update
        // fails, only unlinking when on-disk plan is still our unmodified draft.
        try {
          this.withPlanLock(id, () => {
            const onDisk = this.getPlan(id);
            if (
              onDisk &&
              onDisk.status === plan.status &&
              onDisk.updatedAt === plan.updatedAt
            ) {
              fs.unlinkSync(planFilePath);
            }
          });
        } catch {
          // best-effort rollback
        }
        throw err;
      }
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
    const safeId = String(planId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return null;
    const filePath = path.join(this.plansDir, `${safeId}.json`);
    const raw = readJsonFailClosed(filePath, {
      missingValue: null,
      entityName: `plan "${planId}"`,
      errorCodePrefix: 'PLAN',
      expectObject: true,
    });
    return normalizeLoadedPlan(raw);
  }

  #writePlanWithParent(plan) {
    const parent = this.getConversationParent(plan.conversationId);
    if (parent) plan.parentConversationId = parent;
    writeJsonAtomic(this.planPath(plan.id), plan);
  }

  savePlan(plan) {
    const prevUpdatedAt = typeof plan.updatedAt === 'string' ? plan.updatedAt : '';
    let nextUpdatedAt = new Date().toISOString();
    if (prevUpdatedAt && nextUpdatedAt <= prevUpdatedAt) {
      const prevMs = Date.parse(prevUpdatedAt);
      if (Number.isFinite(prevMs)) {
        nextUpdatedAt = new Date(prevMs + 1).toISOString();
      }
    }
    plan.updatedAt = nextUpdatedAt;
    this.withPlanLock(plan.id, () => this.#writePlanWithParent(plan));
    const cid = normalizeConversationId(plan?.conversationId);
    if (cid && plan?.id) {
      try {
        this.#recordPlanInConversation(cid, plan.id);
        // Atomically check & update latest plan inside index lock; on equal timestamp keep current latest
        this.updateConversationIndex((idx) => {
          const currentId = idx[cid];
          if (plan.status === 'merged') {
            if (currentId !== plan.id) return false;
            idx[cid] = plan.mergedIntoPlanId;
            return true;
          }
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
    let files = [];
    try {
      files = fs.readdirSync(this.plansDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      const readErr = new Error(
        `Failed to read plans directory "${this.plansDir}": ${err?.message || err}`,
      );
      readErr.code = 'PLANS_READ_FAILED';
      readErr.originalCode = err?.code || null;
      readErr.cause = err;
      throw readErr;
    }
    const plans = [];
    for (const f of files) {
      const raw = readJsonFailClosed(path.join(this.plansDir, f), {
        missingValue: null,
        entityName: `plan file "${f}"`,
        errorCodePrefix: 'PLAN',
        expectObject: true,
      });
      const p = normalizeLoadedPlan(raw);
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

  /**
   * Resilient scan of all plans currently armed for Sidecar auto-wake.
   * Unlike `listPlans(50)`, never truncates older armed plans behind newer drafts
   * and skips individual unreadable/corrupt JSON files so one bad file cannot stall
   * auto-wake delivery for unrelated healthy plans.
   */
  listArmedAutoWakePlans() {
    let files = [];
    try {
      files = fs.readdirSync(this.plansDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    const armedPlans = [];
    for (const f of files) {
      let raw = null;
      try {
        raw = readJsonFailClosed(path.join(this.plansDir, f), {
          missingValue: null,
          entityName: `plan file "${f}"`,
          errorCodePrefix: 'PLAN',
          expectObject: true,
        });
      } catch {
        continue;
      }
      const p = normalizeLoadedPlan(raw);
      if (p && p.status === 'launched' && p.autoWake?.armed === true) {
        armedPlans.push(p);
      }
    }
    armedPlans.sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(
        String(a.updatedAt || a.createdAt || ''),
      ),
    );
    return armedPlans;
  }

  getReclaimStatus() {
    const saved = readJsonFailClosed(this.reclaimStatusPath, {
      missingValue: null,
      entityName: 'reclaim status file',
      errorCodePrefix: 'RECLAIM_STATUS',
      expectObject: true,
    });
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

  writeSidecarHeartbeat({
    instanceId = '',
    pid = process.pid,
    autoWakeEnabled = true,
    stopped = false,
    version = '2.8.0',
    nowMs = Date.now(),
  } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const payload = {
      pid: Number(pid) || process.pid,
      instanceId: String(instanceId || '').trim() || null,
      autoWakeEnabled: Boolean(autoWakeEnabled && !stopped),
      stopped: Boolean(stopped),
      version: String(version || '2.8.0'),
      updatedAt: nowIso,
    };
    try {
      writeJsonAtomic(this.sidecarHeartbeatPath, payload);
    } catch {
      // best-effort heartbeat write; never crash sidecar
    }
    return payload;
  }

  readSidecarHeartbeat() {
    const readRes = readJsonStrict(this.sidecarHeartbeatPath, { maxAttempts: 3 });
    if (readRes.status !== 'ok' || !readRes.data || typeof readRes.data !== 'object') {
      return null;
    }
    return readRes.data;
  }

  isSidecarAutoWakeAlive({ maxAgeMs = 35_000, nowMs = Date.now() } = {}) {
    const hb = this.readSidecarHeartbeat();
    if (!hb || hb.autoWakeEnabled !== true || hb.stopped === true) {
      return { alive: false, heartbeat: hb || null };
    }
    const updatedMs = Date.parse(hb.updatedAt || '');
    if (!Number.isFinite(updatedMs)) {
      return { alive: false, heartbeat: hb };
    }
    if (nowMs - updatedMs > maxAgeMs) {
      return { alive: false, heartbeat: hb };
    }
    const pid = Number(hb.pid);
    if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) {
      return { alive: false, heartbeat: hb };
    }
    return { alive: true, heartbeat: hb };
  }

  deletePlanAndWorkerFiles(planId) {
    const safeId = String(planId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return { removed: false, error: 'Invalid planId' };
    const planFile = path.join(this.plansDir, `${safeId}.json`);
    const planRead = readJsonStrict(planFile, { maxAttempts: 4 });
    if (planRead.status === 'io_error') {
      return {
        removed: false,
        error:
          planRead.error?.message ||
          String(planRead.error || 'Failed to read plan file before deletion'),
      };
    }
    const planObj = planRead.status === 'ok' ? planRead.data : null;
    const affectedCids = new Set();
    const planCid = normalizeConversationId(planObj?.conversationId);
    if (planCid) affectedCids.add(planCid);

    // Resolve conversationId from conversation-index.json beforehand in case plan JSON is missing cid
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
    let workerDirError = null;
    const workerDir = path.join(this.workersDir, safeId);
    let workerDirExists = false;
    try {
      fs.lstatSync(workerDir);
      workerDirExists = true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        workerDirError = err?.message || String(err);
      }
    }
    if (workerDirExists) {
      try {
        fs.rmSync(workerDir, { recursive: true, force: true });
        try {
          fs.lstatSync(workerDir);
          workerDirError = `Worker directory "${workerDir}" still exists after removal`;
        } catch (checkErr) {
          if (checkErr && checkErr.code === 'ENOENT') {
            workerDirRemoved = true;
          } else {
            workerDirError = checkErr?.message || String(checkErr);
          }
        }
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          workerDirRemoved = true;
        } else {
          workerDirError =
            err?.message || String(err || 'Failed to remove worker directory');
        }
      }
    }

    // Keep conversation-index.json clean of dangling pointers (under lock)
    if (planUnlinked && (fs.existsSync(this.conversationIndexPath) || affectedCids.size > 0)) {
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
    if (planUnlinked) {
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
    }

    if (workerDirError) {
      return {
        removed: false,
        partial: planUnlinked,
        planUnlinked,
        workerDirRemoved,
        error: `Failed to remove worker directory "${workerDir}": ${workerDirError}`,
      };
    }

    return {
      removed: planUnlinked || workerDirRemoved,
      planUnlinked,
      workerDirRemoved,
    };
  }

  approvePlan(planId, { decision = 'approve', actor = 'user', note = '' } = {}) {
    return this.withPlanLock(planId, () => {
      const plan = this.getPlan(planId);
      if (!plan) {
        const err = new Error(`Plan "${planId}" not found.`);
        err.code = 'PLAN_NOT_FOUND';
        throw err;
      }
      const now = new Date().toISOString();
      const cleanNote = String(note || '').trim();

      if (plan.status === 'merged') {
        if (decision === 'approve') return plan;
        const err = new Error(`Plan "${planId}" was already merged into "${plan.mergedIntoPlanId}".`);
        err.code = 'PLAN_ALREADY_CLOSED';
        throw err;
      }

      if (decision === 'revise') {
        if (plan.status === 'launched') {
          const err = new Error(`Plan "${planId}" is already launched and cannot be returned for revision.`);
          err.code = 'PLAN_ALREADY_LAUNCHED';
          throw err;
        }
        if (plan.status === 'cancelled') {
          const err = new Error(`Plan "${planId}" is already cancelled and cannot be returned for revision.`);
          err.code = 'PLAN_ALREADY_CLOSED';
          throw err;
        }
        if (plan.status === 'approved') {
          const err = new Error(`Plan "${planId}" is already approved and cannot be returned for revision.`);
          err.code = 'PLAN_ALREADY_APPROVED';
          throw err;
        }
        if (plan.status === 'revision_requested') {
          if (cleanNote && cleanNote !== plan.revisionNote) {
            plan.revisionNote = cleanNote;
            plan.approvalNote = cleanNote;
            return this.savePlan(plan);
          }
          return plan;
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
        if (plan.status === 'revision_requested') {
          const err = new Error(`Plan "${planId}" is already revision_requested and cannot be cancelled.`);
          err.code = 'PLAN_ALREADY_CLOSED';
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
      if (plan.cardMode === 'append_active_plan' && plan.targetPlanId) {
        // Keep the draft locked until the merge is recorded. A repeated approval
        // reads 'merged' above and cannot append the same roster a second time.
        return this.withPlanLock(plan.targetPlanId, () => {
          const target = this.getPlan(plan.targetPlanId);
          if (target?.status === 'launched' &&
              target.conversationId === plan.conversationId &&
              this.countActivePlanWorkers(target) > 0) {
            const { addedWorkers } = this.appendWorkersToPlan(target.id, plan.workers);
            plan.workers = addedWorkers;
            plan.status = 'merged';
            plan.mergedIntoPlanId = target.id;
          } else {
            // The original turn settled while the card was open. The user has
            // approved this roster, so it can launch as a normal new turn.
            const team = this.getConversationTeamInfo(plan.conversationId);
            plan.cardMode = team.hasTeam ? 'add_workers' : 'create_team';
            plan.taskNumber = team.taskCount + 1;
            plan.priorTeamWorkerCount = team.priorTeamWorkerCount;
            delete plan.targetPlanId;
            delete plan.targetTaskNumber;
            delete plan.targetSwarmTitle;
            delete plan.targetActiveWorkerCount;
          }
          return this.savePlan(plan);
        });
      }
      return this.savePlan(plan);
    });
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

  transitionPlanStatus(planId, expectedStatuses, updaterFn = null, lockOptions = {}) {
    const allowed = new Set(
      (Array.isArray(expectedStatuses) ? expectedStatuses : [expectedStatuses])
        .map((s) => String(s || '').trim())
        .filter(Boolean),
    );
    return this.withPlanLock(
      planId,
      () => {
        const plan = this.getPlan(planId);
        if (!plan) {
          const err = new Error(`Plan "${planId}" not found.`);
          err.code = 'PLAN_NOT_FOUND';
          throw err;
        }
        if (allowed.size > 0 && !allowed.has(plan.status)) {
          const err = new Error(
            `Plan "${planId}" is currently "${plan.status}", expected one of [${[...allowed].join(', ')}].`,
          );
          err.code =
            plan.status === 'cancelled'
              ? 'PLAN_CANCELLED'
              : plan.status === 'revision_requested'
                ? 'PLAN_REVISION_REQUESTED'
                : plan.status === 'awaiting_approval'
                  ? 'APPROVAL_REQUIRED'
                  : 'PLAN_STATUS_CONFLICT';
          err.currentStatus = plan.status;
          err.plan = plan;
          throw err;
        }
        const nextPlan =
          typeof updaterFn === 'function' ? updaterFn(plan) || plan : plan;
        return this.savePlan(nextPlan);
      },
      lockOptions,
    );
  }

  markPlanLaunched(planId) {
    return this.withPlanLock(planId, () => {
      const plan = this.assertPlanApproved(planId);
      plan.status = 'launched';
      plan.launchedAt = plan.launchedAt || new Date().toISOString();
      return this.savePlan(plan);
    });
  }

  #snapshotTerminalWorkerSignatures(
    plan,
    { filterNames = null, snapshotStates = null } = {},
  ) {
    const workers = Array.isArray(plan?.workers) ? plan.workers : [];
    const states = Array.isArray(snapshotStates)
      ? snapshotStates
      : this.listWorkerStates(plan.id);
    const byName = new Map(
      states
        .filter((s) => s && s.workerName)
        .map((s) => [s.workerName, s]),
    );
    const allowed =
      Array.isArray(filterNames) && filterNames.length > 0
        ? new Set(filterNames.map((n) => String(n || '').trim()).filter(Boolean))
        : null;
    const snapshot = {};
    for (const w of workers) {
      if (allowed && !allowed.has(w.name)) continue;
      const sig = getWorkerWakeSignature(byName.get(w.name));
      if (sig) {
        snapshot[w.name] = sig;
      }
    }
    return snapshot;
  }

  armPlanAutoWake(
    planId,
    { reason = 'launch', forceBump = false, excludeWorkers = [], nowMs = Date.now() } = {},
  ) {
    return this.withPlanLock(planId, () => {
      const plan = this.getPlan(planId);
      if (!plan) return null;
      const cid = normalizeConversationId(plan.conversationId);
      if (!cid) return plan;

      const prev =
        plan.autoWake && typeof plan.autoWake === 'object' ? plan.autoWake : {};
      const prevGen = Number.isInteger(prev.generation) ? prev.generation : 0;
      const prevTriggered = Number.isInteger(prev.triggeredGeneration)
        ? prev.triggeredGeneration
        : 0;
      const prevNotified =
        prev.notifiedWorkers && typeof prev.notifiedWorkers === 'object'
          ? { ...prev.notifiedWorkers }
          : {};
      const excludeSet = new Set(
        (Array.isArray(excludeWorkers) ? excludeWorkers : [])
          .map((n) => String(n || '').trim())
          .filter(Boolean),
      );
      const notifiedWarnings = { ...prev.notifiedWarnings };
      if (forceBump && excludeSet.size) {
        // Sidecar keys are kind:workerName:turnKey. A sibling's turn continues
        // across generation changes when another worker is added or resumed.
        for (const key of Object.keys(notifiedWarnings)) {
          if (excludeSet.has(key.split(':', 2)[1])) delete notifiedWarnings[key];
        }
      }

      const workers = Array.isArray(plan.workers) ? plan.workers : [];
      const states = this.listWorkerStates(planId);
      const byName = new Map(states.map((s) => [s.workerName, s]));

      if (reason === 'launch' && !forceBump) {
        if (prev.armed === true && prevTriggered < Math.max(1, prevGen)) {
          return plan;
        }
        if (prevTriggered >= 1) {
          const allTerminal =
            workers.length > 0 &&
            workers.every((w) => {
              const st = byName.get(w.name);
              return st && TERMINAL_WORKER_STATUSES.has(st.status);
            });
          if (allTerminal) {
            return plan;
          }
        }
      }

      let nextNotified = {};
      if (reason === 'followup' || reason === 'retry_failed' || reason === 'add_workers') {
        if (prev.armed === true) {
          // Mid-run follow-up/retry while plan is still armed: preserve already-notified
          // sibling signatures, drop resumed/non-terminal workers so they wake on settle,
          // and keep any unnotified terminal siblings eligible to wake.
          nextNotified = { ...prevNotified };
          for (const w of workers) {
            const sig = getWorkerWakeSignature(byName.get(w.name));
            if (!sig || excludeSet.has(w.name)) {
              delete nextNotified[w.name];
            }
          }
          for (const wName of excludeSet) {
            delete nextNotified[wName];
          }
        } else {
          // Post-settlement follow-up/retry: snapshot already-terminal siblings so only
          // the resumed/retried worker's completion/failure wakes the main agent.
          nextNotified = this.#snapshotTerminalWorkerSignatures(plan);
          for (const wName of excludeSet) {
            delete nextNotified[wName];
          }
        }
      } else if (reason === 'manual_retry') {
        const inFlightUntilMs = Date.parse(prev.inFlightUntil || '');
        if (
          prev.armed === true &&
          prev.inFlightOwner &&
          Number.isFinite(inFlightUntilMs) &&
          inFlightUntilMs > nowMs
        ) {
          const err = new Error(
            `Auto-wake delivery for plan "${planId}" is currently in flight (owner=${prev.inFlightOwner}).`,
          );
          err.code = 'AUTO_WAKE_IN_FLIGHT';
          throw err;
        }
        // R15 + R16: Enforce manual_retry eligibility atomically inside the plan lock.
        const disarmed = String(prev.disarmedReason || '');
        const isAlreadyHandled =
          disarmed === 'sent' ||
          disarmed === 'collected_by_status' ||
          disarmed === 'collected_by_wait' ||
          disarmed === 'stopped_by_coordinator' ||
          disarmed === 'missing_conversation_id';
        const isEligibleRetry =
          Boolean(plan.autoWake) &&
          !isAlreadyHandled &&
          ((prev.armed !== true && disarmed === 'max_retries_exceeded') ||
            (prev.armed === true &&
              (Boolean(prev.lastError) ||
                Boolean(prev.suppressedDeltaKey) ||
                (prev.attempts || 0) > 0)));
        if (!isEligibleRetry) {
          const err = new Error(
            `Auto-wake for plan "${planId}" is not in a failed or retryable state.`,
          );
          err.code = 'AUTO_WAKE_NOT_RETRYABLE';
          throw err;
        }
        // Explicit user retry after exhausted wake retries: re-arm without re-notifying
        // already delivered signatures unless every worker is already marked notified.
        nextNotified = { ...prevNotified };
        const hasUnnotified = workers.some((w) => {
          const sig = getWorkerWakeSignature(byName.get(w.name));
          return Boolean(sig && nextNotified[w.name] !== sig);
        });
        if (!hasUnnotified) {
          nextNotified = {};
        }
      }

      const nextGen = prevGen + 1;
      plan.autoWake = {
        armed: true,
        generation: nextGen,
        armedAt: new Date(nowMs).toISOString(),
        reason: String(reason || 'launch'),
        triggeredGeneration: prevTriggered,
        triggeredAt: prev.triggeredAt || null,
        lastWakeAt: prev.lastWakeAt || null,
        attempts: 0,
        lastError: null,
        failedDeltaKey: null,
        suppressedDeltaKey: null,
        inFlightOwner: null,
        inFlightUntil: null,
        inFlightDeltaKey: null,
        disarmedReason: null,
        notifiedWorkers: nextNotified,
        notifiedWarnings,
      };
      return this.savePlan(plan);
    });
  }

  markPlanAutoWakeWorkersNotified(
    planId,
    workerNames = null,
    {
      disarmIfSettled = false,
      disarmReason = 'collected_by_status',
      snapshotStates = null,
      nowMs = Date.now(),
    } = {},
  ) {
    return this.withPlanLock(planId, () => {
      const plan = this.getPlan(planId);
      if (!plan || !plan.autoWake || plan.autoWake.armed !== true) {
        return plan || null;
      }
      const prev = plan.autoWake;
      const prevGen = Number.isInteger(prev.generation) ? prev.generation : 1;
      const prevTriggered = Number.isInteger(prev.triggeredGeneration)
        ? prev.triggeredGeneration
        : 0;
      const prevNotified =
        prev.notifiedWorkers && typeof prev.notifiedWorkers === 'object'
          ? prev.notifiedWorkers
          : {};
      const patch = this.#snapshotTerminalWorkerSignatures(plan, {
        filterNames: workerNames,
        snapshotStates,
      });
      const nextNotified = { ...prevNotified, ...patch };

      const workers = Array.isArray(plan.workers) ? plan.workers : [];
      const liveStates = this.listWorkerStates(planId);
      const byName = new Map(liveStates.map((s) => [s.workerName, s]));
      const allSettledAndNotified =
        workers.length > 0 &&
        workers.every((w) => {
          const sig = getWorkerWakeSignature(byName.get(w.name));
          return Boolean(sig && nextNotified[w.name] === sig);
        });

      const changed = Object.keys(patch).some(
        (name) => prevNotified[name] !== patch[name],
      );
      if (disarmIfSettled && allSettledAndNotified) {
        const cleanReason = String(disarmReason || 'collected_by_status');
        const collectedByCoordinator =
          cleanReason === 'collected_by_wait' ||
          cleanReason === 'collected_by_status' ||
          cleanReason === 'stopped_by_coordinator';
        plan.autoWake = {
          ...prev,
          armed: false,
          ...(collectedByCoordinator
            ? {
                triggeredGeneration: Math.max(prevTriggered, prevGen),
                lastError: null,
                failedDeltaKey: null,
                suppressedDeltaKey: null,
              }
            : {}),
          notifiedWorkers: nextNotified,
          inFlightOwner: null,
          inFlightUntil: null,
          inFlightDeltaKey: null,
          disarmedReason: cleanReason,
          disarmedAt: new Date(nowMs).toISOString(),
        };
        return this.savePlan(plan);
      }

      if (!changed) {
        return plan;
      }
      plan.autoWake = {
        ...prev,
        notifiedWorkers: nextNotified,
      };
      return this.savePlan(plan);
    });
  }

  disarmPlanAutoWake(
    planId,
    reason = 'disarmed',
    { nowMs = Date.now(), snapshotStates = null } = {},
  ) {
    return this.withPlanLock(planId, () => {
      const plan = this.getPlan(planId);
      if (!plan || !plan.autoWake || plan.autoWake.armed !== true) {
        return plan || null;
      }
      const prev = plan.autoWake;
      const prevGen = Number.isInteger(prev.generation) ? prev.generation : 1;
      const prevTriggered = Number.isInteger(prev.triggeredGeneration)
        ? prev.triggeredGeneration
        : 0;
      const cleanReason = String(reason || 'disarmed');
      const collectedByCoordinator =
        cleanReason === 'collected_by_wait' ||
        cleanReason === 'collected_by_status' ||
        cleanReason === 'stopped_by_coordinator';
      const prevNotified =
        prev.notifiedWorkers && typeof prev.notifiedWorkers === 'object'
          ? prev.notifiedWorkers
          : {};
      const seenPatch = collectedByCoordinator
        ? this.#snapshotTerminalWorkerSignatures(plan, { snapshotStates })
        : {};
      const nextNotified = collectedByCoordinator
        ? { ...prevNotified, ...seenPatch }
        : prevNotified;

      // V6: When caller supplies the exact snapshotStates returned to the coordinator,
      // only disarm if every worker's LIVE state is settled and matches what the caller saw.
      if (collectedByCoordinator && Array.isArray(snapshotStates)) {
        const workers = Array.isArray(plan.workers) ? plan.workers : [];
        const liveStates = this.listWorkerStates(planId);
        const liveByName = new Map(liveStates.map((s) => [s.workerName, s]));
        const allLiveSeen =
          workers.length > 0 &&
          workers.every((w) => {
            const liveSig = getWorkerWakeSignature(liveByName.get(w.name));
            return Boolean(liveSig && nextNotified[w.name] === liveSig);
          });
        if (!allLiveSeen) {
          const changed = Object.keys(seenPatch).some(
            (name) => prevNotified[name] !== seenPatch[name],
          );
          if (!changed) return plan;
          plan.autoWake = {
            ...prev,
            notifiedWorkers: nextNotified,
          };
          return this.savePlan(plan);
        }
      }

      plan.autoWake = {
        ...prev,
        armed: false,
        ...(collectedByCoordinator
          ? {
              triggeredGeneration: Math.max(prevTriggered, prevGen),
              lastError: null,
              failedDeltaKey: null,
              suppressedDeltaKey: null,
            }
          : {}),
        notifiedWorkers: nextNotified,
        inFlightOwner: null,
        inFlightUntil: null,
        inFlightDeltaKey: null,
        disarmedReason: cleanReason,
        disarmedAt: new Date(nowMs).toISOString(),
      };
      return this.savePlan(plan);
    });
  }

  claimPlanAutoWakeDelivery(
    planId,
    expectedGen,
    {
      ownerId = '',
      deltaKey = '',
      allSettled = false,
      notifiedWorkersPatch = null,
      leaseMs = 15_000,
      nowMs = Date.now(),
    } = {},
  ) {
    return this.withPlanLock(planId, () => {
      const plan = this.getPlan(planId);
      if (!plan || plan.status !== 'launched' || !plan.autoWake || typeof plan.autoWake !== 'object') {
        return { claimed: false, reason: 'not_armed', plan: plan || null };
      }
      const aw = plan.autoWake;
      const triggeredGen = Number.isInteger(aw.triggeredGeneration)
        ? aw.triggeredGeneration
        : 0;
      if (aw.armed !== true || aw.generation !== expectedGen || triggeredGen >= expectedGen) {
        return { claimed: false, reason: 'stale_or_disarmed', plan };
      }
      if (!allSettled && deltaKey && aw.suppressedDeltaKey === deltaKey) {
        return { claimed: false, reason: 'suppressed_delta', plan };
      }
      const patchEntries =
        notifiedWorkersPatch && typeof notifiedWorkersPatch === 'object'
          ? Object.entries(notifiedWorkersPatch).filter(([, sig]) => Boolean(sig))
          : [];
      if (
        patchEntries.length > 0 &&
        !allSettled &&
        patchEntries.every(([w, sig]) => aw.notifiedWorkers?.[w] === sig)
      ) {
        return { claimed: false, reason: 'already_notified', plan };
      }
      const inFlightUntilMs = Date.parse(aw.inFlightUntil || '');
      if (
        aw.inFlightOwner &&
        aw.inFlightOwner !== ownerId &&
        Number.isFinite(inFlightUntilMs) &&
        inFlightUntilMs > nowMs
      ) {
        return { claimed: false, reason: 'in_flight_other_owner', plan };
      }
      plan.autoWake = {
        ...aw,
        inFlightOwner: ownerId || 'sidecar',
        inFlightUntil: new Date(nowMs + Math.max(1000, Number(leaseMs) || 15_000)).toISOString(),
        inFlightDeltaKey: deltaKey || null,
      };
      const saved = this.savePlan(plan);
      return { claimed: true, reason: 'claimed', plan: saved };
    });
  }

  renewPlanAutoWakeDelivery(
    planId,
    expectedGen,
    ownerId,
    { leaseMs = 15_000, nowMs = Date.now() } = {},
  ) {
    if (!ownerId) {
      return { renewed: false, reason: 'missing_owner', plan: null };
    }
    return this.withPlanLock(planId, () => {
      const plan = this.getPlan(planId);
      if (
        !plan ||
        plan.status !== 'launched' ||
        !plan.autoWake ||
        typeof plan.autoWake !== 'object'
      ) {
        return { renewed: false, reason: 'not_armed', plan: plan || null };
      }
      const aw = plan.autoWake;
      if (
        aw.armed !== true ||
        aw.generation !== expectedGen ||
        aw.inFlightOwner !== ownerId
      ) {
        return { renewed: false, reason: 'not_owner_or_stale', plan };
      }
      plan.autoWake = {
        ...aw,
        inFlightUntil: new Date(
          nowMs + Math.max(1000, Number(leaseMs) || 15_000),
        ).toISOString(),
      };
      const saved = this.savePlan(plan);
      return { renewed: true, reason: 'renewed', plan: saved };
    });
  }

  releasePlanAutoWakeDelivery(planId, expectedGen, ownerId = '') {
    return this.withPlanLock(planId, () => {
      const plan = this.getPlan(planId);
      if (!plan || !plan.autoWake || typeof plan.autoWake !== 'object') {
        return plan || null;
      }
      const aw = plan.autoWake;
      if (aw.generation !== expectedGen) return plan;
      if (ownerId && aw.inFlightOwner && aw.inFlightOwner !== ownerId) return plan;
      if (!aw.inFlightOwner && !aw.inFlightUntil) return plan;
      plan.autoWake = {
        ...aw,
        inFlightOwner: null,
        inFlightUntil: null,
        inFlightDeltaKey: null,
      };
      return this.savePlan(plan);
    });
  }

  recordPlanAutoWakeWarning(planId, expectedGen, warningKeys, { nowMs, ownerId } = {}) {
    // Reuse the generation/owner checks and lease release of a partial delivery.
    return this.recordPlanAutoWakeAttempt(planId, expectedGen, {
      ok: true,
      allSettled: false,
      warningKeys,
      nowMs,
      ownerId,
    });
  }

  recordPlanAutoWakeAttempt(
    planId,
    generation,
    {
      ok = false,
      error = null,
      maxAttempts = 3,
      nowMs = Date.now(),
      notifiedWorkersPatch = null,
      warningKeys = [],
      allSettled = true,
      deltaKey = null,
      ownerId = null,
    } = {},
  ) {
    return this.withPlanLock(planId, () => {
      const plan = this.getPlan(planId);
      if (!plan || !plan.autoWake || typeof plan.autoWake !== 'object') {
        return plan || null;
      }
      const prev = plan.autoWake;
      // V13 + R8: Never re-arm a disarmed/superseded plan, and never let an expired
      // foreign ownerId mutate attempts, armed state, or clear another owner's active lease!
      if (prev.generation !== generation || prev.armed !== true) {
        return plan;
      }
      if (ownerId && prev.inFlightOwner && prev.inFlightOwner !== ownerId) {
        return plan;
      }
      const nowIso = new Date(nowMs).toISOString();
      prev.notifiedWarnings ??= {};
      if (ok) {
        for (const key of warningKeys) prev.notifiedWarnings[key] = nowIso;
        const prevNotified =
          prev.notifiedWorkers && typeof prev.notifiedWorkers === 'object'
            ? prev.notifiedWorkers
            : {};
        const nextNotified =
          notifiedWorkersPatch && typeof notifiedWorkersPatch === 'object'
            ? { ...prevNotified, ...notifiedWorkersPatch }
            : { ...prevNotified };
        if (allSettled) {
          plan.autoWake = {
            ...prev,
            armed: false,
            triggeredGeneration: generation,
            triggeredAt: nowIso,
            lastWakeAt: nowIso,
            attempts: 0,
            lastError: null,
            failedDeltaKey: null,
            suppressedDeltaKey: null,
            inFlightOwner: null,
            inFlightUntil: null,
            inFlightDeltaKey: null,
            disarmedReason: 'sent',
            notifiedWorkers: nextNotified,
          };
        } else {
          // Partial worker state-change wake: stay armed so subsequent worker
          // completions/failures keep waking the main agent until all settle.
          plan.autoWake = {
            ...prev,
            armed: true,
            lastWakeAt: nowIso,
            attempts: 0,
            lastError: null,
            failedDeltaKey: null,
            suppressedDeltaKey: null,
            inFlightOwner: null,
            inFlightUntil: null,
            inFlightDeltaKey: null,
            disarmedReason: null,
            notifiedWorkers: nextNotified,
          };
        }
      } else {
        const cleanDeltaKey = deltaKey ? String(deltaKey) : null;
        const sameDelta =
          !cleanDeltaKey || !prev.failedDeltaKey || prev.failedDeltaKey === cleanDeltaKey;
        const baseAttempts = sameDelta && Number.isInteger(prev.attempts) ? prev.attempts : 0;
        const nextAttempts = baseAttempts + 1;
        const exhausted = nextAttempts >= Math.max(1, Number(maxAttempts) || 3);
        // V7: Exhausting retries on an intermediate progress delta must NEVER disarm
        // the entire plan — suppress only that progress delta and keep armed=true so
        // subsequent worker changes / final settlement wake immediately once host recovers!
        const shouldDisarm = Boolean(exhausted && allSettled);
        const canClearInFlight =
          !ownerId || !prev.inFlightOwner || prev.inFlightOwner === ownerId;
        plan.autoWake = {
          ...prev,
          armed: !shouldDisarm,
          attempts: nextAttempts,
          lastError: String(error || 'auto_wake_send_failed'),
          lastAttemptAt: nowIso,
          failedDeltaKey: cleanDeltaKey || prev.failedDeltaKey || null,
          suppressedDeltaKey:
            exhausted && !allSettled
              ? cleanDeltaKey || 'progress'
              : prev.suppressedDeltaKey || null,
          ...(canClearInFlight
            ? {
                inFlightOwner: null,
                inFlightUntil: null,
                inFlightDeltaKey: null,
              }
            : {}),
          ...(shouldDisarm
            ? { disarmedReason: 'max_retries_exceeded', disarmedAt: nowIso }
            : {}),
        };
      }
      return this.savePlan(plan);
    });
  }

  workerStatePath(planId, workerName) {
    const safePlan = sanitizeSafeFileStem(planId, 'plan');
    const safeWorker = sanitizeSafeFileStem(workerName, 'worker');
    return path.join(this.workersDir, safePlan, `${safeWorker}.json`);
  }

  workerLockPath(planId, workerName) {
    const safePlan = sanitizeSafeFileStem(planId, 'plan');
    const safeWorker = sanitizeSafeFileStem(workerName, 'worker');
    return path.join(this.locksDir, `worker_${safePlan}_${safeWorker}.lock`);
  }

  withWorkerLeaseLock(planId, workerName, fn, lockOptions = {}) {
    return withFileLock(this.workerLockPath(planId, workerName), fn, lockOptions);
  }

  withWorkerLock(planId, workerName, fn, lockOptions = {}) {
    return this.withWorkerLeaseLock(planId, workerName, fn, lockOptions);
  }

  /**
   * Atomically inspect worker state and claim a running lease across concurrent MCP instances.
   * Supports both:
   * - `claimWorkerLease(planId, workerName, options)`
   * - `claimWorkerLease(planId, workerName, ownerInstanceId, options)`
   * Returns:
   * - `{ claimed: true, reason: 'claimed', runId, state, previousState, stopRequested }`
   * - `{ claimed: false, reason: 'busy' | 'already_started' | 'no_thread_id' | 'session_reclaimed', state, stopRequested }`
   */
  claimWorkerLease(planId, workerName, ownerOrOpts = {}, maybeOpts = {}) {
    const opts =
      typeof ownerOrOpts === 'string'
        ? {
            ...(maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {}),
            ownerInstanceId: ownerOrOpts,
          }
        : ownerOrOpts && typeof ownerOrOpts === 'object'
          ? ownerOrOpts
          : {};
    const {
      ownerInstanceId = null,
      ownerPid = process.pid,
      leaseMs = DEFAULT_LEASE_MS,
      mode = 'start',
      allowRetryFailed = false,
      retryFailedMode = null,
      runId = null,
      activeTurnId = null,
      buildInitialState = null,
      lockOptions = {},
      nowMs = Date.now(),
    } = opts;

    return this.withWorkerLock(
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
              stopRequested: Boolean(existing?.stopRequestedAt),
            };
          }
          if (existing.sessionReclaimedAt || existing.reclaimedAt) {
            return {
              claimed: false,
              reason: 'session_reclaimed',
              state: existing,
              stopRequested: Boolean(existing?.stopRequestedAt),
            };
          }
          if (existing.archivedAt || existing.memoryState === 'archived') {
            return {
              claimed: false,
              reason: 'archived',
              state: existing,
              stopRequested: Boolean(existing?.stopRequestedAt),
            };
          }
          if (isLiveActive) {
            return {
              claimed: false,
              reason: 'busy',
              state: existing,
              stopRequested: Boolean(existing?.stopRequestedAt),
            };
          }
        } else {
          // mode === 'start'
          if (isLiveActive) {
            return {
              claimed: false,
              reason: 'busy',
              state: existing,
              stopRequested: Boolean(existing?.stopRequestedAt),
            };
          }
          if (existing) {
            const canRetryThisFailed =
              retryFailedMode === 'no_thread'
                ? existing.status === 'failed' && !existing.threadId
                : Boolean(
                    (retryFailedMode === 'explicit' || allowRetryFailed) &&
                      existing.status === 'failed',
                  );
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
                stopRequested: Boolean(
                  existing?.stopRequestedAt || existing.status === 'cancelled',
                ),
              };
            }
          }
        }

        const effectiveRunId =
          String(runId || activeTurnId || '').trim() ||
          `run_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
        const effectiveActiveTurnId =
          String(activeTurnId || effectiveRunId).trim() || effectiveRunId;

        const existingStopAt = existing?.stopRequestedAt || null;
        const existingStopBy = existing?.stopRequestedBy || null;
        const existingStopRunId = existing?.stopRequestedRunId || null;
        const existingFinishedMs = Date.parse(existing?.finishedAt || '') || 0;
        const existingStopMs = Date.parse(existingStopAt || '') || 0;
        const hasApplicablePreStop = Boolean(
          existingStopAt &&
            ((existingStopRunId && String(existingStopRunId) === effectiveRunId) ||
              (!existingStopRunId &&
                (mode === 'start' ||
                  !existingFinishedMs ||
                  !existingStopMs ||
                  existingStopMs >= existingFinishedMs))),
        );

        const leasePatch = {
          status: hasApplicablePreStop ? 'stopping' : 'running',
          runId: effectiveRunId,
          activeTurnId: effectiveActiveTurnId,
          ownerInstanceId: ownerInstanceId || null,
          ownerPid: ownerPid ?? process.pid,
          heartbeatAt: nowIso,
          finishedAt: null,
          error: null,
          ...(hasApplicablePreStop
            ? {
                stopRequestedAt: existingStopAt,
                stopRequestedBy: existingStopBy,
                stopRequestedRunId: existingStopRunId || effectiveRunId,
              }
            : {
                stopRequestedAt: null,
                stopRequestedBy: null,
                stopRequestedRunId: null,
              }),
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
          status: hasApplicablePreStop ? 'stopping' : 'running',
          runId: effectiveRunId,
          activeTurnId: effectiveActiveTurnId,
          ownerInstanceId: leasePatch.ownerInstanceId,
          ownerPid: leasePatch.ownerPid,
          heartbeatAt: extra.heartbeatAt || leasePatch.heartbeatAt,
          finishedAt: null,
          error: null,
          ...(hasApplicablePreStop
            ? {
                stopRequestedAt: existingStopAt,
                stopRequestedBy: existingStopBy,
                stopRequestedRunId: existingStopRunId || effectiveRunId,
              }
            : {
                stopRequestedAt: null,
                stopRequestedBy: null,
                stopRequestedRunId: null,
              }),
        };
        const nextState = this.updateWorkerState(
          planId,
          workerName,
          () => nextPatch,
          { allowClearStop: !hasApplicablePreStop, lockOptions },
        );
        return {
          claimed: true,
          reason: 'claimed',
          runId: effectiveRunId,
          state: nextState,
          previousState: existing,
          stopRequested: Boolean(nextState?.stopRequestedAt),
        };
      },
      lockOptions,
    );
  }

  getWorkerState(planId, workerName) {
    return readJsonFailClosed(this.workerStatePath(planId, workerName), {
      missingValue: null,
      entityName: `worker state "${planId}/${workerName}"`,
      errorCodePrefix: 'WORKER_STATE',
      expectObject: true,
    });
  }

  #buildDefaultWorkerState(planId, workerName) {
    return {
      planId,
      workerName,
      status: 'pending',
      runId: null,
      activeTurnId: null,
      threadId: null,
      workingDirectory: '',
      worktreePath: null,
      branch: null,
      repoRoot: null,
      ownerInstanceId: null,
      ownerPid: null,
      heartbeatAt: null,
      stopRequestedAt: null,
      stopRequestedBy: null,
      stopRequestedRunId: null,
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
  }

  updateWorkerState(planId, workerName, updaterFn, options = {}) {
    const lockOptions =
      options && typeof options === 'object' ? options.lockOptions || {} : {};
    const allowClearStop = Boolean(
      options && typeof options === 'object' && options.allowClearStop,
    );

    let shouldRefreshMemory = false;
    const next = this.withWorkerLock(
      planId,
      workerName,
      () => {
        const prev = this.getWorkerState(planId, workerName);
        const existing = prev || this.#buildDefaultWorkerState(planId, workerName);
        const rawPatch =
          typeof updaterFn === 'function'
            ? updaterFn(prev ? structuredClone(prev) : null)
            : updaterFn;
        if (rawPatch === null || rawPatch === false) {
          return prev;
        }
        const patch =
          rawPatch && typeof rawPatch === 'object' && !Array.isArray(rawPatch)
            ? rawPatch
            : {};

        const merged = {
          ...existing,
          ...patch,
          planId: patch.planId || existing.planId || planId,
          workerName: patch.workerName || existing.workerName || workerName,
          updatedAt: new Date().toISOString(),
        };

        // Ensure every transition into a terminal status stamps an immutable finishedAt
        // and every restart from terminal back to running clears stale finishedAt so
        // per-worker wake deduplication signatures stay exact across retries.
        const wasTerminal = TERMINAL_WORKER_STATUSES.has(prev?.status);
        const nowTerminal = TERMINAL_WORKER_STATUSES.has(merged.status);
        if (nowTerminal && !wasTerminal && !merged.finishedAt) {
          merged.finishedAt = merged.updatedAt;
        } else if (
          wasTerminal &&
          merged.status === 'running' &&
          !Object.prototype.hasOwnProperty.call(patch, 'finishedAt')
        ) {
          merged.finishedAt = null;
        }

        // B3: Never lose a concurrently recorded stopRequestedAt/By/RunId during an active run
        // unless transitioning to a terminal status or explicitly starting a brand-new run.
        if (
          prev &&
          prev.stopRequestedAt &&
          !TERMINAL_WORKER_STATUSES.has(merged.status) &&
          !allowClearStop
        ) {
          const prevRunId = prev.runId ? String(prev.runId) : '';
          const nextRunId = merged.runId ? String(merged.runId) : '';
          const prevStopRunId = prev.stopRequestedRunId
            ? String(prev.stopRequestedRunId)
            : '';
          const isBrandNewRun = Boolean(
            prevRunId &&
              nextRunId &&
              nextRunId !== prevRunId &&
              (!prevStopRunId || prevStopRunId !== nextRunId),
          );
          const stopTargetsThisRun =
            !prevStopRunId || !nextRunId || prevStopRunId === nextRunId;
          if (!isBrandNewRun && stopTargetsThisRun) {
            if (!merged.stopRequestedAt) {
              merged.stopRequestedAt = prev.stopRequestedAt;
            }
            if (!merged.stopRequestedBy && prev.stopRequestedBy) {
              merged.stopRequestedBy = prev.stopRequestedBy;
            }
            if (!merged.stopRequestedRunId && prev.stopRequestedRunId) {
              merged.stopRequestedRunId = prev.stopRequestedRunId;
            }
            if (prev.status === 'stopping' && merged.status === 'running') {
              merged.status = 'stopping';
            }
          }
        }

        writeJsonAtomic(this.workerStatePath(planId, workerName), merged);

        const isTerminal = TERMINAL_WORKER_STATUSES.has(merged.status);
        const statusChanged = prev?.status !== merged.status;
        const reclaimChanged =
          (prev?.sessionReclaimedAt || null) !==
            (merged.sessionReclaimedAt || null) ||
          (prev?.reclaimedAt || null) !== (merged.reclaimedAt || null) ||
          (prev?.worktreeReclaimedAt || null) !==
            (merged.worktreeReclaimedAt || null) ||
          (prev?.archivedAt || null) !== (merged.archivedAt || null) ||
          (prev?.memoryState || null) !== (merged.memoryState || null);
        const prevFiles = Array.isArray(prev?.changedFiles)
          ? prev.changedFiles
          : [];
        const nextFiles = Array.isArray(merged.changedFiles)
          ? merged.changedFiles
          : [];
        const changedFilesChanged =
          prevFiles.length !== nextFiles.length ||
          prevFiles.some((f, idx) => f !== nextFiles[idx]);
        const summaryChanged =
          isTerminal &&
          ((prev?.lastMessage || '') !== (merged.lastMessage || '') ||
            (prev?.error || null) !== (merged.error || null) ||
            (prev?.threadId || null) !== (merged.threadId || null) ||
            (prev?.finishedAt || null) !== (merged.finishedAt || null) ||
            changedFilesChanged);

        if (
          (isTerminal && (statusChanged || summaryChanged || !prev)) ||
          reclaimChanged
        ) {
          shouldRefreshMemory = true;
        }
        return merged;
      },
      lockOptions,
    );

    if (shouldRefreshMemory) {
      try {
        const plan = this.getPlan(planId);
        const cid = normalizeConversationId(plan?.conversationId);
        if (cid) {
          this.refreshConversationMemory(cid);
        }
      } catch {
        // never fail worker state persistence if conversation metadata update fails
      }
    }

    return next;
  }

  upsertWorkerState(planId, workerName, patch, options = {}) {
    return this.updateWorkerState(planId, workerName, () => patch, options);
  }

  saveWorkerState(state) {
    if (!state || typeof state !== 'object' || !state.planId || !state.workerName) {
      throw new Error('saveWorkerState requires state with planId and workerName.');
    }
    return this.upsertWorkerState(state.planId, state.workerName, state);
  }

  listWorkerStates(planId) {
    const safePlan = sanitizeSafeFileStem(planId, '');
    if (!safePlan) return [];
    const dir = path.join(this.workersDir, safePlan);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      const readErr = new Error(
        `Failed to read worker states directory "${dir}": ${err?.message || err}`,
      );
      readErr.code = 'WORKER_STATE_READ_FAILED';
      readErr.originalCode = err?.code || null;
      readErr.cause = err;
      throw readErr;
    }
    const states = [];
    for (const f of files) {
      const st = readJsonFailClosed(path.join(dir, f), {
        missingValue: null,
        entityName: `worker state "${planId}/${f}"`,
        errorCodePrefix: 'WORKER_STATE',
        expectObject: true,
      });
      if (st) states.push(st);
    }
    return states;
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
        const quickRead = readJsonStrict(filePath, { maxAttempts: 2 });
        if (quickRead.status !== 'ok') {
          // Never overwrite unreadable/corrupt worker state files on startup recovery
          continue;
        }
        const quickSt = quickRead.data;
        if (
          !quickSt ||
          typeof quickSt !== 'object' ||
          (quickSt.status !== 'running' && quickSt.status !== 'stopping')
        ) {
          continue;
        }

        const evalShouldRecover = (st) => {
          if (
            !st ||
            typeof st !== 'object' ||
            (st.status !== 'running' && st.status !== 'stopping')
          ) {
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

        const targetPlanId = quickSt.planId || dirent.name;
        const targetWorkerName = quickSt.workerName || file.replace(/\.json$/, '');
        let recoveredItem = null;
        try {
          this.withWorkerLock(
            targetPlanId,
            targetWorkerName,
            () => {
              const strictRead = readJsonStrict(filePath, { maxAttempts: 4 });
              if (strictRead.status !== 'ok') return;
              const st = strictRead.data;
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
                stopRequestedAt: null,
                stopRequestedBy: null,
                stopRequestedRunId: null,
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
