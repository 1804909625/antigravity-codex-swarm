import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Codex } from '@openai/codex-sdk';
import { AUTO_EFFORT, findCodexModel, pickNearestEffort } from './models.mjs';
import { pickEffortForRole } from './router.mjs';

const MAX_RECENT_EVENTS = 50;
const MAX_TURN_TEXT_CHARS = 12000;
const DISK_FLUSH_THROTTLE_MS = 250;
const DEFAULT_WAIT_TIMEOUT_SEC = 45;
const MAX_WAIT_TIMEOUT_SEC = 45;

const moduleRequire = createRequire(import.meta.url);

function truncateTurnText(text, maxChars = MAX_TURN_TEXT_CHARS) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  return `${str.slice(0, maxChars)}\n...[truncated ${str.length - maxChars} chars]`;
}

/**
 * Resolve the platform-native Rust codex binary bundled with @openai/codex
 * (or CODEX_PATH_OVERRIDE if explicitly set to an executable), falling back to PATH.
 */
export function resolveNativeCodexBinary(env = process.env) {
  const override = resolveCodexPathOverride(env);
  if (override) return override;

  const targetByPlatform = {
    'win32:x64': ['x86_64-pc-windows-msvc', '@openai/codex-win32-x64'],
    'win32:arm64': ['aarch64-pc-windows-msvc', '@openai/codex-win32-arm64'],
    'darwin:x64': ['x86_64-apple-darwin', '@openai/codex-darwin-x64'],
    'darwin:arm64': ['aarch64-apple-darwin', '@openai/codex-darwin-arm64'],
    'linux:x64': ['x86_64-unknown-linux-musl', '@openai/codex-linux-x64'],
    'linux:arm64': ['aarch64-unknown-linux-musl', '@openai/codex-linux-arm64'],
  };
  const pair = targetByPlatform[`${process.platform}:${process.arch}`];
  if (pair) {
    const [triple, pkgName] = pair;
    const binName = process.platform === 'win32' ? 'codex.exe' : 'codex';
    try {
      const codexPkgJson = moduleRequire.resolve('@openai/codex/package.json');
      const codexReq = createRequire(codexPkgJson);
      const platPkgJson = codexReq.resolve(`${pkgName}/package.json`);
      const vendorRoot = path.join(path.dirname(platPkgJson), 'vendor', triple);
      for (const candidate of [
        path.join(vendorRoot, 'bin', binName),
        path.join(vendorRoot, 'codex', binName),
      ]) {
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // fall back to PATH
    }
  }
  return process.platform === 'win32' ? 'codex.exe' : 'codex';
}

function compactText(text, maxLen = 120) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

function emptyUsage() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
  };
}

function addUsage(base, delta) {
  const acc = { ...emptyUsage(), ...(base || {}) };
  if (!delta || typeof delta !== 'object') return acc;
  for (const k of Object.keys(acc)) {
    const val = Number(delta[k]);
    if (Number.isFinite(val)) acc[k] += val;
  }
  return acc;
}

/**
 * Only accept CODEX_PATH_OVERRIDE when explicitly set to an existing native executable
 * (never pass codex.js / .mjs / .cjs — let @openai/codex-sdk auto-resolve native codex.exe).
 */
export function resolveCodexPathOverride(env = process.env) {
  const raw = String(env?.CODEX_PATH_OVERRIDE || '').trim();
  if (!raw) return undefined;
  if (/\.(m|c)?js$/i.test(raw)) return undefined;
  try {
    if (fs.statSync(raw).isFile()) {
      return raw;
    }
  } catch {
    // ignore invalid path
  }
  return undefined;
}

function runGit(args, cwd, timeoutMs = 15000) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
}

export function detectGitRepoRoot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = runGit(['rev-parse', '--show-toplevel'], cwd, 5000);
  if (top.status !== 0 || !top.stdout?.trim()) return null;
  const repoRoot = path.resolve(top.stdout.trim());
  // Worktrees require at least one commit (valid HEAD)
  const head = runGit(['rev-parse', '--verify', 'HEAD'], repoRoot, 5000);
  if (head.status !== 0) return null;
  return repoRoot;
}

export function detectGitChangedFiles(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return [];
  const res = runGit(['status', '--porcelain'], cwd, 5000);
  if (res.status !== 0 || !res.stdout) return [];
  const files = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.length < 4) continue;
    let filePath = line.slice(3).trim();
    const arrow = filePath.indexOf(' -> ');
    if (arrow !== -1) filePath = filePath.slice(arrow + 4).trim();
    if (filePath) files.push(filePath);
  }
  return files.slice(0, 100);
}

function sanitizeSegment(raw, fallback = 'x') {
  const clean = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || fallback;
}

export function prepareWorkerWorkspace({ plan, worker, worktreesDir }) {
  const planCwd = plan.cwd && fs.existsSync(plan.cwd)
    ? path.resolve(plan.cwd)
    : process.cwd();

  const wsMode = worker.workspace || 'share';
  if (wsMode === 'inherit') {
    return {
      workingDirectory: planCwd,
      worktreePath: null,
      branch: null,
      repoRoot: null,
      note: 'Using shared workspace (inherit)',
    };
  }

  const repoRoot = detectGitRepoRoot(planCwd);
  if (!repoRoot) {
    return {
      workingDirectory: planCwd,
      worktreePath: null,
      branch: null,
      repoRoot: null,
      note: 'Target directory is not a Git repository with commits; running directly in cwd',
    };
  }

  const safePlan = sanitizeSegment(plan.id, 'plan');
  const planShort = sanitizeSegment(
    String(plan.id || '').replace(/^plan_/, '').slice(-10),
    'run',
  );
  const safeWorker = sanitizeSegment(worker.name, 'worker');
  const baseBranch = `codex-swarm/${planShort}-${safeWorker}`;
  const worktreePath = path.resolve(worktreesDir, safePlan, safeWorker);

  // If worktree already exists at this exact path, reuse it cleanly
  if (fs.existsSync(path.join(worktreePath, '.git'))) {
    const curBranch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath, 5000);
    const branch =
      curBranch.status === 0 && curBranch.stdout?.trim()
        ? curBranch.stdout.trim()
        : baseBranch;
    const workingDirectory = resolveSubdirInsideWorktree(repoRoot, planCwd, worktreePath);
    return {
      workingDirectory,
      worktreePath,
      branch,
      repoRoot,
      note: `Reusing existing git worktree (${branch})`,
    };
  }

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  runGit(['worktree', 'prune'], repoRoot, 5000);

  // Pick a unique branch name if baseBranch already exists
  let branch = baseBranch;
  const branchExists =
    runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot, 5000)
      .status === 0;
  if (branchExists) {
    branch = `${baseBranch}-${Date.now().toString(36).slice(-4)}`;
  }

  const addRes = runGit(
    ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'],
    repoRoot,
    20000,
  );
  if (addRes.status !== 0) {
    return {
      workingDirectory: planCwd,
      worktreePath: null,
      branch: null,
      repoRoot,
      note: `Git worktree creation failed (${compactText(addRes.stderr || addRes.stdout, 140)}); fell back to cwd`,
    };
  }

  const workingDirectory = resolveSubdirInsideWorktree(repoRoot, planCwd, worktreePath);
  return {
    workingDirectory,
    worktreePath,
    branch,
    repoRoot,
    note: `Created git worktree at ${worktreePath} (branch ${branch})`,
  };
}

function resolveSubdirInsideWorktree(repoRoot, planCwd, worktreePath) {
  const rel = path.relative(repoRoot, planCwd);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return worktreePath;
  }
  const nested = path.join(worktreePath, rel);
  return fs.existsSync(nested) ? nested : worktreePath;
}

export function cleanupWorkerWorktree({ repoRoot, worktreePath, branch }) {
  const result = {
    worktreeRemoved: false,
    branchDeleted: false,
    errors: [],
  };
  if (!worktreePath) return result;

  const resolvedWt = path.resolve(worktreePath);
  const gitRoot = repoRoot && fs.existsSync(repoRoot) ? repoRoot : null;

  if (gitRoot) {
    const rmRes = runGit(['worktree', 'remove', '--force', resolvedWt], gitRoot, 15000);
    if (rmRes.status === 0) {
      result.worktreeRemoved = true;
    } else if (fs.existsSync(resolvedWt)) {
      try {
        fs.rmSync(resolvedWt, { recursive: true, force: true });
        result.worktreeRemoved = true;
      } catch (err) {
        result.errors.push(`Failed to remove worktree directory: ${err.message}`);
      }
    } else {
      result.worktreeRemoved = true;
    }
    runGit(['worktree', 'prune'], gitRoot, 5000);

    if (branch && String(branch).startsWith('codex-swarm/')) {
      const delRes = runGit(['branch', '-D', branch], gitRoot, 5000);
      if (delRes.status === 0) {
        result.branchDeleted = true;
      }
    }
  } else if (fs.existsSync(resolvedWt)) {
    try {
      fs.rmSync(resolvedWt, { recursive: true, force: true });
      result.worktreeRemoved = true;
    } catch (err) {
      result.errors.push(`Failed to remove worktree directory: ${err.message}`);
    }
  }

  // Remove empty parent plan worktree folder if clean
  try {
    const parent = path.dirname(resolvedWt);
    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
      fs.rmdirSync(parent);
    }
  } catch {
    // ignore cleanup errors
  }

  return result;
}

export function buildInitialWorkerPrompt(plan, worker, workspaceInfo) {
  const lines = [
    `# Task for Worker: ${worker.name}`,
    `- Swarm: ${plan.swarmTitle}`,
    `- Goal: ${plan.goal}`,
    `- Role: ${worker.role || 'coder'}`,
    `- Sandbox: ${worker.sandbox || 'workspace-write'}`,
    workspaceInfo?.branch
      ? `- Isolated Git Worktree Branch: \`${workspaceInfo.branch}\` (${workspaceInfo.workingDirectory})`
      : `- Working Directory: ${workspaceInfo?.workingDirectory || plan.cwd || process.cwd()}`,
    worker.ownedPaths?.length
      ? `- Owned paths (stay strictly within scope): ${worker.ownedPaths.join(', ')}`
      : `- Scope: stay focused on your assigned task and avoid editing unrelated files.`,
    '',
    '## Instructions',
    worker.task || '',
    '',
    '## Output Requirements',
    'Provide a concise summary covering concrete changes made, files touched, verification commands/results, and any remaining risks or blockers.',
  ];
  return lines.filter((l) => l !== null && l !== undefined).join('\n');
}

export function summarizeSdkEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const type = String(ev.type || '');

  if (type === 'thread.started') {
    const tid = ev.thread_id || null;
    return {
      type,
      threadId: tid,
      activity: 'Thread started',
      text: `Thread started (${tid || 'unknown'})`,
      milestone: true,
    };
  }
  if (type === 'turn.started') {
    return {
      type,
      activity: 'Thinking...',
      text: 'Turn started',
      milestone: true,
    };
  }
  if (type === 'turn.completed') {
    const u = ev.usage || {};
    return {
      type,
      usage: u,
      activity: 'Turn completed',
      text: `Turn completed (in=${u.input_tokens ?? 0}, out=${u.output_tokens ?? 0})`,
      milestone: true,
    };
  }
  if (type === 'turn.failed') {
    const msg = ev.error?.message || 'Turn failed';
    return {
      type,
      error: msg,
      activity: `Failed: ${compactText(msg, 90)}`,
      text: `Turn failed: ${msg}`,
      milestone: true,
    };
  }
  if (type === 'error') {
    const msg = ev.message || 'Stream error';
    return {
      type,
      error: msg,
      activity: `Error: ${compactText(msg, 90)}`,
      text: `Error: ${msg}`,
      milestone: true,
    };
  }
  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = ev.item || {};
    const itemType = String(item.type || '');
    const isCompleted = type === 'item.completed';
    const isUpdated = type === 'item.updated';

    if (itemType === 'agent_message') {
      const textStr = String(item.text || '');
      return {
        type,
        itemType,
        agentMessage: textStr,
        activity: isCompleted ? 'Response ready' : 'Writing response...',
        text: isCompleted
          ? `Response (${textStr.length} chars): ${compactText(textStr, 100)}`
          : null,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'reasoning') {
      const snippet = compactText(item.text || '', 110);
      return {
        type,
        itemType,
        activity: snippet ? `Reasoning: ${snippet}` : 'Reasoning...',
        text: isCompleted && snippet ? `Reasoning: ${snippet}` : null,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'command_execution') {
      const cmd = compactText(item.command || '', 100);
      const exitSuffix =
        isCompleted && item.exit_code !== undefined ? ` (exit ${item.exit_code})` : '';
      return {
        type,
        itemType,
        activity: `${isCompleted ? 'Ran' : 'Running'}: ${cmd}${exitSuffix}`,
        text: isUpdated ? null : `Command ${isCompleted ? 'done' : 'started'}: ${cmd}${exitSuffix}`,
        milestone: isCompleted || type === 'item.started',
        throttled: isUpdated,
      };
    }
    if (itemType === 'file_change') {
      const files = Array.isArray(item.changes)
        ? item.changes.map((c) => c?.path).filter(Boolean)
        : [];
      return {
        type,
        itemType,
        files,
        activity: files.length ? `Edited: ${files.slice(0, 3).join(', ')}` : 'Editing files...',
        text: isCompleted ? `File change (${item.status || 'completed'}): ${files.join(', ') || 'updated'}` : null,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'mcp_tool_call') {
      const target = `${item.server || 'mcp'}.${item.tool || 'tool'}`;
      return {
        type,
        itemType,
        activity: `MCP: ${target} (${item.status || 'in_progress'})`,
        text: isUpdated ? null : `MCP ${target}: ${item.status || 'in_progress'}`,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'web_search') {
      const q = compactText(item.query || '', 90);
      return {
        type,
        itemType,
        activity: `Search: ${q}`,
        text: isCompleted ? `Web search: ${q}` : null,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'todo_list') {
      const items = Array.isArray(item.items) ? item.items : [];
      const done = items.filter((t) => t?.completed).length;
      return {
        type,
        itemType,
        activity: `Checklist: ${done}/${items.length} completed`,
        text: isCompleted ? `Checklist updated (${done}/${items.length})` : null,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'error') {
      const msg = String(item.message || 'Item error');
      return {
        type,
        itemType,
        activity: `Notice: ${compactText(msg, 90)}`,
        text: `Notice: ${msg}`,
        milestone: true,
      };
    }
  }
  return null;
}

export function formatWorkerSummary(st) {
  if (!st) return null;
  return {
    workerName: st.workerName,
    status: st.status,
    model: st.model,
    modelDisplayName: st.modelDisplayName || st.model,
    reasoningEffort: st.reasoningEffort,
    serviceTier: st.serviceTier || 'default',
    sandbox: st.sandbox || 'workspace-write',
    workspace: st.workspace || 'share',
    threadId: st.threadId || null,
    workingDirectory: st.workingDirectory || '',
    worktreePath: st.worktreePath || null,
    branch: st.branch || null,
    currentActivity: st.currentActivity || '',
    lastMessage: st.lastMessage || '',
    changedFiles: Array.isArray(st.changedFiles) ? st.changedFiles : [],
    usage: st.usage || null,
    totalUsage: st.totalUsage || null,
    turnsCount: Array.isArray(st.turns) ? st.turns.length : 0,
    lastDurationMs: st.lastDurationMs ?? null,
    finishedAt: st.finishedAt || null,
    sessionReclaimedAt: st.sessionReclaimedAt || null,
    worktreeReclaimedAt: st.worktreeReclaimedAt || null,
    reclaimError: st.reclaimError || null,
    reclaimAttempts: st.reclaimAttempts || 0,
    error: st.error || null,
    updatedAt: st.updatedAt || null,
  };
}

export class CodexSwarmRunner {
  /**
   * @param {object} opts
   * @param {import('./store.mjs').CodexSwarmStore} opts.store
   * @param {() => object} [opts.getCatalog]
   * @param {(codexOptions: object) => Codex} [opts.createCodexClient]
   */
  constructor({ store, getCatalog = null, createCodexClient = null }) {
    this.store = store;
    this.getCatalog = getCatalog;
    this.createCodexClient =
      createCodexClient || ((codexOptions) => new Codex(codexOptions));
    this.events = new EventEmitter();
    this.events.setMaxListeners(100);
    /** @type {Map<string, { planId: string, workerName: string, controller: AbortController, promise: Promise<any>, startedAt: number }>} */
    this.activeRuns = new Map();
  }

  runKey(planId, workerName) {
    return `${planId}:${workerName}`;
  }

  isWorkerActive(planId, workerName) {
    return this.activeRuns.has(this.runKey(planId, workerName));
  }

  getActiveWorkerNames(planId) {
    const names = [];
    for (const entry of this.activeRuns.values()) {
      if (entry.planId === planId) names.push(entry.workerName);
    }
    return names;
  }

  hasActiveWorkers(planId) {
    return this.getActiveWorkerNames(planId).length > 0;
  }

  ensureConcreteEffort(worker) {
    const catalog = this.getCatalog ? this.getCatalog() : null;
    let effort = String(worker.reasoningEffort || '').trim().toLowerCase();
    if (!effort || effort === AUTO_EFFORT) {
      const entry = catalog?.ok ? findCodexModel(catalog, worker.model) : null;
      effort = entry
        ? pickEffortForRole(entry, {
            role: worker.role,
            complexity: worker.complexity,
          })
        : 'high';
    } else if (catalog?.ok) {
      const entry = findCodexModel(catalog, worker.model);
      if (
        entry &&
        entry.supportedEfforts.length &&
        !entry.supportedEfforts.includes(effort)
      ) {
        effort = pickNearestEffort(entry, effort);
      }
    }
    return effort;
  }

  buildCodexClient(serviceTier) {
    const codexOptions = {};
    const pathOverride = resolveCodexPathOverride(process.env);
    if (pathOverride) {
      codexOptions.codexPathOverride = pathOverride;
    }
    if (serviceTier && serviceTier !== 'default') {
      codexOptions.config = { service_tier: serviceTier };
    }
    return this.createCodexClient(codexOptions);
  }

  /**
   * Validate plan is approved and immediately launch all workers concurrently
   * in the background. Returns in <1s without waiting for model turns.
   */
  startPlan(planId) {
    const plan = this.store.assertPlanApproved(planId);
    let planModified = false;

    for (const w of plan.workers || []) {
      const concreteEffort = this.ensureConcreteEffort(w);
      if (w.reasoningEffort !== concreteEffort) {
        w.reasoningEffort = concreteEffort;
        planModified = true;
      }
    }
    if (planModified) {
      this.store.savePlan(plan);
    }

    const launchedPlan = this.store.markPlanLaunched(plan.id);
    const workerSummaries = [];

    for (const w of launchedPlan.workers || []) {
      const key = this.runKey(launchedPlan.id, w.name);
      if (this.activeRuns.has(key)) {
        workerSummaries.push(
          formatWorkerSummary(this.store.getWorkerState(launchedPlan.id, w.name)),
        );
        continue;
      }

      const workspaceInfo = prepareWorkerWorkspace({
        plan: launchedPlan,
        worker: w,
        worktreesDir: this.store.worktreesDir,
      });

      const prompt = buildInitialWorkerPrompt(launchedPlan, w, workspaceInfo);
      const initialEvents = [
        {
          ts: new Date().toISOString(),
          type: 'workspace',
          text: workspaceInfo.note,
        },
      ];

      const initialState = this.store.upsertWorkerState(launchedPlan.id, w.name, {
        status: 'running',
        model: w.model,
        modelDisplayName: w.modelDisplayName || w.model,
        reasoningEffort: w.reasoningEffort,
        serviceTier: w.serviceTier || 'default',
        sandbox: w.sandbox || 'workspace-write',
        workspace: w.workspace || 'share',
        workingDirectory: workspaceInfo.workingDirectory,
        worktreePath: workspaceInfo.worktreePath,
        branch: workspaceInfo.branch,
        repoRoot: workspaceInfo.repoRoot,
        currentActivity: 'Starting Codex thread...',
        finishedAt: null,
        error: null,
        recentEvents: initialEvents,
      });

      this.#launchTurn({
        plan: launchedPlan,
        worker: w,
        prompt,
        resumeThreadId: null,
        workingDirectory: workspaceInfo.workingDirectory,
      });

      workerSummaries.push(formatWorkerSummary(initialState));
    }

    return {
      plan: launchedPlan,
      workers: workerSummaries,
    };
  }

  /**
   * Send a follow-up message to an existing Codex worker by resuming its persisted threadId.
   * Starts asynchronously in the background and returns immediately.
   */
  sendWorkerMessage(planId, workerName, message) {
    const plan = this.store.getPlan(planId);
    if (!plan) {
      const err = new Error(`Plan "${planId}" not found.`);
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }
    const worker = (plan.workers || []).find((w) => w.name === workerName);
    if (!worker) {
      const err = new Error(`Worker "${workerName}" not found in plan "${planId}".`);
      err.code = 'WORKER_NOT_FOUND';
      throw err;
    }
    const existing = this.store.getWorkerState(planId, workerName);
    if (!existing || !existing.threadId) {
      const err = new Error(
        `Worker "${workerName}" has no persisted threadId yet; run codex_swarm_run first.`,
      );
      err.code = 'NO_THREAD_ID';
      throw err;
    }
    if (existing.sessionReclaimedAt) {
      const err = new Error(
        `SESSION_RECLAIMED: Worker "${workerName}" session (${existing.threadId}) was already reclaimed at ${existing.sessionReclaimedAt} and cannot be resumed.`,
      );
      err.code = 'SESSION_RECLAIMED';
      throw err;
    }
    if (this.isWorkerActive(planId, workerName)) {
      const err = new Error(
        `Worker "${workerName}" is currently running. Wait via codex_swarm_wait or stop it first.`,
      );
      err.code = 'WORKER_BUSY';
      throw err;
    }

    const workingDirectory =
      existing.workingDirectory && fs.existsSync(existing.workingDirectory)
        ? existing.workingDirectory
        : plan.cwd && fs.existsSync(plan.cwd)
          ? path.resolve(plan.cwd)
          : process.cwd();

    const concreteEffort = this.ensureConcreteEffort({
      ...worker,
      reasoningEffort: existing.reasoningEffort || worker.reasoningEffort,
    });

    const recentEvents = Array.isArray(existing.recentEvents)
      ? existing.recentEvents.slice(-(MAX_RECENT_EVENTS - 1))
      : [];
    recentEvents.push({
      ts: new Date().toISOString(),
      type: 'followup',
      text: `Follow-up sent: ${compactText(message, 100)}`,
    });

    const updatedState = this.store.upsertWorkerState(planId, workerName, {
      status: 'running',
      currentActivity: 'Resuming thread...',
      finishedAt: null,
      error: null,
      recentEvents,
    });

    this.#launchTurn({
      plan,
      worker: { ...worker, reasoningEffort: concreteEffort },
      prompt: String(message || ''),
      resumeThreadId: existing.threadId,
      workingDirectory,
    });

    return formatWorkerSummary(updatedState);
  }

  #launchTurn({ plan, worker, prompt, resumeThreadId, workingDirectory }) {
    const key = this.runKey(plan.id, worker.name);
    const controller = new AbortController();
    const startedAt = Date.now();

    const promise = (async () => {
      const existing = this.store.getWorkerState(plan.id, worker.name) || {};
      let threadId = resumeThreadId || existing.threadId || null;
      let lastMessage = existing.lastMessage || '';
      let turnUsage = null;
      let totalUsage = existing.totalUsage || emptyUsage();
      let turnError = null;
      let currentActivity = resumeThreadId ? 'Resuming thread...' : 'Starting Codex thread...';
      const changedFilesSet = new Set(
        Array.isArray(existing.changedFiles) ? existing.changedFiles : [],
      );
      const recentEvents = Array.isArray(existing.recentEvents)
        ? [...existing.recentEvents]
        : [];
      let lastFlushAt = 0;

      const pushEvent = (type, text) => {
        if (!text) return;
        recentEvents.push({ ts: new Date().toISOString(), type, text });
        if (recentEvents.length > MAX_RECENT_EVENTS) {
          recentEvents.splice(0, recentEvents.length - MAX_RECENT_EVENTS);
        }
      };

      const flushProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastFlushAt < DISK_FLUSH_THROTTLE_MS) return;
        lastFlushAt = now;
        this.store.upsertWorkerState(plan.id, worker.name, {
          status: 'running',
          threadId,
          currentActivity,
          lastMessage,
          changedFiles: [...changedFilesSet],
          usage: turnUsage,
          totalUsage,
          recentEvents,
        });
      };

      try {
        const codex = this.buildCodexClient(worker.serviceTier || 'default');
        const threadOptions = {
          model: worker.model,
          modelReasoningEffort: worker.reasoningEffort,
          sandboxMode:
            worker.sandbox === 'read-only' ? 'read-only' : 'workspace-write',
          workingDirectory,
          skipGitRepoCheck: true,
          approvalPolicy: 'never',
        };

        const thread = resumeThreadId
          ? codex.resumeThread(resumeThreadId, threadOptions)
          : codex.startThread(threadOptions);

        const streamed = await thread.runStreamed(prompt, {
          signal: controller.signal,
        });

        // Race iterator.next() with abort signal so stop returns promptly and triggers SDK cleanup
        const iterator = streamed.events[Symbol.asyncIterator]();
        const abortPromise = new Promise((_, reject) => {
          if (controller.signal.aborted) {
            reject(controller.signal.reason || new Error('Aborted'));
            return;
          }
          controller.signal.addEventListener(
            'abort',
            () => reject(controller.signal.reason || new Error('Aborted')),
            { once: true },
          );
        });
        abortPromise.catch(() => {});

        try {
          while (true) {
            const nextPromise = iterator.next();
            nextPromise.catch(() => {});
            const step = await Promise.race([nextPromise, abortPromise]);
            if (step.done) break;
            const ev = step.value;
            const summary = summarizeSdkEvent(ev);
            if (!summary) continue;

            if (summary.threadId) threadId = summary.threadId;
            if (summary.activity) currentActivity = summary.activity;
            if (summary.agentMessage !== undefined && summary.agentMessage) {
              lastMessage = summary.agentMessage;
            }
            if (Array.isArray(summary.files)) {
              for (const f of summary.files) changedFilesSet.add(f);
            }
            if (summary.usage) {
              turnUsage = summary.usage;
              totalUsage = addUsage(totalUsage, summary.usage);
            }
            if (summary.error) {
              turnError = summary.error;
            }
            if (summary.text) {
              pushEvent(summary.type, summary.text);
            }
            flushProgress(Boolean(summary.milestone));
          }
        } catch (iterErr) {
          if (controller.signal.aborted) {
            try {
              await iterator.return?.();
            } catch {
              // ignore cleanup error
            }
          }
          throw iterErr;
        }

        // Capture threadId from thread instance if available
        if (!threadId && thread.id) {
          threadId = thread.id;
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          turnError = err?.message || String(err);
          pushEvent('error', `Execution error: ${turnError}`);
        }
      }

      const durationMs = Date.now() - startedAt;
      if (worker.sandbox !== 'read-only') {
        for (const f of detectGitChangedFiles(workingDirectory)) {
          changedFilesSet.add(f);
        }
      }

      const aborted = controller.signal.aborted;
      const finalStatus = aborted
        ? 'cancelled'
        : turnError
          ? 'failed'
          : 'completed';
      const finalActivity = aborted
        ? 'Stopped by user'
        : turnError
          ? `Failed: ${compactText(turnError, 90)}`
          : 'Completed';

      if (aborted) {
        pushEvent('cancelled', 'Worker stopped by user');
      }

      const completedAt = new Date().toISOString();
      const latest = this.store.getWorkerState(plan.id, worker.name) || {};
      const turns = Array.isArray(latest.turns) ? [...latest.turns] : [];
      turns.push({
        turnIndex: turns.length + 1,
        ts: new Date(startedAt).toISOString(),
        resumed: Boolean(resumeThreadId),
        prompt: truncateTurnText(prompt, MAX_TURN_TEXT_CHARS),
        response: truncateTurnText(lastMessage, MAX_TURN_TEXT_CHARS),
        promptPreview: compactText(prompt, 120),
        durationMs,
        ok: finalStatus === 'completed',
        status: finalStatus,
        usage: turnUsage,
        lastMessagePreview: compactText(lastMessage, 200),
        error: aborted ? null : turnError,
        completedAt,
      });

      const finalState = this.store.upsertWorkerState(plan.id, worker.name, {
        status: finalStatus,
        threadId,
        currentActivity: finalActivity,
        lastMessage,
        changedFiles: [...changedFilesSet],
        usage: turnUsage,
        totalUsage,
        turns,
        lastDurationMs: durationMs,
        finishedAt: completedAt,
        recentEvents,
        error: aborted ? null : turnError,
      });

      this.activeRuns.delete(key);
      this.events.emit('worker:settled', {
        planId: plan.id,
        workerName: worker.name,
        status: finalStatus,
        state: finalState,
      });
      return finalState;
    })();

    this.activeRuns.set(key, {
      planId: plan.id,
      workerName: worker.name,
      controller,
      promise,
      startedAt,
    });
  }

  /**
   * Event-driven wait (ZERO polling/sleep): returns immediately when ANY currently-running
   * worker in planId finishes/fails/cancels, when no workers are running, or on timeoutSec (max 45s).
   */
  async waitForPlan(planId, { timeoutSec = DEFAULT_WAIT_TIMEOUT_SEC } = {}) {
    const plan = this.store.getPlan(planId);
    if (!plan) {
      const err = new Error(`Plan "${planId}" not found.`);
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }

    const clampedSec = Math.min(
      MAX_WAIT_TIMEOUT_SEC,
      Math.max(1, Number(timeoutSec) || DEFAULT_WAIT_TIMEOUT_SEC),
    );

    const buildSnapshot = ({ timedOut, triggeredBy, triggeredStatus }) => {
      const activeWorkers = this.getActiveWorkerNames(planId);
      const states = this.store.listWorkerStates(planId);
      const ordered = (plan.workers || []).map((w) => {
        const st = states.find((x) => x.workerName === w.name);
        return st
          ? formatWorkerSummary(st)
          : {
              workerName: w.name,
              status: 'pending',
              model: w.model,
              modelDisplayName: w.modelDisplayName || w.model,
              reasoningEffort: w.reasoningEffort,
              threadId: null,
              lastMessage: '',
              changedFiles: [],
              worktreePath: null,
              branch: null,
              usage: null,
              error: null,
            };
      });
      return {
        planId: plan.id,
        swarmTitle: plan.swarmTitle,
        settled: activeWorkers.length === 0,
        timedOut,
        triggeredBy,
        triggeredStatus,
        activeWorkers,
        workers: ordered,
      };
    };

    if (!this.hasActiveWorkers(planId)) {
      return buildSnapshot({
        timedOut: false,
        triggeredBy: null,
        triggeredStatus: null,
      });
    }

    return new Promise((resolve) => {
      let finished = false;
      let timer = null;

      const onSettled = (ev) => {
        if (finished || ev.planId !== planId) return;
        finished = true;
        if (timer) clearTimeout(timer);
        this.events.off('worker:settled', onSettled);
        resolve(
          buildSnapshot({
            timedOut: false,
            triggeredBy: ev.workerName,
            triggeredStatus: ev.status,
          }),
        );
      };

      this.events.on('worker:settled', onSettled);
      timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        this.events.off('worker:settled', onSettled);
        resolve(
          buildSnapshot({
            timedOut: true,
            triggeredBy: null,
            triggeredStatus: null,
          }),
        );
      }, clampedSec * 1000);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    });
  }

  /**
   * Immediately abort a single worker (or all workers in planId if workerName is omitted).
   * Optionally cleans up git worktree(s) once process termination completes.
   */
  async stopWorkers(planId, { workerName = null, cleanupWorktree = false } = {}) {
    const plan = this.store.getPlan(planId);
    if (!plan) {
      const err = new Error(`Plan "${planId}" not found.`);
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }

    const targets = workerName
      ? (plan.workers || []).filter((w) => w.name === workerName)
      : plan.workers || [];

    if (workerName && targets.length === 0) {
      const err = new Error(`Worker "${workerName}" not found in plan "${planId}".`);
      err.code = 'WORKER_NOT_FOUND';
      throw err;
    }

    const results = [];
    await Promise.all(
      targets.map(async (w) => {
        const key = this.runKey(plan.id, w.name);
        const active = this.activeRuns.get(key);
        let wasRunning = false;

        if (active) {
          wasRunning = true;
          active.controller.abort(new Error('Stopped by user'));
          await Promise.race([
            active.promise.catch(() => {}),
            new Promise((r) => setTimeout(r, 4000)),
          ]);
        }

        let st = this.store.getWorkerState(plan.id, w.name);
        if (st && (st.status === 'running' || st.status === 'pending')) {
          st = this.store.upsertWorkerState(plan.id, w.name, {
            status: 'cancelled',
            currentActivity: 'Stopped by user',
            finishedAt: st.finishedAt || new Date().toISOString(),
            error: null,
          });
        }

        let cleanupResult = null;
        if (cleanupWorktree && st?.worktreePath) {
          cleanupResult = cleanupWorkerWorktree({
            repoRoot: st.repoRoot,
            worktreePath: st.worktreePath,
            branch: st.branch,
          });
          if (cleanupResult.worktreeRemoved) {
            st = this.store.upsertWorkerState(plan.id, w.name, {
              worktreePath: null,
              worktreeCleaned: true,
              worktreeReclaimedAt: new Date().toISOString(),
            });
          }
        }

        results.push({
          workerName: w.name,
          wasRunning,
          status: st?.status || 'cancelled',
          cleanup: cleanupResult,
        });
      }),
    );

    return {
      planId: plan.id,
      stopped: results,
      activeWorkers: this.getActiveWorkerNames(plan.id),
    };
  }

  /**
   * Abort all active workers on MCP server exit so no orphan codex.exe remains.
   */
  async shutdownAll() {
    const entries = [...this.activeRuns.values()];
    for (const entry of entries) {
      try {
        entry.controller.abort(new Error('Server shutting down'));
      } catch {
        // ignore
      }
    }
    await Promise.race([
      Promise.allSettled(entries.map((e) => e.promise)),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
  }
}
