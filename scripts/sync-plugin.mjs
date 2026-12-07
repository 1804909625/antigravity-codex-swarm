#!/usr/bin/env node
/**
 * Sync Codex Swarm plugin files from the repo root to the installed plugin directory,
 * verify 100% SHA-256 parity on every synced file, leave node_modules/ untouched,
 * skip .git/, and run `node --check` on every synced .mjs / .js file.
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
  'skills',
  'sidecars',
  'ui-src',
  'ui',
];

export const OPTIONAL_SYNC_DIRS = [
  'assets',
];

const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);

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

function walkRelativeFiles(baseDir, relDir, out) {
  const absDir = path.join(baseDir, relDir);
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const relChild = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      walkRelativeFiles(baseDir, relChild, out);
    } else if (entry.isFile()) {
      out.push(relChild);
    }
  }
}

function normalizePathCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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

export function syncPlugin({
  sourceDir = DEFAULT_SOURCE_DIR,
  targetDir = resolveDefaultTargetDir(),
  dryRun = false,
  skipSyntaxCheck = false,
  logger = console,
} = {}) {
  const resolvedSource = path.resolve(sourceDir);
  const resolvedTarget = path.resolve(targetDir);

  if (normalizePathCompare(resolvedSource) === normalizePathCompare(resolvedTarget)) {
    throw new Error(`Refusing to sync source onto itself: ${resolvedSource}`);
  }

  const relFiles = collectSyncFileList(resolvedSource);
  if (!dryRun) {
    fs.mkdirSync(resolvedTarget, { recursive: true });
  }

  const synced = [];
  for (const relPath of relFiles) {
    const normalizedParts = relPath.split(/[\\/]+/);
    if (normalizedParts.some((seg) => SKIP_DIR_NAMES.has(seg))) {
      throw new Error(`Refusing to sync forbidden path segment: ${relPath}`);
    }

    const srcPath = path.join(resolvedSource, relPath);
    const dstPath = path.join(resolvedTarget, relPath);
    if (!dryRun) {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
    }
    synced.push({
      relPath: relPath.replace(/\\/g, '/'),
      srcPath,
      dstPath,
    });
  }

  const verified = [];
  const mismatches = [];
  if (!dryRun) {
    for (const item of synced) {
      const srcHash = sha256File(item.srcPath);
      if (!fs.existsSync(item.dstPath)) {
        mismatches.push({ relPath: item.relPath, reason: 'missing_in_target' });
        continue;
      }
      const dstHash = sha256File(item.dstPath);
      if (srcHash.sha256 !== dstHash.sha256) {
        mismatches.push({
          relPath: item.relPath,
          reason: 'sha256_mismatch',
          expected: srcHash.sha256,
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
      throw new Error(`SHA-256 verification failed for ${mismatches.length} file(s): ${detail}`);
    }
  }

  const syntaxChecked = [];
  const syntaxErrors = [];
  if (!dryRun && !skipSyntaxCheck) {
    for (const item of synced) {
      if (!/\.(?:m?js)$/i.test(item.relPath)) continue;
      const res = spawnSync(process.execPath, ['--check', item.dstPath], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      });
      if (res.error || res.status !== 0) {
        syntaxErrors.push({
          relPath: item.relPath,
          stderr: String(res.stderr || res.error?.message || 'node --check failed').trim(),
        });
      } else {
        syntaxChecked.push(item.relPath);
      }
    }
    if (syntaxErrors.length > 0) {
      const detail = syntaxErrors
        .map((e) => `${e.relPath}: ${e.stderr}`)
        .join('\n');
      throw new Error(`node --check failed for ${syntaxErrors.length} file(s):\n${detail}`);
    }
  }

  const result = {
    sourceDir: resolvedSource,
    targetDir: resolvedTarget,
    dryRun,
    totalFiles: synced.length,
    verifiedCount: verified.length,
    syntaxCheckedCount: syntaxChecked.length,
    files: dryRun ? synced.map((s) => ({ relPath: s.relPath })) : verified,
    syntaxChecked,
  };

  if (logger && typeof logger.log === 'function') {
    if (dryRun) {
      logger.log(
        `[sync-plugin] DRY RUN: ${result.totalFiles} files planned -> ${resolvedTarget}`,
      );
    } else {
      logger.log(`[sync-plugin] Source: ${resolvedSource}`);
      logger.log(`[sync-plugin] Target: ${resolvedTarget}`);
      logger.log(
        `[sync-plugin] Synced & verified ${result.verifiedCount}/${result.totalFiles} files (100% SHA-256 match; node_modules untouched, .git skipped)`,
      );
      if (!skipSyntaxCheck) {
        logger.log(
          `[sync-plugin] Syntax checked ${result.syntaxCheckedCount}/${result.syntaxCheckedCount} synced .mjs/.js files (0 errors)`,
        );
      }
    }
  }

  return result;
}

function parseCliArgs(argv) {
  const opts = {
    sourceDir: DEFAULT_SOURCE_DIR,
    targetDir: resolveDefaultTargetDir(),
    dryRun: false,
    skipSyntaxCheck: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && i + 1 < argv.length) {
      opts.targetDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--target=')) {
      opts.targetDir = path.resolve(arg.slice('--target='.length));
    } else if (arg === '--source' && i + 1 < argv.length) {
      opts.sourceDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--source=')) {
      opts.sourceDir = path.resolve(arg.slice('--source='.length));
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--skip-syntax-check') {
      opts.skipSyntaxCheck = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/sync-plugin.mjs [--target <dir>] [--source <dir>] [--dry-run] [--json]',
      );
      process.exit(0);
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
    const res = syncPlugin({
      ...opts,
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
