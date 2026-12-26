import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  CodexSwarmRunner,
  formatWorkerSummary,
  inspectGitRepoRoot,
  inspectWorktreeState,
} from './codex-runner.mjs';
import { CodexDeviceStatusService } from './codex-status.mjs';
import {
  AUTO_EFFORT,
  findCodexModel,
  loadCodexCatalog,
  validateCodexSelection,
} from './models.mjs';
import { CodexResourceReclaimer, isValidUuid } from './reclaimer.mjs';
import {
  READ_ONLY_ROLES,
  WORKER_API_IDLE_TIMEOUT_OPTIONS,
  WORKER_CMD_IDLE_WARN_OPTIONS,
  WORKER_LONG_RUN_WARN_OPTIONS,
  makeDedupedWorkerName,
  normalizeAgentModelEfforts,
  normalizeReclaimTtlHours,
  normalizeSlugList,
  resolveAgentAllowedPool,
  resolveWorkerDraft,
  summarizeRoleOverrides,
  validateWorkerName,
} from './router.mjs';
import {
  CodexSwarmStore,
  CONVERSATION_OVERRIDABLE_KEYS,
  inspectWorkerResumability,
  isExecutedMemoryPlan,
  isPlanInDisplayConversation,
  normalizeConversationId,
  TERMINAL_WORKER_STATUSES,
} from './store.mjs';

const CONVERSATION_OVERRIDABLE_SET = new Set(CONVERSATION_OVERRIDABLE_KEYS);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..');

export const APPROVAL_CARD_URI = 'ui://codex-swarm/approval-card.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      flags[arg.slice(2)] = argv[i + 1];
      i++;
    } else {
      flags[arg.slice(2)] = true;
    }
  }
  return flags;
}

export function extractConversationId(args, extra) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : {};
  const headers =
    extra?.requestInfo?.headers && typeof extra.requestInfo.headers === 'object'
      ? extra.requestInfo.headers
      : {};
  const agyContext =
    meta['com.google.antigravity/context'] &&
    typeof meta['com.google.antigravity/context'] === 'object'
      ? meta['com.google.antigravity/context']
      : null;
  const agyConversation =
    meta['com.google.antigravity/conversation'] &&
    typeof meta['com.google.antigravity/conversation'] === 'object'
      ? meta['com.google.antigravity/conversation']
      : null;
  // Explicit trusted host conversation metadata has highest priority,
  // followed by explicit caller-supplied args.conversationId.
  // Generic transport/host sessionId fallbacks are only consulted when neither
  // an explicit conversationId nor a surface-scoped dashboard request is present
  // (preventing shared sessionId from overriding explicit conversationId or mis-binding cold aux_pane).
  const trustedExplicitCandidates = [
    meta.conversationId,
    meta.conversation_id,
    meta['com.google.antigravity/conversationId'],
    meta['com.google.antigravity/conversation_id'],
    meta['antigravity/conversationId'],
    agyContext?.conversationId,
    agyConversation?.id,
    agyConversation?.conversationId,
    headers.conversationId,
    headers['com.google.antigravity/conversationId'],
    headers['antigravity/conversationId'],
    headers['x-conversation-id'],
    headers['X-Conversation-Id'],
  ];
  for (const c of trustedExplicitCandidates) {
    const clean = normalizeConversationId(c);
    if (clean) return clean;
  }
  const explicitArg = normalizeConversationId(args?.conversationId);
  if (explicitArg) return explicitArg;

  if (args?.surface === 'aux_pane') {
    return '';
  }

  const sessionFallbackCandidates = [
    meta.sessionId,
    headers.sessionId,
    extra?.sessionId,
  ];
  for (const c of sessionFallbackCandidates) {
    const clean = normalizeConversationId(c);
    if (clean) return clean;
  }
  return '';
}

const SNAPSHOT_MAX_MEMORY_CHANGED_FILES = 20;
const SNAPSHOT_MAX_MEMORY_SUMMARY_CHARS = 260;

function compareIsoDescServer(a, b) {
  const ta = Date.parse(a || '') || 0;
  const tb = Date.parse(b || '') || 0;
  if (tb !== ta) return tb - ta;
  return String(b || '').localeCompare(String(a || ''));
}

function maxIsoServer(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return compareIsoDescServer(a, b) <= 0 ? a : b;
}

function buildConversationMemoryFromSnapshot(
  executedPlans,
  getWorkerStates,
  { limit = 5 } = {},
) {
  const entries = [];
  for (const plan of Array.isArray(executedPlans) ? executedPlans : []) {
    if (!plan || !plan.id) continue;
    const states = getWorkerStates(plan.id) || [];
    const stateByName = new Map();
    for (const ws of states) {
      if (ws?.workerName) stateByName.set(ws.workerName, ws);
    }

    const seenFiles = new Set();
    const changedFiles = [];
    for (const ws of states) {
      const list = Array.isArray(ws?.changedFiles) ? ws.changedFiles : [];
      for (const f of list) {
        if (changedFiles.length >= SNAPSHOT_MAX_MEMORY_CHANGED_FILES) break;
        const clean = String(f || '').trim();
        if (clean && !seenFiles.has(clean)) {
          seenFiles.add(clean);
          changedFiles.push(clean);
        }
      }
    }

    let latestWorkerActivity = null;
    for (const ws of states) {
      latestWorkerActivity = maxIsoServer(
        latestWorkerActivity,
        ws?.updatedAt || ws?.finishedAt,
      );
    }
    const entryUpdatedAt = maxIsoServer(
      latestWorkerActivity,
      plan.updatedAt || plan.createdAt || null,
    );

    const workers = [];
    const handledNames = new Set();
    const buildWorkerSummary = (name, planWorker, ws) => {
      const status = String(
        ws?.status ||
          (plan.status === 'launched' ? 'pending' : plan.status || 'pending'),
      ).trim();
      const threadId = ws?.threadId ? String(ws.threadId).trim() : null;
      const resumeInfo = inspectWorkerResumability(ws, planWorker);
      const resumable = Boolean(
        ws &&
          status !== 'running' &&
          status !== 'stopping' &&
          resumeInfo.resumable,
      );
      const lastTurn =
        Array.isArray(ws?.turns) && ws.turns.length > 0
          ? ws.turns[ws.turns.length - 1]
          : null;
      const isFailedTurn =
        status === 'failed' ||
        lastTurn?.status === 'failed' ||
        lastTurn?.ok === false;
      const rawSummary = isFailedTurn
        ? lastTurn?.error ||
          ws?.error ||
          lastTurn?.lastMessagePreview ||
          lastTurn?.response ||
          ws?.lastMessage ||
          ws?.currentActivity ||
          ''
        : ws?.lastMessage ||
          lastTurn?.lastMessagePreview ||
          lastTurn?.response ||
          ws?.error ||
          ws?.currentActivity ||
          '';
      return {
        name,
        role: String(planWorker?.role || ws?.role || 'coder').trim(),
        model: String(ws?.model || planWorker?.model || '').trim(),
        status,
        threadId,
        resumable,
        resumableReason: resumeInfo.reason,
        policyBlocked: resumeInfo.policyBlocked,
        lastSummary: compactInlineText(rawSummary, SNAPSHOT_MAX_MEMORY_SUMMARY_CHARS),
      };
    };

    for (const pw of Array.isArray(plan.workers) ? plan.workers : []) {
      const name = String(pw?.name || '').trim();
      if (!name || handledNames.has(name)) continue;
      handledNames.add(name);
      workers.push(buildWorkerSummary(name, pw, stateByName.get(name) || null));
    }
    for (const ws of states) {
      const name = String(ws?.workerName || '').trim();
      if (!name || handledNames.has(name)) continue;
      handledNames.add(name);
      workers.push(buildWorkerSummary(name, null, ws));
    }

    entries.push({
      planId: plan.id,
      swarmTitle: String(plan.swarmTitle || 'Codex Swarm Task').trim(),
      goal: String(plan.goal || '').trim(),
      status: String(plan.status || 'awaiting_approval').trim(),
      cwd: String(plan.cwd || '').trim(),
      updatedAt: entryUpdatedAt,
      changedFiles,
      workers,
    });
  }

  entries.sort((a, b) => compareIsoDescServer(a.updatedAt, b.updatedAt));
  return entries.slice(0, limit);
}

function compactInlineText(text, maxLen = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

function computeWorkerDurationMs(st) {
  if (!st) return null;
  if (st.status === 'running' || st.status === 'stopping') {
    const activeStartRaw = st.turnStartedAt || st.startedAt || st.createdAt;
    const activeStartMs = activeStartRaw ? Date.parse(activeStartRaw) : NaN;
    if (!Number.isFinite(activeStartMs)) return null;
    return Math.max(0, Date.now() - activeStartMs);
  }
  if (
    st.lastDurationMs !== null &&
    st.lastDurationMs !== undefined &&
    Number.isFinite(Number(st.lastDurationMs)) &&
    Number(st.lastDurationMs) >= 0
  ) {
    return Math.round(Number(st.lastDurationMs));
  }
  const startRaw = st.turnStartedAt || st.startedAt || st.createdAt;
  const startMs = startRaw ? Date.parse(startRaw) : NaN;
  if (!Number.isFinite(startMs)) return null;
  const endRaw = st.finishedAt || st.updatedAt;
  const endMs = endRaw ? Date.parse(endRaw) : NaN;
  if (!Number.isFinite(endMs)) return null;
  return Math.max(0, endMs - startMs);
}

export function formatPlanMarkdownTable(plan) {
  const rows = (plan.workers || []).map((w, idx) => {
    const modelLabel = `${w.modelDisplayName || w.model} (\`${w.model}\`)`;
    const effortLabel = w.reasoningEffort || 'high';
    const tierLabel =
      w.serviceTier && w.serviceTier !== 'default' ? w.serviceTier : 'default';
    const scope =
      w.ownedPaths?.length > 0
        ? `${w.role} (${w.ownedPaths.join(', ')})`
        : w.role || 'coder';
    return `| ${idx + 1} | \`${w.name}\` | ${scope} | \`${w.workspace}\` | \`${w.sandbox}\` | ${modelLabel} | \`${effortLabel}\` | ${tierLabel} |`;
  });

  return [
    `### Codex Swarm Plan: ${plan.swarmTitle}`,
    `- **Plan ID**: \`${plan.id}\`${plan.conversationId ? ` | **Conversation**: \`${plan.conversationId}\`` : ''}`,
    `- **Approval**: \`${plan.approvalMode}\` | **Selection**: \`${plan.modelSelectionMode || 'global_fixed'}\` | **Status**: \`${plan.status}\``,
    '',
    '| # | Name | Role / Scope | Workspace | Sandbox | Model | Effort | Tier |',
    '| :-: | :--- | :--- | :-: | :-: | :--- | :-: | :-: |',
    ...rows,
  ].join('\n');
}

function formatUsageInline(usage) {
  if (!usage) return '';
  const inp = Number(usage.input_tokens || 0);
  const out = Number(usage.output_tokens || 0);
  if (!inp && !out) return '';
  return `in=${inp}/out=${out}`;
}

function formatContextUsageInline(ctx) {
  if (!ctx?.available) return '';
  const tokens = (n) => n >= 1000 ? `${Math.round(n / 1000)}k` : String(n ?? '—');
  const warning = ctx.health === 'critical'
    ? ' ⚠ critical (use a fresh worker)'
    : ctx.health === 'warn' ? ' ⚠ warn (compact before reuse)' : '';
  return `ctx=${ctx.usedPercent}% (${tokens(ctx.usedTokens)}/${tokens(ctx.contextWindow)}), compacted=${ctx.compactedCount ?? 0}${warning}`;
}

function formatWorkersSummaryText(header, workers) {
  const lines = [header];
  for (const w of workers || []) {
    const parts = [
      `status=${w.status}`,
      `model=${w.modelDisplayName || w.model} (${w.reasoningEffort})`,
    ];
    if (w.threadId) parts.push(`threadId=${w.threadId}`);
    if (w.branch) parts.push(`branch=${w.branch}`);
    if (w.changedFiles?.length) parts.push(`files=${w.changedFiles.length}`);
    const tok = formatUsageInline(w.totalUsage || w.usage);
    if (tok) parts.push(`tokens=${tok}`);
    const context = formatContextUsageInline(w.contextUsage);
    if (context) parts.push(context);
    if (w.currentActivity && w.status === 'running') {
      parts.push(`activity="${w.currentActivity}"`);
    }
    if (w.error) parts.push(`error="${w.error}"`);
    lines.push(`- \`${w.workerName}\`: ${parts.join(', ')}`);
    if (w.lastMessage && w.status !== 'running') {
      const snippet = String(w.lastMessage).replace(/\s+/g, ' ').trim().slice(0, 260);
      lines.push(`  > ${snippet}`);
    }
  }
  return lines.join('\n');
}

function uniqueWorkers(workers, catalog, settings, options = {}) {
  const seen = new Set(options.existingNames);
  const resolved = [];
  const errors = [];
  const warnings = [];
  const seenWarnings = new Set();
  let fallbackNotice = null;

  const workerOptions = { ...options, workerCount: workers.length };
  for (let i = 0; i < workers.length; i++) {
    const res = resolveWorkerDraft(catalog, workers[i], i, settings, workerOptions);
    if (!res.ok) {
      errors.push(...res.errors.map((e) => `Worker #${i + 1}: ${e}`));
      continue;
    }
    if (Array.isArray(res.warnings)) {
      for (const w of res.warnings) {
        if (w && !seenWarnings.has(w)) {
          seenWarnings.add(w);
          warnings.push(w);
        }
      }
    }
    if (!fallbackNotice && res.fallbackNotice) {
      fallbackNotice = res.fallbackNotice;
    }
    const name = makeDedupedWorkerName(res.worker.name, seen);
    res.worker.name = name;
    const nameCheck = validateWorkerName(name);
    if (!nameCheck.ok) {
      errors.push(nameCheck.error);
      continue;
    }
    seen.add(name);
    resolved.push(res.worker);
  }

  return {
    ok: errors.length === 0,
    workers: resolved,
    errors,
    warnings,
    fallbackNotice,
  };
}

export function createCodexSwarmServer({
  dataDir,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  modelsCachePath,
  createCodexClient,
  inspectThreadContextFn,
  compactThreadFn,
  apiIdleTimeoutMs,
  deleteSessionFn,
  disableScheduler = false,
  enableStatusBackgroundRefresh = null,
  nowFn,
  ownerInstanceId,
  leaseMs,
  isSidecarBridge = false,
} = {}) {
  const instanceId =
    String(ownerInstanceId || '').trim() ||
    `mcp_${process.pid}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const store = new CodexSwarmStore(dataDir);
  // Recover stale "running" worker state left from dead/crashed processes while respecting active leases
  store.recoverInterruptedWorkers(
    leaseMs !== undefined
      ? { ownerInstanceId: instanceId, leaseMs }
      : { ownerInstanceId: instanceId },
  );

  const approvalCardHtmlPath =
    process.env.CODEX_SWARM_APPROVAL_HTML ||
    path.join(pluginRoot, 'ui', 'approval-card.html');

  const server = new McpServer({
    name: 'codex-swarm',
    version: '2.8.0',
  });

  function isWorkerSummariesSettled(planObj, workerSummaries) {
    const planned = Array.isArray(planObj?.workers) ? planObj.workers : [];
    if (planned.length === 0) return false;
    const byName = new Map(
      (Array.isArray(workerSummaries) ? workerSummaries : []).map((w) => [
        w.workerName || w.name,
        w,
      ]),
    );
    return planned.every((pw) => {
      const st = byName.get(pw.name);
      return Boolean(st && TERMINAL_WORKER_STATUSES.has(st.status));
    });
  }

  function readAutoWakeAvailability() {
    const nowMs = typeof nowFn === 'function' ? nowFn() : Date.now();
    return store.isSidecarAutoWakeAlive({ nowMs }).alive;
  }

  function tryArmPlanAutoWake(
    planId,
    {
      reason = 'launch',
      forceBump = false,
      excludeWorkers = [],
      settledNow = false,
      nowMs,
    } = {},
  ) {
    if (settledNow) {
      return { autoWakeAvailable: false, armed: false, armError: null };
    }
    const ts =
      Number.isFinite(nowMs) ? nowMs : typeof nowFn === 'function' ? nowFn() : Date.now();
    let armedPlan = null;
    let armError = null;
    try {
      armedPlan = store.armPlanAutoWake(planId, {
        reason,
        forceBump,
        excludeWorkers,
        nowMs: ts,
      });
    } catch (err) {
      armError = err?.message || String(err);
      console.error(
        `[codex-swarm] failed to arm auto-wake for plan ${planId}: ${armError}`,
      );
    }
    const hasConversation = Boolean(normalizeConversationId(armedPlan?.conversationId));
    const armed = Boolean(hasConversation && armedPlan?.autoWake?.armed === true);
    const autoWakeAvailable = armed && readAutoWakeAvailability();
    return { autoWakeAvailable, armed, armError };
  }

  function readStrictEffectiveSettingsOrError(cid, parentConversationId) {
    try {
      if (parentConversationId !== undefined) store.setConversationParent(cid, parentConversationId);
      return { ok: true, eff: store.getEffectiveSettings(cid, { strict: true }) };
    } catch (err) {
      const code = err?.code || '';
      if (code === 'CONVERSATION_READ_FAILED' || code === 'CONVERSATION_CORRUPT') {
        return {
          ok: false,
          response: {
            isError: true,
            content: [
              {
                type: 'text',
                text: `${code}: Failed to read conversation settings for "${cid}" (${err.message}). Refusing to fall back to global defaults; please retry or repair the conversation settings record.`,
              },
            ],
            structuredContent: {
              errorCode: code,
              conversationId: cid || null,
              retryable: true,
              error: err.message,
            },
          },
        };
      }
      throw err;
    }
  }

  function hasValidPlanIdStem(planId) {
    return Boolean(String(planId || '').replace(/[^a-zA-Z0-9_-]/g, ''));
  }

  function getCatalog(includeHidden) {
    const settings = store.getSettings();
    const showHidden =
      includeHidden !== undefined ? Boolean(includeHidden) : Boolean(settings.showHiddenModels);
    return loadCodexCatalog({
      cachePath: modelsCachePath,
      includeHidden: showHidden,
    });
  }

  const runner = new CodexSwarmRunner({
    store,
    getCatalog: () => loadCodexCatalog({ cachePath: modelsCachePath, includeHidden: true }),
    createCodexClient,
    inspectThreadContextFn,
    compactThreadFn,
    apiIdleTimeoutMs,
    ownerInstanceId: instanceId,
    ...(leaseMs !== undefined ? { leaseMs } : {}),
  });

  async function inspectContext(planId, workerName, settings) {
    try {
      return await runner.inspectWorkerContext?.(planId, workerName, {
        autoCompactPct: settings.workerContextAutoCompactPct,
        blockPct: settings.workerContextBlockPct,
      });
    } catch {
      // A missing or unreadable session must not prevent status reads or reuse.
      return null;
    }
  }

  async function attachContextUsage(groups, settings) {
    // The same worker may appear in both the active roster and recent memory.
    const measured = new Map();
    for (const { planId, workers } of groups) {
      for (const worker of workers) {
        if (!worker.threadId || !TERMINAL_WORKER_STATUSES.has(worker.status)) continue;
        const name = worker.workerName || worker.name;
        const key = `${planId}:${name}`;
        if (!measured.has(key)) measured.set(key, await inspectContext(planId, name, settings));
        const usage = measured.get(key);
        if (usage) worker.contextUsage = usage;
      }
    }
  }

  const reclaimer = new CodexResourceReclaimer({
    store,
    runner,
    deleteSessionFn,
    nowFn,
    ownerInstanceId: instanceId,
    ...(leaseMs !== undefined ? { leaseMs } : {}),
  });
  if (!disableScheduler) {
    reclaimer.startScheduler();
  }

  const statusService = new CodexDeviceStatusService({
    modelsCachePath,
  });
  const resolvedStatusBackgroundRefresh =
    typeof enableStatusBackgroundRefresh === 'boolean'
      ? enableStatusBackgroundRefresh
      : !disableScheduler;
  runner.events.on('worker:settled', ({ state } = {}) => {
    if (state?.worktreePath) reclaimer.invalidateWorktreeCache(state.worktreePath);
    if (resolvedStatusBackgroundRefresh) statusService.invalidateAndRefreshBackground();
  });

  /**
   * STRICT conversation isolation & pinned planId resolution:
   * - If an explicit planId is provided -> load ONLY that plan, verify conversation ownership if cid is bound,
   *   and NEVER fall back to a different plan when missing/reclaimed or owned by another conversation!
   * - Else if conversationId is provided -> load ONLY that conversation's latest plan
   * - Else -> return activePlan: null (NEVER fall back to another conversation's plan!)
   */
  function resolveScopedPlan({ planId, conversationId } = {}) {
    const cid = normalizeConversationId(conversationId);
    const cleanPlanId = String(planId || '').trim();
    if (cleanPlanId) {
      const p = store.getPlan(cleanPlanId);
      if (!p) {
        return {
          activePlan: null,
          boundConversationId: cid || null,
          requestedPlanMissing: true,
        };
      }
      const pCid = normalizeConversationId(p.conversationId);
      if (cid && pCid && !isPlanInDisplayConversation(p, cid)) {
        return {
          activePlan: null,
          boundConversationId: cid,
          requestedPlanMissing: true,
        };
      }
      return {
        activePlan: p,
        boundConversationId: cid || pCid || null,
        requestedPlanMissing: false,
      };
    }
    if (cid) {
      const p = store.getLatestPlanForConversation(cid);
      return {
        activePlan: p,
        boundConversationId: cid,
        requestedPlanMissing: false,
      };
    }
    return {
      activePlan: null,
      boundConversationId: null,
      requestedPlanMissing: false,
    };
  }

  function readUiBundleOrThrow(filePath, label) {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new McpError(
        ErrorCode.InternalError,
        `${label} HTML bundle is missing at "${filePath}". Run "npm run build:ui" to build the UI bundles.`,
      );
    }
    try {
      const html = fs.readFileSync(filePath, 'utf8');
      if (!html.trim()) {
        throw new McpError(
          ErrorCode.InternalError,
          `${label} HTML bundle at "${filePath}" is empty. Run "npm run build:ui" to rebuild the UI bundles.`,
        );
      }
      return html;
    } catch (err) {
      if (err instanceof McpError) throw err;
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to read ${label} HTML bundle at "${filePath}": ${err.message}. Run "npm run build:ui" to rebuild the UI bundles.`,
      );
    }
  }

  // V14 + F4: Reuse reclaimer.computeStatsForPlans directly so dashboard preview counts
  // (including abandoned 0-worker launched plans and dirty worktree details) never drift from reclaim().
  function buildAutoWakeSummary(planObj) {
    const aw = planObj?.autoWake;
    if (!aw || typeof aw !== 'object') return null;
    const alive = readAutoWakeAvailability();
    return {
      armed: Boolean(aw.armed),
      generation: Number.isInteger(aw.generation) ? aw.generation : 0,
      triggeredGeneration: Number.isInteger(aw.triggeredGeneration)
        ? aw.triggeredGeneration
        : 0,
      attempts: Number.isInteger(aw.attempts) ? aw.attempts : 0,
      lastError: aw.lastError || null,
      lastAttemptAt: aw.lastAttemptAt || null,
      lastWakeAt: aw.lastWakeAt || null,
      disarmedReason: aw.disarmedReason || null,
      disarmedAt: aw.disarmedAt || null,
      suppressedDeltaKey: aw.suppressedDeltaKey || null,
      sidecarAlive: alive,
    };
  }

  function summarizeRecentPlan(p, getWorkerStates = (id) => store.listWorkerStates(id)) {
    const states = getWorkerStates(p.id);
    const stateByName = new Map(states.map((x) => [x.workerName, x]));
    const workers = Array.isArray(p.workers) ? p.workers : [];
    const executed = Boolean(isExecutedMemoryPlan(p, states));
    let completedCount = 0;
    let runningCount = 0;
    let stoppingCount = 0;
    let failedCount = 0;
    let resumableCount = 0;
    let policyBlockedCount = 0;
    const workersSummary = [];
    for (const w of workers) {
      const st = stateByName.get(w.name) || null;
      const effStatus = st?.status || (p.status === 'launched' ? 'pending' : p.status);
      if (effStatus === 'completed') completedCount++;
      else if (effStatus === 'running') runningCount++;
      else if (effStatus === 'stopping') {
        runningCount++;
        stoppingCount++;
      } else if (effStatus === 'failed' || effStatus === 'interrupted') {
        failedCount++;
      }
      const isActive = effStatus === 'running' || effStatus === 'stopping';
      const resumeInfo = st
        ? inspectWorkerResumability(st, w)
        : {
            resumable: false,
            reason: 'no_state',
            workingDirResumable: false,
            policyBlocked: false,
          };
      const isResumable = Boolean(!isActive && resumeInfo.resumable);
      if (isResumable) resumableCount++;
      if (resumeInfo.policyBlocked) policyBlockedCount++;
      workersSummary.push({
        name: w.name,
        role: w.role || 'coder',
        model: st?.model || w.model || '',
        modelDisplayName:
          st?.modelDisplayName || w.modelDisplayName || st?.model || w.model || '',
        status: effStatus,
        resumable: isResumable,
        resumableReason: resumeInfo.reason,
        policyBlocked: resumeInfo.policyBlocked,
        workingDirResumable: resumeInfo.workingDirResumable,
        durationMs: computeWorkerDurationMs(st),
        currentActivity: compactInlineText(st?.currentActivity || '', 140),
        error: st?.error ? compactInlineText(st.error, 200) : null,
        changedFilesCount: Array.isArray(st?.changedFiles) ? st.changedFiles.length : 0,
      });
    }
    const hasResumableThread = resumableCount > 0;
    const memoryState =
      runningCount > 0
        ? 'active'
        : resumableCount > 0
          ? 'resumable'
          : executed
            ? 'archived'
            : 'draft';
    return {
      id: p.id,
      conversationId: p.conversationId || '',
      ...(p.parentConversationId ? { parentConversationId: p.parentConversationId } : {}),
      swarmTitle: p.swarmTitle || 'Codex Swarm Task',
      goal: p.goal || '',
      cwd: p.cwd || '',
      status: p.status || 'awaiting_approval',
      approvalMode: p.approvalMode || 'confirm',
      workerCount: workers.length,
      completedCount,
      runningCount,
      stoppingCount,
      failedCount,
      executed,
      resumableCount,
      policyBlockedCount,
      hasResumableThread,
      memoryState,
      workersSummary,
      createdAt: p.createdAt || null,
      updatedAt: p.updatedAt || null,
    };
  }

  function enrichDashboardWorkerStates(planObj, rawStates = []) {
    if (!planObj || !Array.isArray(rawStates) || rawStates.length === 0) {
      return Array.isArray(rawStates) ? rawStates : [];
    }
    const planWorkerByName = new Map(
      (Array.isArray(planObj.workers) ? planObj.workers : []).map((w) => [w.name, w]),
    );
    return rawStates.map((ws) => {
      if (!ws || typeof ws !== 'object') return ws;
      const planWorker = planWorkerByName.get(ws.workerName) || null;
      const info = inspectWorkerResumability(ws, planWorker);
      return {
        ...ws,
        resumable: info.resumable,
        resumableReason: info.reason,
        workingDirResumable: info.workingDirResumable,
        policyBlocked: info.policyBlocked,
      };
    });
  }

  const TERMINAL_STATUS_SET = new Set([
    'completed',
    'failed',
    'cancelled',
    'interrupted',
  ]);

  function buildSessionTeamSummary({
    effectiveCid,
    activePlan,
    executedRawPlans = [],
    turnNumberById = new Map(),
    getCachedWorkerStates,
  }) {
    if (!effectiveCid) return null;
    const allExecuted = Array.isArray(executedRawPlans) ? executedRawPlans : [];
    const primaryList = allExecuted.length > 0 ? allExecuted : activePlan ? [activePlan] : [];
    if (primaryList.length === 0) return null;

    const creationSorted = [...primaryList].sort((a, b) => {
      const ta = Date.parse(a.createdAt || a.updatedAt || '') || 0;
      const tb = Date.parse(b.createdAt || b.updatedAt || '') || 0;
      if (ta !== tb) return ta - tb;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    const firstPlan = creationSorted[0];
    const teamId = firstPlan.teamId || activePlan?.teamId || `team_${effectiveCid.slice(0, 10)}`;
    const teamName = String(
      firstPlan.teamName || activePlan?.teamName || firstPlan.swarmTitle || activePlan?.swarmTitle || 'Codex Swarm',
    ).trim();

    const currentTaskNumber = activePlan
      ? turnNumberById.get(activePlan.id) || activePlan.taskNumber || allExecuted.length || 1
      : allExecuted.length || 1;

    const historicalWorkers = [];
    let archivedWorkersCount = 0;
    let idleHistoricalWorkersCount = 0;
    let activeOtherWorkersCount = 0;

    for (const p of allExecuted) {
      if (!p || !p.id || (activePlan && p.id === activePlan.id)) continue;
      const states = getCachedWorkerStates(p.id) || [];
      const stateByName = new Map(states.map((s) => [s?.workerName, s]));
      const roster = Array.isArray(p.workers) ? p.workers : [];
      const seenNames = new Set();
      const orderedNames = [];
      for (const w of roster) {
        if (w?.name && !seenNames.has(w.name)) {
          seenNames.add(w.name);
          orderedNames.push(w.name);
        }
      }
      for (const s of states) {
        if (s?.workerName && !seenNames.has(s.workerName)) {
          seenNames.add(s.workerName);
          orderedNames.push(s.workerName);
        }
      }
      const taskNumber = turnNumberById.get(p.id) || p.taskNumber || 1;
      const isNewerThanCurrent = Boolean(activePlan && taskNumber > currentTaskNumber);
      for (const wName of orderedNames) {
        const wSpec = roster.find((w) => w?.name === wName) || {};
        const ws = stateByName.get(wName) || null;
        const resolvedStatus = ws?.status || (p.status === 'launched' ? 'running' : 'completed');
        const isActive =
          resolvedStatus === 'running' ||
          resolvedStatus === 'stopping' ||
          resolvedStatus === 'pending' ||
          !TERMINAL_STATUS_SET.has(resolvedStatus);
        const archived =
          !isActive &&
          Boolean(ws?.archivedAt || ws?.memoryState === 'archived' || ws?.sessionReclaimedAt);
        if (isActive) activeOtherWorkersCount++;
        else if (archived) archivedWorkersCount++;
        else idleHistoricalWorkersCount++;

        const rawSummary = String(ws?.lastMessage || ws?.error || ws?.currentActivity || '')
          .replace(/\s+/g, ' ')
          .trim();
        historicalWorkers.push({
          planId: p.id,
          taskNumber,
          taskTitle: p.swarmTitle || p.goal || p.id,
          workerName: wName,
          role: wSpec.role || ws?.role || 'coder',
          model: ws?.model || wSpec.model || '',
          modelDisplayName: ws?.modelDisplayName || wSpec.modelDisplayName || ws?.model || wSpec.model || '',
          reasoningEffort: ws?.reasoningEffort || wSpec.reasoningEffort || '',
          sandbox: ws?.sandbox || wSpec.sandbox || 'workspace-write',
          workspace: ws?.workspace || wSpec.workspace || 'share',
          status: resolvedStatus,
          active: isActive,
          isNewerThanCurrent,
          archived,
          archivedAt: ws?.archivedAt || ws?.sessionReclaimedAt || null,
          finishedAt: ws?.finishedAt || ws?.updatedAt || p.updatedAt || null,
          lastDurationMs: ws?.lastDurationMs ?? null,
          totalUsage: ws?.totalUsage || null,
          changedFiles: Array.isArray(ws?.changedFiles) ? ws.changedFiles : [],
          summary: rawSummary.length > 600 ? `${rawSummary.slice(0, 599)}…` : rawSummary,
          worktreePath: ws?.worktreePath || null,
          branch: ws?.branch || null,
          threadId: ws?.threadId || null,
        });
      }
    }

    return {
      teamId,
      teamName,
      currentPlanId: activePlan?.id || null,
      currentTaskNumber,
      totalTasks: allExecuted.length || (activePlan ? 1 : 0),
      historicalWorkers,
      archivedWorkersCount,
      idleHistoricalWorkersCount,
      activeOtherWorkersCount,
    };
  }

  async function buildDashboardState({ planId, conversationId, surface } = {}) {
    const normalizedSurface = surface === 'aux_pane' ? 'aux_pane' : null;
    const requestCid = normalizeConversationId(conversationId);
    const cleanPlanId = String(planId || '').trim();
    const globalSettings = store.getSettings();
    const catalog = loadCodexCatalog({
      cachePath: modelsCachePath,
      includeHidden: true,
    });
    const codexStatus = statusService.getCachedOrSnapshot({
      triggerBackgroundRefresh: resolvedStatusBackgroundRefresh,
    });

    // Single-request in-memory snapshot caches to prevent redundant disk reads and worktree scans
    const workerStatesCache = new Map();
    const getCachedWorkerStates = (id) => {
      if (!id) return [];
      if (!workerStatesCache.has(id)) {
        const effectiveStates =
          typeof runner.getEffectiveWorkerStates === 'function'
            ? runner.getEffectiveWorkerStates(id)
            : store.listWorkerStates(id);
        workerStatesCache.set(id, effectiveStates);
      }
      return workerStatesCache.get(id);
    };

    if (normalizedSurface === 'aux_pane') {
      const scoped = cleanPlanId
        ? resolveScopedPlan({ planId: cleanPlanId, conversationId: requestCid })
        : {
            activePlan: null,
            boundConversationId: requestCid || null,
            requestedPlanMissing: false,
          };
      const effectiveCid = scoped.boundConversationId || requestCid || '';

      if (effectiveCid) {
        const eff = store.getEffectiveSettings(effectiveCid);
        const effectiveAgentPool = resolveAgentAllowedPool(catalog, eff.settings);
        const allConvPlans = store.listPlansForDisplayConversation(effectiveCid, 0);
        const executedRawPlans = allConvPlans.filter((p) =>
          isExecutedMemoryPlan(p, getCachedWorkerStates(p.id)),
        );
        // R29: Assign 1-based creation-order turnNumber across ALL executed plans BEFORE
        // slicing to 20 so conversations with >20 turns display the real turn number (e.g. Turn 21).
        const executedCreationSorted = [...executedRawPlans].sort((a, b) => {
          const ta = Date.parse(a.createdAt || a.updatedAt || '') || 0;
          const tb = Date.parse(b.createdAt || b.updatedAt || '') || 0;
          if (ta !== tb) return ta - tb;
          return String(a.id || '').localeCompare(String(b.id || ''));
        });
        const turnNumberById = new Map(
          executedCreationSorted.map((p, idx) => [p.id, idx + 1]),
        );
        const executedPlans = executedRawPlans
          .slice(0, 20)
          .map((p) => ({
            ...summarizeRecentPlan(p, getCachedWorkerStates),
            turnNumber: turnNumberById.get(p.id) || null,
          }));

        // U8: When no explicit planId is requested, ONLY fall back to the most recent
        // truly executed plan; draft-only conversations (cancelled/revision_requested/
        // awaiting_approval/unlaunched approved) return activePlan: null (clean empty state).
        let activePlan = cleanPlanId
          ? scoped.activePlan
          : executedRawPlans[0] || null;
        if (
          !cleanPlanId &&
          activePlan &&
          !isExecutedMemoryPlan(activePlan, getCachedWorkerStates(activePlan.id))
        ) {
          activePlan = executedRawPlans[0] || null;
        }

        const conversationPlans = [...executedPlans];
        if (
          cleanPlanId &&
          activePlan &&
          (activePlan.status === 'awaiting_approval' ||
            activePlan.status === 'approved') &&
          !conversationPlans.some((p) => p.id === activePlan.id)
        ) {
          conversationPlans.unshift(
            summarizeRecentPlan(activePlan, getCachedWorkerStates),
          );
        }

        const workerStates = activePlan
          ? enrichDashboardWorkerStates(activePlan, getCachedWorkerStates(activePlan.id))
          : [];
        const conversationMemory = buildConversationMemoryFromSnapshot(
          executedRawPlans,
          getCachedWorkerStates,
          { limit: 5 },
        );
        await attachContextUsage([{ planId: activePlan?.id, workers: workerStates }, ...conversationMemory], eff.settings);
        const reclaimStats = reclaimer.computeStatsForPlans(allConvPlans, {
          protectedPlanIds: activePlan ? [activePlan.id] : [],
          getWorkerStates: getCachedWorkerStates,
          scope: 'conversation',
        });
        const sessionTeam = buildSessionTeamSummary({
          effectiveCid,
          activePlan,
          executedRawPlans,
          turnNumberById,
          getCachedWorkerStates,
        });

        return {
          surface: 'aux_pane',
          boundConversationId: effectiveCid,
          unboundSession: false,
          settings: eff.settings,
          effectiveSettings: eff.settings,
          globalSettings: eff.globalSettings,
          settingsOverride: eff.settingsOverride,
          overrideActive: eff.overrideActive,
          overriddenKeys: eff.overriddenKeys,
          overrideReadError: eff.overrideReadError || null,
          catalog,
          effectiveAgentAllowedModels: effectiveAgentPool.slugs,
          agentAllowedWhitelistFallback: Boolean(effectiveAgentPool.whitelistFallback),
          agentAllowedStaleSlugs: effectiveAgentPool.staleSlugs || [],
          activePlan,
          sessionTeam,
          autoWakeStatus: buildAutoWakeSummary(activePlan),
          requestedPlanMissing: Boolean(scoped.requestedPlanMissing),
          workerStates,
          conversationPlans,
          recentPlans: conversationPlans,
          conversationMemory,
          reclaimStats,
          codexStatus,
          pluginRoot,
          dataDir: store.dataDir,
        };
      }

      const effectiveAgentPool = resolveAgentAllowedPool(catalog, globalSettings);
      if (cleanPlanId) {
        const workerStates = scoped.activePlan
          ? enrichDashboardWorkerStates(
              scoped.activePlan,
              getCachedWorkerStates(scoped.activePlan.id),
            )
          : [];
        await attachContextUsage([{ planId: scoped.activePlan?.id, workers: workerStates }], globalSettings);
        const rawReclaimStats = reclaimer.computeStatsForPlans(
          scoped.activePlan ? [scoped.activePlan] : [],
          {
            protectedPlanIds: scoped.activePlan ? [scoped.activePlan.id] : [],
            getWorkerStates: getCachedWorkerStates,
            scope: 'plan',
          },
        );
        const reclaimStats = {
          ...rawReclaimStats,
          scope: 'plan',
          scopedPlanId: scoped.activePlan?.id || null,
        };
        return {
          surface: 'aux_pane',
          boundConversationId: null,
          unboundSession: false,
          settings: globalSettings,
          effectiveSettings: globalSettings,
          globalSettings,
          settingsOverride: {},
          overrideActive: false,
          overriddenKeys: [],
          catalog,
          effectiveAgentAllowedModels: effectiveAgentPool.slugs,
          agentAllowedWhitelistFallback: Boolean(effectiveAgentPool.whitelistFallback),
          agentAllowedStaleSlugs: effectiveAgentPool.staleSlugs || [],
          activePlan: scoped.activePlan,
          sessionTeam: null,
          autoWakeStatus: buildAutoWakeSummary(scoped.activePlan),
          requestedPlanMissing: Boolean(scoped.requestedPlanMissing),
          workerStates,
          conversationPlans: scoped.activePlan
            ? [summarizeRecentPlan(scoped.activePlan, getCachedWorkerStates)]
            : [],
          recentPlans: [],
          conversationMemory: [],
          reclaimStats,
          codexStatus,
          pluginRoot,
          dataDir: store.dataDir,
        };
      }

      const reclaimStats = reclaimer.getReclaimStats({ protectedPlanIds: [] });
      const availableSessions = store.listAvailableSessions(15);
      const lastActive =
        typeof store.getLastActiveConversation === 'function'
          ? store.getLastActiveConversation()
          : null;
      const lastActiveConversationId = lastActive?.conversationId
        ? store.resolveRootConversationId(lastActive.conversationId)
        : null;
      return {
        surface: 'aux_pane',
        boundConversationId: null,
        unboundSession: true,
        settings: globalSettings,
        effectiveSettings: globalSettings,
        globalSettings,
        settingsOverride: {},
        overrideActive: false,
        overriddenKeys: [],
        catalog,
        effectiveAgentAllowedModels: effectiveAgentPool.slugs,
        agentAllowedWhitelistFallback: Boolean(effectiveAgentPool.whitelistFallback),
        agentAllowedStaleSlugs: effectiveAgentPool.staleSlugs || [],
        activePlan: null,
        autoWakeStatus: null,
        requestedPlanMissing: false,
        workerStates: [],
        recentPlans: [],
        conversationPlans: [],
        availableSessions,
        lastActiveConversationId,
        conversationMemory: [],
        reclaimStats,
        codexStatus,
        pluginRoot,
        dataDir: store.dataDir,
      };
    }

    // Legacy surface-omitted behavior (preserves existing P1-9 cross-conversation tests when unbound)
    const scoped = resolveScopedPlan({
      planId: cleanPlanId,
      conversationId: requestCid,
    });
    const effectiveCid = scoped.boundConversationId || requestCid || '';
    const eff = store.getEffectiveSettings(effectiveCid);
    const effectiveAgentPool = resolveAgentAllowedPool(catalog, eff.settings);
    const workerStates = scoped.activePlan
      ? enrichDashboardWorkerStates(
          scoped.activePlan,
          getCachedWorkerStates(scoped.activePlan.id),
        )
      : [];
    const convRawPlans = effectiveCid
      ? store.listPlansForDisplayConversation(effectiveCid, 0)
      : [];
    const conversationPlans = effectiveCid
      ? convRawPlans
          .slice(0, 20)
          .map((p) => summarizeRecentPlan(p, getCachedWorkerStates))
      : [];
    const recentPlans = effectiveCid
      ? conversationPlans.slice(0, 10)
      : store
          .listPlans(10)
          .filter((p) => p.status !== 'merged')
          .map((p) => summarizeRecentPlan(p, getCachedWorkerStates));
    const executedConvRawPlans = effectiveCid
      ? convRawPlans.filter((p) =>
          isExecutedMemoryPlan(p, getCachedWorkerStates(p.id)),
        )
      : [];
    const conversationMemory = effectiveCid
      ? buildConversationMemoryFromSnapshot(
          executedConvRawPlans,
          getCachedWorkerStates,
          { limit: 5 },
        )
      : [];
    await attachContextUsage([{ planId: scoped.activePlan?.id, workers: workerStates }, ...conversationMemory], eff.settings);
    const reclaimStats = effectiveCid
      ? reclaimer.computeStatsForPlans(convRawPlans, {
          protectedPlanIds: scoped.activePlan ? [scoped.activePlan.id] : [],
          getWorkerStates: getCachedWorkerStates,
          scope: 'conversation',
        })
      : reclaimer.getReclaimStats({
          protectedPlanIds: scoped.activePlan ? [scoped.activePlan.id] : [],
        });

    const legacyTurnNumberById = new Map(
      [...executedConvRawPlans]
        .sort((a, b) => {
          const ta = Date.parse(a.createdAt || a.updatedAt || '') || 0;
          const tb = Date.parse(b.createdAt || b.updatedAt || '') || 0;
          return ta !== tb ? ta - tb : String(a.id || '').localeCompare(String(b.id || ''));
        })
        .map((p, idx) => [p.id, idx + 1]),
    );
    const sessionTeam = buildSessionTeamSummary({
      effectiveCid,
      activePlan: scoped.activePlan,
      executedRawPlans: executedConvRawPlans,
      turnNumberById: legacyTurnNumberById,
      getCachedWorkerStates,
    });

    return {
      boundConversationId: scoped.boundConversationId,
      unboundSession: false,
      settings: eff.settings,
      effectiveSettings: eff.settings,
      globalSettings: eff.globalSettings,
      settingsOverride: eff.settingsOverride,
      overrideActive: eff.overrideActive,
      overriddenKeys: eff.overriddenKeys,
      catalog,
      effectiveAgentAllowedModels: effectiveAgentPool.slugs,
      agentAllowedWhitelistFallback: Boolean(effectiveAgentPool.whitelistFallback),
      agentAllowedStaleSlugs: effectiveAgentPool.staleSlugs || [],
      activePlan: scoped.activePlan,
      sessionTeam,
      autoWakeStatus: buildAutoWakeSummary(scoped.activePlan),
      requestedPlanMissing: Boolean(scoped.requestedPlanMissing),
      workerStates,
      recentPlans,
      conversationPlans,
      conversationMemory,
      reclaimStats,
      codexStatus,
      pluginRoot,
      dataDir: store.dataDir,
    };
  }

  // Register MCP App HTML resource for the inline approval card
  // (the right-side aux_pane workbench is served directly by the built-in Sidecar)
  server.registerResource(
    'codex-swarm-approval-card',
    APPROVAL_CARD_URI,
    {
      title: 'Codex Swarm Approval Card',
      description:
        'Inline conversation roster card rendered by codex_plan_create with live auto-saving edits and persistent read-only view after decision.',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const html = readUiBundleOrThrow(approvalCardHtmlPath, 'Codex Swarm Approval Card');
      return {
        contents: [
          {
            uri: APPROVAL_CARD_URI,
            mimeType: APP_MIME_TYPE,
            text: html,
          },
        ],
      };
    },
  );

  const parentConversationIdSchema = z.string().optional().describe(
    'For a /btw child, supply its parent conversation ID once. Keep conversationId set to the actual child ID.',
  );

  // 1. List local Codex models (single unified group sorted newest-to-oldest)
  server.registerTool(
    'codex_list_models',
    {
      title: 'List Local Codex Models',
      description:
        'Read local ~/.codex/models_cache.json and return all available Codex models in a single unified newest-to-oldest list with supported reasoning efforts, service tiers, conversation-scoped effective settings, and prior conversation turn memory. Always pass conversationId from <user_information>.',
      inputSchema: {
        conversationId: z
          .string()
          .optional()
          .describe('Actual current conversation ID for effective settings and prior turn memory'),
        parentConversationId: parentConversationIdSchema,
        includeHidden: z
          .boolean()
          .optional()
          .describe('Include hidden/special models (visibility="hide")'),
      },
    },
    async (args = {}, extra) => {
      const cid = extractConversationId(args, extra);
      if (args.parentConversationId !== undefined) store.setConversationParent(cid, args.parentConversationId);
      const eff = store.getEffectiveSettings(cid);
      const settings = eff.settings;
      const rawMemory = cid ? store.getConversationMemory(cid, { limit: 5 }) : [];
      const conversationMemory = Array.isArray(rawMemory) ? rawMemory : [];
      await attachContextUsage(conversationMemory, settings);
      const catalog = getCatalog(args.includeHidden);
      if (!catalog.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: catalog.error }],
        };
      }
      const fullCatalog = loadCodexCatalog({
        cachePath: modelsCachePath,
        includeHidden: true,
      });
      const activeCatalogForRouting = fullCatalog.ok ? fullCatalog : catalog;
      const effectiveAllowed = resolveAgentAllowedPool(
        activeCatalogForRouting,
        settings,
      );
      const roleOverrideEntries = summarizeRoleOverrides(
        settings,
        activeCatalogForRouting,
      );
      const effectiveRoleOverrides = roleOverrideEntries.map(
        ({ role, model, reasoningEffort, serviceTier }) => ({
          role,
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(serviceTier ? { serviceTier } : {}),
        }),
      );

      const effectiveAgentModelEfforts = Object.fromEntries(
        effectiveAllowed.slugs.map((slug) => [
          slug,
          settings.agentModelEfforts?.[slug] || AUTO_EFFORT,
        ]),
      );
      const poolSummary = effectiveAllowed.models
        .map((modelEntry) => {
          const slug = modelEntry.slug;
          const effVal = effectiveAgentModelEfforts[slug];
          const baseTag =
            effVal && effVal !== AUTO_EFFORT ? `fixed: ${effVal}` : 'auto';
          const matchingRoleEfforts = roleOverrideEntries
            .map((ov) => {
              const roleEff = ov.resolveEffortForModel(modelEntry);
              return roleEff ? `${ov.role}=${roleEff}` : null;
            })
            .filter(Boolean);
          return matchingRoleEfforts.length > 0
            ? `${slug} [${baseTag}; role overrides: ${matchingRoleEfforts.join(', ')}]`
            : `${slug} [${baseTag}]`;
        })
        .join(', ');

      const policyScopeLabel = eff.overrideActive
        ? `conversation override (${cid}; overridden: ${eff.overriddenKeys.join(', ')})`
        : eff.parentConversationId
          ? `inherited settings (parent=${eff.parentConversationId})`
          : cid
            ? `global default (conversation=${cid})`
            : 'global default';

      const lines = [
        `Local Codex models (client=${catalog.clientVersion || 'unknown'}, visible=${catalog.counts.visible}, hidden=${catalog.counts.hidden}):`,
        `Policy Scope: ${policyScopeLabel}`,
        `Settings: approval=${settings.defaultApprovalMode}, selection=${settings.modelSelectionMode}, codex=${settings.defaultCodexModel} (effort=${settings.defaultCodexEffort}), locale=${settings.locale}`,
        `Agent Allowed Pool (${effectiveAllowed.isCustom ? 'custom whitelist' : 'default: all visible'}): ${poolSummary}`,
      ];
      if (eff.overrideReadError) {
        lines.push(
          `Warning: Failed to read conversation settings override (${eff.overrideReadError}). Showing the readable settings. Plan mutations require all settings records to be readable.`,
        );
      }
      if (effectiveAllowed.whitelistFallback) {
        lines.push(
          `Warning: None of the configured agentAllowedModels (${(effectiveAllowed.staleSlugs || []).join(', ')}) exist in local models_cache.json; temporarily falling back to all visible models (${effectiveAllowed.slugs.join(', ')}). Update agentAllowedModels in Codex Swarm settings.`,
        );
      }
      if (effectiveRoleOverrides.length > 0) {
        const roDesc = effectiveRoleOverrides
          .map((ro) => {
            const bits = [];
            if (ro.model) bits.push(`model=${ro.model}`);
            if (ro.reasoningEffort) bits.push(`effort=${ro.reasoningEffort}`);
            if (ro.serviceTier) bits.push(`tier=${ro.serviceTier}`);
            return `${ro.role} (${bits.join(', ')})`;
          })
          .join('; ');
        lines.push(
          `Role Overrides (highest effort precedence over agentModelEfforts when role/model matches): ${roDesc}`,
        );
      }
      if (settings.modelSelectionMode === 'agent_auto') {
        lines.push(
          `Active Mode = agent_auto: you MUST ONLY select Codex worker models from [${effectiveAllowed.slugs.join(', ')}]. Models tagged [fixed: <effort>] have server-locked effort; models tagged [auto] let you pick concrete effort by task difficulty.${effectiveRoleOverrides.length > 0 ? ' Matching roleOverrides take precedence over per-model effort locks.' : ''}`,
        );
      }
      lines.push(
        'Reasoning Effort Guide (when effort is auto): low/medium (quick lookup/docs/low complexity), high (standard coding/review), xhigh (complex multi-file coding/debugging/audit), max (hardest critical tasks — preferred ceiling for multi-worker swarms), ultra (maximum reasoning + automatic internal task delegation — best for a single critical worker or explicit user request; avoid enabling ultra across multiple parallel workers simultaneously).',
      );

      if (conversationMemory.length > 0) {
        lines.push('');
        lines.push(
          `## Conversation Memory (${conversationMemory.length} prior turn(s) in \`${cid}\`)`,
        );
        for (const mem of conversationMemory) {
          const filesNote =
            Array.isArray(mem.changedFiles) && mem.changedFiles.length > 0
              ? ` | files: ${mem.changedFiles.slice(0, 6).join(', ')}${mem.changedFiles.length > 6 ? ` (+${mem.changedFiles.length - 6})` : ''}`
              : '';
          lines.push(
            `- \`${mem.planId}\` [${mem.status}] "${mem.swarmTitle || 'Codex Swarm Task'}" — goal: ${compactInlineText(mem.goal, 140)}${filesNote}`,
          );
          const memWorkers = Array.isArray(mem.workers) ? mem.workers : [];
          for (const w of memWorkers) {
            const threadNote =
              w.resumable && w.threadId
                ? `resumable threadId=${w.threadId}`
                : w.threadId
                  ? `not resumable (threadId=${w.threadId})`
                  : 'no thread';
            const summaryNote = w.lastSummary
              ? ` — ${compactInlineText(w.lastSummary, 140)}`
              : '';
            const context = formatContextUsageInline(w.contextUsage);
            lines.push(
              `  - \`${w.name}\` (${w.role || 'coder'}, ${w.status || 'unknown'}, ${threadNote}${context ? ', ' + context : ''})${summaryNote}`,
            );
          }
        }
      }

      lines.push('');

      const listedSlugs = new Set();
      for (const g of catalog.groups) {
        lines.push(`## ${g.name}`);
        for (const m of g.models) {
          listedSlugs.add(m.slug);
          const tiers = m.serviceTiers.length
            ? ` | tiers: ${m.serviceTiers.map((t) => t.id).join(', ')}`
            : '';
          lines.push(
            `- \`${m.slug}\` (${m.displayName}) — default=${m.defaultReasoningLevel} | efforts: ${m.supportedEfforts.join(', ')}${tiers}`,
          );
        }
      }

      const extraAllowedHidden = effectiveAllowed.models.filter(
        (m) => !listedSlugs.has(m.slug),
      );
      if (extraAllowedHidden.length > 0) {
        lines.push('## Whitelisted Hidden / Special Models');
        for (const m of extraAllowedHidden) {
          const tiers = m.serviceTiers.length
            ? ` | tiers: ${m.serviceTiers.map((t) => t.id).join(', ')}`
            : '';
          lines.push(
            `- \`${m.slug}\` (${m.displayName}) — default=${m.defaultReasoningLevel} | efforts: ${m.supportedEfforts.join(', ')}${tiers}`,
          );
        }
      }

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          catalog,
          settings,
          effectiveSettings: settings,
          globalSettings: eff.globalSettings,
          settingsOverride: eff.settingsOverride,
          overrideActive: eff.overrideActive,
          overriddenKeys: eff.overriddenKeys,
          overrideReadError: eff.overrideReadError || null,
          conversationId: cid || null,
          ...(eff.parentConversationId ? { parentConversationId: eff.parentConversationId } : {}),
          conversationMemory,
          effectiveAgentAllowedModels: effectiveAllowed.slugs,
          agentAllowedWhitelistFallback: Boolean(effectiveAllowed.whitelistFallback),
          agentAllowedStaleSlugs: effectiveAllowed.staleSlugs || [],
          effectiveAgentModelEfforts,
          effectiveRoleOverrides,
        },
      };
    },
  );

  // 3. Get / Update settings
  server.registerTool(
    'codex_get_settings',
    {
      title: 'Get Codex Swarm Settings',
      description:
        'Read persistent Codex Swarm settings (effective settings for conversationId if supplied, plus globalSettings and override metadata).',
      inputSchema: {
        conversationId: z
          .string()
          .optional()
          .describe('Optional conversation ID to resolve conversation-scoped effective settings'),
      },
    },
    async (args = {}, extra) => {
      const cid = extractConversationId(args, extra);
      const eff = store.getEffectiveSettings(cid);
      return {
        content: [{ type: 'text', text: JSON.stringify(eff.settings, null, 2) }],
        structuredContent: {
          settings: eff.settings,
          effectiveSettings: eff.settings,
          globalSettings: eff.globalSettings,
          settingsOverride: eff.settingsOverride,
          overrideActive: eff.overrideActive,
          overriddenKeys: eff.overriddenKeys,
          overrideReadError: eff.overrideReadError || null,
          conversationId: cid || null,
        },
      };
    },
  );

  const workerPolicySchema = {
    workerApiIdleTimeoutMin: z.literal(WORKER_API_IDLE_TIMEOUT_OPTIONS).optional(),
    workerCmdIdleWarnMin: z.literal(WORKER_CMD_IDLE_WARN_OPTIONS).optional(),
    workerLongRunWarnMin: z.literal(WORKER_LONG_RUN_WARN_OPTIONS).optional(),
    workerContextAutoCompactPct: z.union([z.literal(0), z.number().int().min(30).max(90)]).optional(),
    workerContextBlockPct: z.union([z.literal(0), z.number().int().min(40).max(95)]).optional(),
  };
  server.registerTool(
    'codex_set_settings',
    {
      title: 'Update Codex Swarm Settings',
      description:
        'Persist Codex Swarm settings globally (default scope="global") or per conversation (scope="conversation" with conversationId; supports resetConversationOverrides: true). Overridable policy keys: defaultApprovalMode, modelSelectionMode, defaultCodexModel, defaultCodexEffort, agentAllowedModels, agentModelEfforts and worker timeout, warning and context thresholds (0 disables each). Global-only keys (locale, autoReclaimEnabled, reclaimTtlHours, reclaimSkipDirtyWorktrees, showHiddenModels, defaultCodexServiceTier, roleOverrides) always save to global settings.',
      inputSchema: {
        scope: z.enum(['global', 'conversation']).optional(),
        conversationId: z.string().optional(),
        resetConversationOverrides: z.boolean().optional(),
        defaultApprovalMode: z.enum(['confirm', 'auto']).optional(),
        modelSelectionMode: z.enum(['global_fixed', 'agent_auto']).optional(),
        defaultCodexModel: z.string().optional(),
        defaultCodexEffort: z.string().optional(),
        defaultCodexServiceTier: z.string().optional(),
        agentAllowedModels: z.array(z.string()).optional(),
        resetAgentAllowedModels: z.boolean().optional(),
        agentModelEfforts: z.record(z.string(), z.string()).optional(),
        ...workerPolicySchema,
        autoReclaimEnabled: z.boolean().optional(),
        reclaimTtlHours: z.union([z.literal(1), z.literal(4), z.literal(24), z.literal(168)]).optional(),
        reclaimSkipDirtyWorktrees: z.boolean().optional(),
        locale: z.enum(['zh-CN', 'en']).optional(),
        showHiddenModels: z.boolean().optional(),
        roleOverrides: z.record(z.string(), z.any()).optional(),
      },
    },
    async (args = {}, extra) => {
      const scope =
        args.scope === 'conversation' || args.resetConversationOverrides === true
          ? 'conversation'
          : 'global';
      const cid = extractConversationId(args, extra);

      const workerPolicyPatch = Object.fromEntries(
        Object.keys(workerPolicySchema)
          .filter((key) => args[key] !== undefined)
          .map((key) => [key, args[key]]),
      );
      if (scope === 'conversation') {
        if (!cid) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'conversationId is required when saving conversation-scoped settings (scope="conversation").',
              },
            ],
          };
        }

        const globalPatch = {};
        if (args.locale !== undefined) globalPatch.locale = args.locale;
        if (args.autoReclaimEnabled !== undefined) {
          globalPatch.autoReclaimEnabled = Boolean(args.autoReclaimEnabled);
        }
        if (args.reclaimTtlHours !== undefined) {
          globalPatch.reclaimTtlHours = normalizeReclaimTtlHours(args.reclaimTtlHours, 168);
        }
        if (args.reclaimSkipDirtyWorktrees !== undefined) {
          globalPatch.reclaimSkipDirtyWorktrees = Boolean(args.reclaimSkipDirtyWorktrees);
        }
        if (args.showHiddenModels !== undefined) {
          globalPatch.showHiddenModels = Boolean(args.showHiddenModels);
        }
        if (args.roleOverrides !== undefined) {
          globalPatch.roleOverrides = args.roleOverrides;
        }

        if (args.resetConversationOverrides === true) {
          const resetCatalog = loadCodexCatalog({
            cachePath: modelsCachePath,
            includeHidden: true,
          });
          if (args.defaultCodexServiceTier !== undefined) {
            const currentGlobal = store.getSettings();
            const matchedGlobalModel = resetCatalog?.ok
              ? findCodexModel(resetCatalog, currentGlobal.defaultCodexModel)
              : null;
            if (resetCatalog?.ok && matchedGlobalModel) {
              const tierCheck = validateCodexSelection(resetCatalog, {
                model: matchedGlobalModel.slug,
                reasoningEffort: currentGlobal.defaultCodexEffort,
                serviceTier: args.defaultCodexServiceTier,
                allowAutoEffort: true,
              });
              if (!tierCheck.ok) {
                return {
                  isError: true,
                  content: [{ type: 'text', text: tierCheck.errors.join('\n') }],
                };
              }
              globalPatch.defaultCodexServiceTier = tierCheck.normalized.serviceTier;
            } else {
              const normTier = String(args.defaultCodexServiceTier || '')
                .trim()
                .toLowerCase();
              globalPatch.defaultCodexServiceTier =
                !normTier || normTier === 'standard' ? 'default' : normTier;
            }
          }
          if (Object.keys(globalPatch).length > 0) {
            store.updateSettings(globalPatch);
          }
          const eff = store.setConversationSettingsOverride(cid, null);
          const effectiveAgentAllowedModels = resetCatalog.ok
            ? resolveAgentAllowedPool(resetCatalog, eff.settings).slugs
            : eff.settings.agentAllowedModels;
          return {
            content: [
              {
                type: 'text',
                text: `Conversation overrides reset for ${cid}; inheriting ${eff.parentConversationId ? 'parent' : 'global'} settings: approval=${eff.settings.defaultApprovalMode}, selection=${eff.settings.modelSelectionMode}, codex=${eff.settings.defaultCodexModel} (${eff.settings.defaultCodexEffort}), agentPool=${eff.settings.agentAllowedModels.length ? eff.settings.agentAllowedModels.join(',') : 'all-visible'}, locale=${eff.settings.locale}.`,
              },
            ],
            structuredContent: {
              settings: eff.settings,
              effectiveSettings: eff.settings,
              globalSettings: eff.globalSettings,
              settingsOverride: eff.settingsOverride,
              overrideActive: eff.overrideActive,
              overriddenKeys: eff.overriddenKeys,
              scope: 'conversation',
              conversationId: cid,
              effectiveAgentAllowedModels,
            },
          };
        }

        const currentEff = store.getEffectiveSettings(cid);
        const current = currentEff.settings;
        const currentGlobal = currentEff.globalSettings;
        const convPatch = workerPolicyPatch;

        if (args.defaultApprovalMode !== undefined) {
          convPatch.defaultApprovalMode = args.defaultApprovalMode;
        }
        if (args.modelSelectionMode !== undefined) {
          convPatch.modelSelectionMode = args.modelSelectionMode;
        }

        const needsFullCatalog =
          args.defaultCodexModel !== undefined ||
          args.defaultCodexEffort !== undefined ||
          args.defaultCodexServiceTier !== undefined ||
          args.agentAllowedModels !== undefined ||
          args.agentModelEfforts !== undefined;
        const fullCatalog = needsFullCatalog
          ? loadCodexCatalog({
              cachePath: modelsCachePath,
              includeHidden: true,
            })
          : null;

        if (args.agentModelEfforts !== undefined) {
          const incoming = normalizeAgentModelEfforts(args.agentModelEfforts);
          const mergedEfforts =
            Object.keys(args.agentModelEfforts).length === 0
              ? {}
              : { ...(current.agentModelEfforts || {}) };
          const errors = [];
          for (const [rawModel, rawEff] of Object.entries(incoming)) {
            if (fullCatalog?.ok) {
              const check = validateCodexSelection(fullCatalog, {
                model: rawModel,
                reasoningEffort: rawEff,
                allowAutoEffort: true,
              });
              if (!check.ok) {
                errors.push(...check.errors);
                continue;
              }
              mergedEfforts[check.normalized.model] =
                check.normalized.reasoningEffort;
            } else {
              mergedEfforts[rawModel] = rawEff;
            }
          }
          if (errors.length > 0) {
            return {
              isError: true,
              content: [{ type: 'text', text: errors.join('\n') }],
            };
          }
          convPatch.agentModelEfforts = mergedEfforts;
        }

        if (
          args.resetAgentAllowedModels === true ||
          (Array.isArray(args.agentAllowedModels) &&
            args.agentAllowedModels.length === 0)
        ) {
          convPatch.agentAllowedModels = [];
        } else if (args.agentAllowedModels !== undefined) {
          const dedupedRaw = normalizeSlugList(args.agentAllowedModels);
          if (dedupedRaw.length === 0) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'agentAllowedModels must contain at least 1 valid Codex model (pass [] or resetAgentAllowedModels: true to inherit all visible models).',
                },
              ],
            };
          }
          if (fullCatalog?.ok) {
            const invalid = [];
            const canonical = [];
            const seenSlug = new Set();
            for (const raw of dedupedRaw) {
              const entry = findCodexModel(fullCatalog, raw);
              if (!entry) {
                invalid.push(raw);
              } else if (!seenSlug.has(entry.slug)) {
                seenSlug.add(entry.slug);
                canonical.push(entry.slug);
              }
            }
            if (invalid.length > 0) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `Unknown Codex model(s) in agentAllowedModels: ${invalid.join(', ')}`,
                  },
                ],
              };
            }
            if (canonical.length === 0) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: 'agentAllowedModels must contain at least 1 valid Codex model.',
                  },
                ],
              };
            }
            convPatch.agentAllowedModels = canonical;
          } else {
            convPatch.agentAllowedModels = dedupedRaw;
          }
        }

        if (
          args.defaultCodexModel !== undefined ||
          args.defaultCodexEffort !== undefined ||
          args.defaultCodexServiceTier !== undefined
        ) {
          if (fullCatalog?.ok) {
            const check = validateCodexSelection(fullCatalog, {
              model: args.defaultCodexModel || current.defaultCodexModel,
              reasoningEffort:
                args.defaultCodexEffort !== undefined
                  ? args.defaultCodexEffort
                  : current.defaultCodexEffort,
              serviceTier:
                args.defaultCodexServiceTier || currentGlobal.defaultCodexServiceTier,
              allowAutoEffort: true,
            });
            if (!check.ok) {
              return {
                isError: true,
                content: [{ type: 'text', text: check.errors.join('\n') }],
              };
            }
            if (args.defaultCodexModel !== undefined) {
              convPatch.defaultCodexModel = check.normalized.model;
            }
            if (args.defaultCodexEffort !== undefined) {
              convPatch.defaultCodexEffort = check.normalized.reasoningEffort;
            }
            if (args.defaultCodexServiceTier !== undefined) {
              globalPatch.defaultCodexServiceTier = check.normalized.serviceTier;
            }
          } else {
            if (args.defaultCodexModel !== undefined) {
              convPatch.defaultCodexModel = args.defaultCodexModel;
            }
            if (args.defaultCodexEffort !== undefined) {
              convPatch.defaultCodexEffort = args.defaultCodexEffort;
            }
            if (args.defaultCodexServiceTier !== undefined) {
              globalPatch.defaultCodexServiceTier = args.defaultCodexServiceTier;
            }
          }
        }

        if (Object.keys(globalPatch).length > 0) {
          store.updateSettings(globalPatch);
        }

        const safeConvPatch = {};
        for (const [k, v] of Object.entries(convPatch)) {
          if (CONVERSATION_OVERRIDABLE_SET.has(k) && v !== undefined) {
            safeConvPatch[k] = v;
          }
        }

        const eff =
          Object.keys(safeConvPatch).length > 0
            ? store.setConversationSettingsOverride(cid, safeConvPatch)
            : store.getEffectiveSettings(cid);
        const effectiveCatalog =
          fullCatalog ||
          loadCodexCatalog({ cachePath: modelsCachePath, includeHidden: true });
        const effectiveAgentAllowedModels = effectiveCatalog.ok
          ? resolveAgentAllowedPool(effectiveCatalog, eff.settings).slugs
          : eff.settings.agentAllowedModels;

        return {
          content: [
            {
              type: 'text',
              text: `Conversation settings updated (${cid}): approval=${eff.settings.defaultApprovalMode}, selection=${eff.settings.modelSelectionMode}, codex=${eff.settings.defaultCodexModel} (${eff.settings.defaultCodexEffort}), agentPool=${eff.settings.agentAllowedModels.length ? eff.settings.agentAllowedModels.join(',') : 'all-visible'}, locale=${eff.settings.locale}.`,
            },
          ],
          structuredContent: {
            settings: eff.settings,
            effectiveSettings: eff.settings,
            globalSettings: eff.globalSettings,
            settingsOverride: eff.settingsOverride,
            overrideActive: eff.overrideActive,
            overriddenKeys: eff.overriddenKeys,
            scope: 'conversation',
            conversationId: cid,
            effectiveAgentAllowedModels,
          },
        };
      }

      const current = store.getSettings();
      const patch = workerPolicyPatch;
      if (args.defaultApprovalMode !== undefined) {
        patch.defaultApprovalMode = args.defaultApprovalMode;
      }
      if (args.modelSelectionMode !== undefined) {
        patch.modelSelectionMode = args.modelSelectionMode;
      }
      if (args.locale !== undefined) {
        patch.locale = args.locale;
      }
      if (args.autoReclaimEnabled !== undefined) {
        patch.autoReclaimEnabled = Boolean(args.autoReclaimEnabled);
      }
      if (args.reclaimTtlHours !== undefined) {
        patch.reclaimTtlHours = normalizeReclaimTtlHours(args.reclaimTtlHours, 168);
      }
      if (args.reclaimSkipDirtyWorktrees !== undefined) {
        patch.reclaimSkipDirtyWorktrees = Boolean(args.reclaimSkipDirtyWorktrees);
      }
      if (args.showHiddenModels !== undefined) {
        patch.showHiddenModels = Boolean(args.showHiddenModels);
      }
      if (args.roleOverrides !== undefined) {
        patch.roleOverrides = args.roleOverrides;
      }

      const needsFullCatalog =
        args.defaultCodexModel !== undefined ||
        args.defaultCodexEffort !== undefined ||
        args.defaultCodexServiceTier !== undefined ||
        args.agentAllowedModels !== undefined ||
        args.agentModelEfforts !== undefined;
      const fullCatalog = needsFullCatalog
        ? loadCodexCatalog({
            cachePath: modelsCachePath,
            includeHidden: true,
          })
        : null;

      if (args.agentModelEfforts !== undefined) {
        const incoming = normalizeAgentModelEfforts(args.agentModelEfforts);
        const mergedEfforts =
          Object.keys(args.agentModelEfforts).length === 0
            ? {}
            : { ...(current.agentModelEfforts || {}) };
        const errors = [];
        for (const [rawModel, rawEff] of Object.entries(incoming)) {
          if (fullCatalog?.ok) {
            const check = validateCodexSelection(fullCatalog, {
              model: rawModel,
              reasoningEffort: rawEff,
              allowAutoEffort: true,
            });
            if (!check.ok) {
              errors.push(...check.errors);
              continue;
            }
            mergedEfforts[check.normalized.model] =
              check.normalized.reasoningEffort;
          } else {
            mergedEfforts[rawModel] = rawEff;
          }
        }
        if (errors.length > 0) {
          return {
            isError: true,
            content: [{ type: 'text', text: errors.join('\n') }],
          };
        }
        patch.agentModelEfforts = mergedEfforts;
      }

      if (args.resetAgentAllowedModels === true) {
        patch.agentAllowedModels = [];
      } else if (args.agentAllowedModels !== undefined) {
        const dedupedRaw = normalizeSlugList(args.agentAllowedModels);
        if (dedupedRaw.length === 0) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'agentAllowedModels must contain at least 1 Codex model (use resetAgentAllowedModels: true to reset to all visible models).',
              },
            ],
          };
        }
        if (fullCatalog?.ok) {
          const invalid = [];
          const canonical = [];
          const seenSlug = new Set();
          for (const raw of dedupedRaw) {
            const entry = findCodexModel(fullCatalog, raw);
            if (!entry) {
              invalid.push(raw);
            } else if (!seenSlug.has(entry.slug)) {
              seenSlug.add(entry.slug);
              canonical.push(entry.slug);
            }
          }
          if (invalid.length > 0) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Unknown Codex model(s) in agentAllowedModels: ${invalid.join(', ')}`,
                },
              ],
            };
          }
          if (canonical.length === 0) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'agentAllowedModels must contain at least 1 valid Codex model.',
                },
              ],
            };
          }
          patch.agentAllowedModels = canonical;
        } else {
          patch.agentAllowedModels = dedupedRaw;
        }
      }

      if (
        args.defaultCodexModel !== undefined ||
        args.defaultCodexEffort !== undefined ||
        args.defaultCodexServiceTier !== undefined
      ) {
        if (fullCatalog?.ok) {
          const check = validateCodexSelection(fullCatalog, {
            model: args.defaultCodexModel || current.defaultCodexModel,
            reasoningEffort:
              args.defaultCodexEffort !== undefined
                ? args.defaultCodexEffort
                : current.defaultCodexEffort,
            serviceTier:
              args.defaultCodexServiceTier || current.defaultCodexServiceTier,
            allowAutoEffort: true,
          });
          if (!check.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: check.errors.join('\n') }],
            };
          }
          patch.defaultCodexModel = check.normalized.model;
          patch.defaultCodexEffort = check.normalized.reasoningEffort;
          patch.defaultCodexServiceTier = check.normalized.serviceTier;
        } else {
          if (args.defaultCodexModel) patch.defaultCodexModel = args.defaultCodexModel;
          if (args.defaultCodexEffort) patch.defaultCodexEffort = args.defaultCodexEffort;
          if (args.defaultCodexServiceTier) {
            patch.defaultCodexServiceTier = args.defaultCodexServiceTier;
          }
        }
      }

      const updated = store.updateSettings(patch);
      const eff = cid ? store.getEffectiveSettings(cid) : null;
      const effectiveSettings = eff ? eff.settings : updated;
      const effectiveCatalog =
        fullCatalog ||
        loadCodexCatalog({ cachePath: modelsCachePath, includeHidden: true });
      const effectiveAgentAllowedModels = effectiveCatalog.ok
        ? resolveAgentAllowedPool(effectiveCatalog, effectiveSettings).slugs
        : effectiveSettings.agentAllowedModels;
      return {
        content: [
          {
            type: 'text',
            text: `Settings updated: approval=${updated.defaultApprovalMode}, selection=${updated.modelSelectionMode}, codex=${updated.defaultCodexModel} (${updated.defaultCodexEffort}), agentPool=${updated.agentAllowedModels.length ? updated.agentAllowedModels.join(',') : 'all-visible'}, locale=${updated.locale}.`,
          },
        ],
        structuredContent: {
          settings: updated,
          effectiveSettings,
          globalSettings: updated,
          settingsOverride: eff ? eff.settingsOverride : {},
          overrideActive: eff ? eff.overrideActive : false,
          overriddenKeys: eff ? eff.overriddenKeys : [],
          scope: 'global',
          conversationId: cid || null,
          effectiveAgentAllowedModels,
        },
      };
    },
  );

  // 4. Create plan (enforces global_fixed / agent_auto hard locks + renders inline approval card)
  const workerInputSchema = z.object({
    name: z.string().describe('Short lowercase worker name (e.g. auth-coder, verifier)'),
    role: z
      .string()
      .optional()
      .describe('Role: architect | coder | refactor | debugger | tester | verifier | reviewer | auditor | researcher | explorer | docs'),
    complexity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    model: z.string().optional().describe('Codex model slug (e.g. gpt-6.2-sol)'),
    reasoningEffort: z.string().optional().describe('Concrete Codex reasoning effort (low/medium/high/xhigh/max/ultra)'),
    serviceTier: z.string().optional().describe('Optional Codex service tier (default/priority/ultrafast)'),
    workspace: z.enum(['inherit', 'share', 'branch', '']).nullish(),
    sandbox: z.enum(['read-only', 'workspace-write']).optional(),
    ownedPaths: z.array(z.string()).optional(),
    task: z.string().describe('Detailed self-contained task brief for this worker'),
    rationale: z.string().optional(),
  });

  function resolveAppendTarget(cid, planId) {
    const active = (plan) => store.countActivePlanWorkers(plan, runner.getEffectiveWorkerStates(plan.id)) > 0;
    if (planId !== undefined) {
      const target = store.getPlan(planId);
      if (!target || target.id !== planId || normalizeConversationId(target.conversationId) !== cid) {
        return { code: 'PLAN_NOT_FOUND', message: '当前会话中未找到目标计划。' };
      }
      if (target.status !== 'launched') {
        return { code: 'PLAN_NOT_LAUNCHED', message: '目标计划尚未启动，无法在运行中追加成员。' };
      }
      if (active(target)) return { target };
    } else {
      const launched = store.listPlansForConversation(cid, 0)
        .filter((p) => p.status === 'launched')
        .sort((a, b) => compareIsoDescServer(a.createdAt, b.createdAt));
      if (!launched.length) {
        return { code: 'NO_ACTIVE_PLAN', message: '当前会话没有已启动的计划，请调用 codex_plan_create 开启新一轮任务' };
      }
      const target = launched.find(active);
      if (target) return { target };
    }
    return { code: 'PLAN_ALREADY_SETTLED', message: '目标轮次已全部结束，请调用 codex_plan_create 开启新一轮任务' };
  }

  function launchAppendedWorkers(target, addedNames, { merged = false, replay = false } = {}) {
    const appendInfo = {
      appendedInPlace: true,
      addedWorkers: addedNames,
      ...(merged ? { mergedIntoPlanId: target.id } : {}),
    };
    const armOptions = { reason: 'add_workers', forceBump: true, excludeWorkers: addedNames };
    let launched;
    try {
      reclaimer.invalidateWorktreeCache();
      launched = runner.startPlan(target.id);
    } catch (err) {
      if (err.partialLaunch && err.startedWorkers?.length) tryArmPlanAutoWake(target.id, armOptions);
      return {
        isError: true,
        content: [{ type: 'text', text: `成员已并入 ${target.id}，启动失败（${err.message}）。请用 codex_swarm_run 重试启动，勿重复追加。` }],
        structuredContent: {
          ...appendInfo,
          errorCode: err.code || 'LAUNCH_FAILED',
          plan: target,
          ...(err.partialLaunch ? {
            partialLaunch: true,
            startedWorkers: err.startedWorkers,
            unstartedWorkers: err.unstartedWorkers,
            replayable: Boolean(err.replayable),
          } : {}),
        },
      };
    }
    const settled = isWorkerSummariesSettled(launched.plan, launched.workers);
    const { autoWakeAvailable, armError } = tryArmPlanAutoWake(
      target.id,
      replay && !launched.newlyStartedWorkers?.length ? { settledNow: settled } : armOptions,
    );
    const roster = launched.plan.workers.map((w) => w.name).join(', ');
    const header = `已原地加入当前运行中轮次 \`${target.id}\`。新增成员 ${addedNames.join(', ')}。同轮全部成员 ${roster}。`;
    const next = settled
      ? '成员已全部结束，请直接收集结果。'
      : '请在同轮输出 [Codex Swarm](sidecar://codex-swarm/codex_swarm_board/) 后立即结束本轮，等待 Sidecar 自动唤醒。END YOUR TURN IMMEDIATELY.';
    return {
      content: [{ type: 'text', text: `${header}\n${next}` }],
      structuredContent: {
        ...launched,
        ...appendInfo,
        autoWakeAvailable,
        settled,
        ...(armError ? { autoWakeError: armError } : {}),
      },
    };
  }

  server.registerTool(
    'codex_plan_add_workers',
    {
      title: 'Add Workers to a Running Codex Swarm Plan',
      description:
        'Join the current running task in place, keeping existing workers and the task number. Omit planId to select the latest active plan in this conversation. Confirm mode waits for inline approval.',
      inputSchema: {
        conversationId: z.string().optional(),
        parentConversationId: parentConversationIdSchema,
        planId: z.string().optional(),
        approvalMode: z.enum(['confirm', 'auto']).optional(),
        workers: z.array(workerInputSchema).min(1),
      },
      _meta: { ui: { resourceUri: APPROVAL_CARD_URI } },
    },
    (args, extra) => createOrAppendPlan(args, extra, true),
  );

  server.registerTool(
    'codex_plan_create',
    {
      title: 'Create Codex Swarm Plan',
      description:
        'Create a conversation-scoped direct-Codex subagent roster plan and render the inline approval card. Respects modelSelectionMode ("global_fixed" hard-locks Codex model/effort; "agent_auto" enforces allowed model pool and per-model effort locks). Always pass conversationId from <user_information>.',
      inputSchema: {
        conversationId: z
          .string()
          .optional()
          .describe('Actual current conversation ID for strict per-conversation isolation'),
        parentConversationId: parentConversationIdSchema,
        appendToPlanId: z.string().optional().describe('Join an active plan in this conversation in place'),
        swarmTitle: z.string().describe('Short swarm title'),
        goal: z.string().describe('Overall task goal'),
        cwd: z.string().optional().describe('Workspace root path'),
        approvalMode: z
          .enum(['confirm', 'auto'])
          .optional()
          .describe('Omit by default to read the latest panel settings. Pass only if the user explicitly specified --auto or --confirm in this turn.'),
        workers: z.array(workerInputSchema).min(1),
      },
      _meta: {
        ui: { resourceUri: APPROVAL_CARD_URI },
      },
    },
    (args, extra) => createOrAppendPlan(args, extra, false),
  );

  function createOrAppendPlan(args, extra, appendOnly) {
    try {
      const cid = extractConversationId(args, extra);
      let target = null;
      if (appendOnly || args.appendToPlanId !== undefined) {
        const match = resolveAppendTarget(cid, appendOnly ? args.planId : args.appendToPlanId);
        if (!match.target) {
          return {
            isError: true,
            content: [{ type: 'text', text: `${match.code}: ${match.message}` }],
            structuredContent: { errorCode: match.code },
          };
        }
        target = match.target;
      }
      const effRes = readStrictEffectiveSettingsOrError(cid, args.parentConversationId);
      if (!effRes.ok) {
        return effRes.response;
      }
      const eff = effRes.eff;
      const settings = eff.settings;
      const catalog = loadCodexCatalog({
        cachePath: modelsCachePath,
        includeHidden: true,
      });
      if (!catalog.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: catalog.error }],
        };
      }

      let approvalMode = args.approvalMode || settings.defaultApprovalMode;
      let approvalNote = '';
      if (cid && args.approvalMode && approvalMode !== settings.defaultApprovalMode && eff.effectiveSettingsUpdatedAt) {
        // Activity on an older plan can reorder history. Compare the latest creation in the actual conversation.
        const [prevPlan] = store.listPlansForConversation(cid, 0)
          .sort((a, b) => compareIsoDescServer(a.createdAt, b.createdAt));
        if (
          prevPlan?.approvalMode === approvalMode &&
          Date.parse(eff.effectiveSettingsUpdatedAt) > Date.parse(prevPlan.createdAt)
        ) {
          approvalMode = settings.defaultApprovalMode;
          approvalNote = settings.locale === 'en'
            ? `\n\nThe latest panel settings override the previous plan's repeated approvalMode (${args.approvalMode} → ${approvalMode}).`
            : `\n\n已按最新面板设置覆盖沿用上一计划的旧 approvalMode 参数（${args.approvalMode} → ${approvalMode}）。`;
        }
      }

      const cwd = target?.cwd ?? args.cwd ?? '';
      const planCwd = path.resolve(String(cwd).trim() || '.');
      const needsDefaultWriteWorkspace = args.workers.some((draft) =>
        (draft.workspace == null || draft.workspace === '') &&
        !READ_ONLY_ROLES.has(String(draft.role || 'coder').trim().toLowerCase()),
      );
      const gitRepo = needsDefaultWriteWorkspace ? inspectGitRepoRoot(planCwd) : null;
      const useDirectWorkspace = gitRepo !== null && !gitRepo.repoRoot;
      const resolved = uniqueWorkers(args.workers, catalog, settings, {
        existingNames: target?.workers.map((worker) => worker.name),
        respectManualOverride: false,
        defaultWriteWorkspace: useDirectWorkspace ? 'inherit' : 'share',
      });
      if (!resolved.ok) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Invalid worker specification:\n- ${resolved.errors.join('\n- ')}`,
            },
          ],
        };
      }

      let workspaceNote = '';
      if (useDirectWorkspace) {
        workspaceNote = settings.locale === 'en'
          ? `\n\nGit worktree isolation is unavailable in \`${planCwd}\` (${gitRepo.detail}). Workers with a default write workspace automatically use \`inherit\` and run directly in this directory.`
          : `\n\n目录 \`${planCwd}\` 无法创建 Git worktree（${gitRepo.detail}）。使用默认工作区的写入角色已自动降级为 \`inherit\`，直接在该目录执行。`;
      }
      const warningsNote =
        resolved.warnings && resolved.warnings.length > 0
          ? `\n\n> **Warning**: ${resolved.warnings.join(' ')}`
          : '';
      const notes = approvalNote + workspaceNote + warningsNote;
      const warningData = resolved.warnings.length
        ? { warnings: resolved.warnings, fallbackNotice: resolved.fallbackNotice }
        : {};
      if (target && approvalMode === 'auto') {
        const { plan, addedWorkers } = store.appendWorkersToPlan(target.id, resolved.workers);
        const result = launchAppendedWorkers(plan, addedWorkers.map((w) => w.name));
        result.content[0].text += notes;
        Object.assign(result.structuredContent, warningData);
        return result;
      }

      const plan = store.createPlan({
        conversationId: cid,
        swarmTitle: args.swarmTitle || target?.swarmTitle,
        goal: args.goal || target?.goal,
        cwd,
        approvalMode,
        modelSelectionMode: settings.modelSelectionMode,
        workers: resolved.workers,
        targetPlanId: target?.id,
      });
      const md = formatPlanMarkdownTable(plan);
      const appendNote = target
        ? `\n\n确认后将原地并入运行中的轮次 \`${target.id}\`，不干扰原有成员。若审批时该轮已结束，将作为新一轮启动。请立即结束本轮，等待用户在卡片上审批。`
        : '';
      const autoWakeLikely =
        Boolean(normalizeConversationId(plan.conversationId)) && readAutoWakeAvailability();
      const nextStepNote =
        plan.status === 'awaiting_approval'
          ? '\n\nSTOP HERE AND END YOUR TURN NOW. Do NOT call `ask_question`, `codex_plan_approve`, `codex_swarm_run`, or any other tool. Wait for the user to click Approve or Reject directly on the inline roster card.'
          : autoWakeLikely
            ? '\n\nAuto-approved: proceed immediately to `codex_swarm_run{planId}`, output a concise 1-line launch status with `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` in the SAME turn, and follow the `autoWakeAvailable` result from `codex_swarm_run` (end turn if `true`, otherwise wait via `codex_swarm_wait{planId}`).'
            : '\n\nAuto-approved: proceed immediately to `codex_swarm_run{planId}`, output a concise 1-line launch status with `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` in the SAME turn, and then wait via `codex_swarm_wait{planId}`.';

      return {
        content: [{ type: 'text', text: md + notes + appendNote + nextStepNote }],
        structuredContent: {
          plan,
          conversationId: plan.conversationId || null,
          ...warningData,
        },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err.message }],
        ...(err.code ? { structuredContent: { errorCode: err.code } } : {}),
      };
    }
  }

  // 5. Update an existing plan (ALWAYS respects user manual overrides from approval card!)
  server.registerTool(
    'codex_plan_update',
    {
      title: 'Update Codex Swarm Plan',
      description:
        'Update workers (name, model, reasoningEffort, serviceTier, workspace, sandbox, task) on an existing plan. Always honors explicit user edits even when global_fixed mode is active.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string(),
        swarmTitle: z.string().optional(),
        approvalMode: z.enum(['confirm', 'auto']).optional(),
        expectedUpdatedAt: z
          .string()
          .optional()
          .describe(
            'Optional optimistic revision guard matching plan.updatedAt; if provided while awaiting_approval and the plan changed remotely, rejects with PLAN_REVISION_CONFLICT without mutating.',
          ),
        workers: z.array(workerInputSchema).min(1),
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
      if (!hasValidPlanIdStem(args.planId)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
        };
      }
      const catalog = loadCodexCatalog({
        cachePath: modelsCachePath,
        includeHidden: true,
      });

      try {
        return store.withPlanLock(args.planId, () => {
          const { activePlan: plan } = resolveScopedPlan({
            planId: args.planId,
            conversationId: cid,
          });
          if (!plan) {
            return {
              isError: true,
              content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
            };
          }
          if (plan.status !== 'awaiting_approval') {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Plan "${args.planId}" is already ${plan.status} and cannot be edited.`,
                },
              ],
            };
          }

          const expectedUpdatedAt =
            args.expectedUpdatedAt !== undefined && args.expectedUpdatedAt !== null
              ? String(args.expectedUpdatedAt).trim()
              : '';
          if (
            expectedUpdatedAt &&
            String(plan.updatedAt || '') !== expectedUpdatedAt
          ) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `PLAN_REVISION_CONFLICT: Plan "${args.planId}" was updated remotely (expected updatedAt=${expectedUpdatedAt}, current updatedAt=${plan.updatedAt}). Reload the latest roster before editing.`,
                },
              ],
              structuredContent: {
                errorCode: 'PLAN_REVISION_CONFLICT',
                planId: plan.id,
                expectedUpdatedAt,
                currentUpdatedAt: plan.updatedAt,
                plan,
              },
            };
          }

          const effRes = readStrictEffectiveSettingsOrError(
            plan.conversationId || cid,
          );
          if (!effRes.ok) {
            return effRes.response;
          }
          const settings = effRes.eff.settings;

          if (!catalog.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: catalog.error }],
            };
          }

          const resolved = uniqueWorkers(args.workers, catalog, settings, {
            respectManualOverride: true,
          });
          if (!resolved.ok) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Invalid updated worker specification:\n- ${resolved.errors.join('\n- ')}`,
                },
              ],
            };
          }

          if (args.swarmTitle) plan.swarmTitle = args.swarmTitle;
          if (args.approvalMode) plan.approvalMode = args.approvalMode;
          plan.workers = resolved.workers;
          const saved = store.savePlan(plan);

          return {
            content: [{ type: 'text', text: formatPlanMarkdownTable(saved) }],
            structuredContent: { plan: saved },
          };
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
          ...(err?.code ? { structuredContent: { errorCode: err.code } } : {}),
        };
      }
    },
  );

  // 6. Approve or cancel a plan (idempotent + optional launch: true one-step start)
  server.registerTool(
    'codex_plan_approve',
    {
      title: 'Approve or Cancel Codex Swarm Plan',
      description:
        'Idempotently approve, reject/cancel, or return for revision ("revise") a Codex Swarm plan. Omit `workers` to preserve live card edits. Set `launch: true` with decision="approve" to approve and immediately start all workers through the native Codex CLI, preferring the version bundled with Codex Desktop.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string(),
        decision: z.enum(['approve', 'cancel', 'revise']).default('approve'),
        actor: z.enum(['user', 'panel', 'hook']).optional(),
        note: z.string().optional(),
        launch: z
          .boolean()
          .optional()
          .describe(
            'When true and decision="approve", launch all workers in the background via the native Codex CLI (Codex Desktop preferred) and return in <1s.',
          ),
        expectedUpdatedAt: z
          .string()
          .optional()
          .describe(
            'Optional optimistic revision guard matching plan.updatedAt; if provided on decision="approve" while awaiting_approval and the plan changed remotely, rejects with PLAN_REVISION_CONFLICT without mutating or launching.',
          ),
        workers: z.array(workerInputSchema).min(1).optional(),
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
      if (!hasValidPlanIdStem(args.planId)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
        };
      }

      const preloadedCatalog = args.workers
        ? loadCodexCatalog({
            cachePath: modelsCachePath,
            includeHidden: true,
          })
        : null;

      let lockOutcome;
      try {
        lockOutcome = store.withPlanLock(args.planId, () => {
          const { activePlan: existing } = resolveScopedPlan({
            planId: args.planId,
            conversationId: cid,
          });
          if (!existing) {
            return {
              errorResponse: {
                isError: true,
                content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
              },
            };
          }

          const expectedUpdatedAt =
            args.expectedUpdatedAt !== undefined && args.expectedUpdatedAt !== null
              ? String(args.expectedUpdatedAt).trim()
              : '';
          const cleanNote = String(args.note || '').trim();
          const existingNoteForDecision =
            args.decision === 'revise'
              ? String(existing.revisionNote || '').trim()
              : String(existing.approvalNote || '').trim();
          // V9 + D15: Enforce expectedUpdatedAt optimistic concurrency guard across ALL decisions
          // (approve, revise, cancel) whenever supplied by the caller.
          // Only treat matching status as idempotent when cleanNote will NOT overwrite an existing
          // note; allow valid cancel on an unlaunched approved plan when expectedUpdatedAt matches.
          const noteMatchesOrEmpty =
            !cleanNote ||
            cleanNote === existingNoteForDecision ||
            (args.decision === 'approve' && ['launched', 'merged'].includes(existing.status));
          const decisionAlreadyMatchesStatus =
            noteMatchesOrEmpty &&
            ((args.decision === 'approve' &&
              ['approved', 'launched', 'merged'].includes(existing.status)) ||
              (args.decision === 'cancel' && existing.status === 'cancelled') ||
              (args.decision === 'revise' && existing.status === 'revision_requested'));
          // R21: Allow same-status note updates (revise on revision_requested, cancel on cancelled)
          // when expectedUpdatedAt matches current updatedAt, matching store.approvePlan rules.
          const allowedExpectedStatus =
            existing.status === 'awaiting_approval' ||
            (args.decision === 'cancel' &&
              (existing.status === 'approved' || existing.status === 'cancelled')) ||
            (args.decision === 'revise' && existing.status === 'revision_requested');
          if (
            expectedUpdatedAt &&
            !decisionAlreadyMatchesStatus &&
            ((existing.updatedAt && existing.updatedAt !== expectedUpdatedAt) ||
              !allowedExpectedStatus)
          ) {
            return {
              errorResponse: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `PLAN_REVISION_CONFLICT: Plan "${args.planId}" was updated remotely (status=${existing.status}, expected updatedAt=${expectedUpdatedAt}, current updatedAt=${existing.updatedAt}). Reload the latest roster before submitting "${args.decision}".`,
                  },
                ],
                structuredContent: {
                  errorCode: 'PLAN_REVISION_CONFLICT',
                  planId: existing.id,
                  expectedUpdatedAt,
                  currentUpdatedAt: existing.updatedAt,
                  currentStatus: existing.status,
                  plan: existing,
                },
              },
            };
          }

          const effRes = readStrictEffectiveSettingsOrError(
            existing.conversationId || cid,
          );
          if (!effRes.ok) {
            return { errorResponse: effRes.response };
          }
          const settings = effRes.eff.settings;

          // B3: ONLY apply/save args.workers while plan is still awaiting_approval
          if (args.workers && existing.status === 'awaiting_approval') {
            const catalog =
              preloadedCatalog ||
              loadCodexCatalog({
                cachePath: modelsCachePath,
                includeHidden: true,
              });
            if (!catalog.ok) {
              return {
                errorResponse: {
                  isError: true,
                  content: [{ type: 'text', text: catalog.error }],
                },
              };
            }
            const resolved = uniqueWorkers(args.workers, catalog, settings, {
              respectManualOverride: true,
            });
            if (!resolved.ok) {
              return {
                errorResponse: {
                  isError: true,
                  content: [
                    {
                      type: 'text',
                      text: `Invalid worker specification:\n- ${resolved.errors.join('\n- ')}`,
                    },
                  ],
                },
              };
            }
            existing.workers = resolved.workers;
            store.savePlan(existing);
          }

          try {
            const updated = store.approvePlan(args.planId, {
              decision: args.decision,
              actor: args.actor || 'user',
              note: args.note || '',
            });
            return { updated, alreadyMerged: existing.status === 'merged' };
          } catch (err) {
            return {
              errorResponse: {
                isError: true,
                content: [{ type: 'text', text: err.message }],
              },
            };
          }
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
          ...(err?.code ? { structuredContent: { errorCode: err.code } } : {}),
        };
      }

      if (lockOutcome.errorResponse) {
        return lockOutcome.errorResponse;
      }
      const updated = lockOutcome.updated;

      if (updated.status === 'merged') {
        const target = store.getPlan(updated.mergedIntoPlanId);
        if (!target || target.conversationId !== updated.conversationId) {
          return {
            isError: true,
            content: [{ type: 'text', text: '已合并的目标轮次不存在。' }],
            structuredContent: { errorCode: 'PLAN_NOT_FOUND' },
          };
        }
        const addedWorkers = updated.workers.map((w) => w.name);
        if (args.launch === true) {
          return launchAppendedWorkers(target, addedWorkers, {
            merged: true,
            replay: lockOutcome.alreadyMerged,
          });
        }
        return {
          content: [{ type: 'text', text: `已将 ${addedWorkers.join(', ')} 原地并入轮次 ${target.id}。请调用 codex_swarm_run{planId: "${target.id}"} 启动新增成员。` }],
          structuredContent: { plan: target, mergedIntoPlanId: target.id, addedWorkers, appendedInPlace: true },
        };
      }

      if (args.decision === 'approve' && args.launch === true) {
        let launched;
        try {
          reclaimer.invalidateWorktreeCache();
          launched = runner.startPlan(updated.id);
        } catch (err) {
          // V12 + D14: Re-read authoritative disk plan so partial launches that already
          // transitioned to 'launched' do not misreport approvedNotLaunched=true.
          let latestPlan = updated;
          try {
            latestPlan = store.getPlan(updated.id) || updated;
          } catch {
            latestPlan = updated;
          }
          if (err?.partialLaunch && Array.isArray(err.startedWorkers) && err.startedWorkers.length > 0) {
            tryArmPlanAutoWake(updated.id, { reason: 'launch' });
          }
          return {
            isError: true,
            content: [{ type: 'text', text: err.message }],
            structuredContent: {
              errorCode: err?.code || 'LAUNCH_FAILED',
              plan: latestPlan,
              approvedNotLaunched: latestPlan.status === 'approved',
              ...(err?.partialLaunch
                ? {
                    partialLaunch: true,
                    startedWorkers: err.startedWorkers || [],
                    unstartedWorkers: err.unstartedWorkers || [],
                    replayable: Boolean(err.replayable),
                  }
                : {}),
            },
          };
        }
        const settledNow = isWorkerSummariesSettled(launched.plan, launched.workers);
        const { autoWakeAvailable, armError } = tryArmPlanAutoWake(launched.plan.id, {
          reason: 'launch',
          settledNow,
        });
        const armErrSuffix = armError ? ` (registration failed: ${armError})` : '';
        const approveHeader = settledNow
          ? `Approved & completed ${launched.workers.length} Codex worker(s) for plan \`${launched.plan.id}\` ("${launched.plan.swarmTitle}"). All workers already settled — read results above or call \`codex_worker_status{planId: "${launched.plan.id}"}\`.`
          : autoWakeAvailable
            ? `Approved & launched ${launched.workers.length} Codex worker(s) for plan \`${launched.plan.id}\` ("${launched.plan.swarmTitle}"). Sidecar auto-wake is ACTIVE — output a concise 1-line status with \`[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)\` and END YOUR TURN IMMEDIATELY (zero polling; Sidecar will automatically wake this conversation on any worker state change and when all workers settle).`
            : `Approved & launched ${launched.workers.length} Codex worker(s) for plan \`${launched.plan.id}\` ("${launched.plan.swarmTitle}"). Sidecar auto-wake is unavailable${armErrSuffix}; fall back to \`codex_swarm_wait{planId: "${launched.plan.id}"}\` to collect results.`;
        return {
          content: [
            {
              type: 'text',
              text: formatWorkersSummaryText(approveHeader, launched.workers),
            },
          ],
          structuredContent: {
            ...launched,
            autoWakeAvailable,
            settled: settledNow,
            ...(armError ? { autoWakeError: armError } : {}),
          },
        };
      }

      return {
        content: [
          {
            type: 'text',
            text:
              updated.status === 'approved' || updated.status === 'launched'
                ? `Plan \`${updated.id}\` is ${updated.status}. Call \`codex_swarm_run{planId: "${updated.id}"}\` to launch workers.`
                : updated.status === 'revision_requested'
                  ? `Plan \`${updated.id}\` returned for revision${updated.revisionNote ? `: ${updated.revisionNote}` : ''}.`
                  : `Plan \`${updated.id}\` cancelled.`,
          },
        ],
        structuredContent: { plan: updated },
      };
    },
  );

  // 7. Launch all approved Codex workers concurrently in background (<1s non-blocking)
  server.registerTool(
    'codex_swarm_run',
    {
      title: 'Run Approved Codex Swarm',
      description:
        'Validate that a plan is approved, allocate isolated git worktrees for share/branch workers, and launch all workers concurrently in the background via the native Codex CLI (Codex Desktop preferred). Returns in <1s. When autoWakeAvailable is true, END YOUR TURN IMMEDIATELY and let Sidecar auto-wake this conversation on any worker state change or final settlement. Otherwise fall back to codex_swarm_wait.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().describe('Approved plan ID from codex_plan_create'),
        retryFailedWorkers: z
          .union([z.boolean(), z.array(z.string())])
          .optional()
          .describe(
            'Optional: true to retry startup-failed workers with no threadId, or a list of specific failed worker names to relaunch',
          ),
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
      if (cid) {
        const { activePlan } = resolveScopedPlan({
          planId: args.planId,
          conversationId: cid,
        });
        if (!activePlan) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
          };
        }
      }
      let launched;
      try {
        reclaimer.invalidateWorktreeCache();
        launched = runner.startPlan(args.planId, {
          retryFailedWorkers: args.retryFailedWorkers ?? false,
        });
      } catch (err) {
        if (err?.partialLaunch && Array.isArray(err.startedWorkers) && err.startedWorkers.length > 0) {
          tryArmPlanAutoWake(args.planId, { reason: 'launch' });
        }
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
          ...((err?.code || err?.partialLaunch)
            ? {
                structuredContent: {
                  ...(err?.code ? { errorCode: err.code } : {}),
                  ...(err?.partialLaunch
                    ? {
                        partialLaunch: true,
                        startedWorkers: err.startedWorkers || [],
                        unstartedWorkers: err.unstartedWorkers || [],
                        replayable: Boolean(err.replayable),
                      }
                    : {}),
                },
              }
            : {}),
        };
      }

      const settledNow = isWorkerSummariesSettled(launched.plan, launched.workers);
      const hasRetried =
        Array.isArray(launched.retriedWorkers) && launched.retriedWorkers.length > 0;
      const { autoWakeAvailable, armError } = tryArmPlanAutoWake(launched.plan.id, {
        reason: hasRetried ? 'retry_failed' : 'launch',
        forceBump: hasRetried,
        excludeWorkers: hasRetried ? launched.retriedWorkers : [],
        settledNow,
      });
      const armErrSuffix = armError ? `; registration failed: ${armError}` : '';
      const runHeader = settledNow
        ? `Plan \`${launched.plan.id}\` ("${launched.plan.swarmTitle}") already settled (${launched.workers.length} worker(s)). Output \`[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)\` and proceed directly to verification/summary.`
        : autoWakeAvailable
          ? `Launched ${launched.workers.length} direct Codex worker(s) for plan \`${launched.plan.id}\` ("${launched.plan.swarmTitle}"). Output a concise 1-line status update with \`[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)\` in this turn and END YOUR TURN IMMEDIATELY (zero polling). Sidecar auto-wake is ACTIVE and will automatically wake this conversation whenever any worker changes state (finishes/fails/stops) and when all workers settle — do NOT loop \`codex_swarm_wait\`.`
          : `Launched ${launched.workers.length} direct Codex worker(s) for plan \`${launched.plan.id}\` ("${launched.plan.swarmTitle}"). Output a concise 1-line status update with \`[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)\` in this turn, then call \`codex_swarm_wait{planId: "${launched.plan.id}"}\` (Sidecar auto-wake unavailable${armErrSuffix}).`;

      return {
        content: [
          {
            type: 'text',
            text: formatWorkersSummaryText(runHeader, launched.workers),
          },
        ],
        structuredContent: {
          ...launched,
          autoWakeAvailable,
          settled: settledNow,
          ...(armError ? { autoWakeError: armError } : {}),
        },
      };
    },
  );

  // 8. Event-driven wait (ZERO polling/sleep, max 45s, wakes immediately on any worker settle)
  server.registerTool(
    'codex_swarm_wait',
    {
      title: 'Wait for Codex Swarm Progress',
      description:
        'Event-driven wait (zero polling) that returns immediately as soon as any running worker in the plan finishes/fails, when all workers are already settled, or at timeoutSec (default & max 45s).',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().describe('Plan ID to wait on'),
        timeoutSec: z
          .number()
          .min(1)
          .max(45)
          .optional()
          .describe('Max wait duration in seconds (default 45, max 45)'),
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
      if (cid) {
        const { activePlan } = resolveScopedPlan({
          planId: args.planId,
          conversationId: cid,
        });
        if (!activePlan) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
          };
        }
      }
      let result;
      try {
        result = await runner.waitForPlan(args.planId, {
          timeoutSec: args.timeoutSec,
          signal: extra?.signal || null,
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }

      const waitAborted = Boolean(result?.aborted || extra?.signal?.aborted);
      // V6: Never acknowledge/disarm autoWake if the caller cancelled/aborted the wait,
      // and always pass the exact snapshotStates returned to the caller.
      if (!waitAborted) {
        const snapStates = Array.isArray(result.snapshotStates)
          ? result.snapshotStates
          : null;
        if (result.settled) {
          try {
            store.disarmPlanAutoWake(args.planId, 'collected_by_wait', {
              snapshotStates: snapStates,
              nowMs: typeof nowFn === 'function' ? nowFn() : Date.now(),
            });
          } catch {
            // non-fatal
          }
        } else if (result.triggeredBy) {
          try {
            store.markPlanAutoWakeWorkersNotified(args.planId, null, {
              disarmIfSettled: false,
              snapshotStates: snapStates,
              nowMs: typeof nowFn === 'function' ? nowFn() : Date.now(),
            });
          } catch {
            // non-fatal
          }
        }
      }

      const { snapshotStates: _omitSnapshotStates, ...publicResult } = result;

      const activeList =
        Array.isArray(publicResult.activeWorkers) && publicResult.activeWorkers.length > 0
          ? publicResult.activeWorkers.join(', ')
          : 'none';
      const header = publicResult.settled
        ? `Plan \`${publicResult.planId}\` settled (all workers finished).`
        : publicResult.timedOut
          ? `Wait timed out after ${Math.min(45, Math.max(1, Number(args.timeoutSec) || 45))}s; still running: ${activeList}. Call \`codex_swarm_wait\` again to continue waiting.`
          : publicResult.triggeredBy
            ? `Worker \`${publicResult.triggeredBy}\` settled (${publicResult.triggeredStatus}); still running: ${activeList}.`
            : `Plan \`${publicResult.planId}\` is not settled (planStatus=${publicResult.planStatus}); active workers: ${activeList}.`;

      return {
        content: [
          {
            type: 'text',
            text: formatWorkersSummaryText(header, publicResult.workers),
          },
        ],
        structuredContent: publicResult,
      };
    },
  );

  // 9. Send follow-up turn to a Codex worker by resuming its persisted threadId
  server.registerTool(
    'codex_worker_send',
    {
      title: 'Send Follow-Up to Codex Worker',
      description:
        'Resume an existing worker thread via the native Codex CLI (Codex Desktop preferred) to send follow-up instructions or review feedback. Starts in the background and returns immediately. When autoWakeAvailable is true, end your turn and let Sidecar auto-wake on completion (otherwise fall back to codex_swarm_wait).',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().describe('Plan ID'),
        workerName: z.string().describe('Target worker name'),
        message: z.string().min(1).describe('Follow-up prompt or review feedback'),
        compactFirst: z.boolean().optional().describe('Require successful native context compaction before resuming'),
        force: z.boolean().optional().describe('Bypass the overload block while retaining automatic compaction'),
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
      const { activePlan } = resolveScopedPlan({ planId: args.planId, conversationId: cid });
      if (!activePlan) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
        };
      }
      if (typeof args.message !== 'string' || !args.message.trim()) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'INVALID_MESSAGE: Follow-up message cannot be empty or whitespace-only.',
            },
          ],
          structuredContent: { errorCode: 'INVALID_MESSAGE' },
        };
      }
      let workerSummary;
      let contextUsage;
      let compactedInfo;
      let compactWarning;
      try {
        const { planId, workerName } = args;
        const state = activePlan.workers.some((w) => w.name === workerName)
          ? store.getWorkerState(planId, workerName)
          : null;
        if (state?.threadId && TERMINAL_WORKER_STATUSES.has(state.status) &&
            !state.archivedAt && state.memoryState !== 'archived' &&
            !state.sessionReclaimedAt && !state.reclaimedAt) {
          const eff = readStrictEffectiveSettingsOrError(activePlan.conversationId || cid);
          if (!eff.ok) return eff.response;
          const { workerContextAutoCompactPct: autoPct, workerContextBlockPct: blockPct } = eff.eff.settings;
          const ctx = await inspectContext(planId, workerName, eff.eff.settings);
          contextUsage = ctx;
          const shouldCompact = autoPct > 0 && ctx?.available && ctx.usedPercent >= autoPct;
          if (!args.force && !args.compactFirst && blockPct > 0 && ctx?.available &&
              (ctx.usedPercent >= blockPct || (shouldCompact && ctx.compactedCount >= 2))) {
            return {
              isError: true,
              content: [{
                type: 'text',
                text: `CONTEXT_OVERLOADED: ${workerName} 上下文已达 ${ctx.usedPercent}% (${ctx.usedTokens}/${ctx.contextWindow})，已压缩 ${ctx.compactedCount ?? 0} 次。继续复用效率将显著下降，建议新派上下文干净的子代理。确需复用可传 compactFirst: true 或 force: true。`,
              }],
              structuredContent: { errorCode: 'CONTEXT_OVERLOADED', contextUsage: ctx, planId, workerName },
            };
          }
          if (args.compactFirst || shouldCompact) {
            try {
              const compacted = await runner.compactWorkerThread(planId, workerName);
              if (!compacted.ok) throw new Error(compacted.error || 'Native compaction failed');
              contextUsage = compacted.contextUsage;
              compactedInfo = {
                beforePct: ctx?.usedPercent ?? null,
                afterPct: contextUsage?.usedPercent ?? null,
              };
            } catch (err) {
              if (args.compactFirst) {
                return {
                  isError: true,
                  content: [{ type: 'text', text: `CONTEXT_COMPACT_FAILED: 压缩失败，未发送追问。\n${err.message}` }],
                  structuredContent: { errorCode: 'CONTEXT_COMPACT_FAILED', contextUsage: ctx, planId, workerName },
                };
              }
              compactWarning = `自动压缩失败，已继续发送追问（${err.message}）。`;
            }
          }
        }
        reclaimer.invalidateWorktreeCache();
        workerSummary = runner.sendWorkerMessage(
          args.planId,
          args.workerName,
          args.message,
          { contextUsage, compaction: compactedInfo },
        );
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }

      let autoWakeAvailable = false;
      let armError = null;
      if (!isSidecarBridge) {
        const wakeRes = tryArmPlanAutoWake(args.planId, {
          reason: 'followup',
          forceBump: true,
          excludeWorkers: [args.workerName],
        });
        autoWakeAvailable = wakeRes.autoWakeAvailable;
        armError = wakeRes.armError;
      }

      const armErrSuffix = armError ? ` (auto-wake registration failed: ${armError})` : '';
      const pct = (value) => value == null ? '—' : `${value}%`;
      const compactNote = compactedInfo
        ? `上下文已压缩（${pct(compactedInfo.beforePct)} → ${pct(compactedInfo.afterPct)}）。\n`
        : compactWarning ? `${compactWarning}\n` : '';
      const sendNote = autoWakeAvailable
        ? `Resumed Codex worker \`${workerSummary.workerName}\` (threadId=${workerSummary.threadId}). Sidecar auto-wake is ACTIVE — END YOUR TURN IMMEDIATELY (zero polling; Sidecar will wake this conversation on any worker state change or final settlement).`
        : `Resumed Codex worker \`${workerSummary.workerName}\` (threadId=${workerSummary.threadId})${armErrSuffix}. Call \`codex_swarm_wait{planId: "${args.planId}"}\` to await completion.`;

      return {
        content: [
          {
            type: 'text',
            text: compactNote + sendNote,
          },
        ],
        structuredContent: {
          planId: args.planId,
          worker: workerSummary,
          ...(compactedInfo ? { compactedInfo } : {}),
          ...(compactWarning ? { compactWarning } : {}),
          autoWakeAvailable,
          ...(armError ? { autoWakeError: armError } : {}),
        },
      };
    },
  );

  // 10. Immediately abort single worker or all workers (+ optional git worktree cleanup)
  server.registerTool(
    'codex_worker_stop',
    {
      title: 'Stop Codex Worker(s)',
      description:
        'Immediately abort a running Codex worker (or all workers in the plan when workerName is omitted) via AbortController. Optionally pass cleanupWorktree: true to safely remove its clean git worktree(s) (pass forceDirtyWorktrees: true to force-remove dirty worktrees after exit).',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().describe('Plan ID'),
        workerName: z
          .string()
          .optional()
          .describe('Optional specific worker name; omit to stop all workers in plan'),
        cleanupWorktree: z
          .boolean()
          .optional()
          .describe('When true, remove the worker git worktree(s) and temporary codex-swarm/* branch after stopping'),
        forceDirtyWorktrees: z
          .boolean()
          .optional()
          .describe('When true alongside cleanupWorktree, also force-remove dirty worktrees once the worker has exited'),
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
      if (cid) {
        const { activePlan } = resolveScopedPlan({
          planId: args.planId,
          conversationId: cid,
        });
        if (!activePlan) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
          };
        }
      }
      // R5: Reject explicit blank/whitespace workerName fail-closed instead of stopping all workers.
      if (args.workerName !== undefined && !String(args.workerName).trim()) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'INVALID_WORKER_NAME: workerName cannot be blank or whitespace-only. Omit workerName to stop all workers.',
            },
          ],
          structuredContent: { errorCode: 'INVALID_WORKER_NAME' },
        };
      }
      let res;
      try {
        res = await runner.stopWorkers(args.planId, {
          workerName:
            args.workerName !== undefined ? String(args.workerName).trim() : null,
          cleanupWorktree: Boolean(args.cleanupWorktree),
          forceDirtyWorktrees: Boolean(args.forceDirtyWorktrees),
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
          ...(err?.code ? { structuredContent: { errorCode: err.code } } : {}),
        };
      } finally {
        reclaimer.invalidateWorktreeCache();
      }

      if (!isSidecarBridge) {
        // Coordinator already receives the exact stop outcome in this tool return;
        // mark stopped workers as seen (and disarm if all workers are now settled & seen)
        // to avoid a redundant self-echo wake while keeping armed for remaining runners.
        // When stopped by the user from Sidecar UI (isSidecarBridge === true), keep armed
        // so Sidecar auto-wakes the main agent once with the cancelled state change.
        try {
          const TERMINAL_STOP_STATUSES = new Set([
            'cancelled',
            'completed',
            'failed',
            'interrupted',
          ]);
          const terminalEntries = (Array.isArray(res?.stopped) ? res.stopped : []).filter(
            (s) => s?.workerName && !s.timedOut && TERMINAL_STOP_STATUSES.has(s.status),
          );
          const stoppedNames = terminalEntries.map((s) => s.workerName);
          const hasStateSnapshots = terminalEntries.some((s) =>
            Object.prototype.hasOwnProperty.call(s, 'state'),
          );
          const snapshotStates = hasStateSnapshots
            ? terminalEntries
                .map((s) => s.state)
                .filter((st) => st && typeof st === 'object' && st.workerName)
            : null;
          if (stoppedNames.length > 0) {
            store.markPlanAutoWakeWorkersNotified(args.planId, stoppedNames, {
              disarmIfSettled: true,
              disarmReason: 'stopped_by_coordinator',
              ...(snapshotStates ? { snapshotStates } : {}),
              nowMs: typeof nowFn === 'function' ? nowFn() : Date.now(),
            });
          }
        } catch {
          // non-fatal
        }
      }

      const pending = res.stopped.filter(
        (s) => s.timedOut || s.status === 'stopping',
      ).length;
      const stopSummary = pending
        ? `Stop still pending for ${pending} of ${res.stopped.length} worker(s)`
        : `Stopped ${res.stopped.length} worker(s)`;
      const lines = res.stopped.map(
        (s) =>
          `- \`${s.workerName}\`: status=${s.status} (wasRunning=${s.wasRunning}${s.cleanup ? `, worktreeRemoved=${s.cleanup.worktreeRemoved}, branchDeleted=${s.cleanup.branchDeleted}${s.cleanup.skippedDirty ? ', skippedDirty=true' : ''}` : ''})`,
      );
      // R22: Strip internal full worker state blobs before returning public structuredContent.
      const publicRes = {
        ...res,
        stopped: (Array.isArray(res?.stopped) ? res.stopped : []).map((entry) => {
          if (!entry || typeof entry !== 'object') return entry;
          const { state: _internalState, ...cleanEntry } = entry;
          return cleanEntry;
        }),
      };
      return {
        content: [
          {
            type: 'text',
            text: `${stopSummary} in plan \`${res.planId}\`:\n${lines.join('\n')}`,
          },
        ],
        structuredContent: publicRes,
      };
    },
  );

  // 11. Query live Codex worker status (strictly scoped by conversationId / planId)
  server.registerTool(
    'codex_worker_status',
    {
      title: 'Get Codex Worker Status',
      description:
        'Check real-time execution status, live activity, persisted threadId, model/effort, token usage, worktree branch/path, changed files, and last summary for workers in the current conversation or specific plan.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().optional(),
        workerName: z.string().optional(),
      },
    },
    async (args = {}, extra) => {
      const cid = extractConversationId(args, extra);
      const { activePlan: plan, requestedPlanMissing, boundConversationId } = resolveScopedPlan({
        planId: args.planId,
        conversationId: cid,
      });
      const { settings } = store.getEffectiveSettings(boundConversationId);
      const effectiveSettings = {
        approval: settings.defaultApprovalMode,
        selection: settings.modelSelectionMode,
        model: settings.defaultCodexModel,
        effort: settings.defaultCodexEffort,
        allowedModels: settings.agentAllowedModels,
      };
      const settingsSummary = `\n\nEffective settings — approval=${effectiveSettings.approval}, selection=${effectiveSettings.selection}, model=${effectiveSettings.model}, effort=${effectiveSettings.effort}, allowedModels=${effectiveSettings.allowedModels.join(', ') || 'all visible'}.`;
      if (!plan) {
        return {
          content: [
            {
              type: 'text',
              text: (requestedPlanMissing
                ? `Codex Swarm plan "${args.planId}" not found for this conversation.`
                : 'No Codex Swarm plan found for this conversation.') + settingsSummary,
            },
          ],
          structuredContent: {
            plan: null,
            workers: [],
            effectiveSettings,
            requestedPlanMissing: Boolean(requestedPlanMissing),
          },
        };
      }
      const states =
        typeof runner.getEffectiveWorkerStates === 'function'
          ? runner.getEffectiveWorkerStates(plan.id)
          : store.listWorkerStates(plan.id);
      let effectivePlan = plan;
      if (!isSidecarBridge && plan.autoWake?.armed === true) {
        try {
          // V6 + R6: Acknowledge ONLY the exact snapshot states actually being returned to the caller,
          // and capture the refreshed plan so returned autoWake/settled reflect post-ack state!
          const ackedPlan = store.markPlanAutoWakeWorkersNotified(
            plan.id,
            args.workerName ? [args.workerName] : null,
            {
              disarmIfSettled: true,
              disarmReason: 'collected_by_status',
              snapshotStates: states,
              nowMs: typeof nowFn === 'function' ? nowFn() : Date.now(),
            },
          );
          if (ackedPlan) effectivePlan = ackedPlan;
        } catch {
          // non-fatal
        }
      }
      const allFormatted = states.map(formatWorkerSummary);
      const filtered = (args.workerName
        ? states.filter((s) => s.workerName === args.workerName)
        : states
      ).map(formatWorkerSummary);
      await attachContextUsage([{ planId: plan.id, workers: filtered }], settings);
      const settled = isWorkerSummariesSettled(effectivePlan, allFormatted);
      const autoWakeStatus = buildAutoWakeSummary(effectivePlan);

      return {
        content: [
          {
            type: 'text',
            text: formatWorkersSummaryText(
              `Plan \`${effectivePlan.id}\` (${effectivePlan.swarmTitle}) — status=${effectivePlan.status}`,
              filtered,
            ) + settingsSummary,
          },
        ],
        structuredContent: {
          plan: effectivePlan,
          workers: filtered,
          effectiveSettings,
          settled,
          autoWakeStatus,
          requestedPlanMissing: false,
        },
      };
    },
  );

  // 11b. Proactive / on-demand resource reclamation (visible to BOTH model and app!)
  server.registerTool(
    'codex_reclaim_resources',
    {
      title: 'Reclaim Finished Codex Sessions & Worktrees',
      description:
        'Safely reclaim finished Codex worker sessions (via native `codex delete --force <UUID>` on registered plugin worker UUIDs only), clean unused git worktrees (protecting uncommitted changes unless forceDirtyWorktrees is true; set dirtyWorktreesOnly: true to clean only dirty worktrees without wiping finished sessions/plan history), and prune old plan history. Never touches running workers.',
      inputSchema: {
        forceAllFinished: z
          .boolean()
          .optional()
          .describe('Reclaim all finished workers regardless of TTL'),
        forceDirtyWorktrees: z
          .boolean()
          .optional()
          .describe('Explicitly remove worktrees even if they contain uncommitted changes'),
        dirtyWorktreesOnly: z
          .boolean()
          .optional()
          .describe('When true, only clean dirty worktrees of finished workers without deleting unrelated finished sessions or plan history'),
        archiveOnly: z
          .boolean()
          .optional()
          .describe('When true, freeze/archive inactive finished workers (releasing Codex sessions and clean worktrees while permanently preserving worker and plan history)'),
        planId: z
          .string()
          .optional()
          .describe('Optional specific planId to reclaim'),
        planIds: z
          .array(z.string())
          .optional()
          .describe('Optional list of specific planIds to scope reclamation'),
        conversationId: z
          .string()
          .optional()
          .describe('Optional conversationId to scope reclamation strictly to plans in that conversation'),
        scope: z
          .enum(['conversation', 'plan', 'global'])
          .optional()
          .describe('Optional explicit scope override ("conversation" restricts to the bound conversation; "plan" restricts to planId; "global" sweeps across all conversations)'),
        protectPlanId: z
          .string()
          .optional()
          .describe('Optional currently viewed planId to keep in history while reclaiming its sessions/worktrees'),
        confirmedDirtyTargets: z
          .array(
            z.object({
              planId: z.string(),
              workerName: z.string(),
              worktreePath: z.string(),
            }),
          )
          .optional()
          .describe('Optional explicit list of confirmed dirty worktree targets to force-delete when dirtyWorktreesOnly is true'),
      },
    },
    async (args = {}, extra) => {
      if (args.dirtyWorktreesOnly === true && args.forceAllFinished === true) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'CONFLICTING_RECLAIM_FLAGS: Cannot combine dirtyWorktreesOnly=true with forceAllFinished=true.',
            },
          ],
          structuredContent: {
            errorCode: 'CONFLICTING_RECLAIM_FLAGS',
          },
        };
      }
      // V2: Fail closed on blank/whitespace-only planId or all-blank non-empty planIds
      // instead of silently widening to a global reclaim sweep!
      if (args.planId !== undefined && args.planId !== null && !String(args.planId).trim()) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'INVALID_PLAN_ID: planId cannot be blank or whitespace-only.',
            },
          ],
          structuredContent: {
            errorCode: 'INVALID_PLAN_ID',
          },
        };
      }
      if (
        Array.isArray(args.planIds) &&
        args.planIds.length > 0 &&
        args.planIds.some((id) => !String(id || '').trim())
      ) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'INVALID_PLAN_ID: planIds cannot contain blank or whitespace-only entries.',
            },
          ],
          structuredContent: {
            errorCode: 'INVALID_PLAN_ID',
          },
        };
      }

      const cid = extractConversationId(args, extra);
      const protectedPlanIds = args.protectPlanId ? [args.protectPlanId] : [];
      const requestedPlanIds = Array.isArray(args.planIds)
        ? args.planIds.map((id) => String(id || '').trim()).filter(Boolean)
        : null;
      const requestedPlanId = String(args.planId || '').trim() || null;

      // R4: Explicit scope="plan" requires a single non-blank planId and forbids conflicting planIds.
      if (args.scope === 'plan' && !requestedPlanId) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'INVALID_PLAN_ID: scope="plan" requires a non-empty planId.',
            },
          ],
          structuredContent: {
            errorCode: 'INVALID_PLAN_ID',
          },
        };
      }
      if (
        requestedPlanId &&
        requestedPlanIds &&
        requestedPlanIds.some((id) => id !== requestedPlanId)
      ) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `CONFLICTING_RECLAIM_SCOPE: planId "${requestedPlanId}" conflicts with planIds [${requestedPlanIds.join(', ')}].`,
            },
          ],
          structuredContent: {
            errorCode: 'CONFLICTING_RECLAIM_SCOPE',
          },
        };
      }

      const usePlanScopeWithoutCid =
        !cid &&
        args.scope !== 'global' &&
        args.scope !== 'conversation' &&
        Boolean(requestedPlanId);
      const useConversationScope =
        !usePlanScopeWithoutCid &&
        (args.scope === 'conversation' ||
          args.scope === 'plan' ||
          (args.scope !== 'global' && (isSidecarBridge || Boolean(cid))));

      let result;
      try {
        result = await reclaimer.reclaim({
          mode: 'manual',
          forceAllFinished: Boolean(args.forceAllFinished),
          forceDirtyWorktrees: Boolean(args.forceDirtyWorktrees),
          dirtyWorktreesOnly: Boolean(args.dirtyWorktreesOnly),
          archiveOnly:
            args.archiveOnly !== undefined && args.archiveOnly !== null
              ? Boolean(args.archiveOnly)
              : false,
          confirmedDirtyTargets: Array.isArray(args.confirmedDirtyTargets)
            ? args.confirmedDirtyTargets
            : null,
          planId: requestedPlanId,
          planIds: requestedPlanIds,
          conversationId: useConversationScope ? cid : null,
          protectPlanId: args.protectPlanId || null,
          protectedPlanIds,
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
          ...(err?.code ? { structuredContent: { errorCode: err.code } } : {}),
        };
      } finally {
        reclaimer.invalidateWorktreeCache();
      }
      let reclaimStats;
      if (useConversationScope) {
        reclaimStats = reclaimer.computeStatsForPlans(
          store.listPlansForDisplayConversation(cid, 0),
          { protectedPlanIds, scope: 'conversation', bypassWorktreeCache: true },
        );
      } else if (usePlanScopeWithoutCid) {
        let scopedPlan = null;
        try {
          scopedPlan = store.getPlan(requestedPlanId);
        } catch {
          scopedPlan = null;
        }
        const rawPlanStats = reclaimer.computeStatsForPlans(
          scopedPlan ? [scopedPlan] : [],
          { protectedPlanIds, scope: 'plan', bypassWorktreeCache: true },
        );
        reclaimStats = {
          ...rawPlanStats,
          scope: 'plan',
          scopedPlanId: scopedPlan?.id || requestedPlanId,
        };
      } else {
        reclaimStats = reclaimer.getReclaimStats({ protectedPlanIds, bypassWorktreeCache: true });
      }

      if (result.skipped) {
        return {
          content: [{ type: 'text', text: `Reclaim skipped (${result.reason}).` }],
          structuredContent: { ...result, reclaimStats },
        };
      }

      const s = result.summary;
      const parts = [
        `sessions=${s.reclaimedSessions}`,
        `worktrees=${s.reclaimedWorktrees}`,
        `plans=${s.reclaimedPlans}`,
      ];
      if (s.archivedWorkers > 0) parts.push(`archived=${s.archivedWorkers}`);
      if (s.skippedDirtyWorktrees > 0) parts.push(`skippedDirty=${s.skippedDirtyWorktrees}`);
      if (s.skippedRunning > 0) parts.push(`skippedRunning=${s.skippedRunning}`);
      if (s.failedSessions + s.failedWorktrees > 0) {
        parts.push(`failed=${s.failedSessions + s.failedWorktrees}`);
      }

      return {
        content: [
          {
            type: 'text',
            text: `Resource reclaim complete: ${parts.join(', ')}.`,
          },
        ],
        structuredContent: { ...result, reclaimStats },
      };
    },
  );

  // 11c. App-only single-worker freeze/archive (releases session + clean worktree, preserves history forever)
  server.registerTool(
    'app_archive_worker',
    {
      title: 'Archive Finished Codex Worker',
      description:
        'Non-destructively freeze/archive an inactive finished worker: releases Codex session memory and clean worktree while permanently preserving its historical summary and stats.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string(),
        workerName: z.string(),
        forceDirtyWorktrees: z.boolean().optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args = {}, extra) => {
      const cid = extractConversationId(args, extra);
      const pid = String(args.planId || '').trim();
      const wName = String(args.workerName || '').trim();
      if (!pid || !wName) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'INVALID_ARCHIVE_TARGET: planId and workerName are required.' }],
          structuredContent: { errorCode: 'INVALID_ARCHIVE_TARGET' },
        };
      }
      if (cid) {
        const scoped = resolveScopedPlan({ planId: pid, conversationId: cid });
        if (!scoped.activePlan) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Plan "${pid}" not found.` }],
            structuredContent: { errorCode: 'PLAN_NOT_FOUND' },
          };
        }
      }
      try {
        reclaimer.invalidateWorktreeCache();
        const result = reclaimer.archiveWorker({
          planId: pid,
          workerName: wName,
          forceDirtyWorktrees: Boolean(args.forceDirtyWorktrees),
        });
        const errs = Array.isArray(result.errors) ? result.errors : [];
        if (!result.archived) {
          const errMsg =
            errs.join('; ') ||
            `Failed to release Codex session for worker "${wName}"; worker was not archived.`;
          return {
            isError: true,
            content: [{ type: 'text', text: `ARCHIVE_FAILED: ${errMsg}` }],
            structuredContent: {
              archived: false,
              errorCode: 'ARCHIVE_FAILED',
              planId: result.planId,
              workerName: result.workerName,
              archivedAt: result.archivedAt,
              releasedSession: result.releasedSession,
              removedWorktree: result.removedWorktree,
              skippedDirtyWorktree: result.skippedDirtyWorktree,
              errors: errs,
            },
          };
        }
        return {
          content: [
            {
              type: 'text',
              text:
                errs.length > 0
                  ? `Archived worker "${wName}" with warnings: ${errs.join('; ')}`
                  : `Archived worker "${wName}" (history preserved, memory released).`,
            },
          ],
          structuredContent: {
            archived: true,
            planId: result.planId,
            workerName: result.workerName,
            archivedAt: result.archivedAt,
            releasedSession: result.releasedSession,
            removedWorktree: result.removedWorktree,
            skippedDirtyWorktree: result.skippedDirtyWorktree,
            errors: errs,
            ...(errs.length > 0 ? { partialError: errs.join('; ') } : {}),
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
          ...(err?.code ? { structuredContent: { errorCode: err.code } } : {}),
        };
      }
    },
  );

  // 12. App-only state loader for Sidecar aux_pane UI (strict per-conversation isolation)
  server.registerTool(
    'app_get_dashboard_state',
    {
      title: 'Load Dashboard State',
      description:
        'Internal app-only tool returning single-group models, effective/global settings, and strictly conversation-scoped aux_pane dashboard state (never leaks other conversations).',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().optional(),
        surface: z.enum(['aux_pane']).optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args = {}, extra) => {
      const cid = extractConversationId(args, extra);
      const state = await buildDashboardState({
        planId: args.planId,
        conversationId: cid,
        surface: args.surface,
      });
      return {
        content: [{ type: 'text', text: 'Dashboard state loaded.' }],
        structuredContent: state,
      };
    },
  );

  // 13. Ultra-lightweight app-only plan status check (<2ms, single plan.json read)
  server.registerTool(
    'app_get_plan_status',
    {
      title: 'Get Lightweight Plan Status',
      description:
        'Ultra-fast app-only status check reading a single plan JSON file to return { id, status, approvalMode, approvedBy, updatedAt, locale } without scanning model caches or history.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
      const { activePlan: plan, requestedPlanMissing } = resolveScopedPlan({
        planId: args.planId,
        conversationId: cid,
      });
      const locale = store.getSettings().locale;
      if (!plan) {
        return {
          content: [{ type: 'text', text: 'Plan not found.' }],
          structuredContent: {
            id: args.planId,
            status: null,
            approvalMode: null,
            approvedBy: null,
            updatedAt: null,
            locale,
            requestedPlanMissing: Boolean(requestedPlanMissing),
          },
        };
      }
      const statusData = {
        id: plan.id,
        status: plan.status,
        approvalMode: plan.approvalMode || 'confirm',
        approvedBy: plan.approvedBy || null,
        updatedAt: plan.updatedAt || null,
        locale,
        requestedPlanMissing: false,
      };
      return {
        content: [{ type: 'text', text: `${plan.id}: ${plan.status}` }],
        structuredContent: statusData,
      };
    },
  );

  // 14. App-only live Codex device & quota refresh (queries codex app-server with offline fallback)
  server.registerTool(
    'app_refresh_codex_status',
    {
      title: 'Refresh Codex Device & Quota Status',
      description:
        'App-only tool querying local codex app-server for live account plan, 5h/7d rate limits, reset times, credits, and device environment status.',
      inputSchema: {},
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async () => {
      const codexStatus = await statusService.refreshNow();
      return {
        content: [{ type: 'text', text: `Codex status refreshed (${codexStatus.source}).` }],
        structuredContent: { codexStatus },
      };
    },
  );

  // 15. App-only manual auto-wake re-arm tool (F2: recovery CTA when wake retries fail/exhaust)
  server.registerTool(
    'app_retry_auto_wake',
    {
      title: 'Retry Sidecar Auto-Wake',
      description:
        'App-only recovery action that re-arms Sidecar auto-wake for a launched plan whose delivery failed or exhausted retries.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args, extra) => {
      const cleanPlanId = String(args.planId || '').trim();
      if (!cleanPlanId) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Plan ID is required to retry auto-wake.' }],
          structuredContent: { errorCode: 'PLAN_NOT_FOUND' },
        };
      }
      const cid = extractConversationId(args, extra);
      const { activePlan: plan } = resolveScopedPlan({
        planId: cleanPlanId,
        conversationId: cid,
      });
      if (!plan) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Plan "${cleanPlanId}" not found.` }],
          structuredContent: { errorCode: 'PLAN_NOT_FOUND' },
        };
      }
      if (plan.status !== 'launched') {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Plan "${plan.id}" is "${plan.status}"; auto-wake can only be retried for launched plans.`,
            },
          ],
          structuredContent: { errorCode: 'PLAN_NOT_LAUNCHED' },
        };
      }
      if (!normalizeConversationId(plan.conversationId)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Plan "${plan.id}" has no bound conversationId for auto-wake.`,
            },
          ],
          structuredContent: { errorCode: 'MISSING_CONVERSATION_ID' },
        };
      }
      const nowMs = typeof nowFn === 'function' ? nowFn() : Date.now();
      // R15 + R16: Perform in-flight & retryable eligibility validation atomically inside
      // store.armPlanAutoWake's plan lock (single source of truth, eliminating TOCTOU races).
      let updated;
      try {
        updated = store.armPlanAutoWake(plan.id, {
          reason: 'manual_retry',
          forceBump: true,
          nowMs,
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
          structuredContent: {
            errorCode: err?.code || 'AUTO_WAKE_RETRY_FAILED',
            planId: plan.id,
          },
        };
      }
      if (!updated) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Plan "${cleanPlanId}" not found.` }],
          structuredContent: { errorCode: 'PLAN_NOT_FOUND' },
        };
      }
      const autoWakeStatus = buildAutoWakeSummary(updated);
      return {
        content: [
          {
            type: 'text',
            text: `Re-armed auto-wake for plan "${plan.id}" (generation=${autoWakeStatus?.generation || 0}).`,
          },
        ],
        structuredContent: {
          planId: plan.id,
          autoWakeStatus,
          autoWakeAvailable: Boolean(autoWakeStatus?.armed && autoWakeStatus?.sidecarAlive),
        },
      };
    },
  );

  return {
    server,
    store,
    runner,
    reclaimer,
    statusService,
    ownerInstanceId: instanceId,
  };
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  const { server, runner, reclaimer } = createCodexSwarmServer({
    dataDir: flags['data-dir'],
    pluginRoot: flags['plugin-root'] || DEFAULT_PLUGIN_ROOT,
  });

  let shuttingDown = false;
  const handleShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    reclaimer.stopScheduler();
    runner.shutdownAll().finally(() => process.exit(0));
  };
  process.on('SIGINT', handleShutdown);
  process.on('SIGTERM', handleShutdown);
  process.stdin.on('end', handleShutdown);
  process.stdin.on('close', handleShutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error('[codex-swarm] fatal:', err);
    process.exit(1);
  });
}
