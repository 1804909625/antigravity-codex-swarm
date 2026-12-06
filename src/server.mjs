import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { CodexSwarmRunner, formatWorkerSummary } from './codex-runner.mjs';
import { CodexDeviceStatusService } from './codex-status.mjs';
import {
  AUTO_EFFORT,
  findCodexModel,
  loadCodexCatalog,
  validateCodexSelection,
} from './models.mjs';
import { CodexResourceReclaimer } from './reclaimer.mjs';
import {
  normalizeAgentModelEfforts,
  normalizeReclaimTtlHours,
  normalizeSlugList,
  resolveAgentAllowedPool,
  resolveWorkerDraft,
  validateWorkerName,
} from './router.mjs';
import { CodexSwarmStore, normalizeConversationId } from './store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..');

export const APP_URI = 'ui://codex-swarm/app.html';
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
  // Trusted host metadata ALWAYS takes precedence over caller-supplied args.conversationId
  const trustedCandidates = [
    meta.conversationId,
    meta['com.google.antigravity/conversationId'],
    meta['antigravity/conversationId'],
    meta.sessionId,
    headers.conversationId,
    headers['com.google.antigravity/conversationId'],
    headers['antigravity/conversationId'],
    headers['x-conversation-id'],
    headers['X-Conversation-Id'],
    headers.sessionId,
    extra?.sessionId,
  ];
  for (const c of trustedCandidates) {
    const clean = normalizeConversationId(c);
    if (clean) return clean;
  }
  return normalizeConversationId(args?.conversationId);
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

function makeDedupedWorkerName(baseName, seen) {
  if (!seen.has(baseName)) return baseName;
  let suffix = 2;
  while (true) {
    const suffixStr = `-${suffix}`;
    const maxPrefixLen = Math.max(1, 24 - suffixStr.length);
    const prefix = baseName.slice(0, maxPrefixLen).replace(/[-_]+$/, '') || 'w';
    const candidate = `${prefix}${suffixStr}`;
    if (!seen.has(candidate)) return candidate;
    suffix++;
  }
}

function uniqueWorkers(workers, catalog, settings, options = {}) {
  const seen = new Set();
  const resolved = [];
  const errors = [];
  const warnings = [];
  const seenWarnings = new Set();
  let fallbackNotice = null;

  for (let i = 0; i < workers.length; i++) {
    const res = resolveWorkerDraft(catalog, workers[i], i, settings, options);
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
  deleteSessionFn,
  disableScheduler = false,
  nowFn,
  ownerInstanceId,
  leaseMs,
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

  const uiHtmlPath =
    process.env.CODEX_SWARM_APP_HTML || path.join(pluginRoot, 'ui', 'app.html');
  const approvalCardHtmlPath =
    process.env.CODEX_SWARM_APPROVAL_HTML ||
    path.join(pluginRoot, 'ui', 'approval-card.html');

  const server = new McpServer({
    name: 'codex-swarm',
    version: '2.5.1',
  });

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
    ownerInstanceId: instanceId,
    ...(leaseMs !== undefined ? { leaseMs } : {}),
  });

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
  if (!disableScheduler) {
    runner.events.on('worker:settled', () => {
      statusService.invalidateAndRefreshBackground();
    });
  }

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
      if (cid && pCid && pCid !== cid) {
        return {
          activePlan: null,
          boundConversationId: cid,
          requestedPlanMissing: true,
        };
      }
      return {
        activePlan: p,
        boundConversationId: pCid || cid || null,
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

  function summarizeRecentPlan(p) {
    const states = store.listWorkerStates(p.id);
    const workers = Array.isArray(p.workers) ? p.workers : [];
    let completedCount = 0;
    let runningCount = 0;
    let failedCount = 0;
    for (const w of workers) {
      const st = states.find((x) => x.workerName === w.name);
      const effStatus = st?.status || (p.status === 'launched' ? 'pending' : p.status);
      if (effStatus === 'completed') completedCount++;
      else if (effStatus === 'running') runningCount++;
      else if (effStatus === 'failed' || effStatus === 'interrupted') failedCount++;
    }
    return {
      id: p.id,
      conversationId: p.conversationId || '',
      swarmTitle: p.swarmTitle || 'Codex Swarm Task',
      goal: p.goal || '',
      cwd: p.cwd || '',
      status: p.status || 'awaiting_approval',
      approvalMode: p.approvalMode || 'confirm',
      workerCount: workers.length,
      completedCount,
      runningCount,
      failedCount,
      createdAt: p.createdAt || null,
      updatedAt: p.updatedAt || null,
    };
  }

  function buildDashboardState({ planId, conversationId } = {}) {
    const settings = store.getSettings();
    const catalog = loadCodexCatalog({
      cachePath: modelsCachePath,
      includeHidden: true,
    });
    const effectiveAgentPool = resolveAgentAllowedPool(catalog, settings);
    const requestCid = normalizeConversationId(conversationId);
    const { activePlan, boundConversationId, requestedPlanMissing } = resolveScopedPlan({
      planId,
      conversationId: requestCid,
    });
    const workerStates = activePlan ? store.listWorkerStates(activePlan.id) : [];
    // Cross-conversation recentPlans are returned ONLY for global view (no bound request conversationId).
    // When scoped to a conversationId (aux_pane), strictly filter to that conversation so no other
    // conversation's goals or working directories leak.
    const recentPlans = (
      requestCid
        ? store
            .listAllPlans()
            .filter((p) => normalizeConversationId(p.conversationId) === requestCid)
            .slice(0, 10)
        : store.listPlans(10)
    ).map(summarizeRecentPlan);
    const reclaimStats = reclaimer.getReclaimStats({
      protectedPlanIds: activePlan ? [activePlan.id] : [],
    });
    const codexStatus = statusService.getCachedOrSnapshot({
      triggerBackgroundRefresh: !disableScheduler,
    });

    return {
      settings,
      catalog,
      effectiveAgentAllowedModels: effectiveAgentPool.slugs,
      activePlan,
      requestedPlanMissing: Boolean(requestedPlanMissing),
      workerStates,
      recentPlans,
      reclaimStats,
      codexStatus,
      boundConversationId,
      pluginRoot,
      dataDir: store.dataDir,
    };
  }

  // Register MCP App HTML resources (aux_pane workbench + inline approval card)
  server.registerResource(
    'codex-swarm-app',
    APP_URI,
    {
      title: 'Codex Swarm Side Pane',
      description:
        'Right-side aux_pane workbench for dual-mode policy switches, single-group local Codex models, and live direct-SDK worker monitoring.',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const html = readUiBundleOrThrow(uiHtmlPath, 'Codex Swarm Side Pane');
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME_TYPE,
            text: html,
          },
        ],
      };
    },
  );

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

  // 1. Entrypoint tool for MCP App (both right-side aux_pane and left-sidebar global view)
  server.registerTool(
    'open_codex_swarm_panel',
    {
      title: 'Codex Swarm',
      description:
        'Open or bind the Codex Swarm panel (right-side aux_pane or left-sidebar global view) for policy settings, local Codex model selection, and live visual swarm monitoring.',
      inputSchema: {
        conversationId: z
          .string()
          .optional()
          .describe('Current main conversation ID for strict per-conversation worker isolation'),
        planId: z.string().optional().describe('Optional planId to bind in the panel'),
        tab: z
          .enum(['models', 'swarm', 'plan', 'workers'])
          .optional()
          .describe('Optional initial tab (models or swarm)'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Codex Swarm' },
            { type: 'global', title: 'Codex Swarm' },
          ],
        },
      },
    },
    async (args = {}, extra) => {
      const settings = store.getSettings();
      const catalog = getCatalog(settings.showHiddenModels);
      const cid = extractConversationId(args, extra);
      const { activePlan, boundConversationId, requestedPlanMissing } = resolveScopedPlan({
        planId: args.planId,
        conversationId: cid,
      });

      const requestedTab = args.tab;
      const tab = requestedTab === 'models' ? 'models' : 'swarm';

      return {
        content: [
          {
            type: 'text',
            text: `Codex Swarm panel bound (tab=${tab}, approval=${settings.defaultApprovalMode}, selection=${settings.modelSelectionMode}, locale=${settings.locale}${boundConversationId ? `, conversation=${boundConversationId}` : ''}${activePlan ? `, activePlan=${activePlan.id} [${activePlan.status}]` : ', activePlan=none'}).`,
          },
        ],
        structuredContent: {
          conversationId: boundConversationId,
          planId: activePlan?.id || null,
          requestedPlanMissing: Boolean(requestedPlanMissing),
          tab,
          explicitTab: requestedTab || null,
          defaultApprovalMode: settings.defaultApprovalMode,
          modelSelectionMode: settings.modelSelectionMode,
          defaultCodexModel: settings.defaultCodexModel,
          defaultCodexEffort: settings.defaultCodexEffort,
          locale: settings.locale,
          visibleCodexModels: catalog.counts?.visible ?? 0,
        },
      };
    },
  );

  // 2. List local Codex models (single unified group sorted newest-to-oldest)
  server.registerTool(
    'codex_list_models',
    {
      title: 'List Local Codex Models',
      description:
        'Read local ~/.codex/models_cache.json and return all available Codex models in a single unified newest-to-oldest list with supported reasoning efforts, service tiers, and current plugin settings.',
      inputSchema: {
        includeHidden: z
          .boolean()
          .optional()
          .describe('Include hidden/special models (visibility="hide")'),
      },
    },
    async (args = {}) => {
      const settings = store.getSettings();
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
      const effectiveAllowed = resolveAgentAllowedPool(
        fullCatalog.ok ? fullCatalog : catalog,
        settings,
      );

      const effectiveAgentModelEfforts = Object.fromEntries(
        effectiveAllowed.slugs.map((slug) => [
          slug,
          settings.agentModelEfforts?.[slug] || AUTO_EFFORT,
        ]),
      );
      const poolSummary = effectiveAllowed.slugs
        .map((slug) => {
          const eff = effectiveAgentModelEfforts[slug];
          return eff && eff !== AUTO_EFFORT ? `${slug} [fixed: ${eff}]` : `${slug} [auto]`;
        })
        .join(', ');

      const lines = [
        `Local Codex models (client=${catalog.clientVersion || 'unknown'}, visible=${catalog.counts.visible}, hidden=${catalog.counts.hidden}):`,
        `Settings: approval=${settings.defaultApprovalMode}, selection=${settings.modelSelectionMode}, codex=${settings.defaultCodexModel} (effort=${settings.defaultCodexEffort}), locale=${settings.locale}`,
        `Agent Allowed Pool (${effectiveAllowed.isCustom ? 'custom whitelist' : 'default: all visible'}): ${poolSummary}`,
      ];
      if (settings.modelSelectionMode === 'agent_auto') {
        lines.push(
          `Active Mode = agent_auto: you MUST ONLY select Codex worker models from [${effectiveAllowed.slugs.join(', ')}]. Models tagged [fixed: <effort>] have server-locked effort; models tagged [auto] let you pick concrete effort by task difficulty.`,
        );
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
          effectiveAgentAllowedModels: effectiveAllowed.slugs,
          effectiveAgentModelEfforts,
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
        'Read persistent Codex Swarm settings (defaultApprovalMode, modelSelectionMode, defaultCodexModel, defaultCodexEffort including "auto", agentAllowedModels, agentModelEfforts, locale, showHiddenModels, roleOverrides).',
      inputSchema: {},
    },
    async () => {
      const settings = store.getSettings();
      return {
        content: [{ type: 'text', text: JSON.stringify(settings, null, 2) }],
        structuredContent: { settings },
      };
    },
  );

  server.registerTool(
    'codex_set_settings',
    {
      title: 'Update Codex Swarm Settings',
      description:
        'Persist Codex Swarm settings including defaultApprovalMode ("confirm"|"auto"), modelSelectionMode ("global_fixed"|"agent_auto"), defaultCodexModel, defaultCodexEffort (concrete effort or "auto"), defaultCodexServiceTier, agentAllowedModels (non-empty Codex slug[] whitelist for agent_auto, or resetAgentAllowedModels: true), agentModelEfforts (per-model effort map in agent_auto: slug -> "auto" or concrete effort), locale ("zh-CN"|"en"), showHiddenModels, or roleOverrides.',
      inputSchema: {
        defaultApprovalMode: z.enum(['confirm', 'auto']).optional(),
        modelSelectionMode: z.enum(['global_fixed', 'agent_auto']).optional(),
        defaultCodexModel: z.string().optional(),
        defaultCodexEffort: z.string().optional(),
        defaultCodexServiceTier: z.string().optional(),
        agentAllowedModels: z.array(z.string()).optional(),
        resetAgentAllowedModels: z.boolean().optional(),
        agentModelEfforts: z.record(z.string(), z.string()).optional(),
        autoReclaimEnabled: z.boolean().optional(),
        reclaimTtlHours: z.union([z.literal(1), z.literal(4), z.literal(24), z.literal(168)]).optional(),
        reclaimSkipDirtyWorktrees: z.boolean().optional(),
        locale: z.enum(['zh-CN', 'en']).optional(),
        showHiddenModels: z.boolean().optional(),
        roleOverrides: z.record(z.string(), z.any()).optional(),
      },
    },
    async (args = {}) => {
      const current = store.getSettings();
      const patch = {};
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
        patch.reclaimTtlHours = normalizeReclaimTtlHours(args.reclaimTtlHours, 4);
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
        const mergedEfforts = { ...(current.agentModelEfforts || {}) };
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
      const effectiveCatalog =
        fullCatalog ||
        loadCodexCatalog({ cachePath: modelsCachePath, includeHidden: true });
      const effectiveAgentAllowedModels = effectiveCatalog.ok
        ? resolveAgentAllowedPool(effectiveCatalog, updated).slugs
        : updated.agentAllowedModels;
      return {
        content: [
          {
            type: 'text',
            text: `Settings updated: approval=${updated.defaultApprovalMode}, selection=${updated.modelSelectionMode}, codex=${updated.defaultCodexModel} (${updated.defaultCodexEffort}), agentPool=${updated.agentAllowedModels.length ? updated.agentAllowedModels.join(',') : 'all-visible'}, locale=${updated.locale}.`,
          },
        ],
        structuredContent: {
          settings: updated,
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
    workspace: z.enum(['inherit', 'share', 'branch']).optional(),
    sandbox: z.enum(['read-only', 'workspace-write']).optional(),
    ownedPaths: z.array(z.string()).optional(),
    task: z.string().describe('Detailed self-contained task brief for this worker'),
    rationale: z.string().optional(),
  });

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
          .describe('Current main conversation ID for strict per-conversation isolation'),
        swarmTitle: z.string().describe('Short swarm title'),
        goal: z.string().describe('Overall task goal'),
        cwd: z.string().optional().describe('Workspace root path'),
        approvalMode: z
          .enum(['confirm', 'auto'])
          .optional()
          .describe('Override global defaultApprovalMode for this plan'),
        workers: z.array(workerInputSchema).min(1),
      },
      _meta: {
        ui: { resourceUri: APPROVAL_CARD_URI },
      },
    },
    async (args, extra) => {
      const settings = store.getSettings();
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

      const approvalMode = args.approvalMode || settings.defaultApprovalMode || 'confirm';
      const cid = extractConversationId(args, extra);

      const resolved = uniqueWorkers(args.workers, catalog, settings, {
        respectManualOverride: false,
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

      const plan = store.createPlan({
        conversationId: cid,
        swarmTitle: args.swarmTitle,
        goal: args.goal,
        cwd: args.cwd || '',
        approvalMode,
        modelSelectionMode: settings.modelSelectionMode,
        workers: resolved.workers,
      });

      const md = formatPlanMarkdownTable(plan);
      const warningsNote =
        resolved.warnings && resolved.warnings.length > 0
          ? `\n\n> **Warning**: ${resolved.warnings.join(' ')}`
          : '';
      const nextStepNote =
        plan.status === 'awaiting_approval'
          ? '\n\nSTOP HERE AND END YOUR TURN NOW. Do NOT call `ask_question`, `codex_plan_approve`, `codex_swarm_run`, or any other tool. Wait for the user to click Approve or Reject directly on the inline roster card.'
          : '\n\nAuto-approved: proceed immediately to `codex_swarm_run{planId}` + `open_codex_swarm_panel{conversationId, planId, tab: "swarm"}`.';

      return {
        content: [{ type: 'text', text: md + warningsNote + nextStepNote }],
        structuredContent: {
          plan,
          conversationId: plan.conversationId || null,
          ...(resolved.warnings && resolved.warnings.length > 0
            ? {
                warnings: resolved.warnings,
                fallbackNotice: resolved.fallbackNotice,
              }
            : {}),
        },
      };
    },
  );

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
        workers: z.array(workerInputSchema).min(1),
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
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

      const settings = store.getSettings();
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
    },
  );

  // 6. Approve or cancel a plan (idempotent + optional launch: true one-step start)
  server.registerTool(
    'codex_plan_approve',
    {
      title: 'Approve or Cancel Codex Swarm Plan',
      description:
        'Idempotently approve, reject/cancel, or return for revision ("revise") a Codex Swarm plan. Omit `workers` to preserve live card edits. Set `launch: true` with decision="approve" to approve and immediately start all Codex workers in one step.',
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
            'When true and decision="approve", immediately launch all workers via @openai/codex-sdk in the background and return in <1s.',
          ),
        workers: z.array(workerInputSchema).min(1).optional(),
      },
    },
    async (args, extra) => {
      const cid = extractConversationId(args, extra);
      const { activePlan: existing } = resolveScopedPlan({
        planId: args.planId,
        conversationId: cid,
      });
      if (!existing) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
        };
      }

      // B3: ONLY apply/save args.workers while plan is still awaiting_approval
      if (args.workers && existing.status === 'awaiting_approval') {
        const settings = store.getSettings();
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
        const resolved = uniqueWorkers(args.workers, catalog, settings, {
          respectManualOverride: true,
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
        existing.workers = resolved.workers;
        store.savePlan(existing);
      }

      let updated;
      try {
        updated = store.approvePlan(args.planId, {
          decision: args.decision,
          actor: args.actor || 'user',
          note: args.note || '',
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }

      if (args.decision === 'approve' && args.launch === true) {
        let launched;
        try {
          launched = runner.startPlan(updated.id);
        } catch (err) {
          return {
            isError: true,
            content: [{ type: 'text', text: err.message }],
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: formatWorkersSummaryText(
                `Approved & launched ${launched.workers.length} Codex worker(s) for plan \`${launched.plan.id}\` ("${launched.plan.swarmTitle}"). Call \`codex_swarm_wait{planId: "${launched.plan.id}"}\` to collect results.`,
                launched.workers,
              ),
            },
          ],
          structuredContent: launched,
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
        'Validate that a plan is approved, allocate isolated git worktrees for share/branch workers, and immediately launch all Codex workers concurrently via @openai/codex-sdk in the background (returns in <1s; follow up with codex_swarm_wait).',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().describe('Approved plan ID from codex_plan_create'),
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
        launched = runner.startPlan(args.planId);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: formatWorkersSummaryText(
              `Launched ${launched.workers.length} direct Codex worker(s) for plan \`${launched.plan.id}\` ("${launched.plan.swarmTitle}"). Call \`codex_swarm_wait{planId: "${launched.plan.id}"}\` to wait for completion.`,
              launched.workers,
            ),
          },
        ],
        structuredContent: launched,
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
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }

      const header = result.settled
        ? `Plan \`${result.planId}\` settled (all workers finished).`
        : result.timedOut
          ? `Wait timed out after ${Math.min(45, Math.max(1, Number(args.timeoutSec) || 45))}s; still running: ${result.activeWorkers.join(', ')}. Call \`codex_swarm_wait\` again to continue waiting.`
          : `Worker \`${result.triggeredBy}\` settled (${result.triggeredStatus}); still running: ${result.activeWorkers.join(', ')}.`;

      return {
        content: [
          {
            type: 'text',
            text: formatWorkersSummaryText(header, result.workers),
          },
        ],
        structuredContent: result,
      };
    },
  );

  // 9. Send follow-up turn to a Codex worker by resuming its persisted threadId
  server.registerTool(
    'codex_worker_send',
    {
      title: 'Send Follow-Up to Codex Worker',
      description:
        'Resume an existing Codex worker thread via official codex.resumeThread(threadId) to send follow-up instructions or review feedback. Starts in background and returns immediately; use codex_swarm_wait to collect results.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().describe('Plan ID'),
        workerName: z.string().describe('Target worker name'),
        message: z.string().min(1).describe('Follow-up prompt or review feedback'),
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
      let workerSummary;
      try {
        workerSummary = runner.sendWorkerMessage(
          args.planId,
          args.workerName,
          args.message,
        );
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: `Resumed Codex worker \`${workerSummary.workerName}\` (threadId=${workerSummary.threadId}). Call \`codex_swarm_wait{planId: "${args.planId}"}\` to await completion.`,
          },
        ],
        structuredContent: { planId: args.planId, worker: workerSummary },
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
      let res;
      try {
        res = await runner.stopWorkers(args.planId, {
          workerName: args.workerName || null,
          cleanupWorktree: Boolean(args.cleanupWorktree),
          forceDirtyWorktrees: Boolean(args.forceDirtyWorktrees),
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }

      const lines = res.stopped.map(
        (s) =>
          `- \`${s.workerName}\`: status=${s.status} (wasRunning=${s.wasRunning}${s.cleanup ? `, worktreeRemoved=${s.cleanup.worktreeRemoved}, branchDeleted=${s.cleanup.branchDeleted}${s.cleanup.skippedDirty ? ', skippedDirty=true' : ''}` : ''})`,
      );
      return {
        content: [
          {
            type: 'text',
            text: `Stopped ${res.stopped.length} worker(s) in plan \`${res.planId}\`:\n${lines.join('\n')}`,
          },
        ],
        structuredContent: res,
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
      const { activePlan: plan, requestedPlanMissing } = resolveScopedPlan({
        planId: args.planId,
        conversationId: cid,
      });
      if (!plan) {
        return {
          content: [
            {
              type: 'text',
              text: requestedPlanMissing
                ? `Codex Swarm plan "${args.planId}" not found for this conversation.`
                : 'No Codex Swarm plan found for this conversation.',
            },
          ],
          structuredContent: {
            plan: null,
            workers: [],
            requestedPlanMissing: Boolean(requestedPlanMissing),
          },
        };
      }
      const states = store.listWorkerStates(plan.id);
      const filtered = (args.workerName
        ? states.filter((s) => s.workerName === args.workerName)
        : states
      ).map(formatWorkerSummary);

      return {
        content: [
          {
            type: 'text',
            text: formatWorkersSummaryText(
              `Plan \`${plan.id}\` (${plan.swarmTitle}) — status=${plan.status}`,
              filtered,
            ),
          },
        ],
        structuredContent: { plan, workers: filtered, requestedPlanMissing: false },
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
        planId: z
          .string()
          .optional()
          .describe('Optional specific planId to reclaim'),
        planIds: z
          .array(z.string())
          .optional()
          .describe('Optional list of specific planIds to scope reclamation'),
        protectPlanId: z
          .string()
          .optional()
          .describe('Optional currently viewed planId to keep in history while reclaiming its sessions/worktrees'),
      },
    },
    async (args = {}) => {
      const protectedPlanIds = args.protectPlanId ? [args.protectPlanId] : [];
      const planIds = Array.isArray(args.planIds)
        ? args.planIds.map((id) => String(id || '').trim()).filter(Boolean)
        : null;
      const result = await reclaimer.reclaim({
        mode: 'manual',
        forceAllFinished: Boolean(args.forceAllFinished),
        forceDirtyWorktrees: Boolean(args.forceDirtyWorktrees),
        dirtyWorktreesOnly: Boolean(args.dirtyWorktreesOnly),
        planId: args.planId || null,
        planIds,
        protectPlanId: args.protectPlanId || null,
        protectedPlanIds,
      });
      const reclaimStats = reclaimer.getReclaimStats({ protectedPlanIds });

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

  // 12. App-only state loader for MCP App UI (strict per-conversation isolation)
  server.registerTool(
    'app_get_dashboard_state',
    {
      title: 'Load Dashboard State',
      description:
        'Internal app-only tool returning single-group models, settings, and strictly scoped activePlan/workerStates (never leaks other conversations).',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args = {}, extra) => {
      const cid = extractConversationId(args, extra);
      const state = buildDashboardState({
        planId: args.planId,
        conversationId: cid,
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
        'Ultra-fast app-only status check reading a single plan JSON file to return { id, status, approvalMode, approvedBy, updatedAt } without scanning model caches or history.',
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
      if (!plan) {
        return {
          content: [{ type: 'text', text: 'Plan not found.' }],
          structuredContent: {
            id: args.planId,
            status: null,
            approvalMode: null,
            approvedBy: null,
            updatedAt: null,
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
  process.stdin.on('end', () => {
    reclaimer.stopScheduler();
    runner.shutdownAll().catch(() => {});
  });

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
