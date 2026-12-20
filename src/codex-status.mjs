import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildEnvWithPathDirs, compareSemver, resolveCodexBinaryInfo } from './codex-binary.mjs';
import { getDefaultCodexHome } from './models.mjs';

const DEFAULT_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const LIVE_RPC_TIMEOUT_MS = 15_000; // Windows codex app-server cold-start + proxy TLS routinely takes 5–7s

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function decodeJwtPayloadSafe(rawJwt) {
  if (typeof rawJwt !== 'string') return null;
  const parts = rawJwt.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function clampPct(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function normalizeResetIso(rawReset) {
  if (rawReset === null || rawReset === undefined) return null;
  if (typeof rawReset === 'number' && Number.isFinite(rawReset)) {
    const ms = rawReset > 1e12 ? rawReset : rawReset * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const parsed = Date.parse(String(rawReset));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function normalizeRateLimitWindow(rawWin) {
  if (!rawWin || typeof rawWin !== 'object') return null;
  const usedPercent = clampPct(rawWin.usedPercent ?? rawWin.used_percent);
  if (usedPercent === null) return null;
  const windowMinutes = Number(rawWin.windowDurationMins ?? rawWin.window_minutes ?? 0) || 0;
  let kind = 'custom';
  if (windowMinutes > 0 && windowMinutes <= 360) kind = '5h';
  else if (windowMinutes >= 1440) kind = '7d';
  return {
    kind,
    windowMinutes,
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    resetsAt: normalizeResetIso(rawWin.resetsAt ?? rawWin.resets_at),
  };
}

export function normalizeRateLimitsPayload(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      windows: [],
      extraLimits: [],
      primary: null,
      secondary: null,
      credits: null,
      planType: null,
      ordinaryUsageAllowed: null,
      spendControlReached: false,
      rateLimitReachedType: null,
      resetCreditsCount: 0,
    };
  }

  const rl = raw.rateLimits || raw;
  const primary = normalizeRateLimitWindow(rl.primary);
  const secondary = normalizeRateLimitWindow(rl.secondary);
  const windows = [primary, secondary].filter(Boolean);
  // Sort shorter window (5h) before longer window (7d) for predictable UI display
  windows.sort((a, b) => (a.windowMinutes || 999999) - (b.windowMinutes || 999999));

  const rawCredits = rl.credits;
  const credits =
    rawCredits && typeof rawCredits === 'object'
      ? {
          hasCredits: Boolean(rawCredits.hasCredits ?? rawCredits.has_credits),
          unlimited: Boolean(rawCredits.unlimited),
          balance: String(rawCredits.balance ?? '0'),
        }
      : null;

  const extraLimits = [];
  if (raw.rateLimitsByLimitId && typeof raw.rateLimitsByLimitId === 'object') {
    const mainId = rl.limitId || rl.limit_id || 'codex';
    for (const [lid, bucket] of Object.entries(raw.rateLimitsByLimitId)) {
      if (!bucket || lid === mainId) continue;
      const bp = normalizeRateLimitWindow(bucket.primary);
      const bs = normalizeRateLimitWindow(bucket.secondary);
      const bWins = [bp, bs].filter(Boolean);
      if (bWins.length > 0) {
        bWins.sort((a, b) => (a.windowMinutes || 999999) - (b.windowMinutes || 999999));
        extraLimits.push({
          limitId: lid,
          limitName: bucket.limitName || bucket.normalModelSlug || lid,
          windows: bWins,
        });
      }
    }
  }

  return {
    windows,
    extraLimits,
    primary,
    secondary,
    credits,
    planType: rl.planType ?? rl.plan_type ?? null,
    ordinaryUsageAllowed:
      raw.ordinaryUsageAllowed !== undefined ? Boolean(raw.ordinaryUsageAllowed) : null,
    spendControlReached: Boolean(rl.spendControlReached ?? rl.spend_control_reached),
    rateLimitReachedType: rl.rateLimitReachedType ?? rl.rate_limit_reached_type ?? null,
    resetCreditsCount: Number(raw.rateLimitResetCredits?.availableCount || 0),
  };
}

function readLocalAuthSummary(codexHome) {
  const authPath = path.join(codexHome, 'auth.json');
  const parsed = readJsonSafe(authPath, null);
  const raw =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};

  const idClaims = decodeJwtPayloadSafe(raw.tokens?.id_token);
  const accessClaims = decodeJwtPayloadSafe(raw.tokens?.access_token);
  const idAuth = idClaims?.['https://api.openai.com/auth'] || {};
  const accAuth = accessClaims?.['https://api.openai.com/auth'] || {};

  const email =
    typeof idClaims?.email === 'string' && idClaims.email.trim()
      ? idClaims.email.trim()
      : null;
  const planType =
    idAuth.chatgpt_plan_type || accAuth.chatgpt_plan_type || null;
  const subscriptionActiveUntil =
    idAuth.chatgpt_subscription_active_until || null;
  const computeResidency = accAuth.chatgpt_compute_residency || null;
  const tokenExpiresAt = normalizeResetIso(accessClaims?.exp);
  const hasTokens = Boolean(raw.tokens?.access_token || raw.tokens?.refresh_token);
  const hasApiKey = Boolean(
    String(raw.OPENAI_API_KEY || '').trim() ||
      String(process.env.OPENAI_API_KEY || '').trim(),
  );
  const authMode =
    raw.auth_mode || (hasTokens ? 'chatgpt' : hasApiKey ? 'api_key' : 'none');

  return {
    loggedIn: hasTokens || hasApiKey,
    authMode,
    email,
    planType,
    subscriptionActiveUntil,
    computeResidency,
    tokenExpiresAt,
    lastRefresh: raw.last_refresh || null,
    hasApiKey,
  };
}

function stripTomlInlineComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlSectionSegments(headerBody) {
  const segments = [];
  let i = 0;
  const len = headerBody.length;
  while (i < len) {
    while (i < len && /\s/.test(headerBody[i])) i++;
    if (i >= len) break;
    let seg = '';
    if (headerBody[i] === '"' || headerBody[i] === "'") {
      const q = headerBody[i++];
      while (i < len && headerBody[i] !== q) {
        if (q === '"' && headerBody[i] === '\\' && i + 1 < len) {
          seg += headerBody[i + 1];
          i += 2;
        } else {
          seg += headerBody[i++];
        }
      }
      if (i < len && headerBody[i] === q) i++;
    } else {
      const start = i;
      while (i < len && headerBody[i] !== '.' && !/\s/.test(headerBody[i])) i++;
      seg = headerBody.slice(start, i);
    }
    if (seg) segments.push(seg);
    while (i < len && /\s/.test(headerBody[i])) i++;
    if (i < len && headerBody[i] === '.') i++;
  }
  return segments;
}

function parseTomlStringValue(rawValue) {
  const v = String(rawValue || '').trim();
  if (v.length < 2) return null;
  if (v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1);
  }
  if (v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  return null;
}

export function parseCodexConfigToml(text) {
  const root = {};
  const profiles = new Map();
  let scope = { kind: 'root', profileName: null };

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (!line) continue;

    // Array of tables [[...]] -> neither root nor direct [profiles.<name>]
    if (line.startsWith('[[') && line.endsWith(']]')) {
      scope = { kind: 'other', profileName: null };
      continue;
    }

    // Standard table header [...]
    if (line.startsWith('[') && line.endsWith(']')) {
      const segments = parseTomlSectionSegments(line.slice(1, -1));
      if (segments.length === 2 && segments[0] === 'profiles' && segments[1]) {
        scope = { kind: 'profile', profileName: segments[1] };
        if (!profiles.has(segments[1])) {
          profiles.set(segments[1], {});
        }
      } else {
        scope = { kind: 'other', profileName: null };
      }
      continue;
    }

    if (scope.kind === 'other') continue;

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    if (
      key !== 'profile' &&
      key !== 'model' &&
      key !== 'model_reasoning_effort' &&
      key !== 'sandbox_mode' &&
      key !== 'sandbox' &&
      key !== 'model_provider'
    ) {
      continue;
    }
    const val = parseTomlStringValue(line.slice(eqIdx + 1));
    if (val === null) continue;

    if (scope.kind === 'root') {
      root[key] = val;
    } else if (scope.kind === 'profile' && scope.profileName) {
      profiles.get(scope.profileName)[key] = val;
    }
  }

  const activeProfile =
    typeof root.profile === 'string' && root.profile.trim()
      ? root.profile.trim()
      : null;
  const prof = activeProfile ? profiles.get(activeProfile) || {} : {};

  return {
    model: prof.model ?? root.model ?? null,
    effort: prof.model_reasoning_effort ?? root.model_reasoning_effort ?? null,
    sandbox:
      prof.sandbox_mode ??
      prof.sandbox ??
      root.sandbox_mode ??
      root.sandbox ??
      null,
    modelProvider: prof.model_provider ?? root.model_provider ?? null,
  };
}

function readLocalConfigSummary(codexHome) {
  const cfgPath = path.join(codexHome, 'config.toml');
  try {
    if (!fs.existsSync(cfgPath)) {
      return { model: null, effort: null, sandbox: null, modelProvider: null };
    }
    const text = fs.readFileSync(cfgPath, 'utf8');
    return parseCodexConfigToml(text);
  } catch {
    return { model: null, effort: null, sandbox: null, modelProvider: null };
  }
}

function readDiskFreeBytes(targetPath) {
  try {
    if (typeof fs.statfsSync === 'function' && fs.existsSync(targetPath)) {
      const st = fs.statfsSync(targetPath);
      if (st && Number.isFinite(st.bavail) && Number.isFinite(st.bsize)) {
        return Number(st.bavail) * Number(st.bsize);
      }
    }
  } catch {
    // ignore unsupported platform
  }
  return null;
}

const MAX_SESSION_CHUNK = 256 * 1024;
const MAX_SESSION_BYTES = 1024 * 1024;

export function readLatestSessionRateLimits(
  codexHome,
  { chunkBytes = MAX_SESSION_CHUNK, maxBytesPerFile = MAX_SESSION_BYTES } = {},
) {
  const chunkSize = Math.min(Math.floor(chunkBytes), MAX_SESSION_CHUNK);
  const budget = Math.min(Math.floor(maxBytesPerFile), MAX_SESSION_BYTES);
  if (!(chunkSize > 0 && budget > 0)) return null;
  const sessDir = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessDir)) return null;

  const files = [];
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p, depth + 1);
      } else if (e.name.endsWith('.jsonl')) {
        try {
          files.push({ p, m: fs.statSync(p).mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(sessDir);
  files.sort((a, b) => b.m - a.m);

  // Reuse one bounded buffer for the current chunk and the next line's UTF-8 suffix.
  const buf = Buffer.allocUnsafe(Math.min(budget, chunkSize + MAX_SESSION_CHUNK));
  for (const f of files.slice(0, 12)) {
    let fd;
    try {
      fd = fs.openSync(f.p, 'r');
      let pos = fs.fstatSync(fd).size;
      const floor = Math.max(0, pos - budget);
      let carry = 0;
      let oversized = false;
      while (pos > floor) {
        const len = Math.min(chunkSize, pos - floor);
        pos -= len;
        if (fs.readSync(fd, buf, 0, len, pos) !== len) break;
        const chunk = buf.subarray(0, len);
        // If a suffix was too large to retain, skip that entire record.
        const end = oversized ? chunk.lastIndexOf(10) : len + carry;
        if (end < 0) continue;
        const data = buf.subarray(0, end);
        // Search bytes first. Only decode complete lines containing the key.
        let cursor = end;
        while (cursor > 0) {
          const key = data.lastIndexOf('"rate_limits"', cursor - 1);
          if (key < 0) break;
          const start = data.lastIndexOf(10, key) + 1;
          if (start === 0 && pos > 0) break;
          const newline = data.indexOf(10, key);
          cursor = start;
          try {
            const obj = JSON.parse(data.toString('utf8', start, newline < 0 ? end : newline));
            const rl = obj?.payload?.rate_limits;
            if (rl && typeof rl === 'object' && !Array.isArray(rl)) {
              return {
                ts: obj.timestamp || new Date(f.m).toISOString(),
                rateLimits: normalizeRateLimitsPayload(rl),
              };
            }
          } catch {
            // Ignore malformed or concurrently appended lines.
          }
        }
        if (pos === floor) break;
        const firstNewline = chunk.indexOf(10);
        carry = firstNewline < 0 ? end : firstNewline;
        oversized = carry > MAX_SESSION_CHUNK;
        if (!oversized && carry) {
          // Leave space for the preceding chunk, which may be shorter at the limit.
          buf.copyWithin(Math.min(chunkSize, pos - floor), 0, carry);
        }
      }
    } catch {
      // A session can disappear between the directory scan and open/read.
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  return null;
}

export function computeCodexAlerts(statusObj) {
  const alerts = [];
  if (!statusObj?.account?.loggedIn) {
    alerts.push({
      code: 'auth_missing',
      severity: 'danger',
    });
  }

  const ql = statusObj?.quota || {};
  const windows = Array.isArray(ql.windows) ? ql.windows : [];
  const extraLimits = Array.isArray(ql.extraLimits) ? ql.extraLimits : [];
  const limitReached =
    Boolean(ql.rateLimitReachedType) ||
    Boolean(ql.spendControlReached) ||
    ql.ordinaryUsageAllowed === false;

  let worstWindow = null;
  const considerWindow = (w, limitMeta = null) => {
    if (!w || typeof w !== 'object') return;
    const rem = Number(w.remainingPercent);
    if (!Number.isFinite(rem)) return;
    if (!worstWindow || rem < worstWindow.remainingPercent) {
      worstWindow = {
        ...w,
        remainingPercent: rem,
        limitId: limitMeta?.limitId || null,
        limitName: limitMeta?.limitName || null,
      };
    }
  };

  for (const w of windows) {
    considerWindow(w, null);
  }
  for (const ex of extraLimits) {
    if (!ex || !Array.isArray(ex.windows)) continue;
    for (const w of ex.windows) {
      considerWindow(w, {
        limitId: ex.limitId || null,
        limitName: ex.limitName || ex.limitId || null,
      });
    }
  }

  if (limitReached || (worstWindow && worstWindow.remainingPercent <= 5)) {
    const alert = {
      code: 'quota_critical',
      severity: 'danger',
      windowKind: worstWindow?.kind || '7d',
      remainingPercent: worstWindow ? worstWindow.remainingPercent : 0,
      resetsAt: worstWindow?.resetsAt || null,
    };
    if (worstWindow?.limitId) alert.limitId = worstWindow.limitId;
    if (worstWindow?.limitName) alert.limitName = worstWindow.limitName;
    alerts.push(alert);
  } else if (worstWindow && worstWindow.remainingPercent <= 20) {
    const alert = {
      code: 'quota_low',
      severity: 'warn',
      windowKind: worstWindow.kind,
      remainingPercent: worstWindow.remainingPercent,
      resetsAt: worstWindow.resetsAt || null,
    };
    if (worstWindow.limitId) alert.limitId = worstWindow.limitId;
    if (worstWindow.limitName) alert.limitName = worstWindow.limitName;
    alerts.push(alert);
  }

  if (!statusObj?.device?.modelsCacheExists) {
    alerts.push({
      code: 'models_cache_missing',
      severity: 'warn',
    });
  }

  const { cliVersion, cliSource = null, modelsCacheClientVersion: cacheClientVersion } = statusObj?.device || {};
  if (cliVersion && cacheClientVersion && compareSemver(cliVersion, cacheClientVersion) < 0) {
    alerts.push({
      id: 'cli_version_behind',
      code: 'cli_version_behind',
      severity: 'warn',
      cliVersion,
      cacheClientVersion,
      cliSource,
      message: `当前 Codex CLI ${cliVersion} 低于生成模型缓存的版本 ${cacheClientVersion}，请重启或更新 Codex 桌面端。`,
    });
  }

  const DISK_LOW_THRESHOLD_BYTES = 5 * 1024 * 1024 * 1024;
  const diskFree = statusObj?.device?.diskFreeBytes;
  if (
    typeof diskFree === 'number' &&
    Number.isFinite(diskFree) &&
    diskFree >= 0 &&
    diskFree <= DISK_LOW_THRESHOLD_BYTES
  ) {
    alerts.push({
      code: 'disk_low',
      severity: 'warn',
      freeGb: Number((diskFree / (1024 * 1024 * 1024)).toFixed(1)),
    });
  }

  const degradedErr = statusObj?.liveError || statusObj?.quotaError || null;
  if (statusObj?.source !== 'live' && degradedErr) {
    alerts.push({
      code: 'offline_fallback',
      severity: 'info',
      detail: degradedErr,
    });
  }

  return alerts;
}

export { computeCodexAlerts as buildCodexAlerts };

export function readLocalCodexSnapshot({
  codexHome = null,
  modelsCachePath = null,
  cliInfo = null,
  cliVersion = cliInfo?.version ?? null,
  cliSource = cliInfo?.source ?? null,
  cliPath = cliInfo?.executablePath ?? null,
} = {}) {
  const resolvedHome = codexHome || getDefaultCodexHome();
  const cachePath = modelsCachePath || path.join(resolvedHome, 'models_cache.json');
  const cacheJson = readJsonSafe(cachePath, null);
  const auth = readLocalAuthSummary(resolvedHome);
  const config = readLocalConfigSummary(resolvedHome);
  const sessionSnap = readLatestSessionRateLimits(resolvedHome);

  const planType = sessionSnap?.rateLimits?.planType || auth.planType || null;
  const quota = sessionSnap?.rateLimits || normalizeRateLimitsPayload(null);

  const diskFreeBytes = readDiskFreeBytes(resolvedHome);
  const proxyConfigured = Boolean(
    process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy,
  );

  const out = {
    source: 'local_cache',
    accountSource: 'local_cache',
    quotaSource: 'local_cache',
    fetchedAt: sessionSnap?.ts || null,
    checkedAt: new Date().toISOString(),
    refreshing: false,
    liveError: null,
    quotaError: null,
    account: {
      loggedIn: auth.loggedIn,
      authMode: auth.authMode,
      email: auth.email,
      planType,
      workspaceName: null,
      backendOrigin: null,
      subscriptionActiveUntil: auth.subscriptionActiveUntil,
      computeResidency: auth.computeResidency,
      tokenExpiresAt: auth.tokenExpiresAt,
      lastRefresh: auth.lastRefresh,
    },
    quota,
    device: {
      cliVersion: cliVersion || cacheJson?.client_version || null,
      cliSource,
      cliPath,
      modelsCacheClientVersion: cacheJson?.client_version || null,
      modelsCacheExists: Boolean(cacheJson),
      modelsCacheFetchedAt: cacheJson?.fetched_at || null,
      modelsCount: Array.isArray(cacheJson?.models) ? cacheJson.models.length : 0,
      localModel: config.model,
      localEffort: config.effort,
      localSandbox: config.sandbox,
      modelProvider: config.modelProvider,
      diskFreeBytes,
      proxyConfigured,
    },
    alerts: [],
  };
  out.alerts = computeCodexAlerts(out);
  return out;
}

export function queryLiveCodexAppServer({
  codexBinary = null,
  pathDirs = null,
  codexHome = null,
  timeoutMs = LIVE_RPC_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      const bin = codexBinary
        ? { executablePath: codexBinary, pathDirs: pathDirs ?? [path.dirname(codexBinary)] }
        : resolveCodexBinaryInfo();
      const spawnEnv = buildEnvWithPathDirs(process.env, bin.pathDirs);
      if (codexHome) spawnEnv.CODEX_HOME = codexHome;
      child = spawn(bin.executablePath, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: spawnEnv,
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || 'Failed to spawn codex app-server' });
      return;
    }

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let rateLimitsRes = null;
    let accountRes = null;
    let rateLimitsError = null;
    let accountError = null;
    let gotRateLimits = false;
    let gotAccount = false;
    let accountGraceTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (accountGraceTimer) {
        clearTimeout(accountGraceTimer);
        accountGraceTimer = null;
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (rateLimitsRes || accountRes) {
        finish({
          ok: true,
          rateLimits: rateLimitsRes,
          account: accountRes,
          rateLimitsError: rateLimitsRes
            ? null
            : rateLimitsError || 'account/rateLimits/read timed out',
          accountError: rateLimitsRes
            ? null
            : accountRes
              ? null
              : accountError || 'account/read timed out',
          error: rateLimitsRes
            ? null
            : rateLimitsError || 'account/rateLimits/read timed out',
        });
        return;
      }
      finish({ ok: false, error: 'codex app-server timed out' });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.on('error', (err) => {
      finish({ ok: false, error: err?.message || String(err) });
    });

    child.stdin.on('error', (err) => finish({ ok: false, error: err.message }));

    child.on('exit', (code) => {
      if (!settled) {
        finish({
          ok: false,
          error: stderrBuf.trim() || `codex app-server exited with code ${code}`,
        });
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 1024) stderrBuf += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish({ ok: false, error: msg.error.message || 'initialize failed' });
            return;
          }
          try {
            child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n',
            );
            child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} }) + '\n',
            );
            child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'account/read', params: {} }) + '\n',
            );
          } catch (err) {
            finish({ ok: false, error: err?.message || 'write failed' });
            return;
          }
        } else if (msg.id === 2) {
          gotRateLimits = true;
          if (msg.error) {
            rateLimitsRes = null;
            rateLimitsError =
              msg.error.message ||
              (typeof msg.error === 'string'
                ? msg.error
                : 'account/rateLimits/read failed');
          } else {
            rateLimitsRes = msg.result ?? null;
            if (!rateLimitsRes) {
              rateLimitsError = 'Empty rateLimits RPC result';
            } else if (!gotAccount && !accountGraceTimer) {
              // Live quota already arrived; wait briefly for optional account/read so slow metadata never stalls quota refresh.
              accountGraceTimer = setTimeout(() => {
                finish({
                  ok: true,
                  rateLimits: rateLimitsRes,
                  account: accountRes,
                  rateLimitsError: null,
                  accountError: null,
                  error: null,
                });
              }, 2000);
              if (typeof accountGraceTimer.unref === 'function') {
                accountGraceTimer.unref();
              }
            }
          }
        } else if (msg.id === 3) {
          gotAccount = true;
          if (msg.error) {
            accountRes = null;
            accountError =
              msg.error.message ||
              (typeof msg.error === 'string'
                ? msg.error
                : 'account/read failed');
          } else {
            accountRes = msg.result ?? null;
            if (!accountRes) {
              accountError = 'Empty account RPC result';
            }
          }
        }
        if (gotRateLimits && gotAccount) {
          finish({
            ok: Boolean(rateLimitsRes || accountRes),
            rateLimits: rateLimitsRes,
            account: accountRes,
            rateLimitsError,
            accountError,
            error:
              !rateLimitsRes && !accountRes
                ? rateLimitsError || accountError || 'Empty RPC result'
                : rateLimitsError || null,
          });
          return;
        }
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'codex-swarm', version: '2.8.0' } },
        }) + '\n',
      );
    } catch (err) {
      finish({ ok: false, error: err?.message || 'init write failed' });
    }
  });
}

function snapshotFileStamp(filePath) {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  return stat ? `${stat.mtimeMs}:${stat.size}` : null;
}

export class CodexDeviceStatusService {
  constructor({
    codexHome = null,
    modelsCachePath = null,
    codexBinary = null,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    localSnapshotTtlMs = 10_000,
    liveFetcher = null,
  } = {}) {
    this.explicitCodexHome = codexHome || null;
    this.explicitModelsCachePath = modelsCachePath || null;
    this.codexHome = this.explicitCodexHome || getDefaultCodexHome();
    this.modelsCachePath =
      this.explicitModelsCachePath ||
      path.join(this.codexHome, 'models_cache.json');
    this.codexBinary = codexBinary;
    this.cacheTtlMs = cacheTtlMs;
    this.localSnapshotTtlMs = localSnapshotTtlMs;
    this.localSnapshot = null;
    this.lastLocalSnapAt = 0;
    this.liveFetcher = liveFetcher || ((opts) => queryLiveCodexAppServer(opts));
    this.cachedLive = null;
    this.lastLiveAt = 0;
    this.lastAttemptAt = 0;
    this.lastError = null;
    this.lastQuotaError = null;
    this.inFlight = null;
  }

  resolveCodexHome() {
    const home = this.explicitCodexHome || getDefaultCodexHome();
    this.codexHome = home;
    return home;
  }

  resolveModelsCachePath(codexHome) {
    const cachePath =
      this.explicitModelsCachePath || path.join(codexHome, 'models_cache.json');
    this.modelsCachePath = cachePath;
    return cachePath;
  }

  resolveCliInfo() {
    try {
      return resolveCodexBinaryInfo(this.codexBinary
        ? { ...process.env, CODEX_PATH_OVERRIDE: this.codexBinary }
        : process.env);
    } catch {
      return null;
    }
  }

  #snapshotInputs() {
    const codexHome = this.resolveCodexHome();
    const modelsCachePath = this.resolveModelsCachePath(codexHome);
    const cliInfo = this.resolveCliInfo();
    let fingerprint = null;
    try {
      fingerprint = JSON.stringify([
        codexHome, modelsCachePath, cliInfo?.executablePath, cliInfo?.source, cliInfo?.version,
        snapshotFileStamp(path.join(codexHome, 'auth.json')),
        snapshotFileStamp(modelsCachePath),
        snapshotFileStamp(path.join(codexHome, 'config.toml')),
      ]);
    } catch {
      // An unreadable input must not validate a previous account's cached status.
    }
    return { codexHome, modelsCachePath, cliInfo, fingerprint };
  }

  #readLocalSnapshot(inputs) {
    const now = Date.now();
    let fingerprint = null;
    if (this.localSnapshotTtlMs > 0 && inputs.fingerprint) {
      try {
        const sessions = snapshotFileStamp(path.join(inputs.codexHome, 'sessions'));
        fingerprint = `${inputs.fingerprint}:${sessions}`;
      } catch {
        // Fall through to a best-effort uncached read.
      }
    }
    if (
      fingerprint &&
      this.localSnapshot?.fingerprint === fingerprint &&
      now - this.lastLocalSnapAt < this.localSnapshotTtlMs
    ) {
      return { ...this.localSnapshot.value };
    }
    const value = readLocalCodexSnapshot(inputs);
    this.localSnapshot = fingerprint ? { fingerprint, value } : null;
    this.lastLocalSnapAt = now;
    // Request-specific errors and in-flight flags must never mutate the cached base.
    return { ...value };
  }

  getCachedOrSnapshot({ triggerBackgroundRefresh = true } = {}) {
    const now = Date.now();
    const inputs = this.#snapshotInputs();
    const isFresh =
      Boolean(this.cachedLive) &&
      !this.lastError &&
      inputs.fingerprint !== null &&
      this.liveFingerprint === inputs.fingerprint &&
      now - this.lastLiveAt < this.cacheTtlMs;

    if (
      triggerBackgroundRefresh &&
      !isFresh &&
      !this.inFlight &&
      now - this.lastAttemptAt > 15_000
    ) {
      this.refreshNow().catch(() => {});
    }

    if (isFresh) {
      return {
        ...this.cachedLive,
        refreshing: Boolean(this.inFlight),
      };
    }

    const snap = this.#readLocalSnapshot(inputs);
    snap.refreshing = Boolean(this.inFlight);
    if (this.lastError || this.lastQuotaError) {
      snap.liveError = this.lastError || this.lastQuotaError;
      snap.quotaError = this.lastQuotaError || this.lastError;
      snap.alerts = computeCodexAlerts(snap);
    }
    return snap;
  }

  invalidateAndRefreshBackground() {
    this.localSnapshot = null;
    this.lastLiveAt = 0;
    this.lastAttemptAt = 0;
    if (!this.inFlight) {
      this.refreshNow().catch(() => {});
    }
  }

  async refreshNow() {
    this.localSnapshot = null;
    if (this.inFlight) return this.inFlight;
    this.lastAttemptAt = Date.now();

    const task = (async () => {
      const inputs = this.#snapshotInputs();
      const { codexHome: resolvedHome, cliInfo } = inputs;
      const localSnap = this.#readLocalSnapshot(inputs);

      let live;
      try {
        live = await this.liveFetcher({
          codexBinary: cliInfo?.executablePath ?? this.codexBinary,
          pathDirs: cliInfo?.pathDirs,
          codexHome: resolvedHome,
          timeoutMs: LIVE_RPC_TIMEOUT_MS,
        });
      } catch (err) {
        live = {
          ok: false,
          error: err?.message || String(err),
        };
      }

      if (live?.ok && (live.rateLimits || live.account)) {
        const nowIso = new Date().toISOString();
        const hasLiveAccount = Boolean(live.account);
        const hasLiveQuota = Boolean(live.rateLimits);
        const accountSource = hasLiveAccount ? 'live' : 'local_cache';
        const quotaSource = hasLiveQuota ? 'live' : 'local_cache';
        const quotaError = hasLiveQuota
          ? null
          : live.rateLimitsError ||
            live.quotaError ||
            live.error ||
            'Live rate-limit quota check unavailable';
        const accountError = hasLiveAccount ? null : live.accountError || null;
        const isDegraded = !hasLiveQuota || Boolean(accountError);
        const liveError = quotaError || accountError || null;

        const liveQuota = hasLiveQuota
          ? normalizeRateLimitsPayload(live.rateLimits)
          : localSnap.quota;
        const acc = live.account?.account || {};
        const routing = live.account?.workspaceRouting || {};
        const merged = {
          source: isDegraded ? 'partial' : 'live',
          accountSource,
          quotaSource,
          fetchedAt: hasLiveQuota ? nowIso : localSnap.fetchedAt,
          checkedAt: nowIso,
          refreshing: false,
          liveError,
          quotaError,
          account: {
            loggedIn: Boolean(acc.type || localSnap.account.loggedIn),
            authMode: acc.type || localSnap.account.authMode,
            email: acc.email || localSnap.account.email,
            planType: acc.planType || liveQuota.planType || localSnap.account.planType,
            workspaceName: acc.workspaceName || null,
            backendOrigin: routing.backendOrigin || null,
            subscriptionActiveUntil: localSnap.account.subscriptionActiveUntil,
            computeResidency: localSnap.account.computeResidency,
            tokenExpiresAt: localSnap.account.tokenExpiresAt,
            lastRefresh: localSnap.account.lastRefresh,
          },
          quota: liveQuota,
          device: localSnap.device,
          alerts: [],
        };
        merged.alerts = computeCodexAlerts(merged);
        if (!isDegraded) {
          this.cachedLive = merged;
          this.liveFingerprint = inputs.fingerprint;
          this.lastLiveAt = Date.now();
          this.lastError = null;
          this.lastQuotaError = null;
        } else {
          this.cachedLive = null;
          this.lastLiveAt = 0;
          this.lastError = liveError;
          this.lastQuotaError = quotaError;
        }
        return merged;
      }

      const fallbackErr =
        live?.rateLimitsError ||
        live?.quotaError ||
        live?.error ||
        'Live quota check unavailable';
      this.cachedLive = null;
      this.lastLiveAt = 0;
      this.lastError = live?.error || fallbackErr;
      this.lastQuotaError = fallbackErr;
      localSnap.accountSource = 'local_cache';
      localSnap.quotaSource = 'local_cache';
      localSnap.liveError = this.lastError;
      localSnap.quotaError = this.lastQuotaError;
      localSnap.refreshing = false;
      localSnap.alerts = computeCodexAlerts(localSnap);
      return localSnap;
    })();

    this.inFlight = task;
    try {
      return await task;
    } finally {
      this.inFlight = null;
    }
  }
}
