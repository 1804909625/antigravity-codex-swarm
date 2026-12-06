/**
 * Data cleaning, shell wrapper stripping, command deduplication, and XSS-safe Markdown
 * rendering for the Codex Swarm Live Feed / Native Conversation Window.
 */
import { escapeHtml } from './shared.js';
import { formatDurationMs, t } from './i18n.js';

/**
 * Strip noisy OS shell wrapper prefixes (Windows PowerShell, pwsh, cmd, bash) from command strings.
 */
export function stripShellWrapper(rawCmd) {
  let cmd = String(rawCmd || '').trim();
  if (!cmd) return '';

  // Remove PowerShell / pwsh wrapper: "C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command ...
  const psRe =
    /^(?:"[^"]*?(?:powershell|pwsh)(?:\.exe)?"|'[^']*?(?:powershell|pwsh)(?:\.exe)?'|\S*(?:powershell|pwsh)(?:\.exe)?)\s+(?:(?:-\w+(?:\s+(?:Bypass|RemoteSigned|Unrestricted|AllSigned|Hidden))?)\s+)*(?:-Command|-c)\s+/i;
  // Remove cmd.exe /c wrapper
  const cmdRe = /^(?:"[^"]*?cmd(?:\.exe)?"|\S*cmd(?:\.exe)?)\s+\/[ck]\s+/i;
  // Remove /bin/bash -lc or sh -c wrapper
  const shRe = /^(?:\/[\w/.-]*\/)?(?:bash|zsh|sh)\s+-[a-z]*c\s+/i;

  for (let pass = 0; pass < 2; pass++) {
    const prev = cmd;
    cmd = cmd.replace(psRe, '').replace(cmdRe, '').replace(shRe, '').trim();
    if (
      (cmd.startsWith('"') && cmd.endsWith('"') && cmd.length >= 2) ||
      (cmd.startsWith("'") && cmd.endsWith("'") && cmd.length >= 2)
    ) {
      const inner = cmd.slice(1, -1).trim();
      if (inner) cmd = inner;
    }
    if (cmd === prev) break;
  }

  return cmd.replace(/\\"/g, '"').trim();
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
    const cleaned = stripShellWrapper(body);
    s = `${prefix}: ${cleaned}${exitSuffix}`;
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
    const cmdStartM = raw.match(/^Command started:\s*(.+)$/i);
    if (cmdStartM) {
      const cleaned = stripShellWrapper(cmdStartM[1]);
      pendingCmds.push({
        key: cleaned.slice(0, 60),
        cmd: cleaned,
        ts,
        stepIndex: steps.length,
      });
      steps.push({
        kind: 'cmd',
        label: `$ ${cleaned}`,
        detail: '',
        ok: isRunningTurn ? null : true,
        ts,
        _pending: true,
        _cmd: cleaned,
      });
      continue;
    }

    // Command done -> merge into matching pending Command started row!
    const cmdDoneM = raw.match(/^Command done:\s*(.+?)(?:\s*\(exit\s+(-?\d+)\))?$/i);
    if (cmdDoneM) {
      const cleaned = stripShellWrapper(cmdDoneM[1]);
      const exitCode = cmdDoneM[2] !== undefined ? Number(cmdDoneM[2]) : 0;
      const ok = exitCode === 0;
      const key = cleaned.slice(0, 60);
      let matchIdx = -1;
      for (let i = pendingCmds.length - 1; i >= 0; i--) {
        if (pendingCmds[i].key === key || pendingCmds[i].cmd === cleaned) {
          matchIdx = i;
          break;
        }
      }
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

    // Checklist / notice / error
    const isErr = /^(Error|Execution error|Turn failed|Notice):/i.test(raw);
    if (isErr || raw.startsWith('Checklist')) {
      steps.push({
        kind: isErr ? 'cmd' : 'read',
        label: stripMarkdownInline(raw, 160),
        detail: '',
        ok: !isErr,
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
    // Remove the pending duplicate from completed steps list when promoted to live command card
    steps.splice(lastPending.stepIndex, 1);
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

  for (const ev of events) {
    const tMs = Date.parse(ev.ts || '') || 0;
    let placed = false;
    for (let i = 0; i < bounds.length; i++) {
      if (tMs <= bounds[i].end + 500) {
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
export function buildWorkerTurnsViewModel(plan, worker, st, locale) {
  const effStatus = st?.status || (plan?.status === 'launched' ? 'pending' : plan?.status || 'pending');
  const isRunning = effStatus === 'running';
  const turns = Array.isArray(st?.turns) ? st.turns : [];
  const events = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
  const files = Array.isArray(st?.changedFiles) ? st.changedFiles : [];
  const buckets = partitionEventsByTurns(events, turns, isRunning);
  const out = [];

  for (let i = 0; i < turns.length; i++) {
    const tr = turns[i];
    const isLast = i === turns.length - 1 && !isRunning;
    const { steps, thoughts } = parseEventsToSteps(buckets[i], false);
    const durTxt = formatDurationMs(tr.durationMs || st?.lastDurationMs || 0);
    const turnStatus = tr.status || (tr.error ? 'failed' : 'completed');

    let workedLabel = t(locale, 'feedWorkedFor', { dur: durTxt });
    if (turnStatus === 'failed') workedLabel = t(locale, 'feedFailedAfter', { dur: durTxt });
    else if (turnStatus === 'cancelled' || turnStatus === 'interrupted') {
      workedLabel = t(locale, 'feedStoppedAt', { dur: durTxt });
    }

    const shortTid = st?.threadId ? `${st.threadId.slice(0, 12)}…` : '—';
    out.push({
      id: `${plan.id}:${worker.name}:t${tr.turnIndex || i + 1}`,
      ts: tr.ts || tr.completedAt || '',
      senderLabel: tr.resumed ? t(locale, 'feedSenderFollowup') : t(locale, 'feedSenderDispatch'),
      prompt: extractReadablePrompt(tr.prompt || tr.promptPreview, tr.resumed ? '' : worker.task, tr.resumed),
      isRunning: false,
      workedLabel,
      steps,
      thoughts,
      liveCommand: null,
      files: isLast ? files : [],
      errorBanner: tr.error || (isLast && effStatus === 'failed' ? st?.error : '') || '',
      interruptedBanner:
        isLast && (effStatus === 'cancelled' || effStatus === 'interrupted')
          ? t(locale, 'feedInterruptedHint', { tid: shortTid })
          : '',
      markdownHtml: renderCleanMarkdown(tr.response || (isLast ? st?.lastMessage : '') || ''),
    });
  }

  // Add active running turn (or initial pending turn when no turns have completed yet)
  if (isRunning || turns.length === 0) {
    const bucketIdx = isRunning ? turns.length : 0;
    const turnEvents = buckets[bucketIdx] || [];
    const { steps, thoughts, liveCommand: parsedLiveCmd } = parseEventsToSteps(turnEvents, isRunning);

    let liveCommand = parsedLiveCmd;
    if (isRunning && !liveCommand && st?.currentActivity && /^Running:\s*/i.test(st.currentActivity)) {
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

    out.push({
      id: `${plan.id}:${worker.name}:live${turns.length + 1}`,
      ts: turnEvents[0]?.ts || st?.updatedAt || plan?.launchedAt || '',
      senderLabel: isFollowup ? t(locale, 'feedSenderFollowup') : t(locale, 'feedSenderDispatch'),
      prompt: activePrompt,
      isRunning,
      workedLabel: isRunning
        ? t(locale, 'feedWorkingFor', { dur: liveDurTxt })
        : effStatus === 'failed'
          ? t(locale, 'feedFailedAfter', { dur: formatDurationMs(st?.lastDurationMs || 0) })
          : effStatus === 'cancelled' || effStatus === 'interrupted'
            ? t(locale, 'feedStoppedAt', { dur: formatDurationMs(st?.lastDurationMs || 0) })
            : t(locale, 'statusPending'),
      steps,
      thoughts,
      liveCommand,
      files,
      errorBanner: !isRunning && effStatus === 'failed' ? st?.error || '' : '',
      interruptedBanner:
        !isRunning && (effStatus === 'cancelled' || effStatus === 'interrupted')
          ? t(locale, 'feedInterruptedHint', { tid: shortTid })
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
    const pendingByKey = new Map();

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const raw = String(ev?.text || '').trim();
      if (!raw) continue;
      const ts = ev?.ts || '';
      const tsMs = Date.parse(ts) || 0;

      const startM = raw.match(/^Command started:\s*(.+)$/i);
      if (startM) {
        const cleaned = stripShellWrapper(startM[1]);
        const key = cleaned.slice(0, 60);
        const entry = {
          key: `${w.name}:${i}:${ts}`,
          workerName: w.name,
          ts,
          tsMs,
          seq: i,
          text: `$ ${cleaned}`,
          status: st?.status === 'running' ? 'running' : 'ok',
          badge: st?.status === 'running' ? '●' : '✓',
        };
        pendingByKey.set(key, entry);
        rows.push(entry);
        continue;
      }

      const doneM = raw.match(/^Command done:\s*(.+?)(?:\s*\(exit\s+(-?\d+)\))?$/i);
      if (doneM) {
        const cleaned = stripShellWrapper(doneM[1]);
        const exitCode = doneM[2] !== undefined ? Number(doneM[2]) : 0;
        const key = cleaned.slice(0, 60);
        const existing = pendingByKey.get(key);
        if (existing) {
          pendingByKey.delete(key);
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

      const isFail =
        ev.type === 'error' || ev.type === 'turn.failed' || /^(Error|Execution error|Turn failed):/i.test(raw);
      const isDone = ev.type === 'turn.completed' || raw.startsWith('Turn completed');
      rows.push({
        key: `${w.name}:${i}:${ts}`,
        workerName: w.name,
        ts,
        tsMs,
        seq: i,
        text: cleanActivityLine(raw, 280),
        status: isFail ? 'fail' : isDone ? 'ok' : 'info',
        badge: isFail ? '✕' : isDone ? '✓' : '·',
      });
    }
  }

  rows.sort((a, b) => {
    const diff = a.tsMs - b.tsMs;
    return diff !== 0 ? diff : a.seq - b.seq;
  });
  return rows;
}
