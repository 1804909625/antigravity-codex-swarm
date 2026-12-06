import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  loadCodexCatalog,
  validateCodexSelection,
} from './models.mjs';
import {
  DEFAULT_SETTINGS,
  resolveWorkerDraft,
  validateWorkerName,
} from './router.mjs';
import { CodexSwarmStore } from './store.mjs';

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
    `- **Plan ID**: \`${plan.id}\``,
    `- **Mode**: \`${plan.approvalMode}\` | **Status**: \`${plan.status}\``,
    '',
    '| # | 子代理名称 | 角色 / 范围 | 工作区 | 引擎 | 模型 | 推理等级 | 速度档位 |',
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

function uniqueWorkers(workers, catalog, settings) {
  const seen = new Set();
  const resolved = [];
  const errors = [];

  for (let i = 0; i < workers.length; i++) {
    const res = resolveWorkerDraft(catalog, workers[i], i, settings);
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
    version: '1.1.0',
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

  function buildDashboardState(requestedPlanId) {
    const settings = store.getSettings();
    const catalog = loadCodexCatalog({
      cachePath: modelsCachePath,
      includeHidden: true,
    });
    const plans = store.listPlans(15);
    const activePlan =
      (requestedPlanId && store.getPlan(requestedPlanId)) || plans[0] || null;
    const workerStates = activePlan ? store.listWorkerStates(activePlan.id) : [];

    return {
      settings,
      catalog,
      plans: plans.map((p) => ({
        id: p.id,
        swarmTitle: p.swarmTitle,
        approvalMode: p.approvalMode,
        status: p.status,
        workerCount: p.workers?.length || 0,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
      activePlan,
      workerStates,
      pluginRoot,
      dataDir: store.dataDir,
    };
  }

  // Register MCP App HTML resources (aux_pane workbench + inline approval popup card)
  server.registerResource(
    'codex-swarm-app',
    APP_URI,
    {
      title: 'Codex Swarm Side Pane',
      description: 'Compact right-side aux_pane workbench with auto-popup approval modal, local Codex model groups, and live worker monitor.',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      let html = '';
      if (fs.existsSync(uiHtmlPath)) {
        html = fs.readFileSync(uiHtmlPath, 'utf8');
      } else {
        html = `<!doctype html><html><body><h3>Codex Swarm UI not built</h3><p>Missing ${uiHtmlPath}. Run <code>npm run build:ui</code>.</p></body></html>`;
      }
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
      title: 'Codex Swarm Approval Dialog',
      description: 'Inline conversation approval popup card rendered immediately when codex_plan_create proposes workers.',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      let html = '';
      if (fs.existsSync(approvalCardHtmlPath)) {
        html = fs.readFileSync(approvalCardHtmlPath, 'utf8');
      } else {
        html = `<!doctype html><html><body><h3>Approval Card UI not built</h3><p>Missing ${approvalCardHtmlPath}. Run <code>npm run build:ui</code>.</p></body></html>`;
      }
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

  // 1. Entrypoint tool for MCP App (aux_pane ONLY so it always runs side-by-side with main conversation)
  server.registerTool(
    'open_codex_swarm_panel',
    {
      title: 'Codex Swarm',
      description:
        'Open or refresh the compact Codex Swarm right-side aux_pane panel (Overview -> Plugins -> Codex Swarm) alongside the main conversation, automatically popping up pending approvals.',
      inputSchema: {
        planId: z.string().optional().describe('Optional planId to focus in the panel'),
        tab: z
          .enum(['swarm', 'models', 'plan', 'workers'])
          .optional()
          .describe('Optional initial tab (swarm or models)'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Codex Swarm' }],
        },
      },
    },
    async (args = {}) => {
      const settings = store.getSettings();
      const catalog = getCatalog(settings.showHiddenModels);
      const activePlan =
        (args.planId && store.getPlan(args.planId)) || store.listPlans(1)[0] || null;
      const tab =
        args.tab === 'models'
          ? 'models'
          : activePlan
            ? 'swarm'
            : 'models';

      return {
        content: [
          {
            type: 'text',
            text: `Codex Swarm panel ready (tab=${tab}, mode=${settings.defaultApprovalMode}, visibleCodexModels=${catalog.counts?.visible ?? 0}${activePlan ? `, activePlan=${activePlan.id} [${activePlan.status}]` : ''}).`,
          },
        ],
        structuredContent: {
          planId: activePlan?.id || null,
          tab,
          defaultApprovalMode: settings.defaultApprovalMode,
          defaultCodexModel: settings.defaultCodexModel,
          defaultCodexEffort: settings.defaultCodexEffort,
          visibleCodexModels: catalog.counts?.visible ?? 0,
        },
      };
    },
  );

  // 2. List local Codex models grouped by family
  server.registerTool(
    'codex_list_models',
    {
      title: 'List Local Codex Models',
      description:
        'Read local ~/.codex/models_cache.json and return all available Codex models grouped by family along with supported reasoning efforts, service tiers, and current plugin defaults.',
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

      const lines = [
        `Local Codex models (client=${catalog.clientVersion || 'unknown'}, visible=${catalog.counts.visible}, hidden=${catalog.counts.hidden}):`,
        `Defaults: mode=${settings.defaultApprovalMode}, codex=${settings.defaultCodexModel} (effort=${settings.defaultCodexEffort}), nativeShell=${settings.defaultShellModel}`,
        '',
      ];
      for (const g of catalog.groups) {
        lines.push(`## ${g.name}`);
        for (const m of g.models) {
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
        structuredContent: { catalog, settings },
      };
    },
  );

  // 3. Get / Update settings
  server.registerTool(
    'codex_get_settings',
    {
      title: 'Get Codex Swarm Settings',
      description:
        'Read persistent Codex Swarm settings (defaultApprovalMode confirm/auto, defaultCodexModel, defaultCodexEffort, defaultShellModel, showHiddenModels, roleOverrides).',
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
        'Persist Codex Swarm settings including defaultApprovalMode ("confirm" or "auto"), defaultCodexModel, defaultCodexEffort, defaultCodexServiceTier, defaultShellModel, showHiddenModels, or roleOverrides.',
      inputSchema: {
        defaultApprovalMode: z.enum(['confirm', 'auto']).optional(),
        defaultCodexModel: z.string().optional(),
        defaultCodexEffort: z.string().optional(),
        defaultCodexServiceTier: z.string().optional(),
        defaultShellModel: z.string().optional(),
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
      if (args.defaultShellModel !== undefined) {
        patch.defaultShellModel = String(args.defaultShellModel).trim() || DEFAULT_SETTINGS.defaultShellModel;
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

      if (
        args.defaultCodexModel !== undefined ||
        args.defaultCodexEffort !== undefined ||
        args.defaultCodexServiceTier !== undefined
      ) {
        const fullCatalog = loadCodexCatalog({
          cachePath: modelsCachePath,
          includeHidden: true,
        });
        if (fullCatalog.ok) {
          const check = validateCodexSelection(fullCatalog, {
            model: args.defaultCodexModel || current.defaultCodexModel,
            reasoningEffort: args.defaultCodexEffort || current.defaultCodexEffort,
            serviceTier: args.defaultCodexServiceTier || current.defaultCodexServiceTier,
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
          if (args.defaultCodexServiceTier) patch.defaultCodexServiceTier = args.defaultCodexServiceTier;
        }
      }

      const updated = store.updateSettings(patch);
      return {
        content: [
          {
            type: 'text',
            text: `Settings updated: mode=${updated.defaultApprovalMode}, defaultCodex=${updated.defaultCodexModel} (${updated.defaultCodexEffort}), shell=${updated.defaultShellModel}.`,
          },
        ],
        structuredContent: { settings: updated },
      };
    },
  );

  // 4. Create plan (Mode 1 confirm -> awaiting_approval, Mode 2 auto -> approved)
  const workerInputSchema = z.object({
    name: z.string().describe('Short lowercase worker name (e.g. auth-coder, verifier)'),
    role: z
      .string()
      .optional()
      .describe('Role: architect | coder | refactor | debugger | tester | verifier | researcher'),
    complexity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    provider: z.enum(['codex', 'native']).optional().describe('Defaults to codex'),
    model: z.string().optional().describe('Codex slug (e.g. gpt-6.2-sol) or native model name'),
    reasoningEffort: z.string().optional().describe('Codex reasoning effort (low/medium/high/xhigh/max/ultra)'),
    serviceTier: z.string().optional().describe('Optional Codex service tier (default/priority/ultrafast)'),
    shellModel: z.string().optional().describe('Optional Antigravity native shell model for Codex workers'),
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
        'Create a proposed subagent roster plan for /codex-swarm. In default "confirm" mode, status is set to "awaiting_approval" and workers CANNOT be materialized until the user approves. In "auto" mode, models & reasoning efforts are auto-selected and approved immediately.',
      inputSchema: {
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
    async (args) => {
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

      const mode = args.approvalMode || settings.defaultApprovalMode || 'confirm';
      const resolved = uniqueWorkers(args.workers, catalog, settings);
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
        swarmTitle: args.swarmTitle,
        goal: args.goal,
        cwd: args.cwd || '',
        approvalMode: mode,
        workers: resolved.workers,
        nativeModels: args.nativeModels || settings.nativeModelsSnapshot || [],
      });

      const md = formatPlanMarkdownTable(plan);
      const nextStepNote =
        plan.status === 'awaiting_approval'
          ? '\n\n> **等待用户确认**：请在对话中回复“同意”（或指定要修改的成员名称/模型/推理等级），或在右侧 **Codex Swarm** 面板中直接调整并点击【同意并创建子代理】。未确认前不会创建任何子代理。'
          : '\n\n> **自动模式已就绪**：已自动选择模型与推理等级并自动批准，可立即调用 `codex_prepare_swarm_briefs` 并通过原生 `swarm` 创建子代理。';

      return {
        content: [{ type: 'text', text: md + nextStepNote }],
        structuredContent: { plan },
      };
    },
  );

  // 5. Update an existing plan (callable by both model and MCP App UI)
  server.registerTool(
    'codex_plan_update',
    {
      title: 'Update Codex Swarm Plan',
      description:
        'Update workers (name, provider, model, reasoningEffort, serviceTier, workspace, task) or approvalMode on an existing plan before launch.',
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

      const resolved = uniqueWorkers(args.workers, catalog, settings);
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

  // 6. Approve or cancel a plan (callable by model or MCP App UI)
  server.registerTool(
    'codex_plan_approve',
    {
      title: 'Approve or Cancel Codex Swarm Plan',
      description:
        'Approve (or cancel) a pending Codex Swarm plan after explicit user confirmation. Optionally accepts final edited workers atomically.',
      inputSchema: {
        planId: z.string(),
        decision: z.enum(['approve', 'cancel']).default('approve'),
        actor: z.enum(['user', 'panel']).optional(),
        note: z.string().optional(),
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

      if (args.workers) {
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
        const resolved = uniqueWorkers(args.workers, catalog, settings);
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

      return {
        content: [
          {
            type: 'text',
            text:
              updated.status === 'approved'
                ? `Plan \`${updated.id}\` approved by ${updated.approvedBy}. Ready to call \`codex_prepare_swarm_briefs\` and spawn workers via native \`swarm\`.`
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
        'Enforces the approval gate (blocks unapproved plans), writes per-worker task files for Codex workers, and returns exact native swarm(action="add") payloads for Coordinator execution.',
      inputSchema: {
        planId: z.string(),
      },
    },
    async (args) => {
      let plan;
      try {
        plan = store.assertPlanApproved(args.planId);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }

      const settings = store.getSettings();
      const swarmAddPayloads = [];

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

        const shellModel = w.shellModel || settings.defaultShellModel || 'Gemini 4 Hydrogen';
        swarmAddPayloads.push({
          workerName: w.name,
          provider: 'codex',
          actualModel: w.model,
          actualModelDisplayName: w.modelDisplayName || w.model,
          reasoningEffort: w.reasoningEffort,
          serviceTier: w.serviceTier || 'default',
          shellModel,
          taskFile,
          swarmAdd: {
            action: 'add',
            name: w.name,
            model: shellModel,
            workspace: w.workspace || 'share',
            brief: proxyBrief,
          },
        });
      }

      const launchedPlan = store.markPlanLaunched(plan.id);
      return {
        content: [
          {
            type: 'text',
            text: `Prepared ${swarmAddPayloads.length} approved worker payload(s) for plan \`${launchedPlan.id}\` ("${launchedPlan.swarmTitle}"). Call native \`swarm(action="title")\` and \`swarm(action="add")\` using the structured payloads below:\n\n\`\`\`json\n${JSON.stringify(swarmAddPayloads, null, 2)}\n\`\`\``,
          },
        ],
        structuredContent: {
          plan: launchedPlan,
          swarmTitlePayload: { action: 'title', title: launchedPlan.swarmTitle },
          workers: swarmAddPayloads,
        },
      };
    },
  );

  // 8. Query live Codex worker status
  server.registerTool(
    'codex_worker_status',
    {
      title: 'Get Codex Worker Status',
      description:
        'Check real-time execution status, persisted thread_id, actual Codex model/effort, changed files, and last summary for workers in a /codex-swarm plan.',
      inputSchema: {
        planId: z.string().optional(),
        workerName: z.string().optional(),
      },
    },
    async (args = {}) => {
      const plan =
        (args.planId && store.getPlan(args.planId)) || store.listPlans(1)[0] || null;
      if (!plan) {
        return {
          content: [{ type: 'text', text: 'No Codex Swarm plans recorded yet.' }],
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

  // 9. App-only state loader for MCP App UI (hidden from model)
  server.registerTool(
    'app_get_dashboard_state',
    {
      title: 'Load Dashboard State',
      description: 'Internal app-only tool returning full model groups, settings, plans, and worker states.',
      inputSchema: {
        planId: z.string().optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async (args = {}) => {
      const state = buildDashboardState(args.planId);
      return {
        content: [{ type: 'text', text: 'Dashboard state loaded.' }],
        structuredContent: state,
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
