#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTO_EFFORT,
  findCodexModel,
  loadCodexCatalog,
  pickNearestEffort,
  validateCodexSelection,
} from '../src/models.mjs';
import { runCodexTurn } from '../src/codex-exec.mjs';
import { CodexSwarmStore } from '../src/store.mjs';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      opts[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts[key] = next;
        i++;
      } else {
        opts[key] = true;
      }
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dataDir = opts['data-dir'] || process.env.CODEX_SWARM_DATA_DIR || '';
  const planId = opts.plan;
  const workerName = opts.worker;

  if (!planId || !workerName) {
    console.error(
      'Usage: codex-worker.mjs --plan <planId> --worker <name> [--data-dir <dir>] [--cwd <dir>] [--reply <text> | --reply-file <file>] [--model <slug>] [--effort <effort>] [--tier <tier>]',
    );
    process.exit(2);
  }

  const store = new CodexSwarmStore(dataDir);
  let plan;
  try {
    plan = store.assertPlanApproved(planId);
  } catch (err) {
    console.error(`[codex-worker] Blocked: ${err.message}`);
    process.exit(3);
  }

  const workerPlan = (plan.workers || []).find((w) => w.name === workerName);
  if (!workerPlan) {
    console.error(
      `[codex-worker] Worker "${workerName}" not found in plan "${planId}".`,
    );
    process.exit(4);
  }

  const cwd = path.resolve(opts.cwd || process.cwd());
  const existingState = store.getWorkerState(planId, workerName);
  const catalog = loadCodexCatalog({ includeHidden: true });

  const requestedModel = opts.model || workerPlan.model;
  let requestedEffort = opts.effort || workerPlan.reasoningEffort;
  if (String(requestedEffort || '').trim().toLowerCase() === AUTO_EFFORT) {
    const entry = findCodexModel(catalog, requestedModel);
    requestedEffort = pickNearestEffort(entry, 'high');
  }
  const requestedTier = opts.tier || workerPlan.serviceTier || 'default';
  const sandbox = opts.sandbox || workerPlan.sandbox || 'workspace-write';

  const check = validateCodexSelection(catalog, {
    model: requestedModel,
    reasoningEffort: requestedEffort,
    serviceTier: requestedTier,
    allowAutoEffort: false,
  });
  if (!check.ok) {
    console.error(`[codex-worker] Invalid model selection: ${check.errors.join('; ')}`);
    process.exit(5);
  }
  const { model, modelDisplayName, reasoningEffort, serviceTier } = check.normalized;

  let prompt = '';
  let isResume = false;
  if (opts['reply-file']) {
    prompt = fs.readFileSync(path.resolve(opts['reply-file']), 'utf8').trim();
    isResume = Boolean(existingState?.threadId);
  } else if (typeof opts.reply === 'string' && opts.reply.trim()) {
    prompt = opts.reply.trim();
    isResume = Boolean(existingState?.threadId);
  } else {
    const taskPath = path.join(store.tasksDir, planId, workerName, 'task.md');
    if (fs.existsSync(taskPath)) {
      prompt = fs.readFileSync(taskPath, 'utf8').trim();
    } else if (workerPlan.task) {
      prompt = workerPlan.task;
    } else {
      console.error(`[codex-worker] No prompt or task file found for "${workerName}".`);
      process.exit(6);
    }
  }

  const turnIndex = (existingState?.turns?.length || 0) + 1;
  store.upsertWorkerState(planId, workerName, {
    status: 'running',
    model,
    modelDisplayName,
    reasoningEffort,
    serviceTier,
    sandbox,
    cwd,
    currentTurn: turnIndex,
    lastStartedAt: new Date().toISOString(),
    error: null,
  });

  let lastPersistTs = 0;
  const result = await runCodexTurn({
    cwd,
    model,
    reasoningEffort,
    serviceTier,
    sandbox,
    prompt,
    threadId: isResume ? existingState.threadId : null,
    skipGitRepoCheck: true,
    onEvent: ({ threadId, recentEvents }) => {
      const now = Date.now();
      if (now - lastPersistTs >= 1200) {
        lastPersistTs = now;
        store.upsertWorkerState(planId, workerName, {
          status: 'running',
          threadId: threadId || existingState?.threadId || null,
          recentEvents: recentEvents.slice(-25),
        });
      }
    },
  });

  const turns = [...(existingState?.turns || [])];
  turns.push({
    turn: turnIndex,
    mode: isResume ? 'resume' : 'exec',
    model,
    reasoningEffort,
    serviceTier,
    ok: result.ok,
    durationMs: result.durationMs,
    usage: result.usage,
    finishedAt: new Date().toISOString(),
    error: result.error,
  });

  store.upsertWorkerState(planId, workerName, {
    status: result.ok ? 'waiting' : 'failed',
    threadId: result.threadId || existingState?.threadId || null,
    model,
    modelDisplayName,
    reasoningEffort,
    serviceTier,
    sandbox,
    cwd,
    turns,
    changedFiles:
      result.gitStatus.length > 0 ? result.gitStatus : result.changedFiles,
    lastSummary: (result.lastMessage || '').slice(0, 4000),
    recentEvents: result.recentEvents.slice(-25),
    lastDurationMs: result.durationMs,
    error: result.error,
  });

  const header = `[Codex: ${modelDisplayName} (${model}) | effort=${reasoningEffort}${serviceTier !== 'default' ? ` | tier=${serviceTier}` : ''} | turn=${turnIndex} | ${(result.durationMs / 1000).toFixed(1)}s]`;

  if (!result.ok) {
    console.error(`${header}\nERROR: ${result.error}`);
    if (result.lastMessage) {
      console.error(`\nPartial output:\n${result.lastMessage}`);
    }
    process.exit(1);
  }

  console.log(header);
  if (result.threadId) {
    console.log(`thread_id: ${result.threadId}`);
  }
  const files = result.gitStatus.length ? result.gitStatus : result.changedFiles;
  if (files.length) {
    console.log(`changed_files:\n${files.map((f) => `  ${f}`).join('\n')}`);
  }
  console.log('\n--- RESULT ---\n');
  console.log(result.lastMessage || '(No output text returned)');
}

main().catch((err) => {
  console.error(`[codex-worker] Fatal error: ${err?.stack || err}`);
  process.exit(1);
});
