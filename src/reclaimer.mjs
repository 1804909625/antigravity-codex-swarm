import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildEnvWithPathDirs, resolveCodexBinaryInfo } from './codex-binary.mjs';
import { cleanupWorkerWorktree, inspectWorktreeState } from './codex-runner.mjs';
import { normalizeReclaimTtlHours } from './router.mjs';
import {
  DEFAULT_LEASE_MS,
  hasWorkerLeaseMetadata,
  isExecutedMemoryPlan,
  isPlanInDisplayConversation,
  isWorkerLeaseAlive,
  normalizeConversationId,
} from './store.mjs';

export { inspectWorktreeState };

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DELETE_TIMEOUT_MS = 10_000;
const STARTUP_DELAY_MS = 3_000;
const PERIODIC_INTERVAL_MS = 15 * 60 * 1000;
const FRESH_DRAFT_GRACE_MS = 15 * 60 * 1000;
const WORKER_RECLAIM_LOCK_OPTIONS = { timeoutMs: 2000, staleMs: 30_000 };
const UNLAUNCHED_DRAFT_STATUSES = new Set([
  'awaiting_approval',
  'approved',
  'cancelled',
  'revision_requested',
]);

export function isValidUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}

function getUnreclaimedSessionIds(st) {
  if (!st || typeof st !== 'object') return [];
  const ids = [];
  const seen = new Set();
  const activeThreadId =
    st.threadId && !st.sessionReclaimedAt ? String(st.threadId).trim() : '';
  if (activeThreadId && isValidUuid(activeThreadId)) {
    seen.add(activeThreadId);
    ids.push(activeThreadId);
  }
  if (Array.isArray(st.retiredThreadIds)) {
    for (const raw of st.retiredThreadIds) {
      const clean = String(raw || '').trim();
      if (clean && isValidUuid(clean) && !seen.has(clean)) {
        seen.add(clean);
        ids.push(clean);
      }
    }
  }
  return ids;
}

/**
 * Call native `codex delete --force <UUID>` serially (never scans ~/.codex/sessions).
 * Idempotent: treats ONLY explicit "not found / already deleted" responses (without
 * I/O, permission, lock, corruption, or timeout errors) as alreadyGone success.
 * Generic failures (such as bare "Error: failed to delete session") are NOT treated as deleted.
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

  let bin;
  try {
    bin = codexBinary
      ? { executablePath: codexBinary, pathDirs: [path.dirname(codexBinary)] }
      : resolveCodexBinaryInfo();
  } catch (err) {
    return { ok: false, alreadyGone: false, error: err.message };
  }
  const res = spawnSync(bin.executablePath, ['delete', '--force', cleanUuid], {
    env: buildEnvWithPathDirs(process.env, bin.pathDirs),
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
  if (res.status === 0 && !res.signal) {
    return {
      ok: true,
      alreadyGone: false,
      output: combined,
    };
  }

  // Detect explicit non-fatal "not found" responses (never mask IO/permission/lock/timeout errors)
  const isExplicitNotFound =
    /not found|no such session|does not exist|no matching session|already deleted|unknown session/i.test(
      combined,
    ) &&
    !/locked|busy|permission|denied|access|timeout|timed?\s*out|i\/o error|eio|ebusy|eperm|eacces|enospc|corrupt/i.test(
      combined,
    );
  if (isExplicitNotFound) {
    return {
      ok: true,
      alreadyGone: true,
      output: combined,
    };
  }

  return {
    ok: false,
    alreadyGone: false,
    error:
      combined ||
      (res.signal
        ? `codex delete terminated by signal ${res.signal}`
        : `codex delete exited with code ${res.status}`),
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
  return (
    st.status !== 'running' &&
    st.status !== 'pending' &&
    st.status !== 'stopping'
  );
}

function isWorkerArchivedState(st) {
  if (!st || typeof st !== 'object') return false;
  return Boolean(
    st.archivedAt ||
      st.memoryState === 'archived' ||
      st.sessionReclaimedAt,
  );
}

function compactArchivedText(val, maxChars = 240) {
  const s = String(val ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}… [archived]`;
}

/**
 * Freeze a finished worker into a lightweight read-only historical snapshot:
 * trims heavy command outputs & turn event logs so memory/disk stay tiny while
 * permanently preserving summary, changedFiles, usage, duration, model & error.
 */
export function buildArchivedWorkerStatePatch(currentState, nowIso) {
  const patch = {
    archivedAt: currentState?.archivedAt || nowIso,
    memoryState: 'archived',
    ...(!currentState?.finishedAt && currentState?.updatedAt
      ? { finishedAt: currentState.updatedAt }
      : {}),
  };
  if (Array.isArray(currentState?.recentEvents) && currentState.recentEvents.length > 0) {
    patch.recentEvents = currentState.recentEvents.slice(-12).map((ev) => {
      if (!ev || typeof ev !== 'object') return ev;
      const next = { ...ev };
      if (typeof next.output === 'string' && next.output.length > 240) {
        next.output = compactArchivedText(next.output, 240);
        next.outputTruncated = true;
      }
      if (typeof next.fullText === 'string' && next.fullText.length > 240) {
        next.fullText = compactArchivedText(next.fullText, 240);
        next.textTruncated = true;
      }
      return next;
    });
  }
  if (Array.isArray(currentState?.turns) && currentState.turns.length > 0) {
    patch.turns = currentState.turns.map((turn) => {
      if (!turn || typeof turn !== 'object') return turn;
      const next = { ...turn };
      if (Array.isArray(next.events) && next.events.length > 0) {
        next.events = [];
        next.eventsArchived = true;
      }
      return next;
    });
  }
  return patch;
}

// Only dashboard previews may use these timestamps. In-place edits of tracked
// files need not touch the directory or index, so cleanup always checks Git.
function worktreeFingerprint(worktreePath, dir, repoRoot, previous) {
  const stat = (file) => fs.statSync(file, { throwIfNoEntry: false });
  const dotGit = path.join(worktreePath, '.git');
  const git = stat(dotGit);
  const gitStamp = git && `${git.mtimeMs}:${git.size}`;
  let gitDir = git?.isDirectory() ? dotGit : null;
  if (git?.isFile() && git.size <= 4096) {
    if (previous?.gitStamp === gitStamp) {
      gitDir = previous.gitDir;
    } else {
      const pointer = /^gitdir:\s*(.+)$/i.exec(fs.readFileSync(dotGit, 'utf8').trim());
      if (pointer) gitDir = path.resolve(worktreePath, pointer[1]);
    }
  }
  const fingerprint = [
    dir.mtimeMs,
    gitStamp,
    gitDir && stat(path.join(gitDir, 'index'))?.mtimeMs,
    gitDir && stat(path.join(gitDir, 'HEAD'))?.mtimeMs,
    repoRoot && stat(path.join(repoRoot, '.git', 'HEAD'))?.mtimeMs,
    repoRoot && stat(path.join(repoRoot, '.git', 'packed-refs'))?.mtimeMs,
  ].join('|');
  return { fingerprint, gitStamp, gitDir };
}

export class CodexResourceReclaimer {
  /**
   * @param {object} opts
   * @param {import('./store.mjs').CodexSwarmStore} opts.store
   * @param {import('./codex-runner.mjs').CodexSwarmRunner} [opts.runner]
   * @param {(uuid: string) => { ok: boolean, alreadyGone?: boolean, error?: string }} [opts.deleteSessionFn]
   * @param {() => number} [opts.nowFn]
   * @param {string} [opts.ownerInstanceId]
   * @param {number} [opts.leaseMs]
   * @param {number} [opts.worktreeStatsCacheTtlMs]
   */
  constructor({
    store,
    runner = null,
    deleteSessionFn = null,
    nowFn = null,
    ownerInstanceId = null,
    leaseMs = DEFAULT_LEASE_MS,
    worktreeStatsCacheTtlMs = 15_000,
  }) {
    this.store = store;
    this.runner = runner;
    this.deleteSessionFn =
      deleteSessionFn || ((uuid) => deleteCodexSessionByUuid(uuid));
    this.nowFn = nowFn || (() => Date.now());
    this.worktreeStatsCacheTtlMs = worktreeStatsCacheTtlMs;
    this.worktreeStateCache = new Map();
    this.ownerInstanceId = ownerInstanceId || null;
    this.leaseMs =
      Number.isFinite(Number(leaseMs)) && Number(leaseMs) > 0
        ? Number(leaseMs)
        : DEFAULT_LEASE_MS;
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
    if (this.runner && typeof this.runner.isWorkerActive === 'function') {
      if (this.runner.isWorkerActive(planId, workerName)) {
        return true;
      }
    }
    if (st?.status === 'running' || st?.status === 'stopping') {
      if (!hasWorkerLeaseMetadata(st)) {
        return true;
      }
      return isWorkerLeaseAlive(st, {
        leaseMs: this.leaseMs,
        nowMs: this.nowFn(),
      });
    }
    return false;
  }

  #isFreshActiveDraft(plan, nowMs) {
    if (plan.status !== 'awaiting_approval' && plan.status !== 'approved') {
      return false;
    }
    const createdMs = Date.parse(plan.createdAt || '') || 0;
    const updatedMs = Date.parse(plan.updatedAt || '') || 0;
    const draftLatestMs = Math.max(createdMs, updatedMs);
    return draftLatestMs > 0 && nowMs - draftLatestMs < FRESH_DRAFT_GRACE_MS;
  }

  #computePlanLatestActivityMs(plan, states = []) {
    let latestMs = Math.max(
      Date.parse(plan?.updatedAt || '') || 0,
      Date.parse(plan?.createdAt || '') || 0,
      Date.parse(plan?.launchedAt || '') || 0,
      Date.parse(plan?.cancelledAt || '') || 0,
      Date.parse(plan?.revisedAt || '') || 0,
    );
    for (const ws of Array.isArray(states) ? states : []) {
      const finishedMs = Date.parse(ws?.finishedAt || '') || 0;
      const updatedMs = Date.parse(ws?.updatedAt || '') || 0;
      const createdMs = Date.parse(ws?.createdAt || '') || 0;
      // For finished workers with an authoritative finishedAt, maintenance writes
      // (sessionReclaimedAt / worktreeReclaimedAt / archivedAt) bump updatedAt
      // and must NOT extend TTL expiration.
      const wsMs =
        isWorkerFinished(ws) && finishedMs > 0
          ? Math.max(finishedMs, createdMs)
          : Math.max(finishedMs, updatedMs, createdMs);
      if (wsMs > latestMs) {
        latestMs = wsMs;
      }
    }
    return latestMs;
  }

  #isAbandonedZeroWorkerLaunchedPlan(plan, rosterNames, states, planCutoffMs) {
    if (!plan || plan.status !== 'launched' || states.length > 0) {
      return { abandoned: false, hasActiveRunner: false };
    }
    for (const wName of rosterNames) {
      if (
        this.runner &&
        typeof this.runner.isWorkerActive === 'function' &&
        this.runner.isWorkerActive(plan.id, wName)
      ) {
        return { abandoned: false, hasActiveRunner: true };
      }
    }
    if (rosterNames.length === 0) {
      // A launched plan with 0 workers in its roster can never spawn any worker.
      return { abandoned: true, hasActiveRunner: false };
    }
    // Crashed launched plan with roster entries but 0 worker state files ever written:
    // converge safely only once genuinely expired beyond planCutoffMs (24h+ retention)
    // so an in-progress launch is never raced.
    const planActivityMs = this.#computePlanLatestActivityMs(plan, []);
    return {
      abandoned: Boolean(planActivityMs > 0 && planActivityMs <= planCutoffMs),
      hasActiveRunner: false,
    };
  }

  #listPlanIdsFailClosed() {
    let files = [];
    try {
      files = fs
        .readdirSync(this.store.plansDir)
        .filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    return files.map((f) => f.slice(0, -'.json'.length));
  }

  #withSortedWorkerLocks(planId, workerNames, fn, lockOptions = WORKER_RECLAIM_LOCK_OPTIONS) {
    const uniqueSorted = [
      ...new Set(workerNames.map((n) => String(n || '').trim()).filter(Boolean)),
    ].sort();
    const acquireAt = (index) => {
      if (index >= uniqueSorted.length) {
        return fn();
      }
      return this.store.withWorkerLeaseLock(
        planId,
        uniqueSorted[index],
        () => acquireAt(index + 1),
        lockOptions,
      );
    };
    return acquireAt(0);
  }

  invalidateWorktreeCache(worktreePath = null) {
    if (worktreePath === null) this.worktreeStateCache.clear();
    else this.worktreeStateCache.delete(worktreePath);
  }

  #inspectWorktreeCached(worktreePath, opts, { bypassCache = false } = {}) {
    if (bypassCache || this.worktreeStatsCacheTtlMs <= 0) {
      return inspectWorktreeState(worktreePath, opts);
    }
    const { repoRoot, branch } = opts;
    const cache = this.worktreeStateCache;
    const entry = cache.get(worktreePath);
    let dir;
    try {
      dir = fs.statSync(worktreePath, { throwIfNoEntry: false });
      if (!dir) {
        cache.delete(worktreePath);
        return { exists: false, state: 'missing', dirty: false };
      }
      if (
        entry && this.nowFn() - entry.at < this.worktreeStatsCacheTtlMs &&
        entry.repoRoot === repoRoot && entry.branch === branch &&
        entry.fingerprint === worktreeFingerprint(worktreePath, dir, repoRoot, entry).fingerprint
      ) {
        return entry.result;
      }
    } catch {
      cache.delete(worktreePath);
      return inspectWorktreeState(worktreePath, opts);
    }
    const result = inspectWorktreeState(worktreePath, opts);
    cache.delete(worktreePath);
    if (!result.exists || result.reason === 'outside_managed_root') return result;
    try {
      // git status can itself rewrite the index. Record its post-inspection mtime.
      const stamp = worktreeFingerprint(worktreePath, dir, repoRoot, entry);
      if (cache.size >= 256) cache.delete(cache.keys().next().value);
      cache.set(worktreePath, { ...stamp, at: this.nowFn(), repoRoot, branch, result });
    } catch {
      // Unreadable metadata cannot validate a later cache hit.
    }
    return result;
  }

  /**
   * Shared canonical reclaim stats calculator used by both getReclaimStats() and
   * dashboard/reclaim snapshots in server.mjs so preview counts never drift from reclaim().
   */
  computeStatsForPlans(
    plans,
    {
      protectedPlanIds = [],
      getWorkerStates = (id) => this.store.listWorkerStates(id),
      scope = 'global',
      bypassWorktreeCache = false,
    } = {},
  ) {
    const protectedSet = new Set(
      (Array.isArray(protectedPlanIds) ? protectedPlanIds : []).filter(Boolean),
    );
    const nowMs = this.nowFn();
    let ttlHours = 168;
    try {
      ttlHours = normalizeReclaimTtlHours(
        this.store.getSettings().reclaimTtlHours,
        168,
      );
    } catch {
      ttlHours = 168;
    }
    const planCutoffMs = nowMs - Math.max(ttlHours, 24) * 3600 * 1000;

    let reclaimableSessions = 0;
    let reclaimableWorktrees = 0;
    let dirtyWorktrees = 0;
    let reclaimablePlans = 0;
    let archivedWorkers = 0;
    let idleArchivableWorkers = 0;
    const dirtyWorktreeDetails = [];
    const MAX_DIRTY_DETAILS = 20;

    for (const plan of Array.isArray(plans) ? plans : []) {
      if (!plan || !plan.id) continue;
      let states;
      try {
        states = getWorkerStates(plan.id) || [];
      } catch {
        // Fail closed: never count unreadable/corrupt workers as reclaimable
        continue;
      }

      const stateByName = new Map();
      for (const st of states) {
        if (st?.workerName) stateByName.set(st.workerName, st);
      }
      const rosterNames = (Array.isArray(plan.workers) ? plan.workers : [])
        .map((w) => String(w?.name || '').trim())
        .filter(Boolean);

      let planHasActive = false;
      let planHasDirty = false;
      let planHasFinishedWorkers =
        rosterNames.length > 0 ? true : states.length > 0;

      if (plan.status === 'launched') {
        const zeroWorkerEval = this.#isAbandonedZeroWorkerLaunchedPlan(
          plan,
          rosterNames,
          states,
          planCutoffMs,
        );
        if (zeroWorkerEval.abandoned) {
          planHasFinishedWorkers = true;
        } else {
          if (zeroWorkerEval.hasActiveRunner) {
            planHasActive = true;
          }
          for (const wName of rosterNames) {
            if (!stateByName.has(wName)) {
              planHasFinishedWorkers = false;
              if (
                this.runner &&
                typeof this.runner.isWorkerActive === 'function' &&
                this.runner.isWorkerActive(plan.id, wName)
              ) {
                planHasActive = true;
              }
            }
          }
        }
      }

      for (const st of states) {
        if (this.isWorkerActive(plan.id, st.workerName, st)) {
          planHasActive = true;
          continue;
        }
        if (!isWorkerFinished(st)) {
          planHasFinishedWorkers = false;
          continue;
        }
        if (isWorkerArchivedState(st)) {
          archivedWorkers++;
        } else {
          idleArchivableWorkers++;
        }
        const unreclaimedSessions = getUnreclaimedSessionIds(st);
        if (unreclaimedSessions.length > 0) {
          reclaimableSessions += unreclaimedSessions.length;
        }
        if (st.worktreePath && !st.worktreeReclaimedAt) {
          const wt = this.#inspectWorktreeCached(st.worktreePath, {
            repoRoot: st.repoRoot,
            branch: st.branch,
            worktreesRoot: this.store.worktreesDir,
          }, { bypassCache: bypassWorktreeCache });
          if (wt.exists) {
            if (wt.dirty) {
              dirtyWorktrees++;
              planHasDirty = true;
              if (dirtyWorktreeDetails.length < MAX_DIRTY_DETAILS) {
                dirtyWorktreeDetails.push({
                  planId: plan.id,
                  swarmTitle: plan.swarmTitle || plan.goal || plan.id,
                  workerName: st.workerName,
                  branch: st.branch || null,
                  worktreePath: st.worktreePath,
                  reason: wt.reason || 'dirty',
                });
              }
            } else {
              reclaimableWorktrees++;
            }
          }
        }
      }

      const isUnlaunchedEmptyDraft =
        UNLAUNCHED_DRAFT_STATUSES.has(plan.status) &&
        states.length === 0 &&
        !isExecutedMemoryPlan(plan, states);
      const isStaleActiveDraft =
        isUnlaunchedEmptyDraft && !this.#isFreshActiveDraft(plan, nowMs);

      const planFinished =
        !planHasActive &&
        !planHasDirty &&
        (plan.status === 'cancelled' ||
          plan.status === 'revision_requested' ||
          (plan.status === 'launched' && planHasFinishedWorkers) ||
          isStaleActiveDraft);
      if (planFinished && !protectedSet.has(plan.id)) {
        reclaimablePlans++;
      }
    }

    let persisted = {
      lastReclaimAt: null,
      lastReclaimMode: null,
      lastSummary: null,
    };
    try {
      persisted = this.store.getReclaimStatus();
    } catch {
      // ignore corrupt status file for read-only stats display
    }
    return {
      reclaimableSessions,
      reclaimableWorktrees,
      dirtyWorktrees,
      reclaimablePlans,
      archivedWorkers,
      idleArchivableWorkers,
      dirtyWorktreeDetails,
      dirtyWorktreeDetailsTruncated: Math.max(
        0,
        dirtyWorktrees - dirtyWorktreeDetails.length,
      ),
      supportsConfirmedDirtyTargets: true,
      scope: scope === 'conversation' ? 'conversation' : 'global',
      isReclaiming: this.isRunning,
      lastReclaimAt: persisted.lastReclaimAt,
      lastReclaimMode: persisted.lastReclaimMode,
      lastSummary: persisted.lastSummary,
    };
  }

  /**
   * Compute live counts for the Home Page "History & Cleanup" panel.
   */
  getReclaimStats({ protectedPlanIds = [], bypassWorktreeCache = false } = {}) {
    let planIds = [];
    try {
      planIds = this.#listPlanIdsFailClosed();
    } catch {
      planIds = [];
    }
    const plans = [];
    for (const id of planIds) {
      try {
        const plan = this.store.getPlan(id);
        if (plan) plans.push(plan);
      } catch {
        // Fail closed: never count unreadable/corrupt plans as reclaimable
      }
    }
    return this.computeStatsForPlans(plans, {
      protectedPlanIds,
      bypassWorktreeCache,
      scope: 'global',
    });
  }

  /**
   * Execute an idempotent reclaim pass.
   * - Never touches running/active workers (including live remote-instance leases).
   * - Never scans ~/.codex/sessions; only calls `codex delete --force <UUID>` for registered worker UUIDs.
   * - Protects dirty/unknown worktrees unless `forceDirtyWorktrees: true` is explicitly passed.
   * - When `dirtyWorktreesOnly: true`, ONLY cleans dirty worktrees of finished workers
   *   without deleting Codex sessions, clean worktrees, or plan histories.
   * - Rejects conflicting `dirtyWorktreesOnly: true` + `forceAllFinished: true` with `CONFLICTING_RECLAIM_FLAGS`.
   * - Fail-closed on non-ENOENT I/O or corrupt JSON errors: aborts the sweep/entry without deleting anything.
   */
  async reclaim({
    mode = 'manual',
    forceAllFinished = false,
    forceDirtyWorktrees = false,
    dirtyWorktreesOnly = false,
    confirmedDirtyTargets = null,
    archiveOnly = null,
    planId = null,
    planIds = null,
    scopedPlanIds = null,
    conversationId = null,
    protectPlanId = null,
    protectedPlanIds = [],
  } = {}) {
    this.invalidateWorktreeCache();
    if (dirtyWorktreesOnly === true && forceAllFinished === true) {
      const err = new Error(
        'Cannot combine dirtyWorktreesOnly=true with forceAllFinished=true',
      );
      err.code = 'CONFLICTING_RECLAIM_FLAGS';
      throw err;
    }

    const hasExplicitPlanIdArg = planId !== null && planId !== undefined;
    const trimmedPlanId = hasExplicitPlanIdArg ? String(planId).trim() : '';
    if (hasExplicitPlanIdArg && !trimmedPlanId) {
      const err = new Error(
        'INVALID_PLAN_ID: planId cannot be blank or whitespace-only.',
      );
      err.code = 'INVALID_PLAN_ID';
      throw err;
    }
    const hasExplicitPlanIdsArg = Array.isArray(planIds);
    const hasScopedPlanIdsArg = Array.isArray(scopedPlanIds);

    if (this.isRunning) {
      return {
        skipped: true,
        reason: 'already_running',
        mode,
        summary: null,
      };
    }

    const summary = {
      reclaimedSessions: 0,
      alreadyGoneSessions: 0,
      reclaimedWorktrees: 0,
      reclaimedPlans: 0,
      archivedWorkers: 0,
      skippedRunning: 0,
      skippedNotExpired: 0,
      skippedDirtyWorktrees: 0,
      failedSessions: 0,
      failedWorktrees: 0,
      errors: [],
    };

    // B4: Fail closed if settings.json cannot be read or is corrupt — NEVER fall back
    // to DEFAULT_SETTINGS (autoReclaimEnabled: true) and NEVER delete anything.
    let settings;
    try {
      settings = this.store.getSettings();
    } catch (err) {
      const errMsg = `settings read failed: ${err?.message || String(err)}`;
      summary.errors.push(errMsg);
      return {
        skipped: true,
        reason: 'settings_read_failed',
        mode,
        error: errMsg,
        summary,
      };
    }

    const isAutoMode = mode === 'startup' || mode === 'periodic';
    const effectiveArchiveOnly =
      archiveOnly === null || archiveOnly === undefined
        ? isAutoMode
        : Boolean(archiveOnly);
    summary.archiveOnly = effectiveArchiveOnly;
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
    const ttlHours = normalizeReclaimTtlHours(settings.reclaimTtlHours, 168);
    const workerCutoffMs = nowMs - ttlHours * 3600 * 1000;
    const planCutoffMs = nowMs - Math.max(ttlHours, 24) * 3600 * 1000;
    const isDirtyOnlyMode = Boolean(dirtyWorktreesOnly) && !forceAllFinished;
    const confirmedDirtyTargetSet =
      isDirtyOnlyMode && Array.isArray(confirmedDirtyTargets)
        ? new Set(
            confirmedDirtyTargets
              .map((entry) => {
                if (!entry || typeof entry !== 'object') return '';
                const pid = String(entry.planId || '').trim();
                const wName = String(entry.workerName || '').trim();
                const rawPath = String(entry.worktreePath || '').trim();
                if (!pid || !wName || !rawPath) return '';
                return `${pid}\0${wName}\0${path.resolve(rawPath)}`;
              })
              .filter(Boolean),
          )
        : null;
    const skipDirty = forceDirtyWorktrees
      ? false
      : isAutoMode
        ? Boolean(settings.reclaimSkipDirtyWorktrees)
        : true;
    const protectedSet = new Set(
      [
        ...(Array.isArray(protectedPlanIds) ? protectedPlanIds : []),
        ...(protectPlanId ? [protectPlanId] : []),
      ].filter(Boolean),
    );

    const reposToPrune = new Set();
    const explicitTargetIds = new Set();
    if (trimmedPlanId) explicitTargetIds.add(trimmedPlanId);
    if (hasExplicitPlanIdsArg) {
      const cleanPlanIds = planIds
        .map((id) => String(id || '').trim())
        .filter(Boolean);
      if (
        trimmedPlanId &&
        cleanPlanIds.some((id) => id !== trimmedPlanId)
      ) {
        const err = new Error(
          `CONFLICTING_RECLAIM_SCOPE: planId "${trimmedPlanId}" conflicts with planIds [${cleanPlanIds.join(', ')}].`,
        );
        err.code = 'CONFLICTING_RECLAIM_SCOPE';
        throw err;
      }
      for (const id of cleanPlanIds) {
        explicitTargetIds.add(id);
      }
    }
    let scopedIdSet = hasScopedPlanIdsArg
      ? new Set(
          scopedPlanIds.map((id) => String(id || '').trim()).filter(Boolean),
        )
      : null;

    try {
      const cid = conversationId === null ? null : normalizeConversationId(conversationId);
      if (cid !== null) {
        const visibleIds = this.store.listPlansForDisplayConversation(cid, 0).map((plan) => plan.id);
        scopedIdSet = new Set(scopedIdSet ? visibleIds.filter((id) => scopedIdSet.has(id)) : visibleIds);
      }
      // Rebinding a child changes its display scope under the plan lock. Take the same lock
      // before the worker lease lock when releasing resources for a particular conversation.
      const withWorkerReclaimLock = (planId, workerName, fn) => {
        const lockWorker = () => this.store.withWorkerLeaseLock(
          planId, workerName, fn, WORKER_RECLAIM_LOCK_OPTIONS,
        );
        if (cid === null) return lockWorker();
        return this.store.withPlanLock(planId, () => {
          if (isPlanInDisplayConversation(this.store.getPlan(planId), cid)) return lockWorker();
        }, WORKER_RECLAIM_LOCK_OPTIONS);
      };
      const candidateIds = [];
      if (hasExplicitPlanIdArg || hasExplicitPlanIdsArg) {
        for (const id of explicitTargetIds) {
          if (!scopedIdSet || scopedIdSet.has(id)) {
            candidateIds.push(id);
          }
        }
      } else if (scopedIdSet) {
        // Conversation/scoped sweep: restrict candidate plans without treating every plan
        // as explicitly targeted (preserves fresh active draft protection!).
        for (const id of scopedIdSet) {
          candidateIds.push(id);
        }
      } else {
        try {
          candidateIds.push(...this.#listPlanIdsFailClosed());
        } catch (err) {
          const errMsg = `plans directory read failed: ${err?.message || String(err)}`;
          summary.errors.push(errMsg);
          return {
            skipped: true,
            reason: 'plans_read_failed',
            mode,
            error: errMsg,
            summary,
          };
        }
      }

      for (const id of candidateIds) {
        let plan;
        try {
          plan = this.store.getPlan(id);
        } catch (err) {
          summary.errors.push(`${id} plan read: ${err?.message || String(err)}`);
          continue;
        }
        if (!plan || (cid !== null && !isPlanInDisplayConversation(plan, cid))) continue;

        let states;
        try {
          states = this.store.listWorkerStates(plan.id);
        } catch (err) {
          summary.errors.push(
            `${plan.id} worker states read: ${err?.message || String(err)}`,
          );
          continue;
        }

        const stateByName = new Map();
        for (const st of states) {
          if (st?.workerName) stateByName.set(st.workerName, st);
        }
        const rosterNames = (Array.isArray(plan.workers) ? plan.workers : [])
          .map((w) => String(w?.name || '').trim())
          .filter(Boolean);

        let planHasActiveOrPending = false;
        let planHasRemainingWorktree = false;
        let planHasUnreclaimedSession = false;
        let planHasReadError = false;
        let latestPlanFinishedMs = this.#computePlanLatestActivityMs(plan, states);

        // Protect launched plans whose roster includes uninitialized workers,
        // while allowing 0-worker crashed/abandoned launched plans to converge safely.
        if (plan.status === 'launched') {
          const zeroWorkerEval = this.#isAbandonedZeroWorkerLaunchedPlan(
            plan,
            rosterNames,
            states,
            planCutoffMs,
          );
          if (!zeroWorkerEval.abandoned) {
            if (rosterNames.length === 0 && states.length === 0) {
              planHasActiveOrPending = true;
            }
            for (const wName of rosterNames) {
              if (!stateByName.has(wName)) {
                planHasActiveOrPending = true;
                if (
                  this.runner &&
                  typeof this.runner.isWorkerActive === 'function' &&
                  this.runner.isWorkerActive(plan.id, wName)
                ) {
                  summary.skippedRunning++;
                }
              }
            }
          }
        }

        for (const st of states) {
          const workerName = String(st?.workerName || '').trim();
          if (!workerName) continue;

          try {
            withWorkerReclaimLock(
              plan.id,
              workerName,
              () => {
                const fresh = this.store.getWorkerState(plan.id, workerName);
                if (!fresh) {
                  return;
                }

                if (
                  fresh.status === 'running' ||
                  fresh.status === 'stopping' ||
                  this.isWorkerActive(plan.id, workerName, fresh)
                ) {
                  summary.skippedRunning++;
                  planHasActiveOrPending = true;
                  return;
                }

                if (!isWorkerFinished(fresh)) {
                  planHasActiveOrPending = true;
                  return;
                }

                const lockNowMs = this.nowFn();
                const lockNowIso = new Date(lockNowMs).toISOString();

                if (isDirtyOnlyMode) {
                  if (!fresh.worktreePath || fresh.worktreeReclaimedAt) {
                    return;
                  }
                  const wt = this.#inspectWorktreeCached(fresh.worktreePath, {
                    repoRoot: fresh.repoRoot,
                    branch: fresh.branch,
                    worktreesRoot: this.store.worktreesDir,
                  }, { bypassCache: true });
                  if (!wt.exists || !wt.dirty) {
                    return;
                  }
                  if (confirmedDirtyTargetSet) {
                    const targetKey = `${plan.id}\0${workerName}\0${path.resolve(fresh.worktreePath)}`;
                    if (!confirmedDirtyTargetSet.has(targetKey)) {
                      summary.skippedDirtyWorktrees++;
                      planHasRemainingWorktree = true;
                      return;
                    }
                  }
                  if (wt.state === 'unknown' && !forceDirtyWorktrees) {
                    summary.skippedDirtyWorktrees++;
                    planHasRemainingWorktree = true;
                    return;
                  }
                  if (skipDirty) {
                    summary.skippedDirtyWorktrees++;
                    planHasRemainingWorktree = true;
                    return;
                  }
                  const cleanRes = cleanupWorkerWorktree({
                    repoRoot: fresh.repoRoot,
                    worktreePath: fresh.worktreePath,
                    branch: fresh.branch,
                    worktreesRoot: this.store.worktreesDir,
                    force: true,
                  });
                  this.invalidateWorktreeCache(fresh.worktreePath);
                  if (fresh.repoRoot) reposToPrune.add(fresh.repoRoot);
                  if (cleanRes.worktreeRemoved) {
                    this.store.upsertWorkerState(plan.id, workerName, {
                      worktreePath: null,
                      worktreeCleaned: true,
                      worktreeReclaimedAt: lockNowIso,
                      reclaimError: null,
                    });
                    summary.reclaimedWorktrees++;
                  } else {
                    const errMsg =
                      cleanRes.errors.join('; ') || 'Failed to remove worktree';
                    this.store.upsertWorkerState(plan.id, workerName, {
                      reclaimError: errMsg,
                    });
                    summary.failedWorktrees++;
                    summary.errors.push(`${plan.id}/${workerName} worktree: ${errMsg}`);
                    planHasRemainingWorktree = true;
                  }
                  return;
                }

                // B8: Recompute worker TTL inside the lock using freshly re-read timestamps
                const freshWorkerCutoffMs = lockNowMs - ttlHours * 3600 * 1000;
                let fallbackPlanMs = 0;
                if (!fresh.finishedAt && !fresh.updatedAt) {
                  const freshPlanForWorker = this.store.getPlan(plan.id);
                  fallbackPlanMs =
                    Date.parse(
                      freshPlanForWorker?.updatedAt ||
                        freshPlanForWorker?.createdAt ||
                        plan.updatedAt ||
                        plan.createdAt ||
                        '',
                    ) || 0;
                }
                const finishedMs =
                  Date.parse(fresh.finishedAt || fresh.updatedAt || '') ||
                  fallbackPlanMs;
                if (finishedMs > latestPlanFinishedMs) {
                  latestPlanFinishedMs = finishedMs;
                }

                const expired =
                  forceAllFinished ||
                  (finishedMs > 0 && finishedMs <= freshWorkerCutoffMs);
                if (!expired) {
                  summary.skippedNotExpired++;
                  if (getUnreclaimedSessionIds(fresh).length > 0) {
                    planHasUnreclaimedSession = true;
                  }
                  if (fresh.worktreePath && !fresh.worktreeReclaimedAt) {
                    planHasRemainingWorktree = true;
                  }
                  return;
                }

                let currentState = fresh;
                const preservedFinishedAt = fresh.finishedAt || fresh.updatedAt || null;
                const preserveFinishedPatch =
                  !fresh.finishedAt && preservedFinishedAt
                    ? { finishedAt: preservedFinishedAt }
                    : {};

                // Step A: Reclaim registered Codex session UUIDs (strictly serial, under worker lock)
                if (
                  currentState.threadId &&
                  isValidUuid(currentState.threadId) &&
                  !currentState.sessionReclaimedAt
                ) {
                  const delRes = this.deleteSessionFn(currentState.threadId);
                  const attempts = Number(currentState.reclaimAttempts || 0) + 1;
                  if (delRes?.ok) {
                    const cleanThreadId = String(currentState.threadId).trim();
                    const remainingRetired = Array.isArray(currentState.retiredThreadIds)
                      ? currentState.retiredThreadIds.filter(
                          (id) => String(id || '').trim() !== cleanThreadId,
                        )
                      : null;
                    currentState = this.store.upsertWorkerState(plan.id, workerName, {
                      ...preserveFinishedPatch,
                      sessionReclaimedAt: lockNowIso,
                      ...(remainingRetired !== null
                        ? { retiredThreadIds: remainingRetired }
                        : {}),
                      reclaimError: null,
                      reclaimAttempts: attempts,
                    });
                    summary.reclaimedSessions++;
                    if (delRes.alreadyGone) summary.alreadyGoneSessions++;
                  } else {
                    const errMsg = delRes?.error || 'Failed to delete Codex session';
                    currentState = this.store.upsertWorkerState(plan.id, workerName, {
                      reclaimError: errMsg,
                      reclaimAttempts: attempts,
                    });
                    summary.failedSessions++;
                    summary.errors.push(`${plan.id}/${workerName} session: ${errMsg}`);
                    planHasUnreclaimedSession = true;
                  }
                }

                if (
                  Array.isArray(currentState.retiredThreadIds) &&
                  currentState.retiredThreadIds.length > 0
                ) {
                  const activeUnreclaimedId =
                    currentState.threadId && !currentState.sessionReclaimedAt
                      ? String(currentState.threadId).trim()
                      : '';
                  let remainingRetired = [...currentState.retiredThreadIds];
                  const processedRetired = new Set();
                  let retiredChanged = false;
                  let lastRetiredError = null;
                  let retiredAttempts = Number(currentState.reclaimAttempts || 0);

                  for (const rawId of [...remainingRetired]) {
                    const cleanId = String(rawId || '').trim();
                    if (!cleanId || !isValidUuid(cleanId)) {
                      continue;
                    }
                    if (cleanId === activeUnreclaimedId) {
                      continue;
                    }
                    if (processedRetired.has(cleanId)) {
                      continue;
                    }
                    processedRetired.add(cleanId);
                    const delRes = this.deleteSessionFn(cleanId);
                    retiredAttempts += 1;
                    if (delRes?.ok) {
                      remainingRetired = remainingRetired.filter(
                        (id) => String(id || '').trim() !== cleanId,
                      );
                      retiredChanged = true;
                      summary.reclaimedSessions++;
                      if (delRes.alreadyGone) summary.alreadyGoneSessions++;
                    } else {
                      const errMsg =
                        delRes?.error || `Failed to delete retired Codex session ${cleanId}`;
                      lastRetiredError = errMsg;
                      summary.failedSessions++;
                      summary.errors.push(
                        `${plan.id}/${workerName} retired session ${cleanId}: ${errMsg}`,
                      );
                      planHasUnreclaimedSession = true;
                    }
                  }

                  if (retiredChanged || lastRetiredError) {
                    currentState = this.store.upsertWorkerState(plan.id, workerName, {
                      retiredThreadIds: remainingRetired,
                      reclaimAttempts: retiredAttempts,
                      reclaimError: lastRetiredError
                        ? lastRetiredError
                        : planHasUnreclaimedSession
                          ? currentState.reclaimError || null
                          : null,
                    });
                  }
                }

                // Step B: Reclaim Worktree (protecting uncommitted changes, unmerged commits, & unknown states unless forceDirtyWorktrees)
                if (currentState.worktreePath && !currentState.worktreeReclaimedAt) {
                  const wt = this.#inspectWorktreeCached(currentState.worktreePath, {
                    repoRoot: currentState.repoRoot,
                    branch: currentState.branch,
                    worktreesRoot: this.store.worktreesDir,
                  }, { bypassCache: true });
                  const isConfirmedManagedDirty = wt.state === 'dirty';
                  const isUnknownState = wt.state === 'unknown';
                  const canForceDirty = Boolean(
                    forceDirtyWorktrees || (!skipDirty && isConfirmedManagedDirty),
                  );

                  if (!wt.exists) {
                    if (currentState.repoRoot) reposToPrune.add(currentState.repoRoot);
                    currentState = this.store.upsertWorkerState(plan.id, workerName, {
                      worktreePath: null,
                      worktreeCleaned: true,
                      worktreeReclaimedAt: lockNowIso,
                    });
                  } else if (isUnknownState && !forceDirtyWorktrees) {
                    summary.skippedDirtyWorktrees++;
                    planHasRemainingWorktree = true;
                  } else if (wt.dirty && !canForceDirty) {
                    summary.skippedDirtyWorktrees++;
                    planHasRemainingWorktree = true;
                  } else {
                    const cleanRes = cleanupWorkerWorktree({
                      repoRoot: currentState.repoRoot,
                      worktreePath: currentState.worktreePath,
                      branch: currentState.branch,
                      worktreesRoot: this.store.worktreesDir,
                      force: canForceDirty,
                    });
                    this.invalidateWorktreeCache(currentState.worktreePath);
                    if (currentState.repoRoot) reposToPrune.add(currentState.repoRoot);
                    if (cleanRes.worktreeRemoved) {
                      currentState = this.store.upsertWorkerState(plan.id, workerName, {
                        worktreePath: null,
                        worktreeCleaned: true,
                        worktreeReclaimedAt: lockNowIso,
                        reclaimError: null,
                      });
                      summary.reclaimedWorktrees++;
                    } else {
                      const errMsg =
                        cleanRes.errors.join('; ') || 'Failed to remove worktree';
                      currentState = this.store.upsertWorkerState(plan.id, workerName, {
                        reclaimError: errMsg,
                      });
                      summary.failedWorktrees++;
                      summary.errors.push(`${plan.id}/${workerName} worktree: ${errMsg}`);
                      planHasRemainingWorktree = true;
                    }
                  }
                }

                // Step B2: Freeze finished worker into low-memory archived snapshot (preserves history forever)
                const alreadyArchived = Boolean(currentState.archivedAt);
                const hasPendingSession = getUnreclaimedSessionIds(currentState).length > 0;
                if (!alreadyArchived && !hasPendingSession) {
                  currentState = this.store.upsertWorkerState(
                    plan.id,
                    workerName,
                    {
                      ...buildArchivedWorkerStatePatch(currentState, lockNowIso),
                      ...preserveFinishedPatch,
                    },
                  );
                  summary.archivedWorkers++;
                }
              },
            );
          } catch (err) {
            if (err && err.code === 'FILE_LOCK_TIMEOUT') {
              summary.skippedRunning++;
              planHasActiveOrPending = true;
              continue;
            }
            // B4: Fail closed on non-ENOENT I/O or corrupt worker JSON; do not delete plan
            planHasReadError = true;
            summary.errors.push(
              `${plan.id}/${workerName}: ${err?.message || String(err)}`,
            );
            continue;
          }
        }

        if (isDirtyOnlyMode || planHasReadError) {
          continue;
        }
        // v2.8.0 Non-destructive auto-archive NEVER deletes plans with real worker history;
        // only 0-worker abandoned ghost launches or expired empty drafts may converge.
        if (effectiveArchiveOnly && states.length > 0) {
          continue;
        }

        // Step C: Clean old fully-reclaimed plan & worker history files (and stale unlaunched empty drafts)
        const explicitlyTargeted = explicitTargetIds.has(plan.id);
        const isUnlaunchedEmptyDraft =
          UNLAUNCHED_DRAFT_STATUSES.has(plan.status) &&
          states.length === 0 &&
          !isExecutedMemoryPlan(plan, states);
        const isFreshActiveDraft = this.#isFreshActiveDraft(plan, nowMs);
        const planEligibleByStatus =
          plan.status === 'cancelled' ||
          plan.status === 'revision_requested' ||
          (plan.status === 'launched' && !planHasActiveOrPending) ||
          (isUnlaunchedEmptyDraft && (!isFreshActiveDraft || explicitlyTargeted));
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
          const lockNames = [
            ...new Set([
              ...rosterNames,
              ...states
                .map((s) => String(s?.workerName || '').trim())
                .filter(Boolean),
            ]),
          ].sort();
          const workerDirPath =
            lockNames.length > 0
              ? path.dirname(this.store.workerStatePath(plan.id, lockNames[0]))
              : null;
          const workerDirExistedBefore = Boolean(
            workerDirPath && fs.existsSync(workerDirPath),
          );
          let planDeleted = false;

          try {
            this.store.withPlanLock(
              plan.id,
              () => {
                this.#withSortedWorkerLocks(
                  plan.id,
                  lockNames,
                  () => {
                    const freshPlan = this.store.getPlan(plan.id);
                    if (!freshPlan || (cid !== null && !isPlanInDisplayConversation(freshPlan, cid))) return;
                    const freshStates = this.store.listWorkerStates(plan.id);
                    if (effectiveArchiveOnly && freshStates.length > 0) {
                      return;
                    }
                    const freshStateByName = new Map();
                    for (const ws of freshStates) {
                      if (ws?.workerName) {
                        freshStateByName.set(ws.workerName, ws);
                      }
                    }
                    const freshRosterNames = (
                      Array.isArray(freshPlan.workers) ? freshPlan.workers : []
                    )
                      .map((w) => String(w?.name || '').trim())
                      .filter(Boolean);
                    const lockedSet = new Set(lockNames);
                    for (const name of [
                      ...freshRosterNames,
                      ...freshStateByName.keys(),
                    ]) {
                      if (!lockedSet.has(name)) {
                        return;
                      }
                    }

                    // B8: Recompute TTL & draft grace strictly INSIDE the lock from fresh on-disk timestamps
                    const lockNowMs = this.nowFn();
                    const freshPlanCutoffMs =
                      lockNowMs - Math.max(ttlHours, 24) * 3600 * 1000;
                    const freshLatestFinishedMs =
                      this.#computePlanLatestActivityMs(freshPlan, freshStates);
                    const freshPlanExpired =
                      (mode === 'manual' && forceAllFinished) ||
                      (freshLatestFinishedMs > 0 &&
                        freshLatestFinishedMs <= freshPlanCutoffMs);
                    if (!freshPlanExpired) {
                      summary.skippedNotExpired++;
                      return;
                    }

                    const freshIsUnlaunchedEmptyDraft =
                      UNLAUNCHED_DRAFT_STATUSES.has(freshPlan.status) &&
                      freshStates.length === 0 &&
                      !isExecutedMemoryPlan(freshPlan, freshStates);
                    const freshIsFreshActiveDraft = this.#isFreshActiveDraft(
                      freshPlan,
                      lockNowMs,
                    );

                    if (freshPlan.status === 'launched') {
                      const freshZeroWorker =
                        this.#isAbandonedZeroWorkerLaunchedPlan(
                          freshPlan,
                          freshRosterNames,
                          freshStates,
                          freshPlanCutoffMs,
                        );
                      if (!freshZeroWorker.abandoned) {
                        if (
                          freshRosterNames.length === 0 &&
                          freshStates.length === 0
                        ) {
                          return;
                        }
                        for (const wName of freshRosterNames) {
                          if (!freshStateByName.has(wName)) {
                            return;
                          }
                        }
                      }
                    } else if (
                      freshPlan.status !== 'cancelled' &&
                      freshPlan.status !== 'revision_requested' &&
                      !(
                        freshIsUnlaunchedEmptyDraft &&
                        (!freshIsFreshActiveDraft || explicitlyTargeted)
                      )
                    ) {
                      return;
                    }

                    for (const ws of freshStates) {
                      if (
                        ws.status === 'running' ||
                        ws.status === 'stopping' ||
                        this.isWorkerActive(plan.id, ws.workerName, ws)
                      ) {
                        summary.skippedRunning++;
                        return;
                      }
                      if (!isWorkerFinished(ws)) {
                        return;
                      }
                      if (getUnreclaimedSessionIds(ws).length > 0) {
                        return;
                      }
                      if (ws.worktreePath && !ws.worktreeReclaimedAt) {
                        return;
                      }
                    }

                    const delRes = this.store.deletePlanAndWorkerFiles(plan.id);
                    if (delRes && delRes.removed === true && !delRes.error) {
                      summary.reclaimedPlans++;
                      planDeleted = true;
                    } else if (delRes && delRes.error) {
                      summary.errors.push(`${plan.id} plan: ${delRes.error}`);
                    }
                  },
                  WORKER_RECLAIM_LOCK_OPTIONS,
                );
              },
              WORKER_RECLAIM_LOCK_OPTIONS,
            );
          } catch (err) {
            if (err && err.code === 'FILE_LOCK_TIMEOUT') {
              summary.skippedRunning++;
            } else {
              // B4: Fail closed on non-ENOENT I/O or corrupt metadata inside lock
              summary.errors.push(`${plan.id} plan: ${err?.message || String(err)}`);
            }
          } finally {
            if (!planDeleted && workerDirPath && !workerDirExistedBefore) {
              try {
                fs.rmdirSync(workerDirPath);
              } catch {
                // ignore if non-empty or already removed
              }
            }
          }
        }
      }

      // Prune every touched git repo once at the end
      for (const repoRoot of reposToPrune) {
        pruneRepoWorktrees(repoRoot);
      }

      let persistedAt = nowIso;
      try {
        const persistedStatus = this.store.saveReclaimStatus({
          lastReclaimAt: nowIso,
          lastReclaimMode: mode,
          lastSummary: summary,
        });
        persistedAt = persistedStatus.lastReclaimAt;
      } catch (err) {
        summary.errors.push(
          `reclaim status save: ${err?.message || String(err)}`,
        );
      }

      return {
        skipped: false,
        mode,
        archiveOnly: effectiveArchiveOnly,
        reclaimedAt: persistedAt,
        summary,
      };
    } finally {
      this.invalidateWorktreeCache();
      this.isRunning = false;
    }
  }

  /**
   * Non-destructively freeze/archive a single inactive finished worker:
   * releases its Codex session & clean worktree while permanently preserving history.
   */
  archiveWorker({ planId, workerName, forceDirtyWorktrees = false } = {}) {
    const pid = String(planId || '').trim();
    const wName = String(workerName || '').trim();
    if (!pid || !wName) {
      const err = new Error('INVALID_ARCHIVE_TARGET: planId and workerName are required.');
      err.code = 'INVALID_ARCHIVE_TARGET';
      throw err;
    }
    const plan = this.store.getPlan(pid);
    if (!plan) {
      const err = new Error(`Plan "${pid}" not found.`);
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }

    let repoToPrune = null;
    const outcome = this.store.withWorkerLeaseLock(
      pid,
      wName,
      () => {
        const fresh = this.store.getWorkerState(pid, wName);
        if (!fresh) {
          const err = new Error(`Worker "${wName}" not found in plan "${pid}".`);
          err.code = 'WORKER_NOT_FOUND';
          throw err;
        }
        if (
          fresh.status === 'running' ||
          fresh.status === 'stopping' ||
          this.isWorkerActive(pid, wName, fresh)
        ) {
          const err = new Error(`WORKER_ACTIVE: Cannot archive running worker "${wName}".`);
          err.code = 'WORKER_ACTIVE';
          throw err;
        }
        if (!isWorkerFinished(fresh)) {
          const err = new Error(`WORKER_NOT_FINISHED: Worker "${wName}" is ${fresh.status} and cannot be archived yet.`);
          err.code = 'WORKER_NOT_FINISHED';
          throw err;
        }

        const nowIso = new Date(this.nowFn()).toISOString();
        let currentState = fresh;
        let releasedSession = false;
        let removedWorktree = false;
        let skippedDirtyWorktree = false;
        const errors = [];

        // 1. Release registered Codex session UUIDs
        const sessionIds = getUnreclaimedSessionIds(currentState);
        for (const sid of sessionIds) {
          const delRes = this.deleteSessionFn(sid);
          if (delRes?.ok) {
            releasedSession = true;
            const patch = {
              reclaimError: null,
              reclaimAttempts: Number(currentState.reclaimAttempts || 0) + 1,
            };
            if (String(currentState.threadId || '').trim() === sid) {
              patch.sessionReclaimedAt = nowIso;
            }
            if (Array.isArray(currentState.retiredThreadIds)) {
              patch.retiredThreadIds = currentState.retiredThreadIds.filter(
                (id) => String(id || '').trim() !== sid,
              );
            }
            currentState = this.store.upsertWorkerState(pid, wName, patch);
          } else {
            errors.push(delRes?.error || `Failed to release session ${sid}`);
          }
        }

        // 2. Clean merged/clean worktree (strictly protect dirty/unmerged worktrees)
        if (currentState.worktreePath && !currentState.worktreeReclaimedAt) {
          this.invalidateWorktreeCache(currentState.worktreePath);
          const wt = this.#inspectWorktreeCached(currentState.worktreePath, {
            repoRoot: currentState.repoRoot,
            branch: currentState.branch,
            worktreesRoot: this.store.worktreesDir,
          }, { bypassCache: true });
          if (!wt.exists) {
            repoToPrune = currentState.repoRoot || null;
            currentState = this.store.upsertWorkerState(pid, wName, {
              worktreePath: null,
              worktreeCleaned: true,
              worktreeReclaimedAt: nowIso,
            });
          } else if ((wt.dirty || wt.state === 'unknown') && !forceDirtyWorktrees) {
            skippedDirtyWorktree = true;
          } else {
            const cleanRes = cleanupWorkerWorktree({
              repoRoot: currentState.repoRoot,
              worktreePath: currentState.worktreePath,
              branch: currentState.branch,
              worktreesRoot: this.store.worktreesDir,
              force: Boolean(forceDirtyWorktrees),
            });
            this.invalidateWorktreeCache(currentState.worktreePath);
            repoToPrune = currentState.repoRoot || null;
            if (cleanRes.worktreeRemoved) {
              removedWorktree = true;
              currentState = this.store.upsertWorkerState(pid, wName, {
                worktreePath: null,
                worktreeCleaned: true,
                worktreeReclaimedAt: nowIso,
                reclaimError: null,
              });
            } else {
              errors.push(cleanRes.errors.join('; ') || 'Failed to remove worktree');
            }
          }
        }

        // 3. Freeze & compact ONLY after all registered Codex sessions have been released
        const remainingSessionIds = getUnreclaimedSessionIds(currentState);
        let archived = false;
        if (remainingSessionIds.length === 0) {
          const frozenPatch = buildArchivedWorkerStatePatch(currentState, nowIso);
          currentState = this.store.upsertWorkerState(pid, wName, frozenPatch);
          archived = true;
        } else if (errors.length > 0) {
          currentState = this.store.upsertWorkerState(pid, wName, {
            reclaimError: errors.join('; '),
          });
        }

        return {
          archived,
          planId: pid,
          workerName: wName,
          archivedAt: currentState.archivedAt || null,
          releasedSession,
          removedWorktree,
          skippedDirtyWorktree,
          errors,
          workerState: currentState,
        };
      },
      WORKER_RECLAIM_LOCK_OPTIONS,
    );

    if (repoToPrune) {
      pruneRepoWorktrees(repoToPrune);
    }
    return outcome;
  }
}
