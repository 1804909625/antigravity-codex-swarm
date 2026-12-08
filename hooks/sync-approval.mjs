#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { CodexSwarmStore } from '../src/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const REVERSE_SCAN_CHUNK_BYTES = 256 * 1024;
const HOOK_EVENTS = ['SessionStart', 'PostToolUse', 'PreToolUse', 'PreInvocation'];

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

function extractTextField(val) {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    const parts = [];
    for (const block of val) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        if (typeof block.text === 'string') parts.push(block.text);
        else if (typeof block.content === 'string') parts.push(block.content);
      }
    }
    return parts.join('\n');
  }
  if (val && typeof val === 'object') {
    if (typeof val.text === 'string') return val.text;
    if (typeof val.content === 'string') return val.content;
    if (Array.isArray(val.content)) return extractTextField(val.content);
  }
  return '';
}

export function extractAnswerFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const text =
    extractTextField(entry.content) ||
    extractTextField(entry.output) ||
    extractTextField(entry.result) ||
    extractTextField(entry.tool_response) ||
    extractTextField(entry.toolResponse) ||
    '';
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

/**
 * Stream lines backward from EOF to byte 0 in raw Buffer chunks, splitting on
 * LF (0x0a) bytes before UTF-8 decoding so:
 * - There is NO fixed 64 KiB / 66 KB tail truncation blind spot.
 * - Arbitrarily large JSONL lines are never truncated or split mid-character.
 * Visitor returns `true` to stop scanning early.
 */
function forEachLineReverse(
  filePath,
  visitor,
  { chunkBytes = REVERSE_SCAN_CHUNK_BYTES } = {},
) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    let pos = stat.size;
    if (pos <= 0) return;

    const effectiveChunk = Math.max(4096, Number(chunkBytes) || REVERSE_SCAN_CHUNK_BYTES);
    /** @type {Buffer[]} */
    let carryParts = [];

    const emitRawLine = (lineBuf) => {
      if (!lineBuf || lineBuf.length === 0) return false;
      let end = lineBuf.length;
      if (lineBuf[end - 1] === 0x0d) end--;
      if (end <= 0) return false;
      const str = lineBuf.subarray(0, end).toString('utf8');
      return visitor(str) === true;
    };

    const flushCarry = (headSlice) => {
      if (carryParts.length === 0) {
        return emitRawLine(headSlice);
      }
      // carryParts was accumulated right-to-left (newest suffix first)
      const ordered = [];
      if (headSlice && headSlice.length > 0) ordered.push(headSlice);
      for (let k = carryParts.length - 1; k >= 0; k--) {
        ordered.push(carryParts[k]);
      }
      carryParts = [];
      return emitRawLine(Buffer.concat(ordered));
    };

    while (pos > 0) {
      const readLen = Math.min(pos, effectiveChunk);
      pos -= readLen;
      const chunk = Buffer.allocUnsafe(readLen);
      let bytesRead = 0;
      while (bytesRead < readLen) {
        const n = fs.readSync(fd, chunk, bytesRead, readLen - bytesRead, pos + bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
      const view = bytesRead === readLen ? chunk : chunk.subarray(0, bytesRead);

      let sliceEnd = view.length;
      for (let i = view.length - 1; i >= 0; i--) {
        if (view[i] === 0x0a) {
          const segment = view.subarray(i + 1, sliceEnd);
          if (flushCarry(segment)) {
            return;
          }
          sliceEnd = i;
        }
      }
      if (sliceEnd > 0) {
        carryParts.push(Buffer.from(view.subarray(0, sliceEnd)));
      }
    }

    if (carryParts.length > 0) {
      flushCarry(null);
    }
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
 * Scan transcript.jsonl backward from EOF (without any fixed 66 KB tail cutoff)
 * for an ask_question A1 answer that explicitly references `planId` in its
 * question/answer payload (or paired tool-call entry for the exact same
 * step_index / tool_call_id).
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
  const parsedEntries = [];
  const planMentionSteps = new Set();
  const planMentionCallIds = new Set();
  const payloadContextMentionsPlan = Boolean(
    payloadContext && payloadMentionsPlanId(payloadContext, cleanPlanId),
  );

  const matchesPlanReference = (candidate, allowPayloadContext = false) => {
    if (candidate.mentionsPlanDirectly) return true;
    if (candidate.stepIndex !== null && planMentionSteps.has(candidate.stepIndex)) {
      return true;
    }
    if (candidate.toolCallId && planMentionCallIds.has(candidate.toolCallId)) {
      return true;
    }
    if (allowPayloadContext && payloadContextMentionsPlan) {
      return true;
    }
    return false;
  };

  let earlyMatch = null;
  const answerMarkerRe = /A1:/i;

  forEachLineReverse(transcriptPath, (rawLine) => {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') return false;

    const hasAnswerMarker = answerMarkerRe.test(line);
    const mayMentionPlan =
      line.includes(cleanPlanId) || line.includes('\\u');
    if (!hasAnswerMarker && !mayMentionPlan) {
      return false;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return false;
    }
    if (!obj || typeof obj !== 'object') return false;

    const objStep = normalizeStepIndex(obj);
    const callId = obj.tool_call_id || obj.toolCallId || obj.call_id || null;
    const mentionsPlan = mayMentionPlan && payloadMentionsPlanId(obj, cleanPlanId);

    if (mentionsPlan) {
      if (objStep !== null) planMentionSteps.add(objStep);
      if (callId) planMentionCallIds.add(callId);
    }

    if (hasAnswerMarker) {
      const info = extractAnswerFromEntry(obj);
      if (info) {
        info.mentionsPlanDirectly = mentionsPlan;
        if (targetStep !== null) {
          if (info.stepIndex === targetStep) {
            parsedEntries.push(info);
            if (matchesPlanReference(info, true)) {
              earlyMatch = info;
              return true;
            }
          }
        } else {
          parsedEntries.push(info);
          // Only stop early if the newest candidate seen so far is already matched
          if (parsedEntries.length === 1 && matchesPlanReference(info, false)) {
            earlyMatch = info;
            return true;
          }
        }
      }
    }

    // If a newly discovered paired tool-call entry resolves our newest target candidate, stop early
    if (mentionsPlan && parsedEntries.length > 0) {
      if (targetStep !== null) {
        const exact = parsedEntries[0];
        if (matchesPlanReference(exact, true)) {
          earlyMatch = exact;
          return true;
        }
      } else if (matchesPlanReference(parsedEntries[0], false)) {
        earlyMatch = parsedEntries[0];
        return true;
      }
    }

    return false;
  });

  if (earlyMatch) return earlyMatch;
  if (parsedEntries.length === 0) return null;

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

function hookEventName(payload, explicitEvent) {
  const name = explicitEvent || payload?.hookEventName || payload?.hook_event_name || payload?.event;
  const normalized = String(name || '').trim().toLowerCase();
  return HOOK_EVENTS.find((event) => event.toLowerCase() === normalized) || '';
}

function getTranscriptPath(payload, useArtifactDir) {
  const explicit = String(payload.transcriptPath || payload.transcript_path || '').trim();
  if (explicit || !useArtifactDir) return explicit;
  const dir = String(payload.artifactDirectoryPath || payload.artifact_directory_path || '').trim();
  return dir ? path.join(dir, '.system_generated', 'logs', 'transcript.jsonl') : '';
}

function recordHookConversation(store, conversationId, payload, isPreInvocation) {
  const invocationNum = Number(payload.invocationNum ?? payload.invocation_num ?? 0);
  if (isPreInvocation && invocationNum !== 0) return;
  const paths = payload.workspacePaths ?? payload.workspace_paths ?? [];
  const pathList = typeof paths === 'string' ? [paths] : paths;
  const workspacePaths = Array.isArray(pathList)
    ? [...new Set(pathList.map((p) => String(p || '').trim()).filter(Boolean))]
    : [];
  const cwd = String(payload.cwd || workspacePaths[0] || '').trim();
  if (isPreInvocation) {
    const last = store.getLastActiveConversation();
    if (
      last?.conversationId === conversationId &&
      (!cwd || cwd === last.cwd) &&
      (!workspacePaths.length || isDeepStrictEqual(workspacePaths, last.workspacePaths))
    ) {
      return;
    }
  }
  store.recordLastActiveConversation({ conversationId, cwd, workspacePaths });
}

export function syncApprovalFromHookPayload(payload, { dataDir, event = hookEventName(payload) } = {}) {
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
  const isPreInvocation = event === 'PreInvocation';
  try {
    recordHookConversation(store, conversationId, payload, isPreInvocation);
  } catch {
    // Non-fatal: active conversation tracking must never break approval sync
  }

  const plan = store.getConversationLatestPlan(conversationId);
  if (!plan || plan.status !== 'awaiting_approval') {
    return { changed: false, reason: 'no_pending_plan' };
  }

  const transcriptPath = getTranscriptPath(payload, isPreInvocation);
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
      note: `Synced automatically via ${event || 'hook'}`,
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

const BLOCKED_NATIVE_DELEGATION_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'run_workflow',
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
]);
const EXEMPT_NATIVE_SUBAGENT_TYPES = new Set(['browser', 'image-generator']);
const COMPACTION_REMINDER_TAG = '[CODEX_SWARM_SESSION_GUARD]';

function getActiveSessionTeamForConversation(store, conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  let plans = [];
  try {
    plans = store.listPlansForConversation(cid, 0) || [];
  } catch {
    return null;
  }
  const activePlans = plans.filter((p) => {
    if (!p?.id || p.conversationId !== cid) return false;
    const st = String(p.status || '').trim();
    if (st === 'launched' || st === 'approved' || st === 'auto_approved') {
      return true;
    }
    try {
      const states = store.listWorkerStates(p.id) || [];
      return states.length > 0;
    } catch {
      return false;
    }
  });
  if (activePlans.length === 0) return null;
  const sortedAsc = [...activePlans].sort((a, b) => {
    const ta = Date.parse(a.createdAt || a.updatedAt || '') || 0;
    const tb = Date.parse(b.createdAt || b.updatedAt || '') || 0;
    if (ta !== tb) return ta - tb;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
  const oldest = sortedAsc[0];
  const latest = sortedAsc[sortedAsc.length - 1];
  return {
    teamId: oldest.teamId || latest.teamId || `team_${cid.slice(0, 12)}`,
    teamName: oldest.teamName || oldest.swarmTitle || latest.swarmTitle || 'Codex Swarm Team',
    taskCount: activePlans.length,
    latestPlanId: latest.id,
    latestStatus: latest.status,
  };
}

/**
 * Code-level PreToolUse guard preventing an active Codex Swarm conversation from
 * escaping to native invoke_subagent (except host-exclusive browser/image-generator)
 * or native swarm tools, even after 500k auto-compaction.
 */
export function evaluatePreToolUseGuard(payload, { dataDir } = {}) {
  if (!payload || typeof payload !== 'object') {
    return { decision: 'allow' };
  }
  const toolName = String(
    payload.toolCall?.name ||
      payload.tool_call?.name ||
      payload.toolName ||
      payload.tool_name ||
      '',
  ).trim();
  if (!BLOCKED_NATIVE_DELEGATION_TOOLS.has(toolName)) {
    return { decision: 'allow' };
  }
  const conversationId = String(
    payload.conversationId || payload.conversation_id || '',
  ).trim();
  if (!conversationId) {
    return { decision: 'allow' };
  }
  const store = new CodexSwarmStore(dataDir);
  const team = getActiveSessionTeamForConversation(store, conversationId);
  if (!team) {
    return { decision: 'allow' };
  }
  if (toolName === 'invoke_subagent') {
    let toolArgs =
      payload.toolCall?.args ||
      payload.tool_call?.args ||
      payload.toolCall?.arguments ||
      payload.tool_call?.arguments ||
      payload.toolArgs ||
      payload.toolInput ||
      payload.tool_input;
    if (typeof toolArgs === 'string') {
      try {
        toolArgs = JSON.parse(toolArgs);
      } catch {
        toolArgs = null;
      }
    }
    const type = toolArgs?.TypeName || toolArgs?.typeName || toolArgs?.type_name;
    const typeName = typeof type === 'string' ? type.trim().toLowerCase() : '';
    if (EXEMPT_NATIVE_SUBAGENT_TYPES.has(typeName)) {
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason:
        `CODEX_SWARM_SESSION_LOCKED: Conversation "${conversationId}" already has an active Codex Swarm team ` +
        `("${team.teamName}", Task #${team.taskCount}, latest planId=${team.latestPlanId}). ` +
        `Do NOT escape to native invoke_subagent(${typeName || 'subagent'}). ` +
        `Dispatch fresh Codex worker(s) to this session team via codex_plan_create (it automatically appends in add_workers mode) ` +
        `or send a same-task follow-up via codex_worker_send.`,
    };
  }
  return {
    decision: 'deny',
    reason:
      `CODEX_SWARM_SESSION_LOCKED: Conversation "${conversationId}" already has an active Codex Swarm team ` +
      `("${team.teamName}", Task #${team.taskCount}, latest planId=${team.latestPlanId}). ` +
      `Do NOT call native "${toolName}". Stay inside the Codex Swarm plugin workflow (codex_plan_create / codex_worker_send / codex_worker_status).`,
  };
}

/**
 * Emit a compact 1-time post-compaction systemMessage reminder when a conversation
 * with an active Codex Swarm team resumes right after a CHECKPOINT compaction.
 */
export function buildPostCompactionReminder(payload, { dataDir } = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const conversationId = String(
    payload.conversationId || payload.conversation_id || '',
  ).trim();
  const transcriptPath = getTranscriptPath(payload, true);
  if (!conversationId || !transcriptPath || !fs.existsSync(transcriptPath)) {
    return null;
  }
  const store = new CodexSwarmStore(dataDir);
  const team = getActiveSessionTeamForConversation(store, conversationId);
  if (!team) return null;

  let sawGuardAfterCheckpoint = false;
  let sawCheckpoint = false;
  let linesScanned = 0;
  forEachLineReverse(transcriptPath, (rawLine) => {
    linesScanned++;
    if (linesScanned > 120) return true;
    if (rawLine.includes(COMPACTION_REMINDER_TAG)) {
      sawGuardAfterCheckpoint = true;
      return true;
    }
    if (rawLine.includes('"type":"CHECKPOINT"') || rawLine.includes('"type": "CHECKPOINT"')) {
      sawCheckpoint = true;
      return true;
    }
    return false;
  });

  if (!sawCheckpoint || sawGuardAfterCheckpoint) {
    return null;
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage:
            `${COMPACTION_REMINDER_TAG} Active Codex Swarm session team "${team.teamName}" ` +
            `(Task #${team.taskCount}, latest planId=${team.latestPlanId}) is bound to this conversation. ` +
            `Stay strictly in Coordinator role: dispatch all coding/testing/auditing/verification to Codex workers ` +
            `via codex_plan_create (auto-appends fresh workers to this team) or same-task codex_worker_send; ` +
            `NEVER escape to native invoke_subagent (except browser/image-generator), swarm, or run_workflow, and do not write production code or standalone test scripts yourself.`,
        },
      },
    ],
  };
}

async function main() {
  let output = {};
  let isPreToolUse = false;
  try {
    const { values } = parseArgs({ options: { event: { type: 'string' } }, strict: false });
    const raw = await readStdinText();
    isPreToolUse = values.event
      ? hookEventName(null, values.event) === 'PreToolUse'
      : raw.includes('PreToolUse');
    if (raw && raw.trim()) {
      const payload = JSON.parse(raw);
      const event = hookEventName(payload, values.event);
      isPreToolUse = event === 'PreToolUse';
      if (isPreToolUse) {
        output = evaluatePreToolUseGuard(payload);
      } else {
        syncApprovalFromHookPayload(payload, { event });
        if (event === 'PreInvocation') {
          const reminder = buildPostCompactionReminder(payload);
          if (reminder) {
            output = reminder;
          }
        }
      }
    }
  } catch {
    // Never fail or block Antigravity's execution loop
    output = isPreToolUse ? { decision: 'allow' } : {};
  }
  process.stdout.write(JSON.stringify(output));
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  main().catch(() => {
    process.stdout.write('{}');
  });
}
