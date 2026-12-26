import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  COORDINATOR_BEE_CFG,
  getWorkerAvatar,
  normalizeAvatarStatus,
  renderAvatarBadge,
  renderQueenBeeLogo,
} from './bee-avatars.js';
import {
  buildCompactLogEntries,
  buildWorkerTurnsViewModel,
  cleanActivityLine,
  renderCleanMarkdown,
  stripMarkdownInline,
} from './feed-utils.js';
import {
  formatByteSize,
  formatCompactTokens,
  formatDurationMs,
  formatEffortLabel,
  normalizeLocale,
  t,
  tPlural,
} from './i18n.js';
import {
  applyThemeToDocument,
  escapeHtml,
  formatSandboxLabel,
  formatWorkspaceLabel,
  formatWorkspaceTooltip,
  normalizePlanStatus,
} from './shared.js';

const app = new App({ name: 'Codex Swarm', version: '2.8.0' }, {});

const FEED_FILTER_ALL = '__all__';
function isFeedFilterAll(filterVal = state.boardFilter) {
  return !filterVal || filterVal === FEED_FILTER_ALL;
}

const WORKER_GUARDS = [
  { key: 'workerApiIdleTimeoutMin', values: [0, 5, 10, 20], unit: 'm', fallback: 10 },
  { key: 'workerLongRunWarnMin', values: [0, 15, 25, 45], unit: 'm', fallback: 25 },
  { key: 'workerContextAutoCompactPct', values: [0, 50, 60, 70], unit: '%', fallback: 60 },
  { key: 'workerContextBlockPct', values: [0, 80, 90, 95], unit: '%', fallback: 80 },
];

const SERVICE_TIER_LABELS = {
  default: 'serviceTierDefault',
  off: 'serviceTierOff',
  priority: 'serviceTierPriority',
  ultrafast: 'serviceTierUltrafast',
};

const CONVERSATION_OVERRIDABLE_KEYS = new Set([
  ...WORKER_GUARDS.map(({ key }) => key),
  'defaultApprovalMode',
  'modelSelectionMode',
  'defaultCodexModel',
  'defaultCodexEffort',
  'defaultCodexServiceTier',
  'agentAllowedModels',
  'agentModelEfforts',
]);

const TOGGLE_AUX_PANE_RESULT_SCHEMA = {
  safeParse: (data) => ({
    success: true,
    data: data && typeof data === 'object' ? data : {},
  }),
};

const state = {
  screen: 'home', // 'home' | 'settings'
  userPickedScreen: false,
  requestedTab: null,
  swarmSubView: 'overview', // 'overview' | 'feed' | 'workers' | 'graph'
  lastSwarmSubView: null,
  tasksOpen: false,
  boardFilter: FEED_FILTER_ALL, // FEED_FILTER_ALL | workerName
  boardMode: 'chat', // 'chat' | 'raw'
  expandedWorked: new Set(),
  expandedThoughts: new Set(),
  expandedStepKeys: new Set(),
  expandedRawRows: new Set(),
  expandedMembers: new Set(),
  overviewHistoryOpen: false,
  membersHistoryOpen: false,
  expandedHistoricalKeys: new Set(),
  archivingWorkers: new Set(),
  feedStickToBottom: true,
  feedViewKey: '',
  isProgrammaticFeedScroll: false,
  pendingSettingsModelScroll: false,
  openGroups: new Set(['__visible__']),
  stopAllArmedPlanId: null,
  stopSingleArmed: null, // `${planId}:${workerName}`
  resetOverridesArmed: false,
  reclaimOpen: false,
  reclaimPending: null, // null | 'safe' | 'dirty'
  isSidecar: false,
  surface: 'aux_pane',
  settingsScope: 'global', // 'global' | 'conversation'
  settingsScopeUserPicked: false,
  selectedPlanId: null,
  userPinnedOldPlan: false,
  newerActivePlanNotice: null, // { id, title } | null
  boundConversationId: null,
  lastObservedSidecarCid: null,
  lastSeenSidecarBootId: null,
  lastSeenSidecarRev: null,
  lastAppliedSidecarRev: null,
  pendingSidecarRev: null,
  sidecarRevRetryErrors: 0,
  boundPlanId: null,
  switchingContext: false,
  sawToolInput: false,
  toolInputHadPlanId: false,
  hostLocale: null,
  localeOverride: null,
  lastDashboardLocale: null,
  hasLoadedOnce: false,
  contextLoaded: false,
  loadingInitial: true,
  loadError: '',
  sidecarUnavailable: false,
  dashboard: null,
  followupDrafts: new Map(),
  sendingFollowups: new Set(),
  retryingWorkers: new Set(),
  retryingAutoWakePlans: new Set(),
  busy: false,
  reclaiming: false,
  codexRefreshing: false,
  autoSyncedLiveStatus: false,
  stoppingKeys: new Set(),
  pollTimer: null,
  consecutivePollErrors: 0,
  toasts: [],
  mounted: false,
  lastPlanIdForAutoExpand: null,
};

let activeSaveToken = 0;
let contextGen = 0;
let stopSingleArmTimer = null;

function bumpContextGeneration() {
  contextGen += 1;
  dashboardRequestId += 1;
  return contextGen;
}

function clearSingleStopArm({ rerender = false } = {}) {
  if (stopSingleArmTimer) {
    clearTimeout(stopSingleArmTimer);
    stopSingleArmTimer = null;
  }
  if (state.stopSingleArmed !== null) {
    state.stopSingleArmed = null;
    if (rerender && state.mounted && state.dashboard?.activePlan) {
      patchFeedSubView(false);
      patchMembersSubView();
    }
  }
}

function armSingleStop(singleStopKey) {
  if (stopSingleArmTimer) {
    clearTimeout(stopSingleArmTimer);
    stopSingleArmTimer = null;
  }
  state.stopSingleArmed = singleStopKey;
  stopSingleArmTimer = setTimeout(() => {
    stopSingleArmTimer = null;
    if (state.stopSingleArmed === singleStopKey) {
      state.stopSingleArmed = null;
      if (state.mounted && state.dashboard?.activePlan) {
        patchFeedSubView(false);
        patchMembersSubView();
      }
    }
  }, 4000);
}

const graphPhysics = {
  planId: null,
  seedOffset: 0.38,
  nodes: new Map(), // workerName -> { x, y, dragged, ring }
  layoutW: 0,
  layoutH: 0,
  hoveredName: null,
};

const MAX_ACTIVE_TOASTS = 2;
const TOAST_ICONS = { success: '✓', info: '●', warn: '!', error: '✕' };
const dom = {};
const stepPayloadByKey = new Map();
let feedScrollRaf1 = 0;
let feedScrollRaf2 = 0;
let feedScrollClearRaf = 0;
let lastProgrammaticScrollTop = 0;

function cancelScheduledFeedScroll() {
  if (feedScrollRaf1) {
    cancelAnimationFrame(feedScrollRaf1);
    feedScrollRaf1 = 0;
  }
  if (feedScrollRaf2) {
    cancelAnimationFrame(feedScrollRaf2);
    feedScrollRaf2 = 0;
  }
  if (feedScrollClearRaf) {
    cancelAnimationFrame(feedScrollClearRaf);
    feedScrollClearRaf = 0;
  }
  state.isProgrammaticFeedScroll = false;
}

function syncJumpLatestPill() {
  const el = dom.boardStream;
  const btn = dom.btnFeedJumpLatest;
  if (!el || !btn) return;
  if (state.feedStickToBottom) {
    btn.hidden = true;
    return;
  }
  const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
  const canScroll = el.scrollHeight > el.clientHeight + 36;
  btn.hidden = !(canScroll && dist > 36);
}

function scrollFeedToBottomNow() {
  const el = dom.boardStream;
  if (!el) return;
  state.isProgrammaticFeedScroll = true;
  el.scrollTop = el.scrollHeight;
  lastProgrammaticScrollTop = el.scrollTop;
  if (dom.btnFeedJumpLatest) dom.btnFeedJumpLatest.hidden = true;
  if (feedScrollClearRaf) cancelAnimationFrame(feedScrollClearRaf);
  feedScrollClearRaf = requestAnimationFrame(() => {
    feedScrollClearRaf = 0;
    state.isProgrammaticFeedScroll = false;
  });
}

function scheduleFeedScrollToBottom() {
  if (dom.btnFeedJumpLatest) dom.btnFeedJumpLatest.hidden = true;
  if (feedScrollRaf1) cancelAnimationFrame(feedScrollRaf1);
  if (feedScrollRaf2) cancelAnimationFrame(feedScrollRaf2);
  if (dom.boardStream && !dom.paneFeed?.hidden && !dom.screenHome?.hidden) {
    state.isProgrammaticFeedScroll = true;
    dom.boardStream.scrollTop = dom.boardStream.scrollHeight;
    lastProgrammaticScrollTop = dom.boardStream.scrollTop;
  }
  feedScrollRaf1 = requestAnimationFrame(() => {
    feedScrollRaf1 = 0;
    feedScrollRaf2 = requestAnimationFrame(() => {
      feedScrollRaf2 = 0;
      if (!state.feedStickToBottom) {
        state.isProgrammaticFeedScroll = false;
        return;
      }
      scrollFeedToBottomNow();
    });
  });
}

function requestFeedStickToBottom() {
  state.feedStickToBottom = true;
  if (dom.btnFeedJumpLatest) dom.btnFeedJumpLatest.hidden = true;
  scheduleFeedScrollToBottom();
}

function flashCopyButtonLabel(btn, copiedText, defaultText) {
  if (!btn) return;
  btn.textContent = copiedText;
  btn.classList.add('is-copied');
  if (btn._copyTimer) clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    btn._copyTimer = null;
    if (!btn.isConnected) return;
    btn.textContent = defaultText;
    btn.classList.remove('is-copied');
  }, 1400);
}

function scrollSelectedModelRowIntoView() {
  if (!state.mounted || state.screen !== 'settings' || dom.screenSettings?.hidden) return false;
  const list = dom.modelsGroupsList;
  if (!list || dom.modelsSurface?.hidden) return false;
  const s = getDisplayedSettings();
  let row = null;
  if (s?.defaultCodexModel) {
    const esc =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(s.defaultCodexModel)
        : s.defaultCodexModel;
    row = list.querySelector(`.model-row.is-selected[data-model-slug="${esc}"]`);
  }
  if (!row) {
    row = list.querySelector('.model-row.is-selected');
  }
  if (!row || row.closest('[inert]') || row.closest('[hidden]')) return false;
  const groupWrap = row.closest('.collapse-wrap');
  if (groupWrap && !groupWrap.classList.contains('is-open')) return false;
  if (typeof row.scrollIntoView === 'function') {
    row.scrollIntoView({ block: 'nearest' });
  }
  return true;
}

function fastTextHash(str) {
  const s = String(str ?? '');
  if (!s) return '0';
  let h1 = 2166136261;
  let h2 = 33554467;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619) >>> 0;
    h2 ^= c + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 2654435761) >>> 0;
  }
  return `${s.length}:${h1.toString(36)}:${h2.toString(36)}`;
}

function fingerprintEvents(evs) {
  if (!Array.isArray(evs) || evs.length === 0) return '0';
  let h1 = 2166136261;
  let h2 = 33554467;
  const feed = (val) => {
    const s = val == null ? '' : String(val);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 16777619) >>> 0;
      h2 ^= c + 31;
      h2 = Math.imul(h2, 2654435761) >>> 0;
    }
    h1 ^= 0x1e;
    h1 = Math.imul(h1, 16777619) >>> 0;
    h2 ^= 0x1e;
    h2 = Math.imul(h2, 2654435761) >>> 0;
  };

  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (!e) {
      feed('null');
      continue;
    }
    feed(i);
    feed(e.rev ?? '');
    feed(e.updatedAt || '');
    feed(e.completedAt || '');
    feed(e.ts || '');
    feed(e.type || '');
    feed(e.itemId || '');
    feed(e.status || '');
    feed(e.command || '');
    feed(e.exitCode ?? '');
    feed(e.outputBytes ?? '');
    feed(e.outputTruncated ? '1' : '0');
    feed(e.textTruncated ? '1' : '0');
    feed(e.text || '');
    feed(e.fullText || '');
    feed(e.output || '');
    feed(e.outputTail || '');
    feed(e.server || '');
    feed(e.tool || '');
    feed(e.query || '');
    if (e.error && typeof e.error === 'object') {
      try {
        feed(e.error.message || JSON.stringify(e.error));
      } catch {
        feed(String(e.error));
      }
    } else {
      feed(e.error || '');
    }
    if (Array.isArray(e.items)) {
      feed(`items:${e.items.length}`);
      for (let j = 0; j < e.items.length; j++) {
        const it = e.items[j];
        feed(it?.completed ? '1' : '0');
        feed(it?.text || '');
      }
    } else {
      feed('items:0');
    }
    if (Array.isArray(e.changes)) {
      feed(`changes:${e.changes.length}`);
      for (let j = 0; j < e.changes.length; j++) {
        const ch = e.changes[j];
        feed(ch?.kind || '');
        feed(ch?.path || '');
      }
    } else {
      feed('changes:0');
    }
  }
  return `${evs.length}:${h1.toString(36)}:${h2.toString(36)}`;
}

function getLocale() {
  if (state.localeOverride) return normalizeLocale(state.localeOverride);
  const settingsLocale =
    state.dashboard?.globalSettings?.locale || state.dashboard?.settings?.locale;
  if (settingsLocale) return normalizeLocale(settingsLocale);
  if (state.hostLocale) return normalizeLocale(state.hostLocale);
  return normalizeLocale(null);
}

function normalizeCid(raw) {
  const s = String(raw || '').trim();
  return s || null;
}

function isSidecarRuntime() {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.sidecar && typeof window.sidecar.fetch === 'function')
  );
}

function canJumpConversation() {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.sidecar?.ui && typeof window.sidecar.ui.toggleConversation === 'function')
  );
}

function jumpToConversation(cid) {
  const cleanCid = normalizeCid(cid);
  if (!cleanCid || !canJumpConversation()) return false;
  try {
    window.sidecar.ui.toggleConversation(cleanCid);
    return true;
  } catch {
    return false;
  }
}

async function callTool(name, args = {}) {
  if (state.isSidecar || isSidecarRuntime()) {
    const payload = { name, arguments: args || {} };
    if (state.boundConversationId) {
      payload.conversationId = state.boundConversationId;
    }
    const resp = await window.sidecar.fetch('/api/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp || typeof resp !== 'object') {
      throw new Error(`Invalid Sidecar response for ${name}`);
    }

    let rawText = '';
    let data = null;
    let parseErr = null;
    if (typeof resp.text === 'function') {
      try {
        rawText = await resp.text();
      } catch (err) {
        parseErr = err;
      }
      if (!parseErr && rawText && rawText.trim()) {
        try {
          data = JSON.parse(rawText);
        } catch (err) {
          parseErr = err;
        }
      }
    } else if (typeof resp.json === 'function') {
      try {
        data = await resp.json();
      } catch (err) {
        parseErr = err;
      }
    } else {
      throw new Error(`Unreadable Sidecar response for ${name}`);
    }

    const extractErrText = (obj, fallback) => {
      if (obj && typeof obj === 'object') {
        const cText = Array.isArray(obj.content)
          ? obj.content.find((c) => c && typeof c.text === 'string' && c.text.trim())?.text
          : '';
        if (cText) return cText.trim();
        if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim();
        if (obj.error && typeof obj.error.message === 'string' && obj.error.message.trim()) {
          return obj.error.message.trim();
        }
        if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
      }
      const trimmed = String(rawText || '').trim();
      if (trimmed && !trimmed.startsWith('<')) return trimmed.slice(0, 240);
      return fallback;
    };

    if (!resp.ok) {
      const err = new Error(extractErrText(data, `HTTP ${resp.status || 'error'}`));
      err.httpStatus = resp.status;
      if (data?.isError) err.isToolError = true;
      throw err;
    }
    if (parseErr || !data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`Invalid JSON response for ${name} (HTTP ${resp.status || 200})`);
    }
    const hasExpectedPayload =
      Array.isArray(data.content) || data.structuredContent !== undefined;
    if (!hasExpectedPayload) {
      throw new Error(extractErrText(data, `Unexpected response payload for ${name}`));
    }
    if (data.isError) {
      const err = new Error(extractErrText(data, `Tool ${name} failed`));
      err.isToolError = true;
      throw err;
    }
    return data;
  }
  const res = await app.callServerTool({ name, arguments: args || {} });
  if (!res || typeof res !== 'object') {
    throw new Error(`Invalid MCP response for ${name}`);
  }
  return res;
}

function resolveColorToRgb(colorStr) {
  const raw = String(colorStr || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const hex3 = lower.match(/^#([0-9a-f]{3})$/);
  const hex6 = lower.match(/^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/);
  const rgbM = lower.match(
    /^rgba?\(\s*([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/,
  );
  if (hex3) {
    return [
      parseInt(hex3[1][0] + hex3[1][0], 16),
      parseInt(hex3[1][1] + hex3[1][1], 16),
      parseInt(hex3[1][2] + hex3[1][2], 16),
    ];
  }
  if (hex6) {
    return [
      parseInt(hex6[1].slice(0, 2), 16),
      parseInt(hex6[1].slice(2, 4), 16),
      parseInt(hex6[1].slice(4, 6), 16),
    ];
  }
  if (rgbM) {
    const alphaRaw = rgbM[4];
    if (alphaRaw !== undefined) {
      const a = alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
      if (Number.isFinite(a) && a <= 0) return null;
    }
    return [Number(rgbM[1]), Number(rgbM[2]), Number(rgbM[3])];
  }

  // Probe browser-normalized computed RGB (handles hsl(...), hsla(...), oklch(...), named colors, var(...))
  if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
    const host = document.body || document.documentElement;
    if (host) {
      const probe = document.createElement('span');
      probe.style.cssText =
        'position:fixed;left:-9999px;top:-9999px;width:0;height:0;visibility:hidden;pointer-events:none;background-color:transparent;';
      probe.style.backgroundColor = raw;
      if (!probe.style.backgroundColor || probe.style.backgroundColor === 'transparent') {
        if (/^[\d.]+\s+[\d.]+%\s+[\d.]+%/.test(raw)) {
          probe.style.backgroundColor = `hsl(${raw})`;
        }
      }
      host.appendChild(probe);
      try {
        const computed = getComputedStyle(probe).backgroundColor || '';
        const m = computed.match(
          /^rgba?\(\s*([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i,
        );
        if (m) {
          const alpha = m[4] !== undefined ? Number(m[4]) : 1;
          if (!Number.isFinite(alpha) || alpha > 0) {
            return [Number(m[1]), Number(m[2]), Number(m[3])];
          }
        }
      } finally {
        probe.remove();
      }
    }
  }

  // Pure-JS HSL/HSLA fallback when DOM getComputedStyle is unavailable
  const hslM = lower.match(
    /^hsla?\(\s*([+-]?[\d.]+)(deg|rad|turn|grad)?(?:\s*,\s*|\s+)([\d.]+)%(?:\s*,\s*|\s+)([\d.]+)%(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/,
  );
  if (hslM) {
    const alphaRaw = hslM[5];
    if (alphaRaw !== undefined) {
      const a = alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
      if (Number.isFinite(a) && a <= 0) return null;
    }
    let h = Number(hslM[1]);
    const unit = hslM[2] || 'deg';
    if (unit === 'rad') h = (h * 180) / Math.PI;
    else if (unit === 'turn') h *= 360;
    else if (unit === 'grad') h *= 0.9;
    h = ((h % 360) + 360) % 360;
    const s = Math.max(0, Math.min(100, Number(hslM[3]))) / 100;
    const l = Math.max(0, Math.min(100, Number(hslM[4]))) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (h < 60) [r1, g1, b1] = [c, x, 0];
    else if (h < 120) [r1, g1, b1] = [x, c, 0];
    else if (h < 180) [r1, g1, b1] = [0, c, x];
    else if (h < 240) [r1, g1, b1] = [0, x, c];
    else if (h < 300) [r1, g1, b1] = [x, 0, c];
    else [r1, g1, b1] = [c, 0, x];
    return [Math.round((r1 + m) * 255), Math.round((g1 + m) * 255), Math.round((b1 + m) * 255)];
  }
  return null;
}

function inferThemeModeFromColor(colorStr) {
  const rgb = resolveColorToRgb(colorStr);
  if (!rgb) return null;
  const [r, g, b] = rgb;
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return lum >= 0.5 ? 'light' : 'dark';
}

function inferThemeModeFromCssVars(vars) {
  if (!vars || typeof vars !== 'object') return null;
  const keys = [
    '--background',
    '--vscode-editor-background',
    '--canvas',
    '--bg',
    '--color-background-primary',
    '--surface-background',
  ];
  for (const k of keys) {
    if (vars[k]) {
      const m = inferThemeModeFromColor(vars[k]);
      if (m) return m;
    }
  }
  return null;
}

function applySidecarThemePayload(payload) {
  if (!payload) return;
  let mode = null;
  if (typeof payload === 'string') {
    const s = payload.trim().toLowerCase();
    if (s === 'light' || s === 'dark') mode = s;
    else mode = inferThemeModeFromColor(payload);
  } else if (typeof payload === 'object') {
    const cand = String(payload.theme || payload.mode || payload.colorScheme || '')
      .trim()
      .toLowerCase();
    if (cand === 'light' || cand === 'dark') {
      mode = cand;
    } else if (typeof payload.isDark === 'boolean') {
      mode = payload.isDark ? 'dark' : 'light';
    } else if (payload.cssVariables && typeof payload.cssVariables === 'object') {
      mode = inferThemeModeFromCssVars(payload.cssVariables);
    } else if (payload.styles?.variables && typeof payload.styles.variables === 'object') {
      mode = inferThemeModeFromCssVars(payload.styles.variables);
    } else if (payload.background || payload.backgroundColor) {
      mode = inferThemeModeFromColor(payload.background || payload.backgroundColor);
    } else {
      mode = inferThemeModeFromCssVars(payload);
    }
  }
  if (!mode) return;
  try {
    applyDocumentTheme(mode);
  } catch {
    // ignore outside MCP host
  }
  applyThemeToDocument(mode);
}

function extractConversationIdFromSidecarEvent(payload) {
  if (payload == null) return { present: false, value: null };
  if (typeof payload === 'string') {
    const clean = payload.trim();
    return { present: true, value: clean || null };
  }
  if (typeof payload !== 'object') return { present: false, value: null };
  const inner =
    payload.detail && typeof payload.detail === 'object'
      ? payload.detail
      : payload.payload && typeof payload.payload === 'object'
        ? payload.payload
        : payload;
  const patch = extractConversationIdPatchFromHostContext(inner);
  if (patch.present) return patch;
  if (inner !== payload) {
    return extractConversationIdPatchFromHostContext(payload);
  }
  return { present: false, value: null };
}

function applySidecarConversationChange(nextCidRaw, { allowNull = true } = {}) {
  const nextCid = normalizeCid(nextCidRaw);
  if (nextCid === null && !allowNull) return false;
  if (nextCid === state.boundConversationId) return false;

  activeSaveToken++;
  setBusy(false);
  bumpContextGeneration();
  state.boundConversationId = nextCid;
  state.lastSeenSidecarRev = null;
  state.lastAppliedSidecarRev = null;
  state.pendingSidecarRev = null;
  if (sidecarStateSyncTimer) clearTimeout(sidecarStateSyncTimer);
  sidecarStateSyncTimer = null;
  state.selectedPlanId = null;
  state.boundPlanId = null;
  state.userPinnedOldPlan = false;
  state.newerActivePlanNotice = null;
  state.boardFilter = FEED_FILTER_ALL;
  state.settingsScopeUserPicked = false;
  if (!nextCid) {
    state.settingsScope = 'global';
  }
  sidecarRevConsecutive404 = 0;
  sidecarRevSkippedPolls = 0;
  state.switchingContext = true;
  clearTransientMonitorContext({ clearConversation: true });
  if (state.mounted) {
    loadState(true);
    if (state.isSidecar) {
      startSidecarLiveSync();
    }
  }
  return true;
}

function syncSidecarConversationIdFromHost() {
  if (!state.isSidecar && !isSidecarRuntime()) return false;
  if (!window.sidecar || !Object.hasOwn(window.sidecar, 'conversationId')) return false;
  const hostCid = normalizeCid(window.sidecar.conversationId);
  if (hostCid === state.lastObservedSidecarCid) return false;
  state.lastObservedSidecarCid = hostCid;
  if (hostCid !== state.boundConversationId) {
    return applySidecarConversationChange(hostCid, { allowNull: true });
  }
  return false;
}

let sidecarEventsBound = false;
function bindSidecarHostEvents() {
  if (sidecarEventsBound || typeof window === 'undefined') return;
  sidecarEventsBound = true;
  if (window.sidecar?.theme) {
    applySidecarThemePayload(window.sidecar.theme);
  }
  const onThemeEvt = (payload) => applySidecarThemePayload(payload?.detail || payload);
  const onConvEvt = (payload) => {
    const patch = extractConversationIdFromSidecarEvent(payload);
    if (patch.present) {
      state.lastObservedSidecarCid = patch.value;
      applySidecarConversationChange(patch.value, { allowNull: true });
    }
  };
  if (typeof window.sidecar?.on === 'function') {
    window.sidecar.on('theme-change', onThemeEvt);
    window.sidecar.on('conversation-change', onConvEvt);
  } else if (typeof window.sidecar?.addEventListener === 'function') {
    window.sidecar.addEventListener('theme-change', onThemeEvt);
    window.sidecar.addEventListener('conversation-change', onConvEvt);
  }
  window.addEventListener('theme-change', onThemeEvt);
  window.addEventListener('conversation-change', onConvEvt);
  window.addEventListener('message', (ev) => {
    if (ev?.data?.type === 'theme-change') {
      applySidecarThemePayload(ev.data.payload || ev.data);
    } else if (ev?.data?.type === 'conversation-change') {
      const patch = extractConversationIdFromSidecarEvent(ev.data.payload ?? ev.data);
      if (patch.present) {
        state.lastObservedSidecarCid = patch.value;
        applySidecarConversationChange(patch.value, { allowNull: true });
      }
    }
  });
}

// =========================================================================
// SIDECAR REAL-TIME SYNC (short-lived /api/rev poll — zero persistent HTTP/1.1 sockets)
// Antigravity proxies all Sidecar aux_pane views across conversations through a single
// HTTP/1.1 loopback gateway origin; Chromium enforces a hard 6-socket-per-origin limit.
// Using sub-millisecond /api/rev requests instead of persistent /api/events SSE streams
// guarantees 0/6 long-lived sockets so opening/switching tabs can never starve GET /.
// =========================================================================
const SIDECAR_REV_POLL_MS = 1200;
const SIDECAR_REV_TIMEOUT_MS = 4000;
let sidecarRevController = null;
let sidecarRevTimer = null;
let sidecarRevUnsupported = false;
let sidecarRevConsecutive404 = 0;
let sidecarRevSkippedPolls = 0;
let sidecarRevInFlight = false;
let sidecarStateSyncTimer = null;
let sidecarLiveStopped = false;
let dashboardLoadInFlight = false;
let inFlightLoadContextGen = -1;

function scheduleSidecarStateSync(delayMs = 100) {
  if (sidecarStateSyncTimer) return;
  // V11 (UI-2): Never preempt an in-flight loadState for the SAME context generation —
  // otherwise latency > 1.2s creates an infinite self-abort livelock! When the in-flight
  // loadState finishes, L6951 checks pendingSidecarRev and schedules one coalesced follow-up.
  if (dashboardLoadInFlight && inFlightLoadContextGen === contextGen) {
    return;
  }
  sidecarStateSyncTimer = setTimeout(() => {
    sidecarStateSyncTimer = null;
    if (!state.mounted || sidecarLiveStopped) return;
    if (dashboardLoadInFlight && inFlightLoadContextGen === contextGen) return;
    loadState(true);
  }, delayMs);
}

function handleSidecarRevAdvance(rev, { allowRefresh = true } = {}) {
  if (typeof rev !== 'number' || !Number.isFinite(rev)) return;
  // V11 + R26: If lastAppliedSidecarRev is still null (initial snapshot did not pin a
  // sidecarRev baseline or failed), trigger one catch-up refresh instead of silently
  // marking the first observed rev as already applied and missing an intermediate update!
  if (state.lastAppliedSidecarRev === null && state.pendingSidecarRev === null) {
    state.lastSeenSidecarRev = rev;
    state.pendingSidecarRev = rev;
    if (allowRefresh) scheduleSidecarStateSync(100);
    return;
  }
  state.lastSeenSidecarRev = rev;
  if (rev !== state.lastAppliedSidecarRev) {
    state.pendingSidecarRev = rev;
    if (allowRefresh) scheduleSidecarStateSync(100);
  }
}

async function pollSidecarRevOnce() {
  if (
    sidecarLiveStopped ||
    sidecarRevUnsupported ||
    sidecarRevInFlight ||
    !isSidecarRuntime() ||
    (typeof document !== 'undefined' && document.visibilityState === 'hidden')
  ) {
    return;
  }
  if (sidecarRevSkippedPolls > 0) {
    sidecarRevSkippedPolls--;
    return;
  }
  sidecarRevInFlight = true;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  sidecarRevController = controller;
  let timeoutId = null;
  if (controller) {
    timeoutId = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }, SIDECAR_REV_TIMEOUT_MS);
  }
  try {
    const fetchOpts = { method: 'GET', cache: 'no-store' };
    if (controller) fetchOpts.signal = controller.signal;
    const cid = state.boundConversationId;
    const revUrl = cid ? `/api/rev?conversationId=${encodeURIComponent(cid)}` : '/api/rev';
    const resp = await window.sidecar.fetch(revUrl, fetchOpts);
    if (cid !== state.boundConversationId || sidecarLiveStopped || controller?.signal?.aborted) return;
    if (!resp) return;
    if (resp.status === 405 || resp.status === 501) {
      sidecarRevUnsupported = true;
      if (sidecarRevTimer) {
        clearInterval(sidecarRevTimer);
        sidecarRevTimer = null;
      }
      return;
    }
    // The gateway may return 404 throughout a restart. Back off on the existing poll clock.
    if (resp.status === 404) {
      sidecarRevConsecutive404 = Math.min(4, sidecarRevConsecutive404 + 1);
      sidecarRevSkippedPolls = 2 ** (sidecarRevConsecutive404 - 1) - 1;
      return;
    }
    sidecarRevConsecutive404 = 0;
    if (!resp.ok) return;
    let data = null;
    if (typeof resp.json === 'function') {
      data = await resp.json();
    } else if (typeof resp.text === 'function') {
      const txt = await resp.text();
      data = txt ? JSON.parse(txt) : null;
    }
    if (cid !== state.boundConversationId) return;
    if (Number.isFinite(data?.rev)) {
      if (typeof data.bootId === 'string' && data.bootId) {
        const previousBoot = state.lastSeenSidecarBootId;
        state.lastSeenSidecarBootId = data.bootId;
        if (previousBoot !== null && previousBoot !== data.bootId) {
          // A revision belongs to one process. Supersede even an in-flight old snapshot.
          state.lastAppliedSidecarRev = null;
          state.lastSeenSidecarRev = data.rev;
          state.pendingSidecarRev = data.rev;
          if (sidecarStateSyncTimer) clearTimeout(sidecarStateSyncTimer);
          sidecarStateSyncTimer = null;
          loadState(true);
          return;
        }
      }
      handleSidecarRevAdvance(data.rev, { allowRefresh: true });
    }
  } catch {
    // Graceful degradation with zero console/page errors
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (sidecarRevController === controller) {
      sidecarRevController = null;
    }
    sidecarRevInFlight = false;
  }
}

function startSidecarLiveSync() {
  if (!isSidecarRuntime()) return;
  sidecarLiveStopped = false;
  if (!sidecarRevUnsupported && !sidecarRevTimer) {
    pollSidecarRevOnce();
    sidecarRevTimer = setInterval(pollSidecarRevOnce, SIDECAR_REV_POLL_MS);
  }
}

function stopSidecarLiveSync() {
  sidecarLiveStopped = true;
  if (sidecarRevController) {
    try {
      sidecarRevController.abort();
    } catch {
      // ignore
    }
    sidecarRevController = null;
  }
  if (sidecarRevTimer) {
    clearInterval(sidecarRevTimer);
    sidecarRevTimer = null;
  }
  if (sidecarStateSyncTimer) {
    clearTimeout(sidecarStateSyncTimer);
    sidecarStateSyncTimer = null;
  }
}

function extractConversationIdPatchFromHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return { present: false, value: null };
  const directKeys = [
    'conversationId',
    'conversation_id',
    'com.google.antigravity/conversationId',
    'antigravity/conversationId',
  ];
  let sawExplicitNull = false;
  for (const k of directKeys) {
    if (!Object.hasOwn(ctx, k)) continue;
    const raw = ctx[k];
    if (typeof raw === 'string' && raw.trim()) {
      return { present: true, value: raw.trim() };
    }
    if (raw === null || raw === '') {
      sawExplicitNull = true;
    }
  }
  if (Object.hasOwn(ctx, 'com.google.antigravity/context')) {
    const sub = ctx['com.google.antigravity/context'];
    if (sub && typeof sub === 'object' && Object.hasOwn(sub, 'conversationId')) {
      const raw = sub.conversationId;
      if (typeof raw === 'string' && raw.trim()) {
        return { present: true, value: raw.trim() };
      }
      if (raw === null || raw === '') sawExplicitNull = true;
    } else if (sub === null) {
      sawExplicitNull = true;
    }
  }
  if (Object.hasOwn(ctx, 'com.google.antigravity/conversation')) {
    const sub = ctx['com.google.antigravity/conversation'];
    if (sub && typeof sub === 'object' && Object.hasOwn(sub, 'id')) {
      const raw = sub.id;
      if (typeof raw === 'string' && raw.trim()) {
        return { present: true, value: raw.trim() };
      }
      if (raw === null || raw === '') sawExplicitNull = true;
    } else if (sub === null) {
      sawExplicitNull = true;
    }
  }
  if (sawExplicitNull) return { present: true, value: null };
  return { present: false, value: null };
}

function extractConversationIdFromHostContext(ctx) {
  return extractConversationIdPatchFromHostContext(ctx).value;
}

function shortConversationId(cid) {
  const s = String(cid || '').trim();
  if (!s) return '';
  return s.length <= 12 ? s : `${s.slice(0, 8)}…`;
}

function getGlobalSettings() {
  return state.dashboard?.globalSettings || state.dashboard?.settings || {};
}

function getEffectiveSettings() {
  return state.dashboard?.effectiveSettings || state.dashboard?.settings || {};
}

function isConversationSettingsScope() {
  return Boolean(state.boundConversationId) && state.settingsScope === 'conversation';
}

function getDisplayedSettings() {
  const sc = state.dashboard;
  if (!sc) return {};
  if (state.boundConversationId) {
    return state.settingsScope === 'conversation'
      ? sc.effectiveSettings || sc.settings || {}
      : sc.globalSettings || sc.settings || {};
  }
  return sc.globalSettings || sc.settings || {};
}

function isUncPath(p) {
  return /^\\\\[^\\]+[\\/][^\\]+/.test(p) || /^\/\/[^/]+\/[^/]+/.test(p);
}

function resolveFileFullPath(rawPath, baseDir = '') {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed);
  const isPosixAbs = trimmed.startsWith('/');
  if (isWinAbs || isUncPath(trimmed) || isPosixAbs || !baseDir) return trimmed;
  const cleanBase = String(baseDir).replace(/[\\/]+$/, '');
  const sep = cleanBase.includes('\\') ? '\\' : '/';
  const rel = trimmed.replace(/^(?:\.[\\/])+/, '').replace(/^[\\/]+/, '');
  return rel ? `${cleanBase}${sep}${rel}` : cleanBase;
}

function toFileUri(fullPath) {
  const trimmed = String(fullPath || '').trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  if (isUncPath(trimmed)) {
    const uncBody = trimmed.replace(/^[\\/]{2}/, '').replace(/\\/g, '/');
    const encodedUnc = uncBody
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file://${encodedUnc}`;
  }
  const posix = trimmed.replace(/\\/g, '/');
  const encoded = posix
    .split('/')
    .map((seg, i) => (i === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

function basenameOf(filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

async function copyTextToClipboard(text) {
  const str = String(text || '');
  if (!str) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

function handleMarkdownFileClick(event) {
  const href = event.target.closest('a.md-link')?.getAttribute('href');
  if (!href || !/^file:\/\//i.test(href)) return false;
  event.preventDefault();
  try {
    const url = new URL(href);
    const path = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, '');
    openFileInAuxPaneOrCopy(url.host ? `//${url.host}${path}` : path);
  } catch {
    showToast(t(getLocale(), 'toastCopyFailed'), 'warn');
  }
  return true;
}

async function openFileInAuxPaneOrCopy(rawPath, baseDir = '') {
  const loc = getLocale();
  const fullPath = resolveFileFullPath(rawPath, baseDir);
  if (!fullPath) return;

  const isAbs =
    /^[a-zA-Z]:[\\/]/.test(fullPath) ||
    isUncPath(fullPath) ||
    fullPath.startsWith('/') ||
    /^file:\/\//i.test(fullPath);

  if (isAbs) {
    const uri = toFileUri(fullPath);
    if (
      (state.isSidecar || isSidecarRuntime()) &&
      typeof window.sidecar?.ui?.toggleAuxPane === 'function'
    ) {
      try {
        await window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
        showToast(t(loc, 'toastFileOpened', { name: basenameOf(fullPath) }), 'success');
        return;
      } catch {
        // Fallback to clipboard copy
      }
    } else if (!state.isSidecar) {
      try {
        const res = await app.request(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri },
          },
          TOGGLE_AUX_PANE_RESULT_SCHEMA,
        );
        if (res && !res.isError) {
          showToast(t(loc, 'toastFileOpened', { name: basenameOf(fullPath) }), 'success');
          return;
        }
      } catch {
        // Unsupported host -> fallback to clipboard copy
      }
    }
  }

  const copied = await copyTextToClipboard(fullPath);
  if (copied) {
    showToast(t(loc, 'toastPathCopied', { path: fullPath }), 'info');
  } else {
    showToast(t(loc, 'toastCopyFailed'), 'warn');
  }
}

function dismissToast(entry) {
  if (!entry || entry.leaving) return;
  entry.leaving = true;
  if (entry.timer) clearTimeout(entry.timer);
  const idx = state.toasts.indexOf(entry);
  if (idx !== -1) state.toasts.splice(idx, 1);
  if (!entry.el || !entry.el.isConnected) return;
  entry.el.classList.add('is-leaving');
  setTimeout(() => entry.el.remove(), 200);
}

function showToast(msg, toneOrIsError = 'success') {
  if (!dom.toastLayer) return;
  const text = String(msg || '').trim();
  if (!text) return;
  const tone =
    toneOrIsError === true
      ? 'error'
      : toneOrIsError === false || !toneOrIsError
        ? 'success'
        : ['success', 'info', 'warn', 'error'].includes(toneOrIsError)
          ? toneOrIsError
          : 'success';
  const durationMs = tone === 'error' ? 3600 : 2500;

  while (state.toasts.length >= MAX_ACTIVE_TOASTS) {
    dismissToast(state.toasts[0]);
  }

  const el = document.createElement('div');
  el.className = `toast-pill tone-${tone}`;
  el.setAttribute('role', tone === 'error' || tone === 'warn' ? 'alert' : 'status');
  el.innerHTML = `<span aria-hidden="true">${TOAST_ICONS[tone] || '✓'}</span><span>${escapeHtml(text)}</span>`;

  const entry = { el, tone, text, timer: null, leaving: false };
  el.addEventListener('click', () => dismissToast(entry));
  entry.timer = setTimeout(() => dismissToast(entry), durationMs);
  state.toasts.push(entry);
  dom.toastLayer.appendChild(el);
}

function playEnter(el) {
  if (!el) return;
  el.classList.remove('motion-enter');
  void el.offsetWidth;
  el.classList.add('motion-enter');
}

function setBusy(flag) {
  state.busy = flag;
  if (!state.mounted) return;
  dom.shell.querySelectorAll('[data-busy-lock="1"]').forEach((el) => {
    el.disabled = flag || el.dataset.lockedDisabled === '1';
  });
}

function statusPalette(status) {
  const norm = normalizeAvatarStatus(status);
  if (norm === 'stopping' || status === 'stopping') {
    return {
      main: 'var(--status-stopping, var(--saffron))',
      edge: 'var(--graph-edge-stopping, var(--saffron))',
      text: 'var(--status-stopping, var(--saffron))',
      bg: 'var(--status-stopping-bg, var(--saffron-soft))',
      border: 'var(--status-stopping-border, var(--saffron-border))',
      icon: '●',
    };
  }
  if (norm === 'running') {
    return {
      main: 'var(--status-running, var(--iris))',
      edge: 'var(--graph-edge-running, var(--iris))',
      text: 'var(--iris-text)',
      bg: 'var(--status-running-bg, var(--iris-soft))',
      border: 'transparent',
      icon: '●',
    };
  }
  if (norm === 'completed') {
    return {
      main: 'var(--status-completed, var(--ok))',
      edge: 'var(--graph-edge-completed, var(--ok))',
      text: 'var(--ok)',
      bg: 'var(--status-completed-bg, var(--ok-soft))',
      border: 'var(--status-completed-border, var(--ok-border))',
      icon: '✓',
    };
  }
  if (norm === 'failed') {
    return {
      main: 'var(--status-failed, var(--danger))',
      edge: 'var(--graph-edge-failed, var(--danger))',
      text: 'var(--danger)',
      bg: 'var(--status-failed-bg, var(--danger-soft))',
      border: 'var(--status-failed-border, var(--danger-border))',
      icon: '✕',
    };
  }
  if (norm === 'interrupted') {
    return {
      main: 'var(--status-interrupted, var(--saffron))',
      edge: 'var(--graph-edge-interrupted, var(--saffron))',
      text: 'var(--saffron)',
      bg: 'var(--status-interrupted-bg, var(--saffron-soft))',
      border: 'var(--status-interrupted-border, var(--saffron-border))',
      icon: '■',
    };
  }
  return {
    main: 'var(--status-pending, var(--fg-muted, var(--fg-3)))',
    edge: 'var(--graph-edge-pending, var(--fg-muted, var(--fg-3)))',
    text: 'var(--fg-muted, var(--fg-3))',
    bg: 'var(--status-pending-bg, var(--surface-2))',
    border: 'var(--status-pending-border, var(--border-2))',
    icon: '○',
  };
}

function statusLabel(status, locale, context = 'worker') {
  if (status === 'cancelled') {
    return t(locale, context === 'plan' ? 'statusCancelled' : 'statusInterrupted');
  }
  const map = {
    awaiting_approval: 'statusAwaiting',
    approved: 'statusApproved',
    auto_approved: 'statusAutoApproved',
    launched: 'statusLaunched',
    revision_requested: 'statusRevisionRequested',
    pending: 'statusPending',
    running: 'statusRunning',
    stopping: 'statusStopping',
    completed: 'statusCompleted',
    waiting: 'statusWaiting',
    failed: 'statusFailed',
    interrupted: 'statusInterrupted',
  };
  return t(locale, map[status] || 'statusReady');
}

function formatShortTime(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(11, 19);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatPlanTimeShort(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function getEffectiveUsage(st) {
  if (!st) return null;
  if (st.totalUsage && (st.totalUsage.input_tokens || st.totalUsage.output_tokens)) {
    return st.totalUsage;
  }
  if (st.usage && (st.usage.input_tokens || st.usage.output_tokens)) {
    return st.usage;
  }
  return null;
}

function formatWorkerTokens(st, loc) {
  const u = getEffectiveUsage(st);
  if (!u) return '';
  return t(loc, 'workerTokens', {
    input: formatCompactTokens(u.input_tokens),
    output: formatCompactTokens(u.output_tokens),
  });
}

function contextUsageSignature(usage) {
  if (!usage?.available || !Number.isFinite(usage.usedPercent)) return '';
  return [usage.health, usage.usedPercent, usage.usedTokens, usage.contextWindow, usage.compactedCount].join(':');
}

function renderContextUsagePill(usage, loc) {
  if (!usage?.available || !Number.isFinite(usage.usedPercent)) return '';
  const pct = Math.round(usage.usedPercent);
  const health = ['warn', 'critical'].includes(usage.health) ? usage.health : 'healthy';
  const tokens = (n) => Number.isFinite(n) ? formatCompactTokens(n).replace('.0k', 'k') : '—';
  const title = t(loc, 'workerCtxTitle', {
    used: tokens(usage.usedTokens),
    limit: tokens(usage.contextWindow),
    count: usage.compactedCount ?? 0,
  });
  return `<span class="ctx-usage-pill is-${health}" title="${escapeHtml(title)}">${escapeHtml(t(loc, 'workerCtxPill', { pct }))}</span>`;
}

function getWorkerEffectiveStatus(plan, st) {
  return st?.status || (plan?.status === 'launched' ? 'pending' : plan?.status || 'pending');
}

function getWorkerOneLine(plan, w, st, loc) {
  const effStatus = getWorkerEffectiveStatus(plan, st);
  if (effStatus === 'running' || effStatus === 'stopping') {
    return cleanActivityLine(
      st?.currentActivity ||
        (effStatus === 'stopping' ? t(loc, 'statusStopping') : t(loc, 'overviewNoActivity')),
      130,
    );
  }
  const errText = st?.error || st?.lastError;
  if (effStatus === 'failed' && errText) {
    return cleanActivityLine(errText, 130);
  }
  if (st?.lastMessage) {
    return stripMarkdownInline(st.lastMessage, 130);
  }
  if (st?.currentActivity) {
    return cleanActivityLine(st.currentActivity, 130);
  }
  return stripMarkdownInline(w.task || t(loc, 'overviewNoActivity'), 130);
}

function getWorkerProgress(plan, st, loc) {
  const effStatus = getWorkerEffectiveStatus(plan, st);
  const norm = normalizeAvatarStatus(effStatus);
  const filesCount = st?.changedFiles?.length || 0;
  const turnsCount = st?.turns?.length || 0;
  if (norm === 'completed') {
    return {
      norm,
      isActive: false,
      label:
        filesCount > 0
          ? tPlural(loc, 'workerFiles', filesCount)
          : turnsCount > 0
            ? tPlural(loc, 'workerTurns', turnsCount)
            : st?.lastDurationMs
              ? formatDurationMs(st.lastDurationMs)
              : t(loc, 'statusCompleted'),
    };
  }
  if (norm === 'running') {
    return {
      norm,
      isActive: true,
      label:
        filesCount > 0
          ? tPlural(loc, 'workerFiles', filesCount)
          : turnsCount > 0
            ? tPlural(loc, 'workerTurns', turnsCount)
            : t(loc, 'statusRunning'),
    };
  }
  if (norm === 'stopping') {
    return {
      norm,
      isActive: true,
      label: t(loc, 'statusStopping'),
    };
  }
  if (norm === 'failed') {
    return {
      norm,
      isActive: false,
      label: st?.lastDurationMs ? formatDurationMs(st.lastDurationMs) : t(loc, 'statusFailed'),
    };
  }
  if (norm === 'interrupted') {
    return {
      norm,
      isActive: false,
      label: t(loc, 'statusInterrupted'),
    };
  }
  return {
    norm: 'pending',
    isActive: false,
    label: t(loc, 'statusPending'),
  };
}

function collectPlanMetrics(plan, workerStates) {
  const workers = Array.isArray(plan?.workers) ? plan.workers : [];
  let completed = 0;
  let running = 0;
  let stopping = 0;
  let failed = 0;
  let interrupted = 0;
  let pending = 0;
  let totalIn = 0;
  let totalOut = 0;
  let maxDuration = 0;
  let maxUpdatedMs = 0;

  for (const w of workers) {
    const st = workerStates.find((x) => x.workerName === w.name);
    const effStatus = getWorkerEffectiveStatus(plan, st);
    const norm = normalizeAvatarStatus(effStatus);
    if (norm === 'completed') completed++;
    else if (norm === 'stopping') {
      running++;
      stopping++;
    } else if (norm === 'running') running++;
    else if (norm === 'failed') failed++;
    else if (norm === 'interrupted') interrupted++;
    else pending++;

    const u = getEffectiveUsage(st);
    if (u) {
      totalIn += Number(u.input_tokens || 0);
      totalOut += Number(u.output_tokens || 0);
    }
    if (st?.lastDurationMs && st.lastDurationMs > maxDuration) {
      maxDuration = st.lastDurationMs;
    }
    const updMs = Date.parse(st?.updatedAt || '');
    if (Number.isFinite(updMs) && updMs > maxUpdatedMs) {
      maxUpdatedMs = updMs;
    }
  }

  const startMs = Date.parse(plan?.launchedAt || plan?.createdAt || '');
  let elapsedMs = maxDuration;
  if (running > 0 && Number.isFinite(startMs)) {
    elapsedMs = Math.max(maxDuration, Date.now() - startMs);
  } else if (Number.isFinite(startMs) && maxUpdatedMs > startMs) {
    elapsedMs = maxUpdatedMs - startMs;
  }

  return {
    total: workers.length,
    completed,
    running,
    stopping,
    failed,
    interrupted,
    pending,
    totalIn,
    totalOut,
    elapsedMs,
  };
}

function findCatalogModelBySlug(slug) {
  const all = state.dashboard?.catalog?.allModels || [];
  return all.find((m) => m.slug === slug) || null;
}

function getEffectiveAgentAllowedSet(settingsObj = null) {
  const s = settingsObj || getEffectiveSettings();
  const allModels = state.dashboard?.catalog?.allModels || [];
  const allGroups = state.dashboard?.catalog?.groups || [];
  const visibleModels = allGroups.find((g) => !g.hidden)?.models || [];
  const allSlugSet = new Set(allModels.map((m) => m.slug));
  const saved = Array.isArray(s?.agentAllowedModels)
    ? s.agentAllowedModels.filter((x) => allSlugSet.has(x))
    : [];

  let slugs;
  if (saved.length > 0) {
    const savedSet = new Set(saved);
    slugs = allModels.map((m) => m.slug).filter((x) => savedSet.has(x));
  } else {
    slugs = (visibleModels.length ? visibleModels : allModels).map((m) => m.slug);
  }
  return { slugs, set: new Set(slugs), visibleCount: visibleModels.length };
}

function revokeReclaimConfirmationDom() {
  if (!state.mounted) return;
  if (dom.rcConfirmAcc) {
    dom.rcConfirmAcc.classList.remove('is-open');
    dom.rcConfirmAcc.setAttribute('aria-hidden', 'true');
    dom.rcConfirmAcc.inert = true;
  }
  if (dom.rcConfirmBox) {
    dom.rcConfirmBox.dataset.sig = '';
    dom.rcConfirmBox.replaceChildren();
  }
}

function clearTransientMonitorContext({
  clearActivePlan = true,
  clearReclaim = true,
  clearConversation = false,
} = {}) {
  cancelScheduledFeedScroll();
  state.stopAllArmedPlanId = null;
  clearSingleStopArm();
  state.resetOverridesArmed = false;
  state.newerActivePlanNotice = null;
  if (clearConversation) {
    state.contextLoaded = false;
    state.loadError = '';
    state.sidecarUnavailable = false;
    state.overviewHistoryOpen = false;
    state.membersHistoryOpen = false;
  }
  if (clearReclaim) {
    state.reclaimPending = null;
    revokeReclaimConfirmationDom();
  }
  state.expandedMembers.clear();
  state.expandedHistoricalKeys.clear();
  state.expandedStepKeys.clear();
  state.feedStickToBottom = true;
  state.feedViewKey = '';
  if (dom.btnFeedJumpLatest) dom.btnFeedJumpLatest.hidden = true;
  if (dom.newActivePlanBanner) dom.newActivePlanBanner.hidden = true;
  if (clearActivePlan && state.dashboard) {
    state.dashboard = {
      ...state.dashboard,
      activePlan: null,
      autoWakeStatus: null,
      workerStates: [],
      requestedPlanMissing: false,
      ...(clearConversation
        ? {
            boundConversationId: null,
            conversationPlans: [],
            recentPlans: [],
            conversationMemory: [],
            sessionTeam: null,
            settingsOverride: {},
            overrideActive: false,
            overriddenKeys: [],
            overrideReadError: null,
          }
        : {}),
      ...(clearReclaim ? { reclaimStats: null } : {}),
    };
    if (state.mounted) {
      dom.boardFooter.dataset.composerKey = '';
      dom.boardFooter.dataset.draftKey = '';
      dom.boardFooter.dataset.sig = '';
      dom.boardFooter.innerHTML = '';
      dom.boardWindowHeader.dataset.sig = '';
      dom.boardWindowHeader.innerHTML = '';
      dom.stopAllArea.dataset.sig = '';
      dom.stopAllArea.innerHTML = '';
      patchMonitorViews();
      if (state.screen === 'settings') {
        patchSettingsScopeBar();
      }
    }
  }
  if (clearReclaim && state.mounted && state.dashboard) {
    patchReclaimSettings();
  }
}

function syncTabIndicator() {
  if (!state.mounted || state.screen !== 'home') return;
  const rail = dom.homeTabRail;
  const ind = dom.homeTabIndicator;
  const activeBtn = rail?.querySelector(`.home-tab[data-subview="${state.swarmSubView}"]`);
  if (!rail || !ind || !activeBtn) return;
  ind.style.width = `${activeBtn.offsetWidth}px`;
  ind.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
}

function setScreen(nextScreen, opts = {}) {
  if (!state.mounted) {
    state.screen = nextScreen;
    return;
  }
  const changed = state.screen !== nextScreen;
  state.screen = nextScreen;
  if (changed) {
    state.reclaimOpen = false;
    state.reclaimPending = null;
    state.resetOverridesArmed = false;
    clearSingleStopArm();
  }
  if (changed && nextScreen === 'settings') {
    state.settingsScopeUserPicked = false;
    state.settingsScope =
      state.boundConversationId && Boolean(state.dashboard?.overrideActive)
        ? 'conversation'
        : 'global';
  }
  dom.screenHome.hidden = nextScreen !== 'home';
  dom.screenSettings.hidden = nextScreen !== 'settings';
  if (changed) {
    playEnter(nextScreen === 'home' ? dom.screenHome : dom.screenSettings);
  }
  if (nextScreen === 'home') {
    state.pendingSettingsModelScroll = false;
    patchSettingsView(false);
    patchMonitorViews();
    requestAnimationFrame(() => {
      syncTabIndicator();
      if (state.swarmSubView === 'graph') patchGraphSubView(false);
    });
    if (changed && state.swarmSubView === 'feed') {
      requestFeedStickToBottom();
    }
  } else {
    state.pendingSettingsModelScroll = opts.scrollToSelectedModel !== false;
    patchSettingsView(false);
    if (state.pendingSettingsModelScroll) {
      requestAnimationFrame(() => {
        if (scrollSelectedModelRowIntoView()) {
          state.pendingSettingsModelScroll = false;
        }
      });
    }
  }
}

function setSubView(nextView) {
  const changed = state.swarmSubView !== nextView;
  state.swarmSubView = nextView;
  state.lastSwarmSubView = nextView;

  dom.homeTabRail.querySelectorAll('.home-tab').forEach((btn) => {
    const active = btn.dataset.subview === nextView;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  dom.paneOverview.hidden = nextView !== 'overview';
  dom.paneFeed.hidden = nextView !== 'feed';
  dom.paneMembers.hidden = nextView !== 'workers';
  dom.paneGraph.hidden = nextView !== 'graph';

  if (changed) {
    clearSingleStopArm();
    const activePane =
      nextView === 'overview'
        ? dom.paneOverview
        : nextView === 'feed'
          ? dom.paneFeed
          : nextView === 'workers'
            ? dom.paneMembers
            : dom.paneGraph;
    playEnter(activePane);
  }

  if (nextView === 'feed') {
    requestFeedStickToBottom();
  }
  if (nextView === 'graph') {
    requestAnimationFrame(() => patchGraphSubView(false));
  }
  requestAnimationFrame(syncTabIndicator);
}

function jumpToWorkerChat(workerName, { focusComposer = false } = {}) {
  if (!workerName) return;
  state.boardFilter = workerName;
  clearSingleStopArm();
  state.feedStickToBottom = true;
  if (state.screen !== 'home') setScreen('home');
  setSubView('feed');
  patchFeedSubView(true);
  scheduleFeedScrollToBottom();
  if (focusComposer) {
    const focusInput = () => {
      const ta = document.getElementById('native-composer-input');
      if (ta && !ta.disabled) {
        ta.focus({ preventScroll: true });
        return true;
      }
      return false;
    };
    if (!focusInput()) {
      requestAnimationFrame(() => focusInput());
    }
  }
}

// =========================================================================
// MOUNT SHELL ONCE
// =========================================================================
function mountShellOnce() {
  if (state.mounted) return;
  const root = document.getElementById('app');
  if (!root) return;
  document.body.classList.add('is-aux-pane');

  root.innerHTML = `
    <div id="toast-layer" class="toast-layer" aria-live="polite" aria-atomic="true"></div>
    <div class="shell" id="shell">

      <!-- =============================================================
           SCREEN A: HOME = 100% SUBAGENT MONITOR
           ============================================================= -->
      <div id="screen-home" class="screen-stack">
        <header class="home-header">
          <div class="home-header-row">
            <div class="home-brand-area">
              ${renderQueenBeeLogo(26)}
              <h1 class="home-title" id="home-title">Codex Swarm</h1>
            </div>
            <div class="home-actions">
              <div id="stop-all-area"></div>
              <span id="home-run-badge" class="run-status-badge">
                <span class="run-status-dot"></span>
                <span id="home-run-badge-text"></span>
              </span>
              <span class="v-divider"></span>
              <button id="btn-refresh" type="button" class="dala-ghost-pill dala-trans refresh-pill-btn" aria-label="Refresh">↻</button>
              <button id="home-quota-pill" type="button" class="home-quota-pill dala-trans" hidden>
                <span class="quota-pill-dot"></span>
                <span id="home-quota-text"></span>
              </button>
              <button id="btn-open-settings" type="button" class="dala-ghost-pill dala-trans settings-entry-btn">
                <span aria-hidden="true">⚙</span>
                <span id="lbl-settings-btn"></span>
                <span id="settings-dirty-dot" class="settings-dirty-dot" hidden></span>
              </button>
            </div>
          </div>

          <!-- Aux Pane Multi-turn Session Memory Switcher (>=2 turns) -->
          <div id="conv-plan-bar" class="conv-plan-bar" hidden>
            <label class="conv-plan-label" id="lbl-conv-plan-picker" for="conv-plan-select"></label>
            <select id="conv-plan-select" class="conv-plan-select"></select>
            <span id="conv-turn-badge" class="conv-turn-badge" hidden></span>
          </div>

          <!-- Newer Active Plan Banner (when user pinned an older plan while a newer run is active) -->
          <div id="new-active-plan-banner" class="new-active-plan-banner" hidden role="status" aria-live="polite">
            <span class="new-active-plan-dot" aria-hidden="true"></span>
            <span id="new-active-plan-text" class="new-active-plan-text"></span>
            <button type="button" id="btn-switch-latest-active" class="dala-pill-cta dala-trans new-active-plan-btn"></button>
          </div>

          <div id="home-tab-bar" class="tab-rail-bar">
            <nav id="home-tab-rail" class="tab-rail" role="tablist">
              <button type="button" class="home-tab dala-trans active" data-subview="overview" role="tab" aria-selected="true">
                <span id="lbl-tab-overview"></span>
              </button>
              <button type="button" class="home-tab dala-trans" data-subview="feed" role="tab" aria-selected="false">
                <span id="lbl-tab-feed"></span>
                <span class="home-tab-count" id="cnt-tab-feed">0</span>
              </button>
              <button type="button" class="home-tab dala-trans" data-subview="workers" role="tab" aria-selected="false">
                <span id="lbl-tab-workers"></span>
                <span class="home-tab-count" id="cnt-tab-workers">0</span>
              </button>
              <button type="button" class="home-tab dala-trans" data-subview="graph" role="tab" aria-selected="false">
                <span id="lbl-tab-graph"></span>
              </button>
              <span id="home-tab-indicator" class="tab-indicator"></span>
            </nav>
            <span id="home-policy-hint" class="home-policy-hint"></span>
          </div>
        </header>

        <!-- Cold-Opened Unbound Aux Pane Guidance Card -->
        <section id="aux-unbound-card" class="dala-surface aux-unbound-card" hidden>
          <div class="aux-unbound-hero">
            ${renderAvatarBadge(COORDINATOR_BEE_CFG, 48, 'coordinator')}
            <div class="aux-unbound-copy">
              <div class="monitor-empty-title" id="aux-unbound-title"></div>
              <div class="aux-unbound-desc" id="aux-unbound-desc"></div>
            </div>
          </div>
          <div class="aux-unbound-sessions-wrap">
            <div class="eyebrow" id="aux-unbound-sessions-head"></div>
            <div id="aux-unbound-sessions" class="aux-unbound-sessions-list"></div>
          </div>
          <div class="aux-unbound-footer">
            <button type="button" id="btn-unbound-settings" class="dala-ghost-pill dala-trans" style="padding:6px 14px;"></button>
          </div>
        </section>

        <!-- Home Empty State -->
        <section id="home-empty" class="dala-surface monitor-empty-card" hidden>
          ${renderAvatarBadge(COORDINATOR_BEE_CFG, 54, 'coordinator')}
          <div class="monitor-empty-title" id="home-empty-title"></div>
          <div class="monitor-empty-hint" id="home-empty-hint"></div>
          <div class="monitor-empty-actions">
            <button type="button" id="btn-home-retry" class="dala-pill-cta dala-trans" style="padding:7px 16px;" hidden></button>
            <button type="button" id="btn-reconnect-sidecar" class="dala-pill-cta dala-trans" style="padding:7px 16px;" hidden></button>
            <button type="button" id="btn-empty-switch-latest" class="dala-pill-cta dala-trans" style="padding:7px 16px;" hidden></button>
            <button type="button" id="btn-empty-settings" class="dala-pill-cta dala-trans" style="padding:7px 16px;"></button>
          </div>
        </section>

        <!-- Active Plan Content -->
        <div id="home-board" hidden>
          <!-- TAB 1: OVERVIEW -->
          <section id="pane-overview" class="pane-stack">
            <div id="autowake-status-banner" class="autowake-banner" hidden></div>
            <div class="dala-surface goal-card">
              <div class="eyebrow" id="lbl-goal-eyebrow"></div>
              <div class="goal-title" id="overview-goal-text"></div>
              <div class="goal-meta" id="overview-goal-meta"></div>
            </div>

            <div class="dala-surface progress-card">
              <button type="button" id="btn-toggle-tasks" class="progress-summary-btn dala-trans" aria-expanded="false">
                <div class="progress-left">
                  <span class="progress-check-badge" id="overview-check-badge">✓</span>
                  <span class="truncate" id="overview-summary-line" style="font-size:12.5px;"></span>
                </div>
                <div class="progress-right">
                  <span class="mono" id="overview-summary-stats"></span>
                  <span id="tasks-caret" class="caret-rot">›</span>
                </div>
              </button>
              <div id="tasks-acc" class="acc-wrap" aria-hidden="true" inert>
                <div class="acc-inner">
                  <div id="tasks-checklist" class="tasks-checklist"></div>
                </div>
              </div>
            </div>

            <div class="section-block">
              <div class="section-eyebrow" id="lbl-overview-threads"></div>
              <div id="overview-threads" class="threads-list"></div>
            </div>

            <div class="section-block">
              <div class="section-eyebrow" id="lbl-overview-team"></div>
              <div id="overview-team" class="team-grid"></div>
            </div>

            <div id="overview-history-section" class="section-block history-disclosure-section" hidden></div>
          </section>

          <!-- TAB 2: LIVE FEED / NATIVE CONVERSATION WINDOW -->
          <section id="pane-feed" class="pane-stack" hidden>
            <div class="board-toolbar">
              <div id="board-filters" class="board-filters"></div>
              <div class="mode-switch">
                <button type="button" id="btn-mode-chat" class="mode-switch-btn dala-trans active"></button>
                <button type="button" id="btn-mode-raw" class="mode-switch-btn dala-trans"></button>
              </div>
            </div>

            <div class="dala-surface board-window">
              <div id="board-window-header" class="board-window-header"></div>
              <div class="board-stream-wrap">
                <div id="board-stream" class="board-stream"></div>
                <button type="button" id="btn-feed-jump-latest" class="feed-jump-latest-btn dala-trans" hidden></button>
              </div>
              <div id="board-footer" class="board-footer"></div>
            </div>
          </section>

          <!-- TAB 3: MEMBERS -->
          <section id="pane-members" class="members-list" hidden></section>

          <!-- TAB 4: ORGANIC BEE-AVATAR CONSTELLATION GRAPH -->
          <section id="pane-graph" class="dala-surface graph-panel" hidden>
            <div class="graph-header">
              <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                <span style="color:var(--fg);font-weight:500;" id="lbl-graph-title"></span>
                <span id="lbl-graph-legend"></span>
              </div>
              <div style="display:flex;align-items:center;gap:10px;">
                <button type="button" id="btn-graph-relayout" class="dala-ghost-pill dala-trans" style="padding:3px 10px;font-size:11.5px;"></button>
                <span style="color:var(--saffron);" id="lbl-graph-hover-hint"></span>
              </div>
            </div>
            <div id="graph-stage" class="hive-stage graph-bg"></div>
          </section>
        </div>
      </div>

      <!-- =============================================================
           SCREEN B: DEDICATED SETTINGS VIEW (3 Clean Cards, Zero Avatar Clutter)
           ============================================================= -->
      <div id="screen-settings" class="screen-stack" hidden>
        <header class="settings-header">
          <div class="settings-header-left">
            <button type="button" id="btn-back-home" class="dala-ghost-pill dala-trans settings-back-btn">
              <span>←</span>
              <span id="lbl-back-home"></span>
            </button>
            <div>
              <h2 class="settings-title" id="lbl-settings-title"></h2>
              <div class="settings-sub" id="lbl-settings-sub"></div>
            </div>
          </div>
          <div class="settings-header-right">
            <span id="tag-scope-locale" class="scope-tag is-global" hidden></span>
            <button type="button" id="btn-locale" class="dala-ghost-pill dala-trans" style="padding:5px 12px;" data-busy-lock="1"></button>
          </div>
        </header>

        <!-- Bound aux_pane Settings Scope Toggle Bar -->
        <section id="settings-scope-bar" class="dala-surface settings-scope-bar" hidden>
          <div class="settings-scope-top">
            <div class="settings-scope-left">
              <span class="eyebrow" id="lbl-settings-scope-title"></span>
              <span id="settings-scope-badge" class="settings-scope-badge"></span>
            </div>
            <div class="settings-scope-controls">
              <div class="pill-seg" role="radiogroup">
                <button type="button" class="pill-seg-btn dala-trans" data-settings-scope="global" data-busy-lock="1" id="btn-scope-global"></button>
                <button type="button" class="pill-seg-btn dala-trans" data-settings-scope="conversation" data-busy-lock="1" id="btn-scope-conversation"></button>
              </div>
              <button type="button" id="btn-reset-conv-overrides" class="dala-ghost-pill dala-trans settings-reset-btn" data-busy-lock="1" hidden></button>
            </div>
          </div>
          <div id="scope-reset-confirm" class="scope-reset-confirm" hidden role="alert">
            <span id="scope-reset-confirm-text" class="scope-reset-confirm-text"></span>
            <div class="scope-reset-confirm-actions">
              <button type="button" id="btn-reset-conv-confirm" class="dala-danger-pill is-solid dala-trans btn-confirm-sm" data-busy-lock="1"></button>
              <button type="button" id="btn-reset-conv-cancel" class="dala-ghost-pill dala-trans btn-confirm-sm"></button>
            </div>
          </div>
          <div class="settings-scope-hint" id="settings-scope-hint"></div>
        </section>

        <!-- Settings Cards Host (Codex Quota, Approval, Strategy & Models, Reclaim) -->
        <div id="settings-cards-host" class="settings-cards-host">
        <!-- Card 1 (Top): Codex Device & Quota Status -->
        <section id="card-codex-status" class="dala-surface settings-card codex-status-card">
          <div class="codex-card-head">
            <div class="codex-head-left">
              <div class="eyebrow" id="lbl-codex-card-title"></div>
              <span id="tag-scope-codex" class="scope-tag is-global" hidden></span>
              <span class="codex-source-badge" id="codex-source-badge"></span>
            </div>
            <button type="button" id="btn-refresh-codex" class="dala-ghost-pill dala-trans" style="padding:4px 12px;font-size:11.5px;"></button>
          </div>
          <div id="codex-account-bar" class="codex-account-bar"></div>
          <div id="codex-quota-grid" class="quota-windows-grid"></div>
          <div id="codex-alerts-stack" class="codex-alerts-stack" hidden></div>
          <div id="codex-device-pills" class="codex-device-pills"></div>
        </section>

        <!-- Card 2: Launch Approval -->
        <section id="card-policy-approval" class="dala-surface settings-card">
          <div class="settings-card-row">
            <div>
              <div class="card-eyebrow-row">
                <div class="eyebrow" id="lbl-approval-mode"></div>
                <span id="tag-scope-approval" class="scope-tag" hidden></span>
              </div>
              <div class="settings-card-desc" id="lbl-approval-desc"></div>
            </div>
            <div class="pill-seg" role="radiogroup">
              <button type="button" class="pill-seg-btn dala-trans" data-approval="confirm" data-busy-lock="1" id="btn-approval-confirm"></button>
              <button type="button" class="pill-seg-btn dala-trans" data-approval="auto" data-busy-lock="1" id="btn-approval-auto"></button>
            </div>
          </div>
        </section>

        <!-- Card 3: Coupled Model Strategy & Model List -->
        <section id="card-policy-models" class="dala-surface models-card">
          <div class="models-card-head">
            <div>
              <div class="card-eyebrow-row">
                <div class="eyebrow" id="lbl-strategy-models"></div>
                <span id="tag-scope-models" class="scope-tag" hidden></span>
              </div>
              <div class="settings-card-desc" id="lbl-strategy-models-desc"></div>
            </div>
            <div class="pill-seg" role="radiogroup">
              <button type="button" class="pill-seg-btn dala-trans" data-selection="global_fixed" data-busy-lock="1" id="btn-selection-global"></button>
              <button type="button" class="pill-seg-btn dala-trans" data-selection="agent_auto" data-busy-lock="1" id="btn-selection-agent"></button>
            </div>
          </div>

          <div id="models-body-wrap" class="models-card-body">
            <div class="settings-card-row service-tier-row">
              <div>
                <div class="eyebrow" id="lbl-service-tier"></div>
                <div class="settings-card-desc" id="lbl-service-tier-desc"></div>
              </div>
              <div class="pill-seg" role="group" aria-labelledby="lbl-service-tier" aria-describedby="lbl-service-tier-desc">
                ${Object.keys(SERVICE_TIER_LABELS).map((tier) => `
                  <button type="button" class="pill-seg-btn dala-trans" data-service-tier="${tier}" data-busy-lock="1"></button>
                `).join('')}
              </div>
            </div>
            <div id="models-empty" class="tiny" style="text-align:center;padding:18px;" hidden></div>
            <div id="models-surface" hidden style="display:flex;flex-direction:column;gap:12px;">
              <div class="models-toolbar">
                <div>
                  <div class="models-section-title" id="models-section-title"></div>
                  <div class="models-section-hint" id="models-section-hint"></div>
                </div>
                <button type="button" id="btn-select-all-visible" class="dala-ghost-pill dala-trans" style="padding:4px 12px;" data-busy-lock="1"></button>
              </div>
              <div id="models-whitelist-warn" class="whitelist-warn-banner" role="alert" hidden></div>
              <div id="models-groups-list" class="models-scroll-list"></div>
            </div>
          </div>
        </section>

        <section id="card-worker-guards" class="dala-surface settings-card">
          <div class="card-eyebrow-row">
            <div class="eyebrow" id="lbl-worker-guards"></div>
            <span id="tag-scope-guards" class="scope-tag" hidden></span>
          </div>
          ${WORKER_GUARDS.map(({ key }) => `
            <div class="settings-card-row">
              <span id="lbl-${key}"></span>
              <div class="pill-seg" role="group" aria-labelledby="lbl-${key}" data-guard="${key}"></div>
            </div>
          `).join('')}
        </section>

        <!-- Advanced · History Archive & Worktree Cleanup (collapsed by default) -->
        <section id="card-reclaim" class="dala-surface settings-card reclaim-disclosure">
          <button
            type="button"
            id="btn-toggle-reclaim"
            class="reclaim-toggle-btn dala-trans"
            aria-expanded="false"
            aria-controls="reclaim-body-acc"
          >
            <div class="reclaim-toggle-left">
              <span class="reclaim-caret" aria-hidden="true">▸</span>
              <div class="reclaim-toggle-copy">
                <div class="card-eyebrow-row">
                  <span class="eyebrow" id="lbl-reclaim-title"></span>
                  <span id="tag-scope-reclaim" class="scope-tag is-global" hidden></span>
                  <span id="rc-header-dirty-badge" class="reclaim-header-dirty" hidden></span>
                </div>
                <div class="settings-card-desc" id="lbl-reclaim-collapsed-hint"></div>
              </div>
            </div>
            <span class="tiny mono reclaim-toggle-meta" id="rc-collapsed-summary"></span>
          </button>

          <div id="reclaim-body-acc" class="acc-wrap" aria-hidden="true" inert>
            <div class="acc-inner">
              <div class="reclaim-stack reclaim-body-inner">
                <div class="settings-card-row">
                  <div class="settings-card-desc" id="lbl-reclaim-desc"></div>
                  <span class="tiny mono" id="rc-last"></span>
                </div>

                <div class="reclaim-stats-row">
                  <span class="reclaim-stat-pill" id="rc-sess"></span>
                  <span class="reclaim-stat-pill" id="rc-wt"></span>
                  <span class="reclaim-stat-pill" id="rc-archived" hidden></span>
                  <span class="reclaim-stat-pill is-dirty" id="rc-dirty" hidden></span>
                </div>

                <div class="reclaim-grid">
                  <div class="reclaim-control-row">
                    <span id="lbl-rc-auto"></span>
                    <div class="pill-seg" role="radiogroup">
                      <button type="button" class="pill-seg-btn dala-trans" data-reclaim-auto="on" data-busy-lock="1" id="btn-rc-auto-on"></button>
                      <button type="button" class="pill-seg-btn dala-trans" data-reclaim-auto="off" data-busy-lock="1" id="btn-rc-auto-off"></button>
                    </div>
                  </div>
                  <div class="reclaim-control-row">
                    <span id="lbl-rc-ttl"></span>
                    <div class="pill-seg" role="radiogroup">
                      <button type="button" class="pill-seg-btn dala-trans" data-reclaim-ttl="1" data-busy-lock="1" id="btn-rc-ttl-1"></button>
                      <button type="button" class="pill-seg-btn dala-trans" data-reclaim-ttl="4" data-busy-lock="1" id="btn-rc-ttl-4"></button>
                      <button type="button" class="pill-seg-btn dala-trans" data-reclaim-ttl="24" data-busy-lock="1" id="btn-rc-ttl-24"></button>
                      <button type="button" class="pill-seg-btn dala-trans" data-reclaim-ttl="168" data-busy-lock="1" id="btn-rc-ttl-168"></button>
                    </div>
                  </div>
                </div>

                <div class="reclaim-check-row dala-trans" id="row-rc-skip-dirty" role="checkbox" tabindex="0" aria-checked="true">
                  <div>
                    <div style="font-size:12px;color:var(--fg);" id="lbl-rc-skip-dirty"></div>
                    <div class="tiny" id="hint-rc-skip-dirty"></div>
                  </div>
                  <span class="check-badge checked" id="badge-rc-skip-dirty" aria-hidden="true">✓</span>
                </div>

                <div class="reclaim-actions-section">
                  <div class="reclaim-btn-row">
                    <button type="button" id="rc-btn-safe" class="dala-pill-cta dala-trans" style="padding:7px 16px;"></button>
                    <button type="button" id="rc-btn-dirty" class="dala-warn-pill dala-trans" hidden></button>
                  </div>
                  <div id="rc-confirm-acc" class="acc-wrap" aria-hidden="true" inert>
                    <div class="acc-inner">
                      <div id="rc-confirm-box" class="reclaim-confirm-box"></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
        </div>
      </div>

    </div>
  `;

  // Cache DOM refs
  dom.shell = document.getElementById('shell');
  dom.toastLayer = document.getElementById('toast-layer');
  dom.screenHome = document.getElementById('screen-home');
  dom.screenSettings = document.getElementById('screen-settings');

  dom.homeTitle = document.getElementById('home-title');
  dom.stopAllArea = document.getElementById('stop-all-area');
  dom.homeRunBadge = document.getElementById('home-run-badge');
  dom.homeRunBadgeText = document.getElementById('home-run-badge-text');
  dom.btnRefresh = document.getElementById('btn-refresh');
  dom.homeQuotaPill = document.getElementById('home-quota-pill');
  dom.homeQuotaText = document.getElementById('home-quota-text');
  dom.btnOpenSettings = document.getElementById('btn-open-settings');
  dom.lblSettingsBtn = document.getElementById('lbl-settings-btn');
  dom.settingsDirtyDot = document.getElementById('settings-dirty-dot');

  dom.convPlanBar = document.getElementById('conv-plan-bar');
  dom.lblConvPlanPicker = document.getElementById('lbl-conv-plan-picker');
  dom.convPlanSelect = document.getElementById('conv-plan-select');
  dom.convTurnBadge = document.getElementById('conv-turn-badge');
  dom.newActivePlanBanner = document.getElementById('new-active-plan-banner');
  dom.newActivePlanText = document.getElementById('new-active-plan-text');
  dom.btnSwitchLatestActive = document.getElementById('btn-switch-latest-active');

  dom.auxUnboundCard = document.getElementById('aux-unbound-card');
  dom.auxUnboundTitle = document.getElementById('aux-unbound-title');
  dom.auxUnboundDesc = document.getElementById('aux-unbound-desc');
  dom.auxUnboundSessionsHead = document.getElementById('aux-unbound-sessions-head');
  dom.auxUnboundSessions = document.getElementById('aux-unbound-sessions');
  dom.btnUnboundSettings = document.getElementById('btn-unbound-settings');

  dom.homeTabBar = document.getElementById('home-tab-bar');
  dom.homeTabRail = document.getElementById('home-tab-rail');
  dom.homeTabIndicator = document.getElementById('home-tab-indicator');
  dom.homePolicyHint = document.getElementById('home-policy-hint');
  dom.lblTabOverview = document.getElementById('lbl-tab-overview');
  dom.lblTabFeed = document.getElementById('lbl-tab-feed');
  dom.cntTabFeed = document.getElementById('cnt-tab-feed');
  dom.lblTabWorkers = document.getElementById('lbl-tab-workers');
  dom.cntTabWorkers = document.getElementById('cnt-tab-workers');
  dom.lblTabGraph = document.getElementById('lbl-tab-graph');

  dom.homeEmpty = document.getElementById('home-empty');
  dom.homeEmptyTitle = document.getElementById('home-empty-title');
  dom.homeEmptyHint = document.getElementById('home-empty-hint');
  dom.btnHomeRetry = document.getElementById('btn-home-retry');
  dom.btnReconnectSidecar = document.getElementById('btn-reconnect-sidecar');
  dom.btnEmptySwitchLatest = document.getElementById('btn-empty-switch-latest');
  dom.btnEmptySettings = document.getElementById('btn-empty-settings');
  dom.homeBoard = document.getElementById('home-board');

  dom.paneOverview = document.getElementById('pane-overview');
  dom.autoWakeBanner = document.getElementById('autowake-status-banner');
  dom.lblGoalEyebrow = document.getElementById('lbl-goal-eyebrow');
  dom.overviewGoalText = document.getElementById('overview-goal-text');
  dom.overviewGoalMeta = document.getElementById('overview-goal-meta');
  dom.btnToggleTasks = document.getElementById('btn-toggle-tasks');
  dom.overviewCheckBadge = document.getElementById('overview-check-badge');
  dom.overviewSummaryLine = document.getElementById('overview-summary-line');
  dom.overviewSummaryStats = document.getElementById('overview-summary-stats');
  dom.tasksCaret = document.getElementById('tasks-caret');
  dom.tasksAcc = document.getElementById('tasks-acc');
  dom.tasksChecklist = document.getElementById('tasks-checklist');
  dom.lblOverviewThreads = document.getElementById('lbl-overview-threads');
  dom.overviewThreads = document.getElementById('overview-threads');
  dom.lblOverviewTeam = document.getElementById('lbl-overview-team');
  dom.overviewTeam = document.getElementById('overview-team');
  dom.overviewHistorySection = document.getElementById('overview-history-section');

  dom.paneFeed = document.getElementById('pane-feed');
  dom.boardFilters = document.getElementById('board-filters');
  dom.btnModeChat = document.getElementById('btn-mode-chat');
  dom.btnModeRaw = document.getElementById('btn-mode-raw');
  dom.boardWindowHeader = document.getElementById('board-window-header');
  dom.boardStream = document.getElementById('board-stream');
  dom.btnFeedJumpLatest = document.getElementById('btn-feed-jump-latest');
  dom.boardFooter = document.getElementById('board-footer');

  dom.paneMembers = document.getElementById('pane-members');

  dom.paneGraph = document.getElementById('pane-graph');
  dom.lblGraphTitle = document.getElementById('lbl-graph-title');
  dom.lblGraphLegend = document.getElementById('lbl-graph-legend');
  dom.btnGraphRelayout = document.getElementById('btn-graph-relayout');
  dom.lblGraphHoverHint = document.getElementById('lbl-graph-hover-hint');
  dom.graphStage = document.getElementById('graph-stage');

  // Settings refs
  dom.btnBackHome = document.getElementById('btn-back-home');
  dom.lblBackHome = document.getElementById('lbl-back-home');
  dom.lblSettingsTitle = document.getElementById('lbl-settings-title');
  dom.lblSettingsSub = document.getElementById('lbl-settings-sub');
  dom.tagScopeLocale = document.getElementById('tag-scope-locale');
  dom.btnLocale = document.getElementById('btn-locale');
  dom.settingsScopeBar = document.getElementById('settings-scope-bar');
  dom.lblSettingsScopeTitle = document.getElementById('lbl-settings-scope-title');
  dom.settingsScopeBadge = document.getElementById('settings-scope-badge');
  dom.btnScopeGlobal = document.getElementById('btn-scope-global');
  dom.btnScopeConversation = document.getElementById('btn-scope-conversation');
  dom.btnResetConvOverrides = document.getElementById('btn-reset-conv-overrides');
  dom.scopeResetConfirm = document.getElementById('scope-reset-confirm');
  dom.scopeResetConfirmText = document.getElementById('scope-reset-confirm-text');
  dom.btnResetConvConfirm = document.getElementById('btn-reset-conv-confirm');
  dom.btnResetConvCancel = document.getElementById('btn-reset-conv-cancel');
  dom.settingsScopeHint = document.getElementById('settings-scope-hint');
  dom.settingsCardsHost = document.getElementById('settings-cards-host');
  dom.cardCodexStatus = document.getElementById('card-codex-status');
  dom.tagScopeCodex = document.getElementById('tag-scope-codex');
  dom.cardApproval = document.getElementById('card-policy-approval');
  dom.tagScopeApproval = document.getElementById('tag-scope-approval');
  dom.cardModels = document.getElementById('card-policy-models');
  dom.serviceTierButtons = dom.cardModels.querySelectorAll('[data-service-tier]');
  dom.tagScopeModels = document.getElementById('tag-scope-models');
  dom.cardGuards = document.getElementById('card-worker-guards');
  dom.tagScopeGuards = document.getElementById('tag-scope-guards');
  dom.cardReclaim = document.getElementById('card-reclaim');
  dom.btnToggleReclaim = document.getElementById('btn-toggle-reclaim');
  dom.reclaimBodyAcc = document.getElementById('reclaim-body-acc');
  dom.lblReclaimCollapsedHint = document.getElementById('lbl-reclaim-collapsed-hint');
  dom.rcHeaderDirtyBadge = document.getElementById('rc-header-dirty-badge');
  dom.rcCollapsedSummary = document.getElementById('rc-collapsed-summary');
  dom.tagScopeReclaim = document.getElementById('tag-scope-reclaim');
  dom.lblCodexCardTitle = document.getElementById('lbl-codex-card-title');
  dom.codexSourceBadge = document.getElementById('codex-source-badge');
  dom.btnRefreshCodex = document.getElementById('btn-refresh-codex');
  dom.codexAccountBar = document.getElementById('codex-account-bar');
  dom.codexQuotaGrid = document.getElementById('codex-quota-grid');
  dom.codexAlertsStack = document.getElementById('codex-alerts-stack');
  dom.codexDevicePills = document.getElementById('codex-device-pills');
  dom.lblApprovalMode = document.getElementById('lbl-approval-mode');
  dom.lblApprovalDesc = document.getElementById('lbl-approval-desc');
  dom.btnApprovalConfirm = document.getElementById('btn-approval-confirm');
  dom.btnApprovalAuto = document.getElementById('btn-approval-auto');
  dom.lblStrategyModels = document.getElementById('lbl-strategy-models');
  dom.lblStrategyModelsDesc = document.getElementById('lbl-strategy-models-desc');
  dom.btnSelectionGlobal = document.getElementById('btn-selection-global');
  dom.btnSelectionAgent = document.getElementById('btn-selection-agent');
  dom.modelsBodyWrap = document.getElementById('models-body-wrap');
  dom.modelsEmpty = document.getElementById('models-empty');
  dom.modelsSurface = document.getElementById('models-surface');
  dom.modelsSectionTitle = document.getElementById('models-section-title');
  dom.modelsSectionHint = document.getElementById('models-section-hint');
  dom.btnSelectAllVisible = document.getElementById('btn-select-all-visible');
  dom.modelsWhitelistWarn = document.getElementById('models-whitelist-warn');
  dom.modelsGroupsList = document.getElementById('models-groups-list');

  dom.lblReclaimTitle = document.getElementById('lbl-reclaim-title');
  dom.lblReclaimDesc = document.getElementById('lbl-reclaim-desc');
  dom.rcLast = document.getElementById('rc-last');
  dom.rcSess = document.getElementById('rc-sess');
  dom.rcWt = document.getElementById('rc-wt');
  dom.rcArchived = document.getElementById('rc-archived');
  dom.rcDirty = document.getElementById('rc-dirty');
  dom.lblRcAuto = document.getElementById('lbl-rc-auto');
  dom.btnRcAutoOn = document.getElementById('btn-rc-auto-on');
  dom.btnRcAutoOff = document.getElementById('btn-rc-auto-off');
  dom.lblRcTtl = document.getElementById('lbl-rc-ttl');
  dom.btnRcTtl1 = document.getElementById('btn-rc-ttl-1');
  dom.btnRcTtl4 = document.getElementById('btn-rc-ttl-4');
  dom.btnRcTtl24 = document.getElementById('btn-rc-ttl-24');
  dom.btnRcTtl168 = document.getElementById('btn-rc-ttl-168');
  dom.rowRcSkipDirty = document.getElementById('row-rc-skip-dirty');
  dom.lblRcSkipDirty = document.getElementById('lbl-rc-skip-dirty');
  dom.hintRcSkipDirty = document.getElementById('hint-rc-skip-dirty');
  dom.badgeRcSkipDirty = document.getElementById('badge-rc-skip-dirty');
  dom.rcBtnSafe = document.getElementById('rc-btn-safe');
  dom.rcBtnDirty = document.getElementById('rc-btn-dirty');
  dom.rcConfirmAcc = document.getElementById('rc-confirm-acc');
  dom.rcConfirmBox = document.getElementById('rc-confirm-box');

  bindEventsOnce();
  state.mounted = true;
  patchStaticI18n();
  setSubView('overview');
  setScreen(state.screen);
}

function bindEventsOnce() {
  dom.btnOpenSettings.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('settings');
  });
  dom.homeQuotaPill.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('settings', { scrollToSelectedModel: false });
    if (dom.cardCodexStatus) {
      dom.cardCodexStatus.classList.add('is-highlighted');
      dom.cardCodexStatus.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      setTimeout(() => dom.cardCodexStatus?.classList.remove('is-highlighted'), 1200);
    }
  });
  dom.btnRefreshCodex.addEventListener('click', () => {
    refreshCodexStatusAction(true);
  });
  dom.btnHomeRetry.addEventListener('click', () => {
    state.loadError = '';
    if (!state.dashboard) state.loadingInitial = true;
    patchMonitorViews();
    loadState(false);
  });
  dom.btnReconnectSidecar.addEventListener('click', () => loadState(false));
  dom.btnEmptySwitchLatest.addEventListener('click', () => {
    const targetPlanId = String(dom.btnEmptySwitchLatest.dataset.targetPlanId || '').trim();
    if (!targetPlanId) return;
    bumpContextGeneration();
    state.selectedPlanId = targetPlanId;
    state.boundPlanId = targetPlanId;
    state.userPinnedOldPlan = false;
    state.newerActivePlanNotice = null;
    state.boardFilter = FEED_FILTER_ALL;
    state.switchingContext = true;
    clearTransientMonitorContext();
    loadState(false);
  });
  dom.btnSwitchLatestActive.addEventListener('click', () => {
    const targetPlanId =
      String(dom.btnSwitchLatestActive.dataset.targetPlanId || '').trim() ||
      state.newerActivePlanNotice?.id ||
      '';
    if (!targetPlanId) return;
    bumpContextGeneration();
    state.selectedPlanId = targetPlanId;
    state.boundPlanId = targetPlanId;
    state.userPinnedOldPlan = false;
    state.newerActivePlanNotice = null;
    state.boardFilter = FEED_FILTER_ALL;
    state.switchingContext = true;
    clearTransientMonitorContext();
    loadState(false);
  });
  dom.btnEmptySettings.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('settings');
  });
  dom.btnUnboundSettings.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('settings');
  });
  dom.btnBackHome.addEventListener('click', () => {
    state.userPickedScreen = true;
    setScreen('home');
  });

  // F5: Manual refresh refreshes the currently viewed turn without forcibly unpinning
  // a historical turn the user intentionally selected (use #new-active-plan-banner to jump).
  dom.btnRefresh.addEventListener('click', () => {
    dom.btnRefresh.classList.remove('is-spinning');
    void dom.btnRefresh.offsetWidth;
    dom.btnRefresh.classList.add('is-spinning');
    loadState(false);
    refreshCodexStatusAction(false);
  });

  dom.btnLocale.addEventListener('click', () => {
    const nextLocale = getLocale() === 'en' ? 'zh-CN' : 'en';
    state.localeOverride = null;
    saveSettingsPatch({ locale: nextLocale }, () => t(nextLocale, 'toastLocaleSaved'));
  });

  // Settings scope toggle & inline two-step reset confirmation (bound aux_pane)
  [dom.btnScopeGlobal, dom.btnScopeConversation].forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextScope = btn.dataset.settingsScope === 'conversation' ? 'conversation' : 'global';
      if (state.settingsScope === nextScope && state.settingsScopeUserPicked) return;
      state.settingsScope = nextScope;
      state.settingsScopeUserPicked = true;
      state.resetOverridesArmed = false;
      patchSettingsView(true);
    });
  });
  dom.btnResetConvOverrides.addEventListener('click', () => {
    if (state.busy || dom.btnResetConvOverrides.disabled) return;
    state.resetOverridesArmed = !state.resetOverridesArmed;
    patchSettingsScopeBar();
  });
  dom.btnResetConvConfirm.addEventListener('click', () => {
    if (!state.resetOverridesArmed) return;
    state.resetOverridesArmed = false;
    resetConversationOverridesAction();
  });
  dom.btnResetConvCancel.addEventListener('click', () => {
    state.resetOverridesArmed = false;
    patchSettingsScopeBar();
  });

  // Tab rail clicks & WAI-ARIA arrow-key navigation (V22)
  const homeTabBtns = [...dom.homeTabRail.querySelectorAll('.home-tab')];
  homeTabBtns.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      setSubView(btn.dataset.subview);
      patchMonitorViews();
    });
    btn.addEventListener('keydown', (e) => {
      let targetIdx = -1;
      if (e.key === 'ArrowRight') targetIdx = (idx + 1) % homeTabBtns.length;
      else if (e.key === 'ArrowLeft') targetIdx = (idx - 1 + homeTabBtns.length) % homeTabBtns.length;
      else if (e.key === 'Home') targetIdx = 0;
      else if (e.key === 'End') targetIdx = homeTabBtns.length - 1;
      if (targetIdx < 0) return;
      e.preventDefault();
      const nextBtn = homeTabBtns[targetIdx];
      if (!nextBtn) return;
      setSubView(nextBtn.dataset.subview);
      patchMonitorViews();
      nextBtn.focus({ preventScroll: true });
    });
  });

  // Aux pane multi-turn session history selector
  dom.convPlanSelect.addEventListener('change', () => {
    const picked = dom.convPlanSelect.value;
    if (!picked || picked === state.selectedPlanId) return;
    const sc = state.dashboard;
    const rawConvPlans = Array.isArray(sc?.conversationPlans)
      ? sc.conversationPlans
      : Array.isArray(sc?.recentPlans)
        ? sc.recentPlans
        : [];
    const convPlans = filterExecutedConvPlans(rawConvPlans, sc?.activePlan);
    const latestId = getLatestCreationTurnId(convPlans);
    bumpContextGeneration();
    state.selectedPlanId = picked;
    state.boundPlanId = picked;
    state.userPinnedOldPlan = Boolean(latestId && picked !== latestId);
    state.boardFilter = FEED_FILTER_ALL;
    state.switchingContext = true;
    clearTransientMonitorContext();
    loadState(false);
  });

  // Aux pane cold-opened unbound session binding & Sidecar conversation jump
  dom.auxUnboundSessions.addEventListener('click', (e) => {
    const jumpBtn = e.target.closest('button[data-jump-conversation]');
    if (jumpBtn) {
      const cid = normalizeCid(jumpBtn.dataset.jumpConversation);
      if (cid) jumpToConversation(cid);
      return;
    }
    const bindBtn = e.target.closest('button[data-bind-session]');
    if (!bindBtn) return;
    const cid = String(bindBtn.dataset.bindSession || '').trim();
    if (!cid) return;
    activeSaveToken++;
    setBusy(false);
    bumpContextGeneration();
    state.boundConversationId = cid;
    state.selectedPlanId = null;
    state.boundPlanId = null;
    state.userPinnedOldPlan = false;
    state.newerActivePlanNotice = null;
    state.boardFilter = FEED_FILTER_ALL;
    state.settingsScopeUserPicked = false;
    state.switchingContext = true;
    clearTransientMonitorContext();
    showToast(t(getLocale(), 'toastSessionBound', { id: shortConversationId(cid) }), 'info');
    loadState(false);
  });

  // Overview progress summary accordion toggle
  dom.btnToggleTasks.addEventListener('click', () => {
    state.tasksOpen = !state.tasksOpen;
    dom.btnToggleTasks.setAttribute('aria-expanded', state.tasksOpen ? 'true' : 'false');
    dom.tasksAcc.classList.toggle('is-open', state.tasksOpen);
    dom.tasksAcc.setAttribute('aria-hidden', state.tasksOpen ? 'false' : 'true');
    dom.tasksAcc.inert = !state.tasksOpen;
    dom.tasksCaret.classList.toggle('is-open', state.tasksOpen);
  });

  // Delegated jump-to-chat clicks, retry actions & keyboard activation in Overview
  dom.paneOverview.addEventListener('click', (e) => {
    const wakeRetryBtn = e.target.closest('#btn-autowake-retry');
    if (wakeRetryBtn) {
      e.stopPropagation();
      const plan = state.dashboard?.activePlan;
      if (plan?.id) retryAutoWakeAction(plan.id);
      return;
    }
    const wakeCopyBtn = e.target.closest('#btn-autowake-copy');
    if (wakeCopyBtn) {
      e.stopPropagation();
      copyPlanSummaryAction(state.dashboard?.activePlan, state.dashboard?.workerStates || []);
      return;
    }
    const retryWorkerBtn = e.target.closest('button[data-retry-worker]');
    if (retryWorkerBtn) {
      e.stopPropagation();
      const plan = state.dashboard?.activePlan;
      const wName = retryWorkerBtn.dataset.retryWorker;
      if (plan?.id && wName) retryFailedWorkerAction(plan.id, wName);
      return;
    }
    const toggleHistPanelBtn = e.target.closest('button[data-toggle-hist-panel]');
    if (toggleHistPanelBtn) {
      e.stopPropagation();
      if (toggleHistPanelBtn.dataset.toggleHistPanel === 'overview') {
        state.overviewHistoryOpen = !state.overviewHistoryOpen;
        const plan = state.dashboard?.activePlan;
        if (plan) patchOverviewSubView(plan, state.dashboard?.workerStates || []);
      }
      return;
    }
    const archiveBtn = e.target.closest('button[data-archive-worker]');
    if (archiveBtn) {
      e.stopPropagation();
      const pId = archiveBtn.dataset.archivePlan;
      const wName = archiveBtn.dataset.archiveWorker;
      if (pId && wName) archiveWorkerAction(pId, wName);
      return;
    }
    const histRow = e.target.closest('[data-toggle-hist-worker]');
    if (histRow?.dataset?.toggleHistWorker) {
      const k = histRow.dataset.toggleHistWorker;
      if (state.expandedHistoricalKeys.has(k)) state.expandedHistoricalKeys.delete(k);
      else state.expandedHistoricalKeys.add(k);
      const plan = state.dashboard?.activePlan;
      if (plan) patchOverviewSubView(plan, state.dashboard?.workerStates || []);
      return;
    }
    const followupBtn = e.target.closest('button[data-followup-worker]');
    if (followupBtn) {
      e.stopPropagation();
      jumpToWorkerChat(followupBtn.dataset.followupWorker, { focusComposer: true });
      return;
    }
    const target = e.target.closest('[data-jump-worker]');
    if (target?.dataset?.jumpWorker) {
      jumpToWorkerChat(target.dataset.jumpWorker);
    }
  });
  dom.paneOverview.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button')) return;
    const histRow = e.target.closest('[data-toggle-hist-worker]');
    if (histRow?.dataset?.toggleHistWorker && e.target === histRow) {
      e.preventDefault();
      const k = histRow.dataset.toggleHistWorker;
      if (state.expandedHistoricalKeys.has(k)) state.expandedHistoricalKeys.delete(k);
      else state.expandedHistoricalKeys.add(k);
      const plan = state.dashboard?.activePlan;
      if (plan) patchOverviewSubView(plan, state.dashboard?.workerStates || []);
      return;
    }
    const target = e.target.closest('[data-jump-worker]');
    if (target?.dataset?.jumpWorker && e.target === target) {
      e.preventDefault();
      jumpToWorkerChat(target.dataset.jumpWorker);
    }
  });

  // Feed mode toggle
  dom.btnModeChat.addEventListener('click', () => {
    if (state.boardMode === 'chat') return;
    state.boardMode = 'chat';
    state.feedStickToBottom = true;
    patchFeedSubView(true);
    scheduleFeedScrollToBottom();
  });
  dom.btnModeRaw.addEventListener('click', () => {
    if (state.boardMode === 'raw') return;
    state.boardMode = 'raw';
    state.feedStickToBottom = true;
    patchFeedSubView(true);
    scheduleFeedScrollToBottom();
  });

  // Feed filter pills
  dom.boardFilters.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-filter], button[data-bf]');
    if (!btn) return;
    let next = FEED_FILTER_ALL;
    const dataFilter = btn.dataset.filter;
    if (dataFilter === 'all') {
      next = FEED_FILTER_ALL;
    } else if (typeof dataFilter === 'string' && dataFilter.startsWith('worker:')) {
      next = dataFilter.slice('worker:'.length);
    } else if (typeof btn.dataset.workerName === 'string' && btn.dataset.workerName) {
      next = btn.dataset.workerName;
    } else if (btn.dataset.bf && btn.dataset.bf !== 'all') {
      next = btn.dataset.bf;
    }
    if (next === state.boardFilter) return;
    state.boardFilter = next;
    clearSingleStopArm();
    state.feedStickToBottom = true;
    patchFeedSubView(true);
    scheduleFeedScrollToBottom();
  });

  // Feed scroll-up pause detection + "↓ Latest" floating pill
  dom.boardStream.addEventListener(
    'wheel',
    (e) => {
      if (e.deltaY < 0) {
        cancelScheduledFeedScroll();
      }
    },
    { passive: true },
  );
  dom.boardStream.addEventListener(
    'scroll',
    () => {
      const el = dom.boardStream;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (state.isProgrammaticFeedScroll) {
        // Ignore our own scroll-to-bottom / scroll-restore events, but still recognize an immediate
        // manual or scripted scroll-up away from the programmatic target.
        if (dist <= 36 || Math.abs(el.scrollTop - lastProgrammaticScrollTop) <= 2) {
          return;
        }
        cancelScheduledFeedScroll();
      }
      if (dist <= 36) {
        state.feedStickToBottom = true;
        if (dom.btnFeedJumpLatest) dom.btnFeedJumpLatest.hidden = true;
      } else if (el.scrollHeight > el.clientHeight + 36) {
        cancelScheduledFeedScroll();
        state.feedStickToBottom = false;
        if (dom.btnFeedJumpLatest) dom.btnFeedJumpLatest.hidden = false;
      }
    },
    { passive: true },
  );

  dom.btnFeedJumpLatest.addEventListener('click', () => {
    state.feedStickToBottom = true;
    dom.btnFeedJumpLatest.hidden = true;
    scrollFeedToBottomNow();
  });

  // Feed stream delegated clicks (step cards, copy, accordions, open single, open file, raw row)
  dom.boardStream.addEventListener('click', (e) => {
    if (handleMarkdownFileClick(e)) return;
    const copyCmdBtn = e.target.closest('button[data-copy-step-cmd]');
    if (copyCmdBtn) {
      e.stopPropagation();
      const stepKey = copyCmdBtn.dataset.copyStepCmd;
      const payload = stepPayloadByKey.get(stepKey);
      const text = payload?.command || '';
      if (!text) return;
      const loc = getLocale();
      copyTextToClipboard(text).then((ok) => {
        if (ok) {
          flashCopyButtonLabel(copyCmdBtn, t(loc, 'cmdCopied'), t(loc, 'cmdCopyCommand'));
          showToast(t(loc, 'cmdCopied'), 'info');
        } else {
          showToast(t(loc, 'toastCopyFailed'), 'warn');
        }
      });
      return;
    }
    const copyOutBtn = e.target.closest('button[data-copy-step-output]');
    if (copyOutBtn) {
      e.stopPropagation();
      const stepKey = copyOutBtn.dataset.copyStepOutput;
      const payload = stepPayloadByKey.get(stepKey);
      const text = payload?.output || '';
      if (!text) return;
      const loc = getLocale();
      copyTextToClipboard(text).then((ok) => {
        if (ok) {
          flashCopyButtonLabel(copyOutBtn, t(loc, 'cmdCopied'), t(loc, 'cmdCopyOutput'));
          showToast(t(loc, 'cmdCopied'), 'info');
        } else {
          showToast(t(loc, 'toastCopyFailed'), 'warn');
        }
      });
      return;
    }
    const stepToggleBtn = e.target.closest('button[data-toggle-step]');
    if (stepToggleBtn) {
      // Cancel any pending rAF scroll-to-bottom immediately so expanding a card between frames NEVER yanks scrollTop!
      cancelScheduledFeedScroll();
      const stepKey = stepToggleBtn.dataset.toggleStep;
      if (!stepKey) return;
      const willOpen = !state.expandedStepKeys.has(stepKey);
      if (willOpen) state.expandedStepKeys.add(stepKey);
      else state.expandedStepKeys.delete(stepKey);

      // In-place expand/collapse: preserves scroll position and NEVER yanks to bottom
      const card = stepToggleBtn.closest('.step-card');
      stepToggleBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      if (card) {
        card.classList.toggle('is-open', willOpen);
        const acc = card.querySelector('.step-expand-acc');
        if (acc) {
          acc.classList.toggle('is-open', willOpen);
          acc.setAttribute('aria-hidden', willOpen ? 'false' : 'true');
          acc.inert = !willOpen;
        }
        const chevron = stepToggleBtn.querySelector('.step-chevron');
        if (chevron) {
          chevron.classList.toggle('is-open', willOpen);
          if (card.dataset.stepKind === 'cmd') {
            chevron.title = t(getLocale(), willOpen ? 'cmdCollapseTitle' : 'cmdExpandTitle');
          }
        }
      }
      syncJumpLatestPill();
      return;
    }
    const workedBtn = e.target.closest('button[data-toggle-worked]');
    if (workedBtn) {
      cancelScheduledFeedScroll();
      const id = workedBtn.dataset.toggleWorked;
      const hadFocus = document.activeElement === workedBtn;
      if (state.expandedWorked.has(id)) state.expandedWorked.delete(id);
      else state.expandedWorked.add(id);
      patchFeedStreamOnly(false, { skipAutoScroll: true });
      if (hadFocus && id) {
        const esc =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
        dom.boardStream
          .querySelector(`button[data-toggle-worked="${esc}"]`)
          ?.focus({ preventScroll: true });
      }
      return;
    }
    const thoughtBtn = e.target.closest('button[data-toggle-thought]');
    if (thoughtBtn) {
      cancelScheduledFeedScroll();
      const id = thoughtBtn.dataset.toggleThought;
      const hadFocus = document.activeElement === thoughtBtn;
      if (state.expandedThoughts.has(id)) state.expandedThoughts.delete(id);
      else state.expandedThoughts.add(id);
      patchFeedStreamOnly(false, { skipAutoScroll: true });
      if (hadFocus && id) {
        const esc =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
        dom.boardStream
          .querySelector(`button[data-toggle-thought="${esc}"]`)
          ?.focus({ preventScroll: true });
      }
      return;
    }
    const openSingleBtn = e.target.closest('button[data-open-single]');
    if (openSingleBtn) {
      jumpToWorkerChat(openSingleBtn.dataset.openSingle);
      return;
    }
    const fileBtn = e.target.closest('button[data-open-file]');
    if (fileBtn) {
      openFileInAuxPaneOrCopy(fileBtn.dataset.openFile, fileBtn.dataset.baseDir);
      return;
    }
    const rawRow = e.target.closest('.raw-log-row[data-raw-key]');
    if (rawRow) {
      const k = rawRow.dataset.rawKey;
      if (state.expandedRawRows.has(k)) state.expandedRawRows.delete(k);
      else state.expandedRawRows.add(k);
      const isExp = state.expandedRawRows.has(k);
      rawRow.classList.toggle('is-expanded', isExp);
      rawRow.setAttribute('aria-expanded', isExp ? 'true' : 'false');
    }
  });
  dom.boardStream.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const rawRow = e.target.closest('.raw-log-row[data-raw-key]');
    if (rawRow && e.target === rawRow) {
      e.preventDefault();
      const k = rawRow.dataset.rawKey;
      if (state.expandedRawRows.has(k)) state.expandedRawRows.delete(k);
      else state.expandedRawRows.add(k);
      const isExp = state.expandedRawRows.has(k);
      rawRow.classList.toggle('is-expanded', isExp);
      rawRow.setAttribute('aria-expanded', isExp ? 'true' : 'false');
    }
  });

  // Members delegated clicks & keyboard accordion toggle
  const toggleMemberAccordion = (name, restoreFocus = false) => {
    if (!name) return;
    if (state.expandedMembers.has(name)) state.expandedMembers.delete(name);
    else state.expandedMembers.add(name);
    patchMembersSubView();
    if (restoreFocus) {
      const esc =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(name) : name;
      dom.paneMembers
        .querySelector(`[data-toggle-member="${esc}"]`)
        ?.focus({ preventScroll: true });
    }
  };
  dom.paneMembers.addEventListener('click', (e) => {
    if (handleMarkdownFileClick(e)) return;
    const toggleHistPanelBtn = e.target.closest('button[data-toggle-hist-panel]');
    if (toggleHistPanelBtn) {
      e.stopPropagation();
      if (toggleHistPanelBtn.dataset.toggleHistPanel === 'members') {
        state.membersHistoryOpen = !state.membersHistoryOpen;
        patchMembersSubView();
      }
      return;
    }
    const archiveBtn = e.target.closest('button[data-archive-worker]');
    if (archiveBtn) {
      e.stopPropagation();
      const pId = archiveBtn.dataset.archivePlan;
      const wName = archiveBtn.dataset.archiveWorker;
      if (pId && wName) archiveWorkerAction(pId, wName);
      return;
    }
    const histRow = e.target.closest('[data-toggle-hist-worker]');
    if (histRow?.dataset?.toggleHistWorker) {
      const k = histRow.dataset.toggleHistWorker;
      if (state.expandedHistoricalKeys.has(k)) state.expandedHistoricalKeys.delete(k);
      else state.expandedHistoricalKeys.add(k);
      patchMembersSubView();
      return;
    }
    const stopCardBtn = e.target.closest('button[data-stop-worker-card]');
    if (stopCardBtn) {
      e.stopPropagation();
      if (stopCardBtn.disabled) return;
      const plan = state.dashboard?.activePlan;
      const workerName = stopCardBtn.dataset.stopWorkerCard;
      if (!plan || !workerName) return;
      const singleStopKey = `${plan.id}:${workerName}`;
      if (state.stopSingleArmed === singleStopKey) {
        clearSingleStopArm();
        patchMembersSubView();
        patchFeedSubView(false);
        stopWorkerAction(plan.id, workerName, {
          expectedConversationId: state.dashboard?.boundConversationId || null,
          expectedSurface: state.surface,
        });
      } else {
        armSingleStop(singleStopKey);
        patchMembersSubView();
        patchFeedSubView(false);
      }
      return;
    }
    const retryWorkerBtn = e.target.closest('button[data-retry-worker]');
    if (retryWorkerBtn) {
      e.stopPropagation();
      const plan = state.dashboard?.activePlan;
      const wName = retryWorkerBtn.dataset.retryWorker;
      if (plan?.id && wName) retryFailedWorkerAction(plan.id, wName);
      return;
    }
    const followupBtn = e.target.closest('button[data-followup-worker]');
    if (followupBtn) {
      e.stopPropagation();
      jumpToWorkerChat(followupBtn.dataset.followupWorker, { focusComposer: true });
      return;
    }
    const winBtn = e.target.closest('button[data-open-win]');
    if (winBtn) {
      e.stopPropagation();
      jumpToWorkerChat(winBtn.dataset.openWin);
      return;
    }
    const fileBtn = e.target.closest('button[data-open-file]');
    if (fileBtn) {
      e.stopPropagation();
      openFileInAuxPaneOrCopy(fileBtn.dataset.openFile, fileBtn.dataset.baseDir);
      return;
    }
    const head = e.target.closest('[data-toggle-member]');
    if (head) {
      const hadFocus = document.activeElement === head;
      toggleMemberAccordion(head.dataset.toggleMember, hadFocus);
    }
  });

  // Cancel any armed single-stop confirmation when clicking elsewhere
  document.addEventListener('click', (e) => {
    if (!state.stopSingleArmed) return;
    if (
      e.target.closest(
        'button[data-stop-worker-card], #btn-single-stop-arm, #btn-single-stop-yes, #btn-single-stop-no, .stop-confirm-inline',
      )
    ) {
      return;
    }
    clearSingleStopArm({ rerender: true });
  });
  dom.paneMembers.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button')) return;
    const histRow = e.target.closest('[data-toggle-hist-worker]');
    if (histRow?.dataset?.toggleHistWorker && e.target === histRow) {
      e.preventDefault();
      const k = histRow.dataset.toggleHistWorker;
      if (state.expandedHistoricalKeys.has(k)) state.expandedHistoricalKeys.delete(k);
      else state.expandedHistoricalKeys.add(k);
      patchMembersSubView();
      return;
    }
    const head = e.target.closest('[data-toggle-member]');
    if (head && e.target === head) {
      e.preventDefault();
      toggleMemberAccordion(head.dataset.toggleMember, true);
    }
  });

  // Graph relayout button
  dom.btnGraphRelayout.addEventListener('click', () => {
    patchGraphSubView(true);
    showToast(t(getLocale(), 'graphRelayoutToast'), 'info');
  });

  // Settings: Approval mode
  dom.cardApproval.querySelectorAll('[data-approval]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.approval;
      saveSettingsPatch({ defaultApprovalMode: mode }, (loc) =>
        t(loc, mode === 'confirm' ? 'toastApprovalConfirm' : 'toastApprovalAuto'),
      );
    });
  });

  // Settings: Selection strategy (coupled to models list)
  dom.cardModels.querySelectorAll('[data-selection]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.selection;
      saveSettingsPatch(
        { modelSelectionMode: mode },
        (loc) => t(loc, mode === 'global_fixed' ? 'toastSelectionGlobal' : 'toastSelectionAgent'),
        true,
      );
    });
  });

  dom.serviceTierButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tier = btn.dataset.serviceTier;
      saveSettingsPatch({ defaultCodexServiceTier: tier }, (loc) =>
        t(loc, 'toastServiceTierSaved', { tier: t(loc, SERVICE_TIER_LABELS[tier]) }),
      );
    });
  });

  dom.cardGuards.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-guard-value]');
    if (!btn) return;
    const key = btn.closest('[data-guard]').dataset.guard;
    saveSettingsPatch({ [key]: Number(btn.dataset.guardValue) }, (loc) =>
      t(loc, 'toastWorkerGuardSaved', { setting: t(loc, key) }),
    );
  });

  // Settings: Select all standard models
  dom.btnSelectAllVisible.addEventListener('click', () => {
    if (state.busy || !state.dashboard) return;
    const allGroups = state.dashboard.catalog?.groups || [];
    const visibleGroup = allGroups.find((g) => !g.hidden);
    const visibleSlugs = (visibleGroup?.models || []).map((m) => m.slug);
    if (!visibleSlugs.length) return;
    saveSettingsPatch({ agentAllowedModels: visibleSlugs }, (loc) =>
      tPlural(loc, 'toastAgentAllVisible', visibleSlugs.length),
    );
  });

  // Settings: Models list interactions
  const activateModelRow = (row) => {
    if (!row || state.busy || !state.dashboard) return;
    const slug = row.dataset.modelSlug;
    if (!slug) return;
    const s = getDisplayedSettings();
    const selectionMode = s.modelSelectionMode === 'agent_auto' ? 'agent_auto' : 'global_fixed';

    if (selectionMode === 'global_fixed') {
      const m = findCatalogModelBySlug(slug);
      if (!m) return;
      const currentEff = s.defaultCodexEffort || 'high';
      const pickEff =
        currentEff === 'auto'
          ? 'auto'
          : m.supportedEfforts.includes(currentEff)
            ? currentEff
            : m.supportedEfforts.includes('high')
              ? 'high'
              : m.defaultReasoningLevel || m.supportedEfforts[0] || 'high';
      saveSettingsPatch({ defaultCodexModel: slug, defaultCodexEffort: pickEff }, (loc) =>
        t(loc, 'toastDefaultSaved', { model: slug, effort: formatEffortLabel(loc, pickEff) }),
      );
      return;
    }

    const { slugs: currentSlugs } = getEffectiveAgentAllowedSet(s);
    const currentSet = new Set(currentSlugs);
    if (currentSet.has(slug)) {
      if (currentSlugs.length <= 1) {
        showToast(t(getLocale(), 'toastAgentMinOne'), 'warn');
        return;
      }
      const nextSlugs = currentSlugs.filter((x) => x !== slug);
      saveSettingsPatch({ agentAllowedModels: nextSlugs }, (loc) =>
        tPlural(loc, 'toastAgentPoolSaved', nextSlugs.length),
      );
    } else {
      const allModels = state.dashboard.catalog?.allModels || [];
      const nextSet = new Set([...currentSlugs, slug]);
      const orderedNext = allModels.map((m) => m.slug).filter((x) => nextSet.has(x));
      if (!orderedNext.includes(slug)) orderedNext.push(slug);
      saveSettingsPatch({ agentAllowedModels: orderedNext }, (loc) =>
        tPlural(loc, 'toastAgentPoolSaved', orderedNext.length),
      );
    }
  };

  dom.modelsGroupsList.addEventListener('click', (e) => {
    const groupHead = e.target.closest('button.group-acc-head');
    if (groupHead) {
      const groupEl = groupHead.closest('.group-acc');
      const gKey = groupEl?.dataset?.groupKey;
      if (gKey) {
        if (state.openGroups.has(gKey)) state.openGroups.delete(gKey);
        else state.openGroups.add(gKey);
        const isOpen = state.openGroups.has(gKey);
        groupEl.classList.toggle('is-open', isOpen);
        groupHead.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        const wrap = groupEl.querySelector('.collapse-wrap');
        if (wrap) {
          wrap.classList.toggle('is-open', isOpen);
          wrap.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
          wrap.inert = !isOpen;
        }
      }
      return;
    }
    if (state.busy) return;
    const effBtn = e.target.closest('button[data-action="pick-effort"]');
    if (effBtn && !effBtn.disabled && !effBtn.classList.contains('is-readonly')) {
      e.stopPropagation();
      const slug = effBtn.dataset.slug;
      const effort = effBtn.dataset.effort;
      const s = getDisplayedSettings();
      const isAgent = s.modelSelectionMode === 'agent_auto';
      if (isAgent) {
        const entry = findCatalogModelBySlug(slug);
        saveSettingsPatch({ agentModelEfforts: { [slug]: effort } }, (loc) =>
          t(loc, 'toastAgentEffortSaved', {
            model: entry?.displayName || slug,
            effort: formatEffortLabel(loc, effort),
          }),
        );
      } else {
        saveSettingsPatch({ defaultCodexModel: slug, defaultCodexEffort: effort }, (loc) =>
          t(loc, 'toastDefaultSaved', { model: slug, effort: formatEffortLabel(loc, effort) }),
        );
      }
      return;
    }
    const row = e.target.closest('.model-row');
    if (row) activateModelRow(row);
  });

  dom.modelsGroupsList.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button[data-action="pick-effort"]')) return;
    const row = e.target.closest('.model-row');
    if (row && e.target === row) {
      e.preventDefault();
      activateModelRow(row);
    }
  });

  // Settings: Advanced Reclaim disclosure toggle (collapsed by default to prevent misclicks)
  dom.btnToggleReclaim.addEventListener('click', () => {
    state.reclaimOpen = !state.reclaimOpen;
    if (!state.reclaimOpen) {
      state.reclaimPending = null;
    }
    patchReclaimSettings();
  });

  // Settings: Reclaim controls (always global)
  dom.cardReclaim.querySelectorAll('[data-reclaim-auto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const enabled = btn.dataset.reclaimAuto === 'on';
      saveSettingsPatch({ autoReclaimEnabled: enabled }, (loc) =>
        t(loc, enabled ? 'toastReclaimAutoOn' : 'toastReclaimAutoOff'),
      );
    });
  });

  dom.cardReclaim.querySelectorAll('[data-reclaim-ttl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ttl = Number(btn.dataset.reclaimTtl);
      const ttlKey =
        ttl === 1
          ? 'reclaimTtl1h'
          : ttl === 4
            ? 'reclaimTtl4h'
            : ttl === 168
              ? 'reclaimTtl7d'
              : 'reclaimTtl24h';
      saveSettingsPatch({ reclaimTtlHours: ttl }, (loc) =>
        t(loc, 'toastReclaimTtlSaved', { ttl: t(loc, ttlKey) }),
      );
    });
  });

  const toggleSkipDirty = () => {
    if (state.busy || !state.dashboard) return;
    const cur = getGlobalSettings().reclaimSkipDirtyWorktrees !== false;
    const next = !cur;
    saveSettingsPatch({ reclaimSkipDirtyWorktrees: next }, (loc) =>
      t(loc, next ? 'toastReclaimSkipDirtyOn' : 'toastReclaimSkipDirtyOff'),
    );
  };
  dom.rowRcSkipDirty.addEventListener('click', toggleSkipDirty);
  dom.rowRcSkipDirty.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleSkipDirty();
    }
  });

  dom.rcBtnSafe.addEventListener('click', () => {
    if (state.reclaiming) return;
    state.reclaimPending = state.reclaimPending === 'safe' ? null : 'safe';
    patchReclaimSettings();
  });
  dom.rcBtnDirty.addEventListener('click', () => {
    if (state.reclaiming) return;
    state.reclaimPending = state.reclaimPending === 'dirty' ? null : 'dirty';
    patchReclaimSettings();
  });

  window.addEventListener('resize', () => {
    syncTabIndicator();
    if (state.screen === 'home' && state.swarmSubView === 'graph') {
      patchGraphSubView(false);
    }
  });

  // Multi-channel visibility wake observers on #shell (hidden 0x0 -> visible & intersection false -> true)
  if (dom.shell && typeof ResizeObserver === 'function') {
    let prevShellVisible = null;
    const ro = new ResizeObserver((entries) => {
      const rect = entries?.[0]?.contentRect || dom.shell.getBoundingClientRect();
      const isVisibleNow = Boolean(rect && rect.width > 0 && rect.height > 0);
      if (prevShellVisible === false && isVisibleNow) {
        onPaneBecameVisible();
      }
      prevShellVisible = isVisibleNow;
      if (isVisibleNow) {
        syncTabIndicator();
        if (state.screen === 'home' && state.swarmSubView === 'graph') {
          patchGraphSubView(false);
        }
      }
    });
    ro.observe(dom.shell);
  }
  if (dom.shell && typeof IntersectionObserver === 'function') {
    let prevIntersecting = null;
    const io = new IntersectionObserver((entries) => {
      const isInt = Boolean(entries?.[0]?.isIntersecting);
      if (prevIntersecting === false && isInt) {
        onPaneBecameVisible();
      }
      prevIntersecting = isInt;
    });
    io.observe(dom.shell);
  }
}

// =========================================================================
// STATIC I18N PATCH
// =========================================================================
function patchStaticI18n() {
  if (!state.mounted) return;
  const loc = getLocale();
  document.documentElement.lang = loc;

  dom.btnRefresh.title = t(loc, 'refreshTitle');
  dom.btnRefresh.setAttribute('aria-label', t(loc, 'refreshTitle'));
  dom.lblSettingsBtn.textContent = t(loc, 'settingsBtn');
  dom.btnOpenSettings.title = t(loc, 'settingsBtnTitle');
  dom.convPlanSelect.setAttribute('aria-label', t(loc, 'convPlanPickerAria'));

  dom.auxUnboundTitle.textContent = t(loc, 'auxUnboundTitle');
  dom.auxUnboundDesc.textContent = t(loc, 'auxUnboundDesc');
  dom.btnUnboundSettings.textContent = t(loc, 'openSettingsCta');

  dom.lblSettingsScopeTitle.textContent = t(loc, 'settingsScopeTitle');
  dom.btnResetConvOverrides.textContent = t(loc, 'settingsResetConvBtn');
  dom.btnResetConvOverrides.title = t(loc, 'settingsResetConvTitle');

  dom.lblTabOverview.textContent = t(loc, 'subviewOverview');
  dom.lblTabFeed.textContent = t(loc, 'subviewFeed');
  dom.lblTabWorkers.textContent = t(loc, 'subviewWorkers');
  dom.lblTabGraph.textContent = t(loc, 'subviewGraph');

  dom.homeEmptyTitle.textContent = t(loc, 'workersEmptyTitle');
  dom.homeEmptyHint.textContent = t(loc, 'workersEmptyHint');
  dom.btnHomeRetry.textContent = t(loc, 'cardRetryBtn');
  dom.btnEmptySettings.textContent = t(loc, 'openSettingsCta');

  dom.lblGoalEyebrow.textContent = t(loc, 'goalCardLabel');
  dom.lblOverviewTeam.textContent = t(loc, 'overviewTeamTitle');

  dom.btnModeChat.textContent = t(loc, 'feedModeChat');
  dom.btnModeRaw.textContent = t(loc, 'feedModeRaw');
  if (dom.btnFeedJumpLatest) {
    dom.btnFeedJumpLatest.textContent = t(loc, 'feedJumpLatest');
    dom.btnFeedJumpLatest.setAttribute('aria-label', t(loc, 'feedJumpLatest'));
  }

  dom.lblGraphTitle.textContent = t(loc, 'graphTitle');
  dom.lblGraphLegend.textContent = t(loc, 'graphLegend');
  dom.btnGraphRelayout.textContent = t(loc, 'graphRelayoutBtn');
  dom.lblGraphHoverHint.textContent = t(loc, 'graphHoverHint');

  // Settings
  dom.lblBackHome.textContent = t(loc, 'settingsBackBtn');
  dom.lblSettingsTitle.textContent = t(loc, 'settingsTitle');
  dom.lblSettingsSub.textContent = t(loc, 'settingsSub');
  dom.btnLocale.textContent = t(loc, 'langSwitchText');
  dom.btnLocale.title = t(loc, 'langSwitchTitle');
  dom.lblCodexCardTitle.textContent = t(loc, 'codexCardTitle');

  dom.lblApprovalMode.textContent = t(loc, 'approvalModeLabel');
  dom.lblApprovalDesc.textContent = t(loc, 'settingsApprovalDesc');
  dom.lblStrategyModels.textContent = t(loc, 'settingsStrategyModelsTitle');
  dom.lblStrategyModelsDesc.textContent = t(loc, 'settingsStrategyModelsDesc');
  document.getElementById('lbl-service-tier').textContent = t(loc, 'serviceTierTitle');
  document.getElementById('lbl-service-tier-desc').textContent = t(loc, 'serviceTierDesc');

  dom.lblReclaimTitle.textContent = t(loc, 'reclaimCardTitle');
  dom.lblReclaimCollapsedHint.textContent = t(loc, 'reclaimCollapsedHint');
  dom.lblReclaimDesc.textContent = t(loc, 'reclaimDesc');
  dom.lblRcAuto.textContent = t(loc, 'reclaimAutoLabel');
  dom.btnRcAutoOn.textContent = t(loc, 'reclaimOn');
  dom.btnRcAutoOff.textContent = t(loc, 'reclaimOff');
  dom.lblRcTtl.textContent = t(loc, 'reclaimTtlLabel');
  dom.btnRcTtl1.textContent = t(loc, 'reclaimTtl1h');
  dom.btnRcTtl4.textContent = t(loc, 'reclaimTtl4h');
  dom.btnRcTtl24.textContent = t(loc, 'reclaimTtl24h');
  dom.btnRcTtl168.textContent = t(loc, 'reclaimTtl7d');
  dom.lblRcSkipDirty.textContent = t(loc, 'reclaimSkipDirtyLabel');
  dom.hintRcSkipDirty.textContent = t(loc, 'reclaimSkipDirtyHint');
  dom.btnSelectAllVisible.textContent = t(loc, 'agentSelectAllVisible');
  dom.btnSelectAllVisible.title = t(loc, 'agentSelectAllTitle');
}

// =========================================================================
// HOME HEADER, SESSION MEMORY PICKER & MONITOR VIEWS
// =========================================================================
function planSummaryStatus(plan, activeMetrics = null) {
  if (!plan) return 'pending';
  const normStatus = normalizePlanStatus(plan);

  let total = 0;
  let running = 0;
  let stopping = 0;
  let failed = 0;
  let completed = 0;
  let interrupted = 0;
  let pending = 0;

  if (activeMetrics) {
    total = Number(activeMetrics.total || 0);
    running = Number(activeMetrics.running || 0);
    stopping = Number(activeMetrics.stopping || 0);
    failed = Number(activeMetrics.failed || 0);
    completed = Number(activeMetrics.completed || 0);
    interrupted = Number(activeMetrics.interrupted || 0);
    pending = Number(activeMetrics.pending || 0);
  } else {
    total = Number(plan.workerCount ?? plan.workers?.length ?? 0);
    running = Number(plan.runningCount || 0);
    stopping = Number(plan.stoppingCount || 0);
    failed = Number(plan.failedCount || 0);
    completed = Number(plan.completedCount || 0);
    interrupted = Number(plan.interruptedCount || 0) + Number(plan.cancelledCount || 0);
    pending = Number(plan.pendingCount || 0);

    if (Array.isArray(plan.workersSummary) && plan.workersSummary.length > 0) {
      let wsRun = 0;
      let wsStop = 0;
      let wsFail = 0;
      let wsDone = 0;
      let wsInt = 0;
      let wsPend = 0;
      for (const w of plan.workersSummary) {
        const wsNorm = normalizeAvatarStatus(w?.status);
        if (wsNorm === 'stopping') {
          wsRun++;
          wsStop++;
        } else if (wsNorm === 'running') wsRun++;
        else if (wsNorm === 'failed') wsFail++;
        else if (wsNorm === 'completed') wsDone++;
        else if (wsNorm === 'interrupted') wsInt++;
        else wsPend++;
      }
      running = Math.max(running, wsRun);
      stopping = Math.max(stopping, wsStop);
      failed = Math.max(failed, wsFail);
      completed = Math.max(completed, wsDone);
      interrupted = Math.max(interrupted, wsInt);
      pending = Math.max(pending, wsPend);
    }

    if (normStatus === 'launched' && total > 0) {
      const accounted = running + failed + completed + interrupted + pending;
      if (accounted < total) {
        pending += total - accounted;
      }
    }
  }

  if (running > 0 || stopping > 0) {
    return stopping > 0 && (running === 0 || stopping >= running) ? 'stopping' : 'running';
  }
  if (failed > 0) return 'failed';
  if (interrupted > 0 && (total === 0 || completed < total)) return 'interrupted';
  if (
    pending > 0 &&
    (normStatus === 'launched' || completed > 0) &&
    (total === 0 || completed < total)
  ) {
    return 'pending';
  }
  if (total > 0 && completed >= total) return 'completed';
  return normStatus;
}

function filterExecutedConvPlans(rawPlans, activePlan) {
  if (!Array.isArray(rawPlans)) return [];
  return rawPlans.filter((p) => {
    if (!p || !p.id) return false;
    const isActiveAwaiting =
      p.id === activePlan?.id && (p.status === 'awaiting_approval' || p.status === 'approved');
    if (p.executed === false) {
      return isActiveAwaiting;
    }
    return true;
  });
}

const POLICY_BLOCKED_ERROR_RE =
  /flagged\s+for\s+possible\s+cybersecurity\s+risk|daybreak\s+access|content\s+was\s+flagged|safety\s+system\s+blocked|policy\s+violation/i;

function isPolicyBlockedErrorText(errLike) {
  if (!errLike) return false;
  const text =
    typeof errLike === 'string'
      ? errLike
      : typeof errLike === 'object'
        ? String(errLike.message || errLike.error || '')
        : String(errLike);
  return Boolean(text && POLICY_BLOCKED_ERROR_RE.test(text));
}

function resolveUiWorkerResumability(plan, worker, st) {
  const eff = getWorkerEffectiveStatus(plan, st);
  const norm = normalizeAvatarStatus(eff);
  if (norm === 'running' || norm === 'stopping') {
    return { resumable: false, reason: 'active', policyBlocked: false };
  }
  const lastTurnErr =
    Array.isArray(st?.turns) && st.turns.length > 0
      ? st.turns[st.turns.length - 1]?.error || ''
      : '';
  const policyBlocked = Boolean(
    st?.policyBlocked === true ||
      (eff === 'failed' && (isPolicyBlockedErrorText(st?.error) || isPolicyBlockedErrorText(lastTurnErr))),
  );
  const threadId = st?.threadId ? String(st.threadId).trim() : '';
  if (!threadId) {
    return { resumable: false, reason: 'no_thread', policyBlocked };
  }
  if (st.archivedAt || st.memoryState === 'archived' || st.resumableReason === 'archived') {
    return { resumable: false, reason: 'archived', policyBlocked };
  }
  if (st.sessionReclaimedAt || st.reclaimedAt || st.resumableReason === 'session_reclaimed') {
    return { resumable: false, reason: 'session_reclaimed', policyBlocked };
  }
  const wsMode = String(st.workspace || worker?.workspace || '').trim();
  const isIsolatedWorktree = Boolean(
    st.worktreePath || st.worktreeReclaimedAt || wsMode === 'share' || wsMode === 'branch',
  );
  const workdirRemoved = Boolean(
    st.workingDirResumable === false ||
      st.resumableReason === 'workdir_removed' ||
      st.worktreeReclaimedAt ||
      (isIsolatedWorktree && st.worktreeCleaned),
  );
  if (workdirRemoved) {
    return { resumable: false, reason: 'workdir_removed', policyBlocked };
  }
  if (policyBlocked || st.resumableReason === 'policy_blocked') {
    return { resumable: false, reason: 'policy_blocked', policyBlocked: true };
  }
  if (st.resumable === false && st.resumableReason) {
    return { resumable: false, reason: st.resumableReason, policyBlocked };
  }
  return { resumable: true, reason: null, policyBlocked: false };
}

function formatNonResumableReasonPill(reason, loc) {
  if (reason === 'archived') {
    return { text: t(loc, 'workerNonResumableArchived'), cls: 'is-muted' };
  }
  if (reason === 'session_reclaimed') {
    return { text: t(loc, 'workerNonResumableReclaimed'), cls: 'is-warn' };
  }
  if (reason === 'workdir_removed') {
    return { text: t(loc, 'workerNonResumableWorkdir'), cls: 'is-warn' };
  }
  if (reason === 'policy_blocked') {
    return { text: t(loc, 'workerPolicyBlockedDetail'), cls: 'is-warn' };
  }
  if (reason === 'no_thread') {
    return { text: t(loc, 'workerNonResumableNoThread'), cls: 'is-muted' };
  }
  return null;
}

function resolvePlanMemoryBadge(plan, resolvedStatus, activePlan = null, workerStates = []) {
  if (!plan) return { kind: 'none', resumableCount: 0, totalCount: 0 };
  if (
    resolvedStatus === 'running' ||
    resolvedStatus === 'stopping' ||
    resolvedStatus === 'pending' ||
    resolvedStatus === 'awaiting_approval' ||
    resolvedStatus === 'approved'
  ) {
    return { kind: 'none', resumableCount: 0, totalCount: 0 };
  }

  let totalCount = Number(plan.workerCount || 0);
  let resumableCount = null;

  if (plan.id && plan.id === activePlan?.id && Array.isArray(activePlan.workers) && activePlan.workers.length > 0 && Array.isArray(workerStates) && workerStates.length > 0) {
    totalCount = activePlan.workers.length;
    resumableCount = activePlan.workers.reduce((acc, w) => {
      const st = workerStates.find((x) => x.workerName === w.name) || null;
      return acc + (resolveUiWorkerResumability(activePlan, w, st).resumable ? 1 : 0);
    }, 0);
  } else if (Array.isArray(plan.workersSummary) && plan.workersSummary.length > 0) {
    totalCount = plan.workersSummary.length;
    resumableCount = plan.workersSummary.filter((w) => w && w.resumable === true).length;
  } else if (Object.hasOwn(plan, 'resumableCount') && Number.isFinite(Number(plan.resumableCount))) {
    resumableCount = Math.max(0, Number(plan.resumableCount));
  } else if (plan.memoryState === 'archived' || plan.hasResumableThread === false) {
    resumableCount = 0;
  } else if (plan.hasResumableThread === true || plan.memoryState === 'resumable') {
    resumableCount = Math.max(1, totalCount);
  }

  if (resumableCount === null) {
    return { kind: 'none', resumableCount: 0, totalCount };
  }
  if (resumableCount <= 0 || plan.memoryState === 'archived') {
    return { kind: 'archived', resumableCount: 0, totalCount };
  }

  const isFailedOrStopped =
    resolvedStatus === 'failed' ||
    resolvedStatus === 'interrupted' ||
    resolvedStatus === 'cancelled';

  // Never show a loud full-green resumable badge on failed/interrupted/cancelled turns
  // or when only a subset of workers are resumable — show neutral X/N count instead.
  if (isFailedOrStopped || (totalCount > 0 && resumableCount < totalCount)) {
    return {
      kind: 'partial',
      resumableCount,
      totalCount: Math.max(totalCount, resumableCount),
    };
  }
  return {
    kind: 'all_resumable',
    resumableCount,
    totalCount: Math.max(totalCount, resumableCount),
  };
}

function hasExecutedWorkerEvidence(workerStates) {
  if (!Array.isArray(workerStates) || workerStates.length === 0) return false;
  return workerStates.some((ws) => {
    if (!ws) return false;
    if (ws.startedAt || ws.threadId) return true;
    if (Array.isArray(ws.turns) && ws.turns.length > 0) return true;
    if (Array.isArray(ws.recentEvents) && ws.recentEvents.length > 0) return true;
    const st = String(ws.status || '');
    return st === 'running' || st === 'stopping' || st === 'completed' || st === 'failed';
  });
}

function getEffectiveActivePlan(sc) {
  const plan = sc?.activePlan || null;
  if (!plan) return null;
  const hasExplicitPlanId = Boolean(state.selectedPlanId || state.toolInputHadPlanId);
  if (hasExplicitPlanId) return plan;
  const normStatus = normalizePlanStatus(plan);
  if (normStatus === 'cancelled' || normStatus === 'revision_requested') {
    const workerStates = sc?.workerStates || [];
    const explicitlyExecuted = plan.executed === true;
    const launched = Boolean(plan.launchedAt) || hasExecutedWorkerEvidence(workerStates);
    if (!explicitlyExecuted && !launched) {
      return null;
    }
  }
  return plan;
}

function isPlanTerminal(plan, workerStates = []) {
  if (!plan) return false;
  const metrics = collectPlanMetrics(plan, workerStates);
  const st = planSummaryStatus(plan, metrics);
  return (
    st === 'completed' ||
    st === 'failed' ||
    st === 'interrupted' ||
    st === 'cancelled' ||
    st === 'revision_requested'
  );
}

function findNewerActiveConversationPlan(sc) {
  if (!sc) return null;
  const rawPlans = Array.isArray(sc.conversationPlans) ? sc.conversationPlans : [];
  const plans = filterExecutedConvPlans(rawPlans, sc.activePlan);
  if (plans.length === 0) return null;
  const curPlan = sc.activePlan || null;
  const curId = state.selectedPlanId || curPlan?.id || null;
  if (!curId) return null;

  const curSummary = plans.find((p) => p.id === curId) || null;
  const curIsActive =
    curPlan && curPlan.id === curId
      ? !isPlanTerminal(curPlan, sc.workerStates || [])
      : curSummary
        ? isPlanSummaryActive(curSummary)
        : false;
  if (curIsActive) return null;

  const activeCandidates = plans.filter((p) => p && p.id && p.id !== curId && isPlanSummaryActive(p));
  if (activeCandidates.length === 0) return null;

  const curTime = Date.parse(curPlan?.createdAt || curSummary?.createdAt || '') || 0;
  const curIdx = plans.findIndex((p) => p.id === curId);
  const newer = activeCandidates.find((p) => {
    const pTime = Date.parse(p.createdAt || p.updatedAt || '') || 0;
    if (curTime > 0 && pTime > 0) return pTime >= curTime;
    const pIdx = plans.findIndex((x) => x.id === p.id);
    return curIdx < 0 || (pIdx >= 0 && pIdx < curIdx);
  });
  return newer || activeCandidates[0];
}

function patchNewActivePlanBanner() {
  if (!state.mounted || !dom.newActivePlanBanner) return;
  const notice = state.userPinnedOldPlan ? state.newerActivePlanNotice : null;
  if (!notice || !notice.id) {
    dom.newActivePlanBanner.hidden = true;
    dom.btnSwitchLatestActive.dataset.targetPlanId = '';
    return;
  }
  const loc = getLocale();
  dom.newActivePlanText.textContent = t(loc, 'newActivePlanBanner', {
    title: notice.title || notice.id,
  });
  dom.btnSwitchLatestActive.textContent = t(loc, 'switchToLatestActiveBtn');
  dom.btnSwitchLatestActive.dataset.targetPlanId = notice.id;
  dom.newActivePlanBanner.hidden = false;
}

function sortConvPlansByCreationOrder(convPlans) {
  if (!Array.isArray(convPlans) || convPlans.length === 0) return [];
  return [...convPlans].reverse().sort((a, b) => {
    const aTime = Date.parse(a.createdAt);
    const bTime = Date.parse(b.createdAt);
    if (Number.isFinite(aTime) && Number.isFinite(bTime)) {
      return aTime - bTime || a.id.localeCompare(b.id);
    }
    return (Number.isFinite(aTime) ? aTime : 0) - (Number.isFinite(bTime) ? bTime : 0);
  });
}

function getLatestCreationTurnId(convPlans) {
  if (!Array.isArray(convPlans) || convPlans.length === 0) return null;
  const creationOrder = sortConvPlansByCreationOrder(convPlans);
  return creationOrder.length > 0
    ? creationOrder[creationOrder.length - 1]?.id || null
    : convPlans[0]?.id || null;
}

function isSideConversationPlan(plan) {
  const boundConversationId = state.boundConversationId || state.dashboard?.boundConversationId;
  return Boolean(plan.parentConversationId && boundConversationId && plan.conversationId !== boundConversationId);
}

function patchConvPlanPicker() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const sc = state.dashboard;
  const hasBoundConv = Boolean(state.boundConversationId || sc.boundConversationId);
  const rawConvPlans = Array.isArray(sc.conversationPlans)
    ? sc.conversationPlans
    : hasBoundConv && Array.isArray(sc.recentPlans)
      ? sc.recentPlans
      : [];
  const convPlans = filterExecutedConvPlans(rawConvPlans, sc.activePlan);
  const showConvPicker =
    (hasBoundConv || Array.isArray(sc.conversationPlans)) && convPlans.length >= 2;
  dom.convPlanBar.hidden = !showConvPicker;
  if (!showConvPicker) {
    if (dom.convTurnBadge) dom.convTurnBadge.hidden = true;
    return;
  }

  dom.lblConvPlanPicker.textContent = tPlural(loc, 'convPlanPickerLabel', convPlans.length);

  const activePlan = sc.activePlan;
  const workerStates = sc.workerStates || [];
  const activeMetrics = activePlan ? collectPlanMetrics(activePlan, workerStates) : null;
  const resolveConvStatus = (p) =>
    planSummaryStatus(p, p.id === activePlan?.id ? activeMetrics : null);

  // Options are ordered by last activity, but editing an old round must preserve its creation-order turn number.
  // R29: Prefer server-computed 1-based turnNumber (computed across full history before 20-item slice).
  const creationOrder = sortConvPlansByCreationOrder(convPlans);
  const turnById = new Map(
    creationOrder.map((plan, index) => [
      plan.id,
      Number.isInteger(plan.turnNumber) && plan.turnNumber > 0 ? plan.turnNumber : index + 1,
    ]),
  );

  const latestTurnId = getLatestCreationTurnId(convPlans);

  const sig = convPlans
    .map((p) => {
      const st = resolveConvStatus(p);
      const memInfo = resolvePlanMemoryBadge(p, st, activePlan, workerStates);
      return `${p.id}|${isSideConversationPlan(p)}|${turnById.get(p.id)}|${st}|${memInfo.kind}:${memInfo.resumableCount}/${memInfo.totalCount}|${p.completedCount}/${p.workerCount}|${p.runningCount}|${p.stoppingCount || 0}|${p.swarmTitle || p.goal || p.id}|${p.updatedAt || p.createdAt || ''}|${loc}`;
    })
    .join(';;');

  if (dom.convPlanSelect.dataset.sig !== sig) {
    dom.convPlanSelect.dataset.sig = sig;
    const frag = document.createDocumentFragment();
    convPlans.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      const turnNum = turnById.get(p.id);
      const turnPrefix = t(loc, 'convTurnOptionPrefix', { turn: turnNum });
      const resolvedSt = resolveConvStatus(p);
      const stTxt = statusLabel(resolvedSt, loc, 'plan');
      const memInfo = resolvePlanMemoryBadge(p, resolvedSt, activePlan, workerStates);
      const memSuffix =
        memInfo.kind === 'archived' ? ` · ${t(loc, 'convMemoryArchived')}` : '';
      const timeStr = formatPlanTimeShort(p.updatedAt || p.createdAt);
      opt.textContent = `${turnPrefix} · [${stTxt}] ${p.swarmTitle || p.goal || p.id} (${p.completedCount || 0}/${p.workerCount || 0})${memSuffix}${timeStr ? ` · ${timeStr}` : ''}`;
      if (isSideConversationPlan(p)) opt.append(` · ${t(loc, 'btwSideBadge')}`);
      frag.appendChild(opt);
    });
    dom.convPlanSelect.replaceChildren(frag);
  }

  const activeId = sc.activePlan?.id || state.selectedPlanId || convPlans[0]?.id;
  if (activeId && dom.convPlanSelect.value !== activeId) {
    dom.convPlanSelect.value = activeId;
  }

  const isViewingOlderTurn = Boolean(activeId && latestTurnId && activeId !== latestTurnId);
  dom.convPlanBar.classList.toggle('is-historical', isViewingOlderTurn);
  dom.convPlanBar.dataset.historical = isViewingOlderTurn ? '1' : '0';

  if (dom.convTurnBadge) {
    const selectedSummary = convPlans.find((p) => p.id === activeId) || convPlans[0] || null;
    const selStatus = selectedSummary ? resolveConvStatus(selectedSummary) : null;
    const selMem = resolvePlanMemoryBadge(selectedSummary, selStatus, activePlan, workerStates);
    if (selMem.kind === 'archived') {
      dom.convTurnBadge.hidden = false;
      dom.convTurnBadge.className = 'conv-turn-badge is-archived';
      dom.convTurnBadge.textContent = t(loc, 'convMemoryArchived');
    } else if (selMem.kind === 'partial') {
      dom.convTurnBadge.hidden = false;
      dom.convTurnBadge.className = 'conv-turn-badge is-partial';
      dom.convTurnBadge.textContent = t(loc, 'convMemoryPartialResumable', {
        resumable: selMem.resumableCount,
        total: selMem.totalCount,
      });
    } else if (isViewingOlderTurn) {
      dom.convTurnBadge.hidden = false;
      dom.convTurnBadge.className = 'conv-turn-badge is-historical';
      dom.convTurnBadge.textContent = t(loc, 'convTurnHistoricalTag');
    } else {
      dom.convTurnBadge.hidden = true;
      dom.convTurnBadge.className = 'conv-turn-badge';
      dom.convTurnBadge.textContent = '';
    }
  }
}

function patchAuxUnboundCard() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const rawSessions = Array.isArray(state.dashboard.availableSessions)
    ? state.dashboard.availableSessions
    : [];
  const lastActiveCid = normalizeCid(state.dashboard.lastActiveConversationId);
  const sessions = [...rawSessions].sort((a, b) => {
    const aRecent = lastActiveCid && a?.conversationId === lastActiveCid ? 1 : 0;
    const bRecent = lastActiveCid && b?.conversationId === lastActiveCid ? 1 : 0;
    return bRecent - aRecent;
  });
  const showJump = canJumpConversation();

  dom.auxUnboundSessionsHead.textContent = t(loc, 'auxUnboundSessionsTitle', {
    count: sessions.length,
  });

  const sig = [
    loc,
    lastActiveCid || '',
    showJump ? '1' : '0',
    ...sessions.map(
      (s) =>
        `${s.conversationId}|${s.executedPlanCount ?? s.planCount ?? 0}|${s.activeCount || 0}|${s.hasResumableThread ? 1 : 0}|${s.latestTitle || ''}|${s.latestCwd || ''}|${s.updatedAt || ''}`,
    ),
  ].join(';;');

  if (dom.auxUnboundSessions.dataset.sig === sig) return;
  dom.auxUnboundSessions.dataset.sig = sig;

  if (!sessions.length) {
    dom.auxUnboundSessions.innerHTML = `<div class="aux-empty-hint">${escapeHtml(t(loc, 'auxUnboundNoSessions'))}</div>`;
    return;
  }

  dom.auxUnboundSessions.innerHTML = sessions
    .map((s) => {
      const isRecent = Boolean(lastActiveCid && s.conversationId === lastActiveCid);
      const title = s.latestTitle || s.latestGoal || shortConversationId(s.conversationId);
      const timeStr = formatPlanTimeShort(s.updatedAt);
      const turnsCount = Number(s.executedPlanCount ?? s.planCount ?? 1);
      const turnsText = tPlural(loc, 'auxUnboundTurns', turnsCount);
      const activeCount = Number(s.activeCount || 0);
      return `
        <div class="aux-session-row dala-trans${isRecent ? ' is-recent-active' : ''}">
          <div class="aux-session-info">
            <div class="aux-session-top">
              <span class="aux-session-title truncate" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
              ${isRecent ? `<span class="aux-recent-badge">${escapeHtml(t(loc, 'auxMostRecentBadge'))}</span>` : ''}
              <span class="aux-session-badge mono" title="${escapeHtml(s.conversationId)}">${escapeHtml(shortConversationId(s.conversationId))}</span>
              ${activeCount > 0 ? `<span class="aux-stat-chip is-running mono">${escapeHtml(t(loc, 'auxRunningTag', { count: activeCount }))}</span>` : ''}
            </div>
            <div class="aux-session-meta">
              <span class="aux-stat-chip mono">${escapeHtml(turnsText)}</span>
              ${s.latestCwd ? `<span class="aux-session-cwd mono truncate" title="${escapeHtml(s.latestCwd)}">${escapeHtml(s.latestCwd)}</span>` : ''}
              ${timeStr ? `<span class="tiny mono">${escapeHtml(timeStr)}</span>` : ''}
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            ${
              showJump
                ? `<button type="button" class="dala-ghost-pill dala-trans aux-jump-conv-btn" data-jump-conversation="${escapeHtml(s.conversationId)}" title="${escapeHtml(t(loc, 'auxJumpConvTitle'))}">${escapeHtml(t(loc, 'auxJumpConvBtn'))}</button>`
                : ''
            }
            <button type="button" class="dala-pill-cta dala-trans aux-bind-btn" data-bind-session="${escapeHtml(s.conversationId)}">${escapeHtml(t(loc, 'auxBindSessionBtn'))}</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function patchHomeHeader() {
  if (!state.mounted) return;
  const loc = getLocale();

  if (!state.dashboard) {
    dom.homeTitle.textContent = t(loc, 'brandTitle');
    dom.homeTitle.title = dom.homeTitle.textContent;
    dom.stopAllArea.innerHTML = '';
    dom.stopAllArea.dataset.sig = '';
    dom.homeRunBadge.className = 'run-status-badge';
    dom.homeRunBadge.dataset.status = 'pending';
    dom.homeRunBadgeText.textContent = t(loc, 'liveBadgeIdle');
    return;
  }

  const s = getEffectiveSettings();
  const stats = state.dashboard.reclaimStats || {};
  const codexStatus = state.dashboard.codexStatus || null;
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];

  const alerts = Array.isArray(codexStatus?.alerts) ? codexStatus.alerts : [];
  const hasDangerAlert = alerts.some((a) => a.severity === 'danger');
  const hasWarnAlert = alerts.some((a) => a.severity === 'warn');
  dom.settingsDirtyDot.hidden = !(stats.dirtyWorktrees > 0 || hasDangerAlert || hasWarnAlert);
  dom.settingsDirtyDot.classList.toggle('is-danger', hasDangerAlert);

  patchHomeQuotaPill();

  // Policy summary hint in tab rail
  const isSessionOverride = Boolean(state.boundConversationId && state.dashboard.overrideActive);
  const scopePrefix = isSessionOverride
    ? `${t(loc, 'policyScopeSessionTag')} · `
    : `${t(loc, 'policyScopeGlobalTag')} · `;
  dom.homePolicyHint.classList.toggle('is-override', isSessionOverride);
  if (s.modelSelectionMode === 'agent_auto') {
    const { slugs } = getEffectiveAgentAllowedSet(s);
    dom.homePolicyHint.textContent = `${scopePrefix}${tPlural(loc, 'readoutAgentAuto', slugs.length)}`;
  } else {
    const mEntry = findCatalogModelBySlug(s.defaultCodexModel);
    dom.homePolicyHint.textContent = `${scopePrefix}${t(loc, 'readoutGlobalFixed', {
      model: mEntry?.displayName || s.defaultCodexModel || 'gpt-6.2-sol',
    })}`;
  }

  if (!plan) {
    dom.homeTitle.textContent = t(loc, 'brandTitle');
    dom.homeTitle.title = dom.homeTitle.textContent;
    dom.stopAllArea.innerHTML = '';
    dom.stopAllArea.dataset.sig = '';
    dom.homeRunBadge.className = 'run-status-badge';
    dom.homeRunBadge.dataset.status = 'idle';
    dom.homeRunBadgeText.textContent = t(loc, 'liveBadgeIdle');
    return;
  }

  const persistentTeamTitle =
    state.dashboard?.sessionTeam?.teamName || plan.teamName || plan.swarmTitle || t(loc, 'brandTitle');
  dom.homeTitle.textContent = persistentTeamTitle;
  dom.homeTitle.title = persistentTeamTitle;

  const metrics = collectPlanMetrics(plan, workerStates);
  const summaryStatus = planSummaryStatus(plan, metrics);
  const hasActive = metrics.running > 0;
  const allActiveStopping = hasActive && metrics.stopping === metrics.running;

  const badgeToneMap = {
    running: { cls: 'is-running', text: t(loc, 'liveBadgeRunning') },
    stopping: { cls: 'is-stopping', text: t(loc, 'statusStopping') },
    completed: { cls: 'is-completed', text: t(loc, 'liveBadgeDone') },
    failed: { cls: 'is-failed', text: t(loc, 'statusFailed') },
    interrupted: { cls: 'is-interrupted', text: t(loc, 'statusInterrupted') },
    pending: { cls: 'is-pending', text: t(loc, 'statusPending') },
    awaiting_approval: { cls: 'is-pending', text: t(loc, 'statusAwaiting') },
    approved: { cls: 'is-pending', text: t(loc, 'statusApproved') },
    revision_requested: { cls: 'is-interrupted', text: t(loc, 'statusRevisionRequested') },
    cancelled: { cls: 'is-failed', text: t(loc, 'statusCancelled') },
  };
  const badgeInfo = badgeToneMap[summaryStatus] || { cls: '', text: t(loc, 'liveBadgeIdle') };
  dom.homeRunBadge.className = `run-status-badge${badgeInfo.cls ? ` ${badgeInfo.cls}` : ''}`;
  dom.homeRunBadge.dataset.status = summaryStatus;
  dom.homeRunBadgeText.textContent = badgeInfo.text;

  // Stop All with inline two-step confirmation (bound strictly to plan.id so auto-refreshing
  // to a newer Plan B immediately disarms Plan A's confirmation!)
  if (!hasActive) {
    state.stopAllArmedPlanId = null;
    dom.stopAllArea.innerHTML = '';
    dom.stopAllArea.dataset.sig = '';
    return;
  }

  const stoppingAll = state.stoppingKeys.has(`${plan.id}:__all__`) || allActiveStopping;
  if (stoppingAll || (state.stopAllArmedPlanId && state.stopAllArmedPlanId !== plan.id)) {
    state.stopAllArmedPlanId = null;
  }
  const isStopAllArmed = state.stopAllArmedPlanId === plan.id;
  const stopSig = `${plan.id}|${metrics.running}|${metrics.stopping}|${isStopAllArmed}|${stoppingAll}|${loc}`;
  if (dom.stopAllArea.dataset.sig === stopSig) return;
  dom.stopAllArea.dataset.sig = stopSig;

  if (!isStopAllArmed) {
    dom.stopAllArea.innerHTML = `<button type="button" id="btn-stop-all-arm" class="dala-danger-pill dala-trans" ${stoppingAll ? 'disabled' : ''} title="${escapeHtml(t(loc, 'workerStopAllTitle'))}">${escapeHtml(stoppingAll ? t(loc, 'statusStopping') : t(loc, 'workerStopAllBtn'))}</button>`;
    document.getElementById('btn-stop-all-arm')?.addEventListener('click', () => {
      if (stoppingAll) return;
      state.stopAllArmedPlanId = plan.id;
      patchHomeHeader();
    });
  } else {
    dom.stopAllArea.innerHTML = `
      <span class="stop-confirm-inline motion-enter">
        <span class="stop-confirm-label">${escapeHtml(t(loc, 'stopAllPrompt', { count: metrics.running }))}</span>
        <button type="button" id="btn-stop-all-yes" class="dala-danger-pill is-solid dala-trans btn-confirm-sm" ${stoppingAll ? 'disabled' : ''}>${escapeHtml(t(loc, 'confirmYes'))}</button>
        <button type="button" id="btn-stop-all-no" class="dala-ghost-pill dala-trans btn-confirm-sm">${escapeHtml(t(loc, 'confirmCancel'))}</button>
      </span>
    `;
    document.getElementById('btn-stop-all-yes')?.addEventListener('click', () => {
      if (state.stopAllArmedPlanId !== plan.id || state.dashboard?.activePlan?.id !== plan.id) {
        state.stopAllArmedPlanId = null;
        patchHomeHeader();
        return;
      }
      state.stopAllArmedPlanId = null;
      stopWorkerAction(plan.id, null, {
        expectedConversationId: state.dashboard?.boundConversationId || null,
        expectedSurface: state.surface,
      });
    });
    document.getElementById('btn-stop-all-no')?.addEventListener('click', () => {
      state.stopAllArmedPlanId = null;
      patchHomeHeader();
    });
  }
}

function patchMonitorViews() {
  if (!state.mounted) return;
  const loc = getLocale();
  dom.btnReconnectSidecar.hidden = !state.sidecarUnavailable;

  // Strict empty/error state priority:
  // 1. Loading -> 2. Load Error (with #btn-home-retry) -> 3. Pinned Plan Reclaimed/Missing
  // -> 4. Unbound -> 5. Truly Empty -> 6. Active Plan
  if (state.sidecarUnavailable || !state.dashboard || (!state.contextLoaded && state.loadError)) {
    patchHomeHeader();
    dom.convPlanBar.hidden = true;
    if (dom.newActivePlanBanner) dom.newActivePlanBanner.hidden = true;
    dom.auxUnboundCard.hidden = true;
    dom.homeBoard.hidden = true;
    dom.homeTabBar.hidden = true;
    dom.homeEmpty.hidden = false;
    dom.btnEmptySwitchLatest.hidden = true;
    dom.btnEmptySwitchLatest.dataset.targetPlanId = '';
    if (state.loadError) {
      dom.homeEmptyTitle.textContent = t(loc, 'homeLoadErrorTitle');
      dom.homeEmptyHint.textContent = state.sidecarUnavailable
        ? t(loc, 'sidecarReconnectHint')
        : t(loc, 'homeLoadErrorHint', { error: state.loadError });
      dom.btnReconnectSidecar.textContent = t(loc, 'sidecarReconnectBtn');
      dom.btnHomeRetry.hidden = state.sidecarUnavailable;
      dom.btnHomeRetry.textContent = t(loc, 'cardRetryBtn');
      dom.btnEmptySettings.hidden = true;
    } else {
      dom.homeEmptyTitle.textContent = t(loc, 'homeLoadingTitle');
      dom.homeEmptyHint.textContent = t(loc, 'homeLoadingHint');
      dom.btnHomeRetry.hidden = true;
      dom.btnEmptySettings.hidden = true;
    }
    return;
  }

  patchConvPlanPicker();
  patchNewActivePlanBanner();
  patchHomeHeader();

  const sc = state.dashboard;
  const plan = sc.activePlan;
  const workerStates = sc.workerStates || [];

  // Priority 3: Pinned Plan Reclaimed / Missing ALWAYS renders reclaimed message even with 0 alternates
  if (!plan && Boolean(sc.requestedPlanMissing)) {
    const pinnedId = state.selectedPlanId || state.boundPlanId || null;
    const rawConvPlans = Array.isArray(sc.conversationPlans) ? sc.conversationPlans : [];
    const remainingConvPlans = filterExecutedConvPlans(rawConvPlans, null).filter(
      (p) => p?.id && p.id !== pinnedId,
    );
    dom.auxUnboundCard.hidden = true;
    dom.homeEmptyTitle.textContent = t(loc, 'auxMissingPlanTitle');
    if (remainingConvPlans.length > 0) {
      dom.homeEmptyHint.textContent = tPlural(loc, 'auxMissingPlanHint', remainingConvPlans.length);
      dom.btnEmptySwitchLatest.hidden = false;
      dom.btnEmptySwitchLatest.textContent = t(loc, 'auxSwitchLatestPlanBtn');
      dom.btnEmptySwitchLatest.dataset.targetPlanId = remainingConvPlans[0].id;
    } else {
      dom.homeEmptyHint.textContent = t(loc, 'auxMissingPlanHintEmpty');
      dom.btnEmptySwitchLatest.hidden = true;
      dom.btnEmptySwitchLatest.dataset.targetPlanId = '';
    }
    dom.btnHomeRetry.hidden = true;
    dom.btnEmptySettings.hidden = false;
    dom.homeEmpty.hidden = false;
    dom.homeBoard.hidden = true;
    dom.homeTabBar.hidden = true;
    return;
  }

  // Priority 4: Cold-opened unbound aux_pane (NEVER hides an already-present activePlan!)
  const showAuxUnbound =
    !state.boundConversationId && !plan && Boolean(sc.unboundSession);

  if (showAuxUnbound) {
    dom.auxUnboundCard.hidden = false;
    dom.homeEmpty.hidden = true;
    dom.homeBoard.hidden = true;
    dom.homeTabBar.hidden = true;
    patchAuxUnboundCard();
    return;
  }

  dom.auxUnboundCard.hidden = true;

  // Priority 5: Truly empty
  if (!plan) {
    dom.homeEmptyTitle.textContent = t(loc, 'workersEmptyTitle');
    dom.homeEmptyHint.textContent = t(loc, 'workersEmptyHint');
    dom.btnHomeRetry.hidden = true;
    dom.btnEmptySwitchLatest.hidden = true;
    dom.btnEmptySwitchLatest.dataset.targetPlanId = '';
    dom.btnEmptySettings.hidden = false;
    dom.homeEmpty.hidden = false;
    dom.homeBoard.hidden = true;
    dom.homeTabBar.hidden = true;
    return;
  }

  dom.homeEmpty.hidden = true;
  dom.homeBoard.hidden = false;
  dom.homeTabBar.hidden = false;

  const workers = plan.workers || [];
  dom.cntTabFeed.textContent = String(workers.length);
  dom.cntTabWorkers.textContent = String(workers.length);

  // Auto-expand latest running or first worker turn once per new plan
  if (state.lastPlanIdForAutoExpand !== plan.id) {
    state.lastPlanIdForAutoExpand = plan.id;
    state.expandedWorked.clear();
    state.expandedStepKeys.clear();
    state.feedStickToBottom = true;
    state.feedViewKey = '';
    for (const w of workers) {
      const st = workerStates.find((x) => x.workerName === w.name);
      const turns = Array.isArray(st?.turns) ? st.turns : [];
      let lastArchivedTurnIdx = 0;
      if (turns.length > 0) {
        lastArchivedTurnIdx = turns[turns.length - 1].turnIndex || turns.length;
        state.expandedWorked.add(`${plan.id}:${w.name}:t${lastArchivedTurnIdx}`);
      }
      const nextTurnIdx = Math.max(turns.length, lastArchivedTurnIdx) + 1;
      state.expandedWorked.add(`${plan.id}:${w.name}:t${nextTurnIdx}`);
      state.expandedWorked.add(`${plan.id}:${w.name}:live${nextTurnIdx}`);
    }
  }

  patchOverviewSubView(plan, workerStates);
  patchFeedSubView(false);
  patchMembersSubView();
  if (state.screen === 'home' && state.swarmSubView === 'graph') {
    patchGraphSubView(false);
  }
  requestAnimationFrame(syncTabIndicator);
}

function isWorkerStateArchived(eff, st) {
  const norm = normalizeAvatarStatus(eff);
  if (norm === 'running' || norm === 'stopping') return false;
  return Boolean(st && (st.archivedAt || st.memoryState === 'archived' || st.sessionReclaimedAt));
}

function isHistoricalEntryActive(hw) {
  if (!hw) return false;
  if (hw.active === true) return true;
  const st = String(hw.status || '').trim();
  return st === 'running' || st === 'stopping' || st === 'pending';
}

function renderHistoricalWorkersDisclosureHtml(panelKey, historicalWorkers, loc) {
  if (!Array.isArray(historicalWorkers) || historicalWorkers.length === 0) return '';
  const isOpen = panelKey === 'members' ? Boolean(state.membersHistoryOpen) : Boolean(state.overviewHistoryOpen);
  const activeCount = historicalWorkers.filter(isHistoricalEntryActive).length;
  const archivedCount = historicalWorkers.filter((hw) => !isHistoricalEntryActive(hw) && hw.archived).length;
  const idleCount = historicalWorkers.length - archivedCount - activeCount;
  const hasNewerOrActive = historicalWorkers.some((hw) => hw.isNewerThanCurrent || isHistoricalEntryActive(hw));
  const titleKey = hasNewerOrActive ? 'histSectionTitleOtherTasks' : 'histSectionTitle';
  const btnId = panelKey === 'members' ? 'btn-toggle-members-history' : 'btn-toggle-overview-history';
  const accId = panelKey === 'members' ? 'members-history-acc' : 'overview-history-acc';

  const rowsHtml = historicalWorkers
    .map((hw) => {
      const key = `${hw.planId}:${hw.workerName}`;
      const detailOpen = state.expandedHistoricalKeys.has(key);
      const isArchiving = state.archivingWorkers.has(key);
      const isActive = isHistoricalEntryActive(hw);
      const isArchived = !isActive && Boolean(hw.archived);
      const av = getWorkerAvatar(hw.workerName, []);
      const badgeCls = isActive
        ? 'chip accent'
        : isArchived
          ? 'chip is-archived'
          : 'history-meta-pill';
      const badgeTxt = isActive
        ? statusLabel(hw.status || 'running', loc, 'worker')
        : isArchived
          ? t(loc, 'histBadgeArchived')
          : t(loc, 'histBadgeIdle');
      const files = Array.isArray(hw.changedFiles) ? hw.changedFiles : [];
      const durTxt = hw.lastDurationMs ? formatDurationMs(hw.lastDurationMs) : '';
      const archiveBtnHtml = !isActive && !isArchived
        ? `<button type="button" class="dala-ghost-pill dala-trans hist-archive-btn" data-archive-plan="${escapeHtml(hw.planId)}" data-archive-worker="${escapeHtml(hw.workerName)}" ${isArchiving ? 'disabled' : ''} title="${escapeHtml(t(loc, 'histArchiveBtnTitle'))}">${escapeHtml(isArchiving ? t(loc, 'histArchivingBtn') : t(loc, 'histArchiveBtn'))}</button>`
        : '';

      return `
        <div class="hist-worker-card${isArchived ? ' is-archived' : ''}" data-hist-worker="${escapeHtml(key)}" data-archived="${isArchived ? 'true' : 'false'}" data-active="${isActive ? 'true' : 'false'}">
          <div class="hist-worker-row dala-trans" data-toggle-hist-worker="${escapeHtml(key)}" role="button" tabindex="0" aria-expanded="${detailOpen ? 'true' : 'false'}">
            <div class="hist-worker-left">
              <span class="caret-rot${detailOpen ? ' is-open' : ''}">›</span>
              ${renderAvatarBadge(av, 28, hw.status || 'completed', isArchived ? 'st-archived' : '')}
              <div class="hist-worker-info">
                <div class="hist-worker-head">
                  <span class="mono" style="font-size:12px;font-weight:500;color:var(--fg);">@${escapeHtml(hw.workerName)}</span>
                  <span class="history-meta-pill">${escapeHtml(t(loc, 'histTaskBadge', { taskNumber: hw.taskNumber || 1 }))}</span>
                </div>
                <div class="tiny truncate">${escapeHtml(hw.modelDisplayName || hw.model || '')}${hw.reasoningEffort ? ` · ${escapeHtml(hw.reasoningEffort)}` : ''}${durTxt ? ` · ${escapeHtml(durTxt)}` : ''}</div>
              </div>
            </div>
            <div class="hist-worker-right">
              <span class="${badgeCls}">${escapeHtml(badgeTxt)}</span>
              ${archiveBtnHtml}
            </div>
          </div>
          ${
            detailOpen
              ? `
                <div class="hist-worker-detail">
                  <div>${escapeHtml(hw.summary || t(loc, 'histNoSummary'))}</div>
                  ${
                    files.length > 0
                      ? `<div class="tiny mono">${escapeHtml(t(loc, 'histFilesCount', { count: files.length }))}: ${escapeHtml(files.slice(0, 6).join(', '))}${files.length > 6 ? '…' : ''}</div>`
                      : ''
                  }
                </div>
              `
              : ''
          }
        </div>
      `;
    })
    .join('');

  return `
    <div class="dala-surface history-disclosure-card${isOpen ? ' is-open' : ''}">
      <button
        type="button"
        id="${btnId}"
        class="history-disclosure-btn dala-trans"
        data-toggle-hist-panel="${panelKey}"
        aria-expanded="${isOpen ? 'true' : 'false'}"
        aria-controls="${accId}"
      >
        <div class="history-disclosure-left">
          <span class="caret-rot${isOpen ? ' is-open' : ''}" aria-hidden="true">›</span>
          <span class="history-disclosure-title">${escapeHtml(t(loc, titleKey, { count: historicalWorkers.length }))}</span>
        </div>
        <div class="history-disclosure-meta">
          ${activeCount > 0 ? `<span class="chip accent">${escapeHtml(t(loc, 'histCountActive', { count: activeCount }))}</span>` : ''}
          ${archivedCount > 0 ? `<span class="history-meta-pill">${escapeHtml(t(loc, 'histCountArchived', { count: archivedCount }))}</span>` : ''}
          ${idleCount > 0 ? `<span class="history-meta-pill">${escapeHtml(t(loc, 'histCountIdle', { count: idleCount }))}</span>` : ''}
        </div>
      </button>
      <div id="${accId}" class="acc-wrap${isOpen ? ' is-open' : ''}" aria-hidden="${isOpen ? 'false' : 'true'}"${isOpen ? '' : ' inert'}>
        <div class="acc-inner">
          <div class="history-workers-list">
            ${rowsHtml}
          </div>
        </div>
      </div>
    </div>
  `;
}

// =========================================================================
// TAB 1: OVERVIEW
// =========================================================================
function patchOverviewSubView(plan, workerStates) {
  const loc = getLocale();
  const workers = plan.workers || [];
  const m = collectPlanMetrics(plan, workerStates);
  const sessionTeam = state.dashboard?.sessionTeam || null;
  const historicalWorkers = Array.isArray(sessionTeam?.historicalWorkers)
    ? sessionTeam.historicalWorkers
    : [];

  dom.overviewGoalText.textContent = plan.goal || plan.swarmTitle || t(loc, 'goalCardEmpty');
  if (isSideConversationPlan(plan)) {
    const badge = document.createElement('span');
    badge.className = 'btw-side-badge';
    badge.textContent = t(loc, 'btwSideBadge');
    dom.overviewGoalText.append(' ', badge);
  }

  const activeRunning = Math.max(0, m.running - m.stopping);
  const summaryStatus = planSummaryStatus(plan, m);
  const metaParts = [];
  if (
    sessionTeam &&
    sessionTeam.totalTasks > 1 &&
    plan.swarmTitle &&
    plan.swarmTitle !== sessionTeam.teamName
  ) {
    metaParts.push(
      t(loc, 'overviewCurrentTaskBadge', {
        taskNumber: sessionTeam.currentTaskNumber || plan.taskNumber || 1,
        title: plan.swarmTitle,
      }),
    );
  }
  if (m.completed) metaParts.push(`${m.completed} ${t(loc, 'statusCompleted')}`);
  if (activeRunning) metaParts.push(`${activeRunning} ${t(loc, 'statusRunning')}`);
  if (m.stopping) metaParts.push(`${m.stopping} ${t(loc, 'statusStopping')}`);
  if (m.failed) metaParts.push(`${m.failed} ${t(loc, 'statusFailed')}`);
  if (m.interrupted) metaParts.push(`${m.interrupted} ${t(loc, 'statusInterrupted')}`);
  if (m.pending) metaParts.push(`${m.pending} ${t(loc, 'statusPending')}`);
  const summaryHtml = escapeHtml(metaParts.join(' · '));
  const cwdHtml = plan.cwd ? `${summaryHtml ? ' · ' : ''}<span class="goal-cwd">${escapeHtml(plan.cwd)}</span>` : '';
  const metaHtml = `${summaryHtml}${cwdHtml}`;
  if (dom.overviewGoalMeta.dataset.sig !== metaHtml) {
    dom.overviewGoalMeta.dataset.sig = metaHtml;
    dom.overviewGoalMeta.innerHTML = metaHtml;
  }

  // Progress summary bar badge state — unified with planSummaryStatus (ONLY completed gets green ✓!)
  dom.overviewCheckBadge.dataset.status = summaryStatus;
  if (summaryStatus === 'running') {
    dom.overviewCheckBadge.style.background = 'var(--iris-soft)';
    dom.overviewCheckBadge.style.color = 'var(--iris-text)';
    dom.overviewCheckBadge.innerHTML = '<span class="spin-ring"></span>';
  } else if (summaryStatus === 'stopping') {
    dom.overviewCheckBadge.style.background = 'var(--saffron-soft)';
    dom.overviewCheckBadge.style.color = 'var(--saffron)';
    dom.overviewCheckBadge.innerHTML = '<span class="spin-ring"></span>';
  } else if (summaryStatus === 'failed' || summaryStatus === 'cancelled') {
    dom.overviewCheckBadge.style.background = 'var(--danger-soft)';
    dom.overviewCheckBadge.style.color = 'var(--danger)';
    dom.overviewCheckBadge.textContent = '✕';
  } else if (summaryStatus === 'interrupted' || summaryStatus === 'revision_requested') {
    dom.overviewCheckBadge.style.background = 'var(--saffron-soft)';
    dom.overviewCheckBadge.style.color = 'var(--saffron)';
    dom.overviewCheckBadge.textContent = '■';
  } else if (summaryStatus === 'completed') {
    dom.overviewCheckBadge.style.background = 'var(--ok-soft)';
    dom.overviewCheckBadge.style.color = 'var(--ok)';
    dom.overviewCheckBadge.textContent = '✓';
  } else {
    dom.overviewCheckBadge.style.background = 'var(--surface-2)';
    dom.overviewCheckBadge.style.color = 'var(--fg-muted, var(--fg-3))';
    dom.overviewCheckBadge.textContent = '○';
  }

  // Progress summary bar
  let sumHtml = escapeHtml(
    tPlural(loc, 'overviewProgressDone', m.total, { completed: m.completed, total: m.total }),
  );
  if (activeRunning) {
    sumHtml += `<span style="color:var(--iris-text);">${escapeHtml(t(loc, 'progressRunningSuffix', { running: activeRunning }))}</span>`;
  }
  if (m.stopping) {
    sumHtml += `<span style="color:var(--saffron);">${escapeHtml(t(loc, 'progressStoppingSuffix', { stopping: m.stopping }))}</span>`;
  }
  if (m.failed) {
    sumHtml += `<span style="color:var(--danger);">${escapeHtml(t(loc, 'progressFailedSuffix', { failed: m.failed }))}</span>`;
  }
  if (m.interrupted) {
    sumHtml += `<span style="color:var(--saffron);">${escapeHtml(t(loc, 'progressInterruptedSuffix', { interrupted: m.interrupted }))}</span>`;
  }
  if (m.pending) {
    sumHtml += `<span style="color:var(--fg-muted, var(--fg-3));">${escapeHtml(t(loc, 'progressPendingSuffix', { pending: m.pending }))}</span>`;
  }
  if (dom.overviewSummaryLine.dataset.sig !== sumHtml) {
    dom.overviewSummaryLine.dataset.sig = sumHtml;
    dom.overviewSummaryLine.innerHTML = sumHtml;
  }

  const statTxt = `${formatDurationMs(m.elapsedMs)} · ${t(loc, 'workerTokens', {
    input: formatCompactTokens(m.totalIn),
    output: formatCompactTokens(m.totalOut),
  })}`;
  if (dom.overviewSummaryStats.textContent !== statTxt) {
    dom.overviewSummaryStats.textContent = statTxt;
  }

  dom.btnToggleTasks.setAttribute('aria-expanded', state.tasksOpen ? 'true' : 'false');
  dom.tasksAcc.classList.toggle('is-open', state.tasksOpen);
  dom.tasksAcc.setAttribute('aria-hidden', state.tasksOpen ? 'false' : 'true');
  dom.tasksAcc.inert = !state.tasksOpen;
  dom.tasksCaret.classList.toggle('is-open', state.tasksOpen);

  // F2: Auto-wake delivery status / failure recovery banner
  if (dom.autoWakeBanner) {
    const aw = state.dashboard?.autoWakeStatus || null;
    const awExhausted =
      plan.status === 'launched' && aw && aw.disarmedReason === 'max_retries_exceeded';
    const awSuppressed =
      plan.status === 'launched' && aw && aw.armed && Boolean(aw.suppressedDeltaKey);
    const awRetrying =
      plan.status === 'launched' &&
      aw &&
      aw.armed &&
      !awSuppressed &&
      aw.attempts > 0 &&
      Boolean(aw.lastError);
    const awOffline =
      plan.status === 'launched' && aw && aw.armed && aw.sidecarAlive === false;
    const awStateKey = awExhausted
      ? 'ex'
      : awSuppressed
        ? 'sup'
        : awRetrying
          ? 're'
          : awOffline
            ? 'off'
            : 'ok';
    const retryingThisPlan = state.retryingAutoWakePlans.has(plan.id);
    const awSig = `${loc}|${plan.id}|${awStateKey}|${aw?.attempts || 0}|${aw?.lastError || ''}|${aw?.suppressedDeltaKey || ''}|${retryingThisPlan ? '1' : '0'}`;
    if (!awExhausted && !awSuppressed && !awRetrying && !awOffline) {
      dom.autoWakeBanner.hidden = true;
      dom.autoWakeBanner.dataset.sig = '';
      dom.autoWakeBanner.innerHTML = '';
    } else if (dom.autoWakeBanner.dataset.sig !== awSig) {
      dom.autoWakeBanner.dataset.sig = awSig;
      dom.autoWakeBanner.hidden = false;
      dom.autoWakeBanner.className = `autowake-banner${awExhausted ? ' is-danger' : ''}`;
      const titleTxt = awExhausted
        ? t(loc, 'autoWakeBannerExhaustedTitle', { attempts: aw.attempts || 3 })
        : awSuppressed
          ? t(loc, 'autoWakeBannerSuppressedTitle')
          : awRetrying
            ? t(loc, 'autoWakeBannerRetryingTitle', { attempts: aw.attempts || 1 })
            : t(loc, 'autoWakeBannerOfflineTitle');
      const detailTxt = aw?.lastError ? String(aw.lastError) : '';
      const showRetryBtn = awExhausted || awSuppressed || awRetrying;
      dom.autoWakeBanner.innerHTML = `
        <div class="autowake-banner-copy">
          <div class="autowake-banner-title">${escapeHtml(titleTxt)}</div>
          ${detailTxt ? `<div class="autowake-banner-detail mono">${escapeHtml(detailTxt)}</div>` : ''}
        </div>
        <div class="autowake-banner-actions">
          ${showRetryBtn ? `<button type="button" id="btn-autowake-retry" class="dala-pill-cta dala-trans" style="padding:4px 12px;" ${retryingThisPlan ? 'disabled' : ''}>${escapeHtml(t(loc, 'autoWakeRetryBtn'))}</button>` : ''}
          <button type="button" id="btn-autowake-copy" class="dala-ghost-pill dala-trans" style="padding:4px 12px;">${escapeHtml(t(loc, 'autoWakeCopySummaryBtn'))}</button>
        </div>
      `;
    }
  }

  const ovSig = `${loc}|${plan.id}|${workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const rInfo = resolveUiWorkerResumability(plan, w, st);
      const retrying = state.retryingWorkers.has(`${plan.id}:${w.name}`) ? '1' : '0';
      const archivedFlag = isWorkerStateArchived(eff, st) ? '1' : '0';
      return `${w.name}:${eff}:${archivedFlag}:${rInfo.resumable ? '1' : '0'}:${rInfo.reason || ''}:${retrying}:${st?.timelineRev ?? ''}:${st?.lastDurationMs || 0}:${st?.changedFiles?.length || 0}:${st?.turns?.length || 0}:${fastTextHash(st?.currentActivity || '')}:${fastTextHash(st?.lastMessage || '')}:${contextUsageSignature(st?.contextUsage)}`;
    })
    .join('|')}`;

  if (dom.overviewHistorySection) {
    if (historicalWorkers.length === 0) {
      dom.overviewHistorySection.hidden = true;
      dom.overviewHistorySection.dataset.sig = '';
      dom.overviewHistorySection.innerHTML = '';
    } else {
      const histSig = `${loc}|${state.overviewHistoryOpen ? '1' : '0'}|${[...state.expandedHistoricalKeys].join(',')}|${[...state.archivingWorkers].join(',')}|${historicalWorkers
        .map((hw) => `${hw.planId}:${hw.workerName}:${hw.active ? '1' : '0'}:${hw.isNewerThanCurrent ? '1' : '0'}:${hw.archived ? '1' : '0'}:${hw.status || ''}:${fastTextHash(hw.summary || '')}`)
        .join('|')}`;
      dom.overviewHistorySection.hidden = false;
      if (dom.overviewHistorySection.dataset.sig !== histSig) {
        dom.overviewHistorySection.dataset.sig = histSig;
        dom.overviewHistorySection.innerHTML = renderHistoricalWorkersDisclosureHtml(
          'overview',
          historicalWorkers,
          loc,
        );
      }
    }
  }

  if (dom.paneOverview.dataset.sig === ovSig) return;
  dom.paneOverview.dataset.sig = ovSig;

  dom.lblOverviewThreads.textContent = t(loc, 'overviewThreadsTitle', { count: workers.length });

  // Checklist rows (keyboard accessible)
  dom.tasksChecklist.innerHTML = workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const sc = statusPalette(eff);
      const av = getWorkerAvatar(w.name, workers);
      const archCls = isWorkerStateArchived(eff, st) ? 'st-archived' : '';
      const dur = st?.lastDurationMs ? ` · ${formatDurationMs(st.lastDurationMs)}` : '';
      return `
        <div class="task-check-row dala-trans" data-jump-worker="${escapeHtml(w.name)}" role="button" tabindex="0">
          <div class="task-check-left">
            ${renderAvatarBadge(av, 22, eff, archCls)}
            <span class="mono" style="color:var(--fg);">@${escapeHtml(w.name)}</span>
            <span class="tiny truncate">${escapeHtml(stripMarkdownInline(w.task || w.role || '', 60))}</span>
          </div>
          <span class="mono tiny" style="color:${sc.text};flex-shrink:0;">${escapeHtml(statusLabel(eff, loc, 'worker'))}${escapeHtml(dur)}</span>
        </div>
      `;
    })
    .join('');

  // Threads list (real status/activity pills + lightweight per-worker follow-up entry)
  dom.overviewThreads.innerHTML = workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const sc = statusPalette(eff);
      const av = getWorkerAvatar(w.name, workers);
      const oneLine = getWorkerOneLine(plan, w, st, loc);
      const prog = getWorkerProgress(plan, st, loc);
      const rInfo = resolveUiWorkerResumability(plan, w, st);
      const rowTitle = rInfo.resumable
        ? t(loc, 'overviewRowFollowupTitle', { name: w.name })
        : t(loc, 'overviewRowJumpTitle', { name: w.name });
      const canRetryLaunch = plan.status === 'launched' && eff === 'failed' && !st?.threadId;
      const isRetryingLaunch = state.retryingWorkers.has(`${plan.id}:${w.name}`);
      const actionCueHtml = prog.isActive
        ? ''
        : canRetryLaunch
          ? `<button type="button" class="dala-ghost-pill dala-trans thread-followup-btn" data-retry-worker="${escapeHtml(w.name)}" ${isRetryingLaunch ? 'disabled' : ''} title="${escapeHtml(t(loc, 'workerRetryLaunchTitle', { name: w.name }))}">${escapeHtml(isRetryingLaunch ? t(loc, 'workerRetryingBtn') : t(loc, 'workerRetryLaunchBtn'))}</button>`
          : rInfo.resumable
            ? `<button type="button" class="dala-ghost-pill dala-trans thread-followup-btn" data-followup-worker="${escapeHtml(w.name)}" title="${escapeHtml(t(loc, 'memberFollowupTitle', { name: w.name }))}">${escapeHtml(t(loc, 'memberFollowupBtn'))}</button>`
            : rInfo.reason === 'policy_blocked'
              ? `<span class="thread-resume-tag is-restricted" title="${escapeHtml(t(loc, 'workerPolicyBlockedDetail'))}">${escapeHtml(t(loc, 'workerPolicyBlockedTag'))}</span>`
              : '';
      const archCls = isWorkerStateArchived(eff, st) ? 'st-archived' : '';
      return `
        <div class="dala-row-card dala-trans thread-row" data-jump-worker="${escapeHtml(w.name)}" role="button" tabindex="0" title="${escapeHtml(rowTitle)}">
          <div class="thread-left">
            ${renderAvatarBadge(av, 34, eff, archCls)}
            <div class="thread-text">
              <div class="thread-head">
                <span class="thread-name mono">@${escapeHtml(w.name)}</span>
                <span class="thread-status" style="color:${sc.text};">${escapeHtml(statusLabel(eff, loc, 'worker'))}</span>
                ${renderContextUsagePill(st?.contextUsage, loc)}
              </div>
              <div class="thread-oneline">${escapeHtml(oneLine)}</div>
            </div>
          </div>
          <div class="thread-right">
            ${actionCueHtml}
            <span class="thread-state-pill is-${escapeHtml(prog.norm)}" data-status="${escapeHtml(eff)}" style="color:${sc.text};background:${sc.bg};border-color:${sc.border};">
              ${prog.isActive ? '<span class="spin-ring thread-spin" aria-hidden="true"></span>' : `<span aria-hidden="true">${sc.icon}</span>`}
              <span>${escapeHtml(prog.label)}</span>
            </span>
            <span class="tiny" aria-hidden="true">›</span>
          </div>
        </div>
      `;
    })
    .join('');

  // Team grid (Queen Bee Coordinator + worker bees)
  const coordTile = `
    <div class="dala-row-card team-tile">
      ${renderAvatarBadge(COORDINATOR_BEE_CFG, 42, m.running > 0 ? 'running' : 'coordinator', m.running > 0 ? 'st-running' : 'st-coordinator')}
      <div class="team-tile-info">
        <div class="team-tile-name">${escapeHtml(t(loc, 'overviewCoordinatorName'))}</div>
        <div class="team-tile-sub">${escapeHtml(tPlural(loc, 'overviewCoordinatorSub', workers.length))}</div>
      </div>
    </div>
  `;

  const memberTiles = workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const sc = statusPalette(eff);
      const av = getWorkerAvatar(w.name, workers);
      const archCls = isWorkerStateArchived(eff, st) ? 'st-archived' : '';
      return `
        <div class="dala-row-card dala-trans team-tile is-clickable" data-jump-worker="${escapeHtml(w.name)}" role="button" tabindex="0">
          ${renderAvatarBadge(av, 42, eff, archCls)}
          <div class="team-tile-info">
            <div class="team-tile-top">
              <span class="team-tile-name mono">@${escapeHtml(w.name)}</span>
              <span class="tiny" style="color:${sc.text};flex-shrink:0;">· ${escapeHtml(statusLabel(eff, loc, 'worker'))}</span>
            </div>
            <div class="team-tile-sub">${escapeHtml(w.modelDisplayName || w.model)} · ${escapeHtml(w.reasoningEffort || 'high')}</div>
          </div>
        </div>
      `;
    })
    .join('');

  dom.overviewTeam.innerHTML = coordTile + memberTiles;
}

// =========================================================================
// TAB 2: LIVE FEED / AUTHENTIC NATIVE CONVERSATION WINDOW
// =========================================================================
function renderStepIcon(kind, ok, level, interrupted = false) {
  if (ok === null) return '<span class="spin-ring"></span>';
  if (interrupted) {
    return '<span class="step-icon-warn" style="color:var(--saffron);flex-shrink:0;">■</span>';
  }
  if (kind === 'notice' || level === 'warn') {
    return '<span class="step-icon-warn" style="color:var(--saffron);flex-shrink:0;">⚠</span>';
  }
  if (ok === false) return '<span style="color:var(--danger);flex-shrink:0;">✕</span>';
  if (kind === 'mcp') return '<span style="color:var(--iris-text);flex-shrink:0;">⚡</span>';
  if (kind === 'read') return '<span style="color:var(--fg-3);flex-shrink:0;">⌕</span>';
  if (kind === 'file' || kind === 'edit') return '<span style="color:var(--ok);flex-shrink:0;">✎</span>';
  return '<span style="color:var(--ok);flex-shrink:0;">✓</span>';
}

function renderTimelineStepHtml(plan, turn, s, stepIdx, baseDir, loc) {
  const fullStepKey = s.stepKey
    ? `${plan.id}:${s.stepKey}`
    : `${turn.id}:${s.itemId || `${s.kind || 'step'}:${stepIdx}`}`;
  const isOpen = state.expandedStepKeys.has(fullStepKey);

  // 1. Intermediate commentary bubble (agent_message interleaved chronologically)
  if (s.kind === 'commentary') {
    const commentaryHtml =
      s.html ||
      (s.fullText ? renderCleanMarkdown(s.fullText) : `<p>${escapeHtml(s.label || '')}</p>`);
    return `
      <div class="step-commentary" data-step-kind="commentary" data-step-key="${escapeHtml(fullStepKey)}">
        <div class="step-commentary-head">
          <span class="step-commentary-badge">${escapeHtml(t(loc, 'commentaryLabel'))}</span>
          ${s.ts ? `<span class="tiny mono step-ts">${escapeHtml(formatShortTime(s.ts))}</span>` : ''}
        </div>
        <div class="step-commentary-body md-body">${commentaryHtml}</div>
      </div>
    `;
  }

  // 2. Expandable command card (full unwrapped command + real aggregated_output + live tail + copy)
  if (s.kind === 'cmd') {
    const isRunning = Boolean(s.running || s.status === 'running' || s.ok === null);
    const isInterrupted = Boolean(s.interrupted || s.status === 'interrupted');
    const isWarn = isInterrupted || s.level === 'warn';
    const isFail =
      !isWarn &&
      !isRunning &&
      (s.ok === false || s.status === 'failed' || (typeof s.exitCode === 'number' && s.exitCode !== 0));
    const cardCls = isRunning ? ' is-running' : isWarn ? ' is-warn' : isFail ? ' is-fail' : '';
    const tsColor = isFail ? 'var(--danger)' : isWarn ? 'var(--saffron)' : 'var(--fg-3)';
    const fullCmd = String(
      s.command || String(s.label || '').replace(/^(?:Ran|\$)\s+/, '') || '',
    ).trim();
    const rawOutput = typeof s.output === 'string' ? s.output : '';
    const outputTail = typeof s.outputTail === 'string' ? s.outputTail.trim() : '';
    const effectiveOutput = rawOutput || outputTail;
    const outputBytes = Number(s.outputBytes) || 0;
    const outputTruncated = Boolean(s.outputTruncated);
    const detailText =
      s.detail ||
      (isInterrupted
        ? 'interrupted'
        : typeof s.exitCode === 'number'
          ? `exit ${s.exitCode}`
          : '');

    stepPayloadByKey.set(fullStepKey, {
      command: fullCmd || s.label || '',
      output: effectiveOutput,
    });

    return `
      <div class="step-card step-card-cmd is-expandable${cardCls}${isOpen ? ' is-open' : ''}" data-step-kind="cmd" data-step-key="${escapeHtml(fullStepKey)}">
        <button
          type="button"
          class="step-card-toggle dala-trans"
          data-toggle-step="${escapeHtml(fullStepKey)}"
          aria-expanded="${isOpen ? 'true' : 'false'}"
          title="${escapeHtml(fullCmd || s.label || '')}"
        >
          <div class="step-card-top">
            <div class="step-card-left">
              ${renderStepIcon('cmd', isRunning ? null : !isFail, s.level, isInterrupted)}
              <span class="step-label" title="${escapeHtml(fullCmd || s.label || '')}">${escapeHtml(s.label || `$ ${fullCmd}`)}</span>
            </div>
            <div class="step-card-right">
              ${detailText ? `<span class="step-detail step-exit-badge">${escapeHtml(detailText)}</span>` : ''}
              ${s.ts ? `<span class="tiny mono step-ts" style="color:${tsColor};">${escapeHtml(formatShortTime(s.ts))}</span>` : ''}
              <span class="caret-rot step-chevron${isOpen ? ' is-open' : ''}" title="${escapeHtml(t(loc, isOpen ? 'cmdCollapseTitle' : 'cmdExpandTitle'))}" aria-hidden="true">›</span>
            </div>
          </div>
          ${isRunning && outputTail ? `<div class="step-cmd-tail">${escapeHtml(outputTail)}</div>` : ''}
        </button>
        <div class="step-expand-acc${isOpen ? ' is-open' : ''}" aria-hidden="${isOpen ? 'false' : 'true'}"${isOpen ? '' : ' inert'}>
          <div class="step-expand-inner">
            <div class="step-expand-body">
              <div class="step-section-head">
                <span class="step-section-label">${escapeHtml(t(loc, 'cmdFullCommandLabel'))}</span>
                <button type="button" class="step-copy-btn dala-trans" data-copy-step-cmd="${escapeHtml(fullStepKey)}">${escapeHtml(t(loc, 'cmdCopyCommand'))}</button>
              </div>
              <pre class="step-cmd-full">${escapeHtml(fullCmd || s.label || '')}</pre>
              <div class="step-section-head">
                <span class="step-section-label">
                  ${escapeHtml(t(loc, 'cmdOutputLabel'))}${
                    outputTruncated && outputBytes > 0
                      ? `<span class="step-trunc-note"> · ${escapeHtml(t(loc, 'cmdOutputTruncated', { bytes: formatByteSize(outputBytes) }))}</span>`
                      : ''
                  }
                </span>
                ${
                  effectiveOutput
                    ? `<button type="button" class="step-copy-btn dala-trans" data-copy-step-output="${escapeHtml(fullStepKey)}">${escapeHtml(t(loc, 'cmdCopyOutput'))}</button>`
                    : ''
                }
              </div>
              ${
                effectiveOutput
                  ? `<pre class="step-cmd-output">${escapeHtml(effectiveOutput)}</pre>`
                  : `<div class="step-no-output">${escapeHtml(isRunning ? t(loc, 'feedLiveCmdLabel') : t(loc, 'cmdNoOutput'))}</div>`
              }
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // 3. Expandable reasoning card
  if (s.kind === 'reasoning') {
    const fullReasoning = String(s.fullText || s.label || '').trim();
    const previewLabel = s.label || stripMarkdownInline(fullReasoning, 140);
    return `
      <div class="step-card step-card-reasoning is-expandable${isOpen ? ' is-open' : ''}" data-step-kind="reasoning" data-step-key="${escapeHtml(fullStepKey)}">
        <button
          type="button"
          class="step-card-toggle dala-trans"
          data-toggle-step="${escapeHtml(fullStepKey)}"
          aria-expanded="${isOpen ? 'true' : 'false'}"
          title="${escapeHtml(previewLabel)}"
        >
          <div class="step-card-top">
            <div class="step-card-left">
              <span class="step-icon-reasoning" aria-hidden="true">✦</span>
              <span class="step-kind-tag">${escapeHtml(t(loc, 'reasoningLabel'))}</span>
              <span class="step-label step-label-sans">${escapeHtml(previewLabel)}</span>
            </div>
            <div class="step-card-right">
              ${s.ts ? `<span class="tiny mono step-ts" style="color:var(--fg-3);">${escapeHtml(formatShortTime(s.ts))}</span>` : ''}
              <span class="caret-rot step-chevron${isOpen ? ' is-open' : ''}" aria-hidden="true">›</span>
            </div>
          </div>
        </button>
        <div class="step-expand-acc${isOpen ? ' is-open' : ''}" aria-hidden="${isOpen ? 'false' : 'true'}"${isOpen ? '' : ' inert'}>
          <div class="step-expand-inner">
            <div class="step-expand-body">
              <div class="step-reasoning-full">${escapeHtml(fullReasoning)}</div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // 4. Plan / todo_list card (render checklist items inline when available)
  if (s.kind === 'plan') {
    const items = Array.isArray(s.items) ? s.items : [];
    const doneCount = items.filter((it) => Boolean(it?.completed)).length;
    const headerLabel = s.label || (items.length ? `${doneCount}/${items.length}` : '');
    return `
      <div class="step-card step-card-plan" data-step-kind="plan" data-step-key="${escapeHtml(fullStepKey)}">
        <div class="step-card-top">
          <div class="step-card-left">
            <span class="step-icon-plan" aria-hidden="true">☑</span>
            <span class="step-kind-tag">${escapeHtml(t(loc, 'todoListLabel'))}</span>
            <span class="step-label step-label-sans" title="${escapeHtml(headerLabel)}">${escapeHtml(headerLabel)}</span>
          </div>
          ${s.ts ? `<span class="tiny mono step-ts" style="color:var(--fg-3);">${escapeHtml(formatShortTime(s.ts))}</span>` : ''}
        </div>
        ${
          items.length > 0
            ? `<ul class="step-todo-list">
                ${items
                  .map(
                    (it) => `
                  <li class="step-todo-item${it?.completed ? ' is-done' : ''}">
                    <span class="step-todo-mark" aria-hidden="true">${it?.completed ? '✓' : '○'}</span>
                    <span class="step-todo-text">${escapeHtml(it?.text || '')}</span>
                  </li>`,
                  )
                  .join('')}
              </ul>`
            : ''
        }
      </div>
    `;
  }

  // 5. File change card (expandable per-file changes when step.changes[] is present)
  if ((s.kind === 'file' || s.kind === 'edit') && Array.isArray(s.changes) && s.changes.length > 0) {
    const isFail = s.ok === false;
    const countLabel = tPlural(loc, 'fileChangesCount', s.changes.length);
    const previewLabel = s.label || countLabel;
    return `
      <div class="step-card step-card-file is-expandable${isFail ? ' is-fail' : ''}${isOpen ? ' is-open' : ''}" data-step-kind="file" data-step-key="${escapeHtml(fullStepKey)}">
        <button
          type="button"
          class="step-card-toggle dala-trans"
          data-toggle-step="${escapeHtml(fullStepKey)}"
          aria-expanded="${isOpen ? 'true' : 'false'}"
          title="${escapeHtml(previewLabel)}"
        >
          <div class="step-card-top">
            <div class="step-card-left">
              ${renderStepIcon('file', s.ok, s.level, false)}
              <span class="step-kind-tag">${escapeHtml(countLabel)}</span>
              <span class="step-label" title="${escapeHtml(previewLabel)}">${escapeHtml(previewLabel)}</span>
            </div>
            <div class="step-card-right">
              ${s.ts ? `<span class="tiny mono step-ts" style="color:${isFail ? 'var(--danger)' : 'var(--fg-3)'};">${escapeHtml(formatShortTime(s.ts))}</span>` : ''}
              <span class="caret-rot step-chevron${isOpen ? ' is-open' : ''}" aria-hidden="true">›</span>
            </div>
          </div>
        </button>
        <div class="step-expand-acc${isOpen ? ' is-open' : ''}" aria-hidden="${isOpen ? 'false' : 'true'}"${isOpen ? '' : ' inert'}>
          <div class="step-expand-inner">
            <div class="step-expand-body">
              <ul class="step-file-changes">
                ${s.changes
                  .map((ch) => {
                    const chKind = String(ch?.kind || 'update').toLowerCase();
                    const chPath = String(ch?.path || '');
                    return `
                      <li class="step-file-change-row">
                        <span class="step-file-kind is-${escapeHtml(chKind)}">${escapeHtml(chKind)}</span>
                        <button type="button" class="step-file-path-btn dala-trans" data-open-file="${escapeHtml(chPath)}" data-base-dir="${escapeHtml(baseDir)}" title="${escapeHtml(t(loc, 'detailFileOpenHint'))}">${escapeHtml(chPath)}</button>
                      </li>
                    `;
                  })
                  .join('')}
              </ul>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // 6. MCP tool call card
  if (s.kind === 'mcp') {
    const isRunning = s.status === 'in_progress' || s.status === 'running' || s.ok === null;
    const isFail = !isRunning && (s.ok === false || s.status === 'failed' || Boolean(s.error));
    const mcpName =
      s.server && s.tool ? `${s.server} / ${s.tool}` : s.server || s.tool || s.label || '';
    const statusText = s.status || (isFail ? 'failed' : isRunning ? 'running' : 'completed');
    const errDetail = s.error || (isFail ? s.detail : '');
    return `
      <div class="step-card step-card-mcp${isRunning ? ' is-running' : isFail ? ' is-fail' : ''}" data-step-kind="mcp" data-step-key="${escapeHtml(fullStepKey)}">
        <div class="step-card-top">
          <div class="step-card-left">
            ${renderStepIcon('mcp', isRunning ? null : !isFail, s.level, false)}
            <span class="step-kind-tag">${escapeHtml(t(loc, 'mcpCallLabel'))}</span>
            <span class="step-label" title="${escapeHtml(mcpName)}">${escapeHtml(mcpName)}</span>
          </div>
          <div class="step-card-right">
            ${statusText ? `<span class="step-detail step-exit-badge">${escapeHtml(statusText)}</span>` : ''}
            ${s.ts ? `<span class="tiny mono step-ts" style="color:${isFail ? 'var(--danger)' : 'var(--fg-3)'};">${escapeHtml(formatShortTime(s.ts))}</span>` : ''}
          </div>
        </div>
        ${errDetail ? `<div class="step-detail">${escapeHtml(errDetail)}</div>` : ''}
      </div>
    `;
  }

  // 7. Generic / notice / error / read / legacy file step cards
  const isWarn = s.kind === 'notice' || s.level === 'warn' || Boolean(s.interrupted);
  const isFail = !isWarn && s.ok === false;
  const cardCls = isWarn ? ' is-warn' : isFail ? ' is-fail' : '';
  const tsColor = isFail ? 'var(--danger)' : isWarn ? 'var(--saffron)' : 'var(--fg-3)';
  const displayText = isWarn ? s.fullText || s.label : s.label;
  return `
    <div class="step-card${cardCls}" data-step-kind="${escapeHtml(s.kind || 'step')}" data-step-key="${escapeHtml(fullStepKey)}">
      <div class="step-card-top">
        <div class="step-card-left">
          ${renderStepIcon(s.kind, s.ok, s.level, Boolean(s.interrupted))}
          <span class="step-label" title="${escapeHtml(displayText)}">${escapeHtml(displayText)}</span>
        </div>
        <span class="tiny mono" style="flex-shrink:0;color:${tsColor};">${escapeHtml(formatShortTime(s.ts))}</span>
      </div>
      ${s.detail ? `<div class="step-detail">${escapeHtml(s.detail)}</div>` : ''}
    </div>
  `;
}

function renderNativeTurnHtml(plan, w, st, turn, showAgentBadge, loc) {
  const workedOpen = state.expandedWorked.has(turn.id);
  const thoughtOpen = state.expandedThoughts.has(turn.id);
  // Use THAT turn's own status so Turn 1 (completed) stays green even when Turn 2 failed!
  const turnStatus = turn.status || getWorkerEffectiveStatus(plan, st);
  const sc = statusPalette(turnStatus);
  const workers = plan.workers || [];
  const baseDir = st?.workingDirectory || st?.worktreePath || plan.cwd || '';
  const hasInlineReasoning = turn.steps.some((s) => s.kind === 'reasoning');
  const hasRunningCmdStep = turn.steps.some(
    (s) => s.kind === 'cmd' && (s.running || s.status === 'running' || s.ok === null),
  );
  const hasTrace =
    turn.thoughts.length > 0 || turn.steps.length > 0 || Boolean(turn.liveCommand);

  return `
    <div class="native-turn" data-turn-status="${escapeHtml(turnStatus)}">
      ${
        turn.prompt
          ? `
        <div class="prompt-bubble-row">
          <div class="prompt-bubble">
            <div class="prompt-bubble-meta">
              <span>${escapeHtml(turn.senderLabel)}</span>
              <span class="mono">${escapeHtml(formatShortTime(turn.ts))}</span>
            </div>
            <div class="prompt-bubble-text">${escapeHtml(turn.prompt)}</div>
          </div>
        </div>
      `
          : ''
      }

      <div style="display:flex;flex-direction:column;gap:8px;min-width:0;">
        ${
          showAgentBadge
            ? `
          <div class="agent-turn-head">
            <button type="button" class="agent-jump-btn dala-trans" data-open-single="${escapeHtml(w.name)}">
              ${renderAvatarBadge(getWorkerAvatar(w.name, workers), 28, turnStatus)}
              <span class="mono" style="font-size:12px;font-weight:500;">@${escapeHtml(w.name)}</span>
              <span class="status-pill" data-status="${escapeHtml(turnStatus)}" style="background:${sc.bg};color:${sc.text};">${escapeHtml(statusLabel(turnStatus, loc, 'worker'))}</span>
              <span class="tiny" style="color:var(--saffron);">${escapeHtml(t(loc, 'feedOpenWindow'))}</span>
            </button>
            <span class="tiny mono">${escapeHtml(formatShortTime(turn.ts))}</span>
          </div>
        `
            : ''
        }

        <div class="agent-turn-body${showAgentBadge ? ' is-indented' : ''}">
          ${
            hasTrace || turn.isRunning || turn.isStopping
              ? `
            <div style="min-width:0;">
              <button type="button" class="acc-toggle-btn dala-trans" data-toggle-worked="${escapeHtml(turn.id)}" aria-expanded="${workedOpen ? 'true' : 'false'}">
                ${turn.isRunning || turn.isStopping ? '<span class="spin-ring"></span>' : ''}
                <span>${escapeHtml(turn.workedLabel)}</span>
                <span class="caret-rot${workedOpen ? ' is-open' : ''}">›</span>
              </button>
              <div class="acc-wrap${workedOpen ? ' is-open' : ''}" aria-hidden="${workedOpen ? 'false' : 'true'}"${workedOpen ? '' : ' inert'}>
                <div class="acc-inner">
                  <div class="worked-timeline">
                    ${
                      turn.thoughts.length && !hasInlineReasoning
                        ? `
                      <div>
                        <button type="button" class="acc-toggle-btn dala-trans" data-toggle-thought="${escapeHtml(turn.id)}" aria-expanded="${thoughtOpen ? 'true' : 'false'}">
                          <span style="color:var(--saffron);">✦</span>
                          <span>${escapeHtml(t(loc, 'feedThoughtLabel', { count: turn.thoughts.length }))}</span>
                          <span class="caret-rot${thoughtOpen ? ' is-open' : ''}">›</span>
                        </button>
                        <div class="acc-wrap${thoughtOpen ? ' is-open' : ''}" aria-hidden="${thoughtOpen ? 'false' : 'true'}"${thoughtOpen ? '' : ' inert'}>
                          <div class="acc-inner">
                            <div class="thought-box">${escapeHtml(turn.thoughts.join('\n'))}</div>
                          </div>
                        </div>
                      </div>
                    `
                        : ''
                    }

                    ${
                      turn.steps.length
                        ? turn.steps
                            .map((s, stepIdx) =>
                              renderTimelineStepHtml(plan, turn, s, stepIdx, baseDir, loc),
                            )
                            .join('')
                        : ''
                    }

                    ${
                      turn.liveCommand && !hasRunningCmdStep
                        ? `
                      <div class="live-cmd-card">
                        <div class="live-cmd-head">
                          <div style="display:flex;align-items:center;gap:7px;min-width:0;">
                            <span class="spin-ring"></span>
                            <span style="color:var(--iris-text);font-weight:500;flex-shrink:0;">${escapeHtml(t(loc, 'feedLiveCmdLabel'))}</span>
                          </div>
                          <span class="tiny mono" style="color:var(--saffron);">${escapeHtml(formatShortTime(turn.liveCommand.ts))}</span>
                        </div>
                        <div class="live-cmd-body">$ ${escapeHtml(turn.liveCommand.cmd)}<span class="blink-caret" style="color:var(--iris);margin-left:3px;">▍</span></div>
                      </div>
                    `
                        : ''
                    }
                  </div>
                </div>
              </div>
            </div>
          `
              : ''
          }

          ${turn.errorBanner ? `<div class="banner-error">✕ ${escapeHtml(turn.errorBanner)}</div>` : ''}
          ${turn.interruptedBanner ? `<div class="banner-interrupted">■ ${escapeHtml(turn.interruptedBanner)}</div>` : ''}

          ${
            turn.files.length
              ? `
            <div class="file-pills-wrap">
              ${turn.files
                .map(
                  (fPath) => `
                <button type="button" class="file-pill-btn dala-trans" data-open-file="${escapeHtml(fPath)}" data-base-dir="${escapeHtml(baseDir)}" title="${escapeHtml(t(loc, 'detailFileOpenHint'))}">
                  <span style="color:var(--ok);">✎</span>
                  <span>${escapeHtml(fPath)}</span>
                </button>
              `,
                )
                .join('')}
            </div>
          `
              : ''
          }

          ${turn.markdownHtml ? `<div class="md-body">${turn.markdownHtml}</div>` : ''}

          ${
            turn.isRunning
              ? `
            <div class="running-shimmer-row working-shimmer">
              <span class="run-status-dot dot-live" style="background:var(--iris);"></span>
              <span>${escapeHtml(t(loc, turn.liveCommand ? 'feedRunningHintCmd' : 'feedRunningHintThink'))}</span>
            </div>
          `
              : turn.isStopping
                ? `
            <div class="running-shimmer-row working-shimmer">
              <span class="run-status-dot dot-live" style="background:var(--saffron);"></span>
              <span>${escapeHtml(cleanActivityLine(st?.currentActivity || t(loc, 'statusStopping'), 160))}</span>
            </div>
          `
                : ''
          }
        </div>
      </div>
    </div>
  `;
}

function patchFeedSubView(animateBody = false) {
  if (!state.mounted || !state.dashboard?.activePlan) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];
  const workers = plan.workers || [];

  if (!isFeedFilterAll() && !workers.some((w) => w.name === state.boardFilter)) {
    state.boardFilter = FEED_FILTER_ALL;
  }
  const isAll = isFeedFilterAll();
  const activeWorker = isAll ? null : workers.find((w) => w.name === state.boardFilter);
  const activeSt = activeWorker
    ? workerStates.find((x) => x.workerName === activeWorker.name)
    : null;

  // Mode toggle buttons
  dom.btnModeChat.classList.toggle('active', state.boardMode === 'chat');
  dom.btnModeRaw.classList.toggle('active', state.boardMode === 'raw');

  // Filter pills bar
  const filterKey = isAll ? FEED_FILTER_ALL : `w:${state.boardFilter}`;
  const filterSig = `${loc}|${plan.id}|${filterKey}|${workers
    .map((w) => `${w.name}:${getWorkerEffectiveStatus(plan, workerStates.find((x) => x.workerName === w.name))}`)
    .join(',')}`;

  if (dom.boardFilters.dataset.sig !== filterSig) {
    dom.boardFilters.dataset.sig = filterSig;
    const allPill = `
      <button type="button" data-filter="all" data-bf="all" class="bf-pill dala-trans${isAll ? ' is-all-active' : ''}">
        ${escapeHtml(t(loc, 'feedFilterAllReadonly', { count: workers.length }))}
      </button>
    `;
    const workerPills = workers
      .map((w) => {
        const st = workerStates.find((x) => x.workerName === w.name);
        const eff = getWorkerEffectiveStatus(plan, st);
        const av = getWorkerAvatar(w.name, workers);
        const sc = statusPalette(eff);
        const active = !isAll && state.boardFilter === w.name;
        const activeStyle = active
          ? `background:color-mix(in srgb, ${av.color} 22%, transparent);color:var(--fg);border-color:${av.color};`
          : '';
        const bfAttr = w.name === 'all' ? 'worker:all' : w.name;
        return `
          <button type="button" data-filter="worker:${escapeHtml(w.name)}" data-bf="${escapeHtml(bfAttr)}" data-worker-name="${escapeHtml(w.name)}" class="bf-pill has-av dala-trans${active ? ' is-worker-active' : ''}" style="${activeStyle}">
            ${renderAvatarBadge(av, 24, eff)}
            <span>@${escapeHtml(w.name)}</span>
            <span style="color:${sc.text};">${sc.icon}</span>
          </button>
        `;
      })
      .join('');
    dom.boardFilters.innerHTML = allPill + workerPills;
  }

  // Window Header
  if (isAll) {
    const m = collectPlanMetrics(plan, workerStates);
    const activeRunning = Math.max(0, m.running - m.stopping);
    const parts = [];
    if (activeRunning) parts.push(`${activeRunning} ${t(loc, 'statusRunning')}`);
    if (m.stopping) parts.push(`${m.stopping} ${t(loc, 'statusStopping')}`);
    if (m.completed) parts.push(`${m.completed} ${t(loc, 'statusCompleted')}`);
    if (m.failed) parts.push(`${m.failed} ${t(loc, 'statusFailed')}`);
    if (m.interrupted) parts.push(`${m.interrupted} ${t(loc, 'statusInterrupted')}`);
    const headSig = `all|${loc}|${plan.id}|${parts.join(',')}`;
    if (dom.boardWindowHeader.dataset.sig !== headSig) {
      dom.boardWindowHeader.dataset.sig = headSig;
      dom.boardWindowHeader.innerHTML = `
        <div class="board-all-head">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span style="font-weight:500;color:var(--fg);">${escapeHtml(tPlural(loc, 'feedAllHeaderTitle', workers.length))}</span>
            <span class="tiny">${escapeHtml(parts.join(' · '))}</span>
          </div>
          <span class="tiny" style="color:var(--saffron);">${escapeHtml(t(loc, 'feedAllHeaderHint'))}</span>
        </div>
      `;
    }
  } else if (activeWorker) {
    const eff = getWorkerEffectiveStatus(plan, activeSt);
    const norm = normalizeAvatarStatus(eff);
    const isRun = norm === 'running' || norm === 'stopping';
    const sc = statusPalette(eff);
    const singleStopKey = `${plan.id}:${activeWorker.name}`;
    const stopping =
      eff === 'stopping' ||
      state.stoppingKeys.has(singleStopKey) ||
      state.stoppingKeys.has(`${plan.id}:__all__`);
    if (stopping && state.stopSingleArmed === singleStopKey) {
      clearSingleStopArm();
    }
    const armed = state.stopSingleArmed === singleStopKey && !stopping;
    const durTxt = activeSt?.lastDurationMs ? formatDurationMs(activeSt.lastDurationMs) : '';
    const tokTxt = formatWorkerTokens(activeSt, loc);
    const shortBranch = activeSt?.branch ? activeSt.branch.split('/').pop() : '';
    const wsMode = activeWorker.workspace || 'share';
    const wsLabel = formatWorkspaceLabel(wsMode, loc);
    const wsTip = formatWorkspaceTooltip(wsMode, loc);
    const lastMsg = activeSt?.lastMessage || '';
    const headSig = `single|${loc}|${plan.id}|${activeWorker.name}|${eff}|${wsMode}|${armed}|${stopping}|${durTxt}|${tokTxt}|${activeSt?.timelineRev ?? ''}|${fastTextHash(lastMsg)}`;

    if (dom.boardWindowHeader.dataset.sig !== headSig) {
      dom.boardWindowHeader.dataset.sig = headSig;
      dom.boardWindowHeader.innerHTML = `
        <div class="board-single-head">
          <div class="board-single-left">
            ${renderAvatarBadge(getWorkerAvatar(activeWorker.name, workers), 42, eff)}
            <div style="min-width:0;flex:1;">
              <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                <span class="mono" style="font-size:12.5px;font-weight:500;color:var(--fg);">@${escapeHtml(activeWorker.name)}</span>
                <span class="status-pill" data-status="${escapeHtml(eff)}" style="background:${sc.bg};color:${sc.text};">${sc.icon} ${escapeHtml(statusLabel(eff, loc, 'worker'))}</span>
              </div>
              <div class="board-single-meta">
                <span>${escapeHtml(activeWorker.modelDisplayName || activeWorker.model)} · ${escapeHtml(activeWorker.reasoningEffort || 'high')}</span>
                <span title="${escapeHtml(wsTip)}">${escapeHtml(wsLabel)}${shortBranch ? ` · ${escapeHtml(shortBranch)}` : ''}</span>
                ${durTxt || tokTxt ? `<span>${escapeHtml([durTxt, tokTxt].filter(Boolean).join(' · '))}</span>` : ''}
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
            ${
              lastMsg
                ? `<button type="button" id="btn-single-copy" class="dala-ghost-pill dala-trans" style="padding:4px 10px;font-size:11.5px;">${escapeHtml(t(loc, 'detailCopyBtn'))}</button>`
                : ''
            }
            ${
              isRun
                ? armed
                  ? `
                <span class="stop-confirm-inline motion-enter">
                  <span class="stop-confirm-label">${escapeHtml(t(loc, 'stopSinglePrompt'))}</span>
                  <button type="button" id="btn-single-stop-yes" class="dala-danger-pill is-solid dala-trans btn-confirm-sm" ${stopping ? 'disabled' : ''}>${escapeHtml(t(loc, 'confirmYes'))}</button>
                  <button type="button" id="btn-single-stop-no" class="dala-ghost-pill dala-trans btn-confirm-sm">${escapeHtml(t(loc, 'confirmCancel'))}</button>
                </span>
              `
                  : `<button type="button" id="btn-single-stop-arm" class="dala-danger-pill dala-trans" ${stopping ? 'disabled' : ''} title="${escapeHtml(t(loc, 'workerStopTitle', { name: activeWorker.name }))}">${escapeHtml(stopping ? t(loc, 'statusStopping') : t(loc, 'stopSingleBtn'))}</button>`
                : ''
            }
          </div>
        </div>
      `;

      document.getElementById('btn-single-copy')?.addEventListener('click', () => {
        const freshSt = (state.dashboard?.workerStates || []).find(
          (x) => x.workerName === activeWorker.name,
        );
        const textToCopy = freshSt?.lastMessage || '';
        if (!textToCopy) return;
        copyTextToClipboard(textToCopy).then((ok) => {
          showToast(
            t(getLocale(), ok ? 'toastOutputCopied' : 'toastCopyFailed'),
            ok ? 'info' : 'warn',
          );
        });
      });
      document.getElementById('btn-single-stop-arm')?.addEventListener('click', () => {
        if (stopping) return;
        armSingleStop(singleStopKey);
        patchFeedSubView(false);
        patchMembersSubView();
      });
      document.getElementById('btn-single-stop-no')?.addEventListener('click', () => {
        clearSingleStopArm();
        patchFeedSubView(false);
        patchMembersSubView();
      });
      document.getElementById('btn-single-stop-yes')?.addEventListener('click', () => {
        if (state.stopSingleArmed !== singleStopKey) return;
        clearSingleStopArm();
        patchMembersSubView();
        stopWorkerAction(plan.id, activeWorker.name, {
          expectedConversationId: state.dashboard?.boundConversationId || null,
          expectedSurface: state.surface,
        });
      });
    }
  }

  patchFeedStreamOnly(animateBody);
  patchFeedFooter(plan, workers, workerStates, isAll, activeWorker, activeSt, loc);
}

function patchFeedStreamOnly(animateBody = false, opts = {}) {
  const plan = state.dashboard?.activePlan;
  if (!plan) return;
  const loc = getLocale();
  const workerStates = state.dashboard.workerStates || [];
  const workers = plan.workers || [];
  const isAll = isFeedFilterAll();
  const targetWorkers = isAll ? workers : workers.filter((w) => w.name === state.boardFilter);

  const filterKey = isAll ? FEED_FILTER_ALL : `w:${state.boardFilter}`;
  const nextFeedViewKey = `${plan.id || ''}|${filterKey}|${state.boardMode || 'chat'}`;
  const viewChanged = nextFeedViewKey !== state.feedViewKey;
  if (viewChanged) {
    state.feedViewKey = nextFeedViewKey;
    state.feedStickToBottom = true;
    if (dom.btnFeedJumpLatest) dom.btnFeedJumpLatest.hidden = true;
  }

  // NOTE: Intentionally omit expandedStepKeys from sig so step card expand/collapse toggles in-place!
  const streamSig = `${loc}|${plan.id}|${filterKey}|${state.boardMode}|${[...state.expandedWorked].join(',')}|${[...state.expandedThoughts].join(',')}|${targetWorkers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const evs = Array.isArray(st?.recentEvents) ? st.recentEvents : [];
      const evFp = fingerprintEvents(evs);
      const turns = Array.isArray(st?.turns) ? st.turns : [];
      const turnsFp = turns
        .map(
          (tr, idx) =>
            `${tr.turnIndex || idx + 1}|${tr.status || ''}|${tr.completedAt || ''}|${tr.durationMs ?? ''}|${tr.finalItemId || ''}|${fastTextHash(tr.prompt || '')}|${fastTextHash(tr.response || '')}|${fastTextHash(tr.error || '')}|${fingerprintEvents(tr.events)}`,
        )
        .join(',');
      const lastMsg = st?.lastMessage || '';
      const tRev = st?.timelineRev ?? w?.timelineRev ?? '';
      return `${w.name}:${st?.status || ''}:${tRev}:${st?.lastDurationMs ?? ''}:${Boolean(st?.sessionReclaimedAt)}:${evFp}:${turns.length}:${turnsFp}:${st?.lastMessageItemId || ''}:${fastTextHash(lastMsg)}:${fastTextHash(st?.currentActivity || '')}:${fastTextHash(st?.error || st?.lastError || '')}`;
    })
    .join('|')}`;

  if (!animateBody && !viewChanged && dom.boardStream.dataset.sig === streamSig) {
    return;
  }
  dom.boardStream.dataset.sig = streamSig;

  const prevScrollTop = dom.boardStream.scrollTop;
  const shouldAutoScroll =
    viewChanged || (!opts.skipAutoScroll && state.feedStickToBottom === true);

  if (state.boardMode === 'chat') {
    stepPayloadByKey.clear();
    const entries = [];
    targetWorkers.forEach((w, workerIdx) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const turns = buildWorkerTurnsViewModel(plan, w, st, loc);
      turns.forEach((tr, turnIdx) => {
        const rawTs = tr.ts || tr.events?.[0]?.ts || '';
        const parsedMs = Date.parse(rawTs);
        entries.push({
          w,
          st,
          tr,
          workerIdx,
          turnIdx,
          sortMs: Number.isFinite(parsedMs) ? parsedMs : Number.MAX_SAFE_INTEGER,
        });
      });
    });
    if (isAll && entries.length > 1) {
      entries.sort(
        (a, b) =>
          a.sortMs - b.sortMs || a.workerIdx - b.workerIdx || a.turnIdx - b.turnIdx,
      );
    }
    const blocks = entries.map(({ w, st, tr }) =>
      renderNativeTurnHtml(plan, w, st, tr, isAll, loc),
    );
    // V22 + D30: Capture focused feed control (+ disambiguating match index) before innerHTML repaint
    const escAttr = (v) =>
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(String(v))
        : String(v).replace(/["\\]/g, '\\$&');
    const prevFocusEl =
      document.activeElement && dom.boardStream.contains(document.activeElement)
        ? document.activeElement
        : null;
    let focusRestoreSelector = null;
    let focusRestoreIndex = 0;
    if (prevFocusEl && prevFocusEl.dataset) {
      const ds = prevFocusEl.dataset;
      if (ds.toggleStep) {
        focusRestoreSelector = `button[data-toggle-step="${escAttr(ds.toggleStep)}"]`;
      } else if (ds.copyStepCmd) {
        focusRestoreSelector = `button[data-copy-step-cmd="${escAttr(ds.copyStepCmd)}"]`;
      } else if (ds.copyStepOutput) {
        focusRestoreSelector = `button[data-copy-step-output="${escAttr(ds.copyStepOutput)}"]`;
      } else if (ds.toggleWorked) {
        focusRestoreSelector = `button[data-toggle-worked="${escAttr(ds.toggleWorked)}"]`;
      } else if (ds.toggleThought) {
        focusRestoreSelector = `button[data-toggle-thought="${escAttr(ds.toggleThought)}"]`;
      } else if (ds.openSingle) {
        focusRestoreSelector = `button[data-open-single="${escAttr(ds.openSingle)}"]`;
      } else if (ds.openFile) {
        focusRestoreSelector = `button[data-open-file="${escAttr(ds.openFile)}"]`;
      }
      if (focusRestoreSelector) {
        const prevMatches = dom.boardStream.querySelectorAll(focusRestoreSelector);
        const idx = Array.prototype.indexOf.call(prevMatches, prevFocusEl);
        focusRestoreIndex = idx >= 0 ? idx : 0;
      }
    }
    dom.boardStream.innerHTML = blocks.length
      ? blocks.join('<hr class="board-divider" />')
      : `<div class="tiny" style="text-align:center;padding:24px;">${escapeHtml(t(loc, 'feedEmpty'))}</div>`;
    if (focusRestoreSelector) {
      const nextMatches = dom.boardStream.querySelectorAll(focusRestoreSelector);
      const targetEl =
        nextMatches[focusRestoreIndex] ||
        (nextMatches.length > 0 ? nextMatches[nextMatches.length - 1] : null);
      targetEl?.focus({ preventScroll: true });
    }
  } else {
    const rows = buildCompactLogEntries(workers, targetWorkers, workerStates);
    const prevRawFocus =
      document.activeElement && dom.boardStream.contains(document.activeElement)
        ? document.activeElement.dataset?.rawKey || null
        : null;
    if (rows.length === 0) {
      dom.boardStream.innerHTML = `<div class="tiny" style="text-align:center;padding:24px;">${escapeHtml(t(loc, 'feedEmpty'))}</div>`;
    } else {
      dom.boardStream.innerHTML = `
        <div class="raw-log-list">
          ${rows
            .map((r) => {
              const av = getWorkerAvatar(r.workerName, workers);
              const exp = state.expandedRawRows.has(r.key);
              const badgeColor =
                r.status === 'fail'
                  ? 'var(--danger)'
                  : r.status === 'warn' || r.status === 'running'
                    ? 'var(--saffron)'
                    : r.status === 'ok'
                      ? 'var(--ok)'
                      : 'var(--fg-muted, var(--fg-3))';
              return `
                <div class="raw-log-row dala-trans${exp ? ' is-expanded' : ''}" data-raw-key="${escapeHtml(r.key)}" role="button" tabindex="0" aria-expanded="${exp ? 'true' : 'false'}">
                  <span class="tiny" style="flex-shrink:0;">${escapeHtml(formatShortTime(r.ts))}</span>
                  ${isAll ? `<span class="raw-log-worker" title="@${escapeHtml(r.workerName)}"><span class="raw-worker-dot" style="background:${av.color};" aria-hidden="true"></span>@${escapeHtml(r.workerName)}</span>` : ''}
                  <span class="raw-log-text">${escapeHtml(r.text)}</span>
                  <span style="color:${badgeColor};flex-shrink:0;">${escapeHtml(r.badge)}</span>
                </div>
              `;
            })
            .join('')}
        </div>
      `;
      if (prevRawFocus) {
        const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(prevRawFocus) : prevRawFocus;
        dom.boardStream.querySelector(`.raw-log-row[data-raw-key="${esc}"]`)?.focus({ preventScroll: true });
      }
    }
  }

  if (animateBody) playEnter(dom.boardStream);
  if (shouldAutoScroll) {
    scheduleFeedScrollToBottom();
  } else {
    state.isProgrammaticFeedScroll = true;
    dom.boardStream.scrollTop = prevScrollTop;
    lastProgrammaticScrollTop = dom.boardStream.scrollTop;
    if (feedScrollClearRaf) cancelAnimationFrame(feedScrollClearRaf);
    feedScrollClearRaf = requestAnimationFrame(() => {
      feedScrollClearRaf = 0;
      state.isProgrammaticFeedScroll = false;
    });
    syncJumpLatestPill();
  }
}

function patchFeedFooter(plan, workers, workerStates, isAll, activeWorker, activeSt, loc) {
  if (isAll) {
    // STRICT READ-ONLY in "All" mode: NEVER render composer!
    const failedW = workers.find(
      (w) => getWorkerEffectiveStatus(plan, workerStates.find((x) => x.workerName === w.name)) === 'failed',
    );
    const runW = workers.find((w) => {
      const effW = getWorkerEffectiveStatus(plan, workerStates.find((x) => x.workerName === w.name));
      return effW === 'running' || effW === 'stopping';
    });
    const jumpW = failedW || runW || workers[0];
    const jumpKind = failedW ? 'f' : runW ? 'r' : 'w';
    const jumpKey = failedW
      ? 'feedJumpFailed'
      : runW
        ? 'feedJumpRunning'
        : 'feedJumpWorker';
    const footSig = `all|${loc}|${plan.id}|${jumpW?.name || ''}|${jumpKind}`;
    if (dom.boardFooter.dataset.sig === footSig) return;
    dom.boardFooter.dataset.sig = footSig;
    dom.boardFooter.dataset.composerKey = '';
    dom.boardFooter.dataset.draftKey = '';
    dom.boardFooter.innerHTML = `
      <div class="board-all-footer">
        <span>${escapeHtml(t(loc, 'feedAllFooterHint'))}</span>
        ${
          jumpW
            ? `<button type="button" id="btn-all-jump-worker" class="board-all-jump">${escapeHtml(
                t(loc, jumpKey, { name: jumpW.name }),
              )}</button>`
            : ''
        }
      </div>
    `;
    document.getElementById('btn-all-jump-worker')?.addEventListener('click', () => {
      if (jumpW) jumpToWorkerChat(jumpW.name);
    });
    return;
  }

  if (!activeWorker) return;

  const key = `${plan.id}:${activeWorker.name}`;
  const renderedCid = state.dashboard?.boundConversationId || null;
  const composerKey = `${renderedCid || ''}:${key}`;
  const eff = getWorkerEffectiveStatus(plan, activeSt);
  const norm = normalizeAvatarStatus(eff);
  const isStopping = eff === 'stopping';
  const isRun = norm === 'running';
  const resumeInfo = resolveUiWorkerResumability(plan, activeWorker, activeSt);
  const isArchived = resumeInfo.reason === 'archived';
  const isReclaimed = resumeInfo.reason === 'session_reclaimed';
  const isWorkdirRemoved = resumeInfo.reason === 'workdir_removed';
  const isPolicyBlocked = resumeInfo.reason === 'policy_blocked';
  const canResumeInFeed = resumeInfo.resumable || isPolicyBlocked;
  const isSending = state.sendingFollowups.has(key);
  const hasThread = Boolean(activeSt?.threadId);
  const canSend = hasThread && canResumeInFeed && !isRun && !isStopping && !isSending;

  const placeholder = isArchived
    ? t(loc, 'followupDisabledArchived')
    : isReclaimed
      ? t(loc, 'followupDisabledReclaimed')
      : isWorkdirRemoved
        ? t(loc, 'followupDisabledWorkdirRemoved')
        : isStopping
          ? t(loc, 'composerPlaceholderStopping', { name: activeWorker.name })
          : isRun
            ? t(loc, 'composerPlaceholderRunning', { name: activeWorker.name })
            : !hasThread
              ? t(loc, 'followupDisabledNoThread')
              : t(loc, 'composerPlaceholder', { name: activeWorker.name });

  const hintText = isArchived
    ? t(loc, 'followupDisabledArchived')
    : isReclaimed
      ? t(loc, 'followupDisabledReclaimed')
      : isWorkdirRemoved
        ? t(loc, 'followupDisabledWorkdirRemoved')
        : isStopping
          ? t(loc, 'composerHintStopping')
          : !hasThread
            ? t(loc, 'followupDisabledNoThread')
            : isPolicyBlocked
              ? t(loc, 'composerHintPolicyBlocked')
              : norm === 'failed'
                ? t(loc, 'composerHintFailed')
                : norm === 'interrupted'
                  ? t(loc, 'composerHintInterrupted')
                  : isRun
                    ? t(loc, 'composerHintRunning')
                    : t(loc, 'composerHintReady');

  const tokTxt = formatWorkerTokens(activeSt, loc);
  const sendLabel = isSending
    ? t(loc, 'followupSendingBtn')
    : isStopping
      ? t(loc, 'composerStoppingBtn')
      : isRun
        ? t(loc, 'composerRunningBtn')
        : t(loc, 'composerSendBtn');

  // Preserve mounted textarea in-place for the same worker so typing NEVER loses focus on 1.5s polls!
  if (dom.boardFooter.dataset.composerKey !== composerKey) {
    dom.boardFooter.dataset.composerKey = composerKey;
    dom.boardFooter.dataset.draftKey = key;
    dom.boardFooter.dataset.sig = '';
    dom.boardFooter.innerHTML = `
      <div class="composer-wrap">
        <div id="composer-ctx-hint" class="composer-ctx-hint" hidden></div>
        <div class="composer-box dala-trans">
          <textarea id="native-composer-input" class="composer-textarea" rows="2"></textarea>
          <div class="composer-bar">
            <div class="composer-meta">
              <span class="composer-model-pill" id="composer-model-pill"></span>
              <span class="mono" id="composer-tok"></span>
              <span id="composer-hint"></span>
            </div>
            <button type="button" id="native-composer-send" class="dala-pill-cta dala-trans composer-send-btn"></button>
          </div>
        </div>
      </div>
    `;
    const ta = document.getElementById('native-composer-input');
    const sendBtn = document.getElementById('native-composer-send');
    ta.value = state.followupDrafts.get(key) || '';
    ta.addEventListener('input', () => {
      state.followupDrafts.set(key, ta.value);
      if (sendBtn.dataset.canSend === '1') {
        sendBtn.disabled = !ta.value.trim();
      }
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (sendBtn.dataset.canSend === '1' && ta.value.trim()) {
          sendFollowupAction(plan.id, activeWorker.name, renderedCid);
        }
      }
    });
    sendBtn.addEventListener('click', () => {
      if (sendBtn.dataset.canSend === '1' && ta.value.trim()) {
        sendFollowupAction(plan.id, activeWorker.name, renderedCid);
      }
    });
  }

  const ta = document.getElementById('native-composer-input');
  const modelPill = document.getElementById('composer-model-pill');
  const tokEl = document.getElementById('composer-tok');
  const hintEl = document.getElementById('composer-hint');
  const sendBtn = document.getElementById('native-composer-send');
  if (!ta || !sendBtn) return;

  ta.disabled = !canSend;
  ta.placeholder = placeholder;
  const savedDraft = state.followupDrafts.get(key) ?? '';
  if (document.activeElement !== ta && ta.value !== savedDraft) {
    ta.value = savedDraft;
  }

  modelPill.innerHTML = `<span style="color:var(--iris);">✦</span> ${escapeHtml(activeWorker.modelDisplayName || activeWorker.model)} · ${escapeHtml(activeWorker.reasoningEffort || 'high')}`;
  tokEl.textContent = tokTxt;
  tokEl.hidden = !tokTxt;
  hintEl.textContent = hintText;
  const usage = activeSt?.contextUsage;
  const ctxHint = document.getElementById('composer-ctx-hint');
  ctxHint.hidden = !usage?.available || !Number.isFinite(usage.usedPercent) ||
    (usage.health !== 'warn' && usage.health !== 'critical');
  ctxHint.classList.toggle('is-critical', usage?.health === 'critical');
  ctxHint.textContent = ctxHint.hidden ? '' : t(loc, 'composerCtxHint', { pct: Math.round(usage.usedPercent) });
  sendBtn.dataset.canSend = canSend ? '1' : '0';
  sendBtn.textContent = sendLabel;
  sendBtn.disabled = !canSend || !ta.value.trim();
}

// =========================================================================
// TAB 3: MEMBERS
// =========================================================================
function patchMembersSubView() {
  if (!state.mounted || !state.dashboard?.activePlan) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];
  const workers = plan.workers || [];
  const historicalWorkers = Array.isArray(state.dashboard?.sessionTeam?.historicalWorkers)
    ? state.dashboard.sessionTeam.historicalWorkers
    : [];

  const histSigPart = historicalWorkers
    .map((hw) => `${hw.planId}:${hw.workerName}:${hw.active ? '1' : '0'}:${hw.isNewerThanCurrent ? '1' : '0'}:${hw.archived ? '1' : '0'}:${hw.status || ''}`)
    .join(',');
  const sig = `${loc}|${plan.id}|${state.stopSingleArmed || ''}|${state.membersHistoryOpen ? '1' : '0'}|${[...state.expandedHistoricalKeys].join(',')}|${[...state.archivingWorkers].join(',')}|${histSigPart}|${[...state.retryingWorkers].join(',')}|${[...state.expandedMembers].join(',')}|${workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const rInfo = resolveUiWorkerResumability(plan, w, st);
      const singleStopKey = `${plan.id}:${w.name}`;
      const stopping =
        eff === 'stopping' ||
        state.stoppingKeys.has(singleStopKey) ||
        state.stoppingKeys.has(`${plan.id}:__all__`);
      const archFlag = isWorkerStateArchived(eff, st) ? '1' : '0';
      return `${w.name}:${eff}:${archFlag}:${rInfo.resumable ? '1' : '0'}:${rInfo.reason || ''}:${w.workspace || 'share'}:${w.sandbox || ''}:${stopping ? '1' : '0'}:${st?.timelineRev ?? ''}:${st?.lastDurationMs || 0}:${st?.changedFiles?.length || 0}:${fastTextHash(st?.lastMessage || '')}:${fastTextHash(st?.currentActivity || '')}:${Boolean(st?.sessionReclaimedAt)}:${contextUsageSignature(st?.contextUsage)}`;
    })
    .join('|')}`;

  if (dom.paneMembers.dataset.sig === sig) return;
  dom.paneMembers.dataset.sig = sig;

  dom.paneMembers.innerHTML = workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const norm = normalizeAvatarStatus(eff);
      const isRun = norm === 'running' || norm === 'stopping';
      const singleStopKey = `${plan.id}:${w.name}`;
      const stopping =
        eff === 'stopping' ||
        state.stoppingKeys.has(singleStopKey) ||
        state.stoppingKeys.has(`${plan.id}:__all__`);
      if (stopping && state.stopSingleArmed === singleStopKey) {
        clearSingleStopArm();
      }
      const armed = state.stopSingleArmed === singleStopKey && !stopping;
      const av = getWorkerAvatar(w.name, workers);
      const sc = statusPalette(eff);
      const open = state.expandedMembers.has(w.name);
      const durTxt = st?.lastDurationMs ? formatDurationMs(st.lastDurationMs) : '';
      const tokTxt = formatWorkerTokens(st, loc);
      const oneLine = getWorkerOneLine(plan, w, st, loc);
      const files = Array.isArray(st?.changedFiles) ? st.changedFiles : [];
      const baseDir = st?.workingDirectory || st?.worktreePath || plan.cwd || '';
      const wsMode = w.workspace || 'share';
      const wsLabel = formatWorkspaceLabel(wsMode, loc);
      const wsTip = formatWorkspaceTooltip(wsMode, loc);
      const sandboxLabel = w.sandbox ? formatSandboxLabel(w.sandbox, loc) : '';
      const sandboxCls = w.sandbox === 'read-only' ? 'is-ro' : 'is-rw';
      const resumeInfo = resolveUiWorkerResumability(plan, w, st);
      const nonResumablePill = !isRun && !resumeInfo.resumable
        ? formatNonResumableReasonPill(resumeInfo.reason, loc)
        : null;
      const canRetryLaunch = plan.status === 'launched' && eff === 'failed' && !st?.threadId;
      const isRetryingLaunch = state.retryingWorkers.has(`${plan.id}:${w.name}`);
      const headActionHtml = isRun
        ? `<button type="button" class="dala-danger-pill${armed ? ' is-solid is-armed' : ''} dala-trans worker-card-stop-btn" data-stop-worker-card="${escapeHtml(w.name)}" data-stop-worker="${escapeHtml(w.name)}" data-armed="${armed ? '1' : '0'}" ${stopping ? 'disabled' : ''} title="${escapeHtml(t(loc, 'workerStopTitle', { name: w.name }))}">${escapeHtml(stopping ? t(loc, 'statusStopping') : armed ? t(loc, 'workerCardStopConfirm') : t(loc, 'workerCardStopBtn'))}</button>`
        : canRetryLaunch
          ? `<button type="button" class="dala-ghost-pill dala-trans member-followup-btn" data-retry-worker="${escapeHtml(w.name)}" ${isRetryingLaunch ? 'disabled' : ''} title="${escapeHtml(t(loc, 'workerRetryLaunchTitle', { name: w.name }))}">${escapeHtml(isRetryingLaunch ? t(loc, 'workerRetryingBtn') : t(loc, 'workerRetryLaunchBtn'))}</button>`
          : resumeInfo.resumable
            ? `<button type="button" class="dala-ghost-pill dala-trans member-followup-btn" data-followup-worker="${escapeHtml(w.name)}" title="${escapeHtml(t(loc, 'memberFollowupTitle', { name: w.name }))}">${escapeHtml(t(loc, 'memberFollowupBtn'))}</button>`
            : resumeInfo.reason === 'policy_blocked'
              ? `<span class="member-status-tag is-restricted" title="${escapeHtml(t(loc, 'workerPolicyBlockedDetail'))}">${escapeHtml(t(loc, 'workerPolicyBlockedTag'))}</span>`
              : '';

      const archCls = isWorkerStateArchived(eff, st) ? 'st-archived' : '';
      return `
        <div class="dala-surface member-card">
          <div class="member-head dala-trans" data-toggle-member="${escapeHtml(w.name)}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}">
            <div class="member-head-top">
              <div class="member-head-left">
                <span class="caret-rot${open ? ' is-open' : ''}">›</span>
                ${renderAvatarBadge(av, 32, eff, archCls)}
                <span class="mono" style="font-size:12.5px;font-weight:500;color:var(--fg);">@${escapeHtml(w.name)}</span>
                <span class="tiny">${escapeHtml(w.modelDisplayName || w.model)} · ${escapeHtml(w.reasoningEffort || 'high')}</span>
                ${renderContextUsagePill(st?.contextUsage, loc)}
              </div>
              <div class="member-head-right">
                ${durTxt || tokTxt ? `<span class="tiny mono">${escapeHtml([durTxt, tokTxt].filter(Boolean).join(' · '))}</span>` : ''}
                <span style="color:${sc.text};font-weight:500;">${sc.icon} ${escapeHtml(statusLabel(eff, loc, 'worker'))}</span>
                ${headActionHtml}
              </div>
            </div>
            <div class="member-oneline">${escapeHtml(oneLine)}</div>
          </div>

          <div class="acc-wrap${open ? ' is-open' : ''}" aria-hidden="${open ? 'false' : 'true'}"${open ? '' : ' inert'}>
            <div class="acc-inner">
              <div class="member-body">
                <div class="member-body-top">
                  <div class="meta-pills">
                    <span class="meta-pill" title="${escapeHtml(wsTip)}">${escapeHtml(t(loc, 'memberModeLabel'))}: ${escapeHtml(wsLabel)}</span>
                    ${
                      sandboxLabel
                        ? `<span class="roster-perm-badge ${sandboxCls}">${escapeHtml(sandboxLabel)}</span>`
                        : ''
                    }
                    ${
                      st?.threadId
                        ? `<span class="meta-pill" title="${escapeHtml(st.threadId)}">${escapeHtml(t(loc, 'workerThreadLabel'))}: ${escapeHtml(st.threadId.slice(0, 14))}…</span>`
                        : ''
                    }
                    ${
                      st?.branch
                        ? `<span class="meta-pill" title="${escapeHtml(st.worktreePath || st.branch)}">${escapeHtml(t(loc, 'workerBranchLabel'))}: ${escapeHtml(st.branch)}</span>`
                        : ''
                    }
                    ${
                      nonResumablePill
                        ? `<span class="meta-pill ${nonResumablePill.cls}" data-non-resumable-reason="${escapeHtml(resumeInfo.reason)}">${escapeHtml(nonResumablePill.text)}</span>`
                        : ''
                    }
                  </div>
                  <button type="button" class="dala-pill-cta dala-trans" style="padding:6px 14px;" data-open-win="${escapeHtml(w.name)}">
                    ${escapeHtml(t(loc, 'memberOpenWindowBtn'))}
                  </button>
                </div>
                ${
                  files.length
                    ? `
                  <div class="file-pills-wrap">
                    ${files
                      .map(
                        (fPath) => `
                      <button type="button" class="file-pill-btn dala-trans" data-open-file="${escapeHtml(fPath)}" data-base-dir="${escapeHtml(baseDir)}" title="${escapeHtml(t(loc, 'detailFileOpenHint'))}">
                        <span style="color:var(--ok);">✎</span>
                        <span>${escapeHtml(fPath)}</span>
                      </button>
                    `,
                      )
                      .join('')}
                  </div>
                `
                    : ''
                }
              </div>
            </div>
          </div>
        </div>
      `;
    })
    .join('') +
    (historicalWorkers.length > 0
      ? `<div id="members-history-section" class="history-disclosure-section">${renderHistoricalWorkersDisclosureHtml('members', historicalWorkers, loc)}</div>`
      : '');
}

// =========================================================================
// TAB 4: ORGANIC BEE-AVATAR CONSTELLATION GRAPH (100% Steady Nodes!)
// =========================================================================
function getGraphWorkerRing(plan, st) {
  const norm = normalizeAvatarStatus(getWorkerEffectiveStatus(plan, st));
  return norm === 'running' || norm === 'stopping' ? 'inner' : 'outer';
}

function computeOrganicPositions(plan, workerStates, W, H, reseed = false, preserveDragged = false) {
  if (reseed) graphPhysics.seedOffset += 0.92;
  const workers = plan.workers || [];
  const cx = W / 2;
  const cy = H / 2;

  const previous = new Map(graphPhysics.nodes);
  const boxes = new Map();
  for (const el of dom.graphStage.querySelectorAll('.hive-node')) {
    boxes.set(el.dataset.hiveNode ?? null, {
      halfW: Math.ceil(el.offsetWidth / 2),
      halfH: Math.ceil(el.offsetHeight / 2),
    });
  }
  const placed = [{ ...boxes.get(null), x: cx, y: cy }];
  const rings = { inner: [], outer: [] };
  const targets = [];
  for (const w of workers) {
    const ring = getGraphWorkerRing(plan, workerStates.find((st) => st.workerName === w.name));
    const node = { name: w.name, ring, ...boxes.get(w.name) };
    rings[ring].push(node);
    targets.push(node);
  }
  for (const [ring, members] of Object.entries(rings)) {
    const inner = ring === 'inner';
    const rx = inner ? Math.min(W * 0.25, 195) : Math.min(W * 0.40, 325);
    const ry = inner ? Math.min(H * 0.27, 130) : Math.min(H * 0.39, 185);
    members.forEach((node, i) => {
      const prev = previous.get(node.name);
      node.dragged = Boolean(preserveDragged && prev?.dragged);
      const angle = graphPhysics.seedOffset + (inner ? 0.35 : 0.85) + i * 2 * Math.PI / members.length;
      node.x = Math.round(node.dragged ? prev.x : cx + Math.cos(angle) * rx);
      node.y = Math.round(node.dragged ? prev.y - graphPhysics.layoutH / 2 + cy : cy + Math.sin(angle) * ry);
    });
  }

  // Keep ring targets when clear. Otherwise the nearest free center lies on
  // a horizontal or vertical edge of a previously placed node's clearance box.
  targets.sort((a, b) => Number(b.dragged) - Number(a.dragged));
  for (const node of targets) {
    const padX = Math.ceil(Math.max(Math.min(W * 0.24, 72), node.halfW + 8));
    const padY = node.halfH + 8;
    const clampX = (x) => Math.max(padX, Math.min(W - padX, x));
    const minDx = (other) => node.halfW + other.halfW + 8;
    const minDy = (other) => node.halfH + other.halfH + 8;
    const xs = [clampX(node.x)];
    for (const other of placed) {
      xs.push(clampX(other.x - minDx(other)), clampX(other.x + minDx(other)));
    }

    let best = null;
    for (const x of xs) {
      const blockers = placed.filter((other) => Math.abs(x - other.x) < minDx(other));
      const ys = [Math.max(padY, Math.min(H - padY, node.y))];
      for (const other of blockers) ys.push(other.y - minDy(other), other.y + minDy(other));
      for (const y of ys) {
        if (blockers.some((other) => Math.abs(y - other.y) < minDy(other))) continue;
        const overflow = Math.max(0, padY - y, y + padY - H);
        const distance = Math.hypot(x - node.x, y - node.y);
        if (!best || overflow < best.overflow || (overflow === best.overflow && distance < best.distance)) {
          best = { x, y, overflow, distance };
        }
      }
    }
    node.x = best.x;
    node.y = best.y;
    placed.push(node);
  }

  // If all free rectangles fell outside the original height, extend both
  // ends equally to keep the coordinator in the middle and every pill visible.
  const height = Math.ceil(Math.max(H, ...placed.map((p) => 2 * (Math.abs(p.y - cy) + p.halfH + 8))));
  const shift = (height - H) / 2;
  graphPhysics.nodes.clear();
  for (const node of targets) {
    node.y += shift;
    graphPhysics.nodes.set(node.name, node);
  }
  graphPhysics.layoutW = W;
  graphPhysics.layoutH = height;
  return height;
}

function positionGraphTooltip(nodeEl, stageEl, stageW, stageH) {
  if (!nodeEl || !stageEl) return;
  const tip = nodeEl.querySelector('.hive-tooltip');
  if (!tip) return;
  const pad = 8;
  const W = Math.max(180, stageEl.clientWidth || stageW || 340);
  const H = Math.max(200, stageEl.clientHeight || stageH || 400);
  const maxTipW = Math.max(150, W - pad * 2);
  tip.style.maxWidth = `${maxTipW}px`;

  const stageRect = stageEl.getBoundingClientRect();
  const nodeRect = nodeEl.getBoundingClientRect();
  const tipW = Math.min(maxTipW, Math.max(150, tip.offsetWidth || 210));
  const tipH = Math.max(64, tip.offsetHeight || 92);

  const nodeLeftInStage = nodeRect.width ? nodeRect.left - stageRect.left : parseFloat(nodeEl.style.left) - 42;
  const nodeTopInStage = nodeRect.height ? nodeRect.top - stageRect.top : parseFloat(nodeEl.style.top) - 36;
  const nodeW = nodeRect.width || 84;
  const nodeH = nodeRect.height || 72;

  const rawStageLeft = nodeLeftInStage + nodeW / 2 - tipW / 2;
  const clampedStageLeft = Math.max(pad, Math.min(rawStageLeft, W - tipW - pad));
  const localLeft = clampedStageLeft - nodeLeftInStage;

  const preferAboveTop = nodeTopInStage - tipH - 10;
  const preferBelowTop = nodeTopInStage + nodeH + 10;
  const rawStageTop = preferAboveTop >= pad ? preferAboveTop : preferBelowTop;
  const clampedStageTop = Math.max(pad, Math.min(rawStageTop, Math.max(pad, H - tipH - pad)));
  const localTop = clampedStageTop - nodeTopInStage;

  tip.classList.add('is-clamped');
  tip.style.left = `${Math.round(localLeft)}px`;
  tip.style.top = `${Math.round(localTop)}px`;
  tip.style.bottom = 'auto';
  tip.style.transform = 'none';
}

function patchGraphSubView(forceRelayout = false) {
  if (!state.mounted || !state.dashboard?.activePlan || !dom.graphStage) return;
  const loc = getLocale();
  const plan = state.dashboard.activePlan;
  const workerStates = state.dashboard.workerStates || [];
  const workers = plan.workers || [];
  const histCount = Array.isArray(state.dashboard?.sessionTeam?.historicalWorkers)
    ? state.dashboard.sessionTeam.historicalWorkers.length
    : 0;
  if (dom.lblGraphLegend) {
    const nextLegend =
      histCount > 0
        ? `${t(loc, 'graphLegend')}${t(loc, 'graphLegendCurrentOnlySuffix', { count: histCount })}`
        : t(loc, 'graphLegend');
    if (dom.lblGraphLegend.textContent !== nextLegend) {
      dom.lblGraphLegend.textContent = nextLegend;
    }
  }

  const W = dom.graphStage.clientWidth;
  if (!W) return;
  let H = dom.graphStage.clientHeight;
  const planChanged = graphPhysics.planId !== plan.id;
  const namesChanged =
    graphPhysics.nodes.size !== workers.length ||
    workers.some((w) => !graphPhysics.nodes.has(w.name));
  const widthChanged = W !== graphPhysics.layoutW || H !== graphPhysics.layoutH;
  const ringChanged =
    !planChanged &&
    !namesChanged &&
    workers.some((w) => {
      const prev = graphPhysics.nodes.get(w.name);
      if (!prev || prev.dragged) return false;
      const nextRing = getGraphWorkerRing(plan, workerStates.find((x) => x.workerName === w.name));
      return prev.ring && prev.ring !== nextRing;
    });

  const sig = `${loc}|${plan.id}|${W}x${H}|${forceRelayout ? Math.random() : 'steady'}|${workers
    .map((w) => {
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const u = getEffectiveUsage(st);
      return `${w.name}:${eff}:${w.workspace || 'share'}:${st?.lastDurationMs || 0}:${u?.input_tokens || 0}:${u?.output_tokens || 0}`;
    })
    .join('|')}`;

  if (
    !forceRelayout &&
    !planChanged &&
    !widthChanged &&
    !namesChanged &&
    !ringChanged &&
    dom.graphStage.dataset.sig === sig
  ) {
    return;
  }
  dom.graphStage.dataset.sig = sig;
  graphPhysics.planId = plan.id;
  const cx = W / 2;
  let cy = H / 2;
  const m = collectPlanMetrics(plan, workerStates);

  const renderGraphEdges = () => {
    const edgeGroup = document.getElementById('hive-edge-group');
    if (!edgeGroup) return;
    const html = [];
    workers.forEach((w, idx) => {
      const phys = graphPhysics.nodes.get(w.name);
      if (!phys) return;
      const st = workerStates.find((x) => x.workerName === w.name);
      const eff = getWorkerEffectiveStatus(plan, st);
      const norm = normalizeAvatarStatus(eff);
      const sc = statusPalette(eff);
      const isRun = norm === 'running' || norm === 'stopping';
      const isHov = graphPhysics.hoveredName === w.name;
      const dx = phys.x - cx;
      const dy = phys.y - cy;
      const bend = (idx % 2 === 0 ? 1 : -1) * 0.14;
      const qx = (cx + phys.x) / 2 - dy * bend;
      const qy = (cy + phys.y) / 2 + dx * bend;
      const dashAttr =
        eff === 'stopping'
          ? 'stroke-dasharray="4 4"'
          : norm === 'failed'
            ? 'stroke-dasharray="5 5"'
            : norm === 'interrupted'
              ? 'stroke-dasharray="3 5"'
              : '';
      html.push(
        `<path d="M ${cx} ${cy} Q ${qx.toFixed(1)} ${qy.toFixed(1)}, ${phys.x.toFixed(1)} ${phys.y.toFixed(1)}" fill="none" stroke="${sc.edge || sc.main}" stroke-width="${isHov ? '2.2' : isRun ? '1.6' : '1.25'}" opacity="${isHov ? '1' : isRun ? '0.78' : '0.46'}" ${dashAttr} />`,
      );
    });
    edgeGroup.innerHTML = html.join('');
  };
  graphPhysics.drawEdgesFn = renderGraphEdges;

  const buildNodeParts = (w) => {
    const st = workerStates.find((x) => x.workerName === w.name);
    const eff = getWorkerEffectiveStatus(plan, st);
    const norm = normalizeAvatarStatus(eff);
    const pos = graphPhysics.nodes.get(w.name) || { x: cx, y: cy };
    const av = getWorkerAvatar(w.name, workers);
    const sc = statusPalette(eff);
    const tipBelow = pos.y < 140;
    const pillBorder =
      eff === 'stopping'
        ? 'border:1px dashed var(--saffron);'
        : norm === 'running'
          ? 'border-color:transparent;'
          : norm === 'interrupted'
            ? 'border:1px dashed var(--saffron);'
            : `border-color:${sc.border};`;
    const durTxt = st?.lastDurationMs ? formatDurationMs(st.lastDurationMs) : '';
    const tokTxt = formatWorkerTokens(st, loc);
    const wsMode = w.workspace || 'share';
    const wsLabel = formatWorkspaceLabel(wsMode, loc);
    const wsTip = formatWorkspaceTooltip(wsMode, loc);
    const shortName = w.name.length > 14 ? `${w.name.slice(0, 13)}…` : w.name;
    const stLabelText = statusLabel(eff, loc, 'worker');
    const tooltipHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <span class="mono" style="font-weight:500;color:var(--fg);">@${escapeHtml(w.name)}</span>
        <span style="color:${sc.text};">${sc.icon} ${escapeHtml(stLabelText)}</span>
      </div>
      <div class="tiny" style="color:var(--fg-2);">${escapeHtml(stripMarkdownInline(w.task || w.role || '', 72))}</div>
      <div class="tiny mono">${escapeHtml(w.modelDisplayName || w.model)} · ${escapeHtml(w.reasoningEffort || 'high')}${durTxt ? ` · ${escapeHtml(durTxt)}` : ''}</div>
      <div class="tiny mono" title="${escapeHtml(wsTip)}">${escapeHtml([tokTxt, wsLabel].filter(Boolean).join(' · '))}</div>
    `;
    return { eff, pos, av, sc, tipBelow, pillBorder, shortName, stLabelText, tooltipHtml };
  };

  function layoutGraph() {
    const stage = dom.graphStage;
    const nodeCount = workers.length + 1;
    stage.style.minHeight = W <= 440 && nodeCount >= 5 ? `${nodeCount * 86}px` : '';
    const baseH = stage.clientHeight;
    H = computeOrganicPositions(plan, workerStates, W, baseH, forceRelayout, !forceRelayout && !planChanged);
    if (H > baseH) stage.style.minHeight = `${H}px`;
    cy = H / 2;
    stage.querySelector('.is-hub').style.top = `${cy}px`;

    const ambientTris = [
      { x: 0.10, y: 0.16, c: 'var(--graph-edge-running, var(--iris))', s: 7, r: 12 },
      { x: 0.88, y: 0.14, c: 'var(--graph-edge-stopping, var(--saffron))', s: 6, r: 44 },
      { x: 0.14, y: 0.84, c: 'var(--graph-edge-completed, var(--ok))', s: 7, r: -18 },
      { x: 0.90, y: 0.82, c: 'var(--graph-edge-running, var(--iris))', s: 6, r: 28 },
      { x: 0.62, y: 0.10, c: 'var(--iris-text)', s: 5, r: 70 },
      { x: 0.34, y: 0.90, c: 'var(--graph-edge-stopping, var(--saffron))', s: 5, r: -35 },
    ]
      .map((tr) => {
        const px = (tr.x * W).toFixed(1);
        const py = (tr.y * H).toFixed(1);
        return `<polygon points="0,-${tr.s} ${tr.s},${tr.s} -${tr.s},${tr.s}" transform="translate(${px},${py}) rotate(${tr.r})" fill="none" stroke="${tr.c}" stroke-width="1" opacity="0.30" />`;
      })
      .join('');
    const svg = stage.querySelector('#hive-edges-svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.innerHTML = `
      <ellipse cx="${cx}" cy="${cy}" rx="${Math.min(W * 0.25, 195)}" ry="${Math.min(H * 0.27, 130)}" fill="none" stroke="var(--graph-ring-inner, var(--iris-border))" stroke-width="1" stroke-dasharray="4 6" />
      <ellipse cx="${cx}" cy="${cy}" rx="${Math.min(W * 0.40, 325)}" ry="${Math.min(H * 0.39, 185)}" fill="none" stroke="var(--graph-ring-outer, var(--border-2))" stroke-width="1" stroke-dasharray="3 8" />
      ${ambientTris}
      <g id="hive-edge-group"></g>
    `;
  }

  const canPatchInPlace =
    !forceRelayout &&
    !planChanged &&
    !widthChanged &&
    !namesChanged &&
    graphPhysics.renderedLocale === loc &&
    Boolean(dom.graphStage.querySelector('#hive-edges-svg')) &&
    dom.graphStage.querySelectorAll('[data-hive-node]').length === workers.length;

  if (canPatchInPlace) {
    const hubEl = dom.graphStage.querySelector('.hive-node.is-hub');
    const hubRunningKey = m.running > 0 ? 'running' : 'coordinator';
    if (hubEl) {
      const hubHalo = hubEl.querySelector('.hive-halo');
      if (hubHalo && hubHalo.dataset.hubState !== hubRunningKey) {
        hubHalo.dataset.hubState = hubRunningKey;
        hubHalo.innerHTML = renderAvatarBadge(
          COORDINATOR_BEE_CFG,
          60,
          hubRunningKey,
          hubRunningKey === 'running' ? 'st-running' : 'st-coordinator',
        );
      }
      const hubCount = hubEl.querySelector('[data-hub-count]');
      if (hubCount) hubCount.textContent = `${m.completed}/${m.total}`;
    }

    if (ringChanged) layoutGraph();

    const existingNodes = new Map();
    dom.graphStage.querySelectorAll('[data-hive-node]').forEach((el) => {
      existingNodes.set(el.dataset.hiveNode, el);
    });

    for (const w of workers) {
      const el = existingNodes.get(w.name);
      if (!el) continue;
      const parts = buildNodeParts(w);
      if (graphPhysics.activeDragName !== w.name) {
        el.style.left = `${parts.pos.x.toFixed(1)}px`;
        el.style.top = `${parts.pos.y.toFixed(1)}px`;
        el.classList.toggle('tip-below', parts.tipBelow);
      }
      el.setAttribute('aria-label', `@${w.name} (${parts.stLabelText})`);
      const tipEl = el.querySelector('.hive-tooltip');
      if (tipEl) tipEl.innerHTML = parts.tooltipHtml;
      const haloEl = el.querySelector('.hive-halo');
      if (haloEl && haloEl.dataset.eff !== parts.eff) {
        haloEl.dataset.eff = parts.eff;
        haloEl.innerHTML = renderAvatarBadge(parts.av, 48, parts.eff);
      }
      const pillEl = el.querySelector('.hive-node-pill');
      if (pillEl) pillEl.setAttribute('style', parts.pillBorder);
      const dotEl = el.querySelector('.hive-pill-dot');
      if (dotEl) dotEl.style.background = parts.sc.main;
      positionGraphTooltip(el, dom.graphStage, W, H);
    }

    renderGraphEdges();
    return;
  }

  const focusedNodeName =
    document.activeElement?.closest?.('[data-hive-node]')?.dataset?.hiveNode || null;
  graphPhysics.renderedLocale = loc;

  const hubRunningKey = m.running > 0 ? 'running' : 'coordinator';
  dom.graphStage.innerHTML = `
    <svg id="hive-edges-svg" class="hive-edges-svg" preserveAspectRatio="none"></svg>

    <div class="hive-node is-hub" style="left:${cx}px;top:${cy}px;">
      <div class="hive-halo" data-hub-state="${hubRunningKey}">
        ${renderAvatarBadge(COORDINATOR_BEE_CFG, 60, hubRunningKey, hubRunningKey === 'running' ? 'st-running' : 'st-coordinator')}
      </div>
      <div class="hive-node-pill" style="border-color:var(--graph-hub-border, var(--saffron-border));">
        <span style="font-weight:500;">${escapeHtml(t(loc, 'graphCoordinatorTitle'))}</span>
        <span data-hub-count style="color:var(--saffron);">${m.completed}/${m.total}</span>
      </div>
    </div>

    ${workers
      .map((w) => {
        const parts = buildNodeParts(w);
        return `
          <div class="hive-node${parts.tipBelow ? ' tip-below' : ''}" data-hive-node="${escapeHtml(w.name)}" role="button" tabindex="0" aria-label="@${escapeHtml(w.name)} (${escapeHtml(parts.stLabelText)})" style="left:${parts.pos.x.toFixed(1)}px;top:${parts.pos.y.toFixed(1)}px;">
            <div class="hive-tooltip">${parts.tooltipHtml}</div>
            <div class="hive-halo" data-eff="${escapeHtml(parts.eff)}">
              ${renderAvatarBadge(parts.av, 48, parts.eff)}
            </div>
            <div class="hive-node-pill" style="${parts.pillBorder}">
              <span class="hive-pill-dot" style="background:${parts.sc.main};"></span>
              <span class="mono">${escapeHtml(parts.shortName)}</span>
            </div>
          </div>
        `;
      })
      .join('')}
  `;

  layoutGraph();
  renderGraphEdges();

  // Steady hover + keyboard activation + clamped tooltip + smooth pointer drag
  dom.graphStage.querySelectorAll('[data-hive-node]').forEach((el) => {
    const name = el.dataset.hiveNode;
    const pos = graphPhysics.nodes.get(name);
    el.style.left = `${pos.x.toFixed(1)}px`;
    el.style.top = `${pos.y.toFixed(1)}px`;
    el.classList.toggle('tip-below', pos.y < 140);
    positionGraphTooltip(el, dom.graphStage, W, H);
    const onActivateVisual = () => {
      graphPhysics.hoveredName = name;
      positionGraphTooltip(el, dom.graphStage, W, H);
      graphPhysics.drawEdgesFn?.();
    };
    const onDeactivateVisual = () => {
      if (graphPhysics.hoveredName === name) {
        graphPhysics.hoveredName = null;
        graphPhysics.drawEdgesFn?.();
      }
    };
    el.addEventListener('pointerenter', onActivateVisual);
    el.addEventListener('pointerleave', onDeactivateVisual);
    el.addEventListener('focus', onActivateVisual);
    el.addEventListener('blur', onDeactivateVisual);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        jumpToWorkerChat(name);
      }
    });
    let suppressNextClick = false;
    el.addEventListener('click', () => {
      if (suppressNextClick) {
        suppressNextClick = false;
        return;
      }
      jumpToWorkerChat(name);
    });
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (typeof el.setPointerCapture === 'function') {
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // ignore synthetic pointer events without active pointerId
        }
      }
      const phys = graphPhysics.nodes.get(name);
      if (!phys) return;
      graphPhysics.activeDragName = name;
      const startClientX = e.clientX;
      const startClientY = e.clientY;
      const startX = phys.x;
      const startY = phys.y;
      let moved = false;

      const onMove = (ev) => {
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (Math.hypot(dx, dy) > 5) moved = true;
        const padX = Math.ceil(Math.max(Math.min(W * 0.24, 72), phys.halfW + 8));
        const padY = phys.halfH + 8;
        const stageHeight = dom.graphStage.clientHeight;
        const x = Math.max(padX, Math.min(W - padX, startX + dx));
        const y = Math.max(padY, Math.min(stageHeight - padY, startY + dy));
        const hub = dom.graphStage.querySelector('.is-hub');
        const overlaps = (otherX, otherY, halfW, halfH) =>
          Math.abs(x - otherX) < phys.halfW + halfW + 8 &&
          Math.abs(y - otherY) < phys.halfH + halfH + 8;
        if (overlaps(W / 2, stageHeight / 2, hub.offsetWidth / 2, hub.offsetHeight / 2)) return;
        for (const other of graphPhysics.nodes.values()) {
          if (other !== phys && overlaps(other.x, other.y, other.halfW, other.halfH)) return;
        }
        phys.x = x;
        phys.y = y;
        phys.dragged = true;
        el.style.left = `${phys.x.toFixed(1)}px`;
        el.style.top = `${phys.y.toFixed(1)}px`;
        el.classList.toggle('tip-below', phys.y < 140);
        positionGraphTooltip(el, dom.graphStage, W, H);
        graphPhysics.drawEdgesFn?.();
      };
      const cleanup = () => {
        if (graphPhysics.activeDragName === name) graphPhysics.activeDragName = null;
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onCancel);
      };
      const onUp = () => {
        cleanup();
        suppressNextClick = true;
        if (!moved) jumpToWorkerChat(name);
      };
      const onCancel = () => {
        cleanup();
      };
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onCancel);
    });
    if (focusedNodeName && focusedNodeName === name) {
      el.focus?.({ preventScroll: true });
    }
  });
}

// =========================================================================
// CODEX DEVICE & QUOTA STATUS (Topbar Pill + Settings Card #1)
// =========================================================================
function formatDateShortYmd(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatResetRelative(isoStr, loc) {
  if (!isoStr) return '';
  const targetMs = Date.parse(isoStr);
  if (!Number.isFinite(targetMs)) return '';
  const diffMin = Math.round((targetMs - Date.now()) / 60000);
  if (diffMin <= 1) return t(loc, 'codexResetSoon');
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  const mins = diffMin % 60;
  if (loc === 'en') {
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
  }
  if (days > 0) return `${days}天${hours > 0 ? ` ${hours}小时` : ''}后`;
  if (hours > 0) return `${hours}小时${mins > 0 ? ` ${mins}分` : ''}后`;
  return `${mins}分钟后`;
}

function formatQuotaWindowName(win, loc) {
  if (!win) return '';
  if (win.kind === '5h') return t(loc, 'codexWin5h');
  if (win.kind === '7d') return t(loc, 'codexWin7d');
  const hrs = Math.max(1, Math.round((win.windowMinutes || 60) / 60));
  return t(loc, 'codexWinCustom', { hours: hrs });
}

function quotaToneClass(win, quotaObj) {
  const limitReached =
    Boolean(quotaObj?.rateLimitReachedType) ||
    Boolean(quotaObj?.spendControlReached) ||
    quotaObj?.ordinaryUsageAllowed === false;
  if (limitReached || (win && win.remainingPercent <= 5)) return 'is-danger';
  if (win && win.remainingPercent <= 20) return 'is-warn';
  return '';
}

function patchHomeQuotaPill() {
  if (!state.mounted || !dom.homeQuotaPill) return;
  const cs = state.dashboard?.codexStatus;
  if (!cs) {
    dom.homeQuotaPill.hidden = true;
    return;
  }
  const loc = getLocale();
  const acc = cs.account || {};
  const quota = cs.quota || {};
  const windows = Array.isArray(quota.windows) ? quota.windows : [];
  const win5h = windows.find((w) => w.kind === '5h') || null;
  const win7d = windows.find((w) => w.kind === '7d') || null;

  let text = '';
  let tone = '';
  const tipLines = [];

  if (!acc.loggedIn) {
    text = t(loc, 'codexTopbarNoAuth');
    tone = 'is-danger';
    tipLines.push(t(loc, 'codexAlertAuthMissing'));
  } else if (win5h && win7d) {
    text = t(loc, 'codexTopbarBoth', { p5: win5h.remainingPercent, p7: win7d.remainingPercent });
    const worst = win5h.remainingPercent <= win7d.remainingPercent ? win5h : win7d;
    tone = quotaToneClass(worst, quota);
  } else if (win7d) {
    text = t(loc, 'codexTopbar7d', { pct: win7d.remainingPercent });
    tone = quotaToneClass(win7d, quota);
  } else if (win5h) {
    text = t(loc, 'codexTopbar5h', { pct: win5h.remainingPercent });
    tone = quotaToneClass(win5h, quota);
  } else if (windows.length > 0) {
    text = t(loc, 'codexTopbarCustom', { pct: windows[0].remainingPercent });
    tone = quotaToneClass(windows[0], quota);
  } else if (acc.planType) {
    text = String(acc.planType).toUpperCase();
  } else {
    dom.homeQuotaPill.hidden = true;
    return;
  }

  for (const w of windows) {
    const name = formatQuotaWindowName(w, loc);
    const resetRel = formatResetRelative(w.resetsAt, loc);
    const resetAt = formatPlanTimeShort(w.resetsAt);
    const resetPart = resetRel
      ? ` · ${t(loc, 'codexResetIn', { rel: resetRel, at: resetAt })}`
      : '';
    tipLines.push(
      `${name}: ${t(loc, 'codexRemainingLabel', { pct: w.remainingPercent })} (${t(loc, 'codexUsedLabel', { pct: w.usedPercent })})${resetPart}`,
    );
  }
  if (acc.email) tipLines.push(`${acc.planType ? `[${String(acc.planType).toUpperCase()}] ` : ''}${acc.email}`);
  tipLines.push(t(loc, 'codexTopbarTitleHint'));

  dom.homeQuotaPill.hidden = false;
  dom.homeQuotaPill.className = `home-quota-pill dala-trans${tone ? ` ${tone}` : ''}`;
  dom.homeQuotaText.textContent = text;
  dom.homeQuotaPill.title = tipLines.join('\n');
}

function patchCodexStatusCard() {
  if (!state.mounted || !dom.cardCodexStatus) return;
  const loc = getLocale();
  const cs = state.dashboard?.codexStatus;

  const isBusy = state.codexRefreshing || Boolean(cs?.refreshing);
  dom.btnRefreshCodex.disabled = isBusy;
  dom.btnRefreshCodex.textContent = isBusy
    ? t(loc, 'codexRefreshingBtn')
    : `↻ ${t(loc, 'codexRefreshBtn')}`;

  if (!cs) {
    dom.codexSourceBadge.className = 'codex-source-badge';
    dom.codexSourceBadge.textContent = t(loc, 'codexSourceSyncing');
    dom.codexAccountBar.innerHTML = `<span class="tiny">${escapeHtml(t(loc, 'codexSourceSyncing'))}</span>`;
    dom.codexQuotaGrid.innerHTML = '';
    dom.codexAlertsStack.hidden = true;
    dom.codexDevicePills.innerHTML = '';
    return;
  }

  const acc = cs.account || {};
  const quota = cs.quota || {};
  const dev = cs.device || {};
  const alerts = Array.isArray(cs.alerts) ? cs.alerts : [];

  // Source badge
  if (isBusy) {
    dom.codexSourceBadge.className = 'codex-source-badge';
    dom.codexSourceBadge.innerHTML = `<span class="spin-ring" style="width:10px;height:10px;"></span><span>${escapeHtml(t(loc, 'codexSourceSyncing'))}</span>`;
  } else if (cs.source === 'live') {
    const tStr = formatShortTime(cs.fetchedAt);
    dom.codexSourceBadge.className = 'codex-source-badge is-live';
    dom.codexSourceBadge.textContent = `● ${t(loc, 'codexSourceLive')}${tStr ? ` · ${tStr}` : ''}`;
  } else {
    const tStr = formatPlanTimeShort(cs.fetchedAt);
    dom.codexSourceBadge.className = 'codex-source-badge';
    dom.codexSourceBadge.textContent = `◌ ${t(loc, 'codexSourceCache')}${tStr ? ` · ${tStr}` : ''}`;
  }

  // Account & Plan bar (full unmasked email per user preference)
  const planLabel = acc.planType
    ? String(acc.planType).toUpperCase()
    : acc.authMode === 'api_key'
      ? 'API KEY'
      : acc.loggedIn
        ? 'CODEX'
        : t(loc, 'codexAuthNone');
  const authText =
    acc.authMode === 'chatgpt'
      ? t(loc, 'codexAuthChatgpt')
      : acc.authMode === 'api_key'
        ? t(loc, 'codexAuthApiKey')
        : t(loc, 'codexAuthNone');
  const subDate = formatDateShortYmd(acc.subscriptionActiveUntil);

  dom.codexAccountBar.innerHTML = `
    <div class="codex-account-left">
      <span class="codex-plan-pill">${escapeHtml(planLabel)}</span>
      ${acc.email ? `<span class="codex-email-text">${escapeHtml(acc.email)}</span>` : ''}
      ${acc.workspaceName ? `<span class="meta-pill">${escapeHtml(acc.workspaceName)}</span>` : ''}
      <span class="tiny">${escapeHtml(authText)}</span>
    </div>
    ${subDate ? `<span class="tiny mono">${escapeHtml(t(loc, 'codexSubUntil', { date: subDate }))}</span>` : ''}
  `;

  // Quota windows + any extra model-specific limit buckets
  const windows = Array.isArray(quota.windows) ? quota.windows : [];
  const extraLimits = Array.isArray(quota.extraLimits) ? quota.extraLimits : [];
  const allTiles = [];

  const renderTileHtml = (title, win) => {
    const tone = quotaToneClass(win, quota);
    const resetRel = formatResetRelative(win.resetsAt, loc);
    const resetAt = formatPlanTimeShort(win.resetsAt);
    const resetText = resetRel
      ? t(loc, 'codexResetIn', { rel: resetRel, at: resetAt })
      : resetAt
        ? t(loc, 'codexResetAt', { at: resetAt })
        : '';
    return `
      <div class="quota-tile ${tone}">
        <div class="quota-tile-top">
          <span class="quota-tile-name">${escapeHtml(title)}</span>
          <span class="quota-tile-pct">${escapeHtml(t(loc, 'codexRemainingLabel', { pct: win.remainingPercent }))}</span>
        </div>
        <div class="quota-bar-track">
          <div class="quota-bar-fill" style="width:${win.remainingPercent}%;"></div>
        </div>
        <div class="quota-tile-foot">
          <span>${escapeHtml(t(loc, 'codexUsedLabel', { pct: win.usedPercent }))}</span>
          <span>${escapeHtml(resetText)}</span>
        </div>
      </div>
    `;
  };

  for (const w of windows) {
    allTiles.push(renderTileHtml(formatQuotaWindowName(w, loc), w));
  }
  for (const ex of extraLimits) {
    for (const w of ex.windows || []) {
      allTiles.push(renderTileHtml(`${ex.limitName} · ${formatQuotaWindowName(w, loc)}`, w));
    }
  }

  dom.codexQuotaGrid.innerHTML = allTiles.length
    ? allTiles.join('')
    : `<div class="tiny" style="padding:4px 2px;">${escapeHtml(t(loc, 'codexNoQuotaData'))}</div>`;

  // Tiered reminder alerts (shown ONLY when an anomaly or threshold alert exists)
  if (alerts.length === 0) {
    dom.codexAlertsStack.hidden = true;
    dom.codexAlertsStack.innerHTML = '';
  } else {
    dom.codexAlertsStack.hidden = false;
    dom.codexAlertsStack.innerHTML = alerts
      .map((a) => {
        const cls =
          a.severity === 'danger' ? 'is-danger' : a.severity === 'warn' ? 'is-warn' : '';
        const icon = a.severity === 'danger' ? '✕' : a.severity === 'warn' ? '!' : 'ℹ';
        let msg = '';
        if (a.code === 'auth_missing') {
          msg = t(loc, 'codexAlertAuthMissing');
        } else if (a.code === 'quota_critical') {
          const baseWin = formatQuotaWindowName({ kind: a.windowKind }, loc);
          const winName = a.limitName ? `${a.limitName} · ${baseWin}` : baseWin;
          const resetStr = formatResetRelative(a.resetsAt, loc) || formatPlanTimeShort(a.resetsAt) || '—';
          msg = t(loc, 'codexAlertQuotaCritical', {
            win: winName,
            pct: a.remainingPercent ?? 0,
            reset: resetStr,
          });
        } else if (a.code === 'quota_low') {
          const baseWin = formatQuotaWindowName({ kind: a.windowKind }, loc);
          const winName = a.limitName ? `${a.limitName} · ${baseWin}` : baseWin;
          const resetStr = formatResetRelative(a.resetsAt, loc) || formatPlanTimeShort(a.resetsAt) || '—';
          msg = t(loc, 'codexAlertQuotaLow', {
            win: winName,
            pct: a.remainingPercent ?? 0,
            reset: resetStr,
          });
        } else if (a.code === 'models_cache_missing') {
          msg = t(loc, 'codexAlertCacheMissing');
        } else if (a.code === 'cli_version_behind' || a.id === 'cli_version_behind') {
          msg = a.cliVersion && a.cacheClientVersion
            ? t(loc, 'codexAlertCliVersionBehind', {
                cliVersion: a.cliVersion,
                cacheClientVersion: a.cacheClientVersion,
              })
            : a.message;
        } else if (a.code === 'disk_low') {
          msg = t(loc, 'codexAlertDiskLow', { gb: a.freeGb ?? 0 });
        } else if (a.code === 'offline_fallback') {
          msg = t(loc, 'codexAlertOffline', { err: a.detail || 'offline' });
        }
        return `<div class="codex-alert-banner ${cls}"><span>${icon}</span><span>${escapeHtml(msg)}</span></div>`;
      })
      .join('');
  }

  // Compact Device & Runtime Pills
  const pills = [];
  let cliPath;
  if (dev.cliVersion) {
    let sourceLabel = '';
    if (dev.cliSource === 'codex_desktop') sourceLabel = t(loc, 'codexCliSourceDesktop');
    else if (dev.cliSource === 'env_override') sourceLabel = t(loc, 'codexCliSourceEnv');
    else if (dev.cliSource === 'system_path') sourceLabel = t(loc, 'codexCliSourceSystem');
    pills.push(
      sourceLabel
        ? t(loc, 'codexCliLabelWithSource', { ver: dev.cliVersion, source: sourceLabel })
        : t(loc, 'codexCliLabel', { ver: dev.cliVersion }),
    );
    if (sourceLabel) cliPath = dev.cliPath;
  }
  if (dev.modelsCacheExists) {
    const mcTime = formatPlanTimeShort(dev.modelsCacheFetchedAt);
    pills.push(
      `${tPlural(loc, 'codexCacheLabel', dev.modelsCount || 0)}${mcTime ? ` · ${mcTime}` : ''}`,
    );
  }
  if (typeof dev.diskFreeBytes === 'number' && dev.diskFreeBytes > 0) {
    const gb = (dev.diskFreeBytes / (1024 * 1024 * 1024)).toFixed(1);
    pills.push(t(loc, 'codexDiskLabel', { gb }));
  }
  if (quota.credits?.unlimited) {
    pills.push(t(loc, 'codexCreditsUnlimited'));
  } else if (quota.credits?.hasCredits || Number(quota.credits?.balance || 0) > 0) {
    pills.push(t(loc, 'codexCreditsBalance', { val: quota.credits.balance }));
  }
  if (quota.resetCreditsCount > 0) {
    pills.push(t(loc, 'codexResetCredits', { count: quota.resetCreditsCount }));
  }
  if (dev.localModel) {
    pills.push(
      t(loc, 'codexLocalDefaultLabel', {
        val: dev.localEffort ? `${dev.localModel} · ${dev.localEffort}` : dev.localModel,
      }),
    );
  }
  if (dev.localSandbox) {
    pills.push(t(loc, 'codexSandboxLabel', { val: dev.localSandbox }));
  }
  if (dev.modelProvider) {
    pills.push(t(loc, 'codexProviderLabel', { val: dev.modelProvider }));
  } else if (acc.backendOrigin) {
    pills.push(
      t(loc, 'codexOriginLabel', {
        val: String(acc.backendOrigin).replace(/^https?:\/\//i, ''),
      }),
    );
  }
  if (dev.proxyConfigured) {
    pills.push(t(loc, 'codexProxyLabel'));
  }

  dom.codexDevicePills.innerHTML = pills
    .map((p) => `<span class="meta-pill">${escapeHtml(p)}</span>`)
    .join('');
  if (cliPath) dom.codexDevicePills.firstElementChild.title = cliPath;
}

async function refreshCodexStatusAction(isManual = true) {
  if (state.codexRefreshing) return;
  state.codexRefreshing = true;
  patchCodexStatusCard();
  try {
    const res = await callTool('app_refresh_codex_status', {});
    if (res?.isError) {
      const errText =
        res.content?.find?.((c) => typeof c?.text === 'string' && c.text.trim())?.text ||
        res.error ||
        'Unknown error';
      showToast(t(getLocale(), 'codexStatusRefreshFailed', { error: errText }), 'error');
      return;
    }
    const cs = res?.structuredContent?.codexStatus;
    if (cs && state.dashboard) {
      state.dashboard.codexStatus = cs;
      patchHomeHeader();
      patchCodexStatusCard();
      if (isManual) {
        const loc = getLocale();
        showToast(
          t(loc, cs.source === 'live' ? 'toastCodexRefreshed' : 'toastCodexRefreshFallback'),
          cs.source === 'live' ? 'success' : 'warn',
        );
      }
    } else if (isManual) {
      showToast(
        t(getLocale(), 'codexStatusRefreshFailed', { error: 'Empty status payload' }),
        'error',
      );
    }
  } catch (err) {
    if (isManual || err?.isToolError) {
      showToast(
        t(getLocale(), 'codexStatusRefreshFailed', { error: err?.message || String(err) }),
        'error',
      );
    }
  } finally {
    state.codexRefreshing = false;
    patchCodexStatusCard();
  }
}

// =========================================================================
// SCREEN B: SETTINGS VIEW (Codex Status + Policy + Coupled Models + Reclaim)
// =========================================================================
function patchSettingsScopeBar() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const sc = state.dashboard;
  const showScopeBar =
    state.screen === 'settings' && Boolean(state.boundConversationId);
  dom.settingsScopeBar.hidden = !showScopeBar;

  // Scope indicator pills on cards & locale (only shown in bound aux_pane Settings)
  const scopeIsConv = isConversationSettingsScope();
  const globalPillText = t(loc, 'scopePillGlobal');
  const convPillText = t(loc, 'scopePillConv');

  for (const el of [dom.tagScopeLocale, dom.tagScopeCodex, dom.tagScopeReclaim]) {
    el.hidden = !showScopeBar;
    if (showScopeBar) {
      el.textContent = globalPillText;
      el.className = 'scope-tag is-global';
    }
  }
  for (const el of [dom.tagScopeApproval, dom.tagScopeModels, dom.tagScopeGuards]) {
    el.hidden = !showScopeBar;
    if (showScopeBar) {
      el.textContent = scopeIsConv ? convPillText : globalPillText;
      el.className = `scope-tag ${scopeIsConv ? 'is-conv' : 'is-global'}`;
    }
  }

  if (!showScopeBar) {
    state.resetOverridesArmed = false;
    if (dom.scopeResetConfirm) dom.scopeResetConfirm.hidden = true;
    return;
  }

  const overrideActive = Boolean(sc.overrideActive);
  const overrideCount = Array.isArray(sc.overriddenKeys)
    ? sc.overriddenKeys.length
    : Object.keys(sc.settingsOverride || {}).length;
  const effectiveOverrideCount = Math.max(1, overrideCount);

  dom.settingsScopeBadge.className = `settings-scope-badge${overrideActive ? ' is-override' : ''}`;
  dom.settingsScopeBadge.textContent = overrideActive
    ? tPlural(loc, 'settingsScopeOverrideBadge', effectiveOverrideCount)
    : t(loc, 'settingsScopeInheritBadge');

  const isGlobalTab = state.settingsScope !== 'conversation';
  dom.btnScopeGlobal.className = `pill-seg-btn dala-trans${isGlobalTab ? ' active-iris' : ''}`;
  dom.btnScopeGlobal.textContent = `${isGlobalTab ? '✓ ' : ''}${t(loc, 'settingsScopeGlobal')}`;
  dom.btnScopeConversation.className = `pill-seg-btn dala-trans${!isGlobalTab ? ' active-iris' : ''}`;
  dom.btnScopeConversation.textContent = `${!isGlobalTab ? '✓ ' : ''}${t(loc, 'settingsScopeConv')}`;

  // Show Reset Overrides button ONLY inside the Session Overrides tab (`conversation` scope)
  const showResetBtn = overrideActive && !isGlobalTab;
  dom.btnResetConvOverrides.hidden = !showResetBtn;
  const renderedCid = sc.boundConversationId || null;
  const canResetConv =
    !state.switchingContext &&
    Boolean(renderedCid) &&
    renderedCid === state.boundConversationId;
  dom.btnResetConvOverrides.dataset.lockedDisabled = canResetConv ? '0' : '1';
  dom.btnResetConvOverrides.disabled = state.busy || !canResetConv;

  if (!showResetBtn || !canResetConv) {
    state.resetOverridesArmed = false;
  }
  const showResetConfirm = showResetBtn && state.resetOverridesArmed;
  dom.scopeResetConfirm.hidden = !showResetConfirm;
  if (showResetConfirm) {
    dom.scopeResetConfirmText.textContent = tPlural(
      loc,
      'settingsResetConfirmPrompt',
      effectiveOverrideCount,
    );
    dom.btnResetConvConfirm.textContent = t(loc, 'confirmYes');
    dom.btnResetConvConfirm.dataset.lockedDisabled = canResetConv ? '0' : '1';
    dom.btnResetConvConfirm.disabled = state.busy || !canResetConv;
    dom.btnResetConvCancel.textContent = t(loc, 'confirmCancel');
  }

  dom.settingsScopeHint.textContent = isGlobalTab
    ? t(loc, 'settingsScopeGlobalHint')
    : t(loc, 'settingsScopeConvHint');
}

function patchSettingsView(animateModels = false) {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const s = getDisplayedSettings();
  const approval = s.defaultApprovalMode || 'confirm';
  const selection = s.modelSelectionMode || 'global_fixed';

  patchSettingsScopeBar();
  patchCodexStatusCard();

  dom.btnApprovalConfirm.className = `pill-seg-btn dala-trans${approval === 'confirm' ? ' active-ok' : ''}`;
  dom.btnApprovalConfirm.textContent = `${approval === 'confirm' ? '✓ ' : ''}${t(loc, 'approvalConfirm')}`;
  dom.btnApprovalAuto.className = `pill-seg-btn dala-trans${approval === 'auto' ? ' active-ok' : ''}`;
  dom.btnApprovalAuto.textContent = `${approval === 'auto' ? '✓ ' : ''}${t(loc, 'approvalAuto')}`;

  dom.btnSelectionGlobal.className = `pill-seg-btn dala-trans${selection === 'global_fixed' ? ' active-iris' : ''}`;
  dom.btnSelectionGlobal.textContent = `${selection === 'global_fixed' ? '✓ ' : ''}${t(loc, 'selectionGlobal')}`;
  dom.btnSelectionAgent.className = `pill-seg-btn dala-trans${selection === 'agent_auto' ? ' active-iris' : ''}`;
  dom.btnSelectionAgent.textContent = `${selection === 'agent_auto' ? '✓ ' : ''}${t(loc, 'selectionAgent')}`;

  const serviceTier = s.defaultCodexServiceTier || 'default';
  const showUltrafast = serviceTier === 'ultrafast' || state.dashboard.catalog?.allModels?.some(
    (model) => model.visibility === 'list' && model.serviceTiers?.some(({ id }) => id === 'ultrafast'),
  );
  for (const btn of dom.serviceTierButtons) {
    const tier = btn.dataset.serviceTier;
    const active = tier === serviceTier;
    btn.hidden = tier === 'ultrafast' && !showUltrafast;
    btn.classList.toggle('active-iris', active);
    btn.setAttribute('aria-pressed', String(active));
    btn.textContent = `${active ? '✓ ' : ''}${t(loc, SERVICE_TIER_LABELS[tier])}`;
  }

  document.getElementById('lbl-worker-guards').textContent = t(loc, 'workerGuardsTitle');
  for (const { key, values, unit, fallback } of WORKER_GUARDS) {
    const current = Number.isFinite(s[key]) ? s[key] : fallback;
    const options = values.includes(current) ? values : [...values, current].sort((a, b) => a - b);
    document.getElementById(`lbl-${key}`).textContent = t(loc, key);
    const group = dom.cardGuards.querySelector(`[data-guard="${key}"]`);
    const sig = `${loc}|${current}`;
    if (group.dataset.sig === sig) continue;
    group.dataset.sig = sig;
    group.innerHTML = options.map((value) => `
      <button type="button" class="pill-seg-btn dala-trans${value === current ? ' active-iris' : ''}"
        data-guard-value="${value}" aria-pressed="${value === current}" data-busy-lock="1" ${state.busy ? 'disabled' : ''}>
        ${value ? `${value}${unit}` : escapeHtml(t(loc, 'workerGuardOff'))}
      </button>
    `).join('');
  }

  patchModelsIncremental(animateModels);
  patchReclaimSettings();
}

function patchModelsIncremental(animate = false) {
  if (!state.mounted) return;
  const loc = getLocale();
  if (!state.dashboard) {
    dom.modelsEmpty.textContent = t(loc, 'modelsLoading');
    dom.modelsEmpty.hidden = false;
    dom.modelsSurface.hidden = true;
    return;
  }

  const allGroups = state.dashboard.catalog?.groups || [];
  const s = getDisplayedSettings();
  if (!allGroups.length) {
    dom.modelsEmpty.textContent = t(loc, 'modelsEmpty');
    dom.modelsEmpty.hidden = false;
    dom.modelsSurface.hidden = true;
    return;
  }

  dom.modelsEmpty.hidden = true;
  dom.modelsSurface.hidden = false;

  const isAgentMode = s.modelSelectionMode === 'agent_auto';
  if (dom.modelsWhitelistWarn) {
    const catalogModels =
      Array.isArray(state.dashboard?.catalog?.allModels) && state.dashboard.catalog.allModels.length > 0
        ? state.dashboard.catalog.allModels
        : Array.isArray(state.dashboard?.catalog?.models) && state.dashboard.catalog.models.length > 0
          ? state.dashboard.catalog.models
          : allGroups.flatMap((g) => (Array.isArray(g?.models) ? g.models : []));
    const configuredSlugs = Array.isArray(s?.agentAllowedModels)
      ? s.agentAllowedModels.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    let staleSlugs = [];
    let whitelistFallback = false;
    if (catalogModels.length > 0) {
      if (configuredSlugs.length > 0) {
        const knownLower = new Set(
          catalogModels
            .map((m) => String(m?.slug || '').trim().toLowerCase())
            .filter(Boolean),
        );
        const matched = configuredSlugs.filter((slug) => knownLower.has(slug.toLowerCase()));
        if (matched.length === 0) {
          whitelistFallback = true;
          staleSlugs = configuredSlugs;
        }
      }
    } else if (
      Boolean(state.dashboard?.agentAllowedWhitelistFallback) &&
      Array.isArray(state.dashboard?.agentAllowedStaleSlugs) &&
      state.dashboard.agentAllowedStaleSlugs.length > 0
    ) {
      whitelistFallback = true;
      staleSlugs = state.dashboard.agentAllowedStaleSlugs;
    }
    const showWhitelistWarn = isAgentMode && whitelistFallback && staleSlugs.length > 0;
    dom.modelsWhitelistWarn.hidden = !showWhitelistWarn;
    if (showWhitelistWarn) {
      dom.modelsWhitelistWarn.textContent = t(loc, 'modelsWhitelistFallbackWarn', {
        slugs: staleSlugs.join(', '),
      });
    } else {
      dom.modelsWhitelistWarn.textContent = '';
    }
  }
  const visibleGroup = allGroups.find((g) => !g.hidden);
  const hiddenGroup = allGroups.find((g) => g.hidden);
  const orderedGroups = [visibleGroup, hiddenGroup].filter(Boolean);
  const { set: allowedSet, slugs: allowedSlugs, visibleCount } = getEffectiveAgentAllowedSet(s);

  const visibleModels = visibleGroup?.models || [];
  const hiddenModels = hiddenGroup?.models || [];
  const visSelected = visibleModels.filter((m) => allowedSet.has(m.slug)).length;
  const hidSelected = hiddenModels.filter((m) => allowedSet.has(m.slug)).length;

  if (isAgentMode) {
    dom.modelsSectionTitle.textContent =
      hidSelected > 0
        ? t(loc, 'agentPoolCountWithHidden', {
            selected: allowedSlugs.length,
            visibleSelected: visSelected,
            total: visibleCount,
            hidden: hidSelected,
          })
        : t(loc, 'agentPoolCount', { selected: visSelected, total: visibleCount });
    dom.modelsSectionHint.textContent = t(loc, 'agentPoolHint');
    dom.btnSelectAllVisible.hidden = false;
  } else {
    const defEntry = findCatalogModelBySlug(s.defaultCodexModel);
    dom.modelsSectionTitle.textContent = t(loc, 'globalDefaultTitle', {
      model: defEntry?.displayName || s.defaultCodexModel || 'gpt-6.2-sol',
    });
    dom.modelsSectionHint.textContent = t(loc, 'globalDefaultHint');
    dom.btnSelectAllVisible.hidden = true;
  }

  const existingGroups = new Map();
  for (const el of dom.modelsGroupsList.children) {
    if (el.dataset?.groupKey) existingGroups.set(el.dataset.groupKey, el);
  }
  const keepGroupKeys = new Set();

  for (const g of orderedGroups) {
    const gKey = g.hidden ? '__hidden__' : '__visible__';
    keepGroupKeys.add(gKey);

    let groupEl = existingGroups.get(gKey);
    if (!groupEl) {
      const isOpen = state.openGroups.has(gKey);
      groupEl = document.createElement('div');
      groupEl.className = `group-acc${isOpen ? ' is-open' : ''}`;
      groupEl.dataset.groupKey = gKey;
      groupEl.innerHTML = `
        <button type="button" class="group-acc-head dala-trans" aria-expanded="${isOpen ? 'true' : 'false'}">
          <span class="group-head-left">
            <span class="group-caret" aria-hidden="true">▸</span>
            <span class="group-title-text"></span>
          </span>
          <span class="chip group-count-chip"></span>
        </button>
        <div class="collapse-wrap${isOpen ? ' is-open' : ''}" aria-hidden="${isOpen ? 'false' : 'true'}"${isOpen ? '' : ' inert'}>
          <div class="collapse-inner">
            <div class="group-rows"></div>
          </div>
        </div>
      `;
      dom.modelsGroupsList.appendChild(groupEl);
    }

    const groupOpen = state.openGroups.has(gKey);
    const groupWrap = groupEl.querySelector('.collapse-wrap');
    if (groupWrap) {
      groupWrap.classList.toggle('is-open', groupOpen);
      groupWrap.setAttribute('aria-hidden', groupOpen ? 'false' : 'true');
      groupWrap.inert = !groupOpen;
    }

    groupEl.querySelector('.group-title-text').textContent = g.hidden
      ? t(loc, 'groupHidden')
      : t(loc, 'groupVisible');
    const selectedInGroup = isAgentMode
      ? g.models.filter((m) => allowedSet.has(m.slug)).length
      : 0;
    const countChip = groupEl.querySelector('.group-count-chip');
    countChip.textContent =
      isAgentMode && (!g.hidden || selectedInGroup > 0)
        ? `${selectedInGroup}/${g.models.length}`
        : String(g.models.length);
    countChip.classList.toggle('ok', isAgentMode && selectedInGroup > 0);

    const rowsHost = groupEl.querySelector('.group-rows');
    const existingRows = new Map();
    for (const row of rowsHost.children) {
      if (row.dataset?.modelSlug) existingRows.set(row.dataset.modelSlug, row);
    }
    const keepSlugs = new Set();

    for (const m of g.models) {
      keepSlugs.add(m.slug);
      const isDef = m.slug === s.defaultCodexModel;
      const isAllowed = allowedSet.has(m.slug);
      const isChecked = isAgentMode ? isAllowed : isDef;
      const currentEff = s.defaultCodexEffort || 'high';

      let row = existingRows.get(m.slug);
      if (!row) {
        row = document.createElement('div');
        row.className = 'model-row dala-trans';
        row.dataset.modelSlug = m.slug;
        row.tabIndex = 0;
        row.innerHTML = `
          <div class="model-row-top">
            <div class="model-row-names">
              <span class="model-name-text"></span>
              <span class="model-slug-text"></span>
            </div>
            <span class="check-badge dala-trans" aria-hidden="true">✓</span>
          </div>
          <div class="effort-strip"></div>
        `;
        rowsHost.appendChild(row);
      }

      row.classList.toggle('is-selected', isChecked);
      row.setAttribute('role', isAgentMode ? 'checkbox' : 'radio');
      row.setAttribute('aria-checked', isChecked ? 'true' : 'false');
      row.title = isAgentMode
        ? t(loc, 'rowToggleAgentTitle', { model: m.displayName })
        : t(loc, 'rowSelectGlobalTitle', { model: m.displayName });

      row.querySelector('.model-name-text').textContent = m.displayName;
      row.querySelector('.model-slug-text').textContent = m.slug;
      row.querySelector('.check-badge').classList.toggle('checked', isChecked);

      const effortsInteractive = !isAgentMode || isChecked;
      const rowAgentEffort = s.agentModelEfforts?.[m.slug] || 'auto';
      const allEffortKeys = ['auto', ...m.supportedEfforts];
      const strip = row.querySelector('.effort-strip');
      const existingEffBtns = new Map();
      for (const eb of strip.children) {
        if (eb.dataset?.effort) existingEffBtns.set(eb.dataset.effort, eb);
      }
      const keepEffs = new Set();
      for (const eff of allEffortKeys) {
        keepEffs.add(eff);
        let eb = existingEffBtns.get(eff);
        if (!eb) {
          eb = document.createElement('button');
          eb.type = 'button';
          eb.dataset.action = 'pick-effort';
          eb.dataset.busyLock = '1';
          eb.dataset.slug = m.slug;
          eb.dataset.effort = eff;
          strip.appendChild(eb);
        }
        const label = formatEffortLabel(loc, eff);
        eb.textContent = label;
        const isActiveEff = isAgentMode
          ? isChecked && eff === rowAgentEffort
          : isDef && eff === currentEff;
        const classes = ['effort-tag', 'dala-trans'];
        if (!effortsInteractive) classes.push('is-readonly');
        else if (isActiveEff) classes.push('active');
        eb.className = classes.join(' ');
        eb.dataset.lockedDisabled = effortsInteractive ? '0' : '1';
        eb.disabled = !effortsInteractive || state.busy;
        eb.title = effortsInteractive
          ? t(loc, isAgentMode ? 'pickAgentEffortTitle' : 'pickEffortTitle', {
              model: m.displayName,
              effort: label,
            })
          : '';
      }
      for (const [eff, eb] of existingEffBtns) {
        if (!keepEffs.has(eff)) eb.remove();
      }
    }
    for (const [slug, row] of existingRows) {
      if (!keepSlugs.has(slug)) row.remove();
    }
  }
  for (const [gKey, el] of existingGroups) {
    if (!keepGroupKeys.has(gKey)) el.remove();
  }

  if (animate) playEnter(dom.modelsBodyWrap);
  if (state.pendingSettingsModelScroll && state.screen === 'settings') {
    requestAnimationFrame(() => {
      if (scrollSelectedModelRowIntoView()) {
        state.pendingSettingsModelScroll = false;
      }
    });
  }
}

function patchReclaimSettings() {
  if (!state.mounted || !state.dashboard) return;
  const loc = getLocale();
  const s = getGlobalSettings();
  const stats = state.dashboard.reclaimStats || {
    reclaimableSessions: 0,
    reclaimableWorktrees: 0,
    dirtyWorktrees: 0,
    reclaimablePlans: 0,
    isReclaiming: false,
    lastReclaimAt: null,
  };

  dom.rcLast.textContent = stats.lastReclaimAt
    ? t(loc, 'reclaimLastRun', { time: formatPlanTimeShort(stats.lastReclaimAt) })
    : t(loc, 'reclaimLastNever');

  dom.rcSess.textContent = t(loc, 'reclaimStatSessions', {
    count: stats.reclaimableSessions || 0,
  });
  dom.rcWt.textContent = t(loc, 'reclaimStatWorktrees', {
    count: stats.reclaimableWorktrees || 0,
  });

  if (dom.rcArchived) {
    const archivedCount = stats.archivedWorkers || 0;
    dom.rcArchived.hidden = archivedCount === 0;
    if (archivedCount > 0) {
      dom.rcArchived.textContent = t(loc, 'reclaimStatArchived', { count: archivedCount });
    }
  }

  const dirtyCount = stats.dirtyWorktrees || 0;
  dom.rcDirty.hidden = dirtyCount === 0;
  if (dirtyCount > 0) {
    dom.rcDirty.textContent = t(loc, 'reclaimStatDirty', { count: dirtyCount });
  } else if (state.reclaimPending === 'dirty') {
    state.reclaimPending = null;
  }

  // Disclosure header & inert body state (always collapsed by default)
  const isOpen = Boolean(state.reclaimOpen);
  if (!isOpen && state.reclaimPending) {
    state.reclaimPending = null;
  }
  dom.cardReclaim.classList.toggle('is-open', isOpen);
  dom.btnToggleReclaim.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  dom.reclaimBodyAcc.classList.toggle('is-open', isOpen);
  dom.reclaimBodyAcc.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
  dom.reclaimBodyAcc.inert = !isOpen;
  dom.rcCollapsedSummary.textContent = t(
    loc,
    isOpen ? 'reclaimToggleCollapse' : 'reclaimToggleExpand',
  );
  dom.rcHeaderDirtyBadge.hidden = dirtyCount === 0;
  if (dirtyCount > 0) {
    dom.rcHeaderDirtyBadge.textContent = t(loc, 'reclaimHeaderDirty', { count: dirtyCount });
  }

  const autoOn = s.autoReclaimEnabled !== false;
  dom.btnRcAutoOn.className = `pill-seg-btn dala-trans${autoOn ? ' active-iris' : ''}`;
  dom.btnRcAutoOff.className = `pill-seg-btn dala-trans${!autoOn ? ' active-iris' : ''}`;

  const ttlHours = Number(s.reclaimTtlHours) || 168;
  dom.cardReclaim.querySelectorAll('[data-reclaim-ttl]').forEach((btn) => {
    const active = Number(btn.dataset.reclaimTtl) === ttlHours;
    btn.className = `pill-seg-btn dala-trans${active ? ' active-iris' : ''}`;
  });

  const skipDirty = s.reclaimSkipDirtyWorktrees !== false;
  dom.rowRcSkipDirty.setAttribute('aria-checked', skipDirty ? 'true' : 'false');
  dom.badgeRcSkipDirty.classList.toggle('checked', skipDirty);

  const isWorking = state.reclaiming || Boolean(stats.isReclaiming);
  // V10 (UI-1): Never allow executing reclaim while switching sessions or when cached
  // reclaimStats do not belong to the currently bound conversation!
  const statsMatchSession =
    !state.boundConversationId ||
    !state.dashboard?.boundConversationId ||
    state.dashboard.boundConversationId === state.boundConversationId;
  const statsReady = Boolean(state.dashboard?.reclaimStats) && !state.switchingContext && statsMatchSession;

  dom.rcBtnSafe.disabled = isWorking || !statsReady;
  dom.rcBtnSafe.textContent = isWorking ? t(loc, 'reclaimRunningBtn') : t(loc, 'reclaimNowBtn');

  dom.rcBtnDirty.hidden = dirtyCount === 0 || !statsReady;
  dom.rcBtnDirty.disabled = isWorking || !statsReady;
  dom.rcBtnDirty.textContent = t(loc, 'reclaimForceDirtyBtn', { count: dirtyCount });

  // Safe inline two-step confirmation accordion
  if (!isOpen || !state.reclaimPending || isWorking || !statsReady) {
    dom.rcConfirmAcc.classList.remove('is-open');
    dom.rcConfirmAcc.setAttribute('aria-hidden', 'true');
    dom.rcConfirmAcc.inert = true;
    dom.rcConfirmBox.dataset.sig = '';
    dom.rcConfirmBox.replaceChildren(); // revoke the previous confirmation and its keyboard action
    return;
  }

  const confirmGen = contextGen;
  const confirmCid = state.boundConversationId;
  const rawStatsScope =
    stats.scope === 'conversation' || stats.scope === 'plan' || stats.scope === 'global'
      ? stats.scope
      : null;
  const reclaimScope = rawStatsScope || 'global';
  const scopedPlanId =
    reclaimScope === 'plan' ? stats.scopedPlanId || state.dashboard?.activePlan?.id || null : null;
  const confirmScopeInfo = { scope: rawStatsScope, scopedPlanId };
  const scopeLabel = t(
    loc,
    reclaimScope === 'conversation'
      ? 'reclaimScopeConversation'
      : reclaimScope === 'plan'
        ? 'reclaimScopePlan'
        : 'reclaimScopeGlobal',
  );
  const protectedPlanTitle = state.dashboard?.activePlan
    ? state.dashboard.activePlan.swarmTitle ||
      state.dashboard.activePlan.goal ||
      state.dashboard.activePlan.id
    : '';
  const dirtyDetails = Array.isArray(stats.dirtyWorktreeDetails)
    ? stats.dirtyWorktreeDetails
    : [];
  const confirmedDirtyTargets = dirtyDetails
    .filter((d) => d && d.planId && d.workerName && d.worktreePath)
    .map((d) => ({
      planId: String(d.planId),
      workerName: String(d.workerName),
      worktreePath: String(d.worktreePath),
    }));
  const reclaimablePlansCount = stats.reclaimablePlans || 0;
  const truncatedDirtyCount = Math.max(
    Number(stats.dirtyWorktreeDetailsTruncated) || 0,
    dirtyDetails.length > 0 ? Math.max(0, dirtyCount - dirtyDetails.length) : 0,
  );
  // R9 + L2: Require explicit confirmedDirtyTargets list (never send wildcard dirty delete on
  // count-only previews or legacy Sidecars lacking confirmedDirtyTargets support when truncated),
  // and require a valid scopedPlanId whenever scope === 'plan'.
  const missingPlanScopeId = reclaimScope === 'plan' && !scopedPlanId;
  const backendSupportsConfirmedList =
    stats.supportsConfirmedDirtyTargets === true ||
    Object.hasOwn(stats, 'dirtyWorktreeDetailsTruncated');
  const canConfirmSafe = !missingPlanScopeId;
  const canConfirmDirty =
    !missingPlanScopeId &&
    confirmedDirtyTargets.length > 0 &&
    stats.supportsConfirmedDirtyTargets !== false &&
    (truncatedDirtyCount === 0 || backendSupportsConfirmedList);
  const confirmSig = `${state.reclaimPending}|${loc}|${confirmGen}|${confirmCid || ''}|${reclaimScope}|${scopedPlanId || ''}|${scopeLabel}|${protectedPlanTitle}|${stats.reclaimableSessions || 0}|${stats.reclaimableWorktrees || 0}|${reclaimablePlansCount}|${dirtyCount}|${truncatedDirtyCount}|${canConfirmSafe ? '1' : '0'}|${canConfirmDirty ? '1' : '0'}|${dirtyDetails.map((d) => `${d.planId || ''}:${d.workerName || ''}:${d.branch || ''}:${d.worktreePath || ''}`).join(',')}`;

  // V22: Skip rewriting confirm box innerHTML when nothing changed so keyboard focus stays intact!
  if (dom.rcConfirmBox.dataset.sig !== confirmSig) {
    dom.rcConfirmBox.dataset.sig = confirmSig;
    const scopeMetaHtml = `
      <div class="reclaim-scope-meta">
        <div>${escapeHtml(scopeLabel)}</div>
        ${protectedPlanTitle ? `<div>${escapeHtml(t(loc, 'reclaimProtectedPlanNote', { title: protectedPlanTitle }))}</div>` : ''}
      </div>
    `;
    if (state.reclaimPending === 'safe') {
      dom.rcConfirmBox.className = 'reclaim-confirm-box';
      dom.rcConfirmBox.innerHTML = `
        <div style="font-weight:500;color:var(--fg);">${escapeHtml(t(loc, 'reclaimConfirmSafeTitle'))}</div>
        ${scopeMetaHtml}
        <div style="color:var(--fg-2);line-height:1.55;">${escapeHtml(
          t(loc, 'reclaimConfirmSafeDesc', {
            sessions: stats.reclaimableSessions || 0,
            worktrees: stats.reclaimableWorktrees || 0,
            plans: reclaimablePlansCount,
            dirty: dirtyCount,
          }),
        )}</div>
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" id="rc-do-safe" class="dala-pill-cta dala-trans" style="padding:6px 14px;" ${canConfirmSafe ? '' : 'disabled'}>${escapeHtml(t(loc, 'reclaimConfirmSafeBtn'))}</button>
          <button type="button" id="rc-do-cancel" class="dala-ghost-pill dala-trans" style="padding:6px 14px;">${escapeHtml(t(loc, 'confirmCancel'))}</button>
        </div>
      `;
      document.getElementById('rc-do-safe')?.addEventListener('click', () => {
        if (
          !canConfirmSafe ||
          confirmGen !== contextGen ||
          confirmCid !== state.boundConversationId ||
          state.switchingContext ||
          state.reclaimPending !== 'safe'
        ) {
          revokeReclaimConfirmationDom();
          return;
        }
        state.reclaimPending = null;
        runProactiveReclaim('safe', confirmGen, confirmCid, null, confirmScopeInfo);
      });
    } else {
      const dirtyListHtml =
        dirtyDetails.length > 0
          ? `
            <div style="font-size:11.5px;font-weight:500;color:var(--fg);">${escapeHtml(t(loc, 'reclaimDirtyListHeader'))}</div>
            <ul class="reclaim-dirty-list mono">
              ${dirtyDetails
                .map(
                  (d) =>
                    `<li>@${escapeHtml(d.workerName)}${d.branch ? ` · ${escapeHtml(d.branch)}` : ''}${d.worktreePath ? ` (${escapeHtml(d.worktreePath)})` : ''}</li>`,
                )
                .join('')}
            </ul>
          `
          : '';
      const dirtyTruncatedHtml =
        truncatedDirtyCount > 0
          ? `<div class="reclaim-dirty-truncated">${escapeHtml(
              t(loc, 'reclaimDirtyTruncatedNotice', {
                extra: truncatedDirtyCount,
                shown: dirtyDetails.length,
                total: dirtyCount,
              }),
            )}</div>`
          : '';
      dom.rcConfirmBox.className = 'reclaim-confirm-box is-danger';
      dom.rcConfirmBox.innerHTML = `
        <div style="font-weight:500;color:var(--danger);">${escapeHtml(t(loc, 'reclaimConfirmDirtyTitle'))}</div>
        ${scopeMetaHtml}
        <div style="color:var(--fg);line-height:1.55;">${escapeHtml(
          t(loc, 'reclaimConfirmDirtyDesc', { count: dirtyCount }),
        )}</div>
        ${dirtyListHtml}
        ${dirtyTruncatedHtml}
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" id="rc-do-dirty" class="dala-danger-pill is-solid dala-trans" style="padding:6px 14px;" ${canConfirmDirty ? '' : 'disabled'}>${escapeHtml(t(loc, 'reclaimConfirmDirtyBtn'))}</button>
          <button type="button" id="rc-do-cancel" class="dala-ghost-pill dala-trans" style="padding:6px 14px;">${escapeHtml(t(loc, 'confirmCancel'))}</button>
        </div>
      `;
      document.getElementById('rc-do-dirty')?.addEventListener('click', () => {
        if (
          !canConfirmDirty ||
          confirmGen !== contextGen ||
          confirmCid !== state.boundConversationId ||
          state.switchingContext ||
          state.reclaimPending !== 'dirty'
        ) {
          revokeReclaimConfirmationDom();
          return;
        }
        state.reclaimPending = null;
        runProactiveReclaim(
          'dirty',
          confirmGen,
          confirmCid,
          confirmedDirtyTargets,
          confirmScopeInfo,
        );
      });
    }
    document.getElementById('rc-do-cancel')?.addEventListener('click', () => {
      state.reclaimPending = null;
      patchReclaimSettings();
    });
  }
  dom.rcConfirmAcc.classList.add('is-open');
  dom.rcConfirmAcc.setAttribute('aria-hidden', 'false');
  dom.rcConfirmAcc.inert = false;
}

// =========================================================================
// SERVER ACTIONS & SMART POLLING
// =========================================================================
async function runProactiveReclaim(
  mode = 'safe',
  expectedGen = contextGen,
  expectedCid = state.boundConversationId,
  confirmedDirtyTargets = null,
  confirmScopeInfo = null,
) {
  if (
    state.reclaiming ||
    state.switchingContext ||
    expectedGen !== contextGen ||
    expectedCid !== state.boundConversationId
  ) {
    return;
  }
  const dirtyOnly = mode === 'dirty' || mode === true;
  const effectiveScope = confirmScopeInfo?.scope ?? state.dashboard?.reclaimStats?.scope ?? null;
  const effectiveScopedPlanId =
    confirmScopeInfo?.scopedPlanId ??
    state.dashboard?.reclaimStats?.scopedPlanId ??
    state.dashboard?.activePlan?.id ??
    null;
  // R9 + L2: Never execute dirty force-clean without an explicit non-empty confirmedDirtyTargets list,
  // and never execute plan-scoped reclaim without a valid planId.
  if (dirtyOnly && (!Array.isArray(confirmedDirtyTargets) || confirmedDirtyTargets.length === 0)) {
    return;
  }
  if (effectiveScope === 'plan' && !effectiveScopedPlanId) {
    return;
  }
  state.reclaiming = true;
  patchReclaimSettings();

  try {
    const args = dirtyOnly
      ? {
          forceDirtyWorktrees: true,
          dirtyWorktreesOnly: true,
          confirmedDirtyTargets,
        }
      : {
          forceAllFinished: true,
          forceDirtyWorktrees: false,
          archiveOnly: true,
        };
    if (effectiveScope === 'global') {
      args.scope = 'global';
    } else if (effectiveScope === 'plan') {
      args.scope = 'plan';
      args.planId = effectiveScopedPlanId;
    } else if (state.boundConversationId && !state.isSidecar) {
      args.conversationId = state.boundConversationId;
    }
    if (state.dashboard?.activePlan?.id) {
      args.protectPlanId = state.dashboard.activePlan.id;
    }
    const res = await callTool('codex_reclaim_resources', args);
    // V10 (E2E-9): Discard stale reclaim response if user switched conversations while in flight!
    if (expectedGen !== contextGen || expectedCid !== state.boundConversationId) {
      return;
    }
    if (res?.isError) throw new Error(res.content?.[0]?.text || 'Reclaim failed');

    const sc = res?.structuredContent;
    const loc = getLocale();
    if (sc?.reclaimStats && state.dashboard) {
      state.dashboard.reclaimStats = sc.reclaimStats;
    }
    // V21 (UI-7 + E2E-10): Surface skipped and per-item failure results explicitly instead of "nothing to reclaim"
    if (sc?.skipped) {
      showToast(t(loc, 'toastReclaimSkipped', { reason: sc.reason || 'skipped' }), 'warn');
    } else if (sc?.summary) {
      const s = sc.summary;
      const failedCount = (s.failedSessions || 0) + (s.failedWorktrees || 0);
      const totalCleaned =
        (s.reclaimedSessions || 0) +
        (s.reclaimedWorktrees || 0) +
        (s.reclaimedPlans || 0) +
        (s.archivedWorkers || 0);
      if (failedCount > 0 || (Array.isArray(s.errors) && s.errors.length > 0)) {
        showToast(
          t(loc, 'toastReclaimFailedItems', {
            failed: Math.max(failedCount, Array.isArray(s.errors) ? s.errors.length : 0),
            sessions: s.reclaimedSessions || 0,
            worktrees: s.reclaimedWorktrees || 0,
          }),
          'error',
        );
      } else if (
        totalCleaned === 0 &&
        (s.skippedDirtyWorktrees || 0) === 0 &&
        (s.skippedRunning || 0) > 0
      ) {
        showToast(
          t(loc, 'toastReclaimSkippedRunning', { running: s.skippedRunning }),
          'warn',
        );
      } else if (totalCleaned === 0 && (s.skippedDirtyWorktrees || 0) === 0) {
        showToast(t(loc, 'toastReclaimNothing'), 'info');
      } else if ((s.skippedDirtyWorktrees || 0) > 0) {
        showToast(
          t(loc, 'toastReclaimDoneDirtySkipped', {
            sessions: s.reclaimedSessions || 0,
            worktrees: s.reclaimedWorktrees || 0,
            dirty: s.skippedDirtyWorktrees || 0,
          }),
          'warn',
        );
      } else if (s.archiveOnly === true || ((s.archivedWorkers || 0) > 0 && (s.reclaimedPlans || 0) === 0)) {
        showToast(
          t(loc, 'toastArchiveDone', {
            archived: s.archivedWorkers || 0,
            sessions: s.reclaimedSessions || 0,
            worktrees: s.reclaimedWorktrees || 0,
          }),
          'success',
        );
      } else {
        showToast(
          t(loc, 'toastReclaimDone', {
            sessions: s.reclaimedSessions || 0,
            worktrees: s.reclaimedWorktrees || 0,
            plans: s.reclaimedPlans || 0,
          }),
          'success',
        );
      }
    }
    await loadState(true);
  } catch (err) {
    if (expectedGen === contextGen && expectedCid === state.boundConversationId) {
      showToast(t(getLocale(), 'toastReclaimFailed', { error: err?.message || err }), 'error');
    }
  } finally {
    state.reclaiming = false;
    patchReclaimSettings();
  }
}

async function archiveWorkerAction(planId, workerName) {
  if (!planId || !workerName || state.switchingContext) return;
  const key = `${planId}:${workerName}`;
  if (state.archivingWorkers.has(key)) return;
  const expectedGen = contextGen;
  const expectedCid = state.boundConversationId;
  state.archivingWorkers.add(key);
  patchMonitorViews();
  try {
    const res = await callTool('app_archive_worker', { planId, workerName });
    if (expectedGen !== contextGen || expectedCid !== state.boundConversationId) return;
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Archive failed');
    }
    const sc = res?.structuredContent || {};
    const loc = getLocale();
    const errs = Array.isArray(sc.errors) ? sc.errors : [];
    if (sc.archived === false) {
      throw new Error(errs.join('; ') || sc.partialError || 'Archive failed');
    }
    if (sc.partialError || errs.length > 0) {
      showToast(
        t(loc, 'toastWorkerArchivePartial', {
          name: workerName,
          error: sc.partialError || errs.join('; '),
        }),
        'warn',
      );
    } else if (sc.skippedDirtyWorktree) {
      showToast(t(loc, 'toastWorkerArchiveDirty', { name: workerName }), 'warn');
    } else {
      showToast(t(loc, 'toastWorkerArchived', { name: workerName }), 'success');
    }
    await loadState(true);
  } catch (err) {
    if (expectedGen === contextGen && expectedCid === state.boundConversationId) {
      showToast(
        t(getLocale(), 'toastWorkerArchiveFailed', { error: err?.message || err }),
        'error',
      );
    }
  } finally {
    state.archivingWorkers.delete(key);
    patchMonitorViews();
  }
}

async function retryFailedWorkerAction(planId, workerName) {
  if (!planId || !workerName || state.switchingContext) return;
  const key = `${planId}:${workerName}`;
  if (state.retryingWorkers.has(key)) return;
  const expectedGen = contextGen;
  const expectedCid = state.boundConversationId;
  state.retryingWorkers.add(key);
  patchMonitorViews();
  try {
    const args = { planId, retryFailedWorkers: [workerName] };
    if (state.boundConversationId && !state.isSidecar) {
      args.conversationId = state.boundConversationId;
    }
    const res = await callTool('codex_swarm_run', args);
    if (expectedGen !== contextGen || expectedCid !== state.boundConversationId) return;
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Retry failed');
    }
    const retried = res?.structuredContent?.retriedWorkers;
    if (Array.isArray(retried) && !retried.includes(workerName)) {
      showToast(t(getLocale(), 'toastWorkerRetrySkipped', { name: workerName }), 'info');
    } else {
      showToast(t(getLocale(), 'toastWorkerRetryStarted', { name: workerName }), 'success');
    }
    await loadState(true);
  } catch (err) {
    if (expectedGen === contextGen && expectedCid === state.boundConversationId) {
      showToast(t(getLocale(), 'toastWorkerRetryFailed', { error: err?.message || err }), 'error');
    }
  } finally {
    state.retryingWorkers.delete(key);
    patchMonitorViews();
  }
}

async function retryAutoWakeAction(planId) {
  if (!planId || state.retryingAutoWakePlans.has(planId) || state.switchingContext) return;
  const expectedGen = contextGen;
  const expectedCid = state.boundConversationId;
  state.retryingAutoWakePlans.add(planId);
  patchMonitorViews();
  try {
    const args = { planId };
    if (state.boundConversationId && !state.isSidecar) {
      args.conversationId = state.boundConversationId;
    }
    const res = await callTool('app_retry_auto_wake', args);
    if (expectedGen !== contextGen || expectedCid !== state.boundConversationId) return;
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Retry wake failed');
    }
    if (res?.structuredContent?.autoWakeStatus && state.dashboard) {
      state.dashboard.autoWakeStatus = res.structuredContent.autoWakeStatus;
      patchMonitorViews();
    }
    showToast(t(getLocale(), 'toastAutoWakeRearmed'), 'success');
    await loadState(true);
  } catch (err) {
    if (expectedGen === contextGen && expectedCid === state.boundConversationId) {
      showToast(t(getLocale(), 'toastAutoWakeRetryFailed', { error: err?.message || err }), 'error');
    }
  } finally {
    state.retryingAutoWakePlans.delete(planId);
    patchMonitorViews();
  }
}

async function copyPlanSummaryAction(plan, workerStates = []) {
  if (!plan) return;
  const loc = getLocale();
  const lines = [`Plan \`${plan.id}\` (${plan.swarmTitle || plan.goal || plan.id}) — status=${plan.status}`];
  for (const w of plan.workers || []) {
    const st = workerStates.find((x) => x.workerName === w.name);
    const eff = getWorkerEffectiveStatus(plan, st);
    const snippet = String(st?.error || st?.lastMessage || st?.currentActivity || '').trim().slice(0, 180);
    lines.push(`- @${w.name} [${eff}]${snippet ? `: ${snippet}` : ''}`);
  }
  const ok = await copyTextToClipboard(lines.join('\n'));
  showToast(t(loc, ok ? 'toastSummaryCopied' : 'toastCopyFailed'), ok ? 'info' : 'warn');
}

async function sendFollowupAction(planId, workerName, expectedConversationId = undefined) {
  if (!planId || !workerName || state.switchingContext) return;
  const sc = state.dashboard;
  const activePlan = sc?.activePlan;
  if (!activePlan || activePlan.id !== planId) return;
  const renderedCid = sc.boundConversationId || null;
  if (expectedConversationId !== undefined && renderedCid !== expectedConversationId) return;
  if (state.boundConversationId && renderedCid && state.boundConversationId !== renderedCid) return;
  if (
    activePlan.conversationId &&
    state.boundConversationId &&
    activePlan.conversationId !== state.boundConversationId
  ) {
    return;
  }
  if (state.selectedPlanId && state.selectedPlanId !== planId) return;
  const workers = Array.isArray(activePlan.workers) ? activePlan.workers : [];
  if (!workers.some((w) => w.name === workerName)) return;

  const key = `${planId}:${workerName}`;
  if (state.sendingFollowups.has(key)) return;
  const curWorker = workers.find((w) => w.name === workerName) || null;
  const curSt = (sc.workerStates || []).find((x) => x.workerName === workerName);
  const curEff = getWorkerEffectiveStatus(activePlan, curSt);
  if (curEff === 'running' || curEff === 'stopping') return;
  const resumeInfo = resolveUiWorkerResumability(activePlan, curWorker, curSt);
  if (!resumeInfo.resumable && resumeInfo.reason !== 'policy_blocked') return;
  const draft = String(state.followupDrafts.get(key) || '').trim();
  if (!draft) return;

  const expectedGen = contextGen;
  const expectedCid = state.boundConversationId;
  state.sendingFollowups.add(key);
  state.feedStickToBottom = true;
  patchFeedSubView(false);
  const sentViewKey = state.feedViewKey;
  scheduleFeedScrollToBottom();

  try {
    const res = await callTool('codex_worker_send', {
      planId,
      workerName,
      message: draft,
    });
    // V20 + D23: Reject empty { content: [] } or empty structuredContent: {} so draft is never lost!
    const hasNonEmptyText =
      Array.isArray(res?.content) &&
      res.content.some((c) => typeof c?.text === 'string' && c.text.trim().length > 0);
    const hasStructuredPayload = Boolean(
      res?.structuredContent &&
        typeof res.structuredContent === 'object' &&
        !Array.isArray(res.structuredContent) &&
        Object.keys(res.structuredContent).length > 0,
    );
    const hasExpectedPayload = Boolean(
      res && typeof res === 'object' && (hasStructuredPayload || hasNonEmptyText),
    );
    if (!hasExpectedPayload || res.isError) {
      const errText =
        res?.content?.find?.((c) => typeof c?.text === 'string' && c.text.trim())?.text ||
        res?.error ||
        'Follow-up failed';
      throw new Error(errText);
    }
    state.followupDrafts.set(key, '');
    if (expectedGen !== contextGen || expectedCid !== state.boundConversationId) {
      return;
    }
    const ta = document.getElementById('native-composer-input');
    if (ta && dom.boardFooter.dataset.draftKey === key) ta.value = '';
    showToast(t(getLocale(), 'toastFollowupSent', { name: workerName }), 'success');
    await loadState(true);
    if (expectedGen !== contextGen || expectedCid !== state.boundConversationId) {
      return;
    }
    // Respect the user's latest scroll intent and active view: NEVER yank if user scrolled up or switched views while waiting!
    if (
      state.screen === 'home' &&
      state.swarmSubView === 'feed' &&
      state.feedViewKey === sentViewKey &&
      state.feedStickToBottom === true
    ) {
      scheduleFeedScrollToBottom();
    } else {
      syncJumpLatestPill();
    }
  } catch (err) {
    if (expectedGen === contextGen && expectedCid === state.boundConversationId) {
      showToast(t(getLocale(), 'toastFollowupFailed', { error: err?.message || err }), 'error');
    }
  } finally {
    state.sendingFollowups.delete(key);
    patchFeedSubView(false);
  }
}

async function stopWorkerAction(planId, workerName, opts = {}) {
  if (!planId || state.switchingContext) return;
  const sc = state.dashboard;
  if (!sc) return;
  const { expectedConversationId } = opts;
  const activePlan = sc.activePlan;
  if (!activePlan || activePlan.id !== planId) return;
  const renderedCid = sc.boundConversationId || null;
  if (expectedConversationId !== undefined && renderedCid !== expectedConversationId) return;
  if (state.boundConversationId && renderedCid && state.boundConversationId !== renderedCid) return;
  if (
    activePlan.conversationId &&
    state.boundConversationId &&
    activePlan.conversationId !== state.boundConversationId
  ) {
    return;
  }
  if (state.selectedPlanId && state.selectedPlanId !== planId) return;
  if (workerName) {
    const workers = Array.isArray(activePlan.workers) ? activePlan.workers : [];
    if (!workers.some((w) => w.name === workerName)) return;
  }

  const stopKey = `${planId}:${workerName || '__all__'}`;
  if (state.stoppingKeys.has(stopKey)) return;
  state.stoppingKeys.add(stopKey);
  patchMonitorViews();

  try {
    const args = { planId };
    if (workerName) args.workerName = workerName;
    const res = await callTool('codex_worker_stop', args);
    if (res?.isError) throw new Error(res.content?.[0]?.text || 'Stop failed');
    const loc = getLocale();
    const hasPendingStop = Boolean(
      res?.structuredContent?.stopped?.some((w) => w?.timedOut || w?.status === 'stopping'),
    );
    showToast(
      hasPendingStop
        ? t(loc, 'statusStopping')
        : workerName
          ? t(loc, 'toastWorkerStopped', { name: workerName })
          : t(loc, 'toastAllStopped'),
      'info',
    );
    await loadState(true);
  } catch (err) {
    showToast(t(getLocale(), 'toastStopFailed', { error: err?.message || err }), 'error');
  } finally {
    state.stoppingKeys.delete(stopKey);
    patchMonitorViews();
  }
}

async function saveSettingsPatch(patch, okMsgBuilder, animateModels = false) {
  if (state.busy) return;
  const patchKeys = Object.keys(patch || {});
  const isConvPolicyPatch =
    isConversationSettingsScope() &&
    patchKeys.length > 0 &&
    patchKeys.every((k) => CONVERSATION_OVERRIDABLE_KEYS.has(k));

  const expectedSurface = state.surface;
  const renderedCid = state.dashboard?.boundConversationId || null;
  const expectedCid = isConvPolicyPatch ? renderedCid : state.boundConversationId || null;

  if (isConvPolicyPatch) {
    if (
      state.switchingContext ||
      expectedSurface !== 'aux_pane' ||
      !renderedCid ||
      renderedCid !== state.boundConversationId
    ) {
      return;
    }
  }

  const saveToken = ++activeSaveToken;
  setBusy(true);

  // Preserve exact legacy payload (omit `scope`) whenever saving in Global scope or unbound!
  const args = isConvPolicyPatch
    ? {
        scope: 'conversation',
        conversationId: renderedCid,
        ...patch,
      }
    : patch;

  try {
    const res = await callTool('codex_set_settings', args);
    if (res?.isError) throw new Error(res.content?.[0]?.text || 'Save failed');

    // Guard against cross-session / cross-surface / A->B->A stale save responses & suppress stale toasts
    const currentCid = state.boundConversationId || null;
    if (saveToken !== activeSaveToken || state.surface !== expectedSurface || currentCid !== expectedCid) {
      return;
    }

    // Immediately invalidate any earlier in-flight loadState so it can never revert the new settings
    dashboardRequestId++;

    // V21 (UI-7): Always apply authoritative structuredContent locally immediately before
    // background loadState(true) so UI reflects saved settings even if silent refresh fails!
    const sc = res?.structuredContent;
    if (sc && state.dashboard) {
      if (sc.settings) state.dashboard.settings = sc.settings;
      if (sc.effectiveSettings) {
        state.dashboard.effectiveSettings = sc.effectiveSettings;
      } else if (sc.settings && (isConvPolicyPatch || !state.dashboard.overrideActive)) {
        state.dashboard.effectiveSettings = sc.settings;
      }
      if (sc.globalSettings) {
        state.dashboard.globalSettings = sc.globalSettings;
      } else if (!isConvPolicyPatch && sc.settings) {
        state.dashboard.globalSettings = sc.settings;
      }
      if (Object.hasOwn(sc, 'settingsOverride')) {
        state.dashboard.settingsOverride = sc.settingsOverride || {};
      }
      if (Object.hasOwn(sc, 'overrideActive')) {
        state.dashboard.overrideActive = Boolean(sc.overrideActive);
      }
      if (Array.isArray(sc.overriddenKeys)) {
        state.dashboard.overriddenKeys = sc.overriddenKeys;
      }
      if (sc.effectiveAgentAllowedModels) {
        state.dashboard.effectiveAgentAllowedModels = sc.effectiveAgentAllowedModels;
      }
      patchStaticI18n();
      patchSettingsView(animateModels);
      patchMonitorViews();
    }

    const refreshBoundSession =
      !isConvPolicyPatch && state.surface === 'aux_pane' && Boolean(currentCid);

    if (refreshBoundSession) {
      await loadState(true);
      if (
        saveToken !== activeSaveToken ||
        state.surface !== expectedSurface ||
        (state.boundConversationId || null) !== expectedCid
      ) {
        return;
      }
    } else {
      loadState(true);
    }

    const loc = getLocale();
    const baseMsg = typeof okMsgBuilder === 'function' ? okMsgBuilder(loc) : okMsgBuilder;
    if (baseMsg) {
      const msg = isConvPolicyPatch ? `${baseMsg}${t(loc, 'toastConvSavedSuffix')}` : baseMsg;
      showToast(msg, 'success');
    }
  } catch (err) {
    const currentCid = state.boundConversationId || null;
    if (saveToken === activeSaveToken && state.surface === expectedSurface && currentCid === expectedCid) {
      showToast(t(getLocale(), 'toastSaveFailed', { error: err?.message || err }), 'error');
    }
  } finally {
    if (saveToken === activeSaveToken) setBusy(false);
  }
}

async function resetConversationOverridesAction() {
  const expectedSurface = state.surface;
  const renderedCid = state.dashboard?.boundConversationId || null;
  if (
    state.busy ||
    state.switchingContext ||
    expectedSurface !== 'aux_pane' ||
    !renderedCid ||
    renderedCid !== state.boundConversationId
  ) {
    return;
  }
  const saveToken = ++activeSaveToken;
  setBusy(true);
  try {
    const res = await callTool('codex_set_settings', {
      scope: 'conversation',
      conversationId: renderedCid,
      resetConversationOverrides: true,
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || 'Reset failed');

    if (
      saveToken !== activeSaveToken ||
      state.surface !== expectedSurface ||
      (state.boundConversationId || null) !== renderedCid
    ) {
      return;
    }

    // Immediately invalidate any earlier in-flight loadState so it can never revert the reset
    dashboardRequestId++;

    const sc = res?.structuredContent;
    if (sc && state.dashboard) {
      const nextEff = sc.effectiveSettings || sc.settings || state.dashboard.globalSettings;
      if (nextEff) {
        state.dashboard.settings = nextEff;
        state.dashboard.effectiveSettings = nextEff;
      }
      if (sc.globalSettings) state.dashboard.globalSettings = sc.globalSettings;
      state.dashboard.settingsOverride = sc.settingsOverride || {};
      state.dashboard.overrideActive = Boolean(sc.overrideActive);
      state.dashboard.overriddenKeys = Array.isArray(sc.overriddenKeys)
        ? sc.overriddenKeys
        : [];
    }
    state.settingsScope = 'global';
    state.settingsScopeUserPicked = false;
    patchStaticI18n();
    patchSettingsView(true);
    patchMonitorViews();
    loadState(true);
    showToast(t(getLocale(), 'toastConvOverridesReset'), 'success');
  } catch (err) {
    if (
      saveToken === activeSaveToken &&
      state.surface === expectedSurface &&
      (state.boundConversationId || null) === renderedCid
    ) {
      showToast(t(getLocale(), 'toastSaveFailed', { error: err?.message || err }), 'error');
    }
  } finally {
    if (saveToken === activeSaveToken) setBusy(false);
  }
}

function patchAll() {
  mountShellOnce();
  patchStaticI18n();
  patchSettingsView(false);
  patchMonitorViews();
}

function isPlanSummaryActive(p) {
  if (!p) return false;
  if (
    Number(p.runningCount || 0) > 0 ||
    Number(p.stoppingCount || 0) > 0 ||
    Number(p.pendingCount || 0) > 0
  ) {
    return true;
  }
  if (Array.isArray(p.workersSummary) && p.workersSummary.length > 0) {
    if (
      p.workersSummary.some(
        (w) => w?.status === 'running' || w?.status === 'stopping' || w?.status === 'pending',
      )
    ) {
      return true;
    }
    if (p.workersSummary.length >= Number(p.workerCount || 0)) {
      return false;
    }
  }
  if (p.status === 'launched') {
    const total = Number(p.workerCount || 0);
    const terminal =
      Number(p.completedCount || 0) +
      Number(p.failedCount || 0) +
      Number(p.cancelledCount || 0) +
      Number(p.interruptedCount || 0);
    if (total > 0 && terminal < total) {
      return true;
    }
  }
  return false;
}

function hasActiveRunningWork(sc) {
  if (!sc) return false;
  if (sc.activePlan) {
    const workerStates = sc.workerStates || [];
    if (
      workerStates.some(
        (w) => w.status === 'running' || w.status === 'pending' || w.status === 'stopping',
      )
    ) {
      return true;
    }
    const workers = Array.isArray(sc.activePlan.workers) ? sc.activePlan.workers : [];
    if (
      workers.some((w) => {
        const st = workerStates.find((x) => x.workerName === w.name);
        const eff = getWorkerEffectiveStatus(sc.activePlan, st);
        return eff === 'running' || eff === 'pending' || eff === 'stopping';
      })
    ) {
      return true;
    }
  }
  if (Array.isArray(sc.conversationPlans)) {
    return sc.conversationPlans.some(isPlanSummaryActive);
  }
  return false;
}

function scheduleSmartPoll(delayMs = 1500) {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  // ZERO polling when idle! Only poll while workers in the displayed view are actively running/stopping/pending.
  if (hasActiveRunningWork(state.dashboard)) {
    state.pollTimer = setTimeout(() => loadState(true), delayMs);
  }
}

function buildScopedArgs() {
  const args = { surface: 'aux_pane' };
  if (state.boundConversationId) {
    args.conversationId = state.boundConversationId;
    if (state.selectedPlanId) args.planId = state.selectedPlanId;
    return args;
  }
  const selectedPlanId = state.selectedPlanId || state.boundPlanId || null;
  if (selectedPlanId) {
    args.planId = selectedPlanId;
  }
  return args;
}

let dashboardRequestId = 0;
async function loadState(isSilent = false) {
  const requestId = ++dashboardRequestId;
  const requestGen = contextGen;
  dashboardLoadInFlight = true;
  inFlightLoadContextGen = requestGen;
  let sidecarRetryDelayMs = null;
  const targetSidecarRev =
    state.pendingSidecarRev !== null ? state.pendingSidecarRev : state.lastSeenSidecarRev;
  const scopedArgs = buildScopedArgs();
  const requestPlanId = scopedArgs.planId || null;
  try {
    const res = await callTool('app_get_dashboard_state', scopedArgs);
    if (requestId !== dashboardRequestId || requestGen !== contextGen) return;
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Dashboard sync failed');
    }
    const rawSc = res?.structuredContent;
    if (!rawSc) {
      throw new Error('Empty dashboard state response');
    }

    // U8: Clean empty state when activePlan is an unlaunched cancelled/revision_requested draft without explicit planId
    const effectivePlan = getEffectiveActivePlan(rawSc);
    const sc =
      !effectivePlan && rawSc.activePlan
        ? { ...rawSc, activePlan: null, workerStates: [] }
        : rawSc;

    // 体验项 B: Unlock stale selectedPlanId when a newer plan in this conversation is running/active
    const newerActive = findNewerActiveConversationPlan(sc);
    if (newerActive) {
      if (!state.userPinnedOldPlan && requestPlanId !== newerActive.id) {
        bumpContextGeneration();
        state.selectedPlanId = newerActive.id;
        state.boundPlanId = newerActive.id;
        state.boardFilter = FEED_FILTER_ALL;
        state.newerActivePlanNotice = null;
        return loadState(isSilent);
      }
      if (state.userPinnedOldPlan) {
        state.newerActivePlanNotice = {
          id: newerActive.id,
          title: newerActive.swarmTitle || newerActive.goal || newerActive.id,
        };
      } else {
        state.newerActivePlanNotice = null;
      }
    } else {
      state.newerActivePlanNotice = null;
    }

    state.hasLoadedOnce = true;
    state.contextLoaded = true;
    state.loadingInitial = false;
    state.loadError = '';
    state.sidecarUnavailable = false;
    state.switchingContext = false;
    state.consecutivePollErrors = 0;
    state.sidecarRevRetryErrors = 0;
    if (typeof sc.sidecarRev === 'number' && Number.isFinite(sc.sidecarRev)) {
      state.lastSeenSidecarRev = sc.sidecarRev;
      state.lastAppliedSidecarRev = sc.sidecarRev;
      if (state.pendingSidecarRev === sc.sidecarRev) {
        state.pendingSidecarRev = null;
      }
    } else if (targetSidecarRev !== null) {
      state.lastAppliedSidecarRev = targetSidecarRev;
      if (state.pendingSidecarRev === targetSidecarRev) {
        state.pendingSidecarRev = null;
      }
    }

    const nextDashLocale =
      sc.globalSettings?.locale || sc.settings?.locale
        ? normalizeLocale(sc.globalSettings?.locale || sc.settings?.locale)
        : null;
    if (nextDashLocale && state.lastDashboardLocale && nextDashLocale !== state.lastDashboardLocale) {
      state.localeOverride = null;
    }
    if (nextDashLocale) {
      state.lastDashboardLocale = nextDashLocale;
    }

    if (state.stopAllArmedPlanId && sc.activePlan?.id !== state.stopAllArmedPlanId) {
      state.stopAllArmedPlanId = null;
    }
    state.dashboard = sc;
    if (sc.boundConversationId && !state.boundConversationId) {
      state.boundConversationId = sc.boundConversationId;
    }
    if (!state.settingsScopeUserPicked) {
      state.settingsScope =
        state.boundConversationId && Boolean(sc.overrideActive)
          ? 'conversation'
          : 'global';
    }
    if (sc.activePlan?.id) {
      state.boundPlanId = sc.activePlan.id;
    } else if (!state.selectedPlanId) {
      state.boundPlanId = null;
    }

    patchAll();
    scheduleSmartPoll();
    if (
      isSidecarRuntime() &&
      state.pendingSidecarRev !== null &&
      state.pendingSidecarRev !== state.lastAppliedSidecarRev
    ) {
      sidecarRetryDelayMs = 100;
    }

    // Instant open with local snapshot -> seamlessly upgrade to live RPC once background check finishes
    if (
      sc.codexStatus?.source === 'local_cache' &&
      sc.codexStatus?.refreshing &&
      !state.autoSyncedLiveStatus &&
      !state.codexRefreshing
    ) {
      state.autoSyncedLiveStatus = true;
      refreshCodexStatusAction(false);
    }
  } catch (err) {
    if (requestId === dashboardRequestId && requestGen === contextGen) {
      state.loadingInitial = false;
      state.switchingContext = false;
      const errMsg = err?.message || String(err);
      const wasUnavailable = state.sidecarUnavailable;
      state.sidecarUnavailable = err?.httpStatus === 503 || /\bplugin (?:is )?unavailable\b/i.test(errMsg);
      if (wasUnavailable || state.sidecarUnavailable || !state.dashboard || !state.contextLoaded) {
        state.loadError = errMsg;
        patchMonitorViews();
      }
      if (!isSilent) {
        showToast(t(getLocale(), 'toastSyncFailed', { error: errMsg }), 'error');
      }
      if (hasActiveRunningWork(state.dashboard)) {
        state.consecutivePollErrors = Math.min(state.consecutivePollErrors + 1, 5);
        const retryDelayMs = Math.min(10000, 1500 * Math.pow(2, state.consecutivePollErrors - 1));
        scheduleSmartPoll(retryDelayMs);
      } else if (
        isSidecarRuntime() &&
        (state.sidecarUnavailable || !state.contextLoaded ||
          (state.pendingSidecarRev !== null &&
            state.pendingSidecarRev !== state.lastAppliedSidecarRev))
      ) {
        state.sidecarRevRetryErrors = Math.min(state.sidecarRevRetryErrors + 1, 5);
        sidecarRetryDelayMs = Math.min(
          10000,
          600 * Math.pow(2, state.sidecarRevRetryErrors - 1),
        );
      } else if (!state.contextLoaded || state.sidecarUnavailable) {
        state.consecutivePollErrors = Math.min(state.consecutivePollErrors + 1, 5);
        const retryDelayMs = Math.min(10000, 1000 * Math.pow(2, state.consecutivePollErrors - 1));
        if (state.pollTimer) clearTimeout(state.pollTimer);
        state.pollTimer = setTimeout(() => loadState(true), retryDelayMs);
      }
    }
  } finally {
    if (requestId === dashboardRequestId) {
      dashboardLoadInFlight = false;
      if (sidecarRetryDelayMs !== null && requestGen === contextGen) {
        scheduleSidecarStateSync(sidecarRetryDelayMs);
      }
    }
  }
}

let lastPaneWakeAt = 0;
function onPaneBecameVisible() {
  if (!state.mounted || state.loadingInitial) return;
  const now = Date.now();
  if (syncSidecarConversationIdFromHost()) {
    lastPaneWakeAt = now;
    return;
  }
  if (now - lastPaneWakeAt < 400) return;
  lastPaneWakeAt = now;
  if (state.isSidecar && sidecarRevConsecutive404 > 0) {
    sidecarRevConsecutive404 = 0;
    sidecarRevSkippedPolls = 0;
  }
  if (state.isSidecar && !sidecarRevUnsupported && !sidecarRevTimer) {
    startSidecarLiveSync();
  }
  loadState(true);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    onPaneBecameVisible();
  }
});
window.addEventListener('focus', () => {
  onPaneBecameVisible();
});
window.addEventListener('pageshow', (ev) => {
  if (ev?.persisted) {
    onPaneBecameVisible();
  }
});
window.addEventListener('pagehide', () => {
  stopSidecarLiveSync();
});
window.addEventListener('beforeunload', () => {
  stopSidecarLiveSync();
});

app.ontoolinput = ({ arguments: args }) => {
  state.sawToolInput = true;
  state.toolInputHadPlanId = Boolean(args?.planId);
  let contextChanged = false;

  if (args && Object.hasOwn(args, 'conversationId')) {
    const rawCid = args.conversationId;
    const cleanCid = typeof rawCid === 'string' ? rawCid.trim() : '';
    if (rawCid === null || rawCid === '') {
      if (
        state.boundConversationId !== null ||
        state.selectedPlanId !== null ||
        state.boundPlanId !== null
      ) {
        activeSaveToken++;
        setBusy(false);
        state.boundConversationId = null;
        state.selectedPlanId = null;
        state.boundPlanId = null;
        state.userPinnedOldPlan = false;
        state.boardFilter = FEED_FILTER_ALL;
        state.settingsScopeUserPicked = false;
        state.settingsScope = 'global';
        contextChanged = true;
      }
    } else if (cleanCid) {
      if (state.boundConversationId !== cleanCid) {
        activeSaveToken++;
        setBusy(false);
        state.selectedPlanId = null;
        state.boundPlanId = null;
        state.userPinnedOldPlan = false;
        state.boardFilter = FEED_FILTER_ALL;
        state.settingsScopeUserPicked = false;
        contextChanged = true;
      }
      state.boundConversationId = cleanCid;
    }
  }

  if (args?.planId) {
    if (state.selectedPlanId !== args.planId || state.boundPlanId !== args.planId) {
      state.boardFilter = FEED_FILTER_ALL;
      state.userPinnedOldPlan = false;
      contextChanged = true;
    }
    state.selectedPlanId = args.planId;
    state.boundPlanId = args.planId;
  } else if (args?.conversationId) {
    if (state.selectedPlanId !== null) contextChanged = true;
    state.selectedPlanId = null;
    state.userPinnedOldPlan = false;
  }

  if (contextChanged) {
    bumpContextGeneration();
    state.switchingContext = true;
    clearTransientMonitorContext({ clearConversation: true });
  }

  state.requestedTab = args?.tab || null;
  if (args?.tab === 'models') {
    state.userPickedScreen = true;
    setScreen('settings');
  } else if (args?.tab === 'swarm' || args?.tab === 'workers' || args?.tab === 'plan') {
    state.userPickedScreen = true;
    setScreen('home');
  }
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  let contextChanged = false;

  if (sc && Object.hasOwn(sc, 'conversationId')) {
    const rawCid = sc.conversationId;
    const cleanCid = typeof rawCid === 'string' ? rawCid.trim() : '';
    if (rawCid === null || rawCid === '') {
      if (
        state.boundConversationId !== null ||
        state.selectedPlanId !== null ||
        state.boundPlanId !== null
      ) {
        activeSaveToken++;
        setBusy(false);
        state.boundConversationId = null;
        state.selectedPlanId = null;
        state.boundPlanId = null;
        state.userPinnedOldPlan = false;
        state.boardFilter = FEED_FILTER_ALL;
        state.settingsScopeUserPicked = false;
        state.settingsScope = 'global';
        contextChanged = true;
      }
    } else if (cleanCid) {
      if (state.boundConversationId !== cleanCid) {
        activeSaveToken++;
        setBusy(false);
        if (!state.toolInputHadPlanId) state.selectedPlanId = null;
        state.boundPlanId = null;
        state.userPinnedOldPlan = false;
        state.boardFilter = FEED_FILTER_ALL;
        state.settingsScopeUserPicked = false;
        contextChanged = true;
      }
      state.boundConversationId = cleanCid;
    }
  }

  if (sc?.planId) {
    if (state.boundPlanId !== sc.planId) {
      contextChanged = true;
    }
    state.boundPlanId = sc.planId;
    if (!state.sawToolInput || state.toolInputHadPlanId) {
      if (state.selectedPlanId !== sc.planId) {
        state.boardFilter = FEED_FILTER_ALL;
        state.userPinnedOldPlan = false;
        contextChanged = true;
      }
      state.selectedPlanId = sc.planId;
    }
  }

  if (contextChanged) {
    bumpContextGeneration();
    state.switchingContext = true;
    clearTransientMonitorContext({ clearConversation: true });
  }

  state.sawToolInput = false;
  state.toolInputHadPlanId = false;
  // Only jump to Settings when the caller EXPLICITLY requested tab="models"
  // (prevents legacy/default server responses from hijacking Home -> Settings)
  const explicit = sc?.explicitTab || state.requestedTab;
  if (explicit === 'models') {
    state.userPickedScreen = true;
    setScreen('settings');
  } else if (explicit === 'swarm' || explicit === 'workers' || explicit === 'plan') {
    state.userPickedScreen = true;
    setScreen('home');
  }
  loadState(true);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  } else if (ctx?.styles?.variables) {
    const inferred = inferThemeModeFromCssVars(ctx.styles.variables);
    if (inferred) {
      applyDocumentTheme(inferred);
      applyThemeToDocument(inferred);
    }
  }
  if (ctx?.locale) {
    const nextLoc = normalizeLocale(ctx.locale);
    const prevHostLoc = state.hostLocale;
    const prevEffLoc = getLocale();
    state.hostLocale = nextLoc;
    if (prevHostLoc && nextLoc !== prevHostLoc) {
      state.localeOverride = nextLoc;
      if (state.mounted) patchAll();
    } else if (
      !(state.dashboard?.globalSettings?.locale || state.dashboard?.settings?.locale) &&
      nextLoc !== prevEffLoc &&
      state.mounted
    ) {
      patchAll();
    }
  }

  const hostCidPatch = extractConversationIdPatchFromHostContext(ctx);
  let shouldReload = false;
  let contextChanged = false;

  if (hostCidPatch.present) {
    if (hostCidPatch.value === null) {
      // Explicit conversationId: null -> unbind & clear stale plan/activePlan
      if (
        state.boundConversationId !== null ||
        state.selectedPlanId !== null ||
        state.boundPlanId !== null ||
        state.dashboard?.activePlan
      ) {
        activeSaveToken++;
        setBusy(false);
        state.boundConversationId = null;
        state.selectedPlanId = null;
        state.boundPlanId = null;
        state.userPinnedOldPlan = false;
        state.boardFilter = FEED_FILTER_ALL;
        state.settingsScopeUserPicked = false;
        state.settingsScope = 'global';
        contextChanged = true;
        shouldReload = true;
      }
    } else if (hostCidPatch.value !== state.boundConversationId) {
      activeSaveToken++;
      setBusy(false);
      state.boundConversationId = hostCidPatch.value;
      state.selectedPlanId = null;
      state.boundPlanId = null;
      state.userPinnedOldPlan = false;
      state.boardFilter = FEED_FILTER_ALL;
      state.settingsScopeUserPicked = false;
      contextChanged = true;
      shouldReload = true;
    }
  }

  if (contextChanged) {
    bumpContextGeneration();
    state.switchingContext = true;
    clearTransientMonitorContext({ clearConversation: true });
  }

  if (shouldReload && state.mounted) {
    loadState(true);
  }
};

async function init() {
  mountShellOnce();
  patchMonitorViews();

  // Sidecar aux_pane runtime: zero-click automatic conversation binding (skip MCP app.connect)
  if (isSidecarRuntime()) {
    state.isSidecar = true;
    bindSidecarHostEvents();
    const urlCid =
      typeof window !== 'undefined' && typeof URLSearchParams !== 'undefined'
        ? new URLSearchParams(window.location?.search || '').get('conversationId')
        : null;
    const initialHostCid = normalizeCid(window.sidecar?.conversationId);
    state.lastObservedSidecarCid = initialHostCid;
    state.boundConversationId = normalizeCid(initialHostCid || urlCid);
    await loadState(false);
    startSidecarLiveSync();
    return;
  }

  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    applyThemeToDocument(ctx.theme);
  } else if (ctx?.styles?.variables) {
    const inferred = inferThemeModeFromCssVars(ctx.styles.variables);
    if (inferred) {
      applyDocumentTheme(inferred);
      applyThemeToDocument(inferred);
    }
  }
  if (ctx?.locale) {
    state.hostLocale = normalizeLocale(ctx.locale);
    if (!state.dashboard && state.mounted) {
      patchStaticI18n();
      patchMonitorViews();
    }
  }

  const hostCidPatch = extractConversationIdPatchFromHostContext(ctx);
  if (hostCidPatch.present) {
    if (hostCidPatch.value === null) {
      state.boundConversationId = null;
    } else if (!state.boundConversationId) {
      state.boundConversationId = hostCidPatch.value;
    }
  }

  await loadState(false);
}

init().catch((err) => {
  state.loadingInitial = false;
  const errMsg = err?.message || String(err);
  if (!state.dashboard) {
    state.loadError = errMsg;
    patchMonitorViews();
  }
  showToast(t(getLocale(), 'toastConnectFailed', { error: errMsg }), 'error');
});
