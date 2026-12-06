import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SETTINGS,
  normalizeAgentModelEfforts,
  normalizeShellEffort,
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

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Windows fallback when destination is briefly locked by reader
    fs.copyFileSync(tmpPath, filePath);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

function readJsonSafe(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export class CodexSwarmStore {
  constructor(dataDir) {
    this.dataDir = resolveDataDir(dataDir);
    this.plansDir = path.join(this.dataDir, 'plans');
    this.workersDir = path.join(this.dataDir, 'workers');
    this.tasksDir = path.join(this.dataDir, 'tasks');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.conversationIndexPath = path.join(
      this.dataDir,
      'conversation-index.json',
    );
    ensureDir(this.dataDir);
    ensureDir(this.plansDir);
    ensureDir(this.workersDir);
    ensureDir(this.tasksDir);
  }

  getSettings() {
    const saved = readJsonSafe(this.settingsPath, {});
    const merged = {
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === 'object' ? saved : {}),
      roleOverrides: {
        ...(DEFAULT_SETTINGS.roleOverrides || {}),
        ...(saved?.roleOverrides || {}),
      },
      agentAllowedModels: normalizeSlugList(saved?.agentAllowedModels),
      agentModelEfforts: normalizeAgentModelEfforts(saved?.agentModelEfforts),
      nativeModelsSnapshot: Array.isArray(saved?.nativeModelsSnapshot)
        ? saved.nativeModelsSnapshot
        : [],
    };
    merged.defaultApprovalMode =
      merged.defaultApprovalMode === 'auto' ? 'auto' : 'confirm';
    merged.modelSelectionMode =
      merged.modelSelectionMode === 'agent_auto'
        ? 'agent_auto'
        : 'global_fixed';
    merged.defaultShellModel =
      String(merged.defaultShellModel || '').trim() ||
      DEFAULT_SETTINGS.defaultShellModel;
    merged.defaultShellEffort = normalizeShellEffort(
      merged.defaultShellEffort,
      DEFAULT_SETTINGS.defaultShellEffort,
    );
    merged.locale = merged.locale === 'en' ? 'en' : 'zh-CN';
    return merged;
  }

  updateSettings(patch = {}) {
    const current = this.getSettings();
    const next = {
      ...current,
      ...patch,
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
      nativeModelsSnapshot:
        patch.nativeModelsSnapshot !== undefined
          ? patch.nativeModelsSnapshot
          : current.nativeModelsSnapshot,
      updatedAt: new Date().toISOString(),
    };
    next.defaultApprovalMode =
      next.defaultApprovalMode === 'auto' ? 'auto' : 'confirm';
    next.modelSelectionMode =
      next.modelSelectionMode === 'agent_auto' ? 'agent_auto' : 'global_fixed';
    next.defaultShellModel =
      String(next.defaultShellModel || '').trim() ||
      DEFAULT_SETTINGS.defaultShellModel;
    next.defaultShellEffort = normalizeShellEffort(
      next.defaultShellEffort,
      DEFAULT_SETTINGS.defaultShellEffort,
    );
    next.locale = next.locale === 'en' ? 'en' : 'zh-CN';
    writeJsonAtomic(this.settingsPath, next);
    return next;
  }

  getConversationIndex() {
    const idx = readJsonSafe(this.conversationIndexPath, {});
    return idx && typeof idx === 'object' ? idx : {};
  }

  setConversationLatestPlan(conversationId, planId) {
    const cid = normalizeConversationId(conversationId);
    if (!cid || !planId) return;
    const idx = this.getConversationIndex();
    idx[cid] = planId;
    writeJsonAtomic(this.conversationIndexPath, idx);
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

    // Legacy fallback scan only when index doesn't exist yet or mapped file is missing
    if (!fs.existsSync(this.plansDir)) return null;
    const matches = [];
    for (const f of fs.readdirSync(this.plansDir)) {
      if (!f.endsWith('.json')) continue;
      const p = readJsonSafe(path.join(this.plansDir, f), null);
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
    nativeModels = [],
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
      nativeModels: Array.isArray(nativeModels) ? nativeModels : [],
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(this.planPath(id), plan);
    if (cid) {
      this.setConversationLatestPlan(cid, id);
    }
    if (nativeModels.length > 0) {
      this.updateSettings({ nativeModelsSnapshot: nativeModels });
    }
    return plan;
  }

  getPlan(planId) {
    if (!planId) return null;
    try {
      return readJsonSafe(this.planPath(planId), null);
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
      const p = readJsonSafe(path.join(this.plansDir, f), null);
      if (p) plans.push(p);
    }
    plans.sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(
        String(a.updatedAt || a.createdAt || ''),
      ),
    );
    return plans.slice(0, limit);
  }

  approvePlan(planId, { decision = 'approve', actor = 'user', note = '' } = {}) {
    const plan = this.getPlan(planId);
    if (!plan) {
      const err = new Error(`Plan "${planId}" not found.`);
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }
    const now = new Date().toISOString();
    if (decision === 'cancel' || decision === 'reject') {
      if (plan.status === 'cancelled') {
        if (note && note !== plan.approvalNote) {
          plan.approvalNote = note;
          return this.savePlan(plan);
        }
        return plan;
      }
      plan.status = 'cancelled';
      plan.cancelledAt = plan.cancelledAt || now;
      if (note) plan.approvalNote = note;
      return this.savePlan(plan);
    }
    // Idempotent approve: never downgrade already-launched plan back to approved
    if (plan.status === 'launched') {
      return plan;
    }
    if (plan.status === 'approved') {
      if (note && note !== plan.approvalNote) {
        plan.approvalNote = note;
        return this.savePlan(plan);
      }
      return plan;
    }
    plan.status = 'approved';
    plan.approvedBy = actor;
    plan.approvedAt = plan.approvedAt || now;
    plan.approvalNote = note;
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
      const err = new Error(`Plan "${planId}" was cancelled by the user.`);
      err.code = 'PLAN_CANCELLED';
      throw err;
    }
    if (plan.status !== 'approved' && plan.status !== 'launched') {
      const err = new Error(
        `APPROVAL_REQUIRED: Plan "${planId}" is currently "${plan.status}". Wait for explicit user approval via ask_question before materializing briefs or spawning workers.`,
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

  writeWorkerTaskFile(planId, workerName, content) {
    const safePlan = String(planId).replace(/[^a-zA-Z0-9_-]/g, '');
    const safeWorker = String(workerName).replace(/[^a-zA-Z0-9_-]/g, '');
    const dir = path.join(this.tasksDir, safePlan, safeWorker);
    ensureDir(dir);
    const taskPath = path.join(dir, 'task.md');
    fs.writeFileSync(taskPath, String(content || ''), 'utf8');
    return taskPath;
  }

  workerStatePath(planId, workerName) {
    const safePlan = String(planId).replace(/[^a-zA-Z0-9_-]/g, '');
    const safeWorker = String(workerName).replace(/[^a-zA-Z0-9_-]/g, '');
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
      turns: [],
      changedFiles: [],
      recentEvents: [],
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
    const safePlan = String(planId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const dir = path.join(this.workersDir, safePlan);
    if (!safePlan || !fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJsonSafe(path.join(dir, f), null))
      .filter(Boolean);
  }
}
