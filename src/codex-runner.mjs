import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { resolveCodexBinaryInfo, resolveNativeCodexBinary } from './codex-binary.mjs';
import { compactCodexThread, inspectThreadContextUsage } from './codex-context.mjs';
import { NativeCodexClient } from './codex-exec-client.mjs';
import { AUTO_EFFORT, findCodexModel, pickNearestEffort } from './models.mjs';
import { pickEffortForRole } from './router.mjs';
import {
  DEFAULT_LEASE_MS,
  generateInstanceId,
  hasWorkerLeaseMetadata,
  isProcessAlive,
  isWorkerLeaseAlive,
  isWorkerWorkingDirResumable,
} from './store.mjs';

export { resolveNativeCodexBinary, resolveCodexBinaryInfo };
export { resolveCodexPathOverride } from './codex-binary.mjs';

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

const MAX_FAILED_PERSIST_CACHE = 64;

function generateRunId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `run_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function snapCutEnd(str, idx) {
  const end = Math.max(0, Math.min(str.length, idx));
  if (
    end > 0 &&
    end < str.length &&
    isHighSurrogate(str.charCodeAt(end - 1)) &&
    isLowSurrogate(str.charCodeAt(end))
  ) {
    return end - 1;
  }
  return end;
}

function snapCutStart(str, idx) {
  const start = Math.max(0, Math.min(str.length, idx));
  if (
    start > 0 &&
    start < str.length &&
    isHighSurrogate(str.charCodeAt(start - 1)) &&
    isLowSurrogate(str.charCodeAt(start))
  ) {
    return start + 1;
  }
  return start;
}

function sliceHeadCodePointSafe(str, maxUnits) {
  const s = String(str ?? '');
  if (maxUnits <= 0 || !s) return '';
  if (s.length <= maxUnits) return s;
  return s.slice(0, snapCutEnd(s, maxUnits));
}

function sliceTailCodePointSafe(str, maxUnits) {
  const s = String(str ?? '');
  if (maxUnits <= 0 || !s) return '';
  if (s.length <= maxUnits) return s;
  return s.slice(snapCutStart(s, s.length - maxUnits));
}

function sliceUtf8Head(str, maxUtf8Bytes) {
  const s = String(str ?? '');
  if (maxUtf8Bytes <= 0 || !s) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxUtf8Bytes) return s;
  let lo = 0;
  let hi = Math.min(s.length, maxUtf8Bytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const snapped = snapCutEnd(s, mid);
    if (snapped <= lo) {
      const afterPair = Math.min(s.length, lo + 2);
      if (
        afterPair > lo &&
        Buffer.byteLength(s.slice(0, afterPair), 'utf8') <= maxUtf8Bytes
      ) {
        lo = afterPair;
      } else {
        break;
      }
    } else if (Buffer.byteLength(s.slice(0, snapped), 'utf8') <= maxUtf8Bytes) {
      lo = snapped;
    } else {
      hi = Math.max(lo, snapped - 1);
    }
  }
  return s.slice(0, snapCutEnd(s, lo));
}

function truncateTurnText(text, maxChars = MAX_TURN_TEXT_CHARS) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  const headEnd = snapCutEnd(str, maxChars);
  return `${str.slice(0, headEnd)}\n...[truncated ${str.length - headEnd} chars]`;
}

export function truncateMiddleOutput(rawOutput, maxChars = MAX_COMMAND_OUTPUT_CHARS) {
  const str = String(rawOutput ?? '');
  const outputBytes = Buffer.byteLength(str, 'utf8');
  if (str.length <= maxChars) {
    return { output: str, outputBytes, outputTruncated: false };
  }
  const rawHeadLen = Math.min(
    MAX_COMMAND_OUTPUT_HEAD_CHARS,
    Math.floor(maxChars * 0.25),
  );
  const rawTailLen = Math.min(
    MAX_COMMAND_OUTPUT_TAIL_CHARS,
    Math.max(0, maxChars - rawHeadLen - 64),
  );
  const headEnd = snapCutEnd(str, rawHeadLen);
  const rawTailStart =
    rawTailLen > 0 ? Math.max(headEnd, str.length - rawTailLen) : str.length;
  const tailStart =
    rawTailStart < str.length
      ? Math.max(headEnd, snapCutStart(str, rawTailStart))
      : str.length;
  const head = str.slice(0, headEnd);
  const tail = tailStart < str.length ? str.slice(tailStart) : '';
  const dropped = str.slice(headEnd, tailStart);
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
        : `${sliceHeadCodePointSafe(line, Math.max(0, maxChars - 1))}…`;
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
 * Enforce a 180 KiB UTF-8 byte budget across persisted `output` / `fullText`
 * payloads in an event list, trimming the oldest large `output` payloads first,
 * then oldest `fullText` payloads, then a final oldest-payload UTF-8 pass so
 * multibyte/CJK histories stay strictly <= maxBytes while keeping all event metadata intact.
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

  // Pass 1: trim oldest large `output` payloads first (measured strictly in UTF-8 bytes)
  for (let i = 0; i < copy.length && totalBytes > maxBytes; i++) {
    const ev = copy[i];
    if (!ev || typeof ev.output !== 'string') continue;
    const before = Buffer.byteLength(ev.output, 'utf8');
    if (before <= 256) continue;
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

  // Pass 2: if still above budget, trim oldest large `fullText` payloads (UTF-8 bytes)
  const fullTextSuffix = '\n...[trimmed to stay within turn history budget]';
  for (let i = 0; i < copy.length && totalBytes > maxBytes; i++) {
    const ev = copy[i];
    if (!ev || typeof ev.fullText !== 'string') continue;
    const before = Buffer.byteLength(ev.fullText, 'utf8');
    if (before <= 512) continue;
    const trimmed = `${sliceUtf8Head(ev.fullText, 400)}${fullTextSuffix}`;
    const after = Buffer.byteLength(trimmed, 'utf8');
    if (after < before) {
      ev.fullText = trimmed;
      ev.textTruncated = true;
      totalBytes -= before - after;
    }
  }

  // Pass 3: final oldest-payload UTF-8 pass to strictly enforce <= maxBytes even for short CJK payloads
  const compactMarker = '...[trimmed]';
  const compactMarkerBytes = Buffer.byteLength(compactMarker, 'utf8');
  for (let i = 0; i < copy.length && totalBytes > maxBytes; i++) {
    const ev = copy[i];
    if (!ev || typeof ev !== 'object') continue;

    if (
      typeof ev.output === 'string' &&
      ev.output.length > 0 &&
      totalBytes > maxBytes
    ) {
      const before = Buffer.byteLength(ev.output, 'utf8');
      const replacement =
        before > compactMarkerBytes && maxBytes >= compactMarkerBytes
          ? compactMarker
          : '';
      const after = Buffer.byteLength(replacement, 'utf8');
      if (after < before) {
        ev.output = replacement;
        ev.outputTruncated = true;
        totalBytes -= before - after;
      }
    }

    if (
      typeof ev.fullText === 'string' &&
      ev.fullText.length > 0 &&
      totalBytes > maxBytes
    ) {
      const before = Buffer.byteLength(ev.fullText, 'utf8');
      const excess = totalBytes - maxBytes;
      const targetBytes = Math.max(0, before - excess);
      let replacement;
      if (targetBytes > compactMarkerBytes + 8) {
        const head = sliceUtf8Head(
          ev.fullText,
          targetBytes - compactMarkerBytes - 1,
        );
        replacement = head ? `${head}\n${compactMarker}` : compactMarker;
      } else if (targetBytes >= compactMarkerBytes && before > compactMarkerBytes) {
        replacement = compactMarker;
      } else {
        replacement = '';
      }
      const after = Buffer.byteLength(replacement, 'utf8');
      if (after < before) {
        ev.fullText = replacement;
        ev.textTruncated = true;
        totalBytes -= before - after;
      }
    }
  }

  return copy;
}

function compactText(text, maxLen = 120) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${sliceHeadCodePointSafe(clean, Math.max(0, maxLen - 1))}…`;
}

function formatDurationCompact(ms) {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60 ? ` ${seconds % 60}s` : ''}`;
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

export function parseGitPorcelainPaths(output) {
  const files = [];
  const escapes = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  for (const line of output.split(/\r?\n/)) {
    if (line.length < 4) continue;
    let filePath = line.slice(3);
    if (/[RC]/.test(line.slice(0, 2))) {
      // A quoted source or target may itself contain the literal separator.
      const rename = /^(?:"(?:[^"\\]|\\.)*"|[^"].*?) -> (.+)$/.exec(filePath);
      if (rename) filePath = rename[1];
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1).replace(/\\([abtnvfr"\\]|[0-7]{3})/g, (_, escape) =>
        escape.length === 3 ? String.fromCharCode(parseInt(escape, 8)) : escapes[escape] ?? escape,
      );
    }
    if (filePath) files.push(filePath);
  }
  return files;
}

export function detectGitChangedFiles(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return [];
  const res = runGit(['-c', 'core.quotepath=false', 'status', '--porcelain'], cwd, 5000);
  if (res.status !== 0 || !res.stdout) return [];
  return parseGitPorcelainPaths(res.stdout).slice(0, 100);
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

function isRegisteredWorktree(gitRoot, targetPath, git) {
  const listRes = git(['worktree', 'list', '--porcelain'], gitRoot, 5000);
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
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (fs.existsSync(path.join(targetPath, '.git'))) return false;
    if (fs.readdirSync(targetPath).length !== 0) return false;
    fs.rmdirSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function detachLinkShell(linkPath, fsOps) {
  if (process.platform === 'win32') {
    try {
      fsOps.rmdirSync(linkPath);
      return;
    } catch (err) {
      if (err.code === 'ENOENT') return;
      // Only a file symlink should fall through to unlink.
      if (err.code !== 'ENOTDIR' && err.code !== 'EINVAL') throw err;
    }
  }
  try {
    fsOps.unlinkSync(linkPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

// Git for Windows can recurse through junctions even in a clean, ignored node_modules.
export function detachWorktreeReparsePoints(rootDir, { fsOps = fs } = {}) {
  const result = { ok: true, missing: false, rootDetached: false, detachedCount: 0 };
  let rootStat;
  try {
    rootStat = fsOps.lstatSync(rootDir);
    if (rootStat.isSymbolicLink()) {
      detachLinkShell(rootDir, fsOps);
      return { ...result, rootDetached: true, detachedCount: 1 };
    }
    if (!rootStat.isDirectory()) return result;

    const realRoot = fsOps.realpathSync(rootDir);
    const dirs = [rootDir];
    while (dirs.length) {
      const dir = dirs.pop();
      let names;
      try {
        names = fsOps.readdirSync(dir);
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      for (const name of names) {
        const fullPath = path.join(dir, name);
        try {
          const st = fsOps.lstatSync(fullPath);
          if (dir === rootDir && name === '.git' && st.isFile()) continue;
          if (st.isSymbolicLink()) {
            detachLinkShell(fullPath, fsOps);
            result.detachedCount++;
          } else if (st.isDirectory()) {
            const realChild = fsOps.realpathSync(fullPath);
            if (!isPathInsideDir(realChild, realRoot)) {
              throw new Error(
                `Refusing to clean worktree: directory escapes worktree root via reparse/mount point: ${fullPath} -> ${realChild}`,
              );
            }
            dirs.push(fullPath);
          }
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }
    }
    return result;
  } catch (err) {
    if (!rootStat && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { ...result, missing: true };
    }
    return { ...result, ok: false, error: err.message || String(err) };
  }
}

function isWorktreePathMissing(targetPath, fsOps) {
  try {
    fsOps.lstatSync(targetPath);
    return false;
  } catch (err) {
    return err.code === 'ENOENT' || err.code === 'ENOTDIR';
  }
}

export function cleanupWorkerWorktree({
  repoRoot,
  worktreePath,
  branch,
  worktreesRoot = null,
  force = false,
  _fsOps = fs,
  _runGit = runGit,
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

  const detachRes = detachWorktreeReparsePoints(resolvedWt, { fsOps: _fsOps });
  if (!detachRes.ok) {
    result.errors.push(
      `Refusing to run git worktree remove after reparse-point safety check failed: ${detachRes.error}`,
    );
    return result;
  }
  result.worktreeRemoved = detachRes.missing || detachRes.rootDetached;

  if (gitRoot) {
    if (!result.worktreeRemoved) {
      const rmArgs = force
        ? ['worktree', 'remove', '--force', resolvedWt]
        : ['worktree', 'remove', resolvedWt];
      const rmRes = _runGit(rmArgs, gitRoot, 15000);
      if (!rmRes.error && rmRes.status === 0) {
        result.worktreeRemoved = true;
      } else if (isWorktreePathMissing(resolvedWt, _fsOps)) {
        result.worktreeRemoved = true;
      } else if (
        !isRegisteredWorktree(gitRoot, resolvedWt, _runGit) &&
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
    _runGit(['worktree', 'prune'], gitRoot, 5000);

    if (result.worktreeRemoved && branch && String(branch).startsWith('codex-swarm/')) {
      const delRes = _runGit(['branch', force ? '-D' : '-d', branch], gitRoot, 5000);
      if (!delRes.error && delRes.status === 0) {
        result.branchDeleted = true;
      }
    }
  } else if (!result.worktreeRemoved) {
    result.worktreeRemoved = tryRemoveSafeOrphanStub(resolvedWt, worktreesRoot);
    if (!result.worktreeRemoved) {
      result.errors.push(
        'Cannot safely remove worktree: git repository root is missing or unreachable',
      );
    }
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

const AUDIT_TEST_ROLES = new Set(['tester', 'reviewer', 'auditor', 'verifier']);
const AUTHOR_ROLES = new Set(['coder', 'refactor', 'debugger', 'architect']);
const RESEARCH_ROLES = new Set(['researcher', 'explorer']);

function buildRoleQualityGuardrails(role) {
  const norm = String(role || 'coder').trim().toLowerCase();
  if (AUDIT_TEST_ROLES.has(norm)) {
    return [
      '## Quality & Signal Discipline (Mandatory)',
      '- **Zero-finding excellence**: If no real reproducible defect exists in scope, reporting 0 defects with PASS is the highest-quality result. Never lower the bar or invent issues to pad findings.',
      '- **Real-path evidence gate**: Every reported defect MUST cite exact `file:line`, concrete user/public-API trigger steps under normal/default conditions, and observed wrong behavior vs expected.',
      '- **Avoid contrived noise**: Unless the Instructions explicitly ask for adversarial/chaos/fault-injection testing, do NOT report contrived theoretical races, artificial disk EIO/manual JSON tampering, unreachable internal-only invalid inputs, or pure style preferences.',
      '- **Concise prioritization**: Rank strictly by real user impact (P0/P1/P2) and keep the report focused and verifiable.',
    ];
  }
  if (AUTHOR_ROLES.has(norm)) {
    return [
      '## Implementation & Verification Discipline (Mandatory)',
      '- **Minimal root-cause scope**: Stay strictly within assigned owned paths and requirements. Do not refactor unrelated code or add unrequested fallback queues, timers, or extra layers.',
      '- **Evidence before claiming done**: Run targeted verification/tests for every change and report exact commands and observed results (never claim passing without running).',
    ];
  }
  if (RESEARCH_ROLES.has(norm)) {
    return [
      '## Research & Signal Discipline (Mandatory)',
      '- **Fact-based reporting**: Cite exact `file:line` evidence for every finding or behavior you report, and distinguish verified facts from hypotheses.',
      '- **Avoid contrived noise**: Do NOT invent theoretical edge cases, obscure artificial host/filesystem scenarios, or pad reports with speculative issues when the target code behaves cleanly under real usage.',
    ];
  }
  return [];
}

export function buildInitialWorkerPrompt(plan, worker, workspaceInfo) {
  const roleGuardrails = buildRoleQualityGuardrails(worker.role);
  const lines = [
    `# Task for Worker: ${worker.name}`,
    `- Team / Task: ${plan.teamName ? `${plan.teamName} — ` : ''}${plan.swarmTitle}`,
    `- Goal: ${plan.goal}`,
    `- Role: ${worker.role || 'coder'}`,
    `- Sandbox: ${worker.sandbox || 'workspace-write'}`,
    workspaceInfo?.branch
      ? `- Isolated Git Worktree Branch: \`${workspaceInfo.branch}\` (${workspaceInfo.workingDirectory})`
      : `- Working Directory: ${workspaceInfo?.workingDirectory || plan.cwd || process.cwd()}`,
    workspaceInfo?.branch
      ? "- Worktree Safety: Never mount the main repo's `node_modules` or external directories into this worktree via NTFS junctions or symlinks (if temporarily required, detach the link itself before finishing)."
      : null,
    worker.ownedPaths?.length
      ? `- Owned paths (stay strictly within scope): ${worker.ownedPaths.join(', ')}`
      : `- Scope: stay focused on your assigned task and avoid editing unrelated files.`,
    '',
    '## Instructions',
    worker.task || '',
    ...(roleGuardrails.length > 0 ? ['', ...roleGuardrails] : []),
    '',
    '## Output Requirements',
    'Provide a concise summary covering concrete changes made (or verified findings), files touched, verification commands/results, and any remaining risks or blockers.',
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
      const textTruncated =
        isCompleted && hasText && textStr.length > MAX_AGENT_MESSAGE_EVENT_CHARS;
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
              textTruncated,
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
          : `${sliceHeadCodePointSafe(fullCommand, eventBudget - tailLen - 1)}…${sliceTailCodePointSafe(fullCommand, tailLen)}`;
      const boundedCommand =
        unwrapped.length <= MAX_COMMAND_CHARS
          ? unwrapped
          : `${sliceHeadCodePointSafe(unwrapped, MAX_COMMAND_CHARS)}…`;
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
      const validChanges = rawChanges.filter((c) => c && c.path);
      const totalChanges = validChanges.length;
      const changesTruncated = totalChanges > MAX_FILE_CHANGES_PER_EVENT;
      const changes = validChanges
        .slice(0, MAX_FILE_CHANGES_PER_EVENT)
        .map((c) => ({
          path: String(c.path),
          kind: String(c.kind || 'update'),
        }));
      const allFiles = validChanges.map((c) => String(c.path));
      const displayFiles = changes.map((c) => c.path);
      const status = String(
        item.status || (isCompleted ? 'completed' : 'in_progress'),
      );
      const filesText = displayFiles.length
        ? changesTruncated
          ? `${displayFiles.join(', ')} (+${totalChanges - displayFiles.length} more; ${totalChanges} total)`
          : displayFiles.join(', ')
        : 'updated';
      return {
        type,
        itemType,
        ...(itemId ? { itemId } : {}),
        files: allFiles,
        changes,
        totalChanges,
        changesTruncated,
        status,
        activity: allFiles.length
          ? `Edited: ${allFiles.slice(0, 3).join(', ')}${totalChanges > 3 ? ` (+${totalChanges - 3})` : ''}`
          : 'Editing files...',
        text: isCompleted ? `File change (${status}): ${filesText}` : null,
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
  if (summary.textTruncated !== undefined) {
    fields.textTruncated = Boolean(summary.textTruncated);
  }
  if (summary.changes !== undefined) fields.changes = summary.changes;
  if (summary.totalChanges !== undefined) fields.totalChanges = summary.totalChanges;
  if (summary.changesTruncated !== undefined) {
    fields.changesTruncated = Boolean(summary.changesTruncated);
  }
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
  { completed = false, hasOutputField = true, rev = undefined } = {},
) {
  target.updatedAt = nowIso;
  if (rev !== undefined) {
    target.rev = rev;
  }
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
  if (incoming.textTruncated !== undefined) {
    target.textTruncated = Boolean(incoming.textTruncated);
  }
  if (incoming.changes !== undefined) target.changes = incoming.changes;
  if (incoming.totalChanges !== undefined) target.totalChanges = incoming.totalChanges;
  if (incoming.changesTruncated !== undefined) {
    target.changesTruncated = Boolean(incoming.changesTruncated);
  }
  if (incoming.items !== undefined) target.items = incoming.items;
  if (incoming.server !== undefined) target.server = incoming.server;
  if (incoming.tool !== undefined) target.tool = incoming.tool;
  if (incoming.error !== undefined) target.error = incoming.error;
  if (incoming.query !== undefined) target.query = incoming.query;
}

function isStopRequestedForRun(state, runId, claimStartedAtMs) {
  if (!state || typeof state !== 'object') return false;
  if (state.status === 'cancelled') return true;
  if (state.stopRequestedAt) {
    if (state.stopRequestedRunId && runId) {
      return state.stopRequestedRunId === runId;
    }
    if (state.status === 'stopping') return true;
    const reqMs = Date.parse(state.stopRequestedAt);
    if (Number.isFinite(reqMs) && reqMs >= claimStartedAtMs) {
      return true;
    }
  }
  if (
    state.status === 'stopping' &&
    (!state.runId || !runId || state.runId === runId)
  ) {
    return true;
  }
  return false;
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
    lastEventAt: st.lastEventAt || null,
    inCommand: Boolean(st.inCommand),
    activeCommand: st.activeCommand ?? null,
    contextUsage: st.contextUsage ?? null,
    compactionCount: st.compactionCount ?? 0,
    lastCompactedAt: st.lastCompactedAt || null,
    ...(st.compaction ? { compaction: st.compaction } : {}),
    lastMessage: st.lastMessage || '',
    lastMessageItemId: st.lastMessageItemId || null,
    timelineRev: Number.isInteger(st.timelineRev) ? st.timelineRev : 0,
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
    errorCode: st.errorCode || null,
    ...(st.persistError ? { persistError: st.persistError } : {}),
    updatedAt: st.updatedAt || null,
  };
}

export class CodexSwarmRunner {
  /**
   * @param {object} opts
   * @param {import('./store.mjs').CodexSwarmStore} opts.store
   * @param {() => object} [opts.getCatalog]
   * @param {(codexOptions: object) => NativeCodexClient} [opts.createCodexClient]
   * @param {string} [opts.ownerInstanceId]
   * @param {number} [opts.leaseMs]
   * @param {number} [opts.heartbeatIntervalMs]
   * @param {number} [opts.apiIdleTimeoutMs]
   * @param {typeof inspectThreadContextUsage} [opts.inspectThreadContextFn]
   * @param {typeof compactCodexThread} [opts.compactThreadFn]
   */
  constructor({
    store,
    getCatalog = null,
    createCodexClient = null,
    ownerInstanceId = null,
    leaseMs = DEFAULT_LEASE_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    stopPollIntervalMs = DEFAULT_STOP_POLL_INTERVAL_MS,
    apiIdleTimeoutMs = null,
    inspectThreadContextFn = null,
    compactThreadFn = null,
  }) {
    this.store = store;
    this.getCatalog = getCatalog;
    this.createCodexClient = createCodexClient;
    this.apiIdleTimeoutMs = apiIdleTimeoutMs;
    this.inspectThreadContextFn = inspectThreadContextFn ?? inspectThreadContextUsage;
    this.compactThreadFn = compactThreadFn ?? compactCodexThread;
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
    /** @type {Map<string, { planId: string, workerName: string, controller: AbortController, promise: Promise<any> | null, startedAt: number, runId: string }>} */
    this.activeRuns = new Map();
    /** @type {Set<string>} */
    this.launchingWorkers = new Set();
    /** @type {Map<string, object>} */
    this.failedPersistStates = new Map();
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.failedPersistFlushTimer = null;
    this.failedPersistFlushAttempts = 0;
  }

  #withWorkerLock(planId, workerName, fn, lockOptions = {}) {
    if (typeof this.store.withWorkerLock === 'function') {
      return this.store.withWorkerLock(planId, workerName, fn, lockOptions);
    }
    return this.store.withWorkerLeaseLock(planId, workerName, fn, lockOptions);
  }

  #updateWorkerStateLocked(
    planId,
    workerName,
    updaterFn,
    { timeoutMs = 2000, allowClearStop = false } = {},
  ) {
    const lockOptions = { timeoutMs };
    if (typeof this.store.updateWorkerState === 'function') {
      return this.store.updateWorkerState(planId, workerName, updaterFn, {
        lockOptions,
        allowClearStop,
      });
    }
    return this.#withWorkerLock(
      planId,
      workerName,
      () => {
        const current = this.store.getWorkerState(planId, workerName);
        const rawPatch =
          typeof updaterFn === 'function' ? updaterFn(current) : updaterFn;
        if (rawPatch === null || rawPatch === false) {
          return current;
        }
        const patch =
          rawPatch && typeof rawPatch === 'object' ? { ...rawPatch } : {};
        if (
          current &&
          current.stopRequestedAt &&
          !allowClearStop &&
          patch.status !== 'completed' &&
          patch.status !== 'failed' &&
          patch.status !== 'cancelled' &&
          patch.status !== 'interrupted'
        ) {
          if (!patch.stopRequestedAt) patch.stopRequestedAt = current.stopRequestedAt;
          if (!patch.stopRequestedBy && current.stopRequestedBy) {
            patch.stopRequestedBy = current.stopRequestedBy;
          }
          if (!patch.stopRequestedRunId && current.stopRequestedRunId) {
            patch.stopRequestedRunId = current.stopRequestedRunId;
          }
          if (current.status === 'stopping' && patch.status === 'running') {
            patch.status = 'stopping';
          }
        }
        return this.store.upsertWorkerState(planId, workerName, patch);
      },
      lockOptions,
    );
  }

  #rememberFailedPersistState(key, state) {
    if (!key || !state) return;
    if (this.failedPersistStates.has(key)) {
      this.failedPersistStates.delete(key);
    }
    this.failedPersistStates.set(key, state);
    while (this.failedPersistStates.size > MAX_FAILED_PERSIST_CACHE) {
      const oldestKey = this.failedPersistStates.keys().next().value;
      if (oldestKey === undefined) break;
      this.failedPersistStates.delete(oldestKey);
    }
    this.failedPersistFlushAttempts = 0;
    this.#scheduleFailedPersistFlush();
  }

  flushFailedPersistState(planId, workerName) {
    const key = this.runKey(planId, workerName);
    const pending = this.failedPersistStates.get(key);
    if (!pending) return false;
    if (this.activeRuns.has(key) || this.launchingWorkers.has(key)) return false;
    try {
      const plan = this.store.getPlan(planId);
      if (!plan) {
        this.failedPersistStates.delete(key);
        return false;
      }
      let staleDropped = false;
      let wrotePatch = false;
      const persisted = this.#updateWorkerStateLocked(
        planId,
        workerName,
        (latest) => {
          if (!latest) {
            // Worker state was reclaimed/deleted on disk; never resurrect it.
            staleDropped = true;
            return null;
          }
          if (
            latest.runId &&
            pending._sourceRunId &&
            latest.runId !== pending._sourceRunId
          ) {
            // Superseded by a newer run (e.g. another instance); drop stale entry.
            staleDropped = true;
            return null;
          }
          if (
            latest.status !== 'running' &&
            latest.status !== 'stopping' &&
            latest.status !== 'pending'
          ) {
            // Disk already transitioned to a terminal state; don't overwrite it.
            staleDropped = true;
            return null;
          }
          if (
            latest.ownerInstanceId &&
            latest.ownerInstanceId !== this.ownerInstanceId &&
            isWorkerLeaseAlive(latest, { leaseMs: this.leaseMs })
          ) {
            staleDropped = true;
            return null;
          }
          const {
            persistError: _pe,
            persistErrorCode: _pec,
            _sourceRunId: _srid,
            ...cleanPending
          } = pending;
          wrotePatch = true;
          return {
            ...cleanPending,
            ownerInstanceId: null,
            ownerPid: null,
            heartbeatAt: null,
            runId: null,
            activeTurnId: null,
            stopRequestedAt: null,
            stopRequestedBy: null,
            stopRequestedRunId: null,
          };
        },
        { timeoutMs: 500, allowClearStop: true },
      );
      if (staleDropped) {
        this.failedPersistStates.delete(key);
        return false;
      }
      if (wrotePatch && persisted) {
        this.failedPersistStates.delete(key);
        return true;
      }
    } catch {
      // Transient I/O still failing; leave in queue for next retry
    }
    return false;
  }

  flushAllFailedPersistStates() {
    let flushed = 0;
    for (const [key, state] of [...this.failedPersistStates.entries()]) {
      if (!state?.planId || !state?.workerName) {
        this.failedPersistStates.delete(key);
        continue;
      }
      if (this.flushFailedPersistState(state.planId, state.workerName)) {
        flushed++;
      }
    }
    return flushed;
  }

  #scheduleFailedPersistFlush() {
    if (this.failedPersistFlushTimer || this.failedPersistStates.size === 0) return;
    // R18: Keep retrying at capped 5s backoff while queue is non-empty so zero-polling
    // coordinators never hang on transient EIO exceeding 30 ticks; stops as soon as empty.
    const delayMs = Math.min(
      5000,
      300 * Math.pow(1.5, Math.min(10, this.failedPersistFlushAttempts)),
    );
    this.failedPersistFlushTimer = setTimeout(() => {
      this.failedPersistFlushTimer = null;
      this.failedPersistFlushAttempts++;
      this.flushAllFailedPersistStates();
      if (this.failedPersistStates.size > 0) {
        this.#scheduleFailedPersistFlush();
      } else {
        this.failedPersistFlushAttempts = 0;
      }
    }, Math.round(delayMs));
    if (typeof this.failedPersistFlushTimer.unref === 'function') {
      this.failedPersistFlushTimer.unref();
    }
  }

  getEffectiveWorkerStates(planId) {
    this.flushAllFailedPersistStates();
    const diskStates = this.store.listWorkerStates(planId);
    const byName = new Map();
    for (const st of diskStates) {
      if (st?.workerName) byName.set(st.workerName, st);
    }
    const prefix = `${planId}:`;
    for (const [key, fallback] of this.failedPersistStates.entries()) {
      if (!key.startsWith(prefix) || !fallback?.workerName) continue;
      if (fallback.planId !== planId) continue;
      const disk = byName.get(fallback.workerName);
      if (!disk) continue;
      if (
        disk.runId &&
        fallback._sourceRunId &&
        disk.runId !== fallback._sourceRunId
      ) {
        continue;
      }
      if (
        disk.status === 'running' ||
        disk.status === 'stopping' ||
        disk.status === 'pending'
      ) {
        byName.set(fallback.workerName, fallback);
      }
    }
    return [...byName.values()];
  }

  #finalizePrelaunchCancelled(
    planId,
    workerName,
    { baseState = null, workspaceInfo = null, worker = null } = {},
  ) {
    const key = this.runKey(planId, workerName);
    const nowIso = new Date().toISOString();
    const stopBy =
      String(baseState?.stopRequestedBy || 'remote instance').trim() ||
      'remote instance';
    const cancelText = `Stop requested before Codex launch (${stopBy})`;
    const workspacePatch = workspaceInfo
      ? {
          workingDirectory: workspaceInfo.workingDirectory,
          worktreePath: workspaceInfo.worktreePath,
          branch: workspaceInfo.branch,
          repoRoot: workspaceInfo.repoRoot,
        }
      : {};
    let finalState = null;

    try {
      finalState = this.#updateWorkerStateLocked(
        planId,
        workerName,
        (current) => {
          const cur = current || baseState || {};
          const nextRev =
            (Number.isInteger(cur.timelineRev) ? cur.timelineRev : 0) + 1;
          const recent = Array.isArray(cur.recentEvents)
            ? cur.recentEvents.slice(-(MAX_RECENT_EVENTS - 2))
            : [];
          if (workspaceInfo?.note) {
            recent.push({
              ts: nowIso,
              updatedAt: nowIso,
              rev: nextRev,
              type: 'workspace',
              text: workspaceInfo.note,
            });
          }
          const cancelRev = workspaceInfo?.note ? nextRev + 1 : nextRev;
          recent.push({
            ts: nowIso,
            updatedAt: nowIso,
            rev: cancelRev,
            type: 'cancelled',
            text: cancelText,
          });
          return {
            status: 'cancelled',
            ...(worker
              ? {
                  model: worker.model,
                  modelDisplayName: worker.modelDisplayName || worker.model,
                  reasoningEffort: worker.reasoningEffort,
                  serviceTier: worker.serviceTier || 'default',
                  sandbox: worker.sandbox || 'workspace-write',
                  workspace: worker.workspace || 'share',
                }
              : {}),
            ...workspacePatch,
            ownerInstanceId: null,
            ownerPid: null,
            heartbeatAt: null,
            runId: null,
            activeTurnId: null,
            stopRequestedAt: null,
            stopRequestedBy: null,
            stopRequestedRunId: null,
            currentActivity: 'Stop requested by remote instance',
            lastDurationMs: 0,
            finishedAt: nowIso,
            error: null,
            recentEvents: recent,
            timelineRev: cancelRev,
          };
        },
        { timeoutMs: 2000, allowClearStop: true },
      );
      this.failedPersistStates.delete(key);
    } catch (persistErr) {
      const errMsg = persistErr?.message || String(persistErr);
      console.error(
        `[codex-swarm] failed to persist pre-launch cancel for ${planId}/${workerName}: ${errMsg}`,
      );
      finalState = {
        ...(baseState || {}),
        ...workspacePatch,
        planId,
        workerName,
        status: 'cancelled',
        ownerInstanceId: null,
        ownerPid: null,
        heartbeatAt: null,
        runId: null,
        stopRequestedAt: null,
        stopRequestedBy: null,
        stopRequestedRunId: null,
        currentActivity: 'Stop requested by remote instance',
        finishedAt: nowIso,
        error: null,
        persistError: errMsg,
        ...(baseState?.runId ? { _sourceRunId: baseState.runId } : {}),
      };
      this.#rememberFailedPersistState(key, finalState);
    }

    this.events.emit('worker:settled', {
      planId,
      workerName,
      status: 'cancelled',
      state: finalState,
    });
    return finalState;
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
    try {
      const binInfo = resolveCodexBinaryInfo();
      codexOptions.codexPathOverride = binInfo.executablePath;
      codexOptions.pathDirs = binInfo.pathDirs;
    } catch (err) {
      // Injected clients can run without a local Codex installation.
      if (!this.createCodexClient) throw err;
    }
    if (serviceTier && serviceTier !== 'default') {
      codexOptions.config = { service_tier: serviceTier === 'off' ? '' : serviceTier };
    }
    return this.createCodexClient
      ? this.createCodexClient(codexOptions)
      : new NativeCodexClient(codexOptions);
  }

  /**
   * Atomically validate plan is approved (inside plan lock), transition it to
   * `launched`, and immediately launch all workers concurrently in the background.
   * Returns in <1s without waiting for model turns.
   *
   * Optional `retryFailedWorkers`:
   * - `true`: retry failed workers that have no resumable threadId (startup failures)
   * - `string[]`: retry only the specifically named failed workers
   */
  startPlan(planId, { retryFailedWorkers = false } = {}) {
    const cleanPlanId = String(planId || '').trim();
    if (!cleanPlanId) {
      const err = new Error(`Plan "${planId}" not found.`);
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }

    // R25: Reject empty or blank-entry retryFailedWorkers arrays fail-closed BEFORE
    // mutating plan status from 'approved' to 'launched'.
    let explicitRetrySet = null;
    if (Array.isArray(retryFailedWorkers)) {
      if (
        retryFailedWorkers.length === 0 ||
        retryFailedWorkers.some((name) => typeof name !== 'string' || !name.trim())
      ) {
        const err = new Error(
          'INVALID_RETRY_WORKERS: retryFailedWorkers array must contain non-blank worker names.',
        );
        err.code = 'INVALID_RETRY_WORKERS';
        throw err;
      }
      explicitRetrySet = new Set(retryFailedWorkers.map((name) => name.trim()));
    }

    // B2: Atomic cancel-vs-launch guard — verify status === 'approved' (or already
    // 'launched' idempotently) and write status = 'launched' + launchedAt inside ONE plan lock.
    const alreadyStarted = new Map();
    const launchedPlan = this.store.withPlanLock(cleanPlanId, () => {
      const plan = this.store.assertPlanApproved(cleanPlanId);
      if (explicitRetrySet && explicitRetrySet.size > 0) {
        const rosterNames = new Set((plan.workers || []).map((w) => w.name));
        const unknown = [...explicitRetrySet].filter((n) => !rosterNames.has(n));
        if (unknown.length > 0) {
          const err = new Error(
            `Worker(s) not found in plan "${plan.id}": ${unknown.join(', ')}`,
          );
          err.code = 'WORKER_NOT_FOUND';
          throw err;
        }
      }
      const wasAlreadyLaunched = plan.status === 'launched';
      let planModified = false;

      for (const w of plan.workers || []) {
        if (wasAlreadyLaunched && !this.failedPersistStates.has(this.runKey(plan.id, w.name))) {
          const state = this.store.getWorkerState(plan.id, w.name);
          const retry = state?.status === 'failed' &&
            (explicitRetrySet?.has(w.name) || (retryFailedWorkers === true && !state.threadId));
          if (state && state.status !== 'pending' && !retry) {
            alreadyStarted.set(w.name, state);
            continue;
          }
        }
        const concreteEffort = this.ensureConcreteEffort(w);
        if (w.reasoningEffort !== concreteEffort) {
          w.reasoningEffort = concreteEffort;
          planModified = true;
        }
      }

      if (!wasAlreadyLaunched || !plan.launchedAt || planModified) {
        plan.status = 'launched';
        plan.launchedAt = plan.launchedAt || new Date().toISOString();
        return this.store.savePlan(plan);
      }
      return plan;
    });

    const workerSummaries = [];
    const retriedWorkers = [];
    const startedWorkers = [];
    const newlyStartedWorkers = [];
    const allWorkers = launchedPlan.workers || [];

    for (let idx = 0; idx < allWorkers.length; idx++) {
      const w = allWorkers[idx];
      const key = this.runKey(launchedPlan.id, w.name);
      if (alreadyStarted.has(w.name) || this.activeRuns.has(key) || this.launchingWorkers.has(key)) {
        const cur = alreadyStarted.get(w.name) || this.store.getWorkerState(launchedPlan.id, w.name);
        if (cur) {
          workerSummaries.push(formatWorkerSummary(cur));
        }
        startedWorkers.push(w.name);
        continue;
      }

      // V5: Flush any previously failed terminal write before checking lease
      this.flushFailedPersistState(launchedPlan.id, w.name);

      const retryFailedMode =
        explicitRetrySet && explicitRetrySet.has(w.name)
          ? 'explicit'
          : retryFailedWorkers === true
            ? 'no_thread'
            : null;

      this.launchingWorkers.add(key);
      try {
        const runId = generateRunId();
        const claimStartedAtMs = Date.now();
        const claimStartedIso = new Date(claimStartedAtMs).toISOString();

        let claim;
        try {
          claim = this.store.claimWorkerLease(launchedPlan.id, w.name, {
          ownerInstanceId: this.ownerInstanceId,
          ownerPid: process.pid,
          leaseMs: this.leaseMs,
          runId,
          activeTurnId: runId,
          mode: 'start',
          retryFailedMode,
          allowRetryFailed: Boolean(retryFailedMode),
          nowMs: claimStartedAtMs,
          buildInitialState: (existing) => {
            const isFailedRetry = Boolean(
              existing?.status === 'failed' && Boolean(retryFailedMode),
            );
            const retiredThreadIds = Array.isArray(existing?.retiredThreadIds)
              ? [
                  ...new Set(
                    existing.retiredThreadIds
                      .map((id) => String(id || '').trim())
                      .filter(Boolean),
                  ),
                ]
              : [];
            if (
              isFailedRetry &&
              existing?.threadId &&
              !existing.sessionReclaimedAt
            ) {
              const prevThreadId = String(existing.threadId).trim();
              if (prevThreadId && !retiredThreadIds.includes(prevThreadId)) {
                retiredThreadIds.push(prevThreadId);
              }
            }
            const hasExistingWorktree = Boolean(
              existing?.worktreePath && !existing.worktreeReclaimedAt,
            );
            return {
              model: w.model,
              modelDisplayName: w.modelDisplayName || w.model,
              reasoningEffort: w.reasoningEffort,
              serviceTier: w.serviceTier || 'default',
              sandbox: w.sandbox || 'workspace-write',
              workspace: w.workspace || 'share',
              workingDirectory: existing?.workingDirectory || '',
              worktreePath: hasExistingWorktree ? existing.worktreePath : null,
              branch: hasExistingWorktree ? existing.branch || null : null,
              repoRoot: hasExistingWorktree ? existing.repoRoot || null : null,
              threadId: isFailedRetry ? null : existing?.threadId || null,
              contextUsage: null,
              compactionCount: 0,
              lastCompactedAt: null,
              compaction: null,
              ...(retiredThreadIds.length > 0 ? { retiredThreadIds } : {}),
              ...(isFailedRetry
                ? {
                    archivedAt: null,
                    memoryState: null,
                    sessionReclaimedAt: null,
                    reclaimedAt: null,
                    worktreeReclaimedAt: null,
                    worktreeCleaned: false,
                    reclaimError: null,
                  }
                : {}),
              runId,
              activeTurnId: runId,
              turnStartedAt: claimStartedIso,
              lastEventAt: claimStartedIso,
              inCommand: false,
              activeCommand: null,
              errorCode: null,
              lastDurationMs: null,
              currentActivity: isFailedRetry
                ? 'Retrying startup...'
                : 'Preparing workspace...',
              lastMessage: '',
              lastMessageItemId: null,
              timelineRev:
                (Number.isInteger(existing?.timelineRev) ? existing.timelineRev : 0) + 1,
              recentEvents: [],
            };
          },
        });
        } catch (claimErr) {
          // R17: Annotate partial launch failures with started/unstarted roster names
          // so callers know which workers launched and can safely replay codex_swarm_run.
          if (claimErr && typeof claimErr === 'object') {
            claimErr.partialLaunch = true;
            claimErr.startedWorkers = [...startedWorkers];
            claimErr.unstartedWorkers = allWorkers.slice(idx).map((x) => x.name);
            claimErr.replayable = true;
          }
          throw claimErr;
        }
        if (!claim.claimed) {
          if (claim.state) {
            workerSummaries.push(formatWorkerSummary(claim.state));
          }
          startedWorkers.push(w.name);
          continue;
        }
        startedWorkers.push(w.name);
        this.failedPersistStates.delete(key);
        if (claim.previousState?.status === 'failed' && Boolean(retryFailedMode)) {
          retriedWorkers.push(w.name);
        }

        const effectiveRunId = claim.runId || claim.state?.runId || runId;

        // B3: If stop was already requested during/before lease claim, abort immediately without launching Codex!
        if (
          claim.stopRequested ||
          isStopRequestedForRun(claim.state, effectiveRunId, claimStartedAtMs)
        ) {
          const cancelledState = this.#finalizePrelaunchCancelled(
            launchedPlan.id,
            w.name,
            { baseState: claim.state, worker: w },
          );
          workerSummaries.push(formatWorkerSummary(cancelledState));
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
          let stoppedDuringPrep = false;

          initialState = this.#updateWorkerStateLocked(
            launchedPlan.id,
            w.name,
            (current) => {
              if (isStopRequestedForRun(current, effectiveRunId, claimStartedAtMs)) {
                stoppedDuringPrep = true;
                return null;
              }
              const nextRev =
                (Number.isInteger(current?.timelineRev) ? current.timelineRev : 0) + 1;
              const initialEvents = [
                {
                  ts: nowIso,
                  updatedAt: nowIso,
                  rev: nextRev,
                  type: 'workspace',
                  text: workspaceInfo.note,
                },
              ];
              return {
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
                runId: effectiveRunId,
                activeTurnId: effectiveRunId,
                heartbeatAt: nowIso,
                lastEventAt: nowIso,
                inCommand: false,
                activeCommand: null,
                turnStartedAt: claimStartedIso,
                lastDurationMs: null,
                currentActivity: 'Starting Codex thread...',
                lastMessage: '',
                lastMessageItemId: null,
                finishedAt: null,
                error: null,
                recentEvents: initialEvents,
                timelineRev: nextRev,
              };
            },
            { timeoutMs: 2000 },
          );

          if (
            stoppedDuringPrep ||
            isStopRequestedForRun(initialState, effectiveRunId, claimStartedAtMs)
          ) {
            const cancelledState = this.#finalizePrelaunchCancelled(
              launchedPlan.id,
              w.name,
              { baseState: initialState, workspaceInfo, worker: w },
            );
            workerSummaries.push(formatWorkerSummary(cancelledState));
            continue;
          }

          this.#launchTurn({
            plan: launchedPlan,
            worker: w,
            prompt,
            resumeThreadId: null,
            workingDirectory: workspaceInfo.workingDirectory,
            runId: effectiveRunId,
            claimStartedAtMs,
            initialExistingState: initialState || claim.state || null,
          });
          newlyStartedWorkers.push(w.name);
        } catch (err) {
          const failNow = new Date().toISOString();
          const errMsg = err?.message || String(err);
          const preservedWorkingDirectory =
            workspaceInfo?.workingDirectory || claim.state?.workingDirectory || '';
          const preservedWorktreePath =
            workspaceInfo !== null
              ? workspaceInfo.worktreePath
              : claim.state?.worktreePath || null;
          const preservedBranch =
            workspaceInfo !== null
              ? workspaceInfo.branch
              : claim.state?.branch || null;
          const preservedRepoRoot =
            workspaceInfo !== null
              ? workspaceInfo.repoRoot
              : claim.state?.repoRoot || null;
          const fallbackFailed = {
            planId: launchedPlan.id,
            workerName: w.name,
            status: 'failed',
            model: w.model,
            modelDisplayName: w.modelDisplayName || w.model,
            reasoningEffort: w.reasoningEffort,
            serviceTier: w.serviceTier || 'default',
            sandbox: w.sandbox || 'workspace-write',
            workspace: w.workspace || 'share',
            workingDirectory: preservedWorkingDirectory,
            worktreePath: preservedWorktreePath,
            branch: preservedBranch,
            repoRoot: preservedRepoRoot,
            ownerInstanceId: null,
            ownerPid: null,
            heartbeatAt: null,
            runId: null,
            activeTurnId: null,
            stopRequestedAt: null,
            stopRequestedBy: null,
            stopRequestedRunId: null,
            currentActivity: `Failed: ${compactText(errMsg, 90)}`,
            lastDurationMs: Math.max(0, Date.now() - claimStartedAtMs),
            finishedAt: failNow,
            error: errMsg,
            recentEvents: [
              {
                ts: failNow,
                updatedAt: failNow,
                rev: 1,
                type: 'error',
                text: errMsg,
              },
            ],
            timelineRev: 1,
          };
          let failedState = fallbackFailed;
          try {
            failedState = this.#updateWorkerStateLocked(
              launchedPlan.id,
              w.name,
              (current) => {
                const nextRev =
                  (Number.isInteger(current?.timelineRev) ? current.timelineRev : 0) + 1;
                return {
                  ...fallbackFailed,
                  workingDirectory:
                    workspaceInfo?.workingDirectory ||
                    current?.workingDirectory ||
                    preservedWorkingDirectory,
                  worktreePath:
                    workspaceInfo !== null
                      ? workspaceInfo.worktreePath
                      : current?.worktreePath ?? preservedWorktreePath,
                  branch:
                    workspaceInfo !== null
                      ? workspaceInfo.branch
                      : current?.branch ?? preservedBranch,
                  repoRoot:
                    workspaceInfo !== null
                      ? workspaceInfo.repoRoot
                      : current?.repoRoot ?? preservedRepoRoot,
                  recentEvents: [
                    {
                      ts: failNow,
                      updatedAt: failNow,
                      rev: nextRev,
                      type: 'error',
                      text: errMsg,
                    },
                  ],
                  timelineRev: nextRev,
                };
              },
              { timeoutMs: 2000, allowClearStop: true },
            );
          } catch (persistErr) {
            const pErr = persistErr?.message || String(persistErr);
            console.error(
              `[codex-swarm] failed to persist start failure for ${launchedPlan.id}/${w.name}: ${pErr}`,
            );
            failedState = {
              ...fallbackFailed,
              _sourceRunId: effectiveRunId,
              persistError: pErr,
            };
            this.#rememberFailedPersistState(key, failedState);
          }
          workerSummaries.push(formatWorkerSummary(failedState));
          continue;
        }

        let currentState = initialState;
        try {
          currentState =
            this.store.getWorkerState(launchedPlan.id, w.name) || initialState;
        } catch {
          // keep in-memory initialState on transient read failure
        }
        workerSummaries.push(formatWorkerSummary(currentState));
      } finally {
        this.launchingWorkers.delete(key);
      }
    }

    return {
      plan: launchedPlan,
      workers: workerSummaries,
      newlyStartedWorkers,
      ...(retriedWorkers.length > 0 ? { retriedWorkers } : {}),
    };
  }

  #inspectContext(state, options = {}) {
    const catalog = this.getCatalog?.();
    return this.inspectThreadContextFn(state?.threadId || null, {
      modelSlug: state?.model,
      catalog,
      modelsCachePath: catalog?.cachePath,
      existingCompactionCount: Math.max(state?.compactionCount || 0, state?.contextUsage?.compactedCount || 0),
      ...options,
    });
  }

  inspectWorkerContext(planId, workerName, options = {}) {
    return this.#inspectContext(this.store.getWorkerState(planId, workerName), options);
  }

  async #refreshTerminalContext(state) {
    try {
      const measurement = this.#inspectContext(state);
      const contextUsage = measurement?.then ? await measurement : measurement;
      if (!contextUsage) return;
      this.#updateWorkerStateLocked(state.planId, state.workerName, (current) => {
        // A delayed measurement must not update a resumed or reclaimed thread.
        if (current?.threadId !== state.threadId || current.finishedAt !== state.finishedAt ||
            current.sessionReclaimedAt || current.archivedAt ||
            current.compactionCount !== state.compactionCount) return null;
        return { contextUsage };
      }, { timeoutMs: 0 });
      state.contextUsage = contextUsage;
    } catch {
      // The turn is already persisted. Context telemetry is best effort.
    }
  }

  async compactWorkerThread(planId, workerName) {
    return this.#withWorkerLock(planId, workerName, async () => {
      const state = this.store.getWorkerState(planId, workerName);
      if (this.isWorkerActive(planId, workerName) || this.launchingWorkers.has(this.runKey(planId, workerName)) ||
          state?.status === 'running' || state?.status === 'stopping') {
        return { ok: false, errorCode: 'WORKER_BUSY', error: `Worker "${workerName}" is currently running.` };
      }
      if (!state?.threadId) {
        return { ok: false, errorCode: 'NO_THREAD_ID', error: `Worker "${workerName}" has no persisted threadId.` };
      }
      if (state.archivedAt || state.memoryState === 'archived') {
        return { ok: false, errorCode: 'WORKER_ARCHIVED', error: `Worker "${workerName}" is archived.` };
      }
      if (state.sessionReclaimedAt || state.reclaimedAt) {
        return { ok: false, errorCode: 'SESSION_RECLAIMED', error: `Worker "${workerName}" session was reclaimed.` };
      }

      const result = await this.compactThreadFn(state.threadId);
      if (!result.ok) return result;
      const compactionCount = Math.max(state.compactionCount || 0, state.contextUsage?.compactedCount || 0) + 1;
      const lastCompactedAt = new Date().toISOString();
      const timelineRev = (state.timelineRev || 0) + 1;
      const recentEvents = (state.recentEvents || []).slice(-(MAX_RECENT_EVENTS - 1));
      recentEvents.push({
        ts: lastCompactedAt, updatedAt: lastCompactedAt, rev: timelineRev,
        type: 'context_compacted', text: `Context compacted (#${compactionCount})`,
      });
      let contextUsage = null;
      try {
        contextUsage = await this.#inspectContext({ ...state, compactionCount });
      } catch {
        // A failed measurement must not discard a completed compaction.
      }
      this.#updateWorkerStateLocked(planId, workerName, {
        compactionCount, lastCompactedAt, contextUsage, timelineRev,
        recentEvents: trimEventsToByteBudget(recentEvents, MAX_TURN_EVENTS_PAYLOAD_BYTES),
      });
      return { ...result, compactionCount, lastCompactedAt, contextUsage };
    });
  }

  /**
   * Send a follow-up message to an existing Codex worker by resuming its persisted threadId.
   * Starts asynchronously in the background and returns immediately.
   */
  sendWorkerMessage(planId, workerName, message, { contextUsage, compaction } = {}) {
    if (typeof message !== 'string' || !message.trim()) {
      const err = new Error('INVALID_MESSAGE: Follow-up message cannot be empty or whitespace-only.');
      err.code = 'INVALID_MESSAGE';
      throw err;
    }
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
    // V5: Ensure any earlier transient terminal persist error is flushed before claiming resume lease
    this.flushFailedPersistState(planId, workerName);

    this.launchingWorkers.add(key);
    try {
      let resolvedWorkingDirectory = '';
      let concreteEffort = worker.reasoningEffort;
      const runId = generateRunId();
      const claimStartedAtMs = Date.now();
      const claimStartedIso = new Date(claimStartedAtMs).toISOString();

      const claim = this.store.claimWorkerLease(planId, workerName, {
        ownerInstanceId: this.ownerInstanceId,
        ownerPid: process.pid,
        leaseMs: this.leaseMs,
        runId,
        activeTurnId: runId,
        mode: 'resume',
        nowMs: claimStartedAtMs,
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

          const nowIso = leasePatch.heartbeatAt || claimStartedIso;
          const nextRev =
            (Number.isInteger(existing?.timelineRev) ? existing.timelineRev : 0) + 1;
          const recentEvents = Array.isArray(existing.recentEvents)
            ? existing.recentEvents.slice(-(MAX_RECENT_EVENTS - 1))
            : [];
          recentEvents.push({
            ts: nowIso,
            updatedAt: nowIso,
            rev: nextRev,
            type: 'followup',
            text: `Follow-up sent: ${compactText(message, 100)}`,
          });

          return {
            runId,
            activeTurnId: runId,
            turnStartedAt: claimStartedIso,
            lastEventAt: claimStartedIso,
            inCommand: false,
            activeCommand: null,
            errorCode: null,
            contextUsage: contextUsage ?? existing.contextUsage ?? null,
            compaction: compaction ?? null,
            lastDurationMs: null,
            currentActivity: 'Resuming thread...',
            lastMessage: '',
            lastMessageItemId: null,
            timelineRev: nextRev,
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
        if (claim.reason === 'archived') {
          const archivedAt = claim.state?.archivedAt || 'earlier';
          const err = new Error(
            `WORKER_ARCHIVED: Worker "${workerName}" was already archived at ${archivedAt} and cannot be resumed. Start a fresh worker via codex_plan_create instead.`,
          );
          err.code = 'WORKER_ARCHIVED';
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
      this.failedPersistStates.delete(key);

      const effectiveRunId = claim.runId || claim.state?.runId || runId;
      if (
        claim.stopRequested ||
        isStopRequestedForRun(claim.state, effectiveRunId, claimStartedAtMs)
      ) {
        const cancelledState = this.#finalizePrelaunchCancelled(
          planId,
          workerName,
          { baseState: claim.state, worker },
        );
        return formatWorkerSummary(cancelledState);
      }

      const resumeThreadId = claim.state?.threadId || claim.previousState?.threadId;
      try {
        this.#launchTurn({
          plan,
          worker: { ...worker, reasoningEffort: concreteEffort },
          prompt: String(message || ''),
          resumeThreadId,
          workingDirectory: resolvedWorkingDirectory,
          runId: effectiveRunId,
          claimStartedAtMs,
          initialExistingState: claim.state || claim.previousState || null,
        });
      } catch (err) {
        const failNow = new Date().toISOString();
        const errMsg = err?.message || String(err);
        try {
          this.#updateWorkerStateLocked(
            planId,
            workerName,
            (current) => ({
              status: 'failed',
              ownerInstanceId: null,
              ownerPid: null,
              heartbeatAt: null,
              runId: null,
              activeTurnId: null,
              stopRequestedAt: null,
              stopRequestedBy: null,
              stopRequestedRunId: null,
              currentActivity: `Failed: ${compactText(errMsg, 90)}`,
              lastDurationMs: Math.max(0, Date.now() - claimStartedAtMs),
              finishedAt: failNow,
              error: errMsg,
              timelineRev:
                (Number.isInteger(current?.timelineRev) ? current.timelineRev : 0) + 1,
            }),
            { timeoutMs: 2000, allowClearStop: true },
          );
        } catch (persistErr) {
          console.error(
            `[codex-swarm] failed to persist resume failure for ${planId}/${workerName}: ${persistErr?.message || persistErr}`,
          );
        }
        throw err;
      }

      let currentState = claim.state;
      try {
        currentState = this.store.getWorkerState(planId, workerName) || claim.state;
      } catch {
        // fallback to claim.state
      }
      return formatWorkerSummary(currentState);
    } finally {
      this.launchingWorkers.delete(key);
    }
  }

  #launchTurn({
    plan,
    worker,
    prompt,
    resumeThreadId,
    workingDirectory,
    runId = null,
    claimStartedAtMs = Date.now(),
    initialExistingState = null,
  }) {
    const key = this.runKey(plan.id, worker.name);
    const controller = new AbortController();
    const startedAt = Date.now();
    const effectiveRunId = runId || generateRunId();

    // Register runEntry BEFORE starting the async IIFE so even synchronous throws
    // inside buildCodexClient()/startThread() cleanly delete from activeRuns in finally.
    const runEntry = {
      planId: plan.id,
      workerName: worker.name,
      controller,
      promise: null,
      startedAt,
      runId: effectiveRunId,
    };
    this.activeRuns.set(key, runEntry);

    const promise = (async () => {
      let heartbeatTimer = null;
      let stopPollTimer = null;
      let idleWatchdogTimer = null;
      let idleTimedOut = false;
      let idleTimeoutMsg = null;
      let lastEventAtMs = startedAt;
      let lastEventAtIso = new Date(startedAt).toISOString();
      const activeCommands = new Map();
      let deferredFlushTimer = null;
      let turnFinalized = false;
      let settledEmitted = false;
      let flushDirty = false;
      let lastPersistError = null;
      let lastPersistWarnAt = 0;

      const clearDeferredFlush = () => {
        if (deferredFlushTimer) {
          clearTimeout(deferredFlushTimer);
          deferredFlushTimer = null;
        }
      };

      const recordPersistError = (phase, err) => {
        flushDirty = true;
        const msg = err?.message || String(err);
        lastPersistError = msg;
        const now = Date.now();
        if (now - lastPersistWarnAt >= 5000) {
          lastPersistWarnAt = now;
          console.error(
            `[codex-swarm] worker state persistence failed (${phase}) for ${plan.id}/${worker.name}: ${msg}`,
          );
        }
      };

      let remoteStopRequestedBy = null;
      const triggerRemoteStop = (diskState) => {
        if (controller.signal.aborted) return true;
        remoteStopRequestedBy =
          String(diskState?.stopRequestedBy || 'remote instance').trim() ||
          'remote instance';
        controller.abort(
          new Error(`Stop requested by remote instance (${remoteStopRequestedBy})`),
        );
        return true;
      };

      const checkRemoteStopRequest = () => {
        if (controller.signal.aborted) return true;
        try {
          const diskState = this.store.getWorkerState(plan.id, worker.name);
          if (isStopRequestedForRun(diskState, effectiveRunId, claimStartedAtMs)) {
            return triggerRemoteStop(diskState);
          }
        } catch {
          // ignore transient read error while polling stop flag
        }
        return false;
      };

      try {
        // R3: Seed fallback from the authoritative state already read during claimWorkerLease
        // so an initial_read EIO never resets turns, changedFiles, or cumulative totalUsage!
        let existing =
          initialExistingState && typeof initialExistingState === 'object'
            ? initialExistingState
            : {};
        try {
          existing = this.store.getWorkerState(plan.id, worker.name) || existing;
        } catch (readErr) {
          recordPersistError('initial_read', readErr);
        }

        let threadId = resumeThreadId || existing.threadId || null;
        let turnResponse = '';
        let lastMessageItemId = null;
        let turnUsage = null;
        let totalUsage = existing.totalUsage || emptyUsage();
        let turnError = null;
        let turnFailed = false;
        let turnCompleted = false;
        let currentActivity = resumeThreadId ? 'Resuming thread...' : 'Starting Codex thread...';
        let timelineRev =
          Number.isInteger(existing.timelineRev) && existing.timelineRev >= 0
            ? existing.timelineRev
            : 0;
        const nextTimelineRev = () => {
          timelineRev += 1;
          return timelineRev;
        };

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

        const evictOrphanedMapEntries = (removedTurn, removedRecent) => {
          if (removedTurn.length === 0 && removedRecent.length === 0) return;
          const turnSet = removedTurn.length ? new Set(removedTurn) : null;
          const recentSet = removedRecent.length ? new Set(removedRecent) : null;
          for (const [id, pair] of turnItemEntries.entries()) {
            if (turnSet && pair.turnEntry && turnSet.has(pair.turnEntry)) {
              pair.turnEntry = null;
            }
            if (recentSet && pair.recentEntry && recentSet.has(pair.recentEntry)) {
              pair.recentEntry = null;
            }
            if (!pair.turnEntry && !pair.recentEntry) {
              turnItemEntries.delete(id);
            }
          }
          if (recentSet) {
            for (const [errNorm, ref] of turnErrorEntries.entries()) {
              if (recentSet.has(ref)) {
                turnErrorEntries.delete(errNorm);
              }
            }
          }
        };

        const pushTurnAndTrim = (entry) => {
          turnEvents.push(entry);
          if (turnEvents.length > MAX_TURN_EVENTS) {
            return turnEvents.splice(0, turnEvents.length - MAX_TURN_EVENTS);
          }
          return [];
        };

        const pushRecentAndTrim = (entry) => {
          recentEvents.push(entry);
          if (recentEvents.length > MAX_RECENT_EVENTS) {
            return recentEvents.splice(0, recentEvents.length - MAX_RECENT_EVENTS);
          }
          return [];
        };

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
          const rev = nextTimelineRev();

          if (fields.itemId) {
            const existingPair = turnItemEntries.get(fields.itemId);
            if (existingPair) {
              let removedTurn = [];
              let removedRecent = [];

              if (existingPair.turnEntry && turnEvents.includes(existingPair.turnEntry)) {
                updateEventEntryInPlace(existingPair.turnEntry, fields, nowIso, {
                  completed,
                  hasOutputField,
                  rev,
                });
              } else {
                const newTurnEntry = {
                  ts: nowIso,
                  updatedAt: nowIso,
                  rev,
                  ...(completed ? { completedAt: nowIso } : {}),
                  ...fields,
                };
                removedTurn = pushTurnAndTrim(newTurnEntry);
                existingPair.turnEntry = newTurnEntry;
              }

              if (
                existingPair.recentEntry &&
                recentEvents.includes(existingPair.recentEntry)
              ) {
                updateEventEntryInPlace(existingPair.recentEntry, fields, nowIso, {
                  completed,
                  hasOutputField,
                  rev,
                });
              } else {
                const newRecentEntry = {
                  ts: nowIso,
                  updatedAt: nowIso,
                  rev,
                  ...(completed ? { completedAt: nowIso } : {}),
                  ...fields,
                };
                removedRecent = pushRecentAndTrim(newRecentEntry);
                existingPair.recentEntry = newRecentEntry;
              }

              evictOrphanedMapEntries(removedTurn, removedRecent);
              return;
            }
          }

          const baseEntry = {
            ts: nowIso,
            updatedAt: nowIso,
            rev,
            ...(completed ? { completedAt: nowIso } : {}),
            ...fields,
          };
          const turnEntry = { ...baseEntry };
          const recentEntry = { ...baseEntry };
          const removedTurn = pushTurnAndTrim(turnEntry);
          const removedRecent = pushRecentAndTrim(recentEntry);
          if (fields.itemId) {
            turnItemEntries.set(fields.itemId, { turnEntry, recentEntry });
          }
          if (errorNorm) {
            turnErrorEntries.set(errorNorm, recentEntry);
          }
          evictOrphanedMapEntries(removedTurn, removedRecent);
        };

        const scheduleDeferredFlush = (delayMs) => {
          if (deferredFlushTimer || turnFinalized || controller.signal.aborted) {
            return;
          }
          deferredFlushTimer = setTimeout(() => {
            deferredFlushTimer = null;
            try {
              flushProgress(true);
            } catch (err) {
              recordPersistError('deferred_flush_timer', err);
            }
          }, Math.max(25, delayMs));
          if (typeof deferredFlushTimer.unref === 'function') {
            deferredFlushTimer.unref();
          }
        };

        const flushProgress = (force = false) => {
          try {
            if (turnFinalized || controller.signal.aborted || checkRemoteStopRequest()) {
              clearDeferredFlush();
              return;
            }
            const now = Date.now();
            const elapsed = now - lastFlushAt;
            if (!force && elapsed < DISK_FLUSH_THROTTLE_MS) {
              scheduleDeferredFlush(DISK_FLUSH_THROTTLE_MS - elapsed);
              return;
            }
            clearDeferredFlush();
            lastFlushAt = now;
            const boundedRecent = trimEventsToByteBudget(
              recentEvents.slice(-MAX_RECENT_EVENTS),
              MAX_TURN_EVENTS_PAYLOAD_BYTES,
            );
            let sawRemoteStop = false;
            this.#updateWorkerStateLocked(
              plan.id,
              worker.name,
              (current) => {
                if (isStopRequestedForRun(current, effectiveRunId, claimStartedAtMs)) {
                  sawRemoteStop = true;
                  triggerRemoteStop(current);
                  return null;
                }
                const nextRev = Math.max(
                  timelineRev,
                  Number.isInteger(current?.timelineRev) ? current.timelineRev : 0,
                );
                timelineRev = nextRev;
                return {
                  status: 'running',
                  ownerInstanceId: this.ownerInstanceId,
                  ownerPid: process.pid,
                  runId: effectiveRunId,
                  activeTurnId: effectiveRunId,
                  heartbeatAt: new Date(now).toISOString(),
                  lastEventAt: lastEventAtIso,
                  inCommand: activeCommands.size > 0,
                  activeCommand: activeCommands.size ? [...activeCommands.values()].at(-1) : null,
                  threadId,
                  currentActivity,
                  lastMessage: turnResponse,
                  lastMessageItemId,
                  lastDurationMs: null,
                  changedFiles: [...changedFilesSet],
                  usage: turnUsage,
                  totalUsage,
                  recentEvents: boundedRecent,
                  timelineRev: nextRev,
                };
              },
              { timeoutMs: 500 },
            );
            if (!sawRemoteStop) {
              flushDirty = false;
              lastPersistError = null;
            }
          } catch (err) {
            recordPersistError('flush_progress', err);
            if (!turnFinalized && !controller.signal.aborted) {
              scheduleDeferredFlush(Math.max(DISK_FLUSH_THROTTLE_MS, 1000));
            }
          }
        };

        heartbeatTimer = setInterval(() => {
          try {
            if (this.activeRuns.get(key) !== runEntry || turnFinalized) return;
            if (checkRemoteStopRequest()) return;
            if (flushDirty) {
              flushProgress(true);
              return;
            }
            this.#updateWorkerStateLocked(
              plan.id,
              worker.name,
              (current) => {
                if (isStopRequestedForRun(current, effectiveRunId, claimStartedAtMs)) {
                  triggerRemoteStop(current);
                  return null;
                }
                return {
                  ownerInstanceId: this.ownerInstanceId,
                  ownerPid: process.pid,
                  runId: effectiveRunId,
                  activeTurnId: effectiveRunId,
                  heartbeatAt: new Date().toISOString(),
                };
              },
              { timeoutMs: 500 },
            );
          } catch (err) {
            recordPersistError('heartbeat', err);
          }
        }, this.heartbeatIntervalMs);
        if (typeof heartbeatTimer.unref === 'function') {
          heartbeatTimer.unref();
        }

        stopPollTimer = setInterval(() => {
          try {
            if (this.activeRuns.get(key) !== runEntry || turnFinalized) return;
            checkRemoteStopRequest();
          } catch {
            // never throw from interval callback
          }
        }, this.stopPollIntervalMs);
        if (typeof stopPollTimer.unref === 'function') {
          stopPollTimer.unref();
        }

        let effectiveApiIdleTimeoutMs = this.apiIdleTimeoutMs;
        if (!Number.isFinite(effectiveApiIdleTimeoutMs) || effectiveApiIdleTimeoutMs < 0) {
          let minutes = 10;
          try {
            const effective = this.store.getEffectiveSettings?.(plan.conversationId);
            minutes = (effective?.settings ?? effective)?.workerApiIdleTimeoutMin ?? 10;
          } catch {
            // Keep the default timeout if settings cannot be read.
          }
          effectiveApiIdleTimeoutMs = minutes * 60_000;
        }
        if (effectiveApiIdleTimeoutMs > 0) {
          const intervalMs = Math.min(5000, Math.max(50, Math.floor(effectiveApiIdleTimeoutMs / 4)));
          idleWatchdogTimer = setInterval(() => {
            if (turnFinalized || controller.signal.aborted || activeCommands.size > 0) return;
            const idleMs = Date.now() - lastEventAtMs;
            if (idleMs < effectiveApiIdleTimeoutMs) return;
            idleTimedOut = true;
            idleTimeoutMsg = `Worker timed out after ${formatDurationCompact(idleMs)} with no API/stream events (auto-aborted so coordinator can recover)`;
            controller.abort(new Error(idleTimeoutMsg));
          }, intervalMs);
          idleWatchdogTimer.unref?.();
        }

        let thread;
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

          thread = resumeThreadId
            ? codex.resumeThread(resumeThreadId, threadOptions)
            : codex.startThread(threadOptions);

          // The CLI can stall before the first event or while pulling a later one.
          let iterator;
          const abortPromise = new Promise((_, reject) => {
            if (controller.signal.aborted) {
              reject(controller.signal.reason || new Error('Aborted'));
              return;
            }
            controller.signal.addEventListener(
              'abort',
              () => {
                // Manual stops must wait for startup to exit before worktree cleanup.
                if (iterator || idleTimedOut) reject(controller.signal.reason || new Error('Aborted'));
              },
              { once: true },
            );
          });
          abortPromise.catch(() => {});
          const streamed = await Promise.race([
            thread.runStreamed(prompt, { signal: controller.signal }),
            abortPromise,
          ]);
          iterator = streamed.events[Symbol.asyncIterator]();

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
              if (!ev || typeof ev !== 'object') continue;
              lastEventAtMs = Date.now();
              lastEventAtIso = new Date(lastEventAtMs).toISOString();
              const summary = summarizeSdkEvent(ev);
              if (!summary) {
                flushProgress();
                continue;
              }

              if (summary.itemType === 'command_execution') {
                if (ev.type === 'item.started') activeCommands.set(summary.itemId, summary.command);
                if (ev.type === 'item.completed') activeCommands.delete(summary.itemId);
              }
              if (summary.threadId) threadId = summary.threadId;
              if (summary.activity) currentActivity = summary.activity;
              if (summary.agentMessage !== undefined && summary.agentMessage) {
                turnResponse = summary.agentMessage;
                lastMessageItemId = summary.itemId || null;
                nextTimelineRev();
              }
              if (Array.isArray(summary.files)) {
                for (const f of summary.files) changedFilesSet.add(f);
              }
              if (summary.usage) {
                turnUsage = summary.usage;
                totalUsage = addUsage(totalUsage, summary.usage);
              }
              if (summary.type === 'turn.failed') {
                turnFailed = true;
                turnError = summary.error;
              } else if (summary.type === 'error' && !turnFailed) {
                turnError = summary.error;
              } else if (summary.type === 'turn.completed') {
                turnCompleted = true;
                // A recovered stream can emit errors before completing successfully.
                if (!turnFailed) turnError = null;
              }
              if (summary.text) {
                pushEvent(summary);
              }
              flushProgress(Boolean(summary.milestone));
            }
          } catch (iterErr) {
            if (controller.signal.aborted) {
              try {
                // An async generator queues return() behind its pending next().
                const cleanup = iterator.return?.();
                if (idleTimedOut) Promise.resolve(cleanup).catch(() => {});
                else await cleanup;
              } catch {
                // ignore cleanup error
              }
            }
            throw iterErr;
          }
          if (!turnCompleted && !turnError) turnError = 'Codex stream ended before turn.completed';
          if (!threadId && thread.id) threadId = thread.id;
        } catch (err) {
          if (idleTimedOut && !threadId && thread?.id) threadId = thread.id;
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

        const cancelled = controller.signal.aborted && !idleTimedOut;
        if (idleTimedOut) {
          turnError = idleTimeoutMsg;
          pushEvent('error', idleTimeoutMsg);
        }
        const errorCode = idleTimedOut ? 'WORKER_API_IDLE_TIMEOUT' : null;
        const finalStatus = cancelled
          ? 'cancelled'
          : turnError
            ? 'failed'
            : 'completed';
        const finalActivity = idleTimedOut
          ? 'Timed out (API idle)'
          : cancelled
            ? remoteStopRequestedBy
              ? 'Stop requested by remote instance'
              : 'Stopped by user'
            : turnError
              ? `Failed: ${compactText(turnError, 90)}`
              : 'Completed';

        if (cancelled) {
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
        const archivedTurnEvents = trimEventsToByteBudget(
          turnEvents.slice(-MAX_TURN_EVENTS),
          MAX_TURN_EVENTS_PAYLOAD_BYTES,
        );
        const boundedRecentEvents = trimEventsToByteBudget(
          recentEvents.slice(-MAX_RECENT_EVENTS),
          MAX_TURN_EVENTS_PAYLOAD_BYTES,
        );
        const finalRev = nextTimelineRev();

        const buildFinalPatch = (latest) => {
          const turns = Array.isArray(latest?.turns) ? [...latest.turns] : [];
          turns.push({
            turnIndex: turns.length + 1,
            ts: new Date(startedAt).toISOString(),
            resumed: Boolean(resumeThreadId),
            prompt: truncateTurnText(prompt, MAX_TURN_TEXT_CHARS),
            response: truncateTurnText(turnResponse, MAX_TURN_TEXT_CHARS),
            finalItemId: lastMessageItemId,
            promptPreview: compactText(prompt, 120),
            durationMs,
            ok: finalStatus === 'completed',
            status: finalStatus,
            usage: turnUsage,
            lastMessagePreview: compactText(turnResponse, 200),
            error: cancelled ? null : turnError,
            errorCode,
            ...(existing.compaction ? { compaction: existing.compaction } : {}),
            completedAt,
            events: archivedTurnEvents,
          });
          const mergedRev = Math.max(
            finalRev,
            (Number.isInteger(latest?.timelineRev) ? latest.timelineRev : 0) + 1,
          );
          return {
            status: finalStatus,
            ownerInstanceId: null,
            ownerPid: null,
            heartbeatAt: null,
            runId: null,
            activeTurnId: null,
            stopRequestedAt: null,
            stopRequestedBy: null,
            stopRequestedRunId: null,
            threadId,
            lastEventAt: lastEventAtIso,
            inCommand: false,
            activeCommand: null,
            currentActivity: finalActivity,
            lastMessage: turnResponse,
            lastMessageItemId,
            changedFiles: [...changedFilesSet],
            usage: turnUsage,
            totalUsage,
            turns,
            lastDurationMs: durationMs,
            finishedAt: completedAt,
            recentEvents: boundedRecentEvents,
            timelineRev: mergedRev,
            error: cancelled ? null : turnError,
            errorCode,
          };
        };

        let finalState = null;
        let lastPersistErr = null;
        const persistRetryDelaysMs = [0, 40, 120];
        for (let attempt = 0; attempt < persistRetryDelaysMs.length; attempt++) {
          if (persistRetryDelaysMs[attempt] > 0) {
            await new Promise((r) => setTimeout(r, persistRetryDelaysMs[attempt]));
          }
          try {
            finalState = this.#updateWorkerStateLocked(
              plan.id,
              worker.name,
              (latest) => buildFinalPatch(latest || existing),
              { timeoutMs: 2000, allowClearStop: true },
            );
            this.failedPersistStates.delete(key);
            lastPersistErr = null;
            break;
          } catch (persistErr) {
            lastPersistErr = persistErr;
            if (persistErr && persistErr.code === 'FILE_LOCK_TIMEOUT') {
              try {
                const latest = this.store.getWorkerState(plan.id, worker.name) || existing;
                finalState = this.store.upsertWorkerState(
                  plan.id,
                  worker.name,
                  buildFinalPatch(latest),
                );
                this.failedPersistStates.delete(key);
                lastPersistErr = null;
                break;
              } catch (fallbackErr) {
                lastPersistErr = fallbackErr;
              }
            }
          }
        }
        if (!finalState) {
          // B1 + V5: Never crash on ENOSPC/EIO/lock failure; keep in-memory fallback and
          // schedule background flush so disk recovers as soon as transient I/O clears.
          recordPersistError('terminal_persist', lastPersistErr);
          const errMsg = lastPersistErr?.message || String(lastPersistErr || 'Persist failed');
          finalState = {
            ...existing,
            planId: plan.id,
            workerName: worker.name,
            ...buildFinalPatch(existing),
            _sourceRunId: effectiveRunId,
            persistError: errMsg,
            persistErrorCode: lastPersistErr?.code || 'PERSIST_FAILED',
            updatedAt: completedAt,
          };
          this.#rememberFailedPersistState(key, finalState);
        } else if (threadId) {
          void this.#refreshTerminalContext(finalState);
        }

        if (this.activeRuns.get(key) === runEntry) {
          this.activeRuns.delete(key);
        }
        settledEmitted = true;
        this.events.emit('worker:settled', {
          planId: plan.id,
          workerName: worker.name,
          status: finalStatus,
          state: finalState,
          ...(finalState?.persistError
            ? { persistError: finalState.persistError }
            : {}),
        });
        return finalState;
      } catch (unexpectedErr) {
        // B1: Belt-and-suspenders catch so detached async task NEVER produces unhandledRejection
        const errMsg = unexpectedErr?.message || String(unexpectedErr);
        recordPersistError('unexpected_turn_error', unexpectedErr);
        const fallbackNow = new Date().toISOString();
        const fallbackState = {
          planId: plan.id,
          workerName: worker.name,
          status: 'failed',
          model: worker.model,
          modelDisplayName: worker.modelDisplayName || worker.model,
          reasoningEffort: worker.reasoningEffort,
          ownerInstanceId: null,
          ownerPid: null,
          heartbeatAt: null,
          lastEventAt: lastEventAtIso,
          inCommand: false,
          activeCommand: null,
          runId: null,
          _sourceRunId: effectiveRunId,
          currentActivity: `Failed: ${compactText(errMsg, 90)}`,
          error: errMsg,
          persistError: lastPersistError || errMsg,
          finishedAt: fallbackNow,
          updatedAt: fallbackNow,
        };
        this.#rememberFailedPersistState(key, fallbackState);
        if (this.activeRuns.get(key) === runEntry) {
          this.activeRuns.delete(key);
        }
        if (!settledEmitted) {
          settledEmitted = true;
          try {
            this.events.emit('worker:settled', {
              planId: plan.id,
              workerName: worker.name,
              status: 'failed',
              state: fallbackState,
              persistError: fallbackState.persistError,
            });
          } catch {
            // ignore listener errors
          }
        }
        return fallbackState;
      } finally {
        turnFinalized = true;
        clearDeferredFlush();
        if (idleWatchdogTimer) clearInterval(idleWatchdogTimer);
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

    // B1: Attach rejection guard on detached background promise
    promise.catch((err) => {
      console.error(
        `[codex-swarm] detached worker turn promise rejected for ${plan.id}/${worker.name}: ${err?.message || err}`,
      );
    });
    runEntry.promise = promise;
  }

  #recoverExpiredDeadRemoteWorkers(planId, localActiveSet = new Set()) {
    let states = [];
    try {
      states = this.store.listWorkerStates(planId);
    } catch {
      return [];
    }
    const recovered = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    for (const quickSt of states) {
      if (!quickSt || localActiveSet.has(quickSt.workerName)) continue;
      if (quickSt.status !== 'running' && quickSt.status !== 'stopping') continue;
      if (isWorkerLeaseAlive(quickSt, { leaseMs: this.leaseMs, nowMs })) continue;
      if (!quickSt.ownerPid || isProcessAlive(quickSt.ownerPid)) continue;

      try {
        let didRecover = false;
        this.#updateWorkerStateLocked(
          planId,
          quickSt.workerName,
          (st) => {
            if (!st || (st.status !== 'running' && st.status !== 'stopping')) {
              return null;
            }
            if (isWorkerLeaseAlive(st, { leaseMs: this.leaseMs, nowMs: Date.now() })) {
              return null;
            }
            if (!st.ownerPid || isProcessAlive(st.ownerPid)) {
              return null;
            }
            didRecover = true;
            const nextRev =
              (Number.isInteger(st.timelineRev) ? st.timelineRev : 0) + 1;
            const recentEvents = Array.isArray(st.recentEvents)
              ? st.recentEvents.slice(-(MAX_RECENT_EVENTS - 1))
              : [];
            recentEvents.push({
              ts: nowIso,
              updatedAt: nowIso,
              rev: nextRev,
              type: 'interrupted',
              text: `Worker lease expired and owner process (pid ${st.ownerPid}) is no longer running`,
            });
            return {
              status: 'interrupted',
              inCommand: false,
              activeCommand: null,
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
                st.error ||
                `Worker interrupted after remote owner process (pid ${st.ownerPid}) exited unexpectedly (resume via codex_worker_send if threadId exists).`,
              recentEvents,
              timelineRev: nextRev,
              finishedAt: st.finishedAt || nowIso,
              interruptedAt: nowIso,
            };
          },
          { timeoutMs: 500, allowClearStop: true },
        );
        if (didRecover) {
          recovered.push(quickSt.workerName);
        }
      } catch (err) {
        if (err && err.code === 'FILE_LOCK_TIMEOUT') {
          continue;
        }
        console.error(
          `[codex-swarm] failed to recover expired remote worker ${planId}/${quickSt.workerName}: ${err?.message || err}`,
        );
      }
    }
    return recovered;
  }

  /**
   * Event-driven wait (with 250ms remote-owner short poll): returns immediately when ANY
   * currently-running worker in planId finishes/fails/cancels, when no workers are running,
   * or on timeoutSec (max 45s).
   */
  async waitForPlan(
    planId,
    { timeoutSec = DEFAULT_WAIT_TIMEOUT_SEC, signal = null } = {},
  ) {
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
    this.flushAllFailedPersistStates();

    const getRemoteLiveStates = (states, localActiveSet) =>
      states.filter(
        (st) =>
          st &&
          !localActiveSet.has(st.workerName) &&
          (st.status === 'running' || st.status === 'stopping') &&
          (isWorkerLeaseAlive(st, { leaseMs: this.leaseMs }) ||
            Boolean(st.ownerPid && isProcessAlive(st.ownerPid))),
      );

    const mergeFailedPersistOverlays = (
      diskStates,
      targetPlan,
      { hasReadError = false } = {},
    ) => {
      const byName = new Map();
      for (const st of diskStates) {
        if (st?.workerName) byName.set(st.workerName, st);
      }
      for (const w of targetPlan.workers || []) {
        const key = this.runKey(targetPlan.id, w.name);
        const fallback = this.failedPersistStates.get(key);
        if (!fallback || fallback.planId !== targetPlan.id) continue;
        const disk = byName.get(w.name);
        if (!disk && !hasReadError) continue;
        if (
          disk &&
          disk.runId &&
          fallback._sourceRunId &&
          disk.runId !== fallback._sourceRunId
        ) {
          continue;
        }
        if (
          !disk ||
          disk.status === 'running' ||
          disk.status === 'stopping' ||
          disk.status === 'pending'
        ) {
          byName.set(w.name, fallback);
        }
      }
      return [...byName.values()];
    };

    const buildSnapshot = ({ timedOut, triggeredBy, triggeredStatus }) => {
      let currentPlan = plan;
      let diskStates = [];
      let readError = null;
      try {
        currentPlan = this.store.getPlan(planId) || plan;
      } catch (err) {
        readError = err?.message || String(err);
      }
      try {
        diskStates = this.store.listWorkerStates(planId);
      } catch (err) {
        readError = readError || err?.message || String(err);
      }
      const states = mergeFailedPersistOverlays(diskStates, currentPlan, {
        hasReadError: Boolean(readError),
      });
      const localActive = this.getActiveWorkerNames(planId);
      const localActiveSet = new Set(localActive);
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
        snapshotStates: states,
        ...(readError ? { persistError: readError } : {}),
      };
    };

    if (signal?.aborted) {
      return {
        ...buildSnapshot({
          timedOut: false,
          triggeredBy: null,
          triggeredStatus: null,
        }),
        aborted: true,
      };
    }

    const initialLocal = this.getActiveWorkerNames(planId);
    const initialLocalSet = new Set(initialLocal);
    const recoveredInitial = this.#recoverExpiredDeadRemoteWorkers(
      planId,
      initialLocalSet,
    );
    let initialDiskStates = [];
    try {
      initialDiskStates = this.store.listWorkerStates(planId);
    } catch {
      initialDiskStates = [];
    }
    const initialRemote = getRemoteLiveStates(
      mergeFailedPersistOverlays(initialDiskStates, plan),
      initialLocalSet,
    );
    // V15: Track runId / activeTurnId / turnsCount per remote worker so a fast settle+resume
    // within the 250ms poll interval is never missed!
    const trackedRemote = new Map(
      initialRemote.map((st) => [
        st.workerName,
        {
          runId: st.runId || null,
          activeTurnId: st.activeTurnId || null,
          turnsCount: Array.isArray(st.turns) ? st.turns.length : 0,
        },
      ]),
    );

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

      const onAbort = () => {
        finish({
          timedOut: false,
          triggeredBy: null,
          triggeredStatus: null,
          aborted: true,
        });
      };

      const finish = (payload) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        this.events.off('worker:settled', onSettled);
        if (signal && typeof signal.removeEventListener === 'function') {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // ignore
          }
        }
        try {
          const snap = buildSnapshot(payload);
          resolve(payload?.aborted ? { ...snap, aborted: true } : snap);
        } catch (err) {
          resolve({
            planId: plan.id,
            planStatus: plan.status,
            swarmTitle: plan.swarmTitle,
            settled: false,
            timedOut: Boolean(payload?.timedOut),
            ...(payload?.aborted ? { aborted: true } : {}),
            triggeredBy: payload?.triggeredBy || null,
            triggeredStatus: payload?.triggeredStatus || null,
            activeWorkers: this.getActiveWorkerNames(planId),
            workers: [],
            snapshotStates: [],
            persistError: err?.message || String(err),
          });
        }
      };

      const onSettled = (ev) => {
        if (finished || ev.planId !== planId) return;
        finish({
          timedOut: false,
          triggeredBy: ev.workerName,
          triggeredStatus: ev.status,
        });
      };

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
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
          try {
            const states = this.store.listWorkerStates(planId);
            const byName = new Map(states.map((st) => [st.workerName, st]));
            for (const [workerName, trackedMeta] of [...trackedRemote.entries()]) {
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
              const curTurns = Array.isArray(st.turns) ? st.turns : [];
              if (st.status !== 'running' && st.status !== 'stopping') {
                trackedRemote.delete(workerName);
                // R20: If R1 finished and R2 already resumed+terminated within one 250ms poll,
                // report R1's archived turn status rather than R2's current terminal status.
                const triggeredStatus =
                  curTurns.length > trackedMeta.turnsCount
                    ? curTurns[trackedMeta.turnsCount]?.status || st.status
                    : st.status;
                finish({
                  timedOut: false,
                  triggeredBy: workerName,
                  triggeredStatus,
                });
                return;
              }
              const rolledOver =
                (trackedMeta.runId && st.runId && st.runId !== trackedMeta.runId) ||
                (trackedMeta.activeTurnId &&
                  st.activeTurnId &&
                  st.activeTurnId !== trackedMeta.activeTurnId) ||
                curTurns.length > trackedMeta.turnsCount;
              if (rolledOver) {
                trackedRemote.delete(workerName);
                const triggeredStatus =
                  curTurns.length > trackedMeta.turnsCount
                    ? curTurns[trackedMeta.turnsCount]?.status || 'completed'
                    : 'interrupted';
                finish({
                  timedOut: false,
                  triggeredBy: workerName,
                  triggeredStatus,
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
          } catch (err) {
            console.error(
              `[codex-swarm] transient error during remote wait poll for ${planId}: ${err?.message || err}`,
            );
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

    // R5: Reject explicit empty/whitespace workerName fail-closed; only null/undefined targets all workers.
    if (workerName !== null && workerName !== undefined && !String(workerName).trim()) {
      const err = new Error('INVALID_WORKER_NAME: workerName cannot be blank or whitespace-only.');
      err.code = 'INVALID_WORKER_NAME';
      throw err;
    }
    const targetWorkerName =
      workerName === null || workerName === undefined ? null : String(workerName).trim();

    const targets = targetWorkerName
      ? (plan.workers || []).filter((w) => w.name === targetWorkerName)
      : plan.workers || [];

    if (targetWorkerName && targets.length === 0) {
      const err = new Error(`Worker "${targetWorkerName}" not found in plan "${planId}".`);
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
        let preStopDisk = null;
        try {
          preStopDisk = this.store.getWorkerState(plan.id, w.name);
        } catch {
          preStopDisk = null;
        }
        // R1: Bind this stop invocation to the runId active when stopWorkers began
        // (while keeping null when worker state didn't exist yet for D4b null-to-remote stop).
        const initialRunId = active?.runId || preStopDisk?.runId || null;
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

        // R2: Flush any cached terminal state (e.g. completed after transient EIO) BEFORE
        // reading disk so stopWorkers never overwrites a completed response with cancelled!
        this.flushFailedPersistState(plan.id, w.name);
        const isTerminalStatus = (status) =>
          status === 'cancelled' ||
          status === 'completed' ||
          status === 'failed' ||
          status === 'interrupted';
        const pendingTerminal = this.failedPersistStates.get(key) || null;
        const hasUnflushedTerminalForTarget = Boolean(
          pendingTerminal &&
            isTerminalStatus(pendingTerminal.status) &&
            (!initialRunId ||
              !pendingTerminal._sourceRunId ||
              pendingTerminal._sourceRunId === initialRunId),
        );

        let st = hasUnflushedTerminalForTarget
          ? pendingTerminal
          : this.store.getWorkerState(plan.id, w.name);
        const isTargetRunSuperseded = (state) =>
          Boolean(initialRunId && state && state.runId && state.runId !== initialRunId);
        let supersededByNewerRun = isTargetRunSuperseded(st);
        const isOwnedRemotely = (state) =>
          Boolean(
            !this.activeRuns.has(key) &&
              state &&
              !isTargetRunSuperseded(state) &&
              (state.status === 'running' || state.status === 'stopping') &&
              state.ownerInstanceId &&
              state.ownerInstanceId !== this.ownerInstanceId &&
              isWorkerLeaseAlive(state, { leaseMs: this.leaseMs }),
          );
        const isNewerLiveRun = (state) =>
          Boolean(
            isTargetRunSuperseded(state) &&
              (state.status === 'running' || state.status === 'stopping') &&
              (this.activeRuns.has(key) ||
                this.launchingWorkers.has(key) ||
                !hasWorkerLeaseMetadata(state) ||
                isWorkerLeaseAlive(state, { leaseMs: this.leaseMs })),
          );

        let ownedRemotely =
          !hasUnflushedTerminalForTarget && !supersededByNewerRun && isOwnedRemotely(st);
        const pollUntilRemoteExits = async () => {
          if (st && !isTerminalStatus(st.status)) {
            const deadline = Date.now() + waitMs;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 150));
              const fresh = this.store.getWorkerState(plan.id, w.name);
              if (fresh) st = fresh;
              if (isTargetRunSuperseded(st)) {
                supersededByNewerRun = true;
                break;
              }
              if (!st || isTerminalStatus(st.status)) {
                break;
              }
              if (!isWorkerLeaseAlive(st, { leaseMs: this.leaseMs })) {
                break;
              }
            }
          }
          ownedRemotely = !supersededByNewerRun && isOwnedRemotely(st);
          if (ownedRemotely) {
            timedOut = true;
          }
        };

        if (ownedRemotely) {
          wasRunning = true;
          const reqNowIso = new Date().toISOString();
          st = this.#updateWorkerStateLocked(
            plan.id,
            w.name,
            (fresh) => {
              if (!fresh || isTerminalStatus(fresh.status)) {
                return null;
              }
              if (isTargetRunSuperseded(fresh)) {
                supersededByNewerRun = true;
                return null;
              }
              if (!isOwnedRemotely(fresh)) {
                return null;
              }
              return {
                status: 'stopping',
                stopRequestedAt: reqNowIso,
                stopRequestedBy: this.ownerInstanceId,
                stopRequestedRunId: fresh.runId || fresh.activeTurnId || null,
                currentActivity: 'Stop requested (waiting for remote instance)...',
              };
            },
            { timeoutMs: 2000 },
          );
          if (!supersededByNewerRun) {
            await pollUntilRemoteExits();
          }
        }

        if (hasUnflushedTerminalForTarget || supersededByNewerRun) {
          timedOut = false;
          ownedRemotely = false;
        } else if (timedOut || ownedRemotely) {
          timedOut = true;
          st = this.#updateWorkerStateLocked(
            plan.id,
            w.name,
            (fresh) => {
              if (!fresh || isTerminalStatus(fresh.status) || fresh.status === 'stopping') {
                return null;
              }
              if (isTargetRunSuperseded(fresh)) {
                supersededByNewerRun = true;
                return null;
              }
              if (isOwnedRemotely(fresh)) {
                return {
                  status: 'stopping',
                  stopRequestedAt: fresh.stopRequestedAt || new Date().toISOString(),
                  stopRequestedBy: fresh.stopRequestedBy || this.ownerInstanceId,
                  stopRequestedRunId:
                    fresh.stopRequestedRunId || fresh.runId || fresh.activeTurnId || null,
                  currentActivity: 'Stop requested (waiting for remote instance)...',
                };
              }
              return {
                status: 'stopping',
                currentActivity: ownedRemotely
                  ? 'Stop requested (waiting for remote instance)...'
                  : 'Stopping (waiting for process exit)...',
              };
            },
            { timeoutMs: 2000 },
          );
          if (supersededByNewerRun || (st && isTerminalStatus(st.status))) {
            timedOut = false;
            ownedRemotely = false;
          }
        } else if (
          !isNewerLiveRun(st) &&
          (!st ||
            st.status === 'running' ||
            st.status === 'pending' ||
            st.status === 'stopping')
        ) {
          // V4: Also persist cancelled when worker state file did not exist yet so a later
          // startPlan() replay cannot resurrect a worker that was already stopped!
          let newlyRequestedRemoteStop = false;
          st = this.#updateWorkerStateLocked(
            plan.id,
            w.name,
            (fresh) => {
              if (fresh && isTerminalStatus(fresh.status)) {
                return null;
              }
              if (fresh && isTargetRunSuperseded(fresh)) {
                supersededByNewerRun = true;
                return null;
              }
              if (fresh && isOwnedRemotely(fresh)) {
                newlyRequestedRemoteStop = true;
                return {
                  status: 'stopping',
                  stopRequestedAt: fresh.stopRequestedAt || new Date().toISOString(),
                  stopRequestedBy: fresh.stopRequestedBy || this.ownerInstanceId,
                  stopRequestedRunId:
                    fresh.stopRequestedRunId || fresh.runId || fresh.activeTurnId || null,
                  currentActivity: 'Stop requested (waiting for remote instance)...',
                };
              }
              if (
                this.activeRuns.has(key) ||
                this.launchingWorkers.has(key) ||
                isNewerLiveRun(fresh)
              ) {
                return null;
              }
              if (
                fresh &&
                fresh.status !== 'running' &&
                fresh.status !== 'pending' &&
                fresh.status !== 'stopping'
              ) {
                return null;
              }
              return {
                ...(!fresh
                  ? {
                      model: w.model,
                      modelDisplayName: w.modelDisplayName || w.model,
                      reasoningEffort: w.reasoningEffort,
                      serviceTier: w.serviceTier || 'default',
                      sandbox: w.sandbox || 'workspace-write',
                      workspace: w.workspace || 'share',
                    }
                  : {}),
                status: 'cancelled',
                inCommand: false,
                activeCommand: null,
                ownerInstanceId: null,
                ownerPid: null,
                heartbeatAt: null,
                runId: null,
                activeTurnId: null,
                stopRequestedAt: null,
                stopRequestedBy: null,
                stopRequestedRunId: null,
                currentActivity: 'Stopped by user',
                finishedAt: fresh?.finishedAt || new Date().toISOString(),
                error: null,
                timelineRev:
                  (Number.isInteger(fresh?.timelineRev) ? fresh.timelineRev : 0) + 1,
              };
            },
            { timeoutMs: 2000, allowClearStop: true },
          );
          if (!supersededByNewerRun && (newlyRequestedRemoteStop || (st && isOwnedRemotely(st)))) {
            wasRunning = true;
            await pollUntilRemoteExits();
          }
        }

        let cleanupResult = null;
        let skippedDirtyWorktree = false;
        const confirmedExited =
          !timedOut &&
          !supersededByNewerRun &&
          !hasUnflushedTerminalForTarget &&
          !this.activeRuns.has(key) &&
          !this.launchingWorkers.has(key) &&
          !isNewerLiveRun(st) &&
          st?.status !== 'running' &&
          st?.status !== 'stopping';

        if (cleanupWorktree && confirmedExited && st?.worktreePath) {
          // V3 + R1: Hold worker lease lock across inspect + Git worktree delete + state clear
          // so a concurrent codex_worker_send resume can NEVER have its active worktree deleted!
          try {
            this.#withWorkerLock(
              plan.id,
              w.name,
              () => {
                const fresh = this.store.getWorkerState(plan.id, w.name);
                if (!fresh || !fresh.worktreePath || fresh.worktreeReclaimedAt) {
                  if (fresh) st = fresh;
                  return;
                }
                const liveResumed =
                  supersededByNewerRun ||
                  isTargetRunSuperseded(fresh) ||
                  !isTerminalStatus(fresh.status) ||
                  this.activeRuns.has(key) ||
                  this.launchingWorkers.has(key) ||
                  isNewerLiveRun(fresh) ||
                  isWorkerLeaseAlive(fresh, { leaseMs: this.leaseMs });
                if (liveResumed) {
                  st = fresh;
                  cleanupResult = {
                    worktreeRemoved: false,
                    branchDeleted: false,
                    skippedRunning: true,
                    errors: [],
                  };
                  return;
                }
                const wt = inspectWorktreeState(fresh.worktreePath, {
                  repoRoot: fresh.repoRoot,
                  branch: fresh.branch,
                  worktreesRoot: this.store.worktreesDir,
                });
                if (!wt.exists) {
                  cleanupResult = cleanupWorkerWorktree({
                    repoRoot: fresh.repoRoot,
                    worktreePath: fresh.worktreePath,
                    branch: fresh.branch,
                    worktreesRoot: this.store.worktreesDir,
                    force: Boolean(forceDirtyWorktrees),
                  });
                  if (cleanupResult.worktreeRemoved) {
                    st = this.#updateWorkerStateLocked(
                      plan.id,
                      w.name,
                      () => ({
                        worktreePath: null,
                        worktreeCleaned: true,
                        worktreeReclaimedAt: new Date().toISOString(),
                      }),
                      { timeoutMs: 2000 },
                    );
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
                    repoRoot: fresh.repoRoot,
                    worktreePath: fresh.worktreePath,
                    branch: fresh.branch,
                    worktreesRoot: this.store.worktreesDir,
                    force: Boolean(forceDirtyWorktrees),
                  });
                  if (cleanupResult.worktreeRemoved) {
                    st = this.#updateWorkerStateLocked(
                      plan.id,
                      w.name,
                      () => ({
                        worktreePath: null,
                        worktreeCleaned: true,
                        worktreeReclaimedAt: new Date().toISOString(),
                      }),
                      { timeoutMs: 2000 },
                    );
                  }
                }
              },
              { timeoutMs: 2000 },
            );
          } catch (lockErr) {
            if (lockErr && lockErr.code === 'FILE_LOCK_TIMEOUT') {
              cleanupResult = {
                worktreeRemoved: false,
                branchDeleted: false,
                skippedRunning: true,
                errors: [],
              };
            } else {
              throw lockErr;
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
          state: st || null,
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
    if (this.failedPersistFlushTimer) {
      clearTimeout(this.failedPersistFlushTimer);
      this.failedPersistFlushTimer = null;
    }
    this.flushAllFailedPersistStates();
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
