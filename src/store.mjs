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

  const maxRenameAttempts = 8;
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

    // Windows last-resort fallback if destination remains briefly locked by a reader
    if (lastErr && TRANSIENT_FS_CODES.has(lastErr.code)) {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.copyFileSync(tmpPath, filePath);
          return;
        } catch (copyErr) {
          lastErr = copyErr;
          if (!copyErr || !TRANSIENT_FS_CODES.has(copyErr.code)) {
            throw copyErr;
          }
          sleepSyncMs(Math.min(100, 15 * (attempt + 1)));
        }
      }
    }
    throw lastErr;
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

function readJsonSafe(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      const retryable =
        (err && TRANSIENT_FS_CODES.has(err.code)) || err instanceof SyntaxError;
      if (!retryable || attempt === maxAttempts - 1) {
        return fallback;
      }
      sleepSyncMs(10 * (attempt + 1));
    }
  }
  return fallback;
}

function withFileLock(lockPath, fn, { timeoutMs = 2000, staleMs = 10_000 } = {}) {
  ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > staleMs) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          // lock vanished or busy; retry
        }
        sleepSyncMs(12);
        continue;
      }
      if (err && TRANSIENT_FS_CODES.has(err.code)) {
        sleepSyncMs(12);
        continue;
      }
      break;
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore unlock cleanup error
      }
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
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.reclaimStatusPath = path.join(this.dataDir, 'reclaim-status.json');
    this.conversationIndexPath = path.join(
      this.dataDir,
      'conversation-index.json',
    );
    ensureDir(this.dataDir);
    ensureDir(this.plansDir);
    ensureDir(this.workersDir);
    ensureDir(this.worktreesDir);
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
    const current = this.getSettings();
    const next = sanitizeSettingsObject({
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
      roleOverrides:
        patch.roleOverrides !== undefined
          ? patch.roleOverrides
          : current.roleOverrides,
      agentAllowedModels:
        patch.agentAllowedModels !== undefined
          ? normalizeSlugList(patch.agentAllowedModels)
          : current.agentAllowedModels,
      agentModelEfforts:
        patch.agentModelEfforts !== undefined
          ? normalizeAgentModelEfforts(patch.agentModelEfforts)
          : current.agentModelEfforts,
      updatedAt: new Date().toISOString(),
    });
    writeJsonAtomic(this.settingsPath, next);
    return next;
  }

  getConversationIndex() {
    const idx = readJsonSafe(this.conversationIndexPath, {});
    return idx && typeof idx === 'object' ? idx : {};
  }

  updateConversationIndex(mutator) {
    const lockPath = `${this.conversationIndexPath}.lock`;
    return withFileLock(lockPath, () => {
      const idx = this.getConversationIndex();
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
      String(b.createdAt || b.updatedAt || '').localeCompare(
        String(a.createdAt || a.updatedAt || ''),
      ),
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
    if (!safeId) return false;
    const planFile = path.join(this.plansDir, `${safeId}.json`);
    const planObj = readJsonSafe(planFile, null);
    const cid = normalizeConversationId(planObj?.conversationId);
    let removed = false;
    if (fs.existsSync(planFile)) {
      try {
        fs.unlinkSync(planFile);
        removed = true;
      } catch {
        // ignore
      }
    }
    const workerDir = path.join(this.workersDir, safeId);
    if (fs.existsSync(workerDir)) {
      try {
        fs.rmSync(workerDir, { recursive: true, force: true });
        removed = true;
      } catch {
        // ignore
      }
    }
    // Keep conversation-index.json clean of dangling pointers (under lock)
    if (fs.existsSync(this.conversationIndexPath)) {
      this.updateConversationIndex((idx) => {
        let changed = false;
        for (const [convKey, mappedPlanId] of Object.entries(idx)) {
          if (mappedPlanId === safeId) {
            delete idx[convKey];
            changed = true;
          }
        }
        if (cid && !idx[cid]) {
          const remaining = this.listAllPlans().find(
            (p) => normalizeConversationId(p.conversationId) === cid,
          );
          if (remaining) {
            idx[cid] = remaining.id;
            changed = true;
          }
        }
        return changed;
      });
    }
    return removed;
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

  getWorkerState(planId, workerName) {
    return readJsonSafe(this.workerStatePath(planId, workerName), null);
  }

  upsertWorkerState(planId, workerName, patch) {
    const existing = this.getWorkerState(planId, workerName) || {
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
    return next;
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
        const st = readJsonSafe(filePath, null);
        if (!st || st.status !== 'running') continue;

        const hasLease = hasWorkerLeaseMetadata(st);
        const ownedBySelf = Boolean(
          ownerInstanceId &&
            st.ownerInstanceId &&
            st.ownerInstanceId === ownerInstanceId,
        );
        let shouldRecover = false;
        if (ownedBySelf || !hasLease) {
          shouldRecover = true;
        } else {
          const hbMs = Date.parse(st.heartbeatAt || '');
          const heartbeatStale = !Number.isFinite(hbMs) || nowMs - hbMs >= effectiveLeaseMs;
          const pidAlive = isProcessAlive(st.ownerPid);
          shouldRecover = heartbeatStale && !pidAlive;
        }
        if (!shouldRecover) continue;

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
        recovered.push({
          planId: updated.planId || dirent.name,
          workerName: updated.workerName || file.replace(/\.json$/, ''),
        });
      }
    }
    return recovered;
  }
}
