import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { launchTestBrowser, openApp, openSidecarApp } from './helpers/browser-host.mjs';
import { isolateGitEnvironment } from './helpers/git-environment.mjs';

isolateGitEnvironment();

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const root = path.resolve(process.env.SWARM_E2E_ROOT || repoRoot);
const uiDir = path.resolve(process.env.SWARM_E2E_UI_DIR || 'ui');
const appHtmlPath = path.join(uiDir, 'app.html');
const cardHtmlPath = path.join(uiDir, 'approval-card.html');

const loadSrc = (name) => import(pathToFileURL(path.join(root, 'src', name + '.mjs')).href);
const loadUiSrc = (name) => import(pathToFileURL(path.join(root, 'ui-src', name + '.js')).href);
const snapshot = (structuredContent) => ({ structuredContent });

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(here, prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  return dir;
}

const modelsCatalog = {
  allModels: [
    { slug: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', supportedEfforts: ['low', 'medium', 'high'] },
    { slug: 'gpt-5.3-codex-spark', displayName: 'GPT-5.3 Codex Spark', supportedEfforts: ['low', 'medium', 'high'] },
  ],
  groups: [
    {
      title: 'Codex Models',
      hidden: false,
      models: [
        { slug: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', supportedEfforts: ['low', 'medium', 'high'] },
        { slug: 'gpt-5.3-codex-spark', displayName: 'GPT-5.3 Codex Spark', supportedEfforts: ['low', 'medium', 'high'] },
      ],
    },
  ],
};

const realisticQuotaStatus = {
  source: 'live',
  refreshing: false,
  liveError: null,
  account: { loggedIn: true, email: 'qa@codex.local', planType: 'pro' },
  quota: {
    windows: [
      { kind: '5h', windowMinutes: 300, usedPercent: 20, remainingPercent: 80, resetsAt: '2026-12-07T09:00:00.000Z' },
      { kind: '7d', windowMinutes: 10080, usedPercent: 35, remainingPercent: 65, resetsAt: '2026-12-12T04:00:00.000Z' },
    ],
    extraLimits: [],
  },
  device: { modelsCacheExists: true, diskFreeBytes: 64 * 1024 ** 3 },
  alerts: [],
};

// ============================================================================
// 1. BACKEND TIMELINE CAPTURE, ARCHIVING & REMOTE WAITFORPLAN SHORT-POLLING
// ============================================================================
test('v2.6.1 Timeline Backend: full SDK capture, in-place itemId upsert, >60 archived turn events, 40k cap & remote waitForPlan short-poll', { timeout: 25_000 }, async (t) => {
  const { CodexSwarmStore } = await loadSrc('store');
  const { CodexSwarmRunner } = await loadSrc('codex-runner');

  const temp = makeTempDir(t, '.v261-timeline-be-');
  const workspaceDir = path.join(temp, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const store = new CodexSwarmStore(path.join(temp, 'data'));

  const longReasoning =
    'REASONING_HEAD_MARKER: Carefully inspecting all worker event streams, verifying shell unwrapping, byte budgeting, and chronological archiving across turns. ' +
    'Repeating analytical reasoning context to guarantee length exceeds 220 characters cleanly. '.repeat(3) +
    'REASONING_TAIL_MARKER_991';
  assert.ok(longReasoning.length > 260);

  const midCommentary =
    'MID_COMMENTARY_HEAD: First verification pass finished cleanly and found two important files to inspect before running the final suite. ' +
    'Additional intermediate progress update context ensuring this commentary note exceeds 220 characters without getting truncated or dropped. '.repeat(2) +
    'MID_COMMENTARY_TAIL_901';
  assert.ok(midCommentary.length > 260);

  const oversizedOutput =
    'CMD2_OUTPUT_HEAD_MARKER\n' +
    'Streaming diagnostic line from oversized command output buffer.\n'.repeat(165) +
    'CMD2_OUTPUT_TAIL_LINE_777\n';
  assert.ok(oversizedOutput.length > 9_500);

  const hugeFinalReport =
    '# Final Timeline Verification Report\n\n' +
    'Detailed section summarizing backend timeline capture, in-place itemId upsert, and event archiving.\n'.repeat(240) +
    '\nFINAL_REPORT_END_MARKER_24K';
  assert.ok(hugeFinalReport.length > 22_000);

  const wrappedCmd1 =
    '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "npm.cmd test -- --reporter=verbose"';

  const scriptedEvents = [
    { type: 'thread.started', thread_id: '00000000-2611-4000-8000-000000000001' },
    { type: 'turn.started' },
    // Long reasoning with updated -> completed upsert
    { type: 'item.updated', item: { id: 'rsn-1', type: 'reasoning', text: 'REASONING_HEAD_MARKER: drafting...' } },
    { type: 'item.completed', item: { id: 'rsn-1', type: 'reasoning', text: longReasoning } },
    // First command_execution: started -> updated (streaming tail) -> completed (multi-line output + exit 0)
    {
      type: 'item.started',
      item: { id: 'cmd-1', type: 'command_execution', command: wrappedCmd1, status: 'in_progress', aggregated_output: '' },
    },
    {
      type: 'item.updated',
      item: {
        id: 'cmd-1',
        type: 'command_execution',
        command: wrappedCmd1,
        status: 'in_progress',
        aggregated_output: 'Step 1 running...\nLIVE_STREAM_TAIL_42\n',
      },
    },
    {
      type: 'item.completed',
      item: {
        id: 'cmd-1',
        type: 'command_execution',
        command: wrappedCmd1,
        status: 'completed',
        exit_code: 0,
        aggregated_output: 'Running suite...\nPASS tests/a.test.mjs\nFINAL_CMD1_TAIL_OK\n',
      },
    },
    // Intermediate agent_message (>220 chars)
    {
      type: 'item.completed',
      item: { id: 'msg-mid-1', type: 'agent_message', text: midCommentary },
    },
    // File change with changes[]
    {
      type: 'item.completed',
      item: {
        id: 'fc-1',
        type: 'file_change',
        status: 'completed',
        changes: [
          { path: 'src/codex-runner.mjs', kind: 'update' },
          { path: 'ui-src/feed-utils.js', kind: 'update' },
        ],
      },
    },
    // MCP tool call: started -> completed upsert
    {
      type: 'item.started',
      item: { id: 'mcp-1', type: 'mcp_tool_call', server: 'codex_swarm', tool: 'codex_list_models', status: 'in_progress' },
    },
    {
      type: 'item.completed',
      item: { id: 'mcp-1', type: 'mcp_tool_call', server: 'codex_swarm', tool: 'codex_list_models', status: 'completed' },
    },
    // Todo list with items[]
    {
      type: 'item.updated',
      item: {
        id: 'todo-1',
        type: 'todo_list',
        items: [
          { text: 'Capture full timeline', completed: true },
          { text: 'Verify UI auto-scroll', completed: false },
        ],
      },
    },
    {
      type: 'item.completed',
      item: {
        id: 'todo-1',
        type: 'todo_list',
        items: [
          { text: 'Capture full timeline', completed: true },
          { text: 'Verify UI auto-scroll', completed: true },
        ],
      },
    },
    // Second command_execution with >8k aggregated_output to verify truncation + outputBytes + outputTail
    {
      type: 'item.started',
      item: { id: 'cmd-2', type: 'command_execution', command: 'node scripts/check.mjs', status: 'in_progress', aggregated_output: '' },
    },
    {
      type: 'item.completed',
      item: {
        id: 'cmd-2',
        type: 'command_execution',
        command: 'node scripts/check.mjs',
        status: 'completed',
        exit_code: 0,
        aggregated_output: oversizedOutput,
      },
    },
  ];

  // Push 58 additional distinct command items (each emitting started + completed!) so total distinct events > 65
  for (let i = 1; i <= 58; i++) {
    const id = `cmd-bulk-${String(i).padStart(2, '0')}`;
    const cmd = `echo step-${i}`;
    scriptedEvents.push(
      { type: 'item.started', item: { id, type: 'command_execution', command: cmd, status: 'in_progress', aggregated_output: '' } },
      { type: 'item.completed', item: { id, type: 'command_execution', command: cmd, status: 'completed', exit_code: 0, aggregated_output: `out-${i}\n` } },
    );
  }

  // Final >20,000-char agent_message & turn.completed
  scriptedEvents.push(
    { type: 'item.completed', item: { id: 'msg-final-1', type: 'agent_message', text: hugeFinalReport } },
    { type: 'turn.completed', usage: { input_tokens: 310, output_tokens: 920, cached_input_tokens: 50 } },
  );

  const runner = new CodexSwarmRunner({
    store,
    createCodexClient: () => ({
      startThread: () => ({
        id: '00000000-2611-4000-8000-000000000001',
        async runStreamed() {
          return {
            events: (async function* () {
              for (const ev of scriptedEvents) {
                yield ev;
              }
            })(),
          };
        },
      }),
    }),
  });
  t.after(() => runner.shutdownAll?.());

  const plan = store.createPlan({
    conversationId: 'conv-timeline-be',
    swarmTitle: 'Timeline Capture Suite',
    goal: 'Verify full-fidelity timeline capture and archiving',
    cwd: workspaceDir,
    approvalMode: 'auto',
    workers: [
      {
        name: 'worker-be',
        role: 'author',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'high',
        workspace: 'inherit',
        sandbox: 'read-only',
        task: 'Emit full SDK event stream',
      },
    ],
  });

  runner.startPlan(plan.id);
  const settled = await runner.waitForPlan(plan.id, { timeoutSec: 10 });
  assert.equal(settled.settled, true, 'runner should settle cleanly');

  const ws = store.getWorkerState(plan.id, 'worker-be');
  assert.equal(ws.status, 'completed');
  assert.equal(ws.turns.length, 1);

  // 1a. MAX_TURN_TEXT_CHARS preserves >20,000-char report
  assert.ok(
    ws.turns[0].response.length > 20_000,
    `turns[0].response must preserve >20k chars, got ${ws.turns[0].response.length}`,
  );
  assert.ok(
    ws.turns[0].response.includes('FINAL_REPORT_END_MARKER_24K'),
    'turns[0].response must retain end marker of >20k report without truncating at 12k',
  );

  // 1b. turns[0].events preserves >60 events chronologically without losing early steps
  const turnEvents = ws.turns[0].events;
  assert.ok(
    Array.isArray(turnEvents) && turnEvents.length > 60,
    `turns[0].events must preserve >60 chronological events, got ${turnEvents?.length}`,
  );

  // 1c. itemId upserts in-place (NOT duplicate slots for started + updated + completed)
  for (const uniqueId of ['rsn-1', 'cmd-1', 'msg-mid-1', 'fc-1', 'mcp-1', 'todo-1', 'cmd-2', 'cmd-bulk-01', 'cmd-bulk-58', 'msg-final-1']) {
    const matches = turnEvents.filter((e) => e.itemId === uniqueId);
    assert.equal(matches.length, 1, `itemId=${uniqueId} must upsert in-place into exactly 1 slot, got ${matches.length}`);
  }

  // Exact chronological order preserved (early events never dropped at 50!)
  const idxOf = (id) => turnEvents.findIndex((e) => e.itemId === id);
  const orderedIds = ['rsn-1', 'cmd-1', 'msg-mid-1', 'fc-1', 'mcp-1', 'todo-1', 'cmd-2', 'cmd-bulk-01', 'cmd-bulk-58', 'msg-final-1'];
  for (let i = 1; i < orderedIds.length; i++) {
    assert.ok(
      idxOf(orderedIds[i - 1]) >= 0 && idxOf(orderedIds[i - 1]) < idxOf(orderedIds[i]),
      `chronological order broken between ${orderedIds[i - 1]} (${idxOf(orderedIds[i - 1])}) and ${orderedIds[i]} (${idxOf(orderedIds[i])})`,
    );
  }

  // 1d. Rich structured fields verified per event type
  const evRsn = turnEvents[idxOf('rsn-1')];
  assert.ok(evRsn.fullText && evRsn.fullText.includes('REASONING_TAIL_MARKER_991'), 'reasoning fullText must preserve >220 chars');

  const evCmd1 = turnEvents[idxOf('cmd-1')];
  assert.equal(evCmd1.command, 'npm.cmd test -- --reporter=verbose', 'command_execution must store unwrapped full command');
  assert.ok(!/powershell\.exe/i.test(evCmd1.command));
  assert.ok(evCmd1.output && evCmd1.output.includes('PASS tests/a.test.mjs'), 'cmd-1 must persist aggregated_output');
  assert.equal(evCmd1.outputTail, 'FINAL_CMD1_TAIL_OK', 'cmd-1 outputTail must capture last trimmed line');
  assert.ok(evCmd1.outputBytes > 0, 'cmd-1 outputBytes must be > 0');
  assert.equal(Boolean(evCmd1.outputTruncated), false, 'short cmd-1 output must not be marked truncated');
  assert.equal(evCmd1.exitCode, 0);

  const evCmd2 = turnEvents[idxOf('cmd-2')];
  assert.equal(evCmd2.outputTruncated, true, 'oversized cmd-2 output must set outputTruncated=true');
  assert.ok(evCmd2.outputBytes >= Buffer.byteLength(oversizedOutput, 'utf8'), 'cmd-2 outputBytes must match raw byte length');
  assert.ok(evCmd2.output.includes('CMD2_OUTPUT_HEAD_MARKER'), 'truncated output must keep head');
  assert.ok(evCmd2.output.includes('CMD2_OUTPUT_TAIL_LINE_777'), 'truncated output must keep tail');
  assert.equal(evCmd2.outputTail, 'CMD2_OUTPUT_TAIL_LINE_777');
  assert.equal(evCmd2.exitCode, 0);

  const evMid = turnEvents[idxOf('msg-mid-1')];
  assert.ok(evMid.fullText && evMid.fullText.includes('MID_COMMENTARY_TAIL_901'), 'intermediate agent_message fullText preserved');

  const evFc = turnEvents[idxOf('fc-1')];
  assert.ok(Array.isArray(evFc.changes) && evFc.changes.length === 2, 'file_change must persist changes[]');
  assert.equal(evFc.changes[0].path, 'src/codex-runner.mjs');
  assert.equal(evFc.changes[0].kind, 'update');

  const evMcp = turnEvents[idxOf('mcp-1')];
  assert.equal(evMcp.server, 'codex_swarm');
  assert.equal(evMcp.tool, 'codex_list_models');

  const evTodo = turnEvents[idxOf('todo-1')];
  assert.ok(Array.isArray(evTodo.items) && evTodo.items.length === 2, 'todo_list must persist items[]');
  assert.deepEqual(evTodo.items[1], { text: 'Verify UI auto-scroll', completed: true });

  // 1e. waitForPlan short-polls a remote live-lease worker until it settles cleanly
  const remotePlan = store.createPlan({
    conversationId: 'conv-remote-poll',
    swarmTitle: 'Remote Live Lease Poll',
    goal: 'Short-poll remote Sidecar worker until settled',
    cwd: workspaceDir,
    approvalMode: 'auto',
    workers: [
      {
        name: 'remote-w',
        role: 'author',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'high',
        workspace: 'inherit',
        sandbox: 'read-only',
        task: 'Run in remote process',
      },
    ],
  });
  store.markPlanLaunched(remotePlan.id);
  store.upsertWorkerState(remotePlan.id, 'remote-w', {
    status: 'running',
    ownerInstanceId: 'remote-sidecar-instance-999',
    ownerPid: process.pid, // alive PID!
    heartbeatAt: new Date().toISOString(),
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    currentActivity: 'Running in Sidecar process...',
  });

  let waitFinished = false;
  const startWaitMs = Date.now();
  const remoteWaitPromise = runner.waitForPlan(remotePlan.id, { timeoutSec: 5 }).then((res) => {
    waitFinished = true;
    return res;
  });

  await new Promise((r) => setTimeout(r, 350));
  assert.equal(waitFinished, false, 'waitForPlan must NOT return premature settled while remote live-lease worker is running');

  // Simulate remote process completing the worker cleanly on disk
  store.upsertWorkerState(remotePlan.id, 'remote-w', {
    status: 'completed',
    ownerInstanceId: null,
    ownerPid: null,
    heartbeatAt: null,
    finishedAt: new Date().toISOString(),
    lastMessage: 'Remote Sidecar worker completed',
    currentActivity: 'Completed',
  });

  const remoteRes = await remoteWaitPromise;
  const elapsedMs = Date.now() - startWaitMs;
  assert.equal(remoteRes.settled, true, 'waitForPlan must detect remote worker settling via short-poll');
  assert.ok(elapsedMs < 3000, `waitForPlan should settle promptly after remote completion, took ${elapsedMs}ms`);
  assert.equal(remoteRes.workers.find((w) => w.workerName === 'remote-w')?.status, 'completed');
});

// ============================================================================
// 2. MARKDOWN RENDERER, VIEWMODEL CHRONOLOGY/DEDUP & i18n PARITY
// ============================================================================
test('v2.6.1 Timeline Unit: renderCleanMarkdown GFM+XSS safety, buildWorkerTurnsViewModel chronology/dedup & i18n parity', async () => {
  const { renderCleanMarkdown, buildWorkerTurnsViewModel } = await loadUiSrc('feed-utils');
  const { DICTIONARIES, formatByteSize } = await loadUiSrc('i18n');

  // 2a. GFM Table, Blockquote, Horizontal Rule, Safe Links & XSS Neutralization
  const md = [
    '## Summary',
    '',
    '| Feature | Status | Score |',
    '| :--- | :---: | ---: |',
    '| **Timeline** | `ok` | 100% |',
    '| [Docs](https://example.com/docs) | Done | 99% |',
    '',
    '> First **quoted** line',
    '> Second line with `code`',
    '',
    '---',
    '',
    'Links: [HTTP](http://example.com/a) [Mail](mailto:dev@example.com) [File](file:///C:/repo/x.txt)',
    '',
    'XSS attempts: [BadJS](javascript:alert(1)) [BadUpper](JAVASCRIPT:alert(2)) [BadData](data:text/html,<script>alert(1)</script>) <script>alert("owned")</script> <img src=x onerror=alert(1)>',
  ].join('\n');

  const html = renderCleanMarkdown(md);
  assert.match(html, /<div class="md-table-wrap">\s*<table class="md-table">/i, 'GFM table must wrap in .md-table-wrap > table.md-table');
  assert.match(html, /<thead>[\s\S]*<th[^>]*>Feature<\/th>/i);
  assert.match(html, /text-align:\s*center/i, 'center-aligned column must preserve text-align:center');
  assert.match(html, /text-align:\s*right/i, 'right-aligned column must preserve text-align:right');
  assert.match(html, /<strong>Timeline<\/strong>/i);
  assert.match(html, /<code>ok<\/code>/i);
  assert.match(html, /<blockquote[^>]*>[\s\S]*First <strong>quoted<\/strong> line[\s\S]*<\/blockquote>/i, 'blockquote must render cleanly');
  assert.match(html, /<hr[^>]*>/i, 'horizontal rule must render <hr>');
  assert.match(
    html,
    /<a[^>]+href="https:\/\/example\.com\/docs"[^>]*rel="noopener noreferrer"[^>]*>Docs<\/a>/i,
    'safe https:// link must render with rel="noopener noreferrer"',
  );
  assert.match(html, /<a[^>]+href="http:\/\/example\.com\/a"/i, 'http:// link allowed');
  assert.match(html, /<a[^>]+href="mailto:dev@example\.com"/i, 'mailto: link allowed');
  assert.match(html, /<a[^>]+href="file:\/\/\/C:\/repo\/x\.txt"/i, 'file:/// link allowed');

  // Strict XSS neutralization checks
  assert.doesNotMatch(html, /<script\b/i, 'raw <script> tags must NEVER appear unescaped');
  assert.doesNotMatch(html, /href\s*=\s*["']\s*javascript:/i, 'javascript: links must be neutralized');
  assert.doesNotMatch(html, /href\s*=\s*["']\s*data:/i, 'data: links must be neutralized');
  assert.doesNotMatch(html, /<img\b[^>]*onerror\s*=/i, 'raw <img onerror> must be neutralized');
  assert.ok(html.includes('&lt;script&gt;'), 'script tag must be HTML-escaped as visible text');

  // 2b. buildWorkerTurnsViewModel: exact chronological timeline, intermediate commentary preserved, trailing duplicate final reply deduplicated ONCE
  const finalReply = '## Final Answer\n\nAll timeline checks passed with **zero** drops.';
  const plan = {
    id: 'p-vm',
    workers: [{ name: 'dev', role: 'author', model: 'gpt-5.3-codex', task: 'Check timeline' }],
  };
  const workerState = {
    workerName: 'dev',
    status: 'completed',
    threadId: 'thr-vm-1',
    lastMessage: finalReply,
    turns: [
      {
        turnIndex: 1,
        ts: '2026-12-07T04:00:00.000Z',
        completedAt: '2026-12-07T04:00:25.000Z',
        durationMs: 25_000,
        status: 'completed',
        response: finalReply,
        events: [
          { ts: '2026-12-07T04:00:01.000Z', type: 'turn.started', text: 'Turn started' },
          {
            ts: '2026-12-07T04:00:02.000Z',
            type: 'item.completed',
            itemType: 'reasoning',
            itemId: 'rsn-vm',
            text: 'Reasoning: Inspecting code paths',
            fullText: 'Full multi-sentence reasoning text inspecting all code paths thoroughly.',
          },
          {
            ts: '2026-12-07T04:00:04.000Z',
            type: 'item.completed',
            itemType: 'command_execution',
            itemId: 'cmd-vm-1',
            text: 'Command done: npm test (exit 0)',
            command: 'npm test',
            output: 'PASS unit tests\n',
            outputTail: 'PASS unit tests',
            outputBytes: 16,
            outputTruncated: false,
            exitCode: 0,
            status: 'completed',
          },
          {
            ts: '2026-12-07T04:00:08.000Z',
            type: 'agent_message',
            itemType: 'agent_message',
            itemId: 'msg-vm-mid',
            text: 'Response (48 chars): Intermediate update between commands.',
            fullText: 'Intermediate **update** between commands.',
          },
          {
            ts: '2026-12-07T04:00:12.000Z',
            type: 'item.completed',
            itemType: 'file_change',
            itemId: 'fc-vm-1',
            text: 'File change (completed): src/codex-runner.mjs',
            changes: [{ path: 'src/codex-runner.mjs', kind: 'update' }],
          },
          {
            ts: '2026-12-07T04:00:14.000Z',
            type: 'item.completed',
            itemType: 'mcp_tool_call',
            itemId: 'mcp-vm-1',
            text: 'MCP codex_swarm.codex_list_models: completed',
            server: 'codex_swarm',
            tool: 'codex_list_models',
            status: 'completed',
          },
          {
            ts: '2026-12-07T04:00:16.000Z',
            type: 'item.completed',
            itemType: 'todo_list',
            itemId: 'todo-vm-1',
            text: 'Checklist updated (1/2)',
            items: [
              { text: 'Build parser', completed: true },
              { text: 'Run E2E', completed: false },
            ],
          },
          {
            ts: '2026-12-07T04:00:20.000Z',
            type: 'item.completed',
            itemType: 'command_execution',
            itemId: 'cmd-vm-2',
            text: 'Command done: node --check src/codex-runner.mjs (exit 0)',
            command: 'node --check src/codex-runner.mjs',
            output: '',
            outputBytes: 0,
            exitCode: 0,
            status: 'completed',
          },
          {
            ts: '2026-12-07T04:00:24.000Z',
            type: 'agent_message',
            itemType: 'agent_message',
            itemId: 'msg-vm-final',
            text: 'Response (60 chars): ## Final Answer All timeline checks passed...',
            fullText: finalReply,
          },
          { ts: '2026-12-07T04:00:25.000Z', type: 'turn.completed', text: 'Turn completed' },
        ],
      },
    ],
    // Truncated recentEvents proves turns[0].events takes precedence!
    recentEvents: [{ ts: '2026-12-07T04:00:25.000Z', type: 'turn.completed', text: 'Turn completed' }],
  };

  const turns = buildWorkerTurnsViewModel(plan, plan.workers[0], workerState, 'en');
  assert.equal(turns.length, 1);
  const steps = turns[0].steps;
  const kinds = steps.map((s) => s.kind);
  assert.deepEqual(
    kinds,
    ['reasoning', 'cmd', 'commentary', 'file', 'mcp', 'plan', 'cmd'],
    `Expected exact chronological step order without trailing duplicate final commentary, got: ${JSON.stringify(kinds)}`,
  );

  // Intermediate commentary kept & rendered to HTML; trailing duplicate final reply dropped once
  const commentaries = steps.filter((s) => s.kind === 'commentary');
  assert.equal(commentaries.length, 1, 'intermediate commentary must stay; trailing duplicate final reply must be deduplicated once');
  assert.ok(commentaries[0].fullText.includes('Intermediate **update** between commands.'));
  assert.match(commentaries[0].html, /<strong>update<\/strong>/);
  assert.match(turns[0].markdownHtml, /Final Answer[\s\S]*<strong>zero<\/strong>/);

  // Every step carries a deterministic non-empty stepKey
  for (const s of steps) {
    assert.ok(typeof s.stepKey === 'string' && s.stepKey.length > 0, `step missing stepKey: ${JSON.stringify(s)}`);
  }

  // 2c. 100% zh-CN / en i18n key & placeholder parity + formatByteSize
  const zhKeys = Object.keys(DICTIONARIES['zh-CN']).sort();
  const enKeys = Object.keys(DICTIONARIES.en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh-CN and en dictionaries must have 100% identical keys');
  const getVars = (str) => [...new Set(String(str).match(/\{[a-zA-Z0-9_]+\}/g) || [])].sort();
  for (const key of zhKeys) {
    assert.deepEqual(
      getVars(DICTIONARIES['zh-CN'][key]),
      getVars(DICTIONARIES.en[key]),
      `i18n placeholder mismatch for key "${key}"`,
    );
  }
  assert.equal(typeof formatByteSize, 'function', 'i18n must export formatByteSize');
  assert.match(formatByteSize(512), /512\s*B/i);
  assert.match(formatByteSize(1536), /1\.5\s*KB/i);
  assert.match(formatByteSize(2 * 1024 * 1024), /2(\.0)?\s*MB/i);
});

// ============================================================================
// SHARED FIXTURES & HELPERS FOR REAL CHROME PLAYWRIGHT TESTS
// ============================================================================
function buildRichTimelineFixture({ locale = 'zh-CN', extraTurn = false } = {}) {
  const finalTableReplyA = [
    '## 执行验证报告 (Worker A)',
    '',
    '已完成全部模块检查与回归验证。详情见下表：',
    '',
    '| 检查项 | 覆盖模块 | 结果 | 链接 |',
    '| :--- | :---: | ---: | :--- |',
    '| **时间线归档** | `src/codex-runner.mjs` | 100% | [文档](https://example.com/timeline) |',
    '| **命令输出展开** | `ui-src/app.js` | 100% | [规范](https://example.com/cmd-output) |',
    '| **自动滚底与防抢滚** | `ui-src/tokens.css` | 100% | [验证](https://example.com/scroll) |',
    '',
    '> 关键结论：所有中间阶段汇报与命令终端输出均按真实时间顺序完整呈现。',
    '',
    '---',
    '',
    '### 详细说明',
    ...Array.from(
      { length: 14 },
      (_, idx) =>
        `${idx + 1}. 第 ${idx + 1} 项验证记录：确认多轮执行上下文、命令输出折叠块与滚动容器高度在窄屏和宽屏下保持稳定不溢出。`,
    ),
    '',
    'FINAL_REPLY_UNIQUE_TOKEN_A_888',
  ].join('\n');

  const turnEventsA1 = [
    { ts: '2026-12-07T04:10:00.000Z', type: 'turn.started', text: 'Turn started' },
    {
      ts: '2026-12-07T04:10:02.000Z',
      type: 'item.completed',
      itemType: 'reasoning',
      itemId: 'rsn-a1',
      text: 'Reasoning: Inspecting timeline stream and scroll container behavior',
      fullText:
        'REASONING_FULL_A1: Inspecting timeline stream, verifying that long reasoning blocks can be expanded in place without yanking the user scroll position.',
    },
    {
      ts: '2026-12-07T04:10:05.000Z',
      type: 'item.completed',
      itemType: 'command_execution',
      itemId: 'cmd-a1',
      text: 'Command done: npm.cmd test -- --timeline (exit 0)',
      command: 'npm.cmd test -- --timeline --verbose --check-scroll-boundaries',
      output:
        'TERMINAL_OUT_LINE_1: Starting timeline verification...\n' +
        'TERMINAL_OUT_LINE_2: Verified 68 archived turn events.\n' +
        'TERMINAL_OUT_LINE_3: PASS all assertions (0 failures)\n',
      outputTail: 'TERMINAL_OUT_LINE_3: PASS all assertions (0 failures)',
      outputBytes: 12_480,
      outputTruncated: true,
      exitCode: 0,
      status: 'completed',
    },
    {
      ts: '2026-12-07T04:10:08.000Z',
      type: 'agent_message',
      itemType: 'agent_message',
      itemId: 'msg-a1-mid',
      text: 'Response (88 chars): INTERMEDIATE_COMMENTARY_A: Completed command 1...',
      fullText: 'INTERMEDIATE_COMMENTARY_A: 已完成首轮命令检查，接下来修改关键文件并核验清单。',
    },
    {
      ts: '2026-12-07T04:10:11.000Z',
      type: 'item.completed',
      itemType: 'file_change',
      itemId: 'fc-a1',
      text: 'File change (completed): src/codex-runner.mjs, ui-src/app.js',
      changes: [
        { path: 'src/codex-runner.mjs', kind: 'update' },
        { path: 'ui-src/app.js', kind: 'update' },
      ],
    },
    {
      ts: '2026-12-07T04:10:13.000Z',
      type: 'item.completed',
      itemType: 'mcp_tool_call',
      itemId: 'mcp-a1',
      text: 'MCP codex_swarm.codex_list_models: completed',
      server: 'codex_swarm',
      tool: 'codex_list_models',
      status: 'completed',
    },
    {
      ts: '2026-12-07T04:10:15.000Z',
      type: 'item.completed',
      itemType: 'todo_list',
      itemId: 'todo-a1',
      text: 'Checklist updated (2/2)',
      items: [
        { text: 'TODO_ITEM_ARCHIVE_EVENTS', completed: true },
        { text: 'TODO_ITEM_AUTO_SCROLL', completed: true },
      ],
    },
    {
      ts: '2026-12-07T04:10:18.000Z',
      type: 'item.completed',
      itemType: 'command_execution',
      itemId: 'cmd-a2',
      text: 'Command done: node --check ui-src/app.js (exit 0)',
      command: 'node --check ui-src/app.js',
      output: 'SECOND_CMD_OUT_OK\n',
      outputTail: 'SECOND_CMD_OUT_OK',
      outputBytes: 18,
      outputTruncated: false,
      exitCode: 0,
      status: 'completed',
    },
    // Trailing duplicate of final reply (must be deduplicated once by ViewModel!)
    {
      ts: '2026-12-07T04:10:22.000Z',
      type: 'agent_message',
      itemType: 'agent_message',
      itemId: 'msg-a1-final',
      text: 'Response (900 chars): ## 执行验证报告 (Worker A)...',
      fullText: finalTableReplyA,
    },
    { ts: '2026-12-07T04:10:23.000Z', type: 'turn.completed', text: 'Turn completed' },
  ];

  // Add extra compact raw log events so `raw` mode also overflows vertically!
  const rawOverflowEvents = Array.from({ length: 24 }, (_, idx) => ({
    ts: `2026-12-07T04:10:${String(24 + idx).padStart(2, '0')}.000Z`,
    type: 'item.completed',
    itemType: 'command_execution',
    itemId: `cmd-pad-${idx}`,
    text: `Command done: node scripts/check-step-${idx + 1}.mjs (exit 0)`,
    command: `node scripts/check-step-${idx + 1}.mjs`,
    output: `pad-out-${idx + 1}\n`,
    outputTail: `pad-out-${idx + 1}`,
    outputBytes: 12,
    exitCode: 0,
    status: 'completed',
  }));

  const turnsA = [
    {
      turnIndex: 1,
      ts: '2026-12-07T04:10:00.000Z',
      completedAt: '2026-12-07T04:10:50.000Z',
      durationMs: 50_000,
      status: 'completed',
      prompt: 'Execute full timeline verification for Worker A',
      response: finalTableReplyA,
      events: [...turnEventsA1],
    },
  ];
  if (extraTurn) {
    turnsA.push({
      turnIndex: 2,
      resumed: true,
      ts: '2026-12-07T04:12:00.000Z',
      completedAt: '2026-12-07T04:12:05.000Z',
      durationMs: 5_000,
      status: 'completed',
      prompt: 'Check live update while user is scrolled up',
      response: 'LIVE_NEW_MESSAGE_AFTER_SCROLL_UP: New message arrived cleanly without yanking scroll.',
      events: [
        { ts: '2026-12-07T04:12:00.000Z', type: 'turn.started', text: 'Turn started' },
        {
          ts: '2026-12-07T04:12:04.000Z',
          type: 'agent_message',
          itemType: 'agent_message',
          itemId: 'msg-a2-live',
          text: 'Response (80 chars): LIVE_NEW_MESSAGE_AFTER_SCROLL_UP',
          fullText: 'LIVE_NEW_MESSAGE_AFTER_SCROLL_UP: New message arrived cleanly without yanking scroll.',
        },
        { ts: '2026-12-07T04:12:05.000Z', type: 'turn.completed', text: 'Turn completed' },
      ],
    });
  }

  const workerBReply =
    '## Worker B Audit Summary\n\n' +
    Array.from({ length: 18 }, (_, i) => `- Audit checkpoint B-${i + 1}: verified layout and scroll integrity.`).join('\n') +
    '\n\nWORKER_B_BOTTOM_MARKER_999';

  const planT2 = {
    id: 'plan-t2',
    conversationId: 'conv-timeline-e2e',
    swarmTitle: 'Turn 2 Active Timeline Swarm',
    goal: 'Verify full timeline rendering and universal auto-scroll',
    cwd: 'G:\\DS_work\\codex-swarm',
    status: 'launched',
    workers: [
      { name: 'worker-A', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'branch', task: 'Build timeline feed' },
      { name: 'worker-B', role: 'verifier', model: 'gpt-5.3-codex-spark', reasoningEffort: 'medium', workspace: 'inherit', task: 'Audit contrast and scrolling' },
    ],
  };

  const workerStatesT2 = [
    {
      workerName: 'worker-A',
      status: 'completed',
      threadId: 'thr-a-t2',
      workingDirectory: 'G:\\DS_work\\codex-swarm',
      changedFiles: ['src/codex-runner.mjs', 'ui-src/app.js'],
      lastMessage: extraTurn ? 'LIVE_NEW_MESSAGE_AFTER_SCROLL_UP' : finalTableReplyA,
      turns: turnsA,
      recentEvents: [...turnEventsA1, ...rawOverflowEvents],
    },
    {
      workerName: 'worker-B',
      status: 'completed',
      threadId: 'thr-b-t2',
      workingDirectory: 'G:\\DS_work\\codex-swarm',
      changedFiles: ['ui-src/tokens.css'],
      lastMessage: workerBReply,
      turns: [
        {
          turnIndex: 1,
          ts: '2026-12-07T04:11:00.000Z',
          completedAt: '2026-12-07T04:11:20.000Z',
          durationMs: 20_000,
          status: 'completed',
          prompt: 'Audit Worker B scroll and contrast',
          response: workerBReply,
          events: [
            { ts: '2026-12-07T04:11:00.000Z', type: 'turn.started', text: 'Turn started' },
            {
              ts: '2026-12-07T04:11:05.000Z',
              type: 'item.completed',
              itemType: 'command_execution',
              itemId: 'cmd-b1',
              text: 'Command done: node scripts/audit-css.mjs (exit 0)',
              command: 'node scripts/audit-css.mjs',
              output: 'CSS audit passed: 0 issues\n',
              outputTail: 'CSS audit passed: 0 issues',
              outputBytes: 27,
              exitCode: 0,
              status: 'completed',
            },
            { ts: '2026-12-07T04:11:20.000Z', type: 'turn.completed', text: 'Turn completed' },
          ],
        },
      ],
      recentEvents: [
        { ts: '2026-12-07T04:11:00.000Z', type: 'turn.started', text: 'Turn started' },
        ...rawOverflowEvents.slice(0, 12).map((e, i) => ({ ...e, itemId: `cmd-b-pad-${i}` })),
        { ts: '2026-12-07T04:11:20.000Z', type: 'turn.completed', text: 'Turn completed' },
      ],
    },
  ];

  const histReply =
    '## Historical Turn 1 Report\n\n' +
    Array.from({ length: 18 }, (_, i) => `- Historical log entry H-${i + 1}: archived safely in Turn 1.`).join('\n') +
    '\n\nHISTORICAL_PLAN_T1_BOTTOM_MARKER';

  const planT1 = {
    id: 'plan-t1',
    conversationId: 'conv-timeline-e2e',
    swarmTitle: 'Turn 1 Historical Swarm',
    goal: 'Historical turn for #conv-plan-select auto-scroll verification',
    cwd: 'G:\\DS_work\\codex-swarm',
    status: 'launched',
    workers: [
      { name: 'worker-A', role: 'author', model: 'gpt-5.3-codex', reasoningEffort: 'high', workspace: 'branch', task: 'Historical task A' },
    ],
  };

  const workerStatesT1 = [
    {
      workerName: 'worker-A',
      status: 'completed',
      threadId: 'thr-a-t1',
      workingDirectory: 'G:\\DS_work\\codex-swarm',
      lastMessage: histReply,
      turns: [
        {
          turnIndex: 1,
          ts: '2026-12-07T03:00:00.000Z',
          completedAt: '2026-12-07T03:00:15.000Z',
          durationMs: 15_000,
          status: 'completed',
          prompt: 'Run historical turn 1',
          response: histReply,
          events: [
            { ts: '2026-12-07T03:00:00.000Z', type: 'turn.started', text: 'Turn started' },
            { ts: '2026-12-07T03:00:15.000Z', type: 'turn.completed', text: 'Turn completed' },
          ],
        },
      ],
      recentEvents: [
        { ts: '2026-12-07T03:00:00.000Z', type: 'turn.started', text: 'Turn started' },
        { ts: '2026-12-07T03:00:15.000Z', type: 'turn.completed', text: 'Turn completed' },
      ],
    },
  ];

  const convPlans = [
    {
      id: planT2.id,
      conversationId: planT2.conversationId,
      swarmTitle: planT2.swarmTitle,
      goal: planT2.goal,
      cwd: planT2.cwd,
      status: 'launched',
      executed: true,
      resumableCount: 2,
      hasResumableThread: true,
      memoryState: 'resumable',
      workerCount: 2,
      completedCount: 2,
      runningCount: 0,
      stoppingCount: 0,
      failedCount: 0,
      createdAt: '2026-12-07T04:10:00.000Z',
      updatedAt: '2026-12-07T04:10:50.000Z',
      workersSummary: [
        { name: 'worker-A', role: 'author', model: 'gpt-5.3-codex', status: 'completed', durationMs: 50_000 },
        { name: 'worker-B', role: 'verifier', model: 'gpt-5.3-codex-spark', status: 'completed', durationMs: 20_000 },
      ],
    },
    {
      id: planT1.id,
      conversationId: planT1.conversationId,
      swarmTitle: planT1.swarmTitle,
      goal: planT1.goal,
      cwd: planT1.cwd,
      status: 'launched',
      executed: true,
      resumableCount: 1,
      hasResumableThread: true,
      memoryState: 'resumable',
      workerCount: 1,
      completedCount: 1,
      runningCount: 0,
      stoppingCount: 0,
      failedCount: 0,
      createdAt: '2026-12-07T03:00:00.000Z',
      updatedAt: '2026-12-07T03:00:15.000Z',
      workersSummary: [
        { name: 'worker-A', role: 'author', model: 'gpt-5.3-codex', status: 'completed', durationMs: 15_000 },
      ],
    },
  ];

  const makePayload = ({ surface = 'aux_pane', requestedPlanId = planT2.id } = {}) => {
    const pickT1 = requestedPlanId === planT1.id;
    const isGlobalConsole = surface === 'global' && !requestedPlanId;
    return {
      surface,
      boundConversationId: surface === 'aux_pane' ? planT2.conversationId : null,
      unboundSession: false,
      settings: { locale, defaultApprovalMode: 'confirm', modelSelectionMode: 'global_fixed', defaultCodexModel: 'gpt-5.3-codex', defaultCodexEffort: 'high' },
      effectiveSettings: { locale, defaultApprovalMode: 'confirm', modelSelectionMode: 'global_fixed', defaultCodexModel: 'gpt-5.3-codex', defaultCodexEffort: 'high' },
      globalSettings: { locale, defaultApprovalMode: 'confirm', modelSelectionMode: 'global_fixed', defaultCodexModel: 'gpt-5.3-codex', defaultCodexEffort: 'high' },
      overrideActive: false,
      overriddenKeys: [],
      catalog: modelsCatalog,
      codexStatus: realisticQuotaStatus,
      conversationPlans: surface === 'aux_pane' ? convPlans : [],
      recentPlans: convPlans,
      activePlan: isGlobalConsole ? null : pickT1 ? planT1 : planT2,
      workerStates: isGlobalConsole ? [] : pickT1 ? workerStatesT1 : workerStatesT2,
    };
  };

  return { planT1, planT2, makePayload };
}

async function waitFeedScrolledToBottom(frame, label) {
  await frame.waitForFunction(
    () => {
      const el = document.getElementById('board-stream');
      if (!el || el.clientHeight <= 0) return false;
      if (el.scrollHeight <= el.clientHeight + 20) return false;
      return el.scrollHeight - el.scrollTop - el.clientHeight <= 4;
    },
    undefined,
    { timeout: 4500 },
  ).catch(async (err) => {
    const metrics = await frame.evaluate(() => {
      const el = document.getElementById('board-stream');
      return el
        ? { scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, dist: el.scrollHeight - el.scrollTop - el.clientHeight }
        : null;
    });
    throw new Error(`${label}: expected #board-stream scrolled to bottom (dist <= 4), got ${JSON.stringify(metrics)}`, { cause: err });
  });
}

async function injectAuditHelpers(frame) {
  await frame.addStyleTag({
    content: '*, *::before, *::after { transition-duration: 0s !important; animation-duration: 0s !important; }',
  });
  await frame.evaluate(() => {
    function parseColor(str) {
      if (!str || str === 'transparent') return [0, 0, 0, 0];
      const rgba = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
      if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] !== undefined ? Number(rgba[4]) : 1];
      const srgb = str.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/i);
      if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] !== undefined ? Number(srgb[4]) : 1];
      return [0, 0, 0, 0];
    }
    function blend(fg, bg) {
      const a = Math.max(0, Math.min(1, fg[3]));
      return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
    }
    function relLuminance([r, g, b]) {
      const lin = (v) => {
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

// ============================================================================
// 3. REAL CHROME PLAYWRIGHT E2E: TIMELINE + AUTO-SCROLL + ANTI-YANK + PILL
//    (BOTH MCP App AND Sidecar window.sidecar MODES + Global Console)
// ============================================================================
test('v2.6.1 Timeline Chrome E2E: chronological timeline, cmd expand/collapse, universal auto-scroll, anti-yank & ↓ 最新消息 (MCP App + Sidecar + Global Console)', { timeout: 60_000 }, async (t) => {
  const browser = await launchTestBrowser();
  t.after(async () => {
    await browser.close();
  });

  async function runSurfaceSuite(mode) {
    let extraTurn = false;
    const onTool = async (name, args) => {
      if (name === 'app_refresh_codex_status') return snapshot({ codexStatus: realisticQuotaStatus });
      assert.equal(name, 'app_get_dashboard_state');
      const fx = buildRichTimelineFixture({ locale: 'zh-CN', extraTurn });
      return snapshot(fx.makePayload({ surface: 'aux_pane', requestedPlanId: args.planId || fx.planT2.id }));
    };

    const host =
      mode === 'sidecar'
        ? await openSidecarApp({
            htmlPath: appHtmlPath,
            browser,
            viewport: { width: 420, height: 640 },
            conversationId: 'conv-timeline-e2e',
            theme: 'dark',
            onTool,
          })
        : await openApp({
            htmlPath: appHtmlPath,
            browser,
            viewport: { width: 420, height: 640 },
            locale: 'zh-CN',
            theme: 'dark',
            hostCapabilities: { serverTools: {}, message: { text: {} } },
            toolResult: { structuredContent: { conversationId: 'conv-timeline-e2e', planId: 'plan-t2' } },
            onTool,
          });

    try {
      const { frame } = host;
      await frame.getByText('Verify full timeline rendering and universal auto-scroll', { exact: true }).waitFor();

      // (a) Entering Feed tab from Overview -> auto-scrolls to bottom
      await frame.locator('[data-subview="feed"]').click();
      await waitFeedScrolledToBottom(frame, `${mode}: (a) enter feed from overview`);

      // (b) Switching @worker-A -> @worker-B -> all -> auto-scrolls to bottom each time
      await frame.locator('[data-bf="worker-A"]').click();
      await waitFeedScrolledToBottom(frame, `${mode}: (b1) switch to @worker-A`);

      // Expand worked timeline on worker-A to inspect full chronological steps
      const workedBtn = frame.locator('#board-stream [data-toggle-worked]').first();
      await workedBtn.waitFor({ state: 'visible' });
      if ((await workedBtn.getAttribute('aria-expanded')) !== 'true') {
        await workedBtn.click();
        await frame.locator('#board-stream [data-toggle-worked][aria-expanded="true"]').first().waitFor();
      }

      // Verify exact chronological DOM order: reasoning -> cmd-a1 -> commentary -> file -> mcp -> todo -> cmd-a2 -> final GFM table reply (deduplicated)
      const orderAudit = await frame.evaluate(() => {
        const stream = document.getElementById('board-stream');
        const textPos = (needle) => {
          const walker = document.createTreeWalker(stream, NodeFilter.SHOW_ELEMENT);
          let idx = 0;
          while (walker.nextNode()) {
            idx++;
            const el = walker.currentNode;
            if (el.matches('.step-card, .step-commentary, .md-table-wrap, .md-body') && (el.textContent || '').includes(needle)) {
              return idx;
            }
          }
          return -1;
        };
        const commentaryCount = stream.querySelectorAll('.step-commentary').length;
        const dupFinalInCommentary = [...stream.querySelectorAll('.step-commentary')].some((el) =>
          (el.textContent || '').includes('FINAL_REPLY_UNIQUE_TOKEN_A_888'),
        );
        const finalMdBody = stream.querySelector('.agent-turn-body > .md-body');
        const hasGfmTable = Boolean(finalMdBody?.querySelector('.md-table-wrap > table.md-table'));
        const hasFinalToken = (finalMdBody?.textContent || '').includes('FINAL_REPLY_UNIQUE_TOKEN_A_888');
        return {
          posReasoning: textPos('Inspecting timeline stream'),
          posCmd1: textPos('npm.cmd test -- --timeline'),
          posCommentary: textPos('INTERMEDIATE_COMMENTARY_A'),
          posFile: textPos('src/codex-runner.mjs'),
          posTodo: textPos('TODO_ITEM_ARCHIVE_EVENTS'),
          posCmd2: textPos('node --check ui-src/app.js'),
          posTable: textPos('时间线归档'),
          commentaryCount,
          dupFinalInCommentary,
          hasGfmTable,
          hasFinalToken,
        };
      });
      assert.equal(orderAudit.hasGfmTable, true, `${mode}: GFM table must render inside .md-table-wrap > table.md-table`);
      assert.equal(orderAudit.hasFinalToken, true, `${mode}: final reply must render in .md-body`);
      assert.equal(orderAudit.commentaryCount, 1, `${mode}: expected 1 intermediate commentary bubble`);
      assert.equal(orderAudit.dupFinalInCommentary, false, `${mode}: trailing identical agent_message must be deduplicated once`);
      assert.ok(
        orderAudit.posReasoning > 0 &&
          orderAudit.posReasoning < orderAudit.posCmd1 &&
          orderAudit.posCmd1 < orderAudit.posCommentary &&
          orderAudit.posCommentary < orderAudit.posFile &&
          orderAudit.posFile < orderAudit.posTodo &&
          orderAudit.posTodo < orderAudit.posCmd2 &&
          orderAudit.posCmd2 < orderAudit.posTable,
        `${mode}: chronological DOM order mismatch: ${JSON.stringify(orderAudit)}`,
      );

      // Expand & collapse cmd-a1 step card cleanly (aria-expanded + inert + full cmd + real output + copy buttons)
      const cmdToggle = frame.locator('#board-stream button[data-toggle-step]').filter({ hasText: 'npm.cmd test' }).first();
      await cmdToggle.waitFor({ state: 'visible' });
      assert.equal(await cmdToggle.getAttribute('aria-expanded'), 'false', `${mode}: cmd card starts collapsed`);
      const cmdCard = cmdToggle.locator('xpath=ancestor::div[contains(@class,"step-card")]').first();
      const cmdAcc = cmdCard.locator('.step-expand-acc').first();
      assert.notEqual(await cmdAcc.getAttribute('inert'), null, `${mode}: collapsed cmd body must have inert`);

      await cmdToggle.click();
      assert.equal(await cmdToggle.getAttribute('aria-expanded'), 'true', `${mode}: clicking cmd card sets aria-expanded=true`);
      assert.equal(await cmdAcc.getAttribute('inert'), null, `${mode}: expanded cmd body must remove inert`);
      await cmdCard.locator('.step-cmd-full').waitFor({ state: 'visible' });
      assert.ok((await cmdCard.locator('.step-cmd-full').textContent()).includes('--check-scroll-boundaries'));
      await cmdCard.locator('.step-cmd-output').waitFor({ state: 'visible' });
      assert.ok((await cmdCard.locator('.step-cmd-output').textContent()).includes('TERMINAL_OUT_LINE_1'));
      assert.equal(await cmdCard.locator('[data-copy-step-cmd]').isVisible(), true);
      assert.equal(await cmdCard.locator('[data-copy-step-output]').isVisible(), true);

      await cmdToggle.click();
      assert.equal(await cmdToggle.getAttribute('aria-expanded'), 'false', `${mode}: second click collapses cmd card`);
      assert.notEqual(await cmdAcc.getAttribute('inert'), null, `${mode}: re-collapsed cmd body must restore inert`);

      // Finish (b): @worker-B -> all
      await frame.locator('[data-bf="worker-B"]').click();
      await waitFeedScrolledToBottom(frame, `${mode}: (b2) switch to @worker-B`);
      await frame.locator('[data-bf="all"]').click();
      await waitFeedScrolledToBottom(frame, `${mode}: (b3) switch to all`);

      // (c) Switching chat <-> raw (compact log)
      await frame.locator('#btn-mode-raw').click();
      await waitFeedScrolledToBottom(frame, `${mode}: (c1) switch chat -> raw`);
      await frame.locator('#btn-mode-chat').click();
      await waitFeedScrolledToBottom(frame, `${mode}: (c2) switch raw -> chat`);

      // (d) Jumping via jumpToWorkerChat from Overview / Workers / Graph
      await frame.locator('[data-subview="overview"]').click();
      await frame.locator('#overview-team [data-jump-worker="worker-B"]').first().click();
      await waitFeedScrolledToBottom(frame, `${mode}: (d1) jumpToWorkerChat from Overview`);

      await frame.locator('[data-subview="workers"]').click();
      await frame.locator('[data-toggle-member="worker-A"]').click();
      await frame.locator('button[data-open-win="worker-A"]').click();
      await waitFeedScrolledToBottom(frame, `${mode}: (d2) jumpToWorkerChat from Workers`);

      await frame.locator('[data-subview="graph"]').click();
      await frame.locator('[data-hive-node="worker-B"]').click();
      await waitFeedScrolledToBottom(frame, `${mode}: (d3) jumpToWorkerChat from Graph`);

      // (e) Switching historical turn via #conv-plan-select
      await frame.locator('#conv-plan-select').selectOption('plan-t1');
      await frame.locator('#board-stream', { hasText: 'HISTORICAL_PLAN_T1_BOTTOM_MARKER' }).waitFor();
      await waitFeedScrolledToBottom(frame, `${mode}: (e1) switch #conv-plan-select -> plan-t1`);

      await frame.locator('#conv-plan-select').selectOption('plan-t2');
      await frame.locator('#board-stream', { hasText: 'FINAL_REPLY_UNIQUE_TOKEN_A_888' }).waitFor();
      await waitFeedScrolledToBottom(frame, `${mode}: (e2) switch #conv-plan-select -> plan-t2`);

      // Scroll-up pause + ↓ 最新消息 pill on live update
      await frame.locator('[data-bf="worker-A"]').click();
      await waitFeedScrolledToBottom(frame, `${mode}: prepare scroll-up pause on @worker-A`);

      await frame.evaluate(() => {
        const el = document.getElementById('board-stream');
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      const pill = frame.locator('#btn-feed-jump-latest');
      await pill.waitFor({ state: 'visible' });

      // Trigger live poll/refresh with brand-new message -> must NOT yank scrollTop!
      extraTurn = true;
      await frame.locator('#btn-refresh').click();
      await frame.locator('#board-stream', { hasText: 'LIVE_NEW_MESSAGE_AFTER_SCROLL_UP' }).waitFor();
      await frame.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const scrollAfterLiveUpdate = await frame.evaluate(() => {
        const el = document.getElementById('board-stream');
        return { scrollTop: el.scrollTop, dist: el.scrollHeight - el.scrollTop - el.clientHeight };
      });
      assert.ok(
        scrollAfterLiveUpdate.scrollTop <= 40 && scrollAfterLiveUpdate.dist > 100,
        `${mode}: live update while scrolled up must NOT yank scrollTop to bottom: ${JSON.stringify(scrollAfterLiveUpdate)}`,
      );
      assert.equal(await pill.isVisible(), true, `${mode}: #btn-feed-jump-latest must stay visible after scrolled-up live update`);

      // Click ↓ 最新消息 -> scrolls right to bottom & hides pill!
      await pill.click();
      await waitFeedScrolledToBottom(frame, `${mode}: click #btn-feed-jump-latest`);
      await pill.waitFor({ state: 'hidden' });

      // Anti-yank on card expansion while scrolled up!
      const workedBtnAfter = frame.locator('#board-stream [data-toggle-worked]').first();
      if ((await workedBtnAfter.getAttribute('aria-expanded')) !== 'true') {
        await workedBtnAfter.click();
        await frame.locator('#board-stream [data-toggle-worked][aria-expanded="true"]').first().waitFor();
      }
      await frame.evaluate(() => {
        const el = document.getElementById('board-stream');
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      await pill.waitFor({ state: 'visible' });

      const scrollBeforeExpand = await frame.evaluate(() => {
        const el = document.getElementById('board-stream');
        return { scrollTop: el.scrollTop, dist: el.scrollHeight - el.scrollTop - el.clientHeight };
      });
      assert.ok(scrollBeforeExpand.dist > 150, `${mode}: setup must be scrolled well above bottom`);

      // Click to expand historical command card AND reasoning card while scrolled up
      const histCmdToggle = frame.locator('#board-stream button[data-toggle-step]').filter({ hasText: 'npm.cmd test' }).first();
      await histCmdToggle.click();
      assert.equal(await histCmdToggle.getAttribute('aria-expanded'), 'true');
      const histRsnToggle = frame.locator('#board-stream button[data-toggle-step]').filter({ hasText: 'Inspecting timeline stream' }).first();
      if ((await histRsnToggle.count()) > 0) {
        await histRsnToggle.click();
        assert.equal(await histRsnToggle.getAttribute('aria-expanded'), 'true');
      }
      await frame.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const scrollAfterExpand = await frame.evaluate(() => {
        const el = document.getElementById('board-stream');
        return { scrollTop: el.scrollTop, dist: el.scrollHeight - el.scrollTop - el.clientHeight };
      });
      assert.ok(
        scrollAfterExpand.dist > 100 && Math.abs(scrollAfterExpand.scrollTop - scrollBeforeExpand.scrollTop) < 120,
        `${mode}: expanding historical cmd/reasoning card while scrolled up must NOT yank to bottom (before=${JSON.stringify(scrollBeforeExpand)}, after=${JSON.stringify(scrollAfterExpand)})`,
      );

      assert.deepEqual(host.errors, [], `${mode}: zero pageerrors`);
    } finally {
      await host.close();
    }
  }

  // Run full suite in BOTH MCP App AND Sidecar window.sidecar modes!
  await runSurfaceSuite('mcp');
  await runSurfaceSuite('sidecar');

  // (f) Opening plan detail from Global Console (data-open-detail) -> auto-scrolls Feed to bottom
  const fxGlobal = buildRichTimelineFixture({ locale: 'zh-CN' });
  const globalHost = await openApp({
    htmlPath: appHtmlPath,
    browser,
    viewport: { width: 420, height: 640 },
    locale: 'zh-CN',
    theme: 'dark',
    hostCapabilities: { serverTools: {} },
    onTool: async (name, args) => {
      if (name === 'app_refresh_codex_status') return snapshot({ codexStatus: realisticQuotaStatus });
      assert.equal(name, 'app_get_dashboard_state');
      return snapshot(fxGlobal.makePayload({ surface: 'global', requestedPlanId: args.planId || null }));
    },
  });
  try {
    const { frame } = globalHost;
    await frame.locator('#global-console').waitFor({ state: 'visible' });
    await frame.locator('button[data-open-detail="plan-t2"]').click();
    await frame.locator('#global-detail-bar').waitFor({ state: 'visible' });
    await frame.locator('[data-subview="feed"]').click();
    await waitFeedScrolledToBottom(frame, 'global-detail: (f1) open plan detail -> enter feed');

    // Switching #global-plan-select while in Feed also auto-scrolls to bottom
    await frame.locator('#global-plan-select').selectOption('plan-t1');
    await frame.locator('#board-stream', { hasText: 'HISTORICAL_PLAN_T1_BOTTOM_MARKER' }).waitFor();
    await waitFeedScrolledToBottom(frame, 'global-detail: (f2) switch #global-plan-select while in feed');

    assert.deepEqual(globalHost.errors, [], 'global-detail: zero pageerrors');
  } finally {
    await globalHost.close();
  }
});

// ============================================================================
// 4. COMPANION SCROLL: SETTINGS MODEL ROW & APPROVAL CARD REJECT DRAWER
// ============================================================================
test('v2.6.1 Companion Scroll Chrome E2E: Settings scrolls selected model row into view & Approval Card scrolls reject drawer into view', { timeout: 30_000 }, async (t) => {
  const browser = await launchTestBrowser();
  t.after(async () => {
    await browser.close();
  });

  // 4a. Settings: 24 models with defaultCodexModel = 'codex-model-22' near the bottom of #models-groups-list
  const manyModels = Array.from({ length: 24 }, (_, idx) => {
    const slug = `codex-model-${String(idx + 1).padStart(2, '0')}`;
    return { slug, displayName: `Codex Model ${idx + 1}`, supportedEfforts: ['low', 'medium', 'high'] };
  });
  const bigCatalog = {
    allModels: manyModels,
    groups: [{ title: 'Codex Models', hidden: false, models: manyModels }],
  };
  const fx = buildRichTimelineFixture({ locale: 'en' });
  const settingsHost = await openApp({
    htmlPath: appHtmlPath,
    browser,
    viewport: { width: 420, height: 640 },
    locale: 'en',
    theme: 'dark',
    toolResult: { structuredContent: { conversationId: fx.planT2.conversationId, planId: fx.planT2.id } },
    onTool: async () => {
      const p = fx.makePayload({ surface: 'aux_pane', requestedPlanId: fx.planT2.id });
      p.catalog = bigCatalog;
      p.settings.defaultCodexModel = 'codex-model-22';
      p.effectiveSettings.defaultCodexModel = 'codex-model-22';
      p.globalSettings.defaultCodexModel = 'codex-model-22';
      return snapshot(p);
    },
  });
  try {
    const { frame } = settingsHost;
    await frame.locator('#btn-open-settings').waitFor({ state: 'visible' });
    await frame.locator('#btn-open-settings').click();
    await frame.locator('#models-groups-list [data-model-slug="codex-model-22"]').waitFor({ state: 'visible' });
    await frame.waitForFunction(() => {
      const list = document.getElementById('models-groups-list');
      const row = list?.querySelector('[data-model-slug="codex-model-22"]');
      if (!list || !row) return false;
      const lr = list.getBoundingClientRect();
      const rr = row.getBoundingClientRect();
      const inList = list.scrollHeight <= list.clientHeight + 2 || (rr.top >= lr.top - 4 && rr.bottom <= lr.bottom + 4);
      const inViewport = rr.top >= -4 && rr.bottom <= window.innerHeight + 4;
      return inList && (inViewport || list.scrollTop > 0);
    }, undefined, { timeout: 4000 });
    assert.deepEqual(settingsHost.errors, [], 'settings companion scroll: zero pageerrors');
  } finally {
    await settingsHost.close();
  }

  // 4b. Approval Card: compact viewport so #reject-drawer-acc opens below fold and scrolls into view
  const cardPlan = {
    id: 'plan-card-scroll',
    status: 'awaiting_approval',
    approvalMode: 'confirm',
    swarmTitle: 'Companion Scroll Approval Card',
    goal: 'Verify opening reject drawer scrolls the drawer cleanly into view',
    workers: Array.from({ length: 4 }, (_, i) => ({
      name: `worker-${i + 1}`,
      role: 'author',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
      workspace: 'branch',
      task: `Implement module ${i + 1} with thorough verification and complete documentation.`,
    })),
  };
  const cardHost = await openApp({
    htmlPath: cardHtmlPath,
    browser,
    viewport: { width: 420, height: 360 },
    locale: 'en',
    theme: 'dark',
    toolResult: { structuredContent: { plan: cardPlan } },
    onTool: async (name) => {
      if (name === 'app_get_plan_status') return snapshot({ status: 'awaiting_approval', locale: 'en' });
      return snapshot({ activePlan: cardPlan, settings: { locale: 'en' }, catalog: modelsCatalog });
    },
  });
  try {
    const { frame } = cardHost;
    await frame.locator('#btn-reject-toggle').waitFor({ state: 'visible' });
    await frame.locator('#btn-reject-toggle').click();
    await frame.locator('#reject-feedback-input').waitFor({ state: 'visible' });
    await frame.waitForFunction(() => {
      const input = document.getElementById('reject-feedback-input');
      if (!input) return false;
      const r = input.getBoundingClientRect();
      return r.height > 0 && r.top >= -4 && r.bottom <= window.innerHeight + 8;
    }, undefined, { timeout: 4000 });
    assert.deepEqual(cardHost.errors, [], 'approval card companion scroll: zero pageerrors');
  } finally {
    await cardHost.close();
  }
});

// ============================================================================
// 5. VISUAL / ZERO HORIZONTAL OVERFLOW / WCAG AA >= 4.5:1 CONTRAST MATRIX
//    GFM Table, Expanded Command Output, Commentary & ↓ 最新消息 at 320/420/920 × dark/light
// ============================================================================
test('v2.6.1 Timeline Visual/Contrast/Overflow Matrix: GFM table, cmd output, commentary & ↓ 最新消息 at 320/420/920 × dark/light', { timeout: 60_000 }, async (t) => {
  const browser = await launchTestBrowser();
  t.after(async () => {
    await browser.close();
  });

  const widths = [320, 420, 920];
  const themes = ['dark', 'light'];

  for (const width of widths) {
    for (const theme of themes) {
      const tag = `timeline-visual ${width}px ${theme}`;
      const fx = buildRichTimelineFixture({ locale: 'zh-CN' });
      const host = await openApp({
        htmlPath: appHtmlPath,
        browser,
        viewport: { width, height: 680 },
        theme,
        locale: 'zh-CN',
        hostCapabilities: { serverTools: {}, message: { text: {} } },
        toolResult: { structuredContent: { conversationId: fx.planT2.conversationId, planId: fx.planT2.id } },
        onTool: async () => snapshot(fx.makePayload({ surface: 'aux_pane', requestedPlanId: fx.planT2.id })),
      });

      try {
        const { frame } = host;
        await frame.getByText(fx.planT2.goal, { exact: true }).waitFor();
        await injectAuditHelpers(frame);

        await frame.locator('[data-subview="feed"]').click();
        await frame.locator('[data-bf="worker-A"]').click();
        await waitFeedScrolledToBottom(frame, `${tag}: enter @worker-A`);

        // Open worked timeline + expand cmd-a1 so .step-cmd-full, .step-cmd-output, .step-commentary & .md-table are ALL visible!
        const workedBtn = frame.locator('#board-stream [data-toggle-worked]').first();
        if ((await workedBtn.getAttribute('aria-expanded')) !== 'true') {
          await workedBtn.click();
          await frame.locator('#board-stream [data-toggle-worked][aria-expanded="true"]').first().waitFor();
        }
        const cmdToggle = frame.locator('#board-stream button[data-toggle-step]').filter({ hasText: 'npm.cmd test' }).first();
        await cmdToggle.click();
        await frame.locator('#board-stream .step-cmd-output').first().waitFor({ state: 'visible' });

        // Scroll up so #btn-feed-jump-latest is visible for layout + contrast + non-overlap checks!
        await frame.evaluate(() => {
          const el = document.getElementById('board-stream');
          el.scrollTop = 0;
          el.dispatchEvent(new Event('scroll', { bubbles: false }));
        });
        const pill = frame.locator('#btn-feed-jump-latest');
        await pill.waitFor({ state: 'visible' });

        // 0 duplicate IDs & 0 horizontal overflow (even with wide GFM table + long command output at 320px!)
        const layout = await frame.evaluate(() => window.__auditLayout());
        assert.deepEqual(layout.duplicateIds, [], `${tag}: duplicate DOM IDs`);
        assert.ok(
          layout.scrollWidth <= layout.clientWidth,
          `${tag}: horizontal overflow scrollWidth=${layout.scrollWidth} > clientWidth=${layout.clientWidth}`,
        );

        // #btn-feed-jump-latest fits strictly inside viewport & does NOT overlap composer input
        const pillBox = await pill.boundingBox();
        assert.ok(pillBox && pillBox.width > 0, `${tag}: #btn-feed-jump-latest must have non-zero bounds`);
        assert.ok(
          pillBox.x >= 0 && pillBox.x + pillBox.width <= width + 0.5,
          `${tag}: #btn-feed-jump-latest overflows viewport width ${width}: ${JSON.stringify(pillBox)}`,
        );
        const composerBox = await frame.locator('#native-composer-input').boundingBox();
        if (composerBox) {
          const overlaps =
            pillBox.x < composerBox.x + composerBox.width &&
            pillBox.x + pillBox.width > composerBox.x &&
            pillBox.y < composerBox.y + composerBox.height &&
            pillBox.y + pillBox.height > composerBox.y;
          assert.equal(overlaps, false, `${tag}: #btn-feed-jump-latest must NOT overlap #native-composer-input`);
        }

        // WCAG AA >= 4.5:1 contrast audit on all new timeline & Markdown elements
        const contrastSelectors = [
          '#board-stream .md-table th',
          '#board-stream .md-table td',
          '#board-stream .md-link',
          '#board-stream .md-quote',
          '#board-stream .step-commentary',
          '#board-stream .step-cmd-full',
          '#board-stream .step-cmd-output',
          '#btn-feed-jump-latest',
        ];
        for (const sel of contrastSelectors) {
          assert.ok((await frame.locator(sel).count()) > 0, `${tag}: expected selector ${sel} to exist`);
          const c = await frame.evaluate((s) => window.__auditContrast(s), sel);
          assert.ok(
            c && c.ratio >= 4.5,
            `${tag}: ${sel} WCAG contrast ${c?.ratio}:1 < 4.5:1 (${JSON.stringify(c)})`,
          );
        }

        // Also check #btn-feed-jump-latest :hover contrast >= 4.5:1
        await pill.hover();
        const hoverC = await frame.evaluate(() => window.__auditContrast('#btn-feed-jump-latest'));
        assert.ok(
          hoverC && hoverC.ratio >= 4.5,
          `${tag}: #btn-feed-jump-latest :hover WCAG contrast ${hoverC?.ratio}:1 < 4.5:1 (${JSON.stringify(hoverC)})`,
        );

        assert.deepEqual(host.errors, [], `${tag}: zero pageerrors`);
      } finally {
        await host.close();
      }
    }
  }
});
