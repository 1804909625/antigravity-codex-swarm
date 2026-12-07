import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Codex } from '@openai/codex-sdk';
import { AUTO_EFFORT, findCodexModel, pickNearestEffort } from './models.mjs';
import { pickEffortForRole } from './router.mjs';
import {
  DEFAULT_LEASE_MS,
  generateInstanceId,
  isProcessAlive,
  isWorkerLeaseAlive,
  isWorkerWorkingDirResumable,
} from './store.mjs';

export const MAX_RECENT_EVENTS = 200;
export const MAX_TURN_EVENTS = 200;
export const MAX_TURN_TEXT_CHARS = 40_000;
export const MAX_AGENT_MESSAGE_EVENT_CHARS = 12_000;
export const MAX_REASONING_EVENT_CHARS = 12_000;
export const MAX_COMMAND_CHARS = 2_000;
export const MAX_COMMAND_OUTPUT_CHARS = 8_000;
const MAX_COMMAND_OUTPUT_HEAD_CHARS = 2_000;
const MAX_COMMAND_OUTPUT_TAIL_CHARS = 5_800;
const MAX_COMMAND_OUTPUT_TAIL_LINE_CHARS = 240;
const MAX_FILE_CHANGES_PER_EVENT = 100;
const MAX_TODO_ITEMS_PER_EVENT = 100;
const MAX_TODO_ITEM_TEXT_CHARS = 240;
export const MAX_TURN_EVENTS_PAYLOAD_BYTES = 180 * 1024;
const DISK_FLUSH_THROTTLE_MS = 350;
const DEFAULT_WAIT_TIMEOUT_SEC = 45;
const MAX_WAIT_TIMEOUT_SEC = 45;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_STOP_TIMEOUT_MS = 4_000;
const DEFAULT_STOP_POLL_INTERVAL_MS = 400;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const moduleRequire = createRequire(import.meta.url);

function truncateTurnText(text, maxChars = MAX_TURN_TEXT_CHARS) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  return `${str.slice(0, maxChars)}\n...[truncated ${str.length - maxChars} chars]`;
}

function truncateMiddleOutput(rawOutput, maxChars = MAX_COMMAND_OUTPUT_CHARS) {
  const str = String(rawOutput ?? '');
  const outputBytes = Buffer.byteLength(str, 'utf8');
  if (str.length <= maxChars) {
    return { output: str, outputBytes, outputTruncated: false };
  }
  const headLen = Math.min(
    MAX_COMMAND_OUTPUT_HEAD_CHARS,
    Math.floor(maxChars * 0.25),
  );
  const tailLen = Math.min(
    MAX_COMMAND_OUTPUT_TAIL_CHARS,
    Math.max(0, maxChars - headLen - 64),
  );
  const head = str.slice(0, headLen);
  const tail = tailLen > 0 ? str.slice(str.length - tailLen) : '';
  const dropped = str.slice(headLen, Math.max(headLen, str.length - tailLen));
  const droppedBytes = Buffer.byteLength(dropped, 'utf8');
  return {
    output: `${head}\n... [truncated ${droppedBytes} bytes] ...\n${tail}`,
    outputBytes,
    outputTruncated: true,
  };
}

function extractOutputTail(rawOutput, maxChars = MAX_COMMAND_OUTPUT_TAIL_LINE_CHARS) {
  const str = String(rawOutput ?? '');
  if (!str) return '';
  let end = str.length;
  while (end > 0) {
    let start = end - 1;
    while (start >= 0 && str[start] !== '\n' && str[start] !== '\r') {
      start--;
    }
    const line = str.slice(start + 1, end).trim();
    if (line) {
      return line.length <= maxChars
        ? line
        : `${line.slice(0, Math.max(0, maxChars - 1))}…`;
    }
    end = start;
  }
  return '';
}

function eventPayloadBytes(ev) {
  if (!ev || typeof ev !== 'object') return 0;
  let bytes = 0;
  if (typeof ev.output === 'string' && ev.output.length > 0) {
    bytes += Buffer.byteLength(ev.output, 'utf8');
  }
  if (typeof ev.fullText === 'string' && ev.fullText.length > 0) {
    bytes += Buffer.byteLength(ev.fullText, 'utf8');
  }
  return bytes;
}

/**
 * Enforce a ~180 KB byte budget across persisted `output` / `fullText` payloads
 * in an event list, trimming the oldest large `output` payloads first while
 * keeping all event metadata intact so JSON stays fast and bounded.
 */
export function trimEventsToByteBudget(
  events,
  maxBytes = MAX_TURN_EVENTS_PAYLOAD_BYTES,
) {
  if (!Array.isArray(events) || events.length === 0) return [];
  let totalBytes = 0;
  for (const ev of events) {
    totalBytes += eventPayloadBytes(ev);
  }
  if (totalBytes <= maxBytes) return events;

  const copy = events.map((ev) => (ev && typeof ev === 'object' ? { ...ev } : ev));

  // Pass 1: trim oldest large `output` payloads first while keeping metadata intact
  for (let i = 0; i < copy.length && totalBytes > maxBytes; i++) {
    const ev = copy[i];
    if (!ev || typeof ev.output !== 'string' || ev.output.length <= 256) continue;
    const before = Buffer.byteLength(ev.output, 'utf8');
    const origBytes = Number.isFinite(Number(ev.outputBytes))
      ? Number(ev.outputBytes)
      : before;
    const trimmed = `... [output trimmed to stay within turn history budget (${origBytes} bytes original)]`;
    const after = Buffer.byteLength(trimmed, 'utf8');
    if (after < before) {
      ev.output = trimmed;
      ev.outputTruncated = true;
      totalBytes -= before - after;
    }
  }

  // Pass 2: if still above budget, trim oldest large `fullText` payloads
  for (let i = 0; i < copy.length && totalBytes > maxBytes; i++) {
    const ev = copy[i];
    if (!ev || typeof ev.fullText !== 'string' || ev.fullText.length <= 512) continue;
    const before = Buffer.byteLength(ev.fullText, 'utf8');
    const trimmed = `${ev.fullText.slice(0, 400)}\n...[trimmed to stay within turn history budget]`;
    const after = Buffer.byteLength(trimmed, 'utf8');
    if (after < before) {
      ev.fullText = trimmed;
      totalBytes -= before - after;
    }
  }

  return copy;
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

export function inspectGitRepoRoot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return {
      repoRoot: null,
      reason: 'directory_missing',
      detail: `Directory "${cwd || ''}" does not exist.`,
    };
  }
  const top = runGit(['rev-parse', '--show-toplevel'], cwd, 5000);
  if (top.error || top.status !== 0 || !top.stdout?.trim()) {
    const rawDetail = compactText(
      top.stderr || top.stdout || top.error?.message || 'not a git repository',
      260,
    );
    return {
      repoRoot: null,
      reason: /dubious ownership|safe\.directory/i.test(rawDetail)
        ? 'dubious_ownership'
        : 'rev_parse_failed',
      detail: rawDetail,
    };
  }
  const repoRoot = path.resolve(top.stdout.trim());
  // Worktrees require at least one commit (valid HEAD)
  const head = runGit(['rev-parse', '--verify', 'HEAD'], repoRoot, 5000);
  if (head.error || head.status !== 0) {
    const rawDetail = compactText(
      head.stderr || head.stdout || head.error?.message || 'repository has no valid HEAD commit',
      260,
    );
    return {
      repoRoot: null,
      reason: 'no_head_commit',
      detail: `Repository "${repoRoot}" has no valid HEAD commit (${rawDetail})`,
    };
  }
  return {
    repoRoot,
    reason: null,
    detail: null,
  };
}

export function detectGitRepoRoot(cwd) {
  return inspectGitRepoRoot(cwd).repoRoot;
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

function normalizeForPathCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function tryRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isSamePath(a, b) {
  if (!a || !b) return false;
  if (normalizeForPathCompare(a) === normalizeForPathCompare(b)) return true;
  return normalizeForPathCompare(tryRealpath(a)) === normalizeForPathCompare(tryRealpath(b));
}

export function isPathInsideDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const checkRel = (base, candidate) => {
    const normBase = normalizeForPathCompare(base);
    const normCandidate = normalizeForPathCompare(candidate);
    if (normBase === normCandidate) return false;
    const rel = path.relative(normBase, normCandidate);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
      return false;
    }
    return true;
  };

  if (!checkRel(rootDir, targetPath)) return false;
  // Also resolve symlinks/junctions when paths exist so symlinks cannot escape rootDir
  const realRoot = tryRealpath(rootDir);
  const realTarget = tryRealpath(targetPath);
  return checkRel(realRoot, realTarget);
}

/**
 * Tri-state conservative worktree state inspection:
 * - 'missing' (`exists: false, dirty: false`)
 * - 'clean'   (`exists: true, dirty: false`)
 * - 'dirty'   (`exists: true, dirty: true`)
 * - 'unknown' (`exists: true, dirty: true` — conservatively protected so it is NEVER auto-removed as clean)
 */
export function inspectWorktreeState(
  worktreePath,
  { repoRoot = null, branch = null, worktreesRoot = null } = {},
) {
  if (!worktreePath) {
    return { exists: false, dirty: false, state: 'missing' };
  }
  try {
    fs.lstatSync(worktreePath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { exists: false, dirty: false, state: 'missing' };
    }
    return { exists: true, dirty: true, state: 'unknown', reason: 'stat_error' };
  }

  if (worktreesRoot && !isPathInsideDir(worktreePath, worktreesRoot)) {
    return {
      exists: true,
      dirty: true,
      state: 'unknown',
      reason: 'outside_managed_root',
    };
  }

  if (repoRoot && isSamePath(worktreePath, repoRoot)) {
    return {
      exists: true,
      dirty: true,
      state: 'unknown',
      reason: 'is_repo_root',
    };
  }

  const res = spawnSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    shell: false,
  });
  if (res.error || res.status !== 0) {
    return { exists: true, dirty: true, state: 'unknown', reason: 'git_error' };
  }
  if (res.stdout && res.stdout.trim().length > 0) {
    return { exists: true, dirty: true, state: 'dirty', reason: 'uncommitted' };
  }

  if (!repoRoot) {
    return { exists: true, dirty: true, state: 'unknown', reason: 'missing_repo' };
  }
  try {
    if (!fs.existsSync(repoRoot)) {
      return { exists: true, dirty: true, state: 'unknown', reason: 'missing_repo' };
    }
    if (!branch) {
      return { exists: true, dirty: true, state: 'unknown', reason: 'missing_branch' };
    }

    const ref = spawnSync('git', ['-C', worktreePath, 'symbolic-ref', '--quiet', 'HEAD'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      shell: false,
    });
    if (ref.error || ref.status !== 0 || String(ref.stdout || '').trim() !== `refs/heads/${branch}`) {
      return { exists: true, dirty: true, state: 'unknown', reason: 'checkout_changed' };
    }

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
    const revOut = String(revRes.stdout || '').trim();
    if (revRes.error || revRes.status !== 0 || !/^\d+$/.test(revOut)) {
      return { exists: true, dirty: true, state: 'unknown', reason: 'rev_list_error' };
    }
    const aheadCount = Number(revOut);
    if (aheadCount > 0) {
      return {
        exists: true,
        dirty: true,
        state: 'dirty',
        reason: 'unmerged_commits',
        aheadCount,
      };
    }
  } catch {
    return { exists: true, dirty: true, state: 'unknown', reason: 'rev_list_error' };
  }

  return {
    exists: true,
    dirty: false,
    state: 'clean',
  };
}

export function sanitizeWorktreeSegment(raw, fallback = 'x') {
  const input = String(raw ?? '').trim();
  if (!input) return fallback;
  const lowered = input.toLowerCase();
  let clean = lowered
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!clean) clean = fallback;

  const isReserved = WINDOWS_RESERVED_NAME_RE.test(clean);
  const needsDisambiguation =
    clean !== input || clean.includes('--') || isReserved;

  if (isReserved) {
    clean = `w-${clean}`;
  }
  if (needsDisambiguation) {
    const hash = crypto
      .createHash('sha256')
      .update(input)
      .digest('hex')
      .slice(0, 8);
    const readable =
      clean.replace(/-+/g, '-').slice(0, 40).replace(/-+$/, '') || fallback;
    return `${readable}-${hash}`;
  }
  return clean;
}

export function prepareWorkerWorkspace({ plan, worker, worktreesDir }) {
  const rawPlanCwd =
    plan?.cwd !== undefined && plan?.cwd !== null ? String(plan.cwd).trim() : '';
  let planCwd;
  if (rawPlanCwd) {
    planCwd = path.resolve(rawPlanCwd);
    if (!fs.existsSync(planCwd)) {
      const err = new Error(
        `WORKING_DIRECTORY_MISSING: Explicit working directory "${planCwd}" does not exist on disk. Refusing to fall back to process.cwd().`,
      );
      err.code = 'WORKING_DIRECTORY_MISSING';
      err.missingPath = planCwd;
      throw err;
    }
  } else {
    planCwd = process.cwd();
  }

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

  const gitCheck = inspectGitRepoRoot(planCwd);
  const repoRoot = gitCheck.repoRoot;
  if (!repoRoot) {
    const gitDetail = gitCheck.detail ? ` Git error: ${gitCheck.detail}.` : '';
    const err = new Error(
      `WORKTREE_CREATION_FAILED: Worker "${worker.name}" requested isolated workspace (${wsMode}) in "${planCwd}", but Git worktree preparation failed.${gitDetail} Refusing to fall back to main cwd (set workspace: "inherit" to run directly in cwd).`,
    );
    err.code = 'WORKTREE_CREATION_FAILED';
    err.gitReason = gitCheck.reason;
    err.gitDetail = gitCheck.detail;
    throw err;
  }

  const safePlan = sanitizeWorktreeSegment(plan.id, 'plan');
  const planShort = sanitizeWorktreeSegment(
    String(plan.id || '').replace(/^plan_/, '').slice(-10),
    'run',
  );
  const safeWorker = sanitizeWorktreeSegment(worker.name, 'worker');
  const baseBranch = `codex-swarm/${planShort}-${safeWorker}`;
  const worktreePath = path.resolve(worktreesDir, safePlan, safeWorker);

  // If worktree already exists at this exact path, reuse it cleanly after verifying git health
  if (fs.existsSync(path.join(worktreePath, '.git'))) {
    const curBranch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath, 5000);
    if (curBranch.error || curBranch.status !== 0) {
      const detail = compactText(
        curBranch.stderr || curBranch.stdout || curBranch.error?.message || 'git rev-parse failed',
        220,
      );
      const err = new Error(
        `WORKTREE_CREATION_FAILED: Existing worktree at "${worktreePath}" for worker "${worker.name}" is corrupted or unreadable (${detail}).`,
      );
      err.code = 'WORKTREE_CREATION_FAILED';
      err.gitDetail = detail;
      throw err;
    }
    const branch = curBranch.stdout?.trim() || baseBranch;
    const workingDirectory = resolveSubdirInsideWorktree(planCwd, worktreePath);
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
    branch = `${baseBranch}-${Date.now().toString(36).slice(-4)}-${crypto.randomBytes(2).toString('hex')}`;
  }

  const addRes = runGit(
    ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'],
    repoRoot,
    20000,
  );
  if (addRes.error || addRes.status !== 0) {
    const detail = compactText(
      addRes.stderr || addRes.stdout || addRes.error?.message || 'git worktree add failed',
      180,
    );
    const err = new Error(
      `WORKTREE_CREATION_FAILED: Failed to create isolated git worktree (${wsMode}) for worker "${worker.name}": ${detail}. Refusing to fall back to main repository.`,
    );
    err.code = 'WORKTREE_CREATION_FAILED';
    throw err;
  }

  const workingDirectory = resolveSubdirInsideWorktree(planCwd, worktreePath);
  return {
    workingDirectory,
    worktreePath,
    branch,
    repoRoot,
    note: `Created git worktree at ${worktreePath} (branch ${branch})`,
  };
}

function resolveSubdirInsideWorktree(planCwd, worktreePath) {
  const prefix = runGit(['rev-parse', '--show-prefix'], planCwd, 5000);
  if (prefix.error || prefix.status !== 0) return worktreePath;
  const rel = String(prefix.stdout || '')
    .replace(/[\r\n]+$/, '')
    .replace(/\/+$/, '');
  if (
    !rel ||
    rel.split('/').includes('..') ||
    rel.split('\\').includes('..') ||
    path.isAbsolute(rel)
  ) {
    return worktreePath;
  }
  const nested = path.join(worktreePath, rel);
  return fs.existsSync(nested) ? nested : worktreePath;
}

function isRegisteredWorktree(gitRoot, targetPath) {
  const listRes = runGit(['worktree', 'list', '--porcelain'], gitRoot, 5000);
  if (listRes.error || listRes.status !== 0) {
    // Conservative: assume still registered if git cannot list worktrees
    return true;
  }
  for (const line of String(listRes.stdout || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      const wt = line.slice('worktree '.length).trim();
      if (wt && isSamePath(wt, targetPath)) {
        return true;
      }
    }
  }
  return false;
}

function tryRemoveSafeOrphanStub(targetPath, worktreesRoot) {
  if (!worktreesRoot || !isPathInsideDir(targetPath, worktreesRoot)) {
    return false;
  }
  if (fs.existsSync(path.join(targetPath, '.git'))) {
    return false;
  }
  try {
    const st = fs.lstatSync(targetPath);
    if (!st.isDirectory()) return false;
    if (fs.readdirSync(targetPath).length !== 0) return false;
    fs.rmdirSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function cleanupWorkerWorktree({
  repoRoot,
  worktreePath,
  branch,
  worktreesRoot = null,
  force = false,
}) {
  const result = {
    worktreeRemoved: false,
    branchDeleted: false,
    errors: [],
  };
  if (!worktreePath) return result;

  const resolvedWt = path.resolve(worktreePath);
  if (worktreesRoot && !isPathInsideDir(resolvedWt, worktreesRoot)) {
    result.errors.push(
      `Refusing to remove worktree path outside managed worktrees root: ${resolvedWt}`,
    );
    return result;
  }

  const gitRoot = repoRoot && fs.existsSync(repoRoot) ? path.resolve(repoRoot) : null;
  if (gitRoot && isSamePath(resolvedWt, gitRoot)) {
    result.errors.push('Refusing to remove main git repository root');
    return result;
  }

  if (gitRoot) {
    if (!fs.existsSync(resolvedWt)) {
      result.worktreeRemoved = true;
    } else {
      const rmArgs = force
        ? ['worktree', 'remove', '--force', resolvedWt]
        : ['worktree', 'remove', resolvedWt];
      const rmRes = runGit(rmArgs, gitRoot, 15000);
      if (!rmRes.error && rmRes.status === 0) {
        result.worktreeRemoved = true;
      } else if (!fs.existsSync(resolvedWt)) {
        result.worktreeRemoved = true;
      } else if (
        !isRegisteredWorktree(gitRoot, resolvedWt) &&
        tryRemoveSafeOrphanStub(resolvedWt, worktreesRoot)
      ) {
        result.worktreeRemoved = true;
      } else {
        const reason = compactText(
          rmRes.stderr || rmRes.stdout || rmRes.error?.message || 'git worktree remove refused',
          220,
        );
        result.errors.push(`git worktree remove refused: ${reason}`);
      }
    }
    runGit(['worktree', 'prune'], gitRoot, 5000);

    if (result.worktreeRemoved && branch && String(branch).startsWith('codex-swarm/')) {
      const delRes = runGit(['branch', force ? '-D' : '-d', branch], gitRoot, 5000);
      if (!delRes.error && delRes.status === 0) {
        result.branchDeleted = true;
      }
    }
  } else if (!fs.existsSync(resolvedWt)) {
    result.worktreeRemoved = true;
  } else if (tryRemoveSafeOrphanStub(resolvedWt, worktreesRoot)) {
    result.worktreeRemoved = true;
  } else {
    result.errors.push(
      'Cannot safely remove worktree: git repository root is missing or unreachable',
    );
  }

  // Remove empty parent plan worktree folder only when safe
  if (result.worktreeRemoved) {
    try {
      const parent = path.dirname(resolvedWt);
      const safeParent = !worktreesRoot || isPathInsideDir(parent, worktreesRoot);
      if (safeParent && fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
        fs.rmdirSync(parent);
      }
    } catch {
      // ignore cleanup errors
    }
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

const POWERSHELL_VALUE_FLAGS = new Set([
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-w',
  '-inputformat',
  '-if',
  '-outputformat',
  '-of',
  '-workingdirectory',
  '-wd',
  '-configurationname',
  '-settingsfile',
  '-version',
  '-v',
  '-custompipename',
]);

const POWERSHELL_STOP_FLAGS = new Set([
  '-file',
  '-f',
  '-encodedcommand',
  '-e',
  '-ec',
]);

const POSIX_LONG_VALUE_FLAGS = new Set([
  '--rcfile',
  '--init-file',
]);

const ERROR_TEXT_PREFIX_RE = /^(?:Error|Turn failed|Execution error)\s*:\s*/i;

/**
 * Normalize an error message body by stripping leading `Error:`, `Turn failed:`,
 * or `Execution error:` prefixes and collapsing whitespace.
 */
export function normalizeErrorText(rawText) {
  let s = String(rawText ?? '').trim();
  if (!s) return '';
  let prev;
  do {
    prev = s;
    s = s.replace(ERROR_TEXT_PREFIX_RE, '').trim();
  } while (s !== prev);
  return s.replace(/\s+/g, ' ').trim();
}

function isErrorEventEntry(type, text) {
  return (
    type === 'error' ||
    type === 'turn.failed' ||
    ERROR_TEXT_PREFIX_RE.test(String(text || '').trim())
  );
}

function isBackslashEscaped(str, idx) {
  let count = 0;
  for (let i = idx - 1; i >= 0 && str[i] === '\\'; i--) {
    count++;
  }
  return count % 2 === 1;
}

function isBacktickEscaped(str, idx) {
  let count = 0;
  for (let i = idx - 1; i >= 0 && str[i] === '`'; i--) {
    count++;
  }
  return count % 2 === 1;
}

function readNextShellToken(str, startIdx) {
  let i = startIdx;
  while (i < str.length && /\s/.test(str[i])) i++;
  if (i >= str.length) return null;

  const ch = str[i];
  if (ch === '"' || ch === "'") {
    const q = ch;
    let j = i + 1;
    while (j < str.length) {
      if (str[j] === q) {
        if (q === '"' && isBackslashEscaped(str, j)) {
          j++;
          continue;
        }
        return { token: str.slice(i, j + 1), end: j + 1 };
      }
      j++;
    }
    return { token: str.slice(i), end: str.length };
  }

  let j = i;
  while (j < str.length && !/\s/.test(str[j])) j++;
  return { token: str.slice(i, j), end: j };
}

function inspectBalancedOuterQuotes(str, shell) {
  if (str.length < 2) return null;
  const q = str[0];
  if (q !== '"' && q !== "'") return null;
  if (str[str.length - 1] !== q) return null;

  if (q === '"') {
    if (isBackslashEscaped(str, str.length - 1)) return null;
    if (shell === 'powershell' && isBacktickEscaped(str, str.length - 1)) return null;
    let usedDoubledDoubleQuote = false;
    for (let i = 1; i < str.length - 1; i++) {
      if (str[i] !== '"') continue;
      if (isBackslashEscaped(str, i)) continue;
      if (shell === 'powershell' && isBacktickEscaped(str, i)) continue;
      if (shell === 'powershell' && str[i + 1] === '"' && i + 1 < str.length - 1) {
        usedDoubledDoubleQuote = true;
        i++;
        continue;
      }
      return null;
    }
    return { quote: q, usedDoubledDoubleQuote };
  }

  // q === "'"
  for (let i = 1; i < str.length - 1; i++) {
    if (str[i] !== "'") continue;
    if (shell === 'powershell' && str[i + 1] === "'" && i + 1 < str.length - 1) {
      i++;
      continue;
    }
    if (shell === 'posix' && str.slice(i, i + 4) === "'\\''" && i + 3 < str.length - 1) {
      i += 3;
      continue;
    }
    if (shell === 'posix' && str.slice(i, i + 5) === "'\"'\"'" && i + 4 < str.length - 1) {
      i += 4;
      continue;
    }
    if (isBackslashEscaped(str, i)) continue;
    return null;
  }
  return { quote: q, usedDoubledDoubleQuote: false };
}

function unwrapPosixQuotedPayload(str) {
  if (!str || str.length < 2) return null;
  if (str[0] !== "'" && str[0] !== '"' && !str.startsWith("\\'")) return null;
  let i = 0;
  let out = '';
  let quotedSegments = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "'") {
      const end = str.indexOf("'", i + 1);
      if (end === -1) return null;
      out += str.slice(i + 1, end);
      i = end + 1;
      quotedSegments++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < str.length) {
        if (
          str[j] === '\\' &&
          j + 1 < str.length &&
          (str[j + 1] === '"' ||
            str[j + 1] === '\\' ||
            str[j + 1] === '$' ||
            str[j + 1] === '`')
        ) {
          out += str[j + 1];
          j += 2;
          continue;
        }
        if (str[j] === '"') {
          i = j + 1;
          quotedSegments++;
          closed = true;
          break;
        }
        out += str[j];
        j++;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === '\\' && i + 1 < str.length) {
      out += str[i + 1];
      i += 2;
      continue;
    }
    // Unquoted whitespace or shell operator means multiple shell words, not a single quoted payload
    return null;
  }
  return quotedSegments > 0 ? out : null;
}

function hasUnescapedQuoteAfterStart(str, q, shell) {
  for (let i = 1; i < str.length; i++) {
    if (str[i] !== q) continue;
    if (q === '"') {
      if (isBackslashEscaped(str, i)) continue;
      if (shell === 'powershell' && isBacktickEscaped(str, i)) continue;
      return true;
    }
    if (shell === 'powershell' && str[i + 1] === "'") {
      i++;
      continue;
    }
    if (shell === 'posix' && str.slice(i, i + 4) === "'\\''") {
      i += 3;
      continue;
    }
    if (shell === 'posix' && str.slice(i, i + 5) === "'\"'\"'") {
      i += 4;
      continue;
    }
    if (isBackslashEscaped(str, i)) continue;
    return true;
  }
  return false;
}

function countUnescapedDoubleQuotes(str) {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '"' && !isBackslashEscaped(str, i)) count++;
  }
  return count;
}

function unescapePayloadQuotes(inner, q, shell, usedDoubledDoubleQuote = false) {
  if (q === '"') {
    let out = inner.replace(/\\"/g, '"');
    if (shell === 'powershell') {
      out = out.replace(/`"/g, '"');
      if (usedDoubledDoubleQuote && !inner.includes('\\"')) {
        out = out.replace(/""/g, '"');
      }
    }
    return out;
  }
  if (q === "'") {
    let out = inner;
    if (shell === 'powershell') {
      out = out.replace(/''/g, "'");
    } else if (shell === 'posix') {
      out = out.replace(/'\\''/g, "'").replace(/'"'"'/g, "'");
      return out;
    }
    return out.replace(/\\'/g, "'");
  }
  return inner;
}

function matchShellWrapperPrefix(str) {
  // 1. Windows PowerShell / pwsh
  const psExeRe =
    /^(?:"(?:[^"]*?[\\/])?(?:powershell|pwsh)(?:\.exe)?"|'(?:[^']*?[\\/])?(?:powershell|pwsh)(?:\.exe)?'|(?:[^\s"']*[\\/])?(?:powershell|pwsh)(?:\.exe)?)(?=\s)/i;
  const psMatch = str.match(psExeRe);
  if (psMatch) {
    let pos = psMatch[0].length;
    while (pos < str.length) {
      const next = readNextShellToken(str, pos);
      if (!next) return null;
      const tok = next.token;
      pos = next.end;
      if (!tok.startsWith('-')) return null;
      const lower = tok.toLowerCase();
      if (lower === '-command' || lower === '-c' || lower === '-commandwithargs' || lower === '-cwa') {
        const payload = str.slice(pos).trim();
        return payload ? { shell: 'powershell', payload } : null;
      }
      if (POWERSHELL_STOP_FLAGS.has(lower)) return null;
      if (lower.includes(':')) {
        const colonIdx = lower.indexOf(':');
        const flagName = lower.slice(0, colonIdx);
        if (flagName === '-command' || flagName === '-c') {
          const payload = (tok.slice(colonIdx + 1) + str.slice(pos)).trim();
          return payload ? { shell: 'powershell', payload } : null;
        }
        if (POWERSHELL_STOP_FLAGS.has(flagName)) return null;
        continue;
      }
      if (POWERSHELL_VALUE_FLAGS.has(lower)) {
        const val = readNextShellToken(str, pos);
        if (!val) return null;
        pos = val.end;
        continue;
      }
      if (!/^-[a-z][a-z0-9-]*$/i.test(lower)) return null;
    }
    return null;
  }

  // 2. Windows cmd / cmd.exe
  const cmdExeRe =
    /^(?:"(?:[^"]*?[\\/])?cmd(?:\.exe)?"|'(?:[^']*?[\\/])?cmd(?:\.exe)?'|(?:[^\s"']*[\\/])?cmd(?:\.exe)?)(?=\s)/i;
  const cmdMatch = str.match(cmdExeRe);
  if (cmdMatch) {
    let pos = cmdMatch[0].length;
    while (pos < str.length) {
      const next = readNextShellToken(str, pos);
      if (!next) return null;
      const tok = next.token;
      pos = next.end;
      if (!tok.startsWith('/')) return null;
      const lower = tok.toLowerCase();
      if (lower === '/c' || lower === '/k') {
        const payload = str.slice(pos).trim();
        return payload ? { shell: 'cmd', payload } : null;
      }
      if (!/^\/(?:[a-z]|e:(?:on|off)|f:(?:on|off)|v:(?:on|off)|t:[0-9a-f]{1,2})$/i.test(lower)) {
        return null;
      }
    }
    return null;
  }

  // 3. POSIX shells (bash, sh, zsh, fish, dash, ksh) with optional leading env
  const posixExeRe =
    /^(?:(?:(?:"(?:[^"]*?[\\/])?env"|'(?:[^']*?[\\/])?env'|(?:[^\s"']*[\\/])?env)\s+(?:-[a-zA-Z]+\s+)*))?(?:"(?:[^"]*?[\\/])?(?:bash|zsh|sh|fish|dash|ksh)(?:\.exe)?"|'(?:[^']*?[\\/])?(?:bash|zsh|sh|fish|dash|ksh)(?:\.exe)?'|(?:[^\s"']*[\\/])?(?:bash|zsh|sh|fish|dash|ksh)(?:\.exe)?)(?=\s)/i;
  const posixMatch = str.match(posixExeRe);
  if (posixMatch) {
    let pos = posixMatch[0].length;
    while (pos < str.length) {
      const next = readNextShellToken(str, pos);
      if (!next) return null;
      const tok = next.token;
      pos = next.end;
      if (tok === '--') return null;
      if (tok.startsWith('--')) {
        if (tok === '--command') {
          const payload = str.slice(pos).trim();
          return payload ? { shell: 'posix', payload } : null;
        }
        if (POSIX_LONG_VALUE_FLAGS.has(tok)) {
          const val = readNextShellToken(str, pos);
          if (!val) return null;
          pos = val.end;
        }
        continue;
      }
      if (!/^-[a-zA-Z]+$/.test(tok)) return null;
      const letters = tok.slice(1);
      if (letters.endsWith('o')) {
        const val = readNextShellToken(str, pos);
        if (!val) return null;
        pos = val.end;
        if (letters.includes('c')) {
          const payload = str.slice(pos).trim();
          return payload ? { shell: 'posix', payload } : null;
        }
        continue;
      }
      if (letters.includes('c')) {
        const payload = str.slice(pos).trim();
        return payload ? { shell: 'posix', payload } : null;
      }
    }
    return null;
  }

  return null;
}

/**
 * Strip noisy OS shell wrappers (Windows PowerShell/pwsh, cmd, POSIX shells)
 * and unwrap a single balanced outer quote pair (unescaping inner quotes cleanly)
 * BEFORE any truncation is applied.
 */
export function stripShellWrapper(raw) {
  let cmd = String(raw || '').trim();
  if (!cmd) return '';

  for (let pass = 0; pass < 3; pass++) {
    const matched = matchShellWrapperPrefix(cmd);
    if (!matched) break;
    let payload = matched.payload;
    const { shell } = matched;

    const posixUnwrapped =
      shell === 'posix' ? unwrapPosixQuotedPayload(payload) : null;
    if (posixUnwrapped !== null) {
      const inner = posixUnwrapped.trim();
      if (inner) payload = inner;
    } else {
      const outer = inspectBalancedOuterQuotes(payload, shell);
      if (outer) {
        const inner = unescapePayloadQuotes(
          payload.slice(1, -1),
          outer.quote,
          shell,
          outer.usedDoubledDoubleQuote,
        ).trim();
        if (inner) payload = inner;
      } else if (
        shell === 'cmd' &&
        payload.length >= 4 &&
        payload.startsWith('""') &&
        payload.endsWith('"')
      ) {
        const inner = payload.slice(1, -1).trim();
        if (inner && countUnescapedDoubleQuotes(inner) % 2 === 0) {
          payload = inner;
        }
      } else if (
        (payload.startsWith('"') || payload.startsWith("'")) &&
        !hasUnescapedQuoteAfterStart(payload, payload[0], shell)
      ) {
        const q = payload[0];
        const inner = unescapePayloadQuotes(payload.slice(1), q, shell).trim();
        if (inner) payload = inner;
      }
    }

    if (!payload || payload === cmd) break;
    cmd = payload;
  }

  return cmd.trim();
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
    const msg = ev.error?.message || ev.message || 'Turn failed';
    return {
      type,
      error: msg,
      activity: `Failed: ${compactText(msg, 90)}`,
      text: `Turn failed: ${msg}`,
      milestone: true,
    };
  }
  if (type === 'error') {
    const msg = ev.message || ev.error?.message || 'Stream error';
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
    const rawId = item.id !== undefined && item.id !== null ? String(item.id).trim() : '';
    const itemId = rawId || undefined;
    const isCompleted = type === 'item.completed';
    const isUpdated = type === 'item.updated';

    if (itemType === 'agent_message') {
      const textStr = String(item.text || '');
      const hasText = textStr.trim().length > 0;
      const boundedFullText =
        isCompleted && hasText
          ? truncateTurnText(textStr, MAX_AGENT_MESSAGE_EVENT_CHARS)
          : undefined;
      const previewLine =
        isCompleted && hasText
          ? `Response (${textStr.length} chars): ${compactText(textStr, 100)}`
          : null;
      return {
        type: isCompleted ? 'agent_message' : type,
        itemType,
        ...(itemId ? { itemId } : {}),
        agentMessage: textStr,
        activity: isCompleted ? 'Response ready' : 'Writing response...',
        text: previewLine,
        ...(isCompleted && hasText
          ? {
              fullText: boundedFullText,
              messageChars: textStr.length,
              completed: true,
            }
          : {}),
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'reasoning') {
      const rawText = String(item.text || '');
      const snippet = compactText(rawText, 110);
      const fullText = snippet
        ? truncateTurnText(rawText, MAX_REASONING_EVENT_CHARS)
        : '';
      const emitEvent =
        Boolean(snippet) &&
        (isCompleted || (Boolean(itemId) && (isUpdated || type === 'item.started')));
      return {
        type,
        itemType,
        ...(itemId ? { itemId } : {}),
        activity: snippet ? `Reasoning: ${snippet}` : 'Reasoning...',
        text: emitEvent ? `Reasoning: ${snippet}` : null,
        ...(emitEvent ? { fullText, completed: isCompleted } : {}),
        upsertOnly: !isCompleted && isUpdated,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'command_execution') {
      const unwrapped = stripShellWrapper(item.command || '');
      const rawExitCode =
        item.exit_code !== undefined ? item.exit_code : item.exitCode;
      const hasExitCode =
        rawExitCode !== undefined &&
        rawExitCode !== null &&
        Number.isFinite(Number(rawExitCode));
      const exitCode = hasExitCode ? Number(rawExitCode) : undefined;
      const status =
        item.status ||
        (isCompleted
          ? exitCode !== undefined && exitCode !== 0
            ? 'failed'
            : 'completed'
          : 'in_progress');
      const exitSuffix =
        isCompleted && exitCode !== undefined ? ` (exit ${exitCode})` : '';
      const activityPrefix = `${isCompleted ? 'Ran' : 'Running'}: `;
      const textPrefix = `Command ${isCompleted ? 'done' : 'started'}: `;
      const activityBudget = Math.min(
        144,
        Math.max(24, 160 - activityPrefix.length - exitSuffix.length),
      );
      const eventBudget = Math.min(
        235,
        Math.max(24, 260 - textPrefix.length - exitSuffix.length),
      );
      const activityCmd = compactText(unwrapped, activityBudget);
      const fullCommand = unwrapped.replace(/\s+/g, ' ').trim();
      const tailLen = Math.min(60, Math.floor((eventBudget - 1) / 2));
      const eventCmd =
        fullCommand.length <= eventBudget
          ? fullCommand
          : `${fullCommand.slice(0, eventBudget - tailLen - 1)}…${fullCommand.slice(-tailLen)}`;
      const boundedCommand =
        unwrapped.length <= MAX_COMMAND_CHARS
          ? unwrapped
          : `${unwrapped.slice(0, MAX_COMMAND_CHARS)}…`;
      const hasOutputField =
        item.aggregated_output !== undefined || item.output !== undefined;
      const rawOutput = String(item.aggregated_output ?? item.output ?? '');
      const { output, outputBytes, outputTruncated } = truncateMiddleOutput(
        rawOutput,
        MAX_COMMAND_OUTPUT_CHARS,
      );
      const outputTail = extractOutputTail(
        rawOutput,
        MAX_COMMAND_OUTPUT_TAIL_LINE_CHARS,
      );
      const emitEvent = !isUpdated || Boolean(itemId);
      return {
        type,
        itemType,
        ...(itemId ? { itemId } : {}),
        activity: `${activityPrefix}${activityCmd}${exitSuffix}`,
        text: emitEvent ? `${textPrefix}${eventCmd}${exitSuffix}` : null,
        command: boundedCommand,
        output,
        outputTail,
        outputBytes,
        outputTruncated,
        hasOutputField,
        ...(exitCode !== undefined ? { exitCode } : {}),
        status,
        completed: isCompleted,
        upsertOnly: isUpdated,
        milestone: isCompleted || type === 'item.started',
        throttled: isUpdated,
      };
    }
    if (itemType === 'file_change') {
      const rawChanges = Array.isArray(item.changes) ? item.changes : [];
      const changes = rawChanges
        .filter((c) => c && c.path)
        .slice(0, MAX_FILE_CHANGES_PER_EVENT)
        .map((c) => ({
          path: String(c.path),
          kind: String(c.kind || 'update'),
        }));
      const files = changes.map((c) => c.path);
      const status = String(
        item.status || (isCompleted ? 'completed' : 'in_progress'),
      );
      return {
        type,
        itemType,
        ...(itemId ? { itemId } : {}),
        files,
        changes,
        status,
        activity: files.length ? `Edited: ${files.slice(0, 3).join(', ')}` : 'Editing files...',
        text: isCompleted ? `File change (${status}): ${files.join(', ') || 'updated'}` : null,
        completed: isCompleted,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'mcp_tool_call') {
      const server = String(item.server || 'mcp');
      const tool = String(item.tool || 'tool');
      const status = String(
        item.status || (isCompleted ? 'completed' : 'in_progress'),
      );
      const errorMsg = item.error
        ? String(
            typeof item.error === 'string'
              ? item.error
              : item.error.message || '',
          ).trim() || null
        : null;
      const target = `${server}.${tool}`;
      const emitEvent = !isUpdated || Boolean(itemId);
      return {
        type,
        itemType,
        ...(itemId ? { itemId } : {}),
        server,
        tool,
        status,
        error: errorMsg,
        activity: `MCP: ${target} (${status})`,
        text: emitEvent
          ? `MCP ${target}: ${status}${errorMsg ? ` (${compactText(errorMsg, 120)})` : ''}`
          : null,
        completed: isCompleted,
        upsertOnly: isUpdated,
        milestone: isCompleted || type === 'item.started',
        throttled: isUpdated,
      };
    }
    if (itemType === 'web_search') {
      const q = compactText(item.query || '', 90);
      return {
        type,
        itemType,
        ...(itemId ? { itemId } : {}),
        query: q,
        activity: `Search: ${q}`,
        text: isCompleted ? `Web search: ${q}` : null,
        completed: isCompleted,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'todo_list') {
      const rawItems = Array.isArray(item.items) ? item.items : [];
      const items = rawItems
        .slice(0, MAX_TODO_ITEMS_PER_EVENT)
        .map((t) => ({
          text: compactText(t?.text || '', MAX_TODO_ITEM_TEXT_CHARS),
          completed: Boolean(t?.completed),
        }))
        .filter((t) => t.text.length > 0);
      const done = items.filter((t) => t.completed).length;
      const emitEvent =
        isCompleted ||
        (Boolean(itemId) && items.length > 0 && (type === 'item.started' || isUpdated));
      return {
        type,
        itemType,
        ...(itemId ? { itemId } : {}),
        items,
        activity: `Checklist: ${done}/${items.length} completed`,
        text: emitEvent ? `Checklist updated (${done}/${items.length})` : null,
        completed: isCompleted,
        upsertOnly: !isCompleted && isUpdated,
        milestone: isCompleted,
        throttled: isUpdated,
      };
    }
    if (itemType === 'error') {
      const msg = String(item.message || 'Item error');
      return {
        type,
        itemType,
        ...(itemId ? { itemId } : {}),
        activity: `Notice: ${compactText(msg, 90)}`,
        text: `Notice: ${msg}`,
        completed: isCompleted,
        milestone: true,
      };
    }
  }
  return null;
}

function buildEventFieldsFromSummary(summary) {
  const fields = {
    type: summary.type,
    text: summary.text,
  };
  if (summary.itemType) fields.itemType = summary.itemType;
  if (summary.itemId) fields.itemId = summary.itemId;
  if (summary.command !== undefined) fields.command = summary.command;
  if (summary.output !== undefined) fields.output = summary.output;
  if (summary.outputTail !== undefined) fields.outputTail = summary.outputTail;
  if (summary.outputBytes !== undefined) fields.outputBytes = summary.outputBytes;
  if (summary.outputTruncated !== undefined) fields.outputTruncated = summary.outputTruncated;
  if (summary.exitCode !== undefined) fields.exitCode = summary.exitCode;
  if (summary.status !== undefined) fields.status = summary.status;
  if (summary.fullText !== undefined) fields.fullText = summary.fullText;
  if (summary.messageChars !== undefined) fields.messageChars = summary.messageChars;
  if (summary.changes !== undefined) fields.changes = summary.changes;
  if (summary.items !== undefined) fields.items = summary.items;
  if (summary.server !== undefined) fields.server = summary.server;
  if (summary.tool !== undefined) fields.tool = summary.tool;
  if (summary.itemType === 'mcp_tool_call') {
    fields.error = summary.error ?? null;
  } else if (
    summary.error !== undefined &&
    (summary.type === 'turn.failed' || summary.type === 'error')
  ) {
    fields.error = summary.error;
  }
  if (summary.query !== undefined) fields.query = summary.query;
  return fields;
}

function updateEventEntryInPlace(
  target,
  incoming,
  nowIso,
  { completed = false, hasOutputField = true } = {},
) {
  target.updatedAt = nowIso;
  if (completed) {
    target.completedAt = nowIso;
  }
  if (incoming.type !== undefined) target.type = incoming.type;
  if (incoming.itemType !== undefined) target.itemType = incoming.itemType;
  if (incoming.text !== undefined && incoming.text !== null) target.text = incoming.text;
  if (incoming.command !== undefined) target.command = incoming.command;
  if (incoming.output !== undefined) {
    const incomingHasOutput =
      incoming.output.length > 0 || (incoming.outputBytes ?? 0) > 0;
    const existingHasOutput =
      typeof target.output === 'string' && target.output.length > 0;
    if (incomingHasOutput || (!existingHasOutput && hasOutputField)) {
      target.output = incoming.output;
      target.outputTail = incoming.outputTail ?? '';
      target.outputBytes = incoming.outputBytes ?? 0;
      target.outputTruncated = Boolean(incoming.outputTruncated);
    }
  }
  if (incoming.exitCode !== undefined) target.exitCode = incoming.exitCode;
  if (incoming.status !== undefined) target.status = incoming.status;
  if (incoming.fullText !== undefined) target.fullText = incoming.fullText;
  if (incoming.messageChars !== undefined) target.messageChars = incoming.messageChars;
  if (incoming.changes !== undefined) target.changes = incoming.changes;
  if (incoming.items !== undefined) target.items = incoming.items;
  if (incoming.server !== undefined) target.server = incoming.server;
  if (incoming.tool !== undefined) target.tool = incoming.tool;
  if (incoming.error !== undefined) target.error = incoming.error;
  if (incoming.query !== undefined) target.query = incoming.query;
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
   * @param {string} [opts.ownerInstanceId]
   * @param {number} [opts.leaseMs]
   * @param {number} [opts.heartbeatIntervalMs]
   */
  constructor({
    store,
    getCatalog = null,
    createCodexClient = null,
    ownerInstanceId = null,
    leaseMs = DEFAULT_LEASE_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    stopPollIntervalMs = DEFAULT_STOP_POLL_INTERVAL_MS,
  }) {
    this.store = store;
    this.getCatalog = getCatalog;
    this.createCodexClient =
      createCodexClient || ((codexOptions) => new Codex(codexOptions));
    this.ownerInstanceId = ownerInstanceId || generateInstanceId();
    this.leaseMs =
      Number.isFinite(Number(leaseMs)) && Number(leaseMs) > 0
        ? Number(leaseMs)
        : DEFAULT_LEASE_MS;
    this.heartbeatIntervalMs =
      Number.isFinite(Number(heartbeatIntervalMs)) && Number(heartbeatIntervalMs) > 0
        ? Number(heartbeatIntervalMs)
        : DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.stopPollIntervalMs =
      Number.isFinite(Number(stopPollIntervalMs)) && Number(stopPollIntervalMs) > 0
        ? Number(stopPollIntervalMs)
        : DEFAULT_STOP_POLL_INTERVAL_MS;
    this.events = new EventEmitter();
    this.events.setMaxListeners(100);
    /** @type {Map<string, { planId: string, workerName: string, controller: AbortController, promise: Promise<any> | null, startedAt: number }>} */
    this.activeRuns = new Map();
    /** @type {Set<string>} */
    this.launchingWorkers = new Set();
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
    const wasAlreadyLaunched = plan.status === 'launched';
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

    const launchedPlan =
      wasAlreadyLaunched && plan.launchedAt
        ? plan
        : this.store.markPlanLaunched(plan.id);
    const workerSummaries = [];

    for (const w of launchedPlan.workers || []) {
      const key = this.runKey(launchedPlan.id, w.name);
      if (this.activeRuns.has(key) || this.launchingWorkers.has(key)) {
        const cur = this.store.getWorkerState(launchedPlan.id, w.name);
        if (cur) {
          workerSummaries.push(formatWorkerSummary(cur));
        }
        continue;
      }

      this.launchingWorkers.add(key);
      try {
        const claim = this.store.claimWorkerLease(launchedPlan.id, w.name, {
          ownerInstanceId: this.ownerInstanceId,
          ownerPid: process.pid,
          leaseMs: this.leaseMs,
          mode: 'start',
          allowRetryFailed: false,
          buildInitialState: () => ({
            model: w.model,
            modelDisplayName: w.modelDisplayName || w.model,
            reasoningEffort: w.reasoningEffort,
            serviceTier: w.serviceTier || 'default',
            sandbox: w.sandbox || 'workspace-write',
            workspace: w.workspace || 'share',
            workingDirectory: '',
            worktreePath: null,
            branch: null,
            repoRoot: null,
            currentActivity: 'Preparing workspace...',
            lastMessage: '',
            recentEvents: [],
          }),
        });
        if (!claim.claimed) {
          if (claim.state) {
            workerSummaries.push(formatWorkerSummary(claim.state));
          }
          continue;
        }

        let workspaceInfo = null;
        let initialState = claim.state;
        try {
          workspaceInfo = prepareWorkerWorkspace({
            plan: launchedPlan,
            worker: w,
            worktreesDir: this.store.worktreesDir,
          });

          const prompt = buildInitialWorkerPrompt(launchedPlan, w, workspaceInfo);
          const nowIso = new Date().toISOString();
          const initialEvents = [
            {
              ts: nowIso,
              type: 'workspace',
              text: workspaceInfo.note,
            },
          ];

          initialState = this.store.upsertWorkerState(launchedPlan.id, w.name, {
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
            ownerInstanceId: this.ownerInstanceId,
            ownerPid: process.pid,
            heartbeatAt: nowIso,
            stopRequestedAt: null,
            stopRequestedBy: null,
            currentActivity: 'Starting Codex thread...',
            lastMessage: '',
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
        } catch (err) {
          const failNow = new Date().toISOString();
          const errMsg = err?.message || String(err);
          const failedState = this.store.upsertWorkerState(launchedPlan.id, w.name, {
            status: 'failed',
            model: w.model,
            modelDisplayName: w.modelDisplayName || w.model,
            reasoningEffort: w.reasoningEffort,
            serviceTier: w.serviceTier || 'default',
            sandbox: w.sandbox || 'workspace-write',
            workspace: w.workspace || 'share',
            workingDirectory: workspaceInfo?.workingDirectory || '',
            worktreePath: workspaceInfo?.worktreePath || null,
            branch: workspaceInfo?.branch || null,
            repoRoot: workspaceInfo?.repoRoot || null,
            ownerInstanceId: null,
            ownerPid: null,
            heartbeatAt: null,
            currentActivity: `Failed: ${compactText(errMsg, 90)}`,
            finishedAt: failNow,
            error: errMsg,
            recentEvents: [
              {
                ts: failNow,
                type: 'error',
                text: errMsg,
              },
            ],
          });
          workerSummaries.push(formatWorkerSummary(failedState));
          continue;
        }

        const currentState =
          this.store.getWorkerState(launchedPlan.id, w.name) || initialState;
        workerSummaries.push(formatWorkerSummary(currentState));
      } finally {
        this.launchingWorkers.delete(key);
      }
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
    const key = this.runKey(planId, workerName);
    if (this.isWorkerActive(planId, workerName) || this.launchingWorkers.has(key)) {
      const err = new Error(
        `Worker "${workerName}" is currently running. Wait via codex_swarm_wait or stop it first.`,
      );
      err.code = 'WORKER_BUSY';
      throw err;
    }

    this.launchingWorkers.add(key);
    try {
      let resolvedWorkingDirectory = '';
      let concreteEffort = worker.reasoningEffort;

      const claim = this.store.claimWorkerLease(planId, workerName, {
        ownerInstanceId: this.ownerInstanceId,
        ownerPid: process.pid,
        leaseMs: this.leaseMs,
        mode: 'resume',
        buildInitialState: (existing, leasePatch) => {
          const effectiveWorkspace = existing.workspace || worker.workspace || 'share';
          const requiresIsolatedWorktree = Boolean(
            existing.worktreePath ||
              existing.worktreeReclaimedAt ||
              effectiveWorkspace === 'share' ||
              effectiveWorkspace === 'branch',
          );
          if (requiresIsolatedWorktree) {
            if (
              !existing.worktreePath ||
              !existing.workingDirectory ||
              !isWorkerWorkingDirResumable(existing, worker)
            ) {
              const err = new Error(
                `WORKTREE_MISSING: Isolated worktree for worker "${workerName}" no longer exists (${existing.worktreePath || existing.workingDirectory || 'reclaimed'}). Refusing to fall back to main repository.`,
              );
              err.code = 'WORKTREE_MISSING';
              throw err;
            }
            resolvedWorkingDirectory = existing.workingDirectory;
          } else {
            const recordedCwd =
              existing.workingDirectory !== undefined &&
              existing.workingDirectory !== null
                ? String(existing.workingDirectory).trim()
                : '';
            const explicitPlanCwd =
              plan.cwd !== undefined && plan.cwd !== null
                ? String(plan.cwd).trim()
                : '';
            if (recordedCwd) {
              if (
                !isWorkerWorkingDirResumable(existing, worker) ||
                !fs.existsSync(recordedCwd)
              ) {
                const err = new Error(
                  `WORKING_DIRECTORY_MISSING: Recorded working directory "${recordedCwd}" for worker "${workerName}" does not exist on disk. Refusing to fall back to process.cwd().`,
                );
                err.code = 'WORKING_DIRECTORY_MISSING';
                err.missingPath = recordedCwd;
                throw err;
              }
              resolvedWorkingDirectory = recordedCwd;
            } else if (explicitPlanCwd) {
              const resolvedPlanCwd = path.resolve(explicitPlanCwd);
              if (!fs.existsSync(resolvedPlanCwd)) {
                const err = new Error(
                  `WORKING_DIRECTORY_MISSING: Explicit working directory "${resolvedPlanCwd}" for worker "${workerName}" does not exist on disk. Refusing to fall back to process.cwd().`,
                );
                err.code = 'WORKING_DIRECTORY_MISSING';
                err.missingPath = resolvedPlanCwd;
                throw err;
              }
              resolvedWorkingDirectory = resolvedPlanCwd;
            } else {
              resolvedWorkingDirectory = process.cwd();
            }
          }

          concreteEffort = this.ensureConcreteEffort({
            ...worker,
            reasoningEffort: existing.reasoningEffort || worker.reasoningEffort,
          });

          const nowIso = leasePatch.heartbeatAt || new Date().toISOString();
          const recentEvents = Array.isArray(existing.recentEvents)
            ? existing.recentEvents.slice(-(MAX_RECENT_EVENTS - 1))
            : [];
          recentEvents.push({
            ts: nowIso,
            type: 'followup',
            text: `Follow-up sent: ${compactText(message, 100)}`,
          });

          return {
            stopRequestedAt: null,
            stopRequestedBy: null,
            currentActivity: 'Resuming thread...',
            lastMessage: '',
            recentEvents,
          };
        },
      });

      if (!claim.claimed) {
        if (claim.reason === 'no_thread_id') {
          const err = new Error(
            `Worker "${workerName}" has no persisted threadId yet; run codex_swarm_run first.`,
          );
          err.code = 'NO_THREAD_ID';
          throw err;
        }
        if (claim.reason === 'session_reclaimed') {
          const reclaimedAt =
            claim.state?.sessionReclaimedAt || claim.state?.reclaimedAt || 'earlier';
          const err = new Error(
            `SESSION_RECLAIMED: Worker "${workerName}" session (${claim.state?.threadId || 'unknown'}) was already reclaimed at ${reclaimedAt} and cannot be resumed.`,
          );
          err.code = 'SESSION_RECLAIMED';
          throw err;
        }
        const err = new Error(
          `Worker "${workerName}" is currently running. Wait via codex_swarm_wait or stop it first.`,
        );
        err.code = 'WORKER_BUSY';
        throw err;
      }

      const resumeThreadId = claim.state?.threadId || claim.previousState?.threadId;
      try {
        this.#launchTurn({
          plan,
          worker: { ...worker, reasoningEffort: concreteEffort },
          prompt: String(message || ''),
          resumeThreadId,
          workingDirectory: resolvedWorkingDirectory,
        });
      } catch (err) {
        const failNow = new Date().toISOString();
        const errMsg = err?.message || String(err);
        this.store.upsertWorkerState(planId, workerName, {
          status: 'failed',
          ownerInstanceId: null,
          ownerPid: null,
          heartbeatAt: null,
          currentActivity: `Failed: ${compactText(errMsg, 90)}`,
          finishedAt: failNow,
          error: errMsg,
        });
        throw err;
      }

      return formatWorkerSummary(
        this.store.getWorkerState(planId, workerName) || claim.state,
      );
    } finally {
      this.launchingWorkers.delete(key);
    }
  }

  #launchTurn({ plan, worker, prompt, resumeThreadId, workingDirectory }) {
    const key = this.runKey(plan.id, worker.name);
    const controller = new AbortController();
    const startedAt = Date.now();

    // Register runEntry BEFORE starting the async IIFE so even synchronous throws
    // inside buildCodexClient()/startThread() cleanly delete from activeRuns in finally.
    const runEntry = {
      planId: plan.id,
      workerName: worker.name,
      controller,
      promise: null,
      startedAt,
    };
    this.activeRuns.set(key, runEntry);

    const promise = (async () => {
      let heartbeatTimer = null;
      let stopPollTimer = null;
      let deferredFlushTimer = null;
      let turnFinalized = false;
      const clearDeferredFlush = () => {
        if (deferredFlushTimer) {
          clearTimeout(deferredFlushTimer);
          deferredFlushTimer = null;
        }
      };
      const turnStartedAtMs = startedAt;
      let remoteStopRequestedBy = null;
      const checkRemoteStopRequest = () => {
        if (controller.signal.aborted) return true;
        try {
          const diskState = this.store.getWorkerState(plan.id, worker.name);
          if (!diskState || !diskState.stopRequestedAt) return false;
          const reqMs = Date.parse(diskState.stopRequestedAt);
          if (Number.isFinite(reqMs) && reqMs >= turnStartedAtMs) {
            remoteStopRequestedBy =
              String(diskState.stopRequestedBy || 'remote instance').trim() ||
              'remote instance';
            controller.abort(
              new Error(`Stop requested by remote instance (${remoteStopRequestedBy})`),
            );
            return true;
          }
        } catch {
          // ignore transient read error while polling stop flag
        }
        return false;
      };

      try {
        heartbeatTimer = setInterval(() => {
          if (this.activeRuns.get(key) !== runEntry) return;
          if (checkRemoteStopRequest()) return;
          try {
            this.store.upsertWorkerState(plan.id, worker.name, {
              ownerInstanceId: this.ownerInstanceId,
              ownerPid: process.pid,
              heartbeatAt: new Date().toISOString(),
            });
          } catch {
            // ignore transient heartbeat flush error
          }
        }, this.heartbeatIntervalMs);
        if (typeof heartbeatTimer.unref === 'function') {
          heartbeatTimer.unref();
        }

        stopPollTimer = setInterval(() => {
          if (this.activeRuns.get(key) !== runEntry) return;
          checkRemoteStopRequest();
        }, this.stopPollIntervalMs);
        if (typeof stopPollTimer.unref === 'function') {
          stopPollTimer.unref();
        }

        const existing = this.store.getWorkerState(plan.id, worker.name) || {};
        let threadId = resumeThreadId || existing.threadId || null;
        let turnResponse = '';
        let turnUsage = null;
        let totalUsage = existing.totalUsage || emptyUsage();
        let turnError = null;
        let currentActivity = resumeThreadId ? 'Resuming thread...' : 'Starting Codex thread...';
        const changedFilesSet = new Set(
          Array.isArray(existing.changedFiles) ? existing.changedFiles : [],
        );
        const recentEvents = Array.isArray(existing.recentEvents)
          ? existing.recentEvents.map((ev) => (ev && typeof ev === 'object' ? { ...ev } : ev))
          : [];
        const turnEvents = [];
        const turnItemEntries = new Map();
        const turnErrorEntries = new Map();
        let lastFlushAt = 0;

        const pushEvent = (typeOrSummary, textArg, itemIdArg) => {
          const isSummaryObj =
            typeOrSummary && typeof typeOrSummary === 'object';
          const fields = isSummaryObj
            ? buildEventFieldsFromSummary(typeOrSummary)
            : {
                type: typeOrSummary,
                text: textArg,
                ...(itemIdArg ? { itemId: itemIdArg } : {}),
              };
          const completed = isSummaryObj
            ? Boolean(typeOrSummary.completed)
            : false;
          const hasOutputField = isSummaryObj
            ? typeOrSummary.hasOutputField !== false
            : true;
          const upsertOnly = isSummaryObj
            ? Boolean(typeOrSummary.upsertOnly)
            : false;

          if (!fields.text) return;
          if (upsertOnly && !fields.itemId) return;

          let errorNorm = null;
          if (!fields.itemType && isErrorEventEntry(fields.type, fields.text)) {
            errorNorm = normalizeErrorText(fields.text);
            if (errorNorm) {
              const existingRef = turnErrorEntries.get(errorNorm);
              if (existingRef && recentEvents.includes(existingRef)) {
                return;
              }
            }
          }

          const nowIso = new Date().toISOString();
          if (fields.itemId) {
            const existingPair = turnItemEntries.get(fields.itemId);
            if (existingPair) {
              if (existingPair.turnEntry && turnEvents.includes(existingPair.turnEntry)) {
                updateEventEntryInPlace(existingPair.turnEntry, fields, nowIso, {
                  completed,
                  hasOutputField,
                });
              } else {
                const newTurnEntry = {
                  ts: nowIso,
                  ...(completed ? { completedAt: nowIso } : {}),
                  ...fields,
                };
                turnEvents.push(newTurnEntry);
                if (turnEvents.length > MAX_TURN_EVENTS) {
                  turnEvents.splice(0, turnEvents.length - MAX_TURN_EVENTS);
                }
                existingPair.turnEntry = newTurnEntry;
              }

              if (
                existingPair.recentEntry &&
                recentEvents.includes(existingPair.recentEntry)
              ) {
                updateEventEntryInPlace(existingPair.recentEntry, fields, nowIso, {
                  completed,
                  hasOutputField,
                });
              } else {
                const newRecentEntry = {
                  ts: nowIso,
                  ...(completed ? { completedAt: nowIso } : {}),
                  ...fields,
                };
                recentEvents.push(newRecentEntry);
                if (recentEvents.length > MAX_RECENT_EVENTS) {
                  recentEvents.splice(0, recentEvents.length - MAX_RECENT_EVENTS);
                }
                existingPair.recentEntry = newRecentEntry;
              }
              return;
            }
          }

          const baseEntry = {
            ts: nowIso,
            ...(completed ? { completedAt: nowIso } : {}),
            ...fields,
          };
          const turnEntry = { ...baseEntry };
          const recentEntry = { ...baseEntry };
          turnEvents.push(turnEntry);
          if (turnEvents.length > MAX_TURN_EVENTS) {
            turnEvents.splice(0, turnEvents.length - MAX_TURN_EVENTS);
          }
          recentEvents.push(recentEntry);
          if (recentEvents.length > MAX_RECENT_EVENTS) {
            recentEvents.splice(0, recentEvents.length - MAX_RECENT_EVENTS);
          }
          if (fields.itemId) {
            turnItemEntries.set(fields.itemId, { turnEntry, recentEntry });
          }
          if (errorNorm) {
            turnErrorEntries.set(errorNorm, recentEntry);
          }
        };

        const flushProgress = (force = false) => {
          if (turnFinalized || controller.signal.aborted || checkRemoteStopRequest()) {
            clearDeferredFlush();
            return;
          }
          const now = Date.now();
          const elapsed = now - lastFlushAt;
          if (!force && elapsed < DISK_FLUSH_THROTTLE_MS) {
            if (!deferredFlushTimer) {
              deferredFlushTimer = setTimeout(() => {
                deferredFlushTimer = null;
                flushProgress(true);
              }, Math.max(25, DISK_FLUSH_THROTTLE_MS - elapsed));
              if (typeof deferredFlushTimer.unref === 'function') {
                deferredFlushTimer.unref();
              }
            }
            return;
          }
          clearDeferredFlush();
          lastFlushAt = now;
          const boundedRecent = trimEventsToByteBudget(
            recentEvents.slice(-MAX_RECENT_EVENTS),
            MAX_TURN_EVENTS_PAYLOAD_BYTES,
          );
          this.store.upsertWorkerState(plan.id, worker.name, {
            status: 'running',
            ownerInstanceId: this.ownerInstanceId,
            ownerPid: process.pid,
            heartbeatAt: new Date(now).toISOString(),
            threadId,
            currentActivity,
            lastMessage: turnResponse,
            changedFiles: [...changedFilesSet],
            usage: turnUsage,
            totalUsage,
            recentEvents: boundedRecent,
          });
        };

        try {
          checkRemoteStopRequest();
          if (controller.signal.aborted) {
            throw controller.signal.reason || new Error('Aborted');
          }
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
              if (checkRemoteStopRequest()) {
                throw controller.signal.reason || new Error('Aborted');
              }
              const nextPromise = iterator.next();
              nextPromise.catch(() => {});
              const step = await Promise.race([nextPromise, abortPromise]);
              if (step.done) break;
              if (checkRemoteStopRequest()) {
                throw controller.signal.reason || new Error('Aborted');
              }
              const ev = step.value;
              const summary = summarizeSdkEvent(ev);
              if (!summary) continue;

              if (summary.threadId) threadId = summary.threadId;
              if (summary.activity) currentActivity = summary.activity;
              if (summary.agentMessage !== undefined && summary.agentMessage) {
                turnResponse = summary.agentMessage;
              }
              if (Array.isArray(summary.files)) {
                for (const f of summary.files) changedFilesSet.add(f);
              }
              if (summary.usage) {
                turnUsage = summary.usage;
                totalUsage = addUsage(totalUsage, summary.usage);
              }
              if (
                summary.error &&
                (summary.type === 'turn.failed' || summary.type === 'error')
              ) {
                turnError = summary.error;
              }
              if (summary.text) {
                pushEvent(summary);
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
            const errMsg = err?.message || String(err);
            const isGenericCliExit = /^Codex Exec exited with code \d+/i.test(errMsg);
            const normErrMsg = normalizeErrorText(errMsg);
            const normTurnErr = normalizeErrorText(turnError);
            if (!turnError) {
              turnError = errMsg;
              pushEvent('error', `Execution error: ${errMsg}`);
            } else if (
              !isGenericCliExit &&
              !turnError.includes(errMsg.trim()) &&
              (!normErrMsg || normErrMsg !== normTurnErr)
            ) {
              turnError = `${turnError} (${errMsg.trim()})`;
              pushEvent('error', `Execution error: ${errMsg}`);
            }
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
          ? remoteStopRequestedBy
            ? 'Stop requested by remote instance'
            : 'Stopped by user'
          : turnError
            ? `Failed: ${compactText(turnError, 90)}`
            : 'Completed';

        if (aborted) {
          pushEvent(
            'cancelled',
            remoteStopRequestedBy
              ? `Stop requested by remote instance (${remoteStopRequestedBy})`
              : 'Worker stopped by user',
          );
        } else if (turnError) {
          const hasTurnErrorInWindow = [...turnErrorEntries.values()].some((ref) =>
            recentEvents.includes(ref),
          );
          if (!hasTurnErrorInWindow) {
            pushEvent('turn.failed', `Turn failed: ${turnError}`);
          }
        }

        turnFinalized = true;
        clearDeferredFlush();
        const completedAt = new Date().toISOString();
        const persistFinalState = () => {
          const latest = this.store.getWorkerState(plan.id, worker.name) || {};
          const turns = Array.isArray(latest.turns) ? [...latest.turns] : [];
          const archivedTurnEvents = trimEventsToByteBudget(
            turnEvents.slice(-MAX_TURN_EVENTS),
            MAX_TURN_EVENTS_PAYLOAD_BYTES,
          );
          const boundedRecentEvents = trimEventsToByteBudget(
            recentEvents.slice(-MAX_RECENT_EVENTS),
            MAX_TURN_EVENTS_PAYLOAD_BYTES,
          );
          turns.push({
            turnIndex: turns.length + 1,
            ts: new Date(startedAt).toISOString(),
            resumed: Boolean(resumeThreadId),
            prompt: truncateTurnText(prompt, MAX_TURN_TEXT_CHARS),
            response: truncateTurnText(turnResponse, MAX_TURN_TEXT_CHARS),
            promptPreview: compactText(prompt, 120),
            durationMs,
            ok: finalStatus === 'completed',
            status: finalStatus,
            usage: turnUsage,
            lastMessagePreview: compactText(turnResponse, 200),
            error: aborted ? null : turnError,
            completedAt,
            events: archivedTurnEvents,
          });

          return this.store.upsertWorkerState(plan.id, worker.name, {
            status: finalStatus,
            ownerInstanceId: null,
            ownerPid: null,
            heartbeatAt: null,
            stopRequestedAt: null,
            stopRequestedBy: null,
            threadId,
            currentActivity: finalActivity,
            lastMessage: turnResponse,
            changedFiles: [...changedFilesSet],
            usage: turnUsage,
            totalUsage,
            turns,
            lastDurationMs: durationMs,
            finishedAt: completedAt,
            recentEvents: boundedRecentEvents,
            error: aborted ? null : turnError,
          });
        };

        let finalState;
        try {
          finalState = this.store.withWorkerLeaseLock(
            plan.id,
            worker.name,
            persistFinalState,
            { timeoutMs: 2000 },
          );
        } catch (lockErr) {
          if (lockErr && lockErr.code === 'FILE_LOCK_TIMEOUT') {
            finalState = persistFinalState();
          } else {
            throw lockErr;
          }
        }

        if (this.activeRuns.get(key) === runEntry) {
          this.activeRuns.delete(key);
        }
        this.events.emit('worker:settled', {
          planId: plan.id,
          workerName: worker.name,
          status: finalStatus,
          state: finalState,
        });
        return finalState;
      } finally {
        turnFinalized = true;
        clearDeferredFlush();
        if (stopPollTimer) {
          clearInterval(stopPollTimer);
          stopPollTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (this.activeRuns.get(key) === runEntry) {
          this.activeRuns.delete(key);
        }
      }
    })();

    runEntry.promise = promise;
  }

  #recoverExpiredDeadRemoteWorkers(planId, localActiveSet = new Set()) {
    const states = this.store.listWorkerStates(planId);
    const recovered = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    for (const quickSt of states) {
      if (!quickSt || localActiveSet.has(quickSt.workerName)) continue;
      if (quickSt.status !== 'running' && quickSt.status !== 'stopping') continue;
      if (isWorkerLeaseAlive(quickSt, { leaseMs: this.leaseMs, nowMs })) continue;
      if (!quickSt.ownerPid || isProcessAlive(quickSt.ownerPid)) continue;

      try {
        const didRecover = this.store.withWorkerLeaseLock(
          planId,
          quickSt.workerName,
          () => {
            const st = this.store.getWorkerState(planId, quickSt.workerName);
            if (!st || (st.status !== 'running' && st.status !== 'stopping')) {
              return false;
            }
            if (isWorkerLeaseAlive(st, { leaseMs: this.leaseMs, nowMs: Date.now() })) {
              return false;
            }
            if (!st.ownerPid || isProcessAlive(st.ownerPid)) {
              return false;
            }
            const recentEvents = Array.isArray(st.recentEvents)
              ? st.recentEvents.slice(-(MAX_RECENT_EVENTS - 1))
              : [];
            recentEvents.push({
              ts: nowIso,
              type: 'interrupted',
              text: `Worker lease expired and owner process (pid ${st.ownerPid}) is no longer running`,
            });
            this.store.upsertWorkerState(planId, quickSt.workerName, {
              status: 'interrupted',
              ownerInstanceId: null,
              ownerPid: null,
              heartbeatAt: null,
              stopRequestedAt: null,
              stopRequestedBy: null,
              currentActivity: 'Interrupted (owner process exited)',
              error:
                st.error ||
                `Worker interrupted after remote owner process (pid ${st.ownerPid}) exited unexpectedly (resume via codex_worker_send if threadId exists).`,
              recentEvents,
              finishedAt: st.finishedAt || nowIso,
              interruptedAt: nowIso,
            });
            return true;
          },
          { timeoutMs: 500 },
        );
        if (didRecover) {
          recovered.push(quickSt.workerName);
        }
      } catch (err) {
        if (err && err.code === 'FILE_LOCK_TIMEOUT') {
          continue;
        }
        throw err;
      }
    }
    return recovered;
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

    const getRemoteLiveStates = (states, localActiveSet) =>
      states.filter(
        (st) =>
          st &&
          !localActiveSet.has(st.workerName) &&
          (st.status === 'running' || st.status === 'stopping') &&
          (isWorkerLeaseAlive(st, { leaseMs: this.leaseMs }) ||
            Boolean(st.ownerPid && isProcessAlive(st.ownerPid))),
      );

    const buildSnapshot = ({ timedOut, triggeredBy, triggeredStatus }) => {
      const currentPlan = this.store.getPlan(planId) || plan;
      const localActive = this.getActiveWorkerNames(planId);
      const localActiveSet = new Set(localActive);
      const states = this.store.listWorkerStates(planId);
      const remoteLive = getRemoteLiveStates(states, localActiveSet);
      const activeWorkers = [
        ...localActive,
        ...remoteLive.map((st) => st.workerName),
      ];
      const ordered = (currentPlan.workers || []).map((w) => {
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
      const planClosed =
        currentPlan.status === 'cancelled' ||
        currentPlan.status === 'revision_requested';
      const planUnlaunched =
        currentPlan.status === 'awaiting_approval' ||
        currentPlan.status === 'approved';
      const hasUnfinishedWorker = ordered.some(
        (w) =>
          w.status === 'running' ||
          w.status === 'stopping' ||
          (!planClosed && w.status === 'pending'),
      );
      return {
        planId: currentPlan.id,
        planStatus: currentPlan.status,
        swarmTitle: currentPlan.swarmTitle,
        settled: activeWorkers.length === 0 && !planUnlaunched && !hasUnfinishedWorker,
        timedOut,
        triggeredBy,
        triggeredStatus,
        activeWorkers,
        workers: ordered,
      };
    };

    const initialLocal = this.getActiveWorkerNames(planId);
    const initialLocalSet = new Set(initialLocal);
    const recoveredInitial = this.#recoverExpiredDeadRemoteWorkers(
      planId,
      initialLocalSet,
    );
    const initialRemote = getRemoteLiveStates(
      this.store.listWorkerStates(planId),
      initialLocalSet,
    );
    const trackedRemote = new Set(initialRemote.map((st) => st.workerName));

    if (initialLocal.length === 0 && trackedRemote.size === 0) {
      return buildSnapshot({
        timedOut: false,
        triggeredBy: recoveredInitial[0] || null,
        triggeredStatus: recoveredInitial.length > 0 ? 'interrupted' : null,
      });
    }

    return new Promise((resolve) => {
      let finished = false;
      let timer = null;
      let pollTimer = null;

      const finish = (payload) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        this.events.off('worker:settled', onSettled);
        resolve(buildSnapshot(payload));
      };

      const onSettled = (ev) => {
        if (finished || ev.planId !== planId) return;
        finish({
          timedOut: false,
          triggeredBy: ev.workerName,
          triggeredStatus: ev.status,
        });
      };

      this.events.on('worker:settled', onSettled);
      timer = setTimeout(() => {
        finish({
          timedOut: true,
          triggeredBy: null,
          triggeredStatus: null,
        });
      }, clampedSec * 1000);

      if (trackedRemote.size > 0) {
        const pollRemote = () => {
          if (finished) return;
          const states = this.store.listWorkerStates(planId);
          const byName = new Map(states.map((st) => [st.workerName, st]));
          for (const workerName of [...trackedRemote]) {
            const st = byName.get(workerName);
            if (!st) {
              trackedRemote.delete(workerName);
              finish({
                timedOut: false,
                triggeredBy: workerName,
                triggeredStatus: 'cancelled',
              });
              return;
            }
            if (st.status !== 'running' && st.status !== 'stopping') {
              trackedRemote.delete(workerName);
              finish({
                timedOut: false,
                triggeredBy: workerName,
                triggeredStatus: st.status,
              });
              return;
            }
            if (!isWorkerLeaseAlive(st, { leaseMs: this.leaseMs })) {
              const recovered = this.#recoverExpiredDeadRemoteWorkers(
                planId,
                new Set(this.getActiveWorkerNames(planId)),
              );
              const after = this.store.getWorkerState(planId, workerName);
              if (!after) {
                trackedRemote.delete(workerName);
                finish({
                  timedOut: false,
                  triggeredBy: workerName,
                  triggeredStatus: 'cancelled',
                });
                return;
              }
              if (
                recovered.includes(workerName) ||
                (after.status !== 'running' && after.status !== 'stopping')
              ) {
                trackedRemote.delete(workerName);
                finish({
                  timedOut: false,
                  triggeredBy: workerName,
                  triggeredStatus: after.status,
                });
                return;
              }
              if (!after.ownerPid) {
                trackedRemote.delete(workerName);
                if (
                  this.getActiveWorkerNames(planId).length === 0 &&
                  trackedRemote.size === 0
                ) {
                  finish({
                    timedOut: false,
                    triggeredBy: workerName,
                    triggeredStatus: after.status,
                  });
                  return;
                }
              }
            }
          }
        };
        pollTimer = setInterval(pollRemote, 250);
        if (typeof pollTimer.unref === 'function') {
          pollTimer.unref();
        }
      }
    });
  }

  /**
   * Immediately abort a single worker (or all workers in planId if workerName is omitted).
   * - If abort wait times out (4s), marks worker as 'stopping' (NOT 'cancelled') and keeps worktree intact.
   * - When cleanupWorktree is true, removes worktree only after confirmed exit and clean check
   *   (unless forceDirtyWorktrees: true is explicitly passed).
   */
  async stopWorkers(
    planId,
    {
      workerName = null,
      cleanupWorktree = false,
      forceDirtyWorktrees = false,
      stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
    } = {},
  ) {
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

    const waitMs =
      Number.isFinite(Number(stopTimeoutMs)) && Number(stopTimeoutMs) > 0
        ? Number(stopTimeoutMs)
        : DEFAULT_STOP_TIMEOUT_MS;
    const results = [];
    let skippedDirtyWorktrees = 0;

    await Promise.all(
      targets.map(async (w) => {
        const key = this.runKey(plan.id, w.name);
        const active = this.activeRuns.get(key);
        let wasRunning = false;
        let timedOut = false;

        if (active) {
          wasRunning = true;
          active.controller.abort(new Error('Stopped by user'));
          const TIMEOUT_SENTINEL = Symbol('stop_timeout');
          let timer = null;
          const outcome = await Promise.race([
            (active.promise || Promise.resolve()).then(
              () => 'exited',
              () => 'exited',
            ),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), waitMs);
            }),
          ]);
          if (timer) clearTimeout(timer);
          if (outcome === TIMEOUT_SENTINEL) {
            timedOut = true;
          }
        }

        let st = this.store.getWorkerState(plan.id, w.name);
        const isTerminalStatus = (status) =>
          status === 'cancelled' ||
          status === 'completed' ||
          status === 'failed' ||
          status === 'interrupted';
        const isOwnedRemotely = (state) =>
          Boolean(
            !active &&
              state &&
              (state.status === 'running' || state.status === 'stopping') &&
              state.ownerInstanceId &&
              state.ownerInstanceId !== this.ownerInstanceId &&
              isWorkerLeaseAlive(state, { leaseMs: this.leaseMs }),
          );

        let ownedRemotely = isOwnedRemotely(st);
        if (ownedRemotely) {
          wasRunning = true;
          const reqNowIso = new Date().toISOString();
          st = this.store.withWorkerLeaseLock(plan.id, w.name, () => {
            const fresh = this.store.getWorkerState(plan.id, w.name);
            if (!fresh || isTerminalStatus(fresh.status)) {
              return fresh;
            }
            if (!isOwnedRemotely(fresh)) {
              return fresh;
            }
            return this.store.upsertWorkerState(plan.id, w.name, {
              status: 'stopping',
              stopRequestedAt: reqNowIso,
              stopRequestedBy: this.ownerInstanceId,
              currentActivity: 'Stop requested (waiting for remote instance)...',
            });
          });

          if (st && !isTerminalStatus(st.status)) {
            const deadline = Date.now() + waitMs;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 150));
              const fresh = this.store.getWorkerState(plan.id, w.name);
              if (fresh) st = fresh;
              if (!st || isTerminalStatus(st.status)) {
                break;
              }
              if (!isWorkerLeaseAlive(st, { leaseMs: this.leaseMs })) {
                break;
              }
            }
          }

          ownedRemotely = isOwnedRemotely(st);
          if (ownedRemotely) {
            timedOut = true;
          }
        }

        if (timedOut || ownedRemotely) {
          timedOut = true;
          if (st && st.status !== 'stopping') {
            st = this.store.upsertWorkerState(plan.id, w.name, {
              status: 'stopping',
              currentActivity: ownedRemotely
                ? 'Stop requested (waiting for remote instance)...'
                : 'Stopping (waiting for process exit)...',
            });
          }
        } else if (
          st &&
          (st.status === 'running' || st.status === 'pending' || st.status === 'stopping')
        ) {
          st = this.store.upsertWorkerState(plan.id, w.name, {
            status: 'cancelled',
            ownerInstanceId: null,
            ownerPid: null,
            heartbeatAt: null,
            stopRequestedAt: null,
            stopRequestedBy: null,
            currentActivity: 'Stopped by user',
            finishedAt: st.finishedAt || new Date().toISOString(),
            error: null,
          });
        }

        let cleanupResult = null;
        let skippedDirtyWorktree = false;
        const confirmedExited =
          !timedOut &&
          !this.activeRuns.has(key) &&
          st?.status !== 'running' &&
          st?.status !== 'stopping';

        if (cleanupWorktree && confirmedExited && st?.worktreePath) {
          const wt = inspectWorktreeState(st.worktreePath, {
            repoRoot: st.repoRoot,
            branch: st.branch,
            worktreesRoot: this.store.worktreesDir,
          });
          if (!wt.exists) {
            cleanupResult = cleanupWorkerWorktree({
              repoRoot: st.repoRoot,
              worktreePath: st.worktreePath,
              branch: st.branch,
              worktreesRoot: this.store.worktreesDir,
              force: Boolean(forceDirtyWorktrees),
            });
            if (cleanupResult.worktreeRemoved) {
              st = this.store.upsertWorkerState(plan.id, w.name, {
                worktreePath: null,
                worktreeCleaned: true,
                worktreeReclaimedAt: new Date().toISOString(),
              });
            }
          } else if (wt.dirty && !forceDirtyWorktrees) {
            skippedDirtyWorktree = true;
            skippedDirtyWorktrees++;
            cleanupResult = {
              worktreeRemoved: false,
              branchDeleted: false,
              skippedDirty: true,
              dirtyReason: wt.reason || 'dirty',
              state: wt.state || 'dirty',
              errors: [],
            };
          } else {
            cleanupResult = cleanupWorkerWorktree({
              repoRoot: st.repoRoot,
              worktreePath: st.worktreePath,
              branch: st.branch,
              worktreesRoot: this.store.worktreesDir,
              force: Boolean(forceDirtyWorktrees),
            });
            if (cleanupResult.worktreeRemoved) {
              st = this.store.upsertWorkerState(plan.id, w.name, {
                worktreePath: null,
                worktreeCleaned: true,
                worktreeReclaimedAt: new Date().toISOString(),
              });
            }
          }
        }

        results.push({
          workerName: w.name,
          wasRunning,
          timedOut,
          status: st?.status || (timedOut ? 'stopping' : 'cancelled'),
          cleanup: cleanupResult,
          skippedDirtyWorktree,
        });
      }),
    );

    return {
      planId: plan.id,
      stopped: results,
      activeWorkers: this.getActiveWorkerNames(plan.id),
      skippedDirtyWorktrees,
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
