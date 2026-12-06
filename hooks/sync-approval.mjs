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

export function extractAnswerFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const text =
    typeof entry.content === 'string'
      ? entry.content
      : typeof entry.output === 'string'
        ? entry.output
        : typeof entry.result === 'string'
          ? entry.result
          : '';
  if (!text) return null;

  const match = text.match(/(?:^|\r?\n)A1:\s*([\s\S]*?)(?=\r?\nA2:|$)/);
  if (!match) return null;

  const answer = match[1].trim();
  if (!answer) return null;

  // Extract Completed At (if present) and created_at for chronological gating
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

  const stepIndex =
    typeof entry.step_index === 'number'
      ? entry.step_index
      : typeof entry.stepIdx === 'number'
        ? entry.stepIdx
        : null;

  return { answer, stepIndex, effectiveMs };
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
 * Scan the tail of transcript.jsonl for the matching ask_question A1 answer.
 * - Priority 1: exact step_index === stepIdx (PostToolUse)
 * - Priority 2: latest A1 answer chronologically after plan.createdAt (with 2s tolerance
 *   for second-level transcript timestamps and same-batch codex_plan_create + ask_question)
 */
export function findLatestAnswerInTranscript(transcriptPath, { stepIdx = null, planCreatedAt = '' } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;

  const lines = readTailLines(transcriptPath);
  const parsedEntries = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    // Fast substring pre-filter before JSON.parse
    if (!line.includes('A1:')) continue;
    try {
      const obj = JSON.parse(line);
      const info = extractAnswerFromEntry(obj);
      if (info) parsedEntries.push(info);
    } catch {
      // skip malformed line
    }
  }

  if (parsedEntries.length === 0) return null;

  // Priority 1: exact stepIdx match from PostToolUse
  if (typeof stepIdx === 'number' && Number.isFinite(stepIdx)) {
    const exact = parsedEntries.find((e) => e.stepIndex === stepIdx);
    if (exact) return exact;
  }

  // Priority 2: latest answer occurring at/after plan creation (2s floor for second truncation)
  const planCreatedMs = Date.parse(planCreatedAt || '');
  for (const candidate of parsedEntries) {
    if (Number.isFinite(planCreatedMs) && Number.isFinite(candidate.effectiveMs)) {
      if (candidate.effectiveMs >= planCreatedMs - 2000) {
        return candidate;
      }
      // Entries are reverse-chronological; older ones won't match
      break;
    }
    // If no timestamps exist on entry or plan, take the most recent A1 entry
    return candidate;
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
  const plan = store.getConversationLatestPlan(conversationId);
  if (!plan || plan.status !== 'awaiting_approval') {
    return { changed: false, reason: 'no_pending_plan' };
  }

  const transcriptPath = String(
    payload.transcriptPath || payload.transcript_path || '',
  ).trim();
  const rawStepIdx = payload.stepIdx ?? payload.step_idx;
  const stepIdx =
    typeof rawStepIdx === 'number' && Number.isFinite(rawStepIdx)
      ? rawStepIdx
      : null;

  const found = findLatestAnswerInTranscript(transcriptPath, {
    stepIdx,
    planCreatedAt: plan.createdAt,
  });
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

  const updated = store.approvePlan(plan.id, {
    decision,
    actor: 'hook',
    note: `Synced automatically via ${payload.hookEventName || 'hook'}`,
  });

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
