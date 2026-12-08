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

export const AGGREGATE_FEED_FILTER = '__all__';

/**
 * Resolve an aggregate or single-worker Feed filter against a plan's workers list.
 * Supports `AGGREGATE_FEED_FILTER` (`'__all__'`), explicit `'worker:<name>'` (so a literal worker
 * named `'all'` never collides with the aggregate view), and legacy plain worker names / `'all'`.
 */
export function resolveFeedTargetWorkers(workers = [], filter = AGGREGATE_FEED_FILTER) {
  const list = Array.isArray(workers) ? workers : [];
  if (!filter || filter === AGGREGATE_FEED_FILTER) {
    return { isAggregate: true, activeWorker: null, targetWorkers: list };
  }
  if (typeof filter === 'string' && filter.startsWith('worker:')) {
    const targetName = filter.slice('worker:'.length);
    const found = list.find((w) => w && w.name === targetName) || null;
    if (found) {
      return { isAggregate: false, activeWorker: found, targetWorkers: [found] };
    }
    return { isAggregate: true, activeWorker: null, targetWorkers: list };
  }
  if (filter === 'all') {
    return { isAggregate: true, activeWorker: null, targetWorkers: list };
  }
  const found = list.find((w) => w && w.name === filter) || null;
  if (found) {
    return { isAggregate: false, activeWorker: found, targetWorkers: [found] };
  }
  return { isAggregate: true, activeWorker: null, targetWorkers: list };
}

/**
 * Safely stringify error payloads (strings, Error objects, plain JSON objects) without ever
 * producing `[object Object]`.
 */
function stringifyErrorValue(val, fallback = '') {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') return val.trim() || fallback;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (typeof val === 'object') {
    if (typeof val.message === 'string' && val.message.trim()) {
      return val.message.trim();
    }
    if (typeof val.error === 'string' && val.error.trim()) {
      return val.error.trim();
    }
    if (
      val.error &&
      typeof val.error === 'object' &&
      typeof val.error.message === 'string' &&
      val.error.message.trim()
    ) {
      return val.error.message.trim();
    }
    try {
      const json = JSON.stringify(val);
      if (json && json !== '{}') return json;
    } catch {
      // Ignore circular structure errors
    }
  }
  const s = String(val).trim();
  return !s || s === '[object Object]' ? fallback : s;
}

/**
 * Normalize an error string by stripping leading Error:/Turn failed:/Execution error: prefixes
 * and collapsing/trimming whitespace for reliable cross-source deduplication.
 */
export function normalizeErrorMessage(raw) {
  let s = stringifyErrorValue(raw, '');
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
  // Preserve internal whitespace and the full command middle so distinct no-itemId parallel commands
  // never collide when their whitespace or middle segment differs.
  return String(cmd || '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

function findMatchingPendingCmdIndex(pendingList, key, opts = {}) {
  if (!key || !Array.isArray(pendingList) || pendingList.length === 0) return -1;
  // Pass 1: exact match on SDK itemId key or full unwrapped command string (prevents collisions)
  for (let i = pendingList.length - 1; i >= 0; i--) {
    if (pendingList[i].key === key) return i;
  }
  // Never fuzzy-match an explicit SDK itemId against a different itemId or text key
  if (key.startsWith('item:')) return -1;
  // Do not fuzzy-merge distinct running starts without itemId
  if (opts.allowPrefixFallback === false) return -1;
  // Pass 2: ellipsis-truncated prefix fallback ONLY when at least one side was end-truncated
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
    .replace(/(`{3,}|~{3,})[\s\S]*?\1/g, ' [code] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(doubleUnderscoreStrong, '$1$2')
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

// A standalone Python constructor has the same delimiters as strong emphasis.
// Require word boundaries and non-space content at both ends of the span.
const doubleUnderscoreStrong = /(^|[^_\w])__(?!init__|\s)([^_\n]*?[^_\s])__(?!\w)/g;

function applyInlineEmphasis(str) {
  let out = str;
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(doubleUnderscoreStrong, '$1<strong>$2</strong>');
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
  return out;
}

function parseOptionalLinkTitle(str, pos) {
  // Input `str` is already HTML-escaped (`"` -> `&quot;`, `<` -> `&lt;`, `>` -> `&gt;`, `&` -> `&amp;`).
  if (str.startsWith('&quot;', pos)) {
    let i = pos + 6;
    let title = '';
    while (i < str.length) {
      if (str[i] === '\\' && str.startsWith('&quot;', i + 1)) {
        title += '&quot;';
        i += 7;
        continue;
      }
      if (str.startsWith('&quot;', i)) {
        return { title, nextPos: i + 6 };
      }
      if (str[i] === '\n') return null;
      title += str[i];
      i++;
    }
    return null;
  }
  if (str[pos] === "'") {
    let i = pos + 1;
    let title = '';
    while (i < str.length) {
      if (str[i] === '\\' && str[i + 1] === "'") {
        title += "'";
        i += 2;
        continue;
      }
      if (str[i] === "'") {
        return { title, nextPos: i + 1 };
      }
      if (str[i] === '\n') return null;
      title += str[i];
      i++;
    }
    return null;
  }
  if (str[pos] === '(') {
    let i = pos + 1;
    let title = '';
    while (i < str.length) {
      if (str[i] === '\\' && (str[i + 1] === '(' || str[i + 1] === ')')) {
        title += str[i + 1];
        i += 2;
        continue;
      }
      if (str[i] === '(' || str[i] === '\n') return null;
      if (str[i] === ')') {
        return { title, nextPos: i + 1 };
      }
      title += str[i];
      i++;
    }
    return null;
  }
  return null;
}

function replaceSafeMarkdownLinks(str, pushSlot) {
  let res = '';
  let i = 0;
  while (i < str.length) {
    if (str[i] !== '[') {
      res += str[i++];
      continue;
    }
    let closeBracket = -1;
    for (let j = i + 1; j < str.length; j++) {
      if (str[j] === '[' || str[j] === '\n') break;
      if (str[j] === ']') {
        closeBracket = j;
        break;
      }
    }
    if (closeBracket <= i + 1 || str[closeBracket + 1] !== '(') {
      res += str[i++];
      continue;
    }
    const label = str.slice(i + 1, closeBracket);
    let p = closeBracket + 2;
    while (p < str.length && (str[p] === ' ' || str[p] === '\t')) p++;

    const urlStart = p;
    let parenDepth = 0;
    while (p < str.length) {
      const ch = str[p];
      if (ch === ' ' || ch === '\t' || ch === '\n') break;
      if (ch === '(') {
        parenDepth++;
        p++;
        continue;
      }
      if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth--;
        p++;
        continue;
      }
      p++;
    }
    const rawHref = str.slice(urlStart, p);
    if (parenDepth !== 0 || !rawHref) {
      res += str[i++];
      continue;
    }

    const wsStart = p;
    while (p < str.length && (str[p] === ' ' || str[p] === '\t')) p++;
    const hadWsAfterUrl = p > wsStart;

    let title = null;
    let closeParen = -1;
    if (str[p] === ')') {
      closeParen = p;
    } else if (hadWsAfterUrl) {
      const parsedTitle = parseOptionalLinkTitle(str, p);
      if (parsedTitle) {
        p = parsedTitle.nextPos;
        while (p < str.length && (str[p] === ' ' || str[p] === '\t')) p++;
        if (str[p] === ')') {
          title = parsedTitle.title;
          closeParen = p;
        }
      }
    }

    if (closeParen < 0) {
      res += str[i++];
      continue;
    }

    const fullMatch = str.slice(i, closeParen + 1);
    if (!isSafeLinkHref(rawHref)) {
      res += fullMatch;
      i = closeParen + 1;
      continue;
    }

    const renderedLabel = applyInlineEmphasis(label);
    const titleAttr =
      title !== null
        ? ` title="${title.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`
        : '';
    res += pushSlot(
      `<a class="md-link" href="${rawHref}"${titleAttr} target="_blank" rel="noopener noreferrer">${renderedLabel}</a>`,
    );
    i = closeParen + 1;
  }
  return res;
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

  // 2. Whitelisted safe Markdown links [label](url) / [label](url "title") — unsafe schemes stay plain escaped text
  out = replaceSafeMarkdownLinks(out, pushSlot);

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
  if (s.endsWith('|')) {
    let bsCount = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === '\\'; k--) bsCount++;
    if (bsCount % 2 === 0) {
      s = s.slice(0, -1);
    }
  }
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      let j = i;
      while (j < s.length && s[j] === '\\') j++;
      const runLen = j - i;
      if (j < s.length && s[j] === '|') {
        // Odd number of backslashes before `|` escapes the pipe; even number leaves `|` as cell boundary.
        if (runLen % 2 === 1) {
          cur += '\\'.repeat(runLen - 1) + '|';
          i = j;
        } else {
          cur += '\\'.repeat(runLen);
          i = j - 1;
        }
        continue;
      }
      cur += '\\'.repeat(runLen);
      i = j - 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isBlockStartInterruptingTable(trimmed) {
  if (!trimmed) return true;
  if (/^(?:`{3,}|~{3,})/.test(trimmed)) return true;
  if (/^#{1,6}(?:\s+|$)/.test(trimmed)) return true;
  if (/^>/.test(trimmed)) return true;
  if (isHorizontalRule(trimmed)) return true;
  if (/^[-*+]\s+/.test(trimmed)) return true;
  if (/^\d+[.)]\s+/.test(trimmed)) return true;
  return false;
}

function matchOpeningFence(trimmed) {
  const tickM = trimmed.match(/^(`{3,})([^`]*)$/);
  if (tickM) return { char: '`', len: tickM[1].length };
  const tildeM = trimmed.match(/^(~{3,})(.*)$/);
  if (tildeM) return { char: '~', len: tildeM[1].length };
  return null;
}

function isClosingFence(trimmed, fenceChar, fenceLen) {
  if (!trimmed || trimmed.length < fenceLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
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

export function renderCleanMarkdown(rawText, depth = 0) {
  const text = String(rawText || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!text) return '';

  const lines = text.split('\n');
  const blocks = [];
  let inCode = false;
  let fenceChar = '`';
  let fenceLen = 3;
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
    const innerHtml =
      depth < 6
        ? renderCleanMarkdown(slice.join('\n'), depth + 1)
        : slice.map((l) => renderInlineMd(escapeHtml(l.trim()))).join('<br />');
    if (innerHtml) {
      blocks.push(`<blockquote class="md-quote">${innerHtml}</blockquote>`);
    }
  };

  const flushNonCode = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (inCode) {
      if (isClosingFence(trimmed, fenceChar, fenceLen)) {
        blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        codeLines = [];
        inCode = false;
      } else {
        codeLines.push(line);
      }
      continue;
    }

    const openFence = matchOpeningFence(trimmed);
    if (openFence) {
      flushNonCode();
      inCode = true;
      fenceChar = openFence.char;
      fenceLen = openFence.len;
      codeLines = [];
      continue;
    }

    if (!trimmed) {
      flushNonCode();
      continue;
    }

    // GFM Table: pipe-delimited header + alignment separator row + body rows
    if (!trimmed.startsWith('>') && trimmed.includes('|') && i + 1 < lines.length) {
      const headerCells = splitTableRow(trimmed);
      const aligns =
        headerCells.length >= 1 ? parseTableSeparator(lines[i + 1], headerCells.length) : null;
      if (aligns) {
        flushNonCode();
        const bodyRows = [];
        let j = i + 2;
        while (j < lines.length) {
          const bTrim = lines[j].trim();
          if (isBlockStartInterruptingTable(bTrim)) {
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

    const headingM = trimmed.match(/^(#{1,6})\s+(.+)$/);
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

function normalizeCommentaryStrict(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

function normalizeCommentaryWhitespace(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function commentaryMatchesFinalResponse(candidateOrText, finalResponseText, finalItemId = null) {
  const step =
    candidateOrText && typeof candidateOrText === 'object'
      ? candidateOrText
      : { fullText: String(candidateOrText || '') };
  const stepItemId = step.itemId ? String(step.itemId).trim() : '';
  const targetItemId = finalItemId ? String(finalItemId).trim() : '';

  // Primary: when both sides carry SDK item IDs, exact identity is authoritative.
  if (stepItemId && targetItemId) {
    return stepItemId === targetItemId;
  }

  const rawComm = step.fullText || step.label || '';
  const strictFinal = normalizeCommentaryStrict(finalResponseText);
  const strictComm = normalizeCommentaryStrict(rawComm);
  if (!strictFinal || !strictComm) return false;

  // Strict raw text match — preserves full link URLs, fenced code contents, and endings.
  if (strictComm === strictFinal) return true;

  // Explicit truncation metadata ONLY (never guess truncation from length or author-typed `...`).
  const hasBackendTruncMarker = /\s*\.\.\.\s*\[truncated\b[^\]]*\]\s*$/i.test(strictComm);
  if (step.textTruncated === true || hasBackendTruncMarker) {
    let head = strictComm.replace(/\s*\.\.\.\s*\[truncated\b[^\]]*\]\s*$/i, '').trim();
    if (step.textTruncated === true && !hasBackendTruncMarker) {
      head = head.replace(/(?:…|\.{3})$/, '').trim();
    }
    if (head.length >= 16 && strictFinal.length > head.length && strictFinal.startsWith(head)) {
      return true;
    }
  }

  // Legacy `Response (N chars): <summary>` records (when no `fullText`/`agentMessage` was persisted)
  if (step.legacyResponseSummary === true) {
    const wsFinal = normalizeCommentaryWhitespace(finalResponseText);
    const wsComm = normalizeCommentaryWhitespace(rawComm);
    if (!wsComm || !wsFinal) return false;
    if (wsComm === wsFinal) return true;
    if (/(?:…|\.{3})$/.test(wsComm)) {
      const prefix = wsComm.replace(/(?:…|\.{3})$/, '').trim();
      const declaredChars =
        typeof step.declaredChars === 'number' && Number.isFinite(step.declaredChars)
          ? step.declaredChars
          : null;
      const provesTruncated = declaredChars === null || declaredChars > wsComm.length;
      if (
        provesTruncated &&
        prefix.length >= 16 &&
        wsFinal.length > prefix.length &&
        wsFinal.startsWith(prefix)
      ) {
        return true;
      }
    }
  }

  return false;
}

const SUBSTANTIVE_ACTION_STEP_KINDS = new Set(['cmd', 'file', 'mcp', 'plan', 'read']);

function deduplicateTrailingCommentary(steps, responseText, finalItemId = null, opts = {}) {
  if (!responseText || !Array.isArray(steps) || steps.length === 0) {
    return { steps, suppressedFinalResponse: false };
  }

  // When a turn ended in failure/error, ALWAYS keep completed agent_message commentary visible.
  // If responseText duplicates one of those preserved commentary steps, avoid double-rendering it.
  if (opts.isFailedTurn) {
    const duplicatedInSteps = steps.some(
      (s) => s.kind === 'commentary' && commentaryMatchesFinalResponse(s, responseText, finalItemId),
    );
    return { steps, suppressedFinalResponse: duplicatedInSteps };
  }

  let lastCommIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].kind === 'commentary') {
      lastCommIdx = i;
      break;
    }
  }
  if (lastCommIdx < 0) {
    return { steps, suppressedFinalResponse: false };
  }
  const candidate = steps[lastCommIdx];
  const exactItemIdMatch = Boolean(
    candidate.itemId &&
      finalItemId &&
      String(candidate.itemId).trim() === String(finalItemId).trim(),
  );
  const hasLaterActionStep = steps
    .slice(lastCommIdx + 1)
    .some((s) => SUBSTANTIVE_ACTION_STEP_KINDS.has(s.kind));

  if (
    (exactItemIdMatch || !hasLaterActionStep) &&
    commentaryMatchesFinalResponse(candidate, responseText, finalItemId)
  ) {
    return {
      steps: steps.filter((_, idx) => idx !== lastCommIdx),
      suppressedFinalResponse: false,
    };
  }
  return { steps, suppressedFinalResponse: false };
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

  const rawOutput =
    typeof ev?.output === 'string'
      ? ev.output
      : typeof ev?.aggregated_output === 'string'
        ? ev.aggregated_output
        : '';
  const outputTail =
    typeof ev?.outputTail === 'string' && ev.outputTail.trim()
      ? ev.outputTail
      : extractOutputTail(rawOutput);
  const output = rawOutput.trim()
    ? rawOutput
    : isCompleted && outputTail
      ? outputTail
      : rawOutput;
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
  const pendingSearchByQuery = new Map(); // normalized query -> stepIndex
  const stepSearchQueryByIdx = new Map(); // stepIndex -> normalized query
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
        evType === 'file_change' ||
        evType === 'mcp_tool_call' ||
        evType === 'todo_list' ||
        evType === 'plan' ||
        evType === 'web_search' ||
        evType === 'error' ||
        evType === 'turn.failed' ||
        (typeof ev?.command === 'string' && ev.command.trim()) ||
        (typeof ev?.fullText === 'string' && ev.fullText.trim()) ||
        (typeof ev?.agentMessage === 'string' && ev.agentMessage.trim()) ||
        (typeof ev?.query === 'string' && ev.query.trim()) ||
        (Array.isArray(ev?.changes) && ev.changes.length > 0) ||
        (Array.isArray(ev?.files) && ev.files.length > 0) ||
        (Array.isArray(ev?.items) && ev.items.length > 0) ||
        ev?.error != null ||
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

      const textTruncated = Boolean(ev?.textTruncated);
      const legacyResponseSummary = Boolean(!structuredText && respM);
      const declaredChars = respM
        ? Number(respM[1])
        : Number.isFinite(Number(ev?.messageChars))
          ? Number(ev.messageChars)
          : null;
      const preview = stripMarkdownInline(fullText, 160) || fullText.slice(0, 160);
      const html = renderCleanMarkdown(fullText);
      const mapKey = itemId ? `commentary:${itemId}` : null;
      if (mapKey && stepIndexByItemKey.has(mapKey)) {
        const target = steps[stepIndexByItemKey.get(mapKey)];
        if (target) {
          target.label = preview;
          target.fullText = fullText;
          target.html = html;
          target.textTruncated = textTruncated;
          target.legacyResponseSummary = legacyResponseSummary;
          target.declaredChars = declaredChars;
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
          textTruncated,
          legacyResponseSummary,
          declaredChars,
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
      const key = itemId ? `item:${itemId}` : normalizeCommandKey(cmdInfo.fullCmd);
      const mapKey = itemId ? `cmd:${itemId}` : null;

      if (cmdInfo.running) {
        const existingPendingIdx = findMatchingPendingCmdIndex(pendingCmds, key, {
          allowPrefixFallback: false,
        });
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
          const mergedOutput = cmdInfo.output || target.output || '';
          const mergedTail = cmdInfo.outputTail || target.outputTail || '';
          target.output = mergedOutput.trim() ? mergedOutput : mergedTail;
          target.outputTail = mergedTail;
          target.outputBytes =
            cmdInfo.outputBytes ||
            target.outputBytes ||
            (target.output ? utf8ByteLength(target.output) : 0);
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
          const finalOutput = cmdInfo.output.trim()
            ? cmdInfo.output
            : cmdInfo.outputTail || '';
          const stepObj = {
            kind: 'cmd',
            stepKey: makeStepKey('cmd', itemId),
            itemId,
            label,
            command: cmdInfo.fullCmd,
            output: finalOutput,
            outputTail: cmdInfo.outputTail,
            outputBytes:
              cmdInfo.outputBytes || (finalOutput ? utf8ByteLength(finalOutput) : 0),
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
      const error = stringifyErrorValue(ev?.error, '');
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

    // 6. Todo / checklist (`todo_list` / `plan` -> kind: 'plan')
    if (
      itemType === 'todo_list' ||
      evType === 'todo_list' ||
      itemType === 'plan' ||
      evType === 'plan' ||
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

    // 7. Web search (deduplicate paired start/update/complete so search never renders double cards)
    const searchM = raw.match(/^(?:Web search|Search):\s*(.+)$/i);
    if (itemType === 'web_search' || evType === 'web_search' || searchM) {
      const query = String((searchM ? searchM[1] : '') || ev?.query || raw || '').trim();
      if (!query && !itemId) continue;
      const label = query ? `Search: ${query}` : 'Search';
      const rawStatus = String(ev?.status || '').trim().toLowerCase();
      const isSearchRunning =
        rawStatus === 'in_progress' ||
        rawStatus === 'running' ||
        (evType === 'item.started' && rawStatus !== 'completed' && rawStatus !== 'failed');
      const ok = rawStatus !== 'failed';
      const mapKey = itemId ? `read:${itemId}` : null;
      const normQuery = query ? query.replace(/\s+/g, ' ').trim().toLowerCase() : '';

      let targetIdx = -1;
      if (mapKey && stepIndexByItemKey.has(mapKey)) {
        targetIdx = stepIndexByItemKey.get(mapKey);
      } else if (normQuery && pendingSearchByQuery.has(normQuery)) {
        targetIdx = pendingSearchByQuery.get(normQuery);
        if (!isSearchRunning) pendingSearchByQuery.delete(normQuery);
      } else if (
        !itemId &&
        normQuery &&
        steps.length > 0 &&
        steps[steps.length - 1].kind === 'read' &&
        stepSearchQueryByIdx.get(steps.length - 1) === normQuery
      ) {
        targetIdx = steps.length - 1;
      }

      if (targetIdx >= 0 && steps[targetIdx]) {
        const target = steps[targetIdx];
        target.label = label;
        target.query = query;
        target.running = isSearchRunning;
        target.ok = ok;
        target.ts = target.ts || ts;
        if (normQuery) stepSearchQueryByIdx.set(targetIdx, normQuery);
      } else {
        const stepIdx = steps.length;
        steps.push({
          kind: 'read',
          stepKey: makeStepKey('read', itemId),
          itemId,
          label,
          query,
          running: isSearchRunning,
          detail: '',
          ok,
          ts,
        });
        if (mapKey) stepIndexByItemKey.set(mapKey, stepIdx);
        if (normQuery) {
          stepSearchQueryByIdx.set(stepIdx, normQuery);
          if (isSearchRunning) pendingSearchByQuery.set(normQuery, stepIdx);
        }
      }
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
      const errText =
        raw || stringifyErrorValue(ev?.error, '') || stringifyErrorValue(ev?.message, 'Error');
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
export function buildWorkerTurnsViewModel(plan, worker, st, locale) {
  const effStatus = st?.status || (plan?.status === 'launched' ? 'pending' : plan?.status || 'pending');
  const isRunning = effStatus === 'running';
  const isStopping = effStatus === 'stopping';
  const hasActiveTurn = isRunning || isStopping;
  const turns = Array.isArray(st?.turns) ? st.turns : [];
  const events = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
  const files = Array.isArray(st?.changedFiles) ? st.changedFiles : [];
  const buckets = partitionEventsByTurns(events, turns, hasActiveTurn);
  const hasResumableThread = Boolean(st?.threadId && !st?.sessionReclaimedAt);
  const buildInterruptedBanner = (shortTid) => {
    if (hasResumableThread) {
      return t(locale, 'feedInterruptedHint', { tid: shortTid });
    }
    if (st?.sessionReclaimedAt) {
      return t(locale, 'feedInterruptedHintReclaimed');
    }
    return t(locale, 'feedInterruptedHintNoThread');
  };
  const out = [];

  const priorItemIds = new Set();
  const priorNormalizedResponses = new Set();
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
    const isFailedTurn = turnStatus === 'failed';

    let workedLabel = t(locale, 'feedWorkedFor', { dur: durTxt });
    if (turnStatus === 'failed') workedLabel = t(locale, 'feedFailedAfter', { dur: durTxt });
    else if (turnStatus === 'stopping') workedLabel = t(locale, 'statusStopping');
    else if (turnStatus === 'cancelled' || turnStatus === 'interrupted') {
      workedLabel = t(locale, 'feedStoppedAt', { dur: durTxt });
    }

    const shortTid = st?.threadId ? `${st.threadId.slice(0, 12)}…` : '—';
    const responseText = tr.response || (isLast ? st?.lastMessage : '') || '';
    const turnFinalItemId =
      tr.finalItemId ||
      tr.responseItemId ||
      (isLast &&
      st?.lastMessageItemId &&
      (!tr.response ||
        normalizeCommentaryStrict(tr.response) === normalizeCommentaryStrict(st?.lastMessage))
        ? st.lastMessageItemId
        : null) ||
      null;
    if (turnFinalItemId) priorItemIds.add(String(turnFinalItemId).trim());
    if (tr.response) priorNormalizedResponses.add(normalizeCommentaryStrict(tr.response));
    for (const ev of turnEvents || []) {
      if (ev?.itemId) priorItemIds.add(String(ev.itemId).trim());
    }

    const errorBanner = stringifyErrorValue(
      tr.error || (isLast && effStatus === 'failed' ? st?.error || st?.lastError : ''),
      '',
    );
    const { steps: filteredSteps, suppressedFinalResponse } = deduplicateTrailingCommentary(
      filterDuplicateErrorSteps(steps, errorBanner),
      responseText,
      turnFinalItemId,
      { isFailedTurn },
    );
    const effectiveResponseText = suppressedFinalResponse ? '' : responseText;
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
      markdownHtml: renderCleanMarkdown(effectiveResponseText),
    });
  }

  // Add active running/stopping turn (or legacy/initial turn when no turns[] have been recorded yet)
  if (hasActiveTurn || turns.length === 0) {
    const bucketIdx = hasActiveTurn ? turns.length : 0;
    const turnEvents = buckets[bucketIdx] || [];
    const lastArchivedTurnIdx =
      turns.length > 0 ? Number(turns[turns.length - 1]?.turnIndex) || turns.length : 0;
    const activeTurnIdx = Math.max(turns.length, lastArchivedTurnIdx) + 1;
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
    const isFollowup = turns.length > 0;
    if (isFollowup) {
      const fEv = [...turnEvents].reverse().find((e) => String(e.text || '').startsWith('Follow-up sent:'));
      activePrompt = fEv ? String(fEv.text).replace(/^Follow-up sent:\s*/i, '') : '';
    } else {
      activePrompt = String(worker.task || '').trim();
    }

    const startMs = Date.parse(turnEvents[0]?.ts || st?.updatedAt || plan?.launchedAt || '') || Date.now();
    const liveDurTxt = formatDurationMs(Math.max(1000, Date.now() - startMs));
    const shortTid = st?.threadId ? `${st.threadId.slice(0, 12)}…` : '—';

    // U6: Never attach a previous archived turn's stale lastMessage to a freshly started active turn.
    const rawLastMsg = typeof st?.lastMessage === 'string' ? st.lastMessage : '';
    const normLastMsg = normalizeCommentaryStrict(rawLastMsg);
    const lastMsgItemId = st?.lastMessageItemId ? String(st.lastMessageItemId).trim() : null;
    const currentTurnEventItemIds = new Set();
    for (const ev of turnEvents) {
      if (ev?.itemId) currentTurnEventItemIds.add(String(ev.itemId).trim());
    }
    const currentTurnCommentaries = steps.filter((s) => s.kind === 'commentary');
    const lastMessageBelongsToActiveTurn = (() => {
      if (!normLastMsg) return false;
      if (turns.length === 0) return true;
      if (st?.lastMessageTurnIndex !== undefined && st?.lastMessageTurnIndex !== null) {
        return Number(st.lastMessageTurnIndex) === activeTurnIdx;
      }
      if (lastMsgItemId && currentTurnEventItemIds.has(lastMsgItemId)) {
        return true;
      }
      if (lastMsgItemId && priorItemIds.has(lastMsgItemId)) {
        return false;
      }
      if (
        currentTurnCommentaries.some((s) =>
          commentaryMatchesFinalResponse(s, rawLastMsg, lastMsgItemId),
        )
      ) {
        return true;
      }
      if (priorNormalizedResponses.has(normLastMsg)) {
        return false;
      }
      if (currentTurnCommentaries.length > 0) {
        return true;
      }
      if (
        hasActiveTurn &&
        lastMsgItemId &&
        /^(?:Writing response|Response ready)/i.test(String(st?.currentActivity || '').trim())
      ) {
        return true;
      }
      return false;
    })();

    const responseText = lastMessageBelongsToActiveTurn ? rawLastMsg : '';
    const activeFinalItemId = lastMessageBelongsToActiveTurn ? lastMsgItemId : null;
    const errorBanner = stringifyErrorValue(
      !hasActiveTurn && effStatus === 'failed' ? st?.error || st?.lastError : '',
      '',
    );
    const liveTurnStatus = isRunning ? 'running' : isStopping ? 'stopping' : effStatus;
    const isFailedTurn = liveTurnStatus === 'failed' || Boolean(errorBanner);
    const { steps: filteredSteps, suppressedFinalResponse } = deduplicateTrailingCommentary(
      filterDuplicateErrorSteps(steps, errorBanner),
      responseText,
      activeFinalItemId,
      { isFailedTurn },
    );
    const effectiveResponseText = suppressedFinalResponse ? '' : responseText;

    out.push({
      id: `${plan.id}:${worker.name}:t${activeTurnIdx}`,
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
      markdownHtml: renderCleanMarkdown(effectiveResponseText),
    });
  }

  return out;
}

/**
 * Build cleaned, deduplicated compact log rows for `精简日志` mode.
 */
export function buildCompactLogEntries(planWorkers, targetWorkersOrFilter, workerStates) {
  const targetWorkers = Array.isArray(targetWorkersOrFilter)
    ? targetWorkersOrFilter
    : resolveFeedTargetWorkers(planWorkers, targetWorkersOrFilter).targetWorkers;
  const rows = [];
  for (const w of targetWorkers) {
    const st = (Array.isArray(workerStates) ? workerStates : []).find(
      (x) => x.workerName === w.name,
    );
    const recent = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
    const events =
      recent.length > 0
        ? recent
        : Array.isArray(st?.turns)
          ? st.turns.flatMap((tr) => (Array.isArray(tr?.events) ? tr.events : []))
          : [];
    const isActive = st?.status === 'running' || st?.status === 'stopping';
    const pendingCmds = [];
    const entryByItemKey = new Map();
    const pendingSearchByQuery = new Map();
    let lastSearchEntry = null;
    let lastSearchQuery = '';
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
      const itemId = ev?.itemId ? String(ev.itemId) : null;
      const hasStructured = Boolean(
        itemType ||
          evType === 'agent_message' ||
          evType === 'command_execution' ||
          evType === 'file_change' ||
          evType === 'mcp_tool_call' ||
          evType === 'todo_list' ||
          evType === 'plan' ||
          evType === 'web_search' ||
          evType === 'error' ||
          evType === 'turn.failed' ||
          (typeof ev?.command === 'string' && ev.command.trim()) ||
          (typeof ev?.fullText === 'string' && ev.fullText.trim()) ||
          (typeof ev?.agentMessage === 'string' && ev.agentMessage.trim()) ||
          (typeof ev?.query === 'string' && ev.query.trim()) ||
          (Array.isArray(ev?.changes) && ev.changes.length > 0) ||
          (Array.isArray(ev?.files) && ev.files.length > 0) ||
          (Array.isArray(ev?.items) && ev.items.length > 0) ||
          ev?.error != null ||
          ev?.server ||
          ev?.tool,
      );
      if (!raw && !hasStructured) continue;
      const ts = ev?.ts || '';
      const tsMs = Date.parse(ts) || 0;

      if (raw === 'Turn started' || raw.startsWith('Follow-up sent:') || evType === 'followup') {
        markPendingCmdsInterrupted('interrupted');
        pendingSearchByQuery.clear();
        lastSearchEntry = null;
        lastSearchQuery = '';
        turnFailEntries = [];
      }

      const cmdInfo = parseCommandEventInfo(ev, raw);
      if (cmdInfo) {
        const cleaned = cmdInfo.previewCmd;
        const key = itemId ? `item:${itemId}` : normalizeCommandKey(cmdInfo.fullCmd);
        if (cmdInfo.running) {
          const matchIdx = findMatchingPendingCmdIndex(pendingCmds, key, {
            allowPrefixFallback: false,
          });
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

      // Structured file_change compact log row (upserts by itemId)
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
        const fileList =
          changes.length > 0
            ? changes.map((c) => c.path)
            : Array.isArray(ev?.files)
              ? ev.files.map((f) => String(f || '').trim()).filter(Boolean)
              : [];
        const statusStr = String(ev?.status || (fileM ? fileM[1] : '') || '').trim().toLowerCase();
        const isRunningFile = statusStr === 'in_progress' || statusStr === 'running';
        const isFailFile = /fail|error/i.test(statusStr);
        const text = cleanActivityLine(
          fileM
            ? `Edited ${fileM[2]}`
            : editedM
              ? `Edited ${editedM[1]}`
              : fileList.length > 0
                ? `Edited ${fileList.join(', ')}`
                : raw || 'Edited files',
          280,
        );
        const status = isFailFile ? 'fail' : isRunningFile ? 'running' : 'ok';
        const badge = isFailFile ? '✕' : isRunningFile ? '●' : '✎';
        const mapKey = itemId ? `file:${itemId}` : null;
        if (mapKey && entryByItemKey.has(mapKey)) {
          const existing = entryByItemKey.get(mapKey);
          existing.text = text;
          existing.status = status;
          existing.badge = badge;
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
          if (mapKey) entryByItemKey.set(mapKey, entry);
          rows.push(entry);
        }
        continue;
      }

      // Structured mcp_tool_call compact log row (upserts by itemId)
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
        const statusStr = String(
          ev?.status || (mcpSpaceM ? mcpSpaceM[2] : mcpColonM ? mcpColonM[2] : '') || 'completed',
        ).trim();
        const errMsg = stringifyErrorValue(ev?.error, '');
        const isRunningMcp = /^(?:in_progress|running)$/i.test(statusStr);
        const isFailMcp = Boolean(errMsg) || /fail|error/i.test(statusStr);
        const targetName = server && tool ? `${server}.${tool}` : server || tool;
        const fallbackLine = targetName
          ? `MCP ${targetName}: ${statusStr}${errMsg ? ` (${errMsg})` : ''}`
          : `MCP tool: ${statusStr}`;
        const text = cleanActivityLine(raw || fallbackLine, 280);
        const status = isFailMcp ? 'fail' : isRunningMcp ? 'running' : 'ok';
        const badge = isFailMcp ? '✕' : isRunningMcp ? '●' : '✓';
        const mapKey = itemId ? `mcp:${itemId}` : null;
        if (mapKey && entryByItemKey.has(mapKey)) {
          const existing = entryByItemKey.get(mapKey);
          existing.text = text;
          existing.status = status;
          existing.badge = badge;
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
          if (mapKey) entryByItemKey.set(mapKey, entry);
          rows.push(entry);
        }
        continue;
      }

      // Structured todo_list / plan compact log row (upserts by itemId)
      if (
        itemType === 'todo_list' ||
        evType === 'todo_list' ||
        itemType === 'plan' ||
        evType === 'plan' ||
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
        const itemsSummary = items
          .slice(0, 3)
          .map((it) => `${it.completed ? '[x]' : '[ ]'} ${it.text}`)
          .join('; ');
        const fallbackLine = items.length
          ? `Checklist (${doneCount}/${items.length}): ${itemsSummary}`
          : 'Checklist (0/0)';
        const text = cleanActivityLine(raw || fallbackLine, 280);
        const allDone = items.length > 0 && doneCount === items.length;
        const status = allDone ? 'ok' : 'info';
        const badge = allDone ? '✓' : '·';
        const mapKey = itemId ? `plan:${itemId}` : null;
        if (mapKey && entryByItemKey.has(mapKey)) {
          const existing = entryByItemKey.get(mapKey);
          existing.text = text;
          existing.status = status;
          existing.badge = badge;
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
          if (mapKey) entryByItemKey.set(mapKey, entry);
          rows.push(entry);
        }
        continue;
      }

      // Structured web_search compact log row (deduplicates paired start/update/end)
      const searchM = raw.match(/^(?:Web search|Search):\s*(.+)$/i);
      if (itemType === 'web_search' || evType === 'web_search' || searchM) {
        const query = String((searchM ? searchM[1] : '') || ev?.query || raw || '').trim();
        if (!query && !itemId) continue;
        const rawStatus = String(ev?.status || '').trim().toLowerCase();
        const isRunningSearch =
          rawStatus === 'in_progress' ||
          rawStatus === 'running' ||
          (evType === 'item.started' && rawStatus !== 'completed' && rawStatus !== 'failed');
        const isFailSearch = rawStatus === 'failed';
        const text = cleanActivityLine(query ? `Search: ${query}` : 'Search', 280);
        const status = isFailSearch ? 'fail' : isRunningSearch ? 'running' : 'ok';
        const badge = isFailSearch ? '✕' : isRunningSearch ? '●' : '✓';
        const mapKey = itemId ? `search:${itemId}` : null;
        const normQuery = query ? query.replace(/\s+/g, ' ').trim().toLowerCase() : '';

        let existing = null;
        if (mapKey && entryByItemKey.has(mapKey)) {
          existing = entryByItemKey.get(mapKey);
        } else if (normQuery && pendingSearchByQuery.has(normQuery)) {
          existing = pendingSearchByQuery.get(normQuery);
          if (!isRunningSearch) pendingSearchByQuery.delete(normQuery);
        } else if (
          !itemId &&
          normQuery &&
          lastSearchEntry &&
          lastSearchQuery === normQuery &&
          rows[rows.length - 1] === lastSearchEntry
        ) {
          existing = lastSearchEntry;
        }

        if (existing) {
          existing.text = text;
          existing.status = status;
          existing.badge = badge;
          existing.ts = ts || existing.ts;
          existing.tsMs = tsMs || existing.tsMs;
          lastSearchEntry = existing;
          lastSearchQuery = normQuery;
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
          if (mapKey) entryByItemKey.set(mapKey, entry);
          if (isRunningSearch && normQuery) pendingSearchByQuery.set(normQuery, entry);
          lastSearchEntry = entry;
          lastSearchQuery = normQuery;
          rows.push(entry);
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
        const errText =
          raw || stringifyErrorValue(ev?.error, '') || stringifyErrorValue(ev?.message, 'Error');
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
