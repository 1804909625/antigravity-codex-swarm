import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  AUTO_EFFORT,
  findCodexModel,
  loadCodexCatalog,
  pickNearestEffort,
  validateCodexSelection,
} from './models.mjs';
import {
  DEFAULT_SETTINGS,
  normalizeAgentModelEfforts,
  normalizeShellEffort,
  normalizeSlugList,
  parseNativeModelCatalog,
  parseNativeModelEntry,
  pickEffortForRole,
  resolveAgentAllowedPool,
  resolveNativeShellModel,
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
  const meta = extra?._meta || extra?.requestInfo?.headers || {};
  const candidates = [
    args?.conversationId,
    meta?.conversationId,
    meta?.['com.google.antigravity/conversationId'],
    meta?.['antigravity/conversationId'],
    meta?.sessionId,
    extra?.sessionId,
  ];
  for (const c of candidates) {
    const clean = normalizeConversationId(c);
    if (clean) return clean;
  }
  return '';
}

export function formatPlanMarkdownTable(plan) {
  const rows = (plan.workers || []).map((w, idx) => {
    const engineLabel = w.provider === 'codex' ? 'Codex' : 'Native';
    const modelLabel =
      w.provider === 'codex'
        ? `${w.modelDisplayName || w.model} (\`${w.model}\`)`
        : w.model || '(coordinator default)';
    const effortLabel =
      w.provider === 'codex' ? w.reasoningEffort || 'high' : '-';
    const tierLabel =
      w.provider === 'codex' && w.serviceTier && w.serviceTier !== 'default'
        ? w.serviceTier
        : 'default';
    const scope =
      w.ownedPaths?.length > 0
        ? `${w.role} (${w.ownedPaths.join(', ')})`
        : w.role || 'coder';
    return `| ${idx + 1} | \`${w.name}\` | ${scope} | \`${w.workspace}\` | ${engineLabel} | ${modelLabel} | \`${effortLabel}\` | ${tierLabel} |`;
  });

  return [
    `### Codex Swarm Plan: ${plan.swarmTitle}`,
    `- **Plan ID**: \`${plan.id}\`${plan.conversationId ? ` | **Conversation**: \`${plan.conversationId}\`` : ''}`,
    `- **Approval**: \`${plan.approvalMode}\` | **Selection**: \`${plan.modelSelectionMode || 'global_fixed'}\` | **Status**: \`${plan.status}\``,
    '',
    '| # | Name | Role / Scope | Workspace | Engine | Model | Effort | Tier |',
    '| :-: | :--- | :--- | :-: | :-: | :--- | :-: | :-: |',
    ...rows,
  ].join('\n');
}

export function buildCodexProxyBrief({
  plan,
  worker,
  pluginRoot,
  dataDir,
}) {
  const cliScript = path.join(pluginRoot, 'bin', 'codex-worker.mjs');
  const escapedCli = cliScript.replace(/"/g, '\\"');
  const escapedDataDir = dataDir.replace(/"/g, '\\"');
  const label = `[Codex: ${worker.modelDisplayName || worker.model} / effort=${worker.reasoningEffort}${worker.serviceTier && worker.serviceTier !== 'default' ? ` / tier=${worker.serviceTier}` : ''}]`;

  return [
    `You are a Codex Proxy Worker inside this Swarm (${label}).`,
    `Your role is ONLY to act as a lightweight board relay shell — DO NOT write code or do heavy reasoning yourself. Delegate all technical work to the local Codex CLI via the bridge command below.`,
    '',
    `## Ownership & Scope`,
    `- Worker name: \`${worker.name}\` (role: \`${worker.role}\`, workspace: \`${worker.workspace}\`, sandbox: \`${worker.sandbox}\`)`,
    worker.ownedPaths?.length
      ? `- Owned paths: ${worker.ownedPaths.join(', ')}`
      : `- Scope: follow the materialized task brief strictly and do not edit files owned by other workers.`,
    '',
    `## Step 1: Run Initial Turn via Local Codex`,
    `Run this exact command in your current working directory (do not modify the plan/worker IDs):`,
    '```powershell',
    `node "${escapedCli}" --data-dir "${escapedDataDir}" --plan "${plan.id}" --worker "${worker.name}"`,
    '```',
    '',
    `## Step 2: Report Back to the Swarm Board`,
    `- After the command exits, post the concise result to the appropriate recipient on the board using \`post_message\`, starting with \`[done] ${label}\` (or \`[blocked] ${label}\` if it failed).`,
    `- Include the changed files list, verification results, and key summary from the Codex output.`,
    '',
    `## Step 3: Follow-up Turns (When Mentioned Again on the Board)`,
    `Whenever another member mentions \`@${worker.name}\` with review feedback or follow-up instructions:`,
    `1. Write their follow-up instructions to a temporary file (e.g., \`.codex_reply.md\` inside your workspace, and remove it afterwards) or pass \`--reply "..."\`.`,
    `2. Resume the SAME Codex thread so full context is preserved:`,
    '```powershell',
    `node "${escapedCli}" --data-dir "${escapedDataDir}" --plan "${plan.id}" --worker "${worker.name}" --reply-file ".codex_reply.md"`,
    '```',
    `3. If asked to change Codex model or reasoning effort mid-task, add \`--model <slug> --effort <level>\`.`,
    `4. Post the updated summary back to the board with \`${label}\`.`,
  ].join('\n');
}

function uniqueWorkers(workers, catalog, settings, options = {}) {
  const seen = new Set();
  const resolved = [];
  const errors = [];

  for (let i = 0; i < workers.length; i++) {
    const res = resolveWorkerDraft(catalog, workers[i], i, settings, options);
    if (!res.ok) {
      errors.push(...res.errors.map((e) => `Worker #${i + 1}: ${e}`));
      continue;
    }
    let name = res.worker.name;
    if (seen.has(name)) {
      let suffix = 2;
      while (seen.has(`${name.slice(0, 21)}-${suffix}`)) suffix++;
      name = `${name.slice(0, 21)}-${suffix}`;
      res.worker.name = name;
    }
    const nameCheck = validateWorkerName(name);
    if (!nameCheck.ok) {
      errors.push(nameCheck.error);
      continue;
    }
    seen.add(name);
    resolved.push(res.worker);
  }

  return { ok: errors.length === 0, workers: resolved, errors };
}

export function createCodexSwarmServer({
  dataDir,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  modelsCachePath,
} = {}) {
  const store = new CodexSwarmStore(dataDir);
  const uiHtmlPath =
    process.env.CODEX_SWARM_APP_HTML || path.join(pluginRoot, 'ui', 'app.html');
  const approvalCardHtmlPath =
    process.env.CODEX_SWARM_APPROVAL_HTML ||
    path.join(pluginRoot, 'ui', 'approval-card.html');

  const server = new McpServer({
    name: 'codex-swarm',
    version: '1.6.0',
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

  /**
   * STRICT conversation isolation:
   * - If planId is provided -> load that specific plan
   * - Else if conversationId is provided -> load ONLY that conversation's latest plan
   * - Else -> return activePlan: null (NEVER fall back to another conversation's plan!)
   */
  function resolveScopedPlan({ planId, conversationId } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (planId) {
      const p = store.getPlan(planId);
      if (p) {
        return {
          activePlan: p,
          boundConversationId: normalizeConversationId(p.conversationId) || cid || null,
        };
      }
    }
    if (cid) {
      const p = store.getLatestPlanForConversation(cid);
      return {
        activePlan: p,
        boundConversationId: cid,
      };
    }
    return {
      activePlan: null,
      boundConversationId: null,
    };
  }

  function buildDashboardState({ planId, conversationId } = {}) {
    const settings = store.getSettings();
    const catalog = loadCodexCatalog({
      cachePath: modelsCachePath,
      includeHidden: true,
    });
    const nativeCatalog = parseNativeModelCatalog(settings.nativeModelsSnapshot);
    const effectiveAgentPool = resolveAgentAllowedPool(catalog, settings);
    const { activePlan, boundConversationId } = resolveScopedPlan({
      planId,
      conversationId,
    });
    const workerStates = activePlan ? store.listWorkerStates(activePlan.id) : [];

    return {
      settings,
      catalog,
      nativeCatalog,
      effectiveAgentAllowedModels: effectiveAgentPool.slugs,
      activePlan,
      workerStates,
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
        'Right-side aux_pane workbench for dual-mode policy switches, single-group local Codex models, native relay shell config, and conversation-isolated worker monitor.',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const html = fs.existsSync(uiHtmlPath)
        ? fs.readFileSync(uiHtmlPath, 'utf8')
        : `<!doctype html><html><body><h3>Codex Swarm UI not built</h3><p>Missing ${uiHtmlPath}. Run <code>npm run build:ui</code>.</p></body></html>`;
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
      const html = fs.existsSync(approvalCardHtmlPath)
        ? fs.readFileSync(approvalCardHtmlPath, 'utf8')
        : `<!doctype html><html><body><h3>Approval Card UI not built</h3><p>Missing ${approvalCardHtmlPath}. Run <code>npm run build:ui</code>.</p></body></html>`;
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

  // 1. Entrypoint tool for MCP App (aux_pane ONLY)
  server.registerTool(
    'open_codex_swarm_panel',
    {
      title: 'Codex Swarm',
      description:
        'Open or bind the Codex Swarm right-side aux_pane panel (Overview -> Plugins -> Codex Swarm) to the current conversation for policy settings, local Codex model selection, and live worker monitoring.',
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
          entrypoints: [{ type: 'aux_pane', title: 'Codex Swarm' }],
        },
      },
    },
    async (args = {}, extra) => {
      const settings = store.getSettings();
      const catalog = getCatalog(settings.showHiddenModels);
      const cid = extractConversationId(args, extra);
      const { activePlan, boundConversationId } = resolveScopedPlan({
        planId: args.planId,
        conversationId: cid,
      });

      const requestedTab = args.tab;
      const tab =
        requestedTab === 'models'
          ? 'models'
          : requestedTab === 'swarm' || requestedTab === 'workers' || requestedTab === 'plan'
            ? 'swarm'
            : activePlan
              ? 'swarm'
              : 'models';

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
          tab,
          defaultApprovalMode: settings.defaultApprovalMode,
          modelSelectionMode: settings.modelSelectionMode,
          defaultCodexModel: settings.defaultCodexModel,
          defaultCodexEffort: settings.defaultCodexEffort,
          defaultShellModel: settings.defaultShellModel,
          defaultShellEffort: settings.defaultShellEffort,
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
        `Settings: approval=${settings.defaultApprovalMode}, selection=${settings.modelSelectionMode}, codex=${settings.defaultCodexModel} (effort=${settings.defaultCodexEffort}), nativeShell=${settings.defaultShellModel} (${settings.defaultShellEffort}), locale=${settings.locale}`,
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

      // If user explicitly whitelisted any hidden models while includeHidden is false, surface their details too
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
        'Read persistent Codex Swarm settings (defaultApprovalMode, modelSelectionMode, defaultCodexModel, defaultCodexEffort including "auto", agentAllowedModels, agentModelEfforts, defaultShellModel, defaultShellEffort, locale, showHiddenModels, roleOverrides).',
      inputSchema: {},
    },
    async () => {
      const settings = store.getSettings();
      const nativeCatalog = parseNativeModelCatalog(settings.nativeModelsSnapshot);
      return {
        content: [{ type: 'text', text: JSON.stringify(settings, null, 2) }],
        structuredContent: { settings, nativeCatalog },
      };
    },
  );

  server.registerTool(
    'codex_set_settings',
    {
      title: 'Update Codex Swarm Settings',
      description:
        'Persist Codex Swarm settings including defaultApprovalMode ("confirm"|"auto"), modelSelectionMode ("global_fixed"|"agent_auto"), defaultCodexModel, defaultCodexEffort (concrete effort or "auto"), defaultCodexServiceTier, agentAllowedModels (non-empty Codex slug[] whitelist for agent_auto, or resetAgentAllowedModels: true), agentModelEfforts (per-model effort map in agent_auto: slug -> "auto" or concrete effort), defaultShellModel, defaultShellEffort ("low"|"medium"|"high"|"extra"|"default"), locale ("zh-CN"|"en"), showHiddenModels, or roleOverrides.',
      inputSchema: {
        defaultApprovalMode: z.enum(['confirm', 'auto']).optional(),
        modelSelectionMode: z.enum(['global_fixed', 'agent_auto']).optional(),
        defaultCodexModel: z.string().optional(),
        defaultCodexEffort: z.string().optional(),
        defaultCodexServiceTier: z.string().optional(),
        agentAllowedModels: z.array(z.string()).optional(),
        resetAgentAllowedModels: z.boolean().optional(),
        agentModelEfforts: z.record(z.string(), z.string()).optional(),
        defaultShellModel: z.string().optional(),
        defaultShellEffort: z.enum(['low', 'medium', 'high', 'extra', 'default']).optional(),
        locale: z.enum(['zh-CN', 'en']).optional(),
        showHiddenModels: z.boolean().optional(),
        roleOverrides: z.record(z.string(), z.any()).optional(),
        nativeModelsSnapshot: z.array(z.string()).optional(),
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
      if (args.defaultShellModel !== undefined) {
        patch.defaultShellModel =
          String(args.defaultShellModel).trim() || DEFAULT_SETTINGS.defaultShellModel;
      }
      if (args.defaultShellEffort !== undefined) {
        patch.defaultShellEffort = normalizeShellEffort(
          args.defaultShellEffort,
          DEFAULT_SETTINGS.defaultShellEffort,
        );
      }
      if (args.showHiddenModels !== undefined) {
        patch.showHiddenModels = Boolean(args.showHiddenModels);
      }
      if (args.roleOverrides !== undefined) {
        patch.roleOverrides = args.roleOverrides;
      }
      if (args.nativeModelsSnapshot !== undefined) {
        patch.nativeModelsSnapshot = args.nativeModelsSnapshot;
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
      const nativeCatalog = parseNativeModelCatalog(updated.nativeModelsSnapshot);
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
            text: `Settings updated: approval=${updated.defaultApprovalMode}, selection=${updated.modelSelectionMode}, codex=${updated.defaultCodexModel} (${updated.defaultCodexEffort}), agentPool=${updated.agentAllowedModels.length ? updated.agentAllowedModels.join(',') : 'all-visible'}, shell=${updated.defaultShellModel} (${updated.defaultShellEffort}), locale=${updated.locale}.`,
          },
        ],
        structuredContent: {
          settings: updated,
          nativeCatalog,
          effectiveAgentAllowedModels,
        },
      };
    },
  );

  // 4. Create plan (enforces global_fixed hard lock + binds to conversationId + renders inline approval card)
  const workerInputSchema = z.object({
    name: z.string().describe('Short lowercase worker name (e.g. auth-coder, verifier)'),
    role: z
      .string()
      .optional()
      .describe('Role: architect | coder | refactor | debugger | tester | verifier | researcher'),
    complexity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    provider: z.enum(['codex', 'native']).optional().describe('Defaults to codex'),
    model: z.string().optional().describe('Codex slug (e.g. gpt-6.2-sol) or native model name'),
    reasoningEffort: z.string().optional().describe('Concrete Codex reasoning effort (low/medium/high/xhigh/max/ultra)'),
    serviceTier: z.string().optional().describe('Optional Codex service tier (default/priority/ultrafast)'),
    shellModel: z.string().optional().describe('Optional Antigravity native shell model for Codex workers'),
    shellEffort: z.enum(['low', 'medium', 'high', 'extra', 'default']).optional().describe('Optional Antigravity native shell effort for Codex workers'),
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
        'Create a conversation-scoped subagent roster plan and render the inline approval card. Respects modelSelectionMode ("global_fixed" hard-locks Codex model/effort; "agent_auto" allows per-worker selection). Always pass conversationId from <user_information>.',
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
        nativeModels: z
          .array(z.string())
          .optional()
          .describe('Optional list of Antigravity native models from swarm(action="models", all=true)'),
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
        nativeModels: args.nativeModels || settings.nativeModelsSnapshot || [],
      });

      const md = formatPlanMarkdownTable(plan);
      const nextStepNote =
        plan.status === 'awaiting_approval'
          ? '\n\nNext: call native `ask_question` in this same turn to wait indefinitely for user approval or cancellation.'
          : '\n\nAuto-approved: proceed immediately to `codex_prepare_swarm_briefs`, `open_codex_swarm_panel`, and native `swarm`.';

      return {
        content: [{ type: 'text', text: md + nextStepNote }],
        structuredContent: { plan, conversationId: plan.conversationId || null },
      };
    },
  );

  // 5. Update an existing plan (ALWAYS respects user manual overrides from approval card!)
  server.registerTool(
    'codex_plan_update',
    {
      title: 'Update Codex Swarm Plan',
      description:
        'Update workers (name, provider, model, reasoningEffort, serviceTier, workspace, task) on an existing plan. Always honors explicit user edits even when global_fixed mode is active.',
      inputSchema: {
        planId: z.string(),
        swarmTitle: z.string().optional(),
        approvalMode: z.enum(['confirm', 'auto']).optional(),
        workers: z.array(workerInputSchema).min(1),
      },
    },
    async (args) => {
      const plan = store.getPlan(args.planId);
      if (!plan) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
        };
      }
      if (plan.status === 'launched' || plan.status === 'cancelled') {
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

  function materializeApprovedPlanBriefs(planId) {
    const plan = store.assertPlanApproved(planId);
    const settings = store.getSettings();
    const catalog = loadCodexCatalog({
      cachePath: modelsCachePath,
      includeHidden: true,
    });
    const swarmAddPayloads = [];
    let workersNormalized = false;

    for (const w of plan.workers || []) {
      if (w.provider === 'native') {
        const payload = {
          action: 'add',
          name: w.name,
          workspace: w.workspace || 'inherit',
          brief: w.task,
        };
        if (w.model && w.model !== '(coordinator default)') {
          payload.model = w.model;
        }
        swarmAddPayloads.push({
          workerName: w.name,
          provider: 'native',
          actualModel: w.model,
          reasoningEffort: '',
          swarmAdd: payload,
        });
        continue;
      }

      // Belt-and-suspenders guard: never emit "auto" to codex exec
      if (!w.reasoningEffort || w.reasoningEffort === AUTO_EFFORT) {
        const entry = findCodexModel(catalog, w.model);
        w.reasoningEffort = entry
          ? pickEffortForRole(entry, { role: w.role, complexity: w.complexity })
          : 'high';
        workersNormalized = true;
      } else if (catalog.ok) {
        const entry = findCodexModel(catalog, w.model);
        if (
          entry &&
          entry.supportedEfforts.length &&
          !entry.supportedEfforts.includes(w.reasoningEffort)
        ) {
          w.reasoningEffort = pickNearestEffort(entry, w.reasoningEffort);
          workersNormalized = true;
        }
      }

      const taskMarkdown = [
        `# Task for Worker: ${w.name}`,
        `- Swarm: ${plan.swarmTitle}`,
        `- Goal: ${plan.goal}`,
        `- Role: ${w.role}`,
        w.ownedPaths?.length ? `- Owned paths: ${w.ownedPaths.join(', ')}` : '',
        '',
        `## Instructions`,
        w.task,
        '',
        `## Output Format`,
        `Summarize the concrete changes made, files touched, verification commands/results, and any follow-up risks concisely.`,
      ]
        .filter(Boolean)
        .join('\n');

      const taskFile = store.writeWorkerTaskFile(plan.id, w.name, taskMarkdown);
      store.upsertWorkerState(plan.id, w.name, {
        status: 'pending',
        model: w.model,
        modelDisplayName: w.modelDisplayName || w.model,
        reasoningEffort: w.reasoningEffort,
        serviceTier: w.serviceTier || 'default',
        sandbox: w.sandbox || 'workspace-write',
        taskFile,
      });

      const proxyBrief = buildCodexProxyBrief({
        plan,
        worker: w,
        pluginRoot,
        dataDir: store.dataDir,
      });

      const liveNativeModels =
        Array.isArray(plan.nativeModels) && plan.nativeModels.length > 0
          ? plan.nativeModels
          : Array.isArray(settings.nativeModelsSnapshot)
            ? settings.nativeModelsSnapshot
            : [];

      const preferredShellModel =
        w.shellModel || settings.defaultShellModel || DEFAULT_SETTINGS.defaultShellModel;
      const explicitWorkerEmbeddedEffort =
        w.shellModel && !w.shellEffort
          ? parseNativeModelEntry(w.shellModel)?.effort
          : null;
      const preferredShellEffort =
        w.shellEffort ||
        (explicitWorkerEmbeddedEffort
          ? undefined
          : settings.defaultShellEffort || DEFAULT_SETTINGS.defaultShellEffort);
      const resolvedShellModel = resolveNativeShellModel(
        preferredShellModel,
        preferredShellEffort,
        liveNativeModels,
      );

      const swarmAdd = {
        action: 'add',
        name: w.name,
        workspace: w.workspace || 'share',
        brief: proxyBrief,
      };
      if (resolvedShellModel) {
        swarmAdd.model = resolvedShellModel;
      }

      swarmAddPayloads.push({
        workerName: w.name,
        provider: 'codex',
        actualModel: w.model,
        actualModelDisplayName: w.modelDisplayName || w.model,
        reasoningEffort: w.reasoningEffort,
        serviceTier: w.serviceTier || 'default',
        shellModel: resolvedShellModel,
        shellModelRequested: preferredShellModel,
        shellEffortRequested: preferredShellEffort,
        taskFile,
        swarmAdd,
      });
    }

    if (workersNormalized) {
      store.savePlan(plan);
    }
    const launchedPlan = store.markPlanLaunched(plan.id);
    return {
      plan: launchedPlan,
      swarmTitlePayload: { action: 'title', title: launchedPlan.swarmTitle },
      workers: swarmAddPayloads,
    };
  }

  // 6. Approve or cancel a plan (idempotent + optional prepare: true one-step materialize)
  server.registerTool(
    'codex_plan_approve',
    {
      title: 'Approve or Cancel Codex Swarm Plan',
      description:
        'Idempotently approve (or cancel) a Codex Swarm plan. Safe to call even if already approved/launched by the ask_question hook. Omit `workers` to preserve live card edits. Set `prepare: true` with decision="approve" to approve and return materialized swarmTitlePayload + workers payloads in one step.',
      inputSchema: {
        planId: z.string(),
        decision: z.enum(['approve', 'cancel']).default('approve'),
        actor: z.enum(['user', 'panel', 'hook']).optional(),
        note: z.string().optional(),
        prepare: z
          .boolean()
          .optional()
          .describe(
            'When true and decision="approve", also materialize worker task files and return swarmTitlePayload + workers payloads identical to codex_prepare_swarm_briefs.',
          ),
        workers: z.array(workerInputSchema).min(1).optional(),
      },
    },
    async (args) => {
      const existing = store.getPlan(args.planId);
      if (!existing) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Plan "${args.planId}" not found.` }],
        };
      }

      if (args.workers && existing.status !== 'launched') {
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

      const updated = store.approvePlan(args.planId, {
        decision: args.decision,
        actor: args.actor || 'user',
        note: args.note || '',
      });

      if (args.decision === 'approve' && args.prepare === true) {
        let prepared;
        try {
          prepared = materializeApprovedPlanBriefs(updated.id);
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
              text: `Approved & prepared ${prepared.workers.length} worker payload(s) for plan \`${prepared.plan.id}\` ("${prepared.plan.swarmTitle}"). Call native \`swarm(action="title")\` and \`swarm(action="add")\`:\n\n\`\`\`json\n${JSON.stringify(prepared.workers, null, 2)}\n\`\`\``,
            },
          ],
          structuredContent: prepared,
        };
      }

      return {
        content: [
          {
            type: 'text',
            text:
              updated.status === 'approved' || updated.status === 'launched'
                ? `Plan \`${updated.id}\` is ${updated.status}. Proceed directly to \`codex_prepare_swarm_briefs\`.`
                : `Plan \`${updated.id}\` cancelled.`,
          },
        ],
        structuredContent: { plan: updated },
      };
    },
  );

  // 7. Hard approval gate + materialize worker task files & native swarm(action:"add") payloads
  server.registerTool(
    'codex_prepare_swarm_briefs',
    {
      title: 'Prepare Approved Swarm Worker Briefs',
      description:
        'Enforces the approval gate (blocks unapproved plans), guarantees concrete Codex reasoning efforts (never "auto"), writes per-worker task files, and returns exact native swarm(action="add") payloads.',
      inputSchema: {
        planId: z.string(),
      },
    },
    async (args) => {
      let prepared;
      try {
        prepared = materializeApprovedPlanBriefs(args.planId);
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
            text: `Prepared ${prepared.workers.length} approved worker payload(s) for plan \`${prepared.plan.id}\` ("${prepared.plan.swarmTitle}"). Call native \`swarm(action="title")\` and \`swarm(action="add")\`:\n\n\`\`\`json\n${JSON.stringify(prepared.workers, null, 2)}\n\`\`\``,
          },
        ],
        structuredContent: prepared,
      };
    },
  );

  // 8. Query live Codex worker status (strictly scoped by conversationId / planId)
  server.registerTool(
    'codex_worker_status',
    {
      title: 'Get Codex Worker Status',
      description:
        'Check real-time execution status, persisted thread_id, actual Codex model/effort, changed files, and last summary for workers in the current conversation or specific plan.',
      inputSchema: {
        conversationId: z.string().optional(),
        planId: z.string().optional(),
        workerName: z.string().optional(),
      },
    },
    async (args = {}, extra) => {
      const cid = extractConversationId(args, extra);
      const { activePlan: plan } = resolveScopedPlan({
        planId: args.planId,
        conversationId: cid,
      });
      if (!plan) {
        return {
          content: [{ type: 'text', text: 'No Codex Swarm plan found for this conversation.' }],
          structuredContent: { plan: null, workers: [] },
        };
      }
      const states = store.listWorkerStates(plan.id);
      const filtered = args.workerName
        ? states.filter((s) => s.workerName === args.workerName)
        : states;

      const summaryLines = [
        `Plan \`${plan.id}\` (${plan.swarmTitle}) — status=${plan.status}`,
      ];
      for (const s of filtered) {
        summaryLines.push(
          `- \`${s.workerName}\`: status=${s.status}, model=${s.modelDisplayName || s.model} (${s.reasoningEffort}), turns=${s.turns?.length || 0}, threadId=${s.threadId || 'none'}${s.error ? `, error=${s.error}` : ''}`,
        );
      }

      return {
        content: [{ type: 'text', text: summaryLines.join('\n') }],
        structuredContent: { plan, workers: filtered },
      };
    },
  );

  // 9. App-only state loader for MCP App UI (strict per-conversation isolation)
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

  // 10. Ultra-lightweight app-only plan status check (<2ms, single plan.json read)
  server.registerTool(
    'app_get_plan_status',
    {
      title: 'Get Lightweight Plan Status',
      description:
        'Ultra-fast app-only status check reading a single plan JSON file to return { id, status, approvalMode, approvedBy, updatedAt } without scanning model caches or history.',
      inputSchema: {
        planId: z.string(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args) => {
      const plan = store.getPlan(args.planId);
      if (!plan) {
        return {
          content: [{ type: 'text', text: 'Plan not found.' }],
          structuredContent: {
            id: args.planId,
            status: null,
            approvalMode: null,
            approvedBy: null,
            updatedAt: null,
          },
        };
      }
      const statusData = {
        id: plan.id,
        status: plan.status,
        approvalMode: plan.approvalMode || 'confirm',
        approvedBy: plan.approvedBy || null,
        updatedAt: plan.updatedAt || null,
      };
      return {
        content: [{ type: 'text', text: `${plan.id}: ${plan.status}` }],
        structuredContent: statusData,
      };
    },
  );

  return { server, store };
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  const { server } = createCodexSwarmServer({
    dataDir: flags['data-dir'],
    pluginRoot: flags['plugin-root'] || DEFAULT_PLUGIN_ROOT,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error('[codex-swarm-mcp] Fatal:', err);
    process.exit(1);
  });
}
