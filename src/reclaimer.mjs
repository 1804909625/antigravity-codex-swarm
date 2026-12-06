import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import {
  cleanupWorkerWorktree,
  resolveNativeCodexBinary,
} from './codex-runner.mjs';
import { normalizeReclaimTtlHours } from './router.mjs';

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DELETE_TIMEOUT_MS = 10_000;
const STARTUP_DELAY_MS = 3_000;
const PERIODIC_INTERVAL_MS = 15 * 60 * 1000;

export function isValidUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}

/**
 * Inspect whether a worktree exists and has uncommitted changes OR unmerged commits ahead of main HEAD.
 * Runs `git -C <worktreePath> status --porcelain` and (when repoRoot+branch are known)
 * `git -C <repoRoot> rev-list --count HEAD..<branch>`.
 * Conservatively treats unreadable/erroring git directories as dirty so auto-reclaim never loses work.
 */
export function inspectWorktreeState(worktreePath, { repoRoot = null, branch = null } = {}) {
  if (!worktreePath) return { exists: false, dirty: false };
  try {
    if (!fs.existsSync(worktreePath)) {
      return { exists: false, dirty: false };
    }
  } catch {
    return { exists: false, dirty: false };
  }
  const res = spawnSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    shell: false,
  });
  if (res.error || res.status !== 0) {
    return { exists: true, dirty: true, reason: 'git_error' };
  }
  if (res.stdout && res.stdout.trim().length > 0) {
    return { exists: true, dirty: true, reason: 'uncommitted' };
  }
  if (repoRoot && branch) {
    try {
      if (fs.existsSync(repoRoot)) {
        const revRes = spawnSync(
          'git',
          ['-C', repoRoot, 'rev-list', '--count', `HEAD..${branch}`],
          {
            encoding: 'utf8',
            timeout: 5000,
            windowsHide: true,
            shell: false,
          },
        );
        if (!revRes.error && revRes.status === 0) {
          const aheadCount = Number.parseInt(String(revRes.stdout || '').trim(), 10);
          if (Number.isFinite(aheadCount) && aheadCount > 0) {
            return { exists: true, dirty: true, reason: 'unmerged_commits', aheadCount };
          }
        }
      }
    } catch {
      // Conservative fallback: if rev-list throws unexpectedly, keep worktree protected
      return { exists: true, dirty: true, reason: 'rev_list_error' };
    }
  }
  return {
    exists: true,
    dirty: false,
  };
}

/**
 * Call native `codex delete --force <UUID>` serially (never scans ~/.codex/sessions).
 * Idempotent: treats "not found / already deleted" (including Codex 0.174's bare
 * "Error: failed to delete session" when no IO/lock/permission/timeout failure occurred) as success.
 */
export function deleteCodexSessionByUuid(uuid, { codexBinary = null } = {}) {
  const cleanUuid = String(uuid || '').trim();
  if (!isValidUuid(cleanUuid)) {
    return {
      ok: false,
      invalidUuid: true,
      error: `Refusing to delete non-UUID session identifier: "${cleanUuid}"`,
    };
  }

  const bin = codexBinary || resolveNativeCodexBinary(process.env);
  const res = spawnSync(bin, ['delete', '--force', cleanUuid], {
    encoding: 'utf8',
    timeout: DELETE_TIMEOUT_MS,
    windowsHide: true,
    shell: false,
  });

  if (res.error) {
    const code = res.error.code || '';
    const msg = res.error.message || String(res.error);
    return {
      ok: false,
      alreadyGone: false,
      error: `codex delete failed (${code || 'spawn_error'}): ${msg}`,
    };
  }

  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  if (res.status === 0) {
    return {
      ok: true,
      alreadyGone: false,
      output: combined,
    };
  }

  // Detect explicit non-fatal "not found" responses
  if (
    /not found|no such session|does not exist|no matching session|already deleted|unknown session/i.test(
      combined,
    )
  ) {
    return {
      ok: true,
      alreadyGone: true,
      output: combined,
    };
  }

  // Codex 0.174.0 outputs literally "Error: failed to delete session" (exit 1) when a UUID is absent
  const isBareMissingIn0174 =
    /^Error:\s*failed to delete session$/i.test(combined) &&
    !/locked|busy|permission|denied|access|timeout|ebusy|eperm|eacces/i.test(combined);
  if (isBareMissingIn0174) {
    return {
      ok: true,
      alreadyGone: true,
      output: combined,
    };
  }

  return {
    ok: false,
    alreadyGone: false,
    error: combined || `codex delete exited with code ${res.status}`,
  };
}

function pruneRepoWorktrees(repoRoot) {
  if (!repoRoot) return;
  try {
    if (!fs.existsSync(repoRoot)) return;
  } catch {
    return;
  }
  spawnSync('git', ['worktree', 'prune'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    shell: false,
  });
}

function isWorkerFinished(st) {
  if (!st) return false;
  return st.status !== 'running' && st.status !== 'pending';
}

export class CodexResourceReclaimer {
  /**
   * @param {object} opts
   * @param {import('./store.mjs').CodexSwarmStore} opts.store
   * @param {import('./codex-runner.mjs').CodexSwarmRunner} opts.runner
   * @param {(uuid: string) => { ok: boolean, alreadyGone?: boolean, error?: string }} [opts.deleteSessionFn]
   * @param {() => number} [opts.nowFn]
   */
  constructor({ store, runner, deleteSessionFn = null, nowFn = null }) {
    this.store = store;
    this.runner = runner;
    this.deleteSessionFn =
      deleteSessionFn || ((uuid) => deleteCodexSessionByUuid(uuid));
    this.nowFn = nowFn || (() => Date.now());
    this.isRunning = false;
    this.startupTimer = null;
    this.periodicTimer = null;
  }

  startScheduler() {
    this.stopScheduler();
    // 1. Cold-start catch-up sweep (3s delay, .unref() so short-lived processes exit cleanly)
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      this.reclaim({ mode: 'startup' }).catch(() => {});
    }, STARTUP_DELAY_MS);
    if (typeof this.startupTimer.unref === 'function') {
      this.startupTimer.unref();
    }

    // 2. Low-frequency periodic sweep every 15 minutes
    this.periodicTimer = setInterval(() => {
      this.reclaim({ mode: 'periodic' }).catch(() => {});
    }, PERIODIC_INTERVAL_MS);
    if (typeof this.periodicTimer.unref === 'function') {
      this.periodicTimer.unref();
    }
  }

  stopScheduler() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  isWorkerActive(planId, workerName, st) {
    if (st?.status === 'running') return true;
    if (this.runner && typeof this.runner.isWorkerActive === 'function') {
      return this.runner.isWorkerActive(planId, workerName);
    }
    return false;
  }

  /**
   * Compute live counts for the Home Page "History & Cleanup" panel.
   */
  getReclaimStats({ protectedPlanIds = [] } = {}) {
    const protectedSet = new Set(
      (Array.isArray(protectedPlanIds) ? protectedPlanIds : []).filter(Boolean),
    );
    const plans = this.store.listAllPlans();
    let reclaimableSessions = 0;
    let reclaimableWorktrees = 0;
    let dirtyWorktrees = 0;
    let reclaimablePlans = 0;

    for (const plan of plans) {
      const states = this.store.listWorkerStates(plan.id);
      let planHasActive = false;
      let planHasDirty = false;
      let planHasFinishedWorkers = states.length > 0;

      for (const st of states) {
        if (this.isWorkerActive(plan.id, st.workerName, st)) {
          planHasActive = true;
          continue;
        }
        if (!isWorkerFinished(st)) {
          planHasFinishedWorkers = false;
          continue;
        }
        if (st.threadId && isValidUuid(st.threadId) && !st.sessionReclaimedAt) {
          reclaimableSessions++;
        }
        if (st.worktreePath && !st.worktreeReclaimedAt) {
          const wt = inspectWorktreeState(st.worktreePath, {
            repoRoot: st.repoRoot,
            branch: st.branch,
          });
          if (wt.exists) {
            if (wt.dirty) {
              dirtyWorktrees++;
              planHasDirty = true;
            } else {
              reclaimableWorktrees++;
            }
          }
        }
      }

      const planFinished =
        !planHasActive &&
        !planHasDirty &&
        (plan.status === 'cancelled' ||
          plan.status === 'revision_requested' ||
          (plan.status === 'launched' && planHasFinishedWorkers));
      if (planFinished && !protectedSet.has(plan.id)) {
        reclaimablePlans++;
      }
    }

    const persisted = this.store.getReclaimStatus();
    return {
      reclaimableSessions,
      reclaimableWorktrees,
      dirtyWorktrees,
      reclaimablePlans,
      isReclaiming: this.isRunning,
      lastReclaimAt: persisted.lastReclaimAt,
      lastReclaimMode: persisted.lastReclaimMode,
      lastSummary: persisted.lastSummary,
    };
  }

  /**
   * Execute an idempotent reclaim pass.
   * - Never touches running/active workers.
   * - Never scans ~/.codex/sessions; only calls `codex delete --force <UUID>` for registered worker UUIDs.
   * - Protects dirty worktrees unless `forceDirtyWorktrees: true` is explicitly passed.
   */
  async reclaim({
    mode = 'manual',
    forceAllFinished = false,
    forceDirtyWorktrees = false,
    planId = null,
    protectedPlanIds = [],
  } = {}) {
    if (this.isRunning) {
      return {
        skipped: true,
        reason: 'already_running',
        mode,
        summary: null,
      };
    }

    const settings = this.store.getSettings();
    const isAutoMode = mode === 'startup' || mode === 'periodic';
    if (isAutoMode && !settings.autoReclaimEnabled) {
      return {
        skipped: true,
        reason: 'auto_reclaim_disabled',
        mode,
        summary: null,
      };
    }

    this.isRunning = true;
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const ttlHours = normalizeReclaimTtlHours(settings.reclaimTtlHours, 4);
    const workerCutoffMs = nowMs - ttlHours * 3600 * 1000;
    const planCutoffMs = nowMs - Math.max(ttlHours, 24) * 3600 * 1000;
    const skipDirty = forceDirtyWorktrees
      ? false
      : isAutoMode
        ? Boolean(settings.reclaimSkipDirtyWorktrees)
        : true;
    const protectedSet = new Set(
      (Array.isArray(protectedPlanIds) ? protectedPlanIds : []).filter(Boolean),
    );

    const summary = {
      reclaimedSessions: 0,
      alreadyGoneSessions: 0,
      reclaimedWorktrees: 0,
      reclaimedPlans: 0,
      skippedRunning: 0,
      skippedNotExpired: 0,
      skippedDirtyWorktrees: 0,
      failedSessions: 0,
      failedWorktrees: 0,
      errors: [],
    };

    const reposToPrune = new Set();

    try {
      let plans = [];
      if (planId) {
        const single = this.store.getPlan(planId);
        if (single) plans = [single];
      } else {
        plans = this.store.listAllPlans();
      }

      for (const plan of plans) {
        const states = this.store.listWorkerStates(plan.id);
        let planHasActiveOrPending = false;
        let planHasRemainingWorktree = false;
        let planHasUnreclaimedSession = false;
        let latestPlanFinishedMs = Date.parse(plan.updatedAt || plan.createdAt || '') || 0;

        for (const st of states) {
          if (this.isWorkerActive(plan.id, st.workerName, st)) {
            summary.skippedRunning++;
            planHasActiveOrPending = true;
            continue;
          }

          if (!isWorkerFinished(st)) {
            planHasActiveOrPending = true;
            continue;
          }

          const finishedMs =
            Date.parse(st.finishedAt || st.updatedAt || plan.updatedAt || plan.createdAt || '') ||
            0;
          if (finishedMs > latestPlanFinishedMs) {
            latestPlanFinishedMs = finishedMs;
          }

          const expired =
            forceAllFinished || (finishedMs > 0 && finishedMs <= workerCutoffMs);
          if (!expired) {
            summary.skippedNotExpired++;
            if (st.threadId && isValidUuid(st.threadId) && !st.sessionReclaimedAt) {
              planHasUnreclaimedSession = true;
            }
            if (st.worktreePath && !st.worktreeReclaimedAt) {
              planHasRemainingWorktree = true;
            }
            continue;
          }

          let currentState = st;

          // Step A: Reclaim registered Codex session UUID (strictly serial)
          if (
            currentState.threadId &&
            isValidUuid(currentState.threadId) &&
            !currentState.sessionReclaimedAt
          ) {
            const delRes = this.deleteSessionFn(currentState.threadId);
            const attempts = Number(currentState.reclaimAttempts || 0) + 1;
            if (delRes?.ok) {
              currentState = this.store.upsertWorkerState(plan.id, st.workerName, {
                sessionReclaimedAt: nowIso,
                reclaimError: null,
                reclaimAttempts: attempts,
              });
              summary.reclaimedSessions++;
              if (delRes.alreadyGone) summary.alreadyGoneSessions++;
            } else {
              const errMsg = delRes?.error || 'Failed to delete Codex session';
              currentState = this.store.upsertWorkerState(plan.id, st.workerName, {
                reclaimError: errMsg,
                reclaimAttempts: attempts,
              });
              summary.failedSessions++;
              summary.errors.push(`${plan.id}/${st.workerName} session: ${errMsg}`);
              planHasUnreclaimedSession = true;
            }
          }

          // Step B: Reclaim Worktree (protecting uncommitted changes & unmerged commits unless forceDirtyWorktrees)
          if (currentState.worktreePath && !currentState.worktreeReclaimedAt) {
            const wt = inspectWorktreeState(currentState.worktreePath, {
              repoRoot: currentState.repoRoot,
              branch: currentState.branch,
            });
            if (!wt.exists) {
              if (currentState.repoRoot) reposToPrune.add(currentState.repoRoot);
              currentState = this.store.upsertWorkerState(plan.id, st.workerName, {
                worktreePath: null,
                worktreeCleaned: true,
                worktreeReclaimedAt: nowIso,
              });
            } else if (wt.dirty && skipDirty) {
              summary.skippedDirtyWorktrees++;
              planHasRemainingWorktree = true;
            } else {
              const cleanRes = cleanupWorkerWorktree({
                repoRoot: currentState.repoRoot,
                worktreePath: currentState.worktreePath,
                branch: currentState.branch,
              });
              if (currentState.repoRoot) reposToPrune.add(currentState.repoRoot);
              if (cleanRes.worktreeRemoved) {
                currentState = this.store.upsertWorkerState(plan.id, st.workerName, {
                  worktreePath: null,
                  worktreeCleaned: true,
                  worktreeReclaimedAt: nowIso,
                  reclaimError: null,
                });
                summary.reclaimedWorktrees++;
              } else {
                const errMsg = cleanRes.errors.join('; ') || 'Failed to remove worktree';
                currentState = this.store.upsertWorkerState(plan.id, st.workerName, {
                  reclaimError: errMsg,
                });
                summary.failedWorktrees++;
                summary.errors.push(`${plan.id}/${st.workerName} worktree: ${errMsg}`);
                planHasRemainingWorktree = true;
              }
            }
          }
        }

        // Step C: Clean old fully-reclaimed plan & worker history files
        const planEligibleByStatus =
          plan.status === 'cancelled' ||
          plan.status === 'revision_requested' ||
          (plan.status === 'launched' && !planHasActiveOrPending);
        const planExpired =
          (mode === 'manual' && forceAllFinished) ||
          (latestPlanFinishedMs > 0 && latestPlanFinishedMs <= planCutoffMs);

        if (
          planEligibleByStatus &&
          planExpired &&
          !planHasActiveOrPending &&
          !planHasUnreclaimedSession &&
          !planHasRemainingWorktree &&
          !protectedSet.has(plan.id)
        ) {
          if (this.store.deletePlanAndWorkerFiles(plan.id)) {
            summary.reclaimedPlans++;
          }
        }
      }

      // Prune every touched git repo once at the end
      for (const repoRoot of reposToPrune) {
        pruneRepoWorktrees(repoRoot);
      }

      const persistedStatus = this.store.saveReclaimStatus({
        lastReclaimAt: nowIso,
        lastReclaimMode: mode,
        lastSummary: summary,
      });

      return {
        skipped: false,
        mode,
        reclaimedAt: persistedStatus.lastReclaimAt,
        summary,
      };
    } finally {
      this.isRunning = false;
    }
  }
}
