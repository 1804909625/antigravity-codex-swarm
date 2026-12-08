import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { launchTestBrowser, openApp } from './helpers/browser-host.mjs';

const uiDir = path.resolve(process.env.SWARM_E2E_UI_DIR || 'ui');
const appHtmlPath = path.join(uiDir, 'app.html');
const cardHtmlPath = path.join(uiDir, 'approval-card.html');
const snapshot = structuredContent => ({ structuredContent });

const modelsCatalog = {
  allModels: [
    { slug: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { slug: 'gpt-5.3-codex-spark', displayName: 'GPT-5.3 Codex Spark', supportedEfforts: ['low', 'medium', 'high'] },
    { slug: 'o4-mini', displayName: 'o4-mini', supportedEfforts: ['low', 'medium', 'high'] },
  ],
  groups: [{
    title: 'Codex Models',
    hidden: false,
    models: [
      { slug: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] },
      { slug: 'gpt-5.3-codex-spark', displayName: 'GPT-5.3 Codex Spark', supportedEfforts: ['low', 'medium', 'high'] },
      { slug: 'o4-mini', displayName: 'o4-mini', supportedEfforts: ['low', 'medium', 'high'] },
    ],
  }],
};

// Realistic 5h (75% remaining) + 7d (60% remaining) quota.windows fixture
const realisticCodexStatus = {
  source: 'live',
  fetchedAt: '2026-12-07T04:50:00.000Z',
  checkedAt: '2026-12-07T04:50:00.000Z',
  refreshing: false,
  liveError: null,
  account: { loggedIn: true, authMode: 'chatgpt', email: 'qa@codex.local', planType: 'pro' },
  quota: {
    windows: [
      { kind: '5h', windowMinutes: 300, usedPercent: 25, remainingPercent: 75, resetsAt: '2026-12-07T09:50:00.000Z' },
      { kind: '7d', windowMinutes: 10080, usedPercent: 40, remainingPercent: 60, resetsAt: '2026-12-13T04:50:00.000Z' },
    ],
    extraLimits: [],
    credits: null,
    planType: 'pro',
    ordinaryUsageAllowed: true,
    spendControlReached: false,
    rateLimitReachedType: null,
    resetCreditsCount: 0,
  },
  device: { modelsCacheExists: true, diskFreeBytes: 80 * 1024 ** 3, cliVersion: '0.42.0' },
  alerts: [],
};

const activePlanFixture = {
  id: 'plan-visual-1',
  conversationId: 'conv-visual-01',
  swarmTitle: 'Release Verification & UI Contrast Audit',
  goal: 'Verify narrow panes, contrast ratios, and tooltip clamping across all themes',
  cwd: 'G:\\DS_work\\codex-swarm',
  status: 'launched',
  workers: [
    { name: 'alpha-builder', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'branch', task: 'Build UI bundles and tokens' },
    { name: 'beta-verifier', role: 'verifier', model: 'gpt-5.3-codex-spark', reasoningEffort: 'medium', workspace: 'inherit', task: 'Audit visual contrast and layout' },
  ],
};

const workerStatesFixture = [
  {
    workerName: 'alpha-builder',
    status: 'running',
    threadId: 'thr-vis-1',
    currentActivity: 'Running: npm run build:ui',
    workingDirectory: 'G:\\DS_work\\codex-swarm',
    changedFiles: ['ui-src/tokens.css', 'ui-src/app.js'],
    turns: [{ turnIndex: 1, ts: '2026-12-07T04:40:00.000Z', prompt: 'Build UI' }],
    recentEvents: [
      { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T04:40:00.000Z' },
      { type: 'item.started', text: 'Command started: npm run build:ui', ts: '2026-12-07T04:40:02.000Z' },
    ],
  },
  {
    workerName: 'beta-verifier',
    status: 'failed',
    threadId: 'thr-vis-2',
    error: 'Visual contrast assertion failed on secondary label in light theme',
    lastError: 'Visual contrast assertion failed on secondary label in light theme',
    workingDirectory: 'G:\\DS_work\\codex-swarm',
    turns: [{
      turnIndex: 1,
      ts: '2026-12-07T04:40:00.000Z',
      completedAt: '2026-12-07T04:40:12.000Z',
      durationMs: 12000,
      status: 'failed',
      error: 'Visual contrast assertion failed on secondary label in light theme',
    }],
    recentEvents: [
      { type: 'turn.started', text: 'Turn started', ts: '2026-12-07T04:40:00.000Z' },
      { type: 'item.started', text: 'Command started: npm test', ts: '2026-12-07T04:40:01.000Z' },
      { type: 'item.completed', text: 'Command done: npm test (exit 1)', ts: '2026-12-07T04:40:10.000Z' },
      { type: 'turn.failed', text: 'Turn failed: Visual contrast assertion failed on secondary label in light theme', ts: '2026-12-07T04:40:12.000Z' },
    ],
  },
];

const recentPlansFixture = [{
  id: activePlanFixture.id,
  conversationId: activePlanFixture.conversationId,
  swarmTitle: activePlanFixture.swarmTitle,
  goal: activePlanFixture.goal,
  cwd: activePlanFixture.cwd,
  status: 'launched',
  executed: true,
  resumableCount: 1,
  hasResumableThread: true,
  memoryState: 'active',
  workerCount: 2,
  completedCount: 0,
  runningCount: 1,
  stoppingCount: 0,
  failedCount: 1,
  updatedAt: '2026-12-07T04:45:00.000Z',
  workersSummary: [
    { name: 'alpha-builder', role: 'author', model: 'gpt-5.3-codex', status: 'running', durationMs: 8000, currentActivity: 'Running: npm run build:ui', error: '' },
    { name: 'beta-verifier', role: 'verifier', model: 'gpt-5.3-codex-spark', status: 'failed', durationMs: 12000, currentActivity: '', error: 'Visual contrast assertion failed' },
  ],
}];

// Injects WCAG contrast & DOM geometry inspection helpers inside the browser frame.
async function injectAuditHelpers(frame) {
  await frame.addStyleTag({
    content: '*, *::before, *::after { transition-duration: 0s !important; animation-duration: 0s !important; }',
  });
  await frame.evaluate(() => {
    function parseColor(str) {
      if (!str || str === 'transparent') return [0, 0, 0, 0];
      const rgba = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
      if (rgba) {
        return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] !== undefined ? Number(rgba[4]) : 1];
      }
      const srgb = str.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/i);
      if (srgb) {
        return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] !== undefined ? Number(srgb[4]) : 1];
      }
      return [0, 0, 0, 0];
    }
    function blend(fg, bg) {
      const a = Math.max(0, Math.min(1, fg[3]));
      return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
        1,
      ];
    }
    function relLuminance([r, g, b]) {
      const lin = v => {
        const s = Math.max(0, Math.min(255, v)) / 255;
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    }
    window.__auditContrast = (selector) => {
      const el = typeof selector === 'string' ? document.querySelector(selector) : selector;
      if (!el) return null;
      const chain = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        chain.push(cur);
        cur = cur.parentElement;
      }
      chain.reverse();
      const isLight = document.body.dataset.theme === 'light';
      let bg = isLight ? [255, 255, 255, 1] : [13, 16, 22, 1];
      let cumulativeOpacity = 1;
      for (const node of chain) {
        const cs = getComputedStyle(node);
        const op = Number(cs.opacity ?? 1);
        cumulativeOpacity *= Number.isFinite(op) ? op : 1;
        const layer = parseColor(cs.backgroundColor);
        if (layer[3] > 0) {
          bg = blend([layer[0], layer[1], layer[2], layer[3] * cumulativeOpacity], bg);
        }
      }
      const elCs = getComputedStyle(el);
      const rawFg = parseColor(elCs.color);
      const fg = blend([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * cumulativeOpacity], bg);
      const l1 = relLuminance(fg);
      const l2 = relLuminance(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return {
        ratio: Number(ratio.toFixed(2)),
        fg: elCs.color,
        bg: elCs.backgroundColor,
        effectiveFg: fg.slice(0, 3).map(Math.round),
        effectiveBg: bg.slice(0, 3).map(Math.round),
        opacity: Number(cumulativeOpacity.toFixed(3)),
      };
    };
    window.__auditLayout = () => {
      const seen = new Set();
      const dupes = [];
      for (const el of document.querySelectorAll('[id]')) {
        if (seen.has(el.id)) dupes.push(el.id);
        seen.add(el.id);
      }
      return {
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        duplicateIds: dupes,
      };
    };
  });
}

test('v2.6.1 Chrome Visual/Contrast/Overflow Matrix: 320/420/920 × dark/light × zh-CN/en (app.html + approval-card.html)', { timeout: 90_000 }, async t => {
  const browser = await launchTestBrowser();
  t.after(async () => {
    await browser.close();
  });

  const widths = [320, 420, 920];
  const themes = ['dark', 'light'];
  const locales = ['zh-CN', 'en'];

  // Part A: ui/app.html across aux_pane (unbound cold-open + bound running/feed/graph/settings)
  for (const width of widths) {
    for (const theme of themes) {
      for (const locale of locales) {
        const tag = `app ${width}px ${theme} ${locale}`;
        const makeDashBase = () => ({
          surface: 'aux_pane',
          boundConversationId: activePlanFixture.conversationId,
          unboundSession: false,
          settings: {
            locale,
            defaultApprovalMode: 'confirm',
            modelSelectionMode: 'global_fixed',
            defaultCodexModel: 'gpt-5.3-codex',
            defaultCodexEffort: 'high',
            agentAllowedModels: ['gpt-5.3-codex'],
            agentModelEfforts: {},
          },
          effectiveSettings: {
            locale,
            defaultApprovalMode: 'confirm',
            modelSelectionMode: 'global_fixed',
            defaultCodexModel: 'gpt-5.3-codex',
            defaultCodexEffort: 'high',
            agentAllowedModels: ['gpt-5.3-codex'],
            agentModelEfforts: {},
          },
          globalSettings: {
            locale,
            defaultApprovalMode: 'confirm',
            modelSelectionMode: 'global_fixed',
            defaultCodexModel: 'gpt-5.3-codex',
            defaultCodexEffort: 'high',
            agentAllowedModels: ['gpt-5.3-codex'],
            agentModelEfforts: {},
          },
          overrideActive: true,
          overriddenKeys: ['defaultApprovalMode'],
          catalog: modelsCatalog,
          codexStatus: realisticCodexStatus,
          reclaimStats: { dirtyWorktrees: 1, reclaimableWorktrees: 2, reclaimablePlans: 1 },
          recentPlans: recentPlansFixture,
          conversationPlans: recentPlansFixture,
        });

        // 1. aux_pane bound: Quota pill + Overview + Feed (failed text contrast) + Graph (tooltip clamping) + Settings (scope bar overflow + .model-row contrast)
        const auxHost = await openApp({
          htmlPath: appHtmlPath,
          browser,
          viewport: { width, height: 860 },
          theme,
          locale,
          hostCapabilities: { serverTools: {}, message: { text: {} } },
          toolResult: { structuredContent: { conversationId: activePlanFixture.conversationId, planId: activePlanFixture.id } },
          onTool: async () => snapshot({
            ...makeDashBase(),
            activePlan: activePlanFixture,
            workerStates: workerStatesFixture,
          }),
        });
        try {
          const { frame } = auxHost;
          await frame.getByText(activePlanFixture.goal, { exact: true }).waitFor();
          await injectAuditHelpers(frame);

          // Verify realistic 5h + 7d quota pill rendered visibly and removed global console DOM is absent
          assert.equal(await frame.locator('#home-quota-pill').isVisible(), true, `${tag}: realistic 5h+7d #home-quota-pill must be visible`);
          assert.equal(await frame.locator('#global-console').count(), 0, `${tag}: #global-console must not exist`);
          assert.equal(await frame.locator('#global-detail-bar').count(), 0, `${tag}: #global-detail-bar must not exist`);

          // aux_pane Overview overflow & settings button right edge
          const auxLayout = await frame.evaluate(() => window.__auditLayout());
          assert.deepEqual(auxLayout.duplicateIds, [], `${tag} (aux_pane): duplicate DOM IDs`);
          assert.ok(auxLayout.scrollWidth <= auxLayout.clientWidth,
            `${tag} (aux_pane Overview): horizontal overflow scrollWidth=${auxLayout.scrollWidth} > clientWidth=${auxLayout.clientWidth}`);
          const auxSettingsBox = await frame.locator('#btn-open-settings').boundingBox();
          assert.ok(auxSettingsBox && auxSettingsBox.x + auxSettingsBox.width <= width + 0.5,
            `${tag} (aux_pane): #btn-open-settings right edge exceeds ${width}`);

          // Feed: inspect failed worker error text contrast >= 4.5:1
          await frame.locator('[data-subview="feed"]').click();
          await frame.locator('[data-bf="beta-verifier"]').click();
          await frame.locator('#board-stream .banner-error').first().waitFor({ state: 'visible' });
          const workedToggle = frame.locator('#board-stream [data-toggle-worked]').first();
          await workedToggle.waitFor({ state: 'visible' });
          if (await workedToggle.getAttribute('aria-expanded') !== 'true') {
            await workedToggle.click();
            await frame.locator('#board-stream [data-toggle-worked][aria-expanded="true"]').first().waitFor();
          }

          const errTargets = ['#board-stream .banner-error', '#board-stream .step-card.is-fail .step-detail', '#board-stream .step-card.is-fail .step-label'];
          for (const sel of errTargets) {
            if (await frame.locator(sel).count() > 0 && await frame.locator(sel).first().isVisible()) {
              const c = await frame.evaluate(s => window.__auditContrast(s), sel);
              assert.ok(c && c.ratio >= 4.5,
                `${tag}: failed error text ${sel} WCAG contrast ${c?.ratio}:1 < 4.5:1 (${JSON.stringify(c)})`);
            }
          }
          const feedLayout = await frame.evaluate(() => window.__auditLayout());
          assert.ok(feedLayout.scrollWidth <= feedLayout.clientWidth,
            `${tag} (aux_pane Feed): horizontal overflow ${feedLayout.scrollWidth} > ${feedLayout.clientWidth}`);

          // Graph: trigger .hive-tooltip on node hover/focus and assert clamped strictly inside graph bounds
          await frame.locator('[data-subview="graph"]').click();
          const graphNode = frame.locator('[data-hive-node="beta-verifier"]');
          await graphNode.waitFor({ state: 'visible' });
          await graphNode.hover();
          const tooltip = graphNode.locator('.hive-tooltip');
          await tooltip.waitFor({ state: 'visible' });
          const boundsCheck = await frame.evaluate(() => {
            const tip = document.querySelector('[data-hive-node="beta-verifier"] .hive-tooltip');
            const box = tip?.closest('#pane-graph, .hive-stage, .hive-graph-wrap') || document.getElementById('pane-graph');
            if (!tip || !box) return null;
            const tr = tip.getBoundingClientRect();
            const br = box.getBoundingClientRect();
            return {
              tipLeft: tr.left, tipRight: tr.right, tipTop: tr.top, tipBottom: tr.bottom,
              boxLeft: br.left, boxRight: br.right, boxTop: br.top, boxBottom: br.bottom,
              vw: document.documentElement.clientWidth,
            };
          });
          assert.ok(boundsCheck, `${tag}: could not measure .hive-tooltip bounds`);
          assert.ok(boundsCheck.tipLeft >= Math.max(0, boundsCheck.boxLeft - 2),
            `${tag}: .hive-tooltip clipped on left (${JSON.stringify(boundsCheck)})`);
          assert.ok(boundsCheck.tipRight <= Math.min(boundsCheck.vw + 1, boundsCheck.boxRight + 2),
            `${tag}: .hive-tooltip clipped on right (${JSON.stringify(boundsCheck)})`);

          // Settings: zero overflow (including #settings-scope-bar!) + interactive .model-row text contrast >= 4.5:1
          await frame.locator('#btn-open-settings').click();
          await frame.locator('#settings-scope-bar').waitFor({ state: 'visible' });
          const settingsLayout = await frame.evaluate(() => window.__auditLayout());
          assert.deepEqual(settingsLayout.duplicateIds, [], `${tag} (Settings): duplicate DOM IDs`);
          assert.ok(settingsLayout.scrollWidth <= settingsLayout.clientWidth,
            `${tag} (Settings): horizontal overflow scrollWidth=${settingsLayout.scrollWidth} > clientWidth=${settingsLayout.clientWidth}`);

          const modelRowsAudit = await frame.evaluate(() => {
            const rows = [...document.querySelectorAll('.model-row')];
            return rows.map(row => {
              const titleEl = row.querySelector('.model-name, .model-title, .model-slug') || row;
              return {
                slug: row.dataset.modelSlug || '',
                selected: row.classList.contains('active') || row.getAttribute('aria-checked') === 'true',
                contrast: window.__auditContrast(titleEl),
              };
            });
          });
          assert.ok(modelRowsAudit.length >= 2, `${tag}: expected >= 2 .model-row items`);
          for (const rowAudit of modelRowsAudit) {
            assert.ok(rowAudit.contrast && rowAudit.contrast.ratio >= 4.5,
              `${tag}: .model-row (${rowAudit.slug}, selected=${rowAudit.selected}) WCAG contrast ${rowAudit.contrast?.ratio}:1 < 4.5:1 (${JSON.stringify(rowAudit.contrast)})`);
          }
          assert.deepEqual(auxHost.errors, [], `${tag} (aux_pane): page errors`);
        } finally {
          await auxHost.close();
        }
      }
    }
  }

  // Part B: ui/approval-card.html across 320/420/920 × dark/light × zh-CN/en
  const cardPlan = {
    id: 'plan-card-visual',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'Visual Approval Card Verification With A Deliberately Long Title',
    goal: 'Inspect approval card buttons, contrast, hover states, and narrow model select width',
    workers: [{
      name: 'visual-worker',
      role: 'author',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
      workspace: 'branch',
      task: 'Verify responsive approval card rendering',
    }],
  };

  for (const width of widths) {
    for (const theme of themes) {
      for (const locale of locales) {
        const tag = `approval-card ${width}px ${theme} ${locale}`;
        const cardHost = await openApp({
          htmlPath: cardHtmlPath,
          browser,
          viewport: { width, height: 860 },
          theme,
          locale,
          toolResult: { structuredContent: { plan: cardPlan } },
          onTool: async name => {
            if (name === 'app_get_plan_status') return snapshot({ status: 'awaiting_approval', locale });
            return snapshot({
              activePlan: cardPlan,
              settings: { locale },
              catalog: modelsCatalog,
            });
          },
        });
        try {
          const { frame } = cardHost;
          await frame.locator('#btn-approve-launch').waitFor({ state: 'visible' });
          await injectAuditHelpers(frame);

          // Open reject drawer so #btn-reject-submit is visible for both static & hover contrast checks
          await frame.locator('#btn-reject-toggle').click();
          await frame.locator('#btn-reject-submit').waitFor({ state: 'visible' });

          // Zero overflow + zero duplicate IDs
          const layout = await frame.evaluate(() => window.__auditLayout());
          assert.deepEqual(layout.duplicateIds, [], `${tag}: duplicate DOM IDs`);
          assert.ok(layout.scrollWidth <= layout.clientWidth,
            `${tag}: horizontal overflow scrollWidth=${layout.scrollWidth} > clientWidth=${layout.clientWidth}`);

          // 320px approval card model <select> width >= 140px
          if (width === 320) {
            const selectBox = await frame.locator('select[data-field="model"]').first().boundingBox();
            assert.ok(selectBox && selectBox.width >= 140,
              `${tag}: 320px model <select> width ${selectBox?.width?.toFixed(1)}px < 140px`);
          }

          // WCAG >= 4.5:1 on #btn-approve-launch (static & hover) and #btn-reject-submit (static & hover, both empty-reject and revision-feedback modes)
          for (const btnSel of ['#btn-approve-launch', '#btn-reject-submit']) {
            await frame.locator('.card-title, body').first().hover({ position: { x: 2, y: 2 } });
            const staticContrast = await frame.evaluate(s => window.__auditContrast(s), btnSel);
            assert.ok(staticContrast && staticContrast.ratio >= 4.5,
              `${tag}: ${btnSel} static WCAG contrast ${staticContrast?.ratio}:1 < 4.5:1 (${JSON.stringify(staticContrast)})`);

            await frame.locator(btnSel).hover();
            const hoverContrast = await frame.evaluate(s => window.__auditContrast(s), btnSel);
            assert.ok(hoverContrast && hoverContrast.ratio >= 4.5,
              `${tag}: ${btnSel} :hover WCAG contrast ${hoverContrast?.ratio}:1 < 4.5:1 (${JSON.stringify(hoverContrast)})`);
          }
          await frame.locator('#reject-feedback-input').fill('Adjust worker model');
          await frame.locator('.card-title, body').first().hover({ position: { x: 2, y: 2 } });
          const revStatic = await frame.evaluate(() => window.__auditContrast('#btn-reject-submit'));
          assert.ok(revStatic && revStatic.ratio >= 4.5,
            `${tag}: #btn-reject-submit (revision) static WCAG contrast ${revStatic?.ratio}:1 < 4.5:1 (${JSON.stringify(revStatic)})`);
          await frame.locator('#btn-reject-submit').hover();
          const revHover = await frame.evaluate(() => window.__auditContrast('#btn-reject-submit'));
          assert.ok(revHover && revHover.ratio >= 4.5,
            `${tag}: #btn-reject-submit (revision) :hover WCAG contrast ${revHover?.ratio}:1 < 4.5:1 (${JSON.stringify(revHover)})`);

          assert.deepEqual(cardHost.errors, [], `${tag}: page errors`);
        } finally {
          await cardHost.close();
        }
      }
    }
  }
});

const nestedPath = 'src/very/deep/nested/modules/with_super_long_identifier_name_that_used_to_overflow_320px_panels/handler.mjs';
const longName = 'release-verifier-' + 'nested-module-'.repeat(5) + 'handler';
const longCommand = 'node ' + nestedPath + ' --module=' + 'module_'.repeat(64);
const longOutput = 'RESULT_' + '123456789abcdef0'.repeat(48);
const columns = ['Module', 'Handler', 'Dependencies', 'Command', 'Output', 'Artifact'];
const longMarkdown = [
  '| ' + columns.join(' | ') + ' |',
  '| ' + columns.map(() => '---').join(' | ') + ' |',
  '| ' + columns.map(name => name + '_'.repeat(32)).join(' | ') + ' |',
  '', '```js', 'const identifier = "' + longOutput + '";', '```',
].join('\n');

function pressureDashboard() {
  const names = [longName, 'dependency-auditor', 'build-verifier', 'ui-reviewer', 'test-author', 'integrator'];
  const workers = names.map(name => ({
    ...activePlanFixture.workers[0], name, task: 'Inspect ' + nestedPath, ownedPaths: [nestedPath],
  }));
  const activePlan = { ...activePlanFixture, workers };
  const cmd = {
    type: 'item.completed', itemType: 'command_execution', itemId: 'cmd-1',
    ts: '2026-12-07T04:42:00.000Z', status: 'completed', exitCode: 0,
    command: longCommand, output: longOutput, text: 'Command done: ' + longCommand + ' (exit 0)',
  };
  const workerStates = workers.map(({ name }, i) => ({
    workerName: name, status: 'completed', changedFiles: i === 0 ? [nestedPath] : [],
    recentEvents: i === 0 ? [cmd] : [],
    turns: [{ turnIndex: 1, status: 'completed', ts: cmd.ts, response: i === 0 ? longMarkdown : 'Done.' }],
  }));
  const summary = { ...recentPlansFixture[0], workerCount: workers.length, completedCount: workers.length,
    runningCount: 0, failedCount: 0, workersSummary: workerStates.map(w => ({ name: w.workerName, status: w.status })) };
  return {
    surface: 'aux_pane', boundConversationId: activePlan.conversationId, activePlan,
    conversationPlans: [summary], recentPlans: [summary], workerStates, catalog: modelsCatalog,
    settings: { locale: 'en' }, effectiveSettings: { locale: 'en' },
  };
}

async function assertContainerWidths(frame, selectors, label) {
  for (const selector of ['html', ...selectors]) {
    const matches = frame.locator(selector);
    await matches.first().waitFor({ state: 'visible' });
    const sizes = await matches.evaluateAll(elements => elements.map(el => ({
      client: el.clientWidth, scroll: el.scrollWidth,
    })));
    for (const { client, scroll } of sizes) {
      assert.ok(client > 0 && scroll - client <= 1, label + ' ' + selector + ': ' + scroll + '/' + client);
    }
  }
}

async function expandToggle(button) {
  if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
  assert.equal(await button.getAttribute('aria-expanded'), 'true');
}

async function checkPressureFeed(frame, label) {
  await frame.locator('[data-subview="feed"]').click();
  const turn = frame.locator('.native-turn').filter({ has: frame.locator('.md-table-wrap') });
  await expandToggle(turn.locator('[data-toggle-worked]'));
  await expandToggle(turn.locator('.step-card-cmd [data-toggle-step]'));
  await turn.locator('.step-card-cmd.is-open .step-cmd-output').waitFor({ state: 'visible' });
  assert.equal(await turn.locator('.step-cmd-full').textContent(), longCommand);
  assert.equal(await turn.locator('.step-cmd-output').textContent(), longOutput);
  assert.equal(await turn.locator('.md-table-wrap th').count(), 6);
  await assertContainerWidths(frame, ['#board-stream', '.step-card-cmd.is-open'], label);

  for (const selector of ['.md-table-wrap', '.md-body pre']) {
    const box = await turn.locator(selector).evaluate(el => {
      const self = el.getBoundingClientRect(), parent = el.parentElement.getBoundingClientRect();
      return {
        left: self.left - parent.left, right: parent.right - self.right,
        overflow: getComputedStyle(el).overflowX, client: el.clientWidth, scroll: el.scrollWidth,
      };
    });
    assert.ok(box.left >= -1 && box.right >= -1, label + ' ' + selector + ' ' + JSON.stringify(box));
    assert.equal(box.overflow, 'auto', label + ' ' + selector);
    assert.ok(box.client > 0 && box.scroll >= box.client, label + ' ' + selector);
    if (selector === '.md-body pre') assert.ok(box.scroll > box.client, label + ' single-line code should scroll');
  }

}

async function checkRawFeed(frame, width, label) {
  // Aggregate mode keeps the long author name next to the raw command.
  await frame.locator('[data-subview="feed"]').click();
  await frame.locator('#btn-mode-raw').click();
  const row = frame.locator('.raw-log-row').filter({ hasText: longName }).filter({ hasText: 'node' }).first();
  await expandToggle(row);
  await assertContainerWidths(frame, ['#board-stream', '.raw-log-row.is-expanded'], label);
  const raw = await row.locator('.raw-log-text').evaluate(el => ({
    width: el.clientWidth, right: el.getBoundingClientRect().right,
    rowRight: el.closest('.raw-log-row').getBoundingClientRect().right, viewport: document.documentElement.clientWidth,
  }));
  assert.ok(raw.right <= Math.min(raw.rowRight, raw.viewport) + 1, label + ' raw log ' + JSON.stringify(raw));
  if (width === 320) assert.ok(raw.width > 60, label + ' raw text width=' + raw.width);
}

async function checkGraph(frame, label) {
  await frame.locator('[data-subview="graph"]').click();
  await frame.locator('[data-hive-node]').nth(5).waitFor({ state: 'visible' });
  await frame.evaluate(() => document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  const { viewport, nodes } = await frame.evaluate(() => {
    const svg = document.querySelector('#hive-edges-svg');
    const nodes = [...svg.parentElement.querySelectorAll('.hive-node')].map(node => {
      const parts = [...node.querySelectorAll('.hive-halo, .hive-node-pill, .hive-node-pill span')];
      const boxes = parts.map(part => part.getBoundingClientRect());
      return {
        name: node.dataset.hiveNode || 'hub', left: Math.min(...boxes.map(b => b.left)),
        top: Math.min(...boxes.map(b => b.top)), right: Math.max(...boxes.map(b => b.right)),
        bottom: Math.max(...boxes.map(b => b.bottom)), pillWidth: node.querySelector('.hive-node-pill').clientWidth,
      };
    });
    return { viewport: svg.getBoundingClientRect().toJSON(), nodes };
  });
  assert.equal(nodes.length, 7, label + ' six workers and their coordinator');
  for (const [i, a] of nodes.entries()) {
    assert.ok(a.pillWidth > 0 && a.left >= viewport.left && a.right <= viewport.right &&
      a.top >= viewport.top && a.bottom <= viewport.bottom,
    label + ' clipped ' + JSON.stringify({ a, viewport }));
    for (const b of nodes.slice(i + 1)) {
      assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
        label + ' overlapping nodes ' + JSON.stringify([a, b]));
    }
  }
  await assertContainerWidths(frame, [], label);
}

test('Chromium narrow panes with long worker output and six graph nodes', { timeout: 180_000 }, async t => {
  const browser = await launchTestBrowser();
  t.after(() => browser.close());
  const dash = pressureDashboard();
  for (const width of [300, 320, 360, 420]) {
    for (const theme of ['dark', 'light']) {
      const label = width + 'px ' + theme;
      await t.test(label, async matrix => {
        const options = { browser, viewport: { width, height: 860 }, theme, locale: 'en' };
        const host = await openApp({ ...options, htmlPath: appHtmlPath,
          toolResult: snapshot({ planId: dash.activePlan.id, conversationId: dash.boundConversationId }),
          onTool: async () => snapshot(dash),
        });
        try {
          const { frame } = host;
          await frame.locator('#overview-goal-text').getByText(dash.activePlan.goal).waitFor();
          await injectAuditHelpers(frame);
          await matrix.test('Overview', async () => {
            await expandToggle(frame.locator('#btn-toggle-tasks'));
            await assertContainerWidths(frame, ['.progress-card'], label);
          });
          await matrix.test('Feed', () => checkPressureFeed(frame, label));
          await matrix.test('Raw log', () => checkRawFeed(frame, width, label));
          await matrix.test('Members', async () => {
            await frame.locator('[data-subview="workers"]').click();
            await expandToggle(frame.locator('[data-toggle-member="' + longName + '"]'));
            await frame.locator('.member-card [data-open-file]').first().waitFor({ state: 'visible' });
            await assertContainerWidths(frame, ['.member-card'], label);
          });
          await matrix.test('Graph', () => checkGraph(frame, label));
          assert.deepEqual(host.errors, []);
        } finally {
          await host.close();
        }

        await matrix.test('Approval', async () => {
          const plan = { ...dash.activePlan, approvalMode: 'confirm', status: 'awaiting_approval' };
          const card = await openApp({ ...options, htmlPath: cardHtmlPath, toolResult: snapshot({ plan }),
            onTool: async name => name === 'app_get_plan_status' ? snapshot({ status: plan.status, locale: 'en' })
              : snapshot({ ...dash, surface: 'approval_card', activePlan: plan }),
          });
          try {
            await expandToggle(card.frame.locator('[data-action="toggle-task"]').first());
            await card.frame.locator('#btn-reject-toggle').click();
            await card.frame.locator('#btn-reject-submit').waitFor({ state: 'visible' });
            await assertContainerWidths(card.frame, ['.inline-dialog'], label);
            assert.deepEqual(card.errors, []);
          } finally {
            await card.close();
          }
        });
      });
    }
  }
});
