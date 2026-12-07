/**
 * Data cleaning, shell wrapper stripping, command deduplication, and XSS-safe Markdown
 * rendering for the Codex Swarm Live Feed / Native Conversation Window.
 */
import { escapeHtml } from './shared.js';
import { formatDurationMs, t } from './i18n.js';

/**
 * Check whether `str` is enclosed by a single balanced outer quote pair (`"..."` or `'...'`).
 * Returns false for unbalanced quotes (`"foo`) or multiple separate quoted tokens (`"a" "b"`).
 */
function hasBalancedOuterQuotes(str) {
  if (typeof str !== 'string' || str.length < 2) return false;
  const quote = str[0];
  if ((quote !== '"' && quote !== "'") || str[str.length - 1] !== quote) {
    return false;
  }
  for (let i = 1; i < str.length - 1; i++) {
    const ch = str[i];
    if (quote === '"') {
      if (
        (ch === '\\' && (str[i + 1] === '"' || str[i + 1] === '\\')) ||
        (ch === '`' && str[i + 1] === '"')
      ) {
        if (i + 1 < str.length - 1) {
          i++;
          continue;
        }
      }
      if (ch === '"') return false;
    } else if (ch === "'") {
      // POSIX escaped single quote '\'' inside '...'
      if (str.slice(i, i + 4) === "'\\''" && i + 3 < str.length - 1) {
        i += 3;
        continue;
      }
      // PowerShell doubled single quote '' inside '...'
      if (str[i + 1] === "'" && i + 1 < str.length - 1) {
        i++;
        continue;
      }
      return false;
    }
  }
  return true;
}

function unwrapBalancedOuterQuotes(str) {
  if (!hasBalancedOuterQuotes(str)) return null;
  const quote = str[0];
  let inner = str.slice(1, -1);
  if (!inner.trim()) return null;
  if (quote === '"') {
    inner = inner.replace(/\\"/g, '"').replace(/`"/g, '"');
  } else {
    inner = inner.replace(/'\\''/g, "'").replace(/''/g, "'");
  }
  return inner.trim();
}

/**
 * Strip noisy OS shell wrapper prefixes (Windows PowerShell, pwsh, cmd, bash/sh/zsh/fish) from command strings.
 * Preserves already-unwrapped commands and never strips unbalanced outer quotes.
 */
export function stripShellWrapper(rawCmd) {
  let cmd = String(rawCmd || '').trim();
  if (!cmd) return '';

  // Remove PowerShell / pwsh wrapper: "C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command ...
  const psRe =
    /^(?:"(?:[^"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"|'(?:[^']*[\\/])?(?:powershell|pwsh)(?:\.exe)?'|(?:[^\s"']*[\\/])?(?:powershell|pwsh)(?:\.exe)?)\s+(?:(?!-(?:Command|c)\b)(?:-(?:ExecutionPolicy|ep|WindowStyle|w|InputFormat|if|OutputFormat|of|WorkingDirectory|wd)\s+(?:"[^"]*"|'[^']*'|\S+)|-[a-zA-Z]+)\s+)*(?:-Command|-c)\s+/i;
  // Remove cmd.exe /d /s /q /c or /k wrapper
  const cmdRe =
    /^(?:"(?:[^"]*[\\/])?cmd(?:\.exe)?"|'(?:[^']*[\\/])?cmd(?:\.exe)?'|(?:[^\s"']*[\\/])?cmd(?:\.exe)?)\s+(?:(?!\/[ck]\b)\/[a-zA-Z](?::\S+)?\s+)*\/[ck]\s+/i;
  // Remove /bin/bash -lc, /usr/bin/env bash -lc, sh -c, zsh -lc, fish -c, dash/ksh wrapper
  const shRe =
    /^(?:(?:\/[\w/.-]*\/)?env\s+(?:-[a-zA-Z]+\s+)*)?(?:"(?:[^"]*[\\/])?(?:bash|zsh|sh|fish|dash|ksh)"|'(?:[^']*[\\/])?(?:bash|zsh|sh|fish|dash|ksh)'|(?:[^\s"']*[\\/])?(?:bash|zsh|sh|fish|dash|ksh))\s+(?:(?!-[a-zA-Z]*c\b)(?:-[a-zA-Z]*o\s+\S+|-[a-zA-Z]+)\s+)*-[a-zA-Z]*c\s+/i;

  for (let pass = 0; pass < 3; pass++) {
    const prev = cmd;
    let stripped = false;
    for (const re of [psRe, cmdRe, shRe]) {
      if (re.test(cmd)) {
        cmd = cmd.replace(re, '').trim();
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
    const unwrapped = unwrapBalancedOuterQuotes(cmd);
    if (unwrapped !== null) {
      cmd = unwrapped;
    }
    if (cmd === prev) break;
  }

  return cmd.trim();
}

/**
 * Normalize an error string by stripping leading Error:/Turn failed:/Execution error: prefixes
 * and collapsing/trimming whitespace for reliable cross-source deduplication.
 */
export function normalizeErrorMessage(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  while (/^(?:Error|Turn failed|Execution error)\s*:\s*/i.test(s)) {
    s = s.replace(/^(?:Error|Turn failed|Execution error)\s*:\s*/i, '').trim();
  }
  return s.replace(/\s+/g, ' ').trim();
}

function matchNormalizedErrorPair(na, nb) {
  if (!na || !nb) return false;
  if (na === nb) return true;
  const aTrunc = /(?:…|\.{3})\s*$/.test(na);
  const bTrunc = /(?:…|\.{3})\s*$/.test(nb);
  const ca = na.replace(/(?:…|\.{3})\s*$/, '').trim();
  const cb = nb.replace(/(?:…|\.{3})\s*$/, '').trim();
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (aTrunc && ca.length >= 4 && cb.startsWith(ca)) return true;
  if (bTrunc && cb.length >= 4 && ca.startsWith(cb)) return true;
  return false;
}

/**
 * Determine whether two error texts represent the same underlying failure
 * (exact normalized match or explicit truncated prefix match).
 */
export function errorBodiesMatch(a, b) {
  const na = normalizeErrorMessage(a);
  const nb = normalizeErrorMessage(b);
  if (matchNormalizedErrorPair(na, nb)) return true;
  const ma = normalizeErrorMessage(stripMarkdownInline(a, 0));
  const mb = normalizeErrorMessage(stripMarkdownInline(b, 0));
  if ((ma !== na || mb !== nb) && matchNormalizedErrorPair(ma, mb)) return true;
  return false;
}

function normalizeCommandKey(cmd) {
  return String(cmd || '').replace(/\s+/g, ' ').trim();
}

function findMatchingPendingCmdIndex(pendingList, key) {
  if (!key || !Array.isArray(pendingList) || pendingList.length === 0) return -1;
  // Pass 1: exact match on SDK itemId key or full normalized command string (prevents prefix collisions)
  for (let i = pendingList.length - 1; i >= 0; i--) {
    if (pendingList[i].key === key) return i;
  }
  // Never fuzzy-match an explicit SDK itemId against a different itemId or text key
  if (key.startsWith('item:')) return -1;
  // Pass 2: ellipsis-truncated prefix fallback ONLY when at least one side was truncated
  const keyTrunc = /(?:…|\.{3})$/.test(key);
  const keyBase = key.replace(/(?:…|\.{3})$/, '').trim();
  for (let i = pendingList.length - 1; i >= 0; i--) {
    const pKey = pendingList[i].key;
    if (pKey.startsWith('item:')) continue;
    const pTrunc = /(?:…|\.{3})$/.test(pKey);
    if (!keyTrunc && !pTrunc) continue;
    const pBase = pKey.replace(/(?:…|\.{3})$/, '').trim();
    const minLen = Math.min(keyBase.length, pBase.length);
    if (minLen < 24) continue;
    if ((pTrunc && keyBase.startsWith(pBase)) || (keyTrunc && pBase.startsWith(keyBase))) {
      return i;
    }
  }
  return -1;
}

function filterDuplicateErrorSteps(steps, errorBanner) {
  if (!errorBanner || !Array.isArray(steps) || steps.length === 0) return steps;
  return steps.filter((step) => {
    if (step.kind !== 'error' && step.level !== 'error') return true;
    const body = step.normalizedError || step.fullText || step.label || '';
    return !errorBodiesMatch(body, errorBanner);
  });
}

/**
 * Strip inline Markdown syntax for single-line previews (no raw `**`, `` ` ``, `#`, or bullets).
 */
export function stripMarkdownInline(rawText, maxLen = 160) {
  let s = String(rawText || '');
  if (!s) return '';
  s = s
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLen > 0 && s.length > maxLen) {
    return `${s.slice(0, maxLen - 1)}…`;
  }
  return s;
}

/**
 * Clean a worker's live activity string (strip PowerShell prefix + Markdown asterisks).
 */
export function cleanActivityLine(rawText, maxLen = 140) {
  let s = String(rawText || '').trim();
  if (!s) return '';
  const m = s.match(/^(Running|Ran|Command started|Command done):\s*(.+)$/i);
  if (m) {
    const prefix = m[1];
    let body = m[2];
    let exitSuffix = '';
    const exitM = body.match(/(\s*\(exit\s+-?\d+\))\s*$/i);
    if (exitM) {
      exitSuffix = exitM[1];
      body = body.slice(0, -exitM[0].length);
    }
    const cleaned = stripShellWrapper(body).replace(/\s+/g, ' ').trim();
    const out = `${prefix}: ${cleaned}${exitSuffix}`;
    if (maxLen > 0 && out.length > maxLen) {
      return `${out.slice(0, maxLen - 1)}…`;
    }
    return out;
  }
  return stripMarkdownInline(s, maxLen);
}

/**
 * Render safe HTML-escaped lightweight Markdown (headings, fenced code blocks, lists, bold, inline code).
 */
function renderInlineMd(escapedLine) {
  let out = escapedLine;
  // Protect inline code spans first
  const codeSlots = [];
  out = out.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${code}</code>`);
    return `\u0000C${idx}\u0000`;
  });
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
  out = out.replace(/\u0000C(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || '');
  return out;
}

export function renderCleanMarkdown(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';

  const lines = text.split('\n');
  const blocks = [];
  let inCode = false;
  let codeLines = [];
  let listType = null; // 'ul' | 'ol'
  let listItems = [];
  let paraLines = [];

  const flushPara = () => {
    if (!paraLines.length) return;
    const html = paraLines.map((l) => renderInlineMd(escapeHtml(l))).join('<br />');
    blocks.push(`<p>${html}</p>`);
    paraLines = [];
  };

  const flushList = () => {
    if (!listItems.length) return;
    const tag = listType === 'ol' ? 'ol' : 'ul';
    blocks.push(`<${tag}>${listItems.map((it) => `<li>${it}</li>`).join('')}</${tag}>`);
    listItems = [];
    listType = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      if (inCode) {
        blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        codeLines = [];
        inCode = false;
      } else {
        flushPara();
        flushList();
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    if (!trimmed) {
      flushPara();
      flushList();
      continue;
    }

    const headingM = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingM) {
      flushPara();
      flushList();
      const lvl = headingM[1].length;
      blocks.push(`<h${lvl}>${renderInlineMd(escapeHtml(headingM[2]))}</h${lvl}>`);
      continue;
    }

    const olM = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (olM) {
      flushPara();
      if (listType && listType !== 'ol') flushList();
      listType = 'ol';
      listItems.push(renderInlineMd(escapeHtml(olM[1])));
      continue;
    }

    const ulM = trimmed.match(/^[-*+]\s+(.+)$/);
    if (ulM) {
      flushPara();
      if (listType && listType !== 'ul') flushList();
      listType = 'ul';
      listItems.push(renderInlineMd(escapeHtml(ulM[1])));
      continue;
    }

    flushList();
    paraLines.push(trimmed);
  }

  if (inCode && codeLines.length) {
    blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  flushPara();
  flushList();

  return blocks.join('');
}

/**
 * Extract readable task prompt without `buildInitialWorkerPrompt` markdown boilerplate.
 */
export function extractReadablePrompt(rawPrompt, fallbackTask = '', isResumed = false) {
  if (isResumed) return String(rawPrompt || '').trim();
  const cleanTask = String(fallbackTask || '').trim();
  if (cleanTask) return cleanTask;
  const raw = String(rawPrompt || '').trim();
  if (!raw) return '';
  const m = raw.match(/##\s*Instructions\s*\n([\s\S]*?)(?:\n##\s*Output Requirements|$)/i);
  if (m && m[1].trim()) return m[1].trim();
  return raw;
}

/**
 * Parse and deduplicate a worker's `recentEvents` slice into clean steps, thoughts, and active command.
 */
export function parseEventsToSteps(events = [], isRunningTurn = false) {
  const steps = [];
  const thoughts = [];
  const pendingCmds = []; // { rawKey, cmd, ts, stepIndex }

  for (const ev of events) {
    const raw = String(ev?.text || '').trim();
    if (!raw) continue;
    const ts = ev?.ts || '';

    // Skip low-signal lifecycle chatter in structured steps
    if (
      raw.startsWith('Thread started') ||
      raw === 'Turn started' ||
      raw.startsWith('Turn completed') ||
      raw.startsWith('Response (') ||
      raw.startsWith('Follow-up sent:')
    ) {
      continue;
    }

    // Reasoning / thought snippet
    const reasonM = raw.match(/^Reasoning:\s*(.+)$/i);
    if (reasonM) {
      const cleanThought = stripMarkdownInline(reasonM[1], 320);
      if (cleanThought && thoughts[thoughts.length - 1] !== cleanThought) {
        thoughts.push(cleanThought);
      }
      continue;
    }

    // Command started -> track for deduplication with Command done
    const cmdStartM = raw.match(/^Command started:\s*([\s\S]+)$/i);
    if (cmdStartM) {
      const cleaned = stripShellWrapper(cmdStartM[1]);
      const key = ev?.itemId ? `item:${ev.itemId}` : normalizeCommandKey(cleaned);
      pendingCmds.push({
        key,
        cmd: cleaned,
        ts,
        stepIndex: steps.length,
      });
      steps.push({
        kind: 'cmd',
        label: `$ ${cleaned}`,
        detail: '',
        ok: isRunningTurn ? null : false,
        ts,
        _pending: true,
        _cmd: cleaned,
      });
      continue;
    }

    // Command done -> merge into matching pending Command started row!
    const cmdDoneM = raw.match(/^Command done:\s*([\s\S]+?)(?:\s*\(exit\s+(-?\d+)\))?$/i);
    if (cmdDoneM) {
      const cleaned = stripShellWrapper(cmdDoneM[1]);
      const exitCode = cmdDoneM[2] !== undefined ? Number(cmdDoneM[2]) : 0;
      const ok = exitCode === 0;
      const key = ev?.itemId ? `item:${ev.itemId}` : normalizeCommandKey(cleaned);
      const matchIdx = findMatchingPendingCmdIndex(pendingCmds, key);
      if (matchIdx >= 0) {
        const p = pendingCmds.splice(matchIdx, 1)[0];
        const target = steps[p.stepIndex];
        if (target) {
          target.label = `Ran ${cleaned}`;
          target.detail = exitCode === 0 ? 'exit 0' : `exit ${exitCode}`;
          target.ok = ok;
          target._pending = false;
        }
      } else {
        steps.push({
          kind: 'cmd',
          label: `Ran ${cleaned}`,
          detail: exitCode === 0 ? 'exit 0' : `exit ${exitCode}`,
          ok,
          ts,
          _pending: false,
        });
      }
      continue;
    }

    // File change
    const fileM = raw.match(/^File change\s*\(([^)]*)\):\s*(.+)$/i);
    if (fileM) {
      steps.push({
        kind: 'edit',
        label: `Edited ${fileM[2]}`,
        detail: fileM[1] || '',
        ok: fileM[1] !== 'failed',
        ts,
      });
      continue;
    }

    // MCP tool call
    const mcpM = raw.match(/^MCP\s+([^:]+):\s*(.+)$/i);
    if (mcpM) {
      steps.push({
        kind: 'read',
        label: `MCP ${mcpM[1]}`,
        detail: mcpM[2],
        ok: !/fail|error/i.test(mcpM[2]),
        ts,
      });
      continue;
    }

    // Web search
    const searchM = raw.match(/^Web search:\s*(.+)$/i);
    if (searchM) {
      steps.push({
        kind: 'read',
        label: `Search: ${searchM[1]}`,
        detail: '',
        ok: true,
        ts,
      });
      continue;
    }

    // Runtime Notice (non-fatal amber/warn card — NOT an error state; preserve original newlines & indentation)
    const noticeM = raw.match(/^Notice:[ \t]*([\s\S]+)$/i);
    if (noticeM) {
      const body = noticeM[1].replace(/\r\n?/g, '\n').trimEnd();
      if (body.trim()) {
        const fullNoticeText = body.startsWith('\n') ? `Notice:${body}` : `Notice: ${body}`;
        steps.push({
          kind: 'notice',
          level: 'warn',
          label: fullNoticeText,
          fullText: fullNoticeText,
          detail: '',
          ok: true,
          ts,
        });
      }
      continue;
    }

    // Error events (deduplicated by normalized error body within the stream)
    const isErr =
      ev?.type === 'error' ||
      ev?.type === 'turn.failed' ||
      /^(Error|Execution error|Turn failed):/i.test(raw);
    if (isErr) {
      const normalizedError = normalizeErrorMessage(raw);
      const existingErr = steps.find(
        (s) =>
          s.kind === 'error' &&
          errorBodiesMatch(s.normalizedError || s.fullText || s.label, normalizedError || raw),
      );
      if (existingErr) {
        const prevBody = existingErr.normalizedError || '';
        if (
          normalizedError.length > prevBody.length &&
          !/(?:…|\.{3})\s*$/.test(normalizedError)
        ) {
          existingErr.label = stripMarkdownInline(raw, 160);
          existingErr.fullText = raw;
          existingErr.normalizedError = normalizedError;
          existingErr.ts = ts || existingErr.ts;
        }
      } else {
        steps.push({
          kind: 'error',
          level: 'error',
          label: stripMarkdownInline(raw, 160),
          fullText: raw,
          normalizedError,
          detail: '',
          ok: false,
          ts,
        });
      }
      continue;
    }

    // Checklist update
    if (raw.startsWith('Checklist')) {
      steps.push({
        kind: 'read',
        label: stripMarkdownInline(raw, 160),
        detail: '',
        ok: true,
        ts,
      });
    }
  }

  let liveCommand = null;
  if (isRunningTurn && pendingCmds.length > 0) {
    const lastPending = pendingCmds[pendingCmds.length - 1];
    liveCommand = {
      cmd: lastPending.cmd,
      ts: lastPending.ts,
    };
  } else if (!isRunningTurn && pendingCmds.length > 0) {
    // Preserve unfinished/interrupted commands on settled turns instead of dropping them
    for (const p of pendingCmds) {
      const target = steps[p.stepIndex];
      if (target && target._pending) {
        target.label = `$ ${p.cmd}`;
        target.detail = 'interrupted';
        target.ok = false;
        target.level = 'warn';
        target.interrupted = true;
        target._pending = false;
      }
    }
  }

  return {
    steps: steps.filter((s) => !s._pending),
    thoughts,
    liveCommand,
  };
}

/**
 * Partition `recentEvents` into per-turn buckets aligned with `turns[]` + optional active running turn.
 */
function partitionEventsByTurns(events, turns, hasActiveRunningTurn) {
  const totalBuckets = Math.max(1, turns.length + (hasActiveRunningTurn ? 1 : 0));
  const buckets = Array.from({ length: totalBuckets }, () => []);
  if (!Array.isArray(events) || events.length === 0) return buckets;

  if (turns.length === 0) {
    buckets[0] = events;
    return buckets;
  }

  const bounds = turns.map((tr) => ({
    start: Date.parse(tr.ts || '') || 0,
    end: Date.parse(tr.completedAt || '') || Number.MAX_SAFE_INTEGER,
  }));

  const isFollowupBoundary = (ev) =>
    ev?.type === 'followup' || /^Follow-up sent:/i.test(String(ev?.text || '').trim());
  const followupsCount = events.filter(isFollowupBoundary).length;
  let markerBucket = totalBuckets - 1 - followupsCount;
  let hasMarker = false;

  for (const ev of events) {
    if (isFollowupBoundary(ev)) {
      markerBucket = Math.min(totalBuckets - 1, Math.max(0, markerBucket + 1));
      hasMarker = true;
    }
    if (hasMarker) {
      buckets[markerBucket].push(ev);
      continue;
    }
    const tMs = Date.parse(ev.ts || '') || 0;
    let placed = false;
    for (let i = 0; i < bounds.length; i++) {
      if (tMs <= bounds[i].end) {
        buckets[i].push(ev);
        placed = true;
        break;
      }
    }
    if (!placed) {
      buckets[totalBuckets - 1].push(ev);
    }
  }
  return buckets;
}

/**
 * Build structured turn view-models for a worker to render in the Authentic Native Conversation Window.
 */
export function buildWorkerTurnsViewModel(plan, worker, st, locale, options = {}) {
  const effStatus = st?.status || (plan?.status === 'launched' ? 'pending' : plan?.status || 'pending');
  const isRunning = effStatus === 'running';
  const isStopping = effStatus === 'stopping';
  const hasActiveTurn = isRunning || isStopping;
  const turns = Array.isArray(st?.turns) ? st.turns : [];
  const events = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
  const files = Array.isArray(st?.changedFiles) ? st.changedFiles : [];
  const buckets = partitionEventsByTurns(events, turns, hasActiveTurn);
  const isGlobalView = Boolean(options?.isGlobalView);
  const hasResumableThread = Boolean(st?.threadId && !st?.sessionReclaimedAt);
  const buildInterruptedBanner = (shortTid) => {
    if (!isGlobalView && hasResumableThread) {
      return t(locale, 'feedInterruptedHint', { tid: shortTid });
    }
    if (isGlobalView && hasResumableThread) {
      return t(locale, 'feedInterruptedHintGlobal', { tid: shortTid });
    }
    if (st?.sessionReclaimedAt) {
      return t(locale, 'feedInterruptedHintReclaimed');
    }
    return t(locale, 'feedInterruptedHintNoThread');
  };
  const out = [];

  for (let i = 0; i < turns.length; i++) {
    const tr = turns[i];
    const isLast = i === turns.length - 1 && !hasActiveTurn;
    const { steps, thoughts } = parseEventsToSteps(buckets[i], false);
    const durTxt = formatDurationMs(tr.durationMs || st?.lastDurationMs || 0);
    const turnStatus = tr.status || (tr.error ? 'failed' : 'completed');

    let workedLabel = t(locale, 'feedWorkedFor', { dur: durTxt });
    if (turnStatus === 'failed') workedLabel = t(locale, 'feedFailedAfter', { dur: durTxt });
    else if (turnStatus === 'stopping') workedLabel = t(locale, 'statusStopping');
    else if (turnStatus === 'cancelled' || turnStatus === 'interrupted') {
      workedLabel = t(locale, 'feedStoppedAt', { dur: durTxt });
    }

    const shortTid = st?.threadId ? `${st.threadId.slice(0, 12)}…` : '—';
    const errorBanner =
      tr.error || (isLast && effStatus === 'failed' ? st?.error || st?.lastError : '') || '';
    const filteredSteps = filterDuplicateErrorSteps(steps, errorBanner);
    out.push({
      id: `${plan.id}:${worker.name}:t${tr.turnIndex || i + 1}`,
      status: turnStatus,
      ts: tr.ts || tr.completedAt || '',
      senderLabel: tr.resumed ? t(locale, 'feedSenderFollowup') : t(locale, 'feedSenderDispatch'),
      prompt: extractReadablePrompt(tr.prompt || tr.promptPreview, tr.resumed ? '' : worker.task, tr.resumed),
      isRunning: false,
      isStopping: false,
      workedLabel,
      steps: filteredSteps,
      thoughts,
      liveCommand: null,
      files: isLast ? files : [],
      errorBanner,
      interruptedBanner:
        isLast && (effStatus === 'cancelled' || effStatus === 'interrupted')
          ? buildInterruptedBanner(shortTid)
          : '',
      markdownHtml: renderCleanMarkdown(tr.response || (isLast ? st?.lastMessage : '') || ''),
    });
  }

  // Add active running/stopping turn (or legacy/initial turn when no turns[] have been recorded yet)
  if (hasActiveTurn || turns.length === 0) {
    const bucketIdx = hasActiveTurn ? turns.length : 0;
    const turnEvents = buckets[bucketIdx] || [];
    const { steps, thoughts, liveCommand: parsedLiveCmd } = parseEventsToSteps(turnEvents, hasActiveTurn);

    let liveCommand = parsedLiveCmd;
    if (hasActiveTurn && !liveCommand && st?.currentActivity && /^Running:\s*/i.test(st.currentActivity)) {
      const cmdRaw = st.currentActivity.replace(/^Running:\s*/i, '');
      liveCommand = { cmd: stripShellWrapper(cmdRaw), ts: st.updatedAt || '' };
    }

    // Determine prompt for the active turn
    let activePrompt = '';
    let isFollowup = turns.length > 0;
    if (isFollowup) {
      const fEv = [...turnEvents].reverse().find((e) => String(e.text || '').startsWith('Follow-up sent:'));
      activePrompt = fEv ? String(fEv.text).replace(/^Follow-up sent:\s*/i, '') : '';
    } else {
      activePrompt = String(worker.task || '').trim();
    }

    const startMs = Date.parse(turnEvents[0]?.ts || st?.updatedAt || plan?.launchedAt || '') || Date.now();
    const liveDurTxt = formatDurationMs(Math.max(1000, Date.now() - startMs));
    const shortTid = st?.threadId ? `${st.threadId.slice(0, 12)}…` : '—';
    const errorBanner =
      !hasActiveTurn && effStatus === 'failed' ? st?.error || st?.lastError || '' : '';
    const filteredSteps = filterDuplicateErrorSteps(steps, errorBanner);
    const liveTurnStatus = isRunning ? 'running' : isStopping ? 'stopping' : effStatus;

    out.push({
      id: `${plan.id}:${worker.name}:live${turns.length + 1}`,
      status: liveTurnStatus,
      ts: turnEvents[0]?.ts || st?.updatedAt || plan?.launchedAt || '',
      senderLabel: isFollowup ? t(locale, 'feedSenderFollowup') : t(locale, 'feedSenderDispatch'),
      prompt: activePrompt,
      isRunning,
      isStopping,
      workedLabel: isRunning
        ? t(locale, 'feedWorkingFor', { dur: liveDurTxt })
        : isStopping
          ? t(locale, 'statusStopping')
          : effStatus === 'failed'
            ? t(locale, 'feedFailedAfter', { dur: formatDurationMs(st?.lastDurationMs || 0) })
            : effStatus === 'cancelled' || effStatus === 'interrupted'
              ? t(locale, 'feedStoppedAt', { dur: formatDurationMs(st?.lastDurationMs || 0) })
              : effStatus === 'completed' || effStatus === 'waiting'
                ? t(locale, 'feedWorkedFor', { dur: formatDurationMs(st?.lastDurationMs || 0) })
                : t(locale, 'statusPending'),
      steps: filteredSteps,
      thoughts,
      liveCommand,
      files,
      errorBanner,
      interruptedBanner:
        !hasActiveTurn && (effStatus === 'cancelled' || effStatus === 'interrupted')
          ? buildInterruptedBanner(shortTid)
          : '',
      markdownHtml: renderCleanMarkdown(st?.lastMessage || ''),
    });
  }

  return out;
}

/**
 * Build cleaned, deduplicated compact log rows for `精简日志` mode.
 */
export function buildCompactLogEntries(planWorkers, targetWorkers, workerStates) {
  const rows = [];
  for (const w of targetWorkers) {
    const st = workerStates.find((x) => x.workerName === w.name);
    const events = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
    const isActive = st?.status === 'running' || st?.status === 'stopping';
    const pendingCmds = [];
    let turnFailEntries = [];

    const markPendingCmdsInterrupted = (suffix = 'interrupted') => {
      while (pendingCmds.length > 0) {
        const p = pendingCmds.shift();
        if (p?.entry) {
          p.entry.status = 'warn';
          p.entry.badge = '■';
          p.entry.interrupted = true;
          p.entry.text = `$ ${p.cmd} (${suffix})`;
        }
      }
    };

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const raw = String(ev?.text || '').trim();
      if (!raw) continue;
      const ts = ev?.ts || '';
      const tsMs = Date.parse(ts) || 0;

      if (raw === 'Turn started' || raw.startsWith('Follow-up sent:') || ev?.type === 'followup') {
        markPendingCmdsInterrupted('interrupted');
        turnFailEntries = [];
      }

      const startM = raw.match(/^Command started:\s*([\s\S]+)$/i);
      if (startM) {
        const cleaned = stripShellWrapper(startM[1]);
        const key = ev?.itemId ? `item:${ev.itemId}` : normalizeCommandKey(cleaned);
        const entry = {
          key: `${w.name}:${i}:${ts}`,
          workerName: w.name,
          ts,
          tsMs,
          seq: i,
          text: `$ ${cleaned}`,
          status: 'running',
          badge: '●',
        };
        pendingCmds.push({ key, cmd: cleaned, entry });
        rows.push(entry);
        continue;
      }

      const doneM = raw.match(/^Command done:\s*([\s\S]+?)(?:\s*\(exit\s+(-?\d+)\))?$/i);
      if (doneM) {
        const cleaned = stripShellWrapper(doneM[1]);
        const exitCode = doneM[2] !== undefined ? Number(doneM[2]) : 0;
        const key = ev?.itemId ? `item:${ev.itemId}` : normalizeCommandKey(cleaned);
        const matchIdx = findMatchingPendingCmdIndex(pendingCmds, key);
        if (matchIdx >= 0) {
          const existing = pendingCmds.splice(matchIdx, 1)[0].entry;
          existing.text = `Ran ${cleaned}`;
          existing.status = exitCode === 0 ? 'ok' : 'fail';
          existing.badge = exitCode === 0 ? '✓' : `✕ ${exitCode}`;
          existing.ts = ts || existing.ts;
          existing.tsMs = tsMs || existing.tsMs;
        } else {
          rows.push({
            key: `${w.name}:${i}:${ts}`,
            workerName: w.name,
            ts,
            tsMs,
            seq: i,
            text: `Ran ${cleaned}`,
            status: exitCode === 0 ? 'ok' : 'fail',
            badge: exitCode === 0 ? '✓' : `✕ ${exitCode}`,
          });
        }
        continue;
      }

      const isNotice = /^Notice:/i.test(raw);
      if (isNotice) {
        const fullNoticeText = raw.replace(/\r\n?/g, '\n').trimEnd();
        rows.push({
          key: `${w.name}:${i}:${ts}`,
          workerName: w.name,
          ts,
          tsMs,
          seq: i,
          text: fullNoticeText,
          status: 'warn',
          badge: '⚠',
        });
        continue;
      }

      const isFail =
        ev.type === 'error' || ev.type === 'turn.failed' || /^(Error|Execution error|Turn failed):/i.test(raw);
      if (isFail) {
        const normalizedErr = normalizeErrorMessage(raw);
        const existingFail = turnFailEntries.find((entry) =>
          errorBodiesMatch(entry._normalizedErr || entry.text, normalizedErr || raw),
        );
        if (existingFail) {
          if (
            normalizedErr.length > (existingFail._normalizedErr || '').length &&
            !/(?:…|\.{3})\s*$/.test(normalizedErr)
          ) {
            existingFail.text = cleanActivityLine(raw, 280);
            existingFail._normalizedErr = normalizedErr;
            existingFail.ts = ts || existingFail.ts;
            existingFail.tsMs = tsMs || existingFail.tsMs;
          }
          continue;
        }
        const failEntry = {
          key: `${w.name}:${i}:${ts}`,
          workerName: w.name,
          ts,
          tsMs,
          seq: i,
          text: cleanActivityLine(raw, 280),
          status: 'fail',
          badge: '✕',
          _normalizedErr: normalizedErr,
        };
        turnFailEntries.push(failEntry);
        rows.push(failEntry);
        continue;
      }

      const isDone = ev.type === 'turn.completed' || raw.startsWith('Turn completed');
      rows.push({
        key: `${w.name}:${i}:${ts}`,
        workerName: w.name,
        ts,
        tsMs,
        seq: i,
        text: cleanActivityLine(raw, 280),
        status: isDone ? 'ok' : 'info',
        badge: isDone ? '✓' : '·',
      });
    }

    if (!isActive && pendingCmds.length > 0) {
      const suffix = st?.status === 'completed' ? 'incomplete' : 'interrupted';
      markPendingCmdsInterrupted(suffix);
    }
  }

  rows.sort((a, b) => {
    const diff = a.tsMs - b.tsMs;
    return diff !== 0 ? diff : a.seq - b.seq;
  });
  return rows;
}
