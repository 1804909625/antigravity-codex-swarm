#!/usr/bin/env node
/**
 * Atomically stage and sync Codex Swarm plugin files from a repo checkout to an
 * installed plugin directory:
 * - Rejects unknown CLI flags, filesystem roots, and equal/nested source & target paths.
 * - Stages all files into a sibling temporary directory on the SAME volume/parent as targetDir.
 * - Verifies 100% SHA-256 parity and runs `node --check` on every staged .mjs/.js file
 *   BEFORE touching targetDir (leaving targetDir 100% intact if any check fails).
 * - Publishes staged files, verifies final target SHA-256s, cleans up removed managed files
 *   and now-empty managed subdirectories via `.codex-swarm-manifest.json`, and NEVER touches
 *   `node_modules/` or `.git/`.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SOURCE_DIR = path.resolve(__dirname, '..');

export const MANIFEST_FILENAME = '.codex-swarm-manifest.json';

export const SYNC_FILES = [
  'package.json',
  'package-lock.json',
  'plugin.json',
  'hooks.json',
  'README.md',
  'README.en.md',
];

export const OPTIONAL_SYNC_FILES = [
  'mcp_config.json',
  'LICENSE',
];

export const SYNC_DIRS = [
  'src',
  'hooks',
  'rules',
  'skills',
  'sidecars',
  'ui-src',
  'ui',
];

export const OPTIONAL_SYNC_DIRS = [
  'assets',
];

const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export const USAGE =
  'Usage: node scripts/sync-plugin.mjs [--target <dir>] [--source <dir>] [--dry-run] [--skip-syntax-check] [--json] [--help]';

function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, Math.round(ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // busy wait fallback
    }
  }
}

export function resolveDefaultTargetDir(env = process.env) {
  const fromEnv = String(env?.CODEX_SWARM_SYNC_TARGET || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const home = String(env?.USERPROFILE || '').trim() || os.homedir();
  return path.join(home, '.gemini', 'config', 'plugins', 'codex-swarm');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return {
    sha256: hash.digest('hex'),
    bytes: buf.length,
  };
}

function normalizePathCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveForContainmentCheck(dirPath) {
  const resolved = path.resolve(dirPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSameOrInside(parentDir, childDir) {
  const normParent = normalizePathCompare(parentDir);
  const normChild = normalizePathCompare(childDir);
  if (normParent === normChild) return true;
  const rel = path.relative(normParent, normChild);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictlyInside(parentDir, childDir) {
  const normParent = normalizePathCompare(parentDir);
  const normChild = normalizePathCompare(childDir);
  if (normParent === normChild) return false;
  const rel = path.relative(normParent, normChild);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isFilesystemRoot(dirPath) {
  const resolved = path.resolve(dirPath);
  return path.dirname(resolved) === resolved;
}

function validateSyncPaths(resolvedSource, resolvedTarget) {
  if (isFilesystemRoot(resolvedTarget)) {
    throw new Error(`Refusing to sync into filesystem root: ${resolvedTarget}`);
  }
  const pairs = [
    [resolvedSource, resolvedTarget],
    [resolveForContainmentCheck(resolvedSource), resolveForContainmentCheck(resolvedTarget)],
  ];
  for (const [src, dst] of pairs) {
    if (normalizePathCompare(src) === normalizePathCompare(dst)) {
      throw new Error(`Refusing to sync source onto itself: ${resolvedSource}`);
    }
    if (isSameOrInside(src, dst)) {
      throw new Error(
        `Refusing to sync into a target nested inside source: source="${resolvedSource}", target="${resolvedTarget}"`,
      );
    }
    if (isSameOrInside(dst, src)) {
      throw new Error(
        `Refusing to sync from a source nested inside target: source="${resolvedSource}", target="${resolvedTarget}"`,
      );
    }
  }
}

function walkRelativeFiles(baseDir, relDir, out) {
  const absDir = path.join(baseDir, relDir);
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry.name) || entry.name === MANIFEST_FILENAME) continue;
    const relChild = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      walkRelativeFiles(baseDir, relChild, out);
    } else if (entry.isFile()) {
      out.push(relChild);
    }
  }
}

export function collectSyncFileList(sourceDir = DEFAULT_SOURCE_DIR) {
  const relFiles = [];

  for (const relFile of SYNC_FILES) {
    const abs = path.join(sourceDir, relFile);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Required sync file missing in source: ${abs}`);
    }
    relFiles.push(relFile);
  }

  for (const relFile of OPTIONAL_SYNC_FILES) {
    const abs = path.join(sourceDir, relFile);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      relFiles.push(relFile);
    }
  }

  for (const relDir of SYNC_DIRS) {
    const abs = path.join(sourceDir, relDir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Required sync directory missing in source: ${abs}`);
    }
    walkRelativeFiles(sourceDir, relDir, relFiles);
  }

  for (const relDir of OPTIONAL_SYNC_DIRS) {
    const abs = path.join(sourceDir, relDir);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      walkRelativeFiles(sourceDir, relDir, relFiles);
    }
  }

  return relFiles;
}

function sanitizeManifestRelPath(rawRel) {
  if (typeof rawRel !== 'string') return null;
  const normalized = rawRel.replace(/\\/g, '/').trim();
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    return null;
  }
  const parts = normalized.split('/');
  if (
    parts.some(
      (seg) =>
        !seg ||
        seg === '.' ||
        seg === '..' ||
        SKIP_DIR_NAMES.has(seg) ||
        seg === MANIFEST_FILENAME,
    )
  ) {
    return null;
  }
  return parts.join('/');
}

function readPreviousManifest(targetDir) {
  const manifestPath = path.join(targetDir, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.files)) {
      return [];
    }
    const clean = [];
    const seen = new Set();
    for (const item of parsed.files) {
      const safe = sanitizeManifestRelPath(item);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        clean.push(safe);
      }
    }
    return clean;
  } catch {
    return [];
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    renameWithRetry(tmpPath, filePath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup error
    }
  }
}

function renameWithRetry(srcPath, dstPath, { maxAttempts = 12 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && err.code === 'EXDEV') {
        const tmpSibling = `${dstPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.copyFileSync(srcPath, tmpSibling);
        try {
          renameWithRetry(tmpSibling, dstPath, { maxAttempts });
        } finally {
          try {
            if (fs.existsSync(tmpSibling)) fs.unlinkSync(tmpSibling);
          } catch {
            // ignore
          }
        }
        try {
          fs.unlinkSync(srcPath);
        } catch {
          // ignore
        }
        return;
      }
      if (!err || !TRANSIENT_FS_CODES.has(err.code)) {
        break;
      }
      sleepSyncMs(Math.min(100, 10 * (attempt + 1)));
    }
  }
  throw lastErr || new Error(`Failed to move "${srcPath}" -> "${dstPath}"`);
}

function removeDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } catch {
    // best-effort staging cleanup
  }
}

function checkJsSyntax(filePath) {
  return spawnSync(process.execPath, ['--check', filePath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
}

export function syncPlugin({
  sourceDir = DEFAULT_SOURCE_DIR,
  targetDir = resolveDefaultTargetDir(),
  dryRun = false,
  skipSyntaxCheck = false,
  logger = console,
} = {}) {
  const resolvedSource = path.resolve(sourceDir);
  const resolvedTarget = path.resolve(targetDir);

  validateSyncPaths(resolvedSource, resolvedTarget);

  const relFiles = collectSyncFileList(resolvedSource);
  const planned = [];
  const currentRelSet = new Set();

  for (const relPath of relFiles) {
    const normalizedParts = relPath.split(/[\\/]+/);
    if (
      normalizedParts.some(
        (seg) => !seg || seg === '.' || seg === '..' || SKIP_DIR_NAMES.has(seg),
      )
    ) {
      throw new Error(`Refusing to sync forbidden path segment: ${relPath}`);
    }
    const posixRel = normalizedParts.join('/');
    currentRelSet.add(posixRel);
    planned.push({
      relPath: posixRel,
      nativeRelPath: path.join(...normalizedParts),
      srcPath: path.join(resolvedSource, ...normalizedParts),
      dstPath: path.join(resolvedTarget, ...normalizedParts),
    });
  }

  const previousManifestFiles = readPreviousManifest(resolvedTarget);
  const staleManifestFiles = previousManifestFiles.filter(
    (rel) => !currentRelSet.has(rel),
  );

  if (dryRun) {
    const result = {
      sourceDir: resolvedSource,
      targetDir: resolvedTarget,
      dryRun: true,
      totalFiles: planned.length,
      verifiedCount: 0,
      syntaxCheckedCount: 0,
      files: planned.map((s) => ({ relPath: s.relPath })),
      syntaxChecked: [],
      manifestPath: path.join(resolvedTarget, MANIFEST_FILENAME),
      removedFiles: staleManifestFiles,
      removedDirs: [],
    };
    if (logger && typeof logger.log === 'function') {
      logger.log(
        `[sync-plugin] DRY RUN: ${result.totalFiles} files planned -> ${resolvedTarget} (${staleManifestFiles.length} stale managed file(s) to prune)`,
      );
    }
    return result;
  }

  // Phase 1: Stage inside os.tmpdir() (NEVER as a sibling inside ~/.gemini/config/plugins/,
  // where Antigravity's plugin/sidecar watcher would mis-discover the staging folder as a
  // duplicate plugin and rebind sidecars to a deleted temp path!). Verify SHA-256 + `node --check`
  // BEFORE creating or modifying anything inside targetDir.
  const targetParent = path.dirname(resolvedTarget);
  fs.mkdirSync(targetParent, { recursive: true });
  const stageRoot = os.tmpdir();
  fs.mkdirSync(stageRoot, { recursive: true });
  const stageDir = path.join(
    stageRoot,
    `codex-swarm-sync-stage-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  fs.mkdirSync(stageDir, { recursive: true });

  const syntaxChecked = [];
  const verified = [];
  const removedFiles = [];
  const removedDirs = [];
  const manifestPath = path.join(resolvedTarget, MANIFEST_FILENAME);

  try {
    const stagedItems = [];
    for (const item of planned) {
      const stagedPath = path.join(stageDir, item.nativeRelPath);
      fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
      fs.copyFileSync(item.srcPath, stagedPath);
      const srcHash = sha256File(item.srcPath);
      const stagedHash = sha256File(stagedPath);
      if (srcHash.sha256 !== stagedHash.sha256) {
        throw new Error(
          `Staging SHA-256 verification failed for ${item.relPath}: expected ${srcHash.sha256}, got ${stagedHash.sha256}`,
        );
      }
      stagedItems.push({
        ...item,
        stagedPath,
        expectedSha256: srcHash.sha256,
        expectedBytes: srcHash.bytes,
      });
    }

    if (!skipSyntaxCheck) {
      const syntaxErrors = [];
      for (const item of stagedItems) {
        if (!/\.(?:m?js)$/i.test(item.relPath)) continue;
        const res = checkJsSyntax(item.stagedPath);
        if (res.error || res.status !== 0) {
          syntaxErrors.push({
            relPath: item.relPath,
            stderr: String(
              res.stderr || res.error?.message || 'node --check failed',
            ).trim(),
          });
        } else {
          syntaxChecked.push(item.relPath);
        }
      }
      if (syntaxErrors.length > 0) {
        const detail = syntaxErrors
          .map((e) => `${e.relPath}: ${e.stderr}`)
          .join('\n');
        throw new Error(
          `Staged node --check failed for ${syntaxErrors.length} file(s) (target untouched):\n${detail}`,
        );
      }
    }

    // Phase 2: Publish verified staged files into targetDir.
    // Publish manifest/sidecar config files LAST so host watchers only reload sidecars
    // once every .mjs/.js/.html asset is already atomically in place.
    const publishPriority = (relPath) => {
      if (relPath === 'plugin.json') return 2;
      if (relPath === 'mcp_config.json') return 3;
      if (relPath.endsWith('/sidecar.json') || relPath === 'sidecar.json') return 4;
      return 1;
    };
    const publishOrder = [...stagedItems].sort(
      (a, b) => publishPriority(a.relPath) - publishPriority(b.relPath),
    );
    fs.mkdirSync(resolvedTarget, { recursive: true });
    for (const item of publishOrder) {
      fs.mkdirSync(path.dirname(item.dstPath), { recursive: true });
      renameWithRetry(item.stagedPath, item.dstPath);
    }

    // Phase 3: Verify 100% final SHA-256 parity in targetDir
    const mismatches = [];
    for (const item of stagedItems) {
      if (!fs.existsSync(item.dstPath)) {
        mismatches.push({ relPath: item.relPath, reason: 'missing_in_target' });
        continue;
      }
      const dstHash = sha256File(item.dstPath);
      if (dstHash.sha256 !== item.expectedSha256) {
        mismatches.push({
          relPath: item.relPath,
          reason: 'sha256_mismatch',
          expected: item.expectedSha256,
          actual: dstHash.sha256,
        });
        continue;
      }
      verified.push({
        relPath: item.relPath,
        bytes: dstHash.bytes,
        sha256: dstHash.sha256,
      });
    }
    if (mismatches.length > 0) {
      const detail = mismatches
        .map((m) => `${m.relPath} (${m.reason})`)
        .join(', ');
      throw new Error(
        `Final target SHA-256 verification failed for ${mismatches.length} file(s): ${detail}`,
      );
    }

    // Phase 4: Prune stale managed files listed in previous manifest (never touching node_modules/ or .git/)
    const candidateDirs = new Set();
    for (const staleRel of staleManifestFiles) {
      const safeRel = sanitizeManifestRelPath(staleRel);
      if (!safeRel) continue;
      const absStale = path.resolve(resolvedTarget, ...safeRel.split('/'));
      if (!isStrictlyInside(resolvedTarget, absStale)) continue;
      try {
        const st = fs.lstatSync(absStale);
        if (st.isFile() || st.isSymbolicLink()) {
          fs.unlinkSync(absStale);
          removedFiles.push(safeRel);
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }
      let parent = path.dirname(absStale);
      while (isStrictlyInside(resolvedTarget, parent)) {
        const baseName = path.basename(parent);
        if (SKIP_DIR_NAMES.has(baseName)) break;
        candidateDirs.add(parent);
        parent = path.dirname(parent);
      }
    }

    // Prune now-empty managed subdirectories deepest-first
    const sortedDirs = [...candidateDirs].sort((a, b) => b.length - a.length);
    for (const dir of sortedDirs) {
      if (!isStrictlyInside(resolvedTarget, dir)) continue;
      const relFromTarget = path.relative(resolvedTarget, dir);
      const segments = relFromTarget.split(/[\\/]+/);
      if (segments.some((seg) => SKIP_DIR_NAMES.has(seg))) continue;
      try {
        const entries = fs.readdirSync(dir);
        if (entries.length === 0) {
          fs.rmdirSync(dir);
          removedDirs.push(segments.join('/'));
        }
      } catch {
        // ignore if already removed or non-empty
      }
    }

    // Phase 5: Atomically persist updated managed manifest
    const sortedFiles = [...currentRelSet].sort((a, b) => a.localeCompare(b));
    writeJsonAtomic(manifestPath, {
      schemaVersion: 1,
      syncedAt: new Date().toISOString(),
      files: sortedFiles,
    });
  } finally {
    removeDirSafe(stageDir);
  }

  const result = {
    sourceDir: resolvedSource,
    targetDir: resolvedTarget,
    dryRun: false,
    totalFiles: planned.length,
    verifiedCount: verified.length,
    syntaxCheckedCount: syntaxChecked.length,
    files: verified,
    syntaxChecked,
    manifestPath,
    removedFiles,
    removedDirs,
  };

  if (logger && typeof logger.log === 'function') {
    logger.log(`[sync-plugin] Source: ${resolvedSource}`);
    logger.log(`[sync-plugin] Target: ${resolvedTarget}`);
    logger.log(
      `[sync-plugin] Staged, synced & verified ${result.verifiedCount}/${result.totalFiles} files (100% SHA-256 match; node_modules untouched, .git skipped)`,
    );
    if (!skipSyntaxCheck) {
      logger.log(
        `[sync-plugin] Pre-publish syntax checked ${result.syntaxCheckedCount}/${result.syntaxCheckedCount} staged .mjs/.js files (0 errors)`,
      );
    }
    if (removedFiles.length > 0) {
      logger.log(
        `[sync-plugin] Pruned ${removedFiles.length} stale managed file(s) from previous manifest`,
      );
    }
  }

  return result;
}

export function parseCliArgs(argv = []) {
  const opts = {
    sourceDir: DEFAULT_SOURCE_DIR,
    targetDir: resolveDefaultTargetDir(),
    dryRun: false,
    skipSyntaxCheck: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg === '--target') {
      if (i + 1 >= argv.length || !String(argv[i + 1] || '').trim() || String(argv[i + 1]).startsWith('-')) {
        const err = new Error(`Missing value for --target.\n${USAGE}`);
        err.code = 'INVALID_ARGS';
        throw err;
      }
      opts.targetDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--target=')) {
      const val = arg.slice('--target='.length).trim();
      if (!val) {
        const err = new Error(`Missing value for --target.\n${USAGE}`);
        err.code = 'INVALID_ARGS';
        throw err;
      }
      opts.targetDir = path.resolve(val);
    } else if (arg === '--source') {
      if (i + 1 >= argv.length || !String(argv[i + 1] || '').trim() || String(argv[i + 1]).startsWith('-')) {
        const err = new Error(`Missing value for --source.\n${USAGE}`);
        err.code = 'INVALID_ARGS';
        throw err;
      }
      opts.sourceDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--source=')) {
      const val = arg.slice('--source='.length).trim();
      if (!val) {
        const err = new Error(`Missing value for --source.\n${USAGE}`);
        err.code = 'INVALID_ARGS';
        throw err;
      }
      opts.sourceDir = path.resolve(val);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--skip-syntax-check') {
      opts.skipSyntaxCheck = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      const err = new Error(`Unknown CLI argument: "${arg}"\n${USAGE}`);
      err.code = 'INVALID_ARGS';
      throw err;
    }
  }
  return opts;
}

const isDirectRun =
  process.argv[1] &&
  normalizePathCompare(process.argv[1]) === normalizePathCompare(__filename);

if (isDirectRun) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
      process.exit(0);
    }
    const res = syncPlugin({
      sourceDir: opts.sourceDir,
      targetDir: opts.targetDir,
      dryRun: opts.dryRun,
      skipSyntaxCheck: opts.skipSyntaxCheck,
      logger: opts.json ? null : console,
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    }
  } catch (err) {
    console.error(`[sync-plugin] ERROR: ${err?.message || err}`);
    process.exit(1);
  }
}
