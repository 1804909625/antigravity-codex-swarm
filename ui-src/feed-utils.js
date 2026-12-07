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
 * Render safe HTML-escaped Markdown with GFM tables, blockquotes, horizontal rules,
 * safe whitelisted links, fenced code blocks, headings (h1-h4), lists, and inline formatting.
 * Raw HTML is always escaped; unsafe link schemes (javascript:, data:, vbscript:, etc.)
 * are neutralized and rendered as plain escaped text.
 */
function isSafeLinkHref(escapedUrl) {
  const url = String(escapedUrl || '').trim();
  if (!url) return false;
  if (/[\u0000-\u001f\u007f\s"'<>]/.test(url)) return false;
  if (/&(?:quot|lt|gt|#0*34|#x0*22|#0*39|#x0*27|#0*60|#x0*3c|#0*62|#x0*3e);/i.test(url)) {
    return false;
  }
  return /^(?:https?:\/\/\S+|mailto:\S+|file:\/\/\/\S+)$/i.test(url);
}

function applyInlineEmphasis(str) {
  let out = str;
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
  return out;
}

function renderInlineMd(escapedLine) {
  let out = String(escapedLine || '').replace(/\u0000/g, '');
  const slots = [];
  const pushSlot = (html) => {
    const idx = slots.length;
    slots.push(html);
    return `\u0000S${idx}\u0000`;
  };

  // 1. Protect inline code spans first so link/emphasis regexes never touch code content
  out = out.replace(/`([^`]+)`/g, (_, code) => pushSlot(`<code>${code}</code>`));

  // 2. Whitelisted safe Markdown links [label](url) — unsafe schemes stay plain escaped text
  out = out.replace(
    /\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/g,
    (match, label, rawHref) => {
      if (!isSafeLinkHref(rawHref)) {
        return match;
      }
      const renderedLabel = applyInlineEmphasis(label);
      return pushSlot(
        `<a class="md-link" href="${rawHref}" target="_blank" rel="noopener noreferrer">${renderedLabel}</a>`,
      );
    },
  );

  // 3. Inline bold, italic, and strikethrough
  out = applyInlineEmphasis(out);

  // 4. Restore protected slots (loop handles code spans nested inside safe link labels)
  let guard = 0;
  while (/\u0000S\d+\u0000/.test(out) && guard < 4) {
    out = out.replace(/\u0000S(\d+)\u0000/g, (_, idx) => slots[Number(idx)] || '');
    guard++;
  }
  return out;
}

function isHorizontalRule(trimmed) {
  return /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(trimmed);
}

function splitTableRow(line) {
  let s = String(line || '').trim();
  if (!s) return [];
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line, expectedCols) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.includes('|')) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;
  if (expectedCols > 0 && cells.length !== expectedCols) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) aligns.push('center');
    else if (right) aligns.push('right');
    else if (left) aligns.push('left');
    else aligns.push('');
  }
  return aligns;
}

export function renderCleanMarkdown(rawText) {
  const text = String(rawText || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!text) return '';

  const lines = text.split('\n');
  const blocks = [];
  let inCode = false;
  let codeLines = [];
  let listType = null; // 'ul' | 'ol'
  let listItems = [];
  let paraLines = [];
  let quoteLines = [];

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

  const flushQuote = () => {
    if (!quoteLines.length) return;
    let start = 0;
    let end = quoteLines.length;
    while (start < end && !quoteLines[start].trim()) start++;
    while (end > start && !quoteLines[end - 1].trim()) end--;
    const slice = quoteLines.slice(start, end);
    quoteLines = [];
    if (!slice.length) return;
    const html = slice.map((l) => renderInlineMd(escapeHtml(l.trim()))).join('<br />');
    blocks.push(`<blockquote class="md-quote">${html}</blockquote>`);
  };

  const flushNonCode = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      if (inCode) {
        blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        codeLines = [];
        inCode = false;
      } else {
        flushNonCode();
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    if (!trimmed) {
      flushNonCode();
      continue;
    }

    // GFM Table: pipe-delimited header + alignment separator row + body rows
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const headerCells = splitTableRow(trimmed);
      const aligns =
        headerCells.length >= 1 ? parseTableSeparator(lines[i + 1], headerCells.length) : null;
      if (aligns) {
        flushNonCode();
        const bodyRows = [];
        let j = i + 2;
        while (j < lines.length) {
          const bTrim = lines[j].trim();
          if (
            !bTrim ||
            !bTrim.includes('|') ||
            bTrim.startsWith('```') ||
            /^#{1,4}\s+/.test(bTrim) ||
            /^>\s?/.test(bTrim)
          ) {
            break;
          }
          bodyRows.push(splitTableRow(bTrim));
          j++;
        }
        const alignAttr = (al) => (al ? ` style="text-align:${al}"` : '');
        const headHtml = `<thead><tr>${headerCells
          .map(
            (cell, cIdx) =>
              `<th${alignAttr(aligns[cIdx])}>${renderInlineMd(escapeHtml(cell))}</th>`,
          )
          .join('')}</tr></thead>`;
        const bodyHtml = `<tbody>${bodyRows
          .map(
            (row) =>
              `<tr>${headerCells
                .map(
                  (_, cIdx) =>
                    `<td${alignAttr(aligns[cIdx])}>${renderInlineMd(escapeHtml(row[cIdx] ?? ''))}</td>`,
                )
                .join('')}</tr>`,
          )
          .join('')}</tbody>`;
        blocks.push(
          `<div class="md-table-wrap"><table class="md-table">${headHtml}${bodyHtml}</table></div>`,
        );
        i = j - 1;
        continue;
      }
    }

    // Blockquotes: consecutive `> ...` lines
    const quoteM = line.match(/^\s*>\s?(.*)$/);
    if (quoteM) {
      flushPara();
      flushList();
      quoteLines.push(quoteM[1]);
      continue;
    }
    flushQuote();

    // Horizontal rules (check before unordered lists so `- - -` / `* * *` don't parse as list items)
    if (isHorizontalRule(trimmed)) {
      flushPara();
      flushList();
      blocks.push('<hr class="md-hr">');
      continue;
    }

    const headingM = trimmed.match(/^(#{1,4})\s+(.+)$/);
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
  flushNonCode();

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

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  const s = String(str || '');
  if (!s) return 0;
  if (utf8Encoder) return utf8Encoder.encode(s).length;
  return s.length;
}

function extractOutputTail(output, maxLen = 240) {
  const raw = String(output || '');
  if (!raw) return '';
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed) {
      return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
    }
  }
  return '';
}

function formatCommandPreview(cmd, maxLen = 240) {
  const single = String(cmd || '').replace(/\s+/g, ' ').trim();
  if (!single) return '';
  if (single.length <= maxLen) return single;
  const tailLen = Math.min(60, Math.floor((maxLen - 1) / 2));
  return `${single.slice(0, maxLen - tailLen - 1)}…${single.slice(-tailLen)}`;
}

function normalizeCommentaryForCompare(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function commentaryMatchesFinalResponse(commentaryText, finalResponseText) {
  const normFinal = normalizeCommentaryForCompare(finalResponseText);
  const normComm = normalizeCommentaryForCompare(commentaryText);
  if (!normFinal || !normComm) return false;
  if (normComm === normFinal) return true;

  const plainFinal = normalizeCommentaryForCompare(stripMarkdownInline(finalResponseText, 0));
  const plainComm = normalizeCommentaryForCompare(stripMarkdownInline(commentaryText, 0));
  if (plainComm && plainFinal && plainComm === plainFinal) return true;

  // Legacy truncated `Response (N chars): <prefix>…` or `...`
  if (/(?:…|\.{3})$/.test(normComm)) {
    const prefix = normComm.replace(/(?:…|\.{3})$/, '').trim();
    if (prefix.length >= 8 && (normFinal.startsWith(prefix) || plainFinal.startsWith(prefix))) {
      return true;
    }
  }

  // Backend truncated long agent_message (`... [truncated ...]`) vs full 40k turn.response
  const truncMarkerIdx = normComm.search(/\s*\.\.\.\s*\[truncated\b/i);
  if (truncMarkerIdx > 0) {
    const headPrefix = normComm.slice(0, truncMarkerIdx).trim();
    if (headPrefix.length >= 16 && normFinal.startsWith(headPrefix)) {
      return true;
    }
  }

  // Fallback for hard-capped long commentary matching head of longer turn.response
  if (normComm.length >= 1000 && normFinal.length > normComm.length) {
    const head = normComm.slice(0, normComm.length - 16).trim();
    if (head.length >= 500 && normFinal.startsWith(head)) {
      return true;
    }
  }
  return false;
}

function deduplicateTrailingCommentary(steps, responseText) {
  if (!responseText || !Array.isArray(steps) || steps.length === 0) return steps;
  let lastCommIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].kind === 'commentary') {
      lastCommIdx = i;
      break;
    }
  }
  if (lastCommIdx < 0) return steps;
  const candidate = steps[lastCommIdx];
  if (commentaryMatchesFinalResponse(candidate.fullText || candidate.label || '', responseText)) {
    return steps.filter((_, idx) => idx !== lastCommIdx);
  }
  return steps;
}

function parseCommandEventInfo(ev, raw) {
  const isStructuredCmd =
    ev?.itemType === 'command_execution' ||
    ev?.type === 'command_execution' ||
    (typeof ev?.command === 'string' && ev.command.trim().length > 0);
  const startM = raw.match(/^Command started:\s*([\s\S]+)$/i);
  const doneM = raw.match(/^Command done:\s*([\s\S]+?)(?:\s*\(exit\s+(-?\d+)\))?$/i);
  if (!isStructuredCmd && !startM && !doneM) return null;

  const rawCmdField = typeof ev?.command === 'string' && ev.command.trim() ? ev.command : '';
  const rawCmdFromText = doneM ? doneM[1] : startM ? startM[1] : '';
  const fullCmd = stripShellWrapper(rawCmdField || rawCmdFromText || raw);
  const previewCmd = formatCommandPreview(fullCmd, 240);

  let exitCode = null;
  if (ev?.exitCode !== undefined && ev?.exitCode !== null && ev?.exitCode !== '') {
    exitCode = Number(ev.exitCode);
  } else if (ev?.exit_code !== undefined && ev?.exit_code !== null && ev?.exit_code !== '') {
    exitCode = Number(ev.exit_code);
  } else if (doneM && doneM[2] !== undefined) {
    exitCode = Number(doneM[2]);
  }
  if (exitCode !== null && !Number.isFinite(exitCode)) exitCode = null;

  const rawStatus = String(ev?.status || '').trim().toLowerCase();
  const explicitlyRunning = rawStatus === 'in_progress' || rawStatus === 'running';
  const explicitlyTerminal =
    rawStatus === 'completed' ||
    rawStatus === 'failed' ||
    rawStatus === 'declined' ||
    rawStatus === 'cancelled' ||
    rawStatus === 'interrupted';
  const isCompleted =
    !explicitlyRunning &&
    (explicitlyTerminal ||
      ev?.type === 'item.completed' ||
      Boolean(doneM) ||
      exitCode !== null);

  let status = 'running';
  let ok = null;
  let detail = '';
  let interrupted = false;
  if (isCompleted) {
    if (rawStatus === 'interrupted' || rawStatus === 'cancelled') {
      status = 'interrupted';
      ok = false;
      detail = 'interrupted';
      interrupted = true;
    } else if (rawStatus === 'failed' || rawStatus === 'declined') {
      status = 'failed';
      ok = false;
      detail = exitCode !== null ? `exit ${exitCode}` : rawStatus;
    } else {
      const effExit = exitCode !== null ? exitCode : 0;
      exitCode = effExit;
      ok = effExit === 0;
      status = ok ? 'completed' : 'failed';
      detail = effExit === 0 ? 'exit 0' : `exit ${effExit}`;
    }
  }

  const output =
    typeof ev?.output === 'string'
      ? ev.output
      : typeof ev?.aggregated_output === 'string'
        ? ev.aggregated_output
        : '';
  const outputTail =
    typeof ev?.outputTail === 'string' && ev.outputTail
      ? ev.outputTail
      : extractOutputTail(output);
  const rawBytes = Number(ev?.outputBytes);
  const outputBytes =
    Number.isFinite(rawBytes) && rawBytes > 0 ? rawBytes : output ? utf8ByteLength(output) : 0;
  const outputTruncated = Boolean(ev?.outputTruncated);

  return {
    fullCmd,
    previewCmd,
    exitCode,
    status,
    running: !isCompleted,
    interrupted,
    ok,
    detail,
    output,
    outputTail,
    outputBytes,
    outputTruncated,
  };
}

function parseMcpTarget(targetStr) {
  const clean = String(targetStr || '').trim();
  if (!clean) return { server: '', tool: '' };
  const sepIdx = clean.search(/[./]/);
  if (sepIdx > 0) {
    return {
      server: clean.slice(0, sepIdx).trim(),
      tool: clean.slice(sepIdx + 1).trim(),
    };
  }
  return { server: clean, tool: '' };
}

/**
 * Parse and deduplicate a worker's events slice into chronological expandable steps,
 * thoughts (backward-compatible), and active liveCommand.
 */
export function parseEventsToSteps(events = [], isRunningTurn = false, options = {}) {
  const turnKey =
    options && options.turnKey !== undefined && options.turnKey !== null
      ? String(options.turnKey)
      : '0';
  const steps = [];
  const thoughts = [];
  const pendingCmds = []; // { key, cmd, ts, stepIndex }
  const stepIndexByItemKey = new Map(); // `${kind}:${itemId}` -> index in steps
  let stepCounter = 0;

  const makeStepKey = (kind, itemId) => {
    const idx = stepCounter++;
    return `${turnKey}:${itemId || `${kind}:${idx}`}`;
  };

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const raw = String(ev?.text || '').trim();
    const itemType = String(ev?.itemType || '').trim();
    const evType = String(ev?.type || '').trim();
    const itemId = ev?.itemId ? String(ev.itemId) : null;
    const ts = ev?.ts || '';

    const hasStructuredPayload = Boolean(
      itemType ||
        evType === 'agent_message' ||
        evType === 'command_execution' ||
        evType === 'error' ||
        evType === 'turn.failed' ||
        (typeof ev?.command === 'string' && ev.command.trim()) ||
        (typeof ev?.fullText === 'string' && ev.fullText.trim()) ||
        (typeof ev?.agentMessage === 'string' && ev.agentMessage.trim()) ||
        (Array.isArray(ev?.changes) && ev.changes.length > 0) ||
        (Array.isArray(ev?.items) && ev.items.length > 0) ||
        ev?.server ||
        ev?.tool,
    );
    if (!raw && !hasStructuredPayload) continue;

    // Skip low-signal lifecycle chatter in structured steps (do NOT skip agent_message / Response!)
    if (
      evType === 'thread.started' ||
      evType === 'turn.started' ||
      evType === 'turn.completed' ||
      evType === 'followup' ||
      raw.startsWith('Thread started') ||
      raw === 'Turn started' ||
      raw.startsWith('Turn completed') ||
      raw.startsWith('Follow-up sent:')
    ) {
      continue;
    }

    // 1. Reasoning / thinking (chronological expandable step + backward-compat thoughts[])
    const reasonM = raw.match(/^Reasoning:\s*([\s\S]+)$/i);
    if (itemType === 'reasoning' || evType === 'reasoning' || reasonM) {
      const fullText = String(
        (typeof ev?.fullText === 'string' && ev.fullText.trim() ? ev.fullText : '') ||
          (reasonM ? reasonM[1] : raw),
      ).trim();
      if (!fullText) continue;

      const cleanThought = stripMarkdownInline(fullText, 320);
      if (cleanThought && thoughts[thoughts.length - 1] !== cleanThought) {
        thoughts.push(cleanThought);
      }

      const preview = stripMarkdownInline(fullText, 160) || fullText.slice(0, 160);
      const mapKey = itemId ? `reasoning:${itemId}` : null;
      if (mapKey && stepIndexByItemKey.has(mapKey)) {
        const target = steps[stepIndexByItemKey.get(mapKey)];
        if (target) {
          target.label = preview;
          target.fullText = fullText;
          target.expandable = Boolean(fullText.length > 0);
          target.ts = target.ts || ts;
        }
      } else {
        const stepIdx = steps.length;
        steps.push({
          kind: 'reasoning',
          stepKey: makeStepKey('reasoning', itemId),
          itemId,
          label: preview,
          fullText,
          expandable: Boolean(fullText.length > 0),
          detail: '',
          ok: true,
          ts,
        });
        if (mapKey) stepIndexByItemKey.set(mapKey, stepIdx);
      }
      continue;
    }

    // 2. Intermediate / chronological agent_message commentary
    const respM = raw.match(/^Response\s*\((\d+)\s*chars?\):\s*([\s\S]*)$/i);
    if (evType === 'agent_message' || itemType === 'agent_message' || respM) {
      const structuredText =
        typeof ev?.fullText === 'string' && ev.fullText.trim()
          ? ev.fullText.trim()
          : typeof ev?.agentMessage === 'string' && ev.agentMessage.trim()
            ? ev.agentMessage.trim()
            : '';
      const fullText = structuredText || (respM ? respM[2].trim() : raw);
      if (!fullText) continue;

      const preview = stripMarkdownInline(fullText, 160) || fullText.slice(0, 160);
      const html = renderCleanMarkdown(fullText);
      const mapKey = itemId ? `commentary:${itemId}` : null;
      if (mapKey && stepIndexByItemKey.has(mapKey)) {
        const target = steps[stepIndexByItemKey.get(mapKey)];
        if (target) {
          target.label = preview;
          target.fullText = fullText;
          target.html = html;
          target.ts = target.ts || ts;
        }
      } else {
        const stepIdx = steps.length;
        steps.push({
          kind: 'commentary',
          stepKey: makeStepKey('commentary', itemId),
          itemId,
          label: preview,
          fullText,
          html,
          detail: '',
          ok: true,
          ts,
        });
        if (mapKey) stepIndexByItemKey.set(mapKey, stepIdx);
      }
      continue;
    }

    // 3. Command execution (structured upserted OR paired legacy Command started/done)
    const cmdInfo = parseCommandEventInfo(ev, raw);
    if (cmdInfo) {
      const key = itemId ? `item:${itemId}` : normalizeCommandKey(cmdInfo.previewCmd);
      const mapKey = itemId ? `cmd:${itemId}` : null;

      if (cmdInfo.running) {
        const existingPendingIdx = findMatchingPendingCmdIndex(pendingCmds, key);
        if (existingPendingIdx >= 0) {
          const p = pendingCmds[existingPendingIdx];
          const target = steps[p.stepIndex];
          if (target) {
            if (cmdInfo.fullCmd) {
              target.command = cmdInfo.fullCmd;
              target.label = `$ ${cmdInfo.previewCmd}`;
              p.cmd = cmdInfo.fullCmd;
            }
            if (cmdInfo.output) target.output = cmdInfo.output;
            if (cmdInfo.outputTail) target.outputTail = cmdInfo.outputTail;
            if (cmdInfo.outputBytes > 0) target.outputBytes = cmdInfo.outputBytes;
            target.outputTruncated = target.outputTruncated || cmdInfo.outputTruncated;
            target.ts = target.ts || ts;
          }
        } else {
          const stepIdx = steps.length;
          pendingCmds.push({
            key,
            cmd: cmdInfo.fullCmd,
            ts,
            stepIndex: stepIdx,
          });
          steps.push({
            kind: 'cmd',
            stepKey: makeStepKey('cmd', itemId),
            itemId,
            label: `$ ${cmdInfo.previewCmd}`,
            command: cmdInfo.fullCmd,
            output: cmdInfo.output,
            outputTail: cmdInfo.outputTail,
            outputBytes: cmdInfo.outputBytes,
            outputTruncated: cmdInfo.outputTruncated,
            exitCode: null,
            status: 'running',
            running: true,
            detail: '',
            ok: isRunningTurn ? null : false,
            ts,
          });
          if (mapKey) stepIndexByItemKey.set(mapKey, stepIdx);
        }
      } else {
        const matchIdx = findMatchingPendingCmdIndex(pendingCmds, key);
        const existingStepIdx =
          matchIdx >= 0
            ? pendingCmds.splice(matchIdx, 1)[0].stepIndex
            : mapKey && stepIndexByItemKey.has(mapKey)
              ? stepIndexByItemKey.get(mapKey)
              : -1;
        const label = cmdInfo.interrupted
          ? `$ ${cmdInfo.previewCmd}`
          : `Ran ${cmdInfo.previewCmd}`;
        if (existingStepIdx >= 0 && steps[existingStepIdx]) {
          const target = steps[existingStepIdx];
          target.label = label;
          target.command = cmdInfo.fullCmd || target.command;
          target.output = cmdInfo.output || target.output || '';
          target.outputTail = cmdInfo.outputTail || target.outputTail || '';
          target.outputBytes = cmdInfo.outputBytes || target.outputBytes || 0;
          target.outputTruncated = Boolean(cmdInfo.outputTruncated || target.outputTruncated);
          target.exitCode = cmdInfo.exitCode;
          target.status = cmdInfo.status;
          target.running = false;
          target.detail = cmdInfo.detail;
          target.ok = cmdInfo.ok;
          if (cmdInfo.interrupted) {
            target.interrupted = true;
            target.level = 'warn';
          }
          target.ts = target.ts || ts;
        } else {
          const stepIdx = steps.length;
          const stepObj = {
            kind: 'cmd',
            stepKey: makeStepKey('cmd', itemId),
            itemId,
            label,
            command: cmdInfo.fullCmd,
            output: cmdInfo.output,
            outputTail: cmdInfo.outputTail,
            outputBytes: cmdInfo.outputBytes,
            outputTruncated: cmdInfo.outputTruncated,
            exitCode: cmdInfo.exitCode,
            status: cmdInfo.status,
            running: false,
            detail: cmdInfo.detail,
            ok: cmdInfo.ok,
            ts,
          };
          if (cmdInfo.interrupted) {
            stepObj.interrupted = true;
            stepObj.level = 'warn';
          }
          steps.push(stepObj);
          if (mapKey) stepIndexByItemKey.set(mapKey, stepIdx);
        }
      }
      continue;
    }

    // 4. File change (`file_change` -> kind: 'file')
    const fileM = raw.match(/^File change\s*\(([^)]*)\):\s*(.+)$/i);
    const editedM = raw.match(/^Edited(?::|\s+)\s*(.+)$/i);
    if (itemType === 'file_change' || evType === 'file_change' || fileM || editedM) {
      const changes = Array.isArray(ev?.changes)
        ? ev.changes
            .map((c) => ({
              path: String(c?.path || '').trim(),
              kind: String(c?.kind || 'update').trim() || 'update',
            }))
            .filter((c) => c.path)
        : [];
      const statusText = String(ev?.status || (fileM ? fileM[1] : '') || '').trim();
      const label = fileM
        ? `Edited ${fileM[2]}`
        : editedM
          ? `Edited ${editedM[1]}`
          : changes.length > 0
            ? `Edited ${changes.map((c) => c.path).join(', ')}`
            : raw || 'Edited files';
      const ok = !/fail/i.test(statusText);
      const mapKey = itemId ? `file:${itemId}` : null;
      if (mapKey && stepIndexByItemKey.has(mapKey)) {
        const target = steps[stepIndexByItemKey.get(mapKey)];
        if (target) {
          target.label = label;
          target.changes = changes.length > 0 ? changes : target.changes;
          target.detail = statusText;
          target.ok = ok;
          target.ts = target.ts || ts;
        }
      } else {
        const stepIdx = steps.length;
        steps.push({
          kind: 'file',
          stepKey: makeStepKey('file', itemId),
          itemId,
          label,
          changes,
          detail: statusText,
          ok,
          ts,
        });
        if (mapKey) stepIndexByItemKey.set(mapKey, stepIdx);
      }
      continue;
    }

    // 5. MCP tool call (`mcp_tool_call` -> kind: 'mcp')
    const mcpSpaceM = raw.match(/^MCP\s+([^:]+):\s*(.+)$/i);
    const mcpColonM = raw.match(/^MCP:\s*([^\s(]+)(?:\s*\(([^)]+)\))?(?:\s*[-–:]\s*(.+))?$/i);
    if (itemType === 'mcp_tool_call' || evType === 'mcp_tool_call' || mcpSpaceM || mcpColonM) {
      const parsedFromText = mcpSpaceM
        ? parseMcpTarget(mcpSpaceM[1])
        : mcpColonM
          ? parseMcpTarget(mcpColonM[1])
          : { server: '', tool: '' };
      const server = String(ev?.server || parsedFromText.server || '').trim();
      const tool = String(ev?.tool || parsedFromText.tool || '').trim();
      const status = String(
        ev?.status || (mcpSpaceM ? mcpSpaceM[2] : mcpColonM ? mcpColonM[2] : '') || 'completed',
      ).trim();
      const error =
        typeof ev?.error === 'string'
          ? ev.error.trim()
          : ev?.error && typeof ev.error.message === 'string'
            ? ev.error.message.trim()
            : '';
      const ok = !error && !/fail|error/i.test(status);
      const targetName = server && tool ? `${server}.${tool}` : server || tool;
      const label = targetName ? `MCP ${targetName}` : stripMarkdownInline(raw, 160) || 'MCP tool';
      const detail = error || status;
      const mapKey = itemId ? `mcp:${itemId}` : null;
      if (mapKey && stepIndexByItemKey.has(mapKey)) {
        const target = steps[stepIndexByItemKey.get(mapKey)];
        if (target) {
          target.label = label;
          target.server = server;
          target.tool = tool;
          target.status = status;
          target.error = error;
          target.detail = detail;
          target.ok = ok;
          target.ts = target.ts || ts;
        }
      } else {
        const stepIdx = steps.length;
        steps.push({
          kind: 'mcp',
          stepKey: makeStepKey('mcp', itemId),
          itemId,
          label,
          server,
          tool,
          status,
          error,
          detail,
          ok,
          ts,
        });
        if (mapKey) stepIndexByItemKey.set(mapKey, stepIdx);
      }
      continue;
    }

    // 6. Todo / checklist (`todo_list` -> kind: 'plan')
    if (
      itemType === 'todo_list' ||
      evType === 'todo_list' ||
      /^Checklist\b/i.test(raw) ||
      /^Plan progress:/i.test(raw)
    ) {
      const items = Array.isArray(ev?.items)
        ? ev.items
            .map((it) => ({
              text: String(it?.text || '').trim(),
              completed: Boolean(it?.completed),
            }))
            .filter((it) => it.text)
        : [];
      const doneCount = items.filter((it) => it.completed).length;
      const label = raw
        ? stripMarkdownInline(raw, 160)
        : `Checklist (${doneCount}/${items.length})`;
      const mapKey = itemId ? `plan:${itemId}` : null;
      if (mapKey && stepIndexByItemKey.has(mapKey)) {
        const target = steps[stepIndexByItemKey.get(mapKey)];
        if (target) {
          target.label = label;
          target.items = items;
          target.ts = target.ts || ts;
        }
      } else {
        const stepIdx = steps.length;
        steps.push({
          kind: 'plan',
          stepKey: makeStepKey('plan', itemId),
          itemId,
          label,
          items,
          detail: '',
          ok: true,
          ts,
        });
        if (mapKey) stepIndexByItemKey.set(mapKey, stepIdx);
      }
      continue;
    }

    // 7. Web search
    const searchM = raw.match(/^Web search:\s*(.+)$/i);
    if (itemType === 'web_search' || searchM) {
      const query = searchM ? searchM[1] : String(ev?.query || raw);
      steps.push({
        kind: 'read',
        stepKey: makeStepKey('read', itemId),
        itemId,
        label: `Search: ${query}`,
        detail: '',
        ok: true,
        ts,
      });
      continue;
    }

    // 8. Runtime Notice (non-fatal amber/warn card — NOT an error state; preserve original newlines & indentation)
    const noticeM = raw.match(/^Notice:[ \t]*([\s\S]+)$/i);
    if (noticeM || (itemType === 'error' && raw)) {
      const body = (noticeM ? noticeM[1] : raw).replace(/\r\n?/g, '\n').trimEnd();
      if (body.trim()) {
        const fullNoticeText = noticeM
          ? body.startsWith('\n')
            ? `Notice:${body}`
            : `Notice: ${body}`
          : `Notice: ${body}`;
        steps.push({
          kind: 'notice',
          stepKey: makeStepKey('notice', itemId),
          itemId,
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

    // 9. Error events (deduplicated by normalized error body within the stream)
    const isErr =
      evType === 'error' ||
      evType === 'turn.failed' ||
      /^(Error|Execution error|Turn failed):/i.test(raw);
    if (isErr) {
      const errText = raw || String(ev?.error || 'Error');
      const normalizedError = normalizeErrorMessage(errText);
      const existingErr = steps.find(
        (s) =>
          s.kind === 'error' &&
          errorBodiesMatch(s.normalizedError || s.fullText || s.label, normalizedError || errText),
      );
      if (existingErr) {
        const prevBody = existingErr.normalizedError || '';
        if (
          normalizedError.length > prevBody.length &&
          !/(?:…|\.{3})\s*$/.test(normalizedError)
        ) {
          existingErr.label = stripMarkdownInline(errText, 160);
          existingErr.fullText = errText;
          existingErr.normalizedError = normalizedError;
          existingErr.ts = ts || existingErr.ts;
        }
      } else {
        steps.push({
          kind: 'error',
          stepKey: makeStepKey('error', itemId),
          itemId,
          level: 'error',
          label: stripMarkdownInline(errText, 160),
          fullText: errText,
          normalizedError,
          detail: '',
          ok: false,
          ts,
        });
      }
      continue;
    }
  }

  let liveCommand = null;
  if (isRunningTurn && pendingCmds.length > 0) {
    const lastPending = pendingCmds[pendingCmds.length - 1];
    const target = steps[lastPending.stepIndex];
    liveCommand = {
      cmd: lastPending.cmd,
      ts: lastPending.ts,
      outputTail: target?.outputTail || '',
    };
  } else if (!isRunningTurn && pendingCmds.length > 0) {
    // Preserve unfinished/interrupted commands on settled turns instead of dropping them
    for (const p of pendingCmds) {
      const target = steps[p.stepIndex];
      if (target && target.running) {
        target.label = `$ ${formatCommandPreview(p.cmd, 240)}`;
        target.detail = 'interrupted';
        target.status = 'interrupted';
        target.running = false;
        target.ok = false;
        target.level = 'warn';
        target.interrupted = true;
      }
    }
  }

  return {
    steps,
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
    const turnIdx = tr.turnIndex || i + 1;
    const turnEvents =
      Array.isArray(tr.events) && tr.events.length > 0 ? tr.events : buckets[i];
    const turnKey = `${worker.name}:t${turnIdx}`;
    const { steps, thoughts } = parseEventsToSteps(turnEvents, false, { turnKey });
    const durTxt = formatDurationMs(tr.durationMs || st?.lastDurationMs || 0);
    const turnStatus = tr.status || (tr.error ? 'failed' : 'completed');

    let workedLabel = t(locale, 'feedWorkedFor', { dur: durTxt });
    if (turnStatus === 'failed') workedLabel = t(locale, 'feedFailedAfter', { dur: durTxt });
    else if (turnStatus === 'stopping') workedLabel = t(locale, 'statusStopping');
    else if (turnStatus === 'cancelled' || turnStatus === 'interrupted') {
      workedLabel = t(locale, 'feedStoppedAt', { dur: durTxt });
    }

    const shortTid = st?.threadId ? `${st.threadId.slice(0, 12)}…` : '—';
    const responseText = tr.response || (isLast ? st?.lastMessage : '') || '';
    const errorBanner =
      tr.error || (isLast && effStatus === 'failed' ? st?.error || st?.lastError : '') || '';
    const filteredSteps = deduplicateTrailingCommentary(
      filterDuplicateErrorSteps(steps, errorBanner),
      responseText,
    );
    out.push({
      id: `${plan.id}:${worker.name}:t${turnIdx}`,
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
      markdownHtml: renderCleanMarkdown(responseText),
    });
  }

  // Add active running/stopping turn (or legacy/initial turn when no turns[] have been recorded yet)
  if (hasActiveTurn || turns.length === 0) {
    const bucketIdx = hasActiveTurn ? turns.length : 0;
    const turnEvents = buckets[bucketIdx] || [];
    const activeTurnIdx = turns.length + 1;
    const turnKey = `${worker.name}:t${activeTurnIdx}`;
    const { steps, thoughts, liveCommand: parsedLiveCmd } = parseEventsToSteps(
      turnEvents,
      hasActiveTurn,
      { turnKey },
    );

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
    const responseText = st?.lastMessage || '';
    const errorBanner =
      !hasActiveTurn && effStatus === 'failed' ? st?.error || st?.lastError || '' : '';
    const filteredSteps = deduplicateTrailingCommentary(
      filterDuplicateErrorSteps(steps, errorBanner),
      responseText,
    );
    const liveTurnStatus = isRunning ? 'running' : isStopping ? 'stopping' : effStatus;

    out.push({
      id: `${plan.id}:${worker.name}:live${activeTurnIdx}`,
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
      markdownHtml: renderCleanMarkdown(responseText),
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
    const recent = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
    const events =
      recent.length > 0
        ? recent
        : Array.isArray(st?.turns)
          ? st.turns.flatMap((tr) => (Array.isArray(tr?.events) ? tr.events : []))
          : [];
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
      if (!ev || typeof ev !== 'object') continue;
      const raw = String(ev?.text || '').trim();
      const itemType = String(ev?.itemType || '').trim();
      const evType = String(ev?.type || '').trim();
      const hasStructured = Boolean(
        itemType ||
          evType === 'agent_message' ||
          evType === 'command_execution' ||
          evType === 'error' ||
          evType === 'turn.failed' ||
          (typeof ev?.command === 'string' && ev.command.trim()) ||
          (typeof ev?.fullText === 'string' && ev.fullText.trim()) ||
          (typeof ev?.agentMessage === 'string' && ev.agentMessage.trim()),
      );
      if (!raw && !hasStructured) continue;
      const ts = ev?.ts || '';
      const tsMs = Date.parse(ts) || 0;

      if (raw === 'Turn started' || raw.startsWith('Follow-up sent:') || evType === 'followup') {
        markPendingCmdsInterrupted('interrupted');
        turnFailEntries = [];
      }

      const cmdInfo = parseCommandEventInfo(ev, raw);
      if (cmdInfo) {
        const cleaned = cmdInfo.previewCmd;
        const key = ev?.itemId ? `item:${ev.itemId}` : normalizeCommandKey(cleaned);
        if (cmdInfo.running) {
          const matchIdx = findMatchingPendingCmdIndex(pendingCmds, key);
          if (matchIdx >= 0) {
            const existing = pendingCmds[matchIdx].entry;
            existing.text = `$ ${cleaned}`;
            existing.ts = ts || existing.ts;
            existing.tsMs = tsMs || existing.tsMs;
          } else {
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
          }
        } else {
          const matchIdx = findMatchingPendingCmdIndex(pendingCmds, key);
          const status = cmdInfo.interrupted ? 'warn' : cmdInfo.ok ? 'ok' : 'fail';
          const badge = cmdInfo.interrupted
            ? '■'
            : cmdInfo.ok
              ? '✓'
              : cmdInfo.exitCode !== null
                ? `✕ ${cmdInfo.exitCode}`
                : '✕';
          const text = cmdInfo.interrupted ? `$ ${cleaned} (interrupted)` : `Ran ${cleaned}`;
          if (matchIdx >= 0) {
            const existing = pendingCmds.splice(matchIdx, 1)[0].entry;
            existing.text = text;
            existing.status = status;
            existing.badge = badge;
            if (cmdInfo.interrupted) existing.interrupted = true;
            existing.ts = ts || existing.ts;
            existing.tsMs = tsMs || existing.tsMs;
          } else {
            const entry = {
              key: `${w.name}:${i}:${ts}`,
              workerName: w.name,
              ts,
              tsMs,
              seq: i,
              text,
              status,
              badge,
            };
            if (cmdInfo.interrupted) entry.interrupted = true;
            rows.push(entry);
          }
        }
        continue;
      }

      if (evType === 'agent_message' || itemType === 'agent_message') {
        const previewSource = raw || ev?.fullText || ev?.agentMessage || '';
        const text = cleanActivityLine(previewSource, 280);
        if (text) {
          rows.push({
            key: `${w.name}:${i}:${ts}`,
            workerName: w.name,
            ts,
            tsMs,
            seq: i,
            text,
            status: 'info',
            badge: '·',
          });
        }
        continue;
      }

      if (itemType === 'reasoning' || evType === 'reasoning') {
        const previewSource = raw || (ev?.fullText ? `Reasoning: ${ev.fullText}` : '');
        const text = cleanActivityLine(previewSource, 280);
        if (text) {
          rows.push({
            key: `${w.name}:${i}:${ts}`,
            workerName: w.name,
            ts,
            tsMs,
            seq: i,
            text,
            status: 'info',
            badge: '·',
          });
        }
        continue;
      }

      const isNotice = /^Notice:/i.test(raw) || (itemType === 'error' && Boolean(raw));
      if (isNotice) {
        const fullNoticeText = /^Notice:/i.test(raw)
          ? raw.replace(/\r\n?/g, '\n').trimEnd()
          : `Notice: ${raw.replace(/\r\n?/g, '\n').trimEnd()}`;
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
        evType === 'error' || evType === 'turn.failed' || /^(Error|Execution error|Turn failed):/i.test(raw);
      if (isFail) {
        const errText = raw || String(ev?.error || 'Error');
        const normalizedErr = normalizeErrorMessage(errText);
        const existingFail = turnFailEntries.find((entry) =>
          errorBodiesMatch(entry._normalizedErr || entry.text, normalizedErr || errText),
        );
        if (existingFail) {
          if (
            normalizedErr.length > (existingFail._normalizedErr || '').length &&
            !/(?:…|\.{3})\s*$/.test(normalizedErr)
          ) {
            existingFail.text = cleanActivityLine(errText, 280);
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
          text: cleanActivityLine(errText, 280),
          status: 'fail',
          badge: '✕',
          _normalizedErr: normalizedErr,
        };
        turnFailEntries.push(failEntry);
        rows.push(failEntry);
        continue;
      }

      const isDone = evType === 'turn.completed' || raw.startsWith('Turn completed');
      const lineText = cleanActivityLine(raw || ev?.fullText || '', 280);
      if (!lineText) continue;
      rows.push({
        key: `${w.name}:${i}:${ts}`,
        workerName: w.name,
        ts,
        tsMs,
        seq: i,
        text: lineText,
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
