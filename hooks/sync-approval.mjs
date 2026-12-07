#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexSwarmStore } from '../src/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const TAIL_BYTES = 65536;

/**
 * Normalize an ask_question A1 answer and check exact matches for Codex Swarm approval options.
 * Returns 'approve' | 'cancel' | null (null = custom 'Other' text or unrelated question).
 */
export function classifyAskQuestionAnswer(rawAnswer) {
  const trimmed = String(rawAnswer || '').trim();
  if (!trimmed) return null;

  // Strip optional leading numeric option prefix ("1. ") and "(Recommended)" prefix
  let normalized = trimmed
    .replace(/^\d+[.)]\s*/, '')
    .replace(/^\(recommended\)\s*/i, '')
    .trim();

  if (
    normalized === '同意并创建子代理' ||
    normalized.toLowerCase() === 'approve and create subagents'
  ) {
    return 'approve';
  }
  if (
    normalized === '取消本次创建' ||
    normalized.toLowerCase() === 'cancel'
  ) {
    return 'cancel';
  }
  return null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalize step index across hook inputs and transcript entries.
 * Supports `step_index`, `stepIndex`, `step_idx`, and `stepIdx` (as finite number or numeric string).
 */
export function normalizeStepIndex(source) {
  if (source === null || source === undefined) return null;
  let raw = source;
  if (typeof source === 'object') {
    raw =
      source.step_index ??
      source.stepIndex ??
      source.step_idx ??
      source.stepIdx ??
      null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

export function payloadMentionsPlanId(source, planId) {
  const pid = String(planId || '').trim();
  if (!pid || !source) return false;
  let text = '';
  if (typeof source === 'string') {
    text = source;
  } else {
    try {
      text = JSON.stringify(source);
    } catch {
      return false;
    }
  }
  if (!text.includes(pid)) return false;
  const re = new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegExp(pid)}(?![a-zA-Z0-9_-])`);
  return re.test(text);
}

export function extractAnswerFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const text =
    typeof entry.content === 'string'
      ? entry.content
      : typeof entry.output === 'string'
        ? entry.output
        : typeof entry.result === 'string'
          ? entry.result
          : typeof entry.tool_response === 'string'
            ? entry.tool_response
            : typeof entry.toolResponse === 'string'
              ? entry.toolResponse
              : '';
  if (!text) return null;

  const match = text.match(
    /(?:^|\r?\n)A1:\s*([\s\S]*?)(?=\r?\n[ \t]*(?:A\d+:|Q\d+:|Completed At:|Created At:)|$)/i,
  );
  if (!match) return null;

  const answer = match[1].trim();
  if (!answer) return null;

  // Extract Completed At (if present) and created_at for informational metadata
  let completedMs = NaN;
  const completedMatches = [...text.matchAll(/^Completed At:\s*(.+)$/gm)];
  if (completedMatches.length > 0) {
    completedMs = Date.parse(completedMatches[completedMatches.length - 1][1].trim());
  }
  const createdMs = Date.parse(entry.created_at || entry.createdAt || '');
  const effectiveMs =
    Number.isFinite(completedMs) && Number.isFinite(createdMs)
      ? Math.max(completedMs, createdMs)
      : Number.isFinite(completedMs)
        ? completedMs
        : createdMs;

  const stepIndex = normalizeStepIndex(entry);

  const toolCallId =
    entry.tool_call_id || entry.toolCallId || entry.call_id || null;

  return { answer, rawText: text, entry, stepIndex, toolCallId, effectiveMs };
}

function readTailLines(filePath, maxBytes = TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    if (size <= 0) return [];
    const readLen = Math.min(size, maxBytes);
    const start = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    fs.readSync(fd, buf, 0, readLen, start);
    let chunk = buf.toString('utf8');
    if (start > 0) {
      const nl = chunk.indexOf('\n');
      if (nl !== -1) chunk = chunk.slice(nl + 1);
    }
    return chunk.split(/\r?\n/);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Scan the tail of transcript.jsonl for an ask_question A1 answer that explicitly
 * references `planId` in its question/answer payload (or paired tool-call entry for the
 * exact same step_index / tool_call_id).
 * Never uses loose time-window matching so unrelated ask_question prompts cannot
 * approve or cancel a pending Codex Swarm plan.
 */
export function findLatestAnswerInTranscript(
  transcriptPath,
  { stepIdx = null, stepIndex = null, planId = '', payloadContext = null } = {},
) {
  const cleanPlanId = String(planId || '').trim();
  if (!cleanPlanId) return null;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;

  const targetStep = normalizeStepIndex(stepIdx ?? stepIndex);
  const lines = readTailLines(transcriptPath);
  const parsedEntries = [];
  const entriesByStep = new Map();
  const entriesByCallId = new Map();

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    const objStep = normalizeStepIndex(obj);
    if (objStep !== null) {
      let list = entriesByStep.get(objStep);
      if (!list) {
        list = [];
        entriesByStep.set(objStep, list);
      }
      list.push(obj);
    }
    const callId = obj.tool_call_id || obj.toolCallId || obj.call_id || null;
    if (callId) {
      let list = entriesByCallId.get(callId);
      if (!list) {
        list = [];
        entriesByCallId.set(callId, list);
      }
      list.push(obj);
    }

    if (line.includes('A1:')) {
      const info = extractAnswerFromEntry(obj);
      if (info) parsedEntries.push(info);
    }
  }

  if (parsedEntries.length === 0) return null;

  const matchesPlanReference = (candidate, allowPayloadContext = false) => {
    if (payloadMentionsPlanId(candidate.entry, cleanPlanId)) return true;
    if (candidate.stepIndex !== null) {
      const paired = entriesByStep.get(candidate.stepIndex) || [];
      if (paired.some((p) => payloadMentionsPlanId(p, cleanPlanId))) return true;
    }
    if (candidate.toolCallId) {
      const paired = entriesByCallId.get(candidate.toolCallId) || [];
      if (paired.some((p) => payloadMentionsPlanId(p, cleanPlanId))) return true;
    }
    if (allowPayloadContext && payloadContext && payloadMentionsPlanId(payloadContext, cleanPlanId)) {
      return true;
    }
    return false;
  };

  // When PostToolUse provides stepIdx/stepIndex, match ONLY that exact step (never fall back to other steps)
  if (targetStep !== null) {
    const exact = parsedEntries.find((e) => e.stepIndex === targetStep);
    if (!exact) return null;
    return matchesPlanReference(exact, true) ? exact : null;
  }

  // Without stepIdx, accept ONLY an answer entry whose question/answer explicitly references planId
  for (const candidate of parsedEntries) {
    if (matchesPlanReference(candidate, false)) {
      return candidate;
    }
  }

  return null;
}

export function syncApprovalFromHookPayload(payload, { dataDir } = {}) {
  if (!payload || typeof payload !== 'object') {
    return { changed: false, reason: 'empty_payload' };
  }

  const conversationId = String(
    payload.conversationId || payload.conversation_id || '',
  ).trim();
  if (!conversationId) {
    return { changed: false, reason: 'no_conversation_id' };
  }

  const store = new CodexSwarmStore(dataDir);

  try {
    const rawWorkspacePaths =
      payload.workspacePaths ?? payload.workspace_paths ?? [];
    const workspacePaths = Array.isArray(rawWorkspacePaths)
      ? rawWorkspacePaths
      : typeof rawWorkspacePaths === 'string' && rawWorkspacePaths.trim()
        ? [rawWorkspacePaths.trim()]
        : [];
    const cwd = String(payload.cwd || workspacePaths[0] || '').trim();
    store.recordLastActiveConversation({
      conversationId,
      cwd,
      workspacePaths,
    });
  } catch {
    // Non-fatal: active conversation tracking must never break approval sync
  }

  const plan = store.getConversationLatestPlan(conversationId);
  if (!plan || plan.status !== 'awaiting_approval') {
    return { changed: false, reason: 'no_pending_plan' };
  }

  const transcriptPath = String(
    payload.transcriptPath || payload.transcript_path || '',
  ).trim();
  const stepIdx = normalizeStepIndex(payload);

  const payloadContext = {
    tool_input: payload.tool_input ?? payload.toolInput ?? payload.input ?? null,
    arguments: payload.arguments ?? null,
    question: payload.question ?? null,
    questions: payload.questions ?? null,
    tool_response: payload.tool_response ?? payload.toolResponse ?? null,
    output: payload.output ?? null,
    result: payload.result ?? null,
    content: payload.content ?? null,
  };

  let found = findLatestAnswerInTranscript(transcriptPath, {
    stepIdx,
    planId: plan.id,
    payloadContext,
  });

  if (!found && payloadMentionsPlanId(payloadContext, plan.id)) {
    found = extractAnswerFromEntry(payload);
  }

  if (!found) {
    return { changed: false, reason: 'no_matching_answer', planId: plan.id };
  }

  const decision = classifyAskQuestionAnswer(found.answer);
  if (!decision) {
    // Custom 'Other' text or unrelated ask_question — leave awaiting_approval for coordinator
    return {
      changed: false,
      reason: 'custom_or_unrelated_answer',
      planId: plan.id,
      answer: found.answer,
    };
  }

  const updated = store.withPlanLock(plan.id, () => {
    const freshPlan = store.getPlan(plan.id);
    if (!freshPlan || freshPlan.status !== 'awaiting_approval') {
      return null;
    }
    return store.approvePlan(plan.id, {
      decision,
      actor: 'hook',
      note: `Synced automatically via ${payload.hookEventName || 'hook'}`,
    });
  });
  if (!updated) {
    return { changed: false, reason: 'no_pending_plan', planId: plan.id };
  }

  return {
    changed: true,
    decision,
    planId: updated.id,
    status: updated.status,
  };
}

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  try {
    const raw = await readStdinText();
    if (raw && raw.trim()) {
      const payload = JSON.parse(raw);
      syncApprovalFromHookPayload(payload);
    }
  } catch {
    // Never fail or block Antigravity's execution loop
  }
  process.stdout.write('{}');
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  main().catch(() => {
    process.stdout.write('{}');
  });
}
